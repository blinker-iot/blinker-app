import '@angular/compiler';
import { webcrypto } from 'node:crypto';

import { provideHttpClient } from '@angular/common/http';
import {
  HttpTestingController,
  provideHttpClientTesting,
} from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { API, isGatewayUrl } from '../../configs/api.config';
import { getServiceRegion, setServiceRegion } from '../../configs/service-region.config';
import { GATEWAY_NO_AUTH_REPLAY } from '../injectable/server.interceptor';
import { DataService } from './data.service';
import { DeviceV2AccountClient } from '../device-v2/account-client';
import type { NoticeService } from './notice.service';
import { UserService } from './user.service';
import { DeviceV2Service } from './device-v2.service';
import { DeviceV2ManifestCache } from './device-v2-manifest-cache.service';
import { GatewayHttpError, type DeviceV2PresenceMetadata } from '../model/response.model';
import { decodeCachedManifest } from '../protocol/device-v2';
import { Subject, throwError } from 'rxjs';
import { HttpClient } from '@angular/common/http';
import { WiFiProvCloudLease, wiFiProvCloudBoundary } from '../device-v2/provisioning/wifiprov-cloud-boundary';

describe('DeviceV2Service connection contract', () => {
  let service: DeviceV2Service;
  let data: DataService;
  let http: HttpTestingController;
  let localLease: WiFiProvCloudLease | undefined;

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [provideHttpClient(), provideHttpClientTesting()],
    });
    data = TestBed.inject(DataService);
    data.auth = {
      accessToken: 'access',
      refreshToken: 'refresh',
      tokenType: 'bearer',
      uuid: 'user-a',
    };
    service = TestBed.inject(DeviceV2Service);
    http = TestBed.inject(HttpTestingController);
  });

  afterEach(async () => {
    http.verify();
    await service.stop();
    await localLease?.retire(async () => undefined);
    localLease = undefined;
  });

  describe('inventory and subscribed presence', () => {
    const id = 'device_01234567-89ab-cdef-0123-456789abcdef';
    const other = 'device_11111111-1111-4111-8111-111111111111';
    const device = { logicalDeviceId: id, name: 'Lamp', deviceType: 'esp', cloudEnabled: true, state: 'active' };
    const offline = { cloudReachable: false, cloudLastSeenAt: 100 };
    const online = { cloudReachable: true, cloudLastSeenAt: 200 };
    const unknown = { cloudReachable: null, cloudLastSeenAt: null };
    const user = () => ({ id: data.auth!.uuid! } as any);
    const load = (presence: DeviceV2PresenceMetadata = {}) => data.loadGatewayData(user(), [{ ...device, ...presence } as any]);
    const share = (shareId: string, role: 'viewer' | 'operator', presence: DeviceV2PresenceMetadata = {}) =>
      data.loadGatewayData(user(), [], [{ ...device, ...presence, share: { shareId, role, state: 'active' } } as any]);
    const expectPresence = (expected: DeviceV2PresenceMetadata) => {
      expect(data.getDevice(id)?.data).toMatchObject(expected);
      expect(service.snapshot(id)).toMatchObject(expected);
    };

    beforeEach(() => {
      // Exercise the real DataService, grant cache and Store, with no broker connection.
      localLease = wiFiProvCloudBoundary.enter();
    });

    it('makes a fresh inventory read possible after Local release without silently restarting an offline account', async () => {
      load(offline);
      const pause = () => service.inventoryCloudPause;
      expect(pause()).toBe('blocked');
      expectPresence(offline);
      await expect(localLease!.retire(async () => { throw new Error('late close'); })).rejects.toThrow();
      expect(pause()).toBe('blocked');
      await localLease!.retire(async () => undefined);
      expect(pause()).toBe('released');
      expect(service.state.value).toBe('stopped');
      expectPresence(offline);
      http.expectNone(() => true);
      // Match the tab's explicit reload, all the way through UserService,
      // DataService and the account client. No device command is involved.
      const users = new UserService(TestBed.inject(HttpClient), data, {
        hideLoading: async () => undefined,
      } as NoticeService);
      const reloading = users.getAllInfo();
      http.expectOne(API.AUTH.ME).flush({ data: user() });
      http.expectOne(API.DEVICE_V2.LIST).flush({ data: { devices: [{ ...device, ...offline }] } });
      http.expectOne(API.DEVICE_V2.RECEIVED_SHARES).flush({ status: 200, data: { devices: [] } });
      http.expectOne(API.ACCOUNT.REGIONS).flush({ data: { revision: 0, order: [], rooms: {} } });
      expect(await reloading).toBe(true);
      const req = http.expectOne(r => r.url === API.ACCOUNT.CONNECTION);
      expect(req.request.method).toBe('GET');
      expect(pause()).toBeUndefined();
      await service.stop();
      expect(req.cancelled).toBe(true);
      http.expectNone(() => true);
    });

    it('offers the same action when Local interrupted an outstanding connection for offline cards', async () => {
      await localLease!.retire(async () => undefined);
      load(offline);
      await Promise.resolve();
      const req = http.expectOne(r => r.url === API.ACCOUNT.CONNECTION);
      localLease = wiFiProvCloudBoundary.enter();
      expect(req.cancelled).toBe(true);
      await localLease.retire(async () => undefined);
      expect(service.inventoryCloudPause).toBe('released');
      http.expectNone(() => true);
    });

    it.each(['empty', 'legacy', 'disabled', 'removed', 'switched', 'logout', 'stopped', 'next-login'] as const)(
      'never suggests resuming stale or ineligible inventory after %s', async mode => {
        if (mode !== 'empty') load(offline);
        if (mode === 'legacy') data.getDevice(id)!.config.mode = 'legacy';
        if (mode === 'disabled') data.getDevice(id)!.config.disabled = true;
        if (mode === 'removed') data.loadGatewayData(user(), []);
        if (mode === 'switched') data.auth = { ...data.auth!, uuid: 'user-b' };
        if (mode === 'next-login') data.auth = { ...data.auth! };
        if (mode === 'logout') data.auth = null;
        if (mode === 'stopped') await service.stop();
        await localLease!.retire(async () => undefined);
        expect(service.inventoryCloudPause).toBeUndefined();
        http.expectNone(() => true);
      },
    );

    it('cancels the old MQTT credential read on ordinary same-account login, not on same-epoch notifications', async () => {
      await localLease!.retire(async () => undefined);
      load(offline);
      await Promise.resolve();
      const old = http.expectOne(r => r.url === API.ACCOUNT.CONNECTION);
      data.authDataChanged.next();
      expect(old.cancelled).toBe(false);
      data.auth = { ...data.auth!, accessToken: 'replacement' };
      expect(old.cancelled).toBe(true);
      http.expectNone(() => true);
    });

    it.each(['reload', 'stop', 'local-release', 'local-interruption', 'next-login'] as const)(
      'waits for a delayed old channel close before installing replacement presence (%s)', async mode => {
        if (mode === 'local-interruption') await localLease!.retire(async () => undefined);
        const client = (service as any).client as DeviceV2AccountClient;
        const stop = client.stop.bind(client);
        let close!: () => void;
        const closing = new Promise<void>(resolve => { close = resolve; });
        const delayed = vi.spyOn(client, 'stop').mockImplementationOnce(async () => {
          await stop();
          await closing;
        });
        const watch = vi.spyOn(client, 'watchPresence');
        const reset = vi.spyOn(client, 'reset');
        try {
          data.auth = null;
          data.auth = { uuid: 'user-b', accessToken: 'fresh', refreshToken: 'fresh-r', tokenType: 'bearer' };
          // A second reset can finish while the first teardown still owns its old channel.
          data.auth = { ...data.auth!, accessToken: 'replacement' };
          load(offline);
          const released = mode === 'local-release' || mode === 'local-interruption' || mode === 'next-login';
          if (released) {
            data.loadGatewayData(user(), [
              { ...device, ...online }, { ...device, logicalDeviceId: other, ...offline },
            ] as any);
          } else {
            load(online);
          }
          if (mode === 'stop') await service.stop();
          if (mode === 'local-interruption') localLease = wiFiProvCloudBoundary.enter();
          if (released) await localLease!.retire(async () => undefined);
          if (mode === 'next-login') data.auth = { ...data.auth!, uuid: 'user-c' };
          expect(reset).toHaveBeenCalledTimes(mode === 'next-login' ? 3 : 2);
          await reset.mock.results.at(-1)!.value;
          expect(watch).not.toHaveBeenCalled();
          close();
          await Promise.all(reset.mock.results.map(result => result.value));
          await vi.waitFor(() => expect((service as any).inventoryReset).toBeUndefined());
          if (mode === 'reload') {
            await vi.waitFor(() => expect(watch).toHaveBeenCalledExactlyOnceWith([id]));
            expectPresence(online);
          } else if (mode === 'local-release' || mode === 'local-interruption') {
            await vi.waitFor(() => expect(service.inventoryCloudPause).toBe('released'));
            expectPresence(online);
            expect(service.snapshot(other)).toMatchObject(offline);
            expect(watch).toHaveBeenCalledExactlyOnceWith([id, other], { connect: false });
            http.expectNone(() => true);
            const explicit = service.start().catch(error => error);
            const request = http.expectOne(r => r.url === API.ACCOUNT.CONNECTION);
            expect(service.inventoryCloudPause).toBeUndefined();
            await service.stop();
            await explicit;
            expect(request.cancelled).toBe(true);
          } else {
            expect(watch).not.toHaveBeenCalled();
            expect(service.snapshot(id)).toMatchObject(unknown);
            expect(service.snapshot(other)).toMatchObject(unknown);
            expect(service.inventoryCloudPause).toBeUndefined();
          }
          http.expectNone(() => true);
        } finally {
          close();
          delayed.mockRestore(); watch.mockRestore(); reset.mockRestore();
        }
      },
    );

    it('keeps the accepted subscription across missing, stale and contradictory directory values', () => {
      load();
      const cached = data.getDevice(id);
      service.store.applyPresence(id, online, true);
      for (const late of [{}, offline, { cloudReachable: false, cloudLastSeenAt: null }]) {
        load(late);
        expect(data.getDevice(id)).not.toBe(cached);
        expectPresence(online);
      }
      data.loadGatewayData(user(), [
        { ...device, ...online, cloudReachable: false } as any,
        { ...device, logicalDeviceId: other, ...offline } as any,
      ]);
      expectPresence(online);
      expect(service.snapshot(other)).toMatchObject(offline);
      const newer = { cloudReachable: false, cloudLastSeenAt: 300 };
      load(newer);
      expectPresence(newer);
      load(online);
      expectPresence(newer);
      expect(service.snapshot(id).stateFresh).toBe(false);
    });

    it('does not use inventory as confirmation after losing the subscription', () => {
      load(offline);
      service.store.losePresence(id);
      load(online);
      expectPresence({ cloudReachable: null, cloudLastSeenAt: offline.cloudLastSeenAt });
      expect(service.snapshot(id).cloudPresenceLost).toBe(true);
      service.store.applyPresence(id, online, true);
      expectPresence(online);
    });

    it('rechecks a lost viewer watch once and removes the card only after a complete received directory', async () => {
      share('one', 'viewer', online);
      await localLease!.retire(async () => undefined);
      service.store.applyPresence(id, { cloudReachable: false, cloudLastSeenAt: 300 }, true);
      await Promise.resolve();
      http.expectNone(() => true);

      service.store.losePresence(id);
      await Promise.resolve();
      const read = http.expectOne(API.DEVICE_V2.RECEIVED_SHARES);
      expect(read.request.method).toBe('GET');
      expect(data.getDevice(id)?.data.shareId).toBe('one');
      expect(service.snapshot(id).cloudPresenceLost).toBe(true);
      service.store.invalidate(id);
      service.store.losePresence(id);
      read.flush({ status: 200, data: { devices: [] } });
      await vi.waitFor(() => expect(data.getDevice(id)).toBeUndefined());
      expect(data.share.received).toEqual([]);
      expect(data.device.list).not.toContain(id);
      http.expectNone(() => true);
    });

    it('keeps the card on failure and rearms only after the subscription recovers', async () => {
      share('one', 'operator', online);
      await localLease!.retire(async () => undefined);
      service.store.losePresence(id);
      await Promise.resolve();
      http.expectOne(API.DEVICE_V2.RECEIVED_SHARES).flush(null, { status: 503, statusText: 'Unavailable' });
      await Promise.resolve();
      await Promise.resolve();
      service.store.losePresence(id);
      await Promise.resolve();
      http.expectNone(() => true);
      expect(data.getDevice(id)?.data.shareId).toBe('one');
      service.store.applyPresence(id, online, true);
      service.store.losePresence(id);
      await Promise.resolve();
      http.expectOne(API.DEVICE_V2.RECEIVED_SHARES).flush({ status: 200, data: { devices: [] } });
      await vi.waitFor(() => expect(data.getDevice(id)).toBeUndefined());
    });

    it('does not turn owner loss or release of the Local boundary into a directory request', async () => {
      data.loadGatewayData(user(), [{ ...device, ...online, logicalDeviceId: other } as any], [
        { ...device, ...online, share: { shareId: 'one', role: 'viewer', state: 'active' } } as any,
      ]);
      service.store.losePresence(id);
      await localLease!.retire(async () => undefined);
      service.store.invalidate(id);
      service.store.losePresence(other);
      await Promise.resolve();
      http.expectNone(() => true);
      expect(data.getDevice(id)?.data.shareId).toBe('one');
    });

    it('retires presence on a replacement share, role change, removal and account switch', () => {
      share('one', 'operator');
      service.store.applyPresence(id, online, true);
      share('two', 'operator');
      expectPresence(unknown);
      service.store.applyPresence(id, online, true);
      share('two', 'viewer', offline);
      expectPresence(offline);
      expect(data.getDevice(id)?.data.canCommand).toBe(false);
      data.loadGatewayData(user(), []);
      load();
      expectPresence(unknown);
      service.store.applyPresence(id, online, true);
      data.auth = { ...data.auth!, uuid: 'user-b' };
      load();
      expectPresence(unknown);
    });

    it('never republishes denied presence from a late notification or a directory refresh', () => {
      load(online);
      const cache = TestBed.inject(DeviceV2ManifestCache);
      cache.deny(id);
      expectPresence(unknown);
      service.store.applyPresence(id, online, true);
      load(online);
      expect(cache.canDisplay(id)).toBe(false);
      expect(data.getDevice(id)?.data).toMatchObject(unknown);
    });

    it('does not let a late notification during removal poison the next grant timestamp', () => {
      share('retired', 'operator');
      data.loadGatewayData(user(), []);
      service.store.applyPresence(id, online, true);
      share('replacement', 'viewer', offline);
      expectPresence(offline);
      expect(data.getDevice(id)?.data.canCommand).toBe(false);
    });
  });

  describe('stored capabilities', () => {
    const id = 'device_01234567-89ab-cdef-0123-456789abcdef';
    // Same two fields and SHA-256 as the frozen device/broker wire fixture.
    const fresh = {
      fingerprint: '4c765bdde27719d7beac22883b160c8b592b22d94844cd90911d3ec6c66a9dbf',
      revision: 1, fields: [
        { id: 1, key: 'power', kind: 0, type: 0, access: 3 },
        { id: 2, key: 'alarm', kind: 2, type: 0, access: 8 },
      ],
    };
    const reply = { status: 200, data: { ...fresh, logicalDeviceId: id, controllerSecret: 'private' } };
    const previous = { ...fresh, revision: 0, fingerprint: 'ba'.repeat(32) };
    const request = () => http.expectOne(API.DEVICE_V2.MANIFEST(id));
    let cache: DeviceV2ManifestCache;

    beforeEach(() => {
      vi.stubGlobal('crypto', webcrypto);
      localStorage.clear();
      data.device = { list:[id], dict:{ [id]: { config:{ mode:'bbp2' }, cloudEnabled:true, data:{} } } } as any;
      cache = TestBed.inject(DeviceV2ManifestCache);
    });
    afterEach(() => {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    });

    it('serves immediately while sharing a background refresh and never installs command authority', async () => {
      cache.save(id, previous);
      const one = service.readStoredManifest(id);
      const two = service.readStoredManifest(id);
      const req = request();
      expect(await one).toEqual(previous);
      expect(await two).toEqual(previous);
      expect(req.cancelled).toBe(false);
      req.flush(reply);
      await vi.waitFor(() => expect(cache.load(id)).toEqual(fresh));
      expect(service.snapshot(id).manifestAccepted).toBe(false);
      expect(localStorage.getItem(localStorage.key(0)!)).not.toContain('private');
    });

    it('retires live values and schema on removal before the same id reappears, preserving other devices', async () => {
      const other = 'device_11111111-1111-4111-8111-111111111111';
      const original = data.device.dict[id];
      data.device.dict[other] = { ...original, data: {} };
      data.device.list.push(other);
      for (const target of [id, other]) {
        await service.store.applyManifestPage(target, decodeCachedManifest(fresh));
        service.store.markManifestAccepted(target, fresh.revision, fresh.fingerprint);
        service.store.beginState(target);
        service.store.applyStatePage(target, { revision: 9, cursor: 0, nextCursor: 2, totalFields: 2,
          values: { power: { type: 0, value: true, cbor: Uint8Array.of(0xf5) } } });
      }
      expect(service.snapshot(id).stateFresh).toBe(true);
      delete data.device.dict[id];
      data.device.list = [other];
      data.deviceDataLoader.next(true);
      data.device.dict[id] = { ...original, data: { cloudReachable: true, cloudLastSeenAt: 5 } };
      data.device.list.push(id);
      data.deviceDataLoader.next(true);
      // Inventory notifications also start normal account presence. Keep
      // that independent HTTP request held until the store checks finish.
      const presence = http.expectOne(req => req.url === API.ACCOUNT.CONNECTION);
      expect(cache.load(id)).toBeUndefined();
      expect(service.snapshot(id)).toMatchObject({ manifest: null, manifestAccepted: false, stateFresh: false, values: {} });
      expect(service.snapshot(other)).toMatchObject({ manifestAccepted: true, stateFresh: true, values: { power: { value: true } } });
      await service.stop();
      expect(presence.cancelled).toBe(true);
    });

    it('discards a previous grant’s unfinished hash and releases a stalled cache-hit refresh', async () => {
      vi.useFakeTimers();
      cache.save(id, previous);
      expect(await service.readStoredManifest(id)).toEqual(previous);
      const req = request();
      await vi.advanceTimersByTimeAsync(4500);
      expect(req.cancelled).toBe(true);
      expect(await service.readStoredManifest(id)).toEqual(previous);
      const retry = request();
      const hashing = service.store.applyManifestPage(id, decodeCachedManifest(fresh));
      cache.deny(id);
      expect(retry.cancelled).toBe(true);
      await expect(hashing).rejects.toThrow('superseded');
      expect(cache.load(id)).toBeUndefined();
      expect(service.snapshot(id).manifest).toBeNull();
    });

    it('rejects a structurally valid but fingerprint-mismatched gateway snapshot', async () => {
      const read = service.readStoredManifest(id);
      request().flush({ status: 200, data: { ...reply.data, fingerprint: 'ba'.repeat(32) } });
      await expect(read).rejects.toThrow(/设备功能/);
      expect(cache.load(id)).toBeUndefined();
    });

    it('does not overwrite a simultaneous direct acceptance with late HTTP data', async () => {
      const read = service.readStoredManifest(id);
      const req = request();
      const direct = { ...fresh, revision: 2, fingerprint: 'ef'.repeat(32) };
      cache.save(id, direct);
      req.flush(reply);
      expect(await read).toEqual(direct);
      expect(cache.load(id)).toEqual(direct);
    });

    it('cancels a hanging read, frees its slot, and verifies a retry', async () => {
      vi.useFakeTimers();
      const result = service.readStoredManifest(id).catch(error => error);
      const req = request();
      await vi.advanceTimersByTimeAsync(4500);
      expect(await result).toBeInstanceOf(Error);
      expect(req.cancelled).toBe(true);
      vi.useRealTimers();
      const retry = service.readStoredManifest(id);
      request().flush(reply);
      expect(await retry).toEqual(fresh);
    });

    it('preserves a cached schema across network failure and cancels when provisioning takes ownership', async () => {
      cache.save(id, previous);
      expect(await service.readStoredManifest(id)).toEqual(previous);
      request().flush({}, {status: 503, statusText:'Offline'});
      await Promise.resolve(); await Promise.resolve();
      expect(cache.load(id)).toEqual(previous);
      expect(await service.readStoredManifest(id)).toEqual(previous);
      const req = request();
      localLease = wiFiProvCloudBoundary.enter();
      expect(req.cancelled).toBe(true);
      expect(await service.readStoredManifest(id)).toEqual(previous);
      http.expectNone(API.DEVICE_V2.MANIFEST(id));
    });

    it('revokes even a displayed copy on access loss and refuses stale store notifications', async () => {
      cache.save(id, previous);
      const changes = vi.fn();
      cache.changes$.subscribe(changes);
      expect(await service.readStoredManifest(id)).toEqual(previous);
      request().flush({}, { status: 403, statusText:'Revoked' });
      await vi.waitFor(() => expect(changes).toHaveBeenCalledWith({id, invalidated:true}));
      cache.save(id, previous);
      expect(cache.load(id)).toBeUndefined();
      expect(cache.canDisplay(id)).toBe(false);
    });

    it('rejects a late reply under a different server', async () => {
      const url = API.BASE_URL;
      try {
        const result = service.readStoredManifest(id);
        const req = request();
        Object.assign(API, {BASE_URL:'https://elsewhere.example'});
        req.flush(reply);
        await expect(result).rejects.toThrow(/访问状态/);
        expect(cache.load(id)).toBeUndefined();
      } finally { Object.assign(API, {BASE_URL:url}); }
    });

    it.each([
      [404, 'DEVICE_V2_MANIFEST_NOT_READY', true],
      [404, 'DEVICE_NOT_FOUND', false],
      [403, 'AUTHORIZATION_DENIED', false],
    ] as const)('handles the production interceptor response %s / %s', async (httpStatus, code, available) => {
      cache.save(id, previous);
      const get = vi.spyOn(TestBed.inject(HttpClient), 'get').mockReturnValue(
        throwError(() => new GatewayHttpError({ httpStatus, code, message:'diagnostics' })));
      try {
        await service.readStoredManifest(id);
        await Promise.resolve();
        expect(cache.canDisplay(id)).toBe(available);
        expect(cache.load(id)).toEqual(available ? previous : undefined);
      } finally { get.mockRestore(); }
    });

    it('uses an active share in memory without calling an owner-only route', async () => {
      data.device.dict[id].config.isShared = true;
      data.device.dict[id].data = { shareId:'grant', accessRole:'viewer' };
      cache.save(id, previous);
      expect(await service.readStoredManifest(id)).toEqual(previous);
      http.expectNone(API.DEVICE_V2.MANIFEST(id));
    });

    it('cancels pending reads at logout without seeding the next session', async () => {
      const read = service.readStoredManifest(id);
      const req = request();
      data.auth = null;
      expect(req.cancelled).toBe(true);
      await expect(read).rejects.toThrow(/访问状态/);
      expect(cache.load(id)).toBeUndefined();
    });
  });

  describe('Broker snapshot HTTP reads', () => {
    const id = 'device_00000000-0000-4000-8000-000000000001';
    // SHA-256 over the canonical one-field BBP/2 Manifest below.
    const fingerprint = '304601eff0e0654365715c5f7bfc0230d0b9ff113ccfc331c5d774186e6569d3';
    const manifest = {
      logicalDeviceId: id, tenantId: 'tenant-qa', revision: 1, fingerprint, updatedAt: 1000,
      fields: [{ id: 1, key: 'temperature', kind: 0, type: 1, access: 1, constraints: { unit: '°C' } }],
    };
    const state = {
      logicalDeviceId: id, tenantId: manifest.tenantId, manifestFingerprint: fingerprint,
      revision: 4, updatedAt: 2000, values: { temperature: { type: 1, cbor: 'AA', value: 999 } },
    };

    let cache: DeviceV2ManifestCache;

    beforeEach(() => {
      vi.stubGlobal('crypto', webcrypto);
      data.device = { list: [id], dict: { [id]: {
        config: { mode: 'bbp2', isShared: false }, tenantId: manifest.tenantId, cloudEnabled: true, data: {},
      } } } as any;
      cache = TestBed.inject(DeviceV2ManifestCache);
    });

    afterEach(() => { vi.unstubAllGlobals(); });

    function startRead() {
      const controller = new AbortController();
      const result = service.readBrokerSnapshot(id, controller.signal);
      const manifestRequest = http.expectOne({ method: 'GET', url: API.DEVICE_V2.MANIFEST(id) });
      const stateRequest = http.expectOne({ method: 'GET', url: API.DEVICE_V2.STATE(id) });
      return { controller, result, manifestRequest, stateRequest };
    }

    it('only routes an exact state URL through the Gateway Bearer chain', () => {
      const url = API.DEVICE_V2.STATE(id);
      expect(isGatewayUrl(url)).toBe(true);
      expect(isGatewayUrl(url + '?old=1')).toBe(false);
      expect(isGatewayUrl(url + '#old')).toBe(false);
      expect(isGatewayUrl(API.DEVICE_V2.STATE('device/path'))).toBe(false);
    });

    it('reads and decodes a coherent stored sample without starting or populating the live store', async () => {
      const { result, manifestRequest, stateRequest } = startRead();
      expect(manifestRequest.request.context.get(GATEWAY_NO_AUTH_REPLAY)).toBe(true);
      expect(stateRequest.request.context.get(GATEWAY_NO_AUTH_REPLAY)).toBe(true);
      expect(manifestRequest.request.context).not.toBe(stateRequest.request.context);
      stateRequest.flush({ status: 200, data: state });
      manifestRequest.flush({ status: 200, data: manifest });

      const snapshot = await result;
      expect(snapshot).toMatchObject({
        manifestAccepted: true, stateFresh: true, stateRevision: 4, stateUpdatedAt: 2000,
        values: { temperature: { type: 1, value: 0 } },
      });
      expect(service.store.snapshot(id).stateRevision).toBeNull();
      http.expectNone(API.ACCOUNT.CONNECTION);
    });

    it('rejects a missing access token and a path-like device id before issuing requests', async () => {
      const signal = new AbortController().signal;
      await expect(service.readBrokerSnapshot('device/test', signal)).rejects
        .toThrow('DEVICE_V2_BROKER_SNAPSHOT_ID_INVALID');
      data.auth = { ...data.auth!, accessToken: '' };
      await expect(service.readBrokerSnapshot(id, signal)).rejects
        .toThrow('DEVICE_V2_ACCOUNT_CONTEXT_INVALID');
      http.expectNone(() => true);
    });

    it.each([
      { tenantId: 'tenant-other' },
      { manifestFingerprint: 'b'.repeat(64) },
      { logicalDeviceId: 'device_wrong_id' },
      { values: { temperature: { type: 1, cbor: '9Q' } } },
      { values: { temperature: { type: 1, cbor: 'AB' } } },
      { values: { unexpected: { type: 1, cbor: 'AA' } } },
    ])('rejects an invalid stored state instead of falling back to the live store', async invalid => {
      const { result, manifestRequest, stateRequest } = startRead();
      manifestRequest.flush({ status: 200, data: manifest });
      stateRequest.flush({ status: 200, data: { ...state, ...invalid } });
      await expect(result).rejects.toThrow('DEVICE_V2_BROKER_SNAPSHOT_INVALID');
    });

    it('rejects a substituted schema even if both replies carry the same fingerprint', async () => {
      const { result, manifestRequest, stateRequest } = startRead();
      const fields = [{ ...manifest.fields[0], constraints: { unit: '°F' } }];
      manifestRequest.flush({ status: 200, data: { ...manifest, fields } });
      stateRequest.flush({ status: 200, data: state });
      await expect(result).rejects.toThrow('DEVICE_V2_BROKER_SNAPSHOT_INVALID');
    });

    it('does not read a shared device or start GIS requests during local provisioning', async () => {
      const signal = new AbortController().signal;
      data.getDevice(id)!.config.isShared = true;
      await expect(service.readBrokerSnapshot(id, signal)).rejects.toMatchObject({ httpStatus: 403 });
      data.getDevice(id)!.config.isShared = false;
      localLease = wiFiProvCloudBoundary.enter();
      await expect(service.readBrokerSnapshot(id, signal)).rejects.toMatchObject({ code: 'DEVICE_V2_ACCOUNT_SUSPENDED' });
      http.expectNone(() => true);
    });

    it('cancels both reads and discards revoked data if permissions change', async () => {
      const { result, manifestRequest, stateRequest } = startRead();
      cache.deny(id);
      expect(manifestRequest.cancelled).toBe(true);
      expect(stateRequest.cancelled).toBe(true);
      await expect(result).rejects.toMatchObject({ httpStatus: 403 });
    });

    it.each([
      ['DEVICE_NOT_FOUND', false],
      ['UNEXPECTED_NOT_FOUND', false],
      ['DEVICE_V2_STATE_NOT_READY', true],
      ['DEVICE_V2_MANIFEST_NOT_READY', true],
    ] as const)('distinguishes revocation from missing stored data for %s', async (code, visible) => {
      const { result, manifestRequest, stateRequest } = startRead();
      const failed = code === 'DEVICE_V2_MANIFEST_NOT_READY' ? manifestRequest : stateRequest;
      failed.flush({ status: 404, errorCode: code }, { status: 404, statusText: 'Not found' });
      await expect(result).rejects.toMatchObject({ httpStatus: 404, code });
      expect(cache.canDisplay(id)).toBe(visible);
    });

    it('ignores even an access denial that arrives after a server switch', async () => {
      const authority = API.BASE_URL;
      try {
        const { result, stateRequest } = startRead();
        Object.assign(API, { BASE_URL: 'https://elsewhere.example' });
        stateRequest.flush({}, { status: 403, statusText: 'Forbidden' });
        await expect(result).rejects.toThrow('DEVICE_V2_ACCOUNT_CONTEXT_CHANGED');
      } finally {
        Object.assign(API, { BASE_URL: authority });
      }
      expect(cache.canDisplay(id)).toBe(true);
    });

    it('unsubscribes both GETs when the caller leaves the scope', async () => {
      const { controller, result, manifestRequest, stateRequest } = startRead();
      controller.abort();
      expect(manifestRequest.cancelled).toBe(true);
      expect(stateRequest.cancelled).toBe(true);
      await expect(result).rejects.toHaveProperty('name', 'AbortError');
    });

    it('cancels a pending state read when the account epoch changes', async () => {
      const { result, manifestRequest, stateRequest } = startRead();
      const rejected = expect(result).rejects.toThrow('DEVICE_V2_ACCOUNT_CONTEXT_CHANGED');
      manifestRequest.flush({ status: 200, data: manifest });
      data.auth = { ...data.auth!, uuid: 'user-b' };
      expect(stateRequest.cancelled).toBe(true);
      await rejected;
    });

    it('discards a completed HTTP pair if the account changes during manifest verification', async () => {
      const { result, manifestRequest, stateRequest } = startRead();
      const rejected = expect(result).rejects.toThrow('DEVICE_V2_ACCOUNT_CONTEXT_CHANGED');
      manifestRequest.flush({ status: 200, data: manifest });
      stateRequest.flush({ status: 200, data: state });
      data.auth = { ...data.auth!, uuid: 'user-b' };
      await rejected;
    });

    it('does not project a response after the service region changes', async () => {
      const region = getServiceRegion();
      try {
        const { result, manifestRequest, stateRequest } = startRead();
        manifestRequest.flush({ status: 200, data: manifest });
        setServiceRegion(region === 'Development' ? 'China' : 'Development');
        stateRequest.flush({ status: 200, data: state });
        await expect(result).rejects.toThrow('DEVICE_V2_ACCOUNT_CONTEXT_CHANGED');
      } finally {
        setServiceRegion(region);
      }
    });

    it('times out and cancels both GETs while the Broker read is stalled', async () => {
      vi.useFakeTimers();
      try {
        const { result, manifestRequest, stateRequest } = startRead();
        const failure = expect(result).rejects.toHaveProperty('name', 'TimeoutError');
        await vi.advanceTimersByTimeAsync(15000);
        await failure;
        expect(manifestRequest.cancelled).toBe(true);
        expect(stateRequest.cancelled).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });

    it.each([401, 403, 410])('preserves %i through synchronous child cancellation', async status => {
      const { result, controller, manifestRequest, stateRequest } = startRead();
      const watch = cache.changes$.subscribe(change => {
        if (change.id === id && change.invalidated) controller.abort();
      });
      try {
        stateRequest.flush({ status, errorCode: 'ACCESS_CHANGED', data: null }, { status, statusText: 'Denied' });
        expect(manifestRequest.cancelled).toBe(true);
        await expect(result).rejects.toBeInstanceOf(GatewayHttpError);
        await expect(result).rejects.toMatchObject({ httpStatus: status, code: 'ACCESS_CHANGED' });
        expect(controller.signal.aborted).toBe(true);
      } finally {
        watch.unsubscribe();
      }
    });
  });

  it('requests an explicit BBP/2 WebSocket credential and rejects silent TCP fallback', async () => {
    const start = service.start();
    const request = http.expectOne(candidate => candidate.url === API.ACCOUNT.CONNECTION);
    expect(request.request.method).toBe('GET');
    expect(request.request.params.get('wire')).toBe('bbp2');
    expect(request.request.params.get('pv')).toBe('2');
    expect(request.request.params.get('transport')).toBe('websocket');
    request.flush({
      account: { accountId: 'user', tenantId: 'tenant' },
      mqtt: {
        host: 'mqtt.example.test',
        port: 8883,
        protocol: 'mqtt',
        clientId: 'appu-user-a1b2c3d4',
        username: 'appu_user',
        password: 'jwt',
        expiresIn: 600,
        publishTopic: '/device/appu-user-a1b2c3d4/s',
        subscribeTopic: '/device/appu-user-a1b2c3d4/r',
        keepalive: 60,
        clean: true,
      },
      wire: 'bbp2',
      protocolVersion: 2,
      transport: 'tcp',
      shard: { shard_id: 0, route_version: 1 },
    });
    await expect(start).rejects.toThrow(/credential contract/);
  });

  it('does not reacquire credentials for ws on an HTTPS page', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('location', new URL('https://app.example.test/devices'));
    try {
      const start = service.start();
      const request = http.expectOne(candidate => candidate.url === API.ACCOUNT.CONNECTION);
      request.flush({
        account: { accountId: 'user', tenantId: 'tenant' },
        mqtt: {
          host: 'mqtt.example.test',
          port: 80,
          protocol: 'ws',
          url: 'ws://mqtt.example.test/mqtt',
          path: '/mqtt',
          clientId: 'appu-user-a1b2c3d4',
          username: 'appu_user',
          password: 'jwt',
          expiresIn: 600,
          publishTopic: '/device/appu-user-a1b2c3d4/s',
          subscribeTopic: '/device/appu-user-a1b2c3d4/r',
          keepalive: 60,
          clean: true,
        },
        wire: 'bbp2',
        protocolVersion: 2,
        transport: 'websocket',
        shard: { shard_id: 0, route_version: 1 },
      });

      await expect(start).rejects.toThrow(/must use wss/);
      expect(service.state.value).toBe('stopped');
      await expect(service.start()).rejects.toThrow(/must use wss/);
      await vi.advanceTimersByTimeAsync(120_000);
      http.expectNone(candidate => candidate.url === API.ACCOUNT.CONNECTION);
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it('stops the account client when the authenticated account is cleared', async () => {
    data.auth = null;
    await Promise.resolve();
    await Promise.resolve();
    expect(service.state.value).toBe('stopped');
  });

  it('cancels a pending connection HTTP subscription when Local starts and never resumes it on release', async () => {
    const start = service.start().catch(error => error);
    const request = http.expectOne(candidate => candidate.url === API.ACCOUNT.CONNECTION);
    localLease = wiFiProvCloudBoundary.enter();
    expect(request.cancelled).toBe(true);
    expect(() => request.flush({}, { status: 401, statusText: 'Fixture late unauthorized' })).toThrow(/cancelled/i);
    expect(await start).toMatchObject({ code: 'DEVICE_V2_ACCOUNT_SUSPENDED' });
    await expect(service.start()).rejects.toMatchObject({ code: 'DEVICE_V2_ACCOUNT_SUSPENDED' });
    http.expectNone(candidate => candidate.url === API.ACCOUNT.CONNECTION);
    await localLease.retire(async () => undefined);
    await Promise.resolve();
    http.expectNone(candidate => candidate.url === API.ACCOUNT.CONNECTION);
    const explicit = service.start().catch(error => error);
    const next = http.expectOne(candidate => candidate.url === API.ACCOUNT.CONNECTION);
    next.flush({}, { status: 503, statusText: 'Fixture offline' }); await explicit;
  });

  it('blocks inventory-triggered Cloud login during Local without clearing the cached inventory', async () => {
    localLease = wiFiProvCloudBoundary.enter();
    const id = 'device_01234567-89ab-cdef-0123-456789abcdef';
    const cached = { config: { mode: 'bbp2' }, cloudEnabled: true, data: { cloudReachable: false, cloudLastSeenAt: 123 } };
    data.device = { list: [id], dict: { [id]: cached } } as any;
    data.deviceDataLoader.next(true); await Promise.resolve();
    http.expectNone(candidate => candidate.url === API.ACCOUNT.CONNECTION);
    expect(data.device.dict[id]).toBe(cached); expect(service.store.snapshot(id).cloudLastSeenAt).toBe(123);
    await localLease.retire(async () => undefined); await Promise.resolve();
    http.expectNone(candidate => candidate.url === API.ACCOUNT.CONNECTION);
  });
});

describe('DeviceV2Service migration refresh', () => {
  const watchedId = 'device_01234567-89ab-cdef-0123-456789abcdef';
  const unwatchedId = 'device_abcdef01-2345-6789-abcd-ef0123456789';
  let service: DeviceV2Service;
  let data: DataService;
  let reload: ReturnType<typeof vi.fn>;
  let start: ReturnType<typeof vi.spyOn>;
  let watch: ReturnType<typeof vi.spyOn>;

  function inventoryDevice(logicalDeviceId: string) {
    return {
      id: logicalDeviceId, deviceName: logicalDeviceId, cloudEnabled: true,
      config: { mode: 'bbp2', broker: 'blinker', customName: 'Sensor' },
      data: {
        state: 'online', enable: true, cloudReachable: true, cloudLastSeenAt: 10,
        manifestRevision: 4, manifestFingerprint: 'old', manifestUpdatedAt: 10,
      },
      storage: {}, subject: new Subject(),
    };
  }

  beforeEach(() => {
    reload = vi.fn().mockResolvedValue(true);
    start = vi.spyOn(DeviceV2AccountClient.prototype, 'start').mockResolvedValue();
    watch = vi.spyOn(DeviceV2AccountClient.prototype, 'watchPresence').mockResolvedValue();
    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(), provideHttpClientTesting(),
        { provide: UserService, useValue: { getAllInfo: reload } },
      ],
    });
    data = TestBed.inject(DataService);
    data.auth = {
      accessToken: 'access', refreshToken: 'refresh', tokenType: 'bearer', uuid: 'user-a',
    };
    data.device = {
      list: [watchedId, unwatchedId],
      dict: {
        [watchedId]: inventoryDevice(watchedId),
        [unwatchedId]: inventoryDevice(unwatchedId),
      },
    };
    service = TestBed.inject(DeviceV2Service);
  });

  afterEach(async () => {
    await service.stop();
    TestBed.inject(HttpTestingController).verify();
    vi.restoreAllMocks();
  });

  it('clears old cloud state including unwatched devices and awaits new presence subscriptions', async () => {
    service.store.applyPresence(watchedId, { cloudReachable: true, cloudLastSeenAt: 10 });
    let completeReload!: (loaded: boolean) => void;
    reload.mockImplementation(() => new Promise<boolean>(resolve => { completeReload = resolve; }));
    const refreshed = service.refreshAfterServerMigration();
    expect(service.refreshAfterServerMigration()).toBe(refreshed);
    await vi.waitFor(() => expect(reload).toHaveBeenCalledOnce());
    for (const id of [watchedId, unwatchedId]) {
      expect(data.device.dict[id].data).toMatchObject({
        state: 'waiting', enable: false, cloudReachable: null, cloudLastSeenAt: null,
        manifestRevision: null, manifestFingerprint: null, manifestUpdatedAt: null,
      });
    }
    expect(service.snapshot(watchedId)).toMatchObject({
      manifest: null, manifestAccepted: false, stateFresh: false,
      cloudReachable: null, cloudLastSeenAt: null, values: {},
    });
    data.device.dict[watchedId].data.cloudReachable = false;
    data.device.dict[watchedId].data.cloudLastSeenAt = 20;
    data.deviceDataLoader.next(true);
    expect(watch).not.toHaveBeenCalled();
    completeReload(true);
    await refreshed;
    expect(start).toHaveBeenCalledOnce();
    expect(watch).toHaveBeenCalledExactlyOnceWith([watchedId, unwatchedId]);
    expect(service.snapshot(watchedId)).toMatchObject({
      cloudReachable: false, cloudLastSeenAt: 20, manifestAccepted: false, stateFresh: false,
    });
  });

  it('clears inventory presence even when closing the old connection fails', async () => {
    vi.spyOn(DeviceV2AccountClient.prototype, 'stop').mockRejectedValueOnce(new Error('Close failed'));
    await expect(service.refreshAfterServerMigration()).rejects.toThrow('Close failed');
    expect(data.device.dict[unwatchedId].data).toMatchObject({
      enable: false, cloudReachable: null, cloudLastSeenAt: null,
    });
    expect(reload).not.toHaveBeenCalled();
  });

  it('rejects partial inventory load even when the existing user loader returns true', async () => {
    reload.mockImplementation(async () => {
      data.deviceLoadError.next(new Error('Inventory unavailable'));
      data.deviceDataLoader.next(true);
      return true;
    });
    await expect(service.refreshAfterServerMigration()).rejects.toThrow(/inventory/);
    expect(start).not.toHaveBeenCalled();
    expect(watch).not.toHaveBeenCalled();
    expect(data.device.dict[unwatchedId].data.enable).toBe(false);
  });

  it('propagates a new connection failure and permits a refresh-only retry', async () => {
    start.mockRejectedValueOnce(new Error('Target unavailable'));
    await expect(service.refreshAfterServerMigration()).rejects.toThrow('Target unavailable');
    expect(watch).not.toHaveBeenCalled();
    await service.refreshAfterServerMigration();
    expect(reload).toHaveBeenCalledTimes(2);
    expect(start).toHaveBeenCalledTimes(2);
    expect(watch).toHaveBeenCalledOnce();
  });

  it('keeps denied devices out of migrated subscriptions and propagates a failed watch', async () => {
    TestBed.inject(DeviceV2ManifestCache).deny(unwatchedId);
    reload.mockImplementation(async () => {
      data.device.dict[unwatchedId].data.cloudReachable = true;
      data.device.dict[unwatchedId].data.cloudLastSeenAt = 20;
      data.deviceDataLoader.next(true);
      return true;
    });
    watch.mockRejectedValueOnce(new Error('Presence unavailable'));
    await expect(service.refreshAfterServerMigration()).rejects.toThrow('Presence unavailable');
    expect(watch).toHaveBeenCalledExactlyOnceWith([watchedId]);
    expect(data.device.dict[unwatchedId].data).toMatchObject({
      cloudReachable: null, cloudLastSeenAt: null,
    });
    await service.refreshAfterServerMigration();
    expect(watch).toHaveBeenCalledTimes(2);
    expect(watch).toHaveBeenLastCalledWith([watchedId]);
  });

  it('resumes presence for a newer same-account inventory when it supersedes migration refresh', async () => {
    const user = new UserService(TestBed.inject(HttpClient), data, {
      hideLoading: vi.fn().mockResolvedValue(undefined),
    } as unknown as NoticeService);
    reload.mockImplementation(() => user.getAllInfo());
    const http = TestBed.inject(HttpTestingController);
    const migrated = service.refreshAfterServerMigration();
    await vi.waitFor(() => expect(reload).toHaveBeenCalledOnce());
    const oldUser = http.expectOne(API.AUTH.ME);
    const oldDevices = http.expectOne(API.DEVICE_V2.LIST);
    const oldShares = http.expectOne(API.DEVICE_V2.RECEIVED_SHARES);
    const oldRegions = http.expectOne(API.ACCOUNT.REGIONS);
    const newer = user.getAllInfo();
    http.expectOne(API.AUTH.ME).flush({ status: 200, data: { id: 'user-a' } });
    http.expectOne(API.DEVICE_V2.LIST).flush({
      status: 200, data: { devices: [{
        logicalDeviceId: watchedId, name: 'Current sensor', state: 'active',
        cloudEnabled: true, cloudReachable: false, cloudLastSeenAt: 20,
      }] },
    });
    http.expectOne(API.DEVICE_V2.RECEIVED_SHARES).flush({
      status: 200, data: { devices: [] },
    });
    http.expectOne(API.ACCOUNT.REGIONS).flush({ status: 200, data: { revision: 1, order: [], rooms: {} } });
    await expect(newer).resolves.toBe(true);
    expect(watch).not.toHaveBeenCalled();

    oldUser.flush({ status: 200, data: { id: 'user-a' } });
    oldDevices.flush({ status: 200, data: { devices: [] } });
    oldShares.flush({ status: 200, data: { devices: [] } });
    oldRegions.flush({ status: 200, data: { revision: 0, order: [], rooms: {} } });
    await expect(migrated).rejects.toThrow(/inventory/);
    expect(watch).toHaveBeenCalledExactlyOnceWith([watchedId]);
    expect(service.snapshot(watchedId)).toMatchObject({
      cloudReachable: false, cloudLastSeenAt: 20,
    });
  });

  it('cancels old manifest work without denying the grant and leaves BLE-only inventory alone', async () => {
    const ble = data.device.dict[unwatchedId];
    ble.cloudEnabled = false;
    const cache = TestBed.inject(DeviceV2ManifestCache);
    const scope = cache.scope(watchedId);
    const pending = service.readStoredManifest(watchedId).catch(error => error);
    const request = TestBed.inject(HttpTestingController).expectOne(API.DEVICE_V2.MANIFEST(watchedId));
    await service.refreshAfterServerMigration();
    expect(request.cancelled).toBe(true);
    expect(await pending).toBeInstanceOf(Error);
    expect(cache.scope(watchedId)).toBe(scope);
    expect(cache.canDisplay(watchedId)).toBe(true);
    expect(ble.data.cloudReachable).toBe(true);
    expect(watch).toHaveBeenCalledExactlyOnceWith([watchedId]);
  });

  it('does not reconnect if a Local provisioning owner intervenes and then retires during refresh', async () => {
    reload.mockImplementation(async () => {
      const lease = wiFiProvCloudBoundary.enter();
      await lease.retire(async () => undefined);
      data.deviceDataLoader.next(true);
      return true;
    });
    await expect(service.refreshAfterServerMigration()).rejects.toMatchObject({ code: 'DEVICE_V2_ACCOUNT_SUSPENDED' });
    expect(start).not.toHaveBeenCalled();
    expect(watch).not.toHaveBeenCalled();
  });

  it('cancels a pending reconnect when the same account signs in again', async () => {
    start.mockRestore();
    const migrated = service.refreshAfterServerMigration().catch(error => error);
    await vi.waitFor(() => expect(reload).toHaveBeenCalledOnce());
    const request = TestBed.inject(HttpTestingController).expectOne(req => req.url === API.ACCOUNT.CONNECTION);
    data.auth = { ...data.auth!, accessToken: 'replacement' };
    expect(request.cancelled).toBe(true);
    expect(await migrated).toMatchObject({ code: 'AUTH_SESSION_CHANGED' });
    expect(watch).not.toHaveBeenCalled();
  });

  it('stops an old refresh when the signed-in user changes during inventory load', async () => {
    let completeReload!: (loaded: boolean) => void;
    reload.mockImplementation(() => new Promise<boolean>(resolve => { completeReload = resolve; }));
    const refreshed = service.refreshAfterServerMigration();
    await vi.waitFor(() => expect(reload).toHaveBeenCalledOnce());
    data.deviceDataLoader.next(true);
    data.auth = {
      accessToken: 'other', refreshToken: 'other-refresh', tokenType: 'bearer', uuid: 'user-b',
    };
    data.device = { list: [], dict: {} };
    completeReload(true);
    await expect(refreshed).rejects.toMatchObject({ code: 'AUTH_SESSION_CHANGED' });
    expect(start).not.toHaveBeenCalled();
    expect(watch).not.toHaveBeenCalled();
    expect(data.device.list).toEqual([]);
  });
});
