import { CborReader, encodeCanonicalArray as a, encodeCanonicalByteString as b, encodeCanonicalTextString as t } from '../../protocol/device-v2/codec';
import { constantTimeEqual, concatBytes } from './crypto';
import { decodeAdminTaskChallenge, decodeAdminTaskDefinition } from './admin-task-result';

export const ADMIN_TASK_TYPED_GRANT_MAX_BYTES = 182;
export type AdminTaskOperation = 0 | 1 | 2 | 7 | 8;
export interface AdminTaskAuthority { deviceInstanceId: Uint8Array; taskScope: Uint8Array; rootDigest: Uint8Array; }
export interface AdminTaskIntent { operation: AdminTaskOperation; prepare: Uint8Array; authority: AdminTaskAuthority; }
const U32 = 0xffffffff;
function check(v: unknown): asserts v { if (!v) throw Error('ADMIN_TASK_TYPED_GRANT_INVALID'); }
function exact(v: Uint8Array, n: number, nonzero = true) {
  check(v instanceof Uint8Array && v.length === n && (!nonzero || v.some(Boolean))); return v;
}
function same(v: Uint8Array, w: Uint8Array) { check(constantTimeEqual(v, w)); }

// Derived exclusively from the exact local Prepare, never from a grant/tag supplied by the issuer.
export function inspectAdminTaskIntent(intent: AdminTaskIntent) {
  const p = intent.prepare, authority = intent.authority;
  check(p instanceof Uint8Array && p.length > 0 && p.length <= 123);
  exact(authority.deviceInstanceId, 16); exact(authority.taskScope, 16); exact(authority.rootDigest, 32);
  const r = new CborReader(p), count = r.readArraySize(7);
  check(r.readUnsigned() === 1); const requestId = exact(r.readBytes(16), 16).slice();
  let tag = 0, expectedRevision = 0, digestTranscript: Uint8Array;
  if (intent.operation === 1) {
    check(count === 7); expectedRevision = r.readUnsigned(U32);
    const kind = r.readUnsigned(4), taskId = r.readUnsigned(U32), enabled = r.readBool();
    check((kind === 0) === (taskId === 0) && taskId < U32 && (kind === 3 || !enabled));
    if (kind === 0 || kind === 1) decodeAdminTaskDefinition(r); else r.readNull();
    tag = 3 + kind; digestTranscript = a([t('blinker.task-mutation.v1'), b(authority.rootDigest), p]);
  } else if (intent.operation === 2) {
    check(count === 4 || count === 5 || count === 6);
    const revision = r.readUnsigned(U32), index = r.readUnsigned(U32);
    if (count === 4) { check(index !== U32 || revision === 0); tag = index === U32 ? 8 : 9; }
    else if (count === 5) {
      check(revision === 0); const fp = r.readBytes(32);
      if (index === U32) exact(fp, 0, false); else { check(index < 32); exact(fp, 32); }
      tag = index === U32 ? 10 : 11;
    } else {
      const snapshot = r.readBytes(16); check(r.readUnsigned() === 1 && index < 10);
      if (index === 0) { check(revision === 0); exact(snapshot, 0, false); }
      else { check(revision > 0); exact(snapshot, 16); } tag = 12;
    }
    digestTranscript = a([t('blinker.task-read.v1'), b(authority.rootDigest), p]);
  } else if (intent.operation === 0) {
    check(count === 6); same(exact(r.readBytes(16), 16), authority.deviceInstanceId);
    same(exact(r.readBytes(16), 16), authority.taskScope); const previous = r.readBytes(32);
    if (previous.length) { exact(previous, 32); check(!constantTimeEqual(previous, authority.rootDigest)); }
    same(exact(r.readBytes(32), 32), authority.rootDigest); tag = previous.length ? 2 : 1;
    digestTranscript = concatBytes(Uint8Array.of(0x87), t('blinker.task-authority-change.v1'), p.slice(1));
  } else {
    check((intent.operation === 7 || intent.operation === 8) && count === 5);
    same(exact(r.readBytes(16), 16), authority.deviceInstanceId); same(exact(r.readBytes(16), 16), authority.taskScope);
    same(exact(r.readBytes(32), 32), authority.rootDigest); tag = intent.operation === 7 ? 13 : 14;
    digestTranscript = a([t(intent.operation === 7 ? 'blinker.task-retire.v1' : 'blinker.task-retirement-read.v1'), p]);
  }
  r.finish(); return { tag, expectedRevision, requestId, digestTranscript };
}

// Syntax/binding/intent checks only. The App does not verify the server signature or replace device Commit checks.
export function decodeTypedAdminTaskGrant(encoded: Uint8Array, intent: AdminTaskIntent, challenge: Uint8Array) {
  check(encoded instanceof Uint8Array && encoded.length > 0 && encoded.length <= ADMIN_TASK_TYPED_GRANT_MAX_BYTES);
  const r = new CborReader(encoded); check(r.readArraySize(11) === 11 && r.readUnsigned() === 2);
  const c = decodeAdminTaskChallenge(challenge), local = inspectAdminTaskIntent(intent);
  const values = [c.deviceInstanceId, c.taskScope, c.nonce, c.requestId, c.operationDigest];
  for (const value of values) same(exact(r.readBytes(value.length), value.length, value.length !== 32), value);
  same(c.deviceInstanceId, intent.authority.deviceInstanceId); same(c.taskScope, intent.authority.taskScope);
  same(c.rootDigest, intent.authority.rootDigest); same(c.requestId, local.requestId);
  const tag = r.readUnsigned(14), replayFloor = r.readUnsigned(U32), keyId = r.readUnsigned(U32), algorithm = r.readUnsigned(2);
  exact(r.readBytes(64), 64, false); r.finish();
  check(tag >= 1 && tag === local.tag && keyId > 0 && (algorithm === 1 || algorithm === 2));
  check(tag >= 3 && tag <= 7 ? local.expectedRevision >= replayFloor : replayFloor === 0);
  return Object.freeze({ version: 2 as const, tag, replayFloor, keyId, algorithm });
}
