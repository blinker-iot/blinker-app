import { HttpClient, HttpHeaders, HttpRequest, HttpResponse } from '@angular/common/http';
import { webcrypto } from 'node:crypto';
import { BehaviorSubject, Observable, Subject } from 'rxjs';
import { API, isGatewayUrl } from '../../../configs/api.config';
import { GATEWAY_NO_AUTH_REPLAY } from '../../injectable/server.interceptor';
import { TimerService } from '../../../sections/device/device-timer/timer.service';
import { taskManifestCandidate } from '../../../sections/device/device-timer/device-timer.models';
import { base64UrlEncode } from '../base64url';
import { DeviceTaskClient, HttpTaskApi } from './client';
import { cloudSnapshotSelector, readCloudSnapshotProfile } from './cloud-snapshot-profile';
import { TypedBleTaskApi } from './typed-ble-task-api';
import type { TaskSnapshotRequest } from './snapshot-contract';

const id = 'device_fixture';
const binding = { authority: API.BASE_URL, accountId: 'owner', deviceId: id, capacity: 4 };
const profile = (rows: unknown[] = [binding]) => JSON.stringify({ contract: 'device-task-snapshot/1', bindings: rows });
const rid = (n: number) => base64UrlEncode(new Uint8Array(16).fill(n));
const targets = (key: string) => [{ key, valueType: 'boolean' }, { key: 'speed', valueType: 'uint' }];
// Fingerprints produced by the independent Node task-snapshot.js implementation (7211d45a).
const fingerprints = { power: 'sCf-erD2RUre7WGw9qbbyeH2HDBqjuzoty4ii5bhqsc', lamp: 'Iko2CfRY2evlKTSX8krlCRiBceJqJr14lmWr3L8cBSY' };

function result(request: TaskSnapshotRequest, key: 'lamp' | 'power' = 'power') {
  const receipt = { contract: 'device-tasks/1', logicalDeviceId: id, state: 'verified', evidence: 'fresh' };
  const header = { tableRevision: 9, count: 4 };
  const records = Array.from({ length: 4 }, (_, index) => ({
    taskId: index + 1, definitionRevision: index + 1, consumedUtcMillis: 0, startSequence: 0, progress: 0,
    definition: { enabled: true, key: String(key), valueType: 'boolean', value: false, schedule: { kind: 'countdown', durationMillis: 3000 } },
  }));
  return { contract: request.contract, logicalDeviceId: id, requestId: request.requestId,
    catalog: { receipt: { ...receipt, requestId: request.catalogRequestId,
      result: { kind: 'catalog', ...header, capacity: 4, total: 2, fingerprint: fingerprints[key] } }, targets: targets(key) },
    table: { ...receipt, requestId: request.listRequestId, result: { kind: 'list', ...header, records } } };
}

function fixture(options: { manifest?: boolean; admitted?: boolean; ble?: boolean } = {}) {
  const data = { auth: { uuid: 'owner' }, sessionEpoch: 1, authDataChanged: new Subject<void>(),
    device: { dict: { [id]: { config: { mode: 'bbp2' } } } } };
  const account = () => ({ authority: API.BASE_URL, accountId: data.auth.uuid, sessionEpoch: data.sessionEpoch });
  const requests: HttpRequest<any>[] = [];
  let now = 100, n = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  let observer: any;
  const closed = vi.fn();
  const http = new HttpClient({ handle(req) {
    return new Observable(sub => { requests.push(req); observer = sub; return closed; });
  } });
  const cloud = new HttpTaskApi(http, cloudSnapshotSelector(account, options.admitted === false ? '' : profile()));
  const ble = { captureAdminTaskPrivateContext: vi.fn(() => undefined) };
  const api = new TypedBleTaskApi(cloud, {} as never, ble as never,
    { contract: 'admin-ble-tasks/3', sealed: true, bindings: options.ble ? [{ ...binding, authorityOperation: 1 }] : [] }, account);
  const raw = JSON.stringify({ contract: 'device-tasks/1', operation: 'remove', taskId: 1, expectedRevision: 9, requestId: rid(98) });
  const journal = { getItem: vi.fn(() => raw), setItem: vi.fn(), removeItem: vi.fn(), compareAndSet: vi.fn() };
  const load = vi.fn(() => options.manifest ? { fields: [
    { kind: 0, access: 3, type: 0, key: 'power', value: true }, { kind: 1, access: 2, type: 0, key: 'stop' },
    { kind: 0, access: 1, type: 2, key: 'temp' }, { kind: 0, access: 2, type: 2, key: 'speed', constraints: { maximum: 40 } },
  ] } as any : undefined);
  const client = new DeviceTaskClient(api, journal, account, () => new Uint8Array(16).fill(++n), () => taskManifestCandidate(load()));
  const page = new TimerService(client, data as any, { load } as any, { active: new BehaviorSubject(true) } as any);
  const reply = (value: any, cache = 'private, no-store') => observer.next(new HttpResponse({ status: 200,
    body: { status: 200, data: value }, headers: new HttpHeaders({ 'Cache-Control': cache }) }));
  const answer = (key: 'power' | 'lamp' = 'power') => result(requests.at(-1)!.body, key);
  return { data, journal, requests, client, page, cloud, ble, raw, reply, answer, closed, load,
    elapse: (ms: number) => { now += ms; }, reject: (code = 'TASK_SNAPSHOT_NOT_ADMITTED') => observer.error(Error(code)) };
}

describe('opt-in cloud full-table snapshots', () => {
  beforeEach(() => vi.stubGlobal('crypto', webcrypto));
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  it('requires an explicit profile and exact origin, owner, device and bounded capacity', () => {
    const owner = () => binding;
    expect(cloudSnapshotSelector(owner)(id)).toBeUndefined();
    for (const text of ['', '[]', profile([]), profile([binding, binding]), profile([{ ...binding, capacity: 11 }]),
      profile([{ ...binding, authority: 'https://different.invalid' }]), profile([{ ...binding, accountId: 'other' }]),
      profile([{ ...binding, deviceId: 'another' }]), profile([{ ...binding, wildcard: true }])]) {
      expect(cloudSnapshotSelector(owner, text)(id)).toBeUndefined();
    }
    expect(readCloudSnapshotProfile(profile())).toEqual([binding]);
    expect(cloudSnapshotSelector(owner, profile())(id)).toBe(4);
    vi.stubGlobal('crypto', {});
    expect(cloudSnapshotSelector(owner, profile())(id)).toBeUndefined();
  });

  it('routes only the exact snapshot URL through gateway auth', () => {
    const url = API.DEVICE_V2.TASK_SNAPSHOT(id);
    expect(isGatewayUrl(url)).toBe(true);
    for (const bad of [url + 'x', url + '/more', url + '?debug', url + '#fragment', url.replace(id, '%2F'),
      url.replace(API.BASE_URL, 'https://other.invalid')]) expect(isGatewayUrl(bad)).toBe(false);
  });

  it('opens a full 4-record table in one POST without replaying or changing the existing write', async () => {
    const f = fixture({ manifest: true }), work = f.page.open(id);
    await vi.waitFor(() => expect(f.requests).toHaveLength(1));
    const r = f.requests[0];
    expect(r.url).toBe(API.DEVICE_V2.TASK_SNAPSHOT(id));
    expect(r.method).toBe('POST');
    expect(r.context.get(GATEWAY_NO_AUTH_REPLAY)).toBe(true);
    expect(r.body.catalogCandidates).toEqual([targets('power')]);
    expect(new Set([r.body.requestId, r.body.listRequestId, r.body.catalogRequestId]).size).toBe(3);
    await expect(f.client.snapshot(id)).rejects.toThrow('TASK_BUSY');
    f.reply(f.answer()); await work;
    expect(f.page.error).toBe('');
    expect(f.page.records).toHaveLength(4); expect(f.page.capacity).toBe(4);
    expect(f.page.canCreate).toBe(false); expect(f.page.canReviewPending).toBe(true);
    expect(f.page.pending).toEqual(JSON.parse(f.raw));
    expect(f.journal.setItem).not.toHaveBeenCalled(); expect(f.journal.removeItem).not.toHaveBeenCalled();
    expect(f.journal.compareAndSet).not.toHaveBeenCalled(); expect(f.requests).toHaveLength(1);
    expect(f.ble.captureAdminTaskPrivateContext).not.toHaveBeenCalled();
    f.page.ngOnDestroy();
  });

  it.each([
    ['TASK_LIST_UNVERIFIED', '任务列表未能核实'],
    ['TASK_SNAPSHOT_UNVERIFIED', '未能核实完整'],
    ['TASK_LIST_PROOF_INVALID', '任务列表校验失败'],
    ['TASK_SNAPSHOT_CANCELLED_OR_EXPIRED', '已取消或超时'],
    ['TASK_SNAPSHOT_INVALID_INPUT', '查询参数'],
  ])('explains %s as a failed read without exposing protocol codes or reissuing the query', async (code, hint) => {
    const f = fixture(), work = f.page.open(id);
    await vi.waitFor(() => expect(f.requests).toHaveLength(1));
    f.reject(code); await work;
    expect(f.page.error).toContain(hint);
    expect(f.page.error).not.toMatch(/TASK_|重新下发|写入|已停止/);
    expect(f.page.canRefresh).toBe(true); expect(f.page.canWrite).toBe(false);
    expect(f.requests).toHaveLength(1); expect(f.journal.removeItem).not.toHaveBeenCalled();
    f.page.ngOnDestroy();
  });

  it('sends no speculative targets and accepts a changed, freshly verified directory', async () => {
    const f = fixture(), first = f.client.snapshot(id);
    expect(f.requests[0].body.catalogCandidates).toEqual([]);
    f.reply(f.answer()); await first; f.elapse(600);
    const next = f.client.snapshot(id);
    expect(f.requests[1].body.catalogCandidates).toEqual([targets('power')]);
    f.reply(f.answer('lamp')); expect((await next).catalog.targets).toEqual(targets('lamp'));
    f.elapse(600);
    const third = f.client.snapshot(id);
    expect(f.requests[2].body.catalogCandidates).toEqual([targets('lamp')]);
    f.reply(f.answer('lamp')); await third;
    expect(f.journal.getItem).not.toHaveBeenCalled();
  });

  it.each(['id', 'device', 'receipt', 'history', 'fingerprint', 'target', 'revision', 'count', 'order',
    'capacity', 'type', 'cache', 'denied'] as const)('rejects %s with no fallback or partial capacity', async bad => {
    const f = fixture(), capacity = vi.fn();
    const work = f.client.snapshot(id, new AbortController().signal, capacity);
    const failure = expect(work).rejects.toThrow();
    const dto = f.answer();
    switch (bad) {
      case 'id': dto.requestId = rid(71); break;
      case 'device': dto.logicalDeviceId = 'other'; break;
      case 'receipt': dto.catalog.receipt.requestId = rid(72); break;
      case 'history': dto.table.evidence = 'historical'; break;
      case 'fingerprint': dto.catalog.receipt.result.fingerprint = fingerprints.lamp; break;
      case 'target': dto.catalog.targets[0].key = 'foreign'; break;
      case 'revision': dto.table.result.tableRevision++; break;
      case 'count': dto.table.result.count--; break;
      case 'order': dto.table.result.records.reverse(); break;
      case 'capacity': dto.catalog.receipt.result.capacity++; break;
      case 'type': dto.table.result.records[1].definition.key = 'speed'; break;
    }
    if (bad === 'denied') f.reject(); else f.reply(dto, bad === 'cache' ? 'public' : undefined);
    await failure;
    expect(f.requests).toHaveLength(1); expect(capacity).not.toHaveBeenCalled();
    expect(f.journal.getItem).not.toHaveBeenCalled();
  });

  it('rejects an account change in flight and fences hints by session epoch', async () => {
    const f = fixture(), work = f.client.snapshot(id);
    f.data.sessionEpoch++;
    f.reply(f.answer()); await expect(work).rejects.toThrow('TASK_ACCOUNT_CHANGED');
    f.elapse(600);
    const next = f.client.snapshot(id);
    expect(f.requests[1].body.catalogCandidates).toEqual([]);
    f.reply(f.answer()); await next;
  });

  it.each(['deadline', 'owner', 'abort'] as const)('keeps verification inside the original %s fence', async reason => {
    const f = fixture();
    let release!: () => void;
    const gate = new Promise<void>(resolve => release = resolve);
    const digest = webcrypto.subtle.digest.bind(webcrypto.subtle);
    const started = vi.spyOn(webcrypto.subtle, 'digest').mockImplementationOnce(async (...args) => {
      await gate; return digest(...args);
    });
    const owner = new AbortController(), capacity = vi.fn();
    const work = f.client.snapshot(id, owner.signal, capacity);
    const rejected = expect(work).rejects.toThrow();
    f.reply(f.answer());
    await vi.waitFor(() => expect(started).toHaveBeenCalledOnce());
    if (reason === 'deadline') f.elapse(3000);
    if (reason === 'owner') f.data.sessionEpoch++;
    if (reason === 'abort') owner.abort();
    if (reason !== 'abort') release();
    try {
      await rejected;
      expect(capacity).not.toHaveBeenCalled();
      f.elapse(600);
      const next = f.client.snapshot(id);
      expect(f.requests).toHaveLength(2);
      expect(f.requests[1].body.catalogCandidates).toEqual([]);
      f.reply(f.answer()); await next;
    } finally { release(); }
  });

  it('keeps the full 550ms cooldown and checks the account again after waiting', async () => {
    const f = fixture(), first = f.client.snapshot(id);
    f.reply(f.answer()); await first;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    const second = f.client.snapshot(id);
    const rejected = expect(second).rejects.toThrow('TASK_ACCOUNT_CHANGED');
    await vi.advanceTimersByTimeAsync(549);
    expect(f.requests).toHaveLength(1);
    f.data.sessionEpoch++;
    await vi.advanceTimersByTimeAsync(1);
    await rejected;
    expect(f.requests).toHaveLength(1);
  });

  it('omits unusable manifest hints and still asks for a fresh authenticated snapshot', async () => {
    const f = fixture();
    f.load.mockReturnValue({ fields: [{ kind: 0, access: 2, type: 0, key: 'x'.repeat(65) }] });
    const work = f.client.snapshot(id);
    expect(f.requests[0].body.catalogCandidates).toEqual([]);
    f.reply(f.answer()); await work;
  });

  it('cancels at the original three seconds and does not reissue or publish a late response', async () => {
    const f = fixture();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    const work = f.page.open(id);
    await vi.advanceTimersByTimeAsync(0);
    expect(f.requests).toHaveLength(1);
    f.elapse(3000); await vi.advanceTimersByTimeAsync(3000); await work;
    expect(f.page.error).toContain('3 秒'); expect(f.closed).toHaveBeenCalledOnce();
    f.reply(f.answer());
    expect(f.page.canWrite).toBe(false); expect(f.requests).toHaveLength(1);
    expect(f.journal.removeItem).not.toHaveBeenCalled();
    f.page.ngOnDestroy();
  });

  it('retains old HTTP pagination when disabled and never switches a selected BLE read to HTTP', async () => {
    const f = fixture({ admitted: false }), legacy = f.client.snapshot(id);
    expect(f.requests[0].url).toBe(API.DEVICE_V2.TASKS(id));
    f.reject(); await expect(legacy).rejects.toThrow();
    const b = fixture({ ble: true });
    await expect(b.client.snapshot(id)).rejects.toThrow('TASK_BLE_CONNECTION_REQUIRED');
    expect(b.requests).toHaveLength(0); expect(b.load).not.toHaveBeenCalled();
  });
});
