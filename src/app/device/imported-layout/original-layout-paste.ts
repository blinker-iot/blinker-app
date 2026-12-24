import { readOriginalDocument, type OriginalDocument, type OriginalWidget } from './imported-document';
import { isChoice } from './original-editor-fields';
import { decodeOriginalZipson } from './original-zipson';
import { numeric, widgetValue } from './original-widget-values';

export interface OriginalLayoutPaste {
  /** The decoded source stays available as JSON, independently of the draft. */
  json: string;
  document: OriginalDocument;
}

const invalid = () => new Error('旧版布局资料无效，请核对完整的 ZIPSON 或 JSON。');
const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const slotHints = {
  series: '每个图表最多支持 3 条曲线，请减少曲线后重新解析。',
  images: '每个图片组件最多支持 5 张图片，请减少图片后重新解析。',
  index: '默认图片编号应为 0 到 4 的整数，请修改编号后重新解析。',
};

// Only display the position and fixed guidance, never text from the pasted data.
export class OriginalLayoutSlotError extends Error {
  constructor(position: number, reason: keyof typeof slotHints) {
    super(`请检查第 ${position} 个组件。${slotHints[reason]}已保留粘贴原文，当前草稿未更改。`);
  }
}

// Pasted rows have no original to supply nested settings after a restart.
// Use the editor's slot mapping and refuse a lossy replacement before preview.
function normalizeSettings(widget: OriginalWidget, position: number): void {
  if (widget.type === 'cha' && Array.isArray(widget['series'])) {
    if (widget['series'].length > 3) throw new OriginalLayoutSlotError(position, 'series');
    // Match chartSeries in original-tile. Do not compact sparse slots or copy
    // arbitrary series metadata. Boolean labels follow the text aliases below.
    for (const [i, series] of widget['series'].entries()) {
      if (!object(series)) continue;
      const { key, label, color } = series;
      if (typeof key === 'string') widget['key' + i] ??= key;
      if (typeof label === 'string' || typeof label === 'number' || typeof label === 'boolean') widget['t' + i] ??= label;
      if (typeof color === 'string' || typeof color === 'number') widget['clr' + (i || '')] ??= color;
    }
  } else if (widget.type === 'img') {
    if (Array.isArray(widget['list']) && widget['list'].length > 5) throw new OriginalLayoutSlotError(position, 'images');
    if (widget['img'] != null) {
      const index = numeric(widget['img']);
      if (index === undefined || !Number.isInteger(index) || index < 0 || index >= 5) {
        throw new OriginalLayoutSlotError(position, 'index');
      }
      widget['img'] = index;
    }
  } else if ((widget.type === 'num' || widget.type === 'ran') && widget['rt'] != null) {
    widget['rt'] = isChoice(widget['rt'], true);
  }
}

// In valid JSON every colon outside a string introduces one object field.
// JSON.parse silently drops earlier duplicate fields, even for escaped names.
// Compare this count with the fields still present during validation.
function jsonFieldCount(text: string): number {
  let count = 0, quoted = false;
  for (let i = 0; i < text.length; i++) {
    if (quoted && text[i] === '\\') i++;
    else if (text[i] === '"') quoted = !quoted;
    else if (!quoted && text[i] === ':') count++;
  }
  return count;
}

/** Data only: the original Blinker export is a dashboard object or an array. */
export function parseOriginalLayoutPaste(input: string): OriginalLayoutPaste {
  if (typeof input !== 'string' || input.length > 256 * 1024 || !input.trim()) throw invalid();
  const text = input.trim();
  let source: unknown;
  let expectedFields: number | undefined;
  try {
    source = JSON.parse(text);
    expectedFields = jsonFieldCount(text);
  } catch {
    try { source = decodeOriginalZipson(text); } catch { throw invalid(); }
  }
  let nodes = 32768, characters = 1024 * 1024, fields = 0;
  const check = (value: unknown, depth = 0): void => {
    if (--nodes < 0 || depth > 20) throw invalid();
    if (typeof value === 'string') { characters -= value.length; }
    else if (typeof value === 'number') { if (!Number.isFinite(value)) throw invalid(); }
    else if (value !== null && typeof value !== 'boolean') {
      if (typeof value !== 'object' || !value) throw invalid();
      const names = Object.keys(value);
      if (!Array.isArray(value)) fields += names.length;
      for (const key of names) {
        characters -= key.length;
        if (['__proto__', 'constructor', 'prototype'].includes(key)) throw invalid();
        check((value as Record<string, unknown>)[key], depth + 1);
      }
    }
    if (characters < 0) throw invalid();
  };
  check(source);
  if (expectedFields !== undefined && fields !== expectedFields) throw invalid();
  const items = Array.isArray(source) ? source : object(source) ? source['dashboard'] : undefined;
  if (!Array.isArray(items) || items.length > 200 ||
      (object(source) && source['config'] !== undefined && !object(source['config']))) throw invalid();
  if (items.some(item => !object(item) || typeof item['type'] !== 'string' || !item['type'].trim()
    || (item['key'] !== undefined && typeof item['key'] !== 'string'))) throw invalid();
  const document = readOriginalDocument({ format: 'layouter', data: source });
  if (!document || document.dashboard.length !== items.length) throw invalid();
  // Missing old coordinates may be laid out by the existing reader. Explicit
  // invalid coordinates must not silently turn damaged input into a new board.
  for (const [index, item] of items.entries()) {
    for (const key of ['x', 'y', 'cols', 'rows'] as const) {
      const value = item[key];
      if (value === undefined) continue;
      if ((typeof value !== 'number' && !(typeof value === 'string' && /^\d+$/.test(value)))
        || !Number.isSafeInteger(Number(value)) || Number(value) !== document.dashboard[index][key]) throw invalid();
    }
    // Pasted cells have no original row to restore legacy aliases from. Resolve
    // only the renderer's display fields on the parsed copy, leaving the source
    // JSON and the draft allowlist unchanged. Empty strings and zero override aliases.
    const widget = document.dashboard[index];
    normalizeSettings(widget, index + 1);
    for (const field of ['t0', 't1', 'ico', 'clr', 'uni', 't2', 't3', 't4', 'ico1', 'ico2', 'ico3', 'ico4']) {
      const value = widgetValue(widget, field);
      if (typeof value === 'string' || typeof value === 'number') widget[field] = value;
      else if (typeof value === 'boolean' && (field.startsWith('t') || field === 'uni')) widget[field] = String(value);
    }
  }
  return { json: JSON.stringify(source, null, 2), document };
}
