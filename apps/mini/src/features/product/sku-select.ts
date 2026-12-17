import type { ResponseOf } from '@shop/api-client';
import { formatSpec } from '@/lib/spec';

/**
 * Choosing a variant (SkuSheet, design.md §4.4), as plain functions over the product's specs
 * and SKUs: which values can still be picked, which SKU the picks name, how many may be bought.
 */

export type SkuMatrix = Pick<ResponseOf<'catalog.productSkus'>, 'specs' | 'skus'> &
  PurchaseRules & { productId?: string; canAddToCart?: boolean | undefined };
export type Sku = SkuMatrix['skus'][number];

/** Spec name → the picked value. */
export type SkuSelection = Readonly<Record<string, string>>;

export type ValueState = 'selected' | 'available' | 'sold-out';

/** The specs a shopper actually chooses between (a single-SKU product has none). */
export function specsOf(matrix: SkuMatrix): SkuMatrix['specs'] {
  return matrix.skus.length > 1 ? matrix.specs.filter((spec) => spec.values.length > 0) : [];
}

/**
 * The first picks: every spec with a single value, and for a single-SKU product that SKU; or
 * the picks of `skuId` (a cart row being changed) when it is in stock.
 */
export function initialSelection(matrix: SkuMatrix, skuId?: string): SkuSelection {
  const preferred = skuId ? matrix.skus.find((sku) => sku.id === skuId && sku.stock > 0) : null;
  if (preferred) return { ...preferred.specValues };
  const out: Record<string, string> = {};
  for (const spec of specsOf(matrix)) {
    const only = spec.values.length === 1 ? spec.values[0] : undefined;
    if (only) out[spec.name] = only.value;
  }
  return out;
}

/**
 * Index every button for this choice in one pass over the variants. A SKU
 * matching all picks witnesses all its values. If exactly one pick differs,
 * it can only witness a replacement for that spec. With two differences no
 * single tap can reach it.
 */
export function valueStates(
  matrix: SkuMatrix,
  selection: SkuSelection,
): (specName: string, value: string) => ValueState {
  const available = new Map<string, Set<string>>();
  const picks = Object.entries(selection);
  for (const sku of matrix.skus) {
    if (sku.stock <= 0) continue;
    let different: string | undefined;
    let mismatches = 0;
    for (const [name, value] of picks) {
      if (sku.specValues[name] !== value) {
        different = name;
        if (++mismatches > 1) break;
      }
    }
    if (mismatches > 1) continue;
    for (const { name } of matrix.specs) {
      if (different !== undefined && name !== different) continue;
      const value = sku.specValues[name];
      if (value === undefined) continue;
      const values = available.get(name);
      if (values) values.add(value);
      else available.set(name, new Set([value]));
    }
  }

  return (name, value) => {
    if (selection[name] === value) return 'selected';
    return available.get(name)?.has(value) ? 'available' : 'sold-out';
  };
}

/** Picks `value` for `specName`, or unpicks it when it was picked. */
export function toggleValue(
  selection: SkuSelection,
  specName: string,
  value: string,
): SkuSelection {
  if (selection[specName] === value) {
    const next = { ...selection };
    delete next[specName];
    return next;
  }
  return { ...selection, [specName]: value };
}

/** The specs still to pick, in order. */
export function missingSpecs(matrix: SkuMatrix, selection: SkuSelection): string[] {
  return specsOf(matrix)
    .map((spec) => spec.name)
    .filter((name) => selection[name] === undefined);
}

/** The SKU the picks name, once every spec is picked; a single-SKU product's only SKU. */
export function selectedSku(matrix: SkuMatrix, selection: SkuSelection): Sku | null {
  if (matrix.skus.length === 1 && Object.keys(selection).length === 0)
    return matrix.skus[0] ?? null;
  if (missingSpecs(matrix, selection).length > 0) return null;
  const picks = Object.entries(selection);
  return (
    matrix.skus.find((sku) => picks.every(([name, value]) => sku.specValues[name] === value)) ??
    null
  );
}

export interface PurchaseRules {
  kind?: string | undefined;
  /** Quick-add is incremental; ordinary checkout and line replacements are not. */
  cartQuantities?: Readonly<Record<string, number>> | undefined;
  minPurchaseQuantity?: number | undefined;
  purchaseLimitMode?: 'none' | 'per_order' | 'lifetime' | undefined;
  purchaseLimitQuantity?: number | null | undefined;
}

/** Fewest and most one order may take of `sku`: stock, and the product's 限购. */
export function quantityBounds(
  sku: (Pick<Sku, 'stock'> & { id?: string }) | null,
  rules: PurchaseRules,
): { min: number; max: number } {
  const min = Math.max(1, rules.minPurchaseQuantity ?? 1);
  let max = sku ? sku.stock : Number.MAX_SAFE_INTEGER;
  if (
    rules.purchaseLimitMode &&
    rules.purchaseLimitMode !== 'none' &&
    rules.purchaseLimitQuantity
  ) {
    max = Math.min(max, rules.purchaseLimitQuantity);
  }
  const held = sku?.id ? (rules.cartQuantities?.[sku.id] ?? 0) : 0;
  return {
    min: Math.max(1, min - held),
    max: Math.max(0, Math.min(max, rules.kind === 'virtual_card' ? 1 : 9999) - held),
  };
}

/** What the sheet's header says next to the price: the picks, or what is still missing. */
export function selectionText(matrix: SkuMatrix, selection: SkuSelection): string {
  const missing = missingSpecs(matrix, selection);
  if (missing.length > 0) return `请选择 ${missing.join(' ')}`;
  const sku = selectedSku(matrix, selection);
  return sku && sku.specText ? `已选 ${formatSpec(sku.specText)}` : '';
}
