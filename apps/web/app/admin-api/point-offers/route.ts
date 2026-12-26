import { pointSetOffer, pointOffers } from '@shop/contracts/coupon/coupon.points.contract';
import * as coupon from '@shop/core/coupon';
import { handle } from '../../../src/server';

export const GET = handle(pointOffers, (ctx) => coupon.pointOffers(ctx));

export const POST = handle(pointSetOffer, async (ctx, { body }) => {
  const result = await coupon.pointSetOffer(ctx, body);
  ctx.audit('point-offer:' + result.id);
  return result;
});

export const dynamic = 'force-dynamic';
