import { SummarizedError } from '../kernel/error-summary';
import type { Ctx } from '../kernel/context';

// BullMQ uses an offline queue: a disconnected Redis can hold an add without
// rejecting. Bound the post-commit fast path as well as the Worker retry.
// The original command may still run later, so keep the same durable jobId.
export async function enqueueByDeadline(enqueue: Promise<void>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () =>
        reject(
          new SummarizedError('order queue timed out', '订单定时任务排队超时，请检查队列连接'),
        ),
      1000,
    );
  });
  try {
    await Promise.race([enqueue, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** Cleanup has no bearing on the committed outcome; stale jobs verify current state. */
export async function clearOrderJobs(ctx: Ctx, keys: readonly string[]) {
  let cursor = 0;
  const worker = async () => {
    while (cursor < keys.length) {
      const key = keys[cursor++]!;
      try {
        await ctx.queue.cancel(key);
      } catch (error) {
        ctx.logger.warn({ err: error, job: key }, 'order job cleanup deferred');
      }
    }
  };
  try {
    await enqueueByDeadline(
      Promise.all(Array.from({ length: Math.min(keys.length, 4) }, worker)).then(() => undefined),
    );
  } catch (error) {
    cursor = keys.length;
    ctx.logger.warn({ err: error, count: keys.length }, 'order job cleanup timed out');
  }
}
