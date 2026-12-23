import { observeWiFiProvLocal } from './wifiprov-local-diagnostic';
import type { WiFiProvLocalDiagnostic, WiFiProvLocalPhase } from './wifiprov-local-diagnostic';

const phases: WiFiProvLocalPhase[] = ['ble-permissions', 'softap-permissions', 'softap-manual-permissions',
  'softap-discovery', 'select', 'connect', 'wifi-scan'];
const codes = ['BLE_SCAN_BUSY', 'BLE_SCAN_PERMISSION', 'BLE_SCAN_THROTTLED', 'BLE_SCAN_CLOSE_FAILED',
  'WIFIPROV_OPERATION_CANCELLED', 'WIFIPROV_CLOSE_UNCONFIRMED', 'WIFIPROV_OWNER_NOT_CURRENT',
  'WIFIPROV_LOCAL_OWNER_MISMATCH', 'WIFIPROV_SESSION_FAILED', 'WIFIPROV_CONNECT_TIMEOUT',
  'WIFIPROV_CONNECT_FAILED', 'WIFIPROV_PERMISSION_REQUIRED', 'WIFIPROV_SERVICE_REQUIRED',
  'WIFIPROV_PERMISSION_TIMEOUT', 'WIFIPROV_LOCATION_PERMISSION_REQUIRED', 'WIFIPROV_OPERATION_BUSY',
  'SOFTAP_DISCOVERY_PERMISSION_REQUIRED', 'SOFTAP_DISCOVERY_LOCATION_DISABLED', 'SOFTAP_DISCOVERY_TIMEOUT',
  'SOFTAP_DISCOVERY_BUSY', 'SOFTAP_DISCOVERY_NOT_STARTED', 'SOFTAP_DISCOVERY_CANCELLED',
  'SOFTAP_DISCOVERY_SCAN_FAILED', 'SOFTAP_DISCOVERY_UNSUPPORTED',
  'WIFIPROV_SCOPE_QUARANTINED', 'WIFIPROV_CONNECT_LOST',
  'WIFIPROV_SCAN_FAILED', 'WIFIPROV_RPC_TIMEOUT', 'WIFIPROV_RPC_UNKNOWN', 'PROVISIONING_RESULT_UNKNOWN'] as const;

function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (reason: unknown) => void;
  return { promise: new Promise<T>((a, b) => { resolve = a; reject = b; }), resolve, reject };
}

describe('opt-in safe local WiFi provisioning diagnostics', () => {
  it.each(['WIFIPROV_PERMISSION_TIMEOUT', 'WIFIPROV_LOCATION_PERMISSION_REQUIRED'])(
    'allows a narrow permission reason without serializing the operator message (%s)', async code => {
      const events: WiFiProvLocalDiagnostic[] = [];
      const failure = Object.assign(Error('private permission detail'), { code });
      await expect(observeWiFiProvLocal('softap-permissions', () => Promise.reject(failure), event => events.push(event)))
        .rejects.toBe(failure);
      expect(events.at(-1)?.code).toBe(code);
      expect(JSON.stringify(events)).not.toContain('private permission detail');
    });
  it('distinguishes a scan RPC timeout without repeating the scan or recording private details', async () => {
    const events: WiFiProvLocalDiagnostic[] = [];
    const timeout = Object.assign(Error('private scan details'), { code: 'WIFIPROV_RPC_TIMEOUT' });
    const scan = vi.fn(() => Promise.reject(timeout));
    await expect(observeWiFiProvLocal('wifi-scan', scan, e => events.push(e), () => 0)).rejects.toBe(timeout);
    expect(scan).toHaveBeenCalledOnce();
    expect(events).toEqual([{ phase: 'wifi-scan', outcome: 'enter', elapsedMs: 0 },
      { phase: 'wifi-scan', outcome: 'failure', elapsedMs: 0, code: 'WIFIPROV_RPC_TIMEOUT' }]);
  });

  it.each(phases)('observes %s once, in order, preserving the result and exact rounded timing', async phase => {
    const events: WiFiProvLocalDiagnostic[] = [], order: string[] = [], result = { connected: true };
    const sink = vi.fn((event: WiFiProvLocalDiagnostic) => { events.push(event); order.push(event.outcome); });
    const work = vi.fn(async () => { order.push('work'); return result; });
    const clock = vi.fn().mockReturnValueOnce(10.25).mockReturnValueOnce(35.75);

    await expect(observeWiFiProvLocal(phase, work, sink, clock)).resolves.toBe(result);
    expect(order).toEqual(['enter', 'work', 'success']);
    expect(events).toEqual([{ phase, outcome: 'enter', elapsedMs: 0 }, { phase, outcome: 'success', elapsedMs: 26 }]);
    expect(work).toHaveBeenCalledExactlyOnceWith();
    expect(sink).toHaveBeenCalledTimes(2);
    expect(clock).toHaveBeenCalledTimes(2);
  });

  it.each(['sync', 'async'] as const)('preserves the original %s rejection and measures failure without retry', async mode => {
    const error = Object.assign(Error('private failure'), { code: 'WIFIPROV_SESSION_FAILED' });
    const events: WiFiProvLocalDiagnostic[] = [], order: string[] = [];
    const work = vi.fn((): Promise<never> => {
      order.push('work');
      if (mode === 'sync') throw error;
      return Promise.reject(error);
    });
    const clock = vi.fn().mockReturnValueOnce(100.25).mockReturnValueOnce(108.75);
    await expect(observeWiFiProvLocal('connect', work, event => {
      events.push(event); order.push(event.outcome);
    }, clock)).rejects.toBe(error);

    expect(order).toEqual(['enter', 'work', 'failure']);
    expect(events).toEqual([{ phase: 'connect', outcome: 'enter', elapsedMs: 0 },
      { phase: 'connect', outcome: 'failure', elapsedMs: 9, code: 'WIFIPROV_SESSION_FAILED' }]);
    expect(work).toHaveBeenCalledExactlyOnceWith();
    expect(clock).toHaveBeenCalledTimes(2);
  });

  it.each(['success', 'failure'] as const)('does not time out, retry or settle pending work before its %s', async outcome => {
    vi.useFakeTimers();
    try {
      const pending = deferred<object>(), result = {}, error = Error('original pending failure');
      const work = vi.fn(() => pending.promise), events: WiFiProvLocalDiagnostic[] = [];
      let settled = false;
      const observed = observeWiFiProvLocal('wifi-scan', work, event => events.push(event), () => 0)
        .then(value => { settled = true; return value; }, reason => { settled = true; throw reason; });
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(settled).toBe(false);
      expect(events).toEqual([{ phase: 'wifi-scan', outcome: 'enter', elapsedMs: 0 }]);
      expect(work).toHaveBeenCalledExactlyOnceWith();
      if (outcome === 'success') {
        pending.resolve(result);
        await expect(observed).resolves.toBe(result);
      } else {
        pending.reject(error);
        await expect(observed).rejects.toBe(error);
      }
      expect(events.map(event => event.outcome)).toEqual(['enter', outcome]);
      expect(work).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); }
  });

  it('uses performance.now only when diagnostics are enabled', async () => {
    const clock = vi.spyOn(performance, 'now').mockReturnValueOnce(40).mockReturnValueOnce(52.5);
    const events: WiFiProvLocalDiagnostic[] = [];
    try {
      await observeWiFiProvLocal('select', async () => undefined, event => events.push(event));
      expect(events.map(event => event.elapsedMs)).toEqual([0, 13]);
      expect(clock).toHaveBeenCalledTimes(2);
    } finally { clock.mockRestore(); }
  });

  it.each(['success', 'sync', 'async'] as const)('is default-off for %s, with no clock or error inspection', async mode => {
    const descriptor = vi.fn(() => { throw Error('private descriptor'); });
    const get = vi.fn(() => { throw Error('private getter'); });
    const error = new Proxy({}, { getOwnPropertyDescriptor: descriptor, get });
    const result = {}, injectedClock = vi.fn(() => { throw Error('private clock'); });
    const defaultClock = vi.spyOn(performance, 'now').mockImplementation(() => { throw Error('private default clock'); });
    try {
      for (const clock of [undefined, injectedClock]) {
        const work = vi.fn((): Promise<object> => {
          if (mode === 'sync') throw error;
          return mode === 'async' ? Promise.reject(error) : Promise.resolve(result);
        });
        const observed = observeWiFiProvLocal('connect', work, undefined, clock);
        if (mode === 'success') await expect(observed).resolves.toBe(result);
        else await expect(observed).rejects.toBe(error);
        expect(work).toHaveBeenCalledExactlyOnceWith();
      }
      expect(injectedClock).not.toHaveBeenCalled();
      expect(defaultClock).not.toHaveBeenCalled();
      expect(descriptor).not.toHaveBeenCalled();
      expect(get).not.toHaveBeenCalled();
    } finally { defaultClock.mockRestore(); }
  });

  it.each(['success', 'sync', 'async'] as const)('ignores a sink throwing on both events without changing %s', async mode => {
    const result = {}, error = Error('original error');
    const work = vi.fn((): Promise<object> => {
      if (mode === 'sync') throw error;
      return mode === 'async' ? Promise.reject(error) : Promise.resolve(result);
    });
    const sink = vi.fn((_event: WiFiProvLocalDiagnostic) => { throw Error('private diagnostic failure'); }), clock = vi.fn(() => 10);
    const observed = observeWiFiProvLocal('connect', work, sink, clock);
    if (mode === 'success') await expect(observed).resolves.toBe(result);
    else await expect(observed).rejects.toBe(error);
    expect(work).toHaveBeenCalledExactlyOnceWith();
    expect(sink).toHaveBeenCalledTimes(2);
    expect(clock).toHaveBeenCalledTimes(2);
    expect(sink.mock.calls.map(([event]) => event.outcome)).toEqual(['enter', mode === 'success' ? 'success' : 'failure']);
  });

  for (const mode of ['success', 'sync', 'async'] as const) {
    it.each(['start', 'end', 'both'] as const)(`isolates a throwing %s clock from ${mode}`, async failure => {
      const result = {}, error = Error('original error'), events: WiFiProvLocalDiagnostic[] = [];
      const work = vi.fn((): Promise<object> => {
        if (mode === 'sync') throw error;
        return mode === 'async' ? Promise.reject(error) : Promise.resolve(result);
      });
      let tick = 0;
      const clock = vi.fn(() => {
        tick++;
        if (failure === 'both' || (failure === 'start' ? tick === 1 : tick === 2)) throw Error('private clock');
        return 100;
      });
      const observed = observeWiFiProvLocal('connect', work, event => events.push(event), clock);
      if (mode === 'success') await expect(observed).resolves.toBe(result);
      else await expect(observed).rejects.toBe(error);
      expect(events).toEqual([{ phase: 'connect', outcome: 'enter', elapsedMs: 0 },
        { phase: 'connect', outcome: mode === 'success' ? 'success' : 'failure', elapsedMs: 0,
          ...(mode === 'success' ? {} : { code: 'OTHER' }) }]);
      expect(work).toHaveBeenCalledExactlyOnceWith();
      expect(clock).toHaveBeenCalledTimes(2);
    });
  }

  it.each([
    [10, 10.49, 0], [10, 10.5, 1], [10, 11.5, 2], [20, 10, 0],
    [NaN, 10, 0], [10, NaN, 0], [Infinity, 10, 0], [10, Infinity, 0], [-Infinity, 10, 0], [10, -Infinity, 0],
    [0, Number.MAX_VALUE, Number.MAX_SAFE_INTEGER], [-Number.MAX_VALUE, Number.MAX_VALUE, 0],
  ])('normalizes elapsed time from %s to %s as %s', async (start, end, expected) => {
    const events: WiFiProvLocalDiagnostic[] = [], clock = vi.fn().mockReturnValueOnce(start).mockReturnValueOnce(end);
    await observeWiFiProvLocal('wifi-scan', async () => undefined, event => events.push(event), clock);
    expect(events.map(event => event.elapsedMs)).toEqual([0, expected]);
    expect(events.every(event => Number.isSafeInteger(event.elapsedMs) && event.elapsedMs >= 0)).toBe(true);
  });

  it('does not coerce nonnumeric clock values', async () => {
    const coerce = vi.fn(() => { throw Error('private clock coercion'); });
    const clock = vi.fn(() => ({ valueOf: coerce, [Symbol.toPrimitive]: coerce }) as unknown as number);
    const events: WiFiProvLocalDiagnostic[] = [];
    await observeWiFiProvLocal('select', async () => undefined, event => events.push(event), clock);
    expect(events.map(event => event.elapsedMs)).toEqual([0, 0]);
    expect(coerce).not.toHaveBeenCalled();
  });

  for (const field of ['code', 'message'] as const) {
    it.each(codes)(`projects the exact own ${field} %s and nothing else`, async code => {
      const error = Object.defineProperty({}, field, { value: code }), events: WiFiProvLocalDiagnostic[] = [];
      await expect(observeWiFiProvLocal('connect', () => Promise.reject(error), event => events.push(event), () => 0))
        .rejects.toBe(error);
      expect(events).toEqual([{ phase: 'connect', outcome: 'enter', elapsedMs: 0 },
        { phase: 'connect', outcome: 'failure', elapsedMs: 0, code }]);
    });
  }

  it('prefers a known own code, otherwise falls back to an exact own message', async () => {
    for (const [code, expected] of [['BLE_SCAN_BUSY', 'BLE_SCAN_BUSY'], ['private code', 'WIFIPROV_CONNECT_FAILED']]) {
      const error = Object.assign(Error('WIFIPROV_CONNECT_FAILED'), { code }), events: WiFiProvLocalDiagnostic[] = [];
      await expect(observeWiFiProvLocal('connect', () => Promise.reject(error), event => events.push(event), () => 0))
        .rejects.toBe(error);
      expect(events.at(-1)?.code).toBe(expected);
    }
  });

  it.each([
    undefined, null, 'BLE_SCAN_BUSY', 17, Symbol('WIFIPROV_SESSION_FAILED'),
    { code: 'BLE_SCAN_BUSY_private' }, { code: 'BLE_SCAN_BUSY ' }, { message: 'ble_scan_busy' },
    Error('Error: WIFIPROV_CONNECT_FAILED'), Error('WIFIPROV_CONNECT_FAILED SSID=private'),
    { message: 'private WIFIPROV_CONNECT_FAILED' }, { code: 'WIFIPROV_CLOUD_RESPONSE_INVALID' },
    { cause: { code: 'BLE_SCAN_BUSY' }, response: { message: 'WIFIPROV_SESSION_FAILED' } },
    Object.create({ code: 'BLE_SCAN_BUSY', message: 'WIFIPROV_SESSION_FAILED' }),
    { code: new String('BLE_SCAN_BUSY'), message: ['WIFIPROV_SESSION_FAILED'] },
  ])('keeps unknown, inherited, nested, partial and non-object failures OTHER (%#)', async error => {
    const events: WiFiProvLocalDiagnostic[] = [];
    await expect(observeWiFiProvLocal('wifi-scan', () => Promise.reject(error), event => events.push(event), () => 0))
      .rejects.toBe(error);
    expect(events.at(-1)).toEqual({ phase: 'wifi-scan', outcome: 'failure', elapsedMs: 0, code: 'OTHER' });
  });

  it('does not invoke throwing error getters or coercion', async () => {
    const getter = vi.fn(() => { throw Error('private getter'); });
    const coerce = vi.fn(() => { throw Error('private coercion'); });
    const accessorError = {};
    for (const key of ['code', 'message', 'cause', 'response', 'toJSON']) Object.defineProperty(accessorError, key, { get: getter });
    const opaque = { toString: coerce, valueOf: coerce, [Symbol.toPrimitive]: coerce };
    for (const error of [accessorError, { code: opaque, message: opaque }]) {
      const events: WiFiProvLocalDiagnostic[] = [];
      await expect(observeWiFiProvLocal('select', () => Promise.reject(error), event => events.push(event), () => 0))
        .rejects.toBe(error);
      expect(events.at(-1)?.code).toBe('OTHER');
    }
    expect(getter).not.toHaveBeenCalled();
    expect(coerce).not.toHaveBeenCalled();
  });

  it('can use an own data message without invoking a code accessor', async () => {
    const getter = vi.fn(() => { throw Error('private getter'); });
    const error = Object.defineProperty(Error('WIFIPROV_SESSION_FAILED'), 'code', { get: getter });
    const events: WiFiProvLocalDiagnostic[] = [];
    await expect(observeWiFiProvLocal('connect', () => Promise.reject(error), event => events.push(event), () => 0))
      .rejects.toBe(error);
    expect(events.at(-1)?.code).toBe('WIFIPROV_SESSION_FAILED');
    expect(getter).not.toHaveBeenCalled();
  });

  it('isolates throwing descriptor traps and revoked proxies without replacing the original rejection', async () => {
    const descriptor = vi.fn<NonNullable<ProxyHandler<object>['getOwnPropertyDescriptor']>>(() => {
      throw Error('private proxy descriptor');
    });
    const get = vi.fn(() => { throw Error('private proxy get'); });
    const ownKeys = vi.fn(() => { throw Error('private proxy keys'); });
    const getPrototypeOf = vi.fn(() => { throw Error('private proxy prototype'); });
    const target = {};
    const hostile = new Proxy(target, { getOwnPropertyDescriptor: descriptor, get, ownKeys, getPrototypeOf });
    const revoked = Proxy.revocable({}, {}); revoked.revoke();
    for (const error of [hostile, revoked.proxy]) {
      const events: WiFiProvLocalDiagnostic[] = [];
      let caught: unknown;
      try { await observeWiFiProvLocal('connect', () => Promise.reject(error), event => events.push(event), () => 0); }
      catch (value) { caught = value; }
      expect(caught === error).toBe(true);
      expect(events.at(-1)).toEqual({ phase: 'connect', outcome: 'failure', elapsedMs: 0, code: 'OTHER' });
    }
    expect(descriptor.mock.calls.length).toBe(2);
    expect(descriptor.mock.calls.every(([value]) => value === target)).toBe(true);
    expect(descriptor.mock.calls.map(([, field]) => field)).toEqual(['code', 'message']);
    expect(get).not.toHaveBeenCalled();
    expect(ownKeys).not.toHaveBeenCalled();
    expect(getPrototypeOf).not.toHaveBeenCalled();
  });

  it('returns the original native promise with diagnostics enabled or disabled', async () => {
    const pending = deferred<object>(), events: WiFiProvLocalDiagnostic[] = [];
    const observed = observeWiFiProvLocal('connect', () => pending.promise, event => events.push(event), () => 0);
    expect(observed).toBe(pending.promise);
    expect(observeWiFiProvLocal('connect', () => pending.promise)).toBe(pending.promise);
    pending.resolve({}); await observed;
    expect(events.map(event => event.outcome)).toEqual(['enter', 'success']);
  });

  it.each([false, true])('never records work arguments, results or raw errors (known code: %s)', async known => {
    const secret = 'SSID=private-network PoP=private-pop password=private-password address=AA:BB:CC:DD:EE:FF';
    const toJSON = vi.fn(() => { throw Error('private serialization'); });
    const parameters = Object.freeze({ ssid: secret, pop: secret, password: secret, address: secret });
    const result = { ...parameters, toJSON }, error = Object.assign(Error(secret), parameters, {
      code: known ? 'WIFIPROV_RPC_UNKNOWN' : secret, status: 503, cause: { message: secret }, response: { data: secret }, toJSON,
    });
    const events: WiFiProvLocalDiagnostic[] = [], sink = (event: WiFiProvLocalDiagnostic) => events.push(event);
    const success = vi.fn(async () => { void parameters; return result; });
    const failure = vi.fn(async () => { void parameters; throw error; });
    await expect(observeWiFiProvLocal('connect', success, sink, () => 0)).resolves.toBe(result);
    await expect(observeWiFiProvLocal('wifi-scan', failure, sink, () => 0)).rejects.toBe(error);
    expect(events).toEqual([{ phase: 'connect', outcome: 'enter', elapsedMs: 0 },
      { phase: 'connect', outcome: 'success', elapsedMs: 0 }, { phase: 'wifi-scan', outcome: 'enter', elapsedMs: 0 },
      { phase: 'wifi-scan', outcome: 'failure', elapsedMs: 0, code: known ? 'WIFIPROV_RPC_UNKNOWN' : 'OTHER' }]);
    const json = JSON.stringify(events);
    for (const value of ['SSID', 'PoP', 'password', 'address', 'private-network', 'private-pop', 'AA:BB:CC:DD:EE:FF', secret])
      expect(json).not.toContain(value);
    expect(success).toHaveBeenCalledExactlyOnceWith();
    expect(failure).toHaveBeenCalledExactlyOnceWith();
    expect(toJSON).not.toHaveBeenCalled();
  });

  it('keeps timing and outcomes independent for overlapping observations', async () => {
    const first = deferred<object>(), result = {}, a: WiFiProvLocalDiagnostic[] = [], b: WiFiProvLocalDiagnostic[] = [];
    const clockA = vi.fn().mockReturnValueOnce(100).mockReturnValueOnce(250);
    const clockB = vi.fn().mockReturnValueOnce(1000).mockReturnValueOnce(1010);
    const pending = observeWiFiProvLocal('select', () => first.promise, event => a.push(event), clockA);
    await expect(observeWiFiProvLocal('wifi-scan', async () => result, event => b.push(event), clockB)).resolves.toBe(result);
    expect(a).toEqual([{ phase: 'select', outcome: 'enter', elapsedMs: 0 }]);
    first.resolve(result);
    await expect(pending).resolves.toBe(result);
    expect(a.at(-1)).toEqual({ phase: 'select', outcome: 'success', elapsedMs: 150 });
    expect(b.at(-1)).toEqual({ phase: 'wifi-scan', outcome: 'success', elapsedMs: 10 });
  });
});
