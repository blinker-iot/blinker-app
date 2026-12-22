// node src/compat/startup-display.browser.test.mjs <managed build cache root>
// No server. Source fixtures run in memory, with the real route check and screen guard.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildSync } from 'esbuild';

const source = fileURLToPath(new URL('.', import.meta.url));
const html = fs.readFileSync(path.join(source, '../index.html'), 'utf8');
const driverRoot = path.join(process.env.USERPROFILE || '', '.cache/codex-browser-runtimes/chromium-win64-722234');
const executablePath = path.join(driverRoot, 'extracted/chrome-win/chrome.exe');
const require = createRequire(import.meta.url);
const cacheArg = process.argv[2];

test('Chromium 80 startup, routing and idle protection', {
  skip: !cacheArg || !fs.existsSync(executablePath) ? 'Requires managed cache and Chromium 80' : false,
  timeout: 60000,
}, async () => {
  const cache = path.resolve(cacheArg);
  assert.match(cache, /^[A-Z]:\\blinker\\\.asl-build-[0-9a-f]{32}$/i);
  assert.equal(fs.realpathSync.native(cache), cache);
  assert.equal(createHash('sha256').update(fs.readFileSync(executablePath)).digest('hex'),
    'a07b7ead16cbe747e552e8a367e6fb501b602f4b13ffd0c6a31457c150783105');
  const puppeteer = require(path.join(driverRoot, 'driver/node_modules/puppeteer-core'));
  const js = buildSync({
    bundle: true, write: false, target: 'chrome80', stdin: { resolveDir: source, loader: 'ts',
      contents: "import {watchStartupDisplay} from './startup-display';" +
        "import {installLabScreenGuard} from './lab-screen-guard';" +
        "window.failStartup=watchStartupDisplay(document);" +
        "window.guard=()=>installLabScreenGuard(document,window,{idleMs:1000,showTestBadge:false});" },
  }).outputFiles[0].text;
  const profile = fs.mkdtempSync(path.join(cache, 'startup-check-'));
  let browser;
  try {
    browser = await puppeteer.launch({ executablePath, userDataDir: profile, headless: true, pipe: true,
      env: { ...process.env, TEMP: profile, TMP: profile },
      args: ['--disable-background-networking', '--disable-component-update', '--disable-sync',
        '--disable-quic', '--no-first-run', '--disable-extensions', '--host-resolver-rules=MAP * ~NOTFOUND',
        '--proxy-server=http://127.0.0.1:0', '--proxy-bypass-list=<-loopback>'] });
    const version = await browser.version();
    assert.match(version, /^HeadlessChrome\/80\./);
    console.log(version);
    for (const scenario of ['delay', 'guard', 'modal', 'missing', 'failed', 'android-default', 'android-dark']) {
      const page = await browser.newPage();
      const errors = [];
      const light = scenario === 'guard' || scenario === 'android-default';
      let release;
      const held = new Promise(resolve => { release = resolve; });
      await page.setViewport({ width: 320, height: 568, isMobile: true, hasTouch: true });
      page.setDefaultTimeout(6000);
      const cdp = await page.target().createCDPSession();
      await cdp.send('Emulation.setEmulatedMedia', { features: [
        { name: 'prefers-color-scheme', value: 'dark' },
        { name: 'prefers-reduced-motion', value: light ? 'reduce' : 'no-preference' },
      ] });
      await page.setRequestInterception(true);
      page.on('pageerror', e => errors.push(e.message));
      page.on('request', async request => {
        const url = new URL(request.url());
        if (url.origin !== 'http://localhost' || request.method() !== 'GET') {
          errors.push('unexpected request');
          return request.abort();
        }
        if (url.pathname === '/') return request.respond({ contentType: 'text/html; charset=utf-8',
          body: html.replace('</body>', '<script type="module" src="/main-test.js"></script></body>') });
        if (url.pathname === '/main-test.js') {
          await held;
          if (scenario === 'missing') return request.abort();
          return request.respond({ contentType: 'text/javascript', body: js });
        }
        if (url.pathname === '/fontawesome6/css/all.min.css') {
          await held;
          return request.respond({ contentType: 'text/css', body: 'body{--icons-loaded:1}' });
        }
        return request.abort();
      });
      await page.evaluateOnNewDocument((mode) => {
        if (mode.startsWith('android-')) window.Capacitor = { getPlatform: () => 'android' };
        if (mode === 'guard') localStorage.setItem('blinker-theme', 'light');
        else if (mode === 'failed' || mode === 'android-dark') localStorage.setItem('blinker-theme', 'dark');
        else localStorage.removeItem('blinker-theme');
        if (mode === 'delay') {
          window.clock = 0;
          Object.defineProperty(performance, 'now', { value: () => window.clock });
          window.tick = (ms, hidden) => {
            window.clock += ms;
            Object.defineProperty(document, 'hidden', { value: hidden, configurable: true });
            Object.defineProperty(document, 'visibilityState', { value: hidden ? 'hidden' : 'visible', configurable: true });
            document.dispatchEvent(new Event('visibilitychange'));
            return document.querySelector('#blinker-startup span').textContent;
          };
        }
      }, scenario);
      const loading = page.goto('http://localhost/', { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => document.getElementById('blinker-startup')?.offsetWidth &&
        performance.getEntriesByName('first-contentful-paint').length);
      const before = await page.evaluate(() => {
        const root = document.getElementById('blinker-startup');
        const progress = getComputedStyle(root.querySelector('i'), '::after');
        return [root.querySelector('span').textContent, getComputedStyle(root).backgroundColor,
          getComputedStyle(root).pointerEvents, progress.animationName,
          getComputedStyle(document.body).getPropertyValue('--icons-loaded'), !!window.failStartup];
      });
      assert.deepEqual(before, ['正在启动点灯…', light ? 'rgb(247, 249, 252)' : 'rgb(7, 27, 46)',
        'auto', light ? 'none' : 'blinker-startup-progress', '', false]);
      if (scenario === 'delay') {
        assert.deepEqual(await page.evaluate(() => [
          tick(11000, true), tick(90000, false), tick(1000, true), tick(1, false), tick(48000, false),
        ]), ['正在启动点灯…', '正在启动点灯…', '正在启动点灯…', '启动较慢，请再等一会儿…',
          '启动时间较长。如仍无响应，请关闭点灯后重新打开。']);
      }
      release();
      await loading;
      await page.waitForFunction(() => getComputedStyle(document.body).getPropertyValue('--icons-loaded') === '1');
      if (scenario === 'missing' || scenario === 'failed') {
        if (scenario === 'failed') await page.evaluate(() => window.failStartup());
        await page.waitForFunction(() => document.body.innerText.includes('点灯未能启动'));
        assert.equal(await page.evaluate(() => document.querySelector('#blinker-startup i').offsetWidth), 0);
      } else if (scenario === 'modal') {
        await page.evaluate(() => {
          document.querySelector('app-root').innerHTML =
            '<ion-app class="ion-page" style="position:absolute;z-index:0;contain:layout size style;top:0;left:0;width:100%;height:100%">' +
            '<ion-router-outlet aria-hidden="true"><div class="ion-page"><form><input></form></div></ion-router-outlet>' +
            '<ion-modal class="overlay-hidden" style="display:block;position:absolute;top:0;left:0;width:100%;height:100%">' +
            '<button onclick="this.textContent=123">隐私说明</button></ion-modal></ion-app>';
        });
        await page.waitFor(240);
        assert.equal(await page.evaluate(() => document.elementFromPoint(1, 1).id), 'blinker-startup');
        await page.evaluate(() => document.querySelector('ion-modal').classList.remove('overlay-hidden'));
        await page.waitForFunction(() => !document.getElementById('blinker-startup'));
        await page.tap('ion-modal button');
        assert.equal(await page.$eval('ion-modal button', el => el.textContent), '123');
        assert.equal(await page.evaluate(() => document.documentElement.dataset.otaStatus), undefined);
      } else {
        if (scenario === 'guard') {
          await page.evaluate(() => window.guard());
          await page.waitForFunction(() => document.elementFromPoint(160, 280)?.id === 'blinker-lab-screen-guard');
          await page.touchscreen.tap(160, 280);
          await page.waitForFunction(() => !window.__BLINKER_LAB_SCREEN_GUARD__.state().active);
          await page.evaluate(() => window.__BLINKER_LAB_SCREEN_GUARD__.dispose());
        }
        await page.evaluate(() => {
          document.querySelector('app-root').innerHTML = '<ion-app><ion-router-outlet>' +
            '<div class="ion-page ion-page-invisible"><form><input></form></div></ion-router-outlet></ion-app>';
        });
        await page.waitFor(240);
        assert.ok(await page.$('#blinker-startup'));
        await page.evaluate(() => document.querySelector('.ion-page').classList.remove('ion-page-invisible'));
        await page.waitForFunction(() => !document.getElementById('blinker-startup'));
        await page.type('input', 'test');
        assert.equal(await page.$eval('input', el => el.value), 'test');
        assert.ok(await page.evaluate(() => !document.documentElement.dataset.otaStatus));
      }
      assert.deepEqual(errors, []);
      console.log('OK', scenario);
      await page.close();
    }
  } finally {
    if (browser) await browser.close();
    assert.equal(fs.realpathSync.native(profile), profile);
    assert.ok(path.dirname(profile) === cache && /^startup-check-[A-Za-z0-9]{6}$/.test(path.basename(profile)));
    fs.rmSync(profile, { recursive: true, maxRetries: 5, retryDelay: 180 });
    assert.equal(fs.existsSync(profile), false);
  }
});
