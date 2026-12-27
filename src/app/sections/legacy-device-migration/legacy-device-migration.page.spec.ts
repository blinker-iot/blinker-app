import 'zone.js';
import { provideZoneChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, convertToParamMap, provideRouter } from '@angular/router';
import { NavController, provideIonicAngular } from '@ionic/angular/standalone';
import { DataService } from '../../core/services/data.service';
import { LegacyDeviceThemeService } from '../../core/services/legacy-device-theme.service';
import { LegacyImportService } from '../../core/services/legacy-import.service';
import { HttpErrorResponse } from '@angular/common/http';
import { BehaviorSubject, firstValueFrom, Subject } from 'rxjs';
import type { LegacyImportRecord, LegacySource } from '../../core/model/legacy-import.model';
import { LegacyDeviceMigrationPage } from './legacy-device-migration.page';
import { takeLegacyKeyRequest } from './legacy-key-request';

const item = { sourceCollection: 'devices', sourceId: 'a'.repeat(24), snapshot: { deviceName: 'old', displayName: 'Lamp' } };
const previewPage = (nextPage: number | null) => ({
  authorization: 'opaque', items: [item], issues: [], nextPage,
  previewComplete: nextPage === null, total: 1, expiresAt: Date.now() + 60000,
});
function harness(alerts?: import('@ionic/angular/standalone').AlertController) {
  const imports = { preview: vi.fn(), sync: vi.fn(), records: new BehaviorSubject<LegacyImportRecord[]>([]),
    displayInvalidated: new Subject<LegacySource | null>() };
  const router = { lastSuccessfulNavigation: vi.fn() };
  const themes = { read: vi.fn().mockReturnValue('legacy'), save: vi.fn().mockReturnValue(true), saveBatch: vi.fn().mockReturnValue(true) };
  const data = { auth: { accessToken: 'test', uuid: 'owner' }, sessionEpoch: 1, authDataChanged: new Subject<void>(),
    user: { id: 'owner' }, userDataLoader: new BehaviorSubject(true),
    deviceDataLoader: new BehaviorSubject(true), ownedDeviceCount: 0 as number | null,
    isAuthCommitted: true, authCommitCompleted: new Subject<number>(),
    device: { list: [] as string[], dict: {} as Record<string, { deviceName: string; config: { isShared: boolean; disabled: boolean } }> } };
  const nav = { navigateRoot: vi.fn().mockResolvedValue(true), navigateForward: vi.fn().mockResolvedValue(true) };
  const page = new LegacyDeviceMigrationPage(imports as any, data as any,
    { snapshot: { paramMap: new Map() } } as any, nav as any, router as any, undefined, themes as any, alerts, { applyImport: vi.fn().mockReturnValue(true) } as any);
  page.phone = '13800000000';
  page.password = 'not-a-real-password';
  return { page, imports, data, router, nav, themes };
}

function pendingDetail() {
  const source: LegacySource = { sourceCollection: 'devices', sourceId: item.sourceId };
  const layout = { format: 'dashboard', data: { dashboard: [{ type: 'tex', key: 'cached-lamp', t0: '客厅灯' }] } };
  const cached: LegacyImportRecord = { ...source, logicalDeviceId: 'device_old', previewOnly: true,
    snapshot: { displayName: '本机旧界面', disabled: true, layout } };
  const live: LegacyImportRecord = { ...source, snapshot: { ...item.snapshot, layout } };
  const late = new Subject<LegacyImportRecord>();
  const imports = { cachedLayout: vi.fn().mockReturnValueOnce(cached), displayInvalidated: new Subject<LegacySource | null>(),
    detail: vi.fn().mockReturnValueOnce(firstValueFrom(late)).mockResolvedValue(live) };
  const data = { auth: { uuid: 'owner', accessToken: 'test' }, sessionEpoch: 1, authDataChanged: new Subject<void>() };
  const nav = { navigateRoot: vi.fn(), navigateForward: vi.fn() };
  const params = convertToParamMap({ collection: source.sourceCollection, sourceId: source.sourceId });
  const route = { snapshot: { paramMap: params }, paramMap: new BehaviorSubject(params) };
  return { source, cached, live, late, imports, data, nav, route };
}

describe('legacy device automatic import', () => {
  it('directs an inactive receiving account to the current profile and preserves the successful import and theme picker', async () => {
    const { data, imports, page: unused, nav } = harness();
    unused.ngOnDestroy();
    const saved: LegacyImportRecord = { ...item, sourceCollection: 'devices' };
    const other = { ...saved, sourceId: 'b'.repeat(24), snapshot: { displayName: '花架' } };
    const failure = { sourceCollection: 'devices', sourceId: other.sourceId, code: 'LEGACY_DEVICE_OWNER_INACTIVE' };
    imports.preview.mockResolvedValue({ ...previewPage(null), items: [saved, other], total: 2 });
    imports.records.next([saved]);
    imports.sync.mockResolvedValue({ results: [{ record: saved }, failure], nextOffset: null,
      summary: { total: 2, processed: 2, failed: 1, saved: 1, complete: false, incomplete: 0 } });
    await TestBed.configureTestingModule({ imports: [LegacyDeviceMigrationPage], providers: [
      provideRouter([]), provideIonicAngular({ animated: false }),
      { provide: DataService, useValue: data }, { provide: LegacyImportService, useValue: imports },
      { provide: NavController, useValue: nav },
    ] }).compileComponents();
    const fixture = TestBed.createComponent(LegacyDeviceMigrationPage);
    const page = fixture.componentInstance;
    const root: HTMLElement = fixture.nativeElement;
    page.phone = '13800000000';
    page.password = 'fixture';
    await page.sync();
    fixture.detectChanges();
    expect(page.conflicts).toBe(0);
    expect(page.issueText(failure)).toContain('重新登录同一账号');
    expect(root.querySelector('.ownership-help')?.textContent).toContain('核对新版账号');
    expect(root.querySelector('.ownership-help a')?.getAttribute('href')).toBe('/home/profile');
    expect(root.textContent).not.toMatch(/重新填写旧版账号|重新验证并同步|首次迁入|LEGACY_DEVICE_OWNER_INACTIVE/);
    expect(root.querySelector('.primary')?.textContent).toContain('为已保存的 1 台设置主题');
    await page.chooseBatch();
    expect(page.themeCount).toBe(1);
    await page.sync();
    expect(imports.sync).toHaveBeenCalledOnce();
    fixture.destroy();
  });

  it('shows the masked receiving profile and explains a partial ownership conflict without hiding the saved card', async () => {
    const { data, imports, page: unused, nav } = harness();
    unused.ngOnDestroy();
    data.user.id = '';
    const second = { ...item, sourceId: 'b'.repeat(24), snapshot: { displayName: '花架' } };
    imports.preview.mockResolvedValueOnce({ ...previewPage(1), total: 2 })
      .mockResolvedValueOnce({ ...previewPage(null), total: 2, items: [second] });
    const conflict = { sourceCollection: 'devices', sourceId: item.sourceId, code: 'LEGACY_DEVICE_OWNERSHIP_CONFLICT' };
    imports.sync.mockResolvedValue({ results: [conflict, { record: second }], nextOffset: null,
      summary: { total: 2, processed: 2, failed: 1, saved: 1, complete: false, incomplete: 0 } });
    await TestBed.configureTestingModule({ imports: [LegacyDeviceMigrationPage], providers: [
      provideZoneChangeDetection(), provideRouter([]), provideIonicAngular({ animated: false }),
      { provide: DataService, useValue: data }, { provide: LegacyImportService, useValue: imports },
      { provide: NavController, useValue: nav },
    ] }).compileComponents();
    const fixture = TestBed.createComponent(LegacyDeviceMigrationPage);
    const page = fixture.componentInstance;
    const root: HTMLElement = fixture.nativeElement;
    fixture.detectChanges();
    expect(root.querySelector<HTMLButtonElement>('button[type=submit]')?.disabled).toBe(true);
    expect(root.querySelector('.destination')?.textContent).toContain('核对新版账号');
    Object.assign(data, { user: { id: 'owner', phone: '13912345678', nickname: 'aily-test1234', subscriptionPlan: { status: 'active', name: 'free' } } });
    data.userDataLoader.next(true);
    fixture.detectChanges();
    expect(root.querySelector('.destination')?.textContent).toContain('Free · •••• 5678 · aily-…1234');
    expect(root.textContent).not.toContain('aily-test1234');
    expect(root.textContent).not.toContain('13912345678');
    expect(root.textContent).toContain('全部自有设备');
    page.phone = '13800000000';
    page.password = 'fixture';
    data.isAuthCommitted = false;
    data.authDataChanged.next();
    fixture.detectChanges();
    expect(root.querySelector<HTMLButtonElement>('button[type=submit]')?.disabled).toBe(true);
    expect(root.textContent).toContain('正在保存新版登录状态');
    data.isAuthCommitted = true;
    data.authCommitCompleted.next(data.sessionEpoch);
    fixture.detectChanges();
    expect(root.querySelector<HTMLButtonElement>('button[type=submit]')?.disabled).toBe(false);
    expect(root.textContent).not.toContain('正在保存新版登录状态');
    expect(imports.preview).not.toHaveBeenCalled();
    await page.sync();
    fixture.detectChanges();
    expect(page.conflicts).toBe(1);
    expect(page.failureName(page.syncResult!.results[0])).toBe('Lamp');
    expect(root.querySelector('.ownership-help')?.textContent).toContain('首次迁入的新版账号');
    expect(root.querySelector('.ownership-help a')?.getAttribute('href')).toBe('/home/profile');
    expect(root.querySelector('.primary')?.textContent).toContain('为已保存的 1 台设置主题');
    expect(root.textContent).not.toContain('13800000000');
    expect(root.textContent).not.toContain('LEGACY_DEVICE_OWNERSHIP_CONFLICT');
    expect(imports.sync).toHaveBeenCalledOnce();
    data.auth.uuid = 'other';
    data.authDataChanged.next();
    fixture.detectChanges();
    expect(root.textContent).not.toContain('5678');
    expect(page.syncResult).toBeUndefined();
    fixture.destroy();
  });

  it('does not verify the old account before the receiving login is saved', async () => {
    const { page, data, imports } = harness();
    data.isAuthCommitted = false;
    await page.sync();
    expect(imports.preview).not.toHaveBeenCalled();
    expect(imports.sync).not.toHaveBeenCalled();
    expect(page.step).toBe(1);
    data.isAuthCommitted = true;
    data.authCommitCompleted.next(data.sessionEpoch);
    expect(imports.preview).not.toHaveBeenCalled();
    page.ngOnDestroy();
  });

  it.each(['list', 'save', 'next'])('pauses before %s and resumes only the pending step after login persistence', async stop => {
    const { page, data, imports } = harness();
    imports.preview.mockImplementationOnce(async () => {
      if (stop !== 'next') data.isAuthCommitted = false;
      return previewPage(stop === 'list' ? 1 : null);
    }).mockResolvedValueOnce(previewPage(null));
    const saved = { results: [item], nextOffset: null, summary: { complete: true }, expiresAt: Date.now() + 60000 };
    imports.sync.mockImplementationOnce(async () => {
      if (stop !== 'next') return saved;
      data.isAuthCommitted = false;
      return { ...saved, nextOffset: 1, summary: { complete: false, saved: 1 } };
    }).mockResolvedValueOnce(saved);

    await page.sync();
    expect(page.step).toBe(2);
    expect(page.error).toContain('登录');
    expect(page.password).toBe('');
    expect(imports.preview).toHaveBeenCalledTimes(1);
    if (stop === 'next') expect(page.syncResult?.nextOffset).toBe(1);
    await page.sync();
    data.isAuthCommitted = true;
    data.authCommitCompleted.next(data.sessionEpoch);
    expect(imports.sync).toHaveBeenCalledTimes(stop === 'next' ? 1 : 0);
    expect(imports.preview).toHaveBeenCalledTimes(1);

    await page.sync();
    expect(imports.preview).toHaveBeenCalledTimes(stop === 'list' ? 2 : 1);
    expect(imports.sync.mock.calls).toEqual(stop === 'next' ? [['opaque', 0], ['opaque', 1]] : [['opaque', 0]]);
    expect(page.syncResult?.results).toHaveLength(stop === 'next' ? 2 : 1);
    expect(page.step).toBe(3);
    page.ngOnDestroy();
  });

  it('never requests another page with a preview that expired while login was being saved', async () => {
    const { page, data, imports } = harness();
    imports.preview.mockImplementationOnce(async () => {
      data.isAuthCommitted = false;
      return previewPage(1);
    });
    await page.sync();
    expect(page.step).toBe(2);
    page.preview!.expiresAt = Date.now() - 1;
    data.isAuthCommitted = true;
    data.authCommitCompleted.next(data.sessionEpoch);
    await page.sync();
    expect(page.error).toContain('授权已失效');
    expect(page.step).toBe(1);
    expect(page.preview).toBeUndefined();
    expect(page.password).toBe('');
    expect(imports.preview).toHaveBeenCalledTimes(1);
    expect(imports.sync).not.toHaveBeenCalled();
    page.ngOnDestroy();
  });

  it('clears a paused import when a different receiving account signs in', async () => {
    const { page, data, imports } = harness();
    imports.preview.mockResolvedValue(previewPage(null));
    imports.sync.mockImplementationOnce(async () => {
      data.isAuthCommitted = false;
      return { results: [item], nextOffset: 1, summary: { saved: 1 }, expiresAt: Date.now() + 60000 };
    });
    await page.sync();
    expect(page.syncResult?.nextOffset).toBe(1);
    const oldEpoch = data.sessionEpoch;
    data.sessionEpoch++;
    data.auth.uuid = data.user.id = 'another';
    data.authDataChanged.next();
    data.authCommitCompleted.next(oldEpoch);
    data.isAuthCommitted = true;
    data.authCommitCompleted.next(data.sessionEpoch);
    await page.sync();
    expect(page.step).toBe(1);
    expect(page.syncResult).toBeUndefined();
    expect(page.phone).toBe('');
    expect(page.password).toBe('');
    expect(imports.sync).toHaveBeenCalledTimes(1);
    page.ngOnDestroy();
  });

  it('keeps a final receipt even if the same login is being saved as it arrives', async () => {
    const { page, data, imports } = harness();
    imports.preview.mockResolvedValue(previewPage(null));
    imports.sync.mockImplementationOnce(async () => {
      data.isAuthCommitted = false;
      return { results: [item], nextOffset: null, summary: { complete: true, saved: 1 }, expiresAt: Date.now() + 60000 };
    });
    await page.sync();
    expect(page.step).toBe(3);
    expect(page.syncResult?.summary.saved).toBe(1);
    data.isAuthCommitted = true;
    data.authCommitCompleted.next(data.sessionEpoch);
    await page.sync();
    expect(imports.sync).toHaveBeenCalledTimes(1);
    page.ngOnDestroy();
  });

  it.each(['', 'prior'])('blocks sync with a missing or mismatched profile %s', async id => {
    const { page, data, imports } = harness();
    data.user.id = id;
    expect(page.accountReady).toBe(false);
    await page.sync();
    expect(page.password).toBe('');
    expect(page.error).toContain('核对新版账号');
    expect(imports.preview).not.toHaveBeenCalled();
    expect(imports.sync).not.toHaveBeenCalled();
    page.ngOnDestroy();
  });

  it('warns before leaving a pending save, and releases the guard when signing out', async () => {
    let done!: (value: { role: string }) => void;
    const answer = new Promise<{ role: string }>(resolve => { done = resolve; });
    const alert = { present: vi.fn(), onDidDismiss: () => answer, dismiss: vi.fn(() => done({ role: 'reset' })) };
    const create = vi.fn().mockResolvedValue(alert);
    const { page, data, imports } = harness({ create } as any);
    let complete!: (value: unknown) => void;
    imports.preview.mockResolvedValue(previewPage(null));
    imports.sync.mockImplementation(() => new Promise(resolve => { complete = resolve; }));
    const running = page.sync();
    await vi.waitFor(() => expect(imports.sync).toHaveBeenCalledOnce());
    const leaving = page.canDeactivate();
    expect(page.canDeactivate()).toBe(leaving);
    await vi.waitFor(() => expect(alert.present).toHaveBeenCalledOnce());
    expect(create.mock.calls[0][0].message).toContain('不会撤回');
    data.auth.accessToken = '';
    data.authDataChanged.next();
    expect(await leaving).toBe(true);
    complete({ results: [], nextOffset: 1, summary: {} });
    await running;
    expect(imports.sync).toHaveBeenCalledOnce();
    expect(page.syncResult).toBeUndefined();
    page.ngOnDestroy();
  });

  it.each(['leave', 'cancel'])('respects %s before starting another batch', async role => {
    const alert = { present: vi.fn(), onDidDismiss: async () => ({ role }), dismiss: vi.fn() };
    const { page, imports } = harness({ create: async () => alert } as any);
    const first = new Subject<unknown>();
    imports.preview.mockResolvedValue({ ...previewPage(null), total: 2 });
    imports.sync.mockReturnValueOnce(firstValueFrom(first)).mockResolvedValueOnce({
      results: [{ record: item }], nextOffset: null, summary: { saved: 2, failed: 0 },
    });
    const running = page.sync();
    await vi.waitFor(() => expect(imports.sync).toHaveBeenCalledOnce());
    expect(await page.canDeactivate()).toBe(role === 'leave');
    first.next({ results: [{ record: item }], nextOffset: 1, expiresAt: Date.now() + 60000, summary: { saved: 1 } });
    await running;
    expect(imports.sync).toHaveBeenCalledTimes(role === 'leave' ? 1 : 2);
    expect(page.syncResult?.summary.saved).toBe(role === 'leave' ? undefined : 2);
    page.ngOnDestroy();
  });

  it('keeps confirmed saves visible when a later page can no longer be resumed', async () => {
    const { page, imports } = harness();
    imports.preview.mockResolvedValue({ ...previewPage(null), total: 2 });
    imports.sync.mockResolvedValueOnce({ results: [{ record: item }], nextOffset: 1, expiresAt: Date.now() + 60000,
      summary: { total: 2, processed: 1, saved: 1, failed: 0, incomplete: 0, complete: false } })
      .mockRejectedValueOnce(new HttpErrorResponse({ status: 400, error: { errorCode: 'LEGACY_SYNC_OFFSET_INVALID' } }));
    await page.sync();
    expect(page.preview).toBeUndefined();
    expect(page.step).toBe(3);
    expect(page.syncResult?.summary.saved).toBe(1);
    expect(page.error).toContain('重新验证');
    await page.sync();
    expect(imports.sync).toHaveBeenCalledTimes(2);
    page.ngOnDestroy();
  });
  it('guards only a current editable detail and allows exit after account loss or invalidation', async () => {
    const f = harness(), record = item as LegacyImportRecord;
    const params = convertToParamMap({ collection: record.sourceCollection, sourceId: record.sourceId });
    (f.page as any).route = { snapshot: { paramMap: params } };
    (f.page as any).displaySource = record;
    f.page.selected = record;
    const canDeactivate = vi.fn().mockReturnValue(false);
    f.page.originalEditor = { canDeactivate } as any;
    expect(f.page.canDeactivate()).toBe(false);
    expect(f.page.selected).toBe(record);
    canDeactivate.mockReturnValue(true);
    expect(f.page.canDeactivate()).toBe(true);
    let resolve!: (value: boolean) => void;
    canDeactivate.mockReturnValue(new Promise<boolean>(done => { resolve = done; }));
    const waiting = f.page.canDeactivate();
    f.data.auth = { accessToken: '', uuid: 'owner' };
    expect(f.page.canDeactivate()).toBe(true);
    resolve(false); expect(await waiting).toBe(true);
    f.data.auth = { accessToken: 'test', uuid: 'owner' };
    f.page.selected = { ...record, snapshot: { ...record.snapshot, disabled: true } };
    expect(f.page.canDeactivate()).toBe(true);
    expect(canDeactivate).toHaveBeenCalledTimes(3);
    f.page.ngOnDestroy();
  });

  it('does not guard the wizard or a detail without an editor', () => {
    const f = harness();
    expect(f.page.canDeactivate()).toBe(true);
    f.page.ngOnDestroy();
  });
  it('shows only the saved layout during a pending read, retires it immediately and recovers by explicit retry', async () => {
    const { source, live, late, imports, data, nav, route } = pendingDetail();
    await TestBed.configureTestingModule({ imports: [LegacyDeviceMigrationPage], providers: [
      provideRouter([]), provideIonicAngular({ animated: false }),
      { provide: DataService, useValue: data }, { provide: LegacyImportService, useValue: imports },
      { provide: NavController, useValue: nav }, { provide: ActivatedRoute, useValue: route },
    ] }).compileComponents();
    const fixture = TestBed.createComponent(LegacyDeviceMigrationPage);
    const page = fixture.componentInstance;
    const root: HTMLElement = fixture.nativeElement;
    const opening = page.ionViewWillEnter();
    fixture.detectChanges();
    expect(imports.cachedLayout).toHaveBeenCalledWith(source);
    expect(imports.detail).toHaveBeenCalledWith(source, true);
    expect(root.querySelector('main.original-content [data-key="cached-lamp"]')).toBeTruthy();
    expect(root.querySelector('ion-back-button[originalBack]')).toBeTruthy();
    expect(root.querySelector('.header-action:disabled')?.textContent).toContain('读取中');
    expect(root.querySelector('.device-info button:disabled')?.textContent).toContain('重新读取资料');
    root.querySelector<HTMLButtonElement>('.more')!.click();
    fixture.detectChanges();
    expect(root.querySelector('.get-key, a.header-action, .actions, .edit-layout, .layout-source')).toBeNull();
    await page.getAuthorizationCode();
    await page.connect('key');
    await page.refresh();
    expect(nav.navigateForward).not.toHaveBeenCalled();
    expect(imports.detail).toHaveBeenCalledOnce();
    imports.displayInvalidated.next({ ...source, sourceCollection: 'diy_devices' });
    expect(page.busy).toBe(true);
    imports.displayInvalidated.next(source);
    fixture.detectChanges();
    expect(page.busy).toBe(false);
    expect(root.querySelector('app-imported-layout')).toBeNull();
    expect(root.querySelector('[role=alert]')?.textContent).toContain('重新读取');
    late.next(live);
    await opening;
    fixture.detectChanges();
    expect(root.querySelector('app-imported-layout')).toBeNull();
    root.querySelector<HTMLButtonElement>('main > button')!.click();
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(root.querySelector('.get-key:not(:disabled)')).toBeTruthy();
    });
    expect(imports.detail).toHaveBeenCalledTimes(2);
    imports.displayInvalidated.next(null);
    fixture.detectChanges();
    expect(root.querySelector('app-imported-layout, .get-key, .actions')).toBeNull();
    expect(page.selected).toBeUndefined();
    fixture.destroy();
  });

  it('keeps a saved modern pending preview read-only through a slow read, offline fallback and retry', async () => {
    const { source, cached, live, late, imports, data, nav, route } = pendingDetail();
    cached.logicalDeviceId = null;
    imports.cachedLayout.mockReturnValue(cached);
    const themes = { read: vi.fn().mockReturnValue('modern'), save: vi.fn() };
    await TestBed.configureTestingModule({ imports: [LegacyDeviceMigrationPage], providers: [
      provideRouter([]), provideIonicAngular({ animated: false }),
      { provide: DataService, useValue: data }, { provide: LegacyImportService, useValue: imports },
      { provide: LegacyDeviceThemeService, useValue: themes }, { provide: NavController, useValue: nav },
      { provide: ActivatedRoute, useValue: route },
    ] }).compileComponents();
    const fixture = TestBed.createComponent(LegacyDeviceMigrationPage);
    const page = fixture.componentInstance;
    const root: HTMLElement = fixture.nativeElement;
    const preview = (busy: boolean) => {
      fixture.detectChanges();
      expect(root.querySelector('.control-page-header .state')?.textContent).toContain('本机预览');
      expect(root.querySelector('.pending-device [role=status]')?.textContent).toContain(busy ? '正在读取' : '暂时连不上');
      expect(root.textContent).not.toContain('设备资料已同步');
      expect(root.querySelector('app-imported-layout, app-menu-list, .layout-source, .edit-layout, .get-key')).toBeNull();
      expect(page.detailMenu).toEqual([]);
      const retry = root.querySelector<HTMLButtonElement>('.pending-device button')!;
      expect(retry.textContent).toContain('重新读取资料');
      expect(retry.disabled).toBe(busy);
      return retry;
    };
    const opening = page.ionViewWillEnter();
    preview(true).click();
    expect(imports.detail).toHaveBeenCalledExactlyOnceWith(source, true);
    // The service returns the read-only projection for transient failures.
    late.next(cached);
    await opening;
    const retry = preview(false);
    page.selectDetailItem({ id: 'theme', title: '切换旧版' });
    await page.getAuthorizationCode();
    await page.connect('ble');
    expect(themes.save).not.toHaveBeenCalled();
    expect(nav.navigateForward).not.toHaveBeenCalled();
    retry.click();
    preview(true);
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(root.querySelector('.pending-device .get-key')?.textContent).toContain('获取网络接入授权码');
    });
    expect(page.selected).toBe(live);
    expect(root.querySelector('app-imported-layout, .pending-device [role=status]')).toBeNull();
    expect(imports.detail).toHaveBeenCalledTimes(2);
    fixture.destroy();
  });

  it.each(['legacy', 'linked', 'source-only', 'wrong-source'] as const)(
    'does not replace a %s cached view with modern pending settings', async kind => {
      const { cached, late, imports, data, nav, route } = pendingDetail();
      if (kind !== 'linked') cached.logicalDeviceId = null;
      if (kind === 'source-only') Object.assign(route.snapshot, { queryParamMap: convertToParamMap({ view: 'source' }) });
      if (kind === 'wrong-source') cached.sourceCollection = 'diy_devices';
      const themes = { read: vi.fn().mockReturnValue(kind === 'legacy' ? 'legacy' : 'modern') };
      const page = new LegacyDeviceMigrationPage(imports as any, data as any, route as any, nav as any,
        {} as any, undefined, themes as any);
      const opening = page.ionViewWillEnter();
      expect(page.selected).toBe(kind === 'wrong-source' ? undefined : cached);
      expect(page.modernPending).toBe(false);
      late.next(cached);
      await opening;
      expect(page.modernPending).toBe(false);
      expect(page.detailMenu).toEqual([]);
      if (kind !== 'legacy') expect(themes.read).not.toHaveBeenCalled();
      page.ngOnDestroy();
    });

  it.each(['account', 'denied', 'disabled', 'linked'] as const)(
    'retires the modern pending preview on %s without adopting stale actions', async change => {
      const { cached, live, late, imports, data, nav, route } = pendingDetail();
      cached.logicalDeviceId = null;
      const themes = { read: vi.fn().mockReturnValue('modern') };
      const page = new LegacyDeviceMigrationPage(imports as any, data as any, route as any, nav as any,
        {} as any, undefined, themes as any);
      const opening = page.ionViewWillEnter();
      expect(page.modernPending).toBe(true);
      if (change === 'account') {
        data.auth.uuid = 'other';
        data.authDataChanged.next();
        expect(page.modernPending).toBe(false);
        late.next(cached);
      } else if (change === 'denied') late.error(new HttpErrorResponse({ status: 403 }));
      else if (change === 'disabled') late.next({ ...live, snapshot: { ...live.snapshot, disabled: true } });
      else late.next({ ...live, logicalDeviceId: 'device_registered' });
      await opening;
      expect(page.modernPending).toBe(false);
      if (change === 'account' || change === 'denied') expect(page.selected).toBeUndefined();
      expect(page.detailMenu.some(item => item.id === 'theme')).toBe(false);
      expect(nav.navigateForward).not.toHaveBeenCalled();
      page.ngOnDestroy();
    });

  it('does not let a late offline fallback replace a newer live read of the same source', async () => {
    const { source, cached, live, late, imports, data, nav, route } = pendingDetail();
    const page = new LegacyDeviceMigrationPage(imports as any, data as any, route as any, nav as any, {} as any);
    const first = page.ionViewWillEnter();
    imports.displayInvalidated.next(source);
    await page.refresh();
    expect(page.selected).toBe(live);
    late.next(cached);
    await first;
    expect(page.selected).toBe(live);
    expect(page.error).toBe('');
    page.ngOnDestroy();
  });

  it.each(['account', 'leave', 'destroy', 'denied', 'route'] as const)(
    'does not restore the old preview or actions after %s', async change => {
      const { source, cached, live, late, imports, data, nav, route } = pendingDetail();
      const page = new LegacyDeviceMigrationPage(imports as any, data as any, route as any, nav as any, {} as any);
      const opening = page.ionViewWillEnter();
      expect(page.selected).toBe(cached);
      const next = { ...live, sourceId: 'b'.repeat(24), logicalDeviceId: 'device_new' };
      if (change === 'route') {
        imports.detail.mockResolvedValueOnce(next);
        route.snapshot.paramMap = convertToParamMap({ collection: source.sourceCollection, sourceId: next.sourceId });
        route.paramMap.next(route.snapshot.paramMap);
        expect(page.selected).toBeUndefined();
      } else if (change === 'account') {
        data.auth.uuid = 'another';
        data.authDataChanged.next();
        expect(nav.navigateRoot).toHaveBeenCalledWith('/home/device');
      } else if (change === 'leave') page.ionViewWillLeave();
      else if (change === 'destroy') page.ngOnDestroy();
      if (change === 'denied') late.error(new HttpErrorResponse({ status: 403 }));
      else late.next(live);
      await opening;
      if (change === 'denied') expect(page.error).toContain('无权');
      expect(page.selected).toBe(change === 'route' ? next : undefined);
      expect(page.busy).toBe(false);
      await page.getAuthorizationCode();
      expect(nav.navigateForward).not.toHaveBeenCalled();
      if (change !== 'destroy') page.ngOnDestroy();
    });

  it.each([0, 425, 429])('explains when only a card exists (%i), then retries without granting access from the card', async status => {
    const { data, nav, router } = harness();
    const detail = vi.fn().mockRejectedValueOnce(new HttpErrorResponse({ status }))
      .mockResolvedValueOnce(item);
    const route = { snapshot: { paramMap: convertToParamMap({ collection: item.sourceCollection, sourceId: item.sourceId }) } };
    const page = new LegacyDeviceMigrationPage({ detail } as any, data as any, route as any, nav as any, router as any);
    await page.ionViewWillEnter();
    expect(page.error).toContain('本机还没有可预览的设备界面');
    expect(page.selected).toBeUndefined();
    expect(nav.navigateForward).not.toHaveBeenCalled();
    await page.refresh();
    expect(page.error).toBe('');
    expect(page.selected).toBe(item);
    expect(detail).toHaveBeenCalledTimes(2);
  });

  it('shows only progress between the account form and the result, including when all records need review', { timeout: 20000 }, async () => {
    const data = { auth: { accessToken: 'test', uuid: 'owner' }, user: { id: 'owner' }, sessionEpoch: 1, isAuthCommitted: true, authDataChanged: new Subject<void>() };
    const device: LegacyImportRecord = { ...item, sourceCollection: 'devices' };
    const themes = { read: vi.fn().mockReturnValue('legacy'), save: vi.fn().mockReturnValue(true), saveBatch: vi.fn().mockReturnValue(true) };
    const nav = { navigateRoot: vi.fn().mockResolvedValue(true), navigateForward: vi.fn().mockResolvedValue(true) };
    let finish!: (value: unknown) => void;
    const imports = {
      records: new BehaviorSubject<LegacyImportRecord[]>([]),
      preview: vi.fn().mockResolvedValue(previewPage(null)),
      sync: vi.fn(() => new Promise(resolve => { finish = resolve; })),
    };
    await TestBed.configureTestingModule({ imports: [LegacyDeviceMigrationPage], providers: [
      provideZoneChangeDetection(), provideRouter([]), provideIonicAngular({ animated: false }),
      { provide: DataService, useValue: data }, { provide: LegacyImportService, useValue: imports },
      { provide: LegacyDeviceThemeService, useValue: themes }, { provide: NavController, useValue: nav },
    ] }).compileComponents();
    const fixture = TestBed.createComponent(LegacyDeviceMigrationPage);
    const page = fixture.componentInstance;
    const root: HTMLElement = fixture.nativeElement;
    await page.ionViewWillEnter();
    fixture.detectChanges();
    expect(root.querySelector('form button[type=submit]')?.textContent).toContain('验证并同步');
    expect(root.textContent).not.toContain('已同步');
    page.phone = '13800000000';
    page.password = 'fixture';
    const task = page.sync();
    fixture.detectChanges();
    expect(root.querySelector('ion-progress-bar')).not.toBeNull();
    expect(root.querySelector('form, button, ion-back-button')).toBeNull();
    await vi.waitFor(() => expect(imports.sync).toHaveBeenCalledOnce());
    imports.records.next([device]);
    finish({ results: [{ record: item, incomplete: true }], nextOffset: null,
      summary: { total: 1, saved: 1, processed: 1, failed: 0, incomplete: 1, complete: false } });
    await task;
    fixture.detectChanges();
    expect(root.querySelector('ion-title')?.textContent).toBe('点灯2.0旧版设备迁入');
    expect(root.querySelector('.review, .source')).toBeNull();
    expect(root.querySelectorAll('.steps li')).toHaveLength(4);
    expect(root.querySelector('.steps [aria-current="step"]')?.textContent).toContain('应用主题');
    expect(root.querySelectorAll('.theme-previews [data-preview]')).toHaveLength(2);
    await fixture.whenStable();
    fixture.detectChanges();
    expect(root.querySelector<HTMLInputElement>('input[value="legacy"]')!.checked).toBe(true);
    expect(root.querySelector('.theme-previews.classic')).toBeTruthy();
    const pictures = () => Array.from(root.querySelectorAll('.theme-previews img'), img => img.getAttribute('src'));
    expect(pictures()).toEqual(['img/legacy-import/classic-home.png', 'img/legacy-import/classic-device.png']);
    root.querySelector<HTMLInputElement>('input[value="modern"]')!.click();
    fixture.detectChanges();
    expect(root.querySelector('.theme-previews.classic')).toBeNull();
    expect(pictures()).toEqual(['img/legacy-import/modern-home.png', 'img/legacy-import/modern-device.png']);
    expect(root.querySelector('.primary')?.textContent).toContain('全部 1 台并返回首页');
    expect(themes.saveBatch).not.toHaveBeenCalled();
    root.querySelector<HTMLButtonElement>('.primary')!.click();
    expect(themes.saveBatch).toHaveBeenCalledExactlyOnceWith(
      [{sourceCollection: 'devices', sourceId: item.sourceId}], 'modern', expect.any(Function));
    expect(nav.navigateRoot).toHaveBeenCalledExactlyOnceWith('/home/device');
    expect(nav.navigateForward).not.toHaveBeenCalled();
    fixture.destroy();
  });

  it('renders a cold-start preview without editing, source actions or sensitive details, then retries live', async () => {
    const data = { auth: { uuid: 'tester', accessToken: 'test' }, sessionEpoch: 1, authDataChanged: new Subject<void>() };
    const layout = { format: 'layouter', data: { dashboard: [{ type: 'tex', key: 'my-lamp', t0: '客厅灯' }] } };
    const live = { ...item, snapshot: { ...item.snapshot, layout } };
    const imports = { detail: vi.fn().mockResolvedValueOnce({ ...live, previewOnly: true }).mockResolvedValueOnce(live) };
    const nav = { navigateForward: vi.fn() };
    await TestBed.configureTestingModule({ imports: [LegacyDeviceMigrationPage], providers: [
      provideRouter([]), provideIonicAngular({ animated: false }),
      { provide: DataService, useValue: data }, { provide: LegacyImportService, useValue: imports },
      { provide: NavController, useValue: nav },
      { provide: ActivatedRoute, useValue: { snapshot: { paramMap: convertToParamMap({
        collection: item.sourceCollection, sourceId: item.sourceId,
      }) } } },
    ] }).compileComponents();
    const fixture = TestBed.createComponent(LegacyDeviceMigrationPage);
    const page = fixture.componentInstance;
    await page.ionViewWillEnter();
    fixture.detectChanges();
    const root: HTMLElement = fixture.nativeElement;
    expect(root.querySelector('app-imported-layout [data-key="my-lamp"]')).toBeTruthy();
    root.querySelector<HTMLButtonElement>('.more')?.click();
    fixture.detectChanges();
    expect(root.querySelector('.actions,.layout-source,.edit-layout,.get-key')).toBeNull();
    await page.getAuthorizationCode();
    await page.connect('key');
    expect(nav.navigateForward).not.toHaveBeenCalled();
    await page.refresh();
    fixture.detectChanges();
    expect(root.querySelector('.edit-layout')).toBeNull();
    expect(root.querySelector('.get-key')?.textContent).toContain('获取网络接入授权码');
    root.querySelector<HTMLButtonElement>('.more')!.click();
    fixture.detectChanges();
    expect(root.querySelector('.edit-layout')).toBeTruthy();
    expect(imports.detail).toHaveBeenCalledTimes(2);
    fixture.destroy();
  });

  it('shows disabled layouts read-only and offers only an existing BLE registration check', async () => {
    const { data, nav } = harness();
    const detail = vi.fn();
    const layout = { format: 'layouter', data: { dashboard: [{ type: 'tex', key: 'my-lamp', t0: '客厅灯' }] } };
    await TestBed.configureTestingModule({ imports: [LegacyDeviceMigrationPage], providers: [
      provideRouter([]), provideIonicAngular({ animated: false }),
      { provide: DataService, useValue: data }, { provide: LegacyImportService, useValue: { detail } },
      { provide: NavController, useValue: nav },
      { provide: ActivatedRoute, useValue: { snapshot: { paramMap: convertToParamMap({
        collection: item.sourceCollection, sourceId: item.sourceId,
      }) } } },
    ] }).compileComponents();
    const fixture = TestBed.createComponent(LegacyDeviceMigrationPage);
    const page = fixture.componentInstance;
    const root: HTMLElement = fixture.nativeElement;
    Object.assign(page, { allowBle: true });
    for (const logicalDeviceId of [null, 'device_known', 'ble_known']) {
      detail.mockResolvedValueOnce({ ...item, logicalDeviceId, snapshot: { ...item.snapshot, disabled: true, layout } });
      await page.ionViewWillEnter();
      fixture.detectChanges();
      expect(root.querySelector('[data-key="my-lamp"]')).toBeTruthy();
      expect(root.querySelector('.original-state')?.textContent).toContain('已禁用');
      root.querySelector<HTMLButtonElement>('.more')!.click();
      fixture.detectChanges();
      expect(root.querySelector('.edit-layout, .get-key, .header-action, .actions')).toBeNull();
      root.querySelector<HTMLButtonElement>('.original-menu button')!.click();
      fixture.detectChanges();
      expect(root.querySelector('.device-info:not([hidden]) .notice')?.textContent).toContain('界面仅供查看');
      expect(root.textContent).not.toContain('打开已注册设备');
      await page.getAuthorizationCode();
      await page.connect('key');
      expect(nav.navigateForward).not.toHaveBeenCalled();
      const check = root.querySelector<HTMLButtonElement>('.device-info section button');
      if (logicalDeviceId === 'ble_known') {
        expect(check?.textContent).toContain('核对已有蓝牙注册');
        check!.click();
        expect(nav.navigateForward).toHaveBeenCalledExactlyOnceWith('/guide/ble', {
          queryParams: { sourceCollection: item.sourceCollection, sourceId: item.sourceId },
        });
      } else expect(check).toBeNull();
    }
    detail.mockResolvedValueOnce({ ...item, snapshot: { ...item.snapshot, layout } });
    await page.refresh();
    fixture.detectChanges();
    root.querySelector<HTMLButtonElement>('.more')!.click();
    fixture.detectChanges();
    expect(root.querySelector('.edit-layout')).toBeTruthy();
    expect(root.querySelector('.original-menu')?.textContent).toContain('获取网络接入授权码');
    root.querySelector<HTMLButtonElement>('.menu-dismiss')!.click();
    fixture.detectChanges();
    expect(root.querySelector('.connect-actions .get-key')).toBeTruthy();
    fixture.destroy();
  });

  it('renders the saved source and passes only its identifier to the cloud guide', async () => {
    const data = { auth: { accessToken: 'test' }, sessionEpoch: 1, authDataChanged: new Subject<void>() };
    const imports = { detail: vi.fn().mockResolvedValue({ ...item, snapshot: {
      ...item.snapshot, issues: [
        { path: 'layout.dashboard.0.extra', code: 'UNKNOWN_FIELDS_OMITTED' },
        { path: 'layout.dashboard.1.extra', code: 'UNSUPPORTED_WIDGET' },
      ], layout: { format: 'layouter', data: { version: '2.0.0', dashboard: [
        { type: 'num', key: 'old-humidity', t0: '湿度', x: 0, y: 0, cols: 4, rows: 2 },
      ] } },
    } }) };
    const nav = { navigateForward: vi.fn() };
    await TestBed.configureTestingModule({ imports: [LegacyDeviceMigrationPage], providers: [
      provideRouter([]), provideIonicAngular({ animated: false }),
      { provide: DataService, useValue: data }, { provide: LegacyImportService, useValue: imports },
      { provide: NavController, useValue: nav },
      { provide: ActivatedRoute, useValue: { snapshot: { paramMap: convertToParamMap({
        collection: item.sourceCollection, sourceId: item.sourceId,
      }) } } },
    ] }).compileComponents();
    const fixture = TestBed.createComponent(LegacyDeviceMigrationPage);
    await fixture.componentInstance.ionViewWillEnter();
    fixture.detectChanges();
    const root: HTMLElement = fixture.nativeElement;
    expect(root.querySelector('.layout-source')?.textContent).toContain('2.0.0');
    expect(root.querySelector('app-imported-layout [data-key="old-humidity"]')).toBeTruthy();
    const notes = root.querySelector<HTMLDetailsElement>('.sync-notes')!;
    expect(notes.open).toBe(false);
    expect(notes.querySelector('summary')?.textContent).toContain('同步说明（2）');
    expect(notes.textContent).toContain('第 1 个组件');
    expect(notes.textContent).not.toContain('layout.dashboard.0.extra');
    expect(root.querySelector('[role="alert"]')).toBeNull();
    const saved = fixture.componentInstance.selected!;
    saved.snapshot.issues!.push({ path: 'config', code: 'CONFIG_REFERENCE_INVALID' });
    fixture.changeDetectorRef.markForCheck();
    fixture.detectChanges();
    expect(root.querySelector('[role="alert"]')?.textContent).toContain('暂时无法接入');
    expect(notes.open).toBe(true);
    expect(root.querySelector<HTMLButtonElement>('.get-key:not(:disabled)')).toBeNull();
    saved.snapshot.issues!.pop();
    fixture.changeDetectorRef.markForCheck();
    fixture.detectChanges();
    const button = root.querySelector<HTMLButtonElement>('.get-key')!;
    expect(button.textContent).toContain('获取网络接入授权码');
    expect(root.querySelectorAll('.get-key')).toHaveLength(1);
    button.click();
    button.click();
    expect(nav.navigateForward).toHaveBeenCalledOnce();
    expect(nav.navigateForward).toHaveBeenCalledWith('/guide/key', {
      queryParams: { sourceCollection: item.sourceCollection, sourceId: item.sourceId },
      info: {},
    });
    fixture.destroy();
  });

  async function pendingMenu(theme: 'legacy' | 'modern', ble = true) {
    const { data, nav } = harness();
    const record = { ...item, snapshot: { ...item.snapshot, deviceType: 'ESP32', otaVersion: 'v1',
      layout: { format: 'layouter', data: { dashboard: [{ type: 'tex', key: 'old-lamp', t0: '客厅灯' }] } },
    } };
    const detail = vi.fn().mockResolvedValue(record);
    const themes = { read: vi.fn(() => theme), save: vi.fn().mockReturnValue(true), saveBatch: vi.fn().mockReturnValue(true) };
    const records = new BehaviorSubject<LegacyImportRecord[]>([]);
    await TestBed.configureTestingModule({ imports: [LegacyDeviceMigrationPage], providers: [
      provideRouter([]), provideIonicAngular({ animated: false }),
      { provide: DataService, useValue: data }, { provide: LegacyImportService, useValue: { detail, records } },
      { provide: NavController, useValue: nav }, { provide: LegacyDeviceThemeService, useValue: themes },
      { provide: ActivatedRoute, useValue: { snapshot: { paramMap: convertToParamMap({
        collection: record.sourceCollection, sourceId: record.sourceId,
      }) } } },
    ] }).compileComponents();
    const fixture = TestBed.createComponent(LegacyDeviceMigrationPage);
    const page = fixture.componentInstance;
    const root: HTMLElement = fixture.nativeElement;
    Object.assign(page, { allowBle: ble });
    await page.ionViewWillEnter();
    fixture.detectChanges();
    const button = (label: string) => Array.from(root.querySelectorAll<HTMLButtonElement>(
      '.original-menu .original-action, .connect-actions button')).find(el => el.textContent?.includes(label));
    const openMenu = () => {
      root.querySelector<HTMLButtonElement>('.more')!.click();
      fixture.detectChanges();
    };
    return { record, records, detail, data, nav, themes, fixture, root, button, openMenu };
  }

  it.each(['legacy', 'modern'] as const)('opens one scoped network key request from the %s menu and excludes BLE while opening', async theme => {
    const { record, nav, fixture, button, openMenu, root, data } = await pendingMenu(theme);
    if (theme === 'legacy') openMenu();
    else {
      expect(root.querySelector('.control-page-header')?.textContent).toContain('Lamp');
      expect(root.querySelector('.pending-device .connect-actions .get-key')).toBeTruthy();
      expect(root.querySelector('.pending-device')?.textContent).toContain('ESP32');
      expect(root.querySelector('app-imported-layout')).toBeNull();
    }
    const key = button('获取网络接入授权码')!, ble = button('蓝牙接入')!;
    expect(nav.navigateForward).not.toHaveBeenCalled();
    expect(button('设备设置')).toBeUndefined();
    key.focus();
    fixture.detectChanges();
    fixture.detectChanges();
    expect(button('获取网络接入授权码')).toBe(key);
    expect(root.ownerDocument.activeElement).toBe(key);
    key.click();
    key.click();
    ble.click();
    expect(nav.navigateForward).toHaveBeenCalledExactlyOnceWith('/guide/key', {
      queryParams: { sourceCollection: record.sourceCollection, sourceId: record.sourceId }, info: {},
    });
    const info = nav.navigateForward.mock.calls[0][1].info;
    expect(takeLegacyKeyRequest(info)?.(data as any, record as LegacyImportRecord)).toBe(true);
    expect(takeLegacyKeyRequest(info)).toBeUndefined();
    fixture.destroy();
  });

  it.each([
    { id: 'device_00000000-0000-4000-8000-000000000001', resume: '继续网络接入' },
    { id: 'ble_' + 'A'.repeat(21) + 'Q', resume: '恢复蓝牙注册' },
  ])('keeps $resume available until the home card exists, then rechecks both open buttons', async ({ id, resume }) => {
    const { record, records, detail, data, nav, fixture, root, button, openMenu } = await pendingMenu('legacy');
    const page = fixture.componentInstance;
    const linked: LegacyImportRecord = { ...record, sourceCollection: 'devices', logicalDeviceId: id };
    page.ionViewWillLeave();
    records.next([linked]);
    detail.mockResolvedValueOnce(linked);
    await page.ionViewWillEnter();
    fixture.detectChanges();
    expect(root.textContent).not.toContain('打开已注册设备');
    expect(root.querySelector('.original-state a')?.getAttribute('href')).toContain('/home/device');
    expect(root.querySelector('.device-info .notice')?.textContent).toContain('暂时无法核对关联设备');
    expect(root.querySelector('.get-key')).toBeNull();
    openMenu();
    expect(button(resume)).toBeTruthy();
    root.querySelector<HTMLButtonElement>('.menu-dismiss')!.click();
    fixture.detectChanges();
    expect(nav.navigateForward).not.toHaveBeenCalled();

    const card = { deviceName: id, config: { isShared: false, disabled: false } };
    data.device.dict[id] = card;
    data.device.list.push(id);
    const render = () => { fixture.changeDetectorRef.markForCheck(); fixture.detectChanges(); };
    render();
    expect(root.querySelectorAll('.open-registered')).toHaveLength(2);
    const header = () => root.querySelector<HTMLButtonElement>('.original-state .open-registered')!;
    // Directory changes can arrive after rendering but before the next tap.
    card.config.isShared = true;
    header().click();
    expect(nav.navigateForward).not.toHaveBeenCalled();
    render();
    expect(root.querySelector('.open-registered')).toBeNull();
    card.config.isShared = false;
    render();
    openMenu();
    root.querySelector<HTMLButtonElement>('.original-menu button:last-child')!.click();
    fixture.detectChanges();
    const info = () => root.querySelector<HTMLButtonElement>('.device-info:not([hidden]) .open-registered')!;
    records.next([linked, { ...linked, sourceId: 'b'.repeat(24) }]);
    info().click();
    expect(nav.navigateForward).not.toHaveBeenCalled();
    records.next([linked]);
    render();
    nav.navigateForward.mockResolvedValueOnce(false);
    info().click();
    await vi.waitFor(() => expect(page.error).toContain('暂时无法打开设备'));
    expect(nav.navigateForward).toHaveBeenCalledExactlyOnceWith('/device/' + id);
    fixture.detectChanges();
    root.querySelector<HTMLButtonElement>('.close-info')!.click();
    fixture.detectChanges();
    header().click();
    header().click();
    expect(nav.navigateForward).toHaveBeenCalledTimes(2);
    expect(nav.navigateForward).toHaveBeenLastCalledWith('/device/' + id);
    expect(detail).toHaveBeenCalledTimes(2);
    fixture.destroy();
  });

  it.each([
    { id: 'device_00000000-0000-4000-8000-000000000001', resume: '继续网络接入' },
    { id: 'ble_' + 'A'.repeat(21) + 'Q', resume: '恢复蓝牙注册' },
  ])('keeps the old layout read-only while a disabled or withdrawn target cannot $resume', async ({ id, resume }) => {
    const { record, records, detail, data, nav, fixture, root, button, openMenu } = await pendingMenu('legacy');
    const page = fixture.componentInstance;
    const linked: LegacyImportRecord = { ...record, sourceCollection: 'devices', logicalDeviceId: id };
    const card = { deviceName: id, config: { isShared: false, disabled: true } };
    Object.assign(TestBed.inject(ActivatedRoute).snapshot, { queryParamMap: convertToParamMap({ view: 'source' }) });
    data.device.dict[id] = card;
    data.device.list = [id];
    records.next([linked]);
    detail.mockResolvedValue(linked);
    await page.refresh();
    fixture.detectChanges();
    const checkReadOnly = () => {
      if (!root.querySelector('.original-menu')) openMenu();
      expect(root.querySelector('.original-menu')).toBeTruthy();
      expect(root.querySelector('.edit-layout, .quick-edit, .open-config, .configzone, .get-key, .open-registered, .original-action, .actions')).toBeNull();
      // A full-page settings screen unmounts the grid. Verify the actual
      // read-only panel after returning, then check the menu again.
      root.querySelector<HTMLButtonElement>('.menu-dismiss')!.click();
      fixture.detectChanges();
      expect(root.querySelector('.original-menu, .quick-edit, .open-config')).toBeNull();
      expect(root.querySelector('[data-key="old-lamp"]')).toBeTruthy();
      openMenu();
      expect(root.querySelector('.original-state')?.textContent).toContain('仅供查看');
      expect(root.querySelector('.edit-layout, .get-key, .open-registered, .original-action, .actions')).toBeNull();
      expect(page.detailMenu).toEqual([]);
    };
    checkReadOnly();
    for (const method of ['key', 'ble', 'device', 'settings'] as const) await page.connect(method);
    expect(nav.navigateForward).not.toHaveBeenCalled();

    // A cold reload can temporarily lack the card or contain only its cached copy.
    data.device.list = [];
    delete data.device.dict[id];
    await page.refresh();
    fixture.detectChanges();
    checkReadOnly();
    const render = () => { data.deviceDataLoader.next(true); fixture.detectChanges(); };
    card.config.disabled = false;
    data.device.dict[id] = card;
    data.device.list = [id];
    data.ownedDeviceCount = null;
    render();
    checkReadOnly();
    data.ownedDeviceCount = 1;
    card.config.isShared = true;
    render();
    checkReadOnly();
    card.config.isShared = false;
    render();
    expect(root.querySelector('.edit-layout')).toBeTruthy();
    expect(button('设备设置')).toBeTruthy();
    expect(button(resume)).toBeTruthy();
    // Recheck even if the button was painted before the loss of permission.
    card.config.disabled = true;
    button(resume)!.click();
    expect(nav.navigateForward).not.toHaveBeenCalled();
    fixture.destroy();
  });

  it('keeps the current theme and releases a cancelled key request that settles after leaving and returning', async () => {
    const { nav, fixture, root, button, detail } = await pendingMenu('modern');
    const page = fixture.componentInstance;
    const navigation = new Subject<boolean>();
    nav.navigateForward.mockReturnValueOnce(firstValueFrom(navigation));
    button('获取网络接入授权码')!.click();
    const info = nav.navigateForward.mock.calls[0][1].info;
    expect(page.openingAuthorizationCode).toBe(true);
    page.ionViewWillLeave();
    await page.ionViewWillEnter();
    navigation.next(false);
    await Promise.resolve();
    fixture.detectChanges();
    expect(takeLegacyKeyRequest(info)).toBeUndefined();
    expect(page.openingAuthorizationCode).toBe(false);
    expect(root.querySelector('.detail-error, app-imported-layout')).toBeNull();
    expect(root.querySelector('.pending-device')).toBeTruthy();
    expect(button('获取网络接入授权码')!.disabled).toBe(false);
    expect(detail).toHaveBeenCalledTimes(2);
    expect(nav.navigateForward).toHaveBeenCalledOnce();
    fixture.destroy();
  });

  it('links native settings once only for a unique owned registration, rechecking the association at click time', async () => {
    const { record, records, data, nav, fixture, button, detail, openMenu } = await pendingMenu('legacy');
    const id = 'device_00000000-0000-4000-8000-000000000001';
    const registered: LegacyImportRecord = { ...record, sourceCollection: 'devices', logicalDeviceId: id };
    const card = { deviceName: id, config: { isShared: true, disabled: false } };
    Object.assign(data, { device: { list: [id], dict: { [id]: card } } });
    records.next([registered]);
    detail.mockResolvedValueOnce(registered);
    await fixture.componentInstance.refresh();
    fixture.detectChanges();
    openMenu();
    expect(button('设备设置')).toBeUndefined();
    card.config.isShared = false;
    // This fixture mutates a plain directory card outside an Angular event.
    fixture.changeDetectorRef.markForCheck();
    fixture.detectChanges();
    expect(button('获取网络接入授权码')).toBeUndefined();
    const settings = button('设备设置')!;
    records.next([registered, { ...registered, sourceId: 'b'.repeat(24) }]);
    settings.click();
    fixture.detectChanges();
    expect(nav.navigateForward).not.toHaveBeenCalled();
    records.next([registered]);
    fixture.changeDetectorRef.markForCheck();
    openMenu();
    button('设备设置')!.click();
    expect(nav.navigateForward).toHaveBeenCalledExactlyOnceWith('/device-manager/' + id);
    fixture.destroy();
  });

  it('exposes connection directly below the header and lets cancelled BLE retry without reimporting', async () => {
    const { record, detail, nav, fixture, button, themes, root } = await pendingMenu('legacy');
    expect(root.querySelector('.original-state .get-key')).toBeNull();
    expect(root.querySelectorAll('.connect-actions .get-key')).toHaveLength(1);
    expect(button('切换新版界面')).toBeUndefined();
    nav.navigateForward.mockResolvedValueOnce(false);
    button('蓝牙接入')!.click();
    button('获取网络接入授权码')!.click();
    expect(nav.navigateForward).toHaveBeenCalledExactlyOnceWith('/guide/ble', {
      queryParams: { sourceCollection: record.sourceCollection, sourceId: record.sourceId },
    });
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(root.querySelector('[role="alert"]')?.textContent).toContain('重试');
    });
    expect(themes.save).not.toHaveBeenCalled();
    expect(root.querySelector('[data-key="old-lamp"]')).toBeTruthy();
    button('蓝牙接入')!.click();
    expect(nav.navigateForward).toHaveBeenCalledTimes(2);
    expect(detail).toHaveBeenCalledOnce();
    fixture.destroy();
  });

  it('keeps pending menus scoped to the authenticated source and does not expose BLE on cloud-only builds', async () => {
    const { record, data, nav, fixture, button, themes, root, detail, openMenu } = await pendingMenu('modern', false);
    expect(button('蓝牙接入')).toBeUndefined();
    expect(button('切换旧版')).toBeUndefined();
    expect(button('获取网络接入授权码')).toBeTruthy();
    expect(themes.save).not.toHaveBeenCalled();
    detail.mockResolvedValueOnce({ ...record, logicalDeviceId: 'device_linked' });
    await fixture.componentInstance.refresh();
    fixture.detectChanges();
    openMenu();
    expect(button('获取网络接入授权码')).toBeUndefined();
    expect(button('切换新版')).toBeUndefined();
    expect(root.querySelector('.get-key')).toBeNull();
    data.sessionEpoch++;
    button('继续网络接入')!.click();
    expect(nav.navigateForward).not.toHaveBeenCalled();
    fixture.destroy();
  });

  it('keeps the imported layout and menu usable after cancelled or rejected key navigation', async () => {
    const { data, nav } = harness();
    nav.navigateForward.mockResolvedValueOnce(false).mockRejectedValueOnce(new Error('cancelled'));
    const imports = { detail: vi.fn().mockResolvedValue({ ...item, snapshot: { ...item.snapshot,
      layout: { format: 'layouter', data: { dashboard: [{ type: 'tex', key: 'lamp', t0: '客厅灯' }] } },
    } }) };
    await TestBed.configureTestingModule({ imports: [LegacyDeviceMigrationPage], providers: [
      provideRouter([]), provideIonicAngular({ animated: false }),
      { provide: DataService, useValue: data }, { provide: LegacyImportService, useValue: imports },
      { provide: NavController, useValue: nav },
      { provide: ActivatedRoute, useValue: { snapshot: { paramMap: convertToParamMap({
        collection: item.sourceCollection, sourceId: item.sourceId,
      }) } } },
    ] }).compileComponents();
    const fixture = TestBed.createComponent(LegacyDeviceMigrationPage);
    await fixture.componentInstance.ionViewWillEnter();
    fixture.detectChanges();
    const root: HTMLElement = fixture.nativeElement;
    const layout = root.querySelector('app-imported-layout')!;
    const failNavigation = async () => {
      root.querySelector<HTMLButtonElement>('.get-key')!.click();
      await vi.waitFor(() => {
        fixture.detectChanges();
        expect(root.querySelector('.detail-error [role="alert"]')?.textContent).toContain('暂时无法打开授权码页面');
      });
      expect(root.querySelector('.get-key:disabled')).toBeNull();
      expect(layout.querySelector('[data-key="lamp"]')).toBeTruthy();
    };
    await failNavigation();
    root.querySelector<HTMLButtonElement>('[aria-label="关闭授权码提示"]')!.click();
    fixture.detectChanges();
    expect(root.querySelector('.detail-error')).toBeNull();
    expect(nav.navigateForward).toHaveBeenCalledOnce();
    await failNavigation();
    layout.querySelector<HTMLButtonElement>('.more')!.click();
    fixture.detectChanges();
    layout.querySelector<HTMLButtonElement>('.edit-layout')!.click();
    fixture.detectChanges();
    expect(root.querySelector('.detail-error')).toBeNull();
    expect(layout.querySelector('.save-layout')).toBeTruthy();
    expect(imports.detail).toHaveBeenCalledOnce();
    expect(nav.navigateForward).toHaveBeenCalledTimes(2);
    fixture.destroy();
  });

  it('releases a cancelled key request, then reads the actual association on return without creating again', async () => {
    const data = { auth: { uuid: 'account', accessToken: 'test' }, sessionEpoch: 1, authDataChanged: new Subject<void>() };
    const imports = { detail: vi.fn().mockResolvedValueOnce(item)
      .mockResolvedValueOnce({ ...item, logicalDeviceId: 'device_linked' }) };
    const nav = { navigateForward: vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true) };
    const route = { snapshot: { paramMap: convertToParamMap({ collection: item.sourceCollection, sourceId: item.sourceId }) } };
    const page = new LegacyDeviceMigrationPage(imports as any, data as any, route as any, nav as any, {} as any);
    await page.ionViewWillEnter();
    await page.getAuthorizationCode();
    expect(takeLegacyKeyRequest(nav.navigateForward.mock.calls[0][1].info)).toBeUndefined();
    expect(page.error).toContain('重试');
    expect(page.openingAuthorizationCode).toBe(false);
    await page.getAuthorizationCode();
    expect(nav.navigateForward).toHaveBeenCalledTimes(2);
    expect(page.error).toBe('');
    const info = nav.navigateForward.mock.calls[1][1].info;
    expect(JSON.stringify(info)).toBe('{}');
    page.ionViewWillLeave();
    expect(takeLegacyKeyRequest(info)?.(data as any, item as any)).toBe(true);
    expect(takeLegacyKeyRequest(info)).toBeUndefined();
    await page.ionViewWillEnter();
    expect(imports.detail).toHaveBeenCalledTimes(2);
    expect(page.selected?.logicalDeviceId).toBe('device_linked');
    expect(page.canGetAuthorizationCode(page.selected!)).toBe(false);
    await page.getAuthorizationCode();
    expect(nav.navigateForward).toHaveBeenCalledTimes(2);
    await page.connect('key');
    expect(nav.navigateForward).toHaveBeenLastCalledWith('/guide/key', {
      queryParams: { sourceCollection: item.sourceCollection, sourceId: item.sourceId },
    });
    page.ngOnDestroy();
  });

  it('separates missing preferences from a blocked enrollment without surfacing internal codes', () => {
    const { page } = harness();
    const saved = { ...item, sourceCollection: 'devices' as const, snapshot: {
      ...item.snapshot, issues: [{ path: 'layout.dashboard', code: 'UNKNOWN_FIELDS_OMITTED' }],
    } };
    expect(page.reviewText(saved)).toContain('资料已保存');
    expect(page.issueText({ code: 'NEW_BACKEND_DIAGNOSTIC' })).not.toContain('NEW_BACKEND_DIAGNOSTIC');
    saved.snapshot.issues.push({ path: 'device.deviceName', code: 'UNSAFE_OR_INVALID_FIELD' });
    expect(page.reviewText(saved)).toContain('接入前需核对');
    expect(page.reviewText({ ...saved, snapshot: { ...saved.snapshot, disabled: true } })).toContain('已禁用');
    page.ngOnDestroy();
  });

  it('saves 100 devices in two batches with one login and applies one theme once, including linked devices', async () => {
    const { page, imports, themes, nav } = harness();
    const all = Array.from({ length: 100 }, (_, i): LegacyImportRecord => ({
      ...item, sourceCollection: 'devices', sourceId: (i + 1).toString(16).padStart(24, '0'),
      logicalDeviceId: i === 2 ? 'device_linked' : undefined,
    }));
    imports.records.next([...all, { ...item, sourceCollection: 'devices' }]);
    for (const offset of [0, 50]) {
      const items = all.slice(offset, offset + 50);
      imports.preview.mockResolvedValueOnce({ ...previewPage(offset ? null : 1), total: 100, items });
      imports.sync.mockResolvedValueOnce({
        results: items.map(record => ({ record })), nextOffset: offset ? null : 50, expiresAt: Date.now() + 60000,
        summary: { saved: offset + 50, processed: offset + 50, total: 100, failed: 0, incomplete: 12, complete: false },
      });
    }
    await page.sync();
    expect(imports.preview.mock.calls[1][0]).toEqual({ authorization: 'opaque', page: 1 });
    expect(imports.sync.mock.calls).toEqual([['opaque', 0], ['opaque', 50]]);
    expect(page.step).toBe(4);
    expect(page.themeCount).toBe(100);
    expect(page.password).toBe('');
    await Promise.all([page.openWithTheme(), page.openWithTheme()]);
    expect(themes.saveBatch).toHaveBeenCalledExactlyOnceWith(all.map(({ sourceCollection, sourceId }) =>
      ({ sourceCollection, sourceId })), 'legacy', expect.any(Function));
    expect(nav.navigateRoot).toHaveBeenCalledExactlyOnceWith('/home/device');
    expect(nav.navigateForward).not.toHaveBeenCalled();
    page.ngOnDestroy();
  });

  it('refreshes the directory after the first 50 disappear between an interruption and resume', async () => {
    const { imports, page, themes } = harness();
    const sources = Array.from({ length: 100 }, (_, i): LegacyImportRecord => ({
      ...item, sourceCollection: 'devices', sourceId: (i + 1).toString(16).padStart(24, '0'),
    }));
    const load = vi.fn(async () => imports.records.next(sources));
    const rememberInterrupted = vi.fn();
    Object.assign(imports, { load, rememberInterrupted, takeInterrupted: () => {
      const [preview, receipt, names] = rememberInterrupted.mock.calls[0];
      return { preview, receipt, names };
    } });
    const receipt = (offset: number) => ({
      results: sources.slice(offset, offset + 50).map(record => ({ record })),
      nextOffset: offset ? null : 50, expiresAt: Date.now() + 60000,
      summary: { saved: offset + 50, processed: offset + 50, total: 100, failed: 0, incomplete: 0, complete: !!offset },
    });
    imports.preview.mockResolvedValue({ ...previewPage(null), items: sources, total: 100 });
    imports.sync.mockResolvedValueOnce(receipt(0)).mockRejectedValueOnce(new Error('offline'))
      .mockImplementationOnce(async () => {
        imports.records.next(sources.slice(50));
        return receipt(50);
      });
    imports.records.next(sources.slice(0, 50));
    await page.sync();
    expect(page.step).toBe(2);
    page.ionViewWillLeave();
    expect(rememberInterrupted).toHaveBeenCalledOnce();
    imports.records.next([]);
    await page.ionViewWillEnter();
    await page.sync();
    expect(imports.preview).toHaveBeenCalledOnce();
    expect(imports.sync.mock.calls).toEqual([['opaque', 0], ['opaque', 50], ['opaque', 50]]);
    expect(load).toHaveBeenCalledOnce();
    expect(page.step).toBe(4);
    await page.openWithTheme();
    expect(themes.saveBatch.mock.calls[0][0]).toHaveLength(100);
    page.ngOnDestroy();
  });

  it('retries the directory instead of applying a partial theme or asking for the old login during an outage', async () => {
    const { imports, page: unused, themes, nav, data } = harness();
    unused.ngOnDestroy();
    const all = Array.from({ length: 100 }, (_, i): LegacyImportRecord => ({
      ...item, sourceCollection: 'devices', sourceId: (i + 1).toString(16).padStart(24, '0'),
    }));
    const previews = all.slice(0, 12).map(row => ({ ...row, previewOnly: true as const }));
    const load = vi.fn()
      .mockImplementationOnce(async () => {
        imports.records.next([...previews, ...all.slice(12)]);
        throw new HttpErrorResponse({ status: 503 });
      })
      .mockImplementationOnce(async () => {
        imports.records.next(previews);
        throw new HttpErrorResponse({ status: 503 });
      })
      .mockImplementationOnce(async () => imports.records.next(all));
    Object.assign(imports, { load });
    await TestBed.configureTestingModule({ imports: [LegacyDeviceMigrationPage], providers: [
      provideRouter([]), provideIonicAngular({ animated: false }),
      { provide: DataService, useValue: data }, { provide: LegacyImportService, useValue: imports },
      { provide: LegacyDeviceThemeService, useValue: themes }, { provide: NavController, useValue: nav },
    ] }).compileComponents();
    const fixture = TestBed.createComponent(LegacyDeviceMigrationPage);
    const page = fixture.componentInstance;
    const root: HTMLElement = fixture.nativeElement;
    await page.ionViewWillEnter();
    for (const count of [100, 12]) {
      fixture.detectChanges();
      expect(imports.records.value).toHaveLength(count);
      expect(root.querySelector('.apply-existing, input[name=password]')).toBeNull();
      expect(page.existingCount).toBe(0);
      await page.showSaved();
      await page.openWithTheme();
      expect(page.themeCount).toBe(0);
      expect(themes.saveBatch).not.toHaveBeenCalled();
      expect(nav.navigateRoot).not.toHaveBeenCalled();
      const retry = root.querySelector<HTMLButtonElement>('button.primary')!;
      expect(retry.textContent).toContain('重新读取资料');
      retry.click();
      await vi.waitFor(() => expect(page.checkingDirectory).toBe(false));
    }
    fixture.detectChanges();
    expect(root.querySelector('.apply-existing')?.textContent).toContain('全部 100 台');
    await page.showSaved();
    await page.openWithTheme();
    expect(themes.saveBatch).toHaveBeenCalledExactlyOnceWith(all.map(({ sourceCollection, sourceId }) =>
      ({ sourceCollection, sourceId })), 'legacy', expect.any(Function));
    expect(load).toHaveBeenCalledTimes(3);
    expect(imports.preview).not.toHaveBeenCalled();
    expect(imports.sync).not.toHaveBeenCalled();
    fixture.destroy();
  });

  it('uses the receiving account directory on return and never reauthenticates to retry saving or returning home', async () => {
    const { imports, page, themes, nav } = harness();
    page.phone = page.password = '';
    Object.assign(imports, { load: vi.fn(async () => imports.records.next([
      { ...item, sourceCollection: 'devices' },
      { ...item, sourceCollection: 'devices', sourceId: 'b'.repeat(24), previewOnly: true },
    ])) });
    await page.ionViewWillEnter();
    expect(page.existingCount).toBe(1);
    await page.showSaved();
    expect(page.themeCount).toBe(1);
    themes.saveBatch.mockReturnValueOnce(false);
    await page.openWithTheme();
    expect(page.error).toContain('未能全部保存');
    expect(nav.navigateRoot).not.toHaveBeenCalled();
    nav.navigateRoot.mockResolvedValueOnce(false);
    await page.openWithTheme();
    expect(page.error).toContain('暂时无法返回首页');
    expect(page.themeApplied).toBe(true);
    themes.saveBatch.mockReturnValue(false);
    await page.openWithTheme();
    expect(themes.saveBatch).toHaveBeenCalledTimes(2); // Initial failed write and one successful save.
    expect(nav.navigateRoot).toHaveBeenCalledTimes(2);
    expect(page.error).toBe('');
    expect(imports.preview).not.toHaveBeenCalled();
    expect(imports.sync).not.toHaveBeenCalled();
    page.ngOnDestroy();
  });

  it('saves an explicit change after a cancelled return and does not reuse the result for another batch', async () => {
    const { imports, page, themes, nav } = harness();
    const first: LegacyImportRecord = { ...item, sourceCollection: 'devices' };
    imports.records.next([first]);
    await page.showSaved();
    nav.navigateRoot.mockRejectedValueOnce(new Error('cancelled')).mockResolvedValueOnce(false);
    await page.openWithTheme();
    expect(page.themeApplied).toBe(true);
    page.themeChoice = 'modern';
    expect(page.themeApplied).toBe(false);
    await page.openWithTheme();
    expect(themes.saveBatch.mock.calls.map(call => call[1])).toEqual(['legacy', 'modern']);
    page.backToDevices();
    const second = { ...first, sourceId: 'b'.repeat(24) };
    imports.records.next([second]);
    await page.showSaved();
    page.themeChoice = 'modern';
    await page.openWithTheme();
    expect(themes.saveBatch).toHaveBeenCalledTimes(3);
    expect(themes.saveBatch).toHaveBeenLastCalledWith([{ sourceCollection: 'devices', sourceId: second.sourceId }],
      'modern', expect.any(Function));
    page.ngOnDestroy();
  });

  it('rechecks a failed theme batch on re-entry without repeating migration, and clears it on destroy', async () => {
    const { page, imports, themes } = harness();
    const saved: LegacyImportRecord = { ...item, sourceCollection: 'devices' };
    const load = vi.fn(async () => imports.records.next([saved]));
    Object.assign(imports, { load });
    imports.records.next([saved]);
    await page.showSaved();
    page.themeChoice = 'modern';
    themes.saveBatch.mockReturnValueOnce(false);
    await page.openWithTheme();
    expect(page.error).toContain('部分主题可能未恢复');
    page.ionViewWillLeave();
    await page.ionViewWillEnter();
    expect(load).toHaveBeenCalled();
    expect(page.themeCount).toBe(1);
    expect(page.themeChoice).toBe('modern');
    expect(page.error).toContain('无需再次登录');
    expect(imports.preview).not.toHaveBeenCalled();
    expect(imports.sync).not.toHaveBeenCalled();
    expect(themes.saveBatch).toHaveBeenCalledTimes(1);
    load.mockImplementation(async () => imports.records.next([]));
    page.ionViewWillLeave();
    await page.ionViewWillEnter();
    expect(page.error).toContain('设备清单已变化');
    await page.openWithTheme();
    expect(themes.saveBatch).toHaveBeenCalledTimes(1);
    page.ngOnDestroy();
    expect(page.themeCount).toBe(0);
  });

  it.each(['leave', 'pending login', 'stay'])('does not apply from a stale directory during theme recovery (%s)', async action => {
    const { page, imports, themes, nav, data } = harness();
    imports.records.next([{ ...item, sourceCollection: 'devices' }]);
    await page.showSaved();
    page.themeChoice = 'modern';
    themes.saveBatch.mockReturnValueOnce(false);
    await page.openWithTheme();
    page.ionViewWillLeave();
    let reject!: (reason: Error) => void;
    let resolve!: () => void;
    const load = vi.fn()
      .mockImplementationOnce(() => new Promise<void>((_, fail) => { reject = fail; }))
      .mockImplementationOnce(() => new Promise<void>(done => { resolve = done; }));
    Object.assign(imports, { load });
    const entering = page.ionViewWillEnter();
    await page.openWithTheme();
    expect(themes.saveBatch).toHaveBeenCalledTimes(1);
    reject(new Error('offline'));
    await entering;
    expect(page.error).toContain('无法核对设备清单');
    const retry = page.openWithTheme();
    if (action === 'leave') page.ionViewWillLeave();
    if (action === 'pending login') data.isAuthCommitted = false;
    resolve();
    await retry;
    expect(themes.saveBatch).toHaveBeenCalledTimes(action === 'stay' ? 2 : 1);
    expect(nav.navigateRoot).toHaveBeenCalledTimes(action === 'stay' ? 1 : 0);
    expect(imports.sync).not.toHaveBeenCalled();
    expect(imports.preview).not.toHaveBeenCalled();
    page.ngOnDestroy();
  });

  it('rejects an entire batch after removal, replacement by a preview or change of account', async () => {
    const { page, imports, themes, data, nav } = harness();
    const saved: LegacyImportRecord = { ...item, sourceCollection: 'devices' };
    imports.records.next([saved]);
    await page.showSaved();
    for (const records of [[], [{ ...saved, previewOnly: true as const }]]) {
      imports.records.next(records);
      await page.openWithTheme();
      expect(page.error).toContain('设备清单已变化');
    }
    imports.records.next([saved]);
    data.auth.uuid = 'another';
    data.authDataChanged.next();
    await page.openWithTheme();
    expect(page.themeCount).toBe(0);
    expect(themes.saveBatch).not.toHaveBeenCalled();
    expect(nav.navigateRoot).toHaveBeenCalledExactlyOnceWith('/home/device');
    page.ngOnDestroy();
  });

  it('reconciles a successful source-only receipt and keeps failures out of the batch', async () => {
    const { imports, page, themes } = harness();
    const source = { sourceCollection: 'devices' as const, sourceId: item.sourceId };
    const load = vi.fn(async () => imports.records.next([{ ...item, ...source }]));
    Object.assign(imports, { load });
    imports.preview.mockResolvedValue(previewPage(null));
    imports.sync.mockResolvedValue({ results: [source, { ...source, sourceId: 'c'.repeat(24), code: 'FAILED' }],
      summary: { saved: 1, failed: 1 }, nextOffset: null });
    await page.sync();
    expect(page.step).toBe(3);
    await page.chooseBatch();
    expect(load).toHaveBeenCalledOnce();
    expect(page.step).toBe(4);
    page.themeChoice = 'modern';
    await page.openWithTheme();
    expect(themes.saveBatch).toHaveBeenCalledExactlyOnceWith([source], 'modern', expect.any(Function));
    page.ngOnDestroy();
  });

  it('reads all pages before automatically saving and does not retain the password', async () => {
    const { page, imports } = harness();
    imports.preview.mockResolvedValueOnce(previewPage(1)).mockResolvedValueOnce(previewPage(null));
    imports.records.next([{ ...item, sourceCollection: 'devices' }]);
    imports.sync.mockResolvedValue({ results: [{ record: item }], nextOffset: null,
      summary: { total: 1, saved: 1, processed: 1, failed: 0, incomplete: 0, complete: true } });
    await page.sync();
    expect(imports.preview.mock.calls[1][0]).toEqual({ authorization: 'opaque', page: 1 });
    expect(page.password).toBe('');
    expect(imports.sync.mock.calls).toEqual([['opaque', 0]]);
    expect(page.preview).toBeUndefined();
    expect(page.step).toBe(4);
    page.ngOnDestroy();
  });

  it('resumes the last confirmed preview page after leaving during the next read, only on user action', async () => {
    const { page, imports, data } = harness();
    const continuation = new LegacyImportService({} as any, data as any);
    Object.assign(imports, {
      rememberInterrupted: continuation.rememberInterrupted.bind(continuation),
      takeInterrupted: continuation.takeInterrupted.bind(continuation),
      clearInterrupted: continuation.clearInterrupted.bind(continuation),
    });
    const delayed = new Subject<unknown>();
    imports.preview.mockResolvedValueOnce(previewPage(1)).mockReturnValueOnce(firstValueFrom(delayed))
      .mockResolvedValueOnce(previewPage(null));
    imports.sync.mockResolvedValue({ results: [], nextOffset: null, summary: { saved: 0, failed: 1 } });
    try {
      const running = page.sync();
      await vi.waitFor(() => expect(imports.preview).toHaveBeenCalledTimes(2));
      page.ionViewWillLeave();
      expect(page.preview).toBeUndefined();
      expect(page.phone).toBe('');
      expect(page.password).toBe('');
      await page.ionViewWillEnter();
      delayed.next(previewPage(null));
      await running;
      expect(page.step).toBe(2);
      expect(page.preview?.nextPage).toBe(1);
      expect(page.preview?.items).toEqual([]);
      expect(continuation.takeInterrupted()).toBeUndefined();
      expect(imports.preview).toHaveBeenCalledTimes(2);
      expect(imports.sync).not.toHaveBeenCalled();
      await page.sync();
      expect(imports.preview.mock.calls[2][0]).toEqual({ authorization: 'opaque', page: 1 });
      expect(imports.sync.mock.calls).toEqual([['opaque', 0]]);
    } finally {
      continuation.clearInterrupted();
      page.ngOnDestroy();
    }
  });

  it('resumes an interrupted read without saving before the last page', async () => {
    const { page, imports } = harness();
    imports.preview.mockResolvedValueOnce(previewPage(1)).mockRejectedValueOnce(new Error('offline'));
    await page.sync();
    expect(imports.sync).not.toHaveBeenCalled();
    expect(page.step).toBe(2);
    imports.preview.mockResolvedValueOnce(previewPage(null));
    imports.sync.mockResolvedValue({ results: [], nextOffset: null, summary: { saved: 1 } });
    await page.sync();
    expect(imports.preview.mock.calls[2][0]).toEqual({ authorization: 'opaque', page: 1 });
    expect(imports.sync).toHaveBeenCalledOnce();
    page.ngOnDestroy();
  });

  it('finishes all batches even when saved records need review', async () => {
    const { page, imports, router } = harness();
    imports.preview.mockResolvedValue(previewPage(null));
    const summary = { total: 51, processed: 50, saved: 50, failed: 0, incomplete: 1, complete: false };
    imports.sync.mockResolvedValueOnce({ results: [], nextOffset: 50, summary, expiresAt: Date.now() + 60000 })
      .mockResolvedValueOnce({ results: [], nextOffset: null, summary: { ...summary, processed: 51, saved: 51 }, expiresAt: Date.now() + 60000 });
    await page.sync();
    expect(imports.sync.mock.calls).toEqual([['opaque', 0], ['opaque', 50]]);
    expect(page.syncResult?.summary.complete).toBe(false);
    page.ionViewWillLeave();
    await page.ionViewWillEnter();
    expect(page.step).toBe(3);
    router.lastSuccessfulNavigation.mockReturnValue({ extras: { info: 'reverify' } });
    await page.ionViewWillEnter();
    expect(page.step).toBe(1);
    page.ngOnDestroy();
  });

  it('retries the interrupted batch with the same authorization and keeps earlier results', async () => {
    const { page, imports } = harness();
    imports.preview.mockResolvedValue(previewPage(null));
    const batch = { results: [item], nextOffset: 1, summary: { complete: false }, expiresAt: Date.now() + 60000 };
    imports.sync.mockResolvedValueOnce(batch).mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ ...batch, nextOffset: null, summary: { complete: true } });
    await page.sync();
    expect(page.step).toBe(2);
    await page.sync();
    expect(imports.sync.mock.calls).toEqual([['opaque', 0], ['opaque', 1], ['opaque', 1]]);
    expect(page.syncResult?.results).toHaveLength(2);
    expect(page.step).toBe(3);
    page.ngOnDestroy();
  });

  it('keeps separate malformed-source failures and shows upstream rate limits', async () => {
    const { page, imports } = harness();
    imports.preview.mockResolvedValue(previewPage(null));
    imports.sync.mockResolvedValue({ results: [
      { sourceCollection: 'devices', sourceId: null, status: 'failed', code: 'INVALID_SOURCE_ID' },
      { sourceCollection: 'devices', sourceId: null, status: 'failed', code: 'INVALID_SOURCE_ID' },
    ], nextOffset: null, summary: { total: 2, processed: 2, saved: 0, failed: 2, incomplete: 0, complete: false }, expiresAt: Date.now() + 60000 });
    await page.sync();
    expect(page.syncResult?.results).toHaveLength(2);
    page.reset();
    page.phone = '13800000000';
    page.password = 'test';
    imports.preview.mockRejectedValue(new HttpErrorResponse({ status: 429, error: { errorMessage: 'rate limited' } }));
    await page.sync();
    expect(page.error).toBe('验证尝试过于频繁，请稍后重试');
    page.ngOnDestroy();
  });

  it('invalidates the preview when the server expires the grant before the local clock does', async () => {
    const { page, imports } = harness();
    imports.preview.mockResolvedValue(previewPage(null));
    imports.sync.mockRejectedValue(new HttpErrorResponse({ status: 403, error: { errorCode: 'LEGACY_AUTH_EXPIRED' } }));
    await page.sync();
    expect(page.step).toBe(1);
    expect(page.error).toContain('重新验证');
    page.ngOnDestroy();
  });

  it('clears authorization when leaving and ignores an in-flight response', async () => {
    const { page, imports } = harness();
    let resolve!: (value: unknown) => void;
    imports.preview.mockReturnValue(new Promise(r => { resolve = r; }));
    const task = page.sync();
    await page.sync();
    expect(imports.preview).toHaveBeenCalledOnce();
    page.ionViewWillLeave();
    resolve(previewPage(null));
    await task;
    expect(page.preview).toBeUndefined();
    expect(page.password).toBe('');
    expect(imports.sync).not.toHaveBeenCalled();
    page.ngOnDestroy();
  });

  it('returns to the form for an empty account without starting a save', async () => {
    const { page, imports } = harness();
    imports.preview.mockResolvedValue({ ...previewPage(null), total: 0, items: [] });
    await page.sync();
    expect(page.step).toBe(1);
    expect(page.error).toContain('没有');
    expect(imports.sync).not.toHaveBeenCalled();
    page.ngOnDestroy();
  });
});
