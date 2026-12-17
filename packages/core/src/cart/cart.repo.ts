import type { DbOrTx, Tx } from '@shop/db';
import { cartItems } from '@shop/db/schema/cart';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { conditionalDelete, conditionalUpdate, type ConditionalUpdateResult } from '../kernel/tx';

/**
 * Every `cart_items` statement, and nothing else.
 *
 * The one to read is `addUnits`. Reading the row, deciding, and then inserting
 * or updating would let one shopper tapping 加入购物车 on two devices produce
 * two rows for the same variant. Here it is a single
 * `INSERT … ON CONFLICT (user_id, sku_id) DO UPDATE`, so the database decides
 * and the answer comes back in the same round trip.
 */

export type CartRow = typeof cartItems.$inferSelect;

/**
 * The whole cart, oldest row last. Carts are small — the storefront caps the
 * page at 200 and nobody has thousands of rows — so availability is worked out
 * in the service over the complete list rather than with a join the catalogue
 * domain would have to own.
 */
export async function listByUser(
  db: DbOrTx,
  args: { userId: number; limit?: number },
): Promise<CartRow[]> {
  const query = db
    .select()
    .from(cartItems)
    .where(eq(cartItems.userId, args.userId))
    .orderBy(asc(cartItems.id));
  return args.limit === undefined ? query : query.limit(args.limit);
}

export async function full(tx: Tx, userId: number, max: number) {
  const [last] = await tx
    .select({ id: cartItems.id })
    .from(cartItems)
    .where(eq(cartItems.userId, userId))
    .limit(1)
    .offset(max - 1);
  return last !== undefined;
}
export async function findForUser(
  db: DbOrTx,
  args: { id: number; userId: number },
): Promise<CartRow | null> {
  const rows = await db
    .select()
    .from(cartItems)
    .where(and(eq(cartItems.id, args.id), eq(cartItems.userId, args.userId)))
    .limit(1);
  return rows[0] ?? null;
}

export async function findBySku(
  db: DbOrTx,
  args: { userId: number; skuId: number },
): Promise<CartRow | null> {
  const rows = await db
    .select()
    .from(cartItems)
    .where(and(eq(cartItems.userId, args.userId), eq(cartItems.skuId, args.skuId)))
    .limit(1);
  return rows[0] ?? null;
}

export interface AddUnits {
  userId: number;
  productId: number;
  skuId: number;
  quantity: number;
  cap: number;
}

/** Relative addition and the hard quantity cap stay in one atomic statement. */
function upsertUnits(tx: Tx, rows: readonly AddUnits[], cap: number) {
  return tx
    .insert(cartItems)
    .values(
      rows.map(({ userId, productId, skuId, quantity }) => ({
        userId,
        productId,
        skuId,
        quantity,
        isSelected: true,
      })),
    )
    .onConflictDoUpdate({
      target: [cartItems.userId, cartItems.skuId],
      set: {
        quantity: sql`greatest(${cartItems.quantity}, least(${cartItems.quantity} + excluded.quantity, ${cap}))`,
        // Adding a variant again re-ticks it: the shopper just said they want it.
        isSelected: true,
        updatedAt: sql`now()`,
      },
    });
}

export async function addUnits(tx: Tx, args: AddUnits): Promise<CartRow> {
  const [row] = await upsertUnits(tx, [args], args.cap).returning();
  return row!;
}

/**
 * Preserve the original cart order and cap for each line. PostgreSQL cannot
 * update the same conflict key twice in one INSERT, so duplicate variants
 * (and a change of cap) begin a fresh statement.
 */
export async function addRebuyUnits(tx: Tx, rows: readonly AddUnits[]): Promise<void> {
  const seen = new Set<number>();
  let batch: AddUnits[] = [];
  for (const row of rows) {
    if (batch.length && (batch[0]!.cap !== row.cap || seen.has(row.skuId))) {
      await upsertUnits(tx, batch, batch[0]!.cap);
      batch = [];
      seen.clear();
    }
    batch.push(row);
    seen.add(row.skuId);
  }
  if (batch.length) await upsertUnits(tx, batch, batch[0]!.cap);
}

/** Absolute quantity. The guard keeps a stale client from resurrecting a deleted row. */
export async function setQuantity(
  tx: Tx,
  args: { id: number; userId: number; quantity: number },
): Promise<ConditionalUpdateResult> {
  return conditionalUpdate(tx, cartItems, {
    where: and(eq(cartItems.id, args.id), eq(cartItems.userId, args.userId)),
    set: { quantity: args.quantity, updatedAt: sql`now()` },
  });
}

export async function setSelected(
  tx: Tx,
  args: { userId: number; ids: readonly number[]; isSelected: boolean },
): Promise<ConditionalUpdateResult> {
  if (args.ids.length === 0) return { affected: 0, won: false };
  return conditionalUpdate(tx, cartItems, {
    where: and(eq(cartItems.userId, args.userId), inArray(cartItems.id, [...new Set(args.ids)])),
    set: { isSelected: args.isSelected, updatedAt: sql`now()` },
  });
}

export async function setSelectedReturningIds(
  tx: Tx,
  args: { userId: number; ids: readonly number[]; isSelected: boolean },
): Promise<number[]> {
  if (args.ids.length === 0) return [];
  const rows = await tx
    .update(cartItems)
    .set({ isSelected: args.isSelected, updatedAt: sql`now()` })
    .where(and(eq(cartItems.userId, args.userId), inArray(cartItems.id, [...new Set(args.ids)])))
    .returning({ id: cartItems.id });
  return rows.map((row) => row.id);
}

export async function remove(
  tx: Tx,
  args: { userId: number; ids: readonly number[] },
): Promise<number> {
  if (args.ids.length === 0) return 0;
  const { affected } = await conditionalDelete(
    tx,
    cartItems,
    and(eq(cartItems.userId, args.userId), inArray(cartItems.id, [...new Set(args.ids)])),
  );
  return affected;
}

export async function removeReturningIds(
  tx: Tx,
  args: { userId: number; ids: readonly number[] },
): Promise<number[]> {
  if (args.ids.length === 0) return [];
  const rows = await tx
    .delete(cartItems)
    .where(and(eq(cartItems.userId, args.userId), inArray(cartItems.id, [...new Set(args.ids)])))
    .returning({ id: cartItems.id });
  return rows.map((row) => row.id);
}

/**
 * Removes one row by id, reporting whether this call is the one that did it.
 *
 * 修改规格 needs the distinction that `remove` above throws away: the row is
 * deleted and its units are re-added under the new variant, so a caller that
 * lost the race must not add them a second time.
 */
export async function removeOne(
  tx: Tx,
  args: { id: number; userId: number },
): Promise<ConditionalUpdateResult> {
  return conditionalDelete(
    tx,
    cartItems,
    and(eq(cartItems.id, args.id), eq(cartItems.userId, args.userId)),
  );
}
