import { base64UrlDecode, base64UrlEncode } from '../base64url';
import { TaskCatalog, TaskRecord, taskResponse } from './contract';
import { encodeTaskCatalogCandidate, verifyTaskCatalogCandidates } from './catalog-candidate';

export interface TaskSnapshotRequest {
  contract: 'device-task-snapshot/1'; requestId: string; catalogRequestId: string; listRequestId: string;
  catalogCandidates: ReadonlyArray<TaskCatalog['targets']>;
}
export interface TaskSnapshot { catalog: TaskCatalog; table: { revision: number; records: TaskRecord[] } }
function need(v: unknown): asserts v { if (!v) throw Error('TASK_SNAPSHOT_INVALID'); }
function exact(v: unknown, keys: string[]): asserts v is Record<string, any> {
  need(v && typeof v === 'object' && !Array.isArray(v));
  const ds = Object.getOwnPropertyDescriptors(v);
  need(Reflect.ownKeys(ds).length === keys.length && keys.every(k => ds[k] && Object.hasOwn(ds[k], 'value')));
}
function dense(value: unknown, max: number): asserts value is unknown[] {
  need(Array.isArray(value) && value['length'] <= max);
  const ds = Object.getOwnPropertyDescriptors(value);
  need(Reflect.ownKeys(ds).length === value['length'] + 1 && Array.from({ length: value['length'] }, (_, i) => ds[i]).every(d => d && Object.hasOwn(d, 'value')));
}
export function snapshotRequest(value: unknown): TaskSnapshotRequest {
  exact(value, ['contract', 'requestId', 'catalogRequestId', 'listRequestId', 'catalogCandidates']);
  need(value['contract'] === 'device-task-snapshot/1');
  const ids = [value['requestId'], value['catalogRequestId'], value['listRequestId']];
  for (const id of ids) { need(typeof id === 'string' && id.length === 22); const b = base64UrlDecode(id, 16); need(b.some(x => x !== 0) && base64UrlEncode(b) === id); }
  need(new Set(ids).size === 3); dense(value['catalogCandidates'], 8);
  const candidates = value['catalogCandidates'].map((input: unknown) => {
    dense(input, 32); for (const t of input) exact(t, ['key', 'valueType']);
    const targets = input as unknown as TaskCatalog['targets'];
    encodeTaskCatalogCandidate(1, targets); return Object.freeze(targets.map(t => Object.freeze({ key: t.key, valueType: t.valueType })));
  });
  const result: TaskSnapshotRequest = { contract: 'device-task-snapshot/1', requestId: ids[0], catalogRequestId: ids[1], listRequestId: ids[2], catalogCandidates: candidates };
  need(new TextEncoder().encode(JSON.stringify(result)).length <= 8192); Object.freeze(candidates); return Object.freeze(result);
}
export async function snapshotResponse(value: unknown, id: string, request: TaskSnapshotRequest): Promise<TaskSnapshot> {
  exact(value, ['contract', 'logicalDeviceId', 'requestId', 'catalog', 'table']);
  need(value['contract'] === request.contract && value['logicalDeviceId'] === id && value['requestId'] === request.requestId);
  exact(value['catalog'], ['receipt', 'targets']);
  const receipt = taskResponse(value['catalog']['receipt'], id, { contract: 'device-tasks/1', operation: 'catalog', requestId: request.catalogRequestId, fingerprint: null, index: null });
  need(receipt.evidence === 'fresh' && receipt.result?.kind === 'catalog');
  const metadata = receipt.result;
  exact(value['table'], ['contract', 'logicalDeviceId', 'requestId', 'state', 'evidence', 'result']);
  need(value['table']['contract'] === 'device-tasks/1' && value['table']['logicalDeviceId'] === id && value['table']['requestId'] === request.listRequestId && value['table']['state'] === 'verified' && value['table']['evidence'] === 'fresh');
  const table = value['table']['result']; exact(table, ['kind', 'tableRevision', 'count', 'records']);
  const revision = table['tableRevision'];
  dense(table['records'], 10);
  need(table['kind'] === 'list' && table['tableRevision'] === metadata.tableRevision && table['count'] === metadata.count && Array.isArray(table['records']) && table['records'].length === table['count']);
  let previous = 0;
  const records = table['records'].map((record: unknown, index: number) => {
    const parsed = taskResponse({ contract: 'device-tasks/1', logicalDeviceId: id, requestId: request.listRequestId, state: 'verified', evidence: 'fresh', result: { kind: 'record', tableRevision: table['tableRevision'], count: table['count'], index, record } }, id, { contract: 'device-tasks/1', requestId: request.listRequestId, operation: 'read', expectedRevision: table['tableRevision'], index });
    need(parsed.result?.kind === 'record'); const r = parsed.result.record; need(r.taskId > previous); previous = r.taskId; return r;
  });
  const targets = await verifyTaskCatalogCandidates([value['catalog']['targets']], metadata);
  need(targets && records.every((r: TaskRecord) => targets.some(t => t.key === r.definition.key && t.valueType === r.definition.valueType)));
  return { catalog: Object.freeze({ capacity: metadata.capacity, fingerprint: metadata.fingerprint, targets }), table: { revision, records } };
}
