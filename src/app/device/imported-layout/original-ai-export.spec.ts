import { describe, expect, it } from 'vitest';
import type { DeviceUiEndpoint } from '../../core/device-v2/device-ui.port';
import { DeviceV2EndpointKind as Kind, DeviceV2ValueType as Type } from '../../core/protocol/device-v2/types';
import { originalSkin, readOriginalDocument, type OriginalSkin } from './imported-document';
import { originalAiArrangement, originalAiTiles } from './original-ai-layout';
import { originalAiExport } from './original-ai-export';
import { exportOriginalConfig } from './original-config-export';
import { decodeOriginalZipson } from './original-zipson';

const power: DeviceUiEndpoint = {
  id: 1, key: 'power', role: 'property', valueType: 'boolean', manifestType: Type.Boolean,
  manifestKind: Kind.Property, writable: true, readable: true, notifies: true, value: false,
};
const level: DeviceUiEndpoint = {
  ...power, id: 2, key: 'level', valueType: 'number', manifestType: Type.Float64,
  minimum: -0.123456789, maximum: 100.987654321, step: 1.25e-7, value: 28.625,
};
const fields: DeviceUiEndpoint[] = [
  power, level,
  { ...power, id: 3, key: 'temperature', valueType: 'number', manifestType: Type.Float32,
    writable: false, unit: '°C', value: 32.375 },
  { ...power, id: 4, key: 'caption', valueType: 'text', manifestType: Type.Text, readable: false, value: 'private text' },
  { ...power, id: 5, key: 'statusText', valueType: 'text', manifestType: Type.Text, writable: false, value: 'private status' },
  { ...power, id: 6, key: 'refresh', role: 'action', valueType: 'null', manifestKind: Kind.Action,
    manifestType: Type.Null, readable: false, value: null },
];

const generate = (items = fields) => originalAiArrangement(items, originalAiTiles(items));

describe('copy a new AI dashboard into the original Blinker editor', () => {
  it('round-trips the layouter2 root, configured controls and positions through both readers', () => {
    const tiles = originalAiTiles(fields);
    tiles[0].title = '灯´\\¨|÷🎈';
    const entries = originalAiArrangement(fields, tiles);
    const data = originalAiExport(entries);
    const expected = {
      version: '2.0.0',
      config: { headerColor: 'transparent', headerStyle: 'dark', background: { img: 'assets/img/headerbg.jpg', isFull: false } },
      dashboard: entries.map(({ widget }) => ({ ...widget, bg: widget.type === 'tex' ? 2 : 0 })),
      actions: [], triggers: [],
    };
    expect(data.startsWith('{´')).toBe(true);
    expect(decodeOriginalZipson(data)).toEqual(expected);
    expect(readOriginalDocument({ format: 'layouter', data })).toEqual(expected);
    expect(data).toContain('¥-0,123456789');
    expect(data).toContain('¥0,000000125');
  });

  it('copies the exact preview background and two-row text layout without private config', () => {
    const entries = generate();
    const skin: OriginalSkin = {
      headerColor: 'transparent', headerStyle: 'dark',
      background: { img: 'assets/img/bg/f2.jpg', isFull: true },
    };
    for (const choice of [originalSkin(), skin, { ...skin, headerStyle: 'light' } as const]) {
      const input = { ...choice, extra: 'private', background: { ...choice.background, token: 'private' } };
      const encoded = originalAiExport(entries, input);
      expect(encoded).not.toContain('private');
      const restored = readOriginalDocument({ format: 'layouter', data: encoded })!;
      expect(restored.config).toEqual(choice);
      expect(restored.dashboard.find(w => w.type === 'tex')).toMatchObject({
        cols: 8, rows: 2, lstyle: 6, bg: 2,
      });
    }
    for (const img of ['https://private.invalid/img', 'assets/img/bg/../1.jpg', 'assets/img/bg/1.jpg?token=secret']) {
      expect(() => originalAiExport(entries, { ...skin, background: { img, isFull: true } }))
        .toThrow('ORIGINAL_AI_EXPORT_INVALID');
    }
    const unsafe = Object.defineProperty({}, 'background', { get: () => { throw Error('live read'); } });
    expect(() => originalAiExport(entries, unsafe as OriginalSkin)).toThrow('ORIGINAL_AI_EXPORT_INVALID');
  });

  it('projects only generated controls and never evaluates extra live or identity fields', () => {
    const entries = generate();
    for (const entry of entries) {
      Object.assign(entry.widget, { accessToken: 'SECRET', sourceId: 'SECRET', value: 'SECRET', val: 'SECRET',
        t1: 'SECRET', rt: true, cmd: { tap: 'SECRET' }, speech: ['SECRET'], url: 'SECRET', device: { id: 'SECRET' } });
      Object.defineProperty(entry.widget, 'data', { enumerable: true, get: () => { throw Error('live read'); } });
      Object.defineProperty(entry, 'grid', { enumerable: true, get: () => { throw Error('draft read'); } });
    }
    expect(originalAiExport(entries)).toBe(originalAiExport(generate()));
    const text = JSON.stringify(decodeOriginalZipson(originalAiExport(entries)));
    expect(text).not.toMatch(/SECRET|private text|private status|28\.625|32\.375|identity|original-\d/);
  });

  it('keeps small signed fractions and large safe integers exact without rounding', () => {
    const entries = generate([level]);
    Object.assign(entries[0].widget, { min: -1e-24, max: 1, step: 0.000012345678901234 });
    const data = originalAiExport(entries);
    expect(readOriginalDocument({ format: 'layouter', data })!.dashboard[0]).toMatchObject({
      min: -1e-24, max: 1, step: 0.000012345678901234,
    });
    Object.assign(entries[0].widget, { min: -Number.MAX_SAFE_INTEGER, max: Number.MAX_SAFE_INTEGER, step: 62 });
    expect(decodeOriginalZipson(originalAiExport(entries))).toMatchObject({
      dashboard: [{ min: -Number.MAX_SAFE_INTEGER, max: Number.MAX_SAFE_INTEGER, step: 62 }],
    });
  });

  it('round-trips the explicit slider unit in AI and saved ZIPSON without inventing units on old sliders', () => {
    const slider = { ...level, key: 'temperature', minimum: 5, maximum: 40, step: 0.25, unit: '°C' };
    const entries = generate([slider]);
    for (const data of [originalAiExport(entries), exportOriginalConfig(entries, originalSkin())]) {
      expect(readOriginalDocument({ format: 'layouter', data })!.dashboard[0]).toMatchObject({
        type: 'ran', key: 'temperature', min: 5, max: 40, step: 0.25, uni: '°C',
      });
      expect(data).not.toContain('28.625');
    }
    const plain = generate([level]);
    expect(plain[0].widget).not.toHaveProperty('uni');
    expect(readOriginalDocument({ format: 'layouter', data: originalAiExport(plain) })!.dashboard[0]).not.toHaveProperty('uni');
    Object.defineProperty(entries[0].widget, 'uni', { get: () => { throw Error('live read'); } });
    expect(() => originalAiExport(entries)).toThrow('ORIGINAL_AI_EXPORT_INVALID');
  });

  it('rejects unrepresentable ranges rather than rounding or clipping them', () => {
    for (const change of [{ min: -1e-25 }, { max: Infinity }, { step: 0 }, { min: 101 },
      { max: Number.MAX_SAFE_INTEGER + 1, step: 2 }, { min: NaN }]) {
      const entries = generate([level]);
      Object.assign(entries[0].widget, change);
      expect(() => originalAiExport(entries)).toThrow('ORIGINAL_AI_EXPORT_NUMBER');
    }
  });

  it('rejects old IDs, duplicate keys, unsafe strings and non-generated controls', () => {
    expect(() => originalAiExport([])).toThrow('ORIGINAL_AI_EXPORT_INVALID');
    const [entry] = generate([power]);
    expect(() => originalAiExport([{ ...entry, index: 0 }])).toThrow('ORIGINAL_AI_EXPORT_INVALID');
    expect(() => originalAiExport([entry, entry])).toThrow('ORIGINAL_AI_EXPORT_INVALID');
    for (const change of [{ key: '__proto__' }, { key: 'a"b' }, { key: 'a\\b' }, { type: 'vid' }, { mode: 2 },
      { t0: '\ud800' }, { t0: 'a\nb' }]) {
      expect(() => originalAiExport([{ ...entry, widget: { ...entry.widget, ...change } }])).toThrow('ORIGINAL_AI_EXPORT_INVALID');
    }
  });

  it('does not silently remove a widget that cannot fit in the old 8 by 20 grid', () => {
    const entries = generate([power, level]);
    for (const change of [{ x: 1 }, { y: 19 }, { y: 0 }, { rows: 9 }, { cols: 0 }, { y: 1.5 }]) {
      expect(() => originalAiExport([entries[0], { ...entries[1], widget: { ...entries[1].widget, ...change } }]))
        .toThrow('ORIGINAL_AI_EXPORT_GRID');
    }
    entries[1].widget.y = 18;
    expect(readOriginalDocument({ format: 'layouter', data: originalAiExport(entries) })!.dashboard).toHaveLength(2);
  });
});
