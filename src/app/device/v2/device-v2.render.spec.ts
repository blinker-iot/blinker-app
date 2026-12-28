import { ChangeDetectionStrategy, Component, ContentChild, EventEmitter, Input, Output, signal, TemplateRef } from '@angular/core';
import { NgTemplateOutlet } from '@angular/common';
import { TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { provideRouter, Router } from '@angular/router';
import { IonButtons, IonModal, provideIonicAngular } from '@ionic/angular/standalone';
import { BehaviorSubject, Subject, of, throwError } from 'rxjs';
import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { DeviceUiConnectivitySnapshot, DeviceUiEndpoint, DeviceUiPort, DeviceUiSnapshot } from '../../core/device-v2/device-ui.port';
import { DeviceV2EndpointKind, DeviceV2ValueType } from '../../core/protocol/device-v2';
import { BlinkerDevice } from '../../core/model/device.model';
import { DeviceV2PageLayoutService } from '../../core/services/device-v2-page-layout.service';
import { DeviceConsoleService } from '../../core/services/device-console.service';
import { DEVICE_CONSOLE_HOST } from '../../core/device-v2/console-host';
import { DeviceV2Page } from './device-v2.page';
import { DataService } from '../../core/services/data.service';
import { LegacyImportService } from '../../core/services/legacy-import.service';
import { LegacyDeviceThemeService } from '../../core/services/legacy-device-theme.service';
import { previewKey, rememberPreview } from '../../core/services/legacy-layout-preview';
import { API } from '../../configs/api.config';
import { InterfaceGenerationService } from '../../sections/device/device-uic/interface-generation.service';
import { clientTimings } from '../../core/device-v2/client-timings';

// Retain the production child/render lifecycle, with an OnPush parent reading
// its label exactly as the dynamic DevicePage header does. No device/network I/O.
@Component({ imports: [DeviceV2Page, NgTemplateOutlet, IonButtons], changeDetection: ChangeDetectionStrategy.OnPush,
  template: `<span class="shell-state">{{ child()?.stateLabel }}</span>
    @if (!child()?.showOriginal) {
      <ion-buttons slot="end" class="shell-actions"><ng-container [ngTemplateOutlet]="child()?.headerActions ?? null" /></ion-buttons>
    }
    <app-device-v2-page [device]="device" [embedded]="true" />` })
class EmbeddedDeviceHost {
  readonly child = signal<DeviceV2Page | undefined>(undefined);
  device = { deviceName: 'test-device', config: { mode: 'bbp2', customName: '测试设备' },
    data: {}, subject: new Subject() } as BlinkerDevice;
}

// Only replace Ionic's overlay portal. The page and projected menus use their real templates.
@Component({
  // eslint-disable-next-line @angular-eslint/component-selector -- match the Ionic element
  selector: 'ion-modal', imports: [NgTemplateOutlet],
  template: '@if (isOpen) { <ng-container [ngTemplateOutlet]="body" /> }',
})
class ReadoutModal {
  @Input() isOpen = false;
  @Output() didDismiss = new EventEmitter<void>();
  @ContentChild(TemplateRef) body!: TemplateRef<unknown>;
}

describe('embedded DeviceV2 asynchronous status rendering', () => {
  afterEach(() => TestBed.resetTestingModule());

  async function openReadout(theme: 'legacy' | 'modern') {
    const record = { logicalDeviceId: 'test-device', sourceCollection: 'devices', sourceId: 'd'.repeat(24),
      snapshot: { displayName: '灯', layout: { format: 'layouter', data: { dashboard: [
        { type: 'tex', key: 'label', t0: '客厅', x: 0, y: 0, cols: 4, rows: 1, lstyle: 1 },
      ] } } } };
    const field: DeviceUiEndpoint = { id: 1, key: 'debug', role: 'property', valueType: 'text',
      manifestKind: DeviceV2EndpointKind.Property, manifestType: DeviceV2ValueType.Text,
      readable: true, writable: false, notifies: true, value: '光照=0' };
    const live: DeviceUiSnapshot = { manifestRevision: 1, manifestFingerprint: 'ab'.repeat(32),
      manifestAccepted: true, stateRevision: 1, stateFresh: true, endpoints: [field,
        { ...field, id: 2, key: 'other', value: 'unrelated' }] };
    const state = new BehaviorSubject(live);
    const connection = new BehaviorSubject('ready');
    const host = { authenticated: true, sessionVersion: 1, sessionChanges: new Subject<void>() };
    const save = vi.fn(), close = vi.fn();
    const cards: Record<string, BlinkerDevice> = {};
    const port = { appActive: new BehaviorSubject(true), isBleDirect: () => true,
      watchConnection: () => connection, watchConnectivity: () => new Subject(),
      watchState: vi.fn(() => state), watchEvents: () => new Subject(), sendCommand: vi.fn(),
      openConnection: vi.fn((_id: string, signal: AbortSignal) => ({
        signal, ready: Promise.resolve(), closed: new Promise<void>(() => {}), close,
      })) };
    await TestBed.configureTestingModule({ imports: [EmbeddedDeviceHost], providers: [
      provideRouter([]), provideIonicAngular({ animated: false }), { provide: DeviceUiPort, useValue: port },
      { provide: DeviceV2PageLayoutService, useValue: { get: async () => null, saveCandidate: save } },
      { provide: DeviceConsoleService, useValue: { save } },
      { provide: DataService, useValue: { auth: { uuid: 'readout-owner' }, sessionEpoch: 1,
        device: { list: [record.logicalDeviceId], dict: cards }, getDevice: DataService.prototype.getDevice,
        authDataChanged: new Subject<void>(), deviceDataLoader: new Subject<void>() } },
      { provide: LegacyImportService, useValue: { linkedLayout: () => of(record) } },
      { provide: LegacyDeviceThemeService, useValue: { readNative: () => theme, read: () => theme, save } },
      { provide: DEVICE_CONSOLE_HOST, useValue: host },
    ] }).overrideComponent(DeviceV2Page, { remove: { imports: [IonModal] }, add: { imports: [ReadoutModal] } })
      .compileComponents();
    const fixture = TestBed.createComponent(EmbeddedDeviceHost);
    const device = fixture.componentInstance.device;
    Object.assign(device.config, { isShared: false, component: 'DeviceV2' });
    cards[device.deviceName] = device;
    fixture.autoDetectChanges();
    const root: HTMLElement = fixture.nativeElement;
    const page: DeviceV2Page = fixture.debugElement.query(By.directive(DeviceV2Page)).componentInstance;
    fixture.componentInstance.child.set(page);
    const trigger = () => theme === 'legacy'
      ? Array.from(root.querySelectorAll<HTMLButtonElement>('.original-menu button')).find(b => b.textContent.trim() === '查看调试数据')
      : root.querySelector<HTMLElement>('.shell-actions ion-button[title="查看调试数据"]');
    if (theme === 'legacy') {
      await vi.waitFor(() => expect(root.querySelector('.more')).toBeTruthy());
      root.querySelector<HTMLButtonElement>('.more')!.click();
    }
    await vi.waitFor(() => {
      const button = trigger();
      expect(button).toBeTruthy();
      if (theme === 'modern') {
        expect(page.headerActions).toBeTruthy();
        // Ionic transfers aria-label to the native shadow button during hydration.
        const native = button?.shadowRoot?.querySelector('button');
        expect(native?.getAttribute('aria-label') ?? button?.getAttribute('aria-label')).toBe('查看调试数据');
      }
    });
    const navigate = vi.spyOn(TestBed.inject(Router), 'navigateByUrl');
    const before = port.openConnection.mock.calls.length;
    const readout = () => root.querySelector('ion-modal.debug-readout pre');
    trigger()!.click();
    await vi.waitFor(() => expect(readout()?.textContent).toBe('光照=0'));
    if (theme === 'legacy') expect(page.originalEditor?.menuOpen).toBe(false);
    expect(root.querySelector('.original-menu')).toBeNull();
    return { fixture, root, device, field, live, state, connection, host, port, readout, trigger, before, navigate, save, close };
  }

  it.each(['legacy', 'modern'] as const)('reads live debug in place on the %s layout without a monitor widget', async theme => {
    const { fixture, root, device, field, live, state, port, readout, before, navigate, save, close } = await openReadout(theme);
    const message = '温度=<b>23</b>\n下一行';
    state.next({ ...live, stateRevision: 2, endpoints: [{ ...field, value: message }] });
    await vi.waitFor(() => expect(readout()?.textContent).toBe(message));
    device.subject.next({ key: 'hiddenEndpointKeys', value: ['温度'] });
    await vi.waitFor(() => expect(readout()?.textContent).toBe('暂无调试数据'));
    device.subject.next({ key: 'hiddenEndpointKeys', value: [] });
    await vi.waitFor(() => expect(readout()?.textContent).toBe(message));
    expect(readout()!.children).toHaveLength(0);
    root.querySelector<HTMLElement>('ion-modal.debug-readout ion-button')!.click();
    await vi.waitFor(() => expect(readout()).toBeNull());
    expect(root.querySelector(theme === 'legacy' ? '[data-key="label"]' : 'app-page-layout-panel')).toBeTruthy();
    expect(device.config.component).toBe('DeviceV2');
    expect(port.openConnection).toHaveBeenCalledTimes(before);
    expect(port.watchState).toHaveBeenCalledOnce();
    for (const action of [save, close, navigate, port.sendCommand]) expect(action).not.toHaveBeenCalled();
    fixture.destroy();
  });

  it('clears unavailable, ambiguous, private and non-text values without falling back to old State', async () => {
    const { fixture, field, live, state, connection, device, readout, trigger } = await openReadout('modern');
    const empty = () => expect(readout()?.textContent).toBe('暂无调试数据');
    const rejected: DeviceUiEndpoint[][] = [
      [], [field, { ...field, id: 2 }], [{ ...field, readable: false }], [{ ...field, writable: true }],
      [{ ...field, key: 'credential' }], [{ ...field, role: 'event' }], [{ ...field, manifestKind: undefined }],
      [{ ...field, valueType: 'bytes' }], [{ ...field, manifestType: DeviceV2ValueType.Bytes }],
      [{ ...field, value: 42 }], [{ ...field, value: 'deviceKey=fixture' }], [{ ...field, value: '_internal=fixture' }],
    ];
    for (const endpoints of rejected) {
      state.next({ ...live, endpoints });
      await vi.waitFor(empty);
      state.next(live);
      await vi.waitFor(() => expect(readout()?.textContent).toBe('光照=0'));
    }
    device.subject.next({ key: 'hiddenEndpointKeys', value: ['debug'] });
    await vi.waitFor(empty);
    expect(trigger()).toBeNull();
    device.subject.next({ key: 'hiddenEndpointKeys', value: [] });
    await vi.waitFor(() => expect(readout()?.textContent).toBe('光照=0'));
    state.next({ ...live, fromCache: true, stateFresh: false });
    await vi.waitFor(empty);
    state.next(live);
    await vi.waitFor(() => expect(readout()?.textContent).toBe('光照=0'));
    connection.next('retrying');
    await vi.waitFor(empty);
    connection.next('ready');
    await fixture.whenStable();
    empty();
    state.next(live);
    await vi.waitFor(() => expect(readout()?.textContent).toBe('光照=0'));
    state.next({ ...live, accessInvalidated: true });
    state.next(live);
    await vi.waitFor(() => expect(readout()).toBeNull());
    expect(trigger()).toBeNull();
    fixture.destroy();
  });

  it('closes the readout on session replacement even without a cloud console', async () => {
    const { fixture, host, state, live, readout, trigger } = await openReadout('modern');
    host.sessionVersion++;
    host.sessionChanges.next();
    state.next(live);
    await vi.waitFor(() => expect(readout()).toBeNull());
    expect(trigger()).toBeNull();
    fixture.destroy();
  });

  it('keeps live readings and sizes consistent across original preview, editor and saved board', { timeout: 20000 }, async () => {
    const record = { logicalDeviceId: 'test-device', sourceCollection: 'devices', sourceId: 'f'.repeat(24),
      snapshot: { displayName: 'Climate', layout: { format: 'layouter', data: { dashboard: [
        { type: 'num', key: 'temperature', t0: '温度', x: 0, y: 0, cols: 4, rows: 2, lstyle: 1 },
      ] } } } };
    const state = new BehaviorSubject<DeviceUiSnapshot>({
      manifestRevision: 1, manifestFingerprint: 'ab'.repeat(32), manifestAccepted: true,
      stateRevision: 1, stateFresh: true, endpoints: [
        { id: 1, key: 'temperature', role: 'property', valueType: 'number', readable: true,
          writable: false, notifies: true, value: 23.5, telemetryMinimumIntervalMs: 1000 },
        { id: 2, key: 'power', role: 'property', valueType: 'boolean', readable: true,
          writable: true, notifies: true, value: false },
      ],
    });
    const samples = new Subject();
    const connection = new BehaviorSubject('ready');
    const port = { appActive: new BehaviorSubject(true), isBleDirect: () => false,
      watchConnection: () => connection, watchConnectivity: () => new Subject(),
      watchState: () => state, watchEvents: () => new Subject(), sendCommand: vi.fn(),
      openConnection: (_id: string, signal: AbortSignal) => ({ ready: Promise.resolve(),
        signal, closed: new Promise<void>(() => {}), close: vi.fn() }),
      openTelemetry: vi.fn(async () => ({
        subscribe: (next: any) => { const sub = samples.subscribe(next); return () => sub.unsubscribe(); },
        setVisible: vi.fn(async () => undefined), close: vi.fn(async () => undefined),
      })) };
    await TestBed.configureTestingModule({ imports: [EmbeddedDeviceHost], providers: [
      provideRouter([]), provideIonicAngular({ animated: false }), { provide: DeviceUiPort, useValue: port },
      { provide: DeviceV2PageLayoutService, useValue: { get: async () => null } },
      { provide: DeviceConsoleService, useValue: {} },
      { provide: DataService, useValue: { auth: { uuid: 'climate-owner', accessToken: 'fixture' }, sessionEpoch: 1,
        authDataChanged: new Subject<void>(), deviceDataLoader: new Subject<void>() } },
      { provide: LegacyImportService, useValue: { linkedLayout: () => new BehaviorSubject(record) } },
      { provide: InterfaceGenerationService, useValue: { generate: vi.fn() } },
      { provide: DEVICE_CONSOLE_HOST, useValue: { authenticated: true, sessionVersion: 1 } },
    ] }).compileComponents();
    const fixture = TestBed.createComponent(EmbeddedDeviceHost);
    fixture.autoDetectChanges();
    const root: HTMLElement = fixture.nativeElement;
    const child: DeviceV2Page = fixture.debugElement.query(By.directive(DeviceV2Page)).componentInstance;
    const tile = () => root.querySelector('[data-key="temperature"] widget-number')?.textContent;
    const sample = (value: number, sequence: number) => samples.next({ active: true, epoch: 1, streamId: 4,
      source: 'cloud', effectiveIntervalMs: 1000, sampleSequence: sequence, sampleMonotonicMs: sequence * 1000,
      receivedAtMs: Date.now(), receivedMonotonicMs: performance.now(), missedSamples: 0, values: { temperature: value } });
    await vi.waitFor(() => expect(samples.observed).toBe(true));
    expect(tile()).toContain('23.5');
    sample(0, 1);
    await vi.waitFor(() => expect(child.value(state.value.endpoints[0])).toBe(0));
    await vi.waitFor(() => expect(tile()).not.toContain('23.5'));
    expect(tile()).toContain('0');
    expect(child.originalEditor!.endpoints[1]).toBe(state.value.endpoints[1]);
    root.querySelector<HTMLButtonElement>('.more')!.click();
    fixture.detectChanges();
    root.querySelector<HTMLButtonElement>('.edit-layout')!.click();
    fixture.detectChanges();
    root.querySelector<HTMLButtonElement>('.generate-layout')!.click();
    fixture.detectChanges();
    const editor = child.originalEditor!;
    expect(editor.studio?.endpoints[0].value).toBe(0);
    sample(12.75, 2);
    await vi.waitFor(() => expect(tile()).toContain('12.75'));
    root.querySelector<HTMLButtonElement>('app-original-ai-studio .actions .primary')!.click();
    fixture.detectChanges();
    expect(editor.editing).toBe(true);
    expect(tile()).toContain('12.75');
    expect(editor.cells[0].widget).toMatchObject({ key: 'temperature', cols: 4, rows: 2, lstyle: 1 });
    root.querySelector<HTMLButtonElement>('.save-layout')!.click();
    fixture.detectChanges();
    expect(editor.customized).toBe(true);
    expect(editor.cells[0].widget).toMatchObject({ key: 'temperature', cols: 4, rows: 2, lstyle: 1 });
    expect(tile()).toContain('12.75');
    expect(state.value.endpoints[0].value).toBe(23.5);
    connection.next('retrying');
    await vi.waitFor(() => expect(tile()).toContain('23.5'));
    expect(port.openTelemetry).toHaveBeenCalledTimes(1);
    expect(port.sendCommand).not.toHaveBeenCalled();
    expect(TestBed.inject(InterfaceGenerationService).generate).not.toHaveBeenCalled();
    fixture.destroy();
  });

  it('opens an authenticated linked legacy layout before any manifest, without a command or V2 save', { timeout: 20000 }, async () => {
    const record = { logicalDeviceId: 'test-device', sourceCollection: 'devices', sourceId: 'e'.repeat(24),
      snapshot: { displayName: 'Lamp', layout: { format: 'layouter', data: { dashboard: [
        { type: 'tex', key: 'free-form-key', t0: '客厅灯', x: 0, y: 0, cols: 4, rows: 1, lstyle: 1 },
      ] } } } };
    const records = new BehaviorSubject<typeof record | undefined>(record);
    const linkedLayout = vi.fn(() => records);
    let finish!: () => void;
    const refreshLinkedLayout = vi.fn(() => new Promise<void>(resolve => { finish = resolve; }));
    const save = vi.fn(), sendCommand = vi.fn();
    const host = { authenticated: true, sessionVersion: 1 };
    let retrying = false;
    let failRetry!: () => void;
    const openConnection = vi.fn((_id: string, signal: AbortSignal) => ({
      ready: retrying ? new Promise<void>((_, reject) => { failRetry = () => reject(new Error('offline')); })
        : Promise.reject(new Error('offline')),
      signal, closed: new Promise<void>(resolve => signal.addEventListener('abort', () => resolve())), close: vi.fn(),
    }));
    const port = { appActive: new BehaviorSubject(true), isBleDirect: () => false,
      watchConnection: () => new BehaviorSubject('idle'), watchConnectivity: () => new Subject(),
      watchState: () => new Subject(), watchEvents: () => new Subject(), sendCommand,
      openConnection };
    await TestBed.configureTestingModule({ imports: [EmbeddedDeviceHost], providers: [
      provideRouter([]), provideIonicAngular({ animated: false }), { provide: DeviceUiPort, useValue: port },
      { provide: DeviceV2PageLayoutService, useValue: { get: async () => null, save } },
      { provide: DeviceConsoleService, useValue: {} },
      { provide: DataService, useValue: { auth: { uuid: 'owner', accessToken: 'fixture' }, sessionEpoch: 1,
        authDataChanged: new Subject<void>(), deviceDataLoader: new Subject<void>() } },
      { provide: LegacyImportService, useValue: { linkedLayout, refreshLinkedLayout } },
      { provide: DEVICE_CONSOLE_HOST, useValue: host },
    ] }).compileComponents();
    const fixture = TestBed.createComponent(EmbeddedDeviceHost);
    fixture.autoDetectChanges();
    const root: HTMLElement = fixture.nativeElement;
    expect(linkedLayout).toHaveBeenCalledWith('test-device', expect.any(Function));
    await vi.waitFor(() => expect(root.querySelector('app-imported-layout [data-key="free-form-key"]')).toBeTruthy());
    expect(root.textContent).not.toContain('字段不兼容');
    const child: DeviceV2Page = fixture.debugElement.query(By.directive(DeviceV2Page)).componentInstance;
    expect(child.showOriginal).toBe(true);
    const preview = { ...record, previewOnly: true, snapshot: { ...record.snapshot, disabled: true } };
    records.next(preview);
    await vi.waitFor(() => expect(root.textContent).toContain('本机预览'));
    expect(root.querySelector('.original-reconnect')).toBeNull();
    child.reconnectOriginal();
    expect(openConnection).toHaveBeenCalledOnce();
    expect(root.querySelector('.edit-layout')).toBeNull();
    expect(child.beginPanelEdit()).toBe(false);
    const refresh = root.querySelector<HTMLButtonElement>('.original-state button')!;
    refresh.click();
    fixture.detectChanges();
    expect(refresh.disabled).toBe(true);
    expect(refresh.textContent).toContain('读取中');
    refresh.click();
    await child.refreshOriginal();
    expect(refreshLinkedLayout).toHaveBeenCalledExactlyOnceWith('test-device');
    finish();
    await vi.waitFor(() => expect(refresh.disabled).toBe(false));
    expect(refresh.textContent).toContain('仍为本机预览 · 重试');
    refresh.click();
    fixture.detectChanges();
    expect(refresh.textContent).toContain('读取中');
    const finishPrevious = finish;
    // Reassigning the source while a read is pending must release the button.
    // Returning to the same source must not let the first read settle the next.
    records.next({ ...preview, sourceId: 'd'.repeat(24) });
    const currentButton = () => root.querySelector<HTMLButtonElement>('.original-state button')!;
    await vi.waitFor(() => expect(currentButton().textContent).toContain('本机预览 · 重新读取'));
    records.next(preview);
    fixture.detectChanges();
    currentButton().click();
    expect(refreshLinkedLayout).toHaveBeenCalledTimes(3);
    finishPrevious();
    await Promise.resolve();
    fixture.detectChanges();
    expect(currentButton().disabled).toBe(true);
    expect(currentButton().textContent).toContain('读取中');
    records.next(record);
    finish();
    await vi.waitFor(() => expect(root.textContent).not.toContain('本机预览'));
    expect(root.querySelector('.device-page .original-header')).toBeTruthy();
    root.querySelector<HTMLButtonElement>('.more')!.click();
    fixture.detectChanges();
    expect(root.querySelector('.edit-layout')).toBeTruthy();
    expect(root.querySelector('.original-menu')?.textContent).toContain('切换新版界面');
    expect(root.querySelector('.original-state button')?.textContent).toContain('重连');
    const reconnect = root.querySelector<HTMLButtonElement>('.original-menu .original-reconnect');
    expect(reconnect?.textContent).toContain('重新连接');
    retrying = true;
    reconnect!.click();
    fixture.detectChanges();
    expect(root.querySelector('.original-menu')).toBeNull();
    child.reconnectOriginal();
    expect(child.showOriginalReconnect).toBe(false);
    expect(openConnection).toHaveBeenCalledTimes(2);
    expect(openConnection.mock.calls[1][0]).toBe('test-device');
    expect(child.showOriginal).toBe(true);
    expect(root.querySelector('[data-key="free-form-key"]')).toBeTruthy();
    failRetry();
    await vi.waitFor(() => expect(child.showOriginalReconnect).toBe(true));
    const staleRetry = root.querySelector<HTMLButtonElement>('.original-state button')!;
    host.sessionVersion++;
    staleRetry.click();
    expect(child.showOriginalReconnect).toBe(false);
    expect(openConnection).toHaveBeenCalledTimes(2);
    records.next(undefined);
    await vi.waitFor(() => expect(root.querySelector('app-imported-layout')).toBeNull());
    expect(save).not.toHaveBeenCalled();
    expect(sendCommand).not.toHaveBeenCalled();
    fixture.destroy();
  });

  it('reopens a real offline import projection and switches themes without granting control or bypassing a live disable', { timeout: 20000 }, async () => {
    const source = { sourceCollection: 'devices' as const, sourceId: 'b'.repeat(24), logicalDeviceId: 'test-device' };
    const widget = { type: 'btn', key: 'power', mode: 1, x: 0, y: 0, cols: 2, rows: 2, lstyle: 1 };
    const record = { ...source, snapshot: { displayName: 'Lamp', layout: {
      format: 'layouter', data: { dashboard: [widget] },
    } } };
    const data = { auth: { uuid: 'offline-linked-owner', accessToken: 'fixture' }, sessionEpoch: 1,
      authDataChanged: new Subject<void>(), deviceDataLoader: new Subject<void>() };
    const key = previewKey(data.auth, API.ACCOUNT.LEGACY_IMPORTS)!;
    const previousKeys = new Set(Object.keys(localStorage));
    rememberPreview(key, source, record);
    const get = vi.fn().mockImplementation(() => throwError(() => new HttpErrorResponse({ status: 0 })));
    const host = { authenticated: true, sessionVersion: 1 };
    // A direct carrier can be ready even though the source inventory is offline.
    const state = new BehaviorSubject<DeviceUiSnapshot>({
      manifestRevision: 1, manifestFingerprint: 'ab'.repeat(32), manifestAccepted: true,
      stateRevision: 1, stateFresh: true, endpoints: [{ id: 1, key: 'power', role: 'property', valueType: 'boolean',
        readable: true, writable: true, notifies: true, value: false, manifestKind: 0, manifestType: 0 }],
    });
    const port = { appActive: new BehaviorSubject(true), isBleDirect: () => false,
      watchConnection: () => new BehaviorSubject('ready'), watchConnectivity: () => new Subject(),
      watchState: () => state, watchEvents: () => new Subject(), sendCommand: vi.fn(),
      openConnection: (_id: string, signal: AbortSignal) => ({ ready: Promise.resolve(),
        signal, closed: new Promise<void>(() => {}), close: vi.fn() }) };
    await TestBed.configureTestingModule({ imports: [EmbeddedDeviceHost], providers: [
      provideRouter([]), provideIonicAngular({ animated: false }), { provide: DeviceUiPort, useValue: port },
      { provide: DeviceV2PageLayoutService, useValue: { get: async () => null } },
      { provide: DeviceConsoleService, useValue: {} }, { provide: DataService, useValue: data },
      { provide: HttpClient, useValue: { get } }, LegacyImportService, LegacyDeviceThemeService,
      { provide: DEVICE_CONSOLE_HOST, useValue: host },
    ] }).compileComponents();
    const imports = TestBed.inject(LegacyImportService);
    const themes = TestBed.inject(LegacyDeviceThemeService);
    const fixture = TestBed.createComponent(EmbeddedDeviceHost);
    try {
      fixture.autoDetectChanges();
      const root: HTMLElement = fixture.nativeElement;
      const child: DeviceV2Page = fixture.debugElement.query(By.directive(DeviceV2Page)).componentInstance;
      const tile = () => root.querySelector('app-imported-layout [data-key="power"]');
      await vi.waitFor(() => expect(child.canControl).toBe(true));
      expect(child.legacyRecord).toMatchObject({ ...source, previewOnly: true, snapshot: { disabled: true } });
      expect(root.textContent).toContain('本机预览');
      expect(tile()).toBeTruthy();
      expect(child.beginPanelEdit()).toBe(false);
      expect(child.canRevealAuthKey).toBe(false);
      expect(child.originalEditor!.endpoints).toEqual([]);
      expect(child.originalEditor!.controlEnabled).toBe(false);
      const refresh = () => root.querySelector<HTMLButtonElement>('.original-state button')!;
      const before = get.mock.calls.length;
      // A rejected inventory read and a successful list with a cached detail
      // both leave this board in preview, even with a ready direct carrier.
      refresh().click();
      await vi.waitFor(() => expect(refresh().textContent).toContain('仍为本机预览 · 重试'));
      expect(get).toHaveBeenCalledTimes(before + 1);
      const summary = { ...source, snapshot: { displayName: 'Lamp', layout: { format: 'layouter' } } };
      get.mockReturnValueOnce(of({ status: 200, data: { items: [summary], nextCursor: null } }));
      refresh().click();
      await vi.waitFor(() => expect(get).toHaveBeenCalledTimes(before + 3));
      await vi.waitFor(() => expect(refresh().textContent).toContain('仍为本机预览 · 重试'));
      expect(child.originalEditor!.controlEnabled).toBe(false);
      child.onOriginalCommand({ field: state.value.endpoints[0], widget, value: true, scope: child.controlScope });
      expect(port.sendCommand).not.toHaveBeenCalled();
      expect(child.selectModernTheme()).toBe(true);
      expect(themes.read(source)).toBe('modern');
      await vi.waitFor(() => expect(tile()).toBeNull());
      expect(child.selectOriginalTheme()).toBe(true);
      child.viewActive = false;
      child.viewActive = true;
      expect(themes.read(source)).toBe('legacy');
      await vi.waitFor(() => expect(tile()).toBeTruthy());
      expect(refresh().textContent).toContain('本机预览 · 重新读取');
      expect(child.originalEditor!.editable).toBe(false);
      const disabled = { ...record, snapshot: { ...record.snapshot, disabled: true } };
      get.mockReturnValueOnce(of({ status: 200, data: { items: [disabled], nextCursor: null } }))
        .mockReturnValueOnce(of({ status: 200, data: disabled }));
      await imports.load();
      await vi.waitFor(() => expect(tile()).toBeNull());
      expect(child.legacyRecord?.previewOnly).toBeUndefined();
      expect(child.selectOriginalTheme()).toBe(false);
      expect(port.sendCommand).not.toHaveBeenCalled();
    } finally {
      fixture.destroy();
      localStorage.removeItem(key);
      for (const name of Object.keys(localStorage)) {
        if (!previousKeys.has(name) && name.startsWith('blinker:legacy-theme:1:')) localStorage.removeItem(name);
      }
    }
  });

  it('renders one read-only notice, reconnects on tap and removes the panel after revocation', async () => {
    const state = new BehaviorSubject<DeviceUiSnapshot>({
      fromCache: true, manifestRevision: 1, manifestFingerprint: 'cd'.repeat(32),
      manifestAccepted: true, stateRevision: 1, stateFresh: false,
      endpoints: [{ id: 1, key: 'lamp', role: 'property', valueType: 'boolean',
        readable: true, writable: true, notifies: true, value: true }],
    });
    const connection = new BehaviorSubject('connecting');
    const connectivity = new BehaviorSubject<DeviceUiConnectivitySnapshot>({ activeTransport: 'cloud', directConnectAllowed: false,
      bleAccess: false, bleAdapterEnabled: false, bleState: 'idle', cloudSessionState: 'idle' });
    const openConnection = vi.fn((_id: string, signal: AbortSignal) => ({
      ready: Promise.reject({ code: 'DEVICE_V2_READY_TIMEOUT', message: 'HTTP 504 /private/path' }),
      signal, closed: new Promise<void>(resolve => signal.addEventListener('abort', () => resolve())),
      close: vi.fn(),
    }));
    const sendCommand = vi.fn();
    const port = { appActive: new BehaviorSubject(true), isBleDirect: () => false,
      watchConnection: () => connection, watchConnectivity: () => connectivity,
      watchState: () => state, watchEvents: () => new Subject(), openConnection, sendCommand };
    await TestBed.configureTestingModule({ imports: [EmbeddedDeviceHost], providers: [
      provideRouter([]), provideIonicAngular({ animated: false }), { provide: DeviceUiPort, useValue: port },
      { provide: DeviceV2PageLayoutService, useValue: { get: async () => null } },
      { provide: DeviceConsoleService, useValue: {} },
      { provide: DEVICE_CONSOLE_HOST, useValue: { sessionVersion: 0 } },
    ] }).compileComponents();
    const fixture = TestBed.createComponent(EmbeddedDeviceHost);
    fixture.autoDetectChanges();
    const root: HTMLElement = fixture.nativeElement;
    const child: DeviceV2Page = fixture.debugElement.query(By.directive(DeviceV2Page)).componentInstance;
    fixture.componentInstance.child.set(child);
    const retry = () => root.querySelector<HTMLButtonElement>('.connection-note button');
    await vi.waitFor(() => expect(retry()?.disabled).toBe(false));
    connection.next('retrying');
    await vi.waitFor(() => expect(root.querySelector('.shell-state')?.textContent).toBe('未连接 · 仅查看'));
    expect(root.querySelectorAll('.notice')).toHaveLength(1);
    expect(root.querySelector('.notice')?.textContent).toContain('仅供查看');
    expect(root.textContent).not.toMatch(/HTTP|DEVICE_V2|private|控制指令/);
    expect(root.querySelector('app-page-layout-panel')).toBeTruthy();
    expect(child.panelCards.length).toBeGreaterThan(0);
    expect(child.panelCards.every(card => !card.controlAvailable)).toBe(true);
    const before = openConnection.mock.calls.length;
    retry()!.click();
    await vi.waitFor(() => expect(openConnection).toHaveBeenCalledTimes(before + 1));
    const cached = state.value;
    state.next({ ...cached, accessInvalidated: true, endpoints: [] });
    state.next({ ...cached, stateFresh: true, fromCache: false });
    await vi.waitFor(() => expect(root.querySelector('.connection-empty')?.textContent).toContain('返回设备列表'));
    expect(root.querySelector('.shell-state')?.textContent).toContain('暂时无法访问');
    expect(root.querySelector('app-page-layout-panel')).toBeNull();
    expect(retry()).toBeNull();
    expect(sendCommand).not.toHaveBeenCalled();
    fixture.destroy();
  });

  it('updates the parent header after Ready finalization without a click or parent detectChanges', async () => {
    const connectionState = new BehaviorSubject('connecting');
    const snapshot = new BehaviorSubject<DeviceUiSnapshot>({ manifestRevision: null, manifestFingerprint: null,
      manifestAccepted: false, stateRevision: null, stateFresh: false, endpoints: [] });
    let finish!: () => void;
    const ready = new Promise<void>(resolve => { finish = resolve; });
    const controller = new AbortController();
    const connectivity = new BehaviorSubject<DeviceUiConnectivitySnapshot>({ activeTransport: 'ble', directConnectAllowed: true,
      bleAccess: true, bleAdapterEnabled: true, bleState: 'connecting', cloudSessionState: 'idle' });
    let closed!: () => void;
    const connection = { ready, signal: controller.signal, closed: new Promise<void>(resolve => { closed = resolve; }),
      close: () => { controller.abort(); closed(); } };
    const port = { appActive: new BehaviorSubject(true), isBleDirect: () => true,
      watchConnection: () => connectionState,
      watchConnectivity: () => connectivity,
      watchState: () => snapshot, watchEvents: () => new Subject(), openConnection: () => connection };
    await TestBed.configureTestingModule({ imports: [EmbeddedDeviceHost], providers: [
      provideRouter([]), provideIonicAngular({ animated: false }), { provide: DeviceUiPort, useValue: port },
      { provide: DeviceV2PageLayoutService, useValue: { get: async () => null } },
      { provide: DeviceConsoleService, useValue: {} },
      { provide: DEVICE_CONSOLE_HOST, useValue: { sessionVersion: 0 } },
    ] }).compileComponents();
    const fixture = TestBed.createComponent(EmbeddedDeviceHost);
    fixture.autoDetectChanges();
    // DevicePage similarly retains the dynamically created child instance.
    fixture.componentInstance.child.set(fixture.debugElement.query(By.directive(DeviceV2Page)).componentInstance);
    clientTimings.begin('control', 'command').finish('failure', { queueMs: 0, commandMs: 25 });
    await vi.waitFor(() => expect(fixture.nativeElement.querySelector('[data-client-timing-page="control"]')?.textContent).toContain('命令调用 25 ms'));
    const timing = fixture.nativeElement.querySelector('[data-client-timing-page="control"]');
    expect(timing.tagName).toBe('SMALL'); expect(timing.closest('details')).toBeNull();
    expect(JSON.parse(timing.getAttribute('data-client-timings')).records.at(-1)).toMatchObject({ outcome: 'failure', physicalExecution: 'unobserved' });
    await vi.waitFor(() => expect(fixture.nativeElement.querySelector('.shell-state').textContent).toContain('正在连接并同步'));
    connectionState.next('ready');
    // Ready includes the authenticated Manifest and State, not only a fresh flag.
    snapshot.next({ ...snapshot.value, manifestAccepted: true, manifestRevision: 1,
      manifestFingerprint: 'ab'.repeat(32), stateRevision: 1, stateFresh: true });
    finish();
    await vi.waitFor(() => expect(fixture.componentInstance.child()!.canControl).toBe(true));
    expect(fixture.componentInstance.child()!.stateLabel).toBe('蓝牙已连接');
    await vi.waitFor(() => expect(fixture.nativeElement.querySelector('.shell-state').textContent).toBe('蓝牙已连接'));
    for (const [activeTransport, label] of [['lan', '局域网已连接'], ['cloud', '云端已连接']] as const) {
      connectivity.next({ ...connectivity.value, activeTransport });
      await vi.waitFor(() => expect(fixture.nativeElement.querySelector('.shell-state').textContent).toBe(label));
    }
    snapshot.next({ ...snapshot.value, stateFresh: false });
    await vi.waitFor(() => expect(fixture.nativeElement.querySelector('.shell-state').textContent).toBe('设备状态未同步'));
    connectionState.next('retrying');
    await vi.waitFor(() => expect(fixture.nativeElement.querySelector('.shell-state').textContent).toBe('正在重连'));
    fixture.componentInstance.device.data.cloudReachable = true;
    connectionState.next('stopped');
    await vi.waitFor(() => expect(fixture.nativeElement.querySelector('.shell-state').textContent).toBe('离线'));
    fixture.destroy();
  });
});
