import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, convertToParamMap, provideRouter, Router } from '@angular/router';
import { NavController, provideIonicAngular } from '@ionic/angular/standalone';
import { BehaviorSubject, of, Subject } from 'rxjs';
import { DeviceUiConnectionScope } from '../../../core/device-v2/connection-scope';
import { DEVICE_CONSOLE_HOST } from '../../../core/device-v2/console-host';
import { DeviceUiPort, type DeviceUiSnapshot } from '../../../core/device-v2/device-ui.port';
import type { BlinkerDevice } from '../../../core/model/device.model';
import type { LegacyImportRecord } from '../../../core/model/legacy-import.model';
import { DeviceV2EndpointKind, DeviceV2ValueType } from '../../../core/protocol/device-v2';
import { bindAuthSessionScope, captureAuthSessionScope } from '../../../core/services/auth-session-scope';
import { DataService } from '../../../core/services/data.service';
import { DeviceConsoleService, type DeviceConsole } from '../../../core/services/device-console.service';
import { DevicePanelService } from '../../../core/services/device-panel.service';
import { DeviceService } from '../../../core/services/device.service';
import { DeviceV2PageLayoutService } from '../../../core/services/device-v2-page-layout.service';
import { LegacyImportService } from '../../../core/services/legacy-import.service';
import { ThemeLinkService } from '../../../core/services/theme-link';
import { NativeService } from '../../../core/services/native.service';
import { NoticeService } from '../../../core/services/notice.service';
import { saveTheme, type AppTheme } from '../../../core/theme/theme';
import { ViewService } from '../../../core/services/view.service';
import { DebugService } from '../../../debug/debug.service';
import { DevicePage } from '../../../device/device.page';
import { originalDraftKey } from '../../../device/imported-layout/original-draft';
import { LayouterService } from '../../../device/layouter.service';
import { SessionLayoutPreviews } from '../../../device/v2/session-layout-previews';
import { DeviceUicPage } from './device-uic.page';
import type { InterfaceTile } from './interface-draft';
import { InterfaceGenerationService } from './interface-generation.service';

describe('AI layouts on a retained DevicePage', () => {
  afterEach(() => { TestBed.resetTestingModule(); localStorage.clear(); vi.unstubAllGlobals(); });

  const cases = (['native', 'linked', 'linked-empty'] as const).flatMap(kind =>
    [false, true].map(linkedPalette => ({ kind, linkedPalette })));
  it.each(cases)('shows both saved layouts across AI and device navigation ($kind, linked palette $linkedPalette)', { timeout: 30000 }, async ({ kind, linkedPalette }) => {
    vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: true })));
    const id = 'device_00000000-0000-4000-8000-000000000001';
    const device: BlinkerDevice = { id, deviceName: id, cloudEnabled: true,
      config: { mode: 'bbp2', broker: 'test', customName: '书桌', component: 'DeviceV2', isShared: false, disabled: false },
      data: {}, storage: {}, subject: new Subject() };
    const auth = { uuid: 'layout-owner', accessToken: 'fixture', refreshToken: 'fixture-renew', tokenType: 'bearer' };
    bindAuthSessionScope(auth as NonNullable<DataService['auth']>, captureAuthSessionScope(), () => true);
    const data = { auth, isAuthCommitted: true, authDataChanged: new Subject(), sessionEpoch: 1,
      user: { id: auth.uuid }, userDataLoader: of(true), deviceDataLoader: of(true), device: { dict: { [id]: device }, list: [id] } };
    const state: DeviceUiSnapshot = { manifestAccepted: true, manifestFingerprint: 'a'.repeat(64),
      manifestRevision: 1, stateRevision: 1, stateFresh: true, endpoints: [
        { id: 1, key: 'power', role: 'property', valueType: 'boolean', readable: true, writable: true, notifies: true,
          manifestKind: DeviceV2EndpointKind.Property, manifestType: DeviceV2ValueType.Boolean, value: false },
      ] };
    const linked: LegacyImportRecord = { sourceCollection: 'devices', sourceId: 'a'.repeat(24), logicalDeviceId: id,
      snapshot: { displayName: '书桌', layout: { format: 'layouter', data: { dashboard: [
        { type: 'btn', key: 'power', mode: 1, x: 0, y: 0, cols: 2, rows: 2, t0: '迁入时的灯' },
      ] } } } };
    if (kind === 'linked-empty') linked.snapshot.layout = { format: 'none' };
    const records = new BehaviorSubject(kind === 'native' ? [] : [linked]);
    let consoleRecord: DeviceConsole = { logicalDeviceId: id, name: '书桌', deviceType: 'WiFi',
      revision: 1, layout: null, uiConfig: {}, defaultMode: 'normal', availableModes: ['normal'],
      capabilities: { canRead: true, canCommand: true, commandEndpointKeys: null, canEditConsole: true, canManageSharing: true } };
    const save = vi.fn(async (_id, change) => consoleRecord = { ...consoleRecord, revision: consoleRecord.revision + 1,
      layout: { ...change.layout, revision: 1 }, uiConfig: change.uiConfig });
    const view = { theme: 'light' as AppTheme, setTheme: vi.fn((theme: AppTheme) => {
      view.theme = theme;
      saveTheme(theme);
    }) };
    const send = vi.fn(), nav = { navigateRoot: vi.fn() };
    let title = '';
    const generate = vi.fn(async (_prompt, source: InterfaceTile[]) => ({ summary: 'fixture',
      tiles: source.map(tile => ({ ...tile, title })) }));
    const params = convertToParamMap({ id });
    await TestBed.configureTestingModule({
      imports: [DevicePage, DeviceUicPage],
      providers: [
        provideIonicAngular({ animated: false }), provideHttpClient(), provideHttpClientTesting(),
        provideRouter([{ path: 'device/:id', component: DevicePage }, { path: 'device/:id/ai', component: DeviceUicPage }]),
        { provide: ActivatedRoute, useValue: { paramMap: of(params), snapshot: { paramMap: params,
          queryParamMap: convertToParamMap({}), data: { method: 'ai' } } } },
        { provide: DEVICE_CONSOLE_HOST, useValue: { authenticated: true, sessionVersion: 1,
          activeChanges: of(true), sessionChanges: data.authDataChanged } },
        { provide: DataService, useValue: data }, { provide: NavController, useValue: nav },
        { provide: DeviceService, useValue: {} }, { provide: DevicePanelService, useValue: {} },
        { provide: NoticeService, useValue: { showToast: vi.fn() } },
        // Mirror ViewService.setTheme: update the current theme and persist it,
        // since theme-link verifies the stored theme after a linked change.
        { provide: ViewService, useValue: view }, { provide: DebugService, useValue: { init: vi.fn(), end: vi.fn() } },
        { provide: NativeService, useValue: { vibrate: vi.fn() } }, { provide: LayouterService, useValue: { send } },
        { provide: SessionLayoutPreviews, useValue: { remember: vi.fn(), read: vi.fn(), forget: vi.fn() } },
        { provide: DeviceV2PageLayoutService, useValue: {} },
        { provide: LegacyImportService, useValue: { records, load: async () => records.value, detail: async () => linked,
          linkedLayout: () => of(records.value[0]) } },
        { provide: DeviceConsoleService, useValue: { get: async () => consoleRecord, save } },
        { provide: DeviceUiPort, useValue: { appActive: of(true), watchState: () => of(state), watchConnection: () => of('ready'),
          watchConnectivity: () => of({ activeTransport: 'cloud', cloudSessionState: 'ready' }), watchEvents: () => new Subject(),
          isBleDirect: () => false, sendCommand: send, readStoredSnapshot: async () => state,
          openConnection: (_id: string, signal: AbortSignal) => new DeviceUiConnectionScope(async () => {}, signal) } },
        { provide: InterfaceGenerationService, useValue: { generate } },
      ],
    }).compileComponents();
    const router = TestBed.inject(Router);
    const path = '/device/' + id;
    nav.navigateRoot.mockImplementation((url: string) => router.navigateByUrl(url));
    await router.navigateByUrl(path);
    let host = TestBed.createComponent(DevicePage);
    const shown = (selector: string) => host.nativeElement.querySelector(selector)?.textContent;
    const see = async (selector: string, text: string) => vi.waitFor(() => {
      host.detectChanges(); expect(shown(selector)).toContain(text);
    });
    host.detectChanges();
    const original = 'app-imported-layout app-original-tile', modern = 'app-page-layout-panel';
    if (kind === 'linked') await see(original, '迁入时的灯');
    const link = TestBed.inject(ThemeLinkService);
    if (linkedPalette) expect(link.selectDevice('natural')).toBe(true);
    const openGenerator = async () => {
      await router.navigateByUrl(path + '/ai');
      host.detectChanges();
      expect(host.componentInstance.viewActive).toBe(false);
      const editor = TestBed.createComponent(DeviceUicPage);
      editor.detectChanges();
      await vi.waitFor(() => { editor.detectChanges(); expect(editor.componentInstance.loading).toBe(false); });
      editor.nativeElement.querySelector('.preview-section').scrollIntoView = vi.fn();
      return editor;
    };
    const oldEditor = await openGenerator();
    const oldPage = oldEditor.componentInstance;
    expect(oldPage.selected).toBe('ai');
    expect(oldEditor.nativeElement.querySelector('.component-format'), oldEditor.nativeElement.textContent).toBeTruthy();
    oldEditor.nativeElement.querySelectorAll('.component-format button')[1].click(); oldEditor.detectChanges();
    expect(oldPage.originalStudio, oldEditor.nativeElement.textContent).toBeTruthy();
    title = '旧版台灯';
    await oldPage.originalStudio!.generate(); oldEditor.detectChanges();
    expect(oldPage.originalStudio!.generated).toBe(true);
    await oldPage.prepareOriginalApply();
    expect(oldPage.originalCheck?.application).toBeTruthy();
    await oldPage.confirmOriginalApply();
    expect(router.url).toBe(path);
    oldEditor.destroy();
    await see(original, '旧版台灯');
    if (linkedPalette) expect(link.deviceDefault()).toBe('natural');
    expect(save).not.toHaveBeenCalled();
    const key = originalDraftKey(kind === 'native'
      ? { kind: 'native-device' as const, logicalDeviceId: id, snapshot: { displayName: '书桌' } }
      : linked, auth)! + (kind === 'linked-empty' ? ':blank:' + id : '');
    const previous = localStorage.getItem(key);
    expect(previous).toBeTruthy();
    if (linkedPalette) expect(link.selectDevice('legacy')).toBe(true);
    const newEditor = await openGenerator();
    title = '新版台灯';
    await newEditor.componentInstance.generate();
    newEditor.detectChanges();
    expect(newEditor.componentInstance.canApply).toBe(true);
    await newEditor.componentInstance.apply();
    expect(router.url).toBe(path);
    newEditor.destroy();
    await see(modern, '新版台灯');
    if (linkedPalette) expect(link.deviceDefault()).toBe('legacy');
    expect(shown(original)).toBeUndefined();
    await router.navigateByUrl(path + '/ai'); host.detectChanges();
    await router.navigateByUrl(path);
    await see(modern, '新版台灯');
    expect(localStorage.getItem(key)).toBe(previous);
    for (const style of ['natural', 'electronic', 'dark'] as const) {
      host.componentInstance.selectOriginalTheme();
      await see(original, '旧版台灯');
      await router.navigateByUrl(path + '/ai'); host.detectChanges();
      await router.navigateByUrl(path);
      await see(original, '旧版台灯');
      host.componentInstance.selectDeviceTheme(style);
      await see(modern, '新版台灯');
      expect(host.componentInstance.deviceTheme).toBe(style);
    }
    // Recreate the device host with the same account and device directory.
    // No fields from the previous Angular component may be needed for either board.
    host.destroy();
    host = TestBed.createComponent(DevicePage);
    await see(modern, '新版台灯');
    expect(host.componentInstance.deviceTheme).toBe('dark');
    host.componentInstance.selectOriginalTheme();
    await see(original, '旧版台灯');
    host.destroy();
    host = TestBed.createComponent(DevicePage);
    await see(original, '旧版台灯');
    host.componentInstance.selectDeviceTheme('natural');
    await see(modern, '新版台灯');
    expect(generate).toHaveBeenCalledTimes(2);
    expect(save).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem(key)).toBe(previous);
    expect(send).not.toHaveBeenCalled();
    host.destroy();
  });
});
