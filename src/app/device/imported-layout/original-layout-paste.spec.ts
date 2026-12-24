import { parseOriginalLayoutPaste } from './original-layout-paste';
import { restoreOriginalDraft, storeOriginalDraft } from './original-draft';
import { encodeOriginalZipson } from './original-ai-export';
import { decodeOriginalZipson } from './original-zipson';

// Original Blinker master: IeconfigPage.default, no extra codec dependency.
const originalExport = "{¨config¨{¨headerColor¨¨transparent¨¨headerStyle¨¨light¨¨background¨{¨img¨¨assets/img/headerbg.jpg¨¨isFull¨«}}¨dashboard¨|{¨type¨¨btn¨¨ico¨¨fal fa-power-off¨¨mode¨É¨t0¨¨点我开关灯¨¨t1¨¨文本2¨¨bg¨É¨cols¨Ë¨rows¨Ë¨key¨¨btn-abc¨´x´Ï´y´Ê¨speech¨|÷¨lstyle¨É}{ßA¨tex¨ßF¨blinker入门示例¨ßHßIßJËßC´´ßKÍßLÊßM¨tex-272¨´x´É´y´ÉßO|÷ßPÊ¨clr¨¨#FFF¨}{ßA¨num¨ßF¨点击按键¨ßC¨fal fa-comment-dots¨ßT¨#389BEE¨¨min¨É¨max¨¢1c¨uni¨´次´ßJÉßKËßLËßM¨num-abc¨´x´É´y´ÊßO|÷}{ßAßBßC¨fal fa-pencil-alt¨ßEÉßF¨点我计数¨ßHßIßJÉßKËßLËßM¨btn-123¨´x´Í´y´ÊßO|÷ßPÉßT¨#595959¨}÷}";

const layout = { version: '2.0.0', config: {}, dashboard: [
  { type: 'btn', key: 'lamp', t0: '点我开关灯', mode: 0, x: 0, y: 0, cols: 2, rows: 2, lstyle: 0 },
  { type: 'num', key: 'temperature', t0: '温度', min: -1.25, max: 40, x: 2, y: 0, cols: 2, rows: 2, lstyle: 0 },
] };

describe('original Blinker layout paste parsing', () => {
  it('accepts an original empty canvas whose configuration uses a keyed empty-object template', () => {
    // Zipson 0.2.12 stringify({ dashboard: [], config: { header: {}, background: {} } }).
    // Each empty object still has an explicit key; this is not an empty array template.
    const text = '{¨dashboard¨|÷¨config¨{¦‡¨header¨¨background¨—}}';
    const expected = { dashboard: [], config: { header: {}, background: {} } };
    const parsed = parseOriginalLayoutPaste(text);
    expect(decodeOriginalZipson(text)).toEqual(expected);
    expect(JSON.parse(parsed.json)).toEqual(expected);
    expect(parsed.document).toEqual(expected);
    expect(parseOriginalLayoutPaste(encodeOriginalZipson(expected)).document).toEqual(parsed.document);
  });

  it('retains keyed empty placeholders beside a nonempty original dashboard', () => {
    // Literal original Zipson output. Preserve metadata in JSON without promoting it to commands.
    const text = '{¨dashboard¨|{¨type¨¨tex¨¨key¨´a´¨t0¨´空´¨meta¨{¦‡¨left¨¨right¨—}}÷}';
    const parsed = parseOriginalLayoutPaste(text);
    expect(JSON.parse(parsed.json).dashboard[0]).toEqual({ type: 'tex', key: 'a', t0: '空', meta: { left: {}, right: {} } });
    expect(parsed.document.dashboard[0]).toMatchObject({ type: 'tex', t0: '空' });
  });

  it('round-trips empty layouts and special captions through export and paste', () => {
    for (const caption of ['', '中文😀´¨\\|÷§µß¦‡—^þ', '第一行\n第二行\t\r\u0000', 'é\u0301与引号"']) {
      const source = { dashboard: [{ ...layout.dashboard[0], t0: caption }] };
      const encoded = encodeOriginalZipson(source);
      const parsed = parseOriginalLayoutPaste(encoded);
      expect(JSON.parse(parsed.json)).toEqual(source);
      expect(parsed.document.dashboard[0]['t0']).toBe(caption);
      expect(parseOriginalLayoutPaste(parsed.json).document).toEqual(parsed.document);
    }
    for (const source of [[], { dashboard: [] }]) {
      expect(parseOriginalLayoutPaste(encodeOriginalZipson(source)).document.dashboard).toEqual([]);
    }
  });

  it.each(['|¦‡—÷', '|¦‡þ—÷', '{¦‡¨header¨}', '{¦‡¨__proto__¨—}'])(
    'still rejects empty array templates, truncated templates and unsafe keys: %s', text => {
      expect(() => decodeOriginalZipson(text)).toThrow();
    });

  it.each([
    '{¨dashboard¨|{¨type¨¨tex¨¨key¨´a´}÷ß0|÷}',
    '{¨dashboard¨|¦¨type¨¨key¨ß2‡¨tex¨´a´´b´—÷}',
  ])('rejects a second value for a ZIPSON object or template field: %s', text => {
    expect(() => decodeOriginalZipson(text)).toThrow(SyntaxError);
    expect(() => parseOriginalLayoutPaste(text)).toThrow();
  });

  it.each([
    '{"dashboard":[{"type":"tex","key":"temp"}],"dashboard":[]}',
    '{"dashboard":[{"type":"tex","key":"a","ke\\u0079":"b"}]}',
  ])('rejects a JSON field that would silently replace its earlier value: %s', text => {
    expect(() => parseOriginalLayoutPaste(text)).toThrow();
  });

  it('keeps explicit empty arrays, string punctuation and repeated bindings on different widgets', () => {
    const copy = { dashboard: [
      { type: 'tex', key: 'temp', t0: '温度: "内部"', extra: { 'a:b': '\\":' } },
      { type: 'tex', key: 'temp', t0: 'Time 12:00' },
    ] };
    expect(JSON.parse(parseOriginalLayoutPaste(JSON.stringify(copy)).json)).toEqual(copy);
    expect(parseOriginalLayoutPaste('[]').document.dashboard).toEqual([]);
  });

  it('decodes the same Zipson export as the original editor and keeps its JSON', () => {
    const before = JSON.stringify(layout);
    const result = parseOriginalLayoutPaste(originalExport);
    expect(result.document.dashboard).toHaveLength(4);
    expect(JSON.parse(result.json).dashboard[0]).toMatchObject({ key: 'btn-abc', t0: '点我开关灯', x: 6, y: 1 });
    expect(parseOriginalLayoutPaste(result.json).document).toEqual(result.document);
    expect(JSON.stringify(layout)).toBe(before);
  });

  it('retains JSON input and supports the original dashboard array', () => {
    expect(JSON.parse(parseOriginalLayoutPaste(JSON.stringify(layout)).json)).toEqual(layout);
    const result = parseOriginalLayoutPaste(JSON.stringify(layout.dashboard));
    expect(JSON.parse(result.json)).toEqual(layout.dashboard);
    expect(result.document.dashboard).toMatchObject(layout.dashboard);
  });

  // Pasted rows use index -1, so there is no original widget to fall back to on reopen.
  function reopen(input: string) {
    const parsed = parseOriginalLayoutPaste(input);
    const base = { config: {}, dashboard: [] };
    const entries = parsed.document.dashboard.map(widget => ({ index: -1, widget }));
    const key = 'test-original-paste-round-trip';
    try {
      storeOriginalDraft(key, base, entries);
      const raw = localStorage.getItem(key)!;
      return { source: JSON.parse(parsed.json), raw, widgets: restoreOriginalDraft(raw, base)!.map(entry => entry.widget) };
    } finally {
      localStorage.removeItem(key);
    }
  }

  it('saves chart series by slot without overwriting explicit fields or copying nested metadata', () => {
    const source = { dashboard: [
      { type: 'cha', key: 'trend', tex: 'ignored', color: 'ignored', t1: '', key2: '', clr2: 0, series: [
        { key: 'temperature', label: 'Air', color: '#123456', meta: 'not-a-visual-field' },
        { key: 'humidity', label: 'ignored', color: 0 },
        { key: 'ignored', label: 0, color: '#abcdef' },
      ] },
      { type: 'cha', series: [null, { key: 'pressure', label: 'Pressure' }, { key: 'switch', label: false }] },
    ] };
    const { source: original, widgets, raw } = reopen(JSON.stringify(source));
    expect(original).toEqual(source);
    expect(raw).not.toContain('not-a-visual-field');
    expect(widgets[0]).toMatchObject({ key0: 'temperature', t0: 'Air', clr: '#123456',
      key1: 'humidity', t1: '', clr1: 0, key2: '', t2: 0, clr2: 0 });
    expect(widgets[1]).toMatchObject({ key1: 'pressure', t1: 'Pressure', key2: 'switch', t2: 'false' });
    expect(widgets[1]).not.toHaveProperty('key0');
    expect(widgets[1]).not.toHaveProperty('bg');
  });

  it('retains the selected bundled picture without storing remote image addresses', () => {
    const { widgets, raw } = reopen(JSON.stringify([{ type: 'img', img: '1', list: [
      { url: 'https://example.invalid/other.jpg' }, { url: 'assets/img/bg/2.jpg' },
    ] }, { type: 'img', img: '0' }]));
    expect(raw).not.toContain('example.invalid');
    expect(widgets[0]).toMatchObject({ img: 1, list: [{ url: '' }, { url: 'assets/img/bg/2.jpg' }] });
    expect(widgets[1]).toMatchObject({ img: 0 });
  });

  it('normalizes old realtime aliases using the editor toggle rules for JSON and ZIPSON', () => {
    const flags = [1, '1', 'true', true, 0, '0', 'false', false];
    const { widgets } = reopen(JSON.stringify(flags.map((rt, i) => ({ type: i % 2 ? 'ran' : 'num', rt }))));
    expect(widgets.map(widget => widget['rt'])).toEqual([true, true, true, true, false, false, false, false]);
    const pasted = reopen('|{¨type¨¨ran¨¨rt¨Ê}{¨type¨¨cha¨¨series¨|{¨key¨¨temp¨¨label¨¨温度¨}÷}÷');
    expect(pasted.widgets).toMatchObject([{ rt: true }, { key0: 'temp', t0: '温度' }]);
  });

  it.each([
    { type: 'cha', series: Array(4).fill({ key: 'overflow' }) },
    { type: 'img', list: Array(6).fill({ url: 'assets/img/bg/1.jpg' }) },
    { type: 'img', img: '5' },
  ])('rejects unrepresentable slots before the user replaces the draft: %o', widget => {
    expect(() => parseOriginalLayoutPaste(JSON.stringify([widget]))).toThrow();
  });

  it.each(['', 'µ', '§', 'true', '123', '"hello"', '{', '|', '{}', '{"dashboard":"broken"}',
    '{"dashboard":[null]}', '{"dashboard":[{}]}', '{"dashboard":[],"config":null}'])(
    'rejects incomplete or non-layout input: %s', text => {
      expect(() => parseOriginalLayoutPaste(text)).toThrow();
    });

  it('refuses a truncated Zipson document and trailing data', () => {
    const text = originalExport;
    expect(() => parseOriginalLayoutPaste(text.slice(0, -1))).toThrow();
    expect(() => parseOriginalLayoutPaste(text + '§')).toThrow();
  });

  it.each(['__proto__', 'constructor', 'prototype'])('rejects reserved object keys: %s', key => {
    const text = '{"dashboard":[],"config":{' + JSON.stringify(key) + ':{"polluted":true}}}';
    expect(() => parseOriginalLayoutPaste(text)).toThrow();
    expect(Object.prototype).not.toHaveProperty('polluted');
  });

  it('bounds source length, expansion, depth and widget count', () => {
    expect(() => parseOriginalLayoutPaste(' '.repeat(256 * 1024 + 1))).toThrow();
    expect(() => parseOriginalLayoutPaste(JSON.stringify({ dashboard: Array(201).fill(layout.dashboard[0]) }))).toThrow();
    let nested: unknown = 0;
    for (let i = 0; i < 24; i++) nested = [nested];
    expect(() => parseOriginalLayoutPaste(JSON.stringify({ dashboard: [], nested }))).toThrow();
    const broad = JSON.stringify({ dashboard: [], rows: Array(33000).fill(0) });
    expect(() => parseOriginalLayoutPaste(broad)).toThrow();
    expect(() => parseOriginalLayoutPaste('{"dashboard":[],"n":1e309}')).toThrow();
  });

  it.each([{ x: 7, cols: 2 }, { y: -1 }, { cols: 0 }, { rows: 201 }, { x: null }])(
    'does not silently repair explicit damaged grid data: %o', bad => {
      expect(() => parseOriginalLayoutPaste(JSON.stringify({ dashboard: [{ ...layout.dashboard[0], ...bad }] }))).toThrow();
    });

  it('retains unknown data as JSON without treating device metadata as the layout', () => {
    const source = { ...layout, deviceName: 'not-a-target', actions: [{ cmd: 'not-executed' }] };
    expect(JSON.parse(parseOriginalLayoutPaste(JSON.stringify(source)).json)).toEqual(source);
    expect(() => parseOriginalLayoutPaste('{"deviceName":"not-a-layout"}')).toThrow();
  });
});
