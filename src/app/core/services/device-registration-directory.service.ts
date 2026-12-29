import { HttpClient } from '@angular/common/http';
import { Injectable, OnDestroy, signal } from '@angular/core';
import { Subscription } from 'rxjs';
import { API } from '../../configs/api.config';
import { registrationDirectoryEnabled } from '../../configs/android-lab';
import { deviceV2AccountCacheScope } from '../device-v2/account-scope';
import { bleDirectoryCredentialChanges, directoryPresenceWritePending } from '../device-v2/ble-direct/credential-store';
import { isGatewayRoutedDevice } from '../device-v2/device-routing';
import { HttpRegistrationBindingApi } from '../device-v2/registration-binding-api';
import { RegistrationDeviceGroups, RegistrationDeviceScope } from '../device-v2/registration-device-groups';
import { isLogicalDeviceReferenceId } from '../protocol/device-v2/logical-device-reference';
import type { BlinkerDevice } from '../model/device.model';
import { GatewayHttpError } from '../model/response.model';
import { AppVisibilityService } from './app-visibility.service';
import { getAuthSessionBinding, isAuthSessionScopeCurrent } from './auth-session-scope';
import { DataService } from './data.service';

export interface RegistrationAlternate {
  readonly cloud: string;
  readonly ble: string;
  readonly tenantId: string;
}

interface DirectoryView {
  scope: RegistrationDeviceScope;
  inventory: DataService['device'];
  signal: AbortSignal;
  visible?: string[];
  awaitingRenewal: boolean;
  awaitingPresence: boolean;
}

// Room lists share the same card objects. Renames, failed refreshes and
// removing an unrelated share reuse them. Only a new gateway inventory
// replaces them, even when IDs and the UI configuration stay the same.
const retiredCards = new WeakSet<BlinkerDevice>();
function retireCard(card?: BlinkerDevice): void {
  if (card && typeof card === 'object') retiredCards.add(card);
}

function ownedCard(id: string, d?: BlinkerDevice): boolean {
  return isLogicalDeviceReferenceId(id) && d?.id === id && !retiredCards.has(d) && d.config?.mode === 'bbp2'
    && d.config.isShared === false && !d.config.disabled && !d.config.isPreview
    && !isGatewayRoutedDevice(d) && d.deviceType !== 'edge-hub' && typeof d.cloudEnabled === 'boolean'
    && typeof d.tenantId === 'string' && !!d.tenantId.trim();
}

/** Display projection only. The catalog, card addresses, transports and ACLs remain separate. */
@Injectable()
export class DeviceRegistrationDirectoryService implements OnDestroy {
  private readonly api: HttpRegistrationBindingApi;
  private readonly groups = new RegistrationDeviceGroups();
  private readonly subscriptions = new Subscription();
  private readonly presented = signal<{
    inventory: DataService['device']; routes: ReadonlyMap<string, RegistrationAlternate>;
  } | undefined>(undefined);
  private pending?: AbortController;
  private view?: DirectoryView;
  private destroyed = false;

  constructor(http: HttpClient, private readonly data: DataService, private readonly visibility: AppVisibilityService) {
    this.api = new HttpRegistrationBindingApi(http);
    this.subscriptions.add(visibility.active.subscribe(active => { if (!active) this.clear(); }));
    this.subscriptions.add(data.authDataChanged.subscribe(() => {
      // Retire both proofs immediately. Keep only the current foreground read request.
      const view = this.view;
      this.clear();
      if (view && this.sameView(view)) this.view = { ...view, awaitingRenewal: !data.isAuthCommitted };
    }));
    this.subscriptions.add(data.authTokensRenewed.subscribe(() => {
      const view = this.view;
      if (view?.awaitingRenewal && !view.awaitingPresence && this.sameView(view)) void this.refresh(view.signal, view.visible);
    }));
    // A fresh inventory can reuse the same IDs, role and tenant after re-binding.
    this.subscriptions.add(data.deviceDataLoader.subscribe(() => this.clear()));
    for (const failure of [data.userLoadError, data.deviceLoadError]) {
      this.subscriptions.add(failure.subscribe(error => {
        if (!error) return;
        // A retry clears its error before the account and inventory arrive.
        // Leave cached cards visible, without their previous pair projection.
        for (const id of data.device.list) retireCard(data.device.dict[id]);
        this.clear();
      }));
    }
    this.subscriptions.add(bleDirectoryCredentialChanges.subscribe(change => {
      const scope = this.scope();
      if (!scope || scope.authority !== change.authority || scope.accountId !== change.accountId) return;
      const view = this.view;
      const snapshot = this.presented();
      if (change.reason) retireCard(data.device.dict[change.logicalDeviceId]);
      // A settled directory can retire a known root without splitting other
      // devices. Never use a partial read to decide which pair to keep.
      if (change.reason && snapshot?.routes.size && view && !this.pending && this.sameView(view)) {
        const members = this.groups.members(change.logicalDeviceId, scope);
        for (const id of members) retireCard(view.inventory.dict[id]);
        if (this.groups.invalidate(change.logicalDeviceId)) {
          const routes = new Map(snapshot.routes);
          routes.delete(members[0]);
          this.presented.set({ ...snapshot, routes });
        }
        return;
      }
      this.clear();
      // Nearby keys rotate in the background without an inventory reload. Retire
      // both proofs, but preserve the visible list through this particular write.
      // Deletion, root invalidation and other credential changes stay retired.
      if (!change.presence || !view || !this.sameView(view)) return;
      // Neither a successful token renewal nor a later room snapshot commits
      // the nearby key. A failed key write leaves this view ungrouped.
      const request = this.view = { ...view, awaitingRenewal: !data.isAuthCommitted,
        awaitingPresence: change.presence === 'changing' };
      if (request.awaitingPresence || request.awaitingRenewal) return;
      // One shared root can notify several cards in the same turn.
      queueMicrotask(() => {
        if (this.view === request && this.sameView(request)) void this.refresh(request.signal, request.visible);
      });
    }));
  }

  private scope(): RegistrationDeviceScope | undefined {
    if (this.destroyed || !this.visibility.active.value || !registrationDirectoryEnabled()
      || !this.data.auth?.accessToken || this.data.userLoadError.value || this.data.deviceLoadError.value) return;
    const binding = getAuthSessionBinding(this.data.auth);
    const scope = deviceV2AccountCacheScope(this.data, API.BASE_URL);
    if (!scope || !binding || !binding.isCurrent() || !isAuthSessionScopeCurrent(binding.scope)) return;
    return { ...scope, region: binding.scope.region, sessionEpoch: this.data.sessionEpoch };
  }

  project(ids: string[]): string[] {
    const snapshot = this.presented();
    if (!snapshot || snapshot.inventory !== this.data.device) return ids;
    const hidden = new Set<string>();
    for (const id of ids) {
      const route = this.alternate(id);
      if (route) hidden.add(route.ble);
    }
    return ids.filter(id => !hidden.has(id));
  }

  alternate(cloud: string): RegistrationAlternate | undefined {
    const snapshot = this.presented(), route = snapshot?.routes.get(cloud);
    if (!route || snapshot.inventory !== this.data.device
      || this.groups.members(cloud, this.scope())[1] !== route.ble) return;
    const { dict } = snapshot.inventory;
    const a = dict[cloud], b = dict[route.ble];
    if (ownedCard(cloud, a) && ownedCard(route.ble, b) && a.cloudEnabled && !b.cloudEnabled
      && a.tenantId === route.tenantId && b.tenantId === route.tenantId) return route;
  }

  clear(): void {
    this.view = undefined;
    this.pending?.abort();
    this.pending = undefined;
    this.groups.invalidate();
    this.presented.set(undefined);
  }

  private sameView({ scope: expected, inventory, signal }: DirectoryView): boolean {
    const scope = this.scope();
    return !signal.aborted && inventory === this.data.device
      && scope?.authority === expected.authority && scope.accountId === expected.accountId
      && scope.region === expected.region && scope.sessionEpoch === expected.sessionEpoch;
  }

  /** The room snapshot can arrive after the device inventory. Recheck membership,
   * not display order, without reviving a retired view or using uncommitted tokens. */
  reconcileVisible(visible: string[]): void {
    const view = this.view;
    if (!view || !this.sameView(view)) return;
    const previous = new Set(view.visible ?? view.inventory.list);
    if (previous.size === visible.length && visible.every(id => previous.has(id))) return;
    if (view.awaitingRenewal || view.awaitingPresence) {
      view.visible = visible.slice();
      return;
    }
    void this.refresh(view.signal, visible);
  }

  async refresh(signal: AbortSignal, visible?: string[]): Promise<void> {
    this.clear();
    const expected = this.scope(), inventory = this.data.device;
    if (!expected || !inventory?.list?.length || signal.aborted) return;
    // Retain the foreground scope even when only one member is in the room so
    // the later region snapshot can supply its counterpart.
    const request = this.view = {
      scope: expected, inventory, signal, visible: visible?.slice(), awaitingRenewal: !this.data.isAuthCommitted,
      awaitingPresence: directoryPresenceWritePending(expected),
    };
    // Inventory updates and new room components can arrive during token storage.
    // Keep only the latest visible list until the committed renewal notification.
    if (request.awaitingRenewal || request.awaitingPresence) return;
    const view = new Set(visible ?? inventory.list);
    const cards = inventory.list.flatMap(id => {
      if (!view.has(id)) return [];
      const d: BlinkerDevice | undefined = inventory.dict[id];
      if (!ownedCard(id, d)) return [];
      return [{ id, tenantId: d.tenantId, cloudEnabled: d.cloudEnabled, config: d.config }];
    });
    if (cards.length > 256 || new Set(cards.map(c => c.id)).size !== cards.length) return;
    // Peers can only belong to the same tenant. A large Cloud inventory in
    // one tenant must not send us through every BLE card in another.
    const counts = new Map<string, { cloud: number; ble: number }>();
    for (const card of cards) {
      const count = counts.get(card.tenantId) ?? { cloud: 0, ble: 0 };
      if (card.cloudEnabled) count.cloud++;
      else count.ble++;
      counts.set(card.tenantId, count);
    }
    const candidates = cards.filter(card => {
      const { cloud, ble } = counts.get(card.tenantId)!;
      return cloud > 0 && ble > 0;
    });
    if (!candidates.length) return;
    this.groups.syncInventory(candidates, expected);
    // Keep the single-pair parallel read. Otherwise probe the smaller side
    // of each tenant in display order, then check only its named peers.
    const queue = candidates.length === 2 ? candidates.slice() : candidates.filter(card => {
      const { cloud, ble } = counts.get(card.tenantId)!;
      return card.cloudEnabled === (cloud < ble);
    });
    const scheduled = new Set(queue.map(c => c.id));
    const controller = this.pending = new AbortController();
    const cancel = () => controller.abort();
    signal.addEventListener('abort', cancel, { once: true });
    const timeout = setTimeout(cancel, 8000);
    const current = () => !controller.signal.aborted && this.pending === controller && this.sameView(request);
    try {
      let next = 0;
      // A discovery adds its peer before taking another card. An idle slot
      // can start that peer without waiting for unrelated slow responses.
      const drain = async (limit = Infinity) => {
        for (let n = 0; n < limit && next < queue.length && current(); n++) {
          const { id, tenantId, cloudEnabled } = queue[next++];
          const ticket = this.groups.beginRead(id, expected);
          try {
            const read = await this.api.read(id, controller.signal);
            if (!current()) return;
            this.groups.accept(read, ticket, expected);
            const binding = read.binding;
            if (!binding) continue;
            const peer = id === binding.sourceLogicalDeviceId ? binding.targetLogicalDeviceId : binding.sourceLogicalDeviceId;
            if (scheduled.has(peer)) continue;
            const card = candidates.find(c => c.id === peer && c.tenantId === tenantId && c.cloudEnabled !== cloudEnabled);
            if (card) {
              scheduled.add(peer);
              queue.push(card);
            }
          } catch (error) {
            if (!current()) return;
            this.groups.rejectRead(ticket, expected);
            const failure = error as { httpStatus?: number; status?: number } | null;
            const status = failure?.httpStatus ?? failure?.status;
            // Rust returns NOT_FOUND for a single registration that disappeared
            // or is outside the current region. A bare route 404 still stops discovery.
            const missingMember = error instanceof GatewayHttpError && error.httpStatus === 404
              && error.code === 'NOT_FOUND' && error.retryAfterSeconds === undefined;
            if (status !== 409 && !missingMember) controller.abort();
          }
        }
      };
      // Probe once before fanning out on older gateways without this route.
      if (candidates.length > 2) await drain(1);
      await Promise.all(Array.from({ length: 4 }, () => drain()));
      if (current()) {
        const routes = new Map<string, RegistrationAlternate>();
        for (const card of candidates) {
          if (!card.cloudEnabled) continue;
          const [cloud, ble] = this.groups.members(card.id, expected);
          if (ble) routes.set(cloud, Object.freeze({ cloud, ble, tenantId: card.tenantId }));
        }
        this.presented.set({ inventory, routes });
      }
    } finally {
      clearTimeout(timeout);
      signal.removeEventListener('abort', cancel);
      if (this.pending === controller) this.pending = undefined;
    }
  }

  ngOnDestroy(): void {
    this.destroyed = true;
    this.clear();
    this.subscriptions.unsubscribe();
  }
}
