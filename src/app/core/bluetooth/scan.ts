import { BleClient, ScanMode, type ScanResult } from '@capacitor-community/bluetooth-le';
import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core';
import { ScanCoordinator, type ScanPort } from './scan-coordinator';

interface NativeEvent {
  id: string;
  error?: string;
  retryAfterMs?: number;
  phase?: string;
  elapsedMs?: number;
  result?: Omit<ScanResult, 'serviceData' | 'manufacturerData' | 'rawAdvertisement'> & {
    serviceData?: Record<string, string>; manufacturerData?: Record<string, string>; rawAdvertisement?: string;
  };
}
const native = registerPlugin<{
  start(options: { id: string; services: readonly string[] }): Promise<void>;
  stop(options: { id: string }): Promise<void>;
  addListener(name: 'scan', callback: (event: NativeEvent) => void): Promise<PluginListenerHandle>;
}>('BlinkerBleScan');

const bytes = (values?: Record<string, string>): Record<string, DataView> => Object.fromEntries(
  Object.entries(values ?? {}).map(([key, value]) => {
    if (!/^(?:[a-f0-9]{2}){0,512}$/.test(value)) throw Error('BLE_SCAN_RESULT_INVALID');
    return [key, new DataView(Uint8Array.from(value.match(/../g) ?? [], byte => parseInt(byte, 16)).buffer)];
  }),
);
let listener: PluginListenerHandle | undefined;
const port: ScanPort<ScanResult> = {
  async start(id, services, result, failed) {
    if (Capacitor.getPlatform() !== 'android') {
      await BleClient.requestLEScan({ services: [...services], allowDuplicates: true, scanMode: ScanMode.SCAN_MODE_LOW_LATENCY }, result);
      return;
    }
    listener = await native.addListener('scan', event => {
      if (event.id !== id) return;
      if (event.error) {
        const error = Error(/^BLE_SCAN_[A-Z_]+$/.test(event.error) ? event.error : 'BLE_SCAN_FAILED');
        if (Number.isSafeInteger(event.retryAfterMs) && event.retryAfterMs! > 0) {
          Object.assign(error, { retryAfterMs: event.retryAfterMs });
        }
        if (event.phase === 'scan' && Number.isSafeInteger(event.elapsedMs) && event.elapsedMs! >= 0) {
          Object.assign(error, { phase: 'scan', elapsedMs: event.elapsedMs });
        }
        failed(error);
      } else if (event.result) {
        try { result({ ...event.result, serviceData: bytes(event.result.serviceData), manufacturerData: bytes(event.result.manufacturerData),
          rawAdvertisement: event.result.rawAdvertisement === undefined ? undefined : bytes({ raw: event.result.rawAdvertisement })['raw'] }); }
        catch { failed(Error('BLE_SCAN_RESULT_INVALID')); }
      }
    });
    await native.start({ id, services });
  },
  async stop(id) {
    if (Capacitor.getPlatform() !== 'android') { await BleClient.stopLEScan(); return; }
    try { await native.stop({ id }); }
    finally { await listener?.remove(); listener = undefined; }
  },
};

export const bleScanner = new ScanCoordinator(port);

// Only the scan stage is timed here. Do not include identifiers, filters,
// native exception text or nearby devices in the diagnostic line.
export function scanFailure(error: unknown): { message: string; detail: string } | undefined {
  const code = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  if (!/^BLE_SCAN_[A-Z_]+$/.test(code)) return;
  const { elapsedMs, retryAfterMs, phase } = error as Partial<NativeEvent>;
  const wait = Number.isSafeInteger(retryAfterMs) && retryAfterMs! > 0
    ? Math.ceil(retryAfterMs! / 1000) + ' 秒后' : '稍后';
  const labels: Record<string, string> = {
    BLE_SCAN_CANCELLED: '扫描已取消',
    BLE_SCAN_BACKGROUND: '应用退到后台，扫描已停止。请回到前台重新扫描。',
    BLE_SCAN_THROTTLED: `系统暂时限制蓝牙扫描，请${wait}重试。`,
    BLE_SCAN_BUSY: '其他操作正在使用蓝牙，请结束后再扫描。',
    BLE_SCAN_CLOSE_FAILED: '上次蓝牙扫描尚未确认停止，请重新打开应用。',
    BLE_SCAN_PERMISSION: '请在系统设置中允许蓝牙扫描和附近设备权限。',
    BLE_SCAN_REGISTRATION_FAILED: '系统未能启动扫描，请稍后再试。',
    BLE_SCAN_UNSUPPORTED: '此手机不支持当前蓝牙扫描方式。',
    BLE_SCAN_UNAVAILABLE: '蓝牙不可用，请确认手机蓝牙已打开。',
    BLE_SCAN_RESOURCES: '蓝牙资源不足，请关闭其他扫描后重试。',
    BLE_SCAN_DEADLINE: '扫描已到时限，请确认设备处于可发现状态。',
  };
  const message = labels[code] ?? '蓝牙扫描失败，请检查蓝牙状态后重试。';
  const timed = phase === 'scan' && Number.isSafeInteger(elapsedMs) && elapsedMs! >= 0;
  return { message, detail: timed ? `${message}（原生扫描耗时 ${elapsedMs} ms）` : message };
}
if (typeof document !== 'undefined') document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') bleScanner.cancel();
});
