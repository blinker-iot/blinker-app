import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { join } from 'node:path';
import test from 'node:test';
import { buildPlan, projectRoot } from './build-webview80.mjs';
import { verifyEnvironment } from './verify-phone-qa.mjs';

const build = createRequire(import.meta.url)('../angular.json').projects.app.architect.build;
test('phone environments never mix with one another, production or hardware pilots', () => {
  for (const phone of ['redmi', 'honor', 'oppo', 'redmi-8266-lab195']) {
    const name = 'phone-qa-' + phone;
    const profile = build.configurations[name];
    assert.equal(profile.browser, 'src/main.phone-qa.ts');
    assert.equal(profile.outputPath.base, 'dist/phone-qa/' + phone);
    assert.equal(profile.fileReplacements[0].with, 'src/environments/environment.' + name + '.ts');
    const { steps } = buildPlan(['--configuration', 'production,' + name]);
    const app = steps.find(s => s.name === 'app chrome80');
    assert.ok(app.args.includes('production,webview80,' + name));
    const base = join(projectRoot, 'dist/phone-qa', phone);
    assert.equal(app.args.at(-1), base);
    assert.equal(steps.at(-2).args[1], join(base, 'browser'));
    assert.equal(steps.at(-1).args[1], phone);
    assert.equal(steps.some(s => s.args.some(a => a.includes('webview80-candidate'))), false);
  }
  assert.equal(build.options.browser, 'src/main.ts');
  assert.equal(build.options.define.BLINKER_ESP8266_LAB, 'false');
  assert.equal(JSON.stringify(build.configurations.production).includes('phone-qa'), false);
  for (const mix of ['phone-qa-redmi', 'production,phone-qa-redmi,esp8266-lab',
    'production,phone-qa-redmi,phone-qa-honor', 'production,phone-qa-unknown']) {
    assert.throws(() => buildPlan(['--configuration', mix]));
  }
});

test('Honor and OPPO opt into directory reads, only OPPO opts into BLE diagnostics', () => {
  for (const phone of ['redmi', 'honor', 'oppo', 'redmi-8266-lab195']) {
    const file = build.configurations['phone-qa-' + phone].fileReplacements[0].with;
    const source = ts.createSourceFile(file, readFileSync(join(projectRoot, file), 'utf8'), ts.ScriptTarget.Latest);
    assert.equal(source.parseDiagnostics.length, 0);
    const env = source.statements.find(ts.isVariableStatement).declarationList.declarations[0].initializer;
    const values = Object.fromEntries(env.properties.map(p => [p.name.text, p.initializer.getText(source)]));
    assert.equal(values.gatewayBaseUrl, phone === 'redmi' ? "'http://192.168.1.154:17000'" : "'http://192.168.0.195:17000'");
    assert.equal(values.production, phone.startsWith('redmi') ? 'false' : 'true');
    assert.equal(values.labScreenGuard, 'true');
    assert.equal(values.labOtaEnabled, 'true');
    assert.equal(values.labRegistrationDirectory, phone === 'oppo' || phone === 'honor' ? 'true' : undefined);
    assert.equal(values.labOppoBleAttemptDiagnostics, phone === 'oppo' ? 'true' : undefined);
  }
});

test('reject foreign authority, changed flags, inherited settings and unapproved carriers', () => {
  const js = 'var d=Object.freeze({notifications:!0,messages:!0,tasks:!0,automation:!0,directAccess:!0,'
    + 'directedSharing:!0,consoleLinks:!0});var e={production:!1,labScreenGuard:!0,labOtaEnabled:!0,'
    + 'deviceV2LanEnabled:!1,deviceV2BleBootstrapPriorityEnabled:!1,consoleWebBaseUrl:"",'
    + 'gatewayBaseUrl:"http://192.168.1.154:17000",wifiProvRekeyPilotOperation:void 0,'
    + 'wifiProvSealedFirstInstall:!1,deployment:d};';
  verifyEnvironment('redmi', js);
  verifyEnvironment('redmi-8266', js);
  const dedicated = 'redmi-8266-lab195';
  const dedicatedJs = js.replace('1.154:17000', '0.195:17000');
  verifyEnvironment(dedicated, dedicatedJs);
  assert.throws(() => verifyEnvironment(dedicated, js));
  assert.throws(() => verifyEnvironment('redmi-8266', dedicatedJs));
  assert.equal(build.configurations['phone-qa-' + dedicated].define.BLINKER_ESP8266_LAB, 'true');
  assert.throws(() => verifyEnvironment('honor', js));
  const lab = js.replace('production:!1', 'production:!0').replace('1.154:17000', '0.195:17000');
  const honor = lab.replace('deployment:d', 'labRegistrationDirectory:!0,deployment:d');
  const oppo = honor.replace('deployment:d', 'labOppoBleAttemptDiagnostics:!0,deployment:d');
  assert.throws(() => verifyEnvironment('honor', lab));
  assert.throws(() => verifyEnvironment('honor', honor.replace('labRegistrationDirectory:!0', 'labRegistrationDirectory:!1')));
  verifyEnvironment('honor', honor);
  assert.throws(() => verifyEnvironment('redmi-8266', honor));
  assert.throws(() => verifyEnvironment('redmi-8266', oppo));
  assert.throws(() => verifyEnvironment(dedicated, honor));
  assert.throws(() => verifyEnvironment(dedicated, oppo));
  verifyEnvironment('oppo', oppo);
  assert.throws(() => verifyEnvironment('oppo', honor));
  assert.throws(() => verifyEnvironment('honor', oppo));
  assert.throws(() => verifyEnvironment('oppo', oppo.replace('labRegistrationDirectory:!0,', '')));
  assert.throws(() => verifyEnvironment('oppo', oppo.replace('labOppoBleAttemptDiagnostics:!0,', '')));
  for (const change of ['1.154:17000', 'labScreenGuard:!0', 'tasks:!0', 'production:!1']) {
    assert.throws(() => verifyEnvironment('redmi', js.replace(change, change.replace(/.$/, '9'))));
  }
  for (const field of ['...old', 'typedBleTaskCarrier:{}', 'gatewayBaseUrl:""']) {
    assert.throws(() => verifyEnvironment('redmi', js.replace('deployment:d', field + ',deployment:d')));
  }
});
