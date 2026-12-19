import type { DeviceUiEndpoint } from '../../core/device-v2/device-ui.port';
import { deviceUiRange } from '../../core/device-v2/endpoint-control';
import type { OriginalWidget } from './imported-document';
import { numeric, readingScale } from './original-widget-values';

// Decimal steps such as 0.1 can put an exact tick just above or below an integer.
function ticks(distance: number, step: number): number {
  const n = distance / step;
  const tolerance = Math.min(1e-7, Number.EPSILON * Math.max(1, Math.abs(n)) * 8);
  return Math.abs(n - Math.round(n)) <= tolerance ? Math.round(n) : n;
}

function valueAt(start: number, index: number, step: number): number {
  const value = start + index * step;
  return index === 0 || Number.isSafeInteger(value) ? value : Number(value.toPrecision(15));
}

export function hasNumericInput(w: OriginalWidget): boolean {
  return w.type === 'ran' || (w.type === 'inp' && w['inputMode'] === 'number');
}

/** The editor, preview and applied draft must agree about empty numeric fields. */
export function originalRangeSettings(w: OriginalWidget, endpoint?: DeviceUiEndpoint) {
  // A readout has no control ticks. Master layouts commonly define only
  // max, meaning 0..max, even if a sensor now advertises a different scale.
  const gauge = w.type === 'num';
  const scale = gauge && w['min'] == null && w['max'] == null ? readingScale(endpoint) : undefined;
  const live = !gauge && endpoint ? deviceUiRange(endpoint) : undefined;
  const min = numeric(w?.['min']) ?? scale?.min ?? live?.minimum ?? 0;
  const max = numeric(w?.['max']) ?? scale?.max ?? live?.maximum ?? 100;
  const step = gauge ? 1 : numeric(w?.['step']) ?? live?.step ?? 1;
  return { min, max, step, live };
}

/** Keep original limits and compatible step settings without modifying the imported document. */
export function originalRange(w: OriginalWidget, endpoint?: DeviceUiEndpoint) {
  const { min, max, step, live } = originalRangeSettings(w, endpoint);
  if (min >= max || !Number.isFinite(max - min) || step <= 0) return;
  if (!live) return { min, max, step };

  const lower = Math.max(min, live.minimum), upper = Math.min(max, live.maximum);
  if (lower >= upper) return;
  const offset = ticks(lower - live.minimum, live.step);
  const first = valueAt(live.minimum, Math.ceil(offset), live.step);
  const stride = Number.isInteger(offset) && Number.isInteger(ticks(step, live.step)) && step >= live.step
    && first + step <= upper ? step : live.step;
  const last = valueAt(first, Math.floor(ticks(upper - first, stride)), stride);
  if (!(first < last) || first < lower || last > upper) return;
  return { min: first, max: last, step: stride };
}

/** An external reading can fall between ticks. Move to the next tick in the requested direction. */
export function adjacentValue(value: number, min: number, step: number, direction: 1 | -1): number {
  const position = ticks(value - min, step);
  const next = direction > 0 ? Math.floor(position) + 1 : Math.ceil(position) - 1;
  return valueAt(min, next, step);
}
