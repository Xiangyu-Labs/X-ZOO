import { couponAdminGrantPreview } from '@shop/contracts/coupon/coupon.admin.contract';
import * as coupon from '@shop/core/coupon';
import { handle } from '../../../../../src/server';

export const POST = handle(couponAdminGrantPreview, async (ctx, { params, body }) =>
  coupon.adminGrantPreview(ctx, params, body),
);
export const dynamic = 'force-dynamic';
