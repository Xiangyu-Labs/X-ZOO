import { spawn } from 'node:child_process';
import { ensureBuild } from '@shop/testing/build-inputs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * The H5 bundle `edge.ts` serves: the mini-program (`apps/mini`) built for H5
 * as "模拟小程序": `TARO_APP_PLATFORM_EMULATION=mp`, so it signs in with
 * `wx.login` codes and pays through `requestPayment` like the WeChat build,
 * answered by the harness (`gateway-control.ts`) instead of WeChat. Its own
 * output directory: the plain `build:h5` (the decoration preview) never
 * carries the emulation.
 *
 * Rebuilding on every run would cost time the suite does not need to pay when
 * nothing changed: only stamped outputs with matching source, toolchain and
 * version settings are reused.
 */

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.join(HERE, '..', '..', '..');
const MINI_DIR = path.join(REPO_ROOT, 'apps', 'mini');
/** The directory the edge serves. */
export const H5_DIST_DIR = path.join(MINI_DIR, 'dist', 'h5-mp-emulation');
export async function ensureH5Build(options: { log: (line: string) => void }): Promise<void> {
  const built = await ensureBuild('mini', path.join(H5_DIST_DIR, 'index.html'), async () => {
    options.log('h5: building apps/mini (pnpm run build:h5:mp-emulation)');
    await run('pnpm', ['run', 'build:h5:mp-emulation'], MINI_DIR, options.log, {
      NODE_ENV: 'production',
    });
  });
  if (!built) options.log('h5: matching emulation bundle found');
}

function run(
  command: string,
  args: string[],
  cwd: string,
  log: (line: string) => void,
  env: NodeJS.ProcessEnv = {},
): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, ...env },
    });
    child.stdout?.on('data', (chunk: Buffer) => {
      for (const line of chunk.toString('utf8').split('\n')) if (line.trim()) log(`h5: ${line}`);
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      for (const line of chunk.toString('utf8').split('\n')) if (line.trim()) log(`h5: ${line}`);
    });
    child.once('error', reject);
    child.once('exit', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${command} ${args.join(' ')} exited with code ${code}`));
    });
  });
}
