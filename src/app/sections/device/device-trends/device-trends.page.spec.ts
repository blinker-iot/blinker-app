import '@angular/compiler';
import { BehaviorSubject, Subject } from 'rxjs';
import { DeviceTrendsPage } from './device-trends.page';
import { GatewayHttpError } from '../../../core/model/response.model';
import { parsePeriodicHistoryPage, PeriodicHistoryDetail, PeriodicHistoryQuery } from '../../../core/device-v2/periodic-history';

const id = 'device_a', hash = 'a'.repeat(64), now = 1700000000000;
function detail(): PeriodicHistoryDetail {
  return { logicalDeviceId: id, manifestFingerprint: hash, fields: [{ key: 'reading', type: 2 }], policy: null,
    runtime: { phase: 'disabled', failures: 0 }, limits: { intervalMs: 60000, maxFields: 4, maxAgeMs: 2592000000, maxRecords: 200000 },
    source: 'broker-telemetry', timeBasis: 'serverReceivedAt', timeQuality: 'receipt-only', canConfigure: true };
}
function row(query: PeriodicHistoryQuery, n = 100) {
  return { id: String(n), segmentId: '12345678-1234-4234-9234-123456789abc', key: query.key ?? 'reading', type: 2,
    state: { type: 2, cbor: 'AQ', value: 1 }, policyRevision: 1, manifestFingerprint: hash,
    streamId: 1, epoch: 1, sampleSequence: n, monotonicMs: n, effectiveIntervalMs: 60000, receivedAt: query.to - 1000 };
}
function page(query: PeriodicHistoryQuery, rows = [row(query)], nextCursor: string | null = null) {
  return { logicalDeviceId: id, from: query.from, to: query.to, items: rows, nextCursor,
    retention: { maxAgeMs: 2592000000, maxRecords: 200000 }, source: 'broker-telemetry' as const,
    timeBasis: 'serverReceivedAt' as const, timeQuality: 'receipt-only' as const, recordedTypes: [1, 2, 3, 4] };
}
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(done => resolve = done); return { promise, resolve }; }
function setup() {
  const device = { config: { mode: 'bbp2', isPreview: false, disabled: false, isShared: false },
    displayMetadata: { logicalDeviceId: id, revision: 1, name: '客厅环境', capabilities: [{ key: 'reading', kind: 0, type: 2, displayName: '温度读数' }] } };
  const data = { auth: { uuid: 'owner' }, sessionEpoch: 1, authDataChanged: new Subject<void>(),
    deviceDataLoader: new BehaviorSubject(true), device: { dict: { [id]: device } } };
  const visibility = { active: new BehaviorSubject(true) };
  const history = { detail: vi.fn(async () => detail()), read: vi.fn(async (_id: string, query: PeriodicHistoryQuery, _signal: AbortSignal) => page(query)),
    save: vi.fn(async (_id: string, input: any, _signal: AbortSignal) => ({ ...detail(), policy: { ...input,
      revision: input.expectedRevision + 1, updatedAt: now, intervalMs: 60000 as const }, runtime: { phase: 'waiting' as const, failures: 0 } })) };
  const route = { snapshot: { paramMap: { get: (): string => id } } };
  const instance = new DeviceTrendsPage(route as any, data as any, history as any, visibility as any);
  return { instance, data, visibility, history, device, route };
}
async function settled(instance: DeviceTrendsPage) { await vi.waitFor(() => expect(instance.state().busy).toBe(false)); }
async function opened() { const f = setup(); f.instance.ionViewWillEnter(); await settled(f.instance); return f; }
function draft(f: ReturnType<typeof setup>) { f.instance.selectField('reading', true); f.instance.setEnabled(true); }
describe('Online trends page lifecycle and save confirmation', () => {
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });
  it.each(['after leave', 'after destroy', 'no animation frames', 'Ionic unavailable'])(
    'keeps the original trends read independent of the scroll host: %s', async reason => {
      const f = setup(), pending = deferred<HTMLElement>();
      const win = { addEventListener: vi.fn(), requestAnimationFrame: reason === 'no animation frames' ? undefined : vi.fn(),
        cancelAnimationFrame: vi.fn() };
      const scroll = { ownerDocument: { defaultView: win }, addEventListener: vi.fn() };
      const content = { getScrollElement: vi.fn(() => reason === 'Ionic unavailable'
        ? Promise.reject(new Error('scroll host unavailable')) : pending.promise) };
      Object.assign(f.instance, { content });
      try {
        f.instance.ionViewWillEnter(); await settled(f.instance);
        expect(content.getScrollElement).toHaveBeenCalledOnce();
        expect(f.instance.state().rows).toHaveLength(1);
        const { from, to } = f.instance.state();
        if (reason === 'after leave') f.instance.ionViewWillLeave();
        if (reason === 'after destroy') f.instance.ngOnDestroy();
        pending.resolve(scroll as unknown as HTMLElement);
        await Promise.resolve();
        expect(win.addEventListener).not.toHaveBeenCalled();
        expect(scroll.addEventListener).not.toHaveBeenCalled();
        if (!reason.startsWith('after')) expect(f.instance.state()).toMatchObject({ ready: true, from, to, error: '' });
        expect(f.history.detail).toHaveBeenCalledOnce(); expect(f.history.read).toHaveBeenCalledOnce();
        expect(f.history.save).not.toHaveBeenCalled();
      } finally { if (reason !== 'after destroy') f.instance.ngOnDestroy(); }
    });
  it('waits for secure account restoration and the device catalog before cold policy/history reads', async () => {
    const f = setup(), auth = new BehaviorSubject(false), init = new BehaviorSubject(false);
    Object.assign(f.data, { auth: null, authRestoreCompleted: auth, initCompleted: init });
    f.instance.ionViewWillEnter();
    expect(f.history.read).not.toHaveBeenCalled(); expect(f.instance.state().error).toBe('');
    f.data.auth = { uuid: 'owner' }; f.data.sessionEpoch++; f.data.authDataChanged.next(); auth.next(true);
    expect(f.history.detail).not.toHaveBeenCalled();
    init.next(true); await vi.waitFor(() => expect(f.instance.state().ready).toBe(true));
    expect(f.history.detail).toHaveBeenCalledTimes(1); expect(f.history.read).toHaveBeenCalledTimes(1);
    expect(f.history.save).not.toHaveBeenCalled(); f.instance.ngOnDestroy();
  });
  it.each(['leave', 'destroy', 'account'])('rejects late bootstrap after %s without policy reads or writes', async reason => {
    const f = setup(), auth = new BehaviorSubject(true), init = new BehaviorSubject(false);
    Object.assign(f.data, { authRestoreCompleted: auth, initCompleted: init });
    f.instance.ionViewWillEnter();
    if (reason === 'leave') f.instance.ionViewWillLeave();
    if (reason === 'destroy') f.instance.ngOnDestroy();
    if (reason === 'account') { f.data.auth.uuid = 'other'; f.data.sessionEpoch++; f.data.authDataChanged.next(); }
    init.next(true); await Promise.resolve(); await Promise.resolve();
    expect(f.history.detail).not.toHaveBeenCalled(); expect(f.history.read).not.toHaveBeenCalled();
    expect(f.history.save).not.toHaveBeenCalled(); if (reason !== 'destroy') f.instance.ngOnDestroy();
  });
  it('QA-2 timezone projection updates an unedited end on foreground without retrying a failed read', async () => {
    const offset = vi.spyOn(Date.prototype, 'getTimezoneOffset').mockReturnValue(0);
    vi.spyOn(Date, 'now').mockReturnValue(now); const f = await opened();
    const window = { from: f.instance.state().from, to: f.instance.state().to };
    f.history.read.mockRejectedValueOnce(Error('network')); await f.instance.refresh();
    const calls = f.history.read.mock.calls.length, detailCalls = f.history.detail.mock.calls.length;
    f.visibility.active.next(false); offset.mockReturnValue(-480); f.visibility.active.next(true); await settled(f.instance);
    expect(f.instance.state().endInput).toBe(new Date(window.to + 8 * 3600000).toISOString().slice(0, 19));
    expect({ from: f.instance.state().from, to: f.instance.state().to }).toEqual(window);
    expect(f.instance.windowPending).toBe(false); expect(f.history.read).toHaveBeenCalledTimes(calls);
    expect(f.history.detail).toHaveBeenCalledTimes(detailCalls); expect(f.history.save).not.toHaveBeenCalled(); f.instance.ngOnDestroy();
  });
  it('reprojects an unchanged minute-only value on timezone change without turning it into a draft', async () => {
    const offset = vi.spyOn(Date.prototype, 'getTimezoneOffset').mockReturnValue(0);
    const to = Date.parse('2026-11-01T06:30:00Z');
    vi.spyOn(Date, 'now').mockReturnValue(to);
    const f = await opened();
    f.instance.editEnd('2026-11-01T06:30');
    expect(f.instance.windowPending).toBe(false);
    f.visibility.active.next(false); offset.mockReturnValue(-480); f.visibility.active.next(true);
    await settled(f.instance);
    expect(f.instance.state().endInput).toBe('2026-11-01T14:30:00');
    expect(f.instance.windowPending).toBe(false);
    expect(f.history.read.mock.calls.at(-1)![1]).toEqual({ from: to - 86400000, to, limit: 50 });
    expect(f.history.save).not.toHaveBeenCalled(); f.instance.ngOnDestroy();
  });
  it('QA-2 New_York keeps an applied repeated-hour window pending-free without another query', async () => {
    vi.stubEnv('TZ', 'America/New_York');

    const to = Date.parse('2026-11-01T06:30:00Z'); vi.spyOn(Date, 'now').mockReturnValue(to);
    expect(new Date(to).getTimezoneOffset()).toBe(300); const f = await opened();
    expect(f.instance.state().endInput).toBe('2026-11-01T01:30:00');
    expect(f.instance.windowPending).toBe(false); expect(f.instance.windowError).toBe('');
    expect(f.history.read.mock.calls[0][1]).toEqual({ from: to - 86400000, to, limit: 50 });
    expect(f.history.read).toHaveBeenCalledTimes(1); expect(f.history.save).not.toHaveBeenCalled(); f.instance.ngOnDestroy();
  });
  it('QA-2 timezone projection preserves an edited end and read-failure write fence without automatic requests', async () => {
    const offset = vi.spyOn(Date.prototype, 'getTimezoneOffset').mockReturnValue(0);
    vi.spyOn(Date, 'now').mockReturnValue(now); const f = await opened();
    f.instance.editEnd('2023-11-12T12:34:56');
    f.history.read.mockRejectedValueOnce(Error('network')); await f.instance.refresh();
    const calls = f.history.read.mock.calls.length, window = { from: f.instance.state().from, to: f.instance.state().to };
    f.visibility.active.next(false); offset.mockReturnValue(-480); f.visibility.active.next(true); await settled(f.instance);
    expect(f.instance.state().endInput).toBe('2023-11-12T12:34:56');
    expect({ from: f.instance.state().from, to: f.instance.state().to }).toEqual(window);
    expect(f.instance.canSave).toBe(false);
    expect(f.history.read).toHaveBeenCalledTimes(calls); expect(f.history.save).not.toHaveBeenCalled(); f.instance.ngOnDestroy();
  });
  it('performs only initial policy/range reads and uses compatible names and explicit receipt time', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(now); const f = await opened();
    expect(f.history.detail).toHaveBeenCalledTimes(1); expect(f.history.read).toHaveBeenCalledTimes(1);
    expect(f.history.read.mock.calls[0][1]).toEqual({ from: now - 86400000, to: now, limit: 50 });
    expect(f.instance.deviceName).toBe('客厅环境'); expect(f.instance.fieldLabel(f.instance.state().rows[0])).toBe('温度读数');
    expect(f.instance.phaseLabel).toBe('记录未启用'); expect(f.instance.curves[0].dots).toHaveLength(1);
    f.instance.ngOnDestroy();
  });
  it('confirms save immediately without waiting for/refetching list or falsely claiming recording', async () => {
    const f = await opened(); draft(f);
    const saving = f.instance.save();
    expect(f.instance.canViewHistory).toBe(false);
    await saving;
    expect(f.instance.canViewHistory).toBe(true);
    expect(f.history.save).toHaveBeenCalledTimes(1); expect(f.history.read).toHaveBeenCalledTimes(1);
    expect(f.instance.state().notice).toContain('服务器已确认'); expect(f.instance.phaseLabel).toContain('等待在线样本');
    expect(f.instance.state().writeBlocked).toBe(false); f.instance.ngOnDestroy();
  });
  it.each(['timeout', 'conflict'])('blocks re-save after %s and only fresh read enables explicit reviewed writes', async reason => {
    const f = await opened(); draft(f);
    f.history.save.mockRejectedValueOnce(reason === 'conflict' ? new GatewayHttpError({ httpStatus: 409, code: 'CONFLICT', message: 'revision' }) : Error('timeout'));
    await f.instance.save(); expect(f.instance.state().writeBlocked).toBe(true); await f.instance.save();
    expect(f.history.save).toHaveBeenCalledTimes(1); expect(f.instance.state().error).toContain(reason === 'conflict' ? '旧版本' : '尚未确认');
    f.history.detail.mockResolvedValueOnce({ ...detail(), policy: { revision: 2, enabled: false, manifestFingerprint: hash,
      keys: ['reading'], intervalMs: 60000, updatedAt: now } });
    await f.instance.refresh(); expect(f.instance.state().writeBlocked).toBe(false);
    expect(f.instance.state().notice).toContain('不会自动重发'); expect(f.history.save).toHaveBeenCalledTimes(1);
    await f.instance.save(); expect(f.history.save.mock.calls[1][1].expectedRevision).toBe(2); f.instance.ngOnDestroy();
  });
  it.each(['timeout', 'conflict'])('keeps the %s recovery prompt while paging through saved samples', async reason => {
    const f = setup();
    try {
      f.history.read.mockImplementationOnce(async (_id, query) => page(query, [row(query)], 'YWJj'));
      f.instance.ionViewWillEnter(); await settled(f.instance); draft(f);
      f.history.save.mockRejectedValueOnce(reason === 'conflict'
        ? new GatewayHttpError({ httpStatus: 409, code: 'PERIODIC_HISTORY_REVISION_CONFLICT', message: 'revision' })
        : Error('timeout'));
      await f.instance.save();
      const prompt = f.instance.state().error;
      expect(prompt).toContain('只读刷新');
      f.history.read.mockImplementationOnce(async (_id, query) => page(query, [row(query, 99)]));
      await f.instance.loadMore();
      expect(f.history.read.mock.calls[1][1].before).toBe('YWJj');
      expect(f.instance.state().rows.map(item => item.id)).toEqual(['100', '99']);
      expect(f.instance.state().error).toBe(prompt);
      expect(f.instance.canSave).toBe(false); await f.instance.save();
      expect(f.history.detail).toHaveBeenCalledTimes(1);
      await f.instance.refresh();
      expect(f.instance.state()).toMatchObject({ error: '', writeBlocked: false, draftKeys: [] });
      expect(f.instance.state().notice).toContain('不会自动重发');
      expect(f.history.save).toHaveBeenCalledTimes(1);
    } finally { f.instance.ngOnDestroy(); }
  });
  it('blocks stale policy edits immediately on a failed next page until a complete read succeeds', async () => {
    const f = setup();
    try {
      f.history.read.mockImplementationOnce(async (_id, query) => page(query, [row(query)], 'YWJj'));
      f.instance.ionViewWillEnter(); await settled(f.instance); draft(f);
      expect(f.instance.canSave).toBe(true);
      f.history.read.mockRejectedValueOnce(Error('network')); await f.instance.loadMore();
      expect(f.instance.state()).toMatchObject({ ready: false, rows: [], nextCursor: null, writeBlocked: true });
      expect(f.instance.canSave).toBe(false); f.instance.setEnabled(false); await f.instance.save();
      expect(f.history.save).not.toHaveBeenCalled();
      await f.instance.refresh();
      expect(f.history.read.mock.calls[2][1].before).toBeUndefined();
      expect(f.instance.state()).toMatchObject({ draftEnabled: true, draftKeys: ['reading'], error: '' });
      expect(f.instance.canSave).toBe(true);
    } finally { f.instance.ngOnDestroy(); }
  });
  it('never withdraws accepted save confirmation when later history refresh fails', async () => {
    const f = await opened(); draft(f); await f.instance.save();
    f.history.read.mockRejectedValueOnce(Error('network')); await f.instance.refresh();
    expect(f.instance.state().notice).toContain('服务器已确认'); expect(f.instance.state().ready).toBe(false);
    expect(f.instance.state().rows).toEqual([]); expect(f.instance.state().writeBlocked).toBe(true);
    expect(f.instance.deviceName).toBe('客厅环境');
    expect(f.instance.canSave).toBe(false); f.instance.ngOnDestroy();
  });
  it('blocks writes through retained old detail after a failed fresh refresh until a complete read succeeds', async () => {
    const f = await opened(); draft(f); await f.instance.save();
    expect(f.instance.canSave).toBe(true);
    f.history.detail.mockRejectedValueOnce(Error('network'));
    await f.instance.refresh();
    expect(f.instance.state().detail!.policy!.revision).toBe(1);
    expect(f.instance.state().notice).toContain('服务器已确认');
    expect(f.instance.state().writeBlocked).toBe(true); expect(f.instance.canSave).toBe(false);
    await f.instance.save(); expect(f.history.save).toHaveBeenCalledTimes(1);
    f.history.detail.mockResolvedValueOnce({ ...detail(), policy: { revision: 2, enabled: false, manifestFingerprint: hash,
      keys: ['reading'], intervalMs: 60000, updatedAt: now } });
    await f.instance.refresh(); expect(f.instance.state().writeBlocked).toBe(false); expect(f.instance.canSave).toBe(true);
    expect(f.history.save).toHaveBeenCalledTimes(1); await f.instance.save();
    expect(f.history.save.mock.calls[1][1].expectedRevision).toBe(2); f.instance.ngOnDestroy();
  });
  it('describes a capacity pause without assuming the live page was its cause', async () => {
    const f = setup(); f.history.detail.mockResolvedValueOnce({ ...detail(), runtime: { phase: 'capacity', failures: 0 } });
    f.instance.ionViewWillEnter(); await settled(f.instance);
    expect(f.instance.phaseLabel).toContain('资源或报文容量受限'); expect(f.instance.phaseLabel).not.toContain('页面');
    f.instance.ngOnDestroy();
  });
  it('clears sensitive policy/sample data on save denial and never repeats the write', async () => {
    const f = await opened(); draft(f);
    f.history.save.mockRejectedValueOnce(new GatewayHttpError({ httpStatus: 403, code: 'DENIED', message: 'denied' }));
    await f.instance.save(); expect(f.instance.state().detail).toBeNull(); expect(f.instance.state().rows).toEqual([]);
    expect(f.instance.state().error).toContain('权限'); await f.instance.save(); expect(f.history.save).toHaveBeenCalledTimes(1);
    expect(f.instance.deviceName).toBe('设备');
    f.history.detail.mockRejectedValueOnce(Error('offline')); await f.instance.refresh();
    expect(f.instance.deviceName).toBe('设备');
    await f.instance.refresh(); expect(f.instance.deviceName).toBe('客厅环境');
    f.instance.ngOnDestroy();
  });
  it.each([403, 404, 'catalog'] as const)('requires explicit refresh after %s access loss even on foreground', async reason => {
    const f = await opened();
    try {
      f.instance.changeKey('reading'); await settled(f.instance);
      if (reason === 'catalog') {
        f.device.config.disabled = true; f.data.deviceDataLoader.next(true);
        f.device.config.disabled = false; f.data.deviceDataLoader.next(true);
      } else {
        draft(f);
        f.history.save.mockRejectedValueOnce(new GatewayHttpError({ httpStatus: reason, code: 'DENIED', message: 'denied' }));
        await f.instance.save();
      }
      const error = f.instance.state().error;
      expect(error).toContain('权限');
      f.visibility.active.next(false); f.visibility.active.next(true); await settled(f.instance);
      expect(f.instance.canQuery).toBe(true);
      expect(f.history.detail).toHaveBeenCalledTimes(2); expect(f.history.read).toHaveBeenCalledTimes(2);
      expect(f.instance.state()).toMatchObject({ error, detail: null, rows: [], key: '', to: 0 });
      expect(f.instance.canFilter).toBe(false); expect(f.instance.canSave).toBe(false);
      await f.instance.refresh();
      expect(f.history.detail).toHaveBeenCalledTimes(3); expect(f.history.read).toHaveBeenCalledTimes(3);
      expect(f.history.read.mock.calls[2][1].key).toBeUndefined();
      expect(f.instance.canFilter).toBe(true); expect(f.instance.state().error).toBe('');
      expect(f.history.save).toHaveBeenCalledTimes(reason === 'catalog' ? 0 : 1);
    } finally { f.instance.ngOnDestroy(); }
  });
  it('keeps shares read-only even if cached ownership or the server hint disagrees', async () => {
    const f = await opened(); f.device.config.isShared = true; draft(f); await f.instance.save();
    expect(f.instance.canQuery).toBe(true); expect(f.instance.canConfigure).toBe(false); expect(f.history.save).not.toHaveBeenCalled();
    f.device.config.isShared = false;
    f.history.detail.mockResolvedValueOnce({ ...detail(), canConfigure: false }); await f.instance.refresh();
    draft(f); await f.instance.save(); expect(f.history.save).not.toHaveBeenCalled(); f.instance.ngOnDestroy();
  });
  it('bounds field selection without hardcoding firmware capacity and disables the old exact policy after Manifest changes', async () => {
    const f = await opened(); const fields = Array.from({ length: 5 }, (_, n) => ({ key: String(n), type: 2 }));
    f.history.detail.mockResolvedValueOnce({ ...detail(), fields }); await f.instance.refresh();
    fields.forEach(field => f.instance.selectField(field.key, true)); expect(f.instance.state().draftKeys).toHaveLength(4);
    f.history.detail.mockResolvedValueOnce({ ...detail(), manifestFingerprint: 'b'.repeat(64), fields: [], policy: {
      revision: 3, enabled: true, manifestFingerprint: hash, keys: ['old-reading'], intervalMs: 60000, updatedAt: now },
      runtime: { phase: 'manifest-changed', failures: 0 } }); await f.instance.refresh();
    expect(f.instance.canSave).toBe(false); f.instance.setEnabled(false); expect(f.instance.canSave).toBe(true);
    await f.instance.save(); expect(f.history.save.mock.calls[0][1]).toEqual({ expectedRevision: 3, enabled: false, manifestFingerprint: hash, keys: ['old-reading'] });
    f.instance.ngOnDestroy();
  });
  it.each(['leave', 'destroy', 'account', 'retired', 'background'])('clears sensitive samples/settings and fences late results after %s', async reason => {
    const f = setup(), pending = deferred<any>(); f.history.detail.mockReturnValueOnce(pending.promise);
    f.instance.ionViewWillEnter(); const signal = f.history.read.mock.calls[0][2];
    if (reason === 'leave') f.instance.ionViewWillLeave();
    if (reason === 'destroy') f.instance.ngOnDestroy();
    if (reason === 'account') { f.data.auth.uuid = 'other'; ++f.data.sessionEpoch; f.data.authDataChanged.next(); }
    if (reason === 'retired') { f.device.config.disabled = true; f.data.deviceDataLoader.next(true); }
    if (reason === 'background') f.visibility.active.next(false);
    expect(signal.aborted).toBe(true); pending.resolve(detail()); await Promise.resolve(); await Promise.resolve();
    expect(f.instance.state().rows).toEqual([]); expect(f.instance.state().detail).toBeNull();
    expect(f.instance.state().draftKeys).toEqual([]); expect(f.instance.state().ready).toBe(false);
    if (reason !== 'destroy') f.instance.ngOnDestroy();
  });
  it.each(['account', 'session', 'device', 'same'])('scopes uncertain-save notices when reopening the page (%s)', async change => {
    const f = await opened();
    try {
      draft(f); f.history.save.mockRejectedValueOnce(Error('timeout'));
      await f.instance.save(); expect(f.instance.state().writeBlocked).toBe(true);
      f.instance.ionViewWillLeave();
      if (change === 'account') f.data.auth.uuid = 'other';
      if (change === 'session') ++f.data.sessionEpoch;
      if (change === 'device') {
        f.route.snapshot.paramMap.get = () => 'device_b';
        Object.assign(f.data.device.dict, { device_b: f.device });
        f.history.detail.mockResolvedValueOnce({ ...detail(), logicalDeviceId: 'device_b' });
        f.history.read.mockImplementationOnce(async (logicalDeviceId, query) => ({ ...page(query), logicalDeviceId }));
      }
      f.data.authDataChanged.next();
      f.instance.ionViewWillEnter(); await settled(f.instance);
      expect(f.history.save).toHaveBeenCalledTimes(1); expect(f.history.read).toHaveBeenCalledTimes(2);
      expect(f.instance.state()).toMatchObject({ ready: true, writeBlocked: false, draftKeys: [], error: '' });
      if (change === 'same') expect(f.instance.state().notice).toContain('不会自动重发');
      else expect(f.instance.state().notice).toBe('');
    } finally { f.instance.ngOnDestroy(); }
  });
  it('aborts an uncertain save on background, then only reads and never resends on foreground', async () => {
    const f = await opened(), pending = deferred<any>(); draft(f); f.history.save.mockReturnValueOnce(pending.promise);
    const saved = f.instance.save(); const signal = f.history.save.mock.calls[0][2];
    f.visibility.active.next(false); expect(signal.aborted).toBe(true); expect(f.instance.state().detail).toBeNull();
    f.visibility.active.next(true); await settled(f.instance); expect(f.history.save).toHaveBeenCalledTimes(1);
    expect(f.instance.state().notice).toContain('只读刷新');
    pending.resolve({ ...detail(), policy: { revision: 1, enabled: true, manifestFingerprint: hash, keys: ['reading'], intervalMs: 60000, updatedAt: now } });
    await saved; expect(f.instance.state().detail!.policy).toBeNull(); f.instance.ngOnDestroy();
  });
  for (const last of ['more', 'terminal', 'exact', 'invalid-tail']) {
    it(`keeps the server cursor limit after a short page and checks the whole ${last} response`, async () => {
      const f = setup(), counts = [50, 40, 50, 50, last === 'exact' ? 10 : 38];
      let index = 0, record = 500;
      f.history.read.mockImplementation(async (_id, query) => {
        const rows = Array.from({ length: counts[index] }, () => row(query, record--));
        if (index === 4 && rows.length > 10) rows[10].key = 'retired_reading';
        if (last === 'invalid-tail' && index === 4) rows[37].state.cbor = 'Ag';
        const cursor = index < 4 || last === 'more' ? btoa(`p0${index}`) : null;
        ++index;
        const response = page(query, rows, cursor);
        parsePeriodicHistoryPage(response, id, query);
        return response;
      });
      try {
        f.instance.ionViewWillEnter(); await settled(f.instance);
        for (let n = 1; n < counts.length; n++) await f.instance.loadMore();
        const state = f.instance.state();
        expect(f.history.read.mock.calls.map(([, q]) => [q.limit, q.before])).toEqual(
          counts.map((_, n) => [50, n ? btoa(`p0${n - 1}`) : undefined]));
        if (last === 'invalid-tail') {
          expect(state.error).not.toBe('');
          expect(state.rows).toEqual([]);
          expect(f.instance.keyOptions.some(field => field.key === 'retired_reading')).toBe(false);
          return;
        }
        expect(state.error).toBe('');
        expect(state.rows.map(r => r.id)).toEqual(Array.from({ length: 200 }, (_, n) => String(500 - n)));
        expect(f.instance.bounded).toBe(last !== 'exact');
        expect(state.rows.some(item => item.key === 'retired_reading')).toBe(false);
        expect(f.instance.keyOptions.some(field => field.key === 'retired_reading')).toBe(last !== 'exact');
        expect(f.instance.canLoadMore).toBe(false);
        expect(state.nextCursor).toBe(last === 'more' ? btoa('p04') : null);
        await f.instance.loadMore();
        expect(f.history.read).toHaveBeenCalledTimes(5);
        f.history.read.mockImplementationOnce(async (_id, query) => page(query, []));
        await f.instance.refresh();
        expect(f.instance.bounded).toBe(false);
        expect(f.instance.state().rows).toEqual([]);
        expect(f.instance.keyOptions.some(field => field.key === 'retired_reading')).toBe(false);
      } finally { f.instance.ngOnDestroy(); }
    });
  }
  it('caps rows to 200 across frozen range pagination, preserving exact historical field filters', async () => {
    const f = setup(); f.history.read.mockImplementation(async (_id, query) => {
      const start = 1000 - (f.history.read.mock.calls.length - 1) * 50;
      return page(query, Array.from({ length: 50 }, (_, n) => row(query, start - n)), 'YWJj');
    });
    f.instance.ionViewWillEnter(); await settled(f.instance);
    for (let n = 0; n < 3; ++n) await f.instance.loadMore();
    expect(f.instance.state().rows).toHaveLength(200); expect(f.instance.bounded).toBe(true);
    await f.instance.loadMore(); expect(f.history.read).toHaveBeenCalledTimes(4); f.instance.ngOnDestroy();
  });
  it('keeps the exact applied window on refresh, filtering, pagination and foreground restore', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now); const f = await opened();
    const window = { from: f.instance.state().from, to: f.instance.state().to };
    clock.mockReturnValue(now + 7200000);
    await f.instance.refresh(); f.instance.changeKey('reading'); await settled(f.instance);
    f.instance.state.update(s => ({ ...s, nextCursor: 'YWJj' }));
    f.history.read.mockImplementationOnce(async (_id, query) => page(query, [row(query, 99)]));
    await f.instance.loadMore();
    f.visibility.active.next(false); f.visibility.active.next(true); await settled(f.instance);
    expect(f.instance.state().key).toBe('reading');
    for (const call of f.history.read.mock.calls) expect({ from: call[1].from, to: call[1].to }).toEqual(window);
    f.instance.latestWindow(); await settled(f.instance);
    expect(f.instance.state().to).toBe(now + 7200000); expect(f.instance.state().to - f.instance.state().from).toBe(86400000);
    f.instance.ngOnDestroy();
  });
  it('retains an unapplied time across width changes and queries it only on explicit apply', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(now);
    const f = await opened(), draftEnd = '2023-11-12T12:00';
    f.instance.editEnd(draftEnd);
    f.instance.changeRange(3600000); await settled(f.instance);
    expect(f.history.read.mock.calls.at(-1)![1]).toEqual({ from: now - 3600000, to: now, limit: 50 });
    expect(f.instance.state().endInput).toBe(draftEnd);
    expect(f.instance.canApplyWindow).toBe(true);
    f.instance.applyWindow(); await settled(f.instance);
    const to = new Date(2023, 10, 12, 12, 0).getTime();
    expect(f.history.read.mock.calls.at(-1)![1]).toEqual({ from: to - 3600000, to, limit: 50 });
    expect(f.instance.windowPending).toBe(false);
    expect(f.history.save).not.toHaveBeenCalled(); f.instance.ngOnDestroy();
  });
  it('changes width around the fixed end and flips adjacent windows without reusing a cursor', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(now); const f = await opened();
    f.instance.changeRange(3600000); await settled(f.instance);
    expect(f.instance.state().to).toBe(now); expect(f.instance.state().from).toBe(now - 3600000);
    f.instance.state.update(s => ({ ...s, nextCursor: 'YWJj' }));
    expect(f.instance.canShiftWindow(1)).toBe(false); f.instance.shiftWindow(1);
    expect(f.history.read).toHaveBeenCalledTimes(2);
    f.instance.shiftWindow(-1); await settled(f.instance);
    expect(f.history.read.mock.calls.at(-1)![1]).toEqual({ from: now - 7200000, to: now - 3600000, limit: 50 });
    expect(f.instance.state().nextCursor).toBeNull(); expect(f.instance.canShiftWindow(1)).toBe(true);
    f.instance.shiftWindow(1); await settled(f.instance); expect(f.instance.state().to).toBe(now);
    f.instance.ngOnDestroy();
  });
  it.each(['', '2026-02-30T12:00', '2030-01-01T00:00', '1970-01-01T01:00'])('does not query or mislabel existing rows for invalid local end %s', async value => {
    vi.spyOn(Date, 'now').mockReturnValue(now); const f = await opened(), previous = f.instance.state();
    f.instance.editEnd(value); expect(f.instance.windowPending).toBe(true); expect(f.instance.windowError).not.toBe('');
    expect(f.instance.canApplyWindow).toBe(false); f.instance.applyWindow();
    expect(f.history.read).toHaveBeenCalledTimes(1); expect(f.instance.state().rows).toEqual(previous.rows);
    expect(f.instance.state().to).toBe(previous.to); expect(f.history.save).not.toHaveBeenCalled(); f.instance.ngOnDestroy();
  });
  it('applies a local end only on request and retries failures in that same UTC window', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now); const f = await opened();
    f.instance.editEnd('2023-11-12T12:00'); expect(f.history.read).toHaveBeenCalledTimes(1);
    f.history.read.mockRejectedValueOnce(Error('network')); f.instance.applyWindow(); await settled(f.instance);
    const to = new Date(2023, 10, 12, 12, 0).getTime();
    expect(f.instance.state().to).toBe(to); expect(f.instance.state().rows).toEqual([]); expect(f.instance.state().writeBlocked).toBe(true);
    clock.mockReturnValue(now + 7200000); await f.instance.refresh();
    expect(f.history.read.mock.calls.at(-1)![1]).toEqual({ from: to - 86400000, to, limit: 50 });
    expect(f.instance.windowPending).toBe(false); f.instance.ngOnDestroy();
  });
  it('does not unlock unknown policy saves by window edits or failed window reads', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(now); const f = await opened(); draft(f);
    f.history.save.mockRejectedValueOnce(Error('timeout')); await f.instance.save();
    f.instance.editEnd('2023-11-12T12:00'); expect(f.instance.canSave).toBe(false);
    f.history.detail.mockRejectedValueOnce(Error('network')); f.instance.applyWindow(); await settled(f.instance);
    expect(f.instance.state().writeBlocked).toBe(true); await f.instance.save(); expect(f.history.save).toHaveBeenCalledTimes(1);
    await f.instance.refresh(); expect(f.instance.state().notice).toContain('不会自动重发');
    expect(f.history.save).toHaveBeenCalledTimes(1); f.instance.ngOnDestroy();
  });
  it('fences a late old window result after background and resumes only the selected range', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(now); const f = await opened(), pending = deferred<any>();
    f.history.read.mockReturnValueOnce(pending.promise); f.instance.shiftWindow(-1);
    const query = f.history.read.mock.calls.at(-1)![1], signal = f.history.read.mock.calls.at(-1)![2];
    f.visibility.active.next(false); expect(signal.aborted).toBe(true);
    f.visibility.active.next(true); await settled(f.instance); const current = f.instance.state().rows;
    pending.resolve(page(query, [row(query, 999)])); await Promise.resolve(); await Promise.resolve();
    expect(f.instance.state().rows).toEqual(current); expect(f.instance.state().to).toBe(now - 86400000);
    f.instance.ngOnDestroy();
  });
  it.each([403, 404])('clears policy and rows after actual HTTP %i permission denial', async status => {
    const f = await opened(); f.history.read.mockRejectedValueOnce(new GatewayHttpError({ httpStatus: status, code: 'DENIED', message: 'denied' }));
    await f.instance.refresh(); expect(f.instance.state().detail).toBeNull(); expect(f.instance.state().rows).toEqual([]);
    const reads = f.history.read.mock.calls.length;
    f.instance.editEnd('2023-11-12T12:00');
    expect(f.instance.state().endInput).toBe('');
    f.instance.changeRange(3600000); f.instance.latestWindow(); f.instance.changeKey('');
    expect(f.history.read).toHaveBeenCalledTimes(reads);
    expect(f.instance.canConfigure).toBe(false); expect(f.instance.state().error).toContain('权限'); f.instance.ngOnDestroy();
  });
  it.each(['policy', 'history'] as const)('honours a late %s denial after the parallel read failed transiently', async source => {
    const f = await opened(), delayed = deferred<void>();
    try {
      f.instance.changeKey('reading'); await settled(f.instance); draft(f);
      f.instance.editEnd('2023-09-17T00:00');
      const denied = delayed.promise.then(() => {
        throw new GatewayHttpError({ httpStatus: source === 'policy' ? 403 : 404, code: 'ACCESS_CHANGED', message: 'private' });
      });
      const transient = new GatewayHttpError({ httpStatus: 503, code: 'SOURCE_UNAVAILABLE', message: 'private' });
      if (source === 'policy') {
        f.history.read.mockRejectedValueOnce(transient); f.history.detail.mockReturnValueOnce(denied);
      } else {
        f.history.detail.mockRejectedValueOnce(transient); f.history.read.mockReturnValueOnce(denied);
      }
      const pending = f.instance.refresh();
      await Promise.resolve(); await Promise.resolve();
      delayed.resolve(); await pending;
      expect(f.instance.state()).toMatchObject({ ready: false, rows: [], detail: null, key: '', from: 0, to: 0,
        endInput: '', draftKeys: [], busy: false });
      expect(f.instance.state().error).toContain('权限');
      expect(f.instance.deviceName).toBe('设备');
      expect(f.instance.canSave).toBe(false);
      expect(f.history.save).not.toHaveBeenCalled();
    } finally { delayed.resolve(); f.instance.ngOnDestroy(); }
  });
  it.each(['account', 'retired', 'page-denied'] as const)('clears the applied range and pending end on %s', async reason => {
    vi.spyOn(Date, 'now').mockReturnValue(now);
    const f = await opened();
    try {
      f.instance.changeRange(3600000); await settled(f.instance);
      f.instance.shiftWindow(-1); await settled(f.instance);
      f.history.read.mockImplementationOnce(async (_id, q) => page(q, [row(q)], 'YWJj'));
      f.instance.changeKey('reading'); await settled(f.instance);
      f.instance.editEnd('2023-09-17T00:00');
      expect(f.instance.state()).toMatchObject({ key: 'reading', to: now - 3600000, nextCursor: 'YWJj' });
      if (reason === 'account') {
        f.data.sessionEpoch++; f.data.authDataChanged.next();
      } else if (reason === 'retired') {
        f.device.config.disabled = true; f.data.deviceDataLoader.next(true);
      } else {
        f.history.read.mockRejectedValueOnce(new GatewayHttpError({ httpStatus: 403, code: 'ACCESS_CHANGED', message: 'denied' }));
        await f.instance.loadMore();
      }
      expect(f.instance.state()).toMatchObject({ key: '', from: 0, to: 0, endInput: '', rangeMs: 86400000,
        ready: false, rows: [], nextCursor: null, detail: null });
      expect(f.instance.keyOptions).toEqual([]);
      expect(f.instance.canLoadMore).toBe(false);
      expect(f.instance.windowPending).toBe(false);
      const calls = f.history.read.mock.calls.length;
      f.visibility.active.next(false); f.visibility.active.next(true); await settled(f.instance);
      expect(f.history.read).toHaveBeenCalledTimes(calls);
      expect(f.history.save).not.toHaveBeenCalled();
    } finally { f.instance.ngOnDestroy(); }
  });
});

describe('Online trends manual read recovery', () => {
  afterEach(() => vi.restoreAllMocks());
  it.each(['network', 401, 429, 503])('manual read recovery waits for an explicit read after %s, not visibility changes', async failure => {
    const f = setup();
    f.history.read.mockRejectedValueOnce(typeof failure === 'number'
      ? new GatewayHttpError({ httpStatus: failure, code: 'UNAVAILABLE', message: 'private upstream detail' })
      : Error('private upstream detail'));
    try {
      f.instance.ionViewWillEnter(); await settled(f.instance);
      const error = f.instance.state().error;
      expect(error).toContain('手动刷新'); expect(error).not.toContain('private');
      for (let n = 0; n < 2; ++n) {
        f.visibility.active.next(false);
        expect(f.instance.state().rows).toEqual([]); expect(f.instance.state().detail).toBeNull();
        expect(f.instance.state().draftKeys).toEqual([]);
        f.visibility.active.next(true); await settled(f.instance);
        expect(f.history.read).toHaveBeenCalledTimes(1); expect(f.history.detail).toHaveBeenCalledTimes(1);
        expect(f.instance.state().error).toBe(error); expect(f.instance.canSave).toBe(false);
      }
      await f.instance.refresh();
      expect(f.history.read).toHaveBeenCalledTimes(2); expect(f.history.detail).toHaveBeenCalledTimes(2);
      expect(f.instance.state().ready).toBe(true); expect(f.instance.state().error).toBe('');
      f.visibility.active.next(false); f.visibility.active.next(true); await settled(f.instance);
      expect(f.history.read).toHaveBeenCalledTimes(3); expect(f.history.save).not.toHaveBeenCalled();
    } finally { f.instance.ngOnDestroy(); }
  });
  it.each(['permission', 'overlap'])('manual read recovery discards a failed %s page and refreshes from the first page', async failure => {
    const f = setup();
    f.history.read.mockImplementationOnce(async (_id, query) => page(query, [row(query)], 'YWJj'));
    try {
      f.instance.ionViewWillEnter(); await settled(f.instance);
      if (failure === 'permission') f.history.read.mockRejectedValueOnce(new GatewayHttpError({ httpStatus: 403, code: 'DENIED', message: 'private' }));
      await f.instance.loadMore();
      expect(f.instance.state().ready).toBe(false); expect(f.instance.state().rows).toEqual([]);
      expect(f.instance.state().nextCursor).toBeNull();
      const error = f.instance.state().error;
      f.visibility.active.next(false); f.visibility.active.next(true); await settled(f.instance);
      expect(f.history.read).toHaveBeenCalledTimes(2); expect(f.history.detail).toHaveBeenCalledTimes(1);
      expect(f.instance.state().error).toBe(error); expect(f.instance.canSave).toBe(false);
      await f.instance.refresh();
      expect(f.history.read.mock.calls[2][1].before).toBeUndefined();
      expect(f.instance.state().ready).toBe(true); expect(f.history.save).not.toHaveBeenCalled();
    } finally { f.instance.ngOnDestroy(); }
  });
  it('manual read recovery preserves unknown-save fencing through a failed reconciliation and only unlocks a fresh revision', async () => {
    const f = await opened(); draft(f);
    try {
      f.history.save.mockRejectedValueOnce(Error('unknown'));
      await f.instance.save();
      f.history.detail.mockRejectedValueOnce(Error('read failed'));
      await f.instance.refresh();
      f.visibility.active.next(false); f.visibility.active.next(true); await settled(f.instance);
      expect(f.history.detail).toHaveBeenCalledTimes(2); expect(f.history.read).toHaveBeenCalledTimes(2);
      expect(f.instance.canSave).toBe(false); await f.instance.save();
      expect(f.history.save).toHaveBeenCalledTimes(1);
      f.history.detail.mockResolvedValueOnce({ ...detail(), policy: { revision: 2, enabled: false,
        manifestFingerprint: hash, keys: ['reading'], intervalMs: 60000, updatedAt: now } });
      await f.instance.refresh();
      expect(f.instance.state().notice).toContain('不会自动重发'); expect(f.instance.canSave).toBe(true);
      await f.instance.save(); expect(f.history.save.mock.calls[1][1].expectedRevision).toBe(2);
    } finally { f.instance.ngOnDestroy(); }
  });
  it('manual read recovery does not suppress the separate read-only recovery of a later interrupted save', async () => {
    const f = setup(), pending = deferred<any>();
    let saved: Promise<void> | undefined;
    try {
      f.history.read.mockRejectedValueOnce(Error('network'));
      f.instance.ionViewWillEnter(); await settled(f.instance);
      f.visibility.active.next(false); f.visibility.active.next(true); await settled(f.instance);
      expect(f.history.read).toHaveBeenCalledTimes(1);
      await f.instance.refresh(); draft(f); f.history.save.mockReturnValueOnce(pending.promise);
      saved = f.instance.save(); const signal = f.history.save.mock.calls[0][2];
      f.visibility.active.next(false); expect(signal.aborted).toBe(true);
      f.visibility.active.next(true); await settled(f.instance);
      expect(f.history.read).toHaveBeenCalledTimes(3); expect(f.history.detail).toHaveBeenCalledTimes(3);
      expect(f.instance.state().notice).toContain('只读刷新'); expect(f.history.save).toHaveBeenCalledTimes(1);
      pending.resolve(detail()); await saved;
      expect(f.instance.state().detail!.policy).toBeNull();
    } finally { pending.resolve(detail()); await saved; f.instance.ngOnDestroy(); }
  });
  it('manual read recovery clears its failed-read context on leave or account change, with no request until re-entry', async () => {
    const f = setup();
    try {
      f.history.read.mockRejectedValueOnce(Error('network'));
      f.instance.ionViewWillEnter(); await settled(f.instance);
      f.instance.ionViewWillLeave();
      expect(f.instance.state().error).toBe('');
      f.visibility.active.next(false); f.visibility.active.next(true);
      expect(f.history.read).toHaveBeenCalledTimes(1);
      f.instance.ionViewWillEnter(); await settled(f.instance);
      expect(f.history.read).toHaveBeenCalledTimes(2); expect(f.instance.state().ready).toBe(true);
      f.history.read.mockRejectedValueOnce(Error('network')); await f.instance.refresh();
      f.data.auth.uuid = 'other'; ++f.data.sessionEpoch; f.data.authDataChanged.next();
      f.visibility.active.next(false); f.visibility.active.next(true);
      expect(f.history.read).toHaveBeenCalledTimes(3); expect(f.instance.state().error).toBe('');
      expect(f.instance.state().detail).toBeNull(); expect(f.instance.canSave).toBe(false);
      f.instance.ionViewWillEnter(); await settled(f.instance);
      expect(f.history.read).toHaveBeenCalledTimes(4); expect(f.history.save).not.toHaveBeenCalled();
    } finally { f.instance.ngOnDestroy(); }
  });
});
