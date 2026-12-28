import type { DraftEntry } from './original-draft';
import { checkedOriginalSkin, isOriginalImagePath, type OriginalSkin } from './imported-document';

// Only newly generated layouts target the shorter standalone layouter2 grid.
export const ORIGINAL_COPY_MAX_ROWS = 20;

const bytes = new TextEncoder();
const digits = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
type LayoutData = string | number | boolean | LayoutData[] | { [name: string]: LayoutData };

function invalid(reason = 'INVALID'): never {
  throw new Error('ORIGINAL_AI_EXPORT_' + reason);
}

// Zipson 0.2.12 accepts literal tokens without references or templates.
// Use its full-precision comma form, including the sign of a negative fraction.
function numeric(value: number): string {
  const magnitude = Math.abs(value);
  let whole = Math.trunc(magnitude);
  if (!Number.isSafeInteger(whole)) invalid('NUMBER');
  let encoded = '';
  do {
    encoded = digits[whole % 62] + encoded;
    whole = Math.floor(whole / 62);
  } while (whole);
  if (value < 0 || Object.is(value, -0)) encoded = '-' + encoded;
  if (Number.isInteger(value) && !Object.is(value, -0)) return '¤' + encoded;
  const [mantissa, exponent] = String(magnitude).split('e-');
  const fraction = exponent === undefined ? mantissa.split('.')[1] ?? '0'
    : '0'.repeat(Number(exponent) - 1) + mantissa.replace('.', '');
  if (fraction.length > 24) invalid('NUMBER'); // Same bound as decodeOriginalZipson.
  return '¥' + encoded + ',' + fraction;
}

// Callers must project their own portable display data before encoding.
export function encodeOriginalZipson(value: LayoutData): string {
  if (typeof value === 'string') return '´' + value.replace(/[\\´]/g, '\\$&') + '´';
  if (typeof value === 'number') return numeric(value);
  if (typeof value === 'boolean') return value ? '»' : '«';
  if (Array.isArray(value)) return '|' + value.map(encodeOriginalZipson).join('') + '÷';
  return '{' + Object.entries(value).map(([key, item]) => encodeOriginalZipson(key) + encodeOriginalZipson(item)).join('') + '}';
}

function own(source: object, name: string): unknown {
  const field = source && Object.getOwnPropertyDescriptor(source, name);
  if (!field || !('value' in field)) invalid();
  return field.value;
}

function label(value: unknown, allowEmpty = false): string {
  if (typeof value !== 'string' || (!allowEmpty && !value.trim()) || bytes.encode(value).length > 64
    || /[\u0000-\u001f\u007f-\u009f\ud800-\udfff]/u.test(value)) invalid();
  return value;
}

/** Copy a freshly generated layout, never a saved draft, device snapshot or live display. */
export function originalAiExport(entries: readonly DraftEntry[], skin?: OriginalSkin): string {
  if (!Array.isArray(entries) || !entries.length || entries.length > 64) invalid();
  const config = checkedOriginalSkin(skin === undefined ? {
    headerColor: 'transparent', headerStyle: 'dark',
    background: { img: 'assets/img/headerbg.jpg', isFull: false },
  } : skin);
  // Local backgrounds may contain private URLs. Only bundled images can
  // travel with a portable ZIPSON configuration.
  if (!config || (config.background.img && !isOriginalImagePath(config.background.img))) invalid();
  const dashboard: LayoutData[] = [];
  const used = new Set<string>();
  const occupied = new Uint8Array(ORIGINAL_COPY_MAX_ROWS);
  for (const entry of entries) {
    if (own(entry, 'index') !== -1) invalid();
    const widget = own(entry, 'widget');
    if (!widget || typeof widget !== 'object') invalid();
    const get = (name: string) => own(widget, name);
    const key = label(get('key'));
    // The original button and range widgets interpolate the key into JSON.
    if (used.has(key) || /["\\]/.test(key) || ['__proto__', 'prototype', 'constructor', 'layouterData'].includes(key)) invalid();
    used.add(key);
    const type = label(get('type'));
    const t0 = label(get('t0'));
    const clr = label(get('clr'));
    if (!/^#[\da-f]{6}$/i.test(clr)) invalid();
    const [x, y, cols, rows, lstyle] = ['x', 'y', 'cols', 'rows', 'lstyle'].map(name => {
      const value = get(name);
      if (typeof value !== 'number' || !Number.isInteger(value)) invalid('GRID');
      return value;
    });
    if (x < 0 || y < 0 || cols < 1 || rows < 1 || rows > 8 || x + cols > 8 || y + rows > occupied.length) invalid('GRID');
    const mask = ((1 << cols) - 1) << x;
    for (let row = y; row < y + rows; row++) {
      if (occupied[row] & mask) invalid('GRID');
      occupied[row] |= mask;
    }
    const item = { type, key, t0, clr, x, y, cols, rows, lstyle, bg: type === 'tex' ? 2 : 0 };
    switch (type) {
      case 'btn': {
        const mode = get('mode');
        if ((mode !== 0 && mode !== 1) || lstyle !== mode) invalid();
        dashboard.push(mode === 0 ? { ...item, mode, ico: 'fal fa-bolt' } : { ...item, mode });
        break;
      }
      case 'ran': {
        const [min, max, step] = ['min', 'max', 'step'].map(name => {
          const value = get(name);
          if (typeof value !== 'number' || !Number.isFinite(value)) invalid('NUMBER');
          return value;
        });
        if (lstyle !== 0 || max <= min || step <= 0 || !Number.isFinite(max - min)
          || min + step <= min || max - step >= max) invalid('NUMBER');
        const unit = Object.prototype.hasOwnProperty.call(widget, 'uni') ? { uni: label(get('uni'), true) } : {};
        dashboard.push({ ...item, min, max, step, ...unit });
        break;
      }
      case 'inp':
        if (lstyle !== 0 || get('inputMode') !== 'text') invalid();
        dashboard.push({ ...item, inputMode: 'text' });
        break;
      case 'num':
        if (lstyle !== 1) invalid();
        dashboard.push({ ...item, ico: 'fal fa-chart-line', uni: label(get('uni'), true) });
        break;
      case 'tex':
        if (lstyle !== 6 || cols !== 8 || rows !== 2) invalid();
        dashboard.push({ ...item, t1: t0, size: 14, align: 'left' });
        break;
      default: invalid();
    }
  }
  return encodeOriginalZipson({
    version: '2.0.0',
    config: { ...config },
    dashboard, actions: [], triggers: [],
  });
}
