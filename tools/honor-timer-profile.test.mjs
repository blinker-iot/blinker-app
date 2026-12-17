import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmdirSync, unlinkSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { buildPlan, executePlan, projectRoot } from './build-webview80.mjs';
import { readHonorTimerProfile, validateHonorTimerProfile, withHonorTimerEnvironment } from './honor-timer-profile.mjs';

const config = 'production,phone-qa-honor-timer';
const row = {
  authority: 'http://192.168.0.195:17000', accountId: 'synthetic-owner',
  deviceId: 'ble_AgICAgICAgICAgICAgICAg', authorityOperation: 1,
  snapshotBudget: { maxTargets: 2, maxRecords: 4 },
};
const base = { contract: 'admin-ble-tasks/3', sealed: true, bindings: [row] };

function fixture(t) {
  const folder = mkdtempSync(join(tmpdir(), 'honor-profile-test-'));
  const file = join(folder, 'input.json');
  const target = join(folder, 'environment.tmp.honor-timer.ts');
  const source = 'environment.phone-qa-honor.ts';
  t.after(() => {
    for (const name of [file, target, join(folder, source)]) if (existsSync(name)) unlinkSync(name);
    rmdirSync(folder);
  });
  writeFileSync(join(folder, source), readFileSync(join(projectRoot, 'src/environments', source)));
  function pin(text) {
    writeFileSync(file, text);
    return { BLINKER_HONOR_TIMER_PROFILE: file,
      BLINKER_HONOR_TIMER_SHA256: createHash('sha256').update(text).digest('hex') };
  }
  return { folder, target, pin, env: pin(JSON.stringify(base)) };
}

test('timer build is separate and cannot silently run unbound or in a generic QA profile', () => {
  const build = createRequire(import.meta.url)('../angular.json').projects.app.architect.build;
  const profile = build.configurations['phone-qa-honor-timer'];
  assert.equal(profile.fileReplacements[0].with, 'src/environments/environment.tmp.honor-timer.ts');
  assert.equal(profile.outputPath.base, 'dist/phone-qa/honor-timer');
  assert.equal(profile.browser, 'src/main.phone-qa.ts');
  const plan = buildPlan(['--configuration', config], {});
  assert.equal(plan.honorTimer, true);
  assert.equal(plan.steps.at(-1).args[1], 'honor-timer');
  assert.equal(plan.steps.find(s => s.name === 'app chrome80').args.at(-1), join(projectRoot, profile.outputPath.base));
  let started = false;
  assert.throws(() => executePlan(plan, () => { started = true; }), /pinned Honor/);
  assert.equal(started, false);
  for (const other of ['phone-qa-honor-timer', config + ',webview80', config + ',phone-qa-honor', config + ',esp8266-lab']) {
    assert.throws(() => buildPlan(['--configuration', other]));
  }
  for (const name of ['honor', 'redmi', 'redmi-8266', 'redmi-8266-lab195', 'oppo']) {
    assert.equal(buildPlan(['--configuration', 'production,phone-qa-' + name]).honorTimer, false);
  }
});

test('exact account, pure BLE card, local authority and one four-slot budget only', () => {
  const candidate = changes => ({ ...base, bindings: [{ ...row, ...changes }] });
  assert.deepEqual(validateHonorTimerProfile(base), base);
  const esp = candidate({ att20Pacing: 'esp32-nimble-ack' });
  assert.deepEqual(validateHonorTimerProfile(esp), esp);
  for (const att20Pacing of [false, true, 'auto', null, 'esp32', undefined]) {
    assert.throws(() => validateHonorTimerProfile(candidate({ att20Pacing })));
  }
  for (const malformed of [{ ...base, contract: 'other' }, { ...base, sealed: false }, { ...base, extra: true },
    { ...base, bindings: [] }, { ...base, bindings: [row, row] }]) {
    assert.throws(() => validateHonorTimerProfile(malformed));
  }
  for (const change of [{ accountId: '' }, { accountId: 'a b' }, { accountId: null }, { deviceId: 'ble_short' },
    { deviceId: 'device_AAAAAAAAAAAAAAAAAAAAAA' }, { deviceId: 'ble_AAAAAAAAAAAAAAAAAAAAAA' },
    { deviceId: 'ble_BBBBBBBBBBBBBBBBBBBBBB' }, { authorityOperation: 2 }, { authority: row.authority + '/api/v1' },
    { offlineAnchor: 'auto' }, { proof: 'ignored' }, { snapshotBudget: { maxTargets: 2, maxRecords: 3 } },
    { snapshotBudget: { maxTargets: 26, maxRecords: 4 } }, { snapshotBudget: { maxTargets: 0.1, maxRecords: 4 } },
    { offlineAnchor: 'warm', snapshotBudget: { maxTargets: 25, maxRecords: 4 } }]) {
    assert.throws(() => validateHonorTimerProfile(candidate(change)));
  }
  const full = candidate({ offlineAnchor: 'warm', snapshotBudget: { maxTargets: 24, maxRecords: 4 } });
  assert.deepEqual(validateHonorTimerProfile(full), full);
});

test('rejects wrong pin, duplicate keys, oversized profile and changes to a reviewed file', t => {
  const { env, pin } = fixture(t);
  assert.deepEqual(readHonorTimerProfile(env), base);
  assert.throws(() => readHonorTimerProfile({ ...env, BLINKER_HONOR_TIMER_SHA256: '0'.repeat(64) }));
  const duplicate = JSON.stringify(base).replace('"sealed":true', '"sealed":false,"sealed":true');
  assert.throws(() => readHonorTimerProfile(pin(duplicate)));
  assert.throws(() => readHonorTimerProfile(env));
  assert.throws(() => readHonorTimerProfile(pin(' '.repeat(2048) + JSON.stringify(base))));
});

test('only the generated file is retired on success or failure, never a pre-existing or changed file', t => {
  const { folder, env, target } = fixture(t);
  assert.equal(withHonorTimerEnvironment(env, () => {
    const src = readFileSync(target, 'utf8');
    assert.ok(src.includes('typedBleTaskCarrier: ' + JSON.stringify(base)));
    assert.ok(src.includes('labRegistrationDirectory: true'));
    assert.ok(!src.includes('labOppoBleAttemptDiagnostics'));
    return 0;
  }, folder), 0);
  assert.equal(existsSync(target), false);
  assert.throws(() => withHonorTimerEnvironment(env, () => { throw Error('build failed'); }, folder), /build failed/);
  assert.equal(existsSync(target), false);
  assert.throws(() => withHonorTimerEnvironment(env, () => writeFileSync(target, 'changed'), folder), /changed/);
  assert.throws(() => withHonorTimerEnvironment(env, () => {}, folder), /EEXIST/);
  assert.equal(readFileSync(target, 'utf8'), 'changed');
});
