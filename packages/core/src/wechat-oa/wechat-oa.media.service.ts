import { storageForAttachment } from '../storage';
import type {
  WechatMediaKind,
  WechatMediaListQuery,
  WechatMediaSyncResult,
  WechatMediaUploadBody,
  WechatMedium,
} from '@shop/contracts/wechat-oa/schemas';
import { requirePermission } from '../auth/rbac';
import type { Ctx } from '../kernel/context';
import { DomainError } from '../kernel/errors';
import { fromId, toId, toIdOrNull } from '../kernel/ids';
import { wechatOaPermissions } from './permissions';
import { deleteRemoteMedium, listRemoteMaterial, uploadMedium } from './wechat-oa.client';
import { oaCredentials } from './wechat-oa.credentials';
import { createWechatClient, wechatConfig } from '../wechat';
import { wechatOaConfig } from '../system';
import { randomUUID } from 'node:crypto';

import * as repo from './wechat-oa.repo';

/**
 * The bridge between the admin media library and WeChat's material store.
 *
 * Upload takes an **attachment id**, never a file: the bytes are already ours,
 * and a second multipart endpoint would be a second place to get the MIME check
 * and the size limit wrong. An operator picks a picture they can see.
 *
 * A remote page proves presence, not absence. Preserve historical links and
 * flag missing handles for review only after a complete, account-bound scan.
 */

interface Paged<T> {
  items: T[];
  total: number;
  page: number;
  pageSize: number;
}

/** What WeChat accepts for each material type, and the size it stops at. */
const RULES: Record<
  WechatMediaKind,
  { prefixes: string[]; maxBytes: number; label: string } | undefined
> = {
  image: {
    prefixes: ['image/jpeg', 'image/png', 'image/gif', 'image/bmp'],
    maxBytes: 10 * 1024 * 1024,
    label: '图片',
  },
  thumb: { prefixes: ['image/jpeg', 'image/png'], maxBytes: 64 * 1024, label: '缩略图' },
  voice: {
    prefixes: ['audio/mpeg', 'audio/amr', 'audio/mp3', 'audio/x-mpeg'],
    maxBytes: 2 * 1024 * 1024,
    label: '语音',
  },
  video: { prefixes: ['video/mp4'], maxBytes: 10 * 1024 * 1024, label: '视频' },
  // `news` is an article, composed in 公众平台 rather than uploaded as a file.
  news: undefined,
};

async function account(ctx: Ctx) {
  const [oa, config] = await Promise.all([
    ctx.config.get(wechatOaConfig),
    ctx.config.get(wechatConfig),
  ]);
  const appId = config.oaAppId.trim();
  if (!oa.enabled || !appId || !config.oaAppSecret.trim())
    throw new DomainError('WECHAT_OA_NOT_CONFIGURED');
  return { appId, client: createWechatClient(ctx, config) };
}

export async function list(ctx: Ctx, query: WechatMediaListQuery): Promise<Paged<WechatMedium>> {
  requirePermission(ctx, wechatOaPermissions['media:read']);
  const { appId } = await oaCredentials(ctx);
  const { rows, total } = await repo.listMedia(ctx.db, {
    appId,
    permanentOnly: query.permanentOnly === 'true',
    ...(query.kind === undefined ? {} : { kind: query.kind }),
    keyword: query.keyword,
    offset: (query.page - 1) * query.pageSize,
    limit: query.pageSize,
  });
  return { items: rows.map(toMedium), total, page: query.page, pageSize: query.pageSize };
}

export async function upload(ctx: Ctx, body: WechatMediaUploadBody): Promise<WechatMedium> {
  requirePermission(ctx, wechatOaPermissions['media:write']);
  const { client, appId } = await account(ctx);

  const kind = body.kind;
  const rule = kind === 'news' ? undefined : RULES[kind];
  if (rule === undefined || kind === 'news') {
    throw new DomainError('WECHAT_OA_MEDIA_UNSUPPORTED', { message: '图文素材需在公众平台编辑' });
  }

  const attachment = await repo.findAttachment(ctx.db, fromId(body.attachmentId));
  if (!attachment) throw new DomainError('NOT_FOUND', { message: '附件不存在' });
  if (!rule.prefixes.includes(attachment.mime)) {
    throw new DomainError('WECHAT_OA_MEDIA_UNSUPPORTED', {
      message: `${rule.label}素材不支持 ${attachment.mime}`,
      details: { mime: attachment.mime, allowed: rule.prefixes },
    });
  }
  if (attachment.size > rule.maxBytes) {
    throw new DomainError('WECHAT_OA_MEDIA_UNSUPPORTED', {
      message: `${rule.label}素材不能超过 ${Math.floor(rule.maxBytes / 1024)} KB`,
      details: { size: attachment.size, maxBytes: rule.maxBytes },
    });
  }

  const bytes = await readAttachment(ctx, attachment);
  const uploaded = await uploadMedium(ctx, client, {
    kind,
    bytes,
    filename: attachment.name,
    contentType: attachment.mime,
    isPermanent: body.isPermanent,
  });

  const now = ctx.clock.now();
  const row = await repo.upsertMedium(ctx.db, {
    appId,
    kind,
    mediaId: uploaded.mediaId,
    attachmentId: attachment.id,
    url: uploaded.url,
    isPermanent: body.isPermanent,
    // A temporary asset lives three days. The column is `not null` for those,
    // so the expiry is computed here rather than left to a cron nobody wrote.
    ...(body.isPermanent ? {} : { expiresAt: new Date(now.getTime() + 3 * 24 * 3600 * 1000) }),
  });
  if (!row)
    throw new DomainError('WECHAT_OA_API_FAILED', {
      message: '素材归属需核对，请先到公众平台确认，勿重复上传',
    });
  return toMedium(row);
}

export async function remove(ctx: Ctx, params: { id: string }): Promise<void> {
  requirePermission(ctx, wechatOaPermissions['media:write']);
  const row = await repo.findMedium(ctx.db, fromId(params.id));
  const { appId, client } = await account(ctx);
  if (!row || row.appId !== appId) throw new DomainError('WECHAT_OA_MEDIA_NOT_FOUND');

  if (row.isPermanent) {
    try {
      await deleteRemoteMedium(ctx, client, row.mediaId);
    } catch (error) {
      // WeChat has already forgotten it (`40007 invalid media_id`): dropping our
      // row is then the *correction*, not a second failure.
      const errcode = errcodeOf(error);
      if (errcode !== 40007) throw error;
      ctx.logger.warn({ id: row.id }, 'wechat already lost this material; dropping the row');
    }
  }
  await repo.deleteMedium(ctx.db, row.id);
}

// Bounded per request. Each continuation resumes the same account + kind;
// incomplete or changing remote sets add known entries but never delete.
const SYNC_PAGE = 20;
const PAGE_BUDGET = 5;
export async function sync(ctx: Ctx): Promise<WechatMediaSyncResult> {
  requirePermission(ctx, wechatOaPermissions['media:write']);
  const { appId, client } = await account(ctx);
  let added = 0,
    unchanged = 0,
    review = 0,
    pending = false;
  for (const kind of ['image', 'voice', 'video'] as const) {
    for (let page = 0; page < PAGE_BUDGET; page++) {
      const scan = await repo.mediaScan(ctx.db, appId, kind, randomUUID());
      const remote = await listRemoteMaterial(ctx, client, {
        kind,
        offset: scan.nextOffset,
        count: SYNC_PAGE,
      });
      const current = await oaCredentials(ctx);
      if (!current.enabled || current.appId !== appId)
        return { removed: 0, added, unchanged, review, pending: true };
      const recorded = await ctx.withTx((tx) =>
        repo.recordMaterialPage(tx, scan, remote, ctx.clock.now()),
      );
      added += recorded.added;
      unchanged += recorded.unchanged;
      review += recorded.review;
      if (recorded.state === 'done') break;
      if (recorded.state === 'retry' || page === PAGE_BUDGET - 1) {
        pending = true;
        break;
      }
    }
  }
  return { removed: 0, added, unchanged, review, pending };
}

async function readAttachment(
  ctx: Ctx,
  attachment: NonNullable<Awaited<ReturnType<typeof repo.findAttachment>>>,
): Promise<Uint8Array> {
  try {
    const storage = await storageForAttachment(ctx, attachment);
    return new Uint8Array(await storage.get(attachment.storageKey));
  } catch {
    throw new DomainError('WECHAT_OA_MEDIA_UNSUPPORTED', {
      message: '读取附件失败，请检查原存储配置或重新上传',
    });
  }
}

function errcodeOf(error: unknown): number | undefined {
  if (error instanceof DomainError) {
    const details = error.details as { errcode?: number } | undefined;
    return details?.errcode;
  }
  return undefined;
}

function toMedium(row: repo.WechatMedium): WechatMedium {
  return {
    id: toId(row.id),
    kind: row.kind,
    mediaId: row.mediaId,
    attachmentId: toIdOrNull(row.attachmentId),
    url: row.url,
    isPermanent: row.isPermanent,
    unattributed: !row.appId,
    reviewRequired: !row.appId || row.missingSince !== null,
    expiresAt: row.expiresAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
  };
}
