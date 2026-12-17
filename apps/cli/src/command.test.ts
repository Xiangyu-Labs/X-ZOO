import { mkdtemp, rm, readFile, stat, writeFile, chmod } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { it, expect, vi, beforeEach, afterEach } from 'vitest';
import { run } from './command';
import { loadConfig, saveConfig, configPath } from './config';
import { hiddenToken } from './token';

let temporary: string;
const cfg = { origin: 'https://fixture.example', token: 'shp_fixture' };
const me = { id: '3', name: 'Admin', account: 'fixture', isSuper: false, permissions: [] };

beforeEach(async () => {
  temporary = await mkdtemp(path.join(os.tmpdir(), 'shop-cli-'));
  vi.stubEnv('XDG_CONFIG_HOME', temporary);
  vi.stubEnv('SHOP_ORIGIN', undefined);
  vi.stubEnv('SHOP_TOKEN', undefined);
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await rm(temporary, { recursive: true, force: true });
});

it('does not echo terminal input or queued edits', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const lines: string[] = [];
  output.on('data', (chunk) => lines.push(String(chunk)));
  const value = hiddenToken(input, output);
  input.write('fixture-input\r');
  expect(await value).toBe('fixture-input');
  expect(lines.join('')).not.toContain('fixture-input');
  input.end();
  output.end();
});

it('uses a private replacement, and will not overwrite it after a malformed login result', async () => {
  const file = await saveConfig(cfg);
  expect((await stat(file)).mode & 0o777).toBe(0o600);
  await chmod(file, 0o644);
  await chmod(path.dirname(file), 0o755);
  const old = await stat(file);
  await saveConfig(cfg);
  expect((await stat(file)).ino).not.toBe(old.ino);
  expect((await stat(file)).mode & 0o777).toBe(0o600);
  expect((await stat(path.dirname(file))).mode & 0o777).toBe(0o700);
  vi.stubGlobal('fetch', async () => Response.json({}));
  expect(await run(['login', '--origin', 'https://other.example', '--token', 'shp_new'])).toBe(1);
  expect(await loadConfig()).toEqual(cfg);
});

it('does not mix an environment override with saved login or suggest logout cleared it', async () => {
  await saveConfig(cfg);
  await writeFile(configPath(), JSON.stringify({ ...cfg, origin: 'broken' }));
  vi.stubEnv('SHOP_ORIGIN', 'https://active.example');
  vi.stubEnv('SHOP_TOKEN', 'shp_active');
  expect((await loadConfig())?.origin).toBe('https://active.example');
  expect(await run(['logout'])).toBe(0);
  expect(process.stdout.write).toHaveBeenCalledWith(
    expect.stringContaining('"environmentActive": true'),
  );
});

it('rejects ignored target flags before contacting a shop; preview resolves only the actual administrator', async () => {
  const fetch = vi.fn(async () => Response.json(me));
  vi.stubGlobal('fetch', fetch);
  await saveConfig(cfg);
  await expect(
    run(['call', 'order.adminDeleteMany', '--origin', 'https://other.example']),
  ).rejects.toMatchObject({ name: 'UsageError' });
  expect(fetch).not.toHaveBeenCalled();
  expect(await run(['call', 'order.adminDeleteMany', '--preview'])).toBe(0);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(fetch).toHaveBeenCalledWith(
    'https://fixture.example/admin-api/auth/me',
    expect.objectContaining({ method: 'GET' }),
  );
  expect(process.stdout.write).toHaveBeenCalledWith(expect.stringContaining(cfg.origin));
  expect(process.stdout.write).not.toHaveBeenCalledWith(expect.stringContaining(cfg.token));
});

it('leaves a completed subset readable but provides a strict nonzero outcome, and marks lost receipts unknown', async () => {
  await saveConfig(cfg);
  const args = ['call', 'order.adminDeleteMany', '--body', '{"ids":["1","2"]}'];
  vi.stubGlobal('fetch', async () => Response.json({ deleted: 1, skippedIds: ['2'] }));
  expect(await run(args)).toBe(0);
  expect(await run([...args, '--strict'])).toBe(3);
  expect(process.stdout.write).toHaveBeenCalledWith(expect.stringContaining('skippedIds'));
  vi.stubGlobal('fetch', async () => {
    throw new DOMException('timeout', 'TimeoutError');
  });
  expect(await run([...args, '--strict'])).toBe(6);
  expect(process.stdout.write).toHaveBeenCalledWith(expect.stringContaining('不要重复提交'));
});

it('keeps large read output in a private new file and never replaces an existing one', async () => {
  await saveConfig(cfg);
  const data = {
    filename: 'orders.csv',
    contentType: 'text/csv',
    rowCount: 2,
    truncated: false,
    content: '单'.repeat(25000),
  };
  vi.stubGlobal('fetch', async () => Response.json(data));
  const file = path.join(temporary, 'orders.json');
  const args = ['call', 'order.adminExport', '--output', file];
  expect(await run(args)).toBe(0);
  expect((await stat(file)).mode & 0o777).toBe(0o600);
  expect(JSON.parse(await readFile(file, 'utf8'))).toEqual(data);
  expect(process.stdout.write).not.toHaveBeenCalledWith(expect.stringContaining(data.content));
  await expect(run(args)).rejects.toMatchObject({ code: 'EEXIST' });
});
