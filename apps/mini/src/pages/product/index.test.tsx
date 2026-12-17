import { QueryClient } from '@tanstack/react-query';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import { useAppConfigStore } from '@/app-config';
import { useCheckoutDraft } from '@/features/checkout/draft';
import { startSession, useSession } from '@/session/session';
import { appConfigFixture } from '@/test/app-config-fixture';
import { cardFixture, pageOf, productDetailFixture, reviewFixture } from '@/test/catalog-fixture';
import { holdRequests, serveApi, type FakeReply } from '@/test/fake-api';
import { renderPage } from '@/test/render';
import { routeQueryKey } from '@shop/api-client/react';
import { taroFake } from '@/test/taro-fake/taro';
import { useOverlayStore } from '@/ui/overlay-store';
import ProductPage from './index';

const empty = { items: [], total: 0, page: 1, pageSize: 100 };
const coupon = (templateId: string, scope: string, name: string) => ({
  templateId,
  name,
  discountAmount: '5.00',
  minSpend: '50.00',
  scope,
  validityMode: 'fixed_window',
  validFrom: '2026-09-01T00:00:00+08:00',
  validTo: '2026-12-31T23:59:59+08:00',
  validDays: null,
  claimTo: null,
  isUnlimitedSupply: true,
  remainingCount: null,
  perUserLimit: 1,
  claimedCount: null,
  canClaim: null,
});

type Routes = Record<string, (body: unknown) => FakeReply>;

function serve(overrides: Routes = {}) {
  return serveApi({
    'GET /api/v1/catalog/products/12': () => ({ body: productDetailFixture() }),
    'GET /api/v1/catalog/products/12/reviews': () => ({
      body: { items: [reviewFixture()], total: 2, page: 1, pageSize: 2 },
    }),
    'GET /api/v1/catalog/products': () => ({
      body: pageOf([cardFixture(), cardFixture({ id: '31', name: '温感按摩油' })]),
    }),
    // A 拼团 (activities 7 and 9 below) is read for its rules and the teams still open.
    'GET /api/v1/groupbuy/activities/7': () => ({ body: groupbuyDetail() }),
    'GET /api/v1/groupbuy/activities/7/groups': () => ({ body: { ...empty, pageSize: 5 } }),
    'GET /api/v1/groupbuy/activities/9/groups': () => ({ body: { ...empty, pageSize: 5 } }),
    'GET /api/v1/coupons': () => ({
      body: {
        ...empty,
        items: [coupon('1', 'all_products', '全场满减券'), coupon('2', 'products', '指定商品券')],
        total: 2,
      },
    }),
    'POST /api/v1/visits': () => ({ status: 204, body: null }),
    'GET /api/v1/cart/count': () => ({
      body: { items: 2, quantity: 2, availableCount: 2, unavailableCount: 0 },
    }),
    ...overrides,
  });
}

const promotionSku = {
  skuId: '101',
  specText: '默认规格',
  specValues: {},
  imageUrl: null,
  price: '49.00',
  originalPrice: '59.00',
  stock: 10,
};
/** The campaign 商品详情 is sold under, as `catalog.productDetail` answers it. */
const groupbuyPromotion = (patch: Record<string, unknown> = {}) => ({
  kind: 'groupbuy' as const,
  activityId: '7',
  price: '49.00',
  originalPrice: '59.00',
  endAt: '2099-12-01T00:00:00+08:00',
  canBuy: true,
  seatsRequired: 2,
  shipAfterDays: null,
  perOrderQuantity: 5,
  skus: [promotionSku],
  ...patch,
});
const presalePromotion = (patch: Record<string, unknown> = {}) => ({
  ...groupbuyPromotion(),
  kind: 'presale' as const,
  seatsRequired: null,
  shipAfterDays: 10,
  ...patch,
});
/** 限时秒杀: no seats, no shipping promise, no quota of its own; 59.00 is the SKU's own price. */
const flashSalePromotion = (patch: Record<string, unknown> = {}) => ({
  ...groupbuyPromotion(),
  kind: 'flashsale' as const,
  activityId: '11',
  seatsRequired: null,
  shipAfterDays: null,
  perOrderQuantity: 999,
  ...patch,
});
/** The product, sold under this campaign. */
const onPromotion = (
  promotion: ReturnType<
    typeof groupbuyPromotion | typeof presalePromotion | typeof flashSalePromotion
  >,
) => ({
  'GET /api/v1/catalog/products/12': () => ({ body: productDetailFixture({ promotion }) }),
});

const promotionCard = {
  activityId: '7',
  productId: '12',
  title: '优惠活动',
  intro: null,
  imageUrl: null,
  price: '49.00',
  originalPrice: '59.00',
  stock: 10,
  sales: 0,
  startAt: '2020-01-01T00:00:00+08:00',
  endAt: '2099-12-01T00:00:00+08:00',
  canBuy: true,
};

const groupbuyCard = { ...promotionCard, seatsRequired: 2, formingGroups: 1 };
const groupbuyDetail = (patch: Record<string, unknown> = {}) => ({
  ...groupbuyCard,
  sliderImages: [],
  groupTtlSeconds: 86400,
  perOrderQuantity: 5,
  description: null,
  descriptionBlocks: [],
  skus: [promotionSku],
  myOpenGroupId: null,
  myOpenGroupRole: null,
  ...patch,
});
const openTeam = (groupId: string) => ({
  groupId,
  leaderNickname: '小*',
  leaderAvatarUrl: 'leader.png',
  seatsTotal: 2,
  seatsTaken: 1,
  seatsLeft: 1,
  expiresAt: '2099-01-01T00:00:00Z',
});

async function signIn() {
  taroFake.storage.set('shop.session.token', 't1');
  await startSession();
}

describe('商品详情', () => {
  beforeEach(() => {
    taroFake.routerParams = { id: '12' };
    useSession.setState({ session: { status: 'idle' } });
    useAppConfigStore.setState({ config: appConfigFixture, source: 'network' });
    useCheckoutDraft.setState({ draft: null });
  });

  it('#122 — shows 回到顶部 at the details, keeps it below and jumps directly to the top', async () => {
    serve();
    await renderPage(<ProductPage />);
    await screen.findByText('礼盒图文详情');
    const enter = (top: number, ratio: number) =>
      act(() => {
        taroFake.intersect('#product-description', top, ratio);
      });
    expect(screen.queryByText('回到顶部')).toBeNull();
    enter(605, 0.2);
    const button = screen.getByText('回到顶部');
    act(() => {
      taroFake.missingGeometry('#product-description');
    });
    expect(screen.getByText('回到顶部')).toBe(button);
    enter(-1500, 0);
    expect(screen.getByText('回到顶部')).toBe(button);
    fireEvent.click(button);
    expect(taroFake.calls).toContainEqual({
      api: 'pageScrollTo',
      args: { scrollTop: 0, duration: 0 },
    });
    expect(screen.queryByText('回到顶部')).toBeNull();
    enter(120, 0.4);
    enter(980, 0);
    expect(screen.queryByText('回到顶部')).toBeNull();
  });

  it('shows the product to a guest: price, reviews, description, services and recommendations', async () => {
    serve();
    await renderPage(<ProductPage />);

    expect(await screen.findByText('柔雾丝绒礼盒', { selector: '#product-name' })).toBeTruthy();
    // 为你推荐 may already be there too (asked for beside the product), with its own 已售.
    const summary = document.querySelector('.product__summary') as HTMLElement;
    expect(within(summary).getByText('已售 128')).toBeTruthy();
    expect(screen.getByText('评价 (2)')).toBeTruthy();
    expect(await screen.findByText('包装很严实，质感不错。')).toBeTruthy();
    expect(screen.getByText('礼盒图文详情')).toBeTruthy();
    expect(screen.getByText('隐私发货')).toBeTruthy();
    expect(await screen.findByText('温感按摩油')).toBeTruthy();
    // The product itself is not recommended to itself.
    expect(
      within(document.getElementById('product-recommended') as HTMLElement).queryByText(
        '柔雾丝绒礼盒',
      ),
    ).toBeNull();

    expect(screen.queryByText(/好评率/)).toBeNull();
    fireEvent.click(screen.getByRole('link', { name: '查看全部评价' }));
    expect(taroFake.calls).toContainEqual({
      api: 'navigateTo',
      args: { url: '/packages/goods/reviews/index?productId=12' },
    });
  });

  it('shows the main video first, as its cover, and plays it on a tap until a sheet opens', async () => {
    serve({
      'GET /api/v1/catalog/products/12': () => ({
        body: productDetailFixture({ videoUrl: '/uploads/clip.mp4', videoPosterUrl: null }),
      }),
    });
    await renderPage(<ProductPage />);

    const play = await screen.findByRole('button', { name: '播放商品视频' });
    // No cover picked: the 商品缩略图 stands in, and the video is one of three slides.
    expect(screen.getByText('1/3')).toBeTruthy();
    expect(screen.queryByTestId('native-video')).toBeNull();

    fireEvent.click(play);
    const player = await screen.findByTestId('native-video');
    expect(player.getAttribute('data-src')).toMatch(/\/uploads\/clip\.mp4$/);

    // A native video draws above sheets: it goes while one is open.
    act(() => useOverlayStore.setState({ open: 1 }));
    expect(screen.queryByTestId('native-video')).toBeNull();
    act(() => useOverlayStore.setState({ open: 0 }));
    expect(screen.queryByTestId('native-video')).toBeNull();
  });

  it('draws 商品详情 block by block: rich text, then a video played on a tap', async () => {
    serve({
      'GET /api/v1/catalog/products/12': () => ({
        body: productDetailFixture({
          descriptionHtml: '<p>先看面料</p>',
          descriptionBlocks: [
            { id: 'a', type: 'richText', html: '<p>先看面料</p>' },
            { id: 'b', type: 'video', src: '/uploads/fit.mp4', posterUrl: '/uploads/fit.jpg' },
            { id: 'c', type: 'richText', html: '' },
          ],
        }),
      }),
    });
    await renderPage(<ProductPage />);

    const card = (await screen.findByText('先看面料')).closest(
      '.product__description',
    ) as HTMLElement;
    expect(card.querySelectorAll('.description-blocks__item')).toHaveLength(2);
    // Edge to edge (#114): the card itself adds no side padding.
    expect(card.className).not.toContain('shop-card--padded');

    fireEvent.click(within(card).getByRole('button', { name: '播放详情视频' }));
    const player = await within(card).findByTestId('native-video');
    expect(player.getAttribute('data-src')).toMatch(/\/uploads\/fit\.mp4$/);
  });

  it('sells under the campaign the product came with, without asking for activity lists, and shows its coupons', async () => {
    const seen = serve({
      ...onPromotion(groupbuyPromotion()),
    });
    await renderPage(<ProductPage />);

    // The 拼团 is bought on this page: no bar under the title sends the shopper to the old one.
    expect(await screen.findByText('2人拼团价')).toBeTruthy();
    expect(screen.queryByRole('link', { name: /拼团 ¥49.00/ })).toBeNull();
    expect(screen.queryByText('去拼团')).toBeNull();
    expect(seen.some((r) => /^GET \/api\/v1\/(groupbuy|presale)\/activities$/.test(r.key))).toBe(
      false,
    );

    // The server narrows the coupons to those the product counts towards (COUPON-009).
    fireEvent.click(await screen.findByRole('link', { name: '领取优惠券' }));
    expect(screen.getByText('全场满减券')).toBeTruthy();
    expect(screen.getByText('指定商品券')).toBeTruthy();
    expect(seen.find((r) => r.key === 'GET /api/v1/coupons')?.query).toMatchObject({
      productId: '12',
    });
  });

  it('asks for the coupons, reviews and recommendations while the product is on its way', async () => {
    const seen = serve({
      ...onPromotion(groupbuyPromotion()),
    });
    const held = holdRequests('/api/v1/catalog/products/12');
    // The app's 30 s staleTime: what the prefetch brought is not asked for again on mount.
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity, staleTime: 30_000 } },
    });
    await renderPage(<ProductPage />, client);

    const secondary = [
      'GET /api/v1/coupons',
      'GET /api/v1/catalog/products/12/reviews',
      'GET /api/v1/catalog/products',
    ];
    await waitFor(() => expect(seen.map((r) => r.key)).toEqual(expect.arrayContaining(secondary)));
    expect(screen.getByText('', { selector: '#product-loading' })).toBeTruthy();

    held.release();
    expect(await screen.findByText('2人拼团价')).toBeTruthy();
    expect(await screen.findByText('包装很严实，质感不错。')).toBeTruthy();
    expect(await screen.findByText('温感按摩油')).toBeTruthy();
    expect(screen.getByRole('link', { name: '领取优惠券' })).toBeTruthy();
    // Each asked for once: the sections read what the prefetch brought.
    for (const key of secondary) expect(seen.filter((r) => r.key === key)).toHaveLength(1);
  });

  it('keeps the page up when the secondary reads fail', async () => {
    const down = () => ({ status: 500, body: { code: 'INTERNAL', message: '服务器开小差了' } });
    serve({
      'GET /api/v1/coupons': down,
      'GET /api/v1/catalog/products/12/reviews': down,
      'GET /api/v1/catalog/products': down,
    });
    await renderPage(<ProductPage />);

    expect(await screen.findByText('柔雾丝绒礼盒', { selector: '#product-name' })).toBeTruthy();
    expect(screen.getByText('评价 (2)')).toBeTruthy();
    expect(screen.getByRole('button', { name: '立即购买' })).toBeTruthy();
    expect(screen.queryByRole('link', { name: /拼团/ })).toBeNull();
    expect(screen.queryByRole('link', { name: '领取优惠券' })).toBeNull();
    expect(document.getElementById('product-recommended')).toBeNull();
  });

  it('SYS-015 — hides 评价, 为你推荐 and 服务 when the shop switched them off', async () => {
    useAppConfigStore.setState({
      config: {
        ...appConfigFixture,
        display: {
          ...appConfigFixture.display,
          productReviews: false,
          productRecommendations: false,
          productServiceTags: false,
        },
      },
    });
    const seen = serve();
    await renderPage(<ProductPage />);
    await screen.findByText('柔雾丝绒礼盒', { selector: '#product-name' });
    await screen.findByRole('link', { name: '领取优惠券' });

    expect(screen.queryByText('评价 (2)')).toBeNull();
    expect(screen.queryByText('隐私发货')).toBeNull();
    expect(document.getElementById('product-recommended')).toBeNull();
    expect(seen.some((r) => r.key === 'GET /api/v1/catalog/products/12/reviews')).toBe(false);
    expect(seen.some((r) => r.key === 'GET /api/v1/catalog/products')).toBe(false);
    // The rest of the page stays.
    expect(screen.getByText('礼盒图文详情')).toBeTruthy();
  });

  it('asks a guest to log in at 加入购物车, coming back to the product', async () => {
    taroFake.loginCode = 'code-1';
    serve({
      'POST /api/v1/auth/sessions/wechat-mini': () => ({
        status: 201,
        body: {
          status: 'phone-required',
          session: null,
          registered: false,
          bindToken: 'bind-1',
          bindTokenExpiresInSec: 600,
        },
      }),
    });
    await renderPage(<ProductPage />);

    fireEvent.click(await screen.findByRole('button', { name: '加入购物车' }));

    const redirect = JSON.stringify({ route: 'product', params: { id: '12' } });
    await waitFor(() =>
      expect(taroFake.calls).toContainEqual({
        api: 'navigateTo',
        args: { url: `/pages/login/index?redirect=${encodeURIComponent(redirect)}` },
      }),
    );
    expect(document.getElementById('sku-sheet')).toBeNull();
  });

  it('dismisses an open spec selection when a refreshed matrix has different identities', async () => {
    let revision = 0;
    serve({
      'GET /api/v1/catalog/products/12': () => ({
        body: productDetailFixture({
          skus: productDetailFixture().skus.map((sku) => ({
            ...sku,
            id: revision ? '9' + sku.id : sku.id,
          })),
        }),
      }),
    });
    await signIn();
    await renderPage(<ProductPage />);
    fireEvent.click(await screen.findByRole('button', { name: '加入购物车' }));
    fireEvent.click(await screen.findByRole('radio', { name: '黑' }));
    act(() => taroFake.hidePage());
    revision++;
    act(() => taroFake.showPage());
    await waitFor(() => expect(document.getElementById('sku-sheet')).toBeNull());
  });

  it('adds the chosen SKU to the cart', async () => {
    const seen = serve({
      'POST /api/v1/cart/items': () => ({
        status: 201,
        body: {
          item: null,
          cart: { items: 1, quantity: 1, availableCount: 1, unavailableCount: 0 },
        },
      }),
    });
    await signIn();
    await renderPage(<ProductPage />);

    fireEvent.click(await screen.findByRole('button', { name: '加入购物车' }));
    const sheet = await waitFor(() => {
      const found = document.getElementById('sku-sheet');
      expect(found).not.toBeNull();
      return found as HTMLElement;
    });
    expect(within(sheet).getByRole('radio', { name: 'L' })).toBeTruthy();
    fireEvent.click(within(sheet).getByRole('radio', { name: '黑' }));
    fireEvent.click(within(sheet).getByRole('radio', { name: 'M' }));
    fireEvent.click(screen.getAllByRole('button', { name: '加入购物车' }).at(-1) as HTMLElement);

    await waitFor(() =>
      expect(seen.filter((r) => r.key === 'POST /api/v1/cart/items').map((r) => r.body)).toEqual([
        { skuId: '103', quantity: 1 },
      ]),
    );
  });

  it('AGENTS 17 — a double tap on the sheet’s 加入购物车 adds once', async () => {
    const seen = serve({
      'POST /api/v1/cart/items': () => ({
        status: 201,
        body: {
          item: null,
          cart: { items: 1, quantity: 1, availableCount: 1, unavailableCount: 0 },
        },
      }),
    });
    await signIn();
    await renderPage(<ProductPage />);

    fireEvent.click(await screen.findByRole('button', { name: '加入购物车' }));
    const sheet = await waitFor(() => {
      const found = document.getElementById('sku-sheet');
      expect(found).not.toBeNull();
      return found as HTMLElement;
    });
    fireEvent.click(within(sheet).getByRole('radio', { name: '黑' }));
    fireEvent.click(within(sheet).getByRole('radio', { name: 'M' }));
    const held = holdRequests('/api/v1/cart/items');
    const add = screen.getAllByRole('button', { name: '加入购物车' }).at(-1) as HTMLElement;
    // Both taps before React re-renders, as on a phone: only the button's own lock stops the second.
    act(() => {
      add.click();
      add.click();
    });

    await waitFor(() => {
      held.release();
      expect(taroFake.calls).toContainEqual({
        api: 'showToast',
        args: expect.objectContaining({ title: '已加入购物车' }),
      });
    });
    expect(seen.filter((r) => r.key === 'POST /api/v1/cart/items')).toHaveLength(1);
  });

  it('buys now: the draft carries the SKU and quantity, then checkout opens', async () => {
    serve();
    await signIn();
    await renderPage(<ProductPage />);

    fireEvent.click(await screen.findByRole('button', { name: '立即购买' }));
    const sheet = await waitFor(() => {
      const found = document.getElementById('sku-sheet');
      expect(found).not.toBeNull();
      return found as HTMLElement;
    });
    fireEvent.click(within(sheet).getByRole('radio', { name: '白' }));
    fireEvent.click(within(sheet).getByRole('radio', { name: 'M' }));
    // A plain product's sheet keeps the shop's colours: no 活动 pink (#102).
    expect(sheet.closest('.shop-sheet')?.className).not.toContain('sku-sheet--');
    fireEvent.click(screen.getAllByRole('button', { name: '立即购买' }).at(-1) as HTMLElement);

    expect(useCheckoutDraft.getState().draft).toMatchObject({
      source: 'buy-now',
      item: { skuId: '101', quantity: 1 },
      kind: 'normal',
      names: { '101': expect.any(String) },
    });
    await waitFor(() =>
      expect(taroFake.calls).toContainEqual({
        api: 'navigateTo',
        args: { url: '/packages/order/checkout/index' },
      }),
    );
  });

  it('favourites and un-favourites', async () => {
    const seen = serve({
      'POST /api/v1/me/favorites': () => ({ status: 201, body: { favorited: true } }),
      'DELETE /api/v1/me/favorites/12': () => ({ status: 204, body: null }),
    });
    await signIn();
    const { client } = await renderPage(<ProductPage />);
    // 我的收藏, under this page when the product was opened from it.
    const favorites = routeQueryKey('catalog.favoriteList', { query: { pageSize: 20 } });
    client.setQueryData(favorites, { items: [], page: 1, pageSize: 20, total: 0 });
    // Another 商品详情 under this one, which says 收藏 or 已收藏 too.
    const other = routeQueryKey('catalog.productDetail', { params: { id: '99' } });
    client.setQueryData(other, productDetailFixture({ id: '99' }));

    const heart = await screen.findByRole('button', { name: '收藏' });
    fireEvent.click(heart);
    // A second tap while the first is on its way is not a remove racing the add.
    fireEvent.click(heart);
    await waitFor(() =>
      expect(taroFake.calls).toContainEqual({
        api: 'showToast',
        args: expect.objectContaining({ title: '已收藏' }),
      }),
    );
    const favoriteCalls = () =>
      seen.map((r) => r.key).filter((key) => key.includes('/me/favorites'));
    expect(favoriteCalls()).toEqual(['POST /api/v1/me/favorites']);
    expect(client.getQueryState(other)?.isInvalidated).toBe(false);

    fireEvent.click(screen.getByRole('button', { name: '已收藏' }));
    await waitFor(() =>
      expect(favoriteCalls()).toEqual([
        'POST /api/v1/me/favorites',
        'DELETE /api/v1/me/favorites/12',
      ]),
    );
    await waitFor(() => expect(client.getQueryState(favorites)?.isInvalidated).toBe(true));
    expect(await screen.findByRole('button', { name: '收藏' })).toBeTruthy();
  });

  it('AGENTS 16 — says 已收藏 once signed in, for a product read before the session', async () => {
    // The server knows whether it is kept only for a signed-in shopper.
    serve({
      'GET /api/v1/catalog/products/12': () => ({
        body: productDetailFixture({
          favorited: useSession.getState().session.status === 'signed-in' ? true : null,
        }),
      }),
    });
    await renderPage(<ProductPage />);
    expect(await screen.findByRole('button', { name: '收藏' })).toBeTruthy();

    // The silent login lands while the shared product is open.
    await act(() => signIn());
    expect(await screen.findByRole('button', { name: '已收藏' })).toBeTruthy();
  });

  it('shows a sold-out product with one disabled button', async () => {
    serve({
      'GET /api/v1/catalog/products/12': () => ({
        body: productDetailFixture({
          stock: 0,
          skus: productDetailFixture().skus.map((sku) => ({ ...sku, stock: 0 })),
        }),
      }),
    });
    await renderPage(<ProductPage />);

    const button = await screen.findByRole('button', { name: '已售罄' });
    expect(
      (button as HTMLButtonElement).disabled || button.getAttribute('aria-disabled'),
    ).toBeTruthy();
    expect(screen.queryByRole('button', { name: '加入购物车' })).toBeNull();
  });

  it('says an off-shelf product is gone', async () => {
    serve({
      'GET /api/v1/catalog/products/12': () => ({
        status: 404,
        body: { code: 'CATALOG_PRODUCT_NOT_FOUND', message: '商品不存在' },
      }),
    });
    await renderPage(<ProductPage />);
    expect(await screen.findByText('商品已下架')).toBeTruthy();
  });

  it('says a product is gone even though its secondary reads went out first', async () => {
    const seen = serve({
      'GET /api/v1/catalog/products/12': () => ({
        status: 404,
        body: { code: 'CATALOG_PRODUCT_NOT_FOUND', message: '商品不存在' },
      }),
      'GET /api/v1/catalog/products/12/reviews': () => ({
        status: 404,
        body: { code: 'CATALOG_PRODUCT_NOT_FOUND', message: '商品不存在' },
      }),
    });
    const held = holdRequests('/api/v1/catalog/products/12');
    await renderPage(<ProductPage />);
    await waitFor(() => expect(seen.some((r) => r.key === 'GET /api/v1/coupons')).toBe(true));

    held.release();
    expect(await screen.findByText('商品已下架')).toBeTruthy();
    expect(screen.queryByRole('link', { name: /拼团/ })).toBeNull();
  });

  it('records the visit and shares the product', async () => {
    const seen = serve();
    await renderPage(<ProductPage />);
    await screen.findByText('柔雾丝绒礼盒', { selector: '#product-name' });
    taroFake.showPage();

    await waitFor(() =>
      expect(seen.find((r) => r.key === 'POST /api/v1/visits')?.body).toEqual({
        path: '/pages/product/index',
      }),
    );
    const visits = () =>
      seen
        .filter((r) => r.key === 'GET /api/v1/catalog/products/12')
        .map((r) => r.headers['x-shop-visit']);
    await waitFor(() => expect(visits().length).toBeGreaterThan(1));
    expect(visits()[0]).toMatch(/^mini-/);
    expect(new Set(visits()).size).toBe(1);
    const share = taroFake.shareHandlers.message?.();
    expect(share).toMatchObject({ title: '柔雾丝绒礼盒', path: '/pages/product/index?id=12' });
  });

  it('draws the product poster from 分享 → 生成海报', async () => {
    const seen = serve({
      'GET /api/v1/share/mini-codes': () => ({ body: { url: '/uploads/wechat-mini-code/a.png' } }),
    });
    await signIn();
    await renderPage(<ProductPage />);
    await screen.findByText('柔雾丝绒礼盒', { selector: '#product-name' });
    fireEvent.click(screen.getByRole('button', { name: '分享' }));
    fireEvent.click(await screen.findByRole('button', { name: '生成分享海报' }));
    expect((await screen.findByAltText('分享海报')).getAttribute('src')).toBe(
      'wxfile://tmp/poster.jpg',
    );
    expect(seen.find((r) => r.key === 'GET /api/v1/share/mini-codes')?.query).toEqual({
      route: 'product',
      id: '12',
    });
  });

  it('SYS-015 — offers no poster when the shop switched product posters off, still shares to a friend', async () => {
    useAppConfigStore.setState({
      config: {
        ...appConfigFixture,
        display: { ...appConfigFixture.display, productPoster: false },
      },
    });
    const seen = serve();
    await signIn();
    await renderPage(<ProductPage />);
    await screen.findByText('柔雾丝绒礼盒', { selector: '#product-name' });
    fireEvent.click(screen.getByRole('button', { name: '分享' }));

    expect(await screen.findByRole('button', { name: '发送给微信好友' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: '生成分享海报' })).toBeNull();
    expect(screen.queryByText('生成海报')).toBeNull();
    expect(seen.some((r) => r.key === 'GET /api/v1/share/mini-codes')).toBe(false);
  });

  it('asks a guest to log in before drawing a poster', async () => {
    useSession.setState({ session: { status: 'phone-required', bindToken: 'b' } });
    const seen = serve();
    await renderPage(<ProductPage />);
    await screen.findByText('柔雾丝绒礼盒', { selector: '#product-name' });
    fireEvent.click(screen.getByRole('button', { name: '分享' }));
    fireEvent.click(await screen.findByRole('button', { name: '生成分享海报' }));
    await waitFor(() =>
      expect(
        taroFake.calls.some(
          (call) =>
            call.api === 'navigateTo' &&
            (call.args as { url: string }).url.startsWith('/pages/login/index?redirect='),
        ),
      ).toBe(true),
    );
    expect(seen.some((r) => r.key === 'GET /api/v1/share/mini-codes')).toBe(false);
  });
  it('starts a group purchase directly from the product detail', async () => {
    const card = { ...promotionCard, seatsRequired: 2, formingGroups: 0 };
    serve({
      ...onPromotion(groupbuyPromotion()),
      'GET /api/v1/groupbuy/activities/7': () => ({
        body: {
          ...card,
          sliderImages: [],
          groupTtlSeconds: 86400,
          perOrderQuantity: 5,
          description: null,
          descriptionBlocks: [],
          skus: [promotionSku],
          myOpenGroupId: null,
          myOpenGroupRole: null,
        },
      }),
    });
    await signIn();
    await renderPage(<ProductPage />);
    expect(await screen.findByText('2人拼团价')).toBeTruthy();
    // The box is the price: no 2 人团 note under it, the sales inside it, no plain price row.
    const box = document.querySelector('.product__promotion') as HTMLElement;
    expect(within(box).queryByText('2 人团')).toBeNull();
    // 划线价 on its own line under the price (#95): the price side, not the countdown's.
    expect(
      within(box.querySelector('.product__promotion-original') as HTMLElement).getByText('59'),
    ).toBeTruthy();
    expect(box.querySelector('.product__promotion-side .product__promotion-original')).toBeNull();
    // 已售 under the countdown (#95), not under the price.
    const side = box.querySelector('.product__promotion-side') as HTMLElement;
    expect(within(side).getByText('已售 128')).toBeTruthy();
    expect(within(side).getByText('距结束剩')).toBeTruthy();
    expect(document.querySelector('.product__price-row')).toBeNull();
    const single = screen.getByRole('button', { name: /单独购买 ¥59.00/ });
    expect(single.className).toContain('product__buy--groupbuy-single');
    expect(screen.getByRole('button', { name: '立即开团 ¥49.00' }).className).toContain(
      'product__buy--groupbuy',
    );
    fireEvent.click(await screen.findByRole('button', { name: '立即开团 ¥49.00' }));
    // The sheet's price and button in the 活动 pink (#102).
    const confirm = await screen.findByRole('button', { name: '立即开团' });
    const sheet = confirm.closest('.activity-sku') as HTMLElement;
    expect(sheet.className).toContain('activity-sku--groupbuy');
    expect(sheet.className).not.toContain('activity-sku--presale');
    expect(confirm.className).toContain('activity-sku__confirm');
    expect(sheet.querySelector('.shop-price.activity-sku__price')).not.toBeNull();
    fireEvent.click(confirm);
    await waitFor(() =>
      expect(useCheckoutDraft.getState().draft).toMatchObject({
        kind: 'groupbuy',
        kindMeta: { activityId: '7' },
        source: 'buy-now',
        item: { skuId: '101', quantity: 1 },
      }),
    );
  });

  it('shows a guest the teams still open, without names or faces', async () => {
    serve({
      ...onPromotion(groupbuyPromotion()),
      'GET /api/v1/groupbuy/activities/7/groups': () => ({
        body: { items: [openTeam('501')], total: 1, page: 1, pageSize: 5 },
      }),
    });
    await renderPage(<ProductPage />);
    expect(await screen.findByText('还差 1 人成团')).toBeTruthy();
    expect(screen.getByText('可直接参与，人满即成团')).toBeTruthy();
    expect(screen.queryByText(/小\*/)).toBeNull();
    expect(document.querySelectorAll('img[src="leader.png"]').length).toBe(0);
    // No 拼团规则 card (#96).
    expect(screen.queryByText('拼团规则')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '去参团，还差 1 人' }));
    await waitFor(() =>
      expect(taroFake.calls).toContainEqual({
        api: 'navigateTo',
        args: { url: '/packages/promo/groupbuy-team/index?id=501' },
      }),
    );
  });

  it('sends a shopper whose team on this 拼团 is still open to it, not to a second one', async () => {
    serve({
      ...onPromotion(groupbuyPromotion()),
      'GET /api/v1/groupbuy/activities/7': () => ({
        body: groupbuyDetail({ myOpenGroupId: '777', myOpenGroupRole: 'member' }),
      }),
      'GET /api/v1/groupbuy/activities/7/groups': () => ({
        body: { items: [openTeam('777'), openTeam('501')], total: 2, page: 1, pageSize: 5 },
      }),
    });
    await signIn();
    await renderPage(<ProductPage />);
    expect(await screen.findByText('你参加的团正在拼')).toBeTruthy();
    expect(screen.queryByText('你发起的团正在拼')).toBeNull();
    // One live team per shopper per activity: no other team is offered to join.
    await waitFor(() => expect(screen.queryByText('正在拼的团')).toBeNull());
    expect(screen.queryByText('还差 1 人成团')).toBeNull();
    expect(screen.queryByRole('button', { name: /立即开团/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '查看我的团' }));
    await waitFor(() =>
      expect(taroFake.calls).toContainEqual({
        api: 'navigateTo',
        args: { url: '/packages/promo/groupbuy-team/index?id=777' },
      }),
    );
  });

  it('opens 已选 for 单独购买 to a shopper already in a team, not a second 开团', async () => {
    serve({
      ...onPromotion(groupbuyPromotion()),
      'GET /api/v1/groupbuy/activities/7': () => ({
        body: groupbuyDetail({ myOpenGroupId: '777', myOpenGroupRole: 'leader' }),
      }),
    });
    await signIn();
    await renderPage(<ProductPage />);
    expect(await screen.findByRole('button', { name: '查看我的团' })).toBeTruthy();
    fireEvent.click(screen.getByRole('link', { name: /选择规格/ }));
    // The product's own SKU sheet, bought at the 单独购买 price: no 立即开团 in it.
    const buy = await screen.findByRole('button', { name: '立即购买' });
    expect(screen.queryByRole('button', { name: '立即开团' })).toBeNull();
    // Its price and 立即购买 in the 活动 pink, as on the action bar (#102).
    const sheet = buy.closest('.shop-sheet') as HTMLElement;
    expect(sheet.className).toContain('sku-sheet--groupbuy');
    expect(sheet.querySelector('.shop-price.sku-sheet__price')).not.toBeNull();
    expect(buy.className).toContain('sku-sheet__button--buy');
    // 加入购物车 to its right (#103).
    const cart = within(sheet).getByRole('button', { name: '加入购物车' });
    expect(buy.compareDocumentPosition(cart) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('puts 单独购买 in the cart from its sheet, 加入购物车 beside 立即购买 (#103)', async () => {
    const seen = serve({
      ...onPromotion(groupbuyPromotion()),
      'POST /api/v1/cart/items': () => ({
        status: 201,
        body: {
          item: null,
          cart: { items: 1, quantity: 1, availableCount: 1, unavailableCount: 0 },
        },
      }),
    });
    await signIn();
    await renderPage(<ProductPage />);
    fireEvent.click(await screen.findByRole('button', { name: /单独购买 ¥59.00/ }));
    const sheet = await waitFor(() => {
      const found = document.getElementById('sku-sheet');
      expect(found).not.toBeNull();
      return found?.closest('.shop-sheet') as HTMLElement;
    });
    const buy = within(sheet).getByRole('button', { name: '立即购买' });
    const cart = within(sheet).getByRole('button', { name: '加入购物车' });
    // 立即购买 first in the 活动 pink, 加入购物车 after it on the light pink.
    expect(buy.compareDocumentPosition(cart) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(sheet.className).toContain('sku-sheet--groupbuy');
    expect(cart.className).toContain('sku-sheet__button--cart');
    fireEvent.click(within(sheet).getByRole('radio', { name: '黑' }));
    fireEvent.click(within(sheet).getByRole('radio', { name: 'M' }));
    fireEvent.click(cart);
    await waitFor(() =>
      expect(seen.filter((r) => r.key === 'POST /api/v1/cart/items').map((r) => r.body)).toEqual([
        { skuId: '103', quantity: 1 },
      ]),
    );
  });

  it('AGENTS 16 — reads the 拼团 again once signed in: a leader is sent to their team', async () => {
    serve({
      ...onPromotion(groupbuyPromotion()),
      // The server says which team is the shopper's only to a signed-in shopper.
      'GET /api/v1/groupbuy/activities/7': () => ({
        body: groupbuyDetail({ myOpenGroupId: '777', myOpenGroupRole: 'leader' }),
      }),
    });
    await renderPage(<ProductPage />);
    expect(await screen.findByRole('button', { name: '立即开团 ¥49.00' })).toBeTruthy();

    // The silent login lands while the shared product is open.
    await act(() => signIn());
    expect(await screen.findByRole('button', { name: '查看我的团' })).toBeTruthy();
    expect(screen.getByText('你发起的团正在拼')).toBeTruthy();
  });

  it('shows the team the shopper just opened when they come back from paying', async () => {
    let mine: string | null = null;
    serve({
      ...onPromotion(groupbuyPromotion()),
      'GET /api/v1/groupbuy/activities/7': () => ({
        body: groupbuyDetail({ myOpenGroupId: mine, myOpenGroupRole: mine ? 'leader' : null }),
      }),
    });
    await signIn();
    const { client } = await renderPage(<ProductPage />);
    expect(await screen.findByRole('button', { name: '立即开团 ¥49.00' })).toBeTruthy();
    // 确认订单 → 收银台 → 支付结果 mark it stale; the page is shown again.
    mine = '777';
    taroFake.hidePage();
    await client.invalidateQueries({ queryKey: ['groupbuy.detail'], refetchType: 'none' });
    taroFake.showPage();
    expect(await screen.findByRole('button', { name: '查看我的团' })).toBeTruthy();
  });

  it('shows the presale banner and checks out at the presale price', async () => {
    serve(onPromotion(presalePromotion()));
    await signIn();
    await renderPage(<ProductPage />);
    expect(await screen.findByText('限时预售补贴')).toBeTruthy();
    expect(document.querySelector('#product-name .product__presale-badge')?.textContent).toBe(
      '预售',
    );
    expect(screen.queryByRole('button', { name: '加入购物车' })).toBeNull();
    const box = document.querySelector('.product__promotion') as HTMLElement;
    expect(within(box).getByText('付款后 10 天内发货')).toBeTruthy();
    // 已售 under the countdown (#93), not under the price.
    const side = box.querySelector('.product__promotion-side') as HTMLElement;
    expect(within(side).getByText('已售 128')).toBeTruthy();
    expect(within(side).getByText('距结束剩')).toBeTruthy();
    expect(document.querySelector('.product__price-row')).toBeNull();
    expect(screen.queryByText('去预订')).toBeNull();
    expect(screen.getByRole('button', { name: '立即预订 ¥49.00' }).className).toContain(
      'product__buy--presale',
    );
    fireEvent.click(await screen.findByRole('button', { name: '立即预订 ¥49.00' }));
    // The sheet's price and button in the 预售 pink (#101).
    const confirm = await screen.findByRole('button', { name: '立即预订' });
    const sheet = confirm.closest('.activity-sku') as HTMLElement;
    expect(sheet.className).toContain('activity-sku--presale');
    expect(sheet.className).not.toContain('activity-sku--groupbuy');
    expect(confirm.className).toContain('activity-sku__confirm');
    expect(sheet.querySelector('.shop-price.activity-sku__price')).not.toBeNull();
    fireEvent.click(confirm);
    await waitFor(() =>
      expect(useCheckoutDraft.getState().draft).toMatchObject({
        kind: 'presale',
        kindMeta: { activityId: '7' },
        source: 'buy-now',
        item: { skuId: '101', quantity: 1 },
      }),
    );
  });
  it('shows the 秒杀 box and tag, and 立即抢购 buys an ordinary order at the 秒杀价', async () => {
    serve(onPromotion(flashSalePromotion()));
    await signIn();
    await renderPage(<ProductPage />);
    const box = (await waitFor(() => {
      const found = document.querySelector('.product__promotion');
      expect(found).not.toBeNull();
      return found;
    })) as HTMLElement;
    expect(box.className).toContain('product__promotion--flashsale');
    expect(within(box).getByText('限时秒杀⚡️')).toBeTruthy();
    expect(within(box).getByText('距结束剩')).toBeTruthy();
    expect(within(box).getByText('已售 128')).toBeTruthy();
    expect(document.querySelector('#product-name .product__flashsale-badge')?.textContent).toBe(
      '秒杀中',
    );
    expect(document.querySelector('.product__presale-badge')).toBeNull();
    expect(document.querySelector('.product__price-row')).toBeNull();
    expect(screen.queryByRole('button', { name: '加入购物车' })).toBeNull();
    const buy = screen.getByRole('button', { name: '立即抢购 ¥49.00' });
    expect(buy.className).toContain('product__buy--flashsale');

    fireEvent.click(buy);
    const sheet = await waitFor(() => {
      const found = document.getElementById('sku-sheet');
      expect(found).not.toBeNull();
      return found as HTMLElement;
    });
    // In the 秒杀 pink (#100), with 立即抢购 for 立即购买, and the 秒杀价 before a spec is picked.
    expect(sheet.closest('.shop-sheet')?.className).toContain('sku-sheet--flashsale');
    expect(
      sheet.closest('.shop-sheet')?.querySelector('.shop-price.sku-sheet__price'),
    ).not.toBeNull();
    expect(sheet.textContent).toContain('49.00');
    expect(sheet.textContent).not.toContain('59.00');
    fireEvent.click(within(sheet).getByRole('radio', { name: '白' }));
    fireEvent.click(within(sheet).getByRole('radio', { name: 'M' }));
    // The sheet says what checkout charges: the 秒杀价, not the SKU's own 59.00.
    expect(sheet.textContent).toContain('49.00');
    expect(sheet.textContent).not.toContain('59.00');
    expect(screen.queryByRole('button', { name: '立即购买' })).toBeNull();
    const grab = screen.getByRole('button', { name: '立即抢购' });
    expect(grab.className).toContain('sku-sheet__button--buy');
    // 加入购物车 to the right of 立即抢购 (#105); the cart prices it at the 秒杀价 too.
    const cart = screen.getByRole('button', { name: '加入购物车' });
    expect(cart.className).toContain('sku-sheet__button--cart');
    expect(grab.compareDocumentPosition(cart) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.click(grab);
    expect(useCheckoutDraft.getState().draft).toMatchObject({
      source: 'buy-now',
      kind: 'normal',
      item: { skuId: '101', quantity: 1 },
    });
  });

  it('uses the current campaign from the product response and updates both prices on a spec choice', async () => {
    const product = productDetailFixture();
    const skus = product.skus.map((sku, index) => ({
      skuId: sku.id,
      specText: sku.specText,
      specValues: sku.specValues,
      imageUrl: sku.imageUrl,
      price: index === 3 ? '54.00' : '49.00',
      originalPrice: sku.price,
      stock: sku.stock,
    }));
    serve({
      'GET /api/v1/catalog/products/12': () => ({
        body: {
          ...product,
          promotion: {
            kind: 'groupbuy',
            activityId: '9',
            price: '49.00',
            originalPrice: '59.00',
            endAt: '2099-12-31T23:59:59+08:00',
            canBuy: true,
            seatsRequired: 3,
            shipAfterDays: null,
            perOrderQuantity: 5,
            skus,
          },
          promotionConflict: false,
        },
      }),
      'GET /api/v1/groupbuy/activities/9': () => ({
        body: groupbuyDetail({ activityId: '9', seatsRequired: 3 }),
      }),
    });
    await signIn();
    await renderPage(<ProductPage />);
    expect(await screen.findByText('3人拼团价')).toBeTruthy();
    fireEvent.click(await screen.findByRole('button', { name: '立即开团 ¥49.00起' }));
    fireEvent.click(await screen.findByRole('radio', { name: '黑 / L' }));
    expect(screen.getByRole('button', { name: '立即开团 ¥54.00' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '单独购买 ¥65.00' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '立即开团' }));
    await waitFor(() =>
      expect(useCheckoutDraft.getState().draft).toMatchObject({
        kind: 'groupbuy',
        kindMeta: { activityId: '9' },
        item: { skuId: '104', quantity: 1 },
      }),
    );
  });

  it('sells at the product price when the product has no current campaign', async () => {
    serve();
    await renderPage(<ProductPage />);
    expect(await screen.findByRole('button', { name: '立即购买' })).toBeTruthy();
    expect(document.querySelector('.product__promotion')).toBeNull();
  });

  it('blocks purchasing while two campaigns conflict and await an operator choice', async () => {
    serve({
      'GET /api/v1/catalog/products/12': () => ({
        body: productDetailFixture({ promotion: null, promotionConflict: true }),
      }),
    });
    await renderPage(<ProductPage />);
    const button = await screen.findByRole('button', { name: '暂不可购买' });
    expect(
      button.getAttribute('aria-disabled') === 'true' || (button as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(screen.queryByRole('button', { name: '立即购买' })).toBeNull();
  });
  it('refreshes the current sale mode after returning to the product page', async () => {
    let active = true;
    serve({
      'GET /api/v1/catalog/products/12': () => ({
        body: productDetailFixture({
          promotion: active
            ? {
                kind: 'presale',
                activityId: '7',
                price: '49.00',
                originalPrice: '59.00',
                endAt: promotionCard.endAt,
                canBuy: true,
                seatsRequired: null,
                shipAfterDays: 7,
                perOrderQuantity: 5,
                skus: [promotionSku],
              }
            : null,
          promotionConflict: false,
        }),
      }),
    });
    await renderPage(<ProductPage />);
    await screen.findByText('限时预售补贴');
    // No 预售说明 card (#94): the box's 付款后 7 天内发货 is all the page says about it.
    expect(screen.queryByText('预售说明')).toBeNull();
    expect(screen.queryByText(/全款预订/)).toBeNull();
    act(() => taroFake.hidePage());
    active = false;
    act(() => taroFake.showPage());
    expect(await screen.findByRole('button', { name: '立即购买' })).toBeTruthy();
    expect(screen.queryByText('限时预售补贴')).toBeNull();
  });

  it('drops the presale box once the presale has ended', async () => {
    serve({
      'GET /api/v1/catalog/products/12': () => ({
        body: productDetailFixture({
          promotion: {
            kind: 'presale',
            activityId: '7',
            price: '49.00',
            originalPrice: '59.00',
            endAt: '2020-01-01T00:00:00+08:00',
            canBuy: true,
            seatsRequired: null,
            shipAfterDays: 7,
            perOrderQuantity: 5,
            skus: [],
          },
          promotionConflict: false,
        }),
      }),
    });
    await renderPage(<ProductPage />);
    expect(await screen.findByRole('button', { name: '立即购买' })).toBeTruthy();
    expect(document.querySelector('.product__promotion')).toBeNull();
    expect(screen.queryByText('限时预售补贴')).toBeNull();
  });

  it('keeps a sold-out presale visible without offering ordinary checkout', async () => {
    serve({
      'GET /api/v1/catalog/products/12': () => ({
        body: productDetailFixture({
          promotion: {
            kind: 'presale',
            activityId: '7',
            price: '49.00',
            originalPrice: '59.00',
            endAt: promotionCard.endAt,
            canBuy: false,
            seatsRequired: null,
            shipAfterDays: 7,
            perOrderQuantity: 5,
            skus: [],
          },
          promotionConflict: false,
        }),
      }),
    });
    await renderPage(<ProductPage />);
    expect(await screen.findByText('限时预售补贴')).toBeTruthy();
    const button = screen.getByRole('button', { name: '已售罄' });
    expect(
      button.getAttribute('aria-disabled') === 'true' || (button as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(screen.queryByRole('button', { name: '立即购买' })).toBeNull();
    expect(screen.queryByRole('button', { name: '加入购物车' })).toBeNull();
  });
});
