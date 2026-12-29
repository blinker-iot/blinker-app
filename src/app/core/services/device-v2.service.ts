import { HttpClient, HttpContext } from '@angular/common/http';
import { inject, Injectable, Injector, NgZone, OnDestroy, signal } from '@angular/core';
import { BehaviorSubject, Observable, Subject, defer, filter, firstValueFrom, forkJoin, fromEvent, switchMap, takeUntil, throwError, timeout } from 'rxjs';

import { API } from '../../configs/api.config';
import { getServiceRegion, type ServiceRegion } from '../../configs/service-region.config';
import { assertDeviceV2AccountContext, captureDeviceV2AccountContext } from '../device-v2/account-scope';
import { base64UrlEncode } from '../device-v2/base64url';
import { DeviceV2AccountClient, DeviceV2AccountState, DeviceV2AccountSuspendedError } from '../device-v2/account-client';
import { isGatewayRoutedDevice } from '../device-v2/device-routing';
import { wiFiProvCloudBoundary } from '../device-v2/provisioning/wifiprov-cloud-boundary';
import { openMqttDeviceV2Channel } from '../device-v2/mqtt-channel';
import { GATEWAY_NO_AUTH_REPLAY } from '../injectable/server.interceptor';
import { AccountConnectionResponse, GatewayHttpError } from '../model/response.model';
import {
  BBP2_MAX_FRAME_BYTES,
  DeviceV2Ack,
  DeviceV2CommandFeedback,
  DeviceV2CommandScope,
  DeviceV2EndpointAccess,
  DeviceV2EndpointKind,
  DeviceV2Manifest,
  DeviceV2ManifestField,
  DeviceV2Store,
  DeviceV2TargetSnapshot,
  DeviceV2TelemetryLease,
  DeviceV2TelemetryOptions,
  DeviceV2Value,
  decodeCachedManifest,
  decodeEndpointValue,
} from '../protocol/device-v2';
import { DataService } from './data.service';
import { ReceivedShareRefreshService } from './received-share-refresh.service';
import { UserService } from './user.service';
import { DeviceV2ManifestCache } from './device-v2-manifest-cache.service';
import { DeviceV2DemandOwner, DeviceV2DirectOwner } from '../protocol/device-v2/connection-demand';
import { isLogicalDeviceReferenceId } from '../protocol/device-v2/logical-device-reference';

export type { DeviceV2AccountState } from '../device-v2/account-client';

interface MigrationRefresh {
  epoch: number;
  accountId?: string;
  region: ServiceRegion;
  task?: Promise<void>;
  presencePending: boolean;
  cancelled: boolean;
}

interface BrokerSnapshotResource {
  logicalDeviceId: string;
  tenantId: string;
  updatedAt: number;
}

interface BrokerSnapshotState extends BrokerSnapshotResource {
  manifestFingerprint: string;
  revision: number;
  values: Record<string, { type: number; cbor: string }>;
}

@Injectable({ providedIn: 'root' })
export class DeviceV2Service implements OnDestroy {
  readonly state = new BehaviorSubject<DeviceV2AccountState>('idle');
  readonly store: DeviceV2Store;
  private readonly commandChanges = new Subject<string>();
  readonly commandFeedbackChanges = this.commandChanges.asObservable();
  private readonly client: DeviceV2AccountClient;
  private accountId?: string;
  private inventoryReset?: Promise<void>;
  private inventoryRead = 0;
  private localGeneration = 0;
  private readonly unsubscribeBoundary: () => void;
  private readonly localPause = signal<{
    account: string; epoch: number; authority: string; blocked: boolean;
  } | undefined>(undefined);
  private readonly reads = new Map<object, Promise<DeviceV2Manifest>>();
  private readonly cancelReads = new Subject<void>();
  private readonly unsubscribeAccess: () => void;
  private readonly injector = inject(Injector);
  private migrationRefresh?: MigrationRefresh;
  // Only the two display fields accepted by the store, scoped to the current
  // account epoch and grant. A null entry marks a late, unowned Store update.
  private readonly inventoryPresence = new Map<string, {
    scope: object; device: object; cloudReachable: boolean | null; cloudLastSeenAt: number | null;
    presenceLost: boolean;
  } | null>();

  constructor(
    private readonly http: HttpClient,
    private readonly data: DataService,
    zone: NgZone,
    private readonly manifestCache: DeviceV2ManifestCache,
  ) {
    this.client = new DeviceV2AccountClient(
      signal => this.readConnectionCredential(signal),
      (response, signal) => openMqttDeviceV2Channel(response.mqtt, undefined, signal),
      {
        // This callback only supplies the local access fence. The session
        // requests the actual field bitmap from the negotiated physical route.
        commandAccess: ({ account }): DeviceV2CommandScope | undefined => {
          if (!account?.accountId || account.accountId !== data.auth?.uuid) return;
          const authority = API.BASE_URL;
          const epoch = data.sessionEpoch;
          return (id, _fingerprint, key) => {
            if (authority !== API.BASE_URL || epoch !== data.sessionEpoch || account.accountId !== data.auth?.uuid
              || wiFiProvCloudBoundary.blocked || !manifestCache.canDisplay(id)) return;
            const device = data.getDevice(id);
            if (device?.config?.mode !== 'bbp2' || !device.cloudEnabled || device.deviceType === 'edge-hub'
              || isGatewayRoutedDevice(device) || device.config.disabled || device.config.isPreview) return;
            if (device.config.isShared && (device.data?.canCommand !== true
              || (device.data.commandEndpointKeys !== null && (!Array.isArray(device.data.commandEndpointKeys)
                || !device.data.commandEndpointKeys.includes(key))))) return;
            const grant = manifestCache.scope(id);
            return grant ? { grant, device } : undefined;
          };
        },
        onCommandFeedback: id => zone.run(() => this.commandChanges.next(id)),
      },
    );
    this.store = this.client.store;
    // The account store outlives individual device grants. Presence updates
    // otherwise re-publish the old accepted schema and values after a re-bind.
    const access = manifestCache.changes$?.subscribe(change => {
      if (!change.invalidated) return;
      const previous = this.inventoryPresence.get(change.id);
      this.inventoryPresence.delete(change.id);
      this.store.clear(change.id);
      // A fresh inventory may already have installed a different grant.
      if (previous && previous.device === data.getDevice(change.id)) {
        data.updateDeviceV2Presence(change.id, null, null);
      }
    });
    this.unsubscribeAccess = () => access?.unsubscribe();
    this.unsubscribeBoundary = wiFiProvCloudBoundary.subscribe(blocked => {
      if (blocked) {
        this.rememberLocalPause();
        this.cancelCloudWork('local');
      } else {
        // Release is not a new demand for MQTT. Keep the home action until
        // the user refreshes inventory or another permitted read reconnects.
        this.localPause.update(pause => pause && { ...pause, blocked: false });
      }
      void this.client.setSuspended(blocked).catch(() => undefined);
    });
    this.store.subscribe((logicalDeviceId, snapshot) => zone.run(() => {
      if (snapshot.manifestAccepted && snapshot.manifest) {
        manifestCache.save(logicalDeviceId, snapshot.manifest);
      }
      const current = this.inventoryPresence.get(logicalDeviceId);
      if (!current) {
        // An old subscription can still publish between removal and re-grant.
        // Its timestamp must not reject the new grant's first inventory row.
        if (snapshot.cloudReachable !== null || snapshot.cloudLastSeenAt !== null || snapshot.cloudPresenceLost) {
          this.inventoryPresence.set(logicalDeviceId, null);
        } else {
          this.inventoryPresence.delete(logicalDeviceId);
        }
        return;
      }
      const device = data.getDevice(logicalDeviceId);
      if (!device || current.device !== device) return;
      const firstLoss = snapshot.cloudPresenceLost === true && !current.presenceLost;
      current.presenceLost = snapshot.cloudPresenceLost === true;
      current.cloudReachable = snapshot.cloudReachable;
      current.cloudLastSeenAt = snapshot.cloudLastSeenAt;
      if (firstLoss && device.config?.isShared && device.data?.shareId && !wiFiProvCloudBoundary.blocked
        && !this.migrationRefresh && current.scope === manifestCache.scope(logicalDeviceId)
        && manifestCache.canDisplay(logicalDeviceId)) {
        this.injector.get(ReceivedShareRefreshService).hint();
      }
      data.updateDeviceV2Presence(logicalDeviceId, current.cloudReachable, current.cloudLastSeenAt);
    }));
    data.deviceDataLoader.subscribe(loaded => {
      if (!loaded) return;
      if (this.migrationRefresh?.epoch === data.sessionEpoch) {
        this.migrationRefresh.presencePending = true;
      } else {
        void this.watchInventoryPresence(data).catch(() => undefined);
      }
    });
    this.client.subscribeState(value => zone.run(() => {
      if (value !== 'stopped') this.localPause.set(undefined);
      this.state.next(value);
    }));
    this.accountId = data.auth?.uuid;
    let accountEpoch = data.sessionEpoch;
    data.authDataChanged.subscribe(() => {
      const nextAccountId = data.auth?.uuid;
      const identityChanged = !data.auth
        || (this.migrationRefresh && this.migrationRefresh.epoch !== data.sessionEpoch)
        || (this.accountId !== undefined && (nextAccountId !== this.accountId || accountEpoch !== data.sessionEpoch));
      this.accountId = nextAccountId;
      accountEpoch = data.sessionEpoch;
      if (identityChanged) {
        this.localPause.set(undefined);
        void this.resetInventoryPresence().catch(() => undefined);
      }
    });
  }

  private resetInventoryPresence(): Promise<void> {
    ++this.inventoryRead;
    // Stop the old channel immediately. Its asynchronous teardown clears the
    // store, so a new inventory must wait for all prior closes.
    const previous = this.inventoryReset;
    const reset = this.client.reset();
    const settled = Promise.all([previous, reset.catch(() => undefined)]).then(() => {
      if (this.inventoryReset === settled) this.inventoryReset = undefined;
    });
    this.inventoryReset = settled;
    return settled.then(() => reset);
  }

  ngOnDestroy(): void {
    this.unsubscribeAccess();
    this.cancelCloudWork('stop');
    this.cancelReads.complete();
    this.commandChanges.complete();
    this.unsubscribeBoundary();
    void this.client.stop().catch(() => undefined);
  }

  private readConnectionCredential(signal?: AbortSignal): Promise<AccountConnectionResponse> {
    const abort = new Observable<void>(subscriber => {
      const stop = () => { subscriber.next(); subscriber.complete(); };
      if (signal?.aborted) { stop(); return; }
      signal?.addEventListener('abort', stop, { once: true });
      return () => signal?.removeEventListener('abort', stop);
    });
    return firstValueFrom(defer(() => {
      if (wiFiProvCloudBoundary.blocked || signal?.aborted) {
        return throwError(() => new DeviceV2AccountSuspendedError());
      }
      return this.http.get<AccountConnectionResponse>(API.ACCOUNT.CONNECTION, {
        params: { wire: 'bbp2', pv: '2', transport: 'websocket' },
      });
    }).pipe(takeUntil(abort))).catch(error => {
      if (signal?.aborted) throw signal.reason ?? error;
      throw error;
    });
  }

  start(): Promise<void> {
    return this.client.start();
  }

  stop(): Promise<void> {
    this.localPause.set(undefined);
    this.cancelCloudWork('stop');
    return this.client.stop();
  }

  private cancelCloudWork(reason: 'local' | 'stop'): void {
    // Local pauses cloud demand but the current rows still need display state.
    if (reason === 'local') ++this.localGeneration;
    else ++this.inventoryRead;
    if (this.migrationRefresh) this.migrationRefresh.cancelled = true;
    this.cancelReads.next();
  }

  refreshAfterServerMigration(): Promise<void> {
    const current = this.migrationRefresh;
    if (current?.task && this.isCurrentRefresh(current)) return current.task;
    const refresh: MigrationRefresh = {
      epoch: this.data.sessionEpoch, accountId: this.data.auth?.uuid, region: getServiceRegion(),
      presencePending: false, cancelled: false,
    };
    this.migrationRefresh = refresh;
    refresh.task = Promise.resolve().then(() => this.refreshMigratedDevices(refresh)).catch(error => {
      // A reset may reject an in-flight credential request before the next session check.
      this.assertRefreshSession(refresh);
      throw error;
    }).finally(() => {
      if (this.migrationRefresh !== refresh) return;
      const resume = refresh.presencePending && this.isCurrentRefresh(refresh) && !this.inventoryFailed();
      this.migrationRefresh = undefined;
      // A newer inventory load in this session can supersede our own request.
      if (resume) {
        void this.watchInventoryPresence(this.data).catch(() => undefined);
      }
    });
    return refresh.task;
  }

  private isCurrentRefresh(refresh: MigrationRefresh): boolean {
    return this.migrationRefresh === refresh && !!this.data.auth && this.data.auth.uuid === refresh.accountId
      && this.data.sessionEpoch === refresh.epoch && getServiceRegion() === refresh.region
      && !refresh.cancelled && !wiFiProvCloudBoundary.blocked;
  }

  private assertRefreshSession(refresh: MigrationRefresh): void {
    if (refresh.cancelled || wiFiProvCloudBoundary.blocked) throw new DeviceV2AccountSuspendedError();
    if (!this.isCurrentRefresh(refresh)) throw new GatewayHttpError({
      httpStatus: 401, code: 'AUTH_SESSION_CHANGED',
      message: 'The authenticated session changed during the device refresh.',
    });
  }

  private inventoryFailed(): boolean {
    return !!(this.data.userLoadError.value || this.data.deviceLoadError.value || this.data.configLoadError.value);
  }

  private async refreshMigratedDevices(refresh: MigrationRefresh): Promise<void> {
    this.assertRefreshSession(refresh);
    this.cancelReads.next();
    try {
      await this.resetInventoryPresence();
    } finally {
      if (this.isCurrentRefresh(refresh)) {
        for (const id of this.data.device.list) {
          const device = this.data.device.dict[id];
          if (device?.config?.mode !== 'bbp2' || device.cloudEnabled !== true) continue;
          device.data = {
            ...device.data, state: device.config.disabled ? 'offline' : 'waiting', enable: false,
            manifestRevision: null, manifestFingerprint: null, manifestUpdatedAt: null,
          };
          this.data.updateDeviceV2Presence(id, null, null);
        }
      }
    }
    this.assertRefreshSession(refresh);
    const loaded = await this.injector.get(UserService).getAllInfo();
    this.assertRefreshSession(refresh);
    if (!loaded || this.inventoryFailed()) throw new Error('The migrated device inventory could not be refreshed.');
    refresh.presencePending = false;
    await this.client.start();
    this.assertRefreshSession(refresh);
    refresh.presencePending = false;
    await this.watchInventoryPresence(this.data);
    this.assertRefreshSession(refresh);
  }

  ensureReady(logicalDeviceId: string): Promise<void> {
    return this.client.ensureReady(logicalDeviceId);
  }

  waitUntilReady(logicalDeviceId: string, signal?: AbortSignal): Promise<void> {
    return this.client.waitUntilReady(logicalDeviceId, signal);
  }

  acquireStateInterest(logicalDeviceId: string, signal: AbortSignal): Promise<DeviceV2DemandOwner | undefined> {
    return this.client.acquireStateInterest(logicalDeviceId, signal);
  }

  acquireConnectionDemand(logicalDeviceId: string, signal: AbortSignal): Promise<DeviceV2DemandOwner> {
    return this.client.acquireConnectionDemand(logicalDeviceId, signal);
  }

  reserveDirectPriority(logicalDeviceId: string, signal: AbortSignal): Promise<DeviceV2DirectOwner> {
    return this.client.reserveDirectPriority(logicalDeviceId, signal);
  }

  command(logicalDeviceId: string, endpointKey: string, value: unknown, legacyOnly = false): Promise<DeviceV2Ack> {
    return this.client.command(logicalDeviceId, endpointKey, value, legacyOnly);
  }

  commandFeedback(id: string, key: string): DeviceV2CommandFeedback | undefined {
    return this.client.commandFeedback(id, key);
  }

  retireCommandFeedback(id: string): void {
    this.client.retireCommandFeedback(id);
  }

  openTelemetry(
    logicalDeviceId: string,
    endpointKeys: string[],
    intervalMs: number,
    options?: DeviceV2TelemetryOptions,
  ): Promise<DeviceV2TelemetryLease> {
    return this.client.openTelemetry(logicalDeviceId, endpointKeys, intervalMs, options);
  }

  snapshot(logicalDeviceId: string): DeviceV2TargetSnapshot {
    return this.client.snapshot(logicalDeviceId);
  }

  /** Owner-only, read-only GIS snapshot. Never seed the live store or acquire a transport. */
  async readBrokerSnapshot(
    id: string, signal: AbortSignal,
  ): Promise<DeviceV2TargetSnapshot & { stateUpdatedAt: number }> {
    signal.throwIfAborted();
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(id)) {
      throw new Error('DEVICE_V2_BROKER_SNAPSHOT_ID_INVALID');
    }
    if (!this.data.auth?.uuid?.trim() || !this.data.auth.accessToken?.trim()) {
      throw new Error('DEVICE_V2_ACCOUNT_CONTEXT_INVALID');
    }
    const account = captureDeviceV2AccountContext(this.data, API.BASE_URL);
    const region = getServiceRegion();
    const cache = this.manifestCache;
    const scope = cache.scope(id);
    const tenant = this.data.getDevice(id)?.tenantId;
    const assertCurrent = () => {
      signal.throwIfAborted();
      assertDeviceV2AccountContext(this.data, account);
      if (!this.data.auth?.accessToken?.trim() || this.data.auth.uuid !== account.accountId
        || API.BASE_URL !== account.authority || getServiceRegion() !== region) {
        throw new Error('DEVICE_V2_ACCOUNT_CONTEXT_CHANGED');
      }
      if (wiFiProvCloudBoundary.blocked) throw new DeviceV2AccountSuspendedError();
      const device = this.data.getDevice(id);
      if (!scope || cache.scope(id) !== scope || !cache.canDisplay(id)
        || device?.config?.mode !== 'bbp2' || device.config.isShared !== false
        || device.config.disabled || device.config.isPreview || device.tenantId !== tenant
        || ('state' in device && device.state !== undefined && device.state !== 'active')) {
        throw new GatewayHttpError({ httpStatus: 403, code: 'OWNER_REQUIRED', message: '设备访问状态已变化' });
      }
      if (device.cloudEnabled !== true) throw new Error('DEVICE_V2_CLOUD_UNAVAILABLE');
    };
    assertCurrent();

    try {
      const result = await firstValueFrom(forkJoin({
        manifest: this.http.get<{ status: number; data: DeviceV2Manifest & BrokerSnapshotResource }>(
          API.DEVICE_V2.MANIFEST(id),
          { transferCache: false, context: new HttpContext().set(GATEWAY_NO_AUTH_REPLAY, true) },
        ),
        state: this.http.get<{ status: number; data: BrokerSnapshotState }>(
          API.DEVICE_V2.STATE(id),
          { transferCache: false, context: new HttpContext().set(GATEWAY_NO_AUTH_REPLAY, true) },
        ),
      }).pipe(
        switchMap(async ({ manifest, state }) => {
          if (manifest?.status !== 200 || state?.status !== 200) {
            throw new Error('DEVICE_V2_BROKER_SNAPSHOT_INVALID');
          }
          return this.decodeBrokerSnapshot(id, tenant, manifest.data, state.data);
        }),
        timeout(15000),
        takeUntil(fromEvent(signal, 'abort')),
        takeUntil(this.cancelReads),
        takeUntil(cache.changes$.pipe(filter(change => change.id === id && change.invalidated))),
      ));
      assertCurrent();
      return result;
    } catch (error) {
      // An old account's late denial must not revoke a replacement grant.
      assertCurrent();
      const raw = error as { status?: number; error?: { errorCode?: string; code?: string } };
      const status = error instanceof GatewayHttpError ? error.httpStatus : raw?.status;
      if (status === 401 || status === 403 || status === 404 || status === 410) {
        const code = error instanceof GatewayHttpError ? error.code : raw?.error?.errorCode ?? raw?.error?.code;
        const failure = error instanceof GatewayHttpError ? error : new GatewayHttpError({
          httpStatus: status, code: typeof code === 'string' && code ? code : 'DEVICE_V2_ACCESS_UNAVAILABLE',
          message: '无法读取设备状态',
        });
        const pending = code === 'DEVICE_V2_MANIFEST_NOT_READY' || code === 'DEVICE_V2_STATE_NOT_READY';
        // deny() can synchronously invalidate the page's child signal. Preserve
        // the original HTTP failure so the page can still clear its session.
        if (status !== 404 || !pending) cache.deny(id);
        throw failure;
      }
      throw error;
    }
  }

  private async decodeBrokerSnapshot(
    id: string, tenant: string | undefined, manifest: DeviceV2Manifest & BrokerSnapshotResource,
    state: BrokerSnapshotState,
  ): Promise<DeviceV2TargetSnapshot & { stateUpdatedAt: number }> {
    const invalid = () => new Error('DEVICE_V2_BROKER_SNAPSHOT_INVALID');
    if (manifest?.logicalDeviceId !== id || state?.logicalDeviceId !== id
      || typeof manifest.tenantId !== 'string' || !manifest.tenantId || state.tenantId !== manifest.tenantId
      || (tenant !== undefined && tenant !== manifest.tenantId)
      || !this.manifestCache.valid(manifest) || state.manifestFingerprint !== manifest.fingerprint
      || !Number.isInteger(state.revision) || state.revision < 0 || state.revision > 0xffffffff
      || !Number.isSafeInteger(state.updatedAt) || state.updatedAt < 0
      || !state.values || typeof state.values !== 'object' || Array.isArray(state.values)
      || Object.keys(state.values).length > manifest.fields.length) throw invalid();

    // Recompute the canonical Manifest digest outside the account store. Only
    // verified BBP/2 fields and decoded CBOR enter the display snapshot.
    const verifier = new DeviceV2Store(undefined, 1, candidate => candidate === id);
    const verified = await verifier.applyManifestPage(id, decodeCachedManifest(manifest)).catch(() => undefined);
    if (!verified?.manifest) throw invalid();
    const fields = new Map<string, DeviceV2ManifestField>();
    for (const field of verified.manifest.fields) fields.set(field.key, field);
    const values: Record<string, DeviceV2Value> = Object.create(null);
    try {
      for (const [key, stored] of Object.entries(state.values)) {
        const field = fields.get(key);
        if (!field || field.kind !== DeviceV2EndpointKind.Property || stored?.type !== field.type
          || !(field.access & (DeviceV2EndpointAccess.Read | DeviceV2EndpointAccess.Notify))
          || typeof stored.cbor !== 'string' || stored.cbor.length > Math.ceil(BBP2_MAX_FRAME_BYTES * 4 / 3)
          || !/^[A-Za-z0-9_-]+$/.test(stored.cbor)) throw invalid();
        // A valid CBOR zero is one zero byte. The credential decoder rejects it.
        const encoded = Uint8Array.from(
          atob(stored.cbor.replace(/-/g, '+').replace(/_/g, '/')), symbol => symbol.charCodeAt(0),
        );
        if (base64UrlEncode(encoded) !== stored.cbor) throw invalid();
        values[key] = decodeEndpointValue(field, encoded);
      }
    } catch { throw invalid(); }

    return {
      manifest: verified.manifest, manifestAccepted: true, stateRevision: state.revision, stateFresh: true,
      values, eventInterrupted: true, cloudReachable: null, cloudLastSeenAt: null, stateUpdatedAt: state.updatedAt,
    };
  }

  async readStoredManifest(id: string): Promise<DeviceV2Manifest> {
    const scope = this.manifestCache.scope(id);
    if (!scope) throw new Error('设备已移除或暂无访问权限');
    const cached = this.manifestCache.load(id);
    const device = this.data.getDevice(id);
    // The gateway's stored manifest route is owner-only. A share's live
    // capabilities must not be discarded because that route returns 404.
    if (wiFiProvCloudBoundary.blocked || !device?.cloudEnabled || device.config.isShared) {
      if (cached) return cached;
      throw new Error('请在设备连接后查看设备功能');
    }
    // Only the caller with no displayable copy waits for the gateway. A refresh
    // never acquires live state, connects a transport or grants write access.
    let refresh = this.reads.get(scope);
    if (!refresh) {
      refresh = this.refreshManifest(id, scope, cached?.fingerprint)
        .finally(() => this.reads.delete(scope));
      this.reads.set(scope, refresh);
    }
    if (!cached) return refresh;
    void refresh.catch(() => undefined);
    return cached;
  }

  private async refreshManifest(id: string, scope: object, previous?: string): Promise<DeviceV2Manifest> {
    const cache = this.manifestCache;
    try {
      const manifest = await firstValueFrom(this.http.get<{
        status: number;
        errorCode?: string;
        data: DeviceV2Manifest & { logicalDeviceId: string };
      }>(API.DEVICE_V2.MANIFEST(id)).pipe(
        switchMap(async response => {
          if (response.status !== 200 || response.data?.logicalDeviceId !== id || !cache.valid(response.data)) {
            throw new GatewayHttpError({ httpStatus: response?.status, code: response?.errorCode ?? 'INVALID_MANIFEST',
              message: '设备能力快照无效' });
          }
          // Verify the same canonical fingerprint as a live BBP/2 transfer,
          // without installing the HTTP result in the live command store.
          const verifier = new DeviceV2Store(undefined, 1, candidate => candidate === id);
          const result = await verifier.applyManifestPage(id, decodeCachedManifest(response.data));
          if (!result.manifest) throw new Error('设备能力快照无效');
          return result.manifest;
        }),
        timeout({ first: 4500 }),
        takeUntil(this.cancelReads),
        takeUntil(cache.changes$.pipe(filter(change => change.id === id && change.invalidated))),
      ));

      if (cache.scope(id) !== scope || wiFiProvCloudBoundary.blocked) throw new Error('设备访问状态已变化');
      // An accepted LAN/BLE manifest can arrive while HTTP or hashing is pending.
      const latest = cache.load(id);
      if (latest && latest.fingerprint !== previous) return latest;
      const live = this.store.snapshot(id);
      const chosen = live.manifestAccepted && live.manifest ? live.manifest : manifest;
      cache.saveVerifiedResponse(id, chosen, scope);
      return chosen;
    } catch (error) {
      if (cache.scope(id) !== scope) throw new Error('设备访问状态已变化');
      const failure = error as { status?: number; error?: { errorCode?: string; code?: string } };
      const status = error instanceof GatewayHttpError ? error.httpStatus : failure?.status;
      const code = error instanceof GatewayHttpError ? error.code : failure?.error?.errorCode ?? failure?.error?.code;
      if (status === 401 || status === 403 || status === 410
          || (status === 404 && code !== 'DEVICE_V2_MANIFEST_NOT_READY')) {
        cache.deny(id);
        throw new Error('设备已移除或暂无访问权限');
      }
      const latest = cache.load(id);
      if (latest) return latest;
      throw new Error('暂时无法获取设备功能，请稍后重试');
    }
  }

  private rememberLocalPause(): void {
    const account = this.data.auth?.uuid;
    this.localPause.set(account ? {
      account, epoch: this.data.sessionEpoch, authority: API.BASE_URL, blocked: true,
    } : undefined);
  }

  get inventoryCloudPause(): 'blocked' | 'released' | undefined {
    const pause = this.localPause();
    if (!pause || this.state.value !== 'stopped' || pause.account !== this.data.auth?.uuid
      || pause.epoch !== this.data.sessionEpoch || pause.authority !== API.BASE_URL
      || !this.data.deviceDataLoader.value) return undefined;
    for (const id of this.data.device.list) {
      const row = this.data.getDevice(id);
      const grant = this.inventoryPresence.get(id);
      if (row?.config?.mode === 'bbp2' && row.cloudEnabled === true && !row.config.disabled && !row.config.isPreview
        && grant?.device === row && grant.scope === this.manifestCache.scope(id) && this.manifestCache.canDisplay(id)) {
        return pause.blocked ? 'blocked' : 'released';
      }
    }
    return undefined;
  }

  private async watchInventoryPresence(data: DataService): Promise<void> {
    const read = ++this.inventoryRead;
    const blocked = wiFiProvCloudBoundary.blocked;
    const localGeneration = this.localGeneration;
    if (this.inventoryReset) {
      await this.inventoryReset;
      if (read !== this.inventoryRead || !data.auth || !data.deviceDataLoader.value) return;
    }
    const logicalDeviceIds: string[] = [];
    for (const logicalDeviceId of data.device.list) {
      const device = data.device.dict[logicalDeviceId];
      if (device?.config?.mode !== 'bbp2' || device.config.disabled === true
        || device.cloudEnabled !== true || !isLogicalDeviceReferenceId(logicalDeviceId)) {
        if (this.inventoryPresence.delete(logicalDeviceId)) this.store.clear(logicalDeviceId);
        continue;
      }
      // Track the grant even before the first Manifest transfer finishes.
      const scope = this.manifestCache.scope(logicalDeviceId);
      if (!scope || !this.manifestCache.canDisplay(logicalDeviceId)) {
        data.updateDeviceV2Presence(logicalDeviceId, null, null);
        continue;
      }
      logicalDeviceIds.push(logicalDeviceId);
      const previous = this.inventoryPresence.get(logicalDeviceId);
      if (previous === null) this.store.clear(logicalDeviceId);
      const current = previous?.scope === scope ? previous
        : { scope, device, cloudReachable: null, cloudLastSeenAt: null, presenceLost: false };
      current.device = device;
      this.inventoryPresence.set(logicalDeviceId, current);
      const presence = device.data;
      const seen = presence?.cloudLastSeenAt;
      // A conflicting timestamp is not a new fact. Do not let one bad
      // inventory item interrupt the remaining targets or their subscriptions.
      if (typeof presence?.cloudReachable === 'boolean'
        && ((seen === null && !presence.cloudReachable) || (Number.isSafeInteger(seen) && seen >= 0))
        && !(seen !== null && seen === current.cloudLastSeenAt && current.cloudReachable !== null
          && presence.cloudReachable !== current.cloudReachable)) {
        this.store.applyPresence(logicalDeviceId, {
          cloudReachable: presence.cloudReachable,
          cloudLastSeenAt: seen,
        });
      }
      // Store notifications are synchronous, but stale/repeated inventory
      // produces no notification. Repair only the row that started this read.
      if (this.inventoryPresence.get(logicalDeviceId) === current && data.getDevice(logicalDeviceId) === device
        && (device.data.cloudReachable !== current.cloudReachable
          || device.data.cloudLastSeenAt !== current.cloudLastSeenAt)) {
        data.updateDeviceV2Presence(logicalDeviceId, current.cloudReachable, current.cloudLastSeenAt);
      }
    }
    // A synchronous store listener may have replaced the login or the inventory.
    if (read !== this.inventoryRead) return;
    if ((blocked || localGeneration !== this.localGeneration) && logicalDeviceIds.length) {
      this.rememberLocalPause();
      if (!wiFiProvCloudBoundary.blocked) {
        // Keep all cards for the next explicit connection, even if Local ended
        // before the previous login's channel finished closing.
        this.localPause.update(pause => this.state.value === 'stopped' && pause
          ? { ...pause, blocked: false } : undefined);
        return this.client.watchPresence(logicalDeviceIds, { connect: false });
      }
    }
    return this.client.watchPresence(logicalDeviceIds);
  }
}
