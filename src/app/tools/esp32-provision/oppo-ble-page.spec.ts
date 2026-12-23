import '@angular/compiler';
import { describe, expect, it, vi } from 'vitest';
import { WiFiProv } from 'capacitor-wifiprov';
import { Esp32ProvisionPage } from './esp32-provision.page';
import { OppoBleDiagnostics } from './oppo-ble-diagnostics';

vi.mock('capacitor-wifiprov', () => ({ WiFiProv: {
  connect: vi.fn(), addListener: vi.fn(), startBleScan: vi.fn(), provision: vi.fn(), requestPermissions: vi.fn(),
} }));

describe('ESP32 page existing BLE connection', () => {
  it.each([true, false])('observes only the explicit connect and preserves the original PoP, diagnostics=%s', async enabled => {
    vi.clearAllMocks();
    const callbacks = new Map<string, (event: unknown) => void>();
    vi.mocked(WiFiProv.addListener).mockImplementation(async (event: any, callback: any) => {
      callbacks.set(event, callback);
      return { remove: vi.fn(async () => undefined) };
    });
    const device = { transport: 'ble', id: 'synthetic' };
    const page = Object.assign(Object.create(Esp32ProvisionPage.prototype), {
      selectedDevice: device, current: () => true, scanWifiNetworks: vi.fn(async () => {}),
      zone: { run: (work: () => void) => work() }, cdr: { markForCheck: vi.fn() },
      listeners: [], oppoBle: enabled ? new OppoBleDiagnostics() : undefined,
    });
    Object.defineProperties(page, { canOperate: { value: true }, manualWritableSoftAp: { value: false } });
    await page.bindPluginEvents();
    expect(callbacks.has('blePhaseDiagnostic')).toBe(enabled);
    expect(WiFiProv.connect).not.toHaveBeenCalled();
    vi.mocked(WiFiProv.connect).mockImplementation(async options => {
      callbacks.get('blePhaseDiagnostic')?.({
        operationId: options && 'operationId' in options ? options.operationId : undefined,
        phase: 'connect', outcome: 'success', elapsedMs: 10,
      });
      return device as any;
    });
    await page.connectSession(undefined, 'synthetic');
    expect(WiFiProv.connect).toHaveBeenCalledExactlyOnceWith({
      pop: 'synthetic', softApPassword: undefined, ...(enabled ? { operationId: expect.any(String) } : {}),
    });
    expect(page.scanWifiNetworks).toHaveBeenCalledOnce();
    expect(page.phase).toBe('ready');
    if (enabled) {
      expect(page.oppoBle.nativeEvents).toEqual([{ attemptId: 1, phase: 'connect', outcome: 'success', nativeElapsedMs: 10 }]);
      page.oppoBle.close();
    }
    expect(WiFiProv.provision).not.toHaveBeenCalled();
    expect(WiFiProv.requestPermissions).not.toHaveBeenCalled();
    expect(WiFiProv.startBleScan).not.toHaveBeenCalled();
  });
});
