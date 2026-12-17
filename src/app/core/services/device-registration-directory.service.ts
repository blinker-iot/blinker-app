import { HttpClient } from '@angular/common/http';
import { Injectable, OnDestroy, signal } from '@angular/core';
import { Subscription } from 'rxjs';
import { API } from '../../configs/api.config';
import { androidLabEnabled } from '../../configs/android-lab';
import { deviceV2AccountCacheScope } from '../device-v2/account-scope';
import { bleControllerCredentialChanges } from '../device-v2/ble-direct/credential-store';
import { isGatewayRoutedDevice } from '../device-v2/device-routing';
import { HttpRegistrationBindingApi } from '../device-v2/registration-binding-api';
import { RegistrationDeviceGroups, RegistrationDeviceScope } from '../device-v2/registration-device-groups';
import { isLogicalDeviceReferenceId } from '../protocol/device-v2/logical-device-reference';
import type { BlinkerDevice } from '../model/device.model';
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
}

function ownedCard(id: string, d?: BlinkerDevice): boolean {
  return isLogicalDeviceReferenceId(id) && d?.id === id && d.config?.mode === 'bbp2'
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
      if (view && this.sameView(view)) this.view = { ...view, awaitingRenewal: true };
    }));
    this.subscriptions.add(data.authTokensRenewed.subscribe(() => {
      const view = this.view;
      if (view?.awaitingRenewal && this.sameView(view)) void this.refresh(view.signal, view.visible);
    }));
    // A fresh inventory can reuse the same IDs, role and tenant after re-binding.
    this.subscriptions.add(data.deviceDataLoader.subscribe(() => this.clear()));
    this.subscriptions.add(data.deviceLoadError.subscribe(error => { if (error) this.clear(); }));
    this.subscriptions.add(bleControllerCredentialChanges.subscribe(change => {
      const scope = this.scope();
      if (scope?.authority === change.authority && scope.accountId === change.accountId) this.clear();
    }));
  }

  private scope(): RegistrationDeviceScope | undefined {
    if (this.destroyed || !this.visibility.active.value || !androidLabEnabled('labRegistrationDirectory')
      || !this.data.auth?.accessToken || this.data.deviceLoadError.value) return;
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

  async refresh(signal: AbortSignal, visible?: string[]): Promise<void> {
    this.clear();
    const expected = this.scope(), inventory = this.data.device;
    if (!expected || !inventory?.list?.length || signal.aborted) return;
    const view = new Set(visible ?? inventory.list);
    const cards = inventory.list.flatMap(id => {
      if (!view.has(id)) return [];
      const d: BlinkerDevice | undefined = inventory.dict[id];
      if (!ownedCard(id, d)) return [];
      return [{ id, tenantId: d.tenantId, cloudEnabled: d.cloudEnabled, config: d.config }];
    });
    if (cards.length > 256 || new Set(cards.map(c => c.id)).size !== cards.length
      || !cards.some(c => c.cloudEnabled) || !cards.some(c => !c.cloudEnabled)) return;
    this.groups.syncInventory(cards, expected);
    const request = this.view = { scope: expected, inventory, signal, visible, awaitingRenewal: false };
    const controller = this.pending = new AbortController();
    const cancel = () => controller.abort();
    signal.addEventListener('abort', cancel, { once: true });
    const timeout = setTimeout(cancel, 8000);
    const current = () => !controller.signal.aborted && this.pending === controller && this.sameView(request);
    try {
      for (let offset = 0; offset < cards.length && current(); offset += 4) {
        await Promise.all(cards.slice(offset, offset + 4).map(async ({ id }) => {
          const ticket = this.groups.beginRead(id, expected);
          try {
            const read = await this.api.read(id, controller.signal);
            if (current()) this.groups.accept(read, ticket, expected);
          } catch {
            if (current()) this.groups.rejectRead(ticket, expected);
          }
        }));
      }
      if (current()) {
        const routes = new Map<string, RegistrationAlternate>();
        for (const card of cards) {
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
