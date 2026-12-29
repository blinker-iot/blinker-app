import '@angular/compiler';
import { Capacitor } from '@capacitor/core';
import { BehaviorSubject, Subject } from 'rxjs';
import { WiFiProv } from 'capacitor-wifiprov';
import { base64UrlEncode } from '../../core/device-v2/ble-direct/wire';
import type { BleControllerCredential } from '../../core/device-v2/ble-direct/credential-store';
import { BlinkerConfigOperation } from '../../core/device-v2/provisioning/esp32-wifiprov';
import type { WiFiProvAllocationRecord } from '../../core/device-v2/provisioning/wifiprov-allocation';
import { WIFI_PROV_COMPLETION_WINDOW_MS } from '../../core/device-v2/provisioning/wifiprov-completion';
import { createWiFiProvUnknownCheckpoint, WIFI_PROV_UNKNOWN_TTL_MS } from '../../core/device-v2/provisioning/wifiprov-unknown-checkpoint';
import { GatewayHttpError } from '../../core/model/response.model';
import { newDeviceOffer } from '../../core/services/first-device-guide';
import { Esp32ProvisionPage } from './esp32-provision.page';

vi.mock('capacitor-wifiprov', () => ({ WiFiProv: {
  requestPermissions: vi.fn(), getCapabilities: vi.fn(), addListener: vi.fn(), stopBleScan: vi.fn(),
  discoverNearbySoftAp: vi.fn(),
  clearState: vi.fn(), createDevice: vi.fn(), connect: vi.fn(), getDeviceInfo: vi.fn(), scanWifiNetworks: vi.fn(),
  sendCustomData: vi.fn(), readBlinkerConfigInfo: vi.fn(), bootstrapBlinkerAccess: vi.fn(), provisionBlinkerWifi: vi.fn(),
  provisionBlinkerWifiOnly: vi.fn(), provision: vi.fn(), resetWifi: vi.fn(), getProvisioningNetworkState: vi.fn(), getInternetState: vi.fn(),
} }));

const sessions = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222',
  '33333333-3333-4333-8333-333333333333'];
const capabilities = { platform: 'android', softApProvisioning: true, softApSystemConnectedReadOnly: true,
  softApSystemConnectedConfigInfoRead: true, softApSystemConnectedFirstInstall: true };
const permissions = { bluetooth: 'granted', location: 'granted', nearbyWifi: 'granted' } as const;
const context = { logicalDeviceId: 'device_11111111-1111-4111-8111-111111111111', credentialVersion: 1,
  locator: 'AQEBAQEBAQEBAQEBAQEBAQ' };
const deviceKey = 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8';
const pop = 'explicit fixture PoP';
const pages: Esp32ProvisionPage[] = [], pendingWork: Promise<unknown>[] = [];
const turn = async () => { for (let i = 0; i < 200; i++) await Promise.resolve(); };
const owner = (session: string) => ({ kind: 'isolated-softap' as const, version: 1 as const, session });
const encoded = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
const rawInfo = (flags = 2, epoch = 0, instance = 1) => {
  const bytes = new Uint8Array(24); bytes.set([2, BlinkerConfigOperation.GetInfo, 0, flags]); bytes.fill(instance, 4, 20);
  new DataView(bytes.buffer).setUint32(20, epoch, false); return bytes;
};
const ack = (session: string, bytes = Uint8Array.of(2, BlinkerConfigOperation.Bootstrap, 0)) => ({
  base64: encoded(bytes), localOwner: owner(session),
});
const unavailableCloud = () => ({ device: { ...context, state: 'active', cloudEnabled: true }, observation: {
  kind: 'unavailable', observedAt: Date.now(), deviceInstanceId: null, issuedAt: null, stateUpdatedAt: null,
} }) as any;
function deferred<T>() {
  let resolve!: (value: T) => void;
  return { promise: new Promise<T>(done => { resolve = done; }), resolve: (value: T) => resolve(value) };
}
function tracked<T>(work: Promise<T>): Promise<T> { pendingWork.push(work.catch(() => undefined)); return work; }

async function setup(persistence: { record?: WiFiProvAllocationRecord } = {}, originalCard = false) {
  const visibility = { active: new BehaviorSubject(true), transitions: new Subject<any>() };
  const data = { auth: { uuid: 'fixture-owner' }, sessionEpoch: 1, authDataChanged: new Subject<void>(), getDevice: vi.fn() };
  const management = {
    ...(originalCard ? { readDeviceContextV2: vi.fn(async () => ({ ...context })) } : {}),
    resolveDeviceInstanceV2: vi.fn(async () => ({ status: 200, data: { device: null } })),
    createDeviceKeyV2: vi.fn(async () => ({ status: 201,
      data: { device: { ...context, state: 'active', deviceType: 'diy' } } })),
    revealDeviceKeyV2: vi.fn(async () => ({ status: 200, data: { ...context, deviceKey } })),
    registerDirectAdminV2: vi.fn(async (logicalDeviceId: string, controller: Uint8Array) => ({
      logicalDeviceId, controllerId: base64UrlEncode(controller), accessEpoch: 1, credentialVersion: 1,
    })),
    getDirectAdminV2: vi.fn(), resetDirectAdminV2: vi.fn(), rotateDeviceKeyV2: vi.fn(),
    enableDeviceCloudV2: vi.fn(), deleteDeviceV2: vi.fn(), readDeviceStateV2: vi.fn(),
    readProvisioningCloudV2: vi.fn(async () => ({ device: { ...context, state: 'active', cloudEnabled: true },
      observation: { kind: 'online', observedAt: Date.now(), deviceInstanceId: base64UrlEncode(new Uint8Array(16).fill(1)),
        issuedAt: Date.now(), stateUpdatedAt: Date.now() } })),
  };
  const user = { getAllInfo: vi.fn(async () => false) }, nav = { navigateRoot: vi.fn() };
  const page = new Esp32ProvisionPage({ run: (work: () => void) => work() } as any,
    { detectChanges: vi.fn() } as any, { create: vi.fn(async () => ({ present: vi.fn() })) } as any,
    management as any, user as any, data as any, { startDirectHandoff: vi.fn() } as any,
    { snapshot: { queryParamMap: { get: (key: string) => !originalCard ? null
      : key === 'mode' ? 'reconfigure' : key === 'logicalDeviceId' ? context.logicalDeviceId : null } } } as any,
    nav as any, {} as any, visibility as any);
  Object.defineProperty(page, 'nativeSupported', { value: true }); pages.push(page);
  page.transport = 'softap'; page.deviceName = 'BLINKER_FIXTURE';

  // Only durable/native/network boundaries are doubled. Page, stages, allocation,
  // Admin, fresh-root checks and the fixed first-install port remain production code.
  const prepared = { requestId: 'wifiprov-first-install-fixture', name: 'Fixture device' };
  const store = {
    load: vi.fn(async () => persistence.record),
    listUnknown: vi.fn(async () => []),
    saveUnknown: vi.fn(async (instance: Uint8Array, identity: typeof context, attemptedAt: number) => {
      if (!persistence.record?.context) throw Error('Missing fixture allocation');
      const record = persistence.record = {
        ...persistence.record, wifiUnknown: createWiFiProvUnknownCheckpoint(attemptedAt),
      };
      return { requestId: record.requestId, name: record.name, context: { ...identity },
        deviceInstanceId: instance.slice(), checkpoint: record.wifiUnknown, availability: 'available' as const };
    }),
    clearUnknown: vi.fn(),
    prepare: vi.fn(async () => persistence.record ??= { ...prepared }),
    prepareNew: vi.fn(async (_instance: Uint8Array, _name: string, mode?: WiFiProvAllocationRecord['wifiProvCreate']) => {
      if (persistence.record) throw Error('Existing fixture intent');
      return persistence.record = { ...prepared, ...(mode ? { wifiProvCreate: mode } : {}) };
    }),
    bind: vi.fn(async (_instance: Uint8Array, _requestId: string, value: typeof context) => {
      persistence.record = { ...persistence.record!, context: { ...value } };
    }),
    complete: vi.fn(async () => { persistence.record = undefined; }), findDevice: vi.fn(),
  };
  (page as any).allocationStore = store;
  const credentials = { load: vi.fn(async () => undefined as any),
    inspectForProvisioning: vi.fn(async () => ({ hasAny: false, hasUnconfirmed: false })), findWiFiProv: vi.fn(),
    save: vi.fn(async (_credential: BleControllerCredential) => undefined), remove: vi.fn() };
  (page as any).controllerCredentials = credentials;
  const model = { selected: undefined as any, created: 0, flags: 2, epoch: 0, instance: 1 };
  vi.mocked(WiFiProv.createDevice).mockImplementation(async options => {
    const session = originalCard ? [sessions[2], '44444444-4444-4444-8444-444444444444'][model.created++]
      : sessions[Math.min(model.created++, sessions.length - 1)];
    return model.selected = { name: options.name, transport: 'softap' as const, security: 1 as const, connected: false,
      capabilities: [], localOwner: owner(session) };
  });
  vi.mocked(WiFiProv.connect).mockImplementation(async () => model.selected = { ...model.selected, connected: true });
  vi.mocked(WiFiProv.getDeviceInfo).mockImplementation(async () => model.selected);
  vi.mocked(WiFiProv.readBlinkerConfigInfo).mockImplementation(async () => ({
    base64: encoded(rawInfo(model.flags, model.epoch, model.instance)), localOwner: model.selected.localOwner,
  }));
  vi.mocked(WiFiProv.bootstrapBlinkerAccess).mockImplementation(async () => ack(model.selected.localOwner.session));
  vi.mocked(WiFiProv.provisionBlinkerWifi).mockImplementation(async () => ({ success: true, localOwner: model.selected.localOwner }));
  await page.ngOnInit(); page.blinkerDeviceName = prepared.name;
  const state = () => (page as any).softApStages?.state as string | undefined;
  const connect = async () => {
    page.provisioningPoP = pop;
    if (originalCard) await page.connectWifiReconfigureSoftAp();
    else await page.connectFirstInstallSoftAp();
    page.ssid = 'fixture-target'; page.password = 'fixture-target-password'; page.blinkerDeviceName = prepared.name;
  };
  const toLocal = async () => {
    const work = tracked(page.provision()); await turn(); expect(state()).toBe('await-cloud');
    page.continueHandoff();
    // Original Admin fingerprinting deliberately uses native WebCrypto.
    await vi.waitFor(() => expect(state()).toBe('await-local'));
    return { work, resume: async () => { page.continueHandoff(); await turn(); } };
  };
  return { page, visibility, data, management, credentials, store, prepared, model, user, nav, state, connect, toLocal,
    record: () => persistence.record };
}

function guideDirectory(source: Awaited<ReturnType<typeof setup>>['data']) {
  Object.assign(source.auth, { accessToken: 'offline-fixture' });
  const id = context.logicalDeviceId;
  const card = { deviceName: id, config: { mode: 'bbp2', isShared: false } };
  const data = Object.assign(source, { device: { list: [] as string[], dict: { [id]: card } } });
  return { list: data.device.list, offered: () => newDeviceOffer(data as any, id, card as any)?.current() === true };
}

function noGenericWrites() {
  expect(WiFiProv.sendCustomData).not.toHaveBeenCalled(); expect(WiFiProv.provision).not.toHaveBeenCalled();
  expect(WiFiProv.resetWifi).not.toHaveBeenCalled();
}

beforeEach(() => {
  vi.resetAllMocks(); vi.useFakeTimers(); vi.spyOn(Capacitor, 'getPlatform').mockReturnValue('android');
  vi.mocked(WiFiProv.getCapabilities).mockResolvedValue(capabilities as any);
  vi.mocked(WiFiProv.requestPermissions).mockResolvedValue(permissions);
  vi.mocked(WiFiProv.addListener).mockResolvedValue({ remove: vi.fn(async () => undefined) });
  vi.mocked(WiFiProv.stopBleScan).mockResolvedValue(undefined); vi.mocked(WiFiProv.clearState).mockResolvedValue(undefined);
  vi.mocked(WiFiProv.scanWifiNetworks).mockResolvedValue({ networks: [{ ssid: 'fixture-target', rssi: -50, security: 1 }] });
  vi.mocked(WiFiProv.getProvisioningNetworkState).mockResolvedValue({ softApAttempted: false });
  vi.mocked(WiFiProv.getInternetState).mockResolvedValue({ processUnbound: true, internet: true, validated: true, ready: true });
});
afterEach(async () => {
  for (const page of pages.splice(0)) page.ngOnDestroy();
  await turn(); await Promise.allSettled(pendingWork.splice(0));
  vi.clearAllTimers(); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals();
});

describe('sealed ordinary BLE first-install page boundary', () => {
  async function sealed(loseCreate: boolean | Error = false) {
    vi.stubGlobal('localStorage', { getItem: (key: string) => key === 'service-region' ? 'Development' : null });
    const f = await setup(), trace: string[] = [];
    const page = f.page as any;
    vi.spyOn(f.page, 'sealedFirstInstallReady', 'get').mockReturnValue(true);
    page.transport = 'ble'; page.selectedDevice = { name: 'BLINKER_FIXTURE', transport: 'ble', security: 1, connected: true };
    page.provisioningPoP = pop;
    const prepared = { version: 1, deviceInstanceId: base64UrlEncode(new Uint8Array(16).fill(1)),
      requestId: `wifiprov-${'1'.repeat(32)}`, nameDigest: 'a'.repeat(64), phase: 'prepared' };
    let checkpoint: any;
    const set = (phase: string, other = {}) => { trace.push(phase); checkpoint = { ...checkpoint, ...other, phase }; return checkpoint; };
    Object.assign(f.store, {
      sealedInstallationsAvailable: true,
      loadSealedInstallation: vi.fn(async () => checkpoint), listSealedInstallations: vi.fn(async () => checkpoint ? [checkpoint] : []),
      prepareSealedInstallation: vi.fn(async () => set('prepared', prepared)),
      markSealedCreateDispatched: vi.fn(async (_instance, _id, recipientPublicKey) => set('create-dispatched', { recipientPublicKey })),
      bindSealedInstallation: vi.fn(async (_instance, _id, value) => set('card-confirmed', { context: value })),
      markSealedBootstrapDispatched: vi.fn(async () => set('bootstrap-dispatched')),
      markSealedBootstrapAccepted: vi.fn(async () => set('bootstrap-accepted')),
    });
    const create = vi.fn(async (_name, _request, _instance, beforeDispatch) => {
      await beforeDispatch(base64UrlEncode(new Uint8Array(32).fill(2)));
      trace.push('http-create');
      if (loseCreate instanceof Error) throw loseCreate;
      if (loseCreate) throw Error('lost response');
      return { ...context, deviceKey };
    });
    const read = vi.fn(async () => ({ state: 'created', device: context }));
    Object.assign(f.management, { createDeviceForWiFiProvInstallV2: create, readWiFiProvInstallationStatusV2: read });
    vi.mocked(WiFiProv.sendCustomData).mockImplementation(async options => {
      const op = atob(options.data)[1].charCodeAt(0);
      if (op === BlinkerConfigOperation.GetInfo) {
        const base64 = encoded(rawInfo());
        return { base64, data: base64, encoding: 'base64' as const };
      }
      expect(op).toBe(BlinkerConfigOperation.Bootstrap); expect(checkpoint.phase).toBe('bootstrap-dispatched');
      trace.push('bootstrap');
      const base64 = encoded(Uint8Array.of(2, BlinkerConfigOperation.Bootstrap, 0));
      return { base64, data: base64, encoding: 'base64' as const };
    });
    return { ...f, internal: page, create, read, trace, checkpoint: () => checkpoint };
  }

  it('retains a sealed first-add guide across a racing directory but waits for this id to be online', async () => {
    const f = await sealed();
    const directory = guideDirectory(f.data);
    const install = f.create.getMockImplementation()!;
    f.create.mockImplementationOnce(async (...args) => {
      const response = await install(...args);
      directory.list.push(context.logicalDeviceId);
      return response;
    });
    await f.internal.installBlinkerIdentity();
    expect(directory.offered()).toBe(false);
    f.internal.confirmNewDeviceGuide('different');
    expect(directory.offered()).toBe(false);
    f.internal.confirmNewDeviceGuide(context.logicalDeviceId);
    expect(directory.offered()).toBe(true);
    expect(f.internal.confirmNewDeviceGuide).toBeUndefined();
  });

  it('keeps both dispatch fences ahead of their sends and never calls the legacy create or reveal', async () => {
    const f = await sealed();
    await f.internal.installBlinkerIdentity();
    expect(f.trace).toEqual(['prepared', 'create-dispatched', 'http-create', 'card-confirmed', 'bootstrap-dispatched', 'bootstrap', 'bootstrap-accepted']);
    expect(f.internal.allocation.deviceKey).toBe('');
    expect(f.management.createDeviceKeyV2).not.toHaveBeenCalled();
    expect(f.management.revealDeviceKeyV2).not.toHaveBeenCalled();
  });

  it('leaves no sealed request behind on the second phone after a pending warning', async () => {
    const f = await sealed();
    f.management.resolveDeviceInstanceV2.mockResolvedValue({ status: 200,
      data: { device: null, wifiProvCreate: 'instance-v1', wifiProvPending: 'wifi' } } as any);
    await expect(f.internal.installBlinkerIdentity()).rejects.toThrow('原手机');
    expect(f.trace).toEqual([]);
    expect(f.create).not.toHaveBeenCalled();
    expect(f.checkpoint()).toBeUndefined();
  });

  it('preserves a dispatched sealed request when the server reports a pending BLE enrollment', async () => {
    const f = await sealed(new GatewayHttpError({ httpStatus: 409, code: 'WIFIPROV_BLE_PENDING', message: 'private details' }));
    f.page.ssid = 'fixture-target'; f.page.password = 'fixture-target-password';
    expect(f.page.canProvision).toBe(true);
    await f.page.provision();
    expect(f.page.statusMessage).toContain('原手机');
    expect(f.page.statusMessage).toContain('蓝牙添加尚未完成');
    expect(f.page.statusMessage).not.toContain('private details');
    expect(f.checkpoint().phase).toBe('create-dispatched');
    expect(f.create).toHaveBeenCalledOnce();
    expect(f.management.createDeviceKeyV2).not.toHaveBeenCalled();
    expect(f.management.revealDeviceKeyV2).not.toHaveBeenCalled();
    expect(f.trace).not.toContain('bootstrap');
    expect(WiFiProv.provision).not.toHaveBeenCalled();
  });

  it('fences a lost response even after the pilot switch is off and manually reads only its original record', async () => {
    const f = await sealed(true);
    await expect(f.internal.installBlinkerIdentity()).rejects.toThrow('lost response');
    expect(f.checkpoint().phase).toBe('create-dispatched');
    vi.spyOn(f.page, 'sealedFirstInstallReady', 'get').mockReturnValue(false);
    await expect(f.internal.installBlinkerIdentity()).rejects.toThrow('WIFIPROV_SEALED_INSTALLATION_PENDING');
    f.internal.selectedDevice = undefined;
    await f.internal.loadSealedRecoveries();
    expect(f.read).not.toHaveBeenCalled();
    await f.page.checkSealedInstallation(f.page.sealedRecoveries[0]);
    expect(f.read).toHaveBeenCalledTimes(1);
    expect(f.page.sealedRecoveryMessage).toContain('原设备卡已创建');
    expect(f.create).toHaveBeenCalledTimes(1);
    expect(f.management.createDeviceKeyV2).not.toHaveBeenCalled();
    expect(f.management.revealDeviceKeyV2).not.toHaveBeenCalled();
    expect(f.trace).not.toContain('bootstrap');
    expect(WiFiProv.provision).not.toHaveBeenCalled();
  });
});

describe('AR-4n explicit first-install Page on the original identity/stage chain', () => {
  async function unknownWiFi() {
    const f = await setup(); await f.connect(); const local = await f.toLocal();
    // The new operation performs one bounded automatic confirmation phase.
    // An unavailable read ends it; subsequent recovery remains explicitly one-shot.
    f.management.readProvisioningCloudV2.mockResolvedValueOnce(unavailableCloud());
    vi.mocked(WiFiProv.provisionBlinkerWifi).mockRejectedValueOnce(Object.assign(Error('transport ended'), { code: 'PROVISIONING_RESULT_UNKNOWN' }));
    await local.resume(); await local.work; await turn(); return f;
  }

  it('AR-4t persists only a real typed UNKNOWN with its original time, instance and CAS', async () => {
    const f = await unknownWiFi();
    expect(f.store.saveUnknown).toHaveBeenCalledOnce();
    const [instance, identity, attemptedAt] = f.store.saveUnknown.mock.calls[0];
    expect(instance).toEqual(new Uint8Array(16).fill(1)); expect(identity).toEqual(context);
    expect(f.record()?.wifiUnknown?.attemptedAt).toBe(attemptedAt);
    expect(f.page.wifiCheckpointState).toBe('saved'); expect(f.store.complete).not.toHaveBeenCalled();
    expect(f.page.unknownRecoveries).toHaveLength(1); expect(f.management.readProvisioningCloudV2).toHaveBeenCalledOnce();
    expect(f.page.completion).toMatchObject({ officialReceipt: 'unknown', cloud: 'unavailable', outcome: 'unconfirmed' });
    await f.page.checkUnknownWiFiCloud(); expect(f.page.wifiCloudState).toBe('online');
    expect(f.management.readProvisioningCloudV2).toHaveBeenCalledTimes(2);
    expect(f.record()?.wifiUnknown?.status).toBe('unknown'); expect(f.store.saveUnknown).toHaveBeenCalledOnce();
    expect(f.store.complete).not.toHaveBeenCalled(); noGenericWrites();
  });

  it('AR-4t a successful typed terminal creates no UNKNOWN checkpoint even when final Cloud is cancelled', async () => {
    const f = await setup(); await f.connect(); const local = await f.toLocal(), late = deferred<any>();
    f.management.readProvisioningCloudV2.mockReturnValueOnce(late.promise);
    await local.resume(); expect(f.page.completion).toMatchObject({ officialReceipt: 'confirmed', cloud: 'checking' });
    f.visibility.active.next(false); await local.work;
    late.resolve({}); await turn();
    expect(f.store.saveUnknown).not.toHaveBeenCalled(); expect(f.record()?.wifiUnknown).toBeUndefined();
    expect(f.page.wifiReceiptUnknown).toBe(false); expect(f.management.readProvisioningCloudV2).toHaveBeenCalledOnce(); noGenericWrites();
  });

  it('AR-4t uncertain checkpoint storage preserves in-memory UNKNOWN without save or WiFi retries', async () => {
    const f = await setup(); await f.connect(); const local = await f.toLocal();
    f.store.saveUnknown.mockRejectedValueOnce(Error('Storage unavailable'));
    f.management.readProvisioningCloudV2.mockResolvedValueOnce(unavailableCloud());
    vi.mocked(WiFiProv.provisionBlinkerWifi).mockRejectedValueOnce(Object.assign(Error('unknown'), { code: 'PROVISIONING_RESULT_UNKNOWN' }));
    await local.resume(); await local.work; await turn();
    expect(f.page.wifiReceiptUnknown).toBe(true); expect(f.page.wifiCheckpointState).toBe('unconfirmed');
    expect(f.store.saveUnknown).toHaveBeenCalledOnce(); expect(f.record()?.wifiUnknown).toBeUndefined();
    f.visibility.active.next(false); f.visibility.active.next(true); await turn();
    expect(f.store.saveUnknown).toHaveBeenCalledOnce(); expect(WiFiProv.provisionBlinkerWifi).toHaveBeenCalledOnce();
    expect(f.management.readProvisioningCloudV2).toHaveBeenCalledOnce(); noGenericWrites();
  });

  it('offers explicit recovery after the initial UNKNOWN confirmation; online never rewrites WiFi or completes its journal', async () => {
    const f = await unknownWiFi();
    expect(f.page.provisioningPoP).toBe(''); expect((f.page as any).softApSpec).toBeUndefined();
    expect(f.page.wifiReceiptUnknown).toBe(true); expect(f.page.result).toBeUndefined(); expect(f.page.phase).toBe('error');
    expect(f.management.readProvisioningCloudV2).toHaveBeenCalledOnce();
    await f.page.startOver(); await f.page.provision();
    expect(WiFiProv.createDevice).toHaveBeenCalledTimes(2); expect(WiFiProv.provisionBlinkerWifi).toHaveBeenCalledOnce();
    await f.page.checkUnknownWiFiCloud();
    expect(f.page.wifiCloudState).toBe('online'); expect(f.page.wifiReceiptUnknown).toBe(true);
    expect(f.page.result).toBeUndefined(); expect(f.page.phase).toBe('success');
    expect(f.page.completion).toMatchObject({ officialReceipt: 'unknown', cloud: 'online', outcome: 'ready' });
    expect(f.management.readProvisioningCloudV2).toHaveBeenCalledTimes(2);
    expect(f.store.complete).not.toHaveBeenCalled(); expect(f.user.getAllInfo).not.toHaveBeenCalled();
    expect(f.nav.navigateRoot).not.toHaveBeenCalled();
    await f.page.openUnknownWiFiDevice();
    expect(f.nav.navigateRoot).toHaveBeenCalledExactlyOnceWith(`/device/${context.logicalDeviceId}`);
    expect(WiFiProv.provisionBlinkerWifi).toHaveBeenCalledOnce(); noGenericWrites();
  });

  it.each(['background', 'leave'] as const)('offers a fresh read after %s instead of a dead open button on a cloud-only confirmation', async reason => {
    const f = await unknownWiFi();
    await f.page.checkCompletionCloud();
    expect(f.page.canOpenCompletion).toBe(true);
    const reads = f.management.readProvisioningCloudV2.mock.calls.length;
    if (reason === 'background') f.visibility.active.next(false); else f.page.ionViewWillLeave();
    await turn();
    if (reason === 'background') f.visibility.active.next(true); else await f.page.ionViewWillEnter();
    await turn();
    expect(f.page.completion).toMatchObject({ officialReceipt: 'unknown', cloud: 'unconfirmed', reason: 'cancelled' });
    expect(f.page.canOpenCompletion).toBe(false);
    expect(f.page.canCheckCompletion).toBe(true);
    expect(f.page.canReturnToDeviceList).toBe(true);
    expect(f.management.readProvisioningCloudV2).toHaveBeenCalledTimes(reads);
    await f.page.checkCompletionCloud();
    expect(f.management.readProvisioningCloudV2).toHaveBeenCalledTimes(reads + 1);
    expect(f.page.canOpenCompletion).toBe(true);
    await f.page.openCompletionDevice();
    expect(f.nav.navigateRoot).toHaveBeenCalledExactlyOnceWith(`/device/${context.logicalDeviceId}`);
    expect(f.page.wifiReceiptUnknown).toBe(true);
    expect(WiFiProv.provisionBlinkerWifi).toHaveBeenCalledOnce();
    expect(f.store.complete).not.toHaveBeenCalled(); noGenericWrites();
  });

  it('keeps an older recovery hint from replacing a confirmed SoftAP result after a background round trip', async () => {
    const f = await setup();
    const previous = { requestId: 'wifiprov-' + '3'.repeat(32), name: 'Previous device',
      deviceInstanceId: new Uint8Array(16).fill(3), checkpoint: createWiFiProvUnknownCheckpoint(Date.now() - 1000),
      context: { ...context, logicalDeviceId: 'device_33333333-3333-4333-8333-333333333333' }, availability: 'available' as const };
    await f.connect(); f.page.unknownRecoveries = [previous];
    const local = await f.toLocal(); await local.resume(); await local.work;
    const result = f.page.completion;
    expect(result).toMatchObject({ officialReceipt: 'confirmed', cloud: 'online' });
    f.visibility.active.next(false); await turn(); f.visibility.active.next(true); await turn();
    expect(f.page.sessionReady).toBe(false);
    expect(f.page.unknownRecoveries).toEqual([previous]);
    const reads = f.store.load.mock.calls.length;
    await f.page.recoverUnknownWiFi(previous);
    expect(f.page.completion).toBe(result);
    expect(f.page.wifiReceiptUnknown).toBe(false);
    expect(f.page.canRecoverUnknown(previous)).toBe(false);
    expect(f.store.load).toHaveBeenCalledTimes(reads); expect(f.store.clearUnknown).not.toHaveBeenCalled();
    expect(f.management.readProvisioningCloudV2).toHaveBeenCalledOnce();
    expect(WiFiProv.provisionBlinkerWifi).toHaveBeenCalledOnce(); noGenericWrites();
  });

  it('can leave an online result after the original SoftAP checkpoint expires without any further device action', async () => {
    const f = await unknownWiFi();
    await f.page.checkCompletionCloud();
    expect(f.page.canOpenCompletion).toBe(true);
    const reads = f.management.readProvisioningCloudV2.mock.calls.length;
    vi.setSystemTime(Date.now() + WIFI_PROV_UNKNOWN_TTL_MS);
    expect(f.page.canOpenCompletion).toBe(false); expect(f.page.canCheckCompletion).toBe(false);
    await f.page.openCompletionDevice(); await f.page.checkCompletionCloud();
    expect(f.nav.navigateRoot).not.toHaveBeenCalled();
    await f.page.returnToDeviceList();
    expect(f.nav.navigateRoot).toHaveBeenCalledExactlyOnceWith('/home/device');
    expect(f.management.readProvisioningCloudV2).toHaveBeenCalledTimes(reads);
    expect(f.page.wifiReceiptUnknown).toBe(true);
    expect(WiFiProv.provisionBlinkerWifi).toHaveBeenCalledOnce();
    expect(f.store.complete).not.toHaveBeenCalled(); noGenericWrites();
  });

  it('shows failed navigation on a cloud-only confirmation without retrying any write', async () => {
    const f = await unknownWiFi();
    await f.page.checkCompletionCloud();
    f.nav.navigateRoot.mockResolvedValueOnce(false);
    await f.page.openCompletionDevice();
    expect(f.page.completionActionMessage).toContain('暂无法打开设备页面');
    expect(f.page.wifiReceiptUnknown).toBe(true);
    expect(f.page.canOpenCompletion).toBe(true);
    expect(WiFiProv.provisionBlinkerWifi).toHaveBeenCalledOnce();
    expect(f.store.complete).not.toHaveBeenCalled();
  });

  it('does not query on a ready snapshot before the real owner-death promise resolves', async () => {
    const f = await setup(); await f.connect(); const local = await f.toLocal(), death = deferred<void>();
    vi.mocked(WiFiProv.clearState).mockReturnValueOnce(death.promise);
    vi.mocked(WiFiProv.provisionBlinkerWifi).mockRejectedValueOnce(Object.assign(Error('unknown'), { code: 'PROVISIONING_RESULT_UNKNOWN' }));
    await local.resume(); await turn();
    expect(f.page.completion).toMatchObject({ officialReceipt: 'unknown', cloud: 'checking' });
    await f.page.checkUnknownWiFiCloud(); // No overlapping recovery while the operation is still confirming.
    expect(f.management.readProvisioningCloudV2).not.toHaveBeenCalled();
    death.resolve(); await local.work; expect(f.management.readProvisioningCloudV2).toHaveBeenCalledOnce();
    expect(f.page.completion).toMatchObject({ officialReceipt: 'unknown', outcome: 'ready' });
  });

  it('cancels read-only coordination on background, returns without automatic work, and preserves UNKNOWN', async () => {
    const f = await unknownWiFi(), late = deferred<any>();
    const initialReads = f.management.readProvisioningCloudV2.mock.calls.length;
    f.management.readProvisioningCloudV2.mockReturnValueOnce(late.promise);
    const read = f.page.checkUnknownWiFiCloud(); await turn(); expect(f.management.readProvisioningCloudV2).toHaveBeenCalledTimes(initialReads + 1);
    f.visibility.active.next(false); await read;
    late.resolve({}); f.visibility.active.next(true); await turn();
    f.page.ionViewWillLeave(); await f.page.ionViewWillEnter();
    expect(f.page.wifiReceiptUnknown).toBe(true); expect(f.page.wifiCloudState).toBe('idle');
    expect(f.management.readProvisioningCloudV2).toHaveBeenCalledTimes(initialReads + 1); expect(WiFiProv.createDevice).toHaveBeenCalledTimes(2);
    expect(WiFiProv.provisionBlinkerWifi).toHaveBeenCalledOnce(); expect(f.store.complete).not.toHaveBeenCalled(); noGenericWrites();
  });

  it.each(['background', 'leave'] as const)('AR-4r submitted WiFi checkpoint survives %s without accepting a late success', async reason => {
    const f = await setup(); await f.connect(); const local = await f.toLocal(), late = deferred<any>();
    vi.mocked(WiFiProv.provisionBlinkerWifi).mockReturnValueOnce(late.promise);
    await local.resume(); expect(WiFiProv.provisionBlinkerWifi).toHaveBeenCalledOnce();
    expect(f.record()?.context).toEqual(context); expect(f.credentials.save).toHaveBeenCalled();
    if (reason === 'background') f.visibility.active.next(false); else f.page.ionViewWillLeave();
    await local.work; await turn();
    expect(f.page.wifiReceiptUnknown).toBe(true); expect(f.page.result).toBeUndefined();
    late.resolve({ success: true, localOwner: owner(sessions[1]) }); await turn();
    if (reason === 'background') f.visibility.active.next(true); else await f.page.ionViewWillEnter();
    await turn(); await f.page.startOver(); await f.page.provision();
    expect(f.page.wifiReceiptUnknown).toBe(true); expect(f.page.wifiCloudState).toBe('idle');
    expect(f.page.result).toBeUndefined(); expect(f.page.phase).toBe('error');
    expect(WiFiProv.createDevice).toHaveBeenCalledTimes(2); expect(WiFiProv.provisionBlinkerWifi).toHaveBeenCalledOnce();
    expect(f.management.readProvisioningCloudV2).not.toHaveBeenCalled(); expect(f.store.complete).not.toHaveBeenCalled();
    expect(f.nav.navigateRoot).not.toHaveBeenCalled(); expect(f.user.getAllInfo).not.toHaveBeenCalled();
    await f.page.checkUnknownWiFiCloud();
    expect(f.page.wifiCloudState).toBe('online'); expect(f.page.wifiReceiptUnknown).toBe(true);
    expect(f.management.readProvisioningCloudV2).toHaveBeenCalledOnce(); expect(f.store.complete).not.toHaveBeenCalled();
    expect(f.nav.navigateRoot).not.toHaveBeenCalled(); noGenericWrites();
  });

  it('AR-4r submitted WiFi checkpoint is discarded on account change without clearing its durable intent', async () => {
    const f = await setup(); await f.connect(); const local = await f.toLocal(), late = deferred<any>();
    vi.mocked(WiFiProv.provisionBlinkerWifi).mockReturnValueOnce(late.promise);
    await local.resume(); expect(WiFiProv.provisionBlinkerWifi).toHaveBeenCalledOnce();
    f.visibility.active.next(false); await local.work; await turn(); expect(f.page.wifiReceiptUnknown).toBe(true);
    const durable = f.record(); expect(durable?.context).toEqual(context);
    f.data.auth = { uuid: 'another-owner' }; f.data.sessionEpoch++; f.data.authDataChanged.next(); await turn();
    late.resolve({ success: true, localOwner: owner(sessions[1]) }); f.visibility.active.next(true); await turn();
    expect(f.page.wifiReceiptUnknown).toBe(false); expect(f.record()).toBe(durable);
    expect(f.store.complete).not.toHaveBeenCalled(); expect(f.credentials.remove).not.toHaveBeenCalled();
    expect(f.management.readProvisioningCloudV2).not.toHaveBeenCalled(); expect(f.nav.navigateRoot).not.toHaveBeenCalled();
    expect(WiFiProv.provisionBlinkerWifi).toHaveBeenCalledOnce(); noGenericWrites();
  });

  it('AR-4r confirmed WiFi checkpoint cannot become UNKNOWN while final Cloud confirmation is waiting', async () => {
    const f = await setup(); await f.connect(); const local = await f.toLocal(), late = deferred<any>();
    f.management.readProvisioningCloudV2.mockReturnValueOnce(late.promise);
    await local.resume();
    expect(WiFiProv.provisionBlinkerWifi).toHaveBeenCalledOnce(); expect(f.page.result).toEqual({ success: true });
    expect(f.page.completion).toMatchObject({ officialReceipt: 'confirmed', cloud: 'checking' });
    f.visibility.active.next(false); await local.work; await turn();
    late.resolve({}); await turn();
    expect(f.page.wifiReceiptUnknown).toBe(false);
    f.visibility.active.next(true); await turn();
    expect(f.page.wifiReceiptUnknown).toBe(false); expect(f.page.wifiCloudState).toBe('idle');
    expect(f.management.readProvisioningCloudV2).toHaveBeenCalledOnce(); expect(f.store.complete).not.toHaveBeenCalled();
    expect(WiFiProv.createDevice).toHaveBeenCalledTimes(2); expect(WiFiProv.provisionBlinkerWifi).toHaveBeenCalledOnce();
    expect(f.nav.navigateRoot).not.toHaveBeenCalled(); noGenericWrites();
  });

  it('does not turn a failed read or account change into retry, navigation or confirmed WiFi', async () => {
    const f = await unknownWiFi(); f.management.readProvisioningCloudV2.mockRejectedValueOnce(Error('offline'));
    const initialReads = f.management.readProvisioningCloudV2.mock.calls.length;
    await f.page.checkUnknownWiFiCloud(); expect(f.page.wifiCloudState).toBe('error');
    expect(f.page.wifiReceiptUnknown).toBe(true); expect(f.page.result).toBeUndefined();
    f.data.auth = { uuid: 'another-owner' }; f.data.sessionEpoch++; f.data.authDataChanged.next(); await turn();
    expect(f.page.wifiReceiptUnknown).toBe(false); expect(f.nav.navigateRoot).not.toHaveBeenCalled();
    expect(f.store.complete).not.toHaveBeenCalled(); expect(f.management.readProvisioningCloudV2).toHaveBeenCalledTimes(initialReads + 1); noGenericWrites();
  });

  it('does not infer a PoP or accept missing/false/malformed native first-install capability', async () => {
    const empty = await setup();
    expect(empty.page.provisioningPoP).toBe(''); expect(empty.page.provisioningPoPVisible).toBe(false);
    empty.page.provisioningPoP = ' \t'; await empty.page.connectFirstInstallSoftAp();
    expect(WiFiProv.createDevice).not.toHaveBeenCalled(); expect(empty.management.createDeviceKeyV2).not.toHaveBeenCalled();
    for (const value of [undefined, false, 'true']) {
      const f = await setup(); f.page.capabilities = { ...capabilities, softApSystemConnectedFirstInstall: value } as any;
      f.page.provisioningPoP = pop; expect(f.page.canUseFirstInstall).toBe(false); await f.page.connectFirstInstallSoftAp();
      expect(WiFiProv.createDevice).not.toHaveBeenCalled(); expect(f.management.createDeviceKeyV2).not.toHaveBeenCalled();
      expect(f.management.registerDirectAdminV2).not.toHaveBeenCalled();
    }
    noGenericWrites(); expect(WiFiProv.bootstrapBlinkerAccess).not.toHaveBeenCalled(); expect(WiFiProv.provisionBlinkerWifi).not.toHaveBeenCalled();
  });

  it.each(['unsupported', 'SOFTAP_DISCOVERY_LOCATION_DISABLED', 'SOFTAP_DISCOVERY_PERMISSION_REQUIRED', 'SOFTAP_DISCOVERY_CANCELLED'])(
    'keeps explicit manual first-install reachable after hotspot discovery %s', async code => {
      vi.mocked(WiFiProv.getCapabilities).mockResolvedValue({ ...capabilities,
        ...(code === 'unsupported' ? {} : { softApNearbyDiscovery: true }) } as any);
      const f = await setup();
      f.page.ssid = 'fixture-target'; f.page.password = 'fixture-target-password';
      vi.mocked(WiFiProv.discoverNearbySoftAp).mockRejectedValueOnce({ code });
      await f.page.discoverNearbySoftAp();
      expect(WiFiProv.discoverNearbySoftAp).toHaveBeenCalledTimes(code === 'unsupported' ? 0 : 1);
      expect(f.page.phase).toBe('idle'); expect(f.page.operationBusy).toBe(false);
      expect(f.page.canUseFirstInstall).toBe(true);
      expect(WiFiProv.requestPermissions).not.toHaveBeenCalled();
      expect(WiFiProv.createDevice).not.toHaveBeenCalled();

      f.page.editSoftApName('BLINKER_AAAAAAAAAAAA');
      expect(f.page.ssid).toBe('fixture-target'); expect(f.page.password).toBe('fixture-target-password');
      f.page.provisioningPoP = pop;
      await f.page.connectFirstInstallSoftAp();
      expect(f.page.phase).toBe('ready'); expect(f.page.firstInstallSoftAp).toBe(true);
      // Discovery permission failure is not a connection grant: the explicit
      // manual request still obtains the normal, matching native permissions.
      expect(WiFiProv.requestPermissions).toHaveBeenCalledExactlyOnceWith({ transport: 'softap', softApConnectionMode: 'system-connected' });
      expect(WiFiProv.createDevice).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        name: 'BLINKER_AAAAAAAAAAAA', pop, softApPurpose: 'blinker-first-install',
      }));
      expect(WiFiProv.connect).toHaveBeenCalledOnce();
      expect(WiFiProv.bootstrapBlinkerAccess).not.toHaveBeenCalled();
      expect(WiFiProv.provisionBlinkerWifi).not.toHaveBeenCalled();

      const local = await f.toLocal(); await local.resume(); await local.work; await turn();
      expect(WiFiProv.bootstrapBlinkerAccess).toHaveBeenCalledOnce();
      expect(WiFiProv.provisionBlinkerWifi).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        ssid: 'fixture-target', password: 'fixture-target-password',
      }));
      expect(f.page.completion).toMatchObject({ officialReceipt: 'confirmed' });
      noGenericWrites();
    });

  it('does not turn hotspot discovery fallback into a manual connection permission grant', async () => {
    vi.mocked(WiFiProv.getCapabilities).mockResolvedValue({ ...capabilities, softApNearbyDiscovery: true } as any);
    const f = await setup();
    vi.mocked(WiFiProv.discoverNearbySoftAp).mockRejectedValueOnce({ code: 'SOFTAP_DISCOVERY_LOCATION_DISABLED' });
    await f.page.discoverNearbySoftAp();
    f.page.editSoftApName('BLINKER_AAAAAAAAAAAA'); f.page.provisioningPoP = pop;
    vi.mocked(WiFiProv.requestPermissions).mockResolvedValueOnce({ ...permissions, location: 'denied' });
    await f.page.connectFirstInstallSoftAp(); await turn();
    expect(f.page.phase).toBe('error'); expect(f.page.statusMessage).toContain('权限');
    expect(WiFiProv.requestPermissions).toHaveBeenCalledExactlyOnceWith({ transport: 'softap', softApConnectionMode: 'system-connected' });
    expect(WiFiProv.createDevice).not.toHaveBeenCalled(); expect(WiFiProv.connect).not.toHaveBeenCalled();
    expect(f.management.createDeviceKeyV2).not.toHaveBeenCalled();
    expect(WiFiProv.bootstrapBlinkerAccess).not.toHaveBeenCalled(); expect(WiFiProv.provisionBlinkerWifi).not.toHaveBeenCalled();
    noGenericWrites();
  });

  it('explains an isolated Android location denial and accepts only a fresh manual attempt after settings', async () => {
    const f = await setup();
    f.page.editSoftApName('BLINKER_AAAAAAAAAAAA');
    f.page.provisioningPoP = 'previous-code';
    vi.mocked(WiFiProv.requestPermissions).mockResolvedValueOnce({ ...permissions, location: 'denied' });
    await f.page.connectFirstInstallSoftAp(); await turn();
    expect(f.page.statusMessage).toContain('精确位置');
    expect(f.page.statusMessage).toContain('配网码');
    expect(f.page.provisioningPoP).toBe('');
    f.visibility.active.next(false); await turn(); f.visibility.active.next(true); await turn();
    expect(f.page.restartPending).toBe(false);
    await f.page.startOver();
    expect(f.page.deviceName).toBe('BLINKER_AAAAAAAAAAAA');
    expect(f.page.provisioningPoP).toBe('');
    expect(WiFiProv.requestPermissions).toHaveBeenCalledOnce();
    expect(WiFiProv.createDevice).not.toHaveBeenCalled();
    await f.connect();
    expect(WiFiProv.createDevice).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      name: 'BLINKER_AAAAAAAAAAAA', pop, softApPurpose: 'blinker-first-install',
    }));
    expect(f.page.sessionReady).toBe(true);
    expect(f.management.createDeviceKeyV2).not.toHaveBeenCalled();
    expect(WiFiProv.provisionBlinkerWifi).not.toHaveBeenCalled();
    noGenericWrites();
  });

  it('accepts a new PoP only on an explicit first-install click after the idle WLAN round trip', async () => {
    const f = await setup();
    f.page.provisioningPoP = 'previous-code';
    f.page.provisioningPoPVisible = true;
    f.visibility.active.next(false);
    await turn();
    expect(f.page.provisioningPoP).toBe('');
    expect(f.page.provisioningPoPVisible).toBe(false);
    expect(WiFiProv.getCapabilities).toHaveBeenCalledTimes(1);
    f.visibility.active.next(true);
    await turn();
    expect(f.page.phase).toBe('idle');
    expect(f.page.canOperate).toBe(true);
    expect(WiFiProv.requestPermissions).not.toHaveBeenCalled();
    expect(WiFiProv.createDevice).not.toHaveBeenCalled();
    expect(WiFiProv.connect).not.toHaveBeenCalled();
    expect(WiFiProv.scanWifiNetworks).not.toHaveBeenCalled();
    await f.connect();
    expect(f.page.phase).toBe('ready');
    expect(WiFiProv.createDevice).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      name: 'BLINKER_FIXTURE', pop, softApPurpose: 'blinker-first-install',
    }));
    expect(WiFiProv.connect).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ pop, softApConnectionMode: 'system-connected' }));
    expect(f.management.createDeviceKeyV2).not.toHaveBeenCalled();
    expect(WiFiProv.bootstrapBlinkerAccess).not.toHaveBeenCalled();
    expect(WiFiProv.provisionBlinkerWifi).not.toHaveBeenCalled();
    noGenericWrites();
  });

  it.each(['change device', 'failed connect'])('restores the idle form on the next WLAN trip after %s and explicit restart', async reason => {
    vi.mocked(WiFiProv.getCapabilities).mockResolvedValue({ ...capabilities, softApNearbyDiscovery: true } as any);
    const f = await setup();
    if (reason === 'failed connect') vi.mocked(WiFiProv.connect).mockRejectedValueOnce({ code: 'WIFIPROV_SYSTEM_WIFI_UNVERIFIED' });
    await f.connect(); await turn();
    expect(f.page.phase).toBe(reason === 'failed connect' ? 'error' : 'ready');
    await f.page.startOver();
    expect(f.page.canDiscoverNearbySoftAp).toBe(true);
    f.page.editSoftApName('BLINKER_0123456789AB');
    f.page.provisioningPoP = 'new sample';
    f.visibility.active.next(false); await turn();
    f.visibility.active.next(true); await turn();
    expect(f.page.phase).toBe('idle');
    expect(f.page.canDiscoverNearbySoftAp).toBe(true);
    expect(f.page.deviceName).toBe('BLINKER_0123456789AB');
    expect(f.page.provisioningPoP).toBe('');
    expect(f.page.sessionReady).toBe(false);
    expect(WiFiProv.createDevice).toHaveBeenCalledOnce();
    expect(WiFiProv.connect).toHaveBeenCalledOnce();
    expect(WiFiProv.scanWifiNetworks).toHaveBeenCalledTimes(reason === 'failed connect' ? 0 : 1);
    expect(f.management.resolveDeviceInstanceV2).not.toHaveBeenCalled();
    expect(WiFiProv.bootstrapBlinkerAccess).not.toHaveBeenCalled();
    expect(WiFiProv.provisionBlinkerWifi).not.toHaveBeenCalled();
    noGenericWrites();
  });

  async function pauseHandoffTwice(stage: 'cloud' | 'local') {
    const f = await setup(); await f.connect();
    const work = tracked(f.page.provision()); await turn();
    expect(f.page.handoffWaiting).toBe('cloud');
    if (stage === 'local') {
      f.page.continueHandoff();
      await vi.waitFor(() => expect(f.page.handoffWaiting).toBe('local'));
    }
    for (const sequence of [1, 4]) {
      f.visibility.transitions.next({ reason: 'pause', sequence });
      f.visibility.active.next(false);
      f.visibility.transitions.next({ reason: 'stop', sequence: sequence + 1 });
      await work; await turn();
      f.visibility.transitions.next({ reason: 'resume', sequence: sequence + 2 });
      f.visibility.active.next(true); await turn();
    }
    expect(f.page.deviceName).toBe('BLINKER_FIXTURE');
    expect(f.page.provisioningPoP).toBe('');
    expect(f.page.canOperate).toBe(false);
    expect(WiFiProv.createDevice).toHaveBeenCalledOnce();
    expect(WiFiProv.bootstrapBlinkerAccess).not.toHaveBeenCalled();
    expect(WiFiProv.provisionBlinkerWifi).not.toHaveBeenCalled();
    return f;
  }

  it.each(['cloud', 'local'] as const)('rejects a different instance on the same hotspot after two Settings trips at %s', async stage => {
    const f = await pauseHandoffTwice(stage);
    const record = f.record();
    await f.page.startOver(); await f.connect();
    expect(f.page.sessionReady).toBe(true);
    f.model.instance = 2;
    const reads = vi.mocked(WiFiProv.readBlinkerConfigInfo).mock.calls.length;
    const retry = tracked(f.page.provision()); await turn();
    expect(WiFiProv.readBlinkerConfigInfo).toHaveBeenCalledTimes(reads + 1);
    expect(f.state()).toBe('cancelled');
    await retry;
    expect(f.page.phase).toBe('error');
    expect(f.page.handoffWaiting).toBeUndefined();
    expect(f.record()).toBe(record);
    expect(f.management.createDeviceKeyV2).toHaveBeenCalledTimes(stage === 'cloud' ? 0 : 1);
    expect(WiFiProv.bootstrapBlinkerAccess).not.toHaveBeenCalled();
    expect(WiFiProv.provisionBlinkerWifi).not.toHaveBeenCalled();
    noGenericWrites();
  });

  it('allows one fresh first install for the same instance after two Settings trips', async () => {
    const f = await pauseHandoffTwice('cloud');
    await f.page.startOver(); await f.connect();
    const local = await f.toLocal();
    expect((f.page as any).suspendedHandoff).toBeUndefined();
    await local.resume(); await local.work;
    expect(f.management.createDeviceKeyV2).toHaveBeenCalledOnce();
    expect(WiFiProv.bootstrapBlinkerAccess).toHaveBeenCalledOnce();
    expect(WiFiProv.provisionBlinkerWifi).toHaveBeenCalledOnce();
    expect(f.page.completion).toMatchObject({ officialReceipt: 'confirmed', cloud: 'online', outcome: 'ready' });
    noGenericWrites();
  });

  it('discards the pending device check on explicit page exit even after two Settings trips', async () => {
    const f = await pauseHandoffTwice('cloud');
    expect((f.page as any).suspendedHandoff?.checkpoint.stage).toBe('cloud');
    f.page.ionViewWillLeave();
    expect((f.page as any).suspendedHandoff).toBeUndefined();
  });

  it('still requires an explicit restart after submission and cancellation on the same page', async () => {
    const f = await setup(); await f.connect();
    const work = tracked(f.page.provision()); await turn();
    expect(f.page.handoffWaiting).toBe('cloud');
    f.page.cancelHandoff(); await work; await turn();
    await f.page.startOver();
    expect(f.page.phase).toBe('idle');
    f.visibility.active.next(false); await turn();
    f.visibility.active.next(true); await turn();
    expect(f.page.phase).toBe('error');
    expect(f.page.canOperate).toBe(false);
    expect(WiFiProv.createDevice).toHaveBeenCalledOnce();
    expect(f.management.resolveDeviceInstanceV2).not.toHaveBeenCalled();
    expect(WiFiProv.provisionBlinkerWifi).not.toHaveBeenCalled();
    noGenericWrites();
  });

  it.each(['failed close', 'changed epoch', 'account event', 'leave', 'pending recovery'])(
    'does not reopen the idle hotspot form after %s', async cause => {
      const f = await setup(), close = deferred<void>();
      if (cause === 'failed close') vi.mocked(WiFiProv.clearState).mockRejectedValueOnce(Error('unconfirmed'));
      else vi.mocked(WiFiProv.clearState).mockReturnValueOnce(close.promise);
      if (cause === 'pending recovery') f.page.unknownRecoveryError = '暂无法读取配网核对记录';
      f.visibility.active.next(false);
      f.visibility.active.next(true);
      await turn();
      if (cause === 'changed epoch') f.data.sessionEpoch++;
      if (cause === 'account event') {
        f.data.auth = { uuid: 'another-owner' }; f.data.sessionEpoch++; f.data.authDataChanged.next();
      }
      if (cause === 'leave') f.page.ionViewWillLeave();
      close.resolve();
      await turn();
      expect(f.page.phase).toBe('error');
      expect(f.page.canOperate).toBe(false);
      expect(WiFiProv.getCapabilities).toHaveBeenCalledTimes(1);
      expect(WiFiProv.clearState).toHaveBeenCalledTimes(1);
      expect(WiFiProv.requestPermissions).not.toHaveBeenCalled();
      expect(WiFiProv.createDevice).not.toHaveBeenCalled();
      expect(WiFiProv.connect).not.toHaveBeenCalled();
      expect(WiFiProv.provisionBlinkerWifi).not.toHaveBeenCalled();
      noGenericWrites();
    },
  );

  it('creates an explicit fresh first-install owner with caller PoP and no generic identity/WiFi writes', async () => {
    const f = await setup(); await f.connect();
    expect(f.page.firstInstallSoftAp).toBe(true); expect(f.page.readOnlySoftAp).toBe(false); expect(f.page.phase).toBe('ready');
    expect(WiFiProv.createDevice).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      name: 'BLINKER_FIXTURE', transport: 'softap', security: 1, pop, softApPurpose: 'blinker-first-install',
    }));
    expect(WiFiProv.connect).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ pop, softApConnectionMode: 'system-connected' }));
    expect(WiFiProv.scanWifiNetworks).toHaveBeenCalledOnce(); expect(f.management.createDeviceKeyV2).not.toHaveBeenCalled();
    expect(WiFiProv.bootstrapBlinkerAccess).not.toHaveBeenCalled(); expect(WiFiProv.provisionBlinkerWifi).not.toHaveBeenCalled(); noGenericWrites();
  });

  it('rechecks refreshed capability after old owner cleanup before permissions or new create', async () => {
    const f = await setup(); f.page.provisioningPoP = pop;
    expect(f.page.canUseFirstInstall).toBe(true);
    const previousPermissions = vi.mocked(WiFiProv.requestPermissions).mock.calls.length;
    vi.mocked(WiFiProv.getCapabilities).mockResolvedValueOnce({ ...capabilities, softApSystemConnectedFirstInstall: false } as any);
    await f.page.connectFirstInstallSoftAp();
    expect(f.page.canUseFirstInstall).toBe(false); expect(f.page.phase).toBe('error');
    expect(WiFiProv.requestPermissions).toHaveBeenCalledTimes(previousPermissions);
    expect(WiFiProv.createDevice).not.toHaveBeenCalled(); expect(f.page.provisioningPoP).toBe('');
    expect(f.management.createDeviceKeyV2).not.toHaveBeenCalled();
    expect(WiFiProv.bootstrapBlinkerAccess).not.toHaveBeenCalled(); expect(WiFiProv.provisionBlinkerWifi).not.toHaveBeenCalled(); noGenericWrites();
  });

  it('refuses an absent isolated owner before entering the legacy connect fallback', async () => {
    const f = await setup();
    Object.assign(f.page, { selectedSoftApMode: 'system-connected', firstInstallRequested: true,
      selectedDevice: { name: 'BLINKER_FIXTURE', transport: 'softap', security: 1, connected: false, capabilities: [] } });
    await expect((f.page as any).connectSession()).rejects.toThrow('WIFIPROV_ISOLATED_OWNER_REQUIRED');
    expect(WiFiProv.connect).not.toHaveBeenCalled(); expect(WiFiProv.readBlinkerConfigInfo).not.toHaveBeenCalled();
    expect(f.management.createDeviceKeyV2).not.toHaveBeenCalled();
    expect(WiFiProv.bootstrapBlinkerAccess).not.toHaveBeenCalled(); expect(WiFiProv.provisionBlinkerWifi).not.toHaveBeenCalled(); noGenericWrites();
  });

  it.each(['cloud', 'local'] as const)('keeps an explicit cancellation at the %s handoff after the original work settles', async stage => {
    const f = await setup(); await f.connect();
    const work = tracked(f.page.provision()); await turn();
    if (stage === 'local') {
      f.page.continueHandoff();
      await vi.waitFor(() => expect(f.state()).toBe('await-local'));
    }
    expect(f.page.handoffWaiting).toBe(stage);
    const record = f.record();
    f.page.cancelHandoff();
    expect(f.page.statusMessage).toContain('本次配网已取消');
    const notice = f.page.statusMessage;
    await work; await turn();
    expect(f.page.statusMessage).toBe(notice);
    expect(f.page.handoffWaiting).toBeUndefined();
    expect(f.page.isProvisioning).toBe(false);
    expect(f.page.canProvision).toBe(false);
    f.page.continueHandoff(); await f.page.provision();
    expect(f.record()).toBe(record);
    expect(f.management.createDeviceKeyV2).toHaveBeenCalledTimes(stage === 'cloud' ? 0 : 1);
    expect(WiFiProv.createDevice).toHaveBeenCalledOnce();
    expect(WiFiProv.bootstrapBlinkerAccess).not.toHaveBeenCalled();
    expect(WiFiProv.provisionBlinkerWifi).not.toHaveBeenCalled();
    noGenericWrites();
  });

  it('bounds a stuck listener removal after cancellation without treating a pending native close as released', async () => {
    const late = deferred<void>(), native = deferred<void>();
    vi.mocked(WiFiProv.addListener).mockImplementation(async () => ({ remove: vi.fn(async () => {}) }));
    const f = await setup(); await f.connect();
    const work = tracked(f.page.provision()); await turn();
    expect(f.page.handoffWaiting).toBe('cloud');
    const remove = vi.mocked(f.page['listeners'][0].remove).mockReturnValueOnce(late.promise);
    vi.mocked(WiFiProv.stopBleScan).mockReturnValueOnce(native.promise);
    f.page.cancelHandoff(); await turn();
    const released = vi.fn(), failed = vi.fn();
    void f.page['releasePlugin']().then(released, failed);
    try {
      expect(remove).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(15_001);
      expect(released).not.toHaveBeenCalled();
      expect(failed).not.toHaveBeenCalled();
      native.resolve(undefined); await turn();
      expect(failed).toHaveBeenCalledOnce();
      expect(f.page.statusMessage).toContain('关闭尚未确认');
      expect(f.page.canOperate).toBe(false);
      await f.page.startOver();
      expect(remove).toHaveBeenCalledTimes(2);
      expect(f.page.phase).toBe('idle');
      late.resolve(undefined); await turn();
      expect(f.page.canOperate).toBe(true);
      expect(released).not.toHaveBeenCalled();
      expect(WiFiProv.createDevice).toHaveBeenCalledOnce();
      expect(f.management.createDeviceKeyV2).not.toHaveBeenCalled();
      expect(WiFiProv.provisionBlinkerWifi).not.toHaveBeenCalled();
      noGenericWrites();
    } finally {
      native.resolve(undefined); late.resolve(undefined); await work; await turn();
    }
  });

  it('keeps an unconfirmed close after cancelling a handoff until the user explicitly restarts', async () => {
    const f = await setup(); await f.connect();
    const work = tracked(f.page.provision()); await turn();
    expect(f.page.handoffWaiting).toBe('cloud');
    vi.mocked(WiFiProv.stopBleScan).mockRejectedValueOnce(Error('close unconfirmed'));
    f.page.cancelHandoff(); await work; await turn();
    expect(f.page.statusMessage).toContain('关闭尚未确认');
    expect(f.page.canOperate).toBe(false);
    await f.page.startOver();
    expect(f.page.phase).toBe('idle');
    expect(f.page.canOperate).toBe(true);
    expect(WiFiProv.createDevice).toHaveBeenCalledOnce();
    expect(f.management.resolveDeviceInstanceV2).not.toHaveBeenCalled();
    expect(WiFiProv.provisionBlinkerWifi).not.toHaveBeenCalled();
    noGenericWrites();
  });

  it.each(['directory', 'existing', 'replay', 'status200', 'unknown'] as const)(
    'only offers a first panel after a new Wi-Fi card is online with %s', async scenario => {
      const f = await setup();
      const directory = guideDirectory(f.data);
      if (scenario === 'existing') directory.list.push(context.logicalDeviceId);
      f.management.createDeviceKeyV2.mockImplementationOnce(async () => {
        if (scenario === 'directory') directory.list.push(context.logicalDeviceId);
        return { status: scenario === 'status200' ? 200 : 201, data: { replayed: scenario === 'replay',
          device: { ...context, state: 'active', deviceType: 'diy' } } };
      });
      if (scenario === 'unknown') f.management.readProvisioningCloudV2.mockResolvedValueOnce(unavailableCloud());
      await f.connect();
      const handoff = await f.toLocal();
      expect(directory.offered()).toBe(false);
      await handoff.resume();
      await handoff.work;
      expect(f.page.completion?.outcome).toBe(scenario === 'unknown' ? 'wifi-connected' : 'ready');
      expect(directory.offered()).toBe(scenario === 'directory');
      expect(f.management.createDeviceKeyV2).toHaveBeenCalledOnce();
    });

  it('waits for exact owner death and explicit Cloud/Local phases before one Bootstrap and one WiFi', async () => {
    const f = await setup(); await f.connect(); const death = deferred<void>();
    const previousReads = vi.mocked(WiFiProv.readBlinkerConfigInfo).mock.calls.length;
    vi.mocked(WiFiProv.clearState).mockReturnValueOnce(death.promise);
    const work = tracked(f.page.provision()); await turn();
    expect(f.state()).toBe('closing'); expect(WiFiProv.readBlinkerConfigInfo).toHaveBeenCalledTimes(previousReads + 1);
    expect(WiFiProv.readBlinkerConfigInfo).toHaveBeenLastCalledWith();
    expect(f.management.createDeviceKeyV2).not.toHaveBeenCalled(); expect(f.store.prepareNew).not.toHaveBeenCalled();
    f.page.continueHandoff(); await turn(); expect(f.management.createDeviceKeyV2).not.toHaveBeenCalled();
    death.resolve(); await turn(); expect(f.state()).toBe('await-cloud');
    expect(f.management.resolveDeviceInstanceV2).not.toHaveBeenCalled(); f.page.continueHandoff();
    await vi.waitFor(() => expect(f.state()).toBe('await-local'));
    expect(f.store.prepareNew).toHaveBeenCalledOnce(); expect(f.store.prepare).not.toHaveBeenCalled();
    expect(f.management.createDeviceKeyV2).toHaveBeenCalledExactlyOnceWith(f.prepared.name, f.prepared.requestId, 'diy');
    expect(f.management.registerDirectAdminV2).toHaveBeenCalledOnce(); expect(WiFiProv.bootstrapBlinkerAccess).not.toHaveBeenCalled();
    f.page.continueHandoff(); await turn();
    expect(WiFiProv.createDevice).toHaveBeenCalledTimes(2); expect(WiFiProv.connect).toHaveBeenCalledTimes(2);
    expect(WiFiProv.readBlinkerConfigInfo).toHaveBeenCalledTimes(previousReads + 2);
    for (const [spec] of vi.mocked(WiFiProv.createDevice).mock.calls) expect(spec).toMatchObject({ pop, softApPurpose: 'blinker-first-install' });
    for (const [options] of vi.mocked(WiFiProv.connect).mock.calls) expect(options).toMatchObject({ pop, softApConnectionMode: 'system-connected' });
    expect(WiFiProv.bootstrapBlinkerAccess).toHaveBeenCalledOnce();
    const bootstrap = vi.mocked(WiFiProv.bootstrapBlinkerAccess).mock.calls[0][0];
    expect(Object.keys(bootstrap).sort()).toEqual(['base64', 'deviceInstanceIdHex']);
    expect(bootstrap.deviceInstanceIdHex).toBe('01'.repeat(16));
    const bytes = Uint8Array.from(atob(bootstrap.base64), value => value.charCodeAt(0));
    expect(bytes).toHaveLength(101); expect(Array.from(bytes.slice(0, 2))).toEqual([2, BlinkerConfigOperation.Bootstrap]);
    expect(new TextDecoder().decode(bytes.slice(2, 45))).toBe(deviceKey);
    expect(new DataView(bytes.buffer).getUint32(45, false)).toBe(1); expect(new DataView(bytes.buffer).getUint32(65, false)).toBe(1); bytes.fill(0);
    expect(WiFiProv.provisionBlinkerWifi).toHaveBeenCalledExactlyOnceWith({ ssid: 'fixture-target', password: 'fixture-target-password' });
    expect(vi.mocked(WiFiProv.bootstrapBlinkerAccess).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(WiFiProv.provisionBlinkerWifi).mock.invocationCallOrder[0]);
    await work;
    expect(f.page.phase).toBe('success'); expect(f.page.result?.success).toBe(true);
    expect(f.page.completion).toMatchObject({ officialReceipt: 'confirmed', cloud: 'online', outcome: 'ready' });
    expect(f.management.readProvisioningCloudV2).toHaveBeenCalledOnce();
    expect(f.page.result?.success).toBe(true); expect(f.record()).toMatchObject({ requestId: f.prepared.requestId, context });
    expect(f.store.complete).not.toHaveBeenCalled(); expect(f.user.getAllInfo).not.toHaveBeenCalled(); expect(f.nav.navigateRoot).not.toHaveBeenCalled(); noGenericWrites();
  });

  it('rejects unsupported Blinker Wi-Fi credentials before allocation, then allows correction in place', async () => {
    const f = await setup();
    await f.connect();
    const persist = vi.spyOn(f.page as any, 'persistNetwork');
    f.page.rememberNetwork = true;
    for (const input of ['g'.repeat(64), '密'.repeat(8), 'a'.repeat(8) + '\t', 'b'.repeat(8) + '\x7f']) {
      f.page.editTargetPassword(input);
      expect(f.page.canProvision).toBe(false);
      expect(f.page.targetPasswordError.length > 0 && !f.page.targetPasswordError.includes(input)).toBe(true);
      await f.page.provision();
    }
    expect(persist.mock.calls.length).toBe(0);
    expect(f.management.resolveDeviceInstanceV2.mock.calls.length).toBe(0);
    expect(f.management.createDeviceKeyV2.mock.calls.length).toBe(0);
    expect(f.store.prepareNew.mock.calls.length).toBe(0);
    expect(vi.mocked(WiFiProv.bootstrapBlinkerAccess).mock.calls.length).toBe(0);
    expect(vi.mocked(WiFiProv.provisionBlinkerWifi).mock.calls.length).toBe(0);
    expect(f.page.phase).toBe('ready');
    expect(f.page.sessionReady).toBe(true);
    f.page.rememberNetwork = false;
    for (const input of ['', 'x', 'x'.repeat(7), 'A0b1'.repeat(16), ' ' + 'a'.repeat(61) + ' ']) {
      f.page.editTargetPassword(input);
      expect(f.page.canProvision).toBe(true);
    }
    const local = await f.toLocal(); await local.resume(); await local.work;
    expect(f.management.createDeviceKeyV2.mock.calls.length).toBe(1);
    expect(vi.mocked(WiFiProv.provisionBlinkerWifi).mock.calls.length).toBe(1);
    expect(f.page.phase).toBe('success');
  });

  it('requires a password for an explicitly selected personal network without guessing unknown modes', async () => {
    const f = await setup();
    await f.connect();
    const secured = { ssid: 'protected', security: 'wifiAuthWpa2Psk', rssi: -40 };
    const open = { ssid: 'public', security: 'wifiAuthOpen', rssi: -50 };
    const unknown = { ssid: 'other', security: 'unknown', rssi: -55 };
    f.page.networks = [secured, open, unknown];
    f.page.selectNetwork(secured);
    f.page.editTargetPassword('');
    expect(f.page.canProvision).toBe(false);
    f.page.editTargetPassword('1'.repeat(7));
    expect(f.page.canProvision).toBe(false);
    f.page.editTargetPassword('1'.repeat(8));
    expect(f.page.canProvision).toBe(true);
    f.page.editTargetPassword('a'.repeat(64));
    expect(f.page.canProvision).toBe(true);
    const wpa3 = { ssid: 'sae', security: 'WIFI_AUTH_WPA3_PSK', rssi: -40 };
    const mixed = { ssid: 'mixed', security: 'wifiAuthWpa2Wpa3Psk', rssi: -40 };
    f.page.networks = [wpa3, mixed, open, unknown];
    f.page.selectNetwork(wpa3);
    expect(f.page.canProvision).toBe(false);
    f.page.editTargetPassword('x');
    expect(f.page.canProvision).toBe(true);
    f.page.editTargetPassword('f'.repeat(64));
    expect(f.page.canProvision).toBe(false);
    f.page.selectNetwork(mixed);
    f.page.editTargetPassword('x'.repeat(7));
    expect(f.page.canProvision).toBe(false);
    f.page.editTargetPassword('x'.repeat(63));
    expect(f.page.canProvision).toBe(true);
    f.page.editTargetPassword('f'.repeat(64));
    expect(f.page.canProvision).toBe(false);
    f.page.selectNetwork(open);
    expect(f.page.canProvision).toBe(true);
    f.page.selectNetwork(unknown);
    expect(f.page.canProvision).toBe(true);
  });

  it('keeps the chosen WPA2 password limit across a target refresh before creating an identity', async () => {
    const f = await setup(); await f.connect();
    const secured = { ssid: 'protected', security: 'wifiAuthWpa2Psk', rssi: -40 };
    f.page.networks = [secured];
    f.page.selectNetwork(secured);
    f.page.editTargetPassword('1234567');
    expect(f.page.canProvision).toBe(false);

    const refreshed = { ...secured, rssi: -53 };
    vi.mocked(WiFiProv.scanWifiNetworks).mockResolvedValueOnce({ networks: [refreshed] });
    await f.page.scanWifiNetworks();
    expect(f.page.selectedTargetNetwork).toBe(refreshed);
    expect(f.page.targetPasswordError).toContain('8');
    expect(f.page.canProvision).toBe(false);
    await f.page.provision();
    expect(f.store.prepareNew).not.toHaveBeenCalled();
    expect(f.management.createDeviceKeyV2).not.toHaveBeenCalled();
    expect(WiFiProv.provisionBlinkerWifi).not.toHaveBeenCalled();
    f.page.editTargetPassword('12345678');
    expect(f.page.canProvision).toBe(true);

    vi.mocked(WiFiProv.scanWifiNetworks).mockResolvedValueOnce({
      networks: [refreshed, { ...refreshed, security: 'wifiAuthOpen' }],
    });
    await f.page.scanWifiNetworks();
    expect(f.page.selectedTargetNetwork).toBeUndefined();
    expect(f.page.targetChoiceNotice).toContain('开放');
    expect(f.page.canProvision).toBe(false);
  });

  it('rejects an oversized target SSID before creating a device identity and lets the user correct it in place', async () => {
    const f = await setup(); await f.connect();
    f.page.ssid = '路'.repeat(11);
    const first = tracked(f.page.provision()); await turn();
    // Follow the normal user prompts if an invalid submission leaked into a handoff.
    if (f.state() === 'await-cloud') {
      f.page.continueHandoff();
      await vi.waitFor(() => expect(f.state()).toBe('await-local'));
      f.page.continueHandoff();
    }
    await first;
    expect(f.management.createDeviceKeyV2).not.toHaveBeenCalled();
    expect(f.management.resolveDeviceInstanceV2).not.toHaveBeenCalled();
    expect(f.store.prepareNew).not.toHaveBeenCalled();
    expect(WiFiProv.bootstrapBlinkerAccess).not.toHaveBeenCalled();
    expect(WiFiProv.provisionBlinkerWifi).not.toHaveBeenCalled();
    expect(f.page.canProvision).toBe(false);
    expect(f.page.phase).toBe('ready');
    expect(f.page.sessionReady).toBe(true);

    const ssid = ' ' + '路'.repeat(10) + ' ', password = 'aB01'.repeat(16);
    f.page.ssid = ssid; f.page.password = password;
    expect(f.page.canProvision).toBe(true);
    const local = await f.toLocal(); await local.resume(); await local.work;
    expect(WiFiProv.bootstrapBlinkerAccess).toHaveBeenCalledOnce();
    const sends = vi.mocked(WiFiProv.provisionBlinkerWifi).mock.calls;
    expect(sends.length).toBe(1);
    expect(sends[0][0].ssid === ssid && sends[0][0].password === password).toBe(true);
  });

  it.each([false, true])('guides manual retry after a rejected hotspot connection (original card: %s)', async original => {
    vi.mocked(WiFiProv.getCapabilities).mockResolvedValue({ ...capabilities, softApSystemConnectedWifiReconfigure: true } as any);
    const f = await setup({}, original);
    vi.mocked(WiFiProv.connect).mockRejectedValueOnce({ code: 'WIFIPROV_CONNECT_FAILED', message: 'private-detail' });
    await f.connect(); await turn();
    expect(f.page.phase).toBe('error');
    expect(f.page.statusMessage).toContain('系统 WLAN');
    expect(f.page.statusMessage).toContain('热点密码');
    expect(f.page.statusMessage).toContain('重新输入配网码');
    expect(f.page.statusMessage).not.toMatch(/密码错误|private-detail/);
    expect(f.page.provisioningPoP).toBe('');
    if (!original) await f.page.startOver();
    expect(WiFiProv.connect).toHaveBeenCalledOnce();
    expect(f.page.deviceName).toBe('BLINKER_FIXTURE');
    f.page.provisioningPoP = 'corrected fixture code';
    if (original) await f.page.connectWifiReconfigureSoftAp();
    else await f.page.connectFirstInstallSoftAp();
    expect(f.page.sessionReady).toBe(true);
    expect(WiFiProv.connect).toHaveBeenCalledTimes(2);
    expect(WiFiProv.connect).toHaveBeenLastCalledWith(expect.objectContaining({
      pop: 'corrected fixture code', softApConnectionMode: 'system-connected', softApPassword: undefined,
    }));
    expect(f.management.createDeviceKeyV2).not.toHaveBeenCalled();
    expect(WiFiProv.provisionBlinkerWifi).not.toHaveBeenCalled();
    expect(WiFiProv.provisionBlinkerWifiOnly).not.toHaveBeenCalled();
    noGenericWrites();
  });

  it('explains a lost system hotspot before first install without treating it as a Cloud failure', async () => {
    const f = await setup();
    vi.mocked(WiFiProv.connect).mockRejectedValueOnce({ code: 'WIFIPROV_SYSTEM_WIFI_UNVERIFIED', message: 'private-ssid' });
    await f.connect(); await turn();
    expect(f.page.phase).toBe('error');
    expect(f.page.statusMessage).toContain('系统 WLAN');
    expect(f.page.statusMessage).toContain('保持连接');
    expect(f.page.statusMessage).not.toContain('private-ssid');
    expect(f.management.resolveDeviceInstanceV2).not.toHaveBeenCalled();
    expect(WiFiProv.bootstrapBlinkerAccess).not.toHaveBeenCalled();
    expect(WiFiProv.provisionBlinkerWifi).not.toHaveBeenCalled();
    noGenericWrites();
  });

  it('waits for confirmed SoftAP close and WebView return before the first Cloud request', async () => {
    const online = vi.spyOn(window.navigator, 'onLine', 'get').mockReturnValue(false);
    const f = await setup(); await f.connect();
    const death = deferred<void>();
    vi.mocked(WiFiProv.clearState).mockReturnValueOnce(death.promise);

    const work = tracked(f.page.provision()); await turn();
    expect(f.state()).toBe('closing');
    f.page.continueHandoff(); await turn();
    expect(f.management.resolveDeviceInstanceV2).not.toHaveBeenCalled();

    death.resolve(); await turn();
    expect(f.state()).toBe('await-cloud');
    expect(f.page.waitingForPhoneNetwork).toBe(false);
    f.page.continueHandoff(); await turn();
    window.dispatchEvent(new Event('online')); await turn();
    expect(f.page.waitingForPhoneNetwork).toBe(true);
    expect(f.management.resolveDeviceInstanceV2).not.toHaveBeenCalled();
    expect(f.store.prepareNew).not.toHaveBeenCalled();

    online.mockReturnValue(true); window.dispatchEvent(new Event('online'));
    await vi.waitFor(() => expect(f.state()).toBe('await-local'));
    expect(f.page.waitingForPhoneNetwork).toBe(false);
    expect(f.page.statusMessage).toContain('保持连接');
    expect(f.management.createDeviceKeyV2).toHaveBeenCalledOnce();
    expect(WiFiProv.bootstrapBlinkerAccess).not.toHaveBeenCalled();
    f.page.cancelHandoff(); await work;
    expect(WiFiProv.provisionBlinkerWifi).not.toHaveBeenCalled();
  });

  it('starts one identity lookup when WebView recovers silently and never retries an unreachable gateway', async () => {
    const online = vi.spyOn(window.navigator, 'onLine', 'get').mockReturnValue(false);
    const f = await setup(); await f.connect();
    f.management.resolveDeviceInstanceV2.mockRejectedValueOnce(Error('unreachable'));
    const work = tracked(f.page.provision()); await turn();
    expect(f.state()).toBe('await-cloud');
    f.page.continueHandoff(); await turn();
    await vi.advanceTimersByTimeAsync(2000);
    expect(f.management.resolveDeviceInstanceV2).not.toHaveBeenCalled();
    online.mockReturnValue(true);
    await vi.advanceTimersByTimeAsync(1000);
    expect(f.management.resolveDeviceInstanceV2).toHaveBeenCalledOnce();
    await work;
    expect(f.page.phase).toBe('error');
    window.dispatchEvent(new Event('online')); await turn();
    expect(f.management.resolveDeviceInstanceV2).toHaveBeenCalledOnce();
    expect(f.store.prepareNew).not.toHaveBeenCalled();
    expect(f.management.createDeviceKeyV2).not.toHaveBeenCalled();
    expect(WiFiProv.provisionBlinkerWifi).not.toHaveBeenCalled();
  });

  it('uses only the original card to correct rejected Wi-Fi before the first Cloud session', async () => {
    const persistence: { record?: WiFiProvAllocationRecord } = {};
    const first = await setup(persistence);
    const fresh = { status: 200, data: { device: null, wifiProvCreate: 'instance-v1' } };
    first.management.resolveDeviceInstanceV2.mockResolvedValueOnce(fresh);
    let active: BleControllerCredential | undefined;
    first.credentials.save.mockImplementation(async credential => {
      if (credential.state === 'active') active = { ...credential, controllerId: credential.controllerId.slice(),
        controllerSecret: credential.controllerSecret.slice(), deviceInstanceId: credential.deviceInstanceId.slice() };
      return undefined;
    });
    vi.mocked(WiFiProv.provisionBlinkerWifi).mockRejectedValueOnce({ code: 'WIFIPROV_WIFI_AUTH_FAILED' });
    await first.connect();
    const initial = await first.toLocal(); await initial.resume(); await initial.work;
    expect(first.page.completion).toMatchObject({ officialReceipt: 'rejected', outcome: 'failed' });
    expect(first.management.createDeviceKeyV2).toHaveBeenCalledOnce();
    expect(first.management.registerDirectAdminV2).toHaveBeenCalledOnce();
    expect(active?.state).toBe('active');
    const journal = structuredClone(first.record());
    expect(journal).toMatchObject({ wifiProvCreate: 'instance-v1', context });
    first.page.ngOnDestroy(); pages.splice(pages.indexOf(first.page), 1); await turn();

    vi.mocked(WiFiProv.getCapabilities).mockResolvedValue({ ...capabilities, softApSystemConnectedWifiReconfigure: true } as any);
    const retry = await setup(persistence, true);
    Object.assign(retry.model, { flags: 7, epoch: 1 });
    const pending = { status: 200, data: { ...fresh.data, wifiProvPending: 'wifi' } };
    retry.management.resolveDeviceInstanceV2.mockResolvedValueOnce(pending);
    retry.credentials.load.mockResolvedValueOnce(active);
    retry.management.getDirectAdminV2.mockResolvedValueOnce(await first.management.registerDirectAdminV2.mock.results[0].value);
    vi.mocked(WiFiProv.provisionBlinkerWifiOnly).mockImplementation(async () => ({
      success: true, localOwner: retry.model.selected.localOwner,
    }));
    await retry.connect(); retry.page.password = 'corrected-fixture-password';
    const work = tracked(retry.page.provision()); await turn();
    expect(retry.state()).toBe('await-cloud');
    retry.page.continueHandoff(); await turn();
    expect(retry.state()).toBe('await-local');
    expect(WiFiProv.provisionBlinkerWifiOnly).not.toHaveBeenCalled();
    retry.page.continueHandoff(); await work;
    expect(WiFiProv.provisionBlinkerWifiOnly).toHaveBeenCalledExactlyOnceWith({
      ssid: 'fixture-target', password: 'corrected-fixture-password', deviceInstanceIdHex: '01'.repeat(16), accessEpoch: 1,
    });
    expect(retry.page.completion).toMatchObject({ officialReceipt: 'confirmed', outcome: 'ready' });
    expect(retry.management.resolveDeviceInstanceV2.mock.calls).toEqual([
      [active!.deviceInstanceId, 'cloud'], [active!.deviceInstanceId, 'ble_direct'],
    ]);
    expect(retry.management.getDirectAdminV2).toHaveBeenCalledExactlyOnceWith(context.logicalDeviceId);
    expect(retry.management.readProvisioningCloudV2).toHaveBeenCalledOnce();
    for (const method of ['createDeviceKeyV2', 'revealDeviceKeyV2', 'rotateDeviceKeyV2', 'registerDirectAdminV2',
      'resetDirectAdminV2', 'enableDeviceCloudV2', 'deleteDeviceV2'] as const) expect(retry.management[method]).not.toHaveBeenCalled();
    expect(retry.credentials.save).not.toHaveBeenCalled();
    expect(retry.record()).toEqual(journal);
    expect(WiFiProv.bootstrapBlinkerAccess).toHaveBeenCalledOnce();
    expect(WiFiProv.provisionBlinkerWifi).toHaveBeenCalledOnce();
    noGenericWrites();
  });

  it.each(['no hint', 'BLE hint', 'other BLE card', 'no journal', 'legacy journal', 'other card', 'unknown WiFi',
    'pending Admin', 'enrollment', 'other instance', 'other controller', 'changed epoch'])(
    'refuses to infer a first Cloud binding from a pending hint alone: %s', async reason => {
      vi.mocked(WiFiProv.getCapabilities).mockResolvedValue({ ...capabilities, softApSystemConnectedWifiReconfigure: true } as any);
      const record: WiFiProvAllocationRecord = {
        requestId: 'wifiprov-' + 'a'.repeat(32), name: 'Fixture device',
        context: reason === 'other card' ? { ...context, logicalDeviceId: 'device_22222222-2222-4222-8222-222222222222' } : context,
        ...(reason === 'legacy journal' ? {} : { wifiProvCreate: 'instance-v1' }),
        ...(reason === 'unknown WiFi' ? { wifiUnknown: createWiFiProvUnknownCheckpoint(Date.now()) } : {}),
      };
      const persistence = { record: reason === 'no journal' ? undefined : record };
      const before = structuredClone(persistence.record);
      const f = await setup(persistence, true);
      const epoch = reason === 'changed epoch' ? 2 : 1;
      Object.assign(f.model, { flags: 7, epoch });
      const pending = { status: 200, data: { device: null, wifiProvCreate: 'instance-v1',
        wifiProvPending: reason === 'no hint' ? undefined : reason === 'BLE hint' ? 'ble' : 'wifi' } };
      f.management.resolveDeviceInstanceV2.mockResolvedValueOnce(pending);
      if (reason === 'other BLE card') {
        f.management.resolveDeviceInstanceV2.mockResolvedValueOnce({ status: 200, data: { device: { registrationProduct: 'ble_direct' } } } as any);
      }
      const controller = new Uint8Array(16).fill(4);
      f.credentials.load.mockResolvedValueOnce({
        source: reason === 'enrollment' ? 'enrollment' : 'wifiprov', state: reason === 'pending Admin' ? 'pending' : 'active',
        logicalDeviceId: context.logicalDeviceId, credentialVersion: 1, permissions: 0x0f, accessEpoch: epoch,
        deviceInstanceId: new Uint8Array(16).fill(reason === 'other instance' ? 2 : 1),
        controllerId: controller, controllerSecret: new Uint8Array(32).fill(5),
        cloudContext: { credentialVersion: 1, locator: context.locator },
      });
      f.management.getDirectAdminV2.mockResolvedValueOnce({
        logicalDeviceId: context.logicalDeviceId, credentialVersion: 1, accessEpoch: epoch,
        controllerId: base64UrlEncode(reason === 'other controller' ? new Uint8Array(16).fill(6) : controller),
      });
      await f.connect();
      const work = tracked(f.page.provision()); await turn();
      expect(f.state()).toBe('await-cloud');
      f.page.continueHandoff(); await turn();
      expect(f.state()).not.toBe('await-local');
      await work;
      expect(f.management.resolveDeviceInstanceV2).toHaveBeenCalledWith(new Uint8Array(16).fill(1), 'cloud');
      expect(f.record()).toEqual(before);
      for (const method of ['createDeviceKeyV2', 'revealDeviceKeyV2', 'rotateDeviceKeyV2', 'registerDirectAdminV2',
        'resetDirectAdminV2', 'enableDeviceCloudV2', 'deleteDeviceV2'] as const) expect(f.management[method]).not.toHaveBeenCalled();
      expect(f.credentials.save).not.toHaveBeenCalled();
      expect(WiFiProv.bootstrapBlinkerAccess).not.toHaveBeenCalled();
      expect(WiFiProv.provisionBlinkerWifi).not.toHaveBeenCalled();
      expect(WiFiProv.provisionBlinkerWifiOnly).not.toHaveBeenCalled();
      noGenericWrites();
    });

  it('allows a manual restart after the phone goes offline between the last lookup and fresh CREATE', async () => {
    const online = vi.spyOn(window.navigator, 'onLine', 'get').mockReturnValue(true);
    const f = await setup(); await f.connect();
    f.management.resolveDeviceInstanceV2
      .mockResolvedValueOnce({ status: 200, data: { device: null } })
      .mockImplementationOnce(async () => {
        online.mockReturnValue(false);
        return { status: 200, data: { device: null } };
      });
    const work = tracked(f.page.provision()); await turn();
    f.page.continueHandoff(); await turn();
    expect(f.management.resolveDeviceInstanceV2).toHaveBeenCalledTimes(2);
    expect(f.page.waitingForPhoneNetwork).toBe(true);
    await vi.advanceTimersByTimeAsync(WIFI_PROV_COMPLETION_WINDOW_MS);
    await work;
    expect(f.page.phase).toBe('error');
    expect(f.page.statusMessage).toContain('等待手机网络恢复超时');
    expect(f.page.waitingForPhoneNetwork).toBe(false);
    expect(f.store.prepareNew).not.toHaveBeenCalled();
    expect(f.record()).toBeUndefined();
    online.mockReturnValue(true); window.dispatchEvent(new Event('online')); await turn();
    expect(f.management.createDeviceKeyV2).not.toHaveBeenCalled();
    expect(f.management.registerDirectAdminV2).not.toHaveBeenCalled();
    expect(WiFiProv.bootstrapBlinkerAccess).not.toHaveBeenCalled();
    expect(WiFiProv.provisionBlinkerWifi).not.toHaveBeenCalled();

    await f.page.startOver(); await f.connect();
    const local = await f.toLocal(); await local.resume(); await local.work;
    expect(f.store.prepareNew).toHaveBeenCalledOnce();
    expect(f.management.createDeviceKeyV2).toHaveBeenCalledOnce();
    expect(f.management.registerDirectAdminV2).toHaveBeenCalledOnce();
    expect(WiFiProv.bootstrapBlinkerAccess).toHaveBeenCalledOnce();
    expect(WiFiProv.provisionBlinkerWifi).toHaveBeenCalledOnce();
    expect(f.page.completion).toMatchObject({ officialReceipt: 'confirmed', cloud: 'online', outcome: 'ready' });
    noGenericWrites();
  });

  it('retains the fresh intent on a lost CREATE reply and blocks even a manual second submission', async () => {
    const f = await setup(); await f.connect();
    let atDispatch: WiFiProvAllocationRecord | undefined;
    f.management.createDeviceKeyV2.mockImplementationOnce(async () => {
      atDispatch = f.record();
      throw Error('CREATE reply lost');
    });
    const work = tracked(f.page.provision()); await turn();
    f.page.continueHandoff(); await work;
    expect(f.page.phase).toBe('error');
    expect(atDispatch).toEqual(f.prepared);
    expect(f.record()).toBe(atDispatch);
    await f.page.startOver(); await f.connect(); await f.page.provision();
    expect(f.page.statusMessage).toContain('设备身份尚未确认');
    expect(f.record()).toBe(atDispatch);
    expect(f.store.prepareNew).toHaveBeenCalledOnce();
    expect(f.store.complete).not.toHaveBeenCalled();
    expect(f.management.createDeviceKeyV2).toHaveBeenCalledOnce();
    expect(f.management.revealDeviceKeyV2).not.toHaveBeenCalled();
    expect(f.management.registerDirectAdminV2).not.toHaveBeenCalled();
    expect(WiFiProv.bootstrapBlinkerAccess).not.toHaveBeenCalled();
    expect(WiFiProv.provisionBlinkerWifi).not.toHaveBeenCalled();
    noGenericWrites();
  });

  it.each(['deadline', 'page leave', 'account change'] as const)(
    'ends the pre-write SoftAP network wait on %s without Cloud or WiFi',
    async outcome => {
      const online = vi.spyOn(window.navigator, 'onLine', 'get').mockReturnValue(false);
      const f = await setup(); await f.connect();
      const work = tracked(f.page.provision()); await turn();
      expect(f.state()).toBe('await-cloud');
      f.page.continueHandoff(); await turn();
      expect(f.management.resolveDeviceInstanceV2).not.toHaveBeenCalled();

      if (outcome === 'deadline') await vi.advanceTimersByTimeAsync(WIFI_PROV_COMPLETION_WINDOW_MS);
      if (outcome === 'page leave') f.page.ionViewWillLeave();
      if (outcome === 'account change') ++f.data.sessionEpoch;
      online.mockReturnValue(true); window.dispatchEvent(new Event('online'));
      await work;

      expect(f.page.phase).toBe('error');
      if (outcome === 'deadline') expect(f.page.statusMessage).toContain('手机网络');
      expect(f.page.waitingForPhoneNetwork).toBe(false);
      expect(f.management.resolveDeviceInstanceV2).not.toHaveBeenCalled();
      expect(f.store.prepareNew).not.toHaveBeenCalled();
      expect(f.management.createDeviceKeyV2).not.toHaveBeenCalled();
      expect(WiFiProv.bootstrapBlinkerAccess).not.toHaveBeenCalled();
      expect(WiFiProv.provisionBlinkerWifi).not.toHaveBeenCalled();
    },
  );

  it('lets the original Cloud request decide when WebView network evidence is unknown', async () => {
    vi.spyOn(window.navigator, 'onLine', 'get').mockReturnValue(undefined as unknown as boolean);
    const f = await setup(); await f.connect();
    f.management.resolveDeviceInstanceV2.mockRejectedValueOnce(Error('fixture Cloud unreachable'));
    const work = tracked(f.page.provision()); await turn();
    expect(f.state()).toBe('await-cloud');
    f.page.continueHandoff(); await work;

    expect(f.management.resolveDeviceInstanceV2).toHaveBeenCalledOnce();
    expect(f.page.phase).toBe('error');
    expect(f.store.prepareNew).not.toHaveBeenCalled();
    expect(WiFiProv.provisionBlinkerWifi).not.toHaveBeenCalled();
  });

  it.each(['owner', 'operation', 'length'])('rejects a mismatched Bootstrap %s without WiFi or erasing pending intent', async mismatch => {
    const f = await setup(); await f.connect(); const local = await f.toLocal();
    vi.mocked(WiFiProv.bootstrapBlinkerAccess).mockImplementation(async () => mismatch === 'owner' ? ack(sessions[0])
      : ack(sessions[1], mismatch === 'operation' ? Uint8Array.of(2, BlinkerConfigOperation.Install, 0)
        : Uint8Array.of(2, BlinkerConfigOperation.Bootstrap, 0, 0)));
    await local.resume(); await local.work;
    expect(f.page.phase).toBe('error'); expect(WiFiProv.bootstrapBlinkerAccess).toHaveBeenCalledOnce();
    expect(WiFiProv.provisionBlinkerWifi).not.toHaveBeenCalled(); expect(f.record()).toMatchObject({ requestId: f.prepared.requestId, context });
    expect(f.credentials.save.mock.calls.some(([credential]: any[]) => credential.state === 'active')).toBe(false);
    expect(f.store.complete).not.toHaveBeenCalled(); expect(f.credentials.remove).not.toHaveBeenCalled();
    f.visibility.active.next(false); f.visibility.active.next(true); await turn();
    expect(WiFiProv.bootstrapBlinkerAccess).toHaveBeenCalledOnce(); expect(f.management.createDeviceKeyV2).toHaveBeenCalledOnce(); noGenericWrites();
  });

  it('blocks an already installed root before any Cloud allocation or Admin mutation', async () => {
    const f = await setup(); f.model.flags = 7; f.model.epoch = 1; await f.connect(); await f.page.provision();
    expect(f.page.phase).toBe('error'); expect(f.management.resolveDeviceInstanceV2).not.toHaveBeenCalled();
    expect(f.management.createDeviceKeyV2).not.toHaveBeenCalled(); expect(f.management.registerDirectAdminV2).not.toHaveBeenCalled();
    expect(f.store.prepareNew).not.toHaveBeenCalled(); expect(f.credentials.save).not.toHaveBeenCalled();
    expect(WiFiProv.bootstrapBlinkerAccess).not.toHaveBeenCalled(); expect(WiFiProv.provisionBlinkerWifi).not.toHaveBeenCalled(); noGenericWrites();
  });

  it.each(['empty', 'installed'] as const)(
    'refuses duplicate SoftAP identity installation after page reload with a pending record and %s root',
    async root => {
      const persistence: { record?: WiFiProvAllocationRecord } = {};
      const f = await setup(persistence); await f.connect(); const local = await f.toLocal();
      vi.mocked(WiFiProv.bootstrapBlinkerAccess).mockImplementationOnce(async () => {
        if (root === 'installed') {
          f.model.flags = 7;
          f.model.epoch = 1;
        }
        throw Object.assign(Error('fixture Bootstrap ACK lost'), { code: 'PROVISIONING_RESULT_UNKNOWN' });
      });
      await local.resume(); await local.work;
      expect(f.management.createDeviceKeyV2).toHaveBeenCalledOnce();
      expect(f.management.registerDirectAdminV2).toHaveBeenCalledOnce();
      expect(WiFiProv.bootstrapBlinkerAccess).toHaveBeenCalledOnce();
      expect(WiFiProv.provisionBlinkerWifi).not.toHaveBeenCalled();
      const originalRecord = structuredClone(f.record());
      expect(originalRecord).toMatchObject({ requestId: f.prepared.requestId, context });

      f.page.ngOnDestroy();
      pages.splice(pages.indexOf(f.page), 1);
      await turn();
      const reloaded = await setup(persistence);
      Object.assign(reloaded.model, { created: f.model.created, flags: f.model.flags, epoch: f.model.epoch });
      await reloaded.connect();
      expect(reloaded.page.phase).toBe('ready');
      expect(reloaded.model.selected.localOwner.session).toBe(sessions[2]);
      await reloaded.page.provision();

      expect(reloaded.page.phase).toBe('error');
      if (root === 'empty') {
        expect(reloaded.page.statusMessage).toBe('设备身份尚未确认，请核对原设备。不会自动重发配置。');
        expect(reloaded.store.load).toHaveBeenCalledWith(new Uint8Array(16).fill(1));
      } else {
        expect(reloaded.page.statusMessage).toContain('配网回执未知');
        expect(reloaded.store.load).not.toHaveBeenCalled();
      }
      expect(reloaded.record()).toEqual(originalRecord);
      expect(reloaded.store.prepareNew).not.toHaveBeenCalled();
      expect(reloaded.store.complete).not.toHaveBeenCalled();
      expect(reloaded.management.resolveDeviceInstanceV2).not.toHaveBeenCalled();
      expect(reloaded.management.createDeviceKeyV2).not.toHaveBeenCalled();
      expect(reloaded.management.registerDirectAdminV2).not.toHaveBeenCalled();
      expect(reloaded.credentials.save).not.toHaveBeenCalled();
      expect(WiFiProv.bootstrapBlinkerAccess).toHaveBeenCalledOnce();
      expect(WiFiProv.provisionBlinkerWifi).not.toHaveBeenCalled();
      noGenericWrites();
    },
  );

  it('a late ACK after true stop cannot send WiFi or automatically resume UNKNOWN on foreground return', async () => {
    const f = await setup(); await f.connect(); const local = await f.toLocal(), result = deferred<ReturnType<typeof ack>>();
    vi.mocked(WiFiProv.bootstrapBlinkerAccess).mockReturnValueOnce(result.promise); await local.resume();
    expect(WiFiProv.bootstrapBlinkerAccess).toHaveBeenCalledOnce();
    f.visibility.transitions.next({ reason: 'pause', sequence: 1 }); f.visibility.active.next(false);
    f.visibility.transitions.next({ reason: 'stop', sequence: 2 }); result.resolve(ack(sessions[1])); await local.work;
    f.visibility.transitions.next({ reason: 'resume', sequence: 3 }); f.visibility.active.next(true); await turn();
    expect(WiFiProv.provisionBlinkerWifi).not.toHaveBeenCalled(); expect(WiFiProv.bootstrapBlinkerAccess).toHaveBeenCalledOnce();
    expect(WiFiProv.createDevice).toHaveBeenCalledTimes(2); expect(f.record()).toMatchObject({ requestId: f.prepared.requestId, context });
    expect(f.store.complete).not.toHaveBeenCalled(); noGenericWrites();
  });

  it('cannot upgrade an already connected read-only owner; only a new explicit create gets the purpose', async () => {
    const f = await setup(); await f.page.connectSoftAp('system-connected');
    expect(f.page.readOnlySoftAp).toBe(true); expect(f.page.firstInstallSoftAp).toBe(false);
    f.page.provisioningPoP = pop; await f.page.connectFirstInstallSoftAp();
    expect(WiFiProv.createDevice).toHaveBeenCalledOnce(); expect(vi.mocked(WiFiProv.createDevice).mock.calls[0][0].softApPurpose).toBeUndefined();
    expect(WiFiProv.bootstrapBlinkerAccess).not.toHaveBeenCalled(); expect(WiFiProv.provisionBlinkerWifi).not.toHaveBeenCalled();
    await f.page.startOver(); f.page.provisioningPoP = pop; await f.page.connectFirstInstallSoftAp();
    expect(WiFiProv.createDevice).toHaveBeenCalledTimes(2);
    expect(vi.mocked(WiFiProv.createDevice).mock.calls[1][0]).toMatchObject({ softApPurpose: 'blinker-first-install', pop });
    expect(f.page.firstInstallSoftAp).toBe(true); expect(f.management.createDeviceKeyV2).not.toHaveBeenCalled(); noGenericWrites();
  });
});
