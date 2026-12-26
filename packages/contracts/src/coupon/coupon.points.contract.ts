import { z } from 'zod';
import { id } from '../_conventions/common';
import { defineRoute } from '../_conventions/route';
import { pointOffer, pointWallet, pointCost } from './points';
export const pointOffers = defineRoute({
  id: 'coupon.pointOffers',
  method: 'GET',
  path: '/admin-api/point-offers',
  summary: '积分商品管理',
  tags: ['coupon'],
  auth: 'admin',
  permission: 'coupon:grant:write',
  response: z.object({ items: z.array(pointOffer) }),
  examples: [{ name: 'example', response: { items: [] } }],
});
export const pointSetOffer = defineRoute({
  errors: ['COUPON_POINTS_CHANGED'],
  id: 'coupon.pointSetOffer',
  method: 'POST',
  path: '/admin-api/point-offers',
  summary: '设置兑换积分',
  tags: ['coupon'],
  auth: 'admin',
  permission: 'coupon:grant:write',
  body: z.object({ templateId: id, cost: pointCost.nullable() }),
  response: z.object({ id }),
  examples: [{ name: 'example', body: { templateId: '1', cost: 10 }, response: { id: '1' } }],
});
export const pointSummary = defineRoute({
  id: 'coupon.pointSummary',
  method: 'GET',
  path: '/api/v1/points',
  summary: '我的积分',
  tags: ['coupon'],
  auth: 'user',
  response: pointWallet,
  examples: [{ name: 'example', response: { balance: 0, signed: false, offers: [], entries: [] } }],
});
export const pointSign = defineRoute({
  id: 'coupon.pointSign',
  method: 'POST',
  path: '/api/v1/points/check-ins',
  summary: '每日签到',
  tags: ['coupon'],
  auth: 'user',
  response: z.object({ added: z.boolean() }),
  examples: [{ name: 'example', response: { added: true } }],
});
export const pointRedeem = defineRoute({
  errors: ['COUPON_POINTS_CHANGED', 'COUPON_PER_USER_LIMIT_REACHED'],
  id: 'coupon.pointRedeem',
  method: 'POST',
  path: '/api/v1/points/exchanges',
  summary: '积分兑换',
  tags: ['coupon'],
  auth: 'user',
  body: z.object({
    templateId: id,
    cost: pointCost,
    key: z.string().regex(/^[a-zA-Z0-9_-]{8,64}$/),
  }),
  response: z.object({ id }),
  examples: [
    {
      name: 'example',
      body: { templateId: '1', cost: 10, key: 'exchange1' },
      response: { id: '1' },
    },
  ],
});
export const pointReturn = defineRoute({
  errors: ['COUPON_POINTS_RETURN'],
  id: 'coupon.pointReturn',
  method: 'POST',
  path: '/api/v1/points/exchanges/:id/return',
  summary: '退回未用兑换券',
  tags: ['coupon'],
  auth: 'user',
  params: z.object({ id }),
  response: z.object({ id }),
  examples: [{ name: 'example', params: { id: '1' }, response: { id: '1' } }],
});
