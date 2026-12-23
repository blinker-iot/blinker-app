import { afterEach, describe, expect, it, vi } from 'vitest';
import { BehaviorSubject, Subject, TimeoutError } from 'rxjs';
import type { DeviceUiSnapshot } from '../../../core/device-v2/device-ui.port';
import { PanelEditorPage } from './panel-editor.page';
import { PanelWidgetEditorContextService } from './panel-widget-editor-context.service';

describe('panel editor offline and permission boundaries', () => {
  const id = 'device_11111111-1111-4111-8111-111111111111';
  const cached: DeviceUiSnapshot = {
    manifestAccepted: true, manifestRevision: 2, manifestFingerprint: 'ab'.repeat(32),
    fromCache: true, stateFresh: false, stateRevision: null,
    endpoints: [{ id: 1, key: 'power', role: 'property', valueType: 'boolean',
      readable: true, writable: true, notifies: true }],
  };
  const online: DeviceUiSnapshot = { ...cached, fromCache: false, stateFresh: true, stateRevision: 4 };
  const invalid: DeviceUiSnapshot = { accessInvalidated: true, manifestAccepted: false,
    manifestFingerprint: null, manifestRevision: null, stateFresh: false, stateRevision: null, endpoints: [] };
  const empty = { ...invalid, accessInvalidated: false };
  const pages: PanelEditorPage[] = [];
  afterEach(() => { for (const page of pages.splice(0)) page.ngOnDestroy(); vi.useRealTimers(); });

  function setup(snapshot = cached) {
    const device = { id, deviceName: id, cloudEnabled: true, config: { mode:'bbp2', canEditConsole:true },
      data:{}, subject: new Subject() };
    const data = { auth:{uuid:'owner'}, sessionEpoch:1, device:{dict:{[id]:device}},
      authDataChanged:new Subject(), userDataLoader:new BehaviorSubject(true) };
    const state = new BehaviorSubject<DeviceUiSnapshot>(snapshot);
    const connection = {signal:new AbortController().signal, close:vi.fn(), ready:Promise.resolve()};
    const port = { appActive:new BehaviorSubject(true), watchState:() => state, openConnection:vi.fn(() => connection),
      watchConnection: () => new BehaviorSubject('ready'), sendCommand:vi.fn(), readStoredSnapshot:vi.fn(async () => snapshot) };
    const source = {logicalDeviceId:id, revision:7, uiConfig:{panelMode:'normal'}, layout:null,
      capabilities:{canEditConsole:true, canRead:true, canCommand:true, commandEndpointKeys:null}};
    const consoles = {get:vi.fn(async () => source), save:vi.fn(async () => source)};
    const contexts = new PanelWidgetEditorContextService();
    const nav = { navigateForward: vi.fn(async () => true), navigateBack: vi.fn(async () => true) };
    const page = new PanelEditorPage({snapshot:{paramMap:{get:()=>id}}} as never, data as never, {} as never,
      port as never, {} as never, nav as never, {} as never, {showToast:vi.fn()} as never,
      {} as never, {markForCheck:vi.fn()} as never, {} as never, contexts, consoles as never);
    pages.push(page);
    return { page, state, source, port, data, device, consoles, connection, nav, contexts };
  }

  it.each(['success', 'UNKNOWN_OUTCOME', 'DEVICE_V2_COMMAND_OUTCOME_UNKNOWN', 'exit', 'release', 'foreign', 'late-release'])(
    'settles queued preview values after %s', async outcome => {
      const { page, port } = setup(online);
      await page.load(); page.ionViewWillEnter(); await Promise.resolve(); page.setMode('preview');
      let resolve!: () => void, reject!: (error: Error) => void;
      port.sendCommand.mockReturnValueOnce(new Promise<void>((yes, no) => { resolve = yes; reject = no; }));
      const widgetId = page.items[0].widgetId;
      const card = () => page.cards.get(widgetId)!;
      const target = { field: { ...card().field }, widgetId, scope: card().controlScope };
      const hold = outcome === 'release' || outcome === 'foreign' || outcome === 'late-release';
      const press = () => page.previewAction(card(), { kind: 'toggle', value: true,
        hold: hold ? { id: 'hold-1', phase: 'press', target } : undefined });
      const release = () => page.previewAction(card(), { kind: 'toggle', value: false,
        hold: hold ? { id: outcome === 'foreign' ? 'other' : 'hold-1', phase: 'release', target } : undefined });
      press();
      if (outcome !== 'late-release') release();
      if (outcome === 'release') page.previewAction(card(), { kind: 'toggle', value: true });
      if (outcome === 'exit') { page.setMode('edit'); page.setMode('preview'); }
      expect(port.sendCommand).toHaveBeenCalledTimes(1);
      if (outcome === 'success' || outcome === 'exit') resolve();
      else reject(new Error(hold ? 'UNKNOWN_OUTCOME' : outcome));
      await Promise.resolve(); await Promise.resolve();
      if (outcome === 'late-release') { release(); await Promise.resolve(); }
      const sentRelease = outcome === 'success' || outcome === 'release' || outcome === 'late-release';
      expect(port.sendCommand.mock.calls.map(call => call[2])).toEqual(sentRelease ? [true, false] : [true]);
      if (outcome !== 'success' && outcome !== 'exit') expect(card().error).toContain('勿重复操作');
      if (outcome.startsWith('UNKNOWN') || outcome.startsWith('DEVICE_')) {
        press();
        expect(port.sendCommand).toHaveBeenCalledTimes(2);
        expect(card().error).toBe('');
      }
    },
  );

  it('keeps just the most recent slider value after a confirmed preview', async () => {
    const snapshot: DeviceUiSnapshot = { ...online, endpoints: [{ ...online.endpoints[0], valueType: 'number' }] };
    const { page, port } = setup(snapshot);
    await page.load(); page.ionViewWillEnter(); await Promise.resolve(); page.setMode('preview');
    let done!: () => void;
    port.sendCommand.mockReturnValueOnce(new Promise<void>(yes => { done = yes; }));
    for (const value of [10, 20, 30]) page.previewAction(page.cards.get(page.items[0].widgetId)!, { kind: 'range', value });
    expect(port.sendCommand).toHaveBeenCalledOnce();
    done(); await Promise.resolve(); await Promise.resolve();
    expect(port.sendCommand.mock.calls.map(call => call[2])).toEqual([10, 30]);
  });

  it('blocks preview commands when the current device was replaced under the same id', async () => {
    const { page, data, port, device } = setup(online);
    await page.load();
    page.ionViewWillEnter();
    await Promise.resolve();
    page.setMode('preview');
    const card = page.cards.get(page.items[0].widgetId)!;
    expect(card.disabled).toBe(false);
    data.device.dict[id] = { ...device };
    page.previewAction(card, { kind: 'toggle', value: true });
    expect(port.sendCommand).not.toHaveBeenCalled();
  });

  it('keeps the reopened property editor when a previous navigation is cancelled late', async () => {
    const { page, nav, contexts } = setup(online);
    await page.load();
    const widgetId = page.items[0].widgetId;
    let cancel!: () => void;
    nav.navigateForward.mockReturnValueOnce(new Promise<boolean>(resolve => { cancel = () => resolve(false); }));
    const first = page.openWidget(widgetId);
    await page.openWidget(widgetId);
    const reopened = contexts.get(id, widgetId);
    expect(reopened).toBeDefined();
    cancel();
    await first;
    expect(contexts.get(id, widgetId)).toBe(reopened);
    expect(page.error).toBe('');
  });

  it('keeps a confirmed save when navigating back fails', async () => {
    const { page, nav, consoles } = setup(online);
    await page.load();
    page.updateWidget({ ...page.document!.widgets[0], title: '灯光' });
    nav.navigateBack.mockRejectedValueOnce(new Error('route unavailable'));
    expect(await page.save()).toBe(true);
    expect(consoles.save).toHaveBeenCalledOnce();
    expect(page.dirty).toBe(false);
    expect(page.error).toBe('');
    expect(page.message).toContain('已保存');
  });

  it.each(['cancel', 'error'])('retries only navigation after a confirmed save and return %s', async outcome => {
    const { page, nav, consoles } = setup(online);
    await page.load();
    page.updateWidget({ ...page.document!.widgets[0], title: '灯光' });
    if (outcome === 'error') nav.navigateBack.mockRejectedValueOnce(new Error('route unavailable'));
    else nav.navigateBack.mockResolvedValueOnce(false);
    expect(await page.save()).toBe(true);
    expect(page.message).toContain('已保存');

    let finish!: () => void;
    nav.navigateBack.mockReturnValueOnce(new Promise<boolean>(resolve => { finish = () => resolve(true); }));
    const retry = page.save();
    await vi.waitFor(() => expect(nav.navigateBack).toHaveBeenCalledTimes(2));
    expect(await page.canDeactivate(`/device/${id}`)).toBe(true);
    expect(await page.canDeactivate('/home')).toBe(false);
    expect(await page.save()).toBe(false);
    finish();
    expect(await retry).toBe(true);
    expect(consoles.save).toHaveBeenCalledOnce();
    expect(page.saving).toBe(false);
  });

  it('returns to the device without rewriting a property already saved through the child page', async () => {
    const { page, nav, contexts, consoles } = setup(online);
    await page.load();
    const widget = page.document!.widgets[0];
    await page.openWidget(widget.widgetId);
    const context = contexts.get(id, widget.widgetId)!;
    expect(await context.save({ ...widget, title: '照明' })).toBe(true);
    expect(nav.navigateBack).not.toHaveBeenCalled();
    expect(await page.save(false)).toBe(true);
    expect(nav.navigateBack).not.toHaveBeenCalled();
    expect(await page.save()).toBe(true);
    expect(nav.navigateBack).toHaveBeenCalledExactlyOnceWith(`/device/${id}`);
    expect(consoles.save).toHaveBeenCalledOnce();
  });

  it('preserves the initial save, a real change and a fresh load, and allows retry after rejection', async () => {
    const { page, consoles, nav } = setup(online);
    await page.load();
    expect(await page.save(false)).toBe(true);
    expect(consoles.save).toHaveBeenCalledOnce();
    page.updateWidget({ ...page.document!.widgets[0], title: '新标题' });
    consoles.save.mockRejectedValueOnce({ httpStatus: 400 });
    expect(await page.save()).toBe(false);
    expect(page.dirty).toBe(true);
    expect(nav.navigateBack).not.toHaveBeenCalled();
    expect(await page.save(false)).toBe(true);
    expect(consoles.save).toHaveBeenCalledTimes(3);
    await page.load();
    expect(await page.save()).toBe(true);
    expect(consoles.save).toHaveBeenCalledTimes(4);
    expect(nav.navigateBack).toHaveBeenCalledOnce();
  });

  it.each(['device', 'account', 'epoch', 'permission'])('rejects an unchanged return after a %s change', async change => {
    const { page, consoles, nav, data, device } = setup(online);
    await page.load();
    expect(await page.save(false)).toBe(true);
    if (change === 'device') data.device.dict[id] = { ...device };
    if (change === 'account') data.auth.uuid = 'other';
    if (change === 'epoch') data.sessionEpoch++;
    if (change === 'permission') device.config.canEditConsole = false;
    expect(await page.save()).toBe(false);
    expect(nav.navigateBack).not.toHaveBeenCalled();
    expect(consoles.save).toHaveBeenCalledOnce();
  });

  it('allows only the confirmed return while the router is still leaving the saved page', async () => {
    const { page, nav, consoles } = setup(online);
    await page.load();
    let finish!: () => void;
    nav.navigateBack.mockReturnValueOnce(new Promise<boolean>(resolve => { finish = () => resolve(true); }));
    const first = page.save();
    await vi.waitFor(() => expect(nav.navigateBack).toHaveBeenCalledOnce());
    expect(await page.canDeactivate(`/device/${id}`)).toBe(true);
    expect(await page.canDeactivate('/home')).toBe(false);
    expect(await page.save(false)).toBe(false);
    finish();
    expect(await first).toBe(true);
    expect(page.saving).toBe(false);
    expect(consoles.save).toHaveBeenCalledOnce();
  });

  it('does not let an old property sheet remove a widget from a newly loaded panel', async () => {
    const { page, contexts, consoles } = setup(online);
    await page.load();
    const widgetId = page.items[0].widgetId;
    await page.openWidget(widgetId);
    const old = contexts.get(id, widgetId)!;
    await page.load();
    const current = page.document;
    expect(await old.remove()).toBe(false);
    expect(page.document).toBe(current);
    expect(consoles.save).not.toHaveBeenCalled();
  });

  it('renders cached controls without sending, then accepts live control and sanitizes errors', async () => {
    const {page, state, port} = setup();
    await page.load();
    page.ionViewWillEnter();
    await Promise.resolve();
    page.setMode('preview');
    expect(page.loading).toBe(false);
    expect(page.message).toContain('上次');
    expect(page.document?.widgets[0].type).toBe('switch');
    const card = () => page.cards.get(page.items[0].widgetId)!;
    expect(card().disabled).toBe(true);
    const send = () => (page as any).sendPreview(cached.endpoints[0], true);
    await send();
    expect(port.sendCommand).not.toHaveBeenCalled();
    state.next(online);
    expect(card().disabled).toBe(false);
    port.sendCommand.mockRejectedValueOnce(new Error('DEVICE_ERROR raw internal details'));
    await send();
    expect(port.sendCommand).toHaveBeenCalledOnce();
    expect(card().error).toMatch(/连接/);
    expect(card().error).not.toContain('DEVICE_ERROR');
    port.sendCommand.mockRejectedValueOnce(new Error('DEVICE_V2_COMMAND_OUTCOME_UNKNOWN'));
    await send();
    expect(card().error).toContain('勿重复操作');
  });

  it('stops the spinner when capability synchronization stalls, then recovers on a live snapshot', async () => {
    vi.useFakeTimers();
    const {page,state,port} = setup(empty);
    await page.load();
    expect(port.readStoredSnapshot).toHaveBeenCalledWith(id);
    await vi.advanceTimersByTimeAsync(5500);
    expect(page.loading).toBe(false);
    expect(page.error).toContain('连接');
    state.next(online);
    expect(page.error).toBe('');
    expect(page.document?.widgets).toHaveLength(1);
  });

  it('bounds a stalled layout read and ignores a late document instead of seeding a zero-revision write', async () => {
    vi.useFakeTimers();
    const {page,consoles,source,device} = setup();
    let finish!: (value: typeof source) => void;
    consoles.get.mockReturnValueOnce(new Promise(resolve => {finish=resolve;}));
    const pending = page.load();
    await vi.advanceTimersByTimeAsync(5500);
    await pending;
    expect(page.loading).toBe(false);
    expect(page.error).toContain('布局');
    finish({...source,uiConfig:{panelMode:'custom'}});
    await Promise.resolve();
    expect(device.config).not.toHaveProperty('panelMode');
    expect(page.document).toBeUndefined();
    expect(await page.save(false)).toBe(false);
    expect(consoles.save).not.toHaveBeenCalled();
    await page.load();
    expect(page.document?.widgets).toHaveLength(1);
  });

  it('leaves the draft readable and blocks duplicate saves until a fresh read after a timeout', async () => {
    const {page,consoles} = setup(online);
    await page.load();
    const draft = page.document;
    consoles.save.mockRejectedValueOnce(new TimeoutError());
    expect(await page.save(false)).toBe(false);
    expect(page.saving).toBe(false);
    expect(page.document).toBe(draft);
    expect(page.error).toContain('确认');
    expect(page.editingAllowed).toBe(false);
    expect(await page.save(false)).toBe(false);
    expect(consoles.save).toHaveBeenCalledOnce();
    await page.load();
    expect(page.editingAllowed).toBe(true);
  });

  it('retires the draft, undo stack and delayed save when access is revoked', async () => {
    const {page,state,source,consoles,device,connection} = setup(online);
    await page.load();
    page.ionViewWillEnter();
    page.updateWidget({...page.document!.widgets[0],title:'测试'});
    expect(page.dirty).toBe(true);
    let finish!: (value:typeof source) => void;
    consoles.save.mockReturnValueOnce(new Promise(resolve => {finish=resolve;}));
    const pending = page.save(false);
    expect(page.saving).toBe(true);
    state.next(invalid);
    finish({...source,uiConfig:{panelMode:'custom'}});
    expect(await pending).toBe(false);
    expect(page.editingAllowed).toBe(false);
    expect(page.cards.size).toBe(0);
    expect(page.items).toHaveLength(0);
    expect(page.canUndo).toBe(false);
    expect(page.document).toBeUndefined();
    expect(device.config).toMatchObject({panelMode:'normal'});
    expect(connection.close).toHaveBeenCalled();
    expect(page.error).toContain('权限');
    expect(await page.canDeactivate()).toBe(true);
  });

  it('does not restore a revoked panel from an older load', async () => {
    const {page,state,consoles,source,device} = setup();
    let finish!: (value: typeof source) => void;
    consoles.get.mockReturnValueOnce(new Promise(resolve => {finish=resolve;}));
    const pending=page.load();
    state.next(invalid);
    await pending;
    finish(source);
    await Promise.resolve();
    expect(page.error).toContain('权限');
    expect(page.document).toBeUndefined();
    expect(device.config).not.toHaveProperty('panelMode');
  });

  it('does not restore the previous property draft on a rejected write after revocation', async () => {
    const {page, consoles} = setup(online);
    await page.load();
    consoles.save.mockRejectedValueOnce({httpStatus:403, code:'DEVICE_CONSOLE_EDIT_FORBIDDEN'});
    const edit = (page as any).saveWidgetChange(() => page.updateWidget({...page.document!.widgets[0], title:'临时'}));
    expect(await edit).toBe(false);
    expect(page.document).toBeUndefined();
    expect(page.cards.size).toBe(0);
    expect(page.error).toContain('权限');
    expect(page.saving).toBe(false);
    expect(consoles.save).toHaveBeenCalledOnce();
  });

  it('retires inline property and undo state on explicit invalidation without acquiring another connection', () => {
    const {page, device, port} = setup();
    page.embeddedSession = { device, document: { schemaVersion:1, columns:8, widgets:[] }, record:null, snapshot:online } as any;
    page.liveSnapshot = online;
    page.ngOnInit();
    expect(page.document).toBeDefined();
    page.openLibrary();
    page.liveSnapshot = invalid;
    page.ngOnChanges({liveSnapshot:{} as any});
    expect(page.document).toBeUndefined();
    expect(page.libraryOpen).toBe(false);
    expect(page.editingAllowed).toBe(false);
    expect(page.editBlockedReason).toContain('权限');
    expect(port.openConnection).not.toHaveBeenCalled();
  });
});
