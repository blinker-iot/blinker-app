// Feed the unchanged synthetic DTOs printed by the Rust periodic_sketch
// test into the actual history parsers and curve builder. No network calls.
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

if (process.argv.length !== 3) throw Error('usage: node tools/check-periodic-pilot.mjs <trend-dtos.json>');
const root = fileURLToPath(new URL('../', import.meta.url));
const fixture = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const id = 'device_11111111-1111-4111-8111-111111111111';
const { outputFiles } = await build({
  absWorkingDir: root,
  stdin: {
    resolveDir: root, loader: 'ts',
    contents: "export * from './src/app/core/device-v2/periodic-history'; export { historyReading } from './src/app/core/device-v2/state-history';",
  },
  platform: 'node', format: 'esm', bundle: true, write: false,
});
const api = await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'));
const detail = key => api.parsePeriodicHistoryDetail(fixture[key], id);
const info = detail('info');
assert.deepEqual(info.fields.map(f => f.key).sort(), ['temperature', 'uptimeSeconds']);
assert.equal(info.policy, null);
const enabled = detail('enabled'), active = detail('active'), disabled = detail('disabled');
assert.equal(enabled.policy.enabled, true);
assert.deepEqual(enabled.policy, active.policy);
assert.equal(active.runtime.phase, 'active');
assert.equal(disabled.policy.enabled, false);
assert.equal(disabled.runtime.phase, 'disabled');
assert.equal(disabled.policy.revision, active.policy.revision + 1);

const bounds = { from: fixture.from, to: fixture.to };
const query = { ...bounds, key: 'temperature', limit: 1 };
const newer = api.parsePeriodicHistoryPage(fixture.newer, id, query);
assert.ok(newer.nextCursor);
const older = api.parsePeriodicHistoryPage(fixture.older, id, { ...query, before: newer.nextCursor });
assert.equal(older.nextCursor, null);
const all = api.parsePeriodicHistoryPage(fixture.all, id, { ...bounds, limit: 50 });
assert.deepEqual([...newer.items, ...older.items], all.items.filter(row => row.key === 'temperature'));
assert.equal(all.items.length, 4);
const curves = api.periodicHistoryCurves(all.items);
assert.equal(curves.length, 2);
for (const curve of curves) {
  const [last, first] = all.items.filter(row => row.key === curve.key);
  assert.equal(first.sampleSequence, 1);
  assert.equal(last.sampleSequence, 2);
  assert.equal(first.manifestFingerprint, info.manifestFingerprint);
  assert.equal(first.segmentId, last.segmentId);
  assert.ok(last.monotonicMs - first.monotonicMs >= 60000);
  assert.equal(curve.dots.length, 2);
  assert.equal(curve.paths.length, 1);
  assert.ok(curve.paths[0].includes(' L'));
  const labels = [first, last].map(item => api.historyReading(item.type, item.state.value));
  if (curve.type === 3) assert.deepEqual(labels.map(v => Math.fround(Number(v))), [first.state.value, last.state.value]);
  console.log(curve.key, ...labels, last.receivedAt - first.receivedAt, 'ms receipt gap');
}
console.log('PASS: enabled, active, disabled, one cursor, two uninterrupted series');
