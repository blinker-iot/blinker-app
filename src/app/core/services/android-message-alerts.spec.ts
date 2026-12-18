import { androidMessageAlerts } from './android-message-alerts';
import { Capacitor, registerPlugin } from '@capacitor/core';

const native = vi.hoisted(() => ({status: vi.fn()}));
vi.mock('@capacitor/core', () => ({
  Capacitor: {getPlatform: vi.fn(), isPluginAvailable: vi.fn()},
  registerPlugin: vi.fn(() => native),
}));

const androidAlertsBlocked = androidMessageAlerts.blocked;

describe('Android inbox alerts', () => {
  beforeEach(() => {
    native.status.mockReset();
    vi.mocked(Capacitor.getPlatform).mockReturnValue('android');
    vi.mocked(Capacitor.isPluginAvailable).mockReturnValue(true);
  });

  it('reads the native alert setting and only accepts an explicit block', async () => {
    expect(registerPlugin).toHaveBeenCalledWith('BlinkerMessageAlerts');
    native.status.mockResolvedValueOnce({blocked: true}).mockResolvedValueOnce({blocked: 'true'});
    expect(await androidAlertsBlocked()).toBe(true);
    expect(await androidAlertsBlocked()).toBe(false);
  });

  it('leaves the existing permission state alone on other platforms and older APKs', async () => {
    vi.mocked(Capacitor.getPlatform).mockReturnValueOnce('ios');
    expect(await androidAlertsBlocked()).toBe(false);
    vi.mocked(Capacitor.isPluginAvailable).mockReturnValueOnce(false);
    expect(await androidAlertsBlocked()).toBe(false);
    expect(native.status).not.toHaveBeenCalled();
  });

  it('does not turn a lost native response into a blocked notification', async () => {
    vi.useFakeTimers();
    try {
      native.status.mockRejectedValueOnce(new Error('unavailable')).mockReturnValueOnce(new Promise(() => {}));
      expect(await androidAlertsBlocked()).toBe(false);
      const pending = androidAlertsBlocked();
      await vi.advanceTimersByTimeAsync(2501);
      expect(await pending).toBe(false);
    } finally { vi.useRealTimers(); }
  });
});
