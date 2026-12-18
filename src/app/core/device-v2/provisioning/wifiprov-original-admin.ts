import { Capacitor } from '@capacitor/core';
import { API } from '../../../configs/api.config';
import { environment } from '../../../../environments/environment';
import type { DataService } from '../../services/data.service';
import type { DeviceKeyContext } from '../../model/response.model';
import type { DeviceV2ManagementService } from '../../services/device-v2-management.service';
import { directTaskCard } from '../device-routing';
import { captureDeviceV2AccountContext } from '../account-scope';
import { readTaskCarrierProfile, taskCarrierBinding } from '../tasks/task-carrier-context';
import { BleDirectCrypto } from '../ble-direct/crypto';
import { clearBleControllerCredentialSecrets, type BleControllerCredential,
  type CapacitorBleControllerCredentialStore } from '../ble-direct/credential-store';
import { base64UrlDecode, base64UrlEncode, sameBytes } from '../ble-direct/wire';
import { BLINKER_CONFIG_ENDPOINT, BlinkerConfigOperation, decodeBlinkerConfigInfo, decodeBlinkerConfigStatus,
  encodeBlinkerConfigBootstrap, encodeBlinkerConfigInfoRequest, type BlinkerConfigInfo,
  type Esp32ProvisioningTransport } from './esp32-wifiprov';
import { allocationContext, sameAllocationContext, type WiFiProvAllocationStore } from './wifiprov-allocation';
import { assertWiFiProvWritePreflight } from './wifiprov-write-preflight';

// A settings link is only a hint. Resolve the binding again after each await.
export function canOfferOriginalAdmin(data: DataService, id: string): boolean {
  try {
    if (!data.auth?.uuid || !Capacitor.isNativePlatform() || !environment.deployment.directAccess || !environment.deployment.tasks
      || environment.wifiProvRekeyPilotOperation !== undefined || environment.wifiProvSealedFirstInstall
      || !id.startsWith('device_') || directTaskCard(data.device?.dict?.[id]) !== 'diy') return false;
    const account = captureDeviceV2AccountContext(data, API.BASE_URL);
    const profile = readTaskCarrierProfile(Object.getOwnPropertyDescriptor(environment, 'cloudPhoneBleTaskCarrier'));
    return profile.sealed && profile.bindings.length === 1 && taskCarrierBinding(profile, account, id)?.authorityOperation === 1;
  } catch { return false; }
}

type Service = Pick<DeviceV2ManagementService, 'originalAdminV2' | 'resolveDeviceInstanceV2'
  | 'getDirectAdminV2' | 'revealDeviceKeyV2'>;
type Store = Pick<CapacitorBleControllerCredentialStore, 'saveOriginalAdmin' | 'inspectForProvisioning' | 'load' | 'findWiFiProv'>;
interface OriginalAdminPorts {
  service: Service;
  store: Store;
  allocations: Pick<WiFiProvAllocationStore, 'load'>;
  transport: Pick<Esp32ProvisioningTransport, 'request'>;
  current(): void;
  network(): Promise<void>;
}

function requireMatch(ok: unknown, error = 'ORIGINAL_ADMIN_MISMATCH'): asserts ok {
  if (!ok) throw Error(error);
}

/** First Admin on an existing manual Cloud registration. There is intentionally
 * no create, reset, rotate, generic Admin PUT or network-write port here. */
export async function installOriginalAdmin(expected: DeviceKeyContext, observed: BlinkerConfigInfo,
  ports: OriginalAdminPorts, crypto = new BleDirectCrypto()): Promise<void> {
  const { service, store, allocations, transport, current } = ports;
  const context = allocationContext(expected), id = context.logicalDeviceId;
  const instance = observed.deviceInstanceId.slice();
  const step = async <T>(action: () => Promise<T>) => {
    current();
    const result = await action();
    current();
    return result;
  };
  const cloud = async <T>(action: () => Promise<T>) => {
    await step(ports.network);
    return step(action);
  };
  const empty = (info: BlinkerConfigInfo) => requireMatch(info.supportsAccessBootstrap === true
    && info.hasDeviceKey === false && info.hasAccessState === false && info.accessEpoch === 0
    && instance.length === 16 && instance.some(Boolean) && sameBytes(info.deviceInstanceId, instance));
  const fresh = async () => empty(decodeBlinkerConfigInfo(await step(() =>
    transport.request(BLINKER_CONFIG_ENDPOINT, encodeBlinkerConfigInfoRequest()))));
  current();
  requireMatch(id.startsWith('device_'));
  let credential: BleControllerCredential | undefined;
  try {
    credential = await store.load(id);
    current();
    requireMatch(credential?.originalAdmin !== 'dispatched', 'ORIGINAL_ADMIN_UNKNOWN');
    empty(observed);
    if (credential) {
      requireMatch(credential.state === 'pending' && credential.source === 'wifiprov' && !credential.keyRotation
        && (credential.originalAdmin === 'prepared' || credential.originalAdmin === 'registered')
        && credential.logicalDeviceId === id && sameBytes(credential.deviceInstanceId, instance)
        && credential.cloudContext?.credentialVersion === context.credentialVersion
        && credential.cloudContext.locator === context.locator && credential.accessEpoch === 1
        && credential.permissions === 15 && credential.credentialVersion === 1);
    }
    await assertWiFiProvWritePreflight(observed, allocations, {
      inspectForProvisioning: value => store.inspectForProvisioning(value, credential ? id : undefined),
      findWiFiProv: value => store.findWiFiProv(value),
    }, current);
    const card = (await cloud(() => service.resolveDeviceInstanceV2(instance.slice(), 'cloud'))).data.device;
    requireMatch(card && sameAllocationContext(context, allocationContext(card as DeviceKeyContext)));
    requireMatch((await cloud(() => service.resolveDeviceInstanceV2(instance.slice(), 'ble_direct'))).data.device === null);
    const existing = await cloud(() => service.getDirectAdminV2(id));
    if (!credential) {
      requireMatch(existing === null);
      await cloud(() => service.originalAdminV2(context, instance.slice()));
      // Confirm recent owner access and availability before recording intent.
      await reveal();
      await fresh();
      credential = {
        state: 'pending', originalAdmin: 'prepared', source: 'wifiprov', logicalDeviceId: id,
        deviceInstanceId: instance, accessEpoch: 1, credentialVersion: 1, permissions: 15,
        controllerId: crypto.random(16), controllerSecret: crypto.random(32),
        cloudContext: { credentialVersion: context.credentialVersion, locator: context.locator },
        intentId: new Uint8Array(), commitId: new Uint8Array(), receipt: new Uint8Array(),
      };
      const pending = credential;
      const fingerprint = await crypto.adminFingerprint(pending.controllerId, pending.controllerSecret);
      try {
        // A failed local route check cannot have registered anything. Run it
        // before the durable intent, which must survive an unknown HTTP result.
        await step(ports.network);
        await step(() => store.saveOriginalAdmin(pending, undefined));
        // Never issue a second registration after a lost HTTP response.
        try {
          await step(() => service.originalAdminV2(context, instance.slice(), { controllerId: pending.controllerId, fingerprint }));
        } catch { throw Error('ORIGINAL_ADMIN_UNKNOWN'); }
      } finally { fingerprint.fill(0); }
    } else {
      requireMatch(existing && existing.logicalDeviceId === id && existing.controllerId === base64UrlEncode(credential.controllerId)
        && existing.accessEpoch === 1 && existing.credentialVersion === 1, 'ORIGINAL_ADMIN_UNKNOWN');
    }
    if (credential.originalAdmin === 'prepared') {
      const registered = { ...credential, originalAdmin: 'registered' as const };
      await step(() => store.saveOriginalAdmin(registered, 'prepared'));
      credential = registered;
    }
    // Never cache DeviceKey. Check the original version again after the
    // registration and obtain fresh physical facts immediately before install.
    const key = await reveal();
    await fresh();
    const payload = encodeBlinkerConfigBootstrap(key, credential);
    try {
      const dispatched = { ...credential, originalAdmin: 'dispatched' as const };
      await step(() => store.saveOriginalAdmin(dispatched, 'registered'));
      try {
        const result = await step(() => transport.request(BLINKER_CONFIG_ENDPOINT, payload));
        decodeBlinkerConfigStatus(result, BlinkerConfigOperation.Bootstrap);
        await step(() => store.saveOriginalAdmin({ ...dispatched, state: 'active', originalAdmin: undefined }, 'dispatched'));
      } catch { throw Error('ORIGINAL_ADMIN_UNKNOWN'); }
    } finally { payload.fill(0); }
  } finally {
    if (credential) clearBleControllerCredentialSecrets(credential);
  }

  async function reveal(): Promise<string> {
    const response = await cloud(() => service.revealDeviceKeyV2(context));
    requireMatch(response.status === 200 && sameAllocationContext(context, allocationContext(response.data)));
    requireMatch(typeof response.data.deviceKey === 'string');
    const bytes = base64UrlDecode(response.data.deviceKey, 32);
    try { requireMatch(bytes.some(Boolean)); } finally { bytes.fill(0); }
    return response.data.deviceKey;
  }
}
