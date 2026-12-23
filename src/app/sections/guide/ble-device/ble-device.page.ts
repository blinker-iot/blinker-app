import { prepareDeviceGuide } from '../../../core/services/first-device-guide';
import { ActivatedRoute } from '@angular/router';
import { LegacyImportRecord, legacySource } from '../../../core/model/legacy-import.model';
import { LegacyImportService } from '../../../core/services/legacy-import.service';
import { legacyAccessRejection } from '../../legacy-device-migration/legacy-access-feedback';
import { FormsModule } from '@angular/forms';
import {
  ChangeDetectionStrategy,
  ChangeDetectorRef,
  Component,
  OnDestroy,
} from '@angular/core';

import {
  IonBackButton,
  IonButtons,
  IonContent,
  IonHeader,
  IonTitle,
  IonToolbar,
  NavController,
} from '@ionic/angular/standalone';
import { TranslatePipe, TranslateService } from '@ngx-translate/core';
import { Subscription } from 'rxjs';
import {
  BleDirectSession,
  BleDirectTarget,
  BleDirectEnrollmentResult,
} from '../../../core/device-v2/ble-direct';
import { DataService } from '../../../core/services/data.service';
import { GatewayHttpError } from '../../../core/model/response.model';
import { wiFiProvAllocationConflict } from '../../../core/device-v2/provisioning/wifiprov-allocation-conflict';
import { DeviceV2BleService } from '../../../core/services/device-v2-ble.service';
import { UserService } from '../../../core/services/user.service';
import { AppVisibilityService } from '../../../core/services/app-visibility.service';
import { BleAccessRegistrationGuide } from './ble-access-registration-guide';

type BleEnrollmentPhase =
  | 'idle'
  | 'discovering'
  | 'selecting'
  | 'enrolling'
  | 'recovering'
  | 'interrupted'
  | 'ready'
  | 'failed';

@Component({
  selector: 'app-ble-device-guide',
  templateUrl: './ble-device.page.html',
  styleUrls: ['../connection-method.page.scss'],
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    IonHeader,
    IonToolbar,
    IonButtons,
    IonBackButton,
    IonTitle,
    IonContent,
    FormsModule,
    TranslatePipe,
  ],
})
export class BleDeviceGuidePage implements OnDestroy {
  deviceName = '';
  phase: BleEnrollmentPhase = 'idle';
  error = '';
  cloudIdentityConflict = false;
  logicalDeviceId = '';
  endpointCount = 0;
  candidates: BleDirectTarget[] = [];
  pendingEnrollments: string[] = [];
  private source?: LegacyImportRecord;
  private sourceAccount?: string;
  replayOnlyId?: string;
  private replacingPendingId?: string;
  private sourceLoading = false;
  readonly registration: BleAccessRegistrationGuide;
  registrationReady = false;

  private operation = 0;
  private enrollingOperation?: number;
  private finishingOperation?: number;
  private retryOpen?: {
    operation: number;
    inventory: DataService['device'];
    card: ReturnType<DataService['getDevice']>;
  };
  private recovery?: AbortController;
  private session?: BleDirectSession;
  private observedSessionEpoch: number;
  private readonly subscriptions = new Subscription();
  private foreground = true;
  private viewActive = false;

  constructor(
    private readonly ble: DeviceV2BleService,
    private readonly data: DataService,
    private readonly users: UserService,
    private readonly navController: NavController,
    private readonly translate: TranslateService,
    private readonly changeDetector: ChangeDetectorRef,
    appVisibility: AppVisibilityService,
    private readonly route: ActivatedRoute,
    private readonly legacyImports: LegacyImportService,
  ) {
    this.registration = new BleAccessRegistrationGuide(ble,
      () => this.foreground && this.viewActive && !!this.data.auth?.accessToken
        && ['idle', 'failed'].includes(this.phase),
      () => this.changeDetector.markForCheck(), id => {
        this.registrationReady = true; this.logicalDeviceId = id; this.endpointCount = 0;
        this.phase = 'ready'; this.error = '';
      }, () => !this.isMigration && !this.source ? prepareDeviceGuide(this.data) : undefined);
    this.observedSessionEpoch = this.data.sessionEpoch;
    this.subscriptions.add(this.data.authDataChanged.subscribe(() => {
      if (this.observedSessionEpoch === this.data.sessionEpoch &&
          (!this.source || (this.data.auth?.accessToken && this.sourceAccount === this.data.auth.uuid))) return;
      this.observedSessionEpoch = this.data.sessionEpoch;
      this.retireEnrollment();
      void this.navController.navigateRoot(
        this.data.auth?.accessToken ? '/home/device' : '/login',
      );
      this.changeDetector.markForCheck();
    }));
    this.subscriptions.add(this.route.queryParamMap?.subscribe(() => this.retireChangedSource()));
    this.subscriptions.add(appVisibility.active.subscribe(active => {
      this.foreground = active;
      this.retireChangedSource();
      if (active) return; // No query, scan or authentication on return.
      this.retryOpen = undefined;
      this.operation++; this.recovery?.abort(); this.registration.retire();
      this.replacingPendingId = undefined;
      // A migration may have saved a local checkpoint or committed remotely
      // before a pause. A stale candidate list cannot answer either question.
      if (this.source && (this.phase === 'enrolling' || this.phase === 'recovering'
          || this.phase === 'interrupted' || (this.phase === 'failed' && this.sourceLoading))) {
        this.sourceLoading = false;
        this.pendingEnrollments = [];
        this.phase = 'interrupted';
        this.error = '蓝牙注册已中断，结果尚未确认。请先核对原注册记录。';
      } else if (this.sourceLoading) {
        this.clearSource();
        this.error = '旧设备资料读取中断，请返回迁入页面重试';
      }
      this.candidates = [];
      // A committed migration survives a pause, not a page exit. Keep only
      // the completion UI: Finish must fetch the owned card again, never pair again.
      if (this.phase !== 'interrupted' && (!this.source || this.phase !== 'ready' || !this.logicalDeviceId)) {
        this.phase = 'idle'; this.logicalDeviceId = ''; this.registrationReady = false;
      }
      void this.closeSession(); this.changeDetector.markForCheck();
    }));
  }

  get isMigration(): boolean {
    const params = this.route.snapshot.queryParamMap;
    return params.get('sourceId') !== null || params.get('sourceCollection') !== null;
  }

  get canStart(): boolean {
    return !this.sourceLoading && this.phase !== 'interrupted' && this.phase !== 'ready' && this.matchesSource() &&
      (!this.source || (!this.replayOnlyId && !this.pendingEnrollments.length));
  }

  protected get migrationUnavailable(): boolean {
    return this.isMigration && !this.source && !!this.error;
  }

  private matchesSource(): boolean {
    if (!this.source) return !this.isMigration;
    const params = this.route.snapshot.queryParamMap;
    return !!this.data.auth?.accessToken && this.observedSessionEpoch === this.data.sessionEpoch
      && this.sourceAccount === this.data.auth.uuid
      && this.source.sourceCollection === params.get('sourceCollection') && this.source.sourceId === params.get('sourceId');
  }

  private retireChangedSource(): void {
    if (!this.source || this.matchesSource()) return;
    this.retireEnrollment();
    this.error = '旧设备资料已变更，请返回迁入页面重新选择。';
    this.changeDetector.markForCheck();
  }

  get busy(): boolean {
    return this.sourceLoading || this.registration.busy || this.phase === 'discovering' || this.phase === 'enrolling'
      || this.phase === 'recovering' || (this.phase === 'interrupted' && (!!this.recovery || this.enrollingOperation !== undefined));
  }

  get actionKey(): string {
    if (this.phase === 'discovering') return 'DEVICE_GUIDE.BLE_DISCOVERING';
    if (this.phase === 'enrolling') return 'DEVICE_GUIDE.BLE_ENROLLING';
    if (this.phase === 'recovering') return 'DEVICE_GUIDE.BLE_RECOVERING';
    if (this.phase === 'failed') return 'DEVICE_GUIDE.BLE_RETRY';
    return 'DEVICE_GUIDE.BLE_START';
  }

  get registrationName(): string {
    return this.deviceName.trim() || this.translate.instant('DEVICE_GUIDE.DEFAULT_DEVICE_NAME');
  }

  get registrationBlocked(): boolean { return this.busy || this.phase === 'selecting'; }
  get finishing(): boolean { return this.finishingOperation === this.operation; }

  ionViewWillEnter(): void {
    this.viewActive = true;
    if (!this.data.auth?.accessToken) {
      void this.navController.navigateRoot('/login');
      return;
    }
    this.retireChangedSource();
    if (this.source && (this.phase === 'ready' || this.phase === 'interrupted')) return;
    if (this.isMigration) {
      void this.loadSource(this.operation);
    } else {
      void this.loadPending(this.operation);
      void this.registration.loadLocal();
    }
  }

  // Explicit, read-only check. Never scan, replay a commit or replace a
  // pending registration merely because the app returned to the foreground.
  async recheckMigration(): Promise<void> {
    if (!this.foreground || !this.viewActive || this.busy || this.phase !== 'interrupted'
        || !this.source || !this.matchesSource()) return;
    this.error = '';
    await this.loadSource(++this.operation);
  }

  private async loadSource(operation: number): Promise<void> {
    this.sourceLoading = true;
    const account = this.data.auth?.uuid;
    try {
      const record = await this.legacyImports.enrollmentSource(this.route.snapshot.queryParamMap, 'ble');
      if (operation !== this.operation) return;
      // A linked BLE device can only replay its own confirmed commit, even if
      // a later sync blocked new enrollment. Never grant or replace it again.
      this.replayOnlyId = record.logicalDeviceId ?? undefined;
      this.source = record;
      this.sourceAccount = account;
      if (!this.matchesSource()) { this.retireChangedSource(); return; }
      this.deviceName = record.snapshot.displayName;
      await this.loadPending(operation);
    } catch {
      if (operation === this.operation) this.error = this.phase === 'interrupted'
        ? '暂时无法核对原注册记录，请稍后重试。' : '旧设备资料不可用，请返回迁入页面核对';
    } finally {
      if (operation === this.operation) {
        this.sourceLoading = false;
        this.changeDetector.markForCheck();
      }
    }
  }

  private clearSource(): void {
    if (this.source) this.deviceName = '';
    this.source = undefined;
    this.sourceAccount = undefined;
    this.replayOnlyId = undefined;
    this.sourceLoading = false;
    this.replacingPendingId = undefined;
  }

  private async loadPending(operation: number): Promise<void> {
    // Do not let a quick retry supersede the list read after a failed write.
    const retry = !!this.source && this.phase === 'failed';
    if (retry) this.sourceLoading = true;
    try {
      const pending = await this.ble.pendingEnrollmentLogicalDeviceIds(this.source && legacySource(this.source));
      if (operation !== this.operation) return;
      this.pendingEnrollments = this.replayOnlyId ? pending.filter(id => id === this.replayOnlyId) : pending;
      if (this.phase === 'interrupted') this.phase = 'idle';
    } catch {
      if (operation !== this.operation) return;
      this.pendingEnrollments = [];
      if (this.isMigration && this.phase !== 'interrupted') this.clearSource();
      if (!this.error || this.isMigration) this.error = this.translate.instant('DEVICE_GUIDE.BLE_RECOVERY_LOAD_FAILED');
    }
    if (retry) this.sourceLoading = false;
    this.changeDetector.markForCheck();
  }

  async resumeEnrollment(logicalDeviceId: string): Promise<void> {
    if (!this.foreground || !this.matchesSource() || this.busy || this.recovery || this.phase === 'ready' || this.phase === 'interrupted'
      || !this.pendingEnrollments.includes(logicalDeviceId)) return;
    if (!this.data.auth?.accessToken) return;
    this.registration.retire(); this.registrationReady = false;
    const operation = ++this.operation;
    const recovery = this.recovery = new AbortController();
    this.phase = 'recovering';
    this.candidates = [];
    this.error = '';
    this.cloudIdentityConflict = false;
    this.changeDetector.markForCheck();
    try {
      if (this.source) {
        const committed = await this.ble.replayPendingCommit(logicalDeviceId, legacySource(this.source));
        if (operation !== this.operation || recovery.signal.aborted || !this.matchesSource()) return;
        if (committed) {
          this.legacyImports.confirmEnrollment(this.source, logicalDeviceId);
          this.registrationReady = true;
          this.logicalDeviceId = logicalDeviceId;
          this.phase = 'ready';
          this.pendingEnrollments = [];
          this.changeDetector.markForCheck();
          return;
        }
      }
      if (this.replayOnlyId) {
        this.phase = 'failed';
        this.error = '本机没有已验证的注册回执，请返回旧设备资料页面查看已注册设备。';
        this.changeDetector.markForCheck();
        return;
      }
      await this.acceptEnrollment(await this.ble.resume(logicalDeviceId, recovery.signal), operation);
    } catch (error) {
      this.fail(operation, error);
    } finally {
      if (this.recovery === recovery) {
        this.recovery = undefined;
        if (this.viewActive) this.changeDetector.markForCheck();
      }
    }
  }

  async startDiscovery(replacementId?: string): Promise<void> {
    if (!this.foreground || !this.matchesSource() || this.busy || this.recovery
      || this.phase === 'ready' || this.phase === 'interrupted') return;
    if (this.replayOnlyId) return;
    if (replacementId ? !this.source || !this.pendingEnrollments.includes(replacementId) : !this.canStart) return;
    this.replacingPendingId = replacementId;
    if (!this.data.auth?.accessToken) {
      await this.navController.navigateRoot('/login');
      return;
    }

    const operation = ++this.operation;
    this.registration.retire(); this.registrationReady = false;
    this.phase = 'discovering';
    this.error = '';
    this.cloudIdentityConflict = false;
    this.changeDetector.markForCheck();

    try {
      const candidates = await this.ble.discoverProvisioningDevices();
      if (operation !== this.operation) return;
      if (candidates.length === 0) throw new Error('BLE_DIRECT_SCAN_TIMEOUT');
      this.candidates = candidates.sort(
        (left, right) => (right.rssi ?? -127) - (left.rssi ?? -127),
      );
      // A single nearby board is not proof that it belongs to this import.
      if (this.source || this.candidates.length > 1) {
        this.phase = 'selecting';
        this.changeDetector.markForCheck();
        return;
      }
      await this.enrollTarget(this.candidates[0], operation);
    } catch (error) {
      this.fail(operation, error);
    }
  }

  async selectCandidate(target: BleDirectTarget): Promise<void> {
    if (!this.foreground || this.phase !== 'selecting' || !this.matchesSource()
      || (this.source && !this.candidates.includes(target))) return;
    const operation = this.operation;
    if (this.source) this.enrollingOperation = operation;
    try {
      await this.enrollTarget(target, operation);
    } catch (error) {
      this.fail(operation, error);
    } finally {
      if (this.enrollingOperation === operation) {
        this.enrollingOperation = undefined;
        if (this.viewActive) this.changeDetector.markForCheck();
      }
    }
  }

  candidateName(target: BleDirectTarget): string {
    return target.device.name?.trim() || 'Blinker';
  }

  candidateId(target: BleDirectTarget): string {
    const id = target.device.deviceId;
    return id.includes(':') ? id.slice(-8) : id.slice(-8).toUpperCase();
  }

  private async enrollTarget(
    target: BleDirectTarget,
    operation: number,
  ): Promise<void> {
    this.phase = 'enrolling';
    this.changeDetector.markForCheck();

    let pendingSaved = false;
    let pendingId: string | undefined;
    const guide = !this.source && !this.isMigration ? prepareDeviceGuide(this.data) : undefined;
    let result: BleDirectEnrollmentResult;
    try {
      result = await this.ble.enroll(target, {
        ...(this.source ? { legacySource: legacySource(this.source), replacePendingLogicalDeviceId: this.replacingPendingId } : {}),
        displayName: this.deviceName.trim()
          || this.translate.instant('DEVICE_GUIDE.DEFAULT_DEVICE_NAME'),
      }, {
        pendingCredentialSaved: async id => {
          pendingSaved = true;
          pendingId = id;
          if (operation !== this.operation || !this.data.auth?.accessToken || !this.matchesSource()) throw Error('BLE_ENROLLMENT_RETIRED');
        },
      });
    } catch (error) {
      // Before the first grant, this conflict can refer to the selected
      // board's existing registration, even when the source is still unbound.
      if (operation === this.operation && this.source && this.matchesSource() && !this.source.logicalDeviceId
        && !pendingSaved && !this.replacingPendingId && !this.pendingEnrollments.length
        && error instanceof GatewayHttpError && error.httpStatus === 409 && error.code === 'LEGACY_DEVICE_TARGET_CONFLICT') {
        this.phase = 'failed';
        this.candidates = [];
        this.error = '所选硬件与这份旧设备资料的关联不一致。请核对硬件后重新发现并选择设备，或返回迁入页面核对资料。';
        this.changeDetector.markForCheck();
        void this.loadPending(operation);
        return;
      }
      throw error;
    }
    await this.acceptEnrollment(result, operation, pendingId === result.logicalDeviceId ? guide : undefined);
  }

  private async acceptEnrollment(result: BleDirectEnrollmentResult, operation: number, guide?: (id: string) => void): Promise<void> {
    if (operation !== this.operation || !this.matchesSource()) {
      await result.session.close();
      return;
    }

    this.session = result.session;
    if (this.source) this.legacyImports.confirmEnrollment(this.source, result.logicalDeviceId);
    this.logicalDeviceId = result.logicalDeviceId;
    this.endpointCount = result.session.store.snapshot(
      result.logicalDeviceId,
    ).manifest?.fields.length ?? 0;
    this.phase = 'ready';
    if (!this.source && !this.isMigration && !this.recovery) guide?.(result.logicalDeviceId);
    this.candidates = [];
    this.pendingEnrollments = this.pendingEnrollments.filter(id => id !== result.logicalDeviceId);
    this.changeDetector.markForCheck();
  }

  private fail(operation: number, error: unknown): void {
    if (operation !== this.operation) return;
    this.phase = 'failed';
    this.candidates = [];
    const rejection = this.source && legacyAccessRejection(error);
    if (rejection) {
      // Retire only the guide's actions. Do not replace or replay a local
      // checkpoint until the user has returned and rechecked this source.
      this.pendingEnrollments = [];
      this.clearSource();
      this.error = rejection;
      this.changeDetector.markForCheck();
      return;
    }
    console.error('[BLE_DIRECT_ENROLLMENT]', error instanceof Error ? error.message : 'UNKNOWN');
    this.cloudIdentityConflict = this.isCloudIdentityConflict(error);
    this.error = this.messageOf(error);
    this.changeDetector.markForCheck();
    void this.loadPending(operation);
  }

  async finish(): Promise<void> {
    const operation = this.operation;
    const logicalDeviceId = this.logicalDeviceId;
    const epoch = this.data.sessionEpoch;
    const current = () => this.viewActive && this.foreground && this.phase === 'ready'
      && this.operation === operation && this.logicalDeviceId === logicalDeviceId
      && this.data.sessionEpoch === epoch && !!this.data.auth?.accessToken && this.matchesSource();
    if (!logicalDeviceId || !current() || this.finishing) return;

    this.finishingOperation = operation;
    this.error = '';
    this.changeDetector.markForCheck();
    const previous = this.data.device;
    try {
      // Retry navigation alone only while the same confirmed, unprojected
      // card is still present in the freshly loaded inventory.
      const retry = this.retryOpen;
      this.retryOpen = undefined;
      if (retry?.operation !== operation || retry.inventory !== previous
          || retry.card !== this.data.getDevice(logicalDeviceId) || !this.hasEnrolledCard(logicalDeviceId)) {
        const loaded = await this.users.getAllInfo().catch(() => false);
        if (!current()) return;
        if (!loaded || this.data.device === previous || !this.hasEnrolledCard(logicalDeviceId)) {
          this.error = this.translate.instant('DEVICE_GUIDE.BLE_REGISTRATION_REFRESH_FAILED');
          return;
        }
        await this.closeSession();
        if (!current()) return;
      }
      if (!this.hasEnrolledCard(logicalDeviceId)) {
        this.error = this.translate.instant('DEVICE_GUIDE.BLE_REGISTRATION_REFRESH_FAILED');
        return;
      }
      const inventory = this.data.device, card = this.data.getDevice(logicalDeviceId);
      let opened = false;
      try { opened = await this.navController.navigateRoot(`/device/${encodeURIComponent(logicalDeviceId)}`); }
      catch { /* A router failure does not invalidate confirmed registration. */ }
      if (!opened && current()) {
        this.retryOpen = { operation, inventory, card };
        this.error = this.translate.instant('DEVICE_GUIDE.BLE_REGISTRATION_OPEN_FAILED');
      }
    } finally {
      if (this.finishingOperation === operation) {
        this.finishingOperation = undefined;
        if (current()) this.changeDetector.markForCheck();
      }
    }
  }

  private hasEnrolledCard(id: string): boolean {
    const card = this.data.getDevice(id);
    return this.data.deviceLoadError.value === null && this.data.device.list.includes(id)
      && card?.id === id && card.cloudEnabled === false && card.config?.mode === 'bbp2'
      && card.config.isShared === false && !card.config.disabled && !card.config.isPreview;
  }

  ionViewWillLeave(): void {
    this.viewActive = false;
    this.retireEnrollment();
  }

  private retireEnrollment(): void {
    this.registration.retire(true); this.registrationReady = false;
    this.retryOpen = undefined;
    this.enrollingOperation = undefined;
    this.operation += 1;
    this.recovery?.abort();
    this.pendingEnrollments = [];
    this.clearSource();
    // Ionic can retain this page. Re-entry must not leave an aborted operation
    // displayed as busy or a closed session displayed as ready.
    this.phase = 'idle';
    this.error = '';
    this.cloudIdentityConflict = false;
    this.candidates = [];
    this.logicalDeviceId = '';
    this.endpointCount = 0;
    void this.closeSession();
  }

  ngOnDestroy(): void {
    this.viewActive = false; this.registration.retire(true);
    this.retryOpen = undefined;
    this.operation += 1;
    this.recovery?.abort();
    this.subscriptions.unsubscribe();
    void this.closeSession();
  }

  private async closeSession(): Promise<void> {
    const session = this.session;
    this.session = undefined;
    if (session) await session.close().catch(() => undefined);
  }

  private isCloudIdentityConflict(error: unknown): boolean {
    return error instanceof GatewayHttpError && error.httpStatus === 409
      && error.code === 'DEVICE_V2_BLE_CLOUD_IDENTITY_CONFLICT';
  }

  private messageOf(error: unknown): string {
    const conflict = wiFiProvAllocationConflict(error);
    if (conflict) return conflict;
    if (this.isCloudIdentityConflict(error)) {
      return this.translate.instant('DEVICE_GUIDE.BLE_CLOUD_IDENTITY_CONFLICT');
    }
    if (error instanceof GatewayHttpError) {
      if (error.httpStatus === 409 && error.code === 'DEVICE_V2_BLE_RESET_REQUIRED') {
        return this.translate.instant('DEVICE_GUIDE.BLE_RESET_REQUIRED');
      }
      if (error.httpStatus === 410 && error.code === 'DEVICE_V2_BLE_ENROLLMENT_DEVICE_RETIRED') {
        return this.translate.instant('DEVICE_GUIDE.BLE_DEVICE_RETIRED');
      }
      if (error.httpStatus === 403 && error.code === 'DEVICE_V2_BLE_ENROLLMENT_OWNER_INACTIVE') {
        return this.translate.instant('DEVICE_GUIDE.BLE_OWNER_INACTIVE');
      }
    }
    const code = error instanceof GatewayHttpError ? error.code : error instanceof Error ? error.message : '';
    if (code === 'BLE_DIRECT_WIFI_RECORD_EXISTS') return '本机已有这台设备的 Wi-Fi 配网记录。请返回原设备，或继续之前的 Wi-Fi 配网。';
    if (code === 'BLE_DIRECT_WIFI_RECORD_UNAVAILABLE') return '暂时无法核对本机 Wi-Fi 配网记录。请确认当前账号和服务区域后重试。';
    if (code === 'BLE_DIRECT_REPLACEMENT_CONTEXT_MISMATCH') return '请确认是同一台旧设备，并重新进入配网状态。旧注册记录已保留。';
    if (code === 'BLE_DIRECT_REPLACEMENT_ALREADY_REGISTERED') return '原注册已成功，请返回迁入页面打开设备。';
    if (code === 'BLE_DIRECT_ENROLLMENT_PENDING') return '设备上次注册尚未完成，请先恢复原注册。';
    if (code === 'LEGACY_DEVICE_TARGET_CONFLICT') return '旧设备已关联其他设备，请返回迁入页面核对。';
    if (this.source && /DEVICE_V2_BLE_ENROLLMENT_(EXPIRED|CANCELLED|SUPERSEDED)/.test(code)) {
      return '原注册授权已失效，请将同一台硬件重新进入配网状态后恢复注册。';
    }
    if (/permission|denied/i.test(code)) {
      return this.translate.instant('DEVICE_GUIDE.BLE_PERMISSION_FAILED');
    }
    if (code === 'BLE_DIRECT_SCAN_TIMEOUT' || code === 'BLE_DIRECT_SCAN_FAILED') {
      return this.translate.instant('DEVICE_GUIDE.BLE_NOT_FOUND');
    }
    return this.translate.instant('DEVICE_GUIDE.BLE_ENROLL_FAILED');
  }
}
