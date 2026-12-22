import type { HttpResponse } from '@angular/common/http';
import type {
  DeviceV2PresenceMetadata, DeviceV2ReceivedDevice, DeviceV2ReceivedSharesResponse, DeviceV2ShareGrant, DeviceV2ShareRole,
} from '../../model/response.model';
import { parseDeviceDisplayMetadata } from '../display-metadata';

// The invitation inbox is paginated. The owned and received device directories
// are full snapshots, so an incomplete page cannot establish which cards left.
function partialDirectory(value: unknown, count: number): boolean {
  if (!value || typeof value !== 'object') return false;
  const meta = value as Record<string, unknown>;
  return ['partial', 'truncated', 'hasMore', 'hasNextPage'].some(key => meta[key] != null && meta[key] !== false)
    || ['nextCursor', 'previousCursor', 'nextPage'].some(key => meta[key] != null && meta[key] !== '')
    || ['total', 'totalCount'].some(key => meta[key] != null && meta[key] !== count)
    || (meta['complete'] != null && meta['complete'] !== true)
    || (meta['offset'] != null && meta['offset'] !== 0)
    || (meta['totalPages'] != null && meta['totalPages'] !== 1 && meta['totalPages'] !== 0);
}

export function completeDirectory<T extends { status?: number; data: { devices: unknown[] } }>(response: HttpResponse<T>): T {
  const body = response.body;
  if (response.status !== 200 || !body || (body.status !== undefined && body.status !== 200)
    || !Array.isArray(body.data?.devices) || response.headers.has('Content-Range')
    || /\brel\s*=\s*"?(?:next|prev)\b/i.test(response.headers.get('Link') ?? '')) {
    throw new Error('设备目录响应无效或不完整');
  }
  const count = body.data.devices.length;
  for (const source of [body, body.data]) {
    const fields = source as Record<string, unknown>;
    if ([source, fields['pagination'], fields['pageInfo'], fields['meta']].some(meta => partialDirectory(meta, count))) {
      throw new Error('设备目录不完整');
    }
  }
  return body;
}

export function receivedDirectory(response: HttpResponse<DeviceV2ReceivedSharesResponse>): DeviceV2ReceivedDevice[] {
  const body = completeDirectory(response);
  if (body.status !== 200) throw new Error('共享设备响应无效');
  const ids = new Set<string>();
  return body.data.devices.map(value => {
    if (!value || typeof value.cloudEnabled !== 'boolean'
      || (value.gatewayRouted !== undefined && typeof value.gatewayRouted !== 'boolean')) {
      throw new Error('共享设备响应无效');
    }
    const logicalDeviceId = shareDeviceId(value.logicalDeviceId);
    if (ids.has(logicalDeviceId)) throw new Error('共享设备重复');
    ids.add(logicalDeviceId);
    const name = shareText(value.name, 256);
    const device: DeviceV2ReceivedDevice = {
      logicalDeviceId,
      tenantId: shareText(value.tenantId, 128),
      name,
      deviceType: shareText(value.deviceType, 64),
      cloudEnabled: value.cloudEnabled,
      ...(value.gatewayRouted === undefined ? {} : { gatewayRouted: value.gatewayRouted }),
      share: shareGrant(value.share),
      ...presence(value),
    };
    // Display labels are optional. Never let a stale label replace this name.
    if ('displayMetadata' in value) {
      try {
        const displayMetadata = parseDeviceDisplayMetadata(value.displayMetadata, logicalDeviceId);
        if (displayMetadata.name === name) Object.assign(device, { displayMetadata });
      } catch { /* Ignore an invalid presentation hint. */ }
    }
    return device;
  });
}

function presence(value: DeviceV2PresenceMetadata): DeviceV2PresenceMetadata {
  const integerOrNull = (input: unknown) => input === null
    || typeof input === 'number' && Number.isSafeInteger(input) && input >= 0;
  const fingerprintOrNull = value.manifestFingerprint === null
    || typeof value.manifestFingerprint === 'string' && /^[0-9a-f]{64}$/.test(value.manifestFingerprint);
  if ((value.cloudReachable !== null && typeof value.cloudReachable !== 'boolean')
    || !integerOrNull(value.cloudLastSeenAt) || !integerOrNull(value.manifestRevision)
    || !fingerprintOrNull || !integerOrNull(value.manifestUpdatedAt)) {
    throw new Error('共享设备在线状态响应无效');
  }
  return {
    cloudReachable: value.cloudReachable,
    cloudLastSeenAt: value.cloudLastSeenAt,
    manifestRevision: value.manifestRevision,
    manifestFingerprint: value.manifestFingerprint,
    manifestUpdatedAt: value.manifestUpdatedAt,
  };
}

export function shareGrant(value: DeviceV2ShareGrant): DeviceV2ShareGrant {
  if (!value || !Number.isSafeInteger(value.version) || value.version < 1
    || !Number.isSafeInteger(value.createdAt) || !Number.isSafeInteger(value.updatedAt)
    || (value.state !== 'active' && value.state !== 'revoked')
    || (value.revokedAt != null && (value.state === 'active' || !Number.isSafeInteger(value.revokedAt)))
    || (value.canEditConsole !== undefined && typeof value.canEditConsole !== 'boolean')) {
    throw new Error('共享权限响应无效');
  }
  const role = shareRole(value.role);
  if (role === 'viewer' && value.commandEndpointKeys != null) throw new Error('共享端点范围无效');
  return {
    shareId: shareText(value.shareId, 64),
    role,
    ...(value.canEditConsole === undefined ? {} : { canEditConsole: value.canEditConsole }),
    commandEndpointKeys: role === 'operator' ? shareEndpointKeys(value.commandEndpointKeys) : null,
    version: value.version,
    state: value.state,
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
    revokedAt: value.revokedAt ?? null,
    ...(value.memberRef ? { memberRef: shareText(value.memberRef, 64) } : {}),
  };
}

export function shareEndpointKeys(value: readonly string[] | null): string[] | null {
  if (value === null) return null;
  if (!Array.isArray(value) || value.length > 64) throw new Error('共享端点范围无效');
  const keys = value.map(key => shareText(key, 64)).sort();
  if (new Set(keys).size !== keys.length) throw new Error('共享端点范围无效');
  return keys;
}

export function shareRole(value: string): DeviceV2ShareRole {
  if (value !== 'viewer' && value !== 'operator') throw new Error('共享角色无效');
  return value;
}

export function shareDeviceId(value: string): string {
  const id = shareText(value, 128);
  if (id.includes('/')) throw new Error('Device V2 标识无效');
  return id;
}

const encoder = new TextEncoder();
export function shareText(value: string, maximum: number): string {
  if (typeof value !== 'string' || !value || value !== value.trim()
    || value.includes('\0') || encoder.encode(value).length > maximum) {
    throw new Error('共享参数无效');
  }
  return value;
}
