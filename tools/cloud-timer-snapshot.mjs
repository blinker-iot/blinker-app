// Opt-in QA build only. This never syncs, installs or updates the default www.
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readCloudSnapshotProfile } from '../src/app/core/device-v2/tasks/cloud-snapshot-profile.ts';
import { cloudPhoneTimerProfile } from '../src/environments/cloud-phone-timer.ts';

const root = fileURLToPath(new URL('../', import.meta.url));
const presets = new Map([
  ['local', ['local', 'local']],
  ['local-device', ['local,local-device', 'local-device']],
  ['cloud-phone-qa', ['production,cloud-phone-qa', 'prod']],
  ['phone-qa-honor', ['production,phone-qa-honor', 'phone-qa-honor']],
]);

function check(ok) {
  if (!ok) throw Error('Invalid timer snapshot preset or pinned external profile');
}

function timerPreset(preset) {
  const entry = presets.get(preset);
  check(entry);
  const base = readFileSync(join(root, 'src/environments/environment.' + entry[1] + '.ts'), 'utf8');
  const origins = [...base.matchAll(/\bgatewayBaseUrl:\s*['"]([^'"]+)['"]/g)];
  check(origins.length === 1);
  return { configuration: entry[0], origin: origins[0][1] };
}

export function validateTimerProfile(preset, text) {
  const { configuration, origin } = timerPreset(preset);
  const bindings = readCloudSnapshotProfile(text);
  check(bindings.length > 0 && bindings.every(row => row.authority === origin));
  return configuration;
}

function pinnedText(path, pin, limit) {
  check(typeof path === 'string' && isAbsolute(path) && typeof pin === 'string' && /^[a-f0-9]{64}$/.test(pin));
  const stat = lstatSync(path);
  check(stat.isFile() && stat.size > 0 && stat.size <= limit);
  const rel = relative(realpathSync(root), realpathSync(path));
  check(isAbsolute(rel) || rel.startsWith('..' + sep));
  const bytes = readFileSync(path);
  check(bytes.length === stat.size && createHash('sha256').update(bytes).digest('hex') === pin);
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes).trim();
}

// The two selectors can be built independently. A partial pair or an
// overlapping card must never produce a different build from the one requested.
function timerSelection(preset, env) {
  const { configuration, origin } = timerPreset(preset);
  const cloud = env.BLINKER_CLOUD_TIMER_PROFILE !== undefined || env.BLINKER_CLOUD_TIMER_SHA256 !== undefined;
  const ble = env.BLINKER_CLOUD_BLE_TIMER_PROFILE !== undefined || env.BLINKER_CLOUD_BLE_TIMER_SHA256 !== undefined;
  check((cloud || ble) && (!ble || preset === 'cloud-phone-qa'));
  const flags = [];
  let snapshots;
  if (cloud) {
    const text = pinnedText(env.BLINKER_CLOUD_TIMER_PROFILE, env.BLINKER_CLOUD_TIMER_SHA256, 4096);
    validateTimerProfile(preset, text);
    snapshots = readCloudSnapshotProfile(text);
    flags.push('--define=BLINKER_CLOUD_TASK_SNAPSHOT=' + JSON.stringify(text));
  }
  if (ble) {
    const build = JSON.parse(readFileSync(join(root, 'angular.json'), 'utf8')).projects.app.architect.build;
    const selected = build.configurations[preset];
    const files = selected.fileReplacements;
    check(selected.browser === 'src/main.phone-qa.ts' && files.length === 1
      && files[0].replace === 'src/environments/environment.ts'
      && files[0].with === 'src/environments/environment.cloud-phone-qa.ts');
    const text = pinnedText(env.BLINKER_CLOUD_BLE_TIMER_PROFILE, env.BLINKER_CLOUD_BLE_TIMER_SHA256, 2048);
    cloudPhoneTimerProfile(text, origin, snapshots);
    flags.push('--define=BLINKER_CLOUD_BLE_TIMER=' + JSON.stringify(text));
  }
  return { configuration, flags };
}

// The WebView80 opt-in always requires BLE. A separate snapshot is optional
// and goes through the same origin and overlap checks as the standalone tool.
export function cloudBleTimerDefines(env) {
  try {
    check(env.BLINKER_CLOUD_BLE_TIMER_PROFILE !== undefined);
    return timerSelection('cloud-phone-qa', env).flags;
  } catch {
    // Filesystem errors can contain the operator's absolute profile path.
    throw Error('Invalid WebView80 BLE timer profile');
  }
}

export function timerBuildArgs(preset, env) {
  const { configuration, flags } = timerSelection(preset, env);
  const output = 'dist/task-snapshot-qa/' + preset + '-' + randomUUID();
  return { output, args: [join(root, 'node_modules/@angular/cli/bin/ng.js'), 'build', 'app',
    '--configuration=' + configuration, '--output-path=' + output, '--delete-output-path=false',
    ...flags] };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [, , action, preset] = process.argv;
    check(process.argv.length === 4 && ['--check', '--build'].includes(action));
    const { args, output } = timerBuildArgs(preset, process.env);
    if (action === '--check') console.log('Timer snapshot profile validated.');
    else {
      // Angular errors can include raw --define values. Do not forward or save
      // that output. The private selector contains no authority credentials.
      const result = spawnSync(process.execPath, args, { cwd: root, stdio: 'ignore', windowsHide: true });
      const page = existsSync(join(root, output, 'browser/index.html')) ? join(root, output, 'browser') : join(root, output);
      check(result.status === 0 && lstatSync(join(page, 'index.html')).isFile());
      console.log(page);
    }
  } catch {
    console.error('Timer snapshot QA failed. Check the preset, pinned profile and existing App build prerequisites.');
    process.exitCode = 1;
  }
}
