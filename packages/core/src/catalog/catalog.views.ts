import type { Ctx } from '../kernel/context';
import * as repo from './catalog.repo';

/**
 * 商品浏览量, folded from `product_events` by the worker.
 *
 * A product view is one `product_events` row — the record browse history and
 * the traffic report already read. `products.views`, the number on the admin
 * list and the product card, is a denormalised count of those rows. Bumping it
 * with `UPDATE products SET views = views + 1` on every detail request would
 * put every viewer of one product in a queue on that product's row lock. So the
 * request only inserts, and this folds the new rows in, one statement per
 * batch.
 *
 * **The watermark** and the counter now advance in a single transaction.
 * Import the old Redis cursor once, then keep that key as a compatibility
 * mirror for a controlled rollback. Never run different worker versions
 * concurrently during the transition.
 *
 * **The grace period.** Ids are handed out at insert, not at commit, so the
 * fold only reaches events at least `graceMs` old: a view whose transaction
 * runs longer than the grace period can still be omitted from this display statistic.
 */

export const VIEW_WATERMARK_KEY = 'catalog:views:folded-through';

export interface FoldViewsOptions {
  /** Event ids per statement. */
  batchSize?: number;
  /** Batches per run; the next run carries on. */
  maxBatches?: number;
  /** Only events at least this old (database clock) are folded. */
  graceMs?: number;
}

export interface FoldViewsReport {
  /** The watermark was missing and has just been set; nothing was folded. */
  initialised: boolean;
  batches: number;
  products: number;
  views: number;
  /** The watermark after the run. */
  through: number | null;
}

const MIRROR = `
local v=redis.call('get',KEYS[1])
if (not v) or (not tonumber(v)) or tonumber(v)<tonumber(ARGV[1]) then
  redis.call('set',KEYS[1],ARGV[1])
end
return 1
`;

export async function foldProductViews(
  ctx: Ctx,
  options: FoldViewsOptions = {},
): Promise<FoldViewsReport> {
  const batchSize = options.batchSize ?? 50_000;
  const maxBatches = options.maxBatches ?? 20;
  const graceMs = options.graceMs ?? 10_000;
  const report: FoldViewsReport = {
    initialised: false,
    batches: 0,
    products: 0,
    views: 0,
    through: null,
  };

  if (
    !Number.isSafeInteger(batchSize) ||
    batchSize < 1 ||
    !Number.isSafeInteger(maxBatches) ||
    maxBatches < 1
  )
    throw new RangeError('invalid fold limits');
  let seed: number | undefined;
  if ((await repo.viewCursor(ctx.db)) === undefined) {
    const stored = await ctx.redis.get(VIEW_WATERMARK_KEY);
    if (stored && /^[0-9]+$/.test(stored)) seed = Number(stored);
  }
  do {
    const result = await ctx.withTx((tx) => repo.foldViewBatch(tx, { seed, batchSize, graceMs }));
    report.through = result.through;
    report.initialised = result.initialised;
    if (!result.folded) break;
    report.batches++;
    report.products += result.folded.products;
    report.views += result.folded.views;
    if (!result.more) break;
  } while (report.batches < maxBatches);
  try {
    await ctx.redis.eval(MIRROR, 1, VIEW_WATERMARK_KEY, String(report.through));
  } catch {
    ctx.logger.warn({ through: report.through }, 'catalog: compatibility view watermark stale');
  }
  return report;
}
