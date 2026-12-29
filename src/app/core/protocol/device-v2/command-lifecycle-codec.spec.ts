import { describe, expect, it } from 'vitest';

import * as codec from './codec';
import { Bbp2FrameFlag, Bbp2MessageKind, Bbp2RoutePeerKind, DeviceV2EndpointKind, DeviceV2ValueType } from './types';
import type { DeviceV2Ack, DeviceV2ManifestField, DeviceV2Value } from './types';

// Keep this interface local so the same cases can run against the frozen old
// codec without introducing a missing-export failure before the tests start.
interface LifecycleCodec {
  BBP2_FEATURE_COMMAND_LIFECYCLE: number;
  encodePropertyCommandBody(field: DeviceV2ManifestField, value: unknown, token: Uint8Array, idMode?: boolean): Uint8Array;
  decodePropertyCommandBody(body: Uint8Array, fields: DeviceV2ManifestField[], idMode?: boolean): {
    token: Uint8Array; values: Record<string, DeviceV2Value>;
  };
  encodeCommandResultBody(token: Uint8Array, commandSequence: number, status: 0 | 1, options?: {
    actual?: { field: DeviceV2ManifestField; value: unknown }; reason?: number;
  }, idMode?: boolean): Uint8Array;
  decodeCommandResultBody(body: Uint8Array, fields: DeviceV2ManifestField[], idMode?: boolean): {
    token: Uint8Array; commandSequence: number; status: 0 | 1; actual?: Record<string, DeviceV2Value>; reason?: number;
  };
  encodeAckBody(sequence: number, revision?: number, acceptedToken?: Uint8Array): Uint8Array;
  decodeAckBody(body: Uint8Array): DeviceV2Ack & {
    acceptedToken?: Uint8Array;
  };
  decodeCommandAckBody(body: Uint8Array): DeviceV2Ack & {
    acceptedToken?: Uint8Array;
  };
}

const lifecycle = codec as unknown as LifecycleCodec;
const tokenHex = '0102030405060708090a0b0c0d0e0f10';
const token = () => codec.hexToBytes(tokenHex);
const bytes = codec.hexToBytes;
const field = (overrides: Partial<DeviceV2ManifestField> = {}): DeviceV2ManifestField => ({
  key: 'power', id: 1, kind: DeviceV2EndpointKind.Property,
  type: DeviceV2ValueType.Boolean, access: 3, ...overrides,
});
const fields = [field(), field({ key: 'other', id: 2 })];
const request = (values: string, prefix = `a300010150${tokenHex}02`) => bytes(prefix + values);
const result = (tail: string, count = 4) => bytes(`a${count}00010150${tokenHex}${tail}0507`);
const accepted = (tail = '', count = 3) => bytes(`a${count}000702010350${tokenHex}${tail}`);

describe('command lifecycle codec v1', () => {
  it('separates six-key local declarations from broker deliveries and ranks sparse ids including disabled entries', () => {
    const fingerprint = '41'.repeat(32);
    const manifest = { revision: 1, fingerprint,
      fields: [field({ id: 65535 }), field({ id: 1, key: 'other', access: 1 }), field({ id: 4096, key: 'checked' })] };
    const body = (tail = '03010403054104') => bytes('a600010101025820' + fingerprint + tail);
    const decode = (data: Uint8Array) => codec.decodeDirectCommandFieldsBody(data, manifest);
    expect([...decode(body()).enabledIds]).toEqual([65535]);
    expect(decode(body('03010403054100')).enabledIds.size).toBe(0);
    expect(() => codec.decodeCommandFieldsBody(body(), manifest)).toThrow();
    const cloud = bytes('a700010101025820' + fingerprint + '0301040305410406480000000000000001');
    expect(() => decode(cloud)).toThrow();
    for (const bad of ['03000403054104', '03010403054101', '03010403054108', '03010402054104', '0301040305410400']) {
      expect(() => decode(body(bad))).toThrow();
    }
    expect(() => codec.decodeDirectCommandFieldsBody(body(), { ...manifest, fingerprint: '40'.repeat(32) })).toThrow();
    expect(() => codec.decodeDirectCommandFieldsBody(body(), { ...manifest, revision: 2 })).toThrow();
    manifest.fields[0].id = 4096;
    expect(() => decode(body())).toThrow();
  });
  it.each([
    ['property_command.id.true', () => lifecycle.encodePropertyCommandBody(field(), true, token()),
      'a3000101500102030405060708090a0b0c0d0e0f1002a101f5'],
    ['property_command.key.true', () => lifecycle.encodePropertyCommandBody(field(), true, token(), false),
      'a3000101500102030405060708090a0b0c0d0e0f1002a165706f776572f5'],
    ['ack.accepted.seq9', () => lifecycle.encodeAckBody(9, undefined, token()),
      'a30009020103500102030405060708090a0b0c0d0e0f10'],
    ['ack.accepted.seq9.revision42', () => lifecycle.encodeAckBody(9, 42, token()),
      'a4000901182a020103500102030405060708090a0b0c0d0e0f10'],
    ['result.success.seq9.true', () => lifecycle.encodeCommandResultBody(token(), 9, 0,
      { actual: { field: field(), value: true } }),
      'a5000101500102030405060708090a0b0c0d0e0f10020003a101f50509'],
    ['result.failed.seq9.unknown', () => lifecycle.encodeCommandResultBody(token(), 9, 1, { reason: 6 }),
      'a5000101500102030405060708090a0b0c0d0e0f10020104060509'],
    ['result.failed.seq9.false', () => lifecycle.encodeCommandResultBody(token(), 9, 1,
      { actual: { field: field(), value: false }, reason: 6 }),
      'a6000101500102030405060708090a0b0c0d0e0f10020103a101f404060509'],
  ] as const)('matches the shared inline golden vector %s', (_name, encode, hex) => {
    expect(codec.bytesToHex(encode())).toBe(hex);
  });

  it('reserves only the frozen feature and kinds without advertising support', () => {
    expect(lifecycle.BBP2_FEATURE_COMMAND_LIFECYCLE).toBe(0x40000000);
    const kinds = Bbp2MessageKind as unknown as Record<string, number>;
    expect(kinds['PropertyCommand']).toBe(0x3f);
    expect(kinds['CommandResult']).toBe(0x40);
    expect(codec.APP_FEATURES).toBe(0xfb1cc3);
    expect(codec.APP_FEATURES & lifecycle.BBP2_FEATURE_COMMAND_LIFECYCLE).toBe(0);
    expect(codec.bytesToHex(codec.encodeAppHelloBody()))
      .toBe('a60001018102021a00fb1cc303190200041902000904');
  });

  it('matches the single-property request golden bytes and owns the token', () => {
    const encoded = lifecycle.encodePropertyCommandBody(fields[0]!, true, token());
    expect(codec.bytesToHex(encoded)).toBe(`a300010150${tokenHex}02a101f5`);
    const decoded = lifecycle.decodePropertyCommandBody(encoded, fields);
    expect(decoded.values['power']?.value).toBe(true);
    expect(codec.bytesToHex(decoded.values['power']!.cbor)).toBe('f5');
    encoded.fill(0);
    expect(codec.bytesToHex(decoded.token)).toBe(tokenHex);
  });

  it('carries the new kinds through existing frame and Route/Delivery envelopes', () => {
    const kinds = Bbp2MessageKind as unknown as Record<string, Bbp2MessageKind>;
    const body = lifecycle.encodePropertyCommandBody(field(), true, token());
    const frame = codec.encodeFrame({ kind: kinds['PropertyCommand']!,
      flags: Bbp2FrameFlag.AckRequired | Bbp2FrameFlag.IdMode, sequence: 7, body });
    expect(codec.decodeFrame(frame).body).toEqual(body);
    const routed = codec.encodeRouteBody({ peerKind: Bbp2RoutePeerKind.LogicalDevice, peerId: token(), requestId: token(),
      messageKind: kinds['PropertyCommand']!, messageFlags: Bbp2FrameFlag.AckRequired | Bbp2FrameFlag.IdMode,
      messageBody: body });
    expect(codec.decodeDeliveryBody(routed).messageKind).toBe(0x3f);
    const resultBody = lifecycle.encodeCommandResultBody(token(), 7, 0);
    const delivered = codec.encodeDeliveryBody({ peerKind: Bbp2RoutePeerKind.LogicalDevice, peerId: token(),
      messageKind: kinds['CommandResult']!, messageFlags: Bbp2FrameFlag.IdMode, messageBody: resultBody });
    expect(codec.decodeDeliveryBody(delivered).messageKind).toBe(0x40);
  });

  it('retains the exact existing typed command encoding inside the request', () => {
    const numeric = field({ type: DeviceV2ValueType.Float32 });
    const encoded = lifecycle.encodePropertyCommandBody(numeric, 23.7, token());
    const original = codec.encodeCommandBody(numeric, 23.7);
    expect(codec.bytesToHex(encoded).endsWith(codec.bytesToHex(original))).toBe(true);
    const decoded = lifecycle.decodePropertyCommandBody(encoded, [numeric]);
    expect(decoded.values['power']?.value).toBe(Math.fround(23.7));
    expect(codec.bytesToHex(decoded.values['power']!.cbor))
      .toBe(codec.bytesToHex(original.subarray(2)));
  });

  it.each([field(), field({ type: DeviceV2ValueType.Float32 })])(
    'uses only the explicit key mode for boolean and Float32 values (case %#)', property => {
      const value = property.type === DeviceV2ValueType.Boolean ? true : 23.7;
      const keyed = lifecycle.encodePropertyCommandBody(property, value, token(), false);
      const id = lifecycle.encodePropertyCommandBody(property, value, token());
      const keyedValue = lifecycle.decodePropertyCommandBody(keyed, [property], false).values['power']!;
      const idValue = lifecycle.decodePropertyCommandBody(id, [property]).values['power']!;
      expect(codec.bytesToHex(keyedValue.cbor)).toBe(codec.bytesToHex(idValue.cbor));
      expect(codec.bytesToHex(keyed)).toContain('02a165706f776572');
      expect(() => lifecycle.decodePropertyCommandBody(keyed, [property])).toThrow();
      expect(() => lifecycle.decodePropertyCommandBody(id, [property], false)).toThrow();
      const keyedResult = lifecycle.encodeCommandResultBody(token(), 7, 0, { actual: { field: property, value } }, false);
      const idResult = lifecycle.encodeCommandResultBody(token(), 7, 0, { actual: { field: property, value } });
      expect(lifecycle.decodeCommandResultBody(keyedResult, [property], false).actual!['power']!.cbor).toEqual(idValue.cbor);
      expect(() => lifecycle.decodeCommandResultBody(keyedResult, [property])).toThrow();
      expect(() => lifecycle.decodeCommandResultBody(idResult, [property], false)).toThrow();
    },
  );

  it.each([new Uint8Array(), new Uint8Array(15).fill(1), new Uint8Array(16), new Uint8Array(17).fill(1)])(
    'rejects an invalid token in every encoder', invalid => {
      expect(() => lifecycle.encodePropertyCommandBody(field(), true, invalid)).toThrow();
      expect(() => lifecycle.encodeAckBody(7, undefined, invalid)).toThrow();
      expect(() => lifecycle.encodeCommandResultBody(invalid, 7, 0)).toThrow();
    },
  );

  it.each([field({ access: 1 }), field({ access: 2 }),
    field({ kind: DeviceV2EndpointKind.Action, access: 0x10 }),
    field({ kind: DeviceV2EndpointKind.Event, access: 8 })])(
    'requires a readable and writable property (case %#)', denied => {
    expect(() => lifecycle.encodePropertyCommandBody(denied, true, token())).toThrow();
    expect(() => lifecycle.decodePropertyCommandBody(request('a101f4'), [denied])).toThrow();
  });

  it.each([
    request('a0'), request('a201f402f5'), request('a103f4'), request('a10100'),
    request('a101f4', `a300020150${tokenHex}02`),
    request('a101f4', `a300010150${'00'.repeat(16)}02`),
    request('a101f4', `a30001014f${'01'.repeat(15)}02`),
    request('a101f4', `a300010150${tokenHex}01`),
    request('a101f4', `a300010150${tokenHex}03`),
    request('a101f4ff'), request('a11801f4'),
  ])('rejects malformed, noncanonical or non-single-property requests (case %#)', body => {
    expect(() => lifecycle.decodePropertyCommandBody(body, fields)).toThrow();
  });

  it('keeps both legacy ACK forms byte-identical in either decoder mode', () => {
    for (const [revision, hex] of [[undefined, 'a10007'], [9, 'a200070109']] as const) {
      const encoded = lifecycle.encodeAckBody(7, revision);
      expect(codec.bytesToHex(encoded)).toBe(hex);
      expect(lifecycle.decodeAckBody(encoded)).toEqual(lifecycle.decodeCommandAckBody(encoded));
      expect(lifecycle.decodeAckBody(encoded).acceptedToken).toBeUndefined();
    }
  });

  it('decodes Accepted only with explicit codec opt-in and never invents a state revision', () => {
    expect(codec.bytesToHex(lifecycle.encodeAckBody(7, undefined, token())))
      .toBe(`a3000702010350${tokenHex}`);
    expect(() => lifecycle.decodeAckBody(accepted())).toThrow();
    expect(lifecycle.decodeCommandAckBody(accepted())).toEqual({ acknowledgedSequence: 7, acceptedToken: token() });
    const withRevision = lifecycle.encodeAckBody(7, 9, token());
    expect(codec.bytesToHex(withRevision)).toBe(`a40007010902010350${tokenHex}`);
    expect(lifecycle.decodeCommandAckBody(withRevision)).toEqual({
      acknowledgedSequence: 7, stateRevision: 9, acceptedToken: token(),
    });
  });

  it.each([
    bytes('a200070201'), bytes(`a200070350${tokenHex}`),
    bytes(`a3000702000350${tokenHex}`), bytes(`a3000702020350${tokenHex}`),
    bytes(`a3000002010350${tokenHex}`), bytes(`a3000702010350${'00'.repeat(16)}`),
    bytes(`a300070201034f${'01'.repeat(15)}`), accepted('0400', 4), accepted('ff'),
    bytes(`a300070350${tokenHex}0201`), bytes(`a3000702010250${tokenHex}`),
  ])('rejects partial, invalid or noncanonical Accepted ACKs (case %#)', body => {
    expect(() => lifecycle.decodeCommandAckBody(body)).toThrow();
  });

  it('matches the result golden bytes with and without a single actual value', () => {
    expect(codec.bytesToHex(lifecycle.encodeCommandResultBody(token(), 7, 0)))
      .toBe(`a400010150${tokenHex}02000507`);
    expect(codec.bytesToHex(lifecycle.encodeCommandResultBody(token(), 7, 0, { actual: { field: field(), value: true } })))
      .toBe(`a500010150${tokenHex}020003a101f50507`);
    expect(codec.bytesToHex(lifecycle.encodeCommandResultBody(token(), 7, 1, { reason: 7 })))
      .toBe(`a500010150${tokenHex}020104070507`);
    const failed = lifecycle.encodeCommandResultBody(token(), 7, 1, { actual: { field: field(), value: false }, reason: 7 });
    expect(codec.bytesToHex(failed)).toBe(`a600010150${tokenHex}020103a101f404070507`);
    expect(lifecycle.decodeCommandResultBody(failed, fields)).toMatchObject({ commandSequence: 7, status: 1, reason: 7,
      actual: { power: { value: false } } });
  });

  it('does not turn a no-actual result into a reading and copies its token', () => {
    const encoded = lifecycle.encodeCommandResultBody(token(), 7, 0);
    const decoded = lifecycle.decodeCommandResultBody(encoded, fields);
    expect(decoded.actual).toBeUndefined();
    expect(decoded.reason).toBeUndefined();
    encoded.fill(0);
    expect(codec.bytesToHex(decoded.token)).toBe(tokenHex);
  });

  it.each([undefined, 0, -1, 65536, 1.5, Number.NaN])('requires a valid reason for failure: %s', reason => {
    expect(() => lifecycle.encodeCommandResultBody(token(), 7, 1, { reason })).toThrow();
  });

  it('forbids reasons on success and invalid result statuses', () => {
    expect(() => lifecycle.encodeCommandResultBody(token(), 7, 0, { reason: 7 })).toThrow();
    expect(() => lifecycle.encodeCommandResultBody(token(), 7, 2 as 0)).toThrow();
  });

  it.each([
    result('0201'), result('02010400', 5), result('0201041a00010000', 5),
    result('02000407', 5), result('0202'), result('020003a0', 5),
    result('020003a201f402f5', 5), result('020003a103f4', 5),
    result('020003a10100', 5), result('0200040703a101f4', 6),
    result('02000600', 5), result('0200ff'),
    bytes(`a400000150${tokenHex}02000507`), bytes(`a400010150${'00'.repeat(16)}02000507`),
  ])('rejects malformed result envelopes, reasons and actual maps (case %#)', body => {
    expect(() => lifecycle.decodeCommandResultBody(body, fields)).toThrow();
  });

  it.each([undefined, 0, -1, 65536, 1.5, Number.NaN])('requires a nonzero command sequence: %s', sequence => {
    expect(() => lifecycle.encodeCommandResultBody(token(), sequence as number, 0)).toThrow();
  });

  it.each([
    bytes(`a300010150${tokenHex}0200`), bytes(`a400010150${tokenHex}02000500`),
    bytes(`a400010150${tokenHex}02000520`), bytes(`a400010150${tokenHex}0200051a00010000`),
    bytes(`a400010150${tokenHex}020005f5`), bytes(`a400010150${tokenHex}0200051807`),
  ])('rejects missing, invalid and noncanonical command sequences (case %#)', body => {
    expect(() => lifecycle.decodeCommandResultBody(body, fields)).toThrow();
  });

  it('retains different command sequences even when the caller token is equal', () => {
    const first = lifecycle.decodeCommandResultBody(lifecycle.encodeCommandResultBody(token(), 1, 0), fields);
    const last = lifecycle.decodeCommandResultBody(lifecycle.encodeCommandResultBody(token(), 65535, 0), fields);
    expect(first.token).toEqual(last.token);
    expect(first.commandSequence).toBe(1);
    expect(last.commandSequence).toBe(65535);
  });
});
