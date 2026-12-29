// Run the workspace's Angular test target with only explicit spec entry points.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';

const root = path.resolve(import.meta.dirname, '..');
const cli = 'node_modules/@angular/cli/bin/ng.js';
const globals = 'node_modules/vitest/globals.d.ts';
const setup = 'src/test-setup.ts';
const slash = value => value.replaceAll('\\', '/');

function relative(from, to) {
  const result = path.relative(from, to);
  if (path.isAbsolute(result)) throw Error('Cache and workspace must be on the same drive');
  return slash(result);
}

export function planFocused(args) {
  const { values } = parseArgs({ args, options: {
    cache: { type: 'string', multiple: true },
    spec: { type: 'string', multiple: true },
    preflight: { type: 'boolean' },
  } });
  if (values.cache?.length !== 1 || !values.spec?.length) {
    throw Error('Use --cache <managed directory> --spec src/...spec.ts [--spec ...] [--preflight]');
  }
  const [cache] = values.cache;
  if (!path.isAbsolute(cache) || /^[\\/]{2}/.test(cache) || !/^\.asl-build-[\da-f]{32}$/i.test(path.basename(cache))) {
    throw Error('Expected an absolute local manage_build_cache directory');
  }
  const dir = path.resolve(cache, 'focused-angular');
  const dest = relative(root, dir);
  if (!dest.startsWith('../') && !dest.startsWith('build/')) {
    throw Error('Keep the cache outside workspace sources');
  }
  const seen = new Set();
  const specs = values.spec.map(slash);
  for (const spec of specs) {
    if (!spec.startsWith('src/') || !spec.endsWith('.spec.ts') || /[*?[\]{}!()|:,\0\r\n]/.test(spec)
        || spec.split('/').some(part => !part || part === '.' || part === '..')) {
      throw Error('Expected an exact workspace-relative src/...spec.ts path');
    }
    const key = process.platform === 'win32' ? spec.toLowerCase() : spec;
    if (seen.has(key)) throw Error('Duplicate spec: ' + spec);
    seen.add(key);
  }

  const tsConfig = {
    extends: path.join(root, 'tsconfig.spec.json'),
    compilerOptions: { outDir: path.join(dir, 'out'), incremental: false, types: [] },
    files: [],
    include: [...specs, 'src/**/*.d.ts', setup, globals].map(file => slash(path.join(root, file))),
  };
  const base = relative(dir, path.join(root, 'vitest.config.ts'));
  const runnerConfig = 'import base from ' + JSON.stringify(base) + ';\n' +
    'export default { ...base, test: { ...base.test, maxWorkers: 1 } };\n';
  // Angular joins tsConfig to the workspace root, including for an external cache.
  const ngArgs = [cli, 'test', 'app', '--configuration=ci',
    '--ts-config=' + dest + '/focused.tsconfig.json', '--runner-config=' + dest + '/focused.config.mts',
    ...specs.map(spec => '--include=' + spec)];
  const tmp = path.join(dir, 'tmp');
  const env = {
    CI: 'true', NG_CLI_ANALYTICS: 'false', NG_BUILD_MAX_WORKERS: '1', NG_BUILD_PARALLEL_TS: '0',
    NG_BUILD_TYPE_CHECK: '1', NODE_OPTIONS: '--max-old-space-size=1536',
    TEMP: tmp, TMP: tmp, TMPDIR: tmp, NODE_COMPILE_CACHE: path.join(dir, 'node-compile-cache'),
  };
  return { preflight: !!values.preflight, dir, specs, tsConfig, runnerConfig, ngArgs, env };
}

export function runFocused(args, launch = spawnSync) {
  const [major, minor, patch] = process.versions.node.split('.').map(Number);
  if (major !== 22 || minor < 22 || (minor === 22 && patch < 3)) throw Error('Use Node 22.22.3 or newer 22.x');
  const plan = planFocused(args);
  const { dir, specs, tsConfig, runnerConfig, ngArgs, env } = plan;
  const cache = path.dirname(dir);
  if (!fs.statSync(cache).isDirectory() || relative(cache, fs.realpathSync.native(cache))) {
    throw Error('Use the original managed cache directory, without links');
  }
  for (const file of [...specs, 'angular.json', 'tsconfig.spec.json', 'tsconfig.json', 'vitest.config.ts', setup, globals, cli]) {
    const absolute = path.join(root, file);
    if (!fs.statSync(absolute, { throwIfNoEntry: false })?.isFile()) throw Error('Missing file: ' + file);
    if (file.startsWith('src/') && relative(absolute, fs.realpathSync.native(absolute))) {
      throw Error('Linked source: ' + file);
    }
  }
  if (fs.lstatSync(dir, { throwIfNoEntry: false })) throw Error('Output already exists: ' + dir);
  if (plan.preflight) return plan;

  fs.mkdirSync(dir);
  fs.mkdirSync(env.TEMP);
  fs.mkdirSync(env.NODE_COMPILE_CACHE);
  fs.writeFileSync(path.join(dir, 'focused.tsconfig.json'), JSON.stringify(tsConfig, null, 2) + '\n', { flag: 'wx' });
  fs.writeFileSync(path.join(dir, 'focused.config.mts'), runnerConfig, { flag: 'wx' });
  const log = path.join(dir, 'angular.log');
  const fd = fs.openSync(log, 'wx');
  try {
    const result = launch(process.execPath, ngArgs, {
      cwd: root, shell: false, windowsHide: true, stdio: ['ignore', fd, fd], env: { ...process.env, ...env },
    });
    if (result.error) throw result.error;
    return { log, specs, exitCode: result.status ?? 1, signal: result.signal };
  } finally {
    fs.closeSync(fd);
  }
}

if (import.meta.main) {
  try {
    const result = runFocused(process.argv.slice(2));
    console.log(JSON.stringify(result, null, 2));
    process.exitCode = result.exitCode ?? 0;
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
