// Inspect emitted JS as data. Do not execute the application or touch an account.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const acorn = createRequire(require.resolve('@angular/build/package.json'))('acorn');
const redmi = { production: false, gatewayBaseUrl: 'http://192.168.1.154:17000' };
const profiles = {
  redmi,
  'redmi-8266': redmi,
  'redmi-8266-lab195': { production: false, gatewayBaseUrl: 'http://192.168.0.195:17000' },
  honor: { production: true, gatewayBaseUrl: 'http://192.168.0.195:17000', labRegistrationDirectory: true },
  oppo: {
    production: true, gatewayBaseUrl: 'http://192.168.0.195:17000',
    labRegistrationDirectory: true, labOppoBleAttemptDiagnostics: true,
  },
};

function literals(object) {
  const values = {};
  for (const { key, value, type, computed, kind } of object.properties) {
    assert.ok(type === 'Property' && !computed && kind === 'init' && key.type === 'Identifier');
    assert.ok(!(key.name in values), 'Duplicate property');
    if (key.name === 'deployment' && value.type === 'Identifier') values.deployment = value.name;
    else if (value.type === 'Literal') values[key.name] = value.value;
    else if (value.type === 'UnaryExpression' && value.argument.type === 'Literal') {
      const n = value.argument.value;
      assert.ok((value.operator === 'void' && n === 0) || (value.operator === '!' && (n === 0 || n === 1)));
      values[key.name] = value.operator === 'void' ? undefined : !n;
    } else assert.fail('Unexpected computed QA setting');
  }
  return values;
}

export function verifyEnvironment(phone, source) {
  assert.ok(Object.hasOwn(profiles, phone), 'Unknown QA phone');
  const { body } = acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'module' });
  const declarations = body.filter(n => n.type === 'VariableDeclaration').flatMap(n => n.declarations);
  const matches = declarations.filter(n => n.init?.type === 'ObjectExpression'
    && n.init.properties.some(property => property.key?.name === 'gatewayBaseUrl'));
  assert.equal(matches.length, 1, 'Expected one explicit QA environment');
  const actual = literals(matches[0].init);
  const { deployment, ...settings } = actual;
  assert.deepEqual(settings, {
    ...profiles[phone], consoleWebBaseUrl: '', labScreenGuard: true, labOtaEnabled: true,
    deviceV2LanEnabled: false, deviceV2BleBootstrapPriorityEnabled: false,
    wifiProvRekeyPilotOperation: undefined, wifiProvSealedFirstInstall: false,
  });
  const frozen = declarations.find(n => n.id.name === deployment)?.init;
  assert.ok(frozen?.type === 'CallExpression' && frozen.callee.object?.name === 'Object'
    && !frozen.callee.computed && frozen.callee.property?.name === 'freeze'
    && frozen.arguments.length === 1 && frozen.arguments[0].type === 'ObjectExpression');
  assert.deepEqual(literals(frozen.arguments[0]), {
    notifications: true, messages: true, tasks: true, automation: true,
    directAccess: true, directedSharing: true, consoleLinks: true,
  });
}

// An optimizer or an accidental override of the Angular define can silently
// drop a lazy experimental entry. Require the real strings in emitted JS.
export function verifyEsp8266Surface(chunks) {
  const required = new Set(['tools/esp8266-provision', '/tools/esp8266-provision',
    'http://192.168.4.1/blinker/esp8266/v1', 'application/jose']);
  for (const source of chunks) {
    for (const token of acorn.tokenizer(source, { ecmaVersion: 'latest', sourceType: 'module' })) {
      if (token.type.label === 'string') required.delete(token.value);
    }
  }
  assert.equal(required.size, 0, 'Missing Redmi ESP8266 build evidence: ' + [...required].join(', '));
}

export function verifyPhone(phone) {
  assert.ok(Object.hasOwn(profiles, phone), 'Unknown QA phone');
  const root = fileURLToPath(new URL('../dist/phone-qa/' + phone + '/browser/', import.meta.url));
  const sha = bytes => createHash('sha256').update(bytes).digest('hex');
  const digest = createHash('sha256');
  const files = [];
  function visit(folder) {
    for (const entry of readdirSync(join(root, folder), { withFileTypes: true })) {
      const path = folder + entry.name;
      if (entry.isDirectory()) visit(path + '/');
      else { assert.ok(entry.isFile(), 'Unexpected link in QA bundle'); files.push(path); }
    }
  }
  visit('');
  assert.ok(files.includes('index.html'));
  let environments = 0, guards = 0;
  const experiment = [];
  const esp8266 = phone === 'redmi-8266' || phone === 'redmi-8266-lab195';
  for (const file of files.sort()) {
    const data = readFileSync(join(root, file));
    digest.update(sha(data) + '  ' + file + '\n');
    if (!file.includes('/') && file.endsWith('.js')) {
      const source = data.toString('utf8');
      if (source.includes('gatewayBaseUrl:')) { verifyEnvironment(phone, source); environments++; }
      if (source.includes('__BLINKER_LAB_SCREEN_GUARD__')) guards++;
      if (esp8266 && /esp8266|application\/jose/.test(source)) experiment.push(source);
    }
  }
  assert.equal(environments, 1);
  assert.equal(guards, 1);
  if (esp8266) verifyEsp8266Surface(experiment);
  return { phone, files: files.length, sha256: digest.digest('hex') };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  console.log(JSON.stringify(verifyPhone(process.argv[2])));
}
