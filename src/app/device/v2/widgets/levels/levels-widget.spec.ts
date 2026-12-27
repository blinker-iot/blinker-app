import { TestBed } from '@angular/core/testing';
import type { DeviceUiSnapshot } from '../../../../core/device-v2/device-ui.port';
import {
  diffPageLayout, migratePageLayout, parsePageLayout, parsePageWidgets, variantsFor,
} from '../../../../core/device-v2/page-layout';
import { presetMatchesField, WIDGET_PRESETS } from '../../../../core/device-v2/widget-presets';
import type { PanelCard } from '../widget-kit';
import { LevelsWidgetComponent } from './levels-widget';

function savedCard(): PanelCard {
  return {
    widget: { widgetId: 'saved-speed', endpointKey: 'speed', type: 'slider', variant: 'levels', title: '风速',
      grid: { x: 2, y: 5, width: 2, height: 1 },
      options: { icon: 'fan', tone: 'teal', style: 'dots', labels: '低,中,高', allowOff: true, showButtons: true } },
    field: { id: 1, key: 'speed', role: 'property', valueType: 'integer', writable: true, readable: true,
      notifies: true, minimum: 1, maximum: 12, step: 1 },
    value: 12, display: '12', draft: '', error: '', disabled: false,
  };
}

describe('Saved levels after an endpoint range change', () => {
  it('preserves the binding in place when twelve values become twenty, even without automatic additions', () => {
    const { widget, field } = savedCard();
    const saved = parsePageLayout({ schemaVersion: 1, revision: 4, columns: 8,
      manifestFingerprint: 'ab'.repeat(32), widgets: [widget] }, [field]);
    const before = structuredClone(saved);
    const expanded = { ...field, maximum: 20, value: 15 };
    const snapshot: DeviceUiSnapshot = { manifestRevision: 2, manifestFingerprint: 'cd'.repeat(32),
      manifestAccepted: true, stateRevision: 5, stateFresh: true, endpoints: [expanded] };
    const expected = { ...widget, variant: 'level', options: { icon: 'fan', tone: 'teal' } };

    expect(saved.widgets[0].variant).toBe('levels');
    expect(diffPageLayout(saved, [expanded])).toEqual({
      removedWidgetIds: [], incompatibleWidgetIds: [], addedEndpointKeys: [],
    });
    expect(migratePageLayout(saved, snapshot, false).widgets).toEqual([expected]);
    expect(migratePageLayout(saved, snapshot).widgets).toEqual([expected]);
    expect(parsePageLayout(saved, [expanded]).widgets).toEqual([expected]);
    expect(parsePageWidgets([widget], [expanded], saved.widgets)).toEqual([expected]);
    expect(() => parsePageWidgets([widget], [expanded])).toThrow(/incompatible/);
    expect(() => parsePageLayout(saved, [{ ...expanded, writable: false }])).toThrow(/incompatible/);
    expect(() => parsePageLayout(saved, [{ ...expanded, role: 'action' }])).toThrow(/incompatible/);
    expect(saved).toEqual(before);
  });

  it.each([
    [1, 12, 1, true], [0, 11, 1, true], [0, 12, 1, false], [0, 22, 2, true],
    [1, 20, 1, false], [0, 5, 2, false], [0, 2, 0.5, false],
  ] as const)('uses one complete-grid rule for %s..%s by %s', (minimum, maximum, step, supported) => {
    const field = { ...savedCard().field, minimum, maximum, step };
    expect(variantsFor('slider', field).includes('levels')).toBe(supported);
    expect(presetMatchesField(WIDGET_PRESETS['motor-levels'], field)).toBe(supported);
  });
});

describe('Levels widget preview and live reports', () => {
  beforeEach(async () => {
    vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: true })));
    await TestBed.configureTestingModule({ imports: [LevelsWidgetComponent] }).compileComponents();
  });
  afterEach(() => vi.unstubAllGlobals());

  it('replaces the old buttons with a working slider and displays the actual fifteenth value', () => {
    const fixture = TestBed.createComponent(LevelsWidgetComponent);
    const card = savedCard();
    const action = vi.fn();
    fixture.componentInstance.act.subscribe(action);
    fixture.componentRef.setInput('card', card);
    fixture.detectChanges();
    const host: HTMLElement = fixture.nativeElement;
    expect(host.querySelectorAll('[role="radio"]')).toHaveLength(12);
    const expanded = { ...card, field: { ...card.field, maximum: 20 }, value: 15, display: '15' };
    const before = structuredClone(expanded);
    fixture.componentRef.setInput('card', expanded);
    fixture.detectChanges();
    const slider = host.querySelector<HTMLElement>('[role="slider"]')!;
    expect(host.querySelector('[role="radio"]')).toBeNull();
    expect(host.textContent).toContain('15');
    expect(host.textContent).not.toContain('已关闭');
    expect(slider.getAttribute('aria-valuenow')).toBe('15');
    expect(slider.getAttribute('aria-valuemax')).toBe('20');
    expect(action).not.toHaveBeenCalled();
    slider.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight' }));
    expect(action).toHaveBeenCalledExactlyOnceWith({ kind: 'range', value: 16 });
    fixture.componentRef.setInput('card', { ...expanded, disabled: true });
    fixture.detectChanges();
    slider.dispatchEvent(new KeyboardEvent('keydown', { key: 'End' }));
    expect(action).toHaveBeenCalledTimes(1);
    expect(expanded).toEqual(before);
    fixture.destroy();
  });

  it('distinguishes a genuine off report from missing, off-grid and out-of-range readings', () => {
    const fixture = TestBed.createComponent(LevelsWidgetComponent);
    const card = savedCard();
    const field = { ...card.field, minimum: 0, maximum: 8, step: 2 };
    for (const [value, label] of [[0, '已关闭'], [undefined, '—'], [3, '3'], [15, '15'], [-1, '-1']] as const) {
      fixture.componentRef.setInput('card', { ...card, field, value });
      fixture.detectChanges();
      expect(fixture.nativeElement.querySelector('.hd-v').textContent.trim()).toBe(label);
      expect(fixture.nativeElement.querySelector('[aria-checked="true"]')).toBeNull();
    }
    fixture.destroy();
  });
});
