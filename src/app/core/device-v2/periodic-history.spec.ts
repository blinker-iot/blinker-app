import { parsePeriodicHistoryDetail, parsePeriodicHistoryPage, periodicHistoryCurves, periodicHistoryPolicyInput } from './periodic-history';

const id = 'device_a', hash = 'a'.repeat(64), query = { from: 1000, to: 1000000, limit: 50 };
function detail() {
  return { logicalDeviceId: id, manifestFingerprint: hash, fields: [{ key: 'reading', type: 2 }],
    policy: { revision: 1, enabled: true, manifestFingerprint: hash, keys: ['reading'], intervalMs: 60000, updatedAt: 1000 },
    runtime: { phase: 'active', failures: 0 }, limits: { intervalMs: 60000, maxFields: 4, maxAgeMs: 2592000000, maxRecords: 200000 },
    source: 'broker-telemetry', timeBasis: 'serverReceivedAt', timeQuality: 'receipt-only', canConfigure: true };
}
function row(n = 10, receivedAt = 10000) {
  return { id: String(n), segmentId: '12345678-1234-4234-9234-123456789abc', key: 'reading', type: 2,
    state: { type: 2, cbor: 'AQ', value: 1 }, policyRevision: 1, manifestFingerprint: hash,
    streamId: 1, epoch: 1, sampleSequence: n, monotonicMs: n * 1000, effectiveIntervalMs: 60000, receivedAt };
}
function page(items = [row()]) {
  return { logicalDeviceId: id, ...query, items, nextCursor: null,
    retention: { maxAgeMs: 2592000000, maxRecords: 200000 },
    source: 'broker-telemetry', timeBasis: 'serverReceivedAt', timeQuality: 'receipt-only', recordedTypes: [1, 2, 3, 4] };
}
describe('Online periodic history bounded contract', () => {
  it('preserves distinct field names through policy read, save and trend grouping', () => {
    const keys = ['y', '\uFEFFy'];
    const input = { ...detail(), fields: keys.map(key => ({ key, type: 2 })),
      policy: { ...detail().policy, keys } };
    const parsed = parsePeriodicHistoryDetail(input, id);
    expect(parsed.fields.map(field => field.key)).toEqual(keys);
    expect(periodicHistoryPolicyInput({
      expectedRevision: 1, enabled: true, keys: parsed.policy!.keys, manifestFingerprint: hash,
    }).keys).toEqual(keys);
    const source = page(keys.map((key, index) => ({ ...row(12 - index), key })));
    delete (source as any).limit;
    const rows = parsePeriodicHistoryPage(source, id, query).items;
    expect(periodicHistoryCurves(rows).map(curve => curve.key)).toEqual(keys);
  });

  it.each(['\uD800', '\uDC00', '\u0000x', '\uFEFF' + 'a'.repeat(62)])('rejects invalid or oversized keys %j', key => {
    expect(() => periodicHistoryPolicyInput({ expectedRevision: 0, enabled: true, keys: [key],
      manifestFingerprint: hash })).toThrow();
  });
  it('parses independent policy/runtime facts and keeps unchanged-valued distinct samples', () => {
    expect(parsePeriodicHistoryDetail(detail(), id)).toEqual(detail());
    const value = page([row(11), row(10)]); delete (value as any).limit;
    expect(parsePeriodicHistoryPage(value, id, query).items).toHaveLength(2);
  });
  it('allows a null Manifest with no fields and an old disabled definition for owner recovery', () => {
    const value = { ...detail(), manifestFingerprint: null, fields: [], runtime: { phase: 'manifest-changed', failures: 1 } };
    expect(parsePeriodicHistoryDetail(value, id).policy!.keys).toEqual(['reading']);
  });
  it.each([
    { logicalDeviceId: 'other' }, { canConfigure: 'true' }, { fields: [{ key: 'reading', type: 0 }] },
    { fields: [{ key: 'reading', type: 2 }, { key: 'reading', type: 2 }] }, { fields: Array(257).fill({ key: 'x', type: 2 }) },
    { timeBasis: 'deviceSampledAt' }, { timeQuality: 'trusted' }, { runtime: { phase: 'active', failures: 65536 } },
    { runtime: { phase: 'recording', failures: 0 } }, { limits: { ...detail().limits, maxFields: 5 } },
  ])('rejects untrusted detail mismatch %j', patch => expect(() => parsePeriodicHistoryDetail({ ...detail(), ...patch }, id)).toThrow());
  it('validates the exact four-key PUT body before HTTP without injecting slot/frequency knobs', () => {
    expect(periodicHistoryPolicyInput({ expectedRevision: 0, enabled: false, manifestFingerprint: hash, keys: [' z ', 'a'] }).keys).toEqual([' z ', 'a']);
    for (const keys of [[], ['x', 'x'], ['1', '2', '3', '4', '5']]) {
      expect(() => periodicHistoryPolicyInput({ expectedRevision: 0, enabled: true, manifestFingerprint: hash, keys })).toThrow();
    }
    expect(() => periodicHistoryPolicyInput({ expectedRevision: 0, enabled: true, manifestFingerprint: hash, keys: ['x'], intervalMs: 1000 } as any)).toThrow();
  });
  it.each([
    { type: 0 }, { state: { type: 2, cbor: 'AQ', value: 2 } }, { receivedAt: 1000 - 1 },
    { key: 'other' }, { policyRevision: 0 }, { effectiveIntervalMs: 60001 }, { sampleSequence: 0 },
  ])('rejects malformed sample %j', patch => {
    const value = page([{ ...row(), ...patch }]); delete (value as any).limit;
    expect(() => parsePeriodicHistoryPage(value, id, { ...query, key: 'reading' })).toThrow();
  });
  it('keeps the same key and numeric type on separate scales across Manifest versions', () => {
    const old = hash.slice(0, 63) + 'b';
    const source = page([
      { ...row(2, 61000), policyRevision: 2, state: { type: 2, cbor: 'GEQ', value: 68 } },
      { ...row(1, 1000), manifestFingerprint: old, state: { type: 2, cbor: 'FA', value: 20 } },
    ]);
    delete (source as any).limit;
    const samples = parsePeriodicHistoryPage(source, id, { ...query, key: 'reading' }).items;
    expect(periodicHistoryCurves(samples)).toMatchObject([
      { key: 'reading', type: 2, manifestFingerprint: hash, min: 68, max: 68, paths: ['M4,50'] },
      { key: 'reading', type: 2, manifestFingerprint: old, min: 20, max: 20, paths: ['M4,50'] },
    ]);
    expect(samples.map(s => s.state.value)).toEqual([68, 20]);
  });
  it('never joins the two occurrences of an earlier Manifest through an intervening version', () => {
    const samples = [row(3, 121000), { ...row(2, 61000), manifestFingerprint: 'b'.repeat(64) }, row(1, 1000)];
    for (const records of [samples, [...samples].reverse()]) {
      expect(periodicHistoryCurves(records)).toMatchObject([
        { manifestFingerprint: hash, paths: ['M4,50', 'M296,50'] },
        { manifestFingerprint: 'b'.repeat(64), paths: ['M4,50'] },
      ]);
    }
  });
  it('breaks the affected line at an exact integer without breaking another field', () => {
    const samples = [
      { ...row(5, 130000), state: { type: 2, cbor: 'Ag', value: 2 } },
      { ...row(4, 130000), key: 'other' },
      { ...row(3, 70000), state: { type: 2, cbor: 'G___________', value: '18446744073709551615', encoding: 'uint64' as const } },
      { ...row(2, 10000), key: 'other' }, row(1, 10000),
    ];
    const curves = periodicHistoryCurves(samples);
    expect(curves.find(c => c.key === 'reading')).toMatchObject({
      paths: ['M4,96', 'M296,4'], min: 1, max: 2, dots: [{ x: 4, y: 96 }, { x: 296, y: 4 }],
    });
    expect(curves.find(c => c.key === 'other')?.paths).toEqual(['M4,50 L296,50']);
    expect(samples[2].state.value).toBe('18446744073709551615');
  });
  it('keeps an exact integer gap in insertion order when the server clock moves backwards', () => {
    const samples = [
      { ...row(3, 70000), state: { type: 2, cbor: 'Ag', value: 2 } },
      { ...row(2, 130000), state: { type: 2, cbor: 'G___________', value: '18446744073709551615', encoding: 'uint64' as const } },
      row(1, 10000),
    ];
    expect(periodicHistoryCurves(samples)[0]).toMatchObject({
      from: 10000, to: 130000, paths: ['M4,96', 'M150,4'], dots: [{ x: 4, y: 96 }, { x: 150, y: 4 }],
    });
    expect(samples.map(sample => sample.id)).toEqual(['3', '2', '1']);
  });
  it('breaks at clock rollback and resumes in exact record order beyond safe integer precision', () => {
    const input = page([
      { ...row(4, 70000), id: '9223372036854775807' },
      { ...row(3, 10000), id: '9223372036854775806' },
      { ...row(2, 130000), id: '9223372036854775805' },
      { ...row(1, 70000), id: '9223372036854775804' },
    ]);
    delete (input as any).limit;
    const samples = parsePeriodicHistoryPage(input, id, query).items;
    expect(periodicHistoryCurves(samples)[0]).toMatchObject({
      from: 10000, to: 130000, paths: ['M150,50 L296,50', 'M4,50 L150,50'],
    });
    input.items[0].id = '9223372036854775808';
    expect(() => parsePeriodicHistoryPage(input, id, query)).toThrow();
  });
  it('keeps a single sample visible and starts a new path at equal receipt times', () => {
    expect(periodicHistoryCurves([row(9, 10000)])[0]).toMatchObject({
      from: 10000, to: 10000, paths: ['M4,50'], dots: [{ x: 4, y: 50 }],
    });
    const curve = periodicHistoryCurves([row(11, 70000), row(10, 10000), row(9, 10000)])[0];
    expect(curve.paths).toEqual(['M4,50', 'M4,50 L296,50']);
    expect(curve.dots).toHaveLength(3);
  });
  it('rejects overlap/order and duplicate pages, but preserves exact uint64 values as text', () => {
    const value = page([row(10), row(11)]); delete (value as any).limit;
    expect(() => parsePeriodicHistoryPage(value, id, query)).toThrow();
    const exact = page([{ ...row(), state: { type: 2, cbor: 'G___________', value: '18446744073709551615', encoding: 'uint64' } as any }]);
    delete (exact as any).limit;
    expect(parsePeriodicHistoryPage(exact, id, query).items[0].state.value).toBe('18446744073709551615');
  });
  it('bounds visualization to 200 real points and breaks segments, time gaps and schema changes without interpolating', () => {
    const values = [row(1, 1000), row(2, 61000), { ...row(3, 121000), segmentId: 'other' },
      { ...row(4, 181000), policyRevision: 2 }, row(5, 900000)];
    const curve = periodicHistoryCurves(values)[0];
    expect(curve.paths).toHaveLength(4); expect(curve.dots).toHaveLength(5);
    expect(curve.paths[0]).toContain(' L'); expect(curve.min).toBe(1); expect(curve.max).toBe(1);
    expect(periodicHistoryCurves(Array.from({ length: 250 }, (_, n) => row(n + 1, n * 60000)))[0].dots).toHaveLength(200);
    expect(periodicHistoryCurves([{ ...row(), state: { type: 2, cbor: '', value: '18446744073709551615', encoding: 'uint64' } }])).toEqual([]);
  });
});
