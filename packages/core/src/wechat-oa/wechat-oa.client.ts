import type { Ctx } from '../kernel/context';
import { DomainError } from '../kernel/errors';
import { getWechatClient, wechatRefusal, type WechatCall, type WechatCoreClient } from '../wechat';
import type { WechatMenuButton } from './wechat-oa.repo';

/**
 * The Official Account management endpoints, on top of the `wechat` domain's
 * client.
 *
 * That client owns the transport: the token cache, the cross-process single
 * flight, the `40001 → drop the token and retry once` rule and the TLS
 * defaults. Everything here goes through `client.call('oa', …)` — or
 * `client.upload('oa', …)` for the multipart material endpoints — so none of
 * that is re-implemented and this file never calls `fetch`.
 *
 * Every function raises `WECHAT_OA_API_FAILED` with WeChat's own `errcode` in
 * `details` and in the message (「发布菜单失败：…（错误码 40164）」). That number is
 * the only thing that makes a failed menu publish diagnosable, so it is never
 * swallowed into a bare 操作失败. Provider diagnostics are not logged: the
 * message is what a toast and `publish_error` show
 * (AGENTS rule 1).
 */

interface Envelope {
  errcode?: number;
  errmsg?: string;
}

/** Throws unless WeChat said `errcode: 0` (or said nothing, which also means yes). */
export function expectOk<T extends Envelope>(ctx: Pick<Ctx, 'logger'>, result: T, what: string): T {
  const errcode = result.errcode ?? 0;
  if (errcode !== 0) {
    ctx.logger.warn({ what, errcode }, 'wechat oa call refused');
    throw new DomainError('WECHAT_OA_API_FAILED', {
      message: wechatRefusal(`${what}失败`, errcode),
      details: { errcode },
    });
  }
  return result;
}

async function oaCall<T extends Envelope>(
  ctx: Ctx,
  req: WechatCall,
  what: string,
  client: WechatCoreClient = getWechatClient(ctx),
): Promise<T> {
  const result = await client.call<T>('oa', req);
  return expectOk(ctx, result, what);
}

// ---------------------------------------------------------------------------
// menu
// ---------------------------------------------------------------------------

export function confirmMenuReceipt(ctx: Pick<Ctx, 'logger'>, result: unknown): void {
  if (
    typeof result !== 'object' ||
    result === null ||
    Array.isArray(result) ||
    !Number.isSafeInteger((result as Envelope).errcode)
  )
    throw new DomainError('WECHAT_OA_MENU_UNCONFIRMED');
  expectOk(ctx, result as Envelope, '发布菜单');
}

export async function publishMenu(
  ctx: Ctx,
  client: WechatCoreClient,
  buttons: WechatMenuButton[],
  onSubmission: (submitted: boolean) => void,
): Promise<void> {
  const receipt = await client.call<unknown>(
    'oa',
    { method: 'POST', path: '/cgi-bin/menu/create', body: { button: buttons } },
    onSubmission,
  );
  confirmMenuReceipt(ctx, receipt);
}

/** Compare only effective actions, not decoration added by the provider. */
function actions(buttons: WechatMenuButton[]): unknown[] {
  return buttons.map((b) =>
    b.sub_button?.length
      ? [b.name, actions(b.sub_button)]
      : [b.name, b.type, b.url, b.key, b.appid, b.pagepath],
  );
}

export async function remoteMenuMatches(
  ctx: Ctx,
  client: WechatCoreClient,
  buttons: WechatMenuButton[],
): Promise<boolean> {
  try {
    const result = expectOk(
      ctx,
      await client.call<Envelope & { menu?: { button?: WechatMenuButton[] } }>('oa', {
        method: 'GET',
        path: '/cgi-bin/menu/get',
      }),
      '核对菜单',
    );
    const actual = result.menu?.button;
    if (!Array.isArray(actual)) throw new DomainError('WECHAT_OA_MENU_UNCONFIRMED');
    return JSON.stringify(actions(actual)) === JSON.stringify(actions(buttons));
  } catch (error) {
    // 46003 is a definite "menu does not exist", unlike a transport failure.
    if (
      error instanceof DomainError &&
      (error.details as { errcode?: number } | undefined)?.errcode === 46003
    )
      return false;
    throw error;
  }
}

export async function deleteRemoteMenu(ctx: Ctx): Promise<void> {
  await oaCall(ctx, { method: 'GET', path: '/cgi-bin/menu/delete' }, '删除菜单');
}

// ---------------------------------------------------------------------------
// QR codes
// ---------------------------------------------------------------------------

export interface RemoteQrcode {
  ticket: string;
  /** Seconds; `0` for a permanent code. */
  expireSeconds: number;
  url: string;
}

/**
 * Asks WeChat for a channel QR code.
 *
 * The scene is always sent as a **string** (`QR_LIMIT_STR_SCENE` /
 * `QR_STR_SCENE`). WeChat's numeric scene ids are capped at 100 000 permanent
 * codes and force the shop to keep a counter; a string scene is what the
 * `wechat_qrcodes.scene` column already is.
 */
export async function createQrcode(
  ctx: Ctx,
  args: { scene: string; expireSeconds: number },
): Promise<RemoteQrcode> {
  const permanent = args.expireSeconds <= 0;
  const result = await oaCall<
    Envelope & { ticket?: string; expire_seconds?: number; url?: string }
  >(
    ctx,
    {
      method: 'POST',
      path: '/cgi-bin/qrcode/create',
      body: {
        ...(permanent ? {} : { expire_seconds: args.expireSeconds }),
        action_name: permanent ? 'QR_LIMIT_STR_SCENE' : 'QR_STR_SCENE',
        action_info: { scene: { scene_str: args.scene } },
      },
    },
    '生成渠道二维码',
  );
  if (!result.ticket) {
    throw new DomainError('WECHAT_OA_API_FAILED', {
      message: '微信没有返回二维码 ticket',
      details: { errcode: 0, errmsg: 'missing ticket' },
    });
  }
  return {
    ticket: result.ticket,
    expireSeconds: result.expire_seconds ?? 0,
    url: result.url ?? '',
  };
}

/** The scannable image for a ticket. Public, no token — WeChat serves it to anyone. */
export function qrcodeImageUrl(ticket: string): string {
  return `https://mp.weixin.qq.com/cgi-bin/showqrcode?ticket=${encodeURIComponent(ticket)}`;
}

// ---------------------------------------------------------------------------
// media
// ---------------------------------------------------------------------------

export interface UploadedMedium {
  mediaId: string;
  url: string | null;
}

/**
 * Uploads bytes we already hold to WeChat, through the client's `upload` — so a
 * stale token here is dropped and retried once like every other WeChat call,
 * instead of surfacing as `WECHAT_OA_API_FAILED 40001`.
 */
export async function uploadMedium(
  ctx: Ctx,
  client: WechatCoreClient,
  args: {
    kind: 'image' | 'voice' | 'video' | 'thumb';
    bytes: Uint8Array;
    filename: string;
    contentType: string;
    isPermanent: boolean;
  },
): Promise<UploadedMedium> {
  const parsed = await client.upload<
    Envelope & { media_id?: string; url?: string; thumb_media_id?: string }
  >('oa', {
    path: args.isPermanent ? '/cgi-bin/material/add_material' : '/cgi-bin/media/upload',
    query: { type: args.kind },
    field: 'media',
    bytes: args.bytes,
    filename: args.filename,
    contentType: args.contentType,
  });
  expectOk(ctx, parsed, '上传素材');

  const mediaId = parsed.media_id ?? parsed.thumb_media_id;
  if (!mediaId) {
    throw new DomainError('WECHAT_OA_API_FAILED', {
      message: '微信没有返回素材 ID',
      details: { errcode: 0, errmsg: 'missing media_id' },
    });
  }
  return { mediaId, url: parsed.url ?? null };
}

export async function deleteRemoteMedium(
  ctx: Ctx,
  client: WechatCoreClient,
  mediaId: string,
): Promise<void> {
  await oaCall(
    ctx,
    { method: 'POST', path: '/cgi-bin/material/del_material', body: { media_id: mediaId } },
    '删除素材',
    client,
  );
}

export interface RemoteMaterial {
  mediaId: string;
  url: string | null;
  updateTime: number | null;
}

/** One page of permanent material of one kind. WeChat caps `count` at 20. */
export async function listRemoteMaterial(
  ctx: Ctx,
  client: WechatCoreClient,
  args: { kind: 'image' | 'voice' | 'video' | 'news'; offset: number; count: number },
): Promise<{ items: RemoteMaterial[]; total: number | null }> {
  const result = await oaCall<
    Envelope & {
      total_count?: number;
      item_count?: number;
      item?: { media_id?: string; url?: string; update_time?: number }[];
    }
  >(
    ctx,
    {
      method: 'POST',
      path: '/cgi-bin/material/batchget_material',
      body: { type: args.kind, offset: args.offset, count: Math.min(args.count, 20) },
    },
    '读取素材列表',
    client,
  );
  return parseMaterialPage(result, args.offset, args.count);
}

/** Useful additions survive an incomplete response. Null total forbids inference of absence. */
export function parseMaterialPage(
  result: {
    total_count?: number;
    item_count?: number;
    item?: { media_id?: string; url?: string; update_time?: number }[];
  },
  offset: number,
  count: number,
): { items: RemoteMaterial[]; total: number | null } {
  const raw = Array.isArray(result.item) ? result.item : [];
  const items = raw.slice(0, count).flatMap((entry) => {
    const mediaId = entry?.media_id;
    if (typeof mediaId !== 'string' || !mediaId.trim() || mediaId.length > 128) return [];
    return [
      {
        mediaId,
        url: typeof entry.url === 'string' ? entry.url : null,
        updateTime: typeof entry.update_time === 'number' ? entry.update_time : null,
      },
    ];
  });
  const total = result.total_count;
  const complete =
    Array.isArray(result.item) &&
    total !== undefined &&
    Number.isSafeInteger(total) &&
    total >= offset &&
    total <= 2147483647 &&
    result.item_count === raw.length &&
    items.length === raw.length &&
    items.length === Math.min(total - offset, count);
  return { items, total: complete ? total : null };
}

// ---------------------------------------------------------------------------
// jsapi ticket
// ---------------------------------------------------------------------------

const TICKET_TTL_MARGIN_SECONDS = 300;

/**
 * The JS-SDK ticket, cached in Redis the way the access token is.
 *
 * WeChat rate-limits the ticket endpoint hard, and every page view of an H5
 * storefront asks for a signature. Without the cache a busy morning exhausts
 * the quota and every page loses `wx.chooseWXPay` — which is the payment
 * button.
 *
 * The cache is cold exactly when it matters: a deploy, a restart, or the two
 * hours running out mid-morning. At that moment every request in flight misses
 * together, so the refresh is shared in-process — the first caller fetches and
 * the rest await the same promise. There is deliberately no cross-process lock,
 * as there is for the access token: issuing a ticket does not invalidate the
 * last one, so a second process refreshing at the same moment costs one extra
 * call, while a lock would cost every request in this process a stall.
 */
export async function jsapiTicket(ctx: Ctx, appId: string): Promise<string> {
  const key = jsapiTicketCacheKey(appId);
  const cached = await ctx.redis.get(key);
  if (cached) return cached;

  const existing = ticketFlight.get(key);
  if (existing) return existing;

  const promise = fetchTicket(ctx, key);
  ticketFlight.set(key, promise);
  try {
    return await promise;
  } finally {
    ticketFlight.delete(key);
  }
}

/**
 * In-process single flight, keyed by cache key. Module-level for the same
 * reason the token's is: two `Ctx` objects in one process are still one process
 * as far as WeChat's quota is concerned.
 */
const ticketFlight = new Map<string, Promise<string>>();

/** Test helper. Never call this from app code. */
export function resetJsapiTicketFlight(): void {
  ticketFlight.clear();
}

async function fetchTicket(ctx: Ctx, key: string): Promise<string> {
  const result = await oaCall<Envelope & { ticket?: string; expires_in?: number }>(
    ctx,
    { method: 'GET', path: '/cgi-bin/ticket/getticket', query: { type: 'jsapi' } },
    '获取 JS-SDK ticket',
  );
  if (!result.ticket) {
    throw new DomainError('WECHAT_OA_API_FAILED', {
      message: '微信没有返回 jsapi_ticket',
      details: { errcode: 0, errmsg: 'missing ticket' },
    });
  }
  const ttl = Math.max(60, (result.expires_in ?? 7200) - TICKET_TTL_MARGIN_SECONDS);
  await ctx.redis.set(key, result.ticket, 'EX', ttl);
  return result.ticket;
}

/** The Redis key the ticket is cached under, for tests and for the admin's 诊断 view. */
export function jsapiTicketCacheKey(appId: string): string {
  return `wechat:jsapi-ticket:${appId}`;
}
