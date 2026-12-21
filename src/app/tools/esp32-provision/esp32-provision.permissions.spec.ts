import '@angular/compiler';
import { BehaviorSubject } from 'rxjs';
import { WiFiProv } from 'capacitor-wifiprov';
import { WiFiProvCloudBoundary, wiFiProvCloudBoundary } from '../../core/device-v2/provisioning/wifiprov-cloud-boundary';
import { Esp32ProvisionPage } from './esp32-provision.page';

vi.mock('capacitor-wifiprov', () => ({ WiFiProv: {
  requestPermissions: vi.fn(), createDevice: vi.fn(), startBleScan: vi.fn(),
} }));
const granted = { bluetooth: 'granted', location: 'granted', nearbyWifi: 'granted' } as const;
const pages: Esp32ProvisionPage[] = [];
function setup(withHotspotName = true) {
  const page = new Esp32ProvisionPage({ run: (cb: () => void) => cb() } as any,
    { detectChanges: vi.fn() } as any, {} as any, {} as any, {} as any,
    { auth: { uuid: 'permission-fixture' }, sessionEpoch: 1 } as any, {} as any,
    { snapshot: { queryParamMap: { get: () => null } } } as any, {} as any, {} as any,
    { active: new BehaviorSubject(true) } as any);
  Object.defineProperty(page, 'nativeSupported', { value: true }); pages.push(page);
  if (withHotspotName) page.deviceName = 'BLINKER_FIXTURE';
  const acquire = vi.spyOn(page as any, 'acquireDiscovery').mockResolvedValue(undefined);
  const connect = vi.spyOn(page as any, 'connectSession').mockResolvedValue(undefined);
  vi.spyOn(page as any, 'releasePlugin').mockResolvedValue(undefined);
  return { page, acquire, connect };
}
beforeEach(() => {
  vi.resetAllMocks(); vi.useFakeTimers();
  vi.mocked(WiFiProv.requestPermissions).mockResolvedValue({ ...granted });
  vi.mocked(WiFiProv.startBleScan).mockResolvedValue({ started: true });
  vi.mocked(WiFiProv.createDevice).mockResolvedValue({ transport: 'softap' } as any);
});
afterEach(() => {
  for (const page of pages.splice(0)) page.ngOnDestroy();
  vi.clearAllTimers(); vi.useRealTimers(); vi.restoreAllMocks();
});

describe('local timing of the single native permission request', () => {
  function timed(enabled = true) {
    const f = setup();
    Object.defineProperty(f.page, 'provisioningDiagnosticsEnabled', { value: enabled });
    return f;
  }

  it('times SoftAP permissions separately from selection and keeps the permission result private', async () => {
    const { page } = timed(); page.transport = 'ble';
    const boundary = new WiFiProvCloudBoundary();
    vi.spyOn(wiFiProvCloudBoundary, 'enter').mockImplementationOnce(() => boundary.enter());
    let grant!: (value: typeof granted) => void;
    vi.mocked(WiFiProv.requestPermissions).mockReturnValueOnce(new Promise(resolve => { grant = resolve; }));
    const start = page.connectSoftAp();
    await vi.advanceTimersByTimeAsync(234);
    expect(page.localTimingSummary).toContain('热点配网权限');
    expect(WiFiProv.createDevice).not.toHaveBeenCalled();
    grant({ ...granted, privateData: 'private response' } as any);
    await start;
    expect(page.localDiagnostics.slice(0, 2)).toEqual([
      { phase: 'softap-permissions', outcome: 'enter', elapsedMs: 0, run: 1 },
      { phase: 'softap-permissions', outcome: 'success', elapsedMs: 234, run: 1 },
    ]);
    expect(page.localDiagnostics[2]).toMatchObject({ phase: 'select', outcome: 'enter', run: 2 });
    expect(page.localTimingsJson).not.toMatch(/private response|BLINKER_FIXTURE|granted/);
    expect(WiFiProv.requestPermissions).toHaveBeenCalledExactlyOnceWith({ transport: 'softap' });
  });

  it('marks the missing location grant within the aggregate request, never as a timed location lookup', async () => {
    const { page, acquire } = timed(); page.transport = 'softap';
    vi.mocked(WiFiProv.requestPermissions).mockResolvedValueOnce({ ...granted, location: 'denied' });
    await page.startBleScan();
    expect(page.localDiagnostics).toEqual([
      { phase: 'ble-permissions', outcome: 'enter', elapsedMs: 0, run: 1 },
      { phase: 'ble-permissions', outcome: 'failure', elapsedMs: 0, run: 1, code: 'WIFIPROV_LOCATION_PERMISSION_REQUIRED' },
    ]);
    expect(page.localTimingSummary).toContain('蓝牙配网权限');
    expect(acquire).not.toHaveBeenCalled();
  });

  it('rejects a partially populated native reply without guessing which permission was refused', async () => {
    const { page } = timed();
    vi.mocked(WiFiProv.requestPermissions).mockResolvedValueOnce({ bluetooth: 'granted' } as any);
    await page.startBleScan();
    expect(page.localDiagnostics.at(-1)).toMatchObject({
      phase: 'ble-permissions', outcome: 'failure', code: 'WIFIPROV_PERMISSION_REQUIRED',
    });
    expect(WiFiProv.startBleScan).not.toHaveBeenCalled();
  });

  it.each([['WIFIPROV_SERVICE_REQUIRED', 'WIFIPROV_SERVICE_REQUIRED'], ['hidden-native-value', 'OTHER']])(
    'records only allowed codes for rejected SoftAP permission calls (%s)', async (code, expected) => {
      const { page } = timed();
      vi.mocked(WiFiProv.requestPermissions).mockRejectedValueOnce(Object.assign(Error('private SDK message'), { code }));
      await page.connectSoftAp();
      expect(page.localDiagnostics.at(-1)).toMatchObject({ phase: 'softap-permissions', outcome: 'failure', code: expected });
      expect(page.localTimingsJson).not.toMatch(/hidden-native-value|private SDK message|BLINKER_FIXTURE/);
      expect(WiFiProv.createDevice).not.toHaveBeenCalled();
    });

  it('times out once at the UI boundary and ignores a late grant without creating a second request', async () => {
    const { page } = timed();
    let grant!: (value: typeof granted) => void;
    vi.mocked(WiFiProv.requestPermissions).mockReturnValueOnce(new Promise(resolve => { grant = resolve; }));
    const start = page.connectSoftAp();
    await vi.advanceTimersByTimeAsync(15_000); await start;
    expect(page.localDiagnostics.at(-1)).toEqual({
      phase: 'softap-permissions', outcome: 'failure', elapsedMs: 15_000, run: 1, code: 'WIFIPROV_PERMISSION_TIMEOUT',
    });
    const before = page.localTimingsJson;
    grant(granted); await vi.advanceTimersByTimeAsync(0);
    expect(page.localTimingsJson).toBe(before);
    expect(WiFiProv.requestPermissions).toHaveBeenCalledOnce();
    expect(WiFiProv.createDevice).not.toHaveBeenCalled();
  });

  it('retires an unfinished wait on leave and never paints a late native result into the next page', async () => {
    const { page } = timed();
    let grant!: (value: typeof granted) => void;
    vi.mocked(WiFiProv.requestPermissions).mockReturnValueOnce(new Promise(resolve => { grant = resolve; }));
    const start = page.startBleScan();
    expect(page.localDiagnostics.at(-1)).toMatchObject({ phase: 'ble-permissions', outcome: 'enter' });
    page.ionViewWillLeave(); await start;
    const paused = page.localTimingsJson;
    expect(page.localTimingSummary).not.toContain('进行中');
    grant(granted); await vi.advanceTimersByTimeAsync(0);
    expect(page.localTimingsJson).toBe(paused);
    expect(WiFiProv.startBleScan).not.toHaveBeenCalled();
  });

  it('leaves the production path free of local timing data', async () => {
    const { page } = timed(false);
    await page.startBleScan();
    expect(WiFiProv.startBleScan).toHaveBeenCalledOnce();
    expect(page.localDiagnostics).toEqual([]);
    expect(page.localTimingSummary).toBe('');
  });
});

describe('WiFiProv operation-specific permission prerequisite', () => {
  it('asks for BLE permissions using the operation, not the current UI selector', async () => {
    const f = setup(); f.page.transport = 'softap'; await f.page.startBleScan();
    expect(WiFiProv.requestPermissions).toHaveBeenCalledExactlyOnceWith({ transport: 'ble' });
    expect(f.acquire).toHaveBeenCalledOnce(); expect(WiFiProv.startBleScan).toHaveBeenCalledOnce();
  });

  it('never submits a default hotspot name but allows the exact name BLINKER_ when entered explicitly', async () => {
    const f = setup(false);
    // This permission fixture does not create a native owner or run SDK teardown.
    const boundary = new WiFiProvCloudBoundary();
    vi.spyOn(wiFiProvCloudBoundary, 'enter').mockImplementationOnce(() => boundary.enter());
    f.page.setTransport('softap');
    await f.page.connectSoftAp();
    expect(WiFiProv.requestPermissions).not.toHaveBeenCalled();
    expect(WiFiProv.createDevice).not.toHaveBeenCalled();
    expect(f.page.softApNameError).toContain('请输入');
    expect(f.page.canOperate).toBe(true);
    f.page.beginSoftApNameEdit();
    f.page.editSoftApName('BLINKER_');
    expect(f.page.softApNameError).toBe('');
    await f.page.connectSoftAp();
    expect(WiFiProv.createDevice).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ name: 'BLINKER_' }));
  });

  it('asks for SoftAP permissions before creating its SDK device, independently of the UI selector', async () => {
    const f = setup(); f.page.transport = 'ble'; await f.page.connectSoftAp();
    expect(WiFiProv.requestPermissions).toHaveBeenCalledExactlyOnceWith({ transport: 'softap' });
    expect(WiFiProv.createDevice).toHaveBeenCalledOnce(); expect(f.connect).toHaveBeenCalledOnce();
    expect(f.acquire).not.toHaveBeenCalled();
  });

  it.each(['denied', 'prompt', 'prompt-with-rationale'])('does not enter SoftAP when a required permission remains %s', async state => {
    const f = setup(); vi.mocked(WiFiProv.requestPermissions).mockResolvedValue({ ...granted, location: state } as any);
    await f.page.connectSoftAp();
    expect(f.page.phase).toBe('error'); expect(WiFiProv.createDevice).not.toHaveBeenCalled();
    expect(f.connect).not.toHaveBeenCalled(); expect(WiFiProv.requestPermissions).toHaveBeenCalledOnce();
  });

  it.each([{}, { bluetooth: 'granted' }])('rejects incomplete native permission results %j', async result => {
    const f = setup(); vi.mocked(WiFiProv.requestPermissions).mockResolvedValue(result as any);
    await f.page.startBleScan();
    expect(f.page.phase).toBe('error'); expect(f.acquire).not.toHaveBeenCalled();
    expect(WiFiProv.startBleScan).not.toHaveBeenCalled();
  });

  it('does not enter SoftAP after a permission response arrives following leave', async () => {
    let resolve!: (value: typeof granted) => void;
    vi.mocked(WiFiProv.requestPermissions).mockReturnValueOnce(new Promise(done => { resolve = done; }));
    const f = setup(); const work = f.page.connectSoftAp();
    f.page.ionViewWillLeave(); resolve(granted); await work;
    expect(WiFiProv.createDevice).not.toHaveBeenCalled(); expect(f.connect).not.toHaveBeenCalled();
    expect(WiFiProv.requestPermissions).toHaveBeenCalledOnce();
  });
});
