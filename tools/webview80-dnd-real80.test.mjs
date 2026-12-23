// Requires the externally verified, headless Chromium 80 test runtime.
// No accounts, device connection, normal browser profile or external HTTP.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { build } from 'esbuild';
import { prepareDnd } from './prepare-webview80-dnd.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const require = createRequire(import.meta.url);
const { WEBVIEW80_RUNTIME_CHECK, WEBVIEW80_DRIVER } = process.env;

test('real Chromium 80: Zone, polyfills and actual pointer drag with no getAnimations', {
  skip: !WEBVIEW80_RUNTIME_CHECK || !WEBVIEW80_DRIVER ? 'Set WEBVIEW80_RUNTIME_CHECK and WEBVIEW80_DRIVER' : false,
  timeout: 90000,
}, async () => {
  const runtime = require(WEBVIEW80_RUNTIME_CHECK).assertRuntime();
  const puppeteer = require(WEBVIEW80_DRIVER);
  await prepareDnd();
  const result = await build({ absWorkingDir: root, bundle: true, write: false, platform: 'browser',
    format: 'iife', target: 'chrome80', tsconfig: resolve(root, 'tsconfig.webview80.json'),
    stdin: { resolveDir: root, contents:
      "import './src/polyfills.webview80.ts';import './tools/webview80-dnd.fixture.mjs';" } });
  const browser = await puppeteer.launch({ executablePath: runtime.executable, headless: true,
    args: ['--disable-background-networking', '--no-first-run'] });
  try {
    assert.match(await browser.version(), /^HeadlessChrome\/80\./);
    const page = await browser.newPage();
    await page.setRequestInterception(true);
    page.on('request', r => r.abort());
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.setContent('<style>*{box-sizing:border-box}body{margin:0;padding:24px}.panel{display:grid;grid-template-columns:repeat(3,160px);gap:16px;width:512px}.cell{position:relative;height:120px}.card{height:100%;padding:16px}.overlay{position:absolute;top:0;right:0;bottom:0;left:0;cursor:grab}</style><div class="panel"></div>');
    await page.addScriptTag({ content:result.outputFiles[0].text });
    try { await page.waitForFunction(() => window.dndFixture?.state.ready, {timeout: 4500}); }
    catch (error) { assert.deepEqual(errors, []); throw error; }
    const data = await page.evaluate(async () => {
      const failed = await Promise.any([Promise.reject('first'), Promise.reject('second')])
        .then(() => 'unexpected', error => error.errors);
      return { api: typeof Element.prototype.getAnimations, classes: window.dndFixture.classes(),
        last: [5,9].at(-1), owns: Object.hasOwn({id:1},'id'), failed,
        rect: Array.from(document.querySelectorAll('.cell')).map(e => {
          const r = e.getBoundingClientRect(); return {x:r.x,y:r.y,width:r.width,height:r.height};
        }) };
    });
    assert.equal(data.api, 'undefined');
    assert.deepEqual(data.classes, {pointer:true, sortable:true});
    assert.deepEqual(data.failed, ['first','second']);
    assert.equal(data.last, 9);
    assert.equal(data.owns, true);
    const [a,b] = data.rect;
    await page.mouse.move(a.x + a.width/2, a.y + a.height/2);
    await page.mouse.down();
    await page.mouse.move(b.x + b.width*.75, b.y + b.height/2, {steps:18});
    await page.waitFor(250);
    await page.mouse.up();
    await page.waitFor(300);
    const snapshot = await page.evaluate(() => {
      const x = window.dndFixture;
      const value = {order:x.order(), state:x.state, idle:x.idle()};
      x.destroy();
      return value;
    });
    assert.deepEqual(errors, []);
    assert.deepEqual(snapshot.state.blocked, []);
    assert.deepEqual(snapshot.state.finishes, [false]);
    assert.deepEqual(snapshot.order, ['two','one','three']);
    assert.ok(snapshot.idle);
  } finally { await browser.close(); }
});
