import Taro, { usePullDownRefresh, useReachBottom } from '@tarojs/taro';
import { useEffect, useRef, useState } from 'react';

/**
 * The page's native pull-to-refresh (the page config sets `enablePullDownRefresh: true`):
 * runs `refresh`, then puts WeChat's spinner away however it went.
 */
export function usePullToRefresh(refresh: () => Promise<unknown>): void {
  const latest = useRef(refresh);
  useEffect(() => {
    latest.current = refresh;
  });
  usePullDownRefresh(() => {
    void latest
      .current()
      .catch(() => undefined)
      .finally(() => void Promise.resolve(Taro.stopPullDownRefresh()).catch(() => undefined));
  });
}

/** The page scrolled to its bottom (`onReachBottom`, threshold in the page config). */
export function useScrolledToBottom(callback: () => void): void {
  const latest = useRef(callback);
  useEffect(() => {
    latest.current = callback;
  });
  useReachBottom(() => latest.current());
}

/** Scroll the page to the top (回到顶部). */
export function scrollPageToTop(duration = 200): void {
  void Promise.resolve(Taro.pageScrollTo({ scrollTop: 0, duration })).catch(() => undefined);
}

/**
 * Reaching a section shows the floating return control. Watch its actual
 * position (lazy media, reviews and large type change it), not a fixed Y.
 * Passing beyond it keeps the control; leaving upwards hides it again.
 */
export function useSectionReturn(selector: string) {
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    let active = true;
    const observer = Taro.createIntersectionObserver(Taro.getCurrentInstance().page ?? {});
    Taro.nextTick(() => {
      if (!active) return;
      observer
        .relativeToViewport()
        .observe(selector, ({ intersectionRatio, boundingClientRect }) => {
          if (!active) return;
          // WeChat may omit geometry in an early observation. Keep the
          // previous state until the event actually tells us where we are.
          if ((intersectionRatio ?? 0) > 0) setVisible(true);
          else if (typeof boundingClientRect?.top === 'number')
            setVisible(boundingClientRect.top < 0);
        });
    });
    return () => {
      active = false;
      observer.disconnect();
    };
  }, [selector]);
  return {
    visible,
    jump: () => {
      setVisible(false);
      scrollPageToTop(0);
    },
  };
}
