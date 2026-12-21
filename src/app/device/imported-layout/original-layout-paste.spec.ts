import { parseOriginalLayoutPaste } from './original-layout-paste';

// Original Blinker master: IeconfigPage.default, no extra codec dependency.
const originalExport = "{¨config¨{¨headerColor¨¨transparent¨¨headerStyle¨¨light¨¨background¨{¨img¨¨assets/img/headerbg.jpg¨¨isFull¨«}}¨dashboard¨|{¨type¨¨btn¨¨ico¨¨fal fa-power-off¨¨mode¨É¨t0¨¨点我开关灯¨¨t1¨¨文本2¨¨bg¨É¨cols¨Ë¨rows¨Ë¨key¨¨btn-abc¨´x´Ï´y´Ê¨speech¨|÷¨lstyle¨É}{ßA¨tex¨ßF¨blinker入门示例¨ßHßIßJËßC´´ßKÍßLÊßM¨tex-272¨´x´É´y´ÉßO|÷ßPÊ¨clr¨¨#FFF¨}{ßA¨num¨ßF¨点击按键¨ßC¨fal fa-comment-dots¨ßT¨#389BEE¨¨min¨É¨max¨¢1c¨uni¨´次´ßJÉßKËßLËßM¨num-abc¨´x´É´y´ÊßO|÷}{ßAßBßC¨fal fa-pencil-alt¨ßEÉßF¨点我计数¨ßHßIßJÉßKËßLËßM¨btn-123¨´x´Í´y´ÊßO|÷ßPÉßT¨#595959¨}÷}";

const layout = { version: '2.0.0', config: {}, dashboard: [
  { type: 'btn', key: 'lamp', t0: '点我开关灯', mode: 0, x: 0, y: 0, cols: 2, rows: 2, lstyle: 0 },
  { type: 'num', key: 'temperature', t0: '温度', min: -1.25, max: 40, x: 2, y: 0, cols: 2, rows: 2, lstyle: 0 },
] };

describe('original Blinker layout paste parsing', () => {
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
