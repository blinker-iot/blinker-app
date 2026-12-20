import { GatewayHttpError } from '../../model/response.model';

export function wiFiProvPendingMessage(pending: unknown): string | undefined {
  if (pending === 'wifi') return '这台设备已有 Wi-Fi 配网记录。请回到原手机继续配网，或在原设备卡片中核对。';
  if (pending === 'ble') return '这台设备的蓝牙添加尚未完成。请回到原手机继续添加，或在原设备卡片中核对。';
  return undefined;
}

/** A creation conflict never proves that installation or network setup succeeded. */
export function wiFiProvAllocationConflict(error: unknown): string | undefined {
  if (!(error instanceof GatewayHttpError) || error.httpStatus !== 409) return;
  if (error.code === 'WIFIPROV_EXISTING_ALLOCATION') return wiFiProvPendingMessage('wifi');
  if (error.code === 'WIFIPROV_BLE_PENDING') return wiFiProvPendingMessage('ble');
  return;
}
