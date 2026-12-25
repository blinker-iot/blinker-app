import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { APP_FILES } from './source-handoff.mjs';
import { prepareWifiProvSdk, prepareWifiProvPlugin, pluginBase, pluginTree, sdkOverride } from './prepare-wifiprov-sdk.mjs';

// Use the patch shipped with the App. No adjacent checkout, temporary files
// or Git process are needed for these tests.
const appPatch = readFileSync(new URL('../docs/patches/capacitor-wifiprov-8cc0af3-e7154fa.patch', import.meta.url), 'utf8');
const patch = appPatch.replace(/\r\n/g, '\n').split('+++ b/patches/esp-provisioning-owner-lifecycle.patch\n')[1]
  .split('\ndiff --git ')[0].split('\n').filter(line => line.startsWith('+')).map(line => line.slice(1) + '\n').join('');
const parent = fileURLToPath(new URL('../../', import.meta.url));
const sdk = path.join(parent, 'esp-idf-provisioning-android');
const tree = 'b1ab35850843341e620284fc5a79f1471ee27c9c';

test('both source handoffs include every patch required for the documented developer setup', () => {
  const { tooling } = JSON.parse(readFileSync(new URL('./access-source-files.json', import.meta.url), 'utf8'));
  for (const id of ['8cc0af3-e7154fa', 'e7154fa-03ae281', '03ae281-0f08aeb', '0f08aeb-963cab1']) {
    const file = 'docs/patches/capacitor-wifiprov-' + id + '.patch';
    assert.ok(APP_FILES.includes(file) && tooling.includes(file), file);
  }
});

test('a fresh plugin uses all four App patches in order and checks each tree before continuing', () => {
  const plugin = path.join(parent, 'capacitor-wifiprov');
  const trees = [
    'd9beeffcc255333702b56ee30d661dcdccc175aa', '18ce070df2e9b5bac9970945d965c1c64f6993c6',
    '728e17189c3b2031c848611a77f269ad127c4733', '467422e816e43f20fa59710199de74b9e29b76d3',
  ];
  assert.equal(pluginTree, trees.at(-1));
  const calls = [];
  const io = {
    lstatSync: () => undefined, mkdirSync: name => assert.equal(name, plugin),
    readFileSync: name => name instanceof URL ? readFileSync(name, 'utf8').replace(/\r?\n/g, '\r\n') : patch,
  };
  const run = (args, input, cwd) => {
    assert.equal(cwd, plugin);
    calls.push(args);
    if (args[0] === 'apply') {
      assert.match(input, /diff --git/);
      assert.ok(!input.includes('\r'));
    }
    if (args[0] === 'write-tree') return trees.shift();
  };
  assert.match(prepareWifiProvPlugin({ io, run }), /四份补丁/);
  assert.deepEqual(calls, [
    ['clone', '-c', 'core.autocrlf=false', '--no-checkout', 'https://github.com/i3water/capacitor-wifiprov.git', '.'],
    ['checkout', '--detach', pluginBase],
    ...Array(4).fill([['apply', '--check', '--index', '-'], ['apply', '--index', '-'], ['write-tree']]).flat(),
  ]);
  calls.length = 0;
  assert.throws(() => prepareWifiProvPlugin({ io, run }), /Git 树/);
  assert.equal(calls.length, 5);
  io.readFileSync = () => 'changed';
  assert.throws(() => prepareWifiProvPlugin({ io, run }), /补丁/);
  assert.equal(calls.length, 5);
});

test('rejects a changed SSID patch before reserving the plugin directory or invoking Git', () => {
  const io = {
    lstatSync: () => undefined,
    mkdirSync: () => assert.fail('reserved plugin directory'),
    readFileSync: name => readFileSync(name, 'utf8') + (name.pathname.endsWith('0f08aeb-963cab1.patch') ? 'changed' : ''),
  };
  assert.throws(() => prepareWifiProvPlugin({ io, run: () => assert.fail('invoked Git') }), /0f08aeb-963cab1 校验失败/);
});

test('never writes to an existing or concurrently created plugin, including dirty sources', () => {
  const io = { lstatSync: () => ({ isFile: () => true }), readFileSync: () => patch };
  for (const state of ['clean', 'modified', 'untracked']) {
    const calls = [];
    const run = args => {
      calls.push(args[0]);
      if (state === 'modified') throw Error();
      if (state === 'untracked' && args[0] === 'ls-files') return 'android/src/Other.java';
    };
    const prepare = () => prepareWifiProvPlugin({ io, run });
    if (state === 'clean') assert.match(prepare(), /未修改/);
    else assert.throws(prepare, /未写入/);
    assert.deepEqual(calls, state === 'modified' ? ['diff'] : ['diff', 'ls-files']);
  }
  const race = { lstatSync: () => undefined, readFileSync, mkdirSync() { throw Error('EEXIST'); } };
  assert.throws(() => prepareWifiProvPlugin({ io: race, run: () => assert.fail() }), /EEXIST/);
});

test('an explicit SDK location prevents a redundant download, even if blank or using Windows separators', () => {
  const gradle = path.join(parent, 'gradle-user');
  const env = { GRADLE_USER_HOME: gradle };
  const local = fileURLToPath(new URL('../android/local.properties', import.meta.url));
  const settings = new Map([[local, '# wifiProvSdkDir=/old\nsdk.dir=C:/Android\n']]);
  const io = { existsSync: file => settings.has(file), readFileSync: file => settings.get(file) };
  assert.equal(sdkOverride(io, env), undefined);
  for (const value of ['wifiProvSdkDir=', '  wifiProvSdkDir : C:/My SDK', 'wifiProvSdkDir ../sdk']) {
    settings.set(local, value);
    assert.equal(sdkOverride(io, env), local);
  }
  const project = path.join(path.dirname(local), 'gradle.properties');
  settings.set(project, 'wifiProvSdkDir=x');
  assert.equal(sdkOverride(io, env), project);
  const user = path.join(gradle, 'gradle.properties');
  settings.set(user, 'wifiProvSdkDir=y');
  assert.equal(sdkOverride(io, env), user);
  assert.equal(sdkOverride(io, { ...env, ORG_GRADLE_PROJECT_wifiProvSdkDir: 'z' }), 'ORG_GRADLE_PROJECT_wifiProvSdkDir');
});

function fixture({ existing = false, diffFails = false, untracked = '', result = tree, failCheck = false } = {}) {
  const calls = [];
  const io = {
    lstatSync(name) {
      if (!existing) return;
      if (name === sdk || name === path.join(sdk, '.git')) return { isDirectory: () => true };
      if (name === path.join(sdk, 'provisioning', 'build.gradle')) return { isFile: () => true };
    },
    readFileSync(name) {
      assert.equal(name, path.join(parent, 'capacitor-wifiprov', 'patches', 'esp-provisioning-owner-lifecycle.patch'));
      return patch.replace(/\n/g, '\r\n');
    },
    mkdirSync(...args) { calls.push(['mkdir', ...args]); },
  };
  const run = (args, input) => {
    calls.push(args);
    if (args[0] === 'apply') assert.equal(input, patch);
    if (failCheck && args.includes('--check')) throw Error('check');
    if (diffFails && args[0] === 'diff') throw Error('diff');
    if (args[0] === 'ls-files') return untracked;
    if (args[0] === 'write-tree') return result;
  };
  return { calls, io, prepare: () => prepareWifiProvSdk({ io, run }) };
}

test('reserves only the new sibling, checks the normalized patch, base and resulting tree', () => {
  const f = fixture();
  assert.match(f.prepare(), /已准备并校验/);
  assert.deepEqual(f.calls, [
    ['mkdir', sdk],
    ['clone', '-c', 'core.autocrlf=false', '--no-checkout', 'https://github.com/espressif/esp-idf-provisioning-android.git', '.'],
    ['checkout', '--detach', 'b83b78543fcd7ae24c9acbefdc17cad3ed4a3607'],
    ['apply', '--check', '--index', '-'], ['apply', '--index', '-'], ['write-tree'],
  ]);
});

test('a ready SDK only receives read-only checks, even without a sibling plugin', () => {
  const f = fixture({ existing: true });
  f.io.readFileSync = () => { throw Error('no plugin'); };
  assert.match(f.prepare(), /已就绪/);
  assert.deepEqual(f.calls, [
    ['diff', '--quiet', '--no-ext-diff', '--no-textconv', tree, '--'],
    ['ls-files', '--others', '--exclude-standard', '--', 'provisioning'],
  ]);
});

test('never clones into a pre-existing or concurrently created directory', () => {
  for (const directory of [false, true]) {
    const f = fixture();
    f.io.lstatSync = name => name === sdk ? { isDirectory: () => directory } : undefined;
    assert.throws(f.prepare, /local\.properties.*wifiProvSdkDir/);
    assert.deepEqual(f.calls, []);
  }
  const race = fixture();
  race.io.mkdirSync = () => { throw Error('EEXIST'); };
  assert.throws(race.prepare, /local\.properties/);
  assert.deepEqual(race.calls, []);
});

test('does not touch a modified tree or untracked module source', () => {
  for (const options of [{ diffFails: true }, { untracked: 'provisioning/src/other.java' }]) {
    const f = fixture({ existing: true, ...options });
    assert.throws(f.prepare, /local\.properties/);
    assert(f.calls.every(([name]) => ['diff', 'ls-files'].includes(name)));
  }
});

test('stops before cloning on a missing or altered patch, and never repairs a failed checkout', () => {
  for (const read of [() => { throw Error('missing'); }, () => patch + 'changed']) {
    const f = fixture();
    f.io.readFileSync = read;
    assert.throws(f.prepare, /补丁/);
    assert.deepEqual(f.calls, []);
  }
  const check = fixture({ failCheck: true });
  assert.throws(check.prepare, /准备失败/);
  assert.deepEqual(check.calls.at(-1), ['apply', '--check', '--index', '-']);
  const mismatch = fixture({ result: '0'.repeat(40) });
  assert.throws(mismatch.prepare, /Git 树/);
  assert.deepEqual(mismatch.calls.at(-1), ['write-tree']);
});
