import { describe, expect, it, vi } from 'vitest';
import type { Ctx } from '../kernel/context';
import {
  ACTIVITY_VIEWS_PENDING_KEY,
  foldActivityViews,
  recordActivityView,
} from './groupbuy.views';

function makeFakeRedis(initial: Record<string, number> = {}) {
  const hash = new Map<string, number>(Object.entries(initial));
  let inFlight: string[] = [];
  const redis = {
    hincrby: vi.fn(async (_key: string, field: string, by: number) => {
      const next = (hash.get(field) ?? 0) + by;
      hash.set(field, next);
      return next;
    }),
    eval: vi.fn(async (_script: string, count: number, _key: string, ...args: string[]) => {
      if (count === 1) {
        if (inFlight[1] === args[0]) inFlight = [];
        return 1;
      }
      if (!inFlight.length && hash.size > 0) {
        inFlight = ['_batch', args[1]!];
        for (const [key, value] of hash) inFlight.push(key, String(value));
        hash.clear();
      }
      return inFlight;
    }),
    inflight: () => inFlight,
    snapshot: () => Object.fromEntries(hash),
  };
  return redis;
}

function makeCtx(
  redis: ReturnType<typeof makeFakeRedis>,
  executeImpl?: () => Promise<unknown>,
): Ctx {
  const tx = {
    execute: vi.fn(
      executeImpl ??
        (async () => ({
          rows: [{ activities: 2, views: 3 }],
        })),
    ),
  };
  return {
    redis: redis as unknown as Ctx['redis'],
    logger: {
      warn: vi.fn(),
      info: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    } as unknown as Ctx['logger'],
    withTx: vi.fn(async (fn: (tx: never) => Promise<unknown>) => fn(tx as never)),
  } as unknown as Ctx;
}

describe('groupbuy activity view buffering & folding', () => {
  it('records view increments into Redis and never throws on Redis errors', async () => {
    const redis = makeFakeRedis();
    const ctx = makeCtx(redis);
    await recordActivityView(ctx, 10);
    await recordActivityView(ctx, 10);
    await recordActivityView(ctx, 20);
    expect(redis.hincrby).toHaveBeenCalledWith(ACTIVITY_VIEWS_PENDING_KEY, '10', 1);
    expect(redis.snapshot()).toEqual({ '10': 2, '20': 1 });

    redis.hincrby.mockRejectedValueOnce(new Error('redis down'));
    await expect(recordActivityView(ctx, 10)).resolves.toBeUndefined();
    expect(ctx.logger.warn).toHaveBeenCalledTimes(1);
  });

  it('drains pending views and folds them in one transaction', async () => {
    const redis = makeFakeRedis({ '10': 2, '20': 1 });
    const ctx = makeCtx(redis);
    expect(await foldActivityViews(ctx)).toEqual({ activities: 2, views: 3 });
    expect(redis.snapshot()).toEqual({});
    expect(await foldActivityViews(ctx)).toEqual({ activities: 0, views: 0 });
  });

  it('keeps the immutable batch apart from new arrivals until a successful retry', async () => {
    const redis = makeFakeRedis({ '10': 2, '20': 1 });
    const ctx = makeCtx(redis, async () => {
      throw new Error('db timeout');
    });
    await expect(foldActivityViews(ctx)).rejects.toThrow('db timeout');
    const batch = redis.inflight();
    expect(batch.slice(2)).toEqual(['10', '2', '20', '1']);
    await recordActivityView(ctx, 10);
    expect(redis.snapshot()).toEqual({ '10': 1 });
    await expect(foldActivityViews(ctx)).rejects.toThrow('db timeout');
    expect(redis.inflight()).toEqual(batch);
    expect(await foldActivityViews(makeCtx(redis))).toEqual({ activities: 2, views: 3 });
    expect(redis.inflight()).toEqual([]);
    expect(redis.snapshot()).toEqual({ '10': 1 });
  });
});
