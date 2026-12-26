import { z } from 'zod';
import { id, instant, pageQuery } from '../_conventions/common';

export const giftMode = z.enum(['product', 'sku', 'count', 'amount']);
export const giftState = z.enum(['upcoming', 'active', 'ended']);
export const giftQuery = pageQuery.extend({
  group: z.enum(['buy', 'threshold']),
  keyword: z.string().trim().max(80).optional(),
  product: z.string().trim().max(128).optional(),
  state: giftState.optional(),
});
const rule = z.object({
  productId: id.optional(),
  skuId: id.optional(),
  // Thresholds are counts or integer fen.
  threshold: z.number().int().positive().max(999999999999).optional(),
  gifts: z
    .array(z.object({ skuId: id, quantity: z.number().int().min(1).max(999) }))
    .min(1)
    .max(20),
});
export const giftForm = z
  .object({
    title: z.string().trim().min(1, '请填写活动标题').max(80, '活动标题最多80字'),
    mode: giftMode,
    startsAt: instant,
    endsAt: instant,
    productIds: z.array(id).min(1, '请选择活动商品').max(100, '最多选择100件商品'),
    rules: z.array(rule).min(1, '请设置赠品').max(2000),
  })
  .superRefine((v, c) => {
    const error = (message: string) => c.addIssue({ code: 'custom', message });
    if (Date.parse(v.startsAt) >= Date.parse(v.endsAt)) error('结束时间须晚于开始时间');
    const products = new Set(v.productIds);
    if (products.size !== v.productIds.length) error('请勿重复选择商品');
    const threshold = v.mode === 'count' || v.mode === 'amount';
    if (threshold && v.rules.length > 5) error('最多设置五级优惠');
    let previous = 0;
    const seen = new Set<string>();
    const configured = new Set<string>();
    for (const r of v.rules) {
      if (new Set(r.gifts.map((g) => g.skuId)).size !== r.gifts.length)
        error('同一档赠品请合并件数');
      if (threshold) {
        if (r.productId || r.skuId || !r.threshold || r.threshold <= previous)
          error('请按从低到高填写每一级门槛');
        previous = r.threshold ?? 0;
      } else {
        const key = v.mode === 'sku' ? r.skuId : r.productId;
        if (
          !r.productId ||
          !products.has(r.productId) ||
          !key ||
          seen.has(key) ||
          r.threshold ||
          (v.mode === 'product' && r.skuId)
        )
          error('请检查活动商品和规格，不能重复设置');
        if (key) seen.add(key);
        if (r.productId) configured.add(r.productId);
      }
    }
    if (!threshold && products.size !== configured.size) error('每个活动商品至少设置一种赠品');
  });
export type GiftForm = z.infer<typeof giftForm>;
export const giftRow = z.object({
  id,
  title: z.string(),
  mode: giftMode,
  startsAt: instant,
  endsAt: instant,
  createdAt: instant,
  state: giftState,
  settings: z.array(z.string()),
});
