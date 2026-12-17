import { it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { migrationManifest, verifyHistory, HistoryConflict } from '@shop/db/history';
import { applyMigrations, committedMigrations } from '@shop/db/migrator';
import { createTestDatabase } from './db';

const dbDir = path.resolve(import.meta.dirname, '../../../db');
const release = path.join(dbDir, 'migrations');
const assertions = fs.readFileSync(path.join(dbDir, 'scripts/check-constraints.sql'), 'utf8');

function oldRelease(dir: string, through: number) {
  const journal = JSON.parse(fs.readFileSync(path.join(release, 'meta/_journal.json'), 'utf8')) as {
    entries: { tag: string }[];
  };
  const entries = journal.entries.slice(0, through + 1);
  fs.mkdirSync(path.join(dir, 'meta'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'meta/_journal.json'), JSON.stringify({ ...journal, entries }));
  fs.writeFileSync(
    path.join(dir, 'meta/checksums.json'),
    JSON.stringify(migrationManifest.slice(0, entries.length)),
  );
  for (const { tag } of entries)
    fs.copyFileSync(path.join(release, tag + '.sql'), path.join(dir, tag + '.sql'));
  return committedMigrations(dir);
}

it('uses the real migrator twice with old records and rejects missing SQL and a fork', async () => {
  const isolated = await createTestDatabase({ empty: true });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'schema-baseline-'));
  const { handle, db } = isolated;
  try {
    const baseline = oldRelease(dir, 33);
    await applyMigrations(handle, dir);
    await handle.pool.query(
      assertions.slice(assertions.indexOf('INSERT INTO users'), assertions.indexOf('-- checks')),
    );
    await handle.pool.query("update orders set receiver_name='版本切换前' where id=9001");
    fs.unlinkSync(path.join(dir, baseline[0]!.tag + '.sql'));
    expect(() => committedMigrations(dir)).toThrow();
    const pending = await verifyHistory(db, 'upgrade');
    expect(pending).toHaveLength(migrationManifest.length - baseline.length);
    await applyMigrations(handle, release);
    await applyMigrations(handle, release);
    expect(await verifyHistory(db, 'ready', baseline)).toEqual([]);
    expect(
      (await handle.pool.query('select receiver_name from orders where id=9001')).rows,
    ).toEqual([{ receiver_name: '版本切换前' }]);
    await handle.pool.query("update orders set receiver_name='旧版兼容写入' where id=9001");
    expect(await verifyHistory(db, 'upgrade')).toEqual([]);
    await handle.pool.query(
      "update drizzle.__drizzle_migrations set hash=repeat('a',64) where id=2",
    );
    await expect(applyMigrations(handle, release)).rejects.toBeInstanceOf(HistoryConflict);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    await isolated.drop();
  }
}, 60_000);

it('checks exact SQLSTATEs and constraints, including its positive controls', async () => {
  const isolated = await createTestDatabase();
  try {
    const sql = assertions.replace(/^\\.*$/gm, '');
    await isolated.handle.pool.query(sql);
    for (const replacement of ['SELECT 1', 'SELECT 1/0']) {
      const control = sql.replace(
        'UPDATE product_skus SET stock = stock - 6 WHERE id = 9001',
        replacement,
      );
      const client = await isolated.handle.pool.connect();
      try {
        await expect(client.query(control)).rejects.toThrow(/FAIL 1\./);
      } finally {
        client.release(true);
      }
    }
  } finally {
    await isolated.drop();
  }
}, 60_000);
