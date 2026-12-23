import { TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import type { DeviceUiEndpoint } from '../../core/device-v2/device-ui.port';
import { DeviceV2EndpointKind, DeviceV2ValueType } from '../../core/protocol/device-v2/types';
import { readOriginalDocument, type OriginalWidget } from './imported-document';
import { entriesOf, restoreOriginalDraft, storeOriginalDraft } from './original-draft';
import { originalAiArrangement, originalAiDraft, originalAiTiles } from './original-ai-layout';
import { originalAiExport } from './original-ai-export';
import { originalStyles } from './original-editor-styles';
import { OriginalTileComponent } from './original-tile';
import { OriginalWidgetEditorComponent } from './original-widget-editor.component';

describe('layouter2 component settings', () => {
  beforeEach(async () => {
    await TestBed.configureTestingModule({ imports: [OriginalWidgetEditorComponent] }).compileComponents();
  });
  afterEach(() => TestBed.resetTestingModule());

  function render(type: string, fields = {}, endpoints: readonly DeviceUiEndpoint[] = []) {
    const fixture = TestBed.createComponent(OriginalWidgetEditorComponent);
    const page = fixture.componentInstance;
    const widget: OriginalWidget = { type, key: 'lamp', t0: '灯', x: 0, y: 0, lstyle: 0,
      ...originalStyles(type)[0], ...fields };
    fixture.componentRef.setInput('widget', widget);
    fixture.componentRef.setInput('editing', true);
    fixture.componentRef.setInput('endpoints', endpoints);
    fixture.detectChanges();
    const root = fixture.nativeElement as HTMLElement;
    const click = (selector: string) => {
      root.querySelector<HTMLButtonElement>(selector)!.click();
      fixture.detectChanges();
    };
    const input = (selector: string, value: string) => {
      const item = root.querySelector<HTMLInputElement>(selector)!;
      item.value = value;
      item.dispatchEvent(new Event('input', { bubbles: true }));
      fixture.detectChanges();
    };
    const tiles = () => fixture.debugElement.queryAll(By.directive(OriginalTileComponent))
      .map(el => el.componentInstance as OriginalTileComponent);
    return { page, root, widget, click, input, tiles, fixture };
  }

  it.each([
    ['tex', 7, '文本1字号'], ['num', 6, '数据单位'], ['btn', 5, '按键类型'], ['ran', 6, '滑动条颜色'],
    ['col', 4, '显示文本1'], ['joy', 2, '背景设置'], ['deb', 2, '显示收发数据'], ['cha', 2, '存储键名2'],
    ['tim', 2, '该组件没有提供可设置的参数'], ['vid', 1, '视频流'], ['img', 19, '图片'],
    ['inp', 1, '输入方式'], ['map', 2, '组件键名'], ['tab', 1, '显示图标4'],
  ] as const)('renders all %s variants using the real display component', (type, count, title) => {
    const { root, tiles } = render(type);
    expect(root.querySelector('.setting-box')?.textContent).toContain(title);
    expect(tiles()).toHaveLength(count);
    tiles().forEach((tile, i) => {
      expect(tile.widget).toMatchObject({ ...originalStyles(type)[i], lstyle: i });
      expect(tile.interactive).toBe(false);
    });
  });

  it.each([['tex', 7], ['btn', 5], ['col', 4], ['map', 2], ['img', 19]] as const)(
    'uses the width of a 320px device board and keeps all %s samples within the strip',
    (type, count) => {
      const { page, root } = render(type);
      const box = document.createElement('div');
      box.style.paddingInline = '16px';
      box.style.paddingLeft = '16px';
      box.style.paddingRight = '16px';
      Object.defineProperty(box, 'clientWidth', { value: 320 });
      Object.defineProperty(root, 'clientWidth', { value: 320 });
      Object.defineProperty(root.querySelector('.scrollHeight'), 'clientHeight', { value: 112 });
      page.boardBox = box;
      page.measure();
      expect(page.pitch * 8 - 5).toBe(288);
      expect(page.previews).toHaveLength(count);
      for (const sample of page.previews) {
        expect((sample.rows * page.pitch - 5) * page.scale).toBeLessThanOrEqual(102.01);
      }
    },
  );

  it('edits the Dashboard slider direction in place without rotating the layout or enabling commands', async () => {
    const doc = readOriginalDocument({ format: 'dashboard', data: [
      { type: 'sli', key: 'num-abc', dir: 'y', tex: '测试', x: 4, y: 2, cols: 2, rows: 4, lstyle: 1, min: 0, max: 100 },
    ] })!;
    const t = render('sli', { ...doc.dashboard[0], t0: undefined });
    expect(t.tiles()).toHaveLength(1);
    expect(t.root.querySelector('.dashboard-slider.vertical')).not.toBeNull();
    expect(t.root.querySelector('.dashboard-slider .text')?.textContent).toBe('测试');
    await t.fixture.whenStable();
    expect(t.root.querySelector<HTMLInputElement>('[name=title]')?.value).toBe('测试');
    expect(t.root.querySelector('[data-field=dir] [aria-pressed=true]')?.textContent).toContain('纵向');
    t.click('[data-field=dir] button:first-child');
    expect(t.root.querySelector('.dashboard-slider.vertical')).toBeNull();
    expect(t.tiles()[0].enabled).toBe(false);
    t.input('[name=title]', '风扇');
    expect(t.root.querySelector('.dashboard-slider .text')?.textContent).toBe('风扇');
    const key = 'test-dashboard-sli-direction';
    try {
      const raw = storeOriginalDraft(key, doc, [{ index: 0, widget: t.widget }])!;
      const restored = restoreOriginalDraft(raw, doc)![0].widget;
      expect(restored).toMatchObject({ type: 'sli', dir: 'x', t0: '风扇', x: 4, y: 2, cols: 2, rows: 4, lstyle: 1 });
      expect(doc.dashboard[0]['dir']).toBe('y');
    } finally { localStorage.removeItem(key); }
  });

  it('previews typed dimensions, reopens them and restores the preset only on explicit selection', () => {
    const doc = readOriginalDocument({ format: 'layouter', data: { dashboard: [{
      type: 'tex', key: 'caption', t0: '土壤湿度', x: 0, y: 0, cols: 2, rows: 1, lstyle: 0,
    }] } })!;
    const first = render('tex', doc.dashboard[0]);
    first.input('[name=cols]', '6');
    first.input('[name=rows]', '2');
    const checkCustom = (view: typeof first) => {
      const selected = view.root.querySelectorAll<HTMLButtonElement>('.choose-style[aria-pressed=true]');
      expect(selected).toHaveLength(1);
      expect(selected[0].getAttribute('aria-label')).toBe('当前尺寸，6列2行');
      const element = view.root.querySelector<HTMLElement>('.widgetitem.selected')!;
      expect(parseFloat(element.style.width)).toBe(view.page.pitch * 6 - 5);
      expect(parseFloat(element.style.height)).toBe(view.page.pitch * 2 - 5);
      expect(view.tiles().find(tile => tile.widget === view.page.custom)?.widget)
        .toMatchObject({ lstyle: 0, cols: 6, rows: 2, t0: '土壤湿度' });
      view.click('.choose-style[aria-pressed=true]');
      expect(view.widget).toMatchObject({ cols: 6, rows: 2 });
    };
    checkCustom(first);
    const key = 'editor-custom-size-roundtrip';
    try {
      storeOriginalDraft(key, doc, [{ index: 0, widget: first.widget }]);
      const next = render('tex', restoreOriginalDraft(localStorage.getItem(key)!, doc)![0].widget);
      checkCustom(next);
      next.click('[aria-label="样式 1，2列1行"]');
      expect(next.widget).toMatchObject({ cols: 2, rows: 1, lstyle: 0 });
      expect(next.tiles()).toHaveLength(7);
      expect(next.root.querySelector('.choose-style[aria-pressed=true]')?.getAttribute('aria-label')).toBe('样式 1，2列1行');
    } finally {
      localStorage.removeItem(key);
    }
  });

  it('fits an extra tall sample independently and never draws out-of-bounds sizes', () => {
    const { page, root, fixture, input } = render('tex', { rows: 200 });
    Object.defineProperty(root, 'clientWidth', { value: 320 });
    Object.defineProperty(root.querySelector('.scrollHeight'), 'clientHeight', { value: 112 });
    page.measure();
    fixture.detectChanges();
    expect(page.scale).toBe(1);
    const height = () => parseFloat(root.querySelector<HTMLElement>('.widgetitem.selected')!.parentElement!.style.height);
    expect(height()).toBeCloseTo(102);
    for (const draft of ['', '0', '1.5', '201']) {
      input('[name=rows]', draft);
      expect(root.querySelector('.widgetitem.selected')).toBeNull();
      expect(page.previews).toHaveLength(7);
    }
    input('[name=rows]', '2');
    expect(height()).toBeCloseTo(page.pitch * 2 - 5);
    input('[name=rows]', '1');
    expect(page.previews).toHaveLength(7);
    expect(height()).toBeCloseTo(page.pitch - 5);
  });

  it('previews the actual imported size even when its style is missing from the presets', () => {
    const view = render('num', { lstyle: 17, cols: 3, rows: 2, uni: 'V', val: 12 });
    const selected = () => view.root.querySelectorAll<HTMLButtonElement>('.choose-style[aria-pressed=true]');
    expect(selected()).toHaveLength(1);
    expect(selected()[0].getAttribute('aria-label')).toBe('当前尺寸，3列2行');
    expect(view.tiles().find(t => t.widget === view.page.custom)?.display).toMatchObject({ val: 12, uni: 'V' });
    view.input('[name=uni]', 'mV');
    expect(view.widget).toMatchObject({ lstyle: 17, cols: 3, rows: 2 });
    expect(view.tiles().find(t => t.widget === view.page.custom)?.display.uni).toBe('mV');
    view.click('[aria-label="样式 6，4列4行"]');
    expect(selected()).toHaveLength(1);
    expect(view.page.custom).toBeUndefined();
    expect(view.widget).toMatchObject({ lstyle: 5, cols: 4, rows: 4 });
  });

  it('edits text, color and size in place and bounds the chosen style to the grid', () => {
    const { root, input, click, widget, tiles } = render('tex', { x: 6, y: 199, rows: 1 });
    input('[name=title]', '室内');
    input('[name=size]', '20');
    input('[name=t1]', '温度');
    click('[aria-label="#EA0909"]');
    click('[data-field=layerIndex] button:nth-child(3)');
    expect(widget['layerIndex']).toBe(2);
    click('.sample:nth-child(7) button');
    expect(widget).toMatchObject({ t0: '室内', t1: '温度', size: 20, lstyle: 6, cols: 8, rows: 2, x: 0, y: 198 });
    expect(tiles()[6].widget).toMatchObject({ t0: '室内', clr: '#EA0909' });
    expect(root.querySelector('.sample:nth-child(7) .widgetitem')?.textContent).toContain('温度');
  });

  it('reads old labels, pixel sizes and artwork without materializing edits, then reopens explicit overrides', async () => {
    const doc = readOriginalDocument({ format: 'layouter', data: { dashboard: [{
      type: 'tex', key: 'room', cols: 4, rows: 2, lstyle: 3, x: 0, y: 0,
      tex: '室温', tex1: '环境数据', size: '22px', icon: 'fal fa-sun', color: '#EA0909', extra: 'preserved',
    }] } })!;
    const entries = entriesOf(doc);
    const first = render('tex', { t0: undefined, ...entries[0].widget });
    const values = async (view: typeof first) => {
      await view.fixture.whenStable();
      return ['[name=title]', '[name=t1]', '[name=size]', '[name=ico]', '[data-field=clr] input[type=color]']
        .map(selector => view.root.querySelector<HTMLInputElement>(selector)!.value);
    };
    expect(await values(first)).toEqual(['室温', '环境数据', '22', 'fal fa-sun', '#ea0909']);
    expect(first.tiles()[3].display).toMatchObject({ t0: '室温', size: 22, ico: 'fal fa-sun', clr: '#EA0909' });
    expect(first.tiles()[3].subtitle).toBe('环境数据');
    expect(first.widget).toEqual(doc.dashboard[0]);
    first.input('[name=title]', '');
    first.input('[name=t1]', '当前温度');
    first.input('[name=ico]', '');
    first.click('[aria-label="#00A90C"]');
    entries[0].widget = first.widget;
    const key = 'editor-alias-roundtrip';
    try {
      storeOriginalDraft(key, doc, entries);
      const raw = localStorage.getItem(key)!;
      expect(raw).not.toContain('preserved');
      const restored = restoreOriginalDraft(raw, doc)![0].widget;
      const next = render('tex', restored);
      expect(await values(next)).toEqual(['', '当前温度', '22', '', '#00a90c']);
      expect(next.tiles()[3].display).toMatchObject({ t0: '', ico: '', clr: '#00A90C' });
      expect(next.tiles()[3].subtitle).toBe('当前温度');
      expect(restored['extra']).toBe('preserved');
      expect(doc.dashboard[0]['tex']).toBe('室温');
      expect(doc.dashboard[0]['t0']).toBeUndefined();
    } finally {
      localStorage.removeItem(key);
    }
  });

  it('uses the same button, tab and unit aliases as their previews and preserves explicit blanks', async () => {
    const btn = render('btn', { t0: undefined, text: '水泵', tex1: '供水中', col: '#595959', mode: 1, switch: 'on' });
    await btn.fixture.whenStable();
    expect(btn.root.querySelector<HTMLInputElement>('[name=title]')!.value).toBe('水泵');
    expect(btn.root.querySelector('[aria-label="#595959"]')!.getAttribute('aria-pressed')).toBe('true');
    expect(btn.tiles()[1].display).toMatchObject({ t0: '供水中', swi: 'on', clr: '#595959' });
    btn.input('[name=t1]', '');
    expect(btn.tiles()[1].display.t0).toBe('水泵');
    const tab = render('tab', { tex2: '补光', icon2: 'fal fa-sun', tex4: '备用', t4: '' });
    await tab.fixture.whenStable();
    expect(tab.root.querySelector<HTMLInputElement>('[name=t2]')!.value).toBe('补光');
    expect(tab.root.querySelector<HTMLInputElement>('[name=ico2]')!.value).toBe('fal fa-sun');
    expect(tab.root.querySelector<HTMLInputElement>('[name=t4]')!.value).toBe('');
    const num = render('num', { unit: '°C', t0: 0 });
    await num.fixture.whenStable();
    expect(num.root.querySelector<HTMLInputElement>('[name=uni]')!.value).toBe('°C');
    expect(num.tiles()[0].display).toMatchObject({ t0: '0', uni: '°C' });
  });

  it('keeps chart slots independent from generic aliases and shows their own imported palettes', async () => {
    const chart = render('cha', { t0: undefined, tex: '不应覆盖', color: '#fff', clr2: '', series: [
      { key: 'a', label: '压力', color: 0 }, { key: 'b', label: 0, color: 'abc' }, { key: 'c', color: '#123456' },
    ] });
    await chart.fixture.whenStable();
    expect(chart.root.querySelector<HTMLInputElement>('[name=title]')!.value).toBe('压力');
    expect(chart.root.querySelector<HTMLInputElement>('[name=t1]')!.value).toBe('0');
    const colors = Array.from(chart.root.querySelectorAll<HTMLInputElement>('input[type=color]'), el => el.value);
    expect(colors).toEqual(['#000000', '#aabbcc', '#34b88d']);
    expect(chart.tiles()[0].series.map(item => item.color)).toEqual(colors);
  });

  it.each([[0, '#000000'], [0xff0000, '#ff0000'], ['ABC', '#aabbcc']] as const)(
    'keeps slider color %s in sync with the custom palette', async (clr, hex) => {
      const view = render('ran', { clr, color: '#ffffff' });
      await view.fixture.whenStable();
      expect(view.root.querySelector<HTMLInputElement>('[data-field=clr] input[type=color]')!.value).toBe(hex);
      expect(view.tiles()[3].display.clr.toLowerCase()).toBe(hex);
    });

  const offset: DeviceUiEndpoint = { id: 1, key: 'offset', role: 'property', valueType: 'number',
    manifestKind: DeviceV2EndpointKind.Property, manifestType: DeviceV2ValueType.Float64,
    readable: true, writable: true, notifies: true, minimum: -50, maximum: 50, step: 0.25, value: -15 };
  const rpm: DeviceUiEndpoint = { ...offset, id: 2, key: 'rpm', minimum: 200, maximum: 500, step: 5, value: 335 };

  async function bind(view: ReturnType<typeof render>, key: string) {
    await view.fixture.whenStable();
    const select = view.root.querySelector<HTMLSelectElement>('select[aria-label="选择设备功能"]')!;
    select.value = key;
    select.dispatchEvent(new Event('change', { bubbles: true }));
    view.fixture.detectChanges();
    await view.fixture.whenStable();
    view.fixture.detectChanges();
  }

  const temperature: DeviceUiEndpoint = { ...offset, writable: false, unit: '°C', step: undefined };

  it('follows the bound sensor unit after adopting an AI reading and keeps a later explicit override', async () => {
    const humidity = { ...temperature, id: 2, key: 'humidity', minimum: 0, maximum: 100, unit: '%', value: 63.8 };
    const sensors = [temperature, humidity];
    const preview = originalAiArrangement(sensors, originalAiTiles(sensors));
    const view = render('num', originalAiDraft(preview, sensors)[0].widget, sensors);
    expect(view.tiles()[1].display).toMatchObject({ val: -15, uni: '°C' });
    await bind(view, humidity.key);
    expect(view.tiles()[1].display).toMatchObject({ val: 63.8, uni: '%', min: 0, max: 100 });
    expect(view.root.querySelector<HTMLInputElement>('[name=uni]')!.value).toBe('%');
    const portable = readOriginalDocument({ format: 'layouter', data: originalAiExport(preview) });
    expect(portable?.dashboard[0]).toMatchObject({ key: temperature.key, uni: '°C' });
    const key = 'editor-ai-unit', doc = { dashboard: [], config: {} };
    const reopen = (widget: OriginalWidget) => {
      const saved = storeOriginalDraft(key, doc, [{ index: -1, widget }])!;
      return render('num', restoreOriginalDraft(saved, doc)![0].widget, sensors);
    };
    try {
      const restored = reopen(view.widget);
      expect(restored.tiles()[1].display).toMatchObject({ val: 63.8, uni: '%' });
      await bind(restored, temperature.key);
      expect(restored.tiles()[1].display.uni).toBe('°C');
      for (const unit of ['自定义', '']) {
        restored.input('[name=uni]', unit);
        const edited = reopen(restored.widget);
        await bind(edited, humidity.key);
        expect(edited.tiles()[1].display.uni).toBe(unit);
      }
    } finally { localStorage.removeItem(key); }
  });

  it('edits the AI text input placeholder without changing input type and reopens the same preview', async () => {
    const message: DeviceUiEndpoint = { ...offset, valueType: 'text', manifestType: DeviceV2ValueType.Text,
      key: 'message', readable: false, value: undefined, maxLength: 24 };
    const entries = originalAiArrangement([message], originalAiTiles([message]));
    const view = render('inp', entries[0].widget, [message]);
    await view.fixture.whenStable();
    const placeholder = (root: HTMLElement) => root.querySelector<HTMLInputElement>('widget-input input')!.placeholder;
    expect(placeholder(view.root)).toBe(entries[0].widget['t0']);
    view.input('[aria-label="提示文字"]', '发送给显示屏');
    expect(placeholder(view.root)).toBe('发送给显示屏');
    expect(view.widget).toMatchObject({ inputMode: 'text', key: 'message' });
    const key = 'editor-ai-placeholder', doc = { dashboard: [], config: {} };
    try {
      const saved = storeOriginalDraft(key, doc, [{ index: -1, widget: view.widget }])!;
      const restored = render('inp', restoreOriginalDraft(saved, doc)![0].widget, [message]);
      expect(placeholder(restored.root)).toBe('发送给显示屏');
      expect(restored.root.querySelector('[name=min]')).toBeNull();
    } finally { localStorage.removeItem(key); }
  });

  it('shows implicit sensor bounds and units without persisting an edit, including during decimal input', async () => {
    const view = render('num', { key: temperature.key }, [temperature]);
    const input = (name: string) => view.root.querySelector<HTMLInputElement>('[name=' + name + ']')!;
    await view.fixture.whenStable();
    expect([input('min').value, input('max').value, input('uni').value]).toEqual(['-50', '50', '°C']);
    expect(view.widget['min']).toBeUndefined();
    expect(view.widget['max']).toBeUndefined();
    expect(view.widget['uni']).toBeUndefined();
    expect(view.tiles()[3].display).toMatchObject({ min: -50, max: 50, uni: '°C' });
    view.input('[name=max]', '0.25');
    expect(input('max').validity.stepMismatch).toBe(false);
    expect(view.tiles()[3].display).toMatchObject({ min: -50, max: 0.25 });
    view.input('[name=min]', '');
    view.input('[name=max]', '');
    await view.fixture.whenStable();
    expect(input('max').placeholder).toBe('50');
    expect(view.tiles()[3].gaugePercent).toBe(35);
    view.input('[name=uni]', '');
    expect(view.tiles()[3].display.uni).toBe('');
  });

  it('keeps the other displayed bound while editing a negative scale but honours a legacy max-only dial', async () => {
    const cold = { ...temperature, maximum: -10, value: -25 };
    const view = render('num', { key: cold.key }, [cold]);
    const legacy = render('num', { key: cold.key, max: 80 }, [cold]);
    await Promise.all([view.fixture.whenStable(), legacy.fixture.whenStable()]);
    expect(legacy.root.querySelector<HTMLInputElement>('[name=min]')!.value).toBe('0');
    expect(legacy.tiles()[2].display).toMatchObject({ min: 0, max: 80 });
    expect(legacy.widget['min']).toBeUndefined();
    view.input('[name=max]', '-20');
    expect(view.widget).toMatchObject({ min: -50, max: -20 });
    expect(view.tiles()[2].gaugePercent).toBeCloseTo(100 * 25 / 30);
    view.input('[name=min]', '');
    view.input('[name=max]', '');
    expect(view.tiles()[2].display).toMatchObject({ min: -50, max: -10 });
    view.input('[name=min]', '-60');
    expect(view.widget).toMatchObject({ min: -60, max: -10 });
  });

  it('uses the selected sensor unit and signed scale in every data preview, then saves that appearance', async () => {
    const view = render('num', { min: 0, max: 100, uni: '单位' }, [temperature, rpm]);
    view.fixture.componentRef.setInput('editing', false);
    view.fixture.detectChanges();
    await bind(view, temperature.key);
    expect(view.widget).toMatchObject({ key: 'offset', min: -50, max: 50, uni: '°C' });
    expect(view.root.querySelector<HTMLInputElement>('[name=min]')!.value).toBe('-50');
    for (const tile of view.tiles()) {
      expect(tile.display).toMatchObject({ min: -50, max: 50, val: -15, uni: '°C' });
      expect(tile.gaugePercent).toBe(35);
      expect(tile.enabled).toBe(false);
    }
    view.click('[aria-label="样式 6，4列4行"]');
    const doc = { dashboard: [], config: {} };
    const key = 'editor-temperature-dial';
    try {
      storeOriginalDraft(key, doc, [{ index: -1, widget: view.widget }]);
      const saved = restoreOriginalDraft(localStorage.getItem(key)!, doc)![0].widget;
      const reopened = render('num', saved, [temperature]);
      expect(reopened.tiles()[5].gaugePercent).toBe(35);
      expect(reopened.root.querySelector('.widgetitem.selected')?.textContent).toContain('°C');
    } finally {
      localStorage.removeItem(key);
    }
    await bind(view, rpm.key);
    expect(view.widget).toMatchObject({ min: 200, max: 500, uni: '' });
    expect(view.tiles()[5].gaugePercent).toBe(45);
  });

  it('retains deliberate unit and scale edits and never modifies an imported gauge on a value update', async () => {
    const view = render('num', { min: 0, max: 100, uni: '单位' }, [temperature]);
    view.fixture.componentRef.setInput('editing', false);
    view.fixture.detectChanges();
    await view.fixture.whenStable();
    view.input('[name=uni]', '');
    view.input('[name=min]', '-20');
    await bind(view, temperature.key);
    expect(view.widget).toMatchObject({ min: -20, max: 50, uni: '' });
    const existing = render('num', { min: -80, max: 120, unit: '摄氏度' }, [temperature]);
    await bind(existing, temperature.key);
    existing.fixture.componentRef.setInput('endpoints', [{ ...temperature, minimum: -10, maximum: 0, value: -5 }]);
    existing.fixture.detectChanges();
    expect(existing.widget).toMatchObject({ min: -80, max: 120, unit: '摄氏度' });
    expect(existing.widget['uni']).toBeUndefined();
    expect(existing.tiles()[3].display).toMatchObject({ min: -80, max: 120, uni: '摄氏度', val: -5 });
  });

  it('does not carry a previous device scale across to an unbounded sensor', async () => {
    const next = { ...rpm, minimum: undefined, maximum: undefined, step: undefined, unit: 'r/min' };
    const view = render('num', { min: 0, max: 100, uni: '单位' }, [temperature, next]);
    view.fixture.componentRef.setInput('editing', false);
    view.fixture.detectChanges();
    await bind(view, temperature.key);
    await bind(view, next.key);
    expect(view.widget).toMatchObject({ min: 0, max: 100, uni: 'r/min' });
  });

  it('matches typed gauge keys exactly without leaking readings between choices', async () => {
    const view = render('num', { min: 0, max: 100, uni: '单位' }, [temperature, rpm, { ...rpm, id: 3 }]);
    view.fixture.componentRef.setInput('editing', false);
    view.fixture.detectChanges();
    await view.fixture.whenStable();
    view.input('[name=key]', temperature.key);
    expect(view.tiles()[4].display).toMatchObject({ min: -50, max: 50, uni: '°C', val: -15 });
    for (const key of ['offse', rpm.key]) {
      view.input('[name=key]', key);
      expect(view.tiles()[4].display).toMatchObject({ min: 0, max: 100, uni: '', val: '—' });
    }
  });

  for (const type of ['ran', 'inp']) {
    it(type + ' fills a fresh editor from the chosen capability and updates every style preview', async () => {
      const view = render(type, { min: 0, max: 100, step: 1 }, [offset, rpm]);
      view.fixture.componentRef.setInput('editing', false);
      view.fixture.detectChanges();
      if (type === 'inp') view.click('[data-field=inputMode] button:nth-child(2)');
      await bind(view, 'offset');
      expect(view.widget).toMatchObject({ key: 'offset', min: -50, max: 50, step: 0.25 });
      for (const tile of view.tiles()) {
        expect(tile.display).toMatchObject({ min: -50, max: 50, val: -15 });
        expect(tile.step).toBe(0.25);
      }
      await bind(view, 'rpm');
      expect(view.widget).toMatchObject({ key: 'rpm', min: 200, max: 500, step: 5 });
      expect(view.root.querySelector<HTMLInputElement>('[name=min]')!.value).toBe('200');
      expect(view.root.querySelector<HTMLInputElement>('[name=step]')!.value).toBe('5');
      for (const tile of view.tiles()) expect(tile.display).toMatchObject({ min: 200, max: 500, val: 335 });
    });

    it(type + ' keeps narrower manual limits when selecting a compatible capability', async () => {
      const view = render(type, { inputMode: 'number', min: 0, max: 100 }, [offset]);
      view.fixture.componentRef.setInput('editing', false);
      view.fixture.detectChanges();
      await view.fixture.whenStable();
      view.input('[name=min]', '-20');
      view.input('[name=max]', '-10');
      view.input('[name=step]', '0.5');
      await bind(view, 'offset');
      expect(view.widget).toMatchObject({ min: -20, max: -10, step: 0.5 });
      expect(view.tiles()[0].display).toMatchObject({ min: -20, max: -10, val: -15 });
      expect(view.tiles()[0].step).toBe(0.5);
    });
  }

  it('uses device limits for untouched properties when only the step has been edited', async () => {
    const view = render('ran', { min: 0, max: 100 }, [offset]);
    view.fixture.componentRef.setInput('editing', false);
    view.fixture.detectChanges();
    await view.fixture.whenStable();
    view.input('[name=step]', '0.5');
    await bind(view, 'offset');
    expect(view.widget).toMatchObject({ min: -50, max: 50, step: 0.5 });
  });

  it('refreshes the allowed bindings as the button type changes and excludes ambiguous keys', () => {
    const lamp = { key: 'lamp', role: 'property', valueType: 'boolean', value: true, readable: true };
    const fields = [lamp, { ...lamp, key: 'a' }, { ...lamp, key: 'a' },
      { key: 'go', role: 'action', valueType: 'null' }] as DeviceUiEndpoint[];
    const { page, click, tiles } = render('btn', { mode: 0 }, fields);
    expect(page.options.map(x => x.key)).toEqual(['go']);
    click('[data-field=mode] button:nth-child(2)');
    expect(page.options.map(x => x.key)).toEqual(['lamp']);
    expect(tiles().every(tile => tile.value === true)).toBe(true);
    click('[data-field=mode] button:nth-child(3)');
    expect(page.options).toEqual([]);
    expect(page.previewValue).toBeUndefined();
  });

  it('uses the selected icon family and edits only the draft until the checkmark is tapped', () => {
    const { page, click, widget } = render('btn');
    const confirmed = vi.fn(), removed = vi.fn(), cancelled = vi.fn();
    page.confirmed.subscribe(confirmed);
    page.removed.subscribe(removed);
    page.cancelled.subscribe(cancelled);
    click('.icon-box button');
    click('.tab-box button:last-child');
    click('[aria-label="fal fa-lightbulb"]');
    expect(widget['ico']).toBe('fal fa-lightbulb');
    expect(confirmed).not.toHaveBeenCalled();
    click('.apply-widget');
    expect(confirmed).toHaveBeenCalledOnce();
    click('.icon-box button');
    click('.back');
    expect(cancelled).not.toHaveBeenCalled();
    click('.back');
    click('.delete');
    expect(cancelled).toHaveBeenCalledOnce();
    expect(removed).toHaveBeenCalledOnce();
  });

  it('keeps realtime settings local and does not treat a stored false value as checked', () => {
    const { widget, click } = render('ran', { rt: 'false' });
    click('[data-field=rt] button');
    expect(widget['rt']).toBe(true);
    click('[data-field=rt] button');
    expect(widget['rt']).toBe(false);
  });

  it('copies only the selected local image slot and leaves the imported list untouched', () => {
    const list = Object.freeze([Object.freeze({ url: 'https://example.invalid/private/value' })]);
    const { page, widget } = render('img', { list });
    expect(page.imageAt(0)).toBe('retained');
    page.chooseImage(4, 'https://example.invalid/image');
    expect(widget['list']).toBe(list);
    page.chooseImage(4, 'assets/img/bg/4.jpg');
    expect(page.imageAt(4)).toBe('assets/img/bg/4.jpg');
    expect(widget['img']).toBe(4);
    expect(list).toHaveLength(1);
    expect(page.imageAt(0)).toBe('retained');
    page.chooseImage(0, '');
    expect(page.imageAt(0)).toBe('');
    expect(list[0].url).toContain('private/value');
  });

  it.each(['btn', 'vid', 'img'])('never exposes inherited commands or media URLs in %s', type => {
    const privateText = 'https://example.invalid/private/value';
    const { root } = render(type, { mode: 2, url: privateText, cus: privateText, list: [{ url: privateText }] });
    expect(root.innerHTML).not.toContain(privateText);
    expect(Array.from(root.querySelectorAll('input'), field => field.value)).not.toContain(privateText);
  });
});
