import { create } from 'zustand';
import { isApiError, type ResponseOf } from '@shop/api-client';
import type { StorefrontRoute } from '@shop/api-client/routes';
import { api, installAuth, revokeUnused } from '@/data/api';
import {
  currentRoute,
  navigate,
  onLoginPage,
  platform,
  showToast,
  storage,
  useLaunchContext,
} from '@/platform';
import { errorMessage } from '@/lib/error-message';

/**
 * The shopper's session (docs/mini/auth.md): silent WeChat sign-in at launch, the phone-number
 * step when the shop requires one, renewal on a 401, and sign-out.
 *
 *   launch ── wx.login ──▶ POST /auth/sessions/wechat-mini
 *                              ├─ signed-in ──────────────────────────────▶ token stored
 *                              └─ phone-required (bindToken, 10 min)
 *                                   ├─ 手机号快速登录 ─▶ POST …/wechat-mini/phone ─▶ token stored
 *                                   └─ 短信验证码 ─────▶ POST …/wechat-oa/phone ───▶ token stored
 *   其他方式 · 密码登录 (any state) ──▶ POST /auth/sessions/password ──▶ token stored
 *                                      (from phone-required: + bindToken, openid linked)
 *
 * Browsing never needs a session (C05): a page shows `<LoginCard>` where signed-in content
 * would be, and an action that needs one calls `requireLogin()` first. Nothing here navigates
 * on its own, except `requireLogin` opening the login page when the shopper must act.
 */

export type Session =
  | { status: 'idle' }
  | { status: 'signing-in'; renewingFor?: string | null }
  | { status: 'signed-in'; token: string }
  | { status: 'phone-required'; bindToken: string }
  | { status: 'failed'; message: string }
  /** Signed out on purpose: no silent sign-in until an action asks for one. */
  | { status: 'signed-out'; cleanupFailed?: boolean };

export const TOKEN_KEY = 'shop.session.token';
/** The account the stored token belongs to (its user id), kept beside it (AUTH-010). */
export const USER_KEY = 'shop.session.user';

export const useSession = create<{ session: Session }>()(() => ({
  session: { status: 'idle' },
}));

type Listener = (session: Session, previous: Session) => void;
const listeners = new Set<Listener>();

/** Called on every change; the query cache uses it to drop a signed-out shopper's data. */
export function onSessionChange(listener: Listener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

// Increment for explicit login/logout intents, not for a transparent renewal.
let operation = 0;
let identity = 0;
const boundaries = new Set<() => void>();
export function onIdentityChange(listener: () => void): () => void {
  boundaries.add(listener);
  return () => boundaries.delete(listener);
}
export function identityStamp(): number {
  return identity;
}
export function currentScope(): string {
  return sessionScope(current());
}

function set(session: Session): void {
  const previous = current();
  if (
    sessionScope(session) !== sessionScope(previous) ||
    (session.status === 'signed-in' &&
      previous.status === 'signed-in' &&
      session.token !== previous.token &&
      !ownerOf(session.token))
  ) {
    identity += 1;
    for (const fn of boundaries) fn();
  }
  useSession.setState({ session });
  for (const listener of listeners) listener(session, previous);
}

function current(): Session {
  return useSession.getState().session;
}

/** The bearer token, or `null` when not signed in. */
export function currentToken(): string | null {
  const session = current();
  return session.status === 'signed-in' ? session.token : null;
}

/**
 * An in-memory form may outlive a silent renewal only for the same known
 * account. A legacy session with no recorded owner is never replayed.
 */
export function sessionScope(session: Session): string {
  if (session.status === 'signed-in') {
    const owner = ownerOf(session.token);
    return owner ? `user:${owner}` : 'legacy';
  }
  if (session.status === 'signing-in' && session.renewingFor) return `user:${session.renewingFor}`;
  return 'guest';
}

/** Whether the shopper is signed in (a hook). */
export function useSignedIn(): boolean {
  return useSession((state) => state.session.status === 'signed-in');
}

/**
 * Which account each token this launch has held belongs to, so a request that met a 401 is
 * replayed only as the account that sent it (AUTH-010). A handful of entries per launch.
 */
const owners = new Map<string, string>();

/** The account `token` was issued to, or `null` when this launch cannot tell. */
function ownerOf(token: string): string | null {
  const known = owners.get(token);
  if (known) return known;
  const stored = readStored();
  return stored?.token === token ? stored.userId : null;
}

// A legacy bearer may finish the original request, never authorize a replay.
// A separately saved user id could be from a different interrupted login.
function readStored(): { token: string; userId: string | null } | null {
  const raw = storage.get(TOKEN_KEY);
  if (!raw) return null;
  if (!raw.startsWith('{')) return { token: raw, userId: null };
  try {
    const value = JSON.parse(raw) as Record<string, unknown>;
    if (
      value['v'] === 2 &&
      typeof value['token'] === 'string' &&
      value['token'] &&
      typeof value['userId'] === 'string' &&
      value['userId']
    )
      return { token: value['token'], userId: value['userId'] };
  } catch {
    /* Interrupted or unknown records are not credentials. */
  }
  return null;
}

/**
 * Tokens issued this launch that have not yet succeeded on a protected route. A 401 for one of them is not an expired session: the server refuses the session it has
 * just issued, and signing in again gets one it refuses the same way. Renewing it signed in
 * again on every 401, about once a second, while each new session refetched the page (#91).
 */
const unproven = new Set<string>();

/** What the last sign-in left to tell the shopper (`takeSignInHint`). */
let signInHint: string | null = null;

function signedIn(token: string, userId: string, hint: string | null = null): void {
  clearSessionNotice();
  signInHint = hint;
  const record = JSON.stringify({ v: 2, token, userId });
  storage.set(TOKEN_KEY, record);
  storage.remove(USER_KEY);
  if (storage.get(TOKEN_KEY) !== record && !forgetStored()) {
    revoke(token);
    set({ status: 'signed-out', cleanupFailed: true });
    throw new Error('无法确认本机登录信息已清除，请在设置中重试');
  }
  unproven.add(token);
  if (userId) owners.set(token, userId);
  set({ status: 'signed-in', token });
}

function forgetStored(): boolean {
  storage.remove(USER_KEY);
  return storage.removeChecked(TOKEN_KEY);
}

type WechatLoginResult = ResponseOf<'auth.miniLogin'>;

function apply(result: WechatLoginResult): void {
  if (result.status === 'signed-in' && result.session) {
    signedIn(result.session.token, result.session.user.id);
  } else if (result.status === 'phone-required' && result.bindToken) {
    set({ status: 'phone-required', bindToken: result.bindToken });
  } else {
    set({ status: 'failed', message: '登录失败，请重试' });
  }
}

function messageOf(error: unknown): string {
  return errorMessage(error, '登录失败，请重试');
}

let inFlight: Promise<void> | null = null;

/** Sign in if not already: a stored token, else `wx.login`. Concurrent calls share one run. */
export function startSession(): Promise<void> {
  inFlight ??= signIn().finally(() => {
    inFlight = null;
  });
  return inFlight;
}

async function signIn(): Promise<void> {
  // A renewal is signing in already (its `wx.login` under way, the stored token forgotten): its
  // answer is this one's, not a second `wx.login` racing it.
  if (renewing) {
    await renewing;
    return;
  }
  const state = current();
  if (state.status === 'signed-in' || state.status === 'phone-required') return;
  if (state.status === 'signed-out' && state.cleanupFailed) return;
  const stored = readStored();
  if (stored) {
    if (stored.userId) owners.set(stored.token, stored.userId);
    set({ status: 'signed-in', token: stored.token });
    return;
  }
  await wechatSignIn();
}

async function wechatSignIn(): Promise<void> {
  const turn = ++operation;
  const pending: Session = { status: 'signing-in' };
  set(pending);
  try {
    const code = await platform.login();
    if (turn !== operation || current() !== pending) return;
    const result = await api.call('auth.miniLogin', { body: { code } });
    finishLogin(turn, pending, result);
  } catch (error) {
    if (turn === operation && current() === pending)
      set({ status: 'failed', message: messageOf(error) });
  }
}

function finishLogin(turn: number, pending: Session, result: WechatLoginResult): void {
  if (turn === operation && current() === pending) {
    apply(result);
    return;
  }
  if (result.session && result.session.token !== currentToken()) revoke(result.session.token);
}

interface Renewal {
  /** The renewed session's token, or `null`: nothing is replayed. */
  token: string | null;
  /** WeChat signed in to another account (or one this launch could not match), and was undone. */
  accountChanged: boolean;
  /** The login page was opened for it; once per renewal, however many requests shared it. */
  sentToLogin?: boolean;
}

let renewing: Promise<Renewal> | null = null;

/**
 * Sign in again with a fresh `wx.login` code after the session's token stopped working. Calls
 * made meanwhile share the one run. Renewal calls only public routes, so it cannot recurse.
 *
 * `wx.login` signs in to whichever account holds this phone's openid, which need not be the one
 * whose session ended: a password sign-in whose link was refused, an openid bound to another
 * account since (AUTH-010). When the account is not the same one — or the ended session's
 * account is unknown (a token stored before AUTH-010) — the new session is not kept: it is
 * revoked, nothing is stored, and the shopper is signed out, so no request runs as the other
 * account and its data never reaches the screen.
 */
function renew(): Promise<Renewal> {
  renewing ??= (async (): Promise<Renewal> => {
    const before = currentToken();
    const turn = operation;
    const owner = before ? ownerOf(before) : null;
    forgetStored();
    const pending: Session = { status: 'signing-in', renewingFor: owner };
    set(pending);
    let result: WechatLoginResult;
    try {
      const code = await platform.login();
      result = await api.call('auth.miniLogin', { body: { code } });
    } catch (error) {
      if (turn === operation && current() === pending)
        set({ status: 'failed', message: messageOf(error) });
      return { token: null, accountChanged: false };
    }
    const session = result.status === 'signed-in' ? result.session : null;
    // A sign-out or explicit login completed while WeChat was answering.
    if (turn !== operation || current() !== pending) {
      if (session && session.token !== currentToken()) revoke(session.token);
      return { token: null, accountChanged: false };
    }
    if (session && (owner === null || session.user.id !== owner)) {
      revoke(session.token);
      set({ status: 'signed-out' });
      return { token: null, accountChanged: true };
    }
    apply(result);
    return { token: currentToken(), accountChanged: false };
  })().finally(() => {
    renewing = null;
  });
  return renewing;
}

/** End a session this client will not use. Best effort: unused, it expires on its own. */
function revoke(token: string): void {
  void revokeUnused(token).catch(() => undefined);
}

/**
 * Renew the session (auth.md「401：续期」): drop the token and sign in again with `wx.login`.
 * The new token, or `null` (phone-required, the renewal failed, or it reached another account
 * and was undone: signed out). For a caller that knows the session just ended (修改密码).
 */
export async function renewSession(): Promise<string | null> {
  return (await renew()).token;
}

/** What the login page says when a renewal reached another account (AUTH-010). */
export const SESSION_ENDED = '登录已过期，请重新登录';

/**
 * Why the login page was opened for the shopper, if the session opened it: the login page shows
 * it as a line of its own until the shopper signs in or leaves. Not a toast: the failed request's
 * caller shows its own error toast about then, and a toast replaces the one before it (on H5 even
 * a `hideLoading` hides it), so a toast here was not reliably seen.
 */
export const useSessionNotice = create<{ notice: string | null }>()(() => ({ notice: null }));

export function clearSessionNotice(): void {
  useSessionNotice.setState({ notice: null });
}

function sendToLogin(renewal: Renewal): void {
  if (renewal.sentToLogin) return;
  renewal.sentToLogin = true;
  useSessionNotice.setState({ notice: SESSION_ENDED });
  // Back to this page once signed in again; without a redirect the login page leaves for 首页.
  // Already there (a call the login page itself made met the 401): the notice is enough, a
  // second login page on top of it is not.
  if (onLoginPage()) return;
  const here = currentRoute();
  // Not awaited: the failed request's 401 reaches its caller meanwhile.
  void navigate({
    route: 'login',
    params: here ? { redirect: JSON.stringify(here) } : {},
  }).catch(() => undefined);
}

/**
 * The transport's renewal hook (`renewing-transport`): the token to send again a request that
 * went out with `sent` and met a 401, or `null` to let the 401 stand. Replays only as the
 * account that sent it (AUTH-010):
 *
 * - `sent` is the session's token (or a renewal is under way): renew, sharing one renewal with
 *   every request that failed alongside; they all get its one answer.
 * - The session moved on meanwhile: its token, if it is the same account's; else `null`.
 * - Not signed in (signed out, or a renewal already ended without a session): `null`, no
 *   second `wx.login`.
 *
 * - `sent` was issued this launch and the server has never honoured it: `null`, no renewal
 *   (`unproven`, #91). The 401 stands and the shopper is signed out.
 *
 * When the renewal reached another account the shopper is signed out and sent to the login
 * page, once, which says「登录已过期，请重新登录」(`useSessionNotice`); the request is not replayed.
 */
export async function renewFor(sent: string): Promise<string | null> {
  if (unproven.has(sent)) return null;
  // Before renewing: the renewal forgets the stored token, and with it a stored token's account.
  const owner = ownerOf(sent);
  let token: string | null;
  if (renewing || currentToken() === sent) {
    const renewal = await renew();
    if (renewal.accountChanged) sendToLogin(renewal);
    token = renewal.token;
  } else {
    token = currentToken();
  }
  if (!token) return null;
  return owner !== null && ownerOf(token) === owner ? token : null;
}

installAuth({
  getToken: currentToken,
  renew: renewFor,
  accepted: (token) => unproven.delete(token),
  onUnauthorized: () => {
    // Renewal already ran (or there was no token to renew): do not loop. The next action that
    // needs a session starts again through `requireLogin`. `signed-out`, not `idle`: nothing is
    // signing in now, and an idle session reads as 登录中… with no 登录 to tap.
    if (current().status === 'signed-in') {
      operation += 1;
      const ok = forgetStored();
      set({ status: 'signed-out', ...(!ok ? { cleanupFailed: true } : {}) });
    }
  },
});

/**
 * Finish a `phone-required` sign-in with the code from the phone-number button. Rejects only
 * when the shopper can act on it (tap again, or switch to SMS): the caller shows why.
 */
export async function bindPhone(phoneCode: string): Promise<void> {
  const state = current();
  if (state.status !== 'phone-required') return;
  const turn = ++operation;
  const pending: Session = { status: 'signing-in' };
  set(pending);
  try {
    finishLogin(
      turn,
      pending,
      await api.call('auth.miniPhoneLogin', {
        body: { bindToken: state.bindToken, phoneCode },
      }),
    );
  } catch (error) {
    if (turn !== operation || current() !== pending) return;
    await afterBindFailure(error, state.bindToken);
  }
}

/**
 * The SMS alternative (auth.md 方式二): the code must be minted with `scene: 'login'`, there
 * being no session yet. Resolves with the seconds before another code may be asked for.
 */
export async function sendLoginSms(phone: string): Promise<number> {
  const result = await api.call('auth.sendSmsCode', { body: { phone, scene: 'login' } });
  return result.resendAfterSec;
}

/**
 * Finish a `phone-required` sign-in with an SMS code. `auth.oaPhoneLogin` completes any parked
 * WeChat sign-in and binds the mini-program openid, so the next launch is silent; do not use
 * `auth.smsLogin`, which would not bind it (auth.md).
 */
export async function bindPhoneWithSms(phone: string, code: string): Promise<void> {
  const state = current();
  if (state.status !== 'phone-required') return;
  const turn = ++operation;
  const pending: Session = { status: 'signing-in' };
  set(pending);
  try {
    finishLogin(
      turn,
      pending,
      await api.call('auth.oaPhoneLogin', { body: { bindToken: state.bindToken, phone, code } }),
    );
  } catch (error) {
    if (turn !== operation || current() !== pending) return;
    await afterBindFailure(error, state.bindToken);
  }
}

/** A password login refused only for its `bindToken`; the password itself was right. */
// Standalone SMS establishes an account session. A pending WeChat bind uses
// the separate path above even if both mechanisms are enabled.
export async function loginWithSms(phone: string, code: string): Promise<void> {
  const state = current();
  if (state.status === 'phone-required') return bindPhoneWithSms(phone, code);
  if (state.status !== 'failed' && state.status !== 'signed-out') return;
  const turn = ++operation;
  try {
    const result = await api.call('auth.smsLogin', { body: { phone, code } });
    if (turn !== operation || state !== current()) {
      if (result.token !== currentToken()) revoke(result.token);
      return;
    }
    signedIn(result.token, result.user.id);
  } catch (error) {
    if (turn === operation && state === current()) throw error;
  }
}

const LINK_REFUSED = new Set(['AUTH_WECHAT_BIND_EXPIRED', 'AUTH_WECHAT_ALREADY_BOUND']);

/**
 * What the shopper is told after a password sign-in whose link was refused because this phone's
 * WeChat already belongs to another account (or this account to another WeChat): the next
 * launch signs in silently to that other account, so this one takes 密码登录 again. Not said for
 * an expired `bindToken`: nothing is bound yet, and the next launch asks again.
 */
export const LINK_REFUSED_HINT = '此微信已关联其他账号，本账号需用密码登录';

/**
 * The hint the last sign-in left for the shopper, once (then `null`). The login page shows it
 * after it has left for the page the shopper was going to: shown on the login page it would go
 * with the page, and shown during the navigation WeChat may drop it.
 */
export function takeSignInHint(): string | null {
  const hint = signInHint;
  signInHint = null;
  return hint;
}

/**
 * 密码登录 (the login page's 其他方式, auth.md「密码登录」). Signs in to the account the
 * password belongs to. From a parked `phone-required` sign-in the `bindToken` goes along, and the
 * server links the mini-program openid to that account once the password is right (AUTH-009), so
 * the next `wx.login` renewal signs in to the same account. When the link is refused — the token
 * expired (`AUTH_WECHAT_BIND_EXPIRED`) or the openid or the account's mini slot is taken
 * (`AUTH_WECHAT_ALREADY_BOUND`) — the password was right, so it signs in once more without the
 * token, linking nothing, rather than stranding the shopper on the login page. Other failures
 * (wrong password, too many attempts…) reject with the server's error and leave the session as
 * it was.
 */
export async function signInWithPassword(account: string, password: string): Promise<void> {
  const state = current();
  const turn = ++operation;
  const bindToken = state.status === 'phone-required' ? state.bindToken : undefined;
  let result: ResponseOf<'auth.passwordLogin'>;
  let hint: string | null = null;
  try {
    result = await api.call('auth.passwordLogin', {
      body: bindToken ? { account, password, bindToken } : { account, password },
    });
  } catch (error) {
    if (turn !== operation || current() !== state) return;
    if (!bindToken || !isApiError(error) || !LINK_REFUSED.has(error.code)) throw error;
    result = await api.call('auth.passwordLogin', { body: { account, password } });
    if (error.code === 'AUTH_WECHAT_ALREADY_BOUND') hint = LINK_REFUSED_HINT;
  }
  if (turn !== operation || current() !== state) {
    if (currentToken() !== result.token) revoke(result.token);
    return;
  }
  signedIn(result.token, result.user.id, hint);
}

/** Codes after which the parked sign-in is still good and the shopper can try again. */
const RETRYABLE = new Set([
  'AUTH_WECHAT_CODE_INVALID',
  'AUTH_WECHAT_UNAVAILABLE',
  'AUTH_SMS_CODE_INVALID',
  'AUTH_SMS_CODE_ATTEMPTS_EXCEEDED',
  'AUTH_WECHAT_ALREADY_BOUND',
]);

/** What a failed bind leaves behind (AUTH-007: most failures keep the bindToken). */
async function afterBindFailure(error: unknown, bindToken: string): Promise<void> {
  if (isApiError(error) && error.code === 'AUTH_WECHAT_BIND_EXPIRED') {
    // The parked sign-in timed out: start over with a fresh wx.login code.
    await wechatSignIn();
    return;
  }
  if (
    isApiError(error) &&
    (RETRYABLE.has(error.code) ||
      error.status === 0 ||
      error.status === 400 ||
      error.status === 422)
  ) {
    set({ status: 'phone-required', bindToken });
    throw error;
  }
  set({ status: 'failed', message: messageOf(error) });
}

/**
 * Before an action that needs a session (加入购物车, 立即购买, 领券…). Resolves `true` when
 * signed in, silently signing in first if it can. Otherwise, when the shopper must act (bind a
 * phone number), opens the login page, which comes back to `redirect` afterwards, and resolves
 * `false`: the caller stops there.
 */
export async function requireLogin(redirect?: StorefrontRoute): Promise<boolean> {
  if (useLaunchContext.getState().isTimelineSinglePage) {
    // 朋友圈单页 (C10): no login there; WeChat's bottom bar offers 「前往小程序」.
    showToast('请前往小程序使用完整服务');
    return false;
  }
  const before = current().status;
  if (before !== 'signed-in' && before !== 'phone-required') await startSession();
  if (current().status === 'signed-in') return true;
  await navigate({
    route: 'login',
    params: redirect ? { redirect: JSON.stringify(redirect) } : {},
  });
  return false;
}

/**
 * Sign out (auth.md「退出」): revoke the token on the server, forget it here. `everywhere`
 * revokes every device's session. Keep the local login for retry if revocation is not confirmed.
 */
export async function logout({ everywhere = false }: { everywhere?: boolean } = {}): Promise<void> {
  const turn = ++operation;
  const before = currentToken();
  if (everywhere) {
    if (!before) throw new Error('请先登录后重试');
    // Unlike a local logout this cannot succeed offline.
    await api.call('auth.logoutEverywhere');
  } else if (before) {
    try {
      await api.call('auth.logout');
    } catch {
      // Still sign out on this device.
    }
  }
  if (turn !== operation) return;
  const active = currentToken();
  if (
    active &&
    active !== before &&
    (!before || !ownerOf(before) || ownerOf(active) !== ownerOf(before))
  )
    return;
  const ok = forgetStored();
  clearSessionNotice();
  signInHint = null;
  set({ status: 'signed-out', ...(!ok ? { cleanupFailed: true } : {}) });
  if (!ok) throw new Error('本机登录信息未能清除，请重试');
}
