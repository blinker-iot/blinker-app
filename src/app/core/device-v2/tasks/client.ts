import { HttpClient, HttpContext } from '@angular/common/http';
import { firstValueFrom, from, fromEvent, takeUntil, throwError, timeout, timer } from 'rxjs';
import { API } from '../../../configs/api.config';
import { DeviceV2AccountContext, deviceV2AccountStoragePrefix, validateDeviceV2AccountScope } from '../account-scope';
import { base64UrlEncode } from '../base64url';
import { IntentStorage } from '../intent-storage';
import { TaskCatalog, TaskIntent, TaskRecord, TaskRequest, TaskResponse, taskDeviceId, taskRequest, taskResponse } from './contract';
import { snapshotRequest, snapshotResponse, type TaskSnapshotRequest } from './snapshot-contract';
import { GATEWAY_NO_AUTH_REPLAY, GATEWAY_TASK_SNAPSHOT_RENEW } from '../../injectable/server.interceptor';
import { GatewayHttpError } from '../../model/response.model';
import {carrierApi,TaskCarrierChoice,TaskCarrierCheckpoint,TaskOperationDeadline,assertTaskOperation,taskOperationDeadline} from './task-carrier-context';
import {TaskCarrierJournalRecord,newTaskCarrierJournal,parseTaskCarrierJournal} from './task-carrier-journal';

// A local HTTP-start observation, not proof of Broker delivery or device receipt.
export interface TaskApiTiming {
  operation: TaskRequest['operation'];
  index?: number | null;
  phase: 'pace' | 'http' | 'validate' | 'server';
  durationMs: number;
  status: 'ok' | 'error';
  detail?: string;
}
export type TaskTimingObserver = (timing: TaskApiTiming) => void;
// A local HTTP-start observation, not proof of Broker delivery or device receipt.
export interface TaskApi { execute(id: string, request: TaskRequest, signal: AbortSignal, onDispatch?: () => void, onTiming?: TaskTimingObserver, limitMonotonic?: number): Promise<TaskResponse>;
  supportsSnapshot?(id: string): boolean;
  snapshot?(id: string, request: TaskSnapshotRequest, signal: AbortSignal, onTiming?: TaskTimingObserver,
    limitMonotonic?: number, current?: () => void): Promise<unknown>;
}

function notifyDispatch(callback?: () => void): void {
  try { callback?.(); } catch { /* Diagnostics must not change request or journal outcomes. */ }
}
// A WebView may resume an IDB or pacing continuation before servicing the
// page's overdue timeout callback. Never let that continuation start more I/O.
function assertCloudDispatch(signal: AbortSignal, limitMonotonic?: number): void {
  signal.throwIfAborted();
  if (limitMonotonic !== undefined && !(performance.now() < limitMonotonic)) throw new Error('TASK_DEADLINE_EXPIRED');
}
export class HttpTaskApi implements TaskApi {
  private nextAt = 0;
  private pacedReadDevice?: string;
  private active = 0;
  private canNegotiateRead = false;
  constructor(private readonly http: HttpClient, private readonly snapshotCapacity: (id: string) => number | undefined = () => undefined) {}
  supportsSnapshot(id: string): boolean {
    taskDeviceId(id);
    const capacity = this.snapshotCapacity(id);
    return Number.isInteger(capacity) && capacity >= 1 && capacity <= 10;
  }
  async snapshot(id: string, request: TaskSnapshotRequest, signal: AbortSignal, _onTiming?: TaskTimingObserver,
    limitMonotonic = performance.now() + 3000, current?: () => void): Promise<unknown> {
    assertCloudDispatch(signal, limitMonotonic);
    if (!this.supportsSnapshot(id)) throw Error('TASK_SNAPSHOT_DISABLED');
    const capacity = this.snapshotCapacity(id), body = snapshotRequest(request);
    // A broker-v1 hint covers a single ordinary read, never a multi-page
    // snapshot. Consume it conservatively and preserve post-request pacing.
    this.pacedReadDevice = undefined;
    this.canNegotiateRead = false;
    ++this.active;
    try {
      const delay = this.nextAt - performance.now();
      if (delay > 0) await firstValueFrom(timer(delay).pipe(takeUntil(fromEvent(signal, 'abort'))));
      const check = () => {
        current?.();
        if (capacity !== this.snapshotCapacity(id)) throw Error('TASK_SNAPSHOT_DISABLED');
        assertCloudDispatch(signal, limitMonotonic);
      };
      check();
      try {
        const response = await firstValueFrom(this.http.post<{
          status: number; data: { catalog?: { receipt?: { result?: { capacity?: number } } } };
        }>(API.DEVICE_V2.TASK_SNAPSHOT(id), body, {
          observe: 'response', context: new HttpContext().set(GATEWAY_NO_AUTH_REPLAY, true)
            .set(GATEWAY_TASK_SNAPSHOT_RENEW, id),
        }).pipe(timeout(Math.max(1, Math.ceil(limitMonotonic - performance.now()))), takeUntil(fromEvent(signal, 'abort'))));
        check();
        if (response.status !== 200 || response.body?.status !== 200 || Object.keys(response.body).length !== 2
            || !/(?:^|,)\s*no-store\s*(?:,|$)/i.test(response.headers.get('Cache-Control') ?? '')
            || response.body.data?.catalog?.receipt?.result?.capacity !== capacity
            || new TextEncoder().encode(JSON.stringify(response.body.data)).length > 65536) throw Error('TASK_SNAPSHOT_INVALID');
        return response.body.data; // DeviceTaskClient verifies both receipts and the catalog fingerprint.
      } catch (error) {
        if (error instanceof GatewayHttpError && error.httpStatus === 401 &&
            error.code !== 'TASK_SNAPSHOT_SESSION_RENEWED' && error.code !== 'AUTH_SESSION_CHANGED') {
          throw new GatewayHttpError({ httpStatus: 401, code: 'TASK_SNAPSHOT_AUTH_REQUIRED',
            message: 'The task snapshot requires a valid login.' });
        }
        throw error;
      } finally { this.nextAt = performance.now() + 550; }
    } finally { --this.active; }
  }
  async execute(id: string, request: TaskRequest, signal: AbortSignal, onDispatch?: () => void, _onTiming?: TaskTimingObserver, limitMonotonic?: number): Promise<TaskResponse> {
    assertCloudDispatch(signal, limitMonotonic);
    const pacedDevice = this.pacedReadDevice;
    this.pacedReadDevice = undefined;
    // Consume on the next attempt; overlapping calls cannot renew the hint.
    this.canNegotiateRead = ++this.active === 1;
    try {
      signal.throwIfAborted();
      taskDeviceId(id);
      const owned = taskRequest(request);
      const read = owned.operation === 'read' || owned.operation === 'catalog';
      // Keep the Prepare + Commit cooldown unless the Broker has taken over
      // pacing for the immediately following READ of this same device.
      const delay = this.nextAt - performance.now();
      if (delay > 0 && !(read && pacedDevice === id)) {
        await firstValueFrom(timer(delay).pipe(takeUntil(fromEvent(signal, 'abort'))));
      }
      assertCloudDispatch(signal, limitMonotonic);
      try {
        notifyDispatch(onDispatch);
        assertCloudDispatch(signal, limitMonotonic);
        const response = await firstValueFrom(this.http.post<{ status: number; data: unknown }>(
          API.DEVICE_V2.TASKS(id), owned, { observe: 'response' },
        ).pipe(timeout(20000), takeUntil(fromEvent(signal, 'abort'))));
        signal.throwIfAborted();
        if (response.status !== 200 || response.body?.status !== 200
          || !/(?:^|,)\s*no-store\s*(?:,|$)/i.test(response.headers.get('Cache-Control') ?? '')) throw new Error('TASK_RESPONSE_INVALID');
        const result = taskResponse(response.body.data, id, owned);
        if (this.canNegotiateRead && read && result.evidence === 'fresh') {
          const pacing = response.headers.getAll('X-Blinker-Task-Read-Pacing');
          if (pacing?.length === 1 && pacing[0] === 'broker-v1') this.pacedReadDevice = id;
        }
        return result;
      } finally { this.nextAt = performance.now() + 550; }
    } finally { --this.active; }
  }
}

export interface TaskPendingState {
  pending?: TaskRequest;
  authority?: TaskRequest;
  held: boolean;
  carrierRecord?:TaskCarrierJournalRecord;
}
type TaskTable = { revision: number; records: TaskRecord[] };
// The BLE read may renew its session before obtaining the signed table.
// Carry only the final session check through the UI's local journal wait.
type SnapshotObserver = (capacity: number, assertSession?: () => void) => void;
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

// An issuer request is only allowed after the reserved checkpoint commits.
// Preserve any other pending command, including its full recovery evidence.
export function hasLocalAuthorityDraft(state: TaskPendingState): boolean {
  const record = state.carrierRecord;
  if (!state.held || record?.carrier !== 'ble-typed-v3' || record.format !== 'task-carrier/3'
      || !same(record.pending, state.pending) || !same(record.authority ?? undefined, state.authority)
      || record.checkpoints.authority !== null) return false;
  if (record.authority) return record.authority.operation === 'initialize' && record.pending.operation !== 'initialize';
  return record.pending.operation === 'initialize' && record.checkpoints.pending === null;
}
// One unresolved management intent plus at most one explicit authority recovery
// per account/device, atomically stored in the same record. This is not a retry
// queue: no background work, auto-Start, revision refresh or transport fallback.
// Storage contains typed intent only, never a DeviceKey, Grant or session token.
export class DeviceTaskClient {
  private readonly active = new Set<string>();
  private readonly storagePending = new Set<string>();
  private readonly expiredReviews = new WeakMap<TaskPendingState, {
    key: string; epoch: number; text: string; attemptId: string;
  }>();
  // Only complete, authenticated capability targets live here. A cache hit
  // still requires fresh metadata; task tables, grants and receipts never do.
  private readonly catalogs = new Map<string, TaskCatalog>();
  private catalogScope?: string;
  private catalogGeneration = 0;
  constructor(private readonly api: TaskApi, private readonly storage: IntentStorage,
    private readonly context: () => DeviceV2AccountContext,
    private readonly random: () => Uint8Array = () => crypto.getRandomValues(new Uint8Array(16)),
    private readonly manifestTargets?: (id: string) => TaskCatalog['targets'] | undefined) {}

  async pending(id: string): Promise<TaskRequest | undefined> {
    return (await this.inspect(id)).pending;
  }
  async inspect(id: string): Promise<TaskPendingState> {
    const account = this.capture(), key = this.key(account, id);
    const value = await this.load(key); this.assertAccount(account); return value;
  }
  // The prompt is tied to one inspected object and the exact persisted bytes.
  // Even a positive first observation never changes the journal.
  async checkExpiredAuthority(id: string, expected: TaskPendingState,
    signal = new AbortController().signal, limitMonotonic?: number): Promise<boolean> {
    this.expiredReviews.delete(expected);
    if (!expected.carrierRecord || (expected.authority ?? expected.pending)?.operation !== 'initialize') return false;
    try {
      return !!await this.inspectExpiredAuthority(id, expected, signal, limitMonotonic, false);
    } catch {
      return false;
    }
  }

  async releaseExpiredAuthority(id: string, expected: TaskPendingState, confirmed: true,
    signal = new AbortController().signal, limitMonotonic?: number): Promise<TaskPendingState> {
    if (confirmed !== true) throw Error('TASK_JOURNAL_CHANGED');
    const remaining = await this.inspectExpiredAuthority(id, expected, signal, limitMonotonic, true);
    if (!remaining) throw Error('TASK_JOURNAL_CHANGED');
    return remaining;
  }

  private async inspectExpiredAuthority(id: string, expected: TaskPendingState, signal: AbortSignal,
    limitMonotonic: number | undefined, release: boolean): Promise<TaskPendingState | null> {
    const review = this.expiredReviews.get(expected);
    this.expiredReviews.delete(expected);
    const account = this.capture(), key = this.key(account, id), api = carrierApi(this.api);
    if (!api?.expiredAuthorityAttempt || !this.storage.compareAndSet
      || api.selectCarrier(id, account) !== 'ble-typed-v3'
      || (release && (review?.key !== key || review.epoch !== account.sessionEpoch))) return null;
    const deadline = taskOperationDeadline(limitMonotonic);
    return this.exclusive(key, async () => {
      const current = () => { this.assertAccount(account); assertTaskOperation(deadline, signal); };
      const text = await this.readWithin(key, deadline, signal);
      current();
      if (!text || (release && text !== review.text)) return null;
      const state = this.parseJournal(text), record = state.carrierRecord;
      if (!record || !same(state, expected)) return null;
      const attemptId = await api.expiredAuthorityAttempt!(id, account, record, signal, deadline);
      current();
      if (!attemptId || !same(state, expected)) return null;
      if (!release) {
        this.expiredReviews.set(expected, { key, epoch: account.sessionEpoch, text, attemptId });
        return state;
      }
      if (review.attemptId !== attemptId) return null;
      // A secondary authorization never settles the original pending write.
      const next = record.authority
        ? JSON.stringify({ ...record, authority: null, checkpoints: { ...record.checkpoints, authority: null } })
        : null;
      const changed = await this.storageWithin(key, deadline, signal, () => {
        current();
        if (!same(state, expected)) throw Error('TASK_JOURNAL_CHANGED');
        return this.storage.compareAndSet!(key, text, next);
      });
      current();
      return changed ? this.parseJournal(next) : null;
    });
  }
  // Local pre-reservation cleanup only. A reserved request always needs the
  // existing issuer review or a new task table, even if the phone timed out.
  async discardAuthorityDraft(id: string, expected: TaskPendingState, confirmed: true,
    signal: AbortSignal, limitMonotonic: number, assertView: () => void): Promise<TaskPendingState> {
    const account = this.capture(), key = this.key(account, id);
    const deadline = taskOperationDeadline(limitMonotonic);
    const reviewed = JSON.stringify(expected);
    const check = () => {
      this.assertAccount(account);
      assertView();
      if (confirmed !== true || !hasLocalAuthorityDraft(expected) || JSON.stringify(expected) !== reviewed
          || carrierApi(this.api)?.selectCarrier(id, account) !== 'ble-typed-v3') throw Error('TASK_JOURNAL_CHANGED');
      assertTaskOperation(deadline, signal);
    };
    return this.exclusive(key, async () => {
      check();
      if (!this.storage.compareAndSet) throw Error('TASK_JOURNAL_UNAVAILABLE');
      const raw = await this.readWithin(key, deadline, signal);
      check();
      const state = this.parseJournal(raw), record = state.carrierRecord;
      if (!record || !hasLocalAuthorityDraft(state) || !same(state, expected)
          || raw !== JSON.stringify(record)) throw Error('TASK_JOURNAL_CHANGED');
      const next = record.authority ? JSON.stringify({ ...record, authority: null }) : null;
      const changed = await this.storageWithin(key, deadline, signal, () => {
        check();
        return this.storage.compareAndSet!(key, raw, next);
      });
      check();
      if (!changed) throw Error('TASK_JOURNAL_CHANGED');
      return this.parseJournal(next);
    });
  }

  // Only the explicit UI decision after a fresh table read calls this. It
  // releases the local intent, NOT the remote task/request or its execution.
  async forgetPending(id: string, expected: TaskPendingState, signal = new AbortController().signal,
    limitMonotonic?: number, assertView?: () => void): Promise<void> {
    const account = this.capture(), key = this.key(account, id);
    const deadline = taskOperationDeadline(limitMonotonic);
    const reviewed = JSON.stringify(expected);
    const current = () => {
      this.assertAccount(account);
      assertView?.();
      if (!expected.pending || JSON.stringify(expected) !== reviewed) throw Error('TASK_JOURNAL_CHANGED');
      assertTaskOperation(deadline, signal);
    };
    await this.exclusive(key, async () => {
      current();
      // A late observation alone cannot change the journal. A dispatched
      // deletion still owns the storage fence after the page stops waiting.
      const raw = await this.storageWithin(key, deadline, signal, () => this.storage.getItem(key), 'detached-read');
      current();
      if (raw === null || !same(this.parseJournal(raw), expected)) throw Error('TASK_JOURNAL_CHANGED');
      const removed = await this.storageWithin(key, deadline, signal, async () => {
        current();
        if (this.storage.compareAndSet) return this.storage.compareAndSet(key, raw, null);
        // Older in-memory clients can only drop a legacy intent. Recheck
        // synchronously in the same turn as removal; BLE always requires CAS.
        if (expected.carrierRecord) throw Error('TASK_JOURNAL_CHANGED');
        const latest = this.storage.getItem(key);
        if (latest !== raw) {
          if (latest instanceof Promise) void latest.catch(() => undefined);
          throw Error('TASK_JOURNAL_CHANGED');
        }
        current();
        await this.storage.removeItem(key);
        return true;
      });
      current();
      if (!removed) throw Error('TASK_JOURNAL_CHANGED');
    });
  }
  async submit(id: string, intent: Exclude<TaskIntent, { operation: 'read' | 'catalog' }>, signal = new AbortController().signal, onDispatch?: () => void, onTiming?: TaskTimingObserver, limitMonotonic?: number): Promise<TaskResponse> {
    signal.throwIfAborted();
    const account = this.capture(), key = this.key(account, id);
    // Own the device slot BEFORE async storage. Never race two new intents.
    const routed=carrierApi(this.api),deadline=taskOperationDeadline(limitMonotonic),ble=routed?.selectCarrier(id,account)==='ble-typed-v3';
    const initial=ble?routed!.captureCarrier(id,account,deadline):undefined;initial?.assertCurrent();
    // A paired card never creates an authority intent in the durable journal.
    if (initial?.authorityOperation === 'existing' && intent.operation === 'initialize') throw Error('TASK_PAIRED_ORIGINAL_REQUIRED');
    const request = taskRequest({ ...intent, contract: 'device-tasks/1', requestId: base64UrlEncode(this.random()) });
    return this.exclusive(key, async () => {
      if ((await (ble ? this.loadWithin(key, deadline, signal) : this.load(key))).pending) throw new Error('TASK_PENDING_INTENT');
      signal.throwIfAborted(); this.assertAccount(account);
      if(ble){
        initial!.assertCurrent();
        assertTaskOperation(deadline,signal);
        const selected=await routed!.prepareCarrier(id,account,deadline,'single',signal,async()=>{
          const state=await this.loadWithin(key,deadline,signal);this.assertAccount(account);assertTaskOperation(deadline,signal);
          if(state.pending||state.authority||state.held)throw Error('TASK_RENEWAL_BLOCKED');
        },initial);
        try{
        if(!this.storage.compareAndSet)throw Error('TASK_JOURNAL_UNAVAILABLE');
        const record=newTaskCarrierJournal(request);
        if(!await this.storageWithin(key,deadline,signal,()=>this.storage.compareAndSet!(key,null,JSON.stringify(record))))throw Error('TASK_PENDING_INTENT');
        this.assertAccount(account);assertTaskOperation(selected.deadline,signal);
        return await this.sendBle(account,key,id,record,signal,'pending',selected,onDispatch,onTiming,false,null);
        }finally{selected.nonceReservation?.release();}
      }
      // The storage port must resolve only after its durable commit, not a JS cache write.
      assertCloudDispatch(signal, limitMonotonic);
      await this.storage.setItem(key, JSON.stringify(request));
      return this.send(account, key, id, request, signal, 'pending', onDispatch, onTiming, limitMonotonic);
    });
  }
  async retry(id: string, signal = new AbortController().signal, onDispatch?: () => void, onTiming?: TaskTimingObserver, limitMonotonic?: number, expected?: TaskPendingState): Promise<TaskResponse> {
    signal.throwIfAborted();
    const account = this.capture(), key = this.key(account, id);
    const deadline = taskOperationDeadline(limitMonotonic);
    return this.exclusive(key, async () => {
      const state = this.carrierFor(id) === 'ble-typed-v3'
        ? await this.loadWithin(key, deadline, signal)
        : await this.load(key);
      // Another retained view may have replaced the journal during the
      // confirmation dialog. Only the reviewed request is authorized.
      if (expected && !same(state, expected)) throw new Error('TASK_JOURNAL_CHANGED');
      if (!state.pending) throw new Error('TASK_NO_PENDING_INTENT');
      if(state.carrierRecord){
        assertTaskOperation(deadline, signal);
        const selected=carrierApi(this.api)?.captureCarrier(id,account,deadline);if(!selected||selected.carrier!=='ble-typed-v3')throw Error('TASK_CARRIER_CHANGED');
        return this.sendBle(account,key,id,state.carrierRecord,signal,'pending',selected,onDispatch,onTiming,true);}
      if (state.held) throw new Error('TASK_INTENT_HELD');
      return this.send(account, key, id, state.pending, signal, 'pending', onDispatch, onTiming, limitMonotonic);
    });
  }
  // Called only after an explicit UI confirmation of authority recovery. Freeze
  // the old write BEFORE I/O; a new Key must never silently resubmit it. Failed
  // sync resumes its own exact ID, including after process/account recreation.
  async synchronizeAuthority(id: string, expected: TaskPendingState, signal = new AbortController().signal, onDispatch?: () => void, onTiming?: TaskTimingObserver, limitMonotonic?: number): Promise<TaskResponse> {
    signal.throwIfAborted();
    const account = this.capture(), key = this.key(account, id);
    const deadline = taskOperationDeadline(limitMonotonic);
    return this.exclusive(key, async () => {
      // Compare and reserve against the same journal the user reviewed. A
      // second unguarded read could silently adopt another recovery attempt.
      const raw = expected.carrierRecord
        ? await this.readWithin(key, deadline, signal)
        : await this.storage.getItem(key);
      this.assertAccount(account);
      const state = this.parseJournal(raw);
      if (!state.pending || !same(state, expected)) throw new Error('TASK_JOURNAL_CHANGED');
      if(state.carrierRecord){
        assertTaskOperation(deadline, signal);
        const api=carrierApi(this.api),selected=api?.captureCarrier(id,account,deadline);if(!selected||selected.carrier!=='ble-typed-v3')throw Error('TASK_CARRIER_CHANGED');
        if(!raw||!this.storage.compareAndSet)throw Error('TASK_JOURNAL_UNAVAILABLE');
        assertTaskOperation(selected.deadline, signal);
        let record=state.carrierRecord;
        const recover=!!record.authority;
        if (!recover && selected.authorityOperation === 'existing') throw Error('TASK_PAIRED_ORIGINAL_REQUIRED');
        if (!recover && record.pending.operation==='initialize') throw Error('TASK_INTENT_HELD');
        if(!record.authority){const authority=taskRequest({contract:'device-tasks/1',operation:'initialize',requestId:base64UrlEncode(this.random())});
          if(authority.requestId===record.pending.requestId)throw Error('TASK_JOURNAL_CHANGED');record={...record,authority};
          if(!await this.storageWithin(key,selected.deadline,signal,()=>{
            this.assertAccount(account);selected.assertCurrent();
            return this.storage.compareAndSet!(key,raw,JSON.stringify(record));
          }))throw Error('TASK_JOURNAL_CHANGED');}
        this.clearCatalogs();return this.sendBle(account,key,id,record,signal,'authority',selected,onDispatch,onTiming,recover,
          recover ? undefined : raw);
      }
      if (!state.authority) {
        const authority = taskRequest({ contract: 'device-tasks/1', operation: 'initialize', requestId: base64UrlEncode(this.random()) });
        if (authority.requestId === state.pending.requestId) throw new Error('TASK_JOURNAL_CHANGED');
        state.authority = authority; state.held = true;
        assertCloudDispatch(signal, limitMonotonic); this.assertAccount(account);
        await this.saveRecovery(key, state);
      }
      return this.send(account, key, id, state.authority, signal, 'authority', onDispatch, onTiming, limitMonotonic);
    });
  }
  async read(id: string, expectedRevision = 0, index: number | null = null, signal = new AbortController().signal): Promise<TaskResponse> {
    // Fresh independent query does not clear or alter an unresolved write.
    return this.query(id, { operation: 'read', expectedRevision, index }, signal);
  }
  async catalog(id: string, signal = new AbortController().signal): Promise<TaskCatalog> {
    const account = this.capture(), { catalog } = await this.readCatalog(id, signal);
    signal.throwIfAborted(); this.assertAccount(account);
    return catalog;
  }
  // Catalog/Target already authenticate the current table header. Keep that
  // header local to this read, never in the capability cache or mutation path.
  async snapshot(id: string, signal = new AbortController().signal, onCapacity?: SnapshotObserver, onTiming?: TaskTimingObserver, limitMonotonic?: number): Promise<{ catalog: TaskCatalog; table: TaskTable }> {
    signal.throwIfAborted();
    const selectedAccount = this.capture(), selectedKey = this.key(selectedAccount, id);
    const routed=carrierApi(this.api),deadline=taskOperationDeadline(limitMonotonic),ble=routed?.selectCarrier(id,selectedAccount)==='ble-typed-v3';
    const initial=ble?routed!.captureCarrier(id,selectedAccount,deadline):undefined;initial?.assertCurrent();
    if(ble)return this.exclusive(selectedKey,async()=>{
      assertTaskOperation(deadline,signal);
      const selected=await routed!.prepareCarrier(id,selectedAccount,deadline,'snapshot',signal,async()=>{
        const state=await this.loadWithin(selectedKey,deadline,signal);this.assertAccount(selectedAccount);assertTaskOperation(deadline,signal);
        if(state.pending||state.authority||state.held)throw Error('TASK_RENEWAL_BLOCKED');
      },initial);
      try {
        assertTaskOperation(deadline, signal);
        const result = await routed!.snapshotCarrier(selected, signal, onTiming);
        this.assertAccount(selectedAccount); assertTaskOperation(deadline, signal);
        selected.assertCurrent();
        onCapacity?.(result.catalog.capacity, () => selected.assertCurrent());
        this.assertAccount(selectedAccount); assertTaskOperation(deadline, signal);
        selected.assertCurrent();
        return result;
      } finally { selected.nonceReservation?.release(); }
    });
    if (this.api.supportsSnapshot?.(id) === true) {
      const budget = taskOperationDeadline(Math.min(deadline.monotonic, performance.now() + 3000));
      return this.exclusive(selectedKey, async () => {
        const generation = this.catalogGeneration;
        const current = () => {
          assertTaskOperation(budget, signal);
          this.assertAccount(selectedAccount);
          if (generation !== this.catalogGeneration) throw Error('TASK_CATALOG_CHANGED');
          if (this.api.supportsSnapshot?.(id) !== true) throw Error('TASK_SNAPSHOT_DISABLED');
        };
        try {
          current();
          if (!this.api.snapshot) throw Error('TASK_SNAPSHOT_DISABLED');
          const query = { contract: 'device-task-snapshot/1', requestId: base64UrlEncode(this.random()),
            catalogRequestId: base64UrlEncode(this.random()), listRequestId: base64UrlEncode(this.random()) };
          let request = snapshotRequest({ ...query, catalogCandidates: [] });
          // Directory hints contain keys/types only. Reject malformed or
          // oversized hints locally; the server can still obtain real targets.
          const append = (targets?: TaskCatalog['targets']) => {
            if (targets && !request.catalogCandidates.some(candidate => same(targets, candidate))) {
              request = snapshotRequest({ ...query, catalogCandidates: [...request.catalogCandidates, targets] });
            }
          };
          try { append(this.catalogs.get(selectedKey)?.targets); } catch { /* optional hint */ }
          try { append(this.manifestTargets?.(id)); } catch { /* optional hint */ }
          current();
          const raw = await this.api.snapshot(id, request, signal, onTiming, budget.monotonic, current);
          current();
          // WebCrypto itself is not abortable. Stop waiting and release the
          // device immediately on view cancellation. Late hashes own no state.
          const result = await firstValueFrom(from(snapshotResponse(raw, id, request)).pipe(
            takeUntil(fromEvent(signal, 'abort')),
            timeout({ first: Math.max(1, Math.ceil(budget.monotonic - performance.now())),
              with: () => throwError(() => Error('TASK_DEADLINE_EXPIRED')) }),
          ));
          current();
          onCapacity?.(result.catalog.capacity);
          current();
          this.rememberCatalog(selectedKey, result.catalog);
          return result;
        } catch (error) {
          this.catalogs.delete(selectedKey);
          throw error; // Never retry or switch carriers after snapshot dispatch.
        }
      });
    }
    const account = this.capture(), { catalog, revision, count } = await this.readCatalog(id, signal, onCapacity, limitMonotonic);
    signal.throwIfAborted(); this.assertAccount(account);
    const table = await this.readRecords(id, revision, count, signal, account, limitMonotonic);
    signal.throwIfAborted(); this.assertAccount(account);
    return { catalog, table };
  }
  // The create form does not display existing definitions. Read them only
  // when the durable journal needs a complete table for manual reconciliation.
  async creationSnapshot(id: string, signal: AbortSignal, onCapacity?: SnapshotObserver, limitMonotonic?: number):
    Promise<{ catalog: TaskCatalog; revision: number; count: number; records?: TaskRecord[]; journal: TaskPendingState }> {
    if(this.carrierFor(id)==='ble-typed-v3'){
      const account=this.capture(), deadline=taskOperationDeadline(limitMonotonic);
      let assertSession: (() => void) | undefined;
      const {catalog,table}=await this.snapshot(id,signal,(capacity, check) => {
        assertSession = check;
        onCapacity?.(capacity, check);
      },undefined,deadline.monotonic);this.assertAccount(account);
      // Share the BLE read deadline with the final journal observation.
      // A late read cannot mutate the journal or hold the next request.
      const journal=await this.storageWithin(this.key(account,id),deadline,signal,()=>{
        this.assertAccount(account);
        return this.inspect(id);
      },'detached-read');
      this.assertAccount(account);assertTaskOperation(deadline,signal);assertSession?.();
      return {catalog,revision:table.revision,count:table.records.length,records:journal.pending?table.records:undefined,journal};
    }
    const account = this.capture(), { catalog, revision, count } = await this.readCatalog(id, signal, onCapacity, limitMonotonic);
    signal.throwIfAborted(); this.assertAccount(account);
    let journal = await this.inspect(id), records: TaskRecord[] | undefined;
    signal.throwIfAborted(); this.assertAccount(account);
    if (journal.pending) {
      ({ records } = await this.readRecords(id, revision, count, signal, account, limitMonotonic));
      journal = await this.inspect(id);
    }
    signal.throwIfAborted(); this.assertAccount(account);
    return { catalog, revision, count, records, journal };
  }
  private async readCatalog(id: string, signal: AbortSignal, onCapacity?: (capacity: number) => void, limitMonotonic?: number): Promise<{ catalog: TaskCatalog; revision: number; count: number }> {
    const account = this.capture(), key = this.key(account, id), generation = this.catalogGeneration;
    try {
      const metadata = await this.query(id, { operation: 'catalog', fingerprint: null, index: null }, signal, undefined, limitMonotonic);
      signal.throwIfAborted();
      this.assertAccount(account);
      if (metadata.evidence !== 'fresh' || metadata.result?.kind !== 'catalog') throw new Error('TASK_CATALOG_UNAVAILABLE');
      const { capacity, total, fingerprint } = metadata.result, cached = this.catalogs.get(key);
      // Display-only evidence for this read. Never expose a partial directory,
      // table revision or write authority when a later page cannot be read.
      onCapacity?.(capacity);
      signal.throwIfAborted(); this.assertAccount(account);
      let { tableRevision: revision, count } = metadata.result;
      if (cached?.capacity === capacity && cached.fingerprint === fingerprint && cached.targets.length === total) {
        this.rememberCatalog(key, cached); return { catalog: cached, revision, count };
      }
      this.catalogs.delete(key);
      const targets: Array<TaskCatalog['targets'][number]> = [];
      for (let index = 0; index < total; ++index) {
        const response = await this.query(id, { operation: 'catalog', fingerprint, index }, signal, undefined, limitMonotonic);
        this.assertAccount(account);
        const page = response.result;
        if (response.evidence !== 'fresh' || page?.kind !== 'target' || page.total !== total || page.capacity !== capacity
          || targets.some(target => target.key === page.key)) throw new Error('TASK_CATALOG_INVALID');
        targets.push(Object.freeze({ key: page.key, valueType: page.valueType }));
        // The directory may take several pages. Anchor rows at its latest
        // authenticated header, not the earlier metadata or a cached header.
        revision = page.tableRevision; count = page.count;
      }
      signal.throwIfAborted(); this.assertAccount(account);
      const catalog = Object.freeze({ capacity, fingerprint, targets: Object.freeze(targets) });
      if (generation === this.catalogGeneration) this.rememberCatalog(key, catalog);
      return { catalog, revision, count };
    } catch (error) {
      // A failed/cancelled validation cannot turn the last complete directory
      // into an implicit fallback, nor expose a partially collected new one.
      this.catalogs.delete(key); throw error;
    }
  }
  async table(id: string, signal = new AbortController().signal): Promise<TaskTable> {
    const selectedAccount=this.capture(),routed=carrierApi(this.api);
    if(routed?.selectCarrier(id,selectedAccount)==='ble-typed-v3')return (await this.snapshot(id,signal)).table;
    const account = this.capture(), response = await this.read(id, 0, null, signal);
    this.assertAccount(account);
    const metadata = response.result;
    if (response.evidence !== 'fresh' || metadata?.kind !== 'metadata') throw new Error('TASK_TABLE_UNAVAILABLE');
    return this.readRecords(id, metadata.tableRevision, metadata.count, signal, account);
  }
  private async readRecords(id: string, revision: number, count: number, signal: AbortSignal, account: DeviceV2AccountContext, limitMonotonic?: number): Promise<TaskTable> {
    const records: TaskRecord[] = [];
    for (let index = 0; index < count; ++index) {
      const response = await this.query(id, { operation: 'read', expectedRevision: revision, index }, signal, undefined, limitMonotonic);
      this.assertAccount(account);
      const page = response.result;
      if (response.evidence !== 'fresh' || page?.kind !== 'record' || page.count !== count
        || records.some(record => record.taskId === page.record.taskId)) throw new Error('TASK_TABLE_CHANGED');
      records.push(page.record);
    }
    signal.throwIfAborted(); this.assertAccount(account);
    return { revision, records };
  }
  private query(id: string, intent: Extract<TaskIntent, { operation: 'read' | 'catalog' }>, signal: AbortSignal, onTiming?: TaskTimingObserver, limitMonotonic?: number): Promise<TaskResponse> {
    signal.throwIfAborted();
    const account = this.capture(), key = this.key(account, id);
    const request = taskRequest({ contract: 'device-tasks/1', requestId: base64UrlEncode(this.random()), ...intent });
    const routed=carrierApi(this.api),deadline=taskOperationDeadline(limitMonotonic),ble=routed?.selectCarrier(id,account)==='ble-typed-v3';
    const initial=ble?routed!.captureCarrier(id,account,deadline):undefined;initial?.assertCurrent();
    if(ble)return this.exclusive(key,async()=>{
      assertTaskOperation(deadline,signal);
      const selected=await routed!.prepareCarrier(id,account,deadline,'single',signal,async()=>{
        const state=await this.loadWithin(key,deadline,signal);this.assertAccount(account);assertTaskOperation(deadline,signal);
        if(state.pending||state.authority||state.held)throw Error('TASK_RENEWAL_BLOCKED');
      },initial);
      try{const response=taskResponse(await routed!.executeCarrier(selected,request,signal,undefined,onTiming),id,request);
      this.assertAccount(account);assertTaskOperation(deadline,signal);return response;}
      finally{selected.nonceReservation?.release();}
    });
    return this.exclusive(key, () => this.send(account, key, id, request, signal, undefined, undefined, onTiming, limitMonotonic));
  }
  private async exclusive<T>(key: string, action: () => Promise<T>): Promise<T> {
    if (this.active.has(key)||this.storagePending.has(key)) throw new Error('TASK_BUSY');
    this.active.add(key);
    try { return await action(); } finally { this.active.delete(key); }
  }
  private async send(account: DeviceV2AccountContext, key: string, id: string, request: TaskRequest, signal: AbortSignal, lane?: 'pending' | 'authority', onDispatch?: () => void, onTiming?: TaskTimingObserver, limitMonotonic?: number): Promise<TaskResponse> {
      assertCloudDispatch(signal, limitMonotonic);
      const before = lane ? await this.load(key) : undefined;
      if (lane && (!same(before?.[lane], request) || (lane === 'pending' && before?.held))) throw new Error('TASK_JOURNAL_CHANGED');
      assertCloudDispatch(signal, limitMonotonic); this.assertAccount(account);
      // An authority operation may alter device access even when its outcome
      // is unknown. Forget display targets, never the durable intent, and keep
      // an older in-flight directory from repopulating the cache afterwards.
      if (request.operation === 'initialize') this.clearCatalogs();
      const routed=carrierApi(this.api);
      const dispatch = onDispatch ? () => notifyDispatch(onDispatch) : undefined;
      const response = taskResponse(await (routed
        ? routed.executeCloud(id, request, signal, dispatch, onTiming, limitMonotonic)
        : this.api.execute(id, request, signal, dispatch, onTiming, limitMonotonic)), id, request);
      signal.throwIfAborted(); this.assertAccount(account);
      // A completed write must still settle its exact verified journal. Reads
      // have no such obligation and must not advance an expired snapshot.
      if (!lane) assertCloudDispatch(signal, limitMonotonic);
      if (lane) {
        const retained = await this.load(key);
        if (!same(retained, before)) throw new Error('TASK_JOURNAL_CHANGED');
        signal.throwIfAborted(); this.assertAccount(account);
        if (lane === 'authority') await this.saveRecovery(key, { ...retained, authority: undefined });
        else await this.storage.removeItem(key);
        signal.throwIfAborted(); this.assertAccount(account);
      }
      return response;
  }
  private async saveRecovery(key: string, state: TaskPendingState): Promise<void> {
    await this.storage.setItem(key, JSON.stringify({ format: 'task-recovery/1', pending: state.pending, authority: state.authority ?? null }));
  }
  private async load(key: string): Promise<TaskPendingState> {
    return this.parseJournal(await this.storage.getItem(key));
  }
  private parseJournal(text: string | null): TaskPendingState {
    if (text === null) return { held: false };
    if(text.length<=8192&&JSON.parse(text)?.format==='task-carrier/3'){
      const record=parseTaskCarrierJournal(text);return {pending:record.pending,authority:record.authority??undefined,held:true,carrierRecord:record};
    }
    if (text.length > 2048) throw new Error('TASK_JOURNAL_CORRUPT');
    const value = JSON.parse(text);
    if (value?.format === 'task-recovery/1') {
      if (Object.keys(value).length !== 3 || !Object.hasOwn(value, 'pending') || !Object.hasOwn(value, 'authority')) throw new Error('TASK_JOURNAL_CORRUPT');
      const pending = this.writeRequest(value.pending);
      const authority = value.authority === null ? undefined : taskRequest(value.authority);
      if (authority && (authority.operation !== 'initialize' || authority.requestId === pending.requestId)) throw new Error('TASK_JOURNAL_CORRUPT');
      return { pending, authority, held: true };
    }
    // Existing single-intent journals remain readable; no startup rewrite.
    return { pending: this.writeRequest(value), held: false };
  }
  private writeRequest(value: unknown): TaskRequest {
    const request = taskRequest(value);
    if (request.operation === 'read' || request.operation === 'catalog') throw new Error('TASK_JOURNAL_CORRUPT');
    return request;
  }
  private capture(): DeviceV2AccountContext {
    const c = { ...this.context() }; validateDeviceV2AccountScope(c);
    if (c.authority !== API.BASE_URL || !Number.isSafeInteger(c.sessionEpoch) || c.sessionEpoch < 0) throw new Error('TASK_ACCOUNT_INVALID');
    const scope = JSON.stringify([c.authority, c.accountId, c.sessionEpoch]);
    if (scope !== this.catalogScope) { this.clearCatalogs(); this.catalogScope = scope; }
    return c;
  }
  private clearCatalogs(): void { this.catalogs.clear(); ++this.catalogGeneration; }
  private rememberCatalog(key: string, catalog: TaskCatalog): void {
    this.catalogs.delete(key); this.catalogs.set(key, catalog);
    if (this.catalogs.size > 8) this.catalogs.delete(this.catalogs.keys().next().value!);
  }
  private key(account: DeviceV2AccountContext, id: string): string {
    taskDeviceId(id); return deviceV2AccountStoragePrefix('blinker_task_intent_', account) + id;
  }
  private assertAccount(expected: DeviceV2AccountContext): void {
    const c = this.capture();
    if (c.accountId !== expected.accountId || c.authority !== expected.authority || c.sessionEpoch !== expected.sessionEpoch) throw new Error('TASK_ACCOUNT_CHANGED');
  }

  carrierFor(id:string):'cloud-v1'|'ble-typed-v3'{return carrierApi(this.api)?.selectCarrier(id,this.capture())??'cloud-v1';}

  private readWithin(key: string, deadline: TaskOperationDeadline, signal: AbortSignal) {
    return this.storageWithin(key, deadline, signal, () => this.storage.getItem(key), 'ordered-read');
  }

  private async loadWithin(key: string, deadline: TaskOperationDeadline, signal: AbortSignal) {
    return this.parseJournal(await this.readWithin(key, deadline, signal));
  }

  private storageWithin<T>(key:string,deadline:TaskOperationDeadline,signal:AbortSignal,work:()=>T|Promise<T>,
    mode: 'write' | 'ordered-read' | 'detached-read' = 'write'):Promise<T>{
    assertTaskOperation(deadline,signal);
    if(this.storagePending.has(key))throw Error('TASK_JOURNAL_SETTLEMENT_UNKNOWN');
    const fenced = mode !== 'detached-read';
    if(fenced)this.storagePending.add(key);
    // Timeout is caller publication only, never cancellation of an IDB commit.
    // A late read error ends the read. A late write error may hide a commit.
    return new Promise<T>((resolve,reject)=>{
      let done=false,timer:ReturnType<typeof setTimeout>|undefined;
      const clean=()=>{clearTimeout(timer);signal.removeEventListener('abort',stop);};
      const stop=()=>{if(done)return;done=true;clean();reject(Error(signal.aborted?'TASK_CANCELLED':'TASK_DEADLINE_EXPIRED'));};
      const arm=()=>{const n=Math.min(deadline.wall-Date.now(),deadline.monotonic-performance.now());
        if(n<=0||signal.aborted){stop();return;}timer=setTimeout(arm,Math.max(1,n));};
      signal.addEventListener('abort',stop,{once:true});arm();
      const task=Promise.resolve().then(()=>{
        try { assertTaskOperation(deadline,signal); }
        catch (error) {
          // Cancellation before dispatch has no outstanding transaction.
          if(fenced)this.storagePending.delete(key);
          throw error;
        }
        return work();
      });
      void task.then(value=>{
        if(fenced)this.storagePending.delete(key);
        if(done)return;
        try{assertTaskOperation(deadline,signal);done=true;clean();resolve(value);}catch{stop();}
      },error=>{
        if(done && mode === 'write')return;
        if(fenced)this.storagePending.delete(key);
        if(done)return;
        done=true;clean();reject(error);
      });
    });
  }

  private async sendBle(account:DeviceV2AccountContext,key:string,id:string,expected:TaskCarrierJournalRecord,signal:AbortSignal,lane:'pending'|'authority',selected:TaskCarrierChoice,
    onDispatch?:()=>void,onTiming?:TaskTimingObserver,recovery=false,beforeNewIntent?:string|null):Promise<TaskResponse>{
    const api=carrierApi(this.api);if(!api||selected.carrier!=='ble-typed-v3'||!this.storage.compareAndSet)throw Error('TASK_CARRIER_CHANGED');
    assertTaskOperation(selected.deadline, signal);
    // The page timeout alone cannot unblock a suspended IDB promise. Release
    // the BLE reservation on time, but fence the key until real settlement.
    let text=await this.readWithin(key,selected.deadline,signal);
    this.assertAccount(account);if(text===null)throw Error('TASK_JOURNAL_CHANGED');
    let record=parseTaskCarrierJournal(text);
    const request=expected[lane];
    if(!request||!same(record,expected))throw Error('TASK_JOURNAL_CHANGED');
    const persist=(next:string|null)=>this.storageWithin(key,selected.deadline,signal,()=>{
      this.assertAccount(account);selected.assertCurrent();
      return this.storage.compareAndSet!(key,text,next);
    });
    const owner=this;
    let checkpointStarted=false,dispatched=false,statusFailed=false;
    const checkpoint:TaskCarrierCheckpoint={
      get original(){return record;},
      bootstrapRejected(){statusFailed=true;},
      async update(next){
        checkpointStarted=true;
        owner.assertAccount(account);selected.assertCurrent();assertTaskOperation(selected.deadline,signal);
        const checked=parseTaskCarrierJournal(JSON.stringify(next));if(!same(checked.pending,record.pending)||!same(checked.authority,record.authority))throw Error('TASK_JOURNAL_CHANGED');
        const encoded=JSON.stringify(checked);if(!await persist(encoded))throw Error('TASK_JOURNAL_CHANGED');
        text=encoded;record=checked;owner.assertAccount(account);selected.assertCurrent();assertTaskOperation(selected.deadline,signal);
      },
    };
    if(request.operation==='initialize')this.clearCatalogs();
    assertTaskOperation(selected.deadline, signal);
    let response:TaskResponse;
    try {
      response=taskResponse(await (recovery?api.recoverCarrier(selected,record,signal,lane==='authority'):
        api.executeCarrier(selected,request,signal,()=>{dispatched=true;notifyDispatch(onDispatch);},onTiming,checkpoint,lane==='authority')),id,request);
    } catch (error) {
      // Roll back a new mutation only on explicit read-only bootstrap failure.
      // The existing authority path can also restore its previous pending intent.
      const freshMutation = lane==='pending' && beforeNewIntent===null && statusFailed;
      if (!recovery && beforeNewIntent !== undefined && (request.operation==='initialize' || freshMutation)
        && !checkpointStarted && !dispatched && record.checkpoints[lane]===null && text===JSON.stringify(expected)) {
        if (!await persist(beforeNewIntent)) throw Error('TASK_JOURNAL_CHANGED');
      }
      throw error;
    }
    this.assertAccount(account);selected.assertCurrent();assertTaskOperation(selected.deadline,signal);
    const next=lane==='authority'?JSON.stringify({...record,authority:null,checkpoints:{...record.checkpoints,authority:null}}):null;
    if(!await persist(next))throw Error('TASK_JOURNAL_CHANGED');
    this.assertAccount(account);selected.assertCurrent();assertTaskOperation(selected.deadline,signal);return response;
  }
}
