import type { ProductCard } from '../catalog/schemas';
import type { ProductSource, ProductSummary } from './sources';

/** A catalog product card as a block receives it. */
export function toProductSummary(card: ProductCard): ProductSummary {
  const summary: ProductSummary = {
    id: card.id,
    title: card.name,
    image: card.cardImageUrl ?? card.imageUrl,
    price: card.price,
  };
  if (card.originalPrice !== null && Number(card.originalPrice) > Number(card.price)) {
    summary.marketPrice = card.originalPrice;
  }
  const tag = card.labels[0]?.name;
  if (tag) summary.tag = [...tag].slice(0, 8).join('');
  if (card.stock <= 0) summary.soldOut = true;
  return summary;
}

const SORTS = {
  default: {},
  sales: { sortBy: 'sales', sortOrder: 'desc' },
  newest: { sortBy: 'createdAt', sortOrder: 'desc' },
  priceAsc: { sortBy: 'price', sortOrder: 'asc' },
  priceDesc: { sortBy: 'price', sortOrder: 'desc' },
} as const;

/** One wire query for both the canvas and renderer. Manual picks retain sold-out products. */
export function automaticProductQuery(source: Exclude<ProductSource, { mode: 'manual' }>) {
  return {
    page: 1,
    pageSize: source.limit,
    inStock: 'true' as const,
    ...(source.mode === 'category'
      ? { categoryId: source.categoryId }
      : { labelId: source.labelId }),
    ...SORTS[source.sort],
  };
}
