import { HttpClient, provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { ChangeDetectorRef, Component, EventEmitter, Input, Output } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { provideRouter } from '@angular/router';
import { Capacitor } from '@capacitor/core';
import type { Position } from '@capacitor/geolocation';
import { ActionSheetController, NavController, provideIonicAngular } from '@ionic/angular/standalone';
import { BehaviorSubject, Subject } from 'rxjs';
import { API } from '../../configs/api.config';
import { setServiceRegion } from '../../configs/service-region.config';
import { BDeviceImgComponent } from '../../core/components/b-device-img/b-device-img.component';
import { LocationMapComponent, Wgs84MapPoint } from '../../core/components/location-map/location-map.component';
import { DEVICE_LOCATION_FRESH_MS } from '../../core/device-v2/device-location-telemetry';
import { DeviceUiEndpoint, DeviceUiPort, DeviceUiSnapshot } from '../../core/device-v2/device-ui.port';
import { GATEWAY_NO_AUTH_REPLAY } from '../../core/injectable/server.interceptor';
import { HeatmapDataset, HeatmapMetric, projectHeatmapData } from '../../core/maps/device-heatmap';
import { GatewayHttpError } from '../../core/model/response.model';
import { AppVisibilityService, AppVisibilityTransition } from '../../core/services/app-visibility.service';
import { DataService } from '../../core/services/data.service';
import { DeviceV2LocationTelemetryService } from '../../core/services/device-v2-location-telemetry.service';
import { DeviceV2LocationService } from '../../core/services/device-v2-location.service';
import { MapTileClientService } from '../../core/services/map-tile-client.service';
import { PhoneLocationError, PhoneLocationFix, PhoneLocationService } from '../../core/services/phone-location.service';
import { gisNavigationUrls } from './gis-navigation';
import { GisPage } from './gis.page';

const nativeLocator = vi.hoisted(() => ({ getCurrentPosition: vi.fn(), cancelCurrentPosition: vi.fn() }));
vi.mock('@capacitor/geolocation', () => ({ Geolocation: nativeLocator }));

const headers = { 'Cache-Control': 'private, no-store' };
const north = 'gis_synthetic_north';
const south = 'gis_synthetic_south';
const phoneFix: PhoneLocationFix = {
  longitude: 123, latitude: 32, coordinateSystem: 'WGS84',
  source: 'gnss', accuracyMeters: 12, measuredAt: 1000,
};

@Component({ selector: 'app-location-map', standalone: true, template: '' })
class GisMapStubComponent {
  @Input() active = false;
  @Input() markers: readonly { id: string; name: string; point: Wgs84MapPoint }[] = [];
  @Input() heatmapDataset: HeatmapDataset | null = null;
  @Input() heatmapMetric: HeatmapMetric | null = null;
  @Input() heatmapEnabled = false;
  @Input() selectedMarkerId: string | null = null;
  @Input() phonePoint: Wgs84MapPoint | null = null;
  @Output() markerSelect = new EventEmitter<string | null>();
  readonly focus = vi.fn();
}

@Component({ selector: 'b-device-img', standalone: true, template: '' })
class GisDeviceImageStubComponent {
  @Input() deviceId?: string;
  @Input() alt = '';
}

function snapshot(value: number, unit = '°C', fresh = true): DeviceUiSnapshot {
  const field: DeviceUiEndpoint = {
    id: 1, key: 'temperature', unit, role: 'property', valueType: 'number',
    readable: true, writable: false, notifies: true, value,
  };
  return {
    manifestRevision: 1, manifestFingerprint: 'synthetic-manifest', manifestAccepted: true,
    stateRevision: 1, stateFresh: fresh, endpoints: [field],
  };
}

const settle = async () => {
  for (let tick = 0; tick < 20; tick++) await Promise.resolve();
};

describe('GIS owner location and accepted state', () => {
  let page: GisPage;
  let http: HttpTestingController;

  function mount(render: boolean | 'no-tiles' = false) {
    const localOwner = { state: 'active', config: { mode: 'bbp2', isShared: false } };
    const devices: Record<string, typeof localOwner> = {
      [north]: structuredClone(localOwner), [south]: structuredClone(localOwner),
    };
    const data = {
      auth: { uuid: 'fixture-owner', accessToken: 'fixture-token' },
      sessionEpoch: 1,
      authDataChanged: new Subject<void>(),
      deviceDataLoader: new BehaviorSubject(true),
      device: { dict: devices },
    };
    const active = new BehaviorSubject(true);
    const transitions = new Subject<AppVisibilityTransition>();
    let lifecycleSequence = 0;
    function lifecycle(reason: 'pause' | 'stop' | 'resume') {
      transitions.next({ reason, sequence: ++lifecycleSequence });
      const nextActive = reason === 'resume';
      if (active.value !== nextActive) active.next(nextActive);
    }
    const visibility = { active, transitions };
    const states = new Map([
      [north, new BehaviorSubject(snapshot(0))],
      [south, new BehaviorSubject(snapshot(21, '°F'))],
    ]);
    const watchState = vi.fn((id: string) => {
      const state = states.get(id);
      if (!state) throw new Error('Unknown fixture state');
      return state.asObservable();
    });
    const readBrokerSnapshot = vi.fn<DeviceUiPort['readBrokerSnapshot']>()
      .mockRejectedValue(new GatewayHttpError({ httpStatus: 404, code: 'DEVICE_V2_STATE_NOT_READY', message: 'No saved sample' }));
    const deviceUi = { watchState, readBrokerSnapshot };
    const phone = { current: vi.fn<PhoneLocationService['current']>() };
    const nav = { navigateForward: vi.fn().mockResolvedValue(true) };
    const actionSheet = { create: vi.fn<ActionSheetController['create']>() };
    TestBed.configureTestingModule({
      imports: render ? [GisPage] : [],
      providers: [
        provideHttpClient(), provideHttpClientTesting(),
        ...(render ? [
          provideIonicAngular(), provideRouter([]),
          { provide: DataService, useValue: data },
          { provide: AppVisibilityService, useValue: visibility },
          { provide: DeviceUiPort, useValue: deviceUi },
          { provide: PhoneLocationService, useValue: phone },
          { provide: NavController, useValue: nav },
          { provide: ActionSheetController, useValue: actionSheet },
          { provide: MapTileClientService, useValue: {
            createSession: () => ({ current: () => true, loadConfig: async () => ({ enabled: false }), close: vi.fn() }),
          } },
        ] : []),
      ],
    });
    if (render) TestBed.overrideComponent(GisPage, {
      remove: { imports: render === 'no-tiles' ? [BDeviceImgComponent] : [LocationMapComponent, BDeviceImgComponent] },
      add: { imports: render === 'no-tiles' ? [GisDeviceImageStubComponent] : [GisMapStubComponent, GisDeviceImageStubComponent] },
    });
    http = TestBed.inject(HttpTestingController);
    const fixture = render ? TestBed.createComponent(GisPage) : undefined;
    page = fixture?.componentInstance ?? new GisPage(TestBed.inject(HttpClient), data as unknown as DataService,
      visibility as unknown as AppVisibilityService, TestBed.inject(DeviceV2LocationService),
      TestBed.inject(DeviceV2LocationTelemetryService), deviceUi as unknown as DeviceUiPort,
      { markForCheck: vi.fn() } as unknown as ChangeDetectorRef, phone as unknown as PhoneLocationService,
      nav as unknown as NavController, actionSheet as unknown as ActionSheetController);
    page.ionViewWillEnter();
    fixture?.detectChanges();
    return { data, active, lifecycle, states, watchState, readBrokerSnapshot, phone, nav, actionSheet, fixture };
  }

  async function roster(...devices: { logicalDeviceId: string; state?: string }[]) {
    const request = http.expectOne(API.DEVICE_V2.LIST);
    expect(request.request.method).toBe('GET');
    expect(request.request.context.get(GATEWAY_NO_AUTH_REPLAY)).toBe(true);
    request.flush({ status: 200, data: { devices: devices.map(device => ({ name: device.logicalDeviceId, state: 'active', ...device })) } });
    await settle();
  }

  function position(id: string, longitude = 120) {
    http.expectOne({ method: 'GET', url: API.DEVICE_V2.LOCATION(id) }).flush({
      status: 200,
      data: { logicalDeviceId: id, revision: 1, updatedAt: 1000,
        location: { longitude, latitude: 30, coordinateSystem: 'WGS84', source: 'manual' } },
    }, { headers });
  }

  function reportedPosition(id: string, ageMillis: number, longitudeE7 = 1200000000) {
    http.expectOne({ method: 'GET', url: API.DEVICE_V2.LOCATION_LATEST(id) }).flush({
      status: 200,
      data: {
        logicalDeviceId: id, source: 'device-gnss', coordinateSystem: 'WGS84',
        capability: { codec: 'device-gnss-v1', endpointId: 3, manifestFingerprint: 'a'.repeat(64) },
        sample: { longitudeE7, latitudeE7: 300000000, horizontalAccuracyCm: null, capturedAtUtcMillis: null,
          timeQuality: 0, ageMillisAtReceipt: ageMillis, receivedAt: 1000 },
        ageMillis, fresh: true,
      },
    }, { headers });
  }

  beforeEach(() => {
    localStorage.clear();
    nativeLocator.getCurrentPosition.mockReset();
    nativeLocator.cancelCurrentPosition.mockReset().mockResolvedValue(undefined);
  });
  afterEach(() => {
    page?.ngOnDestroy();
    http?.verify();
    TestBed.resetTestingModule();
    localStorage.clear();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('reads the accepted owners and observes numeric samples for only the selected key and unit', async () => {
    const { data, states, watchState } = mount();
    data.device.dict['cached-only'] = { state: 'active', config: { mode: 'bbp2', isShared: false } };
    data.device.dict['received'] = { state: 'active', config: { mode: 'bbp2', isShared: true } };
    await roster({ logicalDeviceId: north }, { logicalDeviceId: south },
      { logicalDeviceId: 'received' }, { logicalDeviceId: 'deleted', state: 'deleted' });
    position(north); position(south, 121);
    await settle();

    expect(page.markers.map(marker => marker.id)).toEqual([north, south]);
    expect(watchState.mock.calls).toEqual([[north], [south]]);
    expect(page.metrics.map(metric => metric.unit)).toEqual(['°C', '°F']);
    expect(page.snapshotNotice).toContain('最近已接收的数据');
    const dataset = page.heatmapDataset!;
    const byCelsius = projectHeatmapData(dataset.context, dataset, { key: 'temperature', unit: '°C' });
    expect(byCelsius.data).toEqual([{ lng: 120, lat: 30, count: 0 }]);

    states.get(north)!.next(snapshot(17, '°C', false));
    expect(page.metrics.map(metric => metric.unit)).toEqual(['°F']);
    data.device.dict[south].config.isShared = true;
    data.deviceDataLoader.next(true);
    expect(page.markers.map(marker => marker.id)).toEqual([north]);
    expect(page.heatmapDataset).toBeNull();
    expect(states.get(south)!.observers).toHaveLength(0);
    http.expectNone(() => true);
  });

  it.each(['revoked', 'stale'] as const)(
    'immediately replots the remaining metric after the selected reading becomes %s', async reason => {
      const { data, fixture, states, readBrokerSnapshot } = mount(true);
      await roster({ logicalDeviceId: north }, { logicalDeviceId: south });
      position(north); position(south, 121);
      await settle();
      fixture!.detectChanges();
      const root: HTMLElement = fixture!.nativeElement;
      const map: GisMapStubComponent = fixture!.debugElement.query(By.directive(GisMapStubComponent)).componentInstance;
      root.querySelector<HTMLButtonElement>('.gis-heatmap-toggle')!.click();
      fixture!.detectChanges();
      const select = (unit: string) => {
        const picker = root.querySelector<HTMLSelectElement>('.heatmap-controls select')!;
        picker.value = page.metrics.find(metric => metric.unit === unit)!.id;
        picker.dispatchEvent(new Event('change'));
        fixture!.detectChanges();
        expect(map.heatmapMetric?.unit).toBe(unit);
      };
      const plotted = () => map.heatmapDataset && map.heatmapMetric
        && projectHeatmapData(map.heatmapDataset.context, map.heatmapDataset, map.heatmapMetric).data;
      select('°F');
      expect(plotted()).toEqual([{ lng: 121, lat: 30, count: 21 }]);

      if (reason === 'revoked') {
        data.device.dict[south].config.isShared = true;
        data.deviceDataLoader.next(true);
      } else states.get(south)!.next(snapshot(17, '°F', false));
      fixture!.detectChanges();
      expect(map.heatmapMetric).toBeNull();
      expect(map.heatmapDataset).toBeNull();
      expect(page.metrics.map(metric => metric.unit)).toEqual(['°C']);

      map.markerSelect.emit(north);
      select('°C');
      expect(root.querySelector('.gis-device-metric strong')?.textContent).toBe('0 °C');
      expect(plotted()).toEqual([{ lng: 120, lat: 30, count: 0 }]);
      if (reason === 'revoked') expect(map.heatmapDataset?.ownerDeviceIds.has(south)).toBe(false);
      expect(readBrokerSnapshot).toHaveBeenCalledTimes(2);
      http.expectNone(() => true);
    },
  );

  it('checks GNSS age on metric selection even before the expiry timer runs', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const { states } = mount();
    await roster();
    page.selectSource('device');
    await roster({ logicalDeviceId: north }, { logicalDeviceId: south });
    reportedPosition(north, DEVICE_LOCATION_FRESH_MS - 2);
    reportedPosition(south, 0, 1210000000);
    await settle();
    page.selectMarker(north);
    const id = page.metrics.find(metric => metric.unit === '°F')!.id;
    vi.spyOn(performance, 'now').mockReturnValue(performance.now() + 3);
    page.selectMetric({ target: { value: id } } as unknown as Event);
    expect(page.selectedDevice).toBeUndefined();
    expect(page.markers.map(marker => marker.id)).toEqual([south]);
    expect(page.heatmapDataset?.samples.map(sample => sample.reported?.logicalDeviceId)).toEqual([south]);
    expect(states.get(north)!.observers).toHaveLength(0);
    http.expectNone(() => true);
  });

  it('retires a GNSS position that expired before device selection even when the timer is delayed', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const { states } = mount();
    await roster();
    page.selectSource('device');
    await roster({ logicalDeviceId: north }, { logicalDeviceId: south });
    reportedPosition(north, DEVICE_LOCATION_FRESH_MS - 2);
    reportedPosition(south, 0, 1210000000);
    await settle();
    vi.spyOn(performance, 'now').mockReturnValue(performance.now() + 3);
    page.selectMarker(north);
    expect(page.selectedDevice).toBeUndefined();
    expect(page.markers.map(marker => marker.id)).toEqual([south]);
    expect(states.get(north)!.observers).toHaveLength(0);
    http.expectNone(() => true);
  });

  it.each([[403, 'DENIED'], [404, 'DEVICE_NOT_FOUND'], [404, 'NOT_FOUND'], [410, 'GONE']] as const)(
    'removes the position and never reuses received samples after %i %s', async (httpStatus, code) => {
      const { watchState, readBrokerSnapshot } = mount();
      readBrokerSnapshot.mockRejectedValueOnce(new GatewayHttpError({ httpStatus, code, message: 'Unavailable' }));
      await roster({ logicalDeviceId: north }, { logicalDeviceId: south });
      position(north); position(south, 121); await settle();
      expect(page.markers.map(marker => marker.id)).toEqual([south]);
      expect(watchState.mock.calls).toEqual([[south]]);
      expect([...page.heatmapDataset!.ownerDeviceIds]).toEqual([south]);
    });

  it('drops a denied position from the owner projection before reading any samples', async () => {
    const { readBrokerSnapshot } = mount();
    await roster({ logicalDeviceId: north }, { logicalDeviceId: south });
    http.expectOne(API.DEVICE_V2.LOCATION(north)).flush({}, { status: 404, statusText: 'Not Found' });
    position(south, 121); await settle();
    expect(readBrokerSnapshot).toHaveBeenCalledTimes(1);
    expect([...page.heatmapDataset!.ownerDeviceIds]).toEqual([south]);
  });

  it.each([true, false])('retires a revoked watch including a synchronous initial emission (%s)', async immediate => {
    const { states, readBrokerSnapshot } = mount();
    const revoked = { ...snapshot(17), accessInvalidated: true };
    readBrokerSnapshot.mockResolvedValueOnce(snapshot(42));
    if (immediate) states.get(north)!.next(revoked);
    await roster({ logicalDeviceId: north }); position(north); await settle();
    if (!immediate) {
      page.selectMarker(north);
      expect(page.selectedDevice).toBeDefined();
      states.get(north)!.next(revoked);
    }
    expect(page.markers).toEqual([]); expect(page.heatmapDataset).toBeNull();
    expect(page.selectedDevice).toBeUndefined(); expect(states.get(north)!.observers).toHaveLength(0);
  });

  it('clears all positions on 401 even when the affected watch invalidated first', async () => {
    vi.useFakeTimers();
    const { states, readBrokerSnapshot } = mount();
    await roster({ logicalDeviceId: north }, { logicalDeviceId: south });
    position(north); position(south); await settle();
    readBrokerSnapshot.mockImplementationOnce(async () => {
      states.get(north)!.next({ ...snapshot(1), accessInvalidated: true });
      throw new GatewayHttpError({ httpStatus: 401, code: 'UNAUTHORIZED', message: 'Expired' });
    });
    states.get(north)!.next({ ...snapshot(2), stateRevision: 2 });
    await vi.advanceTimersByTimeAsync(1600);
    expect(page.phase).toBe('unavailable'); expect(page.markers).toEqual([]);
    expect(page.heatmapDataset).toBeNull(); expect(states.get(south)!.observers).toHaveLength(0);
  });

  it('drops cached coordinates during refresh and selects the latest GNSS read without a lease', async () => {
    const { states } = mount();
    await roster({ logicalDeviceId: north });
    position(north);
    await settle();
    expect(page.heatmapDataset).not.toBeNull();

    page.selectSource('device');
    expect(page.markers).toEqual([]);
    expect(page.heatmapDataset).toBeNull();
    expect(states.get(north)!.observers).toHaveLength(0);
    await roster({ logicalDeviceId: north });
    const request = http.expectOne({ method: 'GET', url: API.DEVICE_V2.LOCATION_LATEST(north) });
    request.flush({ status: 200, data: { logicalDeviceId: north, capability: null, source: 'device-gnss',
      coordinateSystem: 'WGS84', sample: null, ageMillis: null, fresh: false } }, { headers });
    await settle();
    expect(page.phase).toBe('ready');
    expect(page.markers).toEqual([]);
    http.expectNone(() => true);
  });

  it('offers dimensionless AQI from a missing manifest unit without mixing samples with a declared unit', async () => {
    const { states } = mount();
    const unitless = snapshot(35);
    unitless.endpoints[0] = { ...unitless.endpoints[0], key: 'aqi', unit: undefined };
    const declared = snapshot(60, 'index');
    declared.endpoints[0] = { ...declared.endpoints[0], key: 'aqi' };
    states.get(north)!.next(unitless);
    states.get(south)!.next(declared);
    await roster({ logicalDeviceId: north }, { logicalDeviceId: south });
    position(north); position(south, 121);
    await settle();

    expect(page.metrics.map(({ key, unit }) => ({ key, unit }))).toEqual([
      { key: 'aqi', unit: '' }, { key: 'aqi', unit: 'index' },
    ]);
    const dataset = page.heatmapDataset!;
    expect(projectHeatmapData(dataset.context, dataset, page.heatmapMetric!).data)
      .toEqual([{ lng: 120, lat: 30, count: 35 }]);
    http.expectNone(() => true);
  });

  it('does not plot a GNSS result that expired in transit or expose it to navigation', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const { readBrokerSnapshot, watchState } = mount();
    await roster();
    page.selectSource('device');
    await roster({ logicalDeviceId: north });
    await vi.advanceTimersByTimeAsync(3000);
    reportedPosition(north, DEVICE_LOCATION_FRESH_MS - 2000);
    await settle();
    expect(page.phase).toBe('ready'); expect(page.markers).toEqual([]);
    page.selectMarker(north); expect(page.selectedDevice).toBeUndefined();
    expect(page.heatmapDataset).toBeNull(); expect(readBrokerSnapshot).not.toHaveBeenCalled();
    expect(watchState).not.toHaveBeenCalled(); http.expectNone(() => true);
  });

  it('retires GNSS positions at each monotonic expiry with no refresh or lease', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const { states } = mount();
    await roster({ logicalDeviceId: north });
    position(north);
    await settle();
    page.selectSource('device');
    await roster({ logicalDeviceId: north }, { logicalDeviceId: south });
    reportedPosition(north, DEVICE_LOCATION_FRESH_MS - 2);
    reportedPosition(south, DEVICE_LOCATION_FRESH_MS - 5, 1210000000);
    await settle();
    expect(page.markers.map(marker => marker.id)).toEqual([north, south]);
    expect(page.heatmapDataset?.samples).toHaveLength(2);

    await vi.advanceTimersByTimeAsync(2);
    expect(page.markers.map(marker => marker.id)).toEqual([north, south]);
    await vi.advanceTimersByTimeAsync(1);
    expect(page.markers.map(marker => marker.id)).toEqual([south]);
    expect(page.heatmapDataset?.samples.map(sample => sample.reported?.logicalDeviceId)).toEqual([south]);
    expect(states.get(north)!.observers).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(3);
    expect(page.markers).toEqual([]);
    expect(page.heatmapDataset).toBeNull();
    expect(states.get(south)!.observers).toHaveLength(0);
    http.expectNone(() => true);
  });

  it.each(['refresh', 'background', 'leave'] as const)('cancels the GNSS expiry timer on %s', async action => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const { active, states } = mount();
    await roster({ logicalDeviceId: north });
    position(north);
    await settle();
    page.selectSource('device');
    await roster({ logicalDeviceId: north });
    reportedPosition(north, DEVICE_LOCATION_FRESH_MS - 5);
    await settle();
    const countWithExpiry = vi.getTimerCount();
    expect(countWithExpiry).toBeGreaterThan(0);

    if (action === 'refresh') {
      const refreshing = page.refresh();
      await roster();
      await refreshing;
    } else if (action === 'background') {
      active.next(false);
    } else {
      page.ionViewWillLeave();
    }
    expect(vi.getTimerCount()).toBe(countWithExpiry - 1);
    expect(states.get(north)!.observers).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(6);
    expect(page.markers).toEqual([]);
    expect(page.heatmapDataset).toBeNull();
    http.expectNone(() => true);
  });

  it('does not query positions when the owner list failed or a region change cancels it', async () => {
    mount();
    http.expectOne(API.DEVICE_V2.LIST).flush({ status: 503 }, { status: 503, statusText: 'Unavailable' });
    await settle();
    expect(page.phase).toBe('error');
    expect(page.mapActive).toBe(false);
    http.expectNone(() => true);

    const refreshed = page.refresh();
    const inFlight = http.expectOne(API.DEVICE_V2.LIST);
    setServiceRegion('Global');
    page.sessionChanged();
    await refreshed;
    expect(inFlight.cancelled).toBe(true);
    expect(page.phase).toBe('unavailable');
    expect(page.heatmapDataset).toBeNull();
    http.expectNone(() => true);
  });

  it('discards a late position result after backgrounding even if the read ignores cancellation', async () => {
    const { active } = mount();
    let finish!: (record: Awaited<ReturnType<DeviceV2LocationService['read']>>) => void;
    vi.spyOn(TestBed.inject(DeviceV2LocationService), 'read').mockImplementation(
      () => new Promise(resolve => { finish = resolve; }));
    await roster({ logicalDeviceId: north });
    active.next(false);
    finish({
      logicalDeviceId: north, revision: 1, updatedAt: 1000,
      location: { longitude: 120, latitude: 30, coordinateSystem: 'WGS84', source: 'manual' },
    });
    await settle();
    expect(page.mapActive).toBe(false);
    expect(page.markers).toEqual([]);
    expect(page.heatmapDataset).toBeNull();
    http.expectNone(() => true);
  });

  it('uses the Broker value on refresh and coalesces new watch hints without using their values', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const { states, readBrokerSnapshot } = mount();
    const watched = states.get(north)!;
    const counts = () => page.heatmapDataset
      ? projectHeatmapData(page.heatmapDataset.context, page.heatmapDataset, page.heatmapMetric!).data.map(item => item.count)
      : [];
    readBrokerSnapshot.mockResolvedValueOnce(snapshot(16));
    await roster({ logicalDeviceId: north });
    position(north);
    await settle();
    expect(counts()).toEqual([16]);
    expect(page.snapshotNotice).toBe('');
    await vi.advanceTimersByTimeAsync(1600);
    expect(readBrokerSnapshot).toHaveBeenCalledTimes(1);

    let finish!: (value: DeviceUiSnapshot) => void;
    readBrokerSnapshot.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    watched.next({ ...snapshot(80), stateRevision: 2 });
    watched.next({ ...snapshot(90), stateRevision: 3 });
    await vi.advanceTimersByTimeAsync(1499);
    expect(readBrokerSnapshot).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(readBrokerSnapshot).toHaveBeenCalledTimes(2);
    expect(counts()).toEqual([16]);

    watched.next({ ...snapshot(99), stateRevision: 4 });
    await vi.advanceTimersByTimeAsync(3000);
    expect(readBrokerSnapshot).toHaveBeenCalledTimes(2);
    finish({ ...snapshot(22), manifestFingerprint: 'new-broker-session', stateRevision: 1 });
    await settle();
    expect(counts()).toEqual([22]);

    readBrokerSnapshot.mockRejectedValueOnce(new GatewayHttpError({
      httpStatus: 503, code: 'UNAVAILABLE', message: 'Broker not available',
    }));
    await vi.advanceTimersByTimeAsync(1500);
    expect(readBrokerSnapshot).toHaveBeenCalledTimes(3);
    expect(counts()).toEqual([]);
    expect(page.snapshotNotice).toContain('最近上报数据未能加载');
    expect(page.markers.map(marker => marker.id)).toEqual([north]);
    await vi.advanceTimersByTimeAsync(3000);
    expect(readBrokerSnapshot).toHaveBeenCalledTimes(3);

    readBrokerSnapshot.mockResolvedValueOnce(snapshot(25));
    void page.refresh();
    await roster({ logicalDeviceId: north });
    position(north);
    await settle();
    expect(counts()).toEqual([25]);
    expect(page.snapshotNotice).toBe('');
    http.expectNone(() => true);
  });

  it('cancels a hinted Broker read when its device loses ownership and drops the late response', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const { data, states, readBrokerSnapshot } = mount();
    readBrokerSnapshot.mockResolvedValueOnce(snapshot(16));
    await roster({ logicalDeviceId: north });
    position(north);
    await settle();

    let finish!: (value: DeviceUiSnapshot) => void;
    readBrokerSnapshot.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    states.get(north)!.next({ ...snapshot(80), stateRevision: 2 });
    await vi.advanceTimersByTimeAsync(1500);
    expect(readBrokerSnapshot).toHaveBeenCalledTimes(2);
    const signal = readBrokerSnapshot.mock.calls[1][1];
    expect(signal.aborted).toBe(false);
    data.device.dict[north].config.isShared = true;
    data.deviceDataLoader.next(true);
    expect(signal.aborted).toBe(true);
    finish(snapshot(28));
    await settle();
    expect(page.markers).toEqual([]);
    expect(page.heatmapDataset).toBeNull();
    expect(states.get(north)!.observers).toHaveLength(0);
    http.expectNone(() => true);
  });

  it('renders only an authorized selected marker card, opens its current routes, and clears both close paths', async () => {
    const { data, fixture, nav } = mount(true);
    await roster({ logicalDeviceId: north });
    position(north);
    await settle();
    fixture!.detectChanges();
    const root: HTMLElement = fixture!.nativeElement;
    const map: GisMapStubComponent = fixture!.debugElement.query(By.directive(GisMapStubComponent)).componentInstance;

    map.markerSelect.emit(south);
    fixture!.detectChanges();
    expect(root.querySelector('.selected-device')).toBeNull();

    map.markerSelect.emit(north);
    fixture!.detectChanges();
    expect(map.selectedMarkerId).toBe(north);
    expect(root.querySelector('.selected-device h2')?.textContent).toBe(north);
    expect(root.querySelector('.gis-device-metric strong')?.textContent).toBe('0 °C');
    expect(root.querySelector('.gis-device-metric small')?.textContent).toBe('最近已接收');
    expect(fixture!.debugElement.query(By.directive(GisDeviceImageStubComponent)).componentInstance.deviceId).toBe(north);
    root.querySelector<HTMLButtonElement>('.gis-device-details')!.click();
    root.querySelector<HTMLButtonElement>('.gis-device-location')!.click();
    expect(nav.navigateForward.mock.calls).toEqual([
      [['/device', north]], [['/device-manager', north, 'location']],
    ]);

    root.querySelector<HTMLButtonElement>('.gis-device-close')!.click();
    fixture!.detectChanges();
    expect(map.selectedMarkerId).toBeNull();
    expect(root.querySelector('.selected-device')).toBeNull();

    map.markerSelect.emit(north);
    map.markerSelect.emit(null);
    fixture!.detectChanges();
    expect(root.querySelector('.selected-device')).toBeNull();

    map.markerSelect.emit(north);
    data.device.dict[north].config.isShared = true;
    data.deviceDataLoader.next(true);
    fixture!.detectChanges();
    expect(map.selectedMarkerId).toBeNull();
    expect(root.querySelector('.selected-device')).toBeNull();
    http.expectNone(() => true);
  });

  it('updates the selected card from the refresh button and protects its new reading from a late watch value', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const { states, readBrokerSnapshot, fixture } = mount(true);
    readBrokerSnapshot.mockResolvedValueOnce(snapshot(23));
    await roster({ logicalDeviceId: north });
    position(north);
    await settle();
    const root: HTMLElement = fixture!.nativeElement;
    const map: GisMapStubComponent = fixture!.debugElement.query(By.directive(GisMapStubComponent)).componentInstance;
    const cardReading = () => root.querySelector('.gis-device-metric strong')?.textContent;
    map.markerSelect.emit(north);
    fixture!.detectChanges();
    expect(cardReading()).toBe('23 °C');

    readBrokerSnapshot.mockResolvedValueOnce({ ...snapshot(24), stateRevision: 4 });
    root.querySelector<HTMLButtonElement>('.gis-refresh')!.click();
    fixture!.detectChanges();
    expect(cardReading()).toBeUndefined();
    await roster({ logicalDeviceId: north });
    position(north);
    await settle();
    fixture!.detectChanges();
    expect(map.selectedMarkerId).toBe(north);
    expect(cardReading()).toBe('24 °C');

    states.get(north)!.next({ ...snapshot(23), stateRevision: 3 });
    fixture!.detectChanges();
    expect(cardReading()).toBe('24 °C');
    expect(readBrokerSnapshot).toHaveBeenCalledTimes(2);
    readBrokerSnapshot.mockResolvedValueOnce({ ...snapshot(24), stateRevision: 4 });
    await vi.advanceTimersByTimeAsync(1500);
    fixture!.detectChanges();
    expect(readBrokerSnapshot).toHaveBeenCalledTimes(3);
    expect(cardReading()).toBe('24 °C');
    http.expectNone(() => true);
  });

  it('rechecks Broker once when the first watch frame has advanced during a refresh', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const { states, readBrokerSnapshot, fixture } = mount(true);
    await roster();
    fixture!.detectChanges();
    const watched = states.get(north)!;
    const latest = { ...snapshot(24), stateRevision: 2 };
    watched.next(latest);
    readBrokerSnapshot.mockResolvedValueOnce(snapshot(23)).mockResolvedValueOnce(latest);

    const root: HTMLElement = fixture!.nativeElement;
    root.querySelector<HTMLButtonElement>('.gis-refresh')!.click();
    await roster({ logicalDeviceId: north });
    position(north);
    await settle();
    fixture!.detectChanges();
    const map: GisMapStubComponent = fixture!.debugElement.query(By.directive(GisMapStubComponent)).componentInstance;
    map.markerSelect.emit(north);
    fixture!.detectChanges();
    const cardReading = () => root.querySelector('.gis-device-metric strong')?.textContent;
    expect(cardReading()).toBe('23 °C');
    expect(readBrokerSnapshot).toHaveBeenCalledTimes(1);

    watched.next(latest);
    await vi.advanceTimersByTimeAsync(1499);
    expect(cardReading()).toBe('23 °C');
    expect(readBrokerSnapshot).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    fixture!.detectChanges();
    expect(cardReading()).toBe('24 °C');
    expect(readBrokerSnapshot).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(3000);
    expect(readBrokerSnapshot).toHaveBeenCalledTimes(2);
  });

  it('can preview the selected owner position without tiles and clears it on deselection, revocation or logout', async () => {
    const { fixture, states, nav, data, phone } = mount('no-tiles');
    await roster({ logicalDeviceId: north }, { logicalDeviceId: south });
    position(north); position(south, 0); await settle();
    fixture!.detectChanges();
    const root: HTMLElement = fixture!.nativeElement;
    const coordinates = () => Array.from(root.querySelectorAll('.coordinate-preview dd'), item => item.textContent);
    const picker = root.querySelector<HTMLSelectElement>('.gis-device-picker select')!;
    expect(picker.value).toBe('');
    const choose = (id: string) => {
      picker.value = id;
      picker.dispatchEvent(new Event('change'));
      fixture!.detectChanges();
    };
    expect(coordinates()).toEqual([]);
    choose(north);
    expect(root.querySelector('.selected-device h2')?.textContent).toBe(north);
    expect(coordinates()).toEqual(['120°', '30°']);
    expect(root.querySelector('.coordinate-preview')?.textContent).toContain('非地理底图');
    choose('');
    expect(coordinates()).toEqual([]);
    choose(south);
    expect(coordinates()).toEqual(['0°', '30°']);
    choose(north);
    expect(nav.navigateForward).not.toHaveBeenCalled();
    expect(phone.current).not.toHaveBeenCalled();
    states.get(north)!.next({ ...snapshot(0), accessInvalidated: true });
    fixture!.detectChanges();
    expect(coordinates()).toEqual([]);
    expect(root.querySelector('.selected-device')).toBeNull();
    choose(south);
    expect(coordinates()).toEqual(['0°', '30°']);
    data.auth.accessToken = '';
    data.authDataChanged.next();
    fixture!.detectChanges();
    expect(coordinates()).toEqual([]);
    expect(root.querySelector('.gis-device-picker, .selected-device')).toBeNull();
    expect(page.heatmapDataset).toBeNull();
    http.expectNone(() => true);
  });

  it('retires the previous coordinate preview during refresh and on an account switch', async () => {
    const { fixture, data } = mount('no-tiles');
    const root: HTMLElement = fixture!.nativeElement;
    const longitude = () => root.querySelector('.coordinate-preview dd')?.textContent;
    await roster({ logicalDeviceId: north });
    position(north); await settle();
    fixture!.detectChanges();
    const picker = root.querySelector<HTMLSelectElement>('.gis-device-picker select')!;
    picker.value = north;
    picker.dispatchEvent(new Event('change'));
    fixture!.detectChanges();
    expect(longitude()).toBe('120°');
    const refreshed = page.refresh();
    fixture!.detectChanges();
    expect(longitude()).toBeUndefined();
    await roster({ logicalDeviceId: north });
    position(north, -72); await refreshed;
    fixture!.detectChanges();
    expect(longitude()).toBe('-72°');
    data.auth.uuid = 'another-owner';
    data.sessionEpoch++;
    data.authDataChanged.next();
    fixture!.detectChanges();
    expect(longitude()).toBeUndefined();
    expect(page.markers).toEqual([]);
    http.expectNone(() => true);
  });

  it('builds two fixed WGS84 map targets and rejects invalid coordinates', () => {
    expect(gisNavigationUrls({ longitude: 120, latitude: -0.0000001 })).toEqual({
      system: 'geo:-0.0000001,120.0000000',
      web: 'https://www.google.com/maps/search/?api=1&query=-0.0000001%2C120.0000000',
    });
    expect(gisNavigationUrls({ longitude: 0, latitude: 0 })?.system).toBe('geo:0.0000000,0.0000000');
    expect(gisNavigationUrls({ longitude: 181, latitude: 0 })).toBeNull();
    expect(gisNavigationUrls({ longitude: 0, latitude: -91 })).toBeNull();
    expect(gisNavigationUrls({ longitude: NaN, latitude: 0 })).toBeNull();
    expect(gisNavigationUrls({ longitude: 0, latitude: Infinity })).toBeNull();
  });

  it('launches only the explicitly chosen map and blocks a stale sheet after account change', async () => {
    vi.spyOn(Capacitor, 'getPlatform').mockReturnValue('android');
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    const { data, fixture, actionSheet } = mount(true);
    await roster({ logicalDeviceId: north });
    position(north);
    await settle();
    const root: HTMLElement = fixture!.nativeElement;
    const map: GisMapStubComponent = fixture!.debugElement.query(By.directive(GisMapStubComponent)).componentInstance;
    map.markerSelect.emit(north);
    fixture!.detectChanges();

    let finish!: () => void;
    const sheet = {
      present: vi.fn().mockResolvedValue(undefined),
      dismiss: vi.fn().mockImplementation(() => { finish(); return Promise.resolve(true); }),
      onDidDismiss: vi.fn(() => new Promise<void>(resolve => { finish = resolve; })),
    };
    actionSheet.create.mockResolvedValue(sheet as unknown as HTMLIonActionSheetElement);
    async function showMenu(index: number) {
      root.querySelector<HTMLButtonElement>('.gis-device-navigation')!.click();
      await settle();
      const buttons = actionSheet.create.mock.calls.at(-1)![0]!.buttons!;
      const option = buttons[index];
      if (typeof option === 'string') throw new Error('Expected an action sheet button');
      return option;
    }

    const system = await showMenu(0);
    expect(open).not.toHaveBeenCalled();
    expect(system.text).toBe('系统地图');
    system.handler?.();
    expect(open).toHaveBeenCalledExactlyOnceWith('geo:30.0000000,120.0000000', '_self', undefined);
    finish();
    await settle();
    open.mockClear();

    const web = await showMenu(1);
    expect(web.text).toBe('Google 地图网页版');
    web.handler?.();
    expect(open).toHaveBeenCalledExactlyOnceWith(
      'https://www.google.com/maps/search/?api=1&query=30.0000000%2C120.0000000', '_blank', 'noopener,noreferrer',
    );
    finish();
    await settle();
    open.mockClear();

    const stale = await showMenu(0);
    data.auth.uuid = 'new-fixture-owner';
    data.sessionEpoch++;
    data.authDataChanged.next();
    stale.handler?.();
    expect(sheet.dismiss).toHaveBeenCalledOnce();
    expect(open).not.toHaveBeenCalled();
    fixture!.detectChanges();
    expect(root.querySelector('.selected-device')).toBeNull();
    http.expectNone(() => true);
  });

  it('starts the phone request from the rendered control, shows denial recovery, and previews independently of devices', async () => {
    const { phone, fixture } = mount(true);
    await roster({ logicalDeviceId: north });
    position(north);
    await settle();
    fixture!.detectChanges();
    const root: HTMLElement = fixture!.nativeElement;
    const map: GisMapStubComponent = fixture!.debugElement.query(By.directive(GisMapStubComponent)).componentInstance;
    const button = root.querySelector<HTMLButtonElement>('.gis-phone-location')!;
    const dataset = map.heatmapDataset;
    expect(dataset?.samples).toHaveLength(1);
    expect(phone.current).not.toHaveBeenCalled();
    map.markerSelect.emit(north);
    phone.current.mockRejectedValueOnce(new PhoneLocationError('permission'));
    button.click();
    fixture!.detectChanges();
    expect(button.disabled).toBe(true);
    await settle();
    fixture!.detectChanges();
    expect(root.querySelector('[role="alert"]')?.textContent).toContain('未获手机定位权限');
    expect(root.querySelector('[role="alert"]')?.textContent).toContain('拖动或缩放地图');
    expect(root.querySelector('.gis-device-location')).not.toBeNull();
    expect(map.phonePoint).toBeNull();
    root.querySelector<HTMLButtonElement>('.gis-focus-map')!.click();
    expect(map.focus).toHaveBeenCalledOnce();

    phone.current.mockResolvedValueOnce(phoneFix);
    button.click();
    await settle();
    fixture!.detectChanges();
    expect(phone.current).toHaveBeenCalledTimes(2);
    expect(root.querySelector('[role="alert"]')).toBeNull();
    expect(map.phonePoint).toEqual({ longitude: 123, latitude: 32 });
    expect(map.markers.map(marker => marker.id)).toEqual([north]);
    expect(map.heatmapDataset).toBe(dataset);
    http.expectNone(() => true);

    page.ionViewWillLeave();
    fixture!.detectChanges();
    expect(map.phonePoint).toBeNull();
    expect(root.querySelector('.selected-device')).toBeNull();
  });

  it.each(['denied before resume', 'granted after resume'] as const)(
    'keeps one Android permission-paused location and renders the result when %s', async outcome => {
      vi.spyOn(Capacitor, 'getPlatform').mockReturnValue('android');
      let finish!: (position: Position) => void;
      let reject!: (error: unknown) => void;
      nativeLocator.getCurrentPosition.mockImplementation(
        () => new Promise<Position>((resolve, fail) => { finish = resolve; reject = fail; }),
      );
      const realPhone = new PhoneLocationService();
      const { fixture, lifecycle, phone } = mount(true);
      phone.current.mockImplementation(signal => realPhone.current(signal));
      await roster();
      fixture!.detectChanges();
      const root: HTMLElement = fixture!.nativeElement;
      const map: GisMapStubComponent = fixture!.debugElement.query(By.directive(GisMapStubComponent)).componentInstance;
      root.querySelector<HTMLButtonElement>('.gis-phone-location')!.click();
      expect(phone.current).toHaveBeenCalledTimes(1);
      const signal = phone.current.mock.calls[0][0];
      lifecycle('pause');
      fixture!.detectChanges();
      expect(signal.aborted).toBe(false);
      expect(map.active).toBe(false);
      expect(page.phoneLocating).toBe(true);

      if (outcome === 'denied before resume') {
        reject({ code: 'OS-PLUG-GLOC-0003' });
        await settle();
        fixture!.detectChanges();
        expect(root.querySelector('[role="alert"]')).toBeNull();
        expect(page.phonePoint).toBeNull();
      }
      lifecycle('resume');
      if (outcome === 'granted after resume') {
        finish({ timestamp: 1000, coords: { latitude: 32, longitude: 123, accuracy: 8,
          altitude: null, altitudeAccuracy: null, speed: null, heading: null,
          magneticHeading: null, trueHeading: null, headingAccuracy: null, course: null } });
      }
      await roster();
      fixture!.detectChanges();
      if (outcome === 'denied before resume') {
        expect(root.querySelector('[role="alert"]')?.textContent).toContain('未获手机定位权限');
        expect(root.querySelector('.gis-focus-map')).not.toBeNull();
        expect(map.phonePoint).toBeNull();
      } else {
        expect(map.phonePoint).toEqual({ longitude: 123, latitude: 32 });
        expect(root.querySelector('[role="alert"]')).toBeNull();
      }
      expect(phone.current).toHaveBeenCalledTimes(1);
      expect(nativeLocator.getCurrentPosition).toHaveBeenCalledTimes(1);
      expect(nativeLocator.cancelCurrentPosition).not.toHaveBeenCalled();
      expect(page.phoneLocating).toBe(false);
      expect(map.heatmapDataset).toBeNull();
      http.expectNone(() => true);
    },
  );

  it.each(['account', 'region', 'background', 'stop', 'leave', 'refresh'] as const)(
    'aborts the phone request and ignores a late fix after %s', async action => {
      const { active, data, lifecycle, phone } = mount();
      await roster();
      let finish!: (fix: PhoneLocationFix) => void;
      phone.current.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
      const locating = page.locatePhone();
      void page.locatePhone();
      expect(phone.current).toHaveBeenCalledTimes(1);
      const signal = phone.current.mock.calls[0][0];
      expect(signal.aborted).toBe(false);
      if (action !== 'background' && action !== 'refresh') {
        lifecycle('pause');
        expect(signal.aborted).toBe(false);
      }

      switch (action) {
        case 'account':
          data.auth.uuid = 'new-fixture-owner';
          data.sessionEpoch++;
          data.authDataChanged.next();
          break;
        case 'region':
          setServiceRegion('Global');
          page.sessionChanged();
          break;
        case 'background':
          active.next(false);
          break;
        case 'stop':
          lifecycle('stop');
          break;
        case 'leave':
          page.ionViewWillLeave();
          break;
        case 'refresh':
          void page.refresh();
          await roster();
          break;
      }
      expect(signal.aborted).toBe(true);
      finish(phoneFix);
      await locating;
      expect(page.phoneLocating).toBe(false);
      expect(page.phonePoint).toBeNull();
      expect(page.phoneError).toBe('');
      http.expectNone(() => true);
    },
  );
});
