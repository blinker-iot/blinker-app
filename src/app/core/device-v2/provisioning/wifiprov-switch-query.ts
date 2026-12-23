import type { DeviceV2AccountContext } from '../account-scope';
import { BleDirectCrypto, constantTimeEqual } from '../ble-direct/crypto';
import { BleControllerCredentialStore, clearBleControllerCredentialSecrets } from '../ble-direct/credential-store';
import { eligibleAdmin, exchangeProvisioningMode, ProvisioningBearer } from '../ble-direct/network-maintenance';
import { provisioningKey, provisioningJournal } from '../ble-direct/provisioning-journal';
import type { DeviceKeyContext } from '../../model/response.model';
import type { BlinkerConfigInfo } from './esp32-wifiprov';

// Direct is expected to disappear after the board changes mode. On the new
// Security 1 session ONLY reconcile the saved ID, never issue a new mutation.
export async function queryOnProvisioningTransport(
  scope: DeviceV2AccountContext, expected: DeviceKeyContext, bearer: ProvisioningBearer,
  store: BleControllerCredentialStore, signal: AbortSignal, guard: () => void, retire: () => void,
  getInfo: () => Promise<BlinkerConfigInfo>, request: (body: Uint8Array) => Promise<Uint8Array>,
) {
  const id = expected.logicalDeviceId;
  const key = provisioningKey(scope,id);
  const validateScope = store.captureScope?.(id);
  if (!validateScope) return 'unavailable';
  const check = () => { guard(); validateScope(); };
  return provisioningJournal.execute(key, undefined, signal, check, retire, async (window, prior) => {
    if (!prior || prior.target !== bearer) return 'unavailable';
    window.check();
    const credential = await store.load(id);
    if (!credential) return 'unavailable';
    try {
      window.check();
      if (!eligibleAdmin(credential) || credential.logicalDeviceId !== id ||
        credential.registrationContext || credential.rootCredentialRef ||
        (credential.cloudContext && (credential.cloudContext.credentialVersion !== expected.credentialVersion ||
          credential.cloudContext.locator !== expected.locator))) return 'unavailable';
      const info = await getInfo();
      window.check();
      if (!info.hasDeviceKey || !info.hasAccessState || !info.supportsAccessBootstrap ||
        info.accessEpoch !== credential.accessEpoch || !constantTimeEqual(info.deviceInstanceId,credential.deviceInstanceId))
        return 'unavailable';
      return await exchangeProvisioningMode(credential,prior.target,prior,new BleDirectCrypto(),request,window,
        () => { throw Error('NETWORK_MAINTENANCE_QUERY_ONLY'); });
    } finally { clearBleControllerCredentialSecrets(credential); }
  });
}
