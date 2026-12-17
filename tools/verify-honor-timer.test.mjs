import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import test from 'node:test';
import { verifyEnvironment, verifyPhone } from './verify-phone-qa.mjs';

const phone = 'honor-timer';
const gateway = 'http://192.168.0.195:17000';
const row = { authority: gateway, accountId: 'synthetic-owner', deviceId: 'ble_AgICAgICAgICAgICAgICAg',
  authorityOperation: 1, snapshotBudget: { maxTargets: 2, maxRecords: 4 } };
const profile = { contract: 'admin-ble-tasks/3', sealed: true, bindings: [row] };
const carrier = JSON.stringify(profile);
const honor = 'var d=Object.freeze({notifications:!0,messages:!0,tasks:!0,automation:!0,directAccess:!0,'
  + 'directedSharing:!0,consoleLinks:!0});var e={production:!0,labScreenGuard:!0,labOtaEnabled:!0,'
  + 'deviceV2LanEnabled:!1,deviceV2BleBootstrapPriorityEnabled:!1,consoleWebBaseUrl:"",'
  + 'gatewayBaseUrl:"' + gateway + '",wifiProvRekeyPilotOperation:void 0,'
  + 'wifiProvSealedFirstInstall:!1,labRegistrationDirectory:!0,deployment:d};';
const inject = (value, source = honor) => source.replace('deployment:d', 'typedBleTaskCarrier:' + value + ',deployment:d');
function reject(source, expected = profile, target = phone) {
  assert.throws(() => verifyEnvironment(target, source, expected), error => {
    assert.doesNotMatch(error.stack + JSON.stringify(error), /synthetic-owner|ble_[A-Za-z0-9_-]{22}|other-owner/);
    return true;
  });
}

test('Honor timer accepts only the pinned data, including optimized literal spelling and explicit warm anchors', () => {
  verifyEnvironment(phone, inject(carrier), profile);
  verifyEnvironment(phone, inject(carrier.replace(/"([A-Za-z]+)":/g, '$1:').replace('sealed:true', 'sealed:!0')), profile);
  const warm = { ...profile, bindings: [{ ...row, offlineAnchor: 'warm' }] };
  verifyEnvironment(phone, inject(JSON.stringify(warm)), warm);
  reject(inject(carrier), warm);
  reject(inject(JSON.stringify(warm)));
  const esp = { ...profile, bindings: [{ ...row, att20Pacing: 'esp32-nimble-ack' }] };
  verifyEnvironment(phone, inject(JSON.stringify(esp)), esp);
  reject(inject(carrier), esp);
  reject(inject(JSON.stringify(esp)));
});

test('all five regular QA profiles remain closed even if a caller supplies a matching profile', () => {
  const lab = honor.replace('production:!0', 'production:!1').replace('labRegistrationDirectory:!0,', '');
  const redmi = lab.replace('0.195:17000', '1.154:17000');
  for (const [label, source] of Object.entries({
    honor, oppo: honor.replace('deployment:d', 'labOppoBleAttemptDiagnostics:!0,deployment:d'),
    redmi, 'redmi-8266': redmi, 'redmi-8266-lab195': lab,
  })) {
    verifyEnvironment(label, source);
    assert.throws(() => verifyEnvironment(label, inject(carrier, source)));
    reject(inject(carrier, source), profile, label);
  }
});

test('the bundle verifier checks the emitted timer profile and reports only a digest and file count', t => {
  const files = new Map([['index.html', '<html></html>'], ['main.js', inject(carrier) + '/*__BLINKER_LAB_SCREEN_GUARD__*/']]);
  t.mock.method(fs, 'readdirSync', () => [...files.keys()].map(name => ({
    name, isDirectory: () => false, isFile: () => true,
  })));
  t.mock.method(fs, 'readFileSync', path => {
    assert.match(path.replaceAll('\\', '/'), /\/dist\/phone-qa\/honor-timer\/browser\//);
    return Buffer.from(files.get(path.split(/[\\/]/).at(-1)));
  });
  syncBuiltinESMExports();
  try {
    const report = verifyPhone(phone, profile);
    assert.deepEqual(Object.keys(report).sort(), ['files', 'phone', 'sha256']);
    assert.equal(report.phone, phone);
    assert.equal(report.files, 2);
    assert.match(report.sha256, /^[0-9a-f]{64}$/);
    files.set('main.js', files.get('main.js').replace('synthetic-owner', 'other-owner'));
    assert.throws(() => verifyPhone(phone, profile), /Unexpected QA timer binding/);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test('missing, different or unsupported bindings fail before any bundle read or identity disclosure', () => {
  assert.throws(() => verifyPhone(phone), /Honor timer profile/);
  assert.throws(() => verifyEnvironment(phone, inject(carrier)));
  reject(honor);
  reject(inject(carrier).replace('tasks:!0', 'tasks:!1'));
  reject(inject(carrier).replace('deployment:d', 'deployment:"d"'));
  reject(inject(carrier).replace('labRegistrationDirectory:!0', 'labRegistrationDirectory:!1'));
  reject(inject(carrier).replace('deployment:d', 'labOppoBleAttemptDiagnostics:!0,deployment:d'));
  reject(inject(carrier.replace('synthetic-owner', 'other-owner')));
  reject(inject(carrier.replace(row.deviceId, 'ble_AQEBAQEBAQEBAQEBAQEBAQ')));
  for (const deviceId of ['ble_AAAAAAAAAAAAAAAAAAAAAA', 'ble_BBBBBBBBBBBBBBBBBBBBBB']) {
    reject(inject(carrier.replace(row.deviceId, deviceId)), { ...profile, bindings: [{ ...row, deviceId }] });
  }
  reject(inject(carrier.replace('"maxTargets":2', '"maxTargets":3')));
  for (const invalid of [{ ...profile, bindings: [] }, { ...profile, bindings: [row, row] },
    { ...profile, sealed: false }, { ...profile, bindings: [{ ...row, extra: true }] },
    { ...profile, bindings: [{ ...row, authorityOperation: 2 }] }]) {
    reject(inject(JSON.stringify(invalid)));
    reject(inject(JSON.stringify(invalid)), invalid);
  }
});

test('no executable expressions, accessors, spread, sparse arrays or duplicate keys in timer settings', () => {
  for (const value of ['candidate', 'Object.freeze(' + carrier + ')', '({...candidate})',
    carrier.replace('"bindings":[', '"bindings":[,'),
    carrier.replace('"bindings":[', '"bindings":[...'),
    carrier.replace('"sealed":true', 'sealed:!0,sealed:!0'),
    carrier.replace('"sealed":true', 'get sealed(){return true}'),
    carrier.replace('"sealed":true', '["sealed"]:true'),
    carrier.replace('"sealed":true', 'sealed:!1'),
    carrier.replace('"maxTargets":2', 'maxTargets:1+1'),
    carrier.replace('"maxTargets":2', 'maxTargets:2,"maxTargets":2'),
    carrier.replace('"maxRecords":4', 'maxTargets:2'),
    carrier.replace('"accountId":"synthetic-owner"', 'accountId:loadOwner()'),
    carrier.replace('"accountId":"synthetic-owner"', 'accountId:"synthetic-owner",...other'),
    carrier.replace('"accountId":"synthetic-owner"', '"__proto__":{}'),
  ]) reject(inject(value));
  reject(inject(carrier, inject(carrier)));
  reject(inject(carrier) + 'const duplicate=0,duplicate=1;');
});
