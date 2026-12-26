import { pointRedeem } from '@shop/contracts/coupon/coupon.points.contract';
import * as coupon from '@shop/core/coupon';
import { handle } from '../../../../../src/server';

export const POST = handle(pointRedeem, (ctx, { body }) => coupon.pointRedeem(ctx, body));

export const dynamic = 'force-dynamic';
