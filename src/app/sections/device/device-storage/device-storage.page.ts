import { CommonModule } from '@angular/common';
import { Component, NgZone, OnDestroy, signal, ViewChild } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import {
  IonBackButton,
  IonButtons,
  IonContent,
  IonHeader,
  IonSpinner,
  IonTitle,
  IonToolbar,
} from '@ionic/angular/standalone';
import { Subscription } from 'rxjs';
import { assertDeviceV2AccountContext, captureDeviceV2AccountContext, DeviceV2AccountContext } from '../../../core/device-v2/account-scope';
import { capabilityBooleanLabel, capabilityDisplayName, deviceDisplayName } from '../../../core/device-v2/display-metadata';
import { historyLocalText } from '../../../core/device-v2/history-window';
import { historyReading, StateHistoryItem, StateHistoryQuery, STATE_HISTORY_PAGE_LIMIT, STATE_HISTORY_RECORDED_TYPES,
  STATE_HISTORY_VIEW_LIMIT } from '../../../core/device-v2/state-history';
import { API } from '../../../configs/api.config';
import { DataService } from '../../../core/services/data.service';
import { DeviceV2HistoryService } from '../../../core/services/device-v2-history.service';
import { DeviceV2ManifestCache } from '../../../core/services/device-v2-manifest-cache.service';
import { AppVisibilityService } from '../../../core/services/app-visibility.service';
import { GatewayHttpError } from '../../../core/model/response.model';
import { waitForDevicePageBootstrap } from '../../../core/device-v2/device-page-bootstrap';
import { historyFieldLabeler, selectedHistoryField } from './history-field-labels';
import { historyLinkInfo, takeHistoryVisit, TrendsFilter } from './history-navigation';
import { trackHistoryTail } from './history-tail-anchor';

const DAY = 24 * 60 * 60 * 1000;
const DEFAULT_QUERY = { rangeMs: DAY, key: '', from: 0, to: 0 };
const TYPE_LABELS = ['开关', '整数', '非负整数', '数值', '数值', '文字'];

@Component({
  selector: 'app-device-storage',
  templateUrl: './device-storage.page.html',
  styleUrls: ['./device-storage.page.scss'],
  imports: [
    CommonModule,
    FormsModule,
    RouterLink,
    IonBackButton,
    IonButtons,
    IonContent,
    IonHeader,
    IonSpinner,
    IonTitle,
    IonToolbar,
  ],
})
export class DeviceStoragePage implements OnDestroy {
  @ViewChild(IonContent, { static: true }) private content?: IonContent;
  id = '';
  readonly ranges = [{ value: 60 * 60 * 1000, label: '最近 1 小时' }, { value: DAY, label: '最近 24 小时' },
    { value: 7 * DAY, label: '最近 7 天' }];
  readonly viewLimit = STATE_HISTORY_VIEW_LIMIT;
  readonly labelsFor = historyFieldLabeler;
  readonly selectedField = selectedHistoryField;
  readonly state = signal({ busy: false, ready: false, error: '', rows: [] as StateHistoryItem[],
    ...DEFAULT_QUERY, nextCursor: null as string | null, overflowFields: [] as Pick<StateHistoryItem, 'key' | 'kind' | 'type'>[],
    policyConfirmed: false });
  private readonly subscriptions = new Subscription();
  private visible = false;
  private destroyed = false;
  private readonly foreground = signal(true);
  private generation = 0;
  private controller?: AbortController;
  private account?: DeviceV2AccountContext;
  private bootstrap?: AbortController;
  // A stale catalog can outlive a denied history read. Recheck access before
  // projecting local names or loading cached fields again.
  private metadataDenied = false;
  private trendsFilter?: TrendsFilter;

  constructor(private readonly route: ActivatedRoute, private readonly data: DataService,
    private readonly history: DeviceV2HistoryService, private readonly manifests: DeviceV2ManifestCache,
    private readonly visibility: AppVisibilityService, private readonly router?: Router, private readonly zone?: NgZone) {
    this.subscriptions.add(data.authDataChanged.subscribe(() => {
      if (this.account && !this.accountCurrent()) {
        this.close(); this.state.update(s => ({ ...s, error: '登录账号已变化，请重新进入设备页面。' }));
      }
    }));
    this.subscriptions.add(visibility.active.subscribe(active => {
      // Notify the template even when a failed read blocks automatic refresh.
      this.foreground.set(active);
      if (!active) this.cancelAndClear();
      else if (this.visible && this.accountCurrent() && !this.state().error) void this.refresh();
    }));
    this.subscriptions.add(data.deviceDataLoader.subscribe(() => {
      if (this.visible && this.account && !this.available) {
        this.metadataDenied = true; this.trendsFilter = undefined;
        this.cancelAndClear(); this.state.update(s => ({ ...s, ...DEFAULT_QUERY, error: '设备不可用或权限已变化，请刷新设备列表。' }));
      }
    }));
  }
  get defaultBackHref(): string { return `/device-manager/${this.id}`; }
  get deviceName(): string { return this.showMetadata ? deviceDisplayName(this.data.device?.dict?.[this.id]) : '设备'; }
  private get showMetadata(): boolean { return !this.metadataDenied && this.accountCurrent() && this.available; }
  get available(): boolean {
    const device = this.data.device?.dict?.[this.id];
    return !!device && device.config.mode === 'bbp2' && !device.config.isPreview && !device.config.disabled;
  }
  get canQuery(): boolean { return this.visible && !this.destroyed && this.foreground()
    && this.available && this.accountCurrent(); }
  get canFilter(): boolean { return this.canQuery && !this.metadataDenied; }
  get canViewTrends(): boolean { return this.canFilter; }
  get trendsInfo(): object | undefined {
    if (!this.account || !this.canViewTrends) return;
    const { key, rangeMs } = this.state();
    return historyLinkInfo({ target: 'trends', deviceId: this.id, account: this.account,
      storage: { key, rangeMs }, trends: this.trendsFilter });
  }
  get canLoadMore(): boolean { return this.canQuery && this.state().ready && !this.state().busy
    && !!this.state().nextCursor && this.state().rows.length < this.viewLimit; }
  get bounded(): boolean {
    const s = this.state();
    return s.ready && s.rows.length >= this.viewLimit && (!!s.nextCursor || s.overflowFields.length > 0);
  }
  get keyOptions(): { key: string; label: string }[] {
    if (!this.showMetadata) return [];
    const fields = new Map<string, { key: string; kind: number; type: number }>();
    for (const field of this.manifests.load(this.id)?.fields ?? []) {
      if (field.kind === 0 && STATE_HISTORY_RECORDED_TYPES.includes(field.type as any)) fields.set(field.key, field);
    }
    const { rows, overflowFields } = this.state();
    for (const row of [...rows, ...overflowFields]) if (!fields.has(row.key)) fields.set(row.key, row);
    // A removed historical field remains an exact visible filter after a
    // refresh returns no rows. Unknown type deliberately cannot match an alias.
    const selected = this.state().key;
    if (selected && !fields.has(selected)) fields.set(selected, { key: selected, kind: 0, type: -1 });
    return [...fields.values()].map(field => ({ key: field.key,
      label: capabilityDisplayName(this.data.device?.dict?.[this.id], field) }));
  }
  fieldLabel(row: StateHistoryItem): string { return capabilityDisplayName(this.data.device?.dict?.[this.id], row); }
  valueLabel(row: StateHistoryItem): string {
    return row.type === 0 && typeof row.state.value === 'boolean'
      ? capabilityBooleanLabel(this.data.device?.dict?.[this.id], row, row.state.value)
      : historyReading(row.type, row.state.value);
  }
  typeLabel(row: StateHistoryItem): string { return TYPE_LABELS[row.type]; }
  blankTextLabel(row: StateHistoryItem): string {
    const value = row.state.value;
    if (row.type !== 5 || typeof value !== 'string') return '';
    if (!value) return '空文本';
    // Test the entire string. Never remove joiners from text or composed emoji.
    if (!/^[\s\x01-\x1f\x7f-\x9f\u200b-\u200d\u2060]+$/.test(value)) return '';
    return !value.trim() && !value.includes('\ufeff') ? '仅含空白' : '仅含不可见字符';
  }
  escapedBlankText(row: StateHistoryItem): string {
    // JSON escapes C0 controls but leaves zero-width and non-ASCII spaces invisible.
    return JSON.stringify(row.state.value ?? '').replace(/[^\x20-\x7e]/g,
      char => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0'));
  }
  utcDate(at: number): string { return new Date(at).toISOString(); }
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
          { changed: 'STATE_HISTORY_ACCOUNT_CHANGED', unavailable: 'STATE_HISTORY_CONTEXT_UNAVAILABLE' });
      }
      if (controller !== this.bootstrap || controller.signal.aborted || !this.visible || this.destroyed) return;
      if (!this.data.auth?.uuid) throw Error('STATE_HISTORY_ACCOUNT_CHANGED');
      this.account = captureDeviceV2AccountContext(this.data, API.BASE_URL);
      const visit = takeHistoryVisit(this.router, 'storage', this.id, this.account);
      if (!this.available) { this.metadataDenied = true; throw Error('STATE_HISTORY_DEVICE_UNAVAILABLE'); }
      this.trendsFilter = visit?.trends;
      const filter = visit?.storage;
      // "Recent" ranges roll forward. Always start a new first page on return.
      if (filter) this.state.update(s => ({ ...s, key: filter.key, rangeMs: filter.rangeMs }));
      if (this.visibility.active.value) void this.refresh();
    } catch (error) {
      if (controller === this.bootstrap && !controller.signal.aborted && this.visible && !this.destroyed)
        this.state.update(s => ({ ...s, error: this.errorText(error) }));
    }
  }
  ionViewWillLeave(): void { this.close(); }
  ngOnDestroy(): void { this.destroyed = true; this.close(); this.subscriptions.unsubscribe(); }
  close(): void {
    this.bootstrap?.abort(); this.bootstrap = undefined;
    this.visible = false; this.account = undefined; this.trendsFilter = undefined; this.cancelAndClear();
    // Ionic can reuse a cached page. A historical key belongs to this visit
    // only. Backgrounding the same visit still keeps the exact filter.
    this.state.update(s => ({ ...s, ...DEFAULT_QUERY, error: '' }));
  }
  private cancelAndClear(): void {
    ++this.generation; this.controller?.abort(); this.controller = undefined;
    this.state.update(s => ({ ...s, busy: false, ready: false, rows: [], nextCursor: null, overflowFields: [], policyConfirmed: false }));
  }
  changeRange(rangeMs: number): void {
    if (!this.canFilter || !this.ranges.some(range => range.value === rangeMs)) return;
    this.cancelAndClear(); this.state.update(s => ({ ...s, rangeMs })); void this.refresh();
  }
  changeKey(key: string): void {
    if (!this.canFilter || (key && !this.keyOptions.some(field => field.key === key))) return;
    this.cancelAndClear(); this.state.update(s => ({ ...s, key })); void this.refresh();
  }
  async refresh(): Promise<void> {
    if (!this.canQuery || this.state().busy) return;
    this.cancelAndClear();
    const to = Date.now(), from = Math.max(0, to - this.state().rangeMs);
    this.state.update(s => ({ ...s, from, to }));
    await this.read(false);
  }
  async loadMore(): Promise<void> { if (this.canLoadMore) await this.read(true); }
  private async read(append: boolean): Promise<void> {
    const generation = ++this.generation, controller = this.controller = new AbortController(), id = this.id;
    const baseline = this.state();
    const query: StateHistoryQuery = { from: baseline.from, to: baseline.to, limit: STATE_HISTORY_PAGE_LIMIT,
      ...(baseline.key ? { key: baseline.key } : {}), ...(append ? { before: baseline.nextCursor! } : {}) };
    this.state.update(s => ({ ...s, busy: true, error: '' }));
    try {
      const page = await this.history.read(id, query, controller.signal);
      this.assertCurrent(id, generation, controller);
      const rows = append ? [...baseline.rows, ...page.items] : page.items;
      if (page.items.length > query.limit || new Set(rows.map(row => row.id)).size !== rows.length
        || (append && page.items.length && BigInt(page.items[0].id) >= BigInt(baseline.rows.at(-1)!.id))) {
        throw Error('STATE_HISTORY_RESPONSE_INVALID');
      }
      this.metadataDenied = false;
      // The response byte cap can shorten any page. Cursors bind the request
      // limit, so validate the whole batch before clipping only the display.
      // Keep filter identities from the clipped tail, never its values.
      const overflowFields = rows.slice(this.viewLimit).map(({ key, kind, type }) => ({ key, kind, type }));
      this.state.update(s => ({ ...s, rows: rows.slice(0, this.viewLimit), overflowFields,
        nextCursor: page.nextCursor, ready: true, policyConfirmed: true }));
    } catch (error) {
      if (!this.current(id, generation, controller)) return;
      const denied = this.accessDenied(error);
      if (denied) { this.metadataDenied = true; this.trendsFilter = undefined; }
      this.state.update(s => ({ ...s, ready: false, ...(denied ? DEFAULT_QUERY : {}),
        rows: [], nextCursor: null, overflowFields: [], policyConfirmed: false, error: this.errorText(error) }));
    } finally { if (this.current(id, generation, controller)) this.state.update(s => ({ ...s, busy: false })); }
  }
  private accountCurrent(): boolean {
    try { if (!this.account || !this.data.auth?.uuid) return false; assertDeviceV2AccountContext(this.data, this.account); return true; }
    catch { return false; }
  }
  private assertCurrent(id: string, generation: number, controller: AbortController): void {
    controller.signal.throwIfAborted();
    if (id !== this.id || generation !== this.generation || controller !== this.controller || !this.canQuery) {
      throw Error('STATE_HISTORY_ACCOUNT_CHANGED');
    }
  }
  private current(id: string, generation: number, controller: AbortController): boolean {
    try { this.assertCurrent(id, generation, controller); return true; } catch { return false; }
  }
  private accessDenied(error: unknown): boolean {
    return error instanceof GatewayHttpError && [403, 404].includes(error.httpStatus);
  }
  private errorText(error: unknown): string {
    if (this.accessDenied(error)) return '设备不存在或查询权限已变化，请刷新设备列表。';
    if (error instanceof Error && error.message === 'STATE_HISTORY_ACCOUNT_CHANGED') return '请先登录当前账号，再重新进入设备页面。';
    if (error instanceof Error && error.message === 'STATE_HISTORY_DEVICE_UNAVAILABLE') return '当前设备无法查询状态历史。';
    return '尚未取得有效的状态历史，请手动刷新重试；不会使用演示数据代替。';
  }
}
