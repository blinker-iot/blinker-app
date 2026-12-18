import '@angular/compiler';
import { Capacitor } from '@capacitor/core';
import { BehaviorSubject, Subject } from 'rxjs';
import { WiFiProv } from 'capacitor-wifiprov';
import { environment } from '../../../environments/environment';
import { localCapabilities } from '../../../environments/deployment';
import { API } from '../../configs/api.config';
import { BlinkerConfigOperation } from '../../core/device-v2/provisioning/esp32-wifiprov';
import { Esp32ProvisionPage } from './esp32-provision.page';

// Keep the page, original-card coordinator and secure-store state transitions
// together. The plugin, native storage and network are fixture-only ports.
const records = vi.hoisted(() => new Map<string, string>());
vi.mock('@aparajita/capacitor-secure-storage', () => ({ SecureStorage: {
  keys: async () => [...records.keys()],
  getItem: async (key: string) => records.get(key) ?? null,
  setItem: async (key: string, value: string) => { records.set(key, value); },
  removeItem: async (key: string) => { records.delete(key); },
} }));
vi.mock('capacitor-wifiprov', () => ({ WiFiProv: {
  getCapabilities: vi.fn(), addListener: vi.fn(), stopBleScan: vi.fn(), clearState: vi.fn(),
  startBleScan: vi.fn(), selectDevice: vi.fn(), connect: vi.fn(), scanWifiNetworks: vi.fn(), provision: vi.fn(),
} }));

const id = 'device_11111111-1111-4111-8111-111111111111';
const other = 'device_22222222-2222-4222-8222-222222222222';
const context = { logicalDeviceId: id, credentialVersion: 3, locator: 'AQEBAQEBAQEBAQEBAQEBAQ' };
const peripheral = { id: 'AA:BB:CC:DD:EE:FF', name: 'BLINKER_FIXTURE', transport: 'ble' as const };
const pop = 'synthetic-pop';
const deployment = environment.deployment;
const previous = Object.getOwnPropertyDescriptor(environment, 'cloudPhoneBleTaskCarrier');
const pages: Esp32ProvisionPage[] = [];
const stored = () => JSON.parse([...records.values()][0]);

function setup(target = id) {
  const card = { ...context, state: 'active', deviceType: 'diy', cloudEnabled: true,
    config: { mode: 'bbp2', isShared: false, disabled: false } };
  const data = { auth: { uuid: 'qa-owner' }, user: {}, sessionEpoch: 1, authDataChanged: new Subject<void>(),
    device: { dict: { [id]: card } }, getDevice: (key: string) => key === id ? card : undefined };
  const visibility = { active: new BehaviorSubject(true) };
  const events: string[] = [];
  const management = {
    readDeviceContextV2: vi.fn(async () => ({ ...context })),
    resolveDeviceInstanceV2: vi.fn(async (_instance: Uint8Array, product: string) =>
      ({ status: 200, data: { device: product === 'cloud' ? card : null } })),
    getDirectAdminV2: vi.fn().mockResolvedValue(null),
    originalAdminV2: vi.fn(async (_context: unknown, _instance: unknown, registration?: unknown) => {
      events.push(registration ? 'register' : 'check');
    }),
    revealDeviceKeyV2: vi.fn(async () => ({ status: 200, data: { ...context,
      deviceKey: 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8' } })),
    registerDirectAdminV2: vi.fn(), resetDirectAdminV2: vi.fn(), rotateDeviceKeyV2: vi.fn(),
    createDeviceKeyV2: vi.fn(), createDeviceForWiFiProvInstallV2: vi.fn(), deleteDeviceV2: vi.fn(),
  };
  const params: Record<string, string> = { mode: 'original-admin', logicalDeviceId: target,
    preferredTransport: 'softap', verifySwitch: '1' };
  const page = new Esp32ProvisionPage({ run: (cb: () => void) => cb() } as any, { detectChanges: vi.fn() } as any,
    { create: vi.fn() } as any, management as any, {} as any, data as any, {} as any,
    { snapshot: { queryParamMap: { get: (name: string) => params[name] ?? null } } } as any,
    {} as any, {} as any, visibility as any);
  pages.push(page);
  const internal = page as any;
  vi.spyOn(internal, 'restoreNetwork').mockImplementation(() => undefined);
  vi.spyOn(internal, 'assertProvisioningCloudNetwork').mockResolvedValue(undefined);
  const completion = vi.spyOn(internal, 'confirmCompletion').mockResolvedValue(undefined);
  const rekey = vi.spyOn(internal, 'provisionRekeyPilot').mockResolvedValue(undefined);
  const generic = vi.spyOn(internal, 'adminCoordinator');
  internal.allocationStore = { load: vi.fn().mockResolvedValue(undefined), prepare: vi.fn() };
  const radio = { flags: 2, loseAck: false };
  const request = vi.fn(async (_endpoint: string, payload: Uint8Array) => {
    if (payload[1] === BlinkerConfigOperation.GetInfo) {
      const info = new Uint8Array(24);
      info.set([2, BlinkerConfigOperation.GetInfo, 0, radio.flags]);
      info.fill(5, 4, 20);
      if (radio.flags & 4) info[23] = 1;
      return info;
    }
    if (payload[1] !== BlinkerConfigOperation.Bootstrap) throw Error('UNEXPECTED_DEVICE_WRITE');
    events.push('bootstrap-' + stored().originalAdmin);
    if (radio.loseAck) throw Error('synthetic-lost-response');
    return Uint8Array.of(2, BlinkerConfigOperation.Bootstrap, 0);
  });
  internal.rawProvisioningTransport = { request };
  vi.mocked(WiFiProv.provision).mockImplementation(async () => {
    events.push('wifi-' + stored().state);
    return { success: true } as any;
  });
  const ready = async () => {
    await page.ngOnInit();
    page.provisioningPoP = pop;
    await page.selectBleDevice(peripheral);
    page.ssid = 'Synthetic-Lab';
    page.password = 'fixture-only';
    expect(page.phase).toBe('ready');
    expect(page.canProvision).toBe(true);
  };
  const noFallback = () => {
    for (const method of [rekey, generic, management.registerDirectAdminV2, management.resetDirectAdminV2,
      management.rotateDeviceKeyV2, management.createDeviceKeyV2, management.createDeviceForWiFiProvInstallV2,
      management.deleteDeviceV2, internal.allocationStore.prepare]) expect(method).not.toHaveBeenCalled();
  };
  return { page, card, data, management, ready, request, radio, events, noFallback, completion };
}

beforeEach(() => {
  vi.resetAllMocks();
  records.clear();
  environment.deployment = localCapabilities;
  Object.defineProperty(environment, 'cloudPhoneBleTaskCarrier', { configurable: true, enumerable: true, value: {
    contract: 'admin-ble-tasks/3', sealed: true, bindings: [{ authority: API.BASE_URL, accountId: 'qa-owner',
      deviceId: id, authorityOperation: 1, snapshotBudget: { maxTargets: 4, maxRecords: 4 } }],
  } });
  vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(true);
  vi.mocked(WiFiProv.addListener).mockResolvedValue({ remove: vi.fn(async () => undefined) });
  vi.mocked(WiFiProv.getCapabilities).mockResolvedValue({} as any);
  vi.mocked(WiFiProv.stopBleScan).mockResolvedValue(undefined);
  vi.mocked(WiFiProv.clearState).mockResolvedValue(undefined);
  vi.mocked(WiFiProv.selectDevice).mockResolvedValue({ ...peripheral, connected: false, security: 1, capabilities: [] });
  vi.mocked(WiFiProv.connect).mockResolvedValue({ ...peripheral, connected: true, security: 1, capabilities: [] });
  vi.mocked(WiFiProv.scanWifiNetworks).mockResolvedValue({ networks: [] });
});

afterEach(async () => {
  for (const page of pages.splice(0)) {
    page.ngOnDestroy();
    await (page as any).releasePlugin();
  }
  vi.restoreAllMocks();
  records.clear();
  environment.deployment = deployment;
  if (previous) Object.defineProperty(environment, 'cloudPhoneBleTaskCarrier', previous);
  else Reflect.deleteProperty(environment, 'cloudPhoneBleTaskCarrier');
});

describe('existing-card Bluetooth administration through the provisioning page', () => {
  it('opens read-only, ignores switch hints and requires Security 1 and a PoP before selecting', async () => {
    const f = setup();
    expect(f.page.canOperate).toBe(false);
    await f.page.ngOnInit();
    expect(f.page.originalAdmin).toBe(true);
    expect(f.page.verifySwitch).toBe(false);
    expect(f.page.requiresBlePoP).toBe(true);
    expect(f.page.usesRekeyPilot).toBe(false);
    expect(f.management.readDeviceContextV2).toHaveBeenCalledExactlyOnceWith(id, expect.any(AbortSignal));
    expect(WiFiProv.startBleScan).not.toHaveBeenCalled();
    f.page.setTransport('softap');
    await f.page.connectSoftAp();
    expect(f.page.transport).toBe('ble');
    for (const invalid of ['', ' ', 'a'.repeat(65)]) {
      f.page.provisioningPoP = invalid;
      await f.page.selectBleDevice(peripheral);
      expect(f.page.provisioningPoPError).not.toBe('');
    }
    expect(WiFiProv.selectDevice).not.toHaveBeenCalled();
    f.page.provisioningPoP = pop;
    await f.page.selectBleDevice(peripheral);
    expect(WiFiProv.selectDevice).toHaveBeenCalledExactlyOnceWith({ id: peripheral.id, security: 1, pop });
    expect(WiFiProv.connect).toHaveBeenCalledExactlyOnceWith({ softApPassword: undefined, pop });
    expect(f.request).not.toHaveBeenCalled();
    expect(f.management.originalAdminV2).not.toHaveBeenCalled();
    expect(f.management.revealDeviceKeyV2).not.toHaveBeenCalled();
    expect(WiFiProv.provision).not.toHaveBeenCalled();
    f.noFallback();
  });

  it.each(['wrong-id', 'shared', 'unselected', 'context-changed'])('rejects %s before native selection', async reason => {
    const f = setup(reason === 'wrong-id' ? other : id);
    if (reason === 'shared') f.card.config.isShared = true;
    if (reason === 'unselected') Reflect.deleteProperty(environment, 'cloudPhoneBleTaskCarrier');
    if (reason === 'context-changed') f.management.readDeviceContextV2.mockResolvedValue({ ...context, logicalDeviceId: other });
    await f.page.ngOnInit();
    expect(f.page.canOperate).toBe(false);
    expect(f.management.readDeviceContextV2).toHaveBeenCalledTimes(reason === 'context-changed' ? 1 : 0);
    f.page.provisioningPoP = pop;
    await f.page.selectBleDevice(peripheral);
    expect(WiFiProv.selectDevice).not.toHaveBeenCalled();
    expect(f.request).not.toHaveBeenCalled();
    expect(WiFiProv.provision).not.toHaveBeenCalled();
    f.noFallback();
  });

  it('cannot use cached user data instead of authenticated account identity', async () => {
    const f = setup();
    f.data.user = { id: f.data.auth.uuid };
    f.data.auth.uuid = '';
    await f.page.ngOnInit();
    expect(f.page.canOperate).toBe(false);
    expect(f.management.readDeviceContextV2).not.toHaveBeenCalled();
    f.noFallback();
  });

  it('keeps identity installation independent of the Wi-Fi submission', async () => {
    const f = setup(); await f.ready();
    await (f.page as any).installBlinkerIdentity();
    expect(f.events).toEqual(['check', 'register', 'bootstrap-dispatched']);
    expect(stored()).toMatchObject({ logicalDeviceId: id, version: 5, source: 'wifiprov', state: 'active',
      cloudContext: { credentialVersion: context.credentialVersion, locator: context.locator } });
    expect(WiFiProv.provision).not.toHaveBeenCalled();
    f.noFallback();
  });

  it('submits the requested Wi-Fi once after an acknowledged original-card Bootstrap', async () => {
    const f = setup(); await f.ready();
    await Promise.all([f.page.provision(), f.page.provision()]);
    expect(f.events).toEqual(['check', 'register', 'bootstrap-dispatched', 'wifi-active']);
    expect(WiFiProv.provision).toHaveBeenCalledExactlyOnceWith({ ssid: 'Synthetic-Lab', password: 'fixture-only' });
    expect(f.completion).toHaveBeenCalledExactlyOnceWith('confirmed', expect.any(Number));
    expect(f.page.provisioningPoP).toBe('');
    f.noFallback();
  });

  it.each(['denied', 'lost-ack'])('retires the spent PoP session after %s without replaying a request', async reason => {
    const f = setup(); await f.ready();
    if (reason === 'denied') f.management.originalAdminV2.mockRejectedValueOnce(Error('FIRST_ADMIN_FORBIDDEN'));
    else f.radio.loseAck = true;
    const lateError = vi.mocked(WiFiProv.addListener).mock.calls.find(call => String(call[0]) === 'error')![1];
    await f.page.provision();
    const notice = f.page.statusMessage, saved = [...records], reads = f.request.mock.calls.length;
    const events = [...f.events], scans = vi.mocked(WiFiProv.scanWifiNetworks).mock.calls.length;
    expect(notice).toContain(reason === 'denied' ? '试点' : '待核对');
    expect(f.page.provisioningPoP).toBe('');
    expect(f.page.canProvision).toBe(false);
    expect(f.page.sessionReady).toBe(false);
    expect(f.page.canOperate).toBe(false);
    expect(WiFiProv.clearState).toHaveBeenCalledOnce();
    // The old controls and a queued native error cannot replace the original notice.
    await f.page.provision();
    await f.page.scanWifiNetworks();
    await f.page.toggleBleScan();
    lateError({ operation: 'sendData', message: 'late-error' } as never);
    expect(f.page.statusMessage).toBe(notice);
    expect(f.request).toHaveBeenCalledTimes(reads);
    expect(WiFiProv.scanWifiNetworks).toHaveBeenCalledTimes(scans);

    await f.page.startOver();
    expect(f.page.phase).toBe('idle');
    expect(f.page.canOperate).toBe(true);
    expect(f.management.readDeviceContextV2).toHaveBeenCalledTimes(2);
    expect(WiFiProv.startBleScan).not.toHaveBeenCalled();
    expect(WiFiProv.connect).toHaveBeenCalledOnce();
    await f.page.selectBleDevice(peripheral);
    expect(f.page.provisioningPoPError).not.toBe('');
    expect(WiFiProv.selectDevice).toHaveBeenCalledOnce();
    f.page.provisioningPoP = pop;
    await f.page.selectBleDevice(peripheral);
    expect(f.page.phase).toBe('ready');
    expect(WiFiProv.connect).toHaveBeenCalledTimes(2);
    expect(f.events).toEqual(events);
    expect([...records]).toEqual(saved);
    expect(WiFiProv.provision).not.toHaveBeenCalled();
    if (reason === 'lost-ack') {
      // Even an explicit second tap on the new session cannot repeat an uncertain Bootstrap.
      const adminCalls = f.management.originalAdminV2.mock.calls.length;
      await f.page.provision();
      expect(f.page.statusMessage).toContain('待核对');
      expect(f.management.originalAdminV2).toHaveBeenCalledTimes(adminCalls);
      expect(f.events).toEqual(events);
      expect([...records]).toEqual(saved);
      expect(WiFiProv.provision).not.toHaveBeenCalled();
    }
    f.noFallback();
  });

  it('preserves the uncertain result if native close fails and retries closure on explicit restart', async () => {
    const f = setup(); await f.ready();
    f.radio.loseAck = true;
    vi.mocked(WiFiProv.clearState).mockRejectedValueOnce(Error('synthetic-close-failed'));
    await f.page.provision();
    expect(f.page.statusMessage).toContain('待核对');
    expect(f.page.statusMessage).toContain('关闭尚未确认');
    expect(f.page.statusMessage).not.toContain('synthetic');
    expect(f.page.canOperate).toBe(false);
    expect(f.page.canProvision).toBe(false);
    expect(WiFiProv.clearState).toHaveBeenCalledOnce();
    expect(stored()).toMatchObject({ state: 'pending', originalAdmin: 'dispatched' });
    const saved = [...records];
    await f.page.startOver();
    expect(WiFiProv.clearState).toHaveBeenCalledTimes(2);
    expect(f.page.canOperate).toBe(true);
    expect(f.page.sessionReady).toBe(false);
    expect([...records]).toEqual(saved);
    expect(f.events).toEqual(['check', 'register', 'bootstrap-dispatched']);
    expect(WiFiProv.provision).not.toHaveBeenCalled();
    f.noFallback();
  });

  it.each(['existing-root', 'denied', 'lost-ack', 'owner-revoked'])('does not fall back after %s', async reason => {
    const f = setup(); await f.ready();
    if (reason === 'existing-root') f.radio.flags = 7;
    if (reason === 'denied') f.management.originalAdminV2.mockRejectedValueOnce(Error('FIRST_ADMIN_FORBIDDEN'));
    if (reason === 'lost-ack') f.radio.loseAck = true;
    if (reason === 'owner-revoked') f.management.originalAdminV2.mockImplementationOnce(async () => {
      f.card.config.isShared = true;
    });
    await f.page.provision();
    expect(f.page.phase).toBe('error');
    expect(f.page.provisioningPoP).toBe('');
    if (reason === 'lost-ack') {
      expect(f.events).toEqual(['check', 'register', 'bootstrap-dispatched']);
      expect(stored()).toMatchObject({ version: 8, state: 'pending', originalAdmin: 'dispatched' });
      expect(f.page.statusMessage).toContain('待核对');
      expect(f.page.statusMessage).not.toContain('synthetic-lost-response');
    } else {
      expect(records.size).toBe(0);
      expect(f.management.revealDeviceKeyV2).not.toHaveBeenCalled();
    }
    expect(WiFiProv.provision).not.toHaveBeenCalled();
    expect(f.completion).not.toHaveBeenCalled();
    f.noFallback();
  });
});
