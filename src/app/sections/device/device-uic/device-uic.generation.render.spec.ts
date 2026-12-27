import { HTTP_INTERCEPTORS, HttpBackend, HttpResponse, provideHttpClient, withInterceptorsFromDi } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { API } from '../../../configs/api.config';
import { getServiceRegion, setServiceRegion } from '../../../configs/service-region.config';
import { ServerInterceptor } from '../../../core/injectable/server.interceptor';
import { bindAuthSessionScope, captureAuthSessionScope } from '../../../core/services/auth-session-scope';
import { DEVICE_CONSOLE_HOST } from '../../../core/device-v2/console-host';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, provideRouter } from '@angular/router';
import { NavController, provideIonicAngular } from '@ionic/angular/standalone';
import { BehaviorSubject, of, Subject } from 'rxjs';
import { DeviceUicPage } from './device-uic.page';
import { OriginalLayoutApplyService, OriginalLayoutDraftError } from './original-layout-apply.service';
import { InterfaceGenerationService, type InterfaceGenerationOptions } from './interface-generation.service';
import { availableCredits } from './generation-credits.component';
import type { InterfaceTile } from './interface-draft';
import { readLegacyPanel } from '../../../core/device-v2/legacy-panel';
import { DataService } from '../../../core/services/data.service';
import { DeviceService } from '../../../core/services/device.service';
import { NoticeService } from '../../../core/services/notice.service';
import { DeviceUiPort, type DeviceUiSnapshot } from '../../../core/device-v2/device-ui.port';
import { DeviceV2EndpointKind as Kind, DeviceV2ValueType as Type } from '../../../core/protocol/device-v2/types';
import { DeviceV2PageLayoutService } from '../../../core/services/device-v2-page-layout.service';
import { DevicePanelService, type DevicePanelRecord } from '../../../core/services/device-panel.service';
import { DeviceConsoleService, installConsole, type DeviceConsole } from '../../../core/services/device-console.service';
import type { BlinkerDevice } from '../../../core/model/device.model';

describe('QA5 AI component generation original template ownership', () => {
  const snapshot: DeviceUiSnapshot = {
    manifestAccepted: true, manifestFingerprint: 'a'.repeat(64), manifestRevision: 1, stateRevision: 1, stateFresh: true,
    endpoints: [{ id: 1, key: 'power', role: 'property', valueType: 'boolean', readable: true, writable: true, notifies: true, value: false }],
  };
  function device(name = 'A'): BlinkerDevice {
    return { id: 'device-a', deviceName: 'device-a', config: { mode: 'bbp2', broker: 'test', customName: name,
      layouter: '{"dashboard":[]}' }, data: {}, storage: {}, subject: new Subject() };
  }
  beforeEach(() => vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: true }))));
  afterEach(() => { TestBed.resetTestingModule(); vi.unstubAllGlobals(); });

  async function mount(cloud = false, legacyRead?: () => Promise<DevicePanelRecord | null>, method = 'ai', signedIn = false) {
    const model = device(), data = { device: { dict: { 'device-a': model } }, userDataLoader: new BehaviorSubject(false),
      deviceDataLoader: new BehaviorSubject(true), authDataChanged: new Subject<void>(), authTokensRenewed: new Subject<void>(), sessionEpoch: 1,
      auth: { accessToken: 'fixture' } };
    model.cloudEnabled = cloud;
    if (signedIn) {
      Object.assign(data.auth, { uuid: 'credit-owner', refreshToken: 'fixture-renew', tokenType: 'bearer' });
      Object.assign(data, { isAuthCommitted: true, user: { id: 'credit-owner', phone: '13800005123', nickname: 'aily-demo7310',
        subscriptionPlan: { name: 'pro', status: 'active' }, entitlements: { 'ai.advanced_models': false } } });
      bindAuthSessionScope(data.auth as NonNullable<DataService['auth']>, captureAuthSessionScope(), () => true);
    }
    if (legacyRead) Object.assign(model.config, { mode: 'mqtt', showSwitch: true });
    const appActive = new BehaviorSubject(true), state = new BehaviorSubject(snapshot);
    const writes = { saveDeviceConfig: vi.fn(), saveCandidate: vi.fn(), save: vi.fn(), sendCommand: vi.fn() };
    let consoleRevision = 101;
    const consoleRecord = (): DeviceConsole => ({ logicalDeviceId: 'device-a', name: '测试', deviceType: 'WiFi',
      revision: consoleRevision, layout: null, uiConfig: {}, defaultMode: 'normal', availableModes: ['normal'],
      capabilities: { canRead: true, canCommand: true, commandEndpointKeys: null, canEditConsole: true, canManageSharing: true } });
    const consoles = { get: vi.fn(async () => consoleRecord()), save: writes.save };
    writes.save.mockImplementation(async (_id, change) => ({ ...consoleRecord(), revision: consoleRevision += 2,
      layout: change.layout ? { ...change.layout, revision: 1 } : null }));
    const nav = { navigateRoot: vi.fn(), navigateForward: vi.fn(), navigateBack: vi.fn() };
    const confirm = vi.fn().mockReturnValue(true);
    const prepare = vi.fn().mockResolvedValue({ replacing: true, confirm });
    const selectModern = vi.fn().mockResolvedValue(true);
    const calls: { options: InterfaceGenerationOptions; resolve: (result: { summary: string; tiles: InterfaceTile[]; warning?: string }) => void;
      reject: (error: unknown) => void }[] = [];
    const generate = vi.fn((_prompt: string, _tiles: InterfaceTile[], _style: string, options: InterfaceGenerationOptions) =>
      new Promise((resolve, reject) => calls.push({ options, resolve, reject })));
    await TestBed.configureTestingModule({ imports: [DeviceUicPage], providers: [
      provideRouter([]), provideIonicAngular({ animated: false }),
      { provide: ActivatedRoute, useValue: { snapshot: { paramMap: { get: () => 'device-a' }, data: { method } } } },
      provideHttpClient(withInterceptorsFromDi()), provideHttpClientTesting(),
      { provide: HTTP_INTERCEPTORS, multi: true, deps: [HttpBackend, NavController],
        useFactory: (backend: HttpBackend, navigation: NavController) =>
          new ServerInterceptor(backend, navigation, data as unknown as DataService) },
      { provide: DEVICE_CONSOLE_HOST, useValue: { authenticated: signedIn, sessionVersion: 1,
        activeChanges: appActive, sessionChanges: data.authDataChanged } },
      { provide: NavController, useValue: nav },
      { provide: OriginalLayoutApplyService, useValue: { prepare, selectModern } },
      { provide: DataService, useValue: data }, { provide: DeviceService, useValue: writes },
      { provide: NoticeService, useValue: { showToast: vi.fn() } },
      { provide: DeviceUiPort, useValue: { appActive, watchState: () => state, watchConnection: () => new BehaviorSubject('ready'),
        watchEvents: () => new Subject(), isBleDirect: () => false, sendCommand: writes.sendCommand,
        openConnection: () => ({ ready: Promise.resolve(), close: vi.fn() }) } },
      { provide: DeviceV2PageLayoutService, useValue: { get: vi.fn(async () => ({ revision: 2 })), saveCandidate: writes.saveCandidate } },
      { provide: InterfaceGenerationService, useValue: { generate } },
      { provide: DevicePanelService, useValue: { get: legacyRead || vi.fn(async () => null), save: writes.save,
        install: DevicePanelService.prototype.install } },
      { provide: DeviceConsoleService, useValue: consoles },
    ] }).compileComponents();
    const fixture = TestBed.createComponent(DeviceUicPage); fixture.detectChanges();
    await vi.waitFor(() => { fixture.detectChanges(); expect(fixture.componentInstance.sourceTiles).toHaveLength(1); });
    if (!legacyRead) await vi.waitFor(() => expect(fixture.componentInstance.loading).toBe(false));
    fixture.nativeElement.querySelector('.preview-section').scrollIntoView = vi.fn();
    const click = () => {
      fixture.detectChanges(); const button = fixture.nativeElement.querySelector('.generate-button') as HTMLButtonElement;
      expect(button.disabled).toBe(false); button.click(); fixture.detectChanges();
      return calls.at(-1)!;
    };
    const result = (summary = 'good') => ({ summary, tiles: [...fixture.componentInstance.sourceTiles] });
    const complete = async (call: typeof calls[number], summary = 'good') => {
      call.resolve(result(summary)); await Promise.resolve(); await Promise.resolve(); fixture.detectChanges();
    };
    return { fixture, page: fixture.componentInstance, data, appActive, state, calls, writes, generate, click, result, complete,
      consoles, consoleRecord, nav, prepare, confirm, selectModern, setConsoleRevision: (value: number) => { consoleRevision = value; } };
  }

  const credits = API.BASE_URL + '/api/v1/credits/me';
  it('shows live read-only samples in the old AI preview without changing controls, proposals or State', { timeout: 20000 }, async () => {
    const t = await mount();
    const samples = new Subject();
    const port = TestBed.inject(DeviceUiPort);
    const close = vi.fn(async () => undefined);
    port.openTelemetry = vi.fn(async () => ({
      subscribe: (next: any) => { const sub = samples.subscribe(next); return () => sub.unsubscribe(); }, close,
    })) as any;
    const temperature = { ...snapshot.endpoints[0], id: 2, key: 'temperature', writable: false,
      value: 23.5, valueType: 'number' as const, telemetryMinimumIntervalMs: 1000 };
    t.state.next({ ...snapshot, endpoints: [...snapshot.endpoints, temperature] });
    const dom: HTMLElement = t.fixture.nativeElement;
    dom.querySelectorAll<HTMLButtonElement>('.component-format button')[1].click();
    t.fixture.detectChanges();
    await vi.waitFor(() => expect(samples.observed).toBe(true));
    const studio = t.page.originalStudio!;
    const proposal = studio.entries;
    const tile = () => dom.querySelector('[data-key="temperature"] widget-number')?.textContent;
    expect(tile()).toContain('23.5');
    samples.next({ active: true, values: { temperature: 0, power: true } });
    t.fixture.detectChanges();
    expect(tile()).not.toContain('23.5');
    expect(tile()).toContain('0');
    expect(studio.entries).toBe(proposal);
    expect(studio.values.get('power')).toBe(false);
    expect(temperature.value).toBe(23.5);
    samples.next({ active: false, values: { temperature: 7 } });
    t.fixture.detectChanges();
    expect(tile()).toContain('23.5');
    expect(port.openTelemetry).toHaveBeenCalledTimes(1);
    expect(t.generate).not.toHaveBeenCalled();
    for (const write of Object.values(t.writes)) expect(write).not.toHaveBeenCalled();
  });

  it('builds the original preview from visible V2 capabilities without an old panel or a V2 apply path', async () => {
    const t = await mount();
    const dom = t.fixture.nativeElement as HTMLElement;
    const toggle = dom.querySelectorAll<HTMLButtonElement>('.component-format button');
    expect(toggle.length).toBe(2);
    t.data.device.dict['device-a'].config.hiddenEndpointKeys = ['hidden'];
    t.state.next({ ...snapshot, endpoints: [...snapshot.endpoints, { ...snapshot.endpoints[0], id: 2, key: 'hidden' }] });
    toggle[1].click();
    t.fixture.detectChanges();
    expect(t.page.originalStudio?.entries.map(e => e.widget.key)).toEqual(['power']);
    expect(dom.querySelector('.apply-bar')).toBeNull();
    expect(dom.querySelector('app-original-tile')).toBeTruthy();
    expect(t.page.canApply).toBe(false);
    await t.page.generate();
    await t.page.apply();
    expect(t.generate).not.toHaveBeenCalled();
    for (const write of Object.values(t.writes)) expect(write).not.toHaveBeenCalled();
    t.state.next({ ...snapshot, accessInvalidated: true });
    t.fixture.detectChanges();
    expect(dom.querySelector('app-original-tile')).toBeNull();
    toggle[0].click();
    t.fixture.detectChanges();
    expect(dom.querySelector('.apply-bar')).toBeTruthy();
  });

  it('previews the saved appearance and rechecks it at confirmation without granting edit access', async () => {
    const t = await mount(false, undefined, 'ai', true);
    const dom: HTMLElement = t.fixture.nativeElement;
    const skin = { headerStyle: 'dark', headerColor: 'transparent', background: { img: 'assets/img/bg/2.jpg', isFull: false } };
    const full = { ...skin, background: { img: 'https://example.invalid/greenhouse.jpg', isFull: true } };
    t.prepare.mockResolvedValueOnce({ replacing: true, skin, confirm: t.confirm });
    t.page.chooseOriginal(true);
    const img = () => dom.querySelector<HTMLImageElement>('.canvas.standalone.with-image .preview-background img');
    await vi.waitFor(() => { t.fixture.detectChanges(); expect(img()?.getAttribute('src')).toBe(skin.background.img); });
    expect(img()?.parentElement?.classList.contains('full')).toBe(false);
    t.prepare.mockResolvedValueOnce({ replacing: true, skin: full, confirm: t.confirm });
    await t.page.prepareOriginalApply();
    t.fixture.detectChanges();
    expect(img()?.getAttribute('src')).toBe(full.background.img);
    expect(img()?.getAttribute('referrerpolicy')).toBe('no-referrer');
    expect(img()?.parentElement?.classList.contains('full')).toBe(true);
    expect(t.page.originalStudio!.skin).toEqual(full);
    const reads = t.prepare.mock.calls.length;
    dom.querySelector<HTMLButtonElement>('.original-apply .cancel')!.click();
    t.fixture.detectChanges();
    expect(t.prepare).toHaveBeenCalledTimes(reads);
    expect(img()?.getAttribute('src')).toBe(full.background.img);
    t.state.next({ ...snapshot, fromCache: true });
    t.fixture.detectChanges();
    expect(img()?.parentElement?.classList.contains('offline')).toBe(true);
    t.state.next({ ...snapshot, accessInvalidated: true });
    t.fixture.detectChanges();
    expect(img()).toBeNull();
    expect(t.confirm).not.toHaveBeenCalled();
    expect(t.generate).not.toHaveBeenCalled();
    for (const write of Object.values(t.writes)) expect(write).not.toHaveBeenCalled();
  });

  it('refreshes the original background once on an owner rebind with an unchanged manifest', async () => {
    const t = await mount(false, undefined, 'ai', true);
    const old = t.data.device.dict['device-a'];
    old.tenantId = 'fixture-tenant';
    old.config.isShared = false;
    const skin = { headerStyle: 'dark', headerColor: 'transparent', background: { img: 'assets/img/bg/2.jpg', isFull: true } };
    t.prepare.mockResolvedValueOnce({ replacing: true, skin, confirm: t.confirm });
    t.page.chooseOriginal(true);
    await vi.waitFor(() => { t.fixture.detectChanges(); expect(t.page.originalStudio!.skin).toEqual(skin); });
    const updated = { ...skin, background: { ...skin.background, isFull: false } };
    t.prepare.mockResolvedValueOnce({ replacing: true, skin: updated, confirm: t.confirm });
    t.data.device.dict['device-a'] = { ...old };
    t.data.deviceDataLoader.next(true);
    await vi.waitFor(() => { t.fixture.detectChanges(); expect(t.page.originalStudio!.skin).toEqual(updated); });
    t.state.next({ ...snapshot });
    t.state.next({ ...snapshot });
    expect(t.prepare).toHaveBeenCalledTimes(2);
    expect(t.confirm).not.toHaveBeenCalled();
    expect(t.generate).not.toHaveBeenCalled();
  });

  it('resumes an approved account’s previous proposal after a pause but never its pending confirmation', async () => {
    const t = await mount(false, undefined, 'ai', true);
    t.page.chooseOriginal(true);
    t.fixture.detectChanges();
    const studio = t.page.originalStudio!;
    studio.prompt = '显示温室开关';
    studio.entries = studio.entries.map(entry => ({ index: -1, widget: { ...entry.widget, t0: '我的温室' } }));
    await t.page.prepareOriginalApply();
    expect(t.page.originalCheck?.application).toBeTruthy();
    t.appActive.next(false);
    t.fixture.detectChanges();
    expect(t.page.originalCheck).toBeUndefined();
    expect(studio.entries).toHaveLength(0);
    t.appActive.next(true);
    t.fixture.detectChanges();
    expect(studio.entries[0]?.widget['t0']).toBe('我的温室');
    expect(studio.prompt).toBe('显示温室开关');
    expect(studio.generated).toBe(true);
    expect(t.page.originalCheck).toBeUndefined();
    await t.page.confirmOriginalApply();
    expect(t.confirm).not.toHaveBeenCalled();
    t.page.ionViewDidLeave();
    t.fixture.detectChanges();
    expect(studio.entries).toHaveLength(0);
    expect(studio.prompt).toBe('');
    expect(t.generate).not.toHaveBeenCalled();
  });

  it.each(['pause', 'quick resume', 'leave'])('retires an original AI reply before the next render on %s', async reason => {
    const t = await mount(false, undefined, 'ai', true);
    t.page.chooseOriginal(true);
    t.fixture.detectChanges();
    const studio = t.page.originalStudio!;
    const first = studio.generate();
    const tiles = t.generate.mock.calls[0][1];
    t.calls[0].resolve({ summary: '', tiles: tiles.map(tile => ({ ...tile, title: '先前布局' })) });
    await first;
    t.fixture.detectChanges();
    const proposal = studio.entries;
    expect(proposal[0].widget['t0']).toBe('先前布局');

    const pending = studio.generate();
    const late = t.calls[1];
    const http = TestBed.inject(HttpTestingController);
    http.match(credits);
    if (reason === 'leave') t.page.ionViewDidLeave();
    else t.appActive.next(false);
    expect(late.options.signal?.aborted).toBe(true);
    http.expectNone(credits);
    // The transport may already have queued a response. No input updates
    // reach the studio before its promise completes in this sequence.
    if (reason === 'quick resume') t.appActive.next(true);
    late.resolve({ summary: '', tiles: tiles.map(tile => ({ ...tile, title: '迟到布局' })) });
    await pending;
    t.fixture.detectChanges();
    expect(t.confirm).not.toHaveBeenCalled();
    expect(t.generate).toHaveBeenCalledTimes(2);
    if (reason === 'leave') {
      expect(studio.entries).toHaveLength(0);
      return;
    }
    if (reason === 'pause') {
      expect(studio.entries).toHaveLength(0);
      t.appActive.next(true);
      t.fixture.detectChanges();
    }
    expect(studio.entries).toEqual(proposal);
    expect(studio.message).toContain('已停止等待');
    await t.page.prepareOriginalApply();
    await t.page.confirmOriginalApply();
    expect(t.confirm).toHaveBeenCalledExactlyOnceWith(proposal, t.page.originalEndpoints);
  });

  it('ignores a previous appearance read that completes after the owner leaves', async () => {
    const t = await mount(false, undefined, 'ai', true);
    let resolve!: (value: unknown) => void;
    t.prepare.mockReturnValueOnce(new Promise(done => { resolve = done; }));
    t.page.chooseOriginal(true);
    t.fixture.detectChanges();
    t.page.chooseOriginal(false);
    resolve({ skin: { headerStyle: 'dark', background: { img: 'assets/img/bg/2.jpg', isFull: false } } });
    await Promise.resolve();
    t.fixture.detectChanges();
    expect(t.fixture.nativeElement.querySelector('.preview-background')).toBeNull();
    expect(t.page.originalStudio?.skin.background.img).toBe('');
    expect(t.confirm).not.toHaveBeenCalled();
  });

  it('keeps the original proposal on format switch, cancel and failure, applying only on explicit confirmation', async () => {
    const t = await mount(false, undefined, 'ai', true);
    const dom: HTMLElement = t.fixture.nativeElement;
    const toggle = dom.querySelectorAll<HTMLButtonElement>('.component-format button');
    toggle[1].click(); t.fixture.detectChanges();
    const studio = t.page.originalStudio!;
    studio.entries = studio.entries.map(entry => ({ index: -1, widget: { ...entry.widget, t0: '我的灯' } }));
    const proposal = studio.entries;
    toggle[0].click(); t.fixture.detectChanges();
    toggle[1].click(); t.fixture.detectChanges();
    expect(t.page.originalStudio?.entries).toBe(proposal);
    const begin = async () => {
      dom.querySelector<HTMLButtonElement>('.original-apply .start')!.click();
      await vi.waitFor(() => { t.fixture.detectChanges(); expect(dom.querySelector('.original-apply .confirm')).toBeTruthy(); });
    };
    await begin();
    expect(t.confirm).not.toHaveBeenCalled();
    expect(dom.querySelector('.original-apply')?.textContent).toContain('保留背景');
    dom.querySelector<HTMLButtonElement>('.original-apply .cancel')!.click();
    t.fixture.detectChanges();
    expect(t.confirm).not.toHaveBeenCalled();
    t.confirm.mockReturnValueOnce(false);
    await begin();
    dom.querySelector<HTMLButtonElement>('.original-apply .confirm')!.click();
    t.fixture.detectChanges();
    expect(dom.querySelector('.original-apply')?.textContent).toContain('预览已保留');
    expect(t.page.originalStudio?.entries).toBe(proposal);
    expect(t.nav.navigateRoot).not.toHaveBeenCalled();
    await begin();
    await t.page.confirmOriginalApply();
    await t.page.confirmOriginalApply();
    expect(t.confirm).toHaveBeenCalledTimes(2);
    expect(t.confirm).toHaveBeenLastCalledWith(proposal, t.page.originalEndpoints);
    expect(t.nav.navigateRoot).toHaveBeenCalledExactlyOnceWith('/device/device-a');
    expect(t.generate).not.toHaveBeenCalled();
    for (const write of Object.values(t.writes)) expect(write).not.toHaveBeenCalled();
  });

  it.each(['reset', 'regenerate'])('retires the original save receipt on %s after navigation fails', async change => {
    const t = await mount(false, undefined, 'ai', true);
    const dom: HTMLElement = t.fixture.nativeElement;
    t.page.chooseOriginal(true);
    t.fixture.detectChanges();
    const studio = t.page.originalStudio!;
    const generate = async (title: string) => {
      const pending = studio.generate();
      const tiles = t.generate.mock.calls.at(-1)![1].map(tile => ({ ...tile, title }));
      t.calls.at(-1)!.resolve({ summary: '', tiles });
      await pending;
      t.fixture.detectChanges();
    };
    await generate('已保存的灯');
    const saved = studio.entries;
    if (change === 'reset') t.nav.navigateRoot.mockRejectedValueOnce(Error('navigation failed'));
    else t.nav.navigateRoot.mockResolvedValueOnce(false);
    await t.page.prepareOriginalApply();
    await t.page.confirmOriginalApply();
    t.fixture.detectChanges();
    const receipt = () => dom.querySelector('.original-apply')?.textContent;
    expect(receipt()).toContain('已在本机保存旧版 2.0 布局');
    t.state.next({ ...snapshot, endpoints: [{ ...snapshot.endpoints[0], value: true }] });
    t.fixture.detectChanges();
    expect(studio.entries).toBe(saved);
    expect(receipt()).toContain('已在本机保存旧版 2.0 布局');
    if (change === 'reset') {
      dom.querySelector<HTMLButtonElement>('app-original-ai-studio .heading button')!.click();
      t.fixture.detectChanges();
      expect(studio.generated).toBe(false);
    } else {
      await generate('新的灯');
      expect(studio.entries[0].widget['t0']).toBe('新的灯');
    }
    expect(studio.entries).not.toBe(saved);
    expect(receipt()).not.toContain('已在本机保存');
    expect(t.page.originalApplyMessage).toBe('');
    expect(t.confirm).toHaveBeenCalledOnce();
    expect(t.nav.navigateRoot).toHaveBeenCalledOnce();
    expect(t.generate).toHaveBeenCalledTimes(change === 'reset' ? 1 : 2);
  });

  it('previews the old board but never replaces it ahead of a pending custom panel read', async () => {
    const t = await mount(true, undefined, 'ai', true);
    const dom: HTMLElement = t.fixture.nativeElement;
    let finish!: (record: DeviceConsole) => void;
    t.consoles.get.mockReturnValueOnce(new Promise<DeviceConsole>(resolve => { finish = resolve; }));
    const pending = t.page.refreshCapabilities();
    t.page.chooseOriginal(true);
    t.fixture.detectChanges();
    const preview = t.page.originalStudio!.entries;
    expect(preview).toHaveLength(1);
    expect(dom.querySelector('.original-apply')?.textContent).toContain('正在读取设备面板');
    expect(dom.querySelector('.original-apply .start')).toBeNull();
    await t.page.prepareOriginalApply();
    await t.page.confirmOriginalApply();
    finish({ ...t.consoleRecord(), revision: 105, uiConfig: { panelMode: 'custom' } });
    await pending;
    t.fixture.detectChanges();
    expect(dom.querySelector('.original-apply')?.textContent).toContain('自定义 HTML');
    expect(t.page.originalStudio!.entries).toBe(preview);
    expect(t.page.canApplyOriginal).toBe(false);
    expect(t.confirm).not.toHaveBeenCalled();
    expect(t.nav.navigateRoot).not.toHaveBeenCalled();
  });

  it('keeps the last original AI result after generation and reread failures and requires fresh consent', async () => {
    const t = await mount(true, undefined, 'ai', true);
    const dom: HTMLElement = t.fixture.nativeElement;
    t.page.chooseOriginal(true);
    t.fixture.detectChanges();
    const studio = t.page.originalStudio!;
    const first = studio.generate();
    const tiles = t.generate.mock.calls[0][1].map(tile => ({ ...tile, title: '花房' }));
    t.calls[0].resolve({ summary: 'ok', tiles });
    await first;
    expect(studio.generated).toBe(true);
    const proposal = studio.entries;
    const retry = studio.generate();
    t.calls[1].reject({ code: 'NETWORK_ERROR' });
    await retry;
    expect(studio.message).toContain('上一次生成的布局');
    await t.page.prepareOriginalApply();
    expect(t.page.originalCheck?.application).toBeTruthy();

    // A second page installs a newer revision without sending a State event.
    t.setConsoleRevision(105);
    installConsole(t.data.device.dict['device-a'], t.consoleRecord());
    t.fixture.detectChanges();
    expect(dom.querySelector('.original-apply .confirm')).toBeNull();
    await t.page.confirmOriginalApply();
    expect(t.confirm).not.toHaveBeenCalled();
    const reread = async () => {
      dom.querySelector<HTMLButtonElement>('.original-apply .reread')!.click();
      await vi.waitFor(() => expect(t.page.loading).toBe(false));
      t.fixture.detectChanges();
      expect(studio.entries).toBe(proposal);
      expect(t.nav.navigateRoot).not.toHaveBeenCalled();
    };
    t.consoles.get.mockRejectedValueOnce(Error('offline'));
    await reread();
    expect(t.page.canApplyOriginal).toBe(false);
    await reread();
    expect(t.page.canApplyOriginal).toBe(true);
    await t.page.confirmOriginalApply();
    expect(t.confirm).not.toHaveBeenCalled();
    await t.page.prepareOriginalApply();
    await t.page.confirmOriginalApply();
    expect(t.confirm).toHaveBeenCalledExactlyOnceWith(proposal, t.page.originalEndpoints);
    expect(t.nav.navigateRoot).toHaveBeenCalledOnce();
    expect(t.generate).toHaveBeenCalledTimes(2);
    for (const write of Object.values(t.writes)) expect(write).not.toHaveBeenCalled();
  });

  it('warns about an incompatible old board without replacing it or losing the preview', async () => {
    const t = await mount(false, undefined, 'ai', true);
    const dom: HTMLElement = t.fixture.nativeElement;
    t.prepare.mockRejectedValue(new OriginalLayoutDraftError());
    t.page.chooseOriginal(true);
    await vi.waitFor(() => {
      t.fixture.detectChanges();
      expect(dom.querySelector('.original-apply')?.textContent).toContain('与同步的布局不匹配');
    });
    const preview = t.page.originalStudio!.entries;
    await t.page.prepareOriginalApply();
    t.fixture.detectChanges();
    expect(dom.querySelector('.original-apply')?.textContent).toContain('原稿和预览均已保留');
    expect(dom.querySelector('.original-apply .confirm')).toBeNull();
    expect(t.page.originalStudio?.entries).toBe(preview);
    await t.page.confirmOriginalApply();
    expect(t.confirm).not.toHaveBeenCalled();
    expect(t.nav.navigateRoot).not.toHaveBeenCalled();
    expect(t.generate).not.toHaveBeenCalled();
    for (const write of Object.values(t.writes)) expect(write).not.toHaveBeenCalled();
  });

  it('keeps another device’s names out of the local old-style preview', async () => {
    const t = await mount(false, undefined, 'ai', true);
    const model = t.data.device.dict['device-a'];
    const metadata = { logicalDeviceId: 'device-b', revision: 1, name: '设备',
      capabilities: [{ key: 'power', kind: Kind.Property, type: Type.Boolean, displayName: '书房台灯' }] };
    model.displayMetadata = metadata;
    t.state.next({ ...snapshot, endpoints: snapshot.endpoints.map(f => ({
      ...f, manifestKind: Kind.Property, manifestType: Type.Boolean,
    })) });
    t.page.chooseOriginal(true);
    t.fixture.detectChanges();
    const label = () => t.page.originalStudio!.entries[0].widget['t0'];
    expect(label()).toBe('电源开关');
    model.displayMetadata = { ...metadata, logicalDeviceId: 'device-a' };
    t.state.next({ ...t.state.value, stateRevision: 2 });
    t.fixture.detectChanges();
    expect(t.page.originalStudio!.capabilityNames).toEqual(metadata.capabilities);
    expect(label()).toBe('书房台灯');
    const preview = t.page.originalStudio!.entries;
    model.displayMetadata = { ...model.displayMetadata, capabilities: [...metadata.capabilities] };
    t.state.next({ ...t.state.value, stateRevision: 3 });
    t.fixture.detectChanges();
    expect(t.page.originalStudio!.entries).toBe(preview);
    expect(t.generate).not.toHaveBeenCalled();
    expect(t.confirm).not.toHaveBeenCalled();
  });

  it('restores only the saved appearance after cancel during the first slow layout check', async () => {
    const t = await mount(false, undefined, 'ai', true);
    const dom: HTMLElement = t.fixture.nativeElement;
    const background = (img: string) => ({ headerStyle: 'dark', headerColor: 'transparent', background: { img, isFull: true } });
    const skin = background('assets/img/bg/2.jpg');
    const stale = background('assets/img/bg/3.jpg');
    let finishAppearance!: (value: unknown) => void;
    let finishCheck!: (value: unknown) => void;
    t.prepare.mockReturnValueOnce(new Promise(resolve => { finishAppearance = resolve; }))
      .mockReturnValueOnce(new Promise(resolve => { finishCheck = resolve; }))
      .mockResolvedValueOnce({ replacing: true, skin, confirm: t.confirm });
    t.page.chooseOriginal(true);
    t.fixture.detectChanges();
    const proposal = t.page.originalStudio!.entries;
    dom.querySelector<HTMLButtonElement>('.original-apply .start')!.click();
    t.fixture.detectChanges();
    expect(t.prepare).toHaveBeenCalledTimes(2);
    expect(dom.querySelector('.original-apply')?.textContent).toContain('正在核对');
    dom.querySelector<HTMLButtonElement>('.original-apply .cancel')!.click();
    t.fixture.detectChanges();
    await Promise.resolve();
    finishCheck({ replacing: true, skin: stale, confirm: t.confirm });
    finishAppearance({ replacing: true, skin: stale, confirm: t.confirm });
    await Promise.resolve();
    t.fixture.detectChanges();
    expect(t.page.originalStudio!.skin).toEqual(skin);
    expect(dom.querySelector('.preview-background img')?.getAttribute('src')).toBe(skin.background.img);
    expect(t.page.originalStudio!.entries).toBe(proposal);
    expect(t.page.originalCheck).toBeUndefined();
    expect(dom.querySelector('.original-apply .confirm')).toBeNull();
    await t.page.confirmOriginalApply();
    expect(t.confirm).not.toHaveBeenCalled();
    expect(t.generate).not.toHaveBeenCalled();
    expect(t.nav.navigateRoot).not.toHaveBeenCalled();
    for (const write of Object.values(t.writes)) expect(write).not.toHaveBeenCalled();
  });

  it('does not show an old draft warning after cancelling the check', async () => {
    const t = await mount(false, undefined, 'ai', true);
    t.page.chooseOriginal(true);
    t.fixture.detectChanges();
    let fail!: (reason: unknown) => void;
    t.prepare.mockReturnValueOnce(new Promise((_resolve, reject) => { fail = reject; }));
    const check = t.page.prepareOriginalApply();
    t.page.cancelOriginalApply();
    fail(new OriginalLayoutDraftError());
    await check;
    expect(t.page.originalApplyMessage).toBe('');
    expect(t.page.originalCheck).toBeUndefined();
    expect(t.confirm).not.toHaveBeenCalled();
  });

  it('ignores a cancelled directory read and refuses approval after a capability change', async () => {
    const t = await mount(false, undefined, 'ai', true);
    t.page.chooseOriginal(true);
    t.fixture.detectChanges();
    let resolve!: (value: unknown) => void;
    t.prepare.mockReturnValueOnce(new Promise(done => { resolve = done; }));
    const pending = t.page.prepareOriginalApply();
    t.page.cancelOriginalApply();
    resolve({ replacing: true, confirm: t.confirm });
    await pending;
    expect(t.page.originalCheck).toBeUndefined();
    await t.page.prepareOriginalApply();
    expect(t.page.originalCheck?.application).toBeTruthy();
    t.state.next({ ...snapshot, manifestFingerprint: 'b'.repeat(64) });
    await t.page.confirmOriginalApply();
    expect(t.confirm).not.toHaveBeenCalled();
    expect(t.nav.navigateRoot).not.toHaveBeenCalled();
  });

  it('keeps original approval across readings but unlocks the preview after hiding and restoring components', async () => {
    const t = await mount(false, undefined, 'ai', true);
    const dom: HTMLElement = t.fixture.nativeElement;
    const model = t.data.device.dict['device-a'];
    const hide = (keys: string[]) => {
      model.config.hiddenEndpointKeys = keys;
      model.subject.next({ key: 'hiddenEndpointKeys', value: keys });
      t.fixture.detectChanges();
    };
    t.page.chooseOriginal(true);
    t.fixture.detectChanges();
    await t.page.prepareOriginalApply();
    t.state.next({ ...snapshot, stateRevision: 2, endpoints: [{ ...snapshot.endpoints[0], value: true }] });
    t.fixture.detectChanges();
    expect(dom.querySelector<HTMLButtonElement>('.original-apply .confirm')?.disabled).toBe(false);
    expect(dom.querySelector('app-original-ai-studio')?.hasAttribute('inert')).toBe(true);
    hide(['power']);
    expect(dom.querySelector('.original-apply')).toBeNull();
    hide([]);
    expect(dom.querySelector('app-original-ai-studio')?.hasAttribute('inert')).toBe(false);
    expect(dom.querySelector('.original-apply .confirm')).toBeNull();
    expect(dom.querySelector<HTMLButtonElement>('.original-apply .start')?.disabled).toBe(false);
    await t.page.confirmOriginalApply();
    expect(t.confirm).not.toHaveBeenCalled();
    expect(t.nav.navigateRoot).not.toHaveBeenCalled();
  });

  async function mixedOriginal() {
    const t = await mount(false, undefined, 'ai', true);
    const power = { ...snapshot.endpoints[0], manifestKind: Kind.Property, manifestType: Type.Boolean };
    const speed = { ...power, id: 2, key: 'speed', manifestType: Type.Float32, valueType: 'number' as const,
      minimum: 0, maximum: 100, step: 10, value: 30 };
    const level = { ...speed, id: 3, key: 'level', writable: false, unit: 'V', value: 15 };
    const update = () => t.state.next({ ...snapshot, endpoints: [power, speed, level] });
    update();
    t.page.chooseOriginal(true);
    t.fixture.detectChanges();
    const studio = t.page.originalStudio!;
    expect(studio.entries.map(row => row.widget.type)).toEqual(['btn', 'ran', 'num']);
    return { ...t, speed, level, update, studio };
  }

  it.each(['pending', 'ready', 'without State'])('checks the actual slider ticks before applying the old preview (%s)', async phase => {
    const t = await mixedOriginal();
    let finish!: (value: unknown) => void;
    if (phase === 'pending') t.prepare.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const approval = t.page.prepareOriginalApply();
    if (phase !== 'pending') await approval;
    expect(t.page.originalCheck).toBeDefined();
    // The manifest fingerprint and field identities stay unchanged. Even
    // mutable endpoints must not update the accepted preview retroactively.
    Object.assign(t.speed, { minimum: 200, maximum: 500, step: 50 });
    if (phase !== 'without State') {
      t.update();
      expect(t.page.originalCheck).toBeUndefined();
    }
    if (phase === 'pending') {
      finish({ replacing: true, confirm: t.confirm });
      await approval;
    }
    await t.page.confirmOriginalApply();
    expect(t.confirm).not.toHaveBeenCalled();
    expect(t.nav.navigateRoot).not.toHaveBeenCalled();
    await t.page.prepareOriginalApply();
    expect(t.page.originalCheck).toBeUndefined();
    t.update();
    t.fixture.detectChanges();
    expect(t.fixture.nativeElement.querySelector('app-original-ai-studio').hasAttribute('inert')).toBe(false);
    expect(t.studio.entries[1].widget).toMatchObject({ min: 200, max: 500, step: 50 });
    await t.page.prepareOriginalApply();
    const preview = t.studio.entries;
    t.speed.value = 350;
    t.level.value = 27;
    t.update();
    t.fixture.detectChanges();
    expect(t.studio.entries).toBe(preview);
    await t.page.confirmOriginalApply();
    expect(t.confirm).toHaveBeenCalledExactlyOnceWith(preview, t.page.originalEndpoints);
    expect(t.nav.navigateRoot).toHaveBeenCalledOnce();
    expect(t.generate).not.toHaveBeenCalled();
  });

  it.each(['renewal', 'permission'])('unlocks the original draft but never reuses approval after %s', async reason => {
    const t = await mixedOriginal();
    t.studio.prompt = '保留这份布局';
    t.studio.entries = t.studio.entries.map(row => ({ ...row, widget: { ...row.widget, t0: '表盘' } }));
    const proposal = t.studio.entries;
    await t.page.prepareOriginalApply();
    t.data.authDataChanged.next();
    expect(t.page.originalCheck?.application).toBeTruthy();
    if (reason === 'renewal') {
      t.data.auth = { ...t.data.auth, accessToken: 'renewed-fixture' };
      bindAuthSessionScope(t.data.auth as NonNullable<DataService['auth']>, captureAuthSessionScope(), () => true);
      Object.assign(t.data, { isAuthCommitted: false });
      t.data.authDataChanged.next();
      Object.assign(t.data, { isAuthCommitted: true });
      t.data.authTokensRenewed.next();
    } else {
      const device = t.data.device.dict['device-a'];
      device.config.canEditConsole = false;
      t.data.deviceDataLoader.next(true);
      device.config.canEditConsole = true;
      t.data.deviceDataLoader.next(true);
    }
    t.fixture.detectChanges();
    expect(t.page.originalCheck).toBeUndefined();
    expect(t.studio.entries).toEqual(proposal);
    expect(t.studio.prompt).toBe('保留这份布局');
    expect(t.fixture.nativeElement.querySelector('app-original-ai-studio').hasAttribute('inert')).toBe(false);
    await t.page.confirmOriginalApply();
    expect(t.confirm).not.toHaveBeenCalled();
    expect(t.generate).not.toHaveBeenCalled();
  });

  it('does not offer to apply an empty original proposal and recovers when the component limit is met', async () => {
    const t = await mount(false, undefined, 'ai', true);
    const dom: HTMLElement = t.fixture.nativeElement;
    const endpoints = Array.from({ length: 65 }, (_, i) => ({ ...snapshot.endpoints[0], id: i + 1, key: 'power' + i }));
    t.state.next({ ...snapshot, endpoints });
    t.page.chooseOriginal(true);
    t.fixture.detectChanges();
    expect(dom.querySelector('app-original-ai-studio')?.textContent).toContain('最多生成 64 个组件');
    expect(dom.querySelector('.original-apply .start')).toBeNull();
    // Entering the studio reads the existing appearance once. An empty
    // proposal cannot start a separate confirmation or write a draft.
    expect(t.prepare).toHaveBeenCalledOnce();
    await t.page.prepareOriginalApply();
    expect(t.page.originalCheck).toBeUndefined();
    expect(t.confirm).not.toHaveBeenCalled();
    t.state.next(snapshot);
    t.fixture.detectChanges();
    expect(dom.querySelector<HTMLButtonElement>('.original-apply .start')?.disabled).toBe(false);
    expect(t.prepare).toHaveBeenCalledOnce();
  });

  it.each([true, false])('selects the modern preference only after an accepted AI save (success %s)', async success => {
    const t = await mount(true, undefined, 'ai', true);
    await t.complete(t.click());
    if (!success) t.writes.save.mockRejectedValueOnce({ code: 'DEVICE_CONSOLE_CONFLICT' });
    await t.page.apply();
    expect(t.writes.save).toHaveBeenCalledOnce();
    expect(t.selectModern).toHaveBeenCalledTimes(success ? 1 : 0);
    expect(t.prepare).not.toHaveBeenCalled();
    expect(t.confirm).not.toHaveBeenCalled();
  });

  const snapshotOf = (available: unknown) => ({ status: 200,
    data: { available_micros: available, balance_micros: 8_000_000, reserved_micros: 1_000_000 } });

  it('preserves an in-flight preview but pauses new generation and refinement until login persistence settles', async () => {
    const t = await mount(false, undefined, 'ai', true);
    const http = TestBed.inject(HttpTestingController);
    const refine = vi.fn();
    Object.assign(TestBed.inject(InterfaceGenerationService), { refine });
    http.expectOne(credits).flush(snapshotOf(0));
    const call = t.click(), read = http.expectOne(credits);
    Object.assign(t.data, { isAuthCommitted: false });
    t.data.authDataChanged.next(); t.fixture.detectChanges();
    expect(read.cancelled).toBe(true);
    expect(call.options.signal?.aborted).toBe(false);
    await t.complete(call, '保留本次结果');
    t.page.adjustment = '保留微调';
    t.fixture.detectChanges();
    const dom: HTMLElement = t.fixture.nativeElement;
    const generate = dom.querySelector<HTMLButtonElement>('.generate-button')!;
    const adjust = dom.querySelector<HTMLButtonElement>('.apply-bar .apply-button')!;
    expect(adjust.textContent).toContain('AI 微调');
    expect(generate.disabled).toBe(true);
    expect(adjust.disabled).toBe(true);
    expect(dom.textContent).toContain('正在更新登录状态');
    await t.page.generate(); await t.page.generate(true);
    expect(t.page.summary).toBe('保留本次结果');
    expect(t.page.adjustment).toBe('保留微调');
    Object.assign(t.data, { isAuthCommitted: true });
    t.data.authTokensRenewed.next(); t.fixture.detectChanges();
    http.expectOne(credits).flush(snapshotOf(0));
    expect(generate.disabled).toBe(false);
    expect(adjust.disabled).toBe(false);
    expect(t.generate).toHaveBeenCalledOnce();
    expect(refine).not.toHaveBeenCalled();
    http.verify();
  });

  it('blocks a custom click before the renewal renders, and restores the button on rollback without submitting', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ script: '', styles: '' }) })));
    const t = await mount(false, undefined, 'custom', true);
    const http = TestBed.inject(HttpTestingController);
    http.expectOne(credits).flush(snapshotOf(0)); t.fixture.detectChanges();
    const button = t.fixture.nativeElement.querySelector('app-custom-panel-editor .generate-button') as HTMLButtonElement;
    expect(button.disabled).toBe(false);
    Object.assign(t.data, { isAuthCommitted: false });
    t.data.authDataChanged.next();
    button.click(); t.fixture.detectChanges();
    expect(button.disabled).toBe(true);
    expect(t.fixture.nativeElement.textContent).toContain('正在更新登录状态');
    expect(t.page.saving).toBe(false);
    Object.assign(t.data, { isAuthCommitted: true });
    t.data.authDataChanged.next(); t.fixture.detectChanges();
    expect(button.disabled).toBe(false);
    http.expectOne(credits).flush(snapshotOf(0));
    http.expectNone(API.INTERFACE_WORKFLOW);
    http.verify();
  });

  it('reads the signed-in balance without inferring a charge, and supersedes the pre-generation read', async () => {
    const t = await mount(false, undefined, 'ai', true);
    const http = TestBed.inject(HttpTestingController);
    const first = http.expectOne(credits);
    expect(first.request.method).toBe('GET');
    expect(first.request.headers.get('Authorization')).toBe('Bearer fixture');
    expect(first.request.headers.get('x-region')).toBe(getServiceRegion());
    first.flush(snapshotOf(1_234_567)); t.fixture.detectChanges();
    expect(t.fixture.nativeElement.textContent).toContain('1.234567');
    expect(t.fixture.nativeElement.querySelector('app-generation-credits').textContent).toContain('Pro');
    expect(t.fixture.nativeElement.querySelector('app-generation-credits').textContent).toContain('•••• 5123 · aily-…7310');
    expect(t.fixture.nativeElement.querySelector('app-generation-credits').textContent).not.toContain('aily-demo7310');
    expect(t.fixture.nativeElement.querySelector('app-generation-credits').textContent).not.toContain('13800005123');
    const call = t.click(), before = http.expectOne(credits);
    await t.complete(call);
    expect(before.cancelled).toBe(true);
    http.expectOne(credits).flush(snapshotOf(1)); t.fixture.detectChanges();
    expect(t.fixture.nativeElement.textContent).toContain('0.000001');
    expect(t.fixture.nativeElement.textContent).not.toContain('已扣');
    expect(t.page.canApply).toBe(true);
    http.verify();
  });

  it('refreshes only the visible balance on format switches and keeps the original proposal', async () => {
    const t = await mount(false, undefined, 'ai', true);
    const http = TestBed.inject(HttpTestingController);
    const dom: HTMLElement = t.fixture.nativeElement;
    const toggle = dom.querySelectorAll<HTMLButtonElement>('.component-format button');
    const select = (index: number) => { toggle[index].click(); t.fixture.detectChanges(); };
    const oldBalance = () => dom.querySelector('app-original-ai-studio app-generation-credits')?.textContent;
    const initial = http.expectOne(credits);
    select(1);
    expect(initial.cancelled).toBe(true);
    http.expectOne(credits).flush(snapshotOf(6_750_000)); t.fixture.detectChanges();
    expect(oldBalance()).toContain('6.75');
    const studio = t.page.originalStudio!;
    studio.prompt = '保留已有布局';
    studio.entries = studio.entries.map(row => ({ ...row, widget: { ...row.widget, t0: '旧版灯' } }));
    const proposal = studio.entries;
    select(0);
    expect(oldBalance()).toBeUndefined();
    http.expectOne(credits).flush(snapshotOf(6_750_000)); t.fixture.detectChanges();
    const call = t.click(), before = http.expectOne(credits);
    await t.complete(call);
    expect(before.cancelled).toBe(true);
    http.expectOne(credits).flush(snapshotOf(6_250_000)); t.fixture.detectChanges();
    select(1);
    expect(oldBalance()).toContain('正在查询');
    expect(oldBalance()).not.toContain('6.75');
    const stale = http.expectOne(credits);
    select(0);
    expect(stale.cancelled).toBe(true);
    const hidden = http.expectOne(credits);
    select(1);
    expect(hidden.cancelled).toBe(true);
    http.expectOne(credits).flush(snapshotOf(6_250_000)); t.fixture.detectChanges();
    select(1);
    expect(oldBalance()).toContain('6.25');
    expect(t.page.originalStudio?.entries).toBe(proposal);
    expect(studio.prompt).toBe('保留已有布局');
    expect(t.generate).toHaveBeenCalledOnce();
    expect(t.confirm).not.toHaveBeenCalled();
    http.verify();
  });

  it('does not let a balance failure refresh the login, hide the prompt or replay generation', async () => {
    const t = await mount(false, undefined, 'ai', true);
    const http = TestBed.inject(HttpTestingController);
    http.expectOne(credits).flush({}, { status: 401, statusText: 'Unauthorized' });
    t.fixture.detectChanges();
    http.expectNone(API.AUTH.REFRESH);
    expect(t.fixture.nativeElement.textContent).toContain('额度暂时查不到');
    const call = t.click();
    http.expectOne(credits).flush(snapshotOf(0));
    call.reject(new Error('failed'));
    await vi.waitFor(() => expect(t.page.generating).toBe(false));
    http.expectOne(credits).flush(snapshotOf(2_500_000)); t.fixture.detectChanges();
    expect(t.fixture.nativeElement.textContent).toContain('2.5');
    expect(t.calls).toHaveLength(1);
    http.verify();
  });

  it('keeps exact signed microcredits and rejects incomplete or unsafe snapshots', () => {
    expect(availableCredits(snapshotOf(0))).toBe('0');
    expect(availableCredits(snapshotOf(-500))).toBe('-0.0005');
    expect(availableCredits(snapshotOf(Number.MAX_SAFE_INTEGER))).toBe('9007199254.740991');
    for (const amount of [null, undefined, 0.2, false, Number.MAX_SAFE_INTEGER + 1, '0']) {
      expect(availableCredits(snapshotOf(amount))).toBeUndefined();
    }
    expect(availableCredits({ ...snapshotOf(10), status: 403 })).toBeUndefined();
    expect(availableCredits({ status: 200, data: { available_micros: 1 } })).toBeUndefined();
    expect(availableCredits({ status: 200, data: { ...snapshotOf(10).data, reserved_micros: 0.2 } })).toBeUndefined();
  });

  it('cancels on exit, reads again on return and removes a prior balance on logout', async () => {
    const t = await mount(false, undefined, 'ai', true);
    const http = TestBed.inject(HttpTestingController);
    const read = http.expectOne(credits);
    t.page.ionViewDidLeave(); t.fixture.detectChanges();
    expect(read.cancelled).toBe(true);
    t.page.ionViewWillEnter(); t.fixture.detectChanges();
    http.expectOne(credits).flush(snapshotOf(9_980_000)); t.fixture.detectChanges();
    expect(t.fixture.nativeElement.textContent).toContain('9.98');
    t.appActive.next(false); t.fixture.detectChanges();
    expect(t.fixture.nativeElement.textContent).not.toContain('9.98');
    t.appActive.next(true); t.fixture.detectChanges();
    const pending = http.expectOne(credits);
    t.data.sessionEpoch++;
    Object.assign(t.data, { auth: null });
    t.data.authDataChanged.next(); t.fixture.detectChanges();
    expect(pending.cancelled).toBe(true);
    expect(t.fixture.nativeElement.querySelector('app-generation-credits')).toBeNull();
    http.verify();
  });

  it('allows a manual retry after invalid data and refreshes on cancellation without sending again', async () => {
    const t = await mount(false, undefined, 'ai', true);
    const http = TestBed.inject(HttpTestingController);
    http.expectOne(credits).flush(snapshotOf('0')); t.fixture.detectChanges();
    const line = t.fixture.nativeElement.querySelector('app-generation-credits');
    expect(line.textContent).toContain('额度暂时查不到');
    line.querySelector('button').click(); t.fixture.detectChanges();
    http.expectOne(credits).flush(snapshotOf(0)); t.fixture.detectChanges();
    expect(line.textContent).toContain('0 Credits');
    t.click();
    const prior = http.expectOne(credits);
    t.page.cancelGeneration(); t.fixture.detectChanges();
    expect(prior.cancelled).toBe(true);
    http.expectOne(credits).flush(snapshotOf(200_000)); t.fixture.detectChanges();
    expect(line.textContent).toContain('0.2');
    expect(t.calls).toHaveLength(1);
    http.verify();
  });

  it('projects a live balance into the custom editor and updates it after a failed workflow', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ script: '', styles: '' }) })));
    const t = await mount(false, undefined, 'custom', true);
    const http = TestBed.inject(HttpTestingController);
    http.expectOne(credits).flush(snapshotOf(4_500_000)); t.fixture.detectChanges();
    const editor = t.fixture.nativeElement.querySelector('app-custom-panel-editor');
    expect(editor.querySelector('app-generation-credits').textContent).toContain('4.5');
    const button = editor.querySelector('.generate-button');
    expect(button.disabled).toBe(false);
    button.click(); t.fixture.detectChanges();
    const read = http.expectOne(credits);
    http.expectOne(API.INTERFACE_WORKFLOW).flush('{"type":"error","code":"INTERFACE_AI_ACCESS_DENIED"}\n');
    expect(read.cancelled).toBe(true);
    http.expectOne(credits).flush(snapshotOf(4_250_000)); t.fixture.detectChanges();
    expect(editor.querySelector('app-generation-credits').textContent).toContain('4.25');
    http.verify();
  });

  it('drops stale responses after a region change instead of showing another region’s credits', async () => {
    const t = await mount(false, undefined, 'ai', true);
    const http = TestBed.inject(HttpTestingController);
    const read = http.expectOne(credits);
    const stored = localStorage.getItem('service-region');
    try {
      setServiceRegion(getServiceRegion() === 'Global' ? 'China' : 'Global');
      read.flush(snapshotOf(6_543_210)); t.fixture.detectChanges();
      expect(t.fixture.nativeElement.textContent).not.toContain('6.54321');
      expect(t.fixture.nativeElement.querySelector('app-generation-credits')).toBeNull();
      http.verify();
    } finally {
      if (stored === null) localStorage.removeItem('service-region');
      else localStorage.setItem('service-region', stored);
    }
  });

  it('gives up a slow balance check without blocking generation', async () => {
    const t = await mount(false, undefined, 'ai', true);
    const http = TestBed.inject(HttpTestingController);
    http.expectOne(credits).flush(snapshotOf(1_000_000));
    t.fixture.detectChanges();
    vi.useFakeTimers();
    try {
      const call = t.click();
      const pending = http.expectOne(credits);
      vi.advanceTimersByTime(5001);
      t.fixture.detectChanges();
      expect(pending.cancelled).toBe(true);
      expect(t.fixture.nativeElement.textContent).toContain('额度暂时查不到');
      expect(t.page.generating).toBe(true);
      await t.complete(call);
      http.expectOne(credits).flush(snapshotOf(500_000));
      t.fixture.detectChanges();
      expect(t.page.canApply).toBe(true);
      http.verify();
    } finally { vi.useRealTimers(); }
  });

  it('avoids credit reads on the automatic layout', async () => {
    await mount(false, undefined, 'automatic', true);
    TestBed.inject(HttpTestingController).expectNone(credits);
  });

  it('waits for the MQTT panel before generating from local fields when there is no saved layout', async () => {
    let finish!: (record: null) => void;
    const get = vi.fn(() => new Promise<null>(resolve => { finish = resolve; }));
    const t = await mount(false, get);
    const button = t.fixture.nativeElement.querySelector('.generate-button') as HTMLButtonElement;
    expect(t.page.loading).toBe(true);
    button.click();
    expect(t.generate).not.toHaveBeenCalled();
    expect(button.disabled).toBe(true);
    await t.page.generate();
    expect(t.generate).not.toHaveBeenCalled();
    finish(null);
    await vi.waitFor(() => { t.fixture.detectChanges(); expect(button.disabled).toBe(false); });
    expect(t.page.loading).toBe(false);
    expect(t.generate).not.toHaveBeenCalled();
    await t.complete(t.click());
    expect(t.generate).toHaveBeenCalledOnce();
    expect(t.page.canApply).toBe(true);
    expect(get).toHaveBeenCalledOnce();
  });

  it('offers a read-only retry after a failed MQTT panel read, without losing the prompt', async () => {
    const get = vi.fn(async () => null).mockRejectedValueOnce(new Error('offline'));
    const t = await mount(false, get);
    await vi.waitFor(() => { t.fixture.detectChanges(); expect(t.page.loading).toBe(false); });
    t.page.prompt = '先放开关';
    const button = t.fixture.nativeElement.querySelector('.generate-button') as HTMLButtonElement;
    const read = t.fixture.nativeElement.querySelector('.generate-feedback button') as HTMLButtonElement;
    expect(read?.textContent?.trim()).toBe('重新读取');
    expect(button.disabled).toBe(true);
    read.click();
    await vi.waitFor(() => { t.fixture.detectChanges(); expect(button.disabled).toBe(false); });
    expect(t.generate).not.toHaveBeenCalled();
    expect(get).toHaveBeenCalledTimes(2);
    expect(t.page.prompt).toBe('先放开关');
    expect(t.page.error).toBe('');
    await t.complete(t.click());
    expect(t.page.canApply).toBe(true);
  });

  it('retires an MQTT draft when only the order of secondary readings changed', async () => {
    const next = device();
    Object.assign(next.config, { mode: 'mqtt', layouter: JSON.stringify({ dashboard: [
      { type: 'num', key: 'temperature' }, { type: 'num', key: 'humidity' }, { type: 'num', key: 'pressure' },
    ] }) });
    const record = (revision: number, extraKeys: string[]): DevicePanelRecord => {
      const { document, bindings } = readLegacyPanel(next);
      document.widgets = document.widgets.slice(0, 1);
      document.widgets[0].extraKeys = extraKeys;
      return { panelId: 'fixture', revision, createdAt: 0, updatedAt: 1,
        panel: { device: { protocol: 'mqtt', source: 'test', key: next.deviceName }, document, bindings, view: 'normal' } };
    };
    const get = vi.fn().mockResolvedValueOnce(record(6, ['humidity', 'pressure']))
      .mockResolvedValueOnce(record(7, ['pressure', 'humidity']));
    const t = await mount(false, get);
    await vi.waitFor(() => expect(t.page.loading).toBe(false));
    expect(t.page.sourceTiles[0].extras?.map(e => e.key)).toEqual(['humidity', 'pressure']);
    await t.complete(t.click());
    t.writes.save.mockRejectedValueOnce({ code: 'DEVICE_PANEL_CONFLICT' });
    await t.page.apply(); t.fixture.detectChanges();
    t.fixture.nativeElement.querySelector('.generate-feedback button').click();
    await vi.waitFor(() => { t.fixture.detectChanges(); expect(t.page.loading).toBe(false); });
    expect(t.page.sourceTiles[0].extras?.map(e => e.key)).toEqual(['pressure', 'humidity']);
    expect(t.page.error).toContain('组件已变化');
    expect(t.page.canApply).toBe(false);
    expect(t.writes.save).toHaveBeenCalledOnce();
  });

  it.each([false, true])('rechecks MQTT bindings after a conflict before applying the draft (changed: %s)', async changed => {
    const get = vi.fn(async (): Promise<DevicePanelRecord | null> => null);
    const t = await mount(false, get);
    await vi.waitFor(() => expect(t.page.loading).toBe(false));
    await t.complete(t.click());
    t.writes.save.mockRejectedValueOnce({ code: 'DEVICE_PANEL_CONFLICT' });
    await t.page.apply(); t.fixture.detectChanges();
    expect(t.page.canApply).toBe(false);
    const next = device();
    Object.assign(next.config, { mode: 'mqtt', showSwitch: true });
    if (changed) next.config.layouter = JSON.stringify({ dashboard: [{ type: 'btn', key: 'fan', mode: 1 }] });
    const { document, bindings } = readLegacyPanel(next);
    // JSONB may return the exact same bindings in a different property order.
    for (const binding of Object.values(bindings)) {
      binding.source = Object.fromEntries(Object.entries(binding.source).reverse());
    }
    get.mockResolvedValueOnce({ panelId: 'fixture', revision: 7, createdAt: 0, updatedAt: 1,
      panel: { device: { protocol: 'mqtt', source: 'test', key: next.deviceName }, document, bindings, view: 'normal' } });
    t.fixture.nativeElement.querySelector('.generate-feedback button').click();
    await vi.waitFor(() => { t.fixture.detectChanges(); expect(t.page.loading).toBe(false); });
    expect(t.page.customRecord?.revision).toBe(7);
    expect(t.page.generated).toBe(!changed);
    expect(t.page.canApply).toBe(!changed);
    expect(t.page.summary).toBe(changed ? '' : 'good');
    if (changed) {
      expect(t.page.error).toContain('组件已变化');
      expect(t.page.tiles[0].key).toBe('fan');
    }
    expect(t.generate).toHaveBeenCalledOnce();
    expect(t.writes.save).toHaveBeenCalledOnce();
  });

  it('ignores a departed MQTT read and gets a fresh layout on cached re-entry without generating', async () => {
    let rejectOld!: (reason: Error) => void;
    const get = vi.fn(async () => null).mockImplementationOnce(() => new Promise<null>((_, reject) => { rejectOld = reject; }));
    const t = await mount(false, get);
    t.page.ionViewDidLeave();
    t.page.ionViewWillEnter();
    await vi.waitFor(() => { t.fixture.detectChanges(); expect(get).toHaveBeenCalledTimes(2); expect(t.page.loading).toBe(false); });
    rejectOld(new Error('old failure'));
    await Promise.resolve(); t.fixture.detectChanges();
    expect(t.page.error).toBe('');
    expect(t.generate).not.toHaveBeenCalled();
    await t.complete(t.click());
    expect(t.page.canApply).toBe(true);
  });

  it.each(['DEVICE_CONSOLE_CONFLICT', 'NETWORK_ERROR'])('keeps an explicit read after %s and a new draft', async code => {
    const t = await mount(true);
    await t.complete(t.click());
    t.writes.save.mockRejectedValueOnce({ code, ...(code === 'NETWORK_ERROR' ? { httpStatus: 0 } : {}) });
    await t.page.apply();
    await t.complete(t.click(), 'new');
    expect(t.page.canApply).toBe(false);
    const read = t.fixture.nativeElement.querySelector('.generate-feedback button') as HTMLButtonElement;
    expect(read?.textContent?.trim()).toBe('重新读取');
    t.setConsoleRevision(107);
    read.click();
    await vi.waitFor(() => expect(t.page.canApply).toBe(true));
    expect(t.page.consoleRevision).toBe(107);
    expect(t.page.summary).toBe('new');
    expect(t.generate).toHaveBeenCalledTimes(2);
    expect(t.writes.save).toHaveBeenCalledOnce();
  });

  it('retains a read action when AI succeeds after a failed V2 layout read', async () => {
    const t = await mount(true);
    t.consoles.get.mockRejectedValueOnce(new Error('offline'));
    await t.page.refreshCapabilities();
    await t.complete(t.click());
    expect(t.page.canApply).toBe(false);
    const read = t.fixture.nativeElement.querySelector('.generate-feedback button') as HTMLButtonElement;
    expect(read?.textContent?.trim()).toBe('重新读取');
    read.click();
    await vi.waitFor(() => expect(t.page.canApply).toBe(true));
    expect(t.generate).toHaveBeenCalledOnce();
    expect(t.writes.save).not.toHaveBeenCalled();
  });

  it.each(['INTERFACE_AI_RATE_LIMIT', 'INTERFACE_AI_UNAVAILABLE', 'INTERFACE_AI_OUTPUT_TOO_LARGE'])(
    'warns about previous model calls for streamed %s and does not replay generation', async code => {
      const t = await mount(true);
      await t.complete(t.click());
      const body = [{ type: 'stage', stage: 'generate', round: 1 }, { type: 'error', code }].map(e => JSON.stringify(e)).join('\n') + '\n';
      const post = vi.fn(() => of(new HttpResponse({ body })));
      const service = new InterfaceGenerationService({ post } as never);
      t.generate.mockImplementationOnce((prompt, tiles, _, options) => service.generate(prompt, tiles, 'natural', options));
      t.click();
      await vi.waitFor(() => { t.fixture.detectChanges(); expect(t.page.generating).toBe(false); });
      const alert = t.fixture.nativeElement.querySelector('.generate-feedback[role="alert"]');
      expect(alert.textContent).toContain('消耗额度');
      expect(alert.textContent).not.toMatch(/请稍后再试|简化需求后重试|INTERFACE_AI_/);
      expect(t.page.summary).toBe('good');
      expect(t.page.canApply).toBe(true);
      expect(post).toHaveBeenCalledOnce();
      expect(t.generate).toHaveBeenCalledTimes(2);
    });

  it.each(['complete', 'error'])('cancels on background, ignores late %s and keeps the last good draft without restarting', async outcome => {
    const t = await mount(); await t.complete(t.click()); const good = t.page.tiles;
    const call = t.click(); call.options.onPreview?.({ summary: 'partial', tiles: [] });
    t.appActive.next(false); t.fixture.detectChanges();
    expect(call.options.signal?.aborted).toBe(true); expect(t.page.generating).toBe(false);
    expect(t.page.tiles).toEqual(good); expect(t.page.canApply).toBe(false);
    call.options.onProgress?.('late'); call.options.onPreview?.({ summary: 'late', tiles: [] });
    if (outcome === 'complete') await t.complete(call, 'late');
    else { call.reject(new Error('late-error')); await Promise.resolve(); await Promise.resolve(); t.fixture.detectChanges(); }
    t.appActive.next(true); t.fixture.detectChanges();
    expect(t.page.tiles).toEqual(good); expect(t.page.summary).toBe('good'); expect(t.generate).toHaveBeenCalledTimes(2);
    expect(t.writes.save).not.toHaveBeenCalled(); expect(t.writes.sendCommand).not.toHaveBeenCalled();
  });

  it('retires the old account before restored inventory and rejects its same-manifest late result', async () => {
    const t = await mount(), call = t.click();
    t.data.sessionEpoch++; t.data.userDataLoader.next(false); t.fixture.detectChanges();
    expect(call.options.signal?.aborted).toBe(true);
    call.options.onPreview?.({ summary: 'private-old', tiles: [] }); await t.complete(call, 'private-old');
    expect(t.page.summary).not.toBe('private-old'); expect(t.page.generated).toBe(false);
    expect(t.generate).toHaveBeenCalledOnce(); expect(t.writes.save).not.toHaveBeenCalled();
  });

  it('does not cancel on a loader notification with unchanged account/device/manifest', async () => {
    const t = await mount(), call = t.click(); t.data.userDataLoader.next(false); t.fixture.detectChanges();
    expect(call.options.signal?.aborted).toBe(false); await t.complete(call);
    expect(t.page.generated).toBe(true); expect(t.generate).toHaveBeenCalledOnce();
  });

  it('does not start another request when cached navigation returns after cancellation', async () => {
    const t = await mount(), call = t.click(); t.page.ionViewDidLeave();
    call.options.onPreview?.({ summary: 'late', tiles: [] }); await t.complete(call, 'late');
    t.page.ionViewWillEnter(); await Promise.resolve(); t.fixture.detectChanges();
    expect(t.generate).toHaveBeenCalledOnce(); expect(t.page.summary).not.toBe('late');
    expect(t.writes.saveCandidate).not.toHaveBeenCalled();
  });

  it('leaves a stalled generation from the header and restores the previous preview without resending', async () => {
    const t = await mount();
    t.page.prompt = '布局要求';
    await t.complete(t.click());
    const good = t.page.tiles;
    t.page.adjustment = '保留微调要求';
    const call = t.click();
    call.options.onPreview?.({ summary: 'partial', tiles: [] });
    t.fixture.detectChanges();
    expect(t.fixture.nativeElement.querySelector('ion-back-button').disabled).not.toBe(true);
    t.page.ionViewDidLeave();
    expect(call.options.signal?.aborted).toBe(true);
    t.page.ionViewWillEnter();
    await t.complete(call, 'late');
    expect(t.page.tiles).toEqual(good);
    expect(t.page.prompt).toBe('布局要求');
    expect(t.page.adjustment).toBe('保留微调要求');
    expect(t.generate).toHaveBeenCalledTimes(2);
  });

  it('drops both instructions, streaming state and the old device when a session changes before inventory', async () => {
    const t = await mount();
    t.page.prompt = '旧会话要求';
    await t.complete(t.click(), '旧会话结果');
    t.page.adjustment = '旧会话微调';
    const call = t.click();
    call.options.onProgress?.('旧会话进度');
    call.options.onPreview?.(t.result('旧会话预览'));
    t.data.sessionEpoch++;
    t.data.authDataChanged.next();
    t.fixture.detectChanges();
    expect(call.options.signal?.aborted).toBe(true);
    expect(t.page.device).toBeUndefined();
    expect(t.page.prompt).toBe('');
    expect(t.page.adjustment).toBe('');
    expect(t.page.progressMessage).toBe('');
    expect(t.page.previewCount).toBe(0);
    await t.complete(call, '迟到的旧会话结果');
    t.data.device.dict['device-a'] = device('B');
    t.data.deviceDataLoader.next(true);
    await vi.waitFor(() => { t.fixture.detectChanges(); expect(t.page.device?.config.customName).toBe('B'); });
    expect(t.page.generated).toBe(false);
    expect(t.page.summary).toBe('');
    expect(t.generate).toHaveBeenCalledTimes(2);
    expect(t.fixture.nativeElement.querySelector('#interface-prompt').value).toBe('');
  });

  it('keeps the completed preview through a normal owner inventory refresh and still rechecks revision', async () => {
    const t = await mount(true);
    const old = t.data.device.dict['device-a'];
    old.tenantId = 'fixture-tenant';
    old.config.isShared = false;
    t.page.prompt = '保留我的输入';
    await t.complete(t.click());
    t.page.adjustment = '继续调整';
    t.setConsoleRevision(105);
    t.data.device.dict['device-a'] = { ...old };
    t.data.deviceDataLoader.next(true);
    expect(t.page.canApply).toBe(false);
    await vi.waitFor(() => { t.fixture.detectChanges(); expect(t.page.canApply).toBe(true); });
    expect(t.page.prompt).toBe('保留我的输入');
    expect(t.page.adjustment).toBe('继续调整');
    expect(t.page.summary).toBe('good');
    expect(t.page.consoleRevision).toBe(105);
    expect(t.generate).toHaveBeenCalledOnce();
    expect(t.writes.save).not.toHaveBeenCalled();
  });

  it('keeps the last draft when the session is no longer authenticated and starts no additional generation', async () => {
    const t = await mount();
    await t.complete(t.click());
    t.data.auth.accessToken = '';
    t.page.prompt = '保留我的输入';
    t.click();
    expect(t.page.error).toContain('登录');
    expect(t.page.generated).toBe(true);
    expect(t.page.prompt).toBe('保留我的输入');
    expect(t.generate).toHaveBeenCalledOnce();
    expect(t.page.canApply).toBe(false);
    await t.page.apply();
    expect(t.writes.saveCandidate).not.toHaveBeenCalled();
  });

  it('allows an authenticated member with console editing permission to generate a component draft', async () => {
    const t = await mount();
    Object.assign(t.page.device!.config, { isShared: true, canEditConsole: true });
    await t.complete(t.click());
    expect(t.page.generated).toBe(true);
    expect(t.generate).toHaveBeenCalledOnce();
  });

  it('shows a brief network notice and never displays diagnostic details from a workflow warning', async () => {
    const t = await mount();
    const call = t.click();
    call.resolve({ ...t.result(), warning: 'INTERFACE_AI_UPSTREAM_502 unrelated diagnostic' });
    await vi.waitFor(() => { t.fixture.detectChanges(); expect(t.page.generated).toBe(true); });
    expect(t.fixture.nativeElement.querySelector('.generation-summary').textContent).not.toContain('INTERFACE_AI');
    t.page.prompt = '保留的生成要求';
    const next = t.click();
    next.reject({ httpStatus: 0, code: 'NETWORK_ERROR', message: 'internal-only' });
    await vi.waitFor(() => { t.fixture.detectChanges(); expect(t.page.generating).toBe(false); });
    expect(t.page.error).toContain('网络');
    expect(t.page.error).toContain('保留');
    expect(t.page.prompt).toBe('保留的生成要求');
    expect(t.fixture.nativeElement.textContent).not.toMatch(/NETWORK_ERROR|internal-only|INTERFACE_AI/);
    expect(t.page.generated).toBe(true);
  });

  it('blocks another AI write after a lost reply until a fresh layout is read, while retaining the draft', async () => {
    const t = await mount(true);
    await t.complete(t.click());
    const good = t.page.tiles;
    t.writes.save.mockRejectedValueOnce({ httpStatus: 0, code: 'NETWORK_ERROR' });
    await t.page.apply();
    t.fixture.detectChanges();
    expect(t.page.canDeactivate()).toBe(true);
    expect(t.page.error).toContain('尚未确认');
    expect(t.page.canApply).toBe(false);
    await t.page.apply();
    expect(t.writes.save).toHaveBeenCalledOnce();
    expect(t.page.tiles).toBe(good);
    expect(t.nav.navigateRoot).not.toHaveBeenCalled();
    t.setConsoleRevision(105);
    t.fixture.nativeElement.querySelector('.generate-feedback button').click();
    await vi.waitFor(() => expect(t.page.canApply).toBe(true));
    expect(t.page.consoleRevision).toBe(105);
    expect(t.page.tiles).toBe(good);
    expect(t.writes.save).toHaveBeenCalledOnce();
  });

  it('never switches configuration when a previous session layout save completes late', async () => {
    const t = await mount();
    await t.complete(t.click());
    let finish!: (result: { revision: number }) => void;
    t.writes.saveCandidate.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const pending = t.page.apply();
    t.data.sessionEpoch++;
    t.data.device.dict['device-a'] = device('B');
    t.data.userDataLoader.next(true);
    finish({ revision: 12 });
    await pending;
    expect(t.writes.saveDeviceConfig).not.toHaveBeenCalled();
    expect(t.nav.navigateRoot).not.toHaveBeenCalled();
  });

  it('restores the last confirmed preview on manual cancellation and closes both stream callbacks on failure', async () => {
    const t = await mount(true);
    await t.complete(t.click(), '已生成的预览');
    const good = t.page.tiles;
    t.page.adjustment = '改成两列';
    const next = t.click();
    next.options.onProgress?.('排版中');
    next.options.onPreview?.({ summary: '', tiles: [] });
    t.fixture.detectChanges();
    t.fixture.nativeElement.querySelector('.preview-loading button').click();
    t.fixture.detectChanges();
    expect(next.options.signal?.aborted).toBe(true);
    expect(t.fixture.nativeElement.textContent).toContain('仍可能消耗额度');
    expect(t.page.adjustment).toBe('改成两列');
    await t.complete(next, '迟到的结果');
    expect(t.page.tiles).toEqual(good);
    expect(t.page.summary).toBe('已生成的预览');
    expect(t.page.canApply).toBe(true);
    const retry = t.click();
    expect(t.fixture.nativeElement.textContent).not.toContain('仍可能消耗额度');
    retry.options.onPreview?.(t.result());
    retry.reject({ code: 'NETWORK_ERROR' });
    await vi.waitFor(() => expect(t.page.generating).toBe(false));
    retry.options.onProgress?.('迟到的进度');
    retry.options.onPreview?.({ summary: '', tiles: [] });
    expect(t.page.error).toContain('上一次预览已保留');
    expect(t.page.progressMessage).toBe('');
    expect(t.page.previewCount).toBe(0);
    expect(t.page.tiles).toEqual(good);
    expect(t.page.canApply).toBe(true);
    expect(t.generate).toHaveBeenCalledTimes(3);
    expect(t.writes.save).not.toHaveBeenCalled();
  });

  it.each(['hidden', 'permission', 'access', 'disabled', 'reenter', 'resume', 'other account', 'readings'])(
    'rechecks the owning visit and permissions before installing an AI save after %s', async change => {
      const t = await mount(true, undefined, 'ai', true);
      const model = t.data.device.dict['device-a'];
      if (change === 'permission') model.config.isShared = true;
      await t.complete(t.click());
      let finish!: (record: DeviceConsole) => void;
      t.writes.save.mockReturnValueOnce(new Promise<DeviceConsole>(resolve => { finish = resolve; }));
      const saving = t.page.apply();
      expect(t.page.saving).toBe(true);
      const submitted = t.writes.save.mock.calls[0][1].layout;
      if (change === 'hidden') {
        model.config.hiddenEndpointKeys = ['power'];
        model.subject.next({ key: 'hiddenEndpointKeys', value: ['power'] });
      } else if (change === 'permission') {
        model.config.canEditConsole = false;
        t.data.deviceDataLoader.next(true);
      } else if (change === 'access') {
        t.state.next({ ...snapshot, accessInvalidated: true });
        t.state.next(snapshot);
      } else if (change === 'disabled') {
        model.config.disabled = true; // No State event between invalidation and the reply.
      } else if (change === 'reenter') {
        t.page.ionViewDidLeave();
        t.page.ionViewWillEnter();
      } else if (change === 'resume') {
        t.appActive.next(false);
        t.appActive.next(true);
      } else if (change === 'other account') {
        Object.assign(t.data.auth, { uuid: 'another' });
      } else {
        t.state.next({ ...snapshot, stateRevision: 2, endpoints: [{ ...snapshot.endpoints[0], value: true }] });
      }
      await t.page.apply();
      expect(t.writes.save).toHaveBeenCalledOnce();
      finish({ ...t.consoleRecord(), revision: 103, layout: { ...submitted, revision: 1 },
        uiConfig: { panelMode: 'normal' } });
      await saving;
      t.fixture.detectChanges();
      expect(t.page.saving).toBe(false);
      expect(t.writes.save).toHaveBeenCalledOnce();
      expect(t.generate).toHaveBeenCalledOnce();
      expect(t.writes.sendCommand).not.toHaveBeenCalled();
      if (change === 'readings') {
        expect(t.page.consoleRevision).toBe(103);
        expect(t.selectModern).toHaveBeenCalledOnce();
        expect(t.nav.navigateRoot).toHaveBeenCalledOnce();
        return;
      }
      expect(t.selectModern).not.toHaveBeenCalled();
      expect(t.nav.navigateRoot).not.toHaveBeenCalled();
      expect(t.page.canApply).toBe(false);
      expect(t.page.consoleRefreshRequired).toBe(true);
      expect(t.page.error).toContain('重新读取确认');
      if (change === 'hidden') expect(model.config.hiddenEndpointKeys).toEqual(['power']);
      if (change === 'permission') expect(model.config.canEditConsole).toBe(false);
      if (change === 'reenter' || change === 'resume') {
        expect(t.page.generated).toBe(true);
        t.setConsoleRevision(105);
        await t.page.refreshCapabilities();
        expect(t.page.canApply).toBe(true);
        expect(t.page.consoleRevision).toBe(105);
        expect(t.writes.save).toHaveBeenCalledOnce();
      }
    });

  it('refuses a save reply for another manifest before changing the editor or switching themes', async () => {
    const t = await mount(true, undefined, 'ai', true);
    await t.complete(t.click());
    t.writes.save.mockImplementationOnce(async (_id, change) => ({ ...t.consoleRecord(), revision: 103,
      layout: { ...change.layout, manifestFingerprint: 'b'.repeat(64) }, uiConfig: { hiddenEndpointKeys: ['power'] } }));
    await t.page.apply();
    expect(t.page.generated).toBe(true);
    expect(t.page.canApply).toBe(false);
    expect(t.page.consoleRefreshRequired).toBe(true);
    expect(t.data.device.dict['device-a'].config.hiddenEndpointKeys).toEqual([]);
    expect(t.nav.navigateRoot).not.toHaveBeenCalled();
    expect(t.selectModern).not.toHaveBeenCalled();
  });

  it.each(['rejected', 'cancelled'])('keeps the save receipt when navigation is %s', async outcome => {
    const t = await mount(true);
    await t.complete(t.click());
    if (outcome === 'rejected') t.nav.navigateRoot.mockRejectedValueOnce(new Error('navigation'));
    else t.nav.navigateRoot.mockResolvedValueOnce(false);
    await t.page.apply();
    t.fixture.detectChanges();
    expect(t.writes.save).toHaveBeenCalledOnce();
    expect(t.page.consoleRevision).toBe(103);
    expect(t.page.saving).toBe(false);
    expect(t.page.error).toBe('');
    expect(t.fixture.nativeElement.textContent).toContain('无需再次保存');
  });

  it('opens the saved AI panel even when the success toast fails', async () => {
    const t = await mount(true);
    await t.complete(t.click());
    vi.mocked(TestBed.inject(NoticeService).showToast).mockRejectedValueOnce(new Error('toast'));
    await t.page.apply();
    expect(t.writes.save).toHaveBeenCalledOnce();
    expect(t.nav.navigateRoot).toHaveBeenCalledExactlyOnceWith('/device/device-a');
    expect(t.page.error).toBe('');
  });

  it('Cloud AI adopts through one Console write with aggregate CAS and its actual returned version', async () => {
    const t = await mount(true); await t.complete(t.click());
    const apply = [...t.fixture.nativeElement.querySelectorAll('button.apply-button')].find((button: any) => button.textContent.includes('应用这个界面')) as HTMLButtonElement;
    expect(apply.disabled).toBe(false); apply.click();
    await vi.waitFor(() => expect(t.page.saving).toBe(false));
    expect(t.writes.save).toHaveBeenCalledExactlyOnceWith('device-a', expect.objectContaining({
      layout: expect.objectContaining({ revision: 1 }), uiConfig: { panelMode: 'normal' } }), 101);
    expect(t.page.consoleRevision).toBe(103); expect(t.nav.navigateRoot).toHaveBeenCalledExactlyOnceWith('/device/device-a');
    expect(t.consoles.get).toHaveBeenCalledOnce(); expect(t.writes.saveCandidate).not.toHaveBeenCalled();
    expect(t.writes.saveDeviceConfig).not.toHaveBeenCalled(); expect(t.writes.sendCommand).not.toHaveBeenCalled();
  });

  it('blocks a known stale Console before sending an AI save and keeps the draft until explicit reread and apply', async () => {
    const t = await mount(true);
    await t.complete(t.click());
    const draft = t.page.tiles;
    const apply = () => t.fixture.nativeElement.querySelector('footer .apply-button:last-child') as HTMLButtonElement;
    expect(apply().disabled).toBe(false);

    // Another view installs a newer revision without changing permissions or emitting a State event.
    t.setConsoleRevision(151);
    installConsole(t.data.device.dict['device-a'], t.consoleRecord());
    apply().click();
    t.fixture.detectChanges();
    expect(t.writes.save).not.toHaveBeenCalled();
    expect(t.nav.navigateRoot).not.toHaveBeenCalled();
    expect(apply().disabled).toBe(true);
    const feedback = t.fixture.nativeElement.querySelector('.generate-feedback[role="alert"]') as HTMLElement;
    expect(feedback.textContent).toContain('界面已在其他位置更新');
    feedback.querySelector('button')!.click();
    await vi.waitFor(() => expect(t.page.loading).toBe(false));
    t.fixture.detectChanges();
    expect(t.page.tiles).toEqual(draft);
    expect(t.page.generated).toBe(true);
    expect(t.generate).toHaveBeenCalledOnce();
    expect(t.writes.save).not.toHaveBeenCalled();
    expect(apply().disabled).toBe(false);
    apply().click();
    await vi.waitFor(() => expect(t.page.saving).toBe(false));
    expect(t.writes.save).toHaveBeenCalledExactlyOnceWith('device-a', expect.anything(), 151);
    expect(t.nav.navigateRoot).toHaveBeenCalledOnce();
  });

  it('Cloud AI conflict retains its complete draft, blocks stale apply and offers an explicit original-template read', async () => {
    const t = await mount(true); await t.complete(t.click()); const good = t.page.tiles;
    t.writes.save.mockRejectedValueOnce({ code: 'DEVICE_CONSOLE_CONFLICT' });
    const apply = () => [...t.fixture.nativeElement.querySelectorAll('button.apply-button')].find((button: any) => button.textContent.includes('应用这个界面')) as HTMLButtonElement;
    apply().click(); await vi.waitFor(() => expect(t.page.saving).toBe(false)); t.fixture.detectChanges();
    expect(t.page.tiles).toBe(good); expect(t.page.generated).toBe(true); expect(t.page.canApply).toBe(false);
    expect(t.fixture.nativeElement.querySelector('.generate-feedback[role="alert"]').textContent).toContain('重新读取后确认');
    expect(apply().disabled).toBe(true); apply().click();
    expect(t.writes.save).toHaveBeenCalledOnce(); expect(t.consoles.get).toHaveBeenCalledOnce();
    expect(t.nav.navigateRoot).not.toHaveBeenCalled();
    const read = t.fixture.nativeElement.querySelector('.generate-feedback button') as HTMLButtonElement;
    expect(read.textContent.trim()).toBe('重新读取'); expect(read.disabled).toBe(false);
    t.setConsoleRevision(151); read.click(); await vi.waitFor(() => expect(t.page.loading).toBe(false)); t.fixture.detectChanges();
    expect(t.consoles.get).toHaveBeenCalledTimes(2); expect(t.page.consoleRevision).toBe(151);
    expect(t.page.generated).toBe(true); expect(t.page.tiles).toEqual(good); expect(apply().disabled).toBe(false);
    expect(t.generate).toHaveBeenCalledOnce(); expect(t.writes.save).toHaveBeenCalledOnce();
  });

  it('retires a conflicting draft when the new Console hides a component without another State update', async () => {
    const t = await mount(true);
    const temperature = { ...snapshot.endpoints[0], id: 2, key: 'temperature', writable: false,
      value: 23.5, valueType: 'number' as const };
    t.state.next({ ...snapshot, endpoints: [...snapshot.endpoints, temperature] });
    t.page.prompt = '优先显示温度';
    await t.complete(t.click());
    expect(t.page.canApply).toBe(true);
    t.writes.save.mockRejectedValueOnce({ code: 'DEVICE_CONSOLE_CONFLICT' });
    await t.page.apply(); t.fixture.detectChanges();
    expect(t.page.generated).toBe(true);
    const dom: HTMLElement = t.fixture.nativeElement;
    t.consoles.get.mockResolvedValueOnce({ ...t.consoleRecord(), revision: 151, uiConfig: { hiddenEndpointKeys: ['power'] } });
    dom.querySelector<HTMLButtonElement>('.generate-feedback button')!.click();
    await vi.waitFor(() => expect(t.page.consoleRevision).toBe(151));
    t.fixture.detectChanges();
    expect(t.page.sourceTiles.map(tile => tile.key)).toEqual(['temperature']);
    expect(t.page.tiles.map(tile => tile.key)).toEqual(['temperature']);
    expect(t.page.generated).toBe(false);
    expect(t.page.canApply).toBe(false);
    expect(t.page.summary).toBe('');
    expect(t.page.prompt).toBe('优先显示温度');
    expect(dom.querySelector('.generate-feedback[role="alert"]')?.textContent).toContain('可见组件已变化');
    await t.page.apply();
    expect(t.writes.save).toHaveBeenCalledOnce();
    expect(t.generate).toHaveBeenCalledOnce();
    expect(t.nav.navigateRoot).not.toHaveBeenCalled();

    const toggle = dom.querySelectorAll<HTMLButtonElement>('.component-format button');
    toggle[1].click(); t.fixture.detectChanges();
    expect(t.page.originalStudio?.entries.map(entry => entry.widget.key)).toEqual(['temperature']);
    toggle[0].click(); t.fixture.detectChanges();
    await t.complete(t.click());
    expect(t.generate.mock.calls[1][1].map(tile => tile.key)).toEqual(['temperature']);
    expect(t.page.canApply).toBe(true);
  });

  it('cancels an in-flight preview when a pending Console read hides its field, including late replies', async () => {
    const t = await mount(true);
    let release!: (value: DeviceConsole) => void;
    t.consoles.get.mockReturnValueOnce(new Promise(resolve => { release = resolve; }));
    const read = t.page.refreshCapabilities();
    const call = t.click(), stale = t.result('旧请求结果');
    call.options.onPreview?.(stale);
    expect(t.page.previewCount).toBe(1);
    release({ ...t.consoleRecord(), revision: 102, uiConfig: { hiddenEndpointKeys: ['power'] } });
    await read;
    expect(call.options.signal?.aborted).toBe(true);
    call.options.onPreview?.(stale);
    call.resolve(stale);
    await Promise.resolve(); await Promise.resolve(); t.fixture.detectChanges();
    expect(t.page.generated).toBe(false);
    expect(t.page.previewCount).toBe(0);
    expect(t.page.tiles).toEqual([]);
    expect(t.page.summary).toBe('');
    await t.page.generate();
    expect(t.generate).toHaveBeenCalledOnce();
    for (const write of Object.values(t.writes)) expect(write).not.toHaveBeenCalled();
  });

  it.each(['component settings', 'edit permission', 'state access'])(
    'does not restore a previous draft when %s changes on the same device', async change => {
      const t = await mount();
      const model = t.data.device.dict['device-a'];
      await t.complete(t.click());
      const call = t.click(), stale = t.result();
      call.options.onPreview?.(stale);
      if (change === 'component settings') {
        model.config.hiddenEndpointKeys = ['power'];
        model.subject.next({ key: 'hiddenEndpointKeys', value: ['power'] });
      } else if (change === 'edit permission') {
        Object.assign(model.config, { isShared: true, canEditConsole: false });
        t.data.deviceDataLoader.next(true);
      } else {
        t.state.next({ ...snapshot, accessInvalidated: true });
      }
      expect(call.options.signal?.aborted).toBe(true);
      call.resolve(stale);
      await Promise.resolve(); await Promise.resolve(); t.fixture.detectChanges();
      expect(t.page.generated).toBe(false);
      expect(t.page.canApply).toBe(false);
      expect(t.page.tiles).toEqual([]);
      expect(t.page.summary).toBe('');
      expect(t.generate).toHaveBeenCalledTimes(2);
      for (const write of Object.values(t.writes)) expect(write).not.toHaveBeenCalled();
    });

  it('Cloud AI failed save keeps the complete preview without navigation, refresh or automatic retry', async () => {
    const t = await mount(true); await t.complete(t.click()); const good = t.page.tiles;
    t.writes.save.mockRejectedValueOnce(new Error('offline'));
    await t.page.apply(); t.fixture.detectChanges();
    expect(t.page.tiles).toBe(good); expect(t.page.generated).toBe(true); expect(t.page.consoleRevision).toBe(101);
    expect(t.page.error).toContain('保存失败'); expect(t.nav.navigateRoot).not.toHaveBeenCalled();
    expect(t.writes.save).toHaveBeenCalledOnce(); expect(t.consoles.get).toHaveBeenCalledOnce();
    expect(t.generate).toHaveBeenCalledOnce();
  });

  it('late Cloud rejection cannot replace a new account owner draft or block its apply', async () => {
    const t = await mount(true); await t.complete(t.click(), 'old-owner');
    let rejectOld!: (error: unknown) => void;
    t.writes.save.mockReturnValueOnce(new Promise((_resolve, reject) => { rejectOld = reject; }));
    const oldSave = t.page.apply(); expect(t.page.saving).toBe(true);
    t.data.sessionEpoch++; t.data.userDataLoader.next(false); t.fixture.detectChanges();
    expect(t.page.device).toBeUndefined();
    t.data.device.dict['device-a'] = { ...device('New'), cloudEnabled: true };
    t.data.deviceDataLoader.next(true);
    await vi.waitFor(() => expect(t.page.loading).toBe(false));
    await t.complete(t.click(), 'new-owner'); const good = t.page.tiles;
    expect(t.page.canApply).toBe(true);
    rejectOld({ code: 'DEVICE_CONSOLE_CONFLICT' }); await oldSave; t.fixture.detectChanges();
    expect(t.page.tiles).toBe(good); expect(t.page.summary).toBe('new-owner');
    expect(t.page.generated).toBe(true); expect(t.page.canApply).toBe(true);
    expect(t.page.consoleRefreshRequired).toBe(false); expect(t.page.error).toBe('');
    expect(t.nav.navigateRoot).not.toHaveBeenCalled(); expect(t.writes.save).toHaveBeenCalledOnce();
  });
});
