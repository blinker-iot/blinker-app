import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { buildPlan, projectRoot } from './build-webview80.mjs';
import { verifyEsp8266Surface } from './verify-phone-qa.mjs';

const build = createRequire(import.meta.url)('../angular.json').projects.app.architect.build;
const name = 'phone-qa-redmi-8266';
const profile = build.configurations[name];

test('the dedicated Redmi pilot keeps its original QA environment and separate audited output', () => {
  const { outputPath, define, ...entries } = profile;
  const { outputPath: regularOutput, ...regular } = build.configurations['phone-qa-redmi'];
  assert.deepEqual(entries, regular);
  assert.notEqual(outputPath.base, regularOutput.base);
  assert.equal(outputPath.base, 'dist/phone-qa/redmi-8266');
  assert.deepEqual(define, { BLINKER_ESP8266_LAB: 'true' });
  const plan = buildPlan(['--configuration', 'production,' + name]);
  const app = plan.steps.find(step => step.name === 'app chrome80');
  assert.ok(app.args.includes('production,webview80,' + name));
  assert.equal(app.args.at(-1), join(projectRoot, outputPath.base));
  assert.equal(plan.steps.at(-2).args[1], join(projectRoot, outputPath.base, 'browser'));
  assert.equal(plan.steps.at(-1).args[1], 'redmi-8266');
  assert.throws(() => buildPlan(['--configuration', 'production,' + name, '--configuration', 'production']));
  assert.equal(build.options.define.BLINKER_ESP8266_LAB, 'false');
  for (const other of ['production', 'webview80', 'phone-qa-redmi', 'phone-qa-honor', 'phone-qa-oppo']) {
    assert.equal(build.configurations[other].define?.BLINKER_ESP8266_LAB, undefined);
  }
  for (const invalid of [name, 'production,phone-qa-oppo-8266', 'production,phone-qa-honor-8266',
    'production,' + name + ',esp8266-lab', 'production,phone-qa-redmi,' + name, 'production,' + name + ',local-device']) {
    assert.throws(() => buildPlan(['--configuration', invalid]));
  }
});

test('the emitted JS audit rejects missing route, menu, endpoint or JOSE content type', () => {
  const tokens = ['tools/esp8266-provision', '/tools/esp8266-provision',
    'http://192.168.4.1/blinker/esp8266/v1', 'application/jose'];
  const chunks = tokens.map(token => 'var value=' + JSON.stringify(token) + ';');
  verifyEsp8266Surface(chunks);
  for (const index of tokens.keys()) {
    assert.throws(() => verifyEsp8266Surface(chunks.map((s, i) => i === index ? '// ' + s : s)));
  }
});

// Exercise the real menu, guard and route configuration in memory. Lazy
// components, platform APIs and HTTP are never executed.
function moduleCode(path) {
  return ts.transpileModule(readFileSync(join(projectRoot, 'src/app', path), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
}
const gate = moduleCode('tools/esp8266-lab.ts');
const menu = moduleCode('tools/tool-menu.config.ts');
const routes = moduleCode('app.routes.ts');

test('menu and direct navigation require both the explicit profile and Android', () => {
  for (const [flag, platform, allowed] of [[true, 'android', true], [false, 'android', false],
    [undefined, 'android', false], [true, 'ios', false], [true, 'web', false]]) {
    const shim = { Capacitor: { isNativePlatform: () => platform !== 'web', getPlatform: () => platform },
      deploymentGuard: () => () => false };
    function evaluate(source) {
      const exports = {};
      runInNewContext(source, { exports, require: () => shim, BLINKER_ESP8266_LAB: flag }, { timeout: 1500 });
      return exports;
    }
    Object.assign(shim, evaluate(gate));
    const item = evaluate(menu).TOOL_MENU_GROUPS.flatMap(group => group.tools)
      .find(tool => tool.route === '/tools/esp8266-provision');
    const route = evaluate(routes).routes.find(entry => entry.path === 'tools/esp8266-provision');
    assert.equal(Boolean(item), allowed);
    assert.equal(Boolean(route?.canMatch?.[0]?.()), allowed);
    if (!flag) assert.equal(route, undefined);
  }
});
