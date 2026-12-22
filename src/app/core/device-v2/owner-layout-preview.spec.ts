import type { DeviceUiEndpoint } from './device-ui.port';
import { projectOwnerLayout } from './owner-layout-preview';
import { PAGE_LAYOUT_MAX_WIDGETS, parsePageLayout } from './page-layout';

const endpoint: DeviceUiEndpoint = {
  id: 1, key: 'temp', role: 'property', valueType: 'integer', readable: true, writable: false, notifies: true,
};
const widget = {
  widgetId: 'reading', type: 'value', variant: 'number', endpointKey: 'temp', title: '室温',
  appearance: 'compact', grid: { x: 2, y: 3, width: 4, height: 1 },
};
const layout = {
  schemaVersion: 1, revision: 3, columns: 8, manifestFingerprint: 'ab'.repeat(32), style: 'dark', widgets: [widget],
};

describe('owner layout preview', () => {
  it('keeps a detached layout with only declared appearance options and no live data', () => {
    const input = { ...layout, widgets: [{ ...widget, grid: { ...widget.grid }, options: {
      tone: 'blue', icon: 'temperature-low', size: 'lg', decimals: 2, showTitle: false, caption: '<b>private</b>',
      warnBelow: 12, scale: 10, presets: '20,30', confirm: true, hold: true, momentary: true, longPress: true,
    } }] };
    const field = { ...endpoint, value: 3579, token: 'unused' };
    const preview = projectOwnerLayout(input, [field]);
    input.widgets[0].grid.x = 0;
    expect(preview).toEqual({ ...layout, widgets: [{ ...widget, options: {
      tone: 'blue', icon: 'temperature-low', size: 'lg', decimals: 2, showTitle: false,
    } }] });
    expect(projectOwnerLayout(preview, [field])).toEqual(preview);
    expect(() => parsePageLayout(preview, [field])).not.toThrow();
  });

  it('keeps a control in position without saving actions, labels, behavior or presets', () => {
    const timer = { ...widget, type: 'slider', variant: 'timer', grid: { ...widget.grid, height: 2 } };
    expect(projectOwnerLayout({ ...layout, widgets: [{ ...timer, options: {
      actionText: 'Start', allowOff: true, presets: '15,60', palette: '#ffaa00', min: 1, max: 3,
    } }] })?.widgets).toEqual([timer]);
  });

  it('rejects malformed, empty, oversized or incompatible layouts', () => {
    for (const input of [null, { ...layout, widgets: [] }, { ...layout, html: '<div>' },
      { ...layout, widgets: Array(PAGE_LAYOUT_MAX_WIDGETS + 1).fill(widget) },
      { ...layout, widgets: [{ ...widget, title: '<script>bad()</script>' }] },
      { ...layout, widgets: [{ ...widget, options: { decimals: 5 } }] },
      { ...layout, widgets: [{ ...widget, options: { payload: { key: 'value' } } }] },
      { ...layout, widgets: [{ ...widget, grid: { ...widget.grid, x: 7 } }] },
    ]) expect(projectOwnerLayout(input)).toBeUndefined();
    expect(projectOwnerLayout(layout, [])).toBeUndefined();
  });

  it('does not invoke getters during validation', () => {
    const read = vi.fn(() => 2);
    const options = Object.defineProperty({}, 'decimals', { get: read, enumerable: true });
    expect(projectOwnerLayout({ ...layout, widgets: [{ ...widget, options }] })).toBeUndefined();
    expect(read).not.toHaveBeenCalled();
  });
});
