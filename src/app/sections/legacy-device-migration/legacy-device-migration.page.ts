import { HttpErrorResponse } from '@angular/common/http';
import { GatewayHttpError } from '../../core/model/response.model';
import { CommonModule } from '@angular/common';
import { environment } from 'src/environments/environment';
import { ChangeDetectionStrategy, ChangeDetectorRef, Component, OnDestroy } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, Router, RouterModule } from '@angular/router';
import { IonHeader, IonToolbar, IonButtons, IonBackButton, IonTitle, IonContent, IonModal, IonProgressBar, NavController } from '@ionic/angular/standalone';
import { defer, map, Subscription } from 'rxjs';
import { LegacyDeviceCard, LegacyDeviceGrid } from '../../core/components/legacy-device-card/legacy-device-card.component';
import {
  LegacyImportIssue, LegacyImportPreview, LegacyImportRecord, LegacyImportSync, LegacySource,
  legacyImportPath, legacySource, canUseLegacySource,
} from '../../core/model/legacy-import.model';
import { DataService } from '../../core/services/data.service';
import { LegacyImportService } from '../../core/services/legacy-import.service';
import { sameSource } from '../../core/services/legacy-layout-preview';
import { ImportedLayoutComponent } from '../../device/imported-layout/imported-layout';
import { requestLegacyKey, takeLegacyKeyRequest } from './legacy-key-request';

const ISSUE_LABELS: Record<string, string> = {
  source_unavailable: '来源已不可用，请重新核对旧账号设备归属',
  SOURCE_UNAVAILABLE: '来源已不可用，请重新核对旧账号设备归属',
  LEGACY_DEVICE_CONSUMED: '设备来源已注销，无法重复迁入',
  LEGACY_DEVICE_OWNERSHIP_CONFLICT: '设备已关联其他账号，请核对归属',
  LEGACY_DEVICE_TARGET_UNAVAILABLE: '已接入的设备不可用，请核对状态',
  LEGACY_SAVE_UNAVAILABLE: '暂时无法保存，请稍后重试',
  PARAMETER_OWNERSHIP_UNVERIFIED: '参数归属待核对，内容未迁入',
  PARAMETER_BACKUP_AMBIGUOUS: '参数备份存在多个候选，未自动选择',
  PARAMETER_REFERENCE_MISSING: '参数备份缺少可靠关联',
  PARAMETER_REFERENCE_INVALID: '参数备份引用无效',
  CONFIG_REFERENCE_INVALID: '设备配置关联需核对，暂缓接入',
  UNKNOWN_FIELDS_OMITTED: '部分旧版设置未复制，其他内容已保留',
  UNSAFE_OR_INVALID_FIELD: '这项设置未复制，请核对原设备中的内容',
  UNSUPPORTED_LAYOUT_FORMAT: '此布局格式尚待适配',
  UNSUPPORTED_LAYOUT_VERSION: '此布局版本尚待适配',
  UNSUPPORTED_WIDGET: '此控件尚待适配',
  INVALID_OR_OVERSIZE_LAYOUT: '布局格式或大小超出支持范围',
  INVALID_FREQUENCY: '低功耗频率设置无效',
  INVALID_STRUCTURE: '配置结构需核对',
  REQUIRED_LAYOUT_FIELD_MISSING: '布局缺少必要内容',
  EXPORT_SIZE_LIMIT: '资料超出本次读取大小限制',
  INVALID_SOURCE_ID: '来源标识无效，未同步',
};

@Component({
  selector: 'app-legacy-device-migration',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.Eager,
  imports: [CommonModule, FormsModule, RouterModule, IonHeader, IonToolbar, IonButtons, IonBackButton, IonTitle, IonContent, IonModal, IonProgressBar, ImportedLayoutComponent, LegacyDeviceCard, LegacyDeviceGrid],
  templateUrl: './legacy-device-migration.page.html',
  styleUrls: ['./legacy-device-migration.page.scss'],
})
export class LegacyDeviceMigrationPage implements OnDestroy {
  readonly allowBle = environment.deployment.directAccess;
  phone = '';
  password = '';
  busy = false;
  error = '';
  preview?: LegacyImportPreview;
  syncResult?: LegacyImportSync;
  showPassword = false;
  readonly steps = ['验证账号', '同步资料', '接入设备'];
  sheet?: '选择设备接入' | '待核对资料' | '保存失败';
  selected?: LegacyImportRecord;
  openingAuthorizationCode = false;
  readonly path = legacyImportPath;
  readonly canUse = canUseLegacySource;
  // The receipt determines membership and order, not current registration or
  // access. Returning from a device can change its association in the directory.
  readonly pickerCards = defer(() => this.imports.records.pipe(map(records => {
    const live = new Map(records.filter(row => !row.previewOnly).map(row => [this.path(row), row]));
    const all: LegacyImportRecord[] = [], review: LegacyImportRecord[] = [];
    if (this.data.auth?.accessToken && this.observedAccount === this.data.auth.uuid
      && this.observedEpoch === this.data.sessionEpoch) {
      for (const result of this.syncResult?.results ?? []) {
        if (result.code || !result.record) continue;
        const path = this.path(result.record);
        const record = live.get(path);
        if (!record) continue;
        live.delete(path);
        all.push(record);
        if (result.incomplete) review.push(record);
      }
    }
    return { all, review };
  })));
  private generation = 0;
  private observedEpoch: number;
  private observedAccount?: string;
  private displaySource?: LegacySource;
  private readonly subscriptions = new Subscription();

  constructor(
    private readonly imports: LegacyImportService,
    private readonly data: DataService,
    private readonly route: ActivatedRoute,
    private readonly nav: NavController,
    private readonly router: Router,
    private readonly changeDetector?: ChangeDetectorRef,
  ) {
    this.observedEpoch = data.sessionEpoch;
    this.observedAccount = data.auth?.uuid;
    this.subscriptions.add(data.authDataChanged.subscribe(() => {
      if (!data.auth?.accessToken || data.sessionEpoch !== this.observedEpoch ||
        ((this.observedAccount || this.displaySource) && data.auth.uuid !== this.observedAccount)) {
        this.reset();
        this.changeDetector?.markForCheck();
        void this.nav.navigateRoot(data.auth?.accessToken ? '/home/device' : '/login');
      }
      this.observedEpoch = data.sessionEpoch;
      this.observedAccount = data.auth?.uuid;
    }));
    this.subscriptions.add(imports.displayInvalidated?.subscribe(source => {
      if (!this.displaySource || (source && !sameSource(source, this.displaySource))) return;
      this.clearDisplay('旧设备资料或访问权限已变更，请重新读取。');
      this.changeDetector?.markForCheck();
    }));
    this.subscriptions.add(route.paramMap?.subscribe(params => {
      if (!this.displaySource || this.matchesRoute(this.displaySource, params)) return;
      this.clearDisplay();
      if (params.has('sourceId')) void this.refresh();
      this.changeDetector?.markForCheck();
    }));
  }

  private matchesRoute(source: LegacySource, params = this.route.snapshot.paramMap): boolean {
    return params.get('sourceId') === source.sourceId && params.get('collection') === source.sourceCollection;
  }

  // The migration wizard also uses busy and generation. Invalidate only an open detail.
  private clearDisplay(message = ''): void {
    this.generation++;
    this.displaySource = undefined;
    this.selected = undefined;
    this.openingAuthorizationCode = false;
    this.error = message;
    this.busy = false;
  }

  get detail(): boolean { return this.route.snapshot.paramMap.has('sourceId'); }
  get step(): number {
    if (this.busy || this.preview) return 2;
    return this.syncResult ? 3 : 1;
  }

  async ionViewWillEnter(): Promise<void> {
    if (!this.data.auth?.accessToken) {
      this.reset();
      await this.nav.navigateRoot('/login');
      return;
    }
    if (this.detail) await this.refresh();
    else if (this.router.lastSuccessfulNavigation()?.extras.info === 'reverify') this.reset();
  }

  async refresh(): Promise<void> {
    if (!this.detail || (this.busy && this.displaySource && this.matchesRoute(this.displaySource))) return;
    this.clearDisplay();
    if (!this.data.auth?.accessToken) return;
    const generation = this.generation;
    const account = this.data.auth.uuid, epoch = this.data.sessionEpoch;
    this.busy = true;
    try {
      const source = this.displaySource = legacySource({
        sourceCollection: this.route.snapshot.paramMap.get('collection'),
        sourceId: this.route.snapshot.paramMap.get('sourceId'),
      });
      const cached = this.imports.cachedLayout?.(source);
      if (cached?.previewOnly && sameSource(cached, source) && cached.snapshot.layout?.data != null) {
        this.selected = cached;
      }
      this.changeDetector?.markForCheck();
      const record = await this.imports.detail(source, true);
      if (generation !== this.generation) return;
      if (!sameSource(record, source)) throw new Error('旧设备资料不匹配，请重新选择');
      this.selected = record;
    } catch (error) {
      if (generation === this.generation) {
        this.selected = undefined;
        this.error = this.message(error);
      }
    } finally {
      if (generation === this.generation) {
        if (!this.data.auth?.accessToken || this.data.sessionEpoch !== epoch || this.data.auth.uuid !== account
          || (this.displaySource && !this.matchesRoute(this.displaySource))) this.clearDisplay();
        this.busy = false;
        this.changeDetector?.markForCheck();
      }
    }
  }

  async sync(): Promise<void> {
    if (this.busy || (!this.preview && (!this.phone.trim() || !this.password))) return;
    const generation = ++this.generation;
    this.busy = true;
    this.error = '';
    this.showPassword = false;
    const input = { phone: this.phone.trim(), password: this.password };
    this.password = '';
    try {
      if (!this.preview) {
        const first = await this.imports.preview(input);
        input.password = '';
        if (generation !== this.generation) return;
        this.preview = this.checkPreview(first);
      }
      while (!this.preview.previewComplete) {
        const { authorization, nextPage }: LegacyImportPreview = this.preview;
        if (nextPage === null) throw new Error('设备列表读取不完整，请重新验证');
        const page = this.checkPreview(await this.imports.preview({ authorization, page: nextPage }));
        if (generation !== this.generation) return;
        if (page.authorization !== authorization || (page.nextPage !== null && page.nextPage <= nextPage)) {
          throw new Error('设备列表读取异常，请重新验证');
        }
        this.preview = page;
      }
      if (!this.preview.total) {
        this.preview = undefined;
        this.error = '此账号没有可迁入的自有设备';
        return;
      }

      let offset: number | null = this.syncResult?.nextOffset ?? 0;
      const results = this.syncResult?.results.slice() ?? [];
      do {
        if (Date.now() >= this.preview.expiresAt) {
          this.preview = undefined;
          throw new Error('迁移授权已失效，已同步的资料会保留。请重新验证。');
        }
        const response: LegacyImportSync = await this.imports.sync(this.preview.authorization, offset);
        if (generation !== this.generation) return;
        if (!Array.isArray(response.results) || !response.summary
          || (response.nextOffset !== null && (!Number.isSafeInteger(response.nextOffset) || response.nextOffset <= offset))) {
          throw new Error('同步响应不完整，请重试');
        }
        results.push(...response.results);
        this.syncResult = { ...response, results };
        this.changeDetector?.markForCheck();
        this.preview.expiresAt = response.expiresAt;
        offset = response.nextOffset;
      } while (offset !== null);
      // A finished batch can still contain saved records that need review.
      this.preview = undefined;
      this.phone = '';
      // The batch contains summaries only. With one source, open the saved
      // detail directly. Keep the receipt on the stack, including any notes.
      const saved = results.length === 1 && !results[0].code ? results[0].record : undefined;
      if (saved?.snapshot?.layout && ['layouter', 'dashboard', 'elements'].includes(saved.snapshot.layout.format)
        && this.syncResult?.summary.saved === 1 && this.syncResult.summary.failed === 0) {
        this.busy = false;
        try {
          await this.nav.navigateForward(legacyImportPath(legacySource(saved)));
        } catch {
          // The receipt and its manual entry point remain usable if navigation fails.
        }
      }
    } catch (error) {
      if (generation === this.generation) {
        this.error = this.message(error);
        if (!this.preview) this.syncResult = undefined;
      }
    } finally {
      input.password = '';
      if (generation === this.generation) {
        this.busy = false;
        this.changeDetector?.markForCheck();
      }
    }
  }

  canGetAuthorizationCode(record: LegacyImportRecord): boolean {
    return record.logicalDeviceId == null && this.canUse(record, 'key');
  }

  async getAuthorizationCode(): Promise<void> {
    const record = this.selected;
    if (!record || this.busy || this.openingAuthorizationCode || !this.data.auth?.accessToken ||
      !this.canGetAuthorizationCode(record)) return;
    const generation = this.generation;
    this.openingAuthorizationCode = true;
    this.error = '';
    this.changeDetector?.markForCheck();
    let info: object | undefined;
    try {
      const source = legacySource(record);
      if (!this.matchesRoute(source)) throw new Error('Source changed');
      info = requestLegacyKey(this.data, record);
      if (await this.nav.navigateForward('/guide/key', { queryParams: { ...source }, info })) return;
    } catch {
      // Keep the live layout editable and allow another explicit tap.
    }
    takeLegacyKeyRequest(info);
    if (generation === this.generation) {
      this.openingAuthorizationCode = false;
      this.error = '暂时无法打开授权码页面，请重试';
      this.changeDetector?.markForCheck();
    }
  }

  async connect(method: 'key' | 'ble'): Promise<void> {
    if (!this.selected || this.busy || !this.data.auth?.accessToken || !this.matchesRoute(this.selected)
      || this.openingAuthorizationCode || (method === 'ble' && !this.allowBle)) return;
    if (!this.canUse(this.selected, method)) return;
    await this.nav.navigateForward('/guide/' + method, {
      queryParams: {
        sourceCollection: this.selected.sourceCollection,
        sourceId: this.selected.sourceId,
      },
    });
  }

  issueText(issue: LegacyImportIssue): string {
    if (!issue || typeof issue.code !== 'string') return '这项资料没有同步完整，请重新核对。';
    const reason = Object.prototype.hasOwnProperty.call(ISSUE_LABELS, issue.code)
      ? ISSUE_LABELS[issue.code] : '请核对原设备资料';
    const path = typeof issue.path === 'string' ? issue.path : '';
    const component = /^(?:layout\.)?(?:dashboard|elements)(?:\.|\[)(\d{1,4})(?:\]|\.|$)/.exec(path);
    if (component) return `第 ${Number(component[1]) + 1} 个组件 · ${reason}`;
    if (path === 'config.customName') return '未复制自定义名称，暂用原设备名称。';
    if (path === 'device.deviceName') return '请核对旧设备标识。';
    if (path === 'device.deviceType') return '请核对旧设备类型。';
    if (path === 'config.disabled') return '请核对原设备的启用状态。';
    if (path.startsWith('layout')) return '原界面 · ' + reason;
    if (path.startsWith('parameters.')) return '设备参数 · ' + reason;
    return reason;
  }

  // An omitted display option does not prevent enrolling the device. Use
  // the same gate as the actual buttons, including existing BLE receipts.
  needsCheck(record: LegacyImportRecord): boolean {
    return !record.previewOnly && !record.snapshot.disabled && !this.canUse(record, record.logicalDeviceId?.startsWith('ble_') ? 'ble' : 'key');
  }

  reviewText(record: LegacyImportRecord): string {
    if (record.snapshot.disabled) return '旧设备已禁用，请先解除禁用';
    if (this.needsCheck(record)) return '接入前需核对设备信息，请打开详情';
    return '资料已保存，点开查看同步说明';
  }

  private checkPreview(value: LegacyImportPreview): LegacyImportPreview {
    if (!value?.authorization || !Array.isArray(value.items) || !Array.isArray(value.issues)
      || typeof value.previewComplete !== 'boolean' || !Number.isSafeInteger(value.total)
      || !Number.isSafeInteger(value.expiresAt)
      || (value.nextPage !== null && (!Number.isSafeInteger(value.nextPage) || value.nextPage < 0))
      || (value.previewComplete && value.nextPage !== null)) throw new Error('迁移预览响应不完整');
    for (const item of value.items) {
      legacySource(item);
      if (!item.snapshot || typeof item.snapshot.displayName !== 'string') throw new Error('设备资料不完整');
    }
    return value;
  }

  private message(error: unknown): string {
    const code = error instanceof GatewayHttpError ? error.code
      : error instanceof HttpErrorResponse ? error.error?.errorCode : undefined;
    const status = error instanceof GatewayHttpError ? error.httpStatus
      : error instanceof HttpErrorResponse ? error.status : undefined;
    if (code === 'LEGACY_CREDENTIALS_INVALID') return '旧账号手机号或密码有误，请重新输入';
    if (code === 'LEGACY_SERVICE_UNAVAILABLE') return '暂时无法连接旧点灯服务，请稍后重试';
    if (code === 'LEGACY_SYNC_BUSY') return '上次请求仍在处理中，请稍后重试';
    if (code === 'LEGACY_SCOPE_TOO_LARGE') return '设备数量超过 5000 台，暂时无法同步';
    if (status === 429) return '验证尝试过于频繁，请稍后重试';
    if (code === 'LEGACY_AUTH_EXPIRED' || code === 'LEGACY_AUTH_INVALID') {
      this.preview = undefined;
      return '迁移授权已失效，已同步的资料会保留。请重新验证。';
    }
    if (error instanceof GatewayHttpError || error instanceof HttpErrorResponse) {
      if (this.detail && status !== undefined && [0, 408, 502, 503, 504].includes(status)) {
        return '暂时连不上服务，本机还没有可预览的设备界面。请在网络恢复后重新读取资料。';
      }
      if (status === 0) return '网络请求失败，请重试';
      if (status === 400) return '请检查旧账号信息后重新验证';
      if (status === 403) return '当前账号无权迁入这些设备';
      return '读取或同步旧设备资料失败，请稍后重试';
    }
    return error instanceof Error ? error.message : '读取失败，请重试';
  }

  reset(): void {
    this.clearDisplay();
    this.password = '';
    this.phone = '';
    this.sheet = undefined;
    this.preview = undefined;
    this.syncResult = undefined;
    this.showPassword = false;
  }

  ionViewWillLeave(): void {
    // Keep the completed list when returning from an individual device.
    if (this.step === 3) this.sheet = undefined;
    else this.reset();
  }
  ngOnDestroy(): void { this.reset(); this.subscriptions.unsubscribe(); }
}
