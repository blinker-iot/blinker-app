import { HttpErrorResponse } from '@angular/common/http';
import { GatewayHttpError } from '../../core/model/response.model';
import { CommonModule } from '@angular/common';
import { environment } from 'src/environments/environment';
import { ChangeDetectionStrategy, ChangeDetectorRef, Component, OnDestroy, ViewChild } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, Router, RouterModule } from '@angular/router';
import { AlertController, IonHeader, IonToolbar, IonButtons, IonBackButton, IonTitle, IonContent, IonModal, IonProgressBar, NavController } from '@ionic/angular/standalone';
import { Subscription } from 'rxjs';
import { ThemeLinkService } from '../../core/services/theme-link';
import type { MenuListItem } from '../../core/components/menu-list/menu-list';
import {
  LegacyDeviceTheme, LegacyImportIssue, LegacyImportPreview, LegacyImportRecord, LegacyImportSync, LegacySource,
  legacyImportPath, legacySource, canUseLegacySource, canStartLegacyCanvas,
} from '../../core/model/legacy-import.model';
import { DataService } from '../../core/services/data.service';
import { accountLabel } from '../../core/model/account-hint';
import { LegacyDeviceThemeService } from '../../core/services/legacy-device-theme.service';
import { isLogicalDeviceReferenceId } from '../../core/protocol/device-v2/logical-device-reference';
import { LegacyImportService } from '../../core/services/legacy-import.service';
import { sameSource } from '../../core/services/legacy-layout-preview';
import { ImportedLayoutComponent } from '../../device/imported-layout/imported-layout';
import { requestLegacyKey, takeLegacyKeyRequest } from './legacy-key-request';
import { inactiveOwnerHint } from './legacy-access-feedback';

const ISSUE_LABELS: Record<string, string> = {
  source_unavailable: '来源已不可用，请重新核对旧账号设备归属',
  SOURCE_UNAVAILABLE: '来源已不可用，请重新核对旧账号设备归属',
  LEGACY_DEVICE_CONSUMED: '设备来源已注销，无法重复迁入',
  LEGACY_DEVICE_OWNERSHIP_CONFLICT: '与首次迁入时的账号不一致',
  LEGACY_DEVICE_OWNER_INACTIVE: inactiveOwnerHint,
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
  imports: [CommonModule, FormsModule, RouterModule, IonHeader, IonToolbar, IonButtons, IonBackButton, IonTitle, IonContent, IonModal, IonProgressBar, ImportedLayoutComponent],
  templateUrl: './legacy-device-migration.page.html',
  styleUrls: ['./legacy-device-migration.page.scss'],
})
export class LegacyDeviceMigrationPage implements OnDestroy {
  @ViewChild(ImportedLayoutComponent) originalEditor?: ImportedLayoutComponent;
  private get guardOriginalEdit(): boolean {
    return this.detail && !!this.selected && !this.selected.previewOnly && !this.selected.snapshot.disabled
      && !this.linkedReadOnly(this.selected)
      && !!this.displaySource && sameSource(this.selected, this.displaySource)
      && !!this.data.auth?.accessToken && this.data.auth.uuid === this.observedAccount
      && this.data.sessionEpoch === this.observedEpoch && this.matchesRoute(this.selected);
  }
  canDeactivate(): boolean | Promise<boolean> {
    if (this.confirmLeavingSync) {
      return this.exitDecision ??= this.askToLeaveSync().finally(() => { this.exitDecision = undefined; });
    }
    if (!this.guardOriginalEdit || !this.originalEditor) return true;
    const record = this.selected, editor = this.originalEditor;
    const result = editor.canDeactivate();
    if (typeof result === 'boolean') return !this.guardOriginalEdit || result;
    return result.then(allowed => !this.guardOriginalEdit || this.selected !== record
      || this.originalEditor !== editor || allowed);
  }
  private exitDecision?: Promise<boolean>;
  private leaveAlert?: HTMLIonAlertElement;
  private get confirmLeavingSync(): boolean {
    return !this.detail && this.savingBatch && this.accountReady;
  }

  private async askToLeaveSync(): Promise<boolean> {
    if (!this.alerts) return false;
    const generation = this.generation;
    try {
      const alert = await this.alerts.create({
        header: '设备资料正在保存',
        message: '离开后，已保存的设备不会撤回，正在保存的这批也可能完成。请先到首页刷新核对，再决定是否重新迁入。',
        buttons: [{ text: '留在此页', role: 'cancel' }, { text: '离开', role: 'leave' }],
      });
      if (generation !== this.generation || !this.confirmLeavingSync) {
        alert.remove();
        return generation !== this.generation;
      }
      this.leaveAlert = alert;
      const dismissed = alert.onDidDismiss();
      await alert.present();
      if (generation !== this.generation || !this.confirmLeavingSync) await alert.dismiss(undefined, 'settled');
      const { role } = await dismissed;
      if (generation !== this.generation) return true;
      if (role !== 'leave') return false;
      // Do not dispatch later batches while the route transition is still pending.
      this.leaveAlert = undefined;
      this.reset();
      return true;
    } catch {
      return !this.accountReady;
    } finally {
      this.leaveAlert = undefined;
    }
  }

  get accountReady(): boolean {
    const auth = this.data.auth;
    return !!auth?.accessToken && !!auth.uuid && auth.uuid === this.observedAccount
      && this.data.sessionEpoch === this.observedEpoch
      && this.data.user?.id === auth.uuid;
  }

  get loginPending(): boolean {
    return this.accountReady && !this.data.isAuthCommitted;
  }

  // Keep a completed page or batch. Only a new user action can start the next one.
  private canContinueSync(preview: LegacyImportPreview): boolean {
    if (!Number.isSafeInteger(preview.expiresAt) || Date.now() >= preview.expiresAt) {
      this.preview = undefined;
      throw new Error('迁移授权已失效，已同步的资料会保留。请重新验证。');
    }
    if (!this.loginPending) return true;
    this.error = '同步期间登录状态发生了变化。请核对接收账号后再继续。';
    return false;
  }

  get destination(): string {
    if (!this.accountReady) return '请到「我的」核对新版账号';
    return accountLabel(this.data.user, this.observedAccount) || '当前登录的新版账号';
  }

  get conflicts(): number {
    return this.syncResult?.results.filter(r => r.code === 'LEGACY_DEVICE_OWNERSHIP_CONFLICT').length ?? 0;
  }

  get ownerNotice(): string {
    return this.syncResult?.results.some(r => r.code === 'LEGACY_DEVICE_OWNER_INACTIVE') ? inactiveOwnerHint : '';
  }

  private readonly previewNames = new Map<string, string>();
  failureName(result: LegacyImportSync['results'][number]): string {
    return this.previewNames.get(result.sourceCollection + '/' + result.sourceId) || '旧设备';
  }

  savingBatch = false;
  readonly allowBle = environment.deployment.directAccess;
  phone = '';
  password = '';
  busy = false;
  error = '';
  preview?: LegacyImportPreview;
  syncResult?: LegacyImportSync;
  showPassword = false;
  readonly steps = ['验证账号', '同步资料', '同步结果', '应用主题'];
  themeChoice: LegacyDeviceTheme = 'legacy';
  openingTheme = false;
  sheet?: '保存失败';
  choosingTheme = false;
  checkingDirectory = false;
  showAccountForm = false;
  directoryFailed = false;
  private savedBatch?: LegacySource[];
  private appliedTheme?: LegacyDeviceTheme;
  private themeSaveFailed = false;
  private themeVisit = 0;
  private returningHome = false;
  selected?: LegacyImportRecord;
  modernPending = false;
  openingConnection = false;
  openingAuthorizationCode = false;
  readonly path = legacyImportPath;
  readonly canUse = canUseLegacySource;
  readonly canStartCanvas = canStartLegacyCanvas;
  get needsDirectoryRetry(): boolean {
    return !this.showAccountForm && (this.directoryFailed || this.imports.directoryIncomplete);
  }
  get existingCount(): number {
    if (this.detail || !this.accountReady || this.showAccountForm || this.checkingDirectory || this.needsDirectoryRetry) return 0;
    return this.imports.records.value.filter(r => !r.previewOnly).length;
  }
  get themeApplied(): boolean { return this.appliedTheme === this.themeChoice; }
  get linkedThemes(): boolean { return !!this.link?.enabled?.(); }
  get themeCount(): number { return this.savedBatch?.length ?? 0; }
  get hasFailures(): boolean { return !!this.syncResult?.summary.failed || !!this.ownerNotice; }
  private generation = 0;
  private observedEpoch: number;
  private observedAccount?: string;
  private displaySource?: LegacySource;
  private observedTarget?: string;
  private readonly subscriptions = new Subscription();

  constructor(
    private readonly imports: LegacyImportService,
    private readonly data: DataService,
    private readonly route: ActivatedRoute,
    private readonly nav: NavController,
    private readonly router: Router,
    private readonly changeDetector?: ChangeDetectorRef,
    private readonly themes?: LegacyDeviceThemeService,
    private readonly alerts?: AlertController,
    private readonly link?: ThemeLinkService,
  ) {
    this.observedEpoch = data.sessionEpoch;
    this.observedAccount = data.auth?.uuid;
    this.subscriptions.add(data.userDataLoader?.subscribe(() => this.changeDetector?.markForCheck()));
    this.subscriptions.add(data.deviceDataLoader?.subscribe(() => {
      this.rememberListedTarget();
      this.changeDetector?.markForCheck();
    }));
    this.subscriptions.add(data.deviceLoadError?.subscribe(() => this.changeDetector?.markForCheck()));
    this.subscriptions.add(data.userLoadError?.subscribe(() => this.changeDetector?.markForCheck()));
    this.subscriptions.add(data.authCommitCompleted?.subscribe(epoch => {
      if (epoch === this.observedEpoch) this.changeDetector?.markForCheck();
    }));
    this.subscriptions.add(data.authDataChanged.subscribe(() => {
      if (!data.auth?.accessToken || data.sessionEpoch !== this.observedEpoch ||
        ((this.observedAccount || this.displaySource) && data.auth.uuid !== this.observedAccount)) {
        this.reset();
        this.changeDetector?.markForCheck();
        void this.nav.navigateRoot(data.auth?.accessToken ? '/home/device' : '/login');
      }
      this.observedEpoch = data.sessionEpoch;
      this.observedAccount = data.auth?.uuid;
      this.changeDetector?.markForCheck();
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
    this.observedTarget = undefined;
    this.selected = undefined;
    this.modernPending = false;
    this.openingConnection = false;
    this.openingAuthorizationCode = false;
    this.error = message;
    this.busy = false;
  }

  get detail(): boolean { return this.route.snapshot.paramMap.has('sourceId'); }
  get step(): number {
    if (this.busy || this.preview) return 2;
    if (this.choosingTheme) return 4;
    return this.syncResult ? 3 : 1;
  }

  useAnotherAccount(): void {
    this.reset();
    this.imports.clearInterrupted?.();
    this.showAccountForm = true;
  }

  protected async checkDirectory(): Promise<void> {
    if (this.detail || !this.data.auth?.accessToken || !this.imports.load || this.checkingDirectory) return;
    const generation = this.generation;
    this.checkingDirectory = true;
    this.directoryFailed = false;
    try {
      await this.imports.load();
    } catch {
      if (generation === this.generation) this.directoryFailed = true;
    } finally {
      if (generation === this.generation) {
        this.checkingDirectory = false;
        this.changeDetector?.markForCheck();
      }
    }
  }

  readonly samples = [{ id: 'home', label: '主页' }, { id: 'device', label: '设备界面' }] as const;
  picture?: { src: string; title: string };

  async goHome(): Promise<void> {
    if (this.detail || this.busy || this.openingTheme) return;
    try { if (await this.nav.navigateRoot('/home/device')) return; } catch { /* retry below */ }
    this.error = '暂时无法返回首页，请重试。';
  }

  async showSaved(): Promise<void> {
    if (!this.accountReady || this.loginPending || this.detail || this.busy || this.checkingDirectory
      || this.showAccountForm || this.needsDirectoryRetry) return;
    const records = this.imports.records.value.filter(r => !r.previewOnly);
    if (!records.length) return;
    this.startThemes(records);
  }

  private startThemes(sources: readonly LegacySource[]): void {
    if (!sources.length || this.detail) return;
    this.themeSaveFailed = false;
    this.appliedTheme = undefined;
    this.savedBatch = sources.map(legacySource);
    this.password = this.phone = this.error = '';
    this.sheet = undefined;
    this.themeChoice = 'legacy';
    this.choosingTheme = true;
  }

  private savedSources(): LegacySource[] {
    const sourceMap = new Map<string, LegacySource>();
    for (const result of this.syncResult?.results ?? []) {
      if (result.code || result.record?.previewOnly) continue;
      try {
        const source = legacySource(result.record ?? result);
        if ((result.sourceId != null && result.sourceId !== source.sourceId)
            || (result.sourceCollection && result.sourceCollection !== source.sourceCollection)) continue;
        sourceMap.set(this.path(source), source);
      } catch { /* An invalid source must not pick a device by display name. */ }
    }
    return [...sourceMap.values()];
  }

  private listed(sources: readonly LegacySource[]): boolean {
    const live = new Set(this.imports.records.value.filter(row => !row.previewOnly).map(this.path));
    return sources.every(source => live.has(this.path(source)));
  }

  async chooseBatch(): Promise<void> {
    if (!this.syncResult || !this.accountReady || this.openingTheme || this.detail || this.checkingDirectory) return;
    const generation = this.generation;
    const saved = this.savedSources();
    if (!saved.length || saved.length !== this.syncResult.summary.saved) {
      this.error = '已保存的数量与设备清单不一致。请返回首页核对，再从已迁入设备设置主题。';
      return;
    }
    if (!this.listed(saved) || this.syncResult.results.some(row => !row.code && !row.record)) {
      await this.checkDirectory();
      if (generation !== this.generation) return;
      if (this.directoryFailed || !this.accountReady || !this.syncResult || !this.listed(saved)) {
        this.error = '设备资料已保存，暂时无法读取清单，请重试。';
        return;
      }
    }
    this.startThemes(saved);
  }

  backToDevices(): void {
    this.picture = undefined;
    this.themeSaveFailed = false;
    this.appliedTheme = undefined;
    this.savedBatch = undefined;
    this.choosingTheme = false;
    this.openingTheme = false;
    this.returningHome = false;
    this.error = '';
  }

  private rememberListedTarget(): void {
    const id = this.selected?.logicalDeviceId;
    if (id && this.data.device?.list?.includes(id)) this.observedTarget = id;
  }

  private get directoryPending(): boolean {
    // Cached and share-only inventories do not establish ownership.
    return this.data.ownedDeviceCount === null || !!this.data.deviceLoadError?.value || !!this.data.userLoadError?.value;
  }

  protected linkedReadOnly(record: LegacyImportRecord): boolean {
    // A first registration can legitimately precede its card. Do not mistake
    // a withdrawn/disabled card for that interval. The URL can only restrict
    // actions; a live, unique owner match is required to restore them.
    const sourceOnly = this.route.snapshot.queryParamMap?.get('view') === 'source';
    const id = record.logicalDeviceId;
    if (!id) return sourceOnly;
    if (this.directoryPending) return true;
    return !!(sourceOnly || this.observedTarget === id || this.data.device?.list?.includes(id))
      && !this.managedDeviceId(record);
  }

  protected managedDeviceId(record: LegacyImportRecord): string | undefined {
    // A migration receipt alone cannot establish access to a registered device.
    const id = record.logicalDeviceId;
    if (record.previewOnly || record.snapshot.disabled || this.directoryPending || !isLogicalDeviceReferenceId(id)) return;
    const directory = this.data.device;
    const card = directory?.dict?.[id];
    if (!directory?.list?.includes(id) || card?.deviceName !== id || card.config?.isShared !== false
      || card.config.disabled !== false || card.config.isPreview) return;
    const links = this.imports.records.value.filter(row => row.logicalDeviceId === id);
    if (links.length === 1 && !links[0].previewOnly && sameSource(links[0], record)) return id;
  }

  async openWithTheme(): Promise<void> {
    const sources = this.savedBatch;
    if (!sources?.length || this.detail || !this.choosingTheme || this.openingTheme
        || this.busy || this.checkingDirectory || !this.accountReady || this.loginPending) return;
    this.openingTheme = true;
    this.error = '';
    try {
      if (!this.themeApplied && this.themeSaveFailed && this.directoryFailed) {
        const visit = this.themeVisit;
        await this.checkDirectory();
        if (visit !== this.themeVisit || sources !== this.savedBatch || !this.accountReady || this.loginPending) return;
        if (this.directoryFailed) {
          this.error = '暂时无法核对设备清单，请重试，无需再次登录。';
          return;
        }
      }
      // A failed navigation must not repeat an already successful home and batch write.
      if (!this.themeApplied) {
        if (!this.listed(sources)) {
          this.error = '设备清单已变化，请返回首页刷新，重新打开已迁入的设备。';
          return;
        }
        this.appliedTheme = undefined;
        if (!this.themes?.saveBatch(sources, this.themeChoice, () => !!this.link?.applyImport(this.themeChoice))) {
          this.themeSaveFailed = true;
          this.error = '主题未能全部保存，部分主题可能未恢复。请检查本机存储空间后重试，无需再次登录。';
          return;
        }
        this.appliedTheme = this.themeChoice;
        this.themeSaveFailed = false;
      }
      this.returningHome = true;
      if (await this.nav.navigateRoot('/home/device')) return;
    } catch { /* A failed return must not trigger another synchronization. */ }
    finally {
      if (sources === this.savedBatch) {
        this.returningHome = false;
        this.openingTheme = false;
        this.changeDetector?.markForCheck();
      }
    }
    if (sources === this.savedBatch) this.error = '主题已保存，暂时无法返回首页。请重试。';
  }

  async ionViewWillEnter(): Promise<void> {
    if (!this.data.auth?.accessToken) {
      this.reset();
      await this.nav.navigateRoot('/login');
      return;
    }
    if (this.detail) await this.refresh();
    else if (this.router.lastSuccessfulNavigation()?.extras.info === 'reverify') this.useAnotherAccount();
    else if (this.themeSaveFailed && this.savedBatch) {
      const sources = this.savedBatch, visit = this.themeVisit;
      if (!this.accountReady) { this.reset(); return; }
      await this.checkDirectory();
      if (visit !== this.themeVisit || sources !== this.savedBatch) return;
      if (!this.accountReady) { this.reset(); return; }
      this.error = this.directoryFailed
        ? '暂时无法核对设备清单。已保留你的选择，请重试，无需再次登录。'
        : !this.listed(sources)
          ? '设备清单已变化，未应用主题。请返回首页核对已迁入的设备。'
          : '部分主题可能未恢复。已保留你的选择，可重试，无需再次登录。';
    } else if (!this.busy && !this.syncResult && !this.preview && !this.choosingTheme && !this.phone && !this.password) {
      const paused = this.imports.takeInterrupted?.();
      if (paused) {
        this.preview = paused.preview;
        this.syncResult = paused.receipt;
        paused.names?.forEach((name, key) => this.previewNames.set(key, name));
        this.error = '上次同步尚未完成。可继续同步，无需再输入旧账号密码。';
      } else if (!this.showAccountForm) {
        await this.checkDirectory();
      }
    }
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
        this.displayDetail(cached);
      }
      this.changeDetector?.markForCheck();
      const record = await this.imports.detail(source, true);
      if (generation !== this.generation) return;
      if (!sameSource(record, source)) throw new Error('旧设备资料不匹配，请重新选择');
      this.displayDetail(record);
      this.rememberListedTarget();
    } catch (error) {
      if (generation === this.generation) {
        this.selected = undefined;
        this.modernPending = false;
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
    if (this.detail || this.busy || this.openingTheme || this.checkingDirectory || this.choosingTheme || (this.syncResult && !this.preview)
      || (!this.preview && (!this.phone.trim() || !this.password))) return;
    if (!this.accountReady) {
      this.password = '';
      this.error = '请先到「我的」核对新版账号，再填写旧版账号。';
      return;
    }
    if (this.loginPending) return;
    const generation = ++this.generation;
    this.busy = true;
    this.error = '';
    this.showPassword = false;
    const input = { phone: this.phone.trim(), password: this.password };
    this.password = '';
    try {
      if (!this.preview) {
        this.imports.clearInterrupted?.();
        this.previewNames.clear();
        const first = await this.imports.preview(input);
        input.password = '';
        if (generation !== this.generation || !this.accountReady) return;
        this.preview = this.checkPreview(first);
      }
      while (!this.preview.previewComplete) {
        const { authorization, nextPage }: LegacyImportPreview = this.preview;
        if (nextPage === null) throw new Error('设备列表读取不完整，请重新验证');
        if (!this.canContinueSync(this.preview)) return;
        const value = await this.imports.preview({ authorization, page: nextPage });
        if (generation !== this.generation || !this.accountReady) return;
        const page = this.checkPreview(value);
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
      this.savingBatch = true;
      do {
        if (!this.canContinueSync(this.preview)) return;
        const response: LegacyImportSync = await this.imports.sync(this.preview.authorization, offset);
        if (generation !== this.generation || !this.accountReady) return;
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
      // The result step is useful only when there are failures to explain.
      if (this.syncResult.summary.saved && !this.hasFailures) await this.chooseBatch();
    } catch (error) {
      if (generation === this.generation) {
        this.error = this.message(error);
        if (!this.preview && this.syncResult) this.phone = '';
      }
    } finally {
      input.password = '';
      if (generation === this.generation) {
        this.savingBatch = false;
        void this.leaveAlert?.dismiss(undefined, 'settled');
        this.busy = false;
        this.changeDetector?.markForCheck();
      }
    }
  }

  private displayDetail(record: LegacyImportRecord): void {
    this.selected = record;
    // Cached snapshots are always disabled for safety. They can still show
    // the saved pending theme, but cannot grant any menu or editor action.
    const auth = this.data.auth;
    this.modernPending = record.logicalDeviceId == null && !this.linkedReadOnly(record)
      && (record.previewOnly === true || !record.snapshot.disabled)
      && !!auth?.accessToken && !!auth.uuid && auth.uuid === this.observedAccount
      && this.data.sessionEpoch === this.observedEpoch && this.matchesRoute(record)
      && this.themes?.read(record) === 'modern';
  }

  get detailMenu(): MenuListItem[] {
    const record = this.selected;
    if (!record || record.snapshot.disabled || record.previewOnly || this.linkedReadOnly(record)) return [];
    const items: MenuListItem[] = [];
    const disabled = this.busy || this.openingAuthorizationCode || this.openingConnection;
    if (this.canUse(record, 'key')) {
      items.push({ id: 'key', icon: 'fa-key', disabled,
        title: record.logicalDeviceId ? '继续网络接入' : '获取网络接入授权码',
        description: '将授权码写入新版固件后，等待设备联网。' });
    }
    if (this.allowBle && this.canUse(record, 'ble')) {
      items.push({ id: 'ble', icon: 'fa-signal-stream', disabled,
        title: record.logicalDeviceId ? '恢复蓝牙注册' : '蓝牙接入' });
    }
    if (this.managedDeviceId(record)) {
      items.push({ id: 'settings', title: '设备设置', disabled });
    }
    return items;
  }

  selectDetailItem(item: MenuListItem): void {
    const record = this.selected;
    if (!record || item.disabled || !this.canOpenDetail(record)) return;
    if (item.id === 'key' && this.canGetAuthorizationCode(record)) {
      void this.getAuthorizationCode();
    } else if (item.id === 'key' || item.id === 'ble' || item.id === 'settings') {
      void this.connect(item.id);
    }
  }

  private canOpenDetail(record: LegacyImportRecord): boolean {
    return !this.busy && !this.openingAuthorizationCode && !this.openingConnection && !this.linkedReadOnly(record) &&
      !!this.data.auth?.accessToken && this.data.auth.uuid === this.observedAccount &&
      this.observedEpoch === this.data.sessionEpoch && this.matchesRoute(record);
  }

  canGetAuthorizationCode(record: LegacyImportRecord): boolean {
    return record.logicalDeviceId == null && !this.linkedReadOnly(record) && this.canUse(record, 'key');
  }

  async getAuthorizationCode(): Promise<void> {
    const record = this.selected;
    if (!record || !this.canOpenDetail(record) || !this.canGetAuthorizationCode(record)) return;
    const generation = this.generation;
    this.openingAuthorizationCode = true;
    this.error = '';
    this.changeDetector?.markForCheck();
    let info: object | undefined;
    try {
      const source = legacySource(record);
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

  async connect(method: 'key' | 'ble' | 'settings' | 'device', record = this.selected): Promise<void> {
    if (!record || record !== this.selected || !this.canOpenDetail(record) || (method === 'ble' && !this.allowBle)) return;
    // The registration receipt can precede the home card. Recheck the live
    // association on tap, just as we do when opening device settings.
    const managed = method === 'settings' || method === 'device';
    const id = managed && this.managedDeviceId(record);
    if (managed ? !id : !this.canUse(record, method)) return;
    const generation = this.generation;
    this.openingConnection = true;
    this.error = '';
    try {
      const opened = id ? await this.nav.navigateForward((method === 'device' ? '/device/' : '/device-manager/') + id)
        : await this.nav.navigateForward('/guide/' + method, { queryParams: { ...legacySource(record) } });
      if (opened) return;
    } catch {
      // As with a cancelled key request, keep the current detail available.
    }
    if (generation === this.generation) {
      this.openingConnection = false;
      this.error = method === 'device' ? '暂时无法打开设备，请重试' : '暂时无法打开设备接入页面，请重试';
      this.changeDetector?.markForCheck();
    }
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
      const name = item.snapshot.displayName.trim();
      if (name) this.previewNames.set(item.sourceCollection + '/' + item.sourceId, name.slice(0, 100));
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
    if (code === 'LEGACY_SCOPE_TOO_LARGE') {
      this.preview = undefined;
      return '设备数量超过 5000 台，暂时无法同步';
    }
    if (code === 'LEGACY_PREVIEW_PAGE_INVALID' || code === 'LEGACY_PREVIEW_INCOMPLETE'
      || code === 'LEGACY_SYNC_OFFSET_INVALID') {
      this.preview = undefined;
      return '同步进度已失效。已保存的资料会保留，请先在首页核对，再重新验证。';
    }
    if (code === 'LEGACY_DEVICE_OWNERSHIP_CONFLICT') {
      this.preview = undefined;
      return '请使用首次迁入时的新版账号和原点灯 2.0 账号，已迁入的设备可在首页查看。';
    }
    if (code === 'LEGACY_DEVICE_OWNER_INACTIVE') {
      this.preview = undefined;
      return inactiveOwnerHint;
    }
    if (status === 401 || status === 403) this.preview = undefined;
    if (this.detail && (status === 425 || status === 429)) {
      return '暂时无法读取旧设备资料，本机还没有可预览的设备界面。请稍后重新读取。';
    }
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
    this.savingBatch = false;
    this.checkingDirectory = false;
    this.directoryFailed = false;
    this.showAccountForm = false;
    this.themeChoice = 'legacy';
    void this.leaveAlert?.dismiss(undefined, 'reset');
    this.previewNames.clear();
    this.backToDevices();
    this.password = '';
    this.phone = '';
    this.sheet = undefined;
    this.preview = undefined;
    this.syncResult = undefined;
    this.showPassword = false;
  }

  ionViewWillLeave(): void {
    this.themeVisit++;
    this.picture = undefined;
    // Only a confirmed page can resume. The server can return that next
    // preview page again, but a pending save must never be replayed here.
    if (!this.detail && !this.savingBatch && this.accountReady && this.preview
      && (!this.busy || (!this.syncResult && !this.preview.previewComplete && this.preview.nextPage !== null))) {
      this.imports.rememberInterrupted?.(this.preview, this.syncResult, this.previewNames);
    }
    if (!this.returningHome && this.step >= 3) {
      this.sheet = undefined;
    } else this.reset();
  }

  ngOnDestroy(): void { this.reset(); this.subscriptions.unsubscribe(); }
}
