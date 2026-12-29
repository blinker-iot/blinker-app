import { Injectable, NgZone } from '@angular/core';
import { directTaskCard, isGatewayRoutedDevice } from './device-routing';
import { BehaviorSubject, EMPTY, filter, Observable, Subject, Subscription } from 'rxjs';
import type { BlinkerDevice } from '../model/device.model';

import {
  DeviceV2Ack,
  DeviceV2CommandFeedback,
  DeviceV2EndpointAccess,
  DeviceV2EndpointKind,
  DeviceV2Event,
  DeviceV2Manifest,
  DeviceV2ManifestField,
  DeviceV2TargetSnapshot,
  DeviceV2TelemetryLease,
  DeviceV2TelemetrySnapshot,
  DeviceV2Value,
  DeviceV2ValueType,
  isDeviceV2TargetReady,
} from '../protocol/device-v2';

import {
  DeviceV2AccountState,
  DeviceV2Service,
} from '../services/device-v2.service';

import {
  DeviceV2BleConnectionState,
  DeviceV2BleService,
} from '../services/device-v2-ble.service';

import { AppVisibilityService } from '../services/app-visibility.service';
import { DeviceV2ManifestCache } from '../services/device-v2-manifest-cache.service';
import { DataService } from '../services/data.service';
import { GatewayHttpError } from '../model/response.model';
import { NetworkService } from '../services/network.service';
import { DeviceV2LanService } from '../services/device-v2-lan.service';
import { API } from '../../configs/api.config';
import { captureDeviceV2AccountContext, assertDeviceV2AccountContext, DeviceV2AccountContext } from './account-scope';
import { DirectDeviceSession } from '../protocol/device-v2/direct-session';
import { BleOfflineOpportunity } from './ble-direct/offline-opportunity';
import { DeviceUiConnection, DeviceUiConnectionScope } from './connection-scope';
import { EndpointCommandGate } from './endpoint-control';

export type { DeviceUiConnection } from './connection-scope';
export type DeviceUiConnectionState = DeviceV2BleConnectionState;
export type DeviceUiTransport = 'cloud' | 'ble' | 'lan';
export type DeviceUiEndpointRole = 'property' | 'action' | 'event';

export type DeviceUiValueType =
  | 'boolean'
  | 'integer'
  | 'number'
  | 'text'
  | 'bytes'
  | 'object'
  | 'array'
  | 'null';

export type DeviceUiValue = boolean | number | bigint | string | null | Uint8Array;

interface ConnectionGroup {
  scopes: Set<DeviceUiConnectionScope>;
  releaseOrdinaryDirect?: boolean;
  // Explicitly offline callers share one bounded physical Direct opportunity.
  direct?: DeviceUiConnectionScope;
  lan?: { controller: AbortController; ready: Promise<void>; account: DeviceV2AccountContext; generation: number;
    session?: DirectDeviceSession; permissions?: 1 | 3 };
}

export interface DeviceUiEndpoint {
  id: number;
  key: string;
  /** Exact Manifest identity for display aliases; never inferred from a widget. */
  manifestKind?: DeviceV2EndpointKind;
  manifestType?: DeviceV2ValueType;
  role: DeviceUiEndpointRole;
  valueType: DeviceUiValueType;
  readable: boolean;
  writable: boolean;
  notifies: boolean;
  value?: DeviceUiValue;

  minimum?: number;
  maximum?: number;
  step?: number;
  maxLength?: number;
  unit?: string;

  choices?: string[];

  telemetryMinimumIntervalMs?: number;
}

export interface DeviceUiSnapshot {
  /** Display-only schema. Never marks a live connection or grants writes. */
  fromCache?: boolean;
  /** Discard the preceding device layout, including its locally rendered copy. */
  accessInvalidated?: boolean;
  manifestRevision: number | null;
  manifestFingerprint: string | null;
  manifestAccepted: boolean;
  stateRevision: number | null;
  stateFresh: boolean;
  /** Timestamp of the stored Broker state. It does not indicate live reachability. */
  stateUpdatedAt?: number;

  endpoints: DeviceUiEndpoint[];
}

export interface DeviceUiEvent {
  logicalDeviceId: string;
  values: Readonly<Record<string, DeviceUiValue | undefined>>;
}

export interface DeviceUiTelemetrySnapshot {
  active: boolean;
  source: DeviceUiTransport;
  streamId: number;
  epoch: number;
  effectiveIntervalMs: number;
  sampleSequence?: number;
  sampleMonotonicMs?: number;
  receivedAtMs?: number;
  receivedMonotonicMs?: number;
  missedSamples: number;
  values: Readonly<Record<string, DeviceUiValue | undefined>>;
}

export interface DeviceUiConnectivitySnapshot {
  activeTransport: DeviceUiTransport;
  directConnectAllowed: boolean;
  bleAccess: boolean | null;
  bleAdapterEnabled: boolean | null;
  // Recent authenticated advertisement evidence, independent of connection
  // work. Older/mock adapters may omit it; omission is not proof of proximity.
  bleNearby?: boolean;
  // Authenticated alias projection for a badge, never Direct access/readiness.
  bleNearbyOnly?: boolean;
  bleState: DeviceV2BleConnectionState;
  cloudSessionState: DeviceV2AccountState;
}

const HYBRID_BLE_CONNECT_TIMEOUT_MS = 5_000;
const WIFI_PROV_DIRECT_HANDOFF_TIMEOUT_MS = 15_000;

export interface DeviceUiTelemetryLease {
  readonly snapshot: DeviceUiTelemetrySnapshot;

  subscribe(listener: (snapshot: DeviceUiTelemetrySnapshot) => void): () => void;
  setVisible(visible: boolean): Promise<void>;
  close(): Promise<void>;
}

function cloneUiValue(value: DeviceV2Value['value']): DeviceUiValue | undefined {
  return value instanceof Uint8Array ? new Uint8Array(value) : value;
}

function mapTelemetrySnapshot(snapshot: DeviceV2TelemetrySnapshot,
  source: DeviceUiTransport): DeviceUiTelemetrySnapshot {
  return {
    active: snapshot.active,
    source,
    streamId: snapshot.streamId,
    epoch: snapshot.epoch,
    effectiveIntervalMs: snapshot.effectiveIntervalMs,
    sampleSequence: snapshot.sampleSequence,
    sampleMonotonicMs: snapshot.sampleMonotonicMs,
    receivedAtMs: snapshot.receivedAtMs,
    receivedMonotonicMs: snapshot.receivedMonotonicMs,
    missedSamples: snapshot.missedSamples,
    values: Object.fromEntries(Object.entries(snapshot.values).map(
      ([key, value]) => [key, cloneUiValue(value.value)],
    )),
  };
}

class DeviceUiTelemetryLeaseAdapter implements DeviceUiTelemetryLease {
  constructor(
    private readonly lease: DeviceV2TelemetryLease,
    private readonly zone: NgZone,
    private readonly source: DeviceUiTransport,
  ) {}

  get snapshot(): DeviceUiTelemetrySnapshot {
    return mapTelemetrySnapshot(this.lease.snapshot, this.source);
  }

  subscribe(listener: (snapshot: DeviceUiTelemetrySnapshot) => void): () => void {
    return this.lease.subscribe(snapshot => {
      this.zone.run(() => listener(mapTelemetrySnapshot(snapshot, this.source)));
    });
  }

  setVisible(visible: boolean): Promise<void> {
    return this.lease.setVisible(visible);
  }

  close(): Promise<void> {
    return this.lease.close();
  }
}

@Injectable({ providedIn: 'root' })

export class DeviceUiPort {
  readonly appActive: Observable<boolean>;
  private readonly transports = new Map<string, BehaviorSubject<DeviceUiTransport>>();
  private readonly directHandoffs = new Map<string, Promise<void>>();
  private readonly connections = new Map<string, ConnectionGroup>();
  private readonly offlineOpportunity = new BleOfflineOpportunity();
  private readonly commandGate = new EndpointCommandGate();
  private readonly lanChanges = new Subject<string>();
  private readonly lanCommandChanges = new Subject<string>();
  private active = true;

  constructor(
    private readonly deviceV2: DeviceV2Service,
    private readonly ble: DeviceV2BleService,
    private readonly zone: NgZone,
    appVisibility: AppVisibilityService,
    private readonly data: DataService,
    private readonly manifestCache?: DeviceV2ManifestCache,
    private readonly network?: NetworkService,
    private readonly lan?: DeviceV2LanService,
  ) {
    this.appActive = appVisibility.active.asObservable();

    appVisibility.active.subscribe(active => {
      this.active = active;

      if (!active) for (const group of this.connections.values()) {
        for (const scope of group.scopes) scope.close();
      }
    });
    network?.changes?.subscribe(state => {
      if (!this.active || !state.wifi) return;
      for (const [id, group] of this.connections) {
        const previous = group.lan;
        if (!previous || previous.generation === state.generation || !this.lan?.available(id)
          || ![...group.scopes].some(scope => !scope.signal.aborted)) continue;
        // Resume can report native network freshness after page demand. One
        // new generation may replace that old candidate, never retry its work.
        previous.controller.abort();
        if (this.transport(id).value === 'lan') this.selectTransport(id, 'cloud');
        this.prepareLan(id, group, previous);
      }
    });
    let accountEpoch = data.sessionEpoch;

    data.authDataChanged?.subscribe(() => {
      if (accountEpoch === data.sessionEpoch) return;

      accountEpoch = data.sessionEpoch;

      for (const group of this.connections.values()) for (const scope of group.scopes) scope.close();
    });

    data.deviceDataLoader?.subscribe(loaded => {
      if (!loaded) return;

      for (const [id, group] of this.connections) {
        const device = data.getDevice(id);

        if (!device || device.config?.disabled) {
          for (const scope of group.scopes) scope.close(Error('DEVICE_V2_DEVICE_UNAVAILABLE'));
        }
      }
    });
  }

  // Page scopes own Cloud interest and the demand for an ordinary Direct link.
  async connect(logicalDeviceId: string, signal?: AbortSignal): Promise<void> {
    const scope = this.createConnection(logicalDeviceId, 'once', signal);

    try { await scope.ready; } finally { scope.close(); }
  }

  openConnection(logicalDeviceId: string, signal?: AbortSignal): DeviceUiConnection {
    return this.createConnection(logicalDeviceId, 'page', signal);
  }

  // Share the ordinary BLE lifetime with an open panel. Its Cloud/LAN
  // readiness cannot satisfy a Timer acquisition, even on the same card.
  openTaskDirectConnection(logicalDeviceId: string, signal: AbortSignal): DeviceUiConnection {
    return this.createConnection(logicalDeviceId, 'task-direct', signal);
  }

  private createConnection(logicalDeviceId: string, mode: 'once' | 'page' | 'task-direct', signal?: AbortSignal): DeviceUiConnectionScope {
    let group = this.connections.get(logicalDeviceId);
    const accountEpoch = this.data.sessionEpoch;
    let releaseOrdinaryDirect = false;

    if (group && [...group.scopes].every(scope => scope.signal.aborted)) {
      releaseOrdinaryDirect = group.releaseOrdinaryDirect === true;
      group.direct?.close();
      group.lan?.controller.abort();
      this.connections.delete(logicalDeviceId);

      group = undefined;
    }

    if (!group) this.connections.set(logicalDeviceId, group = { scopes: new Set(), releaseOrdinaryDirect });

    const card = mode === 'task-direct' && directTaskCard(this.data.getDevice(logicalDeviceId));
    const scope = new DeviceUiConnectionScope(async current => {
      if (mode !== 'task-direct') return this.connectTarget(logicalDeviceId, current, group, mode === 'page');
      const check = () => {
        current.signal.throwIfAborted();
        if (!card || this.data.sessionEpoch !== accountEpoch || this.directHandoffs.has(logicalDeviceId)
          || directTaskCard(this.data.getDevice(logicalDeviceId)) !== card) throw Error('TASK_BLE_ACCESS_UNAVAILABLE');
      };
      check();
      group.releaseOrdinaryDirect = true;
      await this.ble.ensureReady(logicalDeviceId);
      check();
    }, signal);

    group.scopes.add(scope);

    void scope.closed.then(() => {
      group.scopes.delete(scope);

      if (!group.scopes.size && this.connections.get(logicalDeviceId) === group) {
        this.connections.delete(logicalDeviceId);

        if (group.lan) {
          group.lan.controller.abort();
          this.lanChanges.next(logicalDeviceId);

          if (this.transport(logicalDeviceId).value === 'lan') this.selectTransport(logicalDeviceId, 'cloud');
        }

        if (group.direct) {
          group.direct.close(); // Its signal closes only its own native link, never a successor by logical id.
          this.selectTransport(logicalDeviceId, 'cloud');
        }

        if (group.releaseOrdinaryDirect) {
          // A failed native release stays fenced by the BLE owner.
          void this.retireOrdinaryDirect(logicalDeviceId, accountEpoch).catch(() => undefined);
        }
      }
    });

    if (!this.active) scope.close();

    return scope;
  }

  private async retireOrdinaryDirect(id: string, accountEpoch: number): Promise<void> {
    const inUse = () => {
      if (!this.active || this.data.sessionEpoch !== accountEpoch) return true;
      const successor = this.connections.get(id);
      if (successor && [...successor.scopes].some(owner => !owner.signal.aborted)) {
        // A Cloud-first successor may close before it attempts Direct. It still
        // inherits responsibility for releasing the retained ordinary link.
        successor.releaseOrdinaryDirect = true;
        return true;
      }
      return this.directHandoffs.has(id);
    };
    // An existing WiFiProv handoff is another consumer, not a page leak.
    const handoff = this.directHandoffs.get(id);
    if (handoff) await handoff.catch(() => undefined);
    if (!inUse()) await this.ble.releaseIdleOrdinary(id, inUse);
  }

  private async connectCloud(logicalDeviceId: string, scope: DeviceUiConnectionScope, persistent: boolean): Promise<void> {
    if (persistent) {
      const interest = await this.deviceV2.acquireStateInterest(logicalDeviceId, scope.signal);

      // Losing Cloud observation must not tear down an already-ready LAN link.
      // The Session marks cloud values stale; a new explicit page may reacquire.
      if (interest) await scope.hold(interest, false);
    }

    // Only gateway children need a southbound connection. Ordinary WiFi and
    // the Hub itself are not BLE wake targets; Presence/list reads stay passive.
    if (this.isGatewayChild(logicalDeviceId)) {
      await scope.hold(await this.deviceV2.acquireConnectionDemand(logicalDeviceId, scope.signal));
    }

    await this.deviceV2.waitUntilReady(logicalDeviceId, scope.signal);
  }

  private async connectTarget(logicalDeviceId: string, scope: DeviceUiConnectionScope, group: ConnectionGroup, persistent: boolean): Promise<void> {
    const signal = scope.signal;

    signal.throwIfAborted();

    if (group.lan || (persistent && this.lan?.available(logicalDeviceId))) {
      // One page group, two already-existing carriers. Cloud starts NOW and
      // remains usable while LAN prepares; neither path waits for the other.
      if (!group.lan) this.prepareLan(logicalDeviceId, group);
      if (!this.lanSession(logicalDeviceId)) this.selectTransport(logicalDeviceId, 'cloud');

      await Promise.any([this.connectCloud(logicalDeviceId, scope, persistent), group.lan!.ready.then(() => {
        signal.throwIfAborted();

        if (!this.lanSession(logicalDeviceId)) throw new Error('LOCAL_ACCESS_SCOPE_CLOSED');
      })]);

      signal.throwIfAborted();

      return;
    }

    if (!this.supportsDirectBle(logicalDeviceId)) {
      // A stored Direct credential is historical local evidence, not a
      // product capability. Edge Hubs are BLE centrals, never Direct
      // peripherals, so a stale credential must not delay Cloud with a scan.
      this.selectTransport(logicalDeviceId, 'cloud');
      await this.connectCloud(logicalDeviceId, scope, persistent);

      return;
    }

    if (!this.isCloudCapable(logicalDeviceId)) {
      if (persistent) group.releaseOrdinaryDirect = true;
      void this.syncManagedPresence(logicalDeviceId);
      this.selectTransport(logicalDeviceId, 'ble');
      await this.ble.ensureReady(logicalDeviceId);

      return;
    }

    if (this.isGatewayChild(logicalDeviceId)) {
      await this.connectGatewayChild(logicalDeviceId, scope, group, persistent);

      return;
    }

    // WiFiProv and Direct use different native BLE owners. During the exact
    // handoff window, keep Cloud usable while one long-lived Direct scan waits
    // for the peripheral to replace its provisioning advertisement. Starting
    // the ordinary 5 s page scan in parallel would only churn Android GATT.
    if (this.directHandoffs.has(logicalDeviceId)) {
      if (persistent) group.releaseOrdinaryDirect = true;
      this.selectTransport(logicalDeviceId, 'cloud');
      await this.connectCloud(logicalDeviceId, scope, persistent);

      return;
    }

    if (!persistent) {
      // One-shot readers have no page lifetime to retain a late candidate.
      if (await this.prepareDirectCandidate(logicalDeviceId, scope)) return;

      this.selectTransport(logicalDeviceId, 'cloud');
      await this.connectCloud(logicalDeviceId, scope, persistent);

      return;
    }

    // Reuse the account MQTT and this page's interest. Neither a credential
    // lookup nor an unsuccessful BLE scan may hold an available Cloud path.
    // Keep an existing ready Direct path while a second scope synchronizes.
    if (!this.isBleDirect(logicalDeviceId) || this.ble.connectionSnapshot(logicalDeviceId) !== 'ready') {
      this.selectTransport(logicalDeviceId, 'cloud');
    }

    const cloud = this.connectCloud(logicalDeviceId, scope, persistent);

    const direct = this.prepareDirectCandidate(logicalDeviceId, scope, group)
      .then(ready => ready ? undefined : cloud);

    // Preserve the original Cloud error if neither path succeeds; no new
    // AggregateError contract leaks to the page. Both late results are owned.
    await Promise.any([cloud, direct]).catch(() => cloud);
    signal.throwIfAborted();
  }

  private async prepareDirectCandidate(logicalDeviceId: string, scope: DeviceUiConnectionScope, group?: ConnectionGroup): Promise<boolean> {
    const signal = scope.signal;

    const hasDirectAccess = await this.ble.hasActiveCredential(logicalDeviceId)
      .catch(() => false);

    signal.throwIfAborted();

    if (hasDirectAccess) {
      if (group) group.releaseOrdinaryDirect = true;
      void this.syncManagedPresence(logicalDeviceId);

      try {
        // A background presence scan is only a discovery optimization.
        // ensureReady cancels it and proves the selected logical device with
        // Method 2, so an ambiguous/stale transport address cannot force Cloud.
        await this.ble.ensureReady(logicalDeviceId, HYBRID_BLE_CONNECT_TIMEOUT_MS);

        // A retired page cannot select a transport after an account,
        // background or navigation change.
        signal.throwIfAborted();
        // The global connection may become ready after its original page left.
        if (this.ble.connectionSnapshot(logicalDeviceId) !== 'ready') return false;

        // Only an authenticated Direct session may replace Cloud state.
        this.selectTransport(logicalDeviceId, 'ble');

        return true;
      } catch {
        signal.throwIfAborted();

        // A failed candidate cannot replace the usable path or resend a command.
      }
    }

    return false;
  }

  private prepareLan(id: string, group: ConnectionGroup, previous?: NonNullable<ConnectionGroup['lan']>): void {
    const entry: NonNullable<ConnectionGroup['lan']> = { controller: new AbortController(), ready: Promise.resolve(),
      account: captureDeviceV2AccountContext(this.data, API.BASE_URL), generation: this.network?.current?.generation ?? 0 };
    group.lan = entry;

    const retire = () => {
      entry.controller.abort();
      if (this.connections.get(id) !== group || group.lan !== entry) return;
      this.lanChanges.next(id);
      if (this.transport(id).value === 'lan') this.selectTransport(id, 'cloud');
    };
    entry.ready = Promise.resolve().then(async () => {
      if (previous) {
        await previous.ready.catch(error => {
          if (error instanceof Error && (error.message === 'LOCAL_DISCOVERY_CLEANUP_FAILED'
            || ('code' in error && error.code === 'LOCAL_WS_CLEANUP_FAILED'))) throw error;
        });
        await previous.session?.close();
      }
      if (entry.controller.signal.aborted || this.connections.get(id) !== group || group.lan !== entry
        || ![...group.scopes].some(scope => !scope.signal.aborted)) throw new Error('LOCAL_ACCESS_SCOPE_CLOSED');
      return this.lan!.open(id, entry.controller.signal);
    }).then(async ({ session, permissions }) => {
      if (entry.controller.signal.aborted || this.connections.get(id) !== group
        || group.lan !== entry
        || ![...group.scopes].some(scope => !scope.signal.aborted)) {
        await session.close(); throw new Error('LOCAL_ACCESS_SCOPE_CLOSED');
      }

      entry.session = session;
      entry.permissions = permissions;

      session.subscribeErrors(retire);
      session.subscribeClosed(retire);

      if (session.state !== 'ready') throw new Error('LOCAL_ACCESS_SCOPE_CLOSED');

      let fingerprint: string | undefined;

      const cache = (changedId: string, snapshot: DeviceV2TargetSnapshot) => {
        if (changedId !== id || entry.controller.signal.aborted || this.connections.get(id) !== group
          || !snapshot.manifestAccepted || !snapshot.manifest || snapshot.manifest.fingerprint === fingerprint) return;

        fingerprint = snapshot.manifest.fingerprint;

        this.manifestCache?.save(id, snapshot.manifest);
      };

      cache(id, session.store.snapshot(id));

      const detachCache = session.store.subscribe(cache);
      if (permissions === 3) {
        const detachCommands = session.subscribeCommandFeedback?.(() => {
          if (this.lanSession(id) === session) this.lanCommandChanges.next(id);
        });
        if (detachCommands) entry.controller.signal.addEventListener('abort', detachCommands, { once: true });
      }

      entry.controller.signal.addEventListener('abort', detachCache, { once: true });
      this.lanChanges.next(id);
      this.selectTransport(id, 'lan');
    }).catch(error => { retire(); throw error; });

    // Failure only removes the candidate. Never replay an in-flight command
    // or create another MQTT/native session from this background completion.
    void entry.ready.catch(() => undefined);
  }

  private lanSession(id: string): DirectDeviceSession | undefined {
    const group = this.connections.get(id), entry = group?.lan;

    return entry && !entry.controller.signal.aborted && entry.session?.state === 'ready'
      && [...group.scopes].some(scope => !scope.signal.aborted) ? entry.session : undefined;
  }

  private async connectGatewayChild(id: string, caller: DeviceUiConnectionScope, group: ConnectionGroup, persistent: boolean): Promise<void> {
    // Ordinary pages share the account MQTT route through the gateway. Local
    // credentials/nearby advertisements must not cause a southbound takeover.
    // Only explicit native offline evidence selects the bounded Direct path;
    // a Cloud timeout/denial is never authority to fall through to it.
    if (!this.network?.offline) {
      this.selectTransport(id, 'cloud');
      await this.connectCloud(id, caller, persistent);

      return;
    }

    const hasCredential = await this.ble.hasActiveCredential(id).catch(() => false);

    caller.signal.throwIfAborted();

    if (!this.network.offline) throw Error('BLE_DIRECT_OFFLINE_EVIDENCE_LOST');
    if (!hasCredential) throw Error('BLE_DIRECT_CREDENTIAL_NOT_FOUND');

    if (!group.direct) {
      const direct = new DeviceUiConnectionScope(async scope => {
        const changed = this.network.connected.subscribe(connected => {
          if (connected !== false) scope.close(Error('BLE_DIRECT_OFFLINE_EVIDENCE_LOST'));
        });

        void scope.closed.then(() => changed.unsubscribe());

        await this.offlineOpportunity.connect(scope.signal,
          () => { if (!this.network.offline) throw Error('BLE_DIRECT_OFFLINE_EVIDENCE_LOST'); },
          reason => scope.close(reason),
          admission => this.ble.ensureReady(id, BleOfflineOpportunity.acquisitionMillis, undefined, admission),
          admission => this.ble.disconnect(id, admission));
      });

      group.direct = direct;

      void direct.closed.then(() => {
        if (this.connections.get(id) === group) this.selectTransport(id, 'cloud');
      });
    }

    const direct = group.direct;

    await direct.ready;
    caller.signal.throwIfAborted();
    direct.signal.throwIfAborted();
    // Retirement closes this caller; it cannot replay an unknown Action via
    // Cloud or acquire a replacement path behind the user's back.
    void direct.closed.then(() => caller.close(direct.signal.reason));
    this.selectTransport(id, 'ble');
  }

  startDirectHandoff(logicalDeviceId: string): Promise<void> {
    if (!this.supportsDirectBle(logicalDeviceId)
      || this.isGatewayChild(logicalDeviceId)
      || !this.isCloudCapable(logicalDeviceId)
      || !this.directConnectAllowed(logicalDeviceId)) return Promise.resolve();

    const active = this.directHandoffs.get(logicalDeviceId);

    if (active) return active;

    this.selectTransport(logicalDeviceId, 'cloud');

    const task = this.openDirectHandoff(logicalDeviceId).finally(() => {
      if (this.directHandoffs.get(logicalDeviceId) === task) {
        this.directHandoffs.delete(logicalDeviceId);
      }
    });

    this.directHandoffs.set(logicalDeviceId, task);

    return task;
  }

  private async openDirectHandoff(logicalDeviceId: string): Promise<void> {
    const hasDirectAccess = await this.ble.hasActiveCredential(logicalDeviceId)
      .catch(() => false);

    if (!hasDirectAccess) return;

    void this.syncManagedPresence(logicalDeviceId);

    try {
      await this.ble.ensureReady(
        logicalDeviceId,
        WIFI_PROV_DIRECT_HANDOFF_TIMEOUT_MS,
      );

      this.selectTransport(logicalDeviceId, 'ble');
    } catch {
      // Cloud remains selected. The visible page owns any later retry budget.
    }
  }

  private async syncManagedPresence(logicalDeviceId: string): Promise<void> {
    if (!this.supportsDirectBle(logicalDeviceId)) return;

    const canManage = await this.ble
      .canManagePresenceCredential(logicalDeviceId)
      .catch(() => false);

    if (!canManage) return;

    // Page entry retries both the initial v2 -> v3 installation and a durable
    // server-side rotation request. The caller deliberately runs this in the
    // background: a local PresenceKey can select the peripheral immediately,
    // and an unavailable server must not delay an authenticated Direct session.
    await this.ble.syncPresenceCredential(logicalDeviceId).catch(() => undefined);
  }

  async disconnect(logicalDeviceId: string): Promise<void> {
    const local = this.connections.get(logicalDeviceId)?.lan;

    local?.controller.abort();

    for (const scope of this.connections.get(logicalDeviceId)?.scopes ?? []) scope.close();

    // Transport selection may already have fallen back to Cloud while a
    // bounded Direct scan is still open. Always delegate cancellation; the
    // BLE service is a no-op unless this logical device owns a session/open.
    await this.ble.disconnect(logicalDeviceId);

    if (local?.session) await local.session.close();

    if (this.isCloudCapable(logicalDeviceId)) {
      this.selectTransport(logicalDeviceId, 'cloud');
    }
  }

  watchConnection(logicalDeviceId: string): Observable<DeviceUiConnectionState> {
    return new Observable(subscriber => {
      let selected = this.transport(logicalDeviceId).value;
      let cloudState: DeviceUiConnectionState = this.deviceV2.state.value;
      const initial = this.deviceV2.snapshot(logicalDeviceId);
      let cloudUnavailable = initial.cloudReachable === false || initial.cloudPresenceLost === true;
      let bleState: DeviceUiConnectionState = this.ble.connectionSnapshot(logicalDeviceId);
      let last: DeviceUiConnectionState | undefined;

      const publish = () => {
        const next = selected === 'lan' ? (this.lanSession(logicalDeviceId) ? 'ready' : 'stopped')
          : selected === 'ble' ? bleState
          : cloudState === 'ready' && cloudUnavailable ? 'stopped' : cloudState;

        if (next === last) return;

        last = next;

        this.zone.run(() => subscriber.next(next));
      };

      const transportSubscription = this.transport(logicalDeviceId).subscribe(value => {
        selected = value;

        publish();
      });

      const cloudSubscription = this.deviceV2.state.subscribe(value => {
        cloudState = value;

        publish();
      });

      // An account socket can stay ready while this device reconnects. Emit
      // that edge so visible pages reacquire their own state observation.
      const detachCloud = this.deviceV2.store.subscribe((id, snapshot) => {
        if (id !== logicalDeviceId) return;
        cloudUnavailable = snapshot.cloudReachable === false || snapshot.cloudPresenceLost === true;
        publish();
      });

      const lanSubscription = this.lanChanges.subscribe(id => { if (id === logicalDeviceId) publish(); });

      const bleSubscription = this.ble.watchConnection(logicalDeviceId).subscribe(value => {
        bleState = value;

        this.updateBleTransport(logicalDeviceId, value);

        publish();
      });

      return () => {
        transportSubscription.unsubscribe();
        cloudSubscription.unsubscribe();
        detachCloud();
        bleSubscription.unsubscribe();
        lanSubscription.unsubscribe();
      };
    });
  }

  watchConnectivity(logicalDeviceId: string): Observable<DeviceUiConnectivitySnapshot> {
    return new Observable(subscriber => {
      let activeTransport = this.transport(logicalDeviceId).value;

      let bleAccess: boolean | null = !this.supportsDirectBle(logicalDeviceId)
        ? false
        : this.isCloudCapable(logicalDeviceId) ? null : true;

      let bleAdapterEnabled: boolean | null = null;
      let bleState = this.ble.connectionSnapshot(logicalDeviceId);
      let bleNearby = this.ble.nearbySnapshot?.(logicalDeviceId) ?? false;
      let bleNearbyOnly: boolean | undefined;
      let cloudSessionState = this.deviceV2.state.value;
      let closed = false;
      let accessRead = 0;
      let last = '';

      const publish = () => {
        const snapshot: DeviceUiConnectivitySnapshot = {
          activeTransport,
          directConnectAllowed: this.directConnectAllowed(logicalDeviceId),
          bleAccess,
          bleAdapterEnabled,
          bleNearby,
          ...(bleNearbyOnly ? { bleNearbyOnly } : {}),
          bleState,
          cloudSessionState,
        };

        const key = `${activeTransport}|${String(bleAccess)}|${String(bleAdapterEnabled)}`
          + `|${bleNearby}|${bleNearbyOnly === true}|${bleState}|${cloudSessionState}`;
        if (key === last) return;

        last = key;

        this.zone.run(() => subscriber.next(snapshot));
      };

      const transportSubscription = this.transport(logicalDeviceId).subscribe(value => {
        activeTransport = value;

        publish();
      });

      const cloudSubscription = this.deviceV2.state.subscribe(value => {
        cloudSessionState = value;

        publish();
      });

      const bleSubscription = this.ble.watchConnection(logicalDeviceId).subscribe(value => {
        bleState = value;
        this.updateBleTransport(logicalDeviceId, value);

        publish();
      });
      const nearbySubscription = this.ble.watchNearby?.(logicalDeviceId).subscribe(value => {
        bleNearby = value;
        publish();
      });
      const nearbyOnlySubscription = this.ble.watchNearbyAlias?.(logicalDeviceId).subscribe(value => {
        bleNearbyOnly = value;
        publish();
      });
      const adapterSubscription = this.supportsDirectBle(logicalDeviceId)
        ? this.ble.watchAdapterEnabled().subscribe(value => {
          bleAdapterEnabled = value;

          publish();
        })

        : undefined;

      const deviceSubscription = this.data.getDevice(logicalDeviceId)?.subject?.subscribe(() => {
        if (!this.directConnectAllowed(logicalDeviceId)) {
          this.selectTransport(logicalDeviceId, 'cloud');
        }

        publish();
      });

      const refreshBleAccess = () => {
        if (closed) return;
        const read = ++accessRead;
        if (!this.supportsDirectBle(logicalDeviceId)) {
          bleAccess = false;
          publish();
          return;
        }
        bleAccess = null;
        publish();
        void this.ble.hasActiveCredential(logicalDeviceId)
          .then(value => {
            if (closed || read !== accessRead) return;

            bleAccess = value;

            publish();
          })
          .catch(() => {
            if (closed || read !== accessRead) return;

            bleAccess = false;

            publish();
          });
      };
      // Storage mutation is an invalidation hint, never a connection demand.
      const credentialSubscription = this.ble.watchCredentialChanges?.(logicalDeviceId)
        .subscribe(() => refreshBleAccess());
      if (bleAccess === null) refreshBleAccess();

      return () => {
        closed = true;

        transportSubscription.unsubscribe();
        cloudSubscription.unsubscribe();
        bleSubscription.unsubscribe();
        nearbySubscription?.unsubscribe();
        nearbyOnlySubscription?.unsubscribe();
        adapterSubscription?.unsubscribe();
        deviceSubscription?.unsubscribe();
        credentialSubscription?.unsubscribe();
      };
    });
  }

  watchBleAdapterEnabled(): Observable<boolean | null> {
    return this.ble.watchAdapterEnabled();
  }

  async refreshBlePresence(logicalDeviceIds: readonly string[], signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return;
    const ids = [...new Set(logicalDeviceIds.filter(id => id.length > 0))];
    const directIds = ids.filter(id => this.supportsDirectBle(id));
    if (directIds.length) await (signal
      ? this.ble.refreshPresence(directIds, signal) : this.ble.refreshPresence(directIds));
    if (signal?.aborted) return;
    for (const logicalDeviceId of ids) {
      if (this.lanSession(logicalDeviceId)) continue;

      if (!this.supportsDirectBle(logicalDeviceId)) {
        this.selectTransport(logicalDeviceId, 'cloud');

        continue;
      }

      if (!this.isCloudCapable(logicalDeviceId)) {
        this.selectTransport(logicalDeviceId, 'ble');

        continue;
      }

      if (!this.directConnectAllowed(logicalDeviceId)) {
        this.selectTransport(logicalDeviceId, 'cloud');

        continue;
      }

      const state = this.ble.connectionSnapshot(logicalDeviceId);

      this.selectTransport(
        logicalDeviceId,
        state === 'ready' ? 'ble' : 'cloud',
      );
    }
  }

  get inventoryCloudPause(): 'blocked' | 'released' | undefined {
    return this.deviceV2.inventoryCloudPause;
  }

  async refreshCardStates(logicalDeviceIds: readonly string[], signal: AbortSignal): Promise<void> {
    const accountEpoch = this.data.sessionEpoch;
    const inventory = this.data.device;
    const current = () => !signal.aborted && this.active && this.data.sessionEpoch === accountEpoch
      && this.data.device === inventory;
    const eligible = (row: BlinkerDevice) => row?.config?.mode === 'bbp2' && row.cloudEnabled === true
      && !row.config.disabled && !row.config.isPreview;
    if (!current()) return;

    // Inventory presence changes update the existing row, not the list loader.
    // Keep watching those rows until the view aborts, even after initial reads.
    const listeners = new Subscription();
    const pending = new Map<string, BlinkerDevice>();
    const reading = new Map<string, { interrupted: boolean }>();
    const recovery = new Map<string, BlinkerDevice>();
    signal.addEventListener('abort', () => {
      listeners.unsubscribe(); pending.clear(); recovery.clear();
    }, { once: true });

    // Initial reads and genuine returns share four slots. Never open a direct
    // link or acquire StateInterest here. waitUntilReady owns in-flight recovery.
    const readNext = async (): Promise<void> => {
      // Each freed slot can start the next card without waiting for a slow peer.
      while (current() && reading.size < 4) {
        const retry = !pending.size;
        if (retry && (!recovery.size || this.deviceV2.state.value !== 'ready')) return;
        const queue = retry ? recovery : pending;
        const [id, row] = queue.entries().next().value!;
        queue.delete(id);
        if (reading.has(id) || this.data.getDevice(id) !== row || !eligible(row)
          || row.data?.cloudReachable === false || this.inventoryCloudPause) continue;
        if (retry && (row.data?.cloudReachable !== true || this.manifestCache?.canDisplay(id) === false
          || isDeviceV2TargetReady(this.deviceV2.snapshot(id)))) continue;
        const attempt = { interrupted: false };
        reading.set(id, attempt);
        try { await this.deviceV2.waitUntilReady(id, signal); }
        catch {
          // A failed first login can leave inventory Presence unchanged. Recover
          // only interrupted reads, once, even if ready preceded this rejection.
          if (!retry && attempt.interrupted && current() && this.data.getDevice(id) === row
            && row.data?.cloudReachable === true) recovery.set(id, row);
        }
        finally { reading.delete(id); }
      }
    };

    listeners.add(this.deviceV2.state.subscribe(state => {
      if (state === 'retrying' || state === 'stopped') {
        if (state === 'stopped') recovery.clear();
        for (const attempt of reading.values()) attempt.interrupted = state === 'retrying';
      } else if (state === 'ready' && recovery.size) {
        const slots = Math.min(4 - reading.size, recovery.size);
        for (let i = 0; i < slots; i++) void readNext();
      }
    }));

    for (const id of new Set(logicalDeviceIds)) {
      const row = this.data.getDevice(id);
      if (!row || !eligible(row)) continue;
      let reachable = row.data?.cloudReachable;
      if (reachable !== false) pending.set(id, row);
      listeners.add(row.subject?.subscribe(() => {
        if (!current() || this.data.getDevice(id) !== row) return;
        const before = reachable;
        reachable = row.data?.cloudReachable;
        if (before === reachable) return;
        recovery.delete(id);
        if (reachable !== true) { pending.delete(id); return; }
        if (reading.has(id) || pending.has(id) || this.inventoryCloudPause) return;
        pending.set(id, row);
        void readNext();
      }));
    }
    await Promise.all(Array.from({ length: Math.min(4, pending.size) }, readNext));
  }

  async readStoredSnapshot(logicalDeviceId: string): Promise<DeviceUiSnapshot | undefined> {
    const scope = this.manifestCache?.scope?.(logicalDeviceId);
    const manifest = await this.deviceV2.readStoredManifest(logicalDeviceId);

    if (scope !== this.manifestCache?.scope?.(logicalDeviceId)
      || this.manifestCache?.canDisplay?.(logicalDeviceId) === false) return undefined;
    return this.cachedSnapshot(logicalDeviceId, this.manifestCache?.load?.(logicalDeviceId) ?? manifest);
  }

  async readBrokerSnapshot(logicalDeviceId: string, signal: AbortSignal): Promise<DeviceUiSnapshot> {
    const scope = this.manifestCache?.scope(logicalDeviceId);
    const snapshot = await this.deviceV2.readBrokerSnapshot(logicalDeviceId, signal);
    signal.throwIfAborted();
    if (scope !== this.manifestCache?.scope(logicalDeviceId)
      || this.manifestCache?.canDisplay(logicalDeviceId) === false) {
      throw new GatewayHttpError({ httpStatus: 403, code: 'ACCESS_CHANGED', message: '设备访问状态已变化' });
    }
    return { ...this.mapSnapshot(snapshot), stateUpdatedAt: snapshot.stateUpdatedAt };
  }

  watchState(logicalDeviceId: string): Observable<DeviceUiSnapshot> {
    return new Observable(subscriber => {
      const scope = this.manifestCache?.scope?.(logicalDeviceId);
      let selected = this.transport(logicalDeviceId).value;
      let detachLan = () => undefined;

      const invalidate = () => {
        this.ble.retireCommandFeedback?.(logicalDeviceId);
        this.lanSession(logicalDeviceId)?.retireCommandFeedback?.();
        this.zone.run(() => {
          subscriber.next({ accessInvalidated: true, manifestAccepted: false,
            manifestFingerprint: null, manifestRevision: null, stateRevision: null,
            stateFresh: false, endpoints: [] });
          // A newly granted device or account needs a new subscription.
          subscriber.complete();
        });
      };
      const publish = (snapshot: DeviceV2TargetSnapshot) => {
        if (subscriber.closed) return;
        if (scope !== this.manifestCache?.scope?.(logicalDeviceId)
          || this.manifestCache?.canDisplay?.(logicalDeviceId) === false) return invalidate();
        const mapped = this.mapSnapshot(snapshot);

        this.zone.run(() => subscriber.next(
          mapped.manifestAccepted ? mapped : this.cachedSnapshot(logicalDeviceId) ?? mapped,
        ));
      };

      const publishSelected = () => publish(selected === 'lan'
        ? this.lanSession(logicalDeviceId)?.store.snapshot(logicalDeviceId) ?? this.deviceV2.snapshot(logicalDeviceId)
        : selected === 'ble' ? this.ble.snapshot(logicalDeviceId) : this.deviceV2.snapshot(logicalDeviceId));

      const bindLan = () => {
        detachLan();

        detachLan = this.lanSession(logicalDeviceId)?.store.subscribe((id, snapshot) => {
          if (selected === 'lan' && id === logicalDeviceId) publish(snapshot);
        }) ?? (() => undefined);
      };

      bindLan();

      const lanSubscription = this.lanChanges.subscribe(id => { if (id === logicalDeviceId) { bindLan(); publishSelected(); } });
      const cacheSubscription = this.manifestCache?.changes$?.subscribe(change => {
        if (change.id !== logicalDeviceId) return;
        if (change.invalidated) invalidate();
        else publishSelected();
      });

      const transportSubscription = this.transport(logicalDeviceId).subscribe(value => {
        selected = value;

        publishSelected();
      });

      const detachCloud = this.deviceV2.store.subscribe((changedId, snapshot) => {
        if (selected === 'cloud' && changedId === logicalDeviceId) publish(snapshot);
      });

      const detachBle = this.ble.subscribe((changedId, snapshot) => {
        if (selected === 'ble' && changedId === logicalDeviceId) publish(snapshot);
      });

      return () => {
        cacheSubscription?.unsubscribe();
        transportSubscription.unsubscribe();
        detachCloud();
        detachBle();
        detachLan(); lanSubscription.unsubscribe();
      };
    });
  }

  watchEvents(logicalDeviceId: string): Observable<DeviceUiEvent> {
    return new Observable(subscriber => {
      let detachLan = () => undefined;

      const publish = (source: DeviceUiTransport, event: DeviceV2Event) => {
        if (this.transport(logicalDeviceId).value !== source
          || event.logicalDeviceId !== logicalDeviceId) return;

        this.zone.run(() => subscriber.next(this.mapEvent(event)));
      };

      const detachCloud = this.deviceV2.store.subscribeEvents(
        event => publish('cloud', event),
      );

      const detachBle = this.ble.subscribeEvents(event => publish('ble', event));

      const bindLan = () => {
        detachLan();

        detachLan = this.lanSession(logicalDeviceId)?.store.subscribeEvents(event => publish('lan', event)) ?? (() => undefined);
      };

      bindLan();

      const lanSubscription = this.lanChanges.subscribe(id => { if (id === logicalDeviceId) bindLan(); });

      return () => {
        detachCloud();
        detachBle();
        detachLan(); lanSubscription.unsubscribe();
      };
    });
  }

  /** Re-read commandFeedback on each notification, including invalidation.
   * Never replace the original endpoint passed to controls or history. */
  watchCommandFeedback(logicalDeviceId: string, carrier = this.transport(logicalDeviceId).value): Observable<string> {
    if (this.isGatewayChild(logicalDeviceId)) return EMPTY;
    const changes = carrier === 'lan' ? this.lanCommandChanges
      : carrier === 'ble' ? this.ble.commandFeedbackChanges : this.deviceV2.commandFeedbackChanges;
    return changes?.pipe(filter(id => id === logicalDeviceId && this.transport(id).value === carrier)) ?? EMPTY;
  }

  commandFeedback(logicalDeviceId: string, endpointKey: string, expected?: DeviceUiTransport): DeviceV2CommandFeedback | undefined {
    const selected = this.transport(logicalDeviceId).value;
    if ((expected && selected !== expected) || this.isGatewayChild(logicalDeviceId)
      || this.manifestCache?.canDisplay?.(logicalDeviceId) === false) return;
    if (selected === 'ble') return this.ble.commandFeedback?.(logicalDeviceId, endpointKey);
    if (selected === 'lan') {
      const entry = this.connections.get(logicalDeviceId)?.lan;
      if (entry?.permissions !== 3) return;
      try { assertDeviceV2AccountContext(this.data, entry.account); } catch { return; }
      return this.lanSession(logicalDeviceId)?.commandFeedback?.(endpointKey);
    }
    return this.deviceV2.commandFeedback(logicalDeviceId, endpointKey);
  }

  async sendCommand(logicalDeviceId: string, endpointKey: string, value: unknown): Promise<DeviceV2Ack | void> {
    const key = JSON.stringify([API.BASE_URL, this.data.auth?.uuid, this.data.sessionEpoch,
      logicalDeviceId, endpointKey]);
    return this.commandGate.run(key, () => this.dispatchCommand(logicalDeviceId, endpointKey, value));
  }

  private async dispatchCommand(logicalDeviceId: string, endpointKey: string, value: unknown): Promise<DeviceV2Ack | void> {
    if (this.manifestCache?.canDisplay?.(logicalDeviceId) === false) throw new Error('设备已移除或暂无访问权限');
    const device = this.data.getDevice(logicalDeviceId);
    if (device?.config?.isShared && (device.data?.canCommand !== true
      || (device.data.commandEndpointKeys !== null && (!Array.isArray(device.data.commandEndpointKeys)
        || !device.data.commandEndpointKeys.includes(endpointKey))))) throw new Error('暂无此功能的控制权限');
    // Cached endpoint flags describe the widget shape only. The selected
    // transport must independently have accepted the schema and fresh state.
    if (this.manifestCache?.load?.(logicalDeviceId)) {
      const selected = this.transport(logicalDeviceId).value;
      const current = selected === 'lan' ? this.lanSession(logicalDeviceId)?.store.snapshot(logicalDeviceId)
        : selected === 'ble' ? this.ble.snapshot(logicalDeviceId) : this.deviceV2.snapshot(logicalDeviceId);
      if (!current || !isDeviceV2TargetReady(current)) throw new Error('设备暂未连接，请连接后再操作');
    }
    if (this.transport(logicalDeviceId).value === 'lan') {
      const session = this.lanSession(logicalDeviceId);

      if (!session) throw new Error('LOCAL_ACCESS_SCOPE_REQUIRED');

      // Observe-only/endpoint-filtered sharing keeps writes on the original
      // ACL-enforcing cloud route BEFORE sending anything, not after failure.
      if (this.connections.get(logicalDeviceId)?.lan?.permissions !== 3) {
        await this.deviceV2.command(logicalDeviceId, endpointKey, value, true);
        return;
      }

      await session.command(endpointKey, value);

      return;
    }

    if (this.isGatewayChild(logicalDeviceId) && this.transport(logicalDeviceId).value === 'ble') {
      if (!this.connections.get(logicalDeviceId)?.direct?.isReady) throw new Error('BLE_DIRECT_SCOPE_REQUIRED');

      await this.ble.commandConnected(logicalDeviceId, endpointKey, value);

      return;
    }

    if (this.transport(logicalDeviceId).value === 'ble') {
      await this.ble.command(logicalDeviceId, endpointKey, value);
    } else {
      return this.deviceV2.command(logicalDeviceId, endpointKey, value);
    }
  }

  async openTelemetry(
    logicalDeviceId: string,
    endpointKeys: string[],
    intervalMs: number,
  ): Promise<DeviceUiTelemetryLease> {
    if (this.transport(logicalDeviceId).value === 'lan') {
      // A page's existing authenticated LAN session owns this lease. Opening
      // telemetry must never discover, reconnect or silently use Cloud instead.
      const entry = this.connections.get(logicalDeviceId)?.lan;
      const session = this.lanSession(logicalDeviceId);
      const assertCurrent = (): void => {
        if (!entry || !session || !this.active || this.connections.get(logicalDeviceId)?.lan !== entry
          || this.transport(logicalDeviceId).value !== 'lan' || this.lanSession(logicalDeviceId) !== session) {
          throw new Error('LOCAL_ACCESS_SESSION_NOT_READY');
        }
        assertDeviceV2AccountContext(this.data, entry.account);
        if (API.BASE_URL !== entry.account.authority) throw new Error('LOCAL_ACCESS_ACCOUNT_CHANGED');
        if (entry.permissions !== 1 && entry.permissions !== 3) throw new Error('DIRECT_TELEMETRY_OBSERVE_REQUIRED');
      };
      assertCurrent();
      const lease = await session!.openTelemetry(endpointKeys, intervalMs);
      try {
        assertCurrent();
        return new DeviceUiTelemetryLeaseAdapter(lease, this.zone, 'lan');
      } catch (error) {
        await lease.close().catch(() => undefined);
        throw error;
      }
    }
    if (this.transport(logicalDeviceId).value === 'ble') {
      if (this.isGatewayChild(logicalDeviceId) && !this.connections.get(logicalDeviceId)?.direct?.isReady) {
        throw new Error('BLE_DIRECT_SCOPE_REQUIRED');
      }
      const lease = await this.ble.openTelemetryConnected(logicalDeviceId, endpointKeys, intervalMs);
      return new DeviceUiTelemetryLeaseAdapter(lease, this.zone, 'ble');
    }

    const lease = await this.deviceV2.openTelemetry(logicalDeviceId, endpointKeys, intervalMs);
    return new DeviceUiTelemetryLeaseAdapter(lease, this.zone, 'cloud');
  }

  isBleDirect(logicalDeviceId: string): boolean {
    return this.transport(logicalDeviceId).value === 'ble';
  }

  isOnline(logicalDeviceId: string): boolean {
    // The default card order also counts an existing, selected LAN session.
    // A sort must not create a route, start discovery or imply cloud reachability.
    return this.data.getDevice(logicalDeviceId)?.data?.cloudReachable === true
      || (this.transports.get(logicalDeviceId)?.value === 'lan' && !!this.lanSession(logicalDeviceId))
      || this.ble.adapterEnabledSnapshot() !== false && this.ble.connectionSnapshot(logicalDeviceId) === 'ready';
  }

  private isCloudCapable(logicalDeviceId: string): boolean {
    return this.data.getDevice(logicalDeviceId)?.cloudEnabled === true;
  }

  private supportsDirectBle(logicalDeviceId: string): boolean {
    return this.data.getDevice(logicalDeviceId)?.deviceType !== 'edge-hub';
  }

  private directConnectAllowed(logicalDeviceId: string): boolean {
    return !this.isGatewayChild(logicalDeviceId)
      || this.connections.get(logicalDeviceId)?.direct?.isReady === true;
  }

  private isGatewayChild(logicalDeviceId: string): boolean {
    return isGatewayRoutedDevice(this.data.getDevice(logicalDeviceId));
  }

  private transport(logicalDeviceId: string): BehaviorSubject<DeviceUiTransport> {
    let transport = this.transports.get(logicalDeviceId);

    if (!transport) {
      transport = new BehaviorSubject<DeviceUiTransport>(
        this.isCloudCapable(logicalDeviceId) ? 'cloud' : 'ble',
      );

      this.transports.set(logicalDeviceId, transport);
    }

    return transport;
  }

  private updateBleTransport(logicalDeviceId: string, state: DeviceUiConnectionState): void {
    const selected = this.transport(logicalDeviceId).value;

    if (!this.isCloudCapable(logicalDeviceId) || selected === 'lan') return;

    // Lists and control pages observe the same globally owned BLE session.
    if (state === 'ready' && this.directConnectAllowed(logicalDeviceId)) {
      this.selectTransport(logicalDeviceId, 'ble');
    } else if (selected === 'ble') {
      this.selectTransport(logicalDeviceId, 'cloud');
    }
  }

  private selectTransport(logicalDeviceId: string, value: DeviceUiTransport): void {
    const transport = this.transport(logicalDeviceId);

    if (transport.value !== value) {
      this.deviceV2.retireCommandFeedback?.(logicalDeviceId);
      if (transport.value === 'ble') this.ble.retireCommandFeedback?.(logicalDeviceId);
      if (transport.value === 'lan') this.lanSession(logicalDeviceId)?.retireCommandFeedback?.();
      transport.next(value);
    }
  }

  private mapSnapshot(snapshot: DeviceV2TargetSnapshot): DeviceUiSnapshot {
    const fields = snapshot.manifest?.fields ?? [];

    return {
      manifestRevision: snapshot.manifest?.revision ?? null,
      manifestFingerprint: snapshot.manifest?.fingerprint ?? null,
      manifestAccepted: snapshot.manifestAccepted,
      stateRevision: snapshot.stateRevision,
      stateFresh: isDeviceV2TargetReady(snapshot),
      endpoints: fields.map(field => this.mapEndpoint(field, snapshot.values[field.key])),
    };
  }

  private cachedSnapshot(
    logicalDeviceId: string,
    supplied?: DeviceV2Manifest,
  ): DeviceUiSnapshot | undefined {
    // The legacy production transform loses the receiver of a nested optional
    // call in a parameter initializer. Read the cache in the method body.
    const manifest = supplied ?? this.manifestCache?.load?.(logicalDeviceId);
    return manifest ? {
      fromCache: true,
      manifestRevision: manifest.revision,
      manifestFingerprint: manifest.fingerprint,
      manifestAccepted: true,
      stateRevision: null,
      stateFresh: false,
      endpoints: manifest.fields.map(field => this.mapEndpoint(field)),
    } : undefined;
  }

  private mapEndpoint(field: DeviceV2ManifestField, value?: DeviceV2Value): DeviceUiEndpoint {
    const constraints = field.constraints;

    return {
      id: field.id,
      key: field.key,
      manifestKind: field.kind,
      manifestType: field.type,
      role: this.mapRole(field.kind),
      valueType: this.mapValueType(field.type),
      readable: (field.access & DeviceV2EndpointAccess.Read) !== 0,
      writable: (field.access & (DeviceV2EndpointAccess.Write | DeviceV2EndpointAccess.Command)) !== 0,
      notifies: (field.access & (DeviceV2EndpointAccess.Notify | DeviceV2EndpointAccess.Event)) !== 0,
      value: this.cloneValue(value?.value),
      minimum: constraints?.minimum,
      maximum: constraints?.maximum,
      step: constraints?.step,
      maxLength: constraints?.maxLength,
      unit: constraints?.unit,
      choices: constraints?.enumValues ? [...constraints.enumValues] : undefined,
      telemetryMinimumIntervalMs: field.telemetryMinimumIntervalMs,
    };
  }

  private mapEvent(event: DeviceV2Event): DeviceUiEvent {
    return {
      logicalDeviceId: event.logicalDeviceId,
      values: Object.fromEntries(Object.entries(event.values).map(
        ([key, value]) => [key, this.cloneValue(value.value)],
      )),
    };
  }

  private cloneValue(value: DeviceV2Value['value']): DeviceUiValue | undefined {
    return cloneUiValue(value);
  }

  private mapRole(kind: DeviceV2EndpointKind): DeviceUiEndpointRole {
    if (kind === DeviceV2EndpointKind.Property) return 'property';
    if (kind === DeviceV2EndpointKind.Action) return 'action';

    return 'event';
  }

  private mapValueType(type: DeviceV2ValueType): DeviceUiValueType {
    if (type === DeviceV2ValueType.Boolean) return 'boolean';

    if (type === DeviceV2ValueType.SignedInteger
      || type === DeviceV2ValueType.UnsignedInteger) return 'integer';

    if (type === DeviceV2ValueType.Float32 || type === DeviceV2ValueType.Float64) return 'number';
    if (type === DeviceV2ValueType.Text) return 'text';
    if (type === DeviceV2ValueType.Bytes) return 'bytes';
    if (type === DeviceV2ValueType.Object) return 'object';
    if (type === DeviceV2ValueType.Array) return 'array';

    return 'null';
  }
}
