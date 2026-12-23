import { isDeepStrictEqual } from 'node:util';

// Called only by the intercepted WebView flow. All state is per run, in memory.
export function createMigrationFixture({ device, panel, manifest, fixtures }) {
  const imports = '/api/v2/account/legacy-imports';
  const devices = '/api/v2/devices';
  const targetId = 'device_00000000-0000-4000-8000-000000000016';
  const targetPath = devices + '/' + targetId;
  const authorization = 'fixture-migration-preview';
  const stats = { preview: 0, sync: 0, create: 0, reveal: 0 };
  const source = { sourceCollection: 'diy_devices', sourceId: '000000000000000000000001' };
  const first = {
    ...source, logicalDeviceId: null,
    snapshot: {
      displayName: '测试温室', deviceName: 'fixture-greenhouse', deviceType: 'diy', disabled: false, issues: [],
      layout: { format: 'layouter', data: { version: '2.0.0', config: {}, dashboard: [
        { type: 'tex', key: 'temperature', x: 0, y: 0, w: 4, h: 2, t0: '旧版温度', tex: '旧版温度', size: 14, bg: 2 },
      ] } },
    },
  };
  const second = {
    sourceCollection: 'devices', sourceId: '000000000000000000000002', logicalDeviceId: null,
    snapshot: { displayName: '测试花园', deviceName: 'fixture-garden', deviceType: 'diy',
      disabled: false, issues: [], layout: { format: 'none' } },
  };
  const target = { ...device, name: first.snapshot.displayName, logicalDeviceId: targetId,
    deviceType: 'diy', locator: 'A'.repeat(22), credentialVersion: 1 };
  const owner = fixtures.get('/api/v1/auth/me');
  fixtures.set('/api/v2/shares/summary', { ownedSharedDeviceCount: 0 });
  if (owner) fixtures.set('/api/v1/auth/me', { ...owner, entitlements: { ...owner.entitlements, 'iot.devices': 3 } });

  // A list entry advertises the layout, but only a detail read supplies its dashboard.
  function publish(records) {
    const items = records.map(record => {
      fixtures.set(imports + '/' + record.sourceCollection + '/' + record.sourceId, record);
      const { snapshot } = record;
      return { ...record, snapshot: { ...snapshot, layout: { format: snapshot.layout.format } } };
    });
    fixtures.set(imports, { items, nextCursor: null });
  }

  function handle({ name, method, request, ok, deny, url }) {
    // The flow's normal GET handler serves the published records and logs each read.
    if (method !== 'POST') return undefined;
    function matches(expected) {
      if (url?.search) return false;
      try { return isDeepStrictEqual(JSON.parse(request.postData()), expected); }
      catch { return false; }
    }
    if (name === imports + '/preview') {
      if (stats.preview || !matches({ phone: '10000000000', password: 'fixture-only' })) return deny();
      stats.preview++;
      return ok({ authorization, items: [first, second], issues: [], nextPage: null,
        previewComplete: true, total: 2, expiresAt: Date.now() + 300000 });
    }
    if (name === imports + '/sync') {
      if (!stats.preview || stats.sync || !matches({ authorization, offset: 0 })) return deny();
      stats.sync++;
      const records = [first, second];
      publish(records);
      return ok({ results: records.map(record => ({
        sourceCollection: record.sourceCollection, sourceId: record.sourceId, record,
      })), nextOffset: null, expiresAt: Date.now() + 300000,
      summary: { total: 2, processed: 2, saved: 2, failed: 0, incomplete: 0, complete: true } });
    }
    if (name === devices) {
      if (!stats.sync || stats.create || !matches({ name: target.name, deviceType: 'diy', legacySource: source })) return deny();
      stats.create++;
      publish([{ ...first, logicalDeviceId: targetId }, second]);
      fixtures.set(devices, { devices: [device, target] });
      fixtures.set(targetPath + '/console', { ...panel, logicalDeviceId: targetId, name: target.name, deviceType: 'diy' });
      fixtures.set(targetPath + '/manifest', { ...manifest, logicalDeviceId: targetId });
      fixtures.set(targetPath + '/ui-config', { revision: 0 });
      return ok({ device: target, replayed: false });
    }
    if (name === targetPath + '/device-key:reveal') {
      if (!stats.create || stats.reveal || !matches({})) return deny();
      stats.reveal++;
      // Synthetic all-zero sample only, never added to inventory, stats or detail.
      return ok({ logicalDeviceId: targetId, locator: target.locator,
        credentialVersion: target.credentialVersion, deviceKey: 'A'.repeat(43) });
    }
    return undefined;
  }
  return { handle, stats, first, second, targetId };
}
