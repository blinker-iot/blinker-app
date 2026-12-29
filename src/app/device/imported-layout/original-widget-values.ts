import type { DeviceUiEndpoint } from '../../core/device-v2/device-ui.port';
import type { OriginalWidget } from './imported-document';

// 2.0 captions can divide labels containing units and parentheses with //.
// Keep title text distinct from hosts, schemes, paths and URL escapes.
export function isDividedCaption(name: string, value: string): boolean {
  return /^(?:t[0-4]|tex1?|text)$/.test(name) && value.includes('//') && !/\s\/\/\S/.test(value) &&
    !/%[0-9a-f]{2}/i.test(value) &&
    value.split('//').every(part => /^[\p{L}\p{N}][\p{L}\p{N}\p{M}_ ()（）°℃℉%％-]*$/u.test(part.trim()));
}

// Read old exports in place. A blank override, false or zero is an edit,
// never a request to resurrect a value under the original name.
export function displayWidgetValue(w: OriginalWidget, key: string): unknown {
  const value = w?.[key];
  // Both old button factories stored a text-widget placeholder. It wasn't
  // an on-caption. Normalize only the view (including the editor), never
  // rewrite imported documents or remove the second line of a text widget.
  if (key === 't1' && typeof w?.type === 'string' && w.type.trim() === 'btn') {
    const onLabel = value ?? w['tex1'];
    return typeof onLabel === 'string' && /^[\s\u200b\u200c]*文本[\s\u200b]*[2２][\s\u200b\u200c]*$/.test(onLabel)
      ? '' : onLabel;
  }
  return widgetValue(w, key);
}

export function widgetValue(w: OriginalWidget, key: string): unknown {
  const value = w?.[key];
  if (value != null || !w || w.type === 'cha') return value;
  switch (key) {
    case 't0': return w['tex'] ?? w['text'];
    case 't1': return w['tex1'];
    case 'ico': return w['icon'];
    case 'clr': return w['col'] ?? w['color'];
    case 'uni': return w['unit'];
  }
  if (w.type === 'tab') {
    if (/^t[2-4]$/.test(key)) return w['tex' + key.slice(1)];
    if (/^ico[1-4]$/.test(key)) return w['icon' + key.slice(3)];
  }
  return value;
}

export function numeric(value: unknown): number | undefined {
  const n = typeof value === 'string' && value.length <= 40 && value.trim() ? Number(value) : value;
  return typeof n === 'number' && Number.isFinite(n) ? n : undefined;
}

// A gauge can display a read-only sensor without a writable step. Keep this
// separate from deviceUiRange, which validates interactive slider controls.
export function readingScale(field?: DeviceUiEndpoint): { min: number; max: number } | undefined {
  if (!field?.readable || field.role !== 'property' ||
      (field.valueType !== 'number' && field.valueType !== 'integer')) return;
  const min = field.minimum, max = field.maximum;
  if (typeof min !== 'number' || typeof max !== 'number' || !(min < max) || !Number.isFinite(max - min)) return;
  if (field.valueType === 'integer' && (!Number.isSafeInteger(min) || !Number.isSafeInteger(max))) return;
  return { min, max };
}

export function textSize(value: unknown): number {
  const size = numeric(typeof value === 'string' ? value.trim().replace(/px$/i, '') : value);
  return Math.max(8, Math.min(72, size ?? 14));
}

export function rgb(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 0xffffff) {
    return '#' + value.toString(16).padStart(6, '0');
  }
  if (typeof value !== 'string') return undefined;
  const hex = value.slice(0, 160).trim().replace(/^#/, '');
  if (/^[a-f0-9]{6}$/i.test(hex)) return '#' + hex;
  if (/^[a-f0-9]{3}$/i.test(hex)) return '#' + hex.replace(/./g, '$&$&');
  return undefined;
}

export const seriesColors = ['#389bee', '#ef984a', '#34b88d'] as const;

export function defaultColor(w: OriginalWidget, key = 'clr'): string {
  if (w?.type === 'cha') return seriesColors[key === 'clr2' ? 2 : key === 'clr1' ? 1 : 0];
  return w?.type === 'btn' && numeric(w['mode']) !== 1 ? '#959595' : '#389bee';
}
