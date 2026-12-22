export interface LegacySource {
  sourceCollection: 'devices' | 'diy_devices';
  sourceId: string;
}

/** Local display preference only. It never changes the imported snapshot or enrollment. */
export type LegacyDeviceTheme = 'legacy' | 'modern';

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
  /** Local display projection only. Never use for control or enrollment. */
  previewOnly?: true;
  /** In-memory preview already built from the owner's saved pending canvas. */
  pendingCanvasPreview?: true;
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
  if (record.previewOnly) return false;
  if (record.logicalDeviceId?.startsWith('ble_')) return method === 'ble'; // Confirm an existing receipt only.
  if (record.logicalDeviceId && method !== 'key') return false;
  const issues = record.snapshot.issues;
  return !record.snapshot.disabled && (issues === undefined || (Array.isArray(issues) && issues.every(issue =>
    !!issue && typeof issue.code === 'string' && (issue.path === undefined || (typeof issue.path === 'string'
      && !['config', 'device.deviceName', 'device.deviceType', 'config.disabled'].includes(issue.path))))));
}

export function hasLegacyLayout(record: LegacyImportRecord): boolean {
  return (!!record.snapshot.layout && record.snapshot.layout.format !== 'none')
    || (Array.isArray(record.snapshot.issues) && record.snapshot.issues.some(issue =>
      typeof issue?.path === 'string' && /^(?:config\.)?(?:layout|layouter|dashboard|elements)(?:\.|\[|$)/i.test(issue.path)));
}

/** A damaged or withheld original must never be mistaken for a new canvas. */
export function canStartLegacyCanvas(record: LegacyImportRecord): boolean {
  if (record.previewOnly || record.snapshot.disabled || hasLegacyLayout(record)) return false;
  const { layout, issues } = record.snapshot;
  return (layout == null || (layout.format === 'none' && layout.data == null))
    && (issues === undefined || (Array.isArray(issues) && !issues.length));
}
