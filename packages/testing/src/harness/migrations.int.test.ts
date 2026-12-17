import { it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { migrationManifest, verifyHistory, HistoryConflict } from '@shop/db/history';
import {
  applyMigrations,
  committedMigrations,
  LegacyConflict,
  reviewLegacy,
} from '@shop/db/migrator';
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
    path.join(dir, 'checksums.json'),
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

it('upgrades 0013 holds only with unambiguous evidence and rejects a cross-floor write', async () => {
  const isolated = await createTestDatabase({ empty: true });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'legacy-refunds-'));
  const { handle, db } = isolated;
  const q = (sql: string) => handle.pool.query(sql);
  try {
    oldRelease(dir, 13);
    await applyMigrations(handle, dir);
    await q(
      assertions.slice(assertions.indexOf('INSERT INTO users'), assertions.indexOf('-- checks')),
    );
    await q(`
    update refunds set status='failed';
    update refund_items set is_open=false;
    insert into refund_items(id,refund_id,order_item_id,quantity,amount,is_open) values(9002,9002,9001,1,'10.00',false);
    update order_items set snapshot='{"productKind":"virtual_coupon"}' where id=9001;
  `);
    await expect(applyMigrations(handle, release)).rejects.toBeInstanceOf(LegacyConflict);
    await q(
      'delete from refunds where id=9002;update order_items set shipped_quantity=1 where id=9001;',
    );
    await expect(applyMigrations(handle, release)).rejects.toBeInstanceOf(LegacyConflict);
    await q('update order_items set shipped_quantity=0 where id=9001');
    expect(await reviewLegacy(db, 14)).toContainEqual({ bucket: 'paid_undelivered', n: 1 });
    await applyMigrations(handle, release);
    await applyMigrations(handle, release);
    expect(
      (
        await q(
          'select refunded_quantity,is_open from order_items i join refund_items ri on ri.order_item_id=i.id',
        )
      ).rows,
    ).toEqual([{ refunded_quantity: 1, is_open: true }]);
    expect(
      (
        await q(
          'update order_items set shipped_quantity=1 where id=9001 and shipped_quantity+1<=quantity-refunded_quantity returning id',
        )
      ).rowCount,
    ).toBe(0);

    // Simulate an old writer that only hid a buyer record, then an explicitly
    // reviewed attribution. The migrator must never guess its provenance.
    await q('update refunds set deleted_at=now() where id=9001');
    await expect(applyMigrations(handle, release)).rejects.toBeInstanceOf(LegacyConflict);
    await q('update refunds set hidden_by_user_at=deleted_at,deleted_at=null where id=9001');
    await applyMigrations(handle, release);
    expect((await q('select id from refunds where hidden_by_user_at is null')).rowCount).toBe(0);
    await q(
      "insert into express_companies(id,code,name) values (9001,'R1','退货 carrier');update refunds set return_express_company_id=9001 where id=9001",
    );
    await expect(q('delete from express_companies where id=9001')).rejects.toMatchObject({
      code: '23503',
      constraint: 'refunds_return_express_company_id_express_companies_id_fk',
    });
  } finally {
    fs.rmSync(dir, { force: true, recursive: true });
    await isolated.drop();
  }
}, 60000);
