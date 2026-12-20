import '@angular/compiler';
import { BehaviorSubject, Subject } from 'rxjs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DeviceTimerPage } from './device-timer.page';
import { TimingEditPage } from './timing-edit/timing-edit';
import { TaskStatusComponent } from './task-status.component';
import { TimerService } from './timer.service';
import { clientTimings } from '../../../core/device-v2/client-timings';
import type { TaskRecord } from '../../../core/device-v2/tasks/contract';

type StatusAction = 'initialize' | 'synchronize' | 'retry';
type Action = 'enable' | 'start' | 'remove' | StatusAction;
type Carrier = 'ble-typed-v3' | 'cloud-v1';
type Button = { role?: string; handler?: () => unknown };
const id = 'device_confirmation';
const record: TaskRecord = { taskId: 7, definitionRevision: 2, consumedUtcMillis: 0,
  startSequence: 0, progress: 0, definition: { enabled: true, key: 'power', valueType: 'boolean',
    value: true, schedule: { kind: 'countdown', durationMillis: 3000 } } };

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
const delay = (milliseconds: number) => new Promise<void>(done => setTimeout(done, milliseconds));

// Real pages -> real TimerService -> controlled task-client I/O. The alert
// reproduces Ionic's button-handler -> awaited exit -> onDidDismiss ordering.
// No direct mutation of Timer private state or independent deadline policy.
async function confirmationFixture(action: Action, carrier: Carrier, workMs = 0, originalCarrier = carrier) {
  const data = { auth: { uuid: 'owner' }, sessionEpoch: 1, authDataChanged: new Subject<void>(),
    device: { dict: { [id]: { deviceType: 'diy', cloudEnabled: true,
      config: { mode: 'bbp2', disabled: false, isShared: false } } } } };
  const pending = { operation: 'start', requestId: 'original', expectedRevision: 2, taskId: 7 };
  const journal = action === 'retry' || action === 'synchronize' ? {
    held: false, pending, ...(originalCarrier === 'ble-typed-v3'
      ? { carrierRecord: { format: 'task-carrier/3', carrier: originalCarrier, pending } } : {}),
  } : { held: false };
  const submissions: Array<{ at: number; deadline?: number; signal: AbortSignal }> = [];
  const send = async (signal: AbortSignal, dispatch?: () => void, deadline?: number) => {
    submissions.push({ at: performance.now(), deadline, signal });
    dispatch?.();
    await delay(workMs);
    return { evidence: 'fresh' };
  };
  const client = {
    carrierFor: () => carrier,
    inspect: vi.fn(async () => structuredClone(journal)),
    snapshot: vi.fn(async () => ({ catalog: { capacity: 4, targets: [{ key: 'power', valueType: 'boolean' }] },
      table: { revision: 2, records: structuredClone([record]) } })),
    submit: vi.fn(async (_id: string, _intent: unknown, signal: AbortSignal,
      dispatch?: () => void, _timing?: unknown, deadline?: number) => send(signal, dispatch, deadline)),
    synchronizeAuthority: vi.fn(async (_id: string, _journal: unknown, signal: AbortSignal,
      dispatch?: () => void, _timing?: unknown, deadline?: number) => send(signal, dispatch, deadline)),
    retry: vi.fn(async (_id: string, signal: AbortSignal, dispatch?: () => void,
      _timing?: unknown, deadline?: number, _journal?: unknown) => send(signal, dispatch, deadline)),
  };
  if (action === 'initialize' || action === 'synchronize')
    client.snapshot.mockRejectedValueOnce(new Error('TASK_AUTHORITY_REQUIRED'));
  const timer = new TimerService(client as any, data as any, { load: () => undefined } as any,
    { active: new BehaviorSubject(true) } as any);
  const presented = deferred<void>(), dismissed = deferred<{ role: string }>();
  let buttons: Button[] = [];
  const alerts = { create: vi.fn(async (options: { buttons: Button[] }) => {
    buttons = options.buttons;
    return { present: async () => { presented.resolve(); }, onDidDismiss: () => dismissed.promise };
  }) };
  const route = { snapshot: { paramMap: { get: (name: string) => name === 'id' ? id : 'task-7' } } };
  const nav = { navigateBack: vi.fn(async () => true) };
  const editor = new TimingEditPage(timer, route as any, nav as any, alerts as any);
  const list = new DeviceTimerPage(timer, route as any, {} as any, alerts as any);
  const status = new TaskStatusComponent(alerts as any);
  status.timer = timer;
  if (action === 'remove') await editor.ionViewWillEnter();
  else await timer.open(id);
  let completed: Promise<void>;
  if (action === 'initialize' || action === 'synchronize') {
    expect(timer.canInitialize).toBe(true);
    completed = status.initialize();
  } else if (action === 'retry') {
    // The template offers retry only for cloud journals. Calling the public
    // handler for a BLE journal here probes the boundary, not a visible action.
    expect(timer.canRetry).toBe(true);
    completed = status.retry();
  } else {
    expect(timer.canWrite).toBe(true);
    completed = action === 'remove' ? editor.deleteTask() : list.change(timer.records[0], action);
  }
  await presented.promise;
  return { timer, client, data, submissions, completed, nav, journal,
    async select(role: 'confirm' | 'cancel', exitMs: number) {
      const button = buttons.find(candidate => candidate.role === role);
      if (!button) throw Error('CONFIRMATION_BUTTON_MISSING');
      // Old production has no handler: keep that valid for the same-fixture
      // counterfactual, whose assertions must expose the missing budget.
      await button.handler?.();
      setTimeout(() => dismissed.resolve({ role }), exitMs);
    },
    dispose: () => timer.ngOnDestroy() };
}

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

function clock() {
  vi.useFakeTimers();
  const origin = Date.now();
  vi.spyOn(performance, 'now').mockImplementation(() => Date.now() - origin);
}

describe('Timer final confirmation owns the BLE submission budget', () => {
  for (const action of ['initialize', 'synchronize', 'retry'] as const) {
    it(`${action}: starts at the final BLE confirmation, never at first opening or exit`, async () => {
      clock();
      const f = await confirmationFixture(action, 'ble-typed-v3', 100);
      try {
        await vi.advanceTimersByTimeAsync(4500);
        await f.select('confirm', 200);
        await vi.advanceTimersByTimeAsync(199);
        expect(f.submissions).toHaveLength(0);
        await vi.advanceTimersByTimeAsync(101);
        await f.completed;
        expect(f.submissions).toHaveLength(1);
        expect(f.submissions[0]).toMatchObject({ at: 4700, deadline: 7500 });
        expect(f.timer.timings.submissionMs).toBe(300);
        if (action === 'retry') expect(f.client.retry.mock.calls[0][5]).toEqual(f.journal);
        else if (action === 'synchronize') expect(f.client.synchronizeAuthority.mock.calls[0][1]).toEqual(f.journal);
        else expect(f.client.submit.mock.calls[0][1]).toEqual({ operation: 'initialize' });
      } finally { f.dispose(); }
    });

    it(`${action}: never dispatches after the BLE budget is consumed during dismissal`, async () => {
      clock();
      const f = await confirmationFixture(action, 'ble-typed-v3');
      try {
        await f.select('confirm', 3000);
        await vi.advanceTimersByTimeAsync(3001);
        await f.completed;
        expect(f.submissions).toHaveLength(0);
        expect(f.timer.error).toContain('3 秒');
        expect(f.timer.journal).toEqual(f.journal);
      } finally { f.dispose(); }
    });

    it(`${action}: keeps the cloud clock after a long exit even for an old cloud intent on a BLE view`, async () => {
      clock();
      const f = await confirmationFixture(action, action === 'initialize' ? 'cloud-v1' : 'ble-typed-v3', 100, 'cloud-v1');
      try {
        await f.select('confirm', 3100);
        await vi.advanceTimersByTimeAsync(3200);
        await f.completed;
        expect(f.submissions).toHaveLength(1);
        expect(f.submissions[0]).toMatchObject({ at: 3100, deadline: 6100 });
        expect(f.timer.timings.submissionMs).toBe(100);
        expect(f.timer.timings.bleDispatch).toBe(false);
      } finally { f.dispose(); }
    });

    it(`${action}: cannot transfer a confirmation to a new account during dismissal`, async () => {
      clock();
      const f = await confirmationFixture(action, 'ble-typed-v3');
      try {
        await f.select('confirm', 200);
        f.data.auth.uuid = 'new-owner'; f.data.sessionEpoch++;
        f.data.authDataChanged.next();
        await vi.advanceTimersByTimeAsync(300);
        await f.completed;
        expect(f.submissions).toHaveLength(0);
      } finally { f.dispose(); }
    });
  }

  for (const action of ['synchronize', 'retry'] as const) {
    it(`${action}: an expired original BLE request cannot start recovery on a cloud view`, async () => {
      clock();
      const f = await confirmationFixture(action, 'cloud-v1', 0, 'ble-typed-v3');
      try {
        await f.select('confirm', 3100);
        await vi.advanceTimersByTimeAsync(3200);
        await f.completed;
        expect(f.submissions).toHaveLength(0);
        expect(f.timer.error).toContain('3 秒');
        expect(f.timer.journal).toEqual(f.journal);
      } finally { f.dispose(); }
    });
  }

  for (const action of ['enable', 'start', 'remove'] as const) {
    it(`${action}: excludes user thinking, waits for exit, and deducts its actual 200ms delay`, async () => {
      clock();
      const f = await confirmationFixture(action, 'ble-typed-v3', 100);
      try {
        await vi.advanceTimersByTimeAsync(4500); // The user has not confirmed.
        expect(f.client.submit).not.toHaveBeenCalled();
        const confirmedAt = performance.now();
        await f.select('confirm', 200);
        await vi.advanceTimersByTimeAsync(199);
        expect(f.client.submit).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(101);
        await f.completed;
        expect(f.client.submit).toHaveBeenCalledOnce();
        expect(f.submissions[0].at).toBe(confirmedAt + 200);
        expect(f.submissions[0].deadline).toBe(confirmedAt + 3000);
        expect(f.timer.timings.submissionMs).toBe(300);
        expect(clientTimings.read('timer').records.filter(r => r.operation === action).at(-1)).toMatchObject({
          outcome: 'success', elapsedMs: 300, phases: { submissionMs: 300, dispatchWaitMs: 200, confirmationMs: 100 },
        });
        expect(f.timer.notice).toBe('下发成功');
      } finally { f.dispose(); }
    });

    it(`${action}: cannot confirm at 3090ms by restarting the clock after the exit animation`, async () => {
      clock();
      const f = await confirmationFixture(action, 'ble-typed-v3', 2890);
      try {
        await f.select('confirm', 200);
        await vi.advanceTimersByTimeAsync(3300);
        await f.completed;
        expect(f.client.submit).toHaveBeenCalledOnce();
        expect(f.submissions[0].deadline).toBe(3000);
        expect(f.submissions[0].signal.aborted).toBe(true);
        expect(clientTimings.read('timer').records.filter(r => r.operation === action).at(-1)).toMatchObject({
          outcome: 'failure', elapsedMs: 3000, phases: { submissionMs: 3000, dispatchWaitMs: 200, confirmationMs: null },
        });
        expect(f.timer.notice).toBe('');
        expect(f.timer.error).toContain('3 秒');
        expect(f.nav.navigateBack).not.toHaveBeenCalled();
      } finally { f.dispose(); }
    });

    it(`${action}: sends nothing when exit has consumed the whole BLE budget`, async () => {
      clock();
      const f = await confirmationFixture(action, 'ble-typed-v3');
      try {
        await f.select('confirm', 3100);
        await vi.advanceTimersByTimeAsync(3200);
        await f.completed;
        expect(f.client.submit).not.toHaveBeenCalled();
        expect(f.timer.notice).toBe('');
        expect(f.timer.error).toContain('3 秒');
        expect(f.nav.navigateBack).not.toHaveBeenCalled();
      } finally { f.dispose(); }
    });

    it(`${action}: cancellation after a delayed dismissal never submits`, async () => {
      clock();
      const f = await confirmationFixture(action, 'ble-typed-v3');
      try {
        await f.select('cancel', 3100);
        await vi.advanceTimersByTimeAsync(3200);
        await f.completed;
        expect(f.client.submit).not.toHaveBeenCalled();
        expect(f.timer.timings.submissionMs).toBeNull();
        expect(f.nav.navigateBack).not.toHaveBeenCalled();
      } finally { f.dispose(); }
    });

    it(`${action}: preserves the cloud budget starting after dismissal`, async () => {
      clock();
      const f = await confirmationFixture(action, 'cloud-v1', 100);
      try {
        await f.select('confirm', 3100);
        await vi.advanceTimersByTimeAsync(3200);
        await f.completed;
        expect(f.client.submit).toHaveBeenCalledOnce();
        expect(f.submissions[0]).toMatchObject({ at: 3100, deadline: 6100 });
        expect(f.timer.timings.submissionMs).toBe(100);
        expect(clientTimings.read('timer').records.filter(r => r.operation === action).at(-1)).toMatchObject({
          outcome: 'success', elapsedMs: 100, phases: { submissionMs: 100, dispatchWaitMs: 0, confirmationMs: 100 },
        });
        expect(f.timer.notice).toBe('下发成功');
      } finally { f.dispose(); }
    });

    it(`${action}: keeps the original account/generation fence during exit`, async () => {
      clock();
      const f = await confirmationFixture(action, 'ble-typed-v3');
      try {
        await f.select('confirm', 200);
        f.data.auth.uuid = 'different-owner'; f.data.sessionEpoch++;
        f.data.authDataChanged.next();
        await vi.advanceTimersByTimeAsync(300);
        await f.completed;
        expect(f.client.submit).not.toHaveBeenCalled();
        expect(f.nav.navigateBack).not.toHaveBeenCalled();
      } finally { f.dispose(); }
    });
  }
});
