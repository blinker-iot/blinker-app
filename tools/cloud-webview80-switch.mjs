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
    const track = cell.querySelector('.toggle-box').getBoundingClientRect();
    const dot = cell.querySelector('.toggle-inner');
    const lens = cell.querySelector('.toggle-box .toggle-glass-lens');
    const rect = (lens || dot).getBoundingClientRect();
    const style = getComputedStyle(lens || dot);
    return {
      phase: cell.querySelector('widget-button').dataset.flight || 'idle',
      x: rect.left - track.left + (rect.width - track.width) / 2,
      y: rect.top - track.top + (rect.height - track.height) / 2,
      width: rect.width, height: rect.height, opacity: Number(style.opacity),
      state: cell.querySelector('.face').getAttribute('aria-pressed'),
      dot: Number(getComputedStyle(dot).opacity),
      caption: cell.querySelector('.content')?.innerText ?? '',
      lens: !!lens, style: style.animationName, glass: style.backdropFilter,
      clipped: !!lens && style.overflow === 'hidden' && style.borderTopLeftRadius === '50%',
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
  assert.ok([...path, ...descent].every(f => f.clipped && Math.abs(f.y) < 1 && Math.abs(f.width - f.height) < 0.25),
    'lens shifted vertically or lost its circular shape');
  assert.ok(path.some(f => sign * f.x < -5 && f.width < 29), 'missing lift near the original dot');
  assert.ok(path.some(f => Math.abs(f.x) < 6 && f.width > 26 && f.opacity > 0.35), 'missing visible horizontal travel');
  assert.ok(descent.some(f => f.width < 29 && f.opacity < 0.65 && f.dot > 0.35), 'lens did not shrink into the dot');
  const end = frames.at(-1);
  assert.ok(!end.lens && end.phase === 'idle' && end.dot === 1 && Math.abs(end.width - 21) < 1);
  assert.equal(end.state, String(accepted ? !fromOn : fromOn));
  assert.ok(Math.abs(sign * end.x - (accepted ? 10 : -10)) < 1, 'landed on the wrong side');
  return { key, fromOn, accepted, outboundFrames: path.length, descentFrames: descent.length,
    startX: frames[0].x, endX: end.x, caption: end.caption };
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
  };
  try {
    await waitVisible('#switch-fixture [data-key="b4"] button.face');
    const ready = await page.evaluate(() => {
      const filter = document.querySelector('app-root #bl-original-switch-refraction');
      return !!filter?.querySelector('feDisplacementMap') &&
        filter.querySelector('feImage')?.getAttribute('href')?.startsWith('data:image/png;base64,');
    });
    if (ready) await photo('rest');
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
      assert.ok(ready, 'production app root has no optical map');
      // Wait past both outbound and checkpoint. No State was delivered.
      await new Promise(resolve => setTimeout(resolve, 960));
      const hover = await fixture.evaluate((f, k) => f.observe(k), key);
      assert.ok(hover.lens && hover.phase === 'outbound' && hover.opacity > 0.98 && hover.dot < 0.02,
        'did not hold the optical layer while waiting');
      assert.equal(hover.state, String(fromOn), 'unconfirmed input changed the accessible switch state');
      assert.ok(Math.abs(hover.width - 34) < 1 && Math.abs(hover.x - (fromOn ? -10 : 10)) < 1,
        'hover requires a fully enlarged lens over the opposite position');
      assert.match(hover.glass, /bl-original-switch-refraction|blur\(/);
      if (first) {
        await photo('hover');
        // A computed SVG URL alone is not evidence that the WebView painted
        // refraction. Compare the same stationary thumb with and without the map.
        const glass = await page.$(selector + ' .glass-sample');
        assert.ok(glass);
        const refract = await glass.evaluate(node => getComputedStyle(node).filter);
        assert.match(refract, /bl-original-switch-refraction/);
        try {
          await glass.evaluate(node => { node.style.filter = 'blur(.35px)'; });
          await photo('without-map');
          await glass.evaluate(node => { node.style.removeProperty('filter'); });
          await photo('restored');
        } finally { await glass.dispose(); }
        const [original, noMap, restored] = evidence.screens.slice(-3).map(image => image.sha256);
        assert.notEqual(original, noMap, 'optical displacement did not change rendered pixels');
        assert.equal(restored, original, 'stationary lens changed independently of its filter');
        evidence.refractionVerified = true;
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
