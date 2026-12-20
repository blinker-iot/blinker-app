import { panelWriteUnconfirmed } from '../../../core/device-v2/panel-write';
import { DeviceConsole, DeviceConsoleService, cloudConsole, canEditConsole, consoleLayout, consoleWriteConflict, installConsole, installedConsoleRevision } from '../../../core/services/device-console.service';
import { ChangeDetectionStrategy, ChangeDetectorRef, Component, EventEmitter, HostBinding, Input, OnChanges, OnDestroy, OnInit, Output, SimpleChanges, ViewChild } from '@angular/core';
import { NgTemplateOutlet } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute } from '@angular/router';

import {
  AlertController,
  IonBackButton,
  IonButton,
  IonButtons,
  IonContent,
  IonHeader,
  IonModal,
  IonPopover,
  IonRadio,
  IonRadioGroup,
  IonSpinner,
  IonTitle,
  IonToolbar,
  NavController,
} from '@ionic/angular/standalone';
import { Subscription } from 'rxjs';
import { DeviceUiConnection, DeviceUiConnectionState, DeviceUiPort, DeviceUiEndpoint, DeviceUiSnapshot } from '../../../core/device-v2/device-ui.port';
import { legacyCommand, legacyField, readLegacyPanel, LegacyBinding } from '../../../core/device-v2/legacy-panel';
import { generateDefaultPageLayout, isExtraReading, migratePageLayout, PageLayout, PageLayoutWidget, parsePageWidgets, variantsFor } from '../../../core/device-v2/page-layout';
import { PanelDocument, placeWidget } from '../../../core/device-v2/panel-document';
import { UI_THEMES, UiTheme } from '../../../core/device-v2/ui-theme';
import { WIDGET_PRESETS, WidgetPreset, WidgetPresetId, presetMatchesField } from '../../../core/device-v2/widget-presets';
import { BlinkerDevice } from '../../../core/model/device.model';
import { DataService } from '../../../core/services/data.service';
import { DeviceService } from '../../../core/services/device.service';
import { DevicePanelRecord, DevicePanelService } from '../../../core/services/device-panel.service';
import { DeviceV2PageLayoutRecord, DeviceV2PageLayoutService } from '../../../core/services/device-v2-page-layout.service';
import { NoticeService } from '../../../core/services/notice.service';
import { ViewService } from '../../../core/services/view.service';
import { readDeviceTheme } from '../../../device/device-theme';
import { PageWidgetComponent } from '../../../device/v2/panel/page-widget';
import { numericDraft, PanelCard, WidgetAct } from '../../../device/v2/widgets/widget-kit';
import { VARIANT_LABELS } from '../widget-inspector/widget-labels';
import { PanelWidgetEditorContext, PanelWidgetEditorContextService } from './panel-widget-editor-context.service';

import { PanelSortableDirective, PanelSortItemDirective, PanelSortMove } from './panel-sortable.directive';
import { EmbeddedPanelSession, SavedPanelEdit } from './embedded-panel-session';
import { InlineWidgetPropertiesComponent } from './inline-widget-properties';
import { readDevicePanelMode } from '../../../device/device-panel-mode';
import { API } from '../../../configs/api.config';
import { LegacyPanelSizingDirective } from '../../../core/directives/legacy-panel-sizing.directive';
import { assertDeviceV2AccountContext, captureDeviceV2AccountContext, DeviceV2AccountContext, DeviceV2AccountSource } from '../../../core/device-v2/account-scope';
type EditorMode = 'edit' | 'layout' | 'preview';

function accessRevoked(error: unknown): boolean {
  const status = (error as { httpStatus?: number })?.httpStatus;
  return status === 401 || status === 403 || status === 404 || status === 410;
}

// JSON objects may come back from storage in a different key order. Array order
// (in particular the order of widgets and extra fields) is part of the draft.
function panelSnapshot(layout: PageLayout, config: DeviceConsole['uiConfig']): string {
  const { panelMode, hiddenEndpointKeys = [], customPanel } = config;
  return JSON.stringify({ layout, panelMode, hiddenEndpointKeys, customPanel }, (_, value) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value);
}

@Component({
  selector: 'app-panel-editor', standalone: true,
  imports: [
    IonBackButton,
    IonButton,
    IonButtons,
    IonContent,
    IonHeader,
    IonModal,
    IonPopover,
    IonRadio,
    IonRadioGroup,
    IonSpinner,
    IonTitle,
    IonToolbar,
    FormsModule,
    PageWidgetComponent,
    LegacyPanelSizingDirective,
    PanelSortableDirective,
    PanelSortItemDirective,
    NgTemplateOutlet,
    InlineWidgetPropertiesComponent,
  ],
  templateUrl: './panel-editor.page.html', styleUrls: ['./panel-editor.page.scss'],
  changeDetection: ChangeDetectionStrategy.Eager,
})

export class PanelEditorPage implements OnInit, OnChanges, OnDestroy {
  @Input() embeddedSession?: EmbeddedPanelSession;
  @Input() liveSnapshot?: DeviceUiSnapshot;
  @Input() hostRevision?: number;
  @Input() editingActive = true;
  @Output() changed = new EventEmitter<void>();
  @Output() saved = new EventEmitter<SavedPanelEdit>();
  propertyCard?: PanelCard;
  @ViewChild(InlineWidgetPropertiesComponent) private propertyEditor?: InlineWidgetPropertiesComponent;
  @HostBinding('class.inline-panel-editor') get embedded(): boolean { return !!this.embeddedSession; }
  readonly id: string;
  readonly variantLabels = VARIANT_LABELS;
  readonly themes = UI_THEMES;
  previewTheme?: UiTheme;
  device?: BlinkerDevice;
  document?: PanelDocument;
  snapshot?: DeviceUiSnapshot;

  cards = new Map<string, PanelCard>();
  items: PageLayoutWidget[] = [];
  mode: EditorMode = 'edit';
  loading = true;
  saving = false;
  dirty = false;
  error = '';
  message = '';
  libraryOpen = false;
  fieldKey = '';
  newKey = '';
  minimum = 0;
  maximum = 100;
  step = 1;
  choices = '';
  command = 'tap';

  private bindings: Record<string, LegacyBinding> = {};
  private record?: DeviceV2PageLayoutRecord | null;
  private consoleRevision?: number;
  private consoleConflict = false;
  private unconfirmedSave = '';
  private confirmedReturnUrl?: string;
  private confirmedSaveScope?: string;
  private connection?: DeviceUiConnection;
  private connectionSubscription?: Subscription;
  private connectionReady = false;
  private connectionState: DeviceUiConnectionState = 'idle';
  private appActive = true;
  private pageVisible = false;
  private subscriptions = new Subscription();
  private stateSubscription?: Subscription;
  private deviceSubscription?: Subscription;
  private destroyed = false;
  private loadVersion = 0;
  private finishRead?: () => void;
  private accessLost = false;
  private dragOrigin?: { items: PageLayoutWidget[]; widgets: PageLayoutWidget[] };
  private savedState = '';
  private legacyRecord?: DevicePanelRecord | null;
  private previous: { document: PanelDocument; bindings: Record<string, LegacyBinding> }[] = [];
  private pending = new Set<string>();
  private queued = new Map<string, { field: DeviceUiEndpoint; value: unknown; hold?: WidgetAct['hold'] }>();
  private readonly pressed = new Map<string, NonNullable<WidgetAct['hold']>>();
  private fieldErrors = new Map<string, string>();
  private drafts = new Map<string, string>();
  private propertyContext?: PanelWidgetEditorContext;
  private editContext?: DeviceV2AccountContext;
  private hiddenAtStart = '';
  private propertySession = 0;
  private discardRequest?: { propertyOnly: boolean; result: Promise<boolean> };
  private discardAlert?: HTMLIonAlertElement;

  readonly canDismissProperty = (): Promise<boolean> => {
    if (this.destroyed || !this.propertyCard || !this.propertyEditor?.hasUnappliedChanges) return Promise.resolve(true);
    return this.confirmDiscard(true);
  };

  constructor(route: ActivatedRoute, private readonly data: DataService,
    private readonly devices: DeviceService, private readonly deviceUi: DeviceUiPort,
    private readonly layouts: DeviceV2PageLayoutService, private readonly nav: NavController,
    private readonly alerts: AlertController, private readonly notice: NoticeService,
    private readonly view: ViewService, private readonly cd: ChangeDetectorRef,
    private readonly panels: DevicePanelService,
    private readonly propertyContexts: PanelWidgetEditorContextService,
    private readonly consoles: DeviceConsoleService) {
    this.id = route.snapshot.paramMap.get('id') || '';
  }

  @HostBinding('attr.data-ui-theme') get theme(): UiTheme {
    return (this.mode === 'preview' ? this.previewTheme : undefined) ?? readDeviceTheme(this.id) ?? this.document?.style ?? (this.view.theme === 'dark' ? 'dark' : 'natural');
  }

  get isV2(): boolean { return this.device?.config.mode === 'bbp2'; }
  get canUndo(): boolean { return this.previous.length > 0; }
  get dragOriginActive(): boolean { return !!this.dragOrigin; }

  private get canControl(): boolean {
    if (this.device?.config.isShared && this.device.data.canCommand !== true) return false;
    if (!this.device || this.destroyed || !this.pageVisible || !this.appActive || this.saving || this.stale) return false;

    if (!this.isV2) {
      return !!(this.device.config.isPreview || this.device.data?.enable
        || this.device.data?.state === 'connected' || this.devices.islocalDevice(this.device));
    }

    return !this.snapshot?.fromCache && !this.snapshot?.accessInvalidated
      && this.connectionReady && this.connectionState === 'ready' && this.connection?.signal.aborted === false
      && this.snapshot?.manifestAccepted === true && this.snapshot.stateFresh;
  }

  get stale(): boolean {
    if (!this.document) return false;
    if (!this.embedded && this.data.device?.dict?.[this.id] !== this.device) return true;
    if (this.embedded && (JSON.stringify(this.device?.config.hiddenEndpointKeys ?? []) !== this.hiddenAtStart
      || readDevicePanelMode(this.device) !== 'normal'
      || (this.hostRevision !== undefined && this.hostRevision !== (this.isV2 ? this.record?.revision ?? 0 : this.legacyRecord?.revision ?? 0)))) return true;
    return this.isV2 && (!this.snapshot?.manifestAccepted || this.snapshot.manifestFingerprint !== this.loadedFingerprint);
  }

  get editingAllowed(): boolean {
    if (this.accessLost) return false;
    if (!this.embedded) return !this.saving && !this.stale && !this.consoleConflict && !this.unconfirmedSave;
    return this.editingActive && this.appActive && !this.saving && !this.editBlockedReason;
  }

  get editBlockedReason(): string {
    if (!this.embedded) return '';
    if (this.accessLost) return this.error;
    if (this.unconfirmedSave) return this.unconfirmedSave;
    if (this.consoleConflict) return '界面已在其他位置更新，当前草稿已保留。请取消当前编辑，再重新进入读取后确认。';
    let reason = '';
    try { this.assertEditContext(); }
    catch { reason = '账号、设备、权限或服务已改变'; }
    if (!reason && this.stale) reason = '设备能力或布局已改变';
    return reason ? `${reason}，当前草稿已保留。请用详情页左上角×取消，再重新进入编辑。` : '';
  }

  private assertEditContext(): void {
    if (!this.editContext || !this.device || this.destroyed
      || this.data.device?.dict?.[this.id] !== this.device || !canEditConsole(this.device)
      || this.device.config.canEditConsole === false) throw new Error('编辑作用域已失效');
    assertDeviceV2AccountContext(this.editAccountSource(), this.editContext);
    if (this.editContext.authority !== API.BASE_URL) throw new Error('服务已切换');
  }

  private editAccountSource(): DeviceV2AccountSource {
    // Anonymous demo panels are local-only in DevicePanelService. This sentinel
    // fences their draft lifetime; it is never an account credential or sent.
    if (this.device?.config.isPreview && !this.isV2 && !this.data.auth?.uuid && !this.data.user?.id) {
      return { auth: { uuid: 'anonymous-preview' }, sessionEpoch: this.data.sessionEpoch };
    }
    return this.data;
  }

  private loadedFingerprint = '';

  get endpoints(): DeviceUiEndpoint[] {
    if (this.isV2) return this.snapshot?.endpoints ?? [];
    if (!this.device) return [];

    return [...new Map(Object.values(this.bindings).map(binding => {
      const field = legacyField(binding, this.device!);

      return [field.key, field] as const;
    })).values()];
  }

  get extraCandidates() {
    return this.availableFields.filter(field => isExtraReading(field)).map(field => ({
      key: field.key, label: field.key, role: field.role, valueType: field.valueType,
    }));
  }

  get availableFields(): DeviceUiEndpoint[] {
    const hidden = this.device?.config.hiddenEndpointKeys ?? [];

    return this.endpoints.filter(field => !hidden.includes(field.key));
  }

  get catalogue(): { id: WidgetPresetId; preset: WidgetPreset; card: PanelCard; label: string }[] {
    return (Object.entries(WIDGET_PRESETS) as [WidgetPresetId, WidgetPreset][]).flatMap(([id, preset]) => {
      const field = this.libraryField(preset);

      if (!field) return [];

      const widget = this.presetWidget(id, preset, field.key);
      const control = this.isV2 && preset.type === 'input' && field.valueType !== 'text' ? '数值键盘输入'
        : this.isV2 && preset.options.style === 'dropdown' ? '下拉菜单' : undefined;
      // Give the picker a visible name, not a new on-wire variant. The saved
      // widget still uses the device's field name and the supported options.
      if (control) widget.title = control;

      return [{ id, preset, card: this.cardFor(widget, field), label: control ?? this.variantLabels[preset.variant] }];
    });
  }

  ngOnInit(): void {
    if (this.embeddedSession && (this.liveSnapshot ?? this.embeddedSession.snapshot)?.accessInvalidated) this.invalidatePanel();
    else if (this.embeddedSession) this.startEmbedded(this.embeddedSession);
    else void this.load();

    this.subscriptions.add(this.deviceUi.appActive.subscribe(active => {
      this.appActive = active;

      if (this.embedded) {
        if (!active) this.cancelDragPreview();
      } else if (!active) this.disconnect();
      else if (this.pageVisible && this.isV2 && (!this.connection || this.connection.signal.aborted)) this.connect();

      this.refreshCards();
    }));

    if (!this.embedded) {
      this.subscriptions.add(this.data.userDataLoader.subscribe(loaded => {
        if (loaded && !this.device && !this.accessLost) void this.load();
      }));
      const epoch = this.data.sessionEpoch;
      this.subscriptions.add(this.data.authDataChanged?.subscribe(() => {
        if (this.device && epoch !== this.data.sessionEpoch) this.invalidatePanel();
      }));
    }
  }

  ngOnChanges(changes: SimpleChanges): void {
    if (!this.embedded || this.accessLost) return;
    if (changes['liveSnapshot'] && this.liveSnapshot) {
      if (this.liveSnapshot.accessInvalidated) return this.invalidatePanel();
      this.snapshot = this.liveSnapshot;
      this.refreshCards();
    }
    if (changes['editingActive'] && !this.editingActive) this.cancelDragPreview();
  }

  private startEmbedded(session: EmbeddedPanelSession): void {
    this.device = session.device;
    this.mode = 'layout';
    try {
      this.editContext = captureDeviceV2AccountContext(this.editAccountSource(), API.BASE_URL);
      this.assertEditContext();
      this.record = structuredClone(session.record ?? null);
      this.consoleRevision = session.consoleRevision;
      this.legacyRecord = structuredClone(session.legacyRecord ?? null);
      this.document = structuredClone(session.document);
      this.hiddenAtStart = JSON.stringify(this.device.config.hiddenEndpointKeys ?? []);
      this.bindings = structuredClone(session.bindings ?? {});
      this.snapshot = this.liveSnapshot ?? session.snapshot;
      this.loadedFingerprint = this.snapshot?.manifestFingerprint ?? '';
      this.ready();
      if (!this.isV2) this.deviceSubscription = this.device.subject.subscribe(() => this.refreshCards());
    } catch {
      this.loading = false;
      this.error = '无法进入编辑，请重新读取设备。原布局未修改。';
      this.changed.emit();
    }
  }

  ionViewWillEnter(): void {
    this.pageVisible = true;
    if (this.isV2 && (!this.connection || this.connection.signal.aborted)) this.connect();
    this.refreshCards();
  }

  ionViewDidLeave(): void {
    this.pageVisible = false;
    this.disconnect();
  }

  ngOnDestroy(): void {
    this.destroyed = true;
    this.finishRead?.();
    if (this.discardAlert) void this.closeDiscardAlert(this.discardAlert);
    this.releasePropertyContext();

    this.loadVersion++;
    this.disconnect();
    this.subscriptions.unsubscribe();
    this.stateSubscription?.unsubscribe();
    this.deviceSubscription?.unsubscribe();
  }

  private resetPanel(): void {
    this.loadVersion++;
    this.finishRead?.();
    this.stateSubscription?.unsubscribe();
    this.deviceSubscription?.unsubscribe();
    this.disconnect();
    this.releasePropertyContext();
    this.propertySession++;
    this.libraryOpen = false;
    this.propertyCard = undefined;
    this.device = undefined;
    this.snapshot = undefined;
    this.document = undefined;
    this.record = undefined;
    this.legacyRecord = undefined;
    this.consoleRevision = undefined;
    this.consoleConflict = false;
    this.unconfirmedSave = '';
    this.confirmedReturnUrl = undefined;
    this.confirmedSaveScope = undefined;
    this.editContext = undefined;
    this.loadedFingerprint = '';
    this.message = this.error = this.savedState = this.fieldKey = this.newKey = this.choices = '';
    this.dirty = this.saving = this.loading = false;
    this.dragOrigin = undefined;
    this.previous = [];
    this.bindings = {};
    this.cards.clear();
    this.items = [];
    this.fieldErrors.clear();
    this.drafts.clear();
  }

  private invalidatePanel(): void {
    if (this.destroyed || this.accessLost) return;
    this.accessLost = true;
    this.resetPanel();
    if (this.discardAlert) void this.closeDiscardAlert(this.discardAlert);
    this.error = '设备已移除或访问权限已改变，请返回设备列表。';
    this.cd.markForCheck();
    this.changed.emit();
  }

  async load(): Promise<void> {
    if (this.destroyed || this.embedded) return;
    this.resetPanel();
    this.accessLost = false;
    const device = this.data.device?.dict?.[this.id];

    if (!device) { this.loading = false; this.error = '未找到设备，请等待设备列表加载后重试。'; return; }
    if (device.config.isShared && !cloudConsole(device)) { this.loading = false; this.error = '此设备不支持共享编辑。'; return; }

    const version = this.loadVersion;

    this.device = device;
    this.loading = true;
    // The editor may be waiting for the document, the manifest, or both.
    // Never synthesize a zero-revision layout from an unavailable server.
    const deadline = new Promise<never>((_, reject) => {
      const timer = setTimeout(() => {
        if (this.destroyed || version !== this.loadVersion || this.document) return;
        this.loading = false;
        this.error = this.record === undefined ? '暂时无法读取布局，请检查网络后重新读取。'
          : '设备暂未连接，还没有可用的设备功能。请连接后重新读取。';
        this.cd.markForCheck();
        reject(new Error('layout read expired'));
      }, 5500);
      this.finishRead = () => {
        clearTimeout(timer);
        this.finishRead = undefined;
        reject(new Error('layout read ended'));
      };
    });
    // A synchronous access denial can retire this load before its first await.
    void deadline.catch(() => undefined);

    try {
      if (this.isV2) {
        this.stateSubscription = this.deviceUi.watchState(device.deviceName).subscribe(snapshot => {
          if (version !== this.loadVersion || this.destroyed) return;
          if (snapshot.accessInvalidated) return this.invalidatePanel();
          this.snapshot = snapshot;
          this.message = snapshot.fromCache ? '正在显示上次读取的设备功能，连接后才能控制设备。' : '';
          this.initialize();
          this.refreshCards();
        });

        if (version !== this.loadVersion) { this.stateSubscription.unsubscribe(); return; }
        this.connect();

        const epoch = this.data.sessionEpoch;
        const context = cloudConsole(device) ? captureDeviceV2AccountContext(this.data, API.BASE_URL) : undefined;
        if (context && !device.config.isShared) {
          // watchState publishes both the local result and verified refreshes.
          void this.deviceUi.readStoredSnapshot(device.deviceName).catch(() => undefined);
        }
        const source = context ? await Promise.race([this.consoles.get(device.deviceName), deadline]) : undefined;
        if (epoch !== this.data.sessionEpoch || this.destroyed || version !== this.loadVersion) return;
        if (source && !source.capabilities.canEditConsole) return this.invalidatePanel();
        if (source) {
          assertDeviceV2AccountContext(this.data, context!);
          installConsole(device, source);
          this.editContext = context;
          this.consoleRevision = source.revision;
        }
        const record = source ? consoleLayout(source) : await Promise.race([this.layouts.get(device.deviceName), deadline]);

        if (this.destroyed || version !== this.loadVersion) return;

        this.record = record;

        this.initialize();
      } else {
        const record = await Promise.race([this.panels.get(device), deadline]);
        if (this.destroyed || version !== this.loadVersion) return;
        this.legacyRecord = record;
        if (this.legacyRecord) this.panels.install(device, this.legacyRecord);

        const panel = readLegacyPanel(device);

        this.document = panel.document;
        this.bindings = panel.bindings;
        this.message = panel.omitted ? `${panel.omitted} 个旧版部件暂不显示，原配置已保留。` : '';

        this.ready();

        this.deviceSubscription = device.subject.subscribe(() => this.refreshCards());
      }
    } catch (error) {
      if (version !== this.loadVersion || this.destroyed) return;
      this.finishRead?.();
      if (accessRevoked(error)) return this.invalidatePanel();
      this.loading = false;
      this.error ||= '无法读取已保存的布局，请检查网络后重新读取。原布局未修改。';
      this.cd.markForCheck();
    }
  }

  private connect(): void {
    if (this.embedded || !this.device || !this.pageVisible || !this.appActive) return;

    this.disconnect();
    const connection = this.deviceUi.openConnection(this.device.deviceName);
    this.connection = connection;
    this.connectionSubscription = this.deviceUi.watchConnection(this.device.deviceName).subscribe(state => {
      this.connectionState = state;
      this.refreshCards();
    });

    void connection.ready.then(() => {
      if (this.destroyed || this.connection !== connection || connection.signal.aborted) return;

      this.connectionReady = true;
      this.refreshCards();
    }).catch(() => {
      if (!this.destroyed && this.connection === connection && !this.document) {
        this.loading = false;
        this.error = '尚未读取设备能力，请连接设备后重试。';

        this.cd.markForCheck();
      }
    });
  }

  private disconnect(): void {
    this.connectionReady = false;
    this.connectionState = 'idle';
    this.connectionSubscription?.unsubscribe();
    this.connection?.close();
    this.connection = undefined;
    this.pending = new Set();
    this.queued.clear();
    this.pressed.clear();
  }

  private initialize(): void {
    if (this.document || this.record === undefined || !this.snapshot?.manifestAccepted) return;

    try {
      const layout = !this.record || !this.record.layout.widgets.length
        ? { ...generateDefaultPageLayout(this.snapshot), style: this.record?.layout.style }
        : this.record.manifestFingerprint === this.snapshot.manifestFingerprint ? this.record.layout
          : migratePageLayout(this.record.layout, this.snapshot);

      this.document = structuredClone(layout);
      this.loadedFingerprint = this.snapshot.manifestFingerprint!;

      this.ready();
    } catch { this.loading = false; this.error = '布局与当前设备字段不兼容，请重新读取。'; }
  }

  private ready(): void {
    this.finishRead?.();
    this.loading = false;
    this.error = '';
    this.dirty = false;
    this.savedState = this.serialize();

    this.rebuildItems();
    this.refreshCards();
  }

  setMode(mode: EditorMode): void {
    if (this.embedded || this.saving) return;

    if (mode !== 'preview') {
      // Changing mode cancels trailing values, never an already paired release.
      for (const [key, next] of this.queued) if (next.hold?.phase !== 'release') this.queued.delete(key);
    }
    this.mode = mode;

    this.drafts.clear();
    this.refreshCards();
  }

  openLibrary(): void {
    if (this.embedded && !this.editingAllowed) return;
    this.error = '';
    this.fieldKey = this.availableFields[0]?.key || (this.isV2 || this.embedded ? '' : '__new__');
    this.libraryOpen = true;
  }

  async openWidget(widgetId: string): Promise<void> {
    const card = this.cards.get(widgetId);

    if (!card || this.saving) return;

    if (this.embedded) {
      if (this.editingAllowed) {
        this.propertySession++;
        this.propertyCard = card;
      }
      return;
    }

    const editor = this;
    const current = (): boolean => this.propertyContext === context && this.propertyContexts.get(this.id, widgetId) === context;
    const context: PanelWidgetEditorContext = {
      deviceId: this.id, widgetId, card, theme: this.theme,
      extraCandidates: this.extraCandidates,
      get error() { return current() ? editor.error : '此属性页已失效，请返回后重新打开。'; },
      preview: widget => this.cardFor(widget, card.field),
      save: widget => current() && widget.widgetId === widgetId
        ? this.saveWidgetChange(() => this.updateWidget(widget)) : Promise.resolve(false),
      remove: () => current() ? this.saveWidgetChange(() => this.removeWidget(widgetId)) : Promise.resolve(false),
      canLeave: () => current() ? this.canDeactivate() : Promise.resolve(true),
    };
    this.propertyContext = context;
    this.propertyContexts.set(context);

    try {
      const opened = await this.nav.navigateForward(this.widgetUrl(widgetId));

      if (!opened && current()) this.releasePropertyContext();
    } catch {
      if (!current()) return;
      this.releasePropertyContext();
      this.error = '无法打开部件属性，请重试。';
    }
  }

  add(id: WidgetPresetId): void {
    // An Ionic modal can still receive a second tap while it is dismissing.
    if (!this.libraryOpen || !this.document || !this.editingAllowed) return;

    const preset: WidgetPreset = WIDGET_PRESETS[id];
    const field = this.libraryField(preset);

    if (!field) return;

    if (!this.isV2 && this.fieldKey === '__new__' && preset.type === 'slider'
      && (!Number.isFinite(this.minimum) || !Number.isFinite(this.maximum) || this.maximum <= this.minimum
        || !Number.isFinite(this.step) || this.step <= 0)) {
      this.error = '最大值必须大于最小值，步进必须大于零。';

      return;
    }

    if (!this.isV2 && this.fieldKey === '__new__' && (!/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(this.newKey)
      || this.endpoints.some(endpoint => endpoint.key === this.newKey))) {
      this.error = '请输入不重复的字段 key：以字母开头，使用字母、数字、下划线或短横线。';

      return;
    }

    try {
      const widget = placeWidget({ ...this.presetWidget(id, preset, field.key), widgetId: `widget-${crypto.randomUUID()}` }, this.document.widgets);
      const bindings = { ...this.bindings };

      if (!this.isV2) {
        const previous = Object.values(bindings).find(binding => binding.field.key === field.key);

        bindings[widget.widgetId] = previous ? structuredClone(previous)
          : { field: { ...field, value: undefined }, source: { mode: 2, cus: this.command } };
      }

      this.commit([...this.document.widgets, widget], bindings);

      this.libraryOpen = false;
    } catch { this.error = '无法添加部件，请检查所选字段和部件参数。'; }
  }

  updateWidget(widget: PageLayoutWidget): void {
    if (!this.document || this.saving || (this.embedded && !this.editingAllowed)) return;

    try {
      const placed = placeWidget(widget, this.document.widgets.filter(item => item.widgetId !== widget.widgetId));

      this.commit(this.document.widgets.map(item => item.widgetId === widget.widgetId ? placed : item));
    } catch { this.error = '属性内容或尺寸无效，请检查标题长度和部件参数。'; }
  }

  private removeWidget(widgetId: string): void {
    if (!this.document || this.saving || (this.embedded && !this.editingAllowed)) return;

    this.commit(this.document.widgets.filter(widget => widget.widgetId !== widgetId));
  }

  undo(): void {
    if (this.embedded && !this.editingAllowed) return;
    const previous = this.previous.pop();

    if (!previous || this.saving) return;

    this.document = previous.document;
    this.bindings = previous.bindings;
    this.dirty = this.serialize() !== this.savedState;

    this.rebuildItems();
    this.refreshCards();
  }

  previewAction(card: PanelCard, action: WidgetAct): void {
    if (this.embedded || this.mode !== 'preview' || !card.field.writable) return;
    if (this.isV2 && ['draft', 'commit', 'select'].includes(action.kind)
      && (card.disabled || card.controlAvailable === false || !this.canControl)) return;

    if (action.kind === 'draft') {
      this.drafts.set(card.field.key, String(action.value ?? ''));
      this.refreshCards();
      return;
    }

    if (!this.canControl) return;
    const input = action.kind === 'commit' ? this.drafts.get(card.field.key) ?? card.draft : action.value;

    if (!this.isV2) {
      this.sendLegacyPreview(card, input, action.kind === 'invoke');
      return;
    }

    const field = this.endpoints.find(endpoint => endpoint.key === card.field.key);
    if (!field?.writable || field.id !== card.field.id || field.valueType !== card.field.valueType
      || field.role !== card.field.role) return;
    let value: unknown;

    if (action.kind === 'invoke') value = field.valueType === 'null' ? null : true;
    else if (action.kind === 'commit') {
      value = field.valueType === 'text' ? String(input ?? '') : numericDraft(field, String(input ?? ''));

      if (value === undefined) {
        this.fieldErrors.set(field.key, '请输入有效数值');
        this.refreshCards();
        return;
      }
    } else if (action.kind === 'toggle' && typeof input === 'boolean') value = input;
    else if (action.kind === 'range' && typeof input === 'number' && Number.isFinite(input)) value = input;
    else if (action.kind === 'select' && typeof input === 'string') value = input;
    else return;

    if (action.kind === 'select' && !field.choices?.length) return;
    if (field.choices?.length && (typeof value !== 'string' || !field.choices.includes(value))) return;
    void this.sendPreview(field, value, action.hold);
  }

  private async sendPreview(field: DeviceUiEndpoint, value: unknown, hold?: WidgetAct['hold']): Promise<void> {
    const release = hold?.phase === 'release';
    if (!this.device || !this.canControl || (this.mode !== 'preview' && !release)) return;
    if (this.device.config.isShared && this.device.data.commandEndpointKeys !== null
      && !this.device.data.commandEndpointKeys?.includes(field.key)) return;

    const pressed = this.pressed.get(field.key);
    if (release && (!pressed || pressed.id !== hold.id || pressed.target.widgetId !== hold.target.widgetId
      || pressed.target.scope !== hold.target.scope || pressed.target.field !== hold.target.field || value !== false)) return;
    if (this.pending.has(field.key)) {
      // Setpoints coalesce. Once a press was sent, only its release may follow.
      if ((!pressed && !hold) || release) this.queued.set(field.key, { field, value, hold });
      return;
    }
    if (hold?.phase === 'press') this.pressed.set(field.key, hold);
    else this.pressed.delete(field.key);

    const pending = this.pending;
    pending.add(field.key);
    const unknownHint = '操作结果尚未确认，请先检查设备状态，勿重复操作';
    let unknown = release && this.fieldErrors.get(field.key) === unknownHint;
    if (!unknown) this.fieldErrors.delete(field.key);
    this.refreshCards();

    try {
      await this.deviceUi.sendCommand(this.device.deviceName, field.key, value);
    } catch (error) {
      if (this.pending === pending && !this.destroyed) {
        const code = (error as { code?: string })?.code ?? (error instanceof Error ? error.message : '');
        unknown ||= code === 'DEVICE_V2_COMMAND_OUTCOME_UNKNOWN' || code === 'UNKNOWN_OUTCOME';
        const message = unknown ? unknownHint
          : code === 'DEVICE_V2_READY_CANCELLED' ? ''
            : code === 'DEVICE_V2_READY_TIMEOUT' ? '设备尚未就绪，本次未发送控制指令'
              : code === 'DEVICE_V2_READY_RETIRED' ? '连接已变化，请重新连接设备'
                : '暂时无法控制设备，请检查连接和设备状态。';

        this.fieldErrors.set(field.key, message);
      }
    } finally {
      // An old connection must never clear pending work on the new one.
      if (this.pending === pending && !this.destroyed) {
        pending.delete(field.key);
        const next = this.queued.get(field.key);
        this.queued.delete(field.key);

        // Keep a hold's release behind its press instead of dropping it.
        if (next && (!unknown || next.hold?.phase === 'release')) {
          void this.sendPreview(next.field, next.value, next.hold);
        }
        this.refreshCards();
      }
    }
  }

  private sendLegacyPreview(card: PanelCard, input: unknown, invoke: boolean): void {
    const binding = this.bindings[card.widget.widgetId];
    if (!binding?.field.writable || !this.device) return;
    const value = legacyCommand(binding, this.device, input, invoke);
    if (value === undefined) return;

    this.fieldErrors.delete(binding.field.key);

    try {
      if (this.device.config.isPreview) {
        const previous = this.device.data[binding.field.key];
        const property = binding.field.valueType === 'boolean' ? 'swi' : 'val';
        this.device.data[binding.field.key] = previous && typeof previous === 'object'
          ? { ...previous, [property]: value } : value;
        this.device.subject.next({ key: binding.field.key, value });
      } else {
        this.devices.sendData(this.device, JSON.stringify({ [binding.field.key]: value }));
      }
    } catch {
      this.fieldErrors.set(binding.field.key, '暂时无法控制设备，请检查连接和设备状态。');
    }

    this.refreshCards();
  }

  private standaloneSaveScope(device: BlinkerDevice): string {
    const account = this.editAccountSource();
    return JSON.stringify([API.BASE_URL, account.sessionEpoch, account.auth?.uuid || account.user?.id,
      device.id, device.deviceName, device.config.mode, !!device.config.isPreview, !!device.config.isShared, cloudConsole(device)]);
  }

  private async returnAfterSave(retired: () => boolean): Promise<void> {
    this.confirmedReturnUrl = `/device/${encodeURIComponent(this.id)}`;
    let returned = false;
    try { returned = await this.nav.navigateBack(this.confirmedReturnUrl); }
    catch { /* Keep the editor open with the saved document. */ }
    if (!retired() && !returned) this.message = '组件面板已保存，请点击左上角返回。';
  }

  async save(returnToDevice = true): Promise<boolean> {
    if (!this.document || !this.device || this.saving || !canEditConsole(this.device)) return false;
    const version = this.loadVersion;
    const retired = () => this.destroyed || version !== this.loadVersion;
    if (this.unconfirmedSave) {
      this.error = this.unconfirmedSave;
      return false;
    }
    if (this.consoleConflict) {
      this.error = '界面已在其他位置更新，请重新读取后确认。当前草稿已保留。';
      return false;
    }
    if (this.embedded && !this.editingAllowed) {
      this.error = '编辑作用域或布局已改变，草稿已保留。请返回后重新编辑。';
      this.changed.emit();
      return false;
    }
    if (this.stale) {
      this.error = '设备字段已改变，请返回编辑页重新读取。';
      return false;
    }

    this.saving = true;
    this.changed.emit();
    this.error = '';
    let layoutSaved = false;
    let matchedReadback = false;
    let consoleRevision: number | undefined;

    try {
      const scope = this.embedded ? undefined : this.standaloneSaveScope(this.device);
      // An initial default layout also starts clean. Only a confirmed write
      // from this load can turn a later save into a navigation-only retry.
      if (this.confirmedSaveScope !== undefined) {
        if (this.confirmedSaveScope !== scope || this.device.config.canEditConsole === false
          || (cloudConsole(this.device) && installedConsoleRevision(this.device) !== this.consoleRevision)) {
          this.error = '账号、权限或设备布局已改变，请重新读取后确认。';
          return false;
        }
        if (this.serialize() === this.savedState) {
          if (returnToDevice) await this.returnAfterSave(retired);
          return true;
        }
        // A new write may persist its layout even if the subsequent mode switch fails.
        this.confirmedSaveScope = undefined;
      }
      const component = this.isV2 ? 'DeviceV2' : 'Layouter2Component';
      const config = { component, panelMode: 'normal' as const };

      if (this.isV2) {
        const revision = this.record?.revision ?? 0;

        const candidate = {
          ...this.document, revision: Math.max(1, revision), manifestFingerprint: this.loadedFingerprint,
        };
        if (cloudConsole(this.device)) {
          this.assertEditContext();
          const epoch = this.data.sessionEpoch;
          const device = this.device, id = device.deviceName, session = this.embeddedSession;
          const base = this.consoleRevision!;
          const expected = session && panelSnapshot({ ...candidate, revision: revision + 1 }, { ...device.config, panelMode: 'normal' });
          let source: DeviceConsole;
          try {
            source = await this.consoles.save(id, { layout: candidate, uiConfig: { panelMode: 'normal' } }, base);
          } catch (writeError) {
            if (!session || !panelWriteUnconfirmed(writeError) || consoleWriteConflict(writeError)) throw writeError;
            // The host's periodic GET may already have observed the next layout.
            // Never replay the PUT or replace a newer host revision with an older read.
            const current = () => {
              if (retired() || this.accessLost || !this.editingActive || !this.appActive || this.embeddedSession !== session
                || this.device !== device || device.deviceName !== id || !cloudConsole(device) || epoch !== this.data.sessionEpoch
                || !this.document || !this.snapshot?.manifestAccepted || this.snapshot.manifestFingerprint !== candidate.manifestFingerprint
                || readDevicePanelMode(device) !== 'normal'
                || (this.hostRevision !== undefined && this.hostRevision !== revision && this.hostRevision !== revision + 1)) return false;
              try { this.assertEditContext(); } catch { return false; }
              return panelSnapshot({ ...this.document, revision: revision + 1, manifestFingerprint: this.loadedFingerprint },
                { ...device.config, panelMode: 'normal' }) === expected;
            };
            if (!current()) throw writeError;
            try { source = await this.consoles.get(id); }
            catch (readError) {
              if (current() && (accessRevoked(readError) || consoleWriteConflict(readError))) throw readError;
              throw writeError;
            }
            if (!current() || source?.logicalDeviceId !== id || !source.capabilities?.canRead || !source.capabilities.canEditConsole
              || !Number.isSafeInteger(source.revision) || source.revision <= base || source.revision < (installedConsoleRevision(device) ?? base)
              || source.defaultMode !== 'normal' || !source.layout || panelSnapshot(source.layout, source.uiConfig) !== expected) throw writeError;
            matchedReadback = true;
          }
          if (retired()) return false;
          if (epoch !== this.data.sessionEpoch) throw new Error('账号已切换');
          this.assertEditContext();
          installConsole(this.device, source);
          this.record = consoleLayout(source);
          consoleRevision = source.revision;
          this.consoleRevision = source.revision;
        } else {
          const record = await this.layouts.saveCandidate(this.device.deviceName, candidate, this.snapshot!.endpoints, revision);
          if (retired()) return false;
          if (this.embedded) this.assertEditContext();
          this.record = record;
        }

        layoutSaved = true;
      } else {
        const record = await this.panels.save(this.device, this.document, this.bindings, this.legacyRecord?.revision ?? 0);
        if (retired()) return false;
        if (this.embedded) this.assertEditContext();
        this.legacyRecord = record;

        this.panels.install(this.device, this.legacyRecord);
      }

      if (this.isV2 && !cloudConsole(this.device) && !this.device.config.isPreview
        && !await this.devices.saveDeviceConfig(this.device, config)) {
        if (retired()) return false;
        this.unconfirmedSave = this.error = '布局已保存，面板切换尚未确认。请重新打开设备核对。';
        return false;
      }
      if (retired()) return false;
      if (this.embedded) this.assertEditContext();

      Object.assign(this.device.config, config);
      if (!this.embedded) this.device.subject.next({ key: 'component', value: component, source: 'panel-editor' });

      this.dirty = false;
      this.savedState = this.serialize();
      this.confirmedSaveScope = scope;

      // Presentation failures must not roll back a confirmed property change or invite a second write.
      try { await this.notice.showToast(matchedReadback ? '已核对，云端布局与当前草稿一致' : '组件面板已保存'); }
      catch { /* The persisted document remains authoritative. */ }
      if (retired()) return false;

      if (this.embedded) {
        this.saving = false;
        this.saved.emit({ record: this.record, legacyRecord: this.legacyRecord, consoleRevision });
      } else if (returnToDevice) {
        await this.returnAfterSave(retired);
      }

      return true;
    } catch (error) {
      if (retired()) return false;
      if (accessRevoked(error)) {
        this.invalidatePanel();
        return false;
      }
      const code = (error as { code?: string })?.code;
      if (consoleWriteConflict(error)) this.consoleConflict = true;
      if (!this.consoleConflict && panelWriteUnconfirmed(error)) {
        this.unconfirmedSave = this.error = layoutSaved
          ? '布局已保存，面板切换尚未确认。请重新打开设备核对。'
          : '保存结果尚未确认。草稿已保留，请恢复连接后重新读取布局。';
        return false;
      }

      this.error = this.consoleConflict || code === 'DEVICE_V2_PAGE_LAYOUT_CONFLICT' || code === 'DEVICE_PANEL_CONFLICT'
        ? `布局或设备能力已在其他位置更新。当前草稿已保留，${this.embedded ? '请取消当前编辑，再重新进入读取最新布局。' : '请重新读取后再编辑。'}`
        : layoutSaved ? '布局已保存，但面板切换失败。请重试保存以完成切换。' : '保存失败，当前草稿已保留，请重试。';

      return false;
    } finally {
      if (!retired()) {
        this.confirmedReturnUrl = undefined;
        this.saving = false;
        this.changed.emit();
      }
    }
  }

  applyProperty(widget: PageLayoutWidget): void {
    if (!this.editingAllowed || !this.propertyCard || widget.widgetId !== this.propertyCard.widget.widgetId) return;
    this.error = '';
    const current = this.document?.widgets.find(item => item.widgetId === widget.widgetId);
    if (!current) return;
    this.updateWidget({ ...widget, grid: { ...widget.grid, x: current.grid.x, y: current.grid.y } });
    if (!this.error) this.propertyCard = undefined;
  }

  removeProperty(): void {
    if (!this.editingAllowed || !this.propertyCard) return;
    this.removeWidget(this.propertyCard.widget.widgetId);
    this.propertyCard = undefined;
  }

  get propertyIndex(): number { return this.items.findIndex(item => item.widgetId === this.propertyCard?.widget.widgetId); }

  moveProperty(direction: number): void {
    if (!this.editingAllowed || !this.propertyCard || Math.abs(direction) !== 1) return;
    const target = this.items[this.propertyIndex + direction];
    if (!target) return;
    this.startDrag();
    this.moveDrag({ from: this.propertyCard.widget.widgetId, to: target.widgetId });
    this.finishDrag(false);
  }

  private async saveWidgetChange(change: () => void): Promise<boolean> {
    const version = this.loadVersion;
    const before = {
      document: this.document, bindings: this.bindings, previous: [...this.previous],
      dirty: this.dirty, savedState: this.savedState,
    };
    let saved = false;
    this.error = '';

    try {
      change();
      saved = !this.error && await this.save(false);

      return saved;
    } finally {
      if (!saved && !this.destroyed && version === this.loadVersion) {
        this.document = before.document;
        this.bindings = before.bindings;
        this.previous = before.previous;
        this.dirty = before.dirty;
        this.savedState = before.savedState;

        // Keep any revision returned by the server, but never leave a failed
        // property edit or removal inside the panel's unsaved document.
        this.rebuildItems();
        this.refreshCards();
      }
    }
  }

  async canDeactivate(nextUrl?: string): Promise<boolean> {
    if (this.accessLost) return true;
    if (this.saving && (!this.confirmedReturnUrl || nextUrl?.split('?')[0] !== this.confirmedReturnUrl)) return false;
    if (this.propertyContext && nextUrl?.split('?')[0] === this.widgetUrl(this.propertyContext.widgetId)) return true;
    if (!this.dirty && !this.propertyEditor?.hasUnappliedChanges) {
      this.releasePropertyContext();
      return true;
    }

    const discard = await this.confirmDiscard(false);

    if (discard) this.releasePropertyContext();

    return discard;
  }

  private confirmDiscard(propertyOnly: boolean): Promise<boolean> {
    if (this.discardRequest) return this.discardRequest.propertyOnly === propertyOnly
      ? this.discardRequest.result : Promise.resolve(false);

    const property = this.propertyEditor, version = property?.draftVersion;
    const session = this.propertySession, document = this.document;
    const current = () => !this.destroyed && session === this.propertySession && document === this.document
      && (!propertyOnly || (!!this.propertyCard && property === this.propertyEditor && version === property?.draftVersion));
    const result = (async () => {
      const alert = await this.alerts.create({ header: propertyOnly ? '放弃未应用的属性？' : '放弃未保存的修改？',
        message: propertyOnly ? '本次属性调整尚未应用，已应用到页面的草稿不会改变。' : '已保存的设备面板不会改变。',
        buttons: [{ text: '继续编辑', role: 'cancel' }, { text: '放弃修改', role: 'destructive' }] });
      if (!current()) { alert.remove(); return false; }

      this.discardAlert = alert;
      try {
        await alert.present();
        return (await alert.onDidDismiss()).role === 'destructive' && current();
      } catch {
        await this.closeDiscardAlert(alert);
        return false;
      } finally {
        if (this.discardAlert === alert) this.discardAlert = undefined;
      }
    })().catch(() => false).finally(() => { this.discardRequest = undefined; });

    this.discardRequest = { propertyOnly, result };
    return result;
  }

  private async closeDiscardAlert(alert: HTMLIonAlertElement): Promise<void> {
    try { if (!await alert.dismiss(undefined, 'cancel')) alert.remove(); }
    catch { alert.remove(); }
  }

  async reload(): Promise<void> {
    if (this.embedded) { this.error = '请取消当前编辑，再重新进入以读取最新布局。'; return; }
    if (await this.canDeactivate()) await this.load();
  }

  private widgetUrl(widgetId: string): string {
    return `/device/${encodeURIComponent(this.id)}/edit/widget/${encodeURIComponent(widgetId)}`;
  }

  private releasePropertyContext(): void {
    if (this.propertyContext) this.propertyContexts.release(this.propertyContext);
    this.propertyContext = undefined;
  }

  private libraryField(preset: WidgetPreset): DeviceUiEndpoint | undefined {
    if (!this.isV2 && !this.embedded && this.fieldKey === '__new__') {
      const choices = this.choices.split(',').map(value => value.trim()).filter(Boolean);

      const field: DeviceUiEndpoint = {
        id: this.endpoints.length, key: this.newKey || '新字段',
        role: preset.type === 'button' ? 'action' : 'property',
        valueType: preset.type === 'switch' ? 'boolean' : preset.type === 'button' ? (preset.variant === 'action' ? 'null' : 'text')
          : preset.type === 'select' || preset.type === 'input' ? 'text' : preset.type === 'color' ? 'integer' : 'number',
        readable: preset.type !== 'button', writable: preset.type !== 'value', notifies: false,
        minimum: preset.type === 'color' ? 0 : this.minimum,
        maximum: preset.type === 'color' ? 0xffffff : this.maximum, step: this.step,
        ...(choices.length ? { choices } : {}),
      };

      return variantsFor(preset.type, field).includes(preset.variant) ? field : undefined;
    }

    const field = this.availableFields.find(endpoint => endpoint.key === this.fieldKey);

    // Numeric input has one keyboard, even when the text catalogue also
    // offers a multiline composer. Keep saved multiline documents readable.
    if (this.isV2 && field && field.valueType !== 'text' && preset.type === 'input' && preset.options.multiline) return;
    return field && presetMatchesField(preset, field) ? field : undefined;
  }

  private presetWidget(id: WidgetPresetId, preset: WidgetPreset, key: string): PageLayoutWidget {
    return { widgetId: id, endpointKey: key, title: key, type: preset.type, variant: preset.variant,
      options: { ...preset.options }, grid: { x: 0, y: 0, width: preset.width, height: preset.height } };
  }

  private cardFor(widget: PageLayoutWidget, field: DeviceUiEndpoint): PanelCard {
    const value = field.value;

    return { widget, field, value, display: String(value ?? '—'), draft: this.drafts.get(field.key) ?? String(value ?? ''),
      extras: widget.extraKeys?.flatMap(key => {
        const extra = this.availableFields.find(endpoint => endpoint.key === key);

        return extra ? [{ field: extra, value: extra.value }] : [];
      }), error: this.fieldErrors.get(field.key) ?? '',
      disabled: this.mode === 'preview' && (this.pending.has(field.key) || !this.canControl
        || (this.device?.config.isShared === true && this.device.data.commandEndpointKeys !== null
          && !this.device.data.commandEndpointKeys?.includes(field.key))) };
  }

  private refreshCards(): void {
    this.cards = new Map((this.document?.widgets ?? []).flatMap(widget => {
      const field = this.isV2 ? this.endpoints.find(endpoint => endpoint.key === widget.endpointKey)
        : this.bindings[widget.widgetId] && this.device ? legacyField(this.bindings[widget.widgetId], this.device) : undefined;

      return field ? [[widget.widgetId, this.cardFor(widget, field)] as const] : [];
    }));
    if (this.propertyCard) {
      const live = this.cards.get(this.propertyCard.widget.widgetId);
      // Keep the property draft's seed stable while showing fresh readings.
      if (live) this.propertyCard = { ...live, widget: this.propertyCard.widget };
    }
    this.cd.markForCheck();
    this.changed.emit();
  }

  private rebuildItems(): void {
    const hidden = this.device?.config.hiddenEndpointKeys ?? [];

    this.items = (this.document?.widgets ?? []).filter(widget => !hidden.includes(widget.endpointKey))
      .sort((left, right) => left.grid.y - right.grid.y || left.grid.x - right.grid.x);
  }

  private commit(widgets: PageLayoutWidget[], bindings = this.bindings): void {
    if (!this.document) return;

    const parsed = parsePageWidgets(widgets, this.isV2 ? this.endpoints : undefined, this.document.widgets);

    if (JSON.stringify(parsed) === JSON.stringify(this.document.widgets) && bindings === this.bindings) return;

    this.previous.push({ document: structuredClone(this.document), bindings: structuredClone(this.bindings) });

    if (this.previous.length > 30) this.previous.shift();

    this.document = { ...this.document, widgets: parsed };
    this.bindings = bindings;
    this.dirty = this.serialize() !== this.savedState;
    this.error = '';

    this.rebuildItems();

    this.refreshCards();
  }

  startDrag(): void {
    if (!this.document || this.saving || this.stale || (this.embedded && !this.editingAllowed)) return;

    this.dragOrigin = { items: [...this.items], widgets: this.document.widgets };
  }

  private cancelDragPreview(): void {
    if (!this.dragOrigin) return;
    this.dragOrigin = undefined;
    this.rebuildItems();
  }

  moveDrag(move: PanelSortMove): void {
    if (!this.dragOrigin || this.document?.widgets !== this.dragOrigin.widgets) return;

    const from = this.items.findIndex(widget => widget.widgetId === move.from);
    const to = this.items.findIndex(widget => widget.widgetId === move.to);

    if (from < 0 || to < 0 || from === to) return;

    const items = [...this.items];
    const [widget] = items.splice(from, 1);
    items.splice(to, 0, widget);
    this.items = items;

    // Update the DOM and Sortable indices together before the next collision.
    this.cd.detectChanges();
  }

  finishDrag(canceled: boolean): void {
    const origin = this.dragOrigin;
    this.dragOrigin = undefined;

    if (!origin) return;
    if (canceled || !this.document || this.document.widgets !== origin.widgets
      || this.mode !== 'layout' || this.saving || this.stale || (this.embedded && !this.editingAllowed)) {
      this.rebuildItems();
      this.cd.detectChanges();
      return;
    }

    if (origin.items.every((widget, index) => widget.widgetId === this.items[index]?.widgetId)) return;

    const visible = new Set(this.items.map(widget => widget.widgetId));
    let index = 0;
    let x = 0;
    let y = 0;
    let rowHeight = 0;

    // Keep hidden widgets in their sequence slots and preserve every widget's
    // dimensions. Only coordinates change when the inserted order is packed.
    const widgets = [...origin.widgets].sort((left, right) => left.grid.y - right.grid.y || left.grid.x - right.grid.x)
      .map(widget => visible.has(widget.widgetId) ? this.items[index++] : widget)
      .map(widget => {
        if (x + widget.grid.width > 8) {
          x = 0;
          y += rowHeight;
          rowHeight = 0;
        }

        const placed = { ...widget, grid: { ...widget.grid, x, y } };
        x += widget.grid.width;
        rowHeight = Math.max(rowHeight, widget.grid.height);

        return placed;
      });

    try {
      this.commit(widgets);
    } catch {
      this.rebuildItems();
      this.error = '无法保存这次排序，已恢复原顺序。';
    }

    this.cd.detectChanges();
  }

  private serialize(): string { return JSON.stringify({ document: this.document, bindings: this.bindings }); }
}
