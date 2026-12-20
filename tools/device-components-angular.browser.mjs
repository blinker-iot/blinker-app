// Isolated Angular JIT render. No dev server, app build, network or native shell.
import assert from 'node:assert/strict';
import { readFileSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('../', import.meta.url)), require = createRequire(import.meta.url);
const sass = createRequire(require.resolve('@angular/build/package.json'))('sass');
const { chromium } = require(process.env.WIDGET_BROWSER_DRIVER || 'playwright');
const css = path => sass.compile(resolve(root, path), { logger: sass.Logger.silent, loadPaths: [resolve(root, 'node_modules')] }).css;
const globalCss = ['src/theme/variables.scss', 'src/global.scss'].map(css).join('\n');
const rendered = await build({
  absWorkingDir: root, entryPoints: ['tools/device-components-angular.fixture.ts'], write: false, bundle: true,
  target: 'chrome120', format: 'iife', platform: 'browser', logLevel: 'silent', tsconfig: 'tsconfig.app.json',
  plugins: [{ name: 'local-angular-resources', setup(builder) {
    builder.onLoad({ filter: /[\\/]src[\\/].*\.ts$/ }, ({ path }) => {
      if (path.includes('node_modules')) return;
      const local = name => resolve(dirname(path), name);
      const source = readFileSync(path, 'utf8')
        .replace(/templateUrl:\s*['"](.+?)['"]/g, (_, name) => 'template:' + JSON.stringify(readFileSync(local(name), 'utf8')))
        .replace(/styleUrls:\s*\[\s*['"](.+?)['"]\s*\]/g, (_, name) => 'styles:[' + JSON.stringify(css(local(name))) + ']')
        .replace(/styleUrl:\s*['"](.+?)['"]/g, (_, name) => 'styles:[' + JSON.stringify(css(local(name))) + ']');
      return { loader: 'ts', contents: source };
    });
  } }],
});
const browser = await chromium.launch({ headless: true, args: ['--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND'],
  ...(process.env.WIDGET_BROWSER_EXECUTABLE ? { executablePath: process.env.WIDGET_BROWSER_EXECUTABLE } : {}) });
try {
  console.log(await browser.version());
  const page = await browser.newPage({ reducedMotion: 'reduce', viewport: { width: 320, height: 568 } });
  const failures = [];
  page.on('pageerror', e => { failures.push(e.message); console.log(e.message.slice(0,400)); });
  page.on('console', c => { if (c.type() === 'error' && !c.text().startsWith('Failed to load resource')) console.log(c.text().slice(0,550)); });
  await page.route('**/*', route => route.request().isNavigationRequest() && route.request().url() === 'http://localhost/'
    ? route.fulfill({ contentType:'text/html', body:'<!doctype html><html lang="zh"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><body><fixture-root></fixture-root></body></html>' })
    : route.abort());
  await page.goto('http://localhost/');
  await page.addStyleTag({ content: globalCss });
  await page.addScriptTag({ content: rendered.outputFiles[0].text });
  const evidence = process.env.WIDGET_BROWSER_EVIDENCE;
  if (evidence) mkdirSync(evidence, { recursive:true });
  const shot = name => evidence && page.screenshot({ path: resolve(evidence, name+'.png') });
  async function resize(width,height,scale) {
    await page.setViewportSize({width,height});
    await page.evaluate(s => {
      document.documentElement.style.cssText = 'font-size:'+16*s+'px;--ion-safe-area-top:20px;--ion-safe-area-bottom:20px;--ion-safe-area-left:0px;--ion-safe-area-right:0px';
    },scale);
    await page.waitForTimeout(180);
  }
  async function geometry() {
    return page.evaluate(async () => {
      const modal = document.querySelector('ion-modal.component-style-modal');
      const query = s => modal.querySelector(s);
      const box = s => {
        const el = query(s);
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return [r.x,r.y,r.width,r.height].map(Math.round);
      };
      const content = await query('ion-content').getScrollElement();
      return { header:box('ion-header'), title:box('ion-title'), cancel:box('ion-button'), save:box('ion-buttons[slot="end"] ion-button'),
        preview:box('.editor-preview'), card:box('app-page-widget'), field:box('[data-title]'),
        previewName:query('.hd-t')?.textContent, inert:query('.panel').hasAttribute('inert'),
        fields:box('.editor-fields'), regions:['.preview-area','.editor-fields'].map(s => {
          const el=query(s);
          return [el.clientWidth,el.scrollWidth,el.clientHeight,el.scrollHeight];
        }),
        scroll:[content.scrollHeight,content.scrollTop,content.clientHeight,content.scrollWidth,content.clientWidth] };
    });
  }
  page.setDefaultTimeout(5000);

  const pageMain = page.locator('app-device-components main');
  await pageMain.locator('.style').first().waitFor();
  await resize(320,568,1.5);
  await shot('narrow-main');
  const name = pageMain.locator('ion-toggle').first();
  assert.equal((await name.textContent()).trim(), '卧室温度');
  const compactRow = pageMain.locator('.component-item .row').first();
  const rowBox = await compactRow.boundingBox();
  console.log('narrow-row', rowBox);
  assert.ok(rowBox.height <= 52, 'a short name fits one compact row at 150%');
  for (const selector of ['ion-toggle', '.style']) {
    const target = await compactRow.locator(selector).boundingBox();
    assert.ok(target.height >= 48 && target.width >= 48, selector + ' keeps its touch area');
  }
  await pageMain.locator('.edit-names').click();
  const alias = pageMain.locator('.component-item .alias input');
  await alias.first().waitFor();
  assert.equal(await alias.count(), 4);
  assert.equal(await alias.first().inputValue(), '卧室温度');
  await alias.first().fill('客厅温度');
  assert.equal((await name.textContent()).trim(), '卧室温度');
  await shot('name-draft');
  await resize(568,320,1.5);
  assert.equal(await alias.first().inputValue(), '客厅温度');
  await resize(320,568,1.5);
  const labels = pageMain.locator('details.state-names');
  assert.equal(await labels.count(), 1);
  assert.equal(await labels.getAttribute('open'), null);
  const originalNames = await Promise.all([alias.nth(1).inputValue(), alias.nth(2).inputValue()]);
  await alias.nth(1).fill('传感器');
  await alias.nth(2).fill('传感器');
  await alias.last().fill('水泵');
  await labels.locator('summary').click();
  const stateText = labels.locator('input');
  await stateText.first().fill('浇水中');
  await stateText.last().fill('待机');
  assert.deepEqual(await labels.locator('.state-sample').allTextContents(), ['浇水中', '待机']);
  for (const [width,height,scale] of [[320,685,1],[320,389,1.5],[320,568,2],[568,320,1.5]]) {
    await resize(width,height,scale);
    await labels.evaluate(e=>e.scrollIntoView({block:'center'}));
    await page.waitForTimeout(140);
    const boxes = await labels.evaluate(e=>[e.querySelector('summary'),...e.querySelectorAll('input')].map(control=>{
      const box=control.getBoundingClientRect();
      return [box.left, box.right, box.width, box.height];
    }));
    assert.ok(boxes.every(([left,right,w,h])=>left>=0 && right<=width+1 && w>=44 && h>=44),JSON.stringify(boxes));
    if (scale === 1) await shot('state-names');
  }
  await resize(320,568,1.5);
  await pageMain.locator('.save-names').scrollIntoViewIfNeeded();
  await shot('names-bottom');
  await pageMain.locator('.save-names').click();
  await page.waitForFunction(() => document.querySelector('ion-toggle').textContent.trim() === '客厅温度');
  const storedPump = await page.evaluate(() => window.componentPage.device.displayMetadata.capabilities.find(x=>x.key==='pump'));
  assert.deepEqual(storedPump,{ key:'pump', kind:0, type:0, displayName:'水泵', trueLabel:'浇水中', falseLabel:'待机' });
  await pageMain.locator('.cancel-names').click();

  // Validate painted line boxes, not just textContent: Ionic labels can
  // ellipsize even when the accessibility tree contains the entire name.
  async function checkFieldText(control, description) {
    await control.evaluate(el => el.scrollIntoView({ block:'center' }));
    await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
    const metrics = await control.evaluate(el => {
      const label = el.shadowRoot?.querySelector('[part~="label"]') ?? el;
      const region = label.getBoundingClientRect();
      const range = document.createRange();
      range.selectNodeContents(el);
      const lines = [...range.getClientRects()].filter(r => r.width > 0 && r.height > 0);
      return { lines:lines.length, fits:lines.every(r => r.left >= Math.max(0, region.left)-1
        && r.right <= Math.min(innerWidth, region.right)+1 && r.top >= region.top-1 && r.bottom <= region.bottom+1),
        clipped:label.scrollWidth > label.clientWidth+1 || label.scrollHeight > label.clientHeight+1 };
    });
    console.log(description, metrics);
    assert.ok(metrics.lines && metrics.fits && !metrics.clipped, description+' is clipped');
  }
  const fieldKeys = await page.evaluate(() => window.componentPage.snapshot.endpoints.slice(1,3).map(field => field.key));
  assert.equal(fieldKeys[1].length, 64);
  const qualified = fieldKeys.map(key => '传感器（'+key+'）');
  const toggles = pageMain.locator('ion-toggle');
  assert.deepEqual((await toggles.allTextContents()).map(t=>t.trim()), ['客厅温度', '传感器', '传感器', '水泵']);
  const keyLines = pageMain.locator('.field-key');
  assert.deepEqual(await keyLines.allTextContents(), fieldKeys);
  for (const caption of qualified) {
    assert.equal(await pageMain.getByRole('switch', { name:caption, exact:true }).count(), 1);
    assert.equal(await pageMain.getByRole('button', { name:'修改'+caption+'的面板标题与组件样式', exact:true }).count(), 1);
  }
  for (const scale of [1, 1.5, 2]) {
    await resize(320,568,scale);
    await checkFieldText(toggles.nth(2), 'same-name switch '+scale);
    await checkFieldText(keyLines.last(), 'same-name key '+scale);
    const row = await pageMain.locator('.component-item').nth(2).boundingBox();
    assert.ok(row.height < 568 / 2, 'the 64-byte binding should not consume half the screen');
    if (scale === 1.5) await shot('same-name-switch');
  }
  await resize(320,568,1.5);
  await pageMain.locator('.style').first().click();
  const extra = caption => page.locator('app-widget-inspector .current-group').getByRole('button', { name:caption, exact:true });
  for (const caption of qualified) await extra(caption).waitFor();
  await checkFieldText(extra(qualified[1]), 'same-name extra reading');
  await shot('same-name-extras');
  await extra(qualified[1]).click();
  assert.equal(await extra(qualified[0]).getAttribute('aria-pressed'), 'false');
  assert.equal(await extra(qualified[1]).getAttribute('aria-pressed'), 'true');
  assert.deepEqual(await page.evaluate(() => window.componentPage.editing.widget.extraKeys), [fieldKeys[1]]);
  await page.locator('ion-modal ion-buttons[slot="start"] ion-button').click();
  await page.locator('.editor').waitFor({ state:'hidden' });
  await pageMain.locator('.edit-names').click();
  await alias.first().waitFor();
  assert.deepEqual(await Promise.all([alias.nth(1).inputValue(), alias.nth(2).inputValue()]), ['传感器', '传感器']);
  await labels.locator('summary').click();
  assert.equal(await stateText.first().inputValue(),'浇水中');
  assert.equal(await stateText.last().inputValue(),'待机');
  await alias.nth(1).fill(originalNames[0]);
  await alias.nth(2).fill(originalNames[1]);
  await pageMain.locator('.save-names').click();
  await page.waitForFunction(text => document.querySelectorAll('ion-toggle')[1].textContent.trim() === text, originalNames[0]);
  assert.deepEqual((await toggles.allTextContents()).map(t=>t.trim()), ['客厅温度', ...originalNames, '水泵']);
  assert.equal(await keyLines.count(), 0);
  assert.equal(await pageMain.getByRole('switch', {name:originalNames[0], exact:true}).count(), 1);
  await pageMain.locator('.cancel-names').click();
  // Empty saved layouts and missing cards both have rows. The former must
  // open an automatic card, the latter must explain the action in view.
  await page.evaluate(() => {
    window.componentLayout = {
      revision: 7, logicalDeviceId: 'fixture-device', manifestFingerprint: 'ab'.repeat(32),
      createdAt: 1, updatedAt: 1, layout: { schemaVersion: 1, columns: 8, revision: 7,
        manifestFingerprint: 'ab'.repeat(32), style: 'natural', widgets: [] },
    };
  });
  await pageMain.locator('.style').first().click();
  await page.locator('app-widget-inspector input[data-title]').waitFor();
  for (const caption of originalNames) await extra(caption).waitFor();
  const automatic = await page.evaluate(() => {
    const { widget, layout, revision } = window.componentPage.editing;
    return { key: widget.endpointKey, revision, cards:layout.widgets.length,
      original:window.componentLayout.layout.widgets.length };
  });
  assert.deepEqual(automatic, { key:'temperature', revision:7, cards:4, original:0 });
  await page.locator('ion-modal ion-buttons[slot="start"] ion-button').click();
  await page.locator('.editor').waitFor({ state:'hidden' });
  await page.evaluate(() => {
    window.componentLayout.layout.widgets = [{
      widgetId: 'thermometer', endpointKey: 'temperature', type: 'value', variant: 'number',
      title: '卧室温度', grid: { x: 0, y: 0, width: 2, height: 2 }, options: {},
    }];
  });
  await resize(568,320,1.5);
  await pageMain.locator('.edit-names').click();
  await alias.first().waitFor();
  const missing = pageMain.locator('.component-item').last();
  await missing.locator('.style').click();
  const hint = pageMain.getByText(/当前面板没有该字段的独立组件/);
  await hint.waitFor();
  await page.waitForTimeout(180);
  const hintBox = await hint.boundingBox();
  console.log('missing style hint', hintBox);
  assert.ok(hintBox.y >= 0 && hintBox.y + hintBox.height <= 321, 'a missing card is explained in view');
  assert.equal(await missing.getByText(/当前面板没有该字段的独立组件/).count(), 1);
  await pageMain.locator('.cancel-names').click();
  await page.evaluate(() => { delete window.componentLayout; });
  await resize(320,568,1.5);
  await pageMain.locator('.style').first().click();
  const title = page.locator('app-widget-inspector input[data-title]');
  await title.waitFor();
  const editor = page.locator('.editor-fields');
  const save = page.locator('ion-modal ion-buttons[slot="end"] ion-button');
  const visible = (bounds,w,h) => bounds[0]>=0 && bounds[1]>=0 && bounds[0]+bounds[2]<=w+1 && bounds[1]+bounds[3]<=h+1;
  const screens = [
    ['narrow',320,568,1.5], ['landscape',844,390,1], ['small',360,640,1],
    ['short',568,320,1.5], ['large-text',320,480,2], ['keyboard',320,320,1.5],
  ];
  for (const [label,w,h,z] of screens) {
    await resize(w,h,z);
    await editor.evaluate(el => el.scrollTop=0);
    const info = await geometry();
    console.log(label, JSON.stringify(info));
    await shot(label);
    assert.equal(info.previewName, '客厅温度', label + ' live preview fallback');
    assert.equal(await title.inputValue(), '', label + ' alias not materialized as title');
    assert.ok(info.scroll[0] === info.scroll[2] && info.scroll[3] === info.scroll[4], label + ' outer content overflow');
    assert.ok(info.regions.every(r => r[1] <= r[0]+1), label + ' horizontal scroll');
    assert.ok(info.preview[1]>=info.header[3] && info.fields[1]>=info.header[3], label + ' header overlap');
    assert.ok(info.cancel[3]>=48 && info.save[3]>=48 && visible(info.cancel,w,h) && visible(info.save,w,h), label + ' header actions');
    assert.ok(info.inert, label + ' preview must never control device');
    assert.ok(info.regions[1][3] > info.regions[1][2], label + ' independent settings scroll');
    assert.ok(info.regions[0][3] <= info.regions[0][2]+1, label + ' clipped 2x2 card');
    if (label !== 'keyboard') {
      assert.ok(visible(info.field,w,h) && info.field[3]>=48, label + ' first property');
    }
    const advanced = editor.locator('.advanced-group > summary');
    await advanced.click();
    const bottom = editor.locator('.json-details > summary');
    await bottom.scrollIntoViewIfNeeded();
    await editor.evaluate(el => el.scrollTop = el.scrollHeight);
    const after = await geometry();
    assert.deepEqual(after.card, info.card, label + ' stationary preview');
    const box = await bottom.boundingBox();
    assert.ok(box.y >= info.fields[1] && box.y+box.height<=h-20, label + ' safe area and last action');
    await shot(label+'-bottom');
    await bottom.click();
    await editor.locator('pre.json').waitFor();
    await bottom.click();
    await advanced.click();
    await editor.evaluate(el => el.scrollTop=0);
  }
  await resize(320,568,1.5);
  await title.fill('新标题');
  await page.waitForFunction(() => document.querySelector('.editor-preview .hd-t')?.textContent === '新标题');
  // On some WebViews a keyboard shrinks only the visual viewport. The CSS
  // viewport stays 320×568, so a full page resize cannot reproduce this.
  async function keyboardViewport(height, top = 0) {
    await page.evaluate(([height, top]) => {
      const vv = window.visualViewport;
      for (const [prop, value] of [['height', height], ['offsetTop', top]]) {
        if (height) Object.defineProperty(vv, prop, { value, configurable: true });
        else delete vv[prop];
      }
      vv.dispatchEvent(new Event('resize'));
      vv.dispatchEvent(new Event('scroll'));
    }, [height, top]);
    await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
  }
  async function visibleEditorInput(label, top, height) {
    const { save, header, fields, preview } = await geometry();
    const previewBox = await page.locator('.preview-area').boundingBox();
    const input = await page.locator('.editor-fields input:focus').boundingBox();
    console.log(label, JSON.stringify({ save, header, fields, preview, previewBox, input }));
    assert.ok(save[1] >= top && save[1] + save[3] <= top + height, label + ' save reachable');
    assert.ok(previewBox.y >= header[1]+header[3] && previewBox.height > 40, label + ' preview visible');
    assert.ok(fields[1] + fields[3] <= top + height, label + ' settings end before keyboard');
    assert.ok(input.y >= fields[1]-1 && input.y + input.height <= Math.min(fields[1]+fields[3], top+height)+1,
      label + ' focused field outside usable area');
    assert.ok(await page.locator('.editor-fields input:focus').evaluate(el => {
      const r = el.getBoundingClientRect();
      return document.elementFromPoint(r.x + r.width/2, r.y + r.height/2) === el;
    }), label + ' focus can receive touches');
  }
  // The Honor WebView shrinks from 685px to 389px with the keyboard.
  // Compact cards can span three rows even when only two columns wide.
  async function previewShape(level) {
    await page.evaluate(level => {
      const component = window.componentPage;
      if (level) window.originalFixtureWidget = component.editing.widget;
      const original = window.originalFixtureWidget;
      component.updateStyleWidget(level ? {
        ...original, type: 'slider', variant: 'level',
        grid: { ...original.grid, width: 2, height: 3 },
      } : original);
      component.cd.markForCheck();
    }, level);
    await page.locator(level ? '.editor-preview app-level-widget' : '.editor-preview .hd-t').waitFor();
  }
  await previewShape(true);
  for (const [h, overlay] of [[389, 0], [685, 389]]) {
    await resize(320, h, 1);
    await keyboardViewport(overlay);
    await title.focus();
    await visibleEditorInput('portrait-level', 0, 389);
    const info = await geometry();
    assert.ok(info.inert && info.card[3] > 100, 'usable inert three-row card');
    assert.ok(info.regions[0][3] <= info.regions[0][2] + 1, 'three-row card clipped with keyboard');
    assert.ok(info.card[1] + info.card[3] <= info.fields[1], 'bottom of card in preview');
  }
  await keyboardViewport(0);
  await previewShape(false);
  await resize(320,568,1.5);
  await title.focus();
  await keyboardViewport(290);
  await visibleEditorInput('keyboard-overlay', 0, 290);
  await keyboardViewport(290, 68);
  await visibleEditorInput('keyboard-pan', 68, 290);
  await keyboardViewport(260);
  await visibleEditorInput('short-visual-viewport', 0, 260);
  const compactPreview = await geometry();
  assert.ok(compactPreview.regions[0][3] <= compactPreview.regions[0][2] + 1,
    'short visual viewport fits the small card and safety note without scrolling');
  await keyboardViewport(240);
  await visibleEditorInput('keyboard-small', 0, 240);
  const advanced = editor.locator('.advanced-group > summary');
  await advanced.click();
  const number = editor.locator('input[type="number"]:visible').last();
  await number.focus();
  await visibleEditorInput('keyboard-number', 0, 240);
  await number.blur();
  await advanced.click();
  await title.focus();
  await keyboardViewport(0);
  assert.equal((await geometry()).header[1], 0);
  await keyboardViewport(300);
  const over = '超长'.repeat(14);
  await title.fill(over);
  await page.locator('.validation-hint').waitFor();
  await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
  await visibleEditorInput('keyboard-invalid', 0, 300);
  await keyboardViewport(0);
  assert.ok(await save.evaluate(el=>el.disabled), 'invalid input must disable save');
  await resize(568,320,1.5);
  assert.equal(await title.inputValue(),over);
  assert.equal((await geometry()).previewName, '新标题');
  await title.fill('已更改');
  await page.waitForFunction(() => document.querySelector('.editor-preview .hd-t')?.textContent === '已更改');
  assert.ok(!await save.evaluate(el=>el.disabled), 'correcting title should allow save');
  await resize(320,320,1.5);
  await visibleEditorInput('keyboard-native-resize', 0, 320);
  await shot('keyboard-edit');
  assert.equal(await title.inputValue(),'已更改');
  // A wider card with a software-keyboard-sized viewport may need to scroll.
  // The properties must not move when this happens, nor lose the valid draft.
  await editor.locator('.appearance-group > summary').click();
  await editor.locator('[aria-label="宽度"] button').last().click();
  const preview = page.locator('.preview-area');
  await page.locator('.preview-inner:not(.preview-small)').waitFor();
  const fieldsTop = await editor.evaluate(el => el.scrollTop);
  const previewTop = await preview.evaluate(el => el.scrollTop = el.scrollHeight);
  assert.ok(previewTop > 0 && await preview.evaluate(el => el.scrollTop > 0));
  assert.equal(await editor.evaluate(el => el.scrollTop), fieldsTop);
  assert.equal(await title.inputValue(), '已更改');
  for (const scale of [1.5, 2]) {
    await resize(320,480,scale);
    const widePreview = await geometry();
    console.log('short-wide-preview', scale, widePreview.regions);
    assert.ok(widePreview.regions[0][3] <= widePreview.regions[0][2] + 1,
      'full-width two-row card and safety note both fit a short portrait screen');
    assert.ok(widePreview.inert && widePreview.fields[3] >= 160, 'properties stay usable below the read-only preview');
    assert.equal(await title.inputValue(), '已更改');
  }
  for (const [theme, color] of [['dark','rgb(12, 13, 15)'], ['electronic','rgb(7, 8, 9)']]) {
    await page.evaluate(style => {
      const component = window.componentPage;
      component.layout = { ...component.editing.layout, style };
      component.cd.markForCheck();
    }, theme);
    await page.locator('.editor[data-ui-theme="'+theme+'"]').waitFor();
    assert.equal(await page.locator('.editor').evaluate(el=>getComputedStyle(el).backgroundColor),color);
  }

  async function controls(rows, showTitle, columns=4, value=40) {
    const label = 'controls-' + rows + (showTitle ? '-title' : '-no-title')
      + (columns === 2 ? '-compact' : value > 100 ? '-long' : '');
    await page.evaluate(args => window.panelFixture.show(...args), [rows,showTitle,columns,value,label]);
    const panel = page.locator('.interactive');
    const number = panel.locator('.ns-input'), send = panel.locator('.ns-go'), mode = panel.locator('select');
    await number.waitFor();
    await page.waitForTimeout(160);
    await shot(label);
    const rects = await panel.evaluate(container => {
      const box = selector => {
        const el = container.querySelector(selector);
        const { x, y, width, height } = el.getBoundingClientRect();
        const hit = document.elementFromPoint(x + width / 2, y + height / 2);
        return { x, y, width, height, hit: el.contains(hit) };
      };
      return ['.ns-input', '.ns-go', '.ns-digits', 'select', 'app-stepper-widget', 'app-mode-widget'].map(box);
    });
    const [input, go, digits, select, stepper, dropdown] = rects;
    console.log(label,rects.map(r=>[r.x,r.y,r.width,r.height,+r.hit].map(Math.round).join(',')).join(' / '));
    const inside = (a,b) => a.x >= b.x - 1 && a.y >= b.y - 1 && a.x+a.width <= b.x+b.width+1 && a.y+a.height <= b.y+b.height+1;
    const overlap = (a,b) => a.x < b.x+b.width && b.x < a.x+a.width && a.y < b.y+b.height && b.y < a.y+a.height;
    assert.ok([input,go,select].every(r => r.hit && r.width>=48 && r.height>=48), label + ' hit targets');
    assert.ok([input,go,digits].every(r=>inside(r,stepper)) && inside(select,dropdown),label + ' clipped controls');
    assert.ok(!overlap(digits,go) && !overlap(input,go), label + ' send overlaps digits');
    await number.click();
    await number.fill('100');
    await shot(label+'-entry');
    assert.ok(await number.evaluate(el => el.value === '100' && el.clientWidth >= el.scrollWidth),label + ' clipped entry');
    await number.fill('63');
    const events = () => page.evaluate(() => window.panelFixture.events);
    assert.deepEqual(await events(), [],label + ' no automatic command');
    await send.click();
    assert.deepEqual(await events(),[{kind:'range', value:63, widgetId:label}],label + ' sent once');
    await mode.selectOption('省电');
    assert.deepEqual(await events(),[{kind:'range',value:63,widgetId:label},{kind:'select',value:'省电', widgetId:'mode'}],label + ' selected once');
    assert.equal(await mode.inputValue(), '自动', label + ' wait for actual feedback');
  }
  await page.locator('ion-modal ion-buttons[slot="start"] ion-button').click();
  await page.locator('.editor').waitFor({ state:'hidden' });
  await keyboardViewport(290, 68);
  assert.equal(await page.locator('ion-modal.component-style-modal').evaluate(modal =>
    modal.style.getPropertyValue('--editor-height') + modal.style.getPropertyValue('--editor-top')), '',
    'dismissed editor stopped observing keyboard');
  await keyboardViewport(0);
  await resize(320,568,1.5);
  for (const rows of [1,2]) for (const showTitle of [false,true]) await controls(rows,showTitle);


  for (const rows of [1,2]) await controls(rows,true,4,123456);
  for (const showTitle of [false,true]) await controls(2,showTitle,2);
// Drive actual input/blur/send handlers. A fractional lower limit is part
// of the step grid even when the increment itself is a whole number.
const results = [];
for (const [minimum, maximum, step, entry, expected] of [
  [0.5, 9.5, 1, '1.5', 1.5],
  [-1.25, 4, 0.5, '-0.75', -0.75],
  [0, 1, 0.00001, '0.00001', 0.00001],
  [0, 100, 15, '100', 90],
  [0, 0.3, 0.1, '0.3', 0.3],
]) {
  const widgetId = 'range-' + results.length;
  await page.evaluate(args => window.panelFixture.show(...args),
    [2, true, 4, minimum, widgetId, { minimum, maximum, step }]);
  const panel = page.locator('.interactive');
  const input = panel.locator('.ns-input');
  await page.waitForFunction(([min,max,increment]) => {
    const el = document.querySelector('.ns-input');
    return el?.min === String(min) && el.max === String(max) && el.step === String(increment);
  }, [minimum, maximum, step]);
  await input.click();
  await input.fill(entry);
  assert.deepEqual(await page.evaluate(() => window.panelFixture.events), [], 'draft never sends on its own');
  await panel.locator('.ns-go').click();
  const events = await page.evaluate(() => window.panelFixture.events);
  await page.waitForFunction(value => Number(document.querySelector('.ns-digits > span')?.textContent) === value,
    events[0]?.value, {timeout: 2500});
  const digits = panel.locator('.ns-digits');
  const visible = await digits.evaluate(el => {
    const label = el.getBoundingClientRect(), card = el.closest('app-stepper-widget').getBoundingClientRect();
    const button = el.closest('app-stepper-widget').querySelector('.ns-go').getBoundingClientRect();
    return label.left >= card.left && label.right <= card.right &&
      (label.right <= button.left || label.left >= button.right || label.bottom <= button.top || label.top >= button.bottom);
  });
  results.push({ entry, expected, events, input: await input.inputValue(), visible });
}
console.log('panel step grids', JSON.stringify(results));
for (const [index, {entry, expected, events, input, visible}] of results.entries()) {
  assert.deepEqual(events, [{kind:'range', value:expected, widgetId:'range-' + index}], entry + ' stepper command');
  assert.equal(Number(input), expected, entry + ' displayed input');
  assert.ok(visible, entry + ' digits fit inside the card without hitting Send');
}
await page.evaluate(() => window.panelFixture.showNumberInput());
const keyboard = page.locator('.interactive .tx-in');
const post = page.locator('.interactive .tx-send');
await keyboard.waitFor();
assert.equal(await keyboard.getAttribute('inputmode'), 'decimal');
await keyboard.fill('1.2');
await page.locator('.interactive .tx-in[aria-invalid="true"]').waitFor();
await keyboard.press('Enter');
assert.ok(await post.isDisabled());
assert.equal(await page.evaluate(() => window.panelFixture.events.some(e => e.kind === 'commit')), false);
await keyboard.fill('1.5');
await post.click();
assert.deepEqual(await page.evaluate(() => window.panelFixture.events.map(e => [e.kind, e.value ?? null])),
  [['draft', '1.2'], ['draft', '1.5'], ['commit', null]], 'keyboard sends only an exact step, once');
  assert.deepEqual(failures, []);
  console.log('PASS: editor and panel interactions');
} finally { await browser.close(); }
