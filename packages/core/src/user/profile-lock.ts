import type { Tx } from '@shop/db';
import { DomainError } from '../kernel/errors';
import { lockForIdentity } from './user.repo';

/** Lock the owner first, before taking the individual book lock. A request
 * authenticated before account closure must not recreate personal data. */
export async function lockActiveProfile(tx: Tx, id: number) {
  const user = await lockForIdentity(tx, id);
  if (!user || user.deletedAt !== null || user.status !== 'active')
    throw new DomainError('USER_DISABLED');
  return user;
}
