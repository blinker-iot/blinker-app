import { BehaviorSubject, Subject } from 'rxjs';
import { TemplateRef } from '@angular/core';
import { type ComponentFixture, TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { ActivatedRoute, provideRouter } from '@angular/router';
import { IonModal, provideIonicAngular } from '@ionic/angular/standalone';
import { DeviceUiPort } from '../../../core/device-v2/device-ui.port';
import { DataService } from '../../../core/services/data.service';
import { DeviceService } from '../../../core/services/device.service';
import { DeviceConsoleService } from '../../../core/services/device-console.service';
import { DeviceV2ManagementService } from '../../../core/services/device-v2-management.service';
import { DeviceV2PageLayoutService } from '../../../core/services/device-v2-page-layout.service';
import type { DeviceDisplayMetadata } from '../../../core/device-v2/display-metadata';
import type { DeviceUiSnapshot } from '../../../core/device-v2/device-ui.port';
import type { PageLayout } from '../../../core/device-v2/page-layout';
import { generateAutomaticPageLayout } from '../../../core/device-v2/automatic-page-layout';
import type { BlinkerDevice } from '../../../core/model/device.model';
import type { DeviceConsole } from '../../../core/services/device-console.service';
import type { DeviceV2PageLayoutRecord } from '../../../core/services/device-v2-page-layout.service';
import { DeviceComponentsPage } from './device-components.page';
import { GatewayHttpError } from '../../../core/model/response.model';

// Production methods and real layout validation; network, account, radio and
// persistence are local doubles. No account, device or saved layout is loaded.
describe('component settings Console/legacy routing', () => {
  const pages: DeviceComponentsPage[] = [];
  afterEach(() => { for (const page of pages.splice(0)) page.ngOnDestroy(); });

  function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (reason: unknown) => void;
    const promise = new Promise<T>((finish, fail) => { resolve = finish; reject = fail; });
    return { promise, resolve, reject };
  }

  function setup(options: { cloud?: boolean; preview?: boolean; shared?: boolean } = {}) {
    const id = 'component-settings-device', fingerprint = 'ab'.repeat(32);
    const layout: PageLayout = { schemaVersion: 1, columns: 8, revision: 7,
      manifestFingerprint: fingerprint, style: 'dark', widgets: [
        { widgetId: 'saved-voltage', type: 'value', variant: 'number', endpointKey: 'voltage', title: '电压',
          grid: { x: 4, y: 4, width: 2, height: 2 }, options: { decimals: 0, showDelta: false } },
        { widgetId: 'saved-temperature', type: 'value', variant: 'number', endpointKey: 'temperature', title: '温度',
          grid: { x: 2, y: 4, width: 2, height: 2 }, options: { scale: 0.1 } },
      ] };
    let stored: DeviceConsole = { logicalDeviceId: id, name: '测试设备', deviceType: 'WiFi', revision: 101,
      layout: structuredClone(layout), uiConfig: { panelMode: 'normal', hiddenEndpointKeys: [] },
      defaultMode: 'normal', availableModes: ['normal'], capabilities: { canRead: true, canCommand: true,
        commandEndpointKeys: null, canEditConsole: true, canManageSharing: true } };
    const device = { id, deviceName: id, cloudEnabled: options.cloud ?? true,
      config: { mode: 'bbp2', isShared: options.shared ?? false, isPreview: options.preview ?? false,
        customName: '测试设备', hiddenEndpointKeys: [] }, data: {}, subject: new Subject(),
    } as unknown as BlinkerDevice;
    const snapshot: DeviceUiSnapshot = { manifestAccepted: true, manifestFingerprint: fingerprint,
      manifestRevision: 1, stateRevision: 2, stateFresh: true,
      endpoints: ['voltage', 'temperature'].map((key, i) => ({ id: i + 1, key, role: 'property',
        valueType: 'number', readable: true, writable: false, notifies: true, value: 20 + i })) };
    const state = new BehaviorSubject(snapshot), close = vi.fn();
    const port = { appActive: new BehaviorSubject(true), watchState: vi.fn(() => state),
      openConnection: vi.fn(() => ({ ready: Promise.resolve(), close })) };
    const data = { auth: { uuid: 'test-account' }, sessionEpoch: 1, getDevice: vi.fn(() => device),
      deviceDataLoader: new BehaviorSubject(true) };
    const devices = { loadDeviceConfig: vi.fn(async () => ({ hiddenEndpointKeys: [] as string[] })),
      saveDeviceConfig: vi.fn(async () => true) };
    const record: DeviceV2PageLayoutRecord = { logicalDeviceId: id, revision: 7,
      manifestFingerprint: fingerprint, createdAt: 1, updatedAt: 2, layout: structuredClone(layout) };
    const layouts = { get: vi.fn(async () => record as DeviceV2PageLayoutRecord | null),
      saveCandidate: vi.fn(async (_id: string, candidate: PageLayout, _endpoints: unknown, revision: number) => ({
        ...record, revision: revision + 1, layout: { ...candidate, revision: revision + 1 },
      })) };
    const consoles = { get: vi.fn(async () => structuredClone(stored)),
      save: vi.fn(async (_id: string, change: { layout?: PageLayout; uiConfig?: DeviceConsole['uiConfig'] }) => {
        stored = { ...stored, revision: stored.revision + 1,
          layout: change.layout ? { ...structuredClone(change.layout), revision: change.layout.revision + 1 } : stored.layout,
          uiConfig: { ...stored.uiConfig, ...change.uiConfig } };
        return structuredClone(stored);
      }) };
    const page = new DeviceComponentsPage({ snapshot: { paramMap: { get: () => id } } } as never,
      data as never, devices as never, layouts as never, port as never,
      { markForCheck: vi.fn() } as never, consoles as never);
    pages.push(page);
    const source = () => structuredClone(stored);
    const replace = (next: DeviceConsole) => { stored = structuredClone(next); };
    const toggle = (checked: boolean) => ({ detail: { checked }, target: { checked } }) as unknown as CustomEvent<{ checked: boolean }>;
    const oldApisUnused = () => {
      expect(devices.loadDeviceConfig).not.toHaveBeenCalled();
      expect(devices.saveDeviceConfig).not.toHaveBeenCalled();
      expect(layouts.get).not.toHaveBeenCalled();
      expect(layouts.saveCandidate).not.toHaveBeenCalled();
    };
    return { id, page, device, data, port, close, state, layout, record, devices, layouts, consoles,
      source, replace, toggle, oldApisUnused };
  }

  async function aliasSetup(booleanVoltage = false) {
    const f = setup(), { page, device, state, data } = f;
    state.next({ ...state.value, endpoints: state.value.endpoints.map(field => ({
      ...field, manifestKind: 0, manifestType: booleanVoltage && field.key === 'voltage' ? 0 : 2,
    })) });
    const metadata: DeviceDisplayMetadata = { logicalDeviceId: f.id, revision: 4, name: '测试设备',
      capabilities: [
        { key: 'temperature', kind: 0, type: 2, displayName: '客厅温度' },
        { key: 'voltage', kind: 0, type: 0, displayName: '旧开关', trueLabel: '通', falseLabel: '断' },
        { key: 'absent', kind: 1, type: 0, trueLabel: '开始', falseLabel: '停止' },
      ] };
    device.displayMetadata = structuredClone(metadata);
    const read = vi.fn(async () => structuredClone(metadata));
    const save = vi.fn(async (value: DeviceDisplayMetadata) => structuredClone({ ...value, revision: value.revision + 1 }));
    const authChanged = new Subject<void>();
    const publish = vi.fn((saved: DeviceDisplayMetadata) => {
      device.displayMetadata = structuredClone(saved);
      data.deviceDataLoader.next(true);
    });
    Object.assign(page, { management: { getDisplayMetadataV2: read, saveDisplayMetadataV2: save } });
    Object.assign(data, { updateDeviceV2DisplayMetadata: publish, authDataChanged: authChanged });
    await page.load();
    page.ngOnInit();
    await page.loadAliases();
    publish.mockClear();
    const row = (key: string) => page.rows.find(item => item.key === key)!.alias!;
    return { ...f, metadata, read, save, publish, row, authChanged };
  }

  it('saves the name and both boolean labels together, with independent clearing and no layout write', async () => {
    const f = await aliasSetup(true);
    Object.assign(f.row('voltage'), { displayName: ' 水泵 ', trueLabel: ' 浇水中 ', falseLabel: ' ' });
    await f.page.saveAliases();
    expect(f.save).toHaveBeenCalledTimes(1);
    expect(f.save.mock.calls[0][0]).toEqual({ ...f.metadata, capabilities: [
      f.metadata.capabilities[0], { key: 'voltage', kind: 0, type: 0, displayName: '水泵', trueLabel: '浇水中' },
      f.metadata.capabilities[2],
    ] });
    expect(f.row('voltage').falseLabel).toBeUndefined();
    f.page.aliasSaved = false;
    Object.assign(f.row('voltage'), { displayName: '', trueLabel: '', falseLabel: '待机' });
    await f.page.saveAliases();
    expect(f.row('voltage')).toEqual({ key: 'voltage', kind: 0, type: 0, falseLabel: '待机' });
    expect(f.layouts.saveCandidate).not.toHaveBeenCalled();
  });

  it('allows correcting invalid text locally but blocks a malformed receipt after dispatch', async () => {
    const f = await aliasSetup(true);
    f.row('voltage').trueLabel = 'a'.repeat(81);
    await f.page.saveAliases();
    expect(f.save).not.toHaveBeenCalled();
    expect(f.page.aliasNeedsReload).toBe(false);
    f.row('voltage').trueLabel = '运行';
    f.save.mockRejectedValueOnce(Error('DEVICE_V2_DISPLAY_INVALID'));
    await f.page.saveAliases();
    expect(f.page.aliasNeedsReload).toBe(true);
    await f.page.saveAliases();
    expect(f.save).toHaveBeenCalledOnce();
  });

  it.each([409, 503])('holds the draft after an unconfirmed or stale write (%i) until a fresh GET', async status => {
    const f = await aliasSetup(true);
    f.row('voltage').trueLabel = '运行';
    f.save.mockRejectedValueOnce(new GatewayHttpError({ httpStatus: status, code: 'FAILED', message: 'busy' }));
    await f.page.saveAliases();
    expect(f.page.aliasError).toContain('重新读取');
    expect(f.row('voltage').trueLabel).toBe('运行');
    await f.page.saveAliases();
    expect(f.save).toHaveBeenCalledOnce();
    expect(f.publish).not.toHaveBeenCalled();
    await f.page.loadAliases();
    expect(f.row('voltage').trueLabel).toBe('通');
  });

  it.each(['read', 'write'])('retires the private alias form on a denied %s', async action => {
    const f = await aliasSetup(true);
    const denial = new GatewayHttpError({ httpStatus: 403, code: 'DENIED', message: 'private' });
    if (action === 'read') { f.read.mockRejectedValueOnce(denial); await f.page.loadAliases(); }
    else { f.save.mockRejectedValueOnce(denial); await f.page.saveAliases(); }
    expect(f.page.aliases).toBeUndefined();
    expect(f.page.aliasError).toContain('权限');
    await f.page.saveAliases();
    expect(f.save).toHaveBeenCalledTimes(action === 'read' ? 0 : 1);
  });

  it('edits the current field when a key changes type without borrowing or erasing the old labels', async () => {
    const f = await aliasSetup();
    expect(f.row('voltage')).toEqual({ key: 'voltage', kind: 0, type: 2 });
    expect(f.page.otherAliases(f.page.rows).map(a => a.key)).toEqual(['absent']);
    f.row('temperature').displayName = '  ';
    await f.page.saveAliases();
    const first = f.save.mock.calls[0][0];
    expect(first.capabilities).toEqual(f.metadata.capabilities.slice(1));
    expect(f.row('temperature')).toEqual({ key: 'temperature', kind: 0, type: 2 });
    expect(f.page.aliasSaved).toBe(true);
    await f.page.saveAliases();
    expect(f.save).toHaveBeenCalledOnce();
    f.row('voltage').displayName = '  电池电压  ';
    f.page.aliasSaved = false;
    await f.page.saveAliases();
    const second = f.save.mock.calls[1][0];
    expect(second.revision).toBe(5);
    expect(second.capabilities).toEqual([
      { key: 'voltage', kind: 0, type: 2, displayName: '电池电压' }, f.metadata.capabilities[2],
    ]);
    expect(f.row('voltage').displayName).toBe('电池电压');
    expect(f.page.layout).toEqual(f.layout);
    expect(f.consoles.save).not.toHaveBeenCalled();
  });

  it('cancels an unsaved rename without touching the device, including labels on unlisted keys', async () => {
    const f = await aliasSetup();
    f.row('temperature').displayName = '书房';
    f.page.otherAliases(f.page.rows).find(a => a.key === 'absent')!.displayName = '热水器';
    f.page.cancelAliases();
    await f.page.saveAliases();
    expect(f.save).not.toHaveBeenCalled();
    expect(f.device.displayMetadata).toEqual(f.metadata);
    expect(f.page.aliases).toBeUndefined();
    await f.page.loadAliases();
    expect(f.row('temperature').displayName).toBe('客厅温度');
    expect(f.page.otherAliases(f.page.rows)).toEqual([f.metadata.capabilities[2]]);
  });

  it.each(['epoch', 'device', 'manifest', 'leave'] as const)(
    'rejects a stale name draft before dispatch after %s changes', async change => {
      const f = await aliasSetup();
      f.row('temperature').displayName = '过时草稿';
      if (change === 'epoch') f.data.sessionEpoch++;
      if (change === 'device') f.data.getDevice.mockReturnValue({ ...f.device, config: { ...f.device.config } });
      if (change === 'manifest') f.state.next({ ...f.state.value, manifestFingerprint: 'cd'.repeat(32) });
      if (change === 'leave') f.page.ionViewDidLeave();
      await f.page.saveAliases();
      expect(f.save).not.toHaveBeenCalled();
      expect(f.publish).not.toHaveBeenCalled();
      expect(f.page.aliases).toBeUndefined();
    });

  it.each(['same', 'subject', 'config', 'shared', 'epoch'] as const)(
    'completes a pending alias read only for the same active owner after catalog refresh (%s)', async change => {
      const f = await aliasSetup();
      f.page.cancelAliases();
      const read = deferred<DeviceDisplayMetadata>();
      f.read.mockReturnValueOnce(read.promise);
      const loading = f.page.loadAliases();
      const next = { ...f.device };
      if (change === 'subject') next.subject = new Subject() as typeof next.subject;
      if (change === 'config') next.config = { ...next.config };
      if (change === 'shared') next.config.isShared = true;
      if (change === 'epoch') f.data.sessionEpoch++;
      f.data.getDevice.mockReturnValue(next);
      f.data.deviceDataLoader.next(true);
      read.resolve({ ...f.metadata, revision: 5 });
      await loading;
      expect(f.page.aliasBusy).toBe(false);
      if (change === 'same') {
        expect(f.page.aliases?.revision).toBe(5);
        expect(f.row('temperature').displayName).toBe('客厅温度');
        expect(f.publish).toHaveBeenCalledOnce();
      } else {
        expect(f.page.aliases).toBeUndefined();
        expect(f.publish).not.toHaveBeenCalled();
      }
      expect(f.save).not.toHaveBeenCalled();
    },
  );

  it('keeps local edits through a same-device catalog refresh but discards them on logout', async () => {
    const f = await aliasSetup();
    f.row('temperature').displayName = '未保存';
    f.data.getDevice.mockReturnValue({ ...f.device });
    f.data.deviceDataLoader.next(true);
    f.authChanged.next();
    expect(f.row('temperature').displayName).toBe('未保存');
    f.data.sessionEpoch++;
    f.authChanged.next();
    expect(f.page.aliases).toBeUndefined();
    await f.page.saveAliases();
    expect(f.save).not.toHaveBeenCalled();
  });

  it('never submits a draft captured in another region', async () => {
    const initial = localStorage.getItem('service-region');
    try {
      localStorage.setItem('service-region', 'China');
      const f = await aliasSetup();
      f.row('temperature').displayName = '旧区域';
      localStorage.setItem('service-region', 'Global');
      await f.page.saveAliases();
      expect(f.save).not.toHaveBeenCalled();
      expect(f.page.aliases).toBeUndefined();
    } finally {
      if (initial === null) localStorage.removeItem('service-region');
      else localStorage.setItem('service-region', initial);
    }
  });

  it('does not publish a late save or clear a second read while a different visit is active', async () => {
    const f = await aliasSetup();
    const write = deferred<DeviceDisplayMetadata>(), read = deferred<DeviceDisplayMetadata>();
    f.save.mockReturnValueOnce(write.promise);
    f.row('temperature').displayName = '上一次';
    const saving = f.page.saveAliases();
    f.page.ionViewDidLeave();
    f.page.ionViewWillEnter();
    await vi.waitFor(() => expect(f.page.loading).toBe(false));
    f.read.mockReturnValueOnce(read.promise);
    const reading = f.page.loadAliases();
    write.resolve({ ...f.save.mock.calls[0][0], revision: 5 });
    await saving;
    expect(f.publish).not.toHaveBeenCalled();
    expect(f.page.aliasBusy).toBe(true);
    read.resolve({ ...f.metadata, revision: 6 });
    await reading;
    expect(f.page.aliases?.revision).toBe(6);
    expect(f.row('temperature').displayName).toBe('客厅温度');
    expect(f.page.aliasBusy).toBe(false);
  });

  it('refuses a stale read or a superseded write receipt after another view saves a newer revision', async () => {
    const f = await aliasSetup(), write = deferred<DeviceDisplayMetadata>();
    f.save.mockReturnValueOnce(write.promise);
    f.row('temperature').displayName = '本地草稿';
    const saving = f.page.saveAliases();
    f.device.displayMetadata = { ...f.metadata, revision: 9 };
    write.resolve({ ...f.save.mock.calls[0][0], revision: 5 });
    await saving;
    expect(f.publish).not.toHaveBeenCalled();
    expect(f.row('temperature').displayName).toBe('本地草稿');
    await f.page.saveAliases();
    expect(f.save).toHaveBeenCalledOnce();
    await f.page.loadAliases();
    expect(f.row('temperature').displayName).toBe('本地草稿');
    expect(f.page.aliasError).toContain('重新读取');
  });

  it('loads cloud owner config and layout together through Console without either old API', async () => {
    const f = setup(), before = f.source(); before.uiConfig.hiddenEndpointKeys = ['temperature']; f.replace(before);
    await f.page.load();
    expect(f.consoles.get).toHaveBeenCalledExactlyOnceWith(f.id);
    expect(f.page.configReady).toBe(true);
    expect(f.page.loading).toBe(false);
    expect(f.page.error).toBe('');
    expect(f.page.layout).toEqual(f.layout);
    expect(f.page.rows.find(row => row.key === 'temperature')?.visible).toBe(false);
    expect(f.device.config.canEditConsole).toBe(true);
    expect(f.port.openConnection).toHaveBeenCalledExactlyOnceWith(f.id);
    f.oldApisUnused();
  });

  it('treats a null Console layout as absent without falling back to page-layout', async () => {
    const f = setup(), source = f.source(); source.layout = null; f.replace(source);
    await f.page.load();
    expect(f.page.configReady).toBe(true);
    expect(f.page.layout).toBeUndefined();
    await f.page.openStyle('temperature');
    expect(f.page.editing?.revision).toBe(0);
    expect(f.page.editing?.widget.endpointKey).toBe('temperature');
    f.oldApisUnused();
  });

  it('edits an empty stored panel as displayed without losing its revision or restoring hidden cards', async () => {
    const f = setup(), source = f.source();
    source.layout!.widgets = [];
    source.uiConfig.hiddenEndpointKeys = ['voltage'];
    f.replace(source);
    await f.page.load();
    await f.page.openStyle('temperature');
    const displayed = generateAutomaticPageLayout(f.state.value, 'dark', ['voltage']);
    expect(f.page.editing?.layout).toEqual({ ...displayed, revision: 7 });
    expect(f.page.editing?.revision).toBe(7);
    expect(f.consoles.save).not.toHaveBeenCalled();
    f.page.updateStyleWidget({ ...f.page.editing!.widget, title: '卧室温度' });
    await f.page.saveStyle();
    expect(f.consoles.save).toHaveBeenCalledExactlyOnceWith(f.id, {
      layout: { ...displayed, revision: 7, widgets: [{ ...displayed.widgets[0], title: '卧室温度' }] },
    }, 101);
    await f.page.openStyle('temperature');
    expect(f.page.editing?.widget.title).toBe('卧室温度');
    f.oldApisUnused();
  });

  it('unhides a field without replacing an automatic panel with a single widget', async () => {
    const f = setup(), source = f.source();
    source.layout!.widgets = [];
    source.uiConfig.hiddenEndpointKeys = ['temperature'];
    f.replace(source);
    await f.page.load();
    await f.page.setVisible('temperature', f.toggle(true));
    expect(f.consoles.save).toHaveBeenCalledExactlyOnceWith(f.id, { uiConfig: { hiddenEndpointKeys: [] } }, 101);
    expect(f.source().layout?.widgets).toEqual([]);
  });

  it.each([true, false])('explains why a field has no independent style without creating a widget (extra=%s)', async extra => {
    const f = setup(), source = f.source();
    source.layout!.widgets = [{ ...f.layout.widgets[0], ...(extra ? { extraKeys: ['temperature'] } : {}) }];
    f.replace(source);
    await f.page.load();
    await f.page.openStyle('temperature');
    expect(f.page.editing).toBeUndefined();
    expect(f.page.error).toBe('');
    expect(f.page.styleHint?.key).toBe('temperature');
    expect(f.page.styleHint?.message).toContain(extra ? '附属读数' : '面板');
    expect(f.consoles.save).not.toHaveBeenCalled();
    expect(f.source().layout).toEqual(source.layout);
  });

  it('restores an extra reading without duplicating it as a separate card', async () => {
    const f = setup(), source = f.source();
    source.layout!.widgets = [{ ...f.layout.widgets[0], extraKeys: ['temperature'] }];
    source.uiConfig.hiddenEndpointKeys = ['temperature'];
    f.replace(source);
    await f.page.load();
    await f.page.setVisible('temperature', f.toggle(true));
    expect(f.consoles.save).toHaveBeenCalledExactlyOnceWith(f.id, { uiConfig: { hiddenEndpointKeys: [] } }, 101);
    expect(f.source().layout).toEqual(source.layout);
  });

  it('does not let the first style read open a different field after the user switches rows', async () => {
    const f = setup(), first = deferred<DeviceConsole>(), second = deferred<DeviceConsole>();
    await f.page.load();
    f.consoles.get.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const temperature = f.page.openStyle('temperature');
    const voltage = f.page.openStyle('voltage');
    first.resolve(f.source());
    await temperature;
    expect(f.page.editing).toBeUndefined();
    second.resolve(f.source());
    await voltage;
    expect(f.page.previewCards[0].field.key).toBe('voltage');
    f.page.updateStyleWidget({ ...f.page.editing!.widget, title: '输入电压' });
    await f.page.saveStyle();
    expect(f.source().layout!.widgets.map(item => item.title)).toEqual(['输入电压', '温度']);
    expect(f.consoles.save).toHaveBeenCalledOnce();
  });

  it.each(['closed', 'failed'] as const)('ignores a superseded style read after the current preview opens (%s)', async outcome => {
    const f = setup(), pending = deferred<DeviceConsole>();
    await f.page.load();
    f.consoles.get.mockReturnValueOnce(pending.promise);
    const temperature = f.page.openStyle('temperature');
    await f.page.openStyle('voltage');
    if (outcome === 'closed') {
      f.page.dismissEditor();
      const late = f.source();
      late.uiConfig.hiddenEndpointKeys = ['voltage'];
      late.revision++;
      pending.resolve(late);
    } else pending.reject(new Error('timeout'));
    await temperature;
    expect(f.page.error).toBe('');
    expect(f.page.editing?.widget.endpointKey).toBe(outcome === 'closed' ? undefined : 'voltage');
    expect(f.device.config.hiddenEndpointKeys).toEqual([]);
  });

  it.each(['leave', 'cache', 'manifest', 'visibility'] as const)('retires an outstanding style read on %s', async reason => {
    const f = setup(), pending = deferred<DeviceConsole>();
    await f.page.load();
    f.consoles.get.mockReturnValueOnce(pending.promise);
    const open = f.page.openStyle('temperature');
    const live = f.state.value;
    if (reason === 'leave') {
      f.page.ionViewDidLeave();
      f.page.ionViewWillEnter();
      await vi.waitFor(() => expect(f.page.configReady).toBe(true));
    } else if (reason === 'cache') {
      f.state.next({ ...live, fromCache: true });
      f.state.next(live);
    } else if (reason === 'manifest') {
      f.state.next({ ...live, manifestFingerprint: 'cd'.repeat(32) });
    } else await f.page.setVisible('temperature', f.toggle(false));
    const late = f.source();
    late.revision++;
    late.uiConfig.hiddenEndpointKeys = ['voltage'];
    pending.resolve(late);
    await open;
    expect(f.page.editing).toBeUndefined();
    expect(f.device.config.hiddenEndpointKeys).toEqual(reason === 'visibility' ? ['temperature'] : []);
    expect(f.page.error).toBe('');
  });

  it('does not open a hidden widget when the Console refresh discovers it was hidden elsewhere', async () => {
    const f = setup();
    await f.page.load();
    const changed = f.source(); changed.revision++; changed.uiConfig.hiddenEndpointKeys = ['temperature'];
    f.replace(changed);
    await f.page.openStyle('temperature');
    expect(f.page.editing).toBeUndefined();
    expect(f.page.rows.find(row => row.key === 'temperature')?.visible).toBe(false);
    expect(f.page.styleHint?.message).toContain('隐藏');
    expect(f.consoles.save).not.toHaveBeenCalled();
  });

  function withKeyboard(cloud = true) {
    const f = setup({ cloud });
    const live = f.state.value;
    f.state.next({ ...live, endpoints: live.endpoints.map(field => field.key === 'temperature'
      ? { ...field, writable: true, minimum: 0, maximum: 30, step: 0.5 } : field) });
    const source = f.source();
    source.layout!.widgets.push({ widgetId: 'set-temperature', type: 'input', variant: 'text',
      endpointKey: 'temperature', title: '温度', grid: { x: 0, y: 6, width: 4, height: 2 } });
    f.record.layout = structuredClone(source.layout!);
    f.replace(source);
    return f;
  }

  it('requires a choice when another presentation appeared, and never substitutes a removed sibling', async () => {
    const f = withKeyboard();
    await f.page.load();
    await f.page.openStyle('temperature');
    expect(f.page.editing).toBeUndefined();
    expect(f.page.styleHint?.message).toContain('重新选择');
    const newer = f.source();
    newer.layout!.widgets.pop();
    f.replace(newer);
    await f.page.openStyle('temperature', 'set-temperature');
    expect(f.page.editing).toBeUndefined();
    expect(f.page.styleHint?.message).toContain('重新选择');
    await f.page.openStyle('voltage', 'saved-temperature');
    expect(f.page.editing).toBeUndefined();
    await f.page.saveStyle();
    expect(f.consoles.save).not.toHaveBeenCalled();
  });

  it('selects a second presentation without changing the original local layout save contract', async () => {
    const f = withKeyboard(false);
    await f.page.load();
    await f.page.openStyle('temperature', 'set-temperature');
    expect(f.page.editing?.widget.widgetId).toBe('set-temperature');
    await f.page.saveStyle();
    expect(f.layouts.saveCandidate).toHaveBeenCalledExactlyOnceWith(f.id, f.record.layout, f.state.value.endpoints, 7);
    expect(f.consoles.save).not.toHaveBeenCalled();
  });

  it('opens and saves cloud style with layout revision 7, preserving other positions, options and order', async () => {
    const f = setup(); await f.page.load(); await f.page.openStyle('temperature');
    expect(f.page.editing?.revision).toBe(7);
    f.page.updateStyleWidget({ ...f.page.editing!.widget, title: '新的温度名称' });
    await f.page.saveStyle();
    expect(f.consoles.save).toHaveBeenCalledExactlyOnceWith(f.id, { layout: { ...f.layout,
      widgets: [f.layout.widgets[0], { ...f.layout.widgets[1], title: '新的温度名称' }] } }, 101);
    expect(f.page.layout?.revision).toBe(8);
    expect(f.page.layout?.widgets[0]).toEqual(f.layout.widgets[0]);
    expect(f.page.editing).toBeUndefined();
    expect(f.source().revision).toBe(102); // Aggregate Console CAS remains separate from layout revision 7.
    f.oldApisUnused();
  });

  it('round-trips historical full-row controls through Console without inserting new variants or resizing', async () => {
    const f = setup(), source = f.source();
    source.layout!.widgets = source.layout!.widgets.map((widget, i) => ({
      widgetId: widget.widgetId, endpointKey: widget.endpointKey, type: 'value',
      grid: { x: 0, y: i, width: 8, height: 1 },
    }));
    f.replace(source); await f.page.load(); await f.page.openStyle('temperature');
    await f.page.saveStyle();
    expect(f.consoles.save).toHaveBeenCalledExactlyOnceWith(f.id, { layout: source.layout }, 101);
    expect(f.page.layout?.widgets).toEqual(source.layout!.widgets);
    f.oldApisUnused();
  });

  it('hides a cloud field with a uiConfig-only Console change, leaving its saved layout intact', async () => {
    const f = setup(); await f.page.load();
    await f.page.setVisible('temperature', f.toggle(false));
    expect(f.consoles.save).toHaveBeenCalledExactlyOnceWith(f.id, { uiConfig: { hiddenEndpointKeys: ['temperature'] } }, 101);
    expect(f.page.layout).toEqual(f.layout);
    expect(f.device.config.hiddenEndpointKeys).toEqual(['temperature']);
    f.oldApisUnused();
  });

  it('restores a hidden cloud field already in the layout without rewriting the layout', async () => {
    const f = setup(), source = f.source(); source.uiConfig.hiddenEndpointKeys = ['temperature']; f.replace(source);
    await f.page.load(); await f.page.setVisible('temperature', f.toggle(true));
    expect(f.consoles.save).toHaveBeenCalledExactlyOnceWith(f.id, { uiConfig: { hiddenEndpointKeys: [] } }, 101);
    expect(f.page.layout?.widgets).toEqual(f.layout.widgets);
    f.oldApisUnused();
  });

  it('restores a missing cloud widget and its visibility in one Console save without moving other widgets', async () => {
    const f = setup(), source = f.source(); source.uiConfig.hiddenEndpointKeys = ['temperature'];
    source.layout!.widgets = [source.layout!.widgets[0]]; f.replace(source);
    await f.page.load(); await f.page.setVisible('temperature', f.toggle(true));
    expect(f.consoles.save).toHaveBeenCalledOnce();
    const change = f.consoles.save.mock.calls[0][1];
    expect(change.uiConfig).toEqual({ hiddenEndpointKeys: [] });
    expect(change.layout?.revision).toBe(7);
    expect(change.layout?.widgets[0]).toEqual(f.layout.widgets[0]);
    expect(change.layout?.widgets[1]).toMatchObject({ endpointKey: 'temperature', grid: { y: 6 } });
    expect(f.page.layout?.revision).toBe(8);
    expect(f.device.config.hiddenEndpointKeys).toEqual([]);
    f.oldApisUnused();
  });

  it('keeps cloud configuration unready on a failed read, without interpreting errors as missing layout or falling back', async () => {
    const f = setup(); f.consoles.get.mockRejectedValueOnce(new Error('unavailable'));
    await f.page.load();
    expect(f.page.configReady).toBe(false);
    expect(f.page.error).toBe('读取组件配置失败，请重试。');
    await f.page.setVisible('temperature', f.toggle(false));
    expect(f.consoles.save).not.toHaveBeenCalled();
    f.oldApisUnused();
    await f.page.load();
    expect(f.page.configReady).toBe(true);
    expect(f.page.error).toBe('');
    expect(f.port.openConnection).toHaveBeenCalledOnce();
  });

  it('uses the displayed aggregate version for visibility without a hidden pre-write GET', async () => {
    const f = setup(); await f.page.load();
    await f.page.setVisible('temperature', f.toggle(false));
    await f.page.setVisible('temperature', f.toggle(true));
    expect(f.consoles.get).toHaveBeenCalledOnce();
    expect(f.consoles.save.mock.calls.map(call => (call as any)[2])).toEqual([101, 102]);
  });

  it('keeps a stale style draft blocked until the user explicitly opens a fresh edit', async () => {
    const f = setup(); await f.page.load(); await f.page.openStyle('temperature');
    f.page.updateStyleWidget({ ...f.page.editing!.widget, title: '保留本地草稿' });
    const draft = f.page.editing!.widget;
    f.consoles.save.mockRejectedValueOnce({ code: 'DEVICE_CONSOLE_CONFLICT' });
    await f.page.saveStyle();
    expect(f.page.editing!.widget).toBe(draft); expect(f.page.error).toContain('重新读取后确认');
    f.page.setStyleInvalid(false); await f.page.saveStyle();
    expect(f.consoles.save).toHaveBeenCalledOnce(); expect(f.consoles.get).toHaveBeenCalledTimes(2);
    expect(f.page.configReady).toBe(false);
  });

  describe('component settings and style modal', () => {
    afterEach(() => { TestBed.resetTestingModule(); vi.unstubAllGlobals(); });

    async function renderPage(f = setup()) {
      vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: true })));
      await TestBed.configureTestingModule({ imports: [DeviceComponentsPage], providers: [
        provideRouter([]), provideIonicAngular({ animated: false }),
        { provide: ActivatedRoute, useValue: { snapshot: { paramMap: { get: () => f.id } } } },
        { provide: DataService, useValue: f.data }, { provide: DeviceService, useValue: f.devices },
        { provide: DeviceUiPort, useValue: f.port }, { provide: DeviceConsoleService, useValue: f.consoles },
        { provide: DeviceV2PageLayoutService, useValue: f.layouts }, { provide: DeviceV2ManagementService, useValue: {} },
      ] }).compileComponents();
      const fixture = TestBed.createComponent(DeviceComponentsPage);
      const page = fixture.componentInstance;
      fixture.detectChanges();
      await vi.waitFor(() => expect(page.configReady).toBe(true));
      fixture.detectChanges();
      return { ...f, fixture, page, root: fixture.nativeElement as HTMLElement };
    }

    function renderModal(fixture: ComponentFixture<DeviceComponentsPage>) {
      const modal = fixture.debugElement.query(By.directive(IonModal)).componentInstance;
      const view = (modal.template as TemplateRef<unknown>).createEmbeddedView({});
      fixture.componentRef.onDestroy(() => view.destroy());
      view.detectChanges();
      const element = document.createElement('div');
      for (const node of view.rootNodes) element.appendChild(node);
      return { element, update: () => view.detectChanges() };
    }

    it('edits the chosen keyboard after a reorder without moving or rewriting its same-title reading', async () => {
      const { root, page, fixture, consoles, source, replace, id } = await renderPage(withKeyboard());
      const buttons = root.querySelectorAll<HTMLButtonElement>('.style-targets button.style');
      expect(buttons).toHaveLength(2);
      expect(buttons[0].getAttribute('aria-label')).toContain('大数字读数');
      expect(buttons[1].getAttribute('aria-label')).toContain('数值键盘输入');
      const fresh = source();
      fresh.revision++;
      const layout = fresh.layout!;
      layout.widgets.reverse();
      replace(fresh);
      buttons[1].click();
      await vi.waitFor(() => expect(page.editing?.widget.widgetId).toBe('set-temperature'));
      const { element } = renderModal(fixture);
      expect(element.querySelector<HTMLInputElement>('.preview-area input.tx-in')?.readOnly).toBe(true);
      expect(element.querySelector('app-widget-inspector h2')?.textContent).toContain('数值键盘输入');
      page.updateStyleWidget(layout.widgets[1]);
      expect(page.editing?.widget.widgetId).toBe('set-temperature');
      const edited = { ...page.editing!.widget, title: '设定温度' };
      page.updateStyleWidget(edited);
      await page.saveStyle();
      expect(consoles.save).toHaveBeenCalledExactlyOnceWith(id, {
        layout: { ...layout, widgets: [edited, ...layout.widgets.slice(1)] },
      }, fresh.revision);
    });

    it('keeps touches on the preview scroller when a WebView ignores inert', async () => {
      const { page, fixture, root } = await renderPage();
      await page.openStyle('temperature');
      const { element } = renderModal(fixture);
      root.appendChild(element);
      const preview = element.querySelector<HTMLElement>('.preview-area .editor-preview')!;
      expect(preview.querySelector('.panel[inert]')).not.toBeNull();
      expect(getComputedStyle(preview).pointerEvents).toBe('none');
      expect(getComputedStyle(preview.closest('.preview-area')!).pointerEvents).not.toBe('none');
      expect(getComputedStyle(element.querySelector('.editor-fields')!).pointerEvents).not.toBe('none');
    });

    it('marks just the tapped style button busy, ignoring repeated taps until the same read settles', async () => {
      const { root, page, fixture, consoles, source } = await renderPage();
      const pending = deferred<DeviceConsole>();
      consoles.get.mockReturnValueOnce(pending.promise);
      const [first, other] = root.querySelectorAll<HTMLButtonElement>('button.style');
      first.click();
      first.click();
      fixture.detectChanges();
      expect(consoles.get).toHaveBeenCalledTimes(2); // The page load and one style read.
      expect(first.disabled).toBe(true);
      expect(first.getAttribute('aria-busy')).toBe('true');
      expect(other.disabled).toBe(false);
      pending.resolve(source());
      await vi.waitFor(() => expect(page.editing).toBeDefined());
      page.dismissEditor();
      fixture.detectChanges();
      expect(first.disabled).toBe(false);
    });

    it('explains cached controls while connecting and offline, then clears the hint on a live manifest', async () => {
      const f = setup(), pending = deferred<void>(), live = f.state.value;
      f.port.openConnection.mockReturnValueOnce({ ready: pending.promise, close: f.close });
      f.state.next({ ...live, fromCache: true, stateFresh: false });
      const { page, fixture, root } = await renderPage(f);
      const hint = () => root.querySelector('.connection-hint[role=status]')?.textContent;
      expect(hint()).toContain('正在连接设备');
      expect(root.querySelectorAll('.row')).toHaveLength(2);
      expect(root.querySelector<HTMLButtonElement>('.edit-names')!.disabled).toBe(true);
      expect(root.querySelector<HTMLButtonElement>('.style')!.disabled).toBe(true);
      pending.reject(new Error('timeout'));
      await vi.waitFor(() => {
        fixture.detectChanges();
        expect(hint()).toContain('暂未连上设备，仅可查看缓存');
      });
      expect(root.querySelector('.retry, .error, .empty')).toBeNull();
      await page.setVisible('temperature', f.toggle(false));
      await page.openStyle('temperature');
      expect(page.editing).toBeUndefined();
      expect(f.consoles.save).not.toHaveBeenCalled();
      f.state.next(live);
      fixture.detectChanges();
      expect(hint()).toBeUndefined();
      expect(root.querySelector<HTMLButtonElement>('.edit-names')!.disabled).toBe(false);
      expect(root.querySelector<HTMLButtonElement>('.style')!.disabled).toBe(false);
      expect(f.port.openConnection).toHaveBeenCalledOnce();
      expect(f.consoles.get).toHaveBeenCalledOnce();
      expect(f.consoles.save).not.toHaveBeenCalled();
    });

    it('preserves the style draft when only cached capabilities remain, without repeating a save on recovery', async () => {
      const { state, page, fixture, consoles } = await renderPage();
      const live = state.value;
      await page.openStyle('temperature');
      page.updateStyleWidget({ ...page.editing!.widget, title: '保留草稿' });
      state.next({ ...live, fromCache: true, stateFresh: false });
      const { element, update } = renderModal(fixture);
      const save = element.querySelector<HTMLIonButtonElement>('ion-buttons[slot=end] ion-button')!;
      expect(element.querySelector('.connection-hint')?.textContent).toContain('暂时无法保存');
      expect(save.disabled).toBe(true);
      await page.saveStyle();
      state.next(live);
      update();
      expect(element.querySelector('.connection-hint')).toBeNull();
      expect(save.disabled).toBe(false);
      expect(page.editing?.widget.title).toBe('保留草稿');
      expect(consoles.save).not.toHaveBeenCalled();
    });

    it('reopens just the device connection after pause and ignores the retired attempt settling late', async () => {
      const f = setup(), first = deferred<void>(), second = deferred<void>();
      const abort = new AbortController();
      const old = { ready: first.promise, signal: abort.signal, close: f.close };
      f.port.openConnection.mockReturnValueOnce(old).mockReturnValueOnce({ ready: second.promise, close: vi.fn() });
      const { page, fixture, root, port, state, consoles } = await renderPage(f);
      state.next({ ...state.value, fromCache: true, stateFresh: false });
      // DeviceUiPort closes its scopes even when Ionic does not leave the route.
      abort.abort();
      port.appActive.next(false);
      expect(port.openConnection).toHaveBeenCalledOnce();
      port.appActive.next(true);
      port.appActive.next(true);
      first.reject(new Error('closed while hidden'));
      await Promise.resolve();
      fixture.detectChanges();
      expect(port.openConnection).toHaveBeenCalledTimes(2);
      expect(port.watchState).toHaveBeenCalledOnce();
      expect(consoles.get).toHaveBeenCalledOnce();
      expect(page.connectionHint).toContain('正在连接设备');
      expect(root.querySelector('.reconnect')).toBeNull();
      second.resolve();
      await Promise.resolve();
      fixture.detectChanges();
      expect(page.connectionHint).toContain('仅可查看缓存');
      expect(root.querySelector<HTMLButtonElement>('.style')!.disabled).toBe(true);
      expect(consoles.save).not.toHaveBeenCalled();
    });

    it('lets a failed resume reconnect from the style dialog without replacing or sending the draft', async () => {
      const { page, fixture, port, state, consoles } = await renderPage();
      const live = state.value;
      await page.openStyle('temperature');
      page.updateStyleWidget({ ...page.editing!.widget, title: '未保存温度' });
      port.appActive.next(false);
      state.next({ ...live, fromCache: true, stateFresh: false });
      port.openConnection.mockReturnValueOnce({ ready: Promise.reject(new Error('offline')), close: vi.fn() });
      port.appActive.next(true);
      await Promise.resolve();
      const { element, update } = renderModal(fixture);
      const retry = element.querySelector<HTMLButtonElement>('.reconnect')!;
      expect(retry.textContent).toContain('重新连接');
      retry.click(); retry.click();
      expect(port.openConnection).toHaveBeenCalledTimes(3);
      await Promise.resolve();
      update();
      expect(element.querySelector('.reconnect')).toBeNull();
      expect(element.querySelector('.connection-hint')?.textContent).toContain('暂时无法保存');
      state.next(live);
      update();
      expect(element.querySelector('.connection-hint')).toBeNull();
      expect(page.editing?.widget.title).toBe('未保存温度');
      expect(consoles.get).toHaveBeenCalledTimes(2);
      expect(consoles.save).not.toHaveBeenCalled();
    });

    it.each(['leave', 'disabled', 'revoked', 'account', 'device', 'shared'] as const)(
      'never reopens a component connection on resume after %s', async reason => {
        const { page, device, port, state, data } = await renderPage();
        port.appActive.next(false);
        if (reason === 'leave') page.ionViewDidLeave();
        if (reason === 'disabled') device.config.disabled = true;
        if (reason === 'revoked') state.next({ ...state.value, accessInvalidated: true });
        if (reason === 'account') data.sessionEpoch++;
        if (reason === 'device') data.getDevice.mockReturnValue({ ...device } as BlinkerDevice);
        if (reason === 'shared') device.config.isShared = true;
        port.appActive.next(true);
        expect(port.openConnection).toHaveBeenCalledOnce();
      },
    );

  it.each(['load', 'visibility', 'style'] as const)('discards a late Console %s reply after access is revoked', async operation => {
    const f = setup(), pending = deferred<DeviceConsole>();
    if (operation !== 'load') await f.page.load();
    if (operation === 'style') await f.page.openStyle('temperature');
    const onChange = vi.fn();
    f.device.subject.subscribe(onChange);
    const next = f.source();
    next.revision++;
    next.uiConfig.hiddenEndpointKeys = ['temperature'];
    if (operation === 'load') f.consoles.get.mockReturnValueOnce(pending.promise);
    else f.consoles.save.mockReturnValueOnce(pending.promise);
    const result = operation === 'load' ? f.page.load()
      : operation === 'style' ? f.page.saveStyle() : f.page.setVisible('temperature', f.toggle(false));
    expect(operation === 'load' ? f.consoles.get : f.consoles.save).toHaveBeenCalledOnce();
    f.state.next({ ...f.state.value, accessInvalidated: true, manifestAccepted: false, endpoints: [] });
    f.state.complete();
    pending.resolve(next);
    await result;
    expect(f.device.config.hiddenEndpointKeys).toEqual([]);
    expect(f.page.error).toContain('访问权限已失效');
    expect(f.page.configReady).toBe(false);
    expect(f.page.layout).toBeUndefined();
    expect(f.page.editing).toBeUndefined();
    expect(onChange).not.toHaveBeenCalled();
  });

    it('keeps revoked access distinct from a pending connection and its late rejection', async () => {
      const f = setup(), pending = deferred<void>();
      f.port.openConnection.mockReturnValueOnce({ ready: pending.promise, close: f.close });
      f.state.next({ ...f.state.value, fromCache: true, stateFresh: false });
      const { fixture, root } = await renderPage(f);
      f.state.next({ ...f.state.value, manifestAccepted: false, accessInvalidated: true, endpoints: [] });
      pending.reject(new Error('closed'));
      await Promise.resolve();
      fixture.detectChanges();
      expect(root.querySelector('[role=alert]')?.textContent).toContain('访问权限已失效');
      expect(root.querySelector('.connection-hint, .row, .retry, .empty')).toBeNull();
    });

    async function conflict() {
      const f = await renderPage();
      const { page } = f;
      await page.openStyle('temperature');
      page.updateStyleWidget({ ...page.editing!.widget, title: '本次未保存' });
      f.consoles.save.mockRejectedValueOnce({ code: 'DEVICE_CONSOLE_CONFLICT' });
      await page.saveStyle();
      const { element, update } = renderModal(f.fixture);
      const button = (label: string) => Array.from(element.querySelectorAll('button'))
        .find(item => item.textContent?.includes(label))!;
      const latest = f.source();
      latest.revision = 104;
      latest.layout!.revision = 9;
      latest.layout!.widgets[0].title = '另一处修改的电压';
      latest.layout!.widgets[1].title = '最新温度';
      f.replace(latest);
      return { ...f, latest, button, element, draft: page.editing!.widget, update };
    }

    it('disables stale Save and only replaces the draft after an explicit second choice', async () => {
      const f = await conflict();
      const save = f.element.querySelector<HTMLIonButtonElement>('ion-buttons[slot=end] ion-button')!;
      expect(save.disabled).toBe(true);
      f.button('重新读取').click();
      await vi.waitFor(() => { f.update(); expect(f.button('放弃草稿')).toBeDefined(); });
      expect(f.page.editing!.widget).toBe(f.draft);
      expect(f.page.editing!.conflicted).toBe(true);
      expect(f.consoles.save).toHaveBeenCalledOnce();
      f.button('放弃草稿').click(); f.update();
      expect(f.page.editing!.widget.title).toBe('最新温度');
      expect(f.page.configReady).toBe(true);
      expect(save.disabled).toBe(false);
      expect(f.consoles.save).toHaveBeenCalledOnce();
      await f.page.saveStyle();
      expect(f.consoles.save).toHaveBeenLastCalledWith(f.id, { layout: expect.objectContaining({
        revision: 9, widgets: expect.arrayContaining([expect.objectContaining({ title: '另一处修改的电压' })]),
      }) }, 104);
      f.oldApisUnused();
    });

    it('retains the exact draft on read failure and offers another in-modal read without a PUT', async () => {
      const f = await conflict();
      f.consoles.get.mockRejectedValueOnce(new Error('internal diagnostic'));
      expect(f.button('重新读取')).toBeDefined();
      f.button('重新读取').click();
      await vi.waitFor(() => { f.update(); expect(f.element.textContent).toContain('读取失败'); });
      expect(f.element.textContent).not.toContain('internal diagnostic');
      expect(f.page.editing!.widget).toBe(f.draft);
      f.button('重新读取').click();
      await vi.waitFor(() => { f.update(); expect(f.button('放弃草稿')).toBeDefined(); });
      expect(f.consoles.get).toHaveBeenCalledTimes(4);
      expect(f.consoles.save).toHaveBeenCalledOnce();
    });

    it('keeps a page-level reload action if the user dismisses a staged or pending refresh', async () => {
      const f = await conflict();
      f.button('重新读取').click();
      await vi.waitFor(() => { f.update(); expect(f.button('放弃草稿')).toBeDefined(); });
      f.page.dismissEditor();
      expect(f.page.editing).toBeUndefined();
      expect(f.page.configReady).toBe(false);
      expect(f.page.error).toContain('重新读取');
      await f.page.load();
      expect(f.page.layout?.revision).toBe(9);
      expect(f.page.configReady).toBe(true);
      expect(f.consoles.save).toHaveBeenCalledOnce();
    });

    it.each(['account', 'device', 'leave'] as const)('rejects a delayed refresh after %s changes', async reason => {
      const f = await conflict(), read = deferred<DeviceConsole>();
      f.latest.uiConfig.hiddenEndpointKeys = ['voltage'];
      f.consoles.get.mockReturnValueOnce(read.promise);
      expect(f.button('重新读取')).toBeDefined();
      f.button('重新读取').click();
      expect(f.consoles.get).toHaveBeenCalledTimes(3);
      if (reason === 'account') f.data.sessionEpoch++;
      if (reason === 'device') f.data.getDevice.mockReturnValue({ ...f.device, config: { ...f.device.config } } as BlinkerDevice);
      if (reason === 'leave') f.page.ionViewDidLeave();
      read.resolve(f.latest);
      await Promise.resolve(); await Promise.resolve(); f.update();
      expect(f.device.config.hiddenEndpointKeys).toEqual([]);
      expect(f.page.layout?.revision).toBe(7);
      expect(f.button('放弃草稿')).toBeUndefined();
      expect(f.consoles.save).toHaveBeenCalledOnce();
    });
  });

  it('retains the cloud property draft and previous layout after conflict, without automatically retrying', async () => {
    const f = setup(); await f.page.load(); await f.page.openStyle('temperature');
    f.page.updateStyleWidget({ ...f.page.editing!.widget, title: '失败保留草稿' });
    const draft = structuredClone(f.page.editing), previous = f.page.layout;
    f.consoles.save.mockRejectedValueOnce(new Error('layout-conflict'));
    await f.page.saveStyle();
    expect(f.consoles.save).toHaveBeenCalledOnce();
    expect(f.page.editing).toEqual(draft);
    expect(f.page.layout).toBe(previous);
    expect(f.page.error).toBe('样式保存失败，请重试。');
    await f.page.saveStyle();
    expect(f.page.error).toBe('');
    expect(f.page.editing).toBeUndefined();
    f.oldApisUnused();
  });

  it('rolls back a failed hidden-widget restore without partially accepting its layout or visibility', async () => {
    const f = setup(), source = f.source(); source.uiConfig.hiddenEndpointKeys = ['temperature'];
    source.layout!.widgets = [source.layout!.widgets[0]]; f.replace(source);
    await f.page.load(); const previous = structuredClone(f.page.layout), event = f.toggle(true);
    f.consoles.save.mockRejectedValueOnce(new Error('save-failed'));
    await f.page.setVisible('temperature', event);
    expect((event.target as HTMLIonToggleElement).checked).toBe(false);
    expect(f.page.layout).toEqual(previous);
    expect(f.device.config.hiddenEndpointKeys).toEqual(['temperature']);
    expect(f.page.error).toBe('保存失败，开关已恢复。请重试。');
    expect(f.consoles.save).toHaveBeenCalledOnce();
    f.oldApisUnused();
  });

  it('rejects invalid raw style input, incompatible bindings and invalid layout base revisions before a cloud PUT', async () => {
    const f = setup(); await f.page.load(); await f.page.openStyle('temperature');
    f.page.setStyleInvalid(true); await f.page.saveStyle();
    expect(f.consoles.save).not.toHaveBeenCalled();
    f.page.setStyleInvalid(false);
    f.page.updateStyleWidget({ ...f.page.editing!.widget, endpointKey: 'missing-field' });
    await f.page.saveStyle(); expect(f.consoles.save).not.toHaveBeenCalled();
    f.page.updateStyleWidget(f.layout.widgets[1]); f.page.editing!.revision = -1;
    await f.page.saveStyle(); expect(f.consoles.save).not.toHaveBeenCalled();
    expect(f.page.editing).toBeDefined(); f.oldApisUnused();
  });

  it('does not install a delayed cloud read after account/session scope changes', async () => {
    const f = setup(), pending = deferred<DeviceConsole>(), source = f.source();
    source.uiConfig.hiddenEndpointKeys = ['temperature']; f.consoles.get.mockReturnValueOnce(pending.promise);
    const load = f.page.load(); f.data.sessionEpoch++;
    pending.resolve(source); await load;
    expect(f.page.configReady).toBe(false);
    expect(f.page.layout).toBeUndefined();
    expect(f.device.config.hiddenEndpointKeys).toEqual([]);
    expect(f.device.config.canEditConsole).toBeUndefined();
    f.oldApisUnused();
  });

  it('does not accept a delayed cloud save into a changed account scope or discard its draft', async () => {
    const f = setup(); await f.page.load(); await f.page.openStyle('temperature');
    const draft = f.page.editing, previous = f.page.layout, pending = deferred<DeviceConsole>();
    f.consoles.save.mockReturnValueOnce(pending.promise);
    const save = f.page.saveStyle(); f.data.auth = { uuid: 'another-account' }; f.data.sessionEpoch++;
    const source = f.source(); source.uiConfig.hiddenEndpointKeys = ['temperature']; source.layout!.revision = 8;
    pending.resolve(source); await save;
    expect(f.page.editing).toBe(draft);
    expect(f.page.layout).toBe(previous);
    expect(f.device.config.hiddenEndpointKeys).toEqual([]);
    f.oldApisUnused();
  });

  it('does not install a delayed read after page destruction', async () => {
    const f = setup(), pending = deferred<DeviceConsole>(); f.consoles.get.mockReturnValueOnce(pending.promise);
    const load = f.page.load(); f.page.ngOnDestroy(); pending.resolve(f.source()); await load;
    expect(f.page.configReady).toBe(false);
    expect(f.device.config.canEditConsole).toBeUndefined();
    expect(f.close).toHaveBeenCalledOnce();
  });

  it('keeps owner-only admission and respects denied Console edit capability', async () => {
    const shared = setup({ shared: true }); await shared.page.load();
    expect(shared.page.error).toBe('仅设备所有者可以配置组件。');
    expect(shared.consoles.get).not.toHaveBeenCalled(); expect(shared.port.openConnection).not.toHaveBeenCalled();
    const owner = setup(), source = owner.source(); source.capabilities.canEditConsole = false; owner.replace(source);
    await owner.page.load();
    expect(owner.page.configReady).toBe(false);
    expect(owner.page.error).toBe('当前账号没有组件配置权限。');
    expect(owner.page.connectionHint).toBe('');
    owner.oldApisUnused();
  });

  it.each([{ cloud: false }, { cloud: true, preview: true }])('keeps non-cloud/preview reads and style writes on the original API: %j', async options => {
    const f = setup(options); await f.page.load();
    expect(f.devices.loadDeviceConfig).toHaveBeenCalledExactlyOnceWith(f.device);
    expect(f.layouts.get).toHaveBeenCalledExactlyOnceWith(f.id);
    await f.page.openStyle('temperature'); await f.page.saveStyle();
    expect(f.layouts.saveCandidate).toHaveBeenCalledWith(f.id, f.layout, f.state.value.endpoints, 7);
    await f.page.setVisible('temperature', f.toggle(false));
    expect(f.devices.saveDeviceConfig).toHaveBeenCalledWith(f.device, { hiddenEndpointKeys: ['temperature'] });
    expect(f.consoles.get).not.toHaveBeenCalled(); expect(f.consoles.save).not.toHaveBeenCalled();
  });

  it('keeps a missing non-cloud widget restoration on the existing get/saveCandidate/config sequence', async () => {
    const f = setup({ cloud: false }); f.record.layout.widgets = [f.record.layout.widgets[0]];
    f.devices.loadDeviceConfig.mockResolvedValueOnce({ hiddenEndpointKeys: ['temperature'] });
    await f.page.load(); await f.page.setVisible('temperature', f.toggle(true));
    expect(f.layouts.saveCandidate).toHaveBeenCalledOnce();
    expect(f.layouts.saveCandidate.mock.calls[0][3]).toBe(7);
    expect(f.devices.saveDeviceConfig).toHaveBeenCalledExactlyOnceWith(f.device, { hiddenEndpointKeys: [] });
    expect(f.consoles.get).not.toHaveBeenCalled(); expect(f.consoles.save).not.toHaveBeenCalled();
  });
});
