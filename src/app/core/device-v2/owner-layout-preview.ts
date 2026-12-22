import type { DeviceUiEndpoint } from './device-ui.port';
import { PAGE_LAYOUT_MAX_WIDGETS, parsePageLayout } from './page-layout';
import type { PageLayout, PageLayoutWidget, PageWidgetOptions } from './page-layout';
import { COMMON_WIDGET_OPTIONS, VARIANT_WIDGET_OPTIONS, widgetVariant } from './page-widget';

// The cache is for display only. In particular, a new widget option must not
// start being saved just because the live editor learned how to parse it.
const appearanceKeys = new Set<keyof PageWidgetOptions>([
  'icon', 'tone', 'showTitle', 'decimals', 'format', 'style', 'size', 'activeStyle',
  'corner', 'iconStyle', 'shape', 'orientation', 'fill', 'track', 'trackSize', 'knob',
  'sweep', 'thickness', 'layout', 'chart', 'unitPosition', 'showState', 'showCount',
  'showValue', 'showTicks', 'showIcons', 'showHex', 'showDelta', 'showRange', 'showAxis',
  'showCounter', 'smooth',
]);

// parsePageLayout reads ordinary properties. Reject accessor-backed objects
// before doing so, including getters nested in options, grids and arrays.
function plainData(value: unknown, depth = 0): boolean {
  if (value == null || typeof value !== 'object') return typeof value !== 'function' && typeof value !== 'symbol';
  if (depth > 3) return false;
  const proto = Object.getPrototypeOf(value);
  const array = Array.isArray(value);
  if (array ? proto !== Array.prototype || value.length > PAGE_LAYOUT_MAX_WIDGETS
    : proto !== null && proto !== Object.prototype) return false;
  const keys = Reflect.ownKeys(value);
  if (array && keys.length !== value.length + 1) return false;
  return keys.every(key => {
    if (array && key === 'length') return true;
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    return typeof key === 'string' && descriptor?.enumerable === true && 'value' in descriptor
      && plainData(descriptor.value, depth + 1);
  });
}

function previewWidget(widget: PageLayoutWidget): PageLayoutWidget {
  const { widgetId, type, endpointKey, title, extraKeys, appearance, variant, grid } = widget;
  if ([endpointKey, title, ...(extraKeys ?? [])].some(text => text !== undefined
    && /[<>\u0000-\u001f\u007f]|(?:javascript|data|vbscript)\s*:/i.test(text))) {
    throw new Error('Invalid preview text');
  }
  const options: PageWidgetOptions = {};
  if (widget.options) {
    for (const key of [...COMMON_WIDGET_OPTIONS, ...VARIANT_WIDGET_OPTIONS[widgetVariant(type, variant)]]) {
      if (appearanceKeys.has(key) && Object.prototype.hasOwnProperty.call(widget.options, key)) {
        Object.assign(options, { [key]: widget.options[key] });
      }
    }
  }
  return {
    widgetId, type, endpointKey, grid,
    ...(title !== undefined ? { title } : {}),
    ...(extraKeys ? { extraKeys } : {}),
    ...(appearance ? { appearance } : {}),
    ...(variant ? { variant } : {}),
    ...(Object.keys(options).length ? { options } : {}),
  };
}

export function projectOwnerLayout(input: unknown, endpoints?: readonly DeviceUiEndpoint[]): PageLayout | undefined {
  try {
    if (!plainData(input)) return undefined;
    const { schemaVersion, revision, columns, manifestFingerprint, style, widgets } = parsePageLayout(input, endpoints);
    if (!widgets.length) return undefined;
    return { schemaVersion, revision, columns, manifestFingerprint, ...(style ? { style } : {}), widgets: widgets.map(previewWidget) };
  } catch {
    return undefined;
  }
}
