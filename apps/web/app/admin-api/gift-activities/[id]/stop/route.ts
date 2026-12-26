import { giftStop } from '@shop/contracts/catalog/catalog.gifts.contract';
import * as catalog from '@shop/core/catalog';
import { handle } from '../../../../../src/server';

export const POST = handle(giftStop, async (ctx, { params }) => {
  const result = await catalog.giftStop(ctx, params);
  ctx.audit('gift:' + result.id);
  return result;
});

export const dynamic = 'force-dynamic';
