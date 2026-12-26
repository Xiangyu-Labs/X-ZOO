import type { DbOrTx, Tx } from '@shop/db';
import {
  pointAccounts as accounts,
  pointEntries as entries,
  pointOffers as offers,
} from '@shop/db/schema/rewards';
import { couponTemplates, userCoupons } from '@shop/db/schema/coupon';
import { and, desc, eq, gt, gte, inArray, or, sql } from 'drizzle-orm';

export function listOffers(db: DbOrTx) {
  return db
    .select({ template: couponTemplates, cost: offers.cost })
    .from(offers)
    .innerJoin(couponTemplates, eq(offers.templateId, couponTemplates.id))
    .orderBy(offers.cost, offers.templateId);
}
export async function setOffer(tx: Tx, templateId: number, cost: number | null) {
  if (cost === null)
    return (
      (await tx.delete(offers).where(eq(offers.templateId, templateId)).returning()).length > 0
    );
  await tx
    .insert(offers)
    .values({ templateId, cost })
    .onConflictDoUpdate({ target: offers.templateId, set: { cost } });
  return true;
}
export async function lockOffer(tx: Tx, id: number) {
  return (await tx.select().from(offers).where(eq(offers.templateId, id)).for('update'))[0];
}
export async function account(db: DbOrTx, userId: number) {
  return (await db.select().from(accounts).where(eq(accounts.userId, userId)))[0]?.balance ?? 0;
}
export async function lockAccount(tx: Tx, userId: number) {
  await tx.insert(accounts).values({ userId }).onConflictDoNothing();
  await tx.select().from(accounts).where(eq(accounts.userId, userId)).for('update');
}
export async function find(db: DbOrTx, userId: number, key: string | number) {
  return (
    await db
      .select()
      .from(entries)
      .where(
        and(
          eq(entries.userId, userId),
          typeof key === 'number' ? eq(entries.id, key) : eq(entries.reference, key),
        ),
      )
  )[0];
}
export async function history(db: DbOrTx, userId: number, now: Date) {
  // Keep the return action reachable even after fifty newer transactions.
  const recent = db
    .select({ id: entries.id })
    .from(entries)
    .where(eq(entries.userId, userId))
    .orderBy(desc(entries.id))
    .limit(50);
  return db
    .select({ entry: entries, status: userCoupons.status, validTo: userCoupons.validTo })
    .from(entries)
    .leftJoin(userCoupons, eq(entries.couponId, userCoupons.id))
    .where(
      and(
        eq(entries.userId, userId),
        or(
          inArray(entries.id, recent),
          and(eq(userCoupons.status, 'unused'), gt(userCoupons.validTo, now)),
        ),
      ),
    )
    .orderBy(desc(entries.id));
}
export async function record(tx: Tx, row: typeof entries.$inferInsert, requireFunds = false) {
  const [entry] = await tx.insert(entries).values(row).onConflictDoNothing().returning();
  if (!entry) return false;
  const changed = await tx
    .update(accounts)
    .set({ balance: sql`${accounts.balance} + ${row.delta}` })
    .where(
      and(
        eq(accounts.userId, row.userId),
        requireFunds ? gte(accounts.balance, -row.delta) : undefined,
      ),
    )
    .returning();
  return changed.length === 1;
}
export async function revoke(tx: Tx, userId: number, couponId: number, now: Date) {
  return (
    await tx
      .update(userCoupons)
      .set({ status: 'revoked', updatedAt: now })
      .where(
        and(
          eq(userCoupons.id, couponId),
          eq(userCoupons.userId, userId),
          eq(userCoupons.status, 'unused'),
          gt(userCoupons.validTo, now),
        ),
      )
      .returning()
  )[0];
}
export async function orderPoints(tx: Tx, userId: number, orderId: number) {
  const key = 'order:' + orderId;
  const [row] = await tx
    .select({ sum: sql<string>`sum(${entries.delta})` })
    .from(entries)
    .where(
      and(
        eq(entries.userId, userId),
        sql`(${entries.reference} = ${key} or ${entries.reference} like ${key + ':%'})`,
      ),
    );
  return Number(row?.sum ?? 0);
}
