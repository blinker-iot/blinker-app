import '@angular/compiler';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BehaviorSubject } from 'rxjs';
import { Esp32ProvisionPage } from './esp32-provision.page';

const { events, plugin } = vi.hoisted(() => ({
  events: new Map<string, (event: any) => void>(),
  plugin: { addListener: vi.fn(), requestPermissions: vi.fn(), startBleScan: vi.fn(), stopBleScan: vi.fn() },
}));
vi.mock('capacitor-wifiprov', () => ({ WiFiProv: plugin }));

beforeEach(() => {
  vi.resetAllMocks(); vi.useFakeTimers(); events.clear();
  plugin.addListener.mockImplementation(async (name, handler) => {
    events.set(name, handler); return { remove: vi.fn(async () => events.delete(name)) };
  });
  plugin.requestPermissions.mockResolvedValue({ bluetooth: 'granted', location: 'granted', nearbyWifi: 'granted' });
  plugin.startBleScan.mockResolvedValue({ started: true });
  plugin.stopBleScan.mockResolvedValue(undefined);
});
afterEach(() => { vi.restoreAllMocks(); vi.clearAllTimers(); vi.useRealTimers(); });

async function fixture() {
  const page = new Esp32ProvisionPage({ run: (cb: () => void) => cb() } as any,
    { detectChanges: vi.fn() } as any, {} as any, {} as any, {} as any, {} as any, {} as any,
    { snapshot: { queryParamMap: { get: () => null } } } as any, {} as any, {} as any,
    { active: new BehaviorSubject(true) } as any);
  Object.defineProperty(page, 'nativeSupported', { value: true });
  vi.spyOn(page as any, 'acquireDiscovery').mockResolvedValue(undefined);
  const errors = vi.spyOn(page as any, 'setError');
  await (page as any).bindPluginEvents();
  return { page, errors };
}
function cancel() {
  events.get('error')!({ operation: 'startBleScan', message: 'BLE_SCAN_CANCELLED' });
  events.get('bleScanState')!({ state: 'failed', message: 'BLE_SCAN_CANCELLED' });
  events.get('bleScanState')!({ state: 'stopped' });
}

describe('normal discovery cancellation', () => {
  it('keeps the native error/failed/stopped sequence neutral', async () => {
    const { page, errors } = await fixture();
    await page.startBleScan();
    expect(page.phase).toBe('scanning');
    plugin.stopBleScan.mockImplementation(async () => cancel());
    expect(await page.stopBleScan()).toBe(true);
    expect(page.phase).toBe('idle'); expect(page.statusMessage).toBe('扫描已停止');
    expect(errors).not.toHaveBeenCalled(); expect(vi.getTimerCount()).toBe(0);
  });
  it('preserves candidates instead of replacing them with cancellation text', async () => {
    const { page, errors } = await fixture(); await page.startBleScan();
    page.devices = [{ id: 'fixture', name: 'BLINKER_fixture', transport: 'ble' }];
    plugin.stopBleScan.mockImplementation(async () => cancel()); await page.stopBleScan();
    expect(page.devices).toHaveLength(1); expect(page.statusMessage).toContain('已发现 1 台设备');
    expect(errors).not.toHaveBeenCalled();
  });
  it('clears a stale JavaScript timer at native completion', async () => {
    const { page } = await fixture(); await page.startBleScan();
    events.get('bleScanState')!({ state: 'completed' }); await vi.advanceTimersByTimeAsync(13000);
    expect(plugin.stopBleScan).not.toHaveBeenCalled(); expect(page.phase).toBe('idle');
  });
  it('does not replace an established session with a late cancellation', async () => {
    const { page, errors } = await fixture(); page.phase = 'ready'; const status = page.statusMessage;
    cancel(); expect(page.phase).toBe('ready'); expect(page.statusMessage).toBe(status);
    expect(errors).not.toHaveBeenCalled();
  });
  it.each(['BLE_SCAN_PERMISSION', 'BLE_SCAN_BUSY', 'BLE_SCAN_THROTTLED', 'BLE_SCAN_CLOSE_FAILED'])(
    'preserves real failure %s', async message => {
      const { page, errors } = await fixture(); page.phase = 'scanning';
      events.get('error')!({ operation: 'startBleScan', message });
      expect(errors).toHaveBeenCalledExactlyOnceWith(message); expect(page.phase).toBe('error');
    },
  );
  it('surfaces a failed terminal event even without a separate error event', async () => {
    const { page, errors } = await fixture(); await page.startBleScan();
    events.get('bleScanState')!({ state: 'failed', message: 'Bluetooth disabled' });
    expect(errors).toHaveBeenCalledExactlyOnceWith('Bluetooth disabled'); expect(vi.getTimerCount()).toBe(0);
  });
  it.each([
    { operation: 'connect', message: 'BLE_SCAN_CANCELLED' },
    { operation: 'startBleScan', message: 'BLE_SCAN_CANCELLED_EXTRA' },
    { operation: 'startBleScan', message: 'BLE_SCAN_CANCELLED', code: 'BLE_SCAN_CLOSE_FAILED' },
  ])('does not hide an unrelated error: $operation / $message', async event => {
    const { page, errors } = await fixture();
    if (event.operation === 'startBleScan') await page.startBleScan();
    events.get('error')!(event);
    expect(errors).toHaveBeenCalledOnce(); expect(page.phase).toBe('error');
  });
});
