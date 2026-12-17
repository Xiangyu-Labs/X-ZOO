import { useEffect, useRef, useReducer } from 'react';
import { serverNow } from '@/lib/server-clock';
import { usePageShown } from '@/ui/second-ticker';
import type { ActivityWindow } from './activity';

/** One alarm for every loaded page. Render with the clock immediately at each
 * boundary: a delayed, failed or stale read must not extend a promotion. */
export function useActivityWindows({
  data,
  refetch,
}: {
  data: { pages: readonly { items: readonly ActivityWindow[] }[] } | undefined;
  refetch: () => Promise<unknown>;
}): void {
  const showing = usePageShown();
  const hidden = useRef(false);
  const [, render] = useReducer((n: number) => n + 1, 0);
  const pages = data?.pages;
  useEffect(() => {
    if (!showing) {
      hidden.current = true;
      return;
    }
    if (hidden.current) {
      hidden.current = false;
      void refetch();
    }
    const changes = new Set<number>();
    const now = serverNow();
    for (const page of pages ?? [])
      for (const row of page.items) {
        for (const point of [Date.parse(row.startAt), Date.parse(row.endAt)])
          if (point > now) changes.add(point);
      }
    let timer: ReturnType<typeof setTimeout> | undefined;
    function arm() {
      const at = serverNow();
      let next = Infinity;
      let elapsed = false;
      for (const point of changes) {
        if (point <= at) {
          changes.delete(point);
          elapsed = true;
        } else if (point < next) next = point;
      }
      if (elapsed) {
        render();
        void refetch();
      }
      if (Number.isFinite(next)) timer = setTimeout(arm, Math.min(2_000_000_000, next - at));
    }
    arm();
    return () => {
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [pages, refetch, showing]);
}
