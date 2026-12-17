import { createDb, type Db, type DbOptions, type DbHandle } from '@shop/db';
import {
  createConfigService,
  createLocalStorage,
  createLogger,
  systemClock,
  type Clock,
  redisConfigCache,
  type ConfigService,
  type JobQueue,
  type Logger,
  type Storage,
} from '@shop/core/kernel';
import { createBullQueue } from '@shop/core/kernel/queue-bullmq';
import { AdminAuthService, UserSessionService } from '@shop/core/auth';
import { fakeSmsSender, registerSmsSender } from '@shop/core/sms';
import Redis from 'ioredis';
import { loadEnv, type Env } from './env';

/**
 * Process-wide singletons.
 *
 * Next.js re-evaluates route modules a lot in development; a connection pool
 * per evaluation exhausts PostgreSQL in about a minute. The container is
 * therefore memoised on `globalThis`, which is the only thing that survives a
 * hot reload.
 *
 * Nothing here is imported by `packages/core`: services take the pieces they
 * need through `Ctx`, so a test builds its own container and never has to
 * monkey-patch this module.
 */

export interface Container {
  env: Env;
  dbHandle: DbHandle;
  db: Db;
  redis: Redis;
  clock: Clock;
  logger: Logger;
  queue: JobQueue;
  storage: Storage;
  config: ConfigService;
  adminAuth: AdminAuthService;
  userSessions: UserSessionService;
  close(): Promise<void>;
}

const CONTAINER_KEY = Symbol.for('shop.web.container');

type GlobalWithContainer = typeof globalThis & { [CONTAINER_KEY]?: Container };

let fakeSmsAnnounced = false;

/**
 * `SHOP_FAKE_SMS=1`: register the in-memory SMS sender in this
 * process's own module graph, so `POST /api/v1/auth/sms-codes` succeeds and
 * the code is only ever in Redis. Logged at `warn` once per process — a box
 * that has it on by mistake says so at boot, not when a shopper complains.
 *
 * Deliberately not a value of the `sms` config group; see `env.ts`.
 */
export function applyProcessOverrides(env: Env, logger: Pick<Logger, 'warn'>): void {
  if (env.SHOP_FAKE_SMS !== '1') return;
  registerSmsSender(fakeSmsSender());
  if (fakeSmsAnnounced) return;
  fakeSmsAnnounced = true;
  logger.warn({ env: 'SHOP_FAKE_SMS' }, 'fake SMS sender active — codes are not delivered');
}

/** Test helper: let the next `applyProcessOverrides` warn again. */
export function resetProcessOverrides(): void {
  fakeSmsAnnounced = false;
}

/**
 * The web process's pool options. Acquire and idle-in-transaction timeouts
 * come from `createDb`'s defaults (`DB_POOL_ACQUIRE_TIMEOUT_MS`,
 * `DB_IDLE_IN_TX_TIMEOUT_MS`). A connection the server ends while it
 * sits in the pool is logged, as the worker does, instead of vanishing.
 */
export function webDbOptions(env: Env, logger: Pick<Logger, 'warn'>): DbOptions {
  return {
    max: env.DB_POOL_MAX,
    statementTimeoutMs: 15_000,
    onConnectionError: (err) => logger.warn({ err }, 'database connection ended outside a query'),
  };
}

// Only the worker / blocking clients wait indefinitely. HTTP requests and queue
// producers have different command budgets and must never share the same backlog.
export const WEB_REDIS_OPTIONS = {
  maxRetriesPerRequest: 1,
  commandTimeout: 1500,
  connectTimeout: 1500,
  enableReadyCheck: true,
  enableOfflineQueue: false,
  autoResendUnfulfilledCommands: false,
};
export const PRODUCER_REDIS_OPTIONS = {
  maxRetriesPerRequest: 1,
  commandTimeout: 5000,
  connectTimeout: 3000,
  enableReadyCheck: true,
};

export function buildContainer(env: Env = loadEnv()): Container {
  const logger = createLogger({ level: env.LOG_LEVEL, pretty: env.LOG_PRETTY });
  const dbHandle = createDb(env.DATABASE_URL, webDbOptions(env, logger));
  const redis = new Redis(env.REDIS_URL, WEB_REDIS_OPTIONS);
  const queueRedis = new Redis(env.REDIS_URL, PRODUCER_REDIS_OPTIONS);
  queueRedis.on('error', (err) => logger.warn({ err }, 'queue connection error'));
  redis.on('error', (err) => logger.warn({ err }, 'redis connection error'));
  const clock = systemClock;
  const queue = createBullQueue({ connection: queueRedis, queueName: env.QUEUE_NAME });
  const storage = createLocalStorage({
    root: env.UPLOADS_DIR,
    publicPrefix: env.UPLOADS_PUBLIC_PREFIX,
    now: () => clock.now(),
  });
  const config = createConfigService({ db: dbHandle.db, cache: redisConfigCache(redis), clock });
  applyProcessOverrides(env, logger);

  return {
    env,
    dbHandle,
    db: dbHandle.db,
    redis,
    clock,
    logger,
    queue,
    storage,
    config,
    adminAuth: new AdminAuthService({ redis, db: dbHandle.db }),
    userSessions: new UserSessionService(),
    async close() {
      try {
        await Promise.all([queue.close(), dbHandle.close()]);
      } finally {
        queueRedis.disconnect();
        redis.disconnect();
      }
    },
  };
}

/** The shared container with this module graph's own services (`ownServices`). */
let local: { shared: Container; view: Container } | undefined;

/**
 * The container as this module graph should use it: the shared connections, with services
 * built from this graph's own `@shop/core`.
 *
 * Next bundles route handlers and server-rendered pages (the admin layout, the landing page,
 * OAuth) separately, each with its own copy of `@shop/core` and so its own port registries,
 * while the container is shared through `globalThis`. A service reads the registry of the copy
 * that built it: `UserSessionService` the user lookup, `AdminAuthService` the captcha verifier.
 * Only the route copy has every domain installed (`handle.ts` imports `@shop/core/domains`).
 * When a page built the container first after a cold start, every shopper token met a 401
 * until the next restart, and the mini-program signed in again on each one (#91).
 *
 * Not fixed by importing the domains here: that put another copy of every domain into each
 * route's bundle, and the web image no longer started within its heap.
 */
function ownServices(shared: Container): Container {
  if (
    shared.userSessions instanceof UserSessionService &&
    shared.adminAuth instanceof AdminAuthService
  ) {
    return shared;
  }
  if (local?.shared !== shared) {
    local = {
      shared,
      view: {
        ...shared,
        adminAuth: new AdminAuthService({ redis: shared.redis, db: shared.db }),
        userSessions: new UserSessionService(),
      },
    };
  }
  return local.view;
}

/** The memoised container. Every route handler goes through this. */
export function getContainer(): Container {
  const global = globalThis as GlobalWithContainer;
  const shared = (global[CONTAINER_KEY] ??= buildContainer());
  return ownServices(shared);
}

/** Test helper: install a container built by the harness. */
export function setContainer(container: Container | undefined): void {
  const global = globalThis as GlobalWithContainer;
  if (container === undefined) delete global[CONTAINER_KEY];
  else global[CONTAINER_KEY] = container;
}
