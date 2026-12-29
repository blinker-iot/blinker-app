import { AfterViewInit, ChangeDetectionStrategy, ChangeDetectorRef, Component, DestroyRef, ElementRef, EventEmitter, Input, Output, ViewChild } from '@angular/core';
import { Subscription } from 'rxjs';
import { BDeviceImgComponent } from 'src/app/core/components/b-device-img/b-device-img.component';
import { LegacyDeviceFace } from '../../../core/components/legacy-device-card/legacy-device-card.component';
import type { LinkedArtwork } from '../deviceblock-list/legacy-card-index';
import { homeCardStyle } from '../../../core/services/home-card-style';

import {
  DeviceUiConnectivitySnapshot,
  DeviceUiPort,
  DeviceUiSnapshot,
} from 'src/app/core/device-v2/device-ui.port';

import { BlinkerDevice, DEFAULT_INVENTORY_IMAGE } from 'src/app/core/model/device.model';
import { deviceDisplayName } from 'src/app/core/device-v2/display-metadata';
import {
  automaticDeviceCardMetrics, defaultDeviceCardLayout, DeviceCardMetric, deviceCardColumns, deviceCardMetrics,
  deviceCardRangeFits, homeCardBindingField, homeCardRow,
} from './device-card-presentation';
import type { HomeCardBinding } from '../../device-card-preferences';
import type { HomeCardControlIntent, HomeCardControlStatus } from '../../device-card-control.models';
import { canWriteDeviceEndpoint, deviceUiRange, validateDeviceUiControlValue } from '../../../core/device-v2/endpoint-control';
import { quantize } from '../../../device/v2/widgets/widget-kit';

const classicArtwork = { image: 'img/legacy-import/devices/diyarduino.png' };

type DeviceCardStatus = 'offline' | 'unknown' | 'reachable' | 'ready';
interface ControlFrame {
  snapshot?: DeviceUiSnapshot;
  route: DeviceUiConnectivitySnapshot['activeTransport'];
  fresh: boolean;
}
interface RangeInteraction {
  binding: HomeCardBinding;
  fingerprint: string | null;
  revision: number | null;
  start: number;
  value: number;
  source: 'pointer' | 'keyboard' | 'assistive';
  pointerId?: number;
  element?: HTMLInputElement;
}
const RANGE_KEYS = new Set(['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown']);

@Component({
  selector: 'deviceblock',
  templateUrl: 'deviceblock.html',
  styleUrls: ['deviceblock.scss'],
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [BDeviceImgComponent, LegacyDeviceFace],
})

export class Deviceblock implements AfterViewInit {
  @Input() linkedArtwork?: LinkedArtwork;
  @Input() settingsPreview = false;

  // The device settings preview edits 3.0 bindings even when the home is in 2.0 mode.
  get classicHome(): boolean { return !this.settingsPreview && homeCardStyle() === 'classic'; }

  // This is only a presentation choice. Never fabricate a migration record,
  // control binding, owner name, or route for an ordinary device.
  get cardFace() {
    return this.linkedArtwork ?? (this.classicHome ? classicArtwork : undefined);
  }
  @ViewChild('cardElement') private cardElement?: ElementRef<HTMLElement>;
  private current?: BlinkerDevice;
  private snapshot?: DeviceUiSnapshot;
  private measuredWidth = 0;
  private tileMinimum = 48;
  private resizeObserver?: ResizeObserver;
  private wideOverride?: boolean;
  private reportedWide?: boolean;
  private readings: ReturnType<typeof automaticDeviceCardMetrics> = [];
  private reportedCapacity?: number;
  private reportedRangeFits?: boolean;
  private capacityScheduled = false;
  private destroyed = false;
  private _bindings?: readonly HomeCardBinding[];
  private _editing = false;
  private _controlsEnabled = false;
  private _controlStates: Readonly<Record<string, HomeCardControlStatus>> = {};
  private appActive = true;
  private appActivity?: Subscription;
  private rangeInteraction?: RangeInteraction;
  private lastRangeCommit?: { key: string; value: number; fingerprint: string | null; revision: number | null };
  private discardedRangeChange?: { key: string; value: number };

  private unsubscribe?: () => void;
  private connection?: Subscription;
  private deviceChanges?: Subscription;

  private connectivity: DeviceUiConnectivitySnapshot = {
    activeTransport: 'cloud',
    directConnectAllowed: true,
    bleAccess: null,
    bleAdapterEnabled: null,
    bleState: 'idle',
    cloudSessionState: 'idle',
  };

  @Input()
  set device(device: BlinkerDevice) {
    this.cancelRange();
    this.lastRangeCommit = undefined;
    this.current = device;
    this.snapshot = undefined;
    this.readings = [];
    this.scheduleCapacityReport();

    this.unsubscribe?.();
    this.connection?.unsubscribe();
    this.deviceChanges?.unsubscribe();

    this.connectivity = {
      activeTransport: this.directOnly ? 'ble' : 'cloud',
      directConnectAllowed: true,
      bleAccess: this.directOnly ? true : null,
      bleAdapterEnabled: null,
      bleState: 'idle',
      cloudSessionState: 'idle',
    };

    const id = device?.deviceName;

    if (!id) return;

    this.deviceChanges = device.subject.subscribe(event => {
      if (event.key === 'customName' || event.key === 'image') device.config[event.key] = event.value;
      if (event.key === 'hiddenEndpointKeys' || event.key === 'loaded' || event.displayMetadata) this.updateReadings();
      if (this.rangeInteraction && !this.canControl) this.cancelRange();

      this.cd.markForCheck();
    });

    const subscription = this.deviceUi.watchState(id).subscribe(snapshot => {
      const interaction = this.rangeInteraction;
      if (interaction && (snapshot.accessInvalidated || !snapshot.manifestAccepted || !snapshot.stateFresh
        || snapshot.manifestFingerprint !== interaction.fingerprint || snapshot.stateRevision !== interaction.revision
        || !homeCardBindingField(snapshot, interaction.binding))) this.cancelRange();
      if (this.snapshot?.manifestFingerprint !== snapshot.manifestFingerprint
        || this.snapshot?.stateRevision !== snapshot.stateRevision) this.lastRangeCommit = undefined;
      this.snapshot = snapshot;
      this.updateReadings();

      this.cd.markForCheck();
    });

    this.unsubscribe = () => subscription.unsubscribe();

    this.connection = this.deviceUi.watchConnectivity(id).subscribe(state => {
      const routeChanged = this.connectivity.activeTransport !== state.activeTransport;
      this.connectivity = state;
      // A new transport can report the same manifest and revision. A drag
      // started on the previous route must not become a write on this one.
      if (this.rangeInteraction && (routeChanged || !this.canControl)) this.cancelRange();

      this.cd.markForCheck();
    });
  }

  get device(): BlinkerDevice {
    return this.current as BlinkerDevice;
  }

  private updateReadings(): void {
    this.readings = automaticDeviceCardMetrics(this.current, this.snapshot);
    if (this.reportedWide !== this.wide) this.scheduleCapacityReport();
  }

  @Input()
  set bindings(bindings: readonly HomeCardBinding[] | undefined) {
    if (bindings !== this._bindings) this.cancelRange();
    this._bindings = bindings;
    if (this.reportedWide !== this.wide) this.scheduleCapacityReport();
  }
  get bindings(): readonly HomeCardBinding[] | undefined { return this._bindings; }

  @Input()
  set editing(editing: boolean) {
    if (editing) this.cancelRange();
    this._editing = editing;
  }
  get editing(): boolean { return this._editing; }

  @Input()
  set controlsEnabled(enabled: boolean) {
    if (!enabled) this.cancelRange();
    this._controlsEnabled = enabled;
  }
  get controlsEnabled(): boolean { return !this.classicHome && this._controlsEnabled; }

  @Input()
  set controlStates(states: Readonly<Record<string, HomeCardControlStatus>>) {
    this._controlStates = states;
    const status = this.rangeInteraction && states[this.rangeInteraction.binding.key];
    if (status && (status.busy || status.blocked)) this.cancelRange();
  }
  get controlStates(): Readonly<Record<string, HomeCardControlStatus>> { return this._controlStates; }

  @Output() readonly configure = new EventEmitter<string | undefined>();
  @Output() readonly wideChange = new EventEmitter<boolean>();
  @Output() readonly capacityChange = new EventEmitter<number>();
  @Output() readonly rangeCapacityChange = new EventEmitter<boolean>();
  @Output() readonly control = new EventEmitter<HomeCardControlIntent>();
  @Output() readonly interactionChange = new EventEmitter<boolean>();

  @Input()
  set wide(wide: boolean | undefined) {
    if (this.wideOverride !== wide) this.cancelRange();
    this.wideOverride = wide;
    this.scheduleCapacityReport();
  }

  get wide(): boolean {
    if (this.classicHome) return false;
    return this.wideOverride ?? defaultDeviceCardLayout(this.current, this.bindings?.length ?? this.readings.length) === 'wide';
  }

  get automaticMetrics() {
    if (this.classicHome || this.editing || this.bindings !== undefined) return [];
    return this.wide ? this.readings : this.readings.slice(0, 1);
  }

  get displayName(): string { return deviceDisplayName(this.current, this.linkedArtwork?.name); }

  get linkedImageOverride(): string | undefined {
    // Only the catalog side has a placeholder. The same PNG is a valid original illustration.
    const image = this.current?.config.image;
    const selected = typeof image === 'string' ? image.trim() : '';
    return selected && selected !== DEFAULT_INVENTORY_IMAGE ? selected : undefined;
  }

  get linkedReading() {
    if (this.classicHome || !this.cardFace || this.editing) return;
    const automatic = this.automaticMetrics;
    if (automatic.length) return automatic.length === 1 ? automatic[0] : undefined;
    const { visible, hasMore } = this.row;
    const field = visible[0];
    if (!hasMore && visible.length === 1 && field.mode === 'read' && !field.unavailable) return field;
  }

  // A legacy image or a boolean in the manifest is never permission to add a switch.
  // Only restyle the single power control the owner already bound on this card.
  get linkedPower(): DeviceCardMetric | undefined {
    if (this.classicHome || !this.cardFace || this.editing || this.bindings?.length !== 1) return;
    const binding = this.bindings[0];
    if (binding?.mode !== 'toggle' || !['switch', 'power'].includes(binding.key)) return;
    const { visible, hasMore } = this.row;
    const metric = visible[0];
    return !hasMore && metric?.field && !metric.unavailable ? metric : undefined;
  }

  // Access ends the current State subscription. Its independent connectivity
  // stream can still announce a nearby radio or a connected route.
  get accessInvalidated(): boolean { return this.snapshot?.accessInvalidated === true; }

  get canControl(): boolean {
    const routeReady = this.connectivity.activeTransport === 'lan'
      || (this.connectivity.activeTransport === 'ble'
      ? this.connectivity.bleAdapterEnabled !== false && this.connectivity.bleState === 'ready'
      : this.current?.data?.cloudReachable === true
        && this.connectivity.cloudSessionState === 'ready');

    return routeReady && this.snapshot?.stateFresh === true
      && !this.snapshot.fromCache && !this.snapshot.accessInvalidated;
  }

  get status(): DeviceCardStatus {
    if (this.accessInvalidated) return 'unknown';
    if (this.connectivity.activeTransport === 'lan') return this.canControl ? 'ready' : 'reachable';
    if (this.blePrimary) {
      if (this.connectivity.bleAdapterEnabled === false) return 'offline';
      if (this.connectivity.bleState === 'ready') return this.canControl ? 'ready' : 'reachable';
      return this.connectivity.bleNearby === true ? 'reachable' : 'unknown';
    }

    if (this.current?.data?.cloudReachable === false) return 'offline';
    if (this.connectivity.cloudSessionState !== 'ready'
      || this.current?.data?.cloudReachable !== true) return 'unknown';

    return this.canControl ? 'ready' : 'reachable';
  }

  get transportIcon(): string {
    if (this.accessInvalidated) return 'fa-light fa-lock';
    if (this.connectivity.activeTransport === 'lan') return 'fa-light fa-network-wired';
    return this.blePrimary ? 'fa-brands fa-bluetooth-b' : 'fa-light fa-wifi';
  }

  get showBleNearby(): boolean {
    const config = this.current?.config;
    return !this.accessInvalidated && !!config && !config.disabled && !config.isPreview && this.appActive && !this.blePrimary
      && this.connectivity.bleAdapterEnabled !== false
      && (this.connectivity.bleNearbyOnly === true
        || (this.connectivity.bleAccess === true && this.connectivity.bleNearby === true));
  }

  get classicStatus(): string {
    if (this.accessInvalidated) return this.statusText;
    if (this.blePrimary) {
      if (this.connectivity.bleAdapterEnabled === false) return '蓝牙不可用';
      if (this.connectivity.bleState === 'ready') return '蓝牙已连接';
      return this.connectivity.bleNearby ? '可连接' : '蓝牙设备';
    }
    if (this.status === 'ready' || this.status === 'reachable') return '在线';
    return this.status === 'offline' ? '离线' : '状态未知';
  }

  get statusText(): string {
    if (this.accessInvalidated) return '暂时无法访问';
    if (this.connectivity.activeTransport === 'lan') return this.canControl ? '局域网已同步' : '局域网已连接';
    if (this.status === 'ready') return this.blePrimary
      ? '蓝牙已连接'
      : '云端已同步';

    if (this.blePrimary) return this.pendingBleText(false);
    if (this.status === 'reachable') return '云端在线';
    if (this.status === 'offline') return '离线';
    if (this.connectivity.cloudSessionState === 'retrying') return '云端重连中';
    if (this.connectivity.cloudSessionState === 'connecting') return '云端连接中';
    if (this.connectivity.cloudSessionState === 'stopped') return '云端未连接';
    return '状态未知';
  }

  private pendingBleText(compact: boolean): string {
    const { bleAdapterEnabled, bleState, bleNearby } = this.connectivity;
    if (bleAdapterEnabled === false) return '蓝牙不可用';
    if (bleState === 'ready') return compact ? '蓝牙待同步' : '蓝牙已连接，数据待同步';
    // A recent advertisement remains valid while the direct session connects.
    if (bleState === 'connecting' || bleState === 'retrying') return compact ? '蓝牙连接中' : '正在连接蓝牙';
    if (bleNearby) return '蓝牙在附近';
    if (bleState === 'scanning') return compact ? '查找蓝牙中' : '正在查找蓝牙';
    return '蓝牙未发现';
  }

  get metrics() { return this.classicHome || this.accessInvalidated ? [] : deviceCardMetrics(this.current, this.snapshot, this.bindings); }

  get columns(): number { return deviceCardColumns(this.measuredWidth, this.wide, this.tileMinimum); }
  get rangeFits(): boolean { return deviceCardRangeFits(this.measuredWidth, this.columns); }

  private get row() {
    const configured = this.bindings ?? this.current?.config.card?.metrics;
    return homeCardRow(this.metrics, this.columns, this.rangeFits,
      !this.classicHome && !this.accessInvalidated && Array.isArray(configured) && configured.length > 4);
  }
  get hasMore(): boolean { return this.row.hasMore; }

  get visibleMetrics() { return this.row.visible; }

  // Distribute multiple visible items without changing measured admission capacity.
  get rowColumns(): number {
    const row = this.row;
    const more = row.hasMore ? 1 : 0;
    return row.visible.length + more >= 2
      ? row.visible.reduce((total, metric) => total + metric.span, more) : this.columns;
  }

  // Presence and state arrive separately. A last reading may still be in
  // memory after the active connection disappears.
  get stale(): boolean { return !this.canControl; }

  get dataHint(): { status: string; cached: boolean } | null {
    // A touch card cannot rely on the icon's tooltip. Keep the selected
    // route visible beside a nearby badge even after readings synchronize.
    const stale = this.stale;
    const nearby = !this.editing && this.showBleNearby;
    if (!stale && !nearby) return null;
    const { visible, hasMore } = this.row;
    const cached = stale && visible.some(metric => metric.mode !== 'action' && metric.display !== '—');
    // Empty cards already show status in the footer. Populated cards need a
    // visible cue even when the retained Manifest has no readings to display.
    const { activeTransport, cloudSessionState } = this.connectivity;
    if (!this.editing && visible.length && activeTransport === 'ble') {
      return { status: this.pendingBleText(true), cached };
    }
    const pendingCloud = activeTransport === 'cloud' && (this.status === 'offline'
      || cloudSessionState === 'retrying' || cloudSessionState === 'connecting' || cloudSessionState === 'stopped');
    if (!this.editing && (visible.length || hasMore) && (pendingCloud || nearby)) {
      return { status: this.statusText, cached };
    }
    return cached ? { status: '', cached } : null;
  }

  configureMetric(event: Event, key?: string): void {
    if (this.classicHome || !this.editing || this.accessInvalidated) return;
    event.preventDefault();
    event.stopPropagation();
    this.configure.emit(key);
  }

  hasToggleValue(metric: DeviceCardMetric): boolean {
    return metric.mode === 'toggle' && typeof metric.field?.value === 'boolean';
  }

  controlMessage(metric: DeviceCardMetric): string { return metric.unavailable ?? this.controlStates[metric.key]?.message ?? ''; }
  controlFeedback(metric: DeviceCardMetric): string {
    if (metric.unavailable) return '不可用';
    const phase = this.controlStates[metric.key]?.phase;
    return phase === 'connecting' ? '连接中' : phase === 'pending' ? '待确认'
      : phase === 'accepted' ? '已接受' : phase === 'unknown' ? '未确认' : phase === 'rejected' ? '请检查'
      : metric.mode === 'toggle' && !this.hasToggleValue(metric) ? '待同步' : '';
  }
  controlDescription(metric: DeviceCardMetric): string {
    const message = this.controlMessage(metric);
    return message ? `${metric.description}；${message}` : metric.description;
  }
  canInteract(metric: DeviceCardMetric): boolean {
    const status = this.controlStates[metric.key];
    return !this.accessInvalidated && metric.mode !== 'read' && !this.editing && this.controlsEnabled && this.appActive
      && !metric.unavailable && !!metric.field
      && canWriteDeviceEndpoint(this.current, metric.field) && !status?.busy && !status?.blocked;
  }

  stopControlEvent(event: Event): void { event.preventDefault(); event.stopPropagation(); }

  get controlFrame(): ControlFrame {
    return { snapshot: this.snapshot, route: this.connectivity.activeTransport, fresh: this.canControl };
  }

  activateControl(metric: DeviceCardMetric, event: Event, frame: ControlFrame): void {
    this.stopControlEvent(event);
    // Never give a button from the previous render a newer State witness.
    // For toggles that could invert the opposite of what was visible.
    if (this.destroyed || this.classicHome || frame.snapshot !== this.snapshot
      || frame.route !== this.connectivity.activeTransport || frame.fresh !== this.canControl) return;
    if (this.editing) { this.configure.emit(metric.key); return; }
    if (!this.canInteract(metric)) return;
    this.control.emit({ binding: { ...metric.binding }, manifestFingerprint: frame.snapshot?.manifestFingerprint ?? null,
      stateRevision: frame.snapshot?.stateRevision ?? null,
      stateFresh: frame.fresh && (metric.mode !== 'toggle' || this.hasToggleValue(metric)) });
  }

  rangeLimits(metric: DeviceCardMetric) { return metric.field ? deviceUiRange(metric.field) : undefined; }
  rangeReady(metric: DeviceCardMetric): boolean {
    return this.canControl && this.rangeNumber(metric) !== undefined;
  }
  rangeValue(metric: DeviceCardMetric): number {
    return this.rangeInteraction?.binding.key === metric.key ? this.rangeInteraction.value : this.rangeNumber(metric) ?? 0;
  }
  rangeDisplay(metric: DeviceCardMetric): string { return String(this.rangeValue(metric)); }

  rangePointerStart(metric: DeviceCardMetric, event: PointerEvent): void {
    event.stopPropagation();
    if (event.isPrimary === false || event.button > 0 || !this.startRange(metric, 'pointer', event)) event.preventDefault();
  }

  rangeKeyStart(metric: DeviceCardMetric, event: KeyboardEvent): void {
    event.stopPropagation();
    if (RANGE_KEYS.has(event.key) && !this.startRange(metric, 'keyboard', event)) event.preventDefault();
  }

  rangeInput(metric: DeviceCardMetric, event: Event): void {
    event.stopPropagation();
    this.discardedRangeChange = undefined;
    if (!this.rangeInteraction && !this.startRange(metric, 'assistive', event)) return;
    const value = this.inputValue(metric, event);
    if (this.rangeInteraction?.binding.key === metric.key && value !== undefined) {
      this.rangeInteraction.value = value;
      this.cd.markForCheck();
    }
  }

  rangePointerEnd(metric: DeviceCardMetric, event: PointerEvent): void {
    event.stopPropagation();
    const interaction = this.rangeInteraction;
    if (interaction?.source === 'pointer' && interaction.pointerId === event.pointerId) this.commitRange(metric, event);
  }

  rangeKeyEnd(metric: DeviceCardMetric, event: KeyboardEvent): void {
    event.stopPropagation();
    if (RANGE_KEYS.has(event.key) && this.rangeInteraction?.source === 'keyboard') this.commitRange(metric, event);
  }

  rangeChange(metric: DeviceCardMetric, event: Event): void {
    event.stopPropagation();
    if (this.rangeInteraction && this.rangeInteraction.source !== 'assistive') return;
    const value = this.inputValue(metric, event), last = this.lastRangeCommit;
    if (value === undefined || this.discardedRangeChange?.key === metric.key && this.discardedRangeChange.value === value
      || last && last.key === metric.key && last.value === value
      && last.fingerprint === this.snapshot?.manifestFingerprint && last.revision === this.snapshot?.stateRevision) return;
    if (!this.rangeInteraction && !this.startRange(metric, 'assistive', event)) return;
    this.commitRange(metric, event);
  }

  cancelRange(): void {
    const interaction = this.rangeInteraction;
    if (!interaction) return;
    this.rangeInteraction = undefined;
    this.discardedRangeChange = { key: interaction.binding.key, value: interaction.value };
    if (interaction.pointerId !== undefined && interaction.element?.hasPointerCapture?.(interaction.pointerId)) {
      try { interaction.element.releasePointerCapture(interaction.pointerId); } catch { /* Capture may already be retired. */ }
    }
    this.interactionChange.emit(false);
    this.cd.markForCheck();
  }

  private rangeNumber(metric: DeviceCardMetric): number | undefined {
    if (metric.mode !== 'range' || !metric.field) return undefined;
    const range = this.rangeLimits(metric);
    if (!range) return undefined;
    const value = metric.field.value;
    if (typeof value === 'bigint' && (![1, 2].includes(metric.field.manifestType!)
      || value < BigInt(Number.MIN_SAFE_INTEGER) || value > BigInt(Number.MAX_SAFE_INTEGER))) return undefined;
    const number = typeof value === 'bigint' ? Number(value) : typeof value === 'number' ? value : undefined;
    if (number === undefined) return undefined;
    let start = number;
    if (metric.field.manifestType === 3 && Number.isFinite(number) && Math.fround(number) === number) {
      // Even a reading exactly on the grid may encode multiple decimal steps.
      const { minimum, maximum, step } = range;
      if (number < minimum || number > maximum) return undefined;
      const candidate = quantize(number, minimum, maximum, step);
      if (candidate === undefined || Math.fround(candidate) !== number) return undefined;
      for (const adjacent of [candidate - step, candidate + step]) {
        if (adjacent === candidate) return undefined;
        // At either end quantize returns the same step if there is no neighbour.
        const neighbour = quantize(adjacent, minimum, maximum, step);
        if (neighbour === undefined || neighbour !== candidate && Math.fround(neighbour) === number) return undefined;
      }
      start = candidate;
    }
    try { validateDeviceUiControlValue(metric.field, start); return start; } catch { return undefined; }
  }

  private inputValue(metric: DeviceCardMetric, event: Event): number | undefined {
    const raw = (event.currentTarget as HTMLInputElement | null)?.value;
    if (!metric.field || typeof raw !== 'string' || !raw.trim()) return undefined;
    const value = Number(raw);
    try { validateDeviceUiControlValue(metric.field, value); return value; } catch { return undefined; }
  }

  private startRange(metric: DeviceCardMetric, source: RangeInteraction['source'], event: Event): boolean {
    if (this.destroyed || !this.canInteract(metric) || !this.rangeReady(metric) || !this.rangeFits
      || homeCardBindingField(this.snapshot, metric.binding) !== metric.field
      || !this.visibleMetrics.some(item => item.key === metric.key && item.mode === 'range')) return false;
    if (this.rangeInteraction) return this.rangeInteraction.binding.key === metric.key;
    const value = this.rangeNumber(metric)!;
    const element = event.currentTarget as HTMLInputElement | null;
    const pointerId = source === 'pointer' ? (event as PointerEvent).pointerId : undefined;
    this.rangeInteraction = { binding: { ...metric.binding }, fingerprint: this.snapshot?.manifestFingerprint ?? null,
      revision: this.snapshot?.stateRevision ?? null, start: value, value, source, pointerId, element: element ?? undefined };
    this.lastRangeCommit = undefined;
    this.discardedRangeChange = undefined;
    if (pointerId !== undefined) {
      try { element?.setPointerCapture?.(pointerId); } catch { /* Native range handling still owns its input. */ }
    }
    this.interactionChange.emit(true);
    return true;
  }

  private commitRange(metric: DeviceCardMetric, event: Event): void {
    const interaction = this.rangeInteraction, value = this.inputValue(metric, event);
    if (!interaction || interaction.binding.key !== metric.key) return;
    const current = this.canInteract(metric) && this.canControl && !!this.snapshot
      && interaction.fingerprint === this.snapshot.manifestFingerprint && interaction.revision === this.snapshot.stateRevision;
    this.cancelRange();
    if (!current || value === undefined || value === interaction.start) return;
    this.lastRangeCommit = { key: metric.key, value, fingerprint: interaction.fingerprint, revision: interaction.revision };
    this.control.emit({ binding: interaction.binding, value, manifestFingerprint: interaction.fingerprint,
      stateRevision: interaction.revision, stateFresh: true });
  }

  ngAfterViewInit(): void {
    this.scheduleCapacityReport();
    if (!this.cardElement || typeof ResizeObserver === 'undefined') return;
    this.resizeObserver = new ResizeObserver(entries => {
      // The card's border box is the same width used by the footer layout.
      if (this.destroyed || !entries.length || !this.cardElement) return;
      if (!this.measureCard()) return;
      this.scheduleCapacityReport();
      this.cd.markForCheck();
    });
    this.resizeObserver.observe(this.cardElement.nativeElement);
  }

  private measureCard(): boolean {
    if (!this.cardElement) return false;
    const element = this.cardElement.nativeElement;
    const width = element.getBoundingClientRect().width;
    if (!Number.isFinite(width) || width <= 0) return false;
    if (typeof CSS === 'undefined' || typeof CSS.supports !== 'function' || !CSS.supports('width', '1cqw')) {
      element.style.setProperty('--device-card-width-px', `${width}px`);
    }
    const rootFont = Number.parseFloat(getComputedStyle(element.ownerDocument.documentElement).fontSize);
    const minimum = Number.isFinite(rootFont) ? Math.max(44, rootFont * 3) : 48;
    if (width === this.measuredWidth && minimum === this.tileMinimum) return false;
    this.measuredWidth = width;
    this.tileMinimum = minimum;
    // A range can fit on its own but get pushed into More by preceding
    // controls. Release the parent gesture before its input leaves the DOM.
    const drag = this.rangeInteraction;
    if (drag && !this.visibleMetrics.some(item => item.key === drag.binding.key && item.mode === 'range')) {
      this.cancelRange();
    }
    return true;
  }

  private scheduleCapacityReport(): void {
    if (this.capacityScheduled || this.destroyed) return;
    this.capacityScheduled = true;
    queueMicrotask(() => {
      this.capacityScheduled = false;
      if (this.destroyed) return;
      // A size input is applied during change detection; measure after its DOM update.
      if (this.reportedWide !== this.wide) {
        this.reportedWide = this.wide;
        this.wideChange.emit(this.wide);
        this.reportedCapacity = undefined;
        this.reportedRangeFits = undefined;
      }
      if (this.measureCard()) this.cd.markForCheck();
      if (this.columns !== this.reportedCapacity) {
        this.reportedCapacity = this.columns;
        this.capacityChange.emit(this.reportedCapacity);
      }
      if (this.rangeFits !== this.reportedRangeFits) {
        this.reportedRangeFits = this.rangeFits;
        this.rangeCapacityChange.emit(this.reportedRangeFits);
      }
    });
  }

  private get directOnly(): boolean {
    return this.current?.cloudEnabled === false;
  }

  get blePrimary(): boolean {
    return this.connectivity.activeTransport === 'ble';
  }

  constructor(
    private readonly deviceUi: DeviceUiPort,
    private readonly cd: ChangeDetectorRef,
    destroyRef: DestroyRef,
  ) {
    this.appActivity = this.deviceUi.appActive?.subscribe(active => {
      this.appActive = active;
      if (!active) this.cancelRange();
      this.cd.markForCheck();
    });
    destroyRef.onDestroy(() => {
      this.cancelRange();
      this.destroyed = true;
      this.resizeObserver?.disconnect();
      this.unsubscribe?.();
      this.connection?.unsubscribe();
      this.deviceChanges?.unsubscribe();
      this.appActivity?.unsubscribe();
    });
  }
}
