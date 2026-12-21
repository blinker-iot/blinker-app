import { createPublicKey } from 'node:crypto';
import { readFileSync } from 'node:fs';

// Android's beta label and versionCode use this same package.json patch.
// Never derive a native timeout from the downloaded web bundle version.
export function nativeReadyTimeout(profile, patch) {
  return profile === 'cloud-beta' && Number.isInteger(patch) && patch >= 2 && patch <= 999999
    ? 60_000 : 30_000;
}

// Deliberately keep signing material out of the App. A release build accepts
// the public RSA verification key only, never a signing key or a token URL.
export function appOtaProfile(env = {}) {
  const patch = env.BLINKER_APP_PROFILE === 'cloud-beta'
    ? JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).blinkerBetaPatch
    : undefined;
  const base = {
    autoUpdate: false, updateUrl: '', statsUrl: '', channelUrl: '',
    allowModifyUrl: false, allowModifyAppId: false, allowPreview: false,
    resetWhenUpdate: true, appReadyTimeout: nativeReadyTimeout(env.BLINKER_APP_PROFILE, patch), disableJSLogging: true,
  };
  const url = env.BLINKER_OTA_UPDATE_URL;
  const publicKey = env.BLINKER_OTA_PUBLIC_KEY;
  if (!url && !publicKey) return base;
  if (!url || !publicKey) throw Error('OTA needs both the update endpoint and the public verification key');
  let endpoint;
  try { endpoint = new URL(url); } catch { throw Error('Invalid OTA endpoint'); }
  if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password || endpoint.search ||
      endpoint.hash || endpoint.href !== url || endpoint.pathname === '/') throw Error('Use an HTTPS update endpoint without credentials');
  const pem = publicKey.trim();
  if (!/^-----BEGIN RSA PUBLIC KEY-----\r?\n[A-Za-z0-9+/=\r\n]+\r?\n-----END RSA PUBLIC KEY-----$/.test(pem)) {
    throw Error('Expected an RSA public key in PKCS#1 PEM format');
  }
  const key = createPublicKey(pem);
  if (key.asymmetricKeyType !== 'rsa' || key.asymmetricKeyDetails.modulusLength < 2048) {
    throw Error('OTA verification needs RSA-2048 or stronger');
  }
  // Capgo checks the offered version against installed error bundles. Keep
  // a failed launch on disk so rollback cannot immediately reinstall it.
  return { ...base, autoUpdate: 'atBackground', autoDeleteFailed: false, updateUrl: endpoint.href, publicKey: pem };
}
