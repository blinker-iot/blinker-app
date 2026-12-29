import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildSync } from 'esbuild';
import { buildPlan, executePlan } from './build-webview80.mjs';
import { timerBuildArgs, validateTimerProfile } from './cloud-timer-snapshot.mjs';

const entry = { authority: 'http://127.0.0.1:17000', accountId: 'fixture', deviceId: 'device_test', capacity: 4 };
const encode = (bindings = [entry]) => JSON.stringify({ contract: 'device-task-snapshot/1', bindings });

test('matches the exact existing gateway, never a wildcard, alias or credential-bearing profile', () => {
  assert.equal(validateTimerProfile('local', encode()), 'local');
  for (const text of [encode([]), encode([entry, entry]), encode([{ ...entry, capacity: 0 }]),
    encode([{ ...entry, deviceId: '*' }]), encode([{ ...entry, accountId: '*' }]),
    encode([{ ...entry, authority: 'http://localhost:17000' }]), encode([{ ...entry, extra: 'unexpected' }]),
    encode().replace('"capacity":4', '"capacity":5,"capacity":4')]) {
    assert.throws(() => validateTimerProfile('local', text));
  }
  for (const preset of ['cloud-phone-qa', 'local-device', 'phone-qa-honor', 'production']) {
    assert.throws(() => validateTimerProfile(preset, encode()));
  }
});

test('uses pinned external data and a unique isolated output path, never builds in this test', () => {
  const dir = mkdtempSync(join(tmpdir(), 'timer-profile-'));
  const path = join(dir, 'synthetic.json'), text = encode();
  writeFileSync(path, text, { flag: 'wx' });
  try {
    const env = { BLINKER_CLOUD_TIMER_PROFILE: path, BLINKER_CLOUD_TIMER_SHA256: createHash('sha256').update(text).digest('hex') };
    assert.throws(() => timerBuildArgs('local', { ...env, BLINKER_CLOUD_TIMER_SHA256: '0'.repeat(64) }));
    const { args, output } = timerBuildArgs('local', env);
    assert.ok(args.includes('--configuration=local'));
    assert.ok(args.includes('--define=BLINKER_CLOUD_TASK_SNAPSHOT=' + JSON.stringify(text)));
    assert.ok(args.includes('--output-path=' + output));
    assert.ok(args.includes('--delete-output-path=false'));
    assert.match(output, /^dist\/task-snapshot-qa\/local-[a-f0-9-]{36}$/);
    assert.notEqual(output, timerBuildArgs('local', env).output);
  } finally { unlinkSync(path); rmdirSync(dir); }
});

const project = fileURLToPath(new URL('../', import.meta.url));
const company = 'cloud-phone-qa';
const origin = readFileSync(join(project, 'src/environments/environment.prod.ts'), 'utf8')
  .match(/gatewayBaseUrl:\s*'([^']+)'/)[1];
const diy = { authority: origin, accountId: 'synthetic-owner', deviceId: 'device_11111111-2222-4333-8444-555555555555',
  authorityOperation: 1, snapshotBudget: { maxTargets: 4, maxRecords: 4 } };
const bleText = (rows = [diy]) => JSON.stringify({ contract: 'admin-ble-tasks/3', sealed: true, bindings: rows });
const snapshotText = deviceId => encode([{ authority: origin, accountId: diy.accountId, deviceId, capacity: 4 }]);

function pinned(t, text, prefix = 'BLINKER_CLOUD_BLE_TIMER') {
  const dir = mkdtempSync(join(tmpdir(), 'synthetic-ble-timer-'));
  const path = join(dir, 'timer.json');
  writeFileSync(path, text, { flag: 'wx' });
  t.after(() => { unlinkSync(path); rmdirSync(dir); });
  return { [prefix + '_PROFILE']: path, [prefix + '_SHA256']: createHash('sha256').update(text).digest('hex') };
}

// Exercise the actual Angular replacement source and compile-time definitions
// in memory, without creating a phone build or loading any operator profile.
function compileEnvironment(name, args) {
  const define = Object.fromEntries(args.filter(arg => arg.startsWith('--define=')).map(arg => {
    const text = arg.slice('--define='.length), split = text.indexOf('=');
    return [text.slice(0, split), text.slice(split + 1)];
  }));
  const { outputFiles } = buildSync({ absWorkingDir: project,
    entryPoints: ['src/environments/environment.' + name + '.ts'], define, bundle: true,
    format: 'cjs', minify: true, platform: 'browser', write: false });
  const module = { exports: {} };
  Function('module', outputFiles[0].text)(module);
  return module.exports.environment;
}

const webview = ['--configuration', 'production,cloud-phone-qa'];
const withBle = [...webview, '--cloud-ble-timer'];

test('WebView80 BLE timer passes the pinned original or paired binding only to the isolated app', t => {
  const paired = { ...diy, deviceId: 'ble_AgICAgICAgICAgICAgICAg', authorityOperation: 'existing' };
  for (const binding of [diy, paired]) {
    const text = bleText([binding]);
    const env = pinned(t, text);
    const normal = buildPlan(webview, env);
    const plan = buildPlan(withBle, env);
    const app = plan.steps.find(s => s.name === 'app chrome80');
    assert.deepEqual(plan.steps.map(s => s.name), normal.steps.map(s => s.name));
    assert.deepEqual(plan.steps.flatMap(s => s.args.filter(a => a.startsWith('--define='))),
      ['--define=BLINKER_CLOUD_BLE_TIMER=' + JSON.stringify(text)]);
    assert.ok(app.args.includes('production,cloud-phone-qa,webview80'));
    assert.ok(app.args.includes('tsconfig.phone-qa.json'));
    const output = app.args[app.args.indexOf('--output-path') + 1];
    assert.match(output.replaceAll('\\', '/'), /\/dist\/task-snapshot-qa\/webview80-[a-f0-9-]{36}$/);
    assert.ok(app.args.includes('--delete-output-path=false'));
    assert.equal(plan.steps.at(-2).args[1], join(output, 'browser'));
    assert.equal(plan.steps.at(-1).args[1], join(output, 'browser'));
    const selected = compileEnvironment(company, app.args);
    assert.deepEqual(selected.cloudPhoneBleTaskCarrier.bindings, [binding]);
    assert.ok(selected.labScreenGuard && selected.deployment.directAccess && selected.deployment.tasks);
    const ordinary = compileEnvironment(company, normal.steps.find(s => s.name === 'app chrome80').args);
    assert.equal(Object.hasOwn(ordinary, 'cloudPhoneBleTaskCarrier'), false);
  }
});

test('WebView80 BLE timer rejects incomplete, foreign or overlapping inputs before any child starts', t => {
  const env = pinned(t, bleText());
  const separate = pinned(t, snapshotText('device_other'), 'BLINKER_CLOUD_TIMER');
  const clash = pinned(t, snapshotText(diy.deviceId), 'BLINKER_CLOUD_TIMER');
  const foreign = pinned(t, bleText([{ ...diy, authority: 'https://synthetic.invalid' }]));
  const missing = env.BLINKER_CLOUD_BLE_TIMER_PROFILE + '.missing';
  const error = /^Error: Invalid WebView80 BLE timer profile$/;
  for (const input of [{}, separate, foreign, { ...env, ...clash },
      { BLINKER_CLOUD_BLE_TIMER_PROFILE: env.BLINKER_CLOUD_BLE_TIMER_PROFILE },
      { BLINKER_CLOUD_BLE_TIMER_SHA256: env.BLINKER_CLOUD_BLE_TIMER_SHA256 },
      { ...env, BLINKER_CLOUD_BLE_TIMER_PROFILE: missing },
      { ...env, BLINKER_CLOUD_BLE_TIMER_SHA256: '0'.repeat(64) },
      { ...env, BLINKER_CLOUD_TIMER_PROFILE: separate.BLINKER_CLOUD_TIMER_PROFILE }]) {
    assert.throws(() => buildPlan(withBle, input), error);
  }
  const plan = buildPlan(withBle, { ...env, ...separate });
  const app = plan.steps.find(s => s.name === 'app chrome80');
  assert.equal(app.args.filter(a => a.startsWith('--define=')).length, 2);
  assert.deepEqual(compileEnvironment(company, app.args).cloudPhoneBleTaskCarrier.bindings, [diy]);
});

test('WebView80 BLE timer suppresses only private app output and keeps selector data out of diagnostics', t => {
  const env = pinned(t, bleText());
  const logs = [];
  t.mock.method(console, 'log', (...args) => logs.push(args.join(' ')));
  t.mock.method(console, 'error', (...args) => logs.push(args.join(' ')));
  const normal = buildPlan(webview, env);
  const plan = buildPlan(withBle, env);
  const app = plan.steps.find(s => s.name === 'app chrome80');
  const calls = [];
  const run = (args, options) => {
    calls.push(args);
    assert.equal(options.stdio, args === app.args ? 'ignore' : 'inherit');
    return { status: 0 };
  };
  assert.equal(executePlan(normal, (_, args, options) => run(args, options)), 0);
  assert.equal(executePlan(plan, (_, args, options) => {
    assert.ok(!Object.keys(env).some(key => Object.hasOwn(options.env, key)));
    return run(args, options);
  }), 0);
  assert.deepEqual(calls, [...normal.steps, ...plan.steps].map(step => step.args));
  for (const throws of [true, false]) {
    assert.throws(() => executePlan(plan, (_, args) => {
      if (args !== app.args) return { status: 0 };
      const error = Error('synthetic spawn failure: ' + args.join(' '));
      if (throws) throw error;
      return { error };
    }), /^Error: WebView80 BLE timer app build failed$/);
  }
  assert.equal(executePlan(plan, (_, args) => ({ status: args === app.args ? 17 : 0 })), 17);
  const foreign = pinned(t, bleText([{ ...diy, authority: 'https://synthetic.invalid' }]));
  for (const input of [foreign, { ...env, BLINKER_CLOUD_BLE_TIMER_PROFILE: env.BLINKER_CLOUD_BLE_TIMER_PROFILE + '.missing' }]) {
    const invalid = spawnSync(process.execPath, ['tools/build-webview80.mjs', ...withBle, '--check-targets'],
      { cwd: project, env: input, windowsHide: true, encoding: 'utf8' });
    assert.equal(invalid.status, 1);
    assert.match(invalid.stderr, /Invalid WebView80 BLE timer profile/);
    logs.push(invalid.stdout, invalid.stderr);
  }
  const output = logs.join('\n');
  for (const marker of [diy.accountId, diy.deviceId, '--define=', 'synthetic.invalid', ...Object.values(env), ...Object.values(foreign)]) {
    assert.ok(!output.includes(marker));
  }
});

test('company timer selects one original DIY card only in the intended Angular environment', t => {
  const env = pinned(t, bleText());
  for (const key of Object.keys(env)) assert.throws(() => timerBuildArgs(company, { [key]: env[key] }));
  for (const preset of ['local', 'local-device', 'phone-qa-honor', 'production', 'cloud-beta']) {
    assert.throws(() => timerBuildArgs(preset, env));
  }
  assert.throws(() => timerBuildArgs(company, { ...env, BLINKER_CLOUD_BLE_TIMER_SHA256: '0'.repeat(64) }));
  assert.throws(() => timerBuildArgs(company, { ...env, BLINKER_CLOUD_TIMER_PROFILE: '' }));
  assert.throws(() => timerBuildArgs(company, {}));
  const { args } = timerBuildArgs(company, env);
  assert.ok(args.includes('--configuration=production,cloud-phone-qa'));
  assert.deepEqual(args.filter(arg => arg.startsWith('--define=')), ['--define=BLINKER_CLOUD_BLE_TIMER=' + JSON.stringify(bleText())]);
  const phone = compileEnvironment(company, args);
  assert.deepEqual(phone.cloudPhoneBleTaskCarrier, JSON.parse(bleText()));
  assert.ok(phone.deployment.tasks && phone.deployment.directAccess && phone.labScreenGuard);
  for (const name of ['prod', 'cloud-beta', 'phone-qa-honor']) {
    assert.equal(Object.hasOwn(compileEnvironment(name, args), 'cloudPhoneBleTaskCarrier'), false);
  }
  assert.equal(Object.hasOwn(compileEnvironment(company, []), 'cloudPhoneBleTaskCarrier'), false);
  const result = spawnSync(process.execPath, ['tools/cloud-timer-snapshot.mjs', '--check', company],
    { cwd: project, env, windowsHide: true, encoding: 'utf8' });
  assert.equal(result.status, 0);
  assert.match(result.stdout, /validated/);
  assert.ok(![diy.accountId, diy.deviceId, env.BLINKER_CLOUD_BLE_TIMER_PROFILE].some(s => (result.stdout + result.stderr).includes(s)));
});

test('a separate cloud snapshot may coexist with explicit rebind and warm support', t => {
  const text = bleText([{ ...diy, authorityOperation: 2, offlineAnchor: 'warm' }]);
  const env = pinned(t, text);
  const cloud = pinned(t, snapshotText('device_11111111-2222-4333-8444-666666666666'), 'BLINKER_CLOUD_TIMER');
  const { args } = timerBuildArgs(company, { ...cloud, ...env });
  assert.equal(args.filter(arg => arg.startsWith('--define=')).length, 2);
  assert.deepEqual(compileEnvironment(company, args).cloudPhoneBleTaskCarrier, JSON.parse(text));
  assert.equal(compileEnvironment(company, timerBuildArgs(company, cloud).args).cloudPhoneBleTaskCarrier, undefined);
  const overlap = pinned(t, snapshotText(diy.deviceId), 'BLINKER_CLOUD_TIMER');
  assert.throws(() => timerBuildArgs(company, { ...overlap, ...env }));
  for (const invalid of [snapshotText(diy.deviceId), '{}']) {
    const bad = [...timerBuildArgs(company, env).args, '--define=BLINKER_CLOUD_TASK_SNAPSHOT=' + JSON.stringify(invalid)];
    assert.throws(() => compileEnvironment(company, bad), /CLOUD_PHONE_TIMER_PROFILE_INVALID/);
  }
});

test('acknowledged ATT20 is opt-in for one existing four-record NimBLE peer in a phone QA build', t => {
  const row = { ...diy, deviceId: 'ble_AgICAgICAgICAgICAgICAg', authorityOperation: 'existing',
    att20Pacing: 'esp32-nimble-paired-ack' };
  for (const binding of [row, { ...row, offlineAnchor: 'warm' }]) {
    const env = pinned(t, bleText([binding]));
    const { args } = timerBuildArgs(company, env);
    assert.deepEqual(compileEnvironment(company, args).cloudPhoneBleTaskCarrier.bindings, [binding]);
    assert.equal(compileEnvironment('prod', args).cloudPhoneBleTaskCarrier, undefined);
    assert.throws(() => timerBuildArgs('phone-qa-honor', env));
  }
  for (const bad of [{ ...diy, att20Pacing: row.att20Pacing }, { ...row, att20Pacing: true },
    { ...row, att20Pacing: 'esp32-nimble-ack' }, { ...row, snapshotBudget: { maxTargets: 1, maxRecords: 5 } },
    { ...row, snapshotBudget: { maxTargets: 25, maxRecords: 4 }, offlineAnchor: 'warm' }]) {
    const text = bleText([bad]);
    assert.throws(() => timerBuildArgs(company, pinned(t, text)));
    assert.throws(() => compileEnvironment(company,
      ['--define=BLINKER_CLOUD_BLE_TIMER=' + JSON.stringify(text)]), /CLOUD_PHONE_TIMER_PROFILE_INVALID/);
  }
});

test('only the company QA build can select an existing paired BLE card without an authority operation', t => {
  const paired = { ...diy, deviceId: 'ble_AgICAgICAgICAgICAgICAg', authorityOperation: 'existing', offlineAnchor: 'warm' };
  const selection = pinned(t, bleText([paired]));
  const { args } = timerBuildArgs(company, selection);
  const phone = compileEnvironment(company, args);
  assert.deepEqual(phone.cloudPhoneBleTaskCarrier.bindings, [paired]);
  assert.equal(compileEnvironment('prod', args).cloudPhoneBleTaskCarrier, undefined);
  assert.equal(compileEnvironment('cloud-beta', args).cloudPhoneBleTaskCarrier, undefined);
  for (const preset of ['phone-qa-honor', 'cloud-beta', 'local', 'local-device']) {
    assert.throws(() => timerBuildArgs(preset, selection));
  }
  const clash = pinned(t, snapshotText(paired.deviceId), 'BLINKER_CLOUD_TIMER');
  assert.throws(() => timerBuildArgs(company, { ...selection, ...clash }));
  for (const change of [{ authorityOperation: 1 }, { authorityOperation: 2 }, { authorityOperation: 0 },
      { deviceId: diy.deviceId }, { deviceId: 'ble_AAAAAAAAAAAAAAAAAAAAAA' },
      { deviceId: 'ble_AgICAgICAgICAgICAgICAg=' }, { deviceId: 'ble_AgICAgICAgICAgICAgICAx' },
      { deviceId: 'ble_example' }, { deviceId: 'ble_AgICAgICAgICAgICAgICAg\n' },
      { accountId: '*' }, { att20Pacing: 'esp32-nimble-ack' }]) {
    const bad = bleText([{ ...paired, ...change }]);
    assert.throws(() => timerBuildArgs(company, pinned(t, bad)));
    assert.throws(() => compileEnvironment(company,
      ['--define=BLINKER_CLOUD_BLE_TIMER=' + JSON.stringify(bad)]), /CLOUD_PHONE_TIMER_PROFILE_INVALID/);
  }
});

test('invalid or ambiguous selectors fail before any cloud fallback', t => {
  const malformed = [bleText([]), bleText([diy, diy]), bleText().replace('"sealed":true', '"sealed":false'),
    bleText().replace('"sealed":true', '"sealed":false,"sealed":true'),
    ...[{ deviceId: 'ble_AgICAgICAgICAgICAgICAg' }, { deviceId: 'device_00000000-0000-0000-0000-000000000000' },
      { deviceId: '*' }, { accountId: '*' }, { authority: 'https://synthetic.invalid' }, { authorityOperation: '1' },
      { extra: true }, { att20Pacing: 'esp32-nimble-ack' }, { offlineAnchor: 'auto' }, { snapshotBudget: undefined },
      { snapshotBudget: { maxTargets: 1, maxRecords: 11 } }, { snapshotBudget: { maxTargets: 1.5, maxRecords: 1 } },
      { offlineAnchor: 'warm', snapshotBudget: { maxTargets: 25, maxRecords: 4 } }].map(bad => bleText([{ ...diy, ...bad }]))];
  for (const text of malformed) assert.throws(() => timerBuildArgs(company, pinned(t, text)));
  assert.throws(() => compileEnvironment(company, ['--define=BLINKER_CLOUD_BLE_TIMER="bad"']), /CLOUD_PHONE_TIMER_PROFILE_INVALID/);
});
