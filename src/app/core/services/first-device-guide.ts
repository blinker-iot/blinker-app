import { API } from '../../configs/api.config';
import { getServiceRegion } from '../../configs/service-region.config';
import { deviceV2AccountCacheScope, deviceV2AccountStoragePrefix } from '../device-v2/account-scope';
import { captureAuthSessionScope, getAuthSessionBinding, isAuthSessionScopeCurrent, type AuthSessionScope } from './auth-session-scope';
import type { BlinkerDevice } from '../model/device.model';
import type { DataService } from './data.service';

interface Offer {
  account: string;
  epoch: number;
  device: string;
  createdAt: number;
  until: number;
  persisted?: string;
}

// Only a successful, local add action can make an offer, never a route,
// catalogue restore, receipt replay or a device shared by someone else. A
// reload may restore that bounded local invitation, never create a new one.
const pending = new WeakMap<DataService, Offer>();
const seen = new WeakMap<DataService, Set<string>>();
const watched = new WeakSet<DataService>();
const OFFER_WINDOW_MS = 30 * 60_000;

function retire(data: DataService, offer: Offer): void {
  if (pending.get(data) === offer) pending.delete(data);
  try {
    const key = offer.account + ':pending';
    // An old view must not erase a newer add action's invitation.
    if (offer.persisted && localStorage.getItem(key) === offer.persisted) localStorage.removeItem(key);
  } catch { /* In-memory retirement still applies when storage is unavailable. */ }
}

function watchAccount(data: DataService): void {
  if (watched.has(data)) return;
  watched.add(data);
  data.authDataChanged?.subscribe(() => {
    const offer = pending.get(data);
    if (offer && (data.sessionEpoch !== offer.epoch || scope(data) !== offer.account)) {
      // Login persistence can still roll back. Retire this view's callbacks,
      // but let the confirmed auth transition own durable cleanup.
      if (data.auth && data.isAuthCommitted === false) pending.delete(data);
      else retire(data, offer);
    }
  });
}

/** Capture only the outgoing public scope and exact invitation before any
 * auth await. DataService invokes this synchronously on confirmed replacement
 * or logout, even when this WebView has never visited the device card. */
export function captureDeviceGuideRetirement(data: DataService, origin: AuthSessionScope | null): () => void {
  const offer = pending.get(data);
  let key: string | undefined, encoded: string | null = null;
  try {
    const account = deviceV2AccountCacheScope(data, origin?.authority ?? API.BASE_URL);
    if (account) {
      key = deviceV2AccountStoragePrefix('blinker:first-panel:1:', account)
        + (origin?.region ?? getServiceRegion()) + ':pending';
      encoded = localStorage.getItem(key);
    }
  } catch { /* Optional presentation storage must not change authentication. */ }
  return () => {
    if (offer) retire(data, offer);
    try {
      // A stale login completion cannot remove an invitation written later.
      if (key && encoded !== null && localStorage.getItem(key) === encoded) localStorage.removeItem(key);
    } catch { /* Keep the normal auth outcome when local presentation storage fails. */ }
  };
}

function persist(offer: Offer): void {
  const encoded = JSON.stringify({ version: 1, device: offer.device, createdAt: offer.createdAt, until: offer.until });
  try {
    localStorage.setItem(offer.account + ':pending', encoded);
    offer.persisted = encoded;
  } catch { /* The original, current-run invitation remains usable. */ }
}

function restore(data: DataService, id: string): Offer | undefined {
  const account = scope(data);
  if (!account || !data.isAuthCommitted || !Number.isSafeInteger(data.sessionEpoch)) return;
  const key = account + ':pending';
  let encoded: string | null = null;
  try {
    encoded = localStorage.getItem(key);
    if (encoded === null) return;
    if (encoded.length > 1024) throw Error('invalid invitation');
    const value = JSON.parse(encoded);
    const now = Date.now();
    if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== 4
      || !['version', 'device', 'createdAt', 'until'].every(field => Object.hasOwn(value, field))
      || value.version !== 1 || typeof value.device !== 'string' || !value.device || value.device.length > 256
      || /[\u0000-\u001f\u007f]/.test(value.device) || !Number.isSafeInteger(value.createdAt) || value.createdAt <= 0
      || !Number.isSafeInteger(value.until) || value.until !== value.createdAt + OFFER_WINDOW_MS
      || now < value.createdAt || now >= value.until) throw Error('invalid invitation');
    if (value.device !== id) return;
    // A restored login and this same owned card must both be ready. A plain
    // catalogue entry is never sufficient evidence that a device was just added.
    const card = data.device?.dict?.[id];
    if (!card) return;
    const offer: Offer = { account, epoch: data.sessionEpoch, device: id,
      createdAt: value.createdAt, until: value.until, persisted: encoded };
    if (!current(data, offer, id, card)) { retire(data, offer); return; }
    pending.set(data, offer);
    watchAccount(data);
    return offer;
  } catch {
    try { if (encoded !== null && localStorage.getItem(key) === encoded) localStorage.removeItem(key); }
    catch { /* Malformed or unreadable data never grants an invitation. */ }
    return;
  }
}

function scope(data: DataService): string | undefined {
  if (!data.auth?.accessToken) return undefined;
  try {
    const binding = getAuthSessionBinding(data.auth);
    if (binding && (!binding.isCurrent() || !isAuthSessionScopeCurrent(binding.scope))) return;
    const account = deviceV2AccountCacheScope(data, API.BASE_URL);
    return account && deviceV2AccountStoragePrefix('blinker:first-panel:1:', account) + getServiceRegion();
  } catch { return undefined; }
}

// Take the directory snapshot before BLE/Wi-Fi dispatch, even when the new
// id isn't known yet. These flows already require a resolved owner.
export function prepareDeviceGuide(data: DataService, id?: string): ((confirmed: string) => void) | undefined {
  if (!scope(data) || (id !== undefined && (!id || data.device?.list?.includes(id)))) return;
  const offer = prepareKeyDeviceGuide(data);
  if (!offer) return;
  return confirmed => {
    if (id === undefined || confirmed === id) offer(confirmed, '');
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
    let completed = false;
    return (id, tenant) => {
      if (completed) return;
      completed = true;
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
      const createdAt = Date.now();
      const offer = { account, epoch, device: id, createdAt, until: createdAt + OFFER_WINDOW_MS };
      pending.set(data, offer);
      watchAccount(data);
      persist(offer);
    };
  } catch { return undefined; }
}

function current(data: DataService, offer: Offer, id: string, device?: BlinkerDevice): boolean {
  const config = device?.config;
  const now = Date.now();
  return id === offer.device && now >= offer.createdAt && now < offer.until
    && data.sessionEpoch === offer.epoch && scope(data) === offer.account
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
  const target = { account, epoch, device: id, createdAt: -Infinity, until: Infinity };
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
  const offer = pending.get(data) ?? restore(data, id);
  if (!offer || offer.device !== id) return;
  // An old Ionic view may still ask about its card after a catalogue refresh.
  // Retire the offer only if the current card itself no longer qualifies.
  const card = data.device?.dict?.[id];
  if (!current(data, offer, id, card)) {
    retire(data, offer);
    return;
  }
  if (card !== device) return;
  const active = () => {
    if (pending.get(data) !== offer) return false;
    // A stale host object may be replaced by a still-valid card. Do not consume
    // its invitation, but do retire a real revocation, logout or expired window.
    if (!current(data, offer, id, data.device?.dict?.[id])) { retire(data, offer); return false; }
    if (seen.get(data)?.has(offer.account)) { retire(data, offer); return false; }
    try {
      if (localStorage.getItem(offer.account) === 'shown'
        || (offer.persisted && localStorage.getItem(offer.account + ':pending') !== offer.persisted)) {
        retire(data, offer); return false;
      }
    } catch { /* The in-memory marker still works when persistent storage is unavailable. */ }
    return current(data, offer, id, device);
  };
  if (!active()) return;
  return {
    current: active,
    dismiss() {
      if (!active()) return false;
      retire(data, offer);
      const shown = seen.get(data) ?? new Set<string>();
      shown.add(offer.account);
      seen.set(data, shown);
      try { localStorage.setItem(offer.account, 'shown'); }
      catch { /* Keep the in-memory marker for this run. */ }
      return true;
    },
  };
}
