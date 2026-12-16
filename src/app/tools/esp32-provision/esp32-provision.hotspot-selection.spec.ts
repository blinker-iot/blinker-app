import '@angular/compiler';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BehaviorSubject } from 'rxjs';
import { Esp32ProvisionPage } from './esp32-provision.page';

const bridge = vi.hoisted(() => ({
  discoverNearbySoftAp: vi.fn<() => Promise<unknown>>(),
  requestPermissions: vi.fn(), createDevice: vi.fn(), connect: vi.fn(), provision: vi.fn(),
}));
vi.mock('capacitor-wifiprov', () => ({ WiFiProv: bridge }));

const first = 'BLINKER_111111111111';
const next = 'BLINKER_222222222222';
const results = (ssid: string) => ({ hotspots: [{ ssid, rssi: -50 }] });

function fixture() {
  const page = new Esp32ProvisionPage({ run: (cb: () => void) => cb() } as any,
    { detectChanges: vi.fn() } as any, {} as any, {} as any, {} as any, {} as any, {} as any,
    { snapshot: { queryParamMap: { get: () => null } } } as any, {} as any, {} as any,
    { active: new BehaviorSubject(true) } as any);
  Object.defineProperty(page, 'nativeSupported', { value: true });
  page.capabilities = Object.assign({
    platform: 'android' as const, bleProvisioning: true, softApProvisioning: true, customEndpoints: true,
    qrPayloadImport: true, nativeQrScanner: false, notes: [],
  }, { softApNearbyDiscovery: true });
  page.transport = 'softap';
  page.deviceName = first;
  return page;
}

describe('SoftAP discovery before connection', () => {
  beforeEach(() => { vi.resetAllMocks(); vi.useFakeTimers(); });
  afterEach(() => {
    vi.clearAllTimers(); vi.useRealTimers();
    expect(bridge.requestPermissions).not.toHaveBeenCalled();
    expect(bridge.createDevice).not.toHaveBeenCalled();
    expect(bridge.connect).not.toHaveBeenCalled();
    expect(bridge.provision).not.toHaveBeenCalled();
  });

  it('unlocks manual input if the bridge never settles and ignores its late reply after a new scan', async () => {
    let late!: (value: unknown) => void;
    bridge.discoverNearbySoftAp.mockReturnValueOnce(new Promise(resolve => { late = resolve; }));
    const page = fixture();
    const pending = page.discoverNearbySoftAp();
    await vi.advanceTimersByTimeAsync(12000);
    expect(page.operationBusy).toBe(true);
    await vi.advanceTimersByTimeAsync(3000);
    expect(page.operationBusy).toBe(false);
    await pending;
    expect(page.canOperate).toBe(true);
    expect(page.nearbySoftApMessage).toContain('手动填写');
    expect(page.deviceName).toBe(first);
    expect(bridge.discoverNearbySoftAp).toHaveBeenCalledOnce();

    bridge.discoverNearbySoftAp.mockResolvedValueOnce(results(next));
    await page.discoverNearbySoftAp();
    late(results(first));
    await vi.advanceTimersByTimeAsync(0);
    expect(page.nearbySoftAp).toEqual(results(next).hotspots);
    expect(page.deviceName).toBe(first);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('discards previous device secrets only on a changed selection, leaving the target network untouched', async () => {
    const page = fixture();
    page.softApPassword = 'fixture-ap';
    page.provisioningPoP = 'fixture-pop';
    page.provisioningPoPVisible = true;
    page.ssid = 'fixture-router';
    page.password = 'fixture-target';
    bridge.discoverNearbySoftAp.mockResolvedValueOnce({ hotspots: [...results(first).hotspots, ...results(next).hotspots] });
    await page.discoverNearbySoftAp();
    expect(bridge.discoverNearbySoftAp).toHaveBeenCalledExactlyOnceWith();
    page.chooseNearbySoftAp(first);
    expect(page.softApPassword).toBe('fixture-ap');
    expect(page.provisioningPoP).toBe('fixture-pop');
    page.chooseNearbySoftAp(next);
    expect(page.deviceName).toBe(next);
    expect(page.softApPassword).toBe('');
    expect(page.provisioningPoP).toBe('');
    expect(page.provisioningPoPVisible).toBe(false);
    expect(page.nearbySoftApMessage).toContain('已清除');
    expect(page.nearbySoftApMessage).not.toContain('fixture');
    expect(page.ssid).toBe('fixture-router');
    expect(page.password).toBe('fixture-target');
  });

  it('protects a manually edited name after selection and keeps the code supplied before the first name', async () => {
    const page = fixture();
    page.deviceName = 'BLINKER_';
    page.provisioningPoP = 'fixture-pop';
    page.beginSoftApNameEdit();
    page.editSoftApName('BLINKER_1');
    page.editSoftApName(first);
    expect(page.provisioningPoP).toBe('fixture-pop');
    bridge.discoverNearbySoftAp.mockResolvedValueOnce(results(first));
    await page.discoverNearbySoftAp();
    page.chooseNearbySoftAp(first);
    page.softApPassword = 'fixture-ap';
    page.beginSoftApNameEdit();
    page.editSoftApName(next);
    expect(page.deviceName).toBe(next);
    expect(page.softApPassword).toBe('');
    expect(page.provisioningPoP).toBe('');
    expect(page.nearbySoftApMessage).toContain('已清除');
  });
});
