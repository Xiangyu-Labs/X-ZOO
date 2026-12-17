import type { ApiConfig } from './config';

export const SESSION_CHANGE = 'shop.admin.session-change';
const ADMIN_LOCK = 'shop.admin.session-cookie';
let localGeneration = 0;
let refreshedAt = 0;
let refreshing = false;

export function sessionGeneration(): string {
  try {
    return String(localGeneration) + ':' + window.localStorage.getItem(SESSION_CHANGE);
  } catch {
    return String(localGeneration);
  }
}

function changed() {
  localGeneration += 1;
  refreshedAt = 0;
  try {
    window.localStorage.setItem(SESSION_CHANGE, crypto.randomUUID());
  } catch {
    /* Storage unavailable: this tab still invalidates old replies. */
  }
}

export function checkGeneration(generation: string): void {
  if (generation !== sessionGeneration()) throw new DOMException('会话已切换', 'AbortError');
}

/** All cookie writers share one origin-wide lock, including different tabs.
 * Never request renewal in browsers that cannot serialize it. */
export async function sessionRequest(
  config: Readonly<ApiConfig>,
  route: string,
  url: string,
  init: RequestInit,
  generation: string,
): Promise<Response> {
  const changes = route === 'auth.adminLogin' || route === 'auth.adminLogout';
  const identity = route === 'auth.adminMe';
  const locks = typeof navigator === 'undefined' ? undefined : navigator.locks;
  const send = async () => {
    checkGeneration(generation);
    const response = await config.fetch(
      url,
      identity && locks ? { ...init, headers: { ...init.headers, 'x-admin-renew': '1' } } : init,
    );
    if (changes && response.ok) changed();
    else if (identity && response.ok) refreshedAt = Date.now();
    return response;
  };
  const response =
    locks && (changes || identity) ? await locks.request(ADMIN_LOCK, send) : await send();
  if (!changes) checkGeneration(generation);
  // The server cookie has one extra day beyond its idle TTL. Refresh at most
  // twice a day on genuine activity, including a long-lived tab without focus changes.
  if (
    locks &&
    !changes &&
    !identity &&
    response.ok &&
    response.headers.get('x-admin-remembered') === '1' &&
    !refreshing &&
    Date.now() - refreshedAt >= 12 * 60 * 60 * 1000
  ) {
    refreshing = true;
    void locks
      .request(ADMIN_LOCK, async () => {
        checkGeneration(generation);
        const refreshed = await config.fetch(config.baseUrl + '/admin-api/auth/me', {
          credentials: 'include',
          cache: 'no-store',
          headers: { 'x-admin-renew': '1' },
          signal: AbortSignal.timeout(10_000),
        });
        if (refreshed.ok) refreshedAt = Date.now();
        await refreshed.body?.cancel();
      })
      .catch(() => undefined)
      .finally(() => {
        refreshing = false;
      });
  }
  return response;
}
