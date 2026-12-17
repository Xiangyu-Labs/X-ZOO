import { couponAdminGrantReceipt } from '@shop/contracts/coupon/coupon.admin.contract';
import * as coupon from '@shop/core/coupon';
import { handle } from '../../../../../../src/server';

export const GET = handle(couponAdminGrantReceipt, async (ctx, { params }) =>
  coupon.adminGrantReceipt(ctx, params),
);
export const dynamic = 'force-dynamic';
