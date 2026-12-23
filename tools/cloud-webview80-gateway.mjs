import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import path from 'node:path';

export async function startGateway(mode) {
  assert.ok(['pair', 'migration'].includes(mode));
  const [test, flag, prefix] = mode === 'pair'
    ? ['share_inbox::browser_pair::two_browser_share', 'BLINKER_TEST_SHARE_PAIR', 'WEBVIEW_PAIR ']
    : ['provisioning::browser_migration::migrate_browser', 'BLINKER_TEST_MIGRATION', 'WEBVIEW_MIGRATION '];
  const exe = process.env.BLINKER_WEBVIEW_PAIR_EXE;
  assert.ok(path.isAbsolute(exe) && /^gateway-[a-f0-9]{16}(?:\.exe)?$/.test(path.basename(exe)));
  const peer = spawn(exe, ['--exact', 'enrollment::cloud::tests::' + test, '--ignored', '--nocapture', '--test-threads=1'], {
    windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, [flag]: 'webview80' },
  });
  peer.stderr.resume();
  const exit = new Promise((resolve, reject) => {
    peer.once('error', reject);
    peer.once('close', resolve);
  });
  const lines = createInterface({ input: peer.stdout })[Symbol.asyncIterator]();
  const read = async () => {
    for (;;) {
      const { done, value } = await lines.next();
      if (done) throw new Error('Gateway fixture ended before replying');
      if (value.startsWith(prefix)) return JSON.parse(value.slice(prefix.length));
    }
  };
  let tail = Promise.resolve();
  const send = request => {
    const response = tail.then(() => {
      peer.stdin.write(JSON.stringify(request) + '\n');
      return read();
    });
    tail = response.then(() => {});
    tail.catch(() => {});
    return response;
  };
  const close = () => {
    if (peer.exitCode === null) peer.stdin.end();
    return exit;
  };
  let initial;
  try {
    initial = await read();
    if (mode === 'pair') {
      assert.equal(initial.device, 'device_22222222-2222-4222-8222-222222222222');
      assert.equal(initial.link?.length, 43);
    }
  } catch (error) {
    await close();
    throw error;
  }
  return { initial, send, close };
}
