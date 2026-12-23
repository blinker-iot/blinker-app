/** Directory routing hint only; grants and live admission still authorize access. */
export function isGatewayRoutedDevice(device: {
  gatewayRouted?: boolean; deviceType?: string; cloudEnabled?: boolean;
} | undefined): boolean {
  if (typeof device?.gatewayRouted === 'boolean') return device.gatewayRouted;
  // Older/offline directories have no topology hint. Keep conservative admission.
  return device?.deviceType === 'ble' && device.cloudEnabled === true;
}

/** Eligible directory shapes only. The Timer route still checks its sealed
 * account binding, grant, credential and authenticated Admin session. */
export function directTaskCard(device?: {
  deviceType?: string; cloudEnabled?: boolean; gatewayRouted?: boolean;
  config?: { mode?: string; disabled?: boolean; isShared?: boolean; isPreview?: boolean };
} | null): 'ble' | 'diy' | undefined {
  if (!device || isGatewayRoutedDevice(device) || device.config?.mode !== 'bbp2'
    || device.config.disabled !== false || device.config.isShared !== false || device.config.isPreview) return;
  if (device.deviceType === 'ble' && device.cloudEnabled === false) return 'ble';
  if (device.deviceType === 'diy' && device.cloudEnabled === true) return 'diy';
  return;
}
