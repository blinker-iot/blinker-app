import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const gateway = 'http://192.168.0.195:17000';
const generated = 'environment.tmp.honor-timer.ts';

function check(ok) {
  if (!ok) throw Error('Expected a pinned Honor timer profile for one local BLE device');
}

function exact(value, names) {
  check(value && Object.getPrototypeOf(value) === Object.prototype);
  check(Reflect.ownKeys(value).length === names.length && names.every(k => {
    const d = Object.getOwnPropertyDescriptor(value, k);
    return d?.enumerable && Object.hasOwn(d, 'value');
  }));
}

// This selects the normal authenticated BLE route. The device and the gateway
// still verify ownership, scope and proof for each operation.
export function validateHonorTimerProfile(profile) {
  exact(profile, ['contract', 'sealed', 'bindings']);
  const { contract, sealed, bindings } = profile;
  check(contract === 'admin-ble-tasks/3' && sealed === true);
  check(Array.isArray(bindings) && bindings.length === 1 && Reflect.ownKeys(bindings).length === 2
    && Object.hasOwn(Object.getOwnPropertyDescriptor(bindings, '0') ?? {}, 'value'));
  const row = bindings[0];
  const warm = !!row && Object.hasOwn(row, 'offlineAnchor');
  const pacing = !!row && Object.hasOwn(row, 'att20Pacing');
  exact(row, ['authority', 'accountId', 'deviceId', 'authorityOperation', 'snapshotBudget',
    ...(warm ? ['offlineAnchor'] : []), ...(pacing ? ['att20Pacing'] : [])]);
  check(row.authority === gateway && row.authorityOperation === 1);
  check(!warm || row.offlineAnchor === 'warm');
  check(!pacing || row.att20Pacing === 'esp32-nimble-ack');
  check(typeof row.accountId === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(row.accountId));
  check(typeof row.deviceId === 'string' && /^ble_[A-Za-z0-9_-]{22}$/.test(row.deviceId));
  // Match logicalDevicePeerId in the app. A zero peer or a noncanonical
  // final base64url digit would fail only after the BLE handshake.
  const peer = Buffer.from(row.deviceId.slice(4), 'base64url');
  check(peer.length === 16 && peer.some(byte => byte !== 0) && 'ble_' + peer.toString('base64url') === row.deviceId);
  exact(row.snapshotBudget, ['maxTargets', 'maxRecords']);
  const { maxTargets, maxRecords } = row.snapshotBudget;
  check(maxRecords === 4 && Number.isSafeInteger(maxTargets) && maxTargets >= 1
    && maxTargets + maxRecords + 3 + Number(warm) <= 32);
  return profile;
}

export function readHonorTimerProfile(env = process.env) {
  const path = env.BLINKER_HONOR_TIMER_PROFILE;
  const pin = env.BLINKER_HONOR_TIMER_SHA256;
  check(typeof path === 'string' && isAbsolute(path) && typeof pin === 'string' && /^[a-f0-9]{64}$/.test(pin));
  const stat = lstatSync(path);
  check(stat.isFile() && stat.size > 0 && stat.size <= 2048);
  const rel = relative(realpathSync(root), realpathSync(path));
  check(isAbsolute(rel) || rel.startsWith('..' + sep));
  const bytes = readFileSync(path);
  check(createHash('sha256').update(bytes).digest('hex') === pin);
  const text = bytes.toString('utf8').trim();
  let profile;
  try { profile = JSON.parse(text); } catch { check(false); }
  // Require minified JSON to reject duplicate or ambiguous keys.
  check(JSON.stringify(profile) === text);
  return validateHonorTimerProfile(profile);
}

// The ignored replacement exists only during this opt-in build. Existing files
// are never overwritten, and a changed file is left for manual inspection.
export function withHonorTimerEnvironment(env, run, folder = join(root, 'src/environments')) {
  const profile = readHonorTimerProfile(env);
  const base = readFileSync(join(folder, 'environment.phone-qa-honor.ts'), 'utf8');
  const key = '  deployment: localCapabilities,';
  check(base.split(key).length === 2 && !base.includes('typedBleTaskCarrier'));
  const body = base.replace(key, '  typedBleTaskCarrier: ' + JSON.stringify(profile) + ',\n' + key);
  const path = join(folder, generated);
  writeFileSync(path, body, { flag: 'wx', mode: 0o600 });
  const stat = lstatSync(path, { bigint: true });
  try {
    return run();
  } finally {
    const current = lstatSync(path, { bigint: true });
    if (!current.isFile() || current.dev !== stat.dev || current.ino !== stat.ino
        || readFileSync(path, 'utf8') !== body) throw Error('Honor timer environment changed during build');
    unlinkSync(path);
  }
}
