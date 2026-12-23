import { HttpClient, HttpHeaders, HttpResponse } from '@angular/common/http';
import { TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { ActivatedRoute, provideRouter } from '@angular/router';
import { AlertController, provideIonicAngular } from '@ionic/angular/standalone';
import { BehaviorSubject, NEVER, of, Subject } from 'rxjs';
import { API } from '../../../configs/api.config';
import { base64UrlEncode } from '../../../core/device-v2/base64url';
import { DeviceTaskClient, HttpTaskApi } from '../../../core/device-v2/tasks/client';
import type { TaskRequest, TaskRecord } from '../../../core/device-v2/tasks/contract';
import { TypedBleTaskApi } from '../../../core/device-v2/tasks/typed-ble-task-api';
import { DeviceTimerPage } from './device-timer.page';
import { TaskStatusComponent } from './task-status.component';
import { TimerService } from './timer.service';

// Only the HTTP backend, storage, account and native UI ports are fixtures.
// Move the monotonic clock without firing timers: WebViews can run a promise
// continuation before the page's already overdue setTimeout callback.
async function mount(stall: 'journal' | 'response' | 'catalog' | 'pace' | 'unconfirmed') {
  const id = 'device_task', data = { auth: { uuid: 'owner' }, sessionEpoch: 1,
    authDataChanged: new Subject<void>(), device: { dict: { [id]: { config: { mode: 'bbp2' } } } } };
  const account = () => ({ authority: API.BASE_URL, accountId: data.auth.uuid, sessionEpoch: data.sessionEpoch });
  const record: TaskRecord = { taskId: 7, definitionRevision: 2, consumedUtcMillis: 0, startSequence: 0, progress: 0,
    definition: { enabled: true, key: 'power', valueType: 'boolean', value: true, schedule: { kind: 'countdown', durationMillis: 3000 } } };
  const requests: TaskRequest[] = [], storage = new Map<string, string>();
  let now = 100, serial = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  const http = new HttpClient({ handle(req) {
    const request: TaskRequest = req.body;
    requests.push(request);
    if (stall === 'unconfirmed' && request.operation === 'enable') return NEVER;
    const meta = { tableRevision: 2, count: 1, capacity: 4, total: 1, fingerprint: base64UrlEncode(new Uint8Array(32).fill(8)) };
    const result = request.operation === 'catalog' ? request.index === null ? { kind: 'catalog', ...meta }
      : { kind: 'target', ...meta, index: 0, key: 'power', valueType: 'boolean' }
      : request.operation === 'read' ? { kind: 'record', tableRevision: 2, count: 1, index: 0, record }
      : { kind: 'mutation', tableRevision: 3, count: 1, taskId: 7, replayed: false };
    if ((stall === 'response' && request.operation === 'enable') || (stall === 'catalog' && requests.length === 1)) now += 3001;
    return of(new HttpResponse({ status: 200, headers: new HttpHeaders({ 'Cache-Control': 'no-store', 'X-Blinker-Task-Read-Pacing': 'broker-v1' }),
      body: { status: 200, data: { contract: 'device-tasks/1', logicalDeviceId: id, requestId: request.requestId, state: 'verified', evidence: 'fresh', result } } }));
  } });
  const adapter = new TypedBleTaskApi(new HttpTaskApi(http), {} as never, {} as never,
    { contract: 'admin-ble-tasks/3', sealed: false, bindings: [] }, account);
  const client = new DeviceTaskClient(adapter, {
    getItem: key => storage.get(key) ?? null,
    setItem: async (key, value) => { storage.set(key, value); if (stall === 'journal') now += 3001; },
    removeItem: key => { storage.delete(key); },
  }, account, () => new Uint8Array(16).fill(++serial));
  const timer = new TimerService(client, data as any, { load: () => undefined } as any, { active: new BehaviorSubject(true) } as any);
  const confirm = vi.fn(async () => ({ role: 'confirm' }));
  const alerts = { create: async () => ({ present: async () => undefined, onDidDismiss: confirm }) };
  await TestBed.configureTestingModule({ imports: [DeviceTimerPage], providers: [
    provideRouter([]), provideIonicAngular({ animated: false }),
    { provide: ActivatedRoute, useValue: { snapshot: { paramMap: { get: () => id } } } },
    { provide: AlertController, useValue: alerts },
  ] }).overrideComponent(DeviceTimerPage, { set: { providers: [{ provide: TimerService, useValue: timer }] } }).compileComponents();
  const fixture = TestBed.createComponent(DeviceTimerPage), page = fixture.componentInstance;
  const open = vi.spyOn(timer, 'open');
  const enter = async () => {
    now += 600;
    page.ionViewWillEnter();
    await open.mock.results.at(-1)!.value;
    fixture.detectChanges();
    if (stall !== 'pace') now += 600;
  };
  await enter();
  return { timer, requests, storage, page, enter, fixture, confirm, data,
    element: fixture.nativeElement as HTMLElement, elapse(ms: number) { now += ms; } };
}

describe('cloud task page — overdue continuation', () => {
  afterEach(() => { vi.useRealTimers(); TestBed.resetTestingModule(); vi.restoreAllMocks(); });

  it.each(['journal', 'unconfirmed', 'pace'] as const)('retains the intent across late %s and reopens read-only', async stall => {
    const f = await mount(stall);
    expect(f.timer.canWrite).toBe(true);
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] });
    const change = f.page.change(f.timer.records[0], 'enable');
    await vi.advanceTimersByTimeAsync(0);
    if (stall === 'pace') {
      await vi.advanceTimersByTimeAsync(549);
      expect(f.requests.filter(r => r.operation === 'enable')).toHaveLength(0);
      expect(f.timer.busy).toBe(true);
      f.elapse(3001);
      await vi.advanceTimersByTimeAsync(1);
    } else if (stall === 'unconfirmed') {
      f.elapse(3000);
      await vi.advanceTimersByTimeAsync(3000);
    }
    await change;
    vi.useRealTimers();
    f.fixture.detectChanges();
    expect(f.element.textContent).toContain('3 秒内未完成下发确认');
    const posted = () => f.requests.filter(r => r.operation === 'enable');
    expect(posted()).toHaveLength(stall === 'unconfirmed' ? 1 : 0);
    expect(f.storage.size).toBe(1);
    const original = [...f.storage.values()][0];
    f.page.ionViewWillLeave();
    await f.enter();
    expect(f.element.textContent).toContain('尚未确认');
    expect(f.timer.pending).toEqual(JSON.parse(original));
    expect(f.timer.canWrite).toBe(false);
    expect(f.timer.canReviewPending).toBe(true);
    await f.page.change(f.timer.records[0], 'enable');
    expect(posted()).toHaveLength(stall === 'unconfirmed' ? 1 : 0);
    expect([...f.storage.values()]).toEqual([original]);
  });

  it('cancels the paced request on session replacement, leaving only the original owner journal', async () => {
    const f = await mount('pace');
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] });
    const work = f.page.change(f.timer.records[0], 'enable');
    await vi.advanceTimersByTimeAsync(549);
    expect(f.storage.size).toBe(1);
    f.data.auth.uuid = 'replacement';
    f.data.sessionEpoch++;
    f.data.authDataChanged.next();
    await vi.advanceTimersByTimeAsync(1);
    await work;
    expect(f.requests.some(r => r.operation === 'enable')).toBe(false);
    expect(f.storage.size).toBe(1);
    expect(f.timer.canRetry).toBe(false);
    expect(f.timer.canWrite).toBe(false);
  });

  it.each(['storage', 'view'] as const)('does not let a confirmation resume an intent replaced in %s', async where => {
    const f = await mount('journal');
    await f.page.change(f.timer.records[0], 'enable');
    f.page.ionViewWillLeave();
    await f.enter();
    const status: TaskStatusComponent = f.fixture.debugElement.query(By.directive(TaskStatusComponent)).componentInstance;
    expect(f.timer.canRetry).toBe(true);
    const key = [...f.storage.keys()][0];
    const replacement = JSON.stringify(where === 'view'
      ? { ...f.timer.pending, requestId: base64UrlEncode(new Uint8Array(16).fill(77)) }
      : { ...f.timer.pending, enabled: true });
    f.confirm.mockImplementationOnce(async () => {
      f.storage.set(key, replacement);
      if (where === 'view') {
        await f.timer.refresh();
        f.elapse(600);
      }
      return { role: 'confirm' };
    });
    await status.retry();
    expect(f.requests.some(r => r.operation === 'enable')).toBe(false);
    expect(f.storage.get(key)).toBe(replacement);
    expect(f.timer.canRetry).toBe(false);
    f.fixture.detectChanges();
    expect(f.element.textContent).toContain('请求记录已变化');
    await f.timer.refresh();
    expect(f.timer.canRetry).toBe(true);
    expect(f.requests.some(r => r.operation === 'enable')).toBe(false);
  });

  it('never reopens a fully verified and settled intent even when UI publication was late', async () => {
    const f = await mount('response');
    await f.page.change(f.timer.records[0], 'enable');
    expect(f.timer.error).toContain('3 秒内未完成下发确认');
    expect(f.storage.size).toBe(0);
    f.page.ionViewWillLeave();
    await f.enter();
    expect(f.timer.pending).toBeUndefined();
    expect(f.requests.filter(r => r.operation === 'enable')).toHaveLength(1);
  });

  it('does not dispatch target or record reads after a late metadata response', async () => {
    const f = await mount('catalog');
    expect(f.element.textContent).toContain('3 秒内未收到完整任务列表');
    expect(f.requests.map(r => r.operation)).toEqual(['catalog']);
    expect(f.timer.canWrite).toBe(false);
    f.page.ionViewWillLeave();
    await f.enter();
    expect(f.timer.canWrite).toBe(true);
    expect(f.requests.map(r => r.operation)).toEqual(['catalog', 'catalog', 'catalog', 'read']);
  });
});
