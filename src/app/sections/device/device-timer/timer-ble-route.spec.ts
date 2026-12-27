// @vitest-environment jsdom
import '@angular/compiler';
import { Injector } from '@angular/core';
import { ActivatedRoute } from '@angular/router';
import { Capacitor } from '@capacitor/core';
import { BehaviorSubject, Subject } from 'rxjs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { environment } from '../../../../environments/environment';
import { API } from '../../../configs/api.config';
import { DeviceUiPort } from '../../../core/device-v2/device-ui.port';
import { base64UrlEncode } from '../../../core/device-v2/base64url';
import { snapshotDigestPeer } from '../../../core/device-v2/ble-direct/admin-task-digest-contract';
import { DeviceTaskClient } from '../../../core/device-v2/tasks/client';
import { taskEntryState } from './device-timer.models';
import { IndexedDbIntentStorage } from '../../../core/device-v2/intent-storage';
import { newTaskCarrierJournal } from '../../../core/device-v2/tasks/task-carrier-journal';
import { TypedBleTaskApi } from '../../../core/device-v2/tasks/typed-ble-task-api';
import { TASK_BLE_CARRIER_PROFILE, readTaskCarrierProfile } from '../../../core/device-v2/tasks/task-carrier-context';
import { ADMITTED_ADMIN_BLE_TYPED_TASKS, admittedTypedBleTasksFactory, DeviceV2BleService } from '../../../core/services/device-v2-ble.service';
import { TimerService } from './timer.service';
import { clientTimings } from '../../../core/device-v2/client-timings';
import { TaskStatusComponent } from './task-status.component';
import { TIMER_BLE_ROUTE, timerBleRouteProvider } from './timer-ble-route';
import { DeviceTimerPage } from './device-timer.page';
import { TimingEditPage } from './timing-edit/timing-edit';

const id = 'ble_AQAAAAAAAAAAAAAAAAAAAA';
const grant = {};
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

// The panel and Timer own separate scopes in the same real DeviceUiPort.
// Only the native radio and the task API are replaced at the process boundary.
function fixture(kind: 'ble' | 'diy' = 'ble', targetId = id) {
  const device = { deviceType: String(kind), cloudEnabled: kind === 'diy', gatewayRouted: false,
    config: { mode: 'bbp2', disabled: false, isShared: false } };
  const data = { auth: { uuid: 'owner' }, sessionEpoch: 1, authDataChanged: new Subject<void>(),
    deviceDataLoader: new BehaviorSubject(true), device: { dict: { [targetId]: device } },
    getDevice: (target: string) => target === targetId ? device : undefined };
  const visibility = { active: new BehaviorSubject(true) };
  let connected = false;
  const changes = new Subject<void>();
  const radio = {
    canManagePresenceCredential: async () => false,
    ensureReady: vi.fn(async () => { connected = true; }),
    releaseIdleOrdinary: vi.fn(async (_id: string, inUse: () => boolean) => { if (!inUse()) connected = false; }),
  };
  const cloud = { acquireStateInterest: vi.fn(), waitUntilReady: vi.fn() };
  const lan = { available: vi.fn(() => kind === 'diy') };
  const ui = new DeviceUiPort(cloud as any, radio as any, {} as any, visibility as any, data as any,
    undefined, undefined, lan as any);
  const route = {
    allowed: vi.fn(() => true), hasCredential: vi.fn(async () => true),
    connected: vi.fn(() => connected),
    open: vi.fn((target: string, signal: AbortSignal) => ui.openTaskDirectConnection(target, signal)),
    ready: vi.fn(() => connected),
    changes: vi.fn(() => changes.asObservable()),
  };
  const manifests = { changes$: new Subject<{id: string; invalidated: boolean}>(), load: () => undefined,
    scope: () => grant, canDisplay: () => true };
  const client = {
    carrierFor: vi.fn(() => 'ble-typed-v3'), inspect: vi.fn(async () => ({ held: false })),
    snapshot: vi.fn(async () => {
      if (!connected) throw Error('TASK_BLE_CONNECTION_REQUIRED');
      return { catalog: { targets: [], capacity: 2 }, table: { revision: 3, records: [] } };
    }),
    creationSnapshot: vi.fn(async () => {
      if (!connected) throw Error('TASK_BLE_CONNECTION_REQUIRED');
      return { catalog: { targets: [{ key: 'power', valueType: 'boolean' }], capacity: 2 }, revision: 3, count: 0, journal: { held: false } };
    }),
    submit: vi.fn(), retry: vi.fn(),
  };
  const timer = new TimerService(client as any, data as any, manifests as any, visibility as any, route);
  const page = new DeviceTimerPage(timer, { snapshot: { paramMap: { get: () => id } } } as any, {} as any, {} as any);
  return { timer, page, data, device, radio, ui, route, client, manifests, visibility, changes, cloud, lan,
    dropNative: (notify = true) => { connected = false; if (notify) changes.next(); },
    restoreNative: () => { connected = true; changes.next(); }, connected: () => connected };
}

async function saveInEditor(f: ReturnType<typeof fixture>) {
  const editor = new TimerService(f.client as any, f.data as any, f.manifests as any, f.visibility as any, f.route);
  try {
    await editor.open(id, 'create');
    f.client.submit.mockResolvedValueOnce({ evidence: 'fresh' });
    expect(await editor.write({ operation: 'create', expectedRevision: 3, definition: {
      schedule: { kind: 'countdown', durationMillis: 3000 }, enabled: true,
      key: 'power', valueType: 'boolean', value: false,
    } }, false)).toBe(true);
  } finally { editor.ngOnDestroy(); }
}

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

// Let the original promise chain settle before the browser can run any
// overdue timeout callback. Only storage, issuer and radio I/O are simulated.
function deadlineRoute() {
  const f = fixture();
  let now = 1000, stored: string | null = null, nonce = 10;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  const token = (n: number) => base64UrlEncode(new Uint8Array(16).fill(n));
  const account = () => ({ authority: API.BASE_URL, accountId: 'owner', sessionEpoch: 1 });
  const peer = snapshotDigestPeer({ deviceInstanceId: token(1), controllerId: token(2), transportId: token(3), sessionId: token(4),
    domain: 2, accessEpoch: 1, credentialVersion: 1, permissions: 15, generation: 1 });
  const initial = { peer, assertCurrent: vi.fn() };
  const release = vi.fn(), prepareTask = vi.fn(async (): Promise<{
    operationClass: number; operationDigest: string; challenge: Uint8Array;
  }> => { throw Error('unexpected Prepare'); });
  const issuer = vi.fn(async () => { throw Error('unexpected digest'); });
  const cloud = vi.fn(async () => { throw Error('unexpected Cloud'); });
  const bootstrap = vi.fn(async () => ({ scopeStatus: 'ACTIVE' as 'ACTIVE' | 'ABSENT', proofStatus: 'CURRENT_SESSION' } as const));
  const prepare = vi.fn(async (_id, _count, _deadline, _signal, renewable) => {
    await renewable();
    return { ...initial, reservation: { release } };
  });
  const api = new TypedBleTaskApi({ execute: cloud }, { request: issuer }, {
    captureAdminTaskPrivateContext: () => initial,
    prepareAdminTaskConnection: prepare,
    captureAdminTaskPrivateLease: () => ({ ...initial, prepareTask, abandonUnused: vi.fn(), retireConnection: vi.fn() }),
  } as any, { contract: 'admin-ble-tasks/3', sealed: true,
    bindings: [{ authority: API.BASE_URL, accountId: 'owner', deviceId: id, authorityOperation: 1 }] },
    account, () => new Uint8Array(16).fill(++nonce), { request: bootstrap });
  const storage = {
    getItem: vi.fn(async () => stored), setItem: vi.fn(), removeItem: vi.fn(),
    compareAndSet: vi.fn(async (_key: string, previous: string | null, next: string | null) => {
      if (stored !== previous) return false;
      stored = next; return true;
    }),
  };
  const client = new DeviceTaskClient(api, storage, account, () => new Uint8Array(16).fill(++nonce));
  const timer = new TimerService(client, f.data as any, f.manifests as any, f.visibility as any, f.route);
  const intent = { operation: 'start', expectedRevision: 3, taskId: 1 } as const;
  const seed = (authority: boolean) => {
    const record = newTaskCarrierJournal({ ...intent, contract: 'device-tasks/1', requestId: token(5) });
    const receipt = { peer, operationClass: 7, operationDigest: base64UrlEncode(new Uint8Array(32).fill(1)),
      phase: 'reserved' as const, attemptId: null, expiresAt: null, resultDigest: null };
    record.checkpoints.pending = receipt;
    if (authority) {
      record.authority = { operation: 'initialize', contract: 'device-tasks/1', requestId: token(6) };
      record.checkpoints.authority = { ...receipt, operationClass: 1, operationDigest: null };
    }
    return stored = JSON.stringify(record);
  };
  const openForWrite = async () => {
    // Existing table is outside the mutation being measured.
    prepare.mockImplementationOnce(async () => ({ ...initial, reservation: { release } }));
    vi.spyOn(api, 'snapshotCarrier').mockResolvedValueOnce({
      catalog: { targets: [], capacity: 2, fingerprint: 'fixture' }, table: { revision: 3, records: [] },
    });
    await timer.open(id);
    expect(timer.ready).toBe(true);
    prepare.mockClear(); release.mockClear();
  };
  const lateRead = async () => { now += 3000; return stored; };
  const reopenMissingAuthority = async () => {
    // Fresh client and page, same persistent journal. This connection still
    // has enough nonces and does not request renewal during a snapshot.
    const next = new DeviceTaskClient(api, storage, account, () => new Uint8Array(16).fill(++nonce));
    const page = new TimerService(next, f.data as any, f.manifests as any, f.visibility as any, f.route);
    prepare.mockImplementationOnce(async () => ({ ...initial, reservation: { release } }));
    bootstrap.mockResolvedValueOnce({ scopeStatus: 'ABSENT', proofStatus: 'CURRENT_SESSION' });
    await page.open(id);
    return page;
  };
  return { timer, client, intent, prepare, release, prepareTask, bootstrap, issuer, cloud, storage, seed,
    route: f.route, radio: f.radio, dropNative: f.dropNative, restoreNative: f.restoreNative,
    advance: (ms: number) => { now += ms; }, now: () => now, stored: () => stored,
    openForWrite, lateRead, reopenMissingAuthority, close() { timer.ngOnDestroy(); f.timer.ngOnDestroy(); } };
}

describe('Timer route BLE deadline before delayed timer delivery', () => {
  it.each([
    ['table', 'TASK_BOOTSTRAP_STATUS_UNAVAILABLE', '手机联网'],
    ['create', 'TASK_BOOTSTRAP_STATUS_UNAVAILABLE', '手机联网'],
    ['table', 'TASK_BOOTSTRAP_RATE_LIMITED', '查询过于频繁'],
  ] as const)('keeps a healthy BLE owner on manual %s retry after %s', async (view, code, message) => {
    const f = deadlineRoute();
    try {
      f.bootstrap.mockRejectedValue(Error(code));
      await f.timer.open(id, view);
      expect(f.timer.error).toContain(message);
      expect(f.bootstrap).toHaveBeenCalledOnce();
      expect(f.timer.canWrite).toBe(false);
      const owner = f.route.open.mock.results[0].value;
      await f.timer.refresh();
      expect(f.bootstrap).toHaveBeenCalledTimes(2);
      expect(f.timer.ready).toBe(false);
      expect(f.prepareTask).not.toHaveBeenCalled();
      expect(f.cloud).not.toHaveBeenCalled();
      expect(f.stored()).toBeNull();
      expect(f.route.hasCredential).toHaveBeenCalledTimes(2);
      expect(f.radio.ensureReady).toHaveBeenCalledOnce();
      expect(owner.signal.aborted).toBe(false);
      expect(f.radio.releaseIdleOrdinary).not.toHaveBeenCalled();
      f.dropNative();
      f.restoreNative();
      await f.timer.refresh();
      expect(f.radio.ensureReady).toHaveBeenCalledTimes(2);
      expect(owner.signal.aborted).toBe(true);
      expect(f.bootstrap).toHaveBeenCalledTimes(3);
    } finally { f.close(); }
  });

  it.each([500, 3000])('shares the original manual BLE read deadline with a %d ms local recheck', async elapsed => {
    const f = deadlineRoute(), gate = deferred(), entered = deferred();
    try {
      f.bootstrap.mockRejectedValue(Error('TASK_BOOTSTRAP_STATUS_UNAVAILABLE'));
      await f.timer.open(id);
      f.route.hasCredential.mockImplementationOnce(async () => {
        entered.resolve(); await gate.promise;
        f.advance(elapsed);
        return true;
      });
      const after = clientTimings.read('timer').records.at(-1)!.id;
      const read = f.timer.refresh();
      await entered.promise;
      await f.timer.refresh();
      expect(f.timer.canWrite).toBe(false);
      gate.resolve();
      await read;
      expect(f.route.hasCredential).toHaveBeenCalledTimes(2);
      expect(f.radio.ensureReady).toHaveBeenCalledOnce();
      expect(f.bootstrap).toHaveBeenCalledTimes(elapsed === 3000 ? 1 : 2);
      expect(f.timer.timings.refreshMs).toBe(elapsed);
      const traces = clientTimings.read('timer').records.filter(r => r.id > after);
      expect(traces).toHaveLength(1);
      expect(traces[0]).toMatchObject({
        operation: 'refresh', outcome: 'failure', elapsedMs: elapsed, phases: { refreshMs: elapsed },
      });
      expect(f.prepareTask).not.toHaveBeenCalled();
      expect(f.stored()).toBeNull();
    } finally { gate.resolve(); f.close(); }
  });

  it('settles a pending local recheck once on close and ignores its late result after reopening', async () => {
    const f = deadlineRoute(), gate = deferred(), entered = deferred(), returned = deferred();
    try {
      f.bootstrap.mockRejectedValue(Error('TASK_BOOTSTRAP_STATUS_UNAVAILABLE'));
      await f.timer.open(id);
      f.route.hasCredential.mockImplementationOnce(async () => {
        entered.resolve(); await gate.promise; returned.resolve(); return true;
      });
      const after = clientTimings.read('timer').records.at(-1)!.id;
      const traces = () => clientTimings.read('timer').records.filter(r => r.id > after);
      const read = f.timer.refresh();
      await entered.promise;
      expect(traces()).toMatchObject([{ operation: 'refresh', outcome: 'running' }]);
      expect(f.timer.timings.refreshMs).toBeNull();
      f.advance(125);
      f.timer.close();
      await read;
      expect(traces()).toMatchObject([{
        operation: 'refresh', outcome: 'cancelled', elapsedMs: 125, phases: { refreshMs: 125 },
      }]);
      await f.timer.open(id);
      const reopened = traces();
      expect(reopened).toHaveLength(3);
      f.advance(100);
      gate.resolve(); await returned.promise;
      await Promise.resolve();
      expect(traces()).toEqual(reopened);
      expect(f.bootstrap).toHaveBeenCalledTimes(2);
    } finally { gate.resolve(); f.close(); }
  });

  it.each(['healthy', 'credential revoked', 'disconnect', 'busy disconnect', 'timeout'])(
    'revalidates the user-initiated BLE read after a phone-only outage (%s)', async channel => {
      const f = fixture('diy');
      try {
        f.client.snapshot.mockImplementationOnce(async () => {
          if (channel === 'busy disconnect') { f.dropNative(); f.restoreNative(); }
          throw Error(channel === 'timeout' ? 'TASK_READBACK_TIMEOUT' : 'TASK_BOOTSTRAP_STATUS_UNAVAILABLE');
        });
        await f.timer.open(id);
        expect(f.timer.ready).toBe(false);
        if (channel === 'credential revoked') f.route.hasCredential.mockResolvedValue(false);
        if (channel === 'disconnect') f.route.hasCredential.mockImplementationOnce(async () => {
          f.dropNative(); f.restoreNative();
          return true;
        });
        await f.timer.refresh();
        const failed = channel === 'disconnect' || channel === 'credential revoked';
        expect(f.route.hasCredential).toHaveBeenCalledTimes(2);
        expect(f.radio.ensureReady).toHaveBeenCalledTimes(channel === 'busy disconnect' || channel === 'timeout' ? 2 : 1);
        expect(f.client.snapshot).toHaveBeenCalledTimes(failed ? 1 : 2);
        expect(f.timer.canWrite).toBe(!failed);
        expect(f.client.submit).not.toHaveBeenCalled();
        expect(f.client.retry).not.toHaveBeenCalled();
      } finally { f.timer.ngOnDestroy(); }
    });

  it('reports HTTP for an older cloud submission even after its journal clears on a BLE view', async () => {
    const f = fixture();
    try {
      const journal = { held: false, pending: { operation: 'create', requestId: 'cloud-original' } };
      f.client.inspect.mockResolvedValue(journal);
      await f.timer.open(id);
      const entry = taskEntryState({ ...f.device, deviceType: 'diy', cloudEnabled: true }, true);
      expect(entry.description).toContain('查询和新操作通过已认证的蓝牙连接');
      expect(f.timer.sourceText).toContain('查询和新操作通过已认证的蓝牙连接');
      f.client.inspect.mockResolvedValue({ held: false });
      f.client.retry.mockImplementationOnce(async (_id, _signal, dispatch) => {
        dispatch();
        return { evidence: 'historical' };
      });
      expect(await f.timer.retry()).toBe(true);
      expect(f.timer.timingText).toContain('HTTP开始至历史确认');
      expect(f.timer.timingText).not.toContain('蓝牙授权请求开始');
      expect(f.client.submit).not.toHaveBeenCalled();
    } finally { f.timer.ngOnDestroy(); }
  });

  it.each(['TASK_BOOTSTRAP_STATUS_UNAVAILABLE', 'TASK_BOOTSTRAP_RATE_LIMITED'])(
    'releases only the new unsent mutation after a read-only status failure (%s)', async code => {
      const f = deadlineRoute();
      try {
        await f.openForWrite();
        f.bootstrap.mockRejectedValueOnce(Error(code));
        expect(await f.timer.write(f.intent, false)).toBe(false);
        expect(f.timer.error).toContain(code === 'TASK_BOOTSTRAP_RATE_LIMITED' ? '查询过于频繁' : '手机联网');
        expect(f.bootstrap).toHaveBeenCalledOnce();
        expect(f.prepareTask).not.toHaveBeenCalled();
        expect(f.issuer).not.toHaveBeenCalled();
        expect(f.cloud).not.toHaveBeenCalled();
        const writes = f.storage.compareAndSet.mock.calls;
        expect(writes).toHaveLength(2);
        expect(writes[0][1]).toBeNull();
        expect(JSON.parse(writes[0][2]!)).toMatchObject({ pending: f.intent, checkpoints: { pending: null } });
        expect(writes[1]).toEqual([writes[0][0], writes[0][2], null]);
        expect(f.stored()).toBeNull();
        expect(f.timer.pending).toBeUndefined();
        expect(f.timer.canWrite).toBe(false); // A fresh read is still required.
      } finally { f.close(); }
    });

  it('keeps a replacement journal if the original bootstrap failure loses its CAS', async () => {
    const f = deadlineRoute();
    try {
      await f.openForWrite();
      let replacement = '';
      f.bootstrap.mockImplementationOnce(async () => {
        replacement = f.seed(false);
        throw Error('TASK_BOOTSTRAP_RATE_LIMITED');
      });
      await expect(f.client.submit(id, f.intent)).rejects.toThrow('TASK_JOURNAL_CHANGED');
      expect(f.storage.compareAndSet).toHaveBeenCalledTimes(2);
      expect(f.stored()).toBe(replacement);
      expect(f.prepareTask).not.toHaveBeenCalled();
      expect(f.issuer).not.toHaveBeenCalled();
    } finally { f.close(); }
  });

  it('never clears the original draft after the bootstrap failure arrives past the deadline', async () => {
    const f = deadlineRoute();
    try {
      await f.openForWrite();
      f.bootstrap.mockImplementationOnce(async () => {
        f.advance(3000);
        throw Error('TASK_BOOTSTRAP_STATUS_UNAVAILABLE');
      });
      await expect(f.client.submit(id, f.intent, undefined, undefined, undefined, f.now() + 3000))
        .rejects.toThrow('TASK_DEADLINE_EXPIRED');
      expect(f.storage.compareAndSet).toHaveBeenCalledOnce();
      expect(JSON.parse(f.stored()!).pending).toMatchObject(f.intent);
      expect(f.prepareTask).not.toHaveBeenCalled();
      expect(f.issuer).not.toHaveBeenCalled();
    } finally { f.close(); }
  });

  it('retains the checkpoint when the issuer rate limits a mutation after BLE Prepare', async () => {
    const f = deadlineRoute();
    try {
      await f.openForWrite();
      f.prepareTask.mockResolvedValueOnce({
        operationClass: 7, operationDigest: base64UrlEncode(new Uint8Array(32).fill(1)), challenge: new Uint8Array(32),
      });
      f.issuer.mockRejectedValueOnce(Error('TASK_BLE_RATE_LIMITED'));
      expect(await f.timer.write(f.intent, false)).toBe(false);
      expect(f.timer.error).toContain('勿重复下发');
      expect(f.prepareTask).toHaveBeenCalledOnce();
      expect(f.issuer).toHaveBeenCalledOnce();
      expect(JSON.parse(f.stored()!)).toMatchObject({ pending: f.intent, checkpoints: { pending: { operationClass: 7 } } });
      expect(f.timer.canWrite).toBe(false);
      expect(f.cloud).not.toHaveBeenCalled();
    } finally { f.close(); }
  });

  it('times issuer begin after BLE Prepare and retains the original intent on issuer failure', async () => {
    const f = deadlineRoute();
    try {
      await f.openForWrite();
      f.prepareTask.mockImplementationOnce(async () => {
        f.advance(125);
        return { operationClass: 7, operationDigest: base64UrlEncode(new Uint8Array(32).fill(1)), challenge: new Uint8Array(32) };
      });
      f.issuer.mockImplementationOnce(async () => {
        f.advance(45);
        throw Error('TASK_OUTCOME_UNKNOWN');
      });
      expect(await f.timer.write(f.intent, false)).toBe(false);
      expect(f.prepareTask).toHaveBeenCalledOnce();
      expect(f.issuer).toHaveBeenCalledOnce();
      expect(f.timer.timings.dispatchWaitMs).toBe(125);
      expect(f.timer.timings.submissionMs).toBe(170);
      expect(f.timer.timings.confirmationMs).toBeNull();
      expect(f.timer.dispatchLabel).toBe('蓝牙授权请求开始');
      expect(f.timer.canWrite).toBe(false);
      expect(f.timer.canRetry).toBe(false);
      expect(JSON.parse(f.stored()!).pending.operation).toBe('start');
      expect(f.cloud).not.toHaveBeenCalled();
    } finally { f.close(); }
  });

  it.each(['fresh', 'historical'])('labels the BLE authorization interval for %s evidence', async evidence => {
    const f = fixture();
    try {
      await f.timer.open(id);
      f.client.submit.mockImplementationOnce(async (_id, _intent, _signal, dispatch) => {
        dispatch();
        expect(f.timer.statusText).toContain('请求蓝牙操作授权');
        return { evidence };
      });
      expect(await f.timer.write({ operation: 'start', expectedRevision: 3, taskId: 1 }, false)).toBe(true);
      expect(f.timer.timingText).toContain(evidence === 'fresh' ? '蓝牙授权请求开始至设备确认' : '蓝牙授权请求开始至历史确认');
      expect(f.timer.timingText).toContain(evidence === 'fresh' ? '提交至设备确认共' : '提交至历史确认共');
      expect(f.timer.timingText).not.toContain('HTTP');
    } finally { f.timer.ngOnDestroy(); }
  });

  it.each(['table', 'create'] as const)('keeps initial journal time in the original %s read budget', async view => {
    const f = deadlineRoute();
    try {
      f.storage.getItem.mockImplementationOnce(async () => { f.advance(1000); return null; })
        .mockImplementationOnce(async () => { f.advance(2000); return null; });
      await f.timer.open(id, view);
      expect(f.prepare).toHaveBeenCalledOnce();
      expect(f.bootstrap).not.toHaveBeenCalled(); expect(f.prepareTask).not.toHaveBeenCalled();
      expect(f.timer.error).toContain('3 秒'); expect(f.timer.ready).toBe(false);
      expect(f.cloud).not.toHaveBeenCalled();
    } finally { f.close(); }
  });

  it.each(['initial read', 'pending read'])('does not send after a late %s or remove a reserved intent', async stage => {
    const f = deadlineRoute();
    try {
      await f.openForWrite();
      if (stage === 'pending read') {
        f.storage.getItem.mockResolvedValueOnce(null).mockResolvedValueOnce(null);
      }
      f.storage.getItem.mockImplementationOnce(f.lateRead);
      expect(await f.timer.write(f.intent, false)).toBe(false);
      if (stage === 'initial read') {
        expect(f.prepare).not.toHaveBeenCalled(); expect(f.stored()).toBeNull();
      } else {
        expect(f.release).toHaveBeenCalledOnce();
        expect(JSON.parse(f.stored()!).pending.operation).toBe('start');
      }
      expect(f.bootstrap).not.toHaveBeenCalled(); expect(f.prepareTask).not.toHaveBeenCalled();
      expect(f.issuer).not.toHaveBeenCalled(); expect(f.cloud).not.toHaveBeenCalled();
      expect(f.timer.error).toContain('3 秒'); expect(f.timer.notice).toBe('');
    } finally { f.close(); }
  });

  it.each(['pending read', 'checkpoint write'])('releases BLE at the page deadline during a stalled %s but fences the journal', async stage => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const f = deadlineRoute(), held = deferred();
    try {
      if (stage === 'pending read') {
        f.storage.getItem.mockResolvedValueOnce(null).mockResolvedValueOnce(null)
          .mockImplementationOnce(async () => { await held.promise; return f.stored(); });
      } else {
        const commit = f.storage.compareAndSet.getMockImplementation()!;
        f.storage.compareAndSet.mockImplementationOnce(commit)
          .mockImplementationOnce(async (...args) => { await held.promise; return commit(...args); });
      }
      const finished = vi.fn();
      const work = f.client.submit(id, f.intent, new AbortController().signal, undefined, undefined, f.now() + 3000)
        .then(() => finished('unexpected success'), error => finished(error.message));
      await vi.advanceTimersByTimeAsync(0);
      expect(f.storage.compareAndSet).toHaveBeenCalledTimes(stage === 'pending read' ? 1 : 2);
      expect(f.release).not.toHaveBeenCalled();
      f.advance(3000);
      await vi.advanceTimersByTimeAsync(3000);
      expect(finished).toHaveBeenCalledWith('TASK_DEADLINE_EXPIRED');
      expect(f.release).toHaveBeenCalled();
      await expect(f.client.submit(id, f.intent)).rejects.toThrow('TASK_BUSY');
      held.resolve(); await vi.advanceTimersByTimeAsync(0); await work;
      await expect(f.client.submit(id, f.intent)).rejects.toThrow('TASK_PENDING_INTENT');
      expect(JSON.parse(f.stored()!).pending.operation).toBe('start');
      expect(f.prepareTask).not.toHaveBeenCalled(); expect(f.issuer).not.toHaveBeenCalled();
      expect(f.cloud).not.toHaveBeenCalled();
    } finally { held.resolve(); f.close(); }
  });

  it.each(['first read', 'pending read', 'cancelled read', 'mutation'])(
    'settles a late IndexedDB failure without losing the journal or unlocking an uncertain write (%s)', async stage => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      const f = deadlineRoute(), abort = new AbortController();
      try {
        // Run the real storage watchdog. Simulate an open request that never completes.
        const open = vi.fn(() => ({}));
        const stalled = new IndexedDbIntentStorage('timer-stalled', 'IDB_UNAVAILABLE',
          () => ({ open }) as unknown as IDBFactory);
        if (stage === 'mutation') {
          f.storage.compareAndSet.mockImplementationOnce(stalled.compareAndSet.bind(stalled));
        } else {
          if (stage === 'pending read') f.storage.getItem.mockResolvedValueOnce(null).mockResolvedValueOnce(null);
          f.storage.getItem.mockImplementationOnce(() => stalled.getItem('readonly'));
        }
        const work = f.client.submit(id, f.intent, abort.signal, undefined, undefined, f.now() + 3000)
          .then(() => 'unexpected success', error => error.message);
        await vi.advanceTimersByTimeAsync(0);
        expect(open).toHaveBeenCalledOnce();
        if (stage === 'cancelled read') abort.abort();
        f.advance(3000); await vi.advanceTimersByTimeAsync(3000);
        expect(await work).toBe(stage === 'cancelled read' ? 'TASK_CANCELLED' : 'TASK_DEADLINE_EXPIRED');
        await expect(f.client.submit(id, f.intent)).rejects.toThrow('TASK_BUSY');
        const original = f.stored() ?? f.seed(false);
        f.advance(2000); await vi.advanceTimersByTimeAsync(2000);
        await expect(f.client.submit(id, f.intent)).rejects.toThrow(
          stage === 'mutation' ? 'TASK_BUSY' : 'TASK_PENDING_INTENT');
        expect(f.stored()).toBe(original);
        expect(f.issuer).not.toHaveBeenCalled();
        expect(f.prepareTask).not.toHaveBeenCalled();
        expect(f.cloud).not.toHaveBeenCalled();
      } finally { f.close(); }
    });

  it.each(['initial', 'secondary'])('can explicitly clear only a pre-reservation %s authority draft after a restart', async lane => {
    const f = deadlineRoute();
    let page: TimerService | undefined;
    try {
      const original = lane === 'secondary' ? f.seed(false) : null;
      const initialization = { operation: 'initialize' } as const;
      const expected = await f.client.inspect(id);
      f.storage.getItem.mockResolvedValueOnce(original);
      if (lane === 'initial') f.storage.getItem.mockResolvedValueOnce(null);
      f.storage.getItem.mockImplementationOnce(f.lateRead);
      const deadline = f.now() + 3000;
      await expect(lane === 'initial'
        ? f.client.submit(id, initialization, undefined, undefined, undefined, deadline)
        : f.client.synchronizeAuthority(id, expected, undefined, undefined, undefined, deadline))
        .rejects.toThrow('TASK_DEADLINE_EXPIRED');
      const draft = f.stored()!;
      expect(JSON.parse(draft).checkpoints[lane === 'initial' ? 'pending' : 'authority']).toBeNull();
      page = await f.reopenMissingAuthority();
      expect(page.ready).toBe(false);
      expect(page.canReviewPending).toBe(false);
      expect(page.canCheckAuthority).toBe(false);
      expect(page.canRetry).toBe(false);
      expect(page.canDiscardAuthorityDraft).toBe(true);
      expect(page.canInitialize).toBe(false);
      const component = new TaskStatusComponent({} as any);
      component.timer = page;
      vi.spyOn(component as any, 'confirm').mockResolvedValueOnce(false).mockResolvedValueOnce(true);
      await component.discardAuthorityDraft();
      expect(f.stored()).toBe(draft);
      await component.discardAuthorityDraft();
      expect(component.error).toBe('');
      expect(f.stored()).toBe(original);
      expect(page.journal).toEqual(expected);
      expect(page.canInitialize).toBe(true);
      expect(page.canDiscardAuthorityDraft).toBe(false);
      expect(f.bootstrap).toHaveBeenCalledOnce();
      expect(f.prepareTask).not.toHaveBeenCalled();
      expect(f.issuer).not.toHaveBeenCalled();
      expect(f.cloud).not.toHaveBeenCalled();
    } finally { page?.ngOnDestroy(); f.close(); }
  });

  it.each(['reserved', 'replacement', 'grant', 'noncanonical', 'confirmation', 'disconnect', 'timeout'])(
    'preserves the original or newer journal when authority draft cleanup cannot be proven (%s)', async cause => {
      const f = deadlineRoute();
      let page: TimerService | undefined;
      try {
        const stored = f.seed(true);
        const draft = JSON.parse(stored);
        if (cause !== 'reserved') draft.checkpoints.authority = null;
        const raw = (cause === 'noncanonical' ? ' ' : '') + JSON.stringify(draft);
        expect(await f.storage.compareAndSet('fixture', stored, raw)).toBe(true);
        f.storage.compareAndSet.mockClear();
        page = await f.reopenMissingAuthority();
        const reviewed = page.journal;
        expect(page.canDiscardAuthorityDraft).toBe(cause !== 'reserved');
        let keep = raw;
        if (cause === 'reserved') {
          expect(page.canCheckAuthority).toBe(true);
          await expect(page.discardAuthorityDraft(reviewed, true)).rejects.toThrow('TASK_JOURNAL_CHANGED');
        } else if (cause === 'confirmation') {
          const component = new TaskStatusComponent({} as any);
          component.timer = page;
          vi.spyOn(component as any, 'confirm').mockImplementationOnce(async () => {
            Object.assign(reviewed, { held: false });
            return true;
          });
          await component.discardAuthorityDraft();
        } else {
          f.storage.getItem.mockImplementationOnce(async () => {
            if (cause === 'grant') f.route.allowed.mockReturnValue(false);
            if (cause === 'disconnect') f.dropNative();
            if (cause === 'timeout') f.advance(3000);
            if (cause === 'replacement') keep = f.seed(true);
            return keep;
          });
          await expect(page.discardAuthorityDraft(reviewed, true)).rejects.toThrow();
        }
        expect(f.stored()).toBe(keep);
        expect(f.storage.compareAndSet).not.toHaveBeenCalled();
        expect(f.issuer).not.toHaveBeenCalled();
        expect(f.prepareTask).not.toHaveBeenCalled();
        expect(f.cloud).not.toHaveBeenCalled();
      } finally { page?.ngOnDestroy(); f.close(); }
    });

  it('does not start a local stop-tracking write if the read resumes at the deadline', async () => {
    const f = deadlineRoute();
    try {
      const original = f.seed(true);
      await f.openForWrite();
      f.storage.getItem.mockImplementationOnce(f.lateRead);
      await expect(f.timer.forget(f.timer.journal)).rejects.toThrow('TASK_READBACK_TIMEOUT');
      expect(f.timer.canRefresh).toBe(true);
      expect(f.storage.compareAndSet).not.toHaveBeenCalled();
      expect(f.stored()).toBe(original);
    } finally { f.close(); }
  });

  it.each(['timeout', 'close'])('releases a stalled stop-tracking read on %s without a late delete', async exit => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const f = deadlineRoute(), held = deferred();
    try {
      const original = f.seed(false);
      await f.openForWrite();
      const expected = f.timer.journal;
      f.storage.getItem.mockImplementationOnce(async () => { await held.promise; return original; });
      const finished = vi.fn();
      const work = f.timer.forget(expected).then(() => finished('cleared'), () => finished('cancelled'));
      await vi.advanceTimersByTimeAsync(0);
      expect(f.timer.busy).toBe(true);
      if (exit === 'close') f.timer.close();
      else f.advance(3000);
      await vi.advanceTimersByTimeAsync(exit === 'close' ? 0 : 3000);
      expect(finished).toHaveBeenCalledWith('cancelled');
      expect(f.timer.busy).toBe(false);
      // This abandoned read has no side effects and cannot block future operations.
      await expect(f.client.submit(id, f.intent)).rejects.toThrow('TASK_PENDING_INTENT');
      held.resolve(); await vi.advanceTimersByTimeAsync(0); await work;
      expect(f.storage.compareAndSet).not.toHaveBeenCalled();
      expect(f.stored()).toBe(original);
      expect(f.prepareTask).not.toHaveBeenCalled();
    } finally { held.resolve(); f.close(); }
  });

  it.each(['revoked grant', 'mutated confirmation'])('rechecks the original stop-tracking approval after a delayed read (%s)', async change => {
    const f = deadlineRoute(), entered = deferred(), held = deferred();
    try {
      const original = f.seed(false);
      await f.openForWrite();
      const reviewed = f.timer.journal;
      f.storage.getItem.mockImplementationOnce(async () => { entered.resolve(); await held.promise; return f.stored(); });
      const work = f.timer.forget(reviewed);
      await entered.promise;
      let retained = original;
      if (change === 'revoked grant') {
        // No native event or page transition signals this authorization change.
        f.route.allowed.mockReturnValue(false);
      } else {
        // Mutate the same object to match a different durable record. Neither
        // identity checks nor comparing only after storage resolves can detect it.
        retained = f.seed(true);
        Object.assign(reviewed, await f.client.inspect(id));
        expect(f.timer.journal).toBe(reviewed);
      }
      held.resolve();
      await expect(work).rejects.toThrow(change === 'revoked grant' ? 'TASK_BLE_ACCESS_UNAVAILABLE' : 'TASK_JOURNAL_CHANGED');
      expect(f.storage.compareAndSet).not.toHaveBeenCalled();
      expect(f.stored()).toBe(retained);
      expect(f.timer.busy).toBe(false);
    } finally { held.resolve(); f.close(); }
  });

  it('times out stop-tracking but fences an in-flight CAS and preserves a replacement journal', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const f = deadlineRoute(), held = deferred();
    try {
      const original = f.seed(false);
      await f.openForWrite();
      const expected = f.timer.journal;
      const commit = f.storage.compareAndSet.getMockImplementation()!;
      f.storage.compareAndSet.mockImplementationOnce(async (...args) => { await held.promise; return commit(...args); });
      const finished = vi.fn();
      const work = f.timer.forget(expected).then(() => finished('cleared'), error => finished(error.message));
      await vi.advanceTimersByTimeAsync(0);
      expect(f.storage.compareAndSet).toHaveBeenCalledWith(expect.any(String), original, null);
      f.advance(3000);
      await vi.advanceTimersByTimeAsync(3000);
      expect(finished).toHaveBeenCalledWith('TASK_READBACK_TIMEOUT');
      expect(f.timer.canRefresh).toBe(true);
      expect(f.timer.journal).toEqual(expected);
      await expect(f.client.submit(id, f.intent)).rejects.toThrow('TASK_BUSY');
      const replacement = f.seed(true);
      held.resolve(); await vi.advanceTimersByTimeAsync(0); await work;
      expect(f.stored()).toBe(replacement);
      await expect(f.client.forgetPending(id, expected)).rejects.toThrow('TASK_JOURNAL_CHANGED');
      expect(f.storage.compareAndSet).toHaveBeenCalledOnce();
      expect(f.prepareTask).not.toHaveBeenCalled();
    } finally { held.resolve(); f.close(); }
  });

  it.each(['authority', 'receipt'])('does not borrow a replaced journal for an explicit %s lookup', async step => {
    const f = deadlineRoute();
    try {
      const original = f.seed(false);
      const expected = await f.client.inspect(id);
      let replacement = '';
      // Another writer begins an authority operation on the same pending ID
      // after this read. Neither its grant nor its checkpoint belongs to us.
      f.storage.getItem.mockImplementationOnce(async () => { replacement = f.seed(true); return original; });
      const action = step === 'authority' ? f.client.synchronizeAuthority(id, expected) : f.client.retry(id);
      await expect(action).rejects.toThrow('TASK_JOURNAL_CHANGED');
      expect(f.stored()).toBe(replacement);
      expect(f.issuer).not.toHaveBeenCalled(); expect(f.bootstrap).not.toHaveBeenCalled();
      expect(f.prepareTask).not.toHaveBeenCalled(); expect(f.cloud).not.toHaveBeenCalled();
    } finally { f.close(); }
  });

  it('does not restart the budget when reading an existing authority recovery', async () => {
    const f = deadlineRoute();
    try {
      const original = f.seed(true);
      await f.openForWrite(); expect(f.timer.canInitialize).toBe(true);
      f.storage.getItem.mockImplementationOnce(f.lateRead);
      expect(await f.timer.write({ operation: 'initialize' }, false)).toBe(false);
      expect(f.issuer).not.toHaveBeenCalled(); expect(f.cloud).not.toHaveBeenCalled();
      expect(f.stored()).toBe(original); expect(f.timer.error).toContain('3 秒');
    } finally { f.close(); }
  });

  it('bounds a caller-limited receipt lookup without making a held BLE intent retryable', async () => {
    const f = deadlineRoute();
    try {
      const original = f.seed(false);
      await f.openForWrite(); expect(f.timer.canRetry).toBe(false); expect(await f.timer.retry()).toBe(false);
      f.storage.getItem.mockImplementationOnce(f.lateRead);
      await expect(f.client.retry(id, new AbortController().signal, undefined, undefined, f.now() + 3000))
        .rejects.toThrow('TASK_DEADLINE_EXPIRED');
      expect(f.stored()).toBe(original); expect(f.issuer).not.toHaveBeenCalled();
      expect(f.prepareTask).not.toHaveBeenCalled(); expect(f.cloud).not.toHaveBeenCalled();
    } finally { f.close(); }
  });

  it('keeps the default non-page operation budget', async () => {
    const f = deadlineRoute();
    try {
      const started = f.now();
      f.storage.getItem.mockImplementationOnce(f.lateRead);
      await expect(f.client.submit(id, f.intent)).rejects.toThrow('unexpected Prepare');
      expect(f.prepare.mock.calls[0][2].monotonic).toBe(started + 15000);
      expect(f.prepareTask).toHaveBeenCalledOnce(); expect(f.cloud).not.toHaveBeenCalled();
    } finally { f.close(); }
  });

  it.each(['pace', 'dispatch'])('rechecks the deadline after the %s observer and before sending', async stage => {
    const f = deadlineRoute();
    try {
      const intent = stage === 'pace' ? f.intent : { operation: 'initialize' as const };
      // A new Init reaches the dispatch boundary only on an uninitialized scope.
      if (stage === 'dispatch') f.bootstrap.mockResolvedValueOnce({ scopeStatus: 'ABSENT', proofStatus: 'CURRENT_SESSION' });
      await expect(f.client.submit(id, intent, new AbortController().signal,
        () => { if (stage === 'dispatch') f.advance(3000); },
        timing => { if (stage === 'pace' && timing.phase === 'pace') f.advance(3000); }, f.now() + 3000))
        .rejects.toThrow('TASK_DEADLINE_EXPIRED');
      expect(f.bootstrap).toHaveBeenCalledOnce(); expect(f.prepareTask).not.toHaveBeenCalled();
      expect(f.issuer).not.toHaveBeenCalled(); expect(f.cloud).not.toHaveBeenCalled();
      expect(JSON.parse(f.stored()!).pending.operation).toBe(intent.operation);
    } finally { f.close(); }
  });
});

describe('Timer route BLE ownership', () => {
  it('only admits native app routes matching a sealed authority, owner and device', () => {
    const previous = environment.deployment;
    const native = vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(true);
    const account = { authority: API.BASE_URL, accountId: 'owner', sessionEpoch: 1 };
    let routeId = id;
    const route = (sealed: boolean) => Injector.create({ providers: [
      timerBleRouteProvider,
      { provide: ActivatedRoute, useValue: { snapshot: { paramMap: { get: () => routeId } } } },
      { provide: ADMITTED_ADMIN_BLE_TYPED_TASKS, useFactory: admittedTypedBleTasksFactory },
      { provide: TASK_BLE_CARRIER_PROFILE, useValue: readTaskCarrierProfile({ value: {
        contract: 'admin-ble-tasks/3', sealed, bindings: [
          { authority: account.authority, accountId: account.accountId, deviceId: id, authorityOperation: 1 },
        ],
      } }) },
    ] }).get(TIMER_BLE_ROUTE);
    try {
      environment.deployment = { ...previous, tasks: true, directAccess: true };
      const port = route(true);
      expect(port.allowed(id, account)).toBe(true);
      expect(route(false).allowed(id, account)).toBe(false);
      expect(port.allowed(id, { ...account, accountId: 'other' })).toBe(false);
      expect(port.allowed(id, { ...account, authority: 'https://other.invalid' })).toBe(false);
      routeId = 'other';
      expect(port.allowed(id, account)).toBe(false);
      expect(port.allowed(routeId, account)).toBe(false);
      routeId = id;
      native.mockReturnValue(false);
      expect(port.allowed(id, account)).toBe(false);
      native.mockReturnValue(true);
      environment.deployment = { ...previous, tasks: true, directAccess: false };
      expect(port.allowed(id, account)).toBe(false);
    } finally { environment.deployment = previous; }
  });

  it('acquires a new owner after the device panel releases its connection on navigation to settings', async () => {
    const f = fixture();
    const panel = f.ui.openConnection(id);
    await panel.ready;
    panel.close(); await panel.closed;
    expect(f.connected()).toBe(false);
    const open = vi.spyOn(f.timer, 'open');
    f.page.ionViewWillEnter();
    await open.mock.results[0].value;
    expect(f.timer.ready).toBe(true);
    expect(f.radio.ensureReady).toHaveBeenCalledTimes(2);
    expect(f.client.snapshot).toHaveBeenCalledOnce();
    f.page.ionViewWillLeave();
    await Promise.resolve();
    expect(f.connected()).toBe(false);
    expect(f.radio.releaseIdleOrdinary).toHaveBeenCalledTimes(2);
    f.timer.ngOnDestroy();
  });

  it('makes a disconnected list read-only until one manual refresh reopens its own route', async () => {
    const f = fixture();
    try {
      await f.timer.open(id);
      expect(f.timer.canWrite).toBe(true);
      f.dropNative();
      expect(f.timer.canWrite).toBe(false);
      expect(f.timer.sourceText).toContain('蓝牙连接已断开');
      expect(f.timer.ready).toBe(true);
      expect(f.timer.revision).toBe(3);
      expect(f.timer.canRefresh).toBe(true);
      expect(await f.timer.write({ operation: 'remove', taskId: 7, expectedRevision: 3 })).toBe(false);
      // A connection created by another view does not revalidate this table.
      f.restoreNative();
      expect(f.timer.canWrite).toBe(false);
      expect(f.client.snapshot).toHaveBeenCalledOnce();
      expect(f.route.open).toHaveBeenCalledOnce();
      await f.timer.refresh();
      expect(f.route.open).toHaveBeenCalledTimes(2);
      expect(f.route.hasCredential).toHaveBeenCalledTimes(2);
      expect(f.client.snapshot).toHaveBeenCalledTimes(2);
      expect(f.timer.canWrite).toBe(true);
      expect(f.timer.sourceText).not.toContain('已断开');
      expect(f.client.submit).not.toHaveBeenCalled();
      expect(f.client.retry).not.toHaveBeenCalled();
    } finally { f.timer.ngOnDestroy(); }
    expect(f.changes.observed).toBe(false);
  });

  it.each(['absent', 'retired'])('checks for a silent %s private context on the first manual read', async loss => {
    const f = fixture();
    try {
      await f.timer.open(id, 'create');
      if (loss === 'absent') f.dropNative(false);
      else f.route.ready.mockImplementationOnce(() => { throw Error('TASK_CONNECTION_CHANGED'); });
      await f.timer.refresh();
      expect(f.timer.ready).toBe(true);
      expect(f.timer.canCreate).toBe(true);
      expect(f.route.open).toHaveBeenCalledTimes(2);
      expect(f.client.creationSnapshot).toHaveBeenCalledTimes(2);
      expect(f.client.snapshot).not.toHaveBeenCalled();
      expect(f.client.submit).not.toHaveBeenCalled();
    } finally { f.timer.ngOnDestroy(); }
  });

  it('blocks an editor submission on a silent disconnect and keeps its draft on the same grant', async () => {
    const f = fixture();
    const editor = new TimingEditPage(f.timer, {
      snapshot: { paramMap: { get: (key: string) => key === 'id' ? id : 'new' } },
    } as any, {} as any, {} as any);
    try {
      await editor.ionViewWillEnter();
      editor.seconds = 43;
      f.dropNative(false);
      await editor.save();
      expect(f.client.submit).not.toHaveBeenCalled();
      expect(f.timer.sourceText).toContain('蓝牙连接已断开');
      expect(f.route.open).toHaveBeenCalledOnce();
      await f.timer.refresh();
      expect(editor.seconds).toBe(43);
      expect(editor.canSave).toBe(true);
      expect(f.client.creationSnapshot).toHaveBeenCalledTimes(2);
      expect(f.client.submit).not.toHaveBeenCalled();
      f.manifests.changes$.next({ id, invalidated: true });
      const replacement = {};
      f.manifests.scope = () => replacement;
      await f.timer.refresh();
      expect(f.timer.ready).toBe(true);
      expect(editor.formLoaded).toBe(false);
      await editor.save();
      expect(f.client.submit).not.toHaveBeenCalled();
      editor.loadForm();
      expect(editor.seconds).toBe(1800);
      expect(editor.canSave).toBe(true);
    } finally { editor.ngOnDestroy(); f.timer.ngOnDestroy(); }
  });

  it('does not let a silent ownership change turn a reconnection click into a grant transfer', async () => {
    const f = fixture();
    try {
      await f.timer.open(id);
      f.dropNative();
      const replacement = {};
      f.manifests.scope = () => replacement;
      await f.timer.refresh();
      expect(f.route.open).toHaveBeenCalledOnce();
      expect(f.client.snapshot).toHaveBeenCalledOnce();
      expect(f.timer.ready).toBe(false);
      expect(f.timer.error).toContain('授权');
    } finally { f.timer.ngOnDestroy(); }
  });

  it('does not retire an in-progress authenticated renewal or react after the view leaves', async () => {
    const f = fixture();
    try {
      await f.timer.open(id);
      const read = f.client.snapshot.getMockImplementation()!;
      f.client.snapshot.mockImplementationOnce(async () => {
        f.dropNative();
        await Promise.resolve();
        f.restoreNative();
        return read();
      });
      await f.timer.refresh();
      expect(f.timer.canWrite).toBe(true);
      expect(f.route.open).toHaveBeenCalledOnce();
      expect(f.timer.error).toBe('');
      f.timer.close();
      expect(f.changes.observed).toBe(false);
      f.dropNative();
      await f.timer.refresh();
      expect(f.route.open).toHaveBeenCalledOnce();
    } finally { f.timer.ngOnDestroy(); }
  });

  it('keeps a disconnect latched through a local stop-tracking write', async () => {
    const f = fixture(), started = deferred(), done = deferred();
    const journal = { held: true, pending: { operation: 'remove', requestId: 'held' },
      carrierRecord: { format: 'task-carrier/3' } };
    const forgetPending = vi.fn(async () => { started.resolve(); await done.promise; });
    Object.assign(f.client, { forgetPending });
    f.client.inspect.mockResolvedValue(journal);
    try {
      await f.timer.open(id);
      const work = f.timer.forget(f.timer.journal);
      await started.promise;
      f.dropNative();
      f.restoreNative();
      done.resolve();
      await work;
      expect(f.timer.journal).toEqual({ held: false });
      expect(f.timer.reconnectRequired).toBe(true);
      expect(f.timer.canWrite).toBe(false);
      expect(f.timer.canRefresh).toBe(true);
      expect(f.client.submit).not.toHaveBeenCalled();
      expect(f.client.retry).not.toHaveBeenCalled();
      f.client.inspect.mockResolvedValue({ held: false });
      await f.timer.refresh();
      expect(f.timer.canWrite).toBe(true);
      expect(f.route.open).toHaveBeenCalledTimes(2);
      expect(forgetPending).toHaveBeenCalledOnce();
    } finally { f.timer.ngOnDestroy(); }
  });

  it('rejects a table if the private link was lost and replaced during final inspection', async () => {
    const f = fixture();
    try {
      f.client.inspect.mockResolvedValueOnce({ held: false }).mockImplementationOnce(async () => {
        f.dropNative();
        f.restoreNative();
        return { held: false };
      });
      await f.timer.open(id);
      expect(f.timer.ready).toBe(false);
      expect(f.timer.reconnectRequired).toBe(true);
      expect(f.route.open).toHaveBeenCalledOnce();
      await f.timer.refresh();
      expect(f.timer.ready).toBe(true);
      expect(f.route.open).toHaveBeenCalledTimes(2);
    } finally { f.timer.ngOnDestroy(); }
  });

  it('never repeats an unconfirmed write when its link goes away before a manual read', async () => {
    const f = fixture();
    try {
      await f.timer.open(id);
      const journal = { held: true, pending: { operation: 'remove', requestId: 'original' },
        carrierRecord: { format: 'task-carrier/3' } };
      f.client.submit.mockImplementationOnce(async () => {
        f.dropNative();
        throw Error('TASK_OUTCOME_UNKNOWN');
      });
      f.client.inspect.mockResolvedValue(journal);
      expect(await f.timer.write({ operation: 'remove', taskId: 7, expectedRevision: 3 })).toBe(false);
      expect(f.timer.error).toContain('查询不会重新下发');
      expect(f.timer.pending).toEqual(journal.pending);
      expect(f.route.open).toHaveBeenCalledOnce();
      await f.timer.refresh();
      expect(f.client.snapshot).toHaveBeenCalledTimes(2);
      expect(f.route.open).toHaveBeenCalledTimes(2);
      expect(f.timer.ready).toBe(true);
      expect(f.timer.journal).toEqual(journal);
      expect(f.timer.canWrite).toBe(false);
      expect(f.client.submit).toHaveBeenCalledOnce();
      expect(f.client.retry).not.toHaveBeenCalled();
    } finally { f.timer.ngOnDestroy(); }
  });

  it('retires only the Timer owner when another page still holds the same link', async () => {
    const f = fixture();
    const panel = f.ui.openConnection(id);
    await panel.ready;
    await f.timer.open(id);
    expect(f.timer.ready).toBe(true);
    f.timer.close();
    await Promise.resolve();
    expect(panel.signal.aborted).toBe(false);
    expect(f.radio.releaseIdleOrdinary).not.toHaveBeenCalled();
    panel.close(); await panel.closed;
    expect(f.radio.releaseIdleOrdinary).toHaveBeenCalledOnce();
    f.timer.ngOnDestroy();
  });

  it('gives the creation page its own owner when the cached list is hidden', async () => {
    const f = fixture();
    await f.timer.open(id);
    const form = new TimerService(f.client as any, f.data as any, f.manifests as any, f.visibility as any, f.route);
    const editor = new TimingEditPage(form, {
      snapshot: { paramMap: { get: (key: string) => key === 'id' ? id : 'new' } },
    } as any, {} as any, {} as any);
    const entering = editor.ionViewWillEnter();
    f.page.ionViewWillLeave();
    await entering;
    expect(f.timer.ready).toBe(false);
    expect(form.ready).toBe(true);
    expect(f.client.creationSnapshot).toHaveBeenCalledOnce();
    expect(f.route.open).toHaveBeenCalledTimes(2);
    editor.ionViewWillLeave();
    await Promise.resolve();
    expect(f.connected()).toBe(false);
    form.ngOnDestroy(); f.timer.ngOnDestroy();
  });

  it('cannot inherit a replacement grant while the local journal is pending', async () => {
    const f = fixture(), started = deferred(), finish = deferred();
    f.client.inspect.mockImplementationOnce(async () => {
      started.resolve(); await finish.promise;
      return { held: false };
    });
    const work = f.timer.open(id);
    await started.promise;
    f.manifests.changes$.next({ id, invalidated: true });
    finish.resolve();
    await work;
    expect(f.route.open).not.toHaveBeenCalled();
    expect(f.client.snapshot).not.toHaveBeenCalled();
    expect(f.timer.canWrite).toBe(false);
    f.timer.ngOnDestroy();
  });

  it('resolves the native route and keeps a device_ original on its own Direct session', async () => {
    const original = 'device_11111111-2222-4333-8444-555555555555';
    const f = fixture('diy', original), previous = environment.deployment;
    const native = vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(true);
    const route = Injector.create({ providers: [
      timerBleRouteProvider,
      { provide: ActivatedRoute, useValue: { snapshot: { paramMap: { get: () => original } } } },
      { provide: ADMITTED_ADMIN_BLE_TYPED_TASKS, useFactory: admittedTypedBleTasksFactory },
      { provide: TASK_BLE_CARRIER_PROFILE, useValue: readTaskCarrierProfile({ value: {
        contract: 'admin-ble-tasks/3', sealed: true,
        bindings: [{ authority: API.BASE_URL, accountId: 'owner', deviceId: original, authorityOperation: 1,
          offlineAnchor: 'warm', snapshotBudget: { maxTargets: 1, maxRecords: 4 } }],
      } }) },
      { provide: DeviceUiPort, useValue: f.ui },
      { provide: DeviceV2BleService, useValue: {
        hasActiveCredential: async (target: string) => target === original,
        connectionSnapshot: (target: string) => f.connected() && target === original ? 'ready' : 'idle',
        captureAdminTaskPrivateContext: (target: string) => f.connected() && target === original ? {} : undefined,
        watchConnection: () => f.changes, watchCredentialChanges: () => new Subject<void>(),
      } },
    ] }).get(TIMER_BLE_ROUTE);
    const timer = new TimerService(f.client as any, f.data as any, f.manifests as any, f.visibility as any, route);
    try {
      environment.deployment = { ...previous, tasks: true, directAccess: true };
      await timer.open(original);
      expect(timer.ready).toBe(true);
      expect(f.radio.ensureReady).toHaveBeenCalledWith(original);
      expect(f.client.snapshot).toHaveBeenCalledOnce();
      expect(f.lan.available).not.toHaveBeenCalled();
      expect(f.cloud.acquireStateInterest).not.toHaveBeenCalled();
      f.dropNative();
      expect(timer.canWrite).toBe(false);
      expect(f.client.submit).not.toHaveBeenCalled();
    } finally {
      timer.ngOnDestroy(); f.timer.ngOnDestroy();
      native.mockRestore(); environment.deployment = previous;
    }
  });

  it('waits only for authenticated Direct on an original DIY card even when LAN and Cloud are available', async () => {
    const f = fixture('diy'), scan = deferred(), started = deferred();
    f.radio.ensureReady.mockImplementationOnce(async () => {
      started.resolve(); await scan.promise; f.restoreNative();
    });
    try {
      const opening = f.timer.open(id);
      await started.promise;
      expect(f.client.snapshot).not.toHaveBeenCalled();
      expect(f.lan.available).not.toHaveBeenCalled();
      expect(f.cloud.acquireStateInterest).not.toHaveBeenCalled();
      expect(f.cloud.waitUntilReady).not.toHaveBeenCalled();
      scan.resolve(); await opening;
      expect(f.timer.ready).toBe(true);
      expect(f.client.snapshot).toHaveBeenCalledOnce();
      expect(f.ui.isBleDirect(id)).toBe(false); // The Timer did not switch the panel's transport.
      f.timer.close(); await Promise.resolve();
      expect(f.radio.releaseIdleOrdinary).toHaveBeenCalledOnce();
    } finally { f.timer.ngOnDestroy(); }
  });

  it('does not fall back to a nearby or cloud transport after a DIY scan failure', async () => {
    const f = fixture('diy');
    f.radio.ensureReady.mockRejectedValueOnce(Error('TASK_BLE_CONNECTION_REQUIRED'));
    try {
      await f.timer.open(id);
      expect(f.radio.ensureReady).toHaveBeenCalledOnce();
      expect(f.client.snapshot).not.toHaveBeenCalled();
      expect(f.timer.canWrite).toBe(false);
      expect(f.lan.available).not.toHaveBeenCalled();
      expect(f.cloud.waitUntilReady).not.toHaveBeenCalled();
      await f.timer.refresh();
      expect(f.timer.ready).toBe(true);
      expect(f.client.snapshot).toHaveBeenCalledOnce();
    } finally { f.timer.ngOnDestroy(); }
  });

  it.each(['gateway', 'shared', 'disabled', 'no-cloud', 'no-key', 'wrong-binding', 'unsupported'])(
    'rejects %s on a selected DIY card before any transport opens', async reason => {
      const f = fixture('diy');
      if (reason === 'gateway') f.device.gatewayRouted = true;
      if (reason === 'shared') f.device.config.isShared = true;
      if (reason === 'disabled') f.device.config.disabled = true;
      if (reason === 'no-cloud') f.device.cloudEnabled = false;
      if (reason === 'no-key') f.route.hasCredential.mockResolvedValue(false);
      if (reason === 'wrong-binding') f.route.allowed.mockReturnValue(false);
      if (reason === 'unsupported') f.device.deviceType = 'wifi';
      try {
        await f.timer.open(id);
        expect(f.route.open).not.toHaveBeenCalled();
        expect(f.client.snapshot).not.toHaveBeenCalled();
        expect(f.timer.canWrite).toBe(false);
      } finally { f.timer.ngOnDestroy(); }
    });

  it.each(['radio', 'background'])('retires the original DIY grant if the card changes during %s', async step => {
    const f = fixture('diy'), started = deferred(), scan = deferred();
    try {
      if (step === 'radio') f.radio.ensureReady.mockImplementationOnce(async () => {
        started.resolve(); await scan.promise; f.restoreNative();
      });
      const opening = f.timer.open(id);
      if (step === 'radio') await started.promise;
      else { await opening; f.visibility.active.next(false); f.client.snapshot.mockClear(); }
      f.device.deviceType = 'ble'; f.device.cloudEnabled = false;
      if (step === 'radio') { scan.resolve(); await opening; }
      else { f.visibility.active.next(true); await Promise.resolve(); }
      expect(f.route.open).toHaveBeenCalledOnce();
      expect(f.timer.canWrite).toBe(false);
      expect(f.client.snapshot).not.toHaveBeenCalled();
    } finally { f.timer.ngOnDestroy(); }
  });

  it('does not acquire a radio for normal Cloud tasks', async () => {
    const f = fixture();
    f.device.deviceType = 'diy';
    f.device.cloudEnabled = true;
    f.client.carrierFor.mockReturnValue('cloud-v1');
    f.client.snapshot.mockResolvedValue({ catalog: { targets: [], capacity: 2 }, table: { revision: 1, records: [] } });
    await f.timer.open(id);
    expect(f.route.allowed).not.toHaveBeenCalled();
    expect(f.route.open).not.toHaveBeenCalled();
    expect(f.timer.ready).toBe(true);
    f.timer.ngOnDestroy();
  });

  it.each(['ble', 'diy'] as const)('charges the local %s credential check to the original read deadline before scanning', async kind => {
    vi.useFakeTimers();
    const f = fixture(kind), started = deferred(), finish = deferred();
    f.route.hasCredential.mockImplementationOnce(async () => { started.resolve(); await finish.promise; return true; });
    const work = f.timer.open(id);
    try {
      await started.promise;
      await vi.advanceTimersByTimeAsync(2999);
      expect(f.timer.busy).toBe(true);
      await vi.advanceTimersByTimeAsync(1);
      expect(f.timer.canRefresh).toBe(true);
      expect(f.timer.error).toContain('3 秒'); expect(f.timer.error).toContain('蓝牙授权');
      await work; finish.resolve(); await vi.advanceTimersByTimeAsync(1);
      expect(f.route.open).not.toHaveBeenCalled();
      expect(f.client.snapshot).not.toHaveBeenCalled();
    } finally { finish.resolve(); f.timer.ngOnDestroy(); await work; }
  });

  it.each(['ble', 'diy'] as const)('shares three seconds across admission, an existing %s session and the table', async kind => {
    vi.useFakeTimers();
    const f = fixture(kind), credentials = deferred(), ready = deferred();
    f.restoreNative();
    f.route.hasCredential.mockImplementationOnce(async () => { await credentials.promise; return true; });
    f.radio.ensureReady.mockImplementationOnce(() => ready.promise);
    f.client.snapshot.mockImplementationOnce(() => new Promise(() => {}));
    const work = f.timer.open(id);
    try {
      await vi.advanceTimersByTimeAsync(450);
      expect(f.route.open).not.toHaveBeenCalled();
      credentials.resolve(); await vi.advanceTimersByTimeAsync(750);
      expect(f.radio.ensureReady).toHaveBeenCalledOnce();
      ready.resolve(); await vi.advanceTimersByTimeAsync(1799);
      expect(f.client.snapshot).toHaveBeenCalledOnce(); expect(f.timer.busy).toBe(true);
      await vi.advanceTimersByTimeAsync(1);
      expect(f.timer.busy).toBe(false); expect(f.timer.error).toContain('3 秒');
      expect(f.timer.timings.openingReadMs).toBe(3000); expect(f.timer.timings.refreshMs).toBe(1800);
      expect(f.timer.canWrite).toBe(false); expect(f.timer.canRefresh).toBe(true);
      expect(f.cloud.acquireStateInterest).not.toHaveBeenCalled(); expect(f.lan.available).not.toHaveBeenCalled();
      expect(f.client.retry).not.toHaveBeenCalled(); expect(f.client.submit).not.toHaveBeenCalled();
    } finally { credentials.resolve(); ready.resolve(); f.timer.ngOnDestroy(); await work; }
  });

  it('prevents an overdue existing-session handoff from starting even the first editor query', async () => {
    vi.useFakeTimers();
    const f = fixture(), ready = deferred();
    f.restoreNative();
    f.radio.ensureReady.mockImplementationOnce(() => ready.promise);
    const work = f.timer.open(id, 'create');
    try {
      await vi.advanceTimersByTimeAsync(3000);
      expect(f.timer.busy).toBe(false); expect(f.timer.canRefresh).toBe(true);
      expect(f.timer.timings.openingReadMs).toBe(3000);
      ready.resolve(); await vi.advanceTimersByTimeAsync(1);
      expect(f.client.creationSnapshot).not.toHaveBeenCalled();
      expect(f.client.snapshot).not.toHaveBeenCalled();
      expect(f.client.submit).not.toHaveBeenCalled(); expect(f.client.retry).not.toHaveBeenCalled();
      await f.timer.refresh();
      expect(f.timer.ready).toBe(true); expect(f.client.creationSnapshot).toHaveBeenCalledOnce();
    } finally { ready.resolve(); f.timer.ngOnDestroy(); await work; }
  });

  it.each(['not-bound', 'shared', 'disabled', 'cloud-enabled', 'no-credential'])(
    'does not start a BLE owner or query on a rejected %s device', async reason => {
      const f = fixture();
      if (reason === 'not-bound') f.route.allowed.mockReturnValue(false);
      if (reason === 'shared') f.device.config.isShared = true;
      if (reason === 'disabled') f.device.config.disabled = true;
      if (reason === 'cloud-enabled') f.device.cloudEnabled = true;
      if (reason === 'no-credential') f.route.hasCredential.mockResolvedValue(false);
      await f.timer.open(id);
      expect(f.route.open).not.toHaveBeenCalled();
      expect(f.client.snapshot).not.toHaveBeenCalled();
      expect(f.timer.canWrite).toBe(false);
      f.timer.ngOnDestroy();
    });

  it.each(['leave', 'logout', 'change-owner', 'revoke'])(
    'rejects a late native acquisition after %s without reading or replaying', async reason => {
      const f = fixture(), started = deferred(), native = deferred();
      f.radio.ensureReady.mockImplementationOnce(() => { started.resolve(); return native.promise; });
      const work = f.timer.open(id);
      await started.promise;
      if (reason === 'leave') f.page.ionViewWillLeave();
      if (reason === 'logout') { f.data.sessionEpoch++; f.data.authDataChanged.next(); }
      if (reason === 'change-owner') { f.device.config.isShared = true; f.data.deviceDataLoader.next(true); }
      if (reason === 'revoke') f.manifests.changes$.next({ id, invalidated: true });
      native.resolve();
      await work;
      expect(f.route.open.mock.results[0].value.signal.aborted).toBe(true);
      expect(f.timer.canWrite).toBe(false);
      expect(f.client.snapshot).not.toHaveBeenCalled();
      expect(f.client.submit).not.toHaveBeenCalled();
      expect(f.client.retry).not.toHaveBeenCalled();
      f.timer.ngOnDestroy();
    });

  it('never equates ordinary readiness with private task authority and only reconnects on a manual read', async () => {
    const f = fixture();
    f.route.ready.mockReturnValueOnce(false);
    await f.timer.open(id);
    expect(f.client.snapshot).not.toHaveBeenCalled();
    expect(f.timer.error).toContain('蓝牙');
    expect(f.route.open.mock.results[0].value.signal.aborted).toBe(true);
    f.visibility.active.next(false); f.visibility.active.next(true);
    expect(f.route.open).toHaveBeenCalledOnce();
    await f.timer.refresh();
    expect(f.route.open).toHaveBeenCalledTimes(2);
    expect(f.timer.ready).toBe(true);
    expect(f.client.submit).not.toHaveBeenCalled();
    f.timer.ngOnDestroy();
  });

  it.each(['new grant', 'revocation'])('does not automatically reopen a hidden route after %s', async kind => {
    const f = fixture(), replacement = {};
    try {
      await f.timer.open(id);
      f.visibility.active.next(false);
      if (kind === 'new grant') f.manifests.scope = () => replacement;
      else f.manifests.canDisplay = () => false;
      f.visibility.active.next(true);
      await Promise.resolve();
      expect(f.client.inspect).toHaveBeenCalledTimes(2);
      expect(f.route.open).toHaveBeenCalledOnce();
      expect(f.timer.error).toContain('授权');
      expect(f.timer.ready).toBe(false);
      expect(f.timer.canWrite).toBe(false);
      expect(f.client.submit).not.toHaveBeenCalled();
    } finally { f.timer.ngOnDestroy(); }
  });

  it('stays disconnected across a background cycle and waits for the user to read', async () => {
    const f = fixture();
    try {
      await f.timer.open(id);
      f.dropNative();
      f.visibility.active.next(false);
      f.visibility.active.next(true);
      await Promise.resolve();
      expect(f.client.inspect).toHaveBeenCalledTimes(2);
      expect(f.timer.canRefresh).toBe(true);
      expect(f.timer.ready).toBe(false);
      expect(f.timer.canWrite).toBe(false);
      await f.timer.refresh();
      expect(f.client.snapshot).toHaveBeenCalledTimes(2);
      expect(f.timer.ready).toBe(true);
    } finally { f.timer.ngOnDestroy(); }
  });

  it('drops a ready scope in the background and never reopens it for a replacement login', async () => {
    const f = fixture();
    await f.timer.open(id);
    f.visibility.active.next(false);
    expect(f.route.open.mock.results[0].value.signal.aborted).toBe(true);
    f.data.sessionEpoch++;
    f.data.authDataChanged.next();
    f.visibility.active.next(true);
    await Promise.resolve();
    expect(f.route.open).toHaveBeenCalledOnce();
    expect(f.timer.canWrite).toBe(false);
    f.timer.ngOnDestroy();
  });

  it.each(['success', 'failure'])('keeps a confirmed editor write through slow BLE preparation and readback %s', async outcome => {
    vi.useFakeTimers();
    const f = fixture(), started = deferred(), native = deferred();
    try {
      await saveInEditor(f);
      const normal = f.radio.ensureReady.getMockImplementation()!;
      f.radio.ensureReady.mockImplementationOnce(async () => { started.resolve(); await native.promise; await normal(); });
      if (outcome === 'failure') f.client.snapshot.mockRejectedValueOnce(Error('TASK_BLE_CONNECTION_REQUIRED'));
      const work = f.timer.open(id);
      await started.promise;
      await vi.advanceTimersByTimeAsync(4100);
      expect(f.client.snapshot).not.toHaveBeenCalled();
      native.resolve();
      await work;
      expect(f.timer.ready).toBe(outcome === 'success');
      if (outcome === 'success') expect(f.timer.notice).toBe('下发成功');
      else {
        expect(f.timer.error).toContain('回读失败');
        expect(f.timer.readbackCode).toBe('TASK_BLE_CONNECTION_REQUIRED');
        expect(f.timer.notice).toBe('');
      }
      expect(f.client.snapshot).toHaveBeenCalledOnce();
      await f.timer.open(id);
      expect(f.timer.notice).toBe('');
      expect(f.client.submit).toHaveBeenCalledOnce();
      expect(f.client.retry).not.toHaveBeenCalled();
    } finally { f.timer.ngOnDestroy(); }
  });

  it('keeps an interrupted BLE readback distinct from the confirmed write when its owner closes', async () => {
    const f = fixture(), started = deferred(), late = deferred();
    try {
      await f.timer.open(id);
      f.client.submit.mockResolvedValueOnce({ evidence: 'fresh' });
      f.client.snapshot.mockImplementationOnce(async () => {
        started.resolve(); await late.promise;
        return { catalog: { targets: [], capacity: 2 }, table: { revision: 4, records: [] } };
      });
      expect(await f.timer.write({ operation: 'remove', taskId: 7, expectedRevision: 3 })).toBe(true);
      await started.promise;
      expect(f.timer.readbackBusy).toBe(true);
      const owner = f.route.open.mock.results[0].value;
      owner.close(); await owner.closed;
      expect(f.timer.readbackBusy).toBe(false);
      expect(f.timer.ready).toBe(false);
      expect(f.timer.notice).toBe('');
      expect(f.timer.error).toContain('回读失败');
      expect(f.timer.readbackCode).toBe('TASK_BLE_CONNECTION_REQUIRED');
      expect(f.timer.canRefresh).toBe(true);
      await f.timer.refresh();
      late.resolve(); await Promise.resolve();
      expect(f.timer.readbackCode).toBe('');
      expect(f.timer.ready).toBe(true);
      expect(f.timer.revision).toBe(3);
      expect(f.client.submit).toHaveBeenCalledOnce();
      expect(f.client.retry).not.toHaveBeenCalled();
    } finally { late.resolve(); f.timer.ngOnDestroy(); }
  });

  it('keeps a failed reconnect after an editor confirmation in the readback lane', async () => {
    const f = fixture();
    try {
      await saveInEditor(f);
      f.route.ready.mockReturnValueOnce(false);
      await f.timer.open(id);
      expect(f.timer.error).toContain('回读失败');
      expect(f.timer.readbackCode).toBe('TASK_BLE_CAPABILITY_REQUIRED');
      expect(f.timer.notice).toBe('');
      expect(f.client.snapshot).not.toHaveBeenCalled();
      expect(f.client.submit).toHaveBeenCalledOnce();
      await f.timer.refresh();
      expect(f.timer.ready).toBe(true);
      expect(f.client.submit).toHaveBeenCalledOnce();
      expect(f.client.retry).not.toHaveBeenCalled();
    } finally { f.timer.ngOnDestroy(); }
  });

  it('does not publish a live table after the link drops during the final journal read', async () => {
    const f = fixture();
    try {
      f.client.inspect.mockResolvedValueOnce({ held: false }).mockImplementationOnce(async () => {
        f.dropNative();
        return { held: false };
      });
      await f.timer.open(id);
      expect(f.timer.ready).toBe(false);
      expect(f.timer.error).toContain('连接');
      expect(f.route.open).toHaveBeenCalledOnce();
      await f.timer.refresh();
      expect(f.timer.ready).toBe(true);
      expect(f.route.open).toHaveBeenCalledTimes(2);
      expect(f.client.submit).not.toHaveBeenCalled();
    } finally { f.timer.ngOnDestroy(); }
  });

  it('keeps BLE outcome recovery read-only when the original task is held', async () => {
    const f = fixture();
    try {
      await f.timer.open(id, 'create');
      const journal = { held: true, pending: { operation: 'create', requestId: 'ble-original' },
        carrierRecord: { format: 'task-carrier/3' } };
      f.client.submit.mockRejectedValueOnce(Error('TASK_OUTCOME_UNKNOWN'));
      f.client.inspect.mockResolvedValue(journal);
      expect(await f.timer.write({ operation: 'create', expectedRevision: 3, definition: {
        schedule: { kind: 'countdown', durationMillis: 3000 }, enabled: true,
        key: 'power', valueType: 'boolean', value: false,
      } })).toBe(false);
      expect(f.timer.error).toContain('查询不会重新下发原请求');
      expect(f.timer.canRetry).toBe(false);
      expect(await f.timer.retry()).toBe(false);
      expect(f.timer.journal).toEqual(journal);
      expect(f.client.submit).toHaveBeenCalledOnce();
      expect(f.client.retry).not.toHaveBeenCalled();
    } finally { f.timer.ngOnDestroy(); }
  });

  it('uses the current BLE link for reads and the original cloud route for a pending retry', async () => {
    const f = fixture();
    try {
      const journal = { held: false, pending: { operation: 'create', requestId: 'cloud-original' } };
      f.client.inspect.mockResolvedValue(journal);
      f.client.snapshot.mockRejectedValueOnce(Error('TASK_CONNECTION_CHANGED'));
      await f.timer.open(id);
      expect(f.timer.error).toContain('蓝牙连接');
      expect(f.timer.error).not.toContain('云端连接');
      expect(f.client.retry).not.toHaveBeenCalled();
      await f.timer.refresh();
      f.client.retry.mockRejectedValueOnce(Error('TASK_CONNECTION_CHANGED'));
      expect(await f.timer.retry()).toBe(false);
      expect(f.timer.error).toContain('云端连接');
      expect(f.timer.journal).toEqual(journal);
      expect(f.client.retry).toHaveBeenCalledOnce();
      expect(f.client.submit).not.toHaveBeenCalled();
    } finally { f.timer.ngOnDestroy(); }
  });

  it('preserves the Cloud retry warning for a legacy journal on a newly selected BLE route', async () => {
    const f = fixture();
    try {
      const journal = { held: false, pending: { operation: 'create', requestId: 'cloud-original' } };
      f.client.inspect.mockResolvedValue(journal);
      f.client.retry.mockRejectedValueOnce(Error('TASK_OUTCOME_UNKNOWN'));
      await f.timer.open(id);
      expect(f.client.retry).not.toHaveBeenCalled();
      expect(f.timer.canRetry).toBe(true);
      expect(await f.timer.retry()).toBe(false);
      expect(f.timer.error).toContain('恢复原请求可能');
      expect(f.timer.journal).toEqual(journal);
      expect(f.client.retry).toHaveBeenCalledOnce();
      expect(f.client.submit).not.toHaveBeenCalled();
    } finally { f.timer.ngOnDestroy(); }
  });

  it.each(['account', 'session', 'grant', 'device', 'expired'])('does not transfer the editor confirmation after a changed %s', async change => {
    vi.useFakeTimers();
    const f = fixture();
    try {
      await saveInEditor(f);
      const nextId = change === 'device' ? 'ble_BQAAAAAAAAAAAAAAAAAAAA' : id;
      if (change === 'account') f.data.auth.uuid = 'other-owner';
      if (change === 'session') f.data.sessionEpoch++;
      if (change === 'grant') vi.spyOn(f.manifests, 'scope').mockReturnValue({});
      if (change === 'device') {
        Object.assign(f.data.device.dict, { [nextId]: f.device });
        vi.spyOn(f.data, 'getDevice').mockReturnValue(f.device);
      }
      if (change === 'expired') await vi.advanceTimersByTimeAsync(3100);
      await f.timer.open(nextId);
      expect(f.timer.ready).toBe(true);
      expect(f.timer.notice).toBe('');
      expect(f.client.submit).toHaveBeenCalledOnce();
      expect(f.client.retry).not.toHaveBeenCalled();
    } finally { f.timer.ngOnDestroy(); }
  });

  it.each([2999, 3000, 3001])('checks the BLE submission deadline after the final route check at %i ms', async elapsed => {
    const f = fixture();
    let now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    try {
      await f.timer.open(id);
      f.client.submit.mockImplementationOnce(async () => {
        // The carrier completes within budget. The final page-side checks
        // still run before a success notice can be published.
        now = 2998;
        f.route.allowed.mockImplementationOnce(() => { now = elapsed; return true; });
        return { evidence: 'fresh' };
      });
      const accepted = await f.timer.write({ operation: 'remove', taskId: 7, expectedRevision: 3 }, false);
      expect(f.timer.timings.submissionMs).toBe(elapsed);
      expect(accepted).toBe(elapsed < 3000);
      expect(f.timer.notice).toBe(elapsed < 3000 ? '下发成功' : '');
      if (!accepted) {
        expect(f.timer.error).toContain('已收到设备确认');
        expect(f.timer.error).toContain('3 秒');
        expect(f.timer.error).toContain('勿重复下发');
        expect(f.timer.timings.evidence).toBe('fresh');
      }
      expect(f.timer.busy).toBe(false);
      expect(f.timer.canRefresh).toBe(true);
      await f.timer.refresh();
      expect(f.timer.ready).toBe(true);
      expect(f.client.submit).toHaveBeenCalledOnce();
      expect(f.client.retry).not.toHaveBeenCalled();
    } finally { f.timer.ngOnDestroy(); }
  });

  it.each(['table', 'create'] as const)('ignores a late BLE capacity callback after a %s timeout', async view => {
    vi.useFakeTimers();
    const f = fixture(), started = deferred(), late = deferred();
    try {
      const read = view === 'table' ? f.client.snapshot : f.client.creationSnapshot;
      read.mockImplementationOnce(async () => {
        started.resolve(); await late.promise; throw Error('TASK_CONNECTION_CHANGED');
      });
      const opening = f.timer.open(id, view);
      await started.promise;
      const [, signal, observe] = read.mock.calls[0] as unknown as [string, AbortSignal, (n: number) => void];
      observe(4);
      expect(f.timer.capacityText).toContain('设备容量 4 条');
      await vi.advanceTimersByTimeAsync(3000);
      await opening;
      expect(signal.aborted).toBe(true);
      expect(f.timer.error).toContain('3 秒');
      expect(f.timer.capacityText).toBe('容量尚未确认');
      observe(9);
      expect(f.timer.capacityText).toBe('容量尚未确认');
      expect(f.timer.canWrite).toBe(false);
      await f.timer.refresh();
      late.resolve(); await Promise.resolve();
      expect(f.timer.ready).toBe(true);
      expect(f.timer.capacity).toBe(2);
      expect(f.client.submit).not.toHaveBeenCalled();
      expect(f.client.retry).not.toHaveBeenCalled();
    } finally { late.resolve(); f.timer.ngOnDestroy(); }
  });

  it.each(['table', 'create'] as const)('does not publish a %s projection that overran its original read deadline', async view => {
    const f = fixture();
    let now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    try {
      vi.spyOn(f.manifests, 'load').mockImplementationOnce(() => { now += 3001; return undefined; });
      await f.timer.open(id, view);
      expect(f.timer.ready).toBe(false);
      expect(f.timer.error).toContain('3 秒内未收到完整任务列表');
      expect(f.timer.timings.openingReadMs).toBe(3001);
      expect(f.client.submit).not.toHaveBeenCalled();
      expect(f.client.retry).not.toHaveBeenCalled();
      await f.timer.refresh();
      expect(f.timer.ready).toBe(true);
      expect(f.timer.error).toBe('');
    } finally { f.timer.ngOnDestroy(); }
  });

  it('shows first-read preparation as part of the total only for the opening read', async () => {
    const f = fixture();
    let now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    try {
      const inspect = f.client.inspect.getMockImplementation()!;
      f.client.inspect.mockImplementation(async () => { now += 60; return inspect(); });
      const ready = f.radio.ensureReady.getMockImplementation()!;
      f.radio.ensureReady.mockImplementationOnce(async () => { now += 2400; await ready(); });
      const read = f.client.snapshot.getMockImplementation()!;
      f.client.snapshot.mockImplementation(async () => { now += 520; return read(); });
      await f.timer.open(id);
      expect(f.timer.ready).toBe(true);
      expect(f.timer.timingText).toContain('打开至读取结束共 3040 ms');
      expect(f.timer.timingText).toContain('蓝牙连接准备 2400 ms');
      expect(f.timer.timingText).toContain('列表读取 580 ms');
      await f.timer.refresh();
      expect(f.timer.ready).toBe(true);
      expect(f.timer.timingText).toBe('列表读取 580 ms');
      expect(f.route.open).toHaveBeenCalledOnce();
    } finally { f.timer.ngOnDestroy(); }
  });

  it('excludes only the native acquisition on a cold open, not the preceding local credential check', async () => {
    const f = fixture('diy');
    let now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    try {
      f.route.hasCredential.mockImplementationOnce(async () => { now += 700; return true; });
      const ready = f.radio.ensureReady.getMockImplementation()!;
      f.radio.ensureReady.mockImplementationOnce(async () => { now += 4100; await ready(); });
      const read = f.client.snapshot.getMockImplementation()!;
      f.client.snapshot.mockImplementationOnce(async () => { now += 2301; return read(); });
      await f.timer.open(id);
      expect(f.timer.ready).toBe(false); expect(f.timer.timings.openingReadMs).toBe(7101);
      expect(f.timer.error).toContain('3 秒');
    } finally { f.timer.ngOnDestroy(); }
  });

  it('never treats a ready connection held by another view as private task authority', async () => {
    const f = fixture('diy');
    const retained = f.ui.openTaskDirectConnection(id, new AbortController().signal);
    try {
      await retained.ready;
      f.route.ready.mockReturnValueOnce(false);
      await f.timer.open(id);
      expect(f.route.connected).toHaveLastReturnedWith(true);
      expect(f.route.hasCredential).toHaveBeenCalledOnce();
      expect(f.timer.error).toContain('定时任务权限'); expect(f.timer.canWrite).toBe(false);
      expect(f.client.snapshot).not.toHaveBeenCalled(); expect(retained.signal.aborted).toBe(false);
    } finally { f.timer.ngOnDestroy(); retained.close(); await retained.closed; }
  });

  it('times the native acquisition separately and preserves the three-second task read limit', async () => {
    vi.useFakeTimers();
    const f = fixture(), started = deferred(), native = deferred();
    const normal = f.radio.ensureReady.getMockImplementation()!;
    f.radio.ensureReady.mockImplementationOnce(async () => { started.resolve(); await native.promise; await normal(); });
    f.client.snapshot.mockImplementationOnce(() => new Promise(() => {}));
    const work = f.timer.open(id);
    await started.promise;
    await vi.advanceTimersByTimeAsync(4100);
    expect(f.client.snapshot).not.toHaveBeenCalled();
    native.resolve();
    await vi.advanceTimersByTimeAsync(2999);
    expect(f.client.snapshot).toHaveBeenCalledOnce();
    expect(f.timer.busy).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    await work;
    expect(f.timer.ready).toBe(false);
    expect(f.timer.timingText).toContain('蓝牙连接准备 4100 ms');
    expect(f.timer.timingText).toContain('打开至读取结束共 7100 ms');
    expect(f.timer.timings.refreshMs).toBe(3000);
    f.timer.ngOnDestroy();
  });
});
