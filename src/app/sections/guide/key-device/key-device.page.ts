import { prepareKeyDeviceGuide } from '../../../core/services/first-device-guide';
import {
  ChangeDetectionStrategy,
  ChangeDetectorRef,
  Component,
  OnDestroy,
} from '@angular/core';
import { ActivatedRoute, Router } from '@angular/router';
import { takeLegacyKeyRequest } from '../../legacy-device-migration/legacy-key-request';
import { legacyAccessRejection } from '../../legacy-device-migration/legacy-access-feedback';
import { LegacyImportRecord, legacySource } from '../../../core/model/legacy-import.model';
import { LegacyImportService } from '../../../core/services/legacy-import.service';
import { FormsModule } from '@angular/forms';

import { Clipboard } from '@capacitor/clipboard';
import {
  IonBackButton,
  IonButtons,
  IonContent,
  IonHeader,
  IonSpinner,
  IonTitle,
  IonToolbar,
  NavController,
  ToastController,
} from '@ionic/angular/standalone';
import { TranslatePipe, TranslateService } from '@ngx-translate/core';
import { Subscription } from 'rxjs';

import {
  DeviceKeyContext,
  GatewayHttpError,
} from '../../../core/model/response.model';
import { DataService } from '../../../core/services/data.service';
import { DeviceV2ManagementService } from '../../../core/services/device-v2-management.service';
import { UserService } from '../../../core/services/user.service';

type KeyDevicePhase =
  | 'idle'
  | 'creating'
  | 'create-failed'
  | 'create-blocked'
  | 'revealing'
  | 'reveal-failed'
  | 'reveal-blocked'
  | 'revealed';

@Component({
  selector: 'app-key-device-guide',
  templateUrl: './key-device.page.html',
  styleUrls: ['./key-device.page.scss'],
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    FormsModule,
    IonHeader,
    IonToolbar,
    IonButtons,
    IonBackButton,
    IonTitle,
    IonContent,
    IonSpinner,
    TranslatePipe,
  ],
})
export class KeyDeviceGuidePage implements OnDestroy {
  readonly arduinoExample = `#include <BlinkerWiFi.h>

BLINKER_PROPERTY(power, bool, blinker::readWrite());

void setup() {
  Blinker.begin(
      "REPLACE_WITH_DEVICE_KEY",
      "YOUR_WIFI_SSID",
      "YOUR_WIFI_PASSWORD",
      power);
}

void loop() {
  Blinker.run();
}`;

  deviceName = '';
  secretKey = '';
  keyVisible = false;
  keyError = '';
  finishing = false;
  finishError = '';
  createBlockedTitleKey = 'DEVICE_GUIDE.KEY_CREATE_BLOCKED_TITLE';
  phase: KeyDevicePhase = 'idle';

  private sourceLoading = false;
  private source?: LegacyImportRecord;
  private idempotencyKey = '';
  private idempotencyName = '';
  private revealContext: DeviceKeyContext | null = null;
  private confirmGuide?: () => void;
  private operationGeneration = 0;
  private observedSessionEpoch: number;
  private readonly authChangeSubscription: Subscription;

  constructor(
    private dataService: DataService,
    private deviceService: DeviceV2ManagementService,
    private userService: UserService,
    private navController: NavController,
    private toastController: ToastController,
    private translate: TranslateService,
    private cd: ChangeDetectorRef,
    private route: ActivatedRoute,
    private legacyImports: LegacyImportService,
    private router?: Router,
  ) {
    this.observedSessionEpoch = this.dataService.sessionEpoch;
    this.authChangeSubscription = this.dataService.authDataChanged.subscribe(
      () => {
        const sessionEpoch = this.dataService.sessionEpoch;
        const sessionChanged = sessionEpoch !== this.observedSessionEpoch;
        this.observedSessionEpoch = sessionEpoch;
        if (!this.dataService.auth || sessionChanged) {
          this.resetProvisioningState();
          this.cd.markForCheck();
          if (sessionChanged && this.dataService.auth && this.isMigration) {
            void this.navController.navigateRoot('/home/device');
          } else if (!this.dataService.auth) {
            void this.navController.navigateRoot('/login');
          }
        }
      }
    );
  }

  private get isMigration(): boolean {
    const params = this.route.snapshot.queryParamMap;
    return params.get('sourceId') !== null || params.get('sourceCollection') !== null;
  }

  get isBusy(): boolean {
    return this.sourceLoading || this.phase === 'creating' || this.phase === 'revealing';
  }

  get showsCreateForm(): boolean {
    return (
      this.phase === 'idle' ||
      this.phase === 'creating' ||
      this.phase === 'create-failed' ||
      this.phase === 'revealing'
    );
  }

  async ionViewWillEnter(): Promise<void> {
    if (!this.dataService.auth?.accessToken) {
      this.resetProvisioningState();
      void this.navController.navigateRoot('/login');
      return;
    }
    if (!this.isMigration || this.isBusy) return;
    const navigation = this.router?.currentNavigation() ?? this.router?.lastSuccessfulNavigation();
    const requested = takeLegacyKeyRequest(navigation?.extras.info);
    const generation = ++this.operationGeneration;
    this.sourceLoading = true;
    try {
      const record = await this.legacyImports.enrollmentSource(this.route.snapshot.queryParamMap, 'key');
      if (generation !== this.operationGeneration) return;
      if (requested && !requested(this.dataService, record)) {
        this.phase = 'create-blocked';
        this.keyError = '设备或账号状态已变化，请返回迁入页面重新确认';
        return;
      }
      this.source = record;
      this.deviceName = record.snapshot.displayName;
    } catch {
      if (generation !== this.operationGeneration) return;
      this.phase = 'create-blocked';
      this.keyError = '旧设备资料不可用，请返回迁入页面核对';
    } finally {
      if (generation === this.operationGeneration) {
        this.sourceLoading = false;
        this.cd.markForCheck();
      }
    }
    if (requested && generation === this.operationGeneration && this.source) await this.createKeyDevice();
  }

  async createKeyDevice(): Promise<void> {
    if (!this.dataService.auth?.accessToken) {
      this.resetProvisioningState();
      await this.navController.navigateRoot('/login');
      return;
    }
    if (this.sourceLoading || (this.isMigration && !this.source)) return;
    if (this.phase !== 'idle' && this.phase !== 'create-failed') return;

    const customName =
      this.deviceName.trim() ||
      this.translate.instant('DEVICE_GUIDE.DEFAULT_DEVICE_NAME');

    if (!this.idempotencyKey || this.idempotencyName !== customName) {
      this.idempotencyKey = this.createIdempotencyKey();
      this.idempotencyName = customName;
    }

    this.clearSecretKey();
    this.revealContext = null;
    this.confirmGuide = undefined;
    const guide = !this.source && !this.isMigration ? prepareKeyDeviceGuide(this.dataService) : undefined;
    const operationGeneration = ++this.operationGeneration;
    const sessionEpoch = this.dataService.sessionEpoch;
    this.phase = 'creating';
    this.keyError = '';
    this.cd.markForCheck();

    try {
      const response = await this.deviceService.createDeviceKeyV2(
        customName,
        this.idempotencyKey,
        'diy',
        ...(this.source ? [legacySource(this.source)] : []),
      );
      if (!this.isOperationActive(operationGeneration, sessionEpoch)) return;
      const device = response.data.device;
      if (this.source && device.state === 'active' && device.deviceType === 'diy'
        && (response.status === 200 || response.status === 201)) {
        this.legacyImports.confirmEnrollment(this.source, device.logicalDeviceId);
      }
      if (guide && !this.source && !this.isMigration && device.state === 'active' && device.deviceType === 'diy'
        && response.status === 201 && response.data.replayed === false) {
        const { logicalDeviceId, tenantId } = device;
        this.confirmGuide = () => guide(logicalDeviceId, tenantId);
      }
      this.revealContext = {
        logicalDeviceId: device.logicalDeviceId,
        credentialVersion: device.credentialVersion,
        locator: device.locator,
      };
    } catch (error) {
      if (!this.isOperationActive(operationGeneration, sessionEpoch)) return;
      const rejection = this.source && legacyAccessRejection(error);
      if (rejection) {
        this.phase = 'create-blocked';
        this.createBlockedTitleKey = 'DEVICE_GUIDE.KEY_CREATE_BLOCKED_TITLE';
        this.keyError = rejection;
        this.cd.markForCheck();
        return;
      }
      this.phase = this.isTerminalV2Error(error)
        || (error instanceof GatewayHttpError && [405, 410].includes(error.httpStatus))
        ? 'create-blocked'
        : 'create-failed';
      const failure = this.createFailureKeys(error);
      this.createBlockedTitleKey = failure.title;
      this.keyError = this.isErrorCode(error, 'LEGACY_DEVICE_ENROLLMENT_PENDING')
        ? '这台旧设备有未完成的蓝牙注册，请先恢复注册'
        : this.isErrorCode(error, 'LEGACY_DEVICE_TARGET_CONFLICT')
          ? '这台旧设备已接入，请返回迁入页面查看设备'
          : this.translate.instant(failure.description);
      this.cd.markForCheck();
      return;
    }

    await this.revealDeviceKey(operationGeneration, sessionEpoch);
  }

  async retryReveal(): Promise<void> {
    if (this.phase !== 'reveal-failed' || !this.revealContext) return;
    const operationGeneration = ++this.operationGeneration;
    await this.revealDeviceKey(
      operationGeneration,
      this.dataService.sessionEpoch
    );
  }

  async copyKey(): Promise<void> {
    if (this.phase !== 'revealed' || !this.secretKey) return;
    try {
      await this.writeClipboard(this.secretKey);
      await this.showToast('DEVICE_GUIDE.KEY_COPIED');
    } catch {
      await this.showToast('DEVICE_GUIDE.KEY_COPY_FAILED');
    }
  }

  toggleKeyVisibility(): void {
    if (!this.secretKey) return;
    this.keyVisible = !this.keyVisible;
  }

  async finishKeySetup(): Promise<void> {
    const logicalDeviceId = this.revealContext?.logicalDeviceId;
    if (!logicalDeviceId || this.finishing || (this.phase !== 'revealed' && this.phase !== 'reveal-blocked')) return;
    const generation = this.operationGeneration;
    const epoch = this.dataService.sessionEpoch;
    const account = this.dataService.auth?.uuid;
    const current = () => this.isOperationActive(generation, epoch)
      && (!account || this.dataService.auth?.uuid === account);
    if (!current()) return;
    this.finishing = true;
    this.finishError = '';
    this.keyVisible = false;
    this.cd.markForCheck();
    try {
      // A profile refresh can succeed even when the device request failed.
      // Open only a new, owned directory entry for the confirmed creation.
      const previous = this.dataService.device;
      const loaded = await this.userService.getAllInfo().catch(() => false);
      if (!current()) return;
      const directory = this.dataService.device;
      const card = this.dataService.getDevice(logicalDeviceId);
      if (!loaded || directory === previous || this.dataService.deviceLoadError.value !== null
        || !directory.list.includes(logicalDeviceId) || card?.id !== logicalDeviceId
        || card.deviceName !== logicalDeviceId || card.deviceType !== 'diy'
        || card.config?.mode !== 'bbp2' || card.config.isShared !== false
        || card.config.disabled !== false || card.config.isPreview) {
        this.finishError = this.translate.instant('DEVICE_GUIDE.BLE_REGISTRATION_REFRESH_FAILED');
        return;
      }
      if (!this.source && !this.isMigration) this.confirmGuide?.();
      this.confirmGuide = undefined;
      let opened = false;
      try {
        opened = await this.navController.navigateRoot(`/device/${encodeURIComponent(logicalDeviceId)}`);
      } catch { /* Keep the confirmed registration available for a navigation retry. */ }
      if (!current()) return;
      if (opened) this.resetProvisioningState();
      else this.finishError = this.translate.instant('DEVICE_GUIDE.BLE_REGISTRATION_OPEN_FAILED');
    } finally {
      if (this.operationGeneration === generation) {
        if (!current()) this.resetProvisioningState();
        else this.finishing = false;
      }
      this.cd.markForCheck();
    }
  }

  ionViewWillLeave(): void {
    this.resetProvisioningState();
  }

  ngOnDestroy(): void {
    this.authChangeSubscription.unsubscribe();
    this.resetProvisioningState();
  }

  private async revealDeviceKey(
    operationGeneration: number,
    sessionEpoch: number
  ): Promise<void> {
    const context = this.revealContext;
    if (
      !context ||
      !this.isOperationActive(operationGeneration, sessionEpoch)
    ) {
      return;
    }

    this.clearSecretKey();
    this.phase = 'revealing';
    this.keyError = '';
    this.cd.markForCheck();

    try {
      const response = await this.deviceService.revealDeviceKeyV2(context);
      if (!this.isOperationActive(operationGeneration, sessionEpoch)) return;
      this.secretKey = response.data.deviceKey;
      this.keyVisible = true;
      this.phase = 'revealed';
      void this.userService.getAllInfo().catch(() => false);
    } catch (error) {
      if (!this.isOperationActive(operationGeneration, sessionEpoch)) return;
      this.clearSecretKey();
      if (this.isTerminalV2Error(error)) {
        this.phase = 'reveal-blocked';
        this.keyError = this.translate.instant(
          'DEVICE_GUIDE.KEY_REVEAL_BLOCKED_DESCRIPTION'
        );
      } else {
        this.phase = 'reveal-failed';
        this.keyError = this.translate.instant(
          'DEVICE_GUIDE.KEY_REVEAL_FAILED_DESCRIPTION'
        );
      }
    }
    this.cd.markForCheck();
  }

  private resetProvisioningState(): void {
    this.operationGeneration += 1;
    this.finishing = false;
    this.finishError = '';
    if (this.source) this.deviceName = '';
    this.source = undefined;
    this.sourceLoading = false;
    this.clearSecretKey();
    this.revealContext = null;
    this.confirmGuide = undefined;
    this.idempotencyKey = '';
    this.idempotencyName = '';
    this.keyError = '';
    this.createBlockedTitleKey = 'DEVICE_GUIDE.KEY_CREATE_BLOCKED_TITLE';
    this.phase = 'idle';
  }

  private createFailureKeys(error: unknown): { title: string; description: string } {
    let key = 'KEY_CREATE_BLOCKED';
    if (error instanceof GatewayHttpError) {
      switch (error.httpStatus) {
        case 0:
          key = error.code === 'GATEWAY_TIMEOUT' ? 'KEY_CREATE_TIMEOUT' : 'KEY_CREATE_NETWORK';
          break;
        case 400:
          key = 'KEY_CREATE_INVALID';
          break;
        case 401:
          key = 'KEY_CREATE_AUTH';
          break;
        case 403:
          key = error.code === 'DEVICE_LIMIT_REACHED'
            ? 'KEY_DEVICE_LIMIT'
            : error.code === 'DEVICE_ENTITLEMENT_INVALID'
              ? 'KEY_DEVICE_ENTITLEMENT'
              : 'KEY_CREATE_DENIED';
          break;
        case 404:
        case 405:
          key = 'KEY_CREATE_ENDPOINT';
          break;
        case 409:
          key = 'KEY_CREATE_CONFLICT';
          break;
        case 410:
          if (error.code === 'SERVICE_ACCOUNT_DELETED') key = 'KEY_CREATE_ACCOUNT_UNAVAILABLE';
          break;
        case 429:
          key = 'KEY_CREATE_RATE_LIMITED';
          break;
        default:
          if (error.httpStatus >= 500) {
            key = error.httpStatus === 503 && error.code === 'BROKER_ALLOCATION_PENDING'
              ? 'KEY_CREATE_PREPARING'
              : 'KEY_CREATE_SERVICE';
          }
      }
    }
    return {
      title: `DEVICE_GUIDE.${key}_TITLE`,
      description: `DEVICE_GUIDE.${key}_DESCRIPTION`,
    };
  }

  private clearSecretKey(): void {
    this.secretKey = '';
    this.keyVisible = false;
  }

  private isErrorCode(error: unknown, code: string): boolean {
    return error instanceof GatewayHttpError && error.code === code;
  }

  private isTerminalV2Error(error: unknown): boolean {
    return (
      error instanceof GatewayHttpError &&
      [400, 401, 403, 404, 409].includes(error.httpStatus)
    );
  }

  private isOperationActive(
    operationGeneration: number,
    sessionEpoch: number
  ): boolean {
    return (
      this.operationGeneration === operationGeneration &&
      this.dataService.sessionEpoch === sessionEpoch &&
      !!this.dataService.auth?.accessToken
    );
  }

  private async showToast(messageKey: string): Promise<void> {
    const toast = await this.toastController.create({
      message: this.translate.instant(messageKey),
      duration: 1800,
      position: 'bottom',
    });
    await toast.present();
  }

  private async writeClipboard(value: string): Promise<void> {
    await Clipboard.write({ string: value });
  }

  private createIdempotencyKey(): string {
    if (
      typeof crypto !== 'undefined' &&
      typeof crypto.randomUUID === 'function'
    ) {
      return crypto.randomUUID();
    }
    return (
      'device-' +
      Date.now().toString(36) +
      '-' +
      Math.random().toString(36).slice(2)
    );
  }
}
