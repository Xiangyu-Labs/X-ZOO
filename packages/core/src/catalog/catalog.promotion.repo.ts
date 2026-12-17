import type { DbOrTx, Tx } from '@shop/db';
import { productPromotions } from '@shop/db/schema/catalog-promotion';
import { products } from '@shop/db/schema/catalog';
import { asc, eq, inArray, sql } from 'drizzle-orm';
import { lockRow } from '../kernel/tx';

export type PromotionLink = typeof productPromotions.$inferSelect;
export const lockPromotionProduct = (tx: Tx, productId: number) => lockRow(tx, products, productId);
/** Lock the complete purchase in id order without loading product bodies or galleries. */
export async function lockPromotionProducts(tx: Tx, productIds: readonly number[]): Promise<void> {
  if (productIds.length === 0) return;
  await tx
    .select({ id: products.id })
    .from(products)
    .where(inArray(products.id, [...productIds]))
    .orderBy(asc(products.id))
    // Stock and pricing never change a product's key. Keep other writers
    // exclusive while allowing the FK key-share lock of a view event.
    .for('no key update');
}
export async function findPromotionLink(db: DbOrTx, productId: number) {
  const [row] = await db
    .select()
    .from(productPromotions)
    .where(eq(productPromotions.productId, productId));
  return row ?? null;
}
export async function findPromotionLinks(
  db: DbOrTx,
  productIds: readonly number[],
): Promise<PromotionLink[]> {
  if (productIds.length === 0) return [];
  return db
    .select()
    .from(productPromotions)
    .where(inArray(productPromotions.productId, [...productIds]));
}
export async function setPromotionLink(
  tx: Tx,
  input: {
    productId: number;
    kind: 'presale' | 'groupbuy' | 'flashsale' | 'normal';
    activityId: number | null;
    now: Date;
  },
) {
  const values = {
    presaleActivityId: input.kind === 'presale' ? input.activityId : null,
    groupbuyActivityId: input.kind === 'groupbuy' ? input.activityId : null,
    flashSaleActivityId: input.kind === 'flashsale' ? input.activityId : null,
    updatedAt: input.now,
  };
  await tx
    .insert(productPromotions)
    .values({ productId: input.productId, ...values })
    .onConflictDoUpdate({
      target: productPromotions.productId,
      set: { ...values, version: sql`${productPromotions.version} + 1` },
    });
}
export async function touchPromotionLink(
  tx: Tx,
  productId: number,
  kind: 'presale' | 'groupbuy' | 'flashsale',
  activityId: number,
  now: Date,
): Promise<void> {
  const column =
    kind === 'presale'
      ? productPromotions.presaleActivityId
      : kind === 'groupbuy'
        ? productPromotions.groupbuyActivityId
        : productPromotions.flashSaleActivityId;
  await tx
    .update(productPromotions)
    .set({ version: sql`${productPromotions.version} + 1`, updatedAt: now })
    .where(sql`${productPromotions.productId} = ${productId} and ${column} = ${activityId}`);
}
