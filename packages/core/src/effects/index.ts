import type { DbOrTx, Tx } from '@shop/db';
import type { Ctx } from '../kernel/context';
import { SummarizedError, summaryOf, UNEXPLAINED } from '../kernel/error-summary';
import { withTx } from '../kernel/tx';
import {
  claimDue,
  renewLease,
  stillOwned,
  countParked,
  effectStates,
  findById,
  findOne,
  insertIgnore,
  listByStatus,
  listEffects,
  markDone,
  markUnknown,
  oldestDue,
  pruneDone,
  retryEffect,
  scheduleRetry,
  setOutcome,
  type EffectConsoleRow,
  type EffectDetailRow,
  type EffectFailure,
  type EffectListFilter,
  type EffectRow,
  type Lease,
} from './effects.repo';

/**
 * The post-commit side-effect ledger.
 *
 * `docs/conventions.md`: "Anything that calls a third party happens *after*
 * commit, via the effects ledger — never inside the transaction." A domain
 * writes one row in the same transaction as the state change; the dispatcher
 * runs the registered handler after that transaction commits.
 *
 * Why not "just enqueue a job"? Because an enqueue inside a transaction is a
 * lie: the job can start before the commit lands, or the commit can succeed
 * after the enqueue failed. A row in the same transaction cannot do either.
 *
 * Delivery is **at-least-once**. `UNIQUE (scope, scope_id, event_type)` makes
 * *recording* exactly-once and the lease makes concurrent dispatch
 * non-overlapping, but a crash between "handler succeeded" and "marked done"
 * will replay. Handlers must be idempotent. This is written on the wall.
 */

/** A terminal business result, not a transient transport fault. Keep it visible
 * in the operator's existing review queue without redelivering it on a timer. */
export class NeedsReview extends SummarizedError {}

export interface EffectKey {
  /** Aggregate kind: `order`, `refund`, `user`, … */
  scope: string;
  /** Aggregate id as text. Use `String(orderId)` or an `out_trade_no`. */
  scopeId: string;
  /** `order.paid`, `refund.approved`, … */
  eventType: string;
}

export interface EffectInput extends EffectKey {
  payload: unknown;
  /** Delay the first attempt (e.g. a reconciliation check five minutes later). */
  delayMs?: number;
}

export interface Effect extends EffectKey {
  /** Durable state from before this lease, even when a manual retry reset the attempt count. */
  previousOutcome?: unknown;
  previouslyDispatched?: boolean;
  id: number;
  payload: unknown;
  /** 1 on the first run. */
  attempts: number;
  /** Present only while this handler owns a dispatcher claim. */
  leaseUntil?: Date;
  leaseToken?: string | null;
  /** Recheck immediately before an irreversible call or starting another
   * independently idempotent member of a multi-item operation. */
  assertOwned?: (external?: boolean) => Promise<void>;
}

export type EffectHandler = (ctx: Ctx, effect: Effect) => Promise<void>;

/**
 * Records an effect inside the caller's transaction.
 *
 * `INSERT … ON CONFLICT DO NOTHING`, so calling it twice for the same
 * `(scope, scopeId, eventType)` is free and the caller does not have to check
 * first. Returns whether this call was the one that created the row — useful
 * only for logging; never branch on it for correctness.
 *
 * It takes `ctx` for one reason: `next_run_at` must come from `ctx.clock`, the
 * same clock the dispatcher compares it against. With the ambient `new Date()`
 * here, every fixed-clock test would silently claim nothing — which is exactly
 * why `docs/conventions.md` says to inject the clock.
 */
export async function recordEffect(tx: Tx, ctx: Ctx, input: EffectInput): Promise<boolean> {
  const now = ctx.clock.now();
  return insertIgnore(tx, {
    scope: input.scope,
    scopeId: input.scopeId,
    eventType: input.eventType,
    payload: input.payload,
    now,
    ...(input.delayMs ? { runAt: new Date(now.getTime() + input.delayMs) } : {}),
  });
}

/**
 * Lets a handler say what its attempt did, on its own row, for a console to
 * show later: which channels of a notification went out and why the rest did
 * not. Call it before returning or throwing; the next attempt overwrites it.
 *
 * The ledger itself never reads it. Status, attempts and the last error stay
 * the dispatcher's, so nothing a handler records here can mark a row done or
 * keep it from being retried.
 */
export async function recordEffectOutcome(
  ctx: Ctx,
  effect: Effect,
  outcome: unknown,
): Promise<void> {
  if (effect.leaseUntil && effect.leaseToken)
    await setOutcome(
      ctx.db,
      { ...effect, leaseUntil: effect.leaseUntil, leaseToken: effect.leaseToken },
      outcome,
      ctx.clock.now(),
    );
}

// ---------------------------------------------------------------------------
// Handler registry
// ---------------------------------------------------------------------------

const handlers = new Map<string, EffectHandler>();

const handlerKey = (scope: string, eventType: string) => `${scope}/${eventType}`;

/**
 * Registers the handler for one event type. Declared in
 * `core/<domain>/effects.ts`, which the `pnpm gen` effects bucket imports.
 */
export function registerEffectHandler(
  scope: string,
  eventType: string,
  handler: EffectHandler,
): void {
  handlers.set(handlerKey(scope, eventType), handler);
}

export function getEffectHandler(scope: string, eventType: string): EffectHandler | undefined {
  return handlers.get(handlerKey(scope, eventType));
}

export function registeredEffectTypes(): string[] {
  return [...handlers.keys()].sort();
}

/** Test helper. Never call this from app code. */
export function resetEffectHandlers(): void {
  handlers.clear();
}

// ---------------------------------------------------------------------------
// Dispatcher
// ---------------------------------------------------------------------------

export interface DispatcherOptions {
  /** Cooperative stop applies to the next claim, never abandons the current row. */
  signal?: AbortSignal | undefined;
  deadlineMs?: number;

  /** A post-commit fast path may dispatch its own effect, never unrelated work. */
  only?: EffectKey;
  /** Rows claimed per pass. */
  batchSize?: number;
  /**
   * Renewable lease. Crash recovery never grants more than the recorded cap.
   */
  leaseMs?: number;
  /** After this many attempts the row is parked as `unknown` for a human. */
  maxAttempts?: number;
  /** First retry delay; doubles each attempt up to `maxBackoffMs`. */
  baseBackoffMs?: number;
  maxBackoffMs?: number;
}

export interface DispatchReport {
  claimed: number;
  done: number;
  retried: number;
  parked: number;
}

const DEFAULTS = {
  batchSize: 20,
  leaseMs: 60_000,
  maxAttempts: 8,
  baseBackoffMs: 5_000,
  maxBackoffMs: 30 * 60_000,
} as const;

/** Exponential with a cap: 5s, 10s, 20s, … capped at 30 minutes. */
export function backoffMs(attempt: number, options: DispatcherOptions = {}): number {
  const base = options.baseBackoffMs ?? DEFAULTS.baseBackoffMs;
  const max = options.maxBackoffMs ?? DEFAULTS.maxBackoffMs;
  return Math.min(max, base * 2 ** Math.max(0, attempt - 1));
}

/**
 * Errors are stored, so they must be short and must never carry a secret. The
 * raw message is for 技术详情; the summary is what staff read, and comes only
 * from an error that says it in Chinese (`summaryOf`).
 */
function describeError(error: unknown): EffectFailure {
  const message = error instanceof Error ? error.message : String(error);
  return { error: message.slice(0, 500), summary: summaryOf(error)?.slice(0, 500) ?? null };
}

/** A handler that is not deployed (yet) in the process that ran the row. */
const NO_HANDLER = `后台程序里没有这类任务的处理逻辑，${UNEXPLAINED}`;

/**
 * One pass: claim what is due, run each handler, record the outcome.
 *
 * Claiming happens in its own short transaction that commits before any
 * handler runs, so no third-party call ever holds a row lock. Two dispatchers
 * running this concurrently never see the same row, because the claim uses
 * `FOR UPDATE SKIP LOCKED` and moves `next_run_at` past the lease before it
 * commits.
 */
async function executeLeased(
  ctx: Ctx,
  effect: Effect & Lease,
  handler: EffectHandler,
  leaseMs: number,
) {
  let lost = false,
    renewing = false;
  const lostError = () => new Error('任务执行权已失效，已停止后续操作');
  effect.assertOwned = async (external = false) => {
    if (lost || !(await stillOwned(ctx.db, effect, ctx.clock.now(), external))) {
      lost = true;
      throw lostError();
    }
  };
  const heartbeat = async () => {
    if (lost || renewing) return;
    renewing = true;
    try {
      const now = ctx.clock.now(),
        until = new Date(now.getTime() + leaseMs);
      if (await renewLease(ctx.db, effect, now, until)) effect.leaseUntil = until;
      else lost = true;
    } catch {
      lost = true;
      ctx.logger.warn({ effectId: effect.id }, 'effect lease renewal failed');
    } finally {
      renewing = false;
    }
  };
  const timer = setInterval(() => void heartbeat(), Math.max(10, Math.floor(leaseMs / 3)));
  timer.unref();
  try {
    if (effect.leaseUntil.getTime() <= ctx.clock.nowMs()) throw lostError();
    await handler(ctx, effect);
  } finally {
    clearInterval(timer);
  }
}

export async function dispatchEffectsOnce(
  ctx: Ctx,
  options: DispatcherOptions = {},
): Promise<DispatchReport> {
  const batchSize = options.batchSize ?? DEFAULTS.batchSize;
  const leaseMs = options.leaseMs ?? DEFAULTS.leaseMs;
  const maxAttempts = options.maxAttempts ?? DEFAULTS.maxAttempts;
  const report: DispatchReport = { claimed: 0, done: 0, retried: 0, parked: 0 };
  // Lease one row just before the handler runs. The back of a serial batch
  // must not spend its entire lease waiting for a slow first handler.
  const seen: number[] = [];
  for (let index = 0; index < batchSize; index += 1) {
    if (
      options.signal?.aborted ||
      (options.deadlineMs !== undefined && ctx.clock.nowMs() >= options.deadlineMs)
    )
      break;
    const [row] = await withTx(ctx.db, (tx) =>
      claimDue(tx, { maxAttempts, now: ctx.clock.now(), leaseMs, only: options.only, skip: seen }),
    );
    if (!row) break;
    seen.push(row.id);
    report.claimed += 1;
    if (row.parked) {
      report.parked++;
      ctx.logger.error(
        { effectId: row.id, attempts: row.attempts, leaseLosses: row.leaseLosses },
        'unsettled effect parked for review',
      );
      continue;
    }

    const effect: Effect & Lease = {
      id: row.id,
      scope: row.scope,
      scopeId: row.scopeId,
      eventType: row.eventType,
      payload: row.payload,
      attempts: row.attempts,
      previousOutcome: row.previousOutcome,
      previouslyDispatched: row.previouslyDispatched === true,
      leaseToken: row.leaseToken,
      leaseUntil: row.nextRunAt,
    };
    const handler = getEffectHandler(row.scope, row.eventType);
    const finishedAt = ctx.clock.now();

    if (!handler) {
      // A handler may simply not be deployed yet; retry, then park.
      const failure = {
        error: `no handler for ${row.scope}/${row.eventType}`,
        summary: NO_HANDLER,
      };
      await settleFailure(ctx.db, effect, failure, {
        maxAttempts: row.attemptLimit,
        options,
        now: finishedAt,
        report,
        ctx,
      });
      continue;
    }

    try {
      await executeLeased(ctx, effect, handler, leaseMs);
      if (await markDone(ctx.db, effect, ctx.clock.now())) report.done += 1;
    } catch (error) {
      ctx.logger.warn(
        {
          err: error,
          effectId: row.id,
          scope: row.scope,
          eventType: row.eventType,
          attempt: row.attempts,
        },
        'effect handler failed',
      );
      await settleFailure(ctx.db, effect, describeError(error), {
        maxAttempts: error instanceof NeedsReview ? effect.attempts : row.attemptLimit,
        options,
        now: ctx.clock.now(),
        report,
        ctx,
      });
    }
  }

  return report;
}

async function settleFailure(
  db: DbOrTx,
  effect: Effect & Lease,
  failure: EffectFailure,
  args: {
    maxAttempts: number;
    options: DispatcherOptions;
    now: Date;
    report: DispatchReport;
    ctx: Ctx;
  },
): Promise<void> {
  if (effect.attempts >= args.maxAttempts) {
    if (!(await markUnknown(db, effect, { ...failure, now: args.now }))) return;
    args.report.parked += 1;
    args.ctx.logger.error(
      { effectId: effect.id, scope: effect.scope, eventType: effect.eventType, ...failure },
      'effect parked as unknown after max attempts',
    );
    return;
  }
  const runAt = new Date(args.now.getTime() + backoffMs(effect.attempts, args.options));
  if (await scheduleRetry(db, effect, { ...failure, runAt, now: args.now }))
    args.report.retried += 1;
}

export interface DispatchRunOptions extends DispatcherOptions {
  /**
   * Stop before each new claim. An in-flight handler may still finish.
   */
  budgetMs?: number;
  /** A hard stop on batches per run, whatever the clock says. Default 100. */
  maxPasses?: number;
}

export interface DispatchRunReport extends DispatchReport {
  durationMs: number;
  overBudget: number;
  /** Batches claimed in this run. */
  passes: number;
  /**
   * How late the oldest row still waiting is, in ms, measured after the run:
   * `now - next_run_at` of the oldest pending, due, unleased row. `null` when
   * nothing is waiting. A number that grows run after run is a backlog.
   */
  oldestDueAgeMs: number | null;
}

const DEFAULT_BUDGET_MS = 4_000;

/**
 * The production dispatcher run: claim a batch, and while the batch came back
 * **full**, claim the next one straight away — until a batch comes back short
 * (nothing more is due) or the time budget is spent.
 *
 * Exactly one batch per tick would be a ceiling: 50 rows every 5 s is 10
 * effects/s per worker however long the queue is, and a paid order records
 * about six — under load the queue would only grow. The budget keeps the job's
 * promise that a run always returns.
 *
 * Time is `ctx.clock`, so a test drives the budget with a fake clock.
 */
export async function dispatchDueEffects(
  ctx: Ctx,
  options: DispatchRunOptions = {},
): Promise<DispatchRunReport> {
  const batchSize = options.batchSize ?? DEFAULTS.batchSize;
  const budgetMs = options.budgetMs ?? DEFAULT_BUDGET_MS;
  const startedAt = ctx.clock.nowMs();
  const total: DispatchRunReport = {
    durationMs: 0,
    overBudget: 0,
    claimed: 0,
    done: 0,
    retried: 0,
    parked: 0,
    passes: 0,
    oldestDueAgeMs: null,
  };
  const maxPasses = options.maxPasses ?? 100;
  for (let pass = 0; pass < maxPasses; pass += 1) {
    const report = await dispatchEffectsOnce(ctx, {
      ...options,
      deadlineMs: Math.min(options.deadlineMs ?? Infinity, startedAt + budgetMs),
    });
    if (report.claimed > 0) total.passes += 1;
    total.claimed += report.claimed;
    total.done += report.done;
    total.retried += report.retried;
    total.parked += report.parked;
    if (report.claimed < batchSize) break;
    if (ctx.clock.nowMs() - startedAt >= budgetMs) break;
  }
  total.durationMs = Math.max(0, ctx.clock.nowMs() - startedAt);
  total.overBudget = Number(total.durationMs > budgetMs);
  total.oldestDueAgeMs = await effectsBacklogMs(ctx);
  return total;
}

/**
 * The age of the oldest effect that is due and still waiting, in ms, or
 * `null` when none is. For the dispatcher's log line and the `readyz` detail.
 */
export async function effectsBacklogMs(ctx: Ctx): Promise<number | null> {
  const now = ctx.clock.now();
  const at = await oldestDue(ctx.db, now);
  return at === null ? null : Math.max(0, now.getTime() - at.getTime());
}

/**
 * Scopes whose `done` rows are kept for good, because code reads them back as
 * a record rather than as a ledger entry: `shipment` answers "has WeChat been
 * told about this shipment" (`payment.mini-trade.ts`), which a 修改发货信息 or
 * the last part of a split delivery asks months later if it likes.
 */
// `effects_prunable_idx` repeats this list in its predicate: change both together.
export const EFFECT_SCOPES_KEPT = ['shipment'] as const;

/**
 * Retention for the ledger, called nightly by `system.pruneEffects`.
 *
 * Only `done` rows older than `retentionDays` go. Parked and pending rows are
 * work, never history, and stay whatever their age. Deleting a done row frees
 * its `(scope, scope_id, event_type)` key, so "recorded exactly once" holds
 * within the retention window, not forever — acceptable because every
 * `recordEffect` sits beside a guarded state change that does not happen
 * twice, and the window is months.
 */
export async function pruneEffects(
  ctx: Ctx,
  input: { retentionDays: number; limit: number },
): Promise<number> {
  const before = new Date(ctx.clock.nowMs() - input.retentionDays * 24 * 60 * 60 * 1000);
  return pruneDone(ctx.db, { before, limit: input.limit, keepScopes: EFFECT_SCOPES_KEPT });
}

/** How many effects in `scopes` are parked, waiting for a person. */
export async function countParkedEffects(ctx: Ctx, scopes: readonly string[]): Promise<number> {
  return countParked(ctx.db, scopes);
}

/**
 * Drains the ledger until nothing is due. Only for tests and for a manual
 * "replay now" button — production runs `dispatchEffectsOnce` on a repeatable
 * job so one slow handler cannot starve the rest.
 */
export async function drainEffects(
  ctx: Ctx,
  options: DispatcherOptions & { maxPasses?: number } = {},
): Promise<DispatchReport> {
  const maxPasses = options.maxPasses ?? 50;
  const total: DispatchReport = { claimed: 0, done: 0, retried: 0, parked: 0 };
  for (let pass = 0; pass < maxPasses; pass += 1) {
    const report = await dispatchEffectsOnce(ctx, options);
    total.claimed += report.claimed;
    total.done += report.done;
    total.retried += report.retried;
    total.parked += report.parked;
    if (report.claimed === 0) break;
  }
  return total;
}

/**
 * What a console shows staff about a row's failure: the summary written with
 * it, or — for a row written before summaries existed, or by code that did not
 * say — a generic line. `null` when the row has no failure.
 */
export function effectErrorSummary(
  row: Pick<EffectConsoleRow, 'lastError' | 'lastErrorSummary'>,
  lead = '执行失败',
): string | null {
  if (row.lastError === null) return null;
  return row.lastErrorSummary ?? `${lead}，${UNEXPLAINED}`;
}

/**
 * What a console's 重试 says about the row it pressed on (AGENTS rule 12): the
 * re-queue it did, or why it did not — somebody else's retry already ran it, or
 * it is already waiting for the dispatcher — rather than one sentence for both.
 * The handler is not run here, so a re-queue is all it can claim.
 */
export function retryMessage(
  requeued: boolean,
  status: string,
  subject: '该任务' | '该发送记录',
): string {
  if (requeued) return '已重新排队，几秒内由后台执行，结果请稍后在列表里查看';
  if (status === 'done') return `${subject}已经执行成功，不需要再重试`;
  if (status === 'pending') return `${subject}已经在排队执行中，不需要再重试`;
  return `${subject}当前状态无法重试`;
}

export {
  findById as findEffectById,
  effectStates,
  findOne as findEffect,
  listByStatus as listEffectsByStatus,
  listEffects,
  retryEffect,
};
export { RETRYABLE_EFFECT_STATUSES } from './effects.repo';
export type { EffectConsoleRow, EffectDetailRow, EffectFailure, EffectListFilter, EffectRow };
