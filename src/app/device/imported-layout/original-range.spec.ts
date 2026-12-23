import { TestBed } from '@angular/core/testing';
import type { DeviceUiEndpoint } from '../../core/device-v2/device-ui.port';
import { DeviceV2EndpointKind as Kind, DeviceV2ValueType as Type } from '../../core/protocol/device-v2/types';
import type { OriginalWidget } from './imported-document';
import { OriginalTileComponent } from './original-tile';

describe('original numeric controls bound to a device', () => {
  beforeEach(() => { TestBed.configureTestingModule({ imports: [OriginalTileComponent] }); });
  afterEach(() => TestBed.resetTestingModule());

  function render(type: 'ran' | 'inp', options: Record<string, unknown> = {},
    values: Partial<DeviceUiEndpoint> = {}, interactive = true) {
    const widget: OriginalWidget = Object.freeze({ type, key: 'speed', x: 0, y: 1, cols: 8, rows: 1,
      lstyle: 3, inputMode: 'number', min: 0, max: 100, step: 1, ...options });
    const endpoint: DeviceUiEndpoint = { id: 1, key: 'speed', role: 'property', valueType: 'integer',
      manifestKind: Kind.Property, manifestType: Type.SignedInteger, readable: true, writable: true,
      notifies: true, minimum: 0, maximum: 40, step: 2, value: 2, ...values };
    const fixture = TestBed.createComponent(OriginalTileComponent);
    const tile = fixture.componentInstance, command = vi.fn();
    tile.tileCommand.subscribe(command);
    fixture.componentRef.setInput('widget', widget);
    fixture.componentRef.setInput('value', endpoint.value);
    fixture.componentRef.setInput('interactive', interactive);
    fixture.componentRef.setInput('endpoint', endpoint);
    fixture.detectChanges();
    const host = fixture.nativeElement as HTMLElement;
    return { fixture, tile, endpoint, command, widget,
      input: () => host.querySelector<HTMLInputElement>('input[type=range],input[type=number]')!,
      plus: () => host.querySelector<HTMLButtonElement>(
        '.slider-controls button[aria-label="增大数值"], .number-stepper button[aria-label="增大数值"]')!.click() };
  }

  for (const type of ['ran', 'inp'] as const) {
    it(type + ' steps once on the live grid and waits for a reading', () => {
      const t = render(type);
      t.plus();
      expect(t.command).toHaveBeenCalledExactlyOnceWith(4);
      expect(t.tile.display.val).toBe(2);
      expect(t.input().max).toBe('40');
      expect(t.input().step).toBe('2');
      t.fixture.componentRef.setInput('value', 4);
      t.fixture.detectChanges();
      expect(t.input().value).toBe('4');
      expect(t.widget['step']).toBe(1);
    });
  }

  it('keeps drag feedback temporary and reverts the native thumb on commit', () => {
    const t = render('ran');
    const slider = t.input();
    slider.value = '22';
    slider.dispatchEvent(new Event('input'));
    expect(t.tile.display.val).toBe(22);
    expect(t.command).not.toHaveBeenCalled();
    slider.dispatchEvent(new Event('change'));
    expect(t.command).toHaveBeenCalledExactlyOnceWith(22);
    expect(t.tile.display.val).toBe(2);
    expect(slider.value).toBe('2');
  });

  it('rejects a stale numeric draft even when the browser accepts it', () => {
    const t = render('inp');
    const input = t.input();
    input.step = 'any';
    input.value = '3';
    input.dispatchEvent(new Event('change'));
    expect(t.command).not.toHaveBeenCalled();
    expect(input.value).toBe('2');
  });

  it('matches preview and live bounds, retaining aligned narrower settings', () => {
    const t = render('ran', { min: 4, max: 19, step: 4 }, { value: 8 }, false);
    expect([t.tile.min, t.tile.max, t.tile.step]).toEqual([4, 16, 4]);
    t.plus();
    expect(t.command).not.toHaveBeenCalled();
    t.endpoint.step = 6;
    t.fixture.changeDetectorRef.markForCheck();
    t.fixture.detectChanges();
    expect([t.tile.min, t.tile.max, t.tile.step]).toEqual([6, 18, 6]);
  });

  it('does not send values when the configured and live ranges do not overlap', () => {
    const t = render('ran', { min: 50, max: 80 });
    expect(t.input().disabled).toBe(true);
    t.plus();
    expect(t.command).not.toHaveBeenCalled();
  });

  it('rounds inward from a fractional origin and handles an off-grid reading in both directions', () => {
    const t = render('inp', { min: -0.2, max: 0.7, step: 0.1 }, { minimum: -0.3, maximum: 1,
      step: 0.2, valueType: 'number', manifestType: Type.Float64, value: 0.2 });
    expect([t.tile.min, t.tile.max, t.tile.step]).toEqual([-0.1, 0.7, 0.2]);
    t.plus();
    t.tile.adjust(-1);
    expect(t.command.mock.calls).toEqual([[0.3], [0.1]]);
  });
});
