// Offline rendering of the original device gallery and the migration sheet.
// Use the same local Chromium driver as imported-layout-angular.browser.mjs.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('../', import.meta.url));
const read = file => readFileSync(resolve(root, file), 'utf8');
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.WIDGET_BROWSER_DRIVER || 'playwright');
const sass = createRequire(require.resolve('@angular/build/package.json'))('sass');
const css = file => sass.compile(resolve(root, file), {
  logger: sass.Logger.silent, loadPaths: [resolve(root, 'node_modules')],
}).css;

const app = 'src/app/';
const page = app + 'sections/legacy-device-migration/legacy-device-migration.page';
const html = read(page + '.html');
const sheet = html.slice(html.indexOf('<div class="sheet">'), html.indexOf('</ng-template>', html.indexOf('<div class="sheet">')));
assert.ok(sheet.includes('legacyDeviceCard'));
const cards = [
  ['盆栽养护', 'plant1'], ['客厅台灯', 'ownlight'], ['卧室风扇', 'fan'],
  ['蓝牙控制板', 'esp32'], ['温湿度计', 'hygrothermograph'], ['智能插座', 'ownplug'],
].map(([displayName, image], i) => ({
  sourceCollection: 'devices', sourceId: (i+1).toString(16).padStart(24, '0'),
  snapshot: { displayName, deviceName: 'board-' + (i+1), display: { image },
    mode: i === 3 ? 'ble' : 'mqtt', disabled: i === 5 },
  ...(i === 4 ? { previewOnly: true } : {}),
}));

const fixture = `
import '@angular/compiler';
import { AsyncPipe } from '@angular/common';
import { Component, ChangeDetectorRef, DestroyRef, inject } from '@angular/core';
import { bootstrapApplication } from '@angular/platform-browser';
import { Router, RouterModule, provideRouter } from '@angular/router';
import { BehaviorSubject, map, Subject, of } from 'rxjs';
import { Deviceblock } from './src/app/home/components/deviceblock/deviceblock';
import { LegacyImportCards } from './src/app/home/components/tab-device/legacy-import-cards';
import { LegacyDeviceCard, LegacyDeviceGrid } from './src/app/core/components/legacy-device-card/legacy-device-card.component';
import { legacyImportPath } from './src/app/core/model/legacy-import.model';

const imports = { records: new BehaviorSubject(window.records), load: async () => {} };
window.replaceCards = rows => imports.records.next(rows);
const data = { auth: {uuid: 'fixture', accessToken: 'fixture'}, sessionEpoch: 1,
  authDataChanged: new Subject(), deviceDataLoader: new Subject(), device: {list: []} };
window.replaceDirectory = ids => { data.device.list = ids; data.deviceDataLoader.next(true); };
Object.defineProperty(LegacyImportCards, 'ɵfac', {value: () =>
  new LegacyImportCards(imports, data, inject(Router), inject(DestroyRef))});
const port = {
  watchConnectivity: () => of({ activeTransport: 'cloud', cloudSessionState: 'ready', bleState: 'idle' }),
  watchState: id => id.startsWith('power-') ? of({
    manifestAccepted: true, manifestRevision: 1, manifestFingerprint: 'fixture', stateRevision: 2,
    stateFresh: id !== 'power-2', fromCache: id === 'power-2',
    endpoints: [{ id: 1, key: 'power', role: 'property', valueType: 'boolean',
      manifestKind: 0, manifestType: 0, readable: true, writable: true, value: id !== 'power-1' }],
  }) : of({ manifestAccepted: true, manifestRevision: 1, manifestFingerprint: 'fixture',
    stateFresh: false, fromCache: true,
    endpoints: [{ id: 1, key: 'temperature', role: 'property', valueType: 'number',
      manifestKind: 0, manifestType: 3, readable: true, writable: false, value: 23 }] }),
};
Object.defineProperty(Deviceblock, 'ɵfac', {value: () =>
  new Deviceblock(port, inject(ChangeDetectorRef), inject(DestroyRef))});
@Component({
  standalone: true, selector: 'fixture-root', imports: [Deviceblock],
  template: '<div class="device-list">@for (row of rows; track row.deviceName) {<deviceblock [device]="row" [wide]="false" [linkedArtwork]="row.art" [bindings]="row.bindings" [controlsEnabled]="true" [controlStates]="row.states" />}</div>',
  styles: [${JSON.stringify(css(app+'home/components/deviceblock-list/deviceblock-list.scss'))}],
})
class Registered {
  constructor() {
    const cd = inject(ChangeDetectorRef);
    window.enablePower = () => {
      this.rows = this.rows.slice(0,4).map((row,i) => ({
        ...row, deviceName: 'power-' + i, data: {cloudReachable: i !== 2},
        bindings: [{key:'power', kind:0, type:0, mode:'toggle'}],
        states: i === 3 ? {power:{busy:true,phase:'pending',message:'等待设备'}} : {},
      }));
      cd.detectChanges();
    };
  }
  rows = window.records.map(({snapshot:s}, i) => ({
    states: {},
    deviceName: 'fixture-' + i, name: s.displayName, cloudEnabled: true,
    data: { cloudReachable: false }, subject: new Subject(),
    config: { mode: 'bbp2', image: 'diyarduino.png', card: { metrics: i === 1 ? [{key:'temperature'}] : [] } },
    art: { name: s.displayName, image: 'img/legacy-import/devices/' + s.display.image + '.png' },
  }));
}
// Exercise the production clipping ancestors as well as the projected cards.
@Component({
  standalone: true, selector: 'deviceblock-zone',
  template: '<div class="device-list-container"><div class="room-slide room-slide-current"><ng-content /></div></div>',
  styles: [${JSON.stringify(css(app+'home/components/deviceblock-zone/deviceblock-zone.scss'))}],
})
class GalleryZone {}
@Component({
  standalone: true, selector: 'fixture-root', imports: [LegacyImportCards, GalleryZone],
  template: '<main class="device-page"><div class="device-zone"><deviceblock-zone><app-legacy-import-cards /></deviceblock-zone></div></main>',
  styles: [${JSON.stringify(css(app+'home/components/tab-device/tab-device.scss'))},
    ':host { display:block; } .device-page { padding-block: 12px; min-height: auto; }'],
})
class Home {}
@Component({
  standalone: true, selector: 'fixture-root', imports: [AsyncPipe, LegacyDeviceGrid, LegacyDeviceCard, RouterModule],
  template: ${JSON.stringify(sheet)}, styles: [${JSON.stringify(css(page+'.scss'))}],
})
class Picker {
  path = legacyImportPath;
  sheet = '选择设备接入';
  sync = { results: window.records.map(record => ({record})) };
  pickerCards = imports.records.pipe(map(all => ({ all, review: [] })));
  issueText() { return ''; }
  reviewText() { return ''; }
}
bootstrapApplication(window.registered ? Registered : window.picker ? Picker : Home,
  {providers: [provideRouter([])]}).catch(error => { throw error; });
`;
const bundle = await build({
  absWorkingDir: root, bundle: true, write: false, platform: 'browser', format: 'iife',
  tsconfig: 'tsconfig.app.json', stdin: { contents: fixture, loader: 'ts', resolveDir: root },
  plugins: [{ name: 'card-resources', setup(builder) {
    builder.onLoad({filter: /[\\/](deviceblock|b-device-img\.component)\.ts$/}, ({path}) => {
      const dir = path.slice(0, Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1);
      return {loader:'ts', contents:read(path)
        .replace(/templateUrl: '([^']+)'/, (_, file) => 'template: '+JSON.stringify(read(dir+file)))
        .replace(/styleUrls: \['([^']+)'\]/, (_, file) => 'styles: ['+JSON.stringify(css(dir+file))+']')};
    });
    builder.onLoad({filter: /legacy-device-card\.component\.ts$/}, ({path}) => ({
    loader: 'ts', contents: read(path).replace(/styleUrl: '\.\/([^']+)'/g, (_, file) => 'styles: [' +
      JSON.stringify(css(app+'core/components/legacy-device-card/' + file)) + ']'),
    }));
  } }],
});

const origin = 'http://127.0.0.1/';
const directory = 'img/legacy-import/devices/';
const files = new Map();
for (const folder of [directory, 'fontawesome6/webfonts/', 'fontawesome6/css/']) {
  const base = resolve(root, 'public', folder);
  for (const file of readdirSync(base)) {
    if (/\.(png|woff2)$|^all\.min\.css$/.test(file)) files.set(origin+folder+file, resolve(base, file));
  }
}
const browser = await chromium.launch({
  headless: true, args: ['--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND'],
  executablePath: process.env.WIDGET_BROWSER_EXECUTABLE || undefined,
});
try {
  const scope = await browser.newContext({serviceWorkers:'block', reducedMotion:'reduce', deviceScaleFactor:2});
  const failures = [];
  const styles = ['src/theme/variables.scss','src/global.scss'].map(css).join('\n');
  await scope.route('**/*', route => {
    const req = route.request(), url = req.url();
    if (url === origin && req.isNavigationRequest()) return route.fulfill({
      contentType:'text/html', body:'<!doctype html><html lang="zh-CN" class="light"><head><meta charset="utf-8">'
        + '<meta name="viewport" content="width=device-width,initial-scale=1"><base href="/">'
        + '<link rel="stylesheet" href="fontawesome6/css/all.min.css"></head><body><fixture-root></fixture-root></body></html>',
    });
    if (files.has(url)) return route.fulfill({path:files.get(url)});
    if (['fetch','xhr','image'].includes(req.resourceType())) failures.push(req.resourceType());
    return route.abort();
  });
  for (const kind of ['home', 'picker', 'registered']) {
    const tab = await scope.newPage();
    tab.setDefaultTimeout(6000);
    tab.on('pageerror', err => failures.push(err.message));
    await tab.setViewportSize({width:360,height:800});
    await tab.goto(origin);
    await tab.addStyleTag({content:styles});
    await tab.evaluate(({records,picker,registered}) => {
      if (picker) for (const row of records) delete row.previewOnly;
      Object.assign(window,{records,picker,registered});
    }, {records:cards,picker:kind==='picker',registered:kind==='registered'});
    await tab.addScriptTag({content:bundle.outputFiles[0].text});
    const selector = kind==='registered' ? 'article.legacy-linked' : 'a.source';
    await tab.locator(selector).first().waitFor().catch(err => {console.error(failures);throw err;});
    await tab.evaluate(async () => {
      await Promise.all([...document.querySelectorAll('img')].map(img => img.decode()));
      await document.fonts.ready;
    });
    for (const width of [320,360,390,768]) {
      await tab.setViewportSize({width,height:800});
      const info = await tab.locator(selector).evaluateAll(list => list.map(a => {
        const box = a.getBoundingClientRect(), img = a.querySelector('img'), name = a.querySelector('.device-name');
        const art = img.getBoundingClientRect(), label = name.getBoundingClientRect();
        const status = a.querySelector('.device-state').getBoundingClientRect();
        const footer = a.querySelector('footer,aside')?.getBoundingClientRect();
        return {x:box.x, y:box.y, width:box.width, height:box.height, href:a.getAttribute('href'),
          image:img.getAttribute('src'), name:name.textContent, loaded:img.naturalWidth>0,
          clean:(!footer || (footer.top >= label.bottom && footer.bottom <= box.bottom))
            && art.right <= status.left && Math.max(art.bottom,status.bottom) <= label.top && name.scrollWidth <= name.clientWidth
            && a.scrollWidth <= a.clientWidth && box.left>=0 && box.right<=innerWidth};
      }));
      assert.equal(info.length,cards.length);
      if (kind === 'home') {
        const edge = await tab.locator('.device-list-container').evaluate(el => {
          const clip = el.getBoundingClientRect();
          const cards = [...el.querySelectorAll('a.source')].map(a => a.getBoundingClientRect());
          return {
            left: Math.min(...cards.map(c => c.left)) - clip.left,
            right: clip.right - Math.max(...cards.map(c => c.right)),
            above: cards[0].top - clip.top,
            pageWidth: document.documentElement.scrollWidth,
            swipeClipped: ['hidden','clip'].includes(getComputedStyle(el).overflowX),
          };
        });
        assert.ok(edge.left >= 10 && edge.right >= 10 && edge.above >= 10, JSON.stringify(edge));
        assert.ok(edge.swipeClipped && edge.pageWidth === width, JSON.stringify(edge));
        assert.equal(info[0].x, 11);
        if (width < 600) assert.equal(info[1].x + info[1].width, width - 11);
      }
      info.forEach((item,i) => {
        if (kind!=='registered') assert.equal(item.href, '/legacy-device-migration/devices/'+cards[i].sourceId);
        assert.equal(item.image, directory+cards[i].snapshot.display.image+'.png');
        assert.equal(item.name, cards[i].snapshot.displayName);
        assert.ok(item.clean && item.loaded, JSON.stringify(item));
      });
      if (width<600) {
        assert.equal(info[0].y,info[1].y);
        assert.equal(info[0].x,info[2].x);
        assert.equal(info[1].x-info[0].x-info[0].width,kind==='registered' ? 12 : 10);
      }
      assert.equal(await tab.locator('a.source button, .switch, [role="switch"]').count(),0);
      console.log(kind,width,info[0].width,info[0].height);
      if (width===360 && process.env.WIDGET_BROWSER_EVIDENCE) {
        const area = tab.locator(kind==='home' ? '.device-page' : kind==='registered' ? '.device-list' : '.sheet');
        await area.screenshot({path:resolve(process.env.WIDGET_BROWSER_EVIDENCE, 'legacy-cards-'+kind+'.png')});
      }
    }
    if (kind === 'registered') {
      assert.equal((await tab.locator('article .device-state').first().textContent()).trim(), '离线');
      assert.equal(await tab.locator('article footer,article aside').count(), 0);
      const cached = await tab.locator('article').nth(1).innerText();
      assert.ok(cached.includes('23') && cached.includes('缓存'), cached);
      console.log('PASS: registered cards with live offline status and cached values');
      await tab.evaluate(() => window.enablePower());
      await tab.locator('article.power-on').first().waitFor();
      await tab.evaluate(async () => {
        await Promise.all([...document.querySelectorAll('img')].map(img => img.decode()));
        await document.fonts.ready;
      });
      assert.equal(await tab.locator('article.power-on').count(),2);
      assert.equal(await tab.locator('article .fa-power-off').count(),3);
      assert.equal(await tab.locator('article button[role="switch"]').count(),3);
      assert.match(await tab.locator('article').nth(2).innerText(),/缓存.*开/);
      assert.equal(await tab.getByText('待确认', {exact:true}).count(),1);
      for (const width of [320,360,390,768]) {
        await tab.setViewportSize({width,height:800});
        const checks = await tab.locator('article.legacy-power').evaluateAll(list => list.map(el => {
          const rect = s => el.querySelector(s).getBoundingClientRect();
          const card = el.getBoundingClientRect(), tap = rect('button'), circle = rect('.device-control-body');
          const name = rect('.device-name'), state = rect('.device-state'), icon = rect('.device-art');
          const content = el.querySelector('.device-control-body > *');
          return {
            clean: tap.width >= 44 && tap.height >= 44 && card.bottom >= tap.bottom && card.right >= tap.right
              && tap.left >= Math.max(name.right,icon.right) && tap.top >= state.bottom
              && content.scrollWidth <= content.clientWidth && el.scrollWidth <= el.clientWidth,
            round: !el.querySelector('.fa-power-off') || circle.width === circle.height,
            blue: getComputedStyle(el).backgroundImage.includes('linear-gradient'),
          };
        }));
        assert.deepEqual(checks,[true,false,false,true].map(blue => ({clean:true,round:true,blue})));
        if (width===360 && process.env.WIDGET_BROWSER_EVIDENCE) {
          await tab.locator('.device-list').screenshot({path:resolve(process.env.WIDGET_BROWSER_EVIDENCE,'legacy-cards-power.png')});
        }
      }
      console.log('PASS: linked power on, off, cached and pending at four widths');
    } else if (kind === 'home') {
      await tab.setViewportSize({width:320,height:620});
      const first = tab.locator('a.source').first();
      const light = await first.evaluate(el => getComputedStyle(el).backgroundColor);
      await tab.evaluate(() => {
        document.documentElement.className = 'dark';
        document.body.className = 'dark';
        const rows = structuredClone(window.records);
        rows[0].snapshot = { displayName: '家庭花园温室里的长名称控制器和自动化传感器',
          display: {image: 'https://invalid.example/evil.png'}, issues: [{path:'config',code:'INVALID_STRUCTURE'}] };
        rows[1].logicalDeviceId = 'already-registered';
        window.replaceCards(rows);
      });
      await first.getByText('待核对', {exact:true}).waitFor();
      await first.locator('img').evaluate(img => img.decode());
      const linked = tab.locator('a.source[href="/legacy-device-migration/devices/'+cards[1].sourceId+'"]');
      await linked.getByText('已注册', {exact:true}).waitFor();
      assert.equal(await tab.locator('a.source').count(),6);
      await tab.evaluate(() => window.replaceDirectory(['already-registered']));
      await linked.waitFor({state:'detached'});
      assert.equal(await tab.locator('a.source').count(),5);
      await tab.evaluate(() => window.replaceDirectory([]));
      await linked.getByText('已注册', {exact:true}).waitFor();
      assert.equal(await tab.locator('a.source').count(),6);
      assert.equal(await first.locator('img').getAttribute('src'),directory+'unknown.png');
      assert.notEqual(await first.evaluate(el => getComputedStyle(el).backgroundColor),light);
      assert.equal(await first.evaluate(el => el.scrollWidth <= el.clientWidth),true);
      assert.equal(await first.locator('.device-name').getAttribute('title'),'家庭花园温室里的长名称控制器和自动化传感器');
      await tab.keyboard.press('Tab');
      assert.ok(await first.evaluate(el => el === document.activeElement && getComputedStyle(el).outlineStyle !== 'none'));
      await tab.evaluate(() => window.replaceCards([]));
      await first.waitFor({state:'detached'});
      assert.equal(await tab.locator('app-legacy-device-grid').count(),0);
      console.log('PASS: dark theme, long name, untrusted artwork, keyboard focus, same-source update, delayed directory and removal');
    } else {
      // Exercise the sheet's own scroll area with a short viewport. Scrolling
      // the whole document could hide an unreachable final card in a modal.
      const sheetViewport = tab.locator('.sheet');
      for (const [width, height] of [[320, 620], [568, 320], [685, 320], [320, 620]]) {
        await tab.setViewportSize({width, height});
        const hit = await sheetViewport.evaluate(sheet => {
          const links = sheet.querySelectorAll('a.source');
          const reachable = el => {
            const b = el.getBoundingClientRect();
            const r = sheet.getBoundingClientRect();
            const x = b.left + b.width / 2, y = b.top + b.height / 2;
            return x >= r.left && x < r.right && y >= r.top && y < r.bottom
              && el.contains(document.elementFromPoint(x, y));
          };
          sheet.scrollTop = sheet.scrollHeight;
          const bottom = reachable(links[links.length - 1]);
          const scrolled = sheet.scrollTop > 0;
          sheet.scrollTop = 0;
          return { bottom, scrolled, first: reachable(links[0]), close: reachable(sheet.querySelector('header button')),
            fits: sheet.scrollWidth <= sheet.clientWidth + 1 && sheet.clientHeight <= innerHeight };
        });
        assert.ok(hit.bottom && hit.first && hit.close && hit.fits, JSON.stringify({width, height, hit}));
        if (height === 320) assert.ok(hit.scrolled, 'short landscape must exercise internal scrolling');
      }
      console.log('PASS: migration sheet first and last card and close after rotation');
      const linked = tab.locator('a.source[href="/legacy-device-migration/devices/'+cards[1].sourceId+'"]');
      await tab.evaluate(() => {
        const rows = structuredClone(window.records);
        rows[1].logicalDeviceId = 'already-registered';
        window.replaceCards(rows);
      });
      await linked.getByText('已注册', {exact:true}).waitFor();
      await tab.evaluate(() => window.replaceCards([]));
      await linked.waitFor({state:'detached'});
      await tab.getByRole('status').filter({hasText:'暂时无法核对这些设备'}).waitFor();
      console.log('PASS: picker registration update and unavailable sources');
    }
    await tab.close();
  }
  assert.deepEqual(failures,[]);
} finally {await browser.close();}
