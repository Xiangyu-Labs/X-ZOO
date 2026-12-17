import type { Transport, TransportRequest } from '@shop/api-client';

export interface RenewalHooks {
  /**
   * The token to send again a request that went out with `sent` and met a 401, renewing the
   * session if that is what it takes; `null` to let the 401 stand. The session decides, so a
   * request is replayed only as the account that sent it (session.ts `renewFor`, AUTH-010).
   */
  renew: (sent: string) => Promise<string | null>;
  /** The client accepted a successful protected reply for `token`. */
  accepted?: (token: string) => void;
  /** The final 401 belongs to this bearer, which might be the replay's. */
  rejected?: (token: string) => void;
}

function bearer(request: TransportRequest): string | null {
  const header = request.headers['Authorization'] ?? request.headers['authorization'];
  return header?.startsWith('Bearer ') ? header.slice('Bearer '.length) : null;
}

function withToken(request: TransportRequest, token: string): TransportRequest {
  const headers = { ...request.headers };
  delete headers['authorization'];
  headers['Authorization'] = `Bearer ${token}`;
  return { ...request, headers };
}

/**
 * Wraps the build's transport so a request that fails with 401 because its token expired is
 * renewed and replayed **once**, reads and writes alike (auth.md「401：续期」). Without this a
 * mutation that met an expired token was simply lost.
 *
 * - Only a request that carried a token is renewed; a 401 without one is an answer.
 * - A request whose token is already stale (another request renewed meanwhile) is replayed
 *   with the current token, without a second renewal — if it is the same account's.
 * - Renewal failing (phone-required, WeChat down, 403), or reaching another account than the
 *   one that sent the request (AUTH-010), returns the original 401: the client raises it and
 *   the session stops there; nothing loops, and nothing runs as the other account.
 * - The replay's answer, 401 included, is final.
 * - A token the server has not yet honoured once is not renewed (session.ts `renewFor`, #91):
 *   only successful protected replies are reported through `accepted` by the client.
 */
export function renewingTransport(inner: Transport, hooks: RenewalHooks): Transport {
  return async (request) => {
    const response = await inner(request);
    const sent = bearer(request);
    if (response.status !== 401) {
      return sent ? { ...response, accepted: () => hooks.accepted?.(sent) } : response;
    }
    if (!sent || request.signal?.aborted) return response;

    const token = await hooks.renew(sent);
    if (request.signal?.aborted) return response;
    if (!token || token === sent) {
      hooks.rejected?.(sent);
      return response;
    }
    const replay = await inner(withToken(request, token));
    if (replay.status !== 401) return { ...replay, accepted: () => hooks.accepted?.(token) };
    hooks.rejected?.(token);
    return replay;
  };
}
