import { TestBed } from '@angular/core/testing';
import type { DeviceUiEndpoint } from '../../core/device-v2/device-ui.port';
import { DeviceV2EndpointKind as Kind, DeviceV2ValueType as Type } from '../../core/protocol/device-v2/types';
import { decodeStatePageBody, encodeCommandBody } from '../../core/protocol/device-v2/codec';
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
      minus: () => host.querySelector<HTMLButtonElement>(
        '.slider-controls button[aria-label="减小数值"], .number-stepper button[aria-label="减小数值"]')!.click(),
      plus: () => host.querySelector<HTMLButtonElement>(
        '.slider-controls button[aria-label="增大数值"], .number-stepper button[aria-label="增大数值"]')!.click() };
  }

  function liveFloat(sample: number, step = 0.1, type: Type.Float32 | Type.Float64 = Type.Float32): Partial<DeviceUiEndpoint> {
    const field = { id: 1, key: 'speed', kind: Kind.Property, type, access: 3,
      constraints: { minimum: 0, maximum: 30, step } };
    const body = Uint8Array.of(0xa5, 0, 1, 1, 0, 2, 1, 3, 1, 4, ...encodeCommandBody(field, sample));
    const value = decodeStatePageBody(body, [field]).values['speed'].value;
    expect(value).toBe(type === Type.Float32 ? Math.fround(sample) : sample);
    return { ...field.constraints, manifestType: type, valueType: 'number', value };
  }

  for (const [type, lstyle] of [['ran', 2], ['ran', 3], ['inp', 0]] as const) {
    it(type + lstyle + ' decrements from a decoded Float32 just above its decimal step', () => {
      const t = render(type, { lstyle, step: 0.1 }, liveFloat(23.7));
      t.minus();
      expect(t.command).toHaveBeenCalledExactlyOnceWith(23.6);
      expect(t.tile.display.val).toBe(Math.fround(23.7));
      expect(t.endpoint.value).toBe(Math.fround(23.7));
    });

    it(type + lstyle + ' increments from a decoded Float32 just below its decimal step', () => {
      const t = render(type, { lstyle, step: 0.1 }, liveFloat(23.9));
      t.plus();
      expect(t.command).toHaveBeenCalledExactlyOnceWith(24);
      expect(t.tile.display.val).toBe(Math.fround(23.9));
    });
  }

  it('keeps real off-grid neighbours and does not reinterpret Float64 or ambiguous device steps', () => {
    const offGrid = render('ran', { step: 0.1 }, liveFloat(23.75));
    offGrid.minus(); offGrid.plus();
    expect(offGrid.command.mock.calls).toEqual([[23.7], [23.8]]);
    for (const field of [liveFloat(Math.fround(23.7), 0.1, Type.Float64), liveFloat(23.7, 1e-7)]) {
      const t = render('inp', { step: 0.1 }, field);
      expect(t.tile.step).toBe(0.1);
      t.minus();
      expect(t.command).toHaveBeenCalledExactlyOnceWith(23.7);
    }
  });

  it('does not replace a drag draft with the reported Float32 or infer a step from a different source', () => {
    const t = render('ran', { step: 0.1 }, liveFloat(23.7));
    t.tile.changeRange(25.2, false);
    t.minus();
    expect(t.command).toHaveBeenCalledExactlyOnceWith(25.1);
    // A drag may return to the same value. It is still a local draft.
    t.tile.changeRange(Math.fround(23.7), false);
    t.minus();
    expect(t.command.mock.calls).toEqual([[25.1], [23.7]]);
    t.fixture.componentRef.setInput('value', Math.fround(23.9));
    t.fixture.detectChanges();
    t.plus();
    expect(t.command.mock.calls).toEqual([[25.1], [23.7], [23.9]]);
  });

  it('retains explicit numeric input, custom steps and write restrictions for Float32 controls', () => {
    const t = render('inp', { step: 0.5 }, liveFloat(23.7));
    t.minus();
    expect(t.command).toHaveBeenCalledExactlyOnceWith(23.5);
    const input = t.input();
    input.value = '25.5'; input.dispatchEvent(new Event('input'));
    expect(t.command).toHaveBeenCalledTimes(1);
    input.dispatchEvent(new Event('change'));
    expect(t.command.mock.calls).toEqual([[23.5], [25.5]]);
    const readOnly = render('ran', { step: 0.1 }, { ...liveFloat(23.7), writable: false });
    readOnly.minus();
    expect(readOnly.command).not.toHaveBeenCalled();
  });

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
