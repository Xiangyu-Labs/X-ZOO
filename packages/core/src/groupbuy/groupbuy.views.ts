import { randomUUID } from 'node:crypto';
import type { Ctx } from '../kernel/context';
import * as repo from './groupbuy.repo';

// A move is atomic, not destructive. A late worker can only acknowledge the
// batch it submitted; subsequent page views accumulate in the original hash.
export const ACTIVITY_VIEWS_PENDING_KEY = 'groupbuy:views:pending';
const IN_FLIGHT = 'groupbuy:views:in-flight';
const TAKE = `
if redis.call('exists', KEYS[2])==0 then
 if redis.call('exists', KEYS[1])==0 then return {} end
 redis.call('rename',KEYS[1],KEYS[2])
 redis.call('hset',KEYS[2],'_batch',ARGV[1])
end
return redis.call('hgetall',KEYS[2])
`;
const ACK = `
if redis.call('hget',KEYS[1],'_batch')==ARGV[1] then
 return redis.call('del',KEYS[1])
end
return 0
`;

export async function recordActivityView(ctx: Ctx, activityId: number): Promise<void> {
  try {
    await ctx.redis.hincrby(ACTIVITY_VIEWS_PENDING_KEY, String(activityId), 1);
  } catch {
    ctx.logger.warn(
      { activityId, key: ACTIVITY_VIEWS_PENDING_KEY },
      'groupbuy: record activity view failed',
    );
  }
}

export async function foldActivityViews(ctx: Ctx): Promise<{ activities: number; views: number }> {
  const raw = (await ctx.redis.eval(
    TAKE,
    2,
    ACTIVITY_VIEWS_PENDING_KEY,
    IN_FLIGHT,
    randomUUID(),
  )) as string[];
  if (!Array.isArray(raw) || !raw.length) return { activities: 0, views: 0 };
  let batchId = '';
  const entries: { activityId: number; delta: number }[] = [];
  for (let i = 0; i < raw.length; i += 2) {
    if (raw[i] === '_batch') {
      batchId = raw[i + 1] ?? '';
      continue;
    }
    const activityId = Number(raw[i]),
      delta = Number(raw[i + 1]);
    if (
      !Number.isSafeInteger(activityId) ||
      activityId < 1 ||
      !Number.isSafeInteger(delta) ||
      delta < 1
    ) {
      ctx.logger.error({ key: IN_FLIGHT }, 'groupbuy: invalid view entry');
      continue;
    }
    entries.push({ activityId, delta });
  }
  if (!batchId) throw new Error('groupbuy: view batch identity missing');
  const result = await ctx.withTx((tx) => repo.foldActivityViews(tx, batchId, entries));
  await ctx.redis.eval(ACK, 1, IN_FLIGHT, batchId);
  return result;
}
