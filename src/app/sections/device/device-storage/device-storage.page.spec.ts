import '@angular/compiler';
import { BehaviorSubject, Subject } from 'rxjs';
import { DeviceStoragePage } from './device-storage.page';
import { DeviceTrendsPage } from '../device-trends/device-trends.page';
import { historyLinkInfo, takeHistoryVisit } from './history-navigation';
import { GatewayHttpError } from '../../../core/model/response.model';
import { parseStateHistoryPage, StateHistoryItem, StateHistoryQuery, STATE_HISTORY_MAX_AGE_MS, STATE_HISTORY_MAX_RECORDS,
  STATE_HISTORY_RECORDED_TYPES } from '../../../core/device-v2/state-history';

const id = 'device_a', now = 1700000000000;
function item(query: StateHistoryQuery, recordId = '100'): StateHistoryItem {
  return { id: recordId, segmentId: '12345678-1234-4234-9234-123456789abc', key: query.key ?? 'power', kind: 0, type: 0,
    state: { type: 0, cbor: '9Q', value: true }, revision: 2, manifestFingerprint: 'a'.repeat(64), observedAt: query.to - 1000, event: 'change' };
}
function result(query: StateHistoryQuery, items = [item(query)], nextCursor: string | null = null) {
  return { logicalDeviceId: id, from: query.from, to: query.to, items, nextCursor,
    retention: { maxAgeMs: STATE_HISTORY_MAX_AGE_MS, maxRecords: STATE_HISTORY_MAX_RECORDS },
    timeBasis: 'serverAcceptedAt', source: 'broker-state', recordedTypes: [...STATE_HISTORY_RECORDED_TYPES] };
}
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(done => resolve = done); return { promise, resolve }; }
function setup() {
  const device = { config: { mode: 'bbp2', customName: '旧设备名', disabled: false, isPreview: false }, cloudEnabled: true,
    displayMetadata: { logicalDeviceId: id, revision: 1, name: '客厅灯', capabilities: [
      { key: 'power', kind: 0, type: 0, displayName: '电源开关', trueLabel: '亮', falseLabel: '灭' } ] } };
  const data = { auth: { uuid: 'owner' }, sessionEpoch: 1, authDataChanged: new Subject<void>(),
    deviceDataLoader: new BehaviorSubject(true), device: { dict: { [id]: device } } };
  const visibility = { active: new BehaviorSubject(true) };
  const history = { read: vi.fn(async (_id: string, query: StateHistoryQuery, _signal: AbortSignal) => result(query)) };
  const route = { snapshot: { paramMap: { get: (): string => id } } };
  const manifests = { load: vi.fn(() => ({ fields: [{ key: 'power', kind: 0, type: 0 },
    { key: ' power ', kind: 0, type: 0 }, { key: 'byte_data', kind: 0, type: 6 }, { key: 'null_data', kind: 0, type: 9 },
    { key: 'press', kind: 1, type: 0 }] })) };
  const navigation = { info: undefined as unknown };
  const router = { currentNavigation: () => null, lastSuccessfulNavigation: () => ({ extras: navigation }) };
  const page = new DeviceStoragePage(route as any, data as any, history as any, manifests as any, visibility as any, router as any);
  return { page, history, data, device, visibility, manifests, route, router, navigation };
}
async function settled(page: DeviceStoragePage) { await vi.waitFor(() => expect(page.state().busy).toBe(false)); }

describe('State history page existing account/read lifecycle', () => {
  afterEach(() => vi.restoreAllMocks());
  // Synthetic frames isolate changes between reflow and the scheduled scroll.
  // tests/history-mobile.browser.mjs covers the actual IonContent geometry.
  it.each(['unchanged', 'leave', 'destroy', 'account', 'device', 'revoked', 'background',
    'refresh', 'page', 'wheel', 'pointerdown', 'touchstart', 'keydown', 'up', 'height', 'middle', 'same orientation'])(
    'only follows the same visible tail across rotation: %s', async action => {
      const f = setup();
      if (action === 'page') f.history.read
        .mockImplementationOnce(async (_, q) => result(q, [item(q)], 'YWJj'))
        .mockImplementationOnce(async (_, q) => result(q, [item(q, '99')]));
      let seq = 0;
      const frames = new Map<number, FrameRequestCallback>();
      const win = Object.assign(new EventTarget(), {
        innerWidth: 568, innerHeight: 320,
        requestAnimationFrame(cb: FrameRequestCallback) { frames.set(++seq, cb); return seq; },
        cancelAnimationFrame(n: number) { frames.delete(n); },
      });
      const tick = () => { const batch = [...frames.values()]; frames.clear(); batch.forEach(cb => cb(0)); };
      const scroll = Object.assign(new EventTarget(), {
        ownerDocument: { defaultView: win }, isConnected: true, clientHeight: 320,
        scrollHeight: 1320, scrollTop: action === 'middle' ? 500 : 1000,
      });
      Object.assign(f.page, { content: { getScrollElement: async () => scroll } });
      try {
        f.page.ionViewWillEnter(); await settled(f.page);
        scroll.dispatchEvent(new Event('scroll'));
        win.innerWidth = action === 'height' ? 568 : action === 'same orientation' ? 520 : 320;
        win.innerHeight = action === 'height' ? 640 : action === 'same orientation' ? 360 : 568;
        scroll.clientHeight = win.innerHeight; scroll.scrollHeight = 2000 + win.innerHeight;
        win.dispatchEvent(new Event('resize')); tick();
        expect(frames.size).toBe(['height', 'middle', 'same orientation'].includes(action) ? 0 : 1);
        if (action === 'leave') f.page.ionViewWillLeave();
        if (action === 'destroy') f.page.ngOnDestroy();
        if (action === 'account') { f.data.sessionEpoch++; f.data.authDataChanged.next(); }
        if (action === 'device') {
          Object.assign(f.data.device.dict, { device_b: { ...f.device } });
          f.page.id = 'device_b';
          expect(f.page.canQuery).toBe(true);
        }
        if (action === 'revoked') { f.device.config.disabled = true; f.data.deviceDataLoader.next(true); }
        if (action === 'background') f.visibility.active.next(false);
        if (action === 'refresh') await f.page.refresh();
        if (action === 'page') { await f.page.loadMore(); expect(f.page.state().rows).toHaveLength(2); }
        if (['wheel', 'touchstart', 'pointerdown', 'keydown'].includes(action)) scroll.dispatchEvent(new Event(action));
        if (action === 'up') { scroll.scrollTop = 200; scroll.dispatchEvent(new Event('scroll')); }
        if (['leave', 'destroy', 'account'].includes(action)) expect(frames.size).toBe(0);
        const priorTop = scroll.scrollTop;
        tick();
        expect(scroll.scrollTop).toBe(action === 'unchanged' ? 2000 : priorTop);
        expect(f.history.read).toHaveBeenCalledTimes(['refresh', 'page'].includes(action) ? 2 : 1);
        expect(frames.size).toBe(0);
      } finally { if (action !== 'destroy') f.page.ngOnDestroy(); }
    });
  it('round-trips independent filters only on direct history links and reads fresh first pages', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now), f = setup();
    const samples = { detail: vi.fn().mockResolvedValue({ logicalDeviceId: id, fields: [{ key: 'temp', type: 2 }],
      manifestFingerprint: 'b'.repeat(64), policy: null, runtime: { phase: 'disabled' }, canConfigure: false }),
      read: vi.fn().mockResolvedValue({ items: [], nextCursor: null }), save: vi.fn() };
    const trends = new DeviceTrendsPage(f.route as any, f.data as any, samples as any, f.visibility as any, f.router as any);
    const done = () => vi.waitFor(() => expect(trends.state().busy).toBe(false));
    try {
      f.page.ionViewWillEnter(); await settled(f.page);
      f.page.changeRange(3600000); await settled(f.page);
      f.page.changeKey(' power '); await settled(f.page);
      f.page.state.update(s => ({ ...s, nextCursor: 'YWJj' }));
      f.navigation.info = f.page.trendsInfo;
      expect(JSON.stringify(f.navigation.info)).toBe('{}');
      f.page.ionViewWillLeave(); trends.ionViewWillEnter(); await done();
      expect(samples.read.mock.calls[0][1]).toEqual({ from: now - 86400000, to: now, limit: 50 });
      trends.changeKey('temp'); await done();
      trends.shiftWindow(-1); await done();
      trends.editEnd('2023-10-30T10:13');
      f.navigation.info = trends.historyInfo;
      trends.ionViewWillLeave(); clock.mockReturnValue(now + 60000);
      f.page.ionViewWillEnter(); await settled(f.page);
      expect(f.history.read.mock.calls.at(-1)![1]).toEqual({
        key: ' power ', from: now + 60000 - 3600000, to: now + 60000, limit: 50 });
      f.navigation.info = f.page.trendsInfo;
      f.page.ionViewWillLeave(); trends.ionViewWillEnter(); await done();
      expect(samples.read.mock.calls.at(-1)![1]).toEqual({
        key: 'temp', from: now - 2 * 86400000, to: now - 86400000, limit: 50 });
      expect(trends.windowPending).toBe(false);
      trends.ionViewWillLeave(); trends.ionViewWillEnter(); await done();
      expect(trends.state().key).toBe('');
      expect(samples.save).not.toHaveBeenCalled();
    } finally { f.page.ngOnDestroy(); trends.ngOnDestroy(); }
  });
  it.each(['device', 'target', 'account', 'authority', 'epoch'])('discards a history handoff on %s change', change => {
    const scope = { authority: 'example', accountId: 'owner', sessionEpoch: 1 };
    const info = historyLinkInfo({ target: 'storage', deviceId: id, account: scope, storage: { key: 'old', rangeMs: 3600000 } });
    const router = { currentNavigation: () => ({ extras: { info } }) } as any;
    const account = { ...scope };
    if (change === 'account') account.accountId = 'other';
    if (change === 'authority') account.authority = 'other';
    if (change === 'epoch') account.sessionEpoch++;
    expect(takeHistoryVisit(router, change === 'target' ? 'trends' : 'storage',
      change === 'device' ? 'device_b' : id, account)).toBeUndefined();
    expect(takeHistoryVisit(router, 'storage', id, scope)).toBeUndefined();
  });
  it('waits for secure account restoration and the device catalog before a cold deep-link query', async () => {
    const f = setup(), auth = new BehaviorSubject(false), init = new BehaviorSubject(false);
    Object.assign(f.data, { auth: null, authRestoreCompleted: auth, initCompleted: init });
    f.page.ionViewWillEnter();
    expect(f.history.read).not.toHaveBeenCalled(); expect(f.page.state().error).toBe('');
    f.data.auth = { uuid: 'owner' }; f.data.sessionEpoch++; f.data.authDataChanged.next(); auth.next(true);
    expect(f.history.read).not.toHaveBeenCalled();
    init.next(true); await vi.waitFor(() => expect(f.page.state().ready).toBe(true));
    expect(f.history.read).toHaveBeenCalledTimes(1); f.page.ngOnDestroy();
  });
  it.each(['leave', 'destroy', 'account'])('does not query a late bootstrap after %s', async reason => {
    const f = setup(), auth = new BehaviorSubject(true), init = new BehaviorSubject(false);
    Object.assign(f.data, { authRestoreCompleted: auth, initCompleted: init });
    f.page.ionViewWillEnter();
    if (reason === 'leave') f.page.ionViewWillLeave();
    if (reason === 'destroy') f.page.ngOnDestroy();
    if (reason === 'account') { f.data.auth.uuid = 'other'; f.data.sessionEpoch++; f.data.authDataChanged.next(); }
    init.next(true); await Promise.resolve(); await Promise.resolve();
    expect(f.history.read).not.toHaveBeenCalled(); expect(f.page.state().ready).toBe(false);
    if (reason !== 'destroy') f.page.ngOnDestroy();
  });
  it('opens the existing storage route with only one 24h server range read, preserving compatible names and baseline semantics', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(now);
    const f = setup(); f.page.ionViewWillEnter(); await settled(f.page);
    expect(f.history.read).toHaveBeenCalledTimes(1);
    expect(f.history.read.mock.calls[0].slice(0, 2)).toEqual([id, { from: now - 86400000, to: now, limit: 50 }]);
    expect(f.page.defaultBackHref).toBe('/device-manager/device_a'); expect(f.page.deviceName).toBe('客厅灯');
    expect(f.page.fieldLabel(f.page.state().rows[0])).toBe('电源开关'); expect(f.page.valueLabel(f.page.state().rows[0])).toBe('亮');
    expect(f.page.state().ready).toBe(true); expect(f.page.state().policyConfirmed).toBe(true);
    expect(f.page.keyOptions).toEqual([{ key: 'power', label: '电源开关' }, { key: ' power ', label: ' power ' }]);
    f.page.ngOnDestroy();
  });
  it('uses each historical kind/type, never a current incompatible alias or Number conversion for int64 values', async () => {
    const f = setup(); f.page.ionViewWillEnter(); await settled(f.page);
    const original = f.page.state().rows[0];
    const oldInteger = { ...original, type: 2, state: { type: 2, cbor: 'G___________', value: '18446744073709551615', encoding: 'uint64' as const } };
    expect(f.page.fieldLabel(oldInteger)).toBe('功率'); expect(f.page.valueLabel(oldInteger)).toBe('18446744073709551615');
    const value = Math.fround(22.7);
    expect(f.page.valueLabel({ ...original, type: 3, state: { type: 3, cbor: '-kG1mZo', value } })).toBe('22.7');
    expect(f.page.valueLabel({ ...original, type: 4, state: { type: 4, cbor: '-0A2szNAAAAA', value } })).toBe(String(value));
    f.device.displayMetadata.capabilities[0].displayName = '新电源名称';
    expect(f.page.fieldLabel(original)).toBe('新电源名称');
    expect(f.page.fieldLabel({ ...original, kind: 1 as any })).toBe('电源开关');
    expect(f.page.localText(original.observedAt)).toMatch(/ UTC[+-]\d{2}:\d{2}$/); expect(f.page.utcDate(original.observedAt)).toMatch(/Z$/);
    f.page.ngOnDestroy();
  });
  it('changes range/key exactly without trimming legal endpoint keys or polling', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(now);
    const f = setup(); f.page.ionViewWillEnter(); await settled(f.page);
    f.page.changeRange(3600000); await settled(f.page);
    f.page.changeKey(' power '); await settled(f.page);
    expect(f.history.read.mock.calls[2][1]).toEqual({ from: now - 3600000, to: now, limit: 50, key: ' power ' });
    expect(f.page.state().rows[0].key).toBe(' power ');
    f.page.changeRange(1); f.page.changeKey('unknown'); await Promise.resolve();
    expect(f.history.read).toHaveBeenCalledTimes(3); f.page.ngOnDestroy();
  });
  it('retains an exact removed-field filter after an empty refresh without guessing a new alias type', async () => {
    const f = setup(); f.history.read.mockImplementationOnce(async (_id, query) => result(query,
      [{ ...item(query), key: 'old_power', type: 1, state: { type: 1, cbor: 'AQ', value: 1 } }]));
    f.page.ionViewWillEnter(); await settled(f.page);
    expect(f.page.keyOptions.find(field => field.key === 'old_power')?.label).toBe('old_power');
    f.history.read.mockImplementationOnce(async (_id, query) => result(query, []));
    f.page.changeKey('old_power'); await settled(f.page);
    expect(f.page.state().key).toBe('old_power'); expect(f.page.state().rows).toEqual([]);
    expect(f.page.keyOptions.find(field => field.key === 'old_power')?.label).toBe('old_power');
    f.page.ngOnDestroy();
  });
  it.each(['account', 'device', 'retired'])('forgets historical keys and time filters when reusing the view after %s changes', async reason => {
    vi.spyOn(Date, 'now').mockReturnValue(now);
    const f = setup();
    f.page.ionViewWillEnter(); await settled(f.page);
    f.history.read.mockImplementationOnce(async (_id, query) => result(query, [{ ...item(query), key: 'old_private_key' }]));
    f.page.changeRange(3600000); await settled(f.page);
    f.page.changeKey('old_private_key'); await settled(f.page);
    expect(f.history.read.mock.calls[2][1].key).toBe('old_private_key');
    if (reason === 'account') {
      f.data.auth.uuid = 'other'; f.data.sessionEpoch++; f.data.authDataChanged.next();
    } else if (reason === 'device') {
      f.page.ionViewWillLeave();
      f.route.snapshot.paramMap.get = () => 'device_b';
      Object.assign(f.data.device.dict, { device_b: { config: { mode: 'bbp2' } } });
    } else {
      f.device.config.disabled = true; f.data.deviceDataLoader.next(true);
      f.device.config.disabled = false;
    }
    expect(f.page.state()).toMatchObject({ key: '', rangeMs: 86400000, from: 0, to: 0, rows: [] });
    const nextId = reason === 'device' ? 'device_b' : id;
    f.history.read.mockImplementationOnce(async (_, query) => ({ ...result(query, []), logicalDeviceId: nextId }));
    f.page.ionViewWillEnter(); await settled(f.page);
    expect(f.history.read).toHaveBeenCalledTimes(4);
    expect(f.history.read.mock.calls[3].slice(0, 2)).toEqual([nextId, { from: now - 86400000, to: now, limit: 50 }]);
    expect(f.page.keyOptions.some(field => field.key === 'old_private_key')).toBe(false);
    f.page.ngOnDestroy();
  });
  it('keeps exact filters on same-page background recovery while advancing the window', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now), f = setup();
    f.page.ionViewWillEnter(); await settled(f.page);
    f.page.changeRange(3600000); await settled(f.page);
    f.page.changeKey(' power '); await settled(f.page);
    f.visibility.active.next(false); clock.mockReturnValue(now + 30000);
    expect(f.page.state().rows).toEqual([]);
    f.visibility.active.next(true); await settled(f.page);
    expect(f.history.read).toHaveBeenCalledTimes(4);
    expect(f.history.read.mock.calls[3][1]).toEqual({ from: now + 30000 - 3600000, to: now + 30000, limit: 50, key: ' power ' });
    f.page.ngOnDestroy();
  });
  for (const last of ['more', 'terminal', 'exact', 'invalid-tail']) {
    it(`keeps the server cursor limit after a short page and checks the whole ${last} response`, async () => {
      const f = setup(), counts = [50, 40, 50, 50, last === 'exact' ? 10 : 38];
      let index = 0, record = 500;
      f.history.read.mockImplementation(async (_id, query) => {
        const rows = Array.from({ length: counts[index] }, () => item(query, String(record--)));
        if (index === 4 && rows.length > 10) rows[10].key = 'retired_switch';
        if (last === 'invalid-tail' && index === 4) rows[37].state.cbor = 'Ag';
        const cursor = index < 4 || last === 'more' ? btoa(`p0${index}`) : null;
        ++index;
        const response = result(query, rows, cursor);
        parseStateHistoryPage(response, id, query);
        return response;
      });
      try {
        f.page.ionViewWillEnter(); await settled(f.page);
        for (let n = 1; n < counts.length; n++) await f.page.loadMore();
        const state = f.page.state();
        expect(f.history.read.mock.calls.map(([, q]) => [q.limit, q.before])).toEqual(
          counts.map((_, n) => [50, n ? btoa(`p0${n - 1}`) : undefined]));
        if (last === 'invalid-tail') {
          expect(state.error).not.toBe('');
          expect(state.rows).toEqual([]);
          expect(f.page.keyOptions.some(field => field.key === 'retired_switch')).toBe(false);
          return;
        }
        expect(state.error).toBe('');
        expect(state.rows.map(r => r.id)).toEqual(Array.from({ length: 200 }, (_, n) => String(500 - n)));
        expect(f.page.bounded).toBe(last !== 'exact');
        expect(state.rows.some(row => row.key === 'retired_switch')).toBe(false);
        expect(f.page.keyOptions.some(field => field.key === 'retired_switch')).toBe(last !== 'exact');
        expect(f.page.canLoadMore).toBe(false);
        expect(state.nextCursor).toBe(last === 'more' ? btoa('p04') : null);
        await f.page.loadMore();
        expect(f.history.read).toHaveBeenCalledTimes(5);
        f.history.read.mockImplementationOnce(async (_id, query) => result(query, []));
        await f.page.refresh();
        expect(f.page.bounded).toBe(false);
        expect(f.page.state().rows).toEqual([]);
        expect(f.page.keyOptions.some(field => field.key === 'retired_switch')).toBe(false);
      } finally { f.page.ngOnDestroy(); }
    });
  }
  it('freezes range and key across id-desc pagination and caps accumulated real rows at 200', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now), f = setup();
    f.history.read.mockImplementation(async (_id, query) => {
      const pageIndex = f.history.read.mock.calls.length - 1;
      const rows = Array.from({ length: 50 }, (_, n) => item(query, String(1000 - pageIndex * 50 - n)));
      return result(query, rows, btoa(`page-${pageIndex}`));
    });
    f.page.ionViewWillEnter(); await settled(f.page); clock.mockReturnValue(now + 5000);
    for (let n = 0; n < 3; ++n) await f.page.loadMore();
    expect(f.page.state().rows).toHaveLength(200); expect(f.page.bounded).toBe(true); expect(f.page.canLoadMore).toBe(false);
    expect(f.history.read.mock.calls.every(call => call[1].from === now - 86400000 && call[1].to === now)).toBe(true);
    expect(f.history.read.mock.calls[1][1].before).toBe(btoa('page-0'));
    await f.page.loadMore(); expect(f.history.read).toHaveBeenCalledTimes(4); f.page.ngOnDestroy();
  });
  it('keeps adjacent large server IDs distinct across pages even if observation times regress', async () => {
    const f = setup();
    const ids = ['9007199254740993', '9007199254740992'];
    f.history.read.mockImplementation(async (_id, query) => {
      const n = query.before ? 1 : 0;
      const record = { ...item(query, ids[n]), observedAt: query.to - (2 - n) * 1000 };
      const page = result(query, [record], n ? null : 'YWJj');
      parseStateHistoryPage(page, id, query);
      return page;
    });
    try {
      f.page.ionViewWillEnter(); await settled(f.page); await f.page.loadMore();
      expect(f.page.state().rows.map(row => row.id)).toEqual(ids);
      expect(f.page.state().rows[0].observedAt).toBeLessThan(f.page.state().rows[1].observedAt);
      expect(f.page.canLoadMore).toBe(false);
    } finally { f.page.ngOnDestroy(); }
  });
  it('fails closed on duplicated/cursor-overlapping pages instead of appending a false history', async () => {
    const f = setup(); f.history.read.mockImplementationOnce(async (_id, query) => result(query, [item(query)], 'YWJj'));
    f.page.ionViewWillEnter(); await settled(f.page); await f.page.loadMore();
    expect(f.page.state().ready).toBe(false); expect(f.page.state().rows).toEqual([]); expect(f.page.state().error).toContain('有效');
    f.page.ngOnDestroy();
  });
  it.each(['leave', 'destroy', 'account', 'retired'])('aborts and discards a late response after %s without replay', async reason => {
    const f = setup(), pending = deferred<any>(); f.history.read.mockReturnValueOnce(pending.promise);
    f.page.ionViewWillEnter(); const [, query, signal] = f.history.read.mock.calls[0];
    if (reason === 'leave') f.page.ionViewWillLeave();
    if (reason === 'destroy') f.page.ngOnDestroy();
    if (reason === 'account') { f.data.auth.uuid = 'other'; f.data.sessionEpoch += 1; f.data.authDataChanged.next(); }
    if (reason === 'retired') { f.device.config.disabled = true; f.data.deviceDataLoader.next(true); }
    expect(signal.aborted).toBe(true); pending.resolve(result(query)); await Promise.resolve(); await Promise.resolve();
    expect(f.page.state().rows).toEqual([]); expect(f.page.state().ready).toBe(false); expect(f.page.canQuery).toBe(false);
    expect(f.history.read).toHaveBeenCalledTimes(1); if (reason !== 'destroy') f.page.ngOnDestroy();
  });
  it('releases on native background and performs only a fresh visible foreground query, without resurrecting the old result', async () => {
    const f = setup(), pending = deferred<any>(); f.history.read.mockReturnValueOnce(pending.promise);
    f.page.ionViewWillEnter(); const [, query, signal] = f.history.read.mock.calls[0];
    f.visibility.active.next(false); expect(signal.aborted).toBe(true); expect(f.page.state().rows).toEqual([]);
    f.visibility.active.next(true); await settled(f.page); expect(f.history.read).toHaveBeenCalledTimes(2);
    const rows = f.page.state().rows; pending.resolve(result(query, [item(query, '999')])); await Promise.resolve(); await Promise.resolve();
    expect(f.page.state().rows).toEqual(rows);
    f.page.ionViewWillLeave(); f.visibility.active.next(false); f.visibility.active.next(true);
    expect(f.history.read).toHaveBeenCalledTimes(2); f.page.ngOnDestroy();
  });
  it.each([403, 404])('clears prior data and filter on an HTTP %i denial, and recovers only through explicit refresh', async status => {
    const f = setup();
    f.page.ionViewWillEnter(); await settled(f.page);
    f.history.read.mockImplementationOnce(async (_id, query) => result(query, [item(query)], 'YWJj'));
    f.page.changeKey(' power '); await settled(f.page);
    expect(f.page.state().key).toBe(' power ');
    f.history.read.mockRejectedValueOnce(new GatewayHttpError({ httpStatus: status, code: 'DENIED', message: 'denied' }));
    await f.page.loadMore(); expect(f.page.state().rows).toEqual([]); expect(f.page.state().ready).toBe(false);
    expect(f.page.state().error).toContain('权限'); expect(f.history.read).toHaveBeenCalledTimes(3);
    expect(f.page.state().key).toBe('');
    f.manifests.load.mockClear();
    expect(f.page.deviceName).toBe('设备'); expect(f.page.keyOptions).toEqual([]);
    f.page.changeKey('power');
    f.page.changeRange(3600000);
    expect(f.page.state().rangeMs).toBe(86400000);
    expect(f.page.trendsInfo).toBeUndefined();
    expect(f.manifests.load).not.toHaveBeenCalled(); expect(f.history.read).toHaveBeenCalledTimes(3);
    await f.page.refresh(); expect(f.page.state().ready).toBe(true); expect(f.page.state().rows).toHaveLength(1);
    expect(f.history.read.mock.calls[3][1].key).toBeUndefined();
    expect(f.page.deviceName).toBe('客厅灯'); expect(f.page.keyOptions[0].label).toBe('电源开关');
    expect(f.page.trendsInfo).toBeDefined();
    f.page.ngOnDestroy();
  });
  it('does not restore a denied manifest after token renewal, background or an incomplete retry', async () => {
    const f = setup();
    try {
      f.history.read.mockRejectedValueOnce(new GatewayHttpError({ httpStatus: 403, code: 'ACCESS_CHANGED', message: 'denied' }));
      f.page.ionViewWillEnter(); await settled(f.page);
      f.data.auth = { uuid: 'owner' }; f.data.authDataChanged.next();
      f.visibility.active.next(false); f.visibility.active.next(true);
      expect(f.history.read).toHaveBeenCalledTimes(1);
      f.history.read.mockRejectedValueOnce(Error('offline')); await f.page.refresh();
      expect(f.page.deviceName).toBe('设备'); expect(f.page.keyOptions).toEqual([]);
      const pending = deferred<ReturnType<typeof result>>();
      f.history.read.mockReturnValueOnce(pending.promise);
      const retry = f.page.refresh();
      expect(f.page.deviceName).toBe('设备'); expect(f.page.keyOptions).toEqual([]);
      pending.resolve(result(f.history.read.mock.calls[2][1], [])); await retry;
      expect(f.page.deviceName).toBe('客厅灯'); expect(f.page.keyOptions[0].label).toBe('电源开关');
    } finally { f.page.ngOnDestroy(); }
  });
  it('ignores a late denial from superseded pagination after changing the filter during token renewal', async () => {
    const f = setup(), delayed = deferred<void>();
    try {
      f.history.read.mockImplementationOnce(async (_id, query) => result(query, [item(query)], 'YWJj'));
      f.page.ionViewWillEnter(); await settled(f.page);
      f.history.read.mockReturnValueOnce(delayed.promise.then(() => {
        throw new GatewayHttpError({ httpStatus: 404, code: 'DENIED', message: 'denied' });
      }));
      const more = f.page.loadMore();
      f.data.auth = { uuid: 'owner' }; f.data.authDataChanged.next();
      expect(f.history.read.mock.calls[1][2].aborted).toBe(false);
      f.page.changeKey(' power '); await settled(f.page);
      expect(f.history.read.mock.calls[1][2].aborted).toBe(true);
      delayed.resolve(); await more;
      expect(f.page.state()).toMatchObject({ ready: true, error: '', key: ' power ', rows: [{ key: ' power ' }] });
      expect(f.page.deviceName).toBe('客厅灯'); expect(f.history.read).toHaveBeenCalledTimes(3);
    } finally { delayed.resolve(); f.page.ngOnDestroy(); }
  });
  it('distinguishes unknown/error from a genuine empty server result and allows pure BLE history reads without inventing samples', async () => {
    const f = setup(); f.device.cloudEnabled = false; f.history.read.mockRejectedValueOnce(Error('network'));
    f.page.ionViewWillEnter(); await settled(f.page); expect(f.page.state().ready).toBe(false); expect(f.page.state().error).toBeTruthy();
    expect(f.page.deviceName).toBe('客厅灯'); expect(f.page.keyOptions[0].label).toBe('电源开关');
    f.history.read.mockImplementationOnce(async (_id, query) => result(query, []));
    await f.page.refresh(); expect(f.page.state().ready).toBe(true); expect(f.page.state().rows).toEqual([]);
    expect(f.page.state().error).toBe(''); expect(f.history.read).toHaveBeenCalledTimes(2); f.page.ngOnDestroy();
  });
  it.each(['anonymous', 'preview', 'legacy'])('does not send queries for %s and never treats cached values as authorization', async reason => {
    const f = setup();
    if (reason === 'anonymous') f.data.auth = null as any;
    if (reason === 'preview') f.device.config.isPreview = true;
    if (reason === 'legacy') f.device.config.mode = 'legacy';
    f.page.ionViewWillEnter(); await f.page.refresh(); expect(f.history.read).not.toHaveBeenCalled();
    expect(f.page.state().rows).toEqual([]); expect(f.page.state().error).toBeTruthy(); f.page.ngOnDestroy();
  });
});

describe('State history manual read recovery', () => {
  afterEach(() => vi.restoreAllMocks());

  it.each([0, 401, 429, 503])('manual read recovery retains a safe initial failure for status %i until explicit refresh', async status => {
    const f = setup(), privateDetail = 'private-service-detail-do-not-display';
    f.history.read.mockRejectedValueOnce(status
      ? new GatewayHttpError({ httpStatus: status, code: 'PRIVATE_UPSTREAM_CODE', message: privateDetail })
      : Error(privateDetail));
    try {
      f.page.ionViewWillEnter(); await settled(f.page);
      const prompt = f.page.state().error;
      expect(prompt).toContain('手动刷新'); expect(prompt).not.toContain(privateDetail);
      expect(prompt).not.toContain('PRIVATE_UPSTREAM_CODE');
      expect(f.page.state().ready).toBe(false); expect(f.page.state().rows).toEqual([]);
      for (let n = 0; n < 2; ++n) {
        f.visibility.active.next(false); f.visibility.active.next(true);
        await Promise.resolve(); await Promise.resolve();
        expect(f.history.read).toHaveBeenCalledTimes(1);
        expect(f.page.state().error).toBe(prompt); expect(f.page.state().busy).toBe(false);
        expect(f.page.state().rows).toEqual([]); expect(f.page.state().nextCursor).toBeNull();
      }
      await f.page.refresh();
      expect(f.history.read).toHaveBeenCalledTimes(2); expect(f.page.state().error).toBe('');
      expect(f.page.state().ready).toBe(true); expect(f.page.state().rows).toHaveLength(1);
      f.visibility.active.next(false); f.visibility.active.next(true); await settled(f.page);
      expect(f.history.read).toHaveBeenCalledTimes(3); expect(f.page.state().ready).toBe(true);
    } finally { f.page.ngOnDestroy(); }
  });

  it.each(['permission', 'response'])('manual read recovery clears a failed %s page and starts manual refresh from a new first page', async reason => {
    const f = setup();
    f.history.read.mockImplementationOnce(async (_id, query) => result(query, [item(query)], 'YWJj'));
    try {
      f.page.ionViewWillEnter(); await settled(f.page);
      f.history.read.mockRejectedValueOnce(reason === 'permission'
        ? new GatewayHttpError({ httpStatus: 404, code: 'PRIVATE_DENIAL', message: 'private-service-detail' })
        : Error('STATE_HISTORY_RESPONSE_INVALID private-service-detail'));
      await f.page.loadMore();
      const prompt = f.page.state().error;
      expect(prompt).toBeTruthy(); expect(prompt).not.toContain('private-service-detail');
      expect(prompt).not.toContain('PRIVATE_DENIAL'); expect(f.page.state().rows).toEqual([]);
      expect(f.page.state().nextCursor).toBeNull(); expect(f.page.state().ready).toBe(false);
      expect(f.page.canLoadMore).toBe(false); expect(f.history.read).toHaveBeenCalledTimes(2);
      f.visibility.active.next(false); f.visibility.active.next(true);
      await Promise.resolve(); await Promise.resolve();
      expect(f.history.read).toHaveBeenCalledTimes(2); expect(f.page.state().error).toBe(prompt);
      await f.page.refresh();
      expect(f.history.read).toHaveBeenCalledTimes(3);
      expect(f.history.read.mock.calls[2][1].before).toBeUndefined();
      expect(f.page.state().error).toBe(''); expect(f.page.state().ready).toBe(true);
      expect(f.page.state().rows).toHaveLength(1);
    } finally { f.page.ngOnDestroy(); }
  });

  it('manual read recovery permits a fresh explicit route entry after a failed read without hidden queries', async () => {
    const f = setup(); f.history.read.mockRejectedValueOnce(Error('network'));
    try {
      f.page.ionViewWillEnter(); await settled(f.page); expect(f.page.state().error).toBeTruthy();
      f.page.ionViewWillLeave(); f.visibility.active.next(false); f.visibility.active.next(true);
      await Promise.resolve(); expect(f.history.read).toHaveBeenCalledTimes(1);
      expect(f.page.state().rows).toEqual([]); expect(f.page.canQuery).toBe(false);
      f.page.ionViewWillEnter(); await settled(f.page);
      expect(f.history.read).toHaveBeenCalledTimes(2); expect(f.page.state().ready).toBe(true);
      expect(f.page.state().error).toBe('');
    } finally { f.page.ngOnDestroy(); }
  });

  it('manual read recovery fences a changed account and reads only after explicit entry into the new context', async () => {
    const f = setup(); f.history.read.mockRejectedValueOnce(Error('network'));
    try {
      f.page.ionViewWillEnter(); await settled(f.page);
      f.data.auth.uuid = 'other'; ++f.data.sessionEpoch; f.data.authDataChanged.next();
      f.visibility.active.next(false); f.visibility.active.next(true);
      await Promise.resolve(); await f.page.refresh();
      expect(f.history.read).toHaveBeenCalledTimes(1); expect(f.page.canQuery).toBe(false);
      expect(f.page.state().rows).toEqual([]); expect(f.page.state().policyConfirmed).toBe(false);
      f.page.ionViewWillEnter(); await settled(f.page);
      expect(f.history.read).toHaveBeenCalledTimes(2); expect(f.page.state().ready).toBe(true);
      expect(f.page.state().error).toBe('');
    } finally { f.page.ngOnDestroy(); }
  });
});
