import type { DbOrTx } from '@shop/db';
import { userSessions } from '@shop/db/schema/auth';
import { and, eq, isNull, sql } from 'drizzle-orm';

/** The only file that touches `user_sessions`. */

export interface UserSessionRow {
  id: number;
  userId: number;
  passwordVersion: number;
  platform: string;
  expiresAt: Date;
  revokedAt: Date | null;
  lastSeenAt: Date | null;
}

export async function insert(
  db: DbOrTx,
  input: {
    userId: number;
    tokenHash: string;
    passwordVersion: number;
    platform: string;
    userAgent: string | null;
    expiresAt: Date;
    now: Date;
  },
): Promise<number> {
  const rows = await db
    .insert(userSessions)
    .values({
      userId: input.userId,
      tokenHash: input.tokenHash,
      passwordVersion: input.passwordVersion,
      platform: input.platform,
      userAgent: input.userAgent,
      expiresAt: input.expiresAt,
      createdAt: input.now,
    })
    .returning({ id: userSessions.id });
  const row = rows[0];
  if (!row) throw new Error('user_sessions: insert returned no row');
  return row.id;
}

export async function findLive(
  db: DbOrTx,
  tokenHash: string,
  now: Date,
): Promise<UserSessionRow | null> {
  const rows = await db
    .select({
      id: userSessions.id,
      userId: userSessions.userId,
      passwordVersion: userSessions.passwordVersion,
      platform: userSessions.platform,
      expiresAt: userSessions.expiresAt,
      revokedAt: userSessions.revokedAt,
      lastSeenAt: userSessions.lastSeenAt,
    })
    .from(userSessions)
    .where(
      and(
        eq(userSessions.tokenHash, tokenHash),
        isNull(userSessions.revokedAt),
        sql`${userSessions.expiresAt} > ${now}`,
      ),
    )
    .limit(1);
  return rows[0] ?? null;
}

export const SEEN_WINDOW_MS = 60_000;

export async function touch(db: DbOrTx, id: number, now: Date): Promise<void> {
  const cutoff = new Date(now.getTime() - SEEN_WINDOW_MS);
  await db
    .update(userSessions)
    .set({ lastSeenAt: now })
    .where(
      and(
        eq(userSessions.id, id),
        isNull(userSessions.revokedAt),
        sql`(${userSessions.lastSeenAt} IS NULL OR ${userSessions.lastSeenAt} <= ${cutoff})`,
      ),
    );
}

export async function revokeByHash(db: DbOrTx, tokenHash: string, now: Date): Promise<number> {
  const result = await db
    .update(userSessions)
    .set({ revokedAt: now })
    .where(and(eq(userSessions.tokenHash, tokenHash), isNull(userSessions.revokedAt)));
  return (result as { rowCount?: number | null }).rowCount ?? 0;
}

/** "Change password logs you out everywhere." */
export async function revokeAllForUser(db: DbOrTx, userId: number, now: Date): Promise<number> {
  const result = await db
    .update(userSessions)
    .set({ revokedAt: now })
    .where(and(eq(userSessions.userId, userId), isNull(userSessions.revokedAt)));
  return (result as { rowCount?: number | null }).rowCount ?? 0;
}

/** Housekeeping job: expired rows are useless once nobody can present them. Batched to avoid large table locks. */
export async function deleteExpired(db: DbOrTx, before: Date, limit = 5000): Promise<number> {
  const result = await db.execute(
    sql`delete from ${userSessions} where ${userSessions.id} in (
          select id from ${userSessions} where ${userSessions.expiresAt} < ${before}
          order by id limit ${limit}
        )`,
  );
  return (result as { rowCount?: number | null }).rowCount ?? 0;
}
