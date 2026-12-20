import { describe, it, expect, vi, afterEach } from 'vitest';
import { Wechat } from 'capacitor-wechat';
import { wechatAvailability } from './social-login-availability';
import { checkWechatInstallation } from '../../core/services/wechat-installation';

vi.mock('capacitor-wechat', () => ({ Wechat: { isInstalled: vi.fn() } }));

describe('WeChat read-only preflight', () => {
  afterEach(() => { vi.useRealTimers(); vi.resetAllMocks(); });
  const base = () => ({ native: true, platform: 'android', pluginAvailable: true,
    guard: { isCurrent: () => true, onPersistenceError: vi.fn() } });
  it('shares the successful native read with just the matching submission, once', async () => {
    const input = base();
    vi.mocked(Wechat.isInstalled).mockResolvedValueOnce({ value: true }).mockResolvedValue({ value: false });
    expect(await wechatAvailability(input)).toBeNull();
    expect(await checkWechatInstallation(base().guard)).toBe('not_installed');
    expect(await checkWechatInstallation(input.guard)).toBe('installed');
    expect(await checkWechatInstallation(input.guard)).toBe('not_installed');
    expect(Wechat.isInstalled).toHaveBeenCalledTimes(3);
  });
  it('does not call a missing native plugin', async () => {
    const input = { ...base(), pluginAvailable: false };
    expect(await wechatAvailability(input)).toContain('组件');
    expect(Wechat.isInstalled).not.toHaveBeenCalled();
  });
  it('reports missing WeChat and rejected plugin checks', async () => {
    vi.mocked(Wechat.isInstalled).mockResolvedValueOnce({ value: false }).mockRejectedValueOnce(Error('private detail'));
    expect(await wechatAvailability(base())).toContain('未检测到');
    expect(await wechatAvailability(base())).not.toContain('private detail');
  });
  it('bounds a hung read-only check and clears its timer', async () => {
    vi.useFakeTimers();
    vi.mocked(Wechat.isInstalled).mockReturnValueOnce(new Promise(() => {}));
    const result = wechatAvailability(base());
    await vi.advanceTimersByTimeAsync(3000);
    expect(await result).toContain('超时');
    expect(vi.getTimerCount()).toBe(0);
  });
});
