import type { DbOrTx, Tx } from '@shop/db';
import { giftActivities as a } from '@shop/db/schema/rewards';
import { products } from '@shop/db/schema/catalog';
import {
  and,
  or,
  eq,
  isNull,
  isNotNull,
  gt,
  lte,
  sql,
  inArray,
  desc,
  count,
  ilike,
} from 'drizzle-orm';
import type { giftQuery } from '@shop/contracts/catalog/gifts';
import { containsPattern } from '../kernel/like';

export type Activity = typeof a.$inferSelect;
export type Query = typeof giftQuery._output;
export async function insert(tx: Tx, values: typeof a.$inferInsert) {
  return (await tx.insert(a).values(values).returning({ id: a.id }))[0]!;
}
export async function stop(tx: Tx, id: number, now: Date) {
  return tx
    .update(a)
    .set({ stoppedAt: now })
    .where(and(eq(a.id, id), isNull(a.stoppedAt), gt(a.endsAt, now)))
    .returning({ id: a.id });
}
function status(state: Query['state'], now: Date) {
  switch (state) {
    case 'ended':
      return or(isNotNull(a.stoppedAt), lte(a.endsAt, now));
    case 'upcoming':
      return and(isNull(a.stoppedAt), gt(a.startsAt, now));
    case 'active':
      return and(isNull(a.stoppedAt), lte(a.startsAt, now), gt(a.endsAt, now));
    default:
      return undefined;
  }
}
export async function active(db: DbOrTx, ids: string[], now: Date) {
  if (!ids.length) return [];
  const query = db
    .select()
    .from(a)
    .where(
      and(
        status('active', now),
        sql`${a.productIds} ?| array[${sql.join(
          ids.map((id) => sql`${id}`),
          sql`,`,
        )}]::text[]`,
      ),
    )
    .orderBy(a.id);
  return 'rollback' in db ? query.for('share') : query;
}
export async function list(db: DbOrTx, q: Query, now: Date) {
  const where = and(
    inArray(a.mode, q.group === 'buy' ? ['product', 'sku'] : ['amount', 'count']),
    status(q.state, now),
    q.keyword
      ? or(ilike(a.title, containsPattern(q.keyword)), sql`${a.id}::text = ${q.keyword}`)
      : undefined,
    q.product
      ? sql`exists(select 1 from ${products} where ${a.productIds} ? ${products.id}::text and (${products.name} ilike ${containsPattern(q.product)} or ${products.id}::text = ${q.product}))`
      : undefined,
  );
  const rows = await db
    .select()
    .from(a)
    .where(where)
    .orderBy(desc(a.id))
    .limit(q.pageSize)
    .offset((q.page - 1) * q.pageSize);
  const [result] = await db.select({ total: count() }).from(a).where(where);
  return { rows, total: result!.total };
}
