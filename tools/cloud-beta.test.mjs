import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import vm from 'node:vm';
import { appOtaProfile, nativeReadyTimeout } from './app-ota-profile.mjs';
import { androidBetaName, bc5Profile, cloudBetaEnvironment, verifyNativeInputs } from './sync-cloud-beta.mjs';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const read = name => readFileSync(new URL(`../${name}`, import.meta.url), 'utf8');
const beta = { appId: 'tech.diandeng.iot.beta', appName: androidBetaName(), loggingBehavior: 'none',
  server: { androidScheme: 'https', cleartext: false } };
const plugins = [{ pkg: '@aparajita/capacitor-secure-storage', classpath: 'SecureStorage' }];
const cleanNetworkSecurityXml = xml => xml.replace(/^\uFEFF/, '')
  .replace(/^\s*<\?xml\s+[^?]*\?>\s*/, '').replace(/<!--[\s\S]*?-->/g, '').trim();
// A deliberately narrow static resource contract, not a second runtime policy
// implementation: exactly one fixed AP domain and no trust/CA overrides.
const assertProvisioningCleartextScope = xml => assert.match(cleanNetworkSecurityXml(xml),
  /^<network-security-config>\s*<base-config\s+cleartextTrafficPermitted="false"\s*\/>\s*<domain-config\s+cleartextTrafficPermitted="true">\s*<domain\s+includeSubdomains="false">\s*192\.168\.4\.1\s*<\/domain>\s*<\/domain-config>\s*<\/network-security-config>$/);

test('company test phones boot the idle guard without changing the regular beta entry', () => {
  const build = JSON.parse(read('angular.json')).projects.app.architect.build;
  const profile = build.configurations['cloud-phone-qa'];
  const scripts = JSON.parse(read('package.json')).scripts;
  assert.equal(scripts['build:cloud-phone-qa'], 'node tools/build-webview80.mjs --configuration production,cloud-phone-qa --cloud-phone-sync');
  assert.equal(scripts['prebuild:cloud-phone-qa'], undefined, 'the compatibility plan already builds both sub-apps');
  assert.equal(scripts['sync:cloud-phone-qa'], 'pnpm run build:cloud-phone-qa && node tools/sync-cloud-beta.mjs');
  assert.equal(profile.browser, 'src/main.phone-qa.ts');
  assert.match(read(profile.browser), /import '\.\/compat\/phone-qa-screen'/);
  assert.deepEqual(JSON.parse(read(profile.tsConfig)).files, [profile.browser, 'src/polyfills.ts']);
  assert.deepEqual(profile.fileReplacements, [{
    replace: 'src/environments/environment.ts', with: 'src/environments/environment.cloud-phone-qa.ts',
  }]);
  assert.equal(build.configurations['cloud-beta'].browser ?? build.options.browser, 'src/main.ts');
  assert.equal(build.configurations.production.browser ?? build.options.browser, 'src/main.ts');
});

test('cloud beta has an explicit production Web build followed by official native sync', () => {
  const pkg = JSON.parse(read('package.json'));
  const angular = JSON.parse(read('angular.json'));
  assert.equal(pkg.scripts['build:cloud-beta'], 'ng build app --configuration production,cloud-beta');
  assert.equal(pkg.scripts['prebuild:cloud-beta'], 'pnpm run prebuild');
  assert.equal(pkg.scripts['sync:cloud-beta'], 'pnpm run build:cloud-beta && node tools/sync-cloud-beta.mjs');
  assert.equal(angular.projects.app.architect.build.configurations['cloud-beta']
    .fileReplacements[0].with, 'src/environments/environment.cloud-beta.ts');
});

test('the actual beta opens automation, Task and Direct without mutating production', () => {
  const production = { production: true, gatewayBaseUrl: 'https://iot.yiyu.pro', deployment: Object.freeze({
    notifications: true, messages: true, tasks: false, automation: false,
    directAccess: false, directedSharing: false, consoleLinks: false,
  }) };
  const compiled = ts.transpileModule(read('src/environments/environment.cloud-beta.ts'),
    { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText;
  const sandbox = { exports: {}, require: name => {
    assert.equal(name, './environment.prod');
    return { environment: production };
  } };
  vm.runInNewContext(compiled, sandbox);
  const selected = JSON.parse(JSON.stringify(sandbox.exports.environment));
  assert.deepEqual(selected, { ...production, wifiProvSealedFirstInstall: false,
    deployment: { ...production.deployment, automation: true, tasks: true, directAccess: true, directedSharing: true, consoleLinks: true } });
  assert.equal(production.deployment.automation, false);
  assert.equal(production.deployment.tasks, false);
  assert.equal(production.deployment.directAccess, false);
  const explicit = { ...sandbox, exports: {}, BLINKER_WIFIPROV_SEALED_FIRST_INSTALL: true };
  vm.runInNewContext(compiled, explicit);
  assert.equal(explicit.exports.environment.wifiProvSealedFirstInstall, true);
  assert.throws(() => vm.runInNewContext(compiled, { ...explicit, exports: {}, BLINKER_BC5_GATEWAY_ORIGIN: 'https://example.com', URL }));
});

test('the existing panel packer declares its direct build dependency from the lock', () => {
  const pkg = JSON.parse(read('package.json'));
  assert.equal(pkg.devDependencies.esbuild, '0.28.2');
  assert.match(read('tools/custom-panel/pack.mjs'), /from 'esbuild'/);
  assert.match(read('pnpm-lock.yaml'), /      esbuild:\r?\n        specifier: 0\.28\.2\r?\n        version: 0\.28\.2/);
});

test('profile selection preserves the caller environment and rejects local trust', () => {
  const env = { KEEP: 'unchanged' };
  assert.deepEqual(cloudBetaEnvironment(env), { KEEP: 'unchanged', BLINKER_APP_PROFILE: 'cloud-beta' });
  assert.deepEqual(env, { KEEP: 'unchanged' });
  for (const invalid of [{ BLINKER_APP_PROFILE: 'other' }, { BLINKER_LOCAL_CLEARTEXT: '1' },
    { BLINKER_DEBUG_NETWORK_CONFIG_DIR: '/local-ca' }]) {
    assert.throws(() => cloudBetaEnvironment(invalid));
  }
});

test('actual Capacitor config selects a parallel package with HTTPS and no argument logging', () => {
  const compiled = ts.transpileModule(read('capacitor.config.ts'),
    { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText;
  function config(env) {
    const sandbox = { exports: {}, process: { env }, require: name => {
      if (name === './tools/app-ota-profile.mjs') return { appOtaProfile };
      assert.equal(name, './tools/sync-cloud-beta.mjs');
      return { androidBetaName, bc5Profile };
    } };
    vm.runInNewContext(compiled, sandbox);
    return sandbox.exports.default;
  }
  const standard = config({});
  assert.equal(standard.appId, 'tech.diandeng.iot');
  assert.match(standard.plugins.Wechat?.appId ?? '', /^wx[0-9a-f]{16}$/);
  assert.equal(standard.plugins.Wechat.universalLink, 'https://iot.yiyu.pro/wechat/');
  const selected = config(cloudBetaEnvironment({}));
  assert.equal(selected.plugins.Wechat, undefined);
  verifyNativeInputs(selected, plugins);
  const productionId = 'wx1111111111111111';
  const betaId = 'wx2222222222222222';
  const both = { BLINKER_WECHAT_APP_ID: productionId, BLINKER_BETA_WECHAT_APP_ID: betaId };
  const registered = [...plugins, {
    pkg: 'capacitor-wechat', classpath: 'tech.diandeng.capacitor.wechat.WechatPlugin',
  }];
  assert.equal(config(both).plugins.Wechat.appId, productionId);
  assert.equal(config({ BLINKER_BETA_WECHAT_APP_ID: betaId }).plugins.Wechat.appId, standard.plugins.Wechat.appId);
  assert.equal(config(cloudBetaEnvironment({ BLINKER_WECHAT_APP_ID: productionId })).plugins.Wechat, undefined);
  const configured = config(cloudBetaEnvironment(both));
  assert.equal(configured.plugins.Wechat.appId, betaId);
  verifyNativeInputs(configured, registered, undefined, undefined, false, betaId);
  assert.throws(() => verifyNativeInputs(configured, registered), /WeChat/);
  assert.throws(() => verifyNativeInputs(selected, registered, undefined, undefined, false, betaId), /WeChat/);
  assert.throws(() => verifyNativeInputs(configured, plugins, undefined, undefined, false, betaId), /WeChat/);
  assert.throws(() => verifyNativeInputs(configured, registered, undefined, undefined, false, productionId), /WeChat/);
  assert.throws(() => config({ BLINKER_WECHAT_APP_ID: 'invalid' }), /BLINKER_WECHAT_APP_ID/);
  assert.throws(() => config(cloudBetaEnvironment({ BLINKER_BETA_WECHAT_APP_ID: '' })), /BLINKER_BETA_WECHAT_APP_ID/);
  const sealed = config(cloudBetaEnvironment({ BLINKER_WIFIPROV_SEALED_FIRST_INSTALL: '1' }));
  verifyNativeInputs(sealed, plugins, undefined, undefined, true);
  assert.throws(() => verifyNativeInputs(sealed, plugins));
  assert.throws(() => config({ BLINKER_WIFIPROV_SEALED_FIRST_INSTALL: '1' }));
  assert.throws(() => cloudBetaEnvironment({ BLINKER_WIFIPROV_SEALED_FIRST_INSTALL: '1', BLINKER_BC5_CANDIDATE: '1' }));
  assert.equal(selected.appName, androidBetaName());
  assert.throws(() => config({ BLINKER_APP_PROFILE: 'cloud-beta', BLINKER_LOCAL_CLEARTEXT: '1' }));
  assert.throws(() => config({ BLINKER_APP_PROFILE: 'unknown' }));
});

test('native gate rejects missing registration, wrong package, remote server and insecure origin', () => {
  verifyNativeInputs(beta, plugins);
  for (const config of [{ ...beta, appId: 'tech.diandeng.iot.debug' },
    { ...beta, appId: 'iot.diandeng.tech.beta' },
    { ...beta, loggingBehavior: 'debug' }, { ...beta, server: { androidScheme: 'http', cleartext: true } },
    { ...beta, server: { ...beta.server, url: 'https://example.com' } }]) {
    assert.throws(() => verifyNativeInputs(config, plugins));
  }
  for (const registry of [null, [], [{ ...plugins[0], classpath: '' }]]) {
    assert.throws(() => verifyNativeInputs(beta, registry));
  }
});

test('both sync and Gradle reject a missing or stale embedded beta name', () => {
  const patch = JSON.parse(read('package.json')).blinkerBetaPatch;
  for (const appName of [undefined, '点灯', '点灯 测试3.0.' + patch, androidBetaName(patch === 1 ? 2 : 1)]) {
    assert.throws(() => verifyNativeInputs({ ...beta, appName }, plugins), /beta name/);
  }
  const gate = read('android/app/build.gradle').split("tasks.register('verifyCloudBetaConfig')")[1];
  assert.ok(gate.includes('config.appName != "点灯${betaVersion}".toString()'));
});

test('Android beta stays separate from debug local trust and has a guarded native registry', () => {
  const gradle = read('android/app/build.gradle');
  assert.match(gradle, /beta\s*\{\s*initWith debug\s*applicationIdSuffix "\.beta"/);
  assert.match(gradle, /name == 'preBetaBuild'.*verifyCloudBetaConfig/);
  assert.match(gradle, /android\.sourceSets\.debug\.manifest/);
  assert.match(gradle, /mainAssets = android\.sourceSets\.getByName\('main'\)\.assets/);
  assert.match(gradle, /roots = mainAssets\.srcDirs/);
  assert.match(gradle, /roots\.size\(\) != 1 \|\| betaAssets\.srcDirs\.any/);
  assert.match(gradle, /def assets = roots\.iterator\(\)\.next\(\)/);
  assert.doesNotMatch(gradle, /file\('src\/main\/assets/);
  assert.doesNotMatch(gradle, /android\.sourceSets\.beta/);
  assert.match(read('android/app/src/beta/AndroidManifest.xml'), /usesCleartextTraffic="false"/);
});

test('only the beta packaging gate checks the synced updater deadline against the native patch', () => {
  const gradle = read('android/app/build.gradle');
  const gate = gradle.match(/tasks\.register\('verifyCloudBetaConfig'\) \{[\s\S]*?\r?\n\}/)?.[0];
  assert.ok(gate);
  const policy = gate.match(/def expectedReadyTimeout = betaPatch >= (\d+) \? (\d+) : (\d+)/);
  assert.ok(policy);
  const [threshold, current, original] = policy.slice(1).map(Number);
  for (const patch of [1, 2, 3, 999999]) {
    const deadline = patch >= threshold ? current : original;
    assert.equal(deadline, patch === 1 ? 30000 : 60000);
    assert.equal(deadline, nativeReadyTimeout('cloud-beta', patch));
  }
  assert.match(gate, /def readyTimeout = config\.plugins\?\.CapacitorUpdater\?\.appReadyTimeout/);
  assert.match(gate, /if \(!\(readyTimeout instanceof Integer\) \|\| readyTimeout != expectedReadyTimeout\) \{\s*throw new GradleException/);
  assert.doesNotMatch(gradle.replace(gate, ''), /appReadyTimeout/);
});

test('beta references the fixed provisioning-only network policy without enabling global cleartext', () => {
  const manifest = read('android/app/src/beta/AndroidManifest.xml');
  const application = manifest.match(/<application\b[^>]*>/)?.[0];
  assert(application, 'beta application overlay is required');
  assert.match(application, /android:usesCleartextTraffic="false"/);
  assert.match(application, /android:networkSecurityConfig="@xml\/wifiprov_network_security_config"/);
  const replaced = application.match(/tools:replace="([^"]+)"/)?.[1].split(',').map(value => value.trim());
  assert(replaced?.includes('android:usesCleartextTraffic'));
  assert(replaced?.includes('android:networkSecurityConfig'));
  assert.doesNotMatch(read('android/app/src/main/AndroidManifest.xml'), /wifiprov_network_security_config/);
  verifyNativeInputs(beta, plugins); // The Capacitor HTTPS/cleartext=false contract is unchanged.
});

test('provisioning cleartext policy admits only the exact AP, never Cloud, LAN ranges or CA overrides', () => {
  const xml = cleanNetworkSecurityXml(read('android/app/src/beta/res/xml/wifiprov_network_security_config.xml'));
  assertProvisioningCleartextScope(xml);
  for (const invalid of [
    xml.replace(/(<base-config\s+cleartextTrafficPermitted=)"false"/, '$1"true"'),
    xml.replace('includeSubdomains="false"', 'includeSubdomains="true"'),
    xml.replace('192.168.4.1', '*.192.168.4.1'),
    xml.replace('192.168.4.1', '192.168.0.0/16'),
    xml.replace('192.168.4.1', '192.168.1.1'),
    xml.replace('192.168.4.1', 'iot.yiyu.pro'),
    xml.replace('192.168.4.1', 'mqtt.yiyu.pro'),
    xml.replace('</domain-config>', '<domain includeSubdomains="false">192.168.1.2</domain></domain-config>'),
    xml.replace('</network-security-config>', '<domain-config cleartextTrafficPermitted="true"><domain includeSubdomains="false">example.com</domain></domain-config></network-security-config>'),
    xml.replace('</network-security-config>', '<debug-overrides><trust-anchors><certificates src="user"/></trust-anchors></debug-overrides></network-security-config>'),
  ]) assert.throws(() => assertProvisioningCleartextScope(invalid));
});

test('maintained Geolocation keeps one registered plugin and fixed reviewed sources', () => {
  const settings = read('android/settings.gradle');
  assert(settings.indexOf("apply from: 'capacitor.settings.gradle'") < settings.indexOf("project(':capacitor-geolocation').projectDir"));
  const native = read('android/geolocation/build.gradle');
  assert.match(native, /version != '8\.2\.2'/);
  assert.doesNotMatch(native, /implementation.*io\.ionic\.libs:iongeolocation-android/);
  assert.match(read('tools/source-handoff.mjs'), /APP_TREES[^;]+android\/geolocation/);
  assert.match(read('android/geolocation/README.md'), /Default is off/);
});

test('system one-shot uses the existing owner without Google acquisition or another deadline', () => {
  const plugin = read('android/geolocation/src/main/kotlin/com/capacitorjs/plugins/geolocation/GeolocationPlugin.kt');
  const oneShot = plugin.slice(plugin.indexOf('private fun getPosition('), plugin.indexOf('private fun getJSObjectForSystemLocation('));
  assert.match(oneShot, /SystemLocationProvider\(/);
  assert(oneShot.indexOf('owner.linkCancellation') < oneShot.indexOf('provider.start()'));
  assert.doesNotMatch(oneShot, /controller\.getCurrentPosition|CoroutineStart|postDelayed/);
  assert.match(plugin, /IONGLOCController by lazy/);
  for (const key of ['source', 'timestamp', 'coordinateSystem']) assert(plugin.includes(`put("${key}"`));
  const adapter = read('android/geolocation/src/main/kotlin/com/capacitorjs/plugins/geolocation/SystemLocationProvider.kt');
  assert.doesNotMatch(adapter, /FusedLocationProviderClient|LocationServices|postDelayed/);
  assert.match(adapter, /LocationRequestCompat\.Builder\(1000\)/);
});

test('the beta naming scheme increments only the patch and rejects ambiguous patch numbers', () => {
  assert.equal(androidBetaName(), '点灯3.0.' + JSON.parse(read('package.json')).blinkerBetaPatch);
  assert.equal(androidBetaName(1), '点灯3.0.1');
  assert.equal(androidBetaName(10), '点灯3.0.10');
  assert.equal(androidBetaName(100), '点灯3.0.100');
  for (const patch of [0, -1, 1.5, '01', null, 1000000]) assert.throws(() => androidBetaName(patch));
});

test('Android beta identifies itself in the GitHub chooser shared with older installations', () => {
  const betaManifest = read('android/app/src/beta/AndroidManifest.xml');
  const android = read('android/app/src/main/AndroidManifest.xml');
  const label = (tag) => tag?.match(/android:label="([^"]+)"/)?.[1];
  const application = betaManifest.match(/<application\b[^>]*>/)?.[0];
  const activity = betaManifest.match(/<activity\b[^>]*android:name="tech\.diandeng\.iot\.MainActivity"[^>]*>/)?.[0];
  assert.notEqual(label(activity), 'Blinker 内测', 'The previous package has this exact chooser label');
  assert.equal(label(activity), '@string/blinker_beta_label');
  const gradle = read('android/app/build.gradle');
  assert.match(gradle, /onVariants\(selector\(\)\.withBuildType\("beta"\)\)/);
  assert.match(gradle, /output\.versionCode\.set\(3000000 \+ betaPatch\)/);
  assert.ok(gradle.includes('output.versionName.set("${betaVersion}-beta"'));
  assert.ok(gradle.includes('resValue "string", "blinker_beta_label", "点灯${betaVersion}"'));
  assert.equal(label(application), label(activity));
  // Android dispatches a registered public redirect. The client cannot
  // invent a per-build callback without a corresponding provider change.
  const github = android.match(/<data\b[^>]*android:path="\/github"[^>]*\/>/)?.[0];
  const scheme = github?.match(/android:scheme="([^"]+)"/)?.[1];
  const host = github?.match(/android:host="([^"]+)"/)?.[1];
  assert.equal(scheme + '://' + host + '/github', 'tech.diandeng.iot://auth/github');
  assert.match(read('src/app/core/services/auth.service.ts'),
    /GITHUB_CALLBACK_URL = 'tech\.diandeng\.iot:\/\/auth\/github'/);
  assert.doesNotMatch(betaManifest, /android:path="\/github"/);
});
