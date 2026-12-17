interface Shutdown {
  timeoutMs: number;
  drain: () => Promise<unknown>;
  clearHeartbeat: () => Promise<unknown>;
  closeQueue: () => Promise<unknown>;
  closeContainer: () => Promise<unknown>;
  warn: (message: string, error?: unknown) => void;
}

/**
 * Every signal joins the same drain. Start BullMQ close synchronously, before
 * waiting on Redis: its offline queue can hold DEL (or close) indefinitely.
 * The outer deadline also covers connection cleanup; the entrypoint exits
 * once this promise settles even when a dependency cannot be closed.
 */
export function createShutdown(steps: Shutdown): () => Promise<void> {
  let stopping: Promise<void> | undefined;

  async function attempt(action: () => Promise<unknown>, failure: string): Promise<void> {
    try {
      await action();
    } catch (error) {
      steps.warn(failure, error);
    }
  }

  async function bounded(action: () => Promise<void>, ms: number, message: string): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        steps.warn(message);
        resolve();
      }, ms);
    });
    try {
      await Promise.race([action(), deadline]);
    } finally {
      clearTimeout(timer);
    }
  }

  async function shutdown(): Promise<void> {
    await Promise.all([
      attempt(steps.drain, 'could not drain worker'),
      bounded(
        () => attempt(steps.clearHeartbeat, 'could not clear the heartbeat key'),
        Math.min(1000, Math.floor(steps.timeoutMs / 4)),
        'heartbeat cleanup timed out',
      ),
    ]);
    await attempt(steps.closeQueue, 'could not close worker queue');
    await attempt(steps.closeContainer, 'could not close worker container');
  }

  return () => (stopping ??= bounded(shutdown, steps.timeoutMs, 'shutdown timed out, forcing'));
}
