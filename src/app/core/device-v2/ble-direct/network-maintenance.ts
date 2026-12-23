import type { BleControllerCredential } from './credential-store';
import { BleDirectCrypto, constantTimeEqual } from './crypto';

export type ProvisioningBearer = 'ble' | 'softap';
export type ProvisioningSwitchResult = 'accepted' | 'pending' | 'ready' | 'unknown' | 'rejected' | 'unavailable';
export interface ProvisioningOperation {
  target: ProvisioningBearer;
  id: Uint8Array;
  origin: Uint8Array;
}
export interface MaintenanceWindow {
  check(): void;
  remaining(): number;
}

export function eligibleAdmin(c: Partial<BleControllerCredential>): c is BleControllerCredential {
  const valid = (b: unknown, n: number) => b instanceof Uint8Array && b.length === n && b.some(Boolean);
  const uint = (value?: number) => Number.isSafeInteger(value) && value! > 0 && value! <= 0xffffffff;
  return c.state === 'active' && c.permissions === 15 && !c.keyRotation && !!c.logicalDeviceId &&
    (c.source === undefined || c.source === 'enrollment' || (c.source === 'wifiprov' && !!c.cloudContext)) &&
    uint(c.accessEpoch) && uint(c.credentialVersion) && valid(c.controllerId, 16) &&
    valid(c.deviceInstanceId, 16) && valid(c.controllerSecret, 32);
}

const ascii = new TextEncoder();
function requireFrame(ok: unknown): asserts ok {
  if (!ok) throw Error('NETWORK_MAINTENANCE_INVALID');
}

// The encrypted carrier handles one request/response at a time. The device's
// poll loop produces a separate result after each Begin or Proof. Only Collect
// can be repeated, and only when the device explicitly returns WouldBlock.
export async function exchangeProvisioningMode(
  admin: BleControllerCredential, target: ProvisioningBearer,
  prior: ProvisioningOperation | undefined, crypto: BleDirectCrypto,
  channel: (request: Uint8Array) => Promise<Uint8Array>,
  window: MaintenanceWindow, remember: (op: ProvisioningOperation) => void,
): Promise<ProvisioningSwitchResult> {
  requireFrame(eligibleAdmin(admin) && (target === 'ble' || target === 'softap'));
  if (prior) requireFrame(prior.target === target && prior.id.length === 16 && prior.id.some(Boolean) &&
    prior.origin.length === 32 && prior.origin.some(Boolean));
  const op = prior ? prior.id.slice() : crypto.random(16);
  const ticket = crypto.random(16);
  const begin = new Uint8Array(60), view = new DataView(begin.buffer);
  begin.set([1, 1, prior ? 2 : 1, target === 'ble' ? 0 : 1]);
  view.setUint32(4, admin.accessEpoch);
  view.setUint32(8, admin.credentialVersion);
  begin.set(admin.controllerId, 12);
  begin.set(op, 28);
  begin.set(ticket, 44);
  const send = async (body: Uint8Array) => {
    window.check();
    const result = await channel(body);
    window.check();
    requireFrame(result instanceof Uint8Array && result.length >= 2 && result[0] === 1);
    return result;
  };
  const waiting = (body: Uint8Array) => body.length === 2 && body[1] === 0x80;
  const collect = async () => {
    for (let i = 0; i < 32; i++) {
      const result = await send(Uint8Array.of(1, 3, ...ticket));
      if (!waiting(result)) return result;
      await new Promise(resolve => setTimeout(resolve, 80));
    }
    throw Error('NETWORK_MAINTENANCE_BUSY');
  };
  requireFrame(waiting(await send(begin)));
  const challenge = await collect();
  requireFrame(challenge.length === 82 && challenge[1] === 0x81);
  const nonce = challenge.slice(2, 18), digest = challenge.slice(18, 50);
  requireFrame(nonce.some(Boolean) && digest.some(Boolean));
  const mac = (purpose: 'challenge' | 'mutate' | 'query' | 'response') =>
    crypto.hmac(admin.controllerSecret, ascii.encode('blinker.provision-mode.' + purpose + '.v1'),
      admin.deviceInstanceId, begin, nonce, digest);
  const expected = await mac('challenge');
  try { requireFrame(constantTimeEqual(expected, challenge.subarray(50))); }
  finally { expected.fill(0); }
  const proof = await mac(prior ? 'query' : 'mutate');
  const payload = Uint8Array.of(1, 2, ...nonce, ...proof);
  proof.fill(0);
  try {
    window.check();
    // Persist before the only write-capable message. Any lost response can
    // then be reconciled with a new challenge and the original operation ID.
    if (!prior) remember({ target, id: op.slice(), origin: digest.slice() });
    requireFrame(waiting(await send(payload)));
  } finally { payload.fill(0); }
  const result = await collect();
  requireFrame(result.length === 117 && result[1] === 0x82 && result[3] === begin[3] &&
    constantTimeEqual(result.subarray(5, 21), op) &&
    constantTimeEqual(result.subarray(21, 53), prior?.origin ?? digest) &&
    constantTimeEqual(result.subarray(53, 85), digest));
  const binding = await mac('response');
  try {
    const tag = await crypto.hmac(binding, result.subarray(0, 85));
    try { requireFrame(constantTimeEqual(tag, result.subarray(85))); }
    finally { tag.fill(0); }
  } finally { binding.fill(0); }
  window.check();
  const states = ['unknown', 'accepted', 'pending', 'ready', 'unknown', 'rejected'] as const;
  requireFrame(result[2] >= 1 && result[2] <= 5 && (result[2] === 5 || result[4] === 0));
  return states[result[2]];
}
