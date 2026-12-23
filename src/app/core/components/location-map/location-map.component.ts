import { AfterViewInit, ChangeDetectorRef, Component, ElementRef, EventEmitter, Inject, Input,
  NgZone, OnChanges, OnDestroy, Output, SimpleChanges, ViewChild } from '@angular/core';
import * as L from 'leaflet';
import { Subscription } from 'rxjs';
import { API } from '../../../configs/api.config';
import { captureDeviceV2AccountContext } from '../../device-v2/account-scope';
import { createDeviceHeatmapOverlay, HeatmapDataset, HeatmapMetric, LegacyHeatmapFactory } from '../../maps/device-heatmap';
import { createLegacyHeatmapLayer, LEGACY_HEATMAP_FACTORY } from '../../maps/legacy-heatmap.factory';
import { createDeviceMarkerCluster } from '../../maps/marker-cluster.factory';
import { createManagedMapLayers } from '../../maps/managed-grid-layer';
import { ManagedMapEnabledConfig, ManagedMapError, ManagedMapSession, managedMapError } from '../../maps/managed-map';
import { validMapPoint, Wgs84MapPoint } from '../../maps/map-tiles';
import { AppVisibilityService } from '../../services/app-visibility.service';
import { DataService } from '../../services/data.service';
import { MapTileClientService } from '../../services/map-tile-client.service';

export type { Wgs84MapPoint } from '../../maps/map-tiles';
export interface LocationMapMarker { id: string; name: string; point: Wgs84MapPoint; }
type MapState = 'loading' | 'ready' | 'error' | 'inactive' | 'auth' | 'limit' | 'unavailable' | 'forbidden';

@Component({
  selector: 'app-location-map', standalone: true,
  templateUrl: './location-map.component.html', styleUrls: ['./location-map.component.scss'],
})
export class LocationMapComponent implements AfterViewInit, OnChanges, OnDestroy {
  @Input() point: Wgs84MapPoint | null = null;
  @Input() installationPreview: 'saved' | 'draft' | 'empty' | null = null;
  @Input() reportedPreview: 'recent' | 'previous' | null = null;
  @Input() name = '';
  @Input() editable = false;
  @Input() active = true;
  @Input() followPoint = true;
  @Input() markers: readonly LocationMapMarker[] = [];
  @Input() heatmapDataset: HeatmapDataset | null = null;
  @Input() heatmapMetric: HeatmapMetric | null = null;
  @Input() heatmapEnabled = false;
  @Input() selectedMarkerId: string | null = null;
  @Input() phonePoint: Wgs84MapPoint | null = null;
  @Output() readonly pointChange = new EventEmitter<Wgs84MapPoint>();
  @Output() readonly markerSelect = new EventEmitter<string | null>();
  @ViewChild('mapContainer', { static: true }) private container!: ElementRef<HTMLElement>;

  mapState: MapState = 'loading';
  providerName = '';
  heatmapFailed = false;
  get hasPoint(): boolean { return validMapPoint(this.point); }
  private get selectedOverviewPoint(): Wgs84MapPoint | null {
    if (this.editable || this.installationPreview || this.reportedPreview || !this.selectedMarkerId) return null;
    // Read the current owner projection only. Never reuse a retired pin or a phone fix.
    const point = this.markers.find(marker => marker.id === this.selectedMarkerId)?.point;
    return validMapPoint(point) ? point : null;
  }
  get previewingCoordinates(): boolean {
    return this.available && (this.mapState === 'unavailable' || this.mapState === 'error' || this.mapState === 'limit')
      && (!!this.installationPreview || (!!this.reportedPreview && !this.editable && this.hasPoint) || !!this.selectedOverviewPoint);
  }
  get previewPoint(): Wgs84MapPoint | null {
    if (!this.previewingCoordinates || this.installationPreview === 'empty') return null;
    return this.selectedOverviewPoint ?? (this.hasPoint ? this.point : null);
  }
  get hasPhonePoint(): boolean { return validMapPoint(this.phonePoint); }
  get mapMessage(): string {
    switch (this.mapState) {
      case 'auth': return '请重新登录后查看地图';
      case 'limit': return '地图访问已达限额';
      case 'unavailable': return '地图服务暂不可用';
      case 'forbidden': return '当前账号暂不可用地图';
      default: return this.failure?.kind === 'busy' ? '地图加载繁忙，请稍后重试' : '地图暂时无法加载';
    }
  }
  get retryHint(): string {
    if (this.mapState !== 'limit') return '';
    const seconds = this.failure?.retryAfterSeconds;
    if (!seconds || seconds < 60) return '请稍后手动重试';
    return `请约 ${Math.ceil(seconds / (seconds < 3600 ? 60 : 3600))} ${seconds < 3600 ? '分钟' : '小时'}后手动重试`;
  }

  private map: L.Map | null = null;
  private marker: L.Marker | null = null;
  private overviewMarkers: L.Marker[] = [];
  private readonly overviewById = new Map<string, L.Marker>();
  private clusterGroup: ReturnType<typeof createDeviceMarkerCluster> | null = null;
  private markerContent = '';
  private phoneMarker: L.Marker | null = null;
  private markerBounds = '';
  private heatmap: ReturnType<typeof createDeviceHeatmapOverlay> | null = null;
  private layers: L.GridLayer[] = [];
  private configuration: ManagedMapEnabledConfig | null = null;
  private layerOwner: ReturnType<typeof createManagedMapLayers> | null = null;
  private session: ManagedMapSession | null = null;
  private loadController: AbortController | null = null;
  private generation = 0;
  private failure: ManagedMapError | null = null;
  private readonly subscriptions = new Subscription();
  private resizeObserver: ResizeObserver | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private viewReady = false;
  private destroyed = false;
  private readonly resize = () => this.initializeOrResize();

  constructor(private readonly client: MapTileClientService,
    private readonly visibility: AppVisibilityService, private readonly data: DataService,
    private readonly zone: NgZone, private readonly changeDetector: ChangeDetectorRef,
    @Inject(LEGACY_HEATMAP_FACTORY) private readonly heatmapFactory: LegacyHeatmapFactory = createLegacyHeatmapLayer) {
    this.subscriptions.add(visibility.active.subscribe(() => this.synchronizeActivity()));
    this.subscriptions.add(data.authDataChanged.subscribe(() => {
      if (this.session && !this.session.current()) this.showFailure(new ManagedMapError('unavailable'));
    }));
  }

  ngAfterViewInit(): void { this.viewReady = true; this.synchronizeActivity(); }
  ngOnChanges(changes: SimpleChanges): void {
    if (this.destroyed) return;
    if (!this.viewReady) { this.mapState = this.available ? 'loading' : 'inactive'; return; }
    if (changes['active']) this.synchronizeActivity();
    if (changes['point'] || changes['name'] || changes['editable'] || changes['followPoint']) {
      this.updateMarker(!!changes['followPoint']);
    }
    if (changes['markers'] || changes['heatmapDataset'] || changes['heatmapMetric'] || changes['heatmapEnabled']) {
      this.updateOverview();
    }
    if (changes['selectedMarkerId']) {
      this.updateSelection();
      // A device chosen from the picker can be outside the current viewport.
      // Ordinary sensor and heatmap updates should leave manual panning alone.
      const marker = this.selectedMarkerId && this.overviewById.get(this.selectedMarkerId);
      if (marker && this.available && this.session?.current()) {
        this.map?.panInside(marker.getLatLng(), { padding: [36, 40], animate: false });
      }
    }
    if (changes['phonePoint']) this.updatePhonePoint(true);
  }
  ngOnDestroy(): void { this.destroyed = true; this.subscriptions.unsubscribe(); this.releaseMap(); }

  /** Manual map navigation remains available after a declined phone fix. */
  focus(): void { if (this.available) this.container.nativeElement.focus({ preventScroll: true }); }

  /** The sole retry entry is a deliberate user action, never an error timer. */
  refresh(): void {
    if (!this.viewReady || this.destroyed) return;
    this.releaseMap();
    if (!this.available) { this.setState('inactive'); return; }
    this.failure = null; this.providerName = '';
    this.setState('loading');
    const generation = this.generation, controller = this.loadController = new AbortController();
    try {
      const session = this.session = this.client.createSession();
      this.timer = setTimeout(() => {
        if (this.owns(generation, session)) this.showFailure(new ManagedMapError('timeout'));
      }, 12000);
      void session.loadConfig(controller.signal).then(configuration => {
        if (!this.owns(generation, session)) return;
        if (!session.current()) { this.showFailure(new ManagedMapError('unavailable')); return; }
        if (!configuration.enabled) { this.showFailure(new ManagedMapError('unavailable')); return; }
        this.configuration = configuration; this.providerName = '天地图';
        this.zone.runOutsideAngular(() => {
          if (typeof ResizeObserver !== 'undefined') {
            this.resizeObserver = new ResizeObserver(this.resize);
            this.resizeObserver.observe(this.container.nativeElement);
          }
          window.addEventListener('resize', this.resize);
          this.initializeOrResize();
        });
      }).catch(error => {
        if (this.owns(generation, session)) this.showFailure(managedMapError(error));
      });
    } catch (error) { this.showFailure(managedMapError(error)); }
  }

  private get available(): boolean { return this.active && this.visibility.active.value && !this.destroyed; }
  private owns(generation: number, session: ManagedMapSession): boolean {
    return this.available && generation === this.generation && session === this.session;
  }
  private sessionCurrent(generation: number, session: ManagedMapSession): boolean {
    if (!this.owns(generation, session)) return false;
    if (session.current()) return true;
    // A changed service region/authority may be noticed first by Leaflet,
    // without an auth event. Retire it after createTile returns, not mid-add.
    queueMicrotask(() => {
      if (this.owns(generation, session)) this.showFailure(new ManagedMapError('unavailable'));
    });
    return false;
  }
  private synchronizeActivity(): void {
    if (!this.viewReady || this.destroyed) return;
    if (!this.available) { this.releaseMap(); this.setState('inactive'); }
    // Returning from pause is a fresh visible session, not a retry of failure.
    // An earlier failure stays terminal until the user explicitly retries.
    else if (this.failure) this.setFailureState();
    else if (!this.session) this.refresh();
  }
  private setFailureState(): void {
    const kind = this.failure?.kind;
    this.setState(kind === 'auth' || kind === 'limit' || kind === 'unavailable' || kind === 'forbidden' ? kind : 'error');
  }
  private showFailure(error: ManagedMapError): void {
    if (this.destroyed) return;
    this.failure = error;
    this.releaseMap();
    if (this.available) this.setFailureState(); else this.setState('inactive');
  }

  private initializeOrResize(): void {
    if (!this.available || !this.configuration || !this.session) return;
    if (!this.session.current()) { this.showFailure(new ManagedMapError('unavailable')); return; }
    const element = this.container.nativeElement, rect = element.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    if (this.map) { this.map.invalidateSize({ animate: false, pan: false }); return; }
    try {
      this.map = L.map(element, { zoomControl: false, attributionControl: true });
      L.control.zoom({ position: 'topright' }).addTo(this.map);
      if (this.hasPoint) this.map.setView([this.point!.latitude, this.point!.longitude], 15);
      else this.map.fitWorld({ animate: false }); // Overview, never a fabricated device position.
      this.map.on('click', this.selectPoint);
      const generation = this.generation, session = this.session;
      this.layerOwner = createManagedMapLayers({
        getTile: (layer, coords, signal) => session.getTile(layer, coords, signal),
        current: () => this.sessionCurrent(generation, session),
        onError: error => { if (this.owns(generation, session)) this.showFailure(error); },
      });
      this.layers = this.layerOwner.layers;
      for (const [index, layer] of this.layers.entries()) {
        if (index === 0) {
          const ready = () => { if (this.sessionCurrent(generation, session) && this.map?.hasLayer(layer)) this.setState('ready'); };
          layer.once('tileload', ready);
        }
        layer.addTo(this.map);
      }
      this.updateMarker();
      this.updateOverview();
      this.updatePhonePoint(true);
    } catch { this.showFailure(new ManagedMapError('unavailable')); }
  }

  private readonly selectPoint = (event: L.LeafletMouseEvent): void => {
    if (this.available && this.session?.current()) this.zone.run(() => this.markerSelect.emit(null));
    const candidate = { longitude: event.latlng.lng, latitude: event.latlng.lat };
    this.emitPoint(candidate);
  };
  private emitPoint(candidate: Wgs84MapPoint): boolean {
    if (!this.available || !this.session?.current() || !this.editable || !validMapPoint(candidate)) return false;
    this.zone.run(() => this.pointChange.emit({ ...candidate }));
    return true;
  }
  private updateMarker(recenter = false): void {
    if (!this.map || !this.available || !this.session?.current()) return;
    if (!this.hasPoint) {
      this.marker?.off().remove(); this.marker = null;
      if (!this.editable && !this.hasPhonePoint && !this.markers.some(marker => validMapPoint(marker.point))) this.map.fitWorld({ animate: false });
      return;
    }
    const latlng: L.LatLngTuple = [this.point!.latitude, this.point!.longitude];
    const firstPoint = !this.marker;
    if (!this.marker) {
      const marker = L.marker(latlng, { draggable: this.editable, title: this.name || '选择的位置',
        icon: L.divIcon({ className: 'blinker-location-pin', html: '<span></span>', iconSize: [30, 38], iconAnchor: [15, 36] }) });
      marker.on('dragend', () => {
        if (this.marker !== marker) return;
        const point = marker.getLatLng();
        // Leaflet already moved the marker before dragend, even outside WGS84.
        if (!this.emitPoint({ longitude: point.lng, latitude: point.lat }) && validMapPoint(this.point)) {
          marker.setLatLng([this.point.latitude, this.point.longitude]);
        }
      });
      this.marker = marker.addTo(this.map);
    } else this.marker.setLatLng(latlng);
    if (this.editable) this.marker.dragging?.enable(); else this.marker.dragging?.disable();
    const label = document.createElement('span'); label.textContent = this.name || '选择的位置';
    this.marker.unbindTooltip().bindTooltip(label, { direction: 'top', offset: L.point(0, -30) });
    if (firstPoint) this.map.setView(latlng, 15, { animate: false });
    else if (recenter || this.followPoint) this.map.panTo(latlng, { animate: false });
  }
  private updateOverview(): void {
    if (!this.map || !this.available || !this.session?.current()) return;
    this.heatmapFailed = false;
    // fitBounds/fitWorld synchronously emit moveend. Retire the previous
    // dataset first, so it cannot redraw during refresh or source changes.
    this.heatmap?.dispose(); this.heatmap = null;
    const markers = this.markers.filter(marker => validMapPoint(marker.point));
    const boundsKey = JSON.stringify(markers.map(marker => [marker.id, marker.point.latitude, marker.point.longitude]));
    const content = JSON.stringify(markers.map(marker => [marker.id, marker.name, marker.point.latitude, marker.point.longitude]));
    if (content !== this.markerContent) {
      this.overviewMarkers.forEach(marker => marker.off());
      this.clusterGroup?.clearLayers(); this.overviewById.clear(); this.overviewMarkers = [];
      if (markers.length && !this.clusterGroup) this.clusterGroup = createDeviceMarkerCluster().addTo(this.map);
      for (const item of markers) {
        const marker = L.marker([item.point.latitude, item.point.longitude], { title: item.name, alt: item.name,
          bubblingMouseEvents: false, icon: this.deviceIcon(item.id) });
        const label = document.createElement('span'); label.textContent = item.name;
        marker.bindTooltip(label, { direction: 'top', offset: L.point(0, -30) });
        const generation = this.generation, session = this.session;
        marker.on('click', () => {
          if (!this.owns(generation, session) || !session.current() || this.overviewById.get(item.id) !== marker) return;
          this.zone.run(() => this.markerSelect.emit(item.id));
        });
        this.overviewById.set(item.id, marker); this.overviewMarkers.push(marker);
      }
      this.clusterGroup?.addLayers(this.overviewMarkers);
      this.markerContent = content;
    }
    if (!this.hasPoint && !this.hasPhonePoint && boundsKey !== this.markerBounds) {
      if (markers.length) this.map.fitBounds(L.latLngBounds(markers.map(marker =>
        [marker.point.latitude, marker.point.longitude] as L.LatLngTuple)), { animate: false, padding: [36, 36], maxZoom: 13 });
      else this.map.fitWorld({ animate: false });
    }
    this.markerBounds = boundsKey;
    if (this.heatmapEnabled && this.heatmapDataset && this.heatmapMetric) {
      if (!this.heatmap) {
        const generation = this.generation, session = this.session;
        try {
          this.heatmap = createDeviceHeatmapOverlay(this.map, this.heatmapFactory,
            captureDeviceV2AccountContext(this.data, API.BASE_URL), () => this.sessionCurrent(generation, session));
        } catch { this.heatmapFailed = true; return; }
      }
      try { this.heatmap.update(this.heatmapDataset, this.heatmapMetric); }
      catch { this.heatmap.dispose(); this.heatmap = null; this.heatmapFailed = true; }
    }
    this.updateSelection();
  }
  private deviceIcon(id: string): L.DivIcon {
    return L.divIcon({ className: `blinker-location-pin${id === this.selectedMarkerId ? ' is-selected' : ''}`,
      html: '<span></span>', iconSize: [30, 38], iconAnchor: [15, 36] });
  }
  private updateSelection(): void {
    for (const [id, marker] of this.overviewById) {
      const selected = id === this.selectedMarkerId;
      const element = marker.getElement();
      if (!!element?.classList.contains('is-selected') !== selected) marker.setIcon(this.deviceIcon(id));
      marker.getElement()?.setAttribute('aria-pressed', String(selected));
    }
  }
  private updatePhonePoint(recenter: boolean): void {
    if (!this.map || !this.available || !this.session?.current()) return;
    if (!this.hasPhonePoint) { this.phoneMarker?.remove(); this.phoneMarker = null; return; }
    const point: L.LatLngTuple = [this.phonePoint!.latitude, this.phonePoint!.longitude];
    if (!this.phoneMarker) this.phoneMarker = L.marker(point, { interactive: false, keyboard: false,
      icon: L.divIcon({ className: 'blinker-phone-pin', html: '<span></span>', iconSize: [24, 24], iconAnchor: [12, 12] }) }).addTo(this.map);
    else this.phoneMarker.setLatLng(point);
    if (recenter) this.map.setView(point, 15, { animate: false });
  }
  private setState(state: MapState): void {
    if (this.destroyed) return;
    if (state !== 'loading' && this.timer !== null) { clearTimeout(this.timer); this.timer = null; }
    this.zone.run(() => { this.mapState = state; this.changeDetector.markForCheck(); });
  }
  private releaseMap(): void {
    this.generation++;
    this.loadController?.abort(); this.loadController = null;
    const session = this.session; this.session = null; session?.close();
    const owner = this.layerOwner; this.layerOwner = null; owner?.dispose();
    if (this.timer !== null) { clearTimeout(this.timer); this.timer = null; }
    this.resizeObserver?.disconnect(); this.resizeObserver = null;
    window.removeEventListener('resize', this.resize);
    this.layers.forEach(layer => layer.off()); this.layers = [];
    this.heatmapFailed = false;
    this.heatmap?.dispose(); this.heatmap = null;
    this.overviewMarkers.forEach(marker => marker.off().remove()); this.overviewMarkers = []; this.markerBounds = '';
    this.overviewById.clear(); this.markerContent = '';
    this.clusterGroup?.clearLayers().remove(); this.clusterGroup = null;
    this.phoneMarker?.remove(); this.phoneMarker = null;
    this.marker?.off(); this.marker = null;
    this.map?.off().remove(); this.map = null;
    this.configuration = null;
  }
}
