import { describe, it, expect, vi, afterEach } from 'vitest';
import { wechatAvailability } from './social-login-availability';

describe('WeChat read-only preflight', () => {
  afterEach(() => vi.useRealTimers());
  const base = () => ({ native: true, platform: 'android', pluginAvailable: true,
    installed: vi.fn().mockResolvedValue({ value: true }) });
  it('allows native installed WeChat to continue without claiming login success', async () => {
    expect(await wechatAvailability(base())).toBeNull();
  });
  it('does not call a missing native plugin', async () => {
    const input = { ...base(), pluginAvailable: false };
    expect(await wechatAvailability(input)).toContain('组件');
    expect(input.installed).not.toHaveBeenCalled();
  });
  it('reports missing WeChat and rejected plugin checks', async () => {
    expect(await wechatAvailability({ ...base(), installed: async () => ({ value: false }) })).toContain('未检测到');
    expect(await wechatAvailability({ ...base(), installed: async () => { throw Error('private detail'); } })).not.toContain('private detail');
  });
  it('bounds a hung read-only check and clears its timer', async () => {
    vi.useFakeTimers();
    const result = wechatAvailability({ ...base(), installed: () => new Promise(() => {}) });
    await vi.advanceTimersByTimeAsync(3000);
    expect(await result).toContain('超时');
    expect(vi.getTimerCount()).toBe(0);
  });
});
