import { ClientTimingBuffer, clientTimingReader, clientTimings } from './client-timings';

describe('bounded, payload-free client timings', () => {
  it('records measured phases and terminal outcomes, with no physical-execution claim', () => {
    let now = 100;
    const emit = vi.fn(), buffer = new ClientTimingBuffer(() => now, emit);
    const trace = buffer.begin('control', 'command');
    now = 125; trace.update({ queueMs: 25 });
    now = 200; trace.finish('success', { commandMs: 75 }, 'protocol-return');
    now = 300; trace.finish('failure'); trace.update({ commandMs: 900 });
    expect(buffer.read().records[0]).toMatchObject({ outcome: 'success', elapsedMs: 100,
      evidence: 'protocol-return', physicalExecution: 'unobserved', phases: { queueMs: 25, commandMs: 75 } });
    expect(emit).toHaveBeenCalledTimes(3);
    for (const outcome of ['failure', 'cancelled'] as const) buffer.begin('timer', 'refresh').finish(outcome);
    expect(buffer.read('timer').records.map(r => r.outcome)).toEqual(['failure', 'cancelled']);
  });
  it('retains only 64 records, cannot resurrect evicted operations, and returns detached snapshots', () => {
    const buffer = new ClientTimingBuffer(() => 0, () => undefined), first = buffer.begin('timer', 'refresh');
    for (let i = 0; i < 80; i++) buffer.begin('control', 'command').finish('success');
    first.finish('cancelled');
    const read = buffer.read();
    expect(read.records).toHaveLength(64); expect(read.records[0].id).toBe(18);
    read.records[0].phases.queueMs = 999; read.records.length = 0;
    expect(buffer.read().records).toHaveLength(64); expect(buffer.json()).not.toContain('999');
  });
  it('whitelists enums and finite numeric phases rather than serializing arbitrary inputs', () => {
    const buffer = new ClientTimingBuffer(() => 10, () => undefined);
    const trace = buffer.begin('secret-token' as any, 'secret-key' as any);
    trace.finish('success', { body: 'private-body', token: 'private-token', commandMs: Infinity, queueMs: -5 } as any, 'secret-evidence' as any);
    const json = buffer.json();
    expect(json).not.toMatch(/secret|private|body|token|key/);
    expect(JSON.parse(json).records[0]).toMatchObject({ page: 'control', operation: 'command', evidence: 'none',
      phases: { commandMs: null, queueMs: 0 } });
  });
  it('exposes a read-only JSON reader and fixed console prefix without installing timers', () => {
    const log = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const interval = vi.spyOn(globalThis, 'setInterval'), timeout = vi.spyOn(globalThis, 'setTimeout');
    try {
      clientTimings.begin('control', 'command').finish('failure');
      expect(window.__BLINKER_CLIENT_TIMINGS__).toBe(clientTimingReader);
      expect(Object.keys(clientTimingReader)).toEqual(['read', 'json']);
      expect(JSON.parse(clientTimingReader.json())).toEqual(clientTimingReader.read());
      expect(log.mock.calls.every(([line]) => /^\[BLINKER_CLIENT_TIMING\] \{/.test(line))).toBe(true);
      expect(interval).not.toHaveBeenCalled(); expect(timeout).not.toHaveBeenCalled();
    } finally { vi.restoreAllMocks(); }
  });
  it('does not propagate a broken console sink into an operation', () => {
    const buffer = new ClientTimingBuffer(() => 0, () => { throw Error('console unavailable'); });
    expect(() => buffer.begin('timer', 'create').finish('success', {}, 'fresh')).not.toThrow();
    expect(buffer.read().records[0].outcome).toBe('success');
  });
  it('keeps only fixed failure codes and readiness facts, never arbitrary error payloads', () => {
    const buffer = new ClientTimingBuffer(() => 0, () => undefined);
    buffer.begin('control', 'command').finish('failure', {}, 'none', {
      code: 'private-token', message: 'private-message', key: 'private-key', wireError: 999,
      carrier: 'private-host', accountReady: 'private-value', connectionOpen: false, stateFresh: true,
    } as any);
    expect(buffer.read().records[0].diagnostic).toEqual({ code: 'OTHER', connectionOpen: false, stateFresh: true });
    expect(buffer.json()).not.toMatch(/private|message|token|key|999/);
    buffer.begin('control', 'command').finish('failure', {}, 'none', {
      code: 'DEVICE_V2_WIRE_REJECTION', wireError: 3, carrier: 'cloud', synchronized: false,
    });
    expect(buffer.read().records[1].diagnostic).toEqual({
      code: 'DEVICE_V2_WIRE_REJECTION', wireError: 3, carrier: 'cloud', synchronized: false,
    });
  });
  it('only copies bounded channel counts and known stages of unknown commands', () => {
    const buffer = new ClientTimingBuffer(() => 0, () => undefined);
    const code = 'DEVICE_V2_COMMAND_OUTCOME_UNKNOWN';
    for (const stage of ['constructor', '__proto__', 'native-private-message', null]) {
      buffer.begin('control', 'command').finish('failure', {}, 'none', { code, commandStage: stage, publishAttempts: 1 } as any);
      expect(buffer.read().records.at(-1)?.diagnostic).toEqual({ code });
    }
    for (const count of [0, -1, 1.2, 5, Infinity, NaN]) {
      buffer.begin('control', 'command').finish('failure', {}, 'none',
        { code, commandStage: 'reply-timeout', publishAttempts: count });
      expect(buffer.read().records.at(-1)?.diagnostic).toEqual({ code, commandStage: 'reply-timeout' });
    }
    buffer.begin('control', 'command').finish('failure', {}, 'none',
      { code: 'OTHER', commandStage: 'publish-rejected', publishAttempts: 1 });
    expect(buffer.read().records.at(-1)?.diagnostic).toEqual({ code: 'OTHER' });
  });
  it('does not attach failure diagnostics to successful or cancelled operations', () => {
    const buffer = new ClientTimingBuffer(() => 0, () => undefined);
    for (const outcome of ['success', 'cancelled'] as const) {
      buffer.begin('control', 'command').finish(outcome, {}, 'none', { code: 'OTHER' });
    }
    expect(buffer.read().records.every(record => record.diagnostic === undefined)).toBe(true);
  });
});
