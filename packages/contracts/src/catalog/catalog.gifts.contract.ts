import { z } from 'zod';
import { id, paged } from '../_conventions/common';
import { defineRoute } from '../_conventions/route';

import { giftQuery, giftRow, giftForm } from './gifts';
export const giftList = defineRoute({
  id: 'catalog.giftList',
  method: 'GET',
  path: '/admin-api/gift-activities',
  summary: '赠品活动',
  tags: ['catalog'],
  auth: 'admin',
  permission: 'catalog:gift:read',
  query: giftQuery,
  response: paged(giftRow),
  examples: [
    {
      name: 'example',
      query: { group: 'buy', page: 1, pageSize: 20 },
      response: { items: [], page: 1, pageSize: 20, total: 0 },
    },
  ],
});
export const giftCreate = defineRoute({
  id: 'catalog.giftCreate',
  method: 'POST',
  path: '/admin-api/gift-activities',
  summary: '发布赠品活动',
  tags: ['catalog'],
  auth: 'admin',
  permission: 'catalog:gift:write',
  errors: ['CATALOG_GIFT_INVALID'],
  body: giftForm,
  response: z.object({ id }),
  examples: [
    {
      name: 'example',
      body: {
        title: '买一赠一',
        startsAt: '2027-01-01T00:00:00+08:00',
        endsAt: '2027-02-01T00:00:00+08:00',
        productIds: ['1'],
        mode: 'product',
        rules: [{ productId: '1', gifts: [{ skuId: '2', quantity: 1 }] }],
      },
      response: { id: '1' },
    },
  ],
});
export const giftStop = defineRoute({
  id: 'catalog.giftStop',
  method: 'POST',
  path: '/admin-api/gift-activities/:id/stop',
  summary: '结束赠品活动',
  tags: ['catalog'],
  auth: 'admin',
  permission: 'catalog:gift:write',
  errors: ['CATALOG_GIFT_INVALID'],
  params: z.object({ id }),
  response: z.object({ id }),
  examples: [{ name: 'example', params: { id: '1' }, response: { id: '1' } }],
});
