import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, provideRouter } from '@angular/router';
import { provideIonicAngular } from '@ionic/angular/standalone';
import { BehaviorSubject, Subject } from 'rxjs';
import { DeviceTrendsPage } from './device-trends.page';
import { historyEndInput } from '../../../core/device-v2/history-window';
import { GatewayHttpError } from '../../../core/model/response.model';
import { DataService } from '../../../core/services/data.service';
import { DeviceV2PeriodicHistoryService } from '../../../core/services/device-v2-periodic-history.service';
import { AppVisibilityService } from '../../../core/services/app-visibility.service';

const id = 'device_a', hash = 'a'.repeat(64);
async function render(options: { shared?: boolean; fields?: boolean; secondField?: boolean; phase?: string; empty?: boolean;
  failure?: 'history' | 'policy' } = {}) {
  const detail = { logicalDeviceId: id, manifestFingerprint: hash, fields: options.fields === false ? [] : [
    { key: 'reading', type: 2 }, ...(options.secondField ? [{ key: 'humidity', type: 2 }] : [])],
    policy: { revision: 1, enabled: true, manifestFingerprint: hash, keys: ['reading'], intervalMs: 60000, updatedAt: 1000 },
    runtime: { phase: options.phase ?? 'active', failures: 0 },
    limits: { intervalMs: 60000, maxFields: 4, maxAgeMs: 2592000000, maxRecords: 200000 },
    source: 'broker-telemetry', timeBasis: 'serverReceivedAt', timeQuality: 'receipt-only', canConfigure: !options.shared };
  const history = { detail: vi.fn(async () => detail), save: vi.fn(), read: vi.fn(async (_id: string, query: any) => ({
    logicalDeviceId: id, from: query.from, to: query.to, items: options.empty ? [] : [
      { id: '100', segmentId: '12345678-1234-4234-9234-123456789abc', key: 'reading', type: 2,
        state: { type: 2, cbor: 'AQ', value: 1 }, policyRevision: 1, manifestFingerprint: hash,
        streamId: 1, epoch: 1, sampleSequence: 1, monotonicMs: 1000, effectiveIntervalMs: 60000, receivedAt: query.to - 1000 }], nextCursor: null,
    retention: { maxAgeMs: 2592000000, maxRecords: 200000 }, source: 'broker-telemetry',
    timeBasis: 'serverReceivedAt', timeQuality: 'receipt-only', recordedTypes: [1, 2, 3, 4] })) };
  if (options.failure === 'history') history.read.mockRejectedValueOnce(Error('read failed'));
  if (options.failure === 'policy') history.detail.mockRejectedValueOnce(Error('policy failed'));
  const data = { auth: { uuid: 'owner' }, sessionEpoch: 1, authDataChanged: new Subject<void>(),
    deviceDataLoader: new BehaviorSubject(true), device: { dict: { [id]: { config: { mode: 'bbp2', isShared: !!options.shared },
      displayMetadata: { name: '客厅环境', capabilities: [{ key: 'reading', kind: 0, type: 2, displayName: '数值别名' }] } } } } };
  const visibility = { active: new BehaviorSubject(true) };
  await TestBed.configureTestingModule({ imports: [DeviceTrendsPage], providers: [provideRouter([]), provideIonicAngular({ animated: false }),
    { provide: ActivatedRoute, useValue: { snapshot: { paramMap: { get: () => id } } } },
    { provide: DataService, useValue: data }, { provide: DeviceV2PeriodicHistoryService, useValue: history },
    { provide: AppVisibilityService, useValue: visibility }] }).compileComponents();
  const fixture = TestBed.createComponent(DeviceTrendsPage), page = fixture.componentInstance;
  fixture.autoDetectChanges(); page.ionViewWillEnter(); await fixture.whenStable();
  return { fixture, page, element: fixture.nativeElement as HTMLElement, history, data, visibility, detail };
}
async function editRecordingDraft(f: Awaited<ReturnType<typeof render>>): Promise<void> {
  f.element.querySelector<HTMLInputElement>('.enabled-control input')!.click();
  f.element.querySelectorAll<HTMLInputElement>('fieldset input')[1].click();
  await f.fixture.whenStable();
  expect(f.page.state().draftEnabled).toBe(false);
  expect(f.page.state().draftKeys).toEqual(['reading', 'humidity']);
}
describe('Online trends production template', () => {
  afterEach(() => { TestBed.resetTestingModule(); vi.restoreAllMocks(); });
  it('renders exact uint64-only samples without an empty state or an approximated curve', async () => {
    const f = await render();
    const exact = { type: 2, cbor: 'G___________', encoding: 'uint64' as const, value: '18446744073709551615' };
    f.page.state.update(s => ({ ...s, rows: [{ ...s.rows[0], state: exact }] }));
    await f.fixture.whenStable();
    expect(f.element.querySelector('.exact-only')?.textContent).toContain('仅显示原值');
    expect(f.element.querySelector('.empty-state, .chart-card')).toBeNull();
    expect(f.element.querySelector('.history-main span')?.textContent).toBe(exact.value);
    await f.page.refresh(); await f.fixture.whenStable();
    expect(f.element.querySelector('.exact-only')).toBeNull();
    expect(f.element.querySelectorAll('svg circle')).toHaveLength(1);
    expect(f.history.save).not.toHaveBeenCalled();
  });
  it('uses the recorded float32 precision in the range and table, leaving samples untouched', async () => {
    const f = await render();
    const value = Math.fround(22.7);
    const original = f.page.state().rows[0];
    // The current catalog declares type 2. Only the recorded type governs the reading.
    const sample = { ...original, type: 3, state: { type: 3, cbor: '-kG1mZo', value } };
    f.page.state.update(s => ({ ...s, rows: [sample] }));
    await f.fixture.whenStable();
    expect(f.element.querySelector('.history-main span')!.textContent).toBe('22.7');
    expect(f.element.textContent).toContain('22.7 ～ 22.7');
    expect(f.element.textContent).not.toContain(String(value));
    expect(f.page.state().rows[0].state.value).toBe(value);
    expect(f.page.curves[0].max).toBe(value);
  });
  it.each(['history', 'policy', 'save'] as const)('removes the selected field and local window after %s access loss', async source => {
    const f = await render();
    f.page.changeRange(3600000); await f.fixture.whenStable();
    f.page.changeKey('reading'); await f.fixture.whenStable();
    f.page.editEnd('2023-09-17T00:00'); await f.fixture.whenStable();
    const field = f.element.querySelector<HTMLSelectElement>('.query-form select:not(.window-width)')!;
    const end = f.element.querySelector<HTMLInputElement>('.window-end')!;
    expect(field.value).toBe('reading');
    expect(end.value).toContain('2023-09-17');
    const denied = new GatewayHttpError({ httpStatus: source === 'history' ? 404 : 403,
      code: 'ACCESS_CHANGED', message: 'denied' });
    if (source === 'save') {
      f.history.save.mockRejectedValueOnce(denied);
      await f.page.save();
    } else {
      if (source === 'history') f.history.read.mockRejectedValueOnce(denied);
      else f.history.detail.mockRejectedValueOnce(denied);
      await f.page.refresh();
    }
    await f.fixture.whenStable();
    expect(f.page.state().error).toContain('权限');
    expect(field.options).toHaveLength(1);
    expect(field.value).toBe('');
    expect(end.value).toBe('');
    expect(field.disabled).toBe(true);
    expect(end.disabled).toBe(true);
    expect(f.element.querySelector<HTMLSelectElement>('.window-width')!.disabled).toBe(true);
    expect(f.element.querySelector<HTMLButtonElement>('.latest-window')!.disabled).toBe(true);
    expect(f.element.querySelector<HTMLButtonElement>('.refresh-action')!.disabled).toBe(false);
    expect(f.page.state()).toMatchObject({ rangeMs: 86400000, from: 0, to: 0, nextCursor: null });
    expect(f.page.canSave).toBe(false);
    await f.page.refresh(); await f.fixture.whenStable();
    expect(field.disabled).toBe(false);
    expect(end.disabled).toBe(false);
    const query = f.history.read.mock.calls.at(-1)![1];
    expect(query.key).toBeUndefined();
    expect(query.before).toBeUndefined();
    expect(query.to - query.from).toBe(86400000);
    expect(f.history.save).toHaveBeenCalledTimes(source === 'save' ? 1 : 0);
  });

  it('lets the owner replace four obsolete fields in a disabled policy after reviewing them', async () => {
    const f = await render({ empty: true });
    const keys = ['old_a', 'old_b', 'old_c', 'old_d'];
    const policy = { ...f.detail.policy, keys, revision: 7, enabled: false, manifestFingerprint: 'b'.repeat(64) };
    f.history.detail.mockResolvedValueOnce({ ...f.detail, policy, runtime: { phase: 'disabled', failures: 0 } });
    await f.page.refresh(); await f.fixture.whenStable();
    const field = f.element.querySelector<HTMLInputElement>('fieldset input')!;
    expect(field.disabled).toBe(false);
    expect(f.page.state().draftKeys).toEqual([]);
    expect(f.page.state().detail!.policy!.keys).toEqual(keys);
    for (const key of keys) expect(f.element.querySelector('.unavailable-fields')?.textContent).toContain(key);
    expect(f.page.canSave).toBe(false);
    field.click();
    f.element.querySelector<HTMLInputElement>('.enabled-control input')!.click();
    await f.fixture.whenStable();
    expect(f.history.save).not.toHaveBeenCalled();
    f.history.save.mockResolvedValueOnce({ ...f.detail, policy: { ...f.detail.policy, revision: 8 } });
    f.element.querySelector<HTMLButtonElement>('.save-recording-action')!.click(); await f.fixture.whenStable();
    expect(f.history.save).toHaveBeenCalledTimes(1);
    expect(f.history.save.mock.calls[0][1]).toEqual({ expectedRevision: 7, enabled: true, manifestFingerprint: hash, keys: ['reading'] });
    expect(f.element.querySelector('.unavailable-fields')).toBeNull();
  });
  it('disables the exact previous policy, then re-enables only available fields at the new revision', async () => {
    const f = await render({ secondField: true, empty: true });
    const policy = { ...f.detail.policy, revision: 2, keys: ['removed', 'reading'], manifestFingerprint: 'c'.repeat(64) };
    f.history.detail.mockResolvedValueOnce({ ...f.detail, policy, runtime: { phase: 'manifest-changed', failures: 0 } });
    await f.page.refresh(); await f.fixture.whenStable();
    expect(f.page.state().draftKeys).toEqual(['reading']);
    expect(f.element.querySelector('.unavailable-fields')?.textContent).toContain('removed');
    expect(f.element.querySelector('.unavailable-fields')?.textContent).not.toContain('reading');
    const enable = f.element.querySelector<HTMLInputElement>('.enabled-control input')!;
    const save = f.element.querySelector<HTMLButtonElement>('.save-recording-action')!;
    enable.click(); await f.fixture.whenStable();
    f.history.save.mockResolvedValueOnce({ ...f.detail, policy: { ...policy, enabled: false, revision: 3 } });
    save.click(); await f.fixture.whenStable();
    expect(f.history.save.mock.calls[0][1]).toEqual({ expectedRevision: 2, enabled: false,
      manifestFingerprint: policy.manifestFingerprint, keys: ['removed', 'reading'] });
    expect(f.page.state().draftKeys).toEqual(['reading']);
    expect(f.element.querySelector('.unavailable-fields')?.textContent).toContain('removed');
    enable.click();
    f.element.querySelectorAll<HTMLInputElement>('fieldset input')[1].click(); await f.fixture.whenStable();
    f.history.save.mockResolvedValueOnce({ ...f.detail, policy: { ...f.detail.policy, keys: ['reading', 'humidity'], revision: 4 } });
    save.click(); await f.fixture.whenStable();
    expect(f.history.save).toHaveBeenCalledTimes(2);
    expect(f.history.save.mock.calls[1][1]).toEqual({ expectedRevision: 3, enabled: true,
      manifestFingerprint: hash, keys: ['reading', 'humidity'] });
  });
  it.each(['window', 'filter', 'refresh', 'latest'] as const)('DS-5 keeps an unsaved settings draft after an unrelated %s query at the same revision', async query => {
    const f = await render({ secondField: true, empty: true });
    await editRecordingDraft(f);
    if (query === 'refresh') f.element.querySelector<HTMLButtonElement>('.refresh-action')!.click();
    else if (query === 'latest') f.element.querySelector<HTMLButtonElement>('.latest-window')!.click();
    else if (query === 'filter') {
      const filter = f.element.querySelector<HTMLSelectElement>('.query-form select:not(.window-width)')!;
      filter.value = 'humidity'; filter.dispatchEvent(new Event('change', { bubbles: true }));
    }
    else {
      const width = f.element.querySelector<HTMLSelectElement>('.window-width')!;
      width.value = width.options[0].value;
      width.dispatchEvent(new Event('change', { bubbles: true }));
    }
    await f.fixture.whenStable();
    expect(f.history.detail).toHaveBeenCalledTimes(2); expect(f.history.read).toHaveBeenCalledTimes(2);
    expect(f.element.querySelector<HTMLInputElement>('.enabled-control input')!.checked).toBe(false);
    expect(f.element.querySelectorAll<HTMLInputElement>('fieldset input')[1].checked).toBe(true);
    expect(f.page.state().draftKeys).toEqual(['reading', 'humidity']);
    expect(f.history.save).not.toHaveBeenCalled(); f.page.ngOnDestroy();
  });
  it('DS-5 preserves an empty invalid draft through a read without silently selecting server fields', async () => {
    const f = await render({ empty: true });
    f.element.querySelector<HTMLInputElement>('fieldset input')!.click(); await f.fixture.whenStable();
    expect(f.page.state().draftKeys).toEqual([]);
    f.element.querySelector<HTMLButtonElement>('.refresh-action')!.click(); await f.fixture.whenStable();
    expect(f.element.querySelector<HTMLInputElement>('fieldset input')!.checked).toBe(false);
    expect(f.element.querySelector<HTMLButtonElement>('.save-recording-action')!.disabled).toBe(true);
    expect(f.page.state().draftKeys).toEqual([]); expect(f.history.save).not.toHaveBeenCalled();
  });
  it.each(['revision', 'manifest', 'policy-manifest', 'permission', 'shared'] as const)('DS-5 retires the old draft when %s changes instead of rebasing it', async change => {
    const f = await render({ secondField: true, empty: true }); await editRecordingDraft(f);
    const next = { ...f.detail, policy: { ...f.detail.policy } };
    if (change === 'revision') ++next.policy.revision;
    if (change === 'manifest') next.manifestFingerprint = 'b'.repeat(64);
    if (change === 'policy-manifest') next.policy.manifestFingerprint = 'b'.repeat(64);
    if (change === 'permission') next.canConfigure = false;
    if (change === 'shared') f.data.device.dict[id].config.isShared = true;
    f.history.detail.mockResolvedValueOnce(next);
    f.element.querySelector<HTMLButtonElement>('.refresh-action')!.click(); await f.fixture.whenStable();
    expect(f.page.state().draftEnabled).toBe(true); expect(f.page.state().draftKeys).toEqual(['reading']);
    expect(f.page.state().detail!.policy!.revision).toBe(next.policy.revision);
    if (change !== 'shared') expect(f.element.querySelector('.notice-note')!.textContent).toContain('已读取服务器设置');
    if (change === 'permission' || change === 'shared') {
      expect(f.element.querySelector('.enabled-control')).toBeNull(); expect(f.page.canSave).toBe(false);
    }
    expect(f.history.save).not.toHaveBeenCalled();
  });
  it('DS-5 keeps the same-version draft after a failed query until explicit read-only recovery', async () => {
    const f = await render({ secondField: true, empty: true }); await editRecordingDraft(f);
    f.history.read.mockRejectedValueOnce(Error('read failed'));
    f.element.querySelector<HTMLButtonElement>('.refresh-action')!.click(); await f.fixture.whenStable();
    expect(f.element.querySelector('[role="alert"]')!.textContent).toContain('手动刷新');
    expect(f.page.state().writeBlocked).toBe(true);
    expect(f.element.querySelector('.runtime-phase')?.textContent).toContain('尚未确认');
    expect(f.element.querySelector('.policy-note')).toBeNull();
    expect(f.page.state().draftKeys).toEqual(['reading', 'humidity']);
    expect(f.history.read).toHaveBeenCalledTimes(2); expect(f.history.detail).toHaveBeenCalledTimes(2);
    f.element.querySelector<HTMLButtonElement>('.refresh-action')!.click(); await f.fixture.whenStable();
    expect(f.page.state().draftEnabled).toBe(false); expect(f.page.state().draftKeys).toEqual(['reading', 'humidity']);
    expect(f.page.state().writeBlocked).toBe(false);
    expect(f.element.querySelector('.runtime-phase')?.textContent).toContain('已收到归档样本');
    expect(f.history.read).toHaveBeenCalledTimes(3); expect(f.history.detail).toHaveBeenCalledTimes(3);
    expect(f.history.save).not.toHaveBeenCalled();
  });
  it('DS-5 uses authoritative values after an uncertain save and never resends the old draft', async () => {
    const f = await render({ secondField: true, empty: true }); await editRecordingDraft(f);
    f.history.save.mockRejectedValueOnce(Error('save response lost'));
    f.element.querySelector<HTMLButtonElement>('.save-recording-action')!.click(); await f.fixture.whenStable();
    expect(f.history.save).toHaveBeenCalledTimes(1);
    expect(f.history.save.mock.calls[0][1]).toEqual({ expectedRevision: 1, enabled: false, manifestFingerprint: hash,
      keys: ['reading', 'humidity'] });
    expect(f.element.querySelector('[role="alert"]')!.textContent).toContain('尚未确认');
    expect(f.page.state().writeBlocked).toBe(true);
    f.element.querySelector<HTMLButtonElement>('.refresh-action')!.click(); await f.fixture.whenStable();
    expect(f.page.state().draftEnabled).toBe(true); expect(f.page.state().draftKeys).toEqual(['reading']);
    expect(f.element.querySelector('.notice-note')!.textContent).toContain('只读刷新服务器设置');
    expect(f.element.querySelector('.notice-note')!.textContent).not.toContain('设备能力或权限已变化');
    expect(f.history.save).toHaveBeenCalledTimes(1); expect(f.history.detail).toHaveBeenCalledTimes(2);
  });
  it.each(['background', 'leave', 'account'] as const)('DS-5 does not carry the draft across %s retirement', async retirement => {
    const f = await render({ secondField: true, empty: true }); await editRecordingDraft(f);
    if (retirement === 'background') f.visibility.active.next(false);
    else if (retirement === 'leave') f.page.ionViewWillLeave();
    else { f.data.auth.uuid = 'other'; ++f.data.sessionEpoch; f.data.authDataChanged.next(); }
    await f.fixture.whenStable();
    expect(f.page.state().draftKeys).toEqual([]); expect(f.page.state().draftEnabled).toBe(false);
    expect(f.element.querySelector('.policy-card')).toBeNull();
    expect(f.history.save).not.toHaveBeenCalled(); expect(f.history.read).toHaveBeenCalledTimes(1);
  });
  it('QA-2 trends applies a phone-local end through the original input without changing UTC query semantics', async () => {
    const at = new Date(2026, 9, 21, 0, 30, 0).getTime(); vi.spyOn(Date, 'now').mockReturnValue(at);
    const f = await render(), input = f.element.querySelector<HTMLInputElement>('.window-end')!;
    expect(f.element.querySelector('.source-summary')?.textContent).toContain('手机本地时间');
    expect(f.element.querySelector('.source-summary')?.textContent).toContain('服务器接收时间');
    expect(input.value).toBe('2026-10-21T00:30');
    expect(f.element.querySelector('time')!.getAttribute('datetime')).toBe(new Date(at - 1000).toISOString());
    input.value = '2026-10-20T23:45:00'; input.dispatchEvent(new Event('input', { bubbles: true }));
    await f.fixture.whenStable(); expect(f.history.read).toHaveBeenCalledTimes(1);
    f.element.querySelector<HTMLButtonElement>('.apply-window')!.click(); await f.fixture.whenStable();
    const to = new Date(2026, 9, 20, 23, 45, 0).getTime();
    expect(f.history.read.mock.calls[1][1]).toEqual({ from: to - 86400000, to, limit: 50 });
    expect(f.element.querySelector('.range-note')!.textContent).toContain('2026-10-20 23:45:00');
    expect(f.history.save).not.toHaveBeenCalled(); f.page.ngOnDestroy();
  });
  it('renders receipt-only source, real samples, names and bounded SVG without fake recording claims', async () => {
    const f = await render();
    expect(f.element.querySelector('ion-title')!.textContent).toBe('在线趋势');
    expect(f.element.querySelector('h1')!.textContent).toBe('客厅环境');
    expect(f.element.querySelector('.runtime-phase')!.textContent).toContain('已收到归档样本');
    expect(f.element.querySelector('.source-note')!.textContent).toContain('不是设备采集时间');
    expect(f.element.querySelector('.source-note')!.textContent).toContain('不是设备所有消息都固定');
    expect(f.element.querySelector('.source-note')!.textContent).toContain('关闭此页面不停止');
    expect(f.element.querySelector('.history-main')!.textContent).toContain('数值别名');
    expect(f.element.querySelector('time')!.getAttribute('datetime')).toMatch(/Z$/);
    expect(f.element.querySelectorAll('svg circle')).toHaveLength(1);
    expect(f.element.textContent).not.toContain('正在记录');
  });
  it('shows share reads but no write controls, and clears rendered data/settings on background', async () => {
    const f = await render({ shared: true });
    expect(f.element.querySelector('.history-row')).not.toBeNull(); expect(f.element.querySelector('.enabled-control')).toBeNull();
    expect(f.element.querySelector('.readonly-note')!.textContent).toContain('分享用户');
    f.visibility.active.next(false); await f.fixture.whenStable();
    expect(f.element.querySelector('.history-row')).toBeNull(); expect(f.element.querySelector('.policy-card')).toBeNull();
    expect(f.history.save).not.toHaveBeenCalled();
  });
  it.each(['history', 'policy'] as const)('manual recovery template restores read-only refresh after %s failure without automatic requests', async failure => {
    const f = await render({ failure });
    const refresh = () => f.element.querySelector<HTMLButtonElement>('.refresh-action')!;
    const error = f.element.querySelector('[role="alert"]')!.textContent;
    expect(refresh().disabled).toBe(false);
    f.visibility.active.next(false); await f.fixture.whenStable();
    expect(refresh().disabled).toBe(true);
    expect(f.element.querySelector('.policy-card')).toBeNull();
    expect(f.element.querySelector('.history-row')).toBeNull();
    f.visibility.active.next(true); await f.fixture.whenStable();
    expect(f.history.read).toHaveBeenCalledTimes(1); expect(f.history.detail).toHaveBeenCalledTimes(1);
    expect(f.element.querySelector('[role="alert"]')!.textContent).toBe(error);
    expect(refresh().disabled).toBe(false);

    refresh().click(); await f.fixture.whenStable();
    expect(f.history.read).toHaveBeenCalledTimes(2); expect(f.history.detail).toHaveBeenCalledTimes(2);
    expect(f.element.querySelector('[role="alert"]')).toBeNull();
    expect(f.element.querySelectorAll('.history-row')).toHaveLength(1);
    expect(f.element.querySelector('.policy-card')).not.toBeNull();
    expect(f.history.save).not.toHaveBeenCalled();
    f.page.ionViewWillLeave();
  });
  it.each(['account', 'disabled'] as const)('manual recovery template keeps read-only refresh disabled after %s loss while hidden', async loss => {
    const f = await render({ failure: 'history' });
    f.visibility.active.next(false); await f.fixture.whenStable();
    if (loss === 'account') { f.data.auth.uuid = 'other'; ++f.data.sessionEpoch; f.data.authDataChanged.next(); }
    else { Object.assign(f.data.device.dict[id].config, { disabled: true }); f.data.deviceDataLoader.next(true); }
    f.visibility.active.next(true); await f.fixture.whenStable();
    const refresh = f.element.querySelector<HTMLButtonElement>('.refresh-action')!;
    expect(refresh.disabled).toBe(true);
    refresh.click(); await f.fixture.whenStable();
    expect(f.history.read).toHaveBeenCalledTimes(1); expect(f.history.detail).toHaveBeenCalledTimes(1);
    expect(f.history.save).not.toHaveBeenCalled();
    f.page.ionViewWillLeave();
  });
  it('distinguishes historical types of one retired key in charts and rows but queries only by key', async () => {
    const f = await render();
    const original = f.page.state().rows[0];
    const old = { ...original, key: 'retired', manifestFingerprint: 'b'.repeat(64) };
    const older = { ...old, id: '99', type: 1, manifestFingerprint: 'c'.repeat(64),
      segmentId: '00000000-1234-4234-9234-123456789abc', receivedAt: old.receivedAt - 60000,
      state: { type: 1, cbor: 'AQ', value: 1 } };
    f.page.state.update(s => ({ ...s, rows: [old, older, { ...original, id: '98' }] }));
    await f.fixture.whenStable();
    const titles = ['retired · 无符号整数', 'retired · 有符号整数', '数值别名'];
    for (const selector of ['.chart-card h2', '.history-main strong']) {
      expect([...f.element.querySelectorAll(selector)].map(el => el.textContent)).toEqual(titles);
    }
    expect([...f.element.querySelectorAll('.chart-card svg')].map(el => el.getAttribute('aria-label')))
      .toEqual(titles.map(title => title + '服务器接收时间趋势'));
    const filter = f.element.querySelector<HTMLSelectElement>('.query-form select:not(.window-width)')!;
    expect([...filter.options].filter(option => option.value === 'retired').map(option => option.textContent)).toEqual(['retired']);
    filter.value = 'retired'; filter.dispatchEvent(new Event('change', { bubbles: true }));
    await f.fixture.whenStable();
    expect(f.history.read.mock.calls.at(-1)![1].key).toBe('retired');
    expect(f.history.save).not.toHaveBeenCalled();
  });
  it('distinguishes versions even on a short fingerprint collision without changing the key filter', async () => {
    const f = await render();
    const sample = f.page.state().rows[0];
    const older = { ...sample, id: '99', receivedAt: sample.receivedAt - 60000,
      manifestFingerprint: hash.slice(0, 63) + 'b', state: { type: 2, cbor: 'FA', value: 20 } };
    const current = { ...sample, state: { type: 2, cbor: 'GEQ', value: 68 } };
    f.page.state.update(s => ({ ...s, rows: [current, older] }));
    await f.fixture.whenStable();
    const titles = ['数值别名 · 版本 aaaaaaaa', '数值别名 · 版本 aaaaaaaa-2'];
    for (const selector of ['.chart-card h2', '.history-main strong']) {
      expect([...f.element.querySelectorAll(selector)].map(el => el.textContent)).toEqual(titles);
    }
    expect([...f.element.querySelectorAll('.chart-card svg')].map(el => el.getAttribute('aria-label')))
      .toEqual(titles.map(title => title + '服务器接收时间趋势'));
    expect([...f.element.querySelectorAll('.history-main span')].map(el => el.textContent)).toEqual(['68', '20']);
    const filter = f.element.querySelector<HTMLSelectElement>('.query-form select:not(.window-width)')!;
    expect([...filter.options].filter(o => o.value === 'reading').map(o => o.textContent)).toEqual(['数值别名']);
    expect(f.history.read).toHaveBeenCalledTimes(1);
    filter.value = 'reading'; filter.dispatchEvent(new Event('change', { bubbles: true }));
    await f.fixture.whenStable();
    expect(f.history.read).toHaveBeenCalledTimes(2);
    expect(f.history.read.mock.calls.at(-1)![1].key).toBe('reading');
    expect(f.element.querySelector('.chart-card h2')?.textContent).toBe('数值别名');
    expect(f.history.save).not.toHaveBeenCalled();
  });
  it('labels a version with only exact integers without borrowing the numeric chart from another version', async () => {
    const f = await render(), sample = f.page.state().rows[0];
    const old = { ...sample, id: '99', manifestFingerprint: 'b'.repeat(64),
      state: { type: 2, cbor: 'G___________', encoding: 'uint64' as const, value: '18446744073709551615' } };
    f.page.state.update(s => ({ ...s, rows: [sample, old] }));
    await f.fixture.whenStable();
    expect([...f.element.querySelectorAll('.history-main strong')].map(el => el.textContent))
      .toEqual(['数值别名 · 版本 aaaaaaaa', '数值别名 · 版本 bbbbbbbb']);
    expect(f.element.querySelectorAll('.chart-card')).toHaveLength(1);
    expect(f.element.querySelector('.chart-card h2')?.textContent).toBe('数值别名 · 版本 aaaaaaaa');
    expect(f.element.querySelectorAll('.history-main span')[1].textContent).toBe(old.state.value);
    expect(f.history.save).not.toHaveBeenCalled();
  });
  it('includes table-only types in conflicts and drops suffixes after a single-type refresh', async () => {
    const f = await render();
    const sample = f.page.state().rows[0];
    const exact = { ...sample, state: { type: 2, cbor: 'G___________', encoding: 'uint64' as const, value: '18446744073709551615' } };
    const prior = { ...sample, id: '99', type: 3, manifestFingerprint: 'c'.repeat(64), receivedAt: sample.receivedAt - 60000,
      state: { type: 3, cbor: '-j_AAAA', value: 1.5 } };
    f.page.state.update(s => ({ ...s, rows: [exact, prior] }));
    await f.fixture.whenStable();
    expect([...f.element.querySelectorAll('.history-main strong')].map(el => el.textContent))
      .toEqual(['数值别名 · 无符号整数', 'reading · 单精度']);
    expect(f.element.querySelector('.history-main span')?.textContent).toBe(exact.state.value);
    expect(f.element.querySelectorAll('.chart-card')).toHaveLength(1);
    expect(f.element.querySelector('.chart-card h2')?.textContent).toBe('reading · 单精度');
    await f.page.refresh(); await f.fixture.whenStable();
    expect(f.element.querySelector('.chart-card h2')?.textContent).toBe('数值别名');
    expect(f.history.save).not.toHaveBeenCalled();
  });
  it('matches same-name sampling controls, filters and chart labels while preserving original keys', async () => {
    const f = await render({ secondField: true });
    const fields = f.data.device.dict[id].displayMetadata.capabilities;
    fields.push({ ...fields[0], key: 'humidity' });
    await f.page.refresh(); await f.fixture.whenStable();
    const names = ['数值别名（reading）', '数值别名（humidity）'];
    expect([...f.element.querySelectorAll('fieldset label span')].map(el => el.textContent)).toEqual(names);
    const picker = f.element.querySelector<HTMLSelectElement>('.query-form select:not(.window-width)')!;
    expect([...picker.options].slice(1).map(option => option.textContent)).toEqual(names);
    expect(f.element.querySelector('.chart-card h2')?.textContent).toBe(names[0]);
    expect(f.element.querySelector('.history-main strong')?.textContent).toBe(names[0]);
    f.element.querySelectorAll<HTMLInputElement>('fieldset input')[1].click(); await f.fixture.whenStable();
    expect(f.page.state().draftKeys).toEqual(['reading', 'humidity']);
    expect(f.history.save).not.toHaveBeenCalled();
  });
  it('offers same-device state history even with sampling fields but no samples, until access is lost', async () => {
    const f = await render({ empty: true, shared: true, phase: 'waiting' });
    expect(f.element.querySelector('.history-link')?.getAttribute('href')).toContain('/device-manager/device_a/storage');
    expect(f.element.querySelector('.save-recording-action')).toBeNull();
    f.history.read.mockRejectedValueOnce(new GatewayHttpError({ httpStatus: 403, code: 'DENIED', message: 'denied' }));
    await f.page.refresh(); await f.fixture.whenStable();
    expect(f.element.querySelector('.history-link')).toBeNull();
    expect(f.history.save).not.toHaveBeenCalled();
  });
  it('separates enabled settings from waiting/fault phases and explains naturally missing numeric realtime capability', async () => {
    const f = await render({ fields: false, phase: 'unavailable', empty: true });
    expect(f.element.querySelector('.policy-note')!.textContent).toContain('已启用');
    expect(f.element.querySelector('.runtime-phase')!.textContent).toContain('暂未记录');
    expect(f.element.querySelector('.policy-card .empty-state')!.textContent).toContain('暂时没有可定时采样的数值');
    expect(f.element.querySelector('.sampling-help')!.textContent).toContain('onSample()');
    expect(f.element.querySelector('.sampling-help')!.textContent).toContain('100 至 60,000 毫秒');
    expect(f.element.querySelector('.history-link')?.getAttribute('href')).toContain('/device-manager/device_a/storage');
    expect(f.element.querySelector('.enabled-control')).not.toBeNull();
    expect(f.element.querySelector('fieldset')).toBeNull();
    expect(f.element.querySelectorAll('.chart-card')).toHaveLength(0); expect(f.element.querySelector('.history-row')).toBeNull();
  });
  it('does not diagnose missing sampling from a stale Manifest when the new history read fails', async () => {
    const f = await render({ fields: false, phase: 'unavailable', empty: true });
    expect(f.element.querySelector('.sampling-help')).not.toBeNull();
    const updated = { ...f.detail, manifestFingerprint: 'b'.repeat(64), fields: [{ key: 'reading', type: 2 }],
      runtime: { phase: 'manifest-changed', failures: 0 } };
    f.history.detail.mockResolvedValue(updated);
    f.history.read.mockRejectedValueOnce(Error('history timeout'));
    await f.page.refresh(); await f.fixture.whenStable();
    expect(f.page.state().writeBlocked).toBe(true);
    expect(f.element.querySelector('.runtime-phase')?.textContent).toContain('尚未确认');
    expect(f.element.querySelector('.policy-card .empty-state, .sampling-help, .unavailable-fields')).toBeNull();
    expect(f.element.querySelector('.history-link')).not.toBeNull();
    f.element.querySelector<HTMLButtonElement>('.refresh-action')!.click(); await f.fixture.whenStable();
    expect(f.element.querySelector('.runtime-phase')?.textContent).toContain('设备能力已变化');
    expect(f.element.querySelector('fieldset input')).not.toBeNull();
    expect(f.page.state().writeBlocked).toBe(false);
    expect(f.history.save).not.toHaveBeenCalled();
  });

  it('offers history instead of unusable recording controls and distinguishes an absent manifest', async () => {
    const f = await render({ fields: false, phase: 'disabled', empty: true });
    f.page.state.update(s => ({ ...s, detail: { ...s.detail!, policy: null } }));
    await f.fixture.whenStable();
    expect(f.element.querySelector('.enabled-control, .save-recording-action')).toBeNull();
    expect(f.element.querySelector('.history-link')).not.toBeNull();
    f.page.state.update(s => ({ ...s, detail: { ...s.detail!, manifestFingerprint: null } }));
    await f.fixture.whenStable();
    expect(f.element.querySelector('.policy-card .empty-state')?.textContent).toContain('还没收到设备的功能列表');
    expect(f.element.querySelector('.sampling-help')).toBeNull();
    expect(f.history.save).not.toHaveBeenCalled();
  });
  it('keeps the full selected label visible for empty results with long identical names', async () => {
    const f = await render({ empty: true, secondField: true });
    const fields = f.data.device.dict[id].displayMetadata.capabilities;
    const name = '温度'.repeat(12);
    fields[0].displayName = name;
    fields.push({ ...fields[0], key: 'humidity' });
    f.page.changeKey('humidity'); await f.fixture.whenStable();
    expect(f.element.querySelector('.empty-state .selected-field')?.textContent).toBe(name + '（humidity）');
    expect(f.history.read.mock.calls.at(-1)![1].key).toBe('humidity');
    expect(f.history.save).not.toHaveBeenCalled();
  });
  it('disables widths that would start before the epoch until returning to the latest window', async () => {
    const f = await render({ empty: true });
    f.page.changeRange(3600000); await f.fixture.whenStable();
    f.page.editEnd(historyEndInput(10800000)); f.page.applyWindow(); await f.fixture.whenStable();
    const width = f.element.querySelector<HTMLSelectElement>('.window-width')!;
    expect(f.page.state().to).toBe(10800000);
    expect(width.selectedIndex).toBe(0);
    expect([...width.options].map(option => option.disabled)).toEqual([false, true, true]);
    f.element.querySelector<HTMLButtonElement>('.latest-window')!.click(); await f.fixture.whenStable();
    expect([...width.options].every(option => !option.disabled)).toBe(true);
    expect(f.history.save).not.toHaveBeenCalled();
  });
  it('explains why an empty pinned window stays empty until the user requests the latest window', async () => {
    const to = Date.UTC(2026, 9, 20, 12), clock = vi.spyOn(Date, 'now').mockReturnValue(to);
    const f = await render({ phase: 'waiting', empty: true });
    const empty = f.element.querySelector('.empty-state')!;
    expect(empty.textContent).toContain('重查当前时段');
    expect(empty.textContent).toContain('回到最近窗口');
    expect(f.element.querySelector('.chart-card, .exact-only, .history-row')).toBeNull();
    clock.mockReturnValue(to + 60500);
    f.element.querySelector<HTMLButtonElement>('.refresh-action')!.click(); await f.fixture.whenStable();
    expect(f.history.read.mock.calls.at(-1)![1].to).toBe(to);
    f.element.querySelector<HTMLButtonElement>('.latest-window')!.click(); await f.fixture.whenStable();
    expect(f.history.read.mock.calls.at(-1)![1].to).toBe(to + 60000);
    expect(f.history.read).toHaveBeenCalledTimes(3);
    expect(f.history.save).not.toHaveBeenCalled();
  });
  it('uses real local input/buttons without moving the applied UTC range until queried', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 9, 20, 12));
    const f = await render(), to = f.page.state().to;
    const input = f.element.querySelector<HTMLInputElement>('.window-end')!;
    expect(input.type).toBe('datetime-local'); expect(f.element.textContent).toContain('结束时间（手机本地');
    expect(f.element.querySelector<HTMLButtonElement>('.next-window')!.disabled).toBe(true);
    input.value = ''; input.dispatchEvent(new Event('input', { bubbles: true })); await f.fixture.whenStable();
    expect(f.element.querySelector('.window-error')!.textContent).toContain('有效的手机本地');
    expect(f.element.querySelector<HTMLButtonElement>('.apply-window')!.disabled).toBe(true);
    expect(f.history.read).toHaveBeenCalledTimes(1); expect(f.page.state().to).toBe(to);
    expect(f.element.querySelector('.window-pending')!.textContent).toContain('结果仍对应已查询范围');
    input.value = '2027-01-01T00:00'; input.dispatchEvent(new Event('input', { bubbles: true })); await f.fixture.whenStable();
    expect(f.element.querySelector('.window-error')!.textContent).toContain('不能晚于当前时间');
    expect(f.element.querySelector<HTMLButtonElement>('.apply-window')!.disabled).toBe(true);
    expect(f.history.read).toHaveBeenCalledTimes(1);
    input.value = '2026-10-18T12:30'; input.dispatchEvent(new Event('input', { bubbles: true })); await f.fixture.whenStable();
    f.element.querySelector<HTMLButtonElement>('.apply-window')!.click(); await f.fixture.whenStable();
    expect(f.page.state().to).toBe(new Date(2026, 9, 18, 12, 30).getTime());
    expect(f.element.querySelector('.range-note')!.textContent).toContain('2026-10-18 12:30:00');
    expect(f.element.querySelector('.range-note')!.textContent).toContain('保留期');
    f.page.ngOnDestroy();
  });
  it('renders adjacent epoch windows and advertises field-record truncation without fetching beyond 200', async () => {
    const f = await render(), to = f.page.state().to;
    f.element.querySelector<HTMLButtonElement>('.previous-window')!.click(); await f.fixture.whenStable();
    expect(f.page.state().to).toBe(to - 86400000);
    expect(f.element.querySelector<HTMLButtonElement>('.next-window')!.disabled).toBe(false);
    f.page.state.update(s => ({ ...s, rows: Array.from({ length: 200 }, (_, n) => ({ ...s.rows[0], id: String(1000 - n) })), nextCursor: 'YWJj' }));
    await f.fixture.whenStable();
    expect(f.element.querySelector('.load-more-action')).toBeNull();
    expect(f.element.querySelector('.bounded-note')!.textContent).toContain('200 条字段记录');
    expect(f.element.querySelector('.bounded-note')!.textContent).toContain('未必覆盖整个窗口');
    expect(f.element.textContent).not.toContain('最近 7 天'); f.page.ngOnDestroy();
  });
});
