// Offline component comparison. No device, App login, HTTP server or production output.
// node tools/legacy-switch-optics.browser.mjs --check-sources
// WIDGET_BROWSER_DRIVER / WIDGET_BROWSER_EXECUTABLE as in imported-layout-angular.browser.mjs.
// Set LEGACY_PUBLISH_ROOT to the blinker-app-legacy-publish checkout, then run
// node tools/legacy-switch-optics.browser.mjs --compare [--png]   (JSON stdout only).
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
if (process.argv[2] === '--check-sources') {
  console.log(JSON.stringify({ stage: 'sources-only', sha256 }));
  process.exit(0);
}
assert.equal(process.argv[2], '--compare');
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.WIDGET_BROWSER_DRIVER || 'playwright');
const { build } = require('esbuild');
const sass = createRequire(require.resolve('@angular/build/package.json'))('sass');
const css = file => sass.compile(file, { logger: sass.Logger.silent, loadPaths: [resolve(root, 'node_modules')] }).css;

async function bundle(published) {
  const imports = published ? 'WidgetButtonComponent' : 'OriginalSwitchOpticsComponent, OriginalTileComponent';
  const template = published
    ? '<widget-button [device]="device" [widget]="widget"></widget-button>'
    : '<bl-original-switch-optics/><app-original-tile [widget]="widget" [value]="false" [interactive]="true" (tileCommand)="command()"/>';
  const entry = `
    import '@angular/compiler';
    import { Component, Renderer2, inject } from '@angular/core';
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
    @Component({ selector:'compare-root', standalone:true, imports:[${imports}], template:${JSON.stringify(template)} })
    class Comparison {
      widget = { type:'btn', key:'lamp', mode:1, lstyle:3, cols:2, rows:2, x:0, y:0, t0:'', clr:'#34c759', swi:'off' };
      device = { deviceName:'fixture', data:{lamp:'off'} };
      command = command;
    }
    bootstrapApplication(Comparison).catch(error => { throw error; });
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
const clip = { x: 120, y: 272, width: 120, height: 96 };
const background = 'repeating-linear-gradient(117deg, #a3c7e2 0 8px, #e3bcaa 8px 12px, #4b997f 12px 24px)';
const origin = 'http://127.0.0.1/';
const phases = [0.45, 0.9];

async function capture(browser, published, js, theme, size) {
  const context = await browser.newContext({ viewport, deviceScaleFactor: dpr, serviceWorkers: 'block', reducedMotion: 'no-preference' });
  const failures = [];
  try {
    const html = `<!doctype html><html ${published ? 'data-blinker-theme="glass-ios26" data-blinker-variant="ios26.1"' : ''}>
      <meta charset="utf-8"><style>${theme}
        *, *::before, *::after {box-sizing:border-box}
        body {margin:0}
        #scene {position:fixed;inset:0;display:grid;place-items:center;background:${background}}
        compare-root {display:block;width:${size}px;height:${size}px}
        compare-root > widget-button, widget-button [widget] {display:block;position:relative;width:100%;height:100%}
      </style><body>
      ${published ? '<svg width="0" height="0" class="blinker-liquid-filter-defs"><defs>' + defs + '</defs></svg>' : ''}
      <app-device><div id="scene"><compare-root></compare-root></div></app-device></body></html>`;
    await context.route('**/*', route => route.request().isNavigationRequest() && route.request().url() === origin
      ? route.fulfill({ contentType: 'text/html', body: html }) : route.abort());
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
    await page.waitForFunction(size => {
      const box = document.querySelector('.toggle-box').getBoundingClientRect();
      return Math.abs(box.width - 60 * size / 100) < 0.01 && Math.abs(box.height - 30 * size / 100) < 0.01;
    }, size);
    const setup = await page.evaluate(() => {
      const rect = document.querySelector('.toggle-box').getBoundingClientRect();
      return { width: innerWidth, height: innerHeight, dpr: devicePixelRatio, zoom: visualViewport.scale,
        scene: getComputedStyle(document.querySelector('#scene')).backgroundImage,
        track: [rect.x, rect.y, rect.width, rect.height] };
    });
    assert.equal(setup.zoom, 1);
    assert.equal(setup.dpr, dpr);
    const frames = [];
    const shoot = async (phase, details) => {
      const png = await page.screenshot({ type: 'png', clip, scale: 'device' });
      assert.equal(png.readUInt32BE(16), clip.width * dpr);
      assert.equal(png.readUInt32BE(20), clip.height * dpr);
      frames.push({phase, ...details, sha256: digest(png), png: png.toString('base64')});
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
    return { setup, maps, frames };
  } catch (error) {
    if (failures.length) console.error(failures);
    throw error;
  } finally {
    await context.close();
  }
}

// Compare decoded screenshot pixels, not the byte encoding of a PNG.
async function pixels([a, b]) {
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
    xMin = Math.min(xMin, x); yMin = Math.min(yMin, y);
    xMax = Math.max(xMax, x); yMax = Math.max(yMax, y);
  }
  return { changed, peak, mean: sum / (3 * canvas.width * canvas.height),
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
  for (const size of [100, 80]) {
    const published = await capture(browser, true, publishedJs, publishedCss, size);
    const current = await capture(browser, false, currentJs, '', size);
    assert.deepEqual(current.setup, published.setup, 'Unmatched track or viewport');
    const differences = [];
    const decoder = await browser.newPage();
    try {
      for (const [i, a] of published.frames.entries()) {
        const b = current.frames[i];
        assert.equal(a.phase, b.phase);
        assert.deepEqual(a.motion?.map(m => m.ms), b.motion?.map(m => m.ms), 'Unmatched phase times');
        differences.push({ phase: a.phase, ...await decoder.evaluate(pixels, [a.png, b.png]) });
        if (!process.argv.includes('--png')) { delete a.png; delete b.png; }
      }
    } finally {
      await decoder.close();
    }
    results.push({ size, published, current, differences });
  }
  console.log(JSON.stringify({ stage:'component-comparison', browser:browser.version(), sha256, clip, results }));
} finally {
  await browser.close();
}
