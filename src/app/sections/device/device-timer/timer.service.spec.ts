import '@angular/compiler';
import { Component, Input, ɵresolveComponentResources as resolveResources } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { AlertController } from '@ionic/angular/standalone';
import { BehaviorSubject, Subject } from 'rxjs';
import { API } from '../../../configs/api.config';
import { DeviceTaskClient, TaskApi } from '../../../core/device-v2/tasks/client';
import { TaskRecord, TaskRequest, TaskResponse } from '../../../core/device-v2/tasks/contract';
import { base64UrlEncode } from '../../../core/device-v2/base64url';
import { TimerService } from './timer.service';
import { GatewayHttpError } from '../../../core/model/response.model';
import { taskEntryState } from './device-timer.models';
import { TaskStatusComponent } from './task-status.component';
import { clientTimings } from '../../../core/device-v2/client-timings';

const id = 'device_task';
@Component({ selector: 'task-view-child', template: '{{ timer.pending?.operation }} {{ timer.error }}' })
class TaskViewChild { @Input({ required: true }) timer!: TimerService; }
@Component({ imports: [TaskViewChild], template: '{{ timer.deviceName }} {{ timer.ready }} {{ timer.records.length }} <task-view-child [timer]="timer" />' })
class TaskViewProbe { timer!: TimerService; }
function fixture({ capacity = 4, targetCount = 1 } = {}) {
  const data = { auth: { uuid: 'owner' }, sessionEpoch: 1, authDataChanged: new Subject<void>(), deviceDataLoader: new BehaviorSubject(false),
    device: { dict: { [id]: { config: { mode: 'bbp2', customName: 'test' } } } } };
  const records: TaskRecord[] = [];
  let revision = 0, initialized = true, serial = 1;
  const storage = new Map<string, string>();
  const execute = vi.fn<TaskApi['execute']>(async (_, request) => {
    const result: TaskResponse = { contract: 'device-tasks/1', logicalDeviceId: id, requestId: request.requestId,
      state: 'verified', evidence: 'fresh', result: null };
    if (request.operation === 'initialize') { initialized = true; result.result = { kind: 'authority', tableRevision: revision, count: records.length }; }
    else if (!initialized) throw new GatewayHttpError({ code: 'TASK_SCOPE_REQUIRED', httpStatus: 409, message: 'Task request failed' });
    else if (request.operation === 'catalog') {
      const meta = { capacity, total: targetCount, fingerprint: base64UrlEncode(new Uint8Array(32).fill(8)), tableRevision: revision, count: records.length };
      result.result = request.index === null ? { kind: 'catalog', ...meta }
        : { kind: 'target', ...meta, index: request.index, key: 'power', valueType: 'boolean' };
    } else if (request.operation === 'read') {
      result.result = request.index === null ? { kind: 'metadata', tableRevision: revision, count: records.length }
        : { kind: 'record', tableRevision: revision, count: records.length, index: request.index, record: records[request.index] };
    } else {
      revision++;
      if (request.operation === 'create') records.push({ taskId: 7, definitionRevision: revision,
        consumedUtcMillis: 0, progress: 0, startSequence: 0, definition: request.definition });
      result.result = { kind: 'mutation', tableRevision: revision, count: records.length,
        taskId: request.operation === 'create' ? 7 : request.taskId, replayed: false };
    }
    return result;
  });
  const client = new DeviceTaskClient({ execute }, {
    getItem: key => storage.get(key) ?? null, setItem: (key, value) => { storage.set(key, value); },
    removeItem: key => { storage.delete(key); },
  }, () => ({ authority: API.BASE_URL, accountId: data.auth.uuid, sessionEpoch: data.sessionEpoch }),
  () => new Uint8Array(16).fill(serial++));
  const manifests = { load: vi.fn(() => undefined) };
  const visibility = { active: new BehaviorSubject(true) };
  const page = () => new TimerService(client, data as any, manifests as any, visibility as any);
  return { data, records, storage, execute, client, page, manifests, visibility,
    setInitialized: (v: boolean) => { initialized = v; }, setRevision: (v: number) => { revision = v; } };
}
const definition = { schedule: { kind: 'countdown' as const, durationMillis: 3000 }, enabled: true,
  key: 'power', valueType: 'boolean' as const, value: false };

describe('V2 task page lifecycle and original intent', () => {
  it('gates expiry review on the original BLE initialization without a fresh table or a second submission', async () => {
    const f = fixture(), page = f.page();
    await page.open(id);
    const pending = { operation: 'initialize', requestId: 'original' };
    const journal = { held: true, pending, carrierRecord: {
      checkpoints: { pending: { phase: 'prepared', operationClass: 1, resultDigest: null } }
    } } as any;
    (page as any).journal = journal;
    Object.assign(f.data.device.dict[id], { deviceType: 'diy', cloudEnabled: true });
    Object.assign(f.data.device.dict[id].config, { disabled: false, isShared: false });
    (page as any).displayedCarrier.set('ble-typed-v3');
    (page as any).lastCode = 'TASK_SCOPE_REQUIRED';
    page.ready = false;
    f.execute.mockClear();
    const checked = vi.spyOn(f.client, 'checkExpiredAuthority').mockResolvedValue(true);
    const released = vi.spyOn(f.client, 'releaseExpiredAuthority').mockResolvedValue({ held: false });
    const refresh = vi.spyOn(page, 'refresh').mockResolvedValue(undefined);
    expect(page.canInitialize).toBe(false);
    expect(page.canReviewPending).toBe(false);
    expect(page.canCheckAuthority).toBe(true);
    expect(await page.checkAuthority(journal)).toBe(true);
    expect(checked.mock.calls[0][1]).toBe(journal);
    await expect(page.releaseAuthority({ ...journal }, true)).rejects.toThrow('TASK_JOURNAL_CHANGED');
    expect(released).not.toHaveBeenCalled();
    journal.carrierRecord.checkpoints.pending.phase = 'issued';
    expect(page.canCheckAuthority).toBe(false);
    journal.carrierRecord.checkpoints.pending.phase = 'prepared';
    await page.releaseAuthority(journal, true);
    expect(released.mock.calls[0][1]).toBe(journal);
    expect(page.pending).toBeUndefined();
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(f.execute).not.toHaveBeenCalled();
    page.ngOnDestroy();
  });

  function populate(f: ReturnType<typeof fixture>, count: number) {
    f.setRevision(count + 3);
    for (let i = 0; i < count; i++) f.records.push({ taskId: i + 1, definitionRevision: 1,
      consumedUtcMillis: 0, startSequence: 0, progress: 0, definition });
  }
  it('opens a warm new form in one authenticated exchange and leaves the normal table fresh', async () => {
    const f = fixture(), list = f.page(), form = f.page();
    populate(f, 3);
    await list.open(id);
    expect(list.records).toHaveLength(3);
    f.execute.mockClear();
    await form.open(id, 'create');
    expect(form.capacityText).toBe('已用 3 / 4 条');
    expect(form.records).toEqual([]);
    expect(form.canCreate).toBe(true);
    expect(form.revision).toBe(6);
    expect(form.canReviewPending).toBe(false);
    expect(f.execute.mock.calls.map(([, r]) => r.operation)).toEqual(['catalog']);
    expect(clientTimings.read('timer').records.at(-1)?.evidence).toBe('fresh');
    expect(await form.write({ operation: 'remove', expectedRevision: 6, taskId: 1 })).toBe(false);
    f.execute.mockClear();
    await list.refresh();
    expect(f.execute.mock.calls.map(([, r]) => r.operation)).toEqual(['catalog', 'read', 'read', 'read']);
    expect(list.records).toHaveLength(3);
    form.ngOnDestroy(); list.ngOnDestroy();
  });
  it('uses the fresh occupied count to block creation even with no row requests', async () => {
    const f = fixture(), form = f.page();
    populate(f, 4);
    await form.open(id, 'create');
    expect(form.capacityText).toBe('已用 4 / 4 条');
    expect(form.canCreate).toBe(false);
    expect(f.execute.mock.calls.map(([, r]) => r.operation)).toEqual(['catalog', 'catalog']);
    expect(await form.write({ operation: 'create', expectedRevision: 7, definition })).toBe(false);
    expect(f.storage.size).toBe(0);
    form.ngOnDestroy();
  });
  it('reads every row and preserves a pending write that appears during the new-form query', async () => {
    const f = fixture(), form = f.page();
    populate(f, 2);
    const pending = { operation: 'create', expectedRevision: 5, definition, contract: 'device-tasks/1',
      requestId: base64UrlEncode(new Uint8Array(16).fill(65)) };
    const inspect = f.client.inspect.bind(f.client);
    vi.spyOn(f.client, 'inspect').mockImplementationOnce(inspect).mockImplementationOnce(async () => ({ held: false, pending } as any))
      .mockResolvedValueOnce({ held: false, pending } as any);
    await form.open(id, 'create');
    expect(form.pending).toEqual(pending);
    expect(form.records).toHaveLength(2);
    expect(form.canCreate).toBe(false);
    expect(form.canReviewPending).toBe(true);
    expect(f.execute.mock.calls.map(([, r]) => r.operation)).toEqual(['catalog', 'catalog', 'read', 'read']);
    form.ngOnDestroy();
  });
  it('does not enable a reopened form after session changes during a metadata-only read', async () => {
    const f = fixture(), form = f.page(), execute = f.execute.getMockImplementation()!;
    f.execute.mockImplementationOnce(async (...args) => {
      const response = await execute(...args);
      f.data.sessionEpoch++;
      return response;
    });
    await form.open(id, 'create');
    expect(form.ready).toBe(false);
    expect(form.canCreate).toBe(false);
    expect(f.execute).toHaveBeenCalledTimes(1);
    form.ngOnDestroy();
  });
  it('measures open bootstrap and journal preparation separately from the subsequent refresh', async () => {
    const f = fixture(), boot = { authRestoreCompleted: new BehaviorSubject(false), initCompleted: new BehaviorSubject(false) };
    Object.assign(f.data, boot);
    const page = f.page(); let now = 100, finish!: () => void;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
    const inspect = vi.spyOn(f.client, 'inspect').mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve({ held: false }); }));
    const snapshot = f.client.snapshot.bind(f.client);
    vi.spyOn(f.client, 'snapshot').mockImplementationOnce((...args) => { now = 900; return snapshot(...args); });
    try {
      const task = page.open(id);
      expect(f.execute).not.toHaveBeenCalled(); expect(inspect).not.toHaveBeenCalled();
      now = 140; boot.authRestoreCompleted.next(true); boot.initCompleted.next(true);
      await vi.waitFor(() => expect(inspect).toHaveBeenCalledOnce());
      expect(clientTimings.read('timer').records.at(-1)).toMatchObject({ operation: 'open', outcome: 'running', phases: { bootstrapMs: 40 } });
      expect(page.clientTimingText).toContain('启动等待 40 ms');
      expect(f.execute).not.toHaveBeenCalled();
      now = 170; finish(); await task;
      const records = clientTimings.read('timer').records;
      expect(records.at(-2)).toMatchObject({ operation: 'open', outcome: 'success', evidence: 'none', elapsedMs: 70,
        physicalExecution: 'unobserved', phases: { bootstrapMs: 40, journalMs: 30, openMs: 70, refreshMs: null } });
      expect(records.at(-1)).toMatchObject({ operation: 'refresh', outcome: 'success', phases: { refreshMs: 730, openMs: null } });
      expect(f.execute).toHaveBeenCalledTimes(2);
    } finally { clock.mockRestore(); page.ngOnDestroy(); }
  });
  it.each(['bootstrap', 'journal'] as const)('records open cancellation during %s without a refresh or late overwrite', async stage => {
    const f = fixture(), boot = { authRestoreCompleted: new BehaviorSubject(false), initCompleted: new BehaviorSubject(false) };
    if (stage === 'bootstrap') Object.assign(f.data, boot);
    let finish!: () => void, now = 100;
    const inspect = vi.spyOn(f.client, 'inspect').mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve({ held: false }); }));
    const page = f.page(), clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
    try {
      const task = page.open(id); now = 160; page.close();
      const record = clientTimings.read('timer').records.at(-1)!;
      expect(record).toMatchObject({ operation: 'open', outcome: 'cancelled', evidence: 'none', elapsedMs: 60,
        phases: { openMs: 60, bootstrapMs: stage === 'bootstrap' ? 60 : 0, journalMs: stage === 'journal' ? 60 : null } });
      if (stage === 'journal') finish();
      boot.authRestoreCompleted.next(true); boot.initCompleted.next(true); await task;
      expect(clientTimings.read('timer').records.at(-1)).toEqual(record);
      expect(f.execute).not.toHaveBeenCalled();
      expect(inspect).toHaveBeenCalledTimes(stage === 'journal' ? 1 : 0);
    } finally { clock.mockRestore(); page.ngOnDestroy(); }
  });
  it.each(['bootstrap', 'journal'] as const)('records open failure during %s without leaking error data or making requests', async stage => {
    const f = fixture(), boot = { authRestoreCompleted: new BehaviorSubject(false), initCompleted: new BehaviorSubject(false) };
    const loadError = new BehaviorSubject(false);
    if (stage === 'bootstrap') Object.assign(f.data, boot, { deviceLoadError: loadError });
    let fail!: (reason: Error) => void, now = 100;
    const inspect = vi.spyOn(f.client, 'inspect').mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; }));
    const page = f.page(), clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
    try {
      const task = page.open(id); now = 180;
      if (stage === 'bootstrap') loadError.next(true);
      else fail(Error('private-journal-body-token'));
      await task;
      expect(clientTimings.read('timer').records.at(-1)).toMatchObject({ operation: 'open', outcome: 'failure', evidence: 'none',
        phases: { openMs: 80, bootstrapMs: stage === 'bootstrap' ? 80 : 0, journalMs: stage === 'journal' ? 80 : null } });
      expect(page.timingJson).not.toMatch(/private-bootstrap|private-journal/);
      expect(f.execute).not.toHaveBeenCalled();
    } finally { clock.mockRestore(); page.ngOnDestroy(); }
  });
  it('retains verified management evidence after leaving without another journal inspection', async () => {
    const f = fixture(), page = f.page(); await page.open(id);
    const inspect = vi.spyOn(f.client, 'inspect');
    expect(await page.write({ operation: 'create', expectedRevision: 0, definition }, false)).toBe(true);
    const record = clientTimings.read('timer').records.at(-1)!;
    expect(record).toMatchObject({ outcome: 'success', evidence: 'fresh', physicalExecution: 'unobserved' });
    expect(inspect).not.toHaveBeenCalled();
    page.close();
    expect(clientTimings.read('timer').records.at(-1)).toEqual(record);
    page.ngOnDestroy();
  });
  it('records failed writes and cancelled reads without logging errors or adding requests', async () => {
    const f = fixture(), page = f.page(); await page.open(id);
    const after = clientTimings.read().records.at(-1)?.id ?? 0;
    const calls = f.execute.mock.calls.length;
    f.execute.mockRejectedValueOnce(Error('private-body-key-token'));
    expect(await page.write({ operation: 'create', expectedRevision: 0, definition }, false)).toBe(false);
    expect(f.execute).toHaveBeenCalledTimes(calls + 1);
    const records = () => clientTimings.read('timer').records.filter(r => r.id > after);
    expect(records()[0]).toMatchObject({ operation: 'create', outcome: 'failure', evidence: 'none',
      physicalExecution: 'unobserved', phases: { confirmationMs: null } });
    let finish!: (value: any) => void;
    vi.spyOn(f.client, 'snapshot').mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const refresh = page.refresh(); page.close();
    expect(records().at(-1)).toMatchObject({ operation: 'refresh', outcome: 'cancelled' });
    finish({ catalog: {}, table: {} }); await refresh;
    expect(records().at(-1)!.outcome).toBe('cancelled');
    expect(page.timingJson).not.toContain('private-body-key-token');
    expect(f.execute).toHaveBeenCalledTimes(calls + 1);
    page.ngOnDestroy();
  });
  it('records mutation cancellation immediately on backgrounding and ignores a late result', async () => {
    const f = fixture(), page = f.page(); await page.open(id);
    let finish!: (value: TaskResponse) => void;
    vi.spyOn(f.client, 'submit').mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const task = page.write({ operation: 'create', expectedRevision: 0, definition }, false);
    f.visibility.active.next(false);
    const record = clientTimings.read('timer').records.at(-1)!;
    expect(record).toMatchObject({ operation: 'create', outcome: 'cancelled', evidence: 'none', phases: { confirmationMs: null } });
    finish({ contract: 'device-tasks/1', logicalDeviceId: id, requestId: 'private-id', state: 'verified', evidence: 'fresh', result: null });
    expect(await task).toBe(false);
    expect(clientTimings.read('timer').records.at(-1)).toEqual(record);
    page.ngOnDestroy();
  });
  it('waits for cold account restoration and inventory before the first read', async () => {
    const f = fixture();
    const boot = { authRestoreCompleted: new BehaviorSubject(false), initCompleted: new BehaviorSubject(false) };
    Object.assign(f.data, boot, { auth: null });
    const page = f.page(), pending = page.open(id);
    await Promise.resolve(); expect(page.busy).toBe(true); expect(page.error).toBe('');
    expect(f.execute).not.toHaveBeenCalled();
    f.data.auth = { uuid: 'owner' }; f.data.sessionEpoch++; f.data.authDataChanged.next();
    boot.authRestoreCompleted.next(true); await Promise.resolve();
    expect(f.execute).not.toHaveBeenCalled();
    boot.initCompleted.next(true); await pending;
    expect(page.ready).toBe(true); expect(page.error).toBe('');
    page.ngOnDestroy();
  });
  it('does not query after leaving a cold page while restoration is pending', async () => {
    const f = fixture(), boot = { authRestoreCompleted: new BehaviorSubject(false), initCompleted: new BehaviorSubject(false) };
    Object.assign(f.data, boot, { auth: null });
    const page = f.page(), pending = page.open(id); page.close(); await pending;
    f.data.auth = { uuid: 'owner' }; f.data.sessionEpoch++; f.data.authDataChanged.next();
    boot.authRestoreCompleted.next(true); boot.initCompleted.next(true); await Promise.resolve();
    expect(f.execute).not.toHaveBeenCalled(); expect(page.ready).toBe(false); expect(page.busy).toBe(false);
    page.ngOnDestroy();
  });
  it('feedback: HTTP start is not success; verified submission releases busy while readback fails separately', async () => {
    const f = fixture(), page = f.page(); await page.open(id);
    const execute = f.execute.getMockImplementation()!;
    let finish!: () => void, failRead!: (e: Error) => void;
    f.execute.mockImplementation((device, request, signal, onDispatch) => {
      if (request.operation === 'create') { onDispatch?.(); return new Promise(resolve => { finish = () => { void execute(device, request, signal).then(resolve); }; }); }
      return new Promise((_, reject) => { failRead = reject; });
    });
    try {
      const work = page.write({ operation: 'create', expectedRevision: 0, definition });
      await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
      expect(page.notice).toBe(''); expect(page.busy).toBe(true);
      finish(); expect(await work).toBe(true);
      expect(page.busy).toBe(false); expect(page.notice).toBe('下发成功');
      await vi.waitFor(() => expect(failRead).toBeTypeOf('function'));
      expect(page.readbackBusy).toBe(true); expect(page.canWrite).toBe(false);
      failRead(new Error('TASK_DEVICE_OFFLINE'));
      await vi.waitFor(() => expect(page.readbackBusy).toBe(false));
      expect(page.error).toContain('回读失败'); expect(page.notice).toBe('');
      expect(page.readbackCode).toBe('TASK_DEVICE_OFFLINE'); expect(page.pending).toBeUndefined();
      expect(f.execute.mock.calls.filter(([, r]) => r.operation === 'create')).toHaveLength(1);
    } finally { page.ngOnDestroy(); }
  });
  it('row13: ignores repeated refresh during readback without duplicate queries or TASK_BUSY', async () => {
    const f = fixture(), page = f.page(); await page.open(id);
    const execute = f.execute.getMockImplementation()!; let rejectOld!: (e: Error) => void;
    f.execute.mockImplementation((device, request, signal, onDispatch) => request.operation === 'create'
      ? execute(device, request, signal, onDispatch) : new Promise((_, reject) => { rejectOld = reject; }));
    try {
      await page.write({ operation: 'create', expectedRevision: 0, definition });
      await vi.waitFor(() => expect(rejectOld).toBeTypeOf('function'));
      const calls = f.execute.mock.calls.length;
      await page.refresh();
      expect(f.execute).toHaveBeenCalledTimes(calls);
      expect(page.error).toBe(''); expect(page.readbackBusy).toBe(true);
      rejectOld(new Error('TASK_DEVICE_OFFLINE'));
      await vi.waitFor(() => expect(page.readbackBusy).toBe(false));
      expect(page.error).toContain('回读失败'); expect(page.readbackCode).toBe('TASK_DEVICE_OFFLINE');
      expect(page.busy).toBe(false);
      f.execute.mockImplementation(execute); await page.refresh();
      expect(page.ready).toBe(true); expect(page.records).toHaveLength(1);
      expect(f.execute.mock.calls.filter(([, r]) => r.operation === 'create')).toHaveLength(1);
    } finally { page.ngOnDestroy(); }
  });
  it.each([2999, 3000, 3001])('row13: checks the original deadline when the real snapshot completes after %i ms', async elapsed => {
    const f = fixture(), page = f.page(); await page.open(id);
    const execute = f.execute.getMockImplementation()!; let now = 1000, observed!: AbortSignal;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
    try {
      f.execute.mockClear();
      f.execute.mockImplementation(async (device, request, signal, dispatch) => {
        observed = signal; const result = await execute(device, request, signal, dispatch);
        now = 1000 + elapsed; return result;
      });
      // Advance only the clock: a busy event loop may settle a Promise before
      // its overdue timeout callback runs. The response must still meet the budget.
      await page.refresh();
      expect(page.ready).toBe(elapsed < 3000);
      expect(page.canWrite).toBe(elapsed < 3000);
      expect(observed.aborted).toBe(elapsed >= 3000);
      expect(f.execute.mock.calls.map(([, r]) => r.operation)).toEqual(['catalog']);
      expect(page.error).toBe(elapsed < 3000 ? '' : '3 秒内未收到完整任务列表，请手动查询。');
      expect(f.storage.size).toBe(0);
    } finally { clock.mockRestore(); page.ngOnDestroy(); }
  });
  it.each([2999, 3000, 3001])('row13: rejects late submission publication at %i ms without replaying a verified write', async elapsed => {
    const f = fixture(), page = f.page(); await page.open(id);
    const execute = f.execute.getMockImplementation()!; let now = 1000, observed!: AbortSignal;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
    try {
      f.execute.mockClear();
      f.execute.mockImplementation(async (device, request, signal, dispatch) => {
        observed = signal; const result = await execute(device, request, signal, dispatch);
        now = 1000 + elapsed; return result;
      });
      expect(await page.write({ operation: 'create', expectedRevision: 0, definition }, false)).toBe(elapsed < 3000);
      expect(page.notice).toBe(elapsed < 3000 ? '下发成功' : '');
      expect(observed.aborted).toBe(elapsed >= 3000);
      expect(f.execute.mock.calls.map(([, r]) => r.operation)).toEqual(['create']);
      // The real client already verified and settled this exact write. A late
      // UI completion cannot manufacture a fresh intent or resend it.
      expect(f.storage.size).toBe(0); expect(page.pending).toBeUndefined();
      expect(page.canWrite).toBe(false);
    } finally { clock.mockRestore(); page.ngOnDestroy(); }
  });
  it('feedback: a submission without confirmation stops at three seconds, retains intent and ignores a late result', async () => {
    vi.useFakeTimers(); const f = fixture(), page = f.page();
    try {
      await page.open(id); const execute = f.execute.getMockImplementation()!;
      let finish!: () => void, signal!: AbortSignal;
      f.execute.mockImplementation((device, request, current, dispatch) => {
        signal = current; dispatch?.(); return new Promise(resolve => { finish = () => { void execute(device, request, current).then(resolve); }; });
      });
      const work = page.write({ operation: 'create', expectedRevision: 0, definition });
      for (let i=0;i<30;i++) await Promise.resolve();
      expect(finish).toBeTypeOf('function'); expect(page.notice).toBe('');
      await vi.advanceTimersByTimeAsync(3000);
      expect(page.busy).toBe(false); expect(await work).toBe(false);
      expect(page.error).toContain('3 秒'); expect(page.notice).toBe(''); expect(signal.aborted).toBe(true);
      expect(f.storage.size).toBe(1); finish(); for (let i=0;i<30;i++) await Promise.resolve();
      expect(page.notice).toBe(''); expect(f.storage.size).toBe(1); expect(f.execute.mock.calls.filter(([, r]) => r.operation === 'create')).toHaveLength(1);
    } finally { page.ngOnDestroy(); vi.useRealTimers(); }
  });
  it('feedback: readback timeout reports failure at three seconds without replaying accepted submission', async () => {
    vi.useFakeTimers(); const f = fixture(), page = f.page();
    try {
      await page.open(id); const execute = f.execute.getMockImplementation()!;
      f.execute.mockImplementation((device, request, signal, dispatch) => request.operation === 'create'
        ? execute(device, request, signal, dispatch) : new Promise(() => {}));
      expect(await page.write({ operation: 'create', expectedRevision: 0, definition })).toBe(true);
      expect(page.busy).toBe(false); expect(page.notice).toBe('下发成功');
      await vi.advanceTimersByTimeAsync(3000);
      expect(page.readbackBusy).toBe(false); expect(page.error).toContain('回读失败'); expect(page.error).toContain('3 秒');
      expect(page.notice).toBe(''); expect(page.pending).toBeUndefined();
      expect(f.execute.mock.calls.filter(([, r]) => r.operation === 'create')).toHaveLength(1);
    } finally { page.ngOnDestroy(); vi.useRealTimers(); }
  });
  it('feedback: a rejected submission neither runs nor reports a readback, and keeps the exact intent', async () => {
    const f = fixture(), page = f.page(); await page.open(id);
    try {
      f.execute.mockClear();
      f.execute.mockImplementationOnce(async (_, request) => ({ contract: 'device-tasks/1', logicalDeviceId: id,
        requestId: request.requestId, state: 'rejected', evidence: 'fresh', result: {
          kind: 'rejection', tableRevision: 0, count: 0, reason: 'write-budget' } }) as unknown as TaskResponse);
      expect(await page.write({ operation: 'create', expectedRevision: 0, definition })).toBe(false);
      expect(page.notice).toBe(''); expect(page.error).not.toMatch(/回读|TASK_|下发成功/);
      expect(page.error).toContain('本次提交被拒'); expect(page.error).toContain('写入额度不足');
      expect(page.readbackCode).toBe(''); expect(page.readbackBusy).toBe(false);
      expect(f.execute).toHaveBeenCalledTimes(1); expect(page.pending).toEqual(f.execute.mock.calls[0][1]);
      expect(page.canWrite).toBe(false); expect(page.canRefresh).toBe(true);
    } finally { page.ngOnDestroy(); }
  });
  it('feedback: an editor hands accepted feedback to the same list scope and its readback failure', async () => {
    const f = fixture(), editor = f.page(); await editor.open(id);
    expect(await editor.write({ operation: 'create', expectedRevision: 0, definition }, false)).toBe(true);
    editor.close(); const list = f.page(); f.execute.mockRejectedValueOnce(new Error('TASK_DEVICE_OFFLINE'));
    try { await list.open(id); expect(list.error).toContain('回读失败'); expect(list.notice).toBe(''); }
    finally { editor.ngOnDestroy(); list.ngOnDestroy(); }
  });

  it.each([
    { config: { mode: 'bbp2', disabled: true } },
    { config: { mode: 'bbp2' }, deviceType: 'ble' },
    { config: { mode: 'bbp2' }, deviceType: 'diy', cloudEnabled: false },
    { config: { mode: 'bbp2' }, cloudEnabled: false },
    undefined,
  ])('DS-4 preserves the actual denied-entry reason for %j without reading or granting capacity', async device => {
    const f = fixture();
    if (device) Object.assign(f.data.device.dict[id], device);
    else delete (f.data.device.dict as Record<string, unknown>)[id];
    const page = f.page(); await page.open(id);
    expect(page.error).toBe(taskEntryState(device).description);
    expect(page.ready).toBe(false); expect(page.capacity).toBeNull();
    expect(page.canWrite).toBe(false); expect(page.canInitialize).toBe(false);
    expect(f.execute).not.toHaveBeenCalled(); expect(f.storage.size).toBe(0);
    page.ngOnDestroy();
  });
  it.each([{ isShared: true }, { disabled: true }])('DS-4 retains the original device rejection after failed-read background return: %j', async patch => {
    const f = fixture(), page = f.page(); await page.open(id);
    f.execute.mockRejectedValueOnce(new Error('TASK_DEVICE_OFFLINE')); await page.refresh();
    f.visibility.active.next(false);
    Object.assign(f.data.device.dict[id].config, patch);
    const calls = f.execute.mock.calls.length;
    f.visibility.active.next(true);
    expect(page.error).toBe(taskEntryState(f.data.device.dict[id]).description);
    expect(page.error).not.toContain('尚未找到设备');
    expect(page.ready).toBe(false); expect(page.capacity).toBeNull(); expect(page.canWrite).toBe(false);
    expect(f.execute).toHaveBeenCalledTimes(calls); expect(f.storage.size).toBe(0);
    page.ngOnDestroy();
  });
  it('DS-4 keeps account loss ahead of a changed local entry reason after background return', async () => {
    const f = fixture(), page = f.page(); await page.open(id);
    f.execute.mockRejectedValueOnce(new Error('TASK_DEVICE_OFFLINE')); await page.refresh();
    f.visibility.active.next(false);
    f.data.sessionEpoch++; Object.assign(f.data.device.dict[id].config, { disabled: true });
    const calls = f.execute.mock.calls.length; f.visibility.active.next(true);
    expect(page.error).toContain('账号会话已变化'); expect(page.error).not.toContain('设备已停用');
    expect(f.execute).toHaveBeenCalledTimes(calls); expect(page.canWrite).toBe(false);
    page.ngOnDestroy();
  });
  it('DS-4 denied reopen preserves an existing UNKNOWN journal byte for byte without dispatch or retry', async () => {
    const f = fixture(), first = f.page(); await first.open(id);
    f.execute.mockRejectedValueOnce(new Error('TASK_OUTCOME_UNKNOWN'));
    await first.write({ operation: 'create', expectedRevision: 0, definition }, false);
    expect(first.pending?.operation).toBe('create');
    const original = [...f.storage], calls = f.execute.mock.calls.length;
    first.ngOnDestroy(); Object.assign(f.data.device.dict[id].config, { isShared: true });
    const next = f.page(); await next.open(id);
    expect(next.error).toBe(taskEntryState(f.data.device.dict[id]).description);
    expect([...f.storage]).toEqual(original); expect(f.execute).toHaveBeenCalledTimes(calls);
    expect(next.canWrite).toBe(false); expect(next.canInitialize).toBe(false); expect(next.canRetry).toBe(false);
    next.ngOnDestroy();
  });
  it('DS-4 does not replace a service refusal on an eligible entry with positive capability copy', async () => {
    const f = fixture(), page = f.page();
    f.execute.mockRejectedValueOnce(new Error('TASK_PAGE_UNAVAILABLE')); await page.open(id);
    expect(page.error).toContain('仅支持当前账号拥有的普通 WiFi 设备');
    expect(page.error).not.toBe(taskEntryState(f.data.device.dict[id]).description);
    expect(page.capacity).toBeNull(); expect(page.canWrite).toBe(false); page.ngOnDestroy();
  });
  it.each([
    { config: { mode: 'bbp2', isShared: true } },
    { config: { mode: 'bbp2', disabled: true } },
    { config: { mode: 'bbp2' }, deviceType: 'ble' },
  ])('checks a denied timer entry again on manual refresh: %j', async device => {
    const f = fixture(), page = f.page();
    const inspect = vi.spyOn(f.client, 'inspect');
    Object.assign(f.data.device.dict[id], device);
    try {
      await page.open(id);
      await page.refresh();
      expect(f.execute).not.toHaveBeenCalled();
      expect(inspect).not.toHaveBeenCalled();
      expect(page.error).toBe(taskEntryState(device).description);
      expect(page.ready).toBe(false); expect(page.canWrite).toBe(false);
      Object.assign(f.data.device.dict[id], { config: { mode: 'bbp2' }, deviceType: 'wifi' });
      await page.refresh();
      expect(page.ready).toBe(true); expect(page.canWrite).toBe(true);
      expect(page.sourceText).toContain('设备云端连接');
    } finally { page.ngOnDestroy(); }
  });
  it('re-enters from an initially missing account but never adopts a replacement on refresh', async () => {
    const f = fixture(), page = f.page();
    f.data.auth.uuid = '';
    try {
      await page.open(id);
      expect(page.error).toContain('账号会话');
      expect(f.execute).not.toHaveBeenCalled();
      f.data.auth.uuid = 'owner'; f.data.sessionEpoch++;
      await page.refresh();
      expect(page.ready).toBe(true);
      expect(page.sourceText).toContain('设备云端连接');
      f.execute.mockClear();
      f.data.auth.uuid = 'other'; f.data.sessionEpoch++;
      expect(page.canWrite).toBe(false);
      await page.refresh();
      f.data.authDataChanged.next();
      await page.refresh();
      expect(f.execute).not.toHaveBeenCalled();
      expect(page.error).toContain('账号会话');
      expect(page.ready).toBe(false);
    } finally { page.ngOnDestroy(); }
  });
  it.each(['foreground', 'hidden'])('never reopens the previous device after account change while %s', async state => {
    const f = fixture(), page = f.page();
    try {
      await page.open(id); f.execute.mockClear();
      if (state === 'hidden') f.visibility.active.next(false);
      f.data.sessionEpoch++;
      f.data.authDataChanged.next();
      f.visibility.active.next(true);
      await page.refresh();
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(f.execute).not.toHaveBeenCalled(); expect(page.canWrite).toBe(false);
      expect(page.error).toContain('账号会话');
      expect(page.canRefresh).toBe(false);
    } finally { page.ngOnDestroy(); }
  });
  it('pins the first restored account even if the owner changes before its inventory is ready', async () => {
    const f = fixture(), boot = { authRestoreCompleted: new BehaviorSubject(false), initCompleted: new BehaviorSubject(false) };
    Object.assign(f.data, boot, { auth: null });
    const page = f.page();
    try {
      const opening = page.open(id);
      f.data.auth = { uuid: 'first' }; f.data.sessionEpoch++; f.data.authDataChanged.next();
      boot.authRestoreCompleted.next(true);
      f.data.auth = { uuid: 'second' }; f.data.sessionEpoch++; f.data.authDataChanged.next();
      boot.initCompleted.next(true);
      await opening; await page.refresh();
      expect(f.execute).not.toHaveBeenCalled();
      expect(page.error).toContain('账号会话'); expect(page.canRefresh).toBe(false);
    } finally { page.ngOnDestroy(); }
  });
  it('never reads a replacement account journal after an old submission fails', async () => {
    const f = fixture(), page = f.page();
    try {
      await page.open(id);
      const inspect = vi.spyOn(f.client, 'inspect');
      f.execute.mockImplementationOnce(async () => {
        f.data.auth.uuid = 'other'; f.data.sessionEpoch++;
        throw new Error('TASK_OUTCOME_UNKNOWN');
      });
      expect(await page.write({ operation: 'create', expectedRevision: 0, definition })).toBe(false);
      expect(inspect).not.toHaveBeenCalled();
      expect(page.pending).toBeUndefined(); expect(page.notice).toBe('');
      expect(page.error).toContain('账号会话'); expect(page.canRetry).toBe(false);
      expect(f.storage.size).toBe(1);
    } finally { page.ngOnDestroy(); }
  });
  it.each(['table', 'create'] as const)('blocks stale writes and manual reads on owner loss in the %s view', async view => {
    const f = fixture(), page = f.page();
    try {
      await page.open(id, view);
      expect(page.canCreate).toBe(true); f.execute.mockClear();
      Object.assign(f.data.device.dict[id].config, { isShared: true });
      expect(page.canWrite).toBe(false); expect(page.canCreate).toBe(false);
      expect(await page.write({ operation: 'create', expectedRevision: 0, definition })).toBe(false);
      await page.refresh();
      expect(f.execute).not.toHaveBeenCalled(); expect(f.storage.size).toBe(0);
      expect(page.error).toBe(taskEntryState(f.data.device.dict[id]).description);
      expect(page.ready).toBe(false); expect(page.records).toEqual([]);
    } finally { page.ngOnDestroy(); }
  });
  it.each(['table', 'create'] as const)('retires a cloud %s view if only the offline card remains', async view => {
    const f = fixture(), page = f.page();
    const device = f.data.device.dict[id];
    Object.assign(device, { deviceType: 'diy', cloudEnabled: true });
    try {
      await page.open(id, view);
      expect(page.canCreate).toBe(true);
      f.execute.mockClear();
      Object.assign(device, { cloudEnabled: false });
      f.data.deviceDataLoader.next(true);
      expect(page.ready).toBe(false);
      expect(page.canWrite).toBe(false);
      expect(page.error).toContain('未启用云端连接');
      expect(await page.write({ operation: 'create', expectedRevision: 0, definition })).toBe(false);
      await page.refresh();
      expect(f.execute).not.toHaveBeenCalled();
      expect(f.storage.size).toBe(0);
    } finally { page.ngOnDestroy(); }
  });
  it.each(['isShared', 'disabled'])('retires a live cloud view on %s without discarding the UNKNOWN journal', async field => {
    const f = fixture(), page = f.page();
    try {
      await page.open(id);
      f.execute.mockRejectedValueOnce(new Error('TASK_OUTCOME_UNKNOWN'));
      await page.write({ operation: 'create', expectedRevision: 0, definition }, false);
      await page.refresh();
      const storage = [...f.storage], pending = page.pending, scope = page.editScope, signal = page.viewSignal;
      expect(pending?.operation).toBe('create');
      expect(page.canReviewPending).toBe(true);
      page.notice = 'prior confirmation';
      f.execute.mockClear();
      Object.assign(f.data.device.dict[id].config, { [field]: true });
      f.data.deviceDataLoader.next(true);
      expect(signal?.aborted).toBe(true);
      expect(page.ready).toBe(false);
      expect(page.records).toEqual([]);
      expect(page.targets).toEqual([]);
      expect(page.capacity).toBeNull();
      expect(page.pending).toBeUndefined();
      expect(page.notice).toBe('');
      expect(page.error).toBe(taskEntryState(f.data.device.dict[id]).description);
      expect(page.canWrite || page.canRetry || page.canInitialize).toBe(false);
      expect(page.canRefresh).toBe(true);
      Object.assign(f.data.device.dict[id].config, { [field]: false });
      f.data.deviceDataLoader.next(true);
      expect(page.ready).toBe(false);
      expect(f.execute).not.toHaveBeenCalled();
      expect([...f.storage]).toEqual(storage);
      await page.refresh();
      expect(page.editScope).not.toBe(scope);
      expect(page.pending).toEqual(pending);
      expect(page.canReviewPending).toBe(true);
      expect(f.execute.mock.calls.every(([, request]) => ['catalog', 'read'].includes(request.operation))).toBe(true);
      expect([...f.storage]).toEqual(storage);
    } finally { page.ngOnDestroy(); }
  });
  it('keeps the admitted cloud view on rename and same-session renewal, closing it on account replacement', async () => {
    const f = fixture(), page = f.page();
    try {
      await page.open(id, 'create');
      const signal = page.viewSignal, scope = page.editScope, generation = page.generation;
      f.execute.mockClear();
      f.data.device.dict[id].config.customName = 'updated';
      f.data.deviceDataLoader.next(true);
      f.data.auth = { uuid: 'owner' }; f.data.authDataChanged.next();
      expect(page.deviceName).toBe('updated');
      expect(page.canCreate).toBe(true);
      expect(page.generation).toBe(generation);
      expect(page.editScope).toBe(scope);
      expect(signal?.aborted).toBe(false);
      f.data.sessionEpoch++; f.data.authDataChanged.next();
      expect(signal?.aborted).toBe(true);
      expect(page.canRefresh).toBe(false);
      expect(page.ready).toBe(false);
      expect(f.execute).not.toHaveBeenCalled();
    } finally { page.ngOnDestroy(); }
  });
  it('drops a successful catalog response when the device was disabled in flight', async () => {
    const f = fixture(), page = f.page(), execute = f.execute.getMockImplementation()!;
    f.execute.mockImplementationOnce(async (...args) => {
      const response = await execute(...args);
      Object.assign(f.data.device.dict[id].config, { disabled: true });
      return response;
    });
    try {
      await page.open(id);
      expect(page.ready).toBe(false); expect(page.capacity).toBeNull();
      expect(page.error).toBe(taskEntryState(f.data.device.dict[id]).description);
      expect(f.execute).toHaveBeenCalledTimes(1);
    } finally { page.ngOnDestroy(); }
  });
  it('keeps the UNKNOWN journal intact and blocks retry, forget and initialization when access is lost', async () => {
    const f = fixture(), page = f.page();
    try {
      await page.open(id);
      f.execute.mockRejectedValueOnce(new Error('TASK_OUTCOME_UNKNOWN'));
      await page.write({ operation: 'create', expectedRevision: 0, definition }, false);
      await page.refresh();
      const original = [...f.storage], expected = page.journal;
      expect(expected.pending?.operation).toBe('create');
      expect(page.canReviewPending).toBe(true); expect(page.canRetry).toBe(true);
      f.execute.mockClear();
      Object.assign(f.data.device.dict[id].config, { isShared: true });
      expect(page.canReviewPending).toBe(false); expect(page.canRetry).toBe(false);
      expect(await page.retry()).toBe(false);
      await expect(page.forget(expected)).rejects.toThrow('TASK_TABLE_UNAVAILABLE');
      await page.refresh();
      expect(f.execute).not.toHaveBeenCalled();
      Object.assign(f.data.device.dict[id].config, { isShared: false });
      f.execute.mockRejectedValueOnce(new Error('TASK_AUTHORITY_REQUIRED')); await page.refresh();
      expect(page.canInitialize).toBe(true); f.execute.mockClear();
      Object.assign(f.data.device.dict[id].config, { disabled: true });
      expect(page.canInitialize).toBe(false);
      expect(await page.write({ operation: 'initialize' })).toBe(false);
      expect([...f.storage]).toEqual(original); expect(f.execute).not.toHaveBeenCalled();
    } finally { page.ngOnDestroy(); }
  });
  it('DS-4 renders the actual denied reason through the original status template without granting actions', async () => {
    const f = fixture(); Object.assign(f.data.device.dict[id].config, { disabled: true });
    const timer = f.page(); await timer.open(id);
    await resolveResources(async url => {
      if (url === './task-status.component.scss') return ''; // DOM state test; no layout engine.
      throw new Error(`Unexpected component resource: ${url}`);
    });
    TestBed.configureTestingModule({ imports: [TaskStatusComponent],
      providers: [{ provide: AlertController, useValue: { create: vi.fn() } }] });
    const view = TestBed.createComponent(TaskStatusComponent); view.componentInstance.timer = timer;
    try {
      view.detectChanges();
      expect(view.nativeElement.querySelector('[role="alert"]').textContent.trim()).toBe('设备已停用，暂不能管理定时任务。');
      expect(view.nativeElement.textContent).toContain('容量尚未确认');
      expect(view.nativeElement.textContent).not.toContain('启用/同步本机任务授权');
      expect(view.nativeElement.textContent).toContain('重新查询');
      f.data.sessionEpoch++; f.data.authDataChanged.next();
      view.detectChanges();
      expect(view.nativeElement.textContent).toContain('账号会话已变化');
      expect(view.nativeElement.textContent).not.toContain('重新查询');
      expect(f.execute).not.toHaveBeenCalled(); expect(f.storage.size).toBe(0);
    } finally { view.destroy(); timer.ngOnDestroy(); TestBed.resetTestingModule(); }
  });
  it('QA-3 retains confirmed capacity only as a hint after a later page is offline and recovers solely by manual read', async () => {
    const f = fixture(), page = f.page(), execute = f.execute.getMockImplementation()!;
    f.execute.mockImplementation(async (device, request, signal, onDispatch) => {
      if (request.operation === 'catalog' && request.index !== null) throw new Error('TASK_DEVICE_OFFLINE');
      return execute(device, request, signal, onDispatch);
    });
    try {
      await page.open(id);
      expect(page.capacityText).toBe('设备容量 4 条；任务列表尚未读完');
      expect(page.ready).toBe(false); expect(page.capacity).toBeNull(); expect(page.revision).toBe(0);
      expect(page.targets).toEqual([]); expect(page.records).toEqual([]); expect(page.canWrite).toBe(false);
      expect(await page.write({ operation: 'create', expectedRevision: 0, definition })).toBe(false);
      const calls = f.execute.mock.calls.length;
      f.visibility.active.next(false); f.visibility.active.next(true); await new Promise(resolve => setTimeout(resolve, 0));
      expect(f.execute).toHaveBeenCalledTimes(calls);
      expect(page.capacityText).toBe('设备容量 4 条；任务列表尚未读完'); expect(page.error).toContain('云端连接');
      f.execute.mockImplementation(execute); await page.refresh();
      expect(page.ready).toBe(true); expect(page.capacityText).toBe('已用 0 / 4 条');
      expect(f.execute.mock.calls.slice(calls).map(([, r]) => r.operation)).toEqual(['catalog', 'catalog']);
      expect(f.storage.size).toBe(0);
    } finally { page.ngOnDestroy(); }
  });
  it('QA-3 clears a partial capacity observation on an explicit failed metadata read, view leave or account loss', async () => {
    for (const transition of ['manual failure', 'leave', 'account']) {
      const f = fixture(), page = f.page(), execute = f.execute.getMockImplementation()!;
      f.execute.mockImplementation(async (device, request, signal, onDispatch) => {
        if (request.operation === 'catalog' && request.index !== null) throw new Error('TASK_DEVICE_OFFLINE');
        return execute(device, request, signal, onDispatch);
      });
      try {
        await page.open(id); expect(page.capacityText).toContain('设备容量 4 条');
        if (transition === 'manual failure') {
          f.execute.mockRejectedValueOnce(new Error('TASK_DEVICE_OFFLINE')); await page.refresh();
        } else if (transition === 'leave') page.close();
        else { f.data.sessionEpoch++; f.data.authDataChanged.next(); }
        expect(page.capacityText).toBe('容量尚未确认'); expect(page.canWrite).toBe(false);
        const calls = f.execute.mock.calls.length;
        f.visibility.active.next(false); f.visibility.active.next(true); await new Promise(resolve => setTimeout(resolve, 0));
        expect(f.execute).toHaveBeenCalledTimes(calls);
      } finally { page.ngOnDestroy(); }
    }
  });
  it('QA-3 never retries a failed read on visibility changes or changes an existing UNKNOWN journal', async () => {
    const f = fixture(), page = f.page(); f.execute.mockRejectedValueOnce(new Error('TASK_OUTCOME_UNKNOWN'));
    await expect(f.client.submit(id, { operation: 'create', expectedRevision: 0, definition })).rejects.toThrow();
    const original = [...f.storage]; f.execute.mockRejectedValueOnce(new Error('TASK_CONNECTION_NOT_READY'));
    try {
      await page.open(id); const calls = f.execute.mock.calls.length;
      f.visibility.active.next(false); f.visibility.active.next(true); await new Promise(resolve => setTimeout(resolve, 0));
      expect(f.execute).toHaveBeenCalledTimes(calls); expect([...f.storage]).toEqual(original);
      expect(page.canRetry).toBe(false); expect(page.canWrite).toBe(false);
      await page.refresh(); expect(page.ready).toBe(true); expect(page.canWrite).toBe(false);
      expect([...f.storage]).toEqual(original);
      expect(f.execute.mock.calls.filter(([, r]) => r.operation === 'create')).toHaveLength(1);
    } finally { page.ngOnDestroy(); }
  });
  it('QA-3 rechecks silent account or owner-view loss on a later foreground without exposing partial evidence', async () => {
    for (const loss of ['epoch', 'owner']) {
      const f = fixture(), page = f.page(), execute = f.execute.getMockImplementation()!;
      f.execute.mockImplementation(async (device, request, signal, onDispatch) => {
        if (request.operation === 'catalog' && request.index !== null) throw new Error('TASK_DEVICE_OFFLINE');
        return execute(device, request, signal, onDispatch);
      });
      try {
        await page.open(id);
        f.visibility.active.next(false); f.visibility.active.next(true);
        f.visibility.active.next(false);
        if (loss === 'epoch') f.data.sessionEpoch++;
        else Object.assign(f.data.device.dict[id].config, { isShared: true });
        const calls = f.execute.mock.calls.length; f.visibility.active.next(true);
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(f.execute).toHaveBeenCalledTimes(calls); expect(page.capacityText).toBe('容量尚未确认');
        expect(page.ready).toBe(false); expect(page.canWrite).toBe(false); expect(page.canRetry).toBe(false);
      } finally { page.ngOnDestroy(); }
    }
  });
  it('QA-3 does not keep an old account capacity when a late transport failure arrives after epoch loss', async () => {
    const f = fixture(), page = f.page(), execute = f.execute.getMockImplementation()!;
    f.execute.mockImplementation(async (device, request, signal, onDispatch) => {
      if (request.operation === 'catalog' && request.index !== null) {
        f.data.sessionEpoch++; throw new Error('TASK_DEVICE_OFFLINE');
      }
      return execute(device, request, signal, onDispatch);
    });
    try {
      await page.open(id);
      expect(page.capacityText).toBe('容量尚未确认'); expect(page.error).toContain('账号会话');
      expect(page.canWrite).toBe(false); expect(f.execute).toHaveBeenCalledTimes(2);
    } finally { page.ngOnDestroy(); }
  });
  it('QA-3 keeps a local journal read failure manual across background and foreground', async () => {
    const f = fixture(), page = f.page();
    const inspect = vi.spyOn(f.client, 'inspect').mockRejectedValueOnce(new Error('TASK_JOURNAL_UNAVAILABLE'));
    try {
      await page.open(id); expect(inspect).toHaveBeenCalledTimes(1); expect(f.execute).not.toHaveBeenCalled();
      f.visibility.active.next(false); f.visibility.active.next(true);
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(inspect).toHaveBeenCalledTimes(1); expect(f.execute).not.toHaveBeenCalled();
      expect(page.error).toContain('请求日志'); expect(page.canRetry).toBe(false);
      await page.refresh(); expect(page.ready).toBe(true); expect(inspect).toHaveBeenCalledTimes(3);
      expect(f.execute.mock.calls.map(([, r]) => r.operation)).toEqual(['catalog', 'catalog']);
      expect(f.storage.size).toBe(0);
    } finally { inspect.mockRestore(); page.ngOnDestroy(); }
  });
  it('returns confirmed before a deferred refresh and keeps stale revision unavailable for writes', async () => {
    const f = fixture(), page = f.page(); await page.open(id);
    const execute = f.execute.getMockImplementation()!;
    let finish!: () => void;
    f.execute.mockImplementation(async (device, request, signal, onDispatch) => {
      if (request.operation === 'catalog') return new Promise(resolve => {
        finish = () => { void execute(device, request, signal, onDispatch).then(resolve); };
      });
      return execute(device, request, signal, onDispatch);
    });
    expect(await page.write({ operation: 'create', expectedRevision: 0, definition })).toBe(true);
    expect(page.notice).toContain('下发成功');
    expect(page.phase).toBe('readback'); expect(page.busy).toBe(false); expect(page.readbackBusy).toBe(true); expect(page.ready).toBe(false);
    expect(page.revision).toBe(0); expect(page.canWrite).toBe(false); expect(page.pending).toBeUndefined();
    finish(); await vi.waitFor(() => expect(page.ready).toBe(true));
    expect(page.records).toHaveLength(1); expect(page.revision).toBe(1); page.ngOnDestroy();
  });
  it('does not withdraw confirmation or replay a write when its later list read fails', async () => {
    const f = fixture(), page = f.page(); await page.open(id);
    const execute = f.execute.getMockImplementation()!;
    f.execute.mockImplementation(async (device, request, signal, onDispatch) => {
      if (request.operation === 'catalog') throw new Error('TASK_DEVICE_OFFLINE');
      return execute(device, request, signal, onDispatch);
    });
    expect(await page.write({ operation: 'create', expectedRevision: 0, definition })).toBe(true);
    await vi.waitFor(() => expect(page.readbackBusy).toBe(false));
    expect(page.notice).toBe(''); expect(page.error).toContain('回读失败'); expect(page.error).toContain('云端连接');
    expect(page.ready).toBe(false); expect(page.capacity).toBeNull(); expect(page.records).toEqual([]);
    expect(page.pending).toBeUndefined(); expect(f.storage.size).toBe(0);
    expect(f.execute.mock.calls.filter(([, request]) => request.operation === 'create')).toHaveLength(1);
    page.ngOnDestroy();
  });
  it('separates local dispatch wait, verified confirmation and list read without inventing device RX time', async () => {
    const f = fixture(), page = f.page(); await page.open(id);
    const execute = f.execute.getMockImplementation()!; let now = 1000, finish!: () => void;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
    try {
      f.execute.mockImplementation(async (device, request, signal, onDispatch) => {
        if (request.operation === 'create') { now = 1050; onDispatch?.(); now = 1200; }
        if (request.operation === 'catalog') return new Promise(resolve => {
          finish = () => { now = 1600; void execute(device, request, signal, onDispatch).then(resolve); };
        });
        return execute(device, request, signal, onDispatch);
      });
      expect(await page.write({ operation: 'create', expectedRevision: 0, definition })).toBe(true);
      expect(page.timings).toMatchObject({ submissionMs: 200, dispatchWaitMs: 50, confirmationMs: 150,
        refreshMs: null, evidence: 'fresh' });
      expect(clientTimings.read('timer').records.filter(r => r.operation === 'create').at(-1)).toMatchObject({
        outcome: 'success', evidence: 'fresh', physicalExecution: 'unobserved',
        phases: { submissionMs: 200, dispatchWaitMs: 50, confirmationMs: 150, refreshMs: null } });
      expect(page.timingText).toContain('HTTP开始至设备确认 150 ms');
      expect(page.timingText).not.toContain('设备接收耗时');
      finish(); await vi.waitFor(() => expect(page.readbackBusy).toBe(false));
      expect(page.timings.refreshMs).toBe(400); expect(page.timingText).toContain('列表读取 400 ms');
      expect(clientTimings.read('timer').records.at(-1)).toMatchObject({ operation: 'refresh', outcome: 'success', evidence: 'list-read', phases: { refreshMs: 400 } });
    } finally { clock.mockRestore(); page.ngOnDestroy(); }
  });
  it('keeps historical confirmation distinct from a new device ACK', async () => {
    const f = fixture(), page = f.page(); await page.open(id);
    f.execute.mockImplementationOnce(async (_, request) => ({ contract: 'device-tasks/1', logicalDeviceId: id,
      requestId: request.requestId, state: 'verified', evidence: 'historical', result: null }));
    expect(await page.write({ operation: 'create', expectedRevision: 0, definition }, false)).toBe(true);
    expect(page.timings.evidence).toBe('historical'); expect(page.timingText).toContain('历史确认');
    expect(clientTimings.read('timer').records.at(-1)).toMatchObject({ outcome: 'success', evidence: 'historical', physicalExecution: 'unobserved' });
    expect(page.notice).toContain('原请求下发成功（历史确认）'); expect(page.notice).not.toContain('设备已确认本次');
    expect(page.ready).toBe(false); page.ngOnDestroy();
  });
  it('saves target page reads after a write but still fetches changed progress at the same revision', async () => {
    const f = fixture(), page = f.page(); await page.open(id); f.execute.mockClear();
    expect(await page.write({ operation: 'create', expectedRevision: 0, definition })).toBe(true);
    await vi.waitFor(() => expect(page.ready).toBe(true));
    expect(f.execute.mock.calls.map(([, r]) => r.operation)).toEqual(['create', 'catalog', 'read']);
    expect(f.execute.mock.calls.flatMap(([, r]) => r.operation === 'catalog' ? [r.index] : [])).toEqual([null]);
    f.records[0].progress = 3; f.execute.mockClear(); await page.refresh();
    expect(page.revision).toBe(1); expect(page.records[0].progress).toBe(3);
    expect(f.execute.mock.calls.map(([, r]) => r.operation)).toEqual(['catalog', 'read']);
    page.ngOnDestroy();
  });
  it('keeps confirmation when the fresh row read fails, without replaying or publishing the old CAS', async () => {
    const f = fixture(), page = f.page(); await page.open(id);
    const execute = f.execute.getMockImplementation()!; f.execute.mockClear();
    f.execute.mockImplementation(async (device, request, signal, onDispatch) => {
      if (request.operation === 'read') throw new Error('TASK_DEVICE_OFFLINE');
      return execute(device, request, signal, onDispatch);
    });
    expect(await page.write({ operation: 'create', expectedRevision: 0, definition })).toBe(true);
    await vi.waitFor(() => expect(page.readbackBusy).toBe(false));
    expect(page.notice).toBe(''); expect(page.error).toContain('回读失败'); expect(page.error).toContain('云端连接');
    expect(page.ready).toBe(false); expect(page.canWrite).toBe(false); expect(page.revision).toBe(0);
    expect(page.records).toEqual([]); expect(page.pending).toBeUndefined(); expect(f.storage.size).toBe(0);
    expect(f.execute.mock.calls.map(([, r]) => r.operation)).toEqual(['create', 'catalog', 'read']);
    page.ngOnDestroy();
  });
  it('rejects a table changed after its fresh catalog anchor and leaves recovery to an explicit query', async () => {
    const f = fixture(), page = f.page(); f.setRevision(1);
    f.records.push({ taskId: 7, definitionRevision: 1, consumedUtcMillis: 0,
      progress: 0, startSequence: 0, definition });
    await page.open(id); const execute = f.execute.getMockImplementation()!; f.execute.mockClear();
    f.execute.mockImplementation(async (device, request, signal, onDispatch) => {
      const result = await execute(device, request, signal, onDispatch);
      if (request.operation === 'catalog') f.setRevision(2);
      return result;
    });
    await page.refresh();
    expect(page.ready).toBe(false); expect(page.revision).toBe(0); expect(page.canWrite).toBe(false);
    expect(page.records).toEqual([]); expect(f.storage.size).toBe(0);
    expect(f.execute.mock.calls.map(([, r]) => r.operation)).toEqual(['catalog', 'read']);
    expect(f.execute.mock.calls[1][1]).toMatchObject({ expectedRevision: 1, index: 0 });
    f.execute.mockImplementation(execute); await page.refresh();
    expect(page.ready).toBe(true); expect(page.revision).toBe(2);
    await expect(page.write({ operation: 'start', taskId: 7, expectedRevision: 1 })).rejects.toThrow('TASK_TABLE_CHANGED');
    expect(f.execute.mock.calls.every(([, r]) => r.operation === 'catalog' || r.operation === 'read')).toBe(true);
    page.ngOnDestroy();
  });
  it('background cancellation preserves an uncertain write and resumes only fresh reads', async () => {
    const f = fixture(), page = f.page(); await page.open(id);
    const execute = f.execute.getMockImplementation()!; let finish!: () => void, observed!: AbortSignal;
    f.execute.mockImplementation(async (device, request, signal, onDispatch) => {
      if (request.operation === 'create') return new Promise(resolve => {
        observed = signal; finish = () => { void execute(device, request, signal, onDispatch).then(resolve); };
      });
      return execute(device, request, signal, onDispatch);
    });
    const work = page.write({ operation: 'create', expectedRevision: 0, definition });
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
    f.visibility.active.next(false); expect(observed.aborted).toBe(true);
    finish(); expect(await work).toBe(false); expect(page.ready).toBe(false); expect(page.notice).toBe('');
    expect(f.storage.size).toBe(1);
    f.visibility.active.next(true); await vi.waitFor(() => expect(page.ready).toBe(true));
    expect(page.pending?.operation).toBe('create'); expect(page.canWrite).toBe(false);
    expect(f.execute.mock.calls.filter(([, r]) => r.operation === 'create')).toHaveLength(1);
    page.ngOnDestroy();
  });
  it('does not reopen an Ionic view that was left while the app was in background', async () => {
    const f = fixture(), page = f.page(); await page.open(id);
    f.visibility.active.next(false); page.close(); const calls = f.execute.mock.calls.length;
    f.visibility.active.next(true); await Promise.resolve();
    expect(f.execute).toHaveBeenCalledTimes(calls); expect(page.ready).toBe(false);
    expect(page.phase).toBe('idle'); expect(page.timingText).toBe(''); page.ngOnDestroy();
  });
  it('uses compatible shared capability names/value labels without adding a scheduling target or changing definitions', async () => {
    const f = fixture(), page = f.page();
    Object.assign(f.data.device.dict[id], { displayMetadata: { logicalDeviceId: id, revision: 1, name: '客厅灯', capabilities: [
      { key: 'power', kind: 0, type: 0, displayName: '电源开关', trueLabel: '亮', falseLabel: '灭' },
      { key: 'unknown', kind: 0, type: 0, displayName: '不在调度目录' },
    ] } });
    f.manifests.load.mockReturnValue({ revision: 1, fingerprint: 'a'.repeat(64), fields: [
      { key: 'power', kind: 0, type: 0, id: 1, access: 7 } ] } as any);
    await page.open(id);
    expect(page.deviceName).toBe('客厅灯'); expect(page.targetLabel('power')).toBe('电源开关');
    expect(page.valueLabel('power', true)).toBe('亮'); expect(page.valueLabel('power', false)).toBe('灭');
    expect(page.targets.map(t => t.key)).toEqual(['power']);
    expect(page.targetLabel('unknown')).toBe('unknown');
    expect(page.targetLabel('power', 'uint')).toBe('power');
    expect(page.valueLabel('power', true, 'uint')).toBe('开');
    expect(definition.key).toBe('power'); expect(definition.value).toBe(false);
    for (const field of [{ key: 'power', kind: 1, type: 0, id: 1, access: 7 },
      { key: 'power', kind: 0, type: 2, id: 1, access: 7 }]) {
      f.manifests.load.mockReturnValue({ revision: 2, fingerprint: 'b'.repeat(64), fields: [field] } as any);
      expect(page.targetLabel('power')).toBe('power'); expect(page.valueLabel('power', true)).toBe('开');
      expect(page.targets.map(t => t.key)).toEqual(['power']);
    }
    f.manifests.load.mockReturnValue(undefined);
    expect(page.valueLabel('power', true)).toBe('开');
    page.ngOnDestroy();
  });
  it('preserves unconfirmed initialization across unsupported root recovery and reopening without retry or sync', async () => {
    for (const withAuthorityJournal of [false, true]) {
      const f = fixture(); f.setInitialized(false); const page = f.page(); await page.open(id);
      f.execute.mockRejectedValueOnce(new Error('TASK_OUTCOME_UNKNOWN'));
      expect(await page.write({ operation: 'initialize' })).toBe(false);
      if (withAuthorityJournal) {
        await page.refresh();
        f.execute.mockRejectedValueOnce(new Error('TASK_OUTCOME_UNKNOWN'));
        expect(await page.write({ operation: 'initialize' })).toBe(false);
        expect(page.journal.authority).toBeDefined();
      }
      const journal = page.journal, stored = [...f.storage];
      f.execute.mockRejectedValue(new GatewayHttpError({ code: 'TASK_AUTHORITY_RECOVERY_UNSUPPORTED',
        httpStatus: 409, message: 'Task request failed' }));
      for (const reopen of [false, true]) {
        if (reopen) { page.close(); await page.open(id); } else await page.refresh();
        expect(page.error).toContain('任务授权初始化或同步尚未确认'); expect(page.error).toContain('原请求与日志已保留');
        expect(page.ready).toBe(false); expect(page.canInitialize).toBe(false); expect(page.canRetry).toBe(false);
        expect(page.canWrite).toBe(false); expect(page.canReviewPending).toBe(false);
        const calls = f.execute.mock.calls.length;
        expect(await page.write({ operation: 'initialize' })).toBe(false);
        expect(await page.retry()).toBe(false); expect(f.execute).toHaveBeenCalledTimes(calls);
        expect(page.journal).toEqual(journal); expect([...f.storage]).toEqual(stored);
      }
      page.ngOnDestroy();
    }
  });
  it('keeps the original write and unknown sync held when another Key change makes recovery unsupported', async () => {
    const f = fixture(), page = f.page(); await page.open(id);
    f.execute.mockRejectedValueOnce(new Error('TASK_OUTCOME_UNKNOWN'));
    await page.write({ operation: 'create', expectedRevision: 0, definition });
    const original = page.pending;
    f.execute.mockRejectedValueOnce(new Error('TASK_AUTHORITY_REQUIRED')); await page.refresh();
    f.execute.mockRejectedValueOnce(new Error('TASK_OUTCOME_UNKNOWN'));
    expect(await page.write({ operation: 'initialize' })).toBe(false);
    expect(page.journal.held).toBe(true); expect(page.journal.authority).toBeDefined();
    const journal = page.journal, stored = [...f.storage];
    f.execute.mockRejectedValue(new GatewayHttpError({ code: 'TASK_AUTHORITY_RECOVERY_UNSUPPORTED',
      httpStatus: 409, message: 'Task request failed' }));
    for (const reopen of [false, true]) {
      if (reopen) { page.close(); await page.open(id); } else await page.refresh();
      expect(page.error).toContain('初始化或同步尚未确认'); expect(page.notice).toBe('');
      expect(page.canInitialize).toBe(false); expect(page.canRetry).toBe(false); expect(page.canWrite).toBe(false);
      expect(page.pending).toEqual(original); expect(page.journal).toEqual(journal);
      const calls = f.execute.mock.calls.length;
      expect(await page.write({ operation: 'initialize' })).toBe(false); expect(await page.retry()).toBe(false);
      await expect(page.forget(journal)).rejects.toThrow('TASK_TABLE_UNAVAILABLE');
      expect(f.execute).toHaveBeenCalledTimes(calls); expect([...f.storage]).toEqual(stored);
    }
    page.ngOnDestroy();
  });
  it('distinguishes a rejected manual retry from the earlier unknown outcome and only queries on refresh', async () => {
    for (const reason of ['write-budget', 'start-cooldown']) {
      const f = fixture(), page = f.page(); await page.open(id);
      await page.write({ operation: 'create', expectedRevision: 0, definition });
      await vi.waitFor(() => expect(page.ready).toBe(true)); f.execute.mockClear();
      f.execute.mockRejectedValueOnce(new Error('TASK_OUTCOME_UNKNOWN'));
      expect(await page.write({ operation: 'start', expectedRevision: 1, taskId: 7 })).toBe(false);
      expect(page.error).not.toMatch(/被拒|回读|TASK_/); expect(page.error).toContain('查询当前任务');
      expect(page.canRetry).toBe(true); expect(f.execute).toHaveBeenCalledTimes(1);
      const original = page.journal, stored = [...f.storage];
      f.execute.mockImplementationOnce(async (_, request) => ({ contract: 'device-tasks/1', logicalDeviceId: id,
        requestId: request.requestId, state: 'rejected', evidence: 'fresh', result: {
          kind: 'rejection', tableRevision: 1, count: 1, reason } }) as unknown as TaskResponse);
      expect(await page.retry(original)).toBe(false);
      expect(page.error).toContain(reason === 'write-budget' ? '写入额度不足' : '冷却期');
      expect(page.error).toContain('本次提交被拒'); expect(page.error).toContain('原请求已保留');
      expect(page.error).toContain('不会自动重发'); expect(page.error).toContain('查询当前任务');
      expect(page.error).toContain('之前是否生效'); expect(page.error).not.toMatch(/回读|TASK_/);
      expect(page.notice).toBe(''); expect(page.readbackCode).toBe(''); expect(page.readbackBusy).toBe(false);
      expect(page.journal).toEqual(original); expect(page.canWrite).toBe(false);
      expect(f.execute).toHaveBeenCalledTimes(2); expect(f.execute.mock.calls[1][1]).toEqual(original.pending);
      expect(page.canRefresh).toBe(true); expect(page.canReviewPending).toBe(false);
      await page.refresh();
      expect(page.canReviewPending).toBe(true); expect(page.canRetry).toBe(true);
      expect(page.canWrite).toBe(false); expect(page.journal).toEqual(original); expect([...f.storage]).toEqual(stored);
      expect(f.execute.mock.calls.slice(2).every(([, r]) => ['catalog', 'read'].includes(r.operation))).toBe(true);
      page.ngOnDestroy();
    }
  });
  it('renders async state in parent and unchanged-reference child without manual change detection', async () => {
    const f = fixture(), timer = f.page();
    TestBed.configureTestingModule({ imports: [TaskViewProbe] });
    const view = TestBed.createComponent(TaskViewProbe); view.componentInstance.timer = timer;
    view.autoDetectChanges(); await view.whenStable();
    expect(view.nativeElement.textContent).toContain('false 0');
    await timer.open(id); await view.whenStable();
    expect(view.nativeElement.textContent).toContain('test true 0');
    await timer.write({ operation: 'create', expectedRevision: 0, definition }); await view.whenStable();
    expect(view.nativeElement.textContent).toContain('true 1');
    f.execute.mockRejectedValueOnce(new Error('TASK_OUTCOME_UNKNOWN'));
    await timer.write({ operation: 'start', expectedRevision: timer.revision, taskId: 7 }); await view.whenStable();
    expect(view.nativeElement.textContent).toContain('start');
    timer.ngOnDestroy(); view.destroy();
  });
  it('loads only authenticated catalog/table, creates without implicit Start, and re-reads stable task IDs', async () => {
    const f = fixture(), page = f.page(); await page.open(id);
    expect(page.ready).toBe(true); expect(page.capacity).toBe(4); expect(page.targets[0].key).toBe('power');
    expect(await page.write({ operation: 'create', expectedRevision: 0, definition })).toBe(true);
    await vi.waitFor(() => expect(page.ready).toBe(true));
    expect(page.records[0].taskId).toBe(7); expect(page.revision).toBe(1); expect(page.pending).toBeUndefined();
    expect(f.execute.mock.calls.filter(c => !['read', 'catalog'].includes(c[1].operation)).map(c => c[1].operation)).toEqual(['create']);
    page.ngOnDestroy();
  });
  it('keeps a failed account lookup readable and never reselects a carrier from the error template', async () => {
    const f = fixture(), page = f.page();
    const select = vi.spyOn(f.client, 'carrierFor').mockImplementation(() => { throw Error('TASK_ACCOUNT_CHANGED'); });
    try {
      await expect(page.open(id)).resolves.toBeUndefined();
      expect(page.busy).toBe(false);
      expect(page.canWrite).toBe(false);
      expect(page.error).toBeTruthy();
      expect(page.sourceText).toContain('尚未确认');
      expect(page.sourceText).not.toContain('云端连接');
      expect(select).toHaveBeenCalledTimes(1);
      expect(f.execute).not.toHaveBeenCalled();
    } finally { page.ngOnDestroy(); select.mockRestore(); }
  });

  it.each([1, 10])('shows actual %i-slot capacity only after a fresh catalog and table, without a fixed four-slot guess', async capacity => {
    const f = fixture({ capacity }), page = f.page();
    expect(page.capacity).toBeNull(); expect(page.capacityText).toBe('容量尚未确认');
    expect(page.canCreate).toBe(false); expect(page.creationHint).toContain('容量尚未确认');
    await page.open(id);
    expect(page.capacity).toBe(capacity); expect(page.capacityText).toBe(`已用 0 / ${capacity} 条`);
    expect(page.canCreate).toBe(true); expect(page.creationHint).toBe('');
    expect(page.sourceText).toContain('设备本地执行'); expect(page.sourceText).toContain('设备云端连接');
    expect(page.sourceText).not.toContain('授时');
    expect(f.execute.mock.calls.every(c => ['catalog', 'read'].includes(c[1].operation))).toBe(true);
    page.ngOnDestroy();
    expect(page.capacity).toBeNull(); expect(page.revision).toBe(0); expect(page.capacityText).toBe('容量尚未确认');
  });
  it('a valid capacity with no authorized targets is not a zero-slot profile and does not allow creating a task', async () => {
    const f = fixture({ capacity: 10, targetCount: 0 }), page = f.page(); await page.open(id);
    expect(page.ready).toBe(true); expect(page.capacity).toBe(10); expect(page.capacityText).toBe('已用 0 / 10 条');
    expect(page.canWrite).toBe(true); expect(page.canCreate).toBe(false); expect(page.creationHint).toContain('固件未提供');
    const calls = f.execute.mock.calls.length;
    expect(await page.write({ operation: 'create', expectedRevision: 0, definition })).toBe(false);
    expect(f.execute).toHaveBeenCalledTimes(calls); expect(f.storage.size).toBe(0); page.ngOnDestroy();
  });
  it.each([1, 10])('blocks creation at the actual %i-slot limit while retaining edit/remove management', async capacity => {
    const f = fixture({ capacity }), page = f.page(); f.setRevision(1);
    for (let i = 0; i < capacity; ++i) f.records.push({ taskId: i + 1, definitionRevision: 1,
      consumedUtcMillis: 0, progress: 0, startSequence: 0, definition });
    await page.open(id);
    expect(page.capacityText).toBe(`已用 ${capacity} / ${capacity} 条`); expect(page.canWrite).toBe(true);
    expect(page.canCreate).toBe(false); expect(page.creationHint).toContain('容量已满');
    const calls = f.execute.mock.calls.length;
    expect(await page.write({ operation: 'create', expectedRevision: 1, definition })).toBe(false);
    expect(f.execute).toHaveBeenCalledTimes(calls); expect(f.storage.size).toBe(0); page.ngOnDestroy();
  });
  it('an invalid zero capacity or profile refusal stays unknown and cannot initialize on its own', async () => {
    for (const code of ['TASK_CONTRACT_INVALID', 'TASK_PROFILE_NOT_ADMITTED', 'TASK_UNAVAILABLE']) {
      const f = fixture({ capacity: 0 }), page = f.page();
      if (code !== 'TASK_CONTRACT_INVALID') f.execute.mockRejectedValueOnce(new Error(code));
      await page.open(id);
      expect(page.ready).toBe(false); expect(page.capacity).toBeNull(); expect(page.capacityText).toBe('容量尚未确认');
      expect(page.revision).toBe(0); expect(page.records).toEqual([]); expect(page.targets).toEqual([]);
      expect(page.canCreate).toBe(false); expect(page.canInitialize).toBe(false);
      expect(f.execute.mock.calls.map(c => c[1].operation)).toEqual(['catalog']); page.ngOnDestroy();
    }
  });
  it('clears old table, targets, revision and capacity as soon as refresh starts and retains unknown state on failure', async () => {
    const f = fixture(), page = f.page(); await page.open(id);
    await page.write({ operation: 'create', expectedRevision: 0, definition });
    await vi.waitFor(() => expect(page.ready).toBe(true));
    expect(page.revision).toBe(1); expect(page.records).toHaveLength(1);
    let reject!: (error: unknown) => void;
    f.execute.mockImplementationOnce(async () => new Promise((_, r) => { reject = r; }));
    const work = page.refresh();
    expect(page.busy).toBe(true); expect(page.ready).toBe(false); expect(page.capacity).toBeNull();
    expect(page.revision).toBe(0); expect(page.records).toEqual([]); expect(page.targets).toEqual([]);
    expect(page.creationHint).toContain('正在查询');
    await vi.waitFor(() => expect(reject).toBeTypeOf('function')); reject(new Error('TASK_DEVICE_OFFLINE')); await work;
    expect(page.busy).toBe(false); expect(page.capacity).toBeNull(); expect(page.revision).toBe(0);
    expect(page.records).toEqual([]); expect(page.targets).toEqual([]); expect(page.canCreate).toBe(false);
    expect(page.capacityText).toBe('容量尚未确认'); expect(page.error).toContain('云端连接');
    page.ngOnDestroy();
  });
  it('an unknown mutation clears confirmed capacity/table but preserves its exact pending journal and creation block', async () => {
    const f = fixture(), page = f.page(); await page.open(id);
    await page.write({ operation: 'create', expectedRevision: 0, definition });
    await vi.waitFor(() => expect(page.ready).toBe(true));
    f.execute.mockRejectedValueOnce(new Error('TASK_OUTCOME_UNKNOWN'));
    expect(await page.write({ operation: 'start', expectedRevision: 1, taskId: 7 })).toBe(false);
    expect(page.capacity).toBeNull(); expect(page.revision).toBe(0); expect(page.records).toEqual([]); expect(page.targets).toEqual([]);
    expect(page.pending?.operation).toBe('start'); expect(page.pending && 'expectedRevision' in page.pending ? page.pending.expectedRevision : null).toBe(1);
    expect(page.creationHint).toContain('未确认'); expect(page.canCreate).toBe(false);
    expect(f.storage.size).toBe(1); page.ngOnDestroy();
  });
  it('closing a populated fresh table removes its revision/capacity rather than exposing an empty confirmed table', async () => {
    const f = fixture(), page = f.page(); await page.open(id);
    await page.write({ operation: 'create', expectedRevision: 0, definition });
    await vi.waitFor(() => expect(page.ready).toBe(true));
    expect(page.ready).toBe(true); expect(page.revision).toBe(1); expect(page.capacity).toBe(4); expect(page.records).toHaveLength(1);
    page.close(); expect(page.capacity).toBeNull(); expect(page.revision).toBe(0);
    expect(page.ready).toBe(false); expect(page.targets).toEqual([]); expect(page.records).toEqual([]);
    expect(page.capacityText).toBe('容量尚未确认'); expect(page.canWrite).toBe(false); expect(page.canCreate).toBe(false);
    page.ngOnDestroy();
  });
  it('never initializes merely by entering/refreshing; explicit initialization uses existing client', async () => {
    const f = fixture(); f.setInitialized(false); const page = f.page(); await page.open(id);
    expect(page.ready).toBe(false); expect(page.canInitialize).toBe(true);
    expect(f.execute.mock.calls.map(c => c[1].operation)).toEqual(['catalog']);
    expect(await page.write({ operation: 'initialize' })).toBe(true);
    await vi.waitFor(() => expect(page.ready).toBe(true));
    expect(page.ready).toBe(true); expect(page.canInitialize).toBe(false); page.ngOnDestroy();
  });
  it('requires explicit authority synchronization after a Key change instead of auto-rebinding on read', async () => {
    const f = fixture(), page = f.page();
    f.execute.mockRejectedValueOnce(Object.assign(new Error('TASK_AUTHORITY_REQUIRED'), { code: 'TASK_AUTHORITY_REQUIRED' }));
    await page.open(id);
    expect(page.ready).toBe(false); expect(page.canWrite).toBe(false); expect(page.canInitialize).toBe(true);
    expect(f.execute.mock.calls.map(c => c[1].operation)).toEqual(['catalog']);
    expect(await page.write({ operation: 'initialize' })).toBe(true);
    await vi.waitFor(() => expect(page.ready).toBe(true));
    expect(page.ready).toBe(true); expect(page.canInitialize).toBe(false);
    expect(f.execute.mock.calls.filter(c => c[1].operation === 'initialize')).toHaveLength(1);
    page.ngOnDestroy();
  });
  it('confirmed editor writes do not duplicate catalog/table reads or present stale data as ready', async () => {
    const f = fixture(), editor = f.page(); await editor.open(id); f.execute.mockClear();
    expect(await editor.write({ operation: 'create', expectedRevision: 0, definition }, false)).toBe(true);
    expect(f.execute.mock.calls.map(c => c[1].operation)).toEqual(['create']);
    expect(editor.ready).toBe(false); expect(editor.pending).toBeUndefined(); expect(editor.canWrite).toBe(false);
    editor.close(); const list = f.page(); await list.open(id);
    expect(f.execute.mock.calls.map(c => c[1].operation)).toEqual(['create', 'catalog', 'read']);
    expect(list.ready).toBe(true); expect(list.records[0].taskId).toBe(7);
    editor.ngOnDestroy(); list.ngOnDestroy();
  });
  it('Key rotation with an unknown write permits explicit sync but neither clears nor retries that write', async () => {
    const f = fixture(), page = f.page(); await page.open(id);
    f.execute.mockRejectedValueOnce(new Error('TASK_OUTCOME_UNKNOWN'));
    await page.write({ operation: 'create', expectedRevision: 0, definition });
    const original = page.pending;
    f.execute.mockRejectedValueOnce(new Error('TASK_AUTHORITY_REQUIRED'));
    await page.refresh();
    expect(page.canInitialize).toBe(true); expect(page.canRetry).toBe(false); expect(page.canReviewPending).toBe(false);
    const calls = f.execute.mock.calls.length;
    expect(await page.retry()).toBe(false); expect(f.execute).toHaveBeenCalledTimes(calls);
    expect(await page.write({ operation: 'initialize' })).toBe(true);
    await vi.waitFor(() => expect(page.ready).toBe(true));
    expect(page.ready).toBe(true); expect(page.pending).toEqual(original); expect(page.journal.held).toBe(true);
    expect(page.notice).toBe('下发成功：设备已确认授权同步；原操作仍需核对，不会自动重提。');
    expect(page.canWrite).toBe(false); expect(page.canRetry).toBe(false); expect(page.canReviewPending).toBe(true);
    expect(f.execute.mock.calls.slice(calls).map(c => c[1].operation)).toEqual(['initialize', 'catalog', 'catalog']);
    page.close(); await page.open(id);
    expect(page.canRetry).toBe(false); expect(page.pending).toEqual(original);
    await page.forget(page.journal); expect(page.canWrite).toBe(true); page.ngOnDestroy();
  });
  it('unknown sync survives reopening; only its original ID is resumed and original write remains held', async () => {
    const f = fixture(), page = f.page(); await page.open(id);
    f.execute.mockRejectedValueOnce(new Error('TASK_OUTCOME_UNKNOWN'));
    await page.write({ operation: 'create', expectedRevision: 0, definition });
    const original = page.pending;
    f.execute.mockRejectedValueOnce(new Error('TASK_AUTHORITY_REQUIRED')); await page.refresh();
    f.execute.mockRejectedValueOnce(new Error('TASK_OUTCOME_UNKNOWN'));
    expect(await page.write({ operation: 'initialize' })).toBe(false);
    const authority = page.journal.authority;
    expect(authority).toBeDefined(); page.close(); await page.open(id);
    expect(page.canInitialize).toBe(true); expect(page.canRetry).toBe(false);
    const calls = f.execute.mock.calls.length;
    f.execute.mockImplementationOnce(async (_, request) => ({ contract: 'device-tasks/1', logicalDeviceId: id,
      requestId: request.requestId, state: 'verified', evidence: 'historical', result: null }));
    expect(await page.write({ operation: 'initialize' })).toBe(true);
    expect(f.execute.mock.calls[calls][1]).toEqual(authority);
    expect(page.notice).toBe('下发成功：授权同步已有历史确认；原操作仍需核对，不会自动重提。');
    expect(page.pending).toEqual(original); expect(page.journal.authority).toBeUndefined();
    page.ngOnDestroy();
  });
  it('a fresh table may be reviewed without attributing a lost sync to successful execution', async () => {
    const f = fixture(), page = f.page(); await page.open(id);
    f.execute.mockRejectedValueOnce(new Error('TASK_OUTCOME_UNKNOWN'));
    await page.write({ operation: 'create', expectedRevision: 0, definition });
    f.execute.mockRejectedValueOnce(new Error('TASK_AUTHORITY_REQUIRED')); await page.refresh();
    f.execute.mockRejectedValueOnce(new Error('TASK_OUTCOME_UNKNOWN'));
    await page.write({ operation: 'initialize' });
    const expected = page.journal; await expect(page.forget(expected)).rejects.toThrow();
    await page.refresh(); expect(page.journal).toEqual(expected);
    const calls = f.execute.mock.calls.length;
    await page.forget(expected); expect(page.canWrite).toBe(true);
    expect(f.execute).toHaveBeenCalledTimes(calls); expect(f.storage.size).toBe(0); page.ngOnDestroy();
  });
  it('an unconfirmed editor write still stays pending and sends no follow-up read', async () => {
    const f = fixture(), editor = f.page(); await editor.open(id); f.execute.mockClear();
    f.execute.mockRejectedValueOnce(new Error('TASK_OUTCOME_UNKNOWN'));
    expect(await editor.write({ operation: 'create', expectedRevision: 0, definition }, false)).toBe(false);
    expect(f.execute).toHaveBeenCalledTimes(1); expect(editor.pending?.operation).toBe('create');
    expect(editor.ready).toBe(false); expect(editor.canWrite).toBe(false); editor.ngOnDestroy();
  });
  it('unknown write survives page close/reopen and fresh reads, retry uses exact original intent', async () => {
    const f = fixture(), first = f.page(); await first.open(id);
    f.execute.mockRejectedValueOnce(new Error('TASK_OUTCOME_UNKNOWN'));
    expect(await first.write({ operation: 'create', expectedRevision: 0, definition })).toBe(false);
    const pending = first.pending; expect(pending?.operation).toBe('create');
    expect(first.canWrite).toBe(false); first.ngOnDestroy();
    const second = f.page(); await second.open(id);
    expect(second.pending).toEqual(pending); expect(second.canReviewPending).toBe(true);
    const count = f.execute.mock.calls.length;
    expect(await second.retry()).toBe(true);
    expect(f.execute.mock.calls[count][1]).toEqual(pending); expect(second.pending).toBeUndefined(); second.ngOnDestroy();
  });
  it('fresh table is required before explicit local forget, which sends no cancellation or new Start', async () => {
    const f = fixture(), page = f.page(); await page.open(id);
    f.execute.mockRejectedValueOnce(new Error('TASK_HISTORY_EXPIRED'));
    await page.write({ operation: 'create', expectedRevision: 0, definition });
    const expected = page.journal; await expect(page.forget(expected)).rejects.toThrow();
    await page.refresh(); const calls = f.execute.mock.calls.length;
    await expect(page.forget({ ...expected, pending: { ...expected.pending!, requestId: base64UrlEncode(new Uint8Array(16).fill(99)) } })).rejects.toThrow();
    await page.forget(expected);
    expect(page.pending).toBeUndefined(); expect(f.execute).toHaveBeenCalledTimes(calls);
    expect(page.notice).toContain('没有被取消'); page.ngOnDestroy();
  });
  it('account epoch change cancels in-flight reads and removes old display but not its pending journal', async () => {
    const f = fixture(), page = f.page(); await page.open(id);
    let release!: (v: TaskResponse) => void;
    f.execute.mockImplementationOnce(async (_, request) => new Promise(resolve => {
      release = () => resolve({ contract: 'device-tasks/1', logicalDeviceId: id, requestId: request.requestId,
        state: 'verified', evidence: 'historical', result: null });
    }));
    const work = page.write({ operation: 'create', expectedRevision: 0, definition });
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    f.data.sessionEpoch++; f.data.authDataChanged.next(); release({} as TaskResponse);
    expect(await work).toBe(false); expect(page.records).toEqual([]); expect(page.ready).toBe(false);
    expect(page.targets).toEqual([]); expect(page.capacity).toBeNull(); expect(page.revision).toBe(0);
    expect(page.pending).toBeUndefined(); expect(f.storage.size).toBe(1); page.ngOnDestroy();
  });
  it('page leave suppresses late refresh, while token refresh in the same epoch does not reset the page', async () => {
    const f = fixture(), page = f.page(); await page.open(id);
    f.data.authDataChanged.next(); expect(page.ready).toBe(true);
    let complete!: () => void;
    f.execute.mockImplementationOnce(async (_, request) => new Promise(resolve => {
      complete = () => resolve({ contract: 'device-tasks/1', logicalDeviceId: id, requestId: request.requestId,
        state: 'verified', evidence: 'historical', result: null });
    }));
    const work = page.refresh(); page.close(); complete(); await work;
    expect(page.ready).toBe(false); expect(page.records).toEqual([]); expect(page.busy).toBe(false); page.ngOnDestroy();
  });
  it('denies preview/shared/gateway/absent pages without any network request', async () => {
    for (const patch of [{ config: { mode: 'bbp2', isPreview: true } }, { config: { mode: 'bbp2', isShared: true } },
      { config: { mode: 'bbp2', disabled: true } }, { config: { mode: 'json' } },
      { config: { mode: 'bbp2' }, gatewayRouted: true }, { config: { mode: 'bbp2' }, deviceType: 'ble' },
      { config: { mode: 'bbp2' }, deviceType: 'edge-hub' }]) {
      const f = fixture(); Object.assign(f.data.device.dict[id], patch);
      const page = f.page(); await page.open(id); expect(page.ready).toBe(false); expect(f.execute).not.toHaveBeenCalled(); page.ngOnDestroy();
    }
    const f = fixture(), page = f.page(); await page.open('device_absent');
    expect(page.ready).toBe(false); expect(page.capacity).toBeNull(); expect(f.execute).not.toHaveBeenCalled(); page.ngOnDestroy();
  });
  it('refuses stale CAS and noncatalog target before journal/network I/O; readonly refresh failure is not an empty table', async () => {
    const f = fixture(), page = f.page(); await page.open(id); const calls = f.execute.mock.calls.length;
    await expect(page.write({ operation: 'create', expectedRevision: 10, definition })).rejects.toThrow('TASK_TABLE_CHANGED');
    await expect(page.write({ operation: 'create', expectedRevision: 0, definition: { ...definition, key: 'guess' } })).rejects.toThrow('TASK_TARGET_UNAVAILABLE');
    expect(f.execute).toHaveBeenCalledTimes(calls); expect(f.storage.size).toBe(0);
    f.execute.mockRejectedValueOnce(new Error('offline')); await page.refresh();
    expect(page.ready).toBe(false); expect(page.canInitialize).toBe(false); expect(page.capacity).toBeNull();
    expect(page.revision).toBe(0); expect(page.records).toEqual([]); expect(page.targets).toEqual([]); page.ngOnDestroy();
  });
  it('storage failure blocks management rather than sending a request without a recoverable ID', async () => {
    const f = fixture(), page = f.page(); await page.open(id);
    vi.spyOn(f.storage, 'set').mockImplementationOnce(() => { throw new Error('quota'); });
    const calls = f.execute.mock.calls.length;
    expect(await page.write({ operation: 'create', expectedRevision: 0, definition })).toBe(false);
    expect(f.execute).toHaveBeenCalledTimes(calls); expect(page.error).not.toBe(''); page.ngOnDestroy();
  });
});
