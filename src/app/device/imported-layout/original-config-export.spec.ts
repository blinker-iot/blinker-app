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
