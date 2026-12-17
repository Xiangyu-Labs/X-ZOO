import { menuActionProblems } from '@shop/contracts/wechat-oa/schemas';
import { randomUUID } from 'node:crypto';
import { setTimeout as pause } from 'node:timers/promises';
import type {
  WechatMenu,
  WechatMenuButtonShape,
  WechatMenuForm,
} from '@shop/contracts/wechat-oa/schemas';
import { requirePermission } from '../auth/rbac';
import { requireAdminId, type Ctx } from '../kernel/context';
import type { MenuPublishConfirmation } from '@shop/contracts/wechat-oa/wechat-oa.menu.contract';
import { summaryOf, UNEXPLAINED } from '../kernel/error-summary';
import { DomainError } from '../kernel/errors';
import { fromId, toId } from '../kernel/ids';
import { createWechatClient, wechatConfig, wechatErrcodeHint } from '../wechat';
import { publishMenu as publishRemoteMenu, remoteMenuMatches } from './wechat-oa.client';
import { wechatOaConfig } from '../system';
import { wechatOaPermissions } from './permissions';
import * as repo from './wechat-oa.repo';

/**
 * The bottom menu, as a draft-and-publish pair.
 *
 * A menu POSTed to WeChat on save would make "what is live" and "what is in the
 * box" the same thing, and a half-finished edit would reach every follower. So
 * a menu is a row, editing it changes nothing anyone sees, and `publish` is the
 * moment it goes live — recorded on the row as `published_at`, with WeChat's
 * own complaint kept in `publish_error` when it refuses, and what staff read
 * about it, in Chinese, in `publish_error_summary`.
 */

interface Paged<T> {
  items: T[];
  total: number;
  page: number;
  pageSize: number;
}

/**
 * The structural rules WeChat enforces, enforced here first.
 *
 * Sending an invalid tree costs a round trip and comes back as
 * `40017 invalid button type` with no indication of *which* button — so the
 * check runs locally and names the path. The rules are WeChat's, not ours:
 * three top-level buttons, five children, a parent has no action, a `view`
 * needs a URL, a `click` needs a key, a `miniprogram` needs both an appid and
 * a page.
 */
export function validateMenuTree(buttons: readonly WechatMenuButtonShape[]): void {
  if (buttons.length === 0 || buttons.length > 3) {
    throw new DomainError('WECHAT_OA_MENU_INVALID', {
      message: '一级菜单需要 1 到 3 个按钮',
    });
  }
  buttons.forEach((button, index) => validateButton(button, `${index + 1}`, true));
}

function validateButton(button: WechatMenuButtonShape, path: string, top: boolean): void {
  const issue = menuActionProblems(button, top)[0];
  if (issue)
    throw new DomainError('WECHAT_OA_MENU_INVALID', { message: `菜单「${path}」${issue}` });
  button.sub_button?.forEach((child, index) =>
    validateButton(child, `${path}-${index + 1}`, false),
  );
}

export async function list(
  ctx: Ctx,
  query: { page: number; pageSize: number },
): Promise<Paged<WechatMenu>> {
  requirePermission(ctx, wechatOaPermissions['menu:read']);
  const appId = (await ctx.config.get(wechatConfig)).oaAppId.trim();
  const { rows, total } = await repo.listMenus(ctx.db, {
    appId,
    offset: (query.page - 1) * query.pageSize,
    limit: query.pageSize,
  });
  const active = await repo.activeReceipts(
    ctx.db,
    rows.map((r) => r.id),
  );
  return {
    items: rows.map((row) => toMenu(ctx, row, appId, active)),
    total,
    page: query.page,
    pageSize: query.pageSize,
  };
}

/** The live menu, or `null` when nothing has been published yet. */
export async function current(ctx: Ctx): Promise<WechatMenu | null> {
  requirePermission(ctx, wechatOaPermissions['menu:read']);
  const appId = (await ctx.config.get(wechatConfig)).oaAppId.trim();
  const active = await repo.findActiveMenu(ctx.db, appId);
  return active ? snapshot(ctx, active.row, active.receipt) : null;
}

export async function create(ctx: Ctx, body: WechatMenuForm): Promise<WechatMenu> {
  requirePermission(ctx, wechatOaPermissions['menu:write']);
  validateMenuTree(body.buttons);
  const row = await repo.insertMenu(ctx.db, { name: body.name, buttons: [...body.buttons] });
  return view(ctx, row);
}

export async function update(
  ctx: Ctx,
  params: { id: string; version: number },
  body: WechatMenuForm,
): Promise<WechatMenu> {
  requirePermission(ctx, wechatOaPermissions['menu:write']);
  validateMenuTree(body.buttons);
  const id = fromId(params.id);
  const { affected } = await repo.updateMenu(ctx.db, id, {
    version: params.version,
    name: body.name,
    buttons: [...body.buttons],
    now: ctx.clock.now(),
  });
  if (affected === 0) {
    const current = await repo.findMenu(ctx.db, id);
    if (current)
      throw current.version !== params.version ? changed() : new DomainError('WECHAT_OA_MENU_BUSY');
    throw new DomainError('WECHAT_OA_MENU_NOT_FOUND');
  }

  // The accepted snapshot is never edited by this endpoint.
  const row = await repo.findMenu(ctx.db, id);
  if (!row) throw new DomainError('WECHAT_OA_MENU_NOT_FOUND');
  return view(ctx, row);
}

export async function remove(ctx: Ctx, params: { id: string; version: number }): Promise<void> {
  requirePermission(ctx, wechatOaPermissions['menu:write']);
  const id = fromId(params.id);
  const { affected } = await repo.softDeleteMenu(ctx.db, id, params.version, ctx.clock.now());
  if (affected === 1) return;
  const row = await repo.findMenu(ctx.db, id);
  if (!row) throw new DomainError('WECHAT_OA_MENU_NOT_FOUND');
  if (row.version !== params.version) throw changed();
  if (row.publishTicket) throw new DomainError('WECHAT_OA_MENU_BUSY');
  throw new DomainError('WECHAT_OA_MENU_INVALID', { message: '已发布的菜单不能删除' });
}

function changed() {
  return new DomainError('WECHAT_OA_MENU_BUSY', {
    message: '菜单版本、公众号或发布状态已改变，请刷新并重新核对全部按钮',
  });
}

async function reserve(ctx: Ctx, id: number, ticket: string, approval: MenuPublishConfirmation) {
  // Concurrent confirmations of different drafts get at most three retries.
  // A duplicate in flight returns immediately and never submits a second call.
  for (const delay of [0, 80, 250, 650]) {
    if (delay) await pause(delay);
    const held = await ctx.withTx(async (tx) => {
      const result = await repo.reserveMenu(tx, id, ticket, approval, ctx.clock.now());
      if (result.kind === 'missing') throw new DomainError('WECHAT_OA_MENU_NOT_FOUND');
      if (result.kind === 'changed') throw changed();
      if (result.kind === 'reserved') validateMenuTree(result.row.buttons);
      return result;
    });
    if (held.kind !== 'busy') return held;
    if (held.recover !== null)
      throw new DomainError('WECHAT_OA_MENU_BUSY', {
        message: `请先核对「${held.recover}」的上次发布结果`,
      });
    if (!held.wait) break;
  }
  throw new DomainError('WECHAT_OA_MENU_BUSY');
}

export async function publish(
  ctx: Ctx,
  params: { id: string } & MenuPublishConfirmation,
): Promise<WechatMenu> {
  requirePermission(ctx, wechatOaPermissions['menu:publish']);
  const [oa, config] = await Promise.all([
    ctx.config.get(wechatOaConfig),
    ctx.config.get(wechatConfig),
  ]);
  const appId = config.oaAppId.trim();
  const id = fromId(params.id);
  if (params.releasePendingId) {
    const key = params.releasePendingId;
    const operator = requireAdminId(ctx);
    if (
      appId !== params.targetAppId ||
      !(await ctx.withTx((tx) =>
        repo.releasePending(tx, id, params.version, key, operator, ctx.clock.now()),
      ))
    )
      throw changed();
    const row = await repo.findMenu(ctx.db, id);
    if (!row) throw new DomainError('WECHAT_OA_MENU_NOT_FOUND');
    return view(ctx, row);
  }
  if (!oa.enabled || !appId || !config.oaAppSecret.trim())
    throw new DomainError('WECHAT_OA_NOT_CONFIGURED');
  if (params.targetAppId !== appId) throw changed();
  const ticket = randomUUID();
  const held = await reserve(ctx, id, ticket, params);
  if (held.kind === 'accepted') return snapshot(ctx, held.row, held.receipt);
  const { row, reconcile } = held;
  const client = createWechatClient(ctx, config);
  let submitted = false;
  let stage: 'read' | 'send' | 'activate' = 'read';
  try {
    if (reconcile) {
      // A missing/mismatching menu is not permission to publish again: a new
      // decision requires manual review of the old result and a fresh approval.
      if (!(await remoteMenuMatches(ctx, client, row.buttons)))
        throw new DomainError('WECHAT_OA_MENU_UNCONFIRMED');
    } else {
      stage = 'send';
      await publishRemoteMenu(ctx, client, row.buttons, (state) => {
        submitted = state;
      });
    }
    stage = 'activate';
    const active = await ctx.withTx(async (tx) => {
      const fresh = await repo.activateMenu(tx, id, ticket, params, ctx.clock.now());
      if (!fresh) throw new DomainError('WECHAT_OA_MENU_UNCONFIRMED');
      return fresh;
    });
    return snapshot(ctx, active.row, active.receipt);
  } catch (error) {
    const uncertain = reconcile || stage === 'activate' || (submitted && errcodeOf(error) === null);
    const pending = new DomainError('WECHAT_OA_MENU_UNCONFIRMED');
    const failure = uncertain
      ? { error: pending.message, summary: pending.message }
      : describePublishError(error);
    const recorded = await ctx
      .withTx((tx) =>
        repo.recordMenuPublishError(
          tx,
          id,
          ticket,
          params.requestId,
          failure,
          ctx.clock.now(),
          uncertain,
        ),
      )
      .catch((writeError: unknown) => {
        ctx.logger.error({ err: writeError, menuId: id }, 'menu result could not be recorded');
        return null;
      });
    if (uncertain || recorded?.affected !== 1) {
      ctx.logger.warn({ menuId: id, stage }, 'menu result needs reconciliation');
      throw pending;
    }
    throw error;
  }
}

/**
 * The menu-specific refusals of `cgi-bin/menu/create`, in the operator's words.
 * The local check (`validateMenuTree`) catches most structural ones first; what
 * is left is mostly WeChat's view of the URLs and of the account itself.
 */
const MENU_CODES: Record<number, string> = {
  40016: '一级菜单的按钮数量不符合微信的要求',
  40017: '菜单里有按钮的类型不对',
  40018: '一级菜单的按钮名称太长',
  40019: '一级菜单的按钮 key 太长',
  40020: '一级菜单的跳转链接太长',
  40023: '子菜单的数量不符合微信的要求',
  40024: '子菜单里有按钮的类型不对',
  40025: '子菜单的按钮名称太长',
  40026: '子菜单的按钮 key 太长',
  40027: '子菜单的跳转链接太长',
  40054: '子菜单的跳转链接不是有效的网址，请检查是否以 https:// 开头',
  40055: '一级菜单的跳转链接不是有效的网址，请检查是否以 https:// 开头',
  48001: '这个公众号没有自定义菜单接口的权限（未认证的订阅号不能通过接口发布菜单）',
};

/**
 * A refused publish as the row records it: the raw text for 技术详情, and the
 * Chinese line staff read (AGENTS.md rule 1). WeChat's number is in both, for
 * whoever they ask for help. WeChat's `errmsg` is logged, never stored (the client).
 */
function describePublishError(error: unknown): { error: string; summary: string } {
  const errcode = errcodeOf(error);
  const raw = error instanceof DomainError ? error.message : '菜单尚未发送，请核对配置并重试';
  if (errcode === null) {
    return {
      error: raw,
      summary:
        error instanceof DomainError
          ? (summaryOf(error) ?? `菜单没有发布成功，${UNEXPLAINED}`)
          : raw,
    };
  }
  const known = MENU_CODES[errcode] ?? wechatErrcodeHint(errcode);
  return {
    error: raw,
    summary: known
      ? `${known}（错误码 ${errcode}）`
      : `微信没有接受这套菜单（错误码 ${errcode}），${UNEXPLAINED}`,
  };
}

/** WeChat's errcode, which `expectOk` and the token refresh put in `details`. */
function errcodeOf(error: unknown): number | null {
  if (!(error instanceof DomainError)) return null;
  const code = (error.details as { errcode?: unknown } | undefined)?.errcode;
  return typeof code === 'number' && code !== 0 ? code : null;
}

async function view(ctx: Ctx, row: repo.WechatOaMenu) {
  const appId = (await ctx.config.get(wechatConfig)).oaAppId.trim();
  return toMenu(ctx, row, appId, await repo.activeReceipts(ctx.db, [row.id]));
}

// Current always uses the immutable receipt, including its name and version.
function snapshot(ctx: Ctx, row: repo.WechatOaMenu, receipt: repo.MenuReceipt): WechatMenu {
  const result = toMenu(ctx, row, receipt.appId, [receipt]);
  return {
    ...result,
    isActive: receipt.active,
    name: receipt.name,
    buttons: receipt.buttons,
    version: receipt.version,
    publishedAt: receipt.resolvedAt?.toISOString() ?? null,
    updatedAt: (receipt.resolvedAt ?? receipt.createdAt).toISOString(),
  };
}

function toMenu(
  ctx: Ctx,
  row: repo.WechatOaMenu,
  appId: string,
  receipts: repo.MenuReceipt[],
): WechatMenu {
  const active = receipts.find(
    (item) => item.menuId === row.id && item.appId === appId && item.active,
  );
  const refusal = row.publishAppId === appId && !row.publishTicket && row.publishError !== null;
  const publishState: WechatMenu['publishState'] = row.publishTicket
    ? !repo.pendingStale(row, ctx.clock.now())
      ? 'sending'
      : row.publishAppId === appId && row.publishRequestId
        ? 'unconfirmed'
        : 'other-app'
    : refusal
      ? 'refused'
      : row.publishedAt && !row.publishedAppId
        ? 'legacy'
        : 'idle';
  return {
    id: toId(row.id),
    version: row.version,
    targetAppId: appId,
    name: row.name,
    buttons: row.buttons,
    isActive: active?.version === row.version,
    activeVersion: active?.version ?? null,
    publishState,
    deleteProtected: Boolean(
      row.publishTicket ||
      row.isActive ||
      receipts.some((item) => item.menuId === row.id && item.active),
    ),
    pendingId: row.publishTicket ? (row.publishRequestId ?? row.publishTicket) : null,
    pendingAppId: row.publishTicket ? row.publishAppId : null,
    publishedAt: active?.resolvedAt?.toISOString() ?? null,
    publishError: refusal ? row.publishError : null,
    publishErrorSummary: refusal
      ? (row.publishErrorSummary ?? `菜单没有发布成功，${UNEXPLAINED}`)
      : null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}
