import { Queue, Worker, DelayedError, type Job } from 'bullmq';
import { buildWorkerContainer, type WorkerContainer } from './container';
import { enqueueCommand } from './enqueue';
import { createFailureMailbox, jobIdentity } from './failure-mailbox';
import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import type Redis from 'ioredis';
import { indexJobs, parsePayload, type AnyJobDefinition } from './define-job';
import { createShutdown } from './shutdown';
import { createKeyedGate } from './job-gate';
import { createJobHeartbeat } from './job-heartbeat';
import { allJobs } from './jobs.gen';
import {
  recordFailedJob,
  workerHealth,
  beatWorker,
  stopWorkerBeat,
  SCHEDULE_CHECK_MS,
} from '@shop/core/kernel';

/**
 * The worker process.
 *
 * One container for queued and scheduled work: BullMQ handles both on-demand
 * jobs and repeatable schedules, and the repeatable schedule is *declared* by
 * each job rather than configured somewhere else.
 *
 * Two operational promises:
 *  - **liveness**: the loop, completion and scheduler verification are
 *    independent per-process proofs. Only the loop controls liveness.
 *  - **graceful shutdown**: SIGTERM stops accepting new jobs and waits up to
 *    `SHUTDOWN_TIMEOUT_MS` for the in-flight ones, so a redeploy does not tear
 *    a half-finished payment notification in two.
 */

export async function start(): Promise<{ stop: () => Promise<void>; container: WorkerContainer }> {
  const container = buildWorkerContainer();
  const { ctx, env, logger } = { ...container, logger: container.ctx.logger };

  const jobs = indexJobs(allJobs);
  logger.info({ jobs: [...jobs.keys()] }, 'worker starting');

  // -- repeatable schedules -------------------------------------------------
  const queue = new Queue(env.QUEUE_NAME, { connection: container.queueRedis });
  const health = workerHealth(env.QUEUE_NAME, process.env.APP_VERSION ?? 'dev');
  const id = randomUUID();
  const host = hostname();
  const schedules = async (boot = false) => {
    await verifySchedules(container.redis, queue, jobs, logger, health, boot);
    await container.redis.set(
      health.schedule(id),
      String(ctx.clock.nowMs()),
      'PX',
      3 * SCHEDULE_CHECK_MS,
    );
  };
  await schedules(true);

  // -- the worker -----------------------------------------------------------
  const maxConcurrency = env.WORKER_CONCURRENCY;
  const stopping = new AbortController();
  const gate = createKeyedGate();
  const mailbox = createFailureMailbox({
    queue: env.QUEUE_NAME,
    redis: container.redis,
    now: () => ctx.clock.nowMs(),
    write: (input) => recordFailedJob(ctx.db, input),
    warn: (message) => logger.warn(message),
  });
  const retryFailures = setInterval(() => void mailbox.flush(), 10_000);
  retryFailures.unref();
  void mailbox.flush();
  let background = 0;

  const worker = new Worker(
    env.QUEUE_NAME,
    async (job: Job, token) => {
      const definition = jobs.get(job.name);
      if (!definition) {
        await mailbox.store(job, job.attemptsMade + 1, undefined, true);
        void mailbox.flush();
        return;
      }
      const image =
        job.name === 'storage.generateImageVariants' ||
        job.name === 'storage.backfillImageVariants';
      const lane = image ? 'storage:sharp' : job.name;
      const limit = image ? 1 : Math.min(maxConcurrency, definition.concurrency ?? maxConcurrency);
      const bulk =
        !/^(?:order|payment|refund|coupon|presale)\./.test(job.name) &&
        job.name !== 'system.dispatchEffects';
      // Never queue waiters inside a global BullMQ slot. The deferred job
      // keeps its attempts and the worker can immediately pick a different
      // kind of work. Keep one slot for transactional jobs where possible.
      if (
        gate.activeCount(lane) >= limit ||
        (bulk && background >= Math.max(1, maxConcurrency - 1))
      ) {
        await job.moveToDelayed(
          ctx.clock.nowMs() + 1_000 + Math.min(4_000, job.attemptsStarted * 100),
          token,
        );
        throw new DelayedError();
      }
      if (bulk) background++;
      try {
        await gate.run(lane, limit, async () => {
          const startedAt = ctx.clock.nowMs();
          const payload = parsePayload(definition, job.data);
          await definition.handler(
            ctx.as(ctx.actor),
            payload,
            stopping.signal,
            jobIdentity(env.QUEUE_NAME, job),
          );
          logger.debug(
            { jobName: job.name, durationMs: ctx.clock.nowMs() - startedAt },
            'job done',
          );
        });
      } catch (error) {
        if (job.attemptsMade + 1 >= (job.opts.attempts ?? 1)) {
          await mailbox.store(job, job.attemptsMade + 1, error);
        }
        throw error;
      } finally {
        if (bulk) background--;
      }
    },
    {
      connection: container.queueRedis,
      concurrency: maxConcurrency,
      // Long enough for a slow third party, short enough that a wedged job is
      // retried the same day.
      lockDuration: 120_000,
    },
  );

  worker.on('failed', (job, error) => {
    logger.error({ jobName: job?.name, attempt: job?.attemptsMade }, 'job failed');
    if (job && job.attemptsMade >= (job.opts.attempts ?? 1)) {
      // Also catches failures raised by BullMQ outside our handler. Duplicate
      // notices collapse by the identical terminal attempt id.
      void mailbox
        .store(job, job.attemptsMade, error)
        .then(mailbox.flush, () => logger.error('could not save a failed job receipt'));
    }
  });

  worker.on('error', (error) => {
    logger.error({ err: error }, 'worker error');
  });

  const jobDone = createJobHeartbeat({
    key: health.job(id),
    set: (key, value, mode, ttlMs) => container.redis.set(key, value, mode, ttlMs),
    nowMs: () => ctx.clock.nowMs(),
    onError: (error) => logger.warn({ err: error }, 'job heartbeat write failed'),
  });
  worker.on('completed', () => {
    if (!stopping.signal.aborted) void jobDone();
  });

  // -- heartbeat ------------------------------------------------------------
  let checking = false;
  const recheck = async () => {
    if (checking || stopping.signal.aborted) return;
    checking = true;
    try {
      await schedules();
    } catch {
      logger.warn('repeatable scheduler verification failed');
      await container.redis.del(health.schedule(id)).catch(() => undefined);
    } finally {
      checking = false;
    }
  };
  const verify = () => void recheck();
  const monitor = setInterval(verify, SCHEDULE_CHECK_MS);
  monitor.unref();
  container.queueRedis.on('ready', verify);
  const beat = async (start = false) => {
    if (stopping.signal.aborted) return;
    try {
      await beatWorker(
        container.redis,
        health,
        host,
        id,
        ctx.clock.nowMs(),
        env.HEARTBEAT_INTERVAL_MS * 4,
        start,
      );
    } catch {
      logger.warn('heartbeat write failed');
    }
  };
  await beat(true);
  const heartbeat = setInterval(() => void beat(), env.HEARTBEAT_INTERVAL_MS);
  // Do not hold the process open for the timer alone.
  heartbeat.unref();

  logger.info({ concurrency: maxConcurrency, queue: env.QUEUE_NAME }, 'worker ready');

  const stop = createShutdown({
    timeoutMs: env.SHUTDOWN_TIMEOUT_MS,
    drain: () => {
      stopping.abort();
      clearInterval(heartbeat);
      clearInterval(monitor);
      container.queueRedis.off('ready', verify);
      logger.info('worker stopping, waiting for in-flight jobs');
      clearInterval(retryFailures);
      return worker.close().finally(() => mailbox.drain());
    },
    clearHeartbeat: () => stopWorkerBeat(container.redis, health, host, id),
    closeQueue: () => queue.close(),
    closeContainer: () => container.close(),
    warn: (message, err) => logger.warn({ err }, message),
  });

  return { stop, container };
}

/**
 * Makes the queue's repeatable schedules match what the code declares.
 *
 * BullMQ keeps schedulers in Redis, so a job whose cron changed — or which was
 * deleted — would otherwise keep firing on the old schedule forever. Removing
 * the strays is the part everyone forgets.
 */
export async function syncRepeatables(
  queue: Queue,
  jobs: Map<string, AnyJobDefinition>,
  logger: { info: (obj: unknown, msg: string) => void },
  mode?: { missingOnly: boolean; assertOwner: () => Promise<void> },
): Promise<void> {
  const wanted = [...indexJobs([...jobs.values()]).values()].filter((job) => job.repeat);
  for (const definition of wanted) parsePayload(definition, {});

  const existing = await queue.getJobSchedulers();
  const wantedNames = new Set(wanted.map((job) => job.name));
  for (const scheduler of existing) {
    if (!mode?.missingOnly && !wantedNames.has(scheduler.name ?? scheduler.key)) {
      await mode?.assertOwner();
      await queue.removeJobScheduler(scheduler.key);
      logger.info({ key: scheduler.key }, 'removed a stale repeatable schedule');
    }
  }

  for (const job of wanted) {
    if (mode?.missingOnly && existing.some((s) => s.key === job.name)) continue;
    await mode?.assertOwner();
    const repeat = job.repeat!;
    await queue.upsertJobScheduler(
      job.name,
      repeat.pattern ? { pattern: repeat.pattern, tz: 'Asia/Shanghai' } : { every: repeat.every! },
      {
        name: job.name,
        data: {},
        // Both bounded. A sweep that fails every five seconds during an outage
        // would otherwise pile its failed runs into a Redis that does not
        // evict (`noeviction`), until sessions cannot be written either. The
        // exhausted ones are in `failed_jobs` already (the `failed` handler).
        opts: {
          attempts: job.attempts ?? 3,
          removeOnComplete: { count: 100 },
          removeOnFail: { age: 24 * 3600, count: 200 },
        },
      },
    );
  }
  if (!mode?.missingOnly || wanted.some((job) => !existing.some((s) => s.key === job.name))) {
    logger.info({ scheduled: wanted.map((job) => job.name) }, 'repeatable schedules synced');
  }
}

// Boot owns destructive reconciliation. A running replica may only restore
// missing schedules and only while its release still owns the queue.
export async function verifySchedules(
  redis: Redis,
  queue: Queue,
  jobs: Map<string, AnyJobDefinition>,
  logger: { info: (obj: unknown, msg: string) => void },
  health: ReturnType<typeof workerHealth>,
  boot = false,
) {
  const owner = randomUUID();
  for (let tries = 0; !(await redis.set(health.lock, owner, 'PX', 30_000, 'NX')); tries++) {
    if (tries >= 40) throw new Error('scheduler lock busy');
    await delay(100);
  }
  const assertOwner = async () => {
    const [locked, version] = await redis.mget(health.lock, health.authority);
    if (locked !== owner || version !== health.version)
      throw new Error('scheduler generation changed');
  };
  try {
    if (boot) {
      await redis.eval(
        `if redis.call('GET',KEYS[1])==ARGV[1] then redis.call('SET',KEYS[2],ARGV[2]) end;return 1`,
        2,
        health.lock,
        health.authority,
        owner,
        health.version,
      );
    }
    await assertOwner();
    await syncRepeatables(queue, jobs, logger, { missingOnly: !boot, assertOwner });
    const observed = await queue.getJobSchedulers();
    for (const { name, repeat } of jobs.values()) {
      if (!repeat) continue;
      const s = observed.find((entry) => entry.key === name);
      if (
        !s ||
        (s.name ?? s.key) !== name ||
        !s.next ||
        (repeat.pattern
          ? s.pattern !== repeat.pattern || s.tz !== 'Asia/Shanghai'
          : Number(s.every) !== repeat.every)
      ) {
        throw new Error('scheduler definition does not match');
      }
    }
    await assertOwner();
  } finally {
    await redis.eval(
      `if redis.call('GET',KEYS[1])==ARGV[1] then return redis.call('DEL',KEYS[1]) end;return 0`,
      1,
      health.lock,
      owner,
    );
  }
}

// Only run when executed directly, so tests can import `start`.
const isEntry = process.argv[1] !== undefined && import.meta.url === `file://${process.argv[1]}`;

if (isEntry && process.argv[2] === 'enqueue') {
  // `node main.mjs enqueue <job> [payload]`: an operator's one-off, not a worker.
  process.exit(await enqueueCommand(process.argv.slice(3), allJobs));
} else if (isEntry) {
  const { stop } = await start();
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.on(signal, () => {
      void stop().then(() => process.exit(0));
    });
  }
}
