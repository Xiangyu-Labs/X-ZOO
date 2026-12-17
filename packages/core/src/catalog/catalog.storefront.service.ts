import { flashSalePrices } from './catalog.flashsale';
import { Money } from '../kernel/money';
import { cartBlockedProductIds, storefrontProductPromotion } from './catalog.promotion';
import type { PageQuery } from '@shop/contracts/conventions';
import type {
  FavoriteAddBatchBody,
  FavoriteAddBatchResult,
  FavoriteItem,
  HistoryItem,
  ProductCard,
  StorefrontProduct,
  StorefrontProductListQuery,
  StorefrontSku,
} from '@shop/contracts/catalog/schemas';

import * as coupon from '../coupon';
import { DomainError } from '../kernel/errors';
import { requireUserId, type Ctx } from '../kernel/context';
import { catalogConfig } from './catalog.config';
import { descriptionOut } from './catalog.description';
import * as repo from './catalog.repo';
import { normaliseKeyword, summariseReviews } from './catalog.rules';
import {
  categoryLevels,
  pageBounds,
  platformOf,
  toProductCard,
  withCartRule,
} from './catalog.service';

/**
 * What a shopper sees: the category menu, the product list and page, search,
 * favourites and 我的足迹.
 *
 * Every read here goes through a repo function that has `status = 'on_shelf'`
 * and `deleted_at IS NULL` built into its WHERE clause — not passed in as an
 * option a caller could forget. That is half of 下架 hiding a product
 * everywhere at once, and the reason `listSellableProducts` and
 * `findSellableProduct` exist as separate functions from `listProducts` and
 * `findProduct` rather than as a flag on them.
 */

// ---------------------------------------------------------------------------
// categories
// ---------------------------------------------------------------------------

// Conditional GET can compare the validator without loading and building the tree.
export function categoryTreeVersion(ctx: Ctx): Promise<string> {
  return repo.categoryVersion(ctx.db);
}

/**
 * The storefront menu.
 *
 * `version` is derived from the newest update plus the row count, so any
 * insert, edit, hide or delete moves it. A client may cache the tree and
 * refetch only when it changes. A key bumped by hand would be forgotten, and
 * shoppers would see last month's menu until the cache expired.
 */
export async function categoryTree(ctx: Ctx): Promise<{
  items: {
    id: string;
    name: string;
    iconUrl: string | null;
    bannerUrl: string | null;
    children: {
      id: string;
      name: string;
      iconUrl: string | null;
      bannerUrl: string | null;
      children: { id: string; name: string; iconUrl: string | null; bannerUrl: string | null }[];
    }[];
  }[];
  version: string;
}> {
  const rows = await repo.menuCategories(ctx.db);
  const slim = (row: repo.MenuCategory) => ({
    id: String(row.id),
    name: row.name,
    iconUrl: row.iconUrl,
    bannerUrl: row.bannerUrl,
  });
  return {
    items: categoryLevels(rows, slim),
    version: repo.categoryToken(rows),
  };
}

// ---------------------------------------------------------------------------
// products
// ---------------------------------------------------------------------------

/**
 * The list, and the search.
 *
 * Search is `ILIKE '%…%'` over `name` and `keyword`, served by the two
 * `gin_trgm_ops` indexes. That makes it case-insensitive and substring by
 * construction — including for Chinese, where trigrams ignore word boundaries,
 * so 白T恤 finds 经典白T恤. `%` and `_` in the shopper's input are escaped by
 * `likePattern`, so searching for `100%纯棉` does not match everything.
 *
 * A search with a keyword is logged, which is where 热门搜索 and the shopper's
 * own history come from. Logging is inside the same request but after the
 * count is known, so a keyword that found nothing is recorded as such and
 * never suggested to anybody else.
 */
export async function productList(
  ctx: Ctx,
  query: StorefrontProductListQuery,
  visit?: string,
): Promise<{ items: ProductCard[]; total: number; page: number; pageSize: number }> {
  const keyword = query.keyword ? normaliseKeyword(query.keyword) : undefined;

  let couponScope: repo.StorefrontProductFilter['couponScope'];
  if (query.couponId !== undefined) {
    const scope = await coupon.productScope(ctx, Number(query.couponId));
    if (scope === null) return { items: [], total: 0, page: query.page, pageSize: query.pageSize };
    couponScope =
      scope.scope === 'products'
        ? { productIds: scope.productIds }
        : scope.scope === 'categories'
          ? { categoryIds: scope.categoryIds }
          : undefined;
  }

  const { rows, total } = await repo.listSellableProducts(ctx.db, {
    inStock: query.inStock === 'true',
    now: ctx.clock.now(),
    keyword: keyword || undefined,
    categoryId: query.categoryId === undefined ? undefined : Number(query.categoryId),
    categoryRootId: query.categoryRootId === undefined ? undefined : Number(query.categoryRootId),
    labelId: query.labelId === undefined ? undefined : Number(query.labelId),
    ids: query.ids?.map(Number),
    categoryIds: query.categoryIds?.map(Number),
    labelIds: query.labelIds?.map(Number),
    priceFrom: query.priceFrom,
    priceTo: query.priceTo,
    feature: query.feature,
    recommendedFor: query.recommendedFor === undefined ? undefined : Number(query.recommendedFor),
    couponScope,
    sortBy: query.sortBy,
    sortOrder: query.sortOrder,
    ...pageBounds(query),
  });

  if (keyword && query.page === 1) {
    await ctx.withTx((tx) =>
      repo.recordSearch(tx, {
        visit,
        userId: ctx.actor.kind === 'user' ? ctx.actor.id : null,
        keyword,
        resultCount: total,
        platform: platformOf(ctx),
      }),
    );
  }

  const labels = await repo.labelsFor(
    ctx.db,
    rows.map((r) => r.id),
  );
  return {
    items: await withCartRule(
      ctx,
      rows.map((row) => toProductCard(row, labels.get(row.id) ?? [])),
      {
        pricesResolved:
          query.priceFrom !== undefined || query.priceTo !== undefined || query.sortBy === 'price',
      },
    ),
    total,
    page: query.page,
    pageSize: query.pageSize,
  };
}

/**
 * The product page.
 *
 * Refuses anything not on the shelf with `CATALOG_PRODUCT_NOT_FOUND` rather
 * than `..._NOT_ON_SALE`: a shopper following a stale link should not be told
 * that the product exists but is hidden, which is merchandising information.
 * The order path uses the other code, because there the caller is the shop
 * itself and needs to know why.
 *
 * The view is recorded here, once, into `product_events`. Browse history and
 * the operator's traffic report read the same rows, so nothing else may write a
 * second view row for the same page view.
 */
export async function productDetail(
  ctx: Ctx,
  input: { id: string },
  visit?: string,
): Promise<StorefrontProduct> {
  const productId = Number(input.id);
  const row = await repo.findSellableProduct(ctx.db, productId);
  if (!row) throw new DomainError('CATALOG_PRODUCT_NOT_FOUND');

  const userId = ctx.actor.kind === 'user' ? ctx.actor.id : null;

  const [labels, specs, skus, params, protections, gifts, description, counts] = await Promise.all([
    repo.labelsFor(ctx.db, [productId]),
    repo.listSpecs(ctx.db, productId),
    repo.listVisibleSkus(ctx.db, productId),
    repo.listParams(ctx.db, productId),
    repo.protectionsFor(ctx.db, productId),
    repo.productGiftIds(ctx.db, productId),
    repo.findDescription(ctx.db, productId),
    repo.reviewCountsFor(ctx.db, [productId]),
  ]);

  const favorited = userId === null ? null : await repo.isFavorited(ctx.db, { userId, productId });

  // One insert, no row lock. Bumping `products.views` here too, in the same
  // transaction, would make every concurrent view of one product queue on that
  // product's row lock — the page most likely to be hot would be the one that
  // slowed down — and every bump would write a new wide `products` tuple. The
  // worker folds these rows into `products.views` once a minute
  // (`foldProductViews`, `catalog.foldProductViews`).
  await repo.recordProductView(ctx.db, { visit, productId, userId, platform: platformOf(ctx) });

  const campaign = await storefrontProductPromotion(ctx, productId);
  const card = toProductCard(row, labels.get(productId) ?? []);
  if (campaign.promotion) {
    const owned = new Map(skus.map((sku) => [String(sku.id), sku]));
    campaign.promotion.skus = campaign.promotion.skus
      .filter((sku) => owned.has(sku.skuId))
      .map((sku) => ({
        ...sku,
        stock: Math.min(sku.stock, owned.get(sku.skuId)!.stock),
      }));

    const current = campaign.promotion;
    const buyable = current.skus.filter((sku) => sku.stock >= row.minPurchaseQuantity);
    if (current.kind === 'flashsale' && buyable.length === 0) {
      campaign.promotion = null;
    } else {
      const offers = current.kind === 'flashsale' && buyable.length ? buyable : current.skus;
      const lowest = offers.reduce<(typeof offers)[number] | undefined>(
        (best, sku) => (!best || Money.parse(sku.price).lt(Money.parse(best.price)) ? sku : best),
        undefined,
      );
      if (lowest) {
        current.price = lowest.price;
        if (current.kind === 'flashsale') current.originalPrice = lowest.originalPrice;
      }
      current.canBuy = current.canBuy && buyable.length > 0;
    }
  }

  return {
    ...card,
    ...campaign,
    canAddToCart:
      card.canAddToCart && !campaign.promotionConflict && campaign.promotion?.kind !== 'presale',
    // The folded count, up to a minute behind, and never this visit: the
    // shopper does not see his own view counted. One less thing to explain.
    views: row.views,
    sliderImages: row.sliderImages,
    videoUrl: row.videoUrl,
    videoPosterUrl: row.videoPosterUrl,
    specMode: row.specMode,
    minPurchaseQuantity: row.minPurchaseQuantity,
    purchaseLimitMode: row.purchaseLimitMode,
    purchaseLimitQuantity: row.purchaseLimitQuantity,
    freightMode: row.freightMode,
    fixedFreight: row.fixedFreight,
    ...descriptionOut(description),
    specs: specs.map((entry) => ({
      name: entry.spec.name,
      values: entry.values.map((value) => ({ value: value.value, imageUrl: value.imageUrl })),
    })),
    skus: skus.map(toStorefrontSku),
    params: params.map((param) => ({ name: param.name, value: param.value })),
    protections: protections.map((protection) => ({
      id: String(protection.id),
      title: protection.title,
      content: protection.content,
      iconUrl: protection.iconUrl,
    })),
    customForm: row.customForm,
    favorited,
    reviewSummary: summariseReviews(
      counts.get(productId) ?? {
        productId,
        total: 0,
        good: 0,
        medium: 0,
        bad: 0,
        withImages: 0,
        scoreSum: 0,
      },
    ),
    giftCouponIds: gifts.map((row) => String(row.id)),
  };
}

/** The spec matrix on its own, for the cart popup. */
export async function productSkus(
  ctx: Ctx,
  input: { id: string },
): Promise<{
  canAddToCart: boolean;
  minPurchaseQuantity: number;
  purchaseLimitMode: 'none' | 'per_order' | 'lifetime';
  purchaseLimitQuantity: number | null;

  productId: string;
  specMode: boolean;
  specs: { name: string; values: { value: string; imageUrl: string | null }[] }[];
  skus: StorefrontSku[];
}> {
  const productId = Number(input.id);
  const row = await repo.findSellableProduct(ctx.db, productId);
  if (!row) throw new DomainError('CATALOG_PRODUCT_NOT_FOUND');

  const [specs, skus] = await Promise.all([
    repo.listSpecs(ctx.db, productId),
    repo.listVisibleSkus(ctx.db, productId),
  ]);

  const prices = await flashSalePrices(
    ctx.db,
    new Map(skus.map((s) => [s.id, { price: s.price }])),
    ctx.clock.now(),
  );
  return {
    productId: String(productId),
    specMode: row.specMode,
    canAddToCart:
      toProductCard(row, []).canAddToCart &&
      !(await cartBlockedProductIds(ctx, [productId])).has(productId),
    minPurchaseQuantity: row.minPurchaseQuantity,
    purchaseLimitMode: row.kind === 'virtual_card' ? 'per_order' : row.purchaseLimitMode,
    purchaseLimitQuantity: row.kind === 'virtual_card' ? 1 : row.purchaseLimitQuantity,

    specs: specs.map((entry) => ({
      name: entry.spec.name,
      values: entry.values.map((value) => ({ value: value.value, imageUrl: value.imageUrl })),
    })),
    skus: skus.map((sku) => {
      const offer = prices.get(sku.id);
      return offer
        ? { ...toStorefrontSku(sku), price: offer.price, originalPrice: sku.price }
        : toStorefrontSku(sku);
    }),
  };
}

// ---------------------------------------------------------------------------
// search
// ---------------------------------------------------------------------------

export async function hotKeywords(
  ctx: Ctx,
): Promise<{ items: { keyword: string; count: number }[] }> {
  const config = await ctx.config.get(catalogConfig);
  const since = new Date(ctx.clock.now().getTime() - config.hotKeywordDays * 24 * 60 * 60 * 1000);
  const rows = await repo.hotKeywords(ctx.db, { since, limit: config.hotKeywordLimit });
  return { items: rows };
}

export async function searchHistory(
  ctx: Ctx,
): Promise<{ items: { keyword: string; searchedAt: string }[] }> {
  const userId = requireUserId(ctx);
  const config = await ctx.config.get(catalogConfig);
  const rows = await repo.listSearchHistory(ctx.db, {
    userId,
    limit: config.searchHistoryLimit,
  });
  return {
    items: rows.map((row) => ({ keyword: row.keyword, searchedAt: row.searchedAt.toISOString() })),
  };
}

export async function clearSearchHistory(ctx: Ctx): Promise<void> {
  const userId = requireUserId(ctx);
  await ctx.withTx((tx) => repo.clearSearchHistory(tx, userId));
}

// ---------------------------------------------------------------------------
// favourites
// ---------------------------------------------------------------------------

/**
 * The cards of the products a shopper favourited or viewed, **whether or not
 * they are still for sale**. Dropping the off-shelf ones left `total` (and
 * 我的's count) counting rows nobody could see, opened a list on an empty page
 * (「还没有收藏」 over a full list) and gave the shopper no way to remove them.
 * One no longer for sale is drawn sold out — no stock, no 加入购物车 — and carries
 * `available: false`, so the list says 已下架 the way its product page does.
 */
async function listedCards(
  ctx: Ctx,
  productIds: readonly number[],
): Promise<Map<number, { product: ProductCard; available: boolean }>> {
  const products = await repo.productsByIds(ctx.db, productIds);
  const labels = await repo.labelsFor(ctx.db, [...products.keys()]);
  const ruled = new Map(
    (
      await withCartRule(
        ctx,
        [...products.values()].map((product) =>
          toProductCard(product, labels.get(product.id) ?? []),
        ),
      )
    ).map((card) => [Number(card.id), card]),
  );
  const cards = new Map<number, { product: ProductCard; available: boolean }>();
  for (const product of products.values()) {
    const card = ruled.get(product.id)!;
    const available = product.status === 'on_shelf' && product.deletedAt === null;
    cards.set(product.id, {
      product: available ? card : { ...card, stock: 0, canAddToCart: false },
      available,
    });
  }
  return cards;
}

/** 我的收藏, newest first; every row counted in `total` is on its page (see `listedCards`). */
export async function favoriteList(
  ctx: Ctx,
  query: PageQuery,
): Promise<{ items: FavoriteItem[]; total: number; page: number; pageSize: number }> {
  const userId = requireUserId(ctx);
  const { rows, total } = await repo.listFavorites(ctx.db, { userId, ...pageBounds(query) });
  const cards = await listedCards(
    ctx,
    rows.map((r) => r.productId),
  );

  const items: FavoriteItem[] = [];
  for (const row of rows) {
    const listed = cards.get(row.productId);
    if (!listed) continue;
    items.push({ ...listed, createdAt: row.createdAt.toISOString() });
  }
  return { items, total, page: query.page, pageSize: query.pageSize };
}

/**
 * Idempotent by construction: composite primary key plus
 * `ON CONFLICT DO NOTHING`. A double-tapped heart is one row and one 201, not
 * a 409 the app has to special-case.
 */
export async function favoriteAdd(
  ctx: Ctx,
  body: { productId: string },
): Promise<{ favorited: true }> {
  const userId = requireUserId(ctx);
  const productId = Number(body.productId);

  await ctx.withTx(async (tx) => {
    const { sellable } = await repo.addFavorites(tx, {
      userId,
      productIds: [productId],
      platform: platformOf(ctx),
    });
    if (!sellable.has(productId)) throw new DomainError('CATALOG_PRODUCT_NOT_FOUND');
  });

  return { favorited: true };
}

/**
 * 批量收藏.
 *
 * One transaction rather than N requests from the storefront, so the answer's
 * `favorited: true` is true of every id at the same instant. Partial-tolerant
 * on purpose: an id whose product went off shelf between the list and the
 * button comes back `false` rather than taking the other 49 down with it —
 * exactly the trade 再次购买 makes.
 *
 * Duplicate ids are collapsed first, so `added` counts rows and not requests.
 */
export async function favoriteAddBatch(
  ctx: Ctx,
  body: FavoriteAddBatchBody,
): Promise<FavoriteAddBatchResult> {
  const userId = requireUserId(ctx);
  const productIds = [...new Set(body.productIds.map(Number))];

  return ctx.withTx(async (tx) => {
    const { added } = await repo.addFavorites(tx, {
      userId,
      productIds,
      platform: platformOf(ctx),
    });
    const favorites = await repo.favoriteIds(tx, userId, productIds);
    return {
      added,
      items: body.productIds.map((productId) => ({
        productId,
        favorited: favorites.has(Number(productId)),
      })),
    };
  });
}

export async function favoriteRemove(ctx: Ctx, input: { productId: string }): Promise<void> {
  const userId = requireUserId(ctx);
  await ctx.withTx((tx) =>
    repo.removeFavorites(tx, { userId, productIds: [Number(input.productId)] }),
  );
}

export async function favoriteRemoveBatch(
  ctx: Ctx,
  body: { productIds: string[] },
): Promise<{ removed: number }> {
  const userId = requireUserId(ctx);
  const removed = await ctx.withTx((tx) =>
    repo.removeFavorites(tx, { userId, productIds: body.productIds.map(Number) }),
  );
  return { removed };
}

// ---------------------------------------------------------------------------
// browse history
// ---------------------------------------------------------------------------

/**
 * 我的足迹, derived from `product_events` rather than a table of its own.
 *
 * Grouped by product and ordered by the most recent view, so revisiting a
 * product moves it to the top instead of filling the list with twenty copies,
 * and the database does the de-duplication rather than the application, so the
 * page does not slow down the more a shopper browses.
 *
 * The window is `browseHistoryDays`; the pruning job removes what falls out of
 * it, so the list and the retention policy cannot disagree.
 */
export async function historyList(
  ctx: Ctx,
  query: PageQuery,
): Promise<{ items: HistoryItem[]; total: number; page: number; pageSize: number }> {
  const userId = requireUserId(ctx);
  const config = await ctx.config.get(catalogConfig);
  const since = new Date(
    ctx.clock.now().getTime() - config.browseHistoryDays * 24 * 60 * 60 * 1000,
  );

  const { rows, total } = await repo.listBrowseHistory(ctx.db, {
    userId,
    since,
    ...pageBounds(query),
  });

  const cards = await listedCards(
    ctx,
    rows.map((r) => r.productId),
  );

  const items: HistoryItem[] = [];
  for (const row of rows) {
    const listed = cards.get(row.productId);
    if (!listed) continue;
    items.push({ ...listed, viewedAt: row.viewedAt.toISOString() });
  }
  return { items, total, page: query.page, pageSize: query.pageSize };
}

export async function historyClear(ctx: Ctx): Promise<void> {
  const userId = requireUserId(ctx);
  await ctx.withTx((tx) => repo.clearBrowseHistory(tx, { userId }));
}

export async function historyRemove(
  ctx: Ctx,
  body: { productIds: string[] },
): Promise<{ removed: number }> {
  const userId = requireUserId(ctx);
  const removed = await ctx.withTx((tx) =>
    repo.clearBrowseHistory(tx, { userId, productIds: body.productIds.map(Number) }),
  );
  return { removed };
}

/**
 * The retention sweep, called by the worker.
 *
 * Batched so a long-neglected shop drains over several runs instead of holding
 * one long transaction over a million rows.
 */
export async function pruneBrowseHistory(
  ctx: Ctx,
  options: { limit?: number } = {},
): Promise<{ deleted: number }> {
  const config = await ctx.config.get(catalogConfig);
  const before = new Date(
    ctx.clock.now().getTime() - config.browseHistoryDays * 24 * 60 * 60 * 1000,
  );
  const deleted = await ctx.withTx((tx) =>
    repo.pruneBrowseHistory(tx, { before, limit: options.limit ?? 5000 }),
  );
  return { deleted };
}

// ---------------------------------------------------------------------------
// row -> DTO
// ---------------------------------------------------------------------------

function toStorefrontSku(row: repo.SkuRow): StorefrontSku {
  return {
    id: String(row.id),
    skuCode: row.skuCode,
    specText: row.specText,
    specValues: row.specValues,
    imageUrl: row.imageUrl,
    price: row.price,
    originalPrice: row.originalPrice,
    stock: row.stock,
    weight: row.weight,
    volume: row.volume,
  };
}
