import { CborReader, encodeCanonicalArray as array, encodeCanonicalByteString as bstr,
  encodeCanonicalTextString as text } from '../../protocol/device-v2/codec';
import { concatBytes, constantTimeEqual } from './crypto';

// Pure wire projection, NOT proof or authorization. Only the credential holder
// may turn these fields into an admin-client verified result.
export interface AdminTaskResultExpectation {
  operation: 0 | 1 | 2 | 7 | 8;
  prepare: Uint8Array;
  challenge: Uint8Array;
  deviceInstanceId: Uint8Array;
  taskScope: Uint8Array;
  rootDigest: Uint8Array;
  deadline: number;
}
export interface TaskWireResult {
  kind: number; tableRevision: number; count: number;
  detail: null | Record<string, any>;
}
export const taskResultInvalid = (): Error => Error('ADMIN_TASK_RESULT_INVALID');
function check(ok: unknown): asserts ok { if (!ok) throw taskResultInvalid(); }
const U32 = 0xffffffff, MAX = Number.MAX_SAFE_INTEGER;
function uint(n: number, max = U32, min = 0): void { check(Number.isSafeInteger(n) && n >= min && n <= max); }
function exactBytes(v: Uint8Array, size: number, nonzero = true): Uint8Array {
  check(v instanceof Uint8Array && v.length === size && (!nonzero || v.some(Boolean))); return v;
}
function id(r: CborReader, size: number): Uint8Array { return exactBytes(r.readBytes(size), size); }
function size(r: CborReader, n: number): void { check(r.readArraySize(n) === n); }
function reader(v: Uint8Array, max: number): CborReader {
  check(v instanceof Uint8Array && v.length > 0 && v.length <= max); return new CborReader(v);
}
function version(r: CborReader): void { check(r.readUnsigned() === 1); }
function equal(a: Uint8Array, b: Uint8Array): void { check(constantTimeEqual(a, b)); }

export function decodeAdminTaskChallenge(encoded: Uint8Array) {
  const r = reader(encoded, 138); size(r, 7); version(r);
  const v = { deviceInstanceId: id(r, 16), taskScope: id(r, 16), rootDigest: id(r, 32), nonce: id(r, 16),
    requestId: id(r, 16), operationDigest: id(r, 32) }; r.finish(); return v;
}

export function decodeAdminTaskDefinition(r: CborReader) {
  size(r, 10);
  const d = { timingKind: r.readUnsigned(2), utcMillis: r.readUnsigned(MAX), durationMillis: r.readUnsigned(0x7fffffff),
    minuteOfDay: r.readUnsigned(1439), utcOffsetMinutes: r.readInteger(true), weekdays: r.readUnsigned(127),
    enabled: r.readBool(), key: r.readText(64), valueType: r.readUnsigned(4), encodedValue: new Uint8Array() as Uint8Array };
  check(typeof d.utcOffsetMinutes === 'number'); uint(d.utcOffsetMinutes, 840, -720);
  if (d.timingKind === 0) check(d.durationMillis > 0 && d.utcMillis === 0 && d.minuteOfDay === 0 && d.utcOffsetMinutes === 0 && d.weekdays === 0);
  else if (d.timingKind === 1) check(d.utcMillis >= 946684800000 && d.utcMillis < 4102444800000
    && d.durationMillis === 0 && d.minuteOfDay === 0 && d.utcOffsetMinutes === 0 && d.weekdays === 0);
  else check(d.utcMillis === 0 && d.durationMillis === 0 && d.weekdays > 0);
  d.encodedValue = r.readEncodedValue();
  const scalar = reader(d.encodedValue, 9);
  if (d.valueType === 0) scalar.readBool();
  else if (d.valueType === 1) { const v = scalar.readInteger(true); check(typeof v === 'number'); uint(v, MAX, -MAX); }
  else if (d.valueType === 2) scalar.readUnsigned(MAX);
  else scalar.readFloat(d.valueType);
  scalar.finish();
  return d;
}
function record(r: CborReader, revision: number) {
  size(r, 6);
  const row = { taskId: r.readUnsigned(U32 - 1), definitionRevision: r.readUnsigned(revision),
    consumedUtcMillis: r.readUnsigned(MAX), startSequence: r.readUnsigned(), progress: r.readUnsigned(6), definition: decodeAdminTaskDefinition(r) };
  uint(row.taskId, U32 - 1, 1); uint(row.definitionRevision, revision, 1);
  const d = row.definition;
  if (d.timingKind === 0) check(row.consumedUtcMillis === 0 && (row.progress === 0) === (row.startSequence === 0) && (row.progress !== 1 || d.enabled));
  else {
    check(row.startSequence === 0 && row.progress !== 1 && row.progress !== 6);
    if (row.progress === 0) check(row.consumedUtcMillis === 0);
    else {
      check(row.consumedUtcMillis >= 946684800000 && row.consumedUtcMillis < 4102444800000);
      if (d.timingKind === 1) check(row.consumedUtcMillis === d.utcMillis);
      else { const local = row.consumedUtcMillis + Number(d.utcOffsetMinutes) * 60000;
        check(local % 86400000 === d.minuteOfDay * 60000 && (d.weekdays & (1 << ((Math.floor(local / 86400000) + 3) % 7))) !== 0); }
    }
  }
  return row;
}

// The transcript retains the EXACT canonical scalar bytes, including floats.
// No result reserialization, truncation, text normalization or role selection.
export function decodeUnverifiedAdminTaskResult(encoded: Uint8Array, challenge: Uint8Array) {
  const c = decodeAdminTaskChallenge(challenge), r = reader(encoded, 197); size(r, 8); version(r);
  check(r.readUnsigned() === 2); const kind = r.readUnsigned(8); equal(id(r, 16), c.requestId);
  const tableRevision = r.readUnsigned(), count = r.readUnsigned(10); check(tableRevision !== 0 || count === 0);
  let detail: TaskWireResult['detail'] = null;
  if (kind === 1) { size(r, 2); detail = { taskId: r.readUnsigned(U32 - 1), replayed: r.readBool() }; uint(detail['taskId'], U32 - 1, 1); check(tableRevision > 0); }
  else if (kind === 3) { size(r, 2); const index = r.readUnsigned(); uint(index, count - 1); detail = { index, record: record(r, tableRevision) }; }
  else if (kind === 4) { check(count === 0); detail = { retirementId: id(r, 16) }; }
  else if (kind === 7) { const reason = r.readUnsigned(2); uint(reason, 2, 1); detail = { reason }; }
  else if (kind === 8) {
    size(r, 3); const snapshotId = id(r, 16), offset = r.readUnsigned(), length = r.readArraySize(10);
    uint(offset, Math.max(0, count - 1)); check(length <= count - offset && (length === 0) === (count === 0));
    const records = Array.from({ length }, () => record(r, tableRevision));
    let previous = 0; for (const row of records) { check(row.taskId > previous); previous = row.taskId; }
    detail = { snapshotId, offset, records };
  } else if (kind === 5 || kind === 6) {
    size(r, kind === 5 ? 3 : 6);
    const capacity = r.readUnsigned(10), total = r.readUnsigned(32), fingerprint = id(r, 32);
    uint(capacity, 10, 1); check(count <= capacity); detail = { capacity, total, fingerprint };
    if (kind === 6) { const index = r.readUnsigned(); uint(index, total - 1);
      Object.assign(detail, { index, key: r.readText(64), valueType: r.readUnsigned(4) }); }
  } else r.readNull();
  const end = r.position, proof = exactBytes(r.readBytes(32), 32, false); r.finish();
  const fields = concatBytes(Uint8Array.of(0x87), encoded.slice(1, end));
  return { result: { kind, tableRevision, count, detail } as TaskWireResult, proof,
    transcript: array([text('blinker.task-result.v1'), challenge, fields]) };
}

export function bindAdminTaskIntent(expected: AdminTaskResultExpectation, result: TaskWireResult) {
  const c = decodeAdminTaskChallenge(expected.challenge);
  equal(c.deviceInstanceId, exactBytes(expected.deviceInstanceId, 16));
  equal(c.taskScope, exactBytes(expected.taskScope, 16)); equal(c.rootDigest, exactBytes(expected.rootDigest, 32));
  const r = reader(expected.prepare, 123), n = r.readArraySize(7); version(r); equal(id(r, 16), c.requestId);
  let digestTranscript: Uint8Array;
  if (expected.operation === 1) {
    check(n === 7); const revision = r.readUnsigned(), kind = r.readUnsigned(4), taskId = r.readUnsigned(), enabled = r.readBool();
    check((kind === 0) === (taskId === 0) && (kind === 3 || enabled === false));
    if (kind === 0 || kind === 1) decodeAdminTaskDefinition(r); else r.readNull();
    if (result.kind === 7) check(result.tableRevision === revision && (result.detail?.['reason'] === 1 || (result.detail?.['reason'] === 2 && kind === 4)));
    else check(result.kind === 1 && result.tableRevision === revision + 1 && (kind === 0 || result.detail?.['taskId'] === taskId));
    digestTranscript = array([text('blinker.task-mutation.v1'), bstr(c.rootDigest), expected.prepare]);
  } else if (expected.operation === 2) {
    check(n === 4 || n === 5 || n === 6); const revision = r.readUnsigned(), index = r.readUnsigned();
    check(index !== U32 || revision === 0);
    if (n === 6) {
      const snapshot = r.readBytes(16); check(r.readUnsigned() === 1); uint(index, 9);
      if (index === 0) { check(revision === 0); exactBytes(snapshot, 0, false); }
      else { check(revision > 0); exactBytes(snapshot, 16); }
      check(result.kind === 8 && result.detail?.['offset'] === index && (index === 0 || result.tableRevision === revision));
      equal(result.detail!['snapshotId'], index === 0 ? c.nonce : snapshot);
    } else if (n === 5) {
      check(revision === 0); const fingerprint = r.readBytes(32);
      if (index === U32) { exactBytes(fingerprint, 0, false); check(result.kind === 5); }
      else { uint(index, 31); exactBytes(fingerprint, 32); check(result.kind === 6 && result.detail?.['index'] === index); equal(result.detail!['fingerprint'], fingerprint); }
    } else check(index === U32 ? result.kind === 2 : result.kind === 3 && result.tableRevision === revision && result.detail?.['index'] === index);
    digestTranscript = array([text('blinker.task-read.v1'), bstr(c.rootDigest), expected.prepare]);
  } else if (expected.operation === 0) {
    check(n === 6); equal(id(r, 16), c.deviceInstanceId); equal(id(r, 16), c.taskScope);
    const previous = r.readBytes(32); if (previous.length) { exactBytes(previous, 32); check(!constantTimeEqual(previous, c.rootDigest)); }
    equal(id(r, 32), c.rootDigest); check(result.kind === 0);
    digestTranscript = concatBytes(Uint8Array.of(0x87), text('blinker.task-authority-change.v1'), expected.prepare.slice(1));
  } else {
    check((expected.operation === 7 || expected.operation === 8) && n === 5);
    equal(id(r, 16), c.deviceInstanceId); equal(id(r, 16), c.taskScope); equal(id(r, 32), c.rootDigest);
    check(result.kind === 4 && result.count === 0);
    if (expected.operation === 7) equal(result.detail!['retirementId'], c.requestId);
    digestTranscript = array([text(expected.operation === 7 ? 'blinker.task-retire.v1' : 'blinker.task-retirement-read.v1'), expected.prepare]);
  }
  r.finish(); return { digestTranscript, operationDigest: c.operationDigest };
}
