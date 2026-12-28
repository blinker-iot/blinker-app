import type { LegacyDeviceSnapshot } from '../../core/model/legacy-import.model';
import { decodeOriginalZipson } from './original-zipson';

export type OriginalWidget = {
  type: string;
  key: string;
  x: number;
  y: number;
  cols: number;
  rows: number;
  lstyle: number;
  bg?: number;
  [key: string]: any;
};

export type OriginalDocument = {
  dashboard: OriginalWidget[];
  config: Record<string, any>;
  [key: string]: any;
};

export interface OriginalSkin {
  headerColor: 'transparent';
  headerStyle: 'dark' | 'light';
  background: { img: string; isFull: boolean };
}

// The original Blinker background picker also accepted user-entered URLs.
// Bundled widget images remain separate from explicitly selected backgrounds.
const bundledBackground = /^assets\/img\/(?:headerbg|bg\/f?[1-5])\.jpg$/;

export function isOriginalImagePath(value: unknown): value is string {
  return typeof value === 'string' && bundledBackground.test(value);
}

// Background-only URLs: do not broaden widget image or command projections.
export function isOriginalBackgroundImage(value: unknown): value is string {
  if (isOriginalImagePath(value)) return true;
  if (typeof value !== 'string' || value.length > 2048 || /[\s\u0000-\u001f\u007f\\]/.test(value)) return false;
  try {
    const url = new URL(value);
    return (url.protocol === 'https:' || url.protocol === 'http:') && !!url.hostname
      && !url.username && !url.password && !url.hash;
  } catch { return false; }
}

function dataField(source: unknown, name: string): unknown {
  return record(source) ? Object.getOwnPropertyDescriptor(source, name)?.value : undefined;
}

function skinFrom(config: unknown, custom = false): OriginalSkin {
  const background = dataField(config, 'background');
  const path = dataField(background, 'img');
  const img = (custom ? isOriginalBackgroundImage(path) : isOriginalImagePath(path)) ? path as string : '';
  return {
    headerColor: 'transparent',
    // In the old app "dark" described the background, so it used white text.
    headerStyle: img && dataField(config, 'headerStyle') !== 'light' ? 'dark' : 'light',
    background: { img, isFull: !!img && dataField(background, 'isFull') === true },
  };
}

export function originalSkin(document?: OriginalDocument): OriginalSkin {
  return skinFrom(dataField(document, 'config'));
}

// For the editor's opt-in action only. Imported skins, thumbnails and widgets
// must continue to ignore remote URLs until the user selects a background.
export function originalBackgroundChoice(config: unknown): OriginalSkin | undefined {
  const skin = skinFrom(config, true);
  const img = skin.background.img;
  if (!/^https:\/\/[^/?#@]+(?:[/?]|$)/i.test(img) || img.includes('#')) return;
  const { hostname } = new URL(img); // Already parsed by isOriginalBackgroundImage.
  // Offer named HTTPS origins, not IP literals, single-label or local names.
  if (!hostname.includes('.') || hostname.endsWith('.') ||
    /\.(?:\d+|localhost|local|lan|internal|home\.arpa)$/i.test(hostname)) return;
  return skin;
}

// Legacy imports tolerate missing settings. A new edit or a copied preview
// must instead reproduce the chosen appearance exactly and contain no extras.
export function checkedOriginalSkin(source: unknown): OriginalSkin | undefined {
  const skin = skinFrom(source, true);
  const background = dataField(source, 'background');
  if (dataField(source, 'headerColor') !== skin.headerColor ||
    dataField(source, 'headerStyle') !== skin.headerStyle ||
    dataField(background, 'img') !== skin.background.img ||
    dataField(background, 'isFull') !== skin.background.isFull) return undefined;
  return skin;
}

type Fields = Record<string, unknown>;

const COLUMNS = 8;
const MAX_ROWS = 200;
const MAX_WIDGETS = 200;
const blockedNames = new Set(['__proto__', 'prototype', 'constructor']);

function record(value: unknown): value is Fields {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// Old exports may include empty placeholders beside the actual layout.
// An explicit [] is a saved blank canvas. Never fall through a nonempty
// but unreadable value and revive an older copy of the controls.
function hasLayoutValue(value: unknown): boolean {
  if (value == null) return false;
  if (typeof value === 'string') return value.trim() !== '';
  return !record(value) || Object.keys(value).length > 0;
}

// Import data only. Never call a model's getters, toJSON or valueOf. Charge
// both the outer JSON and any nested JSON strings against the same budget.
function reader() {
  let nodes = 32_768;
  let characters = 1024 * 1024;

  function charge(text: string) {
    characters -= text.length;
    if (characters < 0) throw new RangeError();
  }

  function copy(value: unknown, depth = 0): unknown {
    if (--nodes < 0 || depth > 20) throw new RangeError();
    if (typeof value === 'string') charge(value);
    if (value == null || typeof value === 'string' || typeof value === 'boolean') return value;
    if (typeof value === 'number') return Number.isFinite(value) ? value : null;
    if (typeof value !== 'object') throw new TypeError();

    const array = Array.isArray(value);
    const proto = Object.getPrototypeOf(value);
    if (array ? proto !== Array.prototype : proto !== Object.prototype && proto !== null) {
      throw new TypeError();
    }
    if (array && value.length > nodes) throw new RangeError();
    const result: Fields | unknown[] = array ? [] : {};
    for (const key of Object.keys(value)) {
      charge(key);
      if (blockedNames.has(key)) continue;
      if (array && !/^(0|[1-9]\d*)$/.test(key)) continue;
      const entry = Object.getOwnPropertyDescriptor(value, key);
      if (!entry || !('value' in entry)) throw new TypeError();
      (result as Fields)[key] = copy(entry.value, depth + 1);
    }
    return result;
  }

  function parse(value: unknown): unknown {
    for (let i = 0; i < 3 && typeof value === 'string'; i++) {
      const text = value.trim();
      if (text.startsWith('|') || /^\{[¨´¦]/.test(text)) return copy(decodeOriginalZipson(text));
      if (!text || !['[', '{', '"'].includes(text[0])) return undefined;
      value = copy(JSON.parse(text));
    }
    return value;
  }

  return { copy, parse };
}

function integer(value: unknown, low: number, high: number): number | undefined {
  const n = typeof value === 'string' && /^-?\d+$/.test(value.trim()) ? Number(value) : value;
  return typeof n === 'number' && Number.isSafeInteger(n) && n >= low && n <= high ? n : undefined;
}

// The display default belongs to layouter2, not to the imported document.
// Preserve a missing flag for round-trips and honour an explicit solid (0).
export function originalBackground(widget: OriginalWidget): number {
  return widget.bg ?? (widget.type === 'tex' ? 2 : 0);
}

function widgets(items: unknown[]): OriginalWidget[] | undefined {
  if (items.length > MAX_WIDGETS) return undefined;
  // Gridster persists bottom, normal and top. Layer 3 is only for dragging.
  const layers = [new Uint8Array(MAX_ROWS), new Uint8Array(MAX_ROWS), new Uint8Array(MAX_ROWS)];
  const result: OriginalWidget[] = [];
  const missing: OriginalWidget[] = [];
  function reserve(widget: OriginalWidget) {
    const occupied = layers[widget['layerIndex'] ?? 1];
    const mask = ((1 << widget.cols) - 1) << widget.x;
    for (let y = widget.y; y < widget.y + widget.rows; y++) occupied[y] |= mask;
  }

  for (const source of items) {
    if (!record(source)) continue;
    const type = source['type'];
    const key = source['key'];
    if (!(typeof type === 'string' && type) && !(typeof key === 'string' && key)) continue;
    const cols = integer(source['cols'], 1, COLUMNS) ?? 1;
    const rows = integer(source['rows'], 1, MAX_ROWS) ?? 1;
    const widget: OriginalWidget = {
      ...source,
      type: typeof type === 'string' && type ? type : 'unknown',
      key: typeof key === 'string' ? key : '',
      x: integer(source['x'], 0, COLUMNS - cols) ?? -1,
      y: integer(source['y'], 0, MAX_ROWS - rows) ?? -1,
      cols, rows,
      lstyle: integer(source['lstyle'], 0, Number.MAX_SAFE_INTEGER) ?? 0,
    };
    // Layouter2 buttons read tex before t0. Resolve it only on this imported
    // copy, so an edited t0 (including an empty one) survives draft reloads.
    if (type === 'btn') {
      const caption = source['tex'];
      if (typeof caption === 'string' || typeof caption === 'number' || typeof caption === 'boolean') {
        widget['t0'] = typeof caption === 'boolean' ? String(caption) : caption;
        delete widget['tex'];
      }
    }
    if (source['layerIndex'] != null) {
      widget['layerIndex'] = integer(source['layerIndex'], 0, 2) ?? 1;
    }
    if (source['bg'] != null) widget.bg = integer(source['bg'], 0, 3) ?? 0;
    result.push(widget);
    if (widget.x < 0 || widget.y < 0) missing.push(widget);
    else reserve(widget);
  }

  // Fixed positions may deliberately overlap. Fill only missing positions,
  // respecting an existing axis and keeping the original array order.
  for (const widget of missing) {
    const occupied = layers[widget['layerIndex'] ?? 1];
    const left = Math.max(0, widget.x);
    const top = Math.max(0, widget.y);
    const right = widget.x < 0 ? COLUMNS - widget.cols : left;
    const bottom = widget.y < 0 ? MAX_ROWS - widget.rows : top;
    widget.x = left;
    widget.y = top;
    search: for (let y = top; y <= bottom; y++) {
      for (let x = left; x <= right; x++) {
        const mask = ((1 << widget.cols) - 1) << x;
        let row = y;
        while (row < y + widget.rows && !(occupied[row] & mask)) row++;
        if (row === y + widget.rows) {
          widget.x = x;
          widget.y = y;
          break search;
        }
      }
    }
    reserve(widget);
  }
  return result.length || !items.length ? result : undefined;
}

/** Read a saved migration detail or a locally edited copy. The summary
 * returned by the list/preview APIs has only a format, with no layout data. */
export function readOriginalDocument(layout: LegacyDeviceSnapshot['layout']): OriginalDocument | undefined {
  try {
    const { copy, parse } = reader();
    const source = copy(layout);
    if (!record(source) || !['layouter', 'dashboard', 'elements'].includes(source['format'] as string)) {
      return undefined;
    }
    let raw = parse(source['data']);
    let document: Fields = {};
    for (let level = 0; level < 5; level++) {
      if (Array.isArray(raw)) {
        const dashboard = widgets(raw);
        if (!dashboard) return undefined;
        return { ...document, dashboard, config: record(document['config']) ? document['config'] : {} };
      }
      if (!record(raw)) return undefined;
      // The old app stores a JSON string in config.layouter. Prefer a direct
      // dashboard on subsequent reads so edits always supersede older fields.
      const config = raw['config'];
      const body = [raw['dashboard'], raw['elements'], raw['layouter']].find(hasLayoutValue)
        ?? (record(config) ? [config['layouter'], config['dashboard'], config['elements']].find(hasLayoutValue) : undefined);
      // A config.layouter wrapper can supply the skin while the nested panel
      // only supplies widget settings. Explicit inner choices always win.
      const outer = document['config'];
      document = { ...document, ...raw };
      if (record(outer) && record(config)) {
        for (const name of ['headerStyle', 'headerColor', 'background']) {
          if (!(name in config) && name in outer) config[name] = outer[name];
        }
      }
      raw = parse(body);
    }
  } catch {
    // Unsupported data, invalid JSON or a resource limit. Leave the original intact.
  }
  return undefined;
}
