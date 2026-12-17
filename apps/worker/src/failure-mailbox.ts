import { createHash } from 'node:crypto';
import type { Job } from 'bullmq';
import type Redis from 'ioredis';
import type { FailedJobInput } from '@shop/core/kernel';
import { exhaustedSummary, NO_HANDLER_SUMMARY } from './failed-job';

export function jobIdentity(queue: string, job: Pick<Job, 'id' | 'timestamp' | 'name'>) {
  return createHash('sha256')
    .update(JSON.stringify([queue, job.name, job.id, job.timestamp]))
    .digest('hex');
}

// Redis outlives the processor and already owns this job. Store a sanitized
// receipt *before* returning the terminal failure to BullMQ. PostgreSQL may be
// the service that failed: delivery and acknowledgement are separate steps.
export function createFailureMailbox(deps: {
  queue: string;
  redis: Redis;
  now: () => number;
  write: (input: FailedJobInput) => Promise<void>;
  warn: (message: string) => void;
}) {
  const { queue, redis, write, now, warn } = deps;
  const pending = 'worker:{' + encodeURIComponent(queue) + '}:failures';
  const receipts = pending + ':receipts';
  const active = new Set<Promise<void>>();
  let flushing: Promise<void> | undefined;

  const replay = async () => {
    const ids = await redis.zrangebyscore(pending, '-inf', now(), 'LIMIT', 0, 32);
    for (const id of ids) {
      const receipt = await redis.hget(receipts, id);
      if (!receipt) continue; // another worker already acknowledged it
      try {
        const record = JSON.parse(receipt) as FailedJobInput & { at: number };
        if (now() - record.at > 60_000) warn('failed job receipt has waited longer than a minute');
        await write({ ...record, now: new Date(record.at) });
        await redis.eval(
          `redis.call('HDEL',KEYS[1],ARGV[1]);return redis.call('ZREM',KEYS[2],ARGV[1])`,
          2,
          receipts,
          pending,
          id,
        );
      } catch {
        // Rotate failed writes behind other receipts. XX avoids resurrecting
        // an acknowledgement from a parallel consumer.
        await redis.zadd(pending, 'XX', now() + 30_000, id);
        warn('failed job receipt retained for retry');
      }
    }
    if (ids.length === 32) warn('failed job receipts waiting for delivery');
  };

  const flush = () =>
    (flushing ??= replay()
      .catch(() => warn('failure mailbox unavailable'))
      .finally(() => {
        flushing = undefined;
      }));

  async function persist(
    job: Pick<Job, 'name' | 'id' | 'timestamp'>,
    attempts: number,
    error: unknown,
    missing: boolean,
  ) {
    const eventKey = createHash('sha256')
      .update(jobIdentity(queue, job) + ':' + attempts)
      .digest('hex');
    const at = now();
    const record = {
      eventKey,
      queue: queue.slice(0, 64),
      jobName: job.name.slice(0, 64),
      jobId: job.id?.slice(0, 128) ?? null,
      attempts,
      at,
      payload: {},
      error: missing ? 'no handler registered' : 'job exhausted',
      summary: missing ? NO_HANDLER_SUMMARY : exhaustedSummary(error, attempts).slice(0, 500),
    };
    try {
      await redis.eval(
        `
     redis.call('HSETNX',KEYS[1],ARGV[1],ARGV[2])
     return redis.call('ZADD',KEYS[2],'NX',ARGV[3],ARGV[1])
     `,
        2,
        receipts,
        pending,
        eventKey,
        JSON.stringify(record),
        at,
      );
    } catch {
      await write({ ...record, now: new Date(at) });
    }
  }
  function store(
    job: Pick<Job, 'name' | 'id' | 'timestamp'>,
    attempts: number,
    error: unknown,
    missing = false,
  ) {
    const p = persist(job, attempts, error, missing);
    active.add(p);
    const done = () => active.delete(p);
    void p.then(done, done);
    return p;
  }
  return {
    store,
    flush,
    async drain() {
      await Promise.allSettled([...active]);
      await flushing;
      await flush();
    },
  };
}
