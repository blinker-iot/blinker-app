import { API } from '../../configs/api.config';
import { getServiceRegion } from '../../configs/service-region.config';
import { deviceV2AccountCacheScope, deviceV2AccountStoragePrefix } from '../device-v2/account-scope';
import { captureAuthSessionScope, getAuthSessionBinding, isAuthSessionScopeCurrent } from './auth-session-scope';
import type { BlinkerDevice } from '../model/device.model';
import type { DataService } from './data.service';

interface Offer {
  account: string;
  epoch: number;
  device: string;
  until: number;
}

// Only a successful, local add action can make an offer, never a route,
// catalogue restore, receipt replay or a device shared by someone else.
const pending = new WeakMap<DataService, Offer>();
const seen = new WeakMap<DataService, Set<string>>();

function scope(data: DataService): string | undefined {
  if (!data.auth?.accessToken) return undefined;
  try {
    const account = deviceV2AccountCacheScope(data, API.BASE_URL);
    return account && deviceV2AccountStoragePrefix('blinker:first-panel:1:', account) + getServiceRegion();
  } catch { return undefined; }
}

// Wi-Fi can allocate a new card well before confirming that provisioning
// succeeded. Capture the original account, not a new account at completion.
export function prepareDeviceGuide(data: DataService, id: string): ((confirmed: string) => void) | undefined {
  const account = scope(data), epoch = data.sessionEpoch;
  if (!account || !id || !Number.isSafeInteger(epoch) || data.device?.list?.includes(id)) return;
  return confirmed => {
    if (id === confirmed && data.sessionEpoch === epoch && scope(data) === account) {
      pending.set(data, { account, epoch, device: id, until: Date.now() + 30 * 60_000 });
    }
  };
}

export function rememberNewDevice(data: DataService, id: string): void {
  prepareDeviceGuide(data, id)?.(id);
}

// A catalogue refresh may see the card while CREATE is still in flight. Take
// the exclusion set before dispatch, without retaining tokens or device data.
export function prepareKeyDeviceGuide(data: DataService): ((id: string, tenant: string) => void) | undefined {
  const epoch = data.sessionEpoch;
  if (!data.auth?.accessToken || !Number.isSafeInteger(epoch)) return;
  const uuid = data.auth.uuid;
  const login = getAuthSessionBinding(data.auth)?.scope;
  if (!uuid && !login) return;
  const existing = new Set(data.device?.list);
  try {
    const service = captureAuthSessionScope();
    if (login && !isAuthSessionScopeCurrent(login)) return;
    return (id, tenant) => {
      if (!id || existing.has(id) || data.sessionEpoch !== epoch || !data.auth?.uuid) return;
      const account = scope(data);
      if (!account || !isAuthSessionScopeCurrent(service)) return;
      const binding = getAuthSessionBinding(data.auth);
      if (login && (binding?.scope !== login || !binding.isCurrent())) return;
      if (uuid) {
        if (data.auth.uuid !== uuid) return;
      } else {
        // loadGatewayUser replaces the AuthData object while preserving the
        // login scope. Require the resolved profile and the same tenant's card.
        if (!data.isAuthCommitted || data.user?.id !== data.auth.uuid || !tenant
          || data.device?.dict?.[id]?.tenantId !== tenant) return;
      }
      pending.set(data, { account, epoch, device: id, until: Date.now() + 30 * 60_000 });
    };
  } catch { return undefined; }
}

function current(data: DataService, offer: Offer, id: string, device?: BlinkerDevice): boolean {
  const config = device?.config;
  return id === offer.device && Date.now() < offer.until && data.sessionEpoch === offer.epoch && scope(data) === offer.account
    && data.device?.dict?.[id] === device && device?.deviceName === id && config?.mode === 'bbp2'
    && config.isShared === false && !config.disabled && !config.isPreview && config.canEditConsole !== false;
}

export interface DeviceGuideOffer {
  readonly replay?: boolean;
  current(): boolean;
  dismiss(): boolean;
}

// An explicit replay belongs to this signed-in owner and card only. It must
// neither consume an outstanding onboarding offer nor reset the seen marker.
export function replayDeviceGuide(data: DataService, id: string, device: BlinkerDevice): DeviceGuideOffer | undefined {
  const account = scope(data), epoch = data.sessionEpoch;
  if (!id || !account || !Number.isSafeInteger(epoch)) return;
  const target = { account, epoch, device: id, until: Infinity };
  let closed = false;
  const active = () => {
    if (closed || !data.isAuthCommitted || !data.auth || !current(data, target, id, device)) return false;
    const binding = getAuthSessionBinding(data.auth);
    return !binding || (isAuthSessionScopeCurrent(binding.scope) && binding.isCurrent());
  };
  if (!active()) return;
  return {
    replay: true,
    current: active,
    dismiss() {
      const allowed = active();
      closed = true;
      return allowed;
    },
  };
}

// Looking up an offer must be reversible. Ionic can mount a component before a
// cancelled navigation, and inventory refreshes replace the host device object.
// Only explicit dismissal or completion marks the offer as shown.
export function newDeviceOffer(data: DataService, id: string, device: BlinkerDevice): DeviceGuideOffer | undefined {
  const offer = pending.get(data);
  if (!offer || offer.device !== id) return;
  // An old Ionic view may still ask about its card after a catalogue refresh.
  // Retire the offer only if the current card itself no longer qualifies.
  const card = data.device?.dict?.[id];
  if (!current(data, offer, id, card)) {
    pending.delete(data);
    return;
  }
  if (card !== device) return;
  if (seen.get(data)?.has(offer.account)) return;
  try {
    if (localStorage.getItem(offer.account) === 'shown') return;
  } catch { /* The in-memory marker still works when persistent storage is unavailable. */ }

  const active = () => pending.get(data) === offer && current(data, offer, id, device);
  return {
    current: active,
    dismiss() {
      if (!active()) return false;
      pending.delete(data);
      const shown = seen.get(data) ?? new Set<string>();
      shown.add(offer.account);
      seen.set(data, shown);
      try { localStorage.setItem(offer.account, 'shown'); }
      catch { /* Keep the in-memory marker for this run. */ }
      return true;
    },
  };
}
