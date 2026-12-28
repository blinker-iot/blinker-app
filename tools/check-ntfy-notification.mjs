// node tools/check-ntfy-notification.mjs <Android beta build root> [--require-tag | --require-sequence | --require-recovery]
// Read the actual plugin dependency selected by assembleBeta. This checks the
// pre-DEX binding, not Android notification permission or physical delivery.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const args = process.argv.slice(2);
const requireRecovery = args.includes('--require-recovery');
const requireSequence = requireRecovery || args.includes('--require-sequence');
const requireTag = requireSequence || args.includes('--require-tag');
const paths = args.filter(arg => arg !== '--require-tag' && arg !== '--require-sequence' && arg !== '--require-recovery');
assert.ok(paths.length === 1 && !paths[0].startsWith('--') && args.length === 1 + Number(requireTag),
  'Supply a beta build root containing beta-assets and deps, optionally with --require-tag, --require-sequence or --require-recovery');
const root = resolve(paths[0]);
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
  return (method, withDescriptors = false) => {
    const start = lines.findIndex(line => line.startsWith('  ') && line.endsWith(');') && line.includes(' ' + method + '('));
    assert.notEqual(start, -1, name + '.' + method);
    const instructions = [];
    for (const line of lines.slice(start + 1)) {
      if (!line.trim()) break;
      const comment = line.split('// ')[1];
      if (comment?.startsWith('String ')) instructions.push(comment);
      if (comment?.startsWith('Method ')) {
        const [qualified, descriptor] = comment.slice(7).split(':');
        const target = qualified.split('/').pop();
        instructions.push(withDescriptors ? target + ':' + descriptor : target);
      }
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
if (requireRecovery) {
  const bridge = bytecode('NtfyPlugin');
  ordered(bridge('takeAlarmRecoveryWindow'), 'recoveryConfig', 'NtfyAlarmRecovery.take');
  ordered(bridge('showRecoveredAlarm'), 'recoveryConfig', 'NtfyAlarmRecovery.show');
  ordered(bridge('consumeNotificationAction'), 'NtfyStore.recoveredAlarmTap');
  console.log('Verified Android alarm gap, scoped display and recovered tap bridge.');
}
const incoming = service('handleMessage');
ordered(incoming, 'NtfyMessageJson.fromRaw', 'NtfyEventBus.messageReceived',
  'NtfyConfig.getShowNotifications');
if (incoming.includes('showMessageNotification')) {
  ordered(incoming, 'NtfyConfig.getShowNotifications', 'showMessageNotification');
} else {
  // Later inbox plugins post through the alarm-recovery gate. The live post
  // still reaches showMessageNotification from the callback passed to postLive.
  ordered(incoming, 'NtfyConfig.getShowNotifications', 'NtfyAlarmRecovery.postLive');
  ordered(service('handleMessage$lambda$0$2'), 'showMessageNotification');
}
const display = service('showMessageNotification');
const copy = ['String title', 'JSONObject.optString', 'NotificationCompat$Builder.setContentTitle',
  'String message', 'JSONObject.optString', 'NotificationCompat$Builder.setContentText',
  'String message', 'JSONObject.optString', 'NotificationCompat$BigTextStyle.bigText'];
const tap = ['appPendingIntent', 'NotificationCompat$Builder.setContentIntent'];
const sequenced = display.includes('NtfyNotificationTap$Companion.identity');
if (requireSequence) assert.ok(sequenced, 'Expected inbox sequence based notification cards');
const tagged = sequenced || display.includes('NtfyNotificationTap$Companion.notificationTag');
if (requireTag || tagged) {
  if (sequenced) {
    // Collapse transport retries in the scoped card only. A tap still needs
    // the current delivery in the native history, even with historyLimit=1.
    const titleAt = display.indexOf('NotificationCompat$Builder.setContentTitle');
    const tapUriAt = display.indexOf('NtfyNotificationIdentity.getTapUri');
    if (tapUriAt !== -1 && titleAt !== -1 && tapUriAt < titleAt) {
      // b2e2000 resolves the inbox tap before painting title and body.
      ordered(display, 'NtfyConfig.getSignature', 'String topic', 'JSONObject.optString',
        'String id', 'JSONObject.optString', 'String raw', 'JSONObject.optJSONObject',
        'String sequence_id', 'JSONObject.opt', 'NtfyNotificationTap$Companion.identity',
        'NtfyNotificationTap$Companion.inboxUri', 'NtfyNotificationIdentity.getTapUri',
        ...copy, 'NtfyNotificationIdentity.getRequestCode',
        ...tap, 'NtfyNotificationIdentity.getOnlyAlertOnce', 'NotificationCompat$Builder.setOnlyAlertOnce',
        'NotificationCompat$Builder.setAutoCancel', 'NtfyNotificationIdentity.getTag',
        'NtfyNotificationIdentity.getNotificationId', 'NotificationManagerCompat.notify');
    } else {
      ordered(display, 'NtfyConfig.getSignature', 'String topic', 'JSONObject.optString',
        'String id', 'JSONObject.optString', 'String raw', 'JSONObject.optJSONObject',
        'String sequence_id', 'JSONObject.opt', 'NtfyNotificationTap$Companion.identity',
        ...copy, 'NtfyNotificationIdentity.getRequestCode', 'NtfyNotificationIdentity.getTapUri',
        ...tap, 'NtfyNotificationIdentity.getOnlyAlertOnce', 'NotificationCompat$Builder.setOnlyAlertOnce',
        'NotificationCompat$Builder.setAutoCancel', 'NtfyNotificationIdentity.getTag',
        'NtfyNotificationIdentity.getNotificationId', 'NotificationManagerCompat.notify');
    }
    console.log('Verified sequence card with transport-specific tap and alert policy.');
  } else {
    ordered(display, 'String id', 'JSONObject.optString', 'NtfyConfig.getSignature', 'String topic',
      'JSONObject.optString', 'NtfyNotificationTap$Companion.uri', ...copy, ...tap,
      'NotificationCompat$Builder.setAutoCancel', 'NtfyNotificationTap$Companion.notificationTag',
      'NotificationManagerCompat.notify');
  }
  const calls = service('showMessageNotification', true);
  assert.deepEqual(calls.filter(call => call.startsWith('NotificationManagerCompat.notify:')),
    ['NotificationManagerCompat.notify:(Ljava/lang/String;ILandroid/app/Notification;)V'],
    'Expected a single tagged Android message notification');
} else {
  // Retain the original contract for archived, untagged builds only.
  ordered(display, ...copy, 'NtfyConfig.getSignature', 'String topic', 'String id',
    'NtfyNotificationTap$Companion.uri', ...tap, 'NotificationManagerCompat.notify');
}
assert.ok(!display.includes('String click'), 'A push click URL must not select the tap target');
assert.ok(!display.includes('NotificationCompat$Builder.setVisibility'),
  'Review any change to the default notification privacy policy');
console.log('Android ntfy pre-DEX contract verified: title, text, expanded text, scoped tap and default visibility.');
if (tagged) console.log('Verified the tagged Android notification overload.');
