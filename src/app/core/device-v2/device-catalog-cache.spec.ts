import { deviceV2AccountCacheScope, deviceV2AccountStoragePrefix } from './account-scope';
import { catalogOwnerImages, DeviceCatalogItem, loadDeviceCatalog, rememberCatalogImage,
  removeDeviceCatalog, saveDeviceCatalog } from './device-catalog-cache';

const scope = { authority: 'https://gateway-a.example', accountId: 'user-a' };
const entry = (): DeviceCatalogItem => ({ device: { logicalDeviceId: 'ble_one', name: 'Sensor',
  deviceType: 'ble', cloudEnabled: true }, state: 'active', shared: false, access: null });
const cacheKey = () => deviceV2AccountStoragePrefix('blinker-v2-catalog:', scope) + 'inventory';
const manifestKey = (id: string, owner = scope) =>
  deviceV2AccountStoragePrefix('blinker-v2-manifest:', owner) + encodeURIComponent(id);
beforeEach(() => localStorage.clear());

describe('non-authorizing owner icon history', () => {
  const image = 'development-boards/ai-vox.webp';
  const id = entry().device.logicalDeviceId;
  const lookup = (row = entry(), account = scope) => catalogOwnerImages(account, [row]).get(id);

  it('leaves only a scoped icon after logout and never rebuilds rows from it', () => {
    saveDeviceCatalog(scope, [entry()]);
    rememberCatalogImage(scope, id, 'ble', image);
    localStorage.setItem(manifestKey(id), 'old');
    removeDeviceCatalog(scope, true);
    expect(loadDeviceCatalog(scope)).toBeUndefined();
    expect(localStorage.getItem(manifestKey(id))).toBeNull();
    expect(JSON.parse(localStorage.getItem(cacheKey())!)).toEqual({
      version: 1, ...scope, region: 'China', images: [{ id, type: 'ble', image }],
    });
    expect(lookup()).toBe(image);
    expect(lookup(entry(), { ...scope, accountId: 'other' })).toBeUndefined();
    expect(lookup(entry(), { ...scope, authority: 'https://other.example' })).toBeUndefined();
    expect(lookup({ ...entry(), shared: true, access: { shareId: 's', role: 'viewer' } })).toBeUndefined();
    expect(lookup({ ...entry(), state: 'disabled' })).toBeUndefined();
    expect(lookup({ ...entry(), device: { ...entry().device, deviceType: 'other' } })).toBeUndefined();
    localStorage.setItem('service-region', 'Global');
    expect(lookup()).toBeUndefined();
  });

  it('accepts old v1 rows but not unscoped images, and prunes on complete replacement only', () => {
    localStorage.setItem(cacheKey(), JSON.stringify({ version: 1, ...scope, entries: [entry()],
      images: [{ id, type: 'ble', image }] }));
    expect(loadDeviceCatalog(scope)).toEqual([entry()]);
    expect(lookup()).toBeUndefined();
    rememberCatalogImage(scope, id, 'ble', image);
    expect(lookup()).toBe(image);
    saveDeviceCatalog(scope, [], 'partial');
    expect(lookup()).toBe(image);
    saveDeviceCatalog(scope, []);
    rememberCatalogImage(scope, id, 'ble', image);
    expect(lookup()).toBeUndefined();
    expect(loadDeviceCatalog(scope)).toEqual([]);
  });

  it.each(['https://example.invalid/a.webp', 'home-living/a.webp?key=value', '../a.webp',
    'home-living/%2fsecret.webp', 'other/a.webp', 'home-living/../a.webp', 'data:image/png,abc'])
  ('rejects non-gallery paths at write and read: %s', invalid => {
    saveDeviceCatalog(scope, [entry()]);
    rememberCatalogImage(scope, id, 'ble', invalid);
    expect(localStorage.getItem(cacheKey())).not.toContain(invalid);
    localStorage.setItem(cacheKey(), JSON.stringify({ version: 1, ...scope, region: 'China',
      entries: [entry()], images: [{ id, type: 'ble', image: invalid }] }));
    expect(lookup()).toBeUndefined();
  });
});

describe('minimal device catalog', () => {
  it('persists only validated display metadata in the same authority/account/device directory', () => {
    const item = entry();
    item.device.displayMetadata = { logicalDeviceId: item.device.logicalDeviceId, revision: 1,
      name: item.device.name, capabilities: [{ key: 'power', kind: 0, type: 0, displayName: '电源' }] };
    saveDeviceCatalog(scope, [item]);
    expect(loadDeviceCatalog(scope)).toEqual([item]);
    expect(loadDeviceCatalog({ ...scope, accountId: 'other' })).toBeUndefined();
    saveDeviceCatalog(scope, [{ ...item, device: { ...item.device, displayMetadata: { ...item.device.displayMetadata,
      logicalDeviceId: 'other' } } }]);
    expect(loadDeviceCatalog(scope)).toBeUndefined();
  });
  it.each([true, false, undefined])('retains the nonsecret routing hint %s without inventing an absent hint', gatewayRouted => {
    const item = entry();
    if (gatewayRouted !== undefined) item.device.gatewayRouted = gatewayRouted;
    saveDeviceCatalog(scope, [item]);
    expect(loadDeviceCatalog(scope)).toEqual([item]);
  });
  it.each([null, 'false', 0, {}])('rejects an invalid routing hint %j', gatewayRouted => {
    saveDeviceCatalog(scope, [entry()]);
    saveDeviceCatalog(scope, [{ ...entry(), device: { ...entry().device, gatewayRouted } } as any]);
    expect(loadDeviceCatalog(scope)).toBeUndefined();
  });
  it('projects only nonsecret directory metadata, with no session, presence or raw share ACL', () => {
    const item = entry();
    Object.assign(item.device, { deviceKey: 'secret-key', cloudReachable: true, state: { power: true },
      controllerSecret: 'secret-controller', manifestFingerprint: 'ab'.repeat(32) });
    item.shared = true;
    item.access = { shareId: 'share-1', role: 'viewer', commandEndpointKeys: ['power'], secret: 'raw' } as any;
    saveDeviceCatalog(scope, [item]);
    expect(loadDeviceCatalog(scope)).toEqual([{ ...entry(), shared: true, access: { shareId: 'share-1', role: 'viewer' } }]);
    expect(localStorage.getItem(cacheKey())).not.toMatch(/secret|cloudReachable|commandEndpointKeys|manifestFingerprint/);
  });
  it('isolates authorities/accounts and requires authenticated identity, not a profile', () => {
    saveDeviceCatalog(scope, [entry()]);
    expect(loadDeviceCatalog({ ...scope, authority: 'https://gateway-b.example' })).toBeUndefined();
    expect(loadDeviceCatalog({ ...scope, accountId: 'user-b' })).toBeUndefined();
    expect(deviceV2AccountCacheScope({ auth: null, user: { id: 'user-a' } } as any, scope.authority)).toBeUndefined();
    expect(deviceV2AccountCacheScope({ auth: { uuid: 'user-a' } }, scope.authority)).toEqual(scope);
  });
  it('replaces the complete snapshot, including an empty/revoked directory', () => {
    saveDeviceCatalog(scope, [entry()]);
    saveDeviceCatalog(scope, []);
    expect(loadDeviceCatalog(scope)).toEqual([]);
  });
  it('retires unopened owner manifests after removal, grant changes, disablement and a verified empty list', () => {
    const owner = (id: string) => ({ ...entry(), device: { ...entry().device, logicalDeviceId: id } });
    const ids = ['keep', 'drop/a:b', 'shared', 'disabled', 'deleted'];
    saveDeviceCatalog(scope, ids.map(owner));
    for (const id of ids) localStorage.setItem(manifestKey(id), 'cached-display');
    const other = manifestKey(ids[1], { ...scope, accountId: 'user-ab' });
    localStorage.setItem(other, 'different-account');
    saveDeviceCatalog(scope, [owner('keep'),
      { ...owner('shared'), shared: true, access: { shareId: 's', role: 'viewer' } },
      { ...owner('disabled'), state: 'disabled' }, { ...owner('deleted'), state: 'deleted' }]);
    expect(localStorage.getItem(manifestKey('keep'))).toBe('cached-display');
    for (const id of ids.slice(1)) expect(localStorage.getItem(manifestKey(id))).toBeNull();
    saveDeviceCatalog(scope, []);
    expect(localStorage.getItem(manifestKey('keep'))).toBeNull();
    expect(localStorage.getItem(other)).toBe('different-account');
  });
  it('keeps owner manifests on share-only reconciliation and an invalid owner snapshot', () => {
    const owner = entry();
    const share: DeviceCatalogItem = { ...entry(), device: { ...entry().device, logicalDeviceId: 'guest' },
      shared: true, access: { shareId: 's', role: 'viewer' } };
    saveDeviceCatalog(scope, [owner, share]);
    const name = manifestKey(owner.device.logicalDeviceId);
    localStorage.setItem(name, 'cached-display');
    saveDeviceCatalog(scope, [owner]);
    expect(localStorage.getItem(name)).toBe('cached-display');
    saveDeviceCatalog(scope, [{ ...share, access: null }]);
    expect(loadDeviceCatalog(scope)).toBeUndefined();
    expect(localStorage.getItem(name)).toBe('cached-display');
  });
  it('clears even orphan manifests on logout only for the exact account and authority', () => {
    saveDeviceCatalog(scope, [entry()]);
    const cleared = [cacheKey(), manifestKey('ble_one'), manifestKey('orphan/a:b'), manifestKey('orphan2')];
    const kept = [manifestKey('ble_one', { ...scope, accountId: 'user-ab' }),
      manifestKey('ble_one', { ...scope, authority: scope.authority + '/other' }),
      deviceV2AccountStoragePrefix('blinker-v2-other:', scope) + 'ble_one'];
    for (const name of [...cleared.slice(1), ...kept]) localStorage.setItem(name, 'display');
    removeDeviceCatalog(scope);
    for (const name of cleared) expect(localStorage.getItem(name)).toBeNull();
    for (const name of kept) expect(localStorage.getItem(name)).toBe('display');
  });
  it.each(['missing-cloud', 'missing-type', 'duplicate', 'bad-role', 'count', 'size'])('rejects %s without retaining the older snapshot', kind => {
    saveDeviceCatalog(scope, [entry()]);
    const items = [entry()];
    if (kind === 'missing-cloud') delete (items[0].device as any).cloudEnabled;
    if (kind === 'missing-type') items[0].device.deviceType = '';
    if (kind === 'duplicate') items.push(entry());
    if (kind === 'bad-role') { items[0].shared = true; items[0].access = { role: 'owner' } as any; }
    if (kind === 'count' || kind === 'size') {
      items.length = 0;
      for (let i = 0; i < (kind === 'count' ? 257 : 256); ++i) {
        items.push({ ...entry(), device: { ...entry().device, logicalDeviceId: `device_${i}`, name: '蜗'.repeat(128) } });
      }
    }
    saveDeviceCatalog(scope, items);
    expect(loadDeviceCatalog(scope)).toBeUndefined();
  });
  it.each(['null', '{', JSON.stringify({ version: 2 }), ' '.repeat(128 * 1024 + 1)])('ignores corrupted/versioned/oversized storage', encoded => {
    localStorage.setItem(cacheKey(), encoded);
    expect(loadDeviceCatalog(scope)).toBeUndefined();
  });
  it('rejects a copied envelope and sanitizes extra fields when reading', () => {
    localStorage.setItem(cacheKey(), JSON.stringify({ version: 1, ...scope, accountId: 'user-b', entries: [entry()] }));
    expect(loadDeviceCatalog(scope)).toBeUndefined();
    localStorage.setItem(cacheKey(), JSON.stringify({ version: 1, ...scope,
      entries: [{ ...entry(), device: { ...entry().device, password: 'unexpected' } }] }));
    expect(loadDeviceCatalog(scope)).toEqual([entry()]);
  });
});
