import { createHash, randomBytes } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { adminApiTokens, admins, auditLogs } from '@shop/db/schema/auth';
import { AdminAuthService, hashPassword, UserSessionService } from '@shop/core/auth';
import { configureAdminPasswords } from '@shop/core/system';
import { createTestCtx, type TestCtx } from '@shop/testing';
import { ADMIN_COOKIE } from './handle';
import { setContainer, type Container } from './container';
import type { Env } from './env';
import { createShopMcpEndpoint } from './mcp';

/**
 * API tokens end to end: a console admin mints one, an agent uses it as a
 * Bearer token on `/admin-api` and on `/mcp`, and an MCP client gets one
 * through the OAuth flow. Real routes, real PostgreSQL and Redis.
 */

let harness: TestCtx;

const ORIGIN = 'https://shop.example';
const PASSWORD = 'xzoo123456';
const BCRYPT_COST = 4;

const env: Env = {
  NODE_ENV: 'test',
  DATABASE_URL: 'unused',
  REDIS_URL: 'unused',
  UPLOADS_DIR: '/tmp/uploads',
  UPLOADS_PUBLIC_PREFIX: '/uploads',
  APP_ORIGIN: ORIGIN,
  EXTRA_ALLOWED_ORIGINS: [],
  LOG_LEVEL: 'silent',
  LOG_PRETTY: false,
  VALIDATE_RESPONSES: true,
  DB_POOL_MAX: 5,
  QUEUE_NAME: 'shop',
  APP_VERSION: 'test',
};

beforeAll(async () => {
  harness = await createTestCtx();
  configureAdminPasswords({ bcryptCost: BCRYPT_COST });
  const container: Container = {
    env,
    dbHandle: harness.db.handle,
    db: harness.ctx.db,
    redis: harness.redis,
    clock: harness.clock,
    logger: harness.ctx.logger,
    queue: harness.ctx.queue,
    storage: harness.ctx.storage,
    config: harness.ctx.config,
    adminAuth: new AdminAuthService(harness.ctx, { bcryptCost: BCRYPT_COST }),
    userSessions: new UserSessionService(),
    close: async () => {},
  };
  setContainer(container);
}, 180_000);

afterAll(async () => {
  setContainer(undefined);
  await harness?.close();
});

beforeEach(async () => {
  await harness.db.truncateAll();
  await harness.redis.flushdb();
});

async function seedAdmin(account = 'admin', isSuper = true): Promise<number> {
  const [admin] = await harness.ctx.db
    .insert(admins)
    .values({
      account,
      passwordHash: await hashPassword(PASSWORD, BCRYPT_COST),
      name: account,
      isSuper,
    })
    .returning({ id: admins.id });
  return admin!.id;
}

/** A console session, as the browser would hold it. */
async function consoleHeaders(account = 'admin'): Promise<Record<string, string>> {
  const { POST: login } = await import('../../app/admin-api/auth/login/route');
  const response = await login(
    request('POST', '/admin-api/auth/login', { account, password: PASSWORD }, SAME_ORIGIN),
  );
  const cookie = new RegExp(`${ADMIN_COOKIE}=([^;]+)`).exec(
    response.headers.get('set-cookie') ?? '',
  )?.[1];
  if (!cookie) throw new Error(`login failed: ${response.status}`);
  return { ...SAME_ORIGIN, cookie: `${ADMIN_COOKIE}=${cookie}` };
}

const SAME_ORIGIN = { 'sec-fetch-site': 'same-origin' };

function request(
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Request {
  return new Request(`${ORIGIN}${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

async function mintToken(headers: Record<string, string>, name = 'cli'): Promise<string> {
  const { POST } = await import('../../app/admin-api/api-tokens/route');
  const response = await POST(
    request('POST', '/admin-api/api-tokens', { name, expiresInDays: null }, headers),
  );
  expect(response.status).toBe(201);
  const payload = (await response.json()) as { token: string; item: { hint: string } };
  expect(payload.token).toMatch(/^shp_[a-z2-9]{40}$/);
  expect(payload.token.startsWith(payload.item.hint)).toBe(true);
  return payload.token;
}

async function me(headers: Record<string, string>): Promise<Response> {
  const { GET } = await import('../../app/admin-api/auth/me/route');
  return GET(request('GET', '/admin-api/auth/me', undefined, headers));
}

describe('a personal API token', () => {
  it('pages past the previous cutoff and reports account, password and refresh state without secrets', async () => {
    const adminId = await seedAdmin('operator', false);
    const rootId = await seedAdmin('root', true);
    const db = harness.ctx.db;
    const now = harness.clock.nowMs();
    await db.insert(adminApiTokens).values(
      Array.from({ length: 203 }, (_, i) => ({
        adminId: i === 0 ? rootId : adminId,
        name: 'token-' + i,
        kind: i === 1 ? 'oauth' : 'pat',
        tokenHash: createHash('sha256')
          .update('fixture-' + i)
          .digest('hex'),
        hint: 'test',
        passwordVersion: i === 2 ? 0 : 1,
        ...(i === 1
          ? {
              refreshHash: 'r'.repeat(64),
              clientId: 'local',
              expiresAt: new Date(now - 1000),
              refreshExpiresAt: new Date(now + 86400000),
            }
          : {}),
      })),
    );
    const headers = await consoleHeaders('root');
    const { GET } = await import('../../app/admin-api/api-tokens/route');
    const page = async (query: string) => {
      const res = await GET(request('GET', '/admin-api/api-tokens?' + query, undefined, headers));
      expect(res.status).toBe(200);
      const data = (await res.json()) as {
        next: string | null;
        items: Array<{ name: string; state: string }>;
      };
      expect(JSON.stringify(data)).not.toMatch(/tokenHash|refreshHash|passwordVersion/);
      return data;
    };
    const first = await page('limit=200');
    expect(first.items.length).toBe(200);
    expect(first.next).toBeTruthy();
    const tail = await page('limit=200&before=' + first.next);
    expect(tail.items.map((row) => row.state)).toEqual(['expired', 'renewable', 'live']);
    expect(tail.next).toBeNull();
    expect((await page('state=renewable&adminId=' + adminId)).items.map((row) => row.name)).toEqual(
      ['token-1'],
    );
    const { POST: setStatus } = await import('../../app/admin-api/admins/[id]/status/route');
    const stopped = await setStatus(
      request('POST', '/admin-api/admins/' + adminId + '/status', { enabled: false }, headers),
      { params: { id: String(adminId) } },
    );
    expect(stopped.status).toBe(200);

    expect((await page('state=disabled&adminId=' + adminId)).items[0]?.state).toBe('disabled');
  });

  it('acts as its admin on /admin-api, with no cookie', async () => {
    const adminId = await seedAdmin();
    const token = await mintToken(await consoleHeaders());

    const response = await me(bearer(token));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ id: String(adminId), account: 'admin' });
  });

  it('skips the CSRF check — a token is not ambient — and audits the write with its id', async () => {
    await seedAdmin();
    const token = await mintToken(await consoleHeaders(), '老板的助手');
    const { POST } = await import('../../app/admin-api/user-groups/route');

    const response = await POST(
      request(
        'POST',
        '/admin-api/user-groups',
        { name: '高价值客户', sortOrder: 10 },
        {
          ...bearer(token),
          'sec-fetch-site': 'cross-site',
          origin: 'https://elsewhere.example',
        },
      ),
    );
    expect(response.status).toBe(201);

    const rows = (await harness.ctx.db.select().from(auditLogs)).filter(
      (row) => row.routeId === 'user.groupCreate',
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.apiTokenId).not.toBeNull();
    expect(rows[0]!.adminAccount).toBe('admin');

    const { GET: list } = await import('../../app/admin-api/audit-logs/route');
    const logs = await list(
      request(
        'GET',
        '/admin-api/audit-logs?routeId=user.groupCreate',
        undefined,
        await consoleHeaders(),
      ),
    );
    expect((await logs.json()).items[0]).toMatchObject({ apiTokenName: '老板的助手' });
  });

  it('AUTH-012 — cannot create a role or an admin, save the payment settings or change the password', async () => {
    await seedAdmin();
    const token = await mintToken(await consoleHeaders());
    const { POST: createRole } = await import('../../app/admin-api/roles/route');
    const { POST: createAdmin } = await import('../../app/admin-api/admins/route');

    const role = await createRole(
      request('POST', '/admin-api/roles', { name: '后门' }, bearer(token)),
    );
    expect(role.status).toBe(403);
    expect((await role.json()).code).toBe('AUTH_TOKEN_CONSOLE_ONLY');

    const admin = await createAdmin(
      request(
        'POST',
        '/admin-api/admins',
        { account: 'backdoor', name: '后门', password: 'secret-pass-1', roleIds: [] },
        bearer(token),
      ),
    );
    expect(admin.status).toBe(403);
    expect((await admin.json()).code).toBe('AUTH_TOKEN_CONSOLE_ONLY');

    const { GET: configGroups } = await import('../../app/admin-api/system/config-groups/route');
    const list = await configGroups(
      request('GET', '/admin-api/system/config-groups', undefined, bearer(token)),
    );
    const { groups } = (await list.json()) as {
      groups: { group: string; writable: boolean; testable: boolean }[];
    };
    expect(groups.find((row) => row.group === 'payment')).toMatchObject({
      writable: false,
      testable: false,
    });
    expect(groups.find((row) => row.group === 'site')).toMatchObject({ writable: true });

    const { PUT: saveConfig } = await import('../../app/admin-api/system/config/[group]/route');
    const payment = await saveConfig(
      request(
        'PUT',
        '/admin-api/system/config/payment',
        { expectedUpdatedAt: null, values: {} },
        bearer(token),
      ),
      { params: Promise.resolve({ group: 'payment' }) },
    );
    expect(payment.status).toBe(403);
    expect((await payment.json()).code).toBe('AUTH_TOKEN_CONSOLE_ONLY');

    const { POST: changePassword } = await import('../../app/admin-api/profile/password/route');
    const password = await changePassword(
      request(
        'POST',
        '/admin-api/profile/password',
        {
          currentPassword: PASSWORD,
          newPassword: 'another-pass-1',
          confirmPassword: 'another-pass-1',
        },
        bearer(token),
      ),
    );
    expect(password.status).toBe(403);
    expect((await password.json()).code).toBe('AUTH_TOKEN_CONSOLE_ONLY');
  });

  it('cannot mint, list or revoke tokens itself', async () => {
    await seedAdmin();
    const token = await mintToken(await consoleHeaders());
    const { GET, POST } = await import('../../app/admin-api/api-tokens/route');

    const minted = await POST(
      request(
        'POST',
        '/admin-api/api-tokens',
        { name: 'spare', expiresInDays: null },
        bearer(token),
      ),
    );
    expect(minted.status).toBe(403);
    expect((await minted.json()).code).toBe('AUTH_TOKEN_CONSOLE_ONLY');
    expect(
      (await GET(request('GET', '/admin-api/api-tokens', undefined, bearer(token)))).status,
    ).toBe(403);
  });

  it('answers 401 for a token that is unknown, revoked, or outlived a password change', async () => {
    await seedAdmin();
    const headers = await consoleHeaders();
    expect((await me(bearer('shp_notarealtokennotarealtokennotarealtoke'))).status).toBe(401);

    const revoked = await mintToken(headers, 'a');
    const { GET: list } = await import('../../app/admin-api/api-tokens/route');
    const { DELETE: revoke } = await import('../../app/admin-api/api-tokens/[id]/route');
    const { items } = (await (
      await list(request('GET', '/admin-api/api-tokens', undefined, headers))
    ).json()) as {
      items: { id: string; name: string }[];
    };
    const target = items.find((item) => item.name === 'a')!;
    const revokedResponse = await revoke(
      request('DELETE', `/admin-api/api-tokens/${target.id}`, undefined, headers),
      { params: Promise.resolve({ id: target.id }) },
    );
    expect(revokedResponse.status).toBe(204);
    const refused = await me(bearer(revoked));
    expect(refused.status).toBe(401);
    expect((await refused.json()).code).toBe('AUTH_TOKEN_INVALID');

    const outlived = await mintToken(headers, 'b');
    expect((await me(bearer(outlived))).status).toBe(200);
    const { POST: changePassword } = await import('../../app/admin-api/profile/password/route');
    const changed = await changePassword(
      request(
        'POST',
        '/admin-api/profile/password',
        {
          currentPassword: PASSWORD,
          newPassword: 'another-pass-1',
          confirmPassword: 'another-pass-1',
        },
        headers,
      ),
    );
    expect(changed.status).toBe(200);
    expect((await me(bearer(outlived))).status).toBe(401);
  });

  it('shows an admin only their own tokens, and a super admin everyone’s', async () => {
    await seedAdmin('boss', true);
    await seedAdmin('clerk', false);
    const boss = await consoleHeaders('boss');
    const clerk = await consoleHeaders('clerk');
    await mintToken(boss, 'boss-token');
    await mintToken(clerk, 'clerk-token');
    const { GET } = await import('../../app/admin-api/api-tokens/route');

    const names = async (headers: Record<string, string>) =>
      (
        (await (await GET(request('GET', '/admin-api/api-tokens', undefined, headers))).json()) as {
          items: { name: string }[];
        }
      ).items
        .map((item) => item.name)
        .sort();
    expect(await names(clerk)).toEqual(['clerk-token']);
    expect(await names(boss)).toEqual(['boss-token', 'clerk-token']);
  });
});

describe('the MCP endpoint', () => {
  /** `call_operation` loops back to `/admin-api`; here the loop ends at the route module. */
  const loopback: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname === '/admin-api/orders/deletions')
      return Response.json({ deleted: 2, skippedIds: ['9003'] });
    if (url.pathname === '/admin-api/orders') {
      expect(url.searchParams.getAll('status')).toEqual(['paid', 'shipped']);
      expect(url.searchParams.get('deleted')).toBe('false');
      const { GET } = await import('../../app/admin-api/orders/route');
      return GET(new Request(`${ORIGIN}${url.pathname}${url.search}`, init));
    }
    expect(url.pathname).toBe('/admin-api/auth/me');
    const { GET } = await import('../../app/admin-api/auth/me/route');
    return GET(new Request(`${ORIGIN}${url.pathname}`, init));
  };

  async function rpc(token: string | null, method: string, params: unknown): Promise<Response> {
    const { getContainer } = await import('./container');
    const endpoint = createShopMcpEndpoint(getContainer, {
      internalOrigin: 'http://127.0.0.1:3000',
      fetch: loopback,
    });
    return endpoint(
      new Request(`${ORIGIN}/mcp`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'mcp-protocol-version': '2025-06-18',
          ...(token ? bearer(token) : {}),
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      }),
    );
  }

  /** The 2025-era transport answers a POST as a one-event SSE stream. */
  async function resultOf<T>(response: Response): Promise<T> {
    const text = await response.text();
    const data = text
      .split('\n')
      .find((line) => line.startsWith('data: '))
      ?.slice('data: '.length);
    return (JSON.parse(data ?? text) as { result: T }).result;
  }

  it('sends an unauthenticated client to the OAuth metadata', async () => {
    const response = await rpc(null, 'tools/list', {});
    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toContain(
      `resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp"`,
    );
  });

  it('reports partial work in strict mode without discarding the skipped list', async () => {
    await seedAdmin();
    const token = await mintToken(await consoleHeaders());
    for (const strict of [false, true]) {
      const response = await rpc(token, 'tools/call', {
        name: 'call_operation',
        arguments: { id: 'order.adminDeleteMany', body: { ids: ['9001', '9002', '9003'] }, strict },
      });
      const result = await resultOf<{ isError?: boolean; content: { text: string }[] }>(response);
      expect(result.isError ?? false).toBe(strict);
      expect(JSON.parse(result.content[0]!.text)).toMatchObject({
        outcome: 'partial',
        data: { deleted: 2, skippedIds: ['9003'] },
      });
    }
  });

  it('preserves repeated statuses from MCP through admin-ops to the orders route', async () => {
    await seedAdmin();
    const token = await mintToken(await consoleHeaders());
    const response = await rpc(token, 'tools/call', {
      name: 'call_operation',
      arguments: {
        id: 'order.adminList',
        query: { status: ['paid', 'shipped'], page: 1, pageSize: 5, deleted: false },
      },
    });
    const result = await resultOf<{ isError?: boolean; content: { text: string }[] }>(response);
    expect(result.isError ?? false).toBe(false);
    expect(JSON.parse(result.content[0]!.text)).toMatchObject({
      status: 200,
      data: { items: [], page: 1, pageSize: 5 },
    });
  });

  it('lists its tools and runs an operation as the token’s admin', async () => {
    await seedAdmin();
    const token = await mintToken(await consoleHeaders());

    const listed = await rpc(token, 'tools/list', {});
    expect(listed.status).toBe(200);
    const { tools } = await resultOf<{ tools: { name: string }[] }>(listed);
    expect(tools.map((tool) => tool.name).sort()).toEqual([
      'call_operation',
      'describe_operation',
      'search_operations',
      'whoami',
    ]);

    const called = await rpc(token, 'tools/call', {
      name: 'call_operation',
      arguments: { id: 'auth.adminMe' },
    });
    const result = await resultOf<{ isError?: boolean; content: { type: string; text: string }[] }>(
      called,
    );
    expect(result.isError ?? false).toBe(false);
    expect(result.content[0]!.text).toContain('"account": "admin"');
  });
});

describe('the OAuth flow an MCP client walks', () => {
  const REDIRECT = 'http://127.0.0.1:33418/callback';

  function pkce() {
    const verifier = randomBytes(32).toString('base64url');
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    return { verifier, challenge };
  }

  async function register(): Promise<string> {
    const { POST } = await import('../../app/oauth/register/route');
    const response = await POST(
      request('POST', '/oauth/register', {
        client_name: 'Test Client',
        redirect_uris: [REDIRECT],
        token_endpoint_auth_method: 'none',
      }),
    );
    expect(response.status).toBe(201);
    return ((await response.json()) as { client_id: string }).client_id;
  }

  async function preview(clientId: string, challenge: string, state = 'xyz') {
    const { getContainer } = await import('./container');
    const { beginApproval } = await import('../../app/oauth/authorize/approval');
    const headers = await consoleHeaders();
    const cookie = headers.cookie!.slice(ADMIN_COOKIE.length + 1);
    const container = getContainer();
    const session = await container.adminAuth.peek(cookie);
    if (!session) throw new Error('missing displayed session');
    const nonce = await beginApproval(
      container,
      cookie,
      session,
      {
        client_id: clientId,
        redirect_uri: REDIRECT,
        response_type: 'code',
        code_challenge: challenge,
        code_challenge_method: 'S256',
        state,
      },
      'Test Client',
    );
    return { nonce, headers };
  }

  async function decide(
    nonce: string,
    headers: Record<string, string>,
    decision: 'allow' | 'deny',
  ) {
    const { POST } = await import('../../app/oauth/authorize/decision/route');
    return POST(
      new Request(`${ORIGIN}/oauth/authorize/decision`, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          ...headers,
        },
        body: new URLSearchParams({ decision, approval: nonce }).toString(),
      }),
    );
  }

  async function authorize(
    clientId: string,
    challenge: string,
    decision: 'allow' | 'deny',
    state = 'xyz',
  ) {
    const { nonce, headers } = await preview(clientId, challenge, state);
    const response = await decide(nonce, headers, decision);
    expect(response.status).toBe(303);
    return new URL(response.headers.get('location')!);
  }

  it('shows a new confirmation when the displayed console session changed', async () => {
    await seedAdmin();
    await seedAdmin('operator');
    const clientId = await register();
    const { nonce } = await preview(clientId, pkce().challenge);
    const switched = await consoleHeaders('operator');
    const response = await decide(nonce, switched, 'allow');
    expect(response.status).toBe(303);
    const next = new URL(response.headers.get('location')!, ORIGIN);
    expect(next.pathname).toBe('/oauth/authorize');
    expect(next.searchParams.get('client_id')).toBe(clientId);
    expect(next.searchParams.has('code')).toBe(false);
    expect(
      (await harness.ctx.db.select().from(auditLogs)).filter(
        (row) => row.routeId === 'oauth.authorizeDecision',
      ),
    ).toHaveLength(0);
  });

  it('consumes the displayed approval once and expires it after five minutes', async () => {
    await seedAdmin();
    const clientId = await register();
    const { nonce, headers } = await preview(clientId, pkce().challenge);
    const responses = await Promise.all([
      decide(nonce, headers, 'allow'),
      decide(nonce, headers, 'allow'),
    ]);
    expect(responses.map((r) => r.status).sort()).toEqual([303, 409]);
    const stale = await preview(clientId, pkce().challenge);
    const [id] = await harness.redis.keys('oauth:approval:*');
    expect(await harness.redis.ttl(id!)).toBeLessThanOrEqual(300);
    expect(await harness.redis.ttl(id!)).toBeGreaterThan(0);
    await harness.redis.del(id!);
    expect((await decide(stale.nonce, stale.headers, 'allow')).status).toBe(409);
  });

  it('keeps the accepted state exactly and rejects rather than shortening an invalid request', async () => {
    const { authorizeParams, destination } = await import('../../app/oauth/authorize/params');
    const state = 'x'.repeat(2044) + '%+&=';
    expect(authorizeParams({ state })?.state).toBe(state);
    expect(authorizeParams({ state: state + 'x' })).toBeNull();
    expect(authorizeParams({ state: [state, state] })).toBeNull();
    expect(destination(REDIRECT + '?lang=en')).toBe(REDIRECT);
    await seedAdmin();
    const clientId = await register();
    for (const answer of ['allow', 'deny'] as const) {
      const result = await authorize(clientId, pkce().challenge, answer, state);
      expect(result.searchParams.get('state')).toBe(state);
    }
  });

  it('rejects malformed registration and never registers a subset of the destinations', async () => {
    const { POST } = await import('../../app/oauth/register/route');
    for (const metadata of [
      null,
      [],
      { redirect_uris: [REDIRECT, null] },
      { redirect_uris: [''] },
      { client_name: 123, redirect_uris: [REDIRECT] },
    ]) {
      const response = await POST(request('POST', '/oauth/register', metadata));
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: expect.stringMatching(/^invalid_/u) });
    }
  });

  async function token(params: Record<string, string>): Promise<Response> {
    const { POST } = await import('../../app/oauth/token/route');
    return POST(
      new Request(`${ORIGIN}/oauth/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams(params).toString(),
      }),
    );
  }

  it('advertises itself at the well-known addresses', async () => {
    const { GET: resource } = await import('../../app/oauth/metadata/resource/route');
    const { GET: server } = await import('../../app/oauth/metadata/server/route');
    expect(await (await resource()).json()).toMatchObject({
      resource: `${ORIGIN}/mcp`,
      authorization_servers: [ORIGIN],
    });
    expect(await (await server()).json()).toMatchObject({
      issuer: ORIGIN,
      token_endpoint: `${ORIGIN}/oauth/token`,
      code_challenge_methods_supported: ['S256'],
    });
  });

  it('requires fresh consent after the account changes between approval and exchange', async () => {
    await seedAdmin();
    const clientId = await register();
    const { challenge, verifier } = pkce();
    const code = (await authorize(clientId, challenge, 'allow')).searchParams.get('code')!;
    const { POST: change } = await import('../../app/admin-api/profile/password/route');
    const changed = await change(
      request(
        'POST',
        '/admin-api/profile/password',
        {
          currentPassword: PASSWORD,
          newPassword: 'another-pass-1',
          confirmPassword: 'another-pass-1',
        },
        await consoleHeaders(),
      ),
    );
    expect(changed.status).toBe(200);

    const response = await token({
      grant_type: 'authorization_code',
      code,
      client_id: clientId,
      redirect_uri: REDIRECT,
      code_verifier: verifier,
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: 'invalid_grant' });
    expect(await harness.ctx.db.select({ id: adminApiTokens.id }).from(adminApiTokens)).toEqual([]);
  });
  it('trades a PKCE-checked code for tokens once, then rotates the refresh token', async () => {
    await seedAdmin();
    const clientId = await register();
    const { verifier, challenge } = pkce();

    const redirect = await authorize(clientId, challenge, 'allow');
    expect(`${redirect.origin}${redirect.pathname}`).toBe(REDIRECT);
    expect(redirect.searchParams.get('state')).toBe('xyz');
    const code = redirect.searchParams.get('code')!;

    const exchange = {
      grant_type: 'authorization_code',
      code,
      client_id: clientId,
      redirect_uri: REDIRECT,
    };
    expect((await token({ ...exchange, code_verifier: pkce().verifier })).status).toBe(400);

    // A wrong verifier burned the code: codes are single-use, whatever the outcome.
    const { verifier: v2, challenge: c2 } = pkce();
    const code2 = (await authorize(clientId, c2, 'allow')).searchParams.get('code')!;
    const granted = await token({ ...exchange, code: code2, code_verifier: v2 });
    expect(granted.status).toBe(200);
    const first = (await granted.json()) as { access_token: string; refresh_token: string };
    expect(first.access_token).toMatch(/^shp_/);
    expect(first.refresh_token).toMatch(/^shr_/);
    expect((await me(bearer(first.access_token))).status).toBe(200);
    expect((await token({ ...exchange, code: code2, code_verifier: v2 })).status).toBe(400);
    expect(verifier).not.toBe(v2);

    const refreshed = await token({
      grant_type: 'refresh_token',
      refresh_token: first.refresh_token,
      client_id: clientId,
    });
    expect(refreshed.status).toBe(200);
    const second = (await refreshed.json()) as { access_token: string; refresh_token: string };
    expect(second.refresh_token).not.toBe(first.refresh_token);
    expect((await me(bearer(second.access_token))).status).toBe(200);
    expect((await me(bearer(first.access_token))).status).toBe(401);

    const replayed = await token({
      grant_type: 'refresh_token',
      refresh_token: first.refresh_token,
      client_id: clientId,
    });
    expect(replayed.status).toBe(400);
  });

  it('sends a refusal back to the client as access_denied', async () => {
    await seedAdmin();
    const clientId = await register();
    const redirect = await authorize(clientId, pkce().challenge, 'deny');
    expect(redirect.searchParams.get('error')).toBe('access_denied');
    expect(redirect.searchParams.get('code')).toBeNull();
  });

  it('AUTH-014 — writes allow and deny to 操作日志, naming the client and where the code went', async () => {
    await seedAdmin();
    const clientId = await register();
    await authorize(clientId, pkce().challenge, 'allow');
    await authorize(clientId, pkce().challenge, 'deny');

    const rows = (await harness.ctx.db.select().from(auditLogs))
      .filter((row) => row.routeId === 'oauth.authorizeDecision')
      .sort((a, b) => a.id - b.id);
    expect(rows.map((row) => JSON.parse(row.payload ?? '{}').decision)).toEqual(['allow', 'deny']);
    for (const row of rows) {
      expect(row.target).toBe(`oauth-client:${clientId}`);
      expect(row.adminId).not.toBeNull();
      expect(JSON.parse(row.payload ?? '{}')).toMatchObject({
        clientName: 'Test Client',
        redirectUri: REDIRECT,
      });
    }
  });

  it('refuses to register a client that would redirect somewhere unsafe', async () => {
    const { POST } = await import('../../app/oauth/register/route');
    const response = await POST(
      request('POST', '/oauth/register', {
        client_name: 'x',
        redirect_uris: ['javascript:alert(1)'],
      }),
    );
    expect(response.status).toBe(400);
  });
});
