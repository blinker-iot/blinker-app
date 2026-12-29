import { FirstPanelGuideComponent, type GuideChoice } from './first-panel-guide';
import { newDeviceOffer, replayDeviceGuide, type DeviceGuideOffer } from '../core/services/first-device-guide';
import { saveHomeCardStyle } from '../core/services/home-card-style';
import { linkedDeviceDefault, ThemeLinkService } from '../core/services/theme-link';
import type { DeviceUiSnapshot } from '../core/device-v2/device-ui.port';
import { canEditConsole } from '../core/services/device-console.service';

import {
  ChangeDetectorRef,
  Component,
  ComponentRef,
  OnDestroy,
  OnInit,
  TemplateRef,
  ViewChild,
  ViewContainerRef,
} from '@angular/core';

import { CommonModule } from '@angular/common';

import {
  ActivatedRoute,
  NavigationEnd,
  NavigationCancel,
  NavigationError,
  NavigationStart,
  Router,
  RouterModule,
} from '@angular/router';

import {
  IonBackButton,
  IonButton,
  IonButtons,
  IonContent,
  IonHeader,
  IonModal,
  IonRouterLink,
  IonRouterLinkWithHref,
  IonSpinner,
  IonTitle,
  IonToolbar,
  ModalController,
} from '@ionic/angular/standalone';

import { TranslatePipe } from '@ngx-translate/core';
import { Observable, Subscription } from 'rxjs';
import { deviceComponentDict } from '../configs/components.config';
import { BlinkerDevice } from '../core/model/device.model';
import { DataService } from '../core/services/data.service';
import { DebugComponent } from '../debug/debug.component';
import { DebugService } from '../debug/debug.service';
import { DeviceService } from '../core/services/device.service';
import { ViewService } from '../core/services/view.service';
import { NoticeService } from '../core/services/notice.service';
import { DevicePanelService } from '../core/services/device-panel.service';
import { normalizeUiTheme, UI_THEMES, UiTheme } from '../core/device-v2/ui-theme';
import { readDeviceTheme, saveDeviceTheme } from './device-theme';
import { readDevicePanelMode } from './device-panel-mode';
import type { PanelEditorPage } from '../sections/device/panel-editor/panel-editor.page';

interface LoadedDeviceComponent {
  readonly snapshot?: DeviceUiSnapshot;
  readonly panelEditReady?: boolean;
  readonly legacyRecord?: unknown;
  readonly showOriginal?: boolean;
  readonly openingOriginal?: string;
  readonly originalThemeAvailable?: boolean;
  readonly originalThemeSelected?: boolean;
  readonly canLinkHomeTheme?: boolean;
  readonly editingOriginal?: boolean;
  themePickerRequested?: Observable<void>;
  selectOriginalTheme?: (scope?: 'picker' | 'guide') => boolean;
  selectModernTheme?: (syncHome?: boolean) => boolean;
  device?: BlinkerDevice;
  customizerUrl?: string;

  layouterData?: string;
  headerActions?: TemplateRef<unknown>;
  stateLabel?: string;
  layoutTheme?: UiTheme;

  canDeactivate?: () => Observable<boolean> | Promise<boolean> | boolean;
  panelEditSession?: unknown;
  panelEditor?: PanelEditorPage;
  panelEditChanged?: Observable<void>;
  beginPanelEdit?: () => boolean;
  endPanelEdit?: () => void;
}

@Component({
  selector: 'app-device',
  standalone: true,
  imports: [
    CommonModule,
    FirstPanelGuideComponent,
    IonBackButton,
    IonButton,
    IonButtons,
    IonContent,
    IonHeader,
    IonModal,
    IonRouterLink,
    IonRouterLinkWithHref,
    IonSpinner,
    IonTitle,
    IonToolbar,
    RouterModule,
    TranslatePipe,
  ],
  templateUrl: './device.page.html',
  styleUrls: ['./device.page.scss'],
  host: {
    '[attr.data-ui-theme]': 'deviceTheme',
  },
})

export class DevicePage implements OnInit, OnDestroy {
  private guideGuard?: DeviceGuideOffer;
  private pickerGuide?: DeviceGuideOffer;

  private get guideEligible(): boolean {
    return this.viewActive && !this.subscriptions.closed && this.deviceComponent === 'DeviceV2'
      && !!this.device && !!this.editablePanel && !this.editablePanel.legacyRecord
      && !this.editablePanel.snapshot?.accessInvalidated && !this.originalDeviceHeader
      && !this.originalThemeSelected && !this.editablePanel.editingOriginal
      && !this.panelEditing && !this.customMode && this.canEdit;
  }

  private get canOfferGuide(): boolean { return !this.themePickerOpen && this.guideEligible; }

  private checkNewDevice(): void {
    if (!this.canOfferGuide || !this.device || this.guideGuard?.current()) return;
    this.guideGuard = newDeviceOffer(this.dataService, this.id, this.device);
    if (this.guideGuard) this.cd.markForCheck();
  }

  get showGuide(): boolean { return !!this.guideGuard?.current() && this.canOfferGuide; }
  get replayingGuide(): boolean { return !!this.guideGuard?.replay; }
  get guideSnapshot(): DeviceUiSnapshot | undefined { return this.editablePanel?.snapshot; }
  get guideEditorReady(): boolean { return !!this.editablePanel?.panelEditReady; }

  finishGuide(choice?: GuideChoice): void {
    const allowed = this.canOfferGuide && this.guideGuard?.dismiss();
    this.guideGuard = undefined;
    if (!allowed || !choice) return;
    if (choice.panel === 'legacy' && !this.originalThemeAvailable) return;
    if (choice.panel === 'legacy') {
      this.selectOriginalTheme('guide');
      if (!this.originalThemeSelected) {
        void this.notice.showToast('未能切换旧版界面，请从设备主题重试。');
        return;
      }
    }
    const homeSaved = choice.home ? saveHomeCardStyle(choice.home) : true;
    if (!homeSaved || (choice.panel === 'legacy' && !this.themeSaved)) {
      void this.notice.showToast('本次已切换，部分偏好无法保存在本机。');
    }
    if (choice.edit && (choice.panel !== 'legacy' || this.originalThemeSelected)) void this.beginPanelEdit();
  }

  loaded = false;
  id = '';
  device?: BlinkerDevice;
  viewActive = false;
  deviceComponent = '';
  deviceHeaderActions: TemplateRef<unknown> | null = null;
  readonly deviceThemes = UI_THEMES;
  selectedDeviceTheme?: UiTheme;
  get originalThemeAvailable(): boolean { return !!this.editablePanel?.originalThemeAvailable; }
  get originalThemeSelected(): boolean { return !!this.editablePanel?.originalThemeSelected; }
  selectOriginalTheme(scope: 'picker' | 'guide' = 'picker'): void {
    if (!this.originalThemeAvailable || this.panelEditing || this.editablePanel?.editingOriginal) return;
    this.themeSaved = this.editablePanel?.selectOriginalTheme?.(scope) ?? false;
    this.deviceComponentRef?.changeDetectorRef.detectChanges(); this.cd.markForCheck();
  }

  themePickerOpen = false;
  themeSaved = true;
  switchingMode = false;
  viewError = '';

  private defaultComponent?: string;
  private viewEpoch = 0;

  get canEdit(): boolean { return canEditConsole(this.device); }
  get debugMode(): boolean { return this.deviceComponent === 'TestDashboard'; }

  get customMode(): boolean {
    return readDevicePanelMode(this.device) === 'custom' && !this.debugMode;
  }

  async returnToPanel(): Promise<void> {
    const device = this.device;
    const epoch = this.viewEpoch;
    if (!device || this.switchingMode || device.config.isShared) return;

    this.switchingMode = true;

    try {
      if (device.config.mode !== 'bbp2') {
        await this.panels.setView(device, device.config.panelMode || 'normal');

        return;
      }

      const component = 'DeviceV2';

      if (!this.isPreview && !await this.deviceService.saveDeviceConfig(device, { component })) throw new Error();
      if (epoch !== this.viewEpoch || this.device !== device || this.subscriptions.closed) return;

      device.config.component = component;

      device.subject.next({ key: 'component', value: component, source: 'device-header' });
    } catch {
      if (epoch === this.viewEpoch && this.device === device && !this.subscriptions.closed) {
        await this.notice.showToast('切换失败，请稍后重试');
      }
    }

    finally { this.switchingMode = false; }
  }

  // A linked palette temporarily overrides the individual choice. Unlinking
  // restores the latter without a write or a page reload.
  get deviceTheme(): UiTheme {
    if (this.customMode && this.device?.config.customPanel) return this.device.config.customPanel.theme;
    const config = this.device?.config;
    const linked = config && !config.isShared && !config.disabled && !config.isPreview
      ? linkedDeviceDefault(this.dataService) : undefined;
    if (linked && linked !== 'legacy') return linked;
    return this.selectedDeviceTheme ?? this.layoutTheme ?? (this.viewService.theme === 'dark' ? 'dark' : 'natural');
  }

  openThemePicker(): void {
    if (this.customMode || this.themePickerOpen) return;

    this.pickerGuide = this.guideEligible && this.device
      ? replayDeviceGuide(this.dataService, this.id, this.device) : undefined;
    this.themePickerOpen = true;
  }

  get canReplayGuide(): boolean {
    return this.themePickerOpen && !!this.pickerGuide?.current() && this.guideEligible;
  }

  get linksHomeTheme(): boolean {
    const config = this.device?.config;
    return !!this.editablePanel?.canLinkHomeTheme && config?.isShared === false && !config.disabled && !config.isPreview
      && !this.subscriptions.closed && !!this.themeLink?.enabled();
  }

  // Wait for Ionic to remove the picker before the walkthrough opens its own modal.
  onThemePickerDismiss(role?: string): void {
    if (role === 'replay-guide' && this.canReplayGuide) this.guideGuard = this.pickerGuide;
    this.pickerGuide = undefined;
    this.themePickerOpen = false;
    this.cd.markForCheck();
  }

  selectDeviceTheme(theme: UiTheme): void {
    if (this.customMode || this.panelEditing || this.editablePanel?.editingOriginal) return;

    const panel = this.editablePanel;
    if (this.linksHomeTheme && this.themeLink && panel) {
      // The shell knows the exact palette. The nested renderer changes
      // mode only, leaving the previous independent preference untouched.
      this.themeSaved = this.themeLink.selectDevice(theme)
        && (!this.originalThemeAvailable || !!panel.selectModernTheme?.(false));
    } else if (panel?.originalThemeSelected) {
      this.themeSaved = this.switchFromOriginal(panel, theme);
      if (this.themeSaved) this.selectedDeviceTheme = theme;
    } else {
      const modeSaved = this.originalThemeAvailable ? panel?.selectModernTheme?.(false) ?? false : true;
      this.selectedDeviceTheme = theme;
      this.themeSaved = saveDeviceTheme(this.id, theme) && modeSaved;
    }
    this.deviceComponentRef?.changeDetectorRef.detectChanges();
  }

  private switchFromOriginal(panel: LoadedDeviceComponent, theme: UiTheme): boolean {
    if (!panel.originalThemeAvailable || !panel.selectModernTheme) return false;
    // Keep the exact stored alias (or absence). readDeviceTheme normalizes old names.
    const key = `blinker-device-theme:${this.id}`;
    let previous: string | null;
    try { previous = localStorage.getItem(key); } catch { return false; }

    try {
      // The mode switch also replaces the visible layout. Confirm the palette first.
      const ready = previous === theme || (saveDeviceTheme(this.id, theme) && localStorage.getItem(key) === theme);
      if (ready && panel.selectModernTheme(false)) return true;
    } catch { /* Readback or mode change failed. Fall through to best-effort rollback. */ }

    try {
      if (previous !== theme && localStorage.getItem(key) === theme) {
        if (previous === null) localStorage.removeItem(key);
        else localStorage.setItem(key, previous);
      }
    } catch { /* Storage may still be unavailable. Keep the failure visible. */ }
    return false;
  }

  private readonly subscriptions = new Subscription();
  private deviceSubject?: Subscription;
  private deviceComponentRef?: ComponentRef<unknown>;
  private panelEditSubscription?: Subscription;
  private themePickerSubscription?: Subscription;
  private deviceViewContainer?: ViewContainerRef;
  private loadedComponentConfig = '';
  private loadingDevice = false;
  private heartbeatTimer?: number;

  @ViewChild('deviceView', { read: ViewContainerRef })

  set deviceView(container: ViewContainerRef | undefined) {
    if (this.subscriptions.closed) return;
    const containerChanged = this.deviceViewContainer !== container;

    if (containerChanged) this.releaseDeviceView();
    this.deviceViewContainer = container;

    if (
      container &&
      this.device &&
      (containerChanged || !this.deviceComponentRef)
    ) {
      this.loadDevice();
    }
  }

  constructor(
    private readonly activatedRoute: ActivatedRoute,
    private readonly router: Router,
    public readonly deviceService: DeviceService,
    private readonly dataService: DataService,
    private readonly viewService: ViewService,
    private readonly debugService: DebugService,
    private readonly modalCtrl: ModalController,
    private readonly cd: ChangeDetectorRef,
    private readonly notice: NoticeService,
    private readonly panels: DevicePanelService,
    private readonly themeLink?: ThemeLinkService,
  ) {}

  get isPreview(): boolean {
    return !!this.device?.config?.isPreview;
  }

  private get editablePanel(): LoadedDeviceComponent | undefined {
    return this.deviceComponentRef?.instance as LoadedDeviceComponent | undefined;
  }

  get panelEditing(): boolean { return !!this.editablePanel?.panelEditSession; }
  get originalDeviceHeader(): boolean {
    return this.usesV2DevicePage && !this.panelEditing
      && !!(this.editablePanel?.showOriginal || this.editablePanel?.openingOriginal);
  }
  get panelEditor(): PanelEditorPage | undefined { return this.editablePanel?.panelEditor; }

  async beginPanelEdit(): Promise<void> {
    if (!this.canEdit || this.panelEditing) return;
    if (this.customMode || this.debugMode || !this.editablePanel?.beginPanelEdit) {
      await this.router.navigate(['/device', this.id, 'edit', ...(this.customMode ? ['custom'] : [])]);
      return;
    }
    if (!this.editablePanel.beginPanelEdit()) {
      await this.notice.showToast('布局或设备能力尚未就绪，请稍后再编辑。');
      return;
    }
    this.themePickerOpen = false;
    this.clickTime = 0;
    if (this.debugTimer) { window.clearTimeout(this.debugTimer); this.debugTimer = undefined; }
    this.deviceComponentRef?.changeDetectorRef.detectChanges();
    this.cd.markForCheck();
  }

  async cancelPanelEdit(): Promise<void> {
    await this.confirmPanelExit(true);
  }

  private async confirmPanelExit(refresh: boolean): Promise<boolean> {
    const panel = this.editablePanel;
    const editor = panel?.panelEditor;
    const session = panel?.panelEditSession;
    if (!panel || !editor || !session || !await editor.canDeactivate()) return false;
    // The confirmation belongs only to the draft that opened it.
    if (this.subscriptions.closed || panel !== this.editablePanel
      || editor !== panel.panelEditor || session !== panel.panelEditSession) return false;
    panel.endPanelEdit?.();
    if (refresh) {
      this.deviceComponentRef?.changeDetectorRef.detectChanges();
      this.cd.markForCheck();
    }
    return true;
  }

  async savePanelEdit(): Promise<void> { await this.panelEditor?.save(false); }

  // Decided from the config, not the loaded component: the template must pick
  // its branch before loading, or a throwaway ion-content is created and torn down.
  get usesV2DevicePage(): boolean {
    return this.resolveComponentName() === 'DeviceV2';
  }

  get layoutTheme(): UiTheme | undefined {
    if (this.usesV2DevicePage || this.deviceComponent.includes('Layouter')) {
      return (this.deviceComponentRef?.instance as LoadedDeviceComponent | undefined)?.layoutTheme;
    }

    return normalizeUiTheme(this.device?.data?.['layouterData']?.config?.interfaceStyle);
  }

  get deviceStateLabel(): string {
    if (this.device?.config.mode !== 'bbp2') return '';

    const component =
      this.deviceComponentRef?.instance as LoadedDeviceComponent | undefined;

    if (component?.stateLabel) {
      return component.stateLabel;
    }

    if (this.device.data?.enable) return '在线';
    if (this.device.data?.state === 'waiting') return '正在连接';

    return '离线';
  }

  ngOnInit(): void {
    this.subscriptions.add(
      this.activatedRoute.paramMap.subscribe((params) => {
        this.id = params.get('id') || '';
        this.selectedDeviceTheme = readDeviceTheme(this.id);
        this.themePickerOpen = false;
        this.themeSaved = true;

        this.updateViewActive(this.router.url);
        this.bindDevice();
      }),
    );

    this.subscriptions.add(this.router.events.subscribe(event => {
      if (event instanceof NavigationStart) this.updateViewActive(event.url);
      if (event instanceof NavigationEnd) this.updateViewActive(event.urlAfterRedirects);
      if (event instanceof NavigationCancel || event instanceof NavigationError) this.updateViewActive(this.router.url);
    }));

    this.subscriptions.add(
      this.dataService.deviceDataLoader.subscribe((loaded) => {
        if (loaded) this.bindDevice();
      }),
    );

    this.debugService.init();
  }

  ngOnDestroy(): void {
    this.viewEpoch++;
    this.subscriptions.unsubscribe();
    this.deviceSubject?.unsubscribe();
    this.releaseDeviceView();
    this.deviceViewContainer = undefined;
    if (this.debugTimer !== undefined) window.clearTimeout(this.debugTimer);

    this.disconnectDevice();
    this.debugService.end();

    if (this.viewService.devicePageIsRoot) {
      this.viewService.devicePageIsRoot = false;
    }
  }

  ionViewWillEnter(): void {
    this.bindDevice();

    if (this.activatedRoute.snapshot.queryParamMap.get('edit') === '1') {
      void this.router.navigate(['/device', this.id, 'edit'], { replaceUrl: true });

      return;
    }

    if (
      this.device &&
      this.deviceViewContainer &&
      this.getComponentConfig() !== this.loadedComponentConfig
    ) {
      this.loadDevice();
    }
  }

  connectDevice(): Promise<void> {
    if (!this.device || this.isPreview) return Promise.resolve();

    return this.startDeviceSession();
  }

  disconnectDevice(): void {
    if (typeof this.heartbeatTimer !== 'undefined') {
      window.clearInterval(this.heartbeatTimer);

      this.heartbeatTimer = undefined;
    }

    if (
      this.device &&
      !this.isPreview &&
      this.device.config.mode !== 'bbp2'
    ) {
      this.deviceService.disconnectDevice(this.device);
    }
  }

  canDeactivate(): Observable<boolean> | Promise<boolean> | boolean {
    if (this.panelEditing) return this.confirmPanelExit(false);
    const component = this.deviceComponentRef?.instance as LoadedDeviceComponent;

    return component?.canDeactivate?.() ?? true;
  }

  private releaseDeviceView(): void {
    this.guideGuard = undefined;
    this.pickerGuide = undefined;
    this.themePickerSubscription?.unsubscribe(); this.themePickerSubscription = undefined;
    this.panelEditSubscription?.unsubscribe();
    this.panelEditSubscription = undefined;
    this.deviceHeaderActions = null;
    this.loadedComponentConfig = '';
    const ref = this.deviceComponentRef;
    this.deviceComponentRef = undefined;
    // Angular may already have destroyed the child when an @if branch disappeared.
    if (ref && !ref.hostView?.destroyed) ref.destroy();
  }

  private bindDevice(): void {
    if (this.subscriptions.closed) return;
    const nextDevice = this.dataService.device?.dict?.[this.id] as
      | BlinkerDevice
      | undefined;

    if (!nextDevice) {
      this.viewEpoch++;
      this.deviceSubject?.unsubscribe();
      this.disconnectDevice();

      this.releaseDeviceView();
      this.device = undefined;
      this.loaded = true;

      this.cd.detectChanges();

      return;
    }

    if (this.device === nextDevice) {
      if (
        this.deviceViewContainer &&
        (!this.deviceComponentRef ||
          this.getComponentConfig() !== this.loadedComponentConfig)
      ) {
        this.loadDevice();
      }

      return;
    }

    this.deviceSubject?.unsubscribe();
    this.disconnectDevice();

    this.releaseDeviceView();
    this.device = nextDevice;
    this.defaultComponent = undefined;
    this.viewError = '';
    this.loaded = !!nextDevice.config.component;

    this.viewEpoch++;

    this.deviceSubject = nextDevice.subject.subscribe((event) => {
      if (event?.key === 'customName' || event?.key === 'image') {
        nextDevice.config[event.key] = event.value;
      }

      if (event?.key === 'component') {
        this.viewEpoch++;

        this.loaded = !!nextDevice.config.component;

        if (this.loaded) this.loadDevice();
        else void this.resolveDefaultView();
      }

      this.cd.detectChanges();
    });

    if (this.loaded) this.loadDevice();
    else void this.resolveDefaultView();

    void this.startDeviceSession();

    if (this.loaded && nextDevice.config.mode !== 'bbp2' && !nextDevice.config.isPreview) void this.restorePanelView(nextDevice);

    this.cd.detectChanges();
  }

  async resolveDefaultView(): Promise<void> {
    const device = this.device;
    const epoch = ++this.viewEpoch;

    if (!device) return;

    this.viewError = '';

    try {
      let component: string;

      if (device.config.mode === 'bbp2') {
        component = 'DeviceV2';
      } else {
        const record = await this.panels.get(device);

        if (record && epoch === this.viewEpoch && this.device === device && !this.subscriptions.closed) {
          this.panels.install(device, record);
        }

        component = record ? record.panel.view === 'debug' ? 'TestDashboard' : 'Layouter2Component'
          : 'Layouter2Component';
      }

      if (epoch !== this.viewEpoch || this.device !== device || this.subscriptions.closed) return;

      this.defaultComponent = component;
      this.loaded = true;

      this.cd.detectChanges();
      // The ViewChild setter can mount the newly visible branch synchronously.
      if (!this.deviceComponentRef || this.getComponentConfig() !== this.loadedComponentConfig) this.loadDevice();
    } catch {
      if (epoch === this.viewEpoch) this.viewError = '无法读取设备界面配置，请重试。';
    } finally { if (!this.subscriptions.closed) this.cd.markForCheck(); }
  }

  private async restorePanelView(device: BlinkerDevice): Promise<void> {
    const original = device.config.component;
    const epoch = this.viewEpoch;

    try {
      const record = await this.panels.get(device);

      if (!record || this.subscriptions.closed || epoch !== this.viewEpoch || this.panelEditing
        || this.device !== device || device.config.component !== original) return;

      this.panels.install(device, record);
      this.loadDevice();
      this.cd.detectChanges();
    } catch { /* The visible panel reports load errors; keep the existing mode. */ }
  }

  private loadDevice(): void {
    if (this.subscriptions.closed || this.loadingDevice || !this.loaded || !this.device || !this.deviceViewContainer) return;

    this.loadingDevice = true;

    try {
      const componentConfig = this.getComponentConfig();

      const customizerUrl = componentConfig.startsWith('Customizer?')
        ? componentConfig.slice('Customizer?'.length) : '';

      this.deviceComponent = this.resolveComponentName(componentConfig);

      const componentType = deviceComponentDict[this.deviceComponent];

      this.deviceHeaderActions = null;

      // Switching modes can replace the host container. Refresh it before mounting,
      // while the loading guard prevents the ViewChild setter from mounting again.
      this.cd.detectChanges();

      if (!this.deviceViewContainer) return;

      this.guideGuard = this.pickerGuide = undefined;
      this.deviceViewContainer.clear();
      this.panelEditSubscription?.unsubscribe();
      this.themePickerSubscription?.unsubscribe();

      this.deviceComponentRef =
        this.deviceViewContainer.createComponent(componentType);

      this.loadedComponentConfig = componentConfig;

      this.deviceComponentRef.setInput('device', this.device);

      if (this.deviceComponent === 'DeviceV2') {
        this.deviceComponentRef.setInput('embedded', true);
      }

      if (['DeviceV2', 'TestDashboard', 'Layouter2Component', 'Layouter2'].includes(this.deviceComponent)) {
        this.deviceComponentRef.setInput('viewActive', this.viewActive);
      }

      if (this.deviceComponent === 'Customizer') {
        this.deviceComponentRef.setInput('customizerUrl', customizerUrl);
      }

      this.deviceComponentRef.changeDetectorRef.detectChanges();

      const componentRef = this.deviceComponentRef;
      const component = componentRef.instance as LoadedDeviceComponent;
      this.panelEditSubscription = component.panelEditChanged?.subscribe(() => this.cd.markForCheck());
      this.themePickerSubscription = component.themePickerRequested?.subscribe(() => {
        this.openThemePicker(); this.cd.markForCheck();
      });
      const headerActions = component.headerActions ?? null;

      queueMicrotask(() => {
        if (this.deviceComponentRef !== componentRef) return;

        this.deviceHeaderActions = headerActions;
        this.checkNewDevice();

        this.cd.detectChanges();
      });
    } finally {
      this.loadingDevice = false;
    }
  }

  private getComponentConfig(): string {
    if (this.device?.config.component) return this.device.config.component;

    return this.defaultComponent ?? (this.device?.config.mode === 'bbp2' ? 'DeviceV2' : 'Layouter2Component');
  }

  private resolveComponentName(config = this.getComponentConfig()): string {
    const name = config.startsWith('Customizer?') ? 'Customizer' : config;

    if (this.device?.config.mode === 'bbp2' && (name === 'Layouter2' || name === 'Layouter2Component')) return 'DeviceV2';

    return deviceComponentDict[name] ? name
      : this.device?.config.mode === 'bbp2' ? 'DeviceV2' : 'Layouter2Component';
  }

  private async startDeviceSession(): Promise<void> {
    const device = this.device;

    if (!device || device.config.isPreview) return;

    if (device.config.mode === 'bbp2') {
      // The standard V2 child owns its persistent/cancellable page scope.
      // A second shell read would survive navigation until BLE became ready.
      if (!['DeviceV2', 'TestDashboard'].includes(this.resolveComponentName())) await this.deviceService.connectDevice(device);

      return;
    }

    if (device.config.mode === 'ble') {
      await this.deviceService.connectDevice(device);
    }

    if (
      this.subscriptions.closed ||
      this.device !== device
    ) {
      return;
    }

    this.deviceService.queryDevice(device);

    if (typeof this.heartbeatTimer !== 'undefined') {
      window.clearInterval(this.heartbeatTimer);
    }

    const interval = device.config.mode === 'mqtt' ? 59001 : 29001;

    this.heartbeatTimer = window.setInterval(() => {
      if (!this.subscriptions.closed && this.device === device) {
        this.deviceService.queryDevice(device);
      }
    }, interval);
  }

  private clickTime = 0;
  private debugTimer?: number;

  enterDebug(): void {
    if (this.panelEditing) return;
    if (typeof this.debugTimer !== 'undefined') {
      window.clearTimeout(this.debugTimer);
    }

    if (this.clickTime !== 0) {
      this.debugTimer = window.setTimeout(() => {
        this.clickTime = 0;
      }, 5000);
    }

    this.clickTime++;

    if (this.clickTime === 5) {
      this.clickTime = 0;

      void this.showDebugModal();
    }
  }

  private async showDebugModal(): Promise<void> {
    if (!this.device || this.panelEditing) return;
    const device = this.device;

    const modal = await this.modalCtrl.create({
      component: DebugComponent,
      backdropDismiss: false,
      componentProps: { device: this.device },
    });

    if (this.panelEditing || this.device !== device || this.subscriptions.closed) {
      modal.remove();
      return;
    }

    await modal.present();
  }

  private updateViewActive(url: string): void {
    const path = url.split(/[?#]/, 1)[0].replace(/\/$/, '');
    const active = !!this.id && path === `/device/${encodeURIComponent(this.id)}`;

    if (active === this.viewActive) return;

    this.viewActive = active;
    if (!active) this.guideGuard = this.pickerGuide = undefined;
    else queueMicrotask(() => this.checkNewDevice());

    if (this.deviceComponentRef && ['DeviceV2', 'TestDashboard', 'Layouter2Component', 'Layouter2'].includes(this.deviceComponent)) {
      this.deviceComponentRef.setInput('viewActive', active);
    }

    this.cd.markForCheck();
  }
}
