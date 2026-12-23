import { describe, expect, it } from 'vitest';
import type { RegistrationBindingRead } from './registration-binding-contract';
import { RegistrationDeviceGroups, type RegistrationDeviceCard, type RegistrationDeviceScope } from './registration-device-groups';

const cloud = 'device_11111111-1111-4111-8111-111111111111';
const other = 'device_22222222-2222-4222-8222-222222222222';
const ble = 'ble_AgICAgICAgICAgICAgICAg';
const scope: RegistrationDeviceScope = {
  authority: 'https://gateway.example.test', accountId: 'owner', region: 'Development', sessionEpoch: 1,
};
const card = (id: string, cloudEnabled: boolean): RegistrationDeviceCard => ({
  id, cloudEnabled, tenantId: 'tenant', config: { mode: 'bbp2', isShared: false },
});
const cloudCard = card(cloud, true), bleCard = card(ble, false), otherCard = card(other, true);

type DeviceBinding = NonNullable<RegistrationBindingRead['binding']>;

function binding(logicalDeviceId: string, overrides: Partial<DeviceBinding> = {}): RegistrationBindingRead {
  return {
    contract: 'access-registration-binding-read-v1',
    logicalDeviceId,
    observedAtUtc: '2026-11-24T12:00:00Z',
    state: 'committed-current',
    binding: {
      rootBindingId: 'AQEBAQEBAQEBAQEBAQEBAQ',
      bindingRevision: 1,
      materialOwnerLogicalDeviceId: ble,
      sourceLogicalDeviceId: ble,
      targetLogicalDeviceId: cloud,
      sourceProduct: 'ble_direct',
      targetProduct: 'cloud',
      accessEpoch: 1,
      adminCredentialVersion: 1,
      cloudCredentialVersion: 1,
      proofKind: 'app-verified-installation-service-reconciled-v1',
      ...overrides,
    },
  };
}

function directory(cards: readonly RegistrationDeviceCard[] = [cloudCard, bleCard]) {
  const groups = new RegistrationDeviceGroups();
  groups.syncInventory(cards, scope);
  return groups;
}

function accept(groups: RegistrationDeviceGroups, id: string, overrides?: Partial<DeviceBinding>,
  context = scope): boolean {
  return groups.accept(binding(id, overrides), groups.beginRead(id, context), context);
}

describe('RegistrationDeviceGroups', () => {
  const cloudSource: Partial<DeviceBinding> = {
    materialOwnerLogicalDeviceId: cloud, sourceLogicalDeviceId: cloud, targetLogicalDeviceId: ble,
    sourceProduct: 'cloud', targetProduct: 'ble_direct', cloudCredentialVersion: 2,
  };

  it('row20 Cloud-to-BLE derives card roles from products rather than source/target position', () => {
    const groups = directory([cloudCard, bleCard, otherCard]);
    const raw = [ble, other, cloud];
    expect(accept(groups, cloud, cloudSource)).toBe(false);
    expect(groups.project(raw, scope)).toEqual(raw);
    expect(accept(groups, ble, cloudSource)).toBe(true);
    expect(groups.project(raw, scope)).toEqual([other, cloud]);
    expect(groups.members(ble, scope)).toEqual([cloud, ble]);
    expect(groups.project([ble], scope)).toEqual([ble]);
  });

  it('row20 Cloud-to-BLE retains root/generation/tenant/scope checks and late read retirement', () => {
    for (const mismatch of [{ rootBindingId: 'BwcHBwcHBwcHBwcHBwcHBw' }, { bindingRevision: 2 },
      { accessEpoch: 2 }, { adminCredentialVersion: 2 }, { cloudCredentialVersion: 3 },
      { materialOwnerLogicalDeviceId: ble }]) {
      const groups = directory();
      accept(groups, cloud, cloudSource);
      expect(accept(groups, ble, { ...cloudSource, ...mismatch })).toBe(false);
      expect(groups.project([cloud, ble], scope)).toEqual([cloud, ble]);
    }
    const differentTenant = directory([cloudCard, { ...bleCard, tenantId: 'other-tenant' }]);
    accept(differentTenant, cloud, cloudSource);
    expect(accept(differentTenant, ble, cloudSource)).toBe(false);
    for (const replacement of [{ ...scope, authority: 'https://other.example.test' },
      { ...scope, accountId: 'other' }, { ...scope, region: 'Global' }, { ...scope, sessionEpoch: 2 }]) {
      const groups = directory();
      accept(groups, cloud, cloudSource); accept(groups, ble, cloudSource);
      const late = groups.beginRead(ble, scope);
      groups.syncInventory([cloudCard, bleCard], replacement);
      expect(groups.accept(binding(ble, cloudSource), late, replacement)).toBe(false);
      expect(groups.project([cloud, ble], replacement)).toEqual([cloud, ble]);
    }
  });

  it('projects a proven pair to its actual Cloud card only when both cards are visible', () => {
    const groups = directory([cloudCard, bleCard, otherCard]);
    const raw = [ble, other, cloud];
    const untrustedHints = { name: 'same-name', mac: 'AA:BB:CC:DD:EE:FF', deviceInstanceId: 'same-broadcast-instance' };
    groups.syncInventory([{ ...cloudCard, ...untrustedHints }, { ...bleCard, ...untrustedHints }, otherCard], scope);
    expect(groups.project(raw, scope)).toEqual(raw);
    expect(accept(groups, cloud)).toBe(false);
    expect(groups.project(raw, scope)).toEqual(raw);
    expect(accept(groups, ble)).toBe(true);
    expect(groups.project(raw, scope)).toEqual([other, cloud]);
    expect(groups.project([ble, other], scope)).toEqual([ble, other]);
    expect(groups.project([cloud], scope)).toEqual([cloud]);
    expect(groups.members(ble, scope)).toEqual([cloud, ble]);
    expect(groups.members(cloud, scope)).toEqual([cloud, ble]);
    expect(groups.members(other, scope)).toEqual([other]);
    expect(raw).toEqual([ble, other, cloud]);
  });

  it('requires the same root, both declared card IDs and exact credential generations', () => {
    for (const mismatch of [
      { rootBindingId: 'BwcHBwcHBwcHBwcHBwcHBw' },
      { targetLogicalDeviceId: other },
      { accessEpoch: 2 },
      { adminCredentialVersion: 2 },
    ]) {
      const groups = directory();
      accept(groups, cloud);
      expect(accept(groups, ble, mismatch)).toBe(false);
      expect(groups.project([ble, cloud], scope)).toEqual([ble, cloud]);
      expect(groups.members(ble, scope)).toEqual([ble]);
    }
  });

  it('requires separately owned, eligible cards in the same nonempty tenant', () => {
    for (const ineligible of [
      { ...bleCard, tenantId: 'different' },
      { ...bleCard, tenantId: '' },
      { ...bleCard, gatewayRouted: true },
      { ...bleCard, config: { ...bleCard.config, isShared: true } },
      { ...bleCard, config: { ...bleCard.config, isPreview: true } },
      { ...bleCard, config: { ...bleCard.config, disabled: true } },
    ]) {
      const groups = directory([cloudCard, ineligible]);
      accept(groups, cloud);
      expect(accept(groups, ble)).toBe(false);
      expect(groups.members(ble, scope)).toEqual([ble]);
    }
  });

  it('requires a committed snapshot for each card and a nonambiguous BLE-owned binding', () => {
    const groups = directory([cloudCard, bleCard, otherCard]);
    accept(groups, cloud);
    const unbound: RegistrationBindingRead = { ...binding(ble), state: 'unbound', binding: null };
    expect(groups.accept(unbound, groups.beginRead(ble, scope), scope)).toBe(false);
    expect(accept(groups, ble, { materialOwnerLogicalDeviceId: cloud })).toBe(false);
    expect(accept(groups, ble)).toBe(true);
    expect(groups.accept(unbound, groups.beginRead(ble, scope), scope)).toBe(true);
    expect(groups.members(ble, scope)).toEqual([ble]);
    expect(accept(groups, ble)).toBe(true);
    expect(accept(groups, other, { targetLogicalDeviceId: other })).toBe(true);
    expect(groups.project([cloud, ble, other], scope)).toEqual([cloud, ble, other]);
  });

  it('retires older bindings when a higher revision appears and never reassembles the old pair', () => {
    const groups = directory();
    accept(groups, cloud);
    accept(groups, ble);
    expect(accept(groups, cloud, { bindingRevision: 2 })).toBe(true);
    expect(accept(groups, ble)).toBe(false);
    expect(groups.members(ble, scope)).toEqual([ble]);
    expect(accept(groups, ble, { bindingRevision: 2 })).toBe(true);

    expect(groups.invalidate(cloud)).toBe(true);
    expect(accept(groups, cloud)).toBe(false);
    expect(accept(groups, ble)).toBe(false);
    expect(groups.project([cloud, ble], scope)).toEqual([cloud, ble]);
  });

  it('retires the whole known root and its in-flight reads but isolates unknown failures', () => {
    const groups = directory([cloudCard, bleCard, otherCard]);
    const pendingCloud = groups.beginRead(cloud, scope);
    const pendingBle = groups.beginRead(ble, scope);
    const unregistered = groups.beginRead(other, scope);
    expect(groups.rejectRead(unregistered, scope)).toBe(false);
    expect(groups.invalidate(other)).toBe(false);
    expect(groups.accept(binding(cloud), pendingCloud, scope)).toBe(false);
    expect(groups.accept(binding(ble), pendingBle, scope)).toBe(true);

    const lateCloud = groups.beginRead(cloud, scope);
    const lateUnknown = groups.beginRead(other, scope);
    expect(groups.invalidate(ble)).toBe(true);
    expect(groups.accept(binding(cloud), lateCloud, scope)).toBe(false);
    expect(groups.accept(binding(other), lateUnknown, scope)).toBe(false);
    expect(accept(groups, ble)).toBe(false);
    expect(groups.members(ble, scope)).toEqual([ble]);
  });

  it('rejects inventory ABA and superseded failures while retaining another unchanged card proof', () => {
    const groups = directory();
    accept(groups, cloud);
    accept(groups, ble);
    const removed = groups.beginRead(ble, scope);
    groups.syncInventory([cloudCard], scope);
    groups.syncInventory([cloudCard, bleCard], scope);
    expect(groups.accept(binding(ble), removed, scope)).toBe(false);
    expect(groups.members(ble, scope)).toEqual([ble]);
    const superseded = groups.beginRead(ble, scope);
    expect(accept(groups, ble)).toBe(true);
    expect(groups.rejectRead(superseded, scope)).toBe(false);
    expect(groups.rejectRead(groups.beginRead(ble, scope), scope)).toBe(true);
    expect(groups.members(ble, scope)).toEqual([ble]);
  });

  it('discards account, region and session replacements while keeping independent cards', () => {
    const standalone = { ...otherCard, tenantId: undefined };
    const cards = [cloudCard, bleCard, standalone];
    const groups = directory(cards);
    accept(groups, cloud);
    accept(groups, ble);
    const suspended = groups.beginRead(ble, scope);
    groups.cancelReads();
    expect(groups.accept(binding(ble), suspended, scope)).toBe(false);
    for (const replacement of [
      { ...scope, authority: 'https://other.example.test' },
      { ...scope, accountId: 'other-owner' },
      { ...scope, region: 'CN' },
      { ...scope, sessionEpoch: scope.sessionEpoch + 1 },
    ]) {
      const late = groups.beginRead(ble, scope);
      groups.syncInventory(cards, replacement);
      expect(groups.accept(binding(ble), late, replacement)).toBe(false);
      expect(groups.project([ble, cloud], replacement)).toEqual([ble, cloud]);
      expect(groups.members(other, replacement)).toEqual([other]);
      groups.syncInventory(cards, scope);
    }
    expect(groups.project([ble, cloud])).toEqual([ble, cloud]);
  });
});
