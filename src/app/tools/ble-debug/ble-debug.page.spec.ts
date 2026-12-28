import { describe, it, expect, vi, afterEach } from 'vitest';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { provideIonicAngular, ToastController } from '@ionic/angular/standalone';
import { bleScanner } from '../../core/bluetooth/scan';
import { BleDebugPage } from './ble-debug.page';

const deferred = () => { let resolve!: () => void; const promise = new Promise<void>(r => resolve = r); return { promise, resolve }; };
function setup() {
  const page = new BleDebugPage({ run: (fn: () => void) => fn() } as any,
    { markForCheck: vi.fn(), detectChanges: vi.fn() } as any, { create: vi.fn() } as any);
  Object.defineProperty(page, 'isWeb', { value: false });
  vi.spyOn(page as any, 'ensureInitialized').mockResolvedValue(undefined);
  vi.spyOn(page as any, 'showToast').mockResolvedValue(undefined);
  return page;
}
afterEach(() => { TestBed.resetTestingModule(); vi.restoreAllMocks(); });
describe('BLE debugger scan empty outcome', () => {
  it('renders scanning, deferred stop and confirmed stop on the scanner itself', async () => {
    await TestBed.configureTestingModule({ imports: [BleDebugPage], providers: [
      provideRouter([]), provideIonicAngular({ animated: false }), { provide: ToastController, useValue: {} },
    ] }).compileComponents();
    const fixture = TestBed.createComponent(BleDebugPage);
    const page = fixture.componentInstance, el = fixture.nativeElement as HTMLElement;
    Object.defineProperty(page, 'isWeb', { value: false });
    vi.spyOn(page as any, 'ensureInitialized').mockResolvedValue(undefined);
    const scan = deferred();
    vi.spyOn(bleScanner, 'run').mockReturnValueOnce(scan.promise);
    const button = () => el.querySelector<HTMLButtonElement>('.scan-bottom-action button')!;
    const title = () => el.querySelector('.design-empty strong')?.textContent?.trim();
    fixture.detectChanges();
    expect(title()).toBe('还没有扫描结果');
    button().click(); await Promise.resolve(); await Promise.resolve(); fixture.detectChanges();
    expect(title()).toBe('正在发现设备…');
    button().click(); fixture.detectChanges();
    expect(title()).toBe('正在停止扫描…');
    expect(button().disabled).toBe(true);
    scan.resolve(); await fixture.whenStable(); fixture.detectChanges();
    expect(title()).toBe('扫描已停止');
    expect(button().disabled).toBe(false);
  });
  it('reproduces completed zero results without returning to initial waiting', async () => {
    const page = setup(), scan = deferred();
    vi.spyOn(bleScanner, 'run').mockReturnValue(scan.promise);
    expect(page.scanEmptyTitle).toBe('还没有扫描结果');
    const work = page.startScan(); await Promise.resolve(); await Promise.resolve();
    expect(page.scanEmptyTitle).toBe('正在发现设备…');
    scan.resolve(); await work;
    expect(page.devices).toEqual([]); expect(page.isScanning).toBe(false);
    expect(page.scanEmptyTitle).toBe('扫描完成，未发现设备');
  });
  it.each(['BLE_SCAN_CANCELLED', 'BLE_SCAN_CLOSE_FAILED'])('waits for the stop receipt %s', async code => {
    const page = setup();
    let close!: (reason: Error) => void;
    vi.spyOn(bleScanner, 'run').mockReturnValueOnce(new Promise<void>((_, reject) => { close = reject; }));
    const work = page.startScan(); await Promise.resolve(); await Promise.resolve();
    const stop = page.stopScan();
    expect(page.scanEmptyTitle).toContain('正在停止');
    close(Error(code)); await Promise.all([stop, work]);
    expect(page.isScanning).toBe(false);
    if (code === 'BLE_SCAN_CANCELLED') expect(page.scanEmptyTitle).toBe('扫描已停止');
    else {
      expect(page.scanEmptyTitle).toContain('停止未确认');
      await page.stopScan();
      expect(page.scanState).toBe('failed');
    }
  });

  it('keeps failures distinct and retires callbacks after leaving', async () => {
    const page = setup();
    const run = vi.spyOn(bleScanner, 'run').mockRejectedValueOnce(Error('BLE_SCAN_THROTTLED'));
    await page.startScan(); expect(page.scanState).toBe('failed');
    await page.stopScan(); expect(page.scanEmptyTitle).toBe('扫描未完成，请重试');
    const scan = deferred(); let late: ((value: any) => void) | undefined;
    run.mockImplementationOnce((_services, _timeout, _signal, callback) => { late = value => callback(value, vi.fn()); return scan.promise; });
    const work = page.startScan(); await Promise.resolve(); await Promise.resolve();
    page.ionViewWillLeave();
    late?.({ device: { deviceId: 'synthetic-only' } }); scan.resolve(); await work;
    expect(page.devices).toEqual([]); expect(page.scanEmptyTitle).toBe('扫描已停止');
  });
});
