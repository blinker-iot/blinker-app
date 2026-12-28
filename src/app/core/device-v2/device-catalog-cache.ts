import { DeviceKeyLogicalDevice, DeviceV2ShareGrant } from '../model/response.model';
import { DeviceV2AccountScope, deviceV2AccountStoragePrefix } from './account-scope';
import { parseDeviceDisplayMetadata } from './display-metadata';
import { getServiceRegion } from '../../configs/service-region.config';

// A directory entry is a page address, not a cached session, ACL or presence fact.
export interface DeviceCatalogItem {
  device: Pick<DeviceKeyLogicalDevice, 'logicalDeviceId' | 'name' | 'deviceType' | 'cloudEnabled' | 'gatewayRouted' | 'displayMetadata'>;
  state: string;
  shared: boolean;
  access: (Pick<DeviceV2ShareGrant, 'shareId' | 'role'> & Partial<Pick<DeviceV2ShareGrant, 'canEditConsole' | 'commandEndpointKeys'>>) | null;
}

const PREFIX = 'blinker-v2-catalog:';
// Match DeviceV2ManifestCache without importing the service (it depends on DataService).
const MANIFEST_PREFIX = 'blinker-v2-manifest:';
const MAX_ENTRIES = 256;
const MAX_BYTES = 128 * 1024;
const encoder = new TextEncoder();

interface OwnerImage {
  id: string;
  type: string;
  image: string;
  imageOnlyAt?: number;
}

// DeviceIconPage saves the relative .webp reference, never a URL or an asset query.
function localIcon(value: unknown): value is string {
  return text(value, 128) &&
    /^(?:home-living|development-boards|health-wearables|agriculture-forestry|municipal-buildings|retail-logistics)\/[a-zA-Z0-9_-]+\.webp$/.test(value);
}

function readCatalog(scope: DeviceV2AccountScope) {
  try {
    const encoded = localStorage.getItem(key(scope));
    if (!encoded || encoded.length > MAX_BYTES || encoder.encode(encoded).length > MAX_BYTES) return;
    const value = JSON.parse(encoded);
    if (value?.version !== 1 || value.authority !== scope.authority || value.accountId !== scope.accountId) return;
    // Older v1 directories had no region and no visual history.
    const region = getServiceRegion();
    if (value.region !== undefined && value.region !== region) return;
    const images = new Map<string, OwnerImage>();
    if (value.region === region && Array.isArray(value.images) && value.images.length <= MAX_ENTRIES) {
      for (const item of value.images) {
        if (text(item?.id, 128) && text(item.type, 64) && localIcon(item.image)) {
          images.set(item.id, { id: item.id, type: item.type, image: item.image,
            ...(Number.isSafeInteger(item.imageOnlyAt) && item.imageOnlyAt > 0 ? { imageOnlyAt: item.imageOnlyAt } : {}) });
        }
      }
    }
    return { entries: project(value.entries), images };
  } catch { return; }
}

export function loadDeviceCatalog(scope: DeviceV2AccountScope): DeviceCatalogItem[] | undefined {
  return readCatalog(scope)?.entries;
}

function matchesOwner(row: DeviceCatalogItem, image: Pick<OwnerImage, 'id' | 'type'>): boolean {
  return !row.shared && row.state === 'active' && row.device.logicalDeviceId === image.id &&
    row.device.deviceType === image.type;
}

// Join onto existing rows only. A visual-only envelope cannot supply page addresses.
export function catalogOwnerImages(scope: DeviceV2AccountScope, rows: DeviceCatalogItem[]): Map<string, string> {
  const saved = readCatalog(scope)?.images;
  const found = new Map<string, string>();
  for (const row of rows) {
    const icon = saved?.get(row.device.logicalDeviceId);
    if (icon && matchesOwner(row, icon)) found.set(icon.id, icon.image);
  }
  return found;
}

function encode(scope: DeviceV2AccountScope, entries: DeviceCatalogItem[] | undefined, images: OwnerImage[]) {
  return JSON.stringify({ version: 1, authority: scope.authority, accountId: scope.accountId,
    region: getServiceRegion(), entries,
    ...(images.length ? { images } : {}) });
}

// A short read coalescing window, independent of the lifetime of the artwork.
// Only a complete UI response containing exactly the image can establish it.
export function recentImageOnlyConfigs(scope: DeviceV2AccountScope): ReadonlyMap<string, OwnerImage> {
  const saved = readCatalog(scope);
  const hits = new Map<string, OwnerImage>();
  const now = Date.now();
  for (const row of saved?.entries ?? []) {
    const icon = saved?.images.get(row.device.logicalDeviceId);
    if (!icon?.imageOnlyAt || !matchesOwner(row, icon)) continue;
    const age = now - icon.imageOnlyAt;
    if (age >= 0 && age < 30_000) hits.set(icon.id, icon);
  }
  return hits;
}

export function rememberCatalogImage(scope: DeviceV2AccountScope, id: string, type: string,
  image: unknown, completeConfig?: unknown): void {
  try {
    const saved = readCatalog(scope);
    if (!saved?.entries?.some(row => matchesOwner(row, { id, type }))) return;
    const old = saved.images.get(id);
    // A non-image PATCH invalidates any image-only shortcut without deleting
    // the selected icon. Never infer the full config from the PATCH body.
    if (image === undefined) {
      if (!old?.imageOnlyAt) return;
      delete old.imageOnlyAt;
    } else if (localIcon(image)) {
      const only = completeConfig && typeof completeConfig === 'object' && !Array.isArray(completeConfig) &&
        Object.keys(completeConfig).length === 1 && 'image' in completeConfig && completeConfig.image === image;
      if (!only && !old?.imageOnlyAt && old?.image === image && old.type === type) return;
      saved.images.delete(id);
      saved.images.set(id, { id, type, image, ...(only ? { imageOnlyAt: Date.now() } : {}) });
    } else if (!saved.images.delete(id)) return;
    const encoded = encode(scope, saved.entries, [...saved.images.values()].slice(-MAX_ENTRIES));
    if (encoder.encode(encoded).length <= MAX_BYTES) localStorage.setItem(key(scope), encoded);
  } catch { /* An optional icon must never evict a valid directory. */ }
}

export function saveDeviceCatalog(scope: DeviceV2AccountScope, inventory: DeviceCatalogItem[],
  coverage: 'complete' | 'partial' | { removedOwner: string } = 'complete'): void {
  try {
    const entries = project(inventory);
    const owners = new Map(entries?.map(row => [row.device.logicalDeviceId, row] as const));
    const images = [...(readCatalog(scope)?.images.values() ?? [])].filter(icon => {
      if (typeof coverage === 'object' && coverage.removedOwner === icon.id) return false;
      const row = owners.get(icon.id);
      return row ? matchesOwner(row, icon) : coverage !== 'complete';
    });
    let encoded = entries && encode(scope, entries, images);
    if (entries && encoded && images.length && encoder.encode(encoded).length > MAX_BYTES) encoded = encode(scope, entries, []);
    // A complete but unsupported/oversized snapshot must not resurrect an older directory.
    if (!entries || !encoded || encoder.encode(encoded).length > MAX_BYTES) {
      localStorage.removeItem(key(scope));
      return;
    }
    retireOwnerManifests(scope, entries);
    localStorage.setItem(key(scope), encoded);
  } catch {
    // Quota/privacy failure must not leave a previously revoked directory restorable.
    try { localStorage.removeItem(key(scope)); } catch { /* Optional display cache. */ }
  }
}

// A cold start may not have opened these devices yet. Only compare validated
// owner rows: share-only refreshes preserve them even if the owner request failed.
function retireOwnerManifests(scope: DeviceV2AccountScope, entries: DeviceCatalogItem[]): void {
  const retired = new Set((loadDeviceCatalog(scope) ?? [])
    .filter(row => !row.shared).map(row => row.device.logicalDeviceId));
  for (const row of entries) {
    if (!row.shared && row.state === 'active') retired.delete(row.device.logicalDeviceId);
    else retired.add(row.device.logicalDeviceId);
  }
  const prefix = deviceV2AccountStoragePrefix(MANIFEST_PREFIX, scope);
  for (const id of retired) {
    try { localStorage.removeItem(prefix + encodeURIComponent(id)); } catch { /* Continue with other IDs. */ }
  }
}

export function removeDeviceCatalog(scope: DeviceV2AccountScope, keepImages = false): void {
  try {
    const images = keepImages ? [...(readCatalog(scope)?.images.values() ?? [])] : [];
    // Remove first: even a failed replacement must leave no restorable rows.
    localStorage.removeItem(key(scope));
    if (images.length) localStorage.setItem(key(scope), encode(scope, undefined, images));
  } catch { /* Optional display cache. */ }
  // Logout also covers orphan manifests whose directory was evicted or corrupt.
  try {
    const prefix = deviceV2AccountStoragePrefix(MANIFEST_PREFIX, scope);
    const keys: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const name = localStorage.key(i);
      if (name?.startsWith(prefix)) keys.push(name);
    }
    for (const name of keys) {
      try { localStorage.removeItem(name); } catch { /* Continue with other IDs. */ }
    }
  } catch { /* Optional display cache. */ }
}

function key(scope: DeviceV2AccountScope): string {
  return deviceV2AccountStoragePrefix(PREFIX, scope) + 'inventory';
}

function project(value: unknown): DeviceCatalogItem[] | undefined {
  if (!Array.isArray(value) || value.length > MAX_ENTRIES) return;
  const seen = new Set<string>();
  const entries: DeviceCatalogItem[] = [];
  for (const item of value) {
    const d = item?.device;
    if (!d || !text(d.logicalDeviceId, 128) || seen.has(d.logicalDeviceId)
      || !text(d.name, 128) || !text(d.deviceType, 64) || encoder.encode(d.deviceType).length > 128
      || typeof d.cloudEnabled !== 'boolean' || !text(item.state, 32)
      || (d.gatewayRouted !== undefined && typeof d.gatewayRouted !== 'boolean')
      || typeof item.shared !== 'boolean'
      || (item.shared ? !item.access || !text(item.access.shareId, 128)
        || !['viewer', 'operator'].includes(item.access.role) : item.access !== null)) return;
    seen.add(d.logicalDeviceId);
    let displayMetadata;
    try {
      if (d.displayMetadata !== undefined) {
        displayMetadata = parseDeviceDisplayMetadata(d.displayMetadata, d.logicalDeviceId);
        if (displayMetadata.name !== d.name) return;
      }
    } catch { return; }
    entries.push({
      device: { logicalDeviceId: d.logicalDeviceId, name: d.name,
        deviceType: d.deviceType, cloudEnabled: d.cloudEnabled,
        ...(displayMetadata ? { displayMetadata } : {}),
        ...(d.gatewayRouted !== undefined ? { gatewayRouted: d.gatewayRouted } : {}) },
      state: item.state, shared: item.shared,
      access: item.shared ? { shareId: item.access.shareId, role: item.access.role } : null,
    });
  }
  return entries;
}

function text(value: unknown, limit: number): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= limit
    && !value.includes('\0');
}
