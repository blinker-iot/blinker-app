import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { withHonorTimerEnvironment } from './honor-timer-profile.mjs';

export const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);

// Do not put a discoverable .browserslistrc at the project root or change the
// parent environment. The actual Angular process receives this exact profile.
export function candidateEnvironment(parent = process.env) {
  const env = { ...parent };
  // Windows environment keys are case-insensitive. BROWSERSLIST takes priority
  // over BROWSERSLIST_CONFIG, so inherited overrides must not defeat the profile.
  for (const key of Object.keys(env)) {
    if (['BROWSERSLIST', 'BROWSERSLIST_CONFIG', 'BROWSERSLIST_ENV', 'NG_BUILD_OPTIMIZE_CHUNKS'].includes(key.toUpperCase())) delete env[key];
  }
  env.BROWSERSLIST_CONFIG = resolve(projectRoot, 'tools/webview80.browserslistrc');
  env.BROWSERSLIST_ENV = 'webview80';
  env.BLINKER_WEBVIEW80_BUILD = '1';
  // Angular 22's optional post-esbuild chunk optimizer does not receive the
  // browser target. Keep this legacy candidate on esbuild's targeted output;
  // retain normal minification and Angular's generated content-hash filenames.
  env.NG_BUILD_OPTIMIZE_CHUNKS = '0';
  return env;
}

// Resolve the installed builder's real policy and target converter in a fresh
// process. This avoids Browserslist's in-process defaults/config caches leaking
// between the normal-build check and the candidate check.
export function inspectTargets(env) {
  const buildPackage = require.resolve('@angular/build/package.json');
  const source = `
    const { createRequire } = require('node:module');
    const { dirname, join } = require('node:path');
    const buildPackage = process.argv[1], root = process.argv[2];
    const localRequire = createRequire(buildPackage);
    const { getSupportedBrowsers } = require(join(dirname(buildPackage), 'src/utils/supported-browsers.js'));
    const { transformSupportedBrowsersToTargets } = require(join(dirname(buildPackage), 'src/tools/esbuild/target.js'));
    const { optimizeChunksThreshold } = require(join(dirname(buildPackage), 'src/utils/environment-options.js'));
    const warnings = [];
    const browsers = getSupportedBrowsers(root, { warn: message => warnings.push(message) });
    const versions = {};
    const projectRequire = createRequire(join(root, 'package.json'));
    for (const name of ['@angular/build', '@angular/cli', '@angular/core', 'typescript', 'esbuild', 'zone.js']) {
      versions[name] = projectRequire(name + '/package.json').version;
    }
    versions.browserslist = localRequire('browserslist/package.json').version;
    versions.vite = createRequire(join(root, 'device-template/package.json'))('vite/package.json').version;
    console.log(JSON.stringify({ browsers, targets: transformSupportedBrowsersToTargets(browsers),
      chunkOptimizationEnabled: Number.isFinite(optimizeChunksThreshold), warnings, versions }));
  `;
  const result = spawnSync(process.execPath, ['-e', source, buildPackage, projectRoot], {
    cwd: projectRoot, env, encoding: 'utf8', timeout: 30_000,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`Browser target inspection failed: ${result.stderr}`);
  return JSON.parse(result.stdout);
}

export function buildPlan(args = [], parent = process.env) {
  let configuration = 'production';
  if (args.filter(arg => arg === '--configuration').length > 1) throw new Error('Duplicate Angular configuration');
  const stage = resolve(projectRoot, 'dist/webview80-stage');
  let checkOnly = false;
  let cloudPhoneSync = false;
  let cloudBleTimer = false;
  for (let i = 0; i < args.length; i++) {
    const option = args[i];
    if (option === '--check-targets') checkOnly = true;
    else if (option === '--cloud-ble-timer') {
      if (cloudBleTimer) throw new Error('Duplicate --cloud-ble-timer');
      cloudBleTimer = true;
    } else if (option === '--cloud-phone-sync') {
      if (cloudPhoneSync) throw new Error('Duplicate --cloud-phone-sync');
      cloudPhoneSync = true;
    } else if (option === '--configuration') {
      const value = args[++i];
      if (!value || value.startsWith('--')) throw new Error(`Missing value for ${option}`);
      if (!/^[\w-]+(?:,[\w-]+)*$/.test(value)) throw new Error('Invalid Angular configuration');
      configuration = value;
    } else throw new Error(args.includes('--cloud-ble-timer') ? 'Unknown option' : `Unknown option: ${option}`);
  }
  // Append our opt-in entry selection after user configuration; normal ng build
  // retains its original polyfills and custom-panel entry.
  // Each QA variant owns its full profile and output. Never combine a phone
  // with another environment or append a hardware pilot to a regular build.
  // Keep the company endpoint and its screen guard separate from the LAN profiles.
  const cloudPhone = configuration === 'production,cloud-phone-qa';
  if (cloudBleTimer && (!cloudPhone || cloudPhoneSync)) {
    throw new Error('--cloud-ble-timer requires isolated production,cloud-phone-qa');
  }
  if (!cloudPhone && (cloudPhoneSync || configuration.split(',').includes('cloud-phone-qa'))) {
    throw new Error('Use production,cloud-phone-qa without additional profiles');
  }
  const phone = /^production,phone-qa-(redmi|honor|honor-timer|oppo|redmi-8266|redmi-8266-lab195)$/.exec(configuration)?.[1];
  if (!phone && configuration.split(',').some(name => name.startsWith('phone-qa-'))) {
    throw new Error('Choose exactly one production,phone-qa- profile (redmi, honor, honor-timer, oppo, redmi-8266 or redmi-8266-lab195)');
  }
  const env = candidateEnvironment(parent);
  // Keep the ordinary phone build independent of operator profiles. Only the
  // isolated timer candidate loads the shared validator and its TS contracts.
  const defines = cloudBleTimer ? require('./cloud-timer-snapshot.mjs').cloudBleTimerDefines(parent) : [];
  if (cloudBleTimer) {
    for (const key of Object.keys(env)) {
      if (/^BLINKER_CLOUD_(BLE_)?TIMER_(PROFILE|SHA256)$/i.test(key)) delete env[key];
    }
  }
  const candidate = cloudBleTimer ? resolve(projectRoot, 'dist/task-snapshot-qa', 'webview80-' + randomUUID())
    : phone ? resolve(projectRoot, 'dist/phone-qa', phone) : resolve(projectRoot, 'dist/webview80-candidate');
  // A string --output-path replaces angular.json's { base: 'www', browser: '' }
  // and nests index.html under browser/. Keep the flat webDir for Capacitor.
  const outputArgs = cloudPhoneSync ? [] : ['--output-path', candidate];
  const auditArgs = cloudPhoneSync
    ? [resolve(projectRoot, 'www'), resolve(stage, 'cloud-phone-syntax-audit.json')]
    : [resolve(candidate, 'browser'), resolve(candidate, 'webview80-syntax-audit.json')];
  configuration = phone ? 'production,webview80,phone-qa-' + phone
    : [...configuration.split(',').filter(name => name !== 'webview80'), 'webview80'].join(',');
  const cli = resolve(dirname(require.resolve('@angular/cli/package.json')), 'bin/ng.js');
  const templateRoot = resolve(projectRoot, 'device-template');
  const templateRequire = createRequire(resolve(templateRoot, 'package.json'));
  const tsc = resolve(dirname(require.resolve('typescript/package.json')), 'bin/tsc');
  const vite = resolve(dirname(templateRequire.resolve('vite/package.json')), 'bin/vite.js');
  return {
    checkOnly, honorTimer: phone === 'honor-timer', env, command: process.execPath,
    steps: [
      { name: 'pinned dnd compatibility', cwd: projectRoot,
        args: [resolve(projectRoot, 'tools/prepare-webview80-dnd.mjs')] },
      { name: 'template types', cwd: templateRoot, args: [tsc, '--noEmit'] },
      // Native loading avoids Vite's default node_modules/.vite-temp writes in
      // our read-only shared dependency junction. Node 22.22.3 supports TS here.
      { name: 'template chrome80', cwd: templateRoot,
        args: ['--experimental-strip-types', vite, 'build', '--configLoader', 'native',
          '--target', 'chrome80', '--outDir', resolve(stage, 'template'), '--emptyOutDir'] },
      { name: 'template runtime APIs', cwd: projectRoot,
        args: [resolve(projectRoot, 'tools/prepare-webview80-template.mjs')] },
      { name: 'panel chrome80', cwd: projectRoot, args: [cli, 'build', 'custom-panel-runtime', '--output-path', resolve(stage, 'panel')] },
      { name: 'panel pack chrome80', cwd: projectRoot, args: [resolve(projectRoot, 'tools/custom-panel/pack.mjs')] },
      { name: 'app chrome80', cwd: projectRoot,
        // webview80 supplies legacy assets and polyfills. The app entry is
        // main.phone-qa.ts, so use the tsconfig that compiles both together.
        args: [cli, 'build', 'app', '--configuration', configuration, ...outputArgs,
          ...(cloudPhone ? ['--ts-config', 'tsconfig.phone-qa.json'] : []),
          ...(cloudBleTimer ? ['--delete-output-path=false', ...defines] : [])] },
      ...(cloudPhone ? [{ name: 'phone startup module hints', cwd: projectRoot,
        args: [resolve(projectRoot, 'tools/preload-phone-startup.mjs'), auditArgs[0]] }] : []),
      { name: 'final syntax audit', cwd: projectRoot,
        args: [resolve(projectRoot, 'tools/audit-webview80-syntax.cjs'), ...auditArgs] },
      ...(phone ? [{ name: 'phone QA environment and file digest', cwd: projectRoot,
        args: [resolve(projectRoot, 'tools/verify-phone-qa.mjs'), phone] }] : []),
    ],
  };
}

export function executePlan(plan, spawn = spawnSync) {
  const hints = plan.steps.find(s => s.name === 'phone startup module hints');
  if (hints) {
    const audit = plan.steps.find(s => s.name === 'final syntax audit');
    assert.equal(hints.args[1], audit?.args[1], 'Phone startup hints must target the audited assets');
  }
  const run = () => executeSteps(plan, spawn);
  return plan.honorTimer ? withHonorTimerEnvironment(plan.env, run) : run();
}

function executeSteps(plan, spawn) {
  for (const step of plan.steps) {
    console.log(`[webview80] ${step.name}`);
    // Angular diagnostics and spawn errors may contain the entire selector.
    const privateApp = step.args.some(a => a.startsWith('--define=BLINKER_CLOUD_BLE_TIMER='));
    let result;
    try {
      result = spawn(plan.command, step.args, { cwd: step.cwd, env: plan.env,
        stdio: privateApp ? 'ignore' : 'inherit' });
      if (result.error) throw result.error;
    } catch (error) {
      if (privateApp) throw new Error('WebView80 BLE timer app build failed');
      throw error;
    }
    if (result.status !== 0) return result.status ?? 1;
  }
  return 0;
}

export function main(args = process.argv.slice(2)) {
  const plan = buildPlan(args);
  const evidence = inspectTargets(plan.env);
  assert.deepEqual(evidence.browsers, ['chrome 80'], 'Candidate profile did not reach Angular');
  assert.deepEqual(evidence.targets, ['chrome80.0'], 'Unexpected esbuild target');
  assert.equal(evidence.chunkOptimizationEnabled, false, 'Untargeted chunk optimization must be disabled for the legacy candidate');
  console.log(JSON.stringify(evidence, null, 2));
  if (plan.checkOnly) return 0;
  // Ordered prebuild + app only; never install, native sync, package or deploy.
  const status = executePlan(plan);
  if (status === 0 && args.includes('--cloud-ble-timer')) {
    console.log(plan.steps.find(s => s.name === 'final syntax audit').args[1]);
  }
  return status;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.exitCode = main(); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
