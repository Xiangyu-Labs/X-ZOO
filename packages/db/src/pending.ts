import { committedMigrations, reviewLegacy } from './migrator';
import path from 'node:path';

import { verifyHistory } from './history';

import { createDb } from './client';

/**
 * Which committed migrations the database has not applied yet. Read-only: it
 * runs inside a `read only` transaction and creates nothing, not even the
 * `drizzle` schema the migrator would create.
 *
 *   node db/src/pending.mjs   →   pending=<n>, then one `migration=<tag>` per pending entry
 *
 * `shop upgrade` runs it in the *candidate* worker image before it decides
 * whether the release has to stop the writers: a release with nothing to
 * migrate is deployed without stopping anything. Exit 0 means the answer is
 * on stdout; anything else means it could not tell, and the upgrade then takes
 * the stopping path.
 *
 * It is a file of its own rather than a `--check` flag on `migrate.mjs`
 * because an image built before the flag existed would ignore it and migrate —
 * against live writers. An image without this file fails to run it instead,
 * which is the safe answer.
 *
 * A mismatched digest or timestamp is not a pending migration: refuse to
 * stop writers or run migrations on a divergent history.
 */
async function main(): Promise<void> {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is required');
  const entries = committedMigrations(path.resolve(import.meta.dirname, '../migrations'));
  const { db, close } = createDb(url, { max: 1 });
  try {
    const pending = await db.transaction(
      async (tx) => {
        const suffix = await verifyHistory(tx, 'upgrade', entries);
        const report = await reviewLegacy(tx, entries.length - suffix.length);
        for (const { bucket, n } of report ?? [])
          process.stdout.write('legacy_coupon_' + bucket + '=' + n + '\n');
        return suffix;
      },
      {
        accessMode: 'read only',
      },
    );
    process.stdout.write(`pending=${pending.length}\n`);
    for (const entry of pending) process.stdout.write(`migration=${entry.tag}\n`);
  } finally {
    await close();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'migration check failed');
  process.exit(1);
});
