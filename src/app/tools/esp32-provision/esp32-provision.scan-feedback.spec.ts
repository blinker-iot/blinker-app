import '@angular/compiler';
import { BehaviorSubject } from 'rxjs';
import { BleScanCooldown, BleScanFeedback } from './ble-scan-feedback';
import { Esp32ProvisionPage } from './esp32-provision.page';

const { events, plugin } = vi.hoisted(() => ({ events: new Map<string, (event: any) => void>(),
  plugin: { addListener: vi.fn(), requestPermissions: vi.fn(), startBleScan: vi.fn(), stopBleScan: vi.fn(), clearState: vi.fn() },
}));
vi.mock('capacitor-wifiprov', () => ({ WiFiProv: plugin }));
const pages: Esp32ProvisionPage[] = [];
const turn = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };
beforeEach(() => {
  vi.resetAllMocks(); vi.useFakeTimers(); events.clear();
  plugin.addListener.mockImplementation(async (name, handler) => {
    events.set(name, handler); return { remove: vi.fn(async () => events.delete(name)) };
  });
  plugin.requestPermissions.mockResolvedValue({ bluetooth: 'granted', location: 'granted', nearbyWifi: 'granted' });
  plugin.startBleScan.mockResolvedValue({ started: true }); plugin.stopBleScan.mockResolvedValue(undefined);
  plugin.clearState.mockResolvedValue(undefined);
});
afterEach(async () => {
  for (const page of pages.splice(0)) page.ngOnDestroy();
  await turn(); vi.clearAllTimers(); vi.useRealTimers(); vi.restoreAllMocks();
});
async function fixture(cooldown = new BleScanCooldown()) {
  const page = new Esp32ProvisionPage({ run: (cb: () => void) => cb() } as any,
    { detectChanges: vi.fn() } as any, {} as any, {} as any, {} as any, {} as any, {} as any,
    { snapshot: { queryParamMap: { get: () => null } } } as any, {} as any, {} as any,
    { active: new BehaviorSubject(true) } as any);
  Object.defineProperty(page, 'nativeSupported', { value: true });
  Object.defineProperty(page, 'scanFeedback', { value: new BleScanFeedback(cooldown) });
  vi.spyOn(page as any, 'acquireDiscovery').mockResolvedValue(undefined);
  pages.push(page); await (page as any).bindPluginEvents(); return page;
}

describe('WiFiProv scan cooldown and compact phase evidence', () => {
  it.each(['started', 'cancelled', 'failed'] as const)(
    'keeps a pending start in its own phase until it is %s, then times only the real stop', async outcome => {
      const page = await fixture();
      let settle!: () => void, close!: () => void;
      plugin.startBleScan.mockReturnValueOnce(new Promise((resolve, reject) => {
        settle = () => outcome === 'started' ? resolve({ started: true })
          : reject(Error(outcome === 'cancelled' ? 'BLE_SCAN_CANCELLED' : 'BLE_SCAN_THROTTLED'));
      }));
      plugin.stopBleScan.mockReturnValueOnce(new Promise<void>(resolve => { close = resolve; }));
      const starting = page.startBleScan(); await turn();
      await vi.advanceTimersByTimeAsync(7);
      const stopping = page.stopBleScan();
      await vi.advanceTimersByTimeAsync(40);
      const pending = page.scanFeedback.events.at(-1);
      expect(plugin.stopBleScan).not.toHaveBeenCalled();
      settle(); await starting; await turn();
      expect(plugin.stopBleScan).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(23);
      close(); await stopping;
      expect(pending).toMatchObject({ phase: 'native-start', outcome: 'enter' });
      const rows = page.scanFeedback.events.filter(row => row.phase === 'native-start' && row.outcome !== 'enter');
      expect(rows).toEqual([{ run: 1, phase: 'native-start', elapsedMs: 47,
        ...(outcome === 'failed' ? { outcome: 'failure', code: 'BLE_SCAN_THROTTLED' }
          : { outcome: outcome === 'started' ? 'ok' : 'cancelled' }) }]);
      if (outcome === 'failed') {
        expect(page.scanRetrySeconds).toBe(30);
        expect(page.scanFeedback.events.at(-1)).toEqual(rows[0]);
      } else {
        expect(page.scanFeedback.events.at(-1)).toEqual({ run: 1, phase: 'native-stop', outcome: 'stopped', elapsedMs: 23 });
        expect(page.scanTimingSummary).toContain('47 ms');
        expect(page.scanTimingSummary).toContain('23 ms');
        if (outcome === 'cancelled') expect(page.scanTimingSummary).toContain('已取消');
      }
      expect(plugin.startBleScan).toHaveBeenCalledOnce();
    });
  it('distinguishes the discovery deadline from a manual stop and still waits for the stop receipt', async () => {
    const page = await fixture();
    await page.startBleScan();
    await vi.advanceTimersByTimeAsync(500);
    await page.stopBleScan();
    expect(page.emptyScanMessage).toBe('扫描已停止');
    let close!: () => void;
    plugin.stopBleScan.mockReturnValueOnce(new Promise<void>(resolve => { close = resolve; }));
    await page.startBleScan();
    await vi.advanceTimersByTimeAsync(12_000);
    expect(page.emptyScanMessage).toBe('');
    expect(page.scanFeedback.events.at(-1)).toMatchObject({ phase: 'native-stop', outcome: 'enter' });
    expect(page.operationBusy).toBe(true);
    await vi.advanceTimersByTimeAsync(19);
    close(); await turn();
    expect(page.emptyScanMessage).toContain('未发现设备');
    expect(page.scanFeedback.events.filter(e => e.phase === 'discovery' && e.outcome !== 'enter')).toEqual([
      { run: 1, phase: 'discovery', outcome: 'ok', elapsedMs: 500 },
      { run: 2, phase: 'discovery', outcome: 'deadline', elapsedMs: 12_000 },
    ]);
    expect(page.scanFeedback.events.at(-1)).toEqual({ run: 2, phase: 'native-stop', outcome: 'stopped', elapsedMs: 19 });
    expect(page.scanTimingSummary).toContain('达到扫描时限');
    expect(page.scanTimingSummary).toContain('12000 ms');
    expect(page.scanTimingSummary).toContain('19 ms');
    expect(plugin.startBleScan).toHaveBeenCalledTimes(2);
    expect(plugin.stopBleScan).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });
  it('keeps one cancellation when a native failure event and a rejected start report the same cancellation', async () => {
    const page = await fixture();
    plugin.startBleScan.mockImplementationOnce(async () => {
      events.get('bleScanState')!({ state: 'failed', message: 'BLE_SCAN_CANCELLED' });
      throw Error('BLE_SCAN_CANCELLED');
    });
    await page.startBleScan();
    expect(page.scanFeedback.events.filter(e => e.outcome === 'cancelled')).toEqual([
      { run: 1, phase: 'native-start', outcome: 'cancelled', elapsedMs: 0 },
    ]);
    expect(page.phase).toBe('idle');
    expect(page.scanTimingSummary).toContain('已取消');
    expect(plugin.stopBleScan).not.toHaveBeenCalled();
  });
  it('retires a pending start exactly once on leave and keeps stale results out of the next run', async () => {
    const page = await fixture();
    const oldResult = events.get('bleScanResult')!;
    let resolve!: () => void;
    plugin.startBleScan.mockReturnValueOnce(new Promise(done => { resolve = () => done({ started: true }); }));
    const starting = page.startBleScan(); await turn();
    await vi.advanceTimersByTimeAsync(34);
    page.ionViewWillLeave();
    vi.spyOn(page as any, 'preparePage').mockImplementation(() => (page as any).bindPluginEvents());
    const returning = page.ionViewWillEnter(); await turn();
    resolve(); await Promise.all([starting, returning]);
    expect(page.scanFeedback.events.at(-1)).toEqual({ run: 1, phase: 'native-start', outcome: 'cancelled', elapsedMs: 34 });
    expect(plugin.startBleScan).toHaveBeenCalledOnce();
    await page.startBleScan(); await vi.advanceTimersByTimeAsync(51);
    oldResult({ id: 'private-id', name: 'private-name' });
    events.get('bleScanState')!({ state: 'completed' });
    expect(page.scanFeedback.events.at(-1)).toEqual({ run: 2, phase: 'discovery', outcome: 'completed', elapsedMs: 51 });
    expect(page.scanFeedback.events.some(e => e.outcome === 'first-result')).toBe(false);
    expect(page.scanTimingsJson).not.toContain('private');
    expect(vi.getTimerCount()).toBe(0);
  });
  it('keeps one failure, shows a wait, blocks repeated starts and never automatically retries', async () => {
    const page = await fixture(); await page.startBleScan();
    events.get('error')!({ operation: 'startBleScan', message: 'BLE_SCAN_THROTTLED' });
    expect(page.phase).toBe('error'); expect(page.scanRetrySeconds).toBe(30);
    events.get('bleScanState')!({ state: 'failed', message: 'BLE_SCAN_THROTTLED' });
    await vi.advanceTimersByTimeAsync(1200);
    expect(page.scanRetrySeconds).toBe(29); await page.startBleScan();
    expect(plugin.startBleScan).toHaveBeenCalledOnce();
    expect(page.scanFeedback.events.filter(e => e.outcome === 'failure')).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(page.scanRetrySeconds).toBe(0); expect(plugin.startBleScan).toHaveBeenCalledOnce();
    await page.startBleScan(); expect(plugin.startBleScan).toHaveBeenCalledTimes(2);
    expect(page.phase).toBe('scanning'); await page.stopBleScan(); expect(vi.getTimerCount()).toBe(0);
  });
  it('retains the shared wait across a new page and cancels display timers on leave', async () => {
    const cooldown = new BleScanCooldown(), page = await fixture(cooldown); await page.startBleScan();
    events.get('bleScanState')!({ state: 'failed', message: 'BLE_SCAN_THROTTLED' });
    page.ionViewWillLeave(); await turn(); expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(2000);
    const next = await fixture(cooldown); await next.startBleScan();
    expect(next.scanRetrySeconds).toBe(28); expect(plugin.startBleScan).toHaveBeenCalledOnce();
  });
  it('distinguishes busy ownership from rate limiting, with no invented wait', async () => {
    const page = await fixture(); (page as any).acquireDiscovery.mockRejectedValue(Error('BLE_SCAN_BUSY'));
    await page.startBleScan(); expect(page.scanRetrySeconds).toBe(0);
    expect(page.scanFailureHint).toContain('占用'); expect(page.scanTimingSummary).toContain('扫描器交接');
    expect(JSON.parse(page.scanTimingsJson).events.at(-1)).toMatchObject({ phase: 'ownership', code: 'BLE_SCAN_BUSY' });
    expect(plugin.startBleScan).not.toHaveBeenCalled();
  });
  it.each([
    [{ bluetooth: 'denied' }, 'WIFIPROV_PERMISSION_REQUIRED'],
    [{ bluetooth: 'granted', nearbyWifi: 'granted', location: 'denied' }, 'WIFIPROV_LOCATION_PERMISSION_REQUIRED'],
  ] as const)('classifies missing scan permissions before taking the scanner (%s)', async (result, code) => {
    const page = await fixture();
    plugin.requestPermissions.mockResolvedValue(result);
    await page.startBleScan();
    expect(JSON.parse(page.scanTimingsJson).events.at(-1)).toMatchObject({ phase: 'permissions', outcome: 'failure', code });
    expect((page as any).acquireDiscovery).not.toHaveBeenCalled();
    expect(plugin.startBleScan).not.toHaveBeenCalled();
  });
  it('records the permission deadline once, separately from a pending prompt on manual retry', async () => {
    const page = await fixture();
    let grant!: () => void;
    plugin.requestPermissions.mockReturnValueOnce(new Promise(resolve => {
      grant = () => resolve({ bluetooth: 'granted', location: 'granted', nearbyWifi: 'granted' });
    }));
    const scan = page.startBleScan();
    await vi.advanceTimersByTimeAsync(15_000);
    await scan;
    expect(page.scanFeedback.events.at(-1)).toMatchObject({
      phase: 'permissions', elapsedMs: 15_000, outcome: 'failure', code: 'WIFIPROV_PERMISSION_TIMEOUT',
    });
    expect(page.scanTimingSummary).toContain('超时');
    await page.startBleScan();
    expect(page.scanFeedback.events.at(-1)).toMatchObject({
      phase: 'permissions', outcome: 'failure', code: 'WIFIPROV_OPERATION_BUSY',
    });
    expect(page.scanTimingSummary).toContain('等待确认');
    expect(plugin.requestPermissions).toHaveBeenCalledOnce();
    const snapshot = page.scanTimingsJson;
    grant(); await turn();
    expect(page.scanTimingsJson).toBe(snapshot);
    expect(plugin.startBleScan).not.toHaveBeenCalled();
    expect((page as any).acquireDiscovery).not.toHaveBeenCalled();
    await page.startBleScan();
    expect(plugin.startBleScan).toHaveBeenCalledOnce();
    await page.stopBleScan();
  });
  it('captures first result and stop while omitting device data, SSID and raw errors', async () => {
    const page = await fixture(); await page.startBleScan();
    events.get('bleScanResult')!({ id: 'private-id', name: 'private-name', transport: 'ble' });
    events.get('bleScanResult')!({ id: 'private-id', name: 'private-name', transport: 'ble' });
    await page.stopBleScan();
    expect(page.scanFeedback.events.filter(e => e.outcome === 'first-result')).toHaveLength(1);
    expect(page.scanFeedback.events.at(-1)).toMatchObject({ phase: 'native-stop', outcome: 'stopped' });
    expect(page.scanTimingsJson).not.toContain('private');
  });
  it('ignores a late scan failure after a terminal scan and does not replace an established session', async () => {
    const page = await fixture(); await page.startBleScan();
    events.get('bleScanState')!({ state: 'completed' }); page.phase = 'ready';
    events.get('error')!({ operation: 'startBleScan', message: 'BLE_SCAN_THROTTLED' });
    expect(page.phase).toBe('ready'); expect(page.scanRetrySeconds).toBe(0);
  });
  it('keeps an uncertain native close fenced instead of treating it as a cooldown', async () => {
    const page = await fixture(); await page.startBleScan();
    events.get('error')!({ operation: 'startBleScan', message: 'BLE_SCAN_CLOSE_FAILED' });
    expect(page.canOperate).toBe(false); expect(page.scanRetrySeconds).toBe(0);
    expect(page.scanFailureHint).toContain('关闭未确认'); await page.startBleScan();
    expect(plugin.startBleScan).toHaveBeenCalledOnce();
  });
});
