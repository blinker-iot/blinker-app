import { CapacitorHttp } from '@capacitor/core';
import { base64UrlDecode, base64UrlEncode } from '../../core/device-v2/base64url';
import { esp8266LabEnabled } from '../esp8266-lab';

const endpoint = 'http://192.168.4.1/blinker/esp8266/v1';
const text = new TextEncoder();
const header = base64UrlEncode(text.encode('{"alg":"dir","enc":"A256GCM","typ":"blinker-esp8266-v1"}'));
const aad = text.encode(header);

export type SetupOutcome = 'disabled' | 'invalid' | 'unverified' | 'unknown' | 'received';

function random(n: number): Uint8Array<ArrayBuffer> {
  const data = crypto.getRandomValues(new Uint8Array(n));
  if (!data.some(Boolean)) throw new Error('entropy');
  return data;
}

async function seal(key: CryptoKey, message: Uint8Array<ArrayBuffer>): Promise<string> {
  const iv = random(12);
  const sealed = new Uint8Array(await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: aad, tagLength: 128 }, key, message,
  ));
  return [header, '', base64UrlEncode(iv), base64UrlEncode(sealed.subarray(0, -16)),
    base64UrlEncode(sealed.subarray(-16))].join('.');
}

type SetupPort = Pick<typeof CapacitorHttp, 'request'> & { enabled: () => boolean };

type WaitForStep = <T>(step: Promise<T>) => Promise<T>;

async function exchange(
  port: SetupPort, key: CryptoKey, body: string, type: number, phone: Uint8Array, wait: WaitForStep,
): Promise<Uint8Array> {
  const reply = await wait(port.request({
    url: endpoint, method: 'POST', data: body, responseType: 'text',
    headers: { 'Content-Type': 'application/jose', 'Cache-Control': 'no-store' },
    disableRedirects: true, connectTimeout: 3500, readTimeout: 3500,
  }));
  if (reply.status !== 200 || reply.url !== endpoint || typeof reply.data !== 'string' ||
      reply.data.length > 280) throw new Error('response');
  const parts = reply.data.split('.');
  if (parts.length !== 5 || parts[0] !== header || parts[1] !== '') throw new Error('header');
  const encrypted = new Uint8Array(49);
  encrypted.set(base64UrlDecode(parts[3], 33));
  encrypted.set(base64UrlDecode(parts[4], 16), 33);
  const message = new Uint8Array(await wait(crypto.subtle.decrypt({
    name: 'AES-GCM', iv: base64UrlDecode(parts[2], 12).slice(), additionalData: aad, tagLength: 128,
  }, key, encrypted)));
  try {
    if (message[0] !== type || !phone.every((b, i) => b === message[1 + i]) ||
        !message.subarray(17).some(Boolean)) throw new Error('binding');
    return message.slice(17);
  } finally {
    message.fill(0);
  }
}

// Exact Android prov-config CmdSetConfig subset validated by InitialCloudWifiConfigWire.
// Keep SSID and passphrase whitespace. The experimental profile only admits WPA2.
function encodeSet(ssid: string, password: string): Uint8Array<ArrayBuffer> {
  const name = text.encode(ssid);
  if (name.length === 0 || name.length > 32 || name.includes(0) ||
      new TextDecoder('utf-8', { ignoreBOM: true }).decode(name) !== ssid ||
      !/^[\x20-\x7e]{8,63}$/.test(password)) throw new Error('input');
  const frame = new Uint8Array(17 + 8 + name.length + password.length);
  frame[0] = 3;
  frame.set([8, 2, 0x62, frame.length - 21, 10, name.length], 17);
  frame.set(name, 23);
  frame.set([18, password.length], 23 + name.length);
  for (let i = 0; i < password.length; i++) frame[25 + name.length + i] = password.charCodeAt(i);
  return frame;
}

// The native entry point owns the build and Android checks. The protocol
// below has no default transport, so offline tests can supply a local peer.
export function sendEsp8266Setup(
  setupCode: string, ssid: string, password: string, stillHere: () => boolean, signal?: AbortSignal,
): Promise<SetupOutcome> {
  return exchangeEsp8266Setup({
    enabled: esp8266LabEnabled,
    request: options => CapacitorHttp.request(options),
  }, setupCode, ssid, password, stillHere, signal);
}

export async function exchangeEsp8266Setup(
  port: SetupPort,
  setupCode: string, ssid: string, password: string, stillHere: () => boolean, signal?: AbortSignal,
): Promise<SetupOutcome> {
  if (!port.enabled() || !stillHere() || signal?.aborted || !globalThis.crypto?.subtle) return 'disabled';
  let raw: Uint8Array<ArrayBuffer> | undefined;
  let frame: Uint8Array<ArrayBuffer> | undefined;
  let failure: SetupOutcome = 'invalid';
  const started = performance.now();
  // Android connect/read timeouts do not guarantee a bridge callback. End the
  // wait even on pause or a wedged bridge, without claiming a sent POST was cancelled.
  const budgetMs = 15000;
  let stop!: () => void;
  const stopped = new Promise<never>((_, reject) => { stop = () => reject(new Error('interrupted')); });
  const deadline = setTimeout(stop, budgetMs);
  signal?.addEventListener('abort', stop, { once: true });
  const wait: WaitForStep = step => Promise.race([step, stopped]);
  const allowed = () => !signal?.aborted && port.enabled() && stillHere() && performance.now() - started < budgetMs;
  try {
    if (setupCode.length !== 43 || setupCode === password) return 'invalid';
    frame = encodeSet(ssid, password);
    raw = base64UrlDecode(setupCode, 32) as Uint8Array<ArrayBuffer>;
    setupCode = password = ssid = '';
    failure = 'unverified';
    const key = await wait(crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']));
    raw.fill(0);
    const hello = random(17);
    hello[0] = 1;
    const phone = hello.subarray(1);
    const proof = await wait(seal(key, hello));
    if (!allowed()) return 'unverified';
    const challenge = await exchange(port, key, proof, 2, phone, wait);
    if (!allowed()) return 'unverified';
    frame.set(challenge, 1);
    const request = await wait(seal(key, frame));
    frame.fill(0);
    if (!allowed()) return 'unverified';
    // Deliberately no retry. A lost response may mean the AP has already closed.
    failure = 'unknown';
    const ack = await exchange(port, key, request, 4, phone, wait);
    return allowed() && challenge.every((b, i) => b === ack[i]) ? 'received' : 'unknown';
  } catch {
    return failure;
  } finally {
    clearTimeout(deadline);
    signal?.removeEventListener('abort', stop);
    frame?.fill(0);
    raw?.fill(0);
  }
}
