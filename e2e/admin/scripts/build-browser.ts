import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { ensureBuild } from '@shop/testing/build-inputs';

const web = path.resolve(import.meta.dirname, '../../../apps/web');
// No database or environment secrets are needed to build the shared bundle.
await ensureBuild('web', path.join(web, '.next/BUILD_ID'), async () => {
  execFileSync('pnpm', ['exec', 'next', 'build'], {
    cwd: web,
    stdio: 'inherit',
    env: {
      ...process.env,
      NODE_ENV: 'production',
      DATABASE_URL: 'postgres://unused@127.0.0.1:1/example',
      REDIS_URL: 'redis://127.0.0.1:1/0',
    },
  });
});
