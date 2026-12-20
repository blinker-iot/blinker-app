import { WidgetInspectorComponent } from './widget-inspector';
import type { PageLayoutWidget } from '../../../core/device-v2/page-layout';

describe('Widget inspector size contract', () => {
  function inspector(grid = { x: 0, y: 0, width: 4, height: 1 }): WidgetInspectorComponent {
    const component = new WidgetInspectorComponent();
    component.widget = { widgetId: 'level', endpointKey: 'level', type: 'slider', variant: 'stepper', grid };
    return component;
  }

  it('distinguishes only eligible extra readings with repeated names and emits the original key', () => {
    const component = inspector();
    component.widget = { ...component.widget, type: 'value', variant: 'number' };
    const key = 'b'.repeat(64);
    component.extraCandidates = [
      { key: 'level', role: 'property', valueType: 'number', label: '亮度' },
      { key: 'other', role: 'property', valueType: 'number', label: '亮度' },
      { key: 'capacity', role: 'property', valueType: 'integer', label: '容量' },
      { key, role: 'property', valueType: 'text', label: '容量' },
    ];
    const input = structuredClone(component.extraCandidates);
    const emitted: PageLayoutWidget[] = [];
    component.widgetChange.subscribe(widget => emitted.push(widget));
    expect(component.candidates.map(item => item.label)).toEqual(['亮度', '容量（capacity）', '容量（' + key + '）']);
    component.toggleExtra(key);
    expect(emitted.map(widget => widget.extraKeys)).toEqual([[key]]);
    component.widget = { ...component.widget, variant: 'memory' };
    expect(component.candidates.map(item => item.label)).toEqual(['亮度', '容量']);
    expect(component.extraCandidates).toEqual(input);
  });

  it('shows distinct grid columns, including both full-row compact alternatives', () => {
    const component = inspector();
    expect(component.widths).toEqual([2, 4, 8]);
    expect(component.widths.map(width => component.widthLabel(width))).toEqual(['2 栏', '4 栏 · 窄屏整行', '8 栏 · 窄屏整行']);
  });

  it('labels numeric entry and hides text-only settings without rewriting saved options', () => {
    const component = inspector();
    component.field = { id: 2, key: 'level', role: 'property', valueType: 'number',
      readable: true, writable: true, notifies: true };
    component.widget = { widgetId: 'saved', endpointKey: 'level', variant: 'text', type: 'input',
      grid: { x: 0, y: 0, width: 4, height: 2 }, options: { showCounter: true, multiline: true } };
    const original = structuredClone(component.widget);
    expect(component.variantLabel(component.variant)).toBe('数值键盘输入');
    expect(component.specific).toEqual(['placeholder', 'actionText']);
    expect(component.widget).toEqual(original);
  });

  it('does not rewrite a saved legacy grid while opening or reading choices', () => {
    const component = inspector({ x: 1, y: 6, width: 3, height: 5 });
    const original = structuredClone(component.widget);
    const emit = vi.spyOn(component.widgetChange, 'emit');
    void component.widths;
    void component.heights;
    void component.json;
    expect(component.widget).toEqual(original);
    expect(emit).not.toHaveBeenCalled();
  });

  it('fits a legacy dimension only on explicit resize, preserving identity and binding', () => {
    const component = inspector({ x: 1, y: 6, width: 3, height: 5 });
    const emitted: PageLayoutWidget[] = [];
    component.widgetChange.subscribe(widget => emitted.push(widget));
    component.setSize(8, 5);
    expect(emitted[0]).toEqual({
      widgetId: 'level', endpointKey: 'level', type: 'slider', variant: 'stepper',
      grid: { x: 0, y: 6, width: 8, height: 2 },
    });
    expect(component.widget.grid).toEqual({ x: 1, y: 6, width: 3, height: 5 });
  });
});
