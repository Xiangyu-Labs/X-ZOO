import type { ApiClient, CallOptions } from '@shop/api-client';
import { routeQueryKey, routeQueryOptions, useApiClient } from '@shop/api-client/react';
import { useEffect } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { CART_QUERY, type CartList } from './cart-view';

/** The cart page's cache entry: the whole cart, however many pages it took. */
export const CART_KEY = routeQueryKey('cart.list', CART_QUERY);

// Single bounded snapshot: never splice together different revisions of a cart.
export async function readWholeCart(
  client: ApiClient,
  options: CallOptions = {},
): Promise<CartList> {
  return client.call('cart.list', CART_QUERY, options);
}

/** The cart page's read: the whole cart under {@link CART_KEY}. */
export function useWholeCart(enabled: boolean) {
  const client = useApiClient();
  const queryClient = useQueryClient();
  const result = useQuery({
    ...routeQueryOptions(client, 'cart.list', CART_QUERY, { enabled }),
    queryFn: ({ signal }) => readWholeCart(client, { signal }),
  });
  const snapshot = result.data;
  useEffect(() => {
    if (!enabled || !snapshot || snapshot.items.length !== snapshot.total) return;
    queryClient.setQueryData(routeQueryKey('cart.count'), {
      items: snapshot.total,
      quantity: snapshot.items.reduce((n, item) => n + item.quantity, 0),
      availableCount: snapshot.availableCount,
      unavailableCount: snapshot.unavailableCount,
    });
  }, [enabled, snapshot, queryClient]);
  return result;
}
