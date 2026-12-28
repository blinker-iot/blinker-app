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
import { OriginalLayoutApplyService, readTemplateLayout } from '../../device/device-uic/original-layout-apply.service';
import { takeTemplateKeyRequest, type TemplateKeyRequest } from './official-template-request';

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
  private template?: TemplateKeyRequest;
  private beforeCreate?: Set<string>;
  private templateTenant?: string;
  private templateSaved = false;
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
    private layouts?: OriginalLayoutApplyService,
  ) {
    this.observedSessionEpoch = this.dataService.sessionEpoch;
    this.authChangeSubscription = this.dataService.authDataChanged.subscribe(
      () => {
        const sessionEpoch = this.dataService.sessionEpoch;
        const sessionChanged = sessionEpoch !== this.observedSessionEpoch;
        this.observedSessionEpoch = sessionEpoch;
        if (!this.dataService.auth || sessionChanged) {
          const scoped = !!this.template || this.isMigration;
          this.resetProvisioningState();
          this.cd.markForCheck();
          if (sessionChanged && this.dataService.auth && scoped) {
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

  get templateName(): string | undefined { return this.template?.name; }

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
    if (this.isBusy) return;
    const navigation = this.router?.currentNavigation() ?? this.router?.lastSuccessfulNavigation();
    const template = takeTemplateKeyRequest(navigation?.extras.info);
    if (template) {
      try {
        if (!this.layouts || this.isMigration || this.phase !== 'idle' || !template.current(this.dataService)) {
          throw new Error('TEMPLATE_SESSION');
        }
        readTemplateLayout(template.zipson);
        this.template = template;
        this.deviceName = template.name;
      } catch {
        this.phase = 'create-blocked';
        this.keyError = '模板或账号已变化，请返回模板详情重新选择。';
      }
      this.cd.markForCheck();
      return; // Explicitly submit the normal DIY form before issuing a key.
    }
    if (!this.isMigration) return;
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
    if (this.template && !this.template.current(this.dataService)) {
      this.phase = 'create-blocked';
      this.keyError = '账号已变化，请返回模板详情重新选择。';
      this.cd.markForCheck();
      return;
    }

    const customName = (this.template && this.idempotencyName) ||
      this.deviceName.trim() ||
      this.translate.instant('DEVICE_GUIDE.DEFAULT_DEVICE_NAME');

    if (!this.idempotencyKey || this.idempotencyName !== customName) {
      if (this.template) this.beforeCreate = new Set(this.dataService.device.list);
      this.idempotencyKey = this.createIdempotencyKey();
      this.idempotencyName = customName;
    }

    this.clearSecretKey();
    this.revealContext = null;
    this.confirmGuide = undefined;
    const guide = !this.template && !this.source && !this.isMigration ? prepareKeyDeviceGuide(this.dataService) : undefined;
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
      if (this.template) {
        if (!this.template.current(this.dataService) || !device.logicalDeviceId || !device.tenantId
          || this.beforeCreate?.has(device.logicalDeviceId) || device.state !== 'active' || device.deviceType !== 'diy'
          || !((response.status === 201 && response.data.replayed === false)
            || (response.status === 200 && response.data.replayed === true))) {
          this.phase = 'create-blocked';
          this.keyError = '无法确认新设备，请返回设备列表核对。';
          this.cd.markForCheck();
          return;
        }
        this.templateTenant = device.tenantId;
      }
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
    if (this.template && !this.template.current(this.dataService)) return;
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
      && (!account || this.dataService.auth?.uuid === account) && (!this.template || this.template.current(this.dataService));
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
      if (this.template) {
        if (card.tenantId !== this.templateTenant || !this.layouts?.templateTarget(card)) {
          this.finishError = '请先核对新设备的归属和编辑权限。';
          return;
        }
        if (!this.templateSaved) {
          try {
            const plan = await this.layouts.prepareTemplate(card, this.template.zipson, current);
            if (!current()) return;
            if (plan?.replacing) {
              this.finishError = '这台设备已有旧版布局。请从模板详情选择「加载到现成设备」并确认覆盖。';
              return;
            }
            if (!plan || !await plan.confirm()) throw new Error('TEMPLATE_NOT_SAVED');
            if (!current()) return;
            this.templateSaved = true;
          } catch {
            if (current()) this.finishError = '已创建设备，模板未保存。请检查连接和本机存储后重试完成。';
            return;
          }
        }
      } else if (!this.source && !this.isMigration) this.confirmGuide?.();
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
      if (this.template && (!this.template.current(this.dataService) || response.status !== 200
        || response.data.logicalDeviceId !== context.logicalDeviceId
        || response.data.credentialVersion !== context.credentialVersion || response.data.locator !== context.locator)) {
        this.phase = 'create-blocked';
        this.keyError = '授权码与新设备不匹配，请返回设备列表核对。';
        this.cd.markForCheck();
        return;
      }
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
    if (this.source || this.template) this.deviceName = '';
    this.template = undefined;
    this.templateSaved = false;
    this.templateTenant = undefined;
    this.beforeCreate = undefined;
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
