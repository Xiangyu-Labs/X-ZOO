import { defineMenu } from './types';
export default defineMenu({
  key: 'gifts',
  label: '赠品',
  icon: 'GiftOutlined',
  order: 330,
  children: [
    {
      key: 'gifts.activities',
      label: '赠品活动',
      path: '/admin/gifts/activities',
      permission: 'catalog:gift:read',
      order: 10,
    },
    {
      key: 'gifts.buy',
      label: '商品买赠',
      path: '/admin/gifts/buy',
      permission: 'catalog:gift:write',
      order: 20,
    },
    {
      key: 'gifts.threshold',
      label: '店铺满赠',
      path: '/admin/gifts/threshold',
      permission: 'catalog:gift:write',
      order: 30,
    },
  ],
});
