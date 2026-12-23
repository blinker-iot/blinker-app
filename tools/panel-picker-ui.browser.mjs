// Real editor Sass and Ionic MD shadow CSS. Synthetic slotted library, no Ionic JS,
// Angular bindings, device access, network, user profile or native WebView.
// Set WEBVIEW80_RUNTIME_CHECK + WEBVIEW80_DRIVER for Chromium 80, otherwise
// use WIDGET_BROWSER_DRIVER / WIDGET_BROWSER_EXECUTABLE as in panel-editor-ui.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const sass = createRequire(require.resolve('@angular/build/package.json'))('sass');
const root = new URL('../', import.meta.url);
const read = path => readFileSync(new URL(path, root), 'utf8');
const editor = 'src/app/sections/device/panel-editor/panel-editor.page';
const css = sass.compile(fileURLToPath(new URL(editor + '.scss', root)), {
  logger: sass.Logger.silent, loadPaths: [fileURLToPath(new URL('node_modules/', root))],
}).css;
const core = read('node_modules/@ionic/core/css/core.css');
const modal = read('node_modules/@ionic/core/dist/collection/components/modal/modal.md.css');
const template = read(editor + '.html');
for (const name of ['library-modal', 'sheet', 'sheet-heading', 'icon-button', 'catalogue panel', 'preset-pick']) {
  assert.ok(template.includes(`class="${name}"`), `update picker fixture for ${name}`);
}
assert.match(template, /aria-label="关闭部件库"/);
const item = `<div class="preset cell full wide" style="--col:auto;--row:auto;--span:8;--rows:1">
  <div class="preset-preview"></div><button class="preset-pick" aria-label="添加部件"></button></div>`;
const html = `<!doctype html><html class="md hydrated"><meta name="viewport" content="width=device-width,initial-scale=1">
  <style>${core} body{margin:0} *{box-sizing:border-box} ${css}</style>
  <ion-modal class="library-modal md hydrated"><div class="ion-delegate-host ion-page">
  <section class="sheet" data-ui-theme="natural">
    <header class="sheet-heading"><div><h2>添加展示</h2><p>选择已有设备能力的展示，不会新增设备能力。</p></div>
      <button class="icon-button" aria-label="关闭部件库">×</button></header>
    <div class="library-filters"><div class="field-select"><span>绑定字段</span><button class="field-trigger">选择字段</button></div></div>
    <div class="catalogue-region"><div class="catalogue panel" data-legacy-grid style="--legacy-row-h:72px">
      ${item.repeat(24)}</div></div>
  </section></div></ion-modal></html>`;

const { WEBVIEW80_RUNTIME_CHECK, WEBVIEW80_DRIVER, WIDGET_BROWSER_DRIVER, WIDGET_BROWSER_EXECUTABLE } = process.env;
const legacy = !!WEBVIEW80_RUNTIME_CHECK;
assert.equal(legacy, !!WEBVIEW80_DRIVER, 'set both WebView 80 variables or neither');
const executablePath = legacy ? require(WEBVIEW80_RUNTIME_CHECK).assertRuntime().executable : WIDGET_BROWSER_EXECUTABLE;
const driver = legacy ? require(WEBVIEW80_DRIVER) : require(WIDGET_BROWSER_DRIVER || 'playwright').chromium;
const browser = await driver.launch({ executablePath, headless: true,
  args: ['--disable-background-networking', '--no-first-run', '--host-resolver-rules=MAP * ~NOTFOUND'] });
try {
  const version = await browser.version();
  if (legacy) assert.match(version, /^HeadlessChrome\/80\./);
  const page = await browser.newPage();
  if (legacy) {
    await page.setRequestInterception(true);
    page.on('request', request => request.abort());
  } else await page.route('**/*', route => route.abort());
  for (const [width, height] of [[320, 685], [685, 320], [768, 1024], [1024, 1366]]) {
    const label = `${version} ${width}x${height}`;
    if (legacy) await page.setViewport({ width, height, isMobile: true, hasTouch: true });
    else await page.setViewportSize({ width, height });
    await page.setContent(html);
    const result = await page.evaluate(modal => {
      const host = document.querySelector('ion-modal');
      const shadow = host.attachShadow({ mode: 'open' });
      // Ionic MD starts at translateY(40px) and opacity .01. Use md.enter.js's final frame.
      shadow.innerHTML = `<style>${modal}</style>
        <div class="modal-wrapper" style="transform:translateY(0);opacity:1"><slot></slot></div>`;
      const sheet = host.querySelector('.sheet');
      const bounds = shadow.querySelector('.modal-wrapper').getBoundingClientRect();
      const reachable = el => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && r.top >= 0 && r.bottom <= innerHeight && r.left >= 0 && r.right <= innerWidth
          && el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
      };
      const close = host.querySelector('[aria-label="关闭部件库"]');
      close.addEventListener('click', () => host.dataset.clicked = 'yes');
      const header = () => reachable(sheet.querySelector('h2')) && reachable(close);
      const initial = header();
      sheet.scrollTop = sheet.scrollHeight;
      const bottom = sheet.scrollTop > 0 && Math.abs(sheet.scrollTop + sheet.clientHeight - sheet.scrollHeight) <= 1
        && reachable(sheet.querySelector('.preset:last-child .preset-pick'));
      sheet.scrollTop = 0;
      const r = close.getBoundingClientRect();
      return { initial, bottom, returned: sheet.scrollTop === 0 && header(),
        x: r.x + r.width / 2, y: r.y + r.height / 2, width: bounds.width, height: bounds.height,
        unit: getComputedStyle(host).getPropertyValue('--height').trim(), dvh: CSS.supports('height', '100dvh') };
    }, modal);
    assert.equal(result.dvh, !legacy, label);
    assert.ok(result.initial && result.bottom && result.returned, `${label} ${JSON.stringify(result)}`);
    const percent = width <= 600 ? 88 : 84;
    assert.equal(result.unit, percent + (legacy ? 'vh' : 'dvh'), label);
    assert.ok(Math.abs(result.height - Math.min(900, height * percent / 100)) <= 1, label);
    assert.ok(Math.abs(result.width - Math.min(880, width)) <= 1, label);
    await page.mouse.click(result.x, result.y);
    assert.equal(await page.evaluate(() => document.querySelector('ion-modal').dataset.clicked), 'yes', label);
    console.log(label, result.unit, 'header, end, return, close OK');
  }
} finally { await browser.close(); }
