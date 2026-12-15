import { HttpClient } from '@angular/common/http';
import { Injectable, NgZone, OnDestroy } from '@angular/core';
import { BehaviorSubject, Observable, Subject, defer, filter, firstValueFrom, switchMap, takeUntil, throwError, timeout } from 'rxjs';

import { API } from '../../configs/api.config';
import { DeviceV2AccountClient, DeviceV2AccountState, DeviceV2AccountSuspendedError } from '../device-v2/account-client';
import { wiFiProvCloudBoundary } from '../device-v2/provisioning/wifiprov-cloud-boundary';
import { openMqttDeviceV2Channel } from '../device-v2/mqtt-channel';
import { AccountConnectionResponse, GatewayHttpError } from '../model/response.model';
import {
  DeviceV2Ack,
  DeviceV2Manifest,
  DeviceV2Store,
  DeviceV2TargetSnapshot,
  DeviceV2TelemetryLease,
  DeviceV2TelemetryOptions,
  decodeCachedManifest,
} from '../protocol/device-v2';
import { DataService } from './data.service';
import { DeviceV2ManifestCache } from './device-v2-manifest-cache.service';
import { DeviceV2DemandOwner, DeviceV2DirectOwner } from '../protocol/device-v2/connection-demand';

export type { DeviceV2AccountState } from '../device-v2/account-client';

@Injectable({ providedIn: 'root' })
export class DeviceV2Service implements OnDestroy {
  readonly state = new BehaviorSubject<DeviceV2AccountState>('idle');
  readonly store: DeviceV2Store;
  private readonly client: DeviceV2AccountClient;
  private accountId?: string;
  private readonly unsubscribeBoundary: () => void;
  private readonly reads = new Map<object, Promise<DeviceV2Manifest>>();
  private readonly cancelReads = new Subject<void>();
  private readonly unsubscribeAccess: () => void;

  constructor(
    private readonly http: HttpClient,
    private readonly data: DataService,
    zone: NgZone,
    private readonly manifestCache: DeviceV2ManifestCache,
  ) {
    this.client = new DeviceV2AccountClient(
      signal => this.readConnectionCredential(signal),
      response => openMqttDeviceV2Channel(response.mqtt),
    );
    this.store = this.client.store;
    // The account store outlives individual device grants. Presence updates
    // otherwise re-publish the old accepted schema and values after a re-bind.
    const access = manifestCache.changes$?.subscribe(change => {
      if (change.invalidated) this.store.clear(change.id);
    });
    this.unsubscribeAccess = () => access?.unsubscribe();
    this.unsubscribeBoundary = wiFiProvCloudBoundary.subscribe(blocked => {
      if (blocked) this.cancelReads.next();
      void this.client.setSuspended(blocked).catch(() => undefined);
    });
    this.store.subscribe((logicalDeviceId, snapshot) => zone.run(() => {
      if (snapshot.manifestAccepted && snapshot.manifest) {
        manifestCache.save(logicalDeviceId, snapshot.manifest);
      }
      data.updateDeviceV2Presence(
        logicalDeviceId,
        snapshot.cloudReachable,
        snapshot.cloudLastSeenAt,
      );
    }));
    data.deviceDataLoader.subscribe(loaded => {
      if (loaded) this.watchInventoryPresence(data);
    });
    this.client.subscribeState(value => zone.run(() => this.state.next(value)));
    this.accountId = data.auth?.uuid;
    data.authDataChanged.subscribe(() => {
      const nextAccountId = data.auth?.uuid;
      const identityChanged = !data.auth
        || (this.accountId !== undefined && nextAccountId !== this.accountId);
      this.accountId = nextAccountId;
      if (identityChanged) void this.client.reset().catch(() => undefined);
    });
  }

  ngOnDestroy(): void {
    this.unsubscribeAccess();
    this.cancelReads.next();
    this.cancelReads.complete();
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
    this.cancelReads.next();
    return this.client.stop();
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

  command(logicalDeviceId: string, endpointKey: string, value: unknown): Promise<DeviceV2Ack> {
    return this.client.command(logicalDeviceId, endpointKey, value);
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

  private watchInventoryPresence(data: DataService): void {
    const logicalDeviceIds = data.device.list.filter(logicalDeviceId => {
      const device = data.device.dict[logicalDeviceId];
      return device?.config?.mode === 'bbp2'
        && device.config.disabled !== true
        && device.cloudEnabled === true;
    });
    for (const logicalDeviceId of logicalDeviceIds) {
      // Track the grant even before the first Manifest transfer finishes.
      this.manifestCache.scope?.(logicalDeviceId);
      const presence = data.device.dict[logicalDeviceId]?.data;
      if (typeof presence?.cloudReachable === 'boolean'
        && (presence.cloudLastSeenAt === null
          || Number.isSafeInteger(presence.cloudLastSeenAt))) {
        this.store.applyPresence(logicalDeviceId, {
          cloudReachable: presence.cloudReachable,
          cloudLastSeenAt: presence.cloudLastSeenAt,
        });
      }
    }
    void this.client.watchPresence(logicalDeviceIds).catch(() => undefined);
  }
}
