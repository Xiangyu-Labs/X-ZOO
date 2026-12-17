import { createBullQueue } from '@shop/core/kernel/queue-bullmq';
import { Queue } from 'bullmq';
import Redis from 'ioredis';
import { expect, it, vi } from 'vitest';
import { start } from './main';

// Keep the production boot path, real Redis and BullMQ processor. Replace only
// the job registry so no recurring business job can run in this test.
const handler = vi.hoisted(() => vi.fn<() => Promise<void>>());
vi.mock('./jobs.gen', async () => {
  const { z } = await import('zod');
  return {
    allJobs: [
      { name: 'test.probe', schema: z.object({ sequence: z.number() }), concurrency: 4, handler },
    ],
  };
});

it('drains the Web producer’s non-default queue without exceeding WORKER_CONCURRENCY=1', async () => {
  const url = new URL(process.env.SHOP_TEST_REDIS_URL!);
  url.pathname = '/14';
  const name = 'shop-drill';
  const connection = new Redis(url.href, { maxRetriesPerRequest: null });
  const producer = createBullQueue({ connection, queueName: name });
  const queue = new Queue(name, { connection });
  vi.stubEnv('DATABASE_URL', process.env.SHOP_TEST_PG_URL);
  vi.stubEnv('REDIS_URL', url.href);
  vi.stubEnv('QUEUE_NAME', name);
  vi.stubEnv('WORKER_CONCURRENCY', '1');
  vi.stubEnv('LOG_LEVEL', 'silent');
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  handler.mockReturnValue(blocked);
  let worker: Awaited<ReturnType<typeof start>> | undefined;
  try {
    await connection.flushdb();
    for (let sequence = 0; sequence < 3; sequence += 1) {
      await producer.enqueue('test.probe', { sequence });
    }
    worker = await start();
    await vi.waitFor(() => expect(handler).toHaveBeenCalled(), { timeout: 5000 });
    expect(await queue.getActiveCount()).toBe(1);
    expect(await queue.getWaitingCount()).toBe(2);
    const drain = worker.stop();
    expect(worker.stop()).toBe(drain);
    release();
    await drain;
    expect(handler).toHaveBeenCalledOnce();
    expect(await queue.getWaitingCount()).toBe(2);
  } finally {
    release();
    await worker?.stop();
    await producer.close();
    await queue.close();
    connection.disconnect();
    vi.unstubAllEnvs();
  }
});
