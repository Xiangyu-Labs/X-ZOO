import { z } from 'zod';
import { pruneInbox } from '@shop/core/notification';
import { defineJob } from '../define-job';
import { drainInBatches } from '../drain';

export default defineJob({
  name: 'notification.pruneInbox',
  schema: z.object({ limit: z.number().int().min(1).max(5000).default(500) }).prefault({}),
  concurrency: 1,
  repeat: { pattern: '25 4 * * *' },
  handler: async (ctx, payload) => {
    let eligible = 0,
      preview = false;
    const removed = await drainInBatches(async () => {
      const result = await pruneInbox(ctx, payload.limit);
      eligible += result.eligible;
      preview = result.preview;
      return result.removed;
    }, payload);
    ctx.logger.info({ eligible, removed, preview }, 'notification inbox retention');
  },
});
