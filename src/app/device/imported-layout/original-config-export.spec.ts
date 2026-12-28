import { describe, expect, it, vi } from 'vitest';
import { originalSkin, type OriginalSkin, type OriginalWidget } from './imported-document';
import { exportOriginalConfig } from './original-config-export';
import { entriesOf, pastedDraftEntry } from './original-draft';
import { parseOriginalLayoutPaste } from './original-layout-paste';
import { decodeOriginalZipson } from './original-zipson';

const skin: OriginalSkin = {
  headerColor: 'transparent', headerStyle: 'dark',
  background: { img: 'assets/img/bg/f2.jpg', isFull: true },
};
const cell = (type: string, settings: Partial<OriginalWidget> = {}): OriginalWidget =>
  ({ type, key: 'lamp', x: 0, y: 0, cols: 2, rows: 2, lstyle: 0, ...settings });
const copy = (...widgets: OriginalWidget[]) =>
  exportOriginalConfig(widgets.map((widget, index) => ({ index, widget })), skin);

describe('copy an existing 2.0 canvas', () => {
  it('exports the full envelope even for a blank page', () => {
    for (const config of [skin, originalSkin()]) {
      const encoded = exportOriginalConfig([], config);
      expect(encoded.startsWith('{´')).toBe(true);
      const expected = { version: '2.0.0', config, dashboard: [], actions: [], triggers: [] };
      expect(decodeOriginalZipson(encoded)).toEqual(expected);
      expect(parseOriginalLayoutPaste(encoded).document).toEqual(expected);
    }
  });

  it('preserves repeated keys, tall grids, stacked cells, escaping and precise values', () => {
    const widgets = [
      cell('tex', { x: 6, y: 198, layerIndex: 2, t0: '灯´\\¨|÷🎈', t1: '第二行', lstyle: 2, align: 'right', bg: 0 }),
      cell('ran', { x: 6, y: 198, layerIndex: 0, min: -0.125, max: 31.7, step: 1.25e-7, rt: false }),
    ];
    const encoded = exportOriginalConfig([{ index: 14, widget: widgets[0] }, { index: -1, widget: widgets[1] }], skin);
    const parsed = parseOriginalLayoutPaste(encoded).document;
    expect(parsed.dashboard).toEqual(widgets);
    expect(exportOriginalConfig(entriesOf(parsed), originalSkin(parsed))).toBe(encoded);
  });

  it('round-trips the original Dashboard 2.6 horizontal and vertical slider JSON as ZIPSON', () => {
    // src/app/view/dashboard/dashboard.ts dashboardData, including its repeated key.
    const source = [
      { type: 'sli', dir: 'x', tex: '测试', ico: 'fad fa-american-sign-language-interpreting', clr: '#389BEE',
        min: 0, max: 100, uni: '次', bg: 0, cols: 4, rows: 2, key: 'num-abc', x: 0, y: 4, speech: [], lstyle: 1 },
      { type: 'sli', dir: 'y', tex: '测试', ico: 'fad fa-american-sign-language-interpreting', clr: '#ff4f4f',
        min: 0, max: 100, uni: '次', bg: 0, cols: 2, rows: 4, key: 'num-abc', x: 4, y: 2, speech: [], lstyle: 1 },
    ];
    const parsed = parseOriginalLayoutPaste(JSON.stringify(source)).document;
    const entries = parsed.dashboard.map(pastedDraftEntry);
    expect(entries.map(entry => entry.widget['dir'])).toEqual(['x', 'y']);
    const encoded = exportOriginalConfig(entries, skin);
    expect(encoded.startsWith('{´')).toBe(true);
    const copy = parseOriginalLayoutPaste(encoded);
    expect(JSON.parse(copy.json).dashboard).toEqual(source.map(({ speech, ...w }) => ({ ...w, t0: w.tex })));
    expect(copy.document.dashboard.map(pastedDraftEntry)).toEqual(entries);
    const raw = entriesOf(parsed);
    Object.assign(raw[0].widget, { t0: '风扇', dir: 'y', value: 56, cmd: 'PRIVATE' });
    const edited = parseOriginalLayoutPaste(exportOriginalConfig(raw, skin));
    expect(JSON.parse(edited.json).dashboard[0]).toMatchObject({ t0: '风扇', tex: '风扇', dir: 'y' });
    expect(edited.json).not.toMatch(/PRIVATE|"value"/);
    expect(pastedDraftEntry(cell('sli', { dir: 'PRIVATE' })).widget).not.toHaveProperty('dir');
    expect(pastedDraftEntry(cell('ran', { dir: 'y' })).widget).not.toHaveProperty('dir');
  });

  it('projects sparse curves, tabs, text aliases and explicit empty edits onto portable fields', () => {
    const encoded = copy(
      cell('cha', { series: [null, { key: 'temp', label: '温度', color: '#aabbcc', data: 'PRIVATE' },
        { key: 'hum', label: false, color: 0 }], t1: '', sty1: 'line', clr1: 0 }),
      cell('tab', { tex: '开', tex1: '关', tex4: '全部', icon4: 'fal fa-power-off', icon: 'fal fa-bolt', ico: '' }),
      cell('tex', { text: '旧标题', tex1: false, size: 16, color: '#ff8800', t0: '' }),
      cell('num', { tex: '温度', unit: '°C', rt: '1', col: 0 }),
    );
    expect(encoded).not.toMatch(/PRIVATE|series|旧标题|fal fa-bolt/);
    const parsed = parseOriginalLayoutPaste(encoded);
    expect(JSON.parse(parsed.json).dashboard).toEqual([
      cell('cha', { key1: 'temp', t1: '', clr1: 0, sty1: 'line', key2: 'hum', t2: 'false', clr2: 0 }),
      cell('tab', { t0: '开', t1: '关', t4: '全部', ico4: 'fal fa-power-off', ico: '' }),
      cell('tex', { t0: '', t1: 'false', size: 16, clr: '#ff8800' }),
      cell('num', { t0: '温度', uni: '°C', rt: true, clr: 0 }),
    ]);
    expect(parsed.document.dashboard.map(w => pastedDraftEntry(w).widget)).toEqual(parsed.document.dashboard);
  });

  it('keeps // between label words through ZIPSON without exporting embedded URLs', () => {
    const encoded = copy(
      cell('tex', { t0: '开关//状态', t1: '水泵 // Pump 2' }),
      cell('sli', { tex: 'ON//OFF' }),
      cell('cha', { t0: '1//2', t1: '室内//室外', t2: '温度//湿度' }),
      cell('btn', { t0: '查看 https://private.invalid/PRIVATE', t1: '图片 //private.invalid/PRIVATE' }),
      cell('tab', { t0: '灯//private.invalid', t1: '//PRIVATE', t2: 'file:///PRIVATE', t3: '说明 data:PRIVATE', t4: '查看 //PRIVATE' }),
    );
    expect(encoded).not.toMatch(/PRIVATE|private\.invalid/);
    const { dashboard } = parseOriginalLayoutPaste(encoded).document;
    expect(dashboard[0]).toMatchObject({ t0: '开关//状态', t1: '水泵 // Pump 2' });
    expect(dashboard[1]).toMatchObject({ t0: 'ON//OFF', tex: 'ON//OFF' });
    expect(dashboard[2]).toMatchObject({ t0: '1//2', t1: '室内//室外', t2: '温度//湿度' });
    expect(dashboard[3]).toMatchObject({ t0: '', t1: '' });
    expect(dashboard[4]).toMatchObject({ t0: '', t1: '', t2: '', t3: '', t4: '' });
    expect(() => copy(cell('btn', { key: 'a//b' }))).toThrow('ORIGINAL_CONFIG_EXPORT_KEY');
  });

  it('preserves 2.0 dividers beside units and parentheses while still excluding addresses', () => {
    const encoded = copy(
      cell('tex', { t0: '温度//湿度（室内）', t1: '温度(°C) // 湿度(%)' }),
      cell('cha', { t0: '湿度％//温度℃', t1: '开关①//状态（泵）', t2: '打开//关闭//待机' }),
      cell('tab', { t0: '温度//PRIVATE%2Edomain', t1: '图 //PRIVATE', t2: '图//PRIVATE。invalid',
        t3: '数值//PRIVATE/test', t4: '图//PRIVATE:9000' }),
      cell('btn', { t0: '温度//(室外) javascript:PRIVATE', t1: '温度//(室内) https://PRIVATE.invalid' }),
    );
    expect(encoded).not.toContain('PRIVATE');
    const { dashboard } = parseOriginalLayoutPaste(encoded).document;
    expect(dashboard[0]).toMatchObject({ t0: '温度//湿度（室内）', t1: '温度(°C) // 湿度(%)' });
    expect(dashboard[1]).toMatchObject({ t0: '湿度％//温度℃', t1: '开关①//状态（泵）', t2: '打开//关闭//待机' });
    expect(dashboard[2]).toMatchObject({ t0: '', t1: '', t2: '', t3: '', t4: '' });
    expect(dashboard[3]).toMatchObject({ t0: '', t1: '' });
  });

  it('omits private links, metadata, readings and commands without evaluating accessors or mutating the draft', () => {
    const url = 'https://private.invalid/pic?t=PRIVATE';
    const custom = { ...skin, owner: 'PRIVATE', background: { img: url, isFull: true, token: 'PRIVATE' } };
    const read = vi.fn(() => { throw Error('unexpected data read'); });
    const button = Object.freeze(Object.defineProperties(cell('btn', { t0: '启动', t1: url, mode: 2, cus: 'PRIVATE',
      cmd: 'PRIVATE', deviceId: 'PRIVATE', uuid: 'PRIVATE', accessToken: 'PRIVATE', actions: ['PRIVATE'],
      speech: ['PRIVATE'], val: 84293, value: 48299, data: 'PRIVATE', state: 'PRIVATE' }), {
      toJSON: { get: read }, tex1: { get: read }, ico: { get: read },
    }));
    const image = cell('img', { img: '4', list: [{ url }, { url: 'assets/img/bg/3.jpg', id: 'PRIVATE' }] });
    const video = cell('vid', { url, str: 'hls' });
    const encoded = exportOriginalConfig([button, image, video].map(widget => ({ index: 9, widget })), custom);
    expect(read).not.toHaveBeenCalled();
    expect(encoded).not.toMatch(/PRIVATE|private.invalid|84293|48299|accessToken|speech|cmd|uuid/);
    const parsed = parseOriginalLayoutPaste(encoded).document;
    expect(parsed.config).toEqual(originalSkin());
    expect(parsed.dashboard).toEqual([
      cell('btn', { t0: '启动', t1: '', mode: 2 }),
      cell('img', { img: 4, list: [{ url: '' }, { url: 'assets/img/bg/3.jpg' }, { url: '' }, { url: '' }, { url: '' }] }),
      cell('vid', { str: 'hls' }),
    ]);
    expect(image['list'][0].url).toBe(url);
    expect(custom.background.img).toBe(url);
  });

  it('rejects damaged cells, unrepresentable numbers and overflow instead of emitting partial layouts', () => {
    for (const item of [
      cell('ran', { step: 1e-25 }), cell('num', { max: Infinity }), cell('ran', { min: NaN }),
      cell('num', { x: 7 }), cell('btn', { rows: 0 }), cell('btn', { y: 199 }),
      cell('img', { img: 5 }), cell('img', { list: Array(6) }), cell('cha', { series: Array(4) }),
      cell('btn', { key: 'a"b' }), cell('btn', { key: 'constructor' }), cell('tex', { t0: 'a'.repeat(256 * 1024) }),
    ]) expect(() => copy(item)).toThrow('ORIGINAL_CONFIG_EXPORT_');
    expect(() => copy(...Array(201).fill(cell('btn')))).toThrow('ORIGINAL_CONFIG_EXPORT_');
    const read = vi.fn();
    const damaged = Object.defineProperty(cell('btn'), 'type', { get: read });
    expect(() => copy(damaged)).toThrow('ORIGINAL_CONFIG_EXPORT_');
    expect(read).not.toHaveBeenCalled();
  });
});
