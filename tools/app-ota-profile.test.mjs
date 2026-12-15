import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { appOtaProfile } from './app-ota-profile.mjs';

const pub = bits => generateKeyPairSync('rsa', { modulusLength: bits })
  .publicKey.export({ type: 'pkcs1', format: 'pem' });
const publicKey = pub(2048);
const feed = 'https://lab.example.invalid/updates';
const settings = (url, key) => appOtaProfile({ BLINKER_OTA_UPDATE_URL: url, BLINKER_OTA_PUBLIC_KEY: key });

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
