import { parseArgs, type ParseArgsConfig } from 'node:util';
/**
 * The pure half of the CLI: turning `--param id=3 --query tag=a --query tag=b`
 * into the objects `callOperation` takes. No I/O here, so it is tested as is.
 */

export class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UsageError';
  }
}

/**
 * `k=v` pairs into an object. A key given twice becomes an array — what a
 * repeated query key means to the server. Values stay strings: the routes
 * coerce query and path values themselves.
 */
export function parsePairs(
  pairs: readonly string[] | undefined,
  flag: string,
): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const pair of pairs ?? []) {
    const at = pair.indexOf('=');
    if (at <= 0) throw new UsageError(`${flag} 需要 key=value 的形式`);
    const key = pair.slice(0, at);
    if (Object.hasOwn(Object.prototype, key) || (flag === '--param' && Object.hasOwn(out, key)))
      throw new UsageError(`${flag} 字段名不合法或重复`);
    const value = pair.slice(at + 1);
    const existing = out[key];
    out[key] =
      existing === undefined
        ? value
        : [...(Array.isArray(existing) ? existing : [existing]), value];
  }
  return out;
}

/**
 * `--body` as given: inline JSON, `@path` for a file, `@-` for stdin. The
 * reader is passed in so this stays free of `fs`.
 */
export async function parseBody(
  raw: string | undefined,
  read: (source: string) => Promise<string>,
): Promise<unknown> {
  if (raw === undefined) return undefined;
  const text = raw.startsWith('@') ? await read(raw.slice(1)) : raw;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new UsageError('--body 不是合法的 JSON');
  }
}

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * `https://x-zoo.vip/admin/` → `https://x-zoo.vip`. The token rides in every
 * request, so plain `http:` is only for a shop on this machine.
 */
export function normaliseOrigin(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new UsageError('不是合法的网址');
  }
  if (url.username || url.password) throw new UsageError('商城地址不能包含身份信息');
  const local = url.protocol === 'http:' && LOOPBACK.has(url.hostname);
  if (url.protocol !== 'https:' && !local) {
    throw new UsageError('网址必须以 https:// 开头（http:// 只能用于本机）');
  }
  return url.origin;
}

/** `--limit`: a whole number from 1 up, or not given. */
export function parseLimit(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const limit = Number(raw);
  if (!Number.isInteger(limit) || limit < 1) {
    throw new UsageError('--limit 需要正整数');
  }
  return limit;
}

export interface ShopConfig {
  origin: string;
  token: string;
}

/**
 * The saved login and `SHOP_ORIGIN` / `SHOP_TOKEN`, as one answer. The two
 * halves never mix across sources: an `SHOP_ORIGIN` pointing somewhere else
 * must not pick up the token saved for the real shop and send it there.
 */
export function resolveConfig(
  saved: Partial<ShopConfig> | null,
  env: { SHOP_ORIGIN?: string | undefined; SHOP_TOKEN?: string | undefined },
): ShopConfig | null {
  if (env.SHOP_ORIGIN !== undefined || env.SHOP_TOKEN !== undefined) {
    if (!env.SHOP_ORIGIN?.trim() || !env.SHOP_TOKEN?.trim())
      throw new UsageError('请同时设置 SHOP_ORIGIN 和 SHOP_TOKEN，不能混用本机登录');
    return { origin: normaliseOrigin(env.SHOP_ORIGIN), token: env.SHOP_TOKEN.trim() };
  }
  if (
    !saved ||
    typeof saved.origin !== 'string' ||
    typeof saved.token !== 'string' ||
    !saved.token.trim()
  )
    return null;
  return { origin: normaliseOrigin(saved.origin), token: saved.token.trim() };
}

const OPTIONS = {
  origin: { type: 'string' },
  token: { type: 'string' },
  domain: { type: 'string' },
  limit: { type: 'string' },
  param: { type: 'string', multiple: true, short: 'p' },
  query: { type: 'string', multiple: true, short: 'q' },
  body: { type: 'string', short: 'b' },
  category: { type: 'string' },
  directory: { type: 'string' },
  preview: { type: 'boolean' },
  strict: { type: 'boolean' },
  output: { type: 'string' },
  help: { type: 'boolean', short: 'h' },
} satisfies ParseArgsConfig['options'];

const commands = new Map<string, [number, number, string[]]>([
  ['login', [0, 0, ['origin', 'token']]],
  ['logout', [0, 0, []]],
  ['whoami', [0, 0, []]],
  ['ops', [0, 1, ['domain', 'limit']]],
  ['describe', [1, 1, []]],
  ['call', [1, 1, ['param', 'query', 'body', 'strict', 'preview', 'output']]],
  ['upload', [1, 1, ['category', 'directory', 'preview', 'strict']]],
  ['guide', [0, 0, []]],
  ['help', [0, 0, []]],
]);

/** Reject even a syntactically valid option if this command would ignore it. */
export function parseCommand(argv: string[]) {
  const parse = () =>
    parseArgs({ args: argv, options: OPTIONS, allowPositionals: true, strict: true, tokens: true });
  let parsed: ReturnType<typeof parse>;
  try {
    parsed = parse();
  } catch {
    throw new UsageError('参数无效或缺少值，请运行 shop help 查看用法');
  }
  const { values, positionals, tokens } = parsed;
  const [command = 'help', ...rest] = positionals;
  const spec = commands.get(command);
  if (!spec) throw new UsageError('不认识的命令，请运行 shop help 查看用法');
  if (values.help) return { command: 'help', rest, values };
  const [min, max, allowed] = spec;
  if (rest.length < min || rest.length > max || rest.some((value) => !value.trim()))
    throw new UsageError('位置参数数量或格式不符，请运行 shop help 查看用法');
  const seen = new Set<string>();
  for (const token of tokens) {
    if (token.kind !== 'option') continue;
    const { name, value } = token;
    if (
      !allowed.includes(name) ||
      value === '' ||
      (seen.has(name) && name !== 'param' && name !== 'query')
    )
      throw new UsageError('该命令不支持所给选项、空值或重复参数，请运行 shop help 查看用法');
    seen.add(name);
  }
  if (values.preview && (values.output !== undefined || values.strict))
    throw new UsageError('--preview 不能与 --output 或 --strict 同用');
  return { command, rest, values };
}
