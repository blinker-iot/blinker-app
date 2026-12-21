import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createRequire } from 'node:module';
import test from 'node:test';
import { buildPlan, inspectTargets, projectRoot } from './build-webview80.mjs';
import { originalHashes, patchSource } from './prepare-webview80-dnd.mjs';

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
