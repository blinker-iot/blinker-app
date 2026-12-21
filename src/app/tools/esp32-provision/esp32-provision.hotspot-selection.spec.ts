import '@angular/compiler';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BehaviorSubject, Subject } from 'rxjs';
import { Esp32ProvisionPage } from './esp32-provision.page';

const bridge = vi.hoisted(() => ({
  discoverNearbySoftAp: vi.fn<() => Promise<unknown>>(),
  stopBleScan: vi.fn(async () => undefined), clearState: vi.fn(async () => undefined),
  requestPermissions: vi.fn(), createDevice: vi.fn(), connect: vi.fn(), provision: vi.fn(),
}));
vi.mock('capacitor-wifiprov', () => ({ WiFiProv: bridge }));

const first = 'BLINKER_111111111111';
const next = 'BLINKER_222222222222';
const results = (ssid: string) => ({ hotspots: [{ ssid, rssi: -50 }] });

function fixture(active = new BehaviorSubject(true)) {
  const page = new Esp32ProvisionPage({ run: (cb: () => void) => cb() } as any,
    { detectChanges: vi.fn() } as any, {} as any, {} as any, {} as any,
    { authDataChanged: new Subject<void>() } as any, {} as any,
    { snapshot: { queryParamMap: { get: () => null } } } as any, {} as any, {} as any,
    { active } as any);
  Object.defineProperty(page, 'nativeSupported', { value: true });
  vi.spyOn(page as any, 'preparePage').mockResolvedValue(undefined);
  vi.spyOn(page as any, 'restoreNetwork').mockImplementation(() => undefined);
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
    vi.restoreAllMocks(); vi.clearAllTimers(); vi.useRealTimers();
    expect(bridge.requestPermissions).not.toHaveBeenCalled();
    expect(bridge.createDevice).not.toHaveBeenCalled();
    expect(bridge.connect).not.toHaveBeenCalled();
    expect(bridge.provision).not.toHaveBeenCalled();
  });

  it.each(['SOFTAP_DISCOVERY_PERMISSION_REQUIRED', 'SOFTAP_DISCOVERY_LOCATION_DISABLED', 'SOFTAP_DISCOVERY_TIMEOUT'])(
    'observes one native hotspot discovery without a second permission request (%s)', async code => {
      const page = fixture();
      Object.defineProperty(page, 'provisioningDiagnosticsEnabled', { value: true });
      bridge.discoverNearbySoftAp.mockRejectedValueOnce(Object.assign(Error('private system detail'), { code }));
      await page.discoverNearbySoftAp();
      expect(page.localDiagnostics.at(-1)).toMatchObject({ phase: 'softap-discovery', outcome: 'failure', code });
      expect(page.localTimingSummary).toContain('扫描附近热点');
      expect(page.localTimingsJson).not.toContain('private system detail');
      expect(bridge.discoverNearbySoftAp).toHaveBeenCalledOnce();
    });

  it('records the complete hotspot scan as one interval, without names, RSSI or a separate location interval', async () => {
    const page = fixture();
    Object.defineProperty(page, 'provisioningDiagnosticsEnabled', { value: true });
    bridge.discoverNearbySoftAp.mockResolvedValueOnce(results(next));
    await page.discoverNearbySoftAp();
    expect(page.nearbySoftAp).toEqual(results(next).hotspots);
    expect(page.localDiagnostics).toEqual([
      { phase: 'softap-discovery', outcome: 'enter', elapsedMs: 0, run: 1 },
      { phase: 'softap-discovery', outcome: 'success', elapsedMs: 0, run: 1 },
    ]);
    expect(page.localTimingsJson).not.toMatch(/BLINKER_|rssi/);
    expect(bridge.discoverNearbySoftAp).toHaveBeenCalledOnce();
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

  it.each(['edited leading', 'edited trailing', 'chosen'])(
    'retires the previous device credentials when only an edge space differs (%s)', async route => {
      const page = fixture();
      page.softApPassword = 'fixture-ap'; page.provisioningPoP = 'fixture-pop'; page.provisioningPoPVisible = true;
      page.ssid = 'fixture-router'; page.password = 'fixture-target';
      if (route === 'chosen') {
        page.deviceName = first + ' ';
        bridge.discoverNearbySoftAp.mockResolvedValueOnce(results(first));
        await page.discoverNearbySoftAp();
        page.chooseNearbySoftAp(first);
      } else {
        page.beginSoftApNameEdit();
        page.editSoftApName(route === 'edited leading' ? ' ' + first : first + ' ');
      }
      expect(page.softApPassword).toBe('');
      expect(page.provisioningPoP).toBe('');
      expect(page.provisioningPoPVisible).toBe(false);
      expect(page.ssid).toBe('fixture-router');
      expect(page.password).toBe('fixture-target');
      expect(page.nearbySoftApMessage).toContain('已清除');
    });

  it('clears credentials for an explicitly named BLINKER_ hotspot when selecting another device', async () => {
    const page = fixture();
    page.beginSoftApNameEdit();
    page.editSoftApName('BLINKER_');
    page.provisioningPoP = 'fixture-pop';
    page.softApPassword = 'fixture-ap';
    bridge.discoverNearbySoftAp.mockResolvedValueOnce(results(next));
    await page.discoverNearbySoftAp();
    page.chooseNearbySoftAp(next);
    expect(page.deviceName).toBe(next);
    expect(page.softApPassword).toBe('');
    expect(page.provisioningPoP).toBe('');
  });

  it('protects a manually edited name after selection and keeps the code supplied before the first name', async () => {
    const page = fixture();
    page.deviceName = '';
    page.provisioningPoP = 'fixture-pop';
    page.softApPassword = 'fixture-ap';
    page.beginSoftApNameEdit();
    page.editSoftApName('BLINKER_');
    page.editSoftApName('BLINKER_1');
    page.editSoftApName(first);
    expect(page.provisioningPoP).toBe('fixture-pop');
    expect(page.softApPassword).toBe('fixture-ap');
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

  it.each(['leave', 'background', 'transport', 'restart'])('does not carry an unbound AP password across %s', async action => {
    const active = new BehaviorSubject(true);
    const page = fixture(active);
    await page.ngOnInit();
    page.deviceName = '';
    page.beginSoftApNameEdit();
    page.softApPassword = 'fixture-ap';
    page.password = 'fixture-router';
    if (action === 'transport') {
      page.setTransport('ble');
      page.setTransport('softap');
    } else if (action === 'restart') {
      await page.startOver();
    } else {
      let late!: (value: unknown) => void;
      bridge.discoverNearbySoftAp.mockReturnValueOnce(new Promise(resolve => { late = resolve; }));
      const old = page.discoverNearbySoftAp();
      if (action === 'leave') {
        page.ionViewWillLeave();
        await page.ionViewWillEnter();
      } else {
        active.next(false);
        active.next(true);
        await page.startOver();
      }
      late(results(first));
      await old;
      expect(page.nearbySoftAp).toEqual([]);
    }
    expect(page.operationBusy).toBe(false);
    expect(page.softApPassword).toBe('');
    bridge.discoverNearbySoftAp.mockResolvedValueOnce(results(next));
    await page.discoverNearbySoftAp();
    page.chooseNearbySoftAp(next);
    expect(page.deviceName).toBe(next);
    expect(page.softApPassword).toBe('');
    expect(page.password).toBe('fixture-router');
  });

  it('keeps a named draft on a settings round trip but clears it on explicit device replacement', async () => {
    const active = new BehaviorSubject(true);
    const page = fixture(active);
    await page.ngOnInit();
    page.softApPassword = 'fixture-ap';
    active.next(false);
    active.next(true);
    await page.startOver();
    expect(page.deviceName).toBe(first);
    expect(page.softApPassword).toBe('fixture-ap');
    page.selectedDevice = { name: first, transport: 'softap', connected: true, security: 1, capabilities: [] };
    await page.startOver();
    expect(page.softApPassword).toBe('');
    expect(page.sessionReady).toBe(false);
  });
});
