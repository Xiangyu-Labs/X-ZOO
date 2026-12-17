import { IMAGE_VARIANT_WIDTHS, imageVariantKey } from '@shop/contracts/storage/image-variants';
import type { Ctx } from '../kernel/context';
import type { Storage } from '../kernel/storage';
import * as repo from './storage.repo';
import { resolveStorage } from './storage.service';
import { storageConfig } from './storage.config';

/**
 * Sweeping the bytes of deleted attachments.
 *
 * Deleting from the library tombstones the row and leaves the object alone,
 * because a product description written years ago may still point at the URL.
 * This job is the second half: once a tombstone is older than
 * `storage.orphanRetentionDays`, the object is removed and the row is purged.
 *
 * It never deletes **by directory listing** — walking an uploads folder and
 * removing anything older than a day, whether or not a record points at it,
 * loses pictures that are still in use. The database is the only authority:
 * nothing is deleted that does not have a tombstoned row, and
 * `listSweepableAttachments` refuses to touch a key any live row still uses
 * (two uploads of identical bytes share one object).
 *
 * Nor does it trust the library's delete button to mean "unused". A tombstone
 * whose key still appears in the shop's content — a logo, an avatar, a page, a
 * description, an order line's snapshot, or a thumbnail of any of them — keeps
 * its bytes and goes to the back of the queue, to be asked about again a
 * retention later (`repo.referencedNeedles`).
 *
 * `orphanRetentionDays: 0` disables it, which is the setting for a shop that
 * would rather pay for storage than ever lose a picture.
 */
export interface SweepReport {
  examined: number;
  removed: number;
  /** Still shown somewhere, so deferred. */
  kept: number;
  failed: number;
}

export async function cleanOrphanAttachments(
  ctx: Ctx,
  options: { limit?: number } = {},
): Promise<SweepReport> {
  const settings = await ctx.config.get(storageConfig);
  const limit = options.limit ?? 200;
  await repo.pruneScans(ctx.db, ctx.clock.now(), limit);
  const resolved = await resolveStorage(ctx);
  const expired = await repo.expiredWrites(ctx.db, resolved.origin, ctx.clock.now(), limit);
  for (const { key } of expired) {
    // Recheck the intent after reserving it: a committed attachment has
    // removed that intent in the same transaction and must not be deleted.
    if (!(await repo.claimExpiredWrite(ctx.db, key, ctx.clock.now()))) continue;
    try {
      await resolved.storage.delete(key);
      await repo.commitWrite(ctx.db, key, true);
    } catch {
      ctx.logger.warn({ requestId: ctx.requestId }, 'storage: 残留写入清理失败，等待重试');
    }
  }
  if (settings.orphanRetentionDays <= 0) return { examined: 0, removed: 0, kept: 0, failed: 0 };

  const before = new Date(
    ctx.clock.now().getTime() - settings.orphanRetentionDays * 24 * 60 * 60 * 1000,
  );

  // Filter to the active driver + bucket in SQL so historical tombstones from
  // a retired driver/bucket cannot fill the batch and starve cleanup forever.
  const candidates = await repo.listSweepableAttachments(ctx.db, before, limit, {
    driver: resolved.driver,
    bucket: resolved.bucket,
    origin: resolved.origin,
  });
  if (candidates.length === 0) return { examined: 0, removed: 0, kept: 0, failed: 0 };

  const began = ctx.clock.now().getTime();
  const scan = { tables: 0, columns: 0, fallbackRows: 0, indexed: 0 };
  // One snapshot also protects a cover moved into a separate body row (or back)
  // during the scan. A new reference cannot be acquired after the archive mark.
  const referenced = await ctx.withTx(
    (tx) => repo.referencedNeedles(tx, candidates.map(needleOf), scan),
    { isolationLevel: 'repeatable read', readOnly: true },
  );
  ctx.logger.info(
    {
      ...scan,
      durationMs: ctx.clock.now().getTime() - began,
      candidates: candidates.length,
      retained: referenced.size,
      batchFull: candidates.length >= limit,
    },
    'storage: 素材引用复核',
  );
  const kept = candidates.filter((candidate) => referenced.has(needleOf(candidate)));
  await repo.deferAttachments(
    ctx.db,
    kept.map((candidate) => candidate.id),
    ctx.clock.now(),
  );

  const purgeable: number[] = [];
  let failed = 0;

  for (const candidate of candidates) {
    if (referenced.has(needleOf(candidate))) continue;
    if (candidate.driver !== resolved.driver) continue;
    try {
      await deleteVariants(resolved.storage, candidate.storageKey);
      await resolved.storage.delete(candidate.storageKey);
      purgeable.push(candidate.id);
    } catch (error) {
      // A driver that is briefly unavailable must not lose the record of what
      // still needs deleting, so the row stays and the next run retries it.
      failed += 1;
      ctx.logger.warn(
        { requestId: ctx.requestId, attachmentId: candidate.id, err: error },
        'storage: 清理孤儿素材失败，保留记录待下次重试',
      );
    }
  }

  const removed = await repo.purgeAttachments(ctx.db, purgeable);
  return { examined: candidates.length, removed, kept: kept.length, failed };
}

/**
 * What a reference to the object contains: the key without its extension, so
 * that a URL on any base (`/uploads/…`, a bucket, a CDN) and a thumbnail
 * (`….w480.jpg`) both contain it.
 */
function needleOf(candidate: repo.OrphanRow): string {
  return candidate.storageKey.replace(/\.[A-Za-z0-9]+$/, '');
}

// Keep the tombstone on any failure; drivers treat missing keys as success.
async function deleteVariants(storage: Storage, key: string): Promise<void> {
  for (const width of IMAGE_VARIANT_WIDTHS) {
    const variant = imageVariantKey(key, width);
    if (!variant) return;
    await storage.delete(variant);
  }
}
