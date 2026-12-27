import { isDeviceV2FieldKey } from '../protocol/device-v2/codec';
import { parseHistoryStateValue, StateHistoryQuery, StateHistoryValue, stateHistoryDeviceId, stateHistoryQuery } from './state-history';

export const PERIODIC_HISTORY_INTERVAL_MS = 60000;
export const PERIODIC_HISTORY_MAX_FIELDS = 4;
export const PERIODIC_HISTORY_MAX_AGE_MS = 30 * 86400000;
export const PERIODIC_HISTORY_MAX_RECORDS = 200000;
export const PERIODIC_HISTORY_VIEW_LIMIT = 200;
export type PeriodicHistoryQuery = StateHistoryQuery;
export type PeriodicHistoryPhase = 'disabled' | 'waiting' | 'active' | 'capacity' | 'cadence' | 'unavailable'
  | 'storage-error' | 'source-error' | 'manifest-changed';
export interface PeriodicHistoryPolicy {
  revision: number; enabled: boolean; manifestFingerprint: string; keys: string[];
  intervalMs: 60000; updatedAt: number;
}
export interface PeriodicHistoryPolicyInput {
  expectedRevision: number; enabled: boolean; manifestFingerprint: string; keys: string[];
}
export interface PeriodicHistoryDetail {
  logicalDeviceId: string; manifestFingerprint: string | null; fields: { key: string; type: number }[];
  policy: PeriodicHistoryPolicy | null; runtime: { phase: PeriodicHistoryPhase; failures: number };
  limits: { intervalMs: 60000; maxFields: 4; maxAgeMs: number; maxRecords: number };
  timeBasis: 'serverReceivedAt'; timeQuality: 'receipt-only'; source: 'broker-telemetry'; canConfigure: boolean;
}
export interface PeriodicHistoryItem {
  id: string; segmentId: string; key: string; type: number; state: StateHistoryValue;
  policyRevision: number; manifestFingerprint: string; streamId: number; epoch: number; sampleSequence: number;
  monotonicMs: number; effectiveIntervalMs: number; receivedAt: number;
}
export interface PeriodicHistoryPage {
  logicalDeviceId: string; from: number; to: number; items: PeriodicHistoryItem[]; nextCursor: string | null;
  retention: { maxAgeMs: number; maxRecords: number }; source: 'broker-telemetry'; timeBasis: 'serverReceivedAt';
  timeQuality: 'receipt-only'; recordedTypes: number[];
}
const assert: (ok: unknown) => asserts ok = ok => { if (!ok) throw Error('PERIODIC_HISTORY_RESPONSE_INVALID'); };
function object(value: unknown, fields: string[]): Record<string, unknown> {
  assert(value && typeof value === 'object' && !Array.isArray(value));
  const record = value as Record<string, unknown>;
  assert(Object.keys(record).length === fields.length && fields.every(key => Object.hasOwn(record, key)));
  return record;
}
function uint(value: unknown, minimum = 1, maximum = 0xffffffff): asserts value is number {
  assert(Number.isInteger(value) && Number(value) >= minimum && Number(value) <= maximum);
}
function time(value: unknown): asserts value is number { assert(Number.isSafeInteger(value) && Number(value) >= 0 && Number(value) <= 8640000000000000); }
// Record IDs are positive decimal strings without leading zeros, up to signed int64.
function compareRecordIds(a: string, b: string): number {
  return a.length - b.length || (a < b ? -1 : a > b ? 1 : 0);
}
function key(value: unknown): asserts value is string {
  assert(isDeviceV2FieldKey(value));
}
function fingerprint(value: unknown): asserts value is string { assert(typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)); }
function keys(value: unknown): asserts value is string[] {
  assert(Array.isArray(value) && value.length >= 1 && value.length <= PERIODIC_HISTORY_MAX_FIELDS);
  value.forEach(key); assert(new Set(value).size === value.length);
}
function source(record: Record<string, unknown>): void {
  assert(record['source'] === 'broker-telemetry' && record['timeBasis'] === 'serverReceivedAt' && record['timeQuality'] === 'receipt-only');
}
export function periodicHistoryPolicyInput(value: PeriodicHistoryPolicyInput): PeriodicHistoryPolicyInput {
  const record = object(value, ['expectedRevision', 'enabled', 'manifestFingerprint', 'keys']);
  uint(record['expectedRevision'], 0, 0xfffffffe); assert(typeof record['enabled'] === 'boolean');
  fingerprint(record['manifestFingerprint']); keys(record['keys']);
  return { expectedRevision: record['expectedRevision'], enabled: record['enabled'],
    manifestFingerprint: record['manifestFingerprint'], keys: [...record['keys']].sort() };
}
export function parsePeriodicHistoryDetail(value: unknown, id: string): PeriodicHistoryDetail {
  stateHistoryDeviceId(id);
  const record = object(value, ['logicalDeviceId', 'manifestFingerprint', 'fields', 'policy', 'runtime', 'limits',
    'timeBasis', 'timeQuality', 'source', 'canConfigure']);
  assert(record['logicalDeviceId'] === id && typeof record['canConfigure'] === 'boolean'); source(record);
  if (record['manifestFingerprint'] !== null) fingerprint(record['manifestFingerprint']);
  assert(Array.isArray(record['fields']) && record['fields'].length <= 256);
  const fields = record['fields'].map(value => {
    const field = object(value, ['key', 'type']); key(field['key']); uint(field['type'], 1, 4);
    return { key: field['key'], type: field['type'] };
  });
  assert(new Set(fields.map(field => field.key)).size === fields.length && (record['manifestFingerprint'] !== null || fields.length === 0));
  let policy: PeriodicHistoryPolicy | null = null;
  if (record['policy'] !== null) {
    const input = object(record['policy'], ['revision', 'enabled', 'manifestFingerprint', 'keys', 'intervalMs', 'updatedAt']);
    uint(input['revision']); assert(typeof input['enabled'] === 'boolean' && input['intervalMs'] === 60000);
    fingerprint(input['manifestFingerprint']); keys(input['keys']); time(input['updatedAt']);
    policy = { revision: input['revision'], enabled: input['enabled'], manifestFingerprint: input['manifestFingerprint'],
      keys: [...input['keys']], intervalMs: 60000, updatedAt: input['updatedAt'] };
  }
  const runtime = object(record['runtime'], ['phase', 'failures']); uint(runtime['failures'], 0, 65535);
  assert(['disabled', 'waiting', 'active', 'capacity', 'cadence', 'unavailable', 'storage-error', 'source-error', 'manifest-changed'].includes(String(runtime['phase'])));
  const limits = object(record['limits'], ['intervalMs', 'maxFields', 'maxAgeMs', 'maxRecords']);
  assert(limits['intervalMs'] === 60000 && limits['maxFields'] === 4
    && limits['maxAgeMs'] === PERIODIC_HISTORY_MAX_AGE_MS && limits['maxRecords'] === PERIODIC_HISTORY_MAX_RECORDS);
  return { logicalDeviceId: id, manifestFingerprint: record['manifestFingerprint'] as string | null, fields, policy,
    runtime: { phase: runtime['phase'] as PeriodicHistoryPhase, failures: runtime['failures'] },
    limits: { intervalMs: 60000, maxFields: 4, maxAgeMs: PERIODIC_HISTORY_MAX_AGE_MS, maxRecords: PERIODIC_HISTORY_MAX_RECORDS },
    timeBasis: 'serverReceivedAt', timeQuality: 'receipt-only', source: 'broker-telemetry', canConfigure: record['canConfigure'] };
}
export function parsePeriodicHistoryPage(value: unknown, id: string, input: PeriodicHistoryQuery): PeriodicHistoryPage {
  stateHistoryDeviceId(id); const query = stateHistoryQuery(input);
  const record = object(value, ['logicalDeviceId', 'from', 'to', 'items', 'nextCursor', 'retention', 'timeBasis', 'timeQuality', 'source', 'recordedTypes']);
  assert(record['logicalDeviceId'] === id && record['from'] === query.from && record['to'] === query.to); source(record);
  assert(JSON.stringify(record['recordedTypes']) === '[1,2,3,4]' && Array.isArray(record['items']) && record['items'].length <= query.limit);
  const retention = object(record['retention'], ['maxAgeMs', 'maxRecords']);
  assert(retention['maxAgeMs'] === PERIODIC_HISTORY_MAX_AGE_MS && retention['maxRecords'] === PERIODIC_HISTORY_MAX_RECORDS);
  if (record['nextCursor'] !== null) {
    assert(typeof record['nextCursor'] === 'string' && /^[A-Za-z0-9_-]{1,512}$/.test(record['nextCursor']) && record['nextCursor'] !== query.before);
    stateHistoryQuery({ ...query, before: record['nextCursor'] });
  }
  const items = record['items'].map(value => {
    const row = object(value, ['id', 'segmentId', 'key', 'type', 'state', 'policyRevision', 'manifestFingerprint',
      'streamId', 'epoch', 'sampleSequence', 'monotonicMs', 'effectiveIntervalMs', 'receivedAt']);
    assert(typeof row['id'] === 'string' && /^[1-9][0-9]{0,18}$/.test(row['id']) && compareRecordIds(row['id'], '9223372036854775807') <= 0
      && typeof row['segmentId'] === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(row['segmentId']));
    key(row['key']); uint(row['type'], 1, 4); fingerprint(row['manifestFingerprint']);
    for (const name of ['policyRevision', 'streamId', 'epoch', 'sampleSequence']) uint(row[name]);
    uint(row['monotonicMs'], 0); uint(row['effectiveIntervalMs'], 100, 60000); time(row['receivedAt']);
    assert(row['receivedAt'] >= query.from && row['receivedAt'] < query.to && (!query.key || row['key'] === query.key));
    return { ...row, state: parseHistoryStateValue(row['state'], row['key'], row['type']) } as unknown as PeriodicHistoryItem;
  });
  assert(new Set(items.map(row => row.id)).size === items.length && (record['nextCursor'] === null || items.length > 0)
    && items.every((row, index) => index === 0 || compareRecordIds(row.id, items[index - 1].id) < 0));
  return { logicalDeviceId: id, from: query.from, to: query.to, items, nextCursor: record['nextCursor'] as string | null,
    retention: { maxAgeMs: PERIODIC_HISTORY_MAX_AGE_MS, maxRecords: PERIODIC_HISTORY_MAX_RECORDS },
    source: 'broker-telemetry', timeBasis: 'serverReceivedAt', timeQuality: 'receipt-only', recordedTypes: [1, 2, 3, 4] };
}

// Receipt-time visualization only. Keep precise int64 text in the table rather
// than silently rounding it into a misleading curve; never bridge a gap/segment.
export function periodicHistoryCurves(rows: PeriodicHistoryItem[]) {
  const groups = new Map<string, PeriodicHistoryItem[]>();
  const samples = rows.slice(0, PERIODIC_HISTORY_VIEW_LIMIT).map(row => {
    // Units are not archived. Never share an axis across Manifest versions.
    const identity = JSON.stringify([row.key, row.type, row.manifestFingerprint]);
    if (!groups.has(identity)) groups.set(identity, []);
    return { row, values: groups.get(identity)! };
  });
  // Preserve first-seen chart order but split runs in insertion order. A→B→A
  // must not reconnect the two A runs when B moves to its own chart.
  const lastVersion = new Map<string, string>();
  const starts = new Set<PeriodicHistoryItem>();
  for (const { row, values } of samples.sort((a, b) => compareRecordIds(a.row.id, b.row.id))) {
    if (lastVersion.get(row.key) !== row.manifestFingerprint) starts.add(row);
    lastVersion.set(row.key, row.manifestFingerprint);
    values.push(row);
  }
  return [...groups.values()].flatMap(values => {
    const numbers = values.map(row => row.state.value)
      .filter((value): value is number => typeof value === 'number' && Number.isFinite(value));
    if (!numbers.length) return [];
    const times = values.map(row => row.receivedAt);
    const from = Math.min(...times), to = Math.max(...times), span = Math.max(1, to - from);
    const min = Math.min(...numbers), max = Math.max(...numbers);
    const scale = Math.max(1, Math.abs(min), Math.abs(max));
    const low = min / scale, height = max / scale - low;
    const paths: string[] = [], dots: { x: number; y: number }[] = [];
    let previous: PeriodicHistoryItem | undefined;
    for (const row of values) {
      const value = row.state.value;
      // Exact integers outside the JS safe range remain in the table. Treat
      // them as gaps instead of drawing a false line across a possible peak.
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        previous = undefined;
        continue;
      }
      const x = 4 + (row.receivedAt - from) / span * 292;
      const y = height === 0 ? 50 : 96 - (value / scale - low) / height * 92;
      const continuous = previous && !starts.has(row) && previous.segmentId === row.segmentId
        && previous.policyRevision === row.policyRevision && previous.receivedAt < row.receivedAt
        && row.receivedAt - previous.receivedAt <= Math.max(180000, row.effectiveIntervalMs * 3);
      if (continuous) paths[paths.length - 1] += ` L${x},${y}`;
      else paths.push(`M${x},${y}`);
      dots.push({ x, y }); previous = row;
    }
    const { key, type, manifestFingerprint } = values[0];
    return { key, type, manifestFingerprint, paths, dots, from, to, min, max };
  });
}
