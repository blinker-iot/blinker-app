import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { timerBuildArgs, validateTimerProfile } from './cloud-timer-snapshot.mjs';

const entry = { authority: 'http://127.0.0.1:17000', accountId: 'fixture', deviceId: 'device_test', capacity: 4 };
const encode = (bindings = [entry]) => JSON.stringify({ contract: 'device-task-snapshot/1', bindings });

test('matches the exact existing gateway, never a wildcard, alias or credential-bearing profile', () => {
  assert.equal(validateTimerProfile('local', encode()), 'local');
  for (const text of [encode([]), encode([entry, entry]), encode([{ ...entry, capacity: 0 }]),
    encode([{ ...entry, deviceId: '*' }]), encode([{ ...entry, accountId: '*' }]),
    encode([{ ...entry, authority: 'http://localhost:17000' }]), encode([{ ...entry, extra: 'unexpected' }]),
    encode().replace('"capacity":4', '"capacity":5,"capacity":4')]) {
    assert.throws(() => validateTimerProfile('local', text));
  }
  for (const preset of ['cloud-phone-qa', 'local-device', 'phone-qa-honor', 'production']) {
    assert.throws(() => validateTimerProfile(preset, encode()));
  }
});

test('uses pinned external data and a unique isolated output path, never builds in this test', () => {
  const dir = mkdtempSync(join(tmpdir(), 'timer-profile-'));
  const path = join(dir, 'synthetic.json'), text = encode();
  writeFileSync(path, text, { flag: 'wx' });
  try {
    const env = { BLINKER_CLOUD_TIMER_PROFILE: path, BLINKER_CLOUD_TIMER_SHA256: createHash('sha256').update(text).digest('hex') };
    assert.throws(() => timerBuildArgs('local', { ...env, BLINKER_CLOUD_TIMER_SHA256: '0'.repeat(64) }));
    const { args, output } = timerBuildArgs('local', env);
    assert.ok(args.includes('--configuration=local'));
    assert.ok(args.includes('--define=BLINKER_CLOUD_TASK_SNAPSHOT=' + JSON.stringify(text)));
    assert.ok(args.includes('--output-path=' + output));
    assert.ok(args.includes('--delete-output-path=false'));
    assert.match(output, /^dist\/task-snapshot-qa\/local-[a-f0-9-]{36}$/);
    assert.notEqual(output, timerBuildArgs('local', env).output);
  } finally { unlinkSync(path); rmdirSync(dir); }
});
