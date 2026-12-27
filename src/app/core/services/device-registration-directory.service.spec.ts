import '@angular/compiler';
import { HttpHeaders, HttpResponse } from '@angular/common/http';
import { BehaviorSubject, delay, NEVER, of, Subject, throwError } from 'rxjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Capacitor } from '@capacitor/core';
import { environment } from '../../../environments/environment';
import { DataService } from './data.service';
import { DeviceRegistrationDirectoryService } from './device-registration-directory.service';
import { DeviceblockListComponent } from '../../home/components/deviceblock-list/deviceblock-list';
import { API } from '../../configs/api.config';
import { GatewayHttpError } from '../model/response.model';
import { bleControllerCredentialChanges, CapacitorBleControllerCredentialStore } from '../device-v2/ble-direct/credential-store';
import { BleDirectCrypto } from '../device-v2/ble-direct/crypto';
import { base64UrlEncode } from '../device-v2/ble-direct/wire';
import { SecureStorage } from '@aparajita/capacitor-secure-storage';

const stored = vi.hoisted(() => new Map<string, string>());
vi.mock('@aparajita/capacitor-secure-storage', () => ({ SecureStorage: {
  getItem: vi.fn(async (key: string) => stored.get(key) ?? null),
  setItem: vi.fn(async (key: string, value: string) => { stored.set(key, value); }),
  removeItem: vi.fn(async (key: string) => { stored.delete(key); }),
  keys: vi.fn(async () => [...stored.keys()]),
} }));

const labBuild = {
  production: true, labOtaEnabled: true, labRegistrationDirectory: true,
  gatewayBaseUrl: 'http://192.168.0.195:17000',
};
const original = Object.keys(labBuild).map(key => [key, Object.getOwnPropertyDescriptor(environment, key)] as const);
const cloud = 'device_11111111-1111-4111-8111-111111111111', ble = 'ble_AgICAgICAgICAgICAgICAg';
const ids = [ble, cloud];
const card = (id: string) => ({ id, tenantId: 'same', cloudEnabled: id === cloud, config: { mode: 'bbp2', isShared: false } });
function response(id: string, extra = {}) {
  return new HttpResponse({ status: 200, headers: new HttpHeaders({ 'Cache-Control': 'private, no-store' }),
    body: { status: 200, data: { contract: 'access-registration-binding-read-v1', logicalDeviceId: id,
      observedAtUtc: '2026-11-24T08:00:00.000Z', state: 'committed-current',
      binding: {
        rootBindingId: 'AQEBAQEBAQEBAQEBAQEBAQ', bindingRevision: 1,
        materialOwnerLogicalDeviceId: ble, sourceLogicalDeviceId: ble, targetLogicalDeviceId: cloud,
        sourceProduct: 'ble_direct', targetProduct: 'cloud', accessEpoch: 1, adminCredentialVersion: 1,
        cloudCredentialVersion: 1, proofKind: 'app-verified-installation-service-reconciled-v1', ...extra,
      } } } });
}
function fixture() {
  const data = new DataService(), active = new BehaviorSubject(true);
  vi.spyOn(data as any, 'persistAuthData').mockResolvedValue(undefined);
  data.auth = { uuid: 'owner', accessToken: 'test', refreshToken: 'fixture', tokenType: 'Bearer' };
  data.device = { dict: { [cloud]: card(cloud), [ble]: card(ble) }, list: ids.slice() };
  const get = vi.fn((url: string) => of(response(url.includes(cloud) ? cloud : ble)));
  const directory = new DeviceRegistrationDirectoryService({ get } as any, data, { active } as any);
  return { get, data, active, directory, refresh: () => directory.refresh(new AbortController().signal) };
}

// Use the production credential-store notifications, including both references to
// one root. Only the native secure-storage adapter and HTTP transport are fakes.
async function presenceFixture(shared = true) {
  const h = fixture();
  const bytes = (n: number, b: number) => new Uint8Array(n).fill(b);
  const store = new CapacitorBleControllerCredentialStore(() => ({ authority: API.BASE_URL, accountId: 'owner' }));
  await store.save({ source: 'wifiprov', state: 'active', logicalDeviceId: cloud,
    deviceInstanceId: bytes(16, 1), accessEpoch: 1, controllerId: bytes(16, 2), controllerSecret: bytes(32, 3),
    credentialVersion: 1, permissions: 15, cloudContext: { credentialVersion: 1, locator: base64UrlEncode(bytes(16, 4)) },
    intentId: new Uint8Array(), commitId: new Uint8Array(), receipt: new Uint8Array() });
  const key = { state: 'current' as const, accessEpoch: 1, version: 2, key: bytes(16, 10) };
  const rootBindingId = base64UrlEncode(bytes(16, 6));
  const pair = { rootBindingId, materialOwnerLogicalDeviceId: cloud, sourceLogicalDeviceId: cloud,
    targetLogicalDeviceId: ble, sourceProduct: 'cloud', targetProduct: 'ble_direct' };
  h.get.mockImplementation(url => of(response(url.includes(cloud) ? cloud : ble, pair)));
  if (shared) {
    const expectedRoot = { deviceInstanceId: base64UrlEncode(bytes(16, 1)), accessEpoch: 1,
      controllerId: base64UrlEncode(bytes(16, 2)), credentialVersion: 1 as const,
      adminFingerprint: base64UrlEncode(await new BleDirectCrypto().adminFingerprint(bytes(16, 2), bytes(32, 3))),
      cloudCredentialVersion: 1 };
    const intentId = base64UrlEncode(bytes(16, 7));
    await store.prepareAccessRegistrationReference({ sourceLogicalDeviceId: cloud, targetLogicalDeviceId: ble,
      rootBindingId, bindingRevision: 1, intentId, commitId: bytes(16, 8), expectedRoot });
    await store.confirmAccessRegistrationReference(ble, intentId);
    for (const id of ids) await store.applyRegistrationPresence({ contract: 'access-registration-presence-v1',
      logicalDeviceId: id, rootBindingId, bindingRevision: 1, expectedRoot, materialOwnerLogicalDeviceId: cloud,
      canWritePresence: id === cloud, keys: [] });
  }
  await h.refresh();
  const old = h.directory.alternate(cloud);
  expect(old?.ble).toBe(ble);
  h.get.mockClear();
  return { ...h, old, store, rootBindingId, rotate: () => shared
    ? store.replaceRegistrationPresenceKeys(cloud, [key]) : store.replacePresenceKeys(cloud, [key]) };
}

describe('foreground Android lab registration directory', () => {
  beforeEach(() => {
    stored.clear();
    Object.assign(environment, labBuild);
    vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(true);
    vi.spyOn(Capacitor, 'getPlatform').mockReturnValue('android');
    vi.stubGlobal('localStorage', { getItem: () => null });
  });
  it.each([true, false])('checks a visible pair once after nearby key rotation (shared=%s)', async shared => {
    const h = await presenceFixture(shared);
    try {
      await h.rotate();
      await Promise.resolve();
      expect(h.get).toHaveBeenCalledTimes(2);
      expect(h.directory.project(ids)).toEqual([cloud]);
      expect(h.directory.alternate(cloud)).not.toBe(h.old);
      await h.rotate();
      expect(h.get).toHaveBeenCalledTimes(2);
    } finally { h.directory.ngOnDestroy(); }
  });

  it.each(['background', 'account', 'failed', 'disagree'] as const)(
    'never brings back the previous pair across a presence change (%s)', async condition => {
      const h = await presenceFixture();
      try {
        vi.mocked(SecureStorage.setItem).mockImplementationOnce(async (key, value) => {
          expect(h.directory.project(ids)).toEqual(ids);
          expect(h.get).not.toHaveBeenCalled();
          if (condition === 'failed') throw Error('write failed');
          if (condition === 'background') h.active.next(false);
          if (condition === 'account') { (h.data as any)._sessionEpoch++; h.data.authDataChanged.next(); }
          if (condition === 'disagree') h.get.mockReturnValueOnce(of(response(ble, { bindingRevision: 2 })));
          stored.set(key, value);
        });
        if (condition === 'failed') await expect(h.rotate()).rejects.toThrow();
        else await h.rotate();
        await Promise.resolve();
        expect(h.get).toHaveBeenCalledTimes(condition === 'disagree' ? 2 : 0);
        expect(h.directory.project(ids)).toEqual(ids);
        expect(h.directory.alternate(cloud)).toBeUndefined();
      } finally { h.directory.ngOnDestroy(); }
    });

  it.each([true, false])('keeps the old link retired if a nearby key write fails during renewal (shared=%s)', async shared => {
    const h = await presenceFixture(shared);
    const observer = vi.fn(), subscription = bleControllerCredentialChanges.subscribe(observer);
    try {
      vi.mocked(SecureStorage.setItem).mockImplementationOnce(async () => {
        expect(h.directory.alternate(cloud)).toBeUndefined();
        expect(await h.data.replaceAuthData(h.data.auth!, {
          accessToken: 'renewed', refreshToken: 'new-refresh', tokenType: 'Bearer',
        })).toBe(true);
        throw Error('nearby write failed');
      });
      await expect(h.rotate()).rejects.toThrow('nearby write failed');
      if (!shared) expect(observer).not.toHaveBeenCalled();
      expect(h.get).not.toHaveBeenCalled();
      expect(h.directory.project(ids)).toEqual(ids);
    } finally { subscription.unsubscribe(); h.directory.ngOnDestroy(); }
  });

  it.each([true, false])('uses only the final room after nearby keys are committed (shared=%s)', async shared => {
    const h = await presenceFixture(shared);
    try {
      vi.mocked(SecureStorage.setItem).mockImplementationOnce(async (key, value) => {
        h.directory.reconcileVisible([cloud]);
        h.directory.reconcileVisible(ids);
        expect(h.get).not.toHaveBeenCalled();
        stored.set(key, value);
      });
      await h.rotate();
      await Promise.resolve();
      expect(h.get).toHaveBeenCalledTimes(2);
      expect(h.directory.project(ids)).toEqual([cloud]);
      expect(h.directory.alternate(cloud)).not.toBe(h.old);
    } finally { h.directory.ngOnDestroy(); }
  });

  it.each([true, false])('defers even a replacement inventory during a nearby key write (shared=%s)', async shared => {
    const h = await presenceFixture(shared);
    try {
      vi.mocked(SecureStorage.setItem).mockImplementationOnce(async (key, value) => {
        h.data.deviceDataLoader.next(true);
        await h.refresh();
        expect(h.get).not.toHaveBeenCalled();
        expect(h.directory.project(ids)).toEqual(ids);
        stored.set(key, value);
      });
      await h.rotate();
      await Promise.resolve();
      expect(h.get).toHaveBeenCalledTimes(2);
      expect(h.directory.project(ids)).toEqual([cloud]);
    } finally { h.directory.ngOnDestroy(); }
  });

  it('allows an explicit new read after a nearby write has failed and fully settled', async () => {
    const h = await presenceFixture(false);
    try {
      vi.mocked(SecureStorage.setItem).mockRejectedValueOnce(Error('storage refused'));
      await expect(h.rotate()).rejects.toThrow('storage refused');
      expect(h.get).not.toHaveBeenCalled();
      await h.refresh();
      expect(h.get).toHaveBeenCalledTimes(2);
      expect(h.directory.alternate(cloud)).not.toBe(h.old);
      expect(h.directory.project(ids)).toEqual([cloud]);
    } finally { h.directory.ngOnDestroy(); }
  });

  it('keeps a retired root separate and does not refetch its old server pair', async () => {
    const h = await presenceFixture();
    try {
      await h.store.invalidateRootReferences(h.rootBindingId);
      expect(h.directory.project(ids)).toEqual(ids);
      expect(h.get).not.toHaveBeenCalled();
    } finally { h.directory.ngOnDestroy(); }
  });
  it.each(['invalidate', 'delete'])('does not revive an old pair on a name-only inventory event after %s', async action => {
    const h = await presenceFixture();
    try {
      if (action === 'invalidate') await h.store.invalidateRootReferences(h.rootBindingId);
      else await h.store.removeDeletedRegistration(ble);
      h.data.updateDeviceV2DisplayMetadata({ logicalDeviceId: cloud, name: 'Renamed', revision: 2, capabilities: [] });
      // The card component refreshes on deviceDataLoader even for a rename.
      await h.refresh();
      expect(h.data.device.dict[cloud].name).toBe('Renamed');
      expect(h.directory.project(ids)).toEqual(ids);
      expect(h.get).not.toHaveBeenCalled();
      // A full inventory replaces card objects even when the same IDs reappear.
      h.data.loadGatewayData({ id: 'owner' } as any, ids.map(id => ({ logicalDeviceId: id,
        tenantId: 'same', state: 'active', name: id, cloudEnabled: id === cloud })) as any);
      await h.refresh();
      expect(h.get).toHaveBeenCalledTimes(2);
      expect(h.directory.project(ids)).toEqual([cloud]);
      expect(h.directory.alternate(cloud)).not.toBe(h.old);
    } finally { h.directory.ngOnDestroy(); }
  });
  it.each(['invalidate', 'delete'])('%s one registration without splitting an independent pair', async action => {
    const h = await presenceFixture();
    const otherCloud = 'device_22222222-2222-4222-8222-222222222222';
    const otherBle = 'ble_' + base64UrlEncode(new Uint8Array(16).fill(3));
    const list = [...ids, otherBle, otherCloud];
    h.data.device = { list, dict: { ...h.data.device.dict,
      [otherBle]: card(otherBle), [otherCloud]: { ...card(otherCloud), cloudEnabled: true } } };
    const originalRead = h.get.getMockImplementation()!;
    h.get.mockImplementation(url => {
      const id = url.split('/').at(-2)!;
      if (ids.includes(id)) return originalRead(url);
      return of(response(id, {
        rootBindingId: base64UrlEncode(new Uint8Array(16).fill(4)), materialOwnerLogicalDeviceId: otherCloud,
        sourceLogicalDeviceId: otherCloud, targetLogicalDeviceId: otherBle,
        sourceProduct: 'cloud', targetProduct: 'ble_direct',
      }));
    });
    try {
      await h.refresh();
      expect(h.directory.project(list)).toEqual([cloud, otherCloud]);
      const unaffected = h.directory.alternate(otherCloud);
      h.get.mockClear();
      if (action === 'invalidate') await h.store.invalidateRootReferences(h.rootBindingId);
      else await h.store.removeDeletedRegistration(ble);
      expect(h.directory.alternate(cloud)).toBeUndefined();
      expect(h.directory.project(list)).toEqual([...ids, otherCloud]);
      expect(h.directory.alternate(otherCloud)).toBe(unaffected);
      expect(h.get).not.toHaveBeenCalled();
      // The old response is still available. Do not revive it on renewal.
      expect(await h.data.replaceAuthData(h.data.auth!, {
        accessToken: 'renewed', refreshToken: 'new-refresh', tokenType: 'Bearer',
      })).toBe(true);
      await vi.waitFor(() => expect(h.directory.project(list)).toEqual([...ids, otherCloud]));
      expect(h.get.mock.calls.map(([url]) => url.split('/').at(-2)).sort()).toEqual([otherBle, otherCloud].sort());
      expect(h.directory.alternate(otherCloud)).not.toBe(unaffected);
      h.get.mockClear();
      h.data.updateDeviceV2DisplayMetadata({ logicalDeviceId: otherCloud, name: 'Renamed', revision: 2, capabilities: [] });
      await h.refresh();
      expect(h.directory.project(list)).toEqual([...ids, otherCloud]);
      expect(h.get.mock.calls.map(([url]) => url.split('/').at(-2)).sort()).toEqual([otherBle, otherCloud].sort());
      h.active.next(false);
      expect(h.directory.project(list)).toEqual(list);
    } finally { h.directory.ngOnDestroy(); }
  });
  afterEach(() => {
    for (const [key, descriptor] of original) {
      if (descriptor) Object.defineProperty(environment, key, descriptor);
      else Reflect.deleteProperty(environment, key);
    }
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('projects both visible members without persisting, reordering, or changing editing inputs', async () => {
    const h = fixture();
    await h.refresh();
    expect(h.get).toHaveBeenCalledTimes(2);
    expect(h.directory.project(ids)).toEqual([cloud]);
    expect(h.directory.project([ble])).toEqual([ble]);
    expect(h.data.device.list).toEqual(ids);
    const begin = vi.fn(), editing = vi.fn(() => false), navigate = vi.fn();
    const view = Object.assign(Object.create(DeviceblockListComponent.prototype), {
      dataService: h.data, directory: h.directory, appActive: true,
      router: { url: '/home/device', navigate },
      deviceUi: { isOnline: () => false },
      cardEditor: { active: () => true, begin, editing, isEditingView: () => true, order: (_: unknown, order: string[]) => order },
    });
    expect(view.deviceDataList).toEqual([cloud]);
    view.onContextMenu(ble, { preventDefault() {} }, h.data.device.dict[ble]);
    expect(begin).not.toHaveBeenCalled();
    const route = view.registeredBle(cloud), event = { stopPropagation: vi.fn() };
    view.openRegisteredBle(route, event);
    expect(navigate).toHaveBeenCalledExactlyOnceWith(['/device', ble]);
    await h.refresh();
    view.openRegisteredBle(route, event);
    expect(navigate).toHaveBeenCalledOnce();
    h.data.device.dict[ble].config.isShared = true;
    expect(view.deviceDataList).toEqual(ids);
    expect(view.registeredBle(cloud)).toBeUndefined();
    h.data.device.dict[ble].config.isShared = false;
    view.onContextMenu(cloud, { preventDefault() {} }, h.data.device.dict[cloud]);
    expect(begin).toHaveBeenCalledWith(undefined, ids, cloud);
    editing.mockReturnValue(true);
    expect(view.deviceDataList).toEqual(ids);
    h.directory.ngOnDestroy();
  });

  it('never reads for a disabled profile, shared card, missing tenant or offline catalog', async () => {
    const h = fixture();
    Object.assign(environment, { labRegistrationDirectory: false });
    await h.refresh();
    Object.assign(environment, { labRegistrationDirectory: true });
    h.data.device.dict[cloud].config.isShared = true;
    await h.refresh();
    h.data.device.dict[cloud].config.isShared = false;
    delete h.data.device.dict[cloud].tenantId;
    await h.refresh();
    h.data.device.dict[cloud] = card(cloud);
    h.data.deviceLoadError.next(Error('offline'));
    await h.refresh();
    expect(h.get).not.toHaveBeenCalled();
    expect(h.directory.project(ids)).toEqual(ids);
    h.directory.ngOnDestroy();
  });

  it('does not query a mixed view with no eligible same-tenant pair', async () => {
    const h = fixture();
    h.data.device.dict[ble].tenantId = 'unrelated';
    await h.refresh();
    expect(h.get).not.toHaveBeenCalled();
    h.data.device.dict[ble].tenantId = 'same';
    await h.directory.refresh(new AbortController().signal, [cloud]);
    expect(h.get).not.toHaveBeenCalled();
    h.directory.ngOnDestroy();
  });

  it('reads one BLE candidate and only its named visible Cloud peer in a large directory', async () => {
    const h = fixture();
    for (let index = 1; index <= 100; index++) {
      const id = 'device_22222222-2222-4222-8222-' + String(index).padStart(12, '0');
      h.data.device.list.push(id);
      h.data.device.dict[id] = { ...card(id), cloudEnabled: true };
    }
    await h.refresh();
    expect(h.get).toHaveBeenCalledTimes(2);
    expect(h.get.mock.calls[0][0]).toContain('/' + ble + '/registration-binding');
    expect(h.get.mock.calls[1][0]).toContain('/' + cloud + '/registration-binding');
    expect(h.directory.project(h.data.device.list)).toEqual(h.data.device.list.filter(id => id !== ble));
    h.directory.ngOnDestroy();
  });

  it('checks the smaller side in each tenant before unrelated reads exhaust the directory budget', async () => {
    vi.useFakeTimers();
    const h = fixture();
    const otherCloud = 'device_22222222-2222-4222-8222-222222222222';
    const otherBle = 'ble_' + base64UrlEncode(new Uint8Array(16).fill(3));
    const add = (id: string, tenantId: string, cloudEnabled: boolean) => {
      h.data.device.list.push(id);
      h.data.device.dict[id] = { ...card(id), tenantId, cloudEnabled };
    };
    add(otherCloud, 'second', true);
    add(otherBle, 'second', false);
    for (let i = 0; i < 28; i++) {
      add('device_33333333-3333-4333-8333-' + String(i).padStart(12, '0'), 'same', true);
      add('ble_' + base64UrlEncode(new Uint8Array(16).fill(10 + i)), 'second', false);
    }
    const actual: string[] = [];
    h.get.mockImplementation(url => {
      const id = url.split('/').at(-2)!;
      actual.push(id);
      const res = response(id, id === otherCloud || id === otherBle ? {
        rootBindingId: base64UrlEncode(new Uint8Array(16).fill(4)), materialOwnerLogicalDeviceId: otherCloud,
        sourceLogicalDeviceId: otherCloud, targetLogicalDeviceId: otherBle,
        sourceProduct: 'cloud', targetProduct: 'ble_direct', cloudCredentialVersion: 2,
      } : {});
      if (![cloud, ble, otherCloud, otherBle].includes(id)) {
        Object.assign(res.body!.data, { state: 'unbound', binding: null });
      }
      return of(res).pipe(delay(1100));
    });
    try {
      const pending = h.refresh();
      await vi.advanceTimersByTimeAsync(8100);
      await pending;
      expect(h.directory.alternate(cloud)?.ble).toBe(ble);
      expect(h.directory.alternate(otherCloud)?.ble).toBe(otherBle);
      expect(actual.sort()).toEqual([cloud, ble, otherCloud, otherBle].sort());
      expect(h.directory.project(h.data.device.list)).toEqual(h.data.device.list.filter(id => id !== ble && id !== otherBle));
    } finally { h.directory.ngOnDestroy(); }
  });

  it('finishes both pairs on first sync when one slow peer overlaps another independent pair', async () => {
    vi.useFakeTimers();
    const h = fixture();
    const secondCloud = 'device_22222222-2222-4222-8222-222222222222';
    const secondBle = 'ble_' + base64UrlEncode(new Uint8Array(16).fill(3));
    h.data.device.list.push(secondBle, secondCloud);
    h.data.device.dict[secondBle] = card(secondBle);
    h.data.device.dict[secondCloud] = { ...card(secondCloud), cloudEnabled: true };
    const latency: Record<string, number> = { [ble]: 1200, [cloud]: 3800, [secondBle]: 200, [secondCloud]: 3350 };
    const reads: string[] = [];
    h.get.mockImplementation(url => {
      const id = url.split('/').at(-2)!;
      reads.push(id);
      const second = id === secondBle || id === secondCloud;
      const result = response(id, second ? {
        rootBindingId: base64UrlEncode(new Uint8Array(16).fill(4)), materialOwnerLogicalDeviceId: secondCloud,
        sourceLogicalDeviceId: secondCloud, targetLogicalDeviceId: secondBle,
        sourceProduct: 'cloud', targetProduct: 'ble_direct', cloudCredentialVersion: 2,
      } : {});
      return of(result).pipe(delay(latency[id]));
    });
    try {
      const pending = h.refresh();
      expect(reads).toEqual([ble]); // Probe once before scheduling additional cards.
      await vi.advanceTimersByTimeAsync(4800);
      expect(h.directory.project(h.data.device.list)).toEqual(h.data.device.list);
      await vi.advanceTimersByTimeAsync(3300);
      await pending;
      expect(reads.sort()).toEqual([...h.data.device.list].sort());
      expect(h.directory.project(h.data.device.list)).toEqual([cloud, secondCloud]);
      expect(h.directory.alternate(cloud)?.ble).toBe(ble);
      expect(h.directory.alternate(secondCloud)?.ble).toBe(secondBle);
    } finally { h.directory.ngOnDestroy(); }
  });

  it('stops the queue on a network failure and ignores late peers after the next inventory arrives', async () => {
    const h = fixture();
    const waiting = new Subject<ReturnType<typeof response>>();
    const failure = new Subject<ReturnType<typeof response>>();
    const extraBle: string[] = [];
    for (let n = 3; n <= 6; n++) {
      const extra = 'ble_' + base64UrlEncode(new Uint8Array(16).fill(n));
      const owner = 'device_' + base64UrlEncode(new Uint8Array(16).fill(n));
      extraBle.push(extra);
      h.data.device.list.push(extra, owner);
      h.data.device.dict[extra] = card(extra);
      h.data.device.dict[owner] = { ...card(owner), cloudEnabled: true };
    }
    const reads: string[] = [];
    h.get.mockImplementation(url => {
      const id = url.split('/').at(-2)!;
      reads.push(id);
      if (id === ble || id === cloud) return of(response(id));
      return id === extraBle[0] ? failure : waiting;
    });
    try {
      const pending = h.refresh();
      await vi.waitFor(() => expect(reads).toEqual([ble, ...extraBle]));
      // The first WiFi peer is already queued but all four slots are occupied.
      failure.error({ httpStatus: 0 });
      await pending;
      expect(reads).toEqual([ble, ...extraBle]);
      expect(h.directory.alternate(cloud)).toBeUndefined();
      h.data.device = { dict: { [cloud]: card(cloud), [ble]: card(ble) }, list: ids.slice() };
      h.data.deviceDataLoader.next(true);
      await h.refresh();
      const current = h.directory.alternate(cloud);
      expect(current?.ble).toBe(ble);
      waiting.next(response(extraBle[1], { materialOwnerLogicalDeviceId: extraBle[1],
        sourceLogicalDeviceId: extraBle[1], bindingRevision: 2 }));
      await Promise.resolve();
      expect(h.directory.alternate(cloud)).toBe(current);
      expect(reads).toEqual([ble, ...extraBle, ...ids]);
    } finally { h.directory.ngOnDestroy(); }
  });

  it.each([true, false])('does not pick a winner when two cards claim the same binding and peer (Cloud first=%s)',
    async fromCloud => {
      const h = fixture();
      const extra = (n: number, enabled: boolean) => {
        const id = (enabled ? 'device_' : 'ble_') + base64UrlEncode(new Uint8Array(16).fill(n));
        h.data.device.list.push(id);
        h.data.device.dict[id] = { ...card(id), cloudEnabled: enabled };
        return id;
      };
      const first = fromCloud ? cloud : ble, peer = fromCloud ? ble : cloud;
      const second = extra(3, fromCloud);
      extra(4, !fromCloud);
      extra(5, !fromCloud);
      h.get.mockImplementation(url => {
        const id = url.split('/').at(-2)!;
        const source = id === peer ? first : id;
        return of(response(id, { materialOwnerLogicalDeviceId: source,
          sourceLogicalDeviceId: source, targetLogicalDeviceId: peer,
          sourceProduct: fromCloud ? 'cloud' : 'ble_direct', targetProduct: fromCloud ? 'ble_direct' : 'cloud' }));
      });
      try {
        for (const reverse of [false, true]) {
          if (reverse) h.data.device.list.reverse();
          h.get.mockClear();
          await h.refresh();
          expect(h.get.mock.calls.map(([url]) => url.split('/').at(-2)).sort()).toEqual([first, second, peer].sort());
          expect(h.directory.project(h.data.device.list)).toEqual(h.data.device.list);
          expect(h.directory.alternate(cloud)).toBeUndefined();
        }
      } finally { h.directory.ngOnDestroy(); }
    });

  it.each([ble, cloud])('keeps a separate verified pair when the gateway no longer sees %s', async missing => {
    const h = fixture();
    const otherBle = 'ble_' + base64UrlEncode(new Uint8Array(16).fill(3));
    const otherCloud = 'device_22222222-2222-4222-8222-222222222222';
    const list = [...ids, otherBle, otherCloud];
    const rows = list.map(id => {
      const wifi = id === cloud || id === otherCloud;
      return { logicalDeviceId: id, name: id, tenantId: 'same', state: 'active',
        deviceType: wifi ? 'diy' : 'ble', cloudEnabled: wifi, gatewayRouted: false,
        cloudReachable: false, cloudLastSeenAt: null };
    });
    let absent = false;
    h.get.mockImplementation(url => {
      const id = url.split('/').at(-2)!;
      if (absent && id === missing) return throwError(() => new GatewayHttpError({
        httpStatus: 404, code: 'NOT_FOUND', message: 'Device access request failed',
      }));
      return of(response(id, ids.includes(id) ? {} : {
        rootBindingId: base64UrlEncode(new Uint8Array(16).fill(4)), materialOwnerLogicalDeviceId: otherCloud,
        sourceLogicalDeviceId: otherCloud, targetLogicalDeviceId: otherBle,
        sourceProduct: 'cloud', targetProduct: 'ble_direct',
      }));
    });
    try {
      h.data.loadGatewayData({ id: 'owner' } as any, rows as any);
      await h.refresh();
      expect(h.directory.project(list)).toEqual([cloud, otherCloud]);
      const old = h.directory.alternate(otherCloud);
      // Another phone removed one registration after this inventory was read.
      absent = true;
      h.get.mockClear();
      await h.refresh();
      expect(h.directory.alternate(cloud)).toBeUndefined();
      expect(h.directory.project(list)).toEqual([...ids, otherCloud]);
      expect(h.directory.alternate(otherCloud)?.ble).toBe(otherBle);
      expect(h.directory.alternate(otherCloud)).not.toBe(old);
      expect(h.data.device.list).toEqual(list);
      expect(h.get.mock.calls.filter(([url]) => url === API.DEVICE_V2.REGISTRATION_BINDING(missing))).toHaveLength(1);
    } finally { h.directory.ngOnDestroy(); }
  });

  it.each([{ code: 'HTTP_404' }, { code: 'NOT_FOUND', retryAfterSeconds: 10 }])(
    'stops discovery on a route 404 or a gateway backoff (%o)', async failure => {
      const h = fixture(), other = 'device_33333333-3333-4333-8333-333333333333';
      h.data.device.list.push(other);
      h.data.device.dict[other] = { ...card(other), cloudEnabled: true };
      h.get.mockReturnValueOnce(throwError(() => new GatewayHttpError({
        httpStatus: 404, message: 'Not Found', ...failure,
      })));
      try {
        await h.refresh();
        expect(h.get).toHaveBeenCalledTimes(1);
        expect(h.directory.alternate(cloud)).toBeUndefined();
      } finally { h.directory.ngOnDestroy(); }
    });

  it.each([401, 403, 404, 429, 503])('stops an unsupported or rejected directory read (%i) and retires the previous pair', async httpStatus => {
    const h = fixture();
    const other = 'device_33333333-3333-4333-8333-333333333333';
    h.data.device.list.push(other);
    h.data.device.dict[other] = { ...card(other), cloudEnabled: true };
    await h.refresh();
    expect(h.directory.project(ids)).toEqual([cloud]);
    h.get.mockClear();
    h.get.mockReturnValueOnce(throwError(() => ({ httpStatus })));
    await h.refresh();
    expect(h.get).toHaveBeenCalledTimes(1);
    expect(h.directory.project(ids)).toEqual(ids);
    expect(h.directory.alternate(cloud)).toBeUndefined();
    h.directory.ngOnDestroy();
  });

  it('does not follow an invisible or foreign peer named in a server response', async () => {
    const h = fixture();
    const foreign = 'device_33333333-3333-4333-8333-333333333333';
    const other = 'device_44444444-4444-4444-8444-444444444444';
    h.data.device.list.push(foreign, other);
    h.data.device.dict[foreign] = { ...card(foreign), cloudEnabled: true, tenantId: 'foreign' };
    h.data.device.dict[other] = { ...card(other), cloudEnabled: true };
    h.get.mockReturnValueOnce(of(response(ble, { targetLogicalDeviceId: foreign })));
    await h.refresh();
    expect(h.get).toHaveBeenCalledTimes(1);
    expect(h.directory.project(ids)).toEqual(ids);
    h.directory.ngOnDestroy();
  });

  it.each(['background', 'same-id inventory', 'account', 'network failure'])('drops a late read after %s', async change => {
    const h = fixture();
    await h.refresh();
    const late = new Subject<ReturnType<typeof response>>();
    h.get.mockReturnValueOnce(late);
    const pending = h.refresh();
    expect(h.directory.project(ids)).toEqual(ids);
    if (change === 'background') h.active.next(false);
    if (change === 'same-id inventory') h.data.deviceDataLoader.next(true);
    if (change === 'account') {
      (h.data as any)._sessionEpoch++;
      h.data.authDataChanged.next();
    }
    if (change === 'network failure') h.data.deviceLoadError.next(Error('offline'));
    late.next(response(ble));
    await pending;
    expect(h.directory.project(ids)).toEqual(ids);
    h.directory.ngOnDestroy();
  });

  it('requires fresh two-sided evidence after a committed account replacement and a late old read', async () => {
    const h = fixture();
    const oldRead = new Subject<ReturnType<typeof response>>();
    const currentBle = new Subject<ReturnType<typeof response>>();
    const currentCloud = new Subject<ReturnType<typeof response>>();
    h.get.mockImplementation(() => oldRead);
    const pending = h.refresh();
    try {
      const oldRequests = h.get.mock.calls.length;
      expect(oldRequests).toBeGreaterThan(0);
      expect(await h.data.setAuthData({ uuid: 'replacement-owner', accessToken: 'replacement-access',
        refreshToken: 'replacement-refresh', tokenType: 'Bearer' })).toBe(true);
      expect(h.data.isAuthCommitted).toBe(true);
      oldRead.next(response(ble));
      await pending;
      expect(h.directory.project(ids)).toEqual(ids);
      expect(h.directory.alternate(cloud)).toBeUndefined();
      expect(h.get).toHaveBeenCalledTimes(oldRequests);

      h.data.loadGatewayData({ id: 'replacement-owner' } as any, ids.map(id => ({ logicalDeviceId: id,
        tenantId: 'same', state: 'active', name: id, cloudEnabled: id === cloud })) as any);
      h.get.mockImplementation(url => url.includes(cloud) ? currentCloud : currentBle);
      const refreshed = h.refresh();
      currentBle.next(response(ble, { bindingRevision: 2 }));
      await vi.waitFor(() => expect(h.get).toHaveBeenCalledTimes(oldRequests + 2));
      expect(h.directory.project(ids)).toEqual(ids);
      expect(h.directory.alternate(cloud)).toBeUndefined();
      currentCloud.next(response(cloud, { bindingRevision: 2 }));
      await refreshed;
      expect(h.directory.project(ids)).toEqual([cloud]);
      expect(h.directory.alternate(cloud)?.ble).toBe(ble);
      expect(h.data.auth?.uuid).toBe('replacement-owner');
    } finally {
      h.directory.ngOnDestroy();
      oldRead.complete(); currentBle.complete(); currentCloud.complete();
      await pending;
    }
  });

  it('fails closed for foreign response fields or a hung endpoint', async () => {
    const h = fixture();
    vi.useFakeTimers();
    h.get.mockReturnValueOnce(of(response(ble, { unexpected: true })));
    await h.refresh();
    expect(h.directory.project(ids)).toEqual(ids);
    h.get.mockReturnValueOnce(NEVER);
    const pending = h.refresh();
    await vi.advanceTimersByTimeAsync(4100);
    await pending;
    expect(h.directory.project(ids)).toEqual(ids);
    h.directory.ngOnDestroy();
  });
});
