import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { planFocused, runFocused } from './test-focused-angular.mjs';

const root = path.resolve(import.meta.dirname, '..');
const login = 'src/app/sections/login/login.spec.ts';
const extra = 'src/app/sections/login/email-suggestions.spec.ts';
const external = path.resolve(root, '..', 'cache with spaces', '.asl-build-' + 'a'.repeat(32));
const args = ['--cache', external, '--spec', login];
const absolute = file => path.join(root, file).replaceAll('\\', '/');

test('keeps explicit specs, workspace declarations, setup and Vitest globals in the type graph', () => {
  const plan = planFocused([...args, '--spec=' + extra.replaceAll('/', '\\')]);
  assert.deepEqual(plan.tsConfig, {
    extends: path.join(root, 'tsconfig.spec.json'),
    compilerOptions: { outDir: path.join(plan.dir, 'out'), incremental: false, types: [] },
    files: [],
    include: [login, extra, 'src/**/*.d.ts', 'src/test-setup.ts', 'node_modules/vitest/globals.d.ts'].map(absolute),
  });
  assert.deepEqual(plan.ngArgs.slice(0, 4), ['node_modules/@angular/cli/bin/ng.js', 'test', 'app', '--configuration=ci']);
  assert.deepEqual(plan.ngArgs.slice(6), ['--include=' + login, '--include=' + extra]);
});

test('both ng config arguments join to the external cache, and the runner imports the workspace config', () => {
  const { dir, ngArgs, runnerConfig, env } = planFocused(args);
  for (const [key, file] of [['ts-config', 'focused.tsconfig.json'], ['runner-config', 'focused.config.mts']]) {
    const arg = ngArgs.find(item => item.startsWith('--' + key + '=')).split('=')[1];
    assert.equal(path.isAbsolute(arg), false);
    assert.equal(path.join(root, arg), path.join(dir, file));
  }
  const base = JSON.parse(/^import base from (".*");/.exec(runnerConfig)[1]);
  assert.equal(path.isAbsolute(base), false);
  assert.equal(path.resolve(dir, base), path.join(root, 'vitest.config.ts'));
  assert.match(runnerConfig, /\.\.\.base\.test, maxWorkers: 1/);
  assert.equal(env.CI, 'true');
  assert.equal(env.NG_BUILD_PARALLEL_TS, '0');
  assert.equal(env.NG_BUILD_MAX_WORKERS, '1');
  assert.equal(env.NG_BUILD_TYPE_CHECK, '1');
});

test('routes child temp and Node compile files under the managed output', () => {
  const { dir, env } = planFocused(args);
  for (const key of ['TEMP', 'TMP', 'TMPDIR']) assert.equal(env[key], path.join(dir, 'tmp'));
  assert.equal(env.NODE_COMPILE_CACHE, path.join(dir, 'node-compile-cache'));
});

test('rejects missing, duplicate, globbed, directory and non-workspace specs', () => {
  for (const spec of ['src/app', 'src/app/*.spec.ts', 'src/../bad.spec.ts', 'src/{a,b}.spec.ts',
    'src/app/[ab].spec.ts', 'src/x?.spec.ts', 'src/x.ts', path.resolve(root, login)]) {
    assert.throws(() => planFocused(['--cache', external, '--spec', spec]), /exact/);
  }
  assert.throws(() => planFocused(args.slice(0, 2)), /Use/);
  assert.throws(() => planFocused([...args, '--spec', login]), /Duplicate/);
  assert.throws(() => planFocused([...args, '--watch']));
});

test('refuses an ordinary folder, a source folder, or multiple cache arguments', () => {
  for (const cache of [root, path.join(root, 'src', path.basename(external)), path.basename(external)]) {
    assert.throws(() => planFocused(['--cache', cache, '--spec', login]), /directory|sources/);
  }
  assert.throws(() => planFocused([...args, '--cache', external]), /Use/);
  if (process.platform === 'win32') {
    const other = root[0].toUpperCase() === 'D' ? 'E' : 'D';
    assert.throws(() => planFocused(['--cache', other + external.slice(1), '--spec', login]), /same drive/);
  }
});

// Only an explicitly supplied, fresh test cache is used for real file I/O.
// The child writes two markers and exits nonzero. It never invokes Angular.
const cache = process.env.FOCUSED_TEST_CACHE;
test('preflight writes nothing, a failed child runs once, and a second call cannot replace the log', {
  skip: !cache && 'set FOCUSED_TEST_CACHE to a fresh managed cache for the I/O check',
}, () => {
  const run = ['--cache', cache, '--spec', login];
  const before = fs.readdirSync(cache);
  const plan = runFocused([...run, '--preflight'], () => assert.fail('preflight launched a process'));
  assert.throws(() => runFocused([...run, '--spec', 'src/__missing__.spec.ts', '--preflight']), /Missing file/);
  assert.deepEqual(fs.readdirSync(cache), before);
  const parentEnv = () => Object.keys(plan.env).map(key => process.env[key]);
  const oldEnv = parentEnv();
  let launches = 0;
  const child = (exe, argv, options) => {
    launches++;
    assert.equal(exe, process.execPath);
    assert.deepEqual(argv, plan.ngArgs);
    assert.equal(options.cwd, root);
    assert.equal(options.shell, false);
    assert.equal(options.env.NG_BUILD_PARALLEL_TS, '0');
    assert.ok(fs.statSync(plan.env.TEMP).isDirectory());
    assert.ok(fs.statSync(plan.env.NODE_COMPILE_CACHE).isDirectory());
    return spawnSync(exe, ['-e', `
      const assert = require('node:assert/strict');
      const path = require('node:path');
      const tmp = require('node:os').tmpdir();
      for (const key of ['TEMP', 'TMP', 'TMPDIR']) assert.equal(process.env[key], tmp);
      assert.equal(tmp, path.join(process.argv[1], 'tmp'));
      const base = path.join(process.argv[1], 'node-compile-cache');
      assert.equal(process.env.NODE_COMPILE_CACHE, base);
      const active = require('node:module').getCompileCacheDir();
      if (active || process.env.NODE_DISABLE_COMPILE_CACHE !== '1') {
        assert.ok(active === base || active?.startsWith(base + path.sep));
      }
      console.log('out'); console.error('err'); process.exitCode = 17;
    `, plan.dir], options);
  };
  const result = runFocused(run, child);
  assert.equal(result.exitCode, 17);
  assert.deepEqual(parentEnv(), oldEnv);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(plan.dir, 'focused.tsconfig.json'), 'utf8')), plan.tsConfig);
  assert.equal(fs.readFileSync(path.join(plan.dir, 'focused.config.mts'), 'utf8'), plan.runnerConfig);
  assert.throws(() => runFocused(run, child), /already exists/);
  assert.equal(launches, 1);
  assert.deepEqual(fs.readFileSync(result.log, 'utf8').trim().split(/\r?\n/), ['out', 'err']);
});
