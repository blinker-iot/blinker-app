// node tools/check-ntfy-notification.mjs <Android beta build root>
// Read the actual plugin dependency selected by assembleBeta. This checks the
// pre-DEX binding, not Android notification permission or physical delivery.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

assert.ok(process.argv[2], 'Supply the beta build root containing beta-assets and deps');
const root = resolve(process.argv[2]);
const registry = JSON.parse(readFileSync(join(root, 'beta-assets/capacitor.plugins.json'), 'utf8'));
const plugin = registry.find(entry => entry.pkg === 'capacitor-ntfy');
const namespace = 'io.github.coloz.capacitor.ntfy';
assert.equal(plugin?.classpath, namespace + '.NtfyPlugin');
const classes = join(root, 'deps/capacitor-ntfy/intermediates/runtime_library_classes_dir/debug/bundleLibRuntimeToDirDebug');
const binary = process.platform === 'win32' ? 'javap.exe' : 'javap';
const javap = process.env.JAVA_HOME ? join(process.env.JAVA_HOME, 'bin', binary) : binary;

function bytecode(name) {
  const lines = execFileSync(javap, ['-classpath', classes, '-p', '-c', namespace + '.' + name],
    { encoding: 'utf8', windowsHide: true }).split(/\r?\n/);
  return method => {
    const start = lines.findIndex(line => line.startsWith('  ') && line.endsWith(');') && line.includes(' ' + method + '('));
    assert.notEqual(start, -1, name + '.' + method);
    const instructions = [];
    for (const line of lines.slice(start + 1)) {
      if (!line.trim()) break;
      const comment = line.split('// ')[1];
      if (comment?.startsWith('String ')) instructions.push(comment);
      if (comment?.startsWith('Method ')) instructions.push(comment.slice(7).split(':')[0].split('/').pop());
    }
    return instructions;
  };
}

// Ignore register and constant-pool numbers, which vary between Kotlin builds.
function ordered(instructions, ...expected) {
  let position = -1;
  for (const step of expected) {
    position = instructions.indexOf(step, position + 1);
    assert.notEqual(position, -1, 'Missing or reordered instruction: ' + step);
  }
}

const parse = bytecode('NtfyMessageJson')('fromRaw');
for (const key of ['title', 'message']) {
  const index = parse.indexOf('copyIfPresent', parse.indexOf('String ' + key));
  assert.notEqual(index, -1);
  assert.equal(parse[index - 1], 'String ' + key);
}
ordered(parse, 'String raw', 'JSONObject.toString', 'JSONObject.put');
const service = bytecode('NtfyForegroundService');
ordered(service('handleMessage'), 'NtfyMessageJson.fromRaw', 'NtfyEventBus.messageReceived',
  'NtfyConfig.getShowNotifications', 'showMessageNotification');
const display = service('showMessageNotification');
ordered(display, 'String title', 'JSONObject.optString', 'NotificationCompat$Builder.setContentTitle',
  'String message', 'JSONObject.optString', 'NotificationCompat$Builder.setContentText',
  'String message', 'JSONObject.optString', 'NotificationCompat$BigTextStyle.bigText',
  'NtfyConfig.getSignature', 'String topic', 'String id', 'NtfyNotificationTap$Companion.uri',
  'appPendingIntent', 'NotificationCompat$Builder.setContentIntent', 'NotificationManagerCompat.notify');
assert.ok(!display.includes('String click'), 'A push click URL must not select the tap target');
assert.ok(!display.includes('NotificationCompat$Builder.setVisibility'),
  'Review any change to the default notification privacy policy');
console.log('Android ntfy pre-DEX contract verified: title, text, expanded text, scoped tap and default visibility.');
