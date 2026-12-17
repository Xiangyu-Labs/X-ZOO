import { createTestDatabase } from '@shop/testing';
import { createFailureMailbox } from './failure-mailbox';
import { recordFailedJob, listUnresolvedJobs } from '@shop/core/kernel';
import { createBullQueue } from '@shop/core/kernel/queue-bullmq';
import { Queue } from 'bullmq';
import Redis from 'ioredis';
import { expect, it, vi } from 'vitest';
import { start } from './main';

// Keep the production boot path, real Redis and BullMQ processor. Replace only
// the job registry so no recurring business job can run in this test.
const image = vi.hoisted(() => vi.fn<() => Promise<void>>());
const funds = vi.hoisted(() => vi.fn<() => Promise<void>>());
const handler = vi.hoisted(() => vi.fn<() => Promise<void>>());
vi.mock('./jobs.gen', async () => {
  const { z } = await import('zod');
  return {
    allJobs: [
      ...['storage.generateImageVariants', 'storage.backfillImageVariants'].map((name) => ({
        name,
        schema: z.object({}),
        concurrency: 1,
        handler: image,
      })),
      {
        name: 'payment.closeExpiredPayments',
        schema: z.object({}),
        concurrency: 1,
        handler: funds,
      },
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

it('does not let thumbnail queues block payments, or lose failed receipts on database interruption', async () => {
  const url = new URL(process.env.SHOP_TEST_REDIS_URL!);
  url.pathname = '/14';
  const name = 'shop-budget';
  const isolated = await createTestDatabase();
  const connection = new Redis(url.href, { maxRetriesPerRequest: null });
  const producer = createBullQueue({ connection, queueName: name });
  vi.stubEnv('DATABASE_URL', isolated.url);
  vi.stubEnv('REDIS_URL', url.href);
  vi.stubEnv('QUEUE_NAME', name);
  vi.stubEnv('WORKER_CONCURRENCY', '4');
  vi.stubEnv('LOG_LEVEL', 'silent');
  let release!: () => void;
  image.mockReturnValue(
    new Promise<void>((resolve) => {
      release = resolve;
    }),
  );
  let running: Awaited<ReturnType<typeof start>> | undefined;
  try {
    await connection.flushdb();
    for (let i = 0; i < 16; i++)
      await producer.enqueue(
        i % 2 ? 'storage.generateImageVariants' : 'storage.backfillImageVariants',
        {},
      );
    await producer.enqueue('payment.closeExpiredPayments', {});
    running = await start();
    await vi.waitFor(() => expect(funds).toHaveBeenCalledOnce(), { timeout: 5000 });
    expect(image).toHaveBeenCalledOnce();
    release();
    await vi.waitFor(() => expect(image.mock.calls.length).toBeGreaterThan(1), { timeout: 5000 });

    const { db } = running.container.ctx;
    const queue = 'receipt-drill';
    let time = 1_000_000;
    const offline = createFailureMailbox({
      redis: connection,
      queue,
      now: () => time,
      write: async () => {
        throw new Error('test unavailable');
      },
      warn: vi.fn(),
    });
    const job = { id: '42', name: 'test.probe', timestamp: time };
    await offline.store(job, 3, new Error('private exception'));
    await offline.drain();
    expect(await listUnresolvedJobs(db, queue)).toHaveLength(0);
    time += 31_000;
    const restored = createFailureMailbox({
      redis: connection,
      queue,
      now: () => time,
      write: (r) => recordFailedJob(db, r),
      warn: vi.fn(),
    });
    await restored.flush();
    await restored.store(job, 3, new Error('private exception'));
    await restored.drain();
    const rows = await listUnresolvedJobs(db, queue);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      jobName: job.name,
      error: 'job exhausted',
      payload: {},
      attempts: 3,
    });
  } finally {
    release();
    await running?.stop();
    await isolated.drop();
    await producer.close();
    connection.disconnect();
    vi.unstubAllEnvs();
  }
});
