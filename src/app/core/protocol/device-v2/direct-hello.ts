import { BBP2_FEATURE_TIME_SYNC, BBP2_FEATURE_COMMAND_FIELDS, BBP2_FEATURE_COMMAND_LIFECYCLE,
  CborReader, bytesToHex, encodeCanonicalArray, encodeCanonicalMap, encodeCanonicalUnsigned } from './codec';
import { DeviceV2Manifest } from './types';
import { DIRECT_TIME_MAX_FRAME_BYTES } from './direct-time';

const FEATURE_MANIFEST = 1 << 0;
const FEATURE_ENDPOINT_IDS = 1 << 1;
const FEATURE_AUTHENTICATION = 1 << 5;
const FEATURE_RELIABLE = 1 << 6;
const FEATURE_STATE_REVISION = 1 << 7;
const FEATURE_CONTROLLER_CONTROL = 1 << 9;
const FEATURE_PRESENCE_KEY_CONTROL = 1 << 13;
export const DIRECT_FEATURE_TELEMETRY = 1 << 11;
export const DIRECT_FEATURE_ADMIN_TASKS = 1 << 25;
export const DIRECT_FEATURE_ADMIN_TASK_DEVICE_PROOF = 1 << 27;
export const DIRECT_FEATURE_ADMIN_TASK_TYPED_GRANT = 1 << 28;
export const DIRECT_FEATURE_NETWORK_MAINTENANCE = 1 << 29;
export const DIRECT_ADMIN_TASK_FEATURES = DIRECT_FEATURE_ADMIN_TASKS | DIRECT_FEATURE_ADMIN_TASK_DEVICE_PROOF | DIRECT_FEATURE_ADMIN_TASK_TYPED_GRANT;
const REQUIRED_FEATURES = FEATURE_MANIFEST | FEATURE_ENDPOINT_IDS | FEATURE_RELIABLE | FEATURE_STATE_REVISION;
// Direct carries the device's complete six-key declaration (89 bytes + header).
export const DIRECT_COMMAND_FRAME_BYTES = 99;
const COMMAND_FEATURES = (BBP2_FEATURE_COMMAND_FIELDS | BBP2_FEATURE_COMMAND_LIFECYCLE) >>> 0;
export function hasDirectCommandFields(features: number): boolean {
  return ((features & COMMAND_FEATURES) >>> 0) === COMMAND_FEATURES;
}
const CONTROLLER_FEATURES = REQUIRED_FEATURES | FEATURE_AUTHENTICATION
  | FEATURE_CONTROLLER_CONTROL | FEATURE_PRESENCE_KEY_CONTROL;

// Transport means the carrier has ALREADY verified its own authorization.
// It is not a fallback for a failed controller Method 2 handshake.
export type DirectHelloSecurity = 'controller' | 'transport' | 'precloud-controller';

export interface DeviceDirectHello {
  features: number;
  maxFrameSize: number;
  maxReassemblySize: number;
  reliableWindow: number;
  // BLE carrier limit, not BBP frame size. Only an authenticated exchange may
  // activate it; absent on LAN and on legacy ATT20 peers.
  blePacketSize?: number;
  manifest?: Pick<DeviceV2Manifest, 'revision' | 'fingerprint'>;
}

export function encodeDirectAppHelloBody(security: DirectHelloSecurity, maxFrameSize = 512, timeResponder = false,
  blePacketSize?: number, telemetryRequested = true, typedAdminTasksRequested = false, maintenanceRequested = false,
  commandFieldsRequested = false): Uint8Array {
  if (!Number.isInteger(maxFrameSize) || maxFrameSize < 10 || maxFrameSize > 0xffff)
    throw new Error('DIRECT_APP_HELLO_LIMIT_INVALID');
  const precloud = security === 'precloud-controller';
  const features = precloud ? FEATURE_AUTHENTICATION
    : (security === 'controller' ? CONTROLLER_FEATURES : REQUIRED_FEATURES)
      | (telemetryRequested ? DIRECT_FEATURE_TELEMETRY : 0)
      | (timeResponder && maxFrameSize >= DIRECT_TIME_MAX_FRAME_BYTES ? BBP2_FEATURE_TIME_SYNC : 0)
      | (security === 'controller' && typedAdminTasksRequested === true && maxFrameSize >= 212 ? DIRECT_ADMIN_TASK_FEATURES : 0)
      | (security === 'controller' && maintenanceRequested && maxFrameSize >= 127 ? DIRECT_FEATURE_NETWORK_MAINTENANCE : 0)
      | (commandFieldsRequested && maxFrameSize >= DIRECT_COMMAND_FRAME_BYTES ? COMMAND_FEATURES : 0);
  const fields: Array<[number, Uint8Array]> = [
    [0, encodeCanonicalUnsigned(1)],
    [1, encodeCanonicalArray([encodeCanonicalUnsigned(2)])],
    [2, encodeCanonicalUnsigned(features >>> 0)],
    [3, encodeCanonicalUnsigned(maxFrameSize)],
    [4, encodeCanonicalUnsigned(maxFrameSize)],
  ];
  if (security !== 'transport') fields.push([8, encodeCanonicalArray([encodeCanonicalUnsigned(2)])]);
  if (!precloud) fields.push([9, encodeCanonicalUnsigned(security === 'controller' ? 4 : 1)]);
  if (blePacketSize !== undefined) {
    if (!Number.isInteger(blePacketSize) || blePacketSize < 20 || blePacketSize > 244)
      throw new Error('DIRECT_APP_HELLO_BLE_LIMIT_INVALID');
    fields.push([12, encodeCanonicalUnsigned(blePacketSize)]);
  }
  return encodeCanonicalMap(fields);
}

export function decodeDirectDeviceHelloBody(body: Uint8Array, security: DirectHelloSecurity, typedAdminTasksRequested = false,
  maintenanceRequested = false, commandFieldsRequested = false): DeviceDirectHello {
  const reader = new CborReader(body);
  const count = reader.readMapSize(10);
  let role: number | undefined;
  let versions: number[] | undefined;
  let features: number | undefined;
  let maxFrameSize: number | undefined;
  let maxReassemblySize: number | undefined;
  let manifestRevision: number | undefined;
  let manifestFingerprint: Uint8Array | undefined;
  let methods: number[] | undefined;
  let reliableWindowField: number | undefined;
  let blePacketSize: number | undefined;
  let previous = -1;
  for (let index = 0; index < count; index += 1) {
    const key = reader.readUnsigned(12);
    if (key <= previous) throw new Error('DIRECT_HELLO_KEYS_INVALID');
    previous = key;
    if (key === 0) role = reader.readUnsigned(2);
    else if (key === 1) versions = readUnsignedArray(reader, 4, 0xff);
    else if (key === 2) features = reader.readUnsigned();
    else if (key === 3) maxFrameSize = reader.readUnsigned(0xffff);
    else if (key === 4) maxReassemblySize = reader.readUnsigned();
    else if (key === 6) manifestRevision = reader.readUnsigned();
    else if (key === 7) manifestFingerprint = reader.readBytes(32);
    else if (key === 8) methods = readUnsignedArray(reader, 4, 0xffff);
    else if (key === 9) reliableWindowField = reader.readUnsigned(16);
    else if (key === 12) blePacketSize = reader.readUnsigned(244);
    else throw new Error('DIRECT_HELLO_FIELD_UNSUPPORTED');
  }
  reader.finish();
  const reliableWindow = reliableWindowField ?? 0;
  const precloud = security === 'precloud-controller';
  // This is a purpose-specific authenticated peer with no generic control
  // surfaces. Never interpret a normal/transport Hello as this profile.
  const precloudMismatch = features !== FEATURE_AUTHENTICATION || versions?.length !== 1
    || methods?.length !== 1 || methods[0] !== 2 || reliableWindowField !== undefined
    || manifestRevision !== undefined || manifestFingerprint !== undefined;
  const knownFeatures = 0x2eff | BBP2_FEATURE_TIME_SYNC
    | (commandFieldsRequested && !precloud ? COMMAND_FEATURES : 0)
    | (security === 'controller' ? DIRECT_FEATURE_NETWORK_MAINTENANCE : 0)
    | (security === 'controller' && typedAdminTasksRequested === true ? DIRECT_ADMIN_TASK_FEATURES : 0);
  if (role !== 0 || !versions?.includes(2) || features === undefined
    || (features & ~knownFeatures) !== 0 || maxFrameSize === undefined
    || maxFrameSize < 10 || maxReassemblySize === undefined
    || maxReassemblySize < maxFrameSize
    || (security === 'controller' && ((features & FEATURE_AUTHENTICATION) === 0 || !methods?.includes(2)))
    || (precloud ? precloudMismatch : (features & REQUIRED_FEATURES) !== REQUIRED_FEATURES)
    || ((features & FEATURE_RELIABLE) !== 0) !== (reliableWindow !== 0)
    || (manifestRevision === undefined) !== (manifestFingerprint === undefined)
    || (manifestFingerprint && manifestFingerprint.length !== 32)) {
    throw new Error('DIRECT_DEVICE_HELLO_INVALID');
  }
  if (blePacketSize !== undefined && blePacketSize < 20) throw new Error('DIRECT_DEVICE_HELLO_INVALID');
  if ((features & BBP2_FEATURE_COMMAND_FIELDS) &&
    (!hasDirectCommandFields(features) || maxFrameSize < DIRECT_COMMAND_FRAME_BYTES)) {
    throw new Error('DIRECT_COMMAND_FIELDS_INVALID');
  }
  if (typedAdminTasksRequested && (security !== 'controller' || (features & DIRECT_ADMIN_TASK_FEATURES) !== DIRECT_ADMIN_TASK_FEATURES
    || maxFrameSize < 212 || maxReassemblySize < 212)) throw Error('ADMIN_TASK_TYPED_NEGOTIATION_REQUIRED');
  // An unsolicited bit on the cleartext greeting cannot grant access.
  if (!maintenanceRequested || maxFrameSize < 127) features &= ~DIRECT_FEATURE_NETWORK_MAINTENANCE;
  return { features: features >>> 0, maxFrameSize, maxReassemblySize, reliableWindow,
    ...(blePacketSize === undefined ? {} : { blePacketSize }),
    ...(manifestRevision === undefined ? {} : {
      manifest: { revision: manifestRevision, fingerprint: bytesToHex(manifestFingerprint!) },
    }),
  };
}

function readUnsignedArray(reader: CborReader, maximum: number, valueMaximum: number): number[] {
  const size = reader.readArraySize(maximum);
  if (!size) throw new Error('DIRECT_CBOR_ARRAY_INVALID');
  const output: number[] = [];
  for (let index = 0; index < size; index += 1) {
    const value = reader.readUnsigned(valueMaximum);
    if (!value || output.includes(value)) throw new Error('DIRECT_CBOR_ARRAY_INVALID');
    output.push(value);
  }
  return output;
}
