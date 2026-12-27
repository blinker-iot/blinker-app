import type { DeviceKeyContext, DeviceKeyRevealData, WiFiProvCreateMode } from '../../model/response.model';
import type { DeviceV2ManagementService } from '../../services/device-v2-management.service';
import { logicalDevicePeerId } from '../../protocol/device-v2';
import { isLogicalDeviceReferenceId } from '../../protocol/device-v2/logical-device-reference';
import { base64UrlDecode } from '../ble-direct/wire';
import { encodeBlinkerConfigInstall } from './esp32-wifiprov';
import type { WiFiProvUnknownCheckpoint } from './wifiprov-unknown-checkpoint';

export interface WiFiProvAllocationRecord {
  requestId: string;
  name: string;
  /** Missing on pre-instance requests. The wire body must stay unchanged on replay. */
  wifiProvCreate?: WiFiProvCreateMode;
  context?: DeviceKeyContext;
  wifiUnknown?: WiFiProvUnknownCheckpoint;
}

export interface WiFiProvAllocationStore {
  load(instance: Uint8Array): Promise<WiFiProvAllocationRecord | undefined>;
  prepare(instance: Uint8Array, name: string, mode?: WiFiProvCreateMode): Promise<WiFiProvAllocationRecord>;
  /** Atomic fresh-only preparation; older stores must not silently resume. */
  prepareNew?(instance: Uint8Array, name: string, mode?: WiFiProvCreateMode): Promise<WiFiProvAllocationRecord>;
  bind(instance: Uint8Array, requestId: string, context: DeviceKeyContext): Promise<void>;
  complete(instance: Uint8Array, logicalDeviceId: string): Promise<void>;
}

type CreatePort = Pick<DeviceV2ManagementService, 'createDeviceKeyV2'>;
type FreshCreateWindow = <T>(prepareAndCreate: (port: CreatePort) => Promise<T>) => Promise<T>;

// Only first allocation. Admin installation/rotation remains in WiFiProvAdmin.
// The journal contains request identity and public context, never DeviceKey.
export class WiFiProvAllocation {
  constructor(
    private readonly store: WiFiProvAllocationStore,
    private readonly management: Pick<DeviceV2ManagementService, 'createDeviceKeyV2' | 'revealDeviceKeyV2'>,
    private readonly assertCurrent: () => void,
    private readonly onCreated?: (logicalDeviceId: string) => void,
  ) {}

  async create(instance: Uint8Array, name: string, mode?: WiFiProvCreateMode): Promise<DeviceKeyRevealData> {
    return this.allocate(instance, name, false, mode);
  }

  async createNew(instance: Uint8Array, name: string, mode?: WiFiProvCreateMode,
    admitFresh?: FreshCreateWindow): Promise<DeviceKeyRevealData> {
    if (!this.store.prepareNew) throw Error('WIFIPROV_FRESH_ALLOCATION_UNSUPPORTED');
    return this.allocate(instance, name, true, mode, admitFresh);
  }

  private async allocate(input: Uint8Array, name: string, freshOnly: boolean, mode?: WiFiProvCreateMode,
    admitFresh?: FreshCreateWindow): Promise<DeviceKeyRevealData> {
    if (!(input instanceof Uint8Array) || input.length !== 16 || !input.some(Boolean)) throw Error('WIFIPROV_ALLOCATION_INSTANCE_INVALID');
    const instance = Uint8Array.from(input);
    // A fresh SoftAP attempt must finish its network wait before journalling.
    // Once persisted, even a lost CREATE reply must keep the original intent.
    const prepareAndCreate = async (port: CreatePort) => {
      const record = await this.step(() => freshOnly
        ? this.store.prepareNew!(instance.slice(), name, mode) : this.store.prepare(instance.slice(), name, mode));
      if (record.context) return { record, response: undefined };
      // Only the persisted record selects the request body. A gateway upgrade
      // or rollback since a lost CREATE must not change an in-flight request.
      const response = await this.step(() => record.wifiProvCreate === 'instance-v1'
        ? port.createDeviceKeyV2(record.name, record.requestId, 'diy', undefined, instance.slice())
        : port.createDeviceKeyV2(record.name, record.requestId, 'diy'));
      return { record, response };
    };
    const { record, response } = admitFresh ? await admitFresh(prepareAndCreate) : await prepareAndCreate(this.management);
    let context = record.context;
    let created = false;
    if (!context) {
      if (!response) throw Error('WIFIPROV_ALLOCATION_RESPONSE_INVALID');
      const device = response.data?.device;
      if (![200, 201].includes(response.status) || device?.state !== 'active' || device.deviceType !== 'diy') {
        throw Error('WIFIPROV_ALLOCATION_RESPONSE_INVALID');
      }
      context = allocationContext(device);
      created = response.status === 201 && response.data.replayed === false;
      // Loss of this write replays CREATE with the same durable identity.
      await this.step(() => this.store.bind(instance, record.requestId, context!));
    }
    const expected = allocationContext(context);
    const revealed = await this.step(() => this.management.revealDeviceKeyV2(expected));
    if (revealed.status !== 200 || !sameAllocationContext(allocationContext(revealed.data), expected)) {
      throw Error('WIFIPROV_ALLOCATION_CONTEXT_CHANGED');
    }
    const encoded = encodeBlinkerConfigInstall(revealed.data.deviceKey);
    encoded.fill(0);
    if (created) this.onCreated?.(expected.logicalDeviceId);
    return revealed.data;
  }

  private async step<T>(work: () => Promise<T>): Promise<T> {
    this.assertCurrent();
    const value = await work();
    this.assertCurrent();
    return value;
  }
}

export function allocationContext(value: DeviceKeyContext): DeviceKeyContext {
  if (!value || !Number.isSafeInteger(value.credentialVersion) || value.credentialVersion < 1
    || value.credentialVersion > 0xffffffff || !base64UrlDecode(value.locator, 16).some(Boolean)) {
    throw Error('WIFIPROV_ALLOCATION_CONTEXT_INVALID');
  }
  logicalDevicePeerId(value.logicalDeviceId);
  return { logicalDeviceId: value.logicalDeviceId, credentialVersion: value.credentialVersion, locator: value.locator };
}

/** Read-only metadata context. Never use it for allocation, Key reveal or a BBP peer. */
export function metadataAllocationContext(value: DeviceKeyContext): DeviceKeyContext {
  if (!value || !isLogicalDeviceReferenceId(value.logicalDeviceId)
    || !Number.isSafeInteger(value.credentialVersion) || value.credentialVersion < 1
    || value.credentialVersion > 0xffffffff || !base64UrlDecode(value.locator, 16).some(Boolean)) {
    throw Error('WIFIPROV_ALLOCATION_CONTEXT_INVALID');
  }
  return { logicalDeviceId: value.logicalDeviceId, credentialVersion: value.credentialVersion, locator: value.locator };
}

export function sameAllocationContext(a: DeviceKeyContext, b: DeviceKeyContext): boolean {
  return a.logicalDeviceId === b.logicalDeviceId && a.credentialVersion === b.credentialVersion && a.locator === b.locator;
}
