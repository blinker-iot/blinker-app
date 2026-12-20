import '@angular/compiler';
import { Capacitor } from '@capacitor/core';
import { BehaviorSubject, Subject } from 'rxjs';
import { WiFiProv } from 'capacitor-wifiprov';
import { bleScanner } from '../../core/bluetooth/scan';
import { BlinkerConfigOperation } from '../../core/device-v2/provisioning/esp32-wifiprov';
import { wiFiProvCloudBoundary } from '../../core/device-v2/provisioning/wifiprov-cloud-boundary';
import { Esp32ProvisionPage } from './esp32-provision.page';

vi.mock('capacitor-wifiprov', () => ({ WiFiProv: {
  requestPermissions: vi.fn(), getCapabilities: vi.fn(), addListener: vi.fn(), startBleScan: vi.fn(),
  stopBleScan: vi.fn(), clearState: vi.fn(), selectDevice: vi.fn(), createDevice: vi.fn(),
  connect: vi.fn(), scanWifiNetworks: vi.fn(), provision: vi.fn(), getProvisioningNetworkState: vi.fn(),
} }));
const turn = async () => { for (let i = 0; i < 30; ++i) await Promise.resolve(); };
function deferred<T>() { let resolve!: (v: T) => void;
  return { promise: new Promise<T>(done => { resolve = done; }), resolve: (v: T) => resolve(v) }; }
function setup() {
  const release = vi.fn(), visibility = { active: new BehaviorSubject(true) };
  const callbacks = new Map<string, (event: any) => void>(), removes: ReturnType<typeof vi.fn>[] = [];
  vi.mocked(bleScanner.acquireExclusive).mockResolvedValue(release);
  vi.mocked(WiFiProv.addListener).mockImplementation(async (name: any, callback: any) => {
    callbacks.set(name, callback); const remove = vi.fn(async () => undefined); removes.push(remove); return { remove };
  });
  const data = { auth: { uuid: 'fixture-owner' }, sessionEpoch: 1, authDataChanged: new Subject<void>() };
  const page: Esp32ProvisionPage = new (Esp32ProvisionPage as any)(
    { run: (cb: () => void) => cb() }, { detectChanges: vi.fn() },
    { create: vi.fn(async () => ({ present: vi.fn() })) }, {}, {}, data, {},
    { snapshot: { queryParamMap: { get: () => null } } }, {}, {}, visibility,
  );
  Object.defineProperty(page, 'nativeSupported', { value: true });
  return { page, visibility, callbacks, removes, release, data };
}
function connected(page: Esp32ProvisionPage) {
  page.selectedDevice = { id: 'fixture-device', name: 'Fixture', connected: true, transport: 'ble', security: 1, capabilities: [] };
  page.phase = 'ready'; page.ssid = 'fixture-network';
}
function confirmedBleRetry(page: Esp32ProvisionPage) {
  connected(page);
  const info = new Uint8Array(24);
  info.set([2, BlinkerConfigOperation.GetInfo, 0, 1]);
  info.fill(1, 4, 20);
  const logicalDeviceId = 'device_11111111-1111-4111-8111-111111111111';
  Object.assign(page, {
    confirmedIdentityContext: { logicalDeviceId, credentialVersion: 1, locator: 'AgICAgICAgICAgICAgICAg' },
    allocation: { logicalDeviceId, deviceKey: '', deviceInstanceId: info.slice(4, 20) },
  });
  return info;
}
async function readySoftAp(f: ReturnType<typeof setup>) {
  vi.spyOn(Capacitor, 'getPlatform').mockReturnValue('android');
  vi.mocked(WiFiProv.getCapabilities).mockResolvedValue({ platform: 'android', softApProvisioning: true } as any);
  vi.mocked(WiFiProv.getProvisioningNetworkState).mockResolvedValue({ softApAttempted: false });
  const device = { name: 'BLINKER_FIXTURE', transport: 'softap' as const, security: 1 as const, capabilities: [],
    connected: true, localOwner: { kind: 'isolated-softap' as const, version: 1 as const,
      session: '11111111-1111-4111-8111-111111111111' } };
  vi.mocked(WiFiProv.createDevice).mockResolvedValue({ ...device, connected: false });
  vi.mocked(WiFiProv.connect).mockResolvedValue(device);
  await f.page.ngOnInit();
  f.page.setTransport('softap'); f.page.deviceName = device.name;
  await f.page.connectSoftAp();
  expect(f.page.phase).toBe('ready'); expect(wiFiProvCloudBoundary.blocked).toBe(true);
  return { device, connection: f.callbacks.get('connectionState')! };
}
beforeEach(() => {
  vi.resetAllMocks(); vi.useFakeTimers(); vi.spyOn(bleScanner, 'acquireExclusive');
  vi.mocked(WiFiProv.requestPermissions).mockResolvedValue({ bluetooth: 'granted', location: 'granted', nearbyWifi: 'granted' });
  vi.mocked(WiFiProv.getCapabilities).mockResolvedValue({} as any);
  vi.mocked(WiFiProv.startBleScan).mockResolvedValue({ started: true });
  vi.mocked(WiFiProv.stopBleScan).mockResolvedValue(undefined); vi.mocked(WiFiProv.clearState).mockResolvedValue(undefined);
  vi.mocked(WiFiProv.scanWifiNetworks).mockResolvedValue({ networks: [] });
});
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); vi.restoreAllMocks(); });

describe('WiFiProv bounded page lifecycle and operation gates', () => {
  it('does not send Wi-Fi after the selected BLE device drops while GetInfo is in flight', async () => {
    const f = setup(), reply = deferred<Uint8Array>();
    await f.page.ngOnInit();
    const info = confirmedBleRetry(f.page);
    const request = vi.spyOn(f.page['provisioningTransport'], 'request').mockReturnValueOnce(reply.promise);
    vi.mocked(WiFiProv.provision).mockResolvedValue({ success: false });
    try {
      const send = f.page.provision();
      expect(request).toHaveBeenCalledOnce();
      f.callbacks.get('connectionState')!({ state: 'disconnected', device: { ...f.page.selectedDevice, connected: false } });
      reply.resolve(info);
      await send; await turn();
      expect(WiFiProv.provision).not.toHaveBeenCalled();
      expect(f.page.wifiReceiptUnknown).toBe(false);
      expect(f.page.canOperate).toBe(false);
      expect(WiFiProv.clearState).toHaveBeenCalledOnce();
      await f.page.startOver();
      expect(f.page.canOperate).toBe(true);
      expect(WiFiProv.startBleScan).not.toHaveBeenCalled();
      expect(WiFiProv.provision).not.toHaveBeenCalled();
    } finally { f.page.ngOnDestroy(); await f.page['releasePlugin'](); }
  });

  it('keeps the exact Wi-Fi result when BLE disconnects after dispatch', async () => {
    const f = setup(), result = deferred<{ success: boolean }>();
    await f.page.ngOnInit();
    const info = confirmedBleRetry(f.page);
    vi.spyOn(f.page['provisioningTransport'], 'request').mockResolvedValueOnce(info);
    vi.mocked(WiFiProv.provision).mockReturnValueOnce(result.promise);
    try {
      const send = f.page.provision();
      await turn();
      expect(WiFiProv.provision).toHaveBeenCalledOnce();
      f.callbacks.get('connectionState')!({ state: 'disconnected' });
      expect(WiFiProv.clearState).not.toHaveBeenCalled();
      result.resolve({ success: false });
      await send;
      expect(f.page.wifiReceiptUnknown).toBe(false);
      expect(f.page.result?.success).toBe(false);
      expect(f.page.completion?.officialReceipt).toBe('rejected');
      expect(WiFiProv.provision).toHaveBeenCalledOnce();
    } finally { f.page.ngOnDestroy(); await f.page['releasePlugin'](); }
  });

  it('rejects the old Wi-Fi scan after a BLE disconnect and waits for close before switching to SoftAP', async () => {
    const f = setup(), scan = deferred<any>(), close = deferred<void>();
    await f.page.ngOnInit(); connected(f.page);
    vi.mocked(WiFiProv.scanWifiNetworks).mockReturnValueOnce(scan.promise);
    vi.mocked(WiFiProv.clearState).mockReturnValueOnce(close.promise);
    try {
      const pending = f.page.scanWifiNetworks();
      expect(WiFiProv.scanWifiNetworks).toHaveBeenCalledOnce();
      f.callbacks.get('connectionState')!({ state: 'disconnected' });
      scan.resolve({ networks: [{ ssid: 'late', rssi: -42, security: 1 }] });
      await pending; await turn();
      expect(f.page.networks).toEqual([]);
      expect(f.page.statusMessage).toContain('断开');
      f.page.setTransport('softap');
      expect(f.page.transport).toBe('ble');
      expect(WiFiProv.clearState).toHaveBeenCalledOnce();
      close.resolve(); await f.page.startOver();
      f.page.setTransport('softap');
      expect(f.page.transport).toBe('softap');
      expect(WiFiProv.createDevice).not.toHaveBeenCalled();
    } finally { close.resolve(); f.page.ngOnDestroy(); await f.page['releasePlugin'](); }
  });

  it('disables sending on a BLE disconnect after an earlier error and ignores other transports', async () => {
    const f = setup(); await f.page.ngOnInit(); connected(f.page);
    try {
      f.page.phase = 'error';
      const event = f.callbacks.get('connectionState')!;
      event({ state: 'disconnected', device: { transport: 'softap' } });
      event({ state: 'disconnected', device: { transport: 'ble', id: 'other' } });
      expect(f.page.sessionReady).toBe(true);
      event({ state: 'disconnected' });
      expect(f.page.sessionReady).toBe(false);
      expect(f.page.canProvision).toBe(false);
    } finally { f.page.ngOnDestroy(); await f.page['releasePlugin'](); }
  });

  it('holds off other pages during an idle native clear and ignores its late disconnect during discovery', async () => {
    const old = setup(), next = setup(), close = deferred<void>();
    await old.page.ngOnInit();
    await next.page.ngOnInit();
    const disconnect = next.callbacks.get('connectionState')!;
    vi.mocked(WiFiProv.clearState).mockReturnValueOnce(close.promise);
    try {
      old.page.ionViewWillLeave();
      await turn();
      expect(WiFiProv.clearState).toHaveBeenCalledOnce();
      await next.page.startBleScan();
      expect(WiFiProv.startBleScan).not.toHaveBeenCalled();
      expect(bleScanner.acquireExclusive).not.toHaveBeenCalled();
      expect(next.page.statusMessage).toContain('占用');
      expect(() => next.page['enterSoftApLocal']()).toThrow('WIFIPROV_OPERATION_BUSY');
      expect(wiFiProvCloudBoundary.blocked).toBe(false);
      close.resolve(); await old.page['releasePlugin']();
      expect(WiFiProv.startBleScan).not.toHaveBeenCalled();
      await next.page.startBleScan();
      expect(WiFiProv.startBleScan).toHaveBeenCalledOnce();
      disconnect({ state: 'disconnected', device: { connected: true } });
      expect(next.page.phase).toBe('scanning');
      expect(next.page.selectedDevice).toBeUndefined();
      expect(WiFiProv.stopBleScan).toHaveBeenCalledOnce();
    } finally {
      close.resolve(); await old.page['releasePlugin'](); old.page.ngOnDestroy();
      next.page.ngOnDestroy(); await next.page['releasePlugin']();
    }
  });

  it('blocks both the send gate and direct provision call during a WiFi scan', async () => {
    const f = setup(); connected(f.page); f.page.scanningNetworks = true;
    const install = vi.spyOn(f.page as any, 'installBlinkerIdentity').mockResolvedValue(undefined);
    expect(f.page.canProvision).toBe(false); await f.page.provision();
    expect(install).not.toHaveBeenCalled(); expect(WiFiProv.provision).not.toHaveBeenCalled(); f.page.ngOnDestroy();
  });
  it('does not scan WiFi or change transport while a write is in progress', async () => {
    const f = setup(); connected(f.page); f.page.phase = 'provisioning';
    await f.page.scanWifiNetworks(); f.page.setTransport('softap');
    expect(WiFiProv.scanWifiNetworks).not.toHaveBeenCalled(); expect(f.page.transport).toBe('ble'); f.page.ngOnDestroy();
  });
  it('releases a cached page only after native close and prepares it on explicit reentry, without scanning', async () => {
    const f = setup(), close = deferred<void>(); await f.page.ngOnInit(); await f.page.startBleScan();
    vi.mocked(WiFiProv.clearState).mockReturnValueOnce(close.promise);
    (f.page as any).ionViewWillLeave(); await turn(); expect(f.release).not.toHaveBeenCalled();
    close.resolve(); await (f.page as any).releasePlugin(); expect(f.release).toHaveBeenCalledOnce();
    expect(f.removes.every(remove => remove.mock.calls.length === 1)).toBe(true);
    const starts = vi.mocked(WiFiProv.startBleScan).mock.calls.length;
    await (f.page as any).ionViewWillEnter(); expect(WiFiProv.startBleScan).toHaveBeenCalledTimes(starts);
    await f.page.startBleScan(); expect(bleScanner.acquireExclusive).toHaveBeenCalledTimes(2); f.page.ngOnDestroy();
  });
  it('releases on background but never automatically restarts or reconnects on foreground', async () => {
    const f = setup(); await f.page.ngOnInit(); await f.page.startBleScan();
    f.visibility.active.next(false); await turn(); expect(f.release).toHaveBeenCalledOnce();
    f.visibility.active.next(true); await turn();
    expect(WiFiProv.startBleScan).toHaveBeenCalledTimes(1); expect(WiFiProv.connect).not.toHaveBeenCalled();
    expect(f.page.phase).toBe('error'); f.page.ngOnDestroy();
  });
  it('does not start after a permission response arrives on a cached hidden page', async () => {
    const f = setup(), permission = deferred<any>(); vi.mocked(WiFiProv.requestPermissions).mockReturnValueOnce(permission.promise);
    const start = f.page.startBleScan(); await turn(); (f.page as any).ionViewWillLeave();
    permission.resolve({ bluetooth: 'granted' }); await start; await turn();
    expect(bleScanner.acquireExclusive).not.toHaveBeenCalled(); expect(WiFiProv.startBleScan).not.toHaveBeenCalled(); f.page.ngOnDestroy();
  });
  it('does not revive a previous permission request after cached reentry starts a new generation', async () => {
    const f = setup(), permission = deferred<any>(); await f.page.ngOnInit();
    vi.mocked(WiFiProv.requestPermissions).mockReturnValueOnce(permission.promise);
    const previous = f.page.startBleScan(); await turn();
    expect(f.page.phase).toBe('permissions');
    f.page.ionViewWillLeave(); await turn(); await f.page.ionViewWillEnter();
    expect(f.page.phase).toBe('idle');
    permission.resolve({ bluetooth: 'granted', location: 'granted', nearbyWifi: 'granted' });
    await previous; await turn();
    expect(f.page.phase).toBe('idle'); expect(f.page.devices).toEqual([]);
    expect(bleScanner.acquireExclusive).not.toHaveBeenCalled(); expect(WiFiProv.startBleScan).not.toHaveBeenCalled();
    await f.page.startBleScan();
    expect(bleScanner.acquireExclusive).toHaveBeenCalledOnce(); expect(WiFiProv.startBleScan).toHaveBeenCalledOnce();
    expect(WiFiProv.provision).not.toHaveBeenCalled(); f.page.ngOnDestroy();
  });
  it('keeps immediate cached reentry fenced until the previous native close is confirmed', async () => {
    const f = setup(), close = deferred<void>(); await f.page.ngOnInit(); await f.page.startBleScan();
    const previousConnection = f.callbacks.get('connectionState')!, previousScan = f.callbacks.get('bleScanResult')!;
    vi.mocked(WiFiProv.clearState).mockReturnValueOnce(close.promise);
    f.page.ionViewWillLeave(); await turn();
    let returned = false; const returning = f.page.ionViewWillEnter().then(() => { returned = true; }); await turn();
    expect(returned).toBe(false); expect(f.page.canOperate).toBe(false); expect(f.release).not.toHaveBeenCalled();
    expect(WiFiProv.getCapabilities).toHaveBeenCalledOnce();
    await f.page.startBleScan(); expect(WiFiProv.startBleScan).toHaveBeenCalledOnce();
    previousConnection({ state: 'connected', device: { connected: true, name: 'previous-owner' } });
    previousScan({ id: 'previous-device', name: 'previous-owner', transport: 'ble' });
    expect(f.page.sessionReady).toBe(false); expect(f.page.devices).toEqual([]);
    close.resolve(); await returning;
    expect(returned).toBe(true); expect(f.release).toHaveBeenCalledOnce(); expect(f.page.phase).toBe('idle');
    expect(f.page.canOperate).toBe(true); expect(WiFiProv.getCapabilities).toHaveBeenCalledTimes(2);
    previousConnection({ state: 'connected', device: { connected: true, name: 'previous-owner' } });
    previousScan({ id: 'previous-device', name: 'previous-owner', transport: 'ble' });
    expect(f.page.sessionReady).toBe(false); expect(f.page.devices).toEqual([]);
    expect(WiFiProv.startBleScan).toHaveBeenCalledOnce();
    await f.page.startBleScan(); expect(bleScanner.acquireExclusive).toHaveBeenCalledTimes(2);
    expect(WiFiProv.startBleScan).toHaveBeenCalledTimes(2); expect(WiFiProv.connect).not.toHaveBeenCalled();
    expect(WiFiProv.provision).not.toHaveBeenCalled(); f.page.ngOnDestroy();
  });
  it('keeps the active SoftAP through retired BLE disconnects but still handles a bare disconnect', async () => {
    const f = setup();
    try {
      const { device, connection } = await readySoftAp(f);
      connection({ state: 'disconnected', device: { connected: false, name: 'old', transport: 'ble' } });
      await turn();
      expect(f.page.selectedDevice).toBe(device); expect(f.page.phase).toBe('ready');
      expect(WiFiProv.clearState).not.toHaveBeenCalled(); expect(wiFiProvCloudBoundary.blocked).toBe(true);
      connection({ state: 'disconnected' }); await f.page['releasePlugin']();
      expect(WiFiProv.clearState).toHaveBeenCalledOnce(); expect(wiFiProvCloudBoundary.blocked).toBe(false);
    } finally {
      f.page.ngOnDestroy(); await f.page['releasePlugin']();
    }
  });
  it('never revives or replaces the selected SoftAP from a late connection broadcast', async () => {
    const f = setup();
    try {
      await readySoftAp(f);
      const previous = f.callbacks.get('connectionState')!;
      const late = { state: 'connected', device: {
        connected: true, name: 'previous-device', transport: 'ble', security: 1, capabilities: [],
      } };
      const current = f.page.selectedDevice;
      previous(late);
      expect.soft(f.page.selectedDevice).toBe(current);
      previous({ state: 'disconnected' }); await f.page['releasePlugin']();
      await f.page.startOver(); f.page.setTransport('softap');
      f.page.ssid = 'fixture-target'; f.page.blinkerDeviceName = 'fixture-name';
      // A queued broadcast may reach the fresh listener, not just the removed one.
      const fresh = f.callbacks.get('connectionState')!;
      expect(fresh).not.toBe(previous);
      fresh(late);
      fresh({ state: 'connected', device: current });
      expect.soft(f.page.sessionReady).toBe(false); expect(f.page.canProvision).toBe(false);
      expect(WiFiProv.connect).toHaveBeenCalledOnce(); expect(WiFiProv.provision).not.toHaveBeenCalled();
    } finally {
      f.page.ngOnDestroy(); await f.page['releasePlugin']();
    }
  });
  it('retires a disconnected ready SoftAP once and permits BLE only after confirmed close and manual restart', async () => {
    const f = setup(), close = deferred<void>();
    try {
      const { device, connection } = await readySoftAp(f);
      vi.mocked(WiFiProv.clearState).mockReturnValueOnce(close.promise);
      connection({ state: 'disconnected' }); await turn();
      expect(f.page.phase).toBe('error'); expect(f.page.sessionReady).toBe(false);
      expect(f.page.statusMessage).toContain('重新开始');
      expect(WiFiProv.clearState).toHaveBeenCalledOnce(); expect(wiFiProvCloudBoundary.blocked).toBe(true);
      connection({ state: 'connected', device }); expect(f.page.selectedDevice).toBeUndefined();
      connection({ state: 'disconnected' });
      f.page.setTransport('ble'); await f.page.startBleScan(); await f.page.connectSoftAp();
      expect(f.page.selectedDevice).toBeUndefined(); expect(f.page.canOperate).toBe(false);
      expect(WiFiProv.startBleScan).not.toHaveBeenCalled(); expect(WiFiProv.createDevice).toHaveBeenCalledOnce();
      close.resolve(); await f.page['releasePlugin']();
      expect(wiFiProvCloudBoundary.blocked).toBe(false); expect(f.page.canOperate).toBe(false);
      expect(WiFiProv.clearState).toHaveBeenCalledOnce(); expect(WiFiProv.startBleScan).not.toHaveBeenCalled();
      await f.page.startOver();
      const restarted = f.page.statusMessage;
      connection({ state: 'connected', device }); expect(f.page.selectedDevice).toBeUndefined();
      connection({ state: 'disconnected' }); expect(f.page.statusMessage).toBe(restarted);
      expect(f.page.phase).toBe('idle'); expect(f.page.selectedDevice).toBeUndefined();
      expect(WiFiProv.startBleScan).not.toHaveBeenCalled(); expect(WiFiProv.connect).toHaveBeenCalledOnce();
      f.page.setTransport('ble'); await f.page.startBleScan();
      expect(f.page.transport).toBe('ble'); expect(WiFiProv.startBleScan).toHaveBeenCalledOnce();
      expect(WiFiProv.provision).not.toHaveBeenCalled();
    } finally {
      close.resolve(); f.page.ngOnDestroy(); await f.page['releasePlugin']();
    }
  });
  it('retires a lost SoftAP even after the identity check has put the page in error', async () => {
    const f = setup(), scan = deferred<Awaited<ReturnType<typeof WiFiProv.scanWifiNetworks>>>();
    try {
      const { connection } = await readySoftAp(f);
      f.page.ssid = 'fixture-network';
      f.page.password = '';
      // Valid GetInfo: access state without a Wi-Fi device key. Registration
      // is unsupported here, but the isolated worker remains in its local stage.
      const info = new Uint8Array(24);
      info.set([2, BlinkerConfigOperation.GetInfo, 0, 6]); info.fill(1, 4, 20); info[23] = 1;
      const read = vi.spyOn(f.page['rawProvisioningTransport'], 'request').mockResolvedValueOnce(info);
      await f.page.provision();
      expect(read).toHaveBeenCalledOnce();
      expect(f.page.phase).toBe('error');
      expect(f.page.sessionReady).toBe(true);
      connection({ state: 'disconnected', device: { transport: 'ble' } });
      expect(f.page.sessionReady).toBe(true);

      vi.mocked(WiFiProv.scanWifiNetworks).mockReturnValueOnce(scan.promise);
      const pending = f.page.scanWifiNetworks(); await turn();
      expect(WiFiProv.scanWifiNetworks).toHaveBeenCalledTimes(2);
      connection({ state: 'disconnected' });
      scan.resolve({ networks: [{ ssid: 'late', rssi: -40, security: 1 }] });
      await pending; await turn();
      expect(f.page.networks).toEqual([]);
      expect(f.page.sessionReady).toBe(false);
      expect(f.page.canProvision).toBe(false);
      expect(f.page.statusMessage).toContain('断开');
      expect(WiFiProv.clearState).toHaveBeenCalledOnce();
      expect(wiFiProvCloudBoundary.blocked).toBe(false);
      expect(WiFiProv.provision).not.toHaveBeenCalled();
    } finally {
      scan.resolve({ networks: [] }); f.page.ngOnDestroy(); await f.page['releasePlugin']();
    }
  });
  it('discards a scan arriving after SoftAP loss and keeps an unconfirmed close fenced until explicit retry', async () => {
    const f = setup(), scan = deferred<Awaited<ReturnType<typeof WiFiProv.scanWifiNetworks>>>();
    try {
      const { connection } = await readySoftAp(f);
      vi.mocked(WiFiProv.scanWifiNetworks).mockReturnValueOnce(scan.promise);
      const work = f.page.scanWifiNetworks(); await turn();
      expect(WiFiProv.scanWifiNetworks).toHaveBeenCalledTimes(2);
      vi.mocked(WiFiProv.clearState).mockRejectedValueOnce({ code: 'WIFIPROV_CLOSE_UNCONFIRMED' });
      connection({ state: 'disconnected' }); await turn();
      scan.resolve({ networks: [{ ssid: 'late', rssi: -40, security: 1 }] }); await work; await turn();
      expect(f.page.phase).toBe('error'); expect(f.page.networks).toEqual([]);
      expect(f.page.canProvision).toBe(false); expect(f.page.canOperate).toBe(false);
      expect(wiFiProvCloudBoundary.blocked).toBe(true); expect(WiFiProv.clearState).toHaveBeenCalledOnce();
      f.page.setTransport('ble'); await f.page.startBleScan(); await f.page.connectSoftAp();
      expect(WiFiProv.startBleScan).not.toHaveBeenCalled(); expect(WiFiProv.createDevice).toHaveBeenCalledOnce();
      expect(WiFiProv.clearState).toHaveBeenCalledOnce(); expect(wiFiProvCloudBoundary.blocked).toBe(true);
      await f.page.startOver();
      expect(WiFiProv.clearState).toHaveBeenCalledTimes(2); expect(wiFiProvCloudBoundary.blocked).toBe(false);
      expect(f.page.phase).toBe('idle'); expect(f.page.canOperate).toBe(true);
      expect(WiFiProv.startBleScan).not.toHaveBeenCalled(); expect(WiFiProv.connect).toHaveBeenCalledOnce();
      expect(WiFiProv.provision).not.toHaveBeenCalled();
    } finally {
      scan.resolve({ networks: [] }); f.page.ngOnDestroy();
      await f.page['releasePlugin']().catch(() => f.page['retireSoftApLocal']());
    }
  });
  it('discards a late WiFi list after leaving and cannot re-enable the send button', async () => {
    const f = setup(), scan = deferred<any>(); connected(f.page); vi.mocked(WiFiProv.scanWifiNetworks).mockReturnValueOnce(scan.promise);
    const work = f.page.scanWifiNetworks(); (f.page as any).ionViewWillLeave();
    scan.resolve({ networks: [{ ssid: 'old-fixture', rssi: -30, security: 1 }] }); await work;
    expect(f.page.networks).toEqual([]); expect(f.page.canProvision).toBe(false); f.page.ngOnDestroy();
  });
  it('does not connect when stopping the previous scan was not confirmed', async () => {
    const f = setup(); await f.page.startBleScan(); vi.mocked(WiFiProv.stopBleScan).mockRejectedValueOnce(Error('close failed'));
    await f.page.selectBleDevice({ id: 'fixture-device', name: 'Fixture', transport: 'ble' });
    expect(WiFiProv.selectDevice).not.toHaveBeenCalled(); expect(WiFiProv.connect).not.toHaveBeenCalled();
    expect(f.release).not.toHaveBeenCalled(); expect(f.page.phase).toBe('error'); f.page.ngOnDestroy();
  });
  it('ignores an old native listener after cached leave, even before listener removal settles', async () => {
    const f = setup(), close = deferred<void>(); await f.page.ngOnInit();
    vi.mocked(WiFiProv.clearState).mockReturnValueOnce(close.promise);
    const oldConnection = f.callbacks.get('connectionState')!; (f.page as any).ionViewWillLeave();
    oldConnection({ state: 'connected', device: { connected: true, name: 'old-fixture' } });
    expect(f.page.sessionReady).toBe(false); close.resolve(); await (f.page as any).releasePlugin(); f.page.ngOnDestroy();
  });
  it('discards a late connection and never starts WiFi scanning after cached leave', async () => {
    const f = setup(), connection = deferred<any>(); await f.page.ngOnInit();
    vi.mocked(WiFiProv.selectDevice).mockResolvedValue({ connected: false } as any);
    vi.mocked(WiFiProv.connect).mockReturnValueOnce(connection.promise);
    const work = f.page.selectBleDevice({ id: 'fixture-device', name: 'Fixture', transport: 'ble' }); await turn();
    expect(WiFiProv.connect).toHaveBeenCalledOnce(); (f.page as any).ionViewWillLeave(); await turn();
    connection.resolve({ connected: true }); await work;
    expect(f.page.sessionReady).toBe(false); expect(WiFiProv.scanWifiNetworks).not.toHaveBeenCalled(); f.page.ngOnDestroy();
  });
  it('requires reopening the app after native quarantine without bypassing the native close', async () => {
    const f = setup(), close = deferred<void>(); await f.page.ngOnInit(); await f.page.startBleScan();
    const device = { id: 'fixture-device', name: 'Fixture', transport: 'ble' as const };
    vi.mocked(WiFiProv.selectDevice).mockResolvedValue({ ...device, connected: false } as any);
    vi.mocked(WiFiProv.connect).mockRejectedValueOnce({ code: 'WIFIPROV_SCOPE_QUARANTINED', message: 'native failure' });
    await f.page.selectBleDevice(device);
    expect(f.page.nativeRestartRequired).toBe(true);
    expect(f.page.statusMessage).toContain('退出并重新打开 App');
    await f.page.startOver(); await f.page.startBleScan(); await f.page.selectBleDevice(device);
    expect(WiFiProv.startBleScan).toHaveBeenCalledOnce();
    expect(WiFiProv.connect).toHaveBeenCalledOnce();
    expect(WiFiProv.scanWifiNetworks).not.toHaveBeenCalled();
    expect(WiFiProv.provision).not.toHaveBeenCalled();
    vi.mocked(WiFiProv.clearState).mockReturnValueOnce(close.promise);
    f.page.ionViewWillLeave(); await turn();
    expect(f.release).not.toHaveBeenCalled();
    close.resolve(); await (f.page as any).releasePlugin();
    expect(f.release).toHaveBeenCalledOnce();
    await f.page.ionViewWillEnter();
    expect(f.page.canOperate).toBe(false);
    expect(f.page.statusMessage).toContain('退出并重新打开 App');
    f.page.ngOnDestroy();
  });
  it('retains the discovery lease when a quarantined BLE connection cannot confirm exit', async () => {
    const fixture = setup(); await fixture.page.ngOnInit(); await fixture.page.startBleScan();
    const device = { id: 'fixture-device', name: 'Fixture', transport: 'ble' as const };
    vi.mocked(WiFiProv.selectDevice).mockResolvedValue({
      ...device, connected: false, security: 1, capabilities: [],
    });
    vi.mocked(WiFiProv.connect).mockRejectedValueOnce({ code: 'WIFIPROV_SCOPE_QUARANTINED' });
    await fixture.page.selectBleDevice(device);
    const unconfirmed = { code: 'WIFIPROV_CLOSE_UNCONFIRMED' };
    vi.mocked(WiFiProv.clearState).mockRejectedValueOnce(unconfirmed);

    fixture.page.ionViewWillLeave();
    await expect(fixture.page['releasePlugin']()).rejects.toThrow('BLE_SCAN_CLOSE_FAILED');
    await fixture.page.ionViewWillEnter();
    await fixture.page.startOver(); await fixture.page.startBleScan(); await fixture.page.selectBleDevice(device);

    expect(fixture.release).not.toHaveBeenCalled();
    expect(fixture.page.canOperate).toBe(false);
    expect(fixture.page.statusMessage).toContain('退出并重新打开 App');
    expect(WiFiProv.clearState).toHaveBeenCalledOnce();
    expect(WiFiProv.startBleScan).toHaveBeenCalledOnce();
    expect(WiFiProv.connect).toHaveBeenCalledOnce();
    expect(WiFiProv.provision).not.toHaveBeenCalled();
    fixture.page.ngOnDestroy();
  });
  it('keeps a failed native close fenced until an explicit manual retry confirms it', async () => {
    const f = setup(); await f.page.ngOnInit(); await f.page.startBleScan();
    vi.mocked(WiFiProv.clearState).mockRejectedValueOnce(Error('unknown native close'));
    f.visibility.active.next(false); await turn(); f.visibility.active.next(true); await turn();
    expect(f.release).not.toHaveBeenCalled(); expect(f.page.canOperate).toBe(false);
    await f.page.startBleScan(); expect(WiFiProv.startBleScan).toHaveBeenCalledTimes(1);
    await f.page.startOver(); expect(f.release).toHaveBeenCalledOnce(); expect(f.page.canOperate).toBe(true);
    expect(WiFiProv.startBleScan).toHaveBeenCalledTimes(1); f.page.ngOnDestroy();
  });
  it('never continues an old identity completion into a WiFi write after leave and reentry', async () => {
    const f = setup(), identity = deferred<void>(); await f.page.ngOnInit(); connected(f.page);
    vi.spyOn(f.page as any, 'installBlinkerIdentity').mockReturnValueOnce(identity.promise);
    const work = f.page.provision(); (f.page as any).ionViewWillLeave();
    await (f.page as any).ionViewWillEnter(); identity.resolve(); await work;
    expect(WiFiProv.provision).not.toHaveBeenCalled(); expect(f.page.phase).toBe('idle'); f.page.ngOnDestroy();
  });
});
