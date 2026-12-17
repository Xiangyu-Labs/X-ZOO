import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import { useAppConfigStore } from '@/app-config';
import { useSession } from '@/session/session';
import { appConfigFixture } from '@/test/app-config-fixture';
import { resolvedPageFixture } from '@/test/decor-fixture';
import { serveApi } from '@/test/fake-api';
import { renderPage } from '@/test/render';
import { taroFake } from '@/test/taro-fake/taro';
import MicroPage from './index';

const TOKEN = 'preview_token_0123456789';
const microPage = (preview = false) =>
  resolvedPageFixture({
    id: '9',
    kind: 'custom',
    preview,
    root: {
      props: {
        title: '秋季专题',
        background: '#f5f5f5',
        navStyle: 'title',
        navBackground: '#ffffff',
        shareEnabled: true,
        shareTitle: '秋季好物',
      },
    },
  });

describe('微页面', () => {
  beforeEach(() => {
    useSession.setState({ session: { status: 'idle' } });
    useAppConfigStore.setState({ config: appConfigFixture, source: 'network' });
  });

  it('shows a published page with its own title and share card', async () => {
    taroFake.routerParams = { id: '9' };
    const seen = serveApi({ 'GET /api/v1/pages/9': () => ({ body: microPage() }) });
    await renderPage(<MicroPage />);

    await waitFor(() =>
      expect(screen.getByTestId('navigation-bar').getAttribute('data-title')).toBe('秋季专题'),
    );
    expect(seen.find((r) => r.key === 'GET /api/v1/pages/9')?.query).toEqual({});
    expect(document.getElementById('decor-preview-banner')).toBeNull();
    expect(taroFake.shareHandlers.message?.()).toMatchObject({
      title: '秋季好物',
      path: '/packages/page/index?id=9',
    });
  });

  it('hides both menus until public data is available, then restores the correct timeline query', async () => {
    taroFake.routerParams = { id: '9' };
    serveApi({ 'GET /api/v1/pages/9': () => ({ body: microPage() }) });
    await renderPage(<MicroPage />);
    await waitFor(() =>
      expect(taroFake.shareHandlers.timeline?.()).toMatchObject({ query: 'id=9' }),
    );
    expect(taroFake.calls.filter((c) => c.api.endsWith('ShareMenu')).map((c) => c.api)).toEqual(
      expect.arrayContaining(['hideShareMenu', 'showShareMenu']),
    );
  });

  it('previews a draft: sends the token, shows the banner, never shares the draft', async () => {
    taroFake.routerParams = { id: '9', previewToken: TOKEN };
    const seen = serveApi({ 'GET /api/v1/pages/9': () => ({ body: microPage(true) }) });
    await renderPage(<MicroPage />);

    expect(await screen.findByText(/草稿预览/)).toBeTruthy();
    expect(seen.find((r) => r.key === 'GET /api/v1/pages/9')?.query).toEqual({
      previewToken: TOKEN,
    });
    const share = taroFake.shareHandlers.message?.() as { path?: string; title?: string };
    expect(share.path).toBe('/pages/index/index');
    expect(share.title).not.toBe('秋季好物');
    expect(taroFake.shareHandlers.timeline?.()).toEqual({});
    expect(taroFake.calls.some((c) => c.api === 'showShareMenu')).toBe(false);
  });

  it('previews home with its logo, navigation colour and a single inert bar search', async () => {
    taroFake.routerParams = { id: '9', previewToken: TOKEN };
    const draft = microPage(true);
    draft.kind = 'home';
    draft.root.props = {
      ...draft.root.props,
      navStyle: 'logo',
      navLogo: '/uploads/nav-logo.png',
      navBackground: '#ffeecc',
    };
    draft.blocks = [
      {
        id: 'b-search',
        type: 'searchBar',
        v: 1,
        props: {
          inNavBar: true,
          placeholder: '预览搜索',
          hotWords: [],
          shape: 'round',
          sticky: false,
          style: { marginY: 'none', paddingX: 'none', radius: 'none' },
          visibility: { audience: 'all', platforms: [] },
        },
        data: {},
      },
      ...draft.blocks,
    ];
    serveApi({ 'GET /api/v1/pages/9': () => ({ body: draft }) });
    await renderPage(<MicroPage />);
    await screen.findByText('预览搜索');
    const bar = document.querySelector('.shop-nav-bar') as HTMLElement;
    const search = await within(bar).findByRole('link', { name: '预览搜索' });
    expect(within(bar).getByRole('img', { name: '秋季专题' })).toBeTruthy();
    expect(bar.style.background).toMatch(/^(?:#ffeecc|rgb\(255, 238, 204\))$/);
    expect(screen.getAllByText('预览搜索')).toHaveLength(1);
    expect(document.querySelector('[data-block="searchBar"]')).toBeNull();
    fireEvent.click(search);
    expect(taroFake.calls.some((call) => call.api === 'navigateTo')).toBe(false);
  });

  it('uses the fixed personal page title and never shares the preview', async () => {
    taroFake.routerParams = { id: '9', previewToken: TOKEN };
    serveApi({
      'GET /api/v1/pages/9': () => ({ body: { ...microPage(true), kind: 'user_center' } }),
    });
    await renderPage(<MicroPage />);
    expect(await screen.findByText('我的')).toBeTruthy();
    expect(taroFake.shareHandlers.timeline?.()).toEqual({});
  });

  it('ignores a malformed preview token', async () => {
    taroFake.routerParams = { id: '9', previewToken: 'x<y' };
    const seen = serveApi({ 'GET /api/v1/pages/9': () => ({ body: microPage() }) });
    await renderPage(<MicroPage />);

    await waitFor(() => expect(seen.some((r) => r.key === 'GET /api/v1/pages/9')).toBe(true));
    expect(seen.find((r) => r.key === 'GET /api/v1/pages/9')?.query).toEqual({});
    expect(document.getElementById('decor-preview-banner')).toBeNull();
  });

  it('says an expired preview has expired, and a missing page is gone', async () => {
    taroFake.routerParams = { id: '9', previewToken: TOKEN };
    serveApi({
      'GET /api/v1/pages/9': () => ({
        status: 403,
        body: { code: 'DECOR_PREVIEW_TOKEN_INVALID', message: 'invalid' },
      }),
    });
    const { unmount } = await renderPage(<MicroPage />);
    expect(await screen.findByText('预览已过期')).toBeTruthy();
    unmount();

    taroFake.routerParams = { id: '404' };
    serveApi({
      'GET /api/v1/pages/404': () => ({
        status: 404,
        body: { code: 'DECOR_DOCUMENT_NOT_FOUND', message: 'not found' },
      }),
    });
    await renderPage(<MicroPage />);
    expect(await screen.findByText('页面不存在')).toBeTruthy();
  });
});
