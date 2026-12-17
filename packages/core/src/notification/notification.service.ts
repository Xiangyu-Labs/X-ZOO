import { notificationConfig } from './notification.config';
import { currentData, type FanOutPayload } from './notification.delivery';
import { NotificationPreparationError } from './notification.prepare';
import { WechatPreparationError } from '../wechat';
import { randomUUID } from 'node:crypto';
import type { NotificationChannel } from '@shop/contracts/notification/schemas';
import type { Tx } from '@shop/db';
import { recordEffect, recordEffectOutcome, type Effect } from '../effects';
import type { Ctx } from '../kernel/context';
import { SummarizedError } from '../kernel/error-summary';
import * as repo from './notification.repo';
import type { NotificationChannels } from './notification.repo';
import { findNotificationEvent, type NotificationEvent } from './notification.registry';
import {
  DELIVERY_UNCERTAIN,
  DELIVERY_IN_PROGRESS,
  wechatCode,
  smsCode,
  failedChannelsInWords,
  IN_APP_WRITE_FAILED,
  outcomeOfThrown,
  renderInApp,
  sendSms,
  sendWechatMini,
  sendWechatOa,
  type ChannelOutcome,
} from './notification.send';
import { publishToAdmin, type AdminStreamEvent } from './notification.stream';
import { placeholdersIn, render, renderRoute } from './notification.render';

/**
 * One entry point for every domain: `notify(tx, ctx, input)`.
 *
 * ## Why it records an effect and sends nothing
 *
 * Anything that calls a third party happens after commit, via the effects
 * ledger, and a notification is the purest case of that rule. If sending were
 * inline:
 *
 * - a WeChat timeout would roll back the payment that triggered it;
 * - a customer who turned the template off would fail somebody's refund;
 * - and the send would happen before the transaction committed, so a rollback
 *   would leave a "your order shipped" message about an order that was never
 *   shipped.
 *
 * So `notify` writes one row in the caller's transaction and returns. The
 * dispatcher runs `fanOut` afterwards.
 *
 * ## Exactly once, in three layers
 *
 * 1. **Recording** is exactly-once: `effects` has `UNIQUE (scope, scope_id,
 *    event_type)`, so two racing dispatchers, two racing webhooks or a replayed
 *    payment notification all produce one row. The scope id carries the event
 *    code *and* the aggregate (`order_paid:order:1024`), which is what makes
 *    two different notifications about the same order two rows and the same
 *    notification twice one row.
 * 2. **Dispatch** is at-least-once. External sends reserve a durable ticket
 *    before calling the provider. Only an affirmative reply is proof;
 *    interrupted calls must be reconciled, not silently retried or accepted.
 * 3. **The in-app copy** is written inside the same short transaction that
 *    claims its key, so a crash between the two cannot duplicate a message in
 *    somebody's inbox.
 */

export const NOTIFICATION_SCOPE = 'notification';
export const NOTIFICATION_EVENT_TYPE = 'notification.send';

export interface NotifyInput {
  /** A code from the registry. An unknown code is logged and dropped, never thrown. */
  event: string;
  /**
   * What the notification is about. Becomes part of the effect key, so the same
   * event for the same aggregate is recorded once however many times it is
   * called.
   */
  subject: { scope: string; id: string | number };
  /** The recipient, for `audience: 'user'` events. Admin events resolve their own. */
  userId?: number;
  /** Everything the templates may substitute. Flattened to strings at send time. */
  data?: Record<string, unknown>;
}

/** The scope id: `<event>:<subject.scope>:<subject.id>`. */
export function notificationKey(input: NotifyInput): string {
  return `${input.event}:${input.subject.scope}:${input.subject.id}`;
}

/**
 * Records the intent to notify. Call it inside the business transaction.
 *
 * Returns whether this call created the row. Useful for a log line; never
 * branch on it for correctness — `false` only means somebody already asked for
 * the same notification, which is the outcome either way.
 */
export async function notify(tx: Tx, ctx: Ctx, input: NotifyInput): Promise<boolean> {
  const event = findNotificationEvent(input.event);
  if (!event) {
    // A domain asking for an event nobody declared is a bug, but it is not
    // worth failing an order over: the log line names it and the order ships.
    ctx.logger.warn({ event: input.event }, 'notify: unknown notification event');
    return false;
  }
  return recordEffect(tx, ctx, {
    scope: NOTIFICATION_SCOPE,
    scopeId: notificationKey(input),
    eventType: NOTIFICATION_EVENT_TYPE,
    payload: {
      event: input.event,
      deliveryVersion: 2,
      subject: { scope: input.subject.scope, id: String(input.subject.id) },
      ...(input.userId === undefined ? {} : { userId: input.userId }),
      data: input.data ?? {},
    },
  });
}

// ---------------------------------------------------------------------------
// the per-channel claim
// ---------------------------------------------------------------------------

export function claimKey(
  scopeId: string,
  channel: NotificationChannel,
  recipient: number | null,
): string {
  return `notify:sent:${scopeId}:${channel}:${recipient ?? 'none'}`;
}

// Fallback for old log rows. A legacy Redis marker alone never proves delivery.
export async function readClaimedChannels(
  ctx: Ctx,
  scopeId: string,
  recipients: readonly (number | null)[],
  channels: readonly NotificationChannel[],
): Promise<NotificationChannel[]> {
  const keys = channels.flatMap((channel) =>
    recipients.map((recipient) => ({ channel, key: claimKey(scopeId, channel, recipient) })),
  );
  const sent = await repo.sentKeys(
    ctx.db,
    keys.map((entry) => entry.key),
  );
  return [...new Set(keys.filter((entry) => sent.has(entry.key)).map((entry) => entry.channel))];
}

// ---------------------------------------------------------------------------
// fan-out
// ---------------------------------------------------------------------------

/** The stored outcome, or `null` for a row without one (or one this code cannot read). */
export function readOutcome(value: unknown): FanOutOutcome | null {
  if (typeof value !== 'object' || value === null) return null;
  const { sent, skipped, failed } = value as Partial<FanOutOutcome>;
  if (!Array.isArray(sent) || !Array.isArray(skipped) || !Array.isArray(failed)) return null;
  return { sent, skipped, failed };
}

/**
 * What one fan-out did with each of its event's channels. A channel the event
 * does not support appears in none of the lists.
 */
export interface FanOutOutcome {
  /** Went out: on this attempt, or on an earlier one whose claim still stands. */
  sent: NotificationChannel[];
  /** Did not apply (switched off, not configured, nobody to reach). Not retried. */
  skipped: { channel: NotificationChannel; reason: string }[];
  /** Could clear by trying again. The effect is retried. */
  failed: { channel: NotificationChannel; reason: string }[];
}

export interface FanOutReport extends FanOutOutcome {
  event: string;
  recipients: number;
}

/**
 * Runs one notification. Called by the effect handler and, in tests, directly.
 *
 * Throws only when at least one channel **failed** in a way that retrying could
 * fix, because that is the only signal the ledger understands. Everything that
 * merely did not apply — no openid, no SMS provider, a template the operator
 * left blank — comes back as `skipped` and the effect is done.
 *
 * Either way the per-channel outcome is written on the effect row first, so
 * the send log says what went out instead of inferring it from the row's
 * status: a `done` row whose SMS was skipped for want of a provider is a
 * failure the operator has to act on (AGENTS.md rule 9), not 已发送.
 */
export async function fanOut(ctx: Ctx, effect: Effect): Promise<FanOutReport> {
  const report = await deliver(ctx, effect);
  const outcome: FanOutOutcome = {
    sent: report.sent,
    skipped: report.skipped,
    failed: report.failed,
  };
  await recordEffectOutcome(ctx, effect, outcome);

  if (report.failed.length > 0) {
    // The ledger keeps the raw reasons for 技术详情; staff read the summary.
    throw new SummarizedError(failureMessage(report.failed), failedChannelsInWords(report.failed));
  }
  return report;
}

const FAILURE_PREFIX = '通知发送失败：';

/**
 * The error a failed fan-out throws, which the ledger keeps as `last_error`:
 * `通知发送失败：sms isv.X；wechatOa 40001: invalid credential`. It keeps the
 * channels' raw reasons for whoever reads the table or the log;
 * {@link parseFailureMessage} takes it apart again for the send log, which
 * shows it in Chinese. The two live together so the format cannot drift.
 */
export function failureMessage(failed: FanOutOutcome['failed']): string {
  return `${FAILURE_PREFIX}${failed.map((f) => `${f.channel} ${f.reason}`).join('；')}`;
}

const CHANNEL_IDS: readonly NotificationChannel[] = ['inApp', 'wechatOa', 'wechatMini', 'sms'];

/** {@link failureMessage} back into its channels, or `null` for any other error. */
export function parseFailureMessage(text: string): FanOutOutcome['failed'] | null {
  if (!text.startsWith(FAILURE_PREFIX)) return null;
  const failed: FanOutOutcome['failed'] = [];
  for (const part of text.slice(FAILURE_PREFIX.length).split('；')) {
    const space = part.indexOf(' ');
    const channel = CHANNEL_IDS.find((id) => id === part.slice(0, space));
    const last = failed.at(-1);
    if (space > 0 && channel !== undefined) failed.push({ channel, reason: part.slice(space + 1) });
    // A reason that itself contained `；` belongs to the channel before it.
    else if (last) last.reason = `${last.reason}；${part}`;
    else return null;
  }
  return failed.length > 0 ? failed : null;
}

async function deliver(ctx: Ctx, effect: Effect): Promise<FanOutReport> {
  const payload = effect.payload as FanOutPayload | null;
  const code = payload?.event ?? '';
  const event = findNotificationEvent(code);
  const report: FanOutReport = { event: code, recipients: 0, sent: [], skipped: [], failed: [] };

  if (!event) {
    ctx.logger.warn({ code, effectId: effect.id }, 'fanOut: event no longer registered');
    return report;
  }

  const prior = readOutcome(effect.previousOutcome);
  if (prior) {
    report.sent.push(...prior.sent);
    report.skipped.push(...prior.skipped.filter((e) => !report.sent.includes(e.channel)));
  }
  const open = (channel: NotificationChannel) =>
    !report.sent.includes(channel) &&
    !report.skipped.some((entry) => entry.channel === channel) &&
    !report.failed.some((entry) => entry.channel === channel);
  const skipAll = (reason: string) =>
    report.skipped.push(...event.channels.filter(open).map((channel) => ({ channel, reason })));
  // Before durable receipts a partial send could outlive its Redis marker.
  // Resetting attempts is not a fresh dispatch. Hold undocumented recipients for review.
  if (effect.previouslyDispatched && event.audience === 'user') {
    const confirmed = await readClaimedChannels(
      ctx,
      effect.scopeId,
      [payload?.userId ?? null],
      event.channels,
    );
    for (const channel of confirmed.filter(open)) report.sent.push(channel);
    const uncertain = await repo.uncertainReceipts(ctx.db, [effect.id]);
    for (const channel of event.channels.filter(open)) {
      if (
        uncertain.some((r) => r.key === claimKey(effect.scopeId, channel, payload?.userId ?? null))
      )
        report.failed.push({ channel, reason: DELIVERY_UNCERTAIN });
    }
  }
  const legacy = payload?.deliveryVersion !== 2 && effect.previouslyDispatched === true;
  if (legacy) {
    for (const channel of event.channels.filter(open))
      report.failed.push({ channel, reason: DELIVERY_UNCERTAIN });
    return report;
  }
  const template = await ensureTemplate(ctx, event);
  if (!template.isEnabled) {
    skipAll('template disabled');
    return report;
  }
  const channels = template.channels;

  const recipients =
    event.audience === 'admin'
      ? (await repo.findAdminRecipients(ctx.db, event.permission ?? '')).map((row) => row.id)
      : [payload?.userId ?? 0].filter((id) => id > 0);
  report.recipients = recipients.length;

  if (recipients.length === 0) {
    // Nobody to tell. For an admin event that means no account holds the atom,
    // which is a configuration statement, not a failure.
    skipAll(event.audience === 'admin' ? 'no admin recipients' : 'no user');
    return report;
  }

  // -- in-app, per recipient ------------------------------------------------
  for (const channel of event.channels.filter(open)) {
    if (
      !channels[channel]?.enabled ||
      (prior && !prior.failed.some((item) => item.channel === channel))
    )
      report.skipped.push({ channel, reason: 'channel disabled' });
  }
  // Freeze the first selection before the first side effect. An interrupted dispatch
  // may resume its unfinished channels but must not acquire a newly enabled one.
  if (effect.leaseUntil)
    await recordEffectOutcome(ctx, effect, {
      sent: report.sent,
      skipped: report.skipped,
      failed: event.channels
        .filter(open)
        .map((channel) => ({ channel, reason: DELIVERY_IN_PROGRESS })),
    });
  if (open('inApp')) {
    try {
      const data = await currentData(ctx, payload);
      if (!data) {
        skipAll('stale notification');
        return report;
      }
      await deliverInApp(ctx, { effect, event, channels, data, recipients, report });
    } catch (error) {
      // Like an outbound channel, a failed in-app write must not cost the
      // channels after it; the effect is retried for it all the same.
      ctx.logger.warn({ err: error, event: event.code }, 'in-app notification write failed');
      report.failed.push({ channel: 'inApp', reason: IN_APP_WRITE_FAILED });
    }
  }

  // -- the outbound channels, user audience only ----------------------------
  if (event.audience === 'user') {
    const userId = recipients[0] ?? null;
    for (const channel of ['wechatOa', 'wechatMini', 'sms'] as const) {
      if (!event.channels.includes(channel) || !open(channel)) continue;
      await effect.assertOwned?.();
      const key = claimKey(effect.scopeId, channel, userId);
      try {
        const data = await currentData(ctx, payload);
        if (!data) {
          skipAll('stale notification');
          return report;
        }
        const now = ctx.clock.now();
        const ticket = randomUUID();
        const owned = await repo.reserveDeliveries(ctx.db, [
          {
            key,
            ticket,
            effectId: effect.id,
            state: 'sending',
            createdAt: now,
            updatedAt: now,
          },
        ]);
        if (!owned.has(key)) {
          const prior = await repo.priorDelivery(ctx.db, key, now);
          if (prior === 'sent') report.sent.push(channel);
          else
            report.failed.push({
              channel,
              reason: prior === 'sending' ? DELIVERY_IN_PROGRESS : DELIVERY_UNCERTAIN,
            });
          continue;
        }
        await effect.assertOwned?.(true);
        const outcome = await runChannel(ctx, channel, { event, channels, userId, data });
        const state =
          outcome.kind === 'sent' ? 'sent' : outcome.kind === 'uncertain' ? 'uncertain' : null;
        if (!(await repo.finishDelivery(ctx.db, key, ticket, state, ctx.clock.now()))) {
          report.failed.push({ channel, reason: DELIVERY_UNCERTAIN });
        } else if (outcome.kind === 'sent') report.sent.push(channel);
        else if (outcome.kind === 'skipped')
          report.skipped.push({ channel, reason: outcome.reason });
        else report.failed.push({ channel, reason: outcome.reason });
      } catch (error) {
        ctx.logger.warn({ err: error, key }, 'notification delivery receipt unavailable');
        report.failed.push({ channel, reason: DELIVERY_UNCERTAIN });
      }
    }
  }
  return report;
}

async function runChannel(
  ctx: Ctx,
  channel: 'wechatOa' | 'wechatMini' | 'sms',
  input: {
    event: NotificationEvent;
    channels: NotificationChannels;
    userId: number | null;
    data: Record<string, string>;
  },
): Promise<ChannelOutcome | { kind: 'uncertain'; reason: string }> {
  try {
    if (channel === 'wechatOa') return await sendWechatOa(ctx, input);
    if (channel === 'wechatMini') return await sendWechatMini(ctx, input);
    const result = await sendSms(ctx, input);
    if (result.kind === 'failed' && ['THREW', 'TRANSPORT'].includes(smsCode(result.reason) ?? '')) {
      return { kind: 'uncertain', reason: DELIVERY_UNCERTAIN };
    }
    return result;
  } catch (error) {
    if (error instanceof NotificationPreparationError || error instanceof WechatPreparationError) {
      ctx.logger.warn({ err: error, channel }, 'notification preparation failed');
      return { kind: 'failed', reason: 'notification preparation failed' };
    }
    const result = outcomeOfThrown(channel, error);
    if (result.kind === 'failed' && wechatCode(result.reason) === null) {
      ctx.logger.warn({ err: error, channel }, 'notification provider result unconfirmed');
      return { kind: 'uncertain', reason: DELIVERY_UNCERTAIN };
    }
    return result;
  }
}

/**
 * Writes the in-app copies and pushes them to any connected bell.
 *
 * The message and proof are one transaction. A failed insert leaves neither;
 * a retry writes only the missing recipients and pushes only the new rows.
 */
async function deliverInApp(
  ctx: Ctx,
  args: {
    effect: Effect;
    event: NotificationEvent;
    channels: NotificationChannels;
    data: Record<string, string>;
    recipients: readonly number[];
    report: FanOutReport;
  },
): Promise<void> {
  const { event, channels, data, recipients, report } = args;
  const { title, content } = renderInApp(event, channels, data);
  // A placeholder with nothing behind it renders empty (NOTIF-005), which keeps
  // the message readable but hides the sender's bug: say so where an operator
  // looking at a half-empty 站内信 will find it (NOTIF-007).
  const blank = placeholdersIn(
    `${channels.inApp?.title || event.defaults.title} ${channels.inApp?.body || event.defaults.body}`,
  ).filter((name) => (data[name] ?? '') === '');
  if (blank.length > 0) {
    ctx.logger.warn({ event: event.code, blank }, 'notification rendered with blank variables');
  }
  // The in-app link stays a **path**: the bell and the message centre are both
  // inside the app, and an absolute URL there would send the operator on a
  // round trip through the public origin. Only the WeChat channels absolutise.
  const link = render(event.link ?? '', data);
  // The mini program opens `data.route` (docs/mini/pages.md §3.4).
  const route = event.route ? renderRoute(event.route, data) : null;
  if (event.route && route === null) {
    ctx.logger.warn({ event: event.code }, 'notification route did not render to a valid route');
  }
  const now = ctx.clock.now();

  const rows = await ctx.withTx(async (tx) => {
    const ids = [...new Set(recipients)].sort((a, b) => a - b);
    const keyOf = (recipient: number) => claimKey(args.effect.scopeId, 'inApp', recipient);
    const inserted = await repo.reserveDeliveries(
      tx,
      ids.map((id) => ({
        key: keyOf(id),
        ticket: randomUUID(),
        effectId: args.effect.id,
        state: 'sent',
        createdAt: now,
        updatedAt: now,
      })),
    );
    const claimed = ids.filter((id) => inserted.has(keyOf(id)));
    return repo.insertMessages(
      tx,
      claimed.map((recipient) => ({
        code: event.code,
        audience: event.audience,
        ...(event.audience === 'user' ? { userId: recipient } : { adminId: recipient }),
        title,
        content,
        data: { ...data, ...(link === '' ? {} : { link }), ...(route ? { route } : {}) },
      })),
      now,
    );
  });
  report.sent.push('inApp');

  if (event.audience !== 'admin') return;
  const createdAt = now.toISOString();
  for (const row of rows) {
    if (row.adminId === null) continue;
    const streamEvent: AdminStreamEvent = {
      id: String(row.id),
      type: event.code,
      title,
      body: content,
      ...(link === '' ? {} : { link }),
      createdAt,
    };
    await publishToAdmin(ctx, row.adminId, streamEvent);
  }
}

export async function pruneInbox(ctx: Ctx, limit: number) {
  const { retentionDays, cleanupEnabled } = await ctx.config.get(notificationConfig);
  if (!retentionDays) return { eligible: 0, removed: 0, preview: true };
  const cutoff = new Date(ctx.clock.now().getTime() - retentionDays * 86400_000);
  const counts = await ctx.withTx((tx) => repo.pruneMessages(tx, cutoff, limit, !cleanupEnabled));
  return { ...counts, preview: !cleanupEnabled };
}

/**
 * Reads the template row, seeding it from the registry when it is missing.
 *
 * Seeding on read rather than in a migration means a new event ships with the
 * code that sends it and needs no data change; `ON CONFLICT DO UPDATE` makes
 * two dispatchers doing it at once harmless.
 */
export async function ensureTemplate(
  ctx: Ctx,
  event: NotificationEvent,
): Promise<{ channels: NotificationChannels; isEnabled: boolean }> {
  const existing = await repo.findTemplate(ctx.db, event.code);
  if (existing) {
    return { channels: effectiveChannels(event, existing.channels), isEnabled: existing.isEnabled };
  }

  const seeded = defaultChannels(event);
  await ctx.withTx((tx) =>
    repo.upsertTemplates(tx, [
      {
        code: event.code,
        name: event.name,
        description: event.description,
        audience: event.audience,
        channels: seeded,
        variables: [...event.variables],
      },
    ]),
  );
  return { channels: seeded, isEnabled: true };
}

/**
 * What a freshly seeded template looks like: in-app on with the registry's
 * wording, everything else present but off and unconfigured.
 *
 * In-app is the only channel that can be on by default, because it is the only
 * one that needs no credential, cannot cost money and cannot reach somebody who
 * did not ask to hear from us.
 */
export function defaultChannels(event: NotificationEvent): NotificationChannels {
  const channels: NotificationChannels = {
    inApp: { enabled: true, title: event.defaults.title, body: event.defaults.body },
  };
  if (event.channels.includes('wechatOa')) channels.wechatOa = { enabled: false, templateKey: '' };
  if (event.channels.includes('wechatMini')) {
    channels.wechatMini = { enabled: false, templateKey: '' };
  }
  if (event.channels.includes('sms')) channels.sms = { enabled: false, templateCode: '' };
  return channels;
}

/**
 * The row's channels laid over the event's defaults.
 *
 * A row can exist without naming every channel its event supports. The
 * reference-data seed writes template shells — code, name, variables — with
 * `channels = {}`, so that 通知管理 lists them before anything has been sent;
 * and an event can gain a channel after its row was written. A channel the row
 * does not mention takes its default (in-app on with the registry's wording,
 * the outbound ones off) instead of reading as "switched off", which would
 * silence the event with no switch in the admin to turn it back on. A channel
 * the row does name is the operator's, and wins whole.
 */
export function effectiveChannels(
  event: NotificationEvent,
  stored: NotificationChannels | undefined,
): NotificationChannels {
  return { ...defaultChannels(event), ...stored };
}
