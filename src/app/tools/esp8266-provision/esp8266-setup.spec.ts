import { createCipheriv, createDecipheriv, webcrypto } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { exchangeEsp8266Setup, sendEsp8266Setup as nativeSetup } from './esp8266-setup';

const { enabled, http } = vi.hoisted(() => ({ enabled: vi.fn(), http: vi.fn() }));
vi.mock('@capacitor/core', () => ({
  Capacitor: { isNativePlatform: enabled, getPlatform: () => 'android' },
  CapacitorHttp: { request: http },
}));

const sendEsp8266Setup = (...args: Parameters<typeof nativeSetup>) =>
  exchangeEsp8266Setup({ request: http, enabled }, ...args);

const key = Buffer.from(Array.from({ length: 32 }, (_, i) => i + 1));
const code = key.toString('base64url');
const endpoint = 'http://192.168.4.1/blinker/esp8266/v1';
const aad = Buffer.from('{"alg":"dir","enc":"A256GCM","typ":"blinker-esp8266-v1"}').toString('base64url');
const ssid = ' 0123456789abcdef0123456789abcd ';
const password = ' 0123456789abcdef0123456789abcdef0123456789abcdef0123456789abc ';
const challenge = Buffer.alloc(16, 121);
const stay = () => true;
let phone: Buffer;

function decode(data: string) {
  const segments = data.split('.');
  expect(segments.slice(0, 2)).toEqual([aad, '']);
  const [iv, cipher, tag] = segments.slice(2).map(value => Buffer.from(value, 'base64url'));
  const dec = createDecipheriv('aes-256-gcm', key, iv);
  dec.setAAD(Buffer.from(aad));
  dec.setAuthTag(tag);
  return Buffer.concat([dec.update(cipher), dec.final()]);
}

function reply(kind: number, client: Buffer, board = challenge) {
  const iv = Buffer.alloc(12, kind);
  const enc = createCipheriv('aes-256-gcm', key, iv);
  enc.setAAD(Buffer.from(aad));
  const cipher = Buffer.concat([enc.update(Buffer.concat([Buffer.of(kind), client, board])), enc.final()]);
  return { status: 200, url: endpoint, data: [aad, '', iv.toString('base64url'),
    cipher.toString('base64url'), enc.getAuthTag().toString('base64url')].join('.') };
}

function hello({ data }: { data: string }) {
  const first = decode(data);
  expect(first.length).toEqual(17);
  expect(first[0]).toEqual(1);
  phone = first.subarray(1);
  return reply(2, phone);
}

describe('ESP8266 setup only on lab Android', () => {
  beforeEach(() => {
    vi.stubGlobal('crypto', webcrypto);
    enabled.mockReturnValue(true);
  });
  afterEach(() => { vi.restoreAllMocks(); vi.resetAllMocks(); vi.unstubAllGlobals(); });

  it('transports only compact JWE and preserves exact Android SetConfig bytes', async () => {
    http.mockImplementationOnce(hello).mockImplementationOnce(() => reply(4, phone));
    expect(await sendEsp8266Setup(code, ssid, password, stay)).toBe('received');
    expect(http).toHaveBeenCalledTimes(2);
    for (const [call] of http.mock.calls) {
      expect(call).toMatchObject({ url: endpoint, disableRedirects: true, method: 'POST',
        headers: { 'Content-Type': 'application/jose' } });
      for (const value of [code, password, ssid]) expect(JSON.stringify(call)).not.toContain(value);
    }
    expect(decode(http.mock.calls[1][0].data)).toEqual(Buffer.concat([
      Buffer.of(3), challenge, Buffer.of(8, 2, 98, 99, 10, 32), Buffer.from(ssid),
      Buffer.of(18, 63), Buffer.from(password),
    ]));
  });

  it('preserves the real native gate on default builds', async () => {
    expect(await nativeSetup(code, ssid, password, stay)).toBe('disabled');
    expect(http).not.toHaveBeenCalled();
  });

  it('keeps unsupported builds and background pages off the network', async () => {
    enabled.mockReturnValue(false);
    expect(await sendEsp8266Setup(code, ssid, password, stay)).toBe('disabled');
    enabled.mockReturnValue(true);
    expect(await sendEsp8266Setup(code, ssid, password, () => false)).toBe('disabled');
    expect(http).not.toHaveBeenCalled();
  });

  it.each([
    ['', ssid, password], ['A'.repeat(43), ssid, password], [code, 'no\0ssid', password],
    [code, '中'.repeat(11), password], [code, 'a', ''], [code, 'a', 'badpass'],
    [code, 'a', 'a'.repeat(64)], [code, 'a', '12345678\n'], [code, 'a', code],
  ])('refuses malformed inputs before transport %#', async (badCode, name, pass) => {
    expect(await sendEsp8266Setup(badCode, name, pass, stay)).toBe('invalid');
    expect(http).not.toHaveBeenCalled();
  });

  it.each(['tag', 'url', 'binding', 'status', 'phase', 'leave', 'lost'])(
    'never sends the candidate after failed board proof or navigation (%s)', async fault => {
      let active = true;
      http.mockImplementationOnce(call => {
        const response = hello(call);
        if (fault === 'lost') throw new Error();
        if (fault === 'leave') active = false;
        if (fault === 'url') response.url = 'http://other.invalid';
        if (fault === 'tag') response.data = response.data.slice(0, -3) + '!!!';
        if (fault === 'status') response.status = 302;
        if (fault === 'phase') return reply(4, phone);
        if (fault === 'binding') return reply(2, Buffer.alloc(16, 1));
        return response;
      });
      expect(await sendEsp8266Setup(code, ssid, password, () => active)).toBe('unverified');
      expect(http).toHaveBeenCalledTimes(1);
    });

  it.each(['hello', 'set'])('fences late %s responses without re-sending', async phase => {
    let now = 100;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    http.mockImplementationOnce(call => {
      const response = hello(call);
      if (phase === 'hello') now += 15000;
      return response;
    }).mockImplementationOnce(() => {
      now += 15000;
      return reply(4, phone);
    });
    expect(await sendEsp8266Setup(code, ssid, password, stay)).toBe(phase === 'hello' ? 'unverified' : 'unknown');
    expect(http).toHaveBeenCalledTimes(phase === 'hello' ? 1 : 2);
  });

  it.each(['hello', 'set'])('bounds a missing native %s callback, including a late valid reply', async phase => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      let dispatch!: () => void;
      let release!: () => void;
      const requested = new Promise<void>(resolve => { dispatch = resolve; });
      if (phase === 'set') http.mockImplementationOnce(hello);
      http.mockImplementationOnce(call => new Promise(resolve => {
        const response = phase === 'hello' ? hello(call) : reply(4, phone);
        release = () => resolve(response);
        dispatch();
      }));
      let outcome: string | undefined;
      const pending = sendEsp8266Setup(code, ssid, password, stay).then(value => { outcome = value; });
      await requested;
      await vi.advanceTimersByTimeAsync(15000);
      const onDeadline = outcome;
      release();
      await pending;
      expect(onDeadline).toBe(phase === 'hello' ? 'unverified' : 'unknown');
      expect(outcome).toBe(onDeadline);
      expect(http).toHaveBeenCalledTimes(phase === 'hello' ? 1 : 2);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('ignores a valid acknowledgement from a page the user left', async () => {
    let visible = true;
    http.mockImplementationOnce(hello).mockImplementationOnce(() => {
      visible = false;
      return reply(4, phone);
    });
    expect(await sendEsp8266Setup(code, ssid, password, () => visible)).toBe('unknown');
    expect(http).toHaveBeenCalledTimes(2);
  });

  it.each(['lost', 'foreign', 'wrongPhase'])('retains uncertainty after SET %s without retry', async fault => {
    http.mockImplementationOnce(hello).mockImplementationOnce(() => {
      if (fault === 'lost') throw new Error();
      return fault === 'foreign' ? reply(4, phone, Buffer.alloc(16, 111)) : reply(2, phone);
    });
    expect(await sendEsp8266Setup(code, ssid, password, stay)).toBe('unknown');
    expect(http).toHaveBeenCalledTimes(2);
  });
});
