import type { DbOrTx, Tx } from '@shop/db';
import { attachments } from '@shop/db/schema/storage';
import { users } from '@shop/db/schema/user';
import {
  wechatAutoReplies,
  wechatOaDeliveryReceipts as deliveries,
  wechatIdentities,
  wechatMedia,
  wechatMediaScans,
  wechatOaMenus,
  wechatOaMenuReceipts as receipts,
  wechatQrcodeCategories,
  wechatQrcodeScans,
  wechatQrcodes,
  type NewWechatQrcodeScan,
  type WechatAutoReply,
  type WechatMedium,
  type WechatMenuButton,
  type WechatOaMenu,
  type WechatQrcode,
  type WechatQrcodeCategory,
} from '@shop/db/schema/wechat';
import type { WechatMenuButtonShape } from '@shop/contracts/wechat-oa/schemas';
import {
  or,
  and,
  asc,
  desc,
  eq,
  gte,
  ilike,
  inArray,
  isNotNull,
  isNull,
  lte,
  sql,
} from 'drizzle-orm';
import { allOf, conditionalUpdate, type ConditionalUpdateResult } from '../kernel/tx';
import { containsPattern } from '../kernel/like';

/**
 * The button tree crosses the boundary in the contract's shape.
 *
 * `WechatMenuButton` (the column's type) spells its optional fields without
 * `| undefined`, which `exactOptionalPropertyTypes` makes a different type from
 * the zod-inferred one the routes carry. They are the same JSON; the cast is
 * confined to this file rather than repeated in every service.
 */
export type MenuButtons = WechatMenuButtonShape[];

export type {
  WechatAutoReply,
  WechatMedium,
  WechatMenuButton,
  WechatOaMenu,
  WechatQrcode,
  WechatQrcodeCategory,
};

/**
 * Every Drizzle statement the Official Account domain runs.
 *
 * Three of them carry a decision the services depend on:
 *
 * - **`activateMenu` clears the flag before it sets one.** The partial unique
 *   index `wechat_oa_menus_active_uq` allows exactly one active menu, so the
 *   two halves belong in one transaction or the shop has no live menu in
 *   between. One durable reservation serialises the remote calls, too.
 * - **`bumpQrcodeCounters` is `UPDATE … SET n = n + 1`, never
 *   read-modify-write.** Scans arrive concurrently from WeChat's own fan-out;
 *   reading 128 in two requests and writing 129 twice would make the counter
 *   drift low.
 * - **`findReplyForKeyword` sorts exact before contains and then by
 *   `sort_order`.** The reply engine must be deterministic: the same message
 *   twice has to produce the same answer, or an operator debugging a keyword
 *   sees it work every other time.
 */

/** PostgreSQL's unique-violation SQLSTATE. */
const UNIQUE_VIOLATION = '23505';

/**
 * Whether this is PostgreSQL refusing a duplicate, optionally on one named index.
 *
 * Every "is this name free?" check in this domain is a read followed by a write,
 * and the gap between them belongs to whoever else is clicking 保存. The index
 * is what actually decides; this is how the service reads that decision and
 * answers 409 instead of 500. Drizzle wraps the driver error, and a pool error
 * can wrap it again, so the chain is walked rather than peeled once.
 */
export function isUniqueViolation(error: unknown, constraint?: string): boolean {
  for (let current: unknown = error, depth = 0; current != null && depth < 5; depth += 1) {
    const candidate = current as { code?: string; constraint?: string; cause?: unknown };
    if (candidate.code === UNIQUE_VIOLATION) {
      return constraint === undefined || candidate.constraint === constraint;
    }
    current = candidate.cause;
  }
  return false;
}

// ---------------------------------------------------------------------------
// menus
// ---------------------------------------------------------------------------

export async function listMenus(
  db: DbOrTx,
  args: { offset: number; limit: number; appId: string },
): Promise<{ rows: WechatOaMenu[]; total: number }> {
  const where = isNull(wechatOaMenus.deletedAt);
  const rows = await db
    .select()
    .from(wechatOaMenus)
    .where(where)
    .orderBy(
      desc(
        sql`exists(select 1 from ${receipts} where ${receipts.menuId}=${wechatOaMenus.id} and ${receipts.appId}=${args.appId} and ${receipts.active})`,
      ),
      desc(wechatOaMenus.id),
    )
    .offset(args.offset)
    .limit(args.limit);
  const [count] = await db
    .select({ total: sql<number>`count(*)::int` })
    .from(wechatOaMenus)
    .where(where);
  return { rows, total: count?.total ?? 0 };
}

export async function findMenu(db: DbOrTx, id: number): Promise<WechatOaMenu | undefined> {
  const rows = await db
    .select()
    .from(wechatOaMenus)
    .where(and(eq(wechatOaMenus.id, id), isNull(wechatOaMenus.deletedAt)))
    .limit(1);
  return rows[0];
}

export type MenuReceipt = typeof receipts.$inferSelect;
export async function activeReceipts(db: DbOrTx, ids: number[]) {
  if (!ids.length) return [];
  return db
    .select()
    .from(receipts)
    .where(and(inArray(receipts.menuId, ids), eq(receipts.active, true)));
}

export async function findActiveMenu(db: DbOrTx, appId: string) {
  const [active] = await db
    .select({ row: wechatOaMenus, receipt: receipts })
    .from(receipts)
    .innerJoin(wechatOaMenus, eq(wechatOaMenus.id, receipts.menuId))
    .where(
      and(eq(receipts.active, true), eq(receipts.appId, appId), isNull(wechatOaMenus.deletedAt)),
    )
    .limit(1);
  return active;
}

export async function insertMenu(
  db: DbOrTx,
  values: { name: string; buttons: MenuButtons },
): Promise<WechatOaMenu> {
  const [row] = await db
    .insert(wechatOaMenus)
    .values({ name: values.name, buttons: values.buttons as WechatMenuButton[] })
    .returning();
  return row!;
}

export async function updateMenu(
  db: DbOrTx,
  id: number,
  patch: { version: number; name?: string; buttons?: MenuButtons; now: Date },
): Promise<ConditionalUpdateResult> {
  return conditionalUpdate(db, wechatOaMenus, {
    where: and(
      eq(wechatOaMenus.id, id),
      eq(wechatOaMenus.version, patch.version),
      isNull(wechatOaMenus.deletedAt),
      isNull(wechatOaMenus.publishTicket),
    ),
    set: {
      ...(patch.name === undefined ? {} : { name: patch.name }),
      ...(patch.buttons === undefined ? {} : { buttons: patch.buttons as WechatMenuButton[] }),
      version: sql`${wechatOaMenus.version}+1`,
      publishError: null,
      publishErrorSummary: null,
      updatedAt: patch.now,
    },
  });
}

export async function softDeleteMenu(
  db: DbOrTx,
  id: number,
  version: number,
  now: Date,
): Promise<ConditionalUpdateResult> {
  return conditionalUpdate(db, wechatOaMenus, {
    where: and(
      eq(wechatOaMenus.id, id),
      eq(wechatOaMenus.version, version),
      sql`not exists(select 1 from ${receipts} where ${receipts.menuId}=${wechatOaMenus.id} and ${receipts.active})`,
      eq(wechatOaMenus.isActive, false),
      isNull(wechatOaMenus.publishTicket),
      isNull(wechatOaMenus.deletedAt),
    ),
    set: { deletedAt: now, updatedAt: now },
  });
}

// Reservations serialize only local decisions. A held request can never
// change account or content. HTTP takes place after this transaction commits.
interface MenuApproval {
  version: number;
  targetAppId: string;
  requestId: string;
}
export function pendingStale(row: WechatOaMenu, now: Date) {
  return row.publishStartedAt === null || now.getTime() - row.publishStartedAt.getTime() >= 120_000;
}

export async function reserveMenu(
  tx: Tx,
  id: number,
  ticket: string,
  approval: MenuApproval,
  now: Date,
) {
  const t = wechatOaMenus;
  const { targetAppId: appId, requestId, version } = approval;
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('wechat-oa:publish',0))`);
  const [draft] = await tx
    .select()
    .from(t)
    .where(and(eq(t.id, id), isNull(t.deletedAt)))
    .for('update');
  if (!draft) return { kind: 'missing' } as const;
  if (draft.version !== version) return { kind: 'changed' } as const;
  const [prior] = await tx.select().from(receipts).where(eq(receipts.requestId, requestId));
  if (prior) {
    if (prior.menuId !== id || prior.appId !== appId || prior.version !== version)
      return { kind: 'changed' } as const;
    if (prior.status === 'accepted')
      return { kind: 'accepted', row: draft, receipt: prior } as const;
    if (prior.status !== 'pending' || draft.publishRequestId !== requestId)
      return { kind: 'changed' } as const;
  }
  const [busy] = await tx
    .select()
    .from(t)
    .where(
      and(
        isNotNull(t.publishTicket),
        isNull(t.deletedAt),
        or(eq(t.id, id), eq(t.publishAppId, appId)),
      ),
    )
    .limit(1);
  if (busy) {
    if (busy.id !== id)
      return {
        kind: 'busy',
        wait: !pendingStale(busy, now),
        recover: pendingStale(busy, now) ? busy.name : null,
      } as const;
    if (!pendingStale(busy, now)) return { kind: 'busy', wait: false, recover: null } as const;
    if (busy.publishAppId !== appId || !prior || draft.publishRequestId !== requestId)
      return { kind: 'changed' } as const;
  } else if (prior) return { kind: 'changed' } as const;
  if (!busy)
    await tx.insert(receipts).values({
      menuId: id,
      appId,
      version,
      requestId,
      name: draft.name,
      buttons: draft.buttons,
      status: 'pending',
      createdAt: now,
    });
  const [row] = await tx
    .update(t)
    .set({
      publishTicket: ticket,
      publishStartedAt: now,
      publishAppId: appId,
      publishRequestId: requestId,
      publishError: null,
      publishErrorSummary: null,
    })
    .where(and(eq(t.id, id), eq(t.version, version), isNull(t.deletedAt)))
    .returning();
  if (!row) throw new Error('菜单预约状态不一致');
  return { kind: 'reserved', row, reconcile: Boolean(busy) } as const;
}

export async function activateMenu(
  tx: Tx,
  id: number,
  ticket: string,
  approval: MenuApproval,
  now: Date,
) {
  const t = wechatOaMenus;
  const { targetAppId: appId, requestId, version } = approval;
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('wechat-oa:publish',0))`);
  // Legacy flag kept for old readers, never used to reconstruct published contents.
  await tx
    .update(t)
    .set({ isActive: false, updatedAt: now })
    .where(and(eq(t.isActive, true), isNull(t.deletedAt)));
  const [row] = await tx
    .update(t)
    .set({
      isActive: true,
      publishedAppId: appId,
      publishedAt: now,
      publishError: null,
      publishErrorSummary: null,
      publishTicket: null,
      publishStartedAt: null,
      publishRequestId: null,
      updatedAt: now,
    })
    .where(
      and(
        eq(t.id, id),
        eq(t.version, version),
        isNull(t.deletedAt),
        eq(t.publishTicket, ticket),
        eq(t.publishAppId, appId),
        eq(t.publishRequestId, requestId),
      ),
    )
    .returning();
  if (!row) return undefined;
  await tx
    .update(receipts)
    .set({ active: false })
    .where(and(eq(receipts.active, true), eq(receipts.appId, appId)));
  const [receipt] = await tx
    .update(receipts)
    .set({ status: 'accepted', active: true, resolvedAt: now })
    .where(
      and(
        eq(receipts.menuId, id),
        eq(receipts.appId, appId),
        eq(receipts.version, version),
        eq(receipts.requestId, requestId),
        eq(receipts.status, 'pending'),
      ),
    )
    .returning();
  return receipt ? { row, receipt } : undefined;
}

export async function recordMenuPublishError(
  tx: Tx,
  id: number,
  ticket: string,
  requestId: string,
  failure: { error: string; summary: string },
  now: Date,
  uncertain: boolean,
) {
  const t = wechatOaMenus;
  const result = await conditionalUpdate(tx, t, {
    where: and(
      eq(t.id, id),
      eq(t.publishTicket, ticket),
      eq(t.publishRequestId, requestId),
      isNull(t.deletedAt),
    ),
    set: {
      publishError: failure.error.slice(0, 255),
      publishErrorSummary: failure.summary.slice(0, 255),
      publishStartedAt: null,
      publishTicket: uncertain ? ticket : null,
      publishRequestId: uncertain ? requestId : null,
      updatedAt: now,
    },
  });
  if (result.won && !uncertain)
    await tx
      .update(receipts)
      .set({ status: 'refused', resolvedAt: now })
      .where(and(eq(receipts.requestId, requestId), eq(receipts.status, 'pending')));
  return result;
}

// Operator has verified the original account out of band. This never sends
// a change to either account or pretends to have received a success receipt.
export async function releasePending(
  tx: Tx,
  id: number,
  version: number,
  pendingId: string,
  operator: number,
  now: Date,
) {
  const t = wechatOaMenus;
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('wechat-oa:publish',0))`);
  const [row] = await tx
    .select()
    .from(t)
    .where(and(eq(t.id, id), eq(t.version, version), isNull(t.deletedAt)))
    .for('update');
  if (
    !row?.publishTicket ||
    !pendingStale(row, now) ||
    (row.publishRequestId ?? row.publishTicket) !== pendingId
  )
    return false;
  if (row.publishRequestId) {
    const released = await conditionalUpdate(tx, receipts, {
      set: { status: 'released', resolvedAt: now, resolvedBy: operator },
      where: and(
        eq(receipts.requestId, pendingId),
        eq(receipts.menuId, id),
        eq(receipts.status, 'pending'),
      ),
    });
    if (!released.won) return false;
  } else {
    await tx.insert(receipts).values({
      menuId: id,
      version,
      appId: row.publishAppId ?? '',
      requestId: pendingId,
      name: row.name,
      buttons: row.buttons,
      status: 'released',
      createdAt: row.publishStartedAt ?? now,
      resolvedAt: now,
      resolvedBy: operator,
    });
  }
  await tx
    .update(t)
    .set({
      version: version + 1,
      publishStartedAt: null,
      publishTicket: null,
      publishRequestId: null,
      publishError: null,
      publishErrorSummary: null,
      updatedAt: now,
    })
    .where(eq(t.id, id));
  return true;
}

// ---------------------------------------------------------------------------
// auto replies
// ---------------------------------------------------------------------------

export interface ReplyFilter {
  triggerKind?: 'subscribe' | 'keyword' | 'default';
  keyword?: string;
  isEnabled?: boolean;
  offset: number;
  limit: number;
}

export async function listReplies(
  db: DbOrTx,
  filter: ReplyFilter,
): Promise<{ rows: WechatAutoReply[]; total: number }> {
  const where = allOf(
    isNull(wechatAutoReplies.deletedAt),
    filter.triggerKind === undefined
      ? undefined
      : eq(wechatAutoReplies.triggerKind, filter.triggerKind),
    filter.keyword === undefined
      ? undefined
      : ilike(wechatAutoReplies.keyword, containsPattern(filter.keyword)),
    filter.isEnabled === undefined ? undefined : eq(wechatAutoReplies.isEnabled, filter.isEnabled),
  );
  const rows = await db
    .select()
    .from(wechatAutoReplies)
    .where(where)
    .orderBy(asc(wechatAutoReplies.sortOrder), desc(wechatAutoReplies.id))
    .offset(filter.offset)
    .limit(filter.limit);
  const [count] = await db
    .select({ total: sql<number>`count(*)::int` })
    .from(wechatAutoReplies)
    .where(where);
  return { rows, total: count?.total ?? 0 };
}

export async function findReply(db: DbOrTx, id: number): Promise<WechatAutoReply | undefined> {
  const rows = await db
    .select()
    .from(wechatAutoReplies)
    .where(and(eq(wechatAutoReplies.id, id), isNull(wechatAutoReplies.deletedAt)))
    .limit(1);
  return rows[0];
}

export type NewReply = typeof wechatAutoReplies.$inferInsert;

export async function insertReply(db: DbOrTx, values: NewReply): Promise<WechatAutoReply> {
  const [row] = await db.insert(wechatAutoReplies).values(values).returning();
  return row!;
}

export async function updateReply(
  db: DbOrTx,
  id: number,
  patch: Partial<NewReply> & { now: Date },
): Promise<ConditionalUpdateResult> {
  const { now, ...set } = patch;
  return conditionalUpdate(db, wechatAutoReplies, {
    where: and(eq(wechatAutoReplies.id, id), isNull(wechatAutoReplies.deletedAt)),
    set: { ...set, updatedAt: now },
  });
}

export async function softDeleteReply(
  db: DbOrTx,
  id: number,
  now: Date,
): Promise<ConditionalUpdateResult> {
  return conditionalUpdate(db, wechatAutoReplies, {
    where: and(eq(wechatAutoReplies.id, id), isNull(wechatAutoReplies.deletedAt)),
    set: { deletedAt: now, updatedAt: now },
  });
}

/** The singleton replies: `subscribe` and `default`. */
export async function findSingletonReply(
  db: DbOrTx,
  triggerKind: 'subscribe' | 'default',
): Promise<WechatAutoReply | undefined> {
  const rows = await db
    .select()
    .from(wechatAutoReplies)
    .where(
      and(
        eq(wechatAutoReplies.triggerKind, triggerKind),
        eq(wechatAutoReplies.isEnabled, true),
        isNull(wechatAutoReplies.deletedAt),
      ),
    )
    .limit(1);
  return rows[0];
}

/**
 * Every enabled keyword reply that this message could match, best first.
 *
 * The match itself is done in SQL so the whole table never comes back: an exact
 * hit on the message, or a `contains` rule whose keyword occurs in it. Ordering
 * puts exact first, then the operator's `sort_order`, then the oldest rule —
 * three tie-breaks so the answer cannot depend on the plan the planner picked.
 */
export async function findKeywordReplies(db: DbOrTx, message: string): Promise<WechatAutoReply[]> {
  return db
    .select()
    .from(wechatAutoReplies)
    .where(
      and(
        eq(wechatAutoReplies.triggerKind, 'keyword'),
        eq(wechatAutoReplies.isEnabled, true),
        isNull(wechatAutoReplies.deletedAt),
        sql`(
          (${wechatAutoReplies.matchMode} = 'exact' and ${wechatAutoReplies.keyword} = ${message})
          or (${wechatAutoReplies.matchMode} = 'contains' and position(${wechatAutoReplies.keyword} in ${message}) > 0)
        )`,
      ),
    )
    .orderBy(
      sql`case when ${wechatAutoReplies.matchMode} = 'exact' then 0 else 1 end`,
      asc(wechatAutoReplies.sortOrder),
      asc(wechatAutoReplies.id),
    )
    .limit(5);
}

/** Does another live rule already own this keyword? Answers the 409 before the constraint does. */
export async function keywordTaken(
  db: DbOrTx,
  keyword: string,
  exceptId?: number,
): Promise<boolean> {
  const rows = await db
    .select({ id: wechatAutoReplies.id })
    .from(wechatAutoReplies)
    .where(
      allOf(
        eq(wechatAutoReplies.triggerKind, 'keyword'),
        eq(wechatAutoReplies.keyword, keyword),
        isNull(wechatAutoReplies.deletedAt),
        exceptId === undefined ? undefined : sql`${wechatAutoReplies.id} <> ${exceptId}`,
      ),
    )
    .limit(1);
  return rows.length > 0;
}

export async function singletonTaken(
  db: DbOrTx,
  triggerKind: 'subscribe' | 'default',
  exceptId?: number,
): Promise<boolean> {
  const rows = await db
    .select({ id: wechatAutoReplies.id })
    .from(wechatAutoReplies)
    .where(
      allOf(
        eq(wechatAutoReplies.triggerKind, triggerKind),
        isNull(wechatAutoReplies.deletedAt),
        exceptId === undefined ? undefined : sql`${wechatAutoReplies.id} <> ${exceptId}`,
      ),
    )
    .limit(1);
  return rows.length > 0;
}

// ---------------------------------------------------------------------------
// media
// ---------------------------------------------------------------------------

export async function listMedia(
  db: DbOrTx,
  filter: {
    appId: string;
    permanentOnly?: boolean | undefined;
    kind?: 'image' | 'voice' | 'video' | 'thumb' | 'news';
    keyword?: string | undefined;
    offset: number;
    limit: number;
  },
): Promise<{ rows: WechatMedium[]; total: number }> {
  const where = allOf(
    filter.permanentOnly
      ? usableForReply(filter.appId)
      : or(eq(wechatMedia.appId, filter.appId), isNull(wechatMedia.appId)),
    filter.kind === undefined ? undefined : eq(wechatMedia.kind, filter.kind),
    filter.keyword ? ilike(wechatMedia.mediaId, containsPattern(filter.keyword)) : undefined,
  );
  const rows = await db
    .select()
    .from(wechatMedia)
    .where(where)
    .orderBy(desc(wechatMedia.id))
    .offset(filter.offset)
    .limit(filter.limit);
  const [count] = await db
    .select({ total: sql<number>`count(*)::int` })
    .from(wechatMedia)
    .where(where);
  return { rows, total: count?.total ?? 0 };
}

export async function findMedium(db: DbOrTx, id: number): Promise<WechatMedium | undefined> {
  const rows = await db.select().from(wechatMedia).where(eq(wechatMedia.id, id)).limit(1);
  return rows[0];
}

export type NewMedium = typeof wechatMedia.$inferInsert;

/**
 * Upsert on `(kind, media_id)`.
 *
 * Re-uploading the same attachment gives a *new* handle from WeChat, so this is
 * not the idempotency mechanism — it is what keeps a sync that re-reports a
 * handle we already hold from failing on the unique index.
 */
export async function upsertMedium(
  db: DbOrTx,
  values: NewMedium & { appId: string },
): Promise<WechatMedium | undefined> {
  const [row] = await db
    .insert(wechatMedia)
    .values(values)
    .onConflictDoUpdate({
      target: [wechatMedia.kind, wechatMedia.mediaId],
      setWhere: eq(wechatMedia.appId, values.appId),
      set: {
        missingSince: null,
        url: sql`excluded.url`,
        attachmentId: sql`excluded.attachment_id`,
        isPermanent: sql`excluded.is_permanent`,
        expiresAt: sql`excluded.expires_at`,
        updatedAt: sql`now()`,
      },
    })
    .returning();
  return row;
}

export async function deleteMedium(db: DbOrTx, id: number): Promise<number> {
  const rows = await db.delete(wechatMedia).where(eq(wechatMedia.id, id)).returning({
    id: wechatMedia.id,
  });
  return rows.length;
}

function usableForReply(appId: string) {
  return and(
    eq(wechatMedia.appId, appId),
    eq(wechatMedia.isPermanent, true),
    isNull(wechatMedia.expiresAt),
    isNull(wechatMedia.missingSince),
  );
}

export async function replyMedium(
  db: DbOrTx,
  appId: string,
  kind: 'image' | 'voice' | 'video',
  mediaId: string,
): Promise<boolean> {
  if (!appId || !mediaId) return false;
  const [row] = await db
    .select({ id: wechatMedia.id })
    .from(wechatMedia)
    .where(and(usableForReply(appId), eq(wechatMedia.kind, kind), eq(wechatMedia.mediaId, mediaId)))
    .limit(1);
  return !!row;
}

type MaterialKind = 'image' | 'video' | 'voice';
type Scan = typeof wechatMediaScans.$inferSelect;
const scans = wechatMediaScans;
export async function mediaScan(
  db: DbOrTx,
  appId: string,
  kind: MaterialKind,
  epoch: string,
): Promise<Scan> {
  const [top] = await db
    .select({ id: wechatMedia.id })
    .from(wechatMedia)
    .where(and(eq(wechatMedia.appId, appId), eq(wechatMedia.kind, kind)))
    .orderBy(desc(wechatMedia.id))
    .limit(1);
  await db
    .insert(scans)
    .values({ appId, kind, epoch, throughId: top?.id ?? 0 })
    .onConflictDoNothing();
  const [scan] = await db
    .select()
    .from(scans)
    .where(and(eq(scans.appId, appId), eq(scans.kind, kind)))
    .limit(1);
  if (!scan) throw new Error('素材同步进度已变化，请重试');
  return scan;
}

export async function recordMaterialPage(
  tx: Tx,
  scan: Scan,
  page: { items: { mediaId: string; url: string | null }[]; total: number | null },
  now: Date,
) {
  const { appId, kind, epoch, nextOffset } = scan;
  const [current] = await tx
    .select()
    .from(scans)
    .where(and(eq(scans.id, scan.id), eq(scans.nextOffset, nextOffset)))
    .for('update');
  const retry = { added: 0, unchanged: 0, review: 0, state: 'retry' as const };
  if (!current) return retry;
  const t = wechatMedia;
  const scoped = and(eq(t.appId, appId), eq(t.kind, kind), eq(t.isPermanent, true));
  const items = [...new Map(page.items.map((item) => [item.mediaId, item])).values()];
  const inserted = items.length
    ? await tx
        .insert(t)
        .values(items.map((item) => ({ ...item, kind, appId, isPermanent: true, seenScan: epoch })))
        .onConflictDoNothing()
        .returning({ id: t.id })
    : [];
  const found = items.length
    ? await tx
        .update(t)
        .set({ seenScan: epoch, missingSince: null, updatedAt: now })
        .where(
          and(
            scoped,
            inArray(
              t.mediaId,
              items.map((item) => item.mediaId),
            ),
          ),
        )
        .returning({ id: t.id })
    : [];
  const counts = { added: inserted.length, unchanged: Math.max(0, found.length - inserted.length) };
  const total = page.total;
  const offset = nextOffset + items.length;
  const consistent =
    total !== null &&
    found.length === page.items.length &&
    (scan.remoteTotal === null || scan.remoteTotal === total) &&
    offset <= total;
  if (consistent && offset < total) {
    await tx
      .update(scans)
      .set({ nextOffset: offset, remoteTotal: total })
      .where(eq(scans.id, scan.id));
    return { ...counts, review: 0, state: 'more' as const };
  }
  await tx.delete(scans).where(eq(scans.id, scan.id));
  if (!consistent) return { ...retry, ...counts };
  // Repeated IDs across pages, local removal, a legacy or other-account collision:
  // keep all history and retry. Never infer absence from them.
  const [seen] = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(t)
    .where(and(scoped, eq(t.seenScan, epoch)));
  if (seen?.n !== total) return { ...retry, ...counts };
  const pending = await tx
    .update(t)
    .set({ missingSince: sql`coalesce(${t.missingSince}, ${now.toISOString()}::timestamptz)` })
    .where(and(scoped, lte(t.id, scan.throughId), sql`${t.seenScan} is distinct from ${epoch}`))
    .returning({ id: t.id });
  return { ...counts, review: pending.length, state: 'done' as const };
}

export async function findAttachment(
  db: DbOrTx,
  id: number,
): Promise<
  | {
      id: number;
      storageKey: string;
      url: string;
      mime: string;
      size: number;
      name: string;
      driver: 'local' | 's3';
      bucket: string | null;
      storageOrigin: string | null;
    }
  | undefined
> {
  const rows = await db
    .select({
      id: attachments.id,
      storageKey: attachments.storageKey,
      driver: attachments.driver,
      bucket: attachments.bucket,
      storageOrigin: attachments.storageOrigin,
      url: attachments.url,
      mime: attachments.mime,
      size: attachments.size,
      name: attachments.name,
    })
    .from(attachments)
    .where(
      and(
        eq(attachments.id, id),
        isNull(attachments.deletedAt),
        isNull(attachments.uploadedByUserId),
        sql`(${attachments.purpose} = 'library' or
        (${attachments.purpose} is null and ${attachments.storageKey} !~ '^(uploads/)?(avatar|review|refund|private-refund)/'))`,
      ),
    )
    .limit(1);
  return rows[0];
}

// ---------------------------------------------------------------------------
// QR code categories
// ---------------------------------------------------------------------------

export async function listQrcodeCategories(
  db: DbOrTx,
): Promise<(WechatQrcodeCategory & { qrcodeCount: number })[]> {
  const rows = await db
    .select({
      id: wechatQrcodeCategories.id,
      name: wechatQrcodeCategories.name,
      sortOrder: wechatQrcodeCategories.sortOrder,
      createdAt: wechatQrcodeCategories.createdAt,
      updatedAt: wechatQrcodeCategories.updatedAt,
      deletedAt: wechatQrcodeCategories.deletedAt,
      qrcodeCount: sql<number>`(
        select count(*)::int from ${wechatQrcodes}
        where ${wechatQrcodes.categoryId} = ${wechatQrcodeCategories.id}
          and ${wechatQrcodes.deletedAt} is null
      )`,
    })
    .from(wechatQrcodeCategories)
    .where(isNull(wechatQrcodeCategories.deletedAt))
    .orderBy(asc(wechatQrcodeCategories.sortOrder), asc(wechatQrcodeCategories.id));
  return rows;
}

export async function findQrcodeCategory(
  db: DbOrTx,
  id: number,
): Promise<WechatQrcodeCategory | undefined> {
  const rows = await db
    .select()
    .from(wechatQrcodeCategories)
    .where(and(eq(wechatQrcodeCategories.id, id), isNull(wechatQrcodeCategories.deletedAt)))
    .limit(1);
  return rows[0];
}

export async function insertQrcodeCategory(
  db: DbOrTx,
  values: { name: string; sortOrder: number },
): Promise<WechatQrcodeCategory> {
  const [row] = await db.insert(wechatQrcodeCategories).values(values).returning();
  return row!;
}

export async function updateQrcodeCategory(
  db: DbOrTx,
  id: number,
  patch: { name?: string; sortOrder?: number; now: Date },
): Promise<ConditionalUpdateResult> {
  return conditionalUpdate(db, wechatQrcodeCategories, {
    where: and(eq(wechatQrcodeCategories.id, id), isNull(wechatQrcodeCategories.deletedAt)),
    set: {
      ...(patch.name === undefined ? {} : { name: patch.name }),
      ...(patch.sortOrder === undefined ? {} : { sortOrder: patch.sortOrder }),
      updatedAt: patch.now,
    },
  });
}

export async function softDeleteQrcodeCategory(
  db: DbOrTx,
  id: number,
  now: Date,
): Promise<ConditionalUpdateResult> {
  return conditionalUpdate(db, wechatQrcodeCategories, {
    where: and(eq(wechatQrcodeCategories.id, id), isNull(wechatQrcodeCategories.deletedAt)),
    set: { deletedAt: now, updatedAt: now },
  });
}

export async function countQrcodesInCategory(db: DbOrTx, categoryId: number): Promise<number> {
  const [row] = await db
    .select({ total: sql<number>`count(*)::int` })
    .from(wechatQrcodes)
    .where(and(eq(wechatQrcodes.categoryId, categoryId), isNull(wechatQrcodes.deletedAt)));
  return row?.total ?? 0;
}

// ---------------------------------------------------------------------------
// QR codes
// ---------------------------------------------------------------------------

export interface QrcodeRow extends WechatQrcode {
  categoryName: string | null;
}

export interface QrcodeFilter {
  categoryId?: number;
  keyword?: string;
  status?: 'active' | 'disabled';
  sort?: 'createdAt' | 'scanCount' | 'followCount';
  order?: 'asc' | 'desc';
  offset: number;
  limit: number;
}

export async function listQrcodes(
  db: DbOrTx,
  filter: QrcodeFilter,
): Promise<{ rows: QrcodeRow[]; total: number }> {
  const where = allOf(
    isNull(wechatQrcodes.deletedAt),
    filter.categoryId === undefined ? undefined : eq(wechatQrcodes.categoryId, filter.categoryId),
    filter.status === undefined ? undefined : eq(wechatQrcodes.status, filter.status),
    filter.keyword === undefined
      ? undefined
      : ilike(wechatQrcodes.name, containsPattern(filter.keyword)),
  );

  const column =
    filter.sort === 'scanCount'
      ? wechatQrcodes.scanCount
      : filter.sort === 'followCount'
        ? wechatQrcodes.followCount
        : wechatQrcodes.id;
  const direction = filter.order === 'asc' ? asc : desc;

  const rows = await db
    .select({
      id: wechatQrcodes.id,
      categoryId: wechatQrcodes.categoryId,
      categoryName: wechatQrcodeCategories.name,
      name: wechatQrcodes.name,
      scene: wechatQrcodes.scene,
      ticket: wechatQrcodes.ticket,
      imageUrl: wechatQrcodes.imageUrl,
      expiresAt: wechatQrcodes.expiresAt,
      replyType: wechatQrcodes.replyType,
      replyPayload: wechatQrcodes.replyPayload,
      scanCount: wechatQrcodes.scanCount,
      followCount: wechatQrcodes.followCount,
      status: wechatQrcodes.status,
      createdAt: wechatQrcodes.createdAt,
      updatedAt: wechatQrcodes.updatedAt,
      deletedAt: wechatQrcodes.deletedAt,
    })
    .from(wechatQrcodes)
    .leftJoin(wechatQrcodeCategories, eq(wechatQrcodeCategories.id, wechatQrcodes.categoryId))
    .where(where)
    .orderBy(direction(column), desc(wechatQrcodes.id))
    .offset(filter.offset)
    .limit(filter.limit);

  const [count] = await db
    .select({ total: sql<number>`count(*)::int` })
    .from(wechatQrcodes)
    .where(where);

  return { rows: rows as QrcodeRow[], total: count?.total ?? 0 };
}

export async function findQrcode(db: DbOrTx, id: number): Promise<QrcodeRow | undefined> {
  const found = await db
    .select({
      id: wechatQrcodes.id,
      categoryId: wechatQrcodes.categoryId,
      categoryName: wechatQrcodeCategories.name,
      name: wechatQrcodes.name,
      scene: wechatQrcodes.scene,
      ticket: wechatQrcodes.ticket,
      imageUrl: wechatQrcodes.imageUrl,
      expiresAt: wechatQrcodes.expiresAt,
      replyType: wechatQrcodes.replyType,
      replyPayload: wechatQrcodes.replyPayload,
      scanCount: wechatQrcodes.scanCount,
      followCount: wechatQrcodes.followCount,
      status: wechatQrcodes.status,
      createdAt: wechatQrcodes.createdAt,
      updatedAt: wechatQrcodes.updatedAt,
      deletedAt: wechatQrcodes.deletedAt,
    })
    .from(wechatQrcodes)
    .leftJoin(wechatQrcodeCategories, eq(wechatQrcodeCategories.id, wechatQrcodes.categoryId))
    .where(and(eq(wechatQrcodes.id, id), isNull(wechatQrcodes.deletedAt)))
    .limit(1);
  return found[0] as QrcodeRow | undefined;
}

/** By scene, for the webhook. Includes disabled codes: a scan still happened. */
export async function findQrcodeByScene(
  db: DbOrTx,
  scene: string,
): Promise<WechatQrcode | undefined> {
  const rows = await db
    .select()
    .from(wechatQrcodes)
    .where(and(eq(wechatQrcodes.scene, scene), isNull(wechatQrcodes.deletedAt)))
    .limit(1);
  return rows[0];
}

export async function sceneTaken(db: DbOrTx, scene: string): Promise<boolean> {
  const rows = await db
    .select({ id: wechatQrcodes.id })
    .from(wechatQrcodes)
    .where(eq(wechatQrcodes.scene, scene))
    .limit(1);
  return rows.length > 0;
}

export type NewQrcode = typeof wechatQrcodes.$inferInsert;

export async function insertQrcode(db: DbOrTx, values: NewQrcode): Promise<WechatQrcode> {
  const [row] = await db.insert(wechatQrcodes).values(values).returning();
  return row!;
}

export async function updateQrcode(
  db: DbOrTx,
  id: number,
  patch: Partial<NewQrcode> & { now: Date },
): Promise<ConditionalUpdateResult> {
  const { now, ...set } = patch;
  return conditionalUpdate(db, wechatQrcodes, {
    where: and(eq(wechatQrcodes.id, id), isNull(wechatQrcodes.deletedAt)),
    set: { ...set, updatedAt: now },
  });
}

export async function softDeleteQrcode(
  db: DbOrTx,
  id: number,
  now: Date,
): Promise<ConditionalUpdateResult> {
  return conditionalUpdate(db, wechatQrcodes, {
    where: and(eq(wechatQrcodes.id, id), isNull(wechatQrcodes.deletedAt)),
    set: { deletedAt: now, updatedAt: now },
  });
}

/** `n = n + 1` in the database. Never read-modify-write: scans arrive in parallel. */
export async function bumpQrcodeCounters(
  db: DbOrTx,
  id: number,
  args: { scan: boolean; follow: boolean; now: Date },
): Promise<void> {
  await db
    .update(wechatQrcodes)
    .set({
      ...(args.scan ? { scanCount: sql`${wechatQrcodes.scanCount} + 1` } : {}),
      ...(args.follow ? { followCount: sql`${wechatQrcodes.followCount} + 1` } : {}),
      updatedAt: args.now,
    })
    .where(eq(wechatQrcodes.id, id));
}

export async function beginDelivery(tx: Tx, eventHash: string, now: Date, expiresAt: Date) {
  // Bounded opportunistic cleanup; the expiry index keeps historical events
  // off this hot path. No raw sender identifiers or reply bodies are stored.
  await tx.execute(sql`delete from ${deliveries} where ${deliveries.eventHash} in (
 select ${deliveries.eventHash} from ${deliveries} where ${deliveries.expiresAt}<=${now}
 order by ${deliveries.expiresAt} limit 32 for update skip locked)`);
  const [row] = await tx
    .insert(deliveries)
    .values({ eventHash, expiresAt })
    .onConflictDoNothing()
    .returning({ key: deliveries.eventHash });
  return Boolean(row);
}

export async function firstScanInWindow(
  tx: Tx,
  id: number,
  openid: string,
  windowMs: number,
  now: Date,
) {
  if (windowMs <= 0 || !openid) return true;
  const key = JSON.stringify([id, openid]);
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${key},1705))`);
  const [recent] = await tx
    .select({ id: wechatQrcodeScans.id })
    .from(wechatQrcodeScans)
    .where(
      and(
        eq(wechatQrcodeScans.qrcodeId, id),
        eq(wechatQrcodeScans.openid, openid),
        sql`${wechatQrcodeScans.createdAt}>${new Date(now.getTime() - windowMs)}`,
      ),
    )
    .limit(1);
  return !recent;
}
export async function insertScan(db: DbOrTx, values: NewWechatQrcodeScan): Promise<void> {
  await db.insert(wechatQrcodeScans).values(values);
}

export interface ScanRow {
  id: number;
  userId: number | null;
  nickname: string | null;
  avatar: string | null;
  openid: string | null;
  isNewFollower: boolean;
  createdAt: Date;
}

export async function listScans(
  db: DbOrTx,
  args: { qrcodeId: number; offset: number; limit: number },
): Promise<{ rows: ScanRow[]; total: number }> {
  const where = eq(wechatQrcodeScans.qrcodeId, args.qrcodeId);
  const rows = await db
    .select({
      id: wechatQrcodeScans.id,
      userId: wechatQrcodeScans.userId,
      nickname: users.nickname,
      avatar: users.avatarUrl,
      openid: wechatQrcodeScans.openid,
      isNewFollower: wechatQrcodeScans.isNewFollower,
      createdAt: wechatQrcodeScans.createdAt,
    })
    .from(wechatQrcodeScans)
    .leftJoin(users, eq(users.id, wechatQrcodeScans.userId))
    .where(where)
    .orderBy(desc(wechatQrcodeScans.id))
    .offset(args.offset)
    .limit(args.limit);
  const [count] = await db
    .select({ total: sql<number>`count(*)::int` })
    .from(wechatQrcodeScans)
    .where(where);
  return { rows: rows as ScanRow[], total: count?.total ?? 0 };
}

export interface ScanStatPoint {
  date: string;
  scans: number;
  newFollowers: number;
}

/**
 * Daily buckets in Asia/Shanghai.
 *
 * The timezone is in the SQL rather than in JavaScript because a day boundary
 * computed from the server's `TZ` is a different report on a machine in another
 * region, and this number is read next to WeChat's own, which is Beijing time.
 */
export async function qrcodeStatPoints(
  db: DbOrTx,
  args: { qrcodeId: number; from: Date; to: Date },
): Promise<ScanStatPoint[]> {
  const rows = await db
    .select({
      date: sql<string>`to_char(${wechatQrcodeScans.createdAt} at time zone 'Asia/Shanghai', 'YYYY-MM-DD')`,
      scans: sql<number>`count(*)::int`,
      newFollowers: sql<number>`count(*) filter (where ${wechatQrcodeScans.isNewFollower})::int`,
    })
    .from(wechatQrcodeScans)
    .where(
      and(
        eq(wechatQrcodeScans.qrcodeId, args.qrcodeId),
        gte(wechatQrcodeScans.createdAt, args.from),
        lte(wechatQrcodeScans.createdAt, args.to),
      ),
    )
    .groupBy(sql`1`)
    .orderBy(sql`1`);
  return rows;
}

export async function countUniqueScanners(db: DbOrTx, qrcodeId: number): Promise<number> {
  const [row] = await db
    .select({
      total: sql<number>`count(distinct coalesce(${wechatQrcodeScans.openid}, ${wechatQrcodeScans.userId}::text))::int`,
    })
    .from(wechatQrcodeScans)
    .where(eq(wechatQrcodeScans.qrcodeId, qrcodeId));
  return row?.total ?? 0;
}

// ---------------------------------------------------------------------------
// identities — the subscribe/unsubscribe events
// ---------------------------------------------------------------------------

export async function findIdentityByOpenid(
  db: DbOrTx,
  openid: string,
  appId: string,
): Promise<{ id: number; userId: number; subscribed: boolean } | undefined> {
  const rows = await db
    .select({
      id: wechatIdentities.id,
      userId: wechatIdentities.userId,
      subscribed: wechatIdentities.subscribed,
    })
    .from(wechatIdentities)
    .where(
      and(
        eq(wechatIdentities.platform, 'oa'),
        eq(wechatIdentities.openid, openid),
        eq(wechatIdentities.appId, appId),
      ),
    )
    .limit(1);
  return rows[0];
}

/**
 * Records a follow / unfollow against an identity we already know.
 *
 * It deliberately does **not** create one. An identity is created by the login
 * flow, where the user record and the profile come from; inventing a half-row
 * here would give the shop a customer with no account who cannot be merged with
 * the real one when they eventually log in.
 */
export async function setSubscribed(
  db: DbOrTx,
  args: { appId: string; openid: string; subscribed: boolean; now: Date },
): Promise<ConditionalUpdateResult> {
  return conditionalUpdate(db, wechatIdentities, {
    where: and(
      eq(wechatIdentities.platform, 'oa'),
      eq(wechatIdentities.openid, args.openid),
      eq(wechatIdentities.appId, args.appId),
    ),
    set: {
      subscribed: args.subscribed,
      ...(args.subscribed ? { subscribedAt: args.now } : { unsubscribedAt: args.now }),
      updatedAt: args.now,
    },
  });
}
