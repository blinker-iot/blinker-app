import '@angular/compiler';
import { Subject } from 'rxjs';
import { DeviceTimerPage } from './device-timer.page';
import { TimerService } from './timer.service';
import { TimingEditPage } from './timing-edit/timing-edit';
import { TaskStatusComponent } from './task-status.component';
import { taskErrorText, taskProgressText, taskScheduleText, taskTargets, taskValue } from './device-timer.models';
import { TaskRecord } from '../../../core/device-v2/tasks/contract';

const record: TaskRecord = { taskId: 7, definitionRevision: 2, consumedUtcMillis: 0, startSequence: 0, progress: 0,
  definition: { enabled: true, key: 'power', valueType: 'boolean', value: true, schedule: { kind: 'countdown', durationMillis: 3000 } } };
function setup(routeId = 'task-7') {
  const timer = { generation: 1, id: 'device_a', ready: true, busy: false, canWrite: true, capacity: 4 as number | null, revision: 2,
    targets: [{ key: 'power', valueType: 'boolean' }, { key: 'level', valueType: 'uint' }],
    records: structuredClone([record]), deviceName: 'test', notice: '设备已确认本次管理操作；不代表到期动作或物理输出已完成。', open: vi.fn(async () => undefined),
    close: vi.fn(), write: vi.fn(async () => true), retry: vi.fn(async () => true), forget: vi.fn(),
    canInitialize: false, canReviewPending: false, canRetry: true, pending: undefined as any, journal: { held: false } as any,
    get canCreate() { return this.canWrite && this.capacity !== null && !!this.targets.length && this.records.length < this.capacity; } };
  const nav = { navigateBack: vi.fn(async () => true) }, router = { navigate: vi.fn(async () => true) };
  const route = { snapshot: { paramMap: { get: (name: string) => name === 'id' ? 'device_a' : routeId } } };
  const dismissal = vi.fn(async () => ({ role: 'confirm' }));
  const alerts = { create: vi.fn(async (_options: { header: string; message: string; buttons: unknown[] }) => ({ present: vi.fn(async () => undefined), onDidDismiss: dismissal })) };
  const notices = { showToast: vi.fn(async () => undefined) };
  return { timer, nav, router, route, alerts, dismissal, notices,
    editor: new TimingEditPage(timer as any, route as any, nav as any, alerts as any, notices as any),
    list: new DeviceTimerPage(timer as any, route as any, router as any, alerts as any) };
}

describe('once task wall time', () => {
  beforeEach(() => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.UTC(2031, 0, 1));
    return () => { now.mockRestore(); };
  });
  it('keeps the original instant when only the action changes, including the second 01:30 in Los Angeles', async () => {
    const f = setup();
    const schedule = { kind: 'once' as const, utcMillis: Date.parse('2032-11-07T09:30:00.120Z') };
    f.timer.records[0].definition.schedule = schedule;
    await f.editor.ionViewWillEnter();
    f.editor.dateTime = f.editor.dateTime.replace(/\.120$/, '.12'); // datetime-local may trim zeros.
    f.editor.value = false;
    await f.editor.save();
    expect(f.timer.write).toHaveBeenCalledExactlyOnceWith({ operation: 'replace', taskId: 7, expectedRevision: 2,
      definition: { ...record.definition, value: false, schedule } }, false);
  });
  it('retains an unchanged date after a phone timezone change, but interprets an edit in the new zone', async () => {
    const f = setup();
    const schedule = { kind: 'once' as const, utcMillis: Date.parse('2032-08-11T10:30:00.000Z') };
    f.timer.records[0].definition.schedule = schedule;
    const offset = new Date(schedule.utcMillis).getTimezoneOffset();
    const prior = vi.spyOn(Date.prototype, 'getTimezoneOffset').mockReturnValue(offset + 60);
    try { await f.editor.ionViewWillEnter(); } finally { prior.mockRestore(); }
    f.editor.dateTime = f.editor.dateTime.slice(0, 16);
    expect(f.editor.definition().schedule).toEqual(schedule);
    f.editor.dateTime = '2032-08-13T17:20:14.056';
    expect(f.editor.definition().schedule).toEqual({ kind: 'once', utcMillis: new Date(2032, 7, 13, 17, 20, 14, 56).getTime() });
  });
  it('blocks calendar overflow and local times skipped by a daylight saving transition before writing', async () => {
    const f = setup('new'); await f.editor.ionViewWillEnter(); f.editor.kind = 'once';
    f.editor.dateTime = '2032-02-30T13:00';
    await f.editor.save();
    expect(f.timer.write).not.toHaveBeenCalled();
    expect(f.editor.error).toBe('所选日期或时间在手机当前时区不存在，请重新选择。');
    f.editor.error = '';
    f.editor.dateTime = '2032-03-14T02:30';
    const local = new Date(2032, 2, 14, 2, 30);
    if (local.getHours() !== 2 || local.getMinutes() !== 30) {
      await f.editor.save();
      expect(f.timer.write).not.toHaveBeenCalled();
      expect(f.editor.error).toBe('所选日期或时间在手机当前时区不存在，请重新选择。');
    } else {
      expect(f.editor.definition().schedule).toEqual({ kind: 'once', utcMillis: local.getTime() });
    }
  });
});

describe('V2 task pages', () => {
  it.each(['unknown', 'cancel', 'replaced', 'account', 'confirmed'])(
    'ends only the exact unissued authorization after explicit review: %s', async outcome => {
      const f = setup(), status = new TaskStatusComponent(f.alerts as any);
      const original = { pending: { operation: 'initialize', requestId: 'original' }, held: true };
      const timer = Object.assign(f.timer, { journal: original, canCheckAuthority: true,
        checkAuthority: vi.fn(async () => outcome !== 'unknown'), releaseAuthority: vi.fn(async () => undefined) });
      status.timer = timer as any;
      f.dismissal.mockImplementationOnce(async () => {
        if (outcome === 'replaced') timer.journal = structuredClone(original);
        if (outcome === 'account') timer.generation++;
        return { role: outcome === 'cancel' ? 'cancel' : 'confirm' };
      });
      await status.checkAuthority();
      expect(timer.checkAuthority).toHaveBeenCalledExactlyOnceWith(original);
      expect(f.alerts.create).toHaveBeenCalledTimes(outcome === 'unknown' ? 0 : 1);
      if (outcome === 'confirmed') expect(timer.releaseAuthority).toHaveBeenCalledExactlyOnceWith(original, true);
      else expect(timer.releaseAuthority).not.toHaveBeenCalled();
      expect(timer.write).not.toHaveBeenCalled();
      expect(timer.retry).not.toHaveBeenCalled();
      expect(timer.forget).not.toHaveBeenCalled();
    });

  it('keeps the exact confirmed feedback visible through editor navigation without waiting for list reads', async () => {
    for (const notice of ['设备已确认本次管理操作；不代表到期动作或物理输出已完成。', '原请求已有历史确认；仍需新鲜查询核对当前任务。']) {
      const f = setup('new'); await f.editor.ionViewWillEnter(); f.timer.notice = notice;
      await f.editor.save();
      expect(f.notices.showToast).toHaveBeenCalledExactlyOnceWith(notice, 3000);
      expect(f.nav.navigateBack).toHaveBeenCalledOnce();
      expect(f.timer.write).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ operation: 'create' }), false);
    }
  });
  it('does not show confirmation or navigate on an unconfirmed write, and a toast failure cannot retry a confirmed write', async () => {
    const unknown = setup('new'); await unknown.editor.ionViewWillEnter(); unknown.timer.write.mockResolvedValueOnce(false);
    await unknown.editor.save(); expect(unknown.notices.showToast).not.toHaveBeenCalled(); expect(unknown.nav.navigateBack).not.toHaveBeenCalled();
    const confirmed = setup('new'); await confirmed.editor.ionViewWillEnter(); confirmed.notices.showToast.mockRejectedValueOnce(new Error('presentation'));
    await confirmed.editor.save(); expect(confirmed.nav.navigateBack).toHaveBeenCalledOnce(); expect(confirmed.timer.write).toHaveBeenCalledOnce();
  });
  it.each(['new', 'task-7'])('drops a corrected form error before an offline write in %s', async route => {
    const f = setup(route);
    const timer = Object.assign(f.timer, { error: '' });
    await f.editor.ionViewWillEnter();
    f.editor.seconds = 0;
    await f.editor.save();
    const invalid = taskErrorText(new Error('TASK_CONTRACT_INVALID'));
    expect(f.editor.error).toBe(invalid);
    f.editor.seconds = 3;
    timer.canWrite = false;
    await f.editor.save();
    expect(f.editor.error).toBe(invalid);
    expect(timer.write).not.toHaveBeenCalled();
    timer.canWrite = true;
    const offline = taskErrorText(new Error('TASK_DEVICE_OFFLINE'));
    let errorDuringWrite: string | undefined;
    timer.write.mockImplementationOnce(async () => {
      errorDuringWrite = f.editor.error;
      timer.ready = false;
      timer.error = offline;
      return false;
    });
    await f.editor.save();
    expect(errorDuringWrite).toBe('');
    expect(f.editor.error).toBe('');
    expect(timer.error).toBe(offline);
    expect(timer.write).toHaveBeenCalledOnce();
    expect(f.nav.navigateBack).not.toHaveBeenCalled();
    expect(f.notices.showToast).not.toHaveBeenCalled();
  });
  it('shows a new save rejection after correcting the form', async () => {
    const f = setup(); await f.editor.ionViewWillEnter();
    f.editor.seconds = 0; await f.editor.save();
    f.editor.seconds = 3;
    const changed = new Error('TASK_TABLE_CHANGED');
    f.timer.write.mockRejectedValueOnce(changed);
    await f.editor.save();
    expect(f.editor.error).toBe(taskErrorText(changed));
    expect(f.timer.write).toHaveBeenCalledOnce();
    expect(f.nav.navigateBack).not.toHaveBeenCalled();
  });
  it('keeps a form error on delete cancellation but clears it before confirmed removal', async () => {
    const f = setup(); await f.editor.ionViewWillEnter();
    f.editor.seconds = 0; await f.editor.save();
    f.dismissal.mockResolvedValueOnce({ role: 'cancel' });
    await f.editor.deleteTask();
    expect(f.editor.error).toBe(taskErrorText(new Error('TASK_CONTRACT_INVALID')));
    expect(f.timer.write).not.toHaveBeenCalled();
    f.timer.write.mockResolvedValueOnce(false);
    await f.editor.deleteTask();
    expect(f.editor.error).toBe('');
    expect(f.timer.write).toHaveBeenCalledExactlyOnceWith(
      { operation: 'remove', expectedRevision: 2, taskId: 7 }, false);
    expect(f.nav.navigateBack).not.toHaveBeenCalled();
  });
  it.each(['cancelled', 'rejected'])('keeps a confirmed write distinct from a %s return to the list', async failure => {
    const f = setup(); await f.editor.ionViewWillEnter();
    if (failure === 'cancelled') f.nav.navigateBack.mockResolvedValueOnce(false);
    else f.nav.navigateBack.mockRejectedValueOnce(new Error('navigation'));
    await f.editor.save();
    expect(f.editor.error).toContain('手动返回');
    expect(f.editor.error).not.toContain('未能确认');
    expect(f.notices.showToast).toHaveBeenCalledExactlyOnceWith(f.timer.notice, 3000);
    expect(f.timer.write).toHaveBeenCalledOnce();
    expect(f.nav.navigateBack).toHaveBeenCalledOnce();
  });
  it('does not let a late navigation failure replace the next editor error', async () => {
    const f = setup(); await f.editor.ionViewWillEnter();
    f.nav.navigateBack.mockImplementationOnce(async () => {
      f.editor.ionViewWillLeave();
      await f.editor.ionViewWillEnter();
      f.editor.seconds = 0;
      await f.editor.save();
      throw new Error('late navigation');
    });
    await f.editor.save();
    expect(f.editor.error).toBe(taskErrorText(new Error('TASK_CONTRACT_INVALID')));
    expect(f.timer.write).toHaveBeenCalledOnce();
  });
  it.each([['save', 'confirmed'], ['delete', 'confirmed'], ['save', 'rejected'], ['delete', 'rejected']])(
    'ignores a delayed %s result after the real timer service has %s the write for another device', async (action, outcome) => {
      const f = setup();
      const data = { auth: { uuid: 'owner' }, sessionEpoch: 1, authDataChanged: new Subject<void>(),
        device: { dict: { device_a: { config: { mode: 'bbp2' } }, device_b: { config: { mode: 'bbp2' } } } } };
      const client = {
        carrierFor: () => 'cloud-v1',
        inspect: async () => ({ held: false }),
        snapshot: async () => ({ catalog: { capacity: 4, targets: [{ key: 'power', valueType: 'boolean' }] },
          table: { revision: 2, records: structuredClone([record]) } }),
        submit: vi.fn(async () => ({ evidence: 'fresh' })),
      };
      const timer = new TimerService(client as any, data as any, { load: () => undefined } as any);
      const editor = new TimingEditPage(timer, f.route as any, f.nav as any, f.alerts as any, f.notices as any);
      try {
        await editor.ionViewWillEnter();
        const write = timer.write.bind(timer);
        let settled: unknown;
        // Delay delivery to the editor only after the service has decided the result.
        const call = vi.spyOn(timer, 'write').mockImplementationOnce(async (...args) => {
          if (outcome === 'rejected') timer.revision++;
          try {
            const confirmed = await write(...args);
            settled = confirmed;
            return confirmed;
          } catch (error) {
            settled = error;
            throw error;
          } finally {
            editor.ionViewWillLeave();
            f.route.snapshot.paramMap.get = name => name === 'id' ? 'device_b' : 'task-7';
            await editor.ionViewWillEnter();
            timer.notice = 'device B notice';
            editor.error = 'device B error';
          }
        });
        if (action === 'save') await editor.save(); else await editor.deleteTask();
        expect(call).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
          operation: action === 'save' ? 'replace' : 'remove', taskId: 7, expectedRevision: 2,
        }), false);
        expect(settled).toEqual(outcome === 'confirmed' ? true : new Error('TASK_TABLE_CHANGED'));
        expect(client.submit).toHaveBeenCalledTimes(outcome === 'confirmed' ? 1 : 0);
        expect(editor.id).toBe('device_b');
        expect(editor.canSave).toBe(true);
        expect(editor.error).toBe('device B error');
        expect(f.notices.showToast).not.toHaveBeenCalled();
        expect(f.nav.navigateBack).not.toHaveBeenCalled();
      } finally { timer.ngOnDestroy(); }
    });
  it.each(['reentry', 'service', 'device', 'grant', 'revision'])(
    'keeps confirmed writes bound to the submitting view, independent of table changes: %s', async change => {
      const f = setup('new'), timer = Object.assign(f.timer, { editScope: {} });
      await f.editor.ionViewWillEnter();
      timer.write.mockImplementationOnce(async () => {
        if (change === 'reentry') { f.editor.ionViewWillLeave(); await f.editor.ionViewWillEnter(); }
        if (change === 'service') timer.generation++;
        if (change === 'device') timer.id = 'device_b';
        if (change === 'grant') timer.editScope = {};
        if (change === 'revision') { timer.revision++; timer.ready = false; timer.canWrite = false; }
        return true;
      });
      await f.editor.save();
      expect(timer.write).toHaveBeenCalledOnce();
      expect(f.notices.showToast).toHaveBeenCalledTimes(change === 'revision' ? 1 : 0);
      expect(f.nav.navigateBack).toHaveBeenCalledTimes(change === 'revision' ? 1 : 0);
      expect(f.editor.error).toBe('');
    });
  it('explains that countdown starts at device acceptance and persistence rather than the phone click', async () => {
    const f = setup(); await f.list.change(record, 'start');
    expect(f.alerts.create.mock.calls[0][0]).toMatchObject({ message: expect.stringContaining('设备接受并持久化开始请求后才起算') });
    expect(f.alerts.create.mock.calls[0][0].message).not.toContain('从现在重新计时');
  });
  it('uses the service creation gate and keeps full-table editing/removal available', async () => {
    const f = setup('new'); await f.editor.ionViewWillEnter();
    f.timer.capacity = null; f.list.addTask(); await f.editor.save();
    expect(f.router.navigate).not.toHaveBeenCalled(); expect(f.timer.write).not.toHaveBeenCalled();
    f.timer.capacity = 1; f.list.addTask(); expect(f.editor.canSave).toBe(false);
    expect(f.router.navigate).not.toHaveBeenCalled();
    const edit = setup(); await edit.editor.ionViewWillEnter(); edit.timer.capacity = 1;
    expect(edit.editor.canSave).toBe(true);
    edit.list.editTask(record); expect(edit.router.navigate).toHaveBeenCalled();
    edit.timer.targets = []; expect(edit.editor.canSave).toBe(false);
    await edit.editor.deleteTask();
    expect(edit.timer.write).toHaveBeenCalledExactlyOnceWith({ operation: 'remove', expectedRevision: 2, taskId: 7 }, false);
  });

  it.each(['view', 'revision', 'read-only'])('rejects editor deletion when the confirmation outlives the %s', async change => {
    const f = setup();
    await f.editor.ionViewWillEnter();
    f.dismissal.mockImplementationOnce(async () => {
      if (change === 'view') f.timer.generation++;
      if (change === 'revision') f.timer.revision++;
      if (change === 'read-only') f.timer.canWrite = false;
      return { role: 'confirm' };
    });
    await f.editor.deleteTask();
    expect(f.alerts.create).toHaveBeenCalledOnce();
    expect(f.timer.write).not.toHaveBeenCalled();
    expect(f.nav.navigateBack).not.toHaveBeenCalled();
    if (change === 'revision') expect(f.editor.error).toContain('重新载入');
  });

  it.each(['create', 'present', 'shown'].flatMap(phase =>
    ['editor', 'list', 'authority'].map(source => ({ phase, source }))))(
    'retires a $source dialog at $phase and refuses a second tap', async ({ phase, source }) => {
    const f = setup();
    const status = new TaskStatusComponent(f.alerts as any);
    status.timer = f.timer as any;
    f.timer.canInitialize = source === 'authority';
    const view = source === 'editor' ? f.editor : f.list;
    const request = () => source === 'editor' ? f.editor.deleteTask()
      : source === 'list' ? f.list.change(record, 'start') : status.initialize();
    await view.ionViewWillEnter();
    let resume!: () => void, started!: () => void;
    const pending = new Promise<void>(resolve => { resume = resolve; });
    const ready = new Promise<void>(resolve => { started = resolve; });
    const waitAt = async (step: string) => {
      if (step === phase) { started(); await pending; }
    };
    const dialog = {
      present: vi.fn(async () => waitAt('present')),
      onDidDismiss: vi.fn(async () => { await waitAt('shown'); return { role: 'confirm' }; }),
      remove: vi.fn(), dismiss: vi.fn(async () => true),
    };
    f.alerts.create.mockImplementation(async () => { await waitAt('create'); return dialog; });
    const first = request();
    await ready;
    const second = request();
    view.ionViewWillLeave();
    await view.ionViewWillEnter();
    const closedOnLeave = dialog.dismiss.mock.calls.length;
    resume();
    await Promise.all([first, second]);
    expect(f.alerts.create).toHaveBeenCalledOnce();
    if (phase === 'create') {
      expect(dialog.present).not.toHaveBeenCalled();
      expect(dialog.remove).toHaveBeenCalledOnce();
    } else {
      if (phase === 'shown') expect(closedOnLeave).toBe(1);
      expect(dialog.dismiss).toHaveBeenCalledExactlyOnceWith(undefined, 'cancel');
    }
    expect(f.timer.write).not.toHaveBeenCalled();
    expect(f.nav.navigateBack).not.toHaveBeenCalled();
    expect(f.notices.showToast).not.toHaveBeenCalled();
  });

  it.each(['account', 'device'])('dismisses the active task prompt on %s loss without waiting for navigation', async loss => {
    const f = setup(), authDataChanged = new Subject<void>(), deviceDataLoader = new Subject<boolean>();
    const data = { auth: { uuid: 'owner' }, sessionEpoch: 1, authDataChanged, deviceDataLoader,
      device: { dict: { device_a: { config: { mode: 'bbp2', disabled: false } } } } };
    const client = { carrierFor: () => 'cloud-v1', inspect: async () => ({ held: false }),
      snapshot: async () => ({ catalog: { capacity: 4, targets: [{ key: 'power', valueType: 'boolean' }] },
        table: { revision: 2, records: structuredClone([record]) } }), submit: vi.fn() };
    const timer = new TimerService(client as any, data as any, { load: () => undefined } as any);
    const page = new DeviceTimerPage(timer, f.route as any, f.router as any, f.alerts as any);
    let shown!: () => void, resolve!: (value: { role: string }) => void;
    const ready = new Promise<void>(done => { shown = done; });
    const pending = new Promise<{ role: string }>(done => { resolve = done; });
    const dialog = { present: vi.fn(async () => undefined), onDidDismiss: vi.fn(async () => { shown(); return pending; }),
      dismiss: vi.fn(async () => true) };
    f.alerts.create.mockResolvedValueOnce(dialog);
    try {
      await timer.open('device_a');
      expect(timer.canWrite).toBe(true);
      const work = page.change(record, 'enable');
      await ready;
      if (loss === 'account') { data.sessionEpoch++; authDataChanged.next(); }
      else { data.device.dict.device_a.config.disabled = true; deviceDataLoader.next(true); }
      expect(dialog.dismiss).toHaveBeenCalledExactlyOnceWith(undefined, 'cancel');
      resolve({ role: 'confirm' });
      await work;
      expect(client.submit).not.toHaveBeenCalled();
    } finally { timer.ngOnDestroy(); }
  });
  it('allows a single new list confirmation after presentation fails, without an automatic write', async () => {
    const f = setup();
    f.alerts.create.mockRejectedValueOnce(new Error('presentation failed'));
    await f.list.change(record, 'start');
    expect(f.timer.write).not.toHaveBeenCalled();
    await Promise.all([f.list.change(record, 'enable'), f.list.change(record, 'start')]);
    expect(f.alerts.create).toHaveBeenCalledTimes(2);
    expect(f.timer.write).toHaveBeenCalledExactlyOnceWith({ operation: 'enable', taskId: 7, enabled: false, expectedRevision: 2 });
  });

  it('releases the delete prompt after a presentation failure without dispatching the operation', async () => {
    const f = setup();
    await f.editor.ionViewWillEnter();
    f.alerts.create.mockRejectedValueOnce(new Error('presentation failed'));
    await f.editor.deleteTask();
    expect(f.editor.error).toContain('删除确认');
    expect(f.timer.write).not.toHaveBeenCalled();
    await f.editor.deleteTask();
    expect(f.timer.write).toHaveBeenCalledOnce();
  });

  it('explains a changed table before opening a stale delete dialog', async () => {
    const f = setup();
    await f.editor.ionViewWillEnter();
    f.timer.revision++;
    await f.editor.deleteTask();
    expect(f.alerts.create).not.toHaveBeenCalled();
    expect(f.timer.write).not.toHaveBeenCalled();
    expect(f.editor.error).toContain('重新载入');
    f.editor.loadForm();
    expect(f.editor.error).toBe('');
    await f.editor.deleteTask();
    expect(f.timer.write).toHaveBeenCalledExactlyOnceWith({ operation: 'remove', taskId: 7, expectedRevision: 3 }, false);
  });

  it('distinguishes cloud link readiness from device policy and does not promise rollback', () => {
    expect(taskErrorText({ error: { errorCode: 'TASK_DEVICE_OFFLINE' } })).toContain('不会自动重发');
    expect(taskErrorText({ error: { errorCode: 'TASK_CONNECTION_NOT_READY' } })).toContain('不是设备任务额度或冷却限制');
    expect(taskErrorText({ code: 'TASK_CONNECTION_CHANGED' })).toContain('原未确认请求仍保留');
    expect(taskErrorText({ code: 'TASK_CONNECTION_AMBIGUOUS' })).toContain('不会自动选择连接');
  });

  it('does not promise future execution or infer a skipped result from an empty calendar progress', () => {
    expect(taskProgressText(record)).toBe('已启用 · 等待手动开始');
    for (const schedule of [
      { kind: 'once' as const, utcMillis: 946684800000 },
      { kind: 'once' as const, utcMillis: 4102444799999 },
      { kind: 'weekly' as const, minuteOfDay: 0, weekdays: 127, utcOffsetMinutes: 480 },
    ]) {
      const calendar = { ...record, definition: { ...record.definition, schedule } };
      expect(taskProgressText(calendar)).toBe('已启用 · 尚无执行记录');
      expect(taskProgressText({ ...calendar, progress: 5 })).toBe('已启用 · 本次已跳过');
    }
  });
  it('uses stable task IDs, opens/closes the view, and does not translate old array-index links', async () => {
    const f = setup(); await f.editor.ionViewWillEnter(); expect(f.editor.taskId).toBe(7);
    expect(f.editor.taskNotFound).toBe(false); expect(f.editor.seconds).toBe(3);
    f.list.ionViewWillEnter(); f.list.editTask(record); expect(f.router.navigate).toHaveBeenCalledWith(['/device-manager/device_a/timer/task-7']);
    f.editor.ionViewWillLeave(); f.list.ionViewWillLeave(); expect(f.timer.close).toHaveBeenCalledTimes(2);
    expect(f.editor.formLoaded).toBe(false);
    for (const id of ['timing-0', 'countdown', 'loop-0', '0', 'task-0', 'task-4294967296']) {
      const page = setup(id).editor; await page.ionViewWillEnter(); expect(page.taskNotFound).toBe(true);
    }
  });
  it('saves a typed definition only; no Start/optimistic data mutation, and no navigation before confirmation', async () => {
    const f = setup('new'); await f.editor.ionViewWillEnter();
    f.editor.seconds = 15; f.editor.value = false;
    f.timer.write.mockResolvedValueOnce(false); await f.editor.save();
    expect(f.nav.navigateBack).not.toHaveBeenCalled(); expect(f.timer.records).toEqual([record]);
    expect(f.timer.write).toHaveBeenCalledWith({ operation: 'create', expectedRevision: 2, definition: {
      schedule: { kind: 'countdown', durationMillis: 15000 }, enabled: true, key: 'power', valueType: 'boolean', value: false } }, false);
    await f.editor.save(); expect(f.nav.navigateBack).toHaveBeenCalledTimes(1);
    expect(f.timer.write.mock.calls.every(c => (c as any)[0].operation === 'create')).toBe(true);
  });
  it('keeps form CAS stable after a refresh until the user explicitly reloads', async () => {
    const f = setup(); await f.editor.ionViewWillEnter();
    f.editor.seconds = 12; f.editor.value = false;
    f.timer.revision = 9; f.timer.records[0].definition.schedule = { kind: 'countdown', durationMillis: 4000 };
    expect(f.editor.seconds).toBe(12); expect(f.editor.value).toBe(false); expect(f.editor.revision).toBe(2);
    await f.editor.save();
    expect(f.timer.write).toHaveBeenCalledWith(expect.objectContaining({ operation: 'replace', taskId: 7, expectedRevision: 2 }), false);
    f.editor.loadForm(); expect(f.editor.revision).toBe(9); expect(f.editor.seconds).toBe(4); expect(f.editor.value).toBe(true);
  });
  it.each(['new', 'task-7'])('discards the whole schedule draft only on explicit reload for %s', async routeId => {
    const f = setup(routeId); await f.editor.ionViewWillEnter();
    const offset = f.editor.utcOffsetMinutes;
    f.editor.kind = 'weekly'; f.editor.weekdays = 64; f.editor.time = '23:50'; f.editor.utcOffsetMinutes = -210;
    f.editor.seconds = 12; f.editor.dateTime = '2032-05-06T10:00'; f.editor.enabled = false;
    f.editor.selectTarget('level'); f.editor.value = '25';
    f.timer.revision = 9;
    expect(f.editor.definition()).toEqual({ key: 'level', valueType: 'uint', value: 25, enabled: false,
      schedule: { kind: 'weekly', minuteOfDay: 1430, weekdays: 64, utcOffsetMinutes: -210 } });
    f.editor.loadForm();
    expect(f.editor.revision).toBe(9);
    expect(f.editor.definition()).toEqual(routeId === 'new'
      ? { key: 'power', valueType: 'boolean', value: false, enabled: true, schedule: { kind: 'countdown', durationMillis: 1800000 } }
      : record.definition);
    expect(f.editor.dateTime).toBe('');
    f.editor.kind = 'weekly';
    expect(f.editor.definition().schedule).toEqual({ kind: 'weekly', minuteOfDay: 480, weekdays: 31, utcOffsetMinutes: offset });
    expect(f.timer.write).not.toHaveBeenCalled();
  });
  it.each(['task-7', 'new'])('recovers a failed first query through an explicit form load for %s', async routeId => {
    const f = setup(routeId); f.timer.ready = false;
    await f.editor.ionViewWillEnter(); expect(f.editor.formLoaded).toBe(false);
    f.timer.ready = true;
    expect(f.editor.taskNotFound).toBe(false); expect(f.editor.canSave).toBe(false);
    await f.editor.save(); expect(f.timer.write).not.toHaveBeenCalled();
    f.editor.loadForm(); expect(f.editor.formLoaded).toBe(true); expect(f.editor.revision).toBe(2);
    expect(f.editor.key).toBe('power'); expect(f.editor.canSave).toBe(true);
  });
  it('does not confuse an unloaded existing task with a genuinely missing or invalid task route', async () => {
    for (const routeId of ['task-7', 'timing-0']) {
      const f = setup(routeId); f.timer.ready = false; await f.editor.ionViewWillEnter();
      f.timer.records = []; f.timer.ready = true;
      expect(f.editor.taskNotFound).toBe(true);
      f.editor.loadForm(); expect(f.editor.formLoaded).toBe(false); expect(f.editor.canSave).toBe(false);
      await f.editor.save(); await f.editor.deleteTask(); expect(f.timer.write).not.toHaveBeenCalled();
    }
    const f = setup(); await f.editor.ionViewWillEnter();
    f.timer.records = []; expect(f.editor.taskNotFound).toBe(true); expect(f.editor.canSave).toBe(false);
    await f.editor.deleteTask(); expect(f.alerts.create).not.toHaveBeenCalled(); expect(f.timer.write).not.toHaveBeenCalled();
  });
  it('weekly input is Monday bit0 with explicit fixed offset, no implicit Sunday remapping', async () => {
    const f = setup('new'); await f.editor.ionViewWillEnter();
    f.editor.kind = 'weekly'; f.editor.time = '08:05'; f.editor.weekdays = 0;
    f.editor.toggleDay(0, true); f.editor.toggleDay(6, true); f.editor.utcOffsetMinutes = 480;
    expect(f.editor.definition().schedule).toEqual({ kind: 'weekly', minuteOfDay: 485, weekdays: 65, utcOffsetMinutes: 480 });
    expect(f.editor.daySelected(1)).toBe(false);
    f.editor.time = '25:00'; expect(() => f.editor.definition()).toThrow();
  });
  it.each([[0.001, 1], [1.001, 1001], [1.003, 1003], [1.015, 1015], [2147483.647, 0x7fffffff]])
    ('preserves exact millisecond countdown input %s seconds as %s milliseconds', async (seconds, millis) => {
      const f = setup('new'); await f.editor.ionViewWillEnter(); f.editor.seconds = seconds;
      expect(f.editor.definition().schedule).toEqual({ kind: 'countdown', durationMillis: millis });
      await f.editor.save();
      expect(f.timer.write).toHaveBeenCalledExactlyOnceWith({ operation: 'create', expectedRevision: 2,
        definition: { ...record.definition, schedule: { kind: 'countdown', durationMillis: millis }, value: false } }, false);
    });
  it.each([0, -1, 0.0001, 1.0001, 1.0000000000001, 2147483.648, NaN, Infinity, null, '', '1.001'])
    ('rejects invalid/sub-millisecond countdown %s without sending or changing the table', async seconds => {
      const f = setup('new'); await f.editor.ionViewWillEnter(); f.editor.seconds = seconds as any;
      expect(() => f.editor.definition()).toThrow('TASK_CONTRACT_INVALID');
      await f.editor.save();
      expect(f.timer.write).not.toHaveBeenCalled(); expect(f.timer.ready).toBe(true);
      expect(f.timer.records).toEqual([record]); expect(f.nav.navigateBack).not.toHaveBeenCalled();
    });
  it.each([null, undefined, '', ' ', '0', NaN, Infinity, 0.5, -721, 841])
    ('rejects missing/non-numeric/out-of-range weekly offset %s instead of assuming UTC', async offset => {
      const f = setup('new'); await f.editor.ionViewWillEnter(); f.editor.kind = 'weekly';
      f.editor.utcOffsetMinutes = offset as any;
      expect(() => f.editor.definition()).toThrow('TASK_CONTRACT_INVALID');
      await f.editor.save(); expect(f.timer.write).not.toHaveBeenCalled(); expect(f.timer.ready).toBe(true);
      expect(f.nav.navigateBack).not.toHaveBeenCalled();
    });
  it.each([-720, 0, 840])('accepts an explicit fixed weekly UTC offset %s', async offset => {
    const f = setup('new'); await f.editor.ionViewWillEnter(); f.editor.kind = 'weekly';
    f.editor.utcOffsetMinutes = offset;
    expect(f.editor.definition().schedule).toEqual({ kind: 'weekly', minuteOfDay: 480, weekdays: 31, utcOffsetMinutes: offset });
  });
  it('UTC default offset creates a valid weekly definition without editing the timezone', async () => {
    const offset = vi.spyOn(Date.prototype, 'getTimezoneOffset').mockReturnValue(0);
    try {
      const f = setup('new'); await f.editor.ionViewWillEnter(); f.editor.kind = 'weekly';
      expect(Object.is(f.editor.utcOffsetMinutes, -0)).toBe(false);
      expect(f.editor.definition().schedule).toEqual({ kind: 'weekly', minuteOfDay: 480, weekdays: 31, utcOffsetMinutes: 0 });
      f.editor.utcOffsetMinutes = -0;
      expect(() => f.editor.definition()).toThrow('TASK_CONTRACT_INVALID');
      expect(f.timer.write).not.toHaveBeenCalled();
    } finally { offset.mockRestore(); }
  });
  it('UTC default offset saves the original typed weekly intent without changing the table or starting it', async () => {
    const offset = vi.spyOn(Date.prototype, 'getTimezoneOffset').mockReturnValue(0);
    try {
      const f = setup('new'); await f.editor.ionViewWillEnter(); f.editor.kind = 'weekly';
      await f.editor.save();
      expect(f.editor.error).toBe('');
      expect(f.timer.write).toHaveBeenCalledExactlyOnceWith({ operation: 'create', expectedRevision: 2,
        definition: { ...record.definition, schedule: { kind: 'weekly', minuteOfDay: 480, weekdays: 31, utcOffsetMinutes: 0 }, value: false } }, false);
      expect(f.nav.navigateBack).toHaveBeenCalledExactlyOnceWith('/device-manager/device_a/timer');
      expect(f.timer.records).toEqual([record]);
    } finally { offset.mockRestore(); }
  });
  it('preserves once UTC and weekly fixed offset through editing, and deletion leaves the sole read to the list', async () => {
    const f = setup();
    const utcMillis = Date.now() + 86400000;
    f.timer.records[0].definition.schedule = { kind: 'once', utcMillis };
    await f.editor.ionViewWillEnter(); expect(f.editor.definition().schedule).toEqual({ kind: 'once', utcMillis });
    const weekly = { kind: 'weekly' as const, minuteOfDay: 321, weekdays: 4, utcOffsetMinutes: -420 };
    f.timer.records[0].definition.schedule = weekly;
    f.editor.loadForm(); expect(f.editor.definition().schedule).toEqual(weekly);
    f.timer.write.mockImplementationOnce(async () => { f.timer.ready = false; return true; });
    await f.editor.deleteTask();
    expect(f.timer.write).toHaveBeenCalledExactlyOnceWith({ operation: 'remove', expectedRevision: 2, taskId: 7 }, false);
    expect(f.nav.navigateBack).toHaveBeenCalledExactlyOnceWith('/device-manager/device_a/timer');
  });
  it('blocks missing catalog targets and invalid numeric/date inputs rather than guessing switch actions', async () => {
    const f = setup('new'); await f.editor.ionViewWillEnter(); f.editor.selectTarget('unknown'); expect(f.editor.canSave).toBe(false);
    f.editor.selectTarget('level'); expect(() => f.editor.definition()).toThrow();
    f.editor.value = '12'; expect(f.editor.definition().value).toBe(12);
    f.editor.kind = 'once'; f.editor.dateTime = 'not-date'; expect(() => f.editor.definition()).toThrow();
    f.editor.dateTime = '2000-01-01T00:00'; expect(() => f.editor.definition()).toThrow();
    expect(() => taskValue({ key: 'a', valueType: 'boolean' }, 'false')).toThrow();
    f.editor.kind = 'countdown'; f.editor.seconds = 0;
    await f.editor.save(); expect(f.timer.write).not.toHaveBeenCalled(); expect(f.timer.ready).toBe(true);
    f.editor.seconds = 3; f.editor.value = '-1'; await f.editor.save(); expect(f.timer.write).not.toHaveBeenCalled();
  });
  it.each([
    ['uint', '0x10'], ['int', '1.0000000000000001'], ['uint', '1e-999'],
    ['float32', '0b10'], ['float64', '1.0000000000000001'],
  ])('does not send a different %s action for the typed value %s', async (type, input) => {
    const f = setup('new'); f.timer.targets[1].valueType = type;
    await f.editor.ionViewWillEnter(); f.editor.selectTarget('level'); f.editor.value = input;
    await f.editor.save();
    expect(f.timer.write).not.toHaveBeenCalled();
    expect(f.editor.error).toContain('十进制');
    expect(f.nav.navigateBack).not.toHaveBeenCalled();
  });
  it.each([
    ['uint', '  +120.0 ', 120], ['uint', '1.e2', 100], ['int', '-9007199254740991', Number.MIN_SAFE_INTEGER],
    ['uint', '9007199254740991', Number.MAX_SAFE_INTEGER], ['float32', '-.5', -0.5],
    ['float32', '3.4028234663852886e+38', Math.fround(3.4028234663852886e+38)],
    ['float64', '5e-324', Number.MIN_VALUE], ['float64', '1.7976931348623157e+308', Number.MAX_VALUE],
  ] as const)('preserves valid %s decimal %s and its exact action', async (type, input, value) => {
    const f = setup('new'); f.timer.targets[1].valueType = type;
    await f.editor.ionViewWillEnter(); f.editor.selectTarget('level'); f.editor.value = input;
    expect(f.editor.definition()).toMatchObject({ valueType: type, value });
  });
  it('enable does not mean Start; Start is explicit and rejects active/claimed countdowns', async () => {
    const f = setup(); f.list.ionViewWillEnter();
    await f.list.change(record, 'enable');
    expect(f.timer.write).toHaveBeenLastCalledWith({ operation: 'enable', expectedRevision: 2, taskId: 7, enabled: false });
    expect(record.definition.enabled).toBe(true);
    await f.list.change(record, 'start'); expect(f.timer.write).toHaveBeenLastCalledWith({ operation: 'start', expectedRevision: 2, taskId: 7 });
    await f.list.change({ ...record, progress: 1 }, 'start'); await f.list.change({ ...record, progress: 2 }, 'start');
    expect(f.timer.write).toHaveBeenCalledTimes(2);
  });
  it('confirmation cancellation or changed view cannot perform deletion/start/initialize', async () => {
    const f = setup(); await f.editor.ionViewWillEnter();
    f.dismissal.mockResolvedValueOnce({ role: 'cancel' }); await f.editor.deleteTask(); expect(f.timer.write).not.toHaveBeenCalled();
    f.dismissal.mockImplementationOnce(async () => { f.timer.generation++; return { role: 'confirm' }; });
    await f.list.change(record, 'start'); expect(f.timer.write).not.toHaveBeenCalled();
    f.timer.canInitialize = true;
    const status = new TaskStatusComponent(f.alerts as any); status.timer = f.timer as any;
    f.dismissal.mockImplementationOnce(async () => { f.timer.generation++; return { role: 'confirm' }; });
    await status.initialize(); expect(f.timer.write).not.toHaveBeenCalled();
  });
  it.each(['timer', 'device', 'grant', 'eligibility'])('rejects an Init confirmation after a same-generation change of %s', async change => {
    const f = setup(), status = new TaskStatusComponent(f.alerts as any);
    const timer = Object.assign(f.timer, { canInitialize: true, editScope: {} });
    status.timer = timer as any;
    f.dismissal.mockImplementationOnce(async () => {
      if (change === 'timer') status.timer = { ...timer } as any;
      if (change === 'device') timer.id = 'device_b';
      if (change === 'grant') timer.editScope = {};
      if (change === 'eligibility') timer.canInitialize = false;
      return { role: 'confirm' };
    });
    await status.initialize();
    expect(f.alerts.create).toHaveBeenCalledOnce();
    expect(timer.write).not.toHaveBeenCalled();
  });
  it('pending panel requires review and confirmation and keeps intent unchanged on cancelled retry', async () => {
    const f = setup(), status = new TaskStatusComponent(f.alerts as any); status.timer = f.timer as any;
    f.timer.pending = { operation: 'start', requestId: 'original' };
    f.timer.journal = { pending: f.timer.pending, held: false };
    await status.forget(); expect(f.alerts.create).not.toHaveBeenCalled();
    f.timer.canReviewPending = true;
    f.dismissal.mockResolvedValueOnce({ role: 'cancel' }); await status.retry(); expect(f.timer.retry).not.toHaveBeenCalled();
    expect(f.alerts.create).toHaveBeenLastCalledWith(expect.objectContaining({
      message: expect.stringContaining('如果原操作尚未执行，这次可能执行'),
    }));
    expect(taskErrorText({ code: 'TASK_OUTCOME_UNKNOWN' })).toContain('不是只读查询');
    await status.forget(); expect(f.timer.forget).toHaveBeenCalledWith(f.timer.journal);
  });
  it.each(['timer', 'device', 'grant', 'view', 'eligibility', 'unchanged'])(
    'keeps retry bound to the device and grant that opened its confirmation: %s', async change => {
      const f = setup(), status = new TaskStatusComponent(f.alerts as any);
      const journal = { held: false, pending: { operation: 'start', requestId: 'reviewed' } };
      const timer = Object.assign(f.timer, { id: 'device_a', canRetry: true, editScope: {}, journal });
      status.timer = timer as any;
      f.dismissal.mockImplementationOnce(async () => {
        if (change === 'timer') status.timer = { ...timer } as any;
        if (change === 'device') timer.id = 'device_b';
        if (change === 'grant') timer.editScope = {};
        if (change === 'view') timer.generation++;
        if (change === 'eligibility') timer.canRetry = false;
        return { role: 'confirm' };
      });
      await status.retry();
      if (change === 'unchanged') expect(timer.retry).toHaveBeenCalledExactlyOnceWith(journal);
      else expect(timer.retry).not.toHaveBeenCalled();
    });
  it('passes the reviewed payload to the service even if the live journal is mutated during confirmation', async () => {
    const f = setup(), status = new TaskStatusComponent(f.alerts as any);
    const journal = { held: false, pending: { operation: 'start', requestId: 'reviewed' } };
    status.timer = Object.assign(f.timer, { canRetry: true, journal }) as any;
    f.dismissal.mockImplementationOnce(async () => {
      journal.pending.requestId = 'other';
      return { role: 'confirm' };
    });
    await status.retry();
    expect(f.timer.retry).toHaveBeenCalledExactlyOnceWith({ held: false, pending: { operation: 'start', requestId: 'reviewed' } });
  });
  it.each(['timer', 'device', 'view', 'grant', 'revision', 'journal', 'request', 'sync', 'held', 'eligibility', 'cancel'])(
    'does not stop tracking after the reviewed task changes or confirmation is cancelled: %s', async change => {
      const f = setup(), status = new TaskStatusComponent(f.alerts as any);
      const pending = { operation: 'start', requestId: 'original' };
      const journal = { pending, held: true, authority: { operation: 'initialize', requestId: 'sync' } };
      const timer = Object.assign(f.timer, { canReviewPending: true, editScope: {}, pending, journal });
      status.timer = timer as any;
      f.dismissal.mockImplementationOnce(async () => {
        if (change === 'timer') status.timer = { ...timer } as any;
        if (change === 'device') timer.id = 'device_b';
        if (change === 'view') timer.generation++;
        if (change === 'grant') timer.editScope = {};
        if (change === 'revision') timer.revision++;
        if (change === 'journal') timer.journal = structuredClone(journal);
        if (change === 'request') journal.pending.requestId = 'replacement';
        if (change === 'sync') journal.authority.requestId = 'replacement';
        if (change === 'held') journal.held = false;
        if (change === 'eligibility') timer.canReviewPending = false;
        return { role: change === 'cancel' ? 'cancel' : 'confirm' };
      });
      await status.forget();
      expect(f.alerts.create).toHaveBeenCalledOnce();
      expect(timer.forget).not.toHaveBeenCalled();
      expect(timer.retry).not.toHaveBeenCalled();
      expect(timer.write).not.toHaveBeenCalled();
    });
  it.each(['current', 'device', 'journal'])('scopes an uncertain stop-tracking result to the reviewed request: %s', async change => {
    const f = setup(), status = new TaskStatusComponent(f.alerts as any);
    const pending = { operation: 'start', requestId: 'original' }, journal = { pending, held: false };
    const timer = Object.assign(f.timer, { canReviewPending: true, pending, journal });
    status.timer = timer as any;
    timer.forget.mockImplementationOnce(async () => {
      if (change === 'device') timer.id = 'device_b';
      if (change === 'journal') timer.journal = { held: false };
      throw new Error('TASK_READBACK_TIMEOUT');
    });
    await status.forget();
    expect(timer.forget).toHaveBeenCalledExactlyOnceWith(journal);
    expect(status.error).toBe(change === 'current' ? '停止追踪的结果尚未确认，请刷新核对。' : '');
    timer.journal = { held: false };
    expect(status.error).toBe('');
  });
  it('Manifest hints cannot introduce any extra scheduling target; progress is not physical output proof', () => {
    const manifest = { revision: 1, fingerprint: 'a'.repeat(64), fields: [
      { id: 1, key: 'level', kind: 0, type: 2, access: 3, constraints: { maximum: 10 } },
      { id: 2, key: 'other', kind: 0, type: 0, access: 3 }] };
    const catalog = { capacity: 4, fingerprint: 'test', targets: [{ key: 'level', valueType: 'uint' as const }] };
    expect(taskTargets(catalog, manifest)).toEqual([{ key: 'level', valueType: 'uint', constraints: { maximum: 10 } }]);
    expect(taskProgressText({ ...record, progress: 2 })).toContain('未知');
    expect(taskScheduleText({ ...record, definition: { ...record.definition,
      schedule: { kind: 'weekly', weekdays: 1, minuteOfDay: 485, utcOffsetMinutes: -210 } } })).toBe('08:05 周一 UTC-3:30');
  });
  it('explains preserved intents and rejects a stale sync confirmation or held write retry', async () => {
    const f = setup(), status = new TaskStatusComponent(f.alerts as any); status.timer = f.timer as any;
    f.timer.canInitialize = true; f.timer.pending = { operation: 'start', requestId: 'old' };
    f.timer.journal = { pending: f.timer.pending, held: false };
    f.dismissal.mockImplementationOnce(async () => {
      f.timer.journal = { ...f.timer.journal, held: true, authority: { operation: 'initialize', requestId: 'sync' } };
      return { role: 'confirm' };
    });
    await status.initialize(); expect(f.timer.write).not.toHaveBeenCalled();
    expect(f.alerts.create).toHaveBeenLastCalledWith(expect.objectContaining({ message: expect.stringContaining('保留并暂停重提') }));
    f.timer.canRetry = false; await status.retry(); expect(f.timer.retry).not.toHaveBeenCalled();
    await status.initialize(); expect(f.timer.write).toHaveBeenCalledExactlyOnceWith({ operation: 'initialize' });
  });
});
