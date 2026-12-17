import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { it, expect } from 'vitest';
import { ensureBuild } from './build-inputs';

it('reuses a matching bundle, never an old journal, changed base config, lockfile, version or replaced output', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'bundle-inputs-'));
  try {
    execFileSync('git', ['init', '--quiet'], { cwd: dir });
    for (const file of ['apps/web/.next', 'apps/mini/dist', 'packages/db/migrations/meta'])
      mkdirSync(path.join(dir, file), { recursive: true });
    writeFileSync(path.join(dir, '.gitignore'), '.next/\ndist/\n');
    writeFileSync(path.join(dir, 'package.json'), '{}');
    const marker = path.join(dir, 'apps/web/.next/BUILD_ID');
    let calls = 0;
    const build = async () => {
      writeFileSync(marker, 'build-' + ++calls);
    };
    const check = async () => ensureBuild('web', marker, build, dir, {});
    expect(await check()).toBe(true);
    expect(await check()).toBe(false);
    for (const file of [
      'tsconfig.base.json',
      'pnpm-lock.yaml',
      'packages/db/migrations/meta/_journal.json',
    ]) {
      writeFileSync(path.join(dir, file), 'v1');
      expect(await check()).toBe(true);
      expect(await check()).toBe(false);
    }
    writeFileSync(marker, 'unrelated');
    await expect(
      ensureBuild('web', marker, build, dir, { SHOP_E2E_PREBUILT: '1' }),
    ).rejects.toThrow('does not match');
    expect(await check()).toBe(true);
    const index = path.join(dir, 'apps/mini/dist/index.html');
    const h5 = (version: string, force = '0') =>
      ensureBuild(
        'mini',
        index,
        async () => {
          writeFileSync(index, 'emulation');
        },
        dir,
        { TARO_APP_VERSION: version, SHOP_E2E_BUILD: force },
      );
    expect(await h5('1')).toBe(true);
    expect(await h5('1')).toBe(false);
    expect(await h5('2')).toBe(true);
    expect(await h5('2', '1')).toBe(true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
