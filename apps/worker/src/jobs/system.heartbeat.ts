import { z } from 'zod';
import { defineJob } from '../define-job';
// Keep one cheap completion per minute even in an otherwise idle queue.
// The shared completion listener, never this handler, records the proof.
export default defineJob({
  name: 'system.heartbeat',
  schema: z.object({}).default({}),
  concurrency: 1,
  repeat: { every: 60_000 },
  handler: async (ctx) => {
    ctx.logger.debug('heartbeat');
  },
});
