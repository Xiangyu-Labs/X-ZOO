import { describe, expect, it, vi } from 'vitest';
import { taroFake } from '@/test/taro-fake/taro';
import { onNetworkReachability } from './network';

describe('onNetworkReachability', () => {
  it.each([true, false])('prefers a fresh event over a delayed snapshot: %s', async (online) => {
    taroFake.setNetwork(!online);
    const listener = vi.fn();
    const dispose = onNetworkReachability(listener);
    taroFake.setNetwork(online);
    await Promise.resolve();
    dispose();
    taroFake.setNetwork(!online);
    expect(listener.mock.calls).toEqual([[online]]);
  });
  it('ignores a snapshot after disposal', async () => {
    const listener = vi.fn();
    onNetworkReachability(listener)();
    await Promise.resolve();
    expect(listener).not.toHaveBeenCalled();
  });
});
