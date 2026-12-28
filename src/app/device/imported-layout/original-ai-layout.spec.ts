import { describe, expect, it } from 'vitest';
import type { DeviceUiEndpoint } from '../../core/device-v2/device-ui.port';
import { DeviceV2EndpointKind as Kind, DeviceV2ValueType as Type } from '../../core/protocol/device-v2/types';
import { originalAiArrangement, originalAiDraft, originalAiTiles } from './original-ai-layout';
import { acceptsOriginalCommand, canUseOriginalControl, originalField } from './original-binding';
import { restoreOriginalDraft, storeOriginalDraft } from './original-draft';

const power: DeviceUiEndpoint = {
  id: 1, key: 'power', role: 'property', valueType: 'boolean', manifestType: Type.Boolean,
  manifestKind: Kind.Property, writable: true, readable: true, notifies: true, value: false,
};
const temperature: DeviceUiEndpoint = {
  ...power, id: 2, key: 'temperature', valueType: 'number', manifestType: Type.Float32,
  writable: false, unit: '°C', value: 32.375,
};
const level: DeviceUiEndpoint = {
  ...power, id: 3, key: 'level', valueType: 'integer', manifestType: Type.UnsignedInteger,
  minimum: 2, maximum: 90, step: 2, value: 14,
};
const text: DeviceUiEndpoint = {
  ...power, id: 4, key: 'state-private', valueType: 'text', manifestType: Type.Text,
  value: 'sensitive live text', maxLength: 24, readable: false,
};
const refresh: DeviceUiEndpoint = {
  ...power, id: 5, key: 'refresh', role: 'action', manifestKind: Kind.Action, manifestType: Type.Null,
  valueType: 'null', readable: false, value: null,
};
const fields = [power, temperature, level, text, refresh];

describe('AI placement on a new original dashboard', () => {
  it('projects anonymous types and capability names without reading live state or custom keys', () => {
    const guarded = fields.map(field => Object.defineProperty({ ...field }, 'value', {
      get: () => { throw Error('live data was read'); },
    }));
    const tiles = originalAiTiles(guarded);
    expect(tiles.map(t => t.type)).toEqual(['switch', 'value', 'slider', 'input', 'button']);
    expect(tiles.map(t => t.title)).toEqual(['电源开关', '温度', '等级', '文本输入 4', '刷新']);
    const raw = JSON.stringify(tiles);
    for (const field of fields) expect(raw).not.toContain(field.key);
    expect(raw).not.toContain('°C');
    expect(raw).not.toContain('sensitive live text');
    expect(new Set(tiles.map(t => t.id)).size).toBe(5);
    expect(tiles.every(t => t.key === t.id && !t.value && !t.unit)).toBe(true);
  });

  it('uses AI order and selection, keeping all controls bound to local manifest metadata', () => {
    const [sw, number, slider, input, action] = originalAiTiles(fields);
    const output = originalAiArrangement(fields, [
      { ...action, title: '重新读取' },
      { ...sw, type: 'value', key: 'invented', legacy: { cmd: 'danger', mode: 0 } },
      number, { ...slider, legacy: { min: 0, max: 255 } }, input,
    ]);
    expect(output.map(entry => entry.index)).toEqual([-1, -1, -1, -1, -1]);
    const widgets = output.map(entry => entry.widget);
    expect(widgets.map(w => originalField(w, fields))).toEqual([refresh, power, temperature, level, text]);
    expect(widgets[0]).toMatchObject({ type: 'btn', mode: 0, t0: '重新读取' });
    expect(widgets[1]).toMatchObject({ type: 'btn', mode: 1 });
    expect(widgets[1]['cmd']).toBeUndefined();
    expect(widgets[2]).toMatchObject({ type: 'num', uni: '°C' });
    expect(widgets[3]).toMatchObject({ type: 'ran', min: 2, max: 90, step: 2 });
    expect(widgets[4]).toMatchObject({ type: 'inp', inputMode: 'text' });
    expect(acceptsOriginalCommand(widgets[0], refresh, null)).toBe(true);
    expect(acceptsOriginalCommand(widgets[0], refresh, 'trigger')).toBe(false);
    expect(acceptsOriginalCommand(widgets[1], power, true)).toBe(true);
    expect(canUseOriginalControl(widgets[1], { ...power, value: undefined })).toBe(false);
    expect(canUseOriginalControl(widgets[2], temperature)).toBe(false);
    expect(acceptsOriginalCommand(widgets[3], level, 42)).toBe(true);
    expect(acceptsOriginalCommand(widgets[3], level, 43)).toBe(false);
    expect(acceptsOriginalCommand(widgets[4], text, '新文本')).toBe(true);
    expect(originalAiArrangement(fields, [number])).toEqual([expect.objectContaining({
      widget: expect.objectContaining({ key: 'temperature', x: 0, y: 0 }),
    })]);
  });

  it('keeps the local slider unit, ticks and chosen title after adoption without sharing the unit with AI', () => {
    const slider = { ...temperature, writable: true, minimum: 10, maximum: 35, step: 0.5 };
    const [proposal] = originalAiTiles([slider]);
    expect(proposal).toMatchObject({ type: 'slider', unit: '', value: '' });
    const entries = originalAiArrangement([slider], [{ ...proposal, title: '设定温度', unit: '°F' }]);
    const adopted = originalAiDraft(entries, [slider]);
    expect(adopted[0].widget).toMatchObject({
      type: 'ran', key: 'temperature', t0: '设定温度', min: 10, max: 35, step: 0.5, uni: '°C',
    });
    expect(acceptsOriginalCommand(adopted[0].widget, slider, 23.5)).toBe(true);
    expect(acceptsOriginalCommand(adopted[0].widget, slider, '23.5°C')).toBe(false);
    const key = 'test:original-ai-slider';
    const original = { dashboard: [], config: {} };
    try {
      storeOriginalDraft(key, original, adopted);
      const saved = localStorage.getItem(key)!;
      expect(saved).not.toContain('32.375');
      expect(restoreOriginalDraft(saved, original)).toEqual(adopted);
    } finally { localStorage.removeItem(key); }
  });

  it('persists the generated dashboard against an empty import without saving device values', () => {
    const original = { dashboard: [], config: { headerStyle: 'dark' } };
    const entries = originalAiArrangement(fields, originalAiTiles(fields));
    const key = 'test:original-ai-layout';
    try {
      storeOriginalDraft(key, original, entries);
      const raw = localStorage.getItem(key)!;
      expect(raw).not.toContain('sensitive live text');
      expect(raw).not.toContain('32.375');
      expect(restoreOriginalDraft(raw, original)).toEqual(entries);
      expect(original).toEqual({ dashboard: [], config: { headerStyle: 'dark' } });
    } finally { localStorage.removeItem(key); }
  });

  it('keeps unbounded numbers, read-only fields and choices display-only', () => {
    const source = [
      { ...power, writable: false }, { ...level, maximum: undefined },
      { ...text, readable: true, choices: ['private-value'] }, { ...temperature, writable: true, step: 0 },
    ];
    const tiles = originalAiTiles(source);
    expect(tiles.every(t => t.type === 'value')).toBe(true);
    expect(JSON.stringify(tiles)).not.toContain('private-value');
    const output = originalAiArrangement(source, tiles);
    expect(output.map(entry => entry.widget.type)).toEqual(['tex', 'num', 'tex', 'num']);
    output.forEach(({ widget }, i) => {
      expect(originalField(widget, source)).toBe(source[i]);
      expect(canUseOriginalControl(widget, source[i])).toBe(false);
    });
  });

  it('skips unsupported and ambiguous bindings instead of guessing a device command', () => {
    expect(originalAiTiles([])).toEqual([]);
    expect(originalAiTiles([power, power])).toEqual([]);
    expect(originalAiTiles([power, { ...power, id: 10 }])).toEqual([]);
    expect(originalAiTiles([power, { ...temperature, id: 1 }])).toEqual([]);
    for (const endpoint of [
      { ...power, role: 'event' }, { ...text, valueType: 'object' }, { ...power, readable: false },
      { ...refresh, valueType: 'text' }, { ...refresh, writable: false }, { ...refresh, manifestType: undefined },
      { ...power, key: ' ' }, { ...power, key: 'a\u0000b' }, { ...power, id: 0 },
    ] as DeviceUiEndpoint[]) expect(originalAiTiles([endpoint])).toEqual([]);
  });

  it('rejects foreign, duplicate or invalid proposals without retaining a partial dashboard', () => {
    const [tile] = originalAiTiles(fields);
    for (const proposal of [
      [], [tile, tile], [tile, { ...tile, id: 'foreign' }], [{ ...tile, title: ' ' }],
      [{ ...tile, title: '名'.repeat(22) }], [{ ...tile, title: 'x\ny' }], [{ ...tile, width: 6 as const }],
    ]) expect(() => originalAiArrangement(fields, proposal)).toThrow('ORIGINAL_AI_PROPOSAL_INVALID');
  });

  it('packs 64 capabilities inside the original 8-column grid and rejects overflow without clipping', () => {
    const many = Array.from({ length: 65 }, (_, i) => ({
      ...fields[i % fields.length], id: i + 1, key: 'field-' + i,
    }));
    expect(() => originalAiTiles(many)).toThrow('ORIGINAL_AI_TOO_MANY_ENDPOINTS');
    const allowed = many.slice(0, 64);
    const entries = originalAiArrangement(allowed, originalAiTiles(allowed).reverse());
    expect(entries).toHaveLength(64);
    const occupied = new Set<number>();
    for (const { widget: w } of entries) {
      expect(w.x + w.cols).toBeLessThanOrEqual(8);
      expect(w.y + w.rows).toBeLessThanOrEqual(200);
      for (let x = w.x; x < w.x + w.cols; x++) for (let y = w.y; y < w.y + w.rows; y++) {
        const slot = 8 * y + x;
        expect(occupied.has(slot)).toBe(false);
        occupied.add(slot);
      }
    }
  });
});
