// After an Angular phone build: node tools/verify-phone-cached-snapshot.mjs oppo [honor redmi]
// Execute only the emitted method, not Angular, the module initializer or the real cache.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';

function exercise(method, location) {
  // A nonempty cache is essential: an absent loader short-circuits the broken
  // receiver reference emitted for a nested optional call in a default parameter.
  const result = runInNewContext(`(() => {
    class Probe { ${method} }
    const probe = new Probe();
    probe.mapEndpoint = field => field.key;
    const manifest = {revision: 7, fingerprint: 'sample', fields: [{key: 'power'}]};
    const calls = [];
    const cache = {load(id) {
      if (this !== cache) throw new Error('lost manifestCache receiver');
      calls.push(id);
      return id === 'hit' ? manifest : undefined;
    }};
    probe.manifestCache = cache;
    const hit = probe.cachedSnapshot('hit');
    const miss = probe.cachedSnapshot('miss');
    const supplied = probe.cachedSnapshot('supplied', {...manifest, revision: 8});
    probe.manifestCache = {};
    const noLoader = probe.cachedSnapshot('no-loader');
    delete probe.manifestCache;
    const noCache = probe.cachedSnapshot('no-cache');
    return JSON.stringify({hit, calls, suppliedRevision: supplied.manifestRevision,
      empty: [miss, noLoader, noCache].every(value => value === undefined)});
  })()`, {}, { filename: location, timeout: 1000, contextCodeGeneration: { strings: false, wasm: false } });
  assert.deepEqual(JSON.parse(result), {
    hit: { fromCache: true, manifestRevision: 7, manifestFingerprint: 'sample',
      manifestAccepted: true, stateRevision: null, stateFresh: false, endpoints: ['power'] },
    calls: ['hit', 'miss'], suppliedRevision: 8, empty: true,
  }, location);
}

function verify(phone) {
  assert.match(phone, /^[a-z0-9-]+$/);
  const dir = new URL(`../dist/phone-qa/${phone}/browser/`, import.meta.url);
  let checked = 0;
  for (const file of readdirSync(dir).filter(name => name.endsWith('.js'))) {
    const js = readFileSync(new URL(file, dir), 'utf8');
    if (!js.includes('cachedSnapshot')) continue;
    const source = ts.createSourceFile(file, js, ts.ScriptTarget.Latest, false, ts.ScriptKind.JS);
    function visit(node) {
      if (ts.isMethodDeclaration(node) && node.name.getText(source) === 'cachedSnapshot') {
        const { line, character } = source.getLineAndCharacterOfPosition(node.getStart(source));
        const location = `${phone}/${file}:${line + 1}:${character + 1}`;
        exercise(node.getText(source), location);
        console.log(`${location} cachedSnapshot OK`);
        checked++;
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
  assert.ok(checked, `${phone}: no cachedSnapshot method found in emitted JS`);
}

const phones = process.argv.slice(2);
assert.ok(phones.length, 'Pass at least one built phone profile, e.g. oppo');
for (const phone of phones) verify(phone);
