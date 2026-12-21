import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import { appOtaProfile } from './app-ota-profile.mjs';
import { androidBetaName, bc5Profile, cloudBetaEnvironment } from './sync-cloud-beta.mjs';

const pub = bits => generateKeyPairSync('rsa', { modulusLength: bits })
  .publicKey.export({ type: 'pkcs1', format: 'pem' });
const publicKey = pub(2048);
const feed = 'https://lab.example.invalid/updates';
const settings = (url, key) => appOtaProfile({ BLINKER_OTA_UPDATE_URL: url, BLINKER_OTA_PUBLIC_KEY: key });

test('production and company beta both require the explicit OTA pair at native config resolution', () => {
  const src = readFileSync(new URL('../capacitor.config.ts', import.meta.url), 'utf8');
  const compiled = ts.transpileModule(src, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText;
  const resolve = env => {
    const sandbox = { exports: {}, process: { env }, require: name => {
      if (name === './tools/app-ota-profile.mjs') return { appOtaProfile };
      assert.equal(name, './tools/sync-cloud-beta.mjs');
      return { androidBetaName, bc5Profile };
    }};
    vm.runInNewContext(compiled, sandbox);
    return sandbox.exports.default;
  };
  const pair = { BLINKER_OTA_UPDATE_URL: feed, BLINKER_OTA_PUBLIC_KEY: publicKey };
  for (const [appId, profile] of [['tech.diandeng.iot', env => env], ['tech.diandeng.iot.beta', cloudBetaEnvironment]]) {
    const disabled = resolve(profile({}));
    assert.equal(disabled.appId, appId);
    assert.deepEqual(disabled.plugins.CapacitorUpdater, appOtaProfile({}));
    assert.equal(disabled.plugins.CapacitorUpdater.autoUpdate, false);
    assert.equal(Object.hasOwn(disabled.plugins.CapacitorUpdater, 'autoDeleteFailed'), false);
    assert.throws(() => resolve(profile({ BLINKER_OTA_UPDATE_URL: feed })));
    assert.throws(() => resolve(profile({ BLINKER_OTA_PUBLIC_KEY: publicKey })));
    const enabled = resolve(profile(pair));
    assert.equal(enabled.appId, appId);
    assert.deepEqual(enabled.plugins.CapacitorUpdater, appOtaProfile(pair));
    assert.equal(enabled.plugins.CapacitorUpdater.autoDeleteFailed, false);
  }
});

test('the signed channel retains failed versions without disabling future background checks', () => {
  const cfg = settings(feed, publicKey);
  assert.deepEqual(cfg, {
    ...appOtaProfile(), autoUpdate: 'atBackground', autoDeleteFailed: false,
    updateUrl: feed, publicKey: publicKey.trim(),
  });
  assert.equal(Object.hasOwn(cfg, 'autoDeletePrevious'), false);
});

test('no default feed, background network, analytics or URL mutation', () => {
  const cfg = appOtaProfile();
  assert.equal(cfg.autoUpdate, false);
  for (const k of ['updateUrl','statsUrl','channelUrl']) assert.equal(cfg[k], '');
  assert.equal(cfg.allowModifyUrl, false);
});

test('explicit, pinned HTTPS release only', () => {
  const cfg = settings(feed, publicKey);
  assert.equal(cfg.autoUpdate, 'atBackground');
  assert.equal(cfg.updateUrl, feed);
  assert.equal(cfg.publicKey, publicKey.trim());
  for (const url of [undefined, 'bad', 'http://lab.example.invalid/updates',
    'https://user@example.invalid/updates', feed+'?token=1', feed+'#section']) {
    assert.throws(() => settings(url, publicKey));
  }
  for (const k of [undefined, 'not PEM', pub(1024), publicKey+publicKey]) assert.throws(() => settings(feed, k));
});
