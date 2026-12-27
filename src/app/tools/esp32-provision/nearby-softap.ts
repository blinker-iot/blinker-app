import type { PlatformCapabilities } from 'capacitor-wifiprov';

export interface NearbySoftAp {
  ssid: string;
  rssi: number;
}

export function supportsNearbySoftAp(capabilities: PlatformCapabilities | undefined): boolean {
  return capabilities?.platform === 'android' && 'softApNearbyDiscovery' in capabilities
    && capabilities.softApNearbyDiscovery === true;
}

export async function readNearbySoftAp(plugin: object): Promise<NearbySoftAp[]> {
  const bridge = plugin as { discoverNearbySoftAp?: () => Promise<unknown> };
  if (typeof bridge.discoverNearbySoftAp !== 'function') throw Error('SOFTAP_DISCOVERY_UNSUPPORTED');
  // Android times out the radio scan at 12s. Also bound the read-only bridge
  // wait in case the result never reaches the WebView. Do not retry or connect.
  let timer: ReturnType<typeof setTimeout> | undefined;
  let response: unknown;
  try {
    response = await Promise.race([
      bridge.discoverNearbySoftAp(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(Error('SOFTAP_DISCOVERY_TIMEOUT')), 15000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
  const hotspots = (response as { hotspots?: unknown } | null)?.hotspots;
  if (!Array.isArray(hotspots) || hotspots.length > 20) throw Error('SOFTAP_DISCOVERY_SCAN_FAILED');
  const results = new Map<string, NearbySoftAp>();
  for (const raw of hotspots) {
    const candidate = raw as Partial<NearbySoftAp> | null;
    if (!candidate || typeof candidate.ssid !== 'string' || !/^BLINKER_[0-9A-F]{12}$/.test(candidate.ssid)
      || typeof candidate.rssi !== 'number' || !Number.isInteger(candidate.rssi) || candidate.rssi < -127 || candidate.rssi > 0) continue;
    const previous = results.get(candidate.ssid);
    if (!previous || candidate.rssi > previous.rssi) results.set(candidate.ssid, { ssid: candidate.ssid, rssi: candidate.rssi });
  }
  if (hotspots.length && !results.size) throw Error('SOFTAP_DISCOVERY_SCAN_FAILED');
  return [...results.values()].sort((left, right) => right.rssi - left.rssi || left.ssid.localeCompare(right.ssid));
}

function nearbySoftApFailureCode(error: unknown): unknown {
  const value = error as { code?: unknown; message?: unknown } | null;
  return value?.code ?? value?.message;
}

export function nearbySoftApSettingsTarget(error: unknown): 'permission' | 'location' | undefined {
  switch (nearbySoftApFailureCode(error)) {
    case 'SOFTAP_DISCOVERY_PERMISSION_REQUIRED': return 'permission';
    case 'SOFTAP_DISCOVERY_LOCATION_DISABLED': return 'location';
    default: return undefined;
  }
}

export function nearbySoftApFailureText(error: unknown, canEnterName = true): string {
  const fallback = canEnterName ? '，或手动填写热点名。' : '。';
  switch (nearbySoftApFailureCode(error)) {
    case 'SOFTAP_DISCOVERY_PERMISSION_REQUIRED':
      return '扫描需要精确位置权限。请在应用设置的「权限」中选择「位置信息」，允许使用精确位置。'
        + (canEnterName ? '也可直接手动填写热点名。' : '');
    case 'SOFTAP_DISCOVERY_LOCATION_DISABLED':
      return '系统定位未开启。可在定位设置中开启后再扫描' + fallback;
    case 'SOFTAP_DISCOVERY_BUSY':
      return '手机还在处理上一次扫描或配网。请稍后再试，若仍提示占用，请退出配网页面后重新进入。';
    case 'SOFTAP_DISCOVERY_NOT_STARTED':
      return '手机没有启动扫描。请稍后再试' + fallback;
    case 'SOFTAP_DISCOVERY_TIMEOUT':
      return '未收到新的扫描结果。请稍后再试' + fallback;
    case 'SOFTAP_DISCOVERY_CANCELLED':
      return '扫描已取消。可以重新扫描' + fallback;
    default:
      return canEnterName ? '未能获取附近热点。仍可以手动填写热点名。' : '未能获取附近热点。请稍后再试。';
  }
}
