import '@angular/compiler';
import { Capacitor } from '@capacitor/core';
import { BehaviorSubject, Subject } from 'rxjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WiFiProv } from 'capacitor-wifiprov';
import { bleScanner } from '../../core/bluetooth/scan';
import { Esp32ProvisionPage } from './esp32-provision.page';

vi.mock('capacitor-wifiprov', () => ({ WiFiProv: {
  requestPermissions: vi.fn(), getCapabilities: vi.fn(), addListener: vi.fn(), startBleScan: vi.fn(),
  stopBleScan: vi.fn(), clearState: vi.fn(), selectDevice: vi.fn(),
  createDevice: vi.fn(), connect: vi.fn(), scanWifiNetworks: vi.fn(), provision: vi.fn(),
} }));
const turn = async () => { for (let i = 0; i < 24; i++) await Promise.resolve(); };
function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (reason: unknown) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}
const device = { id: 'synthetic-device', name: 'Synthetic', transport: 'ble' as const,
  security: 1 as const, connected: true, capabilities: [] };
const network = { ssid: 'synthetic-network', rssi: -40, security: 1 };
const pages: Esp32ProvisionPage[] = [];
function setup() {
  const callbacks = new Map<string, (event: any) => void>();
  vi.mocked(WiFiProv.addListener).mockImplementation(async (name: any, callback: any) => {
    callbacks.set(name, callback); return { remove: vi.fn(async () => undefined) };
  });
  const page = new Esp32ProvisionPage(
    { run: (work: () => void) => work() } as any, { detectChanges: vi.fn() } as any,
    { create: vi.fn(async () => ({ present: vi.fn(async () => undefined) })) } as any,
    {} as any, {} as any,
    { auth: { uuid: 'synthetic-owner' }, sessionEpoch: 1, authDataChanged: new Subject<void>() } as any,
    {} as any, { snapshot: { queryParamMap: { get: () => null } } } as any,
    {} as any, {} as any, { active: new BehaviorSubject(true) } as any,
  );
  Object.defineProperty(page, 'nativeSupported', { value: true });
  pages.push(page);
  const identity = vi.spyOn(page as any, 'installBlinkerIdentity').mockRejectedValue(Error('MUST_NOT_ENTER_IDENTITY'));
  return { page, callbacks, identity };
}
function connected(page: Esp32ProvisionPage) {
  page.selectedDevice = { ...device }; page.phase = 'ready';
  page.ssid = network.ssid; page.password = ''; page.blinkerDeviceName = 'Synthetic';
}
beforeEach(() => {
  vi.resetAllMocks(); vi.useFakeTimers();
  vi.spyOn(bleScanner, 'acquireExclusive').mockResolvedValue(vi.fn());
  vi.mocked(WiFiProv.requestPermissions).mockResolvedValue({ bluetooth: 'granted', location: 'granted', nearbyWifi: 'granted' });
  vi.mocked(WiFiProv.startBleScan).mockResolvedValue({ started: true });
  vi.mocked(WiFiProv.stopBleScan).mockResolvedValue(undefined);
  vi.mocked(WiFiProv.clearState).mockResolvedValue(undefined);
  vi.mocked(WiFiProv.selectDevice).mockResolvedValue({ ...device, connected: false });
  vi.mocked(WiFiProv.connect).mockResolvedValue({ ...device });
});
afterEach(async () => {
  for (const page of pages.splice(0)) {
    page.ngOnDestroy(); await (page as any).releasePlugin().catch(() => undefined);
  }
  vi.clearAllTimers(); vi.useRealTimers(); vi.restoreAllMocks();
});

describe('normal provisioning scan terminal boundaries', () => {
  it('blocks every normal submit and selection entry while the actual scan promise is pending', async () => {
    const f = setup(), scan = deferred<any>(); connected(f.page);
    vi.mocked(WiFiProv.scanWifiNetworks).mockReturnValueOnce(scan.promise);
    const work = f.page.scanWifiNetworks(); await turn();
    expect(f.page.scanningNetworks).toBe(true); expect(f.page.canProvision).toBe(false);
    await f.page.provision(); await f.page.scanWifiNetworks();
    await f.page.selectBleDevice(device); await f.page.connectSoftAp();
    await f.page.connectFirstInstallSoftAp(); await f.page.connectWifiReconfigureSoftAp();
    f.page.selectNetwork({ ...network, ssid: 'must-not-select' });
    expect(f.page.ssid).toBe(network.ssid); expect(f.identity).not.toHaveBeenCalled();
    expect(WiFiProv.provision).not.toHaveBeenCalled(); expect(WiFiProv.selectDevice).not.toHaveBeenCalled();
    expect(WiFiProv.createDevice).not.toHaveBeenCalled(); expect(WiFiProv.scanWifiNetworks).toHaveBeenCalledOnce();
    scan.resolve({ networks: [network] }); await work;
    expect(f.page.canProvision).toBe(true);
  });

  it.each(['WIFIPROV_RPC_TIMEOUT', 'WIFIPROV_RPC_UNKNOWN', 'WIFIPROV_SCOPE_QUARANTINED', 'PROVISIONING_RESULT_UNKNOWN'])(
    '%s keeps submission fenced before identity work, rather than offering manual fallback', async code => {
      const f = setup(), scan = deferred<any>(); connected(f.page);
      vi.mocked(WiFiProv.scanWifiNetworks).mockReturnValueOnce(scan.promise);
      const work = f.page.scanWifiNetworks(); await turn();
      scan.reject(Object.assign(Error('Synthetic uncertain scan'), { code })); await work;
      expect(f.page.scanningNetworks).toBe(false);
      const admission = { operate: f.page.canOperate, provision: f.page.canProvision, message: f.page.statusMessage };
      await f.page.provision();
      expect(f.identity).not.toHaveBeenCalled();
      expect(admission.operate).toBe(false); expect(admission.provision).toBe(false);
      expect(admission.message).not.toContain('手动输入 SSID');
      expect(WiFiProv.provision).not.toHaveBeenCalled();
    },
  );

  it.each(['WIFIPROV_RPC_TIMEOUT', 'WIFIPROV_RPC_UNKNOWN', 'WIFIPROV_SCOPE_QUARANTINED', 'PROVISIONING_RESULT_UNKNOWN'])(
    'requires an app restart after Android quarantines the first Wi-Fi scan over BLE (%s)', async code => {
      vi.spyOn(Capacitor, 'getPlatform').mockReturnValue('android');
      const f = setup();
      f.page.provisioningPoP = 'fixture-only';
      f.page.networks = [network];
      vi.mocked(WiFiProv.scanWifiNetworks).mockRejectedValueOnce(Object.assign(Error('lost scan'), { code }));
      await f.page.selectBleDevice(device);
      expect(WiFiProv.connect).toHaveBeenCalledOnce();
      expect(WiFiProv.scanWifiNetworks).toHaveBeenCalledOnce();
      expect(f.page.nativeRestartRequired).toBe(true);
      expect(f.page.sessionReady).toBe(false);
      expect(f.page.selectedDevice).toBeUndefined();
      expect(f.page.networks).toEqual([]);
      expect(f.page.provisioningPoP).toBe('');
      expect(f.page.statusMessage).toContain('重新打开 App');
      await f.page.startOver();
      await f.page.selectBleDevice(device);
      await f.page.provision();
      expect(f.page.canOperate).toBe(false);
      expect(WiFiProv.selectDevice).toHaveBeenCalledOnce();
      expect(f.identity).not.toHaveBeenCalled();
      expect(WiFiProv.provision).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['android', 'WIFIPROV_CONNECT_TIMEOUT', true],
    ['ios', 'WIFIPROV_CONNECT_TIMEOUT', false],
    ['android', 'WIFIPROV_PERMISSION_REQUIRED', false],
    ['android', 'WIFIPROV_SERVICE_REQUIRED', false],
  ] as const)('checks native recovery after %s BLE connect rejects with %s', async (platform, code, quarantined) => {
    vi.spyOn(Capacitor, 'getPlatform').mockReturnValue(platform);
    const f = setup(); await (f.page as any).bindPluginEvents();
    f.page.provisioningPoP = 'fixture-only';
    vi.mocked(WiFiProv.connect).mockRejectedValueOnce(Object.assign(Error('connect failed'), { code }));
    await f.page.selectBleDevice(device);
    // The Android bridge can follow the rejection with a generic status event.
    const reason = f.page.statusMessage;
    f.callbacks.get('connectionState')!({ state: 'failed' });
    if (code === 'WIFIPROV_PERMISSION_REQUIRED') {
      expect(reason).toContain('权限');
      expect(f.page.statusMessage).toBe(reason);
    }
    expect(f.page.nativeRestartRequired).toBe(quarantined);
    expect(f.page.canOperate).toBe(!quarantined);
    if (quarantined) {
      expect(f.page.statusMessage).toContain('重新打开 App');
      expect(f.page.selectedDevice).toBeUndefined();
      expect(f.page.provisioningPoP).toBe('');
      await f.page.startOver(); await f.page.selectBleDevice(device);
    }
    expect(WiFiProv.connect).toHaveBeenCalledOnce();
    expect(WiFiProv.scanWifiNetworks).not.toHaveBeenCalled();
    expect(WiFiProv.provision).not.toHaveBeenCalled();
  });

  it.each([
    ['WIFIPROV_CONNECT_LOST', true, true],
    ['WIFIPROV_CONNECT_FAILED', true, true],
    ['WIFIPROV_CONNECT_FAILED', undefined, false],
    ['WIFIPROV_CONNECT_FAILED', 'true', false],
  ] as const)('uses Android process isolation evidence for %s (marker %j)', async (code, marker, required) => {
    vi.spyOn(Capacitor, 'getPlatform').mockReturnValue('android');
    const f = setup(); await f.page['bindPluginEvents']();
    const data = marker === undefined ? {} : { data: { nativeRestartRequired: marker } };
    vi.mocked(WiFiProv.connect).mockRejectedValueOnce(Object.assign(Error('connect failed'), { code, ...data }));
    await f.page.selectBleDevice(device);
    f.callbacks.get('connectionState')!({ state: 'failed' });
    expect(f.page.nativeRestartRequired).toBe(required);
    expect(f.page.canOperate).toBe(!required);
    if (required) {
      expect(f.page.statusMessage).toContain('重新打开 App');
      expect(f.page.selectedDevice).toBeUndefined();
      await f.page.startOver(); await f.page.startBleScan(); await f.page.selectBleDevice(device);
      expect(WiFiProv.startBleScan).not.toHaveBeenCalled();
      expect(WiFiProv.selectDevice).toHaveBeenCalledOnce();
    }
    expect(WiFiProv.connect).toHaveBeenCalledOnce();
    expect(WiFiProv.scanWifiNetworks).not.toHaveBeenCalled();
  });

  it('keeps the process fence first reported by Android cleanup across cached reentry', async () => {
    vi.spyOn(Capacitor, 'getPlatform').mockReturnValue('android');
    const f = setup(), release = vi.fn();
    vi.mocked(bleScanner.acquireExclusive).mockResolvedValueOnce(release);
    await f.page.startBleScan();
    vi.mocked(WiFiProv.stopBleScan).mockRejectedValueOnce(Error('BLE_SCAN_CLOSE_FAILED'));
    vi.mocked(WiFiProv.clearState).mockRejectedValueOnce({
      code: 'WIFIPROV_CLOSE_UNCONFIRMED', data: { nativeRestartRequired: true },
    });
    f.page.ionViewWillLeave();
    await expect(f.page['releasePlugin']()).rejects.toThrow('BLE_SCAN_CLOSE_FAILED');
    await f.page.ionViewWillEnter();
    expect(f.page.nativeRestartRequired).toBe(true);
    expect(f.page.statusMessage).toContain('重新打开 App');
    await f.page.startOver(); await f.page.startBleScan();
    expect(f.page.canOperate).toBe(false);
    expect(release).not.toHaveBeenCalled();
    expect(WiFiProv.clearState).toHaveBeenCalledOnce();
    expect(WiFiProv.startBleScan).toHaveBeenCalledOnce();
  });

  it('reports an existing Android process fence on the first scan in a new view', async () => {
    vi.spyOn(Capacitor, 'getPlatform').mockReturnValue('android');
    const f = setup();
    vi.mocked(WiFiProv.startBleScan).mockRejectedValueOnce({
      code: 'WIFIPROV_SCOPE_QUARANTINED', data: { nativeRestartRequired: true },
    });
    await f.page.startBleScan();
    expect(f.page.nativeRestartRequired).toBe(true);
    expect(f.page.statusMessage).toContain('重新打开 App');
    await f.page.startBleScan();
    expect(WiFiProv.startBleScan).toHaveBeenCalledOnce();
  });

  it('retains the lease without forcing process restart for an unmarked Android stop timeout', async () => {
    vi.spyOn(Capacitor, 'getPlatform').mockReturnValue('android');
    const f = setup(), release = vi.fn();
    vi.mocked(bleScanner.acquireExclusive).mockResolvedValueOnce(release);
    await f.page.startBleScan();
    const waiting = { code: 'WIFIPROV_CLOSE_UNCONFIRMED' };
    vi.mocked(WiFiProv.stopBleScan).mockRejectedValueOnce(waiting);
    expect(await f.page.stopBleScan()).toBe(false);
    vi.mocked(WiFiProv.stopBleScan).mockRejectedValueOnce(waiting);
    vi.mocked(WiFiProv.clearState).mockRejectedValueOnce(waiting);
    f.page.ionViewWillLeave();
    await expect(f.page['releasePlugin']()).rejects.toThrow('BLE_SCAN_CLOSE_FAILED');
    await f.page.ionViewWillEnter();
    expect(f.page.nativeRestartRequired).toBe(false);
    expect(f.page.canOperate).toBe(false);
    expect(release).not.toHaveBeenCalled();
    expect(WiFiProv.clearState).toHaveBeenCalledOnce();
  });

  it.each(['permissions', 'scanning', 'softap'] as const)('ignores a late failed BLE connection during %s', async stage => {
    const f = setup();
    await f.page['bindPluginEvents']();
    vi.mocked(WiFiProv.connect).mockRejectedValueOnce({ code: 'WIFIPROV_PERMISSION_REQUIRED' });
    await f.page.selectBleDevice(device);
    expect(f.page.phase).toBe('error');
    const permission = deferred<Awaited<ReturnType<typeof WiFiProv.requestPermissions>>>();
    let pending: Promise<void> | undefined;
    if (stage === 'softap') f.page.setTransport('softap');
    else if (stage === 'scanning') await f.page.startBleScan();
    else {
      vi.mocked(WiFiProv.requestPermissions).mockReturnValueOnce(permission.promise);
      pending = f.page.startBleScan();
      await turn();
    }
    expect(f.page.phase).toBe(stage === 'softap' ? 'idle' : stage);
    const status = f.page.statusMessage;
    f.callbacks.get('connectionState')!({ state: 'failed', device: { ...device, connected: false } });
    if (stage === 'permissions') f.page.setTransport('softap');
    const observed = [f.page.phase, f.page.statusMessage, f.page.transport];
    permission.resolve({ bluetooth: 'granted', location: 'granted', nearbyWifi: 'granted' });
    await pending;
    expect(observed).toEqual([stage === 'softap' ? 'idle' : stage, status, stage === 'softap' ? 'softap' : 'ble']);
    expect(WiFiProv.startBleScan).toHaveBeenCalledTimes(stage === 'softap' ? 0 : 1);
    expect(WiFiProv.connect).toHaveBeenCalledOnce();
  });

  it.each(['disconnected', 'failed'] as const)('keeps a pending BLE connect exclusive after %s and retires its late success', async state => {
    const f = setup(), link = deferred<typeof device>();
    await f.page['bindPluginEvents']();
    vi.mocked(WiFiProv.connect).mockReturnValueOnce(link.promise);
    const pending = f.page.selectBleDevice(device); await turn();
    expect(WiFiProv.connect).toHaveBeenCalledOnce();
    f.callbacks.get('connectionState')!({ state, device: { ...device, connected: false } });
    f.page.setTransport('softap');
    expect(f.page.phase).toBe('connecting');
    expect(f.page.transport).toBe('ble');
    link.resolve({ ...device }); await pending; await turn();
    expect(f.page.sessionReady).toBe(false);
    expect(f.page.statusMessage).toContain('重新开始');
    expect(WiFiProv.scanWifiNetworks).not.toHaveBeenCalled();
    expect(WiFiProv.clearState).toHaveBeenCalledOnce();
    expect(WiFiProv.provision).not.toHaveBeenCalled();
    vi.mocked(WiFiProv.getCapabilities).mockResolvedValueOnce({ platform: 'android', softApProvisioning: true } as any);
    await f.page.startOver();
    expect(WiFiProv.connect).toHaveBeenCalledOnce();
    f.page.setTransport('softap');
    expect(f.page.transport).toBe('softap');
  });

  it('preserves the Android connect timeout quarantine when a bare disconnect arrives first', async () => {
    vi.spyOn(Capacitor, 'getPlatform').mockReturnValue('android');
    const f = setup(), link = deferred<typeof device>();
    await f.page['bindPluginEvents']();
    vi.mocked(WiFiProv.connect).mockReturnValueOnce(link.promise);
    const pending = f.page.selectBleDevice(device); await turn();
    f.callbacks.get('connectionState')!({ state: 'disconnected' });
    f.callbacks.get('error')!({ operation: 'connect', code: 'WIFIPROV_CONNECT_TIMEOUT' });
    expect(f.page.operationBusy).toBe(true);
    link.reject({ code: 'WIFIPROV_CONNECT_TIMEOUT' }); await pending;
    expect(f.page.nativeRestartRequired).toBe(true);
    expect(f.page.statusMessage).toContain('重新打开 App');
    expect(WiFiProv.scanWifiNetworks).not.toHaveBeenCalled();
  });

  it('ignores a previous device or transport disconnect while establishing the selected BLE session', async () => {
    const f = setup(), link = deferred<typeof device>();
    await f.page['bindPluginEvents']();
    vi.mocked(WiFiProv.connect).mockReturnValueOnce(link.promise);
    vi.mocked(WiFiProv.scanWifiNetworks).mockResolvedValueOnce({ networks: [network] });
    const pending = f.page.selectBleDevice(device); await turn();
    const event = f.callbacks.get('connectionState')!;
    event({ state: 'disconnected', device: { transport: 'ble', id: 'previous' } });
    event({ state: 'disconnected', device: { transport: 'softap' } });
    expect(f.page.phase).toBe('connecting');
    link.resolve({ ...device }); await pending;
    expect(f.page.sessionReady).toBe(true);
    expect(f.page.networks).toEqual([network]);
    expect(WiFiProv.scanWifiNetworks).toHaveBeenCalledOnce();
    expect(WiFiProv.clearState).not.toHaveBeenCalled();
  });

  it('holds a manual BLE retry through late events from a failed selection', async () => {
    const f = setup(), second = { ...device, id: 'second', connected: false };
    const selection = deferred<typeof second>();
    await f.page['bindPluginEvents']();
    vi.mocked(WiFiProv.connect).mockRejectedValueOnce({ code: 'WIFIPROV_SERVICE_REQUIRED' });
    await f.page.selectBleDevice(device);
    expect(f.page.canOperate).toBe(true);
    vi.mocked(WiFiProv.selectDevice).mockReturnValueOnce(selection.promise);
    vi.mocked(WiFiProv.connect).mockResolvedValueOnce({ ...second, connected: true });
    vi.mocked(WiFiProv.scanWifiNetworks).mockResolvedValueOnce({ networks: [] });
    const pending = f.page.selectBleDevice(second); await turn();
    f.callbacks.get('connectionState')!({ state: 'disconnected', device: { ...device, connected: false } });
    f.callbacks.get('error')!({ operation: 'connect', code: 'WIFIPROV_SERVICE_REQUIRED' });
    f.page.setTransport('softap');
    expect(f.page.phase).toBe('selecting');
    expect(f.page.transport).toBe('ble');
    selection.resolve(second); await pending;
    expect(f.page.selectedDevice?.id).toBe(second.id);
    expect(f.page.sessionReady).toBe(true);
    expect(WiFiProv.scanWifiNetworks).toHaveBeenCalledOnce();
    expect(WiFiProv.provision).not.toHaveBeenCalled();
  });

  it('does not infer an Android process quarantine for an uncertain iOS BLE scan', async () => {
    vi.spyOn(Capacitor, 'getPlatform').mockReturnValue('ios');
    const f = setup(); connected(f.page);
    vi.mocked(WiFiProv.scanWifiNetworks).mockRejectedValueOnce(Object.assign(Error('lost scan'), { code: 'PROVISIONING_RESULT_UNKNOWN' }));
    await f.page.scanWifiNetworks();
    expect(f.page.canOperate).toBe(false);
    expect(f.page.nativeRestartRequired).toBe(false);
    expect(f.page.statusMessage).toContain('手动重新开始');
  });

  it('retains manual SSID fallback for the explicit settled native scan failure', async () => {
    vi.spyOn(Capacitor, 'getPlatform').mockReturnValue('android');
    const f = setup(); connected(f.page);
    vi.mocked(WiFiProv.scanWifiNetworks).mockRejectedValueOnce(Object.assign(Error('Synthetic settled failure'), { code: 'WIFIPROV_SCAN_FAILED' }));
    await f.page.scanWifiNetworks();
    expect(f.page.canOperate).toBe(true); expect(f.page.canProvision).toBe(true);
    expect(f.page.statusMessage).toContain('手动输入 SSID');
    expect(f.identity).not.toHaveBeenCalled();
  });

  it.each(['resolved', 'rejected'] as const)('keeps native-stop open until the Android stop promise is %s', async outcome => {
    const f = setup(), stop = deferred<void>();
    await (f.page as any).bindPluginEvents();
    await f.page.startBleScan();
    vi.mocked(WiFiProv.stopBleScan).mockImplementationOnce(() => {
      // WiFiProvDiscovery maps an expected cancellation to scanCompleted.
      // The bridge emits stopped before resolving its own stop acknowledgement.
      f.callbacks.get('bleScanState')!({ state: 'completed' });
      if (outcome === 'resolved') f.callbacks.get('bleScanState')!({ state: 'stopped' });
      return stop.promise;
    });
    const work = f.page.stopBleScan(); await turn();
    const pending = f.page.scanFeedback.events.at(-1);
    await vi.advanceTimersByTimeAsync(40);
    if (outcome === 'resolved') stop.resolve();
    else stop.reject(Error('BLE_SCAN_CLOSE_FAILED'));
    expect(await work).toBe(outcome === 'resolved');
    expect(pending).toMatchObject({ phase: 'native-stop', outcome: 'enter' });
    expect(f.page.scanFeedback.events.at(-1)).toMatchObject({
      phase: 'native-stop', elapsedMs: 40,
      ...(outcome === 'resolved' ? { outcome: 'stopped' } : { outcome: 'failure', code: 'BLE_SCAN_CLOSE_FAILED' }),
    });
    expect(f.page.canOperate).toBe(outcome === 'resolved');
    expect(WiFiProv.stopBleScan).toHaveBeenCalledOnce();
  });

  it('selects after normal discovery completion without cancelling selection or the following WiFi scan', async () => {
    const f = setup(), scan = deferred<any>();
    await (f.page as any).bindPluginEvents();
    vi.mocked(WiFiProv.scanWifiNetworks).mockReturnValueOnce(scan.promise);
    vi.mocked(WiFiProv.stopBleScan).mockImplementationOnce(async () => {
      // Exact public result of the already-sealed host expectedCancel branch.
      f.callbacks.get('bleScanState')!({ state: 'completed' });
    });
    const selection = f.page.selectBleDevice(device); await turn();
    expect(WiFiProv.selectDevice).toHaveBeenCalledOnce(); expect(WiFiProv.connect).toHaveBeenCalledOnce();
    expect(f.page.phase).toBe('ready'); expect(f.page.sessionReady).toBe(true);
    expect(f.page.scanningNetworks).toBe(true); expect(f.page.canProvision).toBe(false);
    scan.resolve({ networks: [network] }); await selection;
    expect(f.page.phase).toBe('ready'); expect(f.page.networks).toEqual([network]);
    expect(f.identity).not.toHaveBeenCalled();
  });

  it.each(['list', 'uncertain-error'] as const)('retired %s cannot clear or poison a successor WiFi scan', async outcome => {
    const f = setup(), first = deferred<any>(), next = deferred<any>(); connected(f.page);
    vi.mocked(WiFiProv.scanWifiNetworks).mockReturnValueOnce(first.promise).mockReturnValueOnce(next.promise);
    const old = f.page.scanWifiNetworks(); await turn(); f.page.ionViewWillLeave();
    await (f.page as any).releasePlugin();
    // Only initialization ports are suppressed; the real restart/generation/close path runs.
    vi.spyOn(f.page as any, 'preparePage').mockResolvedValue(undefined);
    await f.page.ionViewWillEnter(); connected(f.page);
    const current = f.page.scanWifiNetworks(); await turn();
    if (outcome === 'list') first.resolve({ networks: [{ ...network, ssid: 'retired-network' }] });
    else first.reject(Object.assign(Error('Synthetic late uncertainty'), { code: 'WIFIPROV_RPC_TIMEOUT' }));
    await old;
    expect(f.page.networks).toEqual([]); expect(f.page.scanningNetworks).toBe(true);
    expect(f.page.canOperate).toBe(true); expect(f.page.canProvision).toBe(false);
    next.resolve({ networks: [network] }); await current;
    expect(f.page.networks).toEqual([network]); expect(f.page.canProvision).toBe(true);
    expect(f.identity).not.toHaveBeenCalled();
  });
});
