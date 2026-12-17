import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Queue } from 'bullmq';
import Redis from 'ioredis';
import { z } from 'zod';
import { defineJob, indexJobs } from './define-job';
import { allJobs } from './jobs.gen';
import { enqueueCommand } from './enqueue';
import { workerHealth } from '@shop/core/kernel';
import { syncRepeatables, verifySchedules } from './main';

/**
 * `syncRepeatables` against a real Redis.
 *
 * BullMQ keeps schedules in Redis, not in the code, so a cron that changed or
 * a job that was deleted keeps firing on the old schedule until something
 * removes it. That "something" is this function, and it is exactly the kind of
 * code that rots silently, so it gets a real test.
 */

let redis: Redis;
let queue: Queue;
const QUEUE = 'test-worker';
const logger = { info: () => {} };

beforeAll(async () => {
  const url = process.env.SHOP_TEST_REDIS_URL;
  if (!url) throw new Error('SHOP_TEST_REDIS_URL missing — run through the int project');
  redis = new Redis(url, { db: 15, maxRetriesPerRequest: null });
  queue = new Queue(QUEUE, { connection: redis });
}, 180_000);

afterAll(async () => {
  await queue?.close();
  redis?.disconnect();
});

beforeEach(async () => {
  await redis.flushdb();
});

const fakeJob = (name: string, every: number) =>
  defineJob({ name, schema: z.object({}).default({}), repeat: { every }, handler: async () => {} });

it('the operator CLI puts image jobs on the custom queue with their declared attempts', async () => {
  const url = new URL(process.env.SHOP_TEST_REDIS_URL!);
  url.pathname = '/15';
  vi.stubEnv('DATABASE_URL', process.env.SHOP_TEST_PG_URL);
  vi.stubEnv('REDIS_URL', url.href);
  vi.stubEnv('QUEUE_NAME', QUEUE);
  try {
    const output = { log: vi.fn(), error: vi.fn() };
    for (const args of [
      ['storage.backfillImageVariants'],
      ['storage.generateImageVariants', '{"attachmentId":"1"}'],
    ]) {
      expect(await enqueueCommand(args, allJobs, output)).toBe(0);
    }
    const jobs = await queue.getWaiting();
    expect(jobs).toHaveLength(2);
    for (const job of jobs) {
      expect(job.opts.attempts).toBe(3);
      if (job.name === 'storage.backfillImageVariants')
        expect(job.data).toMatchObject({ runId: expect.any(String) });
      expect(job.opts.attempts).toBe(indexJobs(allJobs).get(job.name)?.attempts);
    }
  } finally {
    vi.unstubAllEnvs();
  }
});

describe('syncRepeatables', () => {
  it('creates a scheduler for every repeatable job and none for the rest', async () => {
    const jobs = indexJobs([
      fakeJob('system.alpha', 1000),
      defineJob({
        name: 'system.onDemand',
        schema: z.object({}).default({}),
        handler: async () => {},
      }),
    ]);
    await syncRepeatables(queue, jobs, logger);

    const schedulers = await queue.getJobSchedulers();
    expect(schedulers.map((s) => s.name ?? s.key)).toEqual(['system.alpha']);
  });

  it('rechecks critical schedules, repairs missing ones and yields to the new release', async () => {
    const health = workerHealth(QUEUE, 'build1');
    const jobs = indexJobs(allJobs);
    await verifySchedules(redis, queue, jobs, logger, health, true);
    await queue.removeJobScheduler('system.dispatchEffects');
    await queue.upsertJobScheduler('other.schedule', { every: 1000 });
    await verifySchedules(redis, queue, jobs, logger, health);
    expect((await queue.getJobSchedulers()).map((s) => s.key)).toEqual(
      expect.arrayContaining(['system.dispatchEffects', 'other.schedule']),
    );
    await redis.set(health.authority, 'build2');
    await queue.removeJobScheduler('system.dispatchEffects');
    await expect(verifySchedules(redis, queue, jobs, logger, health)).rejects.toThrow(
      'generation changed',
    );
    expect((await queue.getJobSchedulers()).map((s) => s.key)).not.toContain(
      'system.dispatchEffects',
    );
  });

  it('removes a schedule whose job no longer exists', async () => {
    await syncRepeatables(queue, indexJobs([fakeJob('system.retired', 1000)]), logger);
    expect(await queue.getJobSchedulers()).toHaveLength(1);

    await syncRepeatables(queue, indexJobs([fakeJob('system.alpha', 1000)]), logger);
    const schedulers = await queue.getJobSchedulers();
    expect(schedulers.map((s) => s.name ?? s.key)).toEqual(['system.alpha']);
  });

  it('validates the whole registry before removing or adding schedules', async () => {
    await syncRepeatables(queue, indexJobs([fakeJob('system.old', 1000)]), logger);
    const draft = indexJobs([fakeJob('system.next', 2000)]);
    draft.get('system.next')!.attempts = -1;
    await expect(syncRepeatables(queue, draft, logger)).rejects.toThrow(/attempts/);
    expect((await queue.getJobSchedulers()).map((s) => s.name)).toEqual(['system.old']);
  });
  it('updates a schedule in place when its interval changes', async () => {
    await syncRepeatables(queue, indexJobs([fakeJob('system.alpha', 1000)]), logger);
    await syncRepeatables(queue, indexJobs([fakeJob('system.alpha', 60_000)]), logger);

    const schedulers = await queue.getJobSchedulers();
    expect(schedulers).toHaveLength(1);
    expect(Number(schedulers[0]?.every)).toBe(60_000);
  });

  it('is idempotent — running it twice changes nothing', async () => {
    const jobs = indexJobs([fakeJob('system.alpha', 1000), fakeJob('system.beta', 2000)]);
    await syncRepeatables(queue, jobs, logger);
    const first = await queue.getJobSchedulers();
    await syncRepeatables(queue, jobs, logger);
    const second = await queue.getJobSchedulers();
    expect(second.map((s) => s.key).sort()).toEqual(first.map((s) => s.key).sort());
  });

  it('schedules the real job set this worker ships with', async () => {
    await syncRepeatables(queue, indexJobs(allJobs), logger);
    const names = (await queue.getJobSchedulers()).map((s) => s.name ?? s.key).sort();
    // Every scheduled job this worker ships with really got a scheduler, and
    // nothing was registered twice. Not a literal list: every domain adds jobs,
    // and a literal list would make each of them edit this file.
    const scheduled = allJobs
      .filter((definition) => definition.repeat && !definition.disabled)
      .map((definition) => definition.name)
      .sort();
    expect(names).toEqual(scheduled);
    expect(names).toEqual(
      expect.arrayContaining([
        'system.dispatchEffects',
        'system.heartbeat',
        'system.pruneSessions',
      ]),
    );
  });

  it('OPS-018 — bounds the failed runs a schedule keeps in Redis', async () => {
    // Redis runs `noeviction`: a sweep failing every five seconds through an
    // outage must not fill it until sessions cannot be written.
    await syncRepeatables(queue, indexJobs([fakeJob('system.alpha', 1000)]), logger);
    const [scheduler] = await queue.getJobSchedulers();
    expect(scheduler?.template?.opts).toMatchObject({
      removeOnComplete: { count: 100 },
      removeOnFail: { age: 24 * 3600, count: 200 },
    });
  });

  it('uses Asia/Shanghai for a cron schedule', async () => {
    const nightly = defineJob({
      name: 'system.nightly',
      schema: z.object({}).default({}),
      repeat: { pattern: '20 3 * * *' },
      handler: async () => {},
    });
    await syncRepeatables(queue, indexJobs([nightly]), logger);
    const [scheduler] = await queue.getJobSchedulers();
    expect(scheduler?.pattern).toBe('20 3 * * *');
    expect(scheduler?.tz).toBe('Asia/Shanghai');
  });
});
