import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { prepareWifiProvSdk } from './prepare-wifiprov-sdk.mjs';

// Use the patch shipped with the App. No adjacent checkout, temporary files
// or Git process are needed for these tests.
const appPatch = readFileSync(new URL('../docs/patches/capacitor-wifiprov-8cc0af3-e7154fa.patch', import.meta.url), 'utf8');
const patch = appPatch.replace(/\r\n/g, '\n').split('+++ b/patches/esp-provisioning-owner-lifecycle.patch\n')[1]
  .split('\ndiff --git ')[0].split('\n').filter(line => line.startsWith('+')).map(line => line.slice(1) + '\n').join('');
const parent = fileURLToPath(new URL('../../', import.meta.url));
const sdk = path.join(parent, 'esp-idf-provisioning-android');
const tree = 'b1ab35850843341e620284fc5a79f1471ee27c9c';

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
