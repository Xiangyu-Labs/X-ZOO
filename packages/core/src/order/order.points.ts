import type { Tx } from '@shop/db';
import { settlePoints } from '../coupon';
import { Money } from '../kernel/money';
import { findOrder } from './order.repo';
import { onOrderCompleted, onOrderRefunded, type OrderEvent } from './ports';

async function settle(tx: Tx, event: OrderEvent, refundId?: number) {
  const row = await findOrder(tx, event.orderId);
  if (!row?.completedAt || !row.paidAmount) return;
  const net = Money.parse(row.paidAmount).sub(Money.parse(row.refundedAmount));
  await settlePoints(tx, row.userId, row.id, net.fen, event.at, refundId);
}
export function installPointHooks() {
  onOrderCompleted.register('order:earn-points', (tx, _ctx, event) => settle(tx, event));
  onOrderRefunded.register('order:return-points', (tx, _ctx, event) =>
    settle(tx, event, event.refundId),
  );
}
