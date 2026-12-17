import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';

/** readline must run in terminal mode (raw input), but all of its redraws
 * stay in a private sink, including while pasting and editing. */
export async function hiddenToken(input: NodeJS.ReadableStream, output: NodeJS.WritableStream) {
  const sink = new Writable({
    write(_chunk, _encoding, done) {
      done();
    },
  });
  const prompt = createInterface({ input, output: sink, terminal: true, historySize: 0 });
  const controller = new AbortController();
  const cancel = () => controller.abort();
  prompt.once('SIGINT', cancel);
  prompt.once('close', cancel);
  try {
    output.write('粘贴令牌（不会回显）后回车：');
    return await prompt.question('', { signal: controller.signal });
  } finally {
    prompt.close();
    sink.end();
    output.write('\n');
  }
}
