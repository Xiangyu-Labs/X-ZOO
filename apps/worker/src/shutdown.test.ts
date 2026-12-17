import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createShutdown } from './shutdown';

function fixture() {
  return {
    timeoutMs: 4000,
    drain: vi.fn(async () => {}),
    clearHeartbeat: vi.fn(async () => {}),
    closeQueue: vi.fn(async () => {}),
    closeContainer: vi.fn(async () => {}),
    warn: vi.fn(),
  };
}
const pending = () => new Promise<void>(() => {});

describe('worker shutdown', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('stops accepting work immediately, times out DEL independently and joins the in-flight drain', async () => {
    const steps = fixture();
    let release!: () => void;
    steps.drain.mockReturnValue(
      new Promise<void>((resolve) => {
        release = resolve;
      }),
    );
    steps.clearHeartbeat.mockImplementation(pending);
    const stop = createShutdown(steps);
    const first = stop();
    expect(steps.drain).toHaveBeenCalledOnce();
    expect(steps.clearHeartbeat).toHaveBeenCalledOnce();
    expect(stop()).toBe(first);
    await vi.advanceTimersByTimeAsync(1000);
    expect(steps.warn).toHaveBeenCalledWith('heartbeat cleanup timed out');
    expect(steps.closeQueue).not.toHaveBeenCalled();
    release();
    await first;
    expect(steps.closeQueue).toHaveBeenCalledOnce();
    expect(steps.closeContainer).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });
  it.each(['drain', 'closeQueue', 'closeContainer'] as const)(
    'limits the entire shutdown when %s hangs',
    async (key) => {
      const steps = fixture();
      steps[key].mockImplementation(pending);
      const stop = createShutdown(steps);
      const done = vi.fn();
      const first = stop().then(done);
      await vi.advanceTimersByTimeAsync(3999);
      expect(done).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await first;
      expect(done).toHaveBeenCalledOnce();
      expect(steps.warn).toHaveBeenCalledWith('shutdown timed out, forcing');
    },
  );
  it('still closes dependencies if Redis rejects immediately', async () => {
    const steps = fixture();
    const error = new Error('offline');
    steps.clearHeartbeat.mockRejectedValue(error);
    await createShutdown(steps)();
    expect(steps.warn).toHaveBeenCalledWith('could not clear the heartbeat key', error);
    expect(steps.closeContainer).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });
});
