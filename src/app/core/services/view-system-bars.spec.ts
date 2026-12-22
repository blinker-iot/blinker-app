import '@angular/compiler';
import { App } from '@capacitor/app';
import { SystemBars, SystemBarsStyle, SystemBarType } from '@capacitor/core';
import { ViewService } from './view.service';
vi.mock('@capacitor/app', () => ({ App: { addListener: vi.fn() } }));
vi.mock('@capacitor/core', async original =>
  Object.assign({}, await original<typeof import('@capacitor/core')>(), { SystemBars: { setStyle: vi.fn() } }));

describe('App status bar theme', () => {
  beforeEach(() => {
    vi.clearAllMocks(); localStorage.clear();
    vi.mocked(SystemBars.setStyle).mockResolvedValue(undefined);
    vi.mocked(App.addListener).mockResolvedValue({ remove: async () => {} });
  });
  function create() {
    const ports = [{}, {}, { is: (kind: string) => kind === 'hybrid' }, {}, {}, {}, {}, {}, {}, {}, {}, {}, {}];
    return new ViewService(...(ports as unknown as ConstructorParameters<typeof ViewService>));
  }
  it('pairs explicit light/dark native content with the App backdrop, independent of device skin', async () => {
    const view = create(); await view['systemBarsTail'];
    expect(SystemBars.setStyle).toHaveBeenLastCalledWith({ bar: SystemBarType.StatusBar, style: SystemBarsStyle.Light });
    expect(document.documentElement.style.getPropertyValue('--app-status-bar-background')).toBe('#f7f9fc');
    document.body.style.setProperty('--ion-background-color', '#ffffff');
    view.setTheme('dark'); await view['systemBarsTail'];
    expect(SystemBars.setStyle).toHaveBeenLastCalledWith({ bar: SystemBarType.StatusBar, style: SystemBarsStyle.Dark });
    expect(document.documentElement.style.getPropertyValue('--app-status-bar-background')).toBe('#071b2e');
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
