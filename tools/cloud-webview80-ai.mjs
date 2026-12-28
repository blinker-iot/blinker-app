import assert from 'node:assert/strict';

// The browser has no external network. Answer only the two explicit generation
// paths. Only --ai-apply also accepts the one explicit Console PUT.
export function createPreviewFixture({ panel, id, fixtures, api, manyWidgets = false, applyModern = false }) {
  panel.capabilities.canEditConsole = true;
  fixtures.set('/api/v1/credits/me', { available_micros: 2000000, balance_micros: 2000000, reserved_micros: 0 });
  fixtures.set(api + '/console-link', { publicAccessEnabled: false, link: null });
  const counts = { workflow: 0, generate: 0 };
  let release;
  const gate = new Promise(resolve => { release = resolve; });

  // A generated draft is not a write. Hold the response until the UI has
  // disabled Apply. Console and layout revisions are independent counters.
  let applying = false;
  const consolePath = api + '/console';
  const keys = ['pm25', 'temperature', 'position'];
  if (applyModern) counts.saves = 0;
  async function save(request, ok) {
    assert.ok(applyModern && applying);
    assert.equal(++counts.saves, 1);
    const input = JSON.parse(request.postData());
    assert.deepEqual(Object.keys(input).sort(), ['expectedRevision', 'layout', 'uiConfig']);
    assert.equal(input.expectedRevision, panel.revision);
    assert.deepEqual(input.uiConfig, { panelMode: 'normal' });
    const { widgets, ...meta } = input.layout;
    assert.deepEqual(meta, { schemaVersion: 1, columns: 8, style: 'natural', revision: 7,
      manifestFingerprint: panel.layout.manifestFingerprint });
    assert.equal(widgets.length, keys.length);
    for (const [i, widget] of widgets.entries()) {
      assert.equal(widget.widgetId, 'endpoint-' + (i + 1));
      assert.equal(widget.endpointKey, keys[i]);
      assert.equal(widget.title, '新读数' + (i + 1));
      assert.equal(widget.type, 'value');
      assert.equal(widget.variant ?? 'number', 'number');
      assert.equal(widget.appearance, 'default');
      assert.deepEqual(widget.grid, { x: 4 * (i % 2), y: 2 * Math.floor(i / 2), width: 4, height: 2 });
      assert.deepEqual(widget.options, { icon: 'chip', tone: 'orange', showDelta: true });
    }
    await gate;
    const updated = { ...panel, revision: panel.revision + 1,
      uiConfig: { ...panel.uiConfig, ...input.uiConfig },
      layout: { ...input.layout, revision: panel.layout.revision + 1 } };
    fixtures.set(consolePath, updated);
    return ok(updated);
  }

  async function reply(request, path, headers) {
    assert.ok(['/api/v1/interface/workflow', '/api/v1/interface/generate'].includes(path));
    const old = path.endsWith('/generate');
    const input = JSON.parse(request.postData());
    assert.equal(input.mode, 'component');
    assert.equal(request.postData().includes(id), false);
    const source = old ? input.widgets : input.manifest;
    assert.ok(source.length >= 2);
    if (applyModern) {
      assert.ok(!old && !counts.workflow);
      assert.deepEqual(source.map(field => field.key), keys);
    }
    if (manyWidgets) {
      assert.ok(old);
      assert.equal(source.length, 64);
      assert.equal(input.prompt, '温度优先'.repeat(300));
      assert.deepEqual(source.map(widget => widget.id).sort(),
        Array.from({ length: 64 }, (_, i) => 'original-' + (i + 1)).sort());
      assert.doesNotMatch(request.postData(), /zone[0-9]|temperature|pm25/);
      counts.requestBytes = Buffer.byteLength(request.postData());
    }
    const call = ++counts[old ? 'generate' : 'workflow'];
    assert.ok(call <= (old ? 3 : 4));
    const prefix = old ? (call === 3 ? '改写读数' : '旧读数') : call === 3 ? '尾包读数' : call === 4 ? '迟到读数' : '新读数';
    const widgets = source.map(({ id }, i) => ({
      id, title: prefix + (i + 1), width: 4,
      ...(old ? { emphasized: false } : { type: 'value', variant: 'number', appearance: 'default' }),
    }));
    if (call === 2) widgets[1].id = old ? 'undeclared-widget' : widgets[0].id;
    const proposal = { summary: '离线验证', widgets };
    let body = old ? JSON.stringify({ type: 'complete', data: proposal }) :
      ['draft', 'complete'].map(type => JSON.stringify({ type, round: 1, data: { proposal } })).join('\n');
    if (old && call !== 2) {
      const first = { ...widgets[0] };
      if (call === 3) first.title = '预览读数';
      body = JSON.stringify({ type: 'preview', data: { summary: '', widgets: [first] } }) + '\n' + body;
    }
    // A response can contain a valid-looking proposal followed by an illegal
    // record after completion. Neither the draft nor the final may replace it.
    if (!old && call === 3) body += '\n' + JSON.stringify({ type: 'draft', round: 1, data: { proposal } });
    if (call === 4) {
      await gate;
      // Chromium can already have dropped the intercepted request on abort.
      if (request.isInterceptResolutionHandled?.()) return;
    }
    await request.respond({ status: 200, headers: { ...headers, 'Content-Type': 'application/x-ndjson' }, body });
  }

  async function exercise({ page, result, tap, waitVisible, openEditorTab, origin, card }) {
    result.ai = counts;
    result.step = 'open layout settings';
    await tap('app-device ion-button .fa-circle-ellipsis');
    await tap('button.menu-row .fa-pen-ruler');
    result.step = 'choose AI layout';
    await waitVisible('.method-item--ai');
    result.methodMenu = await page.$$eval('.method-item', rows => rows.filter(row => row.offsetWidth).map(row => {
      const [icon, copy, arrow] = Array.from(row.querySelectorAll('.method-icon,.method-copy,.method-arrow'))
        .map(el => el.getBoundingClientRect());
      const r = row.getBoundingClientRect();
      return { height: Math.round(r.height),
        inline: icon.right < copy.left && copy.right < arrow.left && arrow.right <= r.right &&
          Math.abs(icon.y + icon.height / 2 - arrow.y - arrow.height / 2) < 3 };
    }));
    await tap('.method-item--ai');
    const current = '.preview-section';
    const old = 'app-original-ai-studio';
    const savedDraft = () => page.evaluate(() => Object.keys(localStorage)
      .filter(key => key.startsWith('blinker:native-original-layout:1:'))
      .map(key => localStorage.getItem(key)?.includes('旧读数1')));
    assert.deepEqual(await savedDraft(), []);
    const has = (s, t) => page.waitForFunction((s, t) => Array.from(document.querySelectorAll(s))
      .some(e => e.offsetWidth && e.innerText.includes(t)), {}, s, t);
    if (manyWidgets) {
      result.step = 'generate a full 2.0 panel with 64 distinct bindings and a Chinese brief';
      await tap('.component-format button:last-child');
      await has(old + ' .heading', '64');
      await page.$eval('#original-ai-prompt', field => {
        field.value = '温度优先'.repeat(300);
        field.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await tap(old + ' .ai');
      await has(old + ' .heading', 'AI 布局');
      const labels = async selector => page.$eval(selector, el => el.innerText.match(/旧读数[0-9]+/g) ?? []);
      const preview = await labels(old + ' app-original-board');
      assert.deepEqual([...preview].sort(), Array.from({ length: 64 }, (_, i) => '旧读数' + (i + 1)).sort());
      assert.deepEqual(await savedDraft(), []);
      await tap('.original-apply .start');
      await tap('.original-apply .confirm');
      result.step = 'check all 64 confirmed readouts against their preview after reopening';
      const board = 'app-device app-imported-layout app-original-board';
      await has(board, '旧读数64');
      assert.deepEqual(await labels(board), preview);
      await tap('app-device ion-back-button');
      await tap(card);
      await has(board, '旧读数64');
      assert.deepEqual(await labels(board), preview);
      assert.deepEqual(await savedDraft(), [true]);
      return;
    }
    result.step = 'preview generated components';
    await waitVisible(current + ' .cell');
    await tap('.generate-button');
    await has(current + ' .cell', '新读数1');
    await waitVisible('.apply-bar .apply-button:last-child');
    if (applyModern) {
      const apply = '.apply-bar .apply-button:last-child';
      const device = 'app-device:not(.ion-page-hidden) app-page-layout-panel';
      const cells = selector => page.$$eval(selector + ' .cell', nodes => nodes.filter(el => el.offsetWidth)
        .map(el => [el.dataset.widgetId, el.innerText.match(/新读数[0-9]+/)?.[0],
          ...['--col', '--row', '--span', '--rows'].map(key => Number(el.style.getPropertyValue(key)))]));
      const preview = await cells(current);
      assert.deepEqual(preview, [
        ['endpoint-1', '新读数1', 1, 1, 4, 2], ['endpoint-2', '新读数2', 5, 1, 4, 2],
        ['endpoint-3', '新读数3', 1, 3, 4, 2],
      ]);
      assert.equal(counts.saves, 0);
      result.step = 'hold the only confirmed modern AI Console write';
      const isConsole = req => new URL(req.url()).pathname === consolePath;
      const pending = page.waitForRequest(req => req.method() === 'PUT' && isConsole(req));
      applying = true;
      await tap(apply);
      await pending;
      await has(apply, '正在保存');
      assert.equal(await page.$eval(apply, el => el.disabled), true);
      assert.deepEqual(await cells(current), preview);
      assert.equal(fixtures.get(consolePath).revision, 12);
      assert.equal(counts.saves, 1);
      const receipt = page.waitForResponse(res => res.request().method() === 'PUT' && isConsole(res.request()));
      release();
      assert.equal((await receipt).status(), 200);
      applying = false;
      result.step = 'compare the applied modern panel to its generated preview';
      await has(device + ' .cell', '新读数2');
      assert.deepEqual(await cells(device), preview);
      await tap('app-device ion-back-button');
      await waitVisible(card);
      result.step = 'reopen the device and verify its new Console and layout revisions';
      const reread = page.waitForResponse(res => res.request().method() === 'GET' && isConsole(res.request()));
      await tap(card);
      const reply = await reread;
      assert.equal(reply.status(), 200);
      const { data } = await reply.json();
      assert.equal(data.revision, 13);
      assert.equal(data.layout.revision, 8);
      assert.deepEqual(data, fixtures.get(consolePath));
      await has(device + ' .cell', '新读数2');
      assert.deepEqual(await cells(device), preview);
      assert.deepEqual(await savedDraft(), []);
      result.applied = { reopened: true, consoleRevision: data.revision, layoutRevision: data.layout.revision, preview };
      return;
    }
    result.step = 'duplicate binding must retain last preview';
    await tap('.generate-button');
    await has('.generate-feedback', '上一次预览已保留');
    await has(current + ' .cell', '新读数1');
    result.step = 'reject a post-completion record and restore the previous preview';
    const tail = page.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith('/interface/workflow'));
    await tap('.generate-button');
    await tail;
    await has('.generate-feedback', '上一次预览已保留');
    await has(current + ' .cell', '新读数1');
    await waitVisible('.apply-bar .apply-button:last-child');
    result.step = 'cancel delayed regeneration';
    const pending = page.waitForRequest(r => r.method() === 'POST' && r.url().endsWith('/interface/workflow'));
    await tap('.generate-button');
    await pending;
    await tap('.preview-loading button');
    await has(current, '已停止等待');
    release();
    await has(current + ' .cell', '新读数1');
    result.step = 'preview old components';
    await tap('.component-format button:last-child');
    await tap(old + ' .ai');
    await has(old + ' .heading', 'AI 布局');
    await has(old + ' app-original-board', '旧读数1');
    result.step = 'unknown binding must retain original preview';
    await tap(old + ' .ai');
    await has(old + ' .notice', '上一次生成');
    await has(old + ' app-original-board', '旧读数1');
    result.step = 'a conflicting final title must not replace the accepted 2.0 preview';
    await tap(old + ' .ai');
    await page.waitForFunction(s => document.querySelector(s + ' .notice')?.innerText.includes('上一次生成')
      && !document.querySelector(s + ' .ai')?.disabled, {}, old);
    await has(old + ' app-original-board', '旧读数1');
    assert.doesNotMatch(await page.$eval(old + ' app-original-board', el => el.innerText), /预览读数|改写读数/);
    result.step = 'cancel local apply and check preview';
    await tap('.original-apply .start');
    await waitVisible('.original-apply .confirm');
    await tap('.original-apply .cancel');
    await has(old + ' app-original-board', '旧读数1');
    assert.deepEqual(await savedDraft(), []);
    await tap('.original-apply .start');
    await tap('.original-apply .confirm');
    result.step = 'verify local 2.0 layout';
    await has('app-device app-original-board', '旧读数1');
    assert.deepEqual(await savedDraft(), [true]);
    assert.deepEqual(counts, { workflow: 4, generate: 3 });
    const editor = 'app-device app-imported-layout';
    const inline = editor + ' .draft-paste app-original-layout-paste';
    const draft = '{¨dashboard¨|{¨type¨¨tex¨¨key¨¨temperature¨¨t0¨¨待确认温度¨¨cols¨Í¨rows¨Ê´x´É´y´É}÷}';
    result.step = 'edit local layout and stage a ZIPSON draft';
    await tap(editor + ' button.more');
    await tap(editor + ' .edit-layout');
    await tap(inline + ' summary');
    await page.type(inline + ' .paste-source', draft);
    await tap(inline + ' .parse-paste');
    await has(inline + ' .paste-canvas app-original-board', '待确认温度');
    await tap(inline + ' .paste-list summary');
    await has(inline + ' ul', '待确认温度');
    await tap(editor + ' .generate-layout');
    result.step = 'warn before replacing a pending ZIPSON draft';
    await tap(editor + ' .actions .primary');
    await has(editor + ' .notice[role="alert"]', '尚未确认的粘贴内容');
    await tap(editor + ' .cancel-replace');
    result.step = 'return from original studio without clearing the draft';
    await tap(editor + ' .cancel-layout[aria-label="返回编辑"]');
    await has(inline + ' .paste-canvas app-original-board', '待确认温度');
    await has(inline + ' ul', '待确认温度');
    assert.equal(await page.$eval(inline + ' .paste-source', e => e.value), draft);
    await has(editor + ' app-original-board', '旧读数1');
    await tap(editor + ' .cancel-layout[aria-label="取消编辑"]');
    await waitVisible(editor + ' button.more');
    await has(editor + ' app-original-board', '旧读数1');
    result.ai = { ...counts, confirmedOnly: true, preservedDraft: true };
    result.step = 'stage a component change in the first editor';
    await tap(editor + ' button.more');
    await tap(editor + ' .edit-layout');
    await tap(inline + ' summary');
    await page.type(inline + ' .paste-source', draft);
    await tap(inline + ' .parse-paste');
    await tap(inline + ' .confirm-paste');
    await has(editor + ' app-original-board', '待确认温度');
    const second = await openEditorTab();
    const image = origin + '/img/legacy-import/account.webp';
    try {
      result.step = 'second tab updates the original photo';
      await tap(card, second);
      result.step = 'second tab opens the native original editor';
      await tap(editor + ' button.more', second);
      await tap(editor + ' .edit-layout', second);
      await tap(editor + ' .edit-background', second);
      result.step = 'second tab chooses a custom photo';
      const picker = editor + ' app-original-background-picker';
      await waitVisible(picker + ' input', second);
      await second.type(picker + ' input', image);
      await tap(picker + ' .actions button:last-child', second);
      await second.waitForFunction((sel, src) => {
        const img = document.querySelector(sel);
        return img && img.src === src && img.naturalWidth;
      }, {}, editor + ' .device-bg img', image);
      await tap(editor + ' .save-layout', second);
      result.step = 'second tab waits for successful save';
      await waitVisible(editor + ' button.more', second);
    } catch (error) {
      result.draftConflict = await second.evaluate(() => [location.pathname, document.body.innerText.slice(0, 160)]);
      throw error;
    } finally {
      await second.close();
      await page.bringToFront();
    }
    const storageState = () => page.evaluate(src => {
      const key = Object.keys(localStorage).find(k => k.startsWith('blinker:native-original-layout:1:'));
      const raw = key && localStorage.getItem(key);
      return { photo: !!raw?.includes(src), firstEdit: !!raw?.includes('待确认温度') };
    }, image);
    const saved = await storageState();
    assert.deepEqual(saved, { photo: true, firstEdit: false });
    result.step = 'refuse stale saves without discarding the first draft';
    for (let i = 0; i < 2; i++) {
      await tap(editor + ' .save-layout');
      await page.waitForFunction(s => document.querySelector(s + ' .save-error')?.offsetWidth ||
        document.querySelector(s + ' button.more')?.offsetWidth, {}, editor);
      result.draftConflict = await storageState();
      assert.deepEqual(result.draftConflict, saved);
      await has(editor + ' .save-error', '其他页面');
      await has(editor + ' app-original-board', '待确认温度');
    }
    await tap(editor + ' .cancel-layout');
    await waitVisible(editor + ' button.more');
    result.step = 'reopen and render the winning background';
    await tap('app-device ion-back-button');
    await tap(card);
    await has(editor + ' app-original-board', '旧读数1');
    await page.waitForFunction((s, src) => {
      const img = document.querySelector(s);
      return img && img.src === src && img.naturalWidth > 0;
    }, {}, editor + ' .device-bg img', image);
    result.draftConflict.reopened = true;
    assert.equal(result.methodMenu.length, 4);
    assert.ok(result.methodMenu.every(row => row.inline));
  }
  return { exercise, reply, save };
}
