import type { GiftForm, giftRow } from '@shop/contracts/catalog/gifts';
import type { DbOrTx } from '@shop/db';
import type { Ctx } from '../kernel/context';
import { DomainError } from '../kernel/errors';
import { Money } from '../kernel/money';
import type { SkuForSale } from '../order';
import * as repo from './gift.repo';
import { productsByIds, skusByIds } from './catalog.repo';
import { lockPromotionProducts } from './catalog.promotion.repo';
import { catalogSalePort } from './catalog.sale';

type Purchase = { productId: number; skuId: number; quantity: number; fen: number };
type Campaign = Pick<repo.Activity, 'mode' | 'rules' | 'productIds'>;
export function awards(activities: Campaign[], lines: Purchase[]) {
  const quantities = new Map<number, number>();
  function add(rule: Campaign['rules'][number], multiplier: number) {
    for (const gift of rule.gifts) {
      const id = Number(gift.skuId);
      quantities.set(id, (quantities.get(id) ?? 0) + gift.quantity * multiplier);
    }
  }
  for (const a of activities) {
    if (a.mode === 'product' || a.mode === 'sku') {
      const byId = new Map(
        a.rules.map((r) => [Number(a.mode === 'sku' ? r.skuId : r.productId), r]),
      );
      for (const line of lines) {
        const r = byId.get(a.mode === 'sku' ? line.skuId : line.productId);
        if (r && Number(r.productId) === line.productId) add(r, line.quantity);
      }
    } else {
      const ids = new Set(a.productIds);
      const total = lines.reduce(
        (sum, l) =>
          ids.has(String(l.productId)) ? sum + (a.mode === 'count' ? l.quantity : l.fen) : sum,
        0,
      );
      const tier = a.rules.findLast((r) => (r.threshold ?? Infinity) <= total);
      if (tier) add(tier, 1);
    }
  }
  return quantities;
}
function giftIds(rows: Campaign[]) {
  return [
    ...new Set(rows.flatMap((a) => a.rules.flatMap((r) => r.gifts.map((g) => Number(g.skuId))))),
  ];
}
function label(sku: SkuForSale) {
  return [sku.productName, sku.specText].filter(Boolean).join(' · ');
}
function eligible(sku: SkuForSale | undefined): sku is SkuForSale {
  return !!sku && sku.onSale && sku.productKind === 'physical' && sku.stock > 0;
}
function descriptions(a: Campaign, skus: Map<number, SkuForSale>, buyer = false) {
  return a.rules.flatMap((r) => {
    const gifts = r.gifts.flatMap((g) => {
      const sku = skus.get(Number(g.skuId));
      if (buyer && (!eligible(sku) || sku.stock < g.quantity)) return [];
      const warning =
        !buyer && (!eligible(sku) || sku.stock < g.quantity)
          ? '（不可赠送，请检查上下架及库存）'
          : '';
      return [(sku ? label(sku) : '已失效赠品') + ' × ' + g.quantity + warning];
    });
    if (!gifts.length) return [];
    const prefix =
      a.mode === 'amount'
        ? '满 ' + Money.fromFen(r.threshold!).toString() + ' 元'
        : a.mode === 'count'
          ? '满 ' + r.threshold + ' 件'
          : (buyer ? '' : (skus.get(Number(r.skuId))?.specText ?? '商品 ' + r.productId) + ' ') +
            '每件';
    return [prefix + '赠 ' + gifts.join('、')];
  });
}
export async function giftHints(db: DbOrTx, productId: number, now: Date) {
  const rows = await repo.active(db, [String(productId)], now);
  const skus = await catalogSalePort.getSkusForSale(db, giftIds(rows), now);
  return rows.flatMap((a) =>
    a.rules.flatMap((r) =>
      r.productId && Number(r.productId) !== productId
        ? []
        : descriptions({ ...a, rules: [r] }, skus, true).map((text) => ({
            skuId: r.skuId ?? null,
            text,
          })),
    ),
  );
}
export async function giftsFor(db: DbOrTx, lines: Purchase[], now: Date) {
  const resolve = await prepareGifts(
    db,
    lines.map((l) => l.productId),
    now,
  );
  return resolve(lines);
}

// If A gives B and B gives A, taking only the purchased product lock first
// would deadlock two checkouts. Resolve the activity set once per draft.
export async function prepareGifts(db: DbOrTx, productIds: number[], now: Date) {
  const ids = new Set(productIds.map(String));
  const rows = await repo.active(db, [...ids], now);
  if (!rows.length) return async () => [];
  const relevant = rows.map((row) => ({
    ...row,
    rules: row.rules.filter((rule) => !rule.productId || ids.has(rule.productId)),
  }));
  if ('rollback' in db) {
    const skus = await skusByIds(db, giftIds(relevant));
    await lockPromotionProducts(db, [...productIds, ...[...skus.values()].map((s) => s.productId)]);
  }
  return (lines: Purchase[]) => resolveAwards(db, lines, now, relevant);
}
async function resolveAwards(db: DbOrTx, lines: Purchase[], now: Date, rows: Campaign[]) {
  const quantities = awards(rows, lines);
  const skus = await catalogSalePort.getSkusForSale(db, [...quantities.keys()], now);
  return [...quantities].flatMap(([id, quantity]) => {
    const sku = skus.get(id);
    const bought = lines.filter((l) => l.skuId === id).reduce((n, l) => n + l.quantity, 0);
    return eligible(sku) && sku.stock >= quantity + bought ? [{ sku, quantity }] : [];
  });
}
export async function giftList(ctx: Ctx, q: repo.Query) {
  const now = ctx.clock.now();
  const { rows, total } = await repo.list(ctx.db, q, now);
  const ids = giftIds(rows).concat(
    rows.flatMap((a) => a.rules.flatMap((r) => (r.skuId ? [Number(r.skuId)] : []))),
  );
  const skus = await catalogSalePort.getSkusForSale(ctx.db, [...new Set(ids)], now);
  return {
    page: q.page,
    pageSize: q.pageSize,
    total,
    items: rows.map((a): typeof giftRow._output => ({
      id: String(a.id),
      title: a.title,
      mode: a.mode as GiftForm['mode'],
      createdAt: a.createdAt.toISOString(),
      startsAt: a.startsAt.toISOString(),
      endsAt: a.endsAt.toISOString(),
      state: a.stoppedAt || a.endsAt <= now ? 'ended' : a.startsAt > now ? 'upcoming' : 'active',
      settings: descriptions(a, skus),
    })),
  };
}
export async function giftCreate(ctx: Ctx, body: GiftForm) {
  return ctx.withTx(async (tx) => {
    const now = ctx.clock.now();
    const products = await productsByIds(tx, body.productIds.map(Number));
    const sources = await skusByIds(
      tx,
      body.rules.flatMap((r) => (r.skuId ? [Number(r.skuId)] : [])),
    );
    const ids = giftIds([body]);
    const skus = await catalogSalePort.getSkusForSale(tx, ids, now);
    if (
      new Date(body.endsAt) <= now ||
      body.productIds.some((id) => {
        const p = products.get(Number(id));
        return !p || p.deletedAt || p.kind !== 'physical';
      }) ||
      body.rules.some(
        (r) => r.skuId && sources.get(Number(r.skuId))?.productId !== Number(r.productId),
      ) ||
      body.rules.some((r) =>
        r.gifts.some((g) => {
          const sku = skus.get(Number(g.skuId));
          return !eligible(sku) || sku.stock < g.quantity;
        }),
      )
    )
      throw new DomainError('CATALOG_GIFT_INVALID');
    const result = await repo.insert(tx, {
      ...body,
      startsAt: new Date(body.startsAt),
      endsAt: new Date(body.endsAt),
      createdAt: now,
    });
    return { id: String(result.id) };
  });
}
export async function giftStop(ctx: Ctx, { id }: { id: string }) {
  return ctx.withTx(async (tx) => {
    if (!(await repo.stop(tx, Number(id), ctx.clock.now())).length)
      throw new DomainError('CATALOG_GIFT_INVALID');
    return { id };
  });
}
