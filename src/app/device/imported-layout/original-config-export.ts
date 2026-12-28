import { originalSkin, type OriginalSkin, type OriginalWidget } from './imported-document';
import { encodeOriginalZipson } from './original-ai-export';
import { pastedDraftEntry, type DraftEntry } from './original-draft';
import { isChoice } from './original-editor-fields';
import { parseOriginalLayoutPaste } from './original-layout-paste';
import { numeric, widgetValue } from './original-widget-values';

function invalid(reason = 'INVALID'): never {
  throw new Error('ORIGINAL_CONFIG_EXPORT_' + reason);
}

function field(value: unknown, key: string | number): unknown {
  return value && typeof value === 'object' ? Object.getOwnPropertyDescriptor(value, key)?.value : undefined;
}

// 2.0 captions can divide labels containing units and parentheses with //.
// Keep title text distinct from hosts, schemes, paths and URL escapes.
function isDividedCaption(name: string, value: string): boolean {
  return /^t[0-4]$/.test(name) && value.includes('//') && !/\s\/\/\S/.test(value) &&
    !/%[0-9a-f]{2}/i.test(value) &&
    value.split('//').every(part => /^[\p{L}\p{N}][\p{L}\p{N}\p{M}_ ()（）°℃℉%％-]*$/u.test(part.trim()));
}

// Only read scalar settings, including older spellings that the tile still displays.
// Do not spread the source widget, evaluate model getters or serialize nested data.
function displayWidget(source: OriginalWidget): OriginalWidget {
  if (typeof field(source, 'type') !== 'string') invalid();
  const { widget } = pastedDraftEntry(source);
  const { type, key, x, y, cols, rows, lstyle } = widget;
  if (!type.trim() || typeof key !== 'string') invalid();
  if (![x, y, cols, rows, lstyle].every(Number.isSafeInteger) || lstyle < 0) invalid('GRID');
  for (const name of ['min', 'max', 'step']) {
    const value = field(source, name);
    if (typeof value === 'number' && !Number.isFinite(value)) invalid('NUMBER');
  }

  if (type === 'cha') {
    const series = field(source, 'series');
    if (Array.isArray(series) && series.length > 3) invalid('SLOTS');
    for (let i = 0; i < 3; i++) {
      const slot = Array.isArray(series) ? field(series, i) : undefined;
      const name = field(slot, 'key');
      const label = field(source, 't' + i) ?? field(slot, 'label');
      const color = field(slot, 'color');
      if (typeof name === 'string') widget['key' + i] ??= name;
      if (typeof label === 'boolean') widget['t' + i] = String(label);
      else if (typeof label === 'string' || Number.isFinite(label)) widget['t' + i] ??= label;
      if (typeof color === 'string' || Number.isFinite(color)) widget['clr' + (i || '')] ??= color;
    }
  } else {
    const display = { ...widget };
    for (const alias of ['tex', 'text', 'tex1', 'tex2', 'tex3', 'tex4', 'icon', 'icon1', 'icon2', 'icon3', 'icon4', 'col', 'color', 'unit']) {
      display[alias] = field(source, alias);
    }
    for (const name of ['t0', 't1', 'ico', 'clr', 'uni', 't2', 't3', 't4', 'ico1', 'ico2', 'ico3', 'ico4']) {
      const value = field(source, name) ?? widgetValue(display, name);
      if (typeof value === 'string' || Number.isFinite(value)) display[name] = value;
      else if (typeof value === 'boolean' && (name.startsWith('t') || name === 'uni')) display[name] = String(value);
    }
    Object.assign(widget, pastedDraftEntry(display).widget);
  }

  if (type === 'img') {
    const list = field(source, 'list');
    const selected = numeric(field(source, 'img') ?? 0);
    if ((Array.isArray(list) && list.length > 5) || selected === undefined ||
        !Number.isInteger(selected) || selected < 0 || selected > 4) invalid('SLOTS');
    // The 2.0 image renderer directly dereferences list[img].url.
    widget['img'] = selected;
    widget['list'] = Array.from({ length: 5 }, (_, i) => widget['list']?.[i] ?? { url: '' });
  } else if (type === 'num' || type === 'ran') {
    const flag = field(source, 'rt');
    if (flag != null) widget['rt'] = isChoice(flag, true);
  }

  for (const [name, value] of Object.entries(widget)) {
    if (typeof value !== 'string') continue;
    const binding = /^key[0-2]?$/.test(name);
    if (binding && (/["\\\u0000-\u001f]/.test(value) ||
      ['__proto__', 'prototype', 'constructor', 'layouterData'].includes(value))) invalid('KEY');
    // A link can also be embedded in a caption or icon, outside an image slot.
    if (/\/\/|\b(?:data|blob|javascript|file):/i.test(value) && !isDividedCaption(name, value)) {
      if (binding || name === 'type') invalid('KEY');
      widget[name] = '';
    }
  }
  // Dashboard 2.6 reads tex directly. Derive it from the edited, scrubbed
  // caption rather than restoring a stale alias from the imported document.
  if (type === 'sli' && widget['t0'] != null) widget['tex'] = widget['t0'];
  return widget;
}

/** Copy the saved or edited canvas as portable settings, independent of live state. */
export function exportOriginalConfig(entries: readonly DraftEntry[], skin: OriginalSkin): string {
  if (!Array.isArray(entries) || entries.length > 200 || !skin) invalid();
  const config = originalSkin({ dashboard: [], config: skin });
  const dashboard = Array.from({ length: entries.length }, (_, i) =>
    displayWidget(field(field(entries, i), 'widget') as OriginalWidget));
  try {
    const result = encodeOriginalZipson({ version: '2.0.0', config: { ...config }, dashboard, actions: [], triggers: [] });
    // The paste reader checks the full editor grid, including explicit invalid
    // positions. Keep overlapping layers, repeated keys and tall saved layouts.
    parseOriginalLayoutPaste(result);
    return result;
  } catch {
    invalid('UNREPRESENTABLE');
  }
}
