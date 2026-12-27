import { CommonModule } from '@angular/common';
import { Component, NgZone, OnDestroy, signal, ViewChild } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { IonBackButton, IonButtons, IonContent, IonHeader, IonSpinner, IonTitle, IonToolbar } from '@ionic/angular/standalone';
import { Subscription } from 'rxjs';
import { API } from '../../../configs/api.config';
import { historyReading, STATE_HISTORY_PAGE_LIMIT } from '../../../core/device-v2/state-history';
import { assertDeviceV2AccountContext, captureDeviceV2AccountContext, DeviceV2AccountContext } from '../../../core/device-v2/account-scope';
import { capabilityDisplayName, deviceDisplayName } from '../../../core/device-v2/display-metadata';
import { HistoryWindow, historyEndInput, historyLocalText, historyWindow, parseHistoryEnd, shiftHistoryWindow } from '../../../core/device-v2/history-window';
import { PeriodicHistoryDetail, PeriodicHistoryItem, PeriodicHistoryPolicyInput, periodicHistoryCurves,
  PERIODIC_HISTORY_VIEW_LIMIT } from '../../../core/device-v2/periodic-history';
import { GatewayHttpError } from '../../../core/model/response.model';
import { AppVisibilityService } from '../../../core/services/app-visibility.service';
import { DataService } from '../../../core/services/data.service';
import { DeviceV2PeriodicHistoryService } from '../../../core/services/device-v2-periodic-history.service';
import { waitForDevicePageBootstrap } from '../../../core/device-v2/device-page-bootstrap';
import { historyFieldLabeler, selectedHistoryField } from '../device-storage/history-field-labels';
import { historyLinkInfo, StorageFilter, takeHistoryVisit } from '../device-storage/history-navigation';
import { trackHistoryTail } from '../device-storage/history-tail-anchor';

const DAY = 86400000;
const SAMPLE_TYPES = ['', '有符号整数', '无符号整数', '单精度', '双精度'];
const DEFAULT_QUERY = { rangeMs: DAY, key: '', from: 0, to: 0, endInput: '' };
function accessDenied(error: unknown): boolean {
  return error instanceof GatewayHttpError && [403, 404].includes(error.httpStatus);
}
// Both reads have a timeout. A temporary failure must not abort the other
// response before it can report lost access. A denial still ends both now.
function readFailure(error: unknown): undefined {
  if (accessDenied(error)) throw error;
  return undefined;
}
const PHASE_LABELS: Record<PeriodicHistoryDetail['runtime']['phase'], string> = {
  disabled: '记录未启用', waiting: '设置已保存，等待在线样本', active: '已收到归档样本',
  capacity: '暂未记录：资源或报文容量受限', cadence: '暂未记录：当前采样频率不兼容',
  unavailable: '暂未记录：设备或实时能力不可用', 'storage-error': '归档存储异常，实时与控制不受影响',
  'source-error': '实时来源异常，等待恢复', 'manifest-changed': '设备能力已变化，请核对记录设置',
};
@Component({
  selector: 'app-device-trends', templateUrl: './device-trends.page.html', styleUrls: ['./device-trends.page.scss'],
  imports: [CommonModule, FormsModule, RouterLink, IonBackButton, IonButtons, IonContent, IonHeader, IonSpinner, IonTitle, IonToolbar],
})
export class DeviceTrendsPage implements OnDestroy {
  @ViewChild(IonContent, { static: true }) private content?: IonContent;
  id = '';
  readonly ranges = [{ value: 3600000, label: '1 小时' }, { value: DAY, label: '24 小时' }, { value: 7 * DAY, label: '7 天' }];
  readonly viewLimit = PERIODIC_HISTORY_VIEW_LIMIT;
  readonly state = signal({ busy: false, ready: false, detail: null as PeriodicHistoryDetail | null,
    rows: [] as PeriodicHistoryItem[], ...DEFAULT_QUERY, nextCursor: null as string | null,
    overflowFields: [] as Pick<PeriodicHistoryItem, 'key' | 'type'>[],
    draftEnabled: false, draftKeys: [] as string[], writeBlocked: false, error: '', notice: '' });
  private readonly subscriptions = new Subscription();
  private account?: DeviceV2AccountContext;
  private bootstrap?: AbortController;
  private controller?: AbortController;
  private generation = 0;
  private visible = false;
  private destroyed = false;
  private readonly foreground = signal(true);
  // This is only an uncertainty guard, not a replay queue. No request body or
  // account data is persisted; recovery always reads the authoritative policy.
  private pendingSave?: DeviceV2AccountContext & { deviceId: string };
  // Read failures require a user action; uncertain saves still recover by reading.
  private readFailed = false;
  private metadataDenied = false;
  private appliedEndInput = '';
  private storageFilter?: StorageFilter;

  constructor(private readonly route: ActivatedRoute, private readonly data: DataService,
    private readonly history: DeviceV2PeriodicHistoryService, visibility: AppVisibilityService, private readonly router?: Router,
    private readonly zone?: NgZone) {
    this.subscriptions.add(data.authDataChanged.subscribe(() => {
      this.discardUnrelatedSave();
      if (this.account && !this.accountCurrent()) this.close();
    }));
    this.subscriptions.add(visibility.active.subscribe(active => {
      // Notify the template before the independent read-failure/UNKNOWN gates.
      this.foreground.set(active);
      if (!active) this.clear(true);
      else if (this.canQuery) {
        this.syncEndInput();
        if (!this.readFailed) void this.refresh();
      }
    }));
    this.subscriptions.add(data.deviceDataLoader.subscribe(() => {
      if (this.visible && this.account && !this.available) {
        this.metadataDenied = true;
        this.clear(); this.readFailed = true;
        this.state.update(s => ({ ...s, error: '设备或访问权限已变化，请返回设备列表。' }));
      }
    }));
  }
  get defaultBackHref(): string { return `/device-manager/${this.id}`; }
  get deviceName(): string { return !this.metadataDenied && this.accountCurrent() && this.available
    ? deviceDisplayName(this.data.device?.dict?.[this.id]) : '设备'; }
  get available(): boolean {
    const device = this.data.device?.dict?.[this.id];
    return !!device && device.config.mode === 'bbp2' && !device.config.isPreview && !device.config.disabled;
  }
  get canQuery(): boolean { return this.visible && !this.destroyed && this.foreground() && this.available && this.accountCurrent(); }
  // An access denial clears the window. Only the explicit read-only refresh
  // may establish a new one before filter controls are usable again.
  get canFilter(): boolean { return this.canQuery && !this.metadataDenied && !this.state().busy && !!this.state().to; }
  get canViewHistory(): boolean { return this.canQuery && !this.metadataDenied && !(this.pendingSave && this.state().busy); }
  get historyInfo(): object | undefined {
    if (!this.account || !this.canViewHistory) return;
    const { key, rangeMs, to } = this.state();
    return historyLinkInfo({ target: 'storage', deviceId: this.id, account: this.account,
      storage: this.storageFilter, trends: { key, rangeMs, to } });
  }
  get canConfigure(): boolean { return this.canQuery && !!this.state().detail?.canConfigure && !this.data.device?.dict?.[this.id]?.config.isShared; }
  get canSave(): boolean { return this.canConfigure && !this.state().busy && !this.state().writeBlocked && !!this.input(); }
  get canLoadMore(): boolean { const s = this.state(); return this.canQuery && s.ready && !s.busy && !!s.nextCursor && s.rows.length < this.viewLimit; }
  get bounded(): boolean { const s = this.state(); return s.ready && s.rows.length >= this.viewLimit && (!!s.nextCursor || s.overflowFields.length > 0); }
  get windowPending(): boolean { const s = this.state(); return !!s.to && parseHistoryEnd(s.endInput, s.to) !== s.to; }
  get windowError(): string {
    const s = this.state(); if (!s.to) return '';
    const to = parseHistoryEnd(s.endInput, s.to);
    if (to === undefined) return '请输入有效的手机本地结束时间，避开夏令时跳变或重复时刻。';
    if (to > Date.now()) return '结束时间不能晚于当前时间。';
    return historyWindow(to, s.rangeMs) ? '' : '时间窗口超出可查询范围。';
  }
  get canApplyWindow(): boolean { return this.canFilter && this.windowPending && !this.windowError; }
  canShiftWindow(direction: -1 | 1): boolean {
    return this.canFilter && !!shiftHistoryWindow(this.state(), direction);
  }
  get phaseLabel(): string { const detail = this.state().detail; return detail ? PHASE_LABELS[detail.runtime.phase] : '尚未读取记录状态'; }
  get unavailableFields(): string {
    const detail = this.state().detail;
    if (!detail?.manifestFingerprint || !detail.policy) return '';
    return detail.policy.keys.filter(key => !detail.fields.some(field => field.key === key)).join('、');
  }
  private editableKeys(detail: PeriodicHistoryDetail, keys = detail.policy?.keys ?? []): string[] {
    // Keep the original policy intact for an exact disable, without spending draft slots on hidden fields.
    return keys.filter(key => detail.fields.some(field => field.key === key));
  }
  get curves() { return periodicHistoryCurves(this.state().rows); }
  get hasExactIntegers(): boolean {
    return this.state().rows.some(row => row.state.encoding === 'uint64' || row.state.encoding === 'int64');
  }
  get keyOptions(): { key: string; type: number }[] {
    const fields = new Map((this.state().detail?.fields ?? []).map(field => [field.key, field]));
    const { rows, overflowFields } = this.state();
    for (const row of [...rows, ...overflowFields]) if (!fields.has(row.key)) fields.set(row.key, { key: row.key, type: row.type });
    if (this.state().key && !fields.has(this.state().key)) fields.set(this.state().key, { key: this.state().key, type: -1 });
    return [...fields.values()];
  }
  fieldLabel(field: { key: string; type: number }): string {
    return capabilityDisplayName(this.data.device?.dict?.[this.id], { ...field, kind: 0 });
  }
  readonly selectedField = selectedHistoryField;
  labelsFor(options: { key: string; type: number }[]) {
    const label = historyFieldLabeler(options.map(field => ({ key: field.key, label: this.fieldLabel(field) })));
    return (field: { key: string; type: number }) => label(field.key, this.fieldLabel(field));
  }
  sampleLabelsFor(display: (field: { key: string; type: number }) => string) {
    // Filters identify a key. Series also identify a type and Manifest, even
    // for exact integers that appear only in the table.
    const types = new Map<string, number | 'mixed'>();
    const versions = new Map<string, Map<string, string>>();
    const prefixes = new Map<string, number>();
    for (const { key, type, manifestFingerprint } of this.state().rows) {
      if (!types.has(key)) types.set(key, type);
      else if (types.get(key) !== type) types.set(key, 'mixed');
      const identity = `${type}:${key}`;
      if (!versions.has(identity)) versions.set(identity, new Map<string, string>());
      const labels = versions.get(identity)!;
      if (labels.has(manifestFingerprint)) continue;
      // Assign collision suffixes in page order so loading older pages never
      // renumbers a version that is already visible.
      const prefix = manifestFingerprint.slice(0, 8), token = `${prefix}:${identity}`;
      const count = (prefixes.get(token) ?? 0) + 1;
      prefixes.set(token, count);
      labels.set(manifestFingerprint, count === 1 ? prefix : `${prefix}-${count}`);
    }
    return (field: Pick<PeriodicHistoryItem, 'key' | 'type' | 'manifestFingerprint'>) => {
      const title = types.get(field.key) === 'mixed' ? `${display(field)} · ${SAMPLE_TYPES[field.type]}` : display(field);
      const labels = versions.get(`${field.type}:${field.key}`)!;
      return labels.size > 1 ? `${title} · 版本 ${labels.get(field.manifestFingerprint)}` : title;
    };
  }
  utcDate(at: number): string { return new Date(at).toISOString(); }
  readonly reading = historyReading;
  localText(at: number): string { return historyLocalText(at); }
  ionViewWillEnter(): void {
    this.close(); this.id = this.route.snapshot.paramMap.get('id') || ''; this.visible = true;
    const controller = this.bootstrap = new AbortController();
    const id = this.id;
    void trackHistoryTail(this.content, controller.signal, () => {
      const s = this.state();
      return this.id === id && this.account?.authority === API.BASE_URL && this.canQuery
        && s.ready && !s.busy && s.rows.length ? this.generation : undefined;
    }, this.zone);
    void this.openWhenReady(controller);
  }
  private async openWhenReady(controller: AbortController): Promise<void> {
    try {
      if (this.data.authRestoreCompleted?.value === false || this.data.initCompleted?.value === false) {
        await waitForDevicePageBootstrap(this.data, controller.signal, () => API.BASE_URL,
          { changed: 'PERIODIC_HISTORY_ACCOUNT_CHANGED', unavailable: 'PERIODIC_HISTORY_CONTEXT_UNAVAILABLE' });
      }
      if (controller !== this.bootstrap || controller.signal.aborted || !this.visible || this.destroyed) return;
      if (!this.data.auth?.uuid) throw Error('PERIODIC_HISTORY_ACCOUNT_CHANGED');
      this.account = captureDeviceV2AccountContext(this.data, API.BASE_URL);
      this.discardUnrelatedSave();
      const visit = takeHistoryVisit(this.router, 'trends', this.id, this.account);
      if (!this.available) { this.metadataDenied = true; throw Error('PERIODIC_HISTORY_DEVICE_UNAVAILABLE'); }
      this.storageFilter = visit?.storage;
      const filter = visit?.trends;
      if (filter) {
        // Trends keep the applied UTC window, not a draft or the other page's relative range.
        const window = historyWindow(filter.to, filter.rangeMs);
        const endInput = this.appliedEndInput = window ? historyEndInput(window.to) : '';
        this.state.update(s => ({ ...s, key: filter.key, rangeMs: filter.rangeMs, ...window, endInput }));
      }
      if (this.canQuery) void this.refresh();
    } catch {
      if (controller === this.bootstrap && !controller.signal.aborted && this.visible && !this.destroyed)
        this.state.update(s => ({ ...s, error: '请登录并从有效的 V2 设备重新进入。' }));
    }
  }
  ionViewWillLeave(): void { this.close(); }
  ngOnDestroy(): void { this.destroyed = true; this.close(); this.subscriptions.unsubscribe(); }
  close(): void {
    this.bootstrap?.abort(); this.bootstrap = undefined;
    this.visible = false; this.account = undefined; this.clear();
  }
  private clear(preserveFilter = false): void {
    ++this.generation; this.controller?.abort(); this.controller = undefined;
    // Only a pause within the same access context may retain a field or a local time draft.
    if (!preserveFilter) { this.readFailed = false; this.appliedEndInput = ''; this.storageFilter = undefined; }
    this.state.update(s => ({ ...s, ...(preserveFilter ? {} : DEFAULT_QUERY),
      busy: false, ready: false, detail: null, rows: [], nextCursor: null, overflowFields: [],
      draftKeys: [], draftEnabled: false, writeBlocked: !!this.account && !!this.pendingSave,
      error: preserveFilter && this.readFailed ? s.error : '', notice: '' }));
  }
  selectField(key: string, selected: boolean): void {
    const s = this.state();
    if (!this.canConfigure || s.busy || s.writeBlocked || !s.detail!.fields.some(field => field.key === key)) return;
    this.state.update(current => ({ ...current, draftKeys: selected
      ? [...new Set([...current.draftKeys, key])].slice(0, 4) : current.draftKeys.filter(value => value !== key) }));
  }
  setEnabled(enabled: boolean): void {
    if (this.canConfigure && !this.state().busy && !this.state().writeBlocked) this.state.update(s => ({ ...s, draftEnabled: enabled }));
  }
  async refresh(): Promise<void> {
    if (!this.canQuery || this.state().busy) return;
    this.syncEndInput();
    const baseline = this.state();
    const window = baseline.to ? { from: baseline.from, to: baseline.to }
      : historyWindow(Math.floor(Date.now() / 1000) * 1000, baseline.rangeMs);
    if (!window) return;
    const endInput = baseline.to ? baseline.endInput : historyEndInput(window.to);
    if (!baseline.to) this.appliedEndInput = endInput;
    const { key } = baseline;
    const request = this.begin();
    this.state.update(s => ({ ...s, error: '', ready: false, rows: [], nextCursor: null, overflowFields: [], writeBlocked: true, ...window,
      endInput }));
    try {
      const [detail, page] = await Promise.all([
        this.history.detail(this.id, request.controller.signal).catch(readFailure),
        this.history.read(this.id, { ...window, limit: STATE_HISTORY_PAGE_LIMIT, ...(key ? { key } : {}) }, request.controller.signal).catch(readFailure),
      ]);
      this.assertCurrent(request);
      if (!detail || !page) throw Error('PERIODIC_HISTORY_READ_INCOMPLETE');
      this.metadataDenied = false;
      const recovered = !!this.pendingSave; this.pendingSave = undefined;
      // History queries do not discard edits or rebase them onto a new policy.
      // An uncertain save must always recover the authoritative server settings.
      const previous = baseline.detail;
      const samePolicy = !!previous && previous.logicalDeviceId === detail.logicalDeviceId
        && previous.manifestFingerprint === detail.manifestFingerprint
        && (previous.policy?.revision ?? 0) === (detail.policy?.revision ?? 0)
        && previous.policy?.manifestFingerprint === detail.policy?.manifestFingerprint;
      const preserveDraft = !recovered && samePolicy && previous?.canConfigure && detail.canConfigure
        && !this.data.device?.dict?.[this.id]?.config.isShared;
      this.state.update(s => ({ ...s, detail, ready: true, rows: page.items, nextCursor: page.nextCursor,
        draftKeys: this.editableKeys(detail, preserveDraft ? baseline.draftKeys : undefined),
        draftEnabled: preserveDraft ? baseline.draftEnabled : detail.policy?.enabled ?? false, writeBlocked: false,
        notice: recovered ? '已只读刷新服务器设置，请核对当前内容；不会自动重发之前的保存。'
          : previous && (!samePolicy || previous.canConfigure !== detail.canConfigure)
            ? '记录设置、设备能力或权限已变化，已读取服务器设置，请核对当前内容。' : s.notice }));
    } catch (error) { this.fail(request, error); }
    finally { this.finish(request); }
  }
  async loadMore(): Promise<void> {
    if (!this.canLoadMore) return;
    const baseline = this.state(), request = this.begin();
    try {
      const page = await this.history.read(this.id, { from: baseline.from, to: baseline.to, limit: STATE_HISTORY_PAGE_LIMIT,
        ...(baseline.key ? { key: baseline.key } : {}), before: baseline.nextCursor! }, request.controller.signal);
      this.assertCurrent(request);
      const rows = [...baseline.rows, ...page.items];
      if (page.items.length > STATE_HISTORY_PAGE_LIMIT || new Set(rows.map(row => row.id)).size !== rows.length
        || page.items.length && baseline.rows.length && BigInt(page.items[0].id) >= BigInt(baseline.rows.at(-1)!.id)) {
        throw Error('PERIODIC_HISTORY_RESPONSE_INVALID');
      }
      // The response byte cap can shorten any page. Cursors bind the request
      // limit, so validate the whole batch before clipping only the display.
      // Keep filter identities from the clipped tail, never its samples.
      const overflowFields = rows.slice(this.viewLimit).map(({ key, type }) => ({ key, type }));
      this.state.update(s => ({ ...s, rows: rows.slice(0, this.viewLimit), overflowFields, nextCursor: page.nextCursor }));
    } catch (error) { this.fail(request, error); }
    finally { this.finish(request); }
  }
  changeRange(rangeMs: number): void {
    if (!this.canFilter || !this.ranges.some(range => range.value === rangeMs)) return;
    const window = historyWindow(this.state().to, rangeMs);
    // Width applies to the queried interval. Only an explicit time action replaces the draft.
    if (window) { this.state.update(s => ({ ...s, rangeMs, ...window })); void this.refresh(); }
  }
  editEnd(value: string): void {
    if (this.canFilter) this.state.update(s => ({ ...s, endInput: value }));
  }
  applyWindow(): void {
    if (!this.canApplyWindow) return;
    const window = historyWindow(parseHistoryEnd(this.state().endInput, this.state().to)!, this.state().rangeMs);
    if (window) this.queryWindow(window);
  }
  shiftWindow(direction: -1 | 1): void {
    if (!this.canShiftWindow(direction)) return;
    const window = shiftHistoryWindow(this.state(), direction);
    if (window) this.queryWindow(window);
  }
  latestWindow(): void {
    if (!this.canFilter) return;
    const window = historyWindow(Math.floor(Date.now() / 1000) * 1000, this.state().rangeMs);
    if (window) this.queryWindow(window);
  }
  private queryWindow(window: HistoryWindow): void {
    const endInput = this.appliedEndInput = historyEndInput(window.to);
    this.state.update(s => ({ ...s, ...window, endInput }));
    void this.refresh();
  }
  private syncEndInput(): void {
    const s = this.state();
    // datetime-local may omit zero seconds. Compare with the previous zone's
    // applied text before formatting that same instant in the current zone.
    const canonical = s.endInput.length === 16 ? s.endInput + ':00' : s.endInput;
    if (!s.to || canonical !== this.appliedEndInput) return;
    const endInput = this.appliedEndInput = historyEndInput(s.to);
    if (endInput !== s.endInput) this.state.update(current => ({ ...current, endInput }));
  }
  changeKey(key: string): void {
    if (!this.canFilter || key && !this.keyOptions.some(field => field.key === key)) return;
    this.state.update(s => ({ ...s, key })); void this.refresh();
  }
  async save(): Promise<void> {
    const input = this.input(); if (!this.account || !this.canSave || !input) return;
    const request = this.begin(); this.pendingSave = { ...this.account, deviceId: this.id };
    this.state.update(s => ({ ...s, writeBlocked: true, notice: '', error: '' }));
    try {
      const detail = await this.history.save(this.id, input, request.controller.signal);
      this.assertCurrent(request); this.pendingSave = undefined;
      this.state.update(s => ({ ...s, detail, draftEnabled: detail.policy!.enabled, draftKeys: this.editableKeys(detail),
        writeBlocked: false, notice: '服务器已确认记录设置。此确认不保证每个样本都已送达或持久化。' }));
      // No list refresh on save: the accepted result is immediately visible,
      // while the runtime phase and sample history remain separate facts.
    } catch (error) {
      if (!this.current(request)) return;
      const denied = accessDenied(error);
      // Explicit denials wait for a manual read. Interrupted saves still reconcile on resume.
      if (denied) { this.metadataDenied = true; this.clear(); this.readFailed = true; }
      this.state.update(s => ({ ...s, writeBlocked: true,
        error: error instanceof GatewayHttpError && error.httpStatus === 409
          ? '设置版本或设备能力已变化，请只读刷新后核对；旧版本禁止再次保存。'
          : denied ? '设备不存在或设置权限已变化，请只读刷新后核对；不会自动重发。'
          : '保存结果尚未确认。请只读刷新服务器设置进行核对，不会自动重发。' }));
    } finally { this.finish(request); }
  }
  private input(): PeriodicHistoryPolicyInput | undefined {
    const s = this.state(), detail = s.detail; if (!detail || detail.policy?.revision === 0xffffffff) return;
    // A changed Manifest must not prevent the owner disabling the exact old policy.
    if (!s.draftEnabled && detail.policy && (detail.manifestFingerprint !== detail.policy.manifestFingerprint || this.unavailableFields)) {
      if (!detail.policy.enabled) return;
      return { expectedRevision: detail.policy.revision, enabled: false,
        manifestFingerprint: detail.policy.manifestFingerprint, keys: [...detail.policy.keys] };
    }
    if (!detail.manifestFingerprint || !s.draftKeys.length || s.draftKeys.length > 4
      || s.draftKeys.some(key => !detail.fields.some(field => field.key === key))) return;
    return { expectedRevision: detail.policy?.revision ?? 0, enabled: s.draftEnabled,
      manifestFingerprint: detail.manifestFingerprint, keys: [...s.draftKeys] };
  }
  private begin() {
    this.readFailed = false;
    const request = { id: this.id, generation: ++this.generation, controller: this.controller = new AbortController() };
    // Reading another page cannot resolve a policy conflict or an uncertain save.
    this.state.update(s => ({ ...s, busy: true })); return request;
  }
  private assertCurrent(request: { id: string; generation: number; controller: AbortController }): void {
    request.controller.signal.throwIfAborted();
    if (!this.canQuery || request.id !== this.id || request.generation !== this.generation || request.controller !== this.controller) throw Error('PERIODIC_HISTORY_ACCOUNT_CHANGED');
  }
  private current(request: { id: string; generation: number; controller: AbortController }): boolean {
    try { this.assertCurrent(request); return true; } catch { return false; }
  }
  private finish(request: { id: string; generation: number; controller: AbortController }): void {
    if (this.current(request)) {
      this.state.update(s => ({ ...s, busy: false }));
      request.controller.abort(); this.controller = undefined;
    }
  }
  private fail(request: { id: string; generation: number; controller: AbortController }, error: unknown): void {
    if (!this.current(request)) return;
    const denied = accessDenied(error);
    if (denied) { this.metadataDenied = true; this.clear(); }
    this.readFailed = true;
    this.state.update(s => ({ ...s, ready: false, rows: [], nextCursor: null, overflowFields: [], writeBlocked: true,
      error: denied ? '设备不存在或访问权限已变化，请返回设备列表。'
        : this.pendingSave ? '尚未取得有效在线趋势，记录设置仍需核对。请手动只读刷新，不会自动重发保存。'
        : '尚未取得有效在线趋势，请手动刷新；不会使用缓存或演示点代替。' }));
  }
  // Ionic can keep a hidden page alive across an account or device change.
  private discardUnrelatedSave(): void {
    const pending = this.pendingSave;
    if (pending && (pending.deviceId !== this.id || pending.authority !== API.BASE_URL || !this.accountCurrent(pending))) {
      this.pendingSave = undefined;
    }
  }
  private accountCurrent(account = this.account): boolean {
    try { if (!account || !this.data.auth?.uuid) return false; assertDeviceV2AccountContext(this.data, account); return true; }
    catch { return false; }
  }
}
