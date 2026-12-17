import type { Ctx } from './context';

/** Isolate each transaction: the next sweep must be able to get past a
 * permanently failing first record, even with a one-row page. Diagnostics
 * deliberately omit exception bodies (they can contain SQL and user data). */
export async function sweepRows(
  ctx: Ctx,
  phase: string,
  ids: readonly number[],
  visit: (id: number) => Promise<void>,
  defer: (id: number, until: Date) => Promise<void>,
) {
  let errors = 0;
  let untracked = 0;
  for (const id of ids) {
    try {
      await visit(id);
    } catch {
      errors++;
      ctx.logger.warn({ phase, id }, 'sweep: item failed');
      try {
        await defer(id, new Date(ctx.clock.now().getTime() + 120_000));
      } catch {
        untracked++;
      }
    }
  }
  if (errors)
    ctx.logger.error({ phase, errors, untracked, scanned: ids.length }, 'sweep: retry required');
  if (untracked) throw new Error('sweep: failed to persist retry deadline');
}
