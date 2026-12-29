// Offline smoke test for the unmodified cloud app in Chromium 80.
// --switch-motion mounts the bundle's second, isolated original board with synthetic State inputs.
// Usage: node tools/cloud-webview80-flow.mjs <managed build cache root> [relative browser directory] [--slow-start] [--switch-motion|--original-history|--original-series|--widget-inputs|--paired-directory|--paired-ble-first|--first-device|--sharing-preview|--sharing-existing|--sharing-accepted|--sharing-paste|--sharing-paste-legacy|--sharing-paste-console|--sharing-pair|--sharing-pair-leave|--feedback-refresh|--feedback-recovery|--feedback-recovery-small|--catalog-offline|--sharing|--sharing-revoked|--alarm-repeat|--ai-preview|--ai-large|--ai-apply|--alarm-retry|--alarm|--alarm-shortcut|--message-back|--alarm-scroll|--migration|--migration-gateway|--migration-blank|--migration-offline|--migration-blank-offline|--migration-background-offline]
// Blank profiles only, no existing sessions or real devices. The --sharing-pair,
// --sharing-pair-leave and --migration-gateway cases use a disposable loopback gateway.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const require = createRequire(import.meta.url);
const args = process.argv.slice(2);
// Use --theme-screens alone to refresh the built-in migration preview pictures.
const themeScreens = args.at(-1) === '--theme-screens';
if (themeScreens) {
  args.pop();
  assert.ok(args.every(arg => !arg.startsWith('--')));
}
const testSwitch = args.at(-1) === '--switch-motion';
if (args.includes('--switch-motion')) {
  assert.ok(testSwitch && args.slice(0, -1).every(arg => !arg.startsWith('--')), 'Use --switch-motion on its own');
  args.pop();
}
// Standalone owner-only, GET-only sharing fixture. Never combine it with the Rust pair.
const testSharePermissions = args.at(-1) === '--sharing-permissions';
if (args.includes('--sharing-permissions')) {
  assert.ok(testSharePermissions && args.slice(0, -1).every(arg => !arg.startsWith('--') || arg === '--slow-start'),
    'Use [--slow-start] --sharing-permissions as a standalone case');
  args.pop();
}
// --ai-preview covers both generations of the layout designer with fixture replies only.
const testInputs = args.at(-1) === '--widget-inputs';
if (testInputs) args.pop();
const bleFirst = args.at(-1) === '--paired-ble-first';
const testPair = bleFirst || args.at(-1) === '--paired-directory';
if (testPair) args.pop();
const testSeries = args.at(-1) === '--original-series';
const testHistory = testSeries || args.at(-1) === '--original-history';
const testFirst = testHistory || args.at(-1) === '--first-device';
const leavePair = args.at(-1) === '--sharing-pair-leave';
const browserPair = leavePair || args.at(-1) === '--sharing-pair';
if (browserPair) args.pop();
const testAccepted = args.at(-1) === '--sharing-accepted';
const testExisting = testAccepted || args.at(-1) === '--sharing-existing';
const legacyPaste = args.at(-1) === '--sharing-paste-legacy';
const testBookmark = args.at(-1) === '--sharing-bookmark';
const chatPaste = ['--sharing-chat', '--sharing-chat-console'].includes(args.at(-1));
const consolePaste = testBookmark || ['--sharing-paste-console', '--sharing-chat-console'].includes(args.at(-1));
const autoPaste = chatPaste || consolePaste || legacyPaste || args.at(-1) === '--sharing-paste';
const testPaste = autoPaste || testExisting || args.at(-1) === '--sharing-preview';
if (testFirst || testPaste) args.pop();
const manyWidgets = args.at(-1) === '--ai-large';
const applyModern = args.at(-1) === '--ai-apply';
if (process.argv.includes('--ai-apply')) {
  assert.ok(applyModern && process.argv.at(-1) === '--ai-apply'
    && process.argv.slice(2, -1).every(arg => !arg.startsWith('--')), 'Use --ai-apply as a standalone case');
}
const testAI = manyWidgets || applyModern || args.at(-1) === '--ai-preview';
if (testAI) args.pop();
// --startup-recovery injects a single 503 on a restored device directory.
const testStartupRecovery = args.at(-1) === '--startup-recovery';
if (testStartupRecovery) args.pop();
let startupReads;
const smallRecovery = args.at(-1) === '--feedback-recovery-small';
const testRecovery = smallRecovery || args.at(-1) === '--feedback-recovery';
const testRefresh = testRecovery || args.at(-1) === '--feedback-refresh';
if (testRefresh) args.pop();
let screenQueries = 0;
let finishRefresh;
const refreshGate = new Promise(resolve => { finishRefresh = resolve; });
const migrateBlank = ['--migration-blank', '--migration-blank-offline'].includes(args.at(-1));
const onlyBackground = args.at(-1) === '--migration-background-offline';
const migrationGateway = args.at(-1) === '--migration-gateway';
const reopenOffline = migrationGateway || onlyBackground || ['--migration-offline', '--migration-blank-offline'].includes(args.at(-1));
const testMigration = migrateBlank || reopenOffline || args.at(-1) === '--migration';
let offlineGateway = false;
let expireLinkedPicture = false;
let failedReceived = false;
const testCatalog = args.at(-1) === '--catalog-offline';
if (testCatalog) args.pop();
if (testMigration) args.pop();
const testRevokedExpiry = args.at(-1) === '--revoked-expiry';
if (testRevokedExpiry) args.pop();
const testMessageBack = args.at(-1) === '--message-back';
if (testMessageBack) args.pop();
const testAlarmScroll = args.at(-1) === '--alarm-scroll';
const testAlarmRepeat = args.at(-1) === '--alarm-repeat';
const testAlarmRetry = args.at(-1) === '--alarm-retry';
const testAlarmShortcut = args.at(-1) === '--alarm-shortcut';
const testAlarm = testAlarmShortcut || testAlarmScroll || testAlarmRetry || testAlarmRepeat || args.at(-1) === '--alarm';
let rejectAlarmSwitch = testAlarmRetry;
let inboxGate;
if (testAlarm) args.pop();
const testRevoked = args.at(-1) === '--sharing-revoked';
const withSharedCard = testRevoked || testCatalog;
const testSharing = testRevoked || args.at(-1) === '--sharing';
if (testSharing) args.pop();
// --code-validity runs --registration and a separate offline French email form.
const testCodeValidity = args.at(-1) === '--code-validity';
const testRegistration = testCodeValidity || args.at(-1) === '--registration';
if (testRegistration) args.pop();
let simulateAccepted = false;
const slowStart = args.at(-1) === '--slow-start';
if (slowStart) args.pop();
const [cacheArg, bundleArg = 'angular-out/browser'] = args;
let release;
const gate = new Promise(resolve => { release = resolve; });
const delayed = new Set();
const cache = path.resolve(cacheArg);
assert.match(cache, /^[A-Z]:\\blinker\\\.asl-build-[0-9a-f]{32}$/i);
const within = (root, child) => {
  const relative = path.relative(root, child);
  return relative.length > 0 && !path.isAbsolute(relative) && !relative.startsWith('..');
};
function checked(file) {
  assert.equal(fs.realpathSync.native(file).toLowerCase(), file.toLowerCase());
  return file;
}
checked(cache);
const bundle = checked(path.resolve(cache, bundleArg));
assert.ok(within(cache, bundle) && fs.statSync(checked(path.join(bundle, 'index.html'))).isFile());
const runtime = path.join(process.env.USERPROFILE, '.cache/codex-browser-runtimes/chromium-win64-722234');
const executablePath = checked(path.join(runtime, 'extracted/chrome-win/chrome.exe'));
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
assert.equal(digest(fs.readFileSync(executablePath)), 'a07b7ead16cbe747e552e8a367e6fb501b602f4b13ffd0c6a31457c150783105');
assert.equal(digest(fs.readFileSync(checked(path.join(path.dirname(executablePath), 'chrome.dll')))),
  'd7373b4fa1c237118d11f15e1013cd8e40a027324d196f78701f95f76dfe79a6');
const driver = path.join(runtime, 'driver/node_modules/puppeteer-core');
assert.equal(require(path.join(driver, 'package.json')).version, '2.1.1');
const puppeteer = require(driver);

const origin = 'http://localhost';
const gateway = 'https://iot.yiyu.pro';
const email = 'sensor-demo@example.invalid';
const guestEmail = 'guest@example.invalid';
const code = '010203';
const id = browserPair ? 'device_22222222-2222-4222-8222-222222222222' : 'device_00000000-0000-4000-8000-000000000015';
const name = browserPair ? 'Cloud Lab🌱' : '演示传感器';
// The text is the simulated H reading from WiFiAlarmQuickStart. This fixture
// exercises the production WebView, not server delivery or Android permissions.
const now = Date.now();
const alarm = { id: '00000000-0000-4000-8000-000000000030', category: 'device_alarm',
  type: 'device.alarm', title: '设备报警', body: name + '：Temperature reached 30 C',
  createdAt: now, visibleAt: now, expiresAt: now + 86400000, unread: true, readAt: null };
const revokedNotice = { ...alarm, category: 'device_sharing', type: 'share.revoked',
  title: '设备共享已撤销', body: '演示用户撤销了「演示传感器」的设备共享。', unread: false, readAt: now };
let recheckOnline = false;
let revokedGone = false;
// Place an unread message well below the first screen. A long body remains
// scrollable even after the list is replaced with the detail.
const alarmHistory = testAlarmScroll ? Array.from({ length: 11 }, (_, i) => ({
  ...alarm, id: '00000000-0000-4000-8000-' + String(300 + i).padStart(12, '0'),
  title: '温度记录 ' + (i + 1), createdAt: now + 11 - i, unread: false, readAt: now,
})) : [];
if (testAlarmScroll) alarm.body += '\n' + '温室传感器已达到温度上限，请及时检查通风设备。\n'.repeat(18).trim();
// A second threshold crossing can have the exact same timestamp and content.
// Only its server message ID distinguishes it from the first occurrence.
const repeatedAlarm = { ...alarm, id: '00000000-0000-4000-8000-000000000031' };
if (testAlarmRepeat) alarmHistory.push(repeatedAlarm);
const alarmRows = [...alarmHistory, alarm];
let confirmAlarm;
const alarmReceipt = new Promise(resolve => { confirmAlarm = resolve; });
const tenantId = 'demo-tenant';
const api = '/api/v2/devices/' + id;
const device = { logicalDeviceId: id, name, tenantId, cloudEnabled: true, credentialVersion: 1,
  locator: null, deviceType: 'bbp2', state: 'active', createdAt: 1000, updatedAt: 1000 };
// Reuse the synthetic three-field manifest in verify-offline-transport.cjs.
// SHA-256 of the canonical revision-1 manifest prefix and 64 encoded fields.
const fingerprint = manyWidgets ? '6be2d7f86dd1745ff7198b919fd0d69780d7d46c5762c43e9ec2fc386b1785a0'
  : '3bac3cd66508c58386577665d6ec808427bc1052be1c0b4534d57b291fe95fac';
const manifest = { logicalDeviceId: id, tenantId, revision: 1, fingerprint, updatedAt: 1000,
  fields: [
    { id: 1, key: 'pm25', kind: 0, type: 1, access: 1, constraints: { unit: 'µg/m³' } },
    { id: 2, key: 'temperature', kind: 0, type: 1, access: 1, constraints: { unit: '°C' } },
    { id: 3, key: 'position', kind: 0, type: 7, access: 1, constraints: { maxLength: 8 }, telemetryMinimumIntervalMs: 1000 },
  ] };
if (manyWidgets) {
  // The original two readouts remain on the home device's initial panel.
  manifest.fields.pop();
  for (let i = 3; i <= 64; i++) {
    manifest.fields.push({ id: i, key: 'zone' + i, kind: 0, type: 1, access: 1, constraints: { unit: '°C' } });
  }
}
const panel = {
  logicalDeviceId: id, name, deviceType: 'bbp2', revision: 12,
  layout: { schemaVersion: 1, columns: 8, revision: 7, manifestFingerprint: fingerprint, style: 'natural',
    widgets: ['pm25', 'temperature'].map((key, index) => ({
      widgetId: 'sensor-' + key, type: 'value', variant: 'number', endpointKey: key,
      title: index ? '室温' : '颗粒物', grid: { x: index * 2, y: 0, width: 2, height: 2 }, options: { decimals: 0 },
    })) },
  uiConfig: { panelMode: 'normal', hiddenEndpointKeys: [] }, defaultMode: 'normal', availableModes: ['normal'],
  capabilities: { canRead: true, canCommand: false, commandEndpointKeys: [], canEditConsole: false, canManageSharing: false },
};
const fixtures = new Map([
  ['/api/v1/auth/me', { id: 'synthetic-owner', nickname: '本机演示', email, phone: null, avatar: null, permissions: [],
    rbac_permissions: [], subscription_plan: null, entitlements: { 'iot.devices': 1 } }],
  ['/api/v2/devices', { devices: [device] }],
  ['/api/v2/shares/received', { devices: [] }],
  ['/api/v2/account/regions', { order: [], rooms: {}, revision: 0 }],
  ['/api/v2/messages/unread-summary', { total: 0, categories: {}, beforeCursor: null }],
  ...(testRefresh || testAI ? [['/api/v2/shares/summary', { ownedSharedDeviceCount: 0 }]] : []),
  ['/api/v2/account/legacy-imports', { items: [], nextCursor: null }],
  ['/api/v2/messages', { items: [], nextCursor: null }],
  ['/api/v2/share-invitations/received', { items: [], nextCursor: null }],
  [api + '/console', panel],
  ...(testSharing || browserPair || testSharePermissions ? [[api + '/console-link', { publicAccessEnabled: false, link: null }]] : []),
  [api + '/manifest', manifest],
  [api + '/ui-config', { revision: 0 }],
]);
const newId = 'device_00000000-0000-4000-8000-000000000016';
const newPath = '/api/v2/devices/' + newId;
const newDevice = { ...device, name: 'Guide32', logicalDeviceId: newId, deviceType: 'diy', locator: 'A'.repeat(22) };

const bleName = '蓝牙副卡';
const bindingSuffix = '/registration-binding';
if (testPair) {
  // Both endpoints describe the same registration. Reverse inventory order
  // to ensure a main-card tap always opens the cloud device, not the first ID.
  const ble = { ...device, logicalDeviceId: newId, name: bleName, cloudEnabled: false,
    locator: 'AQEBAQEBAQEBAQEBAQEBAQ' };
  fixtures.set('/api/v2/devices', { devices: [ble, device] });
  fixtures.set(newPath + '/ui-config', { revision: 0 });
  fixtures.set(newPath + '/manifest', { ...manifest, logicalDeviceId: newId });
  fixtures.set(newPath + '/console', { ...panel, logicalDeviceId: newId, name: bleName });
  const source = bleFirst ? newId : id;
  const binding = {
    rootBindingId: 'AQEBAQEBAQEBAQEBAQEBAQ', bindingRevision: 1,
    materialOwnerLogicalDeviceId: source, sourceLogicalDeviceId: source, targetLogicalDeviceId: bleFirst ? id : newId,
    sourceProduct: bleFirst ? 'ble_direct' : 'cloud', targetProduct: bleFirst ? 'cloud' : 'ble_direct',
    accessEpoch: 1, adminCredentialVersion: 1, cloudCredentialVersion: 1,
    proofKind: 'app-verified-installation-service-reconciled-v1',
  };
  for (const [path, logicalDeviceId] of [[api, id], [newPath, newId]]) {
    fixtures.set(path + bindingSuffix, { contract: 'access-registration-binding-read-v1',
      logicalDeviceId, observedAtUtc: new Date().toISOString(), state: 'committed-current', binding });
  }
}
const pastedCode = 'A'.repeat(43);
if (testFirst || testPaste) {
  const owner = fixtures.get('/api/v1/auth/me');
  fixtures.set('/api/v1/auth/me', { ...owner, entitlements: { ...owner.entitlements, 'iot.devices': 5 } });
  fixtures.set('/api/v2/shares/summary', { ownedSharedDeviceCount: 0 });
}
const ai = testAI ? (await import('./cloud-webview80-ai.mjs')).createPreviewFixture({ panel, id, fixtures, api, manyWidgets, applyModern }) : null;
const sharePermissions = testSharePermissions
  ? (await import('./cloud-webview80-sharing-permissions.mjs')).createPermissionsFixture({ id, api }) : null;
const migration = testMigration
  ? (await import('./cloud-webview80-migration.mjs')).createMigrationFixture({ device, panel, manifest, fixtures, pendingFirst: onlyBackground })
  : undefined;
if (migrateBlank) migration.first.snapshot.layout = { format: 'none' };
const guestId = 'device_00000000-0000-4000-8000-000000000023';
if (withSharedCard) {
  fixtures.set('/api/v2/shares/received', { devices: [{
    ...device, logicalDeviceId: guestId, name: '接收端样例',
    cloudReachable: null, cloudLastSeenAt: null, manifestRevision: null,
    manifestFingerprint: null, manifestUpdatedAt: null,
    share: { state: 'active', shareId: 'viewer-example', version: 1, role: 'viewer', createdAt: now, updatedAt: now },
  }] });
  fixtures.set('/api/v2/devices/' + guestId + '/ui-config', {revision: 0});
  fixtures.set('/api/v2/devices/' + guestId + '/console', { ...panel, logicalDeviceId: guestId, name: '接收端样例' });
  fixtures.set('/api/v2/devices/' + guestId + '/manifest', { ...manifest, logicalDeviceId: guestId });
}
const types = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.webp': 'image/webp', '.jpg': 'image/jpeg', '.woff2': 'font/woff2',
  '.ttf': 'font/ttf', '.woff': 'font/woff', '.json': 'application/json', '.ico': 'image/x-icon' };
const result = { passed: false, profileRemoved: false, errors: [], rejected: [], translationRequests: [], reads: [], loginCount: 0, snapshots: [] };
const csp = "default-src 'self' data: blob:; script-src 'self' 'unsafe-inline' 'unsafe-eval' blob:; " +
  "style-src 'self' 'unsafe-inline'; worker-src 'none'; frame-src 'none'; connect-src 'self' " + gateway;
let pairPeer, migrationPeer;
const displacementHash = '46c8f201ca8bb1c8777542238a241cb8710f62546fd4009acbc9452f48466061';
const specularHash = '1584b191206af84ded7b862ae888e52eefa98c7f74d73a34443ed95a1d77d360';

async function intercept(request, who) {
  const url = new URL(request.url());
  const name = decodeURIComponent(url.pathname);
  const method = request.method();
  const deny = () => {
    result.rejected.push([method, pairPeer || migrationPeer ? 'unexpected-pair-route' :
      url.origin === gateway || url.origin === origin ? name : 'non-fixture']);
    return request.abort();
  };
  // Only accept the two locally generated 64 × 42 feImage maps from
  // the original capsule lens in this pinned Chromium 80 build.
  if (url.protocol === 'data:' && method === 'GET' && request.resourceType() === 'image' &&
      /^data:image\/png;base64,(?:[a-z0-9+/=]{3088}|[a-z0-9+/=]{1996})$/i.test(url.href)) {
    const hash = digest(Buffer.from(url.href.split(',')[1], 'base64'));
    if (hash === displacementHash || hash === specularHash) {
      (result.lensMaps ??= {})[hash === displacementHash ? 'displacement' : 'specular'] = hash;
      return request.continue();
    }
  }
  if (url.origin === origin && method === 'GET' && !name.startsWith('/api/')) {
    if (expireLinkedPicture && name === '/img/legacy-import/account.webp' && request.resourceType() === 'image') {
      result.expiredPictureReads = (result.expiredPictureReads ?? 0) + 1;
      return request.respond({ status: 200, headers: { 'Content-Type': 'image/webp' }, body: 'expired picture' });
    }
    if (onlyBackground && name === '/img/legacy-import/unreadable.webp' && request.resourceType() === 'image') {
      result.badPictureReads = (result.badPictureReads ?? 0) + 1;
      return request.respond({ status: 200, headers: { 'Content-Type': 'image/webp' }, body: 'not image data' });
    }
    const file = path.resolve(bundle, request.isNavigationRequest() ? 'index.html' : '.' + name);
    const type = types[path.extname(file)];
    if (!type || !within(bundle, file) || !fs.existsSync(file) || !fs.statSync(checked(file)).isFile()) return deny();
    if (name.startsWith('/i18n/') && name.endsWith('.json')) result.translationRequests.push(name);
    const body = fs.readFileSync(file);
    if (path.basename(file).startsWith('main-') && type === 'text/javascript') {
      result.main = path.basename(file);
      result.mainHash = digest(body);
    }
    if (slowStart && (result.main === path.basename(file) || name.endsWith('/fontawesome6/css/all.min.css'))) {
      delayed.add(type);
      await gate;
    }
    return request.respond({ status: 200, body, headers: { 'Content-Type': type, 'Cache-Control': 'no-store',
      'Content-Security-Policy': csp } });
  }
  if (url.origin !== gateway || !name.startsWith('/api/')) return deny();
  const aiConsole = applyModern && url.pathname === api + '/console' && !url.search;
  const headers = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Credentials': 'true',
    'Access-Control-Allow-Methods': pairPeer ? 'GET,OPTIONS,POST,DELETE' : aiConsole ? 'GET,OPTIONS,PUT' : 'GET,OPTIONS,POST',
    'Access-Control-Allow-Headers': request.headers()['access-control-request-headers'] || 'authorization,content-type' };
  if (method === 'OPTIONS') return request.respond({ status: 204, headers });
  if (startupReads && method === 'GET' && name === '/api/v2/devices') {
    startupReads.push(Date.now());
    if (startupReads.length === 1) {
      return request.respond({ status: 503, headers, body: JSON.stringify({status: 503, code: 'ERR_OFFLINE_FIXTURE'}) });
    }
    // Force a response outside the initial foreground deadline. Only the
    // quiet startup recovery should be capable of applying this directory.
    if (startupReads.length === 2) await sleep(10_100);
  }
  if (offlineGateway) {
    if (method !== 'GET') return deny();
    result.offlineGets.push(name);
    return request.abort('internetdisconnected');
  }
  if (failedReceived && name === '/api/v2/shares/received' && method === 'GET') {
    result.receivedFailures++;
    return request.respond({ status: 503, headers, body: JSON.stringify({ status: 503, code: 'ERR_OFFLINE_FIXTURE' }) });
  }
  // No broker, real or simulated. The app must render the layout without inventing live readings.
  if (name === '/api/v2/account/connection' && method === 'GET') {
    result.offline = true;
    return request.respond({ status: 503, headers, body: JSON.stringify({ status: 503, code: 'ERR_OFFLINE_FIXTURE' }) });
  }
  const ok = data => request.respond({ status: 200, headers, body: JSON.stringify({ status: 200, data }) });
  if (testCodeValidity && who === 'code-fixture') {
    // A single local challenge and synthetic receipt, with no login or email delivery.
    if (method === 'GET' && name === '/api/v1/auth/altcha/challenge' && !result.codeChallenge) {
      result.codeChallenge = true;
      const salt = 'local-form-fixture';
      return request.respond({ status: 200, headers, body: JSON.stringify({
        algorithm: 'SHA-256', challenge: digest(salt + '1'), maxnumber: 2, salt, signature: 'fixture-only',
      }) });
    }
    if (method === 'POST' && name === '/api/v1/auth/email/code' && result.codeChallenge && !result.codeIssued) {
      const body = JSON.parse(request.postData());
      if (body.email !== email || !body.altcha || request.headers().authorization) return deny();
      result.codeIssued = true;
      return ok({ expires_in: 600 });
    }
    return deny();
  }
  if (aiConsole && method === 'PUT') return ai.save(request, ok);
  if (ai && method === 'POST' && name.startsWith('/api/v1/interface/')) {
    return ai.reply(request, name, headers);
  }
  if ((testRefresh || testAI) && method === 'GET' && name === '/api/v1/feedback/diagnostics-capabilities') {
    assert.equal(request.headers().authorization, undefined);
    screenQueries++;
    if (testAI) return ok(screenQueries === 1 ? { screen: true } : { screen: true, aiGeneration: true });
    if (testRecovery && screenQueries === 1) {
      // Leave the first lookup pending until the App's own timeout.
      await refreshGate;
      return;
    }
    if (screenQueries === 2) await refreshGate;
    return ok({ screen: true });
  }
  if (testHistory && name === newPath + '/state-history') {
    const key = url.searchParams.get('key');
    const from = Number(url.searchParams.get('from'));
    const to = Number(url.searchParams.get('to'));
    if (method !== 'GET' || !['temperature', 'pm25'].includes(key) || to - from !== 3600000
      || url.searchParams.get('limit') !== '50') return deny();
    (result.chartReads ??= []).push(key);
    const readings = key === 'temperature' ? [21, 22, 19, 16, 20, 17, 16] : [13, 11, 18, 12];
    const items = readings.map((value, i) => ({
      id: String(50 - i), segmentId: '12345678-1234-4234-9234-123456789abc', key, kind: 0, type: 1,
      state: { type: 1, value, cbor: Buffer.from([value]).toString('base64url') },
      revision: 50 - i, manifestFingerprint: fingerprint, observedAt: to - (i + 1) * 380000, event: 'change',
    }));
    const detail = { logicalDeviceId: newId, from, to, items, nextCursor: null,
      retention: { maxAgeMs: 2592000000, maxRecords: 10000 },
      timeBasis: 'serverAcceptedAt', source: 'broker-state', recordedTypes: [0, 1, 2, 3, 4, 5] };
    return request.respond({ status: 200, headers, body: JSON.stringify({ message: 1000, detail }) });
  }
  if (pairPeer) {
    if (await pairPeer.api(request, who, headers)) return;
    if (who === 'guest' && method === 'GET' && name === '/api/v2/devices') return ok({ devices: [] });
    if (who === 'guest' && method === 'GET' && name === '/api/v1/auth/me') {
      return ok({ ...fixtures.get(name), id: 'synthetic-guest', nickname: '小明', email: guestEmail });
    }
  }
  if (testFirst && method === 'POST' && (name === '/api/v2/devices' || name === newPath + '/device-key:reveal')) {
    const input = JSON.parse(request.postData());
    if (url.search) return deny();
    if (name === '/api/v2/devices') {
      if (result.create || input.name !== newDevice.name || input.deviceType !== 'diy' || 'legacySource' in input) return deny();
      result.create = 1;
      fixtures.set(name, { devices: [device, newDevice] });
      fixtures.set(newPath + '/console', { ...panel, logicalDeviceId: newId, name: newDevice.name, deviceType: 'diy',
        capabilities: { ...panel.capabilities, canEditConsole: true } });
      fixtures.set(newPath + '/manifest', { ...manifest, logicalDeviceId: newId });
      fixtures.set(newPath + '/ui-config', { revision: 0 });
      return request.respond({ status: 201, headers, body: JSON.stringify({ status: 201, data: { device: newDevice, replayed: false } }) });
    }
    if (!result.create || result.reveal || Object.keys(input).length) return deny();
    result.reveal = 1;
    return ok({ logicalDeviceId: newId, locator: newDevice.locator, credentialVersion: 1, deviceKey: 'A'.repeat(43) });
  }
  if (consolePaste && method === 'POST' && name === '/api/v2/console-links:resolve') {
    if ((result.memberChecks ?? 0) >= (testBookmark ? 2 : 1) || JSON.parse(request.postData()).token !== pastedCode) return deny();
    result.memberChecks = (result.memberChecks ?? 0) + 1;
    // Public viewers have no grant in their device directory.
    return request.respond({ status: 404, headers, body: JSON.stringify({ status: 404, code: 'DEVICE_NOT_FOUND' }) });
  }
  if (consolePaste && method === 'POST' && name === '/api/v2/console-view-sessions') {
    if ((result.consoleViews ?? 0) >= (testBookmark ? 2 : 1) || JSON.parse(request.postData()).token !== pastedCode) return deny();
    result.consoleViews = (result.consoleViews ?? 0) + 1;
    return ok({ sessionToken: 'E'.repeat(43), expiresAt: Date.now() + 60000,
      console: { ...panel, name: '多人查看样例', logicalDeviceId: newId } });
  }
  if (testBookmark && method === 'DELETE' && name === '/api/v2/console-view-sessions/current') {
    result.closedViews = (result.closedViews ?? 0) + 1;
    if (result.closedViews > result.consoleViews) return deny();
    return ok({});
  }
  if (consolePaste && method === 'GET' && name === '/api/v2/console-view-sessions/current/events') {
    result.streamRequested = true;
    return request.respond({ status: 200, headers: { ...headers, 'Content-Type': 'text/event-stream' },
      body: ': connected\n\n' });
  }
  if (testPaste && !consolePaste && method === 'POST' && name === '/api/v2/share-invitations:preview') {
    if (result.pastePreview || url.search || JSON.parse(request.postData()).invitationCode !== pastedCode) return deny();
    result.pastePreview = 1;
    return ok({ invitationId: 'invite', state: testAccepted ? 'accepted' : 'pending', role: 'viewer', commandEndpointKeys: null,
      expiresAt: Date.now() + 300000, logicalDeviceId: newId, deviceName: '分享预览样例', deviceType: 'diy',
        currentShare: testExisting ? { shareId: 'grant-viewer', role: 'viewer', commandEndpointKeys: null,
          version: 1, state: 'active', createdAt: now, updatedAt: now, revokedAt: null } : null });
  }
  if (migrationPeer && await migrationPeer.api(request, headers)) return;
  const migrated = migration?.handle({ name, method, request, ok, deny, url });
  if (migrated) return migrated;
  if (testRevokedExpiry && name.startsWith('/api/v2/messages')) {
    // Already read. Neither opening this notice nor rechecking its expiry may write a receipt.
    if (method !== 'GET') return deny();
    if (name === '/api/v2/messages/unread-summary') return ok({ total: 0, categories: {}, beforeCursor: null });
    if (name === '/api/v2/messages') return ok({ items: revokedGone ? [] : [revokedNotice], nextCursor: null });
    if (name === '/api/v2/messages/' + revokedNotice.id) {
      result.detailReads = (result.detailReads ?? 0) + 1;
      if (result.detailReads === 1) return ok(revokedNotice);
      if (!recheckOnline) return request.respond({ status: 503, headers, body: JSON.stringify({ status: 503 }) });
      revokedGone = true;
      return request.respond({ status: 404, headers, body: JSON.stringify({
        status: 404, errorCode: 'MESSAGE_NOT_FOUND', message: '消息已过期',
      }) });
    }
    return deny();
  }
  if ((testAlarm || testMessageBack) && name.startsWith('/api/v2/messages')) {
    const selected = testAlarmRepeat && name.startsWith('/api/v2/messages/' + repeatedAlarm.id) ? repeatedAlarm : alarm;
    const details = '/api/v2/messages/' + selected.id;
    if (name === details + ':read' && method === 'POST') {
      result.receipts = (result.receipts ?? 0) + 1;
      if (testAlarmRepeat) (result.receiptIds ??= []).push(selected.id);
      await alarmReceipt;
      selected.unread = false;
      selected.readAt = Date.now();
      return ok({ id: selected.id, readAt: selected.readAt });
    }
    if (method !== 'GET') return deny();
    if (name === details) {
      result.detailReads = (result.detailReads ?? 0) + 1;
      if (testAlarmRepeat) (result.detailIds ??= []).push(selected.id);
      return ok(selected);
    }
    if (name === '/api/v2/messages/unread-summary') {
      if (inboxGate?.waitFor === 'summary') await inboxGate.ready;
      // On a filtered list the summary also includes other categories.
      if (testAlarmScroll) return ok(alarm.unread
        ? { total: 2, categories: { device_alarm: 1, device_sharing: 1 }, beforeCursor: 'test-alarm' }
        : { total: 1, categories: { device_sharing: 1 }, beforeCursor: 'test-share' });
      const total = alarmRows.filter(item => item.unread).length;
      return ok(total ? { total, categories: { device_alarm: total }, beforeCursor: 'test-alarm' }
        : { total: 0, categories: {}, beforeCursor: null });
    }
    if (name === '/api/v2/messages') {
      const filter = url.searchParams.get('category');
      if (testAlarmRetry && filter) {
        (result.categoryRetry ??= []).push(filter);
        if (inboxGate?.waitFor === 'page') await inboxGate.ready;
        if (rejectAlarmSwitch && filter === alarm.category) {
          return request.respond({ status: 503, headers, body: JSON.stringify({ status: 503 }) });
        }
      }
      if (filter === alarm.category) result.filtered = true;
      return ok({ items: !filter || filter === alarm.category ? alarmRows : [], nextCursor: null });
    }
    return deny();
  }
  if (sharePermissions && (name === api + '/shares' || name.startsWith(api + '/share-invitations/'))) {
    if (method !== 'GET' || who !== 'owner' || url.search) return deny();
    const data = sharePermissions.read(name);
    return data ? ok(data) : deny();
  }
  if ((testSharing || testPaste) && name === api + '/shares' && method === 'GET') {
    result.ownerReads = (result.ownerReads ?? 0) + 1;
    if (simulateAccepted && !testRevoked && !result.ownerReadInterrupted) {
      result.ownerReadInterrupted = true;
      return request.respond({ status: 503, headers, body: JSON.stringify({ status: 503, code: 'ERR_OFFLINE_FIXTURE' }) });
    }
    // A stale directory can still call a past-deadline link pending. Its
    // disappearance alone must never count as a new member.
    return ok({ logicalDeviceId: id, invitations: [
      { invitationId: 'elapsed-demo', state: 'pending', role: 'viewer', expiresAt: now - 1 },
      ...(simulateAccepted ? [] : [
        { invitationId: 'pending-demo', state: 'pending', role: 'viewer', expiresAt: Date.now() + 60000 },
      ]),
    ], shares: !simulateAccepted ? [] : [
      { shareId: 'accepted-demo', state: 'active', role: 'viewer', version: 1,
        createdAt: Date.now(), updatedAt: Date.now() }
    ] });
  }
  const firstLogin = result.loginCount === 0 && request.frame() === page.mainFrame();
  const otherLogin = result.loginCount === 1 && (ai || browserPair) && request.frame() === otherTab?.mainFrame();
  if (method === 'POST' && name === '/api/v1/auth/email/login' && (firstLogin || otherLogin)) {
    const body = JSON.parse(request.postData());
    const expectedEmail = browserPair && otherLogin ? guestEmail : email;
    if (body.email !== expectedEmail || body.code !== code) return deny();
    result.loginCount++;
    return ok({ access_token: 'fixture-only', refresh_token: 'fixture-refresh', token_type: 'bearer' });
  }
  if (method !== 'GET' || !fixtures.has(name)) return deny();
  result.reads.push(name);
  return ok(fixtures.get(name));
}

const profile = checked(fs.mkdtempSync(path.join(cache, 'webview80-flow-')));
let browser, page, otherTab;
async function waitVisible(selector, target = page) {
  await target.waitForFunction(s => Array.from(document.querySelectorAll(s)).some(e =>
    e.offsetWidth && e.offsetHeight && !e.closest('.ion-page-hidden') && !e.disabled), {}, selector);
}
async function tap(selector, target = page) {
  await waitVisible(selector, target);
  const handle = await target.waitForFunction(s => Array.from(document.querySelectorAll(s)).find(e =>
    e.offsetWidth && e.offsetHeight && !e.closest('.ion-page-hidden') && !e.disabled), {}, selector);
  const element = handle.asElement();
  await element.evaluate(e => e.scrollIntoView({ block: 'center' }));
  await target.waitForFunction(e => {
    const r = e.getBoundingClientRect();
    return e.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2));
  }, {}, element);
  await element.tap();
  await element.dispose();
}
async function capture(label) {
  await sleep(450);
  const state = await page.evaluate(() => {
    const visible = el => el.offsetWidth && el.offsetHeight && !el.closest('.ion-page-hidden');
    const list = selector => Array.from(document.querySelectorAll(selector)).filter(visible);
    return {
      path: location.pathname,
      cards: list('.device-card-item[role="link"]').map(e => e.innerText.trim()),
      headings: list('app-device ion-title').map(e => e.innerText.trim()),
      offlineBanner: document.body.innerText.includes('当前面板仅供查看'),
      savedBanner: document.body.innerText.includes('正在显示上次同步的布局，仅供查看。'),
      cells: list('app-device app-page-layout-panel .cell').map(e => e.innerText.trim()),
      errors: document.body.innerText.match(/\b(?:HTTP_|DEVICE_|BBP_|ERR_|NETWORK_)[A-Z0-9_]+/g) || [],
    };
  });
  result.snapshots.push({ label, ...state, screenHash: digest(await page.screenshot()) });
  return state;
}
async function openIsolatedTab(context = browser, who = 'owner') {
  const page = await context.newPage();
  await page.setViewport({ width: smallRecovery || testRegistration ? 320 : 360, height: 720, isMobile: true, hasTouch: true });
  page.setDefaultTimeout(9000);
  await page.setRequestInterception(true);
  const cdp = await page.target().createCDPSession();
  await cdp.send('Network.setBypassServiceWorker', { bypass: true });
  page.on('pageerror', e => result.errors.push(e.message.slice(0, 132)));
  page.on('request', request => intercept(request, who).catch(async e => {
    result.errors.push(e.message.slice(0, 132));
    await request.abort().catch(() => {});
  }));
  await page.evaluateOnNewDocument(language => {
    window.WebSocket = class { constructor() { throw Error('offline fixture'); } };
    window.open = () => null;
    // Keep the browser fixture completely independent of the workstation clipboard.
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
      readText: async () => '', read: async () => [], writeText: async () => undefined,
    } });
    if (location.origin === 'http://localhost') {
      localStorage.setItem('language', language);
      window.firstTabLabels = [];
      function observe() {
        const labels = Array.from(document.querySelectorAll('ion-tab-button ion-label'))
          .filter(n => n.offsetHeight && n.offsetWidth).map(n => n.innerText.trim());
        if (labels.length === 4 && labels.every(Boolean)) window.firstTabLabels = labels;
        else requestAnimationFrame(observe);
      }
      requestAnimationFrame(observe);
    }
  }, who === 'code-fixture' ? 'fr' : 'zh_cn');
  return page;
}

try {
  const args = ['--disable-background-networking', '--disable-component-update', '--disable-sync', '--disable-quic',
    '--no-first-run', '--disable-extensions', '--host-resolver-rules=MAP * ~NOTFOUND',
    '--proxy-server=http://127.0.0.1:0', '--proxy-bypass-list=<-loopback>'];
  browser = await puppeteer.launch({ executablePath, userDataDir: profile, headless: true, pipe: true,
    env: { ...process.env, TEMP: profile, TMP: profile }, args });
  result.engine = await browser.version();
  assert.match(result.engine, /^HeadlessChrome\/80\./);
  if (browserPair) {
    const { startSharePair } = await import('./cloud-webview80-sharing-pair.mjs');
    pairPeer = await startSharePair({ leave: leavePair });
  } else if (migrationGateway) {
    const { startMigrationGateway } = await import('./cloud-webview80-migration.mjs');
    migrationPeer = await startMigrationGateway({ migration, device, result });
  }
  page = await openIsolatedTab();
  result.step = 'login';
  const navigation = page.goto(origin + '/', { waitUntil: 'domcontentloaded' });
  if (slowStart) {
    // Prove the first paint is independent of Angular and the icon stylesheet.
    try {
      await page.waitForFunction(() => {
        const startup = document.getElementById('blinker-startup');
        return startup && startup.offsetHeight && document.querySelector('app-root') &&
          performance.getEntriesByName('first-contentful-paint').length;
      }, { timeout: 8000 });
      result.startup = await page.evaluate(() => ({
        text: document.querySelector('#blinker-startup [role=status]').innerText,
        empty: !document.querySelector('app-root').childElementCount,
        firstPaintMs: Math.round(performance.getEntriesByName('first-contentful-paint')[0].startTime),
      }));
      assert.equal(result.startup.text, '正在启动点灯…');
      assert.equal(result.startup.empty, true);
      assert.deepEqual([...delayed].sort(), ['text/css', 'text/javascript']);
    } finally {
      release();
      await navigation;
    }
  } else await navigation;
  await waitVisible('form .login-btn');
  await page.waitForFunction(() => !document.getElementById('blinker-startup'));
  if (slowStart) await page.waitForFunction(() => {
    const css = document.querySelector('link[href$="fontawesome6/css/all.min.css"]');
    return css && css.sheet && css.media === 'all';
  });
  await page.evaluate(() => document.fonts.ready.then(() => true));
  // Exercise the compiled safe-area styles without making a device connection.
  const strip = await page.evaluate(() => {
    const root = document.documentElement;
    const key = '--safe-area-inset-top';
    const before = root.style.getPropertyValue(key);
    try {
      root.style.setProperty(key, '29px');
      const bg = getComputedStyle(document.querySelector('app-root'), '::before');
      return [bg.top, bg.left, bg.width, bg.height, bg.pointerEvents, innerWidth];
    } finally {
      if (before) root.style.setProperty(key, before);
      else root.style.removeProperty(key);
    }
  });
  assert.deepEqual(strip.slice(0, 5), ['0px', '0px', strip[5] + 'px', '29px', 'none']);
  // Older WebViews may lay out buttons as a block even with display:grid.
  const methods = await page.evaluate(() => [...document.querySelectorAll('.social-btn')].map(btn => {
    const icon = btn.querySelector('i').getBoundingClientRect();
    const label = btn.querySelector('i + span').getBoundingClientRect();
    return icon.width > 0 && label.width > 0 && icon.right < label.left &&
      icon.bottom > label.top && icon.top < label.bottom && btn.scrollWidth <= btn.clientWidth + 1;
  }));
  assert.ok(methods.length && methods.every(Boolean), 'login methods must show each icon beside its label');
  if (testRegistration) {
    const header = await page.$eval('app-login ion-header.main-tab-header', el => {
      const style = getComputedStyle(el);
      return {
        clear: style.backgroundColor === 'rgba(0, 0, 0, 0)' && style.backgroundImage === 'none',
        noBlur: (style.backdropFilter || style.webkitBackdropFilter || 'none') === 'none',
        noTitle: !document.querySelector('app-login .welcome-title'),
      };
    });
    assert.ok(Object.values(header).every(Boolean), JSON.stringify(header));
    if (await page.$('.social-buttons button[value=phone]')) {
      await tap('.social-buttons button[value=phone]');
      await waitVisible('input[name=phone]');
    }
    if (await page.$('input[name=phone]')) {
      const entry = await page.$eval('button.email-login-link', button => {
        const help = button.querySelector('#email-benefits');
        const text = help.getBoundingClientRect();
        return {
          single: document.querySelectorAll('#email-benefits, #email-field-benefits').length === 1,
          brand: help.textContent.includes('aily') && help.textContent.includes('会员'),
          linked: button.getAttribute('aria-describedby') === help.id,
          fits: text.width > 0 && text.left >= 0 && text.right <= innerWidth && help.scrollWidth <= help.clientWidth + 1,
        };
      });
      assert.ok(Object.values(entry).every(Boolean), JSON.stringify(entry));
    }
  }
  if (await page.$('input[name=phone]')) await tap('button.email-login-link');
  await waitVisible('input[name=email]');
  if (testRegistration) {
    result.step = 'check email completion, narrow registration and voluntary agreement before signing in';
    assert.match(await page.$eval('.github-btn small', e => e.innerText), /Google.*Apple/);
    assert.match(await page.$eval('.wechat-btn small', e => e.innerText), /微信快捷授权/);
    const inspect = registering => page.evaluate(isRegistering => {
      const field = document.querySelector('input[name=email]');
      const code = document.querySelector('input[name=code]');
      const box = code.closest('.input-box').getBoundingClientRect();
      const input = field.closest('.input-box').getBoundingClientRect();
      return {
        title: !!document.querySelector('app-login .welcome-title') === isRegistering,
        clean: !document.querySelector('#email-benefits, #email-field-benefits') &&
          !(field.getAttribute('aria-describedby') || '').includes('email-field-benefits'),
        fits: input.width > 0 && input.left >= 0 && input.right <= innerWidth && input.bottom <= box.top,
        initial: code.placeholder === '验证码' && code.placeholder === code.getAttribute('aria-label'),
      };
    }, registering);
    // Reproduce the 320px Android login viewport with a software keyboard.
    // Keep focus throughout, as when dismissing the keyboard with Back.
    const size = height => page.setViewport({ width: 320, height, isMobile: true, hasTouch: true });
    const measure = () => page.evaluate(async () => {
      const scroll = await document.querySelector('app-login ion-content').getScrollElement();
      const logo = document.querySelector('app-login .logo');
      return { height: innerHeight, top: scroll.scrollTop, logoY: logo.getBoundingClientRect().top };
    });
    await size(704);
    await page.waitForFunction(() => innerHeight === 704);
    await page.evaluate(async () => {
      const scroll = await document.querySelector('app-login ion-content').getScrollElement();
      scroll.scrollTop = 0;
      const input = document.querySelector('input[name=email]');
      input.blur();
      input.focus({ preventScroll: true });
    });
    const expanded = await measure();
    await size(430);
    await page.waitForFunction(() => innerHeight === 430);
    await page.evaluate(async () => {
      const scroll = await document.querySelector('app-login ion-content').getScrollElement();
      scroll.scrollTop = 92;
    });
    const compact = await measure();
    assert.equal(compact.top, 92);
    await size(704);
    await page.waitForFunction(async () => {
      const scroll = await document.querySelector('app-login ion-content').getScrollElement();
      return innerHeight === 704 && scroll.scrollTop === 0;
    }, { timeout: 3000 });
    const restored = await measure();
    result.loginScroll = { expanded, compact, restored };
    assert.ok(expanded.logoY > 0 && Math.abs(restored.logoY - expanded.logoY) < 1);
    await size(720);
    result.loginForm = await inspect(false);
    assert.ok(Object.values(result.loginForm).every(Boolean));
    const option = '#email-suggestions[role=listbox] [role=option]';
    await page.type('input[name=email]', 'qa');
    await waitVisible(option);
    const choices = await page.$$eval(option, nodes => nodes.map(n => n.textContent.trim()));
    assert.deepEqual(choices.slice(0, 3), ['qa@qq.com', 'qa@163.com', 'qa@sina.com']);
    await page.type('input[name=email]', '@q');
    await page.waitForFunction(s => document.querySelectorAll(s).length === 1, {}, option);
    assert.equal(await page.$eval(option, el => el.textContent.trim()), 'qa@qq.com');
    await tap(option);
    await page.waitForFunction(() => document.querySelector('input[name=email]').value === 'qa@qq.com' &&
      !document.querySelector('#email-suggestions'));
    // The synthetic sign-in later in this flow still types its own custom domain.
    await page.$eval('input[name=email]', field => {
      field.value = '';
      field.dispatchEvent(new Event('input', { bubbles: true }));
      field.blur();
    });
    await tap('form .registration-switch');
    await waitVisible('.registration-intro');
    result.registrationForm = await inspect(true);
    assert.ok(Object.values(result.registrationForm).every(Boolean));
    assert.equal(!!(await page.$('.social-buttons')), false);
    const consent = 'form input[name=agreement]';
    const disabled = () => page.$eval('form .login-btn', el => el.disabled);
    assert.equal(await page.$eval(consent, el => el.checked), false);
    assert.equal(await disabled(), true);
    await tap(consent);
    await page.waitForFunction(() => !document.querySelector('form .login-btn').disabled);
    await tap('form .registration-switch');
    await waitVisible('.social-buttons');
    await tap('form .registration-switch');
    await waitVisible(consent);
    assert.equal(await page.$eval(consent, el => el.checked), false);
    assert.equal(await disabled(), true);
    await tap('form .registration-switch');
    await waitVisible('.social-buttons');
    assert.equal(result.loginCount, 0);
    result.agreementReset = true;
    if (testCodeValidity) {
      result.step = 'check French email validity at 320px while empty, ready to resend and partially entered';
      const context = await browser.createIncognitoBrowserContext();
      try {
        const form = await openIsolatedTab(context, 'code-fixture');
        await form.goto(origin + '/', { waitUntil: 'domcontentloaded' });
        await waitVisible('form .login-btn', form);
        if (await form.$('input[name=phone]')) await tap('button.email-login-link', form);
        await waitVisible('input[name=email]', form);
        await form.type('input[name=email]', email);
        await tap('button.send-code-btn', form);
        await waitVisible('#code-validity', form);
        assert.equal(result.codeIssued, true);
        await form.evaluate(() => document.fonts.ready.then(() => true));
        const measure = async entered => {
          const sample = await form.evaluate(() => {
            const field = document.querySelector('input[name=code]');
            const hint = document.getElementById('code-validity');
            const send = document.querySelector('.send-code-btn').getBoundingClientRect();
            const box = hint.getBoundingClientRect(), input = field.getBoundingClientRect();
            const text = document.createRange();
            text.selectNodeContents(hint);
            const lines = Array.from(text.getClientRects());
            return {
              width: innerWidth, lines: lines.length, entered: field.value.length,
              label: field.getAttribute('aria-label'), hint: hint.innerText,
              linked: field.getAttribute('aria-describedby') === hint.id && field.placeholder === hint.innerText,
              fits: box.width > 0 && box.left >= 0 && box.right <= send.left + 1 && send.right <= innerWidth &&
                document.documentElement.scrollWidth <= innerWidth && lines.every(line =>
                  line.left >= box.left - 1 && line.right <= box.right + 1 &&
                  line.top >= box.top - 1 && line.bottom <= box.bottom + 1),
              placement: field.value ? box.top >= input.bottom - 1 : box.top < input.bottom && box.bottom > input.top,
            };
          });
          assert.equal(sample.width, 320);
          assert.equal(sample.entered, entered);
          assert.equal(sample.label, 'Code de vérification');
          assert.equal(sample.hint, 'Code valable 10 min');
          assert.ok(sample.lines && sample.linked && sample.fits && sample.placement, JSON.stringify(sample));
          return sample;
        };
        result.codeValidity = [await measure(0)];
        // Advance only this throwaway tab's clock. The wider resend label must
        // leave room for the longer validity text after the cooldown ends.
        await form.evaluate(() => {
          const now = Date.now;
          Date.now = () => now() + 61_000;
        });
        await waitVisible('button.send-code-btn', form);
        result.codeValidity.push(await measure(0));
        await form.type('input[name=code]', code.slice(0, 2));
        await form.waitForSelector('.code-field.filled');
        result.codeValidity.push(await measure(2));
        assert.equal(result.loginCount, 0);
      } finally {
        await context.close();
      }
    }
  }
  const deferred = await page.evaluate(() => {
    const meta = document.head.querySelector('meta[name="blinker-device-modules"]');
    return meta ? meta.content.split(' ') : [];
  });
  if (deferred.length) {
    assert.ok(await page.evaluate(names => names.every(n =>
      !document.head.querySelector('link[rel="modulepreload"][href="' + n + '"]') &&
      !performance.getEntriesByName(new URL(n, document.baseURI).href).length), deferred));
  }
  await page.type('input[name=email]', email);
  await page.type('input[name=code]', code);
  await tap('form .login-btn');
  result.step = 'home';
  const card = '.device-card-item[role="link"]';
  await waitVisible(card);
  assert.equal(await page.evaluate(() => /\b(?:HOME|NAVIGATION)\.[A-Z_]+/.test(document.body.innerText)), false);
  await page.waitForFunction(() => window.firstTabLabels.length === 4);
  result.initialLabels = await page.evaluate(() => window.firstTabLabels);
  assert.deepEqual(result.initialLabels, ['设备', '发现', '工具', '我的']);
  assert.deepEqual(result.translationRequests, testCodeValidity ? ['/i18n/fr/fr.json'] : []);
  if (deferred.length) {
    assert.ok(await page.evaluate(names => !document.head.querySelector('meta[name="blinker-device-modules"]') &&
      names.every(n => document.head.querySelectorAll('link[rel="modulepreload"][href="' + n + '"]').length === 1), deferred));
    result.deferredDeviceModules = deferred.length;
  }
  const alternate = card + '[data-id="' + id + '"] .registered-ble';
  if (testPair) await waitVisible(alternate);
  const home = await capture('home');
  assert.equal(home.cards.length, withSharedCard ? 2 : 1);
  assert.ok(home.cards.some(t => t.includes(name)));
  if (withSharedCard) assert.ok(home.cards.some(t => t.includes('接收端样例')));
  // Exercise the first directory read after restoring an existing session.
  if (testStartupRecovery) {
    result.step = 'recover an unavailable directory on a restored home';
    startupReads = [];
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => !!document.querySelector('app-tab-device .inventory-notice button'), { timeout: 45000 });
    await page.waitForFunction(() => !document.querySelector('app-tab-device .inventory-notice') &&
      !!document.querySelector('.device-card-item[role="link"]'), { timeout: 45000 });
    const attempts = startupReads;
    startupReads = undefined;
    assert.equal(attempts.length, 2);
    assert.ok(attempts[1] - attempts[0] >= 2800);
    const recoveredAfterMs = Date.now() - attempts[1];
    assert.ok(recoveredAfterMs >= 10_000);
    result.startupRecovery = { attempts: attempts.length, elapsedMs: attempts[1] - attempts[0], recoveredAfterMs };
  }
  result.step = 'device';
  await tap(withSharedCard ? card + '[data-id="' + id + '"]' : card);
  await waitVisible('app-device app-page-layout-panel .cell');
  const detail = await capture('device');
  assert.equal(detail.path, '/device/' + id);
  assert.ok(detail.headings.some(t => t.includes(name)));
  assert.equal(detail.cells.length, 2);
  assert.ok(detail.offlineBanner && result.offline);
  assert.deepEqual(detail.cells.map(t => t.replace(/\s/g, '')), ['颗粒物—', '室温—']);
  if (ai) await ai.exercise({ page, result, tap, waitVisible, origin, card, openEditorTab: async () => {
    otherTab = await openIsolatedTab();
    await otherTab.goto(origin + '/', { waitUntil: 'domcontentloaded' });
    await waitVisible('form .login-btn', otherTab);
    if (await otherTab.$('input[name=phone]')) await tap('button.email-login-link', otherTab);
    await waitVisible('input[name=email]', otherTab);
    await otherTab.type('input[name=email]', email);
    await otherTab.type('input[name=code]', code);
    await tap('form .login-btn', otherTab);
    return otherTab;
  } });
  result.step = 'back';
  await tap('app-device ion-back-button');
  await waitVisible(card);
  if (testPair) await waitVisible(alternate);
  const back = await capture('back');
  assert.equal(back.path, home.path);
  assert.equal(back.cards.length, withSharedCard ? 2 : 1);
  assert.ok(back.cards.some(t => t.includes(name)));
  if (testPair) {
    result.step = 'open Bluetooth from a card with matching registration reads';
    assert.ok(back.cards[0].includes('蓝牙接入'));
    const bleRead = newPath + bindingSuffix, cloudRead = api + bindingSuffix;
    const readCount = p => result.reads.filter(x => x === p).length;
    const before = [readCount(bleRead), readCount(cloudRead)];
    assert.ok(before.every(n => n > 0));
    await tap(alternate);
    await page.waitForFunction(path => location.pathname === path, {}, '/device/' + newId);
    await waitVisible('app-device ion-back-button');
    const bleDetail = await capture('alternate');
    assert.ok(bleDetail.headings.some(t => t.includes(bleName)));
    result.step = 'split both cards on return if only one endpoint is still bound';
    fixtures.set(bleRead, { ...fixtures.get(bleRead), state: 'unbound', binding: null });
    await tap('app-device ion-back-button');
    await waitVisible(card + '[data-id="' + newId + '"]');
    const split = await capture('split');
    assert.equal(split.path, home.path);
    assert.equal(split.cards.length, 2);
    assert.ok(split.cards.some(t => t.includes(bleName)) && split.cards.some(t => t.includes(name)));
    assert.ok(split.cards.every(t => !t.includes('蓝牙接入')));
    assert.ok(readCount(bleRead) > before[0] && readCount(cloudRead) > before[1]);
  }
  if (manyWidgets) {
    assert.equal(result.ai.generate, 1);
    assert.equal(result.ai.workflow, 0);
    assert.ok(result.ai.requestBytes > 4096 && result.ai.requestBytes <= 32768);
  } else if (applyModern) {
    assert.deepEqual(result.ai, { generate: 0, workflow: 1, saves: 1 });
    assert.equal(result.applied?.reopened, true);
  } else if (testAI) {
    result.step = 'keep AI outcomes local for the older gateway';
    await tap('ion-tab-button[tab=profile]');
    await tap('.profile-menu-group button[data-menu-id="feedback"]');
    const summary = '.generation-summary';
    await waitVisible(summary);
    assert.match(await page.$eval(summary, el => el.innerText), /仅在本机显示/);
    const inspect = () => page.$eval('.diagnostics-preview', el => {
      const text = el.textContent;
      const events = JSON.parse(text.slice(text.indexOf('{'))).events;
      const codes = events.filter(e => e.kind === 'ai').map(e => e.code);
      return { codes, overflow: el.closest('main').scrollWidth > innerWidth,
        leaked: /旧读数|新读数|待确认温度|尾包读数|预览读数|改写读数|离线验证|undeclared-widget/.test(text) };
    });
    assert.deepEqual(await inspect(), { codes: [], overflow: false, leaked: false });
    result.step = 'include only AI outcome codes after the gateway advertises support';
    await tap('.diagnostics-refresh');
    await page.waitForFunction(s => document.querySelector(s)?.innerText.includes('不含输入或生成内容'), {}, summary);
    result.generationFeedback = await inspect();
    assert.deepEqual(result.generationFeedback, { codes: [
      'AI_WORKFLOW_SUCCESS', 'AI_WORKFLOW_INVALID_RESPONSE', 'AI_WORKFLOW_INVALID_RESPONSE',
      'AI_WORKFLOW_CANCELLED', 'AI_GENERATE_SUCCESS', 'AI_GENERATE_INVALID_RESPONSE', 'AI_GENERATE_INVALID_RESPONSE',
    ], overflow: false, leaked: false });
    assert.equal(screenQueries, 2);
    assert.deepEqual(result.ai, { workflow: 4, generate: 3, confirmedOnly: true, preservedDraft: true });
    await tap('input[name=includeDiagnostics]');
    assert.equal(!!(await page.$('.generation-summary, .diagnostics-preview')), false);
  }
  if (testRefresh) {
    result.step = 'refresh diagnostics without moving the viewport';
    await tap('ion-tab-button[tab=profile]');
    await tap('.profile-menu-group button[data-menu-id="feedback"]');
    await waitVisible('.diagnostics-preview');
    const selector = '.diagnostics-section .diagnostics-refresh';
    await waitVisible(selector);
    await page.$eval(selector, button => button.scrollIntoView({ block: 'start' }));
    await sleep(350);
    const measure = () => page.$eval(selector, async button => {
      const scroll = await button.closest('ion-content').getScrollElement();
      return { y: button.getBoundingClientRect().top, offset: scroll.scrollTop,
        attached: Boolean(document.querySelector('.screen-summary, .diagnostics-preview')) };
    });
    const before = await measure();
    assert.ok(before.offset > 150 && before.attached);
    if (testRecovery) {
      assert.match(await page.$eval('.screen-coverage', node => node.innerText), /检查超时/);
      assert.equal(await page.$eval('.diagnostics-preview', node => node.innerText.includes('"screen":')), false);
    }
    await page.tap(selector);
    await page.waitForFunction(() => document.querySelector('.diagnostics-refresh')?.disabled &&
      !document.querySelector('.diagnostics-preview'), { timeout: 1500 });
    await sleep(120);
    const pending = await measure();
    finishRefresh();
    await waitVisible('.diagnostics-preview');
    const after = await measure();
    result.refresh = { before, pending, after, screenQueries };
    assert.equal(await page.$eval('.screen-coverage', node => node.innerText.trim()), '日志包含上方屏幕参数。');
    assert.equal(await page.$eval('.diagnostics-preview', node => node.innerText.includes('"screen":')), true);
    assert.equal(screenQueries, 2);
    assert.ok(!pending.attached && after.attached);
    for (const sample of [pending, after]) {
      assert.ok(Math.abs(sample.y - before.y) <= 1 && Math.abs(sample.offset - before.offset) <= 1);
    }
  }
  if (testCatalog) {
    const owner = card + '[data-id="' + id + '"]';
    result.step = 'owner inventory succeeds while received shares fail';
    result.receivedFailures = 0;
    failedReceived = true;
    await page.goto(origin + '/', { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => document.body.innerText.includes('共享设备列表暂未更新'));
    await waitVisible(owner);
    const partial = await capture('owner-only');
    assert.ok(result.receivedFailures > 0);
    assert.equal(partial.cards.length, 1);
    assert.ok(partial.cards[0].includes(name));
    result.catalog = { initial: home.cards.length, partial: partial.cards.length };
    result.step = 'recover the missing shared card without navigating or tapping reload';
    failedReceived = false;
    await page.waitForFunction(selector => !document.querySelector('.inventory-notice') &&
      document.querySelectorAll(selector).length === 2, { timeout: 15000 }, card);
    const recovered = await capture('owner-recovered');
    result.catalog.recovered = recovered.cards.length;
    assert.ok(recovered.cards.some(t => t.includes('接收端样例')));
    assert.ok(recovered.cards.some(t => t.includes(name)));
    assert.equal(result.receivedFailures, 1);
    result.step = 'a persistent outage permits one quiet retry only';
    const beforeFailure = result.receivedFailures;
    failedReceived = true;
    await page.goto(origin + '/', { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => document.body.innerText.includes('共享设备列表暂未更新'));
    await sleep(6900);
    assert.equal(result.receivedFailures - beforeFailure, 2);
    assert.equal((await capture('owner-persistent-outage')).cards.length, 1);
    assert.ok(await page.$('.inventory-notice button:not(:disabled)'));
    result.step = 'offline restart after a partial directory refresh';
    result.offlineGets = [];
    offlineGateway = true;
    await page.goto(origin + '/', { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(s => document.querySelector(s)?.offsetWidth > 0, {timeout: 10000}, owner);
    const restored = await capture('owner-offline');
    result.catalog.restored = restored.cards.length;
    assert.ok(result.offlineGets.includes('/api/v2/devices'));
    assert.equal(restored.cards.length, 1);
    assert.ok(restored.cards[0].includes(name));
    await tap(owner);
    await waitVisible('app-device app-page-layout-panel .cell');
    const cold = await capture('owner-panel-offline');
    assert.ok(cold.savedBanner);
    assert.deepEqual(cold.errors, []);
    assert.deepEqual(cold.cells.map(t => t.replace(/\s/g, '')), ['颗粒物—', '室温—']);
    result.catalog.readOnlyPanel = true;
    await tap('app-device ion-back-button');
    await waitVisible(owner);
  }
  const waitText = (selector, part) => page.waitForFunction((s, p) =>
    Array.from(document.querySelectorAll(s)).some(e =>
      e.offsetHeight && !e.closest('.ion-page-hidden') && e.innerText.includes(p)), {}, selector, part);
  if (testFirst) {
    result.step = 'create one synthetic device from the key guide';
    await page.goto(origin + '/guide/key', { waitUntil: 'domcontentloaded' });
    await waitVisible('#key-device-name');
    await page.type('#key-device-name', newDevice.name);
    await tap('.key-form .primary-action');
    await waitVisible('.key-result .complete-action');
    await tap('.key-result .complete-action');
    await waitVisible('app-first-panel-guide .invite .accent');
    await page.evaluate(() => document.addEventListener('ionModalDidPresent', () => {
      window.guideShown = true;
    }, { once: true }));
    await tap('app-first-panel-guide .invite .accent');
    await page.waitForFunction(() => window.guideShown);
    const dialog = 'ion-modal.first-panel ';
    await waitVisible(dialog + '.walkthrough');
    // This fixture has no broker. The app must label the fallback clearly.
    await waitText(dialog + '.sample-caption', '内置示例');
    const examples = () => page.$$eval('.tile-label', labels => labels.map(n => n.textContent));
    const initial = await examples();
    assert.ok(initial.length > 1);
    result.step = 'swap the two demonstration positions';
    await tap(dialog + '.demo');
    await waitVisible(dialog + '.tiles.moved');
    assert.deepEqual(await examples(), initial.slice().reverse());
    if (!testHistory) {
      result.step = 'reopen the walkthrough on the existing device without creating a second one';
      await tap(dialog + 'header button');
      await page.waitForFunction(() => !document.querySelector('app-first-panel-guide'));
      result.step = 'open the active device theme picker from the header';
      await page.evaluate(() => document.addEventListener('ionModalDidPresent', () => {
        window.pickerShown = true;
      }, { once: true }));
      await tap('app-device:not(.ion-page-hidden) ion-button[title="设备主题"]');
      await page.waitForFunction(() => window.pickerShown);
      result.step = 'check that the eligible owner can reopen the guide';
      await waitVisible('ion-modal.device-theme-modal .theme-replay');
      await page.evaluate(() => {
        document.addEventListener('ionModalDidDismiss', e => { window.dismissRole = e.detail.role; }, { once: true });
        document.addEventListener('ionModalDidPresent', () => { window.replayShown = true; }, { once: true });
      });
      await tap('ion-modal.device-theme-modal .theme-replay');
      result.step = 'wait for the theme picker to close';
      await page.waitForFunction(() => window.dismissRole === 'replay-guide');
      result.step = 'check the replay modal after the picker dismissed';
      await page.waitForFunction(() => window.replayShown);
      await waitVisible(dialog + '.walkthrough');
      await waitText(dialog + '.sample-caption', '内置示例');
      assert.deepEqual(await examples(), initial);
      assert.equal(await page.$('app-first-panel-guide .invite'), null);
      assert.equal(result.create, 1);
      assert.equal(result.reveal, 1);
      result.guideReplay = true;
    }
    result.step = 'open the 2.0 editor with the modern home selected';
    await tap(dialog + 'footer .primary');
    await waitVisible(dialog + '.choices button:nth-child(2)');
    await tap(dialog + '.choices button:nth-child(2)');
    assert.equal(await page.$eval(dialog + '.choices button:nth-child(2)', el => el.getAttribute('aria-pressed')), 'true');
    await tap(dialog + 'footer .primary');
    await waitText(dialog + 'h2', '主页也能单独选');
    assert.equal(await page.$eval(dialog + '.choices button:first-child', el => el.getAttribute('aria-pressed')), 'true');
    await tap(dialog + 'footer .primary');
    await waitVisible('app-imported-layout .save-layout');
    assert.equal(await page.evaluate(() => !!document.querySelector('app-panel-editor')), false);
    // The illustrative fallback is not evidence of a real manifest.
    assert.equal(await page.$('app-imported-layout button.use-example'), null);
    assert.equal(result.create, 1);
    assert.equal(result.reveal, 1);
    if (testHistory) {
      result.step = 'paste historical fields into a new original panel without querying during edit';
      const editor = 'app-device:not(.ion-page-hidden) app-imported-layout ';
      const paste = editor + '.draft-paste app-original-layout-paste';
      const chart = editor + 'app-original-history';
      await tap(paste + ' summary');
      const chartFields = testSeries
        ? { series: [{ key: 'temperature', label: '室温', color: '#2487d2' },
          { key: 'pm25', label: '颗粒物', color: '#188363' }] }
        : { key0: 'temperature', t0: '室温', key1: 'pm25', t1: '颗粒物', clr: '#2487d2', clr1: '#188363' };
      const source = JSON.stringify({ dashboard: [{ type: 'cha', key: 'plot', x: 0, y: 0, cols: 8, rows: 5,
        ...chartFields }] });
      await page.type(paste + ' .paste-source', source);
      await tap(paste + ' .parse-paste');
      await tap(paste + ' .confirm-paste');
      await waitText(chart, '颗粒物');
      assert.equal(await page.$eval(chart + ' select', el => el.disabled), true);
      await tap(editor + '.save-layout');
      result.step = 'restore the chart on save, waiting for readable fields';
      await waitVisible(chart + ' select:enabled');
      assert.equal(result.chartReads, undefined);
      result.step = 'draw only the selected state history and switch metric';
      await page.select(chart + ' select', 'hour');
      await waitText(chart, '21°C');
      const points = () => page.$eval(chart + ' polyline', line => line.getAttribute('points').split(' ').length);
      assert.equal(await points(), 7);
      await tap(chart + ' .keys button:nth-child(2)');
      await waitText(chart, '13µg/m³');
      assert.equal(await points(), 4);
      assert.deepEqual(result.chartReads, ['temperature', 'pm25']);
      const bounds = await page.$eval(chart, el => {
        const svg = el.querySelector('svg').getBoundingClientRect();
        const select = el.querySelector('select').getBoundingClientRect();
        return [svg.width, svg.height, select.right, innerWidth];
      });
      assert.ok(bounds[0] > 160 && bounds[1] > 30 && bounds[2] <= bounds[3]);
      result.step = 'return to this page’s live samples without replaying a cloud request';
      await page.select(chart + ' select', 'live');
      await waitText(chart, '暂无历史记录');
      assert.equal(await page.$(chart + ' svg'), null);
      assert.equal(result.chartReads.length, 2);
    }
  }
  if (testPaste) {
    result.step = 'open a pasted invitation from home without accepting it';
    await page.evaluate(() => document.addEventListener('ionAlertDidPresent', () => {
      window.pasteShown = true;
    }, { once: true }));
    await tap('#device-add-menu-trigger');
    await waitVisible('.device-add-menu button:nth-child(3)');
    await tap('.device-add-menu button:nth-child(3)');
    await waitVisible('ion-alert input');
    await page.waitForFunction(() => window.pasteShown);
    const link = (consolePaste ? 'diandeng://console/' : 'diandeng://share/') + pastedCode;
    if (autoPaste) {
      result.step = 'paste a complete link into the active Ionic prompt without tapping Open';
      // Emulate the input events at the real Ionic field. Never read the OS clipboard.
      await page.$eval('ion-alert input', (field, link, legacy) => {
        field.focus();
        const transfer = new DataTransfer();
        transfer.setData('text/plain', link);
        const didPaste = field.dispatchEvent(new ClipboardEvent('paste', {
          bubbles: true, cancelable: true, clipboardData: transfer,
        }));
        if (!didPaste) throw new Error('paste was consumed before field insertion');
        field.value = link;
        field.dispatchEvent(legacy ? new Event('input', { bubbles: true })
          : new InputEvent('input', { bubbles: true, inputType: 'insertFromPaste', data: link }));
      }, chatPaste ? '分享给你：' + link + '。' : link, legacyPaste);
      if (chatPaste) {
        result.step = 'a forwarded message must wait for the manual Open button';
        await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
        assert.equal(await page.$eval('ion-alert input', el => el.value), '分享给你：' + link + '。');
        assert.equal(result.pastePreview, undefined);
        assert.equal(result.consoleViews, undefined);
        assert.equal(await page.evaluate(() => location.pathname), '/share-manager');
        await tap('ion-alert .alert-button:not(.alert-button-role-cancel)');
        result.chatConfirmed = true;
      }
    } else {
      result.step = 'type the synthetic link and keep manual confirmation';
      await page.type('ion-alert input', link);
      assert.equal(await page.$eval('ion-alert input', el => el.value.length), link.length);
      assert.equal(result.pastePreview, undefined);
      await tap('ion-alert .alert-button:not(.alert-button-role-cancel)');
    }
    if (consolePaste) {
      result.step = 'display the public console as a viewer without claiming an invitation';
      await waitText('app-shared-console .name', '多人查看样例');
      await waitText('app-shared-console .state', '仅查看');
      assert.equal(result.memberChecks, 1);
      assert.equal(result.consoleViews, 1);
      assert.equal(result.streamRequested, true);
      assert.equal(result.pastePreview, undefined);
      if (testBookmark) {
        const viewer = 'app-shared-console:not(.ion-page-hidden)';
        const list = 'app-share-manager:not(.ion-page-hidden) .local-bookmarks';
        result.step = 'offer explicit local-only saving, then cancel removal';
        await waitVisible(viewer + ' .bookmark-add');
        assert.equal(!!(await page.$(viewer + ' .bookmark-saved')), false);
        await tap(viewer + ' .bookmark-add');
        await waitVisible(viewer + ' .bookmark-saved');
        await tap(viewer + ' .bookmark-manage');
        await tap(viewer + ' .bookmark-cancel');
        await waitVisible(viewer + ' .bookmark-saved');
        result.step = 'reopen the saved public view without a membership grant';
        await tap(viewer + ' ion-back-button');
        await waitText(list + ' a strong', '多人查看样例');
        await tap(list + ' a.device-row');
        await waitVisible(viewer + ' .bookmark-saved');
        assert.equal(result.consoleViews, 2);
        assert.equal(result.memberChecks, 2);
        result.step = 'remove the bookmark locally, leaving the current read-only session intact';
        await tap(viewer + ' .bookmark-manage');
        await tap(viewer + ' .bookmark-confirm-remove');
        await waitVisible(viewer + ' .bookmark-add');
        await waitText(viewer + ' .state', '仅查看');
        await tap(viewer + ' ion-back-button');
        await waitVisible(list + ' .empty-state');
        assert.equal(await page.$(list + ' .device-row'), null);
        assert.equal(result.pastePreview, undefined);
        result.bookmark = 'local add, cancel, reopen, confirm removal';
      }
    } else {
      await waitText('.invitation-page #device-title', '分享预览样例');
      assert.equal(await page.evaluate(() => location.pathname + location.search + location.hash), '/share-invitation');
      assert.equal(result.pastePreview, 1);
    }
    result.step = 'dismiss the sharing prompt without accepting an invitation';
    await page.waitForFunction(() => !document.querySelector('ion-alert'));
    if (testExisting) {
      result.step = 'open an existing grant without using another invitation';
      const actions = '.invitation-page .invitation-actions';
      await waitText(actions, '直接进入设备');
      if (testAccepted) assert.equal((await page.$$(actions + ' ion-button')).length, 1);
      else await waitText(actions, '接受并用掉邀请');
      // The refreshed fixture directory no longer lists the shared device.
      // Opening must fail closed, with no accept/decline or second preview.
      await tap(actions + ' ion-button');
      await waitText(actions + ' .open-error', '暂时无法确认');
      assert.equal(result.pastePreview, 1);
      assert.equal(await page.evaluate(() => location.pathname), '/share-invitation');
    }
    assert.equal(await page.evaluate(() => document.body.innerText.includes('A'.repeat(43))), false);
  }
  if (migration) {
    const { first, second, stats } = migration;
    const source = 'app-legacy-import-cards a.source';
    const detail = 'app-legacy-device-migration:not(.ion-page-hidden)';
    const info = detail + ' .device-info:not([hidden])';
    const title = first.snapshot.displayName;
    const migrationScreens = checked(fs.mkdtempSync(path.join(cache, 'webview80-migration-screens-')));
    result.migrationScreens = migrationScreens;
    const oldBoard = detail + ' .device-box > app-original-board';
    result.step = 'migration profile';
    await tap('ion-tab-button[tab=profile]');
    await tap('.profile-menu-group button .fa-file-import');
    await page.waitForFunction(() => document.querySelector('.wizard input[name=phone]')
      || document.querySelector('.import-another'));
    if (await page.$('.import-another')) await tap('.import-another');
    await waitVisible('.wizard input[name=phone]');
    await waitText('.migration-title', '点灯2.0旧版设备迁入');
    await waitText('.wizard .destination', '迁入到');
    assert.equal(await page.$eval('.wizard .destination', el => el.getAttribute('href')), '/home/profile');
    assert.match(await page.$eval('.wizard .sync-hint', el => el.innerText), /全部自有设备/);
    await page.type('.wizard input[name=phone]', '10000000000');
    await page.type('.wizard input[name=password]', 'fixture-only');
    await tap('.wizard button[type=submit]');
    result.step = 'choose one theme for every imported source';
    await waitVisible('.wizard .theme-options');
    assert.equal(await page.$('ion-modal .sheet a.source'), null);
    assert.equal(await page.$eval('.steps li:nth-child(4)', el => el.getAttribute('aria-current')), 'step');
    const checkTheme = async value => {
      assert.equal(await page.$eval('.wizard .theme-options input:checked', el => el.value), value);
      for (const kind of ['home', 'device']) {
        await waitVisible('.theme-previews [data-preview="' + kind + '"]');
      }
      assert.equal((await page.$$('.theme-previews [data-preview]')).length, 2);
      assert.equal(await page.$eval('.theme-previews', el => el.classList.contains('classic')), value === 'legacy');
      await page.waitForFunction(style => ['home', 'device'].every(kind => {
        const img = document.querySelector('.theme-previews [data-preview="' + kind + '"] img');
        return img?.complete && img.naturalWidth === 720 && img.naturalHeight === 1440 &&
          img.currentSrc.endsWith('/img/legacy-import/' + style + '-' + kind + '.png');
      }), {}, value === 'legacy' ? 'classic' : 'modern');
    };
    await checkTheme('legacy');
    const choiceRects = await page.$$eval('.wizard .theme-options label', labels =>
      labels.map(el => [el.offsetTop, el.offsetWidth, el.querySelector('input').offsetWidth]));
    assert.equal(choiceRects.length, 2);
    assert.equal(choiceRects[0][0], choiceRects[1][0]);
    assert.ok(choiceRects.every(([, width, radio]) => width >= 120 && radio <= 20));
    await tap('.wizard .theme-options label:nth-of-type(2)');
    await checkTheme('modern');
    await page.screenshot({ path: path.join(migrationScreens, 'migration-modern.png') });
    await tap('.theme-previews [data-preview="device"]');
    await waitVisible('.picture-view .close-picture');
    assert.equal(await page.$eval('.picture-view img', img => img.src.endsWith('/modern-device.png')), true);
    await page.waitForFunction(() => document.querySelector('.picture-view img')?.naturalWidth === 720);
    await page.screenshot({ path: path.join(migrationScreens, 'migration-detail.png') });
    await tap('.picture-view .close-picture');
    await page.waitForFunction(() => !document.querySelector('.picture-view'));
    assert.equal(stats.create, 0);
    await checkTheme('modern');
    await tap('.wizard .theme-options label:first-of-type');
    await checkTheme('legacy');
    await page.screenshot({ path: path.join(migrationScreens, 'migration-step4.png') });
    await tap('.wizard button.primary');
    await page.waitForFunction(() => location.pathname === '/home/device');
    await waitText(source, title);
    await waitText(source, second.snapshot.displayName);
    assert.equal(stats.preview, 1);
    assert.equal(stats.sync, 1);
    assert.equal(stats.create, 0);
    await page.screenshot({ path: path.join(migrationScreens, 'migration-home.png') });
    await tap(source + '[href$="' + first.sourceId + '"]');
    result.step = 'original layout from wizard';
    const waitForOriginal = () => migrateBlank
      ? waitText(detail + ' .device-box', '这里还没有组件') : waitText(oldBoard, '旧版温度');
    await waitForOriginal();
    assert.equal(stats.create, 0);
    await waitVisible(detail + ' .get-key');
    await page.screenshot({ path: path.join(migrationScreens, 'migration-pending.png') });
    await tap(detail + ' button.more');
    await waitText(detail + ' .original-menu', '获取网络接入授权码');
    assert.doesNotMatch(await page.$eval(detail + ' .original-menu', el => el.innerText), /切换旧版\s*2\.0/);
    await tap(detail + ' .original-menu button:last-child');
    await waitText(info, '设备资料');
    result.step = 'paste, cancel and preview a ZIPSON layout inside device info';
    const paste = info + ' app-original-layout-paste';
    const draft = '{¨dashboard¨|{¨type¨¨tex¨¨key¨¨temp¨¨t0¨¨当前温度¨¨cols¨Í¨rows¨Ê´x´É´y´É}÷}';
    await tap(paste + ' summary');
    // Original 2.0 entry example, including ZIPSON back-references, not translated JSON.
    const sample = '{¨config¨{¨headerColor¨¨transparent¨¨headerStyle¨¨light¨¨background¨{¨img¨¨assets/img/headerbg.jpg¨¨isFull¨«}}¨dashboard¨|{¨type¨¨btn¨¨ico¨¨fal fa-power-off¨¨mode¨É¨t0¨¨点我开关灯¨¨t1¨¨文本2¨¨bg¨É¨cols¨Ë¨rows¨Ë¨key¨¨btn-abc¨´x´Ï´y´Ê¨speech¨|÷¨lstyle¨É}{ßA¨tex¨ßF¨blinker入门示例¨ßHßIßJËßC´´ßKÍßLÊßM¨tex-272¨´x´É´y´ÉßO|÷ßPÊ¨clr¨¨#FFF¨}{ßA¨num¨ßF¨点击按键¨ßC¨fal fa-comment-dots¨ßT¨#389BEE¨¨min¨É¨max¨¢1c¨uni¨´次´ßJÉßKËßLËßM¨num-abc¨´x´É´y´ÊßO|÷}{ßAßBßC¨fal fa-pencil-alt¨ßEÉßF¨点我计数¨ßHßIßJÉßKËßLËßM¨btn-123¨´x´Í´y´ÊßO|÷ßPÉßT¨#595959¨}÷}';
    const pastedBoard = paste + ' .paste-canvas app-original-board';
    await page.type(paste + ' .paste-source', sample);
    await tap(paste + ' .parse-paste');
    await waitText(pastedBoard, '点我开关灯');
    const tileGeometry = async board => {
      await page.waitForFunction(s => {
        // Ionic can display the title while the whole route is still sliding.
        // At a fractional X offset Chrome 80 can report a 159.5px tile as
        // 159.49998px. Compare the same exact pixels once the route is at rest.
        const host = document.querySelector(s)?.closest('app-legacy-device-migration');
        if (host && (host.matches('.ion-page-hidden, .ion-page-invisible')
          || getComputedStyle(host).transform !== 'none')) return false;
        const tiles = document.querySelectorAll(s + ' gridster-item');
        return tiles.length === 4 && Array.from(tiles).every(node => node.offsetWidth && node.offsetHeight);
      }, {}, board);
      return page.$eval(board, root => {
        const origin = root.getBoundingClientRect();
        return Array.from(root.querySelectorAll('gridster-item'), node => {
          const rect = node.getBoundingClientRect();
          return [node.dataset.key, ...[rect.left - origin.left, rect.top - origin.top, rect.width, rect.height].map(Math.round)];
        });
      });
    };
    const headingInk = board => page.$eval(board + ' [data-key="tex-272"] widget-text .title',
      el => getComputedStyle(el).color);
    const sampleGeometry = await tileGeometry(pastedBoard);
    const previewInk = await headingInk(pastedBoard);
    assert.equal(previewInk, 'rgb(51, 51, 51)');
    assert.deepEqual(sampleGeometry.map(tile => tile[0]), ['btn-abc', 'tex-272', 'num-abc', 'btn-123']);
    assert.equal(sampleGeometry[0][1] > sampleGeometry[3][1], true);
    assert.equal(sampleGeometry[1][2] < sampleGeometry[3][2], true);
    await tap(paste + ' .confirm-paste');
    await waitText(oldBoard, '点我开关灯');
    assert.deepEqual(await tileGeometry(oldBoard), sampleGeometry);
    assert.equal(await headingInk(oldBoard), previewInk);
    await tap(detail + ' .cancel-layout');
    await waitForOriginal();
    result.pasteSample = sampleGeometry;
    const testSettings = !migrateBlank && !reopenOffline;
    const openConfig = async () => {
      await tap(detail + ' button.more');
      await waitText(detail + ' .open-config', '界面配置');
      await tap(detail + ' .open-config');
      await waitText(detail + ' .legacy-settings h2', '配置导出');
      await waitVisible(detail + ' .configzone');
      await waitText(detail + ' .ieconfig .btn40', '更新配置');
      return page.$eval(detail + ' .configzone', el => el.value);
    };
    const closeConfig = async () => {
      await tap(detail + ' .menu-dismiss');
      await waitVisible(detail + ' .open-config');
      await tap(detail + ' .menu-dismiss');
      await waitVisible(detail + ' .quick-edit');
    };
    if (testSettings) {
      result.step = '2.0 settings export, invalid text, direct update, and readback';
      const field = detail + ' .configzone';
      const update = detail + ' .ieconfig .btn40';
      const replace = async text => {
        await page.focus(field);
        await page.keyboard.down('Control');
        await page.keyboard.press('a');
        await page.keyboard.up('Control');
        await page.type(field, text);
        assert.equal(await page.$eval(field, el => el.value), text);
        await tap(update);
      };
      const initial = await openConfig();
      assert.ok(initial.includes('旧版温度') && !initial.startsWith('{"'));
      const dimensions = await page.$eval(field, el => {
        const rect = el.getBoundingClientRect(), button = el.parentElement.querySelector('button').getBoundingClientRect();
        return { width: Math.round(rect.width), height: Math.round(rect.height),
          fit: rect.x >= 0 && rect.right <= innerWidth && rect.bottom < button.top && button.bottom <= innerHeight };
      });
      assert.equal(dimensions.fit, true);
      await replace('{broken');
      await waitText(detail + ' .ieconfig [role=alert]', '原布局已保留');
      await closeConfig();
      await waitForOriginal();
      assert.equal(await openConfig(), initial);
      await replace(sample);
      await waitText(detail + ' .ieconfig [role=status]', '配置已更新');
      await closeConfig();
      await waitText(oldBoard, '点我开关灯');
      assert.deepEqual(await tileGeometry(oldBoard), sampleGeometry);
      await tap(detail + ' .quick-edit');
      await waitVisible(detail + ' .cancel-layout');
      await tap(detail + ' .cancel-layout');
      const roundTrip = await openConfig();
      assert.ok(roundTrip.includes('btn-abc') && roundTrip.includes('tex-272') && roundTrip.includes('num-abc')
        && roundTrip.includes('btn-123'));
      result.step = 'import horizontal and vertical Dashboard sliders with a private picture offer';
      const privateImage = 'https://garden.example.invalid/bed.jpg?private=demo';
      await replace(JSON.stringify({
        config: { background: { img: privateImage, isFull: true } },
        dashboard: [
          { type: 'sli', dir: 'x', tex: '测试', clr: '#389BEE', min: 0, max: 100, cols: 4, rows: 2, key: 'num-abc', x: 0, y: 4 },
          { type: 'sli', dir: 'y', tex: '测试', clr: '#ff4f4f', min: 0, max: 100, cols: 2, rows: 4, key: 'num-abc', x: 4, y: 2 },
        ],
      }));
      await waitText(detail + ' .ieconfig [role=status]', '使用原背景');
      await closeConfig();
      await waitVisible(oldBoard + ' .dashboard-slider.vertical');
      await page.waitForFunction(s => {
        const a = document.querySelectorAll(s + ' .dashboard-slider');
        return a.length === 2 && a[0].offsetWidth > a[0].offsetHeight && a[1].offsetHeight > a[1].offsetWidth;
      }, {}, oldBoard);
      const sliders = await page.$$eval(oldBoard + ' .dashboard-slider', list => Array.from(list, el => ({
        vertical: el.classList.contains('vertical'), readOnly: el.closest('fieldset')?.disabled,
        label: el.querySelector('.text')?.textContent.trim(),
        fits: Array.from(el.querySelectorAll('.bar:first-child span')).every(span => {
          const r = span.getBoundingClientRect(), p = el.getBoundingClientRect();
          return r.width && r.height && r.left >= p.left - 1 && r.right <= p.right + 1 && r.top >= p.top - 1 && r.bottom <= p.bottom + 1;
        }),
      })));
      assert.deepEqual(sliders, [false, true].map(vertical => ({ vertical, readOnly: true, label: '测试', fits: true })));
      await tap(detail + ' .quick-edit');
      await tap(detail + ' .edit-background');
      const offer = detail + ' app-original-background-picker';
      await waitText(offer + ' .original-picture', 'garden.example.invalid');
      await tap(offer + ' .use-original');
      await waitVisible(offer + ' .preview-original');
      assert.equal(await page.$eval(detail, el => !!el.querySelector('img[src*="garden.example.invalid"]')), false);
      await tap(offer + ' .skip-original');
      await tap(offer + ' .actions button:first-child');
      await tap(detail + ' .cancel-layout');
      const exported = await openConfig();
      assert.ok(exported.includes('sli') && !exported.includes('garden.example.invalid'));
      result.originalSlidersAndOffer = sliders;
      await replace(initial);
      await waitText(detail + ' .ieconfig [role=status]', '配置已更新');
      await closeConfig();
      await waitForOriginal();
      result.zipsonSettings = { ...dimensions, readback: true, restored: true };
    }
    await tap(detail + ' button.more');
    await tap(detail + ' .original-menu button:last-child');
    await tap(paste + ' summary');
    await page.type(paste + ' .paste-source', draft);
    await tap(paste + ' .parse-paste');
    const boundsOfTile = async board => {
      await page.waitForFunction(s => {
        const tile = document.querySelector(s + ' gridster-item');
        return tile && tile.offsetWidth > 0 && tile.offsetHeight > 0;
      }, {}, board);
      return page.$eval(board, b => {
        const tile = b.querySelector('gridster-item').getBoundingClientRect();
        return [b.offsetWidth, Math.round(tile.width), Math.round(tile.height)];
      });
    };
    await waitText(pastedBoard, '当前温度');
    assert.equal(await page.$eval(pastedBoard, b => b.hasAttribute('inert') && !b.querySelector('.original-handle')), true);
    assert.equal(stats.create, 0);
    await tap(paste + ' .paste-list summary');
    await waitText(paste + ' ul', '当前温度');
    await tap(paste + ' .cancel-paste');
    assert.equal(!!(await page.$(paste + ' .confirm-paste')), false);
    assert.equal(await page.$(pastedBoard), null);
    assert.equal(await page.$eval(paste + ' .paste-source', el => el.value), draft);
    await tap(paste + ' .parse-paste');
    await waitText(pastedBoard, '当前温度');
    const beforePaste = await boundsOfTile(pastedBoard);
    await tap(paste + ' .confirm-paste');
    await waitText(oldBoard, '当前温度');
    const afterPaste = await boundsOfTile(oldBoard);
    assert.deepEqual(afterPaste, beforePaste);
    result.pasteTile = afterPaste;
    await tap(detail + ' .cancel-layout');
    await waitForOriginal();
    await tap(detail + ' button.more');
    await tap(detail + ' .original-menu button:last-child');
    await tap(paste + ' summary');
    await page.type(paste + ' .paste-source', draft);
    await tap(paste + ' .parse-paste');
    await tap(paste + ' .confirm-paste');
    await waitText(oldBoard, '当前温度');
    result.step = 'protect a second layout when save is pressed before paste confirmation';
    const inline = detail + ' .draft-paste app-original-layout-paste';
    await tap(inline + ' summary');
    const replacement = draft.replace('当前温度', '待确认温度');
    await page.type(inline + ' .paste-source', replacement);
    await tap(inline + ' .parse-paste');
    await waitText(inline + ' .paste-canvas app-original-board', '待确认温度');
    await waitText(oldBoard, '当前温度');
    assert.deepEqual(await boundsOfTile(inline + ' .paste-canvas app-original-board'), beforePaste);
    await tap(inline + ' .paste-list summary');
    await waitText(inline + ' ul', '待确认温度');
    await tap(inline + ' summary');
    await tap(detail + ' .save-layout');
    await waitText(inline + ' .paste-warning', '尚未保存');
    await waitVisible(inline + ' .confirm-paste');
    assert.equal(await page.$eval(inline + ' .paste-source', el => el.value), replacement);
    await waitText(oldBoard, '当前温度');
    await tap(inline + ' .discard-paste');
    assert.equal(await page.$eval(inline + ' .paste-source', el => el.value), '');
    await waitText(oldBoard, '当前温度');
    result.pasteGuard = true;
    if (testSettings) await migration.exercisePasteGuards({ page, result, tap, waitVisible, waitText, detail, oldBoard, inline, draft });
    result.step = 'save the current custom URL without previewing an older image';
    await tap(detail + ' .edit-background');
    const picker = detail + ' app-original-background-picker';
    const image = origin + '/img/legacy-import/account.webp';
    await waitVisible(picker + ' input');
    // The preset photos occupy only the top of the portrait thumbnails.
    // A centered crop can hide the entire photo while the rest of the dialog still works.
    const thumbnails = await page.$$eval(picker + ' .item img', async images => {
      await Promise.all(images.map(img => img.decode()));
      return images.map(img => {
        const { width, height } = img.getBoundingClientRect();
        const photoHeight = width * img.naturalHeight / img.naturalWidth;
        return { width, height, photoHeight };
      });
    });
    assert.equal(thumbnails.length, 12);
    assert.ok(thumbnails.every(t => t.width > 0 && t.height > 0 &&
      Math.abs(t.photoHeight - t.height) < 1), 'Show the full portrait preview, including its header');
    result.backgroundPresets = thumbnails.length;
    await page.waitForFunction(s => {
      const form = document.querySelector(s + ' .custom-picture');
      if (!form) return false;
      const input = form.querySelector('input').getBoundingClientRect();
      const button = form.querySelector('button').getBoundingClientRect();
      return input.width > 100 && input.right + 4 <= button.left && button.right <= innerWidth;
    }, {}, picker);
    if (onlyBackground) {
      result.step = 'keep the background picker and previous image on a broken picture';
      const broken = origin + '/img/legacy-import/unreadable.webp';
      const previous = await page.$eval(detail, el => el.querySelector('.device-bg img')?.src || '');
      await page.type(picker + ' input', broken);
      await tap(picker + ' .actions button:last-child');
      await waitVisible(picker + ' [role="alert"]');
      assert.equal(await page.$eval(picker + ' input', field => field.value), broken);
      assert.equal(await page.$eval(detail, el => el.querySelector('.device-bg img')?.src || ''), previous);
      assert.equal(result.badPictureReads, 1);
      await page.$eval(picker + ' input', field => {
        field.value = '';
        field.dispatchEvent(new Event('input', { bubbles: true }));
      });
      result.step = 'replace the bad address and confirm a valid image directly';
    }
    await page.type(picker + ' input', image);
    await tap(picker + ' .actions button:last-child');
    const loaded = async (img, full, container = detail) => {
      await page.waitForFunction((s, src) => {
        const e = document.querySelector(s + ' .device-bg img');
        // A decoded image can still have a full-size box while the backdrop directive hides it.
        if (!e || e.src !== src || !e.complete || !e.naturalWidth || !e.naturalHeight ||
            !e.closest('.device-page.image-ready') || getComputedStyle(e).visibility !== 'visible') return false;
        // The picker reveals the top of the editor. Allow a partially scrolled page on return.
        const box = e.getBoundingClientRect();
        return box.bottom > 0 && box.top < innerHeight && box.right > 0 && box.left < innerWidth;
      }, {}, container, img);
      const box = await page.$eval(container + ' .device-bg img', e => {
        const b = e.getBoundingClientRect();
        return { width: b.width, height: b.height, top: b.top, viewport: innerWidth };
      });
      assert.ok(box.width >= box.viewport - 1 && box.width <= box.viewport + 1, JSON.stringify(box));
      assert.ok(full ? box.height >= 719 : box.height > 80 && box.height < 240, JSON.stringify(box));
      return box;
    };
    const custom = await loaded(image, true);
    await tap(detail + ' .save-layout');
    await waitVisible(detail + ' .get-key');
    // The unedited caption is a prefix of the edited one. Match the single title exactly on reopen.
    const savedCaption = testSettings ? '当前温度读数' : '当前温度';
    const waitForSavedCaption = board => page.waitForFunction((s, expected) => {
      const titles = document.querySelectorAll(s + ' widget-text .title');
      return titles.length === 1 && titles[0].offsetHeight && !titles[0].closest('.ion-page-hidden')
        && titles[0].innerText.trim() === expected;
    }, {}, board, savedCaption);
    if (testSettings) {
      result.step = 'round-trip an exported layout without stripping the custom picture';
      const exported = await openConfig();
      const zone = detail + ' .configzone';
      assert.ok(exported.includes('当前温度') && !exported.includes('account.webp'));
      await page.$eval(zone, el => {
        el.value = el.value.replace('当前温度', '当前温度读数');
        el.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await tap(detail + ' .ieconfig .btn40');
      await waitText(detail + ' .ieconfig [role=status]', '配置已更新');
      await closeConfig();
      await waitForSavedCaption(oldBoard);
      await loaded(image, true);
      result.preservedCustomPicture = true;
    }
    await waitForSavedCaption(oldBoard);
    await tap(detail + ' ion-back-button');
    result.step = 'return home after picking a theme';
    await page.waitForFunction(() => location.pathname === '/home/device');
    await waitText(source, title);
    await waitText(source, second.snapshot.displayName);
    await waitText('.device-count', '共 3 个设备');
    const ordered = () => page.evaluate((card, source) => {
      const visible = s => Array.from(document.querySelectorAll(s))
        .filter(n => n.offsetHeight && !n.closest('.ion-page-hidden'));
      const active = visible(card), pending = visible(source);
      const count = visible('.device-count')[0];
      const boxes = rows => rows.map(el => el.getBoundingClientRect());
      return { active: active.length, pending: pending.length,
        after: boxes(active).every(a => boxes(pending).every(b => a.bottom <= b.top + 1)),
        footer: boxes(pending).every(b => b.bottom <= count.getBoundingClientRect().top + 1) };
    }, card, source);
    assert.deepEqual(await ordered(), { active: 1, pending: 2, after: true, footer: true });
    result.step = onlyBackground ? 'save a picture on an otherwise empty layout' : 'paste a local ZIPSON canvas for a pending import with no layout';
    const garden = source + '[href$="' + second.sourceId + '"]';
    await tap(garden);
    await waitText(detail + ' .device-box', '这里还没有组件');
    await tap(detail + ' button.more');
    const gardenPicture = origin + '/assets/img/bg/1.jpg';
    if (onlyBackground) {
      await tap(detail + ' button.edit-layout');
      await tap(detail + ' .edit-background');
      await tap(picker + ' .item[aria-label="顶部背景 1"]');
      await tap(picker + ' .actions button:last-child');
      await loaded(gardenPicture, false);
    } else {
      await tap(detail + ' .original-menu button:last-child');
      await tap(paste + ' summary');
      await page.type(paste + ' .paste-source', draft.replace('当前温度', '花园温度'));
      await tap(paste + ' .parse-paste');
      await tap(paste + ' .confirm-paste');
      await waitText(oldBoard, '花园温度');
    }
    await tap(detail + ' .save-layout');
    await waitVisible(detail + ' .get-key');
    await tap(detail + ' ion-back-button');
    await waitText(garden, second.snapshot.displayName);
    await tap(garden);
    if (onlyBackground) await loaded(gardenPicture, false);
    else await waitText(oldBoard, '花园温度');
    assert.equal(stats.create, 0);
    result.pendingCanvasReopened = true;
    if (testSettings) {
      const originalTitle = 'blinker入门示例';
      const editedTitle = '花园//照明';
      const heading = ' gridster-item[data-key="tex-272"]';
      const checkGarden = async (board, expected) => {
        await page.waitForFunction((s, text) => {
          const title = document.querySelector(s);
          return title && title.offsetWidth && title.offsetHeight && !title.closest('.ion-page-hidden')
            && title.innerText.trim() === text;
        }, {}, board + heading + ' widget-text .title', expected);
        assert.deepEqual(await tileGeometry(board), sampleGeometry);
      };
      const previewGarden = async (text, expected) => {
        await tap(detail + ' button.more');
        await tap(detail + ' .original-menu button:last-child');
        await tap(paste + ' summary');
        const input = paste + ' .paste-source';
        await waitVisible(input);
        // Exercise the App's textarea with in-memory paste data only.
        await page.$eval(input, (field, value) => {
          field.focus();
          const data = new DataTransfer();
          data.setData('text/plain', value);
          if (!field.dispatchEvent(new ClipboardEvent('paste', {
            bubbles: true, cancelable: true, clipboardData: data,
          }))) throw new Error('layout paste cancelled before insertion');
          field.value = value;
          field.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertFromPaste', data: value }));
        }, text);
        await tap(paste + ' .parse-paste');
        await checkGarden(pastedBoard, expected);
        assert.ok(await page.$eval(pastedBoard, b => b.hasAttribute('inert') && !b.querySelector('.original-handle')));
        const decoded = JSON.parse(await page.$eval(paste + ' .parsed-json', field => field.value));
        assert.deepEqual(decoded.dashboard.map(w => [w.type, w.key, w.t0, w.x, w.y, w.cols, w.rows]), [
          ['btn', 'btn-abc', '点我开关灯', 6, 1, 2, 2],
          ['tex', 'tex-272', expected, 0, 0, 4, 1],
          ['num', 'num-abc', '点击按键', 0, 1, 2, 2],
          ['btn', 'btn-123', '点我计数', 4, 1, 2, 2],
        ]);
      };
      result.step = 'paste and save the original four-tile ZIPSON on the garden card';
      await previewGarden(sample, originalTitle);
      await tap(paste + ' .confirm-paste');
      await checkGarden(oldBoard, originalTitle);
      await tap(detail + ' .save-layout');
      await waitVisible(detail + ' .quick-edit');
      const beforeEdit = await openConfig();
      assert.ok(beforeEdit.includes(originalTitle));
      await closeConfig();

      result.step = 'edit the saved garden title through the widget properties';
      await tap(detail + ' .quick-edit');
      await tap(oldBoard + heading + ' .original-handle');
      const titleField = detail + ' .properties input[name=title]';
      await waitVisible(titleField);
      assert.equal(await page.$eval(titleField, input => input.value), originalTitle);
      await page.focus(titleField);
      await page.keyboard.down('Control');
      await page.keyboard.press('a');
      await page.keyboard.up('Control');
      await page.type(titleField, editedTitle);
      await tap(detail + ' .properties .apply-widget');
      await checkGarden(oldBoard, editedTitle);
      await tap(detail + ' .save-layout');
      await waitVisible(detail + ' .quick-edit');
      await checkGarden(oldBoard, editedTitle);

      result.step = 'visit the greenhouse and reopen the edited garden from home';
      await tap(detail + ' ion-back-button');
      await tap(source + '[href$="' + first.sourceId + '"]');
      await waitForSavedCaption(oldBoard);
      await loaded(image, true);
      await tap(detail + ' ion-back-button');
      await tap(garden);
      await checkGarden(oldBoard, editedTitle);

      result.step = 're-export the reopened garden and render that ZIPSON in a fresh preview';
      const exported = await openConfig();
      assert.notEqual(exported, beforeEdit);
      assert.ok(exported.includes(editedTitle) && !exported.includes(originalTitle) && !exported.includes('account.webp'));
      assert.throws(() => JSON.parse(exported), SyntaxError);
      await closeConfig();
      await previewGarden(exported, editedTitle);
      await tap(paste + ' .confirm-paste');
      await checkGarden(oldBoard, editedTitle);
      await tap(detail + ' .cancel-layout');
      await waitVisible(detail + ' .quick-edit');
      await checkGarden(oldBoard, editedTitle);
      assert.deepEqual(stats, { preview: 1, sync: 1, create: 0, reveal: 0 });
      result.gardenZipson = { editedTitle, crossedCards: true, renderedAgain: true, exportHash: digest(exported) };
    }
    await tap(detail + ' ion-back-button');
    await waitText(source, title);
    await tap(source + '[href$="' + first.sourceId + '"]');
    await waitForSavedCaption(oldBoard);
    const reopened = await loaded(image, true);
    await tap(detail + ' button.more');
    await tap(detail + ' button.edit-layout');
    await tap(detail + ' .edit-background');
    await tap(picker + ' .item[aria-label="顶部背景 1"]');
    await tap(picker + ' .actions button:last-child');
    const builtIn = await loaded(origin + '/assets/img/bg/1.jpg', false);
    await tap(detail + ' .cancel-layout');
    await loaded(image, true);
    result.background = { custom, reopened, builtIn };
    result.step = 'one network enrollment from original card';
    await tap(detail + ' button.get-key');
    await waitVisible('.key-result .complete-action');
    assert.deepEqual(stats, { preview: 1, sync: 1, create: 1, reveal: 1 });
    const { targetId } = migration;
    await tap('.key-result .complete-action');
    await page.waitForFunction(id => location.pathname === '/device/' + id, {}, targetId);
    if (migrateBlank) {
      result.step = 'verify the same pending canvas after enrollment';
      await waitForSavedCaption('app-device:not(.ion-page-hidden) app-original-board');
      result.linkedCanvasVisible = true;
    }
    await tap('app-device ion-back-button');
    await waitText('.device-count', '共 3 个设备');
    await waitText(source, second.snapshot.displayName);
    await waitText(card, title);
    assert.deepEqual(await ordered(), { active: 2, pending: 1, after: true, footer: true });
    if (onlyBackground) {
      result.step = 'previously connected offline card precedes an unused migrated key';
      const order = await page.$$eval(card, nodes => nodes.filter(n =>
        n.offsetHeight && !n.closest('.ion-page-hidden')).map(n => n.dataset.id));
      assert.deepEqual(order, [id, targetId]);
      result.orderChecked = true;
    }
    if (reopenOffline) {
      result.step = 'confirm linked legacy draft before offline restart';
      const linked = card + '[data-id="' + targetId + '"]';
      const board = 'app-device:not(.ion-page-hidden) app-original-board';
      await tap(linked);
      await waitForSavedCaption(board);
      result.linkedImage = await loaded(image, true, 'app-device:not(.ion-page-hidden)');
      await tap('app-device ion-back-button');
      await waitText(linked, title);
      result.step = 'offline cold start with a linked import';
      result.offlineGets = [];
      offlineGateway = true;
      await page.goto(origin + '/', { waitUntil: 'domcontentloaded' });
      await waitText(linked, title);
      await waitText(source, second.snapshot.displayName);
      await waitText('.device-count', '共 3 个设备');
      assert.deepEqual(await ordered(), { active: 2, pending: 1, after: true, footer: true });
      result.step = 'open cached legacy layout without enabling control';
      await tap(linked);
      await waitForSavedCaption(board);
      result.offlineImage = await loaded(image, true, 'app-device:not(.ion-page-hidden)');
      await waitText('app-device .original-state', '本机预览');
      assert.equal(await page.$$eval(board + ' fieldset', list => list.length > 0 && list.every(f => f.disabled)), true);
      assert.ok(result.offlineGets.includes('/api/v2/account/legacy-imports'));
      await tap('app-device button.more');
      await waitText('app-device .original-menu', '设备资料');
      assert.equal(!!(await page.$('app-device .original-menu .edit-layout')), false);
      await tap('app-device .original-menu button:last-child');
      await waitVisible('app-device .device-info .close-info');
      assert.equal(!!(await page.$('app-device .device-info app-original-layout-paste')), false);
      await tap('app-device .device-info .close-info');
      await waitForSavedCaption(board);
      await tap('app-device ion-back-button');
      await waitText(linked, title);
      result.cachedLayout = true;
      result.step = 'open the saved pending garden canvas read-only after an offline cold start';
      await tap(garden);
      await page.waitForFunction(s => {
        const root = document.querySelector(s);
        const state = root && root.querySelector('.original-state');
        return root && (root.querySelector('.notice[role=alert]') || (state && state.innerText.includes('离线预览')));
      }, {}, detail);
      assert.equal(await page.$eval(detail, el => {
        const error = el.querySelector('.notice[role=alert]');
        return error ? error.innerText : '';
      }), '');
      if (onlyBackground) {
        await loaded(gardenPicture, false);
        assert.equal(await page.$$eval(oldBoard + ' fieldset', list => list.length), 0);
        result.backgroundOnlyOffline = true;
      } else {
        await waitText(oldBoard, '花园温度');
        assert.equal(await page.$$eval(oldBoard + ' fieldset', list => list.length > 0 && list.every(f => f.disabled)), true);
      }
      assert.equal(!!(await page.$(detail + ' .get-key')), false);
      await tap(detail + ' button.more');
      await waitText(detail + ' .original-menu', '设备资料');
      assert.equal(await page.$eval(detail + ' .original-menu', el => el.querySelectorAll('.edit-layout,.original-action').length), 0);
      await tap(detail + ' .original-menu button:last-child');
      await waitVisible(info + ' .close-info');
      assert.equal(!!(await page.$(info + ' app-original-layout-paste')), false);
      await tap(info + ' .close-info');
      await tap(detail + ' ion-back-button');
      await waitText(garden, second.snapshot.displayName);
      result.pendingCanvasOffline = true;
      if (onlyBackground) {
        // The same locally saved URL can stop loading while the gateway is offline.
        result.step = 'keep the 2.0 header readable when a saved background expires';
        const surface = 'app-device:not(.ion-page-hidden) .original.device-page';
        await page.setCacheEnabled(false);
        for (const broken of [true, false]) {
          expireLinkedPicture = broken;
          await page.goto(origin + '/', { waitUntil: 'domcontentloaded' });
          await waitText(linked, title);
          await tap(linked);
          await waitForSavedCaption(board);
          await page.waitForFunction((target, src, bad) => {
            const picture = document.querySelector(target + ' .device-bg img');
            return picture && picture.src === src && picture.complete && (picture.naturalWidth === 0) === bad;
          }, {}, surface, image, broken);
          const paint = await page.$eval(surface, el => ({
            header: getComputedStyle(el.querySelector('.original-header')).color,
            image: getComputedStyle(el.querySelector('.device-bg img')).visibility,
            ink: getComputedStyle(el.querySelector('app-original-board')).getPropertyValue('--plain-caption-ink').trim(),
          }));
          if (broken) {
            assert.deepEqual(paint, { header: 'rgb(85, 85, 85)', image: 'hidden', ink: '#333' });
            assert.ok(result.expiredPictureReads > 0);
            result.expiredStyle = paint;
            result.step = 'restore the original background when the same URL works again';
          } else {
            assert.equal(paint.header, 'rgb(255, 255, 255)');
            assert.equal(paint.image, 'visible');
            result.restoredStyle = paint;
          }
          assert.ok(await page.$$eval(board + ' fieldset', list => list.length > 0 && list.every(f => f.disabled)));
          await tap('app-device ion-back-button');
          await waitText(linked, title);
        }
      }
    }
    assert.deepEqual(stats, { preview: 1, sync: 1, create: 1, reveal: 1 });
    result.migration = stats;
  }
  if (testRevokedExpiry) {
    result.step = 'read a revoked share notice';
    revokedNotice.expiresAt = Date.now() + 3500;
    await tap('ion-button.notice-button');
    await tap('.message-item .message-open');
    await waitText('.message-detail-card', revokedNotice.body);
    result.step = 'retain the notice while the expiry check is offline';
    const warning = '[data-testid="message-expiry-unconfirmed"]';
    await waitText(warning, '上次加载的内容');
    await waitText('.message-detail-card', revokedNotice.body);
    assert.equal(await page.$('[data-testid="message-invitation-action"]'), null);
    assert.equal(result.detailReads, 2);
    result.step = 'remove only after the retry confirms this notice is unavailable';
    recheckOnline = true;
    await tap(warning + ' button');
    await waitVisible('[data-testid="message-empty"]');
    await waitText('.status-banner', '该消息已不可用，列表已更新');
    assert.equal(await page.$('[data-testid="message-error"]'), null);
    assert.equal(await page.$('.message-detail-card'), null);
    assert.equal(result.detailReads, 3);
    assert.equal(revokedGone, true);
  }
  if (testMessageBack) {
    const start = 'app-message:not(.ion-page-hidden) ion-buttons[slot="start"] > ';
    const rootBack = start + 'ion-button.header-back';
    const inbox = '.message-filters button:first-child[aria-pressed=true]';
    const homePath = '/home/device';
    const state = () => page.evaluate(() => ({
      path: location.pathname + location.search, length: history.length,
      inboxCanGoBack: !!document.querySelector('app-message.can-go-back:not(.ion-page-hidden)'),
    }));
    const traces = result.messageBack = [];
    const returned = async (trace, destination) => {
      await waitVisible(destination === homePath ? card : inbox);
      if (destination === homePath) {
        await waitVisible('ion-button.notice-button');
        await page.waitForFunction(() => !document.querySelector('app-message:not(.ion-page-hidden)'));
      }
      trace.to = await state();
      assert.equal(trace.to.path, destination);
      // Closing a linked detail and leaving a root inbox must both replace
      // their history entries. Popping an existing Ionic stack is independent.
      if (!trace.from.inboxCanGoBack) assert.equal(trace.to.length, trace.from.length);
    };
    const toolbarBack = async (selector, destination, stacked = false) => {
      await waitVisible(selector);
      const trace = { from: await state() };
      traces.push(trace);
      assert.equal(trace.from.inboxCanGoBack, stacked);
      // A coordinate alone cannot distinguish the toolbar from its control.
      // Check the actual composed event path, not a shadow SPAN's tag name.
      if (!stacked) {
        // Hydrated Ionic moves the label into the shadow button.
        const label = await page.$eval(selector, host =>
          host.getAttribute('aria-label') ?? host.shadowRoot?.querySelector('button')?.getAttribute('aria-label'));
        assert.equal(label, destination === homePath ? '返回设备主页' : '返回消息列表');
      }
      await page.$eval(selector, host => {
        window.inboxHit = null;
        document.addEventListener('click', event => {
          const r = host.getBoundingClientRect();
          window.inboxHit = {
            host: host.tagName, target: event.composedPath()[0].tagName,
            trusted: event.isTrusted, matched: event.composedPath().includes(host),
            xy: [event.clientX, event.clientY], rect: [r.left, r.top, r.width, r.height],
          };
        }, { once: true, capture: true });
      });
      await tap(selector);
      await page.waitForFunction(() => !!window.inboxHit);
      trace.hit = await page.evaluate(() => window.inboxHit);
      assert.ok(trace.hit.trusted && trace.hit.matched);
      await returned(trace, destination);
    };
    result.step = 'home inbox: alarm, sharing, all, then tap the upper-left back control';
    assert.equal((await state()).path, homePath);
    await page.evaluate(() => document.documentElement.style.setProperty('--safe-area-inset-top', '27px'));
    await tap('ion-button.notice-button');
    await waitVisible(inbox);
    for (const n of [3, 2, 1]) {
      const filter = '.message-filters button:nth-child(' + n + ')';
      await tap(filter);
      await waitVisible(filter + '[aria-pressed=true]');
      await waitVisible(n === 2 ? '[data-testid="message-empty"]' : '.message-item.is-unread .message-open');
    }
    assert.equal(result.filtered, true);
    assert.equal((await state()).path, '/message');
    await toolbarBack(start + 'ion-back-button', homePath, true);
    assert.equal(result.detailReads ?? 0, 0);
    assert.equal(result.receipts ?? 0, 0);

    result.step = 'cold inbox: handle the Ionic back event with no previous view';
    await page.goto(origin + '/message', { waitUntil: 'domcontentloaded' });
    await waitVisible(inbox);
    await waitVisible(rootBack);
    const cold = { from: await state() };
    traces.push(cold);
    assert.equal(cold.from.path, '/message');
    assert.equal(cold.from.inboxCanGoBack, false);
    // Exercise Ionic's registered handlers without claiming a native keypress.
    cold.ionicBack = await page.evaluate(() => {
      const handlers = [], used = [];
      document.dispatchEvent(new CustomEvent('ionBackButton', { detail: {
        register: (priority, run) => handlers.push({ priority, run }),
      } }));
      handlers.sort((a, b) => a.priority - b.priority);
      const next = () => {
        const handler = handlers.pop();
        if (handler) { used.push(handler.priority); handler.run(next); }
      };
      next();
      return used;
    });
    assert.deepEqual(cold.ionicBack, [2]);
    await returned(cold, homePath);
    assert.equal(result.receipts ?? 0, 0);

    result.step = 'cold notification: close linked detail, then leave root inbox without pushing history';
    const linked = '/message?messageId=' + alarm.id;
    confirmAlarm();
    await page.goto(origin + linked, { waitUntil: 'domcontentloaded' });
    await waitText('.message-detail-card p', alarm.body);
    await page.waitForFunction(() =>
      document.querySelector('.message-detail-card .detail-status')?.innerText.trim() === '已读');
    assert.equal((await state()).path, linked);
    await toolbarBack(rootBack, '/message');
    await waitVisible('.message-item:not(.is-unread) .message-open');
    await toolbarBack(rootBack, homePath);
    assert.equal(result.detailReads, 1);
    assert.equal(result.receipts, 1);
  }
  if (testAlarm) {
    result.step = 'alarm list';
    if (testAlarmShortcut) {
      await page.goto(origin + '/message?category=device_alarm', { waitUntil: 'domcontentloaded' });
      await waitVisible('.message-filters button:nth-child(3)[aria-pressed=true]');
      await waitVisible('.message-item.is-unread .message-open');
      assert.equal(result.filtered, true);
      assert.equal(result.detailReads ?? 0, 0);
      assert.equal(result.receipts ?? 0, 0);
      await tap('.message-filters button:nth-child(2)');
      await waitVisible('.message-filters button:nth-child(2)[aria-pressed=true]');
      await waitVisible('[data-testid="message-empty"]');
      result.alarmEntry = 'filtered with no read, sharing selectable';
    } else await tap('ion-button.notice-button');
    if (testAlarmRetry) {
      result.step = 'retry the failed category without losing the current filter';
      // The rows can exist before Ionic has finished moving the incoming page.
      // Do not hold the next counter request until the first page has settled.
      await waitVisible('.message-content > .inbox-hint');
      await page.waitForFunction(() => {
        const page = document.querySelector('app-message:not(.ion-page-hidden):not(.ion-page-invisible)');
        const row = page?.querySelector('.message-list[aria-busy=false] .message-open');
        const button = page?.querySelector('.message-filters button:nth-child(2)');
        if (!page?.querySelector('.message-filters button:first-child[aria-pressed=true]') || !row?.offsetHeight || !button?.offsetHeight || button.disabled) return false;
        const { x, y, width, height } = button.getBoundingClientRect();
        return Math.abs(page.getBoundingClientRect().x) < 1 && button.contains(document.elementFromPoint(x + width / 2, y + height / 2));
      });
      const pending = async (waitFor, target, expected) => {
        let release;
        inboxGate = { waitFor, ready: new Promise(resolve => { release = resolve; }) };
        try {
          await tap(`.message-filters button:nth-child(${target})`);
          const marker = waitFor === 'summary' ? '[data-testid=category-progress]' : '[data-testid=message-loading]';
          await waitVisible(marker);
          const state = await page.evaluate(selector => {
            const buttons = [...document.querySelectorAll('.message-filters button')];
            return {
              label: document.querySelector(selector).innerText.trim(),
              selected: buttons.findIndex(e => e.getAttribute('aria-pressed') === 'true') + 1,
              pending: buttons.findIndex(e => e.getAttribute('aria-busy') === 'true') + 1,
              disabled: buttons.length === 3 && buttons.every(e => e.disabled),
              list: document.querySelector('.message-list')?.getAttribute('aria-busy') ?? null,
              end: !!document.querySelector('.message-content > .inbox-hint'),
            };
          }, marker);
          (result.categoryProgress ??= []).push(state);
          assert.deepEqual(state, { label: expected, selected: target - 1, pending: target, disabled: true,
            list: waitFor === 'summary' ? 'true' : null, end: false });
        } finally {
          inboxGate = undefined;
          release();
        }
      };
      await pending('summary', 2, '正在加载分享消息');
      await waitVisible('.message-filters button:nth-child(2)[aria-pressed=true]');
      await waitVisible('[data-testid="message-empty"]');
      await pending('page', 3, '正在加载设备报警');
    } else await tap('.message-filters button:nth-child(3)');
    if (testAlarmRetry) {
      await waitVisible('[data-testid="message-error"] button');
      assert.equal(await page.$eval('.message-filters button:nth-child(2)', el => el.getAttribute('aria-pressed')), 'true');
      const failedBanner = await page.$eval('[data-testid="message-error"]', el => el.innerText);
      rejectAlarmSwitch = false;
      await tap('[data-testid="message-error"] button');
      await page.waitForFunction(() => !document.querySelector('[data-testid="message-error"]') &&
        !!document.querySelector('[data-testid="message-empty"], .message-item .message-open'));
      assert.deepEqual(result.categoryRetry, ['device_sharing', 'device_alarm', 'device_alarm']);
      assert.match(failedBanner, /设备报警/);
    }
    await waitVisible('.message-filters button:nth-child(3)[aria-pressed=true]');
    await waitVisible('.message-item.is-unread .message-open');
    assert.equal(result.filtered, true);
    const checkRepeated = async unread => {
      const count = unread.filter(Boolean).length;
      await waitText('.message-summary strong', '全部分类共 ' + count + ' 条未读');
      const badges = await page.$eval('.message-filters button:nth-child(3)[aria-pressed=true]',
        el => el.querySelector('span')?.innerText.trim() ?? '');
      assert.equal(badges, count ? String(count) : '');
      const rows = await page.$$eval('.message-list .message-item', items => items.map(item => ({
        title: item.querySelector('.message-title').innerText.trim(),
        body: item.querySelector('.message-preview').innerText.trim(),
        unread: item.classList.contains('is-unread'),
        dot: !!item.querySelector('.unread-dot'),
      })));
      assert.deepEqual(rows, unread.map(value => ({ title: alarm.title, body: alarm.body, unread: value, dot: value })));
      (result.alarmCounts ??= []).push(count);
    };
    if (testAlarmRepeat) {
      await checkRepeated([true, true]);
      assert.equal(result.receipts ?? 0, 0);
    }
    const row = '.message-item:last-child .message-open';
    const position = () => page.evaluate(async () => {
      const scroll = await document.querySelector('app-message ion-content').getScrollElement();
      const bounds = scroll.getBoundingClientRect();
      const focus = document.querySelector('.message-detail-card h1, .message-item:last-child .message-open');
      return { scroll: Math.round(scroll.scrollTop), top: Math.round(focus.getBoundingClientRect().top - bounds.top),
        height: Math.round(bounds.height) };
    });
    if (testAlarmScroll) {
      await page.$eval(row, el => el.scrollIntoView({ block: 'center' }));
      await sleep(200);
      result.positions = { list: await position() };
      assert.ok(result.positions.list.scroll > result.positions.list.height);
    }
    result.step = 'alarm detail before read receipt';
    await tap(row);
    const displayed = async status => page.waitForFunction((body, status) => {
      const article = document.querySelector('.message-detail-card');
      return article?.querySelector('p')?.innerText.trim() === body
        && article.querySelector('.detail-status')?.innerText.trim() === status;
    }, { timeout: 5500 }, alarm.body, status);
    await displayed('正在同步已读状态…');
    assert.equal(result.receipts, 1);
    if (testAlarmScroll) {
      await sleep(250);
      result.positions.detail = await position();
    }
    assert.equal(!!(await page.$('[data-testid=message-invitation-action]')), false);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
    await sleep(350);
    const picture = await page.screenshot({type:'png'});
    result.alarmPreview = 'alarm-sample-' + digest(picture).slice(0, 16) + '.png';
    const saved = path.join(cache, result.alarmPreview);
    if (!fs.existsSync(saved)) fs.writeFileSync(saved, picture, {flag:'wx'});
    assert.equal(digest(fs.readFileSync(checked(saved))), digest(picture));
    result.step = 'reopen the alarm before its pending receipt completes';
    await tap('app-message ion-button.header-back');
    if (testAlarmScroll) {
      await waitVisible(row);
      await sleep(300);
      result.positions.back = await position();
      const { list, detail, back } = result.positions;
      assert.ok(detail.scroll <= 1 && detail.top >= 0 && detail.top < detail.height, 'detail headline must be visible');
      assert.ok(Math.abs(list.top - back.top) < 4, 'back returns to the opened row');
    }
    await tap(testAlarmRepeat ? row : '.message-item.is-unread .message-open');
    await displayed('正在同步已读状态…');
    assert.equal(result.detailReads, 2);
    assert.equal(result.receipts, 1);
    confirmAlarm();
    await displayed('已读');
    result.step = 'return to filtered inbox';
    await tap('app-message ion-button.header-back');
    await waitVisible('.message-item:last-child:not(.is-unread) .message-open');
    if (testAlarmScroll) {
      await sleep(300);
      await waitText('.message-summary strong', '全部分类共 1 条未读');
      await waitText('.category-unread-badge', '分享 1');
      assert.equal(await page.$eval('.message-filters [aria-pressed=true]', el => el.innerText.trim()), '设备报警');
      result.positions.readBack = await position();
      assert.ok(Math.abs(result.positions.list.top - result.positions.readBack.top) < 4);
    }
    assert.equal(result.receipts, 1);
    result.alarm = 'reopened-before-receipt-marked-once';
    if (testAlarmRepeat) {
      result.step = 'same-content alarm remains independently unread';
      await checkRepeated([true, false]);
      assert.deepEqual(result.detailIds, [alarm.id, alarm.id]);
      assert.deepEqual(result.receiptIds, [alarm.id]);
      await tap('.message-item:first-child.is-unread .message-open');
      await displayed('已读');
      await tap('app-message ion-button.header-back');
      await checkRepeated([false, false]);
      assert.deepEqual(result.detailIds, [alarm.id, alarm.id, repeatedAlarm.id]);
      assert.deepEqual(result.receiptIds, [alarm.id, repeatedAlarm.id]);
      assert.equal(result.receipts, 2);
      result.alarm = 'identical-content-two-independent-receipts';
    }
  }
  if (browserPair) {
    const { runSharingPair } = await import('./cloud-webview80-sharing-pair.mjs');
    otherTab = await openIsolatedTab(await browser.createIncognitoBrowserContext(), 'guest');
    await runSharingPair({ owner: page, guest: otherTab, pair: pairPeer, result, tap, waitVisible, origin, email: guestEmail, code });
  }
  if (sharePermissions) await sharePermissions.exercise({ page, tap, waitVisible, result });
  if (testSharing) {
    if (testRevoked) {
      fixtures.set('/api/v2/shares/received', { devices: [] });
      result.beforeRemoval = result.reads.filter(p => p === '/api/v2/shares/received').length;
    }
    result.step = 'receive from home';
    await tap('#device-add-menu-trigger');
    await waitVisible('.device-add-menu button:nth-child(3)');
    // Old Android WebView lays out a button's children in an anonymous box.
    // Verify the rendered rows, including the last tap target, on a narrow screen.
    result.menu = await page.$$eval('.device-add-menu button', buttons => buttons.map(button => {
      const rect = button.getBoundingClientRect();
      const icon = button.querySelector('.menu-icon').getBoundingClientRect();
      const copy = button.querySelector('.menu-copy').getBoundingClientRect();
      return {
        gap: Math.round(copy.left - icon.right),
        aligned: Math.abs((icon.top + icon.bottom) - (copy.top + copy.bottom)) < 4,
        height: Math.round(rect.height),
        inside: copy.right <= rect.right + 1 && rect.bottom <= innerHeight && rect.left >= 0,
      };
    }));
    assert.equal(result.menu.length, 3);
    assert.ok(result.menu.every(row => row.gap >= 8 && row.aligned && row.inside && row.height >= 44));
    assert.deepEqual(await page.evaluate(() =>
      Array.from(document.querySelectorAll('.device-add-menu strong'), n => n.innerText.trim())),
      ['添加设备', '添加区域', '接收分享']);
    await tap('.device-add-menu button:nth-child(3)');
    await waitVisible('ion-alert input');
    assert.equal(await page.evaluate(() => location.pathname), '/share-manager');
    assert.equal(await page.evaluate(() => document.querySelector('ion-alert input').value), '');
    assert.equal(await page.evaluate(() => document.querySelectorAll('ion-alert').length), 1);
    await tap('ion-alert .alert-button-role-cancel');
    await page.waitForFunction(() => !document.querySelector('ion-alert'));
    await waitVisible('app-share-manager .share-categories button:nth-child(2)[aria-pressed=true]');
    result.step = 'sharing controls on narrow screens';
    await waitVisible('app-share-manager #local-bookmarks-title span');
    result.shareSpacing = await page.$eval('app-share-manager .sharing-page', main => {
      const tabs = main.querySelector('.share-categories');
      const [mine, received] = Array.from(tabs.querySelectorAll('button'), el => el.getBoundingClientRect());
      const title = main.querySelector('#local-bookmarks-title');
      const label = document.createRange();
      label.selectNodeContents(title.firstChild);
      return {
        tabs: Math.round(received.left - mine.right),
        section: Math.round(tabs.nextElementSibling.getBoundingClientRect().top - tabs.getBoundingClientRect().bottom),
        caption: Math.round(title.querySelector('span').getBoundingClientRect().left - label.getBoundingClientRect().right),
        tappable: Math.min(mine.height, received.height) >= 48,
      };
    });
    assert.deepEqual(result.shareSpacing, { tabs: 8, section: 16, caption: 8, tappable: true });
    await tap('app-share-manager .share-categories button:first-child');
    const row = 'app-share-manager .device-list .device-row';
    await page.waitForFunction(s => document.querySelector(s)?.innerText.includes('1 条邀请待接受'), {}, row);
    assert.equal(await page.$eval(row, el => el.innerText.includes('1 位成员')), false);
    assert.equal(await page.$eval(row, el => {
      const [image, text, arrow] = Array.from(el.children, child => child.getBoundingClientRect());
      return text.left - image.right >= 8 && arrow.left - text.right >= 8 && el.scrollWidth <= el.clientWidth;
    }), true, 'the device image, label and navigation arrow need separate space');
    result.step = 'owner refresh';
    const beforeReads = result.ownerReads;
    simulateAccepted = true;
    if (!testRevoked) {
      result.step = 'show the last confirmed owner state and a retry during the outage';
      const warning = 'app-share-manager .error-notice[role=alert]';
      await page.waitForFunction(s => document.querySelector(s)?.innerText.includes('暂未刷新'), { timeout: 14000 }, warning);
      assert.equal(result.ownerReadInterrupted, true);
      assert.equal(await page.$eval(warning + ' button', el => !el.disabled && el.innerText.includes('重试')), true);
      assert.equal(await page.$eval(row, el => el.innerText.includes('1 条邀请待接受')
        && !!el.querySelector('.fa-triangle-exclamation') && el.scrollWidth <= el.clientWidth), true);
      assert.equal(await page.evaluate(() => document.body.innerText.includes('有人已接受')), false);
      result.step = 'recover the accepted member automatically without reopening the page';
    }
    await page.waitForFunction(s => document.querySelector(s)?.innerText.includes('1 位成员'), {timeout: 14000}, row);
    assert.equal(!!(await page.$('app-share-manager .error-notice[role=alert]')), false);
    assert.equal(await page.$eval(row, el => el.innerText.includes('待接受')), false);
    await page.waitForFunction(() => document.body.innerText.includes('有人已接受'), {timeout: 4000});
    assert.ok(result.ownerReads > beforeReads);
    assert.equal(await page.evaluate(() => location.pathname), '/share-manager');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
    result.step = 'member details on narrow screens';
    await tap(row);
    await waitVisible('device-share .member-copy');
    assert.equal(!!(await page.$('device-share .invitation-entry')), false);
    assert.equal(await page.$eval('device-share #sharing-members-title', el => el.innerText.trim()), '1 位成员');
    assert.equal(await page.$eval('device-share .member-row', el => {
      const [icon, copy, edit, remove] = Array.from(el.children, child => child.getBoundingClientRect());
      return copy.left - icon.right >= 8 && remove.left - edit.right >= 8
        && edit.height >= 48 && remove.height >= 48 && el.scrollWidth <= el.clientWidth;
    }), true, 'member name and permission/removal targets must remain separate');
    await tap('device-share ion-back-button');
    await waitVisible(row);
    await tap('app-share-manager ion-back-button');
    await waitVisible(card);
    assert.equal(await page.evaluate(() => location.pathname), home.path);
    assert.equal(await page.evaluate(() => document.querySelectorAll('ion-alert').length), 0);
    if (testRevoked) {
      result.step = 'revoked device removed from home without removing the owner card';
      const after = await capture('after-revocation');
      assert.equal(await page.evaluate(() => !!document.querySelector('app-tab-device .inventory-notice')), false);
      result.directoryReads = result.reads.filter(p => p === '/api/v2/shares/received').length - result.beforeRemoval;
      assert.equal(after.cards.length, 1);
      assert.ok(after.cards[0].includes(name));
      assert.ok(result.directoryReads >= 2);
    }
    result.sharing = 'paste-cancel-refreshed-notified-returned';
  }
  if (testSwitch) {
    const { exerciseSwitch } = await import('./cloud-webview80-switch.mjs');
    await exerciseSwitch({ page, result, bundle, cache, checked, digest, tap, waitVisible });
    assert.deepEqual(result.lensMaps, { displacement: displacementHash, specular: specularHash });
  }
  if (testInputs) {
    // Operate the actual preview cards. There is deliberately no live device.
    result.step = 'numeric keyboard, step validation and dropdown preview';
    const manager = origin + '/device-manager/' + id;
    await page.goto(manager + '/component-preview', { waitUntil: 'domcontentloaded' });
    const box = '.tx-in[aria-label="数值键盘输入"]', menu = '.mode-dropdown select[aria-label="下拉菜单"]';
    await waitVisible(box);
    await waitVisible(menu);
    assert.deepEqual(await page.$eval(box, e => [e.type, e.inputMode, e.step]), ['number', 'decimal', '0.5']);
    const typeValue = async (value, disabled) => {
      await page.$eval(box, (e, value) => {
        e.focus();
        e.value = value;
        e.dispatchEvent(new Event('input', { bubbles: true }));
      }, value);
      await page.waitForFunction((s, state) =>
        document.querySelector(s)?.closest('app-text-widget')?.querySelector('.tx-send')?.disabled === state,
        {}, box, disabled);
    };
    await typeValue('22.25', true);
    assert.match(await page.$eval(box, e => e.closest('app-text-widget').innerText), /步长 0\.5/);
    await typeValue('23.5', false);
    await page.$eval(box, e => e.closest('app-text-widget').querySelector('.tx-send').click());
    await page.waitForFunction(s => document.querySelector(s)?.closest('app-text-widget')?.innerText.includes('当前 23.5'), {}, box);
    await page.select(menu, '省电');
    await page.$eval(box, e => { e.blur(); e.scrollIntoView({ block: 'center' }); });
    await capture('input-widgets');
    assert.equal(await page.$eval(menu, e => e.value), '省电');
    result.step = 'show both temperature widgets but keep cached settings read-only';
    panel.capabilities.canEditConsole = true;
    panel.layout.widgets.push({ ...panel.layout.widgets[1], title: '客厅温度', widgetId: 'sensor-second',
      grid: { x: 4, y: 0, width: 2, height: 2 } });
    await page.goto(manager + '/components', { waitUntil: 'domcontentloaded' });
    await waitText('.style-targets', '客厅温度');
    await waitText('.connection-status', '仅可查看缓存');
    const rows = await page.$$eval('.style-target', rows => rows.map(row => {
      const button = row.querySelector('button'), r = button.getBoundingClientRect();
      return { label: row.innerText.trim(), top: r.top, bottom: r.bottom, disabled: button.disabled,
        fits: r.right <= innerWidth && row.querySelector('span').getBoundingClientRect().right <= r.left };
    }));
    assert.equal(rows.length, 2);
    assert.ok(rows[0].label.startsWith('1. 室温') && rows[1].label.startsWith('2. 客厅温度'));
    assert.ok(rows.every(row => row.disabled && row.fits) && rows[0].bottom + 4 <= rows[1].top);
    await capture('separate-widgets');
  }
  if (themeScreens) {
    const { captureMigrationThemes } = await import('./cloud-webview80-theme-samples.mjs');
    await captureMigrationThemes({ page, fixtures, device, manifest, panel, cache, origin, gateway, tap, result });
  }
  assert.ok(result.mainHash);
  assert.ok(result.reads.includes(api + '/console') && result.reads.includes(api + '/manifest'));
  assert.ok(result.snapshots.every(s => !s.errors.length));
  assert.equal(result.loginCount, browserPair || (ai && !manyWidgets && !applyModern) ? 2 : 1);
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.rejected, []);
  if (pairPeer) await pairPeer.verify();
  if (migrationPeer) await migrationPeer.verify();
  result.passed = true;
} catch (error) {
  process.exitCode = 1;
  result.failure = error.message.slice(0, 180);
  if (pairPeer) {
    result.pair = { ...pairPeer.counts };
    for (const side of [page, otherTab]) {
      if (side && !side.isClosed()) result.snapshots.push(await side.evaluate(() => ({
        inbox: Array.from(document.querySelectorAll('.message-preview'), el => ({
          accepted: el.innerText.includes('已接受'), left: el.innerText.includes('已退出'),
          actor: el.innerText.includes('小明'), named: el.innerText.includes('Cloud Lab'),
        })).slice(0, 4),
        empty: !!document.querySelector('[data-testid="message-empty"]'),
        path: location.pathname.split('/')[1], alert: !!document.querySelector('ion-alert'),
        controls: Array.from(document.querySelectorAll('ion-page, .ion-page:not(.ion-page-hidden)')).map(e => e.tagName).slice(0, 6),
        buttons: Array.from(document.querySelectorAll('button,ion-button')).filter(b => b.offsetWidth).map(b => b.className).slice(0, 10),
      })).catch(() => ({})));
    }
  } else if (migrationGateway && page && !page.isClosed()) {
    result.migration = migration.stats;
    result.phase = await page.evaluate(() => ({
      route: location.pathname.split('/')[1],
      progress: Array.from(document.querySelectorAll('.wizard h1, .steps [aria-current=step]')).map(e => e.innerText.slice(0,24)),
      errors: Array.from(document.querySelectorAll('[role=alert],.error')).filter(e => e.offsetHeight).map(e => e.className),
    })).catch(() => null);
  } else if (page && !page.isClosed()) {
    result.page = await page.evaluate(() => [location.pathname, document.body.innerText.slice(0, 230)]).catch(() => null);
  }
} finally {
  finishRefresh();
  confirmAlarm();
  if (browser) await browser.close();
  if (pairPeer) await pairPeer.close();
  if (migrationPeer) await migrationPeer.close();
  assert.ok(path.dirname(profile) === cache && /^webview80-flow-[A-Za-z0-9]{6}$/.test(path.basename(profile)));
  fs.rmSync(checked(profile), { recursive: true, force: false, maxRetries: 4, retryDelay: 180 });
  result.profileRemoved = !fs.existsSync(profile);
  console.log(JSON.stringify(result));
}
