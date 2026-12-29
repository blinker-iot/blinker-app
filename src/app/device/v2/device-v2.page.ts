import { Inject } from '@angular/core';
import { environment } from 'src/environments/environment';
import { LegacyDeviceThemeService } from '../../core/services/legacy-device-theme.service';
import { ThemeLinkService } from '../../core/services/theme-link';
import type { NativeOriginalContext, OriginalLayoutContext } from '../imported-layout/original-draft';
import { SessionLayoutPreviews } from './session-layout-previews';
import { readDevicePanelMode } from '../device-panel-mode';
import { formatValue, numericDraft, variantOf } from './widgets/widget-kit';
import { DeviceConsoleService, cloudConsole, consoleLayout, consoleWriteConflict, installConsole, installedConsoleRevision, canEditConsole } from '../../core/services/device-console.service';
import { DEVICE_CONSOLE_HOST, DeviceConsoleHost } from '../../core/device-v2/console-host';
import { CustomPanelFrameComponent } from '../custom-panel/custom-panel-frame.component';
import type { ChartLookup } from '../imported-layout/original-history';
import { EndpointHistory } from '../../core/device-v2/endpoint-history';
import { ClientTimingTrace, clientTimings, clientTimingFailureCode, clientTimingSummary } from '../../core/device-v2/client-timings';
import { Bbp2ErrorCode, DeviceV2CommandOutcomeUnknownError, DeviceV2EndpointKind, DeviceV2RouteError, DeviceV2ValueType } from '../../core/protocol/device-v2';
import { visiblePageWidgets } from '../../core/device-v2/page-layout';
import { generateAutomaticPageLayout } from '../../core/device-v2/automatic-page-layout';
import { PageLayoutPanelComponent, type PanelCard, type PanelAction } from './panel/page-layout-panel';
import { CommonModule } from '@angular/common';

import {
  ChangeDetectorRef,
  Component,
  Input,
  EventEmitter,
  Output,
  OnChanges,
  OnDestroy,
  OnInit,
  SimpleChanges,
  TemplateRef,
  ViewChild,
  ViewContainerRef,
} from '@angular/core';

import { RouterModule } from '@angular/router';

import {
  IonBackButton,
  IonButton,
  IonButtons,
  IonContent,
  IonHeader,
  IonModal,
  IonRouterLink,
  IonSpinner,
  IonTitle,
  IonToolbar,
} from '@ionic/angular/standalone';

import { Subscription } from 'rxjs';
import { LegacyImportService } from '../../core/services/legacy-import.service';
import { LegacyImportRecord, hasLegacyLayout, legacyImportPath } from '../../core/model/legacy-import.model';
import { ImportedLayoutComponent } from '../imported-layout/imported-layout';
import type { SwitchTargetDisplay } from '../imported-layout/original-board';
import { readOriginalDocument } from '../imported-layout/imported-document';
import { acceptsOriginalCommand, isPublicDebugText, originalReadings, type ImportedCommand } from '../imported-layout/original-binding';
import { BlinkerDevice } from '../../core/model/device.model';
import { capabilityBooleanLabel, capabilityDisplayName } from '../../core/device-v2/display-metadata';
import { canWriteDeviceEndpoint } from '../../core/device-v2/endpoint-control';
import {
  DeviceUiConnectivitySnapshot,
  DeviceUiConnectionState,
  DeviceUiConnection,
  DeviceUiEndpoint,
  DeviceUiEvent,
  DeviceUiPort,
  DeviceUiSnapshot,
  DeviceUiTelemetryLease,
  DeviceUiTelemetrySnapshot,
  DeviceUiTransport,
  DeviceUiValue,
} from '../../core/device-v2/device-ui.port';

import {
  diffPageLayout,
  generateDefaultPageLayout,
  migratePageLayout,
  PageLayout,
  PageLayoutDiff,
  PageLayoutWidget,
  parsePageLayout,
} from '../../core/device-v2/page-layout';

import {
  DeviceV2PageLayoutRecord,
  DeviceV2PageLayoutService,
} from '../../core/services/device-v2-page-layout.service';
import { TelemetryChartComponent } from './telemetry-chart.component';
import { PanelEditorPage } from '../../sections/device/panel-editor/panel-editor.page';
import { EmbeddedPanelSession, SavedPanelEdit } from '../../sections/device/panel-editor/embedded-panel-session';
import {
  TelemetryPresentation,
  TelemetryFieldPresentation,
  telemetryFreshnessLabel,
  telemetryIntervalLabel,
  telemetrySourceLabel,
} from './telemetry-presentation';
const BLE_FOREGROUND_RECONNECT_DELAYS_MS = [1000, 2500, 5000] as const;
const READY_TIMEOUT_MESSAGE = '设备尚未就绪，本次未发送控制指令，请确认设备在线后重试连接';
const CONSOLE_SYNC_ERROR = '页面布局同步失败';
const UNKNOWN_COMMAND = '操作结果尚未确认，请先检查设备状态，勿重复操作';
const MATCHED_STATE = '当前读数已符合目标，指令回执未确认，勿重复操作';

interface CommandNotice {
  session: number;
  id: number;
  routeRetired?: boolean;
  valueType: DeviceUiEndpoint['valueType'];
  manifestType: DeviceUiEndpoint['manifestType'];
  widgetId?: string;
  comparison?: { revision: number; target: number | boolean };
}

// State revisions are device-wide. A newer revision alone does not mean
// this property changed. Store no prior readings or free-form user input.
function comparableTarget(field: DeviceUiEndpoint, value: unknown, revision: number | null): CommandNotice['comparison'] {
  if (field.role !== 'property' || !field.readable || !field.writable
    || revision === null || !Number.isSafeInteger(revision) || revision < 0) return;
  if (field.valueType === 'boolean' && typeof value === 'boolean' && typeof field.value === 'boolean') {
    return value !== field.value ? { revision, target: value } : undefined;
  }
  if ((field.valueType !== 'integer' && field.valueType !== 'number') || typeof value !== 'number'
    || typeof field.value !== 'number' || !Number.isFinite(field.value)) return;
  const target = field.manifestType === DeviceV2ValueType.Float32 ? Math.fround(value) : value;
  if (!Number.isFinite(target) || target === field.value || (field.valueType === 'integer'
    && (!Number.isSafeInteger(target) || !Number.isSafeInteger(field.value)))) return;
  return { revision, target };
}
const ROUTE_ERROR_MESSAGES: Record<Bbp2ErrorCode, string> = {
  [Bbp2ErrorCode.MalformedMessage]: '设备无法识别本次请求，请检查设备固件',
  [Bbp2ErrorCode.AuthenticationRequired]: '设备连接鉴权已失效，请重新连接',
  [Bbp2ErrorCode.NegotiationRequired]: '设备能力尚未同步，请稍后再试',
  [Bbp2ErrorCode.UnsupportedMessage]: '当前设备不支持此操作',
  [Bbp2ErrorCode.UnknownEndpoint]: '未找到对应的设备功能，请刷新设备能力',
  [Bbp2ErrorCode.CommandRejected]: '设备拒绝执行本次操作',
  [Bbp2ErrorCode.ResourceExhausted]: '设备正忙，请稍后再试',
  [Bbp2ErrorCode.Internal]: '设备通信异常，请先检查设备状态',
  [Bbp2ErrorCode.SequenceConflict]: '设备通信顺序已变化，请重新连接',
  [Bbp2ErrorCode.StateConflict]: '设备状态已变化，请刷新状态',
  [Bbp2ErrorCode.ManifestConflict]: '设备能力已变化，请重新同步',
  [Bbp2ErrorCode.RateLimited]: '操作过于频繁，请稍后再试',
};

function emptySnapshot(): DeviceUiSnapshot {
  return {
    manifestRevision: null,
    manifestFingerprint: null,
    manifestAccepted: false,
    stateRevision: null,
    stateFresh: false,
    endpoints: [],
  };
}

@Component({
  selector: 'app-device-v2-page',
  standalone: true,
  imports: [
    CommonModule,
    IonBackButton,
    IonButton,
    IonButtons,
    IonContent,
    IonHeader,
    IonModal,
    IonRouterLink,
    IonSpinner,
    IonTitle,
    IonToolbar,
    RouterModule,
    TelemetryChartComponent,
    PageLayoutPanelComponent,
    CustomPanelFrameComponent,
    ImportedLayoutComponent,
    PanelEditorPage,
  ],
  templateUrl: './device-v2.page.html',
  styleUrls: ['./device-v2.page.scss'],
})

export class DeviceV2Page implements OnInit, OnChanges, OnDestroy {
  @ViewChild('headerActions', { static: true }) headerActions?: TemplateRef<unknown>;
  @ViewChild(PanelEditorPage) panelEditor?: PanelEditorPage;
  @ViewChild(ImportedLayoutComponent) originalEditor?: ImportedLayoutComponent;
  @ViewChild(ImportedLayoutComponent, { read: ViewContainerRef }) private originalHost?: ViewContainerRef;
  @Output() panelEditChanged = new EventEmitter<void>();
  @Output() themePickerRequested = new EventEmitter<void>();
  panelEditSession?: EmbeddedPanelSession;
  get panelRevision(): number { return this.storedLayout?.revision ?? 0; }

  get panelEditReady(): boolean {
    if (this.customMode || !this.canEdit || this.device.config.canEditConsole === false
      || !this.panelLayoutReady || !this.layout || !this.snapshot.manifestAccepted || this.pending.size || this.layoutStale || this.layoutError) return false;
    if (cloudConsole(this.device) && (this.consoleRevision === undefined || this.consoleSession !== this.host.sessionVersion
      || this.consoleDevice !== this.device || this.consoleConflict)) return false;
    return true;
  }

  beginPanelEdit(): boolean {
    if (this.openingOriginal) return false;
    if (this.showOriginal) {
      // The first-device wizard can switch themes and request edit in the
      // same turn. Materialize the conditional child before using ViewChild.
      // Never open the modern editor while the original canvas is selected.
      if (this.destroyed || this.legacyRecord?.previewOnly || !this.canEdit || this.device.config.canEditConsole === false) return false;
      if (!this.originalEditor) this.changeDetector.detectChanges();
      if (!this.originalEditor || !this.showOriginal || this.savedCanvasReadOnly) return false;
      this.originalEditor.edit();
      return true;
    }
    if (!this.panelEditReady || !this.layout) return false;
    this.panelEditSession = { device: this.device, document: this.layout,
      snapshot: this.snapshot, record: this.storedLayout ?? null, consoleRevision: this.consoleRevision };
    this.releaseTelemetry();
    this.requestRender();
    return true;
  }

  canDeactivate(): boolean | Promise<boolean> {
    return this.originalEditor?.canDeactivate() ?? true;
  }

  endPanelEdit(): void {
    this.panelEditSession = undefined;
    this.refreshTelemetry();
    this.requestRender();
  }

  acceptPanelEdit(saved: SavedPanelEdit): void {
    if (!this.panelEditSession) return;
    if (saved.consoleRevision !== undefined) this.consoleRevision = saved.consoleRevision;
    this.applyStoredLayout(saved.record ?? undefined, this.snapshot);
    this.endPanelEdit();
  }
  @Input({ required: true }) device!: BlinkerDevice;

  // Navigation cancellation is a lifetime boundary, not a rendering effect.
  // ComponentRef.setInput must fence pending Ready/native work immediately.
  private viewEnabled = true;

  @Input() get viewActive(): boolean { return this.viewEnabled; }

  set viewActive(active: boolean) {
    if (!active) this.resetOriginalRead();
    if (active && !this.viewEnabled && this.logicalDeviceId && !this.editingOriginal && !this.panelEditSession) {
      // Ionic may retain both pages while AI saves the same source's local edit.
      // A fresh input reference reloads that draft, without any server lookup.
      if (this.legacyRecord) this.legacyRecord = { ...this.legacyRecord };
      this.nativeOriginal = undefined;
      this.restoreOriginalTheme();
    }
    this.viewEnabled = active;

    this.setPageVisible(active);
  }

  @Input() embedded = false;

  legacyRecord?: LegacyImportRecord;
  private linkedSession?: number;
  private openingLayout?: { title: string; modern: boolean };
  get openingOriginal(): string | undefined {
    if (!this.openingLayout || this.openingLayout.modern) return undefined;
    if (this.host.authenticated && this.host.sessionVersion === this.linkedSession
      && !this.device.config.isShared && !this.device.config.isPreview && !this.device.config.disabled
      && !this.customMode && !this.snapshot.accessInvalidated && !this.editingOriginal) return this.openingLayout.title;
    return undefined;
  }
  private savedCanvas?: LegacyImportRecord;
  hasOriginal = false;
  creatingOriginal = false;
  useModern = false;
  editingOriginal = false;
  protected themeSaveFailed = false;
  protected pendingOriginal?: LegacyImportRecord;

  protected onOriginalEditingChange(editing: boolean): void {
    this.editingOriginal = editing;
    if (!editing && this.pendingOriginal) {
      this.installLinkedLayout(this.host.authenticated && this.linkedSession === this.host.sessionVersion
        ? this.pendingOriginal : undefined);
    }
  }

  private installLinkedLayout(record?: LegacyImportRecord): void {
    this.pendingOriginal = undefined;
    this.legacyRecord = record;
    this.editingOriginal = false;
    this.hasOriginal = !!readOriginalDocument(record?.snapshot.layout);
    this.restoreOriginalTheme();
    this.requestRender();
  }

  private nativeOriginal?: NativeOriginalContext;
  private get nativeOriginalAllowed(): boolean {
    return !this.legacyRecord && !this.openingLayout && !!this.logicalDeviceId && this.host.authenticated && !this.customMode
      && !this.device.config.isShared && !this.device.config.isPreview && !this.device.config.disabled
      && !this.snapshot.accessInvalidated && this.canEdit && this.device.config.canEditConsole !== false;
  }
  get originalContext(): OriginalLayoutContext | undefined {
    if (this.legacyRecord) return this.legacyRecord;
    if (!this.nativeOriginalAllowed) return undefined;
    if (this.nativeOriginal?.logicalDeviceId !== this.logicalDeviceId) this.nativeOriginal = {
      kind: 'native-device', logicalDeviceId: this.logicalDeviceId,
      snapshot: { displayName: this.device.config.customName, layout: { format: 'none' } },
    };
    return this.nativeOriginal;
  }
  // linkedLayout only emits a preview for a unique source and matching device.
  // Its local projection is always marked disabled, even for an enabled source.
  // Allow display only. Live disabled records and all command/edit gates stay strict.
  private get linkedDisplayBlocked(): boolean {
    const record = this.legacyRecord;
    if (!record?.previewOnly) return !!record?.snapshot.disabled;
    return (!this.hasOriginal && !this.canViewSavedCanvas) || !this.logicalDeviceId || record.logicalDeviceId !== this.logicalDeviceId
      || !this.host.authenticated || this.host.sessionVersion !== this.linkedSession
      || !!this.device.config.isShared || !!this.device.config.isPreview || !!this.device.config.disabled
      || !!this.snapshot.accessInvalidated;
  }
  private restoreOriginalTheme(): void {
    this.themeSaveFailed = false;
    const record = this.legacyRecord;
    this.savedCanvas = record && !this.hasOriginal && record.logicalDeviceId === this.logicalDeviceId
      && this.host.sessionVersion === this.linkedSession && this.legacyThemes?.hasLinkedCanvas?.(record) ? record : undefined;
    this.useModern = this.legacyRecord ? this.linkedDisplayBlocked || this.legacyThemes?.read(this.legacyRecord) === 'modern'
      : this.legacyThemes?.readNative(this.logicalDeviceId) !== 'legacy';
    this.creatingOriginal = !this.useModern && !this.hasOriginal && (this.canOpenBlankOriginal || this.canViewSavedCanvas);
  }
  get originalThemeAvailable(): boolean {
    if (this.nativeOriginalAllowed) return true;
    return !!this.legacyRecord && this.legacyRecord.logicalDeviceId === this.logicalDeviceId
      && !this.linkedDisplayBlocked
      && !this.customMode && !this.device.config.isShared && !this.device.config.isPreview
      && !this.device.config.disabled && !this.snapshot.accessInvalidated && this.host.authenticated
      && (this.hasOriginal || this.canOpenBlankOriginal || this.canViewSavedCanvas);
  }
  get originalThemeSelected(): boolean { return this.originalThemeAvailable && !this.useModern; }
  get canLinkHomeTheme(): boolean {
    if (!this.host.authenticated || this.historySession !== this.host.sessionVersion || this.snapshot.accessInvalidated
      || this.device.config.isShared !== false || this.device.config.isPreview || this.device.config.disabled
      || this.customMode || this.panelEditSession || this.editingOriginal || this.openingLayout) return false;
    if (this.legacyRecord && (this.linkedSession !== this.host.sessionVersion || !this.mayEditLinkedDevice)) return false;
    return this.device.config.canEditConsole !== false && !!this.themeLink?.enabled();
  }
  selectOriginalTheme(scope: 'picker' | 'guide' = 'picker'): boolean {
    return this.chooseTheme('legacy', scope);
  }
  selectModernTheme(syncHome = true): boolean {
    // The outer device picker supplies the exact modern palette itself.
    return this.chooseTheme('modern', syncHome ? 'picker' : 'palette-applied');
  }
  private chooseTheme(mode: 'legacy' | 'modern', scope: 'picker' | 'guide' | 'palette-applied'): boolean {
    if (!this.originalThemeAvailable || this.panelEditSession || this.editingOriginal
      || this.historySession !== this.host.sessionVersion) return false;
    const linked = this.canLinkHomeTheme;
    const saved = linked && scope !== 'guide'
      ? scope === 'palette-applied' || this.themeLink!.selectDevice(mode === 'legacy' ? 'legacy' : this.layoutTheme ?? 'natural')
      : this.legacyRecord ? this.legacyThemes?.save(this.legacyRecord, mode) ?? false
        : this.legacyThemes?.saveNative(this.logicalDeviceId, mode) ?? false;
    this.themeSaveFailed = !saved && scope === 'picker';
    // Only the independent first-device guide supports a temporary, unsaved selection.
    if (!saved && (linked || scope !== 'guide')) return false;
    this.useModern = mode === 'modern';
    if (this.useModern) this.resetOriginalRead();
    this.creatingOriginal = !this.useModern && !this.hasOriginal;
    this.requestRender();
    return saved;
  }
  private get mayEditLinkedDevice(): boolean {
    const record = this.legacyRecord;
    return this.host.authenticated && !!this.logicalDeviceId && !!record && record.logicalDeviceId === this.logicalDeviceId
      && !record.previewOnly && !record.snapshot.disabled && !this.customMode && !this.device.config.isShared
      && !this.device.config.disabled && !this.device.config.isPreview && !this.snapshot.accessInvalidated
      && this.canEdit && this.device.config.canEditConsole !== false;
  }
  get originalGenerationScope(): string {
    if ((!this.mayEditLinkedDevice && !this.nativeOriginalAllowed) || !this.snapshot.manifestAccepted || !this.snapshot.manifestFingerprint) return '';
    return JSON.stringify([this.logicalDeviceId, this.host.sessionVersion, this.snapshot.manifestFingerprint]);
  }
  get originalGenerationActive(): boolean { return this.pageVisible && this.appActive; }
  get originalEndpoints(): readonly DeviceUiEndpoint[] {
    const fields = this.snapshot.endpoints;
    if (!this.telemetryActive || !this.snapshot.manifestAccepted || this.snapshot.fromCache) return fields;
    return originalReadings(fields, key => this.telemetryFields.get(key)?.value);
  }

  // Only the mode-1 button consumes these projections. Keep the exact State
  // objects for the command guard, simultaneous text bindings and charts.
  get originalSwitchTargets(): ReadonlyMap<DeviceUiEndpoint, SwitchTargetDisplay> {
    const targets = new Map<DeviceUiEndpoint, SwitchTargetDisplay>();
    if (!this.showOriginal || this.savedCanvasReadOnly || this.legacyRecord?.previewOnly
      || this.legacyRecord?.snapshot.disabled) return targets;
    for (const field of this.snapshot.endpoints) {
      const target = this.switchTarget(field);
      if (target) targets.set(field, target);
    }
    return targets;
  }

  protected debugOpen = false;
  // The layout may retain a previous panel across a disconnect or a cached
  // schema emission. Only a live State observation can enable this readout.
  private liveDebugState = false;

  protected get debugField(): DeviceUiEndpoint | undefined {
    const config = this.device.config;
    if (!this.liveDebugState || !this.connectionReady || this.destroyed || !this.host.authenticated
      || this.historySession !== this.host.sessionVersion || !this.logicalDeviceId || !this.snapshot.manifestFingerprint
      || config.mode !== 'bbp2' || config.isShared !== false || config.isPreview || config.disabled
      || config.hiddenEndpointKeys?.includes('debug') || this.customMode || this.panelEditSession
      || this.editingOriginal || this.openingOriginal || this.legacyRecord?.previewOnly
      || this.legacyRecord?.snapshot.disabled || this.savedCanvasReadOnly) return;

    // The keyed map collapses duplicates. Reject ambiguous declarations.
    const matches = this.snapshot.endpoints.filter(field => field.key === 'debug');
    const field = matches[0];
    return matches.length === 1 && field.role === 'property' && field.valueType === 'text'
      && field.manifestKind === DeviceV2EndpointKind.Property && field.manifestType === DeviceV2ValueType.Text
      && field.readable === true && field.writable === false ? field : undefined;
  }

  protected openDebugData(): void {
    if (!this.debugField) return;
    this.originalEditor?.closeSettings();
    // The projected action belongs to this page. Its click doesn't mark
    // the OnPush layout that owns the menu for a refresh.
    this.originalHost?.injector.get(ChangeDetectorRef).markForCheck();
    this.debugOpen = true;
  }

  protected get debugText(): string {
    const value = this.debugOpen && this.debugField?.value;
    if (typeof value !== 'string' || value.length > 4096) return '';
    return isPublicDebugText(value, this.device.config.hiddenEndpointKeys) ? value : '';
  }

  get canOpenBlankOriginal(): boolean {
    // A previously saved local board must remain reachable before the manifest arrives.
    return this.nativeOriginalAllowed || (this.mayEditLinkedDevice && !!this.legacyRecord && !this.hasOriginal && !hasLegacyLayout(this.legacyRecord));
  }
  private get canViewSavedCanvas(): boolean {
    const record = this.savedCanvas;
    return !!record && record === this.legacyRecord && record.logicalDeviceId === this.logicalDeviceId
      && this.host.authenticated && this.host.sessionVersion === this.linkedSession
      && (record.previewOnly === true || !record.snapshot.disabled)
      && !this.device.config.isShared && !this.device.config.isPreview && !this.device.config.disabled
      && !this.snapshot.accessInvalidated && !this.customMode;
  }
  get savedCanvasReadOnly(): boolean {
    return this.canViewSavedCanvas && !this.mayEditLinkedDevice;
  }
  get showOriginal(): boolean {
    return (this.hasOriginal || (this.creatingOriginal && (this.canOpenBlankOriginal || this.canViewSavedCanvas)))
      && !this.useModern && !this.customMode && !this.device.config.isShared
      && !this.snapshot.accessInvalidated && !this.linkedDisplayBlocked && !!this.originalContext;
  }

  get showOriginalReconnect(): boolean {
    return this.showOriginal && !this.editingOriginal && !this.connectionReady && !this.refreshingPanel
      && !this.legacyRecord?.previewOnly && !this.legacyRecord?.snapshot.disabled
      && !this.device.config.disabled && !this.device.config.isPreview
      && this.host.authenticated && this.host.sessionVersion === this.linkedSession
      && this.pageVisible && this.appActive && !this.destroyed;
  }

  reconnectOriginal(): void {
    if (this.showOriginalReconnect) this.retry();
  }

  onOriginalCommand(command: ImportedCommand): void {
    const { field, widget, value, scope } = command;
    const current = this.endpointsByKey.get(field.key);
    if (!this.showOriginal || this.editingOriginal || this.savedCanvasReadOnly || this.legacyRecord?.previewOnly || this.legacyRecord?.snapshot.disabled || !this.canControl
      || scope !== this.controlScope || current !== field || this.pending.has(field.key)
      || this.device.config.hiddenEndpointKeys?.includes(field.key) || !this.allowedEndpoint(field)
      || !acceptsOriginalCommand(widget, field, value)) return;
    if (widget.type === 'btn' && Number(widget['mode']) === 1) {
      const target = this.switchTarget(field);
      if (target && (target.value === undefined || value === target.value)) return;
    }
    void this.send(field, value, scope);
  }
  readonly legacyPath = legacyImportPath;
  readonly hasLegacyLayout = hasLegacyLayout;
  private originalRead?: symbol;
  protected originalPreviewRetained = false;
  private resetOriginalRead(): void {
    this.originalRead = undefined;
    this.originalPreviewRetained = false;
  }
  get refreshingOriginal(): boolean { return !!this.originalRead; }
  async refreshOriginal(): Promise<void> {
    if (!this.viewActive || this.refreshingOriginal || !this.legacyImports || !this.showOriginal || !this.legacyRecord?.previewOnly
      || this.editingOriginal || !this.host.authenticated || this.host.sessionVersion !== this.linkedSession
      || this.destroyed) return;
    const attempt = this.originalRead = Symbol();
    this.originalPreviewRetained = false;
    try { await this.legacyImports.refreshLinkedLayout(this.logicalDeviceId); }
    catch { /* The inventory stream selects a read-only preview or removes the association. */ }
    finally {
      if (this.originalRead === attempt) {
        this.originalRead = undefined;
        // A successful inventory read may still resolve to a cached detail.
        this.originalPreviewRetained = !this.destroyed && !!this.legacyRecord?.previewOnly && this.showOriginal;
        this.requestRender();
      }
    }
  }

  accountState: DeviceUiConnectionState = 'idle';

  snapshot = emptySnapshot();

  layout?: PageLayout;
  layoutStale?: PageLayoutDiff;

  layoutUpdating = false;

  lastEvent?: DeviceUiEvent;

  error = '';
  telemetryError = '';
  telemetryActive = false;
  telemetryIntervalMs = 0;
  pending = new Set<string>();
  private initialized = false;
  private destroyed = false;
  private renderPending = false;
  private commandGeneration = 0;
  private holdEpoch = 0;
  private logicalDeviceId = '';
  private syncing?: Promise<void>;
  private syncAbort?: AbortController;
  private connection?: DeviceUiConnection;
  private synchronized = false;
  private cloudAccountReady?: boolean;
  private layoutLoadKey = '';
  private layoutEpoch = 0;
  private storedLayout?: DeviceV2PageLayoutRecord;
  private panelLayoutReady = false;
  private layoutError = '';
  private storedCapabilitiesLoading = false;
  private storedReadEpoch = 0;
  private waitingTimer?: ReturnType<typeof setTimeout>;
  private slowConnection = false;
  private consoleRevision?: number;
  private previewFallback?: 'opening' | 'last' | 'automatic';
  private consoleConflict = false;
  private consoleSession?: number;
  private consoleDevice?: BlinkerDevice;
  private consoleTimer?: ReturnType<typeof setInterval>;
  private consoleRefreshing = false;
  private appActive = true;
  private pageVisible = false;
  private bleReconnectNeeded = false;
  private directConnectAllowed = true;
  private bleAdapterEnabled: boolean | null = null;
  private bleReconnectAttempt = 0;
  private bleReconnectTimer?: ReturnType<typeof setTimeout>;
  private telemetry?: DeviceUiTelemetryLease;

  private telemetryDetach?: () => void;
  private telemetryKey = '';
  private activeTransport: DeviceUiTransport = 'cloud';
  private telemetryEpoch = 0;
  private telemetryOpening = false;
  private telemetrySnapshot?: DeviceUiTelemetrySnapshot;
  private readonly telemetryPresentation = new TelemetryPresentation();
  private telemetryFields = new Map<string, TelemetryFieldPresentation>();
  private telemetryClockTimer?: ReturnType<typeof setInterval>;
  // Payload of each event endpoint's latest occurrence.
  private readonly eventValues = new Map<string, DeviceUiValue | undefined>();
  // The newest value waiting behind a field's command in flight; sent once that
  // settles, so a release (false, stop) is never lost behind its press.
  private readonly queued = new Map<string, { value: unknown; controlScope?: string; timing: ClientTimingTrace; widgetId?: string }>();
  private readonly commandNotices = new Map<string, CommandNotice>();
  private readonly commandTimings = new Map<ClientTimingTrace, () => void>();
  get timingJson(): string { return clientTimings.json('control'); }
  get timingText(): string { return clientTimingSummary('control'); }
  private history?: EndpointHistory;
  private historySession?: number;
  readonly originalChart: ChartLookup = key => {
    const { config } = this.device;
    const fingerprint = this.snapshot.manifestFingerprint;
    if (!key || !this.logicalDeviceId || this.destroyed || !this.pageVisible || !this.appActive
      || !this.host.authenticated || this.historySession !== this.host.sessionVersion
      || !this.history || this.snapshot.accessInvalidated || !this.snapshot.manifestAccepted || !fingerprint
      || config.isPreview || config.disabled || config.hiddenEndpointKeys?.includes(key)
      || this.legacyRecord?.previewOnly || this.legacyRecord?.snapshot.disabled || this.savedCanvasReadOnly) return;
    const matching = this.snapshot.endpoints.filter(endpoint => endpoint.key === key);
    const field = matching[0];
    if (matching.length !== 1 || !field.readable || field.role !== 'property'
      || (field.valueType !== 'number' && field.valueType !== 'integer')) return;
    const type = field.manifestType;
    const archive = config.mode === 'bbp2' && !config.isShared && field.manifestKind === 0
      && type !== undefined && type >= 1 && type <= 4 && /^[0-9a-f]{64}$/.test(fingerprint)
      ? { id: this.logicalDeviceId, fingerprint, type } : undefined;
    return { scope: JSON.stringify([this.logicalDeviceId, this.historySession, fingerprint, field.id]),
      points: this.history.points(key), unit: field.unit, archive };
  };
  private readonly drafts = new Map<string, string>();
  readonly fieldErrors = new Map<string, string>();
  private endpointsByKey = new Map<string, DeviceUiEndpoint>();
  private readonly subscriptions = new Subscription();
  private deviceSubscriptions = new Subscription();
  private feedbackWatch?: Subscription;

  constructor(
    private readonly deviceUi: DeviceUiPort,
    private readonly pageLayouts: DeviceV2PageLayoutService,
    private readonly consoles: DeviceConsoleService,
    @Inject(DEVICE_CONSOLE_HOST) private readonly host: DeviceConsoleHost,
    private readonly changeDetector: ChangeDetectorRef = { detectChanges: () => undefined,
      markForCheck: () => undefined } as ChangeDetectorRef,
    private readonly previews?: SessionLayoutPreviews,
    private readonly legacyImports?: LegacyImportService,
    private readonly legacyThemes?: LegacyDeviceThemeService,
    private readonly themeLink?: ThemeLinkService,
  ) {}

  ngOnInit(): void {
    this.pageVisible = this.viewActive;
    this.initialized = true;

    this.subscriptions.add(this.deviceUi.appActive.subscribe(active => {
      const resumed = active && !this.appActive;

      this.appActive = active;
      this.reconcileConsoleTimer();

      if (!active) {
        this.clearTelemetryPresentation();
        this.cancelSynchronization();
        this.cancelBleReconnect(false);
      } else if (resumed && this.pageVisible) {
        this.resetBleReconnect();
        void this.synchronize();
      }

      this.refreshTelemetry();
    }));

    this.bindDevice();
  }

  ngOnChanges(changes: SimpleChanges): void {
    if (this.initialized && changes['device']) this.bindDevice();
  }

  ngOnDestroy(): void {
    this.destroyed = true;

    this.reconcileConsoleTimer();
    this.cancelSynchronization();
    this.cancelBleReconnect();
    this.releaseTelemetry();
    this.subscriptions.unsubscribe();
    this.deviceSubscriptions.unsubscribe();
  }

  get customMode(): boolean { return readDevicePanelMode(this.device) === 'custom'; }

  get customPanel() {
    if (this.snapshot.accessInvalidated) return undefined;
    const panel = this.device.config.customPanel;

    return this.customMode && panel?.html.trim() ? panel : undefined;
  }

  get canEdit(): boolean { return !this.snapshot.accessInvalidated && canEditConsole(this.device); }
  get canRevealAuthKey(): boolean {
    if (!this.host.authenticated || !this.logicalDeviceId || this.snapshot.accessInvalidated
      || this.legacyRecord?.previewOnly || this.device.config.isShared
      || this.device.config.isPreview || this.device.config.disabled) return false;
    // Match DeviceSettings' key/context availability; the destination still
    // performs its own owner and account checks before revealing anything.
    const context = this.device as unknown as {
      logicalDeviceId?: unknown; credentialVersion?: unknown; locator?: unknown;
    };
    const id = typeof context.logicalDeviceId === 'string' && context.logicalDeviceId
      ? context.logicalDeviceId : this.device.id || this.device.deviceName;
    return !!this.device.config.authKey || (this.device.config.mode === 'bbp2'
      && id === this.logicalDeviceId && typeof context.credentialVersion === 'number'
      && Number.isSafeInteger(context.credentialVersion) && context.credentialVersion >= 1
      && typeof context.locator === 'string' && !!context.locator);
  }
  get readOnly(): boolean { return this.device.config.isShared === true && this.device.data.canCommand !== true; }

  private allowedEndpoint(field: DeviceUiEndpoint): boolean {
    return canWriteDeviceEndpoint(this.device, field);
  }

  get widgets(): PageLayoutWidget[] {
    if (this.customMode && !this.customPanel) return [];

    const layout = this.customPanel && this.snapshot.manifestAccepted ? generateDefaultPageLayout(this.snapshot) : this.layout;

    if (!layout) return [];

    const hidden = this.customPanel ? [] : this.device.config.hiddenEndpointKeys ?? [];

    return visiblePageWidgets(layout, hidden).map(widget => {
      const field = this.endpoint(widget);
      // Before switches were generated, a default boolean card occupied one
      // full row. Repair only that presentation, never the saved document.
      const legacySwitch = this.snapshot.manifestAccepted && field?.role === 'property'
        && field.valueType === 'boolean' && this.allowedEndpoint(field)
        && widget.type === 'value' && widget.widgetId === `endpoint-${field.id}`
        && (widget.title === undefined || widget.title === field.key)
        && (widget.appearance === undefined || widget.appearance === 'default')
        && !widget.variant && !widget.options && !widget.extraKeys
        && widget.grid.x === 0 && widget.grid.width === layout.columns && widget.grid.height === 1;
      return {
        ...widget,
        type: legacySwitch ? 'switch' : widget.type,
        extraKeys: widget.extraKeys?.filter(key => !hidden.includes(key)),
      };
    });
  }

  get layoutStaleText(): string {
    if (!this.layoutStale) return '';

    const affected = this.layoutStale.removedWidgetIds.length
      + this.layoutStale.incompatibleWidgetIds.length;

    const added = this.layoutStale.addedEndpointKeys.length;

    return `设备能力已变化：${affected} 个旧控件需调整，${added} 个能力待加入。`;
  }

  endpoint(widget: PageLayoutWidget): DeviceUiEndpoint | undefined {
    return this.endpointsByKey.get(widget.endpointKey);
  }

  // The cloud broker moves the reserved text alarm to the owner's inbox.
  // Other events (including a boolean named alarm) use page-local history.
  private offersAlarmInbox(field: DeviceUiEndpoint): boolean {
    const config = this.device.config;
    return field.key === 'alarm' && field.role === 'event' && field.valueType === 'text'
      && field.manifestKind === DeviceV2EndpointKind.Event && field.manifestType === DeviceV2ValueType.Text
      && environment.deployment.messages && config.mode === 'bbp2' && this.device.cloudEnabled === true
      && !config.isShared && !config.isPreview && !config.disabled && !this.customMode && !this.panelEditSession
      && !this.legacyRecord?.previewOnly && !this.legacyRecord?.snapshot.disabled && !this.savedCanvasReadOnly
      && !!this.logicalDeviceId && this.host.authenticated && this.historySession === this.host.sessionVersion
      && this.pageVisible && this.appActive && !this.destroyed
      && this.snapshot.manifestAccepted && !this.snapshot.accessInvalidated;
  }

  // The port owns the association with a command. Even an optional result can
  // precede the send Promise, so always re-read it rather than latching an ACK.
  private switchTarget(field: DeviceUiEndpoint) {
    if (field.role !== 'property' || field.valueType !== 'boolean' || !field.readable || typeof field.value !== 'boolean'
      || !this.canControl || !this.allowedEndpoint(field) || this.activeTransport !== 'cloud'
      || !this.host.authenticated || this.historySession !== this.host.sessionVersion || this.customMode
      || this.editingOriginal || this.panelEditSession || this.device.config.hiddenEndpointKeys?.includes(field.key)
      || this.endpointsByKey.get(field.key) !== field) return;
    const feedback = this.deviceUi.commandFeedback?.(this.logicalDeviceId, field.key);
    if (!feedback) return;
    const failed = feedback.phase === 'failed';
    const value = feedback.phase === 'accepted' ? feedback.target
      : failed ? feedback.actual : feedback.actual ?? feedback.target;
    const state = value ? '开' : '关';
    const result = failed ? (value === undefined ? '执行失败，状态未知' : '执行失败，返回' + state)
      : feedback.phase === 'accepted' ? '已接受，目标' + state : '指令成功，结果' + state;
    // A rejected or uncertain send can leave the previous command's feedback
    // in the port, including a later result for that earlier command.
    const previous = this.fieldErrors.has(field.key);
    return { value, label: previous ? '此前：' + result : result, failed, previous,
      accepted: feedback.phase === 'accepted' };
  }

  private panelSwitchTarget(widget: PageLayoutWidget, field: DeviceUiEndpoint) {
    if (widget.type !== 'switch' || variantOf(widget) === 'hold') return;
    return this.switchTarget(field);
  }

  get panelCards(): (PanelCard & { switchNotice?: string })[] {
    const widgets = this.widgets;
    const announced = new Set<string>();
    return widgets.flatMap(widget => {
      const field = this.endpoint(widget);
      let error = field ? this.fieldError(field) : '';
      // A slider and keyboard may bind the same property. Announce the
      // uncertainty only once, preferably on the originating card.
      if (field && this.fieldErrors.get(field.key) === UNKNOWN_COMMAND) {
        const source = this.commandNotices.get(field.key)?.widgetId;
        const owner = (source && widgets.find(w => w.widgetId === source && w.endpointKey === field.key))
          || widgets.find(w => w.endpointKey === field.key);
        if (widget !== owner) error = '';
      }

      if (!field) return [];
      const alarmInbox = this.offersAlarmInbox(field);
      const target = this.panelSwitchTarget(widget, field);
      const unknown = !!target && target.value === undefined;
      const presented = { ...widget, title: this.fieldTitle(widget, field) };
      let switchNotice: string | undefined;
      if (target) {
        // A slide uses the opposite label for its next action. Override only
        // the visible state, and only on this rendering of the saved widget.
        const variant = variantOf(widget);
        presented.options = { ...widget.options, ...(variant === 'toggle'
          ? { caption: target.label } : target.value ? { onText: target.label } : { offText: target.label }) };
        if (target.previous && error) error = '本次：' + error;
        if (target.failed && !target.previous) error = target.label;
        const hidden = (variant === 'tile' && widget.options?.showState === false)
          || (variant === 'slide' && widget.options?.showTitle === false);
        if (hidden && (!target.failed || target.previous) && !announced.has(field.key)) {
          announced.add(field.key);
          switchNotice = [presented.title || field.key, target.label + (target.accepted ? '（执行未确认）' : ''),
            '设备上报' + (field.value ? '开' : '关')].join(' · ');
        }
      }
      const available = !unknown && this.canControl && this.allowedEndpoint(field);
      return [{ widget: presented, field,
        ...(switchNotice ? { switchNotice } : {}),
        ...(alarmInbox ? { alarmInbox } : {}),
        value: target ? target.value : this.value(field), extras: this.extras(widget),
        history: this.history?.points(field.key),
        display: target?.label ?? this.display(field), draft: this.draft(field), error,
        disabled: !alarmInbox && !this.readOnly && (this.pending.has(field.key) || !available),
        controlScope: this.controlScope, controlAvailable: available }];
    });
  }

  // 附属读数 the device declares; read-only, so they never touch pending or drafts.
  private extras(widget: PageLayoutWidget): PanelCard['extras'] {
    return widget.extraKeys?.flatMap(key => {
      const field = this.endpointsByKey.get(key);

      return field ? [{ field, value: this.value(field) }] : [];
    });
  }

  onPanelAction(action: PanelAction): void {
    if (this.panelEditSession) return;
    const { field, value, rendered } = action;
    // The port can publish a new reading or reconnect before the panel repaints.
    // Never reinterpret the old button in the new session, or queue a second tap.
    if (rendered) {
      if (rendered.scope !== this.controlScope) return;
      if ((action.kind === 'toggle' || action.kind === 'invoke') && this.pending.has(field.key)) return;
      if (action.kind === 'toggle') {
        const current = this.endpointsByKey.get(field.key);
        if (!current) return;
        const widget = this.widgets.find(w => w.widgetId === action.widgetId && w.endpointKey === current.key);
        const target = widget && this.panelSwitchTarget(widget, current);
        const on = target ? target.value : this.value(current) === true;
        if (on === undefined || rendered.on !== on) return;
      }
    }

    // A Hold release belongs to the original command lifetime, not just a key
    // which a newly selected device or carrier happens to expose as well.
    if (action.hold && (action.hold.target.scope !== this.controlScope
      || action.hold.target.field.id !== field.id || action.hold.target.field.key !== field.key)) return;

    if (!this.allowedEndpoint(field)) return;

    const scope = action.hold?.target.scope ?? rendered?.scope;
    if (action.kind === 'invoke') void this.execute(field, action.widgetId, scope);

    else if (action.kind === 'commit') void this.commit(field, action.widgetId, scope);
    else if (action.kind === 'toggle' && typeof value === 'boolean') void this.send(field, value, scope, action.widgetId);
    else if (action.kind === 'range' && typeof value === 'number' && Number.isFinite(value)) void this.send(field, value, scope, action.widgetId);
    else if (action.kind === 'select' && typeof value === 'string') {
      const current = this.endpointsByKey.get(field.key);
      if (!this.canControl || !current || current.id !== field.id || current.role !== field.role
        || current.valueType !== 'text' || field.valueType !== 'text' || !this.allowedEndpoint(current)
        || !current.choices?.includes(value)) return;
      void this.send(current, value, scope, action.widgetId);
    }
    else if (action.kind === 'draft' && typeof value === 'string') {
      const current = this.endpointsByKey.get(field.key);
      if (!this.canControl || !current || current.id !== field.id || current.role !== field.role
        || current.valueType !== field.valueType || !this.allowedEndpoint(current)) return;
      this.drafts.set(field.key, value);
      this.setFieldError(field.key, '');
    }
  }

  // Read by the hosting DevicePage, which applies the effective theme.
  get layoutTheme() {
    return this.customPanel?.theme || this.layout?.style;
  }

  get stateLabel(): string {
    // A background account reconnect is not an active sync of the saved panel.
    if (this.snapshot.fromCache && this.showingSavedPanel && !this.refreshingPanel) {
      return '未连接 · 仅查看';
    }
    return this.readOnly ? `${this.connectionStateLabel} · 仅查看` : this.connectionStateLabel;
  }

  private get connectionStateLabel(): string {
    if (this.snapshot.accessInvalidated) return '暂时无法访问';
    if (this.connectionReady) {
      return { ble: '蓝牙已连接', lan: '局域网已连接', cloud: '云端已连接' }[this.activeTransport];
    }
    if (this.slowConnection) return '尚未连接';
    if (this.syncing) return '正在连接并同步';
    if (this.accountState === 'retrying') return '正在重连';
    if (this.accountState === 'connecting') return '正在连接';
    if (this.accountState === 'ready') return this.snapshot.stateFresh ? '连接未就绪' : '设备状态未同步';
    if (this.activeTransport === 'cloud' && this.accountState === 'idle'
      && this.device?.data?.cloudReachable === null) return '状态未知';
    return '离线';
  }

  get canControl(): boolean {
    return !this.readOnly && this.connectionReady;
  }

  get controlScope(): string {
    return JSON.stringify([this.logicalDeviceId, this.host.sessionVersion, this.commandGeneration,
      this.holdEpoch, this.snapshot.manifestFingerprint]);
  }

  protected get connectionReady(): boolean {
    // Both signals are scoped to the selected carrier by DeviceUiPort. Its
    // fresh snapshot already fences offline/lost cloud presence and stale
    // manifests. Inventory presence is only a hint, not LAN readiness or ACL.
    return !this.snapshot.fromCache && !this.snapshot.accessInvalidated
      && this.accountState === 'ready' && this.snapshot.manifestAccepted && this.snapshot.stateFresh && this.synchronized
      && this.connection?.signal.aborted === false && this.pageVisible && this.appActive;
  }

  get waitingForCapabilities(): boolean {
    return !this.snapshot.manifestAccepted && !this.snapshot.accessInvalidated && !this.slowConnection
      && !this.error && (this.storedCapabilitiesLoading || !!this.syncing);
  }

  get showingSavedPanel(): boolean {
    return !this.snapshot.accessInvalidated && !!(this.layout || this.customPanel)
      && !this.connectionReady && (!this.telemetryActive || !!this.snapshot.fromCache);
  }

  get refreshingPanel(): boolean {
    return !!this.syncing && !this.slowConnection && !this.error;
  }

  get offlineHint(): string {
    if (this.snapshot.accessInvalidated) return '请返回设备列表，检查登录状态和设备访问权限。';
    if (this.error && !['设备同步失败', '已保存的设备能力读取失败', CONSOLE_SYNC_ERROR, READY_TIMEOUT_MESSAGE].includes(this.error)) return this.error;
    if (this.showingSavedPanel && (this.previewFallback === 'opening' || this.previewFallback === 'last')) {
      return '正在显示上次同步的布局，仅供查看。';
    }
    if (this.showingSavedPanel && this.previewFallback === 'automatic') return '未能同步布局，暂用默认布局，仅供查看。';
    if (this.showingSavedPanel) return this.readOnly
      ? '当前面板仅供查看，设备状态可能已变化。'
      : '当前面板仅供查看，连接恢复后再操作。';
    if (this.activeTransport === 'ble') return '请确认蓝牙已打开，并将手机靠近设备。';
    return '请检查设备电源和网络，连接后会自动加载面板。';
  }

  private stopWaitingTimer(): void {
    if (this.waitingTimer !== undefined) clearTimeout(this.waitingTimer);
    this.waitingTimer = undefined;
  }

  value(field: DeviceUiEndpoint): DeviceUiValue | undefined {
    const liveValue = this.telemetryFields.get(field.key)?.value;
    return liveValue !== undefined ? liveValue : this.eventValues.has(field.key)
      ? this.eventValues.get(field.key) : field.value;
  }

  telemetryField(field: DeviceUiEndpoint): TelemetryFieldPresentation | undefined {
    return this.telemetryFields.get(field.key);
  }

  telemetryFreshness(field: TelemetryFieldPresentation): string {
    return telemetryFreshnessLabel(field);
  }

  get telemetrySummary(): string {
    const source = this.telemetrySnapshot?.source;
    return source ? `${telemetrySourceLabel(source)} · ${telemetryIntervalLabel(this.telemetryIntervalMs)}` : '';
  }

  display(field: DeviceUiEndpoint): string {
    const value = this.value(field);
    return typeof value === 'boolean' && field.valueType === 'boolean'
      ? capabilityBooleanLabel(this.device, { key: field.key, kind: field.manifestKind, type: field.manifestType }, value)
      : this.format(value);
  }

  fieldTitle(widget: PageLayoutWidget, field: DeviceUiEndpoint): string {
    // Preserve this page's existing raw-key legacy-title fallback, not a global migration.
    return capabilityDisplayName(this.device, { key: field.key, kind: field.manifestKind,
      type: field.manifestType, valueType: field.valueType }, widget.title === field.key ? undefined : widget.title);
  }

  get lastEventText(): string {
    if (!this.lastEvent) return '';

    return Object.entries(this.lastEvent.values)
      .map(([key, value]) => {
        const field = this.endpointsByKey.get(key);
        const name = capabilityDisplayName(this.device, { key, kind: field?.manifestKind, type: field?.manifestType });
        return `${name}: ${this.format(value)}`;
      })
      .join(', ');
  }

  private format(value?: DeviceUiValue): string {
    return formatValue(value);
  }

  unit(field: DeviceUiEndpoint): string {
    return field.unit ?? '';
  }

  inputType(field: DeviceUiEndpoint): 'number' | 'text' {
    return field.valueType === 'text' ? 'text' : 'number';
  }

  draft(field: DeviceUiEndpoint): string {
    const saved = this.drafts.get(field.key);

    if (saved !== undefined) return saved;

    const current = this.value(field);

    return typeof current === 'string' || typeof current === 'number'
      || typeof current === 'bigint'
      ? String(current)
      : '';
  }

  fieldError(field: DeviceUiEndpoint): string {
    const error = this.fieldErrors.get(field.key) ?? '';
    const notice = this.commandNotices.get(field.key);
    if (error !== UNKNOWN_COMMAND || !notice?.comparison || !this.canControl
      || notice.session !== this.host.sessionVersion || this.snapshot.stateRevision === null
      || !Number.isSafeInteger(this.snapshot.stateRevision) || this.snapshot.stateRevision <= notice.comparison.revision) return error;
    // State is the evidence. A draft, an event or an overriding telemetry
    // sample cannot establish agreement. Re-evaluate if the value changes.
    const current = this.endpointsByKey.get(field.key);
    return current && current.id === notice.id && current.valueType === notice.valueType
      && current.manifestType === notice.manifestType && current.role === 'property'
      && current.readable && this.allowedEndpoint(current) && current.value === notice.comparison.target
      && this.value(current) === current.value ? MATCHED_STATE : error;
  }

  async execute(field: DeviceUiEndpoint, widgetId?: string, scope?: string): Promise<void> {
    await this.send(field, field.valueType === 'null' ? null : true, scope, widgetId);
  }

  async commit(field: DeviceUiEndpoint, widgetId?: string, scope?: string): Promise<void> {
    const current = this.endpointsByKey.get(field.key);
    if (!this.canControl || !current || current.id !== field.id || current.role !== field.role
      || current.valueType !== field.valueType || !this.allowedEndpoint(current)) return;
    const raw = this.draft(current);
    const value = current.valueType === 'text' ? raw : numericDraft(current, raw);
    if (value === undefined) {
      this.setFieldError(field.key, '请输入有效数值');
      return;
    }
    if (current.choices?.length && (typeof value !== 'string' || !current.choices.includes(value))) {
      this.setFieldError(field.key, '请选择设备支持的选项');
      return;
    }
    await this.send(current, value, scope, widgetId);
  }

  retry(): void {
    if (this.snapshot.accessInvalidated || this.refreshingPanel) return;
    // Retire only the pending observation. Never retry a command or tear down
    // an established route merely because a replacement is slow.
    this.syncAbort?.abort();
    this.syncAbort = undefined;
    this.syncing = undefined;
    this.storedReadEpoch++;
    this.storedCapabilitiesLoading = false;
    this.consoleConflict = false;
    if (cloudConsole(this.device)) { this.consoleRevision = undefined; this.consoleSession = undefined; }
    this.layoutLoadKey = '';

    this.resetBleReconnect();

    if (this.snapshot.manifestAccepted) this.applySnapshot(this.snapshot);

    void this.synchronize();
  }

  async updateLayout(): Promise<void> {
    if (!this.logicalDeviceId || !this.storedLayout || !this.layoutStale || this.layoutUpdating || !this.canEdit || this.consoleConflict) return;

    const session = this.host.sessionVersion, device = this.device, id = this.logicalDeviceId;
    const retired = () => this.destroyed || this.snapshot.accessInvalidated || session !== this.host.sessionVersion
      || this.device !== device || id !== this.logicalDeviceId;
    this.layoutUpdating = true;
    this.error = '';

    try {
      const candidate = migratePageLayout(this.storedLayout.layout, this.snapshot);
      let record: DeviceV2PageLayoutRecord;

      if (cloudConsole(this.device)) {
        if (this.consoleRevision === undefined || this.consoleSession !== this.host.sessionVersion || this.consoleDevice !== this.device) {
          throw new Error('请重新读取控制台后确认。');
        }
        const source = await this.consoles.save(id, { layout: candidate }, this.consoleRevision);

        if (retired()) return;

        installConsole(this.device, source);
        this.consoleRevision = source.revision;

        record = consoleLayout(source)!;
      } else {
        record = await this.pageLayouts.saveCandidate(this.logicalDeviceId, candidate, this.snapshot.endpoints, this.storedLayout.revision);
      }

      if (!retired()) this.applyStoredLayout(record, this.snapshot);
    } catch (error) {
      if (retired()) return;
      if (consoleWriteConflict(error)) {
        this.consoleConflict = true;
        this.error = '界面已在其他位置更新，请重新读取后确认。';
      } else if (this.errorCode(error) === 'DEVICE_V2_PAGE_LAYOUT_CONFLICT') {
        this.layoutLoadKey = '';

        this.applySnapshot(this.snapshot);
      } else {
        this.error = this.messageOf(error, '页面布局更新失败');
      }
    } finally {
      this.layoutUpdating = false;

      this.requestRender();
    }
  }

  private clearOriginal(): void {
    this.resetOriginalRead();
    this.themeSaveFailed = false;
    this.openingLayout = undefined;
    this.legacyRecord = undefined;
    this.pendingOriginal = undefined;
    this.savedCanvas = undefined;
    this.linkedSession = undefined;
    this.hasOriginal = this.creatingOriginal = this.editingOriginal = false;
    this.nativeOriginal = undefined;
  }

  private bindDevice(): void {
    const nextId = this.device?.deviceName || this.device?.id || '';

    if (nextId === this.logicalDeviceId) {
      this.reconcileConsoleTimer();
      return;
    }

    this.cancelSynchronization();
    this.releaseTelemetry();
    this.cancelBleReconnect();

    this.bleReconnectNeeded = false;
    this.directConnectAllowed = true;
    this.bleAdapterEnabled = null;
    this.logicalDeviceId = nextId;
    this.history = nextId ? new EndpointHistory() : undefined;
    this.historySession = nextId ? this.host.sessionVersion : undefined;
    this.accountState = 'idle';
    this.activeTransport = 'cloud';
    this.snapshot = emptySnapshot();
    this.reconcileConsoleTimer();
    this.layout = undefined;
    this.layoutStale = undefined;
    this.layoutUpdating = false;
    this.storedLayout = undefined;
    this.previewFallback = undefined;
    this.consoleRevision = undefined;
    this.consoleConflict = false;
    this.consoleSession = undefined;
    this.consoleDevice = undefined;
    this.panelLayoutReady = false;
    this.panelEditSession = undefined;
    this.storedCapabilitiesLoading = false;
    this.storedReadEpoch++;
    this.layoutError = '';
    this.layoutLoadKey = '';
    this.layoutEpoch += 1;

    this.endpointsByKey.clear();

    this.lastEvent = undefined;

    this.eventValues.clear();

    this.error = '';
    this.telemetryError = '';
    this.pending = new Set<string>();

    this.queued.clear();
    this.drafts.clear();
    this.fieldErrors.clear();
    this.deviceSubscriptions.unsubscribe();

    this.deviceSubscriptions = new Subscription();
    this.cloudAccountReady = undefined;

    this.clearOriginal();
    this.useModern = this.legacyThemes?.readNative(nextId) !== 'legacy';
    this.creatingOriginal = !this.useModern;
    if (!nextId) return;
    // Token renewal in the same session is not an account change.
    this.deviceSubscriptions.add(this.host.sessionChanges?.subscribe(() => {
      if (this.host.authenticated && this.historySession === this.host.sessionVersion) return;
      this.feedbackWatch?.unsubscribe();
      this.debugOpen = false;
      this.requestRender();
      if (this.previews && cloudConsole(this.device)
        && (this.previewFallback === 'opening' || this.previewFallback === 'last')) {
        this.applySnapshot({ ...emptySnapshot(), accessInvalidated: true });
      }
    }));
    if (this.host.authenticated && !this.device.config.isShared && this.legacyImports) {
      const session = this.host.sessionVersion;
      this.linkedSession = session;
      this.deviceSubscriptions.add(this.legacyImports.linkedLayout(nextId, summary => {
        // The directory can supply a title but never an editable board.
        if (!this.host.authenticated || session !== this.host.sessionVersion || this.snapshot.accessInvalidated
            || summary.logicalDeviceId !== this.logicalDeviceId || this.editingOriginal || this.panelEditSession) return;
        this.openingLayout = { title: summary.snapshot.displayName || this.device.config.customName || '旧设备',
          modern: this.legacyThemes?.read(summary) === 'modern' };
        this.requestRender();
      }).subscribe(record => {
        if (this.openingLayout) {
          this.openingLayout = undefined;
          this.requestRender();
        }
        const next = this.host.authenticated && session === this.host.sessionVersion && !this.snapshot.accessInvalidated
          ? record : undefined;
        // Unrelated directory refreshes must not retire an in-progress native edit.
        if (!next && !this.legacyRecord) return;
        if (next && next.sourceCollection === this.legacyRecord?.sourceCollection
          && next.sourceId === this.legacyRecord.sourceId && next.logicalDeviceId === this.legacyRecord.logicalDeviceId
          && next.previewOnly === this.legacyRecord.previewOnly
          && !!next.snapshot.disabled === !!this.legacyRecord.snapshot.disabled) {
          if ((this.hasOriginal || (!hasLegacyLayout(next) && !hasLegacyLayout(this.legacyRecord)))
            && JSON.stringify(next.snapshot.layout) === JSON.stringify(this.legacyRecord.snapshot.layout)) {
            // The latest detail may also have reverted to the editor's baseline.
            if (this.pendingOriginal) { this.pendingOriginal = undefined; this.requestRender(); }
            return;
          }
          // Replacing the record resets the editor. Hold only the newest detail
          // for this live binding, never a revocation, preview or reassignment.
          if (this.editingOriginal && this.mayEditLinkedDevice) {
            this.pendingOriginal = next;
            this.requestRender();
            return;
          }
        } else {
          // Retire the old attempt even if the same preview is later linked again.
          this.resetOriginalRead();
        }
        this.installLinkedLayout(next);
      }));
    }

    this.deviceSubscriptions.add(this.device.subject.subscribe(event => {
      if (event.key === 'hiddenEndpointKeys') {
        this.device.config.hiddenEndpointKeys = [...event.value];
      }

      if (event.key === 'hiddenEndpointKeys' || event.key === 'loaded') {
        this.refreshTelemetry();
        this.requestRender();
      }
    }));

    try {
      this.deviceSubscriptions.add(this.deviceUi.watchConnection(nextId).subscribe(state => {
        if (this.accountState === 'ready' && state !== 'ready') {
          this.liveDebugState = false;
          this.holdEpoch += 1;
          this.retireCommandRoute();
        }
        this.accountState = state;

        this.requestRender();

        if (state === 'ready') {
          if (this.pageVisible) void this.synchronize();

          this.refreshTelemetry();
        } else if (this.telemetry || this.telemetryOpening) {
          this.releaseTelemetry();
        }
      }));

      this.deviceSubscriptions.add(this.deviceUi.watchConnectivity(nextId).subscribe(
        connectivity => {
          this.cloudAccountReady = connectivity.cloudSessionState === 'ready';
          // Ready -> ready carrier changes do not emit watchConnection again.
          // Retire the old stream before accepting a new source or its samples.
          const carrier = connectivity.activeTransport;
          if (this.activeTransport !== carrier) {
            this.holdEpoch += 1;
            this.retireCommandRoute();
            this.activeTransport = carrier;
            this.observeCommandFeedback();
            this.releaseTelemetry();
            this.refreshTelemetry();
            this.requestRender();
          }
          this.updateBleReconnect(connectivity);
        },
      ));

      this.deviceSubscriptions.add(this.deviceUi.watchState(nextId).subscribe({
        next: snapshot => {
          this.liveDebugState = snapshot.stateFresh && !snapshot.fromCache;
          this.applySnapshot(snapshot);
          if (!this.liveDebugState) this.requestRender();
        },
        error: error => {
          this.liveDebugState = false;
          this.error = this.messageOf(error, '设备状态读取失败');

          this.requestRender();
        },
      }));

      this.deviceSubscriptions.add(this.deviceUi.watchEvents(nextId).subscribe(
        event => {
          if (this.snapshot.accessInvalidated) return;
          this.lastEvent = event;

          // Every event is an occurrence of its own, so each one is kept.
          for (const [key, value] of Object.entries(event.values)) {
            this.eventValues.set(key, value);
            this.history?.record(key, value, false);
          }

          this.requestRender();
        },
      ));

      if (this.pageVisible) void this.synchronize();
    } catch (error) {
      this.error = this.messageOf(error, '设备标识无效');

      this.requestRender();
    }
  }

  private applySnapshot(snapshot: DeviceUiSnapshot): void {
    // An old connection or poll cannot reinstate a revoked console. A fresh
    // page binding must establish its own access and transport.
    if (this.snapshot.accessInvalidated) return;
    if (snapshot.accessInvalidated) {
      // Revocation is different from losing a connection. Purge stale content,
      // including custom HTML, editor drafts and in-flight layout requests.
      this.snapshot = snapshot;
      this.clearOriginal();
      this.reconcileConsoleTimer();
      this.cancelSynchronization();
      this.cancelBleReconnect();
      this.releaseTelemetry();
      this.layoutEpoch++;
      this.layoutLoadKey = '';
      this.previews?.forget(this.logicalDeviceId);
      this.previewFallback = undefined;
      this.layout = this.storedLayout = this.layoutStale = undefined;
      this.layoutUpdating = false;
      this.panelLayoutReady = false;
      this.consoleRevision = this.consoleSession = undefined;
      this.consoleDevice = undefined;
      this.endpointsByKey.clear();
      this.drafts.clear();
      this.fieldErrors.clear();
      this.lastEvent = undefined;
      this.error = this.layoutError = this.telemetryError = '';
      if (this.panelEditSession) {
        this.panelEditSession = undefined;
        this.panelEditChanged.emit();
      }
      this.requestRender();
      return;
    }
    if (snapshot.fromCache && this.snapshot.stateFresh && this.snapshot.manifestAccepted) return;
    if (this.snapshot.stateFresh && !snapshot.stateFresh) this.holdEpoch += 1;
    if (this.snapshot.manifestFingerprint !== snapshot.manifestFingerprint) {
      this.retireCommands();
      this.history?.reset();
    }
    if (this.previewFallback === 'opening' && (!snapshot.manifestAccepted || !snapshot.manifestFingerprint)) {
      this.previewFallback = undefined;
      this.layout = undefined;
    }
    if (!snapshot.manifestAccepted && this.layout) {
      // Keep the last verified panel visible while the connection resynchronizes.
      // Its fields remain read-only until a fresh manifest and state arrive.
      snapshot = { ...snapshot, stateFresh: false, endpoints: this.snapshot.endpoints };
    }

    this.snapshot = snapshot;

    for (const endpoint of snapshot.endpoints) this.history?.record(endpoint.key, endpoint.value, true);

    this.endpointsByKey = new Map(snapshot.endpoints.map(endpoint => [endpoint.key, endpoint]));

    this.requestRender();

    if (!snapshot.manifestAccepted || !snapshot.manifestFingerprint) {
      this.layoutLoadKey = '';

      this.refreshTelemetry();

      return;
    }

    try {
      // Only an already verified, same-session owner layout may appear before
      // the first GET. Persistent drawings still require a temporary failure.
      let preview: PageLayout | undefined;
      if (!snapshot.stateFresh && !this.panelLayoutReady && !this.storedLayout) {
        if (this.previewFallback === 'last') {
          preview = this.previews?.display(this.device, this.host, snapshot);
        } else if (this.previewFallback !== 'automatic' && cloudConsole(this.device)) {
          preview = this.previews?.read(this.device, this.host, snapshot)?.layout;
          if (preview) this.previewFallback = 'opening';
        }
      }
      if (preview) {
        this.layout = preview;
      } else if (this.storedLayout?.layout.widgets.length) {
        this.layout = this.storedLayout.manifestFingerprint === snapshot.manifestFingerprint
          ? parsePageLayout(this.storedLayout.layout, snapshot.endpoints)
          : migratePageLayout(this.storedLayout.layout, snapshot);
      } else {
        if (this.previewFallback === 'last') this.previewFallback = 'automatic';
        else if (this.previewFallback === 'opening') this.previewFallback = undefined;
        this.layout = {
          ...generateAutomaticPageLayout(snapshot, this.storedLayout?.layout.style ?? 'natural',
            this.device.config.hiddenEndpointKeys),
          revision: this.storedLayout?.revision ?? 1,
        };
      }

      this.clearLayoutError();
    } catch (error) {
      this.layout = undefined;
      this.layoutError = this.error = this.messageOf(error, '页面布局生成失败');
    }

    const loadKey = `${this.logicalDeviceId}\0${snapshot.manifestFingerprint}`;

    if (this.layoutLoadKey !== loadKey) {
      this.layoutLoadKey = loadKey;
      const epoch = ++this.layoutEpoch;

      void this.loadLayout(this.logicalDeviceId, snapshot, loadKey, epoch);
    }

    this.refreshTelemetry();
  }

  private async loadLayout(
    logicalDeviceId: string,
    snapshot: DeviceUiSnapshot,
    loadKey: string,
    epoch: number,
  ): Promise<void> {
    let validatingRecord = false;
    const session = this.host.sessionVersion;
    const device = this.device;
    const current = () => !this.destroyed && !this.snapshot.accessInvalidated && session === this.host.sessionVersion
      && this.device === device && this.layoutRequestIsCurrent(logicalDeviceId, loadKey, epoch);

    try {
      const source = cloudConsole(this.device) ? await this.consoles.get(logicalDeviceId) : undefined;

      if (!current()) return;
      if (source) {
        if (this.olderConsole(source.revision)) return;
        installConsole(this.device, source); this.consoleRevision = source.revision;
        this.consoleSession = session; this.consoleDevice = device;
      }

      const record = source ? consoleLayout(source) : await this.pageLayouts.get(logicalDeviceId);

      if (!current()) return;

      // The live schema may have replaced an invalid preview with the same hash.
      validatingRecord = !!record;

      this.applyStoredLayout(record ?? undefined, this.snapshot);
      if (this.error === CONSOLE_SYNC_ERROR) this.error = '';
    } catch (error) {
      if (current()) {
        if (cloudConsole(device) && this.retireDeniedConsole(error)) return;
        if (!validatingRecord) this.previewUnavailableConsole(error);
        this.error = this.messageOf(error, CONSOLE_SYNC_ERROR);

        if (validatingRecord) this.layoutError = this.error;
      }
    } finally {
      this.requestRender();
    }
  }

  private olderConsole(revision: number): boolean {
    const installed = installedConsoleRevision(this.device);
    if (this.consoleRevision !== undefined) {
      return revision < this.consoleRevision || (installed !== undefined && revision < installed);
    }
    const preview = this.previews?.read(this.device, this.host, this.snapshot);
    if (preview && revision < preview.revision && !this.snapshot.stateFresh) {
      this.layout = preview.layout;
      this.previewFallback = 'last';
    }
    return (installed !== undefined && revision < installed) || (!!preview && revision < preview.revision);
  }

  private previewUnavailableConsole(error: unknown): void {
    if (this.panelLayoutReady || !cloudConsole(this.device) || this.customMode
      || this.snapshot.accessInvalidated || !this.snapshot.manifestAccepted) return;
    const failure = error as { status?: number; httpStatus?: number; name?: string };
    const status = failure?.httpStatus ?? failure?.status;
    // No authorization, session, edit revision or write state comes from a preview.
    const temporary = [0, 408, 429, 500, 502, 503, 504].includes(status ?? -1) || failure?.name === 'TimeoutError';
    const saved = temporary && !this.snapshot.stateFresh
      ? this.previews?.display(this.device, this.host, this.snapshot) : undefined;
    if (saved) {
      this.layout = saved;
    } else if (this.previewFallback === 'last' || this.previewFallback === 'opening') {
      this.layout = generateAutomaticPageLayout(this.snapshot, 'natural', this.device.config.hiddenEndpointKeys);
    }
    this.previewFallback = saved ? 'last' : 'automatic';
  }

  private retireDeniedConsole(error: unknown): boolean {
    const failure = error as { httpStatus?: number; status?: number; code?: string };
    const status = failure?.httpStatus ?? failure?.status;
    if (status !== 401 && status !== 403 && status !== 410 && !(status === 404 &&
      ['DEVICE_NOT_FOUND', 'DEVICE_V2_DEVICE_NOT_FOUND'].includes(failure.code ?? ''))) return false;
    if (this.device.config.isShared) {
      this.device.data.canCommand = false;
      this.device.config.canEditConsole = false;
    }
    this.applySnapshot({ ...emptySnapshot(), accessInvalidated: true });
    return true;
  }

  private reconcileConsoleTimer(): void {
    if (this.destroyed || this.snapshot.accessInvalidated || !this.pageVisible || !this.appActive || !this.logicalDeviceId || !cloudConsole(this.device)) {
      clearInterval(this.consoleTimer);
      this.consoleTimer = undefined;
    } else if (!this.consoleTimer) {
      this.consoleTimer = setInterval(() => void this.refreshConsole(), 4000);
    }
  }

  private async refreshConsole(): Promise<void> {
    if (this.destroyed || this.snapshot.accessInvalidated || !this.pageVisible || !this.appActive || !cloudConsole(this.device) || this.consoleRefreshing || this.consoleConflict) return;

    const id = this.logicalDeviceId;

    if (!id) return;

    const session = this.host.sessionVersion;
    const device = this.device;

    this.consoleRefreshing = true;

    try {
      const source = await this.consoles.get(id);

      if (this.destroyed || this.snapshot.accessInvalidated || session !== this.host.sessionVersion || id !== this.logicalDeviceId || this.device !== device) return;
      if (this.olderConsole(source.revision)) return;

      installConsole(this.device, source);
      this.consoleSession = session; this.consoleDevice = device;

      if (source.revision !== this.consoleRevision && this.snapshot.manifestAccepted) {
        this.consoleRevision = source.revision;

        this.applyStoredLayout(consoleLayout(source) ?? undefined, this.snapshot);
      }
      if (this.error === CONSOLE_SYNC_ERROR) this.error = '';
    } catch (error) {
      if (this.destroyed || this.snapshot.accessInvalidated || this.device !== device || session !== this.host.sessionVersion || id !== this.logicalDeviceId) return;
      if (this.retireDeniedConsole(error)) return;
      this.previewUnavailableConsole(error);

      if (this.device.config.isShared) {
        this.device.data.canCommand = false;
        this.device.config.canEditConsole = false;
      }

      // A periodic read also fails when the gateway is unreachable. Denials
      // already retired the panel above. Keep any more specific action warning.
      if (!this.error) this.error = this.messageOf(error, CONSOLE_SYNC_ERROR);
    } finally { this.consoleRefreshing = false; this.requestRender(); }
  }

  private applyStoredLayout(record: DeviceV2PageLayoutRecord | undefined, snapshot: DeviceUiSnapshot): void {
    this.panelLayoutReady = true;
    this.previewFallback = undefined;
    this.storedLayout = record;

    if (!record || !record.layout.widgets.length) {
      this.layout = {
        ...generateAutomaticPageLayout(snapshot, record?.layout.style ?? 'natural', this.device.config.hiddenEndpointKeys),
        revision: record?.revision ?? 1,
      };

      this.layoutStale = undefined;
    } else if (record.manifestFingerprint === snapshot.manifestFingerprint) {
      this.layout = parsePageLayout(record.layout, snapshot.endpoints);
      this.layoutStale = undefined;
    } else {
      this.layoutStale = diffPageLayout(record.layout, snapshot.endpoints);
      this.layout = migratePageLayout(record.layout, snapshot);
    }

    if (this.consoleRevision !== undefined && this.consoleSession === this.host.sessionVersion && this.consoleDevice === this.device) {
      this.previews?.remember(this.device, this.host, snapshot, this.consoleRevision, record?.layout);
    }
    this.clearLayoutError();
    this.refreshTelemetry();
    this.requestRender();
  }

  private refreshTelemetry(): void {
    if (this.panelEditSession) { this.releaseTelemetry(); return; }
    if (this.accountState !== 'ready') {
      if (this.telemetry || this.telemetryOpening) this.releaseTelemetry();

      return;
    }

    const configuration = this.telemetryConfiguration();

    if (!configuration) {
      this.releaseTelemetry();

      return;
    }
    const key = `${this.logicalDeviceId}\0${this.snapshot.manifestFingerprint}\0${this.activeTransport}\0`
      + `${configuration.intervalMs}\0${configuration.endpointKeys.join('\0')}`;

    if (key !== this.telemetryKey) {
      this.releaseTelemetry();

      this.telemetryKey = key;
    }

    if (this.telemetry) {
      void this.telemetry.setVisible(this.pageVisible && this.appActive).catch(error => {
        if (this.telemetryKey === key) this.setTelemetryError(error);
      });

      return;
    }

    if (!this.pageVisible || !this.appActive || this.telemetryOpening) return;

    const epoch = this.telemetryEpoch;

    this.telemetryOpening = true;

    void this.deviceUi.openTelemetry(
      this.logicalDeviceId,
      configuration.endpointKeys,
      configuration.intervalMs,
    ).then(lease => {
      if (this.destroyed || !this.pageVisible || !this.appActive || this.telemetryEpoch !== epoch
        || this.telemetryKey !== key) {
        if (this.telemetryEpoch === epoch && this.telemetryKey === key) {
          this.telemetryOpening = false;
        }

        void lease.close().catch(() => undefined);

        return;
      }

      this.telemetryOpening = false;
      this.telemetry = lease;

      this.telemetryDetach = lease.subscribe(snapshot => {
        if (this.destroyed || !this.pageVisible || !this.appActive || this.telemetry !== lease
          || this.telemetryEpoch !== epoch || this.telemetryKey !== key) return;
        this.telemetryActive = snapshot.active;
        this.telemetryIntervalMs = snapshot.effectiveIntervalMs;
        const newSample = snapshot.sampleSequence !== undefined && (snapshot.epoch !== this.telemetrySnapshot?.epoch
          || snapshot.streamId !== this.telemetrySnapshot?.streamId
          || snapshot.sampleSequence !== this.telemetrySnapshot?.sampleSequence);
        this.telemetrySnapshot = snapshot;
        this.telemetryPresentation.update(snapshot);
        this.refreshTelemetryPresentation();
        this.reconcileTelemetryClock();
        if (newSample) {
          for (const [key, value] of Object.entries(snapshot.values)) this.history?.record(key, value, false);
        }
        this.telemetryError = '';

        this.requestRender();
      });
    }).catch(error => {
      if (this.telemetryEpoch === epoch && this.telemetryKey === key) {
        this.telemetryOpening = false;

        this.setTelemetryError(error);
      }
    });
  }

  private telemetryConfiguration(): { endpointKeys: string[]; intervalMs: number } | undefined {
    if (!this.logicalDeviceId || this.snapshot.fromCache || !this.snapshot.manifestAccepted || (!this.layout && !this.customPanel)) return undefined;

    const fields = new Map<string, DeviceUiEndpoint>();

    // Extra readings stream like the card's own field.
    for (const key of this.widgets.flatMap(widget => [widget.endpointKey, ...widget.extraKeys ?? []])) {
      const field = this.endpointsByKey.get(key);

      if (field?.role === 'property' && field.readable && !field.writable
        && field.telemetryMinimumIntervalMs) {
        fields.set(field.key, field);
      }
    }

    if (!fields.size) return undefined;

    return {
      endpointKeys: [...fields.keys()],
      intervalMs: Math.max(
        1000,
        ...[...fields.values()].map(field => field.telemetryMinimumIntervalMs!),
      ),
    };
  }

  private releaseTelemetry(): void {
    if (this.telemetry || this.telemetryOpening || this.telemetryKey) this.history?.reset();
    this.telemetryEpoch += 1;
    this.telemetryOpening = false;
    this.telemetryKey = '';

    this.telemetryDetach?.();

    this.telemetryDetach = undefined;

    const lease = this.telemetry;

    this.telemetry = undefined;
    this.telemetryActive = false;
    this.telemetryIntervalMs = 0;
    this.clearTelemetryPresentation();
    if (lease) void lease.close().catch(() => undefined);
  }

  private refreshTelemetryPresentation(): void {
    const now = performance.now();
    this.telemetryFields = new Map((this.telemetrySnapshot ? this.telemetryConfiguration()?.endpointKeys ?? [] : [])
      .map(key => [key, this.telemetryPresentation.field(key, now)]));
  }

  private reconcileTelemetryClock(): void {
    const enabled = this.telemetryActive && this.pageVisible && this.appActive && !this.destroyed;
    if (!enabled) {
      clearInterval(this.telemetryClockTimer);
      this.telemetryClockTimer = undefined;
    } else if (!this.telemetryClockTimer) {
      this.telemetryClockTimer = setInterval(() => {
        this.refreshTelemetryPresentation();
        this.requestRender();
      }, 1000);
    }
  }

  private clearTelemetryPresentation(): void {
    this.telemetryActive = false;
    this.telemetryIntervalMs = 0;
    clearInterval(this.telemetryClockTimer);
    this.telemetryClockTimer = undefined;
    this.telemetrySnapshot = undefined;
    this.telemetryPresentation.reset();
    this.telemetryFields.clear();
  }

  private setTelemetryError(error: unknown): void {
    this.telemetryError = this.messageOf(error, '实时数据暂不可用');
    this.telemetryActive = false;
    this.clearTelemetryPresentation();
    this.requestRender();
  }

  private layoutRequestIsCurrent(
    logicalDeviceId: string,
    loadKey: string,
    epoch: number,
  ): boolean {
    return this.logicalDeviceId === logicalDeviceId
      && this.layoutLoadKey === loadKey
      && this.layoutEpoch === epoch;
  }

  private async loadStoredCapabilities(logicalDeviceId: string): Promise<void> {
    if (this.storedCapabilitiesLoading || (this.snapshot.manifestAccepted && !this.snapshot.fromCache)
      || !cloudConsole(this.device) || this.device.config.isShared) return;

    const session = this.host.sessionVersion;

    const readEpoch = ++this.storedReadEpoch;
    this.storedCapabilitiesLoading = true;

    this.requestRender();

    try {
      const snapshot = await this.deviceUi.readStoredSnapshot(logicalDeviceId);

      if (readEpoch !== this.storedReadEpoch || this.destroyed || session !== this.host.sessionVersion || logicalDeviceId !== this.logicalDeviceId) return;
      if (snapshot && !this.snapshot.manifestAccepted) this.applySnapshot(snapshot);
    } catch (error) {
      if (readEpoch === this.storedReadEpoch && !this.destroyed && session === this.host.sessionVersion && logicalDeviceId === this.logicalDeviceId
        && !this.snapshot.manifestAccepted) {
        this.error = this.messageOf(error, '已保存的设备能力读取失败');
      }
    } finally {
      if (!this.destroyed && readEpoch === this.storedReadEpoch && logicalDeviceId === this.logicalDeviceId) {
        this.storedCapabilitiesLoading = false;

        this.requestRender();
      }
    }
  }

  private observeCommandFeedback(): void {
    this.feedbackWatch?.unsubscribe();
    if (!this.synchronized || this.activeTransport !== 'cloud' || !this.host.authenticated
      || this.historySession !== this.host.sessionVersion) return;
    this.feedbackWatch = this.deviceUi.watchCommandFeedback?.(this.logicalDeviceId).subscribe(() => this.requestRender());
    this.deviceSubscriptions.add(this.feedbackWatch);
  }

  private synchronize(): Promise<void> {
    const logicalDeviceId = this.logicalDeviceId;

    if (!logicalDeviceId || this.snapshot.accessInvalidated || this.destroyed || !this.pageVisible || !this.appActive) {
      return Promise.resolve();
    }

    if (this.syncing) return this.syncing;

    this.stopWaitingTimer();
    this.slowConnection = false;
    this.waitingTimer = setTimeout(() => {
      this.waitingTimer = undefined;
      if (!this.connectionReady && (this.syncing || this.storedCapabilitiesLoading)) {
        this.slowConnection = true;
        this.requestRender();
      }
    }, 4000);
    void this.loadStoredCapabilities(logicalDeviceId);

    // Refresh through the existing connection group. The ready scope owns
    // StateInterest until its replacement succeeds; a BLE scan must not
    // tear down working Cloud observation or briefly disable the page.
    if (this.connection?.signal.aborted) this.synchronized = false;

    this.error = '';

    const controller = new AbortController();

    this.syncAbort = controller;

    const connection = this.deviceUi.openConnection(logicalDeviceId, controller.signal);

    void connection.closed.then(() => {
      if (this.connection !== connection) return;

      this.holdEpoch += 1;
      this.retireCommandRoute();
      this.synchronized = false;
      this.feedbackWatch?.unsubscribe();
      this.liveDebugState = false;

      this.requestRender();
    });

    const task = connection.ready
      .then(() => {
        if (this.syncAbort !== controller || connection.signal.aborted) return;

        const previous = this.connection;

        if (previous && previous !== connection) this.retireCommands(true);
        this.connection = connection;
        this.synchronized = true;
        this.observeCommandFeedback();
        this.slowConnection = false;

        previous?.close();
      })
      .catch((error) => {
        if (this.syncAbort === controller && !controller.signal.aborted
          && !this.destroyed && this.pageVisible && this.appActive && this.logicalDeviceId === logicalDeviceId) {
          if (!this.synchronized) this.error = this.messageOf(error, '设备同步失败');

          this.requestRender();
        }
      })
      .finally(() => {
        if (this.syncAbort !== controller) return;

        this.syncAbort = undefined;
        this.syncing = undefined;

        this.scheduleBleReconnect();
        this.requestRender();
      });

    this.syncing = task;

    return task;
  }

  private clearLayoutError(): void {
    if (this.error === this.layoutError) this.error = '';

    this.layoutError = '';
  }

  private cancelSynchronization(): void {
    this.feedbackWatch?.unsubscribe();
    if (this.debugOpen) this.requestRender();
    this.debugOpen = false;
    this.liveDebugState = false;
    this.stopWaitingTimer();
    this.slowConnection = false;
    this.storedReadEpoch++;
    this.storedCapabilitiesLoading = false;
    this.synchronized = false;
    this.retireCommands();
    this.history?.reset();
    this.eventValues.clear();

    const controller = this.syncAbort;

    this.syncAbort = undefined;
    this.syncing = undefined;

    controller?.abort();
    this.connection?.close();

    this.connection = undefined;
  }

  private retireCommandRoute(): void {
    // A synchronous disconnect can beat the pending rejection. Keep only
    // permission to display a generic warning, never compare a new route's
    // readings or send the old queue through it.
    for (const notice of this.commandNotices.values()) {
      notice.routeRetired = true;
      notice.comparison = undefined;
    }
  }

  private retireCommands(replacingConnection = false): void {
    this.commandGeneration += 1;
    if (replacingConnection) this.retireCommandRoute();
    else this.commandNotices.clear();
    for (const cancel of this.commandTimings.values()) cancel();
    this.commandTimings.clear();
    this.queued.clear();
    this.pending = new Set<string>();
  }

  private setPageVisible(visible: boolean): void {
    if (this.pageVisible === visible) return;

    this.pageVisible = visible;
    if (!visible) this.clearTelemetryPresentation();
    if (!this.initialized || this.destroyed) return;
    this.reconcileConsoleTimer();

    if (visible) {
      this.resetBleReconnect();
      void this.synchronize();
    } else {
      this.cancelSynchronization();
      this.cancelBleReconnect();
    }

    this.refreshTelemetry();
  }

  private updateBleReconnect(connectivity: DeviceUiConnectivitySnapshot): void {
    const adapterBecameEnabled = connectivity.bleAdapterEnabled === true
      && this.bleAdapterEnabled !== true;

    const directBecameAllowed = connectivity.directConnectAllowed
      && !this.directConnectAllowed;

    this.directConnectAllowed = connectivity.directConnectAllowed;
    this.bleAdapterEnabled = connectivity.bleAdapterEnabled;

    if (connectivity.bleState === 'ready') {
      this.bleReconnectNeeded = false;

      this.resetBleReconnect();

      return;
    }

    this.bleReconnectNeeded = connectivity.directConnectAllowed
      && connectivity.bleAccess !== false
      && (connectivity.bleState === 'stopped' || connectivity.bleState === 'nearby');

    if (!this.bleReconnectNeeded || connectivity.bleAdapterEnabled === false) {
      this.cancelBleReconnect(false);

      return;
    }

    if (adapterBecameEnabled || directBecameAllowed) this.cancelBleReconnect();

    this.scheduleBleReconnect();
  }

  private scheduleBleReconnect(): void {
    if (!this.bleReconnectNeeded || this.destroyed || !this.pageVisible || !this.appActive
      || this.bleAdapterEnabled === false || !this.logicalDeviceId
      || this.syncing || this.bleReconnectTimer
      || this.bleReconnectAttempt >= BLE_FOREGROUND_RECONNECT_DELAYS_MS.length) return;

    const delay = BLE_FOREGROUND_RECONNECT_DELAYS_MS[this.bleReconnectAttempt];

    this.bleReconnectTimer = setTimeout(() => {
      this.bleReconnectTimer = undefined;

      if (!this.bleReconnectNeeded || this.destroyed || !this.pageVisible || !this.appActive) return;

      this.bleReconnectAttempt += 1;

      void this.synchronize();
    }, delay);
  }

  private resetBleReconnect(): void {
    this.cancelBleReconnect();

    if (this.bleReconnectNeeded) this.scheduleBleReconnect();
  }

  private cancelBleReconnect(resetAttempt = true): void {
    if (this.bleReconnectTimer) clearTimeout(this.bleReconnectTimer);

    this.bleReconnectTimer = undefined;

    if (resetAttempt) this.bleReconnectAttempt = 0;
  }

  async send(field: DeviceUiEndpoint, value: unknown, controlScope?: string, widgetId?: string): Promise<void> {
    return this.sendTimed(field, value, controlScope, undefined, widgetId);
  }

  private async sendTimed(field: DeviceUiEndpoint, value: unknown, controlScope?: string, queuedTiming?: ClientTimingTrace, widgetId?: string): Promise<void> {
    const current = this.endpointsByKey.get(field.key);
    if (this.panelEditSession || controlScope !== undefined && controlScope !== this.controlScope
      || !this.allowedEndpoint(field) || !this.logicalDeviceId || !this.canControl
      || !current || !this.allowedEndpoint(current) || current.id !== field.id
      || current.valueType !== field.valueType || current.role !== field.role) {
      queuedTiming?.finish('cancelled', { queueMs: queuedTiming.elapsed() });
      if (queuedTiming) this.commandTimings.delete(queuedTiming);
      return;
    }
    const timing = queuedTiming ?? clientTimings.begin('control', 'command');

    if (this.pending.has(field.key)) {
      const previous = this.queued.get(field.key)?.timing;
      if (previous) { this.commandTimings.get(previous)?.(); this.commandTimings.delete(previous); }
      this.commandTimings.set(timing, () => timing.finish('cancelled', { queueMs: timing.elapsed() }));
      this.queued.set(field.key, { value, controlScope, timing, widgetId });

      return;
    }
    timing.update({ queueMs: queuedTiming ? timing.elapsed() : 0 });
    const commandStarted = performance.now();
    const commandMs = () => Math.max(0, performance.now() - commandStarted);
    this.commandTimings.set(timing, () => timing.finish('cancelled', { commandMs: commandMs() }));

    this.setFieldError(field.key, '');

    // A brief state resync can span the timeout. A new connection, account,
    // carrier or Manifest must never inherit this comparison.
    const notice: CommandNotice = {
      session: this.host.sessionVersion, id: current.id, valueType: current.valueType, manifestType: current.manifestType, widgetId,
      comparison: comparableTarget(current, value, this.snapshot.stateRevision),
    };
    this.commandNotices.set(field.key, notice);
    this.pending = new Set(this.pending).add(field.key);
    const generation = this.commandGeneration;
    const deviceId = this.logicalDeviceId;
    const connection = this.connection;
    const carrier = this.activeTransport;
    const fingerprint = this.snapshot.manifestFingerprint;
    const isCurrent = () => generation === this.commandGeneration && deviceId === this.logicalDeviceId
      && connection === this.connection && fingerprint === this.snapshot.manifestFingerprint && !this.destroyed;
    let confirmed = false;

    try {
      await this.deviceUi.sendCommand(deviceId, field.key, value);
      confirmed = true;
      // The port's protocol completion is not a physical-output observation.
      timing.finish(isCurrent() ? 'success' : 'cancelled', { commandMs: commandMs() }, 'protocol-return');
    } catch (error) {
      const wireError = error instanceof DeviceV2RouteError ? error.code : undefined;
      timing.finish(isCurrent() ? 'failure' : 'cancelled', { commandMs: commandMs() }, 'none', {
        code: wireError === undefined
          ? clientTimingFailureCode(this.errorCode(error) || (error instanceof Error ? error.message : 'OTHER'))
          : 'DEVICE_V2_WIRE_REJECTION',
        wireError,
        commandStage: error instanceof DeviceV2CommandOutcomeUnknownError ? error.stage : undefined,
        publishAttempts: error instanceof DeviceV2CommandOutcomeUnknownError ? error.publishAttempts : undefined,
        carrier,
        viewReady: this.accountState === 'ready',
        cloudAccountReady: this.cloudAccountReady,
        connectionOpen: !!this.connection && !this.connection.signal.aborted,
        synchronized: this.synchronized,
        manifestAccepted: this.snapshot.manifestAccepted,
        stateFresh: this.snapshot.stateFresh,
      });
      if (!this.destroyed && deviceId === this.logicalDeviceId && fingerprint === this.snapshot.manifestFingerprint
        && notice.session === this.host.sessionVersion && this.commandNotices.get(field.key) === notice) {
        const message = this.messageOf(error, '指令发送失败');
        if (message === UNKNOWN_COMMAND && (isCurrent() || notice.routeRetired)) {
          this.fieldErrors.set(field.key, message);
          this.requestRender();
        } else if (isCurrent() && !notice.routeRetired) this.setFieldError(field.key, message);
      }
    } finally {
      this.commandTimings.delete(timing);
      if (!isCurrent()) return;
      const ownsNotice = notice.session === this.host.sessionVersion && this.commandNotices.get(field.key) === notice;
      const sameRoute = ownsNotice && !notice.routeRetired;
      if (confirmed && ownsNotice) this.commandNotices.delete(field.key);
      const pending = new Set(this.pending);

      pending.delete(field.key);

      this.pending = pending;

      if (this.queued.has(field.key)) {
        const next = this.queued.get(field.key)!;

        this.queued.delete(field.key);
        // Never turn an unknown/rejected command into an automatic follow-up.
        if (confirmed && sameRoute) void this.sendTimed(current, next.value, next.controlScope, next.timing, next.widgetId);
        else { this.commandTimings.get(next.timing)?.(); this.commandTimings.delete(next.timing); }
      }

      this.requestRender();
    }
  }

  // Device events arrive outside the zone. markForCheck schedules a full pass,
  // so the host page's bindings derived from this view (theme, state) follow too.
  private requestRender(): void {
    if (this.destroyed || this.renderPending) return;
    this.renderPending = true;
    queueMicrotask(() => {
      this.renderPending = false;
      if (!this.destroyed) {
        // The embedded shell also reads our status. A child-only refresh does
        // not invalidate its parent after an async/native completion.
        this.changeDetector.markForCheck();
        this.changeDetector.detectChanges();
      }
    });
  }

  private setFieldError(key: string, message: string): void {
    this.commandNotices.delete(key);
    if (message) this.fieldErrors.set(key, message);
    else this.fieldErrors.delete(key);
  }

  private messageOf(error: unknown, fallback: string): string {
    if (error instanceof DeviceV2RouteError) return ROUTE_ERROR_MESSAGES[error.code] ?? fallback;
    const message = error instanceof Error ? error.message : '';
    const code = this.errorCode(error) || message;

    if (code === 'DEVICE_V2_READY_TIMEOUT') return READY_TIMEOUT_MESSAGE;
    if (code === 'DEVICE_V2_READY_RETIRED') return '连接已变化，请重新连接设备';
    if (code === 'DEVICE_V2_READY_CANCELLED') return '';
    if (code === 'DEVICE_V2_COMMAND_OUTCOME_UNKNOWN') return UNKNOWN_COMMAND;

    if (message === 'DEVICE_UI_COMMAND_PENDING') return '该控件的上一笔操作尚未结束，请等待结果';
    if (message === 'DEVICE_UI_COMMAND_CAPACITY') return '当前操作较多，请稍后手动重试';
    if (message === 'DIRECT_TELEMETRY_NOT_SUPPORTED') return '此设备固件暂不支持本地实时数据';
    if (message === 'DIRECT_TELEMETRY_OBSERVE_REQUIRED') return '没有实时数据查看权限';
    if (message === 'BLE_DIRECT_SCAN_TIMEOUT' || message === 'BLE_DIRECT_SCAN_FAILED') {
      return '未发现附近设备';
    }

    if (message === 'BLE_DIRECT_CREDENTIAL_NOT_FOUND') return '本机没有该设备的蓝牙授权';

    if (/AUTHENTICATION_REQUIRED|SESSION_EXPIRED|UNAUTHORIZED/.test(code)) return '登录已过期，请重新登录。';
    if (/ACCESS_DENIED|FORBIDDEN|PERMISSION_DENIED/.test(code)) return '当前账号没有所需权限，请联系设备所有者。';
    if (/BLE.*(DISABLED|POWERED_OFF)/.test(code)) return '请打开手机蓝牙后重试。';
    // Keep protocol and network diagnostics out of normal UI copy.
    return fallback;
  }

  private errorCode(error: unknown): string {
    return error && typeof error === 'object' && typeof (error as { code?: unknown }).code === 'string'
      ? (error as { code: string }).code
      : '';
  }
}
