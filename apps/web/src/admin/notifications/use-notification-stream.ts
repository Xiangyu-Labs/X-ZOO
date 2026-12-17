'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  notificationAdminInboxList,
  notificationAdminMarkAllRead,
  notificationAdminMarkRead,
} from '@shop/contracts/notification/notification.admin.contract';
import type { NotificationMessage } from '@shop/contracts/notification/schemas';

import { callRoute } from '../api';
import { adminNotification, type AdminNotification, type StreamStatus } from './types';

export interface NotificationStreamOptions {
  /** Set `false` to keep the stream closed (e.g. while signed out). */
  enabled?: boolean | undefined;
  /** How many notifications to keep in memory. Default 50. */
  limit?: number | undefined;
  /** First backoff step in ms. Default 1000, doubling up to `maxDelay`. */
  baseDelay?: number | undefined;
  maxDelay?: number | undefined;
  /**
   * Consecutive failures *without ever connecting* before the hook goes
   * dormant. Default 5 — that is the "tolerate a 404 for now" behaviour: the
   * endpoint does not exist during Phase 0, so stop hammering it.
   */
  coldFailureLimit?: number | undefined;
  /**
   * Read the durable inbox on mount and after every reconnect, and send
   * mark-read to the server. Default `true`; the kit demo turns it off.
   */
  syncInbox?: boolean | undefined;
}

export interface NotificationStream {
  notifications: AdminNotification[];
  unreadCount: number;
  status: StreamStatus;
  markRead: (id: string) => void;
  markAllRead: () => void;
  /** Force an immediate reconnect after the hook went dormant. */
  reconnect: () => void;
  sync: () => void;
}

interface Inbox {
  notifications: AdminNotification[];
  readIds: ReadonlySet<string>;
  // The server total is independent of the bounded display window.
  unreadCount: number;
}

/**
 * The header bell's state: the durable inbox, plus live pushes over SSE.
 *
 * - **Seeded from the inbox**. On mount, and again whenever the
 *   stream re-opens after a drop, the hook reads the unread rows
 *   (`GET /admin-api/notifications?unreadOnly=true`) and its total. A
 *   notification written while the operator was on another tab, or before they
 *   signed in, is therefore on the bell when they arrive.
 * - **Pushes are named events.** The server writes `event: notification`,
 *   which reaches `addEventListener('notification')` and never `onmessage`
 *   (the listener the hook used to set, so the bell dropped every push). The
 *   push carries the inbox row's id, so a row that is both seeded and pushed
 *   shows once.
 * - **Reading is a server write.** `markRead` / `markAllRead` update the badge
 *   at once and call the inbox routes; the next load agrees.
 *
 * The connection is a raw `EventSource` rather than `callRoute` because SSE is
 * a long-lived stream, not a request/response: it carries no contract body and
 * cannot be modelled by a `RouteDef`. Everything else goes through `callRoute`.
 */
export function useNotificationStream(
  url: string,
  options: NotificationStreamOptions = {},
): NotificationStream {
  const {
    enabled = true,
    limit = 50,
    baseDelay = 1000,
    maxDelay = 30_000,
    coldFailureLimit = 5,
    syncInbox = true,
  } = options;

  const [inbox, setInbox] = useState<Inbox>(() => ({
    notifications: [],
    readIds: new Set(),
    unreadCount: 0,
  }));
  // EventSource and read responses can be delivered in the same render.
  // Update one snapshot so removing a visible row never removes its unread count.
  const latest = useRef(inbox);
  const replace = useCallback((next: Inbox) => {
    latest.current = next;
    setInbox(next);
  }, []);
  const revision = useRef(0);
  const readAllEpoch = useRef(0);
  const writes = useRef(0);
  const needsSync = useRef(false);
  const refresh = useRef<(() => Promise<void>) | null>(null);
  const [status, setStatus] = useState<StreamStatus>('connecting');
  const [generation, setGeneration] = useState(0);

  const sourceRef = useRef<EventSource | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (!enabled || typeof window === 'undefined' || typeof EventSource === 'undefined') {
      return;
    }

    let disposed = false;
    let attempt = 0;
    let everOpened = false;

    const clearTimer = (): void => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };

    let reading = false;
    const seed = async (): Promise<void> => {
      if (!syncInbox) return;
      if (writes.current || reading) {
        needsSync.current = true;
        return;
      }
      const started = revision.current;
      reading = true;
      needsSync.current = false;
      try {
        const page = await callRoute(notificationAdminInboxList, {
          query: { page: 1, pageSize: Math.min(limit, 100), unreadOnly: 'true' },
        });
        if (disposed) return;
        if (revision.current !== started) {
          // A push or mark-read occurred while this page was in flight.
          // Never overwrite newer state with a stale count.
          needsSync.current = true;
          return;
        }
        const seeded = page.items.map(fromInbox);
        const known = new Set(seeded.map((item) => item.id));
        const retained = latest.current.notifications.filter((item) => !known.has(item.id));
        const newest = (a: AdminNotification, b: AdminNotification) =>
          Date.parse(b.createdAt) - Date.parse(a.createdAt);
        // Unread rows have priority over the retained local history.
        const notifications = [...seeded.sort(newest), ...retained.sort(newest)].slice(0, limit);
        replace({
          notifications,
          unreadCount: page.total,
          readIds: new Set(
            notifications.filter((item) => !known.has(item.id)).map((item) => item.id),
          ),
        });
      } catch {
        // The bell is a convenience: a failed read leaves whatever it shows,
        // and the next reconnect tries again. A 401 is handled by `callRoute`.
      } finally {
        reading = false;
        if (!disposed && needsSync.current && !writes.current) void seed();
      }
    };

    const connect = (): void => {
      if (disposed) return;
      setStatus('connecting');

      const source = new EventSource(url, { withCredentials: true });
      sourceRef.current = source;

      source.onopen = () => {
        if (disposed) return;
        // A write can fall between the first snapshot and the subscription.
        if (source !== sourceRef.current) return;
        void seed();
        everOpened = true;
        attempt = 0;
        setStatus('open');
      };

      source.addEventListener('notification', (event: MessageEvent<string>) => {
        if (disposed || source !== sourceRef.current) return;
        const parsed = parseEvent(event.data);
        const current = latest.current;
        if (!parsed || current.notifications.some((item) => item.id === parsed.id)) return;
        revision.current += 1;
        const notifications = [parsed, ...current.notifications].slice(0, limit);
        replace({
          notifications,
          unreadCount: current.unreadCount + 1,
          readIds: new Set(
            notifications.filter((item) => current.readIds.has(item.id)).map((item) => item.id),
          ),
        });
      });

      source.onerror = () => {
        source.close();
        sourceRef.current = null;
        if (disposed) return;

        attempt += 1;
        // `EventSource` hides the HTTP status, so "never opened, keeps failing"
        // is the only signal that the endpoint isn't there yet.
        if (!everOpened && attempt >= coldFailureLimit) {
          setStatus('unavailable');
          return;
        }
        setStatus('connecting');
        const delay = Math.min(maxDelay, baseDelay * 2 ** (attempt - 1));
        const jittered = delay * (0.5 + Math.random() * 0.5);
        clearTimer();
        timerRef.current = setTimeout(connect, jittered);
      };
    };

    refresh.current = seed;
    const resume = () => {
      if (document.visibilityState === 'visible') void seed();
    };
    document.addEventListener('visibilitychange', resume);
    void seed();
    connect();

    return () => {
      disposed = true;
      refresh.current = null;
      document.removeEventListener('visibilitychange', resume);
      clearTimer();
      sourceRef.current?.close();
      sourceRef.current = null;
    };
  }, [url, enabled, limit, baseDelay, maxDelay, coldFailureLimit, syncInbox, generation, replace]);

  const mark = useCallback(
    (id?: string) => {
      const current = latest.current;
      if (
        id !== undefined &&
        (current.readIds.has(id) || !current.notifications.some((item) => item.id === id))
      )
        return;
      const all = id === undefined;
      if (all) readAllEpoch.current += 1;
      const epoch = readAllEpoch.current;
      revision.current += 1;
      replace({
        notifications: current.notifications,
        unreadCount: all ? 0 : Math.max(0, current.unreadCount - 1),
        readIds: all
          ? new Set(current.notifications.map((item) => item.id))
          : new Set(current.readIds).add(id),
      });
      if (!syncInbox) return;
      writes.current += 1;
      const mutation = all
        ? callRoute(notificationAdminMarkAllRead, { body: {} })
        : callRoute(notificationAdminMarkRead, { params: { id }, body: {} });
      void mutation
        .then(({ marked }) => {
          if (
            marked === 0 ||
            all ||
            current.unreadCount > current.notifications.length - current.readIds.size
          )
            needsSync.current = true;
        })
        .catch(() => {
          // Roll back even if the correcting read cannot reach the server.
          // A later mark-all supersedes this optimistic single-row change.
          if (epoch === readAllEpoch.current) {
            const now = latest.current;
            const ids = new Set(now.readIds);
            if (all) {
              for (const item of current.notifications)
                if (!current.readIds.has(item.id)) ids.delete(item.id);
            } else ids.delete(id);
            replace({
              ...now,
              readIds: ids,
              unreadCount: now.unreadCount + (all ? current.unreadCount : 1),
            });
          }
          needsSync.current = true;
        })
        .finally(() => {
          writes.current -= 1;
          if (writes.current === 0 && needsSync.current) void refresh.current?.();
        });
    },
    [replace, syncInbox],
  );
  const markRead = useCallback((id: string) => mark(id), [mark]);
  const markAllRead = useCallback(() => mark(), [mark]);

  const reconnect = useCallback(() => setGeneration((n) => n + 1), []);

  const { notifications, unreadCount } = inbox;
  const sync = useCallback(() => {
    void refresh.current?.();
  }, []);
  return { notifications, unreadCount, status, markRead, markAllRead, reconnect, sync };
}

function parseEvent(raw: string): AdminNotification | null {
  try {
    const parsed = adminNotification.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** An inbox row in the shape the bell renders; the same shape the push carries. */
function fromInbox(message: NotificationMessage): AdminNotification {
  const link = message.data?.['link'];
  return {
    id: message.id,
    type: message.code ?? 'broadcast',
    title: message.title,
    body: message.content,
    ...(typeof link === 'string' && link !== '' ? { link } : {}),
    createdAt: message.createdAt,
  };
}
