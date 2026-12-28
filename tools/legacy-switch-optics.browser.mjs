// Offline component comparison. No device, App login, HTTP server or production output.
// node tools/legacy-switch-optics.browser.mjs --check-sources
// WIDGET_BROWSER_DRIVER / WIDGET_BROWSER_EXECUTABLE as in imported-layout-angular.browser.mjs.
// Set LEGACY_PUBLISH_ROOT to the blinker-app-legacy-publish checkout, then run
// node tools/legacy-switch-optics.browser.mjs --compare [--png]   (JSON stdout only).
// Add --parents to either command to use the same bundled photo and a live grid.
// Optional --coated selects the nontransparent card for a separate control.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const old = process.env.LEGACY_PUBLISH_ROOT;
assert.ok(old, 'Set LEGACY_PUBLISH_ROOT to the original publish checkout');
assert.notEqual(resolve(old), resolve(root));
const button = 'src/app/device/layouter2/widgets/widget-button/widget-button';
const tuning = 'src/app/core/services/ios261-glass-tuning.service';
const tile = 'src/app/device/imported-layout/';
const digest = data => createHash('sha256').update(data).digest('hex');
const read = file => readFileSync(file, 'utf8');
const parents = process.argv.includes('--parents');
const coated = process.argv.includes('--coated');
assert.ok(!coated || parents, '--coated requires --parents');
const wallpaper = 'assets/img/bg/f2.jpg';
const chromeImages = ['img/ui-theme/natural.jpg', 'img/ui-theme/dark.jpg'];
const iconFont = 'assets/ownfonts/original-layouter.woff2';
const layout = 'src/app/device/layouter2/layouter2';
const dynamic = dirname(layout) + '/widgets/parentDynamic.component';
const gridster = 'node_modules/angular-gridster2';
const sha256 = {};
for (const [side, base, extra] of [
  ['published', old, [tuning + '.ts', 'src/theme/liquid-glass.scss', 'src/app/app.component.html',
    dirname(button) + '/toggle-interaction-policy.ts']],
  ['current', root, ['original-tile.ts', 'original-tile.html', 'original-tile.scss',
    'original-switch-motion.ts', 'original-switch-optics.ts'].map(f => tile + f)],
]) {
  sha256[side] = Object.fromEntries([...['.ts', '.html', '.scss'].map(ext => button + ext), ...extra]
    .map(file => [file, digest(readFileSync(resolve(base, file)))]));
}
const defs = read(resolve(old, 'src/app/app.component.html'))
  .match(/<filter id="blinker-optical-refraction-thick"[\s\S]*?<\/filter>/)?.[0];
assert.ok(defs?.includes('blinker-thick-refraction-displacement'));
// The legacy checkout has a v12 lock, not a runnable v12 installation. Keep
// the layout engine constant. Do not pass this off as a historical APK run.
function parentSources() {
  const source = file => read(resolve(old, file));
  const pin = (side, base, files) => {
    for (const file of files) sha256[side][file] = digest(readFileSync(resolve(base, file)));
  };
  pin('published', old, ['package-lock.json', 'src/' + wallpaper, 'src/theme/variables.scss',
    'src/app/device/device.page.scss', layout + '.ts', layout + '.html', layout + '.scss',
    dynamic + '.html', dynamic + '.scss']);
  pin('current', root, [...[wallpaper, iconFont, ...chromeImages].map(name => 'public/' + name),
    'src/app/device/device.page.scss', 'src/theme/ui-theme.scss',
    'src/app/device/v2/device-v2.page.scss', 'src/app/device/v2/device-v2.page.html',
    gridster + '/package.json', gridster + '/fesm2022/angular-gridster2.mjs',
    ...['original-board.ts', 'original-board.html', 'original-board.scss', 'original-board-layers.ts',
      'imported-layout.ts', 'imported-layout.html', 'imported-layout.scss', 'original-backdrop.directive.ts',
      'original-binding.ts', 'imported-document.ts'].map(file => tile + file)]);
  assert.equal(sha256.published['src/' + wallpaper], sha256.current['public/' + wallpaper]);
  const legacyLock = JSON.parse(source('package-lock.json')).packages[gridster].version;
  const sharedRuntime = JSON.parse(read(resolve(root, gridster + '/package.json'))).version;
  assert.deepEqual([legacyLock, sharedRuntime], ['12.1.1', '22.0.0']);
  const html = source(layout + '.html');
  const end = html.indexOf('<div class="layout-marquee"');
  assert.ok(end > 0);
  const board = html.slice(0, end)
    .replace(/<div class="layout-selection-surface"[\s\S]*?<\/div>/, '');
  const control = source(dynamic + '.html').match(/<widget-button [^>]*><\/widget-button>/)?.[0];
  assert.ok(control && board.includes('<widget-dynamic') && board.includes('</gridster>') &&
    board.includes('widget-kind-button') && !board.includes('layout-selection-surface'));
  const globals = source('src/theme/variables.scss');
  const rules = ['device-bg', 'device-box', 'widget'].map(name => {
    const block = globals.split('[' + name + '] {')[1]?.split('}')[0];
    assert.ok(block && !block.includes('{'));
    return ':root [' + name + '] {' + block + '}';
  }).join('\n');
  // Project the read-only layout dimensions from the published source. Never
  // run its device callbacks, edit handlers, or account/service initialization.
  const code = source(layout + '.ts');
  const dimensions = code.match(/options: GridsterConfig = \{([\s\S]*?)draggable:/)?.[1];
  assert.ok(dimensions?.includes('gridType: GridType.ScrollVertical'));
  const options = {};
  for (const [key, value] of Object.entries({ margin: 5, gridCols: 8, defaultMaxRows: 40,
    maxWidgetRows: 8, normalLayerIndex: 1, topLayerIndex: 2, temporaryDragLayerIndex: 3 })) {
    assert.ok(code.includes(key + ' = ' + value + ';'), 'Recheck layout constant ' + key);
    options[key] = value;
  }
  return { board, control, rules, dimensions, options, info: {
    legacyLock, sharedRuntime, wallpaper, bg: coated ? 0 : 2,
    scope: 'Published non-edit layouter2 markup + button vs current ImportedLayout. Inert Ionic shells, common Gridster runtime; not old APK/device evidence.',
  } };
}
const parent = parents ? parentSources() : undefined;
if (process.argv[2] === '--check-sources') {
  console.log(JSON.stringify({ stage: 'sources-only', sha256, parents: parent?.info }));
  process.exit(0);
}
assert.equal(process.argv[2], '--compare');
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.WIDGET_BROWSER_DRIVER || 'playwright');
const { build } = require('esbuild');
const sass = createRequire(require.resolve('@angular/build/package.json'))('sass');
const css = file => sass.compile(file, { logger: sass.Logger.silent, loadPaths: [resolve(root, 'node_modules')] }).css;

function parentEntry(published) {
  const widget = { type: 'btn', key: 'lamp', mode: 1, lstyle: 3, cols: 2, rows: 2,
    x: 3, y: 6, t0: '', clr: '#34c759', swi: 'off', bg: parent.info.bg };
  const config = { headerColor: 'transparent', headerStyle: 'dark', background: { img: wallpaper, isFull: true } };
  const styles = file => JSON.stringify(css(resolve(published ? old : root, file)));
  if (published) return `
    import { CommonModule } from '@angular/common';
    import { Gridster, GridsterItem, GridType, DisplayGrid } from 'angular-gridster2';
    @Component({selector:'widget-dynamic', standalone:true, imports:[CommonModule,WidgetButtonComponent],
      inputs:['widget','device','resizeEvent','isDemo'], template:${JSON.stringify(parent.control)},
      styles:[${styles(dynamic + '.scss')}]})
    class DynamicButton {}
    @Component({selector:'layouter2', standalone:true, imports:[CommonModule,Gridster,GridsterItem,DynamicButton],
      template:${JSON.stringify(parent.board)}, styles:[${styles(layout + '.scss')}]})
    class PublishedBoard {
      ${Object.entries(parent.options).map(([name, value]) => name + '=' + value + ';').join(' ')}
      options={${parent.dimensions} draggable:{enabled:false}, resizable:{enabled:false}, pushItems:false, swap:false };
      device={ deviceName:'fixture', data:{lamp:'off'} };
      dashboard=[${JSON.stringify(widget)}]; config=${JSON.stringify(config)};
      previewOnly=false; hasActiveSelection=false; isSelectionDimmed(){return false}
      onGridClick(){command()}
    }
    @Component({selector:'app-device', standalone:true, imports:[PublishedBoard], schemas:[NO_ERRORS_SCHEMA],
      template:'<ion-content><layouter2></layouter2></ion-content>', styles:[${styles('src/app/device/device.page.scss')}]})
    class Comparison {}
    bootstrapApplication(Comparison).catch(e => {throw e});
  `;
  return `
    import { ImportedLayoutComponent } from './${tile}imported-layout';
    import { DataService } from './src/app/core/services/data.service';
    @Component({selector:'app-device-v2-page', standalone:true, imports:[ImportedLayoutComponent],
      schemas:[NO_ERRORS_SCHEMA], styles:[${styles('src/app/device/v2/device-v2.page.scss')}],
      template:'<ion-content><main class="v2-content original-content">' +
        '<app-imported-layout [record]="record" [devicePage]="true" [connected]="true" [editable]="false" ' +
        '[controlEnabled]="true" controlScope="fixture" [endpoints]="endpoints" (control)="command()"/>' +
        '</main></ion-content>'})
    class DeviceCanvas {
      record={sourceCollection:'diy_devices', sourceId:'fixture', logicalDeviceId:'lamp',
        snapshot:{displayName:'Fixture', layout:{format:'layouter',data:{version:'2.0.0',
          config:${JSON.stringify(config)},dashboard:[${JSON.stringify(widget)}]}}}};
      endpoints=[{id:1, key:'lamp', role:'property', valueType:'boolean', readable:true, writable:true,
        manifestKind:0, manifestType:0, value:false}];
      command=command;
    }
    @Component({selector:'app-device', standalone:true, imports:[DeviceCanvas, OriginalSwitchOpticsComponent],
      styles:[${styles('src/app/device/device.page.scss')}],
      template:'<bl-original-switch-optics/><app-device-v2-page/>'})
    class Comparison {}
    bootstrapApplication(Comparison, {providers:[
      {provide:DataService, useValue:{sessionEpoch:1, auth:null}},
      {provide:NativeService, useValue:{vibrate:command}},
      {provide:LayouterService, useValue:{send:command}}
    ]}).catch(e=>{throw e});
  `;
}

async function bundle(published) {
  const imports = published ? 'WidgetButtonComponent' : 'OriginalSwitchOpticsComponent, OriginalTileComponent';
  const template = published
    ? '<widget-button [device]="device" [widget]="widget"></widget-button>'
    : '<bl-original-switch-optics/><app-original-tile [widget]="widget" [value]="false" [interactive]="true" (tileCommand)="command()"/>';
  const entry = `
    import '@angular/compiler';
    import { Component, Renderer2, inject, NO_ERRORS_SCHEMA } from '@angular/core';
    import { bootstrapApplication } from '@angular/platform-browser';
    import { WidgetButtonComponent } from 'switch-under-test';
    window.commands = 0;
    const command = () => { window.commands++; };
    ${published ? `
      import { Ios261GlassTuningService } from 'src/app/core/services/ios261-glass-tuning.service';
      const tuning = new Ios261GlassTuningService(document);
      tuning.init();
      const factory = () => new WidgetButtonComponent(inject(Renderer2), {vibrate: command},
        {send: command}, {navigate: command}, tuning, document);
    ` : `
      import { OriginalTileComponent } from './${tile}original-tile';
      import { OriginalSwitchOpticsComponent } from './${tile}original-switch-optics';
      import { NativeService } from './src/app/core/services/native.service';
      import { LayouterService } from './src/app/device/layouter.service';
      const factory = () => new WidgetButtonComponent(inject(Renderer2), inject(NativeService), inject(LayouterService));
    `}
    Object.defineProperty(WidgetButtonComponent, 'ɵfac', {value: factory});
    ${parents ? parentEntry(published) : `
    @Component({ selector:'compare-root', standalone:true, imports:[${imports}], template:${JSON.stringify(template)} })
    class Comparison {
      widget = { type:'btn', key:'lamp', mode:1, lstyle:3, cols:2, rows:2, x:0, y:0, t0:'', clr:'#34c759', swi:'off' };
      device = { deviceName:'fixture', data:{lamp:'off'} };
      command = command;
    }
    bootstrapApplication(Comparison).catch(error => { throw error; });
    `}
  `;
  const buildButton = resolve(published ? old : root, button + '.ts');
  const result = await build({
    absWorkingDir: root, nodePaths: [resolve(root, 'node_modules')], tsconfig: 'tsconfig.app.json',
    bundle: true, write: false, platform: 'browser', format: 'iife', target: 'chrome120', logLevel: 'silent',
    stdin: { contents: entry, loader: 'ts', resolveDir: root },
    plugins: [{ name: 'switch-resources', setup(b) {
      b.onResolve({ filter: /^switch-under-test$/ }, () => ({ path: buildButton }));
      if (published) {
        b.onResolve({ filter: /^src\/app\/core\/services\/ios261-glass-tuning\.service$/ },
          () => ({ path: resolve(old, tuning + '.ts') }));
        // Timer navigation is outside the press preview. Fail if it is reached.
        b.onResolve({ filter: /^src\/app\/core\/functions\/func$/ }, () => ({ path: 'timer', namespace: 'blocked' }));
        b.onLoad({ filter: /.*/, namespace: 'blocked' }, () => ({ contents: 'export function deviceName12(){throw Error("timer navigation")}' }));
      }
      b.onLoad({ filter: /[\\/]src[\\/].*\.ts$/ }, ({ path }) => {
        if (path.includes('node_modules')) return;
        const local = name => resolve(dirname(path), name);
        let contents = read(path)
          .replace(/templateUrl:\s*['"](.+?)['"]/g, (_, name) => 'template:' + JSON.stringify(read(local(name))))
          .replace(/styleUrls:\s*\[\s*['"](.+?)['"]\s*\]/g, (_, name) => 'styles:[' + JSON.stringify(css(local(name))) + ']')
          .replace(/styleUrl:\s*['"](.+?)['"]/g, (_, name) => 'styles:[' + JSON.stringify(css(local(name))) + ']');
        // The publish tree uses NgModule scope. Supply only that scope for JIT.
        if (published && resolve(path) === buildButton) {
          contents = "import {CommonModule} from '@angular/common';\n" +
            contents.replace('@Component({', '@Component({standalone:true, imports:[CommonModule],');
        }
        return { loader: 'ts', contents };
      });
    } }],
  });
  return result.outputFiles[0].text;
}

const viewport = { width: 360, height: 640 };
const dpr = 3;
const clip = { x: 120, y: parents ? 289 : 272, width: 120, height: 96 };
const background = 'repeating-linear-gradient(117deg, #a3c7e2 0 8px, #e3bcaa 8px 12px, #4b997f 12px 24px)';
const origin = 'http://127.0.0.1/';
const phases = [0.45, 0.9];

// A fixed, real Gridster slot (3,6) with an actual image, not a CSS approximation
// of the switch or a screenshot. The legacy Ionic header is absent: align only
// its relative device-box to the measured modern header, never scale the lens.
async function parentGeometry(page, reference) {
  await page.waitForFunction(() => {
    const img = document.querySelector('[device-bg] img,.device-bg img');
    const item = document.querySelector('gridster-item');
    return img?.naturalWidth && getComputedStyle(img).visibility === 'visible' &&
      item?.offsetWidth > 0 && !item.getAnimations().length &&
      document.querySelector('.toggle-box')?.getBoundingClientRect().width > 0;
  });
  const before = await page.evaluate(async target => {
    const image = document.querySelector('[device-bg] img,.device-bg img');
    await image.decode();
    const rect = document.querySelector('.toggle-box').getBoundingClientRect();
    const offset = target ? target[1] - rect.y : 0;
    if (target) {
      const box = document.querySelector('[device-box]');
      if (getComputedStyle(box).position !== 'relative' || Math.abs(offset) > 60)
        throw Error('Unexpected device header geometry');
      box.style.top = offset + 'px';
      await Promise.all(box.getAnimations().map(a => a.finished));
    }
    return { rawTrack:[rect.x, rect.y, rect.width, rect.height], headerOffset:offset };
  }, reference?.track);
  const geometry = await page.evaluate(() => {
    const bounds = el => {
      const r = el.getBoundingClientRect();
      return [r.x, r.y, r.width, r.height];
    };
    const img = document.querySelector('[device-bg] img,.device-bg img');
    const ancestry = [];
    for (let el = document.querySelector('.toggle-box'); el; el = el.parentElement) {
      const { transform, isolation, filter, backdropFilter, backgroundColor, overflow, contain,
        opacity, zoom, zIndex, clipPath, willChange } = getComputedStyle(el);
      ancestry.push({ tag:el.localName, rect:bounds(el), transform, isolation, filter,
        backdropFilter, backgroundColor, overflow, contain, opacity, zoom, zIndex, clipPath, willChange });
    }
    return { ancestry, photo:bounds(img), photoSrc:img.getAttribute('src'),
      card:bounds(document.querySelector('gridster-item')) };
  });
  assert.deepEqual(geometry.photo, [0, 0, viewport.width, viewport.height]);
  assert.equal(geometry.photoSrc, wallpaper);
  assert.ok(geometry.ancestry.some(node => node.tag === 'gridster-item' && node.transform !== 'none'));
  assert.ok(geometry.ancestry.some(node => node.tag === (reference ? 'widget-dynamic' : 'app-original-board')));
  return { ...before, ...geometry };
}

async function capture(browser, published, js, theme, size, reference) {
  const context = await browser.newContext({ viewport, deviceScaleFactor: dpr, serviceWorkers: 'block', reducedMotion: 'no-preference' });
  const failures = [];
  try {
    const shell = parents ? '' : '<div id="scene"><compare-root></compare-root></div>';
    const html = `<!doctype html><html ${published ? 'data-blinker-theme="glass-ios26" data-blinker-variant="ios26.1"' : ''}>
      <meta charset="utf-8"><style>${theme}
        *, *::before, *::after {box-sizing:border-box}
        body {margin:0}
        ${parents ? 'html,body,app-device,ion-content{display:block;width:100%;height:100%}' : `
        #scene {position:fixed;inset:0;display:grid;place-items:center;background:${background}}
        compare-root {display:block;width:${size}px;height:${size}px}
        compare-root > widget-button, widget-button [widget] {display:block;position:relative;width:100%;height:100%}
        `}
      </style><body>
      ${published ? '<svg width="0" height="0" class="blinker-liquid-filter-defs"><defs>' + defs + '</defs></svg>' : ''}
      <app-device>${shell}</app-device></body></html>`;
    await context.route('**/*', route => {
      const request = route.request();
      if (request.isNavigationRequest() && request.url() === origin)
        return route.fulfill({ contentType: 'text/html', body: html });
      if (parents && request.url() === origin + wallpaper)
        return route.fulfill({ contentType:'image/jpeg', path:resolve(published ? old : root, published ? 'src' : 'public', wallpaper) });
      if (parents && !published) {
        const image = chromeImages.find(name => request.url() === origin + name);
        if (image) return route.fulfill({ contentType:'image/jpeg', path:resolve(root, 'public', image) });
        if (request.url() === origin + iconFont)
          return route.fulfill({ contentType:'font/woff2', path:resolve(root, 'public', iconFont) });
      }
      failures.push('Unexpected ' + request.resourceType());
      return route.abort();
    });
    const page = await context.newPage();
    page.setDefaultTimeout(6000);
    page.on('pageerror', error => failures.push(error.message));
    page.on('console', message => { if (message.type() === 'error') failures.push(message.text().slice(0, 240)); });
    await page.goto(origin);
    await page.addScriptTag({ content: js });
    await page.waitForFunction(() => document.querySelector('#blinker-thick-refraction-displacement')
      ?.getAttribute('href')?.startsWith('data:image/png') && document.querySelector('.toggle-box'));
    const maps = await page.evaluate(async () => {
      const filter = document.querySelector('#blinker-thick-refraction-map').parentElement;
      const images = await Promise.all([...filter.querySelectorAll('feImage')].map(async el => {
        const image = new Image();
        image.src = el.getAttribute('href');
        await image.decode();
        return { id: el.id, width: image.naturalWidth, height: image.naturalHeight, png: image.src.split(',')[1] };
      }));
      return { id: filter.id, region: ['x','y','width','height'].map(name => filter.getAttribute(name)),
        scale: filter.querySelector('feDisplacementMap').getAttribute('scale'), images };
    });
    assert.equal(maps.images.length, 2);
    maps.images = maps.images.map(({png, ...info}) => ({ ...info, sha256: digest(Buffer.from(png, 'base64')) }));
    // Match actual layout, including each implementation's own ResizeObserver.
    const layers = parents ? await parentGeometry(page, reference) : undefined;
    if (!parents) await page.waitForFunction(size => {
      const box = document.querySelector('.toggle-box').getBoundingClientRect();
      return Math.abs(box.width - 60 * size / 100) < 0.01 && Math.abs(box.height - 30 * size / 100) < 0.01;
    }, size);
    const setup = await page.evaluate(() => {
      const rect = document.querySelector('.toggle-box').getBoundingClientRect();
      return { width: innerWidth, height: innerHeight, dpr: devicePixelRatio, zoom: visualViewport.scale,
        scene: document.querySelector('#scene') ? getComputedStyle(document.querySelector('#scene')).backgroundImage
          : document.querySelector('[device-bg] img,.device-bg img').getAttribute('src'),
        track: [rect.x, rect.y, rect.width, rect.height] };
    });
    assert.equal(setup.zoom, 1);
    assert.equal(setup.dpr, dpr);
    if (parents) {
      const [x, y, w, h] = setup.track;
      assert.ok(Math.abs(x + w / 2 - 180) < 1 && Math.abs(y + h / 2 - 337) < 1 && w > 36 && h > 18);
    }
    const frames = [];
    const screenshot = async () => {
      const png = await page.screenshot({ type: 'png', clip, scale: 'device' });
      assert.equal(png.readUInt32BE(16), clip.width * dpr);
      assert.equal(png.readUInt32BE(20), clip.height * dpr);
      return { sha256: digest(png), png: png.toString('base64') };
    };
    const shoot = async (phase, details) => {
      const frame = { phase, ...details, ...await screenshot() };
      frames.push(frame);
      if (!parents || phase !== 'outbound-0.9') return;
      // Keep the same frozen CSS timeline. Each control changes a single ancestor
      // property, then restores it before the next; a final repeat measures noise.
      frame.controls = {};
      const changes = published ? [['gridster-item', 'auto']] :
        [['app-device', 'auto'], ['.device-page', 'auto'], ['app-original-board', 'auto'], ['gridster-item', 'isolate']];
      changes.push(['gridster-item', 'position'], [null, 'repeat']);
      for (const [selector, mode] of changes) {
        const control = await page.evaluate(([selector, mode]) => {
          const el = selector && document.querySelector(selector);
          const saved = el?.getAttribute('style');
          if (mode === 'position') {
            const computed = getComputedStyle(el);
            const matrix = new DOMMatrixReadOnly(computed.transform);
            if (!matrix.is2D || matrix.a !== 1 || matrix.d !== 1 || matrix.b || matrix.c || !matrix.e || !matrix.f)
              throw Error('Expected only Gridster translation');
            const left = parseFloat(computed.left) + matrix.e;
            const top = parseFloat(computed.top) + matrix.f;
            Object.assign(el.style, {transition:'none', transform:'none', left:left+'px', top:top+'px'});
            if (getComputedStyle(el).transform !== 'none') throw Error('Grid translation still active');
          } else if (el) {
            if (getComputedStyle(el).isolation === mode) throw Error('Isolation already ' + mode);
            el.style.isolation = mode;
            if (getComputedStyle(el).isolation !== mode) throw Error('Isolation did not change');
          }
          const box = query => {
            const r = document.querySelector(query).getBoundingClientRect();
            return [r.x, r.y, r.width, r.height];
          };
          return { saved, card:box('gridster-item'), track:box('.toggle-box'),
            lens:box('.toggle-glass-lens'), photo:box('[device-bg] img,.device-bg img') };
        }, [selector, mode]);
        try {
          assert.deepEqual(control.card, layers.card);
          assert.deepEqual(control.track, setup.track);
          assert.deepEqual(control.photo, layers.photo);
          assert.deepEqual(control.lens, details.lens);
          frame.controls[selector ? selector + ':' + mode : mode] = await screenshot();
        } finally {
          if (selector) await page.evaluate(([selector, saved]) => {
            const el = document.querySelector(selector);
            if (saved === null) el.removeAttribute('style'); else el.setAttribute('style', saved);
            // Finish any Gridster positional transition caused by restoring the inline style.
            for (const a of el.getAnimations()) if (a.transitionProperty) a.finish();
          }, [selector, control.saved]);
        }
      }
    };
    await shoot('idle', {});
    // Keep the real pointerdown and CSS motion. Hold the JS checkpoint timer
    // while sampling CSS on the compositor timeline, without committing a click.
    const time = new Date('2026-01-01T00:00:00Z');
    await page.clock.install({time});
    await page.clock.pauseAt(new Date(time.getTime() + 2000));
    const [x, y, width, height] = setup.track;
    await page.mouse.move(x + width / 2, y + height / 2);
    await page.mouse.down();
    await page.clock.runFor(50);
    for (const fraction of phases) {
      const details = await page.evaluate(async ({ fraction, published }) => {
        const track = document.querySelector('.toggle-box');
        const lens = track.querySelector('.toggle-glass-lens');
        const thumb = track.querySelector('.toggle-inner');
        if (!(published ? track.classList.contains('toggle-phase-outbound') :
          track.closest('widget-button').dataset.flight === 'outbound')) throw Error('Missing outbound preview');
        const animations = track.getAnimations({subtree:true});
        for (const animation of animations) {
          if (!animation.animationName) { animation.finish(); continue; }
          animation.pause();
          animation.currentTime = Number(animation.effect.getComputedTiming().duration) * fraction;
        }
        await Promise.all(animations.map(a => a.ready));
        const motion = [lens, thumb].map(element => {
          const animation = animations.find(a => a.effect.target === element && a.animationName);
          if (!animation) throw Error('No CSS animation on ' + element.className);
          return { name: animation.animationName, duration: animation.effect.getComputedTiming().duration, ms: animation.currentTime };
        });
        const style = getComputedStyle(lens);
        const rect = lens.getBoundingClientRect();
        return { motion, lens: [rect.x, rect.y, rect.width, rect.height], opacity: style.opacity,
          radius: style.borderRadius, clipping: style.clipPath, backdrop: style.backdropFilter,
          color: getComputedStyle(track).backgroundColor, transform: style.transform };
      }, { fraction, published });
      assert.ok(details.backdrop.includes('#' + maps.id));
      assert.ok(details.lens[2] > 0 && Number(details.opacity) > 0);
      assert.match(details.motion[0].name, /ios261-toggle-outbound-right$/);
      assert.match(details.motion[1].name, /ios261-toggle-ui-lift$/);
      await shoot('outbound-' + fraction, details);
    }
    assert.equal(await page.evaluate(() => window.commands), 0);
    assert.deepEqual(failures, []);
    return { setup, maps, frames, layers };
  } catch (error) {
    if (failures.length) console.error(failures);
    throw error;
  } finally {
    await context.close();
  }
}

// Compare decoded screenshot pixels, not the byte encoding of a PNG.
async function pixels([a, b, area]) {
  const images = await Promise.all([a, b].map(async png => {
    const image = new Image();
    image.src = 'data:image/png;base64,' + png;
    await image.decode();
    return image;
  }));
  const canvas = document.createElement('canvas');
  canvas.width = images[0].naturalWidth;
  canvas.height = images[0].naturalHeight;
  const ctx = canvas.getContext('2d', {willReadFrequently:true});
  const [one, two] = images.map(img => {
    ctx.drawImage(img, 0, 0);
    return ctx.getImageData(0, 0, canvas.width, canvas.height).data;
  });
  let changed = 0, peak = 0, sum = 0;
  const lensBox = area ? { changed: 0, peak: 0 } : undefined;
  let xMin = canvas.width, xMax = -1, yMin = canvas.height, yMax = -1;
  for (let i = 0; i < one.length; i += 4) {
    let max = 0;
    for (let j = i; j < i + 3; j++) {
      const d = Math.abs(one[j] - two[j]);
      max = Math.max(max, d);
      sum += d;
    }
    if (!max) continue;
    changed++;
    peak = Math.max(peak, max);
    const x = (i / 4) % canvas.width, y = Math.floor(i / 4 / canvas.width);
    if (area && x >= area[0] && x < area[2] && y >= area[1] && y < area[3]) {
      lensBox.changed++;
      lensBox.peak = Math.max(lensBox.peak, max);
    }
    xMin = Math.min(xMin, x); yMin = Math.min(yMin, y);
    xMax = Math.max(xMax, x); yMax = Math.max(yMax, y);
  }
  return { changed, peak, lensBox, mean: sum / (3 * canvas.width * canvas.height),
    bounds: changed ? [xMin, yMin, xMax, yMax] : null };
}

const publishedJs = await bundle(true);
const currentJs = await bundle(false);
const publishedCss = css(resolve(old, 'src/theme/liquid-glass.scss'));
const browser = await chromium.launch({
  args: ['--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND'],
  ...(process.env.WIDGET_BROWSER_EXECUTABLE ? {executablePath:process.env.WIDGET_BROWSER_EXECUTABLE} : {}),
});
try {
  const results = [];
  for (const size of (parents ? ['grid'] : [100, 80])) {
    const current = parents ? await capture(browser, false, currentJs, '', size) : undefined;
    const published = await capture(browser, true, publishedJs, (parent?.rules ?? '') + publishedCss, size, current?.setup);
    const modern = current ?? await capture(browser, false, currentJs, '', size);
    assert.deepEqual(modern.setup, published.setup, 'Unmatched track or viewport');
    if (parents) {
      assert.deepEqual(modern.layers.card, published.layers.card, 'Unmatched card');
      assert.deepEqual(modern.maps.images, published.maps.images, 'Unmatched optical maps');
      assert.equal(modern.maps.scale, published.maps.scale);
      assert.deepEqual(modern.maps.region, published.maps.region);
    }
    const differences = [];
    const decoder = await browser.newPage();
    try {
      for (const [i, a] of published.frames.entries()) {
        const b = modern.frames[i];
        assert.equal(a.phase, b.phase);
        assert.deepEqual(a.motion?.map(m => m.ms), b.motion?.map(m => m.ms), 'Unmatched phase times');
        let area;
        if (parents && a.lens) {
          assert.deepEqual(a.lens, b.lens, 'Unmatched lens position');
          const [x,y,w,h] = a.lens;
          area = [(x-clip.x)*dpr, (y-clip.y)*dpr, (x+w-clip.x)*dpr, (y+h-clip.y)*dpr];
          assert.ok(area[0] >= 0 && area[1] >= 0 && area[2] <= clip.width*dpr && area[3] <= clip.height*dpr);
        }
        differences.push({ phase: a.phase, ...await decoder.evaluate(pixels, [a.png, b.png, area]) });
        for (const base of [a,b]) {
          for (const changed of Object.values(base.controls ?? {})) {
            changed.vsUnmodified = await decoder.evaluate(pixels, [base.png, changed.png, area]);
            if (!process.argv.includes('--png')) delete changed.png;
          }
        }
        if (!process.argv.includes('--png')) { delete a.png; delete b.png; }
      }
    } finally {
      await decoder.close();
    }
    results.push({ size, published, current: modern, differences });
  }
  console.log(JSON.stringify({ stage:parents ? 'grid-comparison' : 'component-comparison',
    parents: parent?.info, browser:browser.version(), sha256, clip, results }));
} finally {
  await browser.close();
}
