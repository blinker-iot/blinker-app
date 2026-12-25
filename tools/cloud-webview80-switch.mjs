// Chromium 80, intercepted localhost assets only. Exercise the unmodified AOT
// board and listen at its @Output boundary. No transport or device is attached.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

function findChunks(bundle, checked) {
  const runtime = [], board = [];
  for (const name of fs.readdirSync(bundle).filter(n => /^chunk-[\w-]+\.js$/.test(n))) {
    const js = fs.readFileSync(checked(path.join(bundle, name)), 'utf8');
    if (js.includes('selectors:[["app-original-board"]]')) board.push(name);
    if (js.includes('ng-version') && js.includes('{rootComponent:')) runtime.push(name);
  }
  assert.equal(board.length, 1, 'expected one OriginalBoard chunk');
  assert.equal(runtime.length, 1, 'expected one Angular runtime');
  return { board: board[0], runtime: runtime[0] };
}

async function mount({ board, runtime }) {
  // Resolve the public bootstrapApplication export and the exact selector.
  // Export aliases change between builds. Never patch application modules.
  const core = await import(location.origin + '/' + runtime);
  const widgets = await import(location.origin + '/' + board);
  const boot = Object.values(core).filter(f => typeof f === 'function' && f.length === 3 &&
    /\{rootComponent:\w+\}/.test(Function.prototype.toString.call(f)));
  const original = Object.values(widgets).filter(f => typeof f === 'function' &&
    f.ɵcmp?.selectors?.[0]?.[0] === 'app-original-board');
  if (boot.length !== 1 || original.length !== 1 || document.querySelector('app-original-board')) {
    throw new Error('AOT board or bootstrap missing or ambiguous');
  }
  const parent = document.createElement('section');
  parent.id = 'switch-fixture';
  parent.style.cssText = 'position:fixed;top:10px;left:0;width:100%;padding:18px;box-sizing:border-box;background:#f5f5f5;z-index:100000';
  const host = parent.appendChild(document.createElement('app-original-board'));
  document.body.appendChild(parent);
  const app = await boot[0](original[0]);
  const ref = app.components[0];
  if (ref.location.nativeElement !== host) throw new Error('OriginalBoard mounted at wrong host');
  const cells = Array.from({ length: 8 }, (_, i) => {
    const grid = { x: (i % 4) * 2, y: i < 4 ? 0 : 2, cols: 2, rows: 2 };
    return { index: i, grid, widget: { ...grid, type: 'btn', mode: 1, lstyle: i === 7 ? 3 : 1,
      key: 'b' + (i + 1), t0: String(i + 1), t1: '文本2', clr: '#00b000' } };
  });
  let fields = cells.map(({ widget }, i) => ({ key: widget.key, id: i + 1, value: i === 7,
    readable: true, writable: true, valueType: 'boolean', role: 'property', manifestKind: 0, manifestType: 0 }));
  ref.setInput('cells', cells);
  ref.setInput('endpoints', fields);
  ref.setInput('controlScope', 'offline-motion');
  ref.setInput('enabled', (w, field) => !!field && field.writable && w.key === field.key);
  const commands = [];
  ref.instance.command.subscribe(({ item, value }) => {
    commands.push([item.widget.key, value]);
    ref.setInput('pending', new Set([item.widget.key]));
  });
  ref.changeDetectorRef.detectChanges();
  let frames, raf;
  function observe(key) {
    const cell = host.querySelector('[data-key="' + key + '"]');
    const widget = cell.querySelector('widget-button [widget]');
    const size = Math.min(widget.clientWidth, widget.clientHeight);
    const scale = Math.max(.62, Math.min(1, size / 100));
    const track = cell.querySelector('.toggle-box').getBoundingClientRect();
    const dot = cell.querySelector('.toggle-inner');
    const lens = cell.querySelector('.toggle-box .toggle-glass-lens');
    const rect = (lens || dot).getBoundingClientRect();
    const style = getComputedStyle(lens || dot);
    return {
      phase: cell.querySelector('widget-button').dataset.flight || 'idle',
      // Normalize measured screen rectangles by the original Layouter2 sizing rule.
      size, scale, screenWidth: rect.width, screenHeight: rect.height,
      trackWidth: track.width / scale, trackHeight: track.height / scale,
      x: (rect.left - track.left + (rect.width - track.width) / 2) / scale,
      y: (rect.top - track.top + (rect.height - track.height) / 2) / scale,
      width: rect.width / scale, height: rect.height / scale, opacity: Number(style.opacity),
      state: cell.querySelector('.face').getAttribute('aria-pressed'),
      dot: Number(getComputedStyle(dot).opacity),
      caption: cell.querySelector('.content')?.innerText ?? '',
      lens: !!lens, style: style.animationName, glass: style.backdropFilter,
      radius: style.borderTopLeftRadius, filter: style.filter, shadow: style.boxShadow,
      replica: !!cell.querySelector('.glass-sample'),
      spinner: getComputedStyle(dot, '::after').animationName !== 'none'
        || /发送中/.test(cell.innerText) || /orbit|spin/.test(style.animationName),
    };
  }
  // Only the public board inputs change on a simulated response.
  return {
    commands, observe,
    start(key) {
      frames = [];
      function record() {
        frames.push(observe(key));
        raf = requestAnimationFrame(record);
      }
      record();
    },
    end() { cancelAnimationFrame(raf); return frames; },
    settle(key, value) {
      fields = fields.map(field => field.key === key ? { ...field, value } : field);
      ref.setInput('endpoints', fields);
      ref.setInput('pending', new Set());
      ref.changeDetectorRef.detectChanges();
    },
    destroy() { cancelAnimationFrame(raf); app.destroy(); parent.remove(); },
  };
}

function verifyFrames(frames, key, fromOn, accepted) {
  const sign = fromOn ? -1 : 1;
  const path = frames.filter(f => f.lens && f.phase === 'outbound');
  const descent = frames.filter(f => f.lens && f.phase === (accepted ? 'landing' : 'return'));
  assert.ok(frames.every(f => !f.spinner && f.caption === (key === 'b8' ? '' : key.slice(1))),
    'a spinner or wrong label appeared');
  assert.ok(path.length && descent.length, 'missing lift or descent');
  assert.ok(frames.every(f => Math.abs(f.trackWidth - 60) < 1 && Math.abs(f.trackHeight - 30) < 1 && !f.replica),
    'expected the original 60 × 30 track with no painted replica');
  assert.ok([...path, ...descent].every(f => f.radius === '21px' && Math.abs(f.y) < 1 && f.width > 1.26 * f.height
    && f.width <= 65.5 && f.height <= 43.5 && f.filter === 'none' && !/blur\(/.test(f.glass)),
    'capsule shifted vertically, changed shape or acquired blur');
  const start = frames[0];
  assert.ok(!start.lens && Math.abs(start.width - 34) < 1 && Math.abs(start.height - 26) < 1
    && Math.abs(sign * start.x + 11) < 1 && Math.abs(start.y) < 1, 'wrong resting thumb or origin');
  assert.ok(path.some(f => sign * f.x < -5 && f.width < 50 && f.height < 36), 'missing lift near the original dot');
  assert.ok(path.some(f => Math.abs(f.x) < 6 && f.width > 49 && f.height > 34 && f.opacity > 0.35),
    'missing visible horizontal travel');
  assert.ok(descent.some(f => f.width < 50 && f.height < 36 && f.opacity < 0.65 && f.dot > 0.35),
    'lens did not shrink into the dot');
  const end = frames.at(-1);
  assert.ok(!end.lens && end.phase === 'idle' && end.dot === 1 && Math.abs(end.width - 34) < 1
    && Math.abs(end.height - 26) < 1 && Math.abs(end.y) < 1);
  assert.equal(end.state, String(accepted ? !fromOn : fromOn));
  assert.ok(Math.abs(sign * end.x - (accepted ? 11 : -11)) < 1, 'landed on the wrong side');
  return { key, fromOn, accepted, outboundFrames: path.length, descentFrames: descent.length,
    startX: frames[0].x, endX: end.x, caption: end.caption };
}

// Browser screenshots are PNGs. Compare decoded pixels, not just the file
// hashes. A parsed CSS URL need not actually paint on an older WebView.
async function pixelDiffs(images) {
  const pixels = [];
  for (const encoded of images) {
    const bytes = Uint8Array.from(atob(encoded), ch => ch.charCodeAt(0));
    const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
    const canvas = document.createElement('canvas');
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(bitmap, 0, 0);
    bitmap.close();
    pixels.push(ctx.getImageData(0, 0, canvas.width, canvas.height));
  }
  const [baseline, ...comparisons] = pixels;
  return comparisons.map(frame => {
    if (frame.width !== baseline.width || frame.height !== baseline.height) throw Error('switch screenshot size changed');
    let count = 0;
    for (let i = 0; i < frame.data.length; i += 4) {
      if (frame.data[i] !== baseline.data[i] || frame.data[i + 1] !== baseline.data[i + 1]
        || frame.data[i + 2] !== baseline.data[i + 2] || frame.data[i + 3] !== baseline.data[i + 3]) count++;
    }
    return count;
  });
}

export async function exerciseSwitch({ page, result, bundle, cache, checked, digest, tap, waitVisible }) {
  result.step = 'mount production AOT switch panel with synthetic state';
  const modules = findChunks(bundle, checked);
  const fixture = await page.evaluateHandle(mount, modules);
  const evidence = result.switchMotion = { ...modules, screens: [], cases: [], commands: [] };
  const photo = async label => {
    const handle = await page.$('#switch-fixture');
    const png = await handle.screenshot();
    await handle.dispose();
    if (!evidence.directory) evidence.directory = path.basename(checked(fs.mkdtempSync(path.join(cache, 'switch-motion-'))));
    const file = 'switch-' + label + '.png';
    fs.writeFileSync(path.join(cache, evidence.directory, file), png, { flag: 'wx' });
    evidence.screens.push({ file, sha256: digest(png) });
    return Buffer.from(png).toString('base64');
  };
  try {
    await waitVisible('#switch-fixture [data-key="b4"] button.face');
    evidence.filterSurface = await page.evaluate(() => {
      const filter = document.querySelector('app-root #bl-original-switch-refraction');
      const map = filter?.querySelector('feDisplacementMap');
      const image = filter?.querySelector('feImage');
      if (!map || !image?.getAttribute('href')?.startsWith('data:image/png;base64,')) return null;
      return {
        width: Number(image.getAttribute('width')), height: Number(image.getAttribute('height')),
        scale: Number(map.getAttribute('scale')), xChannel: map.getAttribute('xChannelSelector'),
        yChannel: map.getAttribute('yChannelSelector'),
        blur: Number(filter.querySelector('feGaussianBlur')?.getAttribute('stdDeviation') ?? 0),
      };
    });
    assert.ok(evidence.filterSurface, 'production app root has no optical map');
    assert.deepEqual([evidence.filterSurface.width, evidence.filterSurface.height,
      evidence.filterSurface.xChannel, evidence.filterSurface.yChannel, evidence.filterSurface.blur], [64, 42, 'R', 'G', 0]);
    assert.ok(Math.abs(evidence.filterSurface.scale - 27.206) < .001, 'wrong displacement in CSS pixels');
    await photo('rest');
    // Archive the actual bootstrapped filter beside the captures for offline replay.
    const svg = await page.$eval('app-root #bl-original-switch-refraction', f => f.closest('svg').outerHTML);
    fs.writeFileSync(path.join(cache, evidence.directory, 'filter.svg'), svg, { flag: 'wx' });
    const exercise = async (key, fromOn, accepted, first = false) => {
      const selector = '#switch-fixture [data-key="' + key + '"]';
      const face = selector + ' button.face';
      result.step = 'touch ' + key + ' from ' + fromOn + (accepted ? ' with delayed confirmation' : ' with rejection');
      await fixture.evaluate((f, k) => f.start(k), key);
      await tap(face);
      await page.waitForFunction(s => document.querySelector(s).getAttribute('aria-busy') === 'true', {}, selector);
      evidence.commands.push([key, !fromOn]);
      assert.deepEqual(await fixture.evaluate(f => f.commands), evidence.commands);
      assert.ok(await page.$(selector + ' .toggle-glass-lens'), 'Missing glass lens');
      // Wait past both outbound and checkpoint. No State was delivered.
      await new Promise(resolve => setTimeout(resolve, 960));
      const hover = await fixture.evaluate((f, k) => f.observe(k), key);
      assert.ok(hover.lens && hover.phase === 'outbound' && hover.opacity > 0.98 && hover.dot < 0.02,
        'did not hold the optical layer while waiting');
      assert.equal(hover.state, String(fromOn), 'unconfirmed input changed the accessible switch state');
      assert.ok(Math.abs(hover.width - 64) < 1 && Math.abs(hover.height - 42) < 1
        && Math.abs(hover.x - (fromOn ? -11 : 11)) < 1 && Math.abs(hover.y) < 1,
        'hover requires a fully enlarged lens over the opposite position');
      assert.match(hover.glass, /bl-original-switch-refraction/);
      assert.equal(hover.shadow.match(/inset/g)?.length, 4, 'expected all four original lens edges');
      if (first) {
        const baseline = await photo('hover');
        // A computed SVG URL alone is not evidence that the WebView painted
        // refraction. Compare the same stationary thumb with and without the map.
        const glass = await page.$(selector + ' .toggle-glass-lens');
        assert.ok(glass);
        const savedStyle = await glass.evaluate(node => node.getAttribute('style'));
        const restore = () => glass.evaluate((node, value) => {
          if (value === null) node.removeAttribute('style');
          else node.setAttribute('style', value);
        }, savedStyle);
        let noMap, hidden;
        try {
          await glass.evaluate(node => node.style.setProperty('backdrop-filter', 'none', 'important'));
          assert.equal(await glass.evaluate(node => getComputedStyle(node).backdropFilter), 'none');
          noMap = await photo('without-map');
          await restore();
          await glass.evaluate(node => node.style.setProperty('visibility', 'hidden', 'important'));
          assert.equal(await glass.evaluate(node => getComputedStyle(node).visibility), 'hidden');
          hidden = await photo('without-lens');
        } finally {
          await restore();
          await glass.dispose();
        }
        const restored = await photo('restored');
        const [mapPixels, lensPixels, driftPixels] = await page.evaluate(pixelDiffs, [baseline, noMap, hidden, restored]);
        evidence.opticalPixels = { mapPixels, lensPixels, driftPixels };
        assert.equal(driftPixels, 0, 'stationary lens changed independently of its filter');
        assert.equal(await fixture.evaluate((f, k) => f.observe(k).glass, key), hover.glass);
        assert.ok(lensPixels > 0, 'hiding the entire lens did not change rendered pixels');
        evidence.refractionVerified = mapPixels > 0;
        // A second physical tap on the busy tile must not enqueue a command.
        await page.tap(face);
        assert.deepEqual(await fixture.evaluate(f => f.commands), evidence.commands);
      }
      result.step = 'verify ' + key + (accepted ? ' landing' : ' return');
      await fixture.evaluate((f, k, v) => f.settle(k, v), key, accepted ? !fromOn : fromOn);
      if (!accepted) {
        await new Promise(resolve => setTimeout(resolve, 240));
        await photo('return');
      }
      await page.waitForFunction(s => !document.querySelector(s + ' .toggle-glass-lens')
        && !document.querySelector(s + ' button.face').disabled, {}, selector);
      const frames = await fixture.evaluate((f, k) => [...f.end(), f.observe(k)], key);
      evidence.cases.push({ ...verifyFrames(frames, key, fromOn, accepted), hover });
      assert.deepEqual(await fixture.evaluate(f => f.commands), evidence.commands);
      if (first) await photo('landed');
    };
    await exercise('b4', false, true, true);
    await exercise('b4', true, false);
    await exercise('b4', true, true);
    await exercise('b8', true, true); // lstyle 3, no caption.
  } finally {
    await fixture.evaluate(f => f.destroy());
    await fixture.dispose();
  }
}
