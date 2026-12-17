import type { Tx } from '@shop/db';
import { sql } from 'drizzle-orm';

/** A customer's cart is one aggregate, including the empty cart. Acquire before
 * catalogue locks, in both cart writers and cart checkout. Never used for a preview. */
export async function lockCart(tx: Tx, userId: number) {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`cart:${userId}`},0))`);
}
