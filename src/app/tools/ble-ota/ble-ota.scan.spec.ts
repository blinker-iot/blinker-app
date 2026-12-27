import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { provideIonicAngular, ToastController } from '@ionic/angular/standalone';
import { Capacitor } from '@capacitor/core';
import { BleClient } from '@capacitor-community/bluetooth-le';
import { bleScanner } from '../../core/bluetooth/scan';
import { BleOtaPage } from './ble-ota.page';
import {
  BLE_OTA_COMMAND_CHARACTERISTIC_UUID, BLE_OTA_FIRMWARE_CHARACTERISTIC_UUID, BLE_OTA_SERVICE_UUID,
  OTA_ACK_CRC_ERROR, OTA_ACK_INDEX_ERROR, OTA_ACK_SIGNATURE_ERROR, OTA_COMMAND_ACK,
  OTA_COMMAND_START_FLASH, OTA_COMMAND_STOP, OTA_SECTOR_SIZE,
  buildCommandFrame, bytesToDataView,
} from '../ota/ota-protocol';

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

describe('BLE OTA transfer outcome on the real page', () => {
  afterEach(() => {
    TestBed.resetTestingModule();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  type Respond = (status?: number, expected?: number) => void;
  async function transfer(options: {
    packet?: (value: DataView, respond: Respond) => void | Promise<void>;
    size?: number;
    mtu?: number;
    stopWrite?: Promise<void>;
  } = {}) {
    const commands: number[] = [];
    const stopped = deferred<void>();
    const notify = new Map<string, (value: DataView) => void>();
    let disconnected!: (id: string) => void;
    const reply = (id: number, status = 0) => notify.get(BLE_OTA_COMMAND_CHARACTERISTIC_UUID)!(
      bytesToDataView(buildCommandFrame(OTA_COMMAND_ACK, id + (status << 16))));
    vi.spyOn(Capacitor, 'getPlatform').mockReturnValue('android');
    vi.spyOn(BleClient, 'initialize').mockResolvedValue(undefined);
    vi.spyOn(BleClient, 'isEnabled').mockResolvedValue(true);
    vi.spyOn(BleClient, 'connect').mockImplementation(async (_id, onDisconnect) => { disconnected = onDisconnect!; });
    vi.spyOn(BleClient, 'requestConnectionPriority').mockResolvedValue(undefined);
    vi.spyOn(BleClient, 'getMtu').mockResolvedValue(options.mtu ?? 23);
    vi.spyOn(BleClient, 'startNotifications').mockImplementation(async (_id, _service, uuid, fn) => {
      notify.set(uuid, fn);
    });
    vi.spyOn(BleClient, 'stopNotifications').mockResolvedValue(undefined);
    vi.spyOn(BleClient, 'disconnect').mockResolvedValue(undefined);
    vi.spyOn(BleClient, 'writeWithoutResponse').mockImplementation(async (_id, _service, uuid, value) => {
      if (uuid === BLE_OTA_FIRMWARE_CHARACTERISTIC_UUID) {
        const index = value.getUint16(0, true);
        const respond: Respond = (status = 0, expected = 0) =>
          notify.get(uuid)!(bytesToDataView(buildCommandFrame(index, status + (expected << 16))));
        if (options.packet) return options.packet(value, respond);
        if (value.getUint8(2) === 0xff) respond();
        return;
      }
      const id = value.getUint16(0, true);
      commands.push(id);
      if (id === OTA_COMMAND_STOP) {
        stopped.resolve();
        return options.stopWrite;
      }
      reply(id);
    });
    const f = await render();
    f.page.selectDevice({ deviceId: 'board', lastSeen: 0 });
    f.page.firmwareFile = new File([new Uint8Array(options.size ?? 2)], 'demo.bin');
    // Assigning fields directly does not dirty a zoneless fixture as the
    // real file-input change handler does. Render the new @if branch first.
    f.fixture.changeDetectorRef.markForCheck();
    f.paint();
    await f.fixture.whenStable();
    return { ...f, commands, stopSent: stopped.promise,
      reply: (status = 0) => reply(OTA_COMMAND_STOP, status), drop: () => disconnected('board') };
  }

  function expectSending(f: Awaited<ReturnType<typeof transfer>>, progress: number, sector: string) {
    // Do not call detectChanges here: the page must already have published
    // its progress while the native write or sector acknowledgement is pending.
    f.fixture.checkNoChanges();
    expect(f.element.querySelector('.status-copy strong')?.textContent).toBe(`正在发送固件 ${progress}%`);
    expect(f.element.querySelector('.status-copy small')?.textContent).toBe(`分片 ${sector}`);
    expect(f.element.querySelector('[role="progressbar"]')?.getAttribute('aria-valuenow')).toBe(String(progress));
  }

  it.each([false, true])('bounds sector requests even when the device revisits an index (cycle=%s)', async cycle => {
    const sent: number[] = [];
    const finalWrite = deferred<void>(), release = deferred<void>();
    const f = await transfer({
      size: cycle ? OTA_SECTOR_SIZE + 1 : 2, mtu: 513,
      packet: async (value, respond) => {
        if (value.getUint8(2) !== 0xff) return;
        const index = value.getUint16(0, true);
        sent.push(index);
        if (cycle && sent.length === 1) {
          finalWrite.resolve();
          await release.promise;
        }
        // Keep the test finite even if an implementation resets its retry counter.
        if (sent.length > 8) return respond(OTA_ACK_SIGNATURE_ERROR);
        respond(OTA_ACK_INDEX_ERROR, cycle ? 1 - index : index);
      },
    });
    const work = f.page.upload();
    try {
      if (cycle) {
        await Promise.race([finalWrite.promise, work]);
        // Eight 507-byte writes have yielded to the event loop before packet nine.
        expectSending(f, 97, '1 / 2');
      }
    } finally {
      release.resolve();
      await work;
    }
    expect(sent).toEqual(cycle ? [0, 1, 0, 1, 0, 1, 0, 1] : [0, 0, 0, 0]);
    expect(f.page.state).toBe('error');
    expect(f.page.statusDetail).toContain('多次发送失败');
    expect(f.commands).toEqual([OTA_COMMAND_START_FLASH]);
    expect(BleClient.disconnect).toHaveBeenCalledOnce();
  });

  it('retries an explicit sector CRC rejection and accepts a synchronous final ACK', async () => {
    let sends = 0;
    const f = await transfer({ packet: (_, respond) => respond(++sends === 1 ? OTA_ACK_CRC_ERROR : 0) });
    const work = f.page.upload();
    await f.stopSent;
    expect(sends).toBe(2);
    expect(f.page.progress).toBe(99);
    f.reply();
    await work;
    expect(f.page.state).toBe('success');
    expect(f.commands).toEqual([OTA_COMMAND_START_FLASH, OTA_COMMAND_STOP]);
  });

  it('gives the device a full ACK window after two slow packet writes', async () => {
    const first = deferred<void>(), last = deferred<void>();
    const firstWrite = deferred<void>(), lastWrite = deferred<void>();
    let reply!: Respond;
    let packets = 0;
    const f = await transfer({ size: 20, packet: (value, respond) => {
      packets++;
      if (value.getUint8(2) !== 0xff) {
        first.resolve();
        return firstWrite.promise;
      }
      reply = respond;
      last.resolve();
      return lastWrite.promise;
    } });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const work = f.page.upload();
    await first.promise;
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(9000);
    hidden.mockReturnValue(false);
    document.dispatchEvent(new Event('visibilitychange'));
    expect(packets).toBe(1);
    firstWrite.resolve();
    await last.promise;
    await vi.advanceTimersByTimeAsync(9000);
    lastWrite.resolve();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(14999);
    expect(packets).toBe(2);
    expect(f.page.statusMessage).not.toContain('100%');
    expect(f.commands).toEqual([OTA_COMMAND_START_FLASH]);
    reply();
    await f.stopSent;
    f.reply();
    await work;
    expect(f.page.state).toBe('success');
    expect(packets).toBe(2);
  });

  it('does not replay a sector on a missing ACK or a late response', async () => {
    const written = deferred<void>();
    let late!: Respond;
    let packets = 0;
    const f = await transfer({ packet: (_, respond) => { packets++; late = respond; written.resolve(); } });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const work = f.page.upload();
    await written.promise;
    // Drain the write continuation before advancing the ACK clock.
    await vi.advanceTimersByTimeAsync(0);
    let remaining = 15001;
    try {
      expectSending(f, 98, '1 / 1');
      await vi.advanceTimersByTimeAsync(14999);
      remaining = 2;
      expectSending(f, 98, '1 / 1');
      expect(f.page.isBusy).toBe(true);
    } finally {
      await vi.advanceTimersByTimeAsync(remaining);
      await work;
    }
    late();
    await turn();
    expect(f.page.state).toBe('error');
    expect(f.page.statusDetail).toContain('响应超时');
    expect(f.commands).toEqual([OTA_COMMAND_START_FLASH]);
    expect(packets).toBe(1);
  });

  it.each(['timeout', 'resume', 'late', 'rejection', 'disconnect', 'leave', 'cancel'])(
    'retires a stalled write on %s without late progress or another packet', async cause => {
      const started = deferred<void>(), write = deferred<void>();
      let packets = 0;
      const f = await transfer({ size: 20, packet: () => { packets++; started.resolve(); return write.promise; } });
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const work = f.page.upload();
      await started.promise;
      if (cause === 'timeout') await vi.advanceTimersByTimeAsync(15001);
      if (cause === 'rejection') write.reject(new Error('write failed'));
      if (cause === 'late') {
        // The bridge continuation can run before either the timer or resume listener.
        vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 16000);
        write.resolve();
      }
      if (cause === 'resume') {
        const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
        document.dispatchEvent(new Event('visibilitychange'));
        vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 16000);
        hidden.mockReturnValue(false);
        document.dispatchEvent(new Event('visibilitychange'));
      }
      if (cause === 'disconnect') f.drop();
      if (cause === 'leave') f.page.ionViewWillLeave();
      if (cause === 'cancel') await f.page.cancelUpload();
      await work;
      if (cause === 'leave') f.page.ionViewDidEnter();
      const progress = f.page.progress;
      expect(f.page.isBusy).toBe(false);
      write.resolve();
      await turn();
      expect(f.page.state).toBe(cause === 'leave' || cause === 'cancel' ? 'cancelled' : 'error');
      expect(f.page.progress).toBe(progress);
      expect(f.page.bytesSent).toBe(0);
      expect(packets).toBe(1);
      expect(f.commands).toEqual([OTA_COMMAND_START_FLASH]);
    });

  it('keeps STOP unconfirmed if the write itself stalls beyond its deadline', async () => {
    const write = deferred<void>();
    const f = await transfer({ stopWrite: write.promise });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const work = f.page.upload();
    await f.stopSent;
    await vi.advanceTimersByTimeAsync(45001);
    await work;
    write.resolve();
    f.reply();
    await turn();
    expect(f.page.state).toBe('unconfirmed');
    expect(f.commands).toEqual([OTA_COMMAND_START_FLASH, OTA_COMMAND_STOP]);
  });

  it.each(['cancel', 'disconnect', 'timeout'])('keeps an unconfirmed STOP on %s even after late ACK', async cause => {
    const f = await transfer();
    if (cause === 'timeout') vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const work = f.page.upload();
    await f.stopSent;
    f.paint();
    const button = f.element.querySelector<HTMLButtonElement>('.cancel-button')!;
    if (cause === 'cancel') button.click();
    else if (cause === 'disconnect') f.drop();
    else await vi.advanceTimersByTimeAsync(45001);
    await work;
    f.reply();
    f.paint();
    expect(f.commands).toEqual([OTA_COMMAND_START_FLASH, OTA_COMMAND_STOP]);
    expect(f.page.state).toBe('unconfirmed');
    expect(f.element.querySelector('.status-copy')?.textContent).toContain('请先核对设备');
    expect(button.textContent).toContain('停止等待');
    expect(f.page.isBusy).toBe(false);
  });

  it('ignores a delayed acknowledgement and disconnect from a previous connection to the same device', async () => {
    const f = await transfer();
    const first = f.page.upload();
    await f.stopSent;
    const oldNotify = vi.mocked(BleClient.startNotifications).mock.calls[0][3];
    const oldDisconnect = vi.mocked(BleClient.connect).mock.calls[0][1]!;
    await f.page.cancelUpload();
    await first;
    expect(f.page.state).toBe('unconfirmed');
    const second = f.page.upload();
    await vi.waitFor(() => expect(f.commands).toHaveLength(4));
    oldNotify(bytesToDataView(buildCommandFrame(OTA_COMMAND_ACK, OTA_COMMAND_STOP)));
    oldDisconnect('board');
    await turn();
    expect(f.page.state).toBe('verifying');
    f.reply(OTA_ACK_SIGNATURE_ERROR);
    await second;
    expect(f.page.state).toBe('error');
    expect(f.page.statusDetail).toContain('签名');
  });

  it.each([0, OTA_ACK_SIGNATURE_ERROR])('respects a device STOP reply with status %i', async status => {
    const f = await transfer();
    const work = f.page.upload();
    await f.stopSent;
    f.reply(status);
    await work;
    expect(f.page.state).toBe(status ? 'error' : 'success');
    if (status) expect(f.page.statusDetail).toContain('签名');
  });

  it('does not start a session after cancelling while the local file is being read', async () => {
    const f = await transfer();
    const reading = deferred<void>(), data = deferred<ArrayBuffer>();
    vi.spyOn(f.page.firmwareFile!, 'arrayBuffer').mockImplementation(() => {
      reading.resolve();
      return data.promise;
    });
    const work = f.page.upload();
    await reading.promise;
    await f.page.cancelUpload();
    data.resolve(new ArrayBuffer(2));
    await work;
    expect(f.commands).toEqual([]);
    expect(f.page.state).toBe('cancelled');
  });
});
