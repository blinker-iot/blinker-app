export interface LegacySource {
  sourceCollection: 'devices' | 'diy_devices';
  sourceId: string;
}

export interface LegacyImportIssue {
  path?: string;
  code: string;
}

export interface LegacyDeviceSnapshot {
  deviceName?: string;
  displayName: string;
  deviceType?: string;
  otaVersion?: string;
  mode?: string;
  disabled?: boolean;
  deviceMac?: string;
  display?: Record<string, unknown>;
  layout?: { format: string; data?: unknown };
  parameters?: Record<string, unknown>;
  issues?: LegacyImportIssue[];
}

export interface LegacyImportRecord extends LegacySource {
  snapshot: LegacyDeviceSnapshot;
  logicalDeviceId?: string | null;
}

export interface LegacyImportPreview {
  authorization: string;
  items: LegacyImportRecord[];
  issues: LegacyImportIssue[];
  nextPage: number | null;
  previewComplete: boolean;
  total: number;
  expiresAt: number;
}

export interface LegacyImportSync {
  results: Array<{
    sourceCollection: LegacySource['sourceCollection'];
    sourceId: string | null;
    code?: string;
    incomplete?: boolean;
    record?: LegacyImportRecord;
  }>;
  nextOffset: number | null;
  summary: { total: number; processed: number; saved: number; failed: number; incomplete: number; complete: boolean };
  expiresAt: number;
}

export function legacySource(value: { sourceCollection?: unknown; sourceId?: unknown }): LegacySource {
  if ((value.sourceCollection !== 'devices' && value.sourceCollection !== 'diy_devices')
    || typeof value.sourceId !== 'string' || !/^[a-f0-9]{24}$/.test(value.sourceId)) {
    throw new Error('旧设备来源标识无效');
  }
  return { sourceCollection: value.sourceCollection, sourceId: value.sourceId };
}

export function legacyImportPath(source: LegacySource): string {
  return `/legacy-device-migration/${source.sourceCollection}/${source.sourceId}`;
}

export function canUseLegacySource(record: LegacyImportRecord, method: 'key' | 'ble'): boolean {
  if (record.logicalDeviceId?.startsWith('ble_')) return method === 'ble'; // Confirm an existing receipt only.
  if (record.logicalDeviceId && method !== 'key') return false;
  return !record.snapshot.disabled && !record.snapshot.issues?.some(issue =>
    ['config', 'device.deviceName', 'device.deviceType', 'config.disabled'].includes(issue.path ?? ''));
}

export function hasLegacyLayout(record: LegacyImportRecord): boolean {
  return (!!record.snapshot.layout && record.snapshot.layout.format !== 'none')
    || !!record.snapshot.issues?.some(issue => /layout|dashboard|elements|config/i.test(issue.path ?? ''));
}
