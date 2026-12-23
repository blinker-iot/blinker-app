import { isLogicalDeviceReferenceId } from '../protocol/device-v2/logical-device-reference';
import { base64UrlDecode, base64UrlEncode } from './base64url';

export interface RegistrationDeviceBinding {
  rootBindingId: string;
  bindingRevision: number;
  materialOwnerLogicalDeviceId: string;
  sourceLogicalDeviceId: string;
  targetLogicalDeviceId: string;
  sourceProduct: 'ble_direct' | 'cloud';
  targetProduct: 'cloud' | 'ble_direct';
  accessEpoch: number;
  adminCredentialVersion: number;
  // Cloud-source registrations retain their current positive u32 generation.
  // The original BLE-to-Cloud contract still requires exactly version 1.
  cloudCredentialVersion: number;
  proofKind: 'app-verified-installation-service-reconciled-v1';
}

export interface RegistrationBindingRead {
  contract: 'access-registration-binding-read-v1';
  logicalDeviceId: string;
  observedAtUtc: string;
  state: 'unbound' | 'committed-current';
  binding: RegistrationDeviceBinding | null;
}

const bindingFields = ['rootBindingId', 'bindingRevision', 'materialOwnerLogicalDeviceId', 'sourceLogicalDeviceId',
  'targetLogicalDeviceId', 'sourceProduct', 'targetProduct', 'accessEpoch', 'adminCredentialVersion',
  'cloudCredentialVersion', 'proofKind'] as const;

/** Parse the keyless, authenticated read schema. This is display evidence, never
 * a Presence credential, transport admission or task-authority root. */
export function parseRegistrationBindingRead(input: unknown, requestedId: string): RegistrationBindingRead {
  if (!isLogicalDeviceReferenceId(requestedId)
    || !exact(input, ['contract', 'logicalDeviceId', 'observedAtUtc', 'state', 'binding'])
    || input.contract !== 'access-registration-binding-read-v1' || input.logicalDeviceId !== requestedId
    || typeof input.observedAtUtc !== 'string' || !validUtc(input.observedAtUtc)) return invalid();
  if (input.state === 'unbound' && input.binding === null) return {
    contract: 'access-registration-binding-read-v1', logicalDeviceId: requestedId,
    observedAtUtc: input.observedAtUtc, state: 'unbound', binding: null,
  };
  const binding = input.binding;
  if (input.state !== 'committed-current' || !exact(binding, bindingFields)
    || !isLogicalDeviceReferenceId(binding.sourceLogicalDeviceId) || !isLogicalDeviceReferenceId(binding.targetLogicalDeviceId)
    || binding.sourceLogicalDeviceId === binding.targetLogicalDeviceId
    || binding.materialOwnerLogicalDeviceId !== binding.sourceLogicalDeviceId
    || (requestedId !== binding.sourceLogicalDeviceId && requestedId !== binding.targetLogicalDeviceId)
    || !((binding.sourceProduct === 'ble_direct' && binding.targetProduct === 'cloud'
      && binding.cloudCredentialVersion === 1)
      || (binding.sourceProduct === 'cloud' && binding.targetProduct === 'ble_direct'
        && u32(binding.cloudCredentialVersion)))
    || !u32(binding.bindingRevision) || !u32(binding.accessEpoch) || !u32(binding.adminCredentialVersion)
    || binding.proofKind !== 'app-verified-installation-service-reconciled-v1'
    || !canonicalRoot(binding.rootBindingId)) return invalid();
  return { contract: 'access-registration-binding-read-v1', logicalDeviceId: requestedId,
    observedAtUtc: input.observedAtUtc, state: 'committed-current', binding: {
      rootBindingId: binding.rootBindingId as string, bindingRevision: binding.bindingRevision as number,
      materialOwnerLogicalDeviceId: binding.materialOwnerLogicalDeviceId as string,
      sourceLogicalDeviceId: binding.sourceLogicalDeviceId as string, targetLogicalDeviceId: binding.targetLogicalDeviceId as string,
      sourceProduct: binding.sourceProduct as RegistrationDeviceBinding['sourceProduct'],
      targetProduct: binding.targetProduct as RegistrationDeviceBinding['targetProduct'], accessEpoch: binding.accessEpoch as number,
      adminCredentialVersion: binding.adminCredentialVersion as number, cloudCredentialVersion: binding.cloudCredentialVersion as number,
      proofKind: 'app-verified-installation-service-reconciled-v1',
    } };
}

function exact<const Fields extends readonly string[]>(value: unknown, fields: Fields): value is Record<Fields[number], unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === fields.length && fields.every(field => Object.hasOwn(value, field));
}
function u32(value: unknown): boolean { return Number.isSafeInteger(value) && (value as number) > 0 && (value as number) <= 0xffffffff; }
function canonicalRoot(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  try {
    const decoded = base64UrlDecode(value, 16);
    return decoded.some(Boolean) && base64UrlEncode(decoded) === value;
  } catch { return false; }
}
function validUtc(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value)) return false;
  const stamp = Date.parse(value);
  return Number.isFinite(stamp) && new Date(stamp).toISOString().slice(0, 19) === value.slice(0, 19);
}
function invalid(): never { throw Error('REGISTRATION_BINDING_READ_INVALID'); }
