import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { configSnapshot } from '../kernel/config-registry';
import type { Ctx } from '../kernel/context';
import {
  registerLogisticsPort,
  type LogisticsPort,
  type TrackingResult,
  type TrackingTrace,
} from '../order';
import { logisticsConfig } from '../system';
import { ALIYUN_SHUNFENG, aliyunExpressType } from './shipping.aliyun-codes';

/**
 * 物流跟踪, over 阿里云云市场's express API.
 *
 * Facts that shape this file:
 *
 *  - **the host is hardcoded.** It is not a setting, because a setting that
 *    names an outbound host is a way to exfiltrate the app code. Only the
 *    credential and the cache window are configurable (the `system` domain's
 *    `logisticsConfig`; shipping adds no second group).
 *  - **successful feeds are cached** for `cacheMinutes` (default 30). The
 *    carriers rate-limit hard and the console polls: uncached, the tracking tab
 *    goes blank under load.
 *  - **a failure is never an exception.** A refused credential, a timeout or a
 *    carrier that has never heard of the number all come back as
 *    `state: 'unknown'` with no traces, because the caller is an operator
 *    looking at an order and a 500 tells them nothing.
 *  - **阿里云云市场 is the only provider.** The enum offers no provider that
 *    nothing implements, so `none` is the only other value and there is no
 *    warn-and-treat-as-`none` branch for a missing driver.
 *  - **our carrier codes are not the vendor's.** They are 快递100's
 *    (`yuantong`); `aliyunExpressType` translates, and a carrier it does not
 *    know is left for the vendor to recognise from the number.
 *
 * The client is tested against a fake `fetch`. Nothing here ever reaches a real
 * endpoint in a test or a build.
 */

const ALIYUN_HOST = 'https://wuliu.market.alicloudapi.com/kdi';
const TIMEOUT_MS = 5_000;

/** Injectable for tests. Never overridden in production code. */
export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

let fetchImpl: FetchLike = (url, init) => globalThis.fetch(url, init);

export function setTrackingFetch(impl: FetchLike): void {
  fetchImpl = impl;
}

export function resetTrackingFetch(): void {
  fetchImpl = (url, init) => globalThis.fetch(url, init);
}

type TrackingInput = Parameters<LogisticsPort['track']>[1];
const inflight = new WeakMap<Ctx['redis'], Map<string, Promise<TrackingResult>>>();
const BACKOFF_SECONDS = 10;
const requestFailure = (): TrackingResult => ({ ...empty(), unavailable: 'temporary' });

export const logisticsPort: LogisticsPort = {
  async track(ctx, input) {
    // Read the comparison token together with the settings. Never put credentials into cache keys.
    const { values: config, updatedAt } = await configSnapshot(ctx.db, logisticsConfig);
    if (config.provider !== 'aliyun-market' || !config.appCode.trim())
      return { ...empty(), unavailable: 'disabled' };
    const parcel = createHash('sha256')
      .update(JSON.stringify([input.companyCode, input.trackingNo, phoneTailFor(input)]))
      .digest('hex');
    const key = `shipping:tracking:v2:${updatedAt ?? 'defaults'}:${parcel}`;
    const requests = inflight.get(ctx.redis) ?? new Map<string, Promise<TrackingResult>>();
    inflight.set(ctx.redis, requests);
    const pending = requests.get(key);
    if (pending) return pending;
    const query = lookup(ctx, key, input, config.appCode.trim(), config.cacheMinutes * 60);
    requests.set(key, query);
    try {
      return await query;
    } finally {
      requests.delete(key);
    }
  },
};

async function lookup(
  ctx: Ctx,
  key: string,
  input: TrackingInput,
  appCode: string,
  seconds: number,
): Promise<TrackingResult> {
  const hit = await readCache(ctx, key);
  if (hit) return hit;
  try {
    // A short lease also coalesces misses across instances; it expires before the shortest result.
    const leader = await ctx.redis.set(key + ':lookup', '1', 'PX', TIMEOUT_MS + 1000, 'NX');
    if (!leader) {
      for (let attempt = 0; attempt < 16; attempt++) {
        await delay(Math.min(100 + attempt * 50, 400));
        const latest = await readCache(ctx, key);
        if (latest) return latest;
      }
      return requestFailure();
    }
  } catch {
    ctx.logger.warn({}, '物流查询缓存暂不可用');
  }
  const reply = await probeAliyunTracking(ctx, appCode, { ...input, phone: phoneTailFor(input) });
  if (reply.reached && reply.status !== '0')
    ctx.logger.warn({ status: reply.status }, '物流查询没有结果');
  if (!reply.reached) ctx.logger.warn({}, '物流服务暂时不可用');
  const result: TrackingResult = {
    ...(reply.reached ? reply.result : requestFailure()),
    queriedAt: ctx.clock.now().toISOString(),
  };
  const negative = Boolean(result.unavailable);
  const waiting = !negative && result.traces.length === 0;
  const suffix = negative ? ':retry' : waiting ? ':empty' : '';
  const ttl = negative ? BACKOFF_SECONDS : waiting ? Math.min(120, seconds) : seconds;
  try {
    // Failure/empty responses may never overwrite a concurrent successful feed.
    await ctx.redis.set(key + suffix, JSON.stringify(result), 'EX', ttl);
    if (negative || waiting) return (await readCache(ctx, key)) ?? result;
  } catch {
    ctx.logger.warn({}, '物流查询缓存写入失败');
  }
  return result;
}

/** Idempotent; called from `index.ts` and safe to call again from a test. */
export function registerShippingLogisticsPort(): void {
  registerLogisticsPort(logisticsPort);
}

// ---------------------------------------------------------------------------
// the client
// ---------------------------------------------------------------------------

/**
 * The phone digits sent with the number: 顺丰's requirement only; another
 * carrier's number with a `:1234` stuck on it is a number the vendor has never
 * seen. Its last four, which is all the vendor reads.
 */
function phoneTailFor(input: { companyCode: string; phone?: string }): string {
  if (aliyunExpressType(input.companyCode) !== ALIYUN_SHUNFENG) return '';
  return (input.phone ?? '').slice(-4);
}

/**
 * `no` and `type` for `/kdi`. `type` absent lets the vendor guess the carrier;
 * a phone puts its last four digits after the number, which is how 顺丰 wants it.
 */
function aliyunQuery(input: {
  trackingNo: string;
  type: string | undefined;
  phone: string;
}): URLSearchParams {
  const no = input.phone === '' ? input.trackingNo : `${input.trackingNo}:${input.phone.slice(-4)}`;
  const query = new URLSearchParams({ no });
  if (input.type !== undefined) query.set('type', input.type);
  return query;
}

/**
 * `{ status: '0', result: { deliverystatus, list: [{ time, status }] } }`.
 *
 * Anything that does not look like that is an `unknown` with no traces — the
 * vendor answers errors with the same 200 and a different body.
 */
export function parseAliyun(payload: unknown): TrackingResult {
  if (typeof payload !== 'object' || payload === null) return empty();
  const body = payload as { status?: unknown; result?: unknown };
  if (String(body.status ?? '') !== '0') return empty();
  if (typeof body.result !== 'object' || body.result === null) return empty();
  const result = body.result as { deliverystatus?: unknown; list?: unknown };

  const traces: TrackingTrace[] = [];
  if (Array.isArray(result.list)) {
    for (const entry of result.list) {
      if (typeof entry !== 'object' || entry === null) continue;
      const trace = entry as { time?: unknown; status?: unknown };
      const at = vendorTime(String(trace.time ?? ''));
      if (at === null) continue;
      if (typeof trace.status === 'string' && trace.status.trim())
        traces.push({ at, context: trace.status });
    }
  }
  // Newest first, which is the order the console renders and the opposite of
  // what the vendor returns.
  traces.sort((a, b) => b.at.getTime() - a.at.getTime());
  return { state: stateOf(String(result.deliverystatus ?? '')), traces };
}

/**
 * `2026-09-24 10:00:00` is Shanghai wall time. Read with `new Date` it would be
 * whatever zone the container happens to run in.
 */
function vendorTime(text: string): Date | null {
  const match = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2})?)$/.exec(text.trim());
  if (match === null) return null;
  const at = new Date(`${match[1]}T${match[2]}+08:00`);
  return Number.isNaN(at.getTime()) ? null : at;
}

/** 0 揽件, 1 在途, 2 派件中, 3 已签收, 4 派送失败, 5 疑难件, 6 退件签收. */
function stateOf(code: string): TrackingResult['state'] {
  switch (code) {
    case '0':
    case '1':
      return 'in_transit';
    case '2':
      return 'delivering';
    case '3':
      return 'delivered';
    case '4':
    case '5':
    case '6':
      return 'exception';
    default:
      return 'unknown';
  }
}

async function readCache(ctx: Ctx, key: string): Promise<TrackingResult | null> {
  try {
    const [feed, waiting, retry] = await ctx.redis.mget(key, key + ':empty', key + ':retry');
    const raw = feed ?? waiting ?? retry;
    if (!raw) return null;
    const parsed = JSON.parse(raw) as TrackingResult;
    if (
      !parsed.queriedAt ||
      !Number.isFinite(Date.parse(parsed.queriedAt)) ||
      !Array.isArray(parsed.traces) ||
      !['unknown', 'in_transit', 'delivering', 'delivered', 'exception'].includes(parsed.state)
    )
      return null;
    const traces = parsed.traces.map((entry) => ({
      at: new Date(entry.at),
      context: entry.context,
    }));
    if (
      traces.some(
        (trace) => !Number.isFinite(trace.at.getTime()) || typeof trace.context !== 'string',
      )
    )
      return null;
    return {
      state: parsed.state,
      traces,
      queriedAt: parsed.queriedAt,
      ...(parsed.unavailable ? { unavailable: parsed.unavailable } : {}),
    };
  } catch {
    ctx.logger.warn({}, '物流查询缓存读取失败');
    return null;
  }
}

function empty(): TrackingResult {
  return { state: 'unknown', traces: [] };
}

// ---------------------------------------------------------------------------
// 「测试」
// ---------------------------------------------------------------------------

export type TrackingProbe =
  { reached: false; reason: string } | { reached: true; status: string; result: TrackingResult };

function decodeReply(payload: unknown): TrackingProbe {
  const unknown = {
    reached: false as const,
    reason: '接口已连接，但无法确认密钥或轨迹，请检查服务商返回格式',
  };
  if (typeof payload !== 'object' || !payload) return unknown;
  const body = payload as { status?: unknown; result?: unknown };
  if (typeof body.status !== 'string' && typeof body.status !== 'number') return unknown;
  const status = String(body.status);
  if (['201', '204', '205'].includes(status)) return { reached: true, status, result: empty() };
  if (status !== '0' || !body.result || typeof body.result !== 'object') return unknown;
  const data = body.result as { list?: unknown; deliverystatus?: unknown };
  if (!Array.isArray(data.list)) return unknown;
  if (data.deliverystatus !== undefined && !/^[0-6]$/.test(String(data.deliverystatus)))
    return unknown;
  const result = parseAliyun(payload);
  if (data.list.length && !result.traces.some((trace) => trace.context.trim())) return unknown;
  return { reached: true, status, result };
}

/**
 * One uncached lookup, for 物流设置 → 「测试查询」.
 *
 * `track` distinguishes unavailable feeds but omits provider details; the page has no
 * use for the reason. The test is only asking for the reason, so this returns
 * it. `reached` means the credential was accepted, even when the carrier has
 * never heard of the number. An empty or unknown `companyCode` lets the vendor
 * guess the carrier from the number. A phone the operator typed is sent
 * whatever the carrier: they typed it because the vendor asked for it.
 */
export async function probeAliyunTracking(
  ctx: Ctx,
  appCode: string,
  input: { companyCode: string; trackingNo: string; phone: string },
): Promise<TrackingProbe> {
  const query = aliyunQuery({
    trackingNo: input.trackingNo,
    type: aliyunExpressType(input.companyCode),
    phone: input.phone,
  });

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const response = await fetchImpl(`${ALIYUN_HOST}?${query.toString()}`, {
      method: 'GET',
      headers: { Authorization: `APPCODE ${appCode}` },
      signal: controller.signal,
      redirect: 'error',
    });
    if (response.status === 401) return { reached: false, reason: 'AppCode 无效' };
    if (response.status === 403) {
      return { reached: false, reason: '没有可用的调用次数：云市场套餐未购买或已用完' };
    }
    if (!response.ok) return { reached: false, reason: `接口返回 HTTP ${response.status}` };
    try {
      return decodeReply(await response.json());
    } catch {
      return { reached: false, reason: '接口已连接，但无法确认密钥或轨迹，请检查服务商返回格式' };
    }
  } catch {
    ctx.logger.warn({}, '物流查询失败');
    return {
      reached: false,
      reason: controller.signal.aborted
        ? `${TIMEOUT_MS / 1000} 秒内没有响应`
        : '连不上物流查询接口，请检查服务器网络',
    };
  } finally {
    clearTimeout(timer);
  }
}
