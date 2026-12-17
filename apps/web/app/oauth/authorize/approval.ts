import { createHash, randomBytes } from 'node:crypto';
import type { Container } from '../../../src/server/container';
import type { AuthorizeParams } from './params';

type Session = NonNullable<Awaited<ReturnType<Container['adminAuth']['peek']>>>;
type Approval = { binding: string; params: AuthorizeParams; clientName: string };
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const key = (nonce: string) => `oauth:approval:${hash(nonce)}`;
const bind = (cookie: string, session: Session) =>
  hash(
    JSON.stringify([
      cookie,
      session.adminId,
      session.passwordVersion,
      session.authorizationVersion ?? 1,
    ]),
  );

/** Neither the browser nor the form owns the grant parameters after display. */
export async function beginApproval(
  container: Container,
  cookie: string,
  session: Session,
  params: AuthorizeParams,
  clientName: string,
) {
  const nonce = randomBytes(32).toString('base64url');
  const approval: Approval = { binding: bind(cookie, session), params, clientName };
  await container.redis.set(key(nonce), JSON.stringify(approval), 'EX', 300);
  return nonce;
}

export async function takeApproval(
  container: Container,
  nonce: string,
  cookie: string,
  session: Session,
) {
  if (!/^[a-zA-Z0-9_-]{43}$/.test(nonce)) return null;
  const id = key(nonce);
  const replies = await container.redis.multi().get(id).del(id).exec();
  const value = replies?.[0]?.[1];
  if (typeof value !== 'string' || replies?.[1]?.[1] !== 1) return null;
  const approval = JSON.parse(value) as Approval;
  return {
    params: approval.params,
    clientName: approval.clientName,
    current: approval.binding === bind(cookie, session),
  };
}
