// Explicit manual or Android CI setup only. Gradle sync never invokes this download.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const sdk = fileURLToPath(new URL('../../esp-idf-provisioning-android', import.meta.url));
const patchFile = fileURLToPath(new URL('../../capacitor-wifiprov/patches/esp-provisioning-owner-lifecycle.patch', import.meta.url));
const upstream = 'https://github.com/espressif/esp-idf-provisioning-android.git';
const base = 'b83b78543fcd7ae24c9acbefdc17cad3ed4a3607';
const tree = 'b1ab35850843341e620284fc5a79f1471ee27c9c';
const patchHash = 'a4ec5328270a1e1844af8f81150daf00c628ae20f827df6f44c7fa8bb34e4296';
const guidance = '请保留现有目录，在 App 的 android/local.properties 中用 wifiProvSdkDir 指向已打补丁的 SDK 根目录。';

function git(args, input) {
  const env = { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' };
  // A parent Git command must not redirect this checkout or its index.
  for (const key of ['GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY']) delete env[key];
  const result = spawnSync('git', args, { cwd: sdk, input, env, encoding: 'utf8', windowsHide: true, shell: false });
  if (result.error || result.status !== 0) throw Error(`git ${args[0]} 失败。`);
  return result.stdout.trim();
}

export function verifiedSdkPatch(text) {
  const patch = text.replace(/\r\n/g, '\n');
  if (createHash('sha256').update(patch).digest('hex') !== patchHash) throw Error('WiFiProv SDK 补丁校验失败，未下载。');
  return patch;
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
    if (process.argv.length !== 2) throw Error('用法 node tools/prepare-wifiprov-sdk.mjs');
    console.log(prepareWifiProvSdk());
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
