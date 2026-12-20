// From the services repository, pipe the output of
// cargo test --bin broker presence_clock_survives_expiry_reconnect_and_late_drop -- --nocapture
// to node <app>/tools/check-broker-presence.mjs. Only the fixture's CBOR hex is consumed.
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const matches = [...readFileSync(0, 'utf8').matchAll(/PRESENCE_WIRE (\[[a-f0-9",]+\])/g)];
assert.equal(matches.length, 1, 'expected one capture from the Rust broker presence test');
const frames = JSON.parse(matches[0][1]);
assert.equal(frames.length, 4);

// Bundle the checked-out application implementation, never the input stream.
const { outputFiles } = await build({
  stdin: {
    resolveDir: fileURLToPath(new URL('../src/app/core/protocol/device-v2/', import.meta.url)),
    contents: `export { DeviceV2Store } from './store';
      export { decodeDeliveryBody, decodePresenceBody } from './codec';`,
  },
  bundle: true, write: false, platform: 'node', format: 'esm',
});
const { DeviceV2Store, decodeDeliveryBody, decodePresenceBody } =
  await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'));

const store = new DeviceV2Store();
const id = 'device_00000000-0000-0000-0000-000000000001';
const sequence = [true, false, true, false];
let previous;
for (const [i, hex] of frames.entries()) {
  assert.match(hex, /^(?:[0-9a-f]{2})+$/);
  const delivery = decodeDeliveryBody(Uint8Array.from(Buffer.from(hex, 'hex')));
  assert.equal(delivery.messageKind, 0x1b);
  assert.equal(delivery.messageFlags, 0);
  assert.deepEqual([...delivery.peerId], Array(16).fill(1));
  const sample = decodePresenceBody(delivery.messageBody);
  assert.equal(sample.cloudReachable, sequence[i]);
  if (previous) assert.ok(sample.cloudLastSeenAt > previous.cloudLastSeenAt);
  assert.equal(store.applyPresence(id, sample, true), true);
  assert.equal(store.applyPresence(id, sample, true), false);
  if (previous) {
    assert.equal(store.applyPresence(id, previous, true), false);
    assert.throws(() => store.applyPresence(id,
      { ...previous, cloudLastSeenAt: sample.cloudLastSeenAt }, true), /same timestamp/);
  }
  assert.equal(store.snapshot(id).cloudReachable, sequence[i]);
  assert.equal(store.snapshot(id).cloudLastSeenAt, sample.cloudLastSeenAt);
  previous = sample;
}
console.log('PASS: Broker MQTT connect, expiry, immediate reconnect and close. App ignored duplicates and late frames.');
