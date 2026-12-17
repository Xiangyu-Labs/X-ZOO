import { lt, lte, type SQL } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import { SHOP_DAY_MS, shopDayStart } from './shop-time';

/**
 * Date-only admin ranges (including saved URLs) encode their last Shanghai
 * day as 23:59:59+08:00. Compare against the following midnight *exclusively*
 * so a PostgreSQL timestamp such as 23:59:59.999999 still belongs to the day.
 * Keep an explicitly chosen time elsewhere in the day inclusive as before.
 */
export function throughFilterEnd(column: AnyPgColumn<{ data: Date }>, through: Date): SQL {
  const next = shopDayStart(through).getTime() + SHOP_DAY_MS;
  return next - through.getTime() === 1000 ? lt(column, new Date(next)) : lte(column, through);
}
