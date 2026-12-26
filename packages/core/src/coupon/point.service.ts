import type { Tx } from '@shop/db';
import { requireUserId, type Ctx } from '../kernel/context';
import { DomainError } from '../kernel/errors';
import { issueOne } from './coupon.service';
import { isClaimWindowOpen } from './coupon.rules';
import { lockTemplate, returnOneToSupply, type TemplateRow } from './coupon.repo';
import * as repo from './point.repo';

const day = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});
export const signKey = (now: Date) => 'sign:' + day.format(now);
function available(t: TemplateRow, now: Date) {
  return (
    !t.deletedAt &&
    t.status === 'active' &&
    t.claimMode === 'admin_grant' &&
    isClaimWindowOpen(t, now) &&
    (t.isUnlimitedSupply || !!t.remainingCount)
  );
}
export async function pointOffers(ctx: Ctx) {
  const now = ctx.clock.now();
  return {
    items: (await repo.listOffers(ctx.db)).map(({ template: t, cost }) => ({
      templateId: String(t.id),
      name: t.name,
      discountAmount: t.discountAmount,
      minSpend: t.minSpend,
      cost,
      available: available(t, now),
    })),
  };
}
export async function pointSetOffer(ctx: Ctx, body: { templateId: string; cost: number | null }) {
  const id = Number(body.templateId);
  return ctx.withTx(async (tx) => {
    const template = await lockTemplate(tx, id);
    if (
      body.cost !== null &&
      (!template || template.claimMode !== 'admin_grant' || template.status !== 'active')
    )
      throw new DomainError('COUPON_POINTS_CHANGED', { message: '请选择启用中的后台发放券' });
    if (!(await repo.setOffer(tx, id, body.cost))) throw new DomainError('COUPON_POINTS_CHANGED');
    return { id: body.templateId };
  });
}
export async function pointSummary(ctx: Ctx) {
  const userId = requireUserId(ctx),
    now = ctx.clock.now();
  const [balance, signed, offers, history] = await Promise.all([
    repo.account(ctx.db, userId),
    repo.find(ctx.db, userId, signKey(now)),
    pointOffers(ctx),
    repo.history(ctx.db, userId, now),
  ]);
  return {
    balance,
    signed: !!signed,
    offers: offers.items.filter((o) => o.available),
    entries: history.map(({ entry: e, status, validTo }) => ({
      id: String(e.id),
      label: e.label,
      delta: e.delta,
      createdAt: e.createdAt.toISOString(),
      returnable: status === 'unused' && !!validTo && validTo > now,
    })),
  };
}
export async function pointSign(ctx: Ctx) {
  const userId = requireUserId(ctx);
  return ctx.withTx(async (tx) => {
    await repo.lockAccount(tx, userId);
    const now = ctx.clock.now();
    return {
      added: await repo.record(tx, {
        userId,
        delta: 5,
        reference: signKey(now),
        label: '每日签到',
        createdAt: now,
      }),
    };
  });
}
export async function pointRedeem(
  ctx: Ctx,
  body: { templateId: string; cost: number; key: string },
) {
  const userId = requireUserId(ctx),
    id = Number(body.templateId),
    reference = 'redeem:' + body.key;
  return ctx.withTx(async (tx) => {
    await repo.lockAccount(tx, userId);
    const replay = await repo.find(tx, userId, reference);
    if (replay) return { id: String(replay.couponId) };
    const template = await lockTemplate(tx, id);
    const offer = await repo.lockOffer(tx, id);
    const now = ctx.clock.now();
    if (!template || !available(template, now) || offer?.cost !== body.cost)
      throw new DomainError('COUPON_POINTS_CHANGED');
    const outcome = await issueOne(tx, ctx, { template, userId, sourceKind: 'claim' });
    if (outcome.kind === 'limit-reached') throw new DomainError('COUPON_PER_USER_LIMIT_REACHED');
    if (
      outcome.kind !== 'issued' ||
      !(await repo.record(
        tx,
        {
          userId,
          reference,
          couponId: outcome.coupon.id,
          label: '兑换 · ' + template.name,
          delta: -offer.cost,
          createdAt: now,
        },
        true,
      ))
    )
      throw new DomainError('COUPON_POINTS_CHANGED');
    return { id: String(outcome.coupon.id) };
  });
}
export async function pointReturn(ctx: Ctx, { id }: { id: string }) {
  const userId = requireUserId(ctx);
  return ctx.withTx(async (tx) => {
    await repo.lockAccount(tx, userId);
    const entry = await repo.find(tx, userId, Number(id));
    const now = ctx.clock.now();
    const coupon = entry?.couponId && (await repo.revoke(tx, userId, entry.couponId, now));
    if (!entry || !coupon) throw new DomainError('COUPON_POINTS_RETURN');
    await returnOneToSupply(tx, { templateId: coupon.templateId, now });
    await repo.record(tx, {
      userId,
      reference: 'return:' + id,
      label: '退回 · ' + coupon.title,
      delta: -entry.delta,
      createdAt: now,
    });
    return { id };
  });
}

// A later refund may leave a negative balance if the points have already been spent.
// Never block a monetary refund. Future earnings offset that balance first.
export async function settlePoints(
  tx: Tx,
  userId: number,
  orderId: number,
  netFen: number,
  now: Date,
  refundId?: number,
) {
  await repo.lockAccount(tx, userId);
  const reference = 'order:' + orderId;
  const earned = Math.floor(netFen / 100);
  if (refundId === undefined) {
    if (earned > 0)
      await repo.record(tx, {
        userId,
        reference,
        delta: earned,
        label: '订单完成',
        createdAt: now,
      });
    return;
  }
  const initial = await repo.find(tx, userId, reference);
  if (!initial) return;
  const previous = await repo.orderPoints(tx, userId, orderId);
  if (previous > earned)
    await repo.record(tx, {
      userId,
      reference: reference + ':' + refundId,
      delta: earned - previous,
      label: '退款扣回',
      createdAt: now,
    });
}
