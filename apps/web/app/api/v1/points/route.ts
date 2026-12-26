import { pointSummary } from '@shop/contracts/coupon/coupon.points.contract';
import * as coupon from '@shop/core/coupon';
import { handle } from '../../../../src/server';

export const GET = handle(pointSummary, (ctx) => coupon.pointSummary(ctx));

export const dynamic = 'force-dynamic';
