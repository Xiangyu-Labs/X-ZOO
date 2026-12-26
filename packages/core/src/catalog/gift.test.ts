import { describe, it, expect } from 'vitest';
import { giftForm } from '@shop/contracts/catalog/gifts';
import { awards } from './gift.service';

const lines = [
  { productId: 1, skuId: 11, quantity: 2, fen: 110 },
  { productId: 1, skuId: 12, quantity: 1, fen: 90 },
  { productId: 2, skuId: 22, quantity: 10, fen: 9000 },
];
const gifts = [
  { skuId: '3', quantity: 1 },
  { skuId: '4', quantity: 2 },
];
const base = {
  title: '夏日',
  startsAt: '2026-08-01T00:00:00+08:00',
  endsAt: '2026-09-01T00:00:00+08:00',
  productIds: ['1'],
};
describe('赠品规则', () => {
  it('multiplies per purchased unit across SKUs and aggregates overlapping gifts', () => {
    const product = { ...base, mode: 'product', rules: [{ productId: '1', gifts }] };
    const sku = { ...base, mode: 'sku', rules: [{ productId: '1', skuId: '11', gifts }] };
    expect([...awards([product, sku], lines)]).toEqual([
      [3, 5],
      [4, 10],
    ]);
  });
  it.each([
    ['count', 3],
    ['amount', 200],
  ] as const)('keeps the highest reached %s tier on selected products only', (mode, limit) => {
    const form = giftForm.parse({
      ...base,
      mode,
      rules: [
        { threshold: 1, gifts: [gifts[0]] },
        { threshold: limit, gifts },
        { threshold: limit + 1, gifts: [gifts[1]] },
      ],
    });
    expect([...awards([form], lines)]).toEqual([
      [3, 1],
      [4, 2],
    ]);
  });
  it('rejects duplicate, misordered, oversize and empty selections', () => {
    const tier = { threshold: 1, gifts };
    const form = { ...base, mode: 'amount', rules: [tier] };
    for (const patch of [
      { rules: [tier, tier] },
      { rules: [{ threshold: 2, gifts }, tier] },
      { rules: Array.from({ length: 6 }, (_, i) => ({ threshold: i + 1, gifts })) },
      { productIds: [] },
      { productIds: Array.from({ length: 101 }, (_, i) => String(i + 1)) },
      { rules: [{ threshold: 2, gifts: [] }] },
    ]) {
      expect(giftForm.safeParse({ ...form, ...patch }).success).toBe(false);
    }
  });
});
