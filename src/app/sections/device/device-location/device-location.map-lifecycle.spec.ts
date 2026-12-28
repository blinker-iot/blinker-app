import { bindAuthSessionScope, captureAuthSessionScope } from '../../../core/services/auth-session-scope';
import { HTTP_INTERCEPTORS, provideHttpClient, withInterceptorsFromDi } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { ActivatedRoute, convertToParamMap, provideRouter } from '@angular/router';
import { NavController, provideIonicAngular } from '@ionic/angular/standalone';
import { BehaviorSubject, Subject } from 'rxjs';
import { API } from '../../../configs/api.config';
import { LocationMapComponent } from '../../../core/components/location-map/location-map.component';
import { DeviceLocationRecord } from '../../../core/device-v2/device-location';
import { DeviceUiPort, DeviceUiSnapshot } from '../../../core/device-v2/device-ui.port';
import { ServerInterceptor } from '../../../core/injectable/server.interceptor';
import { ManagedMapError, ManagedMapSession } from '../../../core/maps/managed-map';
import { AppVisibilityService } from '../../../core/services/app-visibility.service';
import { DataService } from '../../../core/services/data.service';
import { MapTileClientService } from '../../../core/services/map-tile-client.service';
import { PhoneLocationService } from '../../../core/services/phone-location.service';
import { DeviceLocationPage } from './device-location.page';

const id = 'device_location_map_owner';
const recorded: DeviceLocationRecord = { logicalDeviceId: id, revision: 1, updatedAt: 1000,
  location: { longitude: 120, latitude: 30, coordinateSystem: 'WGS84', source: 'manual' } };

describe('location page retains the real map terminal state across foreground recovery', () => {
  let fixture: ComponentFixture<DeviceLocationPage> | undefined;
  afterEach(() => {
    try { TestBed.inject(HttpTestingController).verify(); }
    finally {
      fixture?.destroy(); fixture = undefined;
      TestBed.resetTestingModule(); localStorage.clear(); vi.restoreAllMocks();
    }
  });

  it.each(['auth', 'forbidden', 'limit', 'disabled'] as const)(
    'keeps %s terminal while hiding and releasing the child, until an explicit retry', async kind => {
      localStorage.clear();
      const data = { auth: { uuid: 'owner', accessToken: 'test-access', refreshToken: 'test-refresh', tokenType: 'bearer' },
        sessionEpoch: 1, authDataChanged: new Subject<void>(), deviceDataLoader: new BehaviorSubject(true),
        device: { dict: { [id]: { state: 'active', deviceName: id, name: '位置测试设备',
          config: { mode: 'bbp2', disabled: false, isPreview: false, isShared: false } } } } };
      const auth = data.auth, epoch = data.sessionEpoch;
      bindAuthSessionScope(auth, captureAuthSessionScope(),
        () => data.auth === auth && data.sessionEpoch === epoch);
      const visibility = { active: new BehaviorSubject(true) };
      const snapshot = new BehaviorSubject<DeviceUiSnapshot>({ manifestAccepted: true, manifestRevision: 1,
        manifestFingerprint: 'accepted-test', stateRevision: 1, stateFresh: true, endpoints: [] });
      const loadConfig = vi.fn().mockResolvedValue({ enabled: false });
      if (kind !== 'disabled') loadConfig.mockRejectedValueOnce(new ManagedMapError(kind));
      const sessions: ManagedMapSession[] = [];
      const createSession = vi.fn(() => {
        let open = true;
        const session: ManagedMapSession = { loadConfig, getTile: vi.fn(), current: () => open,
          close: vi.fn(() => { open = false; }) };
        sessions.push(session); return session;
      });
      const phoneLocation = { current: vi.fn() };
      TestBed.configureTestingModule({ imports: [DeviceLocationPage], providers: [
        provideRouter([]), provideIonicAngular({ animated: false }),
        provideHttpClient(withInterceptorsFromDi()), provideHttpClientTesting(),
        { provide: HTTP_INTERCEPTORS, useClass: ServerInterceptor, multi: true },
        { provide: ActivatedRoute, useValue: { snapshot: { paramMap: convertToParamMap({ id }), data: { showDeviceMap: true } } } },
        { provide: DataService, useValue: data }, { provide: AppVisibilityService, useValue: visibility },
        { provide: MapTileClientService, useValue: { createSession } },
        { provide: PhoneLocationService, useValue: phoneLocation },
        { provide: DeviceUiPort, useValue: { watchState: () => snapshot.asObservable() } },
        { provide: NavController, useValue: { navigateRoot: vi.fn() } },
      ] });
      await TestBed.compileComponents();
      fixture = TestBed.createComponent(DeviceLocationPage);
      const page = fixture.componentInstance, http = TestBed.inject(HttpTestingController);
      const element = fixture.nativeElement as HTMLElement;
      const preview = () => element.querySelector('.coordinate-preview');
      const pin = () => preview()?.querySelector('.coordinate-pin');
      const child = () => fixture!.debugElement.query(By.directive(LocationMapComponent))?.componentInstance as LocationMapComponent | undefined;
      const settle = async () => {
        for (let pass = 0; pass < 3; pass++) {
          fixture!.detectChanges();
          for (let tick = 0; tick < 12; tick++) await Promise.resolve();
        }
        fixture!.detectChanges();
      };
      const read = async () => {
        const request = http.expectOne(API.DEVICE_V2.LOCATION(id));
        expect(request.request.method).toBe('GET');
        request.flush({ status: 200, data: recorded }, { headers: { 'Cache-Control': 'no-store' } });
        await settle();
      };

      fixture.detectChanges(); page.ionViewWillEnter(); await settle();
      expect(child()!.active).toBe(false); expect(loadConfig).not.toHaveBeenCalled();
      await read();
      const originalChild = child()!;
      const failureState = kind === 'disabled' ? 'unavailable' : kind;
      expect(originalChild).toBeInstanceOf(LocationMapComponent);
      expect(originalChild.mapState).toBe(failureState);
      expect(createSession).toHaveBeenCalledOnce(); expect(loadConfig).toHaveBeenCalledOnce();
      expect(sessions[0].close).toHaveBeenCalledOnce();
      if (kind === 'auth' || kind === 'forbidden') {
        expect(preview()).toBeNull();
      } else {
        expect(preview()?.textContent).toContain('非地理底图');
        expect(preview()?.textContent).toContain('已保存的坐标');
        expect(Array.from(preview()!.querySelectorAll('dd'), el => el.textContent)).toEqual(['120°', '30°']);
        expect(pin()?.getAttribute('cx')).toBe('300');
        expect(pin()?.getAttribute('cy')).toBe('60');
      }

      visibility.active.next(false); await settle();
      expect(child()).toBe(originalChild);
      expect(element.querySelector<HTMLElement>('.map-area')!.hidden).toBe(true);
      expect(originalChild.active).toBe(false);
      expect(element.querySelector('.leaflet-pane')).toBeNull();
      expect(page.record).toBeNull();
      expect(preview()).toBeNull();

      visibility.active.next(true); await settle(); await read();
      expect(child()).toBe(originalChild);
      expect(element.querySelector<HTMLElement>('.map-area')!.hidden).toBe(false);
      expect(originalChild.mapState).toBe(failureState);
      expect(createSession).toHaveBeenCalledOnce(); expect(loadConfig).toHaveBeenCalledOnce();
      expect(phoneLocation.current).not.toHaveBeenCalled();
      expect(sessions.every(session => vi.mocked(session.getTile).mock.calls.length === 0)).toBe(true);

      page.selectSource('device'); await settle();
      expect(preview()).toBeNull();
      http.expectOne(API.DEVICE_V2.LOCATION_LATEST(id)).flush({ status: 200, data: {
        logicalDeviceId: id, source: 'device-gnss', coordinateSystem: 'WGS84',
        capability: { codec: 'device-gnss-v1', endpointId: 3, manifestFingerprint: 'a'.repeat(64) },
        sample: { longitudeE7: -1205000000, latitudeE7: 0, horizontalAccuracyCm: null, capturedAtUtcMillis: null,
          timeQuality: 0, ageMillisAtReceipt: 0, receivedAt: Date.now() }, ageMillis: 0, fresh: true,
      } }, { headers: { 'Cache-Control': 'no-store' } });
      await settle();
      const open = http.expectOne(API.DEVICE_V2.LOCATION_LEASE(id));
      expect(open.request.body.operation).toBe('open');
      open.flush({ status: 200, data: { logicalDeviceId: id, leaseId: open.request.body.leaseId, phase: 'active',
        intervalMs: 5000, expiresAt: Date.now() + 30000, leaseMs: 30000 } }, { headers: { 'Cache-Control': 'no-store' } });
      await settle();
      if (kind === 'auth' || kind === 'forbidden') expect(preview()).toBeNull();
      else {
        expect(preview()?.textContent).toContain('设备上报');
        expect(preview()?.textContent).not.toContain('已保存');
        expect(pin()?.getAttribute('cx')).toBe('59.5');
        expect(pin()?.getAttribute('cy')).toBe('90');
        expect(Array.from(preview()!.querySelectorAll('dd'), el => el.textContent)).toEqual(['-120.5°', '0°']);
      }
      expect(page.canMutate).toBe(false);
      page.selectSource('installation'); await settle();
      const close = http.expectOne(API.DEVICE_V2.LOCATION_LEASE(id));
      expect(close.request.body.operation).toBe('close');
      close.flush({ status: 200, data: { logicalDeviceId: id, leaseId: open.request.body.leaseId, phase: 'closed',
        intervalMs: 5000, expiresAt: Date.now(), leaseMs: 0 } }, { headers: { 'Cache-Control': 'no-store' } });
      await settle();
      expect(page.point).toEqual(recorded.location); expect(loadConfig).toHaveBeenCalledOnce();
      if (kind === 'disabled') {
        const writes = vi.spyOn(Storage.prototype, 'setItem');
        page.startEditing(); await settle();
        expect(preview()?.textContent).toContain('坐标预览');
        page.edit('latitude', ''); await settle();
        expect(pin()).toBeNull();
        expect(preview()?.textContent).not.toContain('120°');
        page.edit('longitude', '0'); page.edit('latitude', '0'); await settle();
        expect(pin()?.getAttribute('cx')).toBe('180');
        expect(pin()?.getAttribute('cy')).toBe('90');
        page.edit('longitude', '-180'); page.edit('latitude', '-90'); await settle();
        expect(pin()?.getAttribute('cx')).toBe('0');
        expect(pin()?.getAttribute('cy')).toBe('180');
        page.edit('latitude', '91'); await settle();
        expect(pin()).toBeNull(); expect(page.canSave).toBe(false);
        page.cancelEditing(); await settle();
        expect(pin()?.getAttribute('cx')).toBe('300');
        expect(page.record).toEqual(recorded);
        expect(writes).not.toHaveBeenCalled(); http.expectNone(() => true);
        page.selectSource('network'); await settle();
        expect(preview()).toBeNull();
        page.selectSource('installation'); await settle();
        expect(pin()?.getAttribute('cy')).toBe('60');
        expect(loadConfig).toHaveBeenCalledOnce();
        preview()!.querySelector('button')!.click();
      } else originalChild.refresh();
      await settle();
      expect(createSession).toHaveBeenCalledTimes(2); expect(loadConfig).toHaveBeenCalledTimes(2);
      expect(phoneLocation.current).not.toHaveBeenCalled();
      expect(sessions.every(session => vi.mocked(session.getTile).mock.calls.length === 0)).toBe(true);
      data.device.dict[id].config.isShared = true;
      data.deviceDataLoader.next(true); await settle();
      expect(preview()).toBeNull(); expect(page.record).toBeNull();
      http.expectNone(() => true);
    });
});
