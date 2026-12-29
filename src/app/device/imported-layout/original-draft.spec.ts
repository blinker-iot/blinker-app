import { afterEach, describe, expect, it, vi } from 'vitest';
import { originalSkin, readOriginalDocument, type OriginalSkin } from './imported-document';
import { entriesOf, originalDraftKey, OriginalDraftUnavailableError, pastedDraftEntry, restoreOriginalDraft, restoreOriginalSkin, storeOriginalDraft, type NativeOriginalContext } from './original-draft';

import { exportOriginalConfig } from './original-config-export';
import { parseOriginalLayoutPaste } from './original-layout-paste';

const key = 'blinker-test-original-draft';
describe('native original draft region storage', () => {
  it('returns no draft identity when storage is denied, without a fallback region or write', () => {
    const record: NativeOriginalContext = { kind: 'native-device', logicalDeviceId: 'native-device',
      snapshot: { layout: { format: 'dashboard', data: { dashboard: [], config: {} } } } as NativeOriginalContext['snapshot'] };
    const read = vi.spyOn(localStorage, 'getItem').mockImplementation(() => { throw new DOMException('Denied', 'SecurityError'); });
    const write = vi.spyOn(localStorage, 'setItem');
    try {
      expect(() => originalDraftKey(record, { uuid: 'owner-a' })).not.toThrow();
      expect(originalDraftKey(record, { uuid: 'owner-a' })).toBeUndefined();
      expect(originalDraftKey(record, { uuid: 'owner-b' })).toBeUndefined();
      expect(read).toHaveBeenCalledWith('service-region');
      expect(write).not.toHaveBeenCalled();
    } finally { read.mockRestore(); write.mockRestore(); }
  });
});
const skin: OriginalSkin = {
  headerColor: 'transparent', headerStyle: 'dark',
  background: { img: 'assets/img/bg/f3.jpg', isFull: true },
};
const source = () => readOriginalDocument({ format: 'layouter', data: {
  config: { background: { img: 'https://private.invalid/bg' } },
  dashboard: [
    { type: 'cha', key: 'plot', key0: 'old', clr: '#389BEE', sty: 'line' },
    { type: 'num', key: 'temperature', rt: true },
    { type: 'ran', key: 'level', rt: false },
    { type: 'tab', key: 'tabs', ico: 'fal fa-clock' },
    { type: 'vid', key: 'video', url: 'https://private.invalid/camera', str: 'mjpg' },
    { type: 'btn', key: 'power', mode: 2, cus: 'private command' },
    { type: 'img', key: 'photo', list: [{ url: 'https://private.invalid/photo' }] },
  ],
} })!;

describe('local layouter2 appearance and per-widget settings', () => {
  afterEach(() => localStorage.removeItem(key));

  it('round-trips the laboratory video still as an inert local image and rejects unbundled replacements', () => {
    const doc = { dashboard: [], config: {} };
    const original = source().dashboard[4];
    const widget = { ...original, url: 'assets/img/bg/3.jpg' };
    const raw = storeOriginalDraft(key, doc, [pastedDraftEntry(widget)], originalSkin(doc))!;
    expect(original['url']).toBe('https://private.invalid/camera');
    expect(raw).not.toContain('private.invalid');
    expect(restoreOriginalDraft(raw, doc)![0].widget).toMatchObject({
      type: 'vid', key: 'video', str: 'mjpg', url: 'assets/img/bg/3.jpg',
    });
    for (const url of ['https://private.invalid/camera', 'assets/img/bg/../bg/3.jpg', 'assets/img/bg/3.jpg?x']) {
      expect(pastedDraftEntry({ ...widget, url }).widget['url']).toBeUndefined();
      const tampered = JSON.parse(raw);
      tampered.items[0].props.url = url;
      expect(restoreOriginalDraft(JSON.stringify(tampered), doc)![0].widget['url']).toBeUndefined();
    }
  });

  it('uses the original button tex first and lets later local titles, including blanks, win', () => {
    const btn = { type: 'btn', key: 'b1', mode: 1, lstyle: 1, tex: '台灯', t0: '文本1', t1: '已开启' };
    const source = { dashboard: [btn] };
    const doc = readOriginalDocument({ format: 'layouter', data: source })!;
    const pasted = parseOriginalLayoutPaste(JSON.stringify(source)).document;
    for (const layout of [doc, pasted]) {
      expect(layout.dashboard[0]).toMatchObject({ t0: '台灯', t1: '已开启' });
    }
    for (const title of ['台灯', '工作灯', '']) {
      const entries = entriesOf(doc);
      entries[0].widget['t0'] = title;
      const encoded = storeOriginalDraft(key, doc, entries)!;
      const restored = restoreOriginalDraft(encoded, doc)!;
      expect(restored[0].widget).toMatchObject({ t0: title, t1: '已开启' });
      const roundTrip = parseOriginalLayoutPaste(exportOriginalConfig(restored, skin)).document;
      expect(roundTrip.dashboard[0]).toMatchObject({ t0: title, t1: '已开启' });
    }
    expect(btn).toMatchObject({ tex: '台灯', t0: '文本1', t1: '已开启' });
  });

  it('resolves only button aliases and keeps an empty or zero legacy caption', () => {
    const data = { dashboard: [
      { type: 'btn', key: 'b1', tex: '', t0: '文本1' },
      { type: 'btn', key: 'b2', tex: 0, t0: '文本1' },
      { type: 'tex', key: 't1', tex: '旧标题', t0: '新标题' },
      { type: 'btn', key: 'b3', text: '旧标题', t0: '新标题' },
    ] };
    const doc = readOriginalDocument({ format: 'layouter', data })!;
    expect(doc.dashboard.map(widget => widget['t0'])).toEqual(['', 0, '新标题', '新标题']);
  });

  it('checks the whole expected draft, including background-only changes and deletion, before writing', () => {
    const doc = source(), entries = entriesOf(doc);
    const first = storeOriginalDraft(key, doc, entries, originalSkin(), null);
    expect(first).toBe(localStorage.getItem(key));
    const changed = storeOriginalDraft(key, doc, entries, skin, first);
    expect(changed).toBe(localStorage.getItem(key));
    expect(changed).not.toBe(first);
    const write = vi.spyOn(localStorage, 'setItem');
    try {
      expect(storeOriginalDraft(key, doc, entries, originalSkin(), null)).toBeUndefined();
      expect(storeOriginalDraft(key, doc, entries, originalSkin(), first)).toBeUndefined();
      expect(localStorage.getItem(key)).toBe(changed);
      localStorage.removeItem(key);
      expect(storeOriginalDraft(key, doc, entries, skin, changed)).toBeUndefined();
      expect(localStorage.getItem(key)).toBeNull();
      expect(write).not.toHaveBeenCalled();
    } finally { write.mockRestore(); }
  });

  it('does not overwrite an unseen local layout and picture when the synced source no longer matches', () => {
    const doc = source();
    const saved = storeOriginalDraft(key, doc, entriesOf(doc), skin, null)!;
    const changed = source();
    changed.dashboard[0].key = 'new-plot';
    expect(restoreOriginalDraft(saved, changed)).toBeUndefined();
    expect(() => storeOriginalDraft(key, changed, entriesOf(changed), originalSkin(), saved))
      .toThrow(OriginalDraftUnavailableError);
    expect(localStorage.getItem(key)).toBe(saved);
    expect(restoreOriginalSkin(saved, doc)).toEqual(skin);
    const latest = storeOriginalDraft(key, doc, entriesOf(doc), originalSkin(), saved);
    const replace = { replaceUnavailable: true };
    expect(storeOriginalDraft(key, changed, entriesOf(changed), originalSkin(), saved, replace)).toBeUndefined();
    expect(localStorage.getItem(key)).toBe(latest);
    const replaced = storeOriginalDraft(key, changed, entriesOf(changed), originalSkin(), latest, replace);
    expect(restoreOriginalDraft(replaced!, changed)).toEqual(entriesOf(changed));
  });

  it('restores edits to each series, toggle, tab and stream without duplicating external media or commands', () => {
    const doc = source();
    const entries = entriesOf(doc);
    Object.assign(entries[0].widget, {
      key0: 'soil', key1: 'humidity', key2: 'temperature', t0: '土壤', t1: '湿度', t2: '温度',
      clr: '#112233', clr1: '#445566', clr2: '#778899', sty: 'line', sty1: 'line', sty2: 'bar',
      layerIndex: 0, lstyle: 1, cols: 8, rows: 4,
    });
    Object.assign(entries[1].widget, { rt: false, max: 55, uni: '°C', layerIndex: 2 });
    Object.assign(entries[2].widget, { rt: true, min: -0.5, max: 1.5, step: 0.05 });
    Object.assign(entries[3].widget, {
      ico1: 'fal fa-fan', ico2: 'fal fa-bolt', ico3: 'fal fa-lightbulb', ico4: 'fal fa-power-off',
      t0: '倒计时', t1: '风扇', t2: '电量', t3: '补光', t4: '电源',
    });
    Object.assign(entries[4].widget, { str: 'hls', mode: 1 });
    storeOriginalDraft(key, doc, entries, skin);
    const raw = localStorage.getItem(key)!;
    expect(raw).not.toContain('private');
    expect(restoreOriginalDraft(raw, doc)).toEqual(entries);
    expect(restoreOriginalSkin(raw, doc)).toEqual(skin);
    expect(doc).toEqual(source());
  });

  it('supports adding widgets to a blank board, selecting no background and reading drafts written before skins', () => {
    const doc = { dashboard: [], config: {} };
    const entries = [{ index: -1, widget: {
      type: 'ran', key: 'fan', cols: 8, rows: 1, x: 0, y: 0, lstyle: 3, bg: 1, rt: true,
    } }];
    storeOriginalDraft(key, doc, entries, originalSkin());
    const raw = localStorage.getItem(key)!;
    expect(restoreOriginalDraft(raw, doc)).toEqual(entries);
    expect(restoreOriginalSkin(raw, doc)).toEqual(originalSkin());
    storeOriginalDraft(key, doc, entries);
    const previous = localStorage.getItem(key)!;
    expect(restoreOriginalSkin(previous, doc)).toBeUndefined();
    expect(restoreOriginalDraft(previous, doc)).toEqual(entries);
  });

  it('replaces image slots with bundled assets and keeps private originals and metadata out of the draft', () => {
    const doc = source();
    const list = doc.dashboard[6]['list'];
    list.push({ url: 'https://private.invalid/logo', id: 'private' }, { url: 'assets/img/bg/2.jpg' });
    const entries = entriesOf(doc);
    const edited = entries[6].widget;
    edited['list'] = [list[0], { ...list[1], url: 'assets/img/headerbg.jpg' },
      { url: '' }, { url: 'assets/img/bg/f4.jpg' }, { url: '' }];
    edited['img'] = 3;
    storeOriginalDraft(key, doc, entries);
    const raw = localStorage.getItem(key)!;
    expect(raw).not.toContain('private');
    expect(restoreOriginalDraft(raw, doc)).toEqual(entries);
    expect(list[1].url).toBe('https://private.invalid/logo');
    const tampered = JSON.parse(raw);
    tampered.items[6].images[1] = 'https://invalid.test';
    tampered.items[6].images[2] = 'assets/img/../bad.jpg';
    tampered.items[6].props.img = 100;
    const restored = restoreOriginalDraft(JSON.stringify(tampered), doc)![6].widget;
    expect(restored['list'].slice(0, 3)).toEqual(list);
    expect(restored['img']).toBeUndefined();
  });

  it('keeps only changed image slots and inherits later source settings after a local edit is reverted', () => {
    const doc = source();
    const list = doc.dashboard[6]['list'] = [
      { url: 'assets/img/bg/1.jpg' }, { url: 'assets/img/bg/2.jpg' },
    ];
    const entries = entriesOf(doc);
    entries[6].widget['list'] = [list[0], { url: '' }];
    entries[1].widget['rt'] = false;
    storeOriginalDraft(key, doc, entries);
    const raw = localStorage.getItem(key)!;
    expect(raw).not.toContain('assets/img/bg/1.jpg');
    list[0].url = 'assets/img/bg/3.jpg';
    list[1].url = 'assets/img/bg/4.jpg';
    doc.dashboard[0]['key0'] = 'new-sensor';
    const restored = restoreOriginalDraft(raw, doc)!;
    expect(restored[6].widget['list']).toEqual([list[0], { url: '' }]);
    expect(restored[0].widget['key0']).toBe('new-sensor');
    expect(restored[1].widget['rt']).toBe(false);
    restored[1].widget['rt'] = true;
    storeOriginalDraft(key, doc, restored);
    doc.dashboard[1]['rt'] = false;
    expect(restoreOriginalDraft(localStorage.getItem(key)!, doc)![1].widget['rt']).toBe(false);
  });

  it('reads pre-delta full rows and keeps removals, local overrides and additions when resaved', () => {
    const doc = source();
    const added = { type: 'tex', key: 'new', t0: '本地新增', x: 0, y: 2, cols: 2, rows: 1, lstyle: 0 };
    const previous = JSON.stringify({
      identity: JSON.stringify(doc.dashboard.map(w => [w.type, w.key, w.x, w.y, w.cols, w.rows])),
      items: [
        { index: 1, props: { ...doc.dashboard[1], rt: false, t0: '本机温度' } },
        { index: -1, props: added },
      ],
      skin,
    });
    const entries = restoreOriginalDraft(previous, doc)!;
    expect(entries[0].widget).toMatchObject({ rt: false, t0: '本机温度' });
    expect(entries[1]).toEqual({ index: -1, widget: added });
    storeOriginalDraft(key, doc, entries, restoreOriginalSkin(previous, doc));
    const raw = localStorage.getItem(key)!;
    expect(restoreOriginalDraft(raw, doc)).toEqual(entries);
    expect(restoreOriginalSkin(raw, doc)).toEqual(skin);
    doc.dashboard[1]['uni'] = '°C';
    expect(restoreOriginalDraft(raw, doc)![0].widget).toMatchObject({ rt: false, t0: '本机温度', uni: '°C' });
    doc.dashboard.reverse();
    expect(restoreOriginalDraft(raw, doc)).toBeUndefined();
  });

  it('binds the skin to a valid draft and never takes a URL, custom command or stream type from storage', () => {
    const doc = source(), entries = entriesOf(doc);
    storeOriginalDraft(key, doc, entries, skin);
    const raw = localStorage.getItem(key)!;
    expect(restoreOriginalSkin(raw, { ...doc, dashboard: doc.dashboard.slice(1) })).toBeUndefined();
    const saved = JSON.parse(raw);
    saved.items[4].props.str = 'private stream';
    saved.items[4].props.url = 'private url';
    saved.items[5].props.cus = 'new command';
    saved.items[6].props.list = [{ url: 'private url' }];
    saved.items[1].props.rt = 'false';
    saved.skin.background.img = 'javascript:alert(1)';
    expect(restoreOriginalSkin(JSON.stringify(saved), doc)).toBeUndefined();
    expect(restoreOriginalDraft(JSON.stringify(saved), doc)).toEqual(entries);
    expect(() => storeOriginalDraft(key, doc, entries, saved.skin)).toThrow('Invalid background');
    expect(localStorage.getItem(key)).toBe(raw);
    saved.skin = skin;
    saved.items[4].index = 50;
    expect(restoreOriginalSkin(JSON.stringify(saved), doc)).toBeUndefined();
  });
});
