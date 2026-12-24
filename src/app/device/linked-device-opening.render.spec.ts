import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { provideRouter } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import { provideIonicAngular } from '@ionic/angular/standalone';
import { provideTranslateService } from '@ngx-translate/core';
import { BehaviorSubject, NEVER, of, Subject } from 'rxjs';
import { API } from '../configs/api.config';
import { DEVICE_CONSOLE_HOST } from '../core/device-v2/console-host';
import { DeviceUiPort } from '../core/device-v2/device-ui.port';
import { DataService } from '../core/services/data.service';
import { DeviceConsoleService } from '../core/services/device-console.service';
import { DevicePanelService } from '../core/services/device-panel.service';
import { DeviceV2PageLayoutService } from '../core/services/device-v2-page-layout.service';
import { DeviceService } from '../core/services/device.service';
import { LegacyDeviceThemeService } from '../core/services/legacy-device-theme.service';
import { LegacyImportService } from '../core/services/legacy-import.service';
import { previewKey, rememberPreview } from '../core/services/legacy-layout-preview';
import { NoticeService } from '../core/services/notice.service';
import { ViewService } from '../core/services/view.service';
import { DebugService } from '../debug/debug.service';
import { getDeviceRoute } from '../home/components/deviceblock-list/device-navigation';
import { DevicePage } from './device.page';
import { DeviceV2Page } from './v2/device-v2.page';

const id = 'device_11111111-1111-4111-8111-111111111111';
const source = { logicalDeviceId: id, sourceCollection: 'devices' as const, sourceId: 'c'.repeat(24) };
const summary = { ...source, snapshot: { displayName: '客厅照明', layout: { format: 'layouter' } } };
const board = (key: string) => ({ ...source, snapshot: { ...summary.snapshot, layout: {
  format: 'layouter', data: { dashboard: [{ type: 'tex', key, t0: '照明', x: 0, y: 0, cols: 4, rows: 1 }] },
} } });

// Reproduce the home card route with the real dynamic shell and a completed
// inventory. Hold both the detail response and the device connection open.
async function open(cached: boolean, modern = false) {
  const detail = new Subject<unknown>();
  const get = vi.fn().mockReturnValueOnce(of({ status: 200, data: { items: [summary], nextCursor: null } }))
    .mockReturnValueOnce(detail);
  const device = { id, deviceName: id, data: {}, subject: new Subject(),
    config: { mode: 'bbp2', customName: '设备', component: 'DeviceV2' } };
  const data = { auth: { uuid: 'opening-owner', accessToken: 'fixture' }, sessionEpoch: 1,
    authDataChanged: new Subject<void>(), deviceDataLoader: new BehaviorSubject(true), device: { dict: { [id]: device } } };
  const sendCommand = vi.fn(), save = vi.fn();
  const port = { appActive: new BehaviorSubject(true), isBleDirect: () => false, sendCommand,
    watchConnection: () => of('connecting'), watchConnectivity: () => NEVER, watchState: () => NEVER, watchEvents: () => NEVER,
    openConnection: (_id: string, signal: AbortSignal) => ({ signal, ready: new Promise<void>(() => {}),
      closed: new Promise<void>(resolve => signal.addEventListener('abort', () => resolve())), close: vi.fn() }) };
  await TestBed.configureTestingModule({ imports: [DevicePage], providers: [
    provideRouter([{ path: 'device/:id', component: DevicePage }]), provideIonicAngular({ animated: false }),
    provideTranslateService(), { provide: DataService, useValue: data }, { provide: HttpClient, useValue: { get } },
    { provide: DeviceService, useValue: {} }, { provide: DevicePanelService, useValue: {} },
    { provide: DebugService, useValue: { init: vi.fn(), end: vi.fn() } }, { provide: ViewService, useValue: {} },
    { provide: NoticeService, useValue: {} }, { provide: DeviceUiPort, useValue: port },
    { provide: DeviceV2PageLayoutService, useValue: { get: async () => null, save } },
    { provide: DeviceConsoleService, useValue: {} }, LegacyImportService, LegacyDeviceThemeService,
    { provide: DEVICE_CONSOLE_HOST, useValue: { authenticated: true, get sessionVersion() { return data.sessionEpoch; } } },
  ] }).compileComponents();
  if (cached) rememberPreview(previewKey(data.auth, API.ACCOUNT.LEGACY_IMPORTS), source, board('saved'));
  if (modern) {
    const themes = TestBed.inject(LegacyDeviceThemeService);
    // A native preference from before association must not override the linked source.
    expect(themes.saveNative(id, 'legacy')).toBe(true);
    expect(themes.save(source, 'modern')).toBe(true);
  }
  await TestBed.inject(LegacyImportService).load();
  const harness = await RouterTestingHarness.create();
  const shell = await harness.navigateByUrl(getDeviceRoute(id).join('/'), DevicePage);
  const root = harness.routeNativeElement!;
  const child: DeviceV2Page = harness.routeDebugElement!.query(By.directive(DeviceV2Page)).componentInstance;
  expect(get).toHaveBeenCalledTimes(2);
  return { detail, root, shell, child, sendCommand, save, data, get };
}

describe('opening a linked 2.0 device from the home list', () => {
  afterEach(() => { TestBed.resetTestingModule(); localStorage.clear(); });

  it('mounts the saved read-only board on entry and updates the same view once the live detail arrives', { timeout: 20000 }, async () => {
    const { detail, root, shell, child, sendCommand, save, get } = await open(true);
    const original = root.querySelector('app-imported-layout');
    expect(original?.querySelector('[data-key="saved"]')).toBeTruthy();
    expect(shell.originalDeviceHeader).toBe(true);
    expect(root.querySelector('ion-header, .connection-empty, .original-opening')).toBeNull();
    expect(child.originalEditor?.controlEnabled).toBe(false);
    expect(child.beginPanelEdit()).toBe(false);
    detail.next({ status: 200, data: board('current') });
    await vi.waitFor(() => expect(original?.querySelector('[data-key="current"]')).toBeTruthy());
    expect(root.querySelector('app-imported-layout')).toBe(original);
    expect(child.legacyRecord?.previewOnly).toBeUndefined();
    expect(original?.querySelector('[data-key="saved"]')).toBeNull();
    expect(sendCommand).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('keeps the legacy title and a back action without a cached board, then retires it on denial', async () => {
    const { root, shell, child, detail } = await open(false);
    expect(shell.originalDeviceHeader).toBe(true);
    expect(root.querySelector('.original-opening strong')?.textContent).toBe(summary.snapshot.displayName);
    expect(root.querySelector('.original-opening ion-back-button')).toBeTruthy();
    expect(root.querySelector('.original-opening [role=status]')?.textContent).toContain('正在加载');
    expect(root.querySelector('ion-header, app-imported-layout, .connection-empty')).toBeNull();
    expect(child.beginPanelEdit()).toBe(false);
    detail.error(new HttpErrorResponse({ status: 403 }));
    await vi.waitFor(() => expect(root.querySelector('ion-header')).toBeTruthy());
    expect(root.querySelector('.original-opening, app-imported-layout')).toBeNull();
    expect(shell.originalDeviceHeader).toBe(false);
  });

  it.each([false, true])('honors the saved modern theme with cached=%s', async cached => {
    const { root, shell, child, detail } = await open(cached, true);
    expect(shell.originalDeviceHeader).toBe(false);
    expect(root.querySelector('.original-opening, app-imported-layout')).toBeNull();
    detail.next({ status: 200, data: board('current') });
    await vi.waitFor(() => expect(child.hasOriginal && !child.legacyRecord?.previewOnly).toBe(true));
    expect(root.querySelector('ion-header')).toBeTruthy();
    expect(root.querySelector('.original-opening, app-imported-layout')).toBeNull();
  });

  it.each([false, true])('withdraws the initial view on account change and ignores late detail with cached=%s', async cached => {
    const { root, detail, data, child } = await open(cached);
    expect(root.querySelector('.original-opening, app-imported-layout')).toBeTruthy();
    data.auth.uuid = 'another-owner';
    data.sessionEpoch++;
    data.authDataChanged.next();
    detail.next({ status: 200, data: board('stale') });
    await vi.waitFor(() => expect(root.querySelector('.original-opening, app-imported-layout')).toBeNull());
    expect(child.legacyRecord).toBeUndefined();
    expect(root.textContent).not.toContain(summary.snapshot.displayName);
  });
});
