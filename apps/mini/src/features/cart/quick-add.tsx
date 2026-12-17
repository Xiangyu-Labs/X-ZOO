import { useState, useRef, type ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { routeQueryOptions, useApiClient, useRouteMutation } from '@shop/api-client/react';
import type { StorefrontRoute } from '@shop/api-client/routes';
import { readWholeCart } from './whole-cart';
import { SkuSheet } from '@/features/product/sku-sheet';
import { quantityBounds, specsOf, type SkuMatrix } from '@/features/product/sku-select';
import { requireLogin } from '@/session/session';
import { toast } from '@/ui/feedback';
import type { ProductCardData } from '@/ui/product-card';
import { fromPairs } from '@/lib/defined';
import { errorMessage } from '@/lib/error-message';

/** The product a list's 加购 button was tapped on. */
export type QuickAddProduct = Pick<ProductCardData, 'id' | 'name' | 'imageUrl' | 'price'>;

export interface QuickAdd {
  /** 加购 on a card: sign in if needed, then add at once (one SKU) or open the SkuSheet. */
  add: (product: QuickAddProduct) => Promise<void>;
  /** Render it once on the page. */
  sheet: ReactNode;
}

/**
 * 加购 from a product list (分类, 商品列表, 精品推荐, 购物车「为你推荐」). A product with one SKU
 * goes straight in; one with specs opens the SkuSheet on the list. Signing in comes first
 * (`requireLogin`): a shopper who must share a phone number lands on the login page, which
 * comes back to `redirect`.
 */
export function useQuickAdd(redirect: StorefrontRoute): QuickAdd {
  const api = useApiClient();
  const queryClient = useQueryClient();
  const addItem = useRouteMutation('cart.addItem', { invalidate: ['cart.list', 'cart.count'] });
  const version = useRef(0);
  const [picker, setPicker] = useState<{
    target: QuickAddProduct;
    matrix: SkuMatrix;
    version: number;
  } | null>(null);
  const close = () => {
    version.current += 1;
    setPicker(null);
  };

  function put(skuId: string, quantity: number, after?: () => void): Promise<void> {
    return addItem.mutateAsync({ body: { skuId, quantity } }).then(
      () => {
        toast.success('已加入购物车');
        after?.();
      },
      (error: unknown) => toast.text(errorMessage(error)),
    );
  }

  async function add(product: QuickAddProduct) {
    const request = ++version.current;
    setPicker(null);
    if (!(await requireLogin(redirect)) || request !== version.current) return;
    let loaded: SkuMatrix;
    try {
      loaded = await queryClient.fetchQuery(
        routeQueryOptions(
          api,
          'catalog.productSkus',
          { params: { id: product.id } },
          { staleTime: 0 },
        ),
      );
    } catch (error) {
      if (request !== version.current) return;
      toast.text(errorMessage(error, '商品信息加载失败'));
      return;
    }
    if (request !== version.current || loaded.productId !== product.id) return;
    if (loaded.canAddToCart === false) {
      toast.text('当前商品不支持加入购物车，请查看详情');
      return;
    }
    if ((loaded.minPurchaseQuantity ?? 1) > 1) {
      try {
        const current = await readWholeCart(api);
        if (request !== version.current) return;
        loaded = {
          ...loaded,
          cartQuantities: fromPairs(
            current.items
              .filter((row) => row.productId === product.id)
              .map((row) => [row.skuId, row.quantity] as const),
          ),
        };
      } catch (error) {
        if (request === version.current) toast.text(errorMessage(error, '购物车信息加载失败'));
        return;
      }
    }
    const only = loaded.skus.length === 1 ? loaded.skus[0] : undefined;
    if (only && specsOf(loaded).length === 0) {
      const { min, max } = quantityBounds(only, loaded);
      if (max < min) {
        toast.text(only.stock === 0 ? '商品已售罄' : '库存不足起购数量');
        return;
      }
      if (min === 1) return put(only.id, 1);
      // Never silently turn a one-tap add into a multi-unit purchase.
    }
    setPicker({ target: product, matrix: loaded, version: request });
  }

  const sheet = picker ? (
    <SkuSheet
      key={picker.version}
      visible
      onClose={close}
      product={{ ...picker.target, ...picker.matrix }}
      matrix={picker.matrix}
      actions={['cart']}
      busy={addItem.isPending ? 'cart' : null}
      onConfirm={(_action, sku, quantity) => {
        if (
          version.current !== picker.version ||
          !picker.matrix.skus.some((row) => row.id === sku.id)
        )
          return;
        return put(sku.id, quantity, () => {
          if (version.current === picker.version) close();
        });
      }}
    />
  ) : null;

  return { add, sheet };
}
