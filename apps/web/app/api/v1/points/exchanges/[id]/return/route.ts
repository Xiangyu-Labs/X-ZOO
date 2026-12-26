import { pointReturn } from '@shop/contracts/coupon/coupon.points.contract';
import * as coupon from '@shop/core/coupon';
import { handle } from '../../../../../../../src/server';

export const POST = handle(pointReturn, (ctx, { params }) => coupon.pointReturn(ctx, params));

export const dynamic = 'force-dynamic';
