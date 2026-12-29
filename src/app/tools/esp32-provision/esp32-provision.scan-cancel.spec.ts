import '@angular/compiler';
import { BleScanCooldown, BleScanFeedback } from './ble-scan-feedback';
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
  // A deliberately throttled scan must not cool down unrelated test cases.
  Object.defineProperty(page, 'scanFeedback', { value: new BleScanFeedback(new BleScanCooldown()) });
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

describe('discovery with a native scan identifier', () => {
  it('keeps a restarted scan active when the old bridge queue finally drains', async () => {
    const { page, errors } = await fixture();
    Object.assign(page, { capabilities: { bleScanId: true } });
    await page.startBleScan();
    const first = plugin.startBleScan.mock.calls[0][0].scanId;
    expect(first).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
    await page.stopBleScan();
    await page.startBleScan();
    const second = plugin.startBleScan.mock.calls[1][0].scanId;
    expect(second).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
    expect(first).not.toBe(second);
    for (const scanId of [first, undefined, '', null, 42]) {
      events.get('bleScanResult')!({ scanId, id: 'old', name: 'old', transport: 'ble' });
      events.get('bleScanState')!({ scanId, state: 'stopped' });
      events.get('bleScanState')!({ scanId, state: 'failed', message: 'BLE_SCAN_BUSY' });
      events.get('error')!({ scanId, operation: 'startBleScan', message: 'BLE_SCAN_CLOSE_FAILED' });
    }
    expect(errors).not.toHaveBeenCalled();
    expect(page.canOperate).toBe(true);
    expect(page.isScanning).toBe(true);
    expect(page.devices).toHaveLength(0);
    events.get('bleScanResult')!({ scanId: second, id: 'current', name: 'current', transport: 'ble' });
    expect(page.devices.map(d => d.id)).toEqual(['current']);
    events.get('bleScanState')!({ scanId: second, state: 'completed' });
    expect(page.phase).toBe('idle');
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['createDevice', 'createDeviceFromQr'])('keeps Stop bound to the restarted scan after a late %s error', async operation => {
    const { page, errors } = await fixture();
    Object.assign(page, { capabilities: { bleScanId: true } });
    await page.toggleBleScan();
    await page.toggleBleScan();
    await page.toggleBleScan();
    const { scanId } = plugin.startBleScan.mock.calls[1][0];
    // Android name lookup emits a generic error and a scan-state event without
    // an explicit scan ID. Neither event belongs to the current discovery.
    events.get('error')!({ operation, message: 'BLE_SCAN_BUSY' });
    if (operation === 'createDevice') events.get('bleScanState')!({ state: 'failed', message: 'BLE_SCAN_BUSY' });
    events.get('bleScanResult')!({ scanId, id: 'current', name: 'BLINKER_fixture', transport: 'ble' });
    await page.toggleBleScan();
    expect(plugin.startBleScan).toHaveBeenCalledTimes(2);
    expect(plugin.stopBleScan).toHaveBeenCalledTimes(2);
    expect(page.devices.map(candidate => candidate.id)).toEqual(['current']);
    expect(page.statusMessage).toContain('已发现 1 台设备');
    expect(errors).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not unlock transport switching when a retired lookup fails during BLE permissions', async () => {
    const { page, errors } = await fixture();
    const start = page.toggleBleScan();
    expect(page.phase).toBe('permissions');
    events.get('error')!({ operation: 'createDevice', message: 'BLE_SCAN_BUSY' });
    page.setTransport('softap');
    await start;
    expect(page.transport).toBe('ble');
    expect(page.isScanning).toBe(true);
    expect(plugin.startBleScan).toHaveBeenCalledOnce();
    expect(errors).not.toHaveBeenCalled();
    await page.toggleBleScan();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('honours the matching error before the native start promise resolves', async () => {
    const { page, errors } = await fixture();
    Object.assign(page, { capabilities: { bleScanId: true } });
    plugin.startBleScan.mockImplementationOnce(async ({ scanId }) => {
      events.get('error')!({ operation: 'startBleScan', scanId, message: 'BLE_SCAN_BUSY' });
      events.get('bleScanState')!({ scanId, state: 'failed', message: 'BLE_SCAN_BUSY' });
      return { started: true };
    });
    await page.startBleScan();
    expect(errors).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('占用'));
    expect(page.phase).toBe('error');
  });

  it('keeps the legacy shape stable for an entire scan even if capabilities arrive late', async () => {
    const { page } = await fixture();
    await page.startBleScan();
    expect(plugin.startBleScan.mock.calls[0][0]).not.toHaveProperty('scanId');
    Object.assign(page, { capabilities: { bleScanId: true } });
    events.get('bleScanState')!({ scanId: 'foreign', state: 'completed' });
    expect(page.isScanning).toBe(true);
    events.get('bleScanState')!({ state: 'completed' });
    expect(page.phase).toBe('idle');
  });
});

describe('normal discovery cancellation', () => {
  it.each(['completed', 'stopped'])('keeps the BLE choice when the active tab is tapped after a %s scan', async outcome => {
    const { page } = await fixture();
    const candidate = { id: 'chosen', name: 'BLINKER_fixture', transport: 'ble' };
    await page.startBleScan();
    events.get('bleScanResult')!(candidate);
    if (outcome === 'completed') events.get('bleScanState')!({ state: 'completed' });
    else {
      plugin.stopBleScan.mockImplementationOnce(async () => cancel());
      expect(await page.stopBleScan()).toBe(true);
    }
    const status = page.statusMessage;
    expect(status).toContain('已发现 1 台设备');
    page.provisioningPoP = 'fixture-only';
    page.setTransport('ble');
    expect(page.devices).toEqual([candidate]);
    expect(page.provisioningPoP).toBe('fixture-only');
    expect(page.statusMessage).toBe(status);
    expect(plugin.startBleScan).toHaveBeenCalledOnce();
    expect(plugin.stopBleScan).toHaveBeenCalledTimes(outcome === 'completed' ? 0 : 1);

    page.setTransport('softap');
    const hotspotStatus = page.statusMessage;
    events.get('bleScanResult')!(candidate);
    cancel();
    expect(page.transport).toBe('softap');
    expect(page.devices).toEqual([]);
    expect(page.provisioningPoP).toBe('');
    expect(page.statusMessage).toBe(hotspotStatus);
  });
  it('keeps the scan failure visible when tapping the active BLE tab', async () => {
    const { page } = await fixture();
    await page.startBleScan();
    events.get('bleScanState')!({ state: 'failed', message: 'Bluetooth disabled' });
    page.setTransport('ble');
    expect(page.phase).toBe('error');
    expect(page.statusMessage).toContain('请打开手机蓝牙');
    expect(plugin.startBleScan).toHaveBeenCalledOnce();
  });
  it('ignores an old scan error before a new permission request has started native scanning', async () => {
    const { page, errors } = await fixture();
    await page.startBleScan();
    expect(await page.stopBleScan()).toBe(true);
    const pending = page.startBleScan();
    expect(page.phase).toBe('permissions');
    events.get('error')!({ operation: 'startBleScan', message: 'Bluetooth disabled' });
    events.get('bleScanState')!({ state: 'failed', message: 'Bluetooth disabled' });
    page.setTransport('softap');
    await pending;
    expect(errors).not.toHaveBeenCalled();
    expect(page.transport).toBe('ble');
    expect(page.isScanning).toBe(true);
    expect(plugin.startBleScan).toHaveBeenCalledTimes(2);
  });
  it('maps permission revoked at native scan start after the permission request succeeded', async () => {
    const { page, errors } = await fixture();
    plugin.startBleScan.mockRejectedValueOnce(Object.assign(Error('native rejection'), { code: 'BLE_SCAN_PERMISSION' }));
    await page.startBleScan();
    expect(plugin.requestPermissions).toHaveBeenCalledOnce();
    expect(plugin.startBleScan).toHaveBeenCalledOnce();
    expect(errors).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('权限'));
    expect(page.phase).toBe('error');
    expect(page.statusMessage).not.toMatch(/BLE_SCAN_PERMISSION|native rejection|重新打开 App/);
    expect(page.scanFeedback.events.at(-1)).toMatchObject({ phase: 'native-start', outcome: 'failure', code: 'BLE_SCAN_PERMISSION' });
    expect(page.nativeRestartRequired).toBe(false);
    expect(page.canOperate).toBe(true);
    expect(page.scanRetrySeconds).toBe(0);
  });

  it('still fences an explicit close failure even if the rejected start message says cancelled', async () => {
    const { page, errors } = await fixture();
    plugin.startBleScan.mockRejectedValueOnce(Object.assign(Error('BLE_SCAN_CANCELLED'), { code: 'BLE_SCAN_CLOSE_FAILED' }));
    await page.startBleScan();
    expect(page.phase).toBe('error');
    expect(page.canOperate).toBe(false);
    expect(errors).toHaveBeenCalledOnce();
    expect(page.scanFeedback.events.at(-1)).toMatchObject({ outcome: 'failure', code: 'BLE_SCAN_CLOSE_FAILED' });
  });
  it('does not turn an event followed by the same rejected start into a second failure', async () => {
    const { page, errors } = await fixture();
    plugin.startBleScan.mockImplementationOnce(async () => {
      cancel();
      throw Error('BLE_SCAN_CANCELLED');
    });
    await page.startBleScan();
    expect(page.phase).toBe('idle');
    expect(page.statusMessage).toBe('扫描已停止');
    expect(errors).not.toHaveBeenCalled();
    expect(page.scanFeedback.events.filter(e => e.outcome === 'failure')).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });
  it('leaves a candidate available after a bridge-only cancellation but ignores queued later results', async () => {
    const { page, errors } = await fixture();
    const candidate = { id: 'chosen', name: 'In range', transport: 'ble' };
    plugin.startBleScan.mockImplementationOnce(async () => {
      events.get('bleScanResult')!(candidate);
      throw Object.assign(Error('cancelled'), { code: 'BLE_SCAN_CANCELLED' });
    });
    await page.startBleScan();
    events.get('bleScanResult')!({ ...candidate, id: 'late' });
    expect(page.devices).toEqual([candidate]);
    expect(page.phase).toBe('idle');
    expect(page.statusMessage).toContain('已发现 1 台设备');
    expect(errors).not.toHaveBeenCalled();
  });
  it('does not amend the candidate list after a native stop until a new scan starts', async () => {
    const { page } = await fixture();
    await page.startBleScan();
    const candidate = { id: 'chosen', name: 'In range', transport: 'ble' };
    events.get('bleScanResult')!(candidate);
    await page.stopBleScan();
    events.get('bleScanResult')!({ ...candidate, name: 'Late rename' });
    events.get('bleScanResult')!({ ...candidate, id: 'late' });
    expect(page.devices).toEqual([candidate]);
    await page.startBleScan();
    events.get('bleScanResult')!({ ...candidate, id: 'next' });
    expect(page.devices.map(item => item.id)).toEqual(['next']);
  });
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
  it.each([
    ['BLE_SCAN_PERMISSION', '权限'], ['BLE_SCAN_BUSY', '占用'],
    ['BLE_SCAN_THROTTLED', '频繁'], ['BLE_SCAN_CLOSE_FAILED', '关闭未确认'],
  ])('keeps %s in diagnostics and shows actionable copy', async (message, hint) => {
    const { page, errors } = await fixture(); page.phase = 'scanning';
    page.scanFeedback.begin();
    events.get('error')!({ operation: 'startBleScan', message });
    expect(errors).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(hint));
    expect(page.statusMessage).not.toContain(message);
    expect(page.scanTimingSummary).not.toContain(message);
    expect(page.scanTimingsJson).toContain(message);
    expect(page.phase).toBe('error');
  });
  it('surfaces a failed terminal event even without a separate error event', async () => {
    const { page, errors } = await fixture(); await page.startBleScan();
    events.get('bleScanState')!({ state: 'failed', message: 'Bluetooth disabled' });
    expect(errors).toHaveBeenCalledExactlyOnceWith('请打开手机蓝牙后重新扫描。'); expect(vi.getTimerCount()).toBe(0);
  });
  it.each([
    { operation: 'connect', message: 'BLE_SCAN_CANCELLED' },
    { operation: 'createDevice', message: 'BLE_SCAN_BUSY' },
    { operation: 'createDeviceFromQr', message: 'BLE_SCAN_BUSY' },
    { operation: 'startBleScan', message: 'BLE_SCAN_CANCELLED_EXTRA' },
    { operation: 'startBleScan', message: 'BLE_SCAN_CANCELLED', code: 'BLE_SCAN_CLOSE_FAILED' },
  ])('does not hide an unrelated error: $operation / $message', async event => {
    const { page, errors } = await fixture();
    if (event.operation === 'startBleScan') await page.startBleScan();
    events.get('error')!(event);
    expect(errors).toHaveBeenCalledOnce(); expect(page.phase).toBe('error');
  });
});
