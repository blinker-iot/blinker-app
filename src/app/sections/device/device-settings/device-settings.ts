import { ChangeDetectorRef, Component, Inject, OnDestroy, OnInit, ViewChild } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { Clipboard } from '@capacitor/clipboard';
import { Capacitor } from '@capacitor/core';

import {
  AlertController,
  IonBackButton,
  IonButtons,
  IonContent,
  IonHeader,
  IonModal,
  IonSpinner,
  IonTitle,
  IonToolbar,
  ModalController,
  NavController,
} from '@ionic/angular/standalone';

import { DeviceService } from 'src/app/core/services/device.service';
import { DevicePanelService } from 'src/app/core/services/device-panel.service';
import { LegacyDeviceThemeService } from 'src/app/core/services/legacy-device-theme.service';
import { LegacyImportService } from 'src/app/core/services/legacy-import.service';
import type { PanelMode } from 'src/app/core/device-v2/custom-panel';
import { UserService } from 'src/app/core/services/user.service';
import { ActivatedRoute } from '@angular/router';
import { DeviceIconPage } from '../../../core/pages/device-icon/device-icon';
import { DataService } from 'src/app/core/services/data.service';
import { BlinkerDevice } from 'src/app/core/model/device.model';

import {
  DeviceKeyContext,
  DeviceKeyLogicalDevice,
  DeviceRemovalResponse,
  GatewayHttpError,
} from 'src/app/core/model/response.model';

import { TranslatePipe } from '@ngx-translate/core';
import { Subscription } from 'rxjs';
import { BDeviceImgComponent } from 'src/app/core/components/b-device-img/b-device-img.component';
import { DeviceShortcutService } from 'src/app/core/services/device-shortcut.service';
import { NoticeService } from 'src/app/core/services/notice.service';
import { taskEntryState } from '../device-timer/device-timer.models';
import { TASK_BLE_CARRIER_PROFILE, taskCarrierBinding, type TaskCarrierProfile } from '../../../core/device-v2/tasks/task-carrier-context';

import { readDevicePanelMode, saveSharedDevicePanelMode } from 'src/app/device/device-panel-mode';
import { DeviceV2SharingService, leaveShareFailure } from 'src/app/core/services/device-v2-sharing.service';
import { DeviceV2ManagementService } from 'src/app/core/services/device-v2-management.service';
import { DeviceV2BleService } from 'src/app/core/services/device-v2-ble.service';
import { AppVisibilityService } from 'src/app/core/services/app-visibility.service';
import { ProvisioningSwitch } from './provisioning-switch';
import { DeviceV2ManifestCache } from 'src/app/core/services/device-v2-manifest-cache.service';
import { CapabilityDisplayMetadata, DeviceDisplayMetadata, displayText, mergeCapabilityNames } from 'src/app/core/device-v2/display-metadata';
import { API } from 'src/app/configs/api.config';
import { assertDeviceV2AccountContext, captureDeviceV2AccountContext } from 'src/app/core/device-v2/account-scope';
import { CapacitorWiFiProvAllocationStore } from 'src/app/core/device-v2/provisioning/wifiprov-allocation-store';
import { canOfferOriginalAdmin } from 'src/app/core/device-v2/provisioning/wifiprov-original-admin';
import { CapacitorBleControllerCredentialStore } from 'src/app/core/device-v2/ble-direct/credential-store';
import { invalidateKnownCredentialRoot } from 'src/app/core/device-v2/ble-direct/credential-root-lifecycle';
import { WiFiProvRetirement } from 'src/app/core/device-v2/provisioning/wifiprov-retirement';
import { RoomService, roomErrorMessage } from '../../room/room.service';
import { DeviceCardEditor } from '../../../home/device-card-editor.service';
import { DeviceCardSettingsPanel } from '../../../home/components/device-card-settings/device-card-settings';
import { environment } from 'src/environments/environment';
import { PanelModeSelectorComponent } from './panel-mode-selector/panel-mode-selector.component';

import {
  MenuListComponent,
  MenuListItem,
} from 'src/app/core/components/menu-list/menu-list';

type KeyOperation = '' | 'reveal' | 'rotate';

// Reads only. A lost write response is an unknown outcome and must never
// trigger another mutation or supply an editable default revision.
async function boundedSettingsRead<T>(read: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([read, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('settings read expired')), 5_500);
    })]);
  } finally { clearTimeout(timer); }
}

type ManagedDevice = BlinkerDevice
  & Partial<DeviceKeyLogicalDevice>
  & Partial<DeviceKeyContext>;

interface PanelModeSelectionScope {
  device: ManagedDevice;
  id: string;
  accountId: string | undefined;
  sessionEpoch: number;
}

@Component({
  selector: 'app-device-settings',
  standalone: true,
  host: { '[class.original-settings]': 'originalSettings' },
  templateUrl: 'device-settings.html',
  styleUrls: ['device-settings.scss'],
  providers: [DeviceCardEditor],
  imports: [
    IonBackButton,
    IonButtons,
    IonContent,
    IonHeader,
    IonModal,
    IonSpinner,
    IonTitle,
    IonToolbar,
    FormsModule,
    BDeviceImgComponent,
    MenuListComponent,
    TranslatePipe,
    DeviceCardSettingsPanel,
    PanelModeSelectorComponent,
  ],
})

export class DeviceSettingsPage implements OnInit, OnDestroy {
  id = '';
  logicalDeviceId = '';

  device!: ManagedDevice;

  imageSaving = false;
  panelModeSaving = false;
  panelModeLoading = false;
  private panelReadVersion = 0;
  panelModeSelectionOpen = false;
  panelModeError = '';
  private panelModeSelectionScope?: PanelModeSelectionScope;
  @ViewChild('panelModeDialog') private panelModeDialog?: IonModal;
  readonly canDismissPanelMode = (_data?: unknown, role?: string): boolean =>
    role === 'scope-change' || !this.panelModeSaving;
  debugModeSaving = false;
  roomSelectionBusy = false;
  secretKey = '';
  keyVisible = false;

  keyOperation: KeyOperation = '';
  keyError = '';
  provisioningSwitch?: ProvisioningSwitch;
  private openingOriginalAdmin = false;
  private settingsActive = true;
  private viewGeneration = 0;
  private unbinding = false;
  displayOpen = false;
  displayBusy = false;
  displayError = '';
  displayRows: (CapabilityDisplayMetadata & { displayName: string; trueLabel: string; falseLabel: string })[] = [];
  private displayMetadata?: DeviceDisplayMetadata;
  private displayDenied = false;
  private displayGeneration = 0;
  showKey = false;
  revealingKey = false;
  private revealedAuthKey = '';
  private secretGeneration = 0;
  private rotateIdempotencyKey = '';
  private confirmDialog?: HTMLIonAlertElement;
  private pendingConfirmation?: { current: () => boolean; dialog?: HTMLIonAlertElement };
  private roomDialog?: HTMLIonAlertElement;
  private readonly subscriptions = new Subscription();
  private destroyed = false;

  get loaded(): boolean {
    return !!this.device;
  }

  get isOwner(): boolean {
    return this.loaded && !this.isSharedDevice;
  }
  get canEditDisplay(): boolean { return !this.destroyed && !!this.dataService.auth?.uuid && this.isOwner
    && this.dataService.getDevice(this.logicalDeviceId) === this.device && this.device.config.mode === 'bbp2'
    && !this.device.config.disabled && !this.device.config.isPreview; }

  get canEditHomeCard(): boolean {
    const id = this.logicalDeviceId || this.device?.deviceName;
    return !this.destroyed && !!this.cardEditor && !!this.dataService.auth?.uuid && !!id
      && this.dataService.getDevice(id) === this.device && this.device?.config.mode === 'bbp2'
      && !this.device.config.disabled && !this.device.config.isPreview;
  }

  get panelMode(): PanelMode {
    return readDevicePanelMode(this.device);
  }

  get debugEnabled(): boolean {
    return this.device?.config.component === 'TestDashboard';
  }

  // A display preference only. Never query a device, reveal a key or infer
  // ownership from the old source. Menu items still use their live guards.
  protected originalSettings = false;
  private refreshAppearance(): void {
    const config = this.device?.config;
    this.originalSettings = false;
    if (!config || this.debugEnabled || this.panelMode === 'custom') return;
    if (config.mode !== 'bbp2') {
      this.originalSettings = config.component === 'Layouter2' || config.component === 'Layouter2Component';
      return;
    }
    if (!this.dataService.auth?.accessToken || !this.dataService.auth.uuid || !this.logicalDeviceId
      || config.isShared || config.disabled || config.isPreview || !this.legacyThemes) return;
    const matches = this.legacyImports?.records.value.filter(row => row.logicalDeviceId === this.logicalDeviceId) ?? [];
    if (matches.length === 0) {
      this.originalSettings = config.canEditConsole !== false && this.legacyThemes.readNative(this.logicalDeviceId) === 'legacy';
    } else if (matches.length === 1) {
      const [source] = matches;
      this.originalSettings = (source.previewOnly === true || !source.snapshot.disabled)
        && this.legacyThemes.read(source) === 'legacy';
    }
  }

  get keyBusy(): boolean {
    return this.openingOriginalAdmin || this.keyOperation !== '' || !!this.provisioningSwitch?.busy;
  }

  get offerOriginalAdmin(): boolean {
    return this.settingsActive && this.visibility?.active.value === true && this.canEditDisplay
      && this.supportsWifiProvisioning && this.hasDeviceKeyContext && this.device.state === 'active'
      && this.device.cloudEnabled === true && this.provisioningSwitch?.current !== false
      && canOfferOriginalAdmin(this.dataService, this.logicalDeviceId);
  }

  get originalAdminBlocked(): boolean {
    const mode = this.provisioningSwitch;
    return this.keyBusy || this.unbinding || !!this.confirmDialog || !!mode?.selection || !!mode?.pending || !!mode?.ready;
  }

  get hasDeviceKeyContext(): boolean {
    return this.deviceKeyContext !== null;
  }

  get supportsWifiProvisioning(): boolean {
    return environment.deployment.directAccess && this.canEditDisplay && this.hasDeviceKeyContext
      && this.device.state === 'active' && this.device.cloudEnabled === true;
  }

  get supportsGatewayEnrollment(): boolean {
    return environment.deployment.directAccess && this.canEditDisplay && this.hasDeviceKeyContext
      && this.device.deviceType === 'edge-hub'
      && Number.isSafeInteger(this.device.cloudLastSeenAt)
      && (this.device.cloudLastSeenAt ?? 0) > 0;
  }

  get isSharedDevice() {
    return Boolean(this.device?.config?.isShared);
  }

  get canRevealAuthKey(): boolean {
    return !!this.device?.config?.authKey || this.deviceKeyContext !== null;
  }

  get displayedAuthKey(): string {
    return this.revealedAuthKey || this.device?.config?.authKey || '';
  }


  get hasNewVersion() {
    return this.device?.data?.hasNewVersion;
  }

  private get timerEntry() {
    if (!environment.deployment.tasks) {
      return { available: false, description: '当前服务环境暂未开放定时任务。设备上已有的任务会继续运行。' };
    }
    // The normal Timer uses this same binding. A nearby device, a cached
    // manifest or a previous account cannot select a BLE task channel.
    const accountId = this.dataService.auth?.uuid;
    const selected = !!(accountId && this.taskProfile && this.id && taskCarrierBinding(this.taskProfile, {
      accountId, authority: API.BASE_URL, sessionEpoch: this.dataService.sessionEpoch,
    }, this.id));
    const entry = taskEntryState(this.device, selected);
    // An explicit binding selects BLE even on Wi-Fi cards. Match the routed
    // view's platform and deployment checks without falling back to Cloud.
    if (entry.available && selected && (!this.taskProfile?.sealed
      || !environment.deployment.directAccess || !Capacitor.isNativePlatform())) {
      return { available: false, description: '蓝牙定时暂不可用，当前版本尚未为此设备开放。' };
    }
    return entry;
  }

  get deviceMenuItems(): readonly MenuListItem[] {
    const timer = this.timerEntry;
    const items: MenuListItem[] = [
      {
        id: 'timer',
        title: '定时任务',
        description: timer.description,
        icon: 'fa-timer',
        route: timer.available ? `/device-manager/${this.id}/timer` : undefined,
        disabled: !timer.available,
        showChevron: timer.available,
      },
      {
        id: 'location',
        title: '地理位置',
        icon: 'fa-location-dot',
        description: this.isSharedDevice ? '地理位置暂不向分享用户开放'
          : '设置安装位置，查看设备定位和网络参考',
        route: `/device-manager/${this.id}/location`,
      },
      {
        id: 'logs',
        title: '活动记录',
        icon: 'fa-list-check',
        description: this.isSharedDevice ? '活动记录暂不向分享用户开放' : '查看最近 7 天保留的云端控制投递',
        route: `/device-manager/${this.id}/logs`,
      },
      {
        id: 'storage',
        title: '状态历史',
        description: '查看服务器实际收到的标量属性状态',
        icon: 'fa-database',
        route: `/device-manager/${this.id}/storage`,
      },
    ];

    if (this.canEditHomeCard) {
      items.push({ id: 'home-card', title: '首页卡片', icon: 'fa-table-cells',
        description: '设置当前账号在本机的卡片大小和显示数据' });
    }

    if (this.device?.config.mode === 'bbp2' && !this.device.config.isPreview && !this.device.config.disabled) {
      items.push({ id: 'trends', title: '在线趋势', description: '查看云在线时周期归档的数值样本',
        icon: 'fa-chart-line', route: `/device-manager/${this.id}/trends` });
    }

    if (this.deviceShortcutService.isAvailable) {
      items.push({
        id: 'shortcut',
        title: '添加桌面快捷方式',
        icon: 'fa-arrow-up-right-from-square',
        description: '使用设备图片创建直达该设备的桌面图标',
      });
    }

    return items;
  }

  get managementMenuItems(): readonly MenuListItem[] {
    const rooms = this.dataService.room.list.filter(name => this.dataService.room.dict[name].includes(this.id));

    const items: MenuListItem[] = [
      {
        id: 'rooms',
        title: '所属区域',
        icon: 'fa-house',
        description: this.device?.config.isPreview ? '预览设备不支持分配区域'
          : this.roomSelectionBusy ? '正在设置区域…'
          : this.dataService.roomRevision === null ? '选择设备所属区域'
          : rooms.join('、') || '未分配区域',
        disabled: this.roomSelectionBusy || Boolean(this.device?.config.isPreview),
      },
      {
        id: 'update',
        title: '固件更新',
        icon: 'fa-microchip',
        description: '检查版本并更新设备固件',
        badge: this.hasNewVersion ? '有新版本' : undefined,
        route: `/device-manager/${this.id}/update`,
      },
      {
        id: 'uic',
        title: '界面配置',
        icon: 'fa-pen-ruler',
        description: '配置该设备的界面',
        route: `/device-manager/${this.id}/uic`,
      },
    ];

    if (this.device?.config.mode === 'bbp2') {
      items.push({
        id: 'component-preview',
        title: '组件预览',
        icon: 'fa-grid-2',
        description: '查看所有组件与主题效果',
        route: `/device-manager/${this.id}/component-preview`,
      });
    }

    if (this.device?.config.mode === 'bbp2' && !this.isSharedDevice) {
      items.push({
        id: 'components',
        title: '组件配置中心',
        icon: 'fa-sliders',
        description: '选择控制页面显示的设备字段',
        route: `/device-manager/${this.id}/components`,
      });
    }

    if (!this.isSharedDevice) {
      items.push({
        id: 'sharing',
        title: '设备共享',
        icon: 'fa-share-nodes',
        description: '邀请其他用户共同控制这台设备',
        route: `/share-manager/${this.id}?from=device-settings`,
      });
    }

    items.push(
      {
        id: 'unbind',
        title: this.isSharedDevice ? '退出设备共享' : '解除设备绑定',
        icon: 'fa-link-slash',
        description: this.isSharedDevice
          ? '移除这台由其他用户共享的设备'
          : '从账户中移除设备及其关联自动化',
        danger: true,
        showChevron: false,
      },
    );

    return items;
  }

  constructor(
    private readonly activatedRoute: ActivatedRoute,
    private readonly userService: UserService,
    private readonly deviceService: DeviceService,
    private readonly dataService: DataService,
    private readonly alertCtrl: AlertController,
    private readonly navCtrl: NavController,
    private readonly modalCtrl: ModalController,
    private readonly sharing: DeviceV2SharingService,
    private readonly management: DeviceV2ManagementService,
    private readonly deviceShortcutService: DeviceShortcutService,
    private readonly noticeService: NoticeService,
    private readonly cd: ChangeDetectorRef,
    private readonly manifests?: DeviceV2ManifestCache,
    private readonly panels?: DevicePanelService,
    private readonly roomService?: RoomService,
    readonly cardEditor?: DeviceCardEditor,
    @Inject(TASK_BLE_CARRIER_PROFILE) private readonly taskProfile?: TaskCarrierProfile,
    private readonly ble?: DeviceV2BleService,
    private readonly visibility?: AppVisibilityService,
    private readonly legacyThemes?: LegacyDeviceThemeService,
    private readonly legacyImports?: LegacyImportService,
  ) {}

  ngOnInit(): void {
    this.subscriptions.add(this.legacyImports?.records.subscribe(() => {
      this.refreshAppearance();
      this.cd.markForCheck();
    }));
    this.subscriptions.add(this.visibility?.active.subscribe(() => this.bindProvisioningSwitch()));
    this.subscriptions.add(this.activatedRoute.paramMap.subscribe(params => {
      const nextId = params.get('id') ?? '';
      if (nextId !== this.id) {
        this.viewGeneration++;
        this.closePanelModeSelector(true);
      }
      if (this.id && nextId !== this.id) this.cardEditor?.cancel();
      this.id = nextId;
      this.logicalDeviceId = this.id;
      this.resetDisplay();
      this.clearSecret();
      this.bindDevice();
    }));

    this.subscriptions.add(this.dataService.deviceDataLoader.subscribe(() => this.bindDevice()));
    this.subscriptions.add(this.manifests?.changes$?.subscribe(change => {
      if (change.id !== this.logicalDeviceId || !change.invalidated) return;
      this.resetDisplay();
      this.clearSecret();
      this.cd.markForCheck();
    }));
    this.subscriptions.add(this.dataService.authDataChanged?.subscribe(() => {
      this.closePanelModeSelector(true);
      this.resetDisplay();
      this.clearSecret();
      this.bindDevice();
    }));
    this.subscriptions.add(this.dataService.userDataLoader?.subscribe(() => {
      this.cd.markForCheck();
    }));
  }

  private resetDisplay(): void {
    ++this.displayGeneration;
    this.displayBusy = this.displayOpen = false;
    this.displayMetadata = undefined;
    this.displayRows = [];
    this.displayError = '';
  }

  private bindDevice(): void {
    const previous = this.device;

    this.device = this.dataService.getDevice(this.logicalDeviceId) as ManagedDevice;
    this.refreshAppearance();
    if (previous !== this.device) {
      this.closePanelModeSelector(true);
      ++this.panelReadVersion;
      this.panelModeLoading = false;
    }
    if (!this.canEditDisplay) {
      this.resetDisplay();
      this.clearSecret();
    }

    this.bindProvisioningSwitch();
    this.dismissStaleConfirmation();

    if (this.device && this.device !== previous && this.device.config.mode !== 'bbp2') {
      void this.loadPanelMode();
    }

    this.cd.markForCheck();
  }

  private async loadPanelMode(): Promise<void> {
    const device = this.device;
    const version = ++this.panelReadVersion;
    const current = () => !this.destroyed && this.device === device && version === this.panelReadVersion;

    this.panelModeLoading = true;

    try {
      const record = await boundedSettingsRead(this.panels!.get(device));

      if (record && current()) this.panels!.install(device, record);
    } catch {
      if (current()) void this.noticeService.showToast('暂时无法读取显示模式，请检查连接后重试').catch(() => undefined);
    } finally {
      if (current()) this.panelModeLoading = false;
      if (!this.destroyed) this.cd.markForCheck();
    }
  }

  openPanelModeSelector(): void {
    if (this.destroyed || !this.device || this.panelModeSelectionScope || this.panelModeSaving
      || this.panelModeLoading || this.debugModeSaving) return;
    this.panelModeSelectionScope = {
      device: this.device, id: this.id,
      accountId: this.dataService.auth?.uuid, sessionEpoch: this.dataService.sessionEpoch,
    };
    this.panelModeError = '';
    this.panelModeSelectionOpen = true;
  }

  closePanelModeSelector(force = false): void {
    if (this.panelModeSaving && !force) return;
    this.panelModeSelectionOpen = false;
    // Keep the modal mounted until Ionic has cleaned up focus and scroll locks.
    if (force) void this.panelModeDialog?.dismiss(undefined, 'scope-change');
  }

  panelModeDismissed(): void {
    this.panelModeSelectionOpen = false;
    this.panelModeSelectionScope = undefined;
    this.panelModeError = '';
  }

  private panelModeScopeCurrent(scope: PanelModeSelectionScope): boolean {
    return !this.destroyed && this.panelModeSelectionOpen && this.panelModeSelectionScope === scope
      && this.device === scope.device && this.id === scope.id
      && this.dataService.auth?.uuid === scope.accountId && this.dataService.sessionEpoch === scope.sessionEpoch;
  }

  async confirmPanelMode(mode: PanelMode): Promise<void> {
    const scope = this.panelModeSelectionScope;
    if (!scope || !this.panelModeScopeCurrent(scope)) {
      this.closePanelModeSelector(true);
      return;
    }
    if ((mode !== 'normal' && mode !== 'custom') || this.panelModeSaving || this.panelModeLoading
      || this.debugModeSaving || (mode === 'custom' && this.isSharedDevice && !this.device.config.customPanel)) return;
    this.panelModeError = '';
    if (mode === 'custom' && !this.device.config.customPanel) {
      // Creating content is navigation, not a successful mode switch.
      this.closePanelModeSelector();
      await this.setPanelMode(mode);
      return;
    }
    await this.setPanelMode(mode);
    if (!this.panelModeScopeCurrent(scope)) return;
    if (this.panelMode === mode) this.closePanelModeSelector();
    else this.panelModeError = '未能保存显示模式，请重试。当前使用的模式未改变。';
    this.cd.markForCheck();
  }

  async setPanelMode(mode: PanelMode): Promise<void> {
    if (!this.device || (mode !== 'normal' && mode !== 'custom') || this.panelModeSaving
      || this.panelModeLoading || this.debugModeSaving) return;

    const device = this.device;

    if (mode === 'custom' && !device.config.customPanel) {
      if (this.isSharedDevice) return;

      await this.navCtrl.navigateForward(`/device-manager/${encodeURIComponent(this.id)}/uic/custom`);

      return;
    }

    if (mode === this.panelMode) return;

    this.panelModeSaving = true;

    try {
      if (this.isSharedDevice) {
        if (!saveSharedDevicePanelMode(device, mode)) throw new Error('mode-save-failed');

        device.subject.next({ key: 'component', value: device.config.component, source: 'device-settings' });
      } else if (device.config.mode === 'bbp2') {
        const context = device.config.isPreview ? undefined
          : captureDeviceV2AccountContext(this.dataService, API.BASE_URL);

        const config = { panelMode: mode, component: 'DeviceV2' };

        if (!device.config.isPreview && !await this.deviceService.saveDeviceConfig(device, config)) throw new Error('mode-save-failed');
        if (context) assertDeviceV2AccountContext(this.dataService, context);

        Object.assign(device.config, config);
        device.subject.next({ key: 'component', value: config.component, source: 'device-settings' });
      } else {
        await this.panels!.setView(device, mode);
      }
    } catch {
      if (!this.destroyed) await this.noticeService.showToast('切换界面模式失败，请稍后重试');
    } finally {
      this.panelModeSaving = false;

      if (!this.destroyed) this.cd.markForCheck();
    }
  }

  async setDebugMode(enabled: boolean): Promise<void> {
    if (!this.device || this.isSharedDevice || this.debugModeSaving || this.panelModeSaving
      || this.panelModeLoading || enabled === this.debugEnabled) return;

    const device = this.device;

    this.debugModeSaving = true;

    this.cd.markForCheck();

    try {
      if (device.config.mode !== 'bbp2') {
        await this.panels!.setView(device, enabled ? 'debug' : this.panelMode);
      } else {
        const context = device.config.isPreview ? undefined
          : captureDeviceV2AccountContext(this.dataService, API.BASE_URL);

        const component = enabled ? 'TestDashboard' : 'DeviceV2';

        if (!device.config.isPreview && !await this.deviceService.saveDeviceConfig(device, { component })) throw new Error('mode-save-failed');
        if (context) assertDeviceV2AccountContext(this.dataService, context);

        device.config.component = component;
        device.subject.next({ key: 'component', value: component, source: 'device-settings' });
      }

      if (!this.destroyed && this.device === device) {
        await this.navCtrl.navigateRoot(`/device/${encodeURIComponent(this.id)}`);
      }
    } catch {
      if (!this.destroyed) await this.noticeService.showToast('切换调试模式失败，请稍后重试');
    } finally {
      this.debugModeSaving = false;

      if (!this.destroyed) this.cd.markForCheck();
    }
  }

  private bindProvisioningSwitch(): void {
    if (this.provisioningSwitch?.current) return;
    if (this.provisioningSwitch) {
      this.provisioningSwitch.close();
      this.provisioningSwitch = undefined;
      this.cd.markForCheck();
    }
    const device = this.device, context = this.deviceKeyContext;
    if (!this.ble || !context || !this.visibility) return;
    const authority = API.BASE_URL, account = this.dataService.auth?.uuid, epoch = this.dataService.sessionEpoch;
    const current = () => {
      const key = this.deviceKeyContext;
      return this.settingsActive && this.visibility?.active.value === true
        && this.canEditDisplay && device === this.device && this.supportsWifiProvisioning
        && environment.deployment.directAccess && device.state === 'active' && device.cloudEnabled === true
        && API.BASE_URL === authority && account === this.dataService.auth?.uuid && epoch === this.dataService.sessionEpoch
        && key?.logicalDeviceId === context.logicalDeviceId && key.credentialVersion === context.credentialVersion
        && key.locator === context.locator;
    };
    if (current()) {
      this.provisioningSwitch = new ProvisioningSwitch(this.ble, context.logicalDeviceId, current,
        () => this.openingOriginalAdmin || this.keyOperation !== '' || !!this.confirmDialog, () => this.cd.markForCheck());
    }
  }

  ionViewWillEnter(): void {
    this.settingsActive = true;
    this.refreshAppearance();
    // Ionic can reuse the same view after a palette change without
    // emitting another directory update. Refresh its host class as well.
    this.cd.markForCheck();
    this.bindProvisioningSwitch();
  }

  ionViewWillLeave(): void {
    this.settingsActive = false;
    this.viewGeneration++;
    this.bindProvisioningSwitch();
    // Ionic may cache this page rather than destroy it on navigation.
    this.clearSecret();
    this.cardEditor?.cancel();
    this.closePanelModeSelector(true);
  }

  ngOnDestroy(): void {
    this.destroyed = true;
    this.provisioningSwitch?.close();
    this.provisioningSwitch = undefined;
    this.closePanelModeSelector(true);
    this.cardEditor?.cancel();
    ++this.displayGeneration;
    this.subscriptions.unsubscribe();
    this.clearSecret();
    void this.confirmDialog?.dismiss();
    void this.roomDialog?.dismiss();
  }

  async selectRooms(): Promise<void> {
    const roomService = this.roomService;
    if (!this.loaded || !roomService || this.roomSelectionBusy || this.device.config.isPreview) return;

    const deviceId = this.id;
    const sessionEpoch = this.dataService.sessionEpoch;

    this.roomSelectionBusy = true;

    this.cd.markForCheck();

    try {
      const snapshot = await roomService.load();

      if (this.destroyed || this.id !== deviceId) return;

      let saving = false;

      const alert = await this.alertCtrl.create({
        header: '所属区域',
        message: snapshot.order.length ? '可选择多个区域，全部取消即为未分配。' : '还没有区域，请先创建区域。',
        backdropDismiss: false,
        inputs: snapshot.order.map(name => ({
          type: 'checkbox',
          label: name,
          value: name,
          checked: snapshot.rooms[name].includes(deviceId),
        })),
        buttons: [
          { text: '取消', role: 'cancel', handler: () => !saving },
          snapshot.order.length ? {
            text: '保存',
            handler: async (selected: string[]) => {
              if (saving || this.destroyed || this.id !== deviceId) return false;

              const selectedRooms = new Set(selected);

              const changed = snapshot.order.some(name =>
                selectedRooms.has(name) !== snapshot.rooms[name].includes(deviceId));

              if (!changed) return true;

              const draft = { list: [...snapshot.order], dict: structuredClone(snapshot.rooms) };

              for (const name of draft.list) {
                const devices = draft.dict[name];

                if (selectedRooms.has(name)) {
                  if (!devices.includes(deviceId)) devices.push(deviceId);
                } else {
                  draft.dict[name] = devices.filter(id => id !== deviceId);
                }
              }

              saving = true;
              alert.message = '正在保存…';

              try {
                await roomService.saveData(draft, snapshot.revision, sessionEpoch);

                return true;
              } catch (error) {
                alert.message = roomErrorMessage(error);

                return false;
              } finally {
                saving = false;
              }
            },
          } : { text: '管理区域', role: 'manage' },
        ],
      });

      this.roomDialog = alert;

      if (this.destroyed || this.id !== deviceId) {
        alert.remove();

        return;
      }

      await alert.present();

      const result = await alert.onDidDismiss();

      if (result.role === 'manage' && !this.destroyed && this.id === deviceId) {
        await this.navCtrl.navigateForward('/room-manager', {
          state: { backHref: `/device/${deviceId}/settings` },
        });
      }
    } catch (error) {
      if (!this.destroyed) await this.noticeService.showToast(roomErrorMessage(error));
    } finally {
      this.roomDialog = undefined;
      this.roomSelectionBusy = false;

      if (!this.destroyed) this.cd.markForCheck();
    }
  }

  async toggleKey(): Promise<void> {
    if (this.secretKey) {
      this.keyVisible = !this.keyVisible;

      this.cd.markForCheck();

      return;
    }

    await this.revealKey();
  }

  async revealKey(): Promise<void> {
    const context = this.deviceKeyContext;

    if (!context || !this.isOwner || this.keyBusy) return;
    const current = this.revealGuard(context);
    if (!current()) return;

    this.keyOperation = 'reveal';
    this.keyError = '';

    this.cd.markForCheck();

    try {
      const response = await this.management.revealDeviceKeyV2(context);

      if (!current()) return;
      if (response.data.logicalDeviceId !== context.logicalDeviceId
        || response.data.credentialVersion !== context.credentialVersion
        || response.data.locator !== context.locator) throw Error('DEVICE_KEY_CONTEXT_CHANGED');
      this.secretKey = response.data.deviceKey;
      this.keyVisible = true;
    } catch (error) {
      if (!current()) return;
      this.clearSecret();

      this.keyError = this.keyErrorMessage(error, '无法读取设备 Key，请稍后重试');
    } finally {
      this.keyOperation = '';

      if (!this.destroyed) this.cd.markForCheck();
    }
  }

  async copyKey(): Promise<void> {
    if (this.keyBusy) return;
    if (!this.secretKey) await this.revealKey();
    if (!this.secretKey) return;

    try {
      await this.writeClipboard(this.secretKey);
      await this.noticeService.showToast('设备 Key 已复制；请勿发送给不信任的人');
    } catch {
      await this.noticeService.showToast('复制失败，请重试');
    }
  }

  async refreshKey(): Promise<void> {
    const context = this.deviceKeyContext;

    if (!context || this.keyBusy || !this.settingsActive) return;

    const stillOwner = this.revealGuard(context);
    const canConfirm = () => stillOwner() && this.settingsActive && !this.keyBusy;
    const confirmed = await this.confirmAction(
      '刷新设备 Key？',
      '刷新后，使用旧 Key 的设备会立即离线且无法重新连接。你需要把新 Key 写入代码，或随后执行重新配网。',
      '确认刷新',
      canConfirm,
    );

    if (!confirmed || !canConfirm()) return;

    const expected = captureDeviceV2AccountContext(this.dataService, API.BASE_URL);
    const current = () => {
      if (this.destroyed || this.logicalDeviceId !== context.logicalDeviceId) throw Error('DEVICE_KEY_CONTEXT_CHANGED');
      assertDeviceV2AccountContext(this.dataService, expected);
      return expected;
    };
    this.rotateIdempotencyKey ||= this.requestId('device-key-rotate');
    this.keyOperation = 'rotate';
    this.keyError = '';

    this.clearSecret();
    this.cd.markForCheck();

    try {
      current();
      const response = await this.management.rotateDeviceKeyV2(
        context,
        this.rotateIdempotencyKey,
      );
      current();
      if (response.status !== 200 || response.data.logicalDeviceId !== context.logicalDeviceId
        || response.data.credentialVersion !== context.credentialVersion + 1
        || !response.data.locator || response.data.locator === context.locator) throw Error('DEVICE_KEY_CONTEXT_CHANGED');

      this.applyContext(response.data);

      this.secretKey = response.data.deviceKey;
      this.keyVisible = true;
      this.rotateIdempotencyKey = '';

      await this.noticeService.showToast('设备 Key 已刷新，旧 Key 已失效').catch(() => undefined);
      try {
        if (Capacitor.isNativePlatform()) await invalidateKnownCredentialRoot(
          new CapacitorBleControllerCredentialStore(current), context.logicalDeviceId, current,
          { cloudCredentialVersion: context.credentialVersion },
        );
      } catch {
        current();
        this.keyError = '设备 Key 已刷新；本机蓝牙授权记录待核对，勿重复刷新 Key';
      }
      current();
      await this.userService.getAllInfo().catch(() => false);
      current();
      this.bindDevice();
    } catch (error) {
      try { current(); } catch { return; }
      // A timeout can happen after commit; a retry must keep the same request id.
      this.keyError = this.keyErrorMessage(error, '刷新失败；重试会继续同一笔刷新事务', 'rotate');
    } finally {
      this.keyOperation = '';

      this.cd.markForCheck();
    }
  }

  async verifyProvisioningSwitch(mode: ProvisioningSwitch): Promise<void> {
    if (mode !== this.provisioningSwitch) return;
    await mode.openVerification(preferredTransport =>
      this.navCtrl.navigateForward('/tools/esp32-provision', {
        queryParams: {
          mode: 'reconfigure',
          logicalDeviceId: this.logicalDeviceId,
          verifySwitch: '1',
          ...(preferredTransport ? { preferredTransport } : {}),
        },
      }));
  }

  async startOriginalAdmin(): Promise<void> {
    if (!this.offerOriginalAdmin || this.originalAdminBlocked) return;
    this.openingOriginalAdmin = true;
    try {
      await this.navCtrl.navigateForward('/tools/esp32-provision', {
        queryParams: { mode: 'original-admin', logicalDeviceId: this.logicalDeviceId },
      });
    } finally {
      this.openingOriginalAdmin = false;
      if (!this.destroyed) this.cd.markForCheck();
    }
  }

  async startReconfigure(): Promise<void> {
    if (!this.settingsActive || !this.supportsWifiProvisioning || this.keyBusy
      || this.provisioningSwitch?.selection || this.provisioningSwitch?.pending) return;
    const context = this.deviceKeyContext;
    if (!context) return;
    const current = this.revealGuard(context);
    const canConfirm = () => current() && this.settingsActive && this.supportsWifiProvisioning && !this.keyBusy
      && !this.provisioningSwitch?.selection && !this.provisioningSwitch?.pending;
    const confirmed = (this.provisioningSwitch?.current && this.provisioningSwitch.ready) || await this.confirmAction(
      '先重置设备网络',
      '请按设备说明重置网络，确认能搜到名称以 BLINKER_ 开头的设备。仅重置网络时保留 Key 和蓝牙控制权。如果清除了全部接入信息，配网时会刷新 Key 并重建本地权限，原设备和控制页面仍会保留。',
      '我已重置网络',
      canConfirm,
    );

    if (!confirmed || !canConfirm()) return;

    const preferredTransport = this.provisioningSwitch?.readyTarget;
    await this.navCtrl.navigateForward('/tools/esp32-provision', {
      queryParams: {
        mode: 'reconfigure',
        logicalDeviceId: this.logicalDeviceId,
        ...(preferredTransport ? { preferredTransport } : {}),
      },
    });
  }

  async startGatewayEnrollment(): Promise<void> {
    if (!this.settingsActive || !this.supportsGatewayEnrollment || this.keyBusy) return;

    await this.navCtrl.navigateForward(
      `/device/${encodeURIComponent(this.logicalDeviceId)}/gateway-enrollment`,
    );
  }

  changeName() {
    this.showChangeNameConfirm();
  }

  private get deviceKeyContext(): DeviceKeyContext | null {
    if (!this.device || this.device.config.mode !== 'bbp2') return null;

    const logicalDeviceId = this.device.logicalDeviceId
      || this.device.id
      || this.device.deviceName;

    if (
      logicalDeviceId !== this.logicalDeviceId
      || !Number.isSafeInteger(this.device.credentialVersion)
      || (this.device.credentialVersion ?? 0) < 1
      || !this.device.locator
    ) {
      return null;
    }

    return {
      logicalDeviceId,
      credentialVersion: this.device.credentialVersion!,
      locator: this.device.locator,
    };
  }

  private revealGuard(context: DeviceKeyContext): () => boolean {
    const generation = this.secretGeneration;
    const account = this.dataService.auth?.uuid;
    const epoch = this.dataService.sessionEpoch;
    const authority = API.BASE_URL;
    return () => {
      const current = this.deviceKeyContext;
      return !this.destroyed && generation === this.secretGeneration && !!account
        && account === this.dataService.auth?.uuid && epoch === this.dataService.sessionEpoch
        && authority === API.BASE_URL && this.isOwner && !this.device.config.disabled && !this.device.config.isPreview
        && this.dataService.getDevice(context.logicalDeviceId) === this.device
        && current?.logicalDeviceId === context.logicalDeviceId && current.credentialVersion === context.credentialVersion
        && current.locator === context.locator;
    };
  }

  async showAuthKey(): Promise<void> {
    if (!this.isOwner) return;
    if (this.device.config.authKey) {
      this.showKey = true;

      return;
    }

    const context = this.deviceKeyContext;

    if (!context || this.revealingKey) return;
    const current = this.revealGuard(context);
    if (!current()) return;

    this.revealingKey = true;

    try {
      const response = await this.management.revealDeviceKeyV2(context);

      if (!current()) return;
      if (response.data.logicalDeviceId !== context.logicalDeviceId
        || response.data.credentialVersion !== context.credentialVersion
        || response.data.locator !== context.locator) throw Error('DEVICE_KEY_CONTEXT_CHANGED');
      this.revealedAuthKey = response.data.deviceKey;
      this.showKey = true;
    } catch (error) {
      if (!current()) return;
      await this.noticeService.showToast(this.keyErrorMessage(error, '设备密钥读取失败，请稍后重试'));
    } finally {
      this.revealingKey = false;
    }
  }

  async showChangeNameConfirm() {
    if (!this.canEditDisplay || this.displayBusy) return;
    const id = this.logicalDeviceId, account = captureDeviceV2AccountContext(this.dataService, API.BASE_URL);
    const generation = ++this.displayGeneration;
    this.displayBusy = true; this.displayError = ''; this.cd.markForCheck();
    try {
      const baseline = await boundedSettingsRead(this.management.getDisplayMetadataV2(id));
      this.assertDisplayCurrent(id, account, generation);
      this.dataService.updateDeviceV2DisplayMetadata(baseline);
      const dialog = await this.alertCtrl.create({
        header: '自定义设备名',
        inputs: [{ name: 'customName', value: baseline.name, placeholder: baseline.name, attributes: { maxlength: 128 } }],
        buttons: [
          { text: '取消', role: 'cancel' },
          { text: '确认修改', handler: (data) => {
            if (this.displayCurrent(id, account, generation)) void this.saveName(data.customName, baseline);
          } },
        ],
      });
      this.assertDisplayCurrent(id, account, generation);
      this.confirmDialog = dialog;
      await dialog.present();
    } catch (error) {
      if (this.displayCurrent(id, account, generation)) this.displayError = this.displayErrorMessage(error, true);
    } finally { if (generation === this.displayGeneration) { this.displayBusy = false; if (!this.destroyed) this.cd.markForCheck(); } }
  }

  async saveName(customName: string, baseline?: DeviceDisplayMetadata): Promise<void> {
    if (!this.canEditDisplay || this.displayBusy) return;
    const id = this.logicalDeviceId, account = captureDeviceV2AccountContext(this.dataService, API.BASE_URL);
    const generation = ++this.displayGeneration;
    let writing = false;
    this.displayBusy = true; this.displayError = ''; this.cd.markForCheck();
    try {
      const name = displayText(customName);
      // The dialog freezes its base revision before editing. A direct caller
      // obtains its own baseline; neither path retries a CAS conflict.
      const current = baseline ?? await boundedSettingsRead(this.management.getDisplayMetadataV2(id));
      this.assertDisplayCurrent(id, account, generation);
      if (current.logicalDeviceId !== id) throw Error('DEVICE_V2_DISPLAY_INVALID');
      if (name === current.name) return;
      writing = true;
      const saved = await this.management.saveDisplayMetadataV2({ ...current, name });
      this.assertDisplayCurrent(id, account, generation);
      this.dataService.updateDeviceV2DisplayMetadata(saved);
      // A previously opened alias form must be explicitly reloaded after rename.
      this.displayMetadata = undefined;
    } catch (error) {
      if (this.displayCurrent(id, account, generation)) this.displayError = this.displayErrorMessage(error, !writing);
    } finally { if (generation === this.displayGeneration) { this.displayBusy = false; if (!this.destroyed) this.cd.markForCheck(); } }
  }

  private projectDisplay(id: string, metadata?: DeviceDisplayMetadata): void {
    const labels = metadata?.logicalDeviceId === id ? metadata.capabilities : [];
    this.displayRows = (this.manifests?.load(id)?.fields ?? []).map(field => {
      const alias = labels.find(item => item.key === field.key && item.kind === field.kind && item.type === field.type);
      return { key: field.key, kind: field.kind, type: field.type,
        displayName: alias?.displayName ?? '', trueLabel: alias?.trueLabel ?? '', falseLabel: alias?.falseLabel ?? '' };
    });
  }

  async loadDisplayMetadata(): Promise<void> {
    if (!this.canEditDisplay || this.displayBusy) return;
    const id = this.logicalDeviceId, account = captureDeviceV2AccountContext(this.dataService, API.BASE_URL);
    const generation = ++this.displayGeneration;
    this.displayOpen = true; this.displayBusy = true; this.displayError = ''; this.displayMetadata = undefined;
    try {
      // The catalog and Manifest are display data only. A successful read
      // supplies the revision needed by the conditional write.
      if (this.displayDenied) this.displayRows = [];
      else this.projectDisplay(id, this.device.displayMetadata);
      this.cd.markForCheck();
      const current = await boundedSettingsRead(this.management.getDisplayMetadataV2(id));
      this.assertDisplayCurrent(id, account, generation);
      if (current.logicalDeviceId !== id || (this.device.displayMetadata?.revision ?? -1) > current.revision) {
        this.displayError = '功能名称已更新，请重新加载后确认。';
        return;
      }
      this.dataService.updateDeviceV2DisplayMetadata(current);
      this.assertDisplayCurrent(id, account, generation);
      this.displayDenied = false;
      this.displayMetadata = current;
      this.projectDisplay(id, current);
    } catch (error) {
      if (this.displayCurrent(id, account, generation)) this.displayError = this.displayErrorMessage(error, true);
    } finally { if (generation === this.displayGeneration) { this.displayBusy = false; if (!this.destroyed) this.cd.markForCheck(); } }
  }

  get canSaveDisplay(): boolean { return this.canEditDisplay && !this.displayBusy && !!this.displayMetadata && this.displayRows.length > 0; }
  async saveDisplayMetadata(): Promise<void> {
    if (!this.canSaveDisplay) return;
    const id = this.logicalDeviceId, account = captureDeviceV2AccountContext(this.dataService, API.BASE_URL);
    const generation = ++this.displayGeneration;
    const current = this.displayMetadata!;
    this.displayBusy = true; this.displayError = ''; this.cd.markForCheck();
    try {
      const saved = await this.management.saveDisplayMetadataV2(mergeCapabilityNames(current, this.displayRows));
      this.assertDisplayCurrent(id, account, generation);
      this.dataService.updateDeviceV2DisplayMetadata(saved); this.displayMetadata = saved;
      await this.noticeService.showToast('功能名称已保存');
    } catch (error) {
      if (this.displayCurrent(id, account, generation)) this.displayError = this.displayErrorMessage(error);
    } finally { if (generation === this.displayGeneration) { this.displayBusy = false; if (!this.destroyed) this.cd.markForCheck(); } }
  }

  private assertDisplayCurrent(id: string, account: ReturnType<typeof captureDeviceV2AccountContext>, generation: number): void {
    assertDeviceV2AccountContext(this.dataService, account);
    if (this.destroyed || account.authority !== API.BASE_URL || generation !== this.displayGeneration
      || id !== this.logicalDeviceId || !this.canEditDisplay) throw Error('DEVICE_V2_ACCOUNT_CONTEXT_CHANGED');
  }
  private displayCurrent(id: string, account: ReturnType<typeof captureDeviceV2AccountContext>, generation: number): boolean {
    try { this.assertDisplayCurrent(id, account, generation); return true; } catch { return false; }
  }
  private displayErrorMessage(error: unknown, readOnly = false): string {
    if (error instanceof GatewayHttpError && [401, 403, 404, 410].includes(error.httpStatus)) {
      this.displayDenied = true;
      this.displayMetadata = undefined;
      this.displayRows = [];
      this.displayOpen = false;
      this.clearSecret();
      return '无法访问此设备，请返回设备列表核对账号和权限。';
    }
    if (error instanceof GatewayHttpError && error.httpStatus === 409) {
      this.displayMetadata = undefined;
      return '设备名称或功能名称已被修改，请重新加载后核对；不会自动覆盖。';
    }
    if (error instanceof Error && error.message === 'DEVICE_V2_DISPLAY_INVALID') return '名称过长或包含无效字符，请检查后再保存。';
    if (readOnly) return this.displayOpen && this.displayRows.length && !this.displayMetadata
      ? '暂时无法更新，当前内容仅供查看。请在网络恢复后重新加载。'
      : '暂时无法读取名称，请检查网络后重试。';
    this.displayMetadata = undefined;
    return '尚未确认保存结果，请重新加载核对；不会自动重发。';
  }

  async selectIcon(): Promise<void> {
    if (this.isSharedDevice || this.imageSaving) return;

    const device = this.device;

    this.imageSaving = true;

    try {
      const context = device.config.isPreview ? undefined
        : captureDeviceV2AccountContext(this.dataService, API.BASE_URL);

      const modal = await this.modalCtrl.create({
        component: DeviceIconPage,
        componentProps: { currentImage: device.config.image },
      });

      await modal.present();

      const { data: image } = await modal.onDidDismiss<string>();

      if (typeof image !== 'string' || image === device.config.image || this.destroyed) return;
      if (context) assertDeviceV2AccountContext(this.dataService, context);

      if (!device.config.isPreview && !await this.deviceService.saveDeviceConfig(device, { image })) {
        throw new Error('image-save-failed');
      }

      if (context) assertDeviceV2AccountContext(this.dataService, context);
      if (this.destroyed) return;

      device.config.image = image;

      device.subject.next({ key: 'image', value: image });
      this.cd.markForCheck();
    } catch {
      if (!this.destroyed) await this.noticeService.showToast('保存设备图片失败，请稍后重试');
    } finally {
      this.imageSaving = false;

      if (!this.destroyed) this.cd.markForCheck();
    }
  }

  async copyDeviceId(): Promise<void> {
    const id = this.device.id || this.device.deviceName;

    try {
      await this.writeClipboard(id);
      await this.noticeService.showToast('设备 ID 已复制');
    } catch {
      await this.noticeService.showToast('复制失败，请重试');
    }
  }

  unbind() {
    this.showUnbindConfirm();
  }

  async showUnbindConfirm(): Promise<void> {
    const device = this.device, id = this.logicalDeviceId, shared = this.isSharedDevice;
    const account = this.dataService.auth?.uuid, epoch = this.dataService.sessionEpoch;
    const authority = API.BASE_URL, view = this.viewGeneration;
    if (this.unbinding || !account || !this.dataService.auth?.accessToken
      || !id || !device || !this.settingsActive || this.destroyed) return;

    const sameAccount = () => !!this.dataService.auth?.accessToken && this.dataService.auth.uuid === account
      && this.dataService.sessionEpoch === epoch && API.BASE_URL === authority;
    const current = () => sameAccount() && !this.destroyed && this.settingsActive
      && this.viewGeneration === view && this.logicalDeviceId === id;
    const sameCard = () => current() && this.device === device && this.dataService.getDevice(id) === device
      && (device.id || device.deviceName) === id && shared === this.isSharedDevice;
    if (!sameCard()) return;

    this.unbinding = true;
    try {
      // A cached card may predate grant IDs. Resolve it before presenting the
      // confirmation, never by looking up the latest grant after confirmation.
      const initial = shared ? device.data?.shareId : undefined;
      let shareId = initial;
      let name = device.config.customName || device.name || id;
      if (shared && !shareId) {
        const rows = (await this.sharing.listReceived()).filter(
          row => row.logicalDeviceId === id && row.share.state === 'active',
        );
        if (!sameCard()) return;
        if (rows.length !== 1 || !rows[0].share.shareId) {
          await this.noticeService.showToast('未能确认这份共享，请刷新设备列表后核对');
          return;
        }
        shareId = rows[0].share.shareId;
        name = rows[0].name;
      }
      const matches = () => sameCard() && (!shared || (device.data?.shareId === initial
        && !this.dataService.share.received.some(row => row.logicalDeviceId === id && row.share.shareId !== shareId)));
      if (!matches()) {
        if (current()) await this.noticeService.showToast('设备共享已变更，请刷新列表后重新确认');
        return;
      }
      const confirmed = await this.confirmAction(
        shared ? '确认退出分享' : '确认移除设备',
        shared ? '退出后，你将失去该设备的分享权限'
          : '移除后，云端归属和分享权限将失效；如有设备 Key，也会失效。蓝牙或局域网设备交给他人前仍需现场重置授权，再重新添加。仅重启或移除云端记录不代表本地权限已清除。',
        shared ? '退出分享' : '移除设备',
        matches, name,
      );
      if (!confirmed || !current()) return;
      if (!matches()) {
        await this.noticeService.showToast('设备信息已变更，请刷新列表后重新确认');
        return;
      }

      if (!shared) {
        if (await this.removeOwnedDevice() && current()) {
          this.navCtrl.navigateRoot('/');
          void this.userService.getAllInfo();
        }
        return;
      }

      const result = await this.sharing.leaveShare(id, shareId);
      if (!sameAccount()) return;
      if (result.share.state !== 'revoked' || result.share.shareId !== shareId) throw new Error('退出共享未确认');
      const stillDisplayed = matches();
      this.dataService.forgetReceivedShare(id, shareId);
      if (!stillDisplayed || !current()) return;
      await this.noticeService.showToast(result.realtimeRefreshPending
        ? '已退出分享，通信权限同步中' : '已退出分享');
      if (!current() || (this.dataService.getDevice(id) && !matches())) return;
      this.navCtrl.navigateRoot('/');
      void this.userService.getAllInfo().catch(() => false);
    } catch (error) {
      if (current()) await this.noticeService.showToast(shared ? leaveShareFailure(error) : '移除设备未确认，请刷新设备列表后核对');
    } finally {
      this.unbinding = false;
    }
  }

  private async removeOwnedDevice(): Promise<boolean> {
    try {
      if (this.device.config.mode === 'bbp2') {
        const id = this.device.id || this.device.deviceName;

        if (!id) throw new Error('设备标识无效');

        const expected = captureDeviceV2AccountContext(this.dataService, API.BASE_URL);

        const current = () => {
          if (this.destroyed || this.logicalDeviceId !== id || API.BASE_URL !== expected.authority) {
            throw Error('DEVICE_REMOVAL_CONTEXT_CHANGED');
          }

          assertDeviceV2AccountContext(this.dataService, expected);

          return expected;
        };

        const retirement = new WiFiProvRetirement(new CapacitorWiFiProvAllocationStore(current),
          new CapacitorBleControllerCredentialStore(current), this.management, current);

        let confirmation: Promise<void> | undefined;
        const { allocationCleanupPending } = await retirement.removeOwned(id, result => {
          current();
          this.userService.forgetOwnedDevice(id);
          this.clearSecret(); this.cd.markForCheck();
          confirmation = this.noticeService.showToast(this.removalConfirmationMessage(result));
          void confirmation.catch(() => undefined);
        });
        await confirmation?.catch(() => undefined);
        if (allocationCleanupPending) await this.noticeService.showToast(
          '设备已移除，本机授权或未决记录待核对；其它设备卡不受影响',
        );

        return true;
      }

      await this.noticeService.showToast('当前仅支持 V2 设备移除，请先确认设备接入类型');

      return false;
    } catch (error) {
      // No raw HTTP error bodies or secret-bearing request objects in logs.
      const code = error instanceof GatewayHttpError ? error.code : undefined;

      await this.noticeService.showToast(code === 'DEVICE_V2_REMOVAL_LOCAL_LIFECYCLE_REQUIRED'
        ? '该接入类型的移除流程尚未开放，设备未被移除'
        : code === 'DEVICE_V2_REMOVAL_ROUTE_CHANGING'
          ? '设备通信路由正在调整，请稍后重试'
          : '设备移除未确认，请刷新设备列表后重试');

      return false;
    }
  }

  private removalConfirmationMessage(result: DeviceRemovalResponse): string {
    return result.data.rootDisposition === 'retained_for_other_registration'
      ? '设备已移除；同一设备的其它设备卡保留，本地权限尚未确认清除'
      : result.data.brokerCleanupPending || result.data.realtimeRefreshPending
        ? '云端授权已撤销，通信清理中；本地权限尚未确认清除'
        : '设备已从云端移除；本地权限尚未确认清除';
  }

  private applyContext(context: DeviceKeyContext): void {
    this.device.credentialVersion = context.credentialVersion;
    this.device.locator = context.locator;
    this.bindProvisioningSwitch();
  }

  private clearSecret(): void {
    ++this.secretGeneration;
    this.dismissStaleConfirmation();
    this.revealedAuthKey = '';
    this.showKey = false;
    this.secretKey = '';
    this.keyVisible = false;
  }

  private async writeClipboard(value: string): Promise<void> {
    await Clipboard.write({ string: value });
  }

  private dismissStaleConfirmation(): void {
    const active = this.pendingConfirmation;
    if (active?.dialog && !active.current()) {
      void active.dialog.dismiss();
      active.dialog = undefined;
    }
  }

  private async confirmAction(
    header: string,
    message: string,
    confirmText: string,
    current: () => boolean,
    subHeader?: string,
  ): Promise<boolean> {
    if (this.pendingConfirmation || !current()) return false;
    const active: { current: () => boolean; dialog?: HTMLIonAlertElement } = { current };
    this.pendingConfirmation = active;
    let dialog: HTMLIonAlertElement | undefined;
    try {
      dialog = await this.alertCtrl.create({
        header,
        subHeader,
        message,
        buttons: [
          { text: '取消', role: 'cancel' },
          { text: confirmText, role: 'confirm' },
        ],
      });
      if (!current()) { dialog.remove(); return false; }
      this.confirmDialog = dialog;
      await dialog.present();
      if (!current()) { await dialog.dismiss(); return false; }
      active.dialog = dialog;
      return (await dialog.onDidDismiss()).role === 'confirm';
    } finally {
      this.pendingConfirmation = undefined;
      if (this.confirmDialog === dialog) this.confirmDialog = undefined;
    }
  }

  private keyErrorMessage(error: unknown, fallback: string, operation: 'reveal' | 'rotate' = 'reveal'): string {
    if (error instanceof GatewayHttpError) {
      if (error.code === 'DEVICE_KEY_RECENT_AUTH_REQUIRED') {
        return operation === 'rotate' ? '刷新设备 Key 需要近期登录，请先退出并重新登录' : fallback;
      }

      if (operation === 'rotate' && error.code === 'DEVICE_KEY_STEP_UP_UNAVAILABLE') {
        return '设备 Key 安全校验暂时不可用，请稍后重试；无需重新创建设备';
      }

      if (error.httpStatus === 403) return '只有设备所有者可以管理设备 Key';
    }

    return fallback;
  }

  private requestId(prefix: string): string {
    const suffix = globalThis.crypto?.randomUUID?.()
      ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;

    return `${prefix}-${suffix}`;
  }

  async addShortcut() {
    try {
      const result = await this.deviceShortcutService.pinDevice(this.device);

      if (result === 'requested') {
        await this.noticeService.showToast('已提交添加桌面快捷方式请求');
      } else {
        await this.noticeService.showToast('当前设备或桌面不支持添加快捷方式');
      }
    } catch (error) {
      console.error('Failed to add the device shortcut', error);
      await this.noticeService.showToast('添加桌面快捷方式失败，请稍后重试');
    }
  }

  selectMenuItem(item: MenuListItem): void {
    if (item.disabled) return;
    if (item.id === 'timer' && (!this.timerEntry.available || item.route !== `/device-manager/${this.id}/timer`)) return;
    if (item.id === 'home-card') {
      this.openHomeCardSettings();
      return;
    }
    if (item.id === 'rooms') {
      void this.selectRooms();

      return;
    }
    if (item.route) {
      void this.navCtrl.navigateForward(item.route);

      return;
    }

    if (item.id === 'shortcut') {
      void this.addShortcut();

      return;
    }

    if (item.id === 'unbind') {
      this.unbind();
    }
  }

  openHomeCardSettings(): void {
    if (!this.canEditHomeCard) return;
    const id = this.logicalDeviceId || this.device.deviceName;
    if (this.cardEditor!.beginSingle(id)) this.cardEditor!.openSettings(id);
  }
}
