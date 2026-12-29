import '@angular/compiler';

import { BehaviorSubject, Subject, of } from 'rxjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { API } from '../../configs/api.config';
import { catalogOwnerImages, loadDeviceCatalog, saveDeviceCatalog } from '../device-v2/device-catalog-cache';
import {
  DeviceUiEvent,
  DeviceUiSnapshot,
} from '../device-v2/device-ui.port';
import { BlinkerDevice, DEFAULT_INVENTORY_IMAGE } from '../model/device.model';
import { DataService } from './data.service';
import { DeviceService } from './device.service';

const firstId = 'device_11111111-1111-4111-8111-111111111111';
const secondId = 'device_22222222-2222-4222-8222-222222222222';

function makeDevice(id = firstId): BlinkerDevice {
  return {
    id,
    deviceName: id,
    config: {
      broker: 'blinker',
      customName: id,
      mode: 'bbp2',
    },
    data: {},
    storage: {},
    subject: new Subject(),
  };
}

function makeSnapshot(
  values: Readonly<Record<string, boolean | number | bigint | string | null | Uint8Array>>,
  stateFresh = true,
): DeviceUiSnapshot {
  return {
    manifestRevision: 1,
    manifestFingerprint: 'manifest-1',
    manifestAccepted: true,
    stateRevision: 1,
    stateFresh,
    endpoints: Object.entries(values).map(([key, value], index) => ({
      id: index + 1,
      key,
      role: 'property',
      valueType: value instanceof Uint8Array
        ? 'bytes'
        : typeof value === 'bigint'
          ? 'integer'
          : typeof value === 'boolean'
            ? 'boolean'
            : typeof value === 'number'
              ? 'number'
              : value === null
                ? 'null'
                : 'text',
      readable: true,
      writable: true,
      notifies: true,
      value,
    })),
  };
}

function createHarness(devices: BlinkerDevice[] = [makeDevice()], inventory?: DataService) {
  const stateStreams = new Map<string, Subject<DeviceUiSnapshot>>();
  const eventStreams = new Map<string, Subject<DeviceUiEvent>>();
  const stateStream = (id: string) => {
    let stream = stateStreams.get(id);
    if (!stream) {
      stream = new Subject<DeviceUiSnapshot>();
      stateStreams.set(id, stream);
    }
    return stream;
  };
  const eventStream = (id: string) => {
    let stream = eventStreams.get(id);
    if (!stream) {
      stream = new Subject<DeviceUiEvent>();
      eventStreams.set(id, stream);
    }
    return stream;
  };
  const deviceUi = {
    connect: vi.fn().mockResolvedValue(undefined),
    sendCommand: vi.fn().mockResolvedValue(undefined),
    watchState: vi.fn((id: string) => stateStream(id)),
    watchEvents: vi.fn((id: string) => eventStream(id)),
  };
  const http = {
    get: vi.fn(() => of<unknown>({ data: {} })),
    patch: vi.fn(() => of({ status: 200 })),
    post: vi.fn(),
  };
  const initCompleted = new BehaviorSubject(false);
  const authDataExpire = new Subject<boolean>();
  const deviceDict = Object.fromEntries(
    devices.map(device => [device.id!, device]),
  );
  const dataService = {
    auth: { uuid: 'user-id', token: 'token' },
    authCheck: new Subject<boolean>(),
    authDataExpire,
    brokers: { list: [], dict: {} },
    device: {
      list: devices.map(device => device.id!),
      dict: deviceDict,
    },
    initCompleted,
    deviceDataLoader: new BehaviorSubject(false),
    authCommitCompleted: new Subject<number>(),
  };
  const service = new DeviceService(
    http as never,
    { is: vi.fn(() => false) } as never,
    inventory ?? (dataService as never),
    {} as never,
    { enable: false, update: vi.fn() } as never,
    {} as never,
    {} as never,
    {} as never,
    deviceUi as never,
    {} as never,
  );

  return {
    authDataExpire,
    dataService,
    deviceUi,
    eventStreams,
    http,
    initCompleted,
    service,
    stateStreams,
  };
}

const auth = { uuid: 'owner-a', accessToken: 'test', refreshToken: 'test-refresh', tokenType: 'bearer' };
const owner = { logicalDeviceId: firstId, name: 'Lamp', deviceType: 'wifi', state: 'active', cloudEnabled: true };
const me = { id: auth.uuid } as any;
const scope = { authority: API.BASE_URL, accountId: auth.uuid };
const image = 'development-boards/ai-vox.webp';
const otherImage = 'municipal-buildings/access-control-reader-light.webp';
const lookup = () => catalogOwnerImages(scope, [{ device: owner, shared: false, state: 'active', access: null }]).get(firstId);

describe('DeviceService authorized inventory icon refresh', () => {
  let data: DataService;
  beforeEach(async () => {
    localStorage.clear();
    sessionStorage.clear();
    data = new DataService();
    await data.setAuthData(auth);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
    sessionStorage.clear();
  });
  const publish = () => data.loadGatewayData(me, [owner as any]);
  const card = () => data.getDevice(firstId)!;
  function pending() {
    const { service, http } = createHarness([], data);
    const result = new Subject<unknown>();
    http.get.mockReturnValueOnce(result);
    service.init();
    return { service, http, result, reply: async (path: string, extra = {}) => {
      result.next({ status: 200, data: { image: path, ...extra } });
      result.complete();
      await new Promise(resolve => setTimeout(resolve, 0));
    } };
  }

  it('loads a newly discovered card after an empty cold directory exactly once across repeats', async () => {
    saveDeviceCatalog(scope, []);
    await data.setAuthData(auth);
    expect(data.initCompleted.value).toBe(true);
    const { http, reply } = pending();
    expect(http.get).not.toHaveBeenCalled();
    publish();
    const original = card();
    publish();
    expect(card()).not.toBe(original);
    expect(http.get).toHaveBeenCalledTimes(1);
    await reply(image);
    expect(card().config.image).toBe(image);
    expect(lookup()).toBe(image);
    publish();
    expect(http.get).toHaveBeenCalledTimes(1);
    expect(http.patch).not.toHaveBeenCalled();
  });

  it('shows the icon on an authenticated offline cold start without elevating state or fetching a stale card', async () => {
    const { reply } = pending();
    publish();
    await reply(image);
    const cold = new DataService();
    await cold.init();
    const { service, http } = createHarness([], cold);
    service.init();
    expect(cold.ownedDeviceCount).toBeNull();
    expect(cold.getDevice(firstId)?.config.image).toBe(image);
    expect(cold.getDevice(firstId)?.data).toMatchObject({ enable: false, cloudReachable: null });
    expect(http.get).not.toHaveBeenCalled();
    cold.loadGatewayData(me, []);
    expect(cold.device.list).toEqual([]);
    expect(lookup()).toBeUndefined();
    expect(http.get).not.toHaveBeenCalled();
  });

  it.each(['logout', 'expired'] as const)('requires a verified same owner row after %s before using the saved icon', async reason => {
    const { http, reply } = pending();
    publish();
    await reply(image, { hiddenEndpointKeys: ['debug'] });
    await data.removeAuthData(reason);
    expect(data.device.list).toEqual([]);
    expect(loadDeviceCatalog(scope)).toBeUndefined();
    await data.setAuthData({ ...auth, uuid: undefined });
    data.loadGatewayUser(me);
    expect(data.device.list).toEqual([]);
    expect(http.get).toHaveBeenCalledTimes(1);
    const refresh = new Subject<unknown>();
    http.get.mockReturnValueOnce(refresh);
    publish();
    expect(card().config.image).toBe(image);
    expect(card().data.enable).toBe(false);
    expect(http.get).toHaveBeenCalledTimes(2);
    refresh.error(new Error('offline'));
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(card().config.image).toBe(image);
    http.get.mockReturnValueOnce(of({ data: { image: otherImage } }));
    publish();
    await vi.waitFor(() => expect(card().config.image).toBe(otherImage));
    expect(lookup()).toBe(otherImage);
    expect(http.get).toHaveBeenCalledTimes(3);
  });

  it.each([
    { age: 29_999, extra: {}, reads: 0 },
    { age: 30_000, extra: {}, reads: 1 },
    { age: -1, extra: {}, reads: 1 },
    { age: 1, extra: { component: 'TestDashboard' }, reads: 1 },
    { age: 1, extra: { hiddenEndpointKeys: ['debug'] }, reads: 1 },
  ])('rechecks only necessary UI config on re-login: %j', async ({ age, extra, reads }) => {
    const start = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
    const { http, reply } = pending();
    publish();
    expect(http.get).toHaveBeenCalledTimes(1);
    await reply(image, extra);
    await data.removeAuthData();
    await data.setAuthData(auth);
    clock.mockReturnValue(start + age);
    expect(data.device.list).toEqual([]);
    http.get.mockClear();
    http.get.mockReturnValueOnce(of({ status: 200, data: { image, ...extra } }));
    publish();
    expect(card().config.image).toBe(image);
    publish();
    expect(http.get).toHaveBeenCalledTimes(reads);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(card().config).toMatchObject({ image, ...extra });
  });

  it('retains a confirmed edit even when the first GET fails while the PATCH is pending', async () => {
    const { service, http, result } = pending();
    publish();
    const patch = new Subject<{ status: number }>();
    http.patch.mockReturnValueOnce(patch);
    const saving = service.saveDeviceConfig(card(), { image });
    result.error(new Error('offline'));
    await new Promise(resolve => setTimeout(resolve, 0));
    patch.next({ status: 200 });
    patch.complete();
    expect(await saving).toBe(true);
    expect(lookup()).toBe(image);
  });

  it('never shows a different owner the same logical card artwork', async () => {
    const { reply, http } = pending();
    publish();
    await reply(image);
    await data.removeAuthData();
    await data.setAuthData({ ...auth, uuid: 'owner-b' });
    expect(data.device.list).toEqual([]);
    data.loadGatewayData({ id: 'owner-b' } as any, [owner as any]);
    expect(card().config.image).toBe(DEFAULT_INVENTORY_IMAGE);
    expect(http.get).toHaveBeenCalledTimes(2);
    expect(lookup()).toBe(image);
  });

  it.each(['removed', 'another account', 'region', 'disabled', 'same account new session', 'different type'])
  ('cannot attach a late old receipt after %s', async change => {
    const { reply } = pending();
    publish();
    const old = card();
    if (change === 'removed') data.forgetOwnedDevice(firstId);
    if (change === 'another account') {
      await data.setAuthData({ ...auth, uuid: 'owner-b' });
      data.loadGatewayData({ id: 'owner-b' } as any, [owner as any]);
    }
    if (change === 'region') localStorage.setItem('service-region', 'Global');
    if (change === 'disabled') data.loadGatewayData(me, [{ ...owner, state: 'disabled' } as any]);
    if (change === 'same account new session') { await data.setAuthData(auth); publish(); }
    if (change === 'different type') data.loadGatewayData(me, [{ ...owner, deviceType: 'ble' } as any]);
    await reply(image);
    expect(old.config.image).toBe(DEFAULT_INVENTORY_IMAGE);
    expect(card()?.config.image).not.toBe(image);
    localStorage.setItem('service-region', 'China');
    expect(lookup()).toBeUndefined();
  });

  it('keeps a confirmed image edit ahead of an older startup GET and never caches a failed PATCH', async () => {
    const { service, http, reply } = pending();
    publish();
    http.patch.mockReturnValueOnce(of({ status: 409 }));
    expect(await service.saveDeviceConfig(card(), { image })).toBe(false);
    expect(lookup()).toBeUndefined();
    expect(await service.saveDeviceConfig(card(), { image: otherImage })).toBe(true);
    card().config.image = otherImage;
    await reply(image);
    expect(card().config.image).toBe(otherImage);
    expect(lookup()).toBe(otherImage);
  });

  it('replaces a pending shared console read with one for the refreshed card and never persists shared artwork', async () => {
    const { service, http } = createHarness([], data);
    let finish!: (value: unknown) => void;
    const receipt = (path: string) => ({ logicalDeviceId: firstId, name: 'Shared', revision: 1,
      uiConfig: { image: path }, capabilities: { canCommand: false, canEditConsole: false, commandEndpointKeys: [] } });
    const get = vi.fn().mockReturnValueOnce(new Promise(resolve => { finish = resolve; }))
      .mockResolvedValueOnce(receipt(otherImage));
    Object.assign(service, { consoles: { get } });
    service.init();
    const shared = { ...owner, share: { state: 'active', shareId: 'share-a', role: 'viewer', version: 1 } };
    data.loadGatewayData(me, [], [shared as any]);
    data.loadGatewayData(me, [], [shared as any]);
    finish(receipt(image));
    await vi.waitFor(() => expect(card().config.image).toBe(otherImage));
    expect(get).toHaveBeenCalledTimes(2);
    expect(http.get).not.toHaveBeenCalled();
    expect(lookup()).toBeUndefined();
  });
});

describe('DeviceService bbp2 state bridge', () => {
  it('maps snapshots and events into legacy device data using JSON-safe values', () => {
    const device = makeDevice();
    device.data.history = { existing: true };
    const notifications: Array<{ key: string; source?: string }> = [];
    device.subject.subscribe(event => notifications.push(event));
    const { eventStreams, service, stateStreams } = createHarness([device]);

    service.queryDevice(device);
    stateStreams.get(firstId)!.next(makeSnapshot({
      switch: true,
      counter: 9007199254740993n,
      payload: new Uint8Array([1, 2, 3]),
    }));

    expect(device.data).toMatchObject({
      switch: true,
      counter: '9007199254740993',
      payload: [1, 2, 3],
      state: 'online',
      enable: true,
      history: { existing: true },
    });
    expect(() => JSON.stringify(device.data)).not.toThrow();
    expect(notifications.at(-1)).toMatchObject({
      key: 'loaded',
      source: 'bbp2-state',
    });

    eventStreams.get(firstId)!.next({
      logicalDeviceId: firstId,
      values: {
        switch: false,
        payload: new Uint8Array([9]),
      },
    });

    expect(device.data.switch).toBe(false);
    expect(device.data.payload).toEqual([9]);
    expect(notifications.at(-1)).toMatchObject({
      key: 'loaded',
      source: 'bbp2-event',
    });

    stateStreams.get(firstId)!.next(makeSnapshot({ counter: 7 }, false));

    expect(device.data.switch).toBeUndefined();
    expect(device.data.payload).toBeUndefined();
    expect(device.data.history).toEqual({ existing: true });
    expect(device.data).toMatchObject({
      counter: 7,
      state: 'waiting',
      enable: false,
    });
  });

  it('deduplicates watchers and rebinds a refreshed device object', () => {
    const original = makeDevice();
    const {
      deviceUi,
      eventStreams,
      service,
      stateStreams,
    } = createHarness([original]);

    service.queryDevice(original);
    service.queryDevice(original);
    stateStreams.get(firstId)!.next(makeSnapshot({ switch: true }));

    const refreshed = makeDevice();
    service.queryDevice(refreshed);

    expect(deviceUi.watchState).toHaveBeenCalledTimes(1);
    expect(deviceUi.watchEvents).toHaveBeenCalledTimes(1);
    expect(refreshed.data.switch).toBe(true);

    eventStreams.get(firstId)!.next({
      logicalDeviceId: firstId,
      values: { switch: false },
    });

    expect(refreshed.data.switch).toBe(false);
    expect(original.data.switch).toBe(true);
  });

  it('keeps devices isolated and disposes bridge subscriptions on auth expiry', () => {
    const first = makeDevice(firstId);
    const second = makeDevice(secondId);
    const {
      authDataExpire,
      eventStreams,
      service,
      stateStreams,
    } = createHarness([first, second]);
    service.init();

    service.queryDevice(first);
    service.queryDevice(second);
    stateStreams.get(firstId)!.next(makeSnapshot({ temperature: 21 }));
    stateStreams.get(secondId)!.next(makeSnapshot({ temperature: 30 }));

    expect(first.data.temperature).toBe(21);
    expect(second.data.temperature).toBe(30);

    authDataExpire.next(true);
    eventStreams.get(firstId)!.next({
      logicalDeviceId: firstId,
      values: { temperature: 99 },
    });

    expect(first.data.temperature).toBe(21);
    expect(second.data.temperature).toBe(30);
  });

  it('observes realtime queries without waking devices or sending an rt endpoint command', () => {
    const device = makeDevice();
    const { deviceUi, service } = createHarness([device]);

    service.queryRealtimeData(device, { rt: ['temperature'] });

    expect(deviceUi.connect).not.toHaveBeenCalled();
    expect(deviceUi.watchState).toHaveBeenCalledWith(firstId);
    expect(deviceUi.sendCommand).not.toHaveBeenCalled();
  });

  it('persists V2 interface configuration through the authenticated endpoint', async () => {
    const device = makeDevice();
    const { http, service } = createHarness([device]);
    expect(await service.saveDeviceConfig(device, { component: 'Layouter2Component' })).toBe(true);
    expect(http.patch).toHaveBeenCalledWith(expect.stringContaining('/ui-config'), { component: 'Layouter2Component' });
    expect(http.post).not.toHaveBeenCalled();
  });

  it('saves a V2 display name without sending credentials to the legacy config endpoint', async () => {
    const device = makeDevice();
    const { http, service } = createHarness([device]);
    expect(await service.saveDeviceConfig(device, { customName: '蓝牙音响' })).toBe(true);
    expect(http.patch).toHaveBeenCalledWith(expect.stringContaining('/ui-config'), { customName: '蓝牙音响' });
    expect(http.post).not.toHaveBeenCalled();
  });

  it('restores the saved UI component on startup without replacing V2 transport fields', async () => {
    const data = new DataService();
    await data.setAuthData(auth);
    data.loadGatewayData(me, [owner as any]);
    const device = data.getDevice(firstId)!;
    const notifications: Array<{ key: string; source?: string }> = [];
    device.subject.subscribe(event => notifications.push(event));
    const {
      http,
      service,
    } = createHarness([device], data);
    http.get.mockReturnValue(of({
      status: 200,
      data: {
        component: 'Customizer',
        customName: '蓝牙音响',
        image: 'saved-image',
        mode: 'mqtt',
        broker: 'legacy-broker',
      },
    }));

    service.init();
    data.initCompleted.next(true);

    await vi.waitFor(() => {
      expect(device.config.component).toBe('Customizer');
    });
    expect(device.config).toMatchObject({
      component: 'Customizer',
      customName: '蓝牙音响',
      image: 'saved-image',
      mode: 'bbp2',
      broker: 'blinker',
    });
    expect(notifications.at(-1)).toMatchObject({
      key: 'component',
      source: 'config',
    });
    expect(http.get).toHaveBeenCalledWith(expect.stringContaining('/ui-config'));
  });
});
