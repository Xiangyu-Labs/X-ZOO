import { eq, notInArray, and, sql } from 'drizzle-orm';

import { createDb, type DbOrTx } from '../client';
import { notificationTemplates } from '../schema/notification';
import { agreements, cities, expressCompanies } from '../schema/reference';
import {
  agreementShells,
  loadCities,
  loadExpressCompanies,
  loadNotificationTemplates,
} from './reference-data';

/**
 * Reference-data seed.
 *
 * Idempotent by construction: every statement is an upsert on a natural key,
 * so running it twice changes nothing and running it against a half-seeded
 * database completes it. It never touches business data, never creates an
 * admin account, and never seeds demo products, menus or configuration.
 */

/** PostgreSQL caps a statement at 65535 bind parameters; 500 rows stays well under it. */
const CHUNK = 500;

function chunk<T>(rows: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < rows.length; i += size) out.push(rows.slice(i, i + size));
  return out;
}

export interface SeedCounts {
  cities: number;
  expressCompanies: number;
  agreements: number;
  notificationTemplates: number;
}

/**
 * Seed (or re-seed) every reference table.
 *
 * Cities and courier companies carry explicit ids so addresses, freight
 * templates and shipments keep pointing at the same row across re-seeds; the
 * identity sequences are pushed past the seeded range afterwards so a later
 * manual insert cannot collide.
 */
export async function seedReference(db: DbOrTx): Promise<SeedCounts> {
  const cityRows = await loadCities();
  const expressRows = await loadExpressCompanies();
  const notificationTemplateShells = await loadNotificationTemplates();
  if (!cityRows.length || cityRows.some((row) => !Number.isSafeInteger(row.id)))
    throw new Error('区划列表为空或序号缺失');
  // Keep retired rows available to historical addresses and freight rules.
  await db
    .update(cities)
    .set({ isVisible: false })
    .where(
      and(
        eq(cities.isVisible, true),
        notInArray(
          cities.id,
          cityRows.map((row) => row.id!),
        ),
      ),
    );

  // Parents before children: `cities.parent_id` is a real foreign key, and the
  // extractor already sorted the file by level.
  for (const batch of chunk(cityRows, CHUNK)) {
    await db
      .insert(cities)
      .values(batch)
      .onConflictDoUpdate({
        target: cities.id,
        set: {
          parentId: sql`excluded.parent_id`,
          level: sql`excluded.level`,
          code: sql`excluded.code`,
          name: sql`excluded.name`,
          mergerName: sql`excluded.merger_name`,
          lng: sql`excluded.lng`,
          lat: sql`excluded.lat`,
          isVisible: sql`excluded.is_visible`,
        },
      });
  }

  // Couriers are editable business data, not release-owned identities.
  // A previously seeded (even subsequently emptied) sequence is evidence
  // this is not a first install. Never resurrect or remap a deleted id.
  await db.execute('lock table express_companies in share row exclusive mode');
  const fresh = await db.execute<{ install: boolean }>(
    "select not exists(select 1 from express_companies) and pg_sequence_last_value(pg_get_serial_sequence('express_companies','id')::regclass) is null and (select last_value=1 from express_companies_id_seq) as install",
  );
  const initial = fresh.rows[0]?.install === true;
  if (initial) {
    for (const batch of chunk(expressRows, CHUNK)) await db.insert(expressCompanies).values(batch);
    // Transactional, unlike setval: a later failed seed must still leave
    // a genuinely blank installation eligible for a retry.
    const next = Math.max(...expressRows.map((r) => r.id ?? 0)) + 1;
    if (!Number.isSafeInteger(next) || next <= 1) throw new Error('快递公司序号无效');
    await db.execute('alter table express_companies alter column id restart with ' + next);
  }

  // Shells: the code and the title are the contract; an existing body is never
  // overwritten, so re-running the seed cannot wipe an operator's text.
  await db
    .insert(agreements)
    .values(agreementShells)
    .onConflictDoUpdate({
      target: agreements.code,
      set: {
        title: sql`excluded.title`,
        sortOrder: sql`excluded.sort_order`,
        updatedAt: sql`now()`,
      },
    });

  await db
    .insert(notificationTemplates)
    .values(notificationTemplateShells)
    .onConflictDoUpdate({
      target: notificationTemplates.code,
      setWhere: sql`${notificationTemplates.variables} is distinct from excluded.variables`,
      // The name and audience are the operator's, like an agreement's body. The
      // variables are the event's contract — what the code fills in — so a
      // release that changes them must reach existing rows.
      set: {
        variables: sql`excluded.variables`,
        updatedAt: sql`now()`,
      },
    });

  // Never rewind past a retired city id.
  await db.execute(
    sql`select setval(pg_get_serial_sequence('cities', 'id'), greatest((select max(id) from cities),pg_sequence_last_value(pg_get_serial_sequence('cities','id')::regclass),1))`,
  );
  return {
    cities: cityRows.length,
    expressCompanies: initial ? expressRows.length : 0,
    agreements: agreementShells.length,
    notificationTemplates: notificationTemplateShells.length,
  };
}

/** `pnpm --filter @shop/db db:seed` */
async function main(): Promise<void> {
  const url = process.env.DATABASE_URL;
  if (!url) {
    process.stderr.write('DATABASE_URL is not set\n');
    process.exitCode = 1;
    return;
  }
  const handle = createDb(url);
  try {
    const counts = await handle.db.transaction((tx) => seedReference(tx));
    process.stdout.write(
      `seeded cities=${counts.cities} express_companies=${counts.expressCompanies} ` +
        `agreements=${counts.agreements} notification_templates=${counts.notificationTemplates}\n`,
    );
  } finally {
    await handle.close();
  }
}

if (process.argv[1] && import.meta.url === `file://${process.argv[1]}`) {
  await main();
}
