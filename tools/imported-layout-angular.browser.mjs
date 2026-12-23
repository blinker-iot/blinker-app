// Render the actual imported Blinker dashboard and its legacy widgets in Angular.
// A fresh, in-memory browser context owns all drafts. No server or www output.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import ts from 'typescript';

const root = fileURLToPath(new URL('../', import.meta.url));
const evidence = process.env.WIDGET_BROWSER_EVIDENCE;
if (evidence) assert.ok(statSync(evidence).isDirectory(), 'use an existing directory for the two optional screenshots');
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.WIDGET_BROWSER_DRIVER || 'playwright');
const sass = createRequire(require.resolve('@angular/build/package.json'))('sass');
const css = path => sass.compile(resolve(root, path), {
  logger: sass.Logger.silent, loadPaths: [resolve(root, 'node_modules')],
}).css;

// Extract literals only. Do not bootstrap the old app or execute its example actions.
function originalExample() {
  const path = resolve(root, 'src/app/device/layouter2/layouter2.ts');
  const source = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest);
  const property = source.statements.filter(ts.isClassDeclaration).flatMap(c => [...c.members])
    .find(member => ts.isPropertyDeclaration(member) && member.name.getText(source) === 'demoDashboard');
  function literal(node) {
    if (ts.isStringLiteral(node)) return node.text;
    if (ts.isNumericLiteral(node)) return Number(node.text);
    if (ts.isArrayLiteralExpression(node)) return node.elements.map(literal);
    if (ts.isObjectLiteralExpression(node)) return Object.fromEntries(node.properties.map(entry => {
      assert.ok(ts.isPropertyAssignment(entry) && (ts.isIdentifier(entry.name) || ts.isStringLiteral(entry.name)));
      return [entry.name.text, literal(entry.initializer)];
    }));
    assert.fail('Review new demoDashboard fixture data before using it');
  }
  assert.ok(property?.initializer, 'missing original demoDashboard');
  return literal(property.initializer);
}

const dashboard = originalExample();
// Optional response from the isolated Rust legacy_import_and_enrollment
// integration test. The gateway emits four allowlisted synthetic records.
const samplesPath = process.env.BLINKER_LEGACY_LAYOUT_FIXTURE;
const samples = samplesPath && JSON.parse(readFileSync(samplesPath, 'utf8'));
if (samples) {
  assert.equal(samples.length, 4);
  for (const [index, { listed, detail }] of samples.entries()) {
    assert.equal(listed.sourceId, [1, 2, 3, 51][index].toString(16).padStart(24, '0'));
    assert.equal(listed.sourceId, detail.sourceId);
    assert.equal(listed.snapshot.layout.data, undefined);
    assert.equal(listed.snapshot.displayName, 'Lamp');
    assert.equal(detail.snapshot.displayName, 'Lamp');
    assert.equal(detail.snapshot.layout.format, index === 2 ? 'none' : 'layouter');
    assert.equal(detail.snapshot.layout.data?.dashboard?.length, [5, 0, undefined, 5][index]);
    assert.equal(detail.snapshot.issues.length, index === 3 ? 1 : 0);
  }
}
const record = {
  sourceCollection: 'diy_devices', sourceId: '0123456789abcdef01234567',
  snapshot: {
    displayName: '原点灯入门示例', parameters: { private: 'fixture-only-parameter' },
    layout: { format: 'layouter', data: { version: '2.0.0', config: {}, dashboard } },
  },
};

// Exercise the actual migrated header slots with navigation replaced by an inert test stub.
const migration = 'src/app/sections/legacy-device-migration/legacy-device-migration.page';
const detail = readFileSync(resolve(root, migration + '.html'), 'utf8');
const noticeStart = detail.indexOf('@if (error && !record.previewOnly)');
const modernStart = detail.indexOf('@if (modernPending)', noticeStart);
const layoutStart = detail.indexOf('<app-imported-layout', modernStart);
const infoStart = detail.indexOf('<div originalInfo>', layoutStart);
assert.ok(noticeStart >= 0 && modernStart > noticeStart && layoutStart > modernStart && infoStart > layoutStart);
const header = (detail.slice(noticeStart, modernStart) + detail.slice(layoutStart, infoStart))
  .replace('[devicePage]="true"', '[devicePage]="model.full()" [endpoints]="model.endpoints()" '
    + '[generationActive]="model.create()" generationScope="fixture-accepted" '
    + '[controlEnabled]="model.enabled()" controlScope="fixture" (control)="model.attempts.push(\'control\')"');
assert.ok(header.includes('获取此设备授权码') && header.includes('detail-error') && header.includes('model.full()'));
const fixture = `
import '@angular/compiler';
import { HttpClient } from '@angular/common/http';
import { of } from 'rxjs';
import { bindAuthSessionScope, captureAuthSessionScope } from './src/app/core/services/auth-session-scope';
import { InterfaceGenerationService } from './src/app/sections/device/device-uic/interface-generation.service';
import { Component, ChangeDetectorRef, Renderer2, inject, signal, NO_ERRORS_SCHEMA } from '@angular/core';
import { bootstrapApplication } from '@angular/platform-browser';
import { Subject } from 'rxjs';
import { DataService } from './src/app/core/services/data.service';
import { canStartLegacyCanvas } from './src/app/core/model/legacy-import.model';
import { NativeService } from './src/app/core/services/native.service';
import { LayouterService } from './src/app/device/layouter.service';
import { ImportedLayoutComponent } from './src/app/device/imported-layout/imported-layout';
import { readOriginalDocument } from './src/app/device/imported-layout/imported-document';
import { restoreOriginalDraft } from './src/app/device/imported-layout/original-draft';
import { WidgetButtonComponent } from './src/app/device/layouter2/widgets/widget-button/widget-button';
import { WidgetNumberComponent } from './src/app/device/layouter2/widgets/widget-number/widget-number';
import { WidgetRangeComponent } from './src/app/device/layouter2/widgets/widget-range/widget-range';
import { WidgetInputComponent } from './src/app/device/layouter2/widgets/widget-input/widget-input';
import { BRangeComponent } from './src/app/core/components/b-range/b-range';

// Only constructor metadata missing from this JIT build. The actual templates,
// inputs, service boundaries, drag handlers and persistence run unchanged.
for (const [component, deps] of [
  [WidgetButtonComponent, [Renderer2, NativeService, LayouterService]],
  [WidgetNumberComponent, [ChangeDetectorRef]],
  [WidgetRangeComponent, [LayouterService]],
  [WidgetInputComponent, [LayouterService]],
  [BRangeComponent, [Renderer2]],
]) {
  Object.defineProperty(component, 'ɵfac', { value: () => new component(...deps.map(dep => inject(dep))) });
}
const data = { auth: { uuid: 'fixture-owner', accessToken: 'fixture' }, sessionEpoch: 2, authDataChanged: new Subject() };
const attempts = [];
const fixture = window.layoutFixture = {
  record: signal(window.initialRecord), endpoints: signal([]), enabled: signal(false), attempts, full: signal(false),
  create: signal(false), proposal: false, generations: 0, failKeyNavigation: false,
  restore(raw) {
    return restoreOriginalDraft(raw, readOriginalDocument(this.record().snapshot.layout));
  },
  signedIn() {
    data.isAuthCommitted = true;
    data.user = { id: data.auth.uuid, subscriptionPlan: { status: 'active', name: 'pro' } };
    bindAuthSessionScope(data.auth, captureAuthSessionScope(), () => true);
  },
  changeOwner(uuid) {
    data.auth = { uuid, accessToken: 'fixture' };
    data.sessionEpoch++;
    data.authDataChanged.next();
  },
};
@Component({
  standalone: true, selector: 'fixture-root', imports: [ImportedLayoutComponent],
  schemas: [NO_ERRORS_SCHEMA],
  styles: [${JSON.stringify(css(migration + '.scss'))}],
  template: '@let record = model.record(); ' + ${JSON.stringify(header)} + '</app-imported-layout>',
})
class Fixture {
  model = fixture;
  canStartCanvas = canStartLegacyCanvas;
  error = '';
  canGetAuthorizationCode(record) { return !record.logicalDeviceId && !record.previewOnly && !record.snapshot.disabled; }
  getAuthorizationCode() {
    if (fixture.failKeyNavigation) this.error = '暂时无法打开授权码页面，请重试';
    else attempts.push('unexpected navigation');
  }
}
bootstrapApplication(Fixture, { providers: [
  { provide: InterfaceGenerationService, useValue: { generate: async (prompt, source) => {
    if (!fixture.proposal) throw Error('unexpected model request ' + attempts.push('unrequested'));
    fixture.generations++;
    return { tiles: [...source].reverse().map((t,i) => ({...t, title: i === 0 ? '留言' : t.title})) };
  } } },
  { provide: HttpClient, useValue: { get: () => of({ status: 200, data: {
    available_micros: 5000000, balance_micros: 5000000, reserved_micros: 0,
  } }) } },
  { provide: DataService, useValue: data },
  { provide: LayouterService, useValue: { send: () => attempts.push('legacy command') } },
  { provide: NativeService, useValue: { vibrate: () => attempts.push('native action') } },
]}).catch(error => { throw error; });
`;

const bundle = await build({
  absWorkingDir: root, bundle: true, write: false, platform: 'browser', format: 'iife',
  target: 'chrome120', tsconfig: 'tsconfig.app.json', logLevel: 'silent',
  stdin: { contents: fixture, loader: 'ts', resolveDir: root },
  plugins: [{ name: 'angular-resources', setup(builder) {
    builder.onLoad({ filter: /[\\/]src[\\/].*\.ts$/ }, ({ path }) => {
      if (path.includes('node_modules')) return;
      const local = file => resolve(dirname(path), file);
      const contents = readFileSync(path, 'utf8')
        .replace(/templateUrl:\s*['"](.+?)['"]/g, (_, name) => 'template:' + JSON.stringify(readFileSync(local(name), 'utf8')))
        .replace(/styleUrls:\s*\[\s*['"](.+?)['"]\s*\]/g, (_, name) => 'styles:[' + JSON.stringify(css(local(name))) + ']')
        .replace(/styleUrl:\s*['"](.+?)['"]/g, (_, name) => 'styles:[' + JSON.stringify(css(local(name))) + ']');
      return { loader: 'ts', contents };
    });
  } }],
});
const globalStyles = ['src/theme/variables.scss', 'src/global.scss'].map(css).join('\n');
const browser = await chromium.launch({
  headless: true, args: ['--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND'],
  ...(process.env.WIDGET_BROWSER_EXECUTABLE ? { executablePath: process.env.WIDGET_BROWSER_EXECUTABLE } : {}),
});
try {
  const context = await browser.newContext({ serviceWorkers: 'block', reducedMotion: 'reduce', deviceScaleFactor: evidence ? 3 : 1 });
  const failures = [];
  const origin = 'http://127.0.0.1/';
  const icons = resolve(root, 'public/fontawesome6');
  const fontPaths = new Map(readdirSync(resolve(icons, 'webfonts')).filter(name => name.endsWith('.woff2'))
    .map(name => [origin + 'fontawesome6/webfonts/' + name, resolve(icons, 'webfonts', name)]));
  await context.route('**/*', route => {
    const request = route.request();
    if (request.isNavigationRequest() && request.url() === origin) {
      return route.fulfill({ contentType: 'text/html', body: '<!doctype html><html lang="zh"><head>'
        + '<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'
        + '<meta http-equiv="Content-Security-Policy" content="connect-src \'none\'; object-src \'none\'; frame-src \'none\'">'
        + '<link rel="stylesheet" href="fontawesome6/css/all.min.css"></head><body><fixture-root></fixture-root></body></html>' });
    }
    if (request.url() === origin + 'fontawesome6/css/all.min.css') {
      return route.fulfill({ contentType: 'text/css', path: resolve(icons, 'css/all.min.css') });
    }
  if (request.url() === origin + 'assets/ownfonts/original-layouter.woff2') {
    return route.fulfill({ contentType: 'font/woff2', path: resolve(root, 'public/assets/ownfonts/original-layouter.woff2') });
  }
  const localPath = request.url().slice(origin.length);
  if (request.url().startsWith(origin) && /^assets\/img\/(?:headerbg|bg\/(?:thumbnail\/)?(?:f?[0-5]|99))\.jpg$/.test(localPath)) {
    return route.fulfill({ contentType: 'image/jpeg', path: resolve(root, 'public', localPath) });
  }
    if (fontPaths.has(request.url())) {
      return route.fulfill({ contentType: 'font/woff2', path: fontPaths.get(request.url()) });
    }
    if (!['image', 'font'].includes(request.resourceType())) failures.push('unexpected ' + request.resourceType());
    return route.abort();
  });
  const page = await context.newPage();
  page.setDefaultTimeout(6000);
  page.on('pageerror', error => failures.push(error.message));
  page.on('console', message => {
    if (message.type() === 'error' && !message.text().startsWith('Failed to load resource')) {
      failures.push(message.text().slice(0, 280));
    }
  });
  await page.addInitScript(initial => { window.initialRecord = initial; }, record);

  const layout = page.locator('app-imported-layout');
  const tile = key => layout.locator('gridster-item[data-key="' + key + '"]');
  const text = tile('tex-272').locator('widget-text .title');
  const openEditor = async () => {
    await layout.locator('.edit-layout').click();
    await layout.locator('.original.is-editing .save-layout').waitFor();
  };
  const cancelEditor = async () => {
    await layout.locator('.cancel-layout').click();
    await layout.locator('.original:not(.is-editing)').waitFor({ state: 'attached' });
  };
  const title = layout.locator('input[name="title"]').first();
  const savedTitle = '客厅设备';
  async function capture(state) {
    if (!evidence) return;
    await page.mouse.move(1, 1);
    await page.evaluate(async () => { await document.fonts.ready; });
    await page.screenshot({ path: resolve(evidence, 'app30-original-' + state + '.png'), animations: 'disabled' });
    await page.screenshot({ path: resolve(evidence, 'compact-' + state + '.png'), animations: 'disabled', scale: 'css' });
  }
  async function quiet() {
    assert.deepEqual(await page.evaluate(() => window.layoutFixture.attempts), [], 'display must never issue a command');
    assert.deepEqual(failures, []);
  }
  async function mount(reload = false) {
    if (reload) await page.reload(); else await page.goto(origin);
    // The device sheet normally provides the scrolling viewport.
    await page.addStyleTag({ content: globalStyles + '\nfixture-root { display:block; box-sizing:border-box; height:100vh; overflow:auto; padding:16px; }' });
    await page.addScriptTag({ content: bundle.outputFiles[0].text });
    await text.waitFor().catch(error => { assert.deepEqual(failures, []); throw error; });
    await quiet();
  }
  async function atSize(width, height, moved) {
    await page.setViewportSize({ width, height });
    await page.waitForFunction(({ width, moved }) => {
      const grid = document.querySelector('gridster')?.getBoundingClientRect();
      const item = document.querySelector('gridster-item[data-key="tex-272"]')?.getBoundingClientRect();
      if (!grid || !item || Math.abs(grid.width - (width - 32)) > 2) return false;
      const expected = moved ? grid.right - item.width : grid.left;
      return Math.abs(expected - item.left) < 3 && Math.abs(item.width * 2 + 6 - grid.width) < 4
        && [...document.querySelectorAll('gridster-item')].every(el => !el.getAnimations().length);
    }, { width, moved }).catch(async error => {
      console.log('grid did not settle', width, moved, failures, await layout.evaluate(el =>
        [...el.querySelectorAll('gridster,gridster-item,.properties')].map(item => {
          const { x, y, width, height } = item.getBoundingClientRect();
          return [item.dataset.key || item.className, x, y, width, height, item.scrollLeft, item.getAnimations().length];
        })));
      throw error;
    });
    const info = await layout.evaluate(el => {
      const cells = Array.from(el.querySelectorAll('gridster-item'), item => {
        const { x, y, width, height } = item.getBoundingClientRect();
        return { key: item.dataset.key, x, y, width, height };
      });
      return { cells, overflow: el.scrollWidth - el.clientWidth, left: el.querySelector('gridster').scrollLeft };
    });
    assert.ok(info.overflow <= 1, 'dashboard overflows by ' + info.overflow + 'px at ' + width);
    assert.equal(info.left, 0, 'drag must not pan or clip the first column');
    assert.equal(info.cells.length, dashboard.length);
    for (const cell of info.cells) {
      assert.ok(cell.x >= 0 && cell.x + cell.width <= width + 1 && cell.height > 0, cell.key + ' visible');
    }
    const box = key => info.cells.find(item => item.key === key);
    assert.ok(box('num-abc').y > box('tex-272').y && box('debug').y > box('num-abc').y);
    assert.ok(box('btn-123').x > box('num-abc').x && box('btn-abc').x > box('btn-123').x);
    console.log('dashboard', width, height, moved ? 'edited' : 'original', info.cells.map(c => c.key));
  }

  await page.setViewportSize({ width: 320, height: 620 });
  await mount();
  assert.equal(await text.innerText(), 'blinker入门示例');
  assert.equal(await layout.locator('widget-button').count(), 2);
  assert.equal(await tile('num-abc').locator('widget-number .value').innerText(), '—');
  assert.equal(await tile('debug').locator('.monitor .header').innerText(), 'Monitor');
  assert.equal(await tile('debug').locator('fieldset:disabled').count(), 1);
  assert.equal(await tile('debug').locator('.monitor button, .monitor input').count(), 0);
  assert.equal((await tile('debug').locator('.monitor .display').innerText()).trim(), '暂无调试数据');
  await atSize(320, 620, false);
  await capture('view');
  await atSize(390, 844, false);
  await atSize(320, 620, false);
  const face = tile('btn-abc').locator('button.face');
  assert.ok(await face.isDisabled(), 'missing V2 fields must not enable a button');
  await face.dispatchEvent('click');
  await quiet();

  // Move the original 4-column title across the empty half of the first row.
  await openEditor();
  const handle = tile('tex-272').locator('.original-handle');
  await handle.waitFor();
  await atSize(320, 620, false);
  const start = await handle.boundingBox();
  const grid = await layout.locator('gridster').boundingBox();
  const x = start.x + start.width / 2, y = start.y + start.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + (grid.width + 6) / 2, y, { steps: 18 });
  const dragged = await tile('tex-272').boundingBox();
  assert.ok(dragged.x > x, 'real pointer movement should move the title across the grid');
  // Hold briefly at the right-hand edge so Gridster has time to auto-scroll.
  await page.waitForTimeout(100);
  await page.mouse.up();
  // Let Angular process release and the browser's click before any new tap.
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.ok(!await title.isVisible(), 'releasing a drag must not open the edit form');
  await atSize(320, 620, true);
  await capture('edit');
  await handle.click();
  await layout.locator('.properties .apply-widget').waitFor().catch(err => { console.log(failures);throw err; });
  await capture('text-settings');
  assert.equal(await title.inputValue(), 'blinker入门示例');
  // Rotation must keep the selected widget and the unsaved field. A control
  // can be attached to the page but covered by the editor header or a tile.
  const reachable = async target => {
    await target.scrollIntoViewIfNeeded();
    assert.ok(await target.evaluate(el => {
      const b = el.getBoundingClientRect();
      return b.left >= 0 && b.top >= 0 && b.right <= innerWidth && b.bottom <= innerHeight
        && el.contains(document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2));
    }), 'editor control must be visible and hit-testable');
  };
  await title.fill('横屏未保存标题');
  for (const [width, height] of [[568, 320], [320, 620]]) {
    await atSize(width, height, true);
    await reachable(title);
    assert.equal(await title.inputValue(), '横屏未保存标题');
    await reachable(layout.locator('.properties header .back'));
    await reachable(layout.locator('.properties header .apply-widget'));
    assert.equal(await page.evaluate(() => localStorage.length), 0);
    await quiet();
  }
  await layout.locator('details summary').click();
  assert.equal(await layout.getByLabel('左侧空列').inputValue(), '4');
  assert.equal(await layout.locator('input[name="key"]').inputValue(), 'tex-272');
  await title.fill(savedTitle);
  await layout.locator('.apply-widget').click();
  // The old tile is still visible while Angular applies the edited draft.
  // Wait for this tile's update rather than its pre-existing visibility.
  await text.filter({ hasText: savedTitle }).waitFor({ timeout: 2500 });
  assert.equal(await text.innerText(), savedTitle);
  assert.equal(await page.evaluate(() => localStorage.length), 0, 'applying only edits a draft');
  await layout.locator('.save-layout').click();
  await layout.getByText('已保存到本机', { exact: true }).waitFor();
  const snapshot = () => page.evaluate(() => Object.entries(localStorage));
  const saved = await snapshot();
  assert.equal(saved.length, 1);
  assert.ok(saved[0][0].startsWith('blinker:original-layout:'));
  assert.ok(!saved[0][1].includes('fixture-only-parameter'));
  assert.deepEqual(await page.evaluate(() => window.initialRecord), record);
  await quiet();
  await mount(true);
  assert.equal(await text.innerText(), savedTitle);
  await atSize(390, 844, true);

  // A stale editor cannot save under either identity after an account change.
  await openEditor();
  await layout.locator('.restore').click();
  await layout.getByText('blinker入门示例', { exact: true }).waitFor();
  assert.equal(await text.innerText(), 'blinker入门示例');
  await page.evaluate(() => window.layoutFixture.changeOwner('fixture-other'));
  await layout.locator('.save-layout').click();
  await layout.getByText(/账号尚未就绪/).waitFor();
  assert.deepEqual(await snapshot(), saved);
  await cancelEditor();
  await page.evaluate(() => window.layoutFixture.record.set(structuredClone(window.initialRecord)));
  await page.waitForFunction(() => document.querySelector('widget-text .title')?.textContent === 'blinker入门示例');
  await atSize(320, 620, false);

  // Repeated display keys retain their positions. Neither an ambiguous V2
  // binding nor a same-key property of the wrong kind can actuate a button.
  await page.evaluate(() => {
    const model = window.layoutFixture;
    const next = structuredClone(window.initialRecord);
    next.logicalDeviceId = 'device_01234567-89ab-cdef-0123-456789abcdef';
    next.snapshot.layout.data.dashboard.push({ type: 'tex', key: 'tex-272', t0: '第二条文字',
      x: 4, y: 0, cols: 4, rows: 1, lstyle: 1 });
    const duplicate = { key: 'btn-abc', role: 'action', valueType: 'null', writable: true, manifestKind: 1, manifestType: 0 };
    model.endpoints.set([{ ...duplicate, id: 1 }, { ...duplicate, id: 2 },
      { ...duplicate, id: 3, key: 'btn-123', role: 'property', valueType: 'boolean', readable: true, value: true },
      { key: 'num-abc', id: 4, role: 'property', valueType: 'number', readable: true, value: 0 }]);
    model.enabled.set(true);
    model.record.set(next);
  });
  await layout.getByText('第二条文字', { exact: true }).waitFor();
  assert.deepEqual(await text.allTextContents(), ['blinker入门示例', '第二条文字']);
  assert.equal(await tile('num-abc').locator('widget-number .value').innerText(), '0');
  for (const key of ['btn-abc', 'btn-123']) {
    const button = tile(key).locator('button.face');
    assert.ok(await button.isDisabled(), key + ' rejects ambiguous or incompatible fields');
    await button.dispatchEvent('click');
  }
  assert.deepEqual(await snapshot(), saved);
  await quiet();
  if (samples) {
    const show = value => page.evaluate(next => window.layoutFixture.record.set(next), value);
    const count = async n => page.waitForFunction(size =>
      document.querySelectorAll('app-imported-layout gridster-item').length === size, n);
    const [original, blank, absent, noted] = samples;
    await show(original.detail);
    await count(5);
    assert.equal(await text.innerText(), 'blinker入门示例');
    await atSize(320, 620, false);
    await show(blank.detail);
    await count(0);
    await layout.getByText('这里还没有组件。', { exact: true }).waitFor();
    await openEditor();
    await layout.locator('nav button').first().click();
    await layout.locator('.apply-widget').click();
    await count(1);
    await cancelEditor();
    await count(0);
    await show(absent.detail);
    await layout.getByText(/没有可显示的旧版布局/).waitFor();
    assert.equal(await layout.locator('.edit-layout').count(), 0);
    await show(noted.detail);
    await count(5);
    await atSize(390, 844, false);
    assert.equal(await text.innerText(), 'blinker入门示例');
    assert.ok(!/字段不兼容|重新验证/.test(await layout.innerText()));
    await openEditor();
    await cancelEditor();
    await show({ ...noted.detail, previewOnly: true });
    await page.waitForFunction(() => !document.querySelector('.edit-layout'));
    await count(5);
    assert.ok(await tile('btn-abc').locator('button.face').isDisabled());
    await quiet();
    console.log('PASS: Rust list and detail, original, blank, absent, linked with optional note, offline view');
  }
  // Reconstruct the old eight-column greenhouse example using only local sample values.
  const greenhouse = [
    ...['传感VCC','传感GND','泵1','泵2','泵3','泵4','进水电磁阀','蜂鸣器'].map((t0, i) =>
      ({ type: 'btn', key: 'sw'+i, x: i%4*2, y: Math.floor(i/4)*2, cols: 2, rows: 2, t0, lstyle: 1, mode: 1, bg: 0 })),
    ...['补光','风扇','舵机'].map((t0, i) => ({ type: 'ran', key: 'fan'+i, t0, min: 0, max: 100,
      val: [0,23,27][i], clr: '#00aa00', x: 0, y: i+4, cols: 8, rows: 1, lstyle: 3, bg: 0 })),
    ...[
      ['工作模式','手动','内部温度','15℃'],['电池电压','3.7v','内部湿度','53%'],
      ['开柜报警','无','外部温度','18℃'],['二氧化碳','400ppm','外部湿度','26%'],
      ['TVOC','0ppm','土壤湿度1','100%'],['CH2O','0ppm','土壤湿度2','0%'],
      ['土壤温度','20℃','土壤湿度3','0%'],['光照度','187lux','土壤湿度4','0%'],
    ].flatMap((line, i) => line.map((t0,j) => ({ type: 'tex', key: 'label'+i+j, t0, size: 14,
      clr: '#000000', x: j*2, y: i+7, cols: 2, rows: 1 }))),
    { type:'btn', key:'', mode:0, x:4, y:15, cols:2, rows:2, lstyle:0 },
    { type:'deb', key:'debug', x:0, y:17, cols:8, rows:4, lstyle:0 },
    { type:'btn', key:'refresh', ico:'fad fa-sync', clr:'#959595', t0:'刷新', mode:0, x:6, y:15, cols:2, rows:2, lstyle:0, bg:0 },
  ];
  await page.evaluate(input => {
    const root = document.querySelector('fixture-root');
    root.style.padding = '0';
    root.style.setProperty('--ion-safe-area-top','30px');
    root.scrollTop = 0;
    window.layoutFixture.full.set(true);
    window.layoutFixture.record.set(input);
  }, { ...record, sourceId:'0123456789abcdef01234568', snapshot:{ displayName:'盆栽养护',
    layout:{format:'layouter', data:{config:{ headerStyle:'dark', background:{img:'assets/img/bg/4.jpg',isFull:false} },dashboard:greenhouse}}}});
  await layout.locator('.get-key').waitFor();
  await layout.locator('.device-bg img').evaluate(img => img.decode());
  for (const width of [360,320,390]) {
    await page.setViewportSize({width,height:800});
    await page.waitForFunction(width => Math.abs(document.querySelector('gridster').offsetWidth -
      (width <= 340 ? width * .9 : width-36)) < 2, width);
    await page.evaluate(async () => { await document.fonts.ready; });
    await page.waitForTimeout(510);
    const info = await layout.evaluate(host => {
      const cells = Array.from(host.querySelectorAll('gridster-item'));
      const labels = Array.from(host.querySelectorAll('.transparent widget-text .title'));
      const first = cells[0].getBoundingClientRect();
      return { x:first.x, y:first.y, size:first.width, count:cells.length, labels:labels.length,
        truncated:labels.filter(el=>el.scrollWidth>el.clientWidth+1).map(el=>el.textContent),
        status:host.querySelector('.get-key').innerText, bg:host.querySelector('.device-bg img').height,
        active:host.querySelectorAll('button.face:not(:disabled),input[type="range"]:not(:disabled)').length,
        shadow:getComputedStyle(host.querySelector('.transparent')).boxShadow,
        box:getComputedStyle(host.querySelector('.device-box')).backgroundColor,
        spacer:getComputedStyle(host.querySelector('gridster-item.spacer')).visibility,
        hidden:host.innerText.includes('旧版界面') || host.innerText.includes('资料已同步') };
    });
    console.log('greenhouse', width, info);
    if (width === 360) await capture('greenhouse');
    assert.equal(info.status, '获取此设备授权码');
    assert.equal(info.count,46);
    assert.equal(info.spacer,'hidden');
    assert.equal(info.labels,32);
    assert.deepEqual(info.truncated,[]);
    assert.equal(info.active,0);
    assert.equal(info.shadow,'none');
    assert.equal(info.box,'rgba(0, 0, 0, 0)');
    assert.equal(info.hidden,false);
    const inset = width <= 340 ? width * .05 : 18;
    assert.ok(Math.abs(info.x-inset)<=1 && Math.abs(info.y-(width <= 340 ? 76 : 82))<=1);
    assert.ok(Math.abs(info.size - ((width-inset*2+5)/4 - 5)) < 2 && Math.abs(info.bg-info.y-info.size+5)<2);
    if (width === 320) {
      await page.setViewportSize({ width, height: 620 });
      await page.evaluate(() => { window.layoutFixture.failKeyNavigation = true; });
      const notice = page.locator('.detail-error');
      const dismiss = notice.getByRole('button', { name: '关闭授权码提示' });
      await layout.locator('.get-key').click();
      await dismiss.waitFor();
      assert.match(await notice.getByRole('alert').innerText(), /无法打开授权码页面/);
      const close = await dismiss.boundingBox();
      assert.ok(close.y >= 30 && close.width >= 44 && close.height >= 44 && close.x + close.width <= width);
      await dismiss.click();
      await notice.waitFor({ state: 'detached' });
      await layout.locator('.get-key').click();
      await dismiss.waitFor();
      await layout.locator('.more').click();
      const menu = await layout.locator('.edit-layout').boundingBox();
      const banner = await notice.boundingBox();
      assert.ok(banner.y + banner.height <= menu.y, 'the error must not cover the device menu');
      await openEditor();
      await notice.waitFor({ state: 'detached' });
      assert.ok((await layout.locator('.cancel-layout').boundingBox()).y >= 30, 'restore the editor safe area');
      await cancelEditor();
      await page.evaluate(() => { window.layoutFixture.failKeyNavigation = false; });
      const setDisabled = disabled => page.evaluate(value => {
        const model = window.layoutFixture, current = model.record();
        model.record.set({ ...current, snapshot: { ...current.snapshot, disabled: value } });
      }, disabled);
      await setDisabled(true);
      await layout.locator('.original-state').getByText('（已禁用）').waitFor();
      await layout.locator('.more').click();
      await layout.getByRole('button', { name: '设备资料', exact: true }).waitFor();
      assert.equal(await layout.locator('.edit-layout, .get-key, .header-action').count(), 0);
      await setDisabled(false);
      await layout.locator('.get-key').waitFor();
      await quiet();
    }
  }
  await layout.locator('.more').click();
  await openEditor();
  const wholeBoard = async () => {
    await page.evaluate(() => document.querySelector('fixture-root').scrollTop = 0);
    await page.evaluate(() => document.fonts.ready);
    await page.waitForFunction(() => {
      const items = [...document.querySelectorAll('app-original-board gridster-item')];
      return items.length > 0 && items.every(el => el.clientWidth > 0 && !el.getAnimations().length);
    });
    const board = layout.locator('app-original-board');
    await board.evaluate(async host => {
      await Promise.all([...document.images].map(image => image.decode().catch(() => {})));
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      await Promise.allSettled(host.getAnimations({ subtree: true }).filter(a => a.effect.getTiming().iterations !== Infinity).map(a => a.finished));
    });
    const frame = await board.boundingBox();
    const cells = await board.locator('gridster-item').evaluateAll(items => items.map(item => {
      const {x, y, width, height} = item.getBoundingClientRect();
      return [item.dataset.key, x, y, width, height, getComputedStyle(item).backgroundColor];
    }));
    const clip = { ...frame, height: Math.min(frame.height, page.viewportSize().height - frame.y - 90) };
    return { cells, pixels: await page.screenshot({ clip, animations: 'disabled', scale: 'css' }) };
  };
  const compareBoard = async (expected, name) => {
    const next = await wholeBoard();
    assert.deepEqual(next.cells, expected.cells, name + ' coordinates');
    const diff = await page.evaluate(async images => {
      const pixels = await Promise.all(images.map(async image => {
        const bitmap = await createImageBitmap(new Blob([Uint8Array.from(atob(image), c => c.charCodeAt(0))], {type:'image/png'}));
        const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
        const c = canvas.getContext('2d');
        c.drawImage(bitmap, 0, 0);
        return c.getImageData(0, 0, bitmap.width, bitmap.height);
      }));
      const [a,b] = pixels;
      let count = 0, max = 0, x0=a.width, y0=a.height, x1=0, y1=0;
      if (a.width !== b.width || a.height !== b.height) throw Error('viewport changed');
      for (let i=0;i<a.data.length;i+=4) {
        const delta=Math.max(...[0,1,2,3].map(k=>Math.abs(a.data[i+k]-b.data[i+k])));
        if (delta === 0) continue;
        const x=i/4%a.width, y=Math.floor(i/4/a.width);
        count++; max=Math.max(max,delta);
        x0=Math.min(x0,x);x1=Math.max(x1,x);y0=Math.min(y0,y);y1=Math.max(y1,y);
      }
      return {count,max,x0,y0,x1,y1};
    }, [expected.pixels.toString('base64'), next.pixels.toString('base64')]);
    console.log('pixels', name, JSON.stringify(diff));
    // CSS-size captures average the three physical pixels per axis. Allow
    // single-channel rounding at isolated edges of the background only.
    if (name === 'key overlay off') assert.ok(diff.count <= 10 && diff.max <= 1, name);
    else assert.equal(diff.count, 0, name + ' should render the same component pixels');
    console.log('same board', name, next.cells.length);
  };
  const greenhouseEdit = await wholeBoard();
  await capture('greenhouse-edit');
  await layout.locator('.toggle-keys').click();
  await layout.locator('.original-handle .key').first().waitFor();
  await layout.locator('.toggle-keys').click();
  await layout.locator('.original-handle .key').first().waitFor({ state: 'detached' });
  await compareBoard(greenhouseEdit, 'key overlay off');
  await layout.locator('.edit-background').click();
  const picker = layout.locator('app-original-background-picker');
  // Angular reuses the same <img> for preview and cancel. Wait for the new
  // binding and decoded image, not just the already-visible old element.
  await picker.getByLabel('全屏背景 2', {exact:true}).click();
  await layout.locator('.device-bg.full img[src="assets/img/bg/f2.jpg"]').evaluate(img => img.decode());
  assert.equal(await layout.locator('.device-bg img').getAttribute('src'), 'assets/img/bg/f2.jpg');
  await picker.getByText('取消', {exact:true}).click();
  await picker.waitFor({ state: 'detached' });
  await layout.locator('.device-bg:not(.full) img[src="assets/img/bg/4.jpg"]').evaluate(img => img.decode());
  assert.equal(await layout.locator('.device-bg img').getAttribute('src'), 'assets/img/bg/4.jpg');
  await layout.locator('gridster-item .original-handle').first().click();
  await layout.locator('.choose-style').first().waitFor();
  await capture('button-settings');
  const properties = layout.locator('.properties');
  const closeProperties = async () => {
    await properties.locator('.back').click();
    await properties.waitFor({ state: 'detached' });
  };
  assert.equal(await properties.locator('.choose-style').count(), 5);
  await properties.locator('.choose-style').first().click();
  await properties.locator('.colors button[aria-label="#EA0909"]').first().click();
  await title.fill('预览测试');
  await properties.locator('.sample').first().getByText('预览测试').first().waitFor();
  await closeProperties();
  assert.ok((await tile('sw0').innerText()).includes('传感VCC'));
  await tile('fan1').locator('.original-handle').click();
  await properties.locator('.choose-style').first().waitFor();
  assert.equal(await properties.locator('.choose-style').count(), 6);
  await page.waitForFunction(() => {
    const frame = document.querySelector('.properties .scrollHeight')?.getBoundingClientRect();
    const selected = document.querySelector('.properties .choose-style[aria-pressed="true"]')?.getBoundingClientRect();
    return frame && selected && selected.left >= frame.left - 1 && selected.right <= frame.right + 1;
  });
  await capture('slider-settings');
  await closeProperties();
  await cancelEditor();
  await compareBoard(greenhouseEdit, 'greenhouse view vs edit');
  await quiet();
  // Gridster consumes touchstart/end on the handle. A mouse click or
  // dispatchEvent('click') would miss the WebView path without a synthetic click.
  const beforeTouch = { viewport: page.viewportSize(), storage: await snapshot() };
  await page.setViewportSize({width:320, height:685});
  // The first free 4x4 slot in the greenhouse is below a compact phone's fold.
  // Check where the app puts it before Playwright has any chance to scroll.
  // Reproduce a WebView that misses an intersection after a scripted jump.
  await page.evaluate(() => {
    window.savedObserver = window.IntersectionObserver;
    window.IntersectionObserver = class extends window.savedObserver {
      observe(target) {
        if (!target.classList.contains('edit-start')) super.observe(target);
      }
    };
  });
  await layout.locator('.more').click();
  await openEditor();
  await wholeBoard();
  await tile('sw0').locator('.original-handle').click();
  await properties.locator('.choose-style').nth(2).click();
  await properties.locator('.apply-widget').click();
  await properties.locator('.relocate').click();
  await properties.waitFor({state:'detached'});
  await page.waitForFunction(() => {
    const item = document.querySelector('gridster-item[data-key="sw0"]');
    return item?.clientHeight > 100 && !item.getAnimations().length;
  });
  const revealed = await tile('sw0').evaluate(el => {
    const r = el.getBoundingClientRect();
    const top = document.querySelector('.original-header').getBoundingClientRect();
    const bottom = document.querySelector('nav[aria-label="添加旧版组件"]').getBoundingClientRect();
    return { start: Math.round(r.top), end: Math.round(r.bottom), header: top.bottom, toolbar: bottom.top,
      cancel: document.querySelector('button.cancel-layout').getBoundingClientRect().top };
  });
  console.log('relocated greenhouse control', revealed);
  assert.ok(revealed.cancel >= 0 && revealed.start >= revealed.header && revealed.end <= revealed.toolbar);
  await page.waitForFunction(() => {
    const bar = getComputedStyle(document.querySelector('.edit-header'));
    return bar.backgroundColor === 'rgb(245, 245, 245)' && bar.color === 'rgb(85, 85, 85)';
  });
  await page.evaluate(() => {
    window.IntersectionObserver = window.savedObserver;
    delete window.savedObserver;
  });
  await capture('revealed');
  // Opening the picker from a pinned toolbar must reveal the picture and
  // its title even if the WebView missed the scripted scroll notification.
  await layout.locator('.edit-background').click();
  await picker.getByLabel('顶部背景 2', {exact:true}).click();
  await layout.locator('.device-bg img[src="assets/img/bg/2.jpg"]').evaluate(img => img.decode());
  const headerPreview = await layout.evaluate(host => {
    const photo = host.querySelector('.device-bg img').getBoundingClientRect();
    const bar = host.querySelector('.edit-header');
    return { top: photo.top, bottom: photo.bottom, header: bar.getBoundingClientRect().bottom,
      popup: host.querySelector('.popup').getBoundingClientRect().top, color: getComputedStyle(bar).color };
  });
  assert.ok(headerPreview.top >= -1 && headerPreview.bottom > headerPreview.header &&
    headerPreview.popup > headerPreview.header, 'header picture should be visible above the picker: ' + JSON.stringify(headerPreview));
  assert.equal(headerPreview.color, 'rgb(255, 255, 255)', 'preview the selected title style, not the pinned toolbar');
  await picker.getByText('取消', {exact:true}).click();
  await picker.waitFor({ state: 'detached' });
  assert.equal(await layout.locator('.device-bg img').getAttribute('src'), 'assets/img/bg/4.jpg');
  await cancelEditor();
  await page.waitForFunction(() => document.querySelector('gridster-item[data-key="sw0"]').getBoundingClientRect().top > 0);
  assert.deepEqual(await snapshot(), beforeTouch.storage);
  await layout.locator('.more').click();
  await openEditor();
  await wholeBoard();
  const touch = await context.newCDPSession(page);
  try {
    await touch.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
    const point = async key => {
      const handle = tile(key).locator('.original-handle');
      await handle.waitFor();
      return handle.evaluate(el => {
        const b = el.getBoundingClientRect();
        const x = Math.round(b.x + b.width / 2), y = Math.round(b.y + b.height / 2);
        if (!el.contains(document.elementFromPoint(x, y))) throw Error('touch target obscured');
        return { x, y };
      });
    };
    const gesture = async (key, destination) => {
      const from = await point(key);
      const to = destination && await point(destination);
      await page.evaluate(() => {
        const events = [], controller = new AbortController();
        for (const type of ['pointerdown', 'touchstart', 'pointerup', 'touchend', 'click']) {
          document.addEventListener(type, event => events.push(event),
            { capture: true, passive: true, signal: controller.signal });
        }
        window.finishGesture = () => {
          controller.abort();
          return events.map(e => [e.type, e.isTrusted, e.defaultPrevented, e.pointerType]);
        };
      });
      const send = (type, coords) => touch.send('Input.dispatchTouchEvent', {
        type, touchPoints: coords ? [{ ...coords, id: 1 }] : [],
      });
      await send('touchStart', from);
      if (to) {
        for (let i = 1; i <= 14; ++i) await send('touchMove', {
          x: from.x + (to.x-from.x)*i/14, y: from.y + (to.y-from.y)*i/14,
        });
      }
      await send('touchEnd');
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      const events = await page.evaluate(() => window.finishGesture());
      console.log('touch', key, destination || 'tap', events);
      assert.deepEqual(events.map(e => e[0]), ['pointerdown','touchstart','pointerup','touchend']);
      assert.ok(events.every(e => e[1]), 'Chromium must produce trusted events');
      assert.equal(events[0][3], 'touch');
      assert.ok(events[1][2] || events[3][2], 'Gridster should consume the touch without a click');
      return { from, to };
    };
    for (const [key, styles] of [['sw0', 5], ['fan1', 6]]) {
      await gesture(key);
      await properties.locator('.apply-widget').waitFor({ timeout: 2000 });
      assert.equal(await properties.locator('.choose-style').count(), styles);
      assert.equal(await properties.locator('input[name="key"]').inputValue(), key);
      await closeProperties();
    }
    const { to } = await gesture('sw0', 'sw1');
    await wholeBoard();
    assert.ok(Math.abs((await point('sw0')).x - to.x) <= 2, 'touch drag should move the actual tile');
    assert.equal(await properties.count(), 0, 'ending a touch drag must not open settings');
  } finally {
    await touch.send('Emulation.setTouchEmulationEnabled', { enabled: false });
    await touch.detach();
  }
  await cancelEditor();
  await quiet();
  assert.deepEqual(await snapshot(), beforeTouch.storage, 'cancelling a touch edit must not persist the draft');
  await page.setViewportSize(beforeTouch.viewport);
  console.log('PASS: trusted touch taps open switch and slider settings, drag only moves the tile');
  // An explicitly linked device with no imported layout may draft from its
  // visible manifest. The page must not pay for AI, command or persist on entry.
  await mount(true);
  const before = await snapshot();
  await page.evaluate(() => {
    const m = window.layoutFixture;
    document.querySelector('fixture-root').style.padding = '0';
    m.signedIn();
    m.full.set(true);
    m.create.set(true);
    m.record.set({ ...window.initialRecord, logicalDeviceId: 'example',
      snapshot: { displayName: '室内环境', layout: { format: 'none' } } });
    const prop = { role: 'property', readable: true, writable: true, manifestKind: 0, notifies: true };
    m.endpoints.set([
      { ...prop, id: 1, key: 'power', valueType: 'boolean', manifestType: 0, value: true },
      { ...prop, id: 2, key: 'refresh', role: 'action', manifestKind: 1, valueType: 'null', manifestType: 9, readable: false },
      { ...prop, id: 3, key: 'temperature', valueType: 'number', manifestType: 3, unit: '°C', writable: false, value: 23.5 },
      { ...prop, id: 4, key: 'level', valueType: 'number', manifestType: 3, minimum: 0, maximum: 100, step: 1, value: 42 },
      { ...prop, id: 5, key: 'statusText', valueType: 'text', manifestType: 5, value: '自动模式' },
      { ...prop, id: 6, key: 'note', valueType: 'text', manifestType: 5, readable: false },
    ]);
  });
  const studio = layout.locator('app-original-ai-studio');
  await layout.locator('.generate-layout').click();
  await studio.locator('widget-number .value').waitFor();
  for (const width of [320, 360, 412]) {
    await page.setViewportSize({ width, height: 800 });
    await page.evaluate(() => document.fonts.ready);
    // Wait for Gridster's resize pass, not merely for the CSS viewport change.
    await page.waitForFunction(width => {
      const range = document.querySelector('gridster-item[data-key="level"]');
      return range && Math.abs(range.getBoundingClientRect().width - (width <= 340 ? width * .9 : width - 36)) <= 1
        && [...document.querySelectorAll('app-original-board gridster-item')].every(el => el.clientWidth > 0 && !el.getAnimations().length);
    }, width);
    const info = await studio.evaluate(el => {
      const tiles = [...el.querySelectorAll('app-original-tile')];
      const nodes = [...tiles, ...el.querySelectorAll('.actions button, .ai, textarea')];
      const knob = el.querySelector('.slider .knob').getBoundingClientRect();
      const fill = el.querySelector('.slider .activebar').getBoundingClientRect();
      const title = document.querySelector('.original-title strong').getBoundingClientRect();
      const link = document.querySelector('.original-title .mode-label').getBoundingClientRect();
      return { count: tiles.length, disabled: el.querySelectorAll('fieldset:disabled').length,
        knobOffset: Math.abs(knob.x + knob.width / 2 - fill.right), headerGap: link.top - title.bottom,
        fits: nodes.every(node => {
          const r = node.getBoundingClientRect();
          return r.left >= 0 && r.right <= innerWidth + 1 && r.height >= 24 && r.width >= 44;
        }), text: el.innerText };
    });
    assert.equal(info.count, 6);
    assert.equal(info.disabled, 6);
    assert.ok(info.fits, 'original generation fits ' + width);
    assert.ok(info.knobOffset <= 1, 'range thumb tracks fill at ' + width + ': ' + info.knobOffset);
    assert.ok(info.headerGap >= 0, 'preview caption below title at ' + width);
    assert.match(info.text, /23\.5/);
    assert.match(info.text, /自动模式/);
    if (width === 360) {
      await page.setViewportSize({ width, height: 940 });
      await capture('capabilities');
    }
  }
  await page.evaluate(() => { window.layoutFixture.proposal = true; });
  await studio.locator('.ai').click();
  await studio.locator('.heading').getByText(/AI 布局/).waitFor();
  assert.equal(await page.evaluate(() => window.layoutFixture.generations), 1);
  await page.setViewportSize({width:412,height:940});
  await capture('generated');
  const generatedBoard = await wholeBoard();
  await studio.locator('.primary').click();
  // The preview already contains a power tile. Its replacement must belong
  // to the editable board before the coordinate and pixel comparisons.
  await studio.waitFor({ state: 'detached' });
  await tile('power').waitFor();
  await compareBoard(generatedBoard, 'generated preview vs adopted draft');
  await capture('adopted');
  const palette = layout.locator('nav button:not(.restore)');
  const names = ['文字','按键','数据','滑块','颜色','摇杆','定时','调试','图表','地图','视频','输入框','图片'];
  assert.deepEqual((await palette.allTextContents()).map(s => s.trim()), names);
  await page.setViewportSize({width:320, height:600});
  for (const name of names) {
    await layout.locator('nav').getByText(name,{exact:true}).click();
    await properties.locator('.apply-widget').waitFor();
    assert.ok(await properties.locator('.choose-style').count(), name);
    const details = properties.locator('details');
    await details.locator('summary').click();
    const overflow = await properties.locator('.setting-content').evaluate(el => el.scrollWidth - el.clientWidth);
    assert.ok(overflow <= 1, name + ' settings overflow by ' + overflow);
    if (name === '图表') {
      await properties.locator('input[name="key1"]').fill('humidity');
      await properties.locator('input[name="t1"]').fill('湿度');
      await properties.locator('.sample').first().getByText('湿度').first().waitFor();
      await capture('chart-settings');
    }
    await closeProperties();
  }
  console.log('palette settings', names.length);
  assert.deepEqual(await snapshot(), before);
  // A short display can fit the editor toolbar but not the entire board.
  // Entering a new preview or adopting it starts at the first row.
  await page.setViewportSize({ width: 320, height: 260 });
  const scrollEditor = () => page.evaluate(() => {
    const root = document.querySelector('fixture-root');
    root.scrollTop = root.scrollHeight;
    return root.scrollTop;
  });
  const boardStartVisible = () => layout.evaluate(host => {
    const first = host.querySelector('gridster').getBoundingClientRect();
    const toolbar = host.querySelector('.edit-header').getBoundingClientRect();
    return first.top >= toolbar.bottom - 1 && first.top < innerHeight;
  });
  assert.ok(await scrollEditor() > 60);
  await layout.locator('.generate-layout').click();
  await studio.locator('gridster').waitFor();
  assert.ok(await boardStartVisible(), 'AI previews opened from the pinned header must show the first row');
  assert.ok(await scrollEditor() > 60);
  await studio.locator('.primary').click();
  await studio.waitFor({state:'detached'});
  await layout.locator('gridster').waitFor();
  assert.ok(await boardStartVisible(), 'adopting a preview must reveal the first row');
  assert.equal(await page.evaluate(() => window.layoutFixture.generations), 1);
  await page.setViewportSize({width:320, height:600});
  await cancelEditor();
  assert.deepEqual(await snapshot(), before);
  await quiet();
  await page.evaluate(next => {
    const m = window.layoutFixture;
    m.create.set(false);
    m.record.set(next);
  }, { ...record, sourceId:'0123456789abcdef01234569', snapshot:{ displayName:'叠放',
    layout:{format:'layouter',data:{config:{},dashboard:['below','above'].map(key => ({
      type:'tex', key, t0:key, x:1, y:1, cols:2, rows:1, lstyle:0, bg:0,
    }))}}}});
  await tile('above').waitFor();
  await layout.locator('.more').click();
  await openEditor();
  await tile('below').locator('.original-handle').waitFor();
  await page.waitForFunction(() => [...document.querySelectorAll('gridster-item')].every(t=>t.clientWidth>0 && !t.getAnimations().length));
  assert.deepEqual(await tile('below').boundingBox(), await tile('above').boundingBox());
  await layout.locator('.save-layout').click();
  await layout.getByText('已保存到本机', { exact: true }).waitFor();
  const stored = (await snapshot()).filter(([key]) => key.endsWith('0123456789abcdef01234569'));
  assert.equal(stored.length, 1);
  // Untouched coordinates inherit from the source. Test the persisted delta
  // and the real loader, so neither a stale override nor a lost layer passes.
  const overlap = JSON.parse(stored[0][1]);
  assert.deepEqual(overlap.items.map(i => [i.index, i.props]), [[0, {type:'tex'}], [1, {type:'tex'}]]);
  const restored = await page.evaluate(raw => window.layoutFixture.restore(raw)
    .map(({widget: i}) => [i.key, i.x, i.y, i.layerIndex]), stored[0][1]);
  assert.deepEqual(restored, [['below',1,1,undefined],['above',1,1,undefined]]);
  const originalBounds = await tile('above').boundingBox();
  await page.evaluate(() => {
    const m = window.layoutFixture;
    window.stackedRecord = m.record();
    m.record.set(window.initialRecord);
  });
  await tile('above').waitFor({state:'detached'});
  await page.evaluate(() => window.layoutFixture.record.set(window.stackedRecord));
  await tile('above').waitFor();
  await page.waitForFunction(() => [...document.querySelectorAll('gridster-item')].every(t=>t.clientWidth>0 && !t.getAnimations().length));
  assert.deepEqual(await tile('below').boundingBox(), originalBounds);
  assert.deepEqual(await tile('above').boundingBox(), originalBounds);
  await quiet();
  // A read-only sensor advertises a negative range without a writable tick.
  // Keep the original layout, its settings and the saved draft on that scale.
  await page.evaluate(() => {
    const m = window.layoutFixture;
    const sensor = { role: 'property', readable: true, writable: false, notifies: true, manifestKind: 0 };
    m.endpoints.set([
      { ...sensor, id: 1, key: 'cold', valueType: 'number', manifestType: 3, minimum: -50, maximum: -10, value: -20, unit: '°C' },
      { ...sensor, id: 2, key: 'total', valueType: 'integer', manifestType: 2, value: BigInt('18446744073709551615'), unit: '次' },
      { ...sensor, id: 3, key: 'state', valueType: 'text', manifestType: 5 },
    ]);
    m.record.set({ ...window.initialRecord, logicalDeviceId: 'freezer', sourceId: '0123456789abcdef01234570',
      snapshot: { displayName: '冷库监控', layout: { format: 'layouter', data: { config: {}, dashboard: [
        { type: 'num', key: 'cold', t0: '库温', lstyle: 4, x: 0, y: 0, cols: 4, rows: 4, clr: '#389bee' },
        { type: 'num', key: 'total', t0: '运行计数', lstyle: 1, x: 4, y: 0, cols: 4, rows: 2, ico: 'fal fa-chart-line' },
        { type: 'tex', key: 'state', t0: '运行状态', t1: '运行状态', lstyle: 6, x: 0, y: 4, cols: 8, rows: 2 },
      ] } } } });
  });
  await tile('cold').waitFor();
  const dial = '.gauge .amount';
  const total = tile('total').locator('.valuebox .value');
  for (const width of [320, 360, 412]) {
    await page.setViewportSize({ width, height: 700 });
    await page.waitForFunction(width => {
      const r = document.querySelector('gridster-item[data-key="state"]')?.getBoundingClientRect();
      return r && Math.abs(r.width - (width <= 340 ? width * .9 : width - 36)) <= 1;
    }, width);
    await wholeBoard();
    await capture('dials-' + width);
    assert.equal(await tile('cold').locator(dial).getAttribute('stroke-dasharray'), '75 100');
    assert.match(await tile('cold').innerText(), /°C/);
    assert.equal(await tile('state').locator('.title').textContent(), '—');
    assert.equal(await total.textContent(), '18446744073709551615');
    const clipped = await total.evaluate(el => {
      const tile = el.closest('gridster-item').getBoundingClientRect();
      const digits = document.createRange();
      digits.selectNodeContents(el);
      const rect = digits.getBoundingClientRect();
      return Math.max(0, rect.right - tile.right, rect.bottom - tile.bottom, tile.left - rect.left);
    });
    assert.ok(clipped <= 1, 'counter clipped by ' + clipped + 'px at ' + width);
  }
  const initialDials = await wholeBoard();
  await layout.locator('.more').click();
  await openEditor();
  await compareBoard(initialDials, 'sensor readings vs editing');
  await tile('cold').locator('.original-handle').click();
  await properties.locator('.apply-widget').waitFor();
  const preview = properties.locator('.sample .widgetitem.selected');
  assert.equal(await preview.locator(dial).getAttribute('stroke-dasharray'), '75 100');
  assert.match(await preview.innerText(), /°C/);
  await capture('dial-settings');
  await properties.locator('.apply-widget').click();
  await properties.waitFor({ state: 'detached' });
  await compareBoard(initialDials, 'sensor readings vs applied settings');
  await layout.locator('.save-layout').click();
  await layout.getByText('已保存到本机', {exact:true}).waitFor();
  await compareBoard(initialDials, 'sensor readings vs saved layout');
  // Compare all original number presets on a compact screen. Check the actual
  // text fragments since a scaled element box alone can hide lost digits.
  await page.setViewportSize({width:320, height:720});
  await page.evaluate(() => {
    const m = window.layoutFixture;
    const dashboard = [[0,0,2,2],[2,0,4,2],[0,2,4,2],[4,2,4,2],[0,4,4,4],[4,4,4,4]]
      .map(([x,y,cols,rows], lstyle) => ({ type: 'num', key: 'total', t0: '运行计数',
        ico: 'fal fa-chart-line', x,y,cols,rows,lstyle,clr: '#389bee' }));
    m.record.set({ ...window.initialRecord, logicalDeviceId: 'total', sourceId: '0123456789abcdef01234571',
      snapshot: { displayName: '累计读数', layout: { format: 'layouter', data: { config: {}, dashboard } } } });
  });
  await tile('total').nth(5).waitFor();
  await wholeBoard();
  await capture('long-readings');
  const counts = await tile('total').evaluateAll(items => items.map(item => {
    const slot = item.getBoundingClientRect();
    const value = item.querySelector('.value, .gauge-value');
    const digits = document.createRange();
    digits.selectNodeContents(value.firstChild);
    const arc = item.querySelector('.gauge .dial');
    const matrix = arc?.getScreenCTM();
    const points = arc ? Array.from({ length: 201 }, (_, i) =>
      arc.getPointAtLength(i * arc.getTotalLength() / 200).matrixTransform(matrix)) : [];
    const radius = arc ? parseFloat(getComputedStyle(arc).strokeWidth) * matrix.a / 2 : 0;
    const fragments = [...digits.getClientRects()];
    const fits = fragments.length > 0 && fragments.every(r =>
      r.x >= slot.x - 1 && r.right <= slot.right + 1 && r.y >= slot.y - 1 && r.bottom <= slot.bottom + 1 &&
      points.every(p => Math.hypot(Math.max(r.x - p.x, 0, p.x - r.right),
        Math.max(r.y - p.y, 0, p.y - r.bottom)) >= radius));
    if (!fits) return { style: value.parentElement.className, radius, slot: [slot.width, slot.height],
      lines: fragments.map(r => [r.x - slot.x, r.y - slot.y, r.width, r.height]) };
    return { text: value.firstChild.textContent.trim(), fits };
  }));
  assert.deepEqual(counts, Array(6).fill({ text: '18446744073709551615', fits: true }));
  const compactReadings = await wholeBoard();
  await layout.locator('.more').click();
  await openEditor();
  await tile('total').first().locator('.original-handle').click();
  await properties.locator('.choose-style').nth(2).click();
  await properties.locator('.apply-widget').click();
  await properties.locator('button.relocate').waitFor();
  await capture('place-widget');
  await properties.getByRole('button', {name:'移到空位并应用'}).click();
  await properties.waitFor({state:'detached'});
  const movedReadings = await wholeBoard();
  assert.deepEqual(movedReadings.cells.slice(1), compactReadings.cells.slice(1));
  assert.ok(movedReadings.cells[0][2] > movedReadings.cells[5][2]);
  await cancelEditor();
  await compareBoard(compactReadings, 'cancel enlarged widget relocation');
  await quiet();
  console.log('PASS: imported layout, pointer drag, local editing, account isolation, safe bindings and capability preview');
} finally {
  await browser.close();
}
