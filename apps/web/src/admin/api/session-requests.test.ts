import { afterEach, expect, it, vi } from 'vitest';
import { getApiConfig } from './config';
import { sessionGeneration, sessionRequest } from './session-requests';

afterEach(() => vi.unstubAllGlobals());

it('serializes a remembered refresh with login and discards a late business reply', async () => {
  let tail = Promise.resolve();
  const request = vi.fn((_key: string, send: () => Promise<Response>) => {
    const response = tail.then(send);
    tail = response.then(
      () => undefined,
      () => undefined,
    );
    return response;
  });
  vi.stubGlobal('navigator', { locks: { request } });
  const seen: string[] = [];
  let release!: () => void;
  const held = new Promise<void>((r) => {
    release = r;
  });
  let complete!: () => void;
  const slow = new Promise<void>((r) => {
    complete = r;
  });
  const cfg = {
    ...getApiConfig(),
    fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
      seen.push(String(input));
      if (input === 'me') {
        expect(new Headers(init?.headers).get('x-admin-renew')).toBe('1');
        await held;
      }
      if (input === 'list') await slow;
      return new Response('{}');
    },
  };
  const send = (id: string, url: string) => sessionRequest(cfg, id, url, {}, sessionGeneration());
  const list = send('orders.list', 'list');
  const refresh = send('auth.adminMe', 'me');
  const login = send('auth.adminLogin', 'login');
  await Promise.resolve();
  expect(seen).toEqual(['list', 'me']);
  release();
  await Promise.all([refresh, login]);
  complete();
  await expect(list).rejects.toMatchObject({ name: 'AbortError' });
  expect(seen).toEqual(['list', 'me', 'login']);
  expect(request).toHaveBeenCalledTimes(2);
});

it('never refreshes a cookie without cross-tab locks', async () => {
  vi.stubGlobal('navigator', {});
  const fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
    expect(new Headers(init?.headers).has('x-admin-renew')).toBe(false);
    return new Response('{}');
  });
  await sessionRequest({ ...getApiConfig(), fetch }, 'auth.adminMe', 'me', {}, sessionGeneration());
  expect(fetch).toHaveBeenCalledOnce();
});
