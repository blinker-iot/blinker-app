import { HttpClient, HttpContext, HttpErrorResponse } from '@angular/common/http';
import { ChangeDetectionStrategy, ChangeDetectorRef, Component, OnDestroy, ViewChild } from '@angular/core';
import { Capacitor } from '@capacitor/core';
import {
  ActionSheetController, IonBackButton, IonButtons, IonContent, IonHeader, IonSpinner, IonTitle, IonToolbar, NavController,
} from '@ionic/angular/standalone';
import { firstValueFrom, fromEvent, Subscription, takeUntil, timeout } from 'rxjs';
import { API } from '../../configs/api.config';
import { getServiceRegion, ServiceRegion } from '../../configs/service-region.config';
import { BDeviceImgComponent } from '../../core/components/b-device-img/b-device-img.component';
import { LocationMapComponent, Wgs84MapPoint } from '../../core/components/location-map/location-map.component';
import { assertDeviceV2AccountContext, captureDeviceV2AccountContext, DeviceV2AccountContext } from '../../core/device-v2/account-scope';
import { DeviceLocationRecord } from '../../core/device-v2/device-location';
import {
  DEVICE_LOCATION_FRESH_MS, DeviceLocationTelemetryLatest, locationTelemetryFreshness, locationTelemetryMapPoint,
} from '../../core/device-v2/device-location-telemetry';
import { DeviceUiEndpoint, DeviceUiPort, DeviceUiSnapshot } from '../../core/device-v2/device-ui.port';
import { GATEWAY_NO_AUTH_REPLAY } from '../../core/injectable/server.interceptor';
import { HeatmapDataset, HeatmapMetric, OwnedHeatmapSample } from '../../core/maps/device-heatmap';
import { validMapPoint } from '../../core/maps/map-tiles';
import { DeviceKeyListResponse, DeviceKeyLogicalDevice, GatewayHttpError } from '../../core/model/response.model';
import { AppVisibilityService } from '../../core/services/app-visibility.service';
import { DataService } from '../../core/services/data.service';
import { DeviceV2LocationTelemetryService } from '../../core/services/device-v2-location-telemetry.service';
import { DeviceV2LocationService } from '../../core/services/device-v2-location.service';
import { PhoneLocationError, PhoneLocationService } from '../../core/services/phone-location.service';
import { gisNavigationUrls } from './gis-navigation';

type PositionSource = HeatmapDataset['positionSource'];
type PagePhase = 'idle' | 'loading' | 'ready' | 'error' | 'unavailable';

interface GisScope {
  context: DeviceV2AccountContext;
  region: ServiceRegion;
}

interface GisRequest extends GisScope {
  controller: AbortController;
  brokerHints: Set<LocatedDevice>;
  brokerRefreshTimer?: ReturnType<typeof setTimeout>;
  brokerRefreshing: boolean;
}

type GisPhoneResult = { point: Wgs84MapPoint } | { error: string };

interface GisPhoneRequest extends GisScope {
  controller: AbortController;
  result?: GisPhoneResult;
}

interface LocatedDevice {
  id: string;
  name: string;
  point: Wgs84MapPoint;
  location?: DeviceLocationRecord;
  reported?: DeviceLocationTelemetryLatest;
  reportedAt?: number;
  brokerSnapshot?: DeviceUiSnapshot;
  brokerState?: 'ready' | 'missing' | 'failed';
  brokerVerified?: boolean;
  brokerRead?: AbortController;
  watchSnapshot?: DeviceUiSnapshot;
  watchHint?: string | null;
}

interface MetricChoice extends HeatmapMetric {
  id: string;
  label: string;
}

const preferredMetrics = ['aqi', 'pm25', 'pm10', 'temperature', 'temp', 'humi', 'humidity', 'co2'];
const metricLabels = new Map([
  ['pm25', 'PM2.5'], ['pm10', 'PM10'], ['aqi', '空气质量指数'], ['co2', '二氧化碳'],
  ['temperature', '温度'], ['temp', '温度 (temp)'], ['humidity', '湿度'], ['humi', '湿度 (humi)'],
]);
const nonMeasurements = new Set(['state', 'enable', 'version', 'newVersion', 'hasNewVersion']);
const locationReadBatch = 4;
const brokerRefreshDelayMs = 1500;

function statusOf(error: unknown): number | undefined {
  if (error instanceof GatewayHttpError) return error.httpStatus;
  return error instanceof HttpErrorResponse ? error.status : undefined;
}

function accessLost(error: unknown): boolean {
  const status = statusOf(error);
  return status === 403 || status === 404 || status === 410;
}

function priority(key: string): number {
  const rank = preferredMetrics.indexOf(key);
  return rank < 0 ? preferredMetrics.length : rank;
}

function metricOption(endpoint: DeviceUiEndpoint): MetricChoice | null {
  const { key, unit = '', role, valueType } = endpoint;
  if (!key || nonMeasurements.has(key) || (unit && !unit.trim()) || role !== 'property'
    || (valueType !== 'integer' && valueType !== 'number')) return null;
  return { key, unit, label: metricLabels.get(key) ?? key, id: JSON.stringify([key, unit]) };
}

function stateHint(snapshot: DeviceUiSnapshot): string | null {
  if (!snapshot.manifestAccepted || !snapshot.stateFresh || !snapshot.manifestFingerprint
    || snapshot.manifestRevision === null || snapshot.stateRevision === null) return null;
  return JSON.stringify([snapshot.manifestFingerprint, snapshot.manifestRevision, snapshot.stateRevision]);
}

function deviceSnapshot(device: LocatedDevice): DeviceUiSnapshot | undefined {
  return device.brokerState === 'missing' ? device.watchSnapshot : device.brokerSnapshot;
}

@Component({
  selector: 'app-gis',
  standalone: true,
  imports: [
    IonBackButton, IonButtons, IonContent, IonHeader, IonSpinner, IonTitle, IonToolbar,
    BDeviceImgComponent, LocationMapComponent,
  ],
  templateUrl: './gis.page.html',
  styleUrl: './gis.page.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { '(window:storage)': 'sessionChanged()' },
})
export class GisPage implements OnDestroy {
  @ViewChild('gisMap') private map?: LocationMapComponent;
  positionSource: PositionSource = 'installation';
  phase: PagePhase = 'idle';
  message = '';
  heatmapEnabled = false;
  heatmapDataset: HeatmapDataset | null = null;
  heatmapMetric: MetricChoice | null = null;
  metrics: readonly MetricChoice[] = [];
  markers: readonly { id: string; name: string; point: Wgs84MapPoint }[] = [];
  selectedMarkerId: string | null = null;
  phonePoint: Wgs84MapPoint | null = null;
  phoneError = '';
  navigationError = '';
  snapshotNotice = '';

  private readonly subscriptions = new Subscription();
  private readonly stateSubscriptions = new Map<string, Subscription>();
  private readonly positions = new Map<string, LocatedDevice>();
  private readonly knownLocalIds = new Set<string>();
  private readonly ownerDeviceIds = new Set<string>();
  private request?: GisRequest;
  private phoneRequest?: GisPhoneRequest;
  private activityPaused = false;
  private mapNavigation?: { sheet?: HTMLIonActionSheetElement };
  private expiryTimer?: ReturnType<typeof setTimeout>;
  private visible = false;
  private preferredMetric = '';

  constructor(
    private readonly http: HttpClient,
    private readonly data: DataService,
    private readonly visibility: AppVisibilityService,
    private readonly locations: DeviceV2LocationService,
    private readonly telemetry: DeviceV2LocationTelemetryService,
    private readonly deviceUi: DeviceUiPort,
    private readonly changeDetector: ChangeDetectorRef,
    private readonly phoneLocation: PhoneLocationService,
    private readonly nav: NavController,
    private readonly actionSheet: ActionSheetController,
  ) {
    this.subscriptions.add(data.authDataChanged.subscribe(() => this.sessionChanged()));
    this.subscriptions.add(data.deviceDataLoader.subscribe(loaded => {
      if (loaded) this.removeUnavailableOwners();
    }));
    this.subscriptions.add(visibility.transitions.subscribe(({ reason }) => {
      this.activityPaused = reason === 'pause';
      if (reason === 'stop') this.clearPhone();
    }));
    this.subscriptions.add(visibility.active.subscribe(active => {
      if (!this.visible) return;
      if (active) {
        this.sessionChanged();
        void this.reloadMap();
        this.publishPhoneResult();
      } else if (this.activityPaused) {
        // Android's permission sheet pauses the activity without ending the one-shot request.
        this.phonePoint = null;
        this.phoneError = '';
        this.clearMap();
      } else this.clear();
    }));
  }

  get mapActive(): boolean {
    return !!this.request && this.isCurrent(this.request);
  }

  get selectedDevice(): LocatedDevice | undefined {
    const device = this.mapActive && this.selectedMarkerId ? this.positions.get(this.selectedMarkerId) : undefined;
    return device && !this.positionExpired(device) ? device : undefined;
  }

  private positionExpired(device: LocatedDevice): boolean {
    return !!device.reported && !locationTelemetryFreshness(device.reported, performance.now() - (device.reportedAt ?? NaN)).fresh;
  }

  get selectedMetricValue(): number | null {
    const device = this.selectedDevice;
    const metric = this.heatmapMetric;
    if (!device || !metric) return null;
    const snapshot = deviceSnapshot(device);
    if (!snapshot?.manifestAccepted || !snapshot.stateFresh) return null;
    const endpoints = snapshot.endpoints.filter(endpoint => metricOption(endpoint)?.id === metric.id);
    const value = endpoints.length === 1 ? endpoints[0].value : undefined;
    return typeof value === 'number' && Number.isFinite(value) ? value : null;
  }

  get phoneLocating(): boolean {
    return !!this.phoneRequest;
  }

  ionViewWillEnter(): void {
    this.visible = true;
    if (this.visibility.active.value) void this.refresh();
  }

  ionViewWillLeave(): void {
    this.visible = false;
    this.clear();
  }

  ngOnDestroy(): void {
    this.ionViewWillLeave();
    this.subscriptions.unsubscribe();
  }

  sessionChanged(): void {
    const mapChanged = this.request && !this.isScopeCurrent(this.request);
    const phoneChanged = this.phoneRequest && !this.isScopeCurrent(this.phoneRequest);
    if (!mapChanged && !phoneChanged) return;
    this.clear();
    this.preferredMetric = '';
    this.phase = 'unavailable';
    this.message = '登录或服务区域已变更，请重新加载设备位置。';
    this.changeDetector.markForCheck();
  }

  selectSource(source: PositionSource): void {
    if (source === this.positionSource) return;
    this.positionSource = source;
    void this.refresh();
  }

  selectMetric(event: Event): void {
    const request = this.request;
    if (!request || this.phase !== 'ready') return;
    if (!this.isCurrent(request)) { this.sessionChanged(); return; }
    const id = (event.target as HTMLSelectElement).value;
    if (!this.metrics.some(metric => metric.id === id)) return;
    this.preferredMetric = id;
    // Losing the previous metric cleared its dataset. Rebuild from current
    // owners and recheck GNSS age before plotting the replacement.
    this.publish(request);
  }

  selectMarker(id: string | null): void {
    if (id !== this.selectedMarkerId) this.dismissMapNavigation();
    // A delayed expiry timer must not make an old GNSS fix selectable.
    const device = id && this.positions.get(id);
    if (device && this.request && this.positionExpired(device)) this.publish(this.request);
    this.selectedMarkerId = id && this.mapActive && this.positions.has(id) ? id : null;
  }

  openSelectedDevice(): void {
    const device = this.selectedDevice;
    if (device) void this.nav.navigateForward(['/device', device.id]);
  }

  openSelectedLocationSettings(): void {
    const device = this.selectedDevice;
    if (device) void this.nav.navigateForward(['/device-manager', device.id, 'location']);
  }

  async openSelectedNavigation(): Promise<void> {
    const device = this.selectedDevice;
    if (!device || this.mapNavigation) return;
    const urls = gisNavigationUrls(device.point);
    if (!urls) return;

    const navigation: { sheet?: HTMLIonActionSheetElement } = {};
    this.mapNavigation = navigation;
    this.navigationError = '';
    const current = () => this.mapNavigation === navigation && this.selectedDevice === device;
    const launch = (url: string, target: '_self' | '_blank', features?: string) => {
      if (!current()) return;
      try { window.open(url, target, features); }
      catch { this.showNavigationError(); }
    };

    try {
      const sheet = await this.actionSheet.create({
        header: '将设备坐标发送到所选地图',
        buttons: [
          ...(Capacitor.getPlatform() === 'android'
            ? [{ text: '系统地图', handler: () => launch(urls.system, '_self') }] : []),
          { text: 'Google 地图网页版', handler: () => launch(urls.web, '_blank', 'noopener,noreferrer') },
          { text: '取消', role: 'cancel' },
        ],
      });
      if (!current()) { sheet.remove(); return; }
      navigation.sheet = sheet;
      const closed = sheet.onDidDismiss();
      await sheet.present();
      if (!current()) { await sheet.dismiss(); return; }
      await closed;
    } catch {
      if (current()) this.showNavigationError();
    } finally {
      if (this.mapNavigation === navigation) this.mapNavigation = undefined;
    }
  }

  private showNavigationError(): void {
    this.navigationError = '暂时无法打开地图，请重试。';
    this.changeDetector.markForCheck();
  }

  private dismissMapNavigation(): void {
    const sheet = this.mapNavigation?.sheet;
    this.mapNavigation = undefined;
    this.navigationError = '';
    if (sheet) void sheet.dismiss().catch(() => {});
  }

  async locatePhone(): Promise<void> {
    const mapRequest = this.request;
    if (!mapRequest || !this.isCurrent(mapRequest) || this.phoneRequest) return;
    const request: GisPhoneRequest = {
      controller: new AbortController(), context: mapRequest.context, region: mapRequest.region,
    };
    this.phoneRequest = request;
    this.phonePoint = null;
    this.phoneError = '';
    this.changeDetector.markForCheck();
    let result: GisPhoneResult;
    try {
      const fix = await this.phoneLocation.current(request.controller.signal);
      if (!validMapPoint(fix) || fix.coordinateSystem !== 'WGS84') throw new PhoneLocationError('unavailable');
      result = { point: { longitude: fix.longitude, latitude: fix.latitude } };
    } catch (error) {
      const failure = error instanceof PhoneLocationError ? error : new PhoneLocationError('unavailable');
      result = { error: failure.kind === 'pending' ? '系统定位尚未返回。' : failure.message };
    }
    if (this.phoneRequest !== request || request.controller.signal.aborted) return;
    if (!this.isScopeCurrent(request)) { this.sessionChanged(); return; }
    request.result = result;
    this.publishPhoneResult();
  }

  private publishPhoneResult(): void {
    const request = this.phoneRequest;
    if (!request?.result || !this.visible || !this.visibility.active.value || !this.isScopeCurrent(request)) return;
    this.phoneRequest = undefined;
    if ('point' in request.result) this.phonePoint = request.result.point;
    else this.phoneError = request.result.error;
    this.changeDetector.markForCheck();
  }

  focusMap(): void {
    if (this.mapActive) this.map?.focus();
  }

  refresh(): Promise<void> {
    this.clearPhone();
    return this.reloadMap();
  }

  private async reloadMap(): Promise<void> {
    const selected = this.selectedDevice?.id;
    this.clearMap();
    if (!this.visible || !this.visibility.active.value) return;

    try {
      if (!this.data.auth?.uuid || !this.data.auth.accessToken) throw new Error();
      this.request = {
        context: captureDeviceV2AccountContext(this.data, API.BASE_URL),
        region: getServiceRegion(),
        controller: new AbortController(),
        brokerHints: new Set(),
        brokerRefreshing: false,
      };
    } catch {
      this.phase = 'unavailable';
      this.message = '请登录后查看设备位置。';
      this.changeDetector.markForCheck();
      return;
    }

    const request = this.request;
    this.phase = 'loading';
    this.changeDetector.markForCheck();
    try {
      const owners = await this.readOwners(request.controller.signal);
      if (!this.isCurrent(request)) { this.sessionChanged(); return; }
      for (const { logicalDeviceId } of owners) {
        const local = this.data.device.dict[logicalDeviceId];
        if (local) {
          this.knownLocalIds.add(logicalDeviceId);
          if (!this.localOwnerAvailable(logicalDeviceId)) continue;
        }
        this.ownerDeviceIds.add(logicalDeviceId);
      }

      const missing = await this.loadPositions(owners, request);
      if (!this.isCurrent(request)) { this.sessionChanged(); return; }
      if (missing && !this.positions.size) {
        this.phase = 'error';
        this.message = '无法读取设备位置，请重试。';
      } else {
        await this.readBrokerSnapshots(request, [...this.positions.values()]);
        if (!this.isCurrent(request)) { this.sessionChanged(); return; }
        for (const device of this.positions.values()) this.watchDevice(device, request);
        this.phase = 'ready';
        this.message = missing ? '部分设备位置未能加载。' : '';
        this.publish(request);
        if (selected) this.selectMarker(selected);
      }
    } catch (error) {
      if (!this.isCurrent(request)) { this.sessionChanged(); return; }
      this.setLoadError(error);
    } finally {
      this.changeDetector.markForCheck();
    }
  }

  private async readOwners(signal: AbortSignal): Promise<DeviceKeyLogicalDevice[]> {
    const response = await firstValueFrom(this.http.get<DeviceKeyListResponse>(API.DEVICE_V2.LIST, {
      context: new HttpContext().set(GATEWAY_NO_AUTH_REPLAY, true),
    }).pipe(timeout(15000), takeUntil(fromEvent(signal, 'abort'))));
    if (response.status !== 200 || !Array.isArray(response.data?.devices)) throw new Error('GIS_OWNER_LIST_INVALID');
    const owners = new Map<string, DeviceKeyLogicalDevice>();
    for (const device of response.data.devices) {
      if (device?.state === 'active' && /^[A-Za-z0-9_-]{1,128}$/.test(device.logicalDeviceId)) {
        owners.set(device.logicalDeviceId, device);
      }
    }
    return [...owners.values()];
  }

  private async loadPositions(owners: readonly DeviceKeyLogicalDevice[], request: GisRequest): Promise<number> {
    let missing = 0;
    const signal = request.controller.signal;
    const source = this.positionSource;
    for (let start = 0; start < owners.length && this.isCurrent(request); start += locationReadBatch) {
      const batch = owners.slice(start, start + locationReadBatch)
        .filter(device => this.ownerDeviceIds.has(device.logicalDeviceId));
      const results = await Promise.allSettled(batch.map(async device => {
        const id = device.logicalDeviceId;
        const name = device.name || '设备';
        if (source === 'installation') {
          const location = await this.locations.read(id, signal);
          return { id, name, point: location.location, location };
        }
        // Age the sample from request start, as in DeviceLocationWatch. A slow
        // reply or another request in the batch cannot extend its lifetime.
        const reportedAt = performance.now();
        const reported = await this.telemetry.read(id, signal);
        return { id, name, point: locationTelemetryMapPoint(reported), reported, reportedAt };
      }));
      if (!this.isCurrent(request)) return missing;
      for (const [index, result] of results.entries()) {
        const id = batch[index].logicalDeviceId;
        if (!this.ownerDeviceIds.has(id)) continue;
        if (result.status === 'rejected') {
          if (statusOf(result.reason) === 401) throw result.reason;
          if (accessLost(result.reason)) this.ownerDeviceIds.delete(id);
          missing++;
          continue;
        }
        const candidate = result.value;
        if (candidate.reported && !locationTelemetryFreshness(candidate.reported, performance.now() - candidate.reportedAt).fresh) continue;
        if (validMapPoint(candidate.point)) {
          this.positions.set(id, { ...candidate, point: candidate.point });
        }
      }
    }
    return missing;
  }

  private async readBrokerSnapshots(request: GisRequest, devices: readonly LocatedDevice[]): Promise<void> {
    for (let start = 0; start < devices.length && this.isCurrent(request); start += locationReadBatch) {
      await Promise.all(devices.slice(start, start + locationReadBatch).map(device => this.readBrokerSnapshot(request, device)));
    }
  }

  private async readBrokerSnapshot(request: GisRequest, device: LocatedDevice): Promise<void> {
    if (!this.isCurrent(request) || this.positions.get(device.id) !== device || device.brokerRead) return;
    const signal = request.controller.signal;
    const controller = device.brokerRead = new AbortController();
    const cancel = () => controller.abort();
    signal.addEventListener('abort', cancel, { once: true });
    const current = () => this.isCurrent(request) && !controller.signal.aborted && this.positions.get(device.id) === device;
    try {
      const snapshot = await this.deviceUi.readBrokerSnapshot(device.id, controller.signal);
      if (!current()) return;
      device.brokerSnapshot = snapshot;
      device.brokerState = 'ready';
      device.brokerVerified = true;
    } catch (error) {
      // Denial may synchronously revoke this watch and abort the child
      // controller. A 401 still invalidates every position on this account.
      if (statusOf(error) === 401 && this.isCurrent(request)) throw error;
      if (!current()) return;
      device.brokerSnapshot = undefined;
      device.brokerState = 'failed';
      // The gateway also returns 404 for a deleted or inaccessible device.
      // Only a known, not-yet-stored resource permits a received sample.
      if (error instanceof GatewayHttpError && error.httpStatus === 404
        && (error.code === 'DEVICE_V2_MANIFEST_NOT_READY' || error.code === 'DEVICE_V2_STATE_NOT_READY')) {
        if (!device.brokerVerified) device.brokerState = 'missing';
      } else if (accessLost(error)) {
        this.revokeDevice(device.id, request);
      }
    } finally {
      signal.removeEventListener('abort', cancel);
      device.brokerRead = undefined;
    }
  }

  private scheduleBrokerRefresh(request: GisRequest): void {
    if (request.brokerRefreshing || request.brokerRefreshTimer !== undefined || !request.brokerHints.size) return;
    request.brokerRefreshTimer = setTimeout(() => {
      request.brokerRefreshTimer = undefined;
      void this.refreshHintedBrokerSnapshots(request);
    }, brokerRefreshDelayMs);
  }

  private async refreshHintedBrokerSnapshots(request: GisRequest): Promise<void> {
    if (!this.isCurrent(request)) { this.sessionChanged(); return; }
    const devices = [...request.brokerHints];
    request.brokerHints.clear();
    request.brokerRefreshing = true;
    try {
      await this.readBrokerSnapshots(request, devices);
      if (this.isCurrent(request)) this.publish(request);
      else this.sessionChanged();
    } catch (error) {
      if (this.isCurrent(request)) {
        this.setLoadError(error);
        this.changeDetector.markForCheck();
      } else this.sessionChanged();
    } finally {
      request.brokerRefreshing = false;
      if (this.isCurrent(request)) this.scheduleBrokerRefresh(request);
    }
  }

  private setLoadError(error: unknown): void {
    const expired = statusOf(error) === 401;
    if (expired) this.clearPhone();
    this.clearMap();
    this.phase = expired ? 'unavailable' : 'error';
    this.message = expired ? '请重新登录后查看设备位置。' : '无法加载设备位置，请重试。';
  }

  private revokeDevice(id: string, request: GisRequest): void {
    this.ownerDeviceIds.delete(id);
    this.removePosition(id);
    if (this.phase === 'ready') this.publish(request);
  }

  private watchDevice(device: LocatedDevice, request: GisRequest): void {
    // The first accepted watch frame can already be newer than the saved reading.
    if (device.brokerSnapshot) device.watchHint = stateHint(device.brokerSnapshot) ?? undefined;
    const subscription = this.deviceUi.watchState(device.id).subscribe({
      next: snapshot => {
        if (!this.isCurrent(request) || this.positions.get(device.id) !== device) return;
        if (snapshot.accessInvalidated) return this.revokeDevice(device.id, request);
        const hint = stateHint(snapshot);
        if (hint && device.watchHint !== undefined && hint !== device.watchHint) {
          request.brokerHints.add(device);
          this.scheduleBrokerRefresh(request);
        }
        if (hint || !device.brokerSnapshot) device.watchHint = hint;
        device.watchSnapshot = snapshot;
        if (this.phase === 'ready' && device.brokerState === 'missing') this.publish(request);
      },
      error: () => {
        if (!this.isCurrent(request) || this.positions.get(device.id) !== device) return;
        device.watchSnapshot = undefined;
        if (this.phase === 'ready' && device.brokerState === 'missing') this.publish(request);
      },
    });
    // watchState can invalidate immediately, before subscribe returns.
    if (this.isCurrent(request) && this.positions.get(device.id) === device) {
      this.stateSubscriptions.set(device.id, subscription);
    } else subscription.unsubscribe();
  }

  private removeUnavailableOwners(): void {
    const request = this.request;
    if (!request || !this.isCurrent(request)) return;
    let changed = false;
    for (const id of this.ownerDeviceIds) {
      if (this.data.device.dict[id]) this.knownLocalIds.add(id);
      if (!this.knownLocalIds.has(id) || this.localOwnerAvailable(id)) continue;
      this.ownerDeviceIds.delete(id);
      this.removePosition(id);
      changed = true;
    }
    if (changed && this.phase === 'ready') this.publish(request);
  }

  private localOwnerAvailable(id: string): boolean {
    const device = this.data.device.dict[id];
    return !!device && device.config?.mode === 'bbp2' && device.config.isShared === false
      && !device.config.disabled && !device.config.isPreview && (device.state === undefined || device.state === 'active');
  }

  private publish(request: GisRequest): void {
    if (!this.isCurrent(request)) return;
    this.updateReportedExpiry(request);
    const markers: { id: string; name: string; point: Wgs84MapPoint }[] = [];
    const samples: OwnedHeatmapSample[] = [];
    const metrics = new Map<string, MetricChoice>();
    let missingStates = false;
    let usingReceivedState = false;
    for (const device of this.positions.values()) {
      const { id, name, point, location, reported, brokerState } = device;
      markers.push({ id, name, point });
      if (brokerState === 'failed') missingStates = true;
      const snapshot = deviceSnapshot(device);
      if (!snapshot?.manifestAccepted || !snapshot.stateFresh) continue;
      if (brokerState === 'missing') usingReceivedState = true;
      samples.push({ context: request.context, location, reported, snapshot });

      const distinct = new Map<string, MetricChoice>();
      const duplicates = new Set<string>();
      for (const endpoint of snapshot.endpoints) {
        const option = metricOption(endpoint);
        if (!option) continue;
        if (distinct.has(option.id)) duplicates.add(option.id);
        distinct.set(option.id, option);
      }
      for (const endpoint of snapshot.endpoints) {
        const option = metricOption(endpoint);
        if (option && !duplicates.has(option.id) && typeof endpoint.value === 'number' && Number.isFinite(endpoint.value)) {
          metrics.set(option.id, option);
        }
      }
    }

    this.markers = markers;
    this.snapshotNotice = [
      missingStates ? '部分设备的最近上报数据未能加载。' : '',
      usingReceivedState ? '暂无保存样本的设备使用最近已接收的数据。' : '',
    ].filter(Boolean).join('');
    this.metrics = [...metrics.values()].sort((a, b) =>
      priority(a.key) - priority(b.key) || a.key.localeCompare(b.key) || a.unit.localeCompare(b.unit));
    this.heatmapMetric = this.preferredMetric
      ? this.metrics.find(metric => metric.id === this.preferredMetric) ?? null
      : this.metrics[0] ?? null;
    this.heatmapDataset = this.heatmapMetric ? {
      context: request.context,
      ownerDeviceIds: new Set(this.ownerDeviceIds),
      samples,
      positionSource: this.positionSource,
    } : null;
    this.changeDetector.markForCheck();
  }

  private removePosition(id: string): void {
    const device = this.positions.get(id);
    if (device) {
      device.brokerRead?.abort();
      const request = this.request;
      request?.brokerHints.delete(device);
      if (request && !request.brokerHints.size && request.brokerRefreshTimer !== undefined) {
        clearTimeout(request.brokerRefreshTimer);
        request.brokerRefreshTimer = undefined;
      }
    }
    this.positions.delete(id);
    if (this.selectedMarkerId === id) this.selectMarker(null);
    this.stateSubscriptions.get(id)?.unsubscribe();
    this.stateSubscriptions.delete(id);
  }

  private updateReportedExpiry(request: GisRequest): void {
    this.clearExpiryTimer();
    const now = performance.now();
    let nextDelay = Infinity;
    for (const { id, reported, reportedAt } of this.positions.values()) {
      if (!reported) continue;
      const { ageMillis, fresh } = locationTelemetryFreshness(reported, now - (reportedAt ?? NaN));
      if (!fresh || ageMillis === null) {
        this.removePosition(id);
      } else {
        // The exact 90-second boundary is still fresh. Retire on the next tick.
        nextDelay = Math.min(nextDelay, Math.floor(DEVICE_LOCATION_FRESH_MS - ageMillis) + 1);
      }
    }
    if (Number.isFinite(nextDelay)) {
      this.expiryTimer = setTimeout(() => {
        if (this.isCurrent(request)) this.publish(request);
        else this.sessionChanged();
      }, nextDelay);
    }
  }

  private clearExpiryTimer(): void {
    if (this.expiryTimer === undefined) return;
    clearTimeout(this.expiryTimer);
    this.expiryTimer = undefined;
  }

  private isCurrent(request: GisRequest): boolean {
    return request === this.request && !request.controller.signal.aborted && this.visible && this.visibility.active.value
      && this.isScopeCurrent(request);
  }

  private isScopeCurrent(scope: GisScope): boolean {
    if (!this.data.auth?.uuid || !this.data.auth.accessToken || API.BASE_URL !== scope.context.authority) return false;
    try {
      assertDeviceV2AccountContext(this.data, scope.context);
      return getServiceRegion() === scope.region;
    } catch { return false; }
  }

  private clear(): void {
    this.clearPhone();
    this.clearMap();
  }

  private clearPhone(): void {
    const request = this.phoneRequest;
    this.phoneRequest = undefined;
    request?.controller.abort();
    this.phonePoint = null;
    this.phoneError = '';
    this.changeDetector.markForCheck();
  }

  private clearMap(): void {
    const request = this.request;
    this.request = undefined;
    request?.controller.abort();
    if (request?.brokerRefreshTimer !== undefined) clearTimeout(request.brokerRefreshTimer);
    request?.brokerHints.clear();
    this.selectedMarkerId = null;
    this.dismissMapNavigation();
    this.clearExpiryTimer();
    for (const subscription of this.stateSubscriptions.values()) subscription.unsubscribe();
    this.stateSubscriptions.clear();
    this.positions.clear();
    this.knownLocalIds.clear();
    this.ownerDeviceIds.clear();
    this.markers = [];
    this.heatmapDataset = null;
    this.heatmapMetric = null;
    this.metrics = [];
    this.snapshotNotice = '';
    this.phase = 'idle';
    this.message = '';
    this.changeDetector.markForCheck();
  }
}
