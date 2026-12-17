import { readFile, open, rm } from 'node:fs/promises';
import path from 'node:path';
import { hiddenToken } from './token';
import {
  callOperation,
  describeOperation,
  GUIDE,
  outcomeOf,
  findRoute,
  type CallResult,
  searchOperations,
  uploadFile,
  type OpsClient,
} from '@shop/admin-ops';
import {
  normaliseOrigin,
  parseBody,
  parseLimit,
  parsePairs,
  parseCommand,
  UsageError,
  type ShopConfig,
} from './args';
import { clearConfig, loadConfig, saveConfig } from './config';
import { checkFreshness, DOWNLOAD_PATH } from './freshness';

/**
 * `shop` — the shop's admin API from a terminal, for a person or for an agent
 * driving a shell (Claude Code, Codex…). The same operations `/mcp` offers,
 * over the same token, through the same routes: permission checks and the
 * audit log apply exactly as in the console.
 *
 * Output is JSON on stdout. A call the server refused is still JSON on stdout
 * (`{ status, error }`, exit 1) so an agent can read what to fix; a usage
 * mistake or a request that never got an answer is a line on stderr (exit 2
 * and 1).
 */

const HELP = `shop — 用命令行管理商城

  shop login --origin https://x-zoo.vip --token -   保存地址和令牌（令牌从标准输入读，避免留在命令历史里）
  shop logout                                     删除本机保存的令牌（令牌本身要到后台撤销）
  shop whoami                                     当前身份和权限
  shop ops [关键词] [--domain 领域] [--limit N]    搜索可用的操作
  shop describe <操作id>                          参数说明和示例
  shop call <操作id> [--param k=v]... [--query k=v]... [--body JSON|@文件|@-] [--preview | --strict] [--output 新文件]
  shop upload <本地文件> [--category 分类id] [--directory 目录] [--preview | --strict]
  shop guide                                      常见任务怎么做

--preview 只核对实际商城、身份和目标操作，不执行该操作。--output 仅用于 GET，保存为仅本人可读的 JSON 新文件。
--strict 在 HTTP 成功时也区分完成(0)、部分完成(3)、无变更(4)、已受理(5)、未知(6)、业务失败(7)、截断(8)。
回执异常先核对，不要重复写入。查询过大请缩小条件或分页。
令牌在后台「设置 → API 令牌」新建。也可以用环境变量 SHOP_ORIGIN + SHOP_TOKEN（成对使用）。
最新版本：curl -o shop.js <商城地址>${DOWNLOAD_PATH}`;

function print(value: unknown): void {
  process.stdout.write(`${typeof value === 'string' ? value : JSON.stringify(value, null, 2)}\n`);
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

/** Typed into a terminal: prompt and take one line. Piped in: read it all. */
async function readToken(): Promise<string> {
  if (!process.stdin.isTTY) return readStdin();
  return hiddenToken(process.stdin, process.stderr);
}

function readSource(source: string): Promise<string> {
  return source === '-' ? readStdin() : readFile(source, 'utf8');
}

const CALL_TIMEOUT_MS = 60_000;
const UPLOAD_TIMEOUT_MS = 300_000;

/** `fetch` that gives up: a stuck server must not hang the agent driving this. */
function fetchWithin(ms: number): typeof fetch {
  return (input, init) =>
    fetch(input, { ...init, signal: init?.signal ?? AbortSignal.timeout(ms) });
}

/** Started by the first command that talks to a shop; awaited before exit. */
let freshness: Promise<string | null> = Promise.resolve(null);

function connect(config: ShopConfig, timeoutMs = CALL_TIMEOUT_MS): OpsClient {
  freshness = checkFreshness(config.origin);
  return { ...config, fetch: fetchWithin(timeoutMs) };
}

async function client(timeoutMs?: number): Promise<OpsClient> {
  const config = await loadConfig();
  if (!config) throw new UsageError('还没登录：先运行 shop login --origin <商城地址> --token -');
  return connect(config, timeoutMs);
}

const strictCodes = {
  complete: 0,
  partial: 3,
  unchanged: 4,
  accepted: 5,
  unknown: 6,
  failed: 7,
  truncated: 8,
} as const;

async function finish(
  id: string,
  result: CallResult,
  strict = false,
  output?: string,
): Promise<number> {
  const outcome = outcomeOf(id, result);
  if (result.ok && output) {
    const handle = await open(output, 'wx', 0o600);
    try {
      await handle.writeFile(JSON.stringify(result.data) + '\n');
    } catch (error) {
      await rm(output, { force: true });
      throw error;
    } finally {
      await handle.close();
    }
    print({ savedTo: output, status: result.status, outcome });
  } else if (strict || !result.ok) {
    print({
      status: result.status,
      outcome,
      ...(result.ok ? { data: result.data } : { error: result.data }),
    });
  } else print(result.data);
  if (strict && !result.ok && outcome === 'failed') return 1;
  return strict ? strictCodes[outcome] : result.ok ? 0 : 1;
}

async function preview(shop: OpsClient, id: string): Promise<number> {
  const route = findRoute(id);
  if (!route) throw new UsageError('操作不存在，请先搜索');
  const me = await callOperation(shop, 'auth.adminMe');
  if (!me.ok) return finish('auth.adminMe', me);
  print({
    preview: true,
    origin: shop.origin,
    account: (me.data as { account: string }).account,
    id,
    method: route.method,
    permission: route.permission ?? null,
  });
  return 0;
}

export async function run(argv: string[]): Promise<number> {
  const { values, command, rest } = parseCommand(argv);
  if (values.help || !command || command === 'help') {
    print(HELP);
    return 0;
  }

  switch (command) {
    case 'login': {
      if (!values.origin || !values.token) {
        throw new UsageError('用法：shop login --origin https://x-zoo.vip --token -');
      }
      const origin = normaliseOrigin(values.origin);
      const token = (values.token === '-' ? await readToken() : values.token).trim();
      if (!token.startsWith('shp_')) throw new UsageError('令牌应以 shp_ 开头');
      const config = { origin, token };
      const me = await callOperation(connect(config), 'auth.adminMe');
      if (!me.ok) {
        print({ status: me.status, error: me.data });
        return 1;
      }
      const file = await saveConfig(config);
      print({
        savedTo: file,
        me: me.data,
        origin,
        ...(process.env.SHOP_TOKEN !== undefined || process.env.SHOP_ORIGIN !== undefined
          ? { note: '环境变量仍优先，请检查 SHOP_ORIGIN 和 SHOP_TOKEN' }
          : {}),
      });
      return 0;
    }
    case 'logout': {
      await clearConfig();
      const environmentActive = Boolean(
        process.env.SHOP_ORIGIN?.trim() && process.env.SHOP_TOKEN?.trim(),
      );
      print({
        loggedOut: !environmentActive,
        environmentActive,
        savedLoginRemoved: true,
        note: environmentActive
          ? '本机登录已删除，但环境变量仍有效。请同时清除 SHOP_ORIGIN 和 SHOP_TOKEN。'
          : '已删除本机保存的登录。令牌仍有效，如不再使用请到后台撤销。',
      });
      return 0;
    }
    case 'whoami':
      return finish('auth.adminMe', await callOperation(await client(), 'auth.adminMe'));
    case 'ops': {
      const limit = parseLimit(values.limit);
      print(
        searchOperations(rest.join(' '), {
          ...(limit === undefined ? {} : { limit }),
          ...(values.domain ? { domain: values.domain } : {}),
        }),
      );
      return 0;
    }
    case 'describe': {
      const [id] = rest;
      if (!id) throw new UsageError('用法：shop describe <操作id>');
      const detail = describeOperation(id);
      if (!detail) throw new UsageError('没有这个操作，请先用 shop ops 搜索');
      print(detail);
      return 0;
    }
    case 'call': {
      const [id] = rest;
      if (!id)
        throw new UsageError('用法：shop call <操作id> [--param k=v] [--query k=v] [--body JSON]');
      const route = findRoute(id);
      if (!route) throw new UsageError('没有这个操作，请先用 shop ops 搜索');
      if (values.output !== undefined && route.method !== 'GET')
        throw new UsageError('--output 只适用于读取操作');
      const params = parsePairs(values.param, '--param'),
        query = parsePairs(values.query, '--query');
      if (values.preview) return preview(await client(), id);
      const body = await parseBody(values.body, readSource);
      const shop = await client();
      const result = await callOperation(
        { ...shop, output: values.output ? 'file' : 'summary' },
        id,
        { params, query, ...(body === undefined ? {} : { body }) },
      );
      return finish(id, result, values.strict, values.output);
    }
    case 'upload': {
      const [file] = rest;
      if (!file) throw new UsageError('用法：shop upload <本地文件> [--category 分类id]');
      const shop = await client(UPLOAD_TIMEOUT_MS);
      if (values.preview) return preview(shop, 'storage.attachmentUpload');
      return finish(
        'storage.attachmentUpload',
        await uploadFile(shop, {
          bytes: await readFile(file),
          filename: path.basename(file),
          ...(values.category ? { categoryId: values.category } : {}),
          ...(values.directory ? { directory: values.directory } : {}),
        }),
        values.strict,
      );
    }
    case 'guide':
      print(GUIDE);
      return 0;
    default:
      throw new UsageError(`不认识的命令：${command}。运行 shop help 查看用法。`);
  }
}

export const hint = () => freshness;
