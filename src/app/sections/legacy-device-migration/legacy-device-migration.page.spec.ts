import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, convertToParamMap, provideRouter } from '@angular/router';
import { NavController, provideIonicAngular } from '@ionic/angular/standalone';
import { DataService } from '../../core/services/data.service';
import { LegacyImportService } from '../../core/services/legacy-import.service';
import { HttpErrorResponse } from '@angular/common/http';
import { BehaviorSubject, Subject } from 'rxjs';
import { LegacyDeviceMigrationPage } from './legacy-device-migration.page';

const item = { sourceCollection: 'devices', sourceId: 'a'.repeat(24), snapshot: { deviceName: 'old', displayName: 'Lamp' } };
const previewPage = (nextPage: number | null) => ({
  authorization: 'opaque', items: [item], issues: [], nextPage,
  previewComplete: nextPage === null, total: 1, expiresAt: Date.now() + 60000,
});
function harness() {
  const imports = { preview: vi.fn(), sync: vi.fn(), load: vi.fn(async () => []), records: new BehaviorSubject([]) };
  const data = { auth: { accessToken: 'test' }, sessionEpoch: 1, authDataChanged: new Subject<void>() };
  const page = new LegacyDeviceMigrationPage(imports as any, data as any,
    { snapshot: { paramMap: new Map() } } as any, { navigateRoot: vi.fn() } as any);
  page.phone = '13800000000';
  page.password = 'not-a-real-password';
  return { page, imports, data };
}
describe('legacy device one-confirmation import', () => {
  it('renders the saved source and passes only its identifier to the cloud guide', async () => {
    const data = { auth: { accessToken: 'test' }, sessionEpoch: 1, authDataChanged: new Subject<void>() };
    const imports = { detail: vi.fn().mockResolvedValue({ ...item, snapshot: {
      ...item.snapshot, layout: { format: 'layouter', data: { version: '2.0.0' } },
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
    expect(root.querySelector('details')?.textContent).toContain('2.0.0');
    root.querySelector<HTMLButtonElement>('.actions button')!.click();
    expect(nav.navigateForward).toHaveBeenCalledWith('/guide/key', {
      queryParams: { sourceCollection: item.sourceCollection, sourceId: item.sourceId },
    });
    fixture.destroy();
  });

  it('finishes the full preview before confirmation and does not retain the password', async () => {
    const { page, imports } = harness();
    imports.preview.mockResolvedValueOnce(previewPage(1)).mockResolvedValueOnce(previewPage(null));
    await page.beginPreview();
    expect(imports.preview.mock.calls[1][0]).toEqual({ authorization: 'opaque', page: 1 });
    expect(page.password).toBe('');
    expect(page.preview?.items).toHaveLength(1);
    expect(page.canConfirm).toBe(true);
    expect(imports.sync).not.toHaveBeenCalled();
    page.ngOnDestroy();
  });

  it('keeps interrupted preview unconfirmed and resumes the same page', async () => {
    const { page, imports } = harness();
    imports.preview.mockResolvedValueOnce(previewPage(1)).mockRejectedValueOnce(new Error('offline'));
    await page.beginPreview();
    expect(page.canConfirm).toBe(false);
    imports.preview.mockResolvedValueOnce(previewPage(null));
    await page.continuePreview();
    expect(page.canConfirm).toBe(true);
    page.ngOnDestroy();
  });

  it('continues sync batches after one confirmation and keeps incomplete distinct from finished', async () => {
    const { page, imports } = harness();
    imports.preview.mockResolvedValue(previewPage(null));
    await page.beginPreview();
    const summary = { total: 51, processed: 50, saved: 50, failed: 0, incomplete: 1, complete: false };
    imports.sync.mockResolvedValueOnce({ results: [], nextOffset: 50, summary, expiresAt: Date.now() + 60000 })
      .mockResolvedValueOnce({ results: [], nextOffset: null, summary: { ...summary, processed: 51 }, expiresAt: Date.now() + 60000 });
    await page.confirmSync();
    expect(imports.sync.mock.calls).toEqual([['opaque', 0], ['opaque', 50]]);
    expect(page.syncResult?.summary.complete).toBe(false);
    expect(imports.load).toHaveBeenCalledOnce();
    page.ngOnDestroy();
  });

  it('retries the interrupted batch with the same authorization and keeps earlier results', async () => {
    const { page, imports } = harness();
    imports.preview.mockResolvedValue(previewPage(null));
    await page.beginPreview();
    const batch = { results: [item], nextOffset: 1, summary: { complete: false }, expiresAt: Date.now() + 60000 };
    imports.sync.mockResolvedValueOnce(batch).mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ ...batch, nextOffset: null, summary: { complete: true } });
    await page.confirmSync();
    await page.confirmSync();
    expect(imports.sync.mock.calls).toEqual([['opaque', 0], ['opaque', 1], ['opaque', 1]]);
    expect(page.syncResult?.results).toHaveLength(2);
    expect(page.canConfirm).toBe(false);
    page.ngOnDestroy();
  });

  it('keeps separate malformed-source failures and shows upstream rate limits', async () => {
    const { page, imports } = harness();
    imports.preview.mockResolvedValue(previewPage(null));
    await page.beginPreview();
    imports.sync.mockResolvedValue({ results: [
      { sourceCollection: 'devices', sourceId: null, status: 'failed', code: 'INVALID_SOURCE_ID' },
      { sourceCollection: 'devices', sourceId: null, status: 'failed', code: 'INVALID_SOURCE_ID' },
    ], nextOffset: null, summary: { total: 2, processed: 2, saved: 0, failed: 2, incomplete: 0, complete: false }, expiresAt: Date.now() + 60000 });
    await page.confirmSync();
    expect(page.syncResult?.results).toHaveLength(2);
    page.password = 'test';
    imports.preview.mockRejectedValue(new HttpErrorResponse({ status: 429, error: { errorMessage: 'rate limited' } }));
    await page.beginPreview();
    expect(page.error).toBe('验证尝试过于频繁，请稍后重试');
    page.ngOnDestroy();
  });

  it('invalidates the preview when the server expires the grant before the local clock does', async () => {
    const { page, imports } = harness();
    imports.preview.mockResolvedValue(previewPage(null));
    imports.sync.mockRejectedValue(new HttpErrorResponse({ status: 403, error: { errorCode: 'LEGACY_AUTH_EXPIRED' } }));
    await page.beginPreview();
    await page.confirmSync();
    expect(page.canConfirm).toBe(false);
    expect(page.error).toContain('重新验证');
    page.ngOnDestroy();
  });

  it('clears authorization when leaving and ignores an in-flight response', async () => {
    const { page, imports } = harness();
    let resolve!: (value: unknown) => void;
    imports.preview.mockReturnValue(new Promise(r => { resolve = r; }));
    const task = page.beginPreview();
    page.ionViewWillLeave();
    resolve(previewPage(null));
    await task;
    expect(page.preview).toBeUndefined();
    expect(page.password).toBe('');
    page.ngOnDestroy();
  });
});
