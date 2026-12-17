import type { DbOrTx, Tx } from '@shop/db';
import type {
  ProductPromotionAdmin,
  ProductPromotionCandidate,
  ProductPromotionInput,
  ProductPromotionSettings,
  StorefrontPromotion,
} from '@shop/contracts/catalog/promotion';
import type { AdminProductDetail } from '@shop/contracts/catalog/schemas';
import { hasPermission } from '../auth';
import { createCtx, type Ctx } from '../kernel/context';
import { DomainError } from '../kernel/errors';
import { comboKey } from './catalog.rules';
import * as repo from './catalog.promotion.repo';

type Kind = 'presale' | 'groupbuy' | 'flashsale';

export type PromotionSubject = Pick<
  AdminProductDetail,
  'id' | 'name' | 'imageUrl' | 'sliderImages' | 'price'
> & {
  skus: Pick<
    AdminProductDetail['skus'][number],
    'id' | 'specValues' | 'price' | 'stock' | 'isVisible' | 'specText'
  >[];
};
export interface ProductPromotionPort {
  candidates(
    ctx: Ctx,
    productId: number,
    includeId: number | null,
  ): Promise<ProductPromotionCandidate[]>;
  save(
    ctx: Ctx,
    input: {
      product: PromotionSubject;
      activityId: string | null;
      settings: ProductPromotionSettings;
    },
  ): Promise<string>;
  end(ctx: Ctx, activityId: string): Promise<void>;
  storefront(ctx: Ctx, activityId: string): Promise<StorefrontPromotion>;
  /**
   * `candidates` for a whole page of product cards, reduced to what the cart
   * rule reads: each product's not-ended activities, plus `includeIds` (the
   * linked ones) even when ended. One query, not one per product.
   */
  summaries(
    ctx: Ctx,
    productIds: readonly number[],
    includeIds: readonly number[],
  ): Promise<PromotionSummary[]>;
}
export interface PromotionSummary {
  productId: number;
  activityId: string;
  status: string;
  startAt: Date;
  endAt: Date;
}
const ports = new Map<Kind, ProductPromotionPort>();
export function registerProductPromotionPort(kind: Kind, port: ProductPromotionPort): void {
  ports.set(kind, port);
}
/**
 * The atoms the product editor's sale mode checks for every registered kind: read to see a
 * campaign's settings, write to change or end it. No route names them (the product routes
 * carry `catalog:product:*`), so the `permissions` guard counts them as used through here.
 */
export function productPromotionAtoms(): string[] {
  return [...ports.keys()].flatMap((kind) => [`${kind}:activity:read`, `${kind}:activity:write`]);
}
function portOf(kind: Kind): ProductPromotionPort {
  const port = ports.get(kind);
  if (!port) throw new DomainError('CATALOG_PROMOTION_INVALID');
  return port;
}
/** All nested service transactions reuse this handle, never a second pool connection. */
export function promotionTxContext(ctx: Ctx, tx: DbOrTx): Ctx {
  return createCtx({ ...ctx, db: tx as Ctx['db'] });
}
function linkSelection(link: repo.PromotionLink | null): { kind: Kind; activityId: string } | null {
  if (link?.presaleActivityId)
    return { kind: 'presale', activityId: String(link.presaleActivityId) };
  if (link?.groupbuyActivityId)
    return { kind: 'groupbuy', activityId: String(link.groupbuyActivityId) };
  if (link?.flashSaleActivityId)
    return { kind: 'flashsale', activityId: String(link.flashSaleActivityId) };
  return null;
}
function openCandidate(candidate: ProductPromotionCandidate, now: Date): boolean {
  return (
    candidate.status !== 'ended' &&
    !!candidate.settings &&
    Date.parse(candidate.settings.endAt) > now.getTime()
  );
}
export async function productPromotionState(
  ctx: Ctx,
  productId: number,
): Promise<ProductPromotionAdmin> {
  const link = await repo.findPromotionLink(ctx.db, productId);
  const selection = linkSelection(link);
  const candidates: ProductPromotionCandidate[] = [];
  for (const [kind, port] of ports) {
    candidates.push(
      ...(await port.candidates(
        ctx,
        productId,
        selection?.kind === kind ? Number(selection.activityId) : null,
      )),
    );
  }
  const live = candidates.filter((candidate) => openCandidate(candidate, ctx.clock.now()));
  const current =
    (selection &&
    candidates.some(
      (candidate) =>
        candidate.kind === selection.kind && candidate.activityId === selection.activityId,
    )
      ? selection
      : null) ?? (live.length === 1 ? live[0]! : null);
  return {
    version: link?.version ?? 0,
    mode: current?.kind ?? 'normal',
    activityId: current?.activityId ?? null,
    conflict: live.length > 1,
    candidates,
  };
}
export async function adminProductPromotion(
  ctx: Ctx,
  productId: number,
): Promise<ProductPromotionAdmin> {
  const state = await productPromotionState(ctx, productId);
  return {
    ...state,
    candidates: state.candidates.map((candidate) => {
      if (hasPermission(ctx.actor, `${candidate.kind}:activity:read`)) return candidate;
      const { settings: _settings, ...summary } = candidate;
      return summary;
    }),
  };
}
function requireWrite(ctx: Ctx, kind: Kind): void {
  if (!hasPermission(ctx.actor, `${kind}:activity:write`)) throw new DomainError('FORBIDDEN');
}
export async function lockProductPromotionForWrite(
  ctx: Ctx,
  tx: Tx,
  productId: number,
): Promise<void> {
  if (!hasPermission(ctx.actor, 'catalog:product:write')) throw new DomainError('FORBIDDEN');
  if (!(await repo.lockPromotionProduct(tx, productId)))
    throw new DomainError('CATALOG_PRODUCT_NOT_FOUND');
}
/** Deletion keeps the domain-specific delete permission. Use exactly the
 * same parent lock as checkout, without expanding edit permissions. */
export async function lockPromotionDeletion(ctx: Ctx, tx: Tx, productId: number, kind: Kind) {
  if (!hasPermission(ctx.actor, `${kind}:activity:delete`)) throw new DomainError('FORBIDDEN');
  await repo.lockPromotionProducts(tx, [productId]);
}

export async function touchProductPromotion(
  ctx: Ctx,
  tx: Tx,
  productId: number,
  kind: Kind,
  activityId: string,
): Promise<void> {
  await repo.touchPromotionLink(tx, productId, kind, Number(activityId), ctx.clock.now());
}
/** Legacy activity APIs share the same product lock and cannot create a second current campaign. */
export async function guardProductPromotionWrite(
  ctx: Ctx,
  tx: Tx,
  productId: number,
  kind: Kind,
  activityId?: string,
): Promise<void> {
  await lockProductPromotionForWrite(ctx, tx, productId);
  const state = await productPromotionState(promotionTxContext(ctx, tx), productId);
  if (
    state.candidates.some(
      (candidate) =>
        openCandidate(candidate, ctx.clock.now()) &&
        (candidate.kind !== kind || candidate.activityId !== activityId),
    )
  ) {
    throw new DomainError('CATALOG_PROMOTION_CONFLICT');
  }
}
export async function associateProductPromotion(
  ctx: Ctx,
  tx: Tx,
  productId: number,
  kind: Kind,
  activityId: string,
): Promise<void> {
  await repo.setPromotionLink(tx, {
    productId,
    kind,
    activityId: Number(activityId),
    now: ctx.clock.now(),
  });
}
export async function saveProductPromotion(
  ctx: Ctx,
  tx: Tx,
  product: PromotionSubject,
  input: ProductPromotionInput,
): Promise<void> {
  const child = promotionTxContext(ctx, tx);
  const state = await productPromotionState(child, Number(product.id));
  if (input.expectedVersion !== state.version) throw new DomainError('CATALOG_PROMOTION_CHANGED');
  if (input.mode !== 'normal') requireWrite(ctx, input.mode);
  if (state.mode !== 'normal') requireWrite(ctx, state.mode);
  if (state.conflict && input.mode !== 'normal' && !input.activityId)
    throw new DomainError('CATALOG_PROMOTION_CONFLICT');
  const chosen =
    input.mode === 'normal'
      ? undefined
      : state.candidates.find(
          (candidate) =>
            candidate.kind === input.mode &&
            candidate.activityId ===
              (input.activityId ?? (state.mode === input.mode ? state.activityId : null)),
        );
  if (input.activityId && !chosen) throw new DomainError('CATALOG_PROMOTION_CHANGED');
  const settings = input.settings;
  if (input.mode !== 'normal') {
    if (!settings || Date.parse(settings.endAt) <= ctx.clock.now().getTime())
      throw new DomainError('CATALOG_PROMOTION_INVALID');
    const seen = new Set<string>();
    const productKeys = new Set(product.skus.map((sku) => comboKey(sku.specValues)));
    for (const sku of settings.skus) {
      const key = comboKey(sku.specValues);
      if (seen.has(key) || !productKeys.has(key))
        throw new DomainError('CATALOG_PROMOTION_INVALID');
      seen.add(key);
    }
    if (product.skus.some((sku) => sku.isVisible && !seen.has(comboKey(sku.specValues))))
      throw new DomainError('CATALOG_PROMOTION_INVALID');
  }
  const reuse = chosen && openCandidate(chosen, ctx.clock.now());
  for (const candidate of state.candidates) {
    if (candidate.status === 'ended' || (reuse && candidate === chosen)) continue;
    requireWrite(ctx, candidate.kind);
    await portOf(candidate.kind).end(child, candidate.activityId);
  }
  if (input.mode === 'normal') {
    await repo.setPromotionLink(tx, {
      productId: Number(product.id),
      kind: 'normal',
      activityId: null,
      now: ctx.clock.now(),
    });
    return;
  }
  const activityId = await portOf(input.mode).save(child, {
    product,
    activityId: reuse ? chosen.activityId : null,
    settings: settings!,
  });
  await associateProductPromotion(ctx, tx, Number(product.id), input.mode, activityId);
}
export async function storefrontProductPromotion(
  ctx: Ctx,
  productId: number,
): Promise<{ promotion: StorefrontPromotion | null; promotionConflict: boolean }> {
  const state = await productPromotionState(ctx, productId);
  if (state.conflict) return { promotion: null, promotionConflict: true };
  const candidate = state.candidates.find(
    (item) => item.kind === state.mode && item.activityId === state.activityId,
  );
  const settings = candidate?.settings;
  if (
    !candidate ||
    !settings ||
    candidate.status !== 'active' ||
    Date.parse(settings.startAt ?? '') > ctx.clock.now().getTime() ||
    Date.parse(settings.endAt) <= ctx.clock.now().getTime()
  ) {
    return { promotion: null, promotionConflict: false };
  }
  return {
    promotion: await portOf(candidate.kind).storefront(ctx, candidate.activityId),
    promotionConflict: false,
  };
}
/**
 * The products a page of cards must not offer 加入购物车 for: exactly the ones
 * `assertProductPromotionPurchase(…, 'normal')` would refuse — two live
 * campaigns at once, or the product's current campaign is a started 预售.
 * Batched, so a list of 100 cards costs one query per campaign kind.
 */
export async function cartBlockedProductIds(
  ctx: Ctx,
  productIds: readonly number[],
  tx?: Tx,
): Promise<Set<number>> {
  return new Set((await purchaseBlocks(ctx, [...new Set(productIds)], tx)).keys());
}

export async function previewBlockedProducts(ctx: Ctx, ids: readonly number[], db: DbOrTx) {
  return new Set((await purchaseBlocks(ctx, [...new Set(ids)], db, false)).keys());
}

type PurchaseBlock = 'CATALOG_PROMOTION_CONFLICT' | 'CATALOG_PRESALE_REQUIRED';

/**
 * Cards, 再次购买 and multi-product checkout need eligibility, not the product
 * editor's full campaign settings and SKU lists. On writes lock *before*
 * reading the links and campaigns: an editor may be committing a change.
 */
async function purchaseBlocks(
  parent: Ctx,
  ids: readonly number[],
  db?: DbOrTx,
  lock = true,
): Promise<Map<number, PurchaseBlock>> {
  const blocked = new Map<number, PurchaseBlock>();
  if (ids.length === 0) return blocked;
  if (lock && db && 'rollback' in db) await repo.lockPromotionProducts(db, ids);
  if (ports.size === 0) return blocked;
  const ctx = db ? promotionTxContext(parent, db) : parent;

  const selections = new Map<number, { kind: Kind; activityId: string }>();
  // Use the caller's transaction handle directly; only card reads omit it.
  for (const link of await repo.findPromotionLinks(db ?? parent.db, ids)) {
    const selection = linkSelection(link);
    if (selection) selections.set(link.productId, selection);
  }
  const byProduct = new Map<number, (PromotionSummary & { kind: Kind })[]>();
  for (const [kind, port] of ports) {
    const includeIds = [...selections.values()]
      .filter((selection) => selection.kind === kind)
      .map((selection) => Number(selection.activityId));
    for (const row of await port.summaries(ctx, ids, includeIds)) {
      const list = byProduct.get(row.productId) ?? [];
      list.push({ ...row, kind });
      byProduct.set(row.productId, list);
    }
  }

  const now = ctx.clock.now().getTime();
  const open = (row: PromotionSummary) => row.status !== 'ended' && row.endAt.getTime() > now;
  for (const [productId, rows] of byProduct) {
    const live = rows.filter(open);
    if (live.length > 1) {
      blocked.set(productId, 'CATALOG_PROMOTION_CONFLICT');
      continue;
    }
    // `productPromotionState`'s `current`: the linked campaign while it exists,
    // otherwise the only live one.
    const selection = selections.get(productId);
    const current =
      (selection &&
        rows.find(
          (row) => row.kind === selection.kind && row.activityId === selection.activityId,
        )) ||
      (live.length === 1 ? live[0]! : undefined);
    if (
      current?.kind === 'presale' &&
      current.status === 'active' &&
      current.startAt.getTime() <= now &&
      open(current)
    ) {
      blocked.set(productId, 'CATALOG_PRESALE_REQUIRED');
    }
  }
  return blocked;
}

/** Order creation calls this under the product lock before locking campaign stock. */
export async function assertProductPromotionPurchase(
  ctx: Ctx,
  db: DbOrTx,
  productIds: readonly number[],
  kind: string,
): Promise<void> {
  const ids = [...new Set(productIds)].sort((a, b) => a - b);
  // A single product has nothing to batch. Retain the point reads (and
  // single-row lock on writes) for the common buy-now / one-line preview.
  if (ids.length === 1) {
    const productId = ids[0]!;
    if ('rollback' in db) await repo.lockPromotionProducts(db, ids);
    const state = await productPromotionState(promotionTxContext(ctx, db), productId);
    if (state.conflict) throw new DomainError('CATALOG_PROMOTION_CONFLICT');
    const candidate = state.candidates.find(
      (item) => item.kind === 'presale' && item.activityId === state.activityId,
    );
    if (
      kind === 'normal' &&
      state.mode === 'presale' &&
      candidate?.status === 'active' &&
      candidate.settings &&
      Date.parse(candidate.settings.startAt ?? '') <= ctx.clock.now().getTime() &&
      openCandidate(candidate, ctx.clock.now())
    ) {
      throw new DomainError('CATALOG_PRESALE_REQUIRED');
    }
    return;
  }

  const blocked = await purchaseBlocks(ctx, ids, db);
  // Preserve the first refusal in product-id order, not database result order.
  for (const id of ids) {
    const code = blocked.get(id);
    if (code && (kind === 'normal' || code === 'CATALOG_PROMOTION_CONFLICT')) {
      throw new DomainError(code);
    }
  }
}
