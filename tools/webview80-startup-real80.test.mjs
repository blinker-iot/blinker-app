// Smoke the packaged application as static bytes with all requests intercepted.
// No app backend, paired device, user profile, native bridge or test account.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { readFileSync, existsSync } from 'node:fs';
import { extname, join, relative, isAbsolute } from 'node:path';

const phone = process.env.WEBVIEW80_QA_PHONE;
if (phone && !['redmi', 'honor', 'oppo', 'redmi-8266', 'redmi-8266-lab195'].includes(phone)) throw new Error('Unknown QA phone');
const isolated = process.env.WEBVIEW80_QA_BROWSER;
const root = isolated || fileURLToPath(new URL(phone ? '../dist/phone-qa/' + phone + '/browser/'
  : '../dist/webview80-candidate/browser/', import.meta.url));
const require = createRequire(import.meta.url);
const { WEBVIEW80_RUNTIME_CHECK, WEBVIEW80_DRIVER } = process.env;
const types = {
  '.html':'text/html; charset=utf-8', '.js':'application/javascript', '.css':'text/css',
  '.json':'application/json', '.svg':'image/svg+xml', '.png':'image/png', '.webp':'image/webp',
  '.ttf':'font/ttf', '.woff2':'font/woff2', '.woff':'font/woff',
};

test('real Chromium 80: the compiled app reaches the interactive login screen offline', {
  skip: !WEBVIEW80_RUNTIME_CHECK || !WEBVIEW80_DRIVER ? 'Set WEBVIEW80_RUNTIME_CHECK and WEBVIEW80_DRIVER' : false,
  timeout: 100000,
}, async () => {
  assert.ok(existsSync(join(root, 'index.html')), 'Build the WebView 80 target first');
  if (isolated) {
    assert.ok(phone && isAbsolute(isolated), 'An isolated browser directory requires an explicit QA phone');
    const { verifyPhoneDirectory } = await import('./verify-phone-qa.mjs');
    console.log('Verified isolated phone bundle', verifyPhoneDirectory(phone, root));
  }
  const runtime = require(WEBVIEW80_RUNTIME_CHECK).assertRuntime();
  const puppeteer = require(WEBVIEW80_DRIVER);
  const browser = await puppeteer.launch({executablePath:runtime.executable, headless:true,
    args:['--disable-background-networking', '--no-first-run', '--host-resolver-rules=MAP * ~NOTFOUND']});
  try {
    assert.match(await browser.version(), /^HeadlessChrome\/80\./);
    const page = await browser.newPage();
    const errors = [], missing = [];
    await page.setViewport({width:360, height:720, deviceScaleFactor:2, isMobile:true, hasTouch:true});
    await page.setRequestInterception(true);
    page.on('request', request => {
      let file, body, mime;
      try {
        const url = new URL(request.url());
        if (url.origin !== 'http://localhost' || request.method() !== 'GET') return request.abort();
        file = join(root, url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname).slice(1));
        const path = relative(root, file);
        if (path.startsWith('..') || isAbsolute(path)) return request.abort();
        mime = types[extname(file)];
        if (!mime) return request.abort();
        body = readFileSync(file);
      } catch {
        if (file && extname(file) === '.js') missing.push(relative(root, file));
        return request.abort();
      }
      return request.respond({status:200, contentType:mime, body,
        headers:{'Content-Security-Policy':"connect-src 'self' data: blob:"}});
    });
    page.on('pageerror', error => errors.push(error.message.slice(0,180)));
    page.on('console', msg => {
      if (msg.type() === 'error' && /\b(SyntaxError|TypeError|ReferenceError)\b/.test(msg.text())) {
        errors.push(msg.text().slice(0,180));
      }
    });
    if (phone) await page.evaluateOnNewDocument(() => {
      if (location.origin === 'http://localhost') localStorage.setItem('service-region', 'Global');
    });
    if (phone === 'redmi-8266-lab195') await page.evaluateOnNewDocument(() => {
      // Observe request construction only. The page CSP and request interceptor
      // independently prevent any login from reaching a real service.
      window.__testLoginDestinations = [];
      const observe = raw => {
        const u = new URL(raw, location.href);
        if (u.pathname.endsWith('/auth/email/login')) window.__testLoginDestinations.push(u.origin);
      };
      const open = XMLHttpRequest.prototype.open;
      XMLHttpRequest.prototype.open = function(method, url, ...args) {
        observe(url);
        return open.call(this, method, url, ...args);
      };
      const send = window.fetch;
      window.fetch = function(resource, options) {
        observe(typeof resource === 'string' ? resource : resource.url);
        return send.call(this, resource, options);
      };
    });
    await page.goto('http://localhost/', {waitUntil:'domcontentloaded', timeout:30000});
    try {
      if (!phone) {
        await page.waitForSelector('app-login form.form-box input[name=email]', {visible:true, timeout:20000});
        await page.click('app-login .social-buttons button[value=phone]');
        await page.waitForSelector('app-login form.form-box input[name=phone]', {visible:true, timeout:20000});
        await page.click('app-login .social-buttons button[value=email]');
      }
      await page.waitForSelector('app-root[ng-version] app-login form.form-box input[name=email]',
        {visible:true, timeout:20000});
    } catch (err) {
      const state = await page.evaluate(() => ({path:location.pathname, hasAngular:!!document.querySelector('app-root[ng-version]'),
        children:document.querySelector('app-root')?.childElementCount, services:document.querySelectorAll('ion-app').length}));
      console.log({state, errors:errors.slice(0,6), missing:missing.slice(0,6)});
      throw err;
    }
    assert.deepEqual(missing, []);
    assert.deepEqual(errors, []);
    const result = await page.evaluate(() => {
      const input = document.querySelector('app-login input[name=email]');
      input.focus();
      return {focused:document.activeElement === input, supported:typeof AbortSignal.prototype.throwIfAborted === 'function',
        base:location.pathname, overflow:document.documentElement.scrollWidth > window.innerWidth};
    });
    assert.deepEqual(result, {focused:true, supported:true, base:'/login', overflow:false});

    if (phone) {
      await page.waitForFunction(() => !!window.__BLINKER_LAB_SCREEN_GUARD__, {timeout:5000});
      assert.deepEqual(await page.evaluate(() => {
        const guard = window.__BLINKER_LAB_SCREEN_GUARD__;
        const badge = document.getElementById('blinker-lab-test-badge');
        const region = localStorage.getItem('service-region');
        window.dispatchEvent(new Event('blur'));
        const suspended = badge.style.display === 'none';
        window.dispatchEvent(new Event('focus'));
        const resumed = badge.style.display === 'block';
        return {region, suspended, resumed, idleMs:guard.state().idleMs, active:guard.state().active};
      }), {region:'Global', suspended:true, resumed:true, idleMs:60000, active:false});
    }

    // All non-static requests are intercepted above. Simulate a smaller
    // keyboard viewport and check the offline dialog never traps the form.
    await page.setViewport({width:320, height:420, deviceScaleFactor:2, isMobile:true, hasTouch:true});
    await page.type('app-login input[name=email]', 'offline@example.invalid');
    await page.type('app-login input[name=code]', '000000');
    await page.evaluate(() => document.querySelector('app-login form').dispatchEvent(
      new Event('submit', { bubbles:true, cancelable:true })));
    await page.waitForSelector('app-login .login-status[role=status]', {visible:true, timeout:12000});
    await page.waitForFunction(() => !document.querySelector('ion-loading'), {timeout:5000});
    const failed = await page.evaluate(() => {
      const msg = document.querySelector('app-login .login-status');
      const input = document.querySelector('app-login input[name=code]');
      input.focus();
      msg.scrollIntoView({block:'center'});
      const rect = msg.getBoundingClientRect();
      return {usable:document.activeElement === input, translated:!!msg.textContent.trim()
        && !/ACCOUNT\.|HTTP_|AUTH_|offline@|000000/.test(msg.textContent),
        fits:rect.left >= -1 && rect.right <= window.innerWidth + 1 && rect.height <= window.innerHeight,
        path:location.pathname};
    });
    assert.deepEqual(failed, {usable:true, translated:true, fits:true, path:'/login'});

    if (phone === 'redmi-8266-lab195') {
      assert.deepEqual(await page.evaluate(() => window.__testLoginDestinations), ['http://192.168.0.195:17000']);
    }

    // Run both sub-apps in clean documents. Parent shims must not leak into them.
    await page.goto('http://localhost/device-template/index.html', {waitUntil:'load'});
    const template = await page.evaluate(() => ({
      rendered: !!document.getElementById('power-button'),
      api: typeof Object.hasOwn === 'function' && typeof crypto.randomUUID === 'function',
    }));

    await page.goto('about:blank');
    await page.setContent('<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"></head><body><div class="panel"><blinker-weather></blinker-weather></div></body></html>');
    const panel = JSON.parse(readFileSync(join(root, 'custom-panel-runtime/runtime.json'), 'utf8'));
    await page.evaluate(() => { window.__BLINKER_CHANNEL__ = 'offline-compat-probe'; });
    await page.addStyleTag({content:panel.styles});
    await page.addScriptTag({content:panel.script});
    await page.waitForFunction(() => !!window.blinker, {timeout:5000});
    await page.waitFor(350);
    const details = await page.evaluate(() => {
      const host = document.querySelector('.panel'), cell = host.firstElementChild;
      return {
        ready:typeof window.blinker.subscribe === 'function',
        mounted:!!cell.firstElementChild,
        width:host.dataset.legacyGrid || 'unset',
        measured:parseFloat(host.style.getPropertyValue('--legacy-row-h')) > 0,
        sized:cell.getBoundingClientRect().height > 0,
        at:[1,2].at(-1), owns:Object.hasOwn({key:1}, 'key'),
      };
    });
    assert.deepEqual({template, details, errors}, {
      template:{rendered:true,api:true},
      details:{ready:true,mounted:true,width:'compact',measured:true,sized:true,at:2,owns:true},
      errors:[],
    });
  } finally { await browser.close(); }
});
