import type { HealthPayload, ReadinessPayload } from '@shop/contracts/health/health.contract';
import { effectsBacklogMs } from '@shop/core/effects';
import { readyWorker, workerHealth, DomainError, type Ctx } from '@shop/core/kernel';
import migrationsJournal from '@shop/db/migrations/journal';

/**
 * The health payload, shared by both surfaces.
 *
 * Deliberately *shallow*: it answers "is this process up and serving", not "is
 * the whole system well". A healthcheck that touches PostgreSQL and Redis will
 * restart a container because a database failed over, which turns a brief
 * degradation into an outage. Deep checks belong on a separate readiness
 * endpoint that the orchestrator does not act on — `readinessPayload()` below.
 */
export function healthPayload(ctx: Ctx): HealthPayload {
  return {
    status: 'ok',
    time: ctx.clock.now().toISOString(),
    version: process.env.APP_VERSION ?? 'dev',
  };
}

// ---------------------------------------------------------------------------
// Readiness
// ---------------------------------------------------------------------------

/** Never let one hung dependency hold the whole probe open. */
const READY_TIMEOUT_MS = 2000;

/**
 * How many migrations the drizzle journal lists: what `packages/db` ships at
 * the commit this image was built from.
 *
 * Read from the journal, never typed by hand. The standalone web bundle does
 * not carry `packages/db/migrations` — the worker image runs the migrator — so
 * the journal is imported as JSON and the bundler inlines it at build time:
 * the number is fixed when `next build` runs, from the same checkout the
 * worker image's migrations come from.
 */
export function expectedMigrations(journal: { entries: readonly { idx: number }[] }): number {
  return journal.entries.length;
}

export const EXPECTED_MIGRATIONS = expectedMigrations(migrationsJournal);

/**
 * `system.dispatchEffects` completes every 5 s and `system.heartbeat` every
 * 60 s, so three missed minutes is a worker that has stopped consuming — not a
 * slow one. Overridable, like the loop beat's.
 */
function jobHeartbeatMaxAgeMs(): number {
  const configured = Number(process.env.JOB_HEARTBEAT_MAX_AGE_MS ?? '180000');
  return Number.isFinite(configured) && configured > 0 ? configured : 180_000;
}

/**
 * Two missed beats is a wedged loop; one is a slow tick. Same default, same
 * environment variables and the same reasoning as the worker image's own probe
 * (`docker/healthcheck/worker.mjs`), so the two cannot disagree about what
 * a live worker is.
 */
function heartbeatMaxAgeMs(): number {
  const interval = Number(process.env.HEARTBEAT_INTERVAL_MS ?? '15000');
  const fallback = (Number.isFinite(interval) ? interval : 15_000) * 3;
  const configured = Number(process.env.HEARTBEAT_MAX_AGE_MS ?? String(fallback));
  return Number.isFinite(configured) ? configured : fallback;
}

/**
 * A probe that never answers is indistinguishable from one that answers
 * "down", and it costs a connection every time it is retried.
 */
async function within<T>(promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error('timed out'));
        }, READY_TIMEOUT_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function settled(check: () => Promise<unknown>): Promise<'ok' | 'failed'> {
  try {
    await within(check());
    return 'ok';
  } catch {
    return 'failed';
  }
}

/**
 * Deep readiness. Unlike `healthPayload`, this one is allowed to touch things —
 * because nothing restarts a container on its say-so. It gates a *release*
 * (`shop upgrade` and `shop rollback`, through `deploy/lib/readiness.sh`),
 * `shop status` reports it, and it answers a monitor; the container
 * healthchecks keep calling `/api/v1/health`, which touches nothing.
 *
 * Four checks, and **no error text, host, connection string or credential** in
 * the body: every failure is the bare word `failed` beside the dependency's
 * name. This endpoint is reachable by anyone who can reach the site, so what it
 * says has to be safe for all of them (OPS-003).
 */
export async function readinessPayload(ctx: Ctx): Promise<ReadinessPayload> {
  // Plain strings rather than drizzle's `sql` template: `apps/web` does not
  // depend on `drizzle-orm` — CONVENTIONS keeps Drizzle behind `*.repo.ts` —
  // and there is nothing to interpolate here. Two fixed literals need no
  // query builder and buy the app no new dependency.
  const [database, redis, migrations, worker] = await Promise.all([
    settled(() => ctx.db.execute('select 1')),
    settled(() => ctx.redis.ping()),
    // Not "is the table there", and not "has anything been applied": the schema
    // has to be at least the one this build was compiled against. An empty
    // migrations table is a database that was created and never migrated,
    // which is exactly the state a first deploy can leave behind.
    //
    // `>=` and not `=`, deliberately. A rollback puts the previous image in
    // front of the newer schema and OPS-007 depends on that stack serving;
    // migrations are additive, so a database ahead of the image is ready.
    settled(async () => {
      const result = await ctx.db.execute<{ n: number }>(
        'select count(*)::int as n from drizzle.__drizzle_migrations',
      );
      const applied = result.rows[0]?.n ?? 0;
      if (applied < EXPECTED_MIGRATIONS) {
        throw new Error(`${applied} migration(s) applied, expected ${EXPECTED_MIGRATIONS}`);
      }
    }),
    settled(async () => {
      const health = workerHealth(
        process.env.QUEUE_NAME ?? 'shop',
        process.env.APP_VERSION ?? 'dev',
      );
      if (
        !(await readyWorker(
          ctx.redis,
          health,
          ctx.clock.nowMs(),
          heartbeatMaxAgeMs(),
          jobHeartbeatMaxAgeMs(),
        ))
      )
        throw new Error('worker not ready');
    }),
  ]);

  const checks = { database, redis, migrations, worker } as const;
  if (Object.values(checks).some((value) => value !== 'ok')) {
    throw new DomainError('HEALTH_NOT_READY', { details: { checks } });
  }
  const backlog = await effectsBacklog(ctx);
  return {
    status: 'ok',
    time: ctx.clock.now().toISOString(),
    version: process.env.APP_VERSION ?? 'dev',
    checks,
    ...(backlog === undefined ? {} : { backlog }),
  };
}

/**
 * The effects backlog, as a detail and never as a check.
 *
 * A late notification is not a reason to hold a release or pull a container
 * out of rotation, so this cannot fail the probe: if it cannot be measured
 * within the probe's timeout it is left out. It is a number, not text, so it
 * says nothing about the stack that an error string would.
 */
async function effectsBacklog(
  ctx: Ctx,
): Promise<{ effectsOldestDueSeconds: number | null } | undefined> {
  try {
    const ms = await within(effectsBacklogMs(ctx));
    return { effectsOldestDueSeconds: ms === null ? null : Math.floor(ms / 1000) };
  } catch {
    return undefined;
  }
}
