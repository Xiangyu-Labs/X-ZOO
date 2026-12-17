import { OperationError } from '@shop/admin-ops';
import { UsageError } from './args';
import { run, hint } from './command';
/**
 * What went wrong, in words: `fetch failed` alone does not say whether the
 * address is wrong, the server is down or the certificate is bad.
 */
function explain(error: unknown): string {
  if (error instanceof DOMException && error.name === 'TimeoutError') {
    return '请求超时：没有收到回执，写操作请先核对结果，不要重复提交';
  }
  const text = error instanceof Error ? error.message : String(error);
  const cause =
    error instanceof Error ? (error.cause as { code?: string; message?: string }) : null;
  const detail = cause ? (cause.code ?? cause.message) : undefined;
  return detail ? `${text}（${detail}）` : text;
}

run(process.argv.slice(2))
  .then(
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      const known = error instanceof UsageError || error instanceof OperationError;
      process.stderr.write(`${known ? explain(error) : `出错了：${explain(error)}`}\n`);
      process.exitCode = known ? 2 : 1;
    },
  )
  .then(() => hint())
  .then((hint) => {
    if (hint) process.stderr.write(`${hint}\n`);
  });
