import type { DbOrTx, Tx } from '@shop/db';
import { sessionState, loadPermissions } from '../auth/admin.repo';
import { createAdminSessionStore } from '../auth/admin-session.store';
import { recordEffect, registerEffectHandler } from '../effects/index';
import type { Ctx } from '../kernel/context';
import { DomainError } from '../kernel/errors';
import { hasPermission, IMPLICIT_ADMIN_PERMISSIONS } from '../auth/rbac';
import * as repo from './system.repo';

/**
 * "You cannot hand out what you do not hold."
 *
 * Without this, `system:admin:write` and `system:role:write` are each a way to
 * become a super admin: reset a super admin's password, give yourself a bigger
 * role, or tick every box on your own role. So, for a non-super caller:
 *
 * - every atom a role is given, or a role already grants, must be one the
 *   caller holds — creating, editing, switching on or off and deleting alike;
 * - an admin may only be given roles within the caller's grants;
 * - an admin may only be managed at all (edited, reset, switched off, deleted)
 *   when they are not a super admin and every role they hold is within the
 *   caller's grants.
 *
 * Super admins, and the system actor, are unaffected.
 */

function exempt(ctx: GrantContext): boolean {
  return ctx.actor.kind === 'system' || (ctx.actor.kind === 'admin' && ctx.actor.isSuper);
}

/** Refuses when `atoms` include any the caller does not hold. */
export function assertWithinOwnGrants(ctx: GrantContext, atoms: readonly string[]): void {
  if (exempt(ctx)) return;
  const beyond = atoms.filter(
    (atom) => !IMPLICIT_ADMIN_PERMISSIONS.includes(atom) && !hasPermission(ctx.actor, atom),
  );
  if (beyond.length > 0) {
    throw new DomainError('SYSTEM_GRANT_EXCEEDS_OWN', {
      details: { permissions: [...new Set(beyond)].sort() },
    });
  }
}

/** Refuses when the roles grant anything the caller does not hold. */
export async function assertRolesWithinOwnGrants(
  ctx: GrantContext,
  roleIds: readonly number[],
): Promise<void> {
  if (exempt(ctx)) return;
  assertWithinOwnGrants(ctx, await repo.permissionsOfRoles(ctx.db, roleIds));
}

/** Refuses to let the caller manage a super admin, or anybody holding more than they do. */
export async function assertMayManageAdmin(
  ctx: GrantContext,
  target: { id: number; isSuper: boolean },
): Promise<void> {
  if (exempt(ctx)) return;
  if (target.isSuper) throw new DomainError('SYSTEM_GRANT_EXCEEDS_OWN');
  await assertRolesWithinOwnGrants(ctx, await repo.roleIdsOfAdmin(ctx.db, target.id));
}

type GrantContext = Pick<Ctx, 'actor'> & { db: DbOrTx };

export async function authority(ctx: Ctx, tx: Tx): Promise<GrantContext> {
  await repo.lockAuthority(tx);
  const actor = ctx.actor;
  if (actor.kind === 'system') return { actor, db: tx };
  if (actor.kind !== 'admin' || actor.id === null) throw new DomainError('UNAUTHENTICATED');
  const active = await sessionState(tx, actor.id);
  if (
    !active ||
    (actor.isSuper && !active.isSuper) ||
    (actor.authorizationVersion !== undefined &&
      actor.authorizationVersion !== active.authorizationVersion) ||
    (actor.passwordVersion !== undefined && actor.passwordVersion !== active.passwordVersion)
  )
    throw new DomainError('AUTH_SESSION_EXPIRED');
  if (!active.isSuper) {
    const current = new Set(await loadPermissions(tx, actor.id));
    if (actor.permissions.some((p) => !IMPLICIT_ADMIN_PERMISSIONS.includes(p) && !current.has(p)))
      throw new DomainError('AUTH_SESSION_EXPIRED');
  }
  return { actor, db: tx };
}

type Revocation = { adminId: number; version: number };
const eventType = 'admin.sweep-sessions';
export async function invalidate(tx: Tx, ctx: Ctx, ids: readonly number[]) {
  const versions = await repo.advanceAuthorization(tx, ids);
  for (const row of versions)
    await recordEffect(tx, ctx, {
      scope: 'admin',
      scopeId: String(row.adminId) + ':' + row.version,
      eventType,
      payload: row,
    });
  return versions;
}

/** The version in PostgreSQL already invalidated the session. Cleanup can
 * therefore fail without reporting that the account change itself failed. */
export async function cleanup(ctx: Ctx, versions: readonly Revocation[]) {
  const store = createAdminSessionStore({ redis: ctx.redis });
  let count = 0;
  for (const row of versions)
    try {
      count += await store.revokeBefore(row.adminId, row.version);
    } catch {
      ctx.logger.warn({ adminId: row.adminId }, 'admin: session cleanup deferred');
    }
  return count;
}

export function registerSessionSweep() {
  registerEffectHandler('admin', eventType, async (ctx, effect) => {
    const { adminId, version } = effect.payload as Revocation;
    if (
      !Number.isSafeInteger(adminId) ||
      adminId < 1 ||
      !Number.isSafeInteger(version) ||
      version < 2
    )
      throw new Error('admin: invalid cleanup generation');
    await createAdminSessionStore({ redis: ctx.redis }).revokeBefore(adminId, version);
  });
}
