import { describe, expect, it } from 'vitest';
import { allRoutes } from '@shop/contracts/routes';
import {
  callOperation,
  outcomeOf,
  DOMAIN_LABELS,
  describeOperation,
  fillPath,
  listOperations,
  OperationError,
  searchOperations,
  toSearch,
} from './index';

import { GUIDE } from './guide';

it('guides operators from the loaded draft token through the saved version to the reviewed live revision', () => {
  expect(GUIDE).toContain('version: 读取的 draftVersion');
  expect(GUIDE).toContain('draftVersion 等于保存返回的 version');
  expect(GUIDE).toContain('expectedLiveId: 确认时的 published.id 或 null');
});

describe('the operation catalogue', () => {
  it('is every admin route but the ones an agent must not have', () => {
    const ids = new Set(listOperations().map((op) => op.id));
    const admin = allRoutes.filter((r) => r.path.startsWith('/admin-api/') && r.auth === 'admin');
    expect(ids.size).toBeGreaterThan(150);
    expect(ids.size).toBeLessThan(admin.length);
    for (const excluded of [
      'auth.apiTokenCreate',
      'auth.adminLogin',
      'system.profileChangePassword',
    ]) {
      expect(ids.has(excluded)).toBe(false);
    }
    expect([...ids].every((id) => !id.startsWith('health.'))).toBe(true);
  });

  it('AUTH-012 — leaves out every console-only route: admins, roles and tokens are not an agent’s to manage', () => {
    const ids = new Set(listOperations().map((op) => op.id));
    const consoleOnly = allRoutes.filter((r) => r.consoleOnly === true).map((r) => r.id);
    expect(consoleOnly).toEqual(
      expect.arrayContaining([
        'system.adminCreate',
        'system.adminResetPassword',
        'system.roleUpdate',
        'auth.apiTokenCreate',
        'payment.miniTradeSync',
      ]),
    );
    for (const id of consoleOnly) expect(ids.has(id)).toBe(false);
    // Reading them stays an operation.
    expect(ids.has('system.adminList')).toBe(true);
  });

  it.each([
    ['加个商品', 'catalog.adminProductCreate'],
    ['管理员列表', 'system.adminList'],
    ['改备案号', 'system.configSave'],
    ['保存草稿', 'decor.adminDraftSave'],
    ['从网址导入图片', 'storage.attachmentImport'],
    ['商品排行', 'stats.productRanking'],
  ])('finds %s', (query, id) => {
    expect(searchOperations(query, { limit: 8 }).map((op) => op.id)).toContain(id);
  });

  it('lists one domain', () => {
    const decor = searchOperations('', { domain: 'decor' });
    expect(decor.length).toBeGreaterThan(5);
    expect(decor.every((op) => op.domain === 'decor')).toBe(true);
  });

  it('describes an operation with JSON Schemas and the contract examples', () => {
    const detail = describeOperation('catalog.adminProductCreate');
    expect(detail?.method).toBe('POST');
    expect(detail?.body).toMatchObject({ type: 'object' });
    expect(detail?.examples[0]?.body).toMatchObject({ name: '经典白T恤' });
    expect(describeOperation('auth.apiTokenCreate')).toBeNull();
  });
});

describe('calling an operation', () => {
  it('fills the path and repeats array keys in the query', () => {
    expect(fillPath('/admin-api/roles/:id', { id: '3' })).toBe('/admin-api/roles/3');
    expect(() => fillPath('/admin-api/roles/:id', {})).toThrow(OperationError);
    expect(() => fillPath('/admin-api/roles/:id', { id: '3', page: '2' })).toThrow(/page/);
    expect(toSearch({ page: 1, tag: ['a', 'b'], skip: undefined })).toBe('?page=1&tag=a&tag=b');
  });

  it('sends the bearer token and the JSON body, and hands back the answer verbatim', async () => {
    const seen: { url: string; init: RequestInit }[] = [];
    const result = await callOperation(
      {
        origin: 'https://shop.test/',
        token: 'shp_x',
        fetch: (async (url: string, init: RequestInit) => {
          seen.push({ url, init });
          return new Response(JSON.stringify({ code: 'VALIDATION_FAILED' }), {
            status: 422,
            headers: { 'content-type': 'application/json' },
          });
        }) as typeof fetch,
      },
      'system.configSave',
      {
        params: { group: 'site' },
        body: { expectedUpdatedAt: null, values: { icpNumber: '粤ICP备1号' } },
      },
    );
    expect(seen[0]?.url).toBe('https://shop.test/admin-api/system/config/site');
    expect(seen[0]?.init.method).toBe('PUT');
    expect((seen[0]?.init.headers as Record<string, string>).authorization).toBe('Bearer shp_x');
    expect(seen[0]?.init.body).toBe(
      '{"expectedUpdatedAt":null,"values":{"icpNumber":"粤ICP备1号"}}',
    );
    expect(result).toEqual({ ok: false, status: 422, data: { code: 'VALIDATION_FAILED' } });
  });

  it('refuses a body on a read, but lets an empty one through', async () => {
    const seen: RequestInit[] = [];
    const client = {
      origin: 'https://shop.test',
      token: 'shp_x',
      fetch: (async (_url: string, init: RequestInit) => {
        seen.push(init);
        return Response.json({ items: [], total: 0, page: 1, pageSize: 20 });
      }) as typeof fetch,
    };
    await expect(callOperation(client, 'system.roleList', { body: { page: 1 } })).rejects.toThrow(
      /GET/,
    );
    await expect(callOperation(client, 'system.roleList', { body: {} })).resolves.toMatchObject({
      ok: true,
    });
    expect(seen[0]?.body).toBeUndefined();
  });

  it('knows every upload route by name', () => {
    const uploads = listOperations().filter((op) => /multipart/i.test(op.summary));
    expect(uploads.map((op) => op.id)).toEqual(['storage.attachmentUpload']);
    expect(uploads.every((op) => op.multipart)).toBe(true);
  });

  it('refuses an unknown id and a file upload', async () => {
    const client = { origin: 'https://shop.test', token: 'shp_x' };
    await expect(callOperation(client, 'nope.nothing')).rejects.toThrow(OperationError);
    await expect(callOperation(client, 'storage.attachmentUpload')).rejects.toThrow(OperationError);
  });
});

describe('operator-facing receipts', () => {
  const fake = (answer: Response) => ({
    origin: 'https://shop.test',
    token: 'fixture',
    fetch: async () => answer,
  });
  it('honours domain search limits and keeps the guide restricted to described operations', () => {
    expect(searchOperations('', { domain: 'catalog', limit: 2 })).toHaveLength(2);
    for (const id of GUIDE.match(/[a-z][a-z-]*\.[a-zA-Z]+/g) ?? [])
      if (Object.hasOwn(DOMAIN_LABELS, id.split('.')[0]!))
        expect(describeOperation(id), id).not.toBeNull();
    expect(describeOperation('order.adminDeleteMany')).toMatchObject({
      response: expect.any(Object),
      expectedStatus: 200,
      outcomeGuide: expect.stringContaining('跳过'),
    });
  });
  it('checks successful status, media type and shape before accepting an identity', async () => {
    for (const response of [
      Response.json({}),
      new Response(null, { status: 204 }),
      Response.json({}, { status: 201 }),
      new Response('ok'),
      new Response('{', { headers: { 'content-type': 'application/json' } }),
    ]) {
      expect(await callOperation(fake(response), 'auth.adminMe')).toMatchObject({
        ok: false,
        outcome: 'failed',
      });
    }
    expect(
      await callOperation(fake(new Response(null, { status: 204 })), 'coupon.adminDelete', {
        params: { id: '5' },
      }),
    ).toEqual({ ok: true, status: 204, data: null });
  });
  it('never suggests resubmitting a write with an unreadable receipt', async () => {
    const replies = [
      Response.json({}),
      new Response(null, { status: 204 }),
      new Response('gateway', { status: 503 }),
    ];
    for (const reply of replies)
      expect(await callOperation(fake(reply), 'order.adminDeleteMany')).toMatchObject({
        ok: false,
        outcome: 'unknown',
      });
    expect(
      await callOperation(
        {
          ...fake(Response.json({})),
          fetch: async () => {
            throw new DOMException('timeout', 'TimeoutError');
          },
        },
        'order.adminDeleteMany',
      ),
    ).toMatchObject({ ok: false, status: 0, outcome: 'unknown' });
  });
  it('distinguishes queued, unchanged, partial, failed and complete answers', () => {
    const r = (data: unknown) => ({ ok: true, status: 200, data });
    expect(outcomeOf('notification.adminLogRetry', r({ succeeded: true }))).toBe('accepted');
    expect(outcomeOf('notification.adminLogRetry', r({ succeeded: false }))).toBe('unchanged');
    expect(outcomeOf('system.configTest', r({ ok: false }))).toBe('failed');
    expect(outcomeOf('coupon.adminGrant', r({ granted: 1, skippedUserIds: ['2'] }))).toBe(
      'partial',
    );
    expect(outcomeOf('order.adminDeleteMany', r({ deleted: 0, skippedIds: ['2'] }))).toBe(
      'unchanged',
    );
    expect(outcomeOf('order.adminDeleteMany', r({ deleted: 3, skippedIds: [] }))).toBe('complete');
  });
  it('summarises the real row count and cancels streams over the byte budget', async () => {
    const payload = {
      filename: 'orders.csv',
      contentType: 'text/csv',
      rowCount: 7,
      truncated: false,
      content: '单'.repeat(30_000),
    };
    const result = await callOperation(
      { ...fake(Response.json(payload)), output: 'summary' },
      'order.adminExport',
    );
    expect(result).toMatchObject({
      ok: false,
      outcome: 'truncated',
      data: { truncated: true, serverTruncated: false, rowCount: 7 },
    });
    expect(JSON.stringify(result)).not.toContain(payload.content);
    let cancelled = false;
    const stream = new ReadableStream({
      pull(controller) {
        controller.enqueue(new Uint8Array(128 * 1024));
      },
      cancel() {
        cancelled = true;
      },
    });
    const response = new Response(stream, { headers: { 'content-type': 'application/json' } });
    expect(await callOperation(fake(response), 'order.adminExport')).toMatchObject({
      ok: false,
      outcome: 'truncated',
    });
    expect(cancelled).toBe(true);
  });
});
