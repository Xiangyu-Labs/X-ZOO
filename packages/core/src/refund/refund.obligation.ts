import type { Tx } from '@shop/db';
import type { RefundObligationTarget } from './refund.system.repo';
import { recordEffect } from '../effects';
import type { Ctx } from '../kernel/context';
import { DomainError } from '../kernel/errors';
import { Money } from '../kernel/money';
import * as repo from './refund.repo';
import { saveObligation, obligation, clearObligation } from './refund.system.repo';

/** Only succeeded units (for a zero-price order) or actually settled money
 * count. Approved/unknown/failed requests merely hold the amount in reserve. */
export async function systemRefundCovered(
  tx: Tx,
  orderId: number,
  paid: string,
  settled: string,
): Promise<boolean> {
  if (Money.parse(paid).isPositive()) return Money.parse(settled).gte(Money.parse(paid));
  const units = await repo.orderUnits(tx, orderId);
  return units.ordered > 0 && units.settled >= units.ordered;
}

/** The original effect and all later terminal transitions serialize on the order.
 * Keep the obligation even while a manual request or an uncertain gateway
 * receipt holds the remaining units. Never initiate a second payment then. */
export async function prepareSystemRefund(
  tx: Tx,
  orderId: number,
  target: RefundObligationTarget,
): Promise<boolean> {
  const order = await repo.lockOrder(tx, orderId);
  if (!order || order.deletedAt !== null || order.paidAmount === null)
    throw new DomainError('REFUND_ORDER_NOT_REFUNDABLE');
  if (await systemRefundCovered(tx, orderId, order.paidAmount, order.refundedAmount)) {
    await clearObligation(tx, orderId);
    return false;
  }
  await saveObligation(tx, orderId, target);
  return (await repo.listOpenItemIds(tx, orderId)).length === 0;
}

/** A single new outbox key per terminal transition. Re-checking the whole
 * order under lock also covers a withdrawal after the original retries ran out. */
export async function resumeSystemRefund(
  tx: Tx,
  ctx: Ctx,
  orderId: number,
  refundId: number,
): Promise<void> {
  const target = await obligation(tx, orderId);
  if (!target) return;
  const { eventType, ...payload } = target;
  if (!(await prepareSystemRefund(tx, orderId, target))) return;
  await recordEffect(tx, ctx, {
    scope: 'order',
    scopeId: String(orderId) + ':after:' + String(refundId),
    eventType,
    payload: { ...payload, orderId: String(orderId) },
  });
}

export async function refundNoticeAmount(
  tx: Tx,
  orderId: number,
  id: number,
): Promise<string | null> {
  const row = await repo.findRefund(tx, id);
  return row?.orderId === orderId && row.status === 'approved' ? row.amount : null;
}
