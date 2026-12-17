import { EventEmitter } from 'node:events';
import type Redis from 'ioredis';
import { describe, expect, it } from 'vitest';
import { openAdminStreams, subscribeToAdmin } from './notification.stream';

describe('notification stream Redis error handling', () => {
  it('releases a reserved slot when the client leaves before subscribe is ready', async () => {
    let settled = () => {};
    class PendingSubscriber extends EventEmitter {
      subscribe() {
        return new Promise<void>((resolve) => {
          settled = resolve;
        });
      }
      disconnect() {}
    }
    const redis = { duplicate: () => new PendingSubscriber() } as unknown as Redis;
    const abort = new AbortController();
    const first = subscribeToAdmin(redis, 1, () => undefined, {
      maxPerAdmin: 1,
      signal: abort.signal,
    });
    expect(openAdminStreams(redis, 1)).toBe(1);
    abort.abort();
    await expect(first).rejects.toThrow('cancelled');
    expect(openAdminStreams(redis, 1)).toBe(0);
    settled();
    const next = subscribeToAdmin(redis, 1, () => undefined, { maxPerAdmin: 1 });
    settled();
    const close = await next;
    await close();
    expect(openAdminStreams(redis, 1)).toBe(0);
  });
  it('attaches an error listener to the duplicated subscriber and forwards errors to onError', async () => {
    class FakeSubscriber extends EventEmitter {
      async subscribe(_channel: string): Promise<number> {
        return 1;
      }
      async unsubscribe(_channel: string): Promise<number> {
        return 0;
      }
      disconnect(): void {}
    }

    const subscriber = new FakeSubscriber();
    const fakeRedis = { duplicate: () => subscriber } as unknown as Redis;
    const seen: unknown[] = [];

    const unsubscribe = await subscribeToAdmin(fakeRedis, 1, () => undefined, {
      onError: (err) => seen.push(err),
    });

    expect(subscriber.listenerCount('error')).toBeGreaterThan(0);
    const blip = new Error('ECONNRESET');
    expect(() => subscriber.emit('error', blip)).not.toThrow();
    expect(seen).toEqual([blip]);

    await unsubscribe();
  });
});
