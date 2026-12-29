import { RegionSnapshot } from '../model/region.model';
import { Injectable } from '@angular/core';
import { Capacitor } from '@capacitor/core';
import { SecureStorage } from '@aparajita/capacitor-secure-storage';
import { BehaviorSubject, Subject } from 'rxjs';
import { environment } from '../../../environments/environment';
import { API } from '../../configs/api.config';
import { deviceV2AccountCacheScope } from '../device-v2/account-scope';
import { DeviceDisplayMetadata, parseDeviceDisplayMetadata } from '../device-v2/display-metadata';
import { catalogOwnerImages, DeviceCatalogItem, loadDeviceCatalog, removeDeviceCatalog, saveDeviceCatalog } from '../device-v2/device-catalog-cache';
import { createGuestDevicePreview } from '../data/guest-device-preview.data';
import { AuthData, OrderData, ShareDate, UserData } from '../model/data.model';
import { BlinkerDevice, DEFAULT_INVENTORY_IMAGE } from '../model/device.model';
import { AuthSessionScope, bindAuthSessionScope, captureAuthSessionScope, getAuthSessionBinding, isAuthSessionScopeCurrent } from './auth-session-scope';
import { captureDeviceGuideRetirement } from './first-device-guide';

import {
  CurrentUser,
  DeviceKeyLogicalDevice,
  DeviceV2ReceivedDevice,
  DeviceV2ShareGrant,
  DeviceV2PresenceMetadata,
} from '../model/response.model';

const AUTH_STORAGE_KEY = 'session';
// Match native notification storage I/O and finish before the slow-start hint.
const AUTH_RESTORE_TIMEOUT_MS = 10_000;
class StorageAcknowledgementTimeout extends Error {}
export const AUTH_INVALIDATED_STORAGE_KEY = 'blinker-auth-invalidated';
const NATIVE_WRITE_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
export const DEV_WEB_AUTH_STORAGE_KEY = 'blinker-dev-web-session';
export const WEB_AUTH_STORAGE_KEY = 'blinker-web-session-v1';
const INSTALLATION_ID_KEY = 'blinker-installation-id';
const FEEDBACK_DRAFT_STORAGE_KEY = 'blinker_feedback_draft';

@Injectable({ providedIn: 'root' })

export class DataService {
  readonly authDataLoader = new BehaviorSubject(false);
  readonly authRestoreCompleted = new BehaviorSubject(false);
  readonly userDataLoader = new BehaviorSubject(false);
  readonly deviceDataLoader = new BehaviorSubject(false);
  readonly initCompleted = new BehaviorSubject(false);
  readonly authCheck = new Subject<boolean>();
  readonly authDataExpire = new Subject<boolean>();
  readonly authDataChanged = new Subject<void>();
  /** A persisted login or refresh can finish after the profile has already loaded. */
  readonly authCommitCompleted = new Subject<number>();
  /** Successful in-session renewal only. authDataChanged also fires before storage and on rollback. */
  readonly authTokensRenewed = new Subject<void>();
  readonly userLoadError = new BehaviorSubject<unknown>(null);
  readonly deviceLoadError = new BehaviorSubject<unknown>(null);
  readonly configLoadError = new BehaviorSubject<unknown>(null);
  readonly authStorageCleanupError = new BehaviorSubject<unknown>(null);
  firstBoot = true;
  private _auth: AuthData | null = null;
  private authScope: AuthSessionScope | null = null;
  private readonly committedAuth = new WeakSet<AuthData>();
  private readonly nativeWriteIds = new WeakMap<AuthData, string>();
  private outstandingNativeWrites = 0;
  private readonly pendingAuth = new WeakMap<AuthData, Promise<void>>();
  private pendingGuideRetirement?: () => void;
  private _sessionEpoch = 0;
  private expiryNoticeEpoch: number | undefined;
  private failedRestore?: { epoch: number; scope?: AuthSessionScope; native: boolean };
  private restoring = false;
  private secureStorageReady: Promise<void> | null = null;
  user: UserData = this.emptyUser();
  /** Only a complete owned-device response, never the merged/shared or cached catalog. */
  ownedDeviceCount: number | null = null;
  device: OrderData = this.emptyOrder();
  scene: OrderData = this.emptyOrder();
  room: OrderData = this.emptyOrder();
  roomRevision: number | null = null;
  auto: OrderData = this.emptyOrder();
  block: OrderData = this.emptyOrder();
  share: ShareDate = this.emptyShare();
  private readonly leftShares = new Map<string, string>();
  brokers: OrderData = this.emptyOrder();
  tempImgFile: unknown;

  set auth(auth: AuthData | null) {
    this.retirePendingDeviceGuides();
    captureDeviceGuideRetirement(this, this.authScope)();
    this._sessionEpoch += 1;

    this.resetBlinkerMemory();

    this._auth = auth
      ? { ...auth, token: auth.token || auth.accessToken }
      : null;
    this.authScope = auth ? getAuthSessionBinding(auth)?.scope ?? captureAuthSessionScope() : null;
    if (this._auth && this.authScope) bindAuthSessionScope(this._auth, this.authScope, () => true);
    if (this._auth) this.committedAuth.add(this._auth);

    this.authDataLoader.next(!!auth);
    this.authDataChanged.next();

    if (this._auth) void this.persistAuthData(this._auth).catch(error => this.authStorageCleanupError.next(error));
  }

  get auth(): AuthData | null {
    return this._auth;
  }

  /** A replacement session can be visible in memory while storage is still pending. */
  get isAuthCommitted(): boolean {
    return !!this._auth && this.committedAuth.has(this._auth);
  }

  get sessionEpoch(): number {
    return this._sessionEpoch;
  }

  loadGuestDevicePreview(force = false): void {
    if (!force && this.auth?.uuid && this.auth?.token) return;

    const preview = createGuestDevicePreview();

    this.device = preview.device;
    this.room = preview.room;
  }

  async init(): Promise<void> {
    this.removeLegacyAuthData();
    try { await this.loadAuthData(); }
    finally {
      // Account restoration finishes independently of the device catalog and
      // can legitimately finish without an authenticated session.
      if (!this.authRestoreCompleted.value) this.authRestoreCompleted.next(true);
    }
  }

  async setAuthData(auth: AuthData): Promise<boolean> {
    if (!this.isValidAuth(auth)) {
      throw new Error('The Gateway did not return a complete token pair.');
    }

    const binding = getAuthSessionBinding(auth);
    const scope = binding?.scope ?? captureAuthSessionScope();
    if (!isAuthSessionScopeCurrent(scope) || (binding && !binding.isCurrent())) return false;

    const previous = this._auth && this.committedAuth.has(this._auth) ? this._auth : null;
    const previousScope = previous ? this.authScope : null;
    // A successor can replace an uncommitted login. Carry its outgoing public
    // invitation snapshots forward rather than waiting for a stale commit.
    const inheritedGuideRetirement = this.pendingGuideRetirement;
    const retireCurrentGuide = captureDeviceGuideRetirement(this, this.authScope);
    const retirePreviousGuide = () => { inheritedGuideRetirement?.(); retireCurrentGuide(); };
    this.pendingGuideRetirement = retirePreviousGuide;
    const overlapsWrite = this.outstandingNativeWrites > 0;

    this._sessionEpoch += 1;
    const epoch = this._sessionEpoch;

    this.resetBlinkerMemory();

    const next = { ...auth, token: auth.token || auth.accessToken };
    const settled = this.trackPendingAuth(next);

    this._auth = next;
    this.authScope = scope;
    bindAuthSessionScope(next, scope, () => true);

    this.authDataLoader.next(true);
    this.authDataChanged.next();

    let loginWriteId: string | undefined;
    try {
      if (Capacitor.isNativePlatform()) loginWriteId = this.createInstallationId();
      await this.persistAuthData(next, scope, undefined, loginWriteId);

      if (this._sessionEpoch !== epoch || !this.authMatches(next)
        || !isAuthSessionScopeCurrent(scope) || (binding && !binding.isCurrent())) {
        if (this._sessionEpoch === epoch && this.authMatches(next)) {
          this._auth = previous;
          this.authScope = previousScope;
          this.authDataLoader.next(!!previous);
          this.authDataChanged.next();
        }
        await this.persistCurrentAuth();

        return false;
      }

      if (loginWriteId) this.confirmNativeMarker(loginWriteId, true, overlapsWrite);
      this.authDataExpire.next(true);
      this.restoreDeviceCatalog();

      try {
        this.getLocalStorage()?.removeItem(FEEDBACK_DRAFT_STORAGE_KEY);
        const storage = !loginWriteId && this.getLocalStorage();
        if (storage && storage.getItem(AUTH_INVALIDATED_STORAGE_KEY) === '1') {
          storage.removeItem(AUTH_INVALIDATED_STORAGE_KEY);
        }
      } catch {
        // Draft cleanup remains best-effort.
      }

      this.commitCurrentAuth(next, epoch, loginWriteId, () => {
        if (this.pendingGuideRetirement === retirePreviousGuide) this.retirePendingDeviceGuides();
      });
      return true;
    } catch (error) {
      if (this._sessionEpoch === epoch && this.authMatches(next)) {
        this._auth = previous;
        this.authScope = previousScope;

        this.authDataLoader.next(!!previous);
        this.authDataChanged.next();
      }

      // A rejected first login must stay rejected even if the bridge wrote
      // its record. Roll back memory first so repair cannot await itself or
      // promote this attempt. Never overwrite an unrelated stored session.
      // Timed-out writes were checked and quarantined in persistAuthData.
      // A negative read cannot clear that marker while the bridge is pending.
      if (loginWriteId && this.secureStorageReady && !(error instanceof StorageAcknowledgementTimeout)) {
        // A restart during readback must not restore the rejected write.
        const unmarkAbsentWrite = this.rejectNativeLogin(loginWriteId);
        const written = await this.authRecordStored({ ...next, ...scope, loginWriteId });
        try {
          if (written === false) unmarkAbsentWrite?.();
          if (written === true) await this.persistCurrentAuth();
        } catch {
          this.authStorageCleanupError.next(new Error('Could not reconcile the native session.'));
        }
      }
      throw error;
    } finally {
      // A failed replacement may restore the original committed login. Keep
      // its invitation, without discarding a newer attempt's inherited fence.
      if (this.pendingGuideRetirement === retirePreviousGuide && this.isAuthCommitted) {
        this.pendingGuideRetirement = undefined;
      }
      settled();
    }
  }

  async replaceAuthData(
    expected: Pick<AuthData, 'accessToken' | 'refreshToken'>,
    auth: AuthData,
  ): Promise<boolean> {
    if (!this.isValidAuth(auth)) {
      throw new Error('The Gateway did not return a complete token pair.');
    }

    const scope = this.authScope;
    // A failed nested rotation could otherwise restore the provisional login
    // while that login's repair is waiting for the rotation to settle.
    if (!this.isAuthCommitted || !scope || !isAuthSessionScopeCurrent(scope) || !this.authMatches(expected)) return false;
    const epoch = this._sessionEpoch;
    const overlapsWrite = this.outstandingNativeWrites > 0;

    const previous = this._auth;

    const next = {
      ...auth,
      ...(previous?.uuid ? { uuid: previous.uuid } : {}),
      token: auth.token || auth.accessToken,
    };
    const settled = this.trackPendingAuth(next);

    this._auth = next;
    bindAuthSessionScope(next, scope, () => true);

    this.authDataLoader.next(true);
    this.authDataChanged.next();

    try {
      // A timed-out rotation can still write after a different login. Give
      // it the same isolated write identity as an initial native login.
      const writeId = Capacitor.isNativePlatform() ? this.createInstallationId() : undefined;
      await this.persistAuthData(next, scope, epoch, writeId);

      if (this._sessionEpoch !== epoch || !this.authMatches(next) || !isAuthSessionScopeCurrent(scope)) {
        if (this._sessionEpoch === epoch && this.authMatches(next)) {
          this._auth = previous;
          this.authDataLoader.next(!!previous);
          this.authDataChanged.next();
        }
        await this.persistCurrentAuth();

        return false;
      }

      if (writeId) this.confirmNativeMarker(writeId, false, overlapsWrite);
      this.commitCurrentAuth(next, epoch, writeId);
      if (previous?.uuid && previous.uuid === this._auth?.uuid) this.authTokensRenewed.next();
      return true;
    } catch (error) {
      if (this._sessionEpoch === epoch && this.authMatches(next)) {
        this._auth = previous;

        this.authDataLoader.next(!!previous);
        this.authDataChanged.next();
      }

      throw error;
    } finally {
      settled();
    }
  }

  async loadAuthData(): Promise<void> {
    const isNative = Capacitor.isNativePlatform();
    const epoch = this._sessionEpoch;
    const invalidated = this.authIsInvalidated();
    if (invalidated === true) {
      this.failedRestore = undefined;
      const cleanupError = await this.clearPersistedAuthData();

      if (this._sessionEpoch !== epoch) { await this.persistCurrentAuth(); return; }

      this._auth = null;
      this.authScope = null;

      this.resetBlinkerMemory();
      this.authDataLoader.next(false);
      this.authDataChanged.next();
      this.authStorageCleanupError.next(cleanupError);

      return;
    }

    // A blocked read is neither permission to restore nor proof of logout.
    // Leave secure and tab storage untouched until the user requests a retry.
    const scope = this.restoreScope();
    if (invalidated === undefined || !scope) {
      if (!this._auth) this.failedRestore = { epoch, scope, native: isNative };
      return;
    }

    if (!isNative) {
      this.failedRestore = undefined;
      this.loadWebAuthData(scope);
      return;
    }

    await this.readNativeAuth(epoch, scope);
  }

  get canRetryAuthRestore(): boolean {
    const failed = this.failedRestore;
    if (!failed || this._auth || this._sessionEpoch !== failed.epoch ||
        failed.native !== Capacitor.isNativePlatform()) return false;
    const scope = this.restoreScope();
    return !!scope && this.authIsInvalidated() === false &&
      (failed.scope ? failed.scope.authority === scope.authority && failed.scope.region === scope.region
        : failed.native || environment.production);
  }

  // A storage exception is not a server rejection. Re-read only on an
  // explicit request from the same login page, in the original region.
  async retryAuthRestore(current: () => boolean): Promise<boolean> {
    const failed = this.failedRestore;
    if (!failed || this.restoring || !current() || !this.canRetryAuthRestore) return false;
    const scope = failed.scope ?? this.restoreScope();
    if (!scope) return false;
    this.restoring = true;
    try {
      if (failed.native) {
        await this.readNativeAuth(failed.epoch, scope, current, !failed.scope);
      } else {
        this.failedRestore = undefined;
        this.loadWebAuthData(scope);
      }
      return this._sessionEpoch === failed.epoch + 1 && this.authScope === scope && !!this._auth;
    } finally {
      this.restoring = false;
    }
  }

  private restoreScope(): AuthSessionScope | undefined {
    try { return captureAuthSessionScope(); } catch { return undefined; }
  }

  private async readNativeAuth(epoch: number, scope: AuthSessionScope, current = () => true, requireBound = false): Promise<void> {
    const retry = { epoch, scope: requireBound ? undefined : scope, native: true };
    const eligible = (loginWriteId?: unknown) => {
      if (this._sessionEpoch !== epoch || !current()) return false;
      const invalidated = this.authIsInvalidated(loginWriteId);
      if (invalidated === true) {
        this.failedRestore = undefined;
        return false;
      }
      const active = this.restoreScope();
      if (invalidated === undefined || !active) {
        if (!this._auth) this.failedRestore = retry;
        return false;
      }
      return scope.authority === active.authority && scope.region === active.region;
    };
    let reading = true;
    const timeout = new Error('Session storage read timed out.');
    const deadline = performance.now() + AUTH_RESTORE_TIMEOUT_MS;
    let configuring: Promise<void> | undefined;
    try {
      let saved: unknown;
      let timer: ReturnType<typeof setTimeout>;
      try {
        // Only race the bridge calls. A late read must never reach restoration
        // or malformed-record removal, even if the WebView delayed the timer.
        const limit = new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(timeout), AUTH_RESTORE_TIMEOUT_MS);
        });
        configuring = this.configureSecureStorage();
        await Promise.race([configuring, limit]);
        configuring = undefined;
        if (performance.now() >= deadline) throw timeout;
        if (!eligible()) return;
        saved = await Promise.race([SecureStorage.get(AUTH_STORAGE_KEY), limit]);
        if (performance.now() >= deadline) throw timeout;
      } finally {
        clearTimeout(timer);
      }
      // Undefined means no read yet. A missing ID in a returned record must
      // not bypass a post-logout marker requiring one particular login.
      if (!eligible(this.isRecord(saved) ? saved['loginWriteId'] ?? null : null)) return;
      reading = false;
      this.failedRestore = undefined;

      if (this.isValidAuth(saved)) {
        const stored = saved as unknown as Record<string, unknown>;
        // Without a known starting region we can retry only a scoped record.
        if ((requireBound || stored['authority'] !== undefined || stored['region'] !== undefined)
          && (stored['authority'] !== scope.authority || stored['region'] !== scope.region)) return;
        this.restoreAuthData(saved, scope);
      } else if (saved !== null) {
        try {
          await this.removeNativeAuth(epoch);
        } finally {
          // A failed acknowledgement does not prove the removal was skipped.
          if (this._sessionEpoch !== epoch) await this.persistCurrentAuth();
        }
      }
    } catch (error) {
      if (reading && (error === timeout || performance.now() >= deadline)) {
        // Allow a later explicit attempt to configure a stalled bridge. Never
        // detach a replacement promise or discard a successful configuration.
        if (configuring && this.secureStorageReady === configuring) this.secureStorageReady = null;
        if (eligible() && !this._auth) this.failedRestore = retry;
        return;
      }
      if (!eligible()) return;

      this._sessionEpoch += 1;
      this.failedRestore = reading ? { ...retry, epoch: this._sessionEpoch } : undefined;
      this._auth = null;
      this.authScope = null;

      this.resetBlinkerMemory();
      this.authDataLoader.next(false);
      this.authDataChanged.next();
    }
  }

  takeSessionExpiryNotice(): boolean {
    // The durable invalidation marker is shared with explicit logout. It does
    // not tell us why a previous session ended and must never drive this hint.
    const show = !this._auth && this.expiryNoticeEpoch === this._sessionEpoch;
    this.expiryNoticeEpoch = undefined;
    return show;
  }

  async removeAuthData(reason: 'logout' | 'expired' = 'logout'): Promise<void> {
    this.retirePendingDeviceGuides();
    captureDeviceGuideRetirement(this, this.authScope)();
    const scope = deviceV2AccountCacheScope(this, API.BASE_URL);

    if (scope) removeDeviceCatalog(scope, true);

    this._sessionEpoch += 1;
    this.expiryNoticeEpoch = reason === 'expired' && this._auth ? this._sessionEpoch : undefined;
    this._auth = null;
    this.authScope = null;

    this.authDataLoader.next(false);
    this.authDataChanged.next();
    this.clearBlinkerData();

    let cleanupError = this.markAuthInvalidated();
    cleanupError = (await this.clearPersistedAuthData()) || cleanupError;

    if (this._auth) {
      try {
        await this.persistCurrentAuth();
      } catch (error) {
        cleanupError = error;
      }
    }

    this.authStorageCleanupError.next(cleanupError);
  }

  clearBlinkerData(): void {
    try {
      const storage = this.getLocalStorage();

      storage?.removeItem(FEEDBACK_DRAFT_STORAGE_KEY);
    } catch {
      // Memory cleanup still proceeds when local storage is unavailable.
    }

    this.resetBlinkerMemory();
  }

  private resetBlinkerMemory(): void {
    this.leftShares.clear();
    this.user = this.emptyUser();
    this.ownedDeviceCount = null;
    this.device = this.emptyOrder();
    this.scene = this.emptyOrder();
    this.room = this.emptyOrder();
    this.roomRevision = null;
    this.auto = this.emptyOrder();
    this.block = this.emptyOrder();
    this.share = this.emptyShare();
    this.brokers = this.emptyOrder();

    this.userDataLoader.next(false);
    this.deviceDataLoader.next(false);
    this.initCompleted.next(false);

    this.firstBoot = true;
  }

  getInstallationId(): string {
    const storage = this.getLocalStorage();
    const saved = storage?.getItem(INSTALLATION_ID_KEY);

    if (saved) return saved;

    const generated = this.createInstallationId();

    storage?.setItem(INSTALLATION_ID_KEY, generated);

    return generated;
  }

  // A confirmed registration deletion retires only this owner's logical ID.
  // The other registration can share the physical device and its local root.
  forgetOwnedDevice(deviceId: string): void {
    if (!deviceId) return;
    const scope = deviceV2AccountCacheScope(this, API.BASE_URL);
    if (scope) {
      const saved = loadDeviceCatalog(scope);
      if (saved) {
        const kept = saved.filter(item => item.shared || item.device.logicalDeviceId !== deviceId);
        if (kept.length !== saved.length) saveDeviceCatalog(scope, kept, { removedOwner: deviceId });
      }
    }

    const card = this.device.dict[deviceId];
    if (card?.config?.isShared !== false || card.config.mode !== 'bbp2') return;
    const dict = Object.assign(Object.create(null), this.device.dict);
    delete dict[deviceId];
    this.device = { dict, list: this.device.list.filter(id => id !== deviceId) };
    delete this.share.byDevice[deviceId];
    if (this.ownedDeviceCount !== null && card.state !== 'deleted') {
      this.ownedDeviceCount = Math.max(0, this.ownedDeviceCount - 1);
    }
    this.deviceDataLoader.next(true);
  }

  // Old inventory reads can settle after a successful leave. A new
  // invitation for the same device has a different grant ID.
  hasLeftShare(deviceId: string, shareId: string): boolean {
    return !!shareId && this.leftShares.get(deviceId) === shareId;
  }

  forgetReceivedShare(deviceId: string, shareId: string): void {
    if (!deviceId || !shareId) return;
    this.leftShares.set(deviceId, shareId);
    this.removeReceivedShareCard(deviceId, shareId);
  }

  // An absent directory row can become visible again. Only a confirmed
  // voluntary leave above should suppress the same grant on future reads.
  removeReceivedShareCard(deviceId: string, shareId: string): void {
    if (!deviceId || !shareId) return;
    this.share = { ...this.share, received: this.share.received.filter(item =>
      item.logicalDeviceId !== deviceId || item.share?.shareId !== shareId) };

    const scope = deviceV2AccountCacheScope(this, API.BASE_URL);
    if (scope) {
      const saved = loadDeviceCatalog(scope);
      if (saved) {
        const kept = saved.filter(item => !item.shared || item.device.logicalDeviceId !== deviceId ||
          item.access?.shareId !== shareId);
        if (kept.length !== saved.length) saveDeviceCatalog(scope, kept, 'partial');
      }
    }

    const card = this.device.dict[deviceId];
    if (!card?.config?.isShared || card.data?.shareId !== shareId) return;
    const dict = Object.assign(Object.create(null), this.device.dict);
    delete dict[deviceId];
    this.device = { dict, list: this.device.list.filter(id => id !== deviceId) };
    this.deviceDataLoader.next(true);
  }

  loadGatewayData(
    currentUser: CurrentUser,
    devices: DeviceKeyLogicalDevice[],
    received: DeviceV2ReceivedDevice[] = [],
    complete = true,
  ): void {
    this.loadGatewayUser(currentUser);
    received = this.latestReceivedGrants(received.filter(item => !this.hasLeftShare(item.logicalDeviceId, item.share?.shareId)));

    this.ownedDeviceCount = new Set(devices
      .filter(device => device.state !== 'deleted')
      .map(device => device.logicalDeviceId)).size;

    const ownedIds = new Set(devices.map((device) => device.logicalDeviceId));

    const inventory = [
      ...devices.map((device) => ({
        device,
        shared: false,
        state: device.state,
        access: null,
      })),
      ...received
        .filter((device) => !ownedIds.has(device.logicalDeviceId) && device.share.state === 'active')
        .map((device) => ({
          device,
          shared: true,
          state: 'active',
          access: device.share,
        })),
    ];

    this.share.byDevice = Object.fromEntries(
      Object.entries(this.share.byDevice).filter(([deviceId]) => ownedIds.has(deviceId)),
    );

    this.share.received = received.filter(device => !ownedIds.has(device.logicalDeviceId) && device.share.state === 'active');
    // Subscribers must see the same directory and grants in a single update.
    // Login can resolve the account ID only at /me. Join visual history to
    // these authoritative rows before replacing the previous envelope.
    const scope = this.auth?.uuid === currentUser.id ? this.currentCatalogScope() : undefined;
    this.applyDeviceInventory(inventory, false, undefined, scope && catalogOwnerImages(scope, inventory));

    if (scope) {
      // The owner request completed even if the separate share lookup failed.
      // Never carry an unverified grant into the replacement snapshot.
      const cacheable = complete ? inventory : inventory.filter(item => !item.shared);
      if (complete || cacheable.length) saveDeviceCatalog(scope, cacheable.map(item => this.catalogEntry(item)),
        complete ? 'complete' : 'partial');
      else removeDeviceCatalog(scope, true);
    }
    // A synchronous subscriber can remove a card or switch account. Finish
    // writing this snapshot first so it cannot undo that later change.
    this.publishDeviceInventory();
  }

  private catalogEntry(item: DeviceCatalogItem): DeviceCatalogItem {
    const current = this.device.dict[item.device.logicalDeviceId];
    return { ...item, device: { ...item.device, name: current?.name || item.device.name,
      displayMetadata: current?.displayMetadata } };
  }

  // Versions only order changes to the same grant. A replacement grant
  // starts at version 1, so compare issue times across distinct IDs instead.
  // An omitted row stays omitted, even when an older active row is in memory.
  private latestReceivedGrants(rows: DeviceV2ReceivedDevice[]): DeviceV2ReceivedDevice[] {
    const known = new Map(this.share.received.map(row => [row.logicalDeviceId, row.share]));
    return rows.map(row => {
      const id = row.logicalDeviceId;
      const card = this.device.dict[id];
      const old: DeviceV2ShareGrant | undefined = known.get(id) ?? (card?.config?.isShared ? card.share : undefined);
      const next = row.share;
      if (next?.state !== 'active') return row;
      if (old?.state === 'active' && !this.hasLeftShare(id, old.shareId)) {
        const older = old.shareId === next.shareId ? old.version > next.version
          : old.createdAt > next.createdAt;
        if (older) return { ...row, share: old };
      }
      known.set(id, next);
      return row;
    });
  }

  // The second read confirms omissions. Keep any newer grant already seen
  // on the first read, but use only the final list for the received tab.
  updateReceivedShareCards(rows: DeviceV2ReceivedDevice[], first: DeviceV2ReceivedDevice[] = []): void {
    const observations = this.latestReceivedGrants([...first, ...rows]);
    this.share = { ...this.share, received: observations.slice(first.length) };
    const replacements = new Map<string, DeviceCatalogItem>();
    const confirmed = new Map(rows.map(row => [row.logicalDeviceId, row]));
    const displays = new Map<string, DeviceDisplayMetadata>();
    const byId = new Map(observations.map(row => [row.logicalDeviceId, row]));
    for (const [id, row] of byId) {
      const card = this.device.dict[id];
      const grant = row.share;
      if (!card?.config?.isShared || grant?.state !== 'active') continue;
      // Compare directory rights, never the live console's effective rights:
      // it may independently disable a command while the device is offline.
      const old: DeviceV2ShareGrant | undefined = card.share;
      if (old && old.shareId === grant.shareId && old.role === grant.role &&
        !!old.canEditConsole === !!grant.canEditConsole &&
        JSON.stringify(old.commandEndpointKeys) === JSON.stringify(grant.commandEndpointKeys)) {
        card.share = grant;
        // Display revisions advance independently of grant versions. Only the
        // confirmed row may rename a card: merging grants can retain a newer
        // grant while the rest of the row belongs to an earlier share.
        const source = confirmed.get(id);
        if (source?.share.shareId === grant.shareId && source.share.role === grant.role
          && source.share.state === 'active' && 'displayMetadata' in source) {
          try {
            const display = parseDeviceDisplayMetadata(source.displayMetadata, id);
            if (display.name === source.name && (!card.displayMetadata || display.revision > card.displayMetadata.revision)) {
              card.name = card.config.customName = display.name;
              card.displayMetadata = display;
              displays.set(id, display);
            }
          } catch { /* Ignore a malformed optional label, as in the full inventory. */ }
        }
        continue;
      }
      // A first-read-only downgrade to read-only can safely take effect.
      // Wait for the next full observation before enabling control or editing.
      if (!confirmed.has(id) && (grant.role === 'operator' || grant.canEditConsole)) continue;
      replacements.set(id, { device: row, state: 'active', shared: true, access: grant });
    }
    if (!replacements.size && !displays.size) return;
    // Keep unrelated shared cards, including those still awaiting confirmation.
    // Only a full inventory can establish ownership for a previously unseen ID.
    if (replacements.size) this.applyDeviceInventory([...replacements.values()], false, 'all');
    const scope = deviceV2AccountCacheScope(this, API.BASE_URL);
    const cached = scope && loadDeviceCatalog(scope);
    if (scope && cached) saveDeviceCatalog(scope, cached.map(row => {
      if (!row.shared) return row;
      const id = row.device.logicalDeviceId;
      const newer = replacements.get(id);
      if (newer) return this.catalogEntry(newer);
      const grant = confirmed.get(id)?.share;
      return displays.has(id) && grant && row.access?.shareId === grant.shareId && row.access.role === grant.role
        ? this.catalogEntry(row) : row;
    }), 'partial');
    const inventory = this.device;
    for (const [id, displayMetadata] of displays) {
      if (this.device !== inventory) return;
      inventory.dict[id]?.subject?.next({ displayMetadata });
    }
    // A label refresh is not a new demand for presence subscriptions.
    if (replacements.size && this.device === inventory) this.publishDeviceInventory();
  }

  // The two directories have independent failure modes. A verified revocation
  // remains authoritative even when the owner request timed out. Keep live
  // owners and their state intact, and defer adding new IDs until both lists
  // can establish ownership.
  reconcileExistingShares(received: DeviceV2ReceivedDevice[]): void {
    const existing = new Set(this.device.list.filter(id => this.device.dict[id]?.config?.isShared));
    if (!existing.size) return;
    const current = this.latestReceivedGrants(received.filter(device => existing.has(device.logicalDeviceId) && device.share.state === 'active'
      && !this.hasLeftShare(device.logicalDeviceId, device.share.shareId)));
    const shares = current.map(device => ({ device, shared: true, state: 'active', access: device.share }));
    this.share.received = current;
    this.applyDeviceInventory(shares, false, 'owners');
    const scope = deviceV2AccountCacheScope(this, API.BASE_URL);
    const cached = scope && loadDeviceCatalog(scope);
    if (scope && cached) saveDeviceCatalog(scope, [
      ...cached.filter(row => !row.shared), ...shares.map(row => this.catalogEntry(row)),
    ], 'partial');
    this.publishDeviceInventory();
  }

  private currentCatalogScope() {
    try {
      return this.authScope && isAuthSessionScopeCurrent(this.authScope)
        ? deviceV2AccountCacheScope(this, this.authScope.authority) : undefined;
    } catch { return; }
  }

  private restoreDeviceCatalog(): void {
    if (this.ownedDeviceCount !== null) return;
    const scope = this.currentCatalogScope();
    const inventory = scope && loadDeviceCatalog(scope);

    if (inventory) {
      // Cold restore has a committed session and a previously verified directory.
      // Visual history alone never restores cards or grants on a new login.
      const icons = this.isAuthCommitted ? catalogOwnerImages(scope, inventory) : undefined;
      this.applyDeviceInventory(inventory, true, undefined, icons);
      this.publishDeviceInventory();
    }
  }

  private applyDeviceInventory(
    inventory: (DeviceCatalogItem & { device: DeviceCatalogItem['device'] & DeviceV2PresenceMetadata })[],
    restored = false,
    retain?: 'owners' | 'all',
    icons?: ReadonlyMap<string, string>,
  ): void {
    const previousDevices = this.device?.dict || {};
    const deviceDict: Record<string, BlinkerDevice> = Object.create(null);
    if (retain) {
      for (const id of this.device.list) {
        const card = previousDevices[id];
        if (card && (!card.config?.isShared || retain === 'all')) deviceDict[id] = card;
      }
    }

    for (const item of inventory) {
      const gatewayDevice = item.device;
      const id = gatewayDevice.logicalDeviceId;

      if (!id) continue;

      // A changed grant shouldn't inherit a different role's panel or callbacks.
      const old = previousDevices[id];
      const previous = old && old.deviceType === gatewayDevice.deviceType && !!old.config?.isShared === item.shared
        && (!item.shared || (old.data?.shareId === item.access?.shareId && old.data?.accessRole === item.access?.role))
        ? old : undefined;
      const previousConfig = this.isRecord(previous?.config)
        ? previous.config
        : {};

      const previousData = this.isRecord(previous?.data)
        ? previous.data
        : {};

      const data: Record<string, unknown> = {
        ...previousData,
        state: item.state === 'active'
          ? 'waiting'
          : 'offline',
        enable: false,
        cloudReachable: gatewayDevice.cloudReachable ?? null,
        cloudLastSeenAt: gatewayDevice.cloudLastSeenAt ?? null,
        manifestRevision: gatewayDevice.manifestRevision ?? null,
        manifestFingerprint: gatewayDevice.manifestFingerprint ?? null,
        manifestUpdatedAt: gatewayDevice.manifestUpdatedAt ?? null,
        ...(item.access ? {
          accessRole: item.access.role,
          shareId: item.access.shareId,
          // Retain the role for the manifest cache key only on offline restore.
          canCommand: !restored && item.access.role === 'operator',
          commandEndpointKeys: restored ? [] : item.access.commandEndpointKeys,
        } : {}),
      };

      // Server inventory is the shared display authority, never an older local
      // nickname. A delayed inventory response cannot undo a newer CAS receipt.
      let displayMetadata: DeviceDisplayMetadata | undefined;
      try {
        if (gatewayDevice.displayMetadata) {
          const incoming = parseDeviceDisplayMetadata(gatewayDevice.displayMetadata, id);
          if (incoming.name === gatewayDevice.name) displayMetadata = incoming;
        }
      } catch { /* Ignore malformed display hints; never derive capabilities from them. */ }
      const previousDisplay = previous?.displayMetadata as DeviceDisplayMetadata | undefined;
      if (previousDisplay && (!displayMetadata || previousDisplay.revision > displayMetadata.revision)) {
        displayMetadata = previousDisplay;
      }
      const customName = displayMetadata?.name || gatewayDevice.name || id;
      const priorImage = this.nonEmptyString(previousConfig['image']);
      // Active views and pending UI-config requests share this object. Copying
      // it during inventory refresh would fork the device's current panel mode.
      const config = Object.assign(previousConfig, {
        customName,
        image: item.state !== 'active' ? DEFAULT_INVENTORY_IMAGE
          : priorImage && priorImage !== DEFAULT_INVENTORY_IMAGE ? priorImage
          : icons?.get(id) ?? DEFAULT_INVENTORY_IMAGE,
        broker: 'blinker',
        mode: 'bbp2',
        disabled: item.state !== 'active',
        isShared: item.shared,
        canEditConsole: !item.shared || (!restored && item.access?.canEditConsole === true),
      }) as BlinkerDevice['config'];

      deviceDict[id] = {
        ...gatewayDevice,
        name: customName,
        displayMetadata,
        id,
        deviceName: id,
        deviceType: gatewayDevice.deviceType,
        config,
        data,
        storage: previous?.storage || {},
        subject: previous?.subject || new Subject<unknown>(),
      } as BlinkerDevice;
    }

    const previousDeviceList = Array.isArray(this.device?.list)
      ? this.device.list.filter(
          (deviceId, index, list) =>
            !!deviceDict[deviceId] && list.indexOf(deviceId) === index,
        )
      : [];

    const deviceList = [
      ...previousDeviceList,
      ...Object.keys(deviceDict).filter(
        (deviceId) => !previousDeviceList.includes(deviceId),
      ),
    ];

    this.device = { dict: deviceDict, list: deviceList };
  }

  private publishDeviceInventory(): void {
    this.deviceDataLoader.next(true);

    if (this.firstBoot) {
      this.initCompleted.next(true);

      this.firstBoot = false;
    }
  }

  updateDeviceV2Presence(
    logicalDeviceId: string,
    cloudReachable: boolean | null,
    cloudLastSeenAt: number | null,
  ): void {
    const device = this.device?.dict?.[logicalDeviceId];

    if (!device) return;

    device.data = {
      ...(this.isRecord(device.data) ? device.data : {}),
      cloudReachable,
      cloudLastSeenAt,
    };

    device.subject?.next({ cloudReachable, cloudLastSeenAt });
  }

  updateDeviceV2DisplayMetadata(candidate: DeviceDisplayMetadata): void {
    const metadata = parseDeviceDisplayMetadata(candidate);
    const device = this.device?.dict?.[metadata.logicalDeviceId] as BlinkerDevice | undefined;
    if (!device || (device.displayMetadata && device.displayMetadata.revision > metadata.revision)) return;
    device.name = metadata.name;
    device.displayMetadata = metadata;
    device.config.customName = metadata.name;
    const scope = deviceV2AccountCacheScope(this, API.BASE_URL);
    const catalog = scope && loadDeviceCatalog(scope);
    if (scope && catalog) {
      for (const item of catalog) if (item.device.logicalDeviceId === metadata.logicalDeviceId) {
        item.device.name = metadata.name;
        item.device.displayMetadata = metadata;
      }
      saveDeviceCatalog(scope, catalog, 'partial');
    }
    device.subject?.next({ displayMetadata: metadata });
    this.deviceDataLoader.next(true);
  }

  loadGatewayUser(currentUser: CurrentUser): void {
    if (this._auth) {
      const committed = this.committedAuth.has(this._auth);
      const writeId = this.nativeWriteIds.get(this._auth);
      const pending = this.pendingAuth.get(this._auth);
      const changed = this._auth.uuid !== currentUser.id;

      if (this._auth.uuid && changed) {
        if (pending) return;
        this.retirePendingDeviceGuides();
        captureDeviceGuideRetirement(this, this.authScope)();
        this._sessionEpoch += 1;

        this.resetBlinkerMemory();
      }

      this._auth = {
        ...this._auth,
        uuid: currentUser.id,
        token: this._auth.accessToken,
      };
      if (this.authScope) bindAuthSessionScope(this._auth, this.authScope, () => true);
      if (committed) this.committedAuth.add(this._auth);
      if (writeId) this.nativeWriteIds.set(this._auth, writeId);
      const resolved = this._auth;
      if (pending) {
        this.pendingAuth.set(resolved, pending);
        void pending.then(() => this.pendingAuth.delete(resolved));
      }

      if (changed) {
        this.authDataChanged.next();
        // Uncommitted logins have no write ID yet. Persist the resolved
        // account only after the original grant has been acknowledged.
        if (committed && this._auth === resolved) this.persistResolvedProfile(resolved);
      }
    }

    this.user = {
      id: currentUser.id,
      nickname: currentUser.nickname,
      email: currentUser.email,
      ...(currentUser.email_is_virtual === true ? { emailIsVirtual: true } : {}),
      username: currentUser.nickname?.trim() || currentUser.email,
      avatar: currentUser.avatar ?? '',
      phone: currentUser.phone ?? '',
      subscriptionPlan: currentUser.subscription_plan,
      permissions: currentUser.permissions,
      rbacPermissions: currentUser.rbac_permissions,
      entitlementRevision: currentUser.entitlement_revision,
      entitlements: currentUser.entitlements,
    };

    this.userDataLoader.next(true);
  }

  loadRegions(snapshot: RegionSnapshot): void {
    if (this.roomRevision !== null && snapshot.revision < this.roomRevision) return;

    this.room = { list: [...snapshot.order], dict: structuredClone(snapshot.rooms) };
    this.roomRevision = snapshot.revision;
    this.userDataLoader.next(true);
  }

  getDevice(id: string): BlinkerDevice | undefined {
    return this.device?.dict?.[id];
  }

  checkInvalidDevice(deviceList: string[] | undefined): string[] {
    return (deviceList || []).filter((deviceId) => !!this.device?.dict?.[deviceId]);
  }

  checkDeviceList(): void {
    for (const deviceId of Object.keys(this.device?.dict || {})) {
      if (!this.device.list.includes(deviceId)) this.device.list.push(deviceId);
    }
  }

  updateAvatarCache(): void {
    if (!this.user?.avatar) return;

    this.user.avatar = this.user.avatar.split('?')[0] + '?date=' + Date.now();
  }

  private async persistAuthData(auth: AuthData, scope = this.authScope, rotationEpoch?: number,
    loginWriteId?: string): Promise<void> {
    if (!scope || !isAuthSessionScopeCurrent(scope)) return;
    this.removeLegacyAuthData();

    if (!Capacitor.isNativePlatform()) {
      this.persistWebAuthData(auth, scope);

      return;
    }

    const epoch = rotationEpoch ?? this._sessionEpoch;
    await this.configureNativeMutation();
    if (!isAuthSessionScopeCurrent(scope)) return;
    if (epoch !== this._sessionEpoch || !this.authMatches(auth)) return;

    const save = async (pair: AuthData) => {
      // A repair belongs to the already committed login, including its ID.
      const recordId = loginWriteId ?? this.nativeWriteIds.get(pair);
      const record = { ...pair, authority: scope.authority, region: scope.region,
        ...(recordId ? { loginWriteId: recordId } : {}) };
      try {
        // Count the bridge operation, not the local deadline. A settled
        // timeout can still leave the native write capable of landing later.
        const writing = SecureStorage.set(AUTH_STORAGE_KEY, record);
        this.outstandingNativeWrites++;
        const completed = () => { this.outstandingNativeWrites--; };
        void writing.then(completed, completed);
        await this.waitForNativeMutation(writing, async () => {
          // Do not repair over a pending decision on this exact grant.
          await this.pendingAuth.get(auth);
          if (this._sessionEpoch === epoch && this.authMatches(auth)) return;
          let written = await this.authRecordStored(record);
          if (written === undefined) written = await this.authRecordStored(record);
          if (written === undefined) throw new Error('Could not confirm a delayed native write.');
          if (written) await this.persistCurrentAuth();
        });
      } catch (error) {
        // Initial login must still roll back on an explicit rejection. A
        // missing acknowledgement can be resolved by an exact read-back.
        if (rotationEpoch === undefined && !(error instanceof StorageAcknowledgementTimeout)) throw error;
        const written = await this.authRecordStored(record);
        if (written && this._sessionEpoch === epoch) return;
        if (error instanceof StorageAcknowledgementTimeout) {
          // Unknown is not proof of absence. Never replay this pending write.
          if (loginWriteId) this.rejectNativeLogin(loginWriteId);
          if (written) await this.persistCurrentAuth();
          throw error;
        }
        // A late native write may have overwritten a logout or another login,
        // even if the bridge also failed to return a readable result.
        if (this._sessionEpoch !== rotationEpoch) await this.persistCurrentAuth();
        throw error;
      }
    };
    try {
      await save(auth);
    } catch (error) {
      if (error instanceof StorageAcknowledgementTimeout) throw error;
      // The server may already have retired the old refresh token. Retry
      // only this local write, never the grant exchange or a new login.
      const current = () => rotationEpoch !== undefined && this._sessionEpoch === rotationEpoch &&
        this.authScope === scope && isAuthSessionScopeCurrent(scope) && this.authMatches(auth);
      if (!current()) throw error;
      await new Promise<void>(resolve => setTimeout(resolve, 150));
      if (!current() || !this._auth) throw error;
      await save(this._auth);
    }
  }

  private async authRecordStored(expected: AuthData & AuthSessionScope & { loginWriteId?: string }): Promise<boolean | undefined> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const saved: unknown = await Promise.race([
        SecureStorage.get(AUTH_STORAGE_KEY),
        new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), 1_000); }),
      ]);
      if (saved === undefined) return undefined;
      return this.isRecord(saved) && saved['invalidated'] === undefined &&
        saved['loginWriteId'] === expected.loginWriteId &&
        saved['authority'] === expected.authority && saved['region'] === expected.region &&
        saved['uuid'] === expected.uuid && saved['accessToken'] === expected.accessToken &&
        saved['refreshToken'] === expected.refreshToken && saved['tokenType'] === expected.tokenType &&
        saved['token'] === expected.token;
    } catch {
      return undefined;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  private retirePendingDeviceGuides(): void {
    const retire = this.pendingGuideRetirement;
    this.pendingGuideRetirement = undefined;
    retire?.();
  }

  private commitCurrentAuth(pair: AuthData, epoch: number, writeId?: string, onCommit?: () => void): void {
    // Resolving the user's id may have replaced the object while storage was pending.
    if (!this._auth || this._sessionEpoch !== epoch || !this.authMatches(pair)) return;
    const current = this._auth;
    onCommit?.();
    this.committedAuth.add(current);
    if (writeId) this.nativeWriteIds.set(current, writeId);
    this.authCommitCompleted.next(epoch);
    if (this._auth === current && current.uuid !== pair.uuid) this.persistResolvedProfile(current);
  }

  private persistResolvedProfile(resolved: AuthData): void {
    void this.persistAuthData(resolved).then(() => {
      if (this._auth !== resolved) return this.persistCurrentAuth();
    }).catch(error => this.authStorageCleanupError.next(error));
  }

  private trackPendingAuth(auth: AuthData): () => void {
    let settle!: () => void;
    this.pendingAuth.set(auth, new Promise<void>(resolve => { settle = resolve; }));
    return () => {
      this.pendingAuth.delete(auth);
      settle();
    };
  }

  private async persistCurrentAuth(): Promise<void> {
    // A repair write/remove may itself finish after a newer login. Reconcile
    // until the completed storage operation belongs to the current session.
    for (;;) {
      const current = this._auth;
      const scope = this.authScope;
      const epoch = this._sessionEpoch;
      // Never write a provisional login on behalf of an older operation.
      const pending = current && this.pendingAuth.get(current);
      if (pending) {
        await pending;
        continue;
      }
      const unchanged = () => this._sessionEpoch === epoch && this._auth === current && this.authScope === scope;
      try {
        if (!Capacitor.isNativePlatform()) {
          if (current && scope) this.persistWebAuthData(current, scope);
          else this.clearWebAuthData();
        } else if (current) {
          await this.persistAuthData(current, scope);
        } else {
          await this.configureNativeMutation();
          if (!unchanged()) continue;
          await this.removeNativeAuth(epoch);
        }
      } catch (error) {
        if (unchanged()) throw error;
        continue;
      }
      if (unchanged()) return;
    }
  }

  private async waitForNativeMutation(operation: Promise<unknown>, late?: () => Promise<void>): Promise<void> {
    let timer: ReturnType<typeof setTimeout>;
    const timeout = new StorageAcknowledgementTimeout('Native session operation not acknowledged.');
    try {
      await Promise.race([operation, new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(timeout), AUTH_RESTORE_TIMEOUT_MS);
      })]);
    } catch (error) {
      // A timeout releases the caller, not the bridge. Either a delayed
      // acknowledgement or a delayed rejection can follow a mutation.
      if (error === timeout && late) {
        void operation.then(late, late).catch(() =>
          this.authStorageCleanupError.next(new Error('Could not reconcile the native session.')));
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  private async configureNativeMutation(): Promise<void> {
    const pending = this.configureSecureStorage();
    try {
      await this.waitForNativeMutation(pending);
    } catch (error) {
      if (error instanceof StorageAcknowledgementTimeout && this.secureStorageReady === pending) {
        this.secureStorageReady = null;
      }
      throw error;
    }
  }

  private async removeNativeAuth(epoch: number): Promise<void> {
    await this.waitForNativeMutation(SecureStorage.remove(AUTH_STORAGE_KEY), async () => {
      if (this._sessionEpoch !== epoch && this._auth) await this.persistCurrentAuth();
    });
  }

  private async clearPersistedAuthData(): Promise<unknown | null> {
    if (!Capacitor.isNativePlatform()) return this.clearWebAuthData();

    const epoch = this._sessionEpoch;
    try {
      await this.configureNativeMutation();
    } catch (error) {
      return error;
    }

    let lastError: unknown = null;

    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (this._sessionEpoch !== epoch) return null;
      try {
        await this.removeNativeAuth(epoch);

        return null;
      } catch (error) {
        if (error instanceof StorageAcknowledgementTimeout) return error;
        lastError = error;
      }
    }

    if (this._sessionEpoch !== epoch) return null;
    try {
      await this.waitForNativeMutation(SecureStorage.set(AUTH_STORAGE_KEY, { invalidated: true }), async () => {
        if (this._sessionEpoch !== epoch && this._auth) await this.persistCurrentAuth();
      });
    } catch (error) {
      return error;
    }

    if (this._sessionEpoch !== epoch) return null;
    try {
      await this.removeNativeAuth(epoch);

      return null;
    } catch (error) {
      return error || lastError;
    }
  }

  private confirmNativeMarker(writeId: string, login: boolean, overlapsWrite: boolean): void {
    // An older profile write or provisional login can land after a newer
    // grant even when there was no explicit logout in between.
    const key = AUTH_INVALIDATED_STORAGE_KEY;
    const required = 'only:' + writeId;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const storage = this.getLocalStorage();
        if (!storage) break;
        const marker = storage.getItem(key);
        if (marker === '1' && !login) break;
        if (marker === required) return;
        let readOnly = false;
        try { storage.setItem(key, required); } catch { readOnly = true; }
        const saved = storage.getItem(key);
        if (saved === required) return;
        // Original marker-free installs can use native storage alone when
        // WebView writes are denied. Never drop an existing restriction or
        // fall back when a superseded write might still overwrite this grant.
        if (attempt === 1 && readOnly && !overlapsWrite && marker === null && saved === null) return;
      } catch {
        // Retry only this local marker, never the login or token exchange.
      }
    }
    const error = new Error('The native login marker could not be confirmed.');
    this.authStorageCleanupError.next(error);
    throw error;
  }

  private authIsInvalidated(loginWriteId?: unknown): boolean | undefined {
    try {
      const storage = this.getLocalStorage();
      if (!storage) return undefined;
      const marker = storage.getItem(AUTH_INVALIDATED_STORAGE_KEY);
      if (marker === '1') return true;
      if (marker === null) return false;
      if (marker.startsWith('only:')) {
        if (marker !== 'only:' && !NATIVE_WRITE_ID.test(marker.slice(5))) return undefined;
        if (loginWriteId === undefined) return false;
        return typeof loginWriteId !== 'string' || !loginWriteId || marker !== 'only:' + loginWriteId;
      }
      const ids = marker.split(',');
      if (ids.length > 64 || ids.some(id => !NATIVE_WRITE_ID.test(id))) return undefined;
      return typeof loginWriteId === 'string' && ids.includes(loginWriteId);
    } catch {
      return undefined;
    }
  }

  // If a rejected write may still be on disk, quarantine just the opaque
  // login write ID. Never store credentials or discard an unrelated record.
  private rejectNativeLogin(id: string): (() => void) | undefined {
    try {
      const storage = this.getLocalStorage();
      if (!storage) throw new Error();
      const marker = storage.getItem(AUTH_INVALIDATED_STORAGE_KEY);
      if (marker === '1' || marker?.startsWith('only:')) return;
      const ids = marker ? marker.split(',') : [];
      // At saturation, require the next acknowledged login for tagged
      // records instead of dropping an unresolved ID or growing forever.
      if (ids.length >= 64) {
        storage.setItem(AUTH_INVALIDATED_STORAGE_KEY, 'only:');
        return;
      }
      const held = [...ids, id].join(',');
      storage.setItem(AUTH_INVALIDATED_STORAGE_KEY, held);
      // A read that rules this write out may release its own marker, never
      // a newer failure or an explicit logout from another operation.
      return () => {
        if (storage.getItem(AUTH_INVALIDATED_STORAGE_KEY) !== held) return;
        if (marker === null) storage.removeItem(AUTH_INVALIDATED_STORAGE_KEY);
        else storage.setItem(AUTH_INVALIDATED_STORAGE_KEY, marker);
      };
    } catch {
      this.authStorageCleanupError.next(new Error('The native login marker is unavailable.'));
      return undefined;
    }
  }

  private markAuthInvalidated(): unknown | null {
    try {
      const storage = this.getLocalStorage();

      if (!storage) return new Error('Persistent invalidation storage is unavailable.');

      storage.setItem(AUTH_INVALIDATED_STORAGE_KEY, '1');

      return null;
    } catch (error) {
      return error;
    }
  }

  private configureSecureStorage(): Promise<void> {
    if (!this.secureStorageReady) {
      const pending = SecureStorage.setKeyPrefix('blinker_').catch(error => {
        // Do not retain a rejected initialization forever. Only a later caller
        // may try again; this failure never starts another storage operation.
        if (this.secureStorageReady === pending) this.secureStorageReady = null;
        throw error;
      });
      this.secureStorageReady = pending;
    }

    return this.secureStorageReady;
  }

  private removeLegacyAuthData(): void {
    try {
      this.getLocalStorage()?.removeItem('auth');
    } catch {
      // Storage can be unavailable in privacy modes. Tokens remain in memory.
    }
  }

  private webAuthStorageKey(): string {
    return environment.production ? WEB_AUTH_STORAGE_KEY : DEV_WEB_AUTH_STORAGE_KEY;
  }

  private loadWebAuthData(scope: AuthSessionScope): void {
    const storage = this.getSessionStorage();

    if (!storage) return;

    const key = this.webAuthStorageKey();
    try {
      if (environment.production) storage.removeItem(DEV_WEB_AUTH_STORAGE_KEY);
      const raw = storage.getItem(key);

      if (!raw) return;

      const value: unknown = JSON.parse(raw);
      // Production credentials belong to this tab, Gateway and identity region.
      // Never promote a development session or use persistent localStorage tokens.
      if (environment.production && (!this.isRecord(value) || value['version'] !== 1
        || value['authority'] !== scope.authority || value['region'] !== scope.region)) {
        storage.removeItem(key);
        return;
      }
      const saved: unknown = environment.production ? (value as Record<string, unknown>)['auth'] : value;

      if (!this.isValidAuth(saved)) {
        storage.removeItem(key);

        return;
      }

      this.restoreAuthData(saved, scope);
    } catch {
      try {
        storage.removeItem(key);
      } catch {
        // The app remains signed out when session storage is unavailable.
      }
    }
  }

  private persistWebAuthData(auth: AuthData, scope: AuthSessionScope): void {
    const storage = this.getSessionStorage();

    if (!storage) throw new Error('Session storage is unavailable.');

    const saved = {
      accessToken: auth.accessToken,
      refreshToken: auth.refreshToken,
      tokenType: auth.tokenType,
      ...(this.nonEmptyString(auth.uuid) ? { uuid: auth.uuid } : {}),
    };
    const value = environment.production
      ? { version: 1, authority: scope.authority, region: scope.region, auth: saved } : saved;
    if (environment.production) storage.removeItem(DEV_WEB_AUTH_STORAGE_KEY);
    storage.setItem(this.webAuthStorageKey(), JSON.stringify(value));
  }

  private clearWebAuthData(): unknown | null {
    try {
      this.getSessionStorage()?.removeItem(DEV_WEB_AUTH_STORAGE_KEY);
      this.getSessionStorage()?.removeItem(WEB_AUTH_STORAGE_KEY);

      return null;
    } catch (error) {
      return error;
    }
  }

  private restoreAuthData(saved: AuthData, scope: AuthSessionScope): void {
    this._sessionEpoch += 1;
    this.authScope = scope;

    this._auth = {
      accessToken: saved.accessToken,
      refreshToken: saved.refreshToken,
      tokenType: saved.tokenType,
      ...(this.nonEmptyString(saved.uuid) ? { uuid: saved.uuid } : {}),
      token: this.nonEmptyString(saved.token)
        ? saved.token
        : saved.accessToken,
    };
    bindAuthSessionScope(this._auth, scope, () => true);
    this.committedAuth.add(this._auth);
    const writeId = (saved as AuthData & { loginWriteId?: unknown }).loginWriteId;
    if (typeof writeId === 'string') this.nativeWriteIds.set(this._auth, writeId);

    this.authDataLoader.next(true);
    this.authDataChanged.next();
    this.restoreDeviceCatalog();
  }

  private isValidAuth(value: unknown): value is AuthData {
    if (!this.isRecord(value)) return false;

    return this.nonEmptyString(value['accessToken']) !== '' &&
      this.nonEmptyString(value['refreshToken']) !== '' &&
      this.nonEmptyString(value['tokenType']) !== '';
  }

  private authMatches(
    value: Pick<AuthData, 'accessToken' | 'refreshToken'>,
  ): boolean {
    return this._auth?.accessToken === value.accessToken &&
      this._auth.refreshToken === value.refreshToken;
  }

  private createInstallationId(): string {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID();
    }

    const bytes = new Uint8Array(16);

    crypto.getRandomValues(bytes);

    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;

    const hex = Array.from(bytes, (value) => value.toString(16).padStart(2, '0'));

    return hex.slice(0, 4).join('') + '-' + hex.slice(4, 6).join('') + '-' +
      hex.slice(6, 8).join('') + '-' + hex.slice(8, 10).join('') + '-' +
      hex.slice(10).join('');
  }

  private getLocalStorage(): Storage | null {
    try {
      return typeof localStorage === 'undefined' ? null : localStorage;
    } catch {
      return null;
    }
  }

  private getSessionStorage(): Storage | null {
    try {
      return typeof sessionStorage === 'undefined' ? null : sessionStorage;
    } catch {
      return null;
    }
  }

  private isRecord(value: unknown): value is Record<string, any> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
  }

  private nonEmptyString(value: unknown): string {
    return typeof value === 'string' && value.trim() ? value.trim() : '';
  }

  private emptyOrder(): OrderData {
    return { dict: {}, list: [] };
  }

  private emptyShare(): ShareDate {
    return { byDevice: {}, received: [] };
  }

  private emptyUser(): UserData {
    return { username: '', avatar: '', phone: '' };
  }
}
