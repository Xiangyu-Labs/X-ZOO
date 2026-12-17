import type { DbOrTx } from './client';
import release from '../migrations/meta/checksums.json';
export const migrationManifest = release;

export type Migration = { tag: string; when: number; hash: string };
export class HistoryConflict extends Error {
  constructor() {
    super('migration-history-conflict');
  }
}

// Upgrade accepts an exact applied prefix, readiness accepts an exact release
// prefix (the previous image can still read an additive successor). Neither
// direction mistakes a different branch of equal length for the same history.
export function checkHistory(
  applied: readonly { created_at: string | number | null; hash: string }[],
  expected: readonly Migration[],
  mode: 'upgrade' | 'ready',
) {
  if (
    !expected.length ||
    (mode === 'upgrade' ? applied.length > expected.length : applied.length < expected.length)
  )
    throw new HistoryConflict();
  let prev = 0;
  for (const [i, row] of applied.entries()) {
    const at = Number(row.created_at),
      target = expected[i];
    if (
      !Number.isSafeInteger(at) ||
      at <= prev ||
      !/^[a-f0-9]{64}$/.test(row.hash) ||
      (target && (at !== target.when || row.hash !== target.hash))
    )
      throw new HistoryConflict();
    prev = at;
  }
  return expected.slice(applied.length);
}

export async function verifyHistory(
  db: DbOrTx,
  mode: 'upgrade' | 'ready',
  expected: readonly Migration[] = migrationManifest,
) {
  const exists = await db.execute<{ present: boolean }>(
    "select to_regclass('drizzle.__drizzle_migrations') is not null as present",
  );
  if (!exists.rows[0]?.present) {
    // A genuinely empty schema can be initialised, an untracked shop cannot.
    const shop = await db.execute<{ present: boolean }>(
      "select to_regclass('public.orders') is not null as present",
    );
    if (shop.rows[0]?.present) throw new HistoryConflict();
    return checkHistory([], expected, mode);
  }
  const rows = await db.execute<{ created_at: string | number | null; hash: string }>(
    'select created_at,hash from drizzle.__drizzle_migrations order by id',
  );
  return checkHistory(rows.rows, expected, mode);
}
