import { bigint, index, integer, jsonb, pgTable, uniqueIndex, varchar } from 'drizzle-orm/pg-core';
import { createdAt, fk, instant, pk } from './_shared';
import { users } from './user';
import { couponTemplates, userCoupons } from './coupon';

export const giftActivities = pgTable(
  'gift_activities',
  {
    id: pk(),
    title: varchar({ length: 80 }).notNull(),
    mode: varchar({ length: 16 }).notNull(),
    startsAt: instant().notNull(),
    endsAt: instant().notNull(),
    stoppedAt: instant(),
    productIds: jsonb().$type<string[]>().notNull(),
    rules: jsonb()
      .$type<
        {
          productId?: string | undefined;
          skuId?: string | undefined;
          threshold?: number | undefined;
          gifts: { skuId: string; quantity: number }[];
        }[]
      >()
      .notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    index('gift_activities_ends_idx').on(t.endsAt),
    index('gift_activities_products_idx').using('gin', t.productIds),
  ],
);

export const pointOffers = pgTable('point_offers', {
  templateId: fk()
    .primaryKey()
    .references(() => couponTemplates.id),
  cost: integer().notNull(),
});
export const pointAccounts = pgTable('point_accounts', {
  userId: fk()
    .primaryKey()
    .references(() => users.id),
  balance: bigint({ mode: 'number' }).notNull().default(0),
});
export const pointEntries = pgTable(
  'point_entries',
  {
    id: pk(),
    userId: fk()
      .notNull()
      .references(() => users.id),
    reference: varchar({ length: 96 }).notNull(),
    label: varchar({ length: 100 }).notNull(),
    delta: bigint({ mode: 'number' }).notNull(),
    couponId: fk().references(() => userCoupons.id),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('point_entries_once').on(t.userId, t.reference),
    index('point_entries_history').on(t.userId, t.id),
  ],
);
