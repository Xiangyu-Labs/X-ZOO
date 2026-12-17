import type { AnyRouteDef } from '@shop/contracts/conventions';
import { findRoute, isMultipart } from './catalog';

/**
 * Runs one operation against a shop over HTTP, as the admin the token names.
 *
 * Everything the console gets happens here too, because it is the same route:
 * validation, the permission check, the audit row. Nothing is re-implemented
 * on this side — the input is sent as given and the server's answer, including
 * its Chinese error message and field problems, is handed back verbatim for
 * the agent to read and correct.
 */

export interface OpsClient {
  /** `https://x-zoo.vip`, or `http://127.0.0.1:3000` from inside the app. */
  origin: string;
  /** `shp_…` */
  token: string;
  /** Extra headers, e.g. `x-real-ip` so the audit row keeps the caller's address. */
  headers?: Record<string, string>;
  fetch?: typeof fetch;
  /** Interactive output has a much smaller budget than an owner-only JSON file. */
  output?: 'summary' | 'file';
}

export interface CallInput {
  params?: Record<string, unknown>;
  query?: Record<string, unknown>;
  body?: unknown;
}

export interface CallResult {
  ok: boolean;
  status: number;
  /** Validated JSON, a bounded diagnostic/summary, or null for 204. */
  data: unknown;
  outcome?: Outcome;
}

export class OperationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OperationError';
  }
}

/**
 * `/admin-api/roles/:id` + `{ id: 3 }` → `/admin-api/roles/3`. A key the path
 * has no slot for is refused rather than dropped: it is almost always a query
 * or body field put in the wrong place, and the call would otherwise run
 * without it.
 */
export function fillPath(path: string, params: Record<string, unknown> = {}): string {
  const names = [...path.matchAll(/:([A-Za-z0-9_]+)/g)].map((match) => match[1] as string);
  const extra = Object.keys(params).filter((key) => !names.includes(key));
  if (extra.length > 0) {
    throw new OperationError(
      `路径里没有参数 ${extra.join('、')}（这个操作的路径参数：${names.join('、') || '无'}）。筛选条件放 query，提交的内容放 body。`,
    );
  }
  return path.replace(/:([A-Za-z0-9_]+)/g, (_, name: string) => {
    const value = params[name];
    if (value === undefined || value === null || value === '') {
      throw new OperationError(`缺少路径参数 ${name}`);
    }
    return encodeURIComponent(String(value));
  });
}

/** `undefined`, `null` and `{}` say nothing; some assistants send `{}` for every call. */
function isEmptyBody(body: unknown): boolean {
  return (
    body === undefined ||
    body === null ||
    (typeof body === 'object' && !Array.isArray(body) && Object.keys(body).length === 0)
  );
}

/** Arrays repeat the key (`?tag=a&tag=b`), which is what `handle()` turns back into an array. */
export function toSearch(query: Record<string, unknown> = {}): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null) continue;
    for (const item of Array.isArray(value) ? value : [value]) {
      search.append(key, typeof item === 'object' ? JSON.stringify(item) : String(item));
    }
  }
  const text = search.toString();
  return text ? `?${text}` : '';
}

export async function callOperation(
  client: OpsClient,
  id: string,
  input: CallInput = {},
): Promise<CallResult> {
  const route = findRoute(id);
  if (!route) throw new OperationError(`没有这个操作：${id}。先用搜索找到正确的 id。`);
  if (isMultipart(route.id)) {
    throw new OperationError(`${id} 需要上传文件，不能用 JSON 调用。`);
  }
  if (route.method === 'GET' && !isEmptyBody(input.body)) {
    throw new OperationError(`${id} 是读取操作（GET），不接受 body；筛选条件请放 query。`);
  }
  const url = `${client.origin.replace(/\/+$/, '')}${fillPath(route.path, input.params)}${toSearch(input.query)}`;
  const sendsBody = route.method !== 'GET' && input.body !== undefined;
  return request(client, route, url, {
    method: route.method,
    headers: {
      authorization: `Bearer ${client.token}`,
      accept: 'application/json',
      ...(sendsBody ? { 'content-type': 'application/json' } : {}),
      ...client.headers,
    },
    ...(sendsBody ? { body: JSON.stringify(input.body) } : {}),
  });
}

export interface UploadInput {
  bytes: Uint8Array;
  filename: string;
  /** Optional: the server decides the type from the bytes, not from this. */
  contentType?: string;
  categoryId?: string;
  directory?: string;
}

/**
 * `storage.attachmentUpload` — the one operation that takes a file. Sent as
 * `multipart/form-data` with the part named `file`; the options ride in the
 * query string, as the route declares.
 */
export async function uploadFile(client: OpsClient, input: UploadInput): Promise<CallResult> {
  const route = findRoute('storage.attachmentUpload');
  if (!route) throw new OperationError('这个商城不支持上传素材');
  const form = new FormData();
  form.append(
    'file',
    // Copied into a plain ArrayBuffer: a Blob will not take a view of a shared one.
    new Blob([new Uint8Array(input.bytes)], input.contentType ? { type: input.contentType } : {}),
    input.filename,
  );
  const url = `${client.origin.replace(/\/+$/, '')}${route.path}${toSearch({
    categoryId: input.categoryId,
    directory: input.directory,
  })}`;
  return request(client, route, url, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${client.token}`,
      accept: 'application/json',
      ...client.headers,
    },
    body: form,
  });
}

const MAX_SUMMARY_BYTES = 64 * 1024;
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const MAX_FILE_BYTES = 32 * 1024 * 1024;

type Outcome =
  'complete' | 'partial' | 'unchanged' | 'accepted' | 'unknown' | 'failed' | 'truncated';

/** A queued retry is still pending; skipped users/ids are exceptions even
 * on a 200. Never decide whether another attempt is safe from HTTP alone. */
export function outcomeOf(id: string, result: CallResult): Outcome {
  if (result.outcome) return result.outcome;
  if (!result.ok) return 'failed';
  const data = result.data as Record<string, unknown> | null;
  if (data?.truncated === true) return 'truncated';
  if (id === 'notification.adminLogRetry') return data?.succeeded ? 'accepted' : 'unchanged';
  if (id === 'coupon.adminGrantReceipt' && data?.result === null) return 'unknown';
  if (data?.ok === false) return 'failed';
  const skipped = data?.skippedUserIds ?? data?.skippedIds;
  if (Array.isArray(skipped) && skipped.length > 0)
    return (data?.granted ?? data?.deleted) === 0 ? 'unchanged' : 'partial';
  return result.status === 202 ? 'accepted' : 'complete';
}

class OverLimit extends Error {}

/** Limit decompressed bytes as they arrive, not just Content-Length. */
async function readJson(response: Response, maximum: number) {
  const reader = response.body?.getReader();
  if (!reader) throw new Error('missing receipt');
  let bytes = 0;
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const parts: string[] = [];
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > maximum) throw new OverLimit();
      parts.push(decoder.decode(chunk.value, { stream: true }));
    }
    parts.push(decoder.decode());
    return { bytes, data: JSON.parse(parts.join('')) as unknown };
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
  }
}

export async function readBody(response: Response): Promise<unknown> {
  return response.status === 204 ? null : (await readJson(response, MAX_RESPONSE_BYTES)).data;
}

function summary(data: unknown, bytes: number) {
  const row = data as Record<string, unknown> | null;
  const list = row?.rows ?? row?.items ?? data;
  return {
    truncated: true,
    bytes,
    ...(Array.isArray(list) ? { returnedCount: list.length } : {}),
    ...(typeof row?.total === 'number' ? { total: row.total } : {}),
    ...(typeof row?.rowCount === 'number' ? { rowCount: row.rowCount } : {}),
    ...(typeof row?.productCount === 'number' ? { productCount: row.productCount } : {}),
    ...(typeof row?.truncated === 'boolean' ? { serverTruncated: row.truncated } : {}),
    message:
      '这里只显示摘要。读取时缩小筛选范围、按页获取或用 shop call --output 新文件；不要重复写入。',
  };
}

async function request(
  client: OpsClient,
  route: AnyRouteDef,
  url: string,
  init: RequestInit,
): Promise<CallResult> {
  const write = route.method !== 'GET';
  let status = 0;
  const uncertain = (large = false): CallResult => ({
    ok: false,
    status,
    outcome: write ? 'unknown' : large ? 'truncated' : 'failed',
    data: {
      code: large ? 'RESPONSE_TOO_LARGE' : 'INVALID_RECEIPT',
      ...(large ? { truncated: true } : {}),
      message: write
        ? '没有收到有效回执，操作结果未知。先核对记录，不要重复提交。'
        : large
          ? '返回超出字节上限，未取得完整数据。请缩小筛选范围、分页或使用 --output。'
          : '没有收到符合约定的读取结果，请检查连接和服务版本。',
    },
  });
  try {
    const response = await (client.fetch ?? fetch)(url, { ...init, redirect: 'error' });
    status = response.status;
    const expected = route.status ?? 200;
    if (status === 204 && expected === 204 && response.body === null)
      return { ok: true, status, data: null };
    if (
      (response.ok && status !== expected) ||
      !/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type') ?? '')
    ) {
      await response.body?.cancel();
      return uncertain();
    }
    const { data, bytes } = await readJson(
      response,
      !response.ok
        ? MAX_SUMMARY_BYTES
        : client.output === 'file'
          ? MAX_FILE_BYTES
          : MAX_RESPONSE_BYTES,
    );
    if (!response.ok) {
      if (write && (status >= 500 || status === 408)) return uncertain();
      return { ok: false, status, data };
    }
    const parsed = route.response.safeParse(data);
    if (!parsed.success) return uncertain();
    if (client.output === 'summary' && bytes > MAX_SUMMARY_BYTES) {
      return { ok: false, status, outcome: 'truncated', data: summary(parsed.data, bytes) };
    }
    return { ok: true, status, data: parsed.data };
  } catch (error) {
    return uncertain(error instanceof OverLimit);
  }
}
