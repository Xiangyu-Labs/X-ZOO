import type { APIRequestContext } from '@playwright/test';
import { miniCodeResult } from '@shop/contracts/wechat/schemas';

import { miniCodeRequests, type MiniCodeRequest } from '../src/gateway-control';
import { test, expect } from '../src/mini';
import type { Stack } from '../src/stack';
import {
  block,
  createDecorPage,
  decorDocument,
  MicroPage,
  publishDecorPage,
} from '../src/mini-pages/decor-pages';
import { ProductPage } from '../src/mini-pages/shopping-pages';
import { returningShopper } from '../src/mini-pages/shopping-shopper';
import { openFresh, shown } from '../src/mini-pages/shown';

/**
 * A 小程序码 opens the page it was made for (SHARE-001). The shopper's app asks for a code
 * (`GET /api/v1/share/mini-codes`, what the poster draws); the server takes the page from the
 * route catalogue and the scene from `encodeScene`, and asks WeChat (the fake
 * `api.weixin.qq.com`) for the picture. The fixture captures the actual `(page, scene)`
 * sent to WeChat; the DB cache key isn't a page path. Scanning starts the app on that page
 * with `scene` URI-encoded in the query. The app decodes it back into the route's params.
 */

async function requestMiniCode(
  api: APIRequestContext,
  route: string,
  id?: string | number,
): Promise<string> {
  const query = new URLSearchParams({ route, ...(id === undefined ? {} : { id: String(id) }) });
  const response = await api.get(`/api/v1/share/mini-codes?${query.toString()}`);
  expect(response.status(), await response.text()).toBe(200);
  return miniCodeResult.parse(await response.json()).url;
}

/** Read the real provider request, including when an opt-in warm stack already has the code. */
async function issueCode(
  api: APIRequestContext,
  shop: Stack,
  route: string,
  expected: MiniCodeRequest,
  id?: string | number,
): Promise<{ url: string; code: MiniCodeRequest }> {
  const before = await miniCodeRequests(shop.gatewayControlUrl);
  const matches = (code: MiniCodeRequest) =>
    code.page === expected.page && code.scene === expected.scene;
  const cached = before.find(matches);
  const url = await requestMiniCode(api, route, id);
  const after = await miniCodeRequests(shop.gatewayControlUrl);
  expect(after.slice(before.length)).toEqual(cached ? [] : [expected]);
  return { url, code: cached ?? after[before.length]! };
}

/** Scanning `code`: WeChat starts the app on its page with the scene, URI-encoded. */
function scanned(code: MiniCodeRequest): string {
  return `/#/${code.page}?scene=${encodeURIComponent(code.scene)}`;
}

test('SHARE-001: a 小程序码 opens the product, coupon or decor page it was made for', async ({
  miniPage: page,
  wechatUser,
  shop,
  playwright,
  adminApi,
  consoleErrors,
  failedRequests,
}) => {
  const shopper = await returningShopper(page, wechatUser, shop, playwright);

  // 商品详情: `id=<n>`.
  const productId = shop.fixtures.postageProductId;
  const product = await issueCode(
    shopper.api,
    shop,
    'product',
    { page: 'pages/product/index', scene: `id=${productId}` },
    productId,
  );
  await openFresh(page, scanned(product.code));
  await expect(new ProductPage(page).name()).toHaveText('E2E 运费商品');

  // 领券中心 takes no params: its scene is `_`, which WeChat requires to be non-empty.
  const coupons = await issueCode(shopper.api, shop, 'couponCenter', {
    page: 'packages/promo/coupons/index',
    scene: '_',
  });
  await openFresh(page, scanned(coupons.code));
  await expect(page).toHaveURL(/packages\/promo\/coupons\/index/);
  await expect(shown(page).locator('#coupon-center')).toBeVisible();

  // A published 微页面.
  const draft = await createDecorPage(
    adminApi,
    `E2E 分享微页面 ${Date.now()}`,
    decorDocument('E2E 分享页', [
      block('b-title', 'titleBar', {
        title: '扫码打开的微页面',
        subtitle: '',
        align: 'left',
        moreText: '更多',
      }),
    ]),
  );
  await publishDecorPage(adminApi, draft, 'e2e 分享');
  const micro = await issueCode(
    shopper.api,
    shop,
    'page',
    { page: 'packages/page/index', scene: `id=${draft.id}` },
    draft.id,
  );
  await openFresh(page, scanned(micro.code));
  await expect(new MicroPage(page).block('titleBar')).toContainText('扫码打开的微页面');

  // The same page and scene again is the cached code, not a new WeChat call.
  const beforeRepeat = await miniCodeRequests(shop.gatewayControlUrl);
  expect(await requestMiniCode(shopper.api, 'product', productId)).toBe(product.url);
  expect(await miniCodeRequests(shop.gatewayControlUrl)).toEqual(beforeRepeat);

  expect(consoleErrors).toEqual([]);
  expect(failedRequests).toEqual([]);
  await shopper.api.dispose();
});

test("a product's 分享 sheet makes a poster carrying the product's 小程序码", async ({
  miniPage: page,
  wechatUser,
  shop,
  playwright,
  consoleErrors,
  failedRequests,
}) => {
  const shopper = await returningShopper(page, wechatUser, shop, playwright);
  const product = new ProductPage(page);
  await product.open(shop.fixtures.postageProductId);

  await shown(page).getByRole('button', { name: '分享' }).click();
  await expect(shown(page).getByText('微信好友', { exact: true })).toBeVisible();
  const code = page.waitForResponse(
    (response) => new URL(response.url()).pathname === '/api/v1/share/mini-codes',
  );
  await shown(page).getByRole('button', { name: '生成分享海报' }).click();

  // The poster asks for this product's code, and is ready to save once drawn.
  const answered = await code;
  expect(answered.status()).toBe(200);
  expect(new URL(answered.url()).searchParams.get('id')).toBe(
    String(shop.fixtures.postageProductId),
  );
  await expect(shown(page).getByText('保存到相册', { exact: true })).toBeVisible();

  expect(consoleErrors).toEqual([]);
  expect(failedRequests).toEqual([]);
  await shopper.api.dispose();
});
