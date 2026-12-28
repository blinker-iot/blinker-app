// Explicit manual or Android CI setup only. Gradle sync never invokes this download.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const sdk = fileURLToPath(new URL('../../esp-idf-provisioning-android', import.meta.url));
const plugin = fileURLToPath(new URL('../../capacitor-wifiprov', import.meta.url));
export const pluginBase = '8cc0af3a2a6f4f78f5337af80867f6985e3f054e';
const pluginPatches = [
  ['8cc0af3-e7154fa', '75831a415781abbf15c9ddd5a9017010d94967e499c76c32a4f9c2776980d483', 'd9beeffcc255333702b56ee30d661dcdccc175aa'],
  ['e7154fa-03ae281', 'e0fdbf1eb4059701410f5f04cfed8f8aefa9e47252d52668eca81b9caabec22c', '18ce070df2e9b5bac9970945d965c1c64f6993c6'],
  ['03ae281-0f08aeb', '635a52d811cbfb13c8571e26666e3302920f69cb7da8318508160f5dd123f068', '728e17189c3b2031c848611a77f269ad127c4733'],
  ['0f08aeb-963cab1', '9b6a11048187d35453c4905aa38ba079446624f100841c0bc1fd180cf4fdccb1', '467422e816e43f20fa59710199de74b9e29b76d3'],
];
export const pluginTree = pluginPatches.at(-1)[2];
const patchFile = fileURLToPath(new URL('../../capacitor-wifiprov/patches/esp-provisioning-owner-lifecycle.patch', import.meta.url));
const upstream = 'https://github.com/espressif/esp-idf-provisioning-android.git';
const base = 'b83b78543fcd7ae24c9acbefdc17cad3ed4a3607';
const tree = 'b1ab35850843341e620284fc5a79f1471ee27c9c';
const patchHash = 'a4ec5328270a1e1844af8f81150daf00c628ae20f827df6f44c7fa8bb34e4296';
const guidance = '请保留现有目录，在 App 的 android/local.properties 中用 wifiProvSdkDir 指向已打补丁的 SDK 根目录。';

function git(args, input, cwd = sdk) {
  const env = { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1' };
  // A parent Git command must not redirect this checkout or its index.
  for (const key of ['GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY']) delete env[key];
  const result = spawnSync('git', args, { cwd, input, env, encoding: 'utf8', windowsHide: true, shell: false });
  if (result.error || result.status !== 0) throw Error(`git ${args[0]} 失败。`);
  return result.stdout.trim();
}

export function verifiedSdkPatch(text) {
  const patch = text.replace(/\r\n/g, '\n');
  if (createHash('sha256').update(patch).digest('hex') !== patchHash) throw Error('WiFiProv SDK 补丁校验失败，未下载。');
  return patch;
}

// Explicit opt-in for a clean checkout. Never patch a developer's existing
// plugin, even if it is still at the unmodified base commit.
export function prepareWifiProvPlugin({ io = fs, run = git } = {}) {
  const exec = (args, input) => run(args, input, plugin);
  const stat = name => io.lstatSync(name, { throwIfNoEntry: false });
  if (stat(plugin)) {
    try {
      if (!stat(path.join(plugin, '.git')) || !stat(path.join(plugin, 'android/build.gradle'))?.isFile()) throw Error();
      exec(['diff', '--quiet', '--no-ext-diff', '--no-textconv', pluginTree, '--']);
      if (exec(['ls-files', '--others', '--exclude-standard', '--', 'android', 'src', 'patches', 'ios'])) throw Error();
      verifiedSdkPatch(io.readFileSync(patchFile, 'utf8'));
    } catch {
      throw Error('已有 capacitor-wifiprov 未通过版本校验，未写入。请按 docs/QZL-APP-20261218.md 核对，或在新工作目录准备。');
    }
    return 'WiFiProv 插件版本已核对，未修改已有目录。';
  }
  const patches = pluginPatches.map(([id, hash, expected]) => {
    const file = new URL(`../docs/patches/capacitor-wifiprov-${id}.patch`, import.meta.url);
    const patch = io.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
    if (createHash('sha256').update(patch).digest('hex') !== hash) throw Error(`插件补丁 ${id} 校验失败，未下载。`);
    return { patch, expected };
  });
  try {
    io.mkdirSync(plugin);
    exec(['clone', '-c', 'core.autocrlf=false', '--no-checkout', 'https://github.com/i3water/capacitor-wifiprov.git', '.']);
    exec(['checkout', '--detach', pluginBase]);
    for (const { patch, expected } of patches) {
      exec(['apply', '--check', '--index', '-'], patch);
      exec(['apply', '--index', '-'], patch);
      if (exec(['write-tree']) !== expected) throw Error('插件 Git 树与审核版本不一致。');
    }
    verifiedSdkPatch(io.readFileSync(patchFile, 'utf8'));
  } catch (error) {
    throw Error(`WiFiProv 插件准备失败。${error.message} 已保留现场，请核对 ${plugin}。`);
  }
  return 'WiFiProv 插件已准备，四份补丁已暂存。请在插件目录执行 npm ci --ignore-scripts 和 npm run build。';
}

// Leave actual Java property decoding, path resolution and SDK validation to
// Gradle. In particular, do not download a second checkout behind an override.
export function sdkOverride(io = fs, env = process.env) {
  if (env.ORG_GRADLE_PROJECT_wifiProvSdkDir !== undefined) return 'ORG_GRADLE_PROJECT_wifiProvSdkDir';
  const android = fileURLToPath(new URL('../android/', import.meta.url));
  const userHome = env.GRADLE_USER_HOME || path.join(os.homedir(), '.gradle');
  for (const file of [path.join(userHome, 'gradle.properties'), path.join(android, 'gradle.properties'),
    path.join(android, 'local.properties')]) {
    if (io.existsSync(file) && /^[ \t]*wifiProvSdkDir(?:[ \t:=]|$)/m.test(io.readFileSync(file, 'utf8'))) return file;
  }
}

export function prepareWifiProvSdk({ io = fs, run = git } = {}) {
  const stat = name => io.lstatSync(name, { throwIfNoEntry: false });
  const existing = stat(sdk);
  if (existing) {
    // Compare the working tree to the reviewed result without writing the
    // index. Both a staged patch and a commit of that tree are accepted.
    try {
      if (!existing.isDirectory() || !stat(path.join(sdk, '.git')) ||
          !stat(path.join(sdk, 'provisioning', 'build.gradle'))?.isFile()) throw Error();
      run(['diff', '--quiet', '--no-ext-diff', '--no-textconv', tree, '--']);
      if (run(['ls-files', '--others', '--exclude-standard', '--', 'provisioning'])) throw Error();
    } catch {
      throw Error(`已有 SDK 目录未通过校验，未写入。\n${guidance}`);
    }
    return `WiFiProv SDK 已就绪，未修改 ${sdk}`;
  }

  let patch;
  try {
    patch = io.readFileSync(patchFile, 'utf8');
  } catch {
    throw Error(`缺少配套补丁 ${patchFile}。请先按 docs/QZL-APP-20261218.md 还原 WiFiProv 插件。`);
  }
  patch = verifiedSdkPatch(patch);

  // Reserve the exact path exclusively. Even an empty existing folder is
  // never a clone destination. Keep partial work for inspection on failure.
  try {
    io.mkdirSync(sdk);
    run(['clone', '-c', 'core.autocrlf=false', '--no-checkout', upstream, '.']);
    run(['checkout', '--detach', base]);
    run(['apply', '--check', '--index', '-'], patch);
    run(['apply', '--index', '-'], patch);
    if (run(['write-tree']) !== tree) throw Error('补丁后的 Git 树与审核版本不一致。');
  } catch (error) {
    throw Error(`WiFiProv SDK 准备失败。${error.message}\n${guidance}`);
  }
  return `WiFiProv SDK 已准备并校验，请重新同步 Gradle。\n${sdk}`;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const withPlugin = process.argv.length === 3 && process.argv[2] === '--with-plugin';
    if (!withPlugin && process.argv.length !== 2) throw Error('用法 node tools/prepare-wifiprov-sdk.mjs [--with-plugin]');
    const override = sdkOverride();
    if (withPlugin) console.log(prepareWifiProvPlugin());
    if (override) console.log(`已配置 wifiProvSdkDir（${override}），跳过同级 SDK 下载。请同步 Gradle 核验该路径和补丁。`);
    else console.log(prepareWifiProvSdk());
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
