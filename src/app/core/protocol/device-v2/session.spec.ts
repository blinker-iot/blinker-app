import { describe, expect, it, vi } from 'vitest';

import {
  Bbp2ErrorCode,
  Bbp2FrameFlag,
  Bbp2MessageKind,
  Bbp2RoutePeerKind,
  DeviceV2Channel,
  DeviceV2RouteError,
  DeviceV2Session,
  DeviceV2Store,
  DeviceV2TelemetryOperation,
  DeviceV2TelemetryStatusCode,
  DeviceV2CommandOutcomeUnknownError,
  DeviceV2CommandResultStatus,
  bytesToHex,
  decodeCommandFieldsBody,
  decodeManifestPageBody,
  encodeCommandFieldsQuery,
  encodeAppHelloBody,
  decodeServerHelloBody,
  BBP2_FEATURE_COMMAND_FIELDS,
  decodePropertyCommandBody,
  encodeAckBody,
  encodeCommandResultBody,
  decodeDeliveryBody,
  decodeFrame,
  encodeTelemetryControlBody,
  encodeDeliveryBody,
  encodeFrame,
  hexToBytes,
  logicalDevicePeerId,
} from './index';
import { accountLogicalDevicePeerId } from '../../device-v2/account-peer-id';
import { DeviceV2AccountClient } from '../../device-v2/account-client';
import type { AccountConnectionResponse } from '../../model/response.model';
import { isLogicalDeviceReferenceId } from './logical-device-reference';

const logicalDeviceId = 'device_01234567-89ab-cdef-0123-456789abcdef';
const bleLogicalDeviceId = 'ble_ASNFZ4mrze8BI0VniavN7w';
const manifestPage = hexToBytes(
  'a600010158204c765bdde27719d7beac22883b160c8b592b22d94844cd90911d3ec6c66a9dbf0200030204020582a50065706f7765720100020003030401a50065616c61726d0102020003080402',
);
const mixedFingerprint = 'dd2c855cb5149292a35d6a37c230cf2157e9b03171b8475b7f6a8798ff5b4c0f';
// Two identical RW booleans in the verified Manifest. Only "power" has a normal callback.
const mixedPage = hexToBytes('a60001015820' + mixedFingerprint +
  '0200030204020582a50065706f7765720100020003030401a50065636865636b0100020003030402');
const mixedFields = hexToBytes('a700010101025820' + mixedFingerprint + '0301040205410106480000000000000001');
const serverHello = hexToBytes('a6000201810202190cc303190200041902000904');
const presenceServerHello = hexToBytes('a6000201810202191cc303190200041902000904');

function concat(...parts: Uint8Array[]): Uint8Array {
  const output = new Uint8Array(parts.reduce((size, part) => size + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    output.set(part, offset);
    offset += part.length;
  }
  return output;
}

function unsigned(value: number): Uint8Array {
  if (value < 24) return Uint8Array.of(value);
  if (value <= 0xff) return Uint8Array.of(0x18, value);
  return Uint8Array.of(0x19, value >> 8, value & 0xff);
}

function ackBody(sequence: number): Uint8Array {
  return concat(Uint8Array.of(0xa1, 0x00), unsigned(sequence));
}

function errorBody(code: Bbp2ErrorCode, sequence: number): Uint8Array {
  return concat(Uint8Array.of(0xa2, 0x00), unsigned(code), Uint8Array.of(0x01), unsigned(sequence));
}

class FakeChannel implements DeviceV2Channel {
  readonly published: Uint8Array[] = [];
  responder?: (payload: Uint8Array) => void | Promise<void>;
  fieldsResponder?: (payload: Uint8Array) => void | Promise<void>;
  private readonly messages = new Set<(payload: Uint8Array) => void>();
  private readonly closes = new Set<(reason?: unknown) => void>();

  async publish(payload: Uint8Array): Promise<void> {
    const copy = new Uint8Array(payload);
    this.published.push(copy);
    if (this.fieldsResponder && decodeFrame(copy).kind === Bbp2MessageKind.Route
      && decodeDeliveryBody(decodeFrame(copy).body).messageKind === Bbp2MessageKind.CommandFields) {
      await this.fieldsResponder(copy);
    } else {
      await this.responder?.(copy);
    }
  }

  onMessage(listener: (payload: Uint8Array) => void): () => void {
    this.messages.add(listener);
    return () => this.messages.delete(listener);
  }

  onClose(listener: (reason?: unknown) => void): () => void {
    this.closes.add(listener);
    return () => this.closes.delete(listener);
  }

  emit(payload: Uint8Array): void {
    for (const listener of this.messages) listener(new Uint8Array(payload));
  }

  async close(): Promise<void> {
    for (const listener of this.closes) listener();
  }
}

function notificationBody(
  messageKind: Bbp2MessageKind.StatePage | Bbp2MessageKind.Patch | Bbp2MessageKind.Event,
  messageBody: Uint8Array,
  target = logicalDeviceId,
): Uint8Array {
  return encodeDeliveryBody({
    peerKind: Bbp2RoutePeerKind.LogicalDevice,
    peerId: logicalDevicePeerId(target),
    messageKind,
    messageFlags: Bbp2FrameFlag.IdMode,
    messageBody,
  });
}

function presenceNotificationBody(messageBody: Uint8Array): Uint8Array {
  return encodeDeliveryBody({
    peerKind: Bbp2RoutePeerKind.LogicalDevice,
    peerId: logicalDevicePeerId(logicalDeviceId),
    messageKind: Bbp2MessageKind.Presence,
    messageFlags: 0,
    messageBody,
  });
}

function requestIds(): () => Uint8Array {
  let value = 0;
  return () => new Uint8Array(16).fill(++value);
}

function installServer(
  channel: FakeChannel,
  options: {
    dropFirstManifest?: boolean;
    commandError?: Bbp2ErrorCode;
    topLevelCommandError?: boolean;
    presence?: boolean;
    presenceRecovery?: boolean;
    lifecycle?: boolean;
    lifecycleOnly?: boolean;
    mixed?: boolean;
  } = {},
): { stateBody: (body: Uint8Array) => void; presenceBody: (body: Uint8Array) => void; manifestRequestCount: () => number } {
  let serverSequence = 100;
  let manifestRequests = 0;
  let state = hexToBytes('a5000201000202030204a101f4');
  let presence = hexToBytes('a200f401f6');
  const respond = (
    request: ReturnType<typeof decodeDeliveryBody>,
    kind: Bbp2MessageKind,
    flags: number,
    body: Uint8Array,
  ): void => channel.emit(encodeFrame({
    kind: Bbp2MessageKind.Delivery,
    flags: Bbp2FrameFlag.IsResponse,
    sequence: ++serverSequence,
    body: encodeDeliveryBody({
      peerKind: Bbp2RoutePeerKind.LogicalDevice,
      peerId: request.peerId,
      requestId: request.requestId!,
      messageKind: kind,
      messageFlags: flags,
      messageBody: body,
    }),
  }));

  if (options.lifecycle) {
    channel.fieldsResponder = payload => {
      const request = decodeDeliveryBody(decodeFrame(payload).body);
      expect(request.messageFlags).toBe(Bbp2FrameFlag.AckRequired);
      respond(request, Bbp2MessageKind.CommandFields, Bbp2FrameFlag.IsResponse, options.mixed ? mixedFields :
        hexToBytes('a7000101010258204c765bdde27719d7beac22883b160c8b592b22d94844cd90911d3ec6c66a9dbf0301040205410106480000000000000001'));
    };
  }
  channel.responder = payload => {
    const frame = decodeFrame(payload);
    if (frame.kind === Bbp2MessageKind.Hello) {
      channel.emit(encodeFrame({
        kind: Bbp2MessageKind.Hello,
        flags: Bbp2FrameFlag.IsResponse,
        sequence: frame.sequence,
        body: options.lifecycle ? hexToBytes('a60002018102021ac0000cc303190200041902000904')
          : options.lifecycleOnly ? hexToBytes('a60002018102021a40000cc303190200041902000904')
          : options.presenceRecovery ? hexToBytes('a60002018102021a00101cc303190200041902000904')
          : options.presence ? presenceServerHello : serverHello,
      }));
      channel.emit(encodeFrame({
        kind: Bbp2MessageKind.Ack,
        flags: Bbp2FrameFlag.IsResponse,
        sequence: ++serverSequence,
        body: ackBody(frame.sequence),
      }));
      return;
    }
    const request = decodeDeliveryBody(frame.body);
    if (request.messageKind === Bbp2MessageKind.PresenceControl) {
      respond(request, Bbp2MessageKind.Presence, Bbp2FrameFlag.IsResponse, presence);
    } else if (request.messageKind === Bbp2MessageKind.ManifestRequest) {
      manifestRequests += 1;
      if (options.dropFirstManifest && manifestRequests === 1) return;
      respond(request, Bbp2MessageKind.Manifest, Bbp2FrameFlag.IsResponse, options.mixed ? mixedPage : manifestPage);
    } else if (request.messageKind === Bbp2MessageKind.ManifestAccept) {
      respond(request, Bbp2MessageKind.Ack, Bbp2FrameFlag.IsResponse, ackBody(frame.sequence));
    } else if (request.messageKind === Bbp2MessageKind.StateRequest) {
      respond(
        request,
        Bbp2MessageKind.StatePage,
        Bbp2FrameFlag.IsResponse | Bbp2FrameFlag.IdMode,
        options.mixed ? hexToBytes('a5000201000202030204a201f402f4') : state,
      );
    } else if (request.messageKind === Bbp2MessageKind.Command) {
      if (options.commandError !== undefined) {
        if (options.topLevelCommandError) {
          channel.emit(encodeFrame({
            kind: Bbp2MessageKind.Error,
            flags: Bbp2FrameFlag.IsResponse,
            sequence: ++serverSequence,
            body: errorBody(options.commandError, frame.sequence),
          }));
        } else {
          respond(
            request,
            Bbp2MessageKind.Error,
            Bbp2FrameFlag.IsResponse,
            errorBody(options.commandError, frame.sequence),
          );
        }
      } else {
        respond(request, Bbp2MessageKind.Ack, Bbp2FrameFlag.IsResponse, ackBody(frame.sequence));
      }
    }
  };
  return {
    stateBody: body => { state = body; },
    presenceBody: body => { presence = body; },
    manifestRequestCount: () => manifestRequests,
  };
}

function kinds(channel: FakeChannel, start: number): number[] {
  return channel.published.slice(start).map(frame => decodeDeliveryBody(decodeFrame(frame).body).messageKind);
}

describe('Cloud CommandFields contract', () => {
  const manifest = { revision: 1, fingerprint: mixedFingerprint, fields: decodeManifestPageBody(mixedPage).fields };

  it('keeps the declaration outside the Manifest and matches the PG and device byte vectors', () => {
    const token = '000102030405060708090a0b0c0d0e0f';
    expect(bytesToHex(encodeCommandFieldsQuery(1, mixedFingerprint, hexToBytes(token))))
      .toBe('a400010101025820' + mixedFingerprint + '0350' + token);
    expect(decodeCommandFieldsBody(mixedFields, manifest)).toEqual({
      generation: '0000000000000001', epoch: 1, bitmap: Uint8Array.of(1), enabledIds: new Set([1]),
    });
    // No PG physical generation on the device -> Broker attestation.
    const raw = hexToBytes('a600010101025820' + mixedFingerprint + '03010402054101');
    expect(() => decodeCommandFieldsBody(raw, manifest)).toThrow();
    expect(() => encodeCommandFieldsQuery(1, mixedFingerprint, new Uint8Array(16))).toThrow();
  });

  it('ranks sparse uint16 IDs numerically across all fields, independently of declaration order', () => {
    const body = hexToBytes('a700010101025820' + mixedFingerprint + '0301040305410606480000000000000001');
    const fields = [65535, 1, 4096].map(id => ({ ...manifest.fields[0], id, key: 'p' + id }));
    fields[1].access = 1; // Not eligible, but consumes rank zero.
    for (const order of [fields, [...fields].reverse(), [fields[1], fields[0], fields[2]]]) {
      const ids = order.map(f => f.id);
      const result = decodeCommandFieldsBody(body, { ...manifest, fields: order });
      expect([...result.enabledIds]).toEqual([4096, 65535]);
      expect(order.map(f => f.id)).toEqual(ids);
    }
    for (const id of [0, 65536, 4096, 65535]) {
      const invalid = [fields[0], { ...fields[0], id }, fields[2]];
      expect(() => decodeCommandFieldsBody(body, { ...manifest, fields: invalid })).toThrow(/ID/);
    }
  });

  it('treats bit 31 as an unsigned feature and never widens old Hello masks', () => {
    expect(BBP2_FEATURE_COMMAND_FIELDS).toBe(2147483648);
    expect(bytesToHex(encodeAppHelloBody(512, 4, true, true))).toBe('a60001018102021ac0fb1cc303190200041902000904');
    expect(bytesToHex(encodeAppHelloBody(512, 4, true))).toBe('a60001018102021a40fb1cc303190200041902000904');
    expect(decodeServerHelloBody(hexToBytes('a60002018102021ac0000cc303190200041902000904')).features)
      .toBe(0xc0000cc3);
    expect(() => decodeServerHelloBody(hexToBytes('a60002018102021a80000cc303190200041902000904'))).toThrow();
    expect(() => decodeServerHelloBody(hexToBytes('a60002018102021affffffff03190200041902000904'))).toThrow();
    expect(() => encodeAppHelloBody(153, 4, true, true)).toThrow();
  });

  it('fits all 256 fields in one Delivery, including id 256 and exact bigint generation', () => {
    const fields = Array.from({ length: 256 }, (_, i) => ({ ...manifest.fields[0], id: i + 1, key: 'p' + i }));
    const declaration = hexToBytes('a70001011affffffff025820' + mixedFingerprint +
      '031affffffff04190100055820' + 'ff'.repeat(32) + '06487fffffffffffffff');
    const frame = encodeFrame({ kind: Bbp2MessageKind.Delivery, flags: 2, sequence: 1,
      body: encodeDeliveryBody({ peerKind: 0, peerId: logicalDevicePeerId(logicalDeviceId),
        requestId: new Uint8Array(16).fill(3), messageKind: Bbp2MessageKind.CommandFields,
        messageFlags: 2, messageBody: declaration }) });
    expect(frame).toHaveLength(154);
    const result = decodeCommandFieldsBody(decodeDeliveryBody(decodeFrame(frame).body).messageBody,
      { ...manifest, revision: 0xffffffff, fields });
    expect(result.generation).toBe('7fffffffffffffff');
    expect(result.bitmap).toEqual(new Uint8Array(32).fill(255));
  });

  it('rejects partial, ambiguous or mismatched tables atomically', () => {
    const head = 'a700010101025820' + mixedFingerprint;
    const end = '06480000000000000001';
    for (const hex of [
      head + '03000402054101' + end, head + '03010401054101' + end,
      head + '030104020540' + end, head + '03010402054105' + end,
      head + '0301040205420100' + end, head + '03010402054101' + end + '00',
      head + '0301040205410106480000000000000000', head + '0301040205410106488000000000000000',
      head + '03010402054101' + end.replace('06', '05'),
    ]) expect(() => decodeCommandFieldsBody(hexToBytes(hex), manifest)).toThrow();
    expect(() => decodeCommandFieldsBody(mixedFields, { ...manifest, revision: 2 })).toThrow();
    expect(() => decodeCommandFieldsBody(mixedFields, { ...manifest, fingerprint: '00'.repeat(32) })).toThrow();
    const wrongKind = { ...manifest, fields: decodeManifestPageBody(manifestPage).fields };
    expect(() => decodeCommandFieldsBody(hexToBytes(head + '03010402054103' + end), wrongKind)).toThrow();
  });
});

function answerFields(channel: FakeChannel, bytes: Uint8Array, body: Uint8Array, kind = Bbp2MessageKind.CommandFields) {
  const delivery = decodeDeliveryBody(decodeFrame(bytes).body);
  channel.emit(encodeFrame({ kind: Bbp2MessageKind.Delivery, flags: 2, sequence: 600,
    body: encodeDeliveryBody({ ...delivery, messageKind: kind, messageFlags: 2, messageBody: body }) }));
}

describe('Cloud property acceptance and optional results', () => {
  function syntheticMqtt(accountId: string): AccountConnectionResponse['mqtt'] {
    const clientId = `appu-${accountId}-a1b2c3d4`;
    return {
      host: 'mqtt.example.test', port: 443, protocol: 'wss', url: 'wss://mqtt.example.test/mqtt', path: '/mqtt',
      clientId, username: `appu_${accountId}`, password: 'jwt', expiresIn: 600,
      publishTopic: `/device/${clientId}/s`, subscribeTopic: `/device/${clientId}/r`, keepalive: 60, clean: true,
    };
  }

  it.each([undefined, 0, '1', true, 2])('does not offer the extension for an unverified route version %s', async version => {
    const channel = new FakeChannel();
    installServer(channel);
    const profile = vi.fn(() => () => ({ grant: {}, device: {} }));
    const client = new DeviceV2AccountClient(async () => ({
      commandFieldsVersion: version, account: { accountId: 'owner', tenantId: 'tenant' },
      shard: { shard_id: 0, route_version: 1 }, wire: 'bbp2', protocolVersion: 2,
      transport: 'websocket', mqtt: syntheticMqtt('owner'),
    } satisfies AccountConnectionResponse & { commandFieldsVersion: typeof version }),
    async () => channel, { commandAccess: profile });
    try {
      await client.start();
      expect(profile).not.toHaveBeenCalled();
      expect(bytesToHex(decodeFrame(channel.published[0]).body)).toBe('a60001018102021a00fb1cc303190200041902000904');
      await client.command(logicalDeviceId, 'power', true);
      expect(kinds(channel, 1)).toEqual([2, 6, 0x10, 0x12]);
    } finally { await client.stop(); }
  });

  it.each(['mixed-pool', 'no-echo', 'bit30-only', 'partial-route'])(
    'keeps a pilot account usable with %s and never queries a legacy peer', async mode => {
      const channel = new FakeChannel();
      installServer(channel, { lifecycleOnly: mode === 'bit30-only' });
      const scope = { grant: {}, device: {} };
      const client = new DeviceV2AccountClient(async () => ({
        ...(mode === 'mixed-pool' ? {} : { commandFieldsVersion: 1 }),
        account: { accountId: 'owner', tenantId: 'tenant' },
        shard: { shard_id: null, route_version: mode === 'partial-route' ? 1 : null },
        wire: 'bbp2', protocolVersion: 2, transport: 'websocket', mqtt: { expiresIn: 600 },
      } as AccountConnectionResponse), async () => channel, { commandAccess: () => () => scope });
      try {
        await client.start();
        const offer = mode === 'no-echo' || mode === 'bit30-only';
        expect(bytesToHex(decodeFrame(channel.published[0]).body)).toBe(offer
          ? 'a60001018102021ac0fb1cc303190200041902000904' : 'a60001018102021a00fb1cc303190200041902000904');
        await expect(client.command(logicalDeviceId, 'power', true)).resolves.toEqual({ acknowledgedSequence: 5 });
        expect(kinds(channel, 1)).toEqual([2, 6, 0x10, 0x12]);
      } finally { await client.stop(); }
    });

  it('chooses ordinary and Checked on one manifest before sending either value', async () => {
    const channel = new FakeChannel();
    installServer(channel, { lifecycle: true, mixed: true });
    const scope = { grant: {}, device: {} };
    const session = new DeviceV2Session(channel, undefined, { commandScope: () => scope, requestId: requestIds() });
    try {
      await session.start();
      await session.ensureReady(logicalDeviceId);
      const fields = session.store.snapshot(logicalDeviceId).manifest!.fields;
      const legacy = channel.responder!;
      channel.responder = bytes => {
        const frame = decodeFrame(bytes);
        const request = decodeDeliveryBody(frame.body);
        if (request.messageKind !== Bbp2MessageKind.PropertyCommand) return legacy(bytes);
        const { token } = decodePropertyCommandBody(request.messageBody, fields);
        const query = decodeDeliveryBody(decodeFrame(channel.published.at(-2)!).body);
        expect(query.requestId).not.toEqual(request.requestId);
        expect(query.messageBody).toEqual(encodeCommandFieldsQuery(1, mixedFingerprint, token));
        channel.emit(encodeFrame({ kind: Bbp2MessageKind.Delivery, flags: 2, sequence: 520,
          body: encodeDeliveryBody({ ...request, messageKind: Bbp2MessageKind.Ack, messageFlags: 2,
            messageBody: encodeAckBody(frame.sequence, undefined, token) }) }));
      };
      await session.command(logicalDeviceId, 'power', true);
      await session.command(logicalDeviceId, 'check', false);
      expect(kinds(channel, 4)).toEqual([0x41, 0x3f, 0x41, 0x12]);
      expect(bytesToHex(decodeDeliveryBody(decodeFrame(channel.published.at(-1)!).body).messageBody)).toBe('a102f4');
      expect(session.commandFeedback(logicalDeviceId, 'power')?.phase).toBe('accepted');
      expect(session.commandFeedback(logicalDeviceId, 'check')).toBeUndefined();
    } finally { await session.close(); }
  });

  it('checks a trusted pilot connection and fences feedback across a real account reset', async () => {
    const channels: FakeChannel[] = [];
    const changed = vi.fn();
    const scope = { grant: {}, device: {} };
    let accountId = 'owner';
    const profile = vi.fn(({ account }: Pick<AccountConnectionResponse, 'account' | 'shard'>) =>
      account.accountId === 'owner' ? () => scope : undefined);
    const client = new DeviceV2AccountClient(async () => ({
      commandFieldsVersion: accountId === 'owner' ? 1 : undefined,
      account: { accountId, tenantId: 'tenant' }, shard: { shard_id: null, route_version: null },
      wire: 'bbp2', protocolVersion: 2, transport: 'websocket', mqtt: syntheticMqtt(accountId),
    } satisfies AccountConnectionResponse & { commandFieldsVersion?: number }), async () => {
      const channel = new FakeChannel();
      channels.push(channel);
      installServer(channel, { lifecycle: accountId === 'owner' });
      return channel;
    }, { commandAccess: profile, onCommandFeedback: changed });
    try {
      await client.start();
      await client.ensureReady(logicalDeviceId);
      const fields = client.snapshot(logicalDeviceId).manifest!.fields;
      const original = channels[0]!;
      let late!: () => void;
      original.responder = bytes => {
        const frame = decodeFrame(bytes);
        const request = decodeDeliveryBody(frame.body);
        const { token } = decodePropertyCommandBody(request.messageBody, fields);
        const reply = (messageKind: Bbp2MessageKind, messageFlags: number, messageBody: Uint8Array) =>
          original.emit(encodeFrame({ kind: Bbp2MessageKind.Delivery, flags: 2, sequence: 221,
            body: encodeDeliveryBody({ ...request, messageKind, messageFlags, messageBody }) }));
        late = () => reply(Bbp2MessageKind.CommandResult, 0, encodeCommandResultBody(token, frame.sequence, 1, { reason: 6 }));
        reply(Bbp2MessageKind.Ack, 2, encodeAckBody(frame.sequence, undefined, token));
      };
      await client.command(logicalDeviceId, 'power', true);
      expect(profile).toHaveBeenCalledWith({ account: { accountId, tenantId: 'tenant' }, shard: { shard_id: null, route_version: null } });
      expect(client.commandFeedback(logicalDeviceId, 'power')).toEqual({ phase: 'accepted', target: true });
      expect(changed).toHaveBeenCalledWith(logicalDeviceId);
      await client.reset();
      accountId = 'other';
      await client.start();
      late();
      expect(client.commandFeedback(logicalDeviceId, 'power')).toBeUndefined();
      await expect(client.command(logicalDeviceId, 'power', true)).resolves.toEqual({ acknowledgedSequence: 5 });
      expect(decodeDeliveryBody(decodeFrame(channels[1].published.at(-1)!).body).messageKind).toBe(Bbp2MessageKind.Command);
    } finally { await client.stop(); }
  });

  async function open() {
    const channel = new FakeChannel();
    installServer(channel, { lifecycle: true });
    const scope = { grant: {}, device: {} };
    const changed = vi.fn();
    const session = new DeviceV2Session(channel, undefined, {
      requestId: requestIds(), onCommandFeedback: changed,
      commandScope: (id, fp, key) => id === logicalDeviceId && key === 'power' && fp.length === 64
        ? scope : undefined,
    });
    await session.start();
    expect(bytesToHex(decodeFrame(channel.published[0]!).body)).toBe('a60001018102021ac0fb1cc303190200041902000904');
    await session.ensureReady(logicalDeviceId);
    const fields = session.store.snapshot(logicalDeviceId).manifest!.fields;
    const field = fields[0]!;
    const feedback = () => session.commandFeedback(logicalDeviceId, 'power');
    let next = 300;
    function exchange(payload: Uint8Array) {
      const frame = decodeFrame(payload);
      const r = decodeDeliveryBody(frame.body);
      expect(r.messageKind).toBe(Bbp2MessageKind.PropertyCommand);
      expect(r.messageFlags).toBe(Bbp2FrameFlag.AckRequired | Bbp2FrameFlag.IdMode);
      const { token, values } = decodePropertyCommandBody(r.messageBody, fields);
      const emit = (kind: Bbp2MessageKind, flags: number, body: Uint8Array, overrides = {}) =>
        channel.emit(encodeFrame({ kind: Bbp2MessageKind.Delivery, flags: Bbp2FrameFlag.IsResponse,
          sequence: ++next, body: encodeDeliveryBody({ ...r, messageKind: kind,
            messageFlags: flags, messageBody: body, ...overrides }) }));
      const accept = (ack = encodeAckBody(frame.sequence, 2, token)) =>
        emit(Bbp2MessageKind.Ack, Bbp2FrameFlag.IsResponse, ack);
      const result = (actual?: boolean, reason?: number, ids = false) =>
        emit(Bbp2MessageKind.CommandResult, ids ? Bbp2FrameFlag.IdMode : 0, encodeCommandResultBody(
          token, frame.sequence, reason ? DeviceV2CommandResultStatus.Failed : DeviceV2CommandResultStatus.Succeeded,
          { ...(actual === undefined ? {} : { actual: { field, value: actual } }), reason }, ids));
      return { emit, accept, result, token, sequence: frame.sequence, target: values['power']!.value };
    }
    const requests: ReturnType<typeof exchange>[] = [];
    channel.responder = bytes => { const request = exchange(bytes); requests.push(request); request.accept(); };
    const send = (value: boolean) => session.command(logicalDeviceId, 'power', value);
    return { session, channel, requests, feedback, changed, send, exchange, field, scope };
  }

  it.each([Bbp2ErrorCode.NegotiationRequired, Bbp2ErrorCode.UnsupportedMessage])(
    'uses the original command only after a correlated negative capability response %s', async code => {
      const { session, channel, send, feedback } = await open();
      const start = channel.published.length;
      channel.fieldsResponder = bytes => answerFields(channel, bytes, errorBody(code, decodeFrame(bytes).sequence),
        Bbp2MessageKind.Error);
      channel.responder = bytes => answerFields(channel, bytes, ackBody(decodeFrame(bytes).sequence), Bbp2MessageKind.Ack);
      await expect(send(true)).resolves.toEqual({ acknowledgedSequence: 6 });
      expect(kinds(channel, start)).toEqual([0x41, 0x12]);
      expect(feedback()).toBeUndefined();
      await session.close();
    });

  it.each(['grant', 'target', 'retired', 'manifest', 'wrong-peer', 'authorization', 'malformed'])(
    'never writes either command after %s invalidates the query', async mode => {
      const { session, channel, send, scope } = await open();
      const start = channel.published.length;
      const answer = channel.fieldsResponder!;
      channel.fieldsResponder = bytes => {
        if (mode === 'grant') scope.grant = {};
        if (mode === 'target') scope.device = {};
        if (mode === 'retired') session.retireCommandFeedback(logicalDeviceId);
        if (mode === 'manifest') session.store.invalidate(logicalDeviceId);
        if (mode === 'malformed') return answerFields(channel, bytes, hexToBytes('a0'));
        if (mode === 'authorization') return answerFields(channel, bytes,
          errorBody(Bbp2ErrorCode.AuthenticationRequired, decodeFrame(bytes).sequence), Bbp2MessageKind.Error);
        if (mode === 'wrong-peer') {
          const frame = decodeFrame(bytes);
          const request = decodeDeliveryBody(frame.body);
          channel.emit(encodeFrame({ kind: Bbp2MessageKind.Delivery, flags: 2, sequence: 540,
            body: encodeDeliveryBody({ ...request, peerId: new Uint8Array(16).fill(66), messageFlags: 2,
              messageKind: Bbp2MessageKind.Error, messageBody: errorBody(Bbp2ErrorCode.UnsupportedMessage, frame.sequence) }) }));
          return;
        }
        return answer(bytes);
      };
      await expect(send(true)).rejects.toThrow();
      expect(kinds(channel, start)).toEqual([0x41]);
      await session.close();
    });

  it('does not use the query Route id for the command even if the id source repeats', async () => {
    const channel = new FakeChannel();
    installServer(channel, { lifecycle: true, mixed: true });
    let id = 0;
    const scope = { grant: {}, device: {} };
    const session = new DeviceV2Session(channel, undefined, {
      commandScope: () => scope, requestId: () => new Uint8Array(16).fill(Math.min(4, ++id)),
    });
    try {
      await session.start();
      await session.ensureReady(logicalDeviceId);
      await expect(session.command(logicalDeviceId, 'power', true)).rejects.toThrow('CommandFields Route identity was reused');
      expect(kinds(channel, 4)).toEqual([0x41]);
    } finally { await session.close(); }
  });

  it('does not retry a read-only query under a replaced grant or send the requested value', async () => {
    const { session, channel, send, scope } = await open();
    vi.useFakeTimers();
    try {
      const start = channel.published.length;
      channel.fieldsResponder = () => { scope.grant = {}; };
      const failure = expect(send(true)).rejects.toMatchObject({ code: 'DEVICE_V2_TARGET_UNREACHABLE' });
      await vi.advanceTimersByTimeAsync(6001);
      await failure;
      expect(kinds(channel, start)).toEqual([0x41]);
    } finally { await session.close(); vi.useRealTimers(); }
  });

  it.each(['callback', 'connection'])('does not reopen a stale %s for the same Manifest', async replacement => {
    const { session, channel, send, requests, feedback } = await open();
    await send(true);
    const ordinary = channel.fieldsResponder!;
    const fp = session.store.snapshot(logicalDeviceId).manifest!.fingerprint;
    const checked = 'a700010101025820' + fp + (replacement === 'callback'
      ? '0302040205410006480000000000000001' : '0301040205410006480000000000000002');
    channel.fieldsResponder = bytes => answerFields(channel, bytes, hexToBytes(checked));
    channel.responder = bytes => answerFields(channel, bytes, ackBody(decodeFrame(bytes).sequence), Bbp2MessageKind.Ack);
    const start = channel.published.length;
    await send(false);
    expect(kinds(channel, start)).toEqual([0x41, 0x12]);
    requests[0].result(true);
    expect(feedback()).toBeUndefined();
    channel.fieldsResponder = ordinary;
    await expect(send(true)).rejects.toThrow('Stale CommandFields generation');
    expect(kinds(channel, start)).toEqual([0x41, 0x12, 0x41]);
    await session.close();
  });

  it('settles on acceptance alone and observes a same-value result without writing reported State', async () => {
    const { session, requests, feedback, changed, send } = await open();
    const snapshot = session.store.snapshot(logicalDeviceId);
    const ack = await send(true);
    expect(ack.acceptedToken).toEqual(requests[0].token);
    expect(requests[0].target).toBe(true);
    expect(feedback()).toEqual({ phase: 'accepted', target: true });
    expect(changed).toHaveBeenCalledOnce();
    expect(session.store.snapshot(logicalDeviceId)).toEqual(snapshot);
    ack.acceptedToken!.fill(0); // caller does not own the session's token
    requests[0].result(true);
    requests[0].result(true);
    requests[0].result(false, 6);
    expect(feedback()).toEqual({ phase: 'succeeded', target: true, actual: true });
    expect(changed).toHaveBeenCalledTimes(2);
    expect(session.store.snapshot(logicalDeviceId)).toEqual(snapshot);
    await session.close();
    expect(feedback()).toBeUndefined();
  });

  it('corrects from explicit actual only and fences an earlier result after the next acceptance', async () => {
    const { session, requests, send, feedback } = await open();
    await send(true);
    await send(true);
    expect(requests[1].token).not.toEqual(requests[0].token);
    requests[0].result(false, 6);
    expect(feedback()).toEqual({ phase: 'accepted', target: true });
    requests[1].result(false, 6, true);
    expect(feedback()).toEqual({ phase: 'failed', target: true, actual: false, reason: 6 });
    await send(false);
    requests[2].result(undefined, 8);
    expect(feedback()).toEqual({ phase: 'failed', target: false, reason: 8 });
    expect(feedback()).not.toHaveProperty('actual');
    await session.close();
  });

  it.each([true, false])('correlates same-turn frames without letting a result settle the ACK (result first %s)', async first => {
    const { session, channel, send, exchange, feedback } = await open();
    channel.responder = bytes => {
      const request = exchange(bytes);
      if (first) {
        request.result(false, 6);
        expect(feedback()).toBeUndefined();
      }
      request.accept();
      if (!first) request.result(false, 6);
    };
    await expect(send(true)).resolves.toMatchObject({ acknowledgedSequence: 6 });
    expect(feedback()).toEqual({ phase: 'failed', target: true, actual: false, reason: 6 });
    await session.close();
  });

  it('rejects unrelated, malformed and wrong-field results and retires on grant or target changes', async () => {
    const { session, channel, send, requests, field, feedback, scope } = await open();
    await send(true);
    const { token, sequence, emit } = requests[0];
    const valid = encodeCommandResultBody(token, sequence, 1, { reason: 6 });
    const kind = Bbp2MessageKind.CommandResult;
    emit(kind, 4, valid, { peerId: new Uint8Array(16).fill(99) });
    emit(kind, 4, valid, { requestId: new Uint8Array(16).fill(99) });
    emit(kind, 4, valid, { requestId: undefined });
    emit(kind, 2, valid);
    emit(kind, 4, ackBody(sequence));
    emit(kind, 4, encodeCommandResultBody(token, sequence + 1, 1, { reason: 6 }));
    emit(kind, 4, encodeCommandResultBody(new Uint8Array(16).fill(99), sequence, 1, { reason: 6 }));
    emit(kind, 0, encodeCommandResultBody(token, sequence, 0,
      { actual: { field: { ...field, key: 'other' }, value: false } }, false));
    channel.emit(encodeFrame({ kind: Bbp2MessageKind.Delivery, flags: 2, sequence: 400,
      body: notificationBody(Bbp2MessageKind.Patch, hexToBytes('a30000010302a101f5')) }));
    expect(session.store.snapshot(logicalDeviceId).stateRevision).toBe(3);
    expect(feedback()).toEqual({ phase: 'accepted', target: true });
    scope.grant = {};
    requests[0].result(false);
    expect(feedback()).toBeUndefined();
    await send(false);
    scope.device = {};
    requests[1].result(true);
    expect(feedback()).toBeUndefined();
    await send(true);
    session.store.clear(logicalDeviceId);
    requests[2].result(false);
    expect(feedback()).toBeUndefined();
    expect(session.state).toBe('ready');
    await session.close();
  });

  it.each(['ordinary', 'sequence', 'token', 'retired'])('never downgrades or replays after a %s ACK mismatch', async mode => {
    const { session, channel, send, exchange, feedback } = await open();
    const before = channel.published.length;
    channel.responder = bytes => {
      const r = exchange(bytes);
      if (mode === 'retired') session.retireCommandFeedback(logicalDeviceId);
      r.accept(encodeAckBody(r.sequence + Number(mode === 'sequence'), undefined,
        mode === 'ordinary' ? undefined : mode === 'token' ? new Uint8Array(16).fill(55) : r.token));
    };
    await expect(send(true)).rejects.toBeInstanceOf(DeviceV2CommandOutcomeUnknownError);
    expect(kinds(channel, before)).toEqual([0x41, 0x3f]);
    expect(feedback()).toBeUndefined();
    await session.close();
  });

  it('reuses the exact Route on retry, then drops an orphan result without completing or replaying the command', async () => {
    const { session, channel, send, exchange, feedback } = await open();
    vi.useFakeTimers();
    try {
      const before = channel.published.length;
      channel.responder = bytes => exchange(bytes).result(true);
      const failure = expect(send(true)).rejects.toMatchObject({ stage: 'reply-timeout', publishAttempts: 2 });
      await vi.advanceTimersByTimeAsync(12001);
      await failure;
      expect(kinds(channel, before)).toEqual([0x41, 0x3f, 0x3f]);
      expect(channel.published[before + 1]).toEqual(channel.published[before + 2]);
      exchange(channel.published[before + 1]).accept();
      await vi.advanceTimersByTimeAsync(6001);
      expect(kinds(channel, before)).toEqual([0x41, 0x3f, 0x3f]);
      expect(feedback()).toBeUndefined();
    } finally { await session.close(); vi.useRealTimers(); }
  });

  it('does not retry after the capability changes while the ACK is outstanding', async () => {
    const { session, channel, send, scope, feedback } = await open();
    vi.useFakeTimers();
    try {
      const before = channel.published.length;
      channel.responder = () => { scope.device = {}; };
      const failure = expect(send(false)).rejects.toMatchObject({ stage: 'target-lost', publishAttempts: 1 });
      await vi.advanceTimersByTimeAsync(6001);
      await failure;
      expect(kinds(channel, before)).toEqual([0x41, 0x3f]);
      expect(feedback()).toBeUndefined();
    } finally { await session.close(); vi.useRealTimers(); }
  });

  it('settles malformed command errors as unknown and releases the pending field', async () => {
    const { session, channel, send, exchange, feedback } = await open();
    const normal = channel.responder;
    channel.responder = bytes => exchange(bytes).emit(Bbp2MessageKind.Error, 2, hexToBytes('a0'));
    await expect(send(true)).rejects.toMatchObject({ stage: 'reply-invalid', publishAttempts: 1 });
    expect(feedback()).toBeUndefined();
    channel.responder = normal;
    await expect(send(false)).resolves.toHaveProperty('acceptedToken');
    await session.close();
  });

  it('does not turn a rejected property request into a new legacy command', async () => {
    const { session, channel, send, exchange, feedback } = await open();
    const before = channel.published.length;
    channel.responder = bytes => {
      const r = exchange(bytes);
      r.emit(Bbp2MessageKind.Error, 2, errorBody(Bbp2ErrorCode.NegotiationRequired, r.sequence));
    };
    await expect(send(true)).rejects.toMatchObject({ code: Bbp2ErrorCode.NegotiationRequired });
    expect(kinds(channel, before)).toEqual([0x41, 0x3f]);
    expect(feedback()).toBeUndefined();
    await session.close();
  });

  it.each(['no-profile', 'old-broker', 'lifecycle-only', 'unverified-field', 'local-view'])('keeps the original command for %s', async mode => {
    const channel = new FakeChannel();
    installServer(channel, {
      lifecycle: mode !== 'old-broker' && mode !== 'lifecycle-only', lifecycleOnly: mode === 'lifecycle-only',
    });
    const session = new DeviceV2Session(channel, undefined, { requestId: requestIds(),
      commandScope: mode === 'no-profile' ? undefined
        : () => mode === 'unverified-field' ? undefined : { grant: {}, device: {} } });
    await session.start();
    await expect(session.command(logicalDeviceId, 'power', true, mode === 'local-view'))
      .resolves.toEqual({ acknowledgedSequence: 5 });
    expect(decodeDeliveryBody(decodeFrame(channel.published.at(-1)!).body).messageKind).toBe(Bbp2MessageKind.Command);
    expect(session.commandFeedback(logicalDeviceId, 'power')).toBeUndefined();
    await session.close();
  });
});

describe('DeviceV2Session', () => {
  it('does not infer an opaque or UUID card from an unbound inbound peer even with the account adapter', async () => {
    const id = 'device_ASNFZ4mrze8BI0VniavN7w', channel = new FakeChannel(); installServer(channel, { presence: true });
    const store = new DeviceV2Store(undefined, undefined, isLogicalDeviceReferenceId);
    const session = new DeviceV2Session(channel, store, { peerId: accountLogicalDevicePeerId });
    await session.start();
    channel.emit(encodeFrame({ kind: Bbp2MessageKind.Delivery, flags: Bbp2FrameFlag.IsResponse, sequence: 201,
      body: encodeDeliveryBody({ peerKind: Bbp2RoutePeerKind.LogicalDevice, peerId: accountLogicalDevicePeerId(id),
        messageKind: Bbp2MessageKind.Presence, messageFlags: 0, messageBody: hexToBytes('a200f50101') }) }));
    expect(session.state).toBe('closed');
    expect(store.snapshot(id).cloudReachable).toBeNull();
    expect(store.snapshot(logicalDeviceId).cloudReachable).toBeNull();
    expect(channel.published).toHaveLength(1);
    await session.close();
  });
  it('keeps opaque Cloud routing opt-in, correlates ACK by exact request and peer, and preserves the original card on State notifications', async () => {
    const id = 'device_ASNFZ4mrze8BI0VniavN7w';
    const channel = new FakeChannel(); installServer(channel);
    const store = new DeviceV2Store(undefined, undefined, isLogicalDeviceReferenceId);
    const session = new DeviceV2Session(channel, store, { requestId: requestIds(), peerId: accountLogicalDevicePeerId });
    await session.start();
    await session.ensureReady(id);
    expect(store.snapshot(id).manifestAccepted).toBe(true);
    await expect(session.command(id, 'power', true)).resolves.toMatchObject({ acknowledgedSequence: expect.any(Number) });
    channel.emit(encodeFrame({ kind: Bbp2MessageKind.Delivery, flags: Bbp2FrameFlag.IsResponse, sequence: 201,
      body: encodeDeliveryBody({ peerKind: Bbp2RoutePeerKind.LogicalDevice, peerId: accountLogicalDevicePeerId(id),
        messageKind: Bbp2MessageKind.Patch, messageFlags: Bbp2FrameFlag.IdMode,
        messageBody: hexToBytes('a30000010302a101f5') }) }));
    expect(store.snapshot(id).values['power']?.value).toBe(true);
    expect(store.snapshot(logicalDeviceId).stateRevision).toBeNull();
    const respond = channel.responder!;
    channel.responder = payload => {
      const frame = decodeFrame(payload), request = decodeDeliveryBody(frame.body);
      if (request.messageKind !== Bbp2MessageKind.Command) return respond(payload);
      channel.emit(encodeFrame({ kind: Bbp2MessageKind.Delivery, flags: Bbp2FrameFlag.IsResponse, sequence: 202,
        body: encodeDeliveryBody({ ...request, peerId: new Uint8Array(16).fill(9), messageKind: Bbp2MessageKind.Ack,
          messageFlags: Bbp2FrameFlag.IsResponse, messageBody: ackBody(frame.sequence) }) }));
    };
    await expect(session.command(id, 'power', false)).rejects.toMatchObject({
      code: 'DEVICE_V2_COMMAND_OUTCOME_UNKNOWN', stage: 'reply-invalid', publishAttempts: 1,
    });
    await session.close();
    expect(store.snapshot(id).stateFresh).toBe(false);

    const strictChannel = new FakeChannel(); installServer(strictChannel);
    const strict = new DeviceV2Session(strictChannel);
    await strict.start();
    expect(() => strict.ensureReady(id)).toThrow('logical device identity');
    expect(strictChannel.published).toHaveLength(1);
    await strict.close();
    expect(() => logicalDevicePeerId(id)).toThrow();
  });
  it('a typed Internal telemetry renewal stays on the ready session without retrying or sending a Command', async () => {
    vi.useFakeTimers();
    const channel = new FakeChannel();
    installServer(channel);
    const session = new DeviceV2Session(channel, undefined, { requestId: requestIds() });
    try {
      await session.start();
      await session.ensureReady(logicalDeviceId);
      // Pin a read-only telemetry capability in the local fixture; renewal still
      // uses the public lease API and real Session Route/Error codecs below.
      const snapshot = session.store.snapshot(logicalDeviceId);
      vi.spyOn(session.store, 'snapshot').mockReturnValue({ ...snapshot, manifest: {
        ...snapshot.manifest!, fields: [{ ...snapshot.manifest!.fields[0], access: 5, telemetryMinimumIntervalMs: 1000 }],
      } });
      const respond = channel.responder!, errors = vi.fn(), closes = vi.spyOn(channel, 'close');
      session.subscribeErrors(errors);
      let failedSequence: number | undefined;
      channel.responder = payload => {
        const frame = decodeFrame(payload);
        if (frame.kind !== Bbp2MessageKind.Route) return respond(payload);
        const request = decodeDeliveryBody(frame.body);
        if (request.messageKind !== Bbp2MessageKind.TelemetryControl) return respond(payload);
        const renew = encodeTelemetryControlBody({ operation: DeviceV2TelemetryOperation.Renew,
          streamId: 1, epoch: 1, leaseMs: 30000 });
        if (bytesToHex(request.messageBody) === bytesToHex(renew)) {
          failedSequence = frame.sequence;
          channel.emit(encodeFrame({ kind: Bbp2MessageKind.Error, flags: Bbp2FrameFlag.IsResponse,
            sequence: 201, body: errorBody(Bbp2ErrorCode.Internal, frame.sequence) }));
          return;
        }
        expect(request.messageBody).toEqual(encodeTelemetryControlBody({ operation: DeviceV2TelemetryOperation.Open,
          streamId: 1, leaseMs: 30000, intervalMs: 1000, fieldIds: [1] }));
        channel.emit(encodeFrame({ kind: Bbp2MessageKind.Delivery, flags: Bbp2FrameFlag.IsResponse, sequence: 200,
          body: encodeDeliveryBody({ ...request, messageKind: Bbp2MessageKind.TelemetryStatus,
            messageFlags: Bbp2FrameFlag.IsResponse | Bbp2FrameFlag.IdMode,
            messageBody: concat(Uint8Array.of(0xa5, 0, 1),
              Uint8Array.of(1, 1, 2, DeviceV2TelemetryStatusCode.Opened, 3), unsigned(1000),
              Uint8Array.of(4), unsigned(30000)) }) }));
      };
      const count = channel.published.length;
      const lease = await session.openTelemetry(logicalDeviceId, ['power'], 1000);
      await vi.advanceTimersByTimeAsync(10000);
      expect(errors).toHaveBeenCalledOnce();
      expect(errors.mock.calls[0][0]).toBeInstanceOf(DeviceV2RouteError);
      expect(errors.mock.calls[0][0]).toMatchObject({ code: Bbp2ErrorCode.Internal, relatedSequence: failedSequence });
      expect(session.state).toBe('ready');
      expect(lease.snapshot).toMatchObject({ active: false, values: {} });
      await vi.advanceTimersByTimeAsync(60000);
      const frames = channel.published.slice(count).map(decodeFrame);
      expect(frames.map(frame => decodeDeliveryBody(frame.body).messageKind)).toEqual([
        Bbp2MessageKind.TelemetryControl, Bbp2MessageKind.TelemetryControl,
      ]);
      expect(channel.published.map(decodeFrame).filter(frame => frame.kind === Bbp2MessageKind.Hello)).toHaveLength(1);
      expect(closes).not.toHaveBeenCalled();
      expect(errors).toHaveBeenCalledOnce();
    } finally {
      await session.close();
      vi.useRealTimers();
    }
  });

  it('refreshes State without repeating a verified Manifest exchange', async () => {
    const channel = new FakeChannel();
    const server = installServer(channel);
    const session = new DeviceV2Session(channel, undefined, { requestId: requestIds() });
    await session.start();
    await session.ensureReady(logicalDeviceId);
    const count = channel.published.length;
    server.stateBody(hexToBytes('a5000301000202030204a101f5'));
    await session.refresh(logicalDeviceId);
    expect(server.manifestRequestCount()).toBe(1);
    expect(channel.published.slice(count).map(value => decodeDeliveryBody(decodeFrame(value).body).messageKind))
      .toEqual([Bbp2MessageKind.StateRequest]);
    expect(session.store.snapshot(logicalDeviceId).values['power']?.value).toBe(true);
    await session.close();
  });

  it('coalesces concurrent refreshes and waits for State before a Command', async () => {
    const channel = new FakeChannel();
    const server = installServer(channel);
    const session = new DeviceV2Session(channel, undefined, { requestId: requestIds() });
    await session.start();
    await session.ensureReady(logicalDeviceId);
    const respond = channel.responder!, count = channel.published.length;
    let release: (() => void) | undefined;
    channel.responder = payload => {
      if (decodeDeliveryBody(decodeFrame(payload).body).messageKind === Bbp2MessageKind.StateRequest) {
        return new Promise<void>(resolve => { release = () => { void respond(payload); resolve(); }; });
      }
      return respond(payload);
    };
    const first = session.refresh(logicalDeviceId), second = session.refresh(logicalDeviceId);
    const command = session.command(logicalDeviceId, 'power', true);
    await vi.waitFor(() => expect(release).toBeDefined());
    expect(channel.published.slice(count)).toHaveLength(1);
    release!();
    await Promise.all([first, second, command]);
    expect(server.manifestRequestCount()).toBe(1);
    expect(channel.published.slice(count).map(value => decodeDeliveryBody(decodeFrame(value).body).messageKind))
      .toEqual([Bbp2MessageKind.StateRequest, Bbp2MessageKind.Command]);
    await session.close();
  });

  it('registers a refresh before notifying synchronous Store subscribers', async () => {
    const channel = new FakeChannel();
    installServer(channel);
    const session = new DeviceV2Session(channel, undefined, { requestId: requestIds() });
    await session.start();
    await session.ensureReady(logicalDeviceId);
    const count = channel.published.length;
    let nested: Promise<void> | undefined;
    let notified = false;
    const stop = session.store.subscribe((id, snapshot) => {
      if (id !== logicalDeviceId || snapshot.stateFresh || notified) return;
      notified = true;
      nested = session.refresh(logicalDeviceId);
    });
    const first = session.refresh(logicalDeviceId);
    await first;
    expect(notified).toBe(true);
    expect(nested).toBe(first);
    await nested;
    expect(channel.published.slice(count).map(value => decodeDeliveryBody(decodeFrame(value).body).messageKind))
      .toEqual([Bbp2MessageKind.StateRequest]);
    stop();
    await session.close();
  });

  it.each([Bbp2ErrorCode.ManifestConflict, Bbp2ErrorCode.NegotiationRequired])(
    'renegotiates State once on typed server gate invalidation %s', async errorCode => {
    const channel = new FakeChannel();
    const server = installServer(channel);
    const session = new DeviceV2Session(channel, undefined, { requestId: requestIds() });
    await session.start();
    await session.ensureReady(logicalDeviceId);
    const respond = channel.responder!;
    let conflicted = false;
    channel.responder = payload => {
      const frame = decodeFrame(payload), request = decodeDeliveryBody(frame.body);
      if (!conflicted && request.messageKind === Bbp2MessageKind.StateRequest) {
        conflicted = true;
        channel.emit(encodeFrame({ kind: Bbp2MessageKind.Delivery, flags: Bbp2FrameFlag.IsResponse, sequence: 301,
          body: encodeDeliveryBody({ ...request, messageKind: Bbp2MessageKind.Error,
            messageFlags: Bbp2FrameFlag.IsResponse, messageBody: errorBody(errorCode, frame.sequence) }) }));
        return;
      }
      return respond(payload);
    };
    await session.refresh(logicalDeviceId);
    expect(conflicted).toBe(true);
    expect(server.manifestRequestCount()).toBe(2);
    expect(session.store.snapshot(logicalDeviceId).stateFresh).toBe(true);
    await session.close();
  });

  it('coalesces simultaneous inventory and page Presence subscriptions', async () => {
    const channel = new FakeChannel(); installServer(channel, { presence: true });
    const session = new DeviceV2Session(channel, undefined, { requestId: requestIds() });
    await session.start();
    const first = session.subscribePresence(logicalDeviceId), second = session.subscribePresence(logicalDeviceId);
    expect(first).toBe(second);
    await Promise.all([first, second]);
    const requests = channel.published.filter(payload => decodeFrame(payload).kind === Bbp2MessageKind.Route);
    expect(requests).toHaveLength(1);
    await session.close();
  });

  it('requires fresh State after offline-to-online even when the page cache was accepted', async () => {
    const channel = new FakeChannel(), server = installServer(channel);
    const session = new DeviceV2Session(channel, undefined, { requestId: requestIds() });
    await session.start(); await session.ensureReady(logicalDeviceId);
    const cached = session.store.snapshot(logicalDeviceId);
    session.store.applyPresence(logicalDeviceId, { cloudReachable: false, cloudLastSeenAt: 100 });
    session.store.applyPresence(logicalDeviceId, { cloudReachable: true, cloudLastSeenAt: 101 });
    expect(session.store.snapshot(logicalDeviceId)).toMatchObject({
      manifest: cached.manifest, values: cached.values, manifestAccepted: true, stateFresh: false,
    });
    server.stateBody(hexToBytes('a5000101000202030204a101f5')); // Device restart may reset the revision.
    await session.ensureReady(logicalDeviceId);
    expect(session.store.snapshot(logicalDeviceId)).toMatchObject({ stateFresh: true, stateRevision: 1 });
    expect(session.store.snapshot(logicalDeviceId).values['power'].value).toBe(true);
    expect(server.manifestRequestCount()).toBe(1);
    await session.close();
  });

  it.each(['notification', 'subscription'])('fences a pre-reconnect State page from %s before a single Command', async origin => {
    const channel = new FakeChannel(), server = installServer(channel, { presence: true });
    const session = new DeviceV2Session(channel, undefined, { requestId: requestIds() });
    await session.start();
    if (origin === 'notification') await session.subscribePresence(logicalDeviceId);
    session.store.applyPresence(logicalDeviceId, { cloudReachable: true, cloudLastSeenAt: 100 });
    await session.ensureReady(logicalDeviceId);
    const original = channel.responder!;
    let reads = 0, commands = 0;
    channel.responder = async payload => {
      const request = decodeDeliveryBody(decodeFrame(payload).body);
      if (request.messageKind === Bbp2MessageKind.Command) ++commands;
      if (request.messageKind === Bbp2MessageKind.StateRequest && ++reads === 1) {
        if (origin === 'notification') {
          for (const body of ['a200f4011865', 'a200f5011866']) channel.emit(encodeFrame({
            kind: Bbp2MessageKind.Delivery, flags: Bbp2FrameFlag.IsResponse, sequence: 200,
            body: presenceNotificationBody(hexToBytes(body)),
          }));
        } else {
          session.store.applyPresence(logicalDeviceId, {cloudReachable:false,cloudLastSeenAt:101});
          server.presenceBody(hexToBytes('a200f5011866'));
          await session.subscribePresence(logicalDeviceId);
        }
        server.stateBody(hexToBytes('a5000301000202030204a101f5'));
        channel.emit(encodeFrame({kind:Bbp2MessageKind.Delivery,flags:Bbp2FrameFlag.IsResponse,sequence:201,
          body:encodeDeliveryBody({...request,messageKind:Bbp2MessageKind.StatePage,
            messageFlags:Bbp2FrameFlag.IsResponse | Bbp2FrameFlag.IdMode,
            messageBody:hexToBytes('a5000201000202030204a101f4')})}));
        return;
      }
      return original(payload);
    };
    const fresh = session.refresh(logicalDeviceId);
    const command = session.command(logicalDeviceId, 'power', true);
    try {
      await expect(Promise.all([fresh, command])).resolves.toHaveLength(2);
      expect(reads).toBe(2); expect(commands).toBe(1);
      expect(session.store.snapshot(logicalDeviceId)).toMatchObject({stateFresh:true,stateRevision:3});
      expect(session.store.snapshot(logicalDeviceId).values['power'].value).toBe(true);
      expect(server.manifestRequestCount()).toBe(1);
    } finally { await session.close(); }
  });

  it.each([99, 100, 101])('does not restart a State read for stale/duplicate/unchanged online Presence at %i', async seen => {
    const channel = new FakeChannel(); installServer(channel, {presence:true});
    const session = new DeviceV2Session(channel, undefined, {requestId:requestIds()});
    await session.start(); await session.subscribePresence(logicalDeviceId);
    session.store.applyPresence(logicalDeviceId, {cloudReachable:true,cloudLastSeenAt:100});
    await session.ensureReady(logicalDeviceId);
    const original = channel.responder!; let reads = 0;
    channel.responder = payload => {
      if (decodeDeliveryBody(decodeFrame(payload).body).messageKind === Bbp2MessageKind.StateRequest) {
        ++reads;
        channel.emit(encodeFrame({kind:Bbp2MessageKind.Delivery,flags:Bbp2FrameFlag.IsResponse,sequence:200,
          body:presenceNotificationBody(concat(hexToBytes('a200f501'),unsigned(seen)))}));
      }
      return original(payload);
    };
    try { await session.refresh(logicalDeviceId); expect(reads).toBe(1); }
    finally { await session.close(); }
  });

  it('exhausts only the existing one State restart on repeated reconnects without sending a Command', async () => {
    const channel = new FakeChannel(); installServer(channel, {presence:true});
    const session = new DeviceV2Session(channel, undefined, {requestId:requestIds()});
    await session.start(); await session.subscribePresence(logicalDeviceId);
    session.store.applyPresence(logicalDeviceId, {cloudReachable:true,cloudLastSeenAt:100});
    await session.ensureReady(logicalDeviceId);
    const original = channel.responder!; let reads = 0, commands = 0;
    channel.responder = payload => {
      const request = decodeDeliveryBody(decodeFrame(payload).body);
      if (request.messageKind === Bbp2MessageKind.Command) ++commands;
      if (request.messageKind === Bbp2MessageKind.StateRequest) {
        ++reads;
        for (const [online, seen] of [[false,100+reads*2],[true,101+reads*2]] as const) {
          channel.emit(encodeFrame({kind:Bbp2MessageKind.Delivery,flags:Bbp2FrameFlag.IsResponse,sequence:200,
            body:presenceNotificationBody(concat(Uint8Array.of(0xa2,0x00,online?0xf5:0xf4,0x01),unsigned(seen)))}));
        }
      }
      return original(payload);
    };
    const fresh = session.refresh(logicalDeviceId), command = session.command(logicalDeviceId,'power',true);
    try {
      await expect(Promise.all([fresh,command])).rejects.toMatchObject({code:Bbp2ErrorCode.StateConflict});
      expect(reads).toBe(2); expect(commands).toBe(0);
      expect(session.store.snapshot(logicalDeviceId).stateFresh).toBe(false);
    } finally { await session.close(); }
  });

  it.each([
    ['internal', 'route-internal', 1], ['timeout', 'reply-timeout', 2],
    ['network', 'session-ended', 1], ['pending', 'publish-timeout', 1],
    ['rejected', 'publish-rejected', 1],
  ] as const)('labels an unconfirmed Command as unknown after %s, without a fresh request', async (failure, stage, publishAttempts) => {
    const channel = new FakeChannel(); installServer(channel, { commandError: Bbp2ErrorCode.Internal });
    const session = new DeviceV2Session(channel, undefined, { requestId: requestIds(), requestTimeoutMs: 5, routeRetries: 1 });
    await session.start(); await session.ensureReady(logicalDeviceId);
    if (failure !== 'internal') channel.responder = async () => {
      if (failure === 'network') await channel.close();
      if (failure === 'pending') await new Promise<void>(() => {});
      if (failure === 'rejected') throw Error('private native message');
    };
    const result = await session.command(logicalDeviceId, 'power', true).catch(error => error);
    expect(result).toMatchObject({ code: 'DEVICE_V2_COMMAND_OUTCOME_UNKNOWN', stage, publishAttempts });
    expect(JSON.stringify(result)).not.toContain('private');
    const commands = channel.published.filter(payload => {
      const frame = decodeFrame(payload);
      return frame.kind === Bbp2MessageKind.Route && decodeDeliveryBody(frame.body).messageKind === Bbp2MessageKind.Command;
    });
    expect(commands).toHaveLength(failure === 'timeout' ? 2 : 1);
    expect(new Set(commands.map(bytesToHex)).size).toBe(1);
    await session.close();
  });

  it('notifies session retirement before Store listeners can enqueue another read', async () => {
    const channel = new FakeChannel(); installServer(channel);
    const session = new DeviceV2Session(channel, undefined, { requestId: requestIds() });
    await session.start(); await session.ensureReady(logicalDeviceId);
    const states: string[] = [];
    const stop = session.store.subscribe(() => states.push(session.state));
    const count = channel.published.length;
    await session.close();
    expect(states).toEqual(['closed']);
    expect(channel.published).toHaveLength(count);
    stop();
  });

  it.each([Bbp2MessageKind.StatePage, Bbp2MessageKind.Patch] as const)(
    'does not let unsolicited kind %s overwrite a solicited State transfer', async kind => {
      const channel = new FakeChannel(); installServer(channel);
      const session = new DeviceV2Session(channel, undefined, { requestId: requestIds() });
      await session.start(); await session.ensureReady(logicalDeviceId);
      const respond = channel.responder!;
      channel.responder = payload => {
        const frame = decodeFrame(payload);
        if (decodeDeliveryBody(frame.body).messageKind === Bbp2MessageKind.StateRequest) {
          channel.emit(encodeFrame({ kind: Bbp2MessageKind.Delivery, flags: Bbp2FrameFlag.IsResponse, sequence: 401,
            body: notificationBody(kind, hexToBytes(kind === Bbp2MessageKind.StatePage
              ? 'a5000201000202030204a101f4' : 'a30000010202a101f4')) }));
        }
        return respond(payload);
      };
      await session.refresh(logicalDeviceId);
      expect(session.store.snapshot(logicalDeviceId)).toMatchObject({ stateFresh: true, stateRevision: 2 });
      expect(session.state).toBe('ready');
      await session.close();
    },
  );

  it.each([false, true])('newer notifications use at most two read-only snapshots, continuous changes=%s', async continuous => {
    const channel = new FakeChannel(), server = installServer(channel);
    const session = new DeviceV2Session(channel, undefined, { requestId: requestIds() });
    await session.start(); await session.ensureReady(logicalDeviceId);
    const respond = channel.responder!;
    let reads = 0;
    channel.responder = payload => {
      const frame = decodeFrame(payload);
      if (decodeDeliveryBody(frame.body).messageKind === Bbp2MessageKind.StateRequest) {
        ++reads;
        if (reads === 1 || continuous) channel.emit(encodeFrame({ kind: Bbp2MessageKind.Delivery,
          flags: Bbp2FrameFlag.IsResponse, sequence: 400 + reads,
          body: notificationBody(Bbp2MessageKind.Patch, hexToBytes('a30000010302a101f5')) }));
        if (reads === 2 && !continuous) server.stateBody(hexToBytes('a5000301000202030204a101f5'));
      }
      return respond(payload);
    };
    if (continuous) {
      await expect(session.refresh(logicalDeviceId)).rejects.toMatchObject({ code: Bbp2ErrorCode.StateConflict });
      expect(session.store.snapshot(logicalDeviceId).stateFresh).toBe(false);
    } else {
      await session.refresh(logicalDeviceId);
      expect(session.store.snapshot(logicalDeviceId)).toMatchObject({ stateRevision: 3, stateFresh: true });
    }
    expect(reads).toBe(2);
    expect(session.state).toBe('ready');
    await session.close();
  });

  it('offline refresh preserves the entire cached snapshot and sends nothing', async () => {
    const channel = new FakeChannel();
    installServer(channel);
    const session = new DeviceV2Session(channel, undefined, { requestId: requestIds() });
    await session.start();
    await session.ensureReady(logicalDeviceId);
    session.store.applyPresence(logicalDeviceId, { cloudReachable: false, cloudLastSeenAt: 100 });
    const snapshot = session.store.snapshot(logicalDeviceId), count = channel.published.length;
    await expect(session.refresh(logicalDeviceId)).rejects.toMatchObject({ code: 'DEVICE_V2_TARGET_UNREACHABLE' });
    expect(session.store.snapshot(logicalDeviceId)).toEqual(snapshot);
    expect(channel.published).toHaveLength(count);
    await session.close();
  });

  it('does not reconnect the account channel when an offline target needs State resync', async () => {
    const channel = new FakeChannel();
    installServer(channel);
    const session = new DeviceV2Session(channel, undefined, { requestId: requestIds() });
    const errors = vi.fn();
    session.subscribeErrors(errors);
    await session.start();
    await session.ensureReady(logicalDeviceId);
    session.store.applyPresence(logicalDeviceId, { cloudReachable: false, cloudLastSeenAt: 100 });
    const count = channel.published.length;
    channel.emit(encodeFrame({
      kind: Bbp2MessageKind.Delivery,
      flags: Bbp2FrameFlag.IsResponse,
      sequence: 201,
      body: notificationBody(Bbp2MessageKind.Patch, hexToBytes('a30000010402a101f5')),
    }));
    await Promise.resolve();
    expect(session.store.snapshot(logicalDeviceId).stateFresh).toBe(false);
    expect(channel.published).toHaveLength(count);
    expect(errors).not.toHaveBeenCalled();
    expect(session.state).toBe('ready');
    session.store.applyPresence(logicalDeviceId, { cloudReachable: true, cloudLastSeenAt: 101 });
    await session.ensureReady(logicalDeviceId);
    expect(session.store.snapshot(logicalDeviceId).stateFresh).toBe(true);
    await session.close();
  });

  it('known offline presence prevents cached readiness and new Commands without discarding the page', async () => {
    const channel = new FakeChannel();
    installServer(channel, { presence: true });
    const session = new DeviceV2Session(channel, undefined, { requestId: requestIds() });
    await session.start(); await session.ensureReady(logicalDeviceId);
    await session.subscribePresence(logicalDeviceId); // Authority reports offline.
    const cached = session.store.snapshot(logicalDeviceId), count = channel.published.length;
    await expect(session.ensureReady(logicalDeviceId)).rejects.toMatchObject({ code: 'DEVICE_V2_TARGET_UNREACHABLE' });
    await expect(session.command(logicalDeviceId, 'power', true)).rejects.toMatchObject({ code: 'DEVICE_V2_TARGET_UNREACHABLE' });
    expect(channel.published).toHaveLength(count);
    expect(session.store.snapshot(logicalDeviceId).manifest).toEqual(cached.manifest);
    expect(session.store.snapshot(logicalDeviceId).values).toEqual(cached.values);
    session.store.applyPresence(logicalDeviceId, { cloudReachable: true, cloudLastSeenAt: 100 });
    await expect(session.command(logicalDeviceId, 'power', true)).resolves.toBeDefined();
    await session.close();
  });

  it('rechecks reachability after readiness await, before allocating/publishing a Command', async () => {
    const channel = new FakeChannel(); installServer(channel);
    const session = new DeviceV2Session(channel, undefined, { requestId: requestIds() });
    await session.start(); await session.ensureReady(logicalDeviceId);
    session.store.applyPresence(logicalDeviceId, { cloudReachable: true, cloudLastSeenAt: 100 });
    const count = channel.published.length, pending = session.command(logicalDeviceId, 'power', true);
    session.store.applyPresence(logicalDeviceId, { cloudReachable: false, cloudLastSeenAt: 101 });
    await expect(pending).rejects.toMatchObject({ code: 'DEVICE_V2_TARGET_UNREACHABLE' });
    expect(channel.published).toHaveLength(count); await session.close();
  });

  it('offline during a read-only synchronization cannot complete ensureReady successfully', async () => {
    const channel = new FakeChannel(); installServer(channel);
    const session = new DeviceV2Session(channel, undefined, { requestId: requestIds() });
    const respond = channel.responder!;
    channel.responder = payload => {
      const packet = decodeFrame(payload);
      if (packet.kind === Bbp2MessageKind.Route && decodeDeliveryBody(packet.body).messageKind === Bbp2MessageKind.StateRequest) {
        session.store.applyPresence(logicalDeviceId, { cloudReachable: false, cloudLastSeenAt: 101 });
      }
      return respond(payload);
    };
    await session.start();
    await expect(session.ensureReady(logicalDeviceId)).rejects.toMatchObject({ code: 'DEVICE_V2_TARGET_UNREACHABLE' });
    await session.close();
  });

  it('offline after publication does not relabel an in-flight Command as not sent', async () => {
    const channel = new FakeChannel(); installServer(channel);
    const session = new DeviceV2Session(channel, undefined, { requestId: requestIds() });
    await session.start(); await session.ensureReady(logicalDeviceId);
    const respond = channel.responder!;
    channel.responder = payload => {
      if (decodeDeliveryBody(decodeFrame(payload).body).messageKind === Bbp2MessageKind.Command) {
        session.store.applyPresence(logicalDeviceId, { cloudReachable: false, cloudLastSeenAt: 101 });
      }
      return respond(payload);
    };
    await expect(session.command(logicalDeviceId, 'power', true)).resolves.toBeDefined();
    await session.close();
  });

  it('negotiates once, synchronizes a target, commands, and keeps Event separate from State', async () => {
    const channel = new FakeChannel();
    const server = installServer(channel);
    const session = new DeviceV2Session(channel, undefined, { requestId: requestIds() });
    const events = vi.fn();
    session.store.subscribeEvents(events);

    await session.start();
    expect(session.state).toBe('ready');
    await session.ensureReady(logicalDeviceId);
    expect(session.store.snapshot(logicalDeviceId).stateRevision).toBe(2);
    expect(session.store.snapshot(logicalDeviceId).values['power']?.value).toBe(false);

    await expect(session.command(logicalDeviceId, 'power', true)).resolves.toMatchObject({
      acknowledgedSequence: 5,
    });
    channel.emit(encodeFrame({
      kind: Bbp2MessageKind.Delivery,
      flags: Bbp2FrameFlag.IsResponse,
      sequence: 201,
      body: notificationBody(Bbp2MessageKind.Patch, hexToBytes('a30000010302a101f5')),
    }));
    expect(session.store.snapshot(logicalDeviceId).stateRevision).toBe(3);
    expect(session.store.snapshot(logicalDeviceId).values['power']?.value).toBe(true);

    channel.emit(encodeFrame({
      kind: Bbp2MessageKind.Delivery,
      flags: Bbp2FrameFlag.IsResponse,
      sequence: 202,
      body: notificationBody(Bbp2MessageKind.Event, hexToBytes('a102f5')),
    }));
    expect(events).toHaveBeenCalledOnce();
    expect(session.store.snapshot(logicalDeviceId).stateRevision).toBe(3);

    server.stateBody(hexToBytes('a5000501000202030204a101f5'));
    channel.emit(encodeFrame({
      kind: Bbp2MessageKind.Delivery,
      flags: Bbp2FrameFlag.IsResponse,
      sequence: 203,
      body: notificationBody(Bbp2MessageKind.Patch, hexToBytes('a30000010502a101f4')),
    }));
    await vi.waitFor(() => expect(session.store.snapshot(logicalDeviceId).stateRevision).toBe(5));
    expect(session.store.snapshot(logicalDeviceId).stateFresh).toBe(true);

    channel.emit(encodeFrame({
      kind: Bbp2MessageKind.Delivery,
      flags: Bbp2FrameFlag.IsResponse,
      sequence: 204,
      body: notificationBody(
        Bbp2MessageKind.StatePage,
        hexToBytes('a5000001000202030204a101f5'),
      ),
    }));
    expect(session.store.snapshot(logicalDeviceId).stateRevision).toBe(0);
    expect(session.store.snapshot(logicalDeviceId).values['power']?.value).toBe(true);

    channel.emit(encodeFrame({
      kind: Bbp2MessageKind.Delivery,
      flags: Bbp2FrameFlag.IsResponse,
      sequence: 205,
      body: notificationBody(Bbp2MessageKind.Patch, hexToBytes('a30000010102a101f4')),
    }));
    expect(session.store.snapshot(logicalDeviceId).stateRevision).toBe(1);
    expect(session.store.snapshot(logicalDeviceId).values['power']?.value).toBe(false);

    await session.close();
    expect(session.state).toBe('closed');
    expect(session.store.snapshot(logicalDeviceId).stateFresh).toBe(false);
    expect(session.store.snapshot(logicalDeviceId).eventInterrupted).toBe(true);
  });

  it('keeps unsolicited notifications on the routed ble_ logical identity', async () => {
    const channel = new FakeChannel();
    installServer(channel);
    const session = new DeviceV2Session(channel, undefined, { requestId: requestIds() });

    await session.start();
    await session.ensureReady(bleLogicalDeviceId);
    channel.emit(encodeFrame({
      kind: Bbp2MessageKind.Delivery,
      flags: Bbp2FrameFlag.IsResponse,
      sequence: 201,
      body: notificationBody(
        Bbp2MessageKind.Patch,
        hexToBytes('a30000010302a101f5'),
        bleLogicalDeviceId,
      ),
    }));

    expect(session.store.snapshot(bleLogicalDeviceId).stateRevision).toBe(3);
    expect(session.store.snapshot(bleLogicalDeviceId).values['power']?.value).toBe(true);
    expect(session.store.snapshot(logicalDeviceId).stateRevision).toBeNull();
    await expect(session.ensureReady(logicalDeviceId)).rejects.toThrow(/ambiguous/);
  });

  it('keeps the account and other targets ready while a lost watch recovers; old loss cannot retire its replacement', async () => {
    vi.useFakeTimers();
    const channel = new FakeChannel(); installServer(channel, { presenceRecovery: true });
    const session = new DeviceV2Session(channel, undefined, { requestId: requestIds() });
    const other = 'device_22222222-2222-4333-8444-555555555555';
    try {
      await session.start(); await session.ensureReady(logicalDeviceId); await session.ensureReady(other);
      await session.subscribePresence(logicalDeviceId); await session.subscribePresence(other);
      session.store.applyPresence(other, { cloudReachable: true, cloudLastSeenAt: 100 });
      const request = channel.published.map(decodeFrame).filter(f => f.kind === Bbp2MessageKind.Route)
        .map(f => decodeDeliveryBody(f.body)).find(r => r.messageKind === Bbp2MessageKind.PresenceControl)!;
      const loss = encodeFrame({ kind: Bbp2MessageKind.Delivery, flags: 2, sequence: 201,
        body: encodeDeliveryBody({ peerKind: 0, peerId: request.peerId, messageKind: Bbp2MessageKind.PresenceLost,
          messageFlags: 0, messageBody: concat(Uint8Array.of(0xa1, 0, 0x50), request.requestId!) }) });
      channel.emit(loss);
      expect(session.state).toBe('ready');
      expect(session.store.snapshot(logicalDeviceId)).toMatchObject({ cloudReachable: null, cloudPresenceLost: true,
        manifestAccepted: false, stateFresh: false });
      expect(session.store.snapshot(other).manifestAccepted).toBe(true);
      await expect(session.command(other, 'power', true)).resolves.toBeDefined();
      await expect(session.command(logicalDeviceId, 'power', true)).rejects.toThrow(/unreachable/);
      // An HTTP inventory cache must not undo a live watch-loss fence.
      session.store.applyPresence(logicalDeviceId, { cloudReachable: true, cloudLastSeenAt: 100 });
      expect(session.store.snapshot(logicalDeviceId).cloudReachable).toBeNull();
      await vi.advanceTimersByTimeAsync(1001);
      expect(session.store.snapshot(logicalDeviceId).cloudPresenceLost).toBeUndefined();
      expect(session.store.snapshot(logicalDeviceId).cloudReachable).toBe(false);
      channel.emit(loss);
      expect(session.store.snapshot(logicalDeviceId).cloudPresenceLost).toBeUndefined();
      expect(session.state).toBe('ready');
    } finally { await session.close(); vi.useRealTimers(); }
  });

  it('rejects unnegotiated PresenceLost instead of accepting an invented offline state', async () => {
    const channel = new FakeChannel(); installServer(channel, { presence: true });
    const session = new DeviceV2Session(channel, undefined, { requestId: requestIds() });
    await session.start(); await session.subscribePresence(logicalDeviceId);
    channel.emit(encodeFrame({ kind: Bbp2MessageKind.Delivery, flags: 2, sequence: 201,
      body: encodeDeliveryBody({ peerKind: 0, peerId: logicalDevicePeerId(logicalDeviceId), messageKind: Bbp2MessageKind.PresenceLost,
        messageFlags: 0, messageBody: hexToBytes('a1005011111111111111111111111111111111') }) }));
    expect(session.state).toBe('closed'); await session.close();
  });

  it('subscribes and receives Presence without downloading Manifest or State', async () => {
    const channel = new FakeChannel();
    const server = installServer(channel, { presence: true });
    const session = new DeviceV2Session(channel, undefined, { requestId: requestIds() });

    await session.start();
    await expect(session.subscribePresence(logicalDeviceId)).resolves.toBe(true);
    expect(session.store.snapshot(logicalDeviceId)).toMatchObject({
      manifest: null,
      stateFresh: false,
      cloudReachable: false,
      cloudLastSeenAt: null,
    });
    expect(server.manifestRequestCount()).toBe(0);

    channel.emit(encodeFrame({
      kind: Bbp2MessageKind.Delivery,
      flags: Bbp2FrameFlag.IsResponse,
      sequence: 201,
      body: presenceNotificationBody(hexToBytes('a200f5011b0000018bcfe56800')),
    }));
    expect(session.store.snapshot(logicalDeviceId)).toMatchObject({
      cloudReachable: true,
      cloudLastSeenAt: 1_700_000_000_000,
    });
    await session.close();
  });

  it('blocks Commands on a newer offline Presence and requires fresh State after recovery', async () => {
    const channel = new FakeChannel(), server = installServer(channel, { presence: true });
    const session = new DeviceV2Session(channel, undefined, { requestId: requestIds() });
    server.presenceBody(hexToBytes('a200f5011864')); // Online at 100.
    try {
      await session.start();
      await session.subscribePresence(logicalDeviceId);
      await session.ensureReady(logicalDeviceId);
      expect(session.store.snapshot(logicalDeviceId)).toMatchObject({
        cloudReachable: true, cloudLastSeenAt: 100, stateFresh: true, stateRevision: 2,
      });
      const sent = channel.published.length;
      channel.emit(encodeFrame({
        kind: Bbp2MessageKind.Delivery, flags: Bbp2FrameFlag.IsResponse, sequence: 201,
        body: presenceNotificationBody(hexToBytes('a200f4011865')),
      }));
      expect(session.store.snapshot(logicalDeviceId)).toMatchObject({ cloudReachable: false, cloudLastSeenAt: 101 });
      await expect(session.command(logicalDeviceId, 'power', true)).rejects.toMatchObject({
        code: 'DEVICE_V2_TARGET_UNREACHABLE',
      });
      expect(channel.published).toHaveLength(sent);

      channel.emit(encodeFrame({
        kind: Bbp2MessageKind.Delivery, flags: Bbp2FrameFlag.IsResponse, sequence: 202,
        body: presenceNotificationBody(hexToBytes('a200f5011866')),
      }));
      expect(session.store.snapshot(logicalDeviceId)).toMatchObject({
        cloudReachable: true, cloudLastSeenAt: 102, stateFresh: false,
      });
      server.stateBody(hexToBytes('a5000101000202030204a101f5'));
      await session.ensureReady(logicalDeviceId);
      expect(channel.published.slice(sent).map(frame => decodeDeliveryBody(decodeFrame(frame).body).messageKind))
        .toEqual([Bbp2MessageKind.StateRequest]);
      expect(session.store.snapshot(logicalDeviceId)).toMatchObject({ stateFresh: true, stateRevision: 1 });
    } finally { await session.close(); }
  });

  it('keeps a newer online notification delivered in the same tick after a false/null Subscribe response', async () => {
    const channel = new FakeChannel(), server = installServer(channel, { presence: true });
    const session = new DeviceV2Session(channel, undefined, { requestId: requestIds() });
    server.presenceBody(hexToBytes('a200f401f6'));
    try {
      await session.start();
      const respond = channel.responder!;
      channel.responder = payload => {
        const result = respond(payload);
        // Deliver the update before the Subscribe promise can apply its older snapshot.
        channel.emit(encodeFrame({
          kind: Bbp2MessageKind.Delivery, flags: Bbp2FrameFlag.IsResponse, sequence: 201,
          body: presenceNotificationBody(hexToBytes('a200f5011864')),
        }));
        return result;
      };
      await expect(session.subscribePresence(logicalDeviceId)).resolves.toBe(true);
      expect(session.store.snapshot(logicalDeviceId)).toMatchObject({ cloudReachable: true, cloudLastSeenAt: 100 });
    } finally { await session.close(); }
  });

  it('retransmits the exact Route frame once when a response is lost', async () => {
    const channel = new FakeChannel();
    installServer(channel, { dropFirstManifest: true });
    const session = new DeviceV2Session(channel, undefined, {
      requestId: requestIds(),
      requestTimeoutMs: 5,
      routeRetries: 1,
    });
    await session.start();
    await session.ensureReady(logicalDeviceId);

    const requests = channel.published.filter(payload => {
      const frame = decodeFrame(payload);
      return frame.kind === Bbp2MessageKind.Route
        && decodeDeliveryBody(frame.body).messageKind === Bbp2MessageKind.ManifestRequest;
    });
    expect(requests).toHaveLength(2);
    expect(bytesToHex(requests[0]!)).toBe(bytesToHex(requests[1]!));
    await session.close();
  });

  it.each([Bbp2ErrorCode.CommandRejected, Bbp2ErrorCode.RateLimited])(
    'exposes typed wire error %s without retrying a rejected command',
    async code => {
      const channel = new FakeChannel();
      installServer(channel, { commandError: code });
      const session = new DeviceV2Session(channel, undefined, { requestId: requestIds() });
      await session.start();
      await session.ensureReady(logicalDeviceId);

      const error = await session.command(logicalDeviceId, 'power', true).catch(reason => reason);
      expect(error).toBeInstanceOf(DeviceV2RouteError);
      expect((error as DeviceV2RouteError).code).toBe(code);
      await session.close();
    },
  );

  it('rejects only the pending Route for a top-level Error and keeps the session ready', async () => {
    const channel = new FakeChannel();
    installServer(channel, {
      commandError: Bbp2ErrorCode.RateLimited,
      topLevelCommandError: true,
    });
    const session = new DeviceV2Session(channel, undefined, {
      requestId: requestIds(),
      requestTimeoutMs: 5,
      routeRetries: 1,
    });
    await session.start();
    await session.ensureReady(logicalDeviceId);

    const error = await session.command(logicalDeviceId, 'power', true).catch(reason => reason);
    expect(error).toBeInstanceOf(DeviceV2RouteError);
    expect((error as DeviceV2RouteError).code).toBe(Bbp2ErrorCode.RateLimited);
    expect(session.state).toBe('ready');

    const commands = channel.published.filter(payload => {
      const frame = decodeFrame(payload);
      return frame.kind === Bbp2MessageKind.Route
        && decodeDeliveryBody(frame.body).messageKind === Bbp2MessageKind.Command;
    });
    expect(commands).toHaveLength(1);
    await session.close();
  });

  it('ignores a late top-level Error without a pending Route', async () => {
    const channel = new FakeChannel();
    installServer(channel);
    const session = new DeviceV2Session(channel, undefined, { requestId: requestIds() });
    await session.start();

    channel.emit(encodeFrame({
      kind: Bbp2MessageKind.Error,
      flags: Bbp2FrameFlag.IsResponse,
      sequence: 201,
      body: errorBody(Bbp2ErrorCode.RateLimited, 0x7fff),
    }));

    expect(session.state).toBe('ready');
    await session.close();
  });

  it('closes the session for invalid top-level Error metadata', async () => {
    const channel = new FakeChannel();
    installServer(channel);
    const session = new DeviceV2Session(channel, undefined, { requestId: requestIds() });
    await session.start();

    channel.emit(encodeFrame({
      kind: Bbp2MessageKind.Error,
      flags: 0,
      sequence: 201,
      body: errorBody(Bbp2ErrorCode.RateLimited, 1),
    }));

    expect(session.state).toBe('closed');
  });
});
