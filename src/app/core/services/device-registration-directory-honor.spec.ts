import '@angular/compiler';
import { DestroyRef, ElementRef } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { HttpClient, HttpHeaders, HttpRequest, HttpResponse } from '@angular/common/http';
import { Capacitor } from '@capacitor/core';
import { BehaviorSubject, NEVER, of } from 'rxjs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { API } from '../../configs/api.config';
import { GATEWAY_NO_AUTH_REPLAY, ServerInterceptor } from '../injectable/server.interceptor';
import { DeviceblockListComponent } from '../../home/components/deviceblock-list/deviceblock-list';
import { DataService } from './data.service';
import { bindAuthSessionScope, captureAuthSessionScope } from './auth-session-scope';
import { DeviceRegistrationDirectoryService } from './device-registration-directory.service';

// Exercise the actual Angular file replacement with
// --build-target=app:build:testing,phone-qa-honor. In ordinary builds the
// same entry point must never start an authenticated registration read.
import { environment } from '../../../environments/environment';
import { environment as honor } from '../../../environments/environment.phone-qa-honor';

const cloud = 'device_11111111-1111-4111-8111-111111111111', ble = 'ble_AgICAgICAgICAgICAgICAg';
const ids = [ble, cloud];
const card = (id: string) => ({ id, tenantId: 'same', cloudEnabled: id === cloud, config: { mode: 'bbp2', isShared: false } });
function setup(android: boolean, agree: boolean) {
  vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(android);
  vi.spyOn(Capacitor, 'getPlatform').mockReturnValue(android ? 'android' : 'web');
  vi.stubGlobal('localStorage', { getItem: (k: string) => k === 'service-region' ? 'Development' : null });
  const data = new DataService(), active = new BehaviorSubject(true);
  (data as any)._auth = { uuid: 'fixture-owner', accessToken: 'fixture-access' };
  bindAuthSessionScope(data.auth!, captureAuthSessionScope(), () => true);
  data.device = { dict: { [cloud]: card(cloud), [ble]: card(ble) }, list: ids.slice() };
  let target = ble;
  const requests: HttpRequest<unknown>[] = [];
  const backend = { handle: (request: HttpRequest<unknown>) => {
    requests.push(request);
    const id = request.url.includes(cloud) ? cloud : target;
    const bound = agree || id === cloud;
    // The Cloud-to-BLE gateway fixture preserves the root and revision on
    // replacement. A new target still has to invalidate the old alternate.
    const at = target === ble ? (id === cloud ? '179' : '183') : (id === cloud ? '188' : '189');
    return of(new HttpResponse({ status: 200, headers: new HttpHeaders({ 'Cache-Control': 'private, no-store', Pragma: 'no-cache' }),
      body: { status: 200, data: { contract: 'access-registration-binding-read-v1', logicalDeviceId: id,
        observedAtUtc: `2026-12-16T18:00:08.${at}Z`, state: bound ? 'committed-current' : 'unbound',
        binding: bound ? {
          rootBindingId: 'AQEBAQEBAQEBAQEBAQEBAQ', bindingRevision: 1,
          materialOwnerLogicalDeviceId: cloud, sourceLogicalDeviceId: cloud, targetLogicalDeviceId: target,
          sourceProduct: 'cloud', targetProduct: 'ble_direct', accessEpoch: 1, adminCredentialVersion: 1,
          cloudCredentialVersion: 2, proofKind: 'app-verified-installation-service-reconciled-v1',
        } : null } } }));
  } };
  const interceptor = new ServerInterceptor(backend as any, { navigateRoot: vi.fn() } as any, data);
  const http = new HttpClient({ handle: request => interceptor.intercept(request, backend) });
  const directory = new DeviceRegistrationDirectoryService(http, data, { active } as any);
  TestBed.configureTestingModule({ providers: [{ provide: DeviceRegistrationDirectoryService, useValue: directory }] });
  const navigate = vi.fn();
  const view = TestBed.runInInjectionContext(() => new DeviceblockListComponent(
    { url: '/home/device', events: NEVER, navigate } as any, data,
    { isOnline: () => false, appActive: active, refreshCardStates: async () => undefined } as any,
    { markForCheck: vi.fn() } as any, TestBed.inject(DestroyRef),
    { editing: () => false, active: () => true, saving: () => false, generation: () => 0,
      settingsId: () => undefined, order: (_: unknown, order: string[]) => order, setDragging: vi.fn() } as any, {} as any));
  view.sortbox = new ElementRef(document.createElement('div'));
  view.ngAfterViewInit();
  return { view, requests, data, active, navigate, replace(id: string) {
    target = id;
    data.device = { dict: { [cloud]: card(cloud), [id]: card(id) }, list: [id, cloud] };
    data.deviceDataLoader.next(true);
  } };
}

describe('Honor foreground registration directory', () => {
  afterEach(() => { TestBed.resetTestingModule(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
  if (environment.gatewayBaseUrl !== honor.gatewayBaseUrl || !environment.production) {
    it('leaves the default profile separate and does not dispatch directory reads', async () => {
      const h = setup(true, true);
      try {
        for (let i = 0; i < 30; i++) await Promise.resolve();
        expect(h.requests).toEqual([]);
        expect(h.view.deviceDataList).toEqual(ids);
      } finally { h.view.ngOnDestroy(); }
    });
    return;
  }

  it.each([true, false])('reads both authenticated identities and folds only a matching pair (agree=%s)', async agree => {
    const h = setup(true, agree);
    try {
      for (let i = 0; i < 30; i++) await Promise.resolve();
      expect(environment).toEqual(honor);
      expect(API.BASE_URL).toBe('http://192.168.0.195:17000');
      expect(h.requests.map(r => r.url)).toEqual(ids.map(id => API.DEVICE_V2.REGISTRATION_BINDING(id)));
      for (const r of h.requests) {
        expect(r.method).toBe('GET');
        expect(r.headers.get('x-region')).toBe('Development');
        expect(r.headers.get('Authorization')).toBe('Bearer fixture-access');
        expect(r.context.get(GATEWAY_NO_AUTH_REPLAY)).toBe(true);
      }
      expect(h.data.device.list).toEqual(ids);
      expect(h.view.deviceDataList).toEqual(agree ? [cloud] : ids);
      const link = h.view.registeredBle(cloud);
      if (agree) {
        expect(link?.ble).toBe(ble);
        h.view.openRegisteredBle(link!, new Event('click'));
        expect(h.navigate).toHaveBeenCalledExactlyOnceWith(['/device', ble]);
      } else expect(link).toBeUndefined();
      h.active.next(false);
      expect(h.view.deviceDataList).toEqual(ids);
    } finally { h.view.ngOnDestroy(); }
  });
  it('rejects a saved link when the same registration root receives a new BLE target', async () => {
    const h = setup(true, true), replacement = 'ble_BAQEBAQEBAQEBAQEBAQEBA';
    try {
      for (let i = 0; i < 30; i++) await Promise.resolve();
      const old = h.view.registeredBle(cloud);
      expect(old?.ble).toBe(ble);
      h.replace(replacement);
      expect(h.view.registeredBle(cloud)).toBeUndefined();
      for (let i = 0; i < 30; i++) await Promise.resolve();
      expect(h.requests).toHaveLength(4);
      expect(h.view.deviceDataList).toEqual([cloud]);
      h.view.openRegisteredBle(old!, new Event('click'));
      expect(h.navigate).not.toHaveBeenCalled();
      const current = h.view.registeredBle(cloud);
      expect(current?.ble).toBe(replacement);
      h.view.openRegisteredBle(current!, new Event('click'));
      expect(h.navigate).toHaveBeenCalledExactlyOnceWith(['/device', replacement]);
    } finally { h.view.ngOnDestroy(); }
  });

  it('never sends directory reads to a browser with the same environment', async () => {
    const h = setup(false, true);
    try {
      for (let i = 0; i < 30; i++) await Promise.resolve();
      expect(h.requests).toEqual([]);
      expect(h.view.deviceDataList).toEqual(ids);
    } finally { h.view.ngOnDestroy(); }
  });
});
