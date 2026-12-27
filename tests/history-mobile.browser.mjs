// From the App root: node tests/history-mobile.browser.mjs
// Use an existing Playwright install via WIDGET_BROWSER_DRIVER, optionally WIDGET_BROWSER_EXECUTABLE.
// Real Chromium layout and Ionic navigation with synthetic HTTP. No external requests or dev server.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build, stop } from 'esbuild';

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.WIDGET_BROWSER_DRIVER || 'playwright');
const sass = createRequire(require.resolve('@angular/build/package.json'))('sass');
const root = fileURLToPath(new URL('../', import.meta.url));
const css = file => sass.compile(resolve(root, file), {
  loadPaths: [resolve(root, 'node_modules')], logger: sass.Logger.silent,
}).css;
const globalCss = ['src/theme/variables.scss', 'src/global.scss'].map(css).join('\n');
const bundle = await build({
  absWorkingDir: root, entryPoints: ['tests/history-mobile.fixture.ts'], write: false, bundle: true,
  target: 'chrome120', format: 'iife', platform: 'browser', tsconfig: 'tsconfig.app.json',
  plugins: [{ name: 'history-resources', setup(builder) {
    builder.onLoad({ filter: /device-(storage|trends)\.page\.ts$/ }, ({ path }) => {
      const local = name => resolve(dirname(path), name);
      const contents = readFileSync(path, 'utf8')
        .replace(/templateUrl:\s*'([^']+)'/, (_, name) => 'template:' + JSON.stringify(readFileSync(local(name), 'utf8')))
        .replace(/styleUrls:\s*\['([^']+)'\]/, (_, name) => 'styles:[' + JSON.stringify(css(local(name))) + ']');
      return { loader: 'ts', contents };
    });
  } }],
});
stop();
const browser = await chromium.launch({ headless: true,
  args: ['--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND','--renderer-process-limit=1'],
  ...(process.env.WIDGET_BROWSER_EXECUTABLE ? { executablePath: process.env.WIDGET_BROWSER_EXECUTABLE } : {}),
});
try {
  const page = await browser.newPage({ viewport: { width: 320, height: 568 }, hasTouch: true,
    isMobile: true, serviceWorkers: 'block', reducedMotion: 'reduce' });
  page.setDefaultTimeout(8000);
  const entry = 'http://history.invalid/device-manager/device_mobile_fixture/storage';
  const errors = [];
  page.on('pageerror', error => { errors.push(error.message); console.error(error.message.slice(0, 220)); });
  page.on('console', m => { if (m.type() === 'error' && !m.text().startsWith('Failed to load resource')) console.error(m.text().slice(0, 220)); });
  await page.route('**/*', route => route.request().isNavigationRequest() && route.request().url() === entry
    ? route.fulfill({ contentType: 'text/html', body: '<!doctype html><html lang="zh"><head><base href="/"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body><fixture-root></fixture-root></body></html>' })
    : route.abort());
  await page.goto(entry);
  await page.addStyleTag({ content: globalCss });
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  const view = kind => page.locator('app-device-' + kind + ':not(.ion-page-hidden)');
  const storage = view('storage'), trends = view('trends');
  const trace = () => page.evaluate(() => window.mobileHistory);
  await storage.locator('.history-row').first().waitFor();
  const frame = () => page.evaluate(() => new Promise(done =>
    requestAnimationFrame(() => requestAnimationFrame(() => done(true)))));
  const resize = async (width, height, scale = 1) => {
    await page.setViewportSize({ width, height });
    await page.evaluate(zoom => document.documentElement.style.fontSize = 16 * zoom + 'px', scale);
    await frame();
  };
  const scroll = root => root.locator('ion-content').evaluate(async el => {
    const scroller = await el.getScrollElement();
    return { top: Math.round(scroller.scrollTop), height: scroller.clientHeight, width: scroller.clientWidth,
      dx: scroller.scrollWidth - scroller.clientWidth, max: scroller.scrollHeight - scroller.clientHeight };
  });
  async function target(item) {
    await item.evaluate(el => el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' }));
    await frame();
    return item.evaluate(el => {
      const box = el.getBoundingClientRect(), top = el.closest('ion-content').parentElement.querySelector('ion-header').getBoundingClientRect().bottom;
      const x = box.left + box.width / 2, y = box.top + box.height / 2;
      const hit = document.elementFromPoint(x, y);
      return { x: Math.round(x), y: Math.round(y), w: Math.round(box.width), h: Math.round(box.height),
        inside: x >= 0 && x < innerWidth && y >= top && y < innerHeight && el.contains(hit) };
    });
  }
  const waitRows = async (root, count) => {
    await root.locator('.history-row').nth(count - 1).waitFor();
    await frame();
    assert.equal(await root.locator('.history-row').count(), count);
  };
  const picker = root => root.locator('.query-form select').last();
  async function inspectPicker(root) {
    const field = picker(root);
    const where = await target(field);
    const before = await trace();
    await field.tap();
    await page.keyboard.press('Escape');
    await frame();
    return { where, options: await field.locator('option').count(), current: await field.inputValue(),
      focused: await field.evaluate(el => el === document.activeElement), sameReads: before.reads.length === (await trace()).reads.length };
  }
  async function loadAll(root) {
    await waitRows(root, 50);
    for (const count of [100, 150, 200]) {
      const button = root.locator('.load-more-action');
      const hit = await target(button);
      assert.ok(hit.inside, JSON.stringify(hit));
      await button.tap();
      await waitRows(root, count);
    }
    assert.equal(await root.locator('.load-more-action').count(), 0);
  }
  async function contentMetrics(root) {
    return root.evaluate(el => {
      const header = el.querySelector('ion-header').getBoundingClientRect().bottom;
      const rows = el.querySelectorAll('.history-row'), last = rows[rows.length - 1];
      const rect = last?.getBoundingClientRect();
      const overflow = [...el.querySelectorAll('main, section, article, .history-main > *, .query-form > label, fieldset, fieldset label, fieldset span, h1,h2, p, time, summary')]
        .filter(n => n.clientWidth && n.scrollWidth > n.clientWidth + 1);
      return { header, rows: rows.length, above: [...rows].filter(r => r.getBoundingClientRect().bottom < header).length,
        overflow: overflow.length, first: overflow[0]?.tagName + '.' + overflow[0]?.className,
        y: Math.round(rect?.y), bottom: Math.round(rect?.bottom), lastInView: rect?.bottom > header && rect?.top < innerHeight };
    });
  }
  const scrollTo = async (root, fraction) => {
    await root.locator('ion-content').evaluate(async (el, f) => {
      const host = await el.getScrollElement();
      host.scrollTop = f * (host.scrollHeight - host.clientHeight);
    }, fraction);
    await frame();
  };
  const missed = [];
  async function checkViewport(root, viewName) {
    await resize(568, 320);
    await loadAll(root);
    const before = await trace();
    await scrollTo(root, 1);
    const start = await scroll(root);
    assert.ok(Math.abs(start.max - start.top) <= 2 && (await contentMetrics(root)).lastInView);
    await resize(320, 568);
    await page.waitForTimeout(400);
    const after = await scroll(root), metrics = await contentMetrics(root);
    console.log(viewName, JSON.stringify({ horizontal: start, vertical: after, firstVisible: metrics.above + 1,
      tailVisible: metrics.lastInView, rows: metrics.rows, overflow: metrics.overflow }));
    assert.equal(metrics.rows, 200);
    assert.equal(metrics.overflow, 0);
    assert.equal(after.dx, 0);
    if (!metrics.lastInView || Math.abs(after.max - after.top) > 2) missed.push(viewName);
    // Independent reachability check even if the original position was lost.
    await scrollTo(root, 1);
    const last = root.locator('.history-row').last();
    const visible = await last.locator('.history-main span').evaluate(el => {
      const range = new Range();
      range.selectNodeContents(el);
      const box = [...range.getClientRects()].at(-1);
      const x = box.x + box.width / 2, y = box.y + box.height / 2;
      const header = el.closest('ion-content').parentElement.querySelector('ion-header').getBoundingClientRect();
      return { fullyVisible: box.top >= header.bottom && box.bottom <= innerHeight &&
        box.left >= 0 && box.right <= innerWidth && el.contains(document.elementFromPoint(x, y)),
        bytes: new TextEncoder().encode(el.textContent).length };
    });
    assert.ok(visible.fullyVisible, JSON.stringify(visible));
    if (viewName === 'storage') {
      assert.equal(visible.bytes, 256);
      assert.equal(await last.locator('.history-main span').textContent(), '👩🏽‍🔬e\u0301'.repeat(14) + '🍵');
      const disclosure = last.locator('summary');
      // Expanding a disclosure changes scrollHeight without a scroll event.
      // Re-arm from a real scroll in landscape, then leave the details open.
      await resize(568, 320);
      await scrollTo(root, .95);
      await scrollTo(root, 1);
      assert.ok((await target(disclosure)).inside);
      const pinned = await scroll(root);
      assert.ok(Math.abs(pinned.max - pinned.top) <= 2);
      const counter = await root.locator('ion-content').evaluateHandle(async el => {
        const host = await el.getScrollElement();
        let changes = 0;
        const count = () => { changes++; };
        host.addEventListener('scroll', count);
        return () => { host.removeEventListener('scroll', count); return changes; };
      });
      await disclosure.tap();
      await frame();
      assert.ok(await last.locator('details').evaluate(el => el.open));
      const expanded = await scroll(root);
      const scrollEvents = await counter.evaluate(finish => finish());
      await counter.dispose();
      assert.ok(expanded.max > pinned.max + 2 && expanded.top === pinned.top);
      assert.equal(scrollEvents, 0);
      await resize(320, 568); await frame();
      const rotated = await scroll(root);
      console.log('expanded details', JSON.stringify({ pinned, expanded, scrollEvents, rotated }));
      assert.ok(rotated.max - rotated.top > 2, 'open details invalidated the earlier tail');
      assert.ok(await last.locator('details').evaluate(el => el.open));
      // Explicitly scrolling to the end with the details still open opts in again.
      await resize(568, 320);
      await scrollTo(root, .95); await scrollTo(root, 1);
      await resize(320, 568); await frame();
      const repinned = await scroll(root);
      assert.ok(Math.abs(repinned.max - repinned.top) <= 2, 'a fresh tail should follow rotation');
      await disclosure.tap();
      await frame();
      assert.ok(await last.locator('details').evaluate(el => !el.open));
    }
    await resize(568, 320);
    await scrollTo(root, .35);
    await resize(320, 568);
    const mid = await scroll(root);
    assert.ok(mid.top > 0 && mid.max - mid.top > mid.height, 'do not pull mid-list readers to the tail');
    // A soft keyboard can flip aspect ratio without a width change.
    await scrollTo(root, 1); await resize(320, 280);
    const keyboard = await scroll(root);
    assert.ok(keyboard.max - keyboard.top > 100, 'height-only resize must not force a scroll');
    await resize(568, 320); await scrollTo(root, 1);
    // Simulate an upward scroll between resize and delayed reflow.
    await root.locator('ion-content').evaluate(async el => {
      const host = await el.getScrollElement();
      window.addEventListener('resize', () => { host.scrollTop = 300; }, { once: true });
    });
    await resize(320, 568); await frame();
    assert.ok((await scroll(root)).top < 900, 'reader scroll wins');
    await resize(320, 568, 1.5);
    assert.equal((await scroll(root)).dx, 0);
    assert.equal((await contentMetrics(root)).overflow, 0);
    assert.deepEqual(await trace(), before, 'no extra reads or writes on resize, scrolling or disclosure');
  }

  async function chooseLast(root, expected) {
    const info = await inspectPicker(root);
    assert.ok(info.where.inside && info.where.h >= 48 && info.sameReads && info.focused);
    assert.equal(info.options, 201); // 200 fields plus All
    assert.equal(info.current, '');
    const count = (await trace()).reads.length;
    await page.keyboard.press('End');
    await page.waitForFunction(n => window.mobileHistory.reads.length === n + 1, count);
    await waitRows(root, expected === 'retired' ? 1 : 50);
    const pickerState = await inspectPicker(root);
    assert.ok(pickerState.sameReads && pickerState.focused && pickerState.where.inside);
    assert.equal(pickerState.current, expected);
    assert.equal((await trace()).reads.at(-1).key, expected);
  }
  const lastKey = 'k'.repeat(61) + '199';
  console.log('Chromium', browser.version());
  await checkViewport(storage, 'storage');
  await chooseLast(storage, lastKey);
  const link = storage.locator('.trends-link');
  assert.ok((await target(link)).inside);
  await link.tap();
  await checkViewport(trends, 'trends');
  const chart = trends.locator('.chart-card').nth(1);
  const image = chart.locator('svg[role=img]');
  const title = await chart.locator('h2').textContent();
  assert.ok(title.includes('风'.repeat(80)) && title.includes('k'.repeat(61)));
  assert.equal(await image.getAttribute('aria-label'), title + '服务器接收时间趋势');
  assert.ok((await target(image)).inside);
  const before = await trace();
  await image.tap();
  const checks = trends.locator('fieldset input');
  assert.equal(await checks.count(), 199);
  const first = checks.first();
  // The end of a wrapping label must still toggle the corresponding draft only.
  const label = trends.locator('fieldset label span').first();
  await label.evaluate(el => el.scrollIntoView({ block: 'end', behavior: 'instant' }));
  await frame();
  const glyph = await label.evaluate(el => {
    const range = new Range();
    const text = el.firstChild;
    range.setStart(text, text.length - 1); range.setEnd(text, text.length);
    const box = range.getBoundingClientRect();
    const x = box.left + box.width / 2, y = box.top + box.height / 2;
    return { x, y, inside: el.contains(document.elementFromPoint(x, y)) };
  });
  assert.ok(glyph.inside);
  const checked = () => checks.evaluateAll(fields => fields.map(f => f.checked));
  const prior = await checked();
  await page.touchscreen.tap(glyph.x, glyph.y); await frame();
  assert.deepEqual(await checked(), [false, ...prior.slice(1)]);
  assert.ok(await first.evaluate(el => el === document.activeElement));
  await page.keyboard.press('Space'); await frame();
  assert.deepEqual(await checked(), prior);
  assert.ok((await target(first)).inside);
  await first.tap();
  await frame(); assert.equal(await first.isChecked(), false);
  await page.keyboard.press('Space'); await frame(); assert.equal(await first.isChecked(), true);
  await page.keyboard.press('Tab'); await page.waitForTimeout(250);
  assert.ok(await checks.nth(1).evaluate(el => {
    const box = el.getBoundingClientRect();
    return document.activeElement === el && document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2) === el;
  }), 'next checkbox receives unobstructed focus');
  assert.deepEqual(await trace(), before);
  await chooseLast(trends, 'retired');
  const back = trends.locator('.history-link');
  assert.ok((await target(back)).inside);
  await back.tap(); await waitRows(storage, 50);
  assert.equal(await picker(storage).inputValue(), lastKey);
  const returned = await scroll(storage);
  assert.equal(returned.top, 0);
  assert.deepEqual((await trace()).reads.at(-1), { view: 'storage', key: lastKey, offset: 0 });
  assert.ok((await target(link)).inside);
  await link.tap(); await waitRows(trends, 1);
  assert.equal(await picker(trends).inputValue(), 'retired');
  const result = await trace();
  assert.deepEqual(result.reads.at(-1), { view: 'trends', key: 'retired', offset: 0 });
  assert.equal((await scroll(trends)).top, 0);
  for (const view of ['storage', 'trends']) {
    assert.deepEqual(result.reads.filter(r => r.view === view && r.key === null).map(r => r.offset), [0, 50, 100, 150]);
  }
  assert.equal(result.writes, 0);
  console.log(JSON.stringify({ options: 201, reads: result.reads.length, writes: result.writes,
    storageReturnTop: returned.top, trendsReturnTop: (await scroll(trends)).top, lostTail: missed }));
  assert.deepEqual(missed, [], 'rotation lost the tail of the current query');
  assert.deepEqual(errors, []);
} finally { await browser.close(); }
