import { useEffect, useRef } from 'react';
import Taro, { useDidShow, useDidHide, useShareAppMessage, useShareTimeline } from '@tarojs/taro';
import { storefrontRoutes, type StorefrontRoute } from '@shop/api-client/routes';
import { toLaunchPath } from './nav';

/**
 * Sharing through the route catalogue (C10): a page names a `StorefrontRoute`, never a path.
 *
 * `useShare(route, content)` answers WeChat's share menu. What the menu offers follows the
 * catalogue's `share` for the key: `friend` (好友) or `friend+timeline` (好友 + 朋友圈); the
 * page config must also set `enableShareAppMessage` / `enableShareTimeline` to match (Taro only
 * registers the handlers for a page that declares them). A `friend+timeline` page must render
 * anonymously in the timeline's single-page mode (`isTimelineSinglePage`, platform/launch).
 */
export interface ShareContent {
  title?: string | undefined;
  imageUrl?: string | undefined;
}

let defaults: ShareContent = {};

/** The shop's share title and picture (`app/config.share`), for pages that set none. */
export function setShareDefaults(content: ShareContent): void {
  defaults = content;
}

function pick(content: ShareContent): { title?: string; imageUrl?: string } {
  const title = content.title || defaults.title;
  const imageUrl = content.imageUrl || defaults.imageUrl;
  return { ...(title ? { title } : {}), ...(imageUrl ? { imageUrl } : {}) };
}

/** `onShareAppMessage`'s answer for a route. */
export function shareMessage(route: StorefrontRoute, content: ShareContent = {}) {
  return { ...pick(content), path: toLaunchPath(route) };
}

/** `onShareTimeline`'s answer: the timeline opens the current page with `query`. */
export function shareTimeline(route: StorefrontRoute, content: ShareContent = {}) {
  const path = toLaunchPath(route);
  const at = path.indexOf('?');
  return { ...pick(content), query: at < 0 ? '' : path.slice(at + 1) };
}

type Mode = 'none' | 'friend' | 'friend+timeline';

function setMenus(mode: Mode) {
  if (process.env.TARO_ENV !== 'weapp') return;
  const both = ['shareAppMessage', 'shareTimeline'] as const;
  const hide = mode === 'none' ? [...both] : mode === 'friend' ? [both[1]] : [];
  const show = mode === 'none' ? [] : mode === 'friend' ? [both[0]] : [...both];
  if (hide.length) void Taro.hideShareMenu({ menus: hide }).catch(() => undefined);
  if (show.length) {
    const options: Taro.showShareMenu.Option & { menus: string[] } = { menus: show };
    void Taro.showShareMenu(options).catch(() => undefined);
  }
}

/** Hide the menu while unresolved or private. A stale friend request may safely point home;
 * a timeline has no path field and must never pretend it can switch pages. */
export function useShare(route: StorefrontRoute | null, content: ShareContent = {}): void {
  const target: StorefrontRoute = route ?? { route: 'home', params: {} };
  const mode = route ? storefrontRoutes[target.route].share : 'none';
  const visible = useRef(true);
  useDidShow(() => {
    visible.current = true;
    setMenus(mode);
  });
  useDidHide(() => {
    visible.current = false;
  });
  useEffect(() => {
    if (visible.current) setMenus(mode);
  }, [mode]);
  useShareAppMessage(() =>
    mode === 'none' ? shareMessage({ route: 'home', params: {} }) : shareMessage(target, content),
  );
  useShareTimeline(() => (mode === 'friend+timeline' ? shareTimeline(target, content) : {}));
}
