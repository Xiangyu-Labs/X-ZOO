import { it, expect } from 'vitest';
import { seedReference } from '@shop/db/seed';
import { createTestDatabase } from './db';

it('leaves local carrier edits, channel settings and retirement intact on two deployments', async () => {
  const isolated = await createTestDatabase();
  const q = (s: string) => isolated.handle.pool.query(s);
  const seed = () => isolated.db.transaction((tx) => seedReference(tx));
  try {
    await seed();
    const [first, second, third] = (
      await q('select id,code from express_companies order by id limit 3')
    ).rows;
    const pool = isolated.handle.pool;
    await pool.query("update express_companies set name='本地',code='local' where id=$1", [
      first.id,
    ]);
    await pool.query('delete from express_companies where id=$1 or id=$2', [second.id, third.id]);
    const [reinserted] = (
      await pool.query(
        "insert into express_companies (code,name) values ($1,'重建') returning id",
        [second.code],
      )
    ).rows;
    await q("insert into cities(id,name,level) values (99999999,'撤销地区',0)");
    await q(
      `update notification_templates set variables='["legacy"]',channels='{"inApp":{"enabled":false}}' where code='order_paid'`,
    );
    await seed();
    const detail = async () =>
      (
        await q(
          "select variables,channels,updated_at from notification_templates where code='order_paid'",
        )
      ).rows[0];
    const snapshot = await detail();
    await seed();
    expect(await detail()).toEqual(snapshot);
    expect(snapshot.variables).toContain('paidAt');
    expect(JSON.parse(snapshot.channels)).toEqual({ inApp: { enabled: false } });
    expect((await q('select is_visible from cities where id=99999999')).rows).toEqual([
      { is_visible: false },
    ]);
    expect(
      (await pool.query('select id,name,code from express_companies where id=$1', [first.id])).rows,
    ).toEqual([{ id: first.id, name: '本地', code: 'local' }]);
    expect(
      (await pool.query('select id from express_companies where code=$1', [second.code])).rows,
    ).toEqual([{ id: reinserted.id }]);
    expect(
      (
        await pool.query('select id from express_companies where id=$1 or id=$2', [
          second.id,
          third.id,
        ])
      ).rowCount,
    ).toBe(0);
    await q('delete from express_companies');
    await seed();
    expect((await q('select id from express_companies')).rowCount).toBe(0);
  } finally {
    await isolated.drop();
  }
}, 60000);
