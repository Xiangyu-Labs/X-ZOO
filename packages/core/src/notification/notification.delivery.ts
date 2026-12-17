import { paymentWindow } from '../order/ports';
import type { FulfilmentNoticeShipment } from '../order';
import type { Ctx } from '../kernel/context';
import { formatShopTime, toTemplateData } from './notification.render';
import * as repo from './notification.repo';
/**
 * What `order_shipped` says about the parcel, for each way it can travel.
 *
 * `company` and `trackingNo` are a courier's, and only an express parcel has
 * them; `deliveryInfo` is the one sentence that reads right for all three, and
 * is what the default wording uses (NOTIF-007).
 */
export function deliveryVariables(shipment: FulfilmentNoticeShipment): Record<string, string> {
  if (shipment.deliveryMode === 'express') {
    const company = shipment.expressCompanyName ?? '';
    const trackingNo = shipment.trackingNo ?? '';
    return {
      company,
      trackingNo,
      deliveryInfo: [company, trackingNo === '' ? '' : `运单号 ${trackingNo}`]
        .filter((part) => part !== '')
        .join(' '),
    };
  }
  if (shipment.deliveryMode === 'merchant_delivery') {
    const courier = [shipment.courierName ?? '', shipment.courierPhone ?? '']
      .filter((part) => part !== '')
      .join(' ');
    return {
      company: '商家配送',
      trackingNo: '',
      courierName: shipment.courierName ?? '',
      courierPhone: shipment.courierPhone ?? '',
      deliveryInfo: courier === '' ? '由商家配送' : `由商家配送，配送员 ${courier}`,
    };
  }
  return {
    company: '虚拟发货',
    trackingNo: '',
    deliveryInfo: '虚拟商品已发放，可在订单详情中查看',
  };
}

export interface FanOutPayload {
  deliveryVersion?: number;
  event: string;
  subject: { scope: string; id: string };
  userId?: number;
  data: Record<string, unknown>;
}

/** Immutable facts need no lookup. A payment prompt and a parcel are live instructions. */
export async function currentData(ctx: Ctx, payload: FanOutPayload | null) {
  const data = toTemplateData(payload?.data ?? {});
  if (!payload || !['order_unpaid_reminder', 'order_shipped'].includes(payload.event)) return data;
  const id = Number(payload.subject?.id);
  if (!Number.isSafeInteger(id) || id <= 0 || !payload.userId) return null;
  if (payload.event === 'order_unpaid_reminder') {
    if (payload.subject.scope !== 'order') return null;
    const order = await repo.reminderState(ctx.db, id, payload.userId);
    if (
      !order?.expiresAt ||
      order.status !== 'pending_payment' ||
      order.expiresAt <= ctx.clock.now()
    )
      return null;
    const window = await paymentWindow(
      ctx.db,
      { kind: order.kind, id, payExpiresAt: order.expiresAt },
      ctx.clock.now(),
    );
    if (!window.allowed || !window.expiresAt) return null;
    return {
      orderId: String(id),
      orderNo: order.orderNo,
      amount: order.amount,
      expiresAt: formatShopTime(window.expiresAt, 'minute'),
    };
  }
  if (payload.subject.scope !== 'shipment') return null;
  const shipment = await repo.shipmentState(ctx.db, id, payload.userId);
  if (!shipment || shipment.status === 'cancelled') return null;
  return {
    orderId: String(shipment.orderId),
    orderNo: shipment.orderNo,
    amount: shipment.amount ?? '',
    ...deliveryVariables(shipment),
  };
}
