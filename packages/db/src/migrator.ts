import { reviewLegacy } from './upgrade-checks';
export { reviewLegacy, LegacyConflict } from './upgrade-checks';
import fs from 'node:fs';
import path from 'node:path';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import { drizzle } from 'drizzle-orm/node-postgres';
import type { DbHandle } from './client';
import { verifyHistory, HistoryConflict, type Migration } from './history';

export function committedMigrations(dir: string) {
  const entries = (
    JSON.parse(fs.readFileSync(path.join(dir, 'meta/_journal.json'), 'utf8')) as {
      entries: { idx: number; tag: string; when: number }[];
    }
  ).entries;
  const sealed = JSON.parse(
    fs.readFileSync(path.join(dir, 'checksums.json'), 'utf8'),
  ) as Migration[];
  const files = fs
    .readdirSync(dir)
    .filter((name) => name.endsWith('.sql'))
    .sort();
  if (!entries.length || files.length !== entries.length || sealed.length !== entries.length)
    throw new HistoryConflict();
  for (const [i, row] of entries.entries()) {
    if (
      !Number.isSafeInteger(row.when) ||
      row.when <= (entries[i - 1]?.when ?? 0) ||
      row.idx !== i ||
      files[i] !== row.tag + '.sql' ||
      sealed[i]?.tag !== row.tag ||
      sealed[i]?.when !== row.when
    )
      throw new HistoryConflict();
  }
  const sql = readMigrationFiles({ migrationsFolder: dir });
  if (sql.some((m, i) => sealed[i]?.hash !== m.hash)) throw new HistoryConflict();
  return sealed;
}

// All callers, including the template harness, run the exact production
// migrator on one locked connection. No schema-diff fallback, no preinstalled
// extensions, and no writing a fork over a newer database.
export async function applyMigrations(handle: DbHandle, dir: string) {
  const expected = committedMigrations(dir);
  const client = await handle.pool.connect();
  try {
    await client.query('select pg_advisory_lock(1435599940,1)');
    const db = drizzle(client, { casing: 'snake_case' });
    const pending = await verifyHistory(db, 'upgrade', expected);
    await reviewLegacy(db, expected.length - pending.length);
    await migrate(db, { migrationsFolder: dir });
    await verifyHistory(db, 'ready', expected);
  } finally {
    // Destroy the single-use connection even on failure to release the lock.
    client.release(true);
  }
}
