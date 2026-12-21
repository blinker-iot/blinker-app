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
