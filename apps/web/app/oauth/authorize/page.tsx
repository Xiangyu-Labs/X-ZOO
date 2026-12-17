import type { Metadata } from 'next';
import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { oauth } from '@shop/core/auth';
import { ADMIN_COOKIE } from '../../../src/server';
import { getContainer } from '../../../src/server/container';
import { Consent, ConsentError } from './consent';
import { beginApproval } from './approval';
import { asAuthorizeRequest, authorizeParams, destination, errorRedirect } from './params';

export const metadata: Metadata = { title: '授权 AI 助手' };

/**
 * The consent screen of the OAuth flow an MCP client (Claude, ChatGPT…) starts.
 *
 * Not signed in → the ordinary console login, which comes back here. Signed
 * in → "let this client act as you?"; the answer is a same-origin form post to
 * `./decision`, which re-checks everything and issues the code. Nothing is
 * issued by merely rendering this page.
 */
export default async function AuthorizePage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const raw = await searchParams;
  const params = authorizeParams(raw);
  if (!params) return <ConsentError description="授权参数重复或过长，请重新发起授权" />;
  const container = getContainer();

  const checked = await oauth.validateAuthorizeRequest(container.db, asAuthorizeRequest(params));
  if (!checked.ok) {
    if (checked.redirectTrusted)
      redirect(errorRedirect(params, checked.error, checked.description));
    return <ConsentError description={checked.description} />;
  }

  const cookie = (await cookies()).get(ADMIN_COOKIE)?.value ?? '';
  const session = await container.adminAuth.peek(cookie);
  if (!session) {
    const query = new URLSearchParams(
      Object.entries(raw).flatMap(([key, value]) =>
        typeof value === 'string' ? [[key, value] as [string, string]] : [],
      ),
    );
    redirect(`/admin/login?next=${encodeURIComponent(`/oauth/authorize?${query.toString()}`)}`);
  }

  return (
    <Consent
      clientName={checked.clientName}
      adminName={session.name || session.account}
      account={session.account}
      clientId={params.client_id}
      receiver={destination(params.redirect_uri)}
      nonce={await beginApproval(container, cookie, session, params, checked.clientName)}
    />
  );
}

export const dynamic = 'force-dynamic';
