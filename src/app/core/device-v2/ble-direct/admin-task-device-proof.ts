import { CborReader } from '../../protocol/device-v2/codec';
import { BleDirectCrypto, constantTimeEqual } from './crypto';
import { decodeAdminTaskChallenge, decodeUnverifiedAdminTaskResult } from './admin-task-result';

const invalid = () => Error('ADMIN_TASK_DEVICE_PROOF_INVALID');
function check(value: unknown): asserts value { if (!value) throw invalid(); }
function bytes(value: Uint8Array, length: number, nonzero = true): Uint8Array {
  check(value instanceof Uint8Array && value.length === length && (!nonzero || value.some(Boolean)));
  return new Uint8Array(value);
}
/** Unverified sideframe projection. The MAC is opaque; parsing proves no possession. */
export function decodeUnverifiedAdminTaskDeviceProof(input: Uint8Array) {
  const body = bytes(input, 138, false), r = new CborReader(body);
  check(r.readArraySize(7) === 7 && r.readUnsigned() === 1);
  const requestId = bytes(r.readBytes(16), 16), nonce = bytes(r.readBytes(16), 16);
  const resultSha256 = bytes(r.readBytes(32), 32, false);
  const deviceKeyLocator = bytes(r.readBytes(16), 16);
  const committedBinding = bytes(r.readBytes(16), 16);
  const proof = bytes(r.readBytes(32), 32, false); r.finish();
  return { requestId, nonce, resultSha256, deviceKeyLocator, committedBinding, proof, body };
}
export interface AdminTaskDeviceProofExpectation {
  challenge: Uint8Array;
  role2Result: Uint8Array;
  committedSessionBinding: Uint8Array;
}
/** Correlation ONLY. Does not verify DeviceKey HMAC, authority, intent, expiry or settlement.
 * The caller must pin the actual issued challenge/result and committed binding.
 * No TaskResponse or AdminTaskOutcome is returned or promoted by this helper.
 */
export async function matchUnverifiedAdminTaskDeviceProof(
  input: Uint8Array, expected: AdminTaskDeviceProofExpectation,
  crypto: Pick<BleDirectCrypto, 'sha256'> = new BleDirectCrypto(),
): Promise<void> {
  await correlatedAdminTaskResultDigest(input, expected, crypto);
}

/** Same correlation checks as the void API. Only the private holder uses the
 * detached digest, never a caller-provided digest or a claim of DeviceKey verification. */
export async function correlatedAdminTaskResultDigest(
  input: Uint8Array, expected: AdminTaskDeviceProofExpectation,
  crypto: Pick<BleDirectCrypto, 'sha256'>,
): Promise<Uint8Array> {
  const p = decodeUnverifiedAdminTaskDeviceProof(input);
  const challenge = bytes(expected.challenge, 138, false);
  check(expected.role2Result instanceof Uint8Array && expected.role2Result.length > 0 && expected.role2Result.length <= 197);
  const result = new Uint8Array(expected.role2Result);
  const binding = bytes(expected.committedSessionBinding, 16);
  const c = decodeAdminTaskChallenge(challenge);
  // Enforce the existing full canonical role-2 format, without claiming its Admin MAC is verified.
  decodeUnverifiedAdminTaskResult(result, challenge);
  check(constantTimeEqual(p.requestId, c.requestId) && constantTimeEqual(p.nonce, c.nonce)
    && constantTimeEqual(p.committedBinding, binding));
  const computed = await crypto.sha256(result);
  check(computed instanceof Uint8Array && computed.length === 32);
  const digest = new Uint8Array(computed);
  check(constantTimeEqual(p.resultSha256, digest));
  return digest;
}
