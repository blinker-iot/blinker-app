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
import { originalDraftKey } from './imported-layout/original-draft';
import { DeviceV2Page } from './v2/device-v2.page';

const id = 'device_11111111-1111-4111-8111-111111111111';
const source = { logicalDeviceId: id, sourceCollection: 'devices' as const, sourceId: 'c'.repeat(24) };
const summary = { ...source, snapshot: { displayName: '客厅照明', layout: { format: 'layouter' } } };
const board = (key: string, title = '照明') => ({ ...source, snapshot: { ...summary.snapshot, layout: {
  format: 'layouter', data: { dashboard: [{ type: 'tex', key, t0: title, x: 0, y: 0, cols: 4, rows: 1 }] },
} } });

// Reproduce the home card route with the real dynamic shell and a completed
// inventory. Hold both the detail response and the device connection open.
async function open(cached: boolean, modern = false, tail?: Subject<unknown>) {
  const detail = new Subject<unknown>();
  const get = vi.fn().mockReturnValueOnce(of({ status: 200, data: { items: [summary], nextCursor: tail ? 'next' : null } }));
  if (tail) get.mockReturnValueOnce(tail);
  get.mockReturnValueOnce(detail);
  const device = { id, deviceName: id, data: {}, subject: new Subject(),
    config: { mode: 'bbp2', customName: '设备', component: 'DeviceV2' } };
  const data = { auth: { uuid: 'opening-owner', accessToken: 'fixture' }, sessionEpoch: 1,
    getDevice: (requested: string) => requested === id ? device : undefined,
    authDataChanged: new Subject<void>(), deviceDataLoader: new BehaviorSubject(true), device: { dict: { [id]: device } } };
  const sendCommand = vi.fn(), save = vi.fn(), state = new Subject<unknown>();
  const port = { appActive: new BehaviorSubject(true), isBleDirect: () => false, sendCommand,
    watchConnection: () => of('connecting'), watchConnectivity: () => NEVER, watchState: () => state, watchEvents: () => NEVER,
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
  const directory = TestBed.inject(LegacyImportService).load();
  if (tail) await vi.waitFor(() => expect(get).toHaveBeenCalledTimes(2));
  else await directory;
  const harness = await RouterTestingHarness.create();
  const shell = await harness.navigateByUrl(getDeviceRoute(id).join('/'), DevicePage);
  const root = harness.routeNativeElement!;
  const child: DeviceV2Page = harness.routeDebugElement!.query(By.directive(DeviceV2Page)).componentInstance;
  expect(get).toHaveBeenCalledTimes(2);
  return { detail, root, shell, child, sendCommand, save, data, get, state, directory };
}

async function editLiveBoard() {
  const page = await open(true);
  const { detail, root, child, get, data } = page;
  detail.next({ status: 200, data: board('current') });
  await vi.waitFor(() => expect(root.querySelector('[data-key="current"]')).toBeTruthy());
  root.querySelector<HTMLButtonElement>('.quick-edit')!.click();
  await vi.waitFor(() => expect(root.querySelector('.save-layout')).toBeTruthy());
  const editor = child.originalEditor!;
  editor.cells[0].widget['t0'] = '本机草稿';
  expect(editor.hasUnsavedChanges).toBe(true);
  const key = originalDraftKey(child.legacyRecord!, data.auth)!;
  const refresh = async (next: unknown, row = summary) => {
    get.mockReturnValueOnce(of({ status: 200, data: { items: [row], nextCursor: null } }))
      .mockReturnValueOnce(of({ status: 200, data: next }));
    await TestBed.inject(LegacyImportService).refreshLinkedLayout(id);
  };
  return { ...page, editor, key, refresh };
}

describe('opening a linked 2.0 device from the home list', () => {
  afterEach(() => { TestBed.resetTestingModule(); localStorage.clear(); });

  it('opens the confirmed card title during pagination without showing native controls or requesting detail early', async () => {
    const tail = new Subject<unknown>();
    const { root, shell, child, get, directory, detail, sendCommand } = await open(false, false, tail);
    expect(root.querySelector('.original-opening strong')?.textContent).toBe(summary.snapshot.displayName);
    expect(shell.originalDeviceHeader).toBe(true);
    expect(root.querySelector('ion-header, .connection-empty, app-imported-layout, app-page-layout-panel')).toBeNull();
    expect(child.beginPanelEdit()).toBe(false);
    expect(child.legacyRecord).toBeUndefined();
    expect(TestBed.inject(LegacyImportService).records.value).toEqual([]);
    expect(get).toHaveBeenCalledTimes(2);
    tail.next({ status: 200, data: { items: [], nextCursor: null } });
    await directory;
    expect(get).toHaveBeenCalledTimes(3);
    expect(root.querySelector('.original-opening strong')?.textContent).toBe(summary.snapshot.displayName);
    detail.next({ status: 200, data: board('current') });
    await vi.waitFor(() => expect(root.querySelector('app-imported-layout [data-key="current"]')).toBeTruthy());
    expect(sendCommand).not.toHaveBeenCalled();
  });

  it('withdraws a provisional title if a later page makes the link ambiguous', async () => {
    const tail = new Subject<unknown>();
    const { root, shell, get, directory } = await open(false, false, tail);
    expect(shell.originalDeviceHeader).toBe(true);
    tail.next({ status: 200, data: { items: [{ ...summary, sourceId: 'd'.repeat(24) }], nextCursor: null } });
    await directory;
    await vi.waitFor(() => expect(root.querySelector('ion-header')).toBeTruthy());
    expect(root.querySelector('.original-opening, app-imported-layout')).toBeNull();
    expect(get).toHaveBeenCalledTimes(2);
  });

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

  it('preserves edits on a conflicting detail, blocks stale saves and shows the newest layout after cancel', async () => {
    const { child, editor, key, root, refresh, get, sendCommand, save } = await editLiveBoard();
    const record = child.legacyRecord;
    await refresh(board('current', '新标题'));
    expect(child.editingOriginal).toBe(true);
    expect(child.legacyRecord).toBe(record);
    expect(child.originalEditor).toBe(editor);
    expect(editor.cells[0].widget['t0']).toBe('本机草稿');
    expect(root.querySelector('[role="alert"]')?.textContent).toContain('放弃');
    expect(root.querySelector<HTMLButtonElement>('.save-layout')?.disabled).toBe(true);
    editor.save();
    expect(editor.hasUnsavedChanges).toBe(true);
    expect(localStorage.getItem(key)).toBeNull();
    await refresh(board('latest'));
    expect(editor.cells[0].widget['t0']).toBe('本机草稿');
    root.querySelector<HTMLButtonElement>('.cancel-layout')!.click();
    await vi.waitFor(() => expect(root.querySelector('[data-key="latest"]')).toBeTruthy());
    expect(child.editingOriginal).toBe(false);
    expect(root.querySelector('[role="alert"]')).toBeNull();
    expect(get).toHaveBeenCalledTimes(6);
    expect(sendCommand).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
  });

  it('allows a local save after a metadata-only refresh', async () => {
    const { editor, key, root, refresh } = await editLiveBoard();
    const next = board('current');
    next.snapshot.displayName = '新名称';
    await refresh(next);
    expect(root.querySelector<HTMLButtonElement>('.save-layout')?.disabled).toBe(false);
    editor.save();
    expect(editor.editing).toBe(false);
    expect(localStorage.getItem(key)).toContain('本机草稿');
  });

  it('removes the conflict if a later detail restores the exact baseline', async () => {
    const { editor, key, root, refresh } = await editLiveBoard();
    await refresh(board('replacement'));
    expect(root.querySelector<HTMLButtonElement>('.save-layout')?.disabled).toBe(true);
    await refresh(board('current'));
    expect(root.querySelector<HTMLButtonElement>('.save-layout')?.disabled).toBe(false);
    editor.save();
    expect(localStorage.getItem(key)).toContain('本机草稿');
  });

  it.each(['account', 'access', 'disabled', 'reassignment'])('retires even a conflicted edit on %s change', async reason => {
    const { child, data, root, refresh, key, state } = await editLiveBoard();
    await refresh(board('deferred'));
    expect(child.editingOriginal).toBe(true);
    if (reason === 'account') {
      data.auth.uuid = 'another-owner';
      data.sessionEpoch++;
      data.authDataChanged.next();
    } else if (reason === 'access') {
      state.next({ ...child.snapshot, accessInvalidated: true });
    } else if (reason === 'disabled') {
      const disabled = board('disabled');
      await refresh({ ...disabled, snapshot: { ...disabled.snapshot, disabled: true } });
    } else {
      const sourceId = 'd'.repeat(24);
      await refresh({ ...board('other'), sourceId }, { ...summary, sourceId });
      await vi.waitFor(() => expect(root.querySelector('[data-key="other"]')).toBeTruthy());
    }
    await vi.waitFor(() => expect(root.querySelector('.save-layout, [role="alert"].save-error')).toBeNull());
    expect(child.editingOriginal).toBe(false);
    expect(root.querySelector('[data-key="current"], [data-key="deferred"]')).toBeNull();
    expect(localStorage.getItem(key)).toBeNull();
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

  it('keeps the current screen when an independent menu switch fails and lets the user retry', async () => {
    const { root, child, detail, sendCommand, save } = await open(false);
    detail.next({ status: 200, data: board('current') });
    await vi.waitFor(() => expect(root.querySelector('[data-key="current"]')).toBeTruthy());
    expect(child.canLinkHomeTheme).toBe(false);
    const themes = TestBed.inject(LegacyDeviceThemeService);
    const persist = vi.spyOn(themes, 'save').mockReturnValueOnce(false);
    const editor = child.originalEditor;
    root.querySelector<HTMLButtonElement>('.more')!.click();
    const switchButton = () => root.querySelector<HTMLButtonElement>('.original-menu button.original-action');
    await vi.waitFor(() => expect(switchButton()?.textContent).toContain('切换新版界面'));
    switchButton()!.click();
    await vi.waitFor(() => expect(root.querySelector('.original-menu [role="alert"]')?.textContent).toContain('未能保存主题'));
    expect(persist).toHaveBeenCalledExactlyOnceWith(child.legacyRecord!, 'modern');
    expect(child.originalEditor).toBe(editor);
    expect(child.showOriginal).toBe(true);
    expect(themes.read(source)).toBe('legacy');

    switchButton()!.click();
    await vi.waitFor(() => expect(root.querySelector('app-imported-layout')).toBeNull());
    expect(themes.read(source)).toBe('modern');
    expect(root.textContent).not.toContain('未能保存主题');
    persist.mockReturnValueOnce(false);
    expect(child.selectOriginalTheme()).toBe(false);
    expect(child.showOriginal).toBe(false);
    expect(themes.read(source)).toBe('modern');
    expect(child.selectOriginalTheme()).toBe(true);
    await vi.waitFor(() => expect(root.querySelector('[data-key="current"]')).toBeTruthy());
    expect(themes.read(source)).toBe('legacy');
    expect(sendCommand).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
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
