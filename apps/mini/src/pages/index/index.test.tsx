import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import { routeQueryKey } from '@shop/api-client/react';
import { useAppConfigStore } from '@/app-config';
import { startSession, useSession } from '@/session/session';
import { appConfigFixture } from '@/test/app-config-fixture';
import { resolvedPageFixture } from '@/test/decor-fixture';
import { serveApi } from '@/test/fake-api';
import { renderPage } from '@/test/render';
import { taroFake } from '@/test/taro-fake/taro';
import { DECOR_PAGE_READS, markStale } from '@/data/stale-reads';
import Home from './index';

const count = (items: number) => ({
  items,
  quantity: items,
  availableCount: items,
  unavailableCount: 0,
});

const visits = { 'POST /api/v1/visits': () => ({ status: 204, body: null }) };

/** A 搜索框 block as the server serves it: every default filled in. */
const searchBlock = (props: Record<string, unknown> = {}) => ({
  id: 'b-search',
  type: 'searchBar',
  v: 1,
  props: {
    placeholder: '搜索好物',
    hotWords: [],
    shape: 'round',
    sticky: false,
    inNavBar: false,
    style: { marginY: 'none', paddingX: 'none', radius: 'none' },
    visibility: { audience: 'all', platforms: [] },
    ...props,
  },
  data: {},
});

describe('首页', () => {
  beforeEach(() => {
    useSession.setState({ session: { status: 'idle' } });
    useAppConfigStore.setState({ config: appConfigFixture, source: 'network' });
  });

  it('puts a signed-in shopper’s cart count on the cart tab and styles the tab bar', async () => {
    taroFake.storage.set('shop.session.token', 't1');
    serveApi({
      ...visits,
      'GET /api/v1/cart/count': () => ({ body: count(3) }),
      'GET /api/v1/pages/home': () => ({ body: resolvedPageFixture() }),
    });
    await startSession();

    await renderPage(<Home />);

    await waitFor(() =>
      expect(taroFake.calls).toContainEqual({
        api: 'setTabBarBadge',
        args: { index: 2, text: '3' },
      }),
    );
    expect(taroFake.calls.some((call) => call.api === 'setTabBarStyle')).toBe(true);
    expect(taroFake.calls.filter((call) => call.api === 'setTabBarItem')).toHaveLength(4);
  });

  it('asks for no cart count while signed out, and shows no badge', async () => {
    const seen = serveApi({
      ...visits,
      'GET /api/v1/pages/home': () => ({ body: resolvedPageFixture() }),
    });

    await renderPage(<Home />);

    await waitFor(() =>
      expect(taroFake.calls).toContainEqual({ api: 'removeTabBarBadge', args: { index: 2 } }),
    );
    expect(seen.filter((request) => request.key.includes('/cart/'))).toHaveLength(0);
  });

  it('renders the designated page’s blocks, skips an unknown one and opens a product', async () => {
    serveApi({ ...visits, 'GET /api/v1/pages/home': () => ({ body: resolvedPageFixture() }) });

    await renderPage(<Home />);

    const product = await screen.findByText('柔雾丝绒礼盒');
    expect(screen.getByRole('link', { name: '搜索商品' })).toBeTruthy();
    expect(screen.getByText('温感按摩油')).toBeTruthy();
    expect(screen.queryByText('未来的块')).toBeNull();
    fireEvent.click(product);
    expect(taroFake.calls).toContainEqual({
      api: 'navigateTo',
      args: { url: '/pages/product/index?id=12' },
    });
  });

  it('keeps one search entry: the bar’s, or the page’s own 搜索框 block', async () => {
    const withSearch = resolvedPageFixture();
    withSearch.blocks = [searchBlock(), ...withSearch.blocks];
    serveApi({ ...visits, 'GET /api/v1/pages/home': () => ({ body: withSearch }) });

    await renderPage(<Home />);

    expect(await screen.findByText('搜索好物')).toBeTruthy();
    // The bar's own entry (「搜索商品」) gives way to the block's.
    expect(screen.queryByRole('link', { name: '搜索商品' })).toBeNull();
    expect(screen.getByText('示例首页')).toBeTruthy();
  });

  it('shows the 顶部导航栏 logo whole in the bar, not the shop’s 方形 Logo', async () => {
    useAppConfigStore.setState({
      config: {
        ...appConfigFixture,
        logo: { ...appConfigFixture.logo, square: '/uploads/logo-square.png' },
      },
      source: 'network',
    });
    const page = resolvedPageFixture();
    page.root.props = { ...page.root.props, navStyle: 'logo', navLogo: '/uploads/nav-logo.png' };
    page.blocks = [searchBlock(), ...page.blocks];
    serveApi({ ...visits, 'GET /api/v1/pages/home': () => ({ body: page }) });

    await renderPage(<Home />);

    const logo = await screen.findByRole('img', { name: '示例首页' });
    const picture = logo.querySelector('img');
    expect(picture?.getAttribute('src')).toMatch(/\/uploads\/nav-logo\.png$/);
    // Height fixed, width following the picture: a wide wordmark is not cropped to a square.
    expect(picture?.getAttribute('data-mode')).toBe('heightFix');
    expect(document.querySelector('img[src*="logo-square"]')).toBeNull();
    expect(screen.queryByText('示例首页')).toBeNull();
  });

  it('keeps the title when the 顶部导航栏 is set to Logo but none is uploaded', async () => {
    useAppConfigStore.setState({
      config: {
        ...appConfigFixture,
        logo: { ...appConfigFixture.logo, square: '/uploads/logo-square.png' },
      },
      source: 'network',
    });
    const page = resolvedPageFixture();
    page.root.props = { ...page.root.props, navStyle: 'logo' };
    page.blocks = [searchBlock(), ...page.blocks];
    serveApi({ ...visits, 'GET /api/v1/pages/home': () => ({ body: page }) });

    await renderPage(<Home />);

    expect(await screen.findByText('示例首页')).toBeTruthy();
    expect(screen.queryByRole('img', { name: '示例首页' })).toBeNull();
    expect(document.querySelector('img[src*="logo-square"]')).toBeNull();
  });

  it('moves a 搜索框 block set 放进顶栏 into the bar, beside the logo, and off the page', async () => {
    const page = resolvedPageFixture();
    page.root.props = { ...page.root.props, navStyle: 'logo', navLogo: '/uploads/nav-logo.png' };
    page.blocks = [searchBlock({ inNavBar: true, hotWords: [{ word: '礼盒' }] }), ...page.blocks];
    serveApi({ ...visits, 'GET /api/v1/pages/home': () => ({ body: page }) });

    await renderPage(<Home />);

    await screen.findByText('柔雾丝绒礼盒');
    const bar = document.querySelector('.shop-nav-bar') as HTMLElement;
    expect(within(bar).getByRole('img', { name: '示例首页' })).toBeTruthy();
    const entry = within(bar).getByRole('link', { name: '搜索好物' });
    // One search entry on the page: the block is not drawn again below the bar.
    expect(screen.getAllByText('搜索好物')).toHaveLength(1);
    expect(document.querySelector('[data-block="searchBar"]')).toBeNull();
    expect(screen.queryByText('礼盒')).toBeNull();
    fireEvent.click(entry);
    expect(taroFake.calls).toContainEqual({
      api: 'navigateTo',
      args: { url: '/packages/goods/search/index' },
    });
  });

  it('paints the bar in the 顶部导航栏 colour', async () => {
    const page = resolvedPageFixture();
    page.root.props = { ...page.root.props, navBackground: '#ffe600' };
    page.blocks = [searchBlock({ inNavBar: true }), ...page.blocks];
    serveApi({ ...visits, 'GET /api/v1/pages/home': () => ({ body: page }) });

    await renderPage(<Home />);

    await screen.findByText('柔雾丝绒礼盒');
    const bar = document.querySelector('.shop-nav-bar') as HTMLElement;
    expect(bar.style.background).toBe('#ffe600');
    // Title style: the title, at its own width, then the block's search entry.
    expect(within(bar).getByText('示例首页')).toBeTruthy();
    expect(within(bar).getByRole('link', { name: '搜索好物' })).toBeTruthy();
  });

  it('says the home page is being set up when none is designated', async () => {
    serveApi({
      ...visits,
      'GET /api/v1/pages/home': () => ({
        status: 404,
        body: { code: 'DECOR_HOME_NOT_SET', message: '尚未设置首页' },
      }),
    });

    await renderPage(<Home />);

    expect(await screen.findByText('店铺首页正在布置')).toBeTruthy();
    fireEvent.click(screen.getByText('去逛逛'));
    expect(taroFake.calls).toContainEqual({
      api: 'switchTab',
      args: { url: '/pages/category/index' },
    });
  });

  it('refreshes on pull-down and shares the page’s own title', async () => {
    let served = 0;
    serveApi({
      ...visits,
      'GET /api/v1/pages/home': () => {
        served += 1;
        return { body: resolvedPageFixture() };
      },
    });

    await renderPage(<Home />);
    await screen.findByText('柔雾丝绒礼盒');
    taroFake.pullDown();

    await waitFor(() => expect(served).toBe(2));
    await waitFor(() =>
      expect(taroFake.calls.some((call) => call.api === 'stopPullDownRefresh')).toBe(true),
    );
    expect(taroFake.shareHandlers.message?.()).toMatchObject({
      title: '首页好物',
      path: '/pages/index/index',
    });
  });

  it('titles and shares a page still called 「首页」 by the shop’s name', async () => {
    const page = resolvedPageFixture();
    serveApi({
      ...visits,
      'GET /api/v1/pages/home': () => ({
        body: { ...page, root: { props: { ...page.root.props, title: '首页', shareTitle: '' } } },
      }),
    });

    await renderPage(<Home />);
    await screen.findByText('柔雾丝绒礼盒');
    // No share title of its own: the shop's configured one (appConfigFixture), not 「首页」.
    expect(taroFake.shareHandlers.message?.()).toMatchObject({ title: '好物一站购齐' });
  });

  it('revalidates after a minute or an explicit change but not on every short return', async () => {
    let served = 0;
    serveApi({
      ...visits,
      'GET /api/v1/pages/home': () => {
        served += 1;
        return { body: resolvedPageFixture() };
      },
    });
    const { client } = await renderPage(<Home />);
    await screen.findByText('柔雾丝绒礼盒');
    expect(served).toBe(1);

    // Back on 首页 with nothing changed (the test client's staleTime is 0): left alone.
    taroFake.showPage();
    await Promise.resolve();
    expect(served).toBe(1);

    // A coupon claimed at 领券中心, then back.
    markStale(client, ...DECOR_PAGE_READS);
    expect(served).toBe(1);
    taroFake.showPage();
    await waitFor(() => expect(served).toBe(2));
    client.setQueryData(routeQueryKey('decor.pageHome'), resolvedPageFixture(), {
      updatedAt: Date.now() - 61000,
    });
    taroFake.showPage();
    await waitFor(() => expect(served).toBe(3));
  });

  it('keeps a disabled home share out of both menus and the fallback free of custom information', async () => {
    const page = resolvedPageFixture();
    page.root.props = { ...page.root.props, shareEnabled: false, shareTitle: '不分享的标题' };
    serveApi({ ...visits, 'GET /api/v1/pages/home': () => ({ body: page }) });
    await renderPage(<Home />);
    await screen.findByText('柔雾丝绒礼盒');
    expect(taroFake.calls.some((call) => call.api === 'showShareMenu')).toBe(false);
    expect(taroFake.shareHandlers.timeline?.()).toEqual({});
    expect(taroFake.shareHandlers.message?.()).not.toMatchObject({ title: '不分享的标题' });
  });

  it('records the visit', async () => {
    const seen = serveApi({
      ...visits,
      'GET /api/v1/pages/home': () => ({ body: resolvedPageFixture() }),
    });

    await renderPage(<Home />);

    await waitFor(() =>
      expect(seen.find((request) => request.key === 'POST /api/v1/visits')?.body).toEqual({
        path: '/pages/index/index',
      }),
    );
  });

  describe('开屏浮层', () => {
    const withSplash = {
      ...appConfigFixture,
      splashAd: {
        enabled: true,
        imageUrl: '/uploads/splash.png',
        link: { kind: 'product' as const, id: '12' },
        seconds: 3,
      },
    };

    it('shows once a day, and a tap on the picture opens its link', async () => {
      useAppConfigStore.setState({ config: withSplash, source: 'network' });
      serveApi({ ...visits, 'GET /api/v1/pages/home': () => ({ body: resolvedPageFixture() }) });

      const first = await renderPage(<Home />);
      expect(await screen.findByText('跳过 3')).toBeTruthy();
      fireEvent.click(screen.getByLabelText('查看活动'));
      expect(screen.queryByText('跳过 3')).toBeNull();
      expect(taroFake.calls).toContainEqual({
        api: 'navigateTo',
        args: { url: '/pages/product/index?id=12' },
      });
      first.unmount();

      await renderPage(<Home />);
      await screen.findByText('柔雾丝绒礼盒');
      expect(screen.queryByText(/^跳过/)).toBeNull();
    });

    it('closes on 跳过', async () => {
      useAppConfigStore.setState({ config: withSplash, source: 'network' });
      serveApi({ ...visits, 'GET /api/v1/pages/home': () => ({ body: resolvedPageFixture() }) });

      await renderPage(<Home />);
      fireEvent.click(await screen.findByText('跳过 3'));

      expect(screen.queryByText('跳过 3')).toBeNull();
    });
  });
});
