import { describe, expect, it } from 'vitest';

import { adminUserListQuery, userLabelForm } from '../user/schemas';
import { adminProductForm } from './schemas';

const base = {
  name: '话费充值卡',
  kind: 'virtual_card',
  status: 'on_shelf',
  imageUrl: 'https://example.test/p.png',
  sliderImages: [],
  displaySalesBoost: 0,
  specMode: false,
  specs: [],
  freightMode: 'free',
  purchaseLimitMode: 'none',
  minPurchaseQuantity: 1,
  sortOrder: 0,
  descriptionHtml: '',
  categoryIds: ['1'],
};

const sku = { specValues: {}, price: '30.00', isDefault: true, isVisible: true, sortOrder: 0 };

describe('a 卡密 product in the editor', () => {
  it('allows only purchasable minimums and fillable required fields', () => {
    const product = { ...base, kind: 'physical', skus: [{ ...sku, stock: 10000 }] };
    expect(adminProductForm.safeParse({ ...product, minPurchaseQuantity: 9999 }).success).toBe(
      true,
    );
    expect(adminProductForm.safeParse({ ...product, minPurchaseQuantity: 10000 }).success).toBe(
      false,
    );
    expect(
      adminProductForm.safeParse({ ...base, skus: [{ ...sku, stock: 0 }], minPurchaseQuantity: 2 })
        .success,
    ).toBe(false);
    expect(
      adminProductForm.safeParse({
        ...product,
        customForm: [{ type: 'image', key: 'photo', label: '照片', required: true }],
      }).success,
    ).toBe(false);
  });

  it('accepts the pool the editor was shown, echoed back as stock', () => {
    const parsed = adminProductForm.safeParse({
      ...base,
      skus: [{ ...sku, stock: 3, expectedStock: 3 }],
    });
    expect(parsed.success).toBe(true);
  });

  it('refuses a stock the operator typed', () => {
    const typed = adminProductForm.safeParse({
      ...base,
      skus: [{ ...sku, stock: 5, expectedStock: 3 }],
    });
    expect(typed.success).toBe(false);
    const fresh = adminProductForm.safeParse({ ...base, skus: [{ ...sku, stock: 5 }] });
    expect(fresh.success).toBe(false);
    expect(fresh.error?.issues[0]?.message).toContain('卡密');
  });
});

describe('what an API client (MCP, the CLI) sends is trimmed too', () => {
  it('saves 「 T恤 」 as 「T恤」 and refuses a name that is only spaces', () => {
    const parsed = adminProductForm.parse({
      ...base,
      name: '  T恤 ',
      skus: [{ ...sku, stock: 0 }],
    });
    expect(parsed.name).toBe('T恤');
    expect(
      adminProductForm.safeParse({ ...base, name: '   ', skus: [{ ...sku, stock: 0 }] }).success,
    ).toBe(false);
  });

  it('searches for the keyword without the space an input method left behind', () => {
    expect(adminUserListQuery.parse({ keyword: '小明 ' }).keyword).toBe('小明');
    expect(userLabelForm.safeParse({ name: '  ' }).success).toBe(false);
  });
});

describe('起购 and 限购', () => {
  it('refuses 起购 above 限购, a product nobody could buy', () => {
    const limited = {
      ...base,
      kind: 'physical',
      purchaseLimitMode: 'per_order',
      skus: [{ ...sku, stock: 0 }],
    };
    const refused = adminProductForm.safeParse({
      ...limited,
      minPurchaseQuantity: 3,
      purchaseLimitQuantity: 2,
    });
    expect(refused.success).toBe(false);
    expect(refused.error?.issues[0]?.path).toEqual(['minPurchaseQuantity']);
    expect(
      adminProductForm.safeParse({ ...limited, minPurchaseQuantity: 2, purchaseLimitQuantity: 2 })
        .success,
    ).toBe(true);
  });
});

describe('售价 against 原价', () => {
  const parse = (skus: object[], specMode = false) =>
    adminProductForm.safeParse({
      ...base,
      kind: 'physical',
      specMode,
      specs: specMode ? [{ name: '颜色', values: [{ value: '红' }, { value: '蓝' }] }] : [],
      skus,
    });
  const messages = (result: ReturnType<typeof parse>) =>
    result.success ? [] : result.error.issues.map((issue) => [issue.path.join('.'), issue.message]);

  it('takes a 原价 equal to or above 售价, or none', () => {
    expect(parse([{ ...sku, stock: 1, originalPrice: '30.00' }]).success).toBe(true);
    expect(parse([{ ...sku, stock: 1, originalPrice: '30.10' }]).success).toBe(true);
    expect(parse([{ ...sku, stock: 1 }]).success).toBe(true);
  });

  it('refuses a 售价 above 原价, naming the spec it is on', () => {
    expect(messages(parse([{ ...sku, stock: 1, originalPrice: '29.99' }]))).toEqual([
      ['skus.0.originalPrice', '售价不能高于原价'],
    ]);
    const red = { ...sku, specValues: { 颜色: '红' }, stock: 1, originalPrice: '30.00' };
    const blue = { ...red, specValues: { 颜色: '蓝' }, price: '100.00', isDefault: false };
    expect(messages(parse([red, blue], true))).toEqual([
      ['skus.1.originalPrice', '「蓝」售价不能高于原价'],
    ]);
  });
});

describe('秒杀价 against 单独购买价', () => {
  const promotion = (skus: object[]) => ({
    mode: 'flashsale',
    expectedVersion: 0,
    settings: { startAt: '2099-12-01T10:00:00+08:00', endAt: '2099-12-01T12:00:00+08:00', skus },
  });
  const parse = (skus: object[], flash: object[], specMode = false) =>
    adminProductForm.safeParse({
      ...base,
      kind: 'physical',
      specMode,
      specs: specMode ? [{ name: '颜色', values: [{ value: '红' }, { value: '蓝' }] }] : [],
      skus,
      promotion: promotion(flash),
    });
  const messages = (result: ReturnType<typeof parse>) =>
    result.success ? [] : result.error.issues.map((issue) => [issue.path.join('.'), issue.message]);

  it('takes a 秒杀价 below the SKU price', () => {
    expect(parse([{ ...sku, stock: 1 }], [{ specValues: {}, price: '29.99' }]).success).toBe(true);
  });

  it('refuses one equal to or above it, naming the spec it is on', () => {
    expect(messages(parse([{ ...sku, stock: 1 }], [{ specValues: {}, price: '30.00' }]))).toEqual([
      ['promotion.settings.skus.0.price', '秒杀价必须低于单独购买价'],
    ]);
    const red = { ...sku, specValues: { 颜色: '红' }, stock: 1 };
    const blue = { ...red, specValues: { 颜色: '蓝' }, isDefault: false };
    expect(
      messages(
        parse(
          [red, blue],
          [
            { specValues: { 颜色: '红' }, price: '20.00' },
            { specValues: { 颜色: '蓝' }, price: '31.00' },
          ],
          true,
        ),
      ),
    ).toEqual([['promotion.settings.skus.1.price', '「蓝」秒杀价必须低于单独购买价']]);
  });
});
