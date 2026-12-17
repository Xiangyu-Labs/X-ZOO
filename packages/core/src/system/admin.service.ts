import type {
  AdminForm,
  AdminListItem,
  AdminListQuery,
  AdminMutationResult,
  AdminPasswordBody,
  AdminSelfProfile,
  AdminStatusBody,
  PasswordChangeResult,
  ProfileForm,
  ProfilePasswordBody,
} from '@shop/contracts/system/schemas';
import type { Ctx } from '../kernel/context';
import { requireAdminId } from '../kernel/context';
import { DomainError } from '../kernel/errors';
import { isUniqueViolation } from '../kernel/pg-errors';
import { fromId, toId } from '../kernel/ids';
import type { DbOrTx } from '@shop/db';
import * as authAdminRepo from '../auth/admin.repo';
import { DEFAULT_BCRYPT_COST, hashPassword, verifyPassword } from '../auth/password';
import { effectivePermissions } from '../auth/rbac';
import {
  authority,
  cleanup,
  invalidate,
  assertMayManageAdmin,
  assertRolesWithinOwnGrants,
} from './grant-guard';
import * as repo from './system.repo';

/**
 * Admin accounts.
 *
 * Three rules, and they are the only reason this file is longer than a CRUD
 * wrapper:
 *
 * 1. A password or grant change advances the version checked on every
 *    authenticated request; removing old keys is a retryable optimization.
 * 2. **Disabling an account ends its sessions too.** Otherwise "停用" means
 *    "cannot log in again", which is not what an operator switching off a
 *    departing colleague means by it.
 * 3. **You cannot lock everybody out.** No disabling or deleting yourself, and
 *    no removing the last enabled super admin.
 */

/**
 * bcrypt cost. Injected rather than read from the environment because
 * `packages/core` has no environment; tests lower it to 4, since pure-JS bcrypt
 * at cost 10 is ~250ms and an integration file makes dozens of hashes.
 */
let bcryptCost = DEFAULT_BCRYPT_COST;

export function configureAdminPasswords(options: { bcryptCost: number }): void {
  bcryptCost = options.bcryptCost;
}

function toListItem(
  row: repo.AdminListRow,
  roles: Array<{ id: number; name: string }>,
): AdminListItem {
  return {
    id: toId(row.id),
    editVersion: row.editVersion,
    account: row.account,
    name: row.name,
    avatar: row.avatar,
    phone: row.phone,
    isSuper: row.isSuper,
    enabled: row.status === 1,
    roleIds: roles.map((r) => toId(r.id)),
    roleNames: roles.map((r) => r.name),
    lastLoginAt: row.lastLoginAt ? row.lastLoginAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
  };
}

async function loadListItem(ctx: Ctx, id: number): Promise<AdminListItem> {
  const row = await repo.findAdmin(ctx.db, id);
  if (!row) throw new DomainError('SYSTEM_ADMIN_NOT_FOUND');
  const roles = await repo.rolesForAdmins(ctx.db, [id]);
  return toListItem(row, roles.get(id) ?? []);
}

export async function adminList(
  ctx: Ctx,
  query: AdminListQuery,
): Promise<{ items: AdminListItem[]; total: number; page: number; pageSize: number }> {
  const { rows, total } = await repo.listAdmins(ctx.db, {
    keyword: query.keyword,
    enabled: query.enabled,
    roleId: query.roleId === undefined ? undefined : fromId(query.roleId),
    sortBy: query.sortBy,
    sortOrder: query.sortOrder,
    limit: query.pageSize,
    offset: (query.page - 1) * query.pageSize,
  });
  const roles = await repo.rolesForAdmins(
    ctx.db,
    rows.map((r) => r.id),
  );
  return {
    items: rows.map((row) => toListItem(row, roles.get(row.id) ?? [])),
    total,
    page: query.page,
    pageSize: query.pageSize,
  };
}

export async function adminDetail(ctx: Ctx, params: { id: string }): Promise<AdminListItem> {
  return loadListItem(ctx, fromId(params.id));
}

/** Rejects unknown role ids up front: a 422 is kinder than a foreign-key 500. */
async function assertRolesExist(
  ctx: { db: DbOrTx },
  roleIds: readonly string[],
): Promise<number[]> {
  const ids = [...new Set(roleIds.map(fromId))];
  if (ids.length === 0) return [];
  const known = await repo.existingRoleIds(ctx.db, ids);
  const missing = ids.filter((id) => !known.has(id));
  if (missing.length > 0) {
    throw new DomainError('SYSTEM_ROLE_UNKNOWN', { details: { roleIds: missing.map(toId) } });
  }
  return ids;
}

export async function adminCreate(ctx: Ctx, body: AdminForm): Promise<AdminMutationResult> {
  if (!body.password) throw new DomainError('SYSTEM_ADMIN_PASSWORD_REQUIRED');
  const now = ctx.clock.now();
  const passwordHash = await hashPassword(body.password, bcryptCost);

  const id = await ctx.withTx(async (tx) => {
    const auth = await authority(ctx, tx);
    const roleIds = await assertRolesExist(auth, body.roleIds);
    await assertRolesWithinOwnGrants(auth, roleIds);
    if (await repo.accountTaken(tx, body.account)) {
      throw new DomainError('SYSTEM_ADMIN_ACCOUNT_TAKEN');
    }

    // The unique index is the authority; the check above only buys a nicer message.
    let newId: number;
    try {
      newId = await repo.insertAdmin(tx, {
        account: body.account,
        name: body.name,
        passwordHash,
        phone: body.phone ?? null,
        avatar: body.avatar ?? null,
        status: body.enabled ? 1 : 0,
        now,
      });
    } catch (error) {
      if (isUniqueViolation(error)) throw new DomainError('SYSTEM_ADMIN_ACCOUNT_TAKEN');
      throw error;
    }
    await authAdminRepo.setAdminRoles(tx, newId, roleIds);
    return newId;
  });

  return { admin: await loadListItem(ctx, id), revokedSessions: 0 };
}

export async function adminUpdate(
  ctx: Ctx,
  params: { id: string },
  body: AdminForm,
): Promise<AdminMutationResult> {
  const id = fromId(params.id);
  const callerId = requireAdminId(ctx);

  if (callerId === id && body.password) throw new DomainError('SYSTEM_ADMIN_SELF_PASSWORD');
  const passwordHash = body.password ? await hashPassword(body.password, bcryptCost) : null;
  const versions = await ctx.withTx(async (tx) => {
    const auth = await authority(ctx, tx);
    const existing = await repo.findAdmin(tx, id);
    if (!existing) throw new DomainError('SYSTEM_ADMIN_NOT_FOUND');
    await assertMayManageAdmin(auth, existing);
    const roleIds = await assertRolesExist(auth, body.roleIds);
    await assertRolesWithinOwnGrants(auth, roleIds);
    const currentRoles = await repo.roleIdsOfAdmin(tx, id);
    const changedRoles =
      currentRoles.length !== roleIds.length || currentRoles.some((old) => !roleIds.includes(old));
    const changedStatus = (existing.status === 1) !== body.enabled;
    const changedLogin = body.account !== existing.account;
    // Legacy profile-only requests are still accepted. A stale form must never
    // change privileges, revive a disabled account or replace a login name.
    if (
      body.expectedVersion !== undefined
        ? existing.editVersion !== body.expectedVersion
        : changedRoles || changedStatus || changedLogin
    )
      throw new DomainError('SYSTEM_EDIT_CONFLICT');
    if (await repo.accountTaken(tx, body.account, id))
      throw new DomainError('SYSTEM_ADMIN_ACCOUNT_TAKEN');
    if (changedStatus && !body.enabled)
      await assertMayDisable(auth, { id, callerId, isSuper: existing.isSuper });
    const now = ctx.clock.now();
    try {
      const updated = await repo.updateAdminProfile(
        tx,
        id,
        {
          ...(changedLogin ? { account: body.account } : {}),
          name: body.name,
          phone: body.phone ?? null,
          ...(body.avatar === undefined ? {} : { avatar: body.avatar }),
          ...(changedStatus ? { status: body.enabled ? 1 : 0 } : {}),
        },
        now,
      );
      if (!updated.won) throw new DomainError('SYSTEM_ADMIN_NOT_FOUND');
    } catch (error) {
      if (isUniqueViolation(error)) throw new DomainError('SYSTEM_ADMIN_ACCOUNT_TAKEN');
      throw error;
    }
    if (changedRoles) await authAdminRepo.setAdminRoles(tx, id, roleIds);
    if (passwordHash && !(await authAdminRepo.setPassword(tx, id, { hash: passwordHash, now })))
      throw new DomainError('SYSTEM_ADMIN_NOT_FOUND');
    return changedStatus || changedRoles || changedLogin || passwordHash
      ? invalidate(tx, ctx, [id])
      : [];
  });
  const revokedSessions = await cleanup(ctx, versions);
  return { admin: await loadListItem(ctx, id), revokedSessions };
}

export async function adminSetStatus(
  ctx: Ctx,
  params: { id: string },
  body: AdminStatusBody,
): Promise<AdminMutationResult> {
  const id = fromId(params.id),
    callerId = requireAdminId(ctx);
  const versions = await ctx.withTx(async (tx) => {
    const auth = await authority(ctx, tx);
    const existing = await repo.findAdmin(tx, id);
    if (!existing) throw new DomainError('SYSTEM_ADMIN_NOT_FOUND');
    await assertMayManageAdmin(auth, existing);
    const to = body.enabled ? 1 : 0;
    if (!body.enabled) await assertMayDisable(auth, { id, callerId, isSuper: existing.isSuper });
    const { won } = await repo.setAdminStatus(tx, {
      id,
      from: to === 1 ? 0 : 1,
      to,
      now: ctx.clock.now(),
    });
    return won ? invalidate(tx, ctx, [id]) : [];
  });
  const revokedSessions = await cleanup(ctx, versions);
  return { admin: await loadListItem(ctx, id), revokedSessions };
}

export async function adminResetPassword(
  ctx: Ctx,
  params: { id: string },
  body: AdminPasswordBody,
): Promise<PasswordChangeResult> {
  const id = fromId(params.id);
  if (requireAdminId(ctx) === id) throw new DomainError('SYSTEM_ADMIN_SELF_PASSWORD');
  const hash = await hashPassword(body.password, bcryptCost);
  const versions = await ctx.withTx(async (tx) => {
    const auth = await authority(ctx, tx);
    const existing = await repo.findAdmin(tx, id);
    if (!existing) throw new DomainError('SYSTEM_ADMIN_NOT_FOUND');
    await assertMayManageAdmin(auth, existing);
    if (!(await authAdminRepo.setPassword(tx, id, { hash, now: ctx.clock.now() })))
      throw new DomainError('SYSTEM_ADMIN_NOT_FOUND');
    return invalidate(tx, ctx, [id]);
  });
  const revokedSessions = await cleanup(ctx, versions);
  ctx.logger.info({ adminId: id, revokedSessions }, 'admin password reset by operator');
  return { revokedSessions };
}

export async function adminDelete(ctx: Ctx, params: { id: string }): Promise<void> {
  const id = fromId(params.id),
    callerId = requireAdminId(ctx);
  const versions = await ctx.withTx(async (tx) => {
    const auth = await authority(ctx, tx);
    const existing = await repo.findAdmin(tx, id);
    if (!existing) throw new DomainError('SYSTEM_ADMIN_NOT_FOUND');
    await assertMayManageAdmin(auth, existing);
    await assertMayDisable(auth, { id, callerId, isSuper: existing.isSuper });
    const { won } = await repo.softDeleteAdmin(tx, { id, now: ctx.clock.now() });
    if (!won) throw new DomainError('SYSTEM_ADMIN_NOT_FOUND');
    return invalidate(tx, ctx, [id]);
  });
  await cleanup(ctx, versions);
}

async function assertMayDisable(
  ctx: { db: DbOrTx },
  args: { id: number; callerId: number; isSuper: boolean },
): Promise<void> {
  if (args.id === args.callerId) throw new DomainError('SYSTEM_ADMIN_SELF_LOCKOUT');
  if (!args.isSuper) return;
  const others = await repo.countOtherEnabledSupers(ctx.db, args.id);
  if (others === 0) throw new DomainError('SYSTEM_ADMIN_SELF_LOCKOUT');
}

// ---------------------------------------------------------------------------
// the caller's own account
// ---------------------------------------------------------------------------

export async function profileGet(ctx: Ctx): Promise<AdminSelfProfile> {
  const id = requireAdminId(ctx);
  const row = await repo.findAdmin(ctx.db, id);
  if (!row) throw new DomainError('AUTH_SESSION_EXPIRED');
  const roles = await repo.rolesForAdmins(ctx.db, [id]);
  const granted = row.isSuper ? [] : await authAdminRepo.loadPermissions(ctx.db, id);
  return {
    id: toId(row.id),
    account: row.account,
    name: row.name,
    avatar: row.avatar,
    phone: row.phone,
    isSuper: row.isSuper,
    roleNames: (roles.get(id) ?? []).map((r) => r.name),
    permissions: effectivePermissions(granted),
    lastLoginAt: row.lastLoginAt ? row.lastLoginAt.toISOString() : null,
  };
}

export async function profileUpdate(ctx: Ctx, body: ProfileForm): Promise<AdminSelfProfile> {
  const id = requireAdminId(ctx);
  await ctx.withTx(async (tx) => {
    await authority(ctx, tx);
    const { won } = await repo.updateAdminProfile(
      tx,
      id,
      {
        name: body.name,
        phone: body.phone ?? null,
        ...(body.avatar === undefined ? {} : { avatar: body.avatar }),
      },
      ctx.clock.now(),
    );
    if (!won) throw new DomainError('AUTH_SESSION_EXPIRED');
  });
  return profileGet(ctx);
}

/**
 * Changing one's own password.
 *
 * The current password is required: an attacker holding a stolen cookie must
 * not be able to lock the real owner out of their own account with one request.
 * On success every session dies, including the caller's own — that is the
 * point, and the admin shell treats the next 401 as "please sign in again".
 */
export async function profileChangePassword(
  ctx: Ctx,
  body: ProfilePasswordBody,
): Promise<PasswordChangeResult> {
  const id = requireAdminId(ctx);
  const row = await authAdminRepo.findById(ctx.db, id);
  if (!row) throw new DomainError('AUTH_SESSION_EXPIRED');

  const verified = await verifyPassword(
    body.currentPassword,
    row.passwordHash,
    row.passwordAlgo as 'bcrypt' | 'md5',
  );
  if (!verified.ok) throw new DomainError('SYSTEM_PASSWORD_MISMATCH');

  const hash = await hashPassword(body.newPassword, bcryptCost);
  const versions = await ctx.withTx(async (tx) => {
    await authority(ctx, tx);
    if (
      !(await authAdminRepo.setPassword(tx, id, {
        hash,
        now: ctx.clock.now(),
        expectedVersion: row.passwordVersion,
      }))
    )
      throw new DomainError('AUTH_SESSION_EXPIRED');
    return invalidate(tx, ctx, [id]);
  });
  const revokedSessions = await cleanup(ctx, versions);
  ctx.logger.info({ adminId: id, revokedSessions }, 'admin changed own password');
  return { revokedSessions };
}

export { toListItem as toAdminListItem };
