import { BehaviorSubject, Subject } from 'rxjs';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DeviceV2EndpointAccess,
  DeviceV2EndpointKind,
  DeviceV2ValueType,
} from '../protocol/device-v2';
import { DeviceV2ManifestCache } from './device-v2-manifest-cache.service';
import { API } from '../../configs/api.config';

function account(uuid?: string) {
  return {
    auth: uuid ? { uuid } : null,
    sessionEpoch: 1, user: { id: 'owner' },
    authDataChanged: new Subject<void>(),
    deviceDataLoader: new BehaviorSubject(true),
    getDevice: vi.fn((_id: string): any => ({ config: { mode: 'bbp2' }, data: {} })),
  };
}

const schema = {
  revision: 1, fingerprint: 'ab'.repeat(32),
  fields: [{ id: 1, key: 'level', kind: 0, type: 2, access: 3, constraints: { minimum: 1, maximum: 100 } }],
};

describe('DeviceV2ManifestCache', () => {
  beforeEach(() => localStorage.clear());

  it('restores just an owner display from the matching schema and drops it on denial or capability changes', () => {
    const layout = { schemaVersion: 1, columns: 8, revision: 7, manifestFingerprint: schema.fingerprint, style: 'natural',
      widgets: [{ widgetId: 'sensor', type: 'value', variant: 'number', endpointKey: 'level', title: '室温',
        grid: { x: 0, y: 0, width: 2, height: 2 }, options: { decimals: 0 } }] } as const;
    const source = account('owner');
    const cache = new DeviceV2ManifestCache(source as any);
    cache.save('device', schema);
    const original = cache.scope('device')!;
    cache.setOwnerDisplay('device', original, 1, structuredClone(layout) as any);
    const cold = new DeviceV2ManifestCache(source as any);
    expect(cold.load('device')).toEqual(schema);
    const grant = cold.scope('device')!;
    expect(cold.ownerDisplay('device', grant, 1, schema.fingerprint)).toEqual(layout);
    expect(cold.ownerDisplay('device', original, 1, schema.fingerprint)).toBeUndefined();
    expect(cold.ownerDisplay('device', grant, 2, schema.fingerprint)).toBeUndefined();
    expect(cold.ownerDisplay('device', grant, 1, 'cc'.repeat(32))).toBeUndefined();
    const copy = cold.ownerDisplay('device', grant, 1, schema.fingerprint)!;
    copy.widgets[0].title = 'Other';
    expect(cold.ownerDisplay('device', grant, 1, schema.fingerprint)).toEqual(layout);
    cold.forgetOwnerDisplay('device');
    expect(cold.load('device')).toEqual(schema);
    expect(cold.ownerDisplay('device', grant, 1, schema.fingerprint)).toBeUndefined();
    cold.setOwnerDisplay('device', grant, 1, copy);
    cold.save('device', { ...schema, fingerprint: 'dd'.repeat(32), revision: 2 });
    expect(cold.ownerDisplay('device', grant, 2, 'dd'.repeat(32))).toBeUndefined();
    cold.deny('device');
    expect(localStorage.length).toBe(0);
  });

  it('persists only account-scoped, structurally valid capabilities', () => {
    const manifest = {
      revision: 1,
      fingerprint: 'ab'.repeat(32),
      fields: [{
        id: 1,
        key: 'power',
        kind: DeviceV2EndpointKind.Property,
        type: DeviceV2ValueType.Boolean,
        access: DeviceV2EndpointAccess.Read | DeviceV2EndpointAccess.Write,
      }],
    };
    const owner = new DeviceV2ManifestCache(account('owner') as any);
    owner.save('device-one', manifest);
    expect(owner.load('device-one')).toEqual(manifest);
    const authority = API.BASE_URL;
    try {
      Object.assign(API, { BASE_URL: 'https://another.example' });
      expect(owner.load('device-one')).toBeUndefined();
    } finally { Object.assign(API, { BASE_URL: authority }); }

    const another = new DeviceV2ManifestCache(account('another') as any);
    expect(another.load('device-one')).toBeUndefined();

    owner.save('device-bad', { ...manifest, fingerprint: 'bad' });
    expect(owner.load('device-bad')).toBeUndefined();

    localStorage.setItem('blinker-v2-manifest:owner:old', JSON.stringify({ version: 1, logicalDeviceId: 'old', manifest }));
    expect(owner.load('old')).toBeUndefined();
    const loggedOut = new DeviceV2ManifestCache(account() as any);
    expect(loggedOut.load('device-one')).toBeUndefined();
  });

  it('restores only the documented schema and rejects untrusted constraints or endpoint flags', () => {
    const source = account('owner');
    const cache = new DeviceV2ManifestCache(source as any);
    cache.save('device', { ...schema, accessToken: 'secret', fields: [{
      ...schema.fields[0], value: 'secret', constraints: { ...schema.fields[0].constraints, extra: 'secret' },
    }] } as any);
    expect(localStorage.getItem(localStorage.key(0)!)).not.toContain('secret');
    const restored = new DeviceV2ManifestCache(source as any);
    expect(restored.load('device')).toEqual(schema);
    expect(restored.load('other')).toBeUndefined();
    for (const patch of [{ type: 'Boolean' }, { access: 0 }, { id: 2 },
      { constraints: { enumValues: [42] } }, { constraints: { step: -1 } }]) {
      expect(restored.valid({ ...schema, fields: [{ ...schema.fields[0], ...patch }] } as any)).toBe(false);
    }
  });

  it('keeps isolated in-memory copies when storage is full and coalesces repeated state ticks', () => {
    const cache = new DeviceV2ManifestCache(account('owner') as any);
    const changes = vi.fn();
    cache.changes$.subscribe(changes);
    const write = vi.spyOn(localStorage, 'setItem').mockImplementation(() => { throw new Error('quota'); });
    try {
      cache.save('device', schema);
      cache.save('device', schema);
      cache.load('device')!.fields[0].constraints!.maximum = 999;
      expect(cache.load('device')).toEqual(schema);
      expect(write).toHaveBeenCalledOnce();
      expect(changes).toHaveBeenCalledOnce();
    } finally { write.mockRestore(); }
  });

  it('retires removed and disabled devices, sharing changes, logout and same-account re-login', () => {
    const source = account('owner');
    const cache = new DeviceV2ManifestCache(source as any);
    const before = cache.scope('device')!;
    cache.save('device', schema);
    source.getDevice.mockReturnValue(undefined);
    source.deviceDataLoader.next(true);
    expect(cache.load('device')).toBeUndefined();
    expect(localStorage.length).toBe(0);
    source.getDevice.mockReturnValue({config: { disabled: true }});
    expect(cache.canDisplay('device')).toBe(false);
    const shared = {config: {isShared: true}, data: { shareId: 'grant', accessRole: 'operator' }};
    source.getDevice.mockReturnValue(shared);
    expect(cache.scope('device')).not.toBe(before);
    cache.saveVerifiedResponse('device', schema, before);
    expect(cache.load('device')).toBeUndefined();
    cache.save('device', schema);
    expect(cache.load('device')).toEqual(schema);
    expect(localStorage.length).toBe(0);
    shared.data.accessRole = 'viewer';
    source.deviceDataLoader.next(true);
    expect(cache.load('device')).toBeUndefined();
    cache.save('device', schema);
    source.auth = null;
    source.authDataChanged.next();
    source.auth = { uuid: 'owner' };
    ++source.sessionEpoch;
    source.authDataChanged.next();
    expect(cache.load('device')).toBeUndefined();
  });
});
