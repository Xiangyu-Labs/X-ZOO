import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

type Build = 'web' | 'mini';
const ROOT = path.resolve(import.meta.dirname, '../../..');

/** Include source deletions, lockfiles, inherited TS configuration, schema
 * journal and every tracked workspace input. Never hash a connection URL,
 * production key or a local .env: unmodelled local settings disable reuse. */
export function buildFingerprint(kind: Build, root = ROOT, env = process.env): string | null {
  const base = path.join(root, 'apps', kind);
  const inputs = [
    'package.json',
    'pnpm-lock.yaml',
    'pnpm-workspace.yaml',
    'tsconfig*.json',
    'turbo.json',
    'packages',
    'apps/' + kind,
    'patches',
  ];
  for (const directory of [root, base]) {
    if (
      readdirSync(directory).some((name) =>
        /^\.env(?:\.(?:local|production|production\.local))?$/.test(name),
      )
    )
      return null;
  }
  const names = execFileSync(
    'git',
    ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', ...inputs],
    { cwd: root, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 },
  )
    .split('\0')
    .filter(Boolean)
    .sort();
  if (!names.length) return null;
  const digest = createHash('sha256');
  const settings =
    kind === 'mini'
      ? ['TARO_APP_VERSION', 'TARO_APP_API_ORIGIN', 'TARO_APP_PLATFORM_EMULATION']
      : Object.keys(env)
          .filter((key) => key.startsWith('NEXT_PUBLIC_'))
          .sort();
  digest.update(
    JSON.stringify([
      2,
      kind,
      process.version,
      process.platform,
      process.arch,
      settings.map((name) => [name, env[name] ?? null]),
    ]),
  );
  for (const name of names) {
    const file = path.join(root, name);
    const info = lstatSync(file, { throwIfNoEntry: false });
    if (info && !info.isFile()) return null;
    digest.update(JSON.stringify([name, info?.size ?? -1]));
    if (info) digest.update(readFileSync(file));
  }
  return digest.digest('hex');
}

function stamp(input: string | null, marker: string) {
  const info = lstatSync(marker, { throwIfNoEntry: false });
  if (!input || !info?.isFile() || !info.size) return null;
  return createHash('sha256').update(input).update(readFileSync(marker)).digest('hex');
}

export async function ensureBuild(
  kind: Build,
  marker: string,
  build: () => Promise<void>,
  root = ROOT,
  env = process.env,
) {
  const receipt = path.join(path.dirname(marker), '.shop-e2e-inputs');
  const input = buildFingerprint(kind, root, env);
  const current = stamp(input, marker);
  if (
    env.SHOP_E2E_BUILD !== '1' &&
    current &&
    lstatSync(receipt, { throwIfNoEntry: false })?.isFile() &&
    readFileSync(receipt, 'utf8') === current
  )
    return false;
  if (kind === 'web' && env.SHOP_E2E_PREBUILT === '1')
    throw new Error('prebuilt browser bundle does not match these inputs');
  await build();
  const next = stamp(input, marker);
  if (!lstatSync(marker, { throwIfNoEntry: false })?.isFile())
    throw new Error('build did not produce its marker');
  if (input !== buildFingerprint(kind, root, env)) throw new Error('source changed while building');
  const temporary = receipt + '.' + randomUUID();
  writeFileSync(temporary, next ?? 'local-only', { flag: 'wx', mode: 0o600 });
  renameSync(temporary, receipt);
  return true;
}
