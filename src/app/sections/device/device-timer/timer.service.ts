import { HttpClient } from '@angular/common/http';
import { Inject, Injectable, InjectionToken, OnDestroy, Optional, inject, signal } from '@angular/core';
import { Subscription } from 'rxjs';
import { API } from '../../../configs/api.config';
import { DeviceV2AccountContext } from '../../../core/device-v2/account-scope';
import { directTaskCard } from '../../../core/device-v2/device-routing';
import { DeviceTaskClient, hasLocalAuthorityDraft, HttpTaskApi, TaskPendingState } from '../../../core/device-v2/tasks/client';
import { cloudSnapshotSelector } from '../../../core/device-v2/tasks/cloud-snapshot-profile';
import { DeviceV2BleService } from '../../../core/services/device-v2-ble.service';
import { TypedBleTaskApi } from '../../../core/device-v2/tasks/typed-ble-task-api';
import { TASK_BLE_CARRIER_PROFILE } from '../../../core/device-v2/tasks/task-carrier-context';
import { HttpAdminTaskDigestIssuer } from '../../../core/device-v2/ble-direct/http-admin-task-digest-issuer';
import { HttpAdminTaskBootstrapStatus } from '../../../core/device-v2/ble-direct/http-admin-task-bootstrap-status';
import { IndexedDbIntentStorage } from '../../../core/device-v2/intent-storage';
import { TaskIntent, TaskRecord, TaskResponse } from '../../../core/device-v2/tasks/contract';
import { DataService } from '../../../core/services/data.service';
import { DeviceV2ManifestCache } from '../../../core/services/device-v2-manifest-cache.service';
import { AppVisibilityService } from '../../../core/services/app-visibility.service';
import { capabilityBooleanLabel, capabilityDisplayName, deviceDisplayName } from '../../../core/device-v2/display-metadata';
import { TaskTarget, bleTaskSourceText, taskEntryState, taskErrorCode, taskErrorText, taskTargets, taskManifestCandidate } from './device-timer.models';
import { waitForTaskPageBootstrap } from './task-page-bootstrap';
import { TIMER_BLE_ROUTE, type TimerBleRoute } from './timer-ble-route';
import type { DeviceUiConnection } from '../../../core/device-v2/connection-scope';
import { ClientTimingTrace, TimingOperation, clientTimings, clientTimingSummary } from '../../../core/device-v2/client-timings';

function context(data: DataService): DeviceV2AccountContext {
  if (!data.auth?.uuid) throw new Error('TASK_ACCOUNT_CHANGED');
  return { authority: API.BASE_URL, accountId: data.auth.uuid, sessionEpoch: data.sessionEpoch };
}
// One client per app, page state per view. Ionic may retain both list and editor.
export function normalTimerTaskClientFactory(): DeviceTaskClient {
    const data = inject(DataService);
    const http = inject(HttpClient);
    const manifests = inject(DeviceV2ManifestCache);
    const select = cloudSnapshotSelector(() => context(data));
    const cloud = new HttpTaskApi(http, id => {
      const capacity = select(id);
      if (capacity === undefined) return undefined;
      return taskEntryState(data.device?.dict?.[id]).available && manifests.canDisplay(id) ? capacity : undefined;
    });
    const ble = inject(DeviceV2BleService);
    const api = new TypedBleTaskApi(cloud, new HttpAdminTaskDigestIssuer(http),
      ble, inject(TASK_BLE_CARRIER_PROFILE), () => context(data), undefined,
      new HttpAdminTaskBootstrapStatus(http), id => {
        const live = ble.snapshot(id);
        return live.manifestAccepted && live.manifest ? taskManifestCandidate(live.manifest) : undefined;
      });
    return new DeviceTaskClient(api,
      new IndexedDbIntentStorage('blinker-device-tasks', 'TASK_JOURNAL_UNAVAILABLE'), () => context(data), undefined,
      id => taskManifestCandidate(manifests.load(id)));
}
export const TASK_CLIENT = new InjectionToken<DeviceTaskClient>('task client', {
  providedIn: 'root', factory: normalTimerTaskClientFactory,
});
type Mutation = Exclude<TaskIntent, { operation: 'read' | 'catalog' }>;
type TaskPhase = 'idle' | 'connecting' | 'submitting' | 'confirming' | 'confirmed' | 'refreshing' | 'readback';
const OPERATION_BUDGET_MS = 3000;
// Same upper bound as DeviceUiConnectionScope, including the local credential read.
const CONNECTION_BUDGET_MS = 30_000;
// One short-lived handoff between retained editor/list views of the same client/scope.
const submissionHandoff = new WeakMap<DeviceTaskClient, {
  scope: string; id: string; grant?: object; notice: string; expires: number;
}>();
type TaskView = 'table' | 'create';
interface TaskTimings {
  bleDispatch?: boolean;
  openingReadMs?: number;
  submissionMs: number | null; dispatchWaitMs: number | null; confirmationMs: number | null;
  refreshMs: number | null; evidence: 'fresh' | 'historical' | null;
}
const emptyTimings = (): TaskTimings => ({ submissionMs: null, dispatchWaitMs: null,
  confirmationMs: null, refreshMs: null, evidence: null });

@Injectable()
export class TimerService implements OnDestroy {
  // Ionic lifecycle and storage/HTTP completions can run outside an Angular
  // template event. Signal-backed accessors notify every consuming page/status
  // view without injecting a view's ChangeDetectorRef into this service.
  private readonly state = signal({ id: '', busy: false, ready: false, error: '', notice: '',
    phase: 'idle' as TaskPhase, readbackBusy: false, readbackCode: '', timings: emptyTimings(),
    observedCapacity: null as number | null,
    capacity: null as number | null, revision: 0, records: [] as TaskRecord[], targets: [] as TaskTarget[],
    creationCount: null as number | null, journal: { held: false } as TaskPendingState });
  get id(): string { return this.state().id; }
  set id(value: string) { this.state.update(s => ({ ...s, id: value })); }
  get busy(): boolean { return this.state().busy; }
  set busy(value: boolean) { this.state.update(s => ({ ...s, busy: value })); }
  get ready(): boolean { return this.state().ready; }
  set ready(value: boolean) { this.state.update(s => ({ ...s, ready: value })); }
  get error(): string { return this.state().error; }
  set error(value: string) { this.state.update(s => ({ ...s, error: value })); }
  get notice(): string { return this.state().notice; }
  set notice(value: string) { this.state.update(s => ({ ...s, notice: value })); }
  get capacity(): number | null { return this.state().capacity; }
  set capacity(value: number | null) { this.state.update(s => ({ ...s, capacity: value })); }
  get revision(): number { return this.state().revision; }
  set revision(value: number) { this.state.update(s => ({ ...s, revision: value })); }
  get records(): TaskRecord[] { return this.state().records; }
  set records(value: TaskRecord[]) { this.state.update(s => ({ ...s, records: value })); }
  get targets(): TaskTarget[] { return this.state().targets; }
  set targets(value: TaskTarget[]) { this.state.update(s => ({ ...s, targets: value })); }
  get journal(): TaskPendingState { return this.state().journal; }
  private set journal(value: TaskPendingState) { this.state.update(s => ({ ...s, journal: value })); }
  get pending() { return this.journal.pending; }
  get phase(): TaskPhase { return this.state().phase; }
  private set phase(value: TaskPhase) { this.state.update(s => ({ ...s, phase: value })); }
  get timings(): Readonly<TaskTimings> { return this.state().timings; }
  private set timings(value: TaskTimings) { this.state.update(s => ({ ...s, timings: value })); }
  get readbackBusy(): boolean { return this.state().readbackBusy; }
  get readbackCode(): string { return this.state().readbackCode; }
  private operation = 0;
  get statusText(): string {
    switch (this.phase) {
      case 'connecting': return '正在建立设备的授权蓝牙连接…';
      case 'submitting': return '正在准备提交任务请求…';
      case 'confirming': return this.bleDispatch ? '已开始请求蓝牙操作授权，正在等待确认…' : '请求已提交，等待设备确认…';
      case 'confirmed': return this.timings.evidence === 'historical' ? '已收到历史确认，正在整理请求记录…' : '设备已确认，正在整理请求记录…';
      case 'readback': return '正在回读任务列表…';
      case 'refreshing': return '正在更新任务目录与列表；不会重复下发已确认的操作…';
      default: return this.busy ? '正在更新本地请求记录…' : '';
    }
  }
  get bleDispatch(): boolean { return this.timings.bleDispatch ?? this.usesBle(false); }
  // TypedBleTaskApi signals dispatch at issuer begin. Ordinary writes have
  // already exchanged a BLE Prepare then, whereas initialization has not.
  get dispatchLabel(): string { return this.bleDispatch ? '蓝牙授权请求开始' : 'HTTP开始'; }
  get timingText(): string {
    const t = this.timings, parts: string[] = [];
    const connectionMs = this.connectionMs();
    if (t.openingReadMs !== undefined) {
      parts.push(`打开至读取结束共 ${Math.round(t.openingReadMs)} ms`);
      if (connectionMs !== null) parts.push(`蓝牙连接准备 ${Math.round(connectionMs)} ms`);
    }
    const confirmation = t.evidence === 'historical' ? '历史确认' : '设备确认';
    if (t.dispatchWaitMs !== null) parts.push(`提交准备 ${Math.round(t.dispatchWaitMs)} ms`);
    if (t.confirmationMs !== null) {
      if (t.submissionMs !== null && this.bleDispatch) parts.push(`提交至${confirmation}共 ${Math.round(t.submissionMs)} ms`);
      parts.push(`${this.dispatchLabel}至${confirmation} ${Math.round(t.confirmationMs)} ms`);
    }
    else if (t.submissionMs !== null) parts.push(`提交至${t.evidence ? confirmation : '本次请求结束'} ${Math.round(t.submissionMs)} ms`);
    if (t.refreshMs !== null) parts.push(`列表读取 ${Math.round(t.refreshMs)} ms`);
    return parts.join('；');
  }
  private controller?: AbortController;
  private direct?: { scope: object; card: 'ble' | 'diy'; link?: DeviceUiConnection; changes?: Subscription;
    checkingJournal?: boolean; lostDuringRead?: boolean };
  private readonly interrupted = signal(false);
  get reconnectRequired(): boolean { return this.interrupted(); }
  // The editor compares this opaque identity only. A replacement grant may
  // reuse both the device ID and the task revision of the previous owner.
  private cloudEditScope = {};
  get editScope(): object | undefined {
    return this.displayedCarrier() === 'cloud-v1' ? this.cloudEditScope : this.direct?.scope;
  }
  private readonly connectionMs = signal<number | null>(null);
  private readonly activeTimings = new Map<ClientTimingTrace, () => void>();
  get timingJson(): string { return clientTimings.json('timer'); }
  get clientTimingText(): string { return clientTimingSummary('timer'); }
  private resumeId?: string;
  private resumeGrant?: Pick<NonNullable<TimerService['direct']>, 'scope' | 'card'>;
  private account?: DeviceV2AccountContext;
  // Only describe the carrier selected during a validated open. Rendering and
  // error recovery must never initiate account capture or choose a fallback.
  private readonly displayedCarrier = signal<'cloud-v1' | 'ble-typed-v3' | null>(null);
  private readonly subscription: Subscription;
  private viewGeneration = 0;
  private view: TaskView = 'table';
  private readFailed = false;
  get generation(): number { return this.viewGeneration; }
  get viewSignal(): AbortSignal | undefined { return this.controller?.signal; }
  constructor(@Inject(TASK_CLIENT) private readonly client: DeviceTaskClient,
    private readonly data: DataService, private readonly manifests: DeviceV2ManifestCache,
    @Inject(AppVisibilityService) private readonly visibility: AppVisibilityService | null = null,
    @Optional() @Inject(TIMER_BLE_ROUTE) private readonly bleRoute: TimerBleRoute | null = null) {
    this.subscription = data.authDataChanged.subscribe(() => {
      if (!this.account && (this.controller || this.resumeId) && data.auth?.uuid) {
        // Cold start may restore a user before inventory is ready.
        this.account = context(data);
      }
      if (this.account && !this.sameAccount) this.accountChanged();
    });
    this.subscription.add(data.deviceDataLoader?.subscribe(() => {
      if (this.direct && !this.directAllowed()) this.retireDirect('TASK_BLE_ACCESS_UNAVAILABLE');
      // Only a previously admitted cloud view owns data to retire. Inventory
      // bootstrap and a display-name update must not invalidate a draft.
      else if (this.displayedCarrier() === 'cloud-v1' && !this.entryAvailable) {
        this.stopView();
        this.readFailed = true;
        this.fail(new Error('TASK_PAGE_UNAVAILABLE'));
      }
    }));
    if (bleRoute) {
      this.subscription.add(manifests.changes$.subscribe(change => {
        if (this.direct && change.id === this.id && change.invalidated) this.retireDirect('TASK_BLE_ACCESS_UNAVAILABLE');
      }));
    }
    if (visibility) this.subscription.add(visibility.active.subscribe(active => {
      if (!active && (this.controller || this.readFailed)) {
        const id = this.id, account = this.account, grant = this.direct && { scope: this.direct.scope, card: this.direct.card };
        // Preserve a failed read as a manual recovery state, not a foreground
        // retry trigger. Still abort and release all work while hidden.
        if (this.readFailed) {
          if (this.reconnectRequired) this.clearTable();
          this.stopView();
        } else this.close();
        // Keep the owner of a suspended view. It cannot be reopened by a
        // different login, even if the route and logical id stayed the same.
        this.account = account;
        this.resumeId = id; this.resumeGrant = grant;
      } else if (active && this.resumeId) {
        const id = this.resumeId, grant = this.resumeGrant;
        this.resumeId = undefined; this.resumeGrant = undefined;
        if (this.account && !this.sameAccount) { this.accountChanged(); return; }
        if (grant && (!this.manifests.canDisplay(id) || grant.scope !== this.manifests.scope(id)
          || grant.card !== directTaskCard(this.data.device?.dict?.[id]))) {
          this.retireDirect('TASK_BLE_ACCESS_UNAVAILABLE');
          return;
        }
        if (this.readFailed) {
          // Retained display evidence still belongs to the original account
          // and owner view, even if a hidden-page change emitted no event.
          try {
            this.assertAccount();
            if (!taskEntryState(this.data.device?.dict?.[id], this.client.carrierFor(id) === 'ble-typed-v3').available) throw new Error('TASK_PAGE_UNAVAILABLE');
          } catch (error) { this.close(); this.fail(error); }
        } else void this.open(id, this.view); // Interrupted work may reconcile read-only; failed reads wait for a click.
      }
    }));
  }
  get deviceName(): string { return deviceDisplayName(this.data.device?.dict?.[this.id]); }
  targetLabel(key: string, valueType?: TaskRecord['definition']['valueType']): string {
    const field = this.displayField(key, valueType);
    return field ? capabilityDisplayName(this.data.device?.dict?.[this.id], field) : key;
  }
  valueLabel(key: string, value: unknown, valueType?: TaskRecord['definition']['valueType']): string {
    const field = this.displayField(key, valueType);
    return field?.type === 0 && typeof value === 'boolean'
      ? capabilityBooleanLabel(this.data.device?.dict?.[this.id], field, value)
      : typeof value === 'boolean' ? value ? '开' : '关' : String(value);
  }
  private displayField(key: string, valueType?: TaskRecord['definition']['valueType']) {
    const expected = valueType ?? this.targets.find(target => target.key === key)?.valueType;
    const types = ['boolean', 'int', 'uint', 'float32', 'float64'];
    return expected && this.manifests.load(this.id)?.fields.find(field => field.key === key
      && field.kind === 0 && types[field.type] === expected);
  }
  private get foreground(): boolean { return this.visibility?.active.value ?? true; }
  private get sameAccount(): boolean {
    return !!this.account && this.account.authority === API.BASE_URL &&
      this.account.accountId === this.data.auth?.uuid && this.account.sessionEpoch === this.data.sessionEpoch;
  }
  private accountChanged(): void {
    this.cloudEditScope = {};
    this.close();
    this.error = taskErrorText(new Error('TASK_ACCOUNT_CHANGED'));
  }
  private get entryAvailable(): boolean {
    const carrier = this.displayedCarrier();
    return carrier !== null && taskEntryState(this.data.device?.dict?.[this.id], carrier === 'ble-typed-v3').available;
  }
  private get canAct(): boolean {
    return this.canRefresh && !!this.controller && this.sameAccount && this.entryAvailable
      && (!this.direct || (!this.reconnectRequired && !!this.direct.link
        && !this.direct.link.signal.aborted && this.directAllowed()));
  }
  get canRefresh(): boolean {
    return this.foreground && !this.busy && !this.readbackBusy && (!!this.controller || this.readFailed);
  }
  private get usedSlots(): number { return this.state().creationCount ?? this.records.length; }
  get canWrite(): boolean { return this.canAct && this.ready && !this.pending; }
  get canCreate(): boolean {
    return this.canWrite && this.targets.length > 0 && this.capacity !== null && this.usedSlots < this.capacity;
  }
  get capacityText(): string {
    if (this.ready && this.capacity !== null) return `已用 ${this.usedSlots} / ${this.capacity} 条`;
    const observed = this.state().observedCapacity;
    return observed === null ? '容量尚未确认' : `设备容量 ${observed} 条；任务列表尚未读完`;
  }
  get creationHint(): string {
    if (this.busy) return '正在查询或确认任务，请稍候。';
    if (this.pending) return '有未确认的管理操作，请先查询并核对原请求。';
    if (!this.ready || this.capacity === null) return '容量尚未确认，请先查询设备的定时能力和当前任务。';
    if (!this.targets.length) return '固件未提供可用于定时的属性，请检查设备代码。';
    if (this.usedSlots >= this.capacity) return '任务容量已满；仍可编辑、停用或删除已有任务。';
    return '';
  }
  get sourceText(): string {
    const carrier = this.displayedCarrier();
    if (!carrier) return '定时任务由设备本地执行，当前连接方式尚未确认。';
    if (this.reconnectRequired) return this.ready
      ? '蓝牙连接已断开。上次查询的任务仅供查看，重新连接后才能修改。'
      : '蓝牙连接已断开。请重新连接并查询当前任务。';
    return carrier === 'ble-typed-v3'
      ? bleTaskSourceText
      : '设备本地执行，通过云端查询和管理。查询与管理需要设备云端连接。';
  }
  get canInitialize(): boolean {
    return this.canAct && !this.recoveryUnsupported
      && !hasLocalAuthorityDraft(this.journal)
      && !(this.journal.carrierRecord && this.pending?.operation === 'initialize')
      && (!!this.journal.authority || ['TASK_SCOPE_REQUIRED', 'TASK_AUTHORITY_REQUIRED'].includes(this.lastCode));
  }
  get canRetry(): boolean { return this.canAct && !!this.pending && !this.journal.held && !this.canInitialize
    && !this.recoveryUnsupported && this.lastCode !== 'TASK_JOURNAL_CHANGED'; }
  private get recoveryUnsupported(): boolean { return this.lastCode === 'TASK_AUTHORITY_RECOVERY_UNSUPPORTED'; }
  private lastCode = '';
  private directAllowed(): boolean {
    const device = this.data.device?.dict?.[this.id];
    return !!this.account && this.sameAccount && this.foreground && this.entryAvailable
      && !!this.direct && directTaskCard(device) === this.direct.card
      && this.bleRoute?.allowed(this.id, this.account) === true
      && this.manifests.canDisplay(this.id) && this.manifests.scope(this.id) === this.direct?.scope;
  }
  private directReady(): boolean {
    if (!this.direct?.link || this.direct.link.signal.aborted) return false;
    try { return this.bleRoute?.ready(this.id) === true; }
    catch { return false; } // A private session can retire before the native event arrives.
  }
  // A budget renewal can legitimately close and replace a session while an
  // operation is running. Its own checks govern that interval. At idle latch
  // the loss until a new owner and a fresh table are acquired by the user.
  private checkIdleConnection(): void {
    if (!this.direct || !this.foreground || this.reconnectRequired
      || (!this.canRefresh && !this.direct.checkingJournal)) return;
    if (!this.directAllowed()) { this.retireDirect('TASK_BLE_ACCESS_UNAVAILABLE'); return; }
    if (!this.directReady()) {
      this.interrupted.set(true);
      this.readFailed = true;
    }
  }
  // Unlike an active BLE command, local bookkeeping never needs to renew
  // the session. A disconnect during this await must survive a fast reconnect.
  private async checkJournal<T>(work: () => Promise<T>): Promise<T> {
    const owner = this.direct;
    if (!owner) return work();
    owner.checkingJournal = true;
    try { return await work(); }
    finally {
      if (owner === this.direct) this.checkIdleConnection();
      owner.checkingJournal = false;
    }
  }
  private retireDirect(code: string): void {
    this.stopView();
    // The durable per-account intent stays with DeviceTaskClient. Do not keep
    // displaying the old owner's pending request after its grant is retired.
    this.journal = { held: false }; this.notice = '';
    this.readFailed = true;
    this.fail(new Error(code));
  }
  private async acquireDirect(controller: AbortController, route: TimerBleRoute, readDeadline: number): Promise<number> {
    const id = this.id;
    const owner = this.direct;
    if (!owner) throw Error('TASK_BLE_ACCESS_UNAVAILABLE');
    const deadline = performance.now() + CONNECTION_BUDGET_MS;
    this.assertCurrent(controller);
    if (!await this.bounded(controller, () => route.hasCredential(id), readDeadline, 'TASK_BLE_CREDENTIAL_TIMEOUT')) {
      throw Error('BLE_DIRECT_CREDENTIAL_NOT_FOUND');
    }
    this.assertCurrent(controller);
    // Only cold native acquisition has a separate budget. With an existing
    // link (e.g. a retained panel), owner synchronization is part of the read.
    const connected = route.connected(id);
    const started = performance.now();
    if (started >= readDeadline) throw Error('TASK_READBACK_TIMEOUT');
    const link = owner.link = route.open(id, controller.signal);
    await this.bounded(controller, () => link.ready, connected ? readDeadline : deadline,
      connected ? 'TASK_READBACK_TIMEOUT' : 'TASK_BLE_CONNECTION_REQUIRED');
    const coldWaitMs = connected ? 0 : performance.now() - started;
    this.assertCurrent(controller);
    if (link.signal.aborted || !route.ready(id)) throw Error('TASK_BLE_CAPABILITY_REQUIRED');
    owner.changes = route.changes(id).subscribe(() => {
      if (this.controller !== controller || this.direct !== owner) return;
      // Ignore expected renewals on a successful read. A failed read must
      // not reuse an owner that briefly lost its authenticated session.
      if (!owner.checkingJournal && (this.phase === 'refreshing' || this.phase === 'readback')
        && !this.directReady()) owner.lostDuringRead = true;
      this.checkIdleConnection();
    });
    void link.closed.then(() => {
      if (this.controller === controller && this.direct?.link === link && this.foreground) {
        // Retiring an owner aborts the read before its catch can report the
        // failure. Keep it separate from the already confirmed submission.
        const readback = this.readbackBusy && this.directAllowed();
        this.retireDirect('TASK_BLE_CONNECTION_REQUIRED');
        if (readback) this.markReadbackFailure(new Error('TASK_BLE_CONNECTION_REQUIRED'));
      }
    });
    return coldWaitMs;
  }
  async open(id: string, view: TaskView = 'table'): Promise<void> {
    this.close(); this.id = id; this.view = view; this.notice = '';
    if (this.data.auth?.uuid) this.account = context(this.data);
    if (!this.foreground) { this.resumeId = id; return; }
    const generation = this.viewGeneration;
    let deadline = performance.now() + OPERATION_BUDGET_MS;
    const started = performance.now(), timing = clientTimings.begin('timer', 'open', started);
    let bootstrapStarted: number | undefined, bootstrapMs: number | null = 0;
    let journalStarted: number | undefined, journalMs: number | null = null;
    let inherited = false;
    const preparation = () => {
      const now = performance.now();
      return { openMs: now - started,
        bootstrapMs: bootstrapMs ?? now - bootstrapStarted!,
        journalMs: journalStarted === undefined ? null : journalMs ?? now - journalStarted };
    };
    this.activeTimings.set(timing, () => timing.finish('cancelled', preparation()));
    try {
      const controller = this.controller = new AbortController();
      this.busy = true;
      if (this.data.authRestoreCompleted?.value === false || this.data.initCompleted?.value === false) {
        bootstrapStarted = performance.now(); bootstrapMs = null;
        await this.bounded(controller, signal => waitForTaskPageBootstrap(this.data, signal, () => API.BASE_URL), deadline, 'TASK_READBACK_TIMEOUT');
        bootstrapMs = performance.now() - bootstrapStarted;
        controller.signal.throwIfAborted();
        if (this.controller !== controller) return;
      }
      if (this.account) this.assertAccount();
      else this.account = context(this.data);
      const carrier = this.client.carrierFor(id);
      if (!taskEntryState(this.data.device?.dict?.[id], carrier === 'ble-typed-v3').available) throw new Error('TASK_PAGE_UNAVAILABLE');
      this.displayedCarrier.set(carrier);
      // Capture the grant before the first journal await. Re-adding a device
      // with the same id cannot inherit the original route's authorization.
      if (carrier === 'ble-typed-v3' && this.bleRoute) {
        const card = directTaskCard(this.data.device.dict[id]);
        const scope = this.manifests.scope(id);
        if (!card || !scope) throw Error('TASK_BLE_ACCESS_UNAVAILABLE');
        this.direct = { scope, card };
        this.assertCurrent(controller);
      }
      journalStarted = performance.now(); timing.update(preparation());
      const journal = await this.bounded(controller, () => this.client.inspect(id), deadline, 'TASK_READBACK_TIMEOUT'); this.assertCurrent(controller);
      journalMs = performance.now() - journalStarted;
      this.journal = journal;
      // Claim the editor's one-shot notice before BLE preparation consumes its
      // window. Publish only after revalidating this view and its original grant.
      const handoff = submissionHandoff.get(this.client);
      if (handoff) submissionHandoff.delete(this.client);
      inherited = !!handoff && handoff.scope === JSON.stringify(this.account) && handoff.id === id
        && handoff.grant === this.direct?.scope && handoff.expires > performance.now();
      if (this.direct && this.bleRoute) {
        const connecting = performance.now();
        this.phase = 'connecting';
        try {
          deadline += await this.acquireDirect(controller, this.bleRoute, deadline);
          this.assertCurrent(controller);
        } finally {
          if (this.controller === controller) this.connectionMs.set(performance.now() - connecting);
        }
      }
      this.busy = false;
      // open measures preparation only; the existing refresh owns list I/O.
      timing.finish('success', preparation()); this.activeTimings.delete(timing);
      if (inherited && handoff) this.notice = handoff.notice;
      await this.readTable(inherited, deadline, performance.now(), { openingStarted: this.direct ? started : undefined });
    } catch (error) {
      timing.finish(generation === this.viewGeneration ? 'failure' : 'cancelled', preparation());
      if (generation === this.viewGeneration) {
        if (this.direct || taskErrorCode(error) === 'TASK_BLE_ACCESS_UNAVAILABLE') {
          this.timings = { ...this.timings, openingReadMs: Math.max(0, performance.now() - started) };
          this.stopView(); this.readFailed = true; this.fail(error);
          if (inherited && this.sameAccount && this.entryAvailable && taskErrorCode(error) !== 'TASK_BLE_ACCESS_UNAVAILABLE')
            this.markReadbackFailure(error);
          return;
        }
        this.busy = false; this.readFailed = !!this.controller; this.fail(error);
      }
    } finally { this.activeTimings.delete(timing); }
  }
  close(): void {
    this.stopView();
    this.connectionMs.set(null);
    this.account = undefined;
    this.displayedCarrier.set(null);
    this.resumeId = undefined; this.resumeGrant = undefined;
    this.clearTable(); this.readFailed = false;
    this.phase = 'idle'; this.timings = emptyTimings(); this.notice = '';
    this.journal = { held: false };
    this.lastCode = '';
  }
  private stopView(): void {
    ++this.viewGeneration; ++this.operation;
    for (const cancel of this.activeTimings.values()) cancel();
    this.activeTimings.clear();
    const link = this.direct?.link;
    this.direct?.changes?.unsubscribe();
    this.direct = undefined;
    this.interrupted.set(false);
    this.controller?.abort(); this.controller = undefined;
    if (link && !link.signal.aborted) link.close();
    this.busy = false; this.phase = 'idle';
    this.state.update(s => ({ ...s, readbackBusy: false, readbackCode: '' }));
  }
  private clearTable(preserveObservation = false): void {
    this.state.update(s => ({ ...s, ready: false, capacity: null, revision: 0, records: [], targets: [], creationCount: null,
      observedCapacity: preserveObservation ? s.observedCapacity : null }));
  }
  ngOnDestroy(): void { this.close(); this.subscription.unsubscribe(); }
  async refresh(): Promise<void> {
    const started = performance.now(), deadline = started + OPERATION_BUDGET_MS;
    // A rejected open may have a controller without a validated carrier. A
    // manual retry must go through bootstrap and admission again. A closed
    // route (including logout) cannot be revived by a late refresh click.
    if (!this.canRefresh) return;
    if (this.account && !this.sameAccount) { this.accountChanged(); return; }
    if (this.direct && !this.directAllowed()) { this.retireDirect('TASK_BLE_ACCESS_UNAVAILABLE'); return; }
    // A phone-side status outage alone doesn't require another BLE scan. Keep
    // the same owner only for an explicit read, with fresh local admission
    // below and the usual authoritative bootstrap inside the task client.
    const recheck = !!this.direct && this.readFailed
      && (this.lastCode === 'TASK_BOOTSTRAP_STATUS_UNAVAILABLE' || this.lastCode === 'TASK_BOOTSTRAP_RATE_LIMITED')
      && !this.reconnectRequired && !this.direct.lostDuringRead
      && this.data.authRestoreCompleted?.value !== false && this.data.initCompleted?.value !== false;
    if (!this.controller || !this.displayedCarrier() || (this.direct && ((this.readFailed && !recheck) || !this.directReady()))) {
      if (this.id) await this.open(this.id, this.view);
      return;
    }
    await this.readTable(false, deadline, started, { recheck });
  }
  private markReadbackFailure(error: unknown): void {
    this.state.update(s => ({ ...s, readbackCode: taskErrorCode(error) }));
    this.error = `回读失败：${this.error}`; this.notice = '';
  }
  private async readTable(readback: boolean, deadline: number, started = performance.now(),
    { openingStarted, recheck }: { openingStarted?: number; recheck?: boolean } = {}): Promise<void> {
    if (!this.canRefresh || !this.controller) return;
    const controller = this.controller, operation = ++this.operation;
    // The manual retry and its local BLE checks share one budget and trace.
    const timing = clientTimings.begin('timer', 'refresh', started);
    this.activeTimings.set(timing, () => timing.finish('cancelled', { refreshMs: performance.now() - started }));
    this.timings = { ...this.timings, refreshMs: null, openingReadMs: undefined };
    if (recheck) {
      this.busy = true; this.phase = 'refreshing';
      try {
        const route = this.bleRoute;
        if (!route || this.client.carrierFor(this.id) !== 'ble-typed-v3') throw Error('TASK_BLE_ACCESS_UNAVAILABLE');
        const journal = await this.checkJournal(() =>
          this.bounded(controller, () => this.client.inspect(this.id), deadline, 'TASK_READBACK_TIMEOUT'));
        this.assertCurrent(controller);
        if (this.reconnectRequired) throw Error('TASK_BLE_CONNECTION_REQUIRED');
        const valid = await this.checkJournal(() =>
          this.bounded(controller, () => route.hasCredential(this.id), deadline, 'TASK_READBACK_TIMEOUT'));
        this.assertCurrent(controller);
        if (!valid) throw Error('BLE_DIRECT_CREDENTIAL_NOT_FOUND');
        if (this.reconnectRequired || !this.directReady()) throw Error('TASK_BLE_CONNECTION_REQUIRED');
        this.journal = journal;
      } catch (error) {
        if (this.controller === controller) {
          // Record the failed read before retiring the link cancels outstanding work.
          const refreshMs = Math.max(0, performance.now() - started);
          this.timings = { ...this.timings, refreshMs, openingReadMs: undefined };
          timing.finish('failure', { refreshMs });
          this.activeTimings.delete(timing);
          this.retireDirect(taskErrorCode(error));
        }
        return;
      } finally {
        if (this.controller === controller) { this.busy = false; this.phase = 'idle'; }
      }
    }
    if (this.direct) this.direct.lostDuringRead = false;
    let read = false, fullTable = false, finished = false;
    this.state.update(s => ({ ...s, readbackBusy: readback, readbackCode: '' }));
    this.busy = !readback; this.phase = readback ? 'readback' : 'refreshing'; this.clearTable(); this.readFailed = false; this.error = ''; this.lastCode = '';
    try {
      this.assertCurrent(controller);
      let assertSession: (() => void) | undefined;
      const observeCapacity = (capacity: number, check?: () => void) => {
        // A timed-out child can still deliver progress while this page owns
        // the same route. Never repopulate a failed read's capacity hint.
        if (finished || performance.now() >= deadline) return;
        this.assertOperation(controller, operation);
        assertSession = check;
        this.state.update(s => ({ ...s, observedCapacity: capacity }));
      };
      const assertPublication = () => {
        this.assertOperation(controller, operation);
        // A fast reconnect may already be ready again before the native
        // connection event reaches this view. Require the session that read
        // this snapshot, not merely a healthy link with the same device ID.
        assertSession?.();
        if (performance.now() >= deadline) throw Error('TASK_READBACK_TIMEOUT');
      };
      if (this.view === 'create') {
        const { catalog, revision, count, records, journal } =
          await this.bounded(controller, signal => this.client.creationSnapshot(this.id, signal, observeCapacity, deadline), deadline, 'TASK_READBACK_TIMEOUT');
        this.assertOperation(controller, operation);
        if (this.direct && !this.directReady()) throw Error('TASK_BLE_CONNECTION_REQUIRED');
        if (count > catalog.capacity || records && records.length !== count) throw new Error('TASK_CONTRACT_INVALID');
        fullTable = records !== undefined;
        const targets = taskTargets(catalog, this.manifests.load(this.id));
        assertPublication();
        this.state.update(s => ({ ...s, capacity: catalog.capacity, revision, records: records ?? [],
          creationCount: fullTable ? null : count, targets, journal, ready: true }));
      } else {
        const { catalog, table } = await this.bounded(controller, signal => this.client.snapshot(this.id, signal, observeCapacity, undefined, deadline), deadline, 'TASK_READBACK_TIMEOUT');
        this.assertOperation(controller, operation);
        const journal = await this.checkJournal(() =>
          this.bounded(controller, () => this.client.inspect(this.id), deadline, 'TASK_READBACK_TIMEOUT'));
        this.assertOperation(controller, operation);
        if (this.direct && (this.reconnectRequired || !this.directReady())) throw Error('TASK_BLE_CONNECTION_REQUIRED');
        if (table.records.length > catalog.capacity) throw new Error('TASK_CONTRACT_INVALID');
        fullTable = true;
        const targets = taskTargets(catalog, this.manifests.load(this.id));
        assertPublication();
        this.state.update(s => ({ ...s, capacity: catalog.capacity, revision: table.revision, records: table.records,
          creationCount: null, targets, journal, ready: true }));
      }
      read = true;
    } catch (error) {
      if (this.controller === controller && this.operation === operation) {
        this.readFailed = true;
        try { this.assertCurrent(controller); } catch (changed) { error = changed; }
        if (error instanceof Error && error.message === 'TASK_DEADLINE_EXPIRED') error = new Error('TASK_READBACK_TIMEOUT');
        // Only a transient connection loss can keep the current read's narrow
        // hint. Auth/contract/UNKNOWN failures cannot reuse it as permission.
        const preserve = ['TASK_DEVICE_OFFLINE', 'TASK_CONNECTION_NOT_READY', 'TASK_CONNECTION_CHANGED',
          'TASK_CONNECTION_AMBIGUOUS'].includes(taskErrorCode(error))
          && this.displayedCarrier() !== null
          && taskEntryState(this.data.device?.dict?.[this.id], this.displayedCarrier() === 'ble-typed-v3').available;
        this.fail(error, preserve);
        if (readback) this.markReadbackFailure(error);
      }
    }
    finally {
      finished = true;
      if (this.controller === controller && this.operation === operation) {
        const ended = performance.now();
        this.timings = { ...this.timings, refreshMs: Math.max(0, ended - started),
          openingReadMs: openingStarted === undefined ? undefined : Math.max(0, ended - openingStarted) };
        timing.finish(read ? 'success' : 'failure', { refreshMs: this.timings.refreshMs },
          read ? fullTable ? 'list-read' : 'fresh' : 'none');
        this.busy = false; this.phase = 'idle';
        this.state.update(s => ({ ...s, readbackBusy: false }));
      } else {
        timing.finish('cancelled', { refreshMs: Math.max(0, performance.now() - started) });
      }
      this.activeTimings.delete(timing);
    }
  }
  async write(intent: Mutation, refreshAfter = true, confirmedAt?: number): Promise<boolean> {
    this.checkIdleConnection();
    if (this.view === 'create' && intent.operation !== 'create' && intent.operation !== 'initialize') return false;
    if (intent.operation === 'initialize' ? !this.canInitialize : !this.canWrite) return false;
    if (intent.operation === 'create' && !this.canCreate) return false;
    if ('expectedRevision' in intent && intent.expectedRevision !== this.revision) throw new Error('TASK_TABLE_CHANGED');
    if ('definition' in intent && !this.targets.some(t => t.key === intent.definition.key && t.valueType === intent.definition.valueType))
      throw new Error('TASK_TARGET_UNAVAILABLE');
    const expected = this.journal;
    const authorityRecovery = intent.operation === 'initialize' && !!expected.pending;
    return this.mutate((signal, onDispatch, deadline) => authorityRecovery
      ? this.client.synchronizeAuthority(this.id, expected, signal, onDispatch, undefined, deadline)
      : this.client.submit(this.id, intent, signal, onDispatch, undefined, deadline), refreshAfter, authorityRecovery, intent.operation, confirmedAt);
  }
  async retry(expected: TaskPendingState = this.journal, confirmedAt?: number): Promise<boolean> {
    this.checkIdleConnection();
    if (!this.canRetry) return false;
    if (JSON.stringify(expected) !== JSON.stringify(this.journal)) {
      this.fail(new Error('TASK_JOURNAL_CHANGED')); return false;
    }
    return this.mutate((signal, onDispatch, deadline) => this.client.retry(this.id, signal, onDispatch, undefined, deadline, expected), true, false, 'retry', confirmedAt);
  }
  get canDiscardAuthorityDraft(): boolean {
    return this.canAct && this.readFailed && !this.ready && this.displayedCarrier() === 'ble-typed-v3'
      && this.directReady() && ['TASK_SCOPE_REQUIRED', 'TASK_AUTHORITY_REQUIRED'].includes(this.lastCode)
      && hasLocalAuthorityDraft(this.journal);
  }

  async discardAuthorityDraft(expected: TaskPendingState, confirmed: true): Promise<void> {
    this.checkIdleConnection();
    if (confirmed !== true || !this.canDiscardAuthorityDraft || expected !== this.journal) throw Error('TASK_JOURNAL_CHANGED');
    const controller = this.controller!, deadline = performance.now() + OPERATION_BUDGET_MS;
    const check = () => {
      this.assertCurrent(controller);
      if (this.journal !== expected || this.reconnectRequired || !this.directReady()) throw Error('TASK_JOURNAL_CHANGED');
    };
    check();
    this.busy = true;
    try {
      const remaining = await this.checkJournal(() => this.bounded(controller,
        signal => this.client.discardAuthorityDraft(this.id, expected, true, signal, deadline, check),
        deadline, 'TASK_READBACK_TIMEOUT'));
      check();
      this.journal = remaining;
      this.notice = remaining.pending
        ? '已清除本机授权草稿。原任务请求仍保留，请重新确认授权。'
        : '已清除本机授权草稿。需要时请重新确认授权。';
    } finally { if (this.controller === controller) this.busy = false; }
  }

  // Recovery only queries the original issuer. It never opens a BLE lease,
  // sends an initialization request or infers expiry from the phone clock.
  get canCheckAuthority(): boolean {
    const { carrierRecord: record, authority, pending } = this.journal;
    const checkpoint = record?.checkpoints?.[authority ? 'authority' : 'pending'];
    return !!this.controller && this.canRefresh && this.sameAccount && this.entryAvailable
      && (!this.direct || this.directAllowed()) && this.displayedCarrier() === 'ble-typed-v3'
      && (authority ?? pending)?.operation === 'initialize' && !!checkpoint
      && (checkpoint.operationClass === 1 || checkpoint.operationClass === 2)
      && (checkpoint.phase === 'reserved' || checkpoint.phase === 'prepared') && checkpoint.resultDigest === null;
  }
  async checkAuthority(expected: TaskPendingState): Promise<boolean> {
    if (!this.canCheckAuthority || expected !== this.journal) return false;
    const controller = this.controller!;
    const deadline = performance.now() + OPERATION_BUDGET_MS;
    this.assertCurrent(controller);
    this.busy = true;
    try {
      const expired = await this.checkJournal(() => this.bounded(controller,
        signal => this.client.checkExpiredAuthority(this.id, expected, signal, deadline),
        deadline, 'TASK_READBACK_TIMEOUT'));
      this.assertCurrent(controller);
      return expired && expected === this.journal;
    } finally { if (this.controller === controller) this.busy = false; }
  }
  async releaseAuthority(expected: TaskPendingState, confirmed: true): Promise<void> {
    if (confirmed !== true || !this.canCheckAuthority || expected !== this.journal) throw Error('TASK_JOURNAL_CHANGED');
    const controller = this.controller!;
    const deadline = performance.now() + OPERATION_BUDGET_MS;
    this.assertCurrent(controller);
    this.busy = true;
    try {
      const remaining = await this.checkJournal(() => this.bounded(controller,
        signal => this.client.releaseExpiredAuthority(this.id, expected, true, signal, deadline),
        deadline, 'TASK_READBACK_TIMEOUT'));
      this.assertCurrent(controller);
      if (expected !== this.journal) throw Error('TASK_JOURNAL_CHANGED');
      this.journal = remaining;
      this.notice = '已结束这次未签发的授权申请。没有重新下发任务。';
    } finally { if (this.controller === controller) this.busy = false; }
    await this.refresh();
  }
  // UI must first show the fresh table and explicitly explain that this is NOT
  // a device cancellation. Exact request comparison prevents clearing a new intent.
  async forget(expected: TaskPendingState): Promise<void> {
    this.checkIdleConnection();
    if (!this.canReviewPending) throw new Error('TASK_TABLE_UNAVAILABLE');
    const deadline = performance.now() + OPERATION_BUDGET_MS;
    const journal = this.journal;
    if (JSON.stringify(expected) !== JSON.stringify(journal)) throw Error('TASK_JOURNAL_CHANGED');
    const controller = this.controller!; this.assertCurrent(controller); this.busy = true;
    const current = () => {
      this.assertCurrent(controller);
      if (this.journal !== journal) throw Error('TASK_JOURNAL_CHANGED');
    };
    try {
      await this.checkJournal(() => this.bounded(controller,
        signal => this.client.forgetPending(this.id, expected, signal, deadline, current),
        deadline, 'TASK_READBACK_TIMEOUT'));
      current(); this.journal = { held: false };
      this.notice = '仅停止追踪原请求；设备上可能已安装/执行的任务没有被取消。';
    } finally { if (this.controller === controller) this.busy = false; }
  }
  get canReviewPending(): boolean { return this.canAct && this.ready && this.state().creationCount === null && !!this.pending; }
  private async mutate(send: (signal: AbortSignal, onDispatch: () => void, deadline: number) => Promise<TaskResponse>, refreshAfter = true, authorityRecovery = false, operationKind: TimingOperation = 'retry', confirmedAt?: number): Promise<boolean> {
    const controller = this.controller; if (!controller) return false;
    // Retries and authority recovery belong to the journal's original carrier.
    // Only BLE charges Ionic's dismissal time to the confirmation budget.
    const recovering = operationKind === 'retry' || authorityRecovery;
    const bleDispatch = this.usesBle(recovering);
    const enteredAt = performance.now();
    const started = bleDispatch && confirmedAt !== undefined ? confirmedAt : enteredAt;
    if (!Number.isFinite(started) || started < 0 || started > enteredAt) {
      this.fail(new Error('TASK_SUBMISSION_TIMEOUT'), false, recovering); return false;
    }
    const operation = ++this.operation;
    const deadline = started + OPERATION_BUDGET_MS;
    let dispatched: number | undefined, confirmed = false, finished = false;
    const timing = clientTimings.begin('timer', operationKind, started);
    this.activeTimings.set(timing, () => timing.finish('cancelled', {
      submissionMs: performance.now() - started,
      dispatchWaitMs: dispatched === undefined ? null : dispatched - started,
      confirmationMs: null,
    }));
    this.busy = true; this.phase = 'submitting'; this.readFailed = false;
    this.timings = { ...emptyTimings(), bleDispatch };
    this.state.update(s => ({ ...s, readbackBusy: false, readbackCode: '' }));
    this.clearTable(); this.error = ''; this.notice = '';
    try {
      const response = await this.bounded(controller, signal => send(signal, () => {
        if (this.controller !== controller || this.operation !== operation || controller.signal.aborted || finished || dispatched !== undefined) return;
        dispatched = performance.now(); this.phase = 'confirming';
        this.timings = { ...this.timings, dispatchWaitMs: Math.max(0, dispatched - started) };
        timing.update({ dispatchWaitMs: this.timings.dispatchWaitMs });
      }, deadline), deadline, 'TASK_SUBMISSION_TIMEOUT');
      this.assertOperation(controller, operation);
      const now = performance.now();
      this.timings = { ...this.timings, submissionMs: Math.max(0, now - started),
        confirmationMs: dispatched === undefined ? null : Math.max(0, now - dispatched), evidence: response.evidence };
      // The client has already verified the response and settled the exact
      // intent. A slow final route check cannot make it eligible for replay.
      this.journal = authorityRecovery ? { ...this.journal, authority: undefined, held: true } : { held: false };
      if (bleDispatch && now >= deadline) {
        const receipt = response.evidence === 'historical' ? '已收到历史确认' : '已收到设备确认';
        this.lastCode = 'TASK_SUBMISSION_TIMEOUT';
        this.error = (authorityRecovery ? '授权同步' : '') + receipt + '，但页面核对已达 3 秒时限。请手动查询当前任务，勿重复下发。';
        return false;
      }
      confirmed = true;
      timing.finish('success', { submissionMs: this.timings.submissionMs,
        dispatchWaitMs: this.timings.dispatchWaitMs, confirmationMs: this.timings.confirmationMs }, response.evidence);
      this.activeTimings.delete(timing);
      this.phase = 'confirmed';
      this.notice = authorityRecovery
        ? (response.evidence === 'historical' ? '下发成功：授权同步已有历史确认；原操作仍需核对，不会自动重提。'
          : '下发成功：设备已确认授权同步；原操作仍需核对，不会自动重提。')
        : response.evidence === 'historical' ? '原请求下发成功（历史确认）；仍需回读核对当前任务。' : '下发成功';
      if (!refreshAfter) submissionHandoff.set(this.client, { scope: JSON.stringify(this.account), id: this.id, grant: this.direct?.scope,
        notice: this.notice, expires: performance.now() + OPERATION_BUDGET_MS });
    } catch (error) {
      if (this.controller === controller && this.operation === operation) {
        // A late error cannot authorize inspection of a replacement account's
        // journal. The old intent remains owned by its original client scope.
        try { this.assertCurrent(controller); } catch (changed) { this.fail(changed); return false; }
        this.fail(error, false, recovering);
        // A rejection covers only this submission. Inspect the local journal
        // for any earlier unresolved attempt without starting a device readback.
        try {
          const journal = await this.bounded(controller, () => this.client.inspect(this.id), deadline, 'TASK_SUBMISSION_TIMEOUT');
          this.assertOperation(controller, operation); this.journal = journal;
        } catch { /* Keep the original diagnostic; explicit refresh can inspect the durable intent. */ }
      }
    } finally {
      finished = true;
      if (this.controller === controller && this.operation === operation) {
        if (!confirmed) this.timings = { ...this.timings, submissionMs: Math.max(0, performance.now() - started) };
        timing.finish(confirmed ? 'success' : 'failure', {
          submissionMs: this.timings.submissionMs, dispatchWaitMs: this.timings.dispatchWaitMs,
          confirmationMs: this.timings.confirmationMs,
        }, this.timings.evidence ?? 'none');
        this.busy = false;
        if (!confirmed) this.phase = 'idle';
      }
      this.activeTimings.delete(timing);
    }
    const accepted = confirmed && this.controller === controller && this.operation === operation;
    if (accepted && refreshAfter && this.foreground) void this.readTable(true, performance.now() + OPERATION_BUDGET_MS);
    else if (this.controller === controller) this.checkIdleConnection();
    return accepted;
  }
  private assertOperation(controller: AbortController, operation: number): void {
    this.assertCurrent(controller);
    if (this.operation !== operation) throw new Error('TASK_OPERATION_CHANGED');
  }
  private bounded<T>(parent: AbortController, run: (signal: AbortSignal) => Promise<T>, deadline: number, code: string): Promise<T> {
    const child = new AbortController();
    let timer!: ReturnType<typeof setTimeout>, onAbort!: () => void;
    const result = new Promise<T>((resolve, reject) => {
      onAbort = () => { reject(parent.signal.reason ?? new Error('TASK_ACCOUNT_CHANGED')); child.abort(); };
      if (parent.signal.aborted) { onAbort(); return; }
      if (performance.now() >= deadline) { reject(new Error(code)); child.abort(); return; }
      parent.signal.addEventListener('abort', onAbort, { once: true });
      timer = setTimeout(() => { reject(new Error(code)); child.abort(); }, Math.max(0, deadline - performance.now()));
      try {
        child.signal.throwIfAborted();
        run(child.signal).then(value => {
          // A settled Promise may run before an overdue timer callback when
          // the event loop was busy. Completion still owns the original budget.
          if (performance.now() >= deadline) { reject(new Error(code)); child.abort(); }
          else resolve(value);
        }, error => {
          // A carrier deadline check may win the race against our timeout.
          if (error instanceof Error && error.message === 'TASK_DEADLINE_EXPIRED' && performance.now() >= deadline) {
            reject(new Error(code)); child.abort();
          } else reject(error);
        });
      } catch (error) { reject(error); }
    });
    return result.finally(() => { clearTimeout(timer); parent.signal.removeEventListener('abort', onAbort); });
  }
  private assertCurrent(controller: AbortController): void {
    controller.signal.throwIfAborted();
    if (this.controller !== controller) throw new Error('TASK_ACCOUNT_CHANGED');
    this.assertAccount();
    if (!this.entryAvailable) throw new Error('TASK_PAGE_UNAVAILABLE');
    if (this.direct && !this.directAllowed()) throw new Error('TASK_BLE_ACCESS_UNAVAILABLE');
  }
  private assertAccount(): void {
    if (!this.sameAccount) throw new Error('TASK_ACCOUNT_CHANGED');
  }
  // An older cloud request may still be pending on today's BLE view.
  private usesBle(recoveringPending: boolean): boolean {
    return recoveringPending && this.pending ? !!this.journal.carrierRecord : this.displayedCarrier() === 'ble-typed-v3';
  }
  private fail(error: unknown, preserveObservation = false, recoveringPending = false): void {
    if (this.account && !this.sameAccount) { this.accountChanged(); return; }
    this.clearTable(preserveObservation);
    this.lastCode = taskErrorCode(error);
    const entry = taskEntryState(this.data.device?.dict?.[this.id], this.displayedCarrier() === 'ble-typed-v3');
    if (!entry.available) {
      if (this.displayedCarrier() === 'cloud-v1') {
        this.cloudEditScope = {};
        const handoff = submissionHandoff.get(this.client);
        if (handoff?.id === this.id && handoff.scope === JSON.stringify(this.account)) submissionHandoff.delete(this.client);
      }
      this.displayedCarrier.set(null);
      this.journal = { held: false };
      this.notice = '';
    }
    // Only recovery follows the pending intent. A fresh read uses the current
    // link even if a previous cloud write is still waiting for confirmation.
    const bleRequest = this.usesBle(recoveringPending);
    if (bleRequest && this.lastCode === 'TASK_CONNECTION_CHANGED') {
      this.error = '蓝牙连接或授权状态已变化，请重新连接后手动查询。原未确认的请求仍保留。';
      return;
    }
    if (bleRequest && this.lastCode === 'TASK_OUTCOME_UNKNOWN') {
      this.error = '尚未确认蓝牙请求的结果，请查询当前任务。查询不会重新下发原请求。';
      return;
    }
    this.error = this.lastCode === 'TASK_PAGE_UNAVAILABLE' && !entry.available
      ? entry.description : taskErrorText(error);
  }
}
