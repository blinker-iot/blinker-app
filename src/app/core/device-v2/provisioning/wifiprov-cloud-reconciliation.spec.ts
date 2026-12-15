import { base64UrlEncode } from '../ble-direct/wire';
import type { WiFiProvCloudReadResult } from '../../model/response.model';
import { WiFiProvCloudObservation, WiFiProvCloudReconciliation, WiFiProvCloudReadPorts } from './wifiprov-cloud-reconciliation';
import type { WiFiProvCloudDiagnostic } from './wifiprov-cloud-reconciliation';
import { allocationContext } from './wifiprov-allocation';

const identity = { logicalDeviceId: 'device_11111111-1111-4111-8111-111111111111', credentialVersion: 1,
  locator: 'AQEBAQEBAQEBAQEBAQEBAQ' };
const instance = new Uint8Array(16).fill(1);
function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (reason: unknown) => void;
  return { promise: new Promise<T>((a, b) => { resolve = a; reject = b; }), resolve, reject };
}
const turn = async () => { for (let n = 0; n < 20; n++) await Promise.resolve(); };
function online(): WiFiProvCloudReadResult {
  return { device: { ...identity, state: 'active', cloudEnabled: true }, observation: {
    kind: 'online', observedAt: 1400, deviceInstanceId: base64UrlEncode(instance), issuedAt: 1100, stateUpdatedAt: 1200,
  } };
}
function fixture() {
  const controller = new AbortController(), calls: string[] = [];
  const ports: WiFiProvCloudReadPorts = {
    signal: controller.signal, assertCurrent: vi.fn(),
    closeLocal: vi.fn(async () => { calls.push('real-death'); }),
    assertCloud: vi.fn(async () => { calls.push('cloud-boundary'); }),
    read: vi.fn(async () => { calls.push('owner-read'); return online(); }),
  };
  const reader = new WiFiProvCloudReconciliation({ identity, deviceInstanceId: instance, attemptedAt: 1000 });
  return { reader, ports, controller, calls };
}

describe('UNKNOWN WiFi read-only coordination', () => {
  it('requires matching real close before Cloud checks and one explicit owner read, leaving UNKNOWN intact', async () => {
    const f = fixture(); expect(f.ports.read).not.toHaveBeenCalled();
    await expect(f.reader.read(f.ports)).resolves.toBe('online');
    expect(f.calls).toEqual(['real-death', 'cloud-boundary', 'owner-read']);
    expect(f.ports.read).toHaveBeenCalledExactlyOnceWith(instance, identity, f.controller.signal);
    expect(f.reader.localReceipt).toBe('unknown');
  });

  it('no ready observation or time can bypass a pending death, and cancellation cannot continue it', async () => {
    const f = fixture(), close = deferred<void>(); vi.mocked(f.ports.closeLocal).mockReturnValue(close.promise);
    const work = f.reader.read(f.ports); await turn();
    expect(f.ports.assertCloud).not.toHaveBeenCalled(); expect(f.ports.read).not.toHaveBeenCalled();
    f.controller.abort(); await expect(work).rejects.toMatchObject({ code: 'WIFIPROV_OPERATION_CANCELLED' });
    close.resolve(); await turn(); expect(f.ports.read).not.toHaveBeenCalled();
  });

  it.each(['closeLocal', 'assertCloud'] as const)('stops on %s failure without a query or retry', async failure => {
    const f = fixture(); vi.mocked(f.ports[failure]).mockRejectedValue(Error('unconfirmed'));
    await expect(f.reader.read(f.ports)).rejects.toThrow('unconfirmed');
    expect(f.ports.read).not.toHaveBeenCalled(); expect(f.ports.closeLocal).toHaveBeenCalledOnce();
  });

  it('rejects overlap rather than queuing or starting another read', async () => {
    const f = fixture(), result = deferred<WiFiProvCloudReadResult>(); vi.mocked(f.ports.read).mockReturnValue(result.promise);
    const first = f.reader.read(f.ports); await turn();
    await expect(f.reader.read(f.ports)).rejects.toMatchObject({ code: 'WIFIPROV_OPERATION_BUSY' });
    result.resolve(online()); await first; expect(f.ports.read).toHaveBeenCalledOnce();
  });

  it('cancels an in-flight query and discards a late result without another query', async () => {
    const f = fixture(), result = deferred<WiFiProvCloudReadResult>(); vi.mocked(f.ports.read).mockReturnValue(result.promise);
    const work = f.reader.read(f.ports); await turn(); f.controller.abort();
    await expect(work).rejects.toMatchObject({ code: 'WIFIPROV_OPERATION_CANCELLED' });
    result.resolve(online()); await turn(); expect(f.ports.read).toHaveBeenCalledOnce(); expect(f.reader.localReceipt).toBe('unknown');
  });

  it('rechecks account/generation after HTTP and refuses its old result', async () => {
    const f = fixture(), result = deferred<WiFiProvCloudReadResult>(); vi.mocked(f.ports.read).mockReturnValue(result.promise);
    const work = f.reader.read(f.ports); await turn();
    vi.mocked(f.ports.assertCurrent).mockImplementation(() => { throw Error('account changed'); });
    result.resolve(online()); await expect(work).rejects.toThrow('account changed');
  });

  it.each(['identity', 'instance'] as const)('rejects a different %s instead of treating it as this attempt', async mismatch => {
    const f = fixture(), response = online();
    if (mismatch === 'identity') response.device.credentialVersion = 2;
    else response.observation.deviceInstanceId = base64UrlEncode(new Uint8Array(16).fill(2));
    vi.mocked(f.ports.read).mockResolvedValue(response);
    await expect(f.reader.read(f.ports)).rejects.toMatchObject({ code: mismatch === 'identity'
      ? 'WIFIPROV_KEY_CONTEXT_CHANGED' : 'WIFIPROV_DEVICE_CONTEXT_CHANGED' });
  });

  it.each(['unconfirmed', 'unavailable'] as const)('keeps %s separate from confirmed online', async kind => {
    const f = fixture(), response = online(); response.observation = {
      kind, observedAt: 1400, deviceInstanceId: null, issuedAt: null, stateUpdatedAt: null,
    };
    vi.mocked(f.ports.read).mockResolvedValue(response);
    await expect(f.reader.read(f.ports)).resolves.toBe(kind); expect(f.reader.localReceipt).toBe('unknown');
  });

  it('a session older than the WiFi call cannot confirm this attempt even with a fresh State', async () => {
    const f = fixture(), response = online(); response.observation.issuedAt = 999;
    vi.mocked(f.ports.read).mockResolvedValue(response);
    await expect(f.reader.read(f.ports)).resolves.toBe('unconfirmed');
  });

  it('copies the public identity/instance checkpoint before asynchronous reads', async () => {
    const key = { ...identity }, bytes = instance.slice(), f = fixture();
    const reader = new WiFiProvCloudReconciliation({ identity: key, deviceInstanceId: bytes, attemptedAt: 1000 });
    key.credentialVersion = 2; bytes.fill(2);
    await expect(reader.read(f.ports)).resolves.toBe('online');
    expect(f.ports.read).toHaveBeenCalledWith(instance, identity, f.controller.signal);
  });
});

describe('opt-in safe Cloud observation diagnostics', () => {
  const phases = ['closeLocal', 'assertCloud', 'read'] as const;
  function diagnosed() {
    const f = fixture(), events: WiFiProvCloudDiagnostic[] = [];
    f.ports.diagnostic = event => { events.push(event); };
    return { ...f, events };
  }
  const sequence = (events: WiFiProvCloudDiagnostic[]) => events.map(event => `${event.phase}:${event.outcome}`);

  it('interleaves enter/success with exactly the existing ports and measures each stage', async () => {
    const f = diagnosed(), order: string[] = [];
    f.ports.diagnostic = event => { f.events.push(event); order.push(`${event.phase}:${event.outcome}`); };
    vi.mocked(f.ports.closeLocal).mockImplementation(async () => { order.push('close'); });
    vi.mocked(f.ports.assertCloud).mockImplementation(async () => { order.push('assert'); });
    vi.mocked(f.ports.read).mockImplementation(async () => { order.push('query'); return online(); });
    const clock = vi.spyOn(performance, 'now');
    [10, 35, 40, 80, 100, 190].forEach(now => clock.mockReturnValueOnce(now));
    try {
      await expect(f.reader.read(f.ports)).resolves.toBe('online');
      expect(order).toEqual(['closeLocal:enter', 'close', 'closeLocal:success',
        'assertCloud:enter', 'assert', 'assertCloud:success', 'read:enter', 'query', 'read:success']);
      expect(f.events.map(event => event.elapsedMs)).toEqual([0, 25, 0, 40, 0, 90]);
      expect(f.events.at(-1)).toEqual({ phase: 'read', outcome: 'success', elapsedMs: 90, result: 'online' });
      expect(f.ports.read).toHaveBeenCalledExactlyOnceWith(instance, identity, f.controller.signal);
      expect(f.reader.localReceipt).toBe('unknown');
    } finally { clock.mockRestore(); }
  });

  it.each(phases)('preserves the original %s exception, stops subsequent ports and never retries', async phase => {
    const f = diagnosed(), error = Object.assign(Error('private upstream detail'), {
      code: 'WIFIPROV_CLOUD_BOUNDARY_BUSY', status: 409,
    });
    vi.mocked(f.ports[phase]).mockRejectedValueOnce(error);
    await expect(f.reader.read(f.ports)).rejects.toBe(error);
    const index = phases.indexOf(phase);
    expect(sequence(f.events)).toEqual(phases.slice(0, index).flatMap(value => [`${value}:enter`, `${value}:success`])
      .concat(`${phase}:enter`, `${phase}:failure`));
    expect(f.events.at(-1)).toEqual({ phase, outcome: 'failure', elapsedMs: expect.any(Number),
      code: 'WIFIPROV_CLOUD_BOUNDARY_BUSY', status: 409 });
    for (const [n, port] of phases.entries()) expect(f.ports[port]).toHaveBeenCalledTimes(n <= index ? 1 : 0);
    expect(f.reader.localReceipt).toBe('unknown');
    // Failure must also release only the JS overlap guard for another explicit action.
    await expect(f.reader.read(f.ports)).resolves.toBe('online');
  });

  it.each(['online', 'unconfirmed', 'unavailable', 'stale-session'] as const)
    ('retains the original %s result semantics without claiming Local Apply success', async kind => {
      const f = diagnosed(), response = online();
      if (kind === 'stale-session') response.observation.issuedAt = 999;
      else response.observation.kind = kind;
      vi.mocked(f.ports.read).mockResolvedValue(response);
      const result = kind === 'stale-session' ? 'unconfirmed' : kind;
      await expect(f.reader.read(f.ports)).resolves.toBe(result);
      expect(f.events.at(-1)).toEqual({ phase: 'read', outcome: 'success', elapsedMs: expect.any(Number), result });
      expect(f.reader.localReceipt).toBe('unknown');
    });

  it.each(['identity', 'instance'] as const)('does not diagnose read success before the %s fence', async mismatch => {
    const f = diagnosed(), response = online();
    if (mismatch === 'identity') response.device.credentialVersion++;
    else response.observation.deviceInstanceId = base64UrlEncode(new Uint8Array(16).fill(2));
    vi.mocked(f.ports.read).mockResolvedValue(response);
    const code = mismatch === 'identity' ? 'WIFIPROV_KEY_CONTEXT_CHANGED' : 'WIFIPROV_DEVICE_CONTEXT_CHANGED';
    await expect(f.reader.read(f.ports)).rejects.toMatchObject({ code });
    expect(f.events.at(-1)).toMatchObject({ phase: 'read', outcome: 'failure', code });
    expect(f.events.some(event => event.result !== undefined)).toBe(false);
  });

  it.each(phases)('cancels pending %s and never emits late completion into a newer observation', async phase => {
    const f = diagnosed(), pending = deferred<WiFiProvCloudReadResult>();
    if (phase === 'read') vi.mocked(f.ports.read).mockReturnValueOnce(pending.promise);
    else vi.mocked(f.ports[phase]).mockReturnValueOnce(pending.promise.then(() => undefined));
    const work = f.reader.read(f.ports); await turn(); f.controller.abort();
    await expect(work).rejects.toMatchObject({ code: 'WIFIPROV_OPERATION_CANCELLED' });
    expect(f.events.at(-1)).toMatchObject({ phase, outcome: 'failure', code: 'WIFIPROV_OPERATION_CANCELLED' });
    expect(f.events.some(event => event.result !== undefined)).toBe(false);
    expect(f.ports.read).toHaveBeenCalledTimes(phase === 'read' ? 1 : 0);
    const fresh: WiFiProvCloudDiagnostic[] = [];
    await expect(f.reader.read({ ...f.ports, signal: new AbortController().signal,
      diagnostic: event => { fresh.push(event); } })).resolves.toBe('online');
    const before = JSON.stringify([f.events, fresh]);
    pending.resolve(online()); await turn();
    expect(JSON.stringify([f.events, fresh])).toBe(before);
    expect(fresh.at(-1)).toMatchObject({ phase: 'read', outcome: 'success', result: 'online' });
    expect(f.reader.localReceipt).toBe('unknown');
  });

  it('handles a late rejected read after cancellation without extra diagnostic events', async () => {
    const f = diagnosed(), pending = deferred<WiFiProvCloudReadResult>();
    vi.mocked(f.ports.read).mockReturnValueOnce(pending.promise);
    const work = f.reader.read(f.ports); await turn(); f.controller.abort();
    await expect(work).rejects.toMatchObject({ code: 'WIFIPROV_OPERATION_CANCELLED' });
    const before = JSON.stringify(f.events);
    pending.reject(Error('private late failure')); await turn();
    expect(JSON.stringify(f.events)).toBe(before);
  });

  it.each(phases)('rejects the old context after pending %s without diagnosing success or continuing', async phase => {
    const f = diagnosed(), pending = deferred<WiFiProvCloudReadResult>(), stale = Error('private account context');
    if (phase === 'read') vi.mocked(f.ports.read).mockReturnValueOnce(pending.promise);
    else vi.mocked(f.ports[phase]).mockReturnValueOnce(pending.promise.then(() => undefined));
    const work = f.reader.read(f.ports); await turn();
    vi.mocked(f.ports.assertCurrent).mockImplementation(() => { throw stale; });
    pending.resolve(online()); await expect(work).rejects.toBe(stale);
    expect(f.events.at(-1)).toMatchObject({ phase, outcome: 'failure', code: 'OTHER' });
    expect(f.events.some(event => event.phase === phase && event.outcome === 'success')).toBe(false);
    expect(f.events.some(event => event.result !== undefined)).toBe(false);
    expect(f.ports.read).toHaveBeenCalledTimes(phase === 'read' ? 1 : 0);
  });

  it('does not disturb an in-flight observation when overlap is rejected', async () => {
    const f = diagnosed(), pending = deferred<WiFiProvCloudReadResult>(), second = vi.fn();
    vi.mocked(f.ports.read).mockReturnValueOnce(pending.promise);
    const work = f.reader.read(f.ports); await turn();
    await expect(f.reader.read({ ...f.ports, diagnostic: second })).rejects.toMatchObject({ code: 'WIFIPROV_OPERATION_BUSY' });
    expect(second).not.toHaveBeenCalled();
    pending.resolve(online()); await expect(work).resolves.toBe('online');
    expect(sequence(f.events)).toEqual(phases.flatMap(phase => [`${phase}:enter`, `${phase}:success`]));
  });

  it.each([false, true])('projects only exact code/status allowlists, never sensitive fixtures (known code: %s)', async known => {
    const f = diagnosed(), privateText = 'SSID=fixture-wifi password=fixture-pass key=fixture-key token=fixture-token https://fixture-host.invalid';
    const error = Object.assign(Error(privateText), { code: known ? 'WIFIPROV_CLOUD_RESPONSE_INVALID' : privateText,
      status: known ? 503 : 599, deviceInstanceId: base64UrlEncode(instance), identity,
      ssid: privateText, key: privateText, token: privateText, url: privateText,
      cause: { message: privateText }, response: { data: privateText }, toJSON: () => privateText });
    vi.mocked(f.ports.read).mockRejectedValueOnce(error);
    await expect(f.reader.read(f.ports)).rejects.toBe(error);
    expect(f.events.at(-1)).toEqual({ phase: 'read', outcome: 'failure', elapsedMs: expect.any(Number),
      code: known ? 'WIFIPROV_CLOUD_RESPONSE_INVALID' : 'OTHER', ...(known ? { status: 503 } : {}) });
    const json = JSON.stringify(f.events);
    for (const secret of [privateText, base64UrlEncode(instance), identity.logicalDeviceId, identity.locator,
      'fixture-wifi', 'fixture-pass', 'fixture-key', 'fixture-token', 'fixture-host.invalid']) expect(json).not.toContain(secret);
  });

  it('does not invoke getters/coercion or inspect messages, inherited codes or nested statuses', async () => {
    const f = diagnosed(), getter = vi.fn(() => { throw Error('private getter'); });
    const error = Object.create({ code: 'WIFIPROV_CLOUD_BOUNDARY_BUSY', status: 409 });
    for (const key of ['message', 'cause', 'response', 'code', 'status', 'toJSON']) Object.defineProperty(error, key, { get: getter });
    vi.mocked(f.ports.read).mockRejectedValueOnce(error);
    await expect(f.reader.read(f.ports)).rejects.toBe(error);
    expect(getter).not.toHaveBeenCalled();
    expect(f.events.at(-1)).toEqual({ phase: 'read', outcome: 'failure', elapsedMs: expect.any(Number), code: 'OTHER' });
  });

  it.each([
    { code: 'WIFIPROV_CLOUD_RESPONSE_INVALID_private', status: '503' },
    { code: { toString: () => 'WIFIPROV_CLOUD_RESPONSE_INVALID' }, status: 200 },
    Object.create({ code: 'WIFIPROV_CLOUD_RESPONSE_INVALID', status: 503 }),
    { response: { status: 503 }, message: 'WIFIPROV_CLOUD_RESPONSE_INVALID', status: NaN },
  ])('does not widen allowlists through prefixes, messages, prototypes or coercion (%#)', async error => {
    const f = diagnosed(); vi.mocked(f.ports.read).mockRejectedValueOnce(error);
    await expect(f.reader.read(f.ports)).rejects.toBe(error);
    expect(f.events.at(-1)).toEqual({ phase: 'read', outcome: 'failure', elapsedMs: expect.any(Number), code: 'OTHER' });
  });

  it('keeps hostile descriptors and non-object failures from replacing the original exception', async () => {
    const descriptor = vi.fn(() => { throw Error('private proxy'); });
    for (const error of [new Proxy({}, { getOwnPropertyDescriptor: descriptor }), 'private thrown string', null]) {
      const f = diagnosed(); vi.mocked(f.ports.read).mockRejectedValueOnce(error);
      await expect(f.reader.read(f.ports)).rejects.toBe(error);
      expect(f.events.at(-1)).toMatchObject({ phase: 'read', outcome: 'failure', code: 'OTHER' });
    }
    expect(descriptor).toHaveBeenCalledOnce();
  });

  it('does not inspect errors or read the diagnostic clock when no callback is supplied', async () => {
    const f = fixture(), descriptor = vi.fn(() => { throw Error('private proxy'); });
    const error = new Proxy({}, { getOwnPropertyDescriptor: descriptor });
    vi.mocked(f.ports.read).mockRejectedValueOnce(error);
    const clock = vi.spyOn(performance, 'now'), warning = vi.spyOn(console, 'warn');
    try {
      await expect(f.reader.read(f.ports)).rejects.toBe(error);
      expect(descriptor).not.toHaveBeenCalled(); expect(clock).not.toHaveBeenCalled(); expect(warning).not.toHaveBeenCalled();
    } finally { clock.mockRestore(); warning.mockRestore(); }
  });

  it.each(['success', ...phases] as const)('ignores a throwing callback throughout %s without changing protocol behavior', async failure => {
    const f = fixture(), error = Error('original failure');
    const sink = f.ports.diagnostic = vi.fn(() => { throw Error('private diagnostic failure'); });
    if (failure !== 'success') vi.mocked(f.ports[failure]).mockRejectedValueOnce(error);
    if (failure === 'success') await expect(f.reader.read(f.ports)).resolves.toBe('online');
    else await expect(f.reader.read(f.ports)).rejects.toBe(error);
    const count = failure === 'success' ? 3 : phases.indexOf(failure) + 1;
    expect(sink).toHaveBeenCalledTimes(count * 2);
    for (const [index, phase] of phases.entries()) expect(f.ports[phase]).toHaveBeenCalledTimes(index < count ? 1 : 0);
    expect(f.reader.localReceipt).toBe('unknown');
  });
});

describe('strict new-key session fence', () => {
  it.each([
    [999, 1200, 1400], [1000, 1200, 1400], [1200, 1100, 1400], [1100, 1401, 1400], [1100.5, 1200, 1400],
  ])('does not treat invalid/stale session and State times as online (%s, %s, %s)', async (issuedAt, stateUpdatedAt, observedAt) => {
    const f = fixture(), result = online();
    result.observation = { ...result.observation, issuedAt, stateUpdatedAt, observedAt };
    vi.mocked(f.ports.read).mockResolvedValue(result);
    const reader = new WiFiProvCloudObservation({ identity, deviceInstanceId: instance, attemptedAt: 1000 }, true);
    await expect(reader.read(f.ports)).resolves.toBe('unconfirmed');
  });

  it('accepts a later current session and monotonic State after owner release', async () => {
    const f = fixture(), reader = new WiFiProvCloudObservation({ identity, deviceInstanceId: instance, attemptedAt: 1000 }, true);
    await expect(reader.read(f.ports)).resolves.toBe('online');
    expect(f.calls).toEqual(['real-death', 'cloud-boundary', 'owner-read']);
  });
});

describe('explicit metadata-reference observation', () => {
  const opaque = { ...identity, logicalDeviceId: 'device_' + base64UrlEncode(new Uint8Array(16).fill(7)) };
  const receipt = () => ({ identity: { ...opaque }, deviceInstanceId: instance.slice(), attemptedAt: 1000 });
  function response() { return { ...online(), device: { ...online().device, ...opaque } }; }

  it('keeps the default observation and ordinary allocation strict for a real Cloud reference', () => {
    expect(opaque.logicalDeviceId).toHaveLength(29);
    expect(() => new WiFiProvCloudObservation(receipt())).toThrow();
    expect(() => allocationContext(opaque)).toThrow();
  });

  it('reads that exact reference once, only after the real release and Cloud boundary', async () => {
    const f = fixture(); vi.mocked(f.ports.read).mockResolvedValue(response());
    const reader = new WiFiProvCloudObservation(receipt(), false, 'metadata-reference');
    await expect(reader.read(f.ports)).resolves.toBe('online');
    expect(f.calls.slice(0, 2)).toEqual(['real-death', 'cloud-boundary']);
    expect(f.ports.read).toHaveBeenCalledExactlyOnceWith(instance, opaque, f.controller.signal);
  });

  it.each([1000, 1000.5])('forces a strictly new integer session even without requireNewSession (%s)', async issuedAt => {
    const f = fixture(), value = response(); value.observation.issuedAt = issuedAt;
    vi.mocked(f.ports.read).mockResolvedValue(value);
    await expect(new WiFiProvCloudObservation(receipt(), false, 'metadata-reference').read(f.ports))
      .resolves.toBe('unconfirmed');
    expect(f.ports.read).toHaveBeenCalledOnce();
  });

  it.each(['locator', 'version', 'instance'] as const)('retains exact %s matching in metadata mode', async mismatch => {
    const f = fixture(), value = response();
    if (mismatch === 'locator') value.device.locator = base64UrlEncode(new Uint8Array(16).fill(8));
    else if (mismatch === 'version') value.device.credentialVersion = 2;
    else value.observation.deviceInstanceId = base64UrlEncode(new Uint8Array(16).fill(8));
    vi.mocked(f.ports.read).mockResolvedValue(value);
    await expect(new WiFiProvCloudObservation(receipt(), false, 'metadata-reference').read(f.ports))
      .rejects.toMatchObject({ code: mismatch === 'instance' ? 'WIFIPROV_DEVICE_CONTEXT_CHANGED' : 'WIFIPROV_KEY_CONTEXT_CHANGED' });
    expect(f.ports.read).toHaveBeenCalledOnce();
  });

  it.each(['device_AAAAAAAAAAAAAAAAAAAAAA', 'device_AQEBAQEBAQEBAQEBAQEBAR', 'device_arbitrary', 'https://device.invalid'])
    ('rejects invalid reference %s before starting any read', logicalDeviceId => {
      expect(() => new WiFiProvCloudObservation({ ...receipt(), identity: { ...opaque, logicalDeviceId } }, false, 'metadata-reference'))
        .toThrow();
    });

  it('does not interpret an unknown mode as metadata admission', () => {
    expect(() => new WiFiProvCloudObservation(receipt(), false, 'unknown' as 'metadata-reference'))
      .toThrow('WIFIPROV_CLOUD_IDENTITY_MODE_INVALID');
  });
});
