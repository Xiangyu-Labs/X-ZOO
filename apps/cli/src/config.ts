import { randomUUID } from 'node:crypto';
import { chmod, lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { resolveConfig, UsageError, type ShopConfig } from './args';

/**
 * Where `shop login` keeps the shop's address and the token:
 * `$XDG_CONFIG_HOME/shop/config.json` (default `~/.config/shop/`), readable by
 * the owner only. `SHOP_ORIGIN` + `SHOP_TOKEN` override it as a pair, for a CI
 * job or a one-off against another shop (see `resolveConfig`).
 */
export function configPath(): string {
  const base = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(base, 'shop', 'config.json');
}

export async function loadConfig(): Promise<ShopConfig | null> {
  if (process.env.SHOP_ORIGIN !== undefined || process.env.SHOP_TOKEN !== undefined)
    return resolveConfig(null, process.env);
  let saved: Partial<ShopConfig> | null = null;
  try {
    saved = JSON.parse(await readFile(configPath(), 'utf8')) as Partial<ShopConfig>;
  } catch {
    // no file yet — the environment may still carry both
  }
  return resolveConfig(saved, process.env);
}

export async function saveConfig(config: ShopConfig): Promise<string> {
  const file = configPath();
  const dir = path.dirname(file);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if (!(await lstat(dir)).isDirectory()) throw new UsageError('登录配置目录无效');
  await chmod(dir, 0o700);
  const temporary = path.join(dir, `.config-${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, `${JSON.stringify(config)}\n`, {
      mode: 0o600,
      flag: 'wx',
      flush: true,
    });
    await rename(temporary, file);
  } finally {
    await rm(temporary, { force: true });
  }
  return file;
}

export async function clearConfig(): Promise<void> {
  await rm(configPath(), { force: true });
}
