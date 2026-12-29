import { prepareDeviceGuide } from '../../core/services/first-device-guide';
import {
  ChangeDetectionStrategy,
  ChangeDetectorRef,
  Component,
  NgZone,
  OnDestroy,
  OnInit,
  signal,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { Capacitor, type Plugin, PluginListenerHandle } from '@capacitor/core';
import { Subscription } from 'rxjs';

import {
  AlertController,
  IonBackButton,
  IonButtons,
  IonContent,
  IonHeader,
  IonTitle,
  IonToolbar,
  NavController,
  ToastController,
} from '@ionic/angular/standalone';
import { ActivatedRoute } from '@angular/router';
import { API } from 'src/app/configs/api.config';
import { queryOnProvisioningTransport } from 'src/app/core/device-v2/provisioning/wifiprov-switch-query';
import { getServiceRegion } from 'src/app/configs/service-region.config';
import { androidLabEnabled } from 'src/app/configs/android-lab';
import { OppoBleDiagnostics } from './oppo-ble-diagnostics';
import { environment } from '../../../environments/environment';
import { bleScanner } from 'src/app/core/bluetooth/scan';
import { BleScanFeedback, bleScanFailureCode } from './ble-scan-feedback';
import { AndroidSettings, NativeSettings } from 'capacitor-native-settings';
import { NearbySoftAp, nearbySoftApFailureText, nearbySoftApSettingsTarget, readNearbySoftAp, supportsNearbySoftAp } from './nearby-softap';
import { observeWiFiProvLocal, WiFiProvLocalDiagnostic, WiFiProvLocalPhase }
  from 'src/app/core/device-v2/provisioning/wifiprov-local-diagnostic';
import { assertDeviceV2AccountContext, captureDeviceV2AccountContext,
  DeviceV2AccountContext } from 'src/app/core/device-v2/account-scope';
import {
  CapacitorBleControllerCredentialStore,
  clearBleControllerCredentialSecrets,
} from 'src/app/core/device-v2/ble-direct';
import { CapacitorEsp32ProvisioningTransport } from 'src/app/core/device-v2/provisioning/capacitor-esp32-wifiprov.transport';
import {
  decodeBlinkerConfigInfo,
  encodeBlinkerConfigInfoRequest,
  configureBlinkerAccess,
  BLINKER_CONFIG_ENDPOINT,
  BlinkerConfigOperation,
  BlinkerConfigInfo,
  Esp32ProvisioningTransport,
} from 'src/app/core/device-v2/provisioning/esp32-wifiprov';
import { DeviceUiPort } from 'src/app/core/device-v2/device-ui.port';
import { WiFiProvAdmin, WiFiProvIdentity } from 'src/app/core/device-v2/provisioning/wifiprov-admin';
import { base64UrlEncode } from 'src/app/core/device-v2/base64url';
import { WiFiProvRekeyCoordinator } from 'src/app/core/device-v2/provisioning/wifiprov-rekey-coordinator';
import { HttpWiFiProvRekeyGateway } from 'src/app/core/device-v2/provisioning/wifiprov-rekey-gateway';
import { CapacitorWiFiProvRekeyJournal } from 'src/app/core/device-v2/provisioning/wifiprov-rekey-journal';
import { authorizeWiFiProvRekeySetup } from 'src/app/core/device-v2/provisioning/wifiprov-rekey-wire';
import { allocationContext, WiFiProvAllocation, sameAllocationContext } from 'src/app/core/device-v2/provisioning/wifiprov-allocation';
import { createFreshSealed, reconcileSealedInstallation }
  from 'src/app/core/device-v2/provisioning/wifiprov-sealed-allocation';
import type { WiFiProvSealedInstallation } from 'src/app/core/device-v2/provisioning/wifiprov-sealed-installation-contract';
import { assertWiFiProvWritePreflight } from 'src/app/core/device-v2/provisioning/wifiprov-write-preflight';
import { invalidateKnownCredentialRoot } from 'src/app/core/device-v2/ble-direct/credential-root-lifecycle';
import { supportsFirstInstall, WiFiProvFirstInstallPort }
  from 'src/app/core/device-v2/provisioning/wifiprov-first-install';
import { readWiFiProvPoP } from 'src/app/core/device-v2/provisioning/wifiprov-pop';
import { canOfferOriginalAdmin, installOriginalAdmin } from 'src/app/core/device-v2/provisioning/wifiprov-original-admin';
import { explicitWiFiRejectionReason, WiFiProvWiFiFailureReason }
  from 'src/app/core/device-v2/provisioning/wifiprov-wifi-failure';
import { supportsWifiReconfigure, WiFiProvWifiReconfigurePort }
  from 'src/app/core/device-v2/provisioning/wifiprov-wifi-reconfigure';
import { WiFiProvCloudCheck, WiFiProvCloudDiagnostic, WiFiProvCloudObservation, WiFiProvCloudReconciliation, WiFiProvUnknownWiFiReceipt }
  from 'src/app/core/device-v2/provisioning/wifiprov-cloud-reconciliation';
import { confirmWiFiProvCompletion, WIFI_PROV_COMPLETION_WINDOW_MS, wiFiProvCompletionResult, WiFiProvCompletionResult, WiFiProvOfficialReceipt }
  from 'src/app/core/device-v2/provisioning/wifiprov-completion';
import { createWiFiProvUnknownCheckpoint, wiFiProvUnknownAvailability, WiFiProvUnknownRecovery }
  from 'src/app/core/device-v2/provisioning/wifiprov-unknown-checkpoint';
import { waitForWiFiProvAccount } from 'src/app/core/device-v2/provisioning/wifiprov-account-ready';
import { readWiFiProvSoftApAttempt } from 'src/app/core/device-v2/provisioning/wifiprov-network-state';
import { waitForWiFiProvWebNetwork } from 'src/app/core/device-v2/provisioning/wifiprov-web-network';
import { WiFiProvSoftApStages, WiFiProvSoftApHandoff, consumeWiFiProvSoftApHandoff,
  assertWiFiProvSoftApHandoff, isolatedWiFiProvOwner } from 'src/app/core/device-v2/provisioning/wifiprov-softap-stages';
import { readSystemConnectedConfigInfo, supportsSystemConnectedConfigInfo }
  from 'src/app/core/device-v2/provisioning/wifiprov-config-info-read';
import { WiFiProvCloudLease, wiFiProvCloudBoundary } from 'src/app/core/device-v2/provisioning/wifiprov-cloud-boundary';
import { supportsSpaceOnlyTarget } from 'src/app/core/device-v2/provisioning/wifiprov-owned-options';
import { WiFiProvSoftApAcquisition } from 'src/app/core/device-v2/provisioning/wifiprov-softap-acquisition';
import { assertProvisioningWritable, assertSystemConnectedReadOnly, supportsSystemConnectedReadOnly, systemConnectedErrorMessage }
  from 'src/app/core/device-v2/provisioning/wifiprov-system-connected';
import { assertWiFiProvCloudTransport, protectedWiFiProvManagement,
  WiFiProvManagement } from 'src/app/core/device-v2/provisioning/wifiprov-management-port';
import { logicalDevicePeerId } from 'src/app/core/protocol/device-v2';
import { CapacitorWiFiProvAllocationStore } from 'src/app/core/device-v2/provisioning/wifiprov-allocation-store';
import { WiFiProvRetirement } from 'src/app/core/device-v2/provisioning/wifiprov-retirement';
import { sameBytes } from 'src/app/core/device-v2/ble-direct/wire';
import { DeviceV2ManagementService } from 'src/app/core/services/device-v2-management.service';
import { DataService } from 'src/app/core/services/data.service';
import { UserService } from 'src/app/core/services/user.service';
import { AppVisibilityService, AppVisibilityTransition } from 'src/app/core/services/app-visibility.service';
import { DeviceKeyContext, GatewayHttpError, type WiFiProvCreateMode } from 'src/app/core/model/response.model';
import { wiFiProvAllocationConflict, wiFiProvPendingMessage } from 'src/app/core/device-v2/provisioning/wifiprov-allocation-conflict';
import {
  BleDevice,
  ConnectOptions,
  PlatformCapabilities,
  SoftApPurpose,
  ProvisionResult,
  ProvisioningDevice,
  WifiNetwork,
  WiFiProv,
  WiFiProvTransport,
} from 'capacitor-wifiprov';

type ProvisionPhase =
  | 'idle'
  | 'context'
  | 'permissions'
  | 'scanning'
  | 'selecting'
  | 'connecting'
  | 'ready'
  | 'provisioning'
  | 'success'
  | 'error';

interface SavedNetwork {
  ssid: string;
  password: string;
  remember: boolean;
}

interface AllocationBase {
  logicalDeviceId: string;
  deviceKey: string;
  deviceInstanceId: Uint8Array;
  accessEpoch: number;
  networkOnlyReconfiguration?: true;
}

type PreservedAccessAllocation = AllocationBase & {
  preserveAccess: true;
  credentialStored: true;
};

type CloudOnlyAllocation = AllocationBase & {
  preserveAccess: false;
  credentialStored: true;
};

type BootstrapAllocation = AllocationBase & {
  preserveAccess: false;
  directBootstrap: true;
  credentialVersion: number;
  locator: string;
};

type DeviceAllocation =
  | PreservedAccessAllocation
  | CloudOnlyAllocation
  | BootstrapAllocation;

type ProvisionAccountContext = DeviceV2AccountContext & { generation: number };
type SoftApConnectionMode = NonNullable<ConnectOptions['softApConnectionMode']>;

interface SuspendedSoftApHandoff {
  readonly checkpoint: WiFiProvSoftApHandoff;
  readonly account: DeviceV2AccountContext;
  readonly identity?: Readonly<DeviceKeyContext>;
}

interface UnknownWiFiReceipt extends WiFiProvUnknownWiFiReceipt {
  readonly account: DeviceV2AccountContext;
  readonly identity: DeviceKeyContext;
  readonly reader: WiFiProvCloudReconciliation;
  recovery?: WiFiProvUnknownRecovery;
}

interface CompletionAttempt extends WiFiProvUnknownWiFiReceipt {
  readonly account: DeviceV2AccountContext;
  readonly rekey?: true;
}

interface CompletionClose {
  readonly attempt: CompletionAttempt;
  readonly owner: ReturnType<typeof isolatedWiFiProvOwner>;
  readonly lease: WiFiProvCloudLease;
  readonly finish: () => void;
  cleared: boolean;
  blocked?: WiFiProvCompletionResult;
}

@Component({
  selector: 'app-esp32-provision',
  templateUrl: './esp32-provision.page.html',
  styleUrls: ['./esp32-provision.page.scss'],
  standalone: true,
  changeDetection: ChangeDetectionStrategy.Eager,
  imports: [
    FormsModule,
    IonBackButton,
    IonButtons,
    IonContent,
    IonHeader,
    IonTitle,
    IonToolbar,
  ],
})
export class Esp32ProvisionPage implements OnInit, OnDestroy {
  transport: WiFiProvTransport = 'ble';
  readonly security = 1;
  devicePrefix = 'BLINKER_';
  emptyScanMessage = '';
  deviceName = '';
  private softApNameAtFocus?: string;
  nearbySoftAp: NearbySoftAp[] = [];
  nearbySoftApScanning = false;
  nearbySoftApMessage = '';
  nearbySettings?: 'permission' | 'location';
  openingNearbySettings = false;
  softApPassword = '';
  softApNameError = '';
  softApPasswordError = '';
  provisioningPoP = '';
  provisioningPoPVisible = false;
  provisioningPoPError = '';

  devices: BleDevice[] = [];
  selectedDevice?: ProvisioningDevice;
  networks: WifiNetwork[] = [];
  ssid = '';
  password = '';
  passwordVisible = false;
  rememberNetwork = false;
  private passwordTarget?: string;
  private pickedNetwork?: WifiNetwork;
  private readonly blinkerSessions = new WeakSet<ProvisioningDevice>();
  private pendingChoiceSsid?: string;
  networkStorageNotice = '';
  networkClearPending = false;
  scanningNetworks = false;
  networkScanMessage = '';
  blinkerDeviceName = 'ESP32 WiFiBLE';

  phase: ProvisionPhase = 'idle';
  statusMessage = '选择配网方式并连接处于配网模式的 ESP32';
  progress = 0;
  result?: ProvisionResult;
  capabilities?: PlatformCapabilities;
  private capabilityRead?: 'pending' | 'failed';
  readonly nativeSupported = Capacitor.isNativePlatform();
  readonly provisioningDiagnosticsEnabled = !environment.production;
  readonly oppoBle = androidLabEnabled('labOppoBleAttemptDiagnostics') ? new OppoBleDiagnostics() : undefined;
  handoffWaiting?: 'cloud' | 'local';
  acquisitionWaiting = false;
  wifiCloudState: 'idle' | 'checking' | WiFiProvCloudCheck | 'error' = 'idle';
  unknownRecoveries: WiFiProvUnknownRecovery[] = [];
  unknownRecoveryLoading = false;
  unknownRecoveryError = '';
  wifiCheckpointState: 'idle' | 'saving' | 'saved' | 'unconfirmed' = 'idle';
  completion?: WiFiProvCompletionResult;
  completionActionMessage = '';
  completionDiagnostics: readonly (WiFiProvCloudDiagnostic & { readonly run: number })[] = [];
  private completionDiagnosticRun = 0;
  localDiagnostics: readonly (WiFiProvLocalDiagnostic & { readonly run: number })[] = [];
  private localDiagnosticRun = 0;
  private retiredLocalRun = 0;
  get localTimingsJson(): string { return JSON.stringify({ version: 1, events: this.localDiagnostics }); }
  get localTimingSummary(): string {
    const last = this.localDiagnostics[this.localDiagnostics.length - 1];
    if (!last) return '';
    if (last.outcome === 'enter' && last.run <= this.retiredLocalRun) return `${this.localPhaseTitle(last.phase)} · 已暂停`;
    return this.formatLocalTiming(last);
  }
  get localTimingHistory(): string[] {
    // The latest event is already in the summary. Never show an old start as still running.
    return this.localDiagnostics.slice(0, -1).filter(row => row.outcome !== 'enter').map(row => this.formatLocalTiming(row));
  }
  private localPhaseTitle(phase: WiFiProvLocalPhase): string {
    return {
      'ble-permissions': '蓝牙配网权限', 'softap-permissions': '热点配网权限',
      'softap-manual-permissions': '手动连接热点权限', 'softap-discovery': '扫描附近热点',
      select: '选择配网设备', connect: '连接配网设备', 'wifi-scan': '读取 Wi-Fi 列表',
    }[phase];
  }
  private formatLocalTiming(row: WiFiProvLocalDiagnostic): string {
    const phase = this.localPhaseTitle(row.phase);
    if (row.outcome === 'enter') return `${phase} · 进行中`;
    const outcome = row.outcome === 'success' ? '已完成' : '失败';
    let reason = '';
    switch (row.code) {
      case 'WIFIPROV_LOCATION_PERMISSION_REQUIRED':
      case 'SOFTAP_DISCOVERY_PERMISSION_REQUIRED': reason = '定位权限未授予'; break;
      case 'SOFTAP_DISCOVERY_LOCATION_DISABLED': reason = '系统定位未开启'; break;
      case 'WIFIPROV_PERMISSION_REQUIRED': reason = '权限未确认'; break;
      case 'WIFIPROV_PERMISSION_TIMEOUT':
      case 'SOFTAP_DISCOVERY_TIMEOUT': reason = '等待超时'; break;
    }
    return `${phase} · ${outcome} · ${row.elapsedMs} ms${reason ? ' · ' + reason : ''}`;
  }
  private localDiagnosticStep<T>(phase: WiFiProvLocalPhase, work: () => Promise<T>): Promise<T> {
    if (!this.provisioningDiagnosticsEnabled) return work();
    const generation = this.generation, run = ++this.localDiagnosticRun;
    return observeWiFiProvLocal(phase, work, event => {
      if (!this.current(generation)) return;
      this.localDiagnostics = [...this.localDiagnostics.slice(-31), { ...event, run }];
      this.cdr.detectChanges();
    });
  }

  get completionTimingsJson(): string { return JSON.stringify({ version: 1, events: this.completionDiagnostics }); }
  get completionTimingSummary(): string {
    const last = this.completionDiagnostics[this.completionDiagnostics.length - 1];
    if (!last) return '';
    const phase = { closeLocal: '释放配网连接', assertCloud: '网络隔离检查', read: '云端查询' }[last.phase];
    const state = last.outcome === 'enter' ? this.completionChecking ? '进行中' : '未完成'
      : last.outcome === 'failure' ? '失败' : last.phase !== 'read' ? '已完成'
        : last.result === 'online' ? '已确认上线' : last.result === 'unavailable' ? '暂不可用' : '尚未确认';
    return `${phase} · ${state}${last.outcome === 'enter' ? '' : ` · ${last.elapsedMs} ms`}`
      + (last.code ? ` · ${last.code}` : '')
      + (last.status === undefined ? '' : last.status === 0 ? ' · 网络错误' : ` · HTTP ${last.status}`);
  }

  private completionDiagnosticSink(generation: number, attempt: CompletionAttempt | UnknownWiFiReceipt): ((event: WiFiProvCloudDiagnostic) => void) | undefined {
    if (!this.provisioningDiagnosticsEnabled) return undefined;
    const run = ++this.completionDiagnosticRun;
    return event => {
      if (!this.current(generation) || (this.completionAttempt !== attempt && this.unknownWiFi !== attempt)) return;
      this.completionDiagnostics = [...this.completionDiagnostics.slice(-31), { ...event, run }];
      this.cdr.detectChanges();
    };
  }

  private listeners: PluginListenerHandle[] = [];
  private scanTimer?: ReturnType<typeof setTimeout>;
  readonly scanFeedback = new BleScanFeedback();
  scanRetrySeconds = this.scanFeedback.retrySeconds;
  private scanRetryTimer?: ReturnType<typeof setTimeout>;
  get scanTimingsJson(): string { return JSON.stringify({ version: 1, events: this.scanFeedback.events }); }
  get scanTimingSummary(): string {
    const last = this.scanFeedback.events[this.scanFeedback.events.length - 1];
    if (!last) return '';
    const phase = { permissions: '扫描权限', ownership: '扫描器交接', 'native-start': '原生扫描启动',
      discovery: '发现设备', 'native-stop': '停止扫描' }[last.phase];
    const outcome = { enter: '进行中', ok: '已完成', 'first-result': '首个结果', completed: '已结束',
      stopped: '已停止', cancelled: '已取消', deadline: '达到扫描时限', failure: '失败' }[last.outcome];
    const reason = this.scanFeedback.permissionFailure;
    const summary = `${phase} · ${reason ?? outcome} · ${last.elapsedMs} ms`;
    if (last.phase !== 'native-stop') return summary;
    // A quick stop can finish straight from native-start, without a discovery phase.
    const rows = this.scanFeedback.events;
    for (let i = rows.length - 2; i >= 0 && rows[i].run === last.run; i--) {
      const previous = rows[i];
      if (previous.phase === 'native-stop') continue;
      const title = previous.phase === 'native-start'
        ? previous.outcome === 'cancelled' ? '扫描启动已取消' : '原生扫描启动'
        : previous.outcome === 'deadline' ? '达到扫描时限' : '扫描用时';
      return `${title} · ${previous.elapsedMs} ms，${summary}`;
    }
    return summary;
  }
  get scanFailureHint(): string {
    const last = this.scanFeedback.events[this.scanFeedback.events.length - 1];
    return last?.code === 'BLE_SCAN_BUSY' ? '扫描器仍被占用，请结束当前扫描后再试。'
      : last?.code === 'BLE_SCAN_CLOSE_FAILED' ? '扫描关闭未确认，请手动重新开始。' : '';
  }
  private destroyed = false;
  private viewActive = true;
  private generation = 0;
  private closeFailed = false;
  private nativeSessionQuarantined = false;
  private readonly subscriptions = new Subscription();
  private initializing?: Promise<void>;
  private selectionStarting?: Promise<ProvisioningDevice>;
  private allocation?: DeviceAllocation;
  private rotationIdempotencyKey = '';
  private accountContext?: ProvisionAccountContext;
  private reconfigureContext?: DeviceKeyContext;
  private readonly reconfigureTarget: string | null;
  readonly originalAdmin: boolean;
  verifySwitch: boolean;
  private verifiedSwitchSession?: { selected: ProvisioningDevice; generation: number };
  switchCheckMessage = '';
  private switchChecking?: object;
  private reconfigureReady = false;
  private reconfigureContextRejected = false;
  private reconfigureAbort?: AbortController;
  // clearState is not proof that SDK callbacks can no longer rebind the process.
  // Keep the legacy main-process fence; isolated worker sessions never clear it.
  private softApNetworkUnconfirmed = false;
  private readonly phoneNetworkWait = signal<AbortSignal | undefined>(undefined);
  get waitingForPhoneNetwork(): boolean { return this.phoneNetworkWait()?.aborted === false; }
  private cloudNetworkAbort = new AbortController();
  private provisionTransport?: WiFiProvTransport;
  private provisioningGeneration?: number;
  private softApStages?: WiFiProvSoftApStages;
  private softApCloudLease?: WiFiProvCloudLease;
  private softApIsolatedOwner?: ReturnType<typeof isolatedWiFiProvOwner>;
  private suspendedHandoff?: SuspendedSoftApHandoff;
  private confirmedIdentityContext?: DeviceKeyContext;
  private localAcquisition?: WiFiProvSoftApAcquisition;
  private visibilityReason?: AppVisibilityTransition['reason'];
  private pauseRetained = false;
  private stageClosing?: Promise<void>;
  private softApSpec?: { name: string; transport: 'softap'; security: 1; softApPassword?: string; pop?: string; softApPurpose?: SoftApPurpose };
  private selectedSoftApMode: SoftApConnectionMode = 'sdk-managed';
  private firstInstallRequested = false;
  private firstInstallPort?: WiFiProvFirstInstallPort;
  private wifiReconfigureRequested = false;
  private wifiReconfigurePort?: WiFiProvWifiReconfigurePort;
  private pendingWiFi?: UnknownWiFiReceipt;
  private unknownWiFi?: UnknownWiFiReceipt;
  private wifiCloudAbort?: AbortController;
  private completionAbort?: AbortController;
  private completionNavigationAbort?: AbortController;
  private completionAttempt?: CompletionAttempt;
  private confirmNewDeviceGuide?: (id: string) => void;
  private completionOpening = false;
  private pendingCompletionClose?: CompletionClose;
  retryingCompletionClose = false;
  private nativeWiFiFailureReason?: WiFiProvWiFiFailureReason;
  private unknownHintsAbort?: AbortController;
  private unknownHintsAccount?: DeviceV2AccountContext;
  private checkpointSaving?: Promise<void>;
  private recoveryBusy = false;
  sealedRecoveries: readonly WiFiProvSealedInstallation[] = [];
  sealedRecoveryMessage = '';
  private sealedReadAbort?: AbortController;
  private sealedHintsAccount?: DeviceV2AccountContext;
  private sealedInstall?: { instance: Uint8Array; requestId: string };
  private sealedInstallingGeneration?: number;
  private recoveryBlocked = false;
  private manualPreparing = false;
  private restarting = false;
  private permissionRequest?: ReturnType<typeof WiFiProv.requestPermissions>;
  private cancelPermissionWait?: () => void;
  private manualPreparation?: object;
  private pluginRelease?: Promise<void>;
  // An idle page also has to drain native state on exit. Its close has no
  // discovery/SoftAP lease, yet it can still stop another page's discovery.
  private static idleClose?: symbol;
  private readonly pageOwner = Symbol('provision-page');
  private discoveryLease?: Promise<() => void>;
  private discoveryStarting?: Promise<void>;
  private discoveryScanId?: string;
  private scanRequestPending = false;
  private interruptedBleConnect = false;
  private discoveryStopping?: Promise<boolean>;
  private readonly rawProvisioningTransport = new CapacitorEsp32ProvisioningTransport();
  private readonly provisioningTransport: Esp32ProvisioningTransport = {
    request: (endpoint, payload) => {
      assertProvisioningWritable(this.readOnlySoftAp);
      const work = () => this.manualWritableSoftAp
        ? this.requireManualWritePort().request(endpoint, payload)
        : this.rawProvisioningTransport.request(endpoint, payload);
      return this.softApStages
        ? this.softApStages.request(endpoint, payload, work) : work();
    },
  };
  private readonly controllerCredentials: CapacitorBleControllerCredentialStore;
  private readonly allocationStore: CapacitorWiFiProvAllocationStore;

  constructor(
    private zone: NgZone,
    private cdr: ChangeDetectorRef,
    private toastController: ToastController,
    private deviceManagement: DeviceV2ManagementService,
    private userService: UserService,
    private dataService: DataService,
    private deviceUi: DeviceUiPort,
    private route: ActivatedRoute,
    private navController: NavController,
    private alertController: AlertController,
    private visibility: AppVisibilityService,
  ) {
    const mode = this.route.snapshot.queryParamMap.get('mode');
    this.originalAdmin = mode === 'original-admin';
    this.reconfigureTarget = this.originalAdmin || mode === 'reconfigure'
      ? this.route.snapshot.queryParamMap.get('logicalDeviceId') ?? '' : null;
    this.verifySwitch = !this.originalAdmin && !!this.reconfigureTarget && this.route.snapshot.queryParamMap.get('verifySwitch') === '1';
    this.controllerCredentials = new CapacitorBleControllerCredentialStore(
      () => captureDeviceV2AccountContext(this.dataService, API.BASE_URL),
    );
    this.allocationStore = new CapacitorWiFiProvAllocationStore(
      () => captureDeviceV2AccountContext(this.dataService, API.BASE_URL),
    );
  }

  get reconfiguring(): boolean {
    return this.reconfigureTarget !== null || !!this.reconfigureContext;
  }

  get isScanning(): boolean {
    return this.phase === 'scanning';
  }

  get isConnecting(): boolean {
    return (
      this.phase === 'selecting' ||
      this.phase === 'connecting' ||
      this.phase === 'permissions'
    );
  }

  get isProvisioning(): boolean {
    return this.phase === 'provisioning' || this.provisioningGeneration === this.generation;
  }

  get sessionReady(): boolean {
    return !!this.selectedDevice?.connected;
  }

  get nativeRestartRequired(): boolean {
    // Retrying worker close cannot supply a missing owner or clear an older
    // main-process network binding. A failed marker read alone remains retryable.
    return this.nativeSessionQuarantined || (this.closeFailed && !!this.softApCloudLease
      && (!this.softApIsolatedOwner || this.softApNetworkUnconfirmed));
  }

  get canOperate(): boolean {
    return !this.nativeRestartRequired && !this.completion && !this.unknownWiFi
      && this.current(this.generation) && !this.pluginRelease && !this.closeFailed
      && this.softApStages?.state !== 'failed' && this.softApStages?.state !== 'cancelled'
      && (!this.usesRekeyPilot || this.rekeyPilotReady)
      && (!this.originalAdmin || this.transport === 'ble' && canOfferOriginalAdmin(this.dataService, this.reconfigureTarget!))
      && (this.reconfigureTarget === null || this.reconfigureReady);
  }

  get operationBusy(): boolean {
    return !!this.switchChecking || this.unknownRecoveryLoading || this.recoveryBusy || this.manualPreparing || !!this.localAcquisition || !!this.discoveryStopping
      || this.phase === 'context' || this.isConnecting || this.isProvisioning || this.scanningNetworks
      || this.completionChecking || this.completionOpening || this.nearbySoftApScanning || this.openingNearbySettings;
  }

  get offersNearbySoftAp(): boolean {
    return this.nativeSupported && !this.nativeSessionQuarantined && supportsNearbySoftAp(this.capabilities);
  }

  get automaticSoftApUnavailable(): boolean {
    return (Capacitor.getPlatform() === 'android' && this.capabilityRead !== undefined)
      || (this.capabilities?.platform === 'android' && this.capabilities.softApProvisioning === false);
  }

  get offersManualSoftAp(): boolean {
    return this.canUseSystemConnectedReadOnly || this.canUseFirstInstall || this.canUseWifiReconfigure;
  }

  // A missing or late capability reply must keep the recovery path available.
  // Discovery alone can list SSIDs but cannot use a password or a PoP.
  get noHotspotConnection(): boolean {
    return this.transport === 'softap' && this.nativeSupported && this.capabilityRead === undefined
      && this.capabilities?.platform === 'android' && this.capabilities.softApProvisioning === false
      && !this.offersManualSoftAp;
  }

  get automaticSoftApNotice(): string {
    if (this.capabilityRead === 'pending') return '正在检查热点连接能力，请稍候。';
    if (this.capabilityRead === 'failed') return '无法确认热点连接能力，请重新开始或改用蓝牙配网。';
    return '当前手机不支持自动连接热点，请改用蓝牙配网或支持此功能的手机。';
  }

  get canDiscoverNearbySoftAp(): boolean {
    return this.offersNearbySoftAp && this.transport === 'softap' && this.phase === 'idle'
      && this.canOperate && !this.operationBusy && !this.sessionReady && !this.isScanning;
  }

  get canContinueAcquisition(): boolean {
    return this.current(this.generation) && this.acquisitionWaiting && !this.pluginRelease && !this.closeFailed;
  }

  get canProvision(): boolean {
    return !this.verifySwitch && !this.unknownWiFi && !this.readOnlySoftAp && this.canOperate && this.sessionReady
      && !this.operationBusy && !this.isScanning
      && !!this.ssid && !this.targetSsidError && !this.targetPasswordError && !this.targetChoiceNotice
      && (!this.usesRekeyPilot || (this.rekeyPilotReady && this.selectedDevice?.transport === 'ble'))
      && !!this.blinkerDeviceName.trim();
  }

  get usesRekeyPilot(): boolean {
    return !this.originalAdmin && this.reconfigureTarget !== null && environment.wifiProvRekeyPilotOperation !== undefined;
  }

  get rekeyPilotReady(): boolean {
    return this.usesRekeyPilot && Capacitor.getPlatform() === 'android' && getServiceRegion() === 'Development';
  }

  get sealedFirstInstallReady(): boolean {
    return environment.wifiProvSealedFirstInstall && this.reconfigureTarget === null
      && Capacitor.getPlatform() === 'android' && getServiceRegion() === 'Development';
  }

  get requiresBlePoP(): boolean { return this.originalAdmin || this.usesRekeyPilot || (this.sealedFirstInstallReady && this.transport === 'ble'); }

  get firstInstallSoftAp(): boolean { return this.selectedSoftApMode === 'system-connected' && this.firstInstallRequested; }
  get wifiReconfigureSoftAp(): boolean { return this.selectedSoftApMode === 'system-connected' && this.wifiReconfigureRequested; }
  get manualWritableSoftAp(): boolean { return this.firstInstallSoftAp || this.wifiReconfigureSoftAp; }
  get wifiReceiptUnknown(): boolean { return !!this.unknownWiFi; }
  get completionChecking(): boolean { return this.completion?.cloud === 'checking'; }
  get canCheckCompletion(): boolean {
    if (!this.completion || this.completionChecking || this.completion.officialReceipt === 'rejected'
      || this.completion.cloud === 'blocked' || this.completion.outcome === 'ready' || !this.current(this.generation)
      || this.isProvisioning || this.closeFailed || this.recoveryBlocked || wiFiProvCloudBoundary.blocked
      || this.completionOpening || !!this.checkpointSaving) return false;
    if (!this.completionAccountCurrent()) return false;
    return this.unknownWiFi ? this.canCheckWiFiCloud : !!this.completionAttempt;
  }
  get canOpenCompletion(): boolean {
    if (this.completion?.outcome !== 'ready' || !this.current(this.generation) || this.completionChecking
      || this.isProvisioning || this.closeFailed || this.recoveryBlocked || wiFiProvCloudBoundary.blocked
      || this.completionOpening || !!this.checkpointSaving) return false;
    if (!this.completionAccountCurrent()) return false;
    return this.completion.officialReceipt === 'unknown'
      ? this.wifiCloudState === 'online' && this.canCheckWiFiCloud : !!this.completionAttempt;
  }
  get canReturnToDeviceList(): boolean {
    // A ready result can outlive the checkpoint or a failed device route.
    // Leaving it only navigates home and shares the entry action's busy guard.
    return !!this.completion && this.current(this.generation)
      && !this.completionChecking && !this.isProvisioning && !this.completionOpening && !this.checkpointSaving
      && !this.retryingCompletionClose;
  }
  get completionFailureMessage(): string {
    return this.nativeWiFiFailureReason === 'AUTH_FAILED' ? 'Wi-Fi 密码或认证失败，请核对路由器设置。'
      : this.nativeWiFiFailureReason === 'NETWORK_NOT_FOUND' ? '未找到目标 Wi-Fi，请检查名称、频段及信号。'
      : '设备明确报告未能连接目标 Wi-Fi。';
  }
  private completionAccountCurrent(): boolean {
    const attempt = this.unknownWiFi ?? this.completionAttempt;
    if (!attempt?.account || attempt.account.authority !== API.BASE_URL) return false;
    if (this.completionAttempt?.rekey && !this.rekeyPilotReady) return false;
    try { assertDeviceV2AccountContext(this.dataService, attempt.account); return true; }
    catch { return false; }
  }
  get activeUnknownRecovery(): WiFiProvUnknownRecovery | undefined {
    const entry = this.unknownWiFi?.recovery;
    return entry && this.unknownRecoveries.includes(entry) ? entry : undefined;
  }
  get canCheckWiFiCloud(): boolean {
    return !!this.unknownWiFi && this.current(this.generation) && !this.isProvisioning
      && this.wifiCloudState !== 'checking' && !this.closeFailed && !this.checkpointSaving && !this.recoveryBlocked
      && !this.recoveryBusy && !this.unknownRecoveryLoading
      && this.unknownAvailability(this.unknownWiFi) === 'available';
  }
  get readOnlySoftAp(): boolean { return this.selectedSoftApMode === 'system-connected' && !this.manualWritableSoftAp; }
  get canUseFirstInstall(): boolean { return !this.reconfiguring && supportsFirstInstall(this.capabilities); }
  get canUseWifiReconfigure(): boolean {
    return !this.originalAdmin && !this.verifySwitch && !this.usesRekeyPilot && this.reconfigureContextCurrent() && supportsWifiReconfigure(this.capabilities);
  }
  get canBeginWifiReconfigure(): boolean {
    return !this.nativeRestartRequired && this.canUseWifiReconfigure && this.current(this.generation) && !this.completion && !this.unknownWiFi
      && !this.restarting && !this.operationBusy && !this.isScanning && !this.sessionReady && !this.closeFailed
      && (this.phase === 'idle' || this.phase === 'error');
  }

  private reconfigureContextCurrent(): boolean {
    if (this.reconfigureContextRejected || !this.reconfigureContext || !this.accountContext || this.reconfigureTarget !== this.reconfigureContext.logicalDeviceId
      || this.accountContext.authority !== API.BASE_URL) return false;
    try { assertDeviceV2AccountContext(this.dataService, this.accountContext); return true; }
    catch { return false; }
  }

  get canUseSystemConnectedReadOnly(): boolean {
    return !this.reconfiguring && supportsSystemConnectedReadOnly(this.capabilities);
  }

  async ngOnInit(): Promise<void> {
    this.restoreNetwork();
    if (this.visibility.transitions) this.subscriptions.add(this.visibility.transitions.subscribe(event => {
      this.visibilityReason = event.reason;
      this.pauseRetained = event.reason === 'pause' && this.localAcquisition?.pause() === true;
      // A stop must be observed even after pause already set active=false.
      if (this.localAcquisition && !this.cloudNetworkAbort.signal.aborted
        && (event.reason === 'stop' || (event.reason === 'pause' && !this.pauseRetained))) {
        this.suspendPage('配网已进入后台，请返回后手动重新开始。');
      }
    }));
    let idleDraft: ProvisionAccountContext | undefined;
    this.subscriptions.add(this.visibility.active.subscribe(active => {
      if (!active && !(this.visibilityReason === 'pause' && this.pauseRetained)) {
        const account = this.idleFirstInstallAccount();
        this.suspendPage('配网已暂停，请返回后手动重新开始。', true);
        idleDraft = account && { ...account, generation: this.generation };
      } else if (active) {
        // App resume can keep the same Ionic view. Restore only the countdown
        // stopped by suspendPage, using the shared scanner's original deadline.
        if (this.viewActive) this.refreshScanRetry();
        if (this.acquisitionWaiting || this.phase === 'error') this.cdr.detectChanges();
        if (idleDraft && this.current(idleDraft.generation)) void this.restoreFirstInstallForm(idleDraft);
        idleDraft = undefined;
      }
    }));
    this.subscriptions.add(this.dataService.authDataChanged.subscribe(() => {
      this.oppoBle?.clear();
      const expected = this.accountContext ?? this.unknownHintsAccount ?? this.sealedHintsAccount;
      if (!expected) return;
      try { assertDeviceV2AccountContext(this.dataService, expected); }
      catch {
        this.unknownRecoveries = []; this.unknownHintsAccount = undefined;
        this.sealedRecoveries = []; this.sealedHintsAccount = undefined; this.sealedRecoveryMessage = '';
        this.unknownRecoveryError = '登录账号已变化，请重新进入页面。';
        this.suspendPage('登录账号已变化，请重新进入配网页面。');
      }
    }));
    this.initializing = this.preparePage();
    await this.initializing;
  }

  private async preparePage(): Promise<void> {
    const generation = this.generation;
    if (this.nativeSupported && this.reconfigureTarget === null) this.capabilityRead = 'pending';
    if (this.reconfigureTarget === null) {
      await this.loadUnknownRecoveries();
      if (this.current(generation)) await this.loadSealedRecoveries();
    }
    if (!this.current(generation)) return;
    if (await this.loadReconfigureContext() && this.current(generation)) await this.initializePlugin();
  }

  private async initializePlugin(): Promise<void> {
    const generation = this.generation;
    if (!this.current(generation)) return;
    if (!this.nativeSupported) return;

    this.capabilities = undefined;
    this.capabilityRead = 'pending';
    await this.bindPluginEvents();
    if (!this.current(generation)) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      // Teardown waits for initialization. Bound only this read-only query,
      // never the native session close or a provisioning operation.
      const capabilities = await Promise.race([
        WiFiProv.getCapabilities(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new ProvisioningNotice('检查热点连接能力超时，请重新开始。')), 15_000);
        }),
      ]);
      if (!this.current(generation)) return;
      if (Capacitor.getPlatform() === 'android'
        && (capabilities?.platform !== 'android' || typeof capabilities.softApProvisioning !== 'boolean')) {
        throw new ProvisioningNotice('手机返回的配网信息不完整，请重新开始。');
      }
      this.capabilities = capabilities;
      this.capabilityRead = undefined;
      this.cdr.detectChanges();
    } catch (error) {
      if (this.current(generation)) {
        this.capabilityRead = 'failed';
        // A late capability result must not unlock transport switching or
        // replace the state of a permission prompt, scan or active session.
        if (this.phase === 'idle' && !this.operationBusy && !this.sessionReady) {
          this.setError(this.errorMessage(error, '无法读取配网插件能力'));
        } else this.cdr.detectChanges();
      }
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  async ionViewWillEnter(): Promise<void> {
    const returning = !this.viewActive;
    this.viewActive = true;
    this.refreshScanRetry();
    if (returning && !this.destroyed) {
      if (this.completion || this.unknownWiFi || this.unknownRecoveries.length || this.unknownRecoveryError || this.sealedRecoveries.length) this.cdr.detectChanges(); // No resume or automatic read.
      else if (this.reconfigureTarget !== null) this.setError('配网已暂停，请手动重新开始以核对原设备；不会自动重试');
      else await this.restartPage(undefined, 'reentry');
    }
  }

  ionViewWillLeave(): void {
    this.viewActive = false;
    this.suspendPage('配网已离开，请重新进入后继续。');
  }

  ngOnDestroy(): void {
    this.destroyed = true;
    this.viewActive = false;
    this.subscriptions.unsubscribe();
    this.suspendPage('配网页面已关闭');
    this.clearAllocation();
  }

  private current(generation: number): boolean {
    return !this.destroyed && this.viewActive && this.visibility.active.value && generation === this.generation;
  }

  // At pause active.value is already false. Only a pristine form can return
  // from system WLAN settings without the explicit restart used by a session.
  private idleFirstInstallAccount(): DeviceV2AccountContext | undefined {
    const account = this.unknownHintsAccount, previous = this.accountContext;
    if (!account || this.destroyed || !this.viewActive || !this.nativeSupported || this.transport !== 'softap'
      || !this.canUseFirstInstall || this.phase !== 'idle' || this.operationBusy || this.pluginRelease
      || this.closeFailed || this.nativeRestartRequired || this.provisioningOwnedElsewhere
      || this.discoveryLease || this.scanRequestPending || this.permissionRequest || this.selectionStarting
      || this.selectedDevice || this.provisionTransport || this.softApCloudLease || this.softApStages || this.suspendedHandoff
      || this.pendingWiFi || this.unknownWiFi || this.completion || this.unknownRecoveries.length
      || this.unknownRecoveryError || this.sealedRecoveries.length || this.sealedReadAbort) return;
    // Before submission, changing devices can leave a retired account snapshot.
    // Keep it as a fence, but don't mistake it for a live selection on return.
    if (previous && (previous.generation === this.generation || previous.authority !== account.authority
      || previous.accountId !== account.accountId || previous.sessionEpoch !== account.sessionEpoch)) return;
    return account;
  }

  private async restoreFirstInstallForm(draft: ProvisionAccountContext): Promise<void> {
    const closing = this.pluginRelease;
    if (!closing) return;
    try { await closing; }
    catch { return; } // suspendPage preserves the failed close and its recovery message.
    if (!this.current(draft.generation) || this.pluginRelease !== closing) return;
    if (this.closeFailed || this.provisioningOwnedElsewhere || this.operationBusy || this.phase !== 'error') {
      this.cdr.detectChanges();
      return;
    }
    try {
      assertDeviceV2AccountContext(this.dataService, draft);
      if (draft.authority !== API.BASE_URL) throw Error('WIFIPROV_KEY_CONTEXT_CHANGED');
    } catch {
      this.setError('登录账号或配网服务已变化，请重新进入页面。');
      return;
    }
    // Re-read local records and plugin capabilities only. A fresh PoP and
    // explicit click are still required to create the first-install owner.
    await this.restartPage(undefined, 'reentry');
  }

  private suspendPage(message: string, preserveHandoff = false): void {
    this.oppoBle?.close();
    this.emptyScanMessage = '';
    this.scanFeedback.end('cancelled');
    if (this.scanRetryTimer) clearTimeout(this.scanRetryTimer);
    this.scanRetryTimer = undefined;
    this.cancelCompletion();
    this.completionNavigationAbort?.abort(); this.completionNavigationAbort = undefined;
    this.cancelWiFiCloudRead();
    this.unknownHintsAbort?.abort();
    this.sealedReadAbort?.abort();
    this.retainUnknownWiFi();
    if (this.unknownWiFi) {
      try { assertDeviceV2AccountContext(this.dataService, this.unknownWiFi.account); }
      catch { this.unknownWiFi = undefined; } // Durable credentials/intents remain untouched.
    }
    if (this.completionAttempt) {
      try { assertDeviceV2AccountContext(this.dataService, this.completionAttempt.account); }
      catch { this.completionAttempt = undefined; this.completion = undefined; }
    }
    // Preserve public intent only at a proven, idle handoff. Every old await
    // and owner still retires; returning cannot resume its continuation.
    // A second trip to Settings cannot recapture the already cancelled stage.
    // Keep its unconsumed device check until fresh GetInfo or an explicit reset.
    this.suspendedHandoff = preserveHandoff ? (this.captureHandoff() ?? this.suspendedHandoff) : undefined;
    this.firstInstallPort?.retire();
    this.wifiReconfigurePort?.retire();
    this.retireSoftApDraft(preserveHandoff);
    this.clearProvisioningPoP();
    const uncertain = this.isProvisioning;
    this.retiredLocalRun = this.localDiagnosticRun;
    ++this.generation;
    this.cancelPermissionWait?.();
    this.localAcquisition?.cancel();
    this.acquisitionWaiting = false;
    this.pauseRetained = false;
    this.softApStages?.cancel();
    this.handoffWaiting = undefined;
    this.cloudNetworkAbort.abort();
    this.reconfigureAbort?.abort();
    this.reconfigureReady = false;
    this.verifiedSwitchSession = undefined;
    this.clearScanTimer();
    this.clearNearbySoftAp();
    this.retireTargetSession();
    this.devices = []; this.scanningNetworks = false; this.result = undefined;
    this.networkScanMessage = '';
    if (this.suspendedHandoff) {
      if (this.allocation) this.allocation.deviceKey = '';
      this.allocation = undefined; // Durable intent/CAS and UNKNOWN are not cleared.
    }
    this.setError(this.suspendedHandoff ? '配网阶段已暂停，请手动重新开始并重新核对原设备；不会自动恢复或重发。'
      : uncertain ? '配置结果尚未确认，请恢复后核对原设备；不会自动重发。' : message);
    void this.releasePlugin().catch(() => {
      this.closeFailed = true;
      this.setError('配网连接关闭尚未确认，请手动重新开始；不会启动其他扫描。');
    });
  }

  setTransport(transport: WiFiProvTransport): void {
    if (transport === this.transport) return;
    if ((this.originalAdmin || this.usesRekeyPilot) && transport !== 'ble') return;
    const localOnly = !this.canOperate;
    if ((localOnly && !(transport === 'softap' && this.canBeginWifiReconfigure))
      || this.isScanning || this.operationBusy || this.sessionReady) return;
    this.retireSoftApDraft(false);
    this.transport = transport;
    this.emptyScanMessage = '';
    this.clearNearbySoftAp();
    this.clearProvisioningPoP();
    this.devices = [];
    // After returning from system WLAN settings the prior context permits
    // local reads only. Keep the paused/error card and its explicit restart
    // until a fresh owner read can re-enable BLE and managed SoftAP.
    if (localOnly) return;
    if (transport === 'softap' && this.capabilityRead === 'failed' && this.automaticSoftApUnavailable) {
      this.setError(this.automaticSoftApNotice);
      return;
    }
    this.phase = 'idle';
    this.statusMessage =
      transport === 'ble'
        ? '扫描并选择附近处于配网模式的 ESP32'
        : '输入 ESP32 临时热点信息后建立连接';
  }

  changeDevicePrefix(value: string): void {
    if (!this.canOperate || this.operationBusy || this.isScanning || this.transport !== 'ble') return;
    const changed = this.devicePrefix.trim() !== value.trim();
    this.devicePrefix = value;
    if (!changed) return;
    this.devices = [];
    this.emptyScanMessage = '';
    if (this.phase === 'idle') this.statusMessage = '扫描并选择附近处于配网模式的 ESP32';
  }

  async toggleBleScan(): Promise<void> {
    if (this.isScanning) {
      await this.stopBleScan();
    } else {
      await this.startBleScan();
    }
  }

  async discoverNearbySoftAp(): Promise<void> {
    if (!this.canDiscoverNearbySoftAp) return;
    const generation = this.generation;
    this.nearbySoftAp = [];
    this.nearbySettings = undefined;
    this.nearbySoftApMessage = '正在扫描附近的 ESP32 热点…';
    this.nearbySoftApScanning = true;
    try {
      const hotspots = await this.localDiagnosticStep('softap-discovery', () => readNearbySoftAp(WiFiProv));
      if (!this.current(generation)) return;
      this.nearbySoftAp = hotspots;
      if (this.noHotspotConnection) {
        this.nearbySoftApMessage = hotspots.length ? '此手机只能查看附近热点，无法通过热点配网。'
          : '未发现支持的 ESP32 热点。请确认设备已开启配网热点。';
      } else {
        this.nearbySoftApMessage = hotspots.length ? '选择仅填写热点名，不会自动连接。'
          : '未发现支持的 ESP32 热点。请确认设备已开启配网热点，或手动填写热点名。';
      }
    } catch (error) {
      if (this.current(generation)) {
        if (this.androidSessionRetired(error)) {
          this.clearNearbySoftAp();
          this.quarantineBleSession();
          this.setError('当前配网会话已结束。');
          return;
        }
        this.nearbySoftApMessage = nearbySoftApFailureText(error, !this.noHotspotConnection);
        this.nearbySettings = nearbySoftApSettingsTarget(error);
      }
    } finally {
      if (this.current(generation)) {
        this.nearbySoftApScanning = false;
        this.cdr.detectChanges();
      }
    }
  }

  async openNearbySettings(): Promise<void> {
    if (!this.canDiscoverNearbySoftAp || !this.nearbySettings) return;
    const generation = this.generation;
    const permission = this.nearbySettings === 'permission';
    this.openingNearbySettings = true;
    let timer: number | undefined;
    try {
      // Opening Settings is not a permission grant. Never scan or connect on resume.
      const result = await Promise.race([
        NativeSettings.openAndroid({ option: permission ? AndroidSettings.ApplicationDetails : AndroidSettings.Location }),
        new Promise<undefined>(resolve => { timer = window.setTimeout(() => resolve(undefined), 5000); }),
      ]);
      if (!this.current(generation)) return;
      if (!result?.status) throw Error('Settings unavailable');
      this.nearbySoftApMessage = this.noHotspotConnection
        ? '返回后请手动重新扫描。' : '返回后请手动重新扫描，或直接填写热点名。';
    } catch {
      if (this.current(generation)) {
        const next = this.noHotspotConnection ? '后重新扫描。' : '，或直接填写热点名。';
        this.nearbySoftApMessage = (permission
          ? '请从手机设置打开点灯的应用权限，允许精确位置'
          : '请从手机设置打开系统定位') + next;
      }
    } finally {
      window.clearTimeout(timer);
      if (this.current(generation)) {
        this.openingNearbySettings = false;
        this.cdr.detectChanges();
      }
    }
  }

  chooseNearbySoftAp(ssid: string): void {
    if (!this.canDiscoverNearbySoftAp || this.noHotspotConnection
        || !this.nearbySoftAp.some(hotspot => hotspot.ssid === ssid)) return;
    this.softApNameAtFocus = undefined;
    this.nearbySoftApMessage = '已填写热点名。核对后，可手动连接。';
    this.replaceSoftApName(ssid, this.deviceName);
  }

  beginSoftApNameEdit(): void {
    // A code may be entered above the SSID field before the first name is typed.
    this.softApNameAtFocus = this.deviceName;
  }

  editSoftApName(name: string): void {
    this.replaceSoftApName(name, this.softApNameAtFocus ?? this.deviceName);
  }

  private hasSoftApName(name: string): boolean {
    return !!name.trim();
  }

  private retireSoftApDraft(keepNamedPassword: boolean): void {
    this.softApNameAtFocus = undefined;
    this.softApNameError = this.softApPasswordError = '';
    // Returning from Android settings can continue a named draft. An unbound
    // password must never follow the next device across editing sessions.
    if (!keepNamedPassword || !this.hasSoftApName(this.deviceName)) this.softApPassword = '';
  }

  private replaceSoftApName(ssid: string, previousName: string): void {
    this.deviceName = ssid;
    this.softApNameError = '';
    // Manual connections send the SSID verbatim. Edge spaces can select a different hotspot.
    if (!this.hasSoftApName(previousName) || previousName === ssid) return;
    if (this.softApPassword || this.provisioningPoP) {
      this.nearbySoftApMessage = '已更换热点名，已清除上一台设备的热点密码和配网码。请核对后再连接。';
    }
    this.softApPassword = '';
    this.softApPasswordError = '';
    this.clearProvisioningPoP();
  }

  private clearNearbySoftAp(): void {
    this.nearbySettings = undefined;
    this.openingNearbySettings = false;
    this.nearbySoftAp = [];
    this.nearbySoftApMessage = '';
    this.nearbySoftApScanning = false;
  }

  async startBleScan(): Promise<void> {
    if (!this.canOperate || this.isScanning || this.operationBusy || this.sessionReady || this.scanRequestPending) return;
    this.emptyScanMessage = '';
    this.refreshScanRetry();
    if (this.scanRetrySeconds) return;
    if (!this.nativeSupported) {
      await this.showToast('ESP32 配网需要在 Android 或 iOS App 中使用');
      return;
    }

    const generation = this.generation;
    // The native scanner keeps its old candidates until it starts again.
    // A denied permission or a busy scanner must not reopen that list.
    this.devices = [];
    this.scanRequestPending = true;
    this.scanFeedback.begin();
    let nativeStart = false;
    try {
      await this.ensurePermissions('ble');
      if (!this.current(generation)) return;
      this.scanFeedback.advance('ownership');
      await this.acquireDiscovery();
      if (!this.current(generation)) return;
      this.scanFeedback.advance('native-start');
      this.phase = 'scanning';
      this.statusMessage = '正在扫描附近的 ESP32 配网设备…';
      // Freeze the event contract before native start, including callbacks that
      // arrive before its promise. Older APKs do not echo a scan identifier.
      const tagged = (this.capabilities as (PlatformCapabilities & { bleScanId?: boolean }) | undefined)?.bleScanId === true;
      this.discoveryScanId = tagged ? crypto.randomUUID() : undefined;
      nativeStart = true;
      const starting = this.discoveryStarting = WiFiProv.startBleScan({
        prefix: this.devicePrefix.trim() || undefined,
        security: this.security,
        ...(this.discoveryScanId ? { scanId: this.discoveryScanId } : {}),
      }).then(() => undefined);
      await starting;
      if (!this.current(generation) || this.discoveryStarting !== starting
        || this.discoveryStopping || this.phase !== 'scanning') return;
      this.scanFeedback.advance('discovery');
      this.clearScanTimer();
      this.scanTimer = setTimeout(() => void this.stopBleScan('未发现设备，请确认 ESP32 已进入配网模式', 'deadline'), 12000);
    } catch (error) {
      if (!this.current(generation)) return;
      // The bridge may report one cancellation through both its event and
      // rejected start. Selection still owns the separate stop confirmation.
      if (nativeStart && bleScanFailureCode(error) === 'BLE_SCAN_CANCELLED') {
        if (!this.discoveryStopping) this.finishDiscovery('cancelled', '扫描已停止');
      } else this.scanFailed(error, 'BLE 扫描启动失败');
    } finally {
      this.scanRequestPending = false;
    }
  }

  stopBleScan(emptyMessage = '扫描已停止', reason: 'manual' | 'deadline' = 'manual'): Promise<boolean> {
    this.clearScanTimer();
    if (!this.nativeSupported) return Promise.resolve(true);
    if (this.discoveryStopping) return this.discoveryStopping;
    const generation = this.generation;
    const stopping = this.stopDiscovery(this.discoveryStarting, generation, emptyMessage, reason).finally(() => {
      if (this.discoveryStopping === stopping) this.discoveryStopping = undefined;
    });
    this.discoveryStopping = stopping;
    return stopping;
  }

  private async stopDiscovery(starting: Promise<void> | undefined, generation: number, emptyMessage: string,
    reason: 'manual' | 'deadline'): Promise<boolean> {
    try {
      // An observed device can arrive before the start bridge promise. Drain
      // that exact acquisition before stopping it or admitting selection.
      const cancelled = await starting?.catch(error => bleScanFailureCode(error) === 'BLE_SCAN_CANCELLED');
      if (!this.current(generation)) return false; // Page cleanup owns the close.
      if (this.provisioningOwnedElsewhere) {
        this.scanFailed(Error('BLE_SCAN_BUSY'), '扫描器被占用，请稍后重试。');
        return false;
      }
      this.clearScanTimer();
      // Time the stop call itself. A pending start owns its entire wait and
      // any failure, even if the user already tapped Stop or chose a device.
      this.scanFeedback.advance('native-stop', cancelled ? 'cancelled' : reason === 'deadline' ? 'deadline' : 'ok');
      await WiFiProv.stopBleScan();
    } catch {
      if (this.current(generation)) {
        this.scanFeedback.fail(Error('BLE_SCAN_CLOSE_FAILED'));
        this.closeFailed = true;
        this.setError('扫描停止尚未确认，请手动重新开始；不会继续连接设备。');
      }
      return false;
    }
    if (!this.current(generation)) return false;
    if (this.isScanning) this.finishDiscovery('stopped', emptyMessage);
    else this.scanFeedback.end('stopped'); // Selection keeps its own phase and message.
    return true;
  }

  private finishDiscovery(outcome: 'stopped' | 'completed' | 'cancelled', emptyMessage: string): void {
    if (!this.isScanning) return;
    this.clearScanTimer();
    this.scanFeedback.end(outcome);
    this.phase = 'idle';
    // The progress card disappears in idle. Only a settled discovery owns this
    // result, not an empty initial list or a stop pending native confirmation.
    this.emptyScanMessage = this.devices.length ? '' : emptyMessage;
    this.statusMessage = this.devices.length
      ? `已发现 ${this.devices.length} 台设备，请选择一台连接`
      : emptyMessage;
  }

  async selectBleDevice(device: BleDevice): Promise<void> {
    if (!this.canOperate || this.operationBusy || this.sessionReady || !this.ownsScanEvent(device)) return;
    if (this.usesRekeyPilot && !this.rekeyPilotReady) return;
    this.validateProvisioningPoP(this.requiresBlePoP);
    if (this.provisioningPoPError) { document.getElementById('provisioning-pop')?.focus(); return; }
    const pop = readWiFiProvPoP(this.provisioningPoP, this.requiresBlePoP);
    this.provisioningPoPVisible = false;
    this.selectedSoftApMode = 'sdk-managed';
    const generation = this.generation;
    this.phase = 'selecting';
    this.statusMessage = `正在选择 ${device.name}…`;
    try {
      if (!await this.stopBleScan() || !this.current(generation) || this.phase !== 'selecting') return;
      this.selectionStarting = this.localDiagnosticStep('select', () => WiFiProv.selectDevice({
        id: device.id,
        ...(this.discoveryScanId ? { expectedName: device.name } : {}),
        security: this.originalAdmin || this.usesRekeyPilot ? 1 : this.security,
        ...(pop === undefined ? {} : { pop }),
      }));
      const selected = await this.selectionStarting;
      if (!this.current(generation)) return;
      this.selectedDevice = selected;
      await this.connectSession(undefined, pop);
    } catch (error) {
      if (this.current(generation)) {
        const code = (error as { code?: unknown } | null)?.code;
        // Android's BLE connection deadline always calls failConnect(..., true).
        // Permission and service failures before SDK dispatch can be retried.
        if (this.androidSessionRetired(error) || code === 'WIFIPROV_SCOPE_QUARANTINED' || (code === 'WIFIPROV_CONNECT_TIMEOUT'
          && this.selectedDevice?.transport === 'ble' && Capacitor.getPlatform() === 'android')) {
          this.quarantineBleSession();
        }
        this.setError(this.errorMessage(error, '选择配网设备失败'));
      }
    }
  }

  async connectFirstInstallSoftAp(): Promise<void> {
    await this.connectSoftAp('system-connected', 'blinker-first-install');
  }

  async connectWifiReconfigureSoftAp(): Promise<void> {
    await this.connectSoftAp('system-connected', 'blinker-wifi-reconfigure');
  }

  validateProvisioningPoP(required = false): void {
    try { readWiFiProvPoP(this.provisioningPoP, required); this.provisioningPoPError = ''; }
    catch { this.provisioningPoPError = required ? '请输入固件提供的配网码（1～64 字节），不是热点密码。'
      : '配网码须为 1～64 字节且不含空字符；未配置的设备可留空。'; }
  }

  // Check the exact target pair before allocation or bootstrap. The native
  // request is bounded in UTF-8 bytes and accepts significant edge spaces.
  get targetSsidError(): string {
    if (!this.ssid) return this.pickedNetwork?.ssid === '' ? '隐藏网络需手动输入完整的 Wi-Fi 名称。' : '';
    if (this.spaceOnlyTarget(this.ssid)) {
      if (!this.manualWritableSoftAp || !supportsSpaceOnlyTarget(this.capabilities)) {
        return '当前配网方式不支持仅含空格的 Wi-Fi 名称。';
      }
      return this.ssid.length > 32 ? 'Wi-Fi 名称最多 32 字节。' : '';
    }
    return this.wifiNameError(this.ssid, 'Wi-Fi 名称');
  }

  spaceOnlyTarget(ssid: string): boolean { return /^ +$/.test(ssid); }

  // Count ASCII spaces for display only. The actual SSID remains untouched.
  targetSpaceHint(ssid: string): string {
    if (!ssid || ssid.length > 32) return '';
    const leading = ssid.match(/^ +/)?.[0].length ?? 0;
    if (leading === ssid.length) return `仅含 ${leading} 个空格`;
    const trailing = ssid.match(/ +$/)?.[0].length ?? 0;
    return [leading && `开头 ${leading} 个空格`, trailing && `末尾 ${trailing} 个空格`].filter(Boolean).join('，');
  }

  get targetPasswordError(): string {
    const error = this.wifiPasswordError(this.password, 'Wi-Fi 密码');
    if (error || this.readOnlySoftAp) return error;
    // The standard ESP SDK does not identify the firmware by its SSID.
    // Dedicated Blinker flows know it up front, others require GetInfo.
    return this.manualWritableSoftAp || this.originalAdmin || this.usesRekeyPilot
      || (this.sealedFirstInstallReady && this.transport === 'ble')
      || (!!this.selectedDevice && this.blinkerSessions.has(this.selectedDevice))
      ? this.blinkerTargetPasswordError() : '';
  }

  // Mirrors BlinkerV2/provisioning/WifiCredential.inc. Apply mode-specific
  // bounds only to an explicit, still-current personal network selection.
  private blinkerTargetPasswordError(): string {
    const value = this.password || '';
    if (/[^\x20-\x7e]/.test(value)) return '点灯固件的 Wi-Fi 密码仅支持半角英文、数字、符号和空格。';
    const selected = this.pickedNetwork && this.pickedNetwork === this.selectedTargetNetwork
      ? String(this.pickedNetwork.security).toLowerCase().replace(/[_-]/g, '').replace(/^wifiauth/, '') : '';
    const wpa2 = selected === 'wpa2psk' || selected === 'wpawpa2psk';
    const wpa3 = selected === 'wpa3psk' || selected === 'wpa3sae';
    const mixed = selected === 'wpa2wpa3psk';
    if (!value && (wpa2 || wpa3 || mixed)) return '所选 Wi-Fi 需要密码，请填写后继续。';
    if ((wpa2 || mixed) && value.length < 8) return '所选 Wi-Fi 的密码至少需要 8 个字符。';
    if (value.length === 64) {
      if (wpa3 || mixed) return '所选 Wi-Fi 的密码最多 63 个字符。';
      if (/[^a-fA-F0-9]/.test(value)) return '64 位 Wi-Fi 密码只能使用十六进制字符（0–9、A–F）。';
    }
    return '';
  }

  private wifiNameError(name: string, label: string): string {
    if (!name.trim() || !Array.from(name).some(c => c.charCodeAt(0) > 0x20)) return `请输入${label}。`;
    if (name.includes('\0')) return `${label}含有无效字符，请重新输入。`;
    return name.length > 32 || new TextEncoder().encode(name).length > 32
      ? `${label}最多 32 字节，一个汉字通常占 3 字节。` : '';
  }

  private wifiPasswordError(password: string | undefined, label: string): string {
    if (!password) return '';
    if (password.includes('\0')) return `${label}含有无效字符，请重新输入。`;
    return password.length > 64 || new TextEncoder().encode(password).length > 64
      ? `${label}最多 64 字节，请核对密码。` : '';
  }

  // Match the Android worker's createDevice arguments before asking for
  // permissions or suspending Cloud. A rejected create has no owner to retire.
  private validHotspotInputs(name: string, password?: string): boolean {
    this.softApNameError = this.wifiNameError(name, 'ESP32 临时热点名称');
    this.softApPasswordError = this.wifiPasswordError(password, '热点密码');
    if (!this.softApNameError && !this.softApPasswordError) return true;
    document.getElementById(this.softApNameError ? 'device-name' : 'softap-password')?.focus();
    return false;
  }

  async connectSoftAp(mode: SoftApConnectionMode = 'sdk-managed', purpose?: SoftApPurpose): Promise<void> {
    if (this.verifySwitch && (mode !== 'sdk-managed' || purpose)) return;
    if (this.originalAdmin || this.usesRekeyPilot) return;
    const wifiReconfigure = purpose === 'blinker-wifi-reconfigure';
    if ((!this.canOperate && !(wifiReconfigure && this.canBeginWifiReconfigure))
      || this.operationBusy || this.isScanning || this.sessionReady) return;
    if (mode !== 'sdk-managed' && mode !== 'system-connected') return;
    if (purpose !== undefined && (mode !== 'system-connected'
      || (purpose !== 'blinker-first-install' && purpose !== 'blinker-wifi-reconfigure'))) return;
    const manual = mode === 'system-connected';
    if (!manual && this.automaticSoftApUnavailable) return;
    const name = manual ? this.deviceName : this.deviceName.trim();
    const softApPassword = manual ? undefined : this.softApPassword || undefined;
    if (!this.validHotspotInputs(name, softApPassword)) return;
    const firstInstall = purpose === 'blinker-first-install';
    const manualWrite = firstInstall || wifiReconfigure;
    let pop: string | undefined;
    if (manualWrite) {
      if (firstInstall ? !this.canUseFirstInstall || this.phase !== 'idle' : !this.canBeginWifiReconfigure) return;
      this.validateProvisioningPoP(true);
      if (this.provisioningPoPError) { document.getElementById('provisioning-pop')?.focus(); return; }
      pop = readWiFiProvPoP(this.provisioningPoP, true);
      if (typeof WiFiProv.readBlinkerConfigInfo !== 'function'
        || (firstInstall && (typeof WiFiProv.bootstrapBlinkerAccess !== 'function' || typeof WiFiProv.provisionBlinkerWifi !== 'function'))
        || (wifiReconfigure && typeof WiFiProv.provisionBlinkerWifiOnly !== 'function')) {
        this.setError(firstInstall ? '需要支持首次接入的匹配 Android App' : '需要支持保留身份重配的匹配 Android App'); return;
      }
    } else if (mode === 'sdk-managed') {
      this.validateProvisioningPoP();
      if (this.provisioningPoPError) { document.getElementById('provisioning-pop')?.focus(); return; }
      pop = readWiFiProvPoP(this.provisioningPoP);
    }
    if (manual) {
      if ((this.reconfiguring && !wifiReconfigure) || (this.phase !== 'idle' && !wifiReconfigure)) return;
      try { assertSystemConnectedReadOnly(this.capabilities); }
      catch (error) { this.setError(this.errorMessage(error, '手动只读连接不可用')); return; }
    }
    let generation = this.generation;
    const preparation = {};
    this.manualPreparation = preparation;
    this.manualPreparing = manual;
    try {
      const requestedAccount = manual ? captureDeviceV2AccountContext(this.dataService, API.BASE_URL) : undefined;
      if (manual) {
        // Explicit action only: retire the old worker before new generation.
        const previous = generation;
        // The user may already be on an Internet-less AP. Reuse this prior
        // owner context only to begin Local reads, never as write authority.
        // Fresh Cloud/Admin/CAS checks still follow proven owner death.
        await this.restartPage(wifiReconfigure ? { account: requestedAccount!, identity: allocationContext(this.reconfigureContext!) } : undefined);
        generation = this.generation;
        if (generation !== previous + 1 || !this.canOperate || this.phase !== 'idle') return;
        if (this.capabilityRead === 'failed') throw new ProvisioningNotice(this.automaticSoftApNotice);
        assertDeviceV2AccountContext(this.dataService, requestedAccount!);
        if (requestedAccount!.authority !== API.BASE_URL) throw new ProvisioningNotice('配网服务已变化，请手动重新开始');
      }
      this.selectedSoftApMode = mode;
      this.firstInstallRequested = firstInstall;
      this.wifiReconfigureRequested = wifiReconfigure;
      // startOver refreshes native capabilities; a stale UI offer is not permission to create.
      if (firstInstall && !this.canUseFirstInstall) throw new ProvisioningNotice('需要支持首次接入的匹配 Android App');
      if (wifiReconfigure && !this.canUseWifiReconfigure) throw new ProvisioningNotice('需要支持保留身份重配的匹配 Android App');
      if (this.readOnlySoftAp) assertSystemConnectedReadOnly(this.capabilities);
      const expected = this.currentAccount();
      await this.ensurePermissions('softap', mode);
      if (!this.current(generation)) return;
      this.checkAccount(expected);
      // Capabilities may arrive while Android's permission dialog is visible.
      if (!manual && this.automaticSoftApUnavailable) throw new ProvisioningNotice(this.automaticSoftApNotice);
      this.phase = 'selecting';
      this.statusMessage = '正在创建 SoftAP 配网设备…';
      const spec = {
        name,
        transport: 'softap' as const,
        security: this.security,
        softApPassword,
        ...(pop === undefined ? {} : { pop }),
        ...(manualWrite ? { softApPurpose: purpose } : {}),
      } as const;
      this.softApSpec = spec;
      const lease = this.enterSoftApLocal();
      this.selectionStarting = this.localDiagnosticStep('select', () => WiFiProv.createDevice(spec)).then(selected => {
        this.rememberSoftApOwner(lease, selected); return selected;
      });
      const selected = await this.selectionStarting;
      if (!this.current(generation)) return;
      this.checkAccount(expected);
      this.selectedDevice = selected;
      if (this.manualPreparation === preparation) this.manualPreparing = false; // Selecting/connecting owns busy now.
      await this.connectSession(expected);
    } catch (error) {
      if (this.current(generation)) {
        this.setError(this.errorMessage(error, 'SoftAP 连接失败'));
        if (manualWrite || (this.softApCloudLease && !this.softApIsolatedOwner)) this.suspendPage(this.statusMessage);
        else this.clearProvisioningPoP();
      }
    } finally {
      if (this.manualPreparation === preparation) {
        this.manualPreparing = false; this.manualPreparation = undefined;
        if (this.phase === 'error' && this.current(this.generation)) this.cdr.detectChanges();
      }
    }
  }

  private androidSessionRetired(error: unknown): boolean {
    // A failed call alone does not distinguish pre-dispatch denial from a
    // permanent SDK fence. Keep ordinary failures retryable on the same page.
    return Capacitor.getPlatform() === 'android'
      && (error as { data?: { nativeRestartRequired?: unknown } } | null)?.data?.nativeRestartRequired === true;
  }

  private quarantineBleSession(): void {
    this.nativeSessionQuarantined = true;
    this.retireTargetSession();
    this.clearProvisioningPoP();
  }

  private retireTargetSession(): void {
    // A named draft belongs only to that exact SSID, even if the session
    // ended before blur. A password entered first cannot follow another device.
    if (this.sessionReady && !this.readOnlySoftAp && this.password) {
      if (this.ssid) this.passwordTarget = this.ssid;
      else this.password = '';
    }
    this.retireTargetChoices();
    this.selectedDevice = undefined;
  }

  private retireTargetChoices(): void {
    this.passwordVisible = false;
    // A failed or empty scan, including after a restart, must not approve
    // a password for a name that still needs an explicit choice.
    if (this.targetChoiceNotice && this.password) this.pendingChoiceSsid = this.ssid;
    this.pickedNetwork = undefined;
    this.networks = [];
  }

  private reportNetworkScan(message: string): void {
    this.networkScanMessage = message;
    // A refresh may follow an identity failure. Keep that separate recovery
    // message until the original flow resolves it.
    if (this.phase === 'ready') this.statusMessage = message;
  }

  async scanWifiNetworks(): Promise<void> {
    if (this.verifySwitch) return;
    if (!this.canOperate || !this.sessionReady || this.operationBusy || this.isScanning) return;
    const generation = this.generation;
    this.finishTargetSsidEdit();
    const picked = this.pickedNetwork;
    this.retireTargetChoices();
    this.scanningNetworks = true;
    this.reportNetworkScan('正在让 ESP32 扫描附近 Wi-Fi…');
    this.cdr.detectChanges();
    try {
      const response = await this.localStep(() => this.localDiagnosticStep('wifi-scan', () => WiFiProv.scanWifiNetworks()));
      if (!this.current(generation)) return;
      this.networks = [...response.networks].sort((a, b) => b.rssi - a.rssi);
      // A rescan replaces row objects. Keep the explicit password rules only
      // for the same unambiguous SSID/security, never for a typed name alone.
      if (picked && picked.ssid === this.ssid && !this.isOpenNetwork(picked.security)) {
        const matches = this.networks.filter(row => row.ssid === picked.ssid);
        if (matches.length && matches.every(row => row.security === picked.security)) {
          this.pickedNetwork = matches[0];
        }
      }
      this.reportNetworkScan(this.networks.length
        ? `ESP32 发现 ${this.networks.length} 个 Wi-Fi 网络`
        : this.readOnlySoftAp ? 'ESP32 未返回 Wi-Fi 扫描结果' : 'ESP32 未返回 Wi-Fi 列表，也可以手动输入 SSID');
    } catch (error) {
      if (!this.current(generation)) return;
      this.networkScanMessage = '';
      if (this.readOnlySoftAp) {
        this.suspendPage(this.errorMessage(error, '只读扫描未完成，请检查热点连接后手动重新开始'));
        return;
      }
      if (this.softApStages?.state === 'failed' || this.softApStages?.state === 'cancelled') {
        this.retireFailedSoftAp();
        this.setError(this.errorMessage(error, '配网会话无法确认，请手动重新开始；不会自动重试。'));
        return;
      }
      const code = (error as { code?: unknown } | null)?.code;
      if (code === 'WIFIPROV_RPC_TIMEOUT' || code === 'WIFIPROV_RPC_UNKNOWN'
        || code === 'WIFIPROV_SCOPE_QUARANTINED' || code === 'PROVISIONING_RESULT_UNKNOWN') {
        // A rejected bridge promise is not proof that the native scan stopped.
        this.closeFailed = true;
        // Android failRpc(uncertain) quarantines the BLE process and clears
        // connected. A page restart cannot recover it. Isolated AP owners differ.
        // A malformed read result also enters failUnknown in completeRpc.
        if (this.selectedDevice?.transport === 'ble' && Capacitor.getPlatform() === 'android') {
          this.quarantineBleSession();
        }
        this.setError('Wi-Fi 扫描状态尚未确认，请手动重新开始；不会继续发送配置。');
        return;
      }
      this.reportNetworkScan(this.errorMessage(error, 'Wi-Fi 列表读取失败，可重试或手动输入 SSID'));
    } finally {
      if (this.current(generation)) { this.scanningNetworks = false; this.cdr.detectChanges(); }
    }
  }

  get selectedTargetNetwork(): WifiNetwork | undefined {
    if (this.readOnlySoftAp || !this.ssid || this.pendingChoiceSsid === this.ssid) return;
    if (this.pickedNetwork?.ssid === this.ssid && this.networks.includes(this.pickedNetwork)) return this.pickedNetwork;
    // An SSID alone cannot distinguish an open network from a secured one
    // with the same name. Never infer the open choice from a rescan.
    let secured: WifiNetwork | undefined;
    for (const network of this.networks) {
      if (network.ssid !== this.ssid) continue;
      if (this.isOpenNetwork(network.security)) return;
      secured ??= network;
    }
    return secured;
  }

  get targetChoiceNotice(): string {
    if (!this.ssid || this.readOnlySoftAp) return '';
    const selected = this.selectedTargetNetwork;
    if (selected) return this.isOpenNetwork(selected.security) && this.password
      ? '开放网络无需密码，请清空密码或选择加密网络。' : '';
    if (this.pendingChoiceSsid === this.ssid) return '请重新选择目标 Wi-Fi，或清空并重新输入网络名称和密码。';
    return this.networks.some(network => network.ssid === this.ssid)
      ? '发现同名的开放网络，请在列表中重新选择目标 Wi-Fi。选择开放网络会清空输入的密码。' : '';
  }

  finishTargetSsidEdit(): void {
    // Allow password-first entry. Binding on every keystroke would discard
    // that draft as soon as the user types the second character of the SSID.
    if (this.ssid && this.password && !this.readOnlySoftAp && this.canOperate && !this.operationBusy) {
      this.passwordTarget = this.ssid;
    }
  }

  selectNetwork(network: WifiNetwork): void {
    if (this.networks.length) {
      if (!this.networks.includes(network)) return;
      this.finishTargetSsidEdit();
    }
    this.editTargetSsid(network.ssid, network);
  }

  editTargetPassword(password: string): void {
    if (this.readOnlySoftAp || !this.canOperate || this.operationBusy) return;
    this.password = password;
    if (this.ssid) this.passwordTarget = this.ssid;
  }

  editTargetSsid(ssid: string, choice?: WifiNetwork): void {
    if (this.readOnlySoftAp || !this.canOperate || this.operationBusy) return;
    // A password typed before the first choice may follow that choice. After
    // selection it belongs to that exact SSID, even if it was never saved.
    const changed = this.passwordTarget !== undefined && this.passwordTarget !== ssid;
    const open = choice && this.isOpenNetwork(choice.security);
    if (choice || this.ssid !== ssid) {
      this.pickedNetwork = choice;
      this.pendingChoiceSsid = undefined;
    }
    this.ssid = ssid;
    if (choice) this.passwordTarget = ssid;
    else if (changed) this.passwordTarget = undefined;
    if (!changed && !(open && this.password)) return;
    this.password = '';
    this.passwordVisible = false;
    if (this.rememberNetwork) {
      this.rememberNetwork = false;
      this.networkClearPending = true;
      this.networkStorageNotice = open && !changed ? '已选择开放网络，未带入密码。手机仍保存原记录。'
        : '已更换 Wi-Fi，未带入原密码。手机仍保存原记录，勾选“记住此 Wi-Fi”可替换。';
    }
  }

  async provision(): Promise<void> {
    if (!this.canProvision) return;
    this.passwordVisible = false;
    this.networkScanMessage = '';
    if (this.usesRekeyPilot) { await this.provisionRekeyPilot(); return; }
    // Keep the pair the user submitted across both manual network handoffs.
    const options = { ssid: this.ssid, password: this.password || undefined };
    const blinkerInputError = this.blinkerTargetPasswordError();
    const remember = this.rememberNetwork;
    const generation = this.generation;
    this.provisioningGeneration = generation;
    this.provisionTransport = this.selectedDevice?.transport;
    this.phase = 'provisioning';
    this.progress = 10;
    this.result = undefined;
    this.statusMessage = '正在建立安全会话…';
    let wifiAttempt: UnknownWiFiReceipt | undefined;
    let completionAttempt: CompletionAttempt | undefined;
    let invoked = false;
    let acceptedReceipt: WiFiProvOfficialReceipt | undefined;

    try {
      await this.installBlinkerIdentity(blinkerInputError);
      if (!this.current(generation)) return;
      const sealed = this.sealedInstall;
      if (sealed) await this.accountStep(() => this.allocationStore.markSealedWifiDispatched(sealed.instance, sealed.requestId, 'Development'));
      this.progress = 28;
      this.statusMessage = '设备身份已核对，正在发送 Wi-Fi 凭据…';
      const result = await this.accountStep(() => this.localStep<ProvisionResult>(() => {
        const identity = this.confirmedIdentityContext ?? this.reconfigureContext;
        if (!this.allocation || !identity) throw Error('WIFIPROV_COMPLETION_CONTEXT_REQUIRED');
        const { authority, accountId, sessionEpoch } = this.currentAccount();
        // Save only the approved target, never a draft edited during handoff.
        // The SDK may accept values outside a Blinker firmware's narrower rule.
        if (remember && this.rememberNetwork && this.ssid === options.ssid &&
          (this.password || undefined) === options.password) this.persistNetwork();
        const checkpoint = { identity: Object.freeze(allocationContext(identity)),
          deviceInstanceId: this.allocation.deviceInstanceId.slice(), attemptedAt: Date.now() };
        const account = Object.freeze({ authority, accountId, sessionEpoch });
        completionAttempt = { ...checkpoint, account };
        this.completionAttempt = completionAttempt;
        wifiAttempt = { ...checkpoint, account, reader: new WiFiProvCloudReconciliation(checkpoint) };
        this.pendingWiFi = wifiAttempt; // Only public metadata from this actual invocation; never an old allocation.
        invoked = true;
        const work = this.manualWritableSoftAp ? this.requireManualWritePort().provision(options) : WiFiProv.provision(options);
        return work.then(async result => {
          // Record the exact native terminal before later lifecycle/Cloud guards.
          // They may discard UI publication, not turn a known result into UNKNOWN.
          acceptedReceipt = result.success ? 'confirmed' : 'rejected';
          if (this.pendingWiFi === wifiAttempt) this.pendingWiFi = undefined;
          if (sealed && result.success) {
            try { await this.accountStep(() => this.allocationStore.markSealedWifiConfirmed(sealed.instance, sealed.requestId, 'Development')); }
            catch { /* The exact native receipt stands; the durable fence remains. */ }
          }
          return result;
        });
      }, true));
      // The exact native terminal was accepted. Later Cloud waiting or route
      // teardown cannot downgrade that already known local result to UNKNOWN.
      if (this.pendingWiFi === wifiAttempt) this.pendingWiFi = undefined;
      this.result = result;
      this.clearProvisioningPoP();
      await this.confirmCompletion(result.success ? 'confirmed' : 'rejected', generation);
    } catch (error) {
      if (this.current(generation)) {
        if (acceptedReceipt) {
          try {
            if (!this.completionAttempt) throw Error('WIFIPROV_OPERATION_CANCELLED');
            assertDeviceV2AccountContext(this.dataService, this.completionAttempt.account);
            this.completion = wiFiProvCompletionResult(acceptedReceipt, 'unavailable', 'read-error');
            this.phase = 'error';
          } catch {
            this.completionAttempt = undefined; this.completion = undefined;
            this.setError('登录账号已变化，请重新进入配网页面。');
          }
        } else if (invoked && this.completionAttempt && (!this.manualWritableSoftAp || this.manualWritePort?.submittedWiFi)) {
          const rejection = explicitWiFiRejectionReason(error);
          if (rejection) {
            this.nativeWiFiFailureReason = rejection;
            if (this.pendingWiFi === wifiAttempt) this.pendingWiFi = undefined;
            this.statusMessage = this.errorMessage(error, '设备明确拒绝了 Wi-Fi 配置');
            await this.confirmCompletion('rejected', generation);
          } else {
            this.retainUnknownWiFi();
            await this.confirmCompletion('unknown', generation);
          }
        } else {
          if (this.pendingWiFi === wifiAttempt) this.pendingWiFi = undefined;
          this.completionAttempt = undefined;
          if (this.originalAdmin) {
            // The one-use PoP expires with this attempt. Retire the native session
            // and its event listeners, leaving the enrollment journal untouched.
            const notice = this.errorMessage(error, '蓝牙管理开通未完成，请核对原设备和账号。');
            this.reconfigureReady = false;
            this.retireTargetSession();
            this.devices = [];
            this.clearProvisioningPoP();
            this.setError(notice);
            try { await this.releasePlugin(); }
            catch {
              if (this.current(generation)) {
                this.closeFailed = true;
                this.setError(notice + ' 蓝牙连接关闭尚未确认，请点“重新开始”重试关闭。');
              }
            }
          } else if (this.sealedInstallingGeneration === generation) {
            this.setError(wiFiProvAllocationConflict(error) ?? '设备接入结果尚未确认。可核对原请求；不会重发 Key 或 Wi-Fi。');
            try { await this.releasePlugin(); if (this.current(generation)) this.retireTargetSession(); }
            catch { this.closeFailed = true; }
            if (this.current(generation)) await this.loadSealedRecoveries();
          } else this.setError(wiFiProvAllocationConflict(error) ?? this.errorMessage(error, 'Wi-Fi 配置未完成'));
          if (this.softApStages?.state === 'failed' && this.softApCloudLease) {
            this.retireFailedSoftAp();
          } else if (this.manualWritableSoftAp) {
            this.manualWritePort?.retire(); this.clearProvisioningPoP();
            void this.releasePlugin().catch(() => { this.closeFailed = true; });
          }
        }
      }
    } finally {
      if (this.pendingWiFi === wifiAttempt) this.pendingWiFi = undefined;
      if (this.generation === generation) this.clearProvisioningPoP();
      if (this.provisioningGeneration === generation) this.provisioningGeneration = undefined;
      if (this.sealedInstallingGeneration === generation) {
        this.sealedInstallingGeneration = undefined;
        this.sealedInstall = undefined;
      }
      if (this.current(generation)) this.cdr.detectChanges();
    }
    // Only this actual foreground invocation gets one automatic entry attempt.
    // Recovery reads never pass this point; cancellation retires its generation.
    // Keep navigation outside the WiFi catch so a route failure cannot retract
    // the confirmed receipt. The existing entry gate owns CAS/fence/click races.
    if (acceptedReceipt === 'confirmed' && completionAttempt && this.completionAttempt === completionAttempt
      && this.current(generation) && this.completion?.outcome === 'ready') {
      await this.openProvisionedDevice();
    }
  }

  private async provisionRekeyPilot(): Promise<void> {
    const previous = this.reconfigureContext, selected = this.selectedDevice;
    const operationId = environment.wifiProvRekeyPilotOperation;
    if (!this.rekeyPilotReady || !operationId || !previous || selected?.transport !== 'ble') return;
    const generation = this.generation;
    const options = { ssid: this.ssid, password: this.password || undefined };
    let credential: Awaited<ReturnType<CapacitorBleControllerCredentialStore['load']>>;
    let applyConfirmed = false;
    this.provisioningGeneration = generation;
    this.phase = 'provisioning'; this.progress = 10;
    this.statusMessage = '正在核对原设备和配网授权…';
    try {
      const account = this.currentAccount();
      const assertCurrent = () => {
        this.checkAccount(account);
        if (!this.rekeyPilotReady) throw Error('WIFIPROV_REKEY_CONTEXT_CHANGED');
      };
      const assertLocal = () => {
        assertCurrent();
        if (this.selectedDevice !== selected || !selected.connected) throw Error('WIFIPROV_REKEY_CONTEXT_CHANGED');
      };
      const journal = new CapacitorWiFiProvRekeyJournal(() => { assertCurrent(); return this.currentAccount(); });
      const info = decodeBlinkerConfigInfo(await this.accountStep(() => this.provisioningTransport.request(
        BLINKER_CONFIG_ENDPOINT, encodeBlinkerConfigInfoRequest())), true);
      assertLocal();
      if (!info.supportsRekey || !info.hasAccessState || !info.hasDeviceKey || !info.supportsAccessBootstrap) {
        this.setError('当前固件不支持安全换网及换 Key，未发送配置。请使用匹配的 BLE 固件。');
        return;
      }
      const management = this.managementPort('ble');
      await this.accountStep(() => this.assertProvisioningCloudNetwork());
      const resolved = (await this.accountStep(() => management.resolveDeviceInstanceV2(info.deviceInstanceId, 'cloud'))).data.device;
      if (!resolved || !sameAllocationContext(previous, allocationContext(resolved))) throw Error('WIFIPROV_REKEY_CONTEXT_CHANGED');
      const pending = await journal.load(previous.logicalDeviceId);
      const observed = { authority: account.authority, accountId: account.accountId, region: 'Development' as const,
        logicalDeviceId: previous.logicalDeviceId, operationId, deviceInstanceId: base64UrlEncode(info.deviceInstanceId),
        accessEpoch: info.accessEpoch, previous: { credentialVersion: previous.credentialVersion, locator: previous.locator } };
      if (pending && (pending.scope.operationId !== operationId || pending.scope.deviceInstanceId !== observed.deviceInstanceId
        || pending.scope.accessEpoch !== observed.accessEpoch || ![pending.scope.previous, pending.next].some(key =>
          key?.credentialVersion === previous.credentialVersion && key.locator === previous.locator))) {
        throw Error('WIFIPROV_REKEY_CONTEXT_CHANGED');
      }
      if (!pending || pending.phase === 'install-dispatched' || pending.phase === 'install-unknown') {
        await this.adminCoordinator(management).inspectExistingNetwork(previous, info);
        credential = await this.controllerCredentials.load(previous.logicalDeviceId);
        assertCurrent();
        if (!credential || credential.source !== 'wifiprov' || credential.state !== 'active' || credential.keyRotation
          || credential.registrationContext || credential.rootCredentialRef || credential.accessEpoch !== info.accessEpoch
          || credential.permissions !== 0x0f || !sameBytes(credential.deviceInstanceId, info.deviceInstanceId)
          || credential.cloudContext?.credentialVersion !== previous.credentialVersion || credential.cloudContext.locator !== previous.locator) {
          throw Error('WIFIPROV_REKEY_CONTEXT_CHANGED');
        }
      }
      const requireAdmin = () => {
        if (!credential) throw Error('WIFIPROV_REKEY_CONTEXT_CHANGED');
        return credential;
      };
      const scope = pending?.scope ?? observed;
      const gateway = new HttpWiFiProvRekeyGateway(API.BASE_URL,
        () => ({ accountId: this.dataService.auth?.uuid ?? '', region: getServiceRegion(), token: this.dataService.auth?.accessToken ?? '' }),
        this.cloudNetworkAbort.signal, assertCurrent);
      const coordinator = new WiFiProvRekeyCoordinator({ journal, gateway, assertCurrent,
        local: { transport: this.provisioningTransport, assertCurrent: assertLocal,
          authorize: binding => authorizeWiFiProvRekeySetup(this.provisioningTransport, binding, requireAdmin(), assertLocal),
          provision: async wifi => {
            assertLocal();
            this.progress = 75; this.statusMessage = '新 Key 已确认，正在下发一次 Wi-Fi 配置…';
            this.cdr.detectChanges();
            const result = await this.localStep<ProvisionResult>(() => WiFiProv.provision(wifi), true);
             applyConfirmed = result.success === true; // Exact native terminal of this one call, not a progress event.
            assertCurrent(); this.result = result; return result;
          } },
        onCommitted: async checkpoint => {
          const next = checkpoint.next!;
          const admin = requireAdmin();
          await this.controllerCredentials.recordWiFiProvRekey(scope.logicalDeviceId, {
            deviceInstanceId: scope.deviceInstanceId, accessEpoch: scope.accessEpoch, controllerId: base64UrlEncode(admin.controllerId),
            adminVersion: admin.credentialVersion, previous: scope.previous,
          }, next, assertCurrent);
          assertCurrent();
          this.rememberIdentity({ logicalDeviceId: scope.logicalDeviceId, accessEpoch: scope.accessEpoch, ...next }, info);
        }, explicitWiFiRejection: error => !!explicitWiFiRejectionReason(error),
      });
      const result = pending ? await coordinator.reconcile(scope) : await coordinator.start(scope, options);
      assertCurrent();
      const receipt = result.phase === 'wifi-accepted' ? 'confirmed' : result.phase === 'wifi-rejected' ? 'rejected' : 'unknown';
      this.completion = wiFiProvCompletionResult(receipt, 'unconfirmed');
      this.phase = 'error'; // Partial result never enters the device automatically.
       if (!pending && applyConfirmed && receipt === 'confirmed' && result.next && result.wifiDispatchedAt !== undefined) {
         // The matching device gates new-Key login on this Apply and the end
         // of its setup owner. The App still awaits its own native release,
         // checks the exact version/locator/instance, then reads Cloud only.
         this.provisionTransport = 'ble';
         this.completionAttempt = { identity: allocationContext({ logicalDeviceId: scope.logicalDeviceId, ...result.next }),
           deviceInstanceId: info.deviceInstanceId.slice(), attemptedAt: result.wifiDispatchedAt, account, rekey: true };
         await this.confirmCompletion('confirmed', generation);
       }
    } catch {
      if (this.current(generation)) this.setError('未完成安全重新配网。已提交的步骤不会自动重发，请核对原设备。');
    } finally {
      if (credential) clearBleControllerCredentialSecrets(credential);
      if (this.provisioningGeneration === generation) this.provisioningGeneration = undefined;
      if (this.current(generation)) {
        this.clearProvisioningPoP();
        try { await this.releasePlugin(); } catch { this.closeFailed = true; }
        if (this.current(generation)) { this.retireTargetSession(); this.cdr.detectChanges(); }
      }
    }
  }

  private matchesCompletionClose(pending: CompletionClose): boolean {
    const context = this.confirmedIdentityContext ?? this.reconfigureContext;
    return this.completionAttempt === pending.attempt && this.completionAccountCurrent()
      && !!context && sameAllocationContext(context, pending.attempt.identity);
  }

  get canRetryCompletionClose(): boolean {
    const pending = this.pendingCompletionClose;
    if (!pending || !this.completion || this.completion.outcome === 'ready' || this.operationBusy
      || this.retryingCompletionClose || !this.closeFailed || this.nativeRestartRequired || this.softApNetworkUnconfirmed
      || this.recoveryBlocked || this.checkpointSaving || !this.current(this.generation)
      || this.softApCloudLease !== pending.lease || this.softApIsolatedOwner !== pending.owner
      || this.provisioningOwnedElsewhere) return false;
    return this.matchesCompletionClose(pending);
  }

  /** Explicitly finish the original owner's cleanup. This never resumes a write or starts a Cloud read. */
  async retryCompletionClose(): Promise<void> {
    const pending = this.pendingCompletionClose;
    if (!pending || !this.canRetryCompletionClose) return;
    const generation = this.generation;
    this.retryingCompletionClose = true;
    this.completionActionMessage = '';
    // Lifecycle cleanup must join this same operation, including its failure.
    this.pluginRelease = this.retireSoftApLocal(pending).then(pending.finish);
    try {
      await this.pluginRelease;
      this.pendingCompletionClose = undefined;
      this.closeFailed = false;
      if (!this.matchesCompletionClose(pending)) return;
      if (this.completion && this.completion === pending.blocked) {
        this.completion = wiFiProvCompletionResult(this.completion.officialReceipt, 'unconfirmed');
      }
      if (this.current(generation)) this.completionActionMessage = '热点连接已关闭，未重发配置。';
    } catch (error) {
      if (!this.retryableCloseError(pending, error)) this.pendingCompletionClose = undefined;
      if (this.current(generation)) this.completionActionMessage = '仍无法确认热点连接已关闭，未重发配置。';
    } finally {
      this.retryingCompletionClose = false;
      if (this.current(generation)) this.cdr.detectChanges();
    }
  }

  /** Only a read may be repeated explicitly; the result page has no WiFi write continuation. */
  async checkCompletionCloud(): Promise<void> {
    if (!this.canCheckCompletion) return;
    this.completionActionMessage = '';
    if (this.unknownWiFi) { await this.checkUnknownWiFiCloud(); return; }
    await this.confirmCompletion(this.completion!.officialReceipt, this.generation);
  }

  async openCompletionDevice(): Promise<void> {
    if (!this.canOpenCompletion) return;
    if (this.completion!.officialReceipt === 'unknown') await this.openUnknownWiFiDevice();
    else await this.openProvisionedDevice();
  }

  /** Leave a terminal result, not restart its identity or WiFi writes. */
  async returnToDeviceList(): Promise<void> {
    if (!this.canReturnToDeviceList) return;
    const generation = this.generation, completion = this.completion;
    this.completionOpening = true;
    this.completionActionMessage = '';
    this.cdr.detectChanges();
    try {
      if (await this.navController.navigateRoot('/home/device') === false) throw Error('WIFIPROV_NAVIGATION_CANCELLED');
    } catch {
      if (this.current(generation) && this.completion === completion) {
        this.completionActionMessage = '暂无法返回设备列表，请使用页面返回按钮；原配网记录仍保留。';
      }
    } finally {
      this.completionOpening = false;
      if (this.current(generation)) this.cdr.detectChanges();
    }
  }

  private async confirmCompletion(officialReceipt: WiFiProvOfficialReceipt, generation: number): Promise<void> {
    const attempt = this.completionAttempt;
    if (!attempt || !this.current(generation) || this.completionAbort) return;
    if (attempt.rekey && (officialReceipt !== 'confirmed' || !this.rekeyPilotReady)) return;
    const controller = new AbortController(); this.completionAbort = controller;
    const diagnostic = this.completionDiagnosticSink(generation, attempt);
    this.completion = wiFiProvCompletionResult(officialReceipt, 'checking');
    this.progress = 90;
    this.statusMessage = officialReceipt === 'confirmed' ? 'Wi-Fi 已连接，正在确认设备可用' : '正在确认设备是否已上线';
    this.cdr.detectChanges();
    let closeConfirmed = false;
    const check = () => {
      if (controller.signal.aborted || !this.current(generation) || this.completionAttempt !== attempt
        || attempt.account.authority !== API.BASE_URL) throw Error('WIFIPROV_OPERATION_CANCELLED');
      assertDeviceV2AccountContext(this.dataService, attempt.account);
      if (attempt.rekey && !this.rekeyPilotReady) throw Error('WIFIPROV_KEY_CONTEXT_CHANGED');
      const context = this.confirmedIdentityContext ?? this.reconfigureContext;
      if (!context || !sameAllocationContext(context, attempt.identity)) throw Error('WIFIPROV_KEY_CONTEXT_CHANGED');
      if (closeConfirmed && wiFiProvCloudBoundary.blocked) throw Error('WIFIPROV_CLOUD_BOUNDARY_BUSY');
    };
    let observer: WiFiProvCloudObservation | undefined, failedClose: CompletionClose | undefined;
    try {
      if (officialReceipt === 'rejected') {
        // Preserve a precise device rejection even if local cleanup is uncertain.
        this.completion = wiFiProvCompletionResult(officialReceipt, 'unconfirmed');
        void this.releasePlugin().catch(() => {
          this.closeFailed = true;
          if (this.current(generation)) this.cdr.detectChanges();
        });
      } else {
        const result = await confirmWiFiProvCompletion(officialReceipt, {
          signal: controller.signal, assertCurrent: check,
          read: signal => (observer ??= new WiFiProvCloudObservation(attempt, attempt.rekey === true)).read({ signal, assertCurrent: check,
            diagnostic,
            closeLocal: async () => {
              try { await this.releasePlugin(); }
              catch {
                this.closeFailed = true;
                failedClose = this.pendingCompletionClose;
                throw unconfirmedCompletionClose();
              }
              if (this.softApCloudLease || wiFiProvCloudBoundary.blocked) throw unconfirmedCompletionClose();
              closeConfirmed = true;
            },
            assertCloud: () => this.assertCloudNetworkAfterClose(signal, check),
            read: (instance, expected, readSignal) => this.deviceManagement.readProvisioningCloudV2(instance, expected, readSignal),
          }),
        });
        check(); this.completion = result;
        if (result.cloud === 'blocked') {
          // Never clear a general context/CAS fence when a local close later succeeds.
          if (failedClose?.attempt === attempt) failedClose.blocked = result;
          else this.recoveryBlocked = true;
        }
        if (officialReceipt === 'unknown') this.wifiCloudState = result.cloud === 'blocked' ? 'error' : result.cloud;
      }
      check();
      this.phase = this.completion.outcome === 'ready' ? 'success' : 'error';
      if (this.phase === 'success') this.confirmNewDeviceGuide?.(attempt.identity.logicalDeviceId);
      this.progress = this.completion.outcome === 'ready' ? 100 : 90;
    } catch {
      // Discard another account's observation. A local CAS/fence change still
      // needs a terminal result instead of stranding the page in "checking".
      if (this.current(generation) && !controller.signal.aborted && this.completionAttempt === attempt) {
        try {
          assertDeviceV2AccountContext(this.dataService, attempt.account);
          this.completion = wiFiProvCompletionResult(officialReceipt, 'blocked', 'context-changed');
          this.recoveryBlocked = true; this.phase = 'error';
        } catch {
          this.completionAttempt = undefined; this.completion = undefined;
          this.setError('登录账号已变化，请重新进入配网页面。');
        }
      }
    } finally {
      if (this.completionAbort === controller) this.completionAbort = undefined;
      if (this.current(generation)) this.cdr.detectChanges();
    }
  }

  private cancelCompletion(): void {
    this.completionAbort?.abort(); this.completionAbort = undefined;
    // An UNKNOWN receipt can only open the device on a live Cloud observation.
    // Suspend clears that observation. Offer a manual recheck on return instead
    // of keeping a ready card whose only button can no longer navigate.
    if (this.completionChecking || (this.completion?.officialReceipt === 'unknown' && this.completion.outcome === 'ready')) {
      this.completion = wiFiProvCompletionResult(this.completion!.officialReceipt, 'unconfirmed', 'cancelled');
      this.completionActionMessage = '';
    }
  }

  // Both actions can start from the paused card while its old owner is closing.
  // A second click must not replace a local-only resume with a Cloud lookup.
  get restartPending(): boolean { return this.manualPreparing || this.restarting; }

  async startOver(): Promise<void> {
    if (this.restartPending) return;
    this.restarting = true;
    try { await this.restartPage(); }
    finally {
      this.restarting = false;
      if (this.current(this.generation)) this.cdr.detectChanges();
    }
  }

  private async restartPage(
    localReadContext?: { account: DeviceV2AccountContext; identity: DeviceKeyContext },
    source: 'explicit' | 'reentry' = 'explicit',
  ): Promise<void> {
    if (this.nativeRestartRequired) return;
    if (this.completion || this.unknownWiFi) return; // Result/recovery actions never reopen or replay a WiFi write.
    if (!this.current(this.generation) || this.localAcquisition || this.isProvisioning || this.scanningNetworks
      || this.nearbySoftApScanning || this.phase === 'context') return;
    try { this.assertHandoffContext(); }
    catch { this.setError('原配网交接的账号或设备凭据上下文已变化，请退出后重新核对；不会重发。'); return; }
    this.oppoBle?.close();
    this.retiredLocalRun = this.localDiagnosticRun;
    const generation = ++this.generation;
    this.firstInstallPort?.retire();
    this.wifiReconfigurePort?.retire();
    this.passwordVisible = false;
    this.retireSoftApDraft(!this.sessionReady);
    this.clearProvisioningPoP();
    this.softApStages?.cancel();
    this.handoffWaiting = undefined;
    const completed = this.phase === 'success';
    this.clearScanTimer();
    try {
      // Reentry may drain a close, but only an active explicit restart may retry it.
      if (this.pluginRelease) await this.pluginRelease.catch(error => {
        if (source === 'reentry' || !this.current(generation) || this.nativeRestartRequired) throw error;
        this.pluginRelease = undefined;
        this.stageClosing = undefined; // Explicit retry still requires native close proof.
      });
      if (!this.current(generation)) return;
      await this.releasePlugin();
      if (!this.current(generation)) return;
      this.pluginRelease = undefined;
      this.closeFailed = false;
    } catch {
      if (this.current(generation)) {
        this.closeFailed = true;
        this.setError('配网连接关闭尚未确认，请手动重新开始。');
      }
      return;
    }
    // releasePlugin has drained the selection and confirmed the old session closed.
    this.selectionStarting = undefined;
    this.retireTargetSession();
    this.softApStages = undefined;
    this.softApSpec = undefined;
    this.selectedSoftApMode = 'sdk-managed';
    this.firstInstallRequested = false;
    this.firstInstallPort = undefined;
    this.wifiReconfigureRequested = false;
    this.wifiReconfigurePort = undefined;
    this.stageClosing = undefined;
    this.clearNearbySoftAp();
    this.emptyScanMessage = '';
    this.devices = [];
    this.networkScanMessage = '';
    this.result = undefined;
    this.progress = 0;
    this.phase = 'idle';
    this.statusMessage = '选择配网方式并连接处于配网模式的 ESP32';
    if (completed) this.clearAllocation();
    this.cloudNetworkAbort = new AbortController();
    if (localReadContext) {
      assertDeviceV2AccountContext(this.dataService, localReadContext.account);
      if (localReadContext.account.authority !== API.BASE_URL || !this.reconfigureContextCurrent()
        || !sameAllocationContext(localReadContext.identity, this.reconfigureContext!)) throw Error('WIFIPROV_KEY_CONTEXT_CHANGED');
      this.currentAccount();
      this.reconfigureReady = true;
      this.initializing = this.initializePlugin(); // Native capabilities/listeners only, no Cloud on the AP.
    } else this.initializing = this.preparePage();
    await this.initializing;
    if (this.current(generation)) this.cdr.detectChanges();
  }

  get canToggleRemember(): boolean {
    return !this.readOnlySoftAp && this.canOperate && !this.operationBusy && (this.rememberNetwork || !!this.ssid);
  }

  toggleRemember(): void {
    if (!this.canToggleRemember) return;
    this.rememberNetwork = !this.rememberNetwork;
    this.persistNetwork();
  }

  signalBars(rssi?: number): string {
    if (rssi === undefined) return 'fa-light fa-signal-bars-weak';
    if (rssi >= -55) return 'fa-light fa-signal-bars';
    if (rssi >= -72) return 'fa-light fa-signal-bars-fair';
    return 'fa-light fa-signal-bars-weak';
  }

  wifiSecurityLabel(security: number | string): string {
    return this.isOpenNetwork(security) ? '开放' : '加密';
  }

  private isOpenNetwork(security: number | string): boolean {
    const value = String(security).toLowerCase();
    return value === '0' || value.includes('open');
  }

  private async connectSession(account?: ProvisionAccountContext, blePoP?: string): Promise<void> {
    const generation = this.generation;
    if (!this.canOperate) return;
    const transport = this.selectedDevice?.transport;
    let owner: ReturnType<typeof isolatedWiFiProvOwner> | undefined;
    if (transport === 'softap') {
      try { owner = isolatedWiFiProvOwner(this.selectedDevice); }
      catch { this.softApNetworkUnconfirmed = true; } // Older native builds stay fenced.
    }
    // Explicit first install is isolated-only; do not enter the legacy connect fallback.
    if (this.manualWritableSoftAp && !owner) throw new Error('WIFIPROV_ISOLATED_OWNER_REQUIRED');
    this.phase = 'connecting';
    this.statusMessage = '正在建立安全配网会话…';
    this.interruptedBleConnect = false;
    const expected = owner ? account ?? this.currentAccount() : undefined;
    const connect = (operationId?: string) => this.localDiagnosticStep('connect', () => WiFiProv.connect({
      ...(operationId ? { operationId } : {}),
      softApPassword: transport === 'softap' && this.selectedSoftApMode !== 'system-connected'
        ? this.softApSpec?.softApPassword : undefined,
      ...(this.selectedSoftApMode === 'system-connected' ? { softApConnectionMode: 'system-connected' as const } : {}),
      ...(transport === 'softap' && this.softApSpec?.pop !== undefined ? { pop: this.softApSpec.pop } : {}),
      ...(transport === 'ble' && blePoP !== undefined ? { pop: blePoP } : {}),
    }));
    const connected = owner ? await this.acquireSoftApConnection(owner, expected!, connect)
      : transport === 'ble' && this.oppoBle ? await this.oppoBle.observe(connect) : await connect();
    if (!this.current(generation)) return;
    if (transport === 'ble' && this.interruptedBleConnect) {
      this.suspendPage('蓝牙连接已中断，请核对原设备后手动重新开始。');
      return;
    }
    if (owner) {
      if (isolatedWiFiProvOwner(connected).session !== owner.session) throw new Error('WIFIPROV_ISOLATED_OWNER_REQUIRED');
      this.checkAccount(expected!);
    }
    if (owner && this.firstInstallSoftAp) {
      this.firstInstallPort = new WiFiProvFirstInstallPort(WiFiProv, this.capabilities, connected, () => this.checkAccount(expected!));
    } else if (owner && this.wifiReconfigureSoftAp) {
      this.wifiReconfigurePort = new WiFiProvWifiReconfigurePort(WiFiProv, this.capabilities, connected, () => this.checkAccount(expected!));
    }
    if (owner && this.readOnlySoftAp && supportsSystemConnectedConfigInfo(this.capabilities)) {
      try {
        const info = await readSystemConnectedConfigInfo(WiFiProv, this.capabilities, connected,
          () => this.checkAccount(expected!));
        // A leave or disconnect can retire the session between the decoder's
        // final native check and this continuation. Never publish that result.
        this.checkAccount(expected!);
        if (this.suspendedHandoff) {
          this.assertHandoffContext();
          assertWiFiProvSoftApHandoff(this.suspendedHandoff.checkpoint, owner, info);
        }
      } catch (error) {
        if (this.current(generation)) this.suspendPage(this.errorMessage(error, '设备状态未确认，请手动重新开始'));
        throw error;
      }
    }
    if (owner && !this.readOnlySoftAp) {
      const signal = this.cloudNetworkAbort.signal;
      const check = () => this.checkAccount(expected!);
      this.softApStages = new WiFiProvSoftApStages(owner, {
        signal,
        assertCurrent: check,
        assertHandoffContext: () => this.checkAccountContext(expected!),
        assertCloud: () => this.assertSoftApHandoffCloudNetwork(signal, check),
        close: () => this.closeStage(),
        reopen: () => this.reopenStage(expected!),
        waiting: stage => {
          if (!this.current(generation)) return;
          const previous = this.handoffWaiting;
          this.handoffWaiting = stage;
          if (stage) this.statusMessage = stage === 'cloud'
            ? '热点会话已关闭。请确认手机可上网后再继续。若仍连着设备热点，可尝试使用移动数据。'
            : this.manualWritableSoftAp
              ? '请确认手机连着原设备热点。如果提示无互联网，选择保持连接，再继续。'
              : '下一步需重连原设备热点，核对设备后继续下发。';
          else if (previous) this.statusMessage = previous === 'cloud' ? '正在核对云端步骤…' : '正在重连并核对原设备…';
          this.cdr.detectChanges();
        },
      });
    }
    this.selectedDevice = connected;
    this.phase = 'ready';
    if (this.verifySwitch) {
      this.verifiedSwitchSession = undefined;
      this.switchCheckMessage = '请确认连接的是原设备，再核对上次切换。';
      this.statusMessage = this.switchCheckMessage;
      return;
    }
    this.statusMessage = '设备已连接，可以选择目标 Wi-Fi';
    await this.scanWifiNetworks();
  }

  async verifyProvisioningSwitch(): Promise<void> {
    const selected = this.selectedDevice, expected = this.reconfigureContext;
    if (!this.verifySwitch || this.switchVerified || this.usesRekeyPilot || !expected || !this.reconfigureContextCurrent()
      || !this.canOperate || this.operationBusy || this.phase !== 'ready' || !selected?.connected
      || selected.security !== 1 || !['softap', 'ble'].includes(selected.transport)
      || this.readOnlySoftAp || this.manualWritableSoftAp || (selected.transport === 'softap' && !this.softApStages)) return;
    const generation = this.generation, controller = this.cloudNetworkAbort, stages = this.softApStages;
    const ticket = this.switchChecking = {};
    const ownsQuery = () => this.current(generation) && this.switchChecking === ticket
      && this.selectedDevice === selected && this.softApStages === stages;
    const fallback = '还没确认切换结果。请核对原设备和连接方式，不要重复发送切换请求。';
    this.switchCheckMessage = '正在核对上次切换…';
    try {
      const account = this.currentAccount();
      const check = () => {
        this.checkAccount(account);
        if (!ownsQuery() || !this.canOperate || !selected.connected || this.reconfigureContext !== expected
          || !this.reconfigureContextCurrent() || (stages && stages.state !== 'local'))
          throw Error('WIFIPROV_DEVICE_CONTEXT_CHANGED');
      };
      const outcome = await queryOnProvisioningTransport(account, expected, selected.transport, this.controllerCredentials,
        controller.signal, check, () => {
          if (ownsQuery() && !controller.signal.aborted)
            this.suspendPage('核对超时。请重新连接原设备，切换请求不会重发。');
        }, async () => decodeBlinkerConfigInfo(await this.provisioningTransport.request(
          BLINKER_CONFIG_ENDPOINT, encodeBlinkerConfigInfoRequest()), true),
        body => this.localStep(() => {
          check();
          return this.rawProvisioningTransport.request('blinker-maint-v1', body);
        }, true));
      if (!ownsQuery()) return;
      check();
      if (outcome === 'ready') this.verifiedSwitchSession = {selected, generation};
      this.switchCheckMessage = outcome === 'ready' ? '已确认原设备进入配网模式，可以继续选择 Wi-Fi。'
        : outcome === 'rejected' ? '设备未接受切换。请返回原设备设置核对权限。' : fallback;
    } catch {
      if (!ownsQuery()) return;
      // A rejected local GetInfo can leave the journal pending before its
      // timeout fires. A failed stage cannot be reused, even for another read.
      if (selected.transport === 'softap' && stages?.state === 'failed') {
        this.suspendPage('热点核对未完成。请点“重新开始”连接原设备，只核对原切换请求，不会重发。');
      } else this.switchCheckMessage = fallback;
    } finally {
      if (this.switchChecking === ticket) this.switchChecking = undefined;
      if (this.current(generation)) this.cdr.markForCheck();
    }
  }

  get switchVerified(): boolean {
    const match = this.verifiedSwitchSession;
    return !!match && this.verifySwitch && this.current(match.generation) && this.selectedDevice === match.selected
      && match.selected.connected && this.reconfigureContextCurrent() && this.phase === 'ready' && this.canOperate;
  }

  async continueVerifiedSwitch(): Promise<void> {
    if (!this.switchVerified || this.operationBusy) return;
    this.verifiedSwitchSession = undefined;
    this.verifySwitch = false;
    await this.scanWifiNetworks();
  }

  continueAcquisition(): void {
    if (this.canContinueAcquisition) this.localAcquisition?.continue();
  }

  cancelAcquisition(): void {
    if (this.localAcquisition) this.suspendPage('本次热点连接已取消；不会自动重试。');
  }

  private async acquireSoftApConnection(owner: ReturnType<typeof isolatedWiFiProvOwner>,
    expected: ProvisionAccountContext, connect: () => Promise<ProvisioningDevice>): Promise<ProvisioningDevice> {
    this.checkAccount(expected);
    if (this.localAcquisition) throw new Error('WIFIPROV_OPERATION_BUSY');
    const assertContext = () => this.checkAccountContext(expected);
    const acquisition = new WiFiProvSoftApAcquisition(owner, {
      signal: this.cloudNetworkAbort.signal,
      assertContext,
      assertForeground: () => this.checkAccount(expected),
      waiting: waiting => {
        if (this.destroyed || !this.viewActive || this.generation !== expected.generation) return;
        this.acquisitionWaiting = waiting;
        if (waiting) this.statusMessage = '热点已连接，请继续核对会话；不会自动发送 Wi-Fi 配置。';
        if (this.visibility.active.value) this.cdr.detectChanges();
      },
    });
    this.localAcquisition = acquisition;
    try { return await acquisition.run(connect, () => WiFiProv.getDeviceInfo()); }
    catch (error) {
      // Only the shared native close can retire the owner. No retry or ready fallback.
      void this.releasePlugin().catch(() => { this.closeFailed = true; });
      try {
        assertContext();
        // A failed result can arrive while the dialog still covers the WebView.
        // Retain display state only; foreground return neither retries nor clears close.
        this.phase = 'error'; this.statusMessage = this.errorMessage(error, '热点连接未完成，请手动重新开始。');
        if (this.visibility.active.value) this.cdr.detectChanges();
      } catch { /* A retired view/account must not receive this old result. */ }
      throw error;
    } finally {
      acquisition.cancel();
      if (this.localAcquisition === acquisition) {
        this.localAcquisition = undefined; this.acquisitionWaiting = false; this.pauseRetained = false;
      }
    }
  }

  continueHandoff(): void {
    if (this.current(this.generation) && this.handoffWaiting) this.softApStages?.continue();
  }

  cancelHandoff(): void {
    if (!this.handoffWaiting) return;
    // A user wait has no in-flight Wi-Fi write. Retire its continuation before
    // cancelling the stage so its rejection cannot replace the cancellation
    // notice with a configuration failure or resume the old setup.
    const generation = this.result?.success ? this.generation : ++this.generation;
    this.softApStages?.cancel();
    this.manualWritePort?.retire(); this.clearProvisioningPoP();
    this.handoffWaiting = undefined;
    // Cancellation stops this run, not the original recovery journal or an ACK.
    if (this.result?.success) {
      this.phase = 'success';
      this.statusMessage = '设备已确认 Wi-Fi；云端核对已取消，请稍后从设备列表进入。';
    } else this.setError('本次配网已取消；已确认的身份和未确认请求会保留，不会自动重发。');
    void this.releasePlugin().catch(() => {
      this.closeFailed = true;
      if (this.current(generation)) this.setError('配网已取消，连接关闭尚未确认，请点“重新开始”重试关闭。');
    });
  }

  private localStep<T>(work: () => Promise<T>, write = false): Promise<T> {
    if (write) assertProvisioningWritable(this.readOnlySoftAp);
    return this.softApStages ? this.softApStages.local(work, write) : work();
  }

  // An unusable local stage must not hold the phone on the device hotspot
  // until the page is dismissed. Only the shared close can release Cloud.
  private retireFailedSoftAp(): void {
    if (this.softApStages?.state !== 'failed' || !this.softApCloudLease) return;
    const generation = this.generation;
    this.manualWritePort?.retire();
    this.clearProvisioningPoP();
    this.retireTargetSession();
    void this.releasePlugin().catch(() => {
      this.closeFailed = true;
      if (this.current(generation)) this.setError('热点连接关闭尚未确认，请点“重新开始”重试关闭。');
    });
  }

  private closeStage(): Promise<void> {
    if (!this.stageClosing) {
      this.firstInstallPort?.retire();
      this.wifiReconfigurePort?.retire();
      const generation = this.generation;
      this.stageClosing = this.retireSoftApLocal().then(() => {
        if (this.current(generation) && this.selectedDevice) {
          this.selectedDevice = { ...this.selectedDevice, connected: false };
        }
      });
    }
    return this.stageClosing;
  }

  private async reopenStage(expected: ProvisionAccountContext) {
    assertProvisioningWritable(this.readOnlySoftAp);
    this.checkAccount(expected);
    if (!this.softApSpec) throw new Error('WIFIPROV_ISOLATED_OWNER_REQUIRED');
    await this.ensurePermissions('softap', this.selectedSoftApMode);
    this.checkAccount(expected);
    if (this.selectedSoftApMode === 'sdk-managed' && this.automaticSoftApUnavailable) {
      throw new ProvisioningNotice(this.automaticSoftApNotice);
    }
    // The previous close was proven. New work needs its own close on cancellation.
    this.stageClosing = undefined;
    const lease = this.enterSoftApLocal();
    this.selectionStarting = WiFiProv.createDevice(this.softApSpec).then(selected => {
      this.rememberSoftApOwner(lease, selected); return selected;
    });
    const selected = await this.selectionStarting;
    this.checkAccount(expected);
    const owner = isolatedWiFiProvOwner(selected);
    const connected = await this.acquireSoftApConnection(owner, expected,
      () => WiFiProv.connect(this.manualWritableSoftAp
        ? { softApConnectionMode: 'system-connected', pop: this.softApSpec!.pop }
        : { softApPassword: this.softApSpec!.softApPassword,
          ...(this.softApSpec!.pop === undefined ? {} : { pop: this.softApSpec!.pop }) }));
    this.checkAccount(expected);
    if (isolatedWiFiProvOwner(connected).session !== owner.session) throw new Error('WIFIPROV_ISOLATED_OWNER_REQUIRED');
    if (this.firstInstallSoftAp) {
      this.firstInstallPort = new WiFiProvFirstInstallPort(WiFiProv, this.capabilities, connected, () => this.checkAccount(expected));
    } else if (this.wifiReconfigureSoftAp) {
      this.wifiReconfigurePort = new WiFiProvWifiReconfigurePort(WiFiProv, this.capabilities, connected, () => this.checkAccount(expected));
    }
    const raw = this.manualWritableSoftAp ? this.requireManualWritePort() : this.rawProvisioningTransport;
    const info = decodeBlinkerConfigInfo(await raw.request(
      BLINKER_CONFIG_ENDPOINT, encodeBlinkerConfigInfoRequest()));
    this.checkAccount(expected);
    this.selectedDevice = connected;
    this.phase = 'provisioning';
    return { owner, info };
  }

  private currentAccount(): ProvisionAccountContext {
    if (!this.current(this.generation)) throw new ProvisioningNotice('配网页面已关闭');
    if (this.accountContext) {
      if (this.accountContext.authority !== API.BASE_URL) throw new ProvisioningNotice('配网服务已变化，请重新进入页面');
      assertDeviceV2AccountContext(this.dataService, this.accountContext);
    }
    if (!this.accountContext || this.accountContext.generation !== this.generation) {
      this.accountContext = { ...captureDeviceV2AccountContext(this.dataService, API.BASE_URL), generation: this.generation };
    }
    assertDeviceV2AccountContext(this.dataService, this.accountContext);
    return this.accountContext;
  }

  private checkAccount(expected: ProvisionAccountContext): void {
    if (!this.visibility.active.value) throw new ProvisioningNotice('配网事务已进入后台');
    this.checkAccountContext(expected);
  }

  private checkAccountContext(expected: ProvisionAccountContext): void {
    if (this.destroyed || !this.viewActive || this.generation !== expected.generation
      || this.accountContext !== expected || expected.authority !== API.BASE_URL) throw new ProvisioningNotice('配网事务已结束');
    assertDeviceV2AccountContext(this.dataService, expected);
  }

  private captureHandoff(): SuspendedSoftApHandoff | undefined {
    if (this.readOnlySoftAp || this.result?.success || !this.accountContext || this.softApNetworkUnconfirmed) return;
    const checkpoint = this.softApStages?.captureHandoff();
    if (!checkpoint) return;
    try { this.checkAccountContext(this.accountContext); } catch { return; }
    const { authority, accountId, sessionEpoch } = this.accountContext;
    const identity = this.reconfigureContext ?? this.confirmedIdentityContext;
    return Object.freeze({ checkpoint, account: Object.freeze({ authority, accountId, sessionEpoch }),
      ...(identity ? { identity: Object.freeze({ logicalDeviceId: identity.logicalDeviceId,
        credentialVersion: identity.credentialVersion, locator: identity.locator }) } : {}) });
  }

  private assertHandoffContext(): void {
    const saved = this.suspendedHandoff;
    if (!saved) return;
    assertDeviceV2AccountContext(this.dataService, saved.account);
    if (saved.account.authority !== API.BASE_URL) throw new Error('WIFIPROV_HANDOFF_ACCOUNT_CHANGED');
    const identity = this.reconfigureContext ?? this.confirmedIdentityContext;
    if (saved.identity && (!identity || saved.identity.logicalDeviceId !== identity.logicalDeviceId
      || saved.identity.credentialVersion !== identity.credentialVersion || saved.identity.locator !== identity.locator)) {
      throw new Error('WIFIPROV_HANDOFF_CAS_CHANGED');
    }
  }

  private verifyHandoff(info: BlinkerConfigInfo): void {
    if (!this.suspendedHandoff) return;
    try {
      this.assertHandoffContext();
      this.checkAccount(this.currentAccount());
      consumeWiFiProvSoftApHandoff(this.suspendedHandoff.checkpoint, isolatedWiFiProvOwner(this.selectedDevice), info);
      this.suspendedHandoff = undefined;
    } catch (error) {
      this.softApStages?.cancel();
      void this.releasePlugin().catch(() => { this.closeFailed = true; });
      throw error;
    }
  }

  private enterSoftApLocal(): WiFiProvCloudLease {
    if (this.softApCloudLease || this.provisioningOwnedElsewhere) throw new Error('WIFIPROV_OPERATION_BUSY');
    this.softApIsolatedOwner = undefined;
    return this.softApCloudLease = wiFiProvCloudBoundary.enter();
  }

  private rememberSoftApOwner(lease: WiFiProvCloudLease, device: ProvisioningDevice): void {
    // A late create may supply cleanup correlation, never new UI/account work.
    if (this.softApCloudLease !== lease) return;
    try { this.softApIsolatedOwner = isolatedWiFiProvOwner(device); }
    catch { this.softApNetworkUnconfirmed = true; }
  }

  private retryableCloseError(pending: CompletionClose, error: unknown): boolean {
    const code = (error as { code?: unknown } | null)?.code;
    return code === (pending.cleared ? 'WIFIPROV_NETWORK_STATE_UNCONFIRMED' : 'WIFIPROV_CLOSE_UNCONFIRMED');
  }

  private async retireSoftApLocal(pending?: CompletionClose): Promise<void> {
    const lease = this.softApCloudLease;
    if (!lease) {
      if (pending || this.provisioningOwnedElsewhere) throw new Error('WIFIPROV_CLOUD_BOUNDARY_BUSY');
      await WiFiProv.clearState(); return;
    }
    const owner = this.softApIsolatedOwner;
    const assertOwner = () => {
      if (!owner || this.softApCloudLease !== lease || this.softApIsolatedOwner !== owner
        || (pending && (pending.owner !== owner || pending.lease !== lease))) throw new Error('WIFIPROV_CLOSE_UNCONFIRMED');
    };
    await lease.retire(async () => {
      if (pending) assertOwner();
      // Once native has confirmed death, only re-read the sticky process marker.
      if (!pending?.cleared) await WiFiProv.clearState();
      assertOwner();
      if (pending) pending.cleared = true;
      // An isolated worker's death cannot erase an older main-process hazard.
      // Cleanup uses its own bounded read; a cancelled UI signal is not proof.
      const attempted = await readWiFiProvSoftApAttempt(WiFiProv, new AbortController().signal);
      assertOwner();
      this.softApNetworkUnconfirmed = this.softApNetworkUnconfirmed || attempted;
      if (this.softApNetworkUnconfirmed) assertWiFiProvCloudTransport('softap');
    });
    if (this.softApCloudLease === lease) {
      this.softApCloudLease = undefined; this.softApIsolatedOwner = undefined;
    }
  }

  private async accountStep<T>(work: () => Promise<T>): Promise<T> {
    const expected = this.currentAccount();
    const value = await work();
    this.checkAccount(expected);
    return value;
  }

  private async assertProvisioningCloudNetwork(signal = this.cloudNetworkAbort.signal): Promise<void> {
    if (this.softApNetworkUnconfirmed) assertWiFiProvCloudTransport('softap');
    if (Capacitor.getPlatform() === 'android') {
      const attempted = await readWiFiProvSoftApAttempt(WiFiProv, signal);
      // A clear read cannot overwrite a local mark raised while awaiting native.
      this.softApNetworkUnconfirmed = this.softApNetworkUnconfirmed || attempted;
    }
    if (this.softApNetworkUnconfirmed) assertWiFiProvCloudTransport('softap');
  }

  private async assertSoftApHandoffCloudNetwork(signal: AbortSignal, check: () => void): Promise<void> {
    const controller = new AbortController();
    const abort = () => controller.abort();
    const deadline = setTimeout(abort, WIFI_PROV_COMPLETION_WINDOW_MS);
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    try {
      await this.assertCloudNetworkAfterClose(controller.signal, check, 'softap');
    } catch (error) {
      if (controller.signal.aborted && !signal.aborted) {
        check();
        throw new ProvisioningNotice('等待手机网络恢复超时，请切回可上网的网络后手动重新开始，不会自动重发配置。');
      }
      throw error;
    } finally {
      clearTimeout(deadline);
      signal.removeEventListener('abort', abort);
    }
  }

  private async assertCloudNetworkAfterClose(
    signal: AbortSignal, check: () => void, transport = this.transport,
  ): Promise<void> {
    await this.assertProvisioningCloudNetwork(signal);
    check();
    if (Capacitor.getPlatform() === 'android' && transport === 'softap') {
      // Display only. The existing WebView wait, owner checks and deadline
      // still govern this operation. An older wait cannot clear a newer hint.
      if (typeof navigator !== 'undefined' && navigator.onLine === false) this.phoneNetworkWait.set(signal);
      try { await waitForWiFiProvWebNetwork(signal, check); }
      finally { if (this.phoneNetworkWait() === signal) this.phoneNetworkWait.set(undefined); }
      check();
      await this.assertProvisioningCloudNetwork(signal);
    }
  }

  private managementPort(transport: WiFiProvTransport | undefined): WiFiProvManagement {
    assertProvisioningWritable(this.readOnlySoftAp);
    const expected = this.currentAccount();
    const stages = transport === 'softap' ? this.softApStages : undefined;
    return protectedWiFiProvManagement(this.deviceManagement, transport, () => {
      this.checkAccount(expected);
      if (this.softApNetworkUnconfirmed) assertWiFiProvCloudTransport('softap');
    },
      () => this.assertProvisioningCloudNetwork(), stages ? work => stages.cloud(work) : undefined,
      (id, context) => invalidateKnownCredentialRoot(this.controllerCredentials, id,
        () => this.checkAccount(expected), context));
  }

  private adminCoordinator(management: WiFiProvManagement): WiFiProvAdmin {
    const expected = this.currentAccount();
    return new WiFiProvAdmin(this.controllerCredentials, management,
      this.provisioningTransport, () => this.checkAccount(expected));
  }

  private async installBlinkerIdentity(blinkerInputError = ''): Promise<void> {
    if (this.usesRekeyPilot) throw Error('WIFIPROV_REKEY_REQUIRES_PROTECTED_FLOW');
    assertProvisioningWritable(this.readOnlySoftAp);
    if (this.reconfigureTarget !== null && !this.reconfigureReady) {
      throw new ProvisioningNotice('请先读取原设备的重新配网上下文');
    }
    const transport = this.selectedDevice?.transport;
    const management = this.managementPort(transport);
    const info = decodeBlinkerConfigInfo(await this.accountStep(() => this.provisioningTransport.request(
      BLINKER_CONFIG_ENDPOINT,
      encodeBlinkerConfigInfoRequest(),
    )));
    this.verifyHandoff(info); // Fresh public context before any identity API/intent/write.
    if (this.selectedDevice) this.blinkerSessions.add(this.selectedDevice);
    if (blinkerInputError) throw new ProvisioningNotice(blinkerInputError);
    if (this.allocationStore.sealedInstallationsAvailable && getServiceRegion() === 'Development') {
      const pending = await this.accountStep(() => this.allocationStore.loadSealedInstallation(info.deviceInstanceId, 'Development'));
      if (pending && pending.phase !== 'wifi-confirmed') {
        this.sealedInstallingGeneration = this.generation;
        throw Error('WIFIPROV_SEALED_INSTALLATION_PENDING');
      }
    }
    if (this.originalAdmin) {
      const selected = this.selectedDevice, account = this.currentAccount(), expected = this.reconfigureContext;
      if (!expected) throw Error('ORIGINAL_ADMIN_MISMATCH');
      const current = () => {
        this.checkAccount(account);
        if (this.reconfigureContext !== expected || this.reconfigureTarget !== expected.logicalDeviceId
          || !this.canOperate || !selected?.connected || selected !== this.selectedDevice
          || selected.transport !== 'ble' || selected.security !== 1 || this.softApNetworkUnconfirmed) {
          throw Error('ORIGINAL_ADMIN_MISMATCH');
        }
      };
      current();
      readWiFiProvPoP(this.provisioningPoP, true);
      this.statusMessage = '正在核对原设备和蓝牙管理权限…';
      await installOriginalAdmin(expected, info, { service: this.deviceManagement, store: this.controllerCredentials,
        allocations: this.allocationStore, transport: this.provisioningTransport, current,
        network: () => this.assertProvisioningCloudNetwork() });
      current();
      this.rememberIdentity({ ...expected, accessEpoch: 1 }, info);
      return;
    }
    if (this.sealedFirstInstallReady && transport === 'ble' && !this.allocation) {
      await this.installSealedIdentity(info, management);
      return;
    }
    if (info.hasAccessState && !info.hasDeviceKey) throw this.cloudRegistrationCapabilityRequired();
    let allocation = this.allocation;
    if (allocation && !sameBytes(allocation.deviceInstanceId, info.deviceInstanceId)) {
      throw new ProvisioningNotice('当前配网事务属于另一台设备，请重新开始');
    }
    const isolatedSoftApReconfiguration = transport === 'softap' && !!this.softApStages
      && (this.selectedSoftApMode === 'sdk-managed' || this.wifiReconfigureSoftAp);
    if ((transport === 'ble' || isolatedSoftApReconfiguration) && this.reconfigureTarget !== null && this.reconfigureContext
      && info.supportsAccessBootstrap && info.hasDeviceKey && info.hasAccessState
      && (!allocation || allocation.networkOnlyReconfiguration)) {
      // Network-only: never resume CREATE/Bootstrap or retrieve a DeviceKey.
      const expected = allocationContext(this.reconfigureContext);
      if (isolatedSoftApReconfiguration) await this.accountStep(() => this.softApStages!.prepareCloud());
      else await this.accountStep(() => this.assertProvisioningCloudNetwork());
      const resolution = await this.accountStep(() => management.resolveDeviceInstanceV2(info.deviceInstanceId, 'cloud'));
      const resolved = resolution.data.device;
      let name: string;
      if (resolved && sameAllocationContext(expected, allocationContext(resolved))) {
        name = resolved.name;
      } else if (resolved === null && resolution.status === 200 && resolution.data.wifiProvPending === 'wifi'
        && resolution.data.wifiProvCreate === 'instance-v1' && expected.credentialVersion === 1 && info.accessEpoch === 1) {
        // Before the first Cloud session the pending hint carries no identity.
        // Require this phone's bound journal AND its acknowledged WiFiProv Admin.
        const first = await this.accountStep(() => this.allocationStore.load(info.deviceInstanceId));
        if (first?.wifiProvCreate !== 'instance-v1' || !first.context || first.wifiUnknown !== undefined
          || !sameAllocationContext(expected, allocationContext(first.context))) {
          throw new ProvisioningNotice('首次配网尚未确认，请用原手机和原账号核对原设备，勿重复添加。');
        }
        const ble = await this.accountStep(() => management.resolveDeviceInstanceV2(info.deviceInstanceId, 'ble_direct'));
        if (ble.status !== 200 || ble.data.device !== null) throw new ProvisioningNotice('设备已有蓝牙接入记录，请先核对原设备。');
        name = first.name;
      } else {
        throw new ProvisioningNotice('扫描到的设备不是当前重新配网的原设备');
      }
      const identity = await this.adminCoordinator(management).inspectExistingNetwork(expected, info,
        resolved === null ? 'first-install' : 'resolved');
      this.rememberIdentity(identity, info);
      this.allocation!.networkOnlyReconfiguration = true;
      this.blinkerDeviceName = name;
      return;
    }
    if (allocation?.deviceKey === '') {
      if (!info.hasDeviceKey || (allocation.preserveAccess
        && (!info.hasAccessState || allocation.accessEpoch !== info.accessEpoch))) {
        throw new ProvisioningNotice('设备接入根已变化，请停止当前配网事务');
      }
      return; // Confirmed identity: retry WiFi only, never Bootstrap again.
    }
    const isolatedAccess = transport === 'softap' && !!this.softApStages && info.supportsAccessBootstrap;
    if (isolatedAccess) {
      if (allocation) throw Object.assign(Error('WIFIPROV_IDENTITY_UNCONFIRMED'), { code: 'WIFIPROV_IDENTITY_UNCONFIRMED' });
      if (!info.hasAccessState && this.reconfigureContext) throw new Error('WIFIPROV_DEVICE_CONTEXT_CHANGED');
      const account = this.currentAccount();
      await assertWiFiProvWritePreflight(info, this.allocationStore, this.controllerCredentials,
        () => this.checkAccount(account));
    }
    // Reject before preparing any local Admin/rotation intent, not just before
    // HTTP. The confirmed-identity WiFi-only fast path above needs no Cloud.
    if (transport === 'softap' && this.softApStages) {
      await this.accountStep(() => this.softApStages!.prepareCloud());
    } else {
      await this.accountStep(() => this.assertProvisioningCloudNetwork());
      assertWiFiProvCloudTransport(transport);
    }
    const admin = this.adminCoordinator(management);
    if (!allocation && this.reconfigureContext && !info.hasDeviceKey && !info.hasAccessState) {
      // A reset board can still have a Cloud association. Check it before
      // resuming a checkpoint or preparing a rotation for the selected card.
      const original = this.reconfigureContext.logicalDeviceId;
      const cloud = await this.accountStep(() => management.resolveDeviceInstanceV2(info.deviceInstanceId, 'cloud'));
      if (cloud.data.device === null) {
        const ble = await this.accountStep(() => management.resolveDeviceInstanceV2(info.deviceInstanceId, 'ble_direct'));
        if (ble.data.device !== null) throw this.cloudRegistrationCapabilityRequired();
      } else if (cloud.data.device.logicalDeviceId !== original) {
        throw new ProvisioningNotice('扫描到的设备不是当前重新配网的原设备');
      }
    }
    if (isolatedAccess && !allocation && info.hasAccessState) {
      // Do not use resume(): a pending checkpoint can replay registration,
      // rotation or Bootstrap. This check has no device or Cloud write effect.
      const resolved = (await this.accountStep(() => management.resolveDeviceInstanceV2(info.deviceInstanceId, 'cloud'))).data.device;
      if (!resolved) throw new Error('WIFIPROV_ADMIN_CREDENTIAL_REQUIRED');
      const context = allocationContext(resolved);
      const expected = this.reconfigureContext ?? this.confirmedIdentityContext;
      if (expected && !sameAllocationContext(expected, context)) throw new Error('WIFIPROV_KEY_CONTEXT_CHANGED');
      this.rememberIdentity(await admin.inspectExisting(context, info), info);
      return;
    }
    if (!isolatedAccess && !allocation && !this.reconfiguring) {
      const expected = this.currentAccount();
      await new WiFiProvRetirement(this.allocationStore, this.controllerCredentials,
        management, () => this.checkAccount(expected)).recoverRemoved(info, async () => {
        const alert = await this.alertController.create({ header: '原设备已移除',
          message: '服务器已确认原设备被移除，当前设备接入信息也已重置。是否清理本机对应配网记录并重新添加？不会恢复旧设备或旧权限。',
          buttons: [{ text: '取消', role: 'cancel' }, { text: '清理并重新添加', role: 'confirm' }] });
        await alert.present();
        return (await alert.onDidDismiss()).role === 'confirm';
      });
    }
    if (!isolatedAccess && !allocation && info.supportsAccessBootstrap) {
      let checkpointId = this.reconfigureContext?.logicalDeviceId;
      const pendingId = (await this.accountStep(() => this.allocationStore.load(info.deviceInstanceId)))?.context?.logicalDeviceId;
      if (pendingId && checkpointId && pendingId !== checkpointId) throw new Error('WIFIPROV_ALLOCATION_CONFLICT');
      if (!checkpointId && info.hasAccessState) {
        // One physical instance may have retired test/reset identities. A live
        // root belongs to the current account-resolved device, not the first
        // cached WiFiProv record sharing its instance. Empty-root pending
        // recovery and explicit reconfiguration retain their original fences.
        const resolved = (await this.accountStep(() => management.resolveDeviceInstanceV2(
          info.deviceInstanceId, 'cloud',
        ))).data.device;
        // Bootstrap can precede the first cloud session/instance association.
        // A complete installed root may use the coordinator's unique native checkpoint;
        // lookup failures, ambiguous records and root/context mismatches still fail closed.
        if (!resolved && !info.hasDeviceKey) {
          throw new ProvisioningNotice('设备已有接入身份，但当前账号没有对应记录；请恢复原账号或重置设备');
        }
        if (resolved && pendingId && resolved.logicalDeviceId !== pendingId) throw new Error('WIFIPROV_ALLOCATION_CONFLICT');
        checkpointId = resolved?.logicalDeviceId ?? pendingId;
      }
      checkpointId ??= pendingId;
      const recovered = await admin.resume(info, checkpointId);
      if (recovered) {
        this.rememberIdentity(recovered, info);
        return;
      }
      if (info.hasAccessState && !checkpointId) {
        throw new ProvisioningNotice('设备已有接入身份，但当前账号没有对应记录；请恢复原账号或重置设备');
      }
    }
    if (!allocation && this.reconfiguring && info.hasDeviceKey) {
      this.allocation = await this.resumeExistingIdentity(info, management);
      return;
    }
    if (!allocation) {
      if (info.hasAccessState) {
        if (this.reconfiguring) {
          throw new ProvisioningNotice(
            '设备接入权限仍存在但 DeviceKey 已清除；请完成接入重置后重试',
          );
        }
        throw this.cloudRegistrationCapabilityRequired();
      } else if (info.hasDeviceKey) {
        throw new ProvisioningNotice(this.reconfiguring
          ? '设备身份状态与重新配网上下文不一致，请返回设备页面重试'
          : '设备已有身份，请从原设备页面发起重新配网');
      } else {
        let createMode: WiFiProvCreateMode | undefined;
        if (!this.reconfigureContext) {
          const cloud = await this.accountStep(() => management.resolveDeviceInstanceV2(
            info.deviceInstanceId, 'cloud',
          ));
          const resolved = cloud.data.device;
          if (cloud.status === 200 && resolved === null && cloud.data.wifiProvCreate === 'instance-v1') {
            createMode = 'instance-v1';
            // Avoid recording a new attempt on a second phone. The original
            // phone can still reconcile its exact, persisted CREATE request.
            const warning = wiFiProvPendingMessage(cloud.data.wifiProvPending);
            if (warning && !await this.accountStep(() => this.allocationStore.load(info.deviceInstanceId))) {
              throw new ProvisioningNotice(warning);
            }
          }
          if (!resolved && (await this.accountStep(() => management.resolveDeviceInstanceV2(
            info.deviceInstanceId, 'ble_direct',
          ))).data.device) throw this.cloudRegistrationCapabilityRequired();
          if (isolatedAccess && resolved) throw new Error('WIFIPROV_DEVICE_CONTEXT_CHANGED');
          if (resolved) {
            const confirmed = await this.accountStep(() => this.confirmExistingDevice(resolved.name));
            if (!confirmed) throw new ProvisioningNotice('已取消覆盖原设备的重新配网');
            if (!resolved.credentialVersion || !resolved.locator) {
              throw new ProvisioningNotice('原设备尚无云凭据，请先通过原设备的 BLE 接入记录恢复');
            }
            this.reconfigureContext = {
              logicalDeviceId: resolved.logicalDeviceId,
              credentialVersion: resolved.credentialVersion,
              locator: resolved.locator,
            };
            this.blinkerDeviceName = resolved.name;
          }
        }
        if (this.reconfigureContext && info.supportsAccessBootstrap) {
          this.rememberIdentity(await admin.reconfigure(this.reconfigureContext, info), info);
          return;
        }
        const identity = this.reconfigureContext
          ? (await this.accountStep(() => management.rotateDeviceKeyV2(
              this.reconfigureContext!,
              this.rotationRequestId(),
            ))).data
          : await this.createDeviceIdentity(info.deviceInstanceId, management, isolatedAccess, createMode);
        this.confirmedIdentityContext = { logicalDeviceId: identity.logicalDeviceId,
          credentialVersion: identity.credentialVersion, locator: identity.locator };
        if (this.reconfigureContext) {
          this.reconfigureContext = {
            logicalDeviceId: identity.logicalDeviceId,
            credentialVersion: identity.credentialVersion,
            locator: identity.locator,
          };
        }
        const base = {
          logicalDeviceId: identity.logicalDeviceId,
          deviceKey: identity.deviceKey,
          deviceInstanceId: info.deviceInstanceId.slice(),
          accessEpoch: 1,
          preserveAccess: false as const,
        };
        allocation = info.supportsAccessBootstrap
          ? {
              ...base,
              directBootstrap: true,
              credentialVersion: identity.credentialVersion,
              locator: identity.locator,
            }
          : {
              ...base,
              credentialStored: true,
            };
        this.allocation = allocation;
      }
    }

    if (isBootstrapAllocation(allocation)) {
      await admin.install(allocation, info);
      this.allocation = { logicalDeviceId: allocation.logicalDeviceId, deviceKey: '',
        deviceInstanceId: allocation.deviceInstanceId, accessEpoch: allocation.accessEpoch,
        preserveAccess: true, credentialStored: true };
      return;
    }
    const configured = await this.accountStep(() => configureBlinkerAccess(
      this.provisioningTransport,
      allocation.deviceKey,
      undefined,
      info,
    ));
    // A Cloud-only product must not inherit old local Direct credentials.
    if (!allocation.preserveAccess && configured.operation === BlinkerConfigOperation.Install) {
      await this.accountStep(() => this.controllerCredentials.remove(allocation.logicalDeviceId));
    }
  }

  private async installSealedIdentity(info: BlinkerConfigInfo, management: WiFiProvManagement): Promise<void> {
    const selected = this.selectedDevice, account = this.currentAccount();
    const assertCurrent = () => {
      this.checkAccount(account);
      if (!this.sealedFirstInstallReady || this.selectedDevice !== selected || !selected?.connected || selected.transport !== 'ble'
        || selected.security !== 1) throw Error('WIFIPROV_SEALED_SETUP_CHANGED');
    };
    assertCurrent();
    readWiFiProvPoP(this.provisioningPoP, true);
    if (info.hasAccessState || info.hasDeviceKey || info.accessEpoch !== 0 || !info.supportsAccessBootstrap) {
      throw new ProvisioningNotice('设备已有身份或不支持首次接入，请从原设备页面继续。');
    }
    if (!this.allocationStore.sealedInstallationsAvailable) throw new ProvisioningNotice('当前 App 不支持安全首装记录，未发送配置。');
    await this.assertProvisioningCloudNetwork();
    assertCurrent();
    if (await this.allocationStore.load(info.deviceInstanceId)) throw new ProvisioningNotice('存在旧配网记录，请先核对原设备。');
    assertCurrent();
    const resolution = await management.resolveDeviceInstanceV2(info.deviceInstanceId, 'cloud');
    const cloud = resolution.data.device;
    if (resolution.status === 200 && cloud === null && resolution.data.wifiProvCreate === 'instance-v1') {
      const warning = wiFiProvPendingMessage(resolution.data.wifiProvPending);
      if (warning) throw new ProvisioningNotice(warning);
    }
    if (cloud || (await management.resolveDeviceInstanceV2(info.deviceInstanceId, 'ble_direct')).data.device) {
      throw new ProvisioningNotice('设备已有接入记录，请从原设备页面继续。');
    }
    this.sealedInstallingGeneration = this.generation;
    const guide = !this.reconfiguring ? prepareDeviceGuide(this.dataService) : undefined;
    const material = await createFreshSealed(info.deviceInstanceId, this.blinkerDeviceName, this.allocationStore, {
      createDeviceForWiFiProvInstallV2: (...args) => this.deviceManagement.createDeviceForWiFiProvInstallV2(...args),
    }, assertCurrent, 'Development', this.cloudNetworkAbort.signal);
    const pending = await this.allocationStore.loadSealedInstallation(info.deviceInstanceId, 'Development');
    assertCurrent();
    if (pending?.phase !== 'card-confirmed' || pending.requestId !== material.requestId
      || !pending.context || !sameAllocationContext(pending.context, allocationContext(material))) {
      throw Error('WIFIPROV_SEALED_INSTALLATION_CHANGED');
    }
    const instance = info.deviceInstanceId.slice(), requestId = pending.requestId;
    const admin = new WiFiProvAdmin(this.controllerCredentials, management, this.provisioningTransport, assertCurrent);
    await admin.install(material, info, () => this.allocationStore.markSealedBootstrapDispatched(instance, requestId, 'Development'));
    await this.allocationStore.markSealedBootstrapAccepted(instance, requestId, 'Development');
    assertCurrent();
    this.sealedInstall = { instance, requestId };
    this.bindDeviceGuide(guide, material.logicalDeviceId);
    this.rememberIdentity({ ...allocationContext(material), accessEpoch: 1 }, info);
  }

  private rememberIdentity(identity: WiFiProvIdentity, info: BlinkerConfigInfo): void {
    this.reconfigureContext = { logicalDeviceId: identity.logicalDeviceId,
      credentialVersion: identity.credentialVersion, locator: identity.locator };
    this.confirmedIdentityContext = { ...this.reconfigureContext };
    this.allocation = { logicalDeviceId: identity.logicalDeviceId, deviceKey: '',
      deviceInstanceId: info.deviceInstanceId.slice(), accessEpoch: identity.accessEpoch,
      preserveAccess: true, credentialStored: true };
  }

  private async resumeExistingIdentity(
    info: BlinkerConfigInfo, management: WiFiProvManagement,
  ): Promise<DeviceAllocation> {
    const expected = this.reconfigureContext!;
    const resolved = (await this.accountStep(() => management.resolveDeviceInstanceV2(
      info.deviceInstanceId, 'cloud',
    ))).data.device;
    if (!resolved
      || resolved.logicalDeviceId !== expected.logicalDeviceId
      || resolved.credentialVersion !== expected.credentialVersion
      || resolved.locator !== expected.locator) {
      throw new ProvisioningNotice('扫描到的设备不是当前重新配网的原设备');
    }

    if (info.hasAccessState) {
      const account = this.currentAccount();
      const credential = await this.controllerCredentials.load(expected.logicalDeviceId);
      if (!credential) {
        throw new ProvisioningNotice('本机缺少该设备的 BLE 控制凭据；请先恢复控制权或执行接入重置');
      }
      try {
        this.checkAccount(account);
        if (credential.state !== 'active'
          || !sameBytes(credential.deviceInstanceId, info.deviceInstanceId)
          || credential.accessEpoch !== info.accessEpoch) {
          throw new ProvisioningNotice('本机 BLE 控制凭据与设备身份不一致；请先恢复控制权或执行接入重置');
        }
      } finally {
        clearBleControllerCredentialSecrets(credential);
      }
    }

    this.blinkerDeviceName = resolved.name;
    const allocation = {
      logicalDeviceId: resolved.logicalDeviceId,
      deviceKey: '',
      deviceInstanceId: info.deviceInstanceId.slice(),
      accessEpoch: info.accessEpoch,
      credentialStored: true as const,
    };
    return info.hasAccessState
      ? { ...allocation, preserveAccess: true }
      : { ...allocation, preserveAccess: false };
  }

  private cloudRegistrationCapabilityRequired(): Error {
    return Object.assign(new ProvisioningNotice('新增 Wi-Fi 产品需要独立注册及任务存储校验，当前尚未支持；不会改写原 BLE 设备。'),
      { code: 'ACCESS_REGISTRATION_CAPABILITY_REQUIRED' });
  }

  private async createDeviceIdentity(instance: Uint8Array, management: WiFiProvManagement,
    freshOnly = false, mode?: WiFiProvCreateMode): Promise<DeviceKeyContext & { deviceKey: string }> {
    const expected = this.currentAccount();
    const guide = !this.reconfiguring ? prepareDeviceGuide(this.dataService) : undefined;
    this.confirmNewDeviceGuide = undefined;
    const stages = freshOnly ? this.softApStages : undefined;
    const check = () => {
      this.checkAccount(expected);
      if (!freshOnly) return;
      if (!stages || this.softApStages !== stages || stages.state !== 'cloud') throw new ProvisioningNotice('配网事务已结束');
      if (this.softApNetworkUnconfirmed) assertWiFiProvCloudTransport('softap');
    };
    const allocation = new WiFiProvAllocation(this.allocationStore, management, check, id => this.bindDeviceGuide(guide, id));
    if (!freshOnly) return allocation.create(instance, this.blinkerDeviceName, mode);
    if (!stages) throw Error('WIFIPROV_STAGE_INVALID');
    // Run the same Cloud checks as managementPort, but include prepareNew in
    // this one CREATE step. A second network wait after prepare could strand
    // a never-sent intent. Reveal still goes through its own guarded port.
    return allocation.createNew(instance, this.blinkerDeviceName, mode, work => stages.cloud(async () => {
      await this.assertProvisioningCloudNetwork();
      check();
      return work(this.deviceManagement);
    }));
  }

  // Keep only the public id and the pre-CREATE snapshot while waiting for
  // online confirmation. Allocation or Bootstrap alone cannot offer a guide.
  private bindDeviceGuide(guide: ((id: string) => void) | undefined, created: string): void {
    this.confirmNewDeviceGuide = guide && (confirmed => {
      if (confirmed !== created) return;
      this.confirmNewDeviceGuide = undefined;
      guide(confirmed);
    });
  }

  private rotationRequestId(): string {
    // Cloud-only rotation is separate from the durable first-allocation journal.
    this.rotationIdempotencyKey ||= `wifiprov-${hex(randomBytes(16))}`;
    return this.rotationIdempotencyKey;
  }

  private async confirmExistingDevice(name: string): Promise<boolean> {
    const alert = await this.alertController.create({
      header: '发现已添加的设备',
      message: `“${name}”已属于当前账号。继续会保留原控制页面并更新网络与接入凭据。`,
      buttons: [
        { text: '取消', role: 'cancel' },
        { text: '继续重新配置', role: 'confirm' },
      ],
    });
    await alert.present();
    return (await alert.onDidDismiss()).role === 'confirm';
  }

  private clearAllocation(): void {
    this.confirmNewDeviceGuide = undefined;
    this.cancelWiFiCloudRead();
    this.pendingWiFi = undefined;
    this.unknownWiFi = undefined;
    this.unknownRecoveries = []; this.unknownHintsAccount = undefined;
    this.sealedReadAbort?.abort(); this.sealedRecoveries = []; this.sealedHintsAccount = undefined;
    this.sealedRecoveryMessage = ''; this.sealedInstall = undefined;
    if (this.allocation) this.allocation.deviceKey = '';
    this.allocation = undefined;
    this.rotationIdempotencyKey = '';
    this.accountContext = undefined;
    this.confirmedIdentityContext = undefined;
    this.suspendedHandoff = undefined;
  }

  private get manualWritePort(): WiFiProvFirstInstallPort | WiFiProvWifiReconfigurePort | undefined {
    return this.wifiReconfigureSoftAp ? this.wifiReconfigurePort : this.firstInstallPort;
  }

  private requireManualWritePort(): WiFiProvFirstInstallPort | WiFiProvWifiReconfigurePort {
    if (!this.manualWritableSoftAp || !this.manualWritePort) throw new Error('WIFIPROV_MANUAL_WRITE_REQUIRED');
    return this.manualWritePort;
  }

  /** Explicit owner-only read; does not continue the failed stage coordinator. */
  async checkUnknownWiFiCloud(): Promise<void> {
    if (!this.canCheckWiFiCloud) return;
    const receipt = this.unknownWiFi!, generation = this.generation;
    const controller = new AbortController();
    this.wifiCloudAbort = controller;
    const diagnostic = this.completionDiagnosticSink(generation, receipt);
    this.wifiCloudState = 'checking';
    this.completion = wiFiProvCompletionResult('unknown', 'checking');
    let closeConfirmed = false;
    const check = () => {
      if (controller.signal.aborted || !this.current(generation) || this.unknownWiFi !== receipt
        || receipt.account.authority !== API.BASE_URL) throw new Error('WIFIPROV_OPERATION_CANCELLED');
      assertDeviceV2AccountContext(this.dataService, receipt.account);
      if (this.unknownAvailability(receipt) !== 'available') throw new Error('WIFIPROV_CHECKPOINT_EXPIRED');
      if (closeConfirmed && wiFiProvCloudBoundary.blocked) throw new Error('WIFIPROV_CLOUD_BOUNDARY_BUSY');
      if (!this.confirmedIdentityContext || !sameAllocationContext(this.confirmedIdentityContext, receipt.identity)) {
        throw new Error('WIFIPROV_KEY_CONTEXT_CHANGED');
      }
    };
    const deadline = setTimeout(() => controller.abort(), 15000);
    try {
      const result = await receipt.reader.read({ signal: controller.signal, assertCurrent: check,
        diagnostic,
        closeLocal: async () => {
          await this.releasePlugin();
          if (this.softApCloudLease || wiFiProvCloudBoundary.blocked) throw new Error('WIFIPROV_CLOSE_UNCONFIRMED');
          closeConfirmed = true;
        },
        assertCloud: () => this.assertCloudNetworkAfterClose(controller.signal, check),
        read: async (instance, expected, signal) => {
          if (receipt.recovery) await this.assertRecoveryRecord(receipt.recovery, signal);
          check();
          const result = await this.deviceManagement.readProvisioningCloudV2(instance, expected, signal);
          if (receipt.recovery) await this.assertRecoveryRecord(receipt.recovery, signal);
          check(); return result;
        },
      });
      check(); this.wifiCloudState = result;
      this.completion = wiFiProvCompletionResult('unknown', result);
      this.phase = result === 'online' ? 'success' : 'error';
      if (result === 'online') this.confirmNewDeviceGuide?.(receipt.identity.logicalDeviceId);
      this.progress = result === 'online' ? 100 : 90;
    } catch (error) {
      if (this.current(generation) && this.unknownWiFi === receipt && this.wifiCloudAbort === controller) {
        this.wifiCloudState = 'error';
        if (isUnknownRecoveryInvalid(error)) this.recoveryBlocked = true;
        this.completion = wiFiProvCompletionResult('unknown', this.recoveryBlocked ? 'blocked' : 'unavailable',
          this.recoveryBlocked ? 'context-changed' : controller.signal.aborted ? 'timeout' : 'read-error');
      }
    } finally {
      clearTimeout(deadline);
      if (this.wifiCloudAbort === controller) this.wifiCloudAbort = undefined;
      if (this.current(generation)) this.cdr.detectChanges();
    }
  }

  async openUnknownWiFiDevice(): Promise<void> {
    const receipt = this.unknownWiFi;
    if (!receipt || this.wifiCloudState !== 'online' || !this.canOpenCompletion) return;
    assertDeviceV2AccountContext(this.dataService, receipt.account);
    if (receipt.account.authority !== API.BASE_URL || !this.confirmedIdentityContext
      || !sameAllocationContext(this.confirmedIdentityContext, receipt.identity)) return;
    // User navigation only: no Direct handoff, journal completion or provisioning retry.
    this.completionOpening = true;
    this.completionActionMessage = '';
    const generation = this.generation;
    try {
      if (await this.navController.navigateRoot(`/device/${encodeURIComponent(receipt.identity.logicalDeviceId)}`) === false) {
        throw Error('WIFIPROV_DEVICE_NAVIGATION_FAILED');
      }
    } catch {
      if (this.current(generation) && this.unknownWiFi === receipt) {
        this.completionActionMessage = '设备已上线，暂无法打开设备页面，请稍后从设备列表进入。';
      }
    }
    finally { this.completionOpening = false; if (this.current(this.generation)) this.cdr.detectChanges(); }
  }

  private cancelWiFiCloudRead(): void {
    this.wifiCloudAbort?.abort(); this.wifiCloudAbort = undefined;
    this.wifiCloudState = 'idle';
  }

  private retainUnknownWiFi(): void {
    // retire()/generation changes must not erase evidence of an already invoked
    // WiFi call. Before invocation, Bootstrap alone cannot create this receipt.
    if (!this.unknownWiFi && this.pendingWiFi) {
      this.unknownWiFi = this.pendingWiFi;
      this.wifiCloudState = 'idle';
      this.recoveryBlocked = false;
      if (!this.completion) this.completion = wiFiProvCompletionResult('unknown', 'unconfirmed', 'cancelled');
      // Only the existing typed first-install allocation can carry this durable
      // checkpoint. BLE/legacy attempts stay in memory; never invent a journal.
      if (this.firstInstallPort?.submittedWiFi) this.persistUnknownWiFi(this.pendingWiFi);
    }
  }

  private unknownAvailability(receipt: WiFiProvUnknownWiFiReceipt): 'available' | 'expired' | 'clock-invalid' {
    return wiFiProvUnknownAvailability(createWiFiProvUnknownCheckpoint(receipt.attemptedAt), Date.now());
  }

  /** Save only a real UNKNOWN, not an allocation/Bootstrap or pre-submit intent. */
  private persistUnknownWiFi(receipt: UnknownWiFiReceipt): void {
    this.wifiCheckpointState = 'saving';
    const controller = new AbortController(), deadline = setTimeout(() => controller.abort(), 5000);
    const task: Promise<void> = (async () => {
      assertDeviceV2AccountContext(this.dataService, receipt.account);
      if (receipt.account.authority !== API.BASE_URL) throw Error('WIFIPROV_CHECKPOINT_NOT_CURRENT');
      const saved = await unknownLocalStep(controller.signal,
        () => this.allocationStore.saveUnknown(receipt.deviceInstanceId, receipt.identity, receipt.attemptedAt));
      assertDeviceV2AccountContext(this.dataService, receipt.account);
      receipt.recovery = saved;
      if (this.unknownWiFi === receipt) {
        this.wifiCheckpointState = 'saved'; this.unknownHintsAccount = receipt.account;
        this.unknownRecoveries = [...this.unknownRecoveries.filter(entry => entry.requestId !== saved.requestId), saved];
      }
    })().catch(() => {
      // A lost storage terminal is not permission to resend or retry saving.
      if (this.unknownWiFi === receipt) this.wifiCheckpointState = 'unconfirmed';
    }).finally(() => {
      clearTimeout(deadline);
      if (this.checkpointSaving === task) this.checkpointSaving = undefined;
      if (this.current(this.generation)) this.cdr.detectChanges();
    });
    this.checkpointSaving = task;
  }

  private async loadUnknownRecoveries(): Promise<void> {
    if (!this.nativeSupported || typeof this.allocationStore.listUnknown !== 'function') return;
    const generation = this.generation, authority = API.BASE_URL, controller = new AbortController();
    this.unknownHintsAbort = controller; this.unknownRecoveryLoading = true; this.unknownRecoveryError = '';
    const deadline = setTimeout(() => controller.abort(), 15000);
    const check = (account: DeviceV2AccountContext) => {
      if (!this.current(generation) || controller.signal.aborted || authority !== API.BASE_URL) throw Error('WIFIPROV_OPERATION_CANCELLED');
      assertDeviceV2AccountContext(this.dataService, account);
    };
    try {
      const account = await waitForWiFiProvAccount(this.dataService, authority, controller.signal);
      check(account); this.unknownHintsAccount = account;
      const entries = await unknownLocalStep(controller.signal, () => this.allocationStore.listUnknown());
      check(account); this.unknownRecoveries = entries;
    } catch {
      if (this.current(generation)) this.unknownRecoveryError = '暂无法读取配网核对记录；可手动重新读取。';
    } finally {
      clearTimeout(deadline);
      if (this.unknownHintsAbort === controller) this.unknownHintsAbort = undefined;
      this.unknownRecoveryLoading = false;
      if (this.current(generation)) this.cdr.detectChanges();
    }
  }

  private async loadSealedRecoveries(): Promise<void> {
    if (!this.allocationStore.sealedInstallationsAvailable || getServiceRegion() !== 'Development' || this.sealedReadAbort) return;
    const generation = this.generation, stop = new AbortController();
    this.sealedReadAbort = stop;
    const deadline = setTimeout(() => stop.abort(), 5000);
    try {
      const account = await waitForWiFiProvAccount(this.dataService, API.BASE_URL, stop.signal);
      const entries = await unknownLocalStep(stop.signal, () => this.allocationStore.listSealedInstallations('Development'));
      if (this.current(generation) && !stop.signal.aborted && getServiceRegion() === 'Development') {
        assertDeviceV2AccountContext(this.dataService, account);
        this.sealedHintsAccount = account;
        this.sealedRecoveries = entries;
      }
    } catch {
      if (this.current(generation) && !stop.signal.aborted) this.sealedRecoveryMessage = '暂无法读取本机接入记录；可离开后重新进入。';
    } finally {
      clearTimeout(deadline);
      if (this.sealedReadAbort === stop) this.sealedReadAbort = undefined;
      if (this.current(generation)) this.cdr.detectChanges();
    }
  }

  canReconcileSealed(entry: WiFiProvSealedInstallation): boolean {
    return !!entry.recipientPublicKey && !!this.sealedHintsAccount && this.sealedRecoveries.includes(entry)
      && !this.sessionReady && !this.isScanning && !this.operationBusy && !this.sealedReadAbort && !this.closeFailed
      && !this.pluginRelease && !wiFiProvCloudBoundary.blocked && this.current(this.generation) && getServiceRegion() === 'Development';
  }

  async checkSealedInstallation(entry: WiFiProvSealedInstallation): Promise<void> {
    const account = this.sealedHintsAccount;
    if (!account || !this.canReconcileSealed(entry)) return;
    const generation = this.generation, stop = new AbortController();
    this.sealedReadAbort = stop; this.recoveryBusy = true; this.sealedRecoveryMessage = '正在核对原设备卡…';
    const deadline = setTimeout(() => stop.abort(), 10000);
    const assertCurrent = () => {
      if (!this.current(generation) || stop.signal.aborted || getServiceRegion() !== 'Development' || wiFiProvCloudBoundary.blocked)
        throw Error('WIFIPROV_OPERATION_CANCELLED');
      assertDeviceV2AccountContext(this.dataService, account);
    };
    try {
      assertCurrent();
      await this.assertProvisioningCloudNetwork(stop.signal);
      const result = await reconcileSealedInstallation(entry, this.allocationStore, this.deviceManagement, assertCurrent, 'Development', stop.signal);
      assertCurrent();
      this.sealedRecoveryMessage = result.state === 'created' ? '原设备卡已创建。此结果不确认设备安装或联网，不会重发配置。'
        : result.state === 'unavailable' ? '原设备卡已变更或不可用，不会重复创建。'
          : result.state === 'not-dispatched' ? '创建请求未发出。原记录保留。'
            : '暂未查到原创建结果，不代表未创建；不会重发。';
    } catch {
      if (this.current(generation)) this.sealedRecoveryMessage = '暂无法核对原设备卡；可手动再查，不会重发配置。';
    } finally {
      clearTimeout(deadline);
      if (this.sealedReadAbort === stop) this.sealedReadAbort = undefined;
      this.recoveryBusy = false;
      if (this.current(generation)) this.cdr.detectChanges();
    }
  }

  async reloadUnknownRecoveries(): Promise<void> {
    if (!this.current(this.generation) || this.operationBusy || this.unknownWiFi || this.sessionReady) return;
    await this.loadUnknownRecoveries(); // Explicit local read only, never Cloud.
    if (this.current(this.generation)) await this.loadSealedRecoveries();
  }

  canRecoverUnknown(entry: WiFiProvUnknownRecovery): boolean {
    // Recovery takes over the result and closes the plugin. A foreground
    // return can drop the selected device without retiring the current receipt.
    return this.current(this.generation) && !this.operationBusy && !this.sessionReady && !this.isScanning
      && !this.completion && !this.unknownWiFi && this.unknownRecoveries.includes(entry)
      && wiFiProvUnknownAvailability(entry.checkpoint, Date.now()) === 'available';
  }

  unknownRecoveryMessage(entry: WiFiProvUnknownRecovery): string {
    const availability = wiFiProvUnknownAvailability(entry.checkpoint, Date.now());
    return availability === 'expired' ? '核对记录已过期（24小时），不会继续查询。'
      : availability === 'clock-invalid' ? '手机时间异常，核对已暂停。' : '上次 Wi-Fi 配置回执未知，仅核对云状态。';
  }

  async recoverUnknownWiFi(entry: WiFiProvUnknownRecovery): Promise<void> {
    if (!this.canRecoverUnknown(entry) || !this.unknownHintsAccount) return;
    const account = this.unknownHintsAccount;
    try {
      assertDeviceV2AccountContext(this.dataService, account);
      if (account.authority !== API.BASE_URL) throw Error('WIFIPROV_CHECKPOINT_NOT_CURRENT');
      const checkpoint = { identity: allocationContext(entry.context), deviceInstanceId: entry.deviceInstanceId.slice(),
        attemptedAt: entry.checkpoint.attemptedAt };
      this.confirmedIdentityContext = checkpoint.identity;
      this.confirmNewDeviceGuide = undefined;
      this.unknownWiFi = { ...checkpoint, account: { ...account }, reader: new WiFiProvCloudReconciliation(checkpoint), recovery: entry };
      this.completion = wiFiProvCompletionResult('unknown', 'unconfirmed');
      this.wifiCheckpointState = 'saved'; this.recoveryBlocked = false;
      this.phase = 'error'; this.statusMessage = '原 Wi-Fi 配置回执未知';
      await this.checkUnknownWiFiCloud(); // The user selected this exact entry, not page initialization.
    } catch {
      this.unknownRecoveryError = '账号或配网记录已变化，请重新进入页面核对。';
    }
  }

  async dismissUnknownRecovery(entry: WiFiProvUnknownRecovery): Promise<void> {
    if (!this.current(this.generation) || this.operationBusy || this.wifiCloudState === 'checking'
      || !this.unknownRecoveries.includes(entry) || !this.unknownHintsAccount) return;
    const generation = this.generation, account = this.unknownHintsAccount;
    this.recoveryBusy = true;
    const controller = new AbortController(), deadline = setTimeout(() => controller.abort(), 5000);
    try {
      assertDeviceV2AccountContext(this.dataService, account);
      await unknownLocalStep(controller.signal, () => this.allocationStore.clearUnknown(entry));
      assertDeviceV2AccountContext(this.dataService, account);
      if (!this.current(generation)) return;
      this.unknownRecoveries = this.unknownRecoveries.filter(value => value !== entry);
      if (this.unknownWiFi?.recovery === entry) {
        this.cancelWiFiCloudRead(); this.unknownWiFi = undefined; this.recoveryBlocked = false;
        this.completionAttempt = undefined; this.completion = undefined;
        this.setError('核对提示已移除；原授权和请求记录保留。');
      }
    } catch {
      if (this.current(generation)) this.unknownRecoveryError = '恢复提示清理未确认，记录保留；不会自动重试。';
    } finally {
      clearTimeout(deadline); this.recoveryBusy = false;
      if (this.current(generation)) this.cdr.detectChanges();
    }
  }

  private async assertRecoveryRecord(entry: WiFiProvUnknownRecovery, signal: AbortSignal): Promise<void> {
    const record = await unknownLocalStep(signal, () => this.allocationStore.load(entry.deviceInstanceId));
    if (!record?.context || record.requestId !== entry.requestId || !sameAllocationContext(record.context, entry.context)
      || record.wifiUnknown?.attemptedAt !== entry.checkpoint.attemptedAt
      || record.wifiUnknown?.expiresAt !== entry.checkpoint.expiresAt) {
      throw Object.assign(Error('WIFIPROV_CHECKPOINT_NOT_CURRENT'), { code: 'WIFIPROV_CHECKPOINT_NOT_CURRENT' });
    }
  }

  private clearProvisioningPoP(): void {
    this.provisioningPoP = ''; this.provisioningPoPVisible = false; this.provisioningPoPError = '';
    if (this.softApSpec?.softApPurpose || this.softApSpec?.pop !== undefined) this.softApSpec = undefined;
  }

  private async loadReconfigureContext(): Promise<boolean> {
    if (this.reconfigureTarget === null) return true;
    const generation = this.generation, authority = API.BASE_URL;
    if (!this.current(generation)) return false;
    this.reconfigureReady = false;
    this.phase = 'context';
    this.statusMessage = '正在读取原设备的重新配网上下文…';
    const controller = new AbortController();
    this.reconfigureAbort = controller;
    // One deadline includes initial account restoration and the single GET.
    const deadline = setTimeout(() => controller.abort(), 15000);
    try {
      await this.assertProvisioningCloudNetwork(controller.signal);
      logicalDevicePeerId(this.reconfigureTarget);
      const restored = await waitForWiFiProvAccount(this.dataService, authority, controller.signal);
      if (controller.signal.aborted) throw new ProvisioningNotice('配网读取已取消');
      if (!this.current(generation) || authority !== API.BASE_URL) throw new ProvisioningNotice('配网读取已失效');
      assertDeviceV2AccountContext(this.dataService, restored);
      const account = this.currentAccount();
      await this.assertProvisioningCloudNetwork(controller.signal);
      this.checkAccount(account);
      if (this.originalAdmin && !canOfferOriginalAdmin(this.dataService, this.reconfigureTarget)) {
        throw new ProvisioningNotice('请从当前账号已开通试点的原设备卡进入。');
      }
      if (controller.signal.aborted) throw new ProvisioningNotice('配网读取已取消');
      const context = await this.deviceManagement.readDeviceContextV2(this.reconfigureTarget, controller.signal)
        .catch((error: unknown) => {
          const status = error instanceof GatewayHttpError ? error.httpStatus : (error as { status?: number } | null)?.status;
          // Losing Internet on the AP still allows local reads. An explicit
          // rejection of this card retires that shortcut until a matching GET.
          if (!controller.signal.aborted && this.current(generation)
            && (status === 403 || status === 404 || (error instanceof Error && error.message === 'DEVICE_V2_CONTEXT_RESPONSE_INVALID'))) {
            this.reconfigureContextRejected = true;
          }
          throw new ProvisioningNotice(status === 0
            ? '暂时无法连接服务。请先恢复网络，再点“重新开始”核对原设备。'
            : '暂时无法核对原设备。请确认账号和设备权限，再从原设备卡重新进入。');
        });
      if (controller.signal.aborted) throw new ProvisioningNotice('配网读取已取消');
      this.checkAccount(account);
      // Never replace an in-flight rotation's original CAS or UNKNOWN identity.
      if (this.reconfigureContext && !sameAllocationContext(this.reconfigureContext, context)) {
        this.reconfigureContextRejected = true;
        throw new ProvisioningNotice('原设备凭据上下文已变化，请返回原设备核对；不会重发未确认请求');
      }
      await this.assertProvisioningCloudNetwork(controller.signal);
      this.checkAccount(account);
      // A navigation hint can only preselect the initial tab after the original
      // device is verified. It never authorizes a connection, scan or write.
      if (this.originalAdmin) {
        if (context.logicalDeviceId !== this.reconfigureTarget || !canOfferOriginalAdmin(this.dataService, context.logicalDeviceId)) {
          throw new ProvisioningNotice('原设备已变化，请返回设备设置核对。');
        }
        this.transport = 'ble';
      } else if (!this.reconfigureContext && !this.usesRekeyPilot && context.logicalDeviceId === this.reconfigureTarget) {
        const hint = this.route.snapshot.queryParamMap.get('preferredTransport');
        if (hint === 'softap' || hint === 'ble') this.transport = hint;
      }
      this.reconfigureContext ??= context;
      this.reconfigureContextRejected = false;
      this.reconfigureReady = true;
      if (this.nativeSupported) this.capabilityRead = 'pending';
      this.phase = 'idle';
      this.statusMessage = this.transport === 'softap'
        ? '请确认原设备已进入热点配网模式，再选择或填写设备热点。'
        : '请确认原设备已进入配网模式，再扫描 BLINKER_ 配网设备';
      return true;
    } catch (error) {
      if (this.current(generation)) this.setError(controller.signal.aborted
        ? '读取原设备超时，请手动重新开始；不会自动重试'
        : this.errorMessage(error, '无法读取原设备，请手动重新开始'));
      return false;
    } finally {
      clearTimeout(deadline);
      if (this.reconfigureAbort === controller) this.reconfigureAbort = undefined;
      if (this.current(generation)) this.cdr.detectChanges();
    }
  }

  async openProvisionedDevice(): Promise<void> {
    assertProvisioningWritable(this.readOnlySoftAp);
    if (!this.canOpenCompletion || this.completion?.officialReceipt !== 'confirmed') return;
    this.completionOpening = true;
    this.completionActionMessage = '';
    const controller = new AbortController(), generation = this.generation;
    this.completionNavigationAbort = controller;
    try { await this.navigateProvisionedDevice(controller.signal); }
    catch (error) {
      if (this.current(generation) && !controller.signal.aborted) {
        if (isUnknownRecoveryInvalid(error)) {
          this.completion = wiFiProvCompletionResult('confirmed', 'blocked', 'context-changed'); this.recoveryBlocked = true;
        }
        this.completionActionMessage = '设备页面暂无法打开，请核对账号与设备后从列表进入；不会重发配置。';
      }
    } finally {
      if (this.completionNavigationAbort === controller) this.completionNavigationAbort = undefined;
      this.completionOpening = false; if (this.current(generation)) this.cdr.detectChanges();
    }
  }

  private async navigateProvisionedDevice(signal: AbortSignal): Promise<void> {
    const attempt = this.completionAttempt;
    const logicalDeviceId = this.allocation?.logicalDeviceId;
    if (!attempt || !logicalDeviceId || logicalDeviceId !== attempt.identity.logicalDeviceId) {
      throw Error('WIFIPROV_KEY_CONTEXT_CHANGED');
    }
    assertDeviceV2AccountContext(this.dataService, attempt.account);
    if (attempt.account.authority !== API.BASE_URL) throw Error('WIFIPROV_KEY_CONTEXT_CHANGED');
    const transport = this.provisionTransport ?? this.selectedDevice?.transport;
    const expected = this.currentAccount();
    const networkBlockedMessage = '设备已确认连接；手机配网网络隔离尚未解除，暂不能进入设备，不会重发配置。';
    const cloudReleased = () => {
      if (!this.softApCloudLease && !wiFiProvCloudBoundary.blocked) return true;
      this.completionActionMessage = networkBlockedMessage;
      return false;
    };
    try {
      await this.releasePlugin();
    } catch {
      if (signal.aborted) return;
      this.checkAccount(expected);
      this.closeFailed = true;
      // The device's WiFi confirmation and native cleanup are separate facts.
      // Keep the journal and owner fence; never convert a confirmed write to a replay.
      this.completionActionMessage = '设备已确认连接；手机配网连接退出尚未确认，暂不能进入设备，不会重发配置。';
      return;
    }
    if (this.destroyed) return;
    this.checkAccount(expected);
    if (signal.aborted) return;
    try {
      // A resumed result uses this explicit navigation's lifetime, not the
      // provisioning lifetime retired when the page entered the background.
      await this.assertProvisioningCloudNetwork(signal);
      this.checkAccount(expected);
      if (!cloudReleased()) return;
      if (transport !== 'softap') assertWiFiProvCloudTransport(transport);
    } catch {
      if (signal.aborted) return;
      this.checkAccount(expected);
      // A confirmed WiFi result stays confirmed. No Cloud refresh or journal
      // cleanup is safe merely because native disconnect returned.
      this.completionActionMessage = networkBlockedMessage;
      return;
    }
    if (signal.aborted) return;
    const context = await this.deviceManagement.readDeviceContextV2(logicalDeviceId, signal);
    this.checkAccount(expected);
    if (signal.aborted) return;
    if (!sameAllocationContext(context, attempt.identity)) throw Error('WIFIPROV_KEY_CONTEXT_CHANGED');
    if (!cloudReleased()) return;
    let loaded: boolean;
    try {
      loaded = await this.userService.getAllInfo();
    } catch {
      this.checkAccount(expected);
      loaded = false; // A list refresh cannot retract confirmed device availability.
    }
    if (this.destroyed) return;
    this.checkAccount(expected);
    if (signal.aborted) return;
    if (!cloudReleased()) return;
    if (!loaded && !this.dataService.getDevice(logicalDeviceId)) {
      this.completionActionMessage = '设备已上线，设备列表暂未刷新，请稍后从设备列表进入。';
      return;
    }
    // Availability is not permission to consume a historical allocation. Older
    // UNKNOWN records have no metadata marker. Retirement/explicit cleanup keep
    // their own contracts; entering a device never clears or replays an intent.
    void this.deviceUi.startDirectHandoff(logicalDeviceId);
    const navigated = await this.navController.navigateRoot(`/device/${encodeURIComponent(logicalDeviceId)}`);
    if (navigated === false) throw Error('WIFIPROV_DEVICE_NAVIGATION_FAILED');
  }

  private ensurePermissions(transport: WiFiProvTransport, mode: SoftApConnectionMode = 'sdk-managed'): Promise<void> {
    const phase = transport === 'ble' ? 'ble-permissions'
      : mode === 'system-connected' ? 'softap-manual-permissions' : 'softap-permissions';
    // The timing observer renders its entry synchronously. Set the busy state
    // first, except when the old native prompt still owns the permission slot.
    if (!this.permissionRequest) {
      this.phase = 'permissions';
      this.statusMessage = transport === 'ble' ? '正在确认蓝牙配网所需权限…' : '正在确认热点配网所需权限…';
    }
    // Observe the existing bounded wait (including grant validation), not the
    // raw native promise. A late prompt result cannot record a second outcome.
    return this.localDiagnosticStep(phase, () => this.requestTransportPermissions(transport, mode));
  }

  private async requestTransportPermissions(transport: WiFiProvTransport, mode: SoftApConnectionMode): Promise<void> {
    if (this.permissionRequest) throw Object.assign(
      new ProvisioningNotice('上一次权限确认尚未结束，请先处理手机的权限提示，再手动重试。'), { code: 'WIFIPROV_OPERATION_BUSY' });
    // Keep the operation snapshot even before a native device has been selected.
    // The narrow port also works with an existing declaration that omits options;
    // runtime acceptance still requires the matching native plugin.
    const client: { requestPermissions(options: { transport: WiFiProvTransport; softApConnectionMode?: SoftApConnectionMode }):
      ReturnType<typeof WiFiProv.requestPermissions> } = WiFiProv;
    // Retiring the page releases the UI, not the Android prompt. A late
    // answer may release the slot but never start a scan or local session.
    const request = client.requestPermissions({ transport,
      ...(mode === 'system-connected' ? { softApConnectionMode: mode } : {}) }).finally(() => {
      if (this.permissionRequest === request) this.permissionRequest = undefined;
    });
    this.permissionRequest = request;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const wait = new Promise<never>((_, reject) => {
      this.cancelPermissionWait = () => reject(new ProvisioningNotice('权限确认已暂停，请手动重试。'));
      timer = setTimeout(() => reject(Object.assign(
        new ProvisioningNotice('权限确认超时，请检查手机的权限提示后手动重试。'), { code: 'WIFIPROV_PERMISSION_TIMEOUT' })), 15_000);
    });
    const permissions = await Promise.race([request, wait]).finally(() => {
      if (timer !== undefined) clearTimeout(timer);
      this.cancelPermissionWait = undefined;
    });
    const { bluetooth, location, nearbyWifi } = permissions ?? {};
    if (bluetooth !== 'granted' || location !== 'granted' || nearbyWifi !== 'granted') {
      // These arrive together. Only a definite, isolated location denial
      // identifies a cause; absent keys are not evidence of a denied grant.
      const code = bluetooth === 'granted' && nearbyWifi === 'granted' && location === 'denied'
        ? 'WIFIPROV_LOCATION_PERMISSION_REQUIRED' : 'WIFIPROV_PERMISSION_REQUIRED';
      if (code === 'WIFIPROV_LOCATION_PERMISSION_REQUIRED' && transport === 'softap' && Capacitor.getPlatform() === 'android') {
        const next = this.firstInstallSoftAp ? '返回后点“重新开始”，再核对热点并重新输入配网码。'
          : this.wifiReconfigureSoftAp ? '返回后核对原设备热点并重新输入配网码。' : '返回后手动重试。';
        throw Object.assign(new ProvisioningNotice('请在手机设置中为点灯开启精确位置权限。' + next), { code });
      }
      throw Object.assign(new ProvisioningNotice('配网所需权限尚未完整授权，请在系统设置中确认后手动重试'), { code });
    }
  }

  private ownsScanEvent(event: object): boolean {
    return (event as { scanId?: unknown }).scanId === this.discoveryScanId;
  }

  private async bindPluginEvents(): Promise<void> {
    const generation = this.generation;
    const update = (work: () => void) => {
      if (this.current(generation) && !this.pluginRelease && !this.provisioningOwnedElsewhere) this.zone.run(work);
    };
    try {
      this.listeners.push(
        await WiFiProv.addListener('bleScanResult', (device) => {
          update(() => {
            if (!this.isScanning || this.discoveryStopping || !this.ownsScanEvent(device)) return;
            this.scanFeedback.firstResult();
            this.upsertDevice(device);
          });
        })
      );
      this.listeners.push(
        await WiFiProv.addListener('bleScanState', (event) => {
          update(() => {
            if (!this.ownsScanEvent(event)) return;
            if (event.state !== 'started' && this.phase === 'scanning') {
              const cancelled = this.isScanCancellation(event.message);
              if (event.state === 'failed' && !cancelled) {
                this.scanFailed(event.message, 'BLE 扫描失败');
                return;
              }
              // Android can emit completed and stopped before the explicit
              // stop settles. Only its promise can confirm this handoff.
              if (this.discoveryStopping) return;
              this.finishDiscovery(cancelled ? 'cancelled' : event.state === 'stopped' ? 'stopped' : 'completed',
                cancelled || event.state === 'stopped' ? '扫描已停止' : '扫描已结束，未发现设备');
            }
          });
        })
      );
      this.listeners.push(
        await WiFiProv.addListener('connectionState', (event) => {
          update(() => {
            if (this.completion) return;
            if (this.localAcquisition || (this.softApStages && this.isProvisioning)) return; // Awaited owner results govern phase handoff.
            // An isolated hotspot reports a bare disconnect. Only discard
            // events explicitly attributed to a different transport.
            if (this.softApCloudLease && event.device?.transport === 'ble') return;
            // A retry can still hold the previous, unconnected selection. No
            // connection event belongs to the new device until select resolves.
            if (this.phase === 'selecting' && this.transport === 'ble') return;
            // No connection attempt belongs to a permission prompt or discovery.
            // Late failures and disconnects must not unlock the transport switch.
            if ((event.state === 'disconnected' || event.state === 'failed')
              && (this.isScanning || this.phase === 'permissions')) return;
            const selected = this.selectedDevice;
            if (event.state === 'disconnected' && !selected) return;
            if (selected?.transport === 'ble' && (event.device?.transport === 'softap' ||
                (selected.id && event.device?.id && selected.id !== event.device.id))) return;
            if (this.phase === 'connecting' && selected?.transport === 'ble') {
              // Keep the attempt exclusive until connect settles. Its rejection
              // carries Android quarantine details, but a late success cannot
              // reopen a link already reported lost by the selected device.
              if (event.state === 'disconnected' || event.state === 'failed') this.interruptedBleConnect = true;
              return;
            }
            // Android may broadcast a generic failure after rejecting connect
            // with the specific reason. The unconnected selection can outlive that call.
            if (event.state === 'failed' && selected?.transport === 'ble' && !selected.connected) return;
            if (event.state === 'disconnected' && selected?.transport === 'ble' && selected.connected) {
              // Retire in-flight GetInfo and scans before another transport can
              // own the bridge. A disconnect after dispatch is normal on reboot:
              // keep the original result handler and the rekey journal in charge.
              if (this.completionAttempt || this.pendingWiFi || this.unknownWiFi) return;
              if (!(this.isProvisioning && this.usesRekeyPilot) && this.phase !== 'success') {
                this.suspendPage('蓝牙连接已断开，请核对原设备后手动重新开始。');
                return;
              }
            }
            // After acquisition the manual fixed read still uses 'connecting'.
            // A disconnect here must retire the generation before its reply.
            const readingHotspotInfo = this.phase === 'connecting' && this.readOnlySoftAp
              && selected?.transport === 'softap' && !!this.softApIsolatedOwner;
            // A failed identity check can leave the hotspot connected and
            // permits a fresh Wi-Fi scan. Retire that scan on link loss too.
            if (event.state === 'disconnected' && this.softApCloudLease
                && (readingHotspotInfo || this.phase === 'ready' || (this.phase === 'error' && selected?.transport === 'softap'
                  && selected.connected && !this.completionAttempt))
                && !this.isProvisioning && !this.pendingWiFi && !this.unknownWiFi) {
              this.suspendPage('与设备热点的连接已断开，请确认热点后手动重新开始。');
              return;
            }
            // Only the awaited select/connect calls own the selected device.
            // A broadcast queued by a retired session can reach a new listener.
            if (event.state === 'failed')
              this.setError(this.errorMessage(event, '设备连接失败，请检查设备是否处于配网模式。'));
            if (
              event.state === 'disconnected' &&
              this.phase !== 'success' &&
              this.phase !== 'error'
            ) {
              this.retireTargetSession();
              this.phase = 'idle';
              this.statusMessage = '设备连接已断开';
            }
          });
        })
      );
      this.listeners.push(
        await WiFiProv.addListener('provisioningProgress', (event) => {
          update(() => {
            // Progress has no attempt ID. Keep the handoff prompt until dispatch
            // and wait for the exact native result before claiming a connection.
            if (this.completion || !this.isProvisioning || (!this.pendingWiFi && !this.usesRekeyPilot)) return;
            const states: Record<
              typeof event.step,
              { progress: number; message: string }
            > = {
              session: { progress: 18, message: '安全会话已建立' },
              'config-sent': { progress: 42, message: 'Wi-Fi 凭据已发送' },
              'config-applied': {
                progress: 68,
                message: '设备正在应用网络配置',
              },
              'checking-connection': {
                progress: 86,
                message: '正在检查 ESP32 联网状态',
              },
              success: { progress: 90, message: '正在确认设备报告的连接结果' },
              failed: { progress: 90, message: '正在确认设备报告的连接结果' },
            };
            if (!Object.prototype.hasOwnProperty.call(states, event.step) || states[event.step].progress < this.progress) return;
            this.progress = states[event.step].progress;
            this.statusMessage = states[event.step].message;
          });
        })
      );
      this.listeners.push(
        await WiFiProv.addListener('error', (event) => {
          if (event.operation === 'startBleScan' &&
              this.isScanCancellation(event.message, event.code)) return;
          if (event.operation === 'startBleScan') {
            update(() => {
                if (!this.ownsScanEvent(event)) return;
                // Timing starts before permissions. Only native scanning or its
                // pending stop can own an error from the scanner.
                if (this.isScanning || (this.discoveryStopping && this.scanFeedback.active)) this.scanFailed(event, 'BLE 扫描失败');
            });
            return;
          }
          update(() => {
            // A queued device lookup can report an untagged failure on the
            // same channel. It must not turn an active BLE Stop into Start.
            if (this.scanFeedback.active && (event.operation === 'createDevice' || event.operation === 'createDeviceFromQr')) return;
            // A generic error can precede the exact select/connect rejection.
            if ((this.phase === 'selecting' && this.transport === 'ble') ||
                (this.phase === 'connecting' && this.selectedDevice?.transport === 'ble')) return;
            this.setError(this.errorMessage(event, '配网操作未完成，请核对设备连接状态。'));
          });
        })
      );
    } catch (error) {
      if (this.current(generation)) this.setError(this.errorMessage(error, '无法初始化 Wi-Fi Provisioning 插件'));
    }
    if (this.current(generation) && this.oppoBle) {
      // Native phase events are optional on the stock WiFiProv bridge.
      const bridge: Pick<Plugin, 'addListener'> = WiFiProv;
      void this.oppoBle.listen(onEvent => bridge.addListener('blePhaseDiagnostic', onEvent),
        () => update(() => this.cdr.markForCheck()));
    }
  }

  private upsertDevice(device: BleDevice): void {
    const index = this.devices.findIndex((item) => item.id === device.id);
    const next = [...this.devices];
    if (index >= 0) next[index] = { ...next[index], ...device };
    else next.push(device);
    this.devices = next.sort((a, b) => (b.rssi ?? -999) - (a.rssi ?? -999));
  }

  private setError(message: string): void {
    this.passwordVisible = false;
    this.phase = 'error';
    this.statusMessage = this.nativeSessionQuarantined
      ? `当前${this.transport === 'ble' ? '蓝牙' : ''}配网会话无法在本次运行中恢复。请完全退出并重新打开 App，不要清除数据。`
      : this.nativeRestartRequired
        ? '热点配网连接关闭尚未确认。请完全退出并重新打开 App，不要清除数据。'
        : message;
    if (this.current(this.generation)) this.cdr.detectChanges();
  }

  retryForgetNetwork(): void {
    if (!this.networkClearPending || this.rememberNetwork || this.readOnlySoftAp
      || !this.canOperate || this.operationBusy) return;
    this.persistNetwork();
  }

  private persistNetwork(): void {
    const save = this.rememberNetwork;
    try {
      if (save) {
        const data: SavedNetwork = { ssid: this.ssid, password: this.password, remember: true };
        this.passwordTarget = this.ssid;
        localStorage.setItem('wifiProvNetwork', JSON.stringify(data));
      } else {
        // Forgetting the record keeps the current form filled. Its password
        // still belongs to that network until the user changes the SSID.
        localStorage.removeItem('wifiProvNetwork');
      }
      this.networkClearPending = false;
      this.networkStorageNotice = '';
    } catch {
      this.rememberNetwork = false;
      this.networkClearPending = true;
      this.networkStorageNotice = save
        ? '本次 Wi-Fi 未能保存到手机，仍可配网。之前保存的记录可能还在。'
        : '未能清除手机上的旧 Wi-Fi 记录。请检查手机存储后重试。';
    }
  }

  private restoreNetwork(): void {
    try {
      const raw = localStorage.getItem('wifiProvNetwork');
      if (raw === null) return;
      const data: Partial<SavedNetwork> | null = JSON.parse(raw);
      if (data?.remember === false) return;
      if (data?.remember !== true || typeof data.ssid !== 'string' || typeof data.password !== 'string') {
        this.networkStorageNotice = '保存的 Wi-Fi 记录不完整，请手动输入。';
        this.networkClearPending = true;
        return;
      }
      this.ssid = data.ssid;
      this.passwordTarget = data.ssid;
      this.password = data.password;
      this.rememberNetwork = true;
    } catch {
      // Even looking up localStorage may throw in a restricted WebView.
      this.networkStorageNotice = '无法读取保存的 Wi-Fi，请手动输入。';
      this.networkClearPending = true;
    }
  }

  private clearScanTimer(): void {
    if (this.scanTimer) clearTimeout(this.scanTimer);
    this.scanTimer = undefined;
  }

  private scanFailed(error: unknown, fallback: string): void {
    if (this.androidSessionRetired(error)) this.quarantineBleSession();
    this.clearScanTimer();
    this.emptyScanMessage = '';
    this.devices = [];
    this.scanFeedback.fail(error);
    if (bleScanFailureCode(error) === 'BLE_SCAN_CLOSE_FAILED') this.closeFailed = true;
    this.refreshScanRetry();
    this.setError(this.errorMessage(error, fallback));
  }

  private refreshScanRetry(): void {
    if (this.scanRetryTimer) clearTimeout(this.scanRetryTimer);
    this.scanRetryTimer = undefined;
    this.scanRetrySeconds = this.scanFeedback.retrySeconds;
    if (this.scanRetrySeconds && this.current(this.generation)) this.scanRetryTimer = setTimeout(() => {
      this.refreshScanRetry();
      if (this.current(this.generation)) this.cdr.detectChanges();
    }, 1000);
  }

  private releasePlugin(): Promise<void> {
    if (!this.nativeSupported) return Promise.resolve();
    if (!this.pluginRelease) this.pluginRelease = this.releasePluginNow();
    return this.pluginRelease;
  }

  private get provisioningOwnedElsewhere(): boolean {
    const closing = Esp32ProvisionPage.idleClose;
    return (closing !== undefined && closing !== this.pageOwner)
      || (!this.discoveryLease && bleScanner.hasExclusiveOwner)
      || (!this.softApCloudLease && wiFiProvCloudBoundary.blocked);
  }

  private async acquireDiscovery(): Promise<void> {
    if (this.provisioningOwnedElsewhere || wiFiProvCloudBoundary.blocked) throw new Error('BLE_SCAN_BUSY');
    if (!this.canOperate) throw new ProvisioningNotice('配网页面已关闭');
    const lease = this.discoveryLease ??= bleScanner.acquireExclusive();
    try { await lease; }
    catch (error) { if (this.discoveryLease === lease) this.discoveryLease = undefined; throw error; }
    if (!this.canOperate) throw new ProvisioningNotice('配网页面已关闭');
  }

  private async removePluginListener(listener: PluginListenerHandle): Promise<void> {
    // Only bound the wait for this handle. A timeout leaves the close failed
    // and the lease held until an explicit retry confirms removal.
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([listener.remove(), new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('WIFIPROV_LISTENER_REMOVE_TIMEOUT')), 15_000);
      })]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  private async releasePluginNow(): Promise<void> {
    // A late SDK start must finish before native close and lease release.
    await this.initializing?.catch(() => undefined);
    await this.discoveryStarting?.catch(() => undefined);
    await this.discoveryStopping?.catch(() => undefined);
    await this.selectionStarting?.catch(() => undefined);
    const release = await this.discoveryLease?.catch(() => undefined);
    // Ionic can overlap two pages. A rejected contender owns its listeners,
    // never the other page's process-wide scan or native provisioning state.
    const foreign = this.provisioningOwnedElsewhere || (!release && bleScanner.hasExclusiveOwner);
    if (!foreign && !release && !this.softApCloudLease) Esp32ProvisionPage.idleClose = this.pageOwner;
    try {
      const finish = () => {
        this.listeners = [];
        release?.();
        this.discoveryLease = undefined;
      };
      const pending: CompletionClose | undefined = !foreign && !this.stageClosing && this.completion && this.completionAttempt
        && this.provisionTransport === 'softap' && this.softApCloudLease && this.softApIsolatedOwner
        ? { attempt: this.completionAttempt, lease: this.softApCloudLease, owner: this.softApIsolatedOwner, cleared: false, finish }
        : undefined;
      const close = foreign ? [] : [WiFiProv.stopBleScan(), this.stageClosing ?? this.retireSoftApLocal(pending)];
      const results = await Promise.allSettled([...close, ...this.listeners.map(listener => this.removePluginListener(listener))]);
      // Only the native close calls can retire the SDK. A listener error
      // still prevents lease release, but cannot force an app restart.
      if (results.slice(0, close.length).some(result =>
        result.status === 'rejected' && this.androidSessionRetired(result.reason))) {
        this.quarantineBleSession();
      }
      // Only a known isolated session with all other cleanup already confirmed
      // may finish its missing step. Never infer release from a timeout or a new page.
      if (pending && results[1]?.status === 'rejected' && this.retryableCloseError(pending, results[1].reason)
        && results.every((result, index) => index === 1 || result.status === 'fulfilled')) {
        this.pendingCompletionClose = pending;
      }
      if ((foreign && (release || this.softApCloudLease)) || results.some(result => result.status === 'rejected')) {
        throw new Error('BLE_SCAN_CLOSE_FAILED');
      }
      finish();
    } finally {
      if (Esp32ProvisionPage.idleClose === this.pageOwner) Esp32ProvisionPage.idleClose = undefined;
    }
  }

  private isScanCancellation(message?: string, code?: string): boolean {
    return (code || message) === 'BLE_SCAN_CANCELLED';
  }

  private errorMessage(error: unknown, fallback: string): string {
    if (error instanceof ProvisioningNotice) return error.message;
    const value = error as { code?: unknown; error?: { errorCode?: unknown }; message?: unknown } | null;
    const code = value?.code ?? value?.error?.errorCode ?? (typeof error === 'string' ? error : value?.message);
    if (this.originalAdmin) {
      if (code === 'ORIGINAL_ADMIN_UNKNOWN') return '蓝牙授权结果待核对。已保留原记录，请勿重复开通或清除设备。';
      if (code === 'DEVICE_KEY_RECENT_AUTH_REQUIRED') return '请重新登录后从原设备卡进入，确认账号后再开通。';
      if (code === 'WIFIPROV_CHECKPOINT_CONFLICT' || code === 'WIFIPROV_IDENTITY_UNCONFIRMED')
        return '本机已有待核对的开通记录，请先核对原设备，不要重复开通。';
      if (code === 'FIRST_ADMIN_FORBIDDEN') return '服务端尚未为这台设备开通蓝牙管理试点。请核对原设备和服务版本。';
      if (code === 'ORIGINAL_ADMIN_MISMATCH' || code === 'FIRST_ADMIN_CONFLICT' || code === 'WIFIPROV_DEVICE_CONTEXT_CHANGED')
        return '原设备、云端凭据或已有授权不一致。请返回原设备设置核对，不要重置设备。';
    }
    if (code === 'PROVISIONING_RESULT_UNKNOWN') return '配网回执未知，请核对原设备，不会自动重发配置。';
    if (this.manualWritableSoftAp && code === 'WIFIPROV_SYSTEM_WIFI_UNVERIFIED') {
      return '无法核对当前热点。请在系统 WLAN 连接原设备热点，提示无互联网时选择保持连接。返回后请按页面提示重新核对设备。';
    }
    if (this.manualWritableSoftAp && !this.softApStages && code === 'WIFIPROV_CONNECT_FAILED') {
      // The OS owns the hotspot password. The one-use pairing code is cleared
      // on failure. A generic connection failure identifies neither as wrong.
      return '设备连接未成功。请在系统 WLAN 核对设备热点和热点密码，'
        + (this.firstInstallSoftAp ? '返回后点“重新开始”，重新输入配网码。' : '返回后重新输入配网码，再连接原设备。');
    }
    const systemMessage = this.readOnlySoftAp ? systemConnectedErrorMessage(error) : undefined;
    if (systemMessage) return systemMessage;
    switch (code) {
      case 'BLE_SCAN_BUSY': return '扫描器仍被占用，请结束当前扫描后再试。';
      case 'BLE_SCAN_THROTTLED': return '蓝牙扫描过于频繁，请稍后再试。';
      case 'BLE_SCAN_PERMISSION': return '请在手机设置中允许蓝牙和附近设备权限，再重新扫描。';
      case 'Bluetooth is disabled or scanning could not start.': return '扫描未能启动，请检查手机蓝牙后重新扫描。';
      case 'Bluetooth disabled':
      case 'BLE_SCAN_DISABLED': return '请打开手机蓝牙后重新扫描。';
      case 'BLE_SCAN_CLOSE_FAILED': return '扫描关闭未确认，请手动重新开始。';
      case 'WIFIPROV_PERMISSION_REQUIRED': return '请在手机设置中允许配网所需的权限后重试。';
      case 'WIFIPROV_SOFTAP_ACQUISITION_TIMEOUT': return '热点连接等待已结束，请手动重新开始。不会自动重试。';
      case 'WIFIPROV_NETWORK_STATE_UNCONFIRMED':
      case 'SOFTAP_CLOUD_NETWORK_REQUIRED': return '暂时无法确认手机能否连接云端。请恢复网络后手动重新开始，不会自动重试。';
      case 'WIFIPROV_OPERATION_BUSY':
      case 'WIFIPROV_CLOUD_BOUNDARY_BUSY': return '另一个配网操作尚未结束，请稍后重试。';
      case 'WIFIPROV_CLOSE_UNCONFIRMED': return '配网连接关闭尚未确认，请手动重新开始。';
      case 'WIFIPROV_IDENTITY_UNCONFIRMED': return '设备身份尚未确认，请核对原设备。不会自动重发配置。';
      case 'WIFIPROV_DEVICE_CONTEXT_CHANGED':
      case 'WIFIPROV_KEY_CONTEXT_CHANGED': return '设备身份已变化，请从原设备卡片重新进入。';
      case 'WIFIPROV_CONNECT_FAILED':
      case 'WIFIPROV_CONNECT_LOST':
      case 'WIFIPROV_CONNECT_TIMEOUT':
      case 'WIFIPROV_NOT_CONNECTED': return '无法连接设备，请确认配网模式并检查手机连接。';
      case 'WIFIPROV_WIFI_AUTH_FAILED': return '设备无法连接 Wi-Fi，请检查密码。';
      case 'WIFIPROV_WIFI_NETWORK_NOT_FOUND': return '设备找不到该 Wi-Fi，请检查网络名称和信号。';
      case 'WIFIPROV_RPC_TIMEOUT':
      case 'WIFIPROV_RPC_UNKNOWN':
      case 'WIFIPROV_RESPONSE_UNCONFIRMED': return '设备回应尚未确认，请核对原设备。不会自动重发配置。';
      default: return fallback;
    }
  }

  private async showToast(message: string): Promise<void> {
    const toast = await this.toastController.create({
      message,
      duration: 2400,
      position: 'bottom',
    });
    await toast.present();
  }
}

// Only copy written by the page may pass through unchanged. Native and
// network errors can contain SSIDs, private identifiers or debug details.
class ProvisioningNotice extends Error {}

function unconfirmedCompletionClose() {
  const code = 'WIFIPROV_CLOSE_UNCONFIRMED';
  return Object.assign(Error(code), { code } as const);
}

function randomBytes(size: number): Uint8Array {
  const output = new Uint8Array(size);
  globalThis.crypto.getRandomValues(output);
  if (!output.some(value => value !== 0)) output[0] = 1;
  return output;
}

function hex(value: Uint8Array): string {
  return Array.from(value, byte => byte.toString(16).padStart(2, '0')).join('');
}

function isBootstrapAllocation(value: DeviceAllocation): value is BootstrapAllocation {
  return value.preserveAccess === false && 'directBootstrap' in value;
}

/** A deadline cancels observation only; it cannot cancel or retry a native store operation. */
function unknownLocalStep<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const aborted = () => { cleanup(); reject(Error('WIFIPROV_OPERATION_CANCELLED')); };
    const cleanup = () => signal.removeEventListener('abort', aborted);
    if (signal.aborted) { aborted(); return; }
    signal.addEventListener('abort', aborted, { once: true });
    Promise.resolve().then(() => {
      if (signal.aborted) throw Error('WIFIPROV_OPERATION_CANCELLED');
      return work();
    }).then(value => { cleanup(); resolve(value); }, error => { cleanup(); reject(error); });
  });
}

function isUnknownRecoveryInvalid(error: unknown): boolean {
  const value = error as { status?: number; code?: string; message?: string; error?: { errorCode?: string } } | null;
  const status = error instanceof GatewayHttpError ? error.httpStatus : value?.status;
  return [404, 409, 410].includes(status ?? 0)
    || ['WIFIPROV_CHECKPOINT_NOT_CURRENT', 'WIFIPROV_KEY_CONTEXT_CHANGED', 'DEVICE_V2_NOT_FOUND', 'DEVICE_V2_NOT_CURRENT']
      .includes(value?.error?.errorCode ?? value?.code ?? value?.message ?? '');
}
