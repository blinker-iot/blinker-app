import '@angular/compiler';
import { DestroyRef, ElementRef } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { HttpClient, HttpErrorResponse, HttpHeaders, HttpRequest, HttpResponse } from '@angular/common/http';
import { Capacitor } from '@capacitor/core';
import {
  NavigationCancel, NavigationCancellationCode, NavigationEnd, NavigationError, NavigationSkipped, NavigationSkippedCode,
  NavigationStart, provideRouter, Router, type Routes,
} from '@angular/router';
import { BehaviorSubject, firstValueFrom, from, map, of, Subject, throwError } from 'rxjs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { API } from '../../configs/api.config';
import { GATEWAY_NO_AUTH_REPLAY, ServerInterceptor } from '../injectable/server.interceptor';
import { DeviceblockListComponent } from '../../home/components/deviceblock-list/deviceblock-list';
import { DataService } from './data.service';
import { UserService } from './user.service';
import { DeviceRegistrationDirectoryService } from './device-registration-directory.service';

// Exercise the actual Angular file replacement with
// --build-target=app:build:testing,phone-qa-honor. The exact company
// production build also supports directory reads, independently of QA.
import { environment } from '../../../environments/environment';
import { environment as honor } from '../../../environments/environment.phone-qa-honor';

const cloud = 'device_11111111-1111-4111-8111-111111111111', ble = 'ble_AgICAgICAgICAgICAgICAg';
const ids = [ble, cloud];
const card = (id: string) => ({ id, tenantId: 'same', cloudEnabled: id === cloud, config: { mode: 'bbp2', isShared: false } });
function setup(android: boolean, agree: boolean, room?: string[], routes?: Routes) {
  vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(android);
  vi.spyOn(Capacitor, 'getPlatform').mockReturnValue(android ? 'android' : 'web');
  let region = 'Development';
  vi.stubGlobal('localStorage', { getItem: (k: string) => k === 'service-region' ? region : null });
  const data = new DataService(), active = new BehaviorSubject(true);
  const persist = vi.spyOn(data as any, 'persistAuthData').mockResolvedValue(undefined);
  const tokens = (id: string) => ({ accessToken: id + '-access', refreshToken: id + '-refresh', tokenType: 'Bearer' });
  data.auth = { uuid: 'fixture-owner', ...tokens('fixture') };
  data.device = { dict: { [cloud]: card(cloud), [ble]: card(ble) }, list: ids.slice() };
  if (room) data.loadRegions({ revision: 1, order: ['Lab'], rooms: { Lab: room } });
  let target = ble;
  let hold: Subject<void> | undefined, unauthorized = false;
  const requests: HttpRequest<unknown>[] = [];
  const backend = { handle: (request: HttpRequest<unknown>) => {
    requests.push(request);
    if (request.url === API.AUTH.REFRESH) {
      return from(Promise.resolve(new HttpResponse({ body: { data: {
        access_token: 'next-access', refresh_token: 'next-refresh',
      } } })));
    }
    if (request.url === API.AUTH.ME) {
      return request.headers.get('Authorization') === 'Bearer next-access'
        ? of(new HttpResponse({ body: { status: 200 } }))
        : throwError(() => new HttpErrorResponse({ status: 401 }));
    }
    if (unauthorized) return throwError(() => new HttpErrorResponse({ status: 401 }));
    const id = request.url.includes(cloud) ? cloud : target;
    const bound = agree || id === cloud;
    // The Cloud-to-BLE gateway fixture preserves the root and revision on
    // replacement. A new target still has to invalidate the old alternate.
    const at = target === ble ? (id === cloud ? '179' : '183') : (id === cloud ? '188' : '189');
    const response = new HttpResponse({ status: 200, headers: new HttpHeaders({ 'Cache-Control': 'private, no-store', Pragma: 'no-cache' }),
      body: { status: 200, data: { contract: 'access-registration-binding-read-v1', logicalDeviceId: id,
        observedAtUtc: `2026-12-16T18:00:08.${at}Z`, state: bound ? 'committed-current' : 'unbound',
        binding: bound ? {
          rootBindingId: 'AQEBAQEBAQEBAQEBAQEBAQ', bindingRevision: 1,
          materialOwnerLogicalDeviceId: cloud, sourceLogicalDeviceId: cloud, targetLogicalDeviceId: target,
          sourceProduct: 'cloud', targetProduct: 'ble_direct', accessEpoch: 1, adminCredentialVersion: 1,
          cloudCredentialVersion: 2, proofKind: 'app-verified-installation-service-reconciled-v1',
        } : null } } });
    return hold ? hold.pipe(map(() => response)) : of(response);
  } };
  const interceptor = new ServerInterceptor(backend as any, { navigateRoot: vi.fn() } as any, data);
  const http = new HttpClient({ handle: request => interceptor.intercept(request, backend) });
  const directory = new DeviceRegistrationDirectoryService(http, data, { active } as any);
  TestBed.configureTestingModule({ providers: [{ provide: DeviceRegistrationDirectoryService, useValue: directory },
    ...(routes ? [provideRouter(routes)] : [])] });
  const navigate = vi.fn();
  const events = new Subject<NavigationStart | NavigationEnd | NavigationCancel | NavigationError | NavigationSkipped>();
  const router = { url: '/home/device', events, navigate };
  let editing = false;
  const reads = vi.fn(async (_ids: string[], _signal: AbortSignal) => undefined);
  const view = TestBed.runInInjectionContext(() => new DeviceblockListComponent(
    routes ? TestBed.inject(Router) : router as any, data,
    { isOnline: () => false, appActive: active, refreshCardStates: reads } as any,
    { markForCheck: vi.fn() } as any, TestBed.inject(DestroyRef),
    { editing: () => editing, isEditingView: () => editing, active: () => true, saving: () => false, generation: () => 0,
      settingsId: () => undefined, order: (_: unknown, order: string[]) => order, setDragging: vi.fn() } as any, {} as any));
  view.sortbox = new ElementRef(document.createElement('div'));
  if (room) view.roomName = 'Lab';
  view.ngAfterViewInit();
  return { view, requests, data, active, navigate, persist, http, router, events, reads,
    edit(value: boolean) { editing = value; },
    renew: (id = 'next') => data.replaceAuthData(data.auth!, tokens(id)),
    changeRegion() { region = 'Global'; },
    delay() { return hold = new Subject<void>(); },
    disagree() { agree = false; hold = undefined; },
    deny() { unauthorized = true; },
    replace(id: string) {
      target = id;
      data.device = { dict: { [cloud]: card(cloud), [id]: card(id) }, list: [id, cloud] };
      data.deviceDataLoader.next(true);
    },
  };
}

async function settle() {
  for (let i = 0; i < 30; i++) await Promise.resolve();
}

describe('Honor foreground registration directory', () => {
  afterEach(() => { TestBed.resetTestingModule(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
  if (API.BASE_URL === 'https://iot.yiyu.pro'
    || (environment.production && environment.gatewayBaseUrl === honor.gatewayBaseUrl
      && 'labRegistrationDirectory' in environment && environment.labRegistrationDirectory === true)) {
    const next = '/home/profile';
    const reject = (id: number) => new NavigationCancel(id, next, 'fixture', NavigationCancellationCode.GuardRejected);

    it('rechecks the pair and resumes state reads if Angular skips the navigation superseding an exit', async () => {
      const production = environment.production;
      environment.production = true;
      const leaving = new Subject<boolean>();
      let started!: () => void;
      const inGuard = new Promise<void>(resolve => { started = resolve; });
      const h = setup(true, true, undefined, [
        { path: 'home/device', children: [] },
        { path: 'home/profile', children: [], canActivate: [() => { started(); return leaving; }] },
      ]);
      const router = TestBed.inject(Router);
      const events: Array<NavigationCancel | NavigationSkipped> = [];
      const sub = router.events.subscribe(e => {
        if (e instanceof NavigationCancel || e instanceof NavigationSkipped) events.push(e);
      });
      const home = '/home/device';
      try {
        expect(await router.navigateByUrl(home)).toBe(true);
        await settle();
        const initial = h.view.registeredBle(cloud);
        expect(initial?.ble).toBe(ble);
        const watcher = h.reads.mock.calls.at(-1)![1];
        const pending = router.navigateByUrl(next);
        await inGuard;
        expect(watcher.aborted).toBe(true);
        expect(h.view.registeredBle(cloud)).toBeUndefined();
        expect(await router.navigateByUrl(home)).toBe(false);
        expect(await pending).toBe(false);
        await settle();
        expect(events.map(e => e.code)).toEqual([
          NavigationCancellationCode.SupersededByNewNavigation, NavigationSkippedCode.IgnoredSameUrlNavigation,
        ]);
        expect(router.url).toBe(home);
        expect(h.requests).toHaveLength(4);
        expect(h.view.deviceDataList).toEqual([cloud]);
        expect(h.view.registeredBle(cloud)).not.toBe(initial);
        expect(h.reads.mock.calls.at(-1)![1].aborted).toBe(false);
        // An ordinary reselect never tore down a watcher or a proof.
        await router.navigateByUrl(home);
        await settle();
        expect(h.requests).toHaveLength(4);
        expect(h.reads).toHaveBeenCalledTimes(2);
      } finally {
        sub.unsubscribe(); leaving.complete(); h.view.ngOnDestroy(); environment.production = production;
      }
    });

    it.each(['disagree', 'background', 'account', 'away', 'newer'] as const)(
      'only restores a current visible pair when a redirected exit is skipped (%s)', async reason => {
        const production = environment.production;
        environment.production = true;
        const h = setup(true, true);
        try {
          await settle();
          const old = h.view.registeredBle(cloud)!;
          expect(old?.ble).toBe(ble);
          h.events.next(new NavigationStart(10, next));
          if (reason === 'background') h.active.next(false);
          if (reason === 'account') {
            h.data.auth = { ...h.data.auth!, uuid: 'another-user' };
            h.replace(ble);
          }
          h.events.next(new NavigationCancel(10, next, 'fixture', NavigationCancellationCode.Redirect));
          if (reason === 'disagree') h.disagree();
          if (reason === 'away') h.router.url = next;
          if (reason === 'newer') h.events.next(new NavigationStart(12, '/settings'));
          h.events.next(new NavigationSkipped(11, '/home/device', 'fixture', NavigationSkippedCode.IgnoredSameUrlNavigation));
          await settle();
          expect(h.view.registeredBle(cloud)).toBeUndefined();
          h.view.openRegisteredBle(old, new Event('click'));
          expect(h.navigate).not.toHaveBeenCalled();
          expect(h.requests).toHaveLength(reason === 'disagree' ? 4 : 2);
          if (reason === 'newer') {
            h.events.next(reject(12));
            await settle();
            expect(h.view.deviceDataList).toEqual([cloud]);
          }
        } finally { h.view.ngOnDestroy(); environment.production = production; }
      });

    it.each(['cancel', 'error', 'disagree'] as const)(
      'reads both proofs again after an interrupted exit (%s) without reviving the old link', async reason => {
        const production = environment.production;
        environment.production = true;
        const h = setup(true, true);
        try {
          await settle();
          const old = h.view.registeredBle(cloud);
          expect(old?.ble).toBe(ble);
          h.edit(true);
          h.events.next(new NavigationStart(10, next));
          h.data.deviceDataLoader.next(true);
          await settle();
          expect(h.requests).toHaveLength(2);
          if (reason === 'disagree') h.disagree();
          h.events.next(reason === 'error' ? new NavigationError(10, next, Error('route')) : reject(10));
          await settle();
          expect(h.view.deviceDataList).toEqual(ids);
          h.edit(false);
          expect(h.requests.slice(2).map(r => r.url)).toEqual(ids.map(id => API.DEVICE_V2.REGISTRATION_BINDING(id)));
          expect(h.view.deviceDataList).toEqual(reason === 'disagree' ? ids : [cloud]);
          expect(h.view.registeredBle(cloud)).not.toBe(old);
          h.view.openRegisteredBle(old!, new Event('click'));
          expect(h.navigate).not.toHaveBeenCalled();
        } finally { h.view.ngOnDestroy(); environment.production = production; }
      });

    it.each(['redirect', 'superseded', 'newer', 'background', 'account', 'region', 'away', 'destroy'] as const)(
      'does not resume a retired or hidden card view after %s', async reason => {
        const production = environment.production;
        environment.production = true;
        const h = setup(true, true);
        try {
          await settle();
          expect(h.view.deviceDataList).toEqual([cloud]);
          const old = h.view.registeredBle(cloud);
          expect(old?.ble).toBe(ble);
          h.events.next(new NavigationStart(10, next));
          if (reason === 'background') h.active.next(false);
          if (reason === 'account') {
            h.data.auth = { ...h.data.auth!, uuid: 'another-user' };
            // A new login clears inventory. Reload the same IDs for the new
            // owner so an empty list cannot hide a stale navigation retry.
            expect(h.view.deviceDataList).toEqual([]);
            h.replace(ble);
            expect(h.view.deviceDataList).toEqual(ids);
          }
          if (reason === 'region') h.changeRegion();
          if (reason === 'away') h.router.url = next;
          if (reason === 'destroy') h.view.ngOnDestroy();
          if (reason === 'newer') h.events.next(new NavigationStart(11, '/settings'));
          const code = reason === 'redirect' ? NavigationCancellationCode.Redirect
            : reason === 'superseded' ? NavigationCancellationCode.SupersededByNewNavigation
            : NavigationCancellationCode.GuardRejected;
          h.events.next(new NavigationCancel(10, next, 'fixture', code));
          await settle();
          expect(h.requests).toHaveLength(2);
          expect(h.view.deviceDataList).toEqual(ids);
          expect(h.view.registeredBle(cloud)).toBeUndefined();
          h.view.openRegisteredBle(old!, new Event('click'));
          expect(h.navigate).not.toHaveBeenCalled();
          if (reason === 'newer') {
            h.events.next(reject(11));
            await settle();
            expect(h.requests).toHaveLength(4);
            expect(h.view.deviceDataList).toEqual([cloud]);
          }
        } finally { if (reason !== 'destroy') h.view.ngOnDestroy(); environment.production = production; }
      });
  }
  if (environment.gatewayBaseUrl !== honor.gatewayBaseUrl || !environment.production) {
    if (API.BASE_URL === 'https://iot.yiyu.pro') {
      it.each(['missing profile', 'deleted account', 'failed inventory'] as const)(
        'keeps cached cards but retires their link until a fresh inventory after %s', async failure => {
          const production = environment.production;
          environment.production = true;
          const h = setup(true, true);
          let recovering = false;
          const devices = ids.map(id => ({ logicalDeviceId: id, name: id, tenantId: 'same',
            cloudEnabled: id === cloud, state: 'active' }));
          const profiles = new Subject<{ data: { id: string } }>();
          const get = (url: string) => {
            if (url === API.AUTH.ME) {
              if (recovering) return profiles;
              return of({ data: failure === 'missing profile' ? {} : { id: 'fixture-owner' } });
            }
            if (url === API.DEVICE_V2.LIST) {
              if (!recovering && failure === 'deleted account') return throwError(() =>
                new HttpErrorResponse({ status: 410, error: { errorCode: 'SERVICE_ACCOUNT_DELETED' } }));
              if (!recovering && failure === 'failed inventory') return throwError(() => Error('offline'));
              return of(new HttpResponse({ body: { status: 200, data: { devices } } }));
            }
            if (url === API.ACCOUNT.REGIONS) return of({ data: { revision: 1, rooms: {}, order: [] } });
            return of(new HttpResponse({ body: { status: 200, data: { devices: [] } } }));
          };
          const user = new UserService({ get } as any, h.data, { hideLoading: vi.fn() } as any);
          try {
            await settle();
            const original = h.view.registeredBle(cloud)!;
            expect(original?.ble).toBe(ble);
            await user.getAllInfo();
            expect(h.view.deviceDataList).toEqual(ids);
            expect(h.view.registeredBle(cloud)).toBeUndefined();
            h.view.openRegisteredBle(original, new Event('click'));
            expect(h.navigate).not.toHaveBeenCalled();

            // Starting recovery resets the error flags before any HTTP reply.
            recovering = true;
            const next = user.getAllInfo();
            h.data.updateDeviceV2DisplayMetadata({ logicalDeviceId: cloud, name: 'Renamed', revision: 2, capabilities: [] });
            await settle();
            expect(h.view.deviceDataList).toEqual(ids);
            expect(h.requests).toHaveLength(2);
            profiles.next({ data: { id: 'fixture-owner' } });
            expect(await next).toBe(true);
            await settle();
            expect(h.requests).toHaveLength(4);
            expect(h.view.deviceDataList).toEqual([cloud]);
            expect(h.view.registeredBle(cloud)?.ble).toBe(ble);
            expect(h.view.registeredBle(cloud)).not.toBe(original);
          } finally { profiles.complete(); h.view.ngOnDestroy(); environment.production = production; }
        });

      it('reconciles a room arriving after inventory and never renews a hidden peer', async () => {
        const production = environment.production;
        environment.production = true;
        const h = setup(true, true, [cloud]);
        try {
          await settle();
          expect(h.requests).toHaveLength(0);
          // UserService.getAllInfo applies the inventory before the new room snapshot.
          h.data.deviceDataLoader.next(true);
          h.data.loadRegions({ revision: 2, order: ['Lab'], rooms: { Lab: ids } });
          await settle();
          expect(h.requests.map(r => r.url)).toEqual(ids.map(id => API.DEVICE_V2.REGISTRATION_BINDING(id)));
          expect(h.view.deviceDataList).toEqual([cloud]);
          const old = h.view.registeredBle(cloud)!;
          h.data.loadRegions({ revision: 3, order: ['Lab'], rooms: { Lab: [cloud, ble] } });
          expect(h.view.registeredBle(cloud)).toBe(old);
          const late = h.delay();
          await h.renew();
          expect(h.requests).toHaveLength(4);
          h.data.loadRegions({ revision: 4, order: ['Lab'], rooms: { Lab: [ble] } });
          late.next();
          await settle();
          expect(h.view.deviceDataList).toEqual([ble]);
          expect(await h.renew('last')).toBe(true);
          expect(h.requests).toHaveLength(4);
          h.disagree();
          h.data.loadRegions({ revision: 5, order: ['Lab'], rooms: { Lab: ids } });
          await settle();
          expect(h.requests).toHaveLength(6);
          expect(h.view.deviceDataList).toEqual(ids);
          h.view.openRegisteredBle(old, new Event('click'));
          expect(h.navigate).not.toHaveBeenCalled();
        } finally { h.view.ngOnDestroy(); environment.production = production; }
      });

      it('defers newly visible room pairs until a pending renewal is committed', async () => {
        const production = environment.production;
        environment.production = true;
        const h = setup(true, true, [cloud]);
        try {
          let release!: () => void;
          h.persist.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
          const pending = h.renew();
          h.data.loadRegions({ revision: 2, order: ['Office'], rooms: { Office: ids } });
          h.view.roomName = 'Office';
          await settle();
          expect(h.requests).toHaveLength(0);
          release();
          expect(await pending).toBe(true);
          await settle();
          expect(h.requests).toHaveLength(2);
          expect(h.requests.every(r => r.headers.get('Authorization') === 'Bearer next-access')).toBe(true);
          expect(h.view.deviceDataList).toEqual([cloud]);
        } finally { h.view.ngOnDestroy(); environment.production = production; }
      });

      it.each(['commit', 'rollback', 'background'] as const)(
        'holds inventory-triggered reads during renewal and respects %s', async outcome => {
          const production = environment.production;
          environment.production = true;
          const h = setup(true, true);
          try {
            await settle();
            expect(h.view.deviceDataList).toEqual([cloud]);
            let release!: () => void;
            h.persist.mockImplementationOnce(() => new Promise<void>((resolve, reject) => {
              release = () => outcome === 'rollback' ? reject(Error('storage failed')) : resolve();
            }));
            const pending = h.renew();
            expect(h.data.isAuthCommitted).toBe(false);
            const replacement = 'ble_BAQEBAQEBAQEBAQEBAQEBA';
            h.replace(replacement);
            h.data.deviceDataLoader.next(true);
            await settle();
            expect(h.requests).toHaveLength(2);
            expect(h.view.deviceDataList).toEqual([replacement, cloud]);
            if (outcome === 'background') h.active.next(false);
            release();
            if (outcome === 'rollback') await expect(pending).rejects.toThrow('storage failed');
            else expect(await pending).toBe(true);
            await settle();
            expect(h.data.isAuthCommitted).toBe(true);
            if (outcome === 'commit') {
              expect(h.requests.slice(2).map(r => r.url)).toEqual([replacement, cloud].map(id =>
                API.DEVICE_V2.REGISTRATION_BINDING(id)));
              expect(h.requests.slice(2).every(r => r.headers.get('Authorization') === 'Bearer next-access')).toBe(true);
              expect(h.view.registeredBle(cloud)?.ble).toBe(replacement);
            } else {
              expect(h.requests).toHaveLength(2);
              expect(h.view.registeredBle(cloud)).toBeUndefined();
            }
          } finally { h.view.ngOnDestroy(); environment.production = production; }
        });

      it.each([true, false])('checks both normal company cards after login and renewal (agree=%s)', async agree => {
        const production = environment.production;
        environment.production = true;
        const h = setup(true, agree);
        try {
          await settle();
          expect(h.requests.map(r => r.url)).toEqual(ids.map(id => API.DEVICE_V2.REGISTRATION_BINDING(id)));
          expect(h.requests.every(r => r.method === 'GET' && r.headers.get('Authorization') === 'Bearer fixture-access'
            && r.context.get(GATEWAY_NO_AUTH_REPLAY))).toBe(true);
          expect(h.view.deviceDataList).toEqual(agree ? [cloud] : ids);
          const old = h.view.registeredBle(cloud);
          expect(old?.ble).toBe(agree ? ble : undefined);
          const renewal = h.renew();
          expect(h.view.registeredBle(cloud)).toBeUndefined();
          expect(await renewal).toBe(true);
          await settle();
          expect(h.requests).toHaveLength(4);
          expect(h.requests.slice(2).every(r => r.headers.get('Authorization') === 'Bearer next-access')).toBe(true);
          expect(h.view.deviceDataList).toEqual(agree ? [cloud] : ids);
          h.changeRegion();
          expect(h.view.deviceDataList).toEqual(ids);
          expect(h.view.registeredBle(cloud)).toBeUndefined();
        } finally { h.view.ngOnDestroy(); environment.production = production; }
      });
    }
    if (environment.production && API.BASE_URL === 'https://iot.yiyu.pro') return;
    it('leaves disabled profiles separate and does not dispatch directory reads', async () => {
      const h = setup(true, true);
      try {
        await settle();
        expect(await h.renew()).toBe(true);
        await settle();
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
  it('rechecks both cards with the renewed token and retires the previous link immediately', async () => {
    const h = setup(true, true);
    try {
      await settle();
      const old = h.view.registeredBle(cloud);
      expect(old?.ble).toBe(ble);
      const responses = h.delay();
      const renewed = h.renew();
      expect(h.view.registeredBle(cloud)).toBeUndefined();
      expect(await renewed).toBe(true);
      await settle();
      expect(h.requests.slice(2).map(r => r.url)).toEqual(ids.map(id => API.DEVICE_V2.REGISTRATION_BINDING(id)));
      for (const request of h.requests.slice(2)) {
        expect(request.headers.get('Authorization')).toBe('Bearer next-access');
        expect(request.context.get(GATEWAY_NO_AUTH_REPLAY)).toBe(true);
      }
      expect(h.view.deviceDataList).toEqual(ids);
      responses.next();
      await settle();
      expect(h.view.deviceDataList).toEqual([cloud]);
      h.view.openRegisteredBle(old!, new Event('click'));
      expect(h.navigate).not.toHaveBeenCalled();
      h.view.openRegisteredBle(h.view.registeredBle(cloud)!, new Event('click'));
      expect(h.navigate).toHaveBeenCalledExactlyOnceWith(['/device', ble]);
    } finally { h.view.ngOnDestroy(); }
  });

  it('rechecks once when two unrelated 401s share the interceptor renewal', async () => {
    const h = setup(true, true);
    try {
      await settle();
      const old = h.view.registeredBle(cloud);
      expect(old?.ble).toBe(ble);
      const me = () => firstValueFrom(h.http.get(API.AUTH.ME));
      await Promise.all([me(), me()]);
      await settle();
      expect(h.requests.filter(r => r.url === API.AUTH.REFRESH)).toHaveLength(1);
      expect(h.requests.filter(r => r.url === API.AUTH.ME)).toHaveLength(4);
      const reads = h.requests.filter(r => r.url.endsWith('/registration-binding'));
      expect(reads).toHaveLength(4);
      expect(reads.slice(2).every(r => r.headers.get('Authorization') === 'Bearer next-access')).toBe(true);
      expect(h.view.deviceDataList).toEqual([cloud]);
      expect(h.view.registeredBle(cloud)).not.toBe(old);
    } finally { h.view.ngOnDestroy(); }
  });

  it('ignores late proof from the preceding renewal when the new reads disagree', async () => {
    const h = setup(true, true);
    try {
      await settle();
      const previous = h.delay();
      await h.renew();
      await settle();
      expect(h.requests).toHaveLength(4);
      h.disagree();
      await h.renew('last');
      previous.next();
      await settle();
      expect(h.requests).toHaveLength(6);
      expect(h.view.deviceDataList).toEqual(ids);
      expect(h.view.registeredBle(cloud)).toBeUndefined();
    } finally { h.view.ngOnDestroy(); }
  });

  it('never refreshes or replays a refused directory read', async () => {
    const h = setup(true, true);
    try {
      await settle();
      h.deny();
      await h.renew();
      await settle();
      expect(h.requests).toHaveLength(4);
      expect(h.requests.every(r => r.method === 'GET')).toBe(true);
      expect(h.view.deviceDataList).toEqual(ids);
    } finally { h.view.ngOnDestroy(); }
  });

  it.each(['account', 'region', 'logout', 'background', 'rollback'] as const)(
    'does not query a retired or uncommitted view after %s', async change => {
      const h = setup(true, true);
      try {
        await settle();
        expect(h.view.registeredBle(cloud)?.ble).toBe(ble);
        let release!: () => void;
        h.persist.mockImplementationOnce(() => new Promise<void>((resolve, reject) => {
          release = () => change === 'rollback' ? reject(Error('storage failed')) : resolve();
        }));
        const pending = h.renew();
        expect(h.view.registeredBle(cloud)).toBeUndefined();
        expect(h.requests).toHaveLength(2);
        if (change === 'account') h.data.auth = { ...h.data.auth!, uuid: 'other' };
        if (change === 'region') h.changeRegion();
        if (change === 'logout') h.data.auth = null;
        if (change === 'background') h.active.next(false);
        release();
        if (change === 'rollback') await expect(pending).rejects.toThrow('storage failed');
        else expect(await pending).toBe(change === 'background');
        await settle();
        expect(h.requests).toHaveLength(2);
        expect(h.view.registeredBle(cloud)).toBeUndefined();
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
