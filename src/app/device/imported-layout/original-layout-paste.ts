import { readOriginalDocument, type OriginalDocument } from './imported-document';
import { decodeOriginalZipson } from './original-zipson';
import { widgetValue } from './original-widget-values';

export interface OriginalLayoutPaste {
  /** The decoded source stays available as JSON, independently of the draft. */
  json: string;
  document: OriginalDocument;
}

const invalid = () => new Error('旧版布局资料无效，请核对完整的 ZIPSON 或 JSON。');
const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** Data only: the original Blinker export is a dashboard object or an array. */
export function parseOriginalLayoutPaste(input: string): OriginalLayoutPaste {
  if (typeof input !== 'string' || input.length > 256 * 1024 || !input.trim()) throw invalid();
  const text = input.trim();
  let source: unknown;
  try { source = JSON.parse(text); }
  catch {
    try { source = decodeOriginalZipson(text); } catch { throw invalid(); }
  }
  let nodes = 32768, characters = 1024 * 1024;
  const check = (value: unknown, depth = 0): void => {
    if (--nodes < 0 || depth > 20) throw invalid();
    if (typeof value === 'string') { characters -= value.length; }
    else if (typeof value === 'number') { if (!Number.isFinite(value)) throw invalid(); }
    else if (value !== null && typeof value !== 'boolean') {
      if (typeof value !== 'object' || !value) throw invalid();
      for (const key of Object.keys(value)) {
        characters -= key.length;
        if (['__proto__', 'constructor', 'prototype'].includes(key)) throw invalid();
        check((value as Record<string, unknown>)[key], depth + 1);
      }
    }
    if (characters < 0) throw invalid();
  };
  check(source);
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
    for (const field of ['t0', 't1', 'ico', 'clr', 'uni', 't2', 't3', 't4', 'ico1', 'ico2', 'ico3', 'ico4']) {
      const value = widgetValue(widget, field);
      if (typeof value === 'string' || typeof value === 'number') widget[field] = value;
      else if (typeof value === 'boolean' && (field.startsWith('t') || field === 'uni')) widget[field] = String(value);
    }
  }
  return { json: JSON.stringify(source, null, 2), document };
}
