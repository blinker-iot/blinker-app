import { DeviceConsoleService, cloudConsole, canEditConsole, consoleLayout, consoleWriteConflict, installConsole, installedConsoleRevision } from '../../../core/services/device-console.service';
import { CustomPanelEditorComponent } from './custom-panel-editor.component';
import { GenerationDurationComponent } from './generation-duration.component';
import { GenerationCreditsComponent, generationCreditScope } from './generation-credits.component';
import { OriginalAiStudioComponent } from '../../../device/imported-layout/original-ai-studio.component';
import { originalSkin, type OriginalSkin } from '../../../device/imported-layout/imported-document';
import { OriginalLayoutApplyService, OriginalLayoutDraftError, type OriginalLayoutApplication } from './original-layout-apply.service';
import { isOriginalEditing } from './original-layout-editing';
import { originalReadings } from '../../../device/imported-layout/original-binding';
import { panelWriteUnconfirmed } from '../../../core/device-v2/panel-write';
import type { PanelMode } from '../../../core/device-v2/custom-panel';
import { ChangeDetectionStrategy, ChangeDetectorRef, Component, ElementRef, OnDestroy, OnInit, ViewChild } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute } from '@angular/router';

import {
  IonBackButton,
  IonButton,
  IonButtons,
  IonContent,
  IonHeader,
  IonSpinner,
  IonTitle,
  IonToolbar,
  NavController,
} from '@ionic/angular/standalone';

import { Subscription } from 'rxjs';
import { BlinkerDevice } from '../../../core/model/device.model';
import { DataService } from '../../../core/services/data.service';
import { DeviceService } from '../../../core/services/device.service';
import { NoticeService } from '../../../core/services/notice.service';
import { DeviceUiConnection, DeviceUiEndpoint, DeviceUiPort, DeviceUiSnapshot, DeviceUiTelemetryLease, DeviceUiValue } from '../../../core/device-v2/device-ui.port';
import { DeviceV2PageLayoutService } from '../../../core/services/device-v2-page-layout.service';
import type { HistoryPoint } from '../../../core/device-v2/endpoint-history';
import { arrangeTiles, capabilityTiles, displayValue, InterfaceTile, toPageLayout } from './interface-draft';
import { generateAutomaticPageLayout } from '../../../core/device-v2/automatic-page-layout';
import { capabilityDisplayName } from '../../../core/device-v2/display-metadata';
import { readLegacyPanel } from '../../../core/device-v2/legacy-panel';
import { DevicePanelRecord, DevicePanelService } from '../../../core/services/device-panel.service';
import { PageLayoutPanelComponent, type PanelCard } from '../../../device/v2/panel/page-layout-panel';
import { InterfaceGenerationService, type InterfaceGenerationOptions } from './interface-generation.service';
import { interfaceGenerationErrorMessage } from './interface-generation-error';
import { interfaceGenerationOwner } from './interface-generation-owner';
import { UI_THEMES, UiTheme } from '../../../core/device-v2/ui-theme';
import { legacyPreviewCards } from './legacy-preview-cards';

type Method = 'automatic' | 'ai' | 'classic' | 'custom';
type OriginalApproval = { entries: OriginalAiStudioComponent['entries']; scope: string; application?: OriginalLayoutApplication };
const originalDraftWarning = '本机旧版布局已损坏或与同步的布局不匹配。原稿和预览均已保留，请先在设备页核对旧版布局。';
const originalSavedMessage = '已在本机保存旧版 2.0 布局。';
const PREVIEW_HISTORY_LIMIT = 240;

@Component({
  selector: 'app-device-uic', standalone: true, imports: [
                                                  IonBackButton,
                                                  IonButton,
                                                  IonButtons,
                                                  IonContent,
                                                  IonHeader,
                                                  IonSpinner,
                                                  IonTitle,
                                                  IonToolbar,
                                                  FormsModule,
                                                  PageLayoutPanelComponent,
                                                  CustomPanelEditorComponent,
                                                  GenerationDurationComponent,
    GenerationCreditsComponent,
    OriginalAiStudioComponent,
                                                ],
  templateUrl: './device-uic.page.html', styleUrls: ['./device-uic.page.scss'],
  changeDetection: ChangeDetectionStrategy.OnPush,
})

export class DeviceUicPage implements OnInit, OnDestroy {
  readonly id: string;
  readonly backHref: string;
  readonly configurationHref: string;
  readonly returnToDevice: boolean;

  readonly methodGroups: {
    id: string;
    title: string;
    methods: { id: Method; title: string; subtitle: string; icon: string }[];
  }[] = [
    {
      id: 'component',
      title: '组件模式',
      methods: [
        { id: 'automatic', title: '自动适配', subtitle: '根据设备能力生成基础面板', icon: 'fa-sparkles' },
        { id: 'ai', title: 'AI 生成', subtitle: '描述需求，生成个性化面板', icon: 'fa-wand-magic-sparkles' },
        { id: 'classic', title: '手动编辑', subtitle: '添加部件，调整布局与属性', icon: 'fa-grid-4' },
      ],
    },
    {
      id: 'custom',
      title: '自定义模式',
      methods: [
        { id: 'custom', title: '自定义 HTML', subtitle: '用原子组件与 HTML 自由设计独立面板', icon: 'fa-code' },
      ],
    },
  ];

  readonly styles = UI_THEMES;
  style: UiTheme = 'natural';

  get selectedStyle() { return this.styles.find(option => option.id === this.style)!; }
  get previewStyle() { return this.selected === 'ai' || this.selected === 'automatic' ? this.style : null; }

  readonly suggestions = ['把常用开关放在最上面', '以监测数据为主，布局紧凑', '大按钮，方便家人使用'];
  device?: BlinkerDevice;
  selected: Method | null = null;
  originalMode = false;
  originalOpened = false;
  originalApplyMessage = '';
  private readonly plainOriginalSkin = originalSkin();
  private appearanceRead = 0;
  private originalAppearance?: { scope: string; skin: OriginalSkin };
  get originalPreviewSkin(): OriginalSkin {
    if (!this.canPreviewOriginal) return this.plainOriginalSkin;
    return this.originalCheck?.application?.skin
      ?? (this.originalAppearance?.scope === this.originalScope ? this.originalAppearance.skin : this.plainOriginalSkin);
  }
  get originalOffline(): boolean {
    return !this.connectionReady || !this.snapshot?.stateFresh || !!this.snapshot.fromCache;
  }
  get originalBackgrounded(): boolean {
    return !this.destroyed && this.pageVisible && !this.appActive;
  }
  originalCheck?: OriginalApproval;
  get showingOriginal(): boolean { return this.selected === 'ai' && this.isV2 && this.originalMode; }
  get originalScope(): string { return this.generationOwner; }
  get originalEndpoints(): readonly DeviceUiEndpoint[] {
    const snapshot = this.snapshot;
    if (!snapshot?.manifestAccepted || snapshot.accessInvalidated || !this.canEdit) return [];
    const hidden = this.device?.config.hiddenEndpointKeys;
    const visible = snapshot.endpoints.filter(field => !hidden?.includes(field.key));
    return !this.telemetryValues.size || snapshot.fromCache ? visible :
      originalReadings(visible, key => this.telemetryValues.get(key));
  }
  sourceTiles: InterfaceTile[] = [];
  tiles: InterfaceTile[] = [];
  prompt = '';
  adjustment = '';
  summary = '';
  error = '';
  liveError = '';
  loading = false;
  generating = false;
  generated = false;
  saving = false;
  previewCount = 0;
  progressMessage = '';
  generationWarning?: string;
  generationNotice = '';
  private generationController?: AbortController;
  private previousDraft?: { tiles: InterfaceTile[]; summary: string; generated: boolean; warning?: string };
  snapshot?: DeviceUiSnapshot;
  // Aggregate Console CAS token, independent of the layout revision below.
  consoleRevision?: number;
  consoleRefreshRequired = false;
  private consoleSession?: number;
  private saveEpoch = 0;
  private revision = 0;
  private layoutReady = false;
  private fingerprint = '';
  private aiBindings?: string;
  private epoch = 0;
  private refreshVersion = 0;
  private readonly subscriptions = new Subscription();
  private deviceSubscriptions = new Subscription();
  private connection?: DeviceUiConnection;
  private connectionReady = false;
  private pageVisible = true;
  private appActive = true;
  private telemetry?: DeviceUiTelemetryLease;

  private telemetryDetach?: () => void;
  private telemetryKey = '';
  private telemetryEpoch = 0;
  private telemetryValues = new Map<string, DeviceUiValue | undefined>();
  private readonly previewHistory = new Map<string, HistoryPoint[]>();
  private destroyed = false;
  private deviceSession?: number;
  private readonly retiredDevices = new WeakSet<BlinkerDevice>();
  private legacyRecord?: DevicePanelRecord | null;

  @ViewChild(CustomPanelEditorComponent) private customEditor?: CustomPanelEditorComponent;
  @ViewChild(GenerationCreditsComponent) private credits?: GenerationCreditsComponent;
  @ViewChild(OriginalAiStudioComponent) originalStudio?: OriginalAiStudioComponent;
  get creditScope(): string | undefined {
    return this.generationActive && this.device && this.canEdit && !this.device.config.isPreview && !this.device.config.isShared
      ? generationCreditScope(this.data) : undefined;
  }
  generationChanged(running: boolean): void {
    if (this.creditScope) this.credits?.refresh(!running);
  }
  get customReady() { return this.layoutReady; }
  get customRecord() { return this.legacyRecord; }
  get generationActive(): boolean { return !this.destroyed && this.pageVisible && this.appActive; }
  // Token renewal publishes the replacement before persistence. Only block
  // new paid requests, independently of the balance and in-flight generation.
  readonly generationAuthSettled = () => this.deviceSession === this.data.sessionEpoch
    && (!this.data.auth?.accessToken || this.data.isAuthCommitted !== false);
  // Legacy panel reads install the actual widget bindings. Only V2 has a
  // separate accepted manifest from which it can safely generate while loading.
  get waitingForLegacyPanel(): boolean { return !this.isV2 && !this.layoutReady; }
  private get generationOwner(): string {
    return interfaceGenerationOwner(this.device, this.data.sessionEpoch, this.fingerprint);
  }

  // The editor's busy event also covers generation. Cancelling an HTTP
  // generation is safe on exit; a save still needs to settle first.
  get backDisabled(): boolean {
    return this.selected === 'custom' ? !!this.customEditor?.saving : this.saving;
  }

  canDeactivate(): Promise<boolean> | boolean { return this.customEditor?.canDeactivate() ?? !this.saving; }
  @ViewChild('studioContent') private content?: IonContent;
  @ViewChild('previewPanel') private previewPanel?: ElementRef<HTMLElement>;
  constructor(route: ActivatedRoute, private readonly nav: NavController,
    private readonly data: DataService,
    private readonly devices: DeviceService, private readonly notice: NoticeService,
    private readonly deviceUi: DeviceUiPort, private readonly pageLayouts: DeviceV2PageLayoutService,
    private readonly generation: InterfaceGenerationService, private readonly cd: ChangeDetectorRef,
    private readonly panels: DevicePanelService, private readonly consoles: DeviceConsoleService,
    private readonly originalLayouts?: OriginalLayoutApplyService) {
    this.id = route.snapshot.paramMap.get('id') || '';
    this.returnToDevice = route.snapshot.data['returnToDevice'] === true;
    this.backHref = this.id ? `/device-manager/${encodeURIComponent(this.id)}` : '/home/device';
    this.configurationHref = `/device-manager/${encodeURIComponent(this.id)}/uic`;

    const method = route.snapshot.data['method'];
    this.selected = method === 'automatic' || method === 'ai' || method === 'custom' ? method : null;
  }

  get canEdit(): boolean { return canEditConsole(this.device); }

  get isV2(): boolean { return this.device?.config.mode === 'bbp2'; }

  chooseOriginal(original: boolean): void {
    if (this.saving || this.generating || this.originalStudio?.busy) return;
    this.cancelOriginalApply();
    this.originalMode = original;
    this.originalOpened ||= original;
    void this.readOriginalAppearance();
  }

  private async readOriginalAppearance(): Promise<void> {
    const version = ++this.appearanceRead;
    this.originalAppearance = undefined;
    if (!this.canPreviewOriginal || !this.originalLayouts || isOriginalEditing(this.id)) return;
    const device = this.device!, scope = this.originalScope;
    const current = () => version === this.appearanceRead && device === this.device
      && this.canPreviewOriginal && this.originalScope === scope && !this.originalCheck;
    try {
      // Only retain the display values. Confirmation always checks the latest
      // source, local edits and permissions again, even for a cached preview.
      const preview = await this.originalLayouts.prepare(device);
      if (!current() || !preview?.skin) return;
      if (this.originalApplyMessage === originalDraftWarning) this.originalApplyMessage = '';
      this.originalAppearance = { scope, skin: preview.skin };
      this.render();
    } catch (error) {
      if (current() && error instanceof OriginalLayoutDraftError) {
        this.originalApplyMessage = originalDraftWarning;
        this.render();
      }
    }
  }

  private get canPreviewOriginal(): boolean {
    const device = this.device;
    return this.showingOriginal && this.generationActive && !this.saving && !this.generating
      && !!this.data.auth?.uuid && !!this.data.auth?.accessToken && this.data.isAuthCommitted
      && this.deviceSession === this.data.sessionEpoch && !!device && this.data.device.dict[this.id] === device
      && !device.config.isShared && !device.config.isPreview && !device.config.disabled
      && device.config.canEditConsole !== false && device.config.panelMode !== 'custom'
      && !!this.snapshot?.manifestAccepted && !!this.snapshot.manifestFingerprint && !this.snapshot.accessInvalidated;
  }

  // The local board can be previewed while the Console read is pending. Its
  // result may still switch panel mode, hide a field or revoke editing.
  get originalConsoleNeedsRead(): boolean {
    return this.showingOriginal && cloudConsole(this.device) && (!this.layoutReady || this.consoleRefreshRequired
      || this.consoleSession !== this.data.sessionEpoch || this.consoleRevision === undefined || this.aiConsoleChanged);
  }

  get canApplyOriginal(): boolean {
    return this.canPreviewOriginal && !this.originalConsoleNeedsRead;
  }

  dismissOriginalApply(): void {
    // Starting a check retires any in-flight background read. If the user
    // cancels before either one provided a skin, restore only the appearance.
    // Leaving the page or losing access must never start a read.
    const check = this.originalCheck;
    this.cancelOriginalApply();
    if (check && !check.application && this.originalAppearance?.scope !== check.scope
      && this.originalScope === check.scope && this.canPreviewOriginal) void this.readOriginalAppearance();
  }

  cancelOriginalApply(): void {
    this.originalCheck = undefined;
    this.originalApplyMessage = '';
  }

  onOriginalPreviewChanged(): void {
    if (this.originalApplyMessage === originalSavedMessage) this.originalApplyMessage = '';
  }

  private currentOriginalApproval(check: OriginalApproval, fields = this.originalEndpoints): boolean {
    const studio = this.originalStudio;
    return this.canApplyOriginal && this.originalScope === check.scope && studio?.entries === check.entries
      && !studio.busy && studio.matchesPreview(check.scope, fields);
  }

  async prepareOriginalApply(): Promise<void> {
    const studio = this.originalStudio;
    if (!studio?.entries.length || this.originalCheck || !this.originalLayouts) return;
    const check = { entries: studio.entries, scope: this.originalScope };
    if (!this.currentOriginalApproval(check)) return;
    if (isOriginalEditing(this.id)) {
      this.originalApplyMessage = '设备页正在编辑旧版布局，请先保存或退出编辑。';
      return;
    }
    this.originalCheck = check;
    this.appearanceRead++;
    this.originalApplyMessage = '';
    let application: OriginalLayoutApplication | undefined;
    let invalidDraft = false;
    try {
      application = await this.originalLayouts.prepare(this.device!);
    } catch (error) { invalidDraft = error instanceof OriginalLayoutDraftError; }
    if (this.originalCheck !== check) return;
    if (application && this.currentOriginalApproval(check)) {
      this.originalCheck = { ...check, application };
      if (application.skin) this.originalAppearance = { scope: check.scope, skin: application.skin };
    } else {
      this.originalCheck = undefined;
      this.originalApplyMessage = invalidDraft ? originalDraftWarning : '暂时无法核对这台设备的旧版布局。预览已保留，请稍后重试。';
    }
    this.render();
  }

  async confirmOriginalApply(): Promise<void> {
    const check = this.originalCheck;
    if (!check?.application) return;
    this.originalCheck = undefined;
    let saved = false;
    try {
      const fields = this.originalEndpoints;
      if (this.currentOriginalApproval(check, fields)) saved = check.application.confirm(check.entries, fields);
    } catch { /* Never discard a proposal on storage failure. */ }
    if (!saved) {
      this.originalApplyMessage = '未能应用，预览已保留。请检查设备资料、编辑状态和本机可用空间后重试。';
      return;
    }
    this.originalApplyMessage = originalSavedMessage;
    try {
      await this.nav.navigateRoot('/device/' + encodeURIComponent(this.id));
    } catch { /* The layout is saved even if the device page cannot open. */ }
  }

  backToDevice(): void {
    void this.nav.navigateBack(`/device/${encodeURIComponent(this.id)}`);
  }

  get missingCapabilityMessage(): string {
    if (!this.isV2) return '尚无可用组件，请等待设备数据或在编辑页面添加部件。';

    return this.snapshot?.manifestAccepted
      ? '已读取的设备能力中没有可生成的控制或数据组件，请检查设备能力配置。'
      : '尚未识别到设备能力，请连接设备并重新读取。';
  }

  // Live readings can change during a save. Account, editor visit, authority
  // and visible controls must still belong to the submitted AI draft.
  private aiApplyScope(): string {
    const device = this.device, auth = this.data.auth;
    if (!this.generationActive || this.selected !== 'ai' || this.showingOriginal || !this.generated
      || !auth?.accessToken || this.data.isAuthCommitted === false || !device || !this.canEdit
      || this.deviceSession !== this.data.sessionEpoch || device !== this.data.device?.dict?.[this.id]
      || device.config.isPreview || device.config.disabled || device.config.canEditConsole === false) return '';
    const account = auth.uuid ? generationCreditScope(this.data) : undefined;
    if (auth.uuid && !account) return '';
    const bindings = this.isV2 ? this.visibleBindings() : undefined;
    if (this.isV2 && (!bindings || this.aiBindings !== bindings)) return '';
    return JSON.stringify([this.epoch, account, device.tenantId, device.config.mode, !!device.config.isShared,
      cloudConsole(device), this.style, bindings]);
  }

  // Another screen can install a new Console without changing the visible
  // fields. Keep this draft, but never submit its obsolete revision.
  get aiConsoleChanged(): boolean {
    return this.selected === 'ai' && !!this.device && cloudConsole(this.device)
      && this.consoleRevision !== undefined && installedConsoleRevision(this.device) !== this.consoleRevision;
  }

  get canApply(): boolean {
    if (this.selected === 'ai' && (this.aiConsoleChanged || !this.aiApplyScope())) return false;
    return !this.showingOriginal && this.generationActive && !!this.selected && !!this.device && this.canEdit && !this.saving && !this.generating
      && (this.selected === 'classic' || (!!this.tiles.length && this.layoutReady
        && (!cloudConsole(this.device) || this.consoleRevision !== undefined && this.consoleSession === this.data.sessionEpoch)
        && ((this.selected === 'automatic' && this.isV2) || this.generated)));
  }

  get panelCards(): PanelCard[] {
    if (!this.device || !this.tiles.length) return [];
    if (!this.isV2) return legacyPreviewCards(this.tiles, this.device);
    if (!this.snapshot?.manifestAccepted) return [];

    const layout = this.selected === 'automatic'
      ? generateAutomaticPageLayout(this.snapshot, this.style, this.device.config.hiddenEndpointKeys)
      : toPageLayout(this.tiles, this.snapshot, 1, this.previewStyle || undefined);

    return layout.widgets.map(widget => {
      const field = this.snapshot!.endpoints.find(field => field.key === widget.endpointKey)!;

      const extras = widget.extraKeys?.flatMap(key => {
        const extra = this.snapshot!.endpoints.find(field => field.key === key);

        return extra ? [{ field: extra, value: this.previewValue(extra) }] : [];
      });

      const value = this.previewValue(field);

      // Match DeviceV2Page.fieldTitle: a raw endpoint key leaves the title dynamic.
      return { widget: { ...widget, title: capabilityDisplayName(this.device,
        { key: field.key, kind: field.manifestKind, type: field.manifestType, valueType: field.valueType },
        widget.title === field.key ? undefined : widget.title) },
        field, value, extras, history: this.previewHistory.get(field.key), display: displayValue(value),
        draft: value == null ? '' : String(value), error: '', disabled: false };
    });
  }

  get widgetCount(): number {
    try { const widgets = JSON.parse(this.device?.config.layouter || '{}').dashboard; return Array.isArray(widgets) ? widgets.length : 0; } catch { return 0; }
  }

  ngOnInit(): void {
    this.bindDevice();
    // Account reset emits false before restored inventory. Retire the previous
    // generation then, not only when the new account finishes loading.
    this.subscriptions.add(this.data.userDataLoader.subscribe(() => { this.bindDevice(); this.render(); }));
    this.subscriptions.add(this.data.authDataChanged?.subscribe(() => { this.bindDevice(); this.render(); }));
    this.subscriptions.add(this.data.authTokensRenewed?.subscribe(() => this.render()));
    this.subscriptions.add(this.data.deviceDataLoader?.subscribe(() => this.bindDevice()));

    this.subscriptions.add(this.deviceUi.appActive.subscribe(active => {
      const resumed = !this.appActive && active;
      this.appActive = active;
      if (!active) {
        this.cancelOriginalApply();
        this.originalStudio?.interruptGeneration();
      }
      if (!active || resumed) void this.readOriginalAppearance();
      if (!active) {
        if (this.saving && this.selected === 'ai') this.epoch++;
        this.cancelGeneration(true);
      }

      this.refreshPreviewTelemetry();
      this.render();
    }));
  }

  ionViewWillEnter(): void {
    const returning = !this.pageVisible;
    this.pageVisible = true;
    this.render();

    this.bindDevice();
    if (returning && this.showingOriginal) void this.readOriginalAppearance();

    if (this.selected && this.selected !== 'classic' && this.isV2 && !this.connection) void this.refreshCapabilities();
    if (this.selected === 'ai' && this.waitingForLegacyPanel && !this.loading && !this.consoleRefreshRequired) {
      void this.loadLegacyPanel();
    }
  }

  ionViewDidLeave(): void {
    this.pageVisible = false;
    this.appearanceRead++;
    this.originalAppearance = undefined;
    this.cancelOriginalApply();
    this.originalStudio?.interruptGeneration();

    this.releasePreviewTelemetry();
    this.cancelGeneration(true);
    this.customEditor?.cancel();
    this.epoch++;
    this.refreshVersion++;

    this.generating = false;
    this.loading = false;

    this.connection?.close();

    this.connection = undefined;
    this.render();
  }

  ngOnDestroy(): void {
    this.pageVisible = false;
    this.cancelOriginalApply();
    this.originalStudio?.interruptGeneration();
    this.cancelGeneration();

    this.destroyed = true;
    this.saveEpoch++;

    this.releasePreviewTelemetry();
    this.epoch++;
    this.refreshVersion++;
    this.subscriptions.unsubscribe();
    this.deviceSubscriptions.unsubscribe();
    this.connection?.close();
  }

  selectMethod(method: Method): void {
    if (!this.device || this.saving || this.generating || !this.canEdit) return;

    if (method === 'classic') {
      void this.nav.navigateForward(`/device/${encodeURIComponent(this.id)}/edit`);

      return;
    }

    void this.nav.navigateForward(`${this.configurationHref}/${method}`);
  }

  chooseStyle(style: UiTheme): void {
    if (this.generating || this.saving || style === this.style) return;

    this.style = style;
    this.generated = false;
    this.generationWarning = undefined;
    this.generationNotice = '';
    this.summary = '';
    this.error = '';
    this.tiles = arrangeTiles(this.sourceTiles, style);
  }

  useSuggestion(suggestion: string): void { if (!this.generating && !this.saving) this.prompt = suggestion; }

  async refreshCapabilities(): Promise<void> {
    if (!this.device || this.loading || this.generating || this.saving) return;
    if (!this.isV2) {
      if (this.selected === 'ai' && this.generationActive && !this.layoutReady) await this.loadLegacyPanel();
      return;
    }

    try {
      this.releasePreviewTelemetry();
      this.connection?.close();

      this.connection = this.deviceUi.openConnection(this.device.deviceName);

      this.refreshPreviewTelemetry();

      // The accepted manifest is already observed through watchState. A live device
      // connection may take much longer than the layout read, or stay offline.
      const connection = this.connection;

      void connection.ready.catch(() => {
        if (this.connection === connection && this.selected && !this.destroyed && !this.sourceTiles.length) {
          this.error = '设备能力尚未就绪，请连接设备后重新读取。';

          this.render();
        }
      });
    } catch {
      if (!this.layoutReady) this.consoleRefreshRequired = true;
      this.error = '设备能力或已保存布局暂不可用，请确认设备连接后重试。';

      this.render();

      return;
    }

    await this.readLayout();
  }

  private async readLayout(): Promise<void> {
    if (!this.device || !this.isV2) return;

    if (this.selected === 'custom' && !cloudConsole(this.device)) { this.layoutReady = true; this.render(); return; }

    const version = ++this.refreshVersion;

    if (this.showingOriginal && cloudConsole(this.device)) this.cancelOriginalApply();
    this.loading = true;
    this.layoutReady = false;
    this.error = '';

    this.render();

    try {
      const device = this.device;
      const epoch = this.data.sessionEpoch;
      const source = cloudConsole(device) ? await this.consoles.get(device.deviceName) : undefined;

      if (version !== this.refreshVersion || epoch !== this.data.sessionEpoch) return;
      if (source) installConsole(device, source);
      this.syncAiInputs();

      const record = source ? consoleLayout(source) : await this.pageLayouts.get(device.deviceName);

      if (version !== this.refreshVersion) return;

      this.revision = record?.revision || 0;
      this.consoleRevision = source?.revision;
      this.consoleSession = source ? epoch : undefined;
      this.consoleRefreshRequired = false;
      this.layoutReady = true;
    } catch {
      if (version === this.refreshVersion) {
        this.consoleRefreshRequired = true;
        this.error = '设备能力或已保存布局暂不可用，请确认设备连接后重试。';
      }
    } finally {
      if (version === this.refreshVersion) { this.loading = false; this.render(); }
    }
  }

  async generate(refining = false): Promise<void> {
    if (this.showingOriginal) return;
    this.syncAiInputs();
    const prompt = refining ? this.adjustment.trim() : this.prompt.trim() || this.selectedStyle.prompt;

    if (refining && (!this.generated || !this.isV2 || !prompt)) return;

    const base = refining ? { tiles: this.tiles, summary: this.summary } : undefined;

    if (!this.generationActive || this.selected !== 'ai' || !this.device || !this.canEdit) return;
    if (this.generating || this.saving || this.waitingForLegacyPanel) return;
    if (this.device.config.isPreview) { this.error = '体验设备可预览布局，请登录并选择自己的设备后使用 AI 生成。'; return; }
    if (!this.data.auth?.accessToken) { this.error = '请先登录后使用 AI 生成。'; return; }
    if (!this.generationAuthSettled()) return;

    if (!this.sourceTiles.length) {
      this.error = this.missingCapabilityMessage;

      this.render();

      return;
    }

    if (!prompt || prompt.length > 1200) return;
    if (this.sourceTiles.length > 64) { this.error = 'AI 生成最多支持 64 个组件，请使用自动适配或经典编辑器。'; return; }

    const epoch = ++this.epoch;
    const owner = this.generationOwner;
    const controller = new AbortController();

    this.generationController = controller;
    this.generationNotice = '';
    this.previousDraft = { tiles: this.tiles, summary: this.summary, generated: this.generated, warning: this.generationWarning };
    this.previewCount = 0;
    this.progressMessage = '';
    this.generating = true;
    this.generationChanged(true);
    this.generated = false;
    this.generationWarning = undefined;
    this.summary = '';
    this.error = '';

    this.render();
    this.scrollToPreview();

    const current = () => {
      if (this.generationController !== controller || epoch !== this.epoch || !this.generationActive || owner !== this.generationOwner) return false;
      this.syncAiInputs();
      return epoch === this.epoch;
    };
    try {
      const options: InterfaceGenerationOptions = {
        signal: controller.signal,
        base,
        snapshot: this.isV2 ? this.snapshot : undefined,
        onProgress: message => {
          if (!current()) return;

          this.progressMessage = message;

          this.render();
        },
        onPreview: result => {
          if (!current()) return;

          this.tiles = this.withLiveValues(result.tiles);
          this.previewCount = result.tiles.length;
          this.generationWarning = result.warning;

          this.render();
        },
      };

      const result = await (base && this.snapshot
        ? this.generation.refine(prompt, this.sourceTiles, this.style, { ...options, base, snapshot: this.snapshot })
        : this.generation.generate(prompt, this.sourceTiles, this.style, options));

      if (!current()) return;
      this.tiles = this.withLiveValues(result.tiles);
      this.summary = result.summary;
      this.generationWarning = result.warning;
      this.generated = true;

      if (refining && !result.warning) this.adjustment = '';

      this.previousDraft = undefined;
    } catch (error) {
      if (current()) {
        this.restoreDraft();

        this.error = interfaceGenerationErrorMessage(error)
          + (this.generated ? '上一次预览已保留。' : '');
      }
    } finally {
      if (epoch === this.epoch) {
        this.generating = false;
        this.generationController = undefined;
        this.progressMessage = '';
        this.previewCount = 0;
        this.generationChanged(false);
        this.render();
      }
    }
  }

  cancelGeneration(notify = false): void {
    if (!this.generating) return;

    this.epoch++;
    this.generationController?.abort();

    this.generationController = undefined;
    this.generating = false;
    this.generationChanged(false);
    this.previewCount = 0;
    this.progressMessage = '';

    this.restoreDraft();
    if (notify) this.generationNotice = '已停止等待，' + (this.generated ? '上一次预览已保留。' : '已恢复基础预览。')
      + '已发出的请求仍可能消耗额度。';
    this.render();
  }

  private restoreDraft(): void {
    if (this.previousDraft) {
      this.tiles = this.withLiveValues(this.previousDraft.tiles);
      this.summary = this.previousDraft.summary;
      this.generated = this.previousDraft.generated;
      this.generationWarning = this.previousDraft.warning;
      this.previousDraft = undefined;
    }
  }

  private withLiveValues(tiles: InterfaceTile[]): InterfaceTile[] {
    const source = new Map(this.sourceTiles.map(tile => [tile.id, tile]));

    return tiles.map(tile => ({ ...tile, value: source.get(tile.id)?.value ?? tile.value, level: source.get(tile.id)?.level ?? tile.level }));
  }

  private scrollToPreview(): void {
    this.previewPanel?.nativeElement.scrollIntoView?.({
      behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'start',
    });
  }

  async apply(): Promise<void> {
    this.syncAiInputs();
    if (!this.canApply || !this.device) return;

    if (this.selected === 'classic') {
      await this.nav.navigateForward(`/device/${encodeURIComponent(this.id)}/edit`);

      return;
    }

    const device = this.device;

    const session = this.data.sessionEpoch, owner = this.generationOwner, operation = ++this.saveEpoch;
    const account = this.data.auth?.uuid;
    const scope = this.selected === 'ai' ? this.aiApplyScope() : undefined;
    const sameOperation = () => operation === this.saveEpoch && !this.destroyed && this.device === device
      && session === this.data.sessionEpoch && owner === this.generationOwner;
    // A submitted write still settles. Once detached it cannot reinstall a
    // stale Console, activate the theme or navigate on a later visit.
    let detached = false;
    const current = () => {
      if (!sameOperation() || detached) return false;
      if (scope !== undefined && (scope !== this.aiApplyScope()
        || (cloudConsole(device) && installedConsoleRevision(device) !== this.consoleRevision))) detached = true;
      return !detached;
    };
    this.saving = true;
    this.error = '';
    this.generationNotice = '';

    this.render();

    let layoutSaved = false;

    try {
      const component = !this.isV2 ? 'Layouter2Component' : 'DeviceV2';
      const config: { component: string; layouter?: string; panelMode: PanelMode } = { component, panelMode: 'normal' };

      if (this.isV2) {
        const candidate = this.selected === 'automatic'
          ? {
              ...generateAutomaticPageLayout(this.snapshot!, this.style, device.config.hiddenEndpointKeys),
              revision: Math.max(1, this.revision),
            }

          : toPageLayout(this.tiles, this.snapshot!, this.revision, this.previewStyle || undefined);

        if (cloudConsole(device)) {
          const epoch = this.data.sessionEpoch;

          const source = await this.consoles.save(device.deviceName,
            { layout: candidate, uiConfig: { panelMode: 'normal' } }, this.consoleRevision!);

          if (epoch !== this.data.sessionEpoch || !current()) return;

          if (scope !== undefined && (source.revision <= this.consoleRevision!
            || source.layout?.manifestFingerprint !== candidate.manifestFingerprint
            || !source.capabilities.canEditConsole)) {
            detached = true;
            return;
          }
          installConsole(device, source);
          this.revision = source.layout?.revision || 0;
          this.consoleRevision = source.revision;
        } else {
          const record = await this.pageLayouts.saveCandidate(device.deviceName, candidate, this.snapshot!.endpoints, this.revision);

          if (!current()) return;
          this.revision = record.revision;
        }

        layoutSaved = true;
      } else {
        const legacy = readLegacyPanel(device);
        const widgets = this.panelCards.map(card => card.widget);

        const record = await this.panels.save(device,
          { schemaVersion: 1, columns: 8, widgets, style: this.style }, legacy.bindings, this.legacyRecord?.revision ?? 0);

        if (!current()) return;
        this.legacyRecord = record;
        this.panels.install(device, record);
      }

      const saved = !this.isV2 || cloudConsole(device) || device.config.isPreview || await this.devices.saveDeviceConfig(device, config);

      if (!current()) return;
      if (!saved) throw new Error('config-save-failed');

      Object.assign(device.config, config);
      let switched = true;
      if (this.selected === 'ai' && this.isV2 && account && this.originalLayouts
        && !device.config.isShared && !device.config.isPreview) {
        const sameOwner = () => current() && this.data.auth?.uuid === account && !this.snapshot?.accessInvalidated;
        if (!sameOwner()) return;
        switched = await this.originalLayouts.selectModern(device, sameOwner);
        if (!sameOwner()) return;
      }
      device.subject.next({ key: 'component', value: component, source: 'device-uic' });
      // The write is committed. A toast or route failure must not suggest repeating it.
      const savedMessage = switched ? '新界面已应用' : '新版布局已保存，请在设备主题中切换到新版。';
      try { await this.notice.showToast(savedMessage); } catch { /* Still open the device page. */ }
      if (!current()) return;
      try {
        if (await this.nav.navigateRoot(`/device/${encodeURIComponent(this.id)}`) !== false) return;
      } catch { /* The editor is still open. Keep the confirmed save visible here. */ }
      if (current()) this.generationNotice = switched ? '新界面已应用，请返回设备页查看，无需再次保存。' : savedMessage;
    } catch (error) {
      if (!current()) return;
      const code = (error as { code?: string })?.code;

      if (panelWriteUnconfirmed(error) && !layoutSaved) {
        this.layoutReady = false;
        this.consoleRevision = undefined;
        this.consoleRefreshRequired = true;
        this.error = '保存结果尚未确认。当前预览已保留，请恢复连接后重新读取。';
      } else if (consoleWriteConflict(error) || code === 'DEVICE_V2_PAGE_LAYOUT_CONFLICT' || code === 'DEVICE_PANEL_CONFLICT') {
        this.layoutReady = false;
        this.consoleRevision = undefined;
        this.consoleRefreshRequired = true;
        this.error = '界面已在其他位置更新，请重新读取后确认。当前预览已保留。';
      } else this.error = layoutSaved ? '布局已保存，但界面切换失败，请重试应用。' : '保存失败，当前界面未切换。请重试应用。';
    } finally {
      if (sameOperation()) {
        this.saving = false;
        if (detached) {
          this.syncAiInputs();
          this.consoleRevision = undefined;
          this.layoutReady = false;
          this.consoleRefreshRequired = true;
          this.error = '页面、权限或组件已变化，保存结果需重新读取确认。';
        }
        this.render();
      }
    }
  }

  private bindDevice(): void {
    // A logout may publish the new session before replacing its inventory.
    // Never load the prior account's object, even for the same logical ID.
    if (this.device && this.deviceSession !== this.data.sessionEpoch) this.retiredDevices.add(this.device);
    const candidate = this.data.device?.dict?.[this.id];
    const device = candidate && !this.retiredDevices.has(candidate) ? candidate : undefined;
    if (device === this.device && this.deviceSession === this.data.sessionEpoch) {
      this.syncAiInputs();
      return;
    }

    // Inventory refresh replaces the device object, retaining config and
    // event stream for the same owner. Keep only this in-page draft. A new
    // manifest still invalidates generated widgets, and save needs a fresh read.
    const old = this.device;
    const keepDraft = this.selected === 'ai' && this.isV2 && !!old && !!device
      && this.deviceSession === this.data.sessionEpoch && !!old.tenantId && old.tenantId === device.tenantId
      && old.id === device.id && old.deviceName === device.deviceName && old.cloudEnabled === device.cloudEnabled
      && old.subject === device.subject && old.config === device.config && device.config.isShared === false
      && !device.config.disabled && !device.config.isPreview;
    this.deviceSession = this.data.sessionEpoch;
    this.saveEpoch++;
    this.saving = false;

    this.cancelGeneration();
    this.refreshVersion++;
    this.deviceSubscriptions.unsubscribe();

    this.deviceSubscriptions = new Subscription();

    this.epoch++;
    this.connection?.close();

    this.connection = undefined;
    this.connectionReady = false;

    this.releasePreviewTelemetry();
    this.previewHistory.clear();

    this.device = device;
    this.appearanceRead++;
    this.originalAppearance = undefined;
    this.cancelOriginalApply();
    if (!keepDraft) {
      this.originalMode = false;
      this.originalOpened = false;
      this.prompt = '';
      this.adjustment = '';
      this.style = 'natural';
      this.fingerprint = '';
      this.aiBindings = undefined;
      this.summary = '';
      this.generated = false;
      this.generationWarning = undefined;
    }
    this.previousDraft = undefined;
    this.legacyRecord = undefined;
    this.progressMessage = '';
    this.generationNotice = '';
    this.previewCount = 0;
    this.snapshot = undefined;
    this.error = '';
    this.layoutReady = false;
    this.revision = 0;
    this.consoleRevision = undefined;
    this.consoleRefreshRequired = false;
    this.consoleSession = undefined;
    this.loading = false;
    this.generating = false;
    this.sourceTiles = device ? capabilityTiles(device) : [];
    if (!this.generated) this.tiles = arrangeTiles(this.sourceTiles, this.previewStyle || undefined);

    if (device && !this.isV2) void this.loadLegacyPanel();
    if (device && this.isV2 && !device.config.component && !this.selected) void this.readLayout();

    if (device && this.isV2) {
      if (this.selected === 'ai') this.deviceSubscriptions.add(device.subject.subscribe(event => {
        if (event?.key === 'hiddenEndpointKeys') this.syncAiInputs();
      }));
      this.deviceSubscriptions.add(this.deviceUi.watchConnection(device.deviceName).subscribe(state => {
        this.connectionReady = state === 'ready';

        this.refreshPreviewTelemetry();
        this.render();
      }));

      this.deviceSubscriptions.add(this.deviceUi.watchEvents(device.deviceName).subscribe(event => {
        if (!this.pageVisible || !this.appActive || !this.selected) return;

        for (const [key, value] of Object.entries(event.values)) this.recordPreviewValue(key, value);

        this.render();
      }));
    }

    if (device && this.isV2) this.deviceSubscriptions.add(this.deviceUi.watchState(device.deviceName).subscribe({
      next: snapshot => {
        const firstSnapshot = !this.snapshot;
        const accessChanged = !!this.snapshot?.accessInvalidated !== !!snapshot.accessInvalidated;
        this.snapshot = snapshot;

        const fingerprint = snapshot.manifestAccepted ? snapshot.manifestFingerprint || '' : '';
        const changed = fingerprint !== this.fingerprint;

        this.fingerprint = fingerprint;

        if (changed) {
          this.cancelOriginalApply();
          this.saveEpoch++;
          this.saving = false;
          this.cancelGeneration();
          this.previewHistory.clear();

          this.generated = false; this.summary = ''; this.generationWarning = undefined; this.layoutReady = false;
          this.generationNotice = '';

          if (fingerprint && this.selected && this.connection) void this.readLayout();
        }

        if (this.selected === 'ai') this.syncAiInputs(true);
        else {
          this.sourceTiles = capabilityTiles(device, snapshot, this.selected === 'custom');
          this.tiles = arrangeTiles(this.sourceTiles, this.previewStyle || undefined);
        }

        // An inventory refresh may replace the device without changing the manifest.
        // Re-read its appearance once on rebind, never on each sensor update.
        if (accessChanged) this.cancelOriginalApply();
        if (this.showingOriginal && (firstSnapshot || changed || accessChanged)) void this.readOriginalAppearance();

        if (this.pageVisible && this.appActive) {
          for (const field of snapshot.endpoints) {
            if (field.role !== 'event') this.recordPreviewValue(field.key, field.value, true);
          }
        }

        this.refreshPreviewTelemetry();
        this.render();
      },
      error: () => { this.error = '无法读取设备能力，请重新连接'; this.render(); },
    }));

    if (device && this.isV2 && this.selected && this.pageVisible) void this.refreshCapabilities();

    this.render();
  }

  // Keep the endpoint binding and the fields sent by workflowManifest, even
  // when the manifest fingerprint is unchanged. Exclude live samples.
  private visibleBindings(): string {
    const snapshot = this.snapshot;
    if (!snapshot?.manifestAccepted || snapshot.accessInvalidated || !this.canEdit || this.device?.config.disabled) return '';
    const hidden = new Set(this.device?.config.hiddenEndpointKeys);
    return JSON.stringify(snapshot.endpoints.filter(field => !hidden.has(field.key))
      .map(field => [field.id, field.key, field.role, field.valueType, field.readable, field.writable,
        field.notifies, field.minimum, field.maximum, field.step, field.maxLength, field.unit, field.choices]));
  }

  private syncAiInputs(updateReadings = false): void {
    if (this.selected !== 'ai' || !this.device || !this.isV2 || !this.snapshot) return;
    // The original editor also checks its own field types and session.
    if (this.originalCheck && !this.currentOriginalApproval(this.originalCheck)) {
      this.cancelOriginalApply();
      this.render();
    }
    const bindings = this.visibleBindings();
    const changed = bindings !== this.aiBindings;
    if (!changed && !updateReadings) return;
    // The original studio rebuilds its proposal when visible bindings change.
    // Discard the pending approval before it can lock the replacement preview.
    if (changed) {
      this.cancelOriginalApply();
      this.generationNotice = '';
    }
    this.aiBindings = bindings;
    this.sourceTiles = bindings ? capabilityTiles(this.device, this.snapshot) : [];
    if (changed && (this.generated || this.generating)) {
      this.cancelGeneration();
      this.generated = false;
      this.summary = this.progressMessage = '';
      this.previewCount = 0;
      this.generationWarning = undefined;
      this.error = this.canEdit ? '可见组件已变化，原预览无法应用。请核对当前组件后重新生成。'
        : '当前账号已无编辑权限，原预览无法应用。';
    }
    this.tiles = this.generated || this.generating ? this.withLiveValues(this.tiles)
      : arrangeTiles(this.sourceTiles, this.previewStyle || undefined);
    if (changed) this.render();
  }

  private render(): void { if (!this.destroyed) this.cd.markForCheck(); }

  private previewValue(field: DeviceUiEndpoint): DeviceUiValue | undefined {
    if (this.telemetryValues.has(field.key)) return this.telemetryValues.get(field.key);

    const event = field.role === 'event' ? this.previewHistory.get(field.key)?.at(-1) : undefined;

    return event ? event.value : field.value;
  }

  private recordPreviewValue(key: string, value: DeviceUiValue | undefined, onlyChanges = false): void {
    if (value === undefined || value instanceof Uint8Array) return;

    const points = this.previewHistory.get(key) ?? [];

    if (onlyChanges && points.at(-1)?.value === value) return;

    this.previewHistory.set(key, [...points.slice(-(PREVIEW_HISTORY_LIMIT - 1)), { at: Date.now(), value }]);
  }

  private refreshPreviewTelemetry(): void {
    if (this.destroyed || !this.pageVisible || !this.appActive || !this.selected || !this.isV2
      || !this.connection || !this.connectionReady || !this.snapshot?.manifestAccepted
      || this.deviceUi.isBleDirect(this.device!.deviceName)) {
      this.releasePreviewTelemetry();

      return;
    }

    const fields = this.snapshot.endpoints.filter(field => field.role === 'property'
      && field.readable && !field.writable && field.telemetryMinimumIntervalMs);

    if (!fields.length) {
      this.releasePreviewTelemetry();

      return;
    }

    const keys = fields.map(field => field.key).sort();
    const interval = Math.max(1000, ...fields.map(field => field.telemetryMinimumIntervalMs!));
    const key = JSON.stringify([this.device!.deviceName, this.fingerprint, interval, keys]);

    if (key === this.telemetryKey) return;

    this.releasePreviewTelemetry();

    this.telemetryKey = key;

    const epoch = this.telemetryEpoch;

    void this.deviceUi.openTelemetry(this.device!.deviceName, keys, interval).then(lease => {
      if (epoch !== this.telemetryEpoch || this.destroyed) {
        void lease.close().catch(() => undefined);

        return;
      }

      this.telemetry = lease;

      this.telemetryDetach = lease.subscribe(snapshot => {
        if (epoch !== this.telemetryEpoch) return;

        this.telemetryValues = new Map(snapshot.active ? Object.entries(snapshot.values) : []);

        for (const [key, value] of this.telemetryValues) this.recordPreviewValue(key, value);

        this.liveError = '';

        this.render();
      });
    }).catch(() => {
      if (epoch !== this.telemetryEpoch) return;

      this.liveError = '实时读数暂不可用，请检查设备连接后刷新。';

      this.render();
    });
  }

  private releasePreviewTelemetry(): void {
    this.telemetryEpoch++;

    this.telemetryKey = '';

    this.telemetryDetach?.();

    this.telemetryDetach = undefined;

    const lease = this.telemetry;

    this.telemetry = undefined;

    this.telemetryValues.clear();

    this.liveError = '';

    if (lease) void lease.close().catch(() => undefined);
  }

  private async loadLegacyPanel(): Promise<void> {
    const device = this.device;

    if (!device) return;

    const version = ++this.refreshVersion;
    const current = () => !this.destroyed && version === this.refreshVersion
      && device === this.device && this.deviceSession === this.data.sessionEpoch;
    this.loading = true;
    this.error = '';
    this.render();

    try {
      const record = await this.panels.get(device);

      if (!current()) return;

      this.legacyRecord = record;

      if (record) this.panels.install(device, record);

      const source = capabilityTiles(device);
      // A conflict may have changed the meaning of a legacy widget ID.
      // Never bind an existing AI draft to a different field on reread.
      if (this.generated && !this.sameLegacyBindings(source)) {
        this.generated = false;
        this.summary = '';
        this.generationWarning = undefined;
        this.error = '面板组件已变化，原预览无法应用。请核对当前组件。';
      }
      this.sourceTiles = source;
      this.tiles = this.generated ? this.withLiveValues(this.tiles) : arrangeTiles(source, this.previewStyle || undefined);
      this.consoleRefreshRequired = false;
      this.layoutReady = true;
    } catch {
      if (current()) {
        this.consoleRefreshRequired = true;
        this.error = '无法读取已保存的组件面板，请稍后重试。';
      }
    } finally { if (current()) { this.loading = false; this.render(); } }
  }

  private sameLegacyBindings(source: InterfaceTile[]): boolean {
    if (source.length !== this.sourceTiles.length) return false;
    // Preserve array order but ignore object key order after a JSONB round trip.
    // A secondary reading may have no separate card. Reordering or removing it
    // in another session also changes the meaning of this draft.
    const sourceKey = (tile: InterfaceTile) => JSON.stringify([tile.legacy, tile.extras ?? []], (_, value) =>
      value && typeof value === 'object' && !Array.isArray(value)
        ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value);
    const byId = new Map(source.map(tile => [tile.id, tile]));
    return this.sourceTiles.every(old => {
      const tile = byId.get(old.id);
      return !!tile && tile.key === old.key && tile.type === old.type && sourceKey(tile) === sourceKey(old);
    });
  }
}
