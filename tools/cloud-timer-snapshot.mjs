// Opt-in QA build only. This never syncs, installs or updates the default www.
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readCloudSnapshotProfile } from '../src/app/core/device-v2/tasks/cloud-snapshot-profile.ts';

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

export function validateTimerProfile(preset, text) {
  const entry = presets.get(preset);
  check(entry);
  const base = readFileSync(join(root, 'src/environments/environment.' + entry[1] + '.ts'), 'utf8');
  const origins = [...base.matchAll(/\bgatewayBaseUrl:\s*['"]([^'"]+)['"]/g)];
  const bindings = readCloudSnapshotProfile(text);
  check(origins.length === 1 && bindings.length > 0 && bindings.every(row => row.authority === origins[0][1]));
  return entry[0];
}

export function timerBuildArgs(preset, env) {
  const path = env.BLINKER_CLOUD_TIMER_PROFILE, pin = env.BLINKER_CLOUD_TIMER_SHA256;
  check(typeof path === 'string' && isAbsolute(path) && typeof pin === 'string' && /^[a-f0-9]{64}$/.test(pin));
  const stat = lstatSync(path);
  check(stat.isFile() && stat.size > 0 && stat.size <= 4096);
  const rel = relative(realpathSync(root), realpathSync(path));
  check(isAbsolute(rel) || rel.startsWith('..' + sep));
  const bytes = readFileSync(path);
  check(createHash('sha256').update(bytes).digest('hex') === pin);
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes).trim();
  const configuration = validateTimerProfile(preset, text);
  const output = 'dist/task-snapshot-qa/' + preset + '-' + randomUUID();
  return { output, args: [join(root, 'node_modules/@angular/cli/bin/ng.js'), 'build', 'app',
    '--configuration=' + configuration, '--output-path=' + output, '--delete-output-path=false',
    '--define=BLINKER_CLOUD_TASK_SNAPSHOT=' + JSON.stringify(text)] };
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
