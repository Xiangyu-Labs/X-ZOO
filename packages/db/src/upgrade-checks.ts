import type { DbOrTx } from './client';

export class LegacyConflict extends Error {
  constructor() {
    super('legacy-review-required');
  }
}

// Read-only admission report. Only aggregate counts may be printed by a
// deploy. Operational review of individual orders stays on a private restore.
export async function reviewLegacy(db: DbOrTx, applied: number) {
  if (!Number.isSafeInteger(applied) || applied < 0) throw new LegacyConflict();
  if (applied === 0) return undefined;
  const visibility = await db.execute<{ n: number }>(
    'select count(*)::int n from refunds where deleted_at is not null',
  );
  // No administrative hard/soft delete API exists for refunds. A pre-0030
  // write still needs attribution, not blind conversion of every tombstone.
  if (visibility.rows[0]?.n) throw new LegacyConflict();
  // Full-table historical checks apply only across 0055. The rollback floor
  // and runtime guards prevent fresh ambiguous writes on later upgrades.
  if (applied > 55) return undefined;

  // The 0014 migration reopened one failed item without synchronising units.
  // Only the unique, unshipped, unpaid-out legacy case is repairable. Ignore
  // current correctly accounted mixed returns. Never choose among conflicts.
  const review = await db.execute<{ id: number }>(`
  with candidates as (
   select i.id, i.quantity, i.shipped_quantity, i.refunded_quantity,
      i.refunded_amount line_paid, o.paid_amount, o.refunded_amount,
      count(*) filter (where r.status in ('applied','approved','processing','unknown','failed')) active,
      count(*) filter (where r.kind='refund_only' and r.status='failed') failed,
      bool_and((to_jsonb(ri)->>'unshipped_quantity') is null) filter (where r.kind='refund_only' and r.status='failed') legacy,
      bool_and(ri.is_open) filter (where r.kind='refund_only' and r.status='failed') held,
      sum(ri.quantity) filter (where r.kind='refund_only' and r.status='failed') failed_units,
      sum(ri.quantity) filter (where r.status='succeeded' or
        (r.kind='refund_only' and r.status in ('approved','processing','unknown','failed'))) counted,
      (select sum(a.amount) from refunds a where a.order_id=o.id and a.status in
        ('applied','approved','processing','unknown','failed')) reserved
   from order_items i
   join orders o on o.id=i.order_id
   join refund_items ri on ri.order_item_id=i.id
   join refunds r on r.id=ri.refund_id
   where exists(select 1 from refund_items fr join refunds f on f.id=fr.refund_id where fr.order_item_id=i.id and f.kind='refund_only' and f.status='failed')
   group by i.id,o.id
  )
  select id from candidates where failed>0 and (
   failed<>1 or active<>1 or counted>quantity or paid_amount is null or reserved+refunded_amount>paid_amount
   or (not held and ${applied}>14)
   or (counted<>refunded_quantity and not(
     ${applied}<=55 and legacy and counted=failed_units and refunded_quantity=0 and
     shipped_quantity=0 and line_paid=0 and refunded_amount=0))
  ) limit 1
 `);
  if (review.rows.length) throw new LegacyConflict();

  const missing = await db.execute<{ bucket: string; n: number }>(`
   select case when o.status='pending_payment' then
     case when exists(select 1 from payment_attempts a where a.order_id=o.id and a.status in ('creating','submitted','closing','unknown'))
       then 'at_gateway' else 'pending' end
     when i.shipped_quantity>=i.quantity then 'delivered'
     when o.status in ('cancelled','refunded') then 'closed'
     else 'paid_undelivered' end bucket,count(*)::int n
   from order_items i join orders o on o.id=i.order_id
   where i.snapshot->>'productKind'='virtual_coupon' and
    (not coalesce(jsonb_path_exists(i.snapshot,'$.purchasedCouponIds[0]'),false)
     or not coalesce(jsonb_path_exists(i.snapshot,'$.purchasedTerms[0]'),false))
   group by 1
 `);
  return missing.rows;
}
