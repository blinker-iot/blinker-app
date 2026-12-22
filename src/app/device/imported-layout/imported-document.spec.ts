import { LAYOUTER2_PREVIEW_DATA } from '../layouter2/layouter2-preview.data';
import { originalBackground, originalSkin, readOriginalDocument } from './imported-document';

const read = (data: unknown, format = 'layouter') => readOriginalDocument({ format, data });

describe('readOriginalDocument', () => {
  it('displays old labels without a backdrop but respects an explicit solid background', () => {
    const label = { type: 'tex', t0: '土壤湿度1', key: 'soil', cols: 2, rows: 1, size: 14 };
    const doc = read({ dashboard: [label, { ...label, bg: 0 }, { ...label, bg: '1' }, { type: 'btn' }] })!;
    expect(doc.dashboard.map(originalBackground)).toEqual([2, 0, 1, 0]);
    expect(doc.dashboard[0]).not.toHaveProperty('bg');
    expect(label).not.toHaveProperty('bg');
  });

  it('restores the built-in Blinker Zipson example with exact positions and text', () => {
    // Blinker master, sections/devcenter/pages/editlayouter/ieconfig/ieconfig.page.ts, IeconfigPage.default
    const original = '{¨config¨{¨headerColor¨¨transparent¨¨headerStyle¨¨light¨¨background¨{¨img¨¨assets/img/headerbg.jpg¨¨isFull¨«}}¨dashboard¨|{¨type¨¨btn¨¨ico¨¨fal fa-power-off¨¨mode¨É¨t0¨¨点我开关灯¨¨t1¨¨文本2¨¨bg¨É¨cols¨Ë¨rows¨Ë¨key¨¨btn-abc¨´x´Ï´y´Ê¨speech¨|÷¨lstyle¨É}{ßA¨tex¨ßF¨blinker入门示例¨ßHßIßJËßC´´ßKÍßLÊßM¨tex-272¨´x´É´y´ÉßO|÷ßPÊ¨clr¨¨#FFF¨}{ßA¨num¨ßF¨点击按键¨ßC¨fal fa-comment-dots¨ßT¨#389BEE¨¨min¨É¨max¨¢1c¨uni¨´次´ßJÉßKËßLËßM¨num-abc¨´x´É´y´ÊßO|÷}{ßAßBßC¨fal fa-pencil-alt¨ßEÉßF¨点我计数¨ßHßIßJÉßKËßLËßM¨btn-123¨´x´Í´y´ÊßO|÷ßPÉßT¨#595959¨}÷}';
    const doc = read(original)!;
    expect(doc.config).toEqual({
      headerColor: 'transparent', headerStyle: 'light',
      background: { img: 'assets/img/headerbg.jpg', isFull: false },
    });
    expect(originalSkin(doc)).toEqual(doc.config);
    expect(doc.dashboard).toMatchObject([
      { type: 'btn', key: 'btn-abc', x: 6, y: 1, cols: 2, rows: 2, lstyle: 0, t0: '点我开关灯' },
      { type: 'tex', key: 'tex-272', x: 0, y: 0, cols: 4, rows: 1, lstyle: 1, t0: 'blinker入门示例' },
      { type: 'num', key: 'num-abc', x: 0, y: 1, cols: 2, rows: 2, max: 100, uni: '次', t0: '点击按键' },
      { type: 'btn', key: 'btn-123', x: 4, y: 1, cols: 2, rows: 2, t0: '点我计数', speech: [] },
    ]);
    expect(read(JSON.stringify(original))).toEqual(doc);
    expect(read(JSON.stringify(doc))).toEqual(doc);
    const wrapped = { dashboard: '  ', elements: {}, config: { layouter: original } };
    expect(read(wrapped)?.dashboard).toEqual(doc.dashboard);
    expect(originalSkin(read(wrapped))).toEqual(doc.config);
    expect(read(original.slice(0, -1))).toBeUndefined();
  });

  it('retains the original header and tile styles across nested panel wrappers', () => {
    const config = { headerStyle: 'dark', background: { img: 'assets/img/bg/4.jpg', isFull: false } };
    const dashboard = [0, '1', 2, '3', 4, 'url(bad)'].map((bg, i) =>
      ({ type: 'tex', key: 'label-' + i, bg, size: 14, clr: '#123456', t0: '工作模式', t1: '手动' }));
    const doc = read({ config: { ...config, layouter: JSON.stringify({ config: {}, dashboard }) } })!;
    expect(originalSkin(doc)).toEqual({ ...config, headerColor: 'transparent' });
    expect(doc.dashboard.map(w => w.bg)).toEqual([0, 1, 2, 3, 0, 0]);
    expect(doc.dashboard[2]).toMatchObject(dashboard[2]);
    const cleared = read({ config: { ...config, layouter: { config: { background: { img: '' } }, dashboard } } });
    expect(originalSkin(cleared)).toEqual(originalSkin());
  });

  it('restricts the skin to the built-in Blinker images and header styles', () => {
    const skin = (img: unknown) => originalSkin(read({
      config: { headerStyle: 'url(bad)', headerColor: 'url(bad)', background: { img, isFull: true, token: 'private' } },
      dashboard: [],
    }));
    expect(originalSkin()).toEqual({ headerColor: 'transparent', headerStyle: 'light', background: { img: '', isFull: false } });
    for (const prefix of ['', 'f']) {
      for (let i = 1; i <= 5; i++) {
        const img = 'assets/img/bg/' + prefix + i + '.jpg';
        expect(skin(img)).toEqual({ headerColor: 'transparent', headerStyle: 'dark', background: { img, isFull: true } });
      }
    }
    for (const img of ['http://example.invalid/a.jpg', '//example.invalid/4.jpg', 'data:image/png;base64,AAAA',
      'assets/img/bg/4.jpg?token=private', 'assets/img/bg/4.jpg#fragment', 'assets/img/bg/6.jpg',
      'assets/img/bg/../4.jpg', 'assets/img/bg/%34.jpg', 'assets/img/bg/thumbnail/4.jpg', ['assets/img/bg/4.jpg']]) {
      expect(skin(img)).toEqual(originalSkin());
    }
  });

  it('decodes repeated rows as independent widgets, including nested templates and references', () => {
    const data = '|¦¨key¨¨props¨¦¨max¨¨min¨‡¨type¨‡´a´¢1c£-1.-8¨num¨´b´º0Ý0ß5þ—÷';
    const doc = read({ dashboard: data })!;
    expect(doc.dashboard).toHaveLength(3);
    expect(doc.dashboard.map(item => item.key)).toEqual(['a', 'b', 'b']);
    for (const item of doc.dashboard) {
      expect(item).toMatchObject({ type: 'num', props: { max: 100, min: -1.008 } });
    }
    doc.dashboard[1]['props'].max = 99;
    expect(doc.dashboard[2]['props'].max).toBe(100);
    const escaped = read('|{¨type¨¨tex¨¨t0¨¨\\¨a\\\\b¨¨scale¨¥-0,25}^3÷')!;
    expect(escaped.dashboard).toHaveLength(4);
    expect(escaped.dashboard[3]).toMatchObject({ t0: '¨a\\b', scale: -0.25 });
  });

  it('rejects malformed, polluted and oversized Zipson streams without expanding them', () => {
    for (const data of [
      '|{¨type¨ß7}÷', '|{¨type¨¨btn¨¨size¨º0}÷', '|{¨type¨¨btn¨}÷junk',
      '{¨__proto__¨{¨bad¨»}¨dashboard¨|÷}', '|¦¨constructor¨‡É—÷', '|¦‡—÷',
      '|þ÷', '|{¨type¨¨btn¨}^zzzzzzz÷', '|{¨type¨¨btn¨¨t0¨¨unterminated}÷',
      '|{¨type¨¨tex¨¨t0¨¨' + 'a'.repeat(16_384) + '¨}^1c÷',
      '|'.repeat(30) + '÷'.repeat(30), '|{¨type¨¨' + 'a'.repeat(262_144) + '¨}÷',
    ]) expect(read(data)).toBeUndefined();
  });

  it('preserves the Blinker guest panel including chart series, image lists and actions', () => {
    const fixture = LAYOUTER2_PREVIEW_DATA;
    const doc = read(JSON.stringify(fixture))!;
    expect(doc.dashboard).toHaveLength(fixture.dashboard.length);
    fixture.dashboard.forEach((widget, i) => expect(doc.dashboard[i]).toMatchObject(widget));
    expect(doc.config).toEqual(fixture.config);
    expect(doc['actions']).toEqual(fixture.actions);
    expect(doc['triggers']).toEqual(fixture.triggers);
    expect(doc['version']).toBe('2.0.0');
  });

  it('reads all three snapshot formats and JSON at the document or widget-list boundary', () => {
    const items = [{ type: 'btn', key: 'switch', mode: 1 }];
    for (const format of ['layouter', 'dashboard', 'elements']) {
      for (const data of [items, JSON.stringify(items), { dashboard: items },
        { elements: JSON.stringify(items) }, { layouter: JSON.stringify({ dashboard: items }) },
        { config: { layouter: JSON.stringify({ dashboard: items }) } }]) {
        expect(read(data, format)?.dashboard[0]).toMatchObject(items[0]);
      }
    }
  });

  it('skips only empty placeholders across every pair of original layout fields', () => {
    const wrapped = (...fields: unknown[]) => {
      const [dashboard, elements, layouter, nested, nestedDashboard, nestedElements] = fields;
      return { dashboard, elements, layouter, config: { layouter: nested, dashboard: nestedDashboard, elements: nestedElements } };
    };
    const fresh = [{ type: 'btn', key: 'fresh' }];
    const older = [{ type: 'tex', key: 'older' }];
    for (let high = 0; high < 5; high++) {
      for (let low = high + 1; low < 6; low++) {
        const resolve = (value: unknown) => {
          const fields = Array(6).fill(null);
          fields[high] = value;
          fields[low] = JSON.stringify(older);
          return read(wrapped(...fields))?.dashboard;
        };
        for (const empty of [null, '', ' \t\n', {}]) expect(resolve(empty)).toMatchObject(older);
        expect(resolve(fresh)).toMatchObject(fresh);
        for (const blank of [[], '[]', { dashboard: [] }]) expect(resolve(blank)).toEqual([]);
        for (const invalid of ['broken', [null], { version: 'unknown' }]) expect(resolve(invalid)).toBeUndefined();
      }
    }
  });

  it('distinguishes an intentionally blank dashboard from a summary or damaged record', () => {
    expect(read({ dashboard: [] })).toEqual({ dashboard: [], config: {} });
    expect(read([], 'elements')?.dashboard).toEqual([]);
    expect(readOriginalDocument(undefined)).toBeUndefined();
    expect(readOriginalDocument({ format: 'layouter' })).toBeUndefined();
    expect(read([], 'none')).toBeUndefined();
    expect(read([], 'unknown')).toBeUndefined();
    for (const input of [null, '', 'null', '{', {}, { version: '2.0.0' },
      { dashboard: [null, 1, {}, false] }, { config: { background: { img: '' } } }]) {
      expect(read(input)).toBeUndefined();
    }
  });

  it('keeps duplicates, deliberate overlap, extra fields and independent local edits', () => {
    const original = {
      version: '2.0.0',
      config: { background: { img: 'sample.png' } },
      dashboard: [
        { type: 'custom', key: 'k', x: 0, y: 58, cols: 4, rows: 3, lstyle: 9, custom: [1, 2] },
        { type: 'tex', key: 'k', x: 0, y: 58, cols: 4, rows: 3, lstyle: 1, t0: '文字' },
      ],
    };
    const doc = read(original)!;
    expect(doc).toEqual(original);
    doc.config['background'].img = 'edited.png';
    doc.dashboard[0]['custom'].push(3);
    doc.dashboard[1].x = 4;
    const edited = read(doc)!;
    expect(edited).toEqual(doc);
    expect(read(JSON.stringify(edited))).toEqual(doc);
    expect(edited.dashboard[0]['custom']).not.toBe(doc.dashboard[0]['custom']);
    expect(original.config.background.img).toBe('sample.png');
    expect(original.dashboard[0].custom).toEqual([1, 2]);
    expect(original.dashboard[1].x).toBe(0);
  });

  it('uses the edited dashboard even when a legacy elements field remains', () => {
    const local = read({ elements: [{ type: 'btn', key: 'a' }] }, 'elements')!;
    local.dashboard = [];
    expect(read(local)?.dashboard).toEqual([]);
  });

  it('fills missing coordinates per layer without moving fixed widgets', () => {
    const doc = read([
      { type: 'missing', key: 'a', y: 0, cols: '2', rows: '1' },
      { type: 'btn', key: 'a', x: 0, y: 0, cols: 2, rows: 1, layerIndex: 1 },
      { type: 'tex', key: 'a', x: 0, layerIndex: 0 },
      { type: 'tex', key: 'a', x: 0, layerIndex: 2 },
      { type: 'map', x: 0, cols: 8, layerIndex: 3 },
    ])!;
    expect(doc.dashboard.map(item => [item.x, item.y])).toEqual([[2, 0], [0, 0], [0, 0], [0, 0], [0, 1]]);
    expect(doc.dashboard[0]).toMatchObject({ cols: 2, rows: 1, lstyle: 0 });
    expect(doc.dashboard[4]['layerIndex']).toBe(1);
  });

  it('bounds invalid dimensions while retaining recoverable entries', () => {
    const partial = read([null, 42, { key: 'loose', cols: -1, rows: 1e30, x: Infinity, y: -1 }])!;
    expect(partial.dashboard).toEqual([
      { key: 'loose', type: 'unknown', x: 0, y: 0, cols: 1, rows: 1, lstyle: 0 },
    ]);
  });

  it('keeps tall imported tiles within the full scrollable grid', () => {
    const tall = { type: 'custom', key: 'panel', x: 0, y: 188, cols: 8, rows: 12, layerIndex: 0 };
    expect(read([tall])?.dashboard[0]).toMatchObject(tall);
  });

  it('never evaluates input or calls object hooks', () => {
    let invoked = false;
    const hook = () => { invoked = true; return []; };
    expect(read('({ dashboard: [] })')).toBeUndefined();
    expect(read({ get dashboard() { return hook(); } })).toBeUndefined();
    expect(read({ dashboard: [], toJSON: hook })).toBeUndefined();
    expect(read({ dashboard: [{ type: 'btn', x: { valueOf: hook } }] })).toBeUndefined();
    expect(invoked).toBe(false);
  });

  it('does not copy prototype mutation keys, including keys nested in widget settings', () => {
    const doc = read('{"dashboard":[{"type":"test","__proto__":{"owned":true},' +
      '"options":{"constructor":{"prototype":{"owned":true}},"prototype":1,"text":"ok"}}]}')!;
    expect(doc.dashboard[0]['options']).toEqual({ text: 'ok' });
    expect(Object.hasOwn(doc.dashboard[0], '__proto__')).toBe(false);
    expect(Object.hasOwn(Object.prototype, 'owned')).toBe(false);
  });

  it('rejects excessive input before recursive traversal or making partial dashboards', () => {
    const deep: any = { dashboard: [], config: {} };
    let current = deep.config;
    for (let i = 0; i < 30; i++) current = current.inner = {};
    const cycle: any = { dashboard: [] };
    cycle.config = cycle;
    for (const input of [cycle, deep, ' '.repeat(1024 * 1024 + 1) + '[]',
      new Array(1_000_000), Array.from({ length: 201 }, () => ({ type: 'btn' }))]) {
      expect(read(input)).toBeUndefined();
    }
  });
});
