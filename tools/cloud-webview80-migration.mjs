import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';

// Called only by the intercepted WebView flow. All state is per run, in memory.
export function createMigrationFixture({ device, panel, manifest, fixtures, pendingFirst = false }) {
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
      // A freshly issued key has neither a previous connection nor a manifest.
      // Place it first in the response, before an offline but previously connected board.
      fixtures.set(devices, { devices: pendingFirst ? [
        { ...target, cloudReachable: false, cloudLastSeenAt: null, manifestRevision: null,
          manifestFingerprint: null, manifestUpdatedAt: null },
        { ...device, cloudReachable: false, cloudLastSeenAt: 100 },
      ] : [device, target] });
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
  return { handle, stats, first, second, targetId, exercisePasteGuards };
}

// The normal migration flow has restored its saved fixture and is now editing
// a single unsaved caption. Leave that caption ready for the background round trip.
async function exercisePasteGuards({ page, result, tap, waitVisible, waitText, detail, oldBoard, inline, draft }) {
  const source = inline + ' .paste-source';
  const alert = inline + ' .paste-warning[role=alert]';
  const confirm = inline + ' .confirm-paste';
  const saved = () => page.evaluate(() => Object.keys(localStorage)
    .filter(key => key.startsWith('blinker:original-layout:1:')).sort().map(key => localStorage.getItem(key)));
  const before = await saved();
  assert.equal(before.length, 1);
  const unchanged = async () => assert.ok(isDeepStrictEqual(await saved(), before), 'The saved layout changed during preview');
  async function fill(selector, value) {
    await waitVisible(selector);
    await page.$eval(selector, (field, value) => {
      field.value = value;
      field.dispatchEvent(new Event('input', { bubbles: true }));
    }, value);
    assert.equal(await page.$eval(selector, field => field.value), value);
  }
  const duplicates = [
    '{¨dashboard¨|{¨type¨¨tex¨¨key¨´a´}÷ß0|÷}',
    '{¨dashboard¨|¦¨type¨¨key¨ß2‡¨tex¨´a´´b´—÷}',
    '{"dashboard":[{"type":"tex","key":"a"}],"dashboard":[]}',
    '{"dashboard":[{"type":"tex","key":"a","ke\\u0079":"b"}]}',
  ];
  for (const [index, text] of duplicates.entries()) {
    result.step = 'reject duplicate layout field ' + (index + 1);
    await fill(source, text);
    await page.waitForFunction(s => !document.querySelector(s), {}, alert);
    await tap(inline + ' .parse-paste');
    await waitText(alert, '无法解析');
    assert.equal(await page.$(confirm), null);
    assert.equal(await page.$eval(source, field => field.value), text);
    await waitText(oldBoard, '当前温度');
    await unchanged();
  }
  result.rejectedDuplicateFields = duplicates.length;

  for (const empty of [true, false]) {
    const text = empty ? '{¨dashboard¨|÷}' : draft.replace('当前温度', '核对温度');
    result.step = 'confirm the ' + (empty ? 'empty' : 'single-caption') + ' ZIPSON draft';
    await fill(source, text);
    await tap(inline + ' .parse-paste');
    await tap(confirm);
    if (empty) {
      await waitText(detail + ' .device-box', '这里还没有组件');
    } else {
      // Distinguish cancellation from re-applying the retained source.
      await waitText(oldBoard, '核对温度');
      await tap(oldBoard + ' .original-handle');
      await fill(detail + ' .properties input[name=title]', '当前温度');
      await tap(detail + ' .properties .apply-widget');
      await waitText(oldBoard, '当前温度');
    }
    await unchanged();
    // Deliberately do not dispatch input again. The candidate alone must block Save.
    result.step = 'review reopened ' + (empty ? 'empty' : 'single-caption') + ' ZIPSON before saving';
    assert.equal(await page.$eval(source, field => field.value), text);
    await tap(inline + ' .parse-paste');
    await waitText(confirm, empty ? '确认清空' : '确认替换');
    if (!empty) await waitText(inline + ' .paste-canvas app-original-board', '核对温度');
    await tap(inline + ' > details > summary');
    await tap(detail + ' .save-layout');
    await waitText(alert, '尚未保存');
    await waitVisible(confirm);
    await unchanged();
    await tap(inline + ' .cancel-paste');
    await page.waitForFunction(s => !document.querySelector(s + ' .confirm-paste, ' + s + ' .discard-paste'), {}, inline);
    assert.equal(await page.$eval(source, field => field.value), text);
    if (empty) assert.equal(await page.$(oldBoard), null);
    else await waitText(oldBoard, '当前温度');
    await unchanged();
  }
  result.reopenedPasteGuard = { empty: true, editedCaption: true, cancelledWithoutSaving: true };
}

// Only the sample identities and the unrelated home card live in the browser.
// Migration, device creation, association, the offline device row and UI config
// come from the gateway. No synthetic manifest or populated console is added.
export async function startMigrationGateway({ migration, device, result }) {
  const { startGateway } = await import('./cloud-webview80-gateway.mjs');
  const { initial, send, close } = await startGateway('migration');
  if (!initial.ready) {
    await close();
    throw new Error('Migration fixture unavailable');
  }
  const stats = migration.stats;
  const calls = result.migrationCalls = [];
  const root = '/api/v2/';
  const imports = 'account/legacy-imports';
  const api = async (request, headers) => {
    const url = new URL(request.url());
    if (!url.pathname.startsWith(root)) return false;
    const name = url.pathname.slice(root.length);
    const method = request.method();
    const isSource = name === imports || name.startsWith(imports + '/');
    const entry = 'devices/' + migration.targetId;
    const isDevice = name === 'devices' || name === entry || name.startsWith(entry + '/');
    if (!isSource && !isDevice) return false;
    const op = new Map([
      ['POST ' + imports + '/preview', 'preview'], ['POST ' + imports + '/sync', 'sync'],
      ['POST devices', 'create'], ['POST ' + entry + '/device-key:reveal', 'reveal'],
    ]).get(method + ' ' + name);
    const body = request.postData();
    const call = { op: op || (name === imports ? 'imports' : isSource ? 'detail'
      : name === 'devices' ? 'devices' : name.slice(entry.length) || 'device'), method };
    calls.push(call);
    if (op) stats[op]++;
    const response = await send({ path: name + url.search, method,
      idempotency: request.headers()['idempotency-key'], body: body ? JSON.parse(body) : null });
    call.status = response.status;
    if (response.status >= 400 && /^[A-Z0-9_]{1,65}$/.test(response.envelope?.errorCode)) call.error = response.envelope.errorCode;
    const data = response.envelope.data;
    if (op === 'create' && data?.device?.logicalDeviceId) migration.targetId = data.device.logicalDeviceId;
    if (name === 'devices' && method === 'GET' && Array.isArray(data?.devices)) {
      call.enrolled = data.devices.length;
      data.devices.unshift(device);
    }
    await request.respond({ status: response.status, headers, body: JSON.stringify(response.envelope) });
    return true;
  };
  return { api, close, async verify() {
    const last = await send({ finish: true });
    if (!last.verified || await close() !== 0) throw new Error('Failed to confirm the saved migration');
    result.migrationReopened = true;
  } };
}
