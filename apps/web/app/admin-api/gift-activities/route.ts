import { giftCreate, giftList } from '@shop/contracts/catalog/catalog.gifts.contract';
import * as catalog from '@shop/core/catalog';
import { handle } from '../../../src/server';

export const GET = handle(giftList, (ctx, { query }) => catalog.giftList(ctx, query));

export const POST = handle(giftCreate, async (ctx, { body }) => {
  const result = await catalog.giftCreate(ctx, body);
  ctx.audit('gift:' + result.id);
  return result;
});

export const dynamic = 'force-dynamic';
