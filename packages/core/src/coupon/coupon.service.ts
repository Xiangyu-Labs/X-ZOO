import { createHash } from 'node:crypto';
import type {
  AdminUserCoupon,
  AdminUserCouponListQuery,
  ApplicableCoupon,
  ApplicableCouponsBody,
  ApplicableCouponsResult,
  ClaimResult,
  ClaimableCoupon,
  ClaimableCouponListQuery,
  CouponGrantBatchBody,
  CouponGrantPreviewBody,
  CouponGrantPreviewResult,
  CouponGrantBatchResult,
  CouponGrantBody,
  CouponGrantResult,
  CouponRevokeResult,
  CouponTemplateDetail,
  CouponTemplateForm,
  CouponTemplateListItem,
  CouponTemplateListQuery,
  CouponTemplateStatusBody,
  MyCouponListQuery,
  UserCoupon,
} from '@shop/contracts/coupon/schemas';
import {
  MAX_GRANT_AUDIENCE,
  couponGrantBatchResult,
  couponGrantResult,
} from '@shop/contracts/coupon/schemas';
import type { PageQuery } from '@shop/contracts/conventions';
import type { DbOrTx, Tx } from '@shop/db';
import { DomainError } from '../kernel/errors';
import { SummarizedError } from '../kernel/error-summary';
import { Money } from '../kernel/money';
import { requireUserId, requireAdminId, type Ctx } from '../kernel/context';
import {
  isClaimWindowOpen,
  quoteLines,
  windowForIssue,
  type CouponLine,
  type CouponTerms,
} from './coupon.rules';
import * as user from '../user';
import * as repo from './coupon.repo';

/**
 * Coupon domain services.
 *
 * Plain functions taking `(ctx, input)` — no classes, no module-level state —
 * so a route file is the one line `docs/conventions.md` asks for
 * (`handle(route, (ctx, { query }) => couponService.adminList(ctx, query))`)
 * and a test needs nothing but `createTestCtx()`.
 *
 * Shape to copy:
 *  - the service decides, the repo states. Every `if` about a row count is
 *    here; every SQL statement is in `coupon.repo.ts`.
 *  - anything that changes state is wrapped in exactly one `ctx.withTx`, at the
 *    top. Nested services reuse it (`withTx` reuses an open transaction).
 *  - the row → DTO mapping is one small function per shape at the bottom, so
 *    "what does the wire look like" is answered in one place.
 */

// ---------------------------------------------------------------------------
// admin — templates
// ---------------------------------------------------------------------------

export async function adminList(
  ctx: Ctx,
  query: CouponTemplateListQuery,
): Promise<{ items: CouponTemplateListItem[]; total: number; page: number; pageSize: number }> {
  const { rows, total } = await repo.listTemplates(ctx.db, {
    keyword: query.keyword,
    status: asArray(query.status),
    scope: query.scope,
    claimMode: query.claimMode,
    sortBy: query.sortBy,
    sortOrder: query.sortOrder,
    ...pageBounds(query),
  });
  const issued = await repo.issuedCounts(
    ctx.db,
    rows.map((r) => r.id),
  );
  return {
    items: rows.map((row) => toListItem(row, issued.get(row.id) ?? 0)),
    total,
    page: query.page,
    pageSize: query.pageSize,
  };
}

export async function adminDetail(ctx: Ctx, input: { id: string }): Promise<CouponTemplateDetail> {
  const id = Number(input.id);
  const row = await repo.findTemplate(ctx.db, id);
  if (!row) throw new DomainError('COUPON_TEMPLATE_NOT_FOUND');
  const [links, issued] = await Promise.all([
    repo.scopeLinks(ctx.db, id),
    repo.issuedCounts(ctx.db, [id]),
  ]);
  return toDetail(row, issued.get(id) ?? 0, links);
}

export async function adminCreate(
  ctx: Ctx,
  body: CouponTemplateForm,
): Promise<CouponTemplateDetail> {
  return ctx.withTx(async (tx) => {
    const links = scopeLinksOf(body);
    await assertScopeLinksExist(tx, links);
    const now = ctx.clock.now();
    const row = await repo.insertTemplate(tx, {
      ...templateValues(body),
      createdAt: now,
      updatedAt: now,
    });
    await repo.replaceScopeLinks(tx, row.id, links);
    return toDetail(row, 0, { productIds: body.productIds, categoryIds: body.categoryIds });
  });
}

/**
 * Edit.
 *
 * The one interesting line is the supply: resetting
 * `remain_count = total_count` on every edit would let renaming a 1000-coupon
 * campaign that had 3 left hand out 997 more. So the *delta* is applied — raise
 * the total by 100 and 100 more become claimable; lower it and the remainder
 * shrinks, floored at zero. The row is locked first, so the delta lands on
 * what claims actually left.
 */
export async function adminUpdate(
  ctx: Ctx,
  input: { id: string },
  body: CouponTemplateForm,
): Promise<CouponTemplateDetail> {
  const id = Number(input.id);
  return ctx.withTx(async (tx) => {
    const current = await repo.lockTemplate(tx, id);
    if (!current) throw new DomainError('COUPON_TEMPLATE_NOT_FOUND');

    const values = templateValues(body);
    values.supplyDebt = 0;
    if (!body.isUnlimitedSupply) {
      const claimed =
        current.totalCount === null || current.remainingCount === null
          ? 0
          : current.totalCount - current.remainingCount + current.supplyDebt;
      const net = body.totalCount! - claimed;
      values.remainingCount = Math.max(0, net);
      values.supplyDebt = Math.max(0, -net);
    }
    values.updatedAt = ctx.clock.now();

    const links = scopeLinksOf(body);
    await assertScopeLinksExist(tx, links);

    const { won } = await repo.updateTemplate(tx, id, values);
    if (!won) throw new DomainError('COUPON_TEMPLATE_NOT_FOUND');
    await repo.replaceScopeLinks(tx, id, links);

    const row = (await repo.findTemplate(tx, id))!;
    const issued = await repo.issuedCounts(tx, [id]);
    return toDetail(row, issued.get(id) ?? 0, {
      productIds: body.productIds,
      categoryIds: body.categoryIds,
    });
  });
}

export async function adminSetStatus(
  ctx: Ctx,
  input: { id: string },
  body: CouponTemplateStatusBody,
): Promise<CouponTemplateDetail> {
  const id = Number(input.id);
  return ctx.withTx(async (tx) => {
    const { won } = await repo.setTemplateStatus(tx, {
      id,
      // Guarded on where it is coming *from*: two operators toggling at once
      // cannot both be told they did it.
      from: body.status === 'active' ? ['draft', 'disabled'] : ['draft', 'active'],
      to: body.status,
      now: ctx.clock.now(),
    });
    const row = await repo.findTemplate(tx, id);
    if (!row) throw new DomainError('COUPON_TEMPLATE_NOT_FOUND');
    if (!won && row.status !== body.status) throw new DomainError('COUPON_TEMPLATE_NOT_FOUND');
    const [links, issued] = await Promise.all([
      repo.scopeLinks(tx, id),
      repo.issuedCounts(tx, [id]),
    ]);
    return toDetail(row, issued.get(id) ?? 0, links);
  });
}

/**
 * Soft delete. The coupons already in wallets are untouched — `user_coupons`
 * snapshots title, amount and window, so they keep working — which is exactly
 * why `user_coupons.template_id` is `ON DELETE RESTRICT` and this is not a
 * `DELETE`.
 */
export async function adminDelete(ctx: Ctx, input: { id: string }): Promise<void> {
  const id = Number(input.id);
  await ctx.withTx(async (tx) => {
    const { won } = await repo.softDeleteTemplate(tx, { id, now: ctx.clock.now() });
    if (!won) throw new DomainError('COUPON_TEMPLATE_NOT_FOUND');
  });
}

/**
 * Hand coupons to named users.
 *
 * All-or-nothing on supply: if the template runs out part way through, the
 * whole call is refused rather than reporting "granted 7 of 200". Users who
 * are already at `per_user_limit` are *skipped*, not an error — that is the
 * normal outcome of selecting a group that overlaps a previous grant.
 */
export async function adminGrant(
  ctx: Ctx,
  input: { id: string },
  body: CouponGrantBody,
): Promise<CouponGrantResult> {
  return confirmGrant(
    ctx,
    input,
    body,
    (v) => couponGrantResult.parse(v),
    async (tx, template) => {
      const userIds = body.userIds.map(Number);
      const known = await repo.existingUserIds(tx, userIds);
      const unknown = userIds.filter((userId) => !known.has(userId));
      if (unknown.length > 0) {
        throw new DomainError('COUPON_GRANT_USER_UNKNOWN', {
          details: { userIds: unknown.map(String) },
        });
      }
      return grantInTx(tx, ctx, template, userIds);
    },
  );
}

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const issuer = (ctx: Ctx) => (ctx.actor.kind === 'system' ? null : requireAdminId(ctx));

/** Keep only an irreversible request fingerprint and the business receipt.
 * Concurrent duplicates serialize before any supply/eligibility checks: an
 * acknowledged grant remains replayable after later changes to the template. */
async function confirmGrant<T extends CouponGrantResult>(
  ctx: Ctx,
  input: { id: string },
  body: CouponGrantBody | CouponGrantBatchBody,
  parse: (raw: unknown) => T,
  issue: (tx: Tx, template: repo.TemplateRow) => Promise<T>,
): Promise<T> {
  const adminId = issuer(ctx);
  const templateId = Number(input.id);
  const operationId = body.operationId;
  const fingerprint = hash([adminId, templateId, body]);
  return ctx.withTx(async (tx) => {
    await repo.lockGrant(tx, operationId);
    const previous = await repo.grantReceipt(tx, operationId);
    if (previous) {
      if (previous.fingerprint !== fingerprint)
        throw new DomainError('COUPON_GRANT_OPERATION_CHANGED');
      return parse(previous.result);
    }
    const template = await repo.findTemplate(tx, templateId);
    if (!template) throw new DomainError('COUPON_TEMPLATE_NOT_FOUND');
    const result = await issue(tx, template);
    await repo.recordGrant(tx, {
      operationId,
      adminId,
      templateId,
      fingerprint,
      result,
      createdAt: ctx.clock.now(),
    });
    return result;
  });
}

export async function adminGrantReceipt(ctx: Ctx, input: { id: string; operationId: string }) {
  const adminId = issuer(ctx);
  const row = await repo.grantReceipt(ctx.db, input.operationId);
  return {
    result:
      row && row.adminId === adminId && row.templateId === Number(input.id) ? row.result : null,
  };
}

async function grantAudience(ctx: Ctx, tx: Tx, body: CouponGrantPreviewBody) {
  const filter = body.scope === 'all' ? {} : body.filter;
  const userIds = await user.userIdsForFilter(ctx, tx, filter, MAX_GRANT_AUDIENCE);
  if (!userIds.length) throw new DomainError('COUPON_GRANT_AUDIENCE_EMPTY');
  if (userIds.length > MAX_GRANT_AUDIENCE)
    throw new DomainError('COUPON_GRANT_AUDIENCE_TOO_LARGE', {
      details: { max: MAX_GRANT_AUDIENCE },
    });
  return userIds.sort((a, b) => a - b);
}

function audienceToken(
  ctx: Ctx,
  template: repo.TemplateRow,
  body: CouponGrantPreviewBody,
  userIds: readonly number[],
) {
  return hash([
    issuer(ctx),
    template,
    body.scope,
    body.scope === 'filter' ? body.filter : null,
    userIds,
  ]);
}

export async function adminGrantPreview(
  ctx: Ctx,
  input: { id: string },
  body: CouponGrantPreviewBody,
): Promise<CouponGrantPreviewResult> {
  return ctx.withTx(async (tx) => {
    const template = await repo.findTemplate(tx, Number(input.id));
    if (!template) throw new DomainError('COUPON_TEMPLATE_NOT_FOUND');
    const userIds = await grantAudience(ctx, tx, body);
    return { matched: userIds.length, audienceToken: audienceToken(ctx, template, body, userIds) };
  });
}

/** Compare both membership and template terms after taking normal issuance locks. */
export async function adminGrantBatch(
  ctx: Ctx,
  input: { id: string },
  body: CouponGrantBatchBody,
): Promise<CouponGrantBatchResult> {
  return confirmGrant(
    ctx,
    input,
    body,
    (v) => couponGrantBatchResult.parse(v),
    async (tx, template) => {
      const userIds = await grantAudience(ctx, tx, body);
      if (body.expectedMatched !== userIds.length)
        throw new DomainError('COUPON_GRANT_AUDIENCE_CHANGED');
      const result = await grantInTx(tx, ctx, template, userIds, body);
      return { ...result, matched: userIds.length };
    },
  );
}

/** One coupon to each user, in the caller's transaction. Shared by both grant routes. */
async function grantInTx(
  tx: Tx,
  ctx: Ctx,
  template: repo.TemplateRow,
  userIds: readonly number[],
  confirmation?: CouponGrantBatchBody,
): Promise<CouponGrantResult> {
  const sortedUserIds = [...new Set(userIds)].sort((a, b) => a - b);
  if (sortedUserIds.length === 0) return { granted: 0, skippedUserIds: [] };

  const now = ctx.clock.now();
  await repo.lockIssueSlots(tx, { templateId: template.id, userIds: sortedUserIds });
  const latest = await repo.lockTemplate(tx, template.id);
  if (!latest) throw new DomainError('COUPON_TEMPLATE_NOT_FOUND');
  if (
    confirmation &&
    audienceToken(ctx, latest, confirmation, sortedUserIds) !== confirmation.audienceToken
  )
    throw new DomainError('COUPON_GRANT_AUDIENCE_CHANGED');
  template = latest;
  if (template.validTo && template.validTo < now)
    throw new DomainError('COUPON_CLAIM_WINDOW_CLOSED');
  const states = await repo.claimStatesForUsers(tx, {
    templateId: template.id,
    userIds: sortedUserIds,
  });

  const skipped = new Set<number>();
  const eligible: { userId: number; claimSlot: number }[] = [];
  for (const userId of sortedUserIds) {
    const state = states.get(userId) ?? { nextSlot: 1, held: 0 };
    if (template.perUserLimit !== null && state.held >= template.perUserLimit) {
      skipped.add(userId);
    } else {
      eligible.push({ userId, claimSlot: state.nextSlot });
    }
  }

  if (eligible.length === 0) {
    return { granted: 0, skippedUserIds: sortedUserIds.map(String) };
  }

  const window = windowForIssue(template, now);
  const insertedUserIds = await repo.insertUserCoupons(
    tx,
    eligible.map(({ userId, claimSlot }) => ({
      templateId: template.id,
      userId,
      claimSlot,
      sourceKind: 'admin_grant' as const,
      title: template.name,
      discountAmount: template.discountAmount,
      minSpend: template.minSpend,
      status: 'unused' as const,
      validFrom: window.from,
      validTo: window.to,
      createdAt: now,
      updatedAt: now,
    })),
  );

  if (insertedUserIds.length < eligible.length) {
    const insertedSet = new Set(insertedUserIds);
    for (const { userId } of eligible) {
      if (!insertedSet.has(userId)) skipped.add(userId);
    }
  }

  if (insertedUserIds.length > 0 && !template.isUnlimitedSupply) {
    const { won } = await repo.takeManyFromSupply(tx, {
      templateId: template.id,
      count: insertedUserIds.length,
      now,
    });
    if (!won) throw new DomainError('COUPON_SOLD_OUT');
  }

  const skippedUserIds = sortedUserIds.filter((id) => skipped.has(id)).map(String);
  return { granted: insertedUserIds.length, skippedUserIds };
}

/**
 * 作废 a coupon the console handed out, the inverse of a grant: the coupon
 * leaves the wallet, its unit goes back to the supply, and it stops counting
 * against the holder's per-user limit. Only `admin_grant` coupons nobody has
 * spent; a gift or a claimed coupon has its own owner (the refund, the
 * shopper). `revoked: 0` when the coupon stopped being unused between the
 * check and the update — spent at that instant, or revoked by a second click.
 */
export async function adminRevokeUserCoupon(
  ctx: Ctx,
  input: { id: string },
): Promise<CouponRevokeResult> {
  const id = Number(input.id);
  return ctx.withTx(async (tx) => {
    const coupon = await repo.findUserCoupon(tx, id);
    if (!coupon) throw new DomainError('COUPON_NOT_FOUND');
    if (coupon.sourceKind !== 'admin_grant') throw new DomainError('COUPON_NOT_REVOCABLE');
    if (coupon.status === 'revoked') return { revoked: 0 };
    if (coupon.status !== 'unused') throw new DomainError('COUPON_NOT_REVOCABLE');

    const revoked = await repo.revokeGrantedCoupon(tx, { id, now: ctx.clock.now() });
    ctx.logger.info({ userCouponId: id, revoked }, 'admin-granted coupon revoked');
    return { revoked };
  });
}

export async function adminListUserCoupons(
  ctx: Ctx,
  query: AdminUserCouponListQuery,
): Promise<{ items: AdminUserCoupon[]; total: number; page: number; pageSize: number }> {
  const { rows, total } = await repo.adminListUserCoupons(ctx.db, {
    templateId: query.templateId ? Number(query.templateId) : undefined,
    userId: query.userId ? Number(query.userId) : undefined,
    status: asArray(query.status),
    sortBy: query.sortBy,
    sortOrder: query.sortOrder,
    ...pageBounds(query),
  });
  const terms = await repo.templateTermsFor(
    ctx.db,
    rows.map((r) => r.templateId),
  );
  return {
    items: rows.map((row) => ({
      ...toUserCoupon(row, termsOf(terms, row.templateId)),
      userId: String(row.userId),
      userNickname: row.userNickname,
      sourceOrderId: row.sourceOrderId === null ? null : String(row.sourceOrderId),
    })),
    total,
    page: query.page,
    pageSize: query.pageSize,
  };
}

// ---------------------------------------------------------------------------
// storefront
// ---------------------------------------------------------------------------

/**
 * The coupons one order earned.
 *
 * The caller (`order.query.service.ts`) has already resolved `:id` and proved
 * the order is this shopper's, which is why this takes ids rather than the
 * route's params: the coupon domain has no business reading `orders`.
 *
 * Empty is a normal answer, so there is no "not found" here at all — an order
 * that earned nothing and an order whose gift templates were all sold out look
 * the same to the buyer, and both are true.
 */
export async function listOrderGifts(
  ctx: Ctx,
  input: { orderId: number; userId: number },
): Promise<{ items: UserCoupon[] }> {
  const rows = await repo.listOrderGiftCoupons(ctx.db, input);
  const terms = await repo.templateTermsFor(
    ctx.db,
    rows.map((row) => row.templateId),
  );
  return { items: rows.map((row) => toUserCoupon(row, termsOf(terms, row.templateId))) };
}

export async function manualOfferStates(ctx: Ctx, ids: readonly string[]) {
  const rows = await repo.manualOfferStates(ctx.db, {
    userId: requireUserId(ctx),
    templateIds: [...new Set(ids.map(Number))],
    now: ctx.clock.now(),
  });
  return rows.map(({ id, claimedCount, active, supplied, perUserLimit, hasUsable }) => ({
    templateId: String(id),
    claimedCount,
    hasUsable,
    canClaim: active && supplied && (perUserLimit === null || claimedCount < perUserLimit),
    soldOut: active && !supplied,
  }));
}

/**
 * The 领券中心, and a DIY component's picked coupons when `ids` is given. Either
 * way it is the same claimable filter, so a picked template that has stopped
 * being claimable drops out rather than showing a button that would refuse.
 */
export async function listClaimable(
  ctx: Ctx,
  query: ClaimableCouponListQuery,
): Promise<{ items: ClaimableCoupon[]; total: number; page: number; pageSize: number }> {
  const now = ctx.clock.now();
  const { rows, total } = await repo.listClaimable(ctx.db, {
    now,
    ids: query.ids?.map(Number),
    productId: query.productId === undefined ? undefined : Number(query.productId),
    ...pageBounds(query),
  });
  const items = await withCallerState(ctx, rows);
  return { items, total, page: query.page, pageSize: query.pageSize };
}

/** Which products a coupon template covers: `eligibleLineIndexes`'s input, without the amounts. */
export interface CouponProductScope {
  scope: 'all_products' | 'categories' | 'products';
  /** Non-empty only for `scope = 'products'`. */
  productIds: number[];
  /** Non-empty only for `scope = 'categories'`, matched against a product's direct categories. */
  categoryIds: number[];
}

/**
 * The product scope of template `templateId`, for the 商品列表's `couponId` filter
 * (我的优惠券「去使用」) — the same terms `quote` applies at checkout.
 *
 * Null for an unknown template and for a draft, which was never issued, so no
 * shopper holds one and its scope is not the storefront's to show. A disabled or
 * deleted template still answers: coupons already in wallets stay spendable.
 */
export async function productScope(
  ctx: Ctx,
  templateId: number,
): Promise<CouponProductScope | null> {
  const status = await repo.templateStatus(ctx.db, templateId);
  if (status === null || status === 'draft') return null;
  const terms = await repo.templateTerms(ctx.db, templateId);
  return { scope: terms.scope, productIds: terms.productIds, categoryIds: terms.categoryIds };
}

/**
 * New-user coupons, for the registration banner.
 *
 * `canClaim` is always false: these are issued by `grantNewUser` when the
 * account is created, never claimed by hand. The list exists so the storefront
 * can advertise what signing up is worth.
 */
export async function listNewUser(ctx: Ctx): Promise<{ items: ClaimableCoupon[] }> {
  const now = ctx.clock.now();
  const rows = await repo.listIssuableByMode(ctx.db, { mode: 'new_user', now });
  const items = await withCallerState(ctx, rows);
  return {
    items: items.map((item) => ({ ...item, canClaim: item.canClaim === null ? null : false })),
  };
}

/**
 * Claim one coupon.
 *
 * Four refusals, in the order the checks get cheaper to be wrong about, and
 * then two that only the database can answer. Everything runs in one
 * transaction so the loser of either race leaves nothing behind.
 */
export async function claim(ctx: Ctx, input: { id: string }): Promise<ClaimResult> {
  const userId = requireUserId(ctx);
  const templateId = Number(input.id);
  const now = ctx.clock.now();

  return ctx.withTx(async (tx) => {
    const template = await repo.findTemplate(tx, templateId);
    if (!template || template.status !== 'active') {
      throw new DomainError('COUPON_TEMPLATE_NOT_FOUND');
    }
    if (template.claimMode !== 'manual') throw new DomainError('COUPON_NOT_CLAIMABLE');
    if (!isClaimWindowOpen(template, now)) throw new DomainError('COUPON_CLAIM_WINDOW_CLOSED');

    const outcome = await issueOne(tx, ctx, { template, userId, sourceKind: 'claim' });
    if (outcome.kind === 'limit-reached') {
      throw new DomainError('COUPON_PER_USER_LIMIT_REACHED');
    }
    if (outcome.kind === 'sold-out') throw new DomainError('COUPON_SOLD_OUT');

    return {
      coupon: toUserCoupon(outcome.coupon, await repo.templateTerms(tx, templateId)),
      remainingCount: outcome.remainingCount,
    };
  });
}

export async function listMine(
  ctx: Ctx,
  query: MyCouponListQuery,
): Promise<{ items: UserCoupon[]; total: number; page: number; pageSize: number }> {
  const userId = requireUserId(ctx);
  const { rows, total } = await repo.listUserCoupons(ctx.db, {
    userId,
    state: query.state,
    now: ctx.clock.now(),
    ...pageBounds(query),
  });
  const terms = await repo.templateTermsFor(
    ctx.db,
    rows.map((r) => r.templateId),
  );
  return {
    items: rows.map((row) => toUserCoupon(row, termsOf(terms, row.templateId))),
    total,
    page: query.page,
    pageSize: query.pageSize,
  };
}

/**
 * The 新人券 the signed-in shopper still holds unused, soonest to expire
 * first, at most `limit`. What the DIY 新人券 block shows a shopper who has
 * registered (DECOR-015: per shopper, never cached). Read-only.
 */
export async function listHeldNewUser(ctx: Ctx, limit: number): Promise<UserCoupon[]> {
  const userId = requireUserId(ctx);
  const rows = await repo.listUnusedBySource(ctx.db, {
    userId,
    sourceKind: 'gift_new_user',
    now: ctx.clock.now(),
    limit,
  });
  const terms = await repo.templateTermsFor(
    ctx.db,
    rows.map((r) => r.templateId),
  );
  return rows.map((row) => toUserCoupon(row, termsOf(terms, row.templateId)));
}

/** How many coupons the checkout picker will consider. Beyond this nobody scrolls. */
const PICKER_LIMIT = 100;

/**
 * The checkout picker: every spendable coupon, each with what it would take
 * off this cart and why it would not.
 *
 * Unusable coupons come back too, greyed out. Hiding them is how a customer
 * ends up asking support where their coupon went.
 */
export async function listApplicable(
  ctx: Ctx,
  body: ApplicableCouponsBody,
): Promise<ApplicableCouponsResult> {
  const userId = requireUserId(ctx);
  const now = ctx.clock.now();
  // The server owns the catalogue: a line's categories are looked up from its
  // product, never taken from the body. A client-sent list would be both
  // missing (the confirm page has none to send) and a client-controlled
  // eligibility input. `categoryIds` on the body is accepted and ignored.
  const productIds = body.lines.map((line) => Number(line.productId));
  const categories = await repo.productCategoryIds(ctx.db, productIds);
  const lines: CouponLine[] = body.lines.map((line, index) => ({
    productId: productIds[index]!,
    categoryIds: categories.get(productIds[index]!) ?? [],
    amount: Money.parse(line.amount),
  }));

  // Bound memory, not the candidate set: even the last page can be the only
  // page with an applicable coupon. Immutable descending ids make stable cursors.
  let beforeId: number | undefined;
  const items: ApplicableCoupon[] = [];
  for (;;) {
    const rows: repo.UserCouponRow[] = await repo.listSpendableUserCoupons(ctx.db, {
      userId,
      now,
      limit: PICKER_LIMIT,
      ...(beforeId === undefined ? {} : { beforeId }),
    });
    const terms = await repo.templateTermsFor(
      ctx.db,
      rows.map((r) => r.templateId),
    );

    const page: ApplicableCoupon[] = rows.map((row) => {
      const applicability = termsOf(terms, row.templateId);
      const outcome = quoteLines(couponTerms(row, applicability), lines);
      return {
        coupon: toUserCoupon(row, applicability),
        usable: outcome.ok,
        discount: (outcome.ok ? outcome.discount : Money.ZERO).toString(),
        eligibleLineIndexes: outcome.eligibleLineIndexes,
        reason: outcome.ok ? null : outcome.reason,
      };
    });

    items.push(...page);
    // Best offer first; a coupon the shopper cannot use never outranks one they can.
    items.sort((a, b) => {
      if (a.usable !== b.usable) return a.usable ? -1 : 1;
      const byDiscount = Money.parse(b.discount).compare(Money.parse(a.discount));
      return byDiscount !== 0 ? byDiscount : Number(a.coupon.id) - Number(b.coupon.id);
    });

    if (items.length > PICKER_LIMIT) items.length = PICKER_LIMIT;
    if (rows.length < PICKER_LIMIT) break;
    beforeId = rows.at(-1)!.id;
  }
  return { items, subtotal: Money.sum(lines.map((line) => line.amount)).toString() };
}

// ---------------------------------------------------------------------------
// domain API — what other domains call (re-exported from index.ts)
// ---------------------------------------------------------------------------

export interface QuoteInput {
  userCouponId: number;
  userId: number;
  lines: readonly CouponLine[];
}

export interface QuoteResult {
  discount: Money;
  eligibleLineIndexes: number[];
  eligibleSubtotal: Money;
}

/**
 * What this coupon takes off this cart. Pure read — it writes nothing, so
 * checkout can call it while pricing and again while confirming.
 *
 * The *amounts* come from the wallet row (a snapshot taken when the coupon was
 * issued, so re-pricing a campaign never changes a coupon already held); the
 * *scope* comes from the live template, resolved at read time.
 */
export async function quote(ctx: Ctx, input: QuoteInput): Promise<QuoteResult> {
  const row = await repo.findUserCoupon(ctx.db, input.userCouponId);
  if (!row || row.userId !== input.userId) throw new DomainError('COUPON_NOT_FOUND');

  const now = ctx.clock.now();
  if (row.status !== 'unused' || row.validFrom > now || row.validTo < now) {
    throw new DomainError('COUPON_NOT_USABLE');
  }

  const outcome = quoteLines(
    couponTerms(row, await repo.templateTerms(ctx.db, row.templateId)),
    input.lines,
  );
  if (!outcome.ok) {
    throw new DomainError(outcome.reason, {
      details:
        outcome.reason === 'COUPON_MIN_SPEND_NOT_MET' ? { minSpend: row.minSpend } : undefined,
    });
  }
  return {
    discount: outcome.discount,
    eligibleLineIndexes: outcome.eligibleLineIndexes,
    eligibleSubtotal: outcome.eligibleSubtotal,
  };
}

export interface RedeemInput {
  userCouponId: number;
  userId: number;
  /** For the log line only: the link lives on `orders.user_coupon_id` (SCHEMA.md §6.4). */
  orderId: number;
}

/**
 * Spend the coupon, inside the caller's order transaction.
 *
 * One conditional update; zero affected rows throws `COUPON_NOT_USABLE`, which
 * aborts the caller's transaction and therefore the order. Called by checkout
 * from `createOrder`, because pricing must not write, and redemption must not
 * happen anywhere but the order's own transaction.
 *
 * The argument order is `(tx, ctx, input)` to match `recordEffect` — the other
 * platform primitive a domain calls from inside somebody else's transaction.
 */
export async function redeem(tx: Tx, ctx: Ctx, input: RedeemInput): Promise<void> {
  const now = ctx.clock.now();
  const { won } = await repo.redeemUserCoupon(tx, {
    id: input.userCouponId,
    userId: input.userId,
    now,
  });
  if (!won) throw new DomainError('COUPON_NOT_USABLE');
  ctx.logger.info(
    { userCouponId: input.userCouponId, orderId: input.orderId, userId: input.userId },
    'coupon redeemed',
  );
}

export interface ReleaseInput {
  userCouponId: number;
  orderId: number;
}

export interface ReleaseResult {
  /** False when the coupon was not in `used` — an already-released coupon, or never spent. */
  released: boolean;
}

/**
 * Give the coupon back on cancel or refund.
 *
 * Returns `{ released }` instead of throwing, because this runs behind the
 * effects ledger and the ledger retries: a second call must be a no-op, not a
 * failure. A caller that has to fail loudly (QUEUE-006 wants the stock restore
 * and the coupon return to roll back together) checks the flag and throws its
 * own error.
 *
 * A coupon whose window closed while it sat on the order comes back `expired`,
 * not `unused` — see `releaseUserCoupon` in the repo for why.
 */
export async function release(tx: Tx, ctx: Ctx, input: ReleaseInput): Promise<ReleaseResult> {
  const { won } = await repo.releaseUserCoupon(tx, {
    id: input.userCouponId,
    now: ctx.clock.now(),
  });
  ctx.logger.info(
    { userCouponId: input.userCouponId, orderId: input.orderId, released: won },
    'coupon release',
  );
  return { released: won };
}

export async function revokePurchasedUnits(tx: Tx, orderItemId: number, keep: number, now: Date) {
  await repo.revokePurchasedUnits(tx, orderItemId, keep, now);
}

/**
 * Take back the purchased and gift coupons an order earned and nobody has spent, when the
 * order is fully refunded (REFUND-020). The inverse of `grantOrderGifts`: each
 * revoked coupon goes back to its template's supply. Spent ones stay spent —
 * the order they were spent on stands. Idempotent: a replayed settlement finds
 * nothing left to revoke.
 */
export async function revokeOrderGifts(
  tx: Tx,
  ctx: Ctx,
  input: { orderId: number },
): Promise<{ revoked: number }> {
  const revoked = await repo.revokeOrderGiftCoupons(tx, {
    orderId: input.orderId,
    now: ctx.clock.now(),
  });
  if (revoked > 0) {
    ctx.logger.info({ orderId: input.orderId, revoked }, 'order gift coupons revoked on refund');
  }
  return { revoked };
}

/**
 * Issue every active new-user coupon to a freshly registered account. Called by
 * sign-in inside the registration transaction.
 *
 * Idempotent by "already holds one from this template", which is what makes a
 * retried registration issue nothing the second time (USER-002). Never throws:
 * a sold-out welcome coupon must not fail a registration.
 */
export async function grantNewUser(tx: Tx, ctx: Ctx, userId: number): Promise<number> {
  const now = ctx.clock.now();
  const templates = await repo.listIssuableByMode(tx, { mode: 'new_user', now });
  let granted = 0;
  for (const template of templates) {
    const outcome = await issueOne(tx, ctx, {
      template,
      userId,
      sourceKind: 'gift_new_user',
    });
    if (outcome.kind === 'issued') granted += 1;
    else
      ctx.logger.warn(
        { templateId: template.id, userId, why: outcome.kind },
        'new-user coupon not issued',
      );
  }
  return granted;
}

/**
 * Quote every template attached to a coupon product, per purchased unit.
 * This is an availability check, not a reservation: the paid hook checks
 * supply and limits again and fails the delivery if anything changed.
 */
export async function quotePurchases(
  db: DbOrTx,
  userId: number,
  quantities: Map<number, number>,
  now: Date,
): Promise<Map<number, repo.PurchaseTerms[]>> {
  if (!quantities.size) return new Map();
  const links = await repo.purchaseLinks(db, [...quantities.keys()]);
  const result = new Map<number, repo.PurchaseTerms[]>();
  const terms = await repo.templateTermsFor(
    db,
    links.map((link) => link.template.id),
  );
  const counts = new Map<number, number>();
  const held = await repo.claimedCounts(db, {
    templateIds: [...new Set(links.map((link) => link.template.id))],
    userId,
  });
  const unavailable = () =>
    new DomainError('ORDER_ITEM_UNAVAILABLE', { message: '优惠券商品暂时无法发放，请稍后再试' });
  for (const { productId, template } of links) {
    const count = (counts.get(template.id) ?? 0) + (quantities.get(productId) ?? 0);
    counts.set(template.id, count);
    if (
      template.deletedAt ||
      template.status !== 'active' ||
      !isClaimWindowOpen(template, now) ||
      (!template.isUnlimitedSupply && (template.remainingCount ?? 0) < count) ||
      (template.perUserLimit !== null &&
        count + (held.get(template.id) ?? 0) > template.perUserLimit)
    )
      throw unavailable();

    const applicability = terms.get(template.id);
    if (!applicability || applicability.scope !== template.scope) throw unavailable();
    result.set(productId, [
      ...(result.get(productId) ?? []),
      {
        templateId: template.id,
        name: template.name,
        discountAmount: template.discountAmount,
        minSpend: template.minSpend,
        validityMode: template.validityMode,
        validFrom: iso(template.validFrom),
        validTo: iso(template.validTo),
        validDays: template.validDays,
        applicability,
      },
    ]);
  }
  if (result.size !== quantities.size) throw unavailable();
  return result;
}

interface Purchase {
  terms: readonly repo.PurchaseTerms[];
  orderItemId: number;
  templateIds: readonly number[];
  firstUnit: number;
  count: number;
}

function unavailablePurchase(orderItemId: number): never {
  const message = `优惠券商品暂未发放，订单明细 ${orderItemId}：请核对购券模板、有效期、剩余数量及限领数量后重试`;
  throw new SummarizedError(message, message);
}

export interface OrderGiftInput {
  userId: number;
  orderId: number;
  /** Products in the paid order; `product_gift_coupons` maps them to templates. */
  productIds: readonly number[];
  /**
   * What the order actually paid. Required because `order_gift` templates carry
   * `gift_min_order_amount`, which cannot be evaluated without it.
   */
  paidAmount: Money;
}

/**
 * Issue the gift coupons a paid order earns: the ones attached to the products
 * bought, plus every active `order_gift` template whose threshold the order
 * meets. Called from the order-paid effect handler.
 *
 * Idempotent through `user_coupons_order_gift_uq` — unique on
 * `(source_order_id, template_id)` where `source_kind = 'gift_order'` — so
 * replaying the payment callback issues nothing more. Without it a repeated
 * callback would grant the gifts twice.
 *
 * Never throws: the order is already paid, and a coupon that could not be
 * issued is a support ticket, not a failed payment.
 */
export async function grantOrderGifts(
  tx: Tx,
  ctx: Ctx,
  input: OrderGiftInput,
): Promise<{ granted: number }> {
  return grantOrderEntitlements(tx, ctx, input, []);
}

/** Mandatory purchased units and optional gifts share one template lock
 * order. A missing purchase rolls the entire virtual shipment back. */
export async function grantOrderEntitlements(
  tx: Tx,
  ctx: Ctx,
  input: OrderGiftInput,
  purchases: readonly Purchase[],
): Promise<{ granted: number }> {
  const now = ctx.clock.now();
  const fromProducts = await repo.listProductGiftTemplates(tx, {
    productIds: input.productIds,
    now,
  });
  const fromOrderValue = await repo.listIssuableByMode(tx, { mode: 'order_gift', now });

  const candidates = new Map<number, repo.TemplateRow>();
  for (const template of fromProducts) candidates.set(template.id, template);
  for (const template of fromOrderValue) {
    const threshold = template.giftMinOrderAmount;
    if (threshold !== null && input.paidAmount.lt(Money.parse(threshold))) continue;
    candidates.set(template.id, template);
  }

  const units = new Map<
    number,
    { orderItemId: number; unit: number; terms: repo.PurchaseTerms }[]
  >();
  const receipts = purchases.length
    ? await repo.purchaseReceipts(tx, input.orderId, input.userId)
    : [];
  const proven = new Set(receipts.map((r) => `${r.orderItemId}:${r.templateId}:${r.unit}`));
  for (const line of purchases) {
    if (!line.templateIds.length) unavailablePurchase(line.orderItemId);
    for (const templateId of new Set(line.templateIds)) {
      const todo = units.get(templateId) ?? [];
      for (let unit = line.firstUnit; unit < line.firstUnit + line.count; unit++) {
        if (!proven.has(`${line.orderItemId}:${templateId}:${unit}`)) {
          const terms = line.terms.find((term) => term.templateId === templateId);
          if (!terms) unavailablePurchase(line.orderItemId);
          todo.push({ orderItemId: line.orderItemId, unit, terms });
        }
      }
      if (todo.length) units.set(templateId, todo);
    }
  }
  let granted = 0;
  const ordered = [...new Set([...candidates.keys(), ...units.keys()])].sort((a, b) => a - b);
  for (const templateId of ordered) {
    const todo = units.get(templateId);
    if (todo) {
      await repo.lockIssueSlot(tx, { templateId, userId: input.userId });
      const purchased = await repo.lockTemplate(tx, templateId);
      if (!purchased || purchased.status !== 'active' || !isClaimWindowOpen(purchased, now))
        unavailablePurchase(todo[0]!.orderItemId);

      const state = await repo.claimState(tx, { templateId, userId: input.userId });
      const failedLine = todo[0]!.orderItemId;
      if (purchased.perUserLimit !== null && state.held + todo.length > purchased.perUserLimit)
        unavailablePurchase(failedLine);
      if (
        !purchased.isUnlimitedSupply &&
        !(await repo.takeManyFromSupply(tx, { templateId, count: todo.length, now })).won
      )
        unavailablePurchase(failedLine);
      // Stay below the query parameter ceiling and require each receipt. A
      // single conflicting slot rolls the whole sale back with its supply.
      const chunk = 300;
      for (let i = 0; i < todo.length; i += chunk) {
        const batch = todo.slice(i, i + chunk);
        const rows = batch.map(({ orderItemId, unit, terms }, j) => {
          const window = windowForIssue(
            {
              ...terms,
              validFrom: terms.validFrom === null ? null : new Date(terms.validFrom),
              validTo: terms.validTo === null ? null : new Date(terms.validTo),
            },
            now,
          );
          if (!(window.to > window.from && window.to >= now)) unavailablePurchase(orderItemId);
          return {
            templateId,
            userId: input.userId,
            claimSlot: state.nextSlot + i + j,
            sourceKind: 'purchase' as const,
            sourceOrderId: input.orderId,
            sourceOrderItemId: orderItemId,
            sourceUnit: unit,
            title: terms.name,
            discountAmount: terms.discountAmount,
            minSpend: terms.minSpend,
            purchaseScope: terms.applicability,
            status: 'unused' as const,
            validFrom: window.from,
            validTo: window.to,
            createdAt: now,
            updatedAt: now,
          };
        });
        const inserted = await repo.insertUserCoupons(tx, rows);
        if (inserted.length !== rows.length) unavailablePurchase(failedLine);
        granted += inserted.length;
      }
    }
    const template = candidates.get(templateId);
    if (!template) continue;
    const outcome = await issueOne(tx, ctx, {
      template,
      userId: input.userId,
      sourceKind: 'gift_order',
      sourceOrderId: input.orderId,
    });
    if (outcome.kind === 'issued') granted += 1;
    else {
      ctx.logger.info(
        { templateId: template.id, orderId: input.orderId, why: outcome.kind },
        'order gift coupon not issued',
      );
    }
  }
  return { granted };
}

// ---------------------------------------------------------------------------
// issuing — the one place a user_coupons row is created
// ---------------------------------------------------------------------------

type IssueOutcome =
  | { kind: 'issued'; coupon: repo.UserCouponRow; remainingCount: number | null }
  | { kind: 'limit-reached' }
  | { kind: 'sold-out' };

/**
 * Put one coupon in a wallet. Every path — claim, admin grant, new-user gift,
 * order gift — comes through here, so the per-user limit and the supply are
 * enforced once.
 *
 * **Order matters.** The insert happens *before* the supply is decremented:
 *
 *  - insert first, and a per-user-limit loser (its `claim_slot` already taken)
 *    is refused without having consumed a coupon from the supply;
 *  - decrement second, and its loser gives the inserted row straight back,
 *    inside the same transaction.
 *
 * The reverse order leaks supply on every concurrent double-claim by one user.
 * COUPON-008 is the test that pins this down.
 */
async function issueOne(
  tx: Tx,
  ctx: Ctx,
  input: {
    template: repo.TemplateRow;
    userId: number;
    sourceKind: repo.UserCouponRow['sourceKind'];
    sourceOrderItemId?: number;
    sourceUnit?: number;
    sourceOrderId?: number;
  },
): Promise<IssueOutcome> {
  const { template, userId } = input;
  const now = ctx.clock.now();

  await repo.lockIssueSlot(tx, { templateId: template.id, userId });

  const { nextSlot: slot, held } = await repo.claimState(tx, {
    templateId: template.id,
    userId,
  });
  if (
    (input.sourceKind === 'gift_new_user' && slot > 1) ||
    (template.perUserLimit !== null && held >= template.perUserLimit)
  ) {
    return { kind: 'limit-reached' };
  }

  const window = windowForIssue(template, now);
  const coupon = await repo.insertUserCoupon(tx, {
    templateId: template.id,
    userId,
    claimSlot: slot,
    sourceKind: input.sourceKind,
    ...(input.sourceOrderId === undefined ? {} : { sourceOrderId: input.sourceOrderId }),
    ...(input.sourceOrderItemId === undefined
      ? {}
      : { sourceOrderItemId: input.sourceOrderItemId, sourceUnit: input.sourceUnit }),
    title: template.name,
    discountAmount: template.discountAmount,
    minSpend: template.minSpend,
    status: 'unused',
    validFrom: window.from,
    validTo: window.to,
    createdAt: now,
    updatedAt: now,
  });
  // `null` means a unique index refused it: another claim took this slot, or
  // this order already earned this gift. Both mean "nothing more to issue".
  if (!coupon) return { kind: 'limit-reached' };

  if (template.isUnlimitedSupply) return { kind: 'issued', coupon, remainingCount: null };

  const { won, remainingCount } = await repo.takeOneFromSupply(tx, {
    templateId: template.id,
    now,
  });
  if (!won) {
    // The row above must not survive a supply that turned out to be empty.
    // `claim` and `adminGrant` throw, which would roll it back anyway, but
    // `grantNewUser` and `grantOrderGifts` deliberately do not — a sold-out
    // welcome coupon must not fail a registration — so `issueOne` undoes its
    // own insert rather than relying on how the caller reacts.
    await repo.deleteUserCoupon(tx, coupon.id);
    return { kind: 'sold-out' };
  }
  return { kind: 'issued', coupon, remainingCount };
}

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

/** Validate referenced product and category ids before replacing coupon scope links. */
async function assertScopeLinksExist(
  tx: Tx,
  links: { productIds: readonly number[]; categoryIds: readonly number[] },
): Promise<void> {
  const uniqueProductIds = [...new Set(links.productIds)];
  if (uniqueProductIds.length > 0) {
    const foundProducts = await repo.existingLiveProductIds(tx, uniqueProductIds);
    if (foundProducts.size !== uniqueProductIds.length) {
      throw new DomainError('CATALOG_PRODUCT_NOT_FOUND');
    }
  }
  const uniqueCategoryIds = [...new Set(links.categoryIds)];
  if (uniqueCategoryIds.length > 0) {
    const foundCategories = await repo.existingLiveCategoryIds(tx, uniqueCategoryIds);
    if (foundCategories.size !== uniqueCategoryIds.length) {
      throw new DomainError('CATALOG_CATEGORY_NOT_FOUND');
    }
  }
}

export async function existingLiveTemplateIds(
  db: DbOrTx,
  templateIds: readonly number[],
): Promise<Set<number>> {
  return repo.existingLiveTemplateIds(db, templateIds);
}

/** The form carries ids as decimal strings; the columns are bigints. */
function scopeLinksOf(body: CouponTemplateForm): { productIds: number[]; categoryIds: number[] } {
  return {
    productIds: body.productIds.map(Number),
    categoryIds: body.categoryIds.map(Number),
  };
}

function pageBounds(query: PageQuery): { offset: number; limit: number } {
  return { offset: (query.page - 1) * query.pageSize, limit: query.pageSize };
}

/** `status=a&status=b` reaches the service as an array; one value as a scalar. */
function asArray<T extends string>(value: T | readonly T[] | undefined): T[] | undefined {
  if (value === undefined) return undefined;
  return Array.isArray(value) ? [...value] : [value as T];
}

/** A template whose rows vanished (soft-deleted mid-page) degrades to "applies to everything". */
function termsOf(terms: Map<number, repo.TemplateTerms>, templateId: number): repo.TemplateTerms {
  return terms.get(templateId) ?? { scope: 'all_products', productIds: [], categoryIds: [] };
}

/** The wallet row supplies the money, the template supplies the applicability. */
function couponTerms(row: repo.UserCouponRow, applicability: repo.TemplateTerms): CouponTerms {
  applicability = row.purchaseScope ?? applicability;
  return {
    scope: applicability.scope,
    productIds: applicability.productIds,
    categoryIds: applicability.categoryIds,
    discountAmount: Money.parse(row.discountAmount),
    minSpend: Money.parse(row.minSpend),
  };
}

/** Adds the caller's own claim state to a list of templates. `null` for an anonymous caller. */
async function withCallerState(
  ctx: Ctx,
  rows: readonly repo.TemplateRow[],
): Promise<ClaimableCoupon[]> {
  const userId = ctx.actor.kind === 'user' ? ctx.actor.id : null;
  // One query for the page, not one per template.
  const held =
    userId === null
      ? new Map<number, number>()
      : await repo.claimedCounts(ctx.db, { templateIds: rows.map((row) => row.id), userId });
  return rows.map((row) => {
    const claimedCount = userId === null ? null : (held.get(row.id) ?? 0);
    return {
      templateId: String(row.id),
      name: row.name,
      discountAmount: row.discountAmount,
      minSpend: row.minSpend,
      scope: row.scope,
      validityMode: row.validityMode,
      validFrom: iso(row.validFrom),
      validTo: iso(row.validTo),
      validDays: row.validDays,
      claimTo: iso(row.claimTo),
      isUnlimitedSupply: row.isUnlimitedSupply,
      remainingCount: row.remainingCount,
      perUserLimit: row.perUserLimit,
      claimedCount,
      canClaim:
        claimedCount === null
          ? null
          : row.claimMode === 'manual' &&
            (row.perUserLimit === null || claimedCount < row.perUserLimit),
    };
  });
}

// ---------------------------------------------------------------------------
// row -> wire
// ---------------------------------------------------------------------------

function iso(value: Date | null): string | null {
  return value === null ? null : value.toISOString();
}

function toListItem(row: repo.TemplateRow, issuedCount: number): CouponTemplateListItem {
  return {
    id: String(row.id),
    name: row.name,
    scope: row.scope,
    claimMode: row.claimMode,
    status: row.status,
    discountAmount: row.discountAmount,
    minSpend: row.minSpend,
    validityMode: row.validityMode,
    validFrom: iso(row.validFrom),
    validTo: iso(row.validTo),
    validDays: row.validDays,
    claimFrom: iso(row.claimFrom),
    claimTo: iso(row.claimTo),
    isUnlimitedSupply: row.isUnlimitedSupply,
    totalCount: row.totalCount,
    remainingCount: row.remainingCount,
    issuedCount,
    perUserLimit: row.perUserLimit,
    giftMinOrderAmount: row.giftMinOrderAmount,
    sortOrder: row.sortOrder,
    createdAt: row.createdAt.toISOString(),
  };
}

function toDetail(
  row: repo.TemplateRow,
  issuedCount: number,
  links: { productIds: readonly (number | string)[]; categoryIds: readonly (number | string)[] },
): CouponTemplateDetail {
  return {
    ...toListItem(row, issuedCount),
    productIds: links.productIds.map(String),
    categoryIds: links.categoryIds.map(String),
  };
}

function toUserCoupon(row: repo.UserCouponRow, applicability: repo.TemplateTerms): UserCoupon {
  applicability = row.purchaseScope ?? applicability;
  return {
    id: String(row.id),
    templateId: String(row.templateId),
    title: row.title,
    discountAmount: row.discountAmount,
    minSpend: row.minSpend,
    scope: applicability.scope,
    status: row.status,
    sourceKind: row.sourceKind,
    validFrom: row.validFrom.toISOString(),
    validTo: row.validTo.toISOString(),
    usedAt: iso(row.usedAt),
    createdAt: row.createdAt.toISOString(),
  };
}

/** Turns a validated form into the column values, with the shape rules already guaranteed by zod. */
function templateValues(body: CouponTemplateForm): repo.NewTemplateValues {
  const limited = !body.isUnlimitedSupply;
  return {
    name: body.name,
    scope: body.scope,
    claimMode: body.claimMode,
    status: body.status,
    discountAmount: body.discountAmount,
    minSpend: body.minSpend,
    validityMode: body.validityMode,
    validFrom: body.validFrom ? new Date(body.validFrom) : null,
    validTo: body.validTo ? new Date(body.validTo) : null,
    validDays: body.validDays ?? null,
    claimFrom: body.claimFrom ? new Date(body.claimFrom) : null,
    claimTo: body.claimTo ? new Date(body.claimTo) : null,
    isUnlimitedSupply: body.isUnlimitedSupply,
    totalCount: limited ? body.totalCount! : null,
    remainingCount: limited ? body.totalCount! : null,
    perUserLimit: body.perUserLimit ?? null,
    giftMinOrderAmount: body.giftMinOrderAmount ?? null,
    sortOrder: body.sortOrder,
  };
}
