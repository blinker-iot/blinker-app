import '@angular/compiler';
import { App } from '@capacitor/app';
import { SystemBars, SystemBarsStyle, SystemBarType } from '@capacitor/core';
import { ViewService } from './view.service';
const native = vi.hoisted(() => ({
  platform: 'web', available: false, setTheme: vi.fn(),
}));
vi.mock('@capacitor/app', () => ({ App: { addListener: vi.fn() } }));
vi.mock('@capacitor/core', async original =>
  {
    const core = await original<typeof import('@capacitor/core')>();
    return Object.assign({}, core, {
      Capacitor: Object.assign({}, core.Capacitor, {
        getPlatform: () => native.platform,
        isPluginAvailable: (name: string) => native.available && name === 'BlinkerStatusBar',
      }),
      registerPlugin: (name: string) => name === 'BlinkerStatusBar'
        ? { setTheme: native.setTheme } : core.registerPlugin(name),
      SystemBars: { setStyle: vi.fn() },
    });
  });

describe('App status bar theme', () => {
  beforeEach(() => {
    vi.clearAllMocks(); localStorage.clear();
    native.platform = 'web'; native.available = false;
    native.setTheme.mockResolvedValue(undefined);
    vi.mocked(SystemBars.setStyle).mockResolvedValue(undefined);
    vi.mocked(App.addListener).mockResolvedValue({ remove: async () => {} });
  });
  function create() {
    const ports = [{}, {}, { is: (kind: string) => kind === 'hybrid' }, {}, {}, {}, {}, {}, {}, {}, {}, {}, {}];
    return new ViewService(...(ports as unknown as ConstructorParameters<typeof ViewService>));
  }
  it('pairs the Android cold-start backdrop and icons before syncing Capacitor, even across a theme change', async () => {
    native.platform = 'android'; native.available = true;
    localStorage.setItem('blinker-theme', 'dark');
    let release!: () => void;
    native.setTheme.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
    const view = create();
    await vi.waitFor(() => expect(native.setTheme).toHaveBeenCalledWith({ dark: true }));
    expect(SystemBars.setStyle).not.toHaveBeenCalled();
    view.setTheme('light');
    release(); await view['systemBarsTail'];
    expect(native.setTheme).toHaveBeenLastCalledWith({ dark: false });
    expect(SystemBars.setStyle).toHaveBeenCalledTimes(1);
    expect(SystemBars.setStyle).toHaveBeenCalledWith({ bar: SystemBarType.StatusBar, style: SystemBarsStyle.Light });
  });
  it('pairs explicit light/dark native content with the App backdrop, independent of device skin', async () => {
    const view = create(); await view['systemBarsTail'];
    expect(SystemBars.setStyle).toHaveBeenLastCalledWith({ bar: SystemBarType.StatusBar, style: SystemBarsStyle.Light });
    expect(document.documentElement.style.getPropertyValue('--app-status-bar-background')).toBe('#f7f9fc');
    document.body.style.setProperty('--ion-background-color', '#ffffff');
    view.setTheme('dark'); await view['systemBarsTail'];
    expect(SystemBars.setStyle).toHaveBeenLastCalledWith({ bar: SystemBarType.StatusBar, style: SystemBarsStyle.Dark });
    expect(document.documentElement.style.getPropertyValue('--app-status-bar-background')).toBe('#071b2e');
  });
  it('pairs the Android window with the App, even if the built-in call fails', async () => {
    native.platform = 'android'; native.available = true;
    const view = create(); await view['systemBarsTail'];
    expect(native.setTheme).toHaveBeenLastCalledWith({ dark: false });
    vi.mocked(SystemBars.setStyle).mockRejectedValueOnce(new Error('unavailable'));
    view.setTheme('dark'); await view['systemBarsTail'];
    expect(native.setTheme).toHaveBeenLastCalledWith({ dark: true });
    native.setTheme.mockRejectedValueOnce(new Error('window detached'));
    view.setTheme('light'); await view['systemBarsTail'];
    view.setTheme('dark'); await view['systemBarsTail'];
    expect(native.setTheme).toHaveBeenCalledTimes(4);
    expect(native.setTheme).toHaveBeenLastCalledWith({ dark: true });
  });
  it('keeps iOS and older APKs on the built-in path', async () => {
    native.platform = 'ios'; native.available = true;
    const view = create(); await view['systemBarsTail'];
    native.platform = 'android'; native.available = false;
    view.setTheme('dark'); await view['systemBarsTail'];
    expect(native.setTheme).not.toHaveBeenCalled();
    expect(SystemBars.setStyle).toHaveBeenCalledTimes(2);
  });
  it('serializes delayed native writes, tolerates rejection and reapplies the current theme on foreground', async () => {
    let release!: () => void;
    vi.mocked(SystemBars.setStyle).mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const view = create(); await vi.waitFor(() => expect(SystemBars.setStyle).toHaveBeenCalledTimes(1));
    view.setTheme('dark'); view.setTheme('light');
    expect(SystemBars.setStyle).toHaveBeenCalledTimes(1);
    release(); await view['systemBarsTail'];
    expect(SystemBars.setStyle).toHaveBeenLastCalledWith({ bar: SystemBarType.StatusBar, style: SystemBarsStyle.Light });
    vi.mocked(SystemBars.setStyle).mockRejectedValueOnce(new Error('native unavailable'));
    view.setTheme('dark'); await view['systemBarsTail'];
    view['observeSystemBars'](); await view['systemBarsTail'];
    // Capacitor declares several overloads. Vitest only infers the last (backButton).
    const calls = vi.mocked(App.addListener).mock.calls as unknown as [string, (s: { isActive: boolean }) => void][];
    const callback = calls.find(([event]) => event === 'appStateChange')![1];
    callback({ isActive: true }); await view['systemBarsTail'];
    expect(SystemBars.setStyle).toHaveBeenLastCalledWith({ bar: SystemBarType.StatusBar, style: SystemBarsStyle.Dark });
    view['observeSystemBars'](); expect(App.addListener).toHaveBeenCalledTimes(1);
  });
});
