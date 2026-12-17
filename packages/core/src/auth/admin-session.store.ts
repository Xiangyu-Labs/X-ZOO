import type Redis from 'ioredis';
import { randomToken } from '../kernel/ids';
import { sha256Hex } from './password';

/**
 * Admin sessions live in Redis.
 *
 * The admin surface is a cookie-auth SPA behind our own edge: a session is
 * cheap to re-issue, is never needed on a second device, and does not have to
 * survive a Redis flush (worst case: everybody logs in again). Storefront
 * sessions are the opposite and live in PostgreSQL — see `user-session.service.ts`.
 *
 * Redis keeps a grant snapshot. AdminAuthService compares its password and
 * authorization versions with the active database row on login and every
 * read, including non-sliding reads. The index is for prompt cleanup only.
 *
 * The token is stored hashed, exactly as on the storefront: a Redis dump must
 * not be replayable.
 */

export interface AdminSession {
  adminId: number;
  account: string;
  name: string;
  avatar: string | null;
  isSuper: boolean;
  permissions: string[];
  passwordVersion: number;
  authorizationVersion?: number;
  createdAt: number;
  /**
   * 「记住登录状态」: the session lives `REMEMBERED_ADMIN_SESSION_TTL_MS` idle
   * instead of the store's TTL, and its cookie is a persistent one. Absent on
   * sessions created before the flag existed, which then keep the store's TTL.
   */
  remember?: boolean;
}

export interface AdminSessionStoreOptions {
  redis: Redis;
  /** Sliding lifetime. Refreshed on every successful resolve. */
  ttlMs?: number;
  keyPrefix?: string;
}

/** Idle lifetime of a session: eight hours without a request and it is gone. */
export const DEFAULT_ADMIN_SESSION_TTL_MS = 8 * 60 * 60 * 1000;

/** Idle lifetime of a session signed in with 「记住登录状态」. */
export const REMEMBERED_ADMIN_SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * The per-admin index outlives the longest session it can list, whichever
 * kind slid it last: an eight-hour session sliding the index to 32 h must not
 * let it expire under an idle remembered one before cleanup can reach it.
 */
const INDEX_TTL_MS = REMEMBERED_ADMIN_SESSION_TTL_MS * 4;

export interface AdminSessionStore {
  create(session: Omit<AdminSession, 'createdAt'>, nowMs: number): Promise<string>;
  /**
   * Returns the session and slides its TTL forward, or `null`. `ttlMs` is the
   * idle lifetime it was slid to, for the cookie that has to follow it.
   */
  resolve(token: string): Promise<(AdminSession & { sessionId: string; ttlMs: number }) | null>;
  /**
   * Reads the session **without** sliding it. For a long-lived connection that
   * re-checks its session (the bell's SSE stream): an open tab must not keep an
   * idle admin signed in for ever.
   */
  peek(token: string): Promise<AdminSession | null>;
  destroy(token: string): Promise<void>;
  /** Password change, account disable, "log out everywhere". */
  revokeAllForAdmin(adminId: number): Promise<number>;
  revokeBefore(adminId: number, authorizationVersion: number): Promise<number>;
  countFor(adminId: number): Promise<number>;
}

/**
 * Slides the session key and, only if it still exists (a concurrent revoke may
 * just have deleted it), re-lists it in the per-admin index and slides that
 * too. Re-adding heals a session whose index expired before this was fixed.
 */
const SLIDE_LUA = `
if redis.call('PEXPIRE', KEYS[1], ARGV[2]) == 1 then
  redis.call('SADD', KEYS[2], ARGV[1])
  redis.call('PEXPIRE', KEYS[2], ARGV[3])
  return 1
end
return 0
`;

// SSCAN keeps individual scripts short. Only remove sessions older than the
// committed version, so delayed cleanup cannot sign out a later login.
const CLEAN = `
local result=redis.call('SSCAN',KEYS[1],ARGV[1],'COUNT',64)
local removed=0
for _,hash in ipairs(result[2]) do
 local key=ARGV[2]..hash
 local raw=redis.call('GET',key)
 local stale=not raw or ARGV[3]=='all'
 if not stale then
  local ok,row=pcall(cjson.decode,raw)
  stale=not ok or type(row)~='table' or (tonumber(row.authorizationVersion) or 1)<tonumber(ARGV[3])
 end
 if stale then
  removed=removed+redis.call('DEL',key)
  redis.call('SREM',KEYS[1],hash)
 end
end
return {result[1],removed}
`;
export function createAdminSessionStore(options: AdminSessionStoreOptions): AdminSessionStore {
  const { redis, ttlMs = DEFAULT_ADMIN_SESSION_TTL_MS, keyPrefix = 'admin:sess:' } = options;
  const sessionKey = (token: string) => `${keyPrefix}${sha256Hex(token)}`;
  const indexKey = (adminId: number) => `${keyPrefix}index:${adminId}`;
  const ttlOf = (session: Pick<AdminSession, 'remember'>) =>
    session.remember === true ? REMEMBERED_ADMIN_SESSION_TTL_MS : ttlMs;

  async function clean(adminId: number, before: string) {
    let cursor = '0',
      count = 0;
    do {
      const [next, deleted] = (await redis.eval(
        CLEAN,
        1,
        indexKey(adminId),
        cursor,
        keyPrefix,
        before,
      )) as [string, number];
      cursor = next;
      count += deleted;
    } while (cursor !== '0');
    return count;
  }
  return {
    async create(session, nowMs) {
      const token = randomToken(40);
      const hashed = sha256Hex(token);
      const value: AdminSession = { ...session, createdAt: nowMs };
      const writes = await redis
        .multi()
        .set(`${keyPrefix}${hashed}`, JSON.stringify(value), 'PX', ttlOf(session))
        .sadd(indexKey(session.adminId), hashed)
        // The index must outlive the longest possible sliding session.
        .pexpire(indexKey(session.adminId), Math.max(INDEX_TTL_MS, ttlMs * 4))
        .exec();
      if (!writes || writes.some(([failure]) => failure !== null))
        throw new Error('admin: session unavailable');

      return token;
    },

    async resolve(token) {
      if (typeof token !== 'string' || token.length < 16 || token.length > 256) return null;
      const key = sessionKey(token);
      const raw = await redis.get(key);
      if (raw === null) return null;
      let session: AdminSession;
      try {
        session = JSON.parse(raw) as AdminSession;
      } catch {
        await redis.del(key);
        return null;
      }
      // Sliding expiry: an admin who keeps working never gets logged out — and
      // the index slides with the session, so a revoke always reaches it.
      const lifetime = ttlOf(session);
      const live = await redis.eval(
        SLIDE_LUA,
        2,
        key,
        indexKey(session.adminId),
        sha256Hex(token),
        String(lifetime),
        String(Math.max(INDEX_TTL_MS, ttlMs * 4)),
      );
      if (live !== 1) return null;
      return { ...session, sessionId: sha256Hex(token).slice(0, 16), ttlMs: lifetime };
    },

    async peek(token) {
      if (typeof token !== 'string' || token.length < 16 || token.length > 256) return null;
      const raw = await redis.get(sessionKey(token));
      if (raw === null) return null;
      try {
        return JSON.parse(raw) as AdminSession;
      } catch {
        return null;
      }
    },

    async destroy(token) {
      const hashed = sha256Hex(token);
      const raw = await redis.get(`${keyPrefix}${hashed}`);
      await redis.del(`${keyPrefix}${hashed}`);
      if (raw !== null) {
        try {
          const session = JSON.parse(raw) as AdminSession;
          await redis.srem(indexKey(session.adminId), hashed);
        } catch {
          // Nothing to clean up; the session key is already gone.
        }
      }
    },

    revokeAllForAdmin: (adminId) => clean(adminId, 'all'),
    revokeBefore: (adminId, version) => clean(adminId, String(version)),

    async countFor(adminId) {
      return redis.scard(indexKey(adminId));
    },
  };
}
