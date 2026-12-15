import { encodeCanonicalArray, encodeCanonicalTextString, encodeCanonicalUnsigned } from '../../protocol/device-v2';
import { base64UrlEncode } from '../base64url';
import type { TaskCatalog, TaskDefinition } from './contract';

/** Untrusted complete directory in device order; never a claimed fingerprint. */
export type TaskCatalogCandidate = readonly Readonly<{ key: string; valueType: TaskDefinition['valueType'] }>[];
export type TaskCatalogCandidateSource = (logicalDeviceId: string, signal: AbortSignal) =>
  readonly TaskCatalogCandidate[] | Promise<readonly TaskCatalogCandidate[]>;
const types = ['boolean', 'int', 'uint', 'float32', 'float64'] as const;

function own(value: unknown, keys: string[]): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const descriptors = Object.getOwnPropertyDescriptors(value);
  return Reflect.ownKeys(descriptors).length === keys.length
    && keys.every(key => descriptors[key] && Object.hasOwn(descriptors[key], 'value'));
}
function array(value: unknown, max: number): value is unknown[] {
  if (!Array.isArray(value) || value.length > max) return false;
  const descriptors = Object.getOwnPropertyDescriptors(value);
  return Reflect.ownKeys(descriptors).length === value.length + 1
    && Array.from({ length: value.length }, (_, i) => descriptors[i])
      .every(d => d && Object.hasOwn(d, 'value'));
}
function snapshot(value: unknown, total: number): TaskCatalogCandidate | undefined {
  if (!array(value, 32) || value.length !== total) return undefined;
  const seen = new Set<string>(), targets: Array<TaskCatalogCandidate[number]> = [];
  for (const item of value) {
    if (!own(item, ['key', 'valueType'])) return undefined;
    const key = item['key'], valueType = item['valueType'];
    if (typeof key !== 'string' || !key || key.includes('\0') || seen.has(key)
      || new TextEncoder().encode(key).length > 64
      || new TextDecoder().decode(new TextEncoder().encode(key)) !== key
      || !types.includes(valueType as typeof types[number])) return undefined;
    seen.add(key); targets.push(Object.freeze({ key, valueType: valueType as TaskDefinition['valueType'] }));
  }
  return Object.freeze(targets);
}

/** SDK TaskEngine::describeTargets: canonical CBOR, SDK ValueType ordinals 0..4. */
export function encodeTaskCatalogCandidate(capacity: number, targets: TaskCatalogCandidate): Uint8Array {
  if (!Number.isSafeInteger(capacity) || capacity < 1 || capacity > 10) throw Error('TASK_CATALOG_CANDIDATE_INVALID');
  const owned = snapshot(targets, targets.length);
  if (!owned) throw Error('TASK_CATALOG_CANDIDATE_INVALID');
  return encodeCanonicalArray([encodeCanonicalTextString('blinker.task-targets.v1'), encodeCanonicalUnsigned(capacity),
    encodeCanonicalArray(owned.map(t => encodeCanonicalArray([
      encodeCanonicalTextString(t.key), encodeCanonicalUnsigned(types.indexOf(t.valueType)),
    ])))]);
}

/** Failures are optimization misses. Caller must recheck account/generation/signal after awaiting. */
export async function verifyTaskCatalogCandidates(value: unknown,
  metadata: Pick<TaskCatalog, 'capacity' | 'fingerprint'> & { total: number }): Promise<TaskCatalogCandidate | undefined> {
  try {
    if (!array(value, 64) || !Number.isSafeInteger(metadata.total) || metadata.total < 0 || metadata.total > 32
      || typeof metadata.fingerprint !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(metadata.fingerprint)) return undefined;
    // Copy every bounded candidate before WebCrypto yields; provider-owned mutations cannot affect hashing.
    const candidates = value.map(v => snapshot(v, metadata.total)).filter((v): v is TaskCatalogCandidate => !!v);
    const subtle = globalThis.crypto?.subtle;
    if (!subtle) return undefined;
    for (const candidate of candidates) {
      const bytes = encodeTaskCatalogCandidate(metadata.capacity, candidate);
      const digest = new Uint8Array(await subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>));
      if (base64UrlEncode(digest) === metadata.fingerprint) return candidate;
    }
  } catch { /* Invalid candidates or unavailable crypto retain normal authenticated pagination. */ }
  return undefined;
}
