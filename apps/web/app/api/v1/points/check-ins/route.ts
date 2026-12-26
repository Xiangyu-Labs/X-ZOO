import { pointSign } from '@shop/contracts/coupon/coupon.points.contract';
import * as coupon from '@shop/core/coupon';
import { handle } from '../../../../../src/server';

export const POST = handle(pointSign, (ctx) => coupon.pointSign(ctx));

export const dynamic = 'force-dynamic';
