import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';

const app = new URL('../', import.meta.url);
const workflow = fs.readFileSync(new URL('.github/workflows/build-web.yml', app), 'utf8').replace(/\r\n/g, '\n');
const manifest = JSON.parse(fs.readFileSync(new URL('package.json', app), 'utf8'));
const step = name => {
  const marker = `      - name: ${name}\n`;
  const start = workflow.indexOf(marker);
  assert.notEqual(start, -1, `Missing workflow step: ${name}`);
  const end = workflow.indexOf('\n      - name:', start + marker.length);
  return workflow.slice(start, end < 0 ? undefined : end);
};

test('the custom-panel packer declares its direct bundler in the root frozen importer', () => {
  const packer = fs.readFileSync(new URL('tools/custom-panel/pack.mjs', app), 'utf8');
  assert.match(packer, /import\s+\{\s*build\s*\}\s+from\s+['"]esbuild['"]/);
  const version = manifest.devDependencies.esbuild;
  assert.match(version ?? '', /^\d+\.\d+\.\d+$/, 'A root build script must not rely on a transitive esbuild');
  const lock = fs.readFileSync(new URL('pnpm-lock.yaml', app), 'utf8').replace(/\r\n/g, '\n');
  const rootImporter = lock.split('\n  .:\n')[1]?.split(/\n  \S/)[0] ?? '';
  const escaped = version.replaceAll('.', '\\.');
  assert.match(rootImporter, new RegExp(`^      esbuild:\\n        specifier: ${escaped}\\n        version: ${escaped}(?:\\n|$)`, 'm'));
});

test('App deployment consumes its declared pnpm workspace and frozen lock', () => {
  assert.match(manifest.packageManager, /^pnpm@\d+\.\d+\.\d+$/);
  const node = /NODE_VERSION: "(\d+)\.(\d+)\.(\d+)"/.exec(workflow).slice(1).map(Number);
  assert.ok(manifest.engines.node.split(' || ').some(range => {
    const minimum = range.replace(/^\^/, '').split('.').map(Number);
    return node[0] === minimum[0] && (node[1] > minimum[1] || node[1] === minimum[1] && node[2] >= minimum[2]);
  }), 'The deployment Node release must satisfy the declared supported major/minimum');
  assert.equal(fs.existsSync(new URL('pnpm-lock.yaml', app)), true);
  assert.equal(fs.existsSync(new URL('package-lock.json', app)), false);
  assert.match(step('Enable the declared package manager'), /run: corepack enable/);
  const build = step('Build web app');
  assert.match(build, /working-directory: blinker-app/);
  assert.match(build, /corepack install\s+pnpm install --frozen-lockfile\s+pnpm --config\.enable-pre-post-scripts=true run build/);
  assert.doesNotMatch(build, /npm ci/);
  assert.match(build, /test -f www\/index\.html/);
  assert.match(manifest.scripts.prebuild, /device-template:build.*custom-panel:build/);
});

test('all file dependencies are sibling checkouts pinned to reviewed commits', () => {
  const expected = {
    'capacitor-android-shortcuts': ['coloz', '2c187e447542843dba1264bd95c297686ade6c49'],
    'capacitor-mdns': ['i3water', '8525b992e8a53c4f60b97b076da48606a373135e'],
    'capacitor-ntfy': ['i3water', 'ed658dd2b6e89fa6fd89a8c85df7b5680851170e'],
    'capacitor-wechat': ['coloz', 'ba0bfc5677b2a0dfe11d231c43b52e07af0bf487'],
    'capacitor-wifiprov': ['i3water', '8cc0af3a2a6f4f78f5337af80867f6985e3f054e'],
  };
  const local = Object.entries(manifest.dependencies).filter(([, ref]) => ref.startsWith('file:'));
  assert.deepEqual(local.map(([name]) => name).sort(), Object.keys(expected).sort());
  for (const [name, ref] of local) {
    assert.equal(ref, `file:../${name}`);
    const [owner, commit] = expected[name];
    const checkout = step(`Checkout ${name}`);
    assert.match(checkout, new RegExp(`repository: ${owner}/${name}\\s+ref: ${commit}\\s+path: ${name}`));
    assert.match(checkout, /persist-credentials: false/);
  }
  const plugins = step('Build local Capacitor plugins');
  assert.match(plugins, /npm --prefix "\$plugin" ci/);
  assert.match(plugins, /npm --prefix "\$plugin" run build/);
});

test('the account server page is opt-in and stays out of the default web build', () => {
  const build = JSON.parse(fs.readFileSync(new URL('angular.json', app), 'utf8')).projects.app.architect.build;
  assert.equal(build.options.define.BLINKER_ACCOUNT_SERVER, 'false');
  assert.deepEqual(Object.keys(build.configurations).filter(name =>
    build.configurations[name].define?.BLINKER_ACCOUNT_SERVER === 'true'), ['account-server']);
  assert.equal(manifest.scripts.build, 'ng build app');
});

test('merge preserves the deployment branch, runner and non-destructive upload contract', () => {
  assert.match(workflow, /branches:\s+- 3\.0-deploy/);
  assert.match(workflow, /if: github\.ref == 'refs\/heads\/3\.0-deploy'/);
  assert.match(workflow, /runs-on: \[self-hosted, ailydeMac-mini, macOS, ARM64\]/);
  assert.match(workflow, /cancel-in-progress: false/);
  const upload = step('Upload web files');
  assert.match(upload, /source: "blinker-app\/www\/\*"/);
  assert.match(upload, /overwrite: true/);
  assert.match(upload, /rm: false/);
});
