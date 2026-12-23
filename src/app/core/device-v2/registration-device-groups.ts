import { validateDeviceV2AccountScope, type DeviceV2AccountContext } from './account-scope';
import { isGatewayRoutedDevice } from './device-routing';
import { isLogicalDeviceReferenceId } from '../protocol/device-v2/logical-device-reference';
import type { RegistrationBindingRead } from './registration-binding-contract';

export interface RegistrationDeviceScope extends DeviceV2AccountContext {
  region: string;
}

export interface RegistrationDeviceCard {
  id: string;
  tenantId?: string;
  cloudEnabled?: boolean;
  gatewayRouted?: boolean;
  deviceType?: string;
  config?: { mode?: string; disabled?: boolean; isShared?: boolean; isPreview?: boolean };
}

export interface RegistrationDeviceReadTicket {
  readonly id: string;
  readonly serial: number;
  readonly retirementEpoch: number;
}

interface InventoryCard {
  role?: 'cloud' | 'ble';
  tenantId?: string;
}

type RegistrationDeviceBinding = NonNullable<RegistrationBindingRead['binding']>;

interface DeviceGroup {
  cloud: string;
  ble: string;
}

function bindingGroup(binding: RegistrationDeviceBinding): DeviceGroup | undefined {
  const { materialOwnerLogicalDeviceId, sourceLogicalDeviceId: source, targetLogicalDeviceId: target } = binding;
  if (source === target || materialOwnerLogicalDeviceId !== source) return;
  if (binding.sourceProduct === 'cloud' && binding.targetProduct === 'ble_direct') return { cloud: source, ble: target };
  if (binding.sourceProduct === 'ble_direct' && binding.targetProduct === 'cloud') return { cloud: target, ble: source };
  return;
}

function scopeKey(scope?: RegistrationDeviceScope): string | undefined {
  if (!scope || !scope.region.trim() || !Number.isSafeInteger(scope.sessionEpoch) || scope.sessionEpoch < 0) return;
  try {
    const { authority, accountId } = validateDeviceV2AccountScope(scope);
    return JSON.stringify([authority, accountId, scope.region, scope.sessionEpoch]);
  } catch {
    return undefined;
  }
}

function inventoryCard(card: RegistrationDeviceCard): InventoryCard {
  const { config } = card;
  if (!isLogicalDeviceReferenceId(card.id) || config?.mode !== 'bbp2' || config.isShared !== false
    || config.isPreview || config.disabled || card.deviceType === 'edge-hub'
    || isGatewayRoutedDevice(card) || typeof card.cloudEnabled !== 'boolean') return {};
  return { role: card.cloudEnabled ? 'cloud' : 'ble', tenantId: card.tenantId?.trim() ? card.tenantId : undefined };
}

function sameInventoryCard(a?: InventoryCard, b?: InventoryCard): boolean {
  return a !== undefined && b !== undefined && a.role === b.role && a.tenantId === b.tenantId;
}

function bindingProjection(binding: RegistrationDeviceBinding): RegistrationDeviceBinding {
  const { rootBindingId, bindingRevision, materialOwnerLogicalDeviceId, sourceLogicalDeviceId, targetLogicalDeviceId,
    sourceProduct, targetProduct, accessEpoch, adminCredentialVersion, cloudCredentialVersion, proofKind } = binding;
  return { rootBindingId, bindingRevision, materialOwnerLogicalDeviceId, sourceLogicalDeviceId, targetLogicalDeviceId,
    sourceProduct, targetProduct, accessEpoch, adminCredentialVersion, cloudCredentialVersion, proofKind };
}

/** In-memory directory projection of independently authorized registration reads. */
export class RegistrationDeviceGroups {
  private scope?: string;
  private inventory = new Map<string, InventoryCard>();
  private readonly evidence = new Map<string, RegistrationDeviceBinding>();
  private readonly highestRevision = new Map<string, number>();
  private groups = new Map<string, DeviceGroup>();
  private readonly reads = new Map<string, RegistrationDeviceReadTicket>();
  private serial = 0;
  private retirementEpoch = 0;

  syncInventory(cards: readonly RegistrationDeviceCard[], scope?: RegistrationDeviceScope): void {
    const key = scopeKey(scope);
    if (key !== this.scope) {
      this.scope = key;
      this.evidence.clear();
      this.highestRevision.clear();
      this.cancelReads();
    }

    const next = new Map<string, InventoryCard>();
    for (const card of cards) {
      next.set(card.id, next.has(card.id) ? {} : inventoryCard(card));
    }
    if (this.inventory.size !== next.size
      || [...next].some(([id, card]) => !sameInventoryCard(card, this.inventory.get(id)))) {
      this.cancelReads();
      for (const id of this.evidence.keys()) {
        if (!sameInventoryCard(this.inventory.get(id), next.get(id))) this.evidence.delete(id);
      }
    }
    this.inventory = next;
    this.rebuildGroups();
  }

  beginRead(id: string, scope: RegistrationDeviceScope): RegistrationDeviceReadTicket {
    const ticket = Object.freeze({ id, serial: ++this.serial, retirementEpoch: this.retirementEpoch });
    if (this.isCurrentScope(scope) && this.inventory.get(id)?.tenantId) this.reads.set(id, ticket);
    return ticket;
  }

  /** The service supplies a snapshot already validated by the binding read parser. */
  accept(read: RegistrationBindingRead, ticket: RegistrationDeviceReadTicket,
    currentScope?: RegistrationDeviceScope): boolean {
    if (!this.isCurrentRead(ticket, currentScope)) return false;
    const { binding } = read;
    if (read.logicalDeviceId !== ticket.id || read.state !== 'committed-current' || !binding
      || !this.matchesBindingMember(ticket.id, binding)) return this.rejectRead(ticket, currentScope);

    this.reads.delete(ticket.id);
    const { rootBindingId, bindingRevision } = binding;
    const highest = this.highestRevision.get(rootBindingId) ?? 0;
    if (bindingRevision < highest) {
      this.evidence.delete(ticket.id);
      return this.rebuildGroups();
    }
    if (bindingRevision > highest) {
      this.highestRevision.set(rootBindingId, bindingRevision);
      for (const [id, known] of this.evidence) {
        if (known.rootBindingId === rootBindingId && known.bindingRevision < bindingRevision) this.evidence.delete(id);
      }
    }

    this.evidence.set(ticket.id, bindingProjection(binding));
    return this.rebuildGroups();
  }

  rejectRead(ticket: RegistrationDeviceReadTicket, currentScope?: RegistrationDeviceScope): boolean {
    if (!this.isCurrentRead(ticket, currentScope)) return false;
    this.reads.delete(ticket.id);
    return this.evidence.delete(ticket.id) && this.rebuildGroups();
  }

  invalidate(id?: string): boolean {
    if (id === undefined) {
      this.cancelReads();
      this.evidence.clear();
      return this.rebuildGroups();
    }
    const known = this.evidence.get(id);
    if (!known) {
      this.reads.delete(id);
      return false;
    }
    this.cancelReads();
    for (const [otherId, evidence] of this.evidence) {
      if (evidence.rootBindingId === known.rootBindingId) this.evidence.delete(otherId);
    }
    return this.rebuildGroups();
  }

  cancelReads(): void {
    this.retirementEpoch++;
    this.reads.clear();
  }

  project(ids: readonly string[], scope?: RegistrationDeviceScope): string[] {
    if (!this.isCurrentScope(scope)) return [...ids];
    const visible = new Set(ids);
    return ids.filter(id => {
      const group = this.groups.get(id);
      return !group || id === group.cloud || !visible.has(group.cloud);
    });
  }

  members(id: string, scope?: RegistrationDeviceScope): string[] {
    const group = this.isCurrentScope(scope) ? this.groups.get(id) : undefined;
    return group ? [group.cloud, group.ble] : [id];
  }

  private isCurrentScope(scope?: RegistrationDeviceScope): boolean {
    const key = scopeKey(scope);
    return key !== undefined && key === this.scope;
  }

  private isCurrentRead(ticket: RegistrationDeviceReadTicket, scope?: RegistrationDeviceScope): boolean {
    return this.isCurrentScope(scope) && ticket.retirementEpoch === this.retirementEpoch
      && this.reads.get(ticket.id) === ticket;
  }

  private matchesBindingMember(id: string, binding: RegistrationDeviceBinding): boolean {
    const group = bindingGroup(binding);
    if (!group) return false;
    const role = this.inventory.get(id)?.role;
    return (id === group.ble && role === 'ble') || (id === group.cloud && role === 'cloud');
  }

  private rebuildGroups(): boolean {
    const roots = new Map<string, string[]>();
    for (const [id, proof] of this.evidence) {
      const ids = roots.get(proof.rootBindingId) ?? [];
      ids.push(id);
      roots.set(proof.rootBindingId, ids);
    }

    const next = new Map<string, DeviceGroup>();
    for (const ids of roots.values()) {
      if (ids.length !== 2) continue;
      const group = this.matchGroup(ids[0], ids[1]);
      if (group) {
        next.set(group.cloud, group);
        next.set(group.ble, group);
      }
    }
    const changed = this.groups.size !== next.size || [...next].some(([id, group]) => {
      const old = this.groups.get(id);
      return old?.cloud !== group.cloud || old?.ble !== group.ble;
    });
    this.groups = next;
    return changed;
  }

  private matchGroup(first: string, second: string): DeviceGroup | undefined {
    const a = this.inventory.get(first), b = this.inventory.get(second);
    if (!a?.role || !b?.role || a.role === b.role || !a.tenantId || a.tenantId !== b.tenantId) return;

    const left = this.evidence.get(first), right = this.evidence.get(second);
    if (!left || !right || JSON.stringify(left) !== JSON.stringify(right)) return;
    return bindingGroup(left);
  }
}
