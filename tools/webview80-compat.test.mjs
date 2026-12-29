import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createRequire } from 'node:module';
import test from 'node:test';
import { buildPlan, executePlan, inspectTargets, projectRoot } from './build-webview80.mjs';
import { originalHashes, patchSource } from './prepare-webview80-dnd.mjs';
import { hintPhoneStartup } from './preload-phone-startup.mjs';

const require = createRequire(import.meta.url);

test('legacy profile targets Chrome 80 without changing parent or normal build outputs', () => {
  const inherited = {...process.env, BROWSERSLIST: 'last 1 Chrome version', NG_BUILD_OPTIMIZE_CHUNKS: 'true'};
  const plan = buildPlan(['--configuration', 'production,local-device'], inherited);
  const result = inspectTargets(plan.env);
  assert.deepEqual(result.targets, ['chrome80.0']);
  assert.equal(result.chunkOptimizationEnabled, false);
  assert.equal(inherited.BROWSERSLIST, 'last 1 Chrome version');
  assert.equal(inherited.NG_BUILD_OPTIMIZE_CHUNKS, 'true');
  const destinations = plan.steps.flatMap(({args}) => args.flatMap((arg, i) =>
    ['--outDir','--output-path'].includes(arg) ? [args[i+1]] : []));
  assert.deepEqual(destinations, ['webview80-stage/template', 'webview80-stage/panel', 'webview80-candidate']
    .map(dir => join(projectRoot, 'dist', dir)));
  assert.ok(plan.steps.some(({args}) => args.includes('production,local-device,webview80')));
  assert.throws(() => buildPlan(['--output-path', 'www']), /Unknown option/);
  const angular = require('../angular.json').projects.app.architect.build;
  assert.equal(angular.options.outputPath.base, 'www');
  assert.deepEqual(angular.options.polyfills, ['src/polyfills.ts']);
  assert.ok(angular.configurations.webview80.assets.find(a => a.input === 'public')
    .ignore.includes('custom-panel-runtime/**'));
});

test('the company phone build keeps its screen guard, region and WebView 80 compatibility', () => {
  const plan = buildPlan(['--configuration', 'production,cloud-phone-qa']);
  const step = plan.steps.find(s => s.name === 'app chrome80');
  const candidate = join(projectRoot, 'dist', 'webview80-candidate');
  assert.equal(step.args[step.args.indexOf('--output-path') + 1], candidate);
  assert.equal(plan.steps.at(-1).args[1], join(candidate, 'browser'));
  const angular = require('../angular.json').projects.app.architect.build.configurations;
  const configs = step.args[step.args.indexOf('--configuration') + 1].split(',');
  assert.deepEqual(configs, ['production', 'cloud-phone-qa', 'webview80']);
  const merged = Object.assign({}, ...configs.map(name => angular[name]));
  assert.equal(merged.fileReplacements[0].with, 'src/environments/environment.cloud-phone-qa.ts');
  assert.equal(merged.browser, 'src/main.phone-qa.ts');
  const i = step.args.indexOf('--ts-config');
  const tsconfig = require('../' + (i < 0 ? merged.tsConfig : step.args[i + 1]));
  assert.deepEqual(tsconfig.files, [merged.browser, ...merged.polyfills]);
  assert.equal(tsconfig.extends, './tsconfig.webview80.json');
  assert.equal(plan.steps.some(s => s.name.startsWith('phone QA environment')), false);
  assert.throws(() => buildPlan(['--configuration', 'production,local,cloud-phone-qa']), /cloud-phone-qa/);
});

test('WebView80 BLE timer is explicit and never selects another preset or the native webDir', () => {
  const qa = ['--configuration', 'production,cloud-phone-qa'];
  const flag = '--cloud-ble-timer';
  const inherited = { BLINKER_CLOUD_BLE_TIMER_PROFILE: 'unused', BLINKER_CLOUD_BLE_TIMER_SHA256: 'bad' };
  for (const args of [[], qa, [...qa, '--cloud-phone-sync']]) {
    const normal = buildPlan(args, inherited);
    assert.deepEqual(normal.steps, buildPlan(args, {}).steps);
    assert.ok(!normal.steps.flatMap(step => step.args).some(arg => arg.startsWith('--define=')));
  }
  for (const args of [[], ['--configuration', 'production,cloud-beta'],
      ['--configuration', 'production,phone-qa-honor-timer'], [...qa, '--cloud-phone-sync']]) {
    assert.throws(() => buildPlan([...args, flag], {}), /isolated production,cloud-phone-qa/);
  }
  assert.throws(() => buildPlan([...qa, flag, flag], {}), /Duplicate --cloud-ble-timer/);
});

test('the normal phone sync builds Chrome 80 sub-apps once and audits the flat Capacitor webDir', () => {
  const command = require('../package.json').scripts['build:cloud-phone-qa'].split(' ');
  const plan = buildPlan(command.slice(2));
  const candidate = buildPlan(['--configuration', 'production,cloud-phone-qa']);
  assert.deepEqual(plan.steps.map(s => s.name), [
    'pinned dnd compatibility', 'template types', 'template chrome80', 'template runtime APIs',
    'panel chrome80', 'panel pack chrome80', 'app chrome80', 'phone startup module hints', 'final syntax audit',
  ]);
  assert.deepEqual(plan.steps.slice(0, -3), candidate.steps.slice(0, -3));
  assert.equal(plan.env.BLINKER_WEBVIEW80_BUILD, '1');
  assert.equal(plan.env.BROWSERSLIST_CONFIG, candidate.env.BROWSERSLIST_CONFIG);
  const app = plan.steps.at(-3);
  for (const target of [plan, candidate]) {
    assert.equal(target.steps.at(-2).args[1], target.steps.at(-1).args[1]);
  }
  assert.ok(!buildPlan([]).steps.some(s => s.name === 'phone startup module hints'));
  assert.deepEqual(app.args.slice(1), ['build', 'app', '--configuration',
    'production,cloud-phone-qa,webview80', '--ts-config', 'tsconfig.phone-qa.json']);
  const angular = require('../angular.json').projects.app.architect.build;
  const merged = Object.assign({}, angular.options, ...app.args[4].split(',').map(name => angular.configurations[name]));
  assert.deepEqual(merged.outputPath, {base: 'www', browser: ''});
  assert.deepEqual(plan.steps.at(-1).args, [
    join(projectRoot, 'tools', 'audit-webview80-syntax.cjs'), join(projectRoot, 'www'),
    join(projectRoot, 'dist', 'webview80-stage', 'cloud-phone-syntax-audit.json'),
  ]);
  const invoked = [];
  assert.equal(executePlan(plan, (_, args) => {
    invoked.push(args);
    return { status: args === plan.steps.at(-1).args ? 1 : 0 };
  }), 1, 'a failed final audit must fail the web build before native sync');
  assert.deepEqual(invoked, plan.steps.map(step => step.args));
  plan.steps.at(-1).args[1] = 'different-directory';
  assert.throws(() => executePlan(plan, () => assert.fail('unexpected build')), /audited assets/);
});

test('phone startup hints flatten local static edges and only the first routes once', () => {
  const html = '<head></head><body><link rel="modulepreload" href="chunk-A.js">' +
    '<script src="main-M.js" type="module"></script><script defer src="scripts-X.js"></script></body>';
  const assets = {
    'main-M.js': 'import "./chunk-A.js"; import("./chunk-B.js").then(m=>m.HomePage);' +
      'import("./chunk-C.js").then(m=>m.TabDeviceComponent);import("./chunk-D.js").then(m=>m.LoginPage);' +
      'import("./chunk-E.js").then(m=>m.DevicePage); import("../chunk-X.js");' +
      'import("https://example.invalid/chunk-X.js").then(m=>m.HomePage);import("./chunk-X.js").then(m=>x.HomePage);',
    'chunk-A.js': 'export * from "./chunk-F.js";',
    'chunk-F.js': 'import "./chunk-A.js";',
    'chunk-B.js': 'import "./chunk-F.js";',
    'chunk-C.js': 'import("./chunk-G.js");',
    'chunk-D.js': 'import "./chunk-H.js";',
    'chunk-H.js': '',
    'chunk-E.js': '',
    'chunk-G.js': '',
    'chunk-X.js': '',
  };
  const read = name => { assert.ok(Object.hasOwn(assets, name)); return assets[name]; };
  const output = hintPhoneStartup(html, read);
  assert.deepEqual([...output.matchAll(/rel="modulepreload" href="(.*?)"/g)].map(m => m[1]).sort(), Object.keys(assets).filter(name => !/^chunk-[EGX]/.test(name)).sort());
  assert.equal(hintPhoneStartup(output, read), output);
  assert.throws(() => hintPhoneStartup('<head></head>', read), /hashed Angular/);
});

test('only local boot exports and static dependencies join the first wave, never the deferred device modules', () => {
  const html = '<head></head><script src="main-X.js" type="module"></script>';
  const assets = {
    'main-X.js': 'import "./chunk-S.js";import("./chunk-D.js").then(m=>m.DevicePage);' +
      'import("./chunk-G.js").then(({installLabScreenGuard})=>installLabScreenGuard());' +
      'import("../chunk-N.js");import("https://example.invalid/chunk-N.js");',
    'chunk-S.js': 'import("./chunk-P.js");import("./chunk-I.js");import("./chunk-W.js");',
    'chunk-G.js': 'export {a as installLabScreenGuard};',
    'chunk-P.js': 'import "./chunk-B.js";export {s as SecureStorageNative};',
    'chunk-B.js': 'export * from "./chunk-S.js";',
    'chunk-I.js': 'export {a as startHardwareBackButton};',
    'chunk-W.js': 'import("./chunk-N.js");a.startKeyboardAssist();export {a as SecureStorageWeb};',
    'chunk-D.js': 'import "./chunk-S.js";import "./chunk-C.js";import("./chunk-N.js");',
    'chunk-C.js': 'import "./chunk-D.js";import "./chunk-P.js";',
  };
  const read = name => { assert.ok(Object.hasOwn(assets, name), name); return assets[name]; };
  const output = hintPhoneStartup(html, read);
  assert.deepEqual([...output.matchAll(/rel="modulepreload" href="(.*?)"/g)].map(m => m[1]).sort(),
    ['chunk-B.js', 'chunk-G.js', 'chunk-I.js', 'chunk-P.js', 'chunk-S.js', 'main-X.js']);
  assert.ok(output.includes('<meta name="blinker-device-modules" content="chunk-D.js chunk-C.js">'));
  assert.equal(hintPhoneStartup(output, read), output);
});

test('only the explicit company phone profile can opt into writing the native webDir', () => {
  const flag = '--cloud-phone-sync';
  assert.throws(() => buildPlan([flag]), /cloud-phone-qa/);
  for (const profile of ['production,cloud-beta', 'production,phone-qa-redmi', 'production,local,cloud-phone-qa']) {
    assert.throws(() => buildPlan(['--configuration', profile, flag]), /cloud-phone-qa/);
  }
  assert.throws(() => buildPlan(['--configuration', 'production,cloud-phone-qa', flag, flag]), /Duplicate/);
});

test('pinned drag code rejects an unexpected dependency before patching', () => {
  const upstream = dirname(require.resolve('@dnd-kit/dom'));
  for (const name of Object.keys(originalHashes)) {
    const source = readFileSync(join(upstream, name));
    assert.doesNotThrow(() => patchSource(name, source));
    assert.throws(() => patchSource(name, Buffer.concat([source, Buffer.from('\n')])), /drifted/);
  }
});

test('final audit rejects missing sub-apps and nested syntax unsupported on the phone', t => {
  const dir = mkdtempSync(join(tmpdir(), 'blinker-webview80-check-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const put = (file, data) => {
    const target = join(dir, file);
    mkdirSync(dirname(target), {recursive:true});
    writeFileSync(target, data);
  };
  const audit = expected => {
    const run = spawnSync(process.execPath, ['tools/audit-webview80-syntax.cjs', dir],
      {cwd:projectRoot, encoding:'utf8', timeout:30000});
    assert.equal(run.status, expected, run.stderr);
    return JSON.parse(run.stdout);
  };
  put('main-X.js', 'class App{}');
  put('polyfills-X.js', 'void 0;');
  assert.equal(audit(1).missing.length, 2);
  put('device-template/assets/device-template.js', 'class Private { #x(){} }');
  put('custom-panel-runtime/runtime.json', JSON.stringify({script:'class A { static { this.y ??= 1; } }'}));
  assert.deepEqual(audit(1).violations.map(x => x.feature).sort(),
    ['class-private-method', 'class-static-blocks', 'logical-assignment']);
  put('device-template/assets/device-template.js', 'void 0;');
  put('custom-panel-runtime/runtime.json', JSON.stringify({script:'void 0;'}));
  assert.equal(audit(0).scripts, 4);
});
