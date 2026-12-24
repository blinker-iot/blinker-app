import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { provideIonicAngular, ToastController } from '@ionic/angular/standalone';
import { Capacitor } from '@capacitor/core';
import { BleClient } from '@capacitor-community/bluetooth-le';
import { bleScanner } from '../../core/bluetooth/scan';
import { BleOtaPage } from './ble-ota.page';
import { BLE_OTA_SERVICE_UUID } from '../ota/ota-protocol';

const ports = {
  platform: 'android',
  ble: {
    initialize: vi.fn(), isEnabled: vi.fn(), requestEnable: vi.fn(), requestDevice: vi.fn(),
    connect: vi.fn(), disconnect: vi.fn(), write: vi.fn(), writeWithoutResponse: vi.fn(),
  },
  run: vi.fn(),
};

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const turn = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };
async function render() {
  const present = vi.fn(async () => undefined);
  const create = vi.fn(async () => ({ present }));
  await TestBed.configureTestingModule({ imports: [BleOtaPage], providers: [
    provideRouter([]), provideIonicAngular({ animated: false }),
    { provide: ToastController, useValue: { create } },
  ] }).compileComponents();
  const fixture = TestBed.createComponent(BleOtaPage);
  fixture.detectChanges();
  const element = fixture.nativeElement as HTMLElement;
  return { page: fixture.componentInstance, fixture, element, create, present,
    paint: () => fixture.detectChanges(),
    scanButton: () => element.querySelector('.secondary-button')?.textContent?.trim(),
    emptyTitle: () => element.querySelector('.result-empty strong')?.textContent?.trim(),
  };
}

describe('BLE OTA scan terminal state on the real page template', () => {
  beforeEach(() => {
    vi.resetAllMocks(); ports.platform = 'android';
    ports.ble.initialize.mockResolvedValue(undefined);
    ports.ble.isEnabled.mockResolvedValue(true);
    vi.spyOn(Capacitor, 'getPlatform').mockImplementation(() => ports.platform);
    vi.spyOn(Capacitor, 'isNativePlatform').mockImplementation(() => ports.platform !== 'web');
    vi.spyOn(bleScanner, 'run').mockImplementation(ports.run);
    vi.spyOn(BleClient, 'initialize').mockImplementation(ports.ble.initialize);
    vi.spyOn(BleClient, 'isEnabled').mockImplementation(ports.ble.isEnabled);
    vi.spyOn(BleClient, 'requestEnable').mockImplementation(ports.ble.requestEnable);
    vi.spyOn(BleClient, 'requestDevice').mockImplementation(ports.ble.requestDevice);
    vi.spyOn(BleClient, 'connect').mockImplementation(ports.ble.connect);
    vi.spyOn(BleClient, 'disconnect').mockImplementation(ports.ble.disconnect);
    vi.spyOn(BleClient, 'write').mockImplementation(ports.ble.write);
    vi.spyOn(BleClient, 'writeWithoutResponse').mockImplementation(ports.ble.writeWithoutResponse);
  });
  afterEach(() => {
    TestBed.resetTestingModule();
    expect(ports.ble.connect).not.toHaveBeenCalled();
    expect(ports.ble.disconnect).not.toHaveBeenCalled();
    expect(ports.ble.write).not.toHaveBeenCalled();
    expect(ports.ble.writeWithoutResponse).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });

  it('distinguishes initial, pending initialization, discovery and zero-result completion', async () => {
    const init = deferred<void>(), scan = deferred<void>();
    ports.ble.initialize.mockReturnValueOnce(init.promise);
    ports.run.mockReturnValueOnce(scan.promise);
    const f = await render();
    expect(f.emptyTitle()).toBe('等待扫描');
    expect(f.scanButton()).toBe('扫描 OTA 设备');
    const work = f.page.startScan(); f.paint();
    expect(f.emptyTitle()).toBe('正在准备扫描…');
    expect(ports.run).not.toHaveBeenCalled();
    init.resolve(); await turn(); f.paint();
    expect(f.emptyTitle()).toBe('正在发现设备…');
    expect(f.scanButton()).toBe('停止扫描');
    expect(ports.run).toHaveBeenCalledExactlyOnceWith(
      [BLE_OTA_SERVICE_UUID], 12000, expect.any(AbortSignal), expect.any(Function));
    scan.resolve(); await work; f.paint();
    expect(f.emptyTitle()).toBe('扫描已完成，未发现 OTA 设备');
    expect(f.scanButton()).toBe('未发现设备 · 重新扫描');
    expect(f.element.textContent).toContain('请确认设备已进入 BLE OTA 模式后重新扫描');
    expect(f.element.querySelector('.ota-status')).toBeNull();
    expect(f.present).not.toHaveBeenCalled();
  });

  it('keeps a completed result count without replacing an existing firmware-transfer failure', async () => {
    const scan = deferred<void>(); ports.run.mockReturnValueOnce(scan.promise);
    const f = await render();
    f.page.state = 'error'; f.page.statusMessage = 'OTA 升级失败'; f.page.statusDetail = '原传输失败';
    const work = f.page.startScan(); await turn();
    ports.run.mock.calls[0][3]({ device: { deviceId: 'synthetic-ota', name: '测试设备' }, rssi: -70 });
    scan.resolve(); await work; f.paint();
    expect(f.element.querySelector('.scan-status')?.textContent).toContain('扫描完成，发现 1 台 OTA 设备');
    expect(f.scanButton()).toBe('发现 1 台 · 重新扫描');
    expect(f.element.querySelector('.ota-status')?.textContent).toContain('原传输失败');
    expect(f.page.state).toBe('error');
    expect(f.element.querySelector('.scan-status')?.textContent).not.toContain('synthetic-ota');
  });

  it('publishes a manual stop only after scan settlement and coalesces repeated stop requests', async () => {
    const scan = deferred<void>(); ports.run.mockReturnValueOnce(scan.promise);
    const f = await render(), work = f.page.startScan(); await turn();
    let done = false;
    const stop = f.page.stopScan().then(() => { done = true; });
    const same = f.page.stopScan(); await turn(); f.paint();
    expect(done).toBe(false);
    expect(f.emptyTitle()).toBe('正在停止扫描…');
    expect(f.scanButton()).toBe('正在停止扫描…');
    expect(f.element.querySelector<HTMLButtonElement>('.secondary-button')!.disabled).toBe(true);
    scan.reject(Error('BLE_SCAN_CANCELLED')); await Promise.all([work, stop, same]); f.paint();
    expect(f.emptyTitle()).toBe('扫描已停止');
    expect(f.scanButton()).toBe('已停止 · 重新扫描');
    expect(ports.run).toHaveBeenCalledOnce();
    expect(f.present).not.toHaveBeenCalled();
  });

  it('requires an explicit native OTA selection after discovery and still requires a firmware file', async () => {
    const scan = deferred<void>(); ports.run.mockReturnValueOnce(scan.promise);
    const f = await render(), work = f.page.startScan(); await turn();
    ports.run.mock.calls[0][3]({ device: { deviceId: 'synthetic-choice', name: '测试 OTA' } });
    scan.resolve(); await work; f.paint();
    expect(f.page.selectedDevice).toBeUndefined();
    expect(f.page.canUpload).toBe(false);
    f.element.querySelector<HTMLButtonElement>('.result-row')!.click(); f.paint();
    expect(f.page.selectedDevice?.deviceId).toBe('synthetic-choice');
    expect(f.page.scanPhase).toBe('completed');
    expect(f.page.canUpload).toBe(false);
    const input = f.element.querySelector<HTMLInputElement>('.file-input')!;
    Object.defineProperty(input, 'files', { value: [new File(['synthetic'], 'test.bin')] });
    input.dispatchEvent(new Event('change')); f.paint();
    expect(f.page.canUpload).toBe(true);
    expect(ports.ble.requestDevice).not.toHaveBeenCalled();
    ports.run.mockResolvedValueOnce(undefined);
    await f.page.startScan(); f.paint();
    expect(f.page.selectedDevice).toBeUndefined();
    expect(f.page.canUpload).toBe(false);
    expect(f.emptyTitle()).toContain('未发现');
    expect(f.element.querySelector('.ota-status')?.textContent).not.toContain('已选择 测试 OTA');
    expect(f.element.querySelector('.ota-status')?.textContent).toContain('请选择 OTA 设备');
  });

  it.each(['failed-close', 'leave', 'file', 'device'])('retires upload on %s during scan shutdown', async reason => {
    const scan = deferred<void>(); ports.run.mockReturnValueOnce(scan.promise);
    const f = await render(), work = f.page.startScan(); await turn();
    const report = ports.run.mock.calls[0][3];
    report({ device: { deviceId: 'first' } });
    f.page.selectDevice(f.page.devices[0]);
    f.page.firmwareFile = new File(['test'], 'test.bin');
    expect(f.page.canUpload).toBe(true);
    const upload = f.page.upload();
    if (reason === 'leave') { f.page.ionViewWillLeave(); f.page.ionViewDidEnter(); }
    if (reason === 'file') f.page.firmwareFile = new File(['other'], 'other.bin');
    if (reason === 'device') f.page.selectDevice({ ...f.page.devices[0], deviceId: 'other' });
    scan.reject(Error(reason === 'failed-close' ? 'BLE_SCAN_CLOSE_FAILED' : 'BLE_SCAN_CANCELLED'));
    await Promise.all([work, upload]); f.paint();
    expect(f.page.isBusy).toBe(false);
    expect(ports.ble.connect).not.toHaveBeenCalled();
    if (reason === 'failed-close') expect(f.page.canUpload).toBe(false);
  });

  it('keeps the browser chooser selection separate from native discovery and never starts OTA', async () => {
    ports.platform = 'web';
    ports.ble.requestDevice.mockResolvedValueOnce({ deviceId: 'synthetic-web-choice', name: '测试 OTA' });
    const f = await render(); await f.page.startScan(); f.paint();
    expect(f.page.selectedDevice?.deviceId).toBe('synthetic-web-choice');
    expect(f.scanButton()).toBe('选择 OTA 设备');
    expect(f.page.scanPhase).toBe('completed');
    expect(f.page.canUpload).toBe(false);
    expect(ports.ble.requestDevice).toHaveBeenCalledExactlyOnceWith({ services: [BLE_OTA_SERVICE_UUID] });
    expect(ports.run).not.toHaveBeenCalled();
  });

  it.each(['BLE_SCAN_CLOSE_FAILED', 'BLE_SCAN_RESOURCES'])(
    'retains %s when stop races the rejection, without a successful-stop overwrite', async code => {
      const scan = deferred<void>(); ports.run.mockReturnValueOnce(scan.promise);
      const f = await render(), work = f.page.startScan(); await turn();
      const stop = f.page.stopScan(); scan.reject(Error(code));
      await Promise.all([work, stop]); f.paint();
      expect(f.emptyTitle()).toBe('扫描失败');
      expect(f.scanButton()).toBe('扫描失败 · 重试');
      expect(f.page.scanPhase).toBe('failed');
      expect(f.element.textContent).not.toContain('等待扫描');
      expect(f.present).toHaveBeenCalledOnce();
      await f.page.stopScan(); f.paint();
      expect(f.emptyTitle()).toBe('扫描失败');
      expect(f.present).toHaveBeenCalledOnce();
    });

  it('keeps a start failure visible and allows one explicit new scan', async () => {
    ports.run.mockRejectedValueOnce(Error('BLE_SCAN_PERMISSION')).mockResolvedValueOnce(undefined);
    const f = await render(); await f.page.startScan(); f.paint();
    expect(f.emptyTitle()).toBe('扫描失败');
    expect(f.element.textContent).toContain('请在系统设置中允许蓝牙扫描和附近设备权限');
    await f.page.startScan(); f.paint();
    expect(f.emptyTitle()).toBe('扫描已完成，未发现 OTA 设备');
    expect(ports.run).toHaveBeenCalledTimes(2);
    expect(f.present).toHaveBeenCalledOnce();
  });

  it('does not dispatch from a late initialization after leaving and re-entering', async () => {
    const init = deferred<void>(); ports.ble.initialize.mockReturnValueOnce(init.promise);
    const f = await render(), old = f.page.startScan();
    f.page.ionViewWillLeave(); f.page.ionViewDidEnter();
    await f.page.startScan(); // The old acquisition has not settled yet.
    expect(ports.run).not.toHaveBeenCalled();
    init.resolve(); await old; f.paint();
    expect(f.emptyTitle()).toBe('扫描已停止');
    expect(ports.ble.isEnabled).not.toHaveBeenCalled();
    expect(ports.ble.requestEnable).not.toHaveBeenCalled();
    ports.run.mockResolvedValueOnce(undefined);
    await f.page.startScan(); f.paint();
    expect(ports.run).toHaveBeenCalledOnce();
    expect(f.emptyTitle()).toBe('扫描已完成，未发现 OTA 设备');
  });

  it('does not open a late Bluetooth enable prompt after leaving', async () => {
    const enabled = deferred<boolean>(); ports.ble.isEnabled.mockReturnValueOnce(enabled.promise);
    const f = await render(), work = f.page.startScan(); await turn();
    f.page.ionViewWillLeave(); f.page.ionViewDidEnter();
    enabled.resolve(false); await work; f.paint();
    expect(ports.ble.requestEnable).not.toHaveBeenCalled();
    expect(ports.run).not.toHaveBeenCalled();
    expect(f.emptyTitle()).toBe('扫描已停止');
  });

  it('rejects old observations across leave, closing and a successor scan', async () => {
    const oldScan = deferred<void>(), nextScan = deferred<void>();
    ports.run.mockReturnValueOnce(oldScan.promise).mockReturnValueOnce(nextScan.promise);
    const f = await render(), old = f.page.startScan(); await turn();
    const observe = ports.run.mock.calls[0][3];
    f.page.ionViewWillLeave(); f.page.ionViewDidEnter();
    observe({ device: { deviceId: 'old' } });
    await f.page.startScan(); expect(ports.run).toHaveBeenCalledOnce();
    oldScan.reject(Error('BLE_SCAN_CANCELLED')); await old;
    const next = f.page.startScan(); await turn();
    observe({ device: { deviceId: 'old' } });
    expect(f.page.devices).toEqual([]);
    ports.run.mock.calls[1][3]({ device: { deviceId: 'current' } });
    nextScan.resolve(); await next; f.paint();
    expect(f.page.devices.map(d => d.deviceId)).toEqual(['current']);
    expect(f.page.scanPhase).toBe('completed');
  });

  it('does not publish a late web picker selection after leaving', async () => {
    ports.platform = 'web'; const chosen = deferred<{ deviceId: string }>();
    ports.ble.requestDevice.mockReturnValueOnce(chosen.promise);
    const f = await render(), work = f.page.startScan(); await turn();
    f.page.ionViewWillLeave();
    chosen.resolve({ deviceId: 'late-picker' }); await work; f.paint();
    expect(f.page.selectedDevice).toBeUndefined(); expect(f.page.devices).toEqual([]);
    expect(f.emptyTitle()).toBe('扫描已停止');
    expect(ports.run).not.toHaveBeenCalled();
    expect(f.present).not.toHaveBeenCalled();
  });
});
