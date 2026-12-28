import { TestBed } from '@angular/core/testing';
import { DialWidgetComponent } from './dial/dial-widget';
import { PickerWidgetComponent } from './picker/picker-widget';
import { rgbOfHsl, type PanelCard } from './widget-kit';

describe('UI3 picker and dial touch presentation keeps the original command contract', () => {
  function card(kind: 'picker' | 'dial'): PanelCard {
    return {
      widget: {
        widgetId: `saved-${kind}`, endpointKey: kind, type: kind === 'picker' ? 'color' : 'slider',
        variant: kind, title: '保留的部件', grid: { x: 4, y: 2, width: 4, height: kind === 'picker' ? 2 : 3 },
        options: kind === 'picker' ? { mode: 'both', palette: '#FF0000,invalid,#00FF00,#123456', showHex: true }
          : { sweep: 270, thickness: 12, showButtons: true, showTicks: true },
      },
      field: { id: 1, key: kind, role: 'property', valueType: 'integer', readable: true,
        writable: true, notifies: true, minimum: 10, maximum: 90, step: 5 },
      value: kind === 'picker' ? 0xff0000 : 50, display: '', draft: '', error: '', disabled: false,
    };
  }

  function pointer(target: Element, x: number, y: number, pointerId = 7): PointerEvent {
    return { currentTarget: target, clientX: x, clientY: y, pointerId } as unknown as PointerEvent;
  }

  function geometry(target: Element, width: number, height: number): DOMRect {
    const box = new DOMRect(17, 23, width, height);
    target.getBoundingClientRect = () => box;
    target.setPointerCapture = vi.fn();
    return box;
  }

  beforeEach(async () => {
    vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: true })));
    await TestBed.configureTestingModule({ imports: [PickerWidgetComponent, DialWidgetComponent] }).compileComponents();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('keeps valid palette order, selected colour and the original pick action without writing layout', () => {
    const fixture = TestBed.createComponent(PickerWidgetComponent);
    const input = card('picker');
    const original = structuredClone(input);
    fixture.componentRef.setInput('card', input);
    fixture.detectChanges();
    const action = vi.fn();
    fixture.componentInstance.act.subscribe(action);
    const buttons = [...fixture.nativeElement.querySelectorAll('.swc')] as HTMLButtonElement[];
    expect(buttons.map(button => button.getAttribute('aria-label'))).toEqual(['#FF0000', '#00FF00', '#123456']);
    expect(buttons[0].getAttribute('aria-checked')).toBe('true');
    buttons[0].click();
    expect(action).not.toHaveBeenCalled();
    buttons[1].click();
    expect(action).toHaveBeenCalledExactlyOnceWith({ kind: 'range', value: 0x00ff00 });
    expect(input).toEqual(original);
  });

  it.each(['wheel', 'both', 'swatches'] as const)('retains the %s picker appearance and saved options', mode => {
    const fixture = TestBed.createComponent(PickerWidgetComponent);
    const input = card('picker');
    input.widget.options = { ...input.widget.options, mode };
    const original = structuredClone(input);
    fixture.componentRef.setInput('card', input);
    fixture.detectChanges();
    expect(!!fixture.nativeElement.querySelector('.cw-box')).toBe(mode !== 'swatches');
    expect(!!fixture.nativeElement.querySelector('.sws')).toBe(mode !== 'wheel');
    expect(!!fixture.nativeElement.querySelector('.sws.big')).toBe(mode === 'swatches');
    expect(input).toEqual(original);
  });

  it.each([100, 200])('preserves picker hue coordinates in the %ipx square and emits once on release', size => {
    const fixture = TestBed.createComponent(PickerWidgetComponent);
    const input = card('picker');
    const original = structuredClone(input);
    fixture.componentRef.setInput('card', input);
    fixture.detectChanges();
    const component = fixture.componentInstance;
    const target: Element = fixture.nativeElement.querySelector('.cw-box');
    const box = geometry(target, size, size);
    const action = vi.fn();
    component.act.subscribe(action);
    component.turnStart(pointer(target, box.left + size / 2, box.top));
    expect(component.local()).toBe(rgbOfHsl(0, 88, 58));
    component.turnMove(pointer(target, box.right, box.top + size / 2, 8));
    expect(component.local()).toBe(rgbOfHsl(0, 88, 58));
    component.turnMove(pointer(target, box.right, box.top + size / 2));
    expect(component.local()).toBe(rgbOfHsl(90, 88, 58));
    expect(action).not.toHaveBeenCalled();
    component.turnEnd(pointer(target, box.right, box.top + size / 2));
    component.turnEnd(pointer(target, box.right, box.top + size / 2));
    expect(action).toHaveBeenCalledExactlyOnceWith({ kind: 'range', value: rgbOfHsl(90, 88, 58) });
    expect(input).toEqual(original);
  });

  it('keeps picker keyboard hue steps and disabled pointer, palette and keyboard boundaries', () => {
    const fixture = TestBed.createComponent(PickerWidgetComponent);
    const input = card('picker');
    fixture.componentRef.setInput('card', input);
    fixture.detectChanges();
    const component = fixture.componentInstance;
    const action = vi.fn();
    component.act.subscribe(action);
    component.key(new KeyboardEvent('keydown', { key: 'ArrowRight' }));
    expect(action).toHaveBeenCalledExactlyOnceWith({ kind: 'range', value: rgbOfHsl(10, 88, 58) });
    fixture.componentRef.setInput('card', { ...input, disabled: true });
    fixture.detectChanges();
    action.mockClear();
    const target: Element = fixture.nativeElement.querySelector('.cw-box');
    geometry(target, 100, 100);
    component.turnStart(pointer(target, 117, 73));
    component.pick('#00FF00');
    component.key(new KeyboardEvent('keydown', { key: 'ArrowRight' }));
    expect(target.setPointerCapture).not.toHaveBeenCalled();
    expect(target.getAttribute('aria-disabled')).toBe('true');
    expect(target.getAttribute('tabindex')).toBe('-1');
    expect([...fixture.nativeElement.querySelectorAll('button')].every((button: unknown) =>
      (button as HTMLButtonElement).disabled)).toBe(true);
    expect(component.local()).toBeNull();
    expect(action).not.toHaveBeenCalled();
  });

  it.each([
    [240, 1], [240, 2], [270, 1], [270, 2], [300, 1], [300, 2],
  ])('preserves dial centre, sweep %i and scale %i through preview and release', (sweep, scale) => {
    const fixture = TestBed.createComponent(DialWidgetComponent);
    const input = card('dial');
    input.widget.options = { ...input.widget.options, sweep };
    const original = structuredClone(input);
    fixture.componentRef.setInput('card', input);
    fixture.detectChanges();
    const component = fixture.componentInstance;
    const target: Element = fixture.nativeElement.querySelector('.dl-svg');
    const box = geometry(target, 220 * scale, component.viewHeight * scale);
    const at = (degrees: number, pointerId = 7) => {
      const radians = degrees * Math.PI / 180;
      return pointer(target, box.left + (110 + 84 * Math.sin(radians)) * scale,
        box.top + (110 - 84 * Math.cos(radians)) * scale, pointerId);
    };
    const action = vi.fn();
    component.act.subscribe(action);
    component.turnStart(at(-sweep / 2));
    expect(component.value).toBe(10);
    component.turnMove(at(sweep / 2, 8));
    expect(component.value).toBe(10);
    component.turnMove(at(0));
    expect(component.value).toBe(50);
    component.turnMove(at(sweep / 2));
    expect(component.value).toBe(90);
    expect(action).not.toHaveBeenCalled();
    component.turnEnd(at(sweep / 2));
    component.turnEnd(at(sweep / 2));
    expect(action).toHaveBeenCalledExactlyOnceWith({ kind: 'range', value: 90 });
    expect(target.getAttribute('viewBox')).toBe(`0 0 220 ${component.viewHeight}`);
    expect(input).toEqual(original);
  });

  it('keeps dial press-and-hold local until release and cancels the repeat timer', () => {
    vi.useFakeTimers();
    const fixture = TestBed.createComponent(DialWidgetComponent);
    const input = card('dial');
    const original = structuredClone(input);
    fixture.componentRef.setInput('card', input);
    fixture.detectChanges();
    const component = fixture.componentInstance;
    const target: Element = fixture.nativeElement.querySelector('.dl-btns button:last-child');
    geometry(target, 48, 48);
    const action = vi.fn();
    component.act.subscribe(action);
    component.repeatStart(pointer(target, 41, 47), 1);
    expect(component.value).toBe(55);
    vi.advanceTimersByTime(490);
    expect(component.value).toBe(65);
    expect(action).not.toHaveBeenCalled();
    component.repeatStop();
    component.repeatStop();
    expect(action).toHaveBeenCalledExactlyOnceWith({ kind: 'range', value: 65 });
    vi.advanceTimersByTime(200);
    expect(component.value).toBe(65);
    expect(action).toHaveBeenCalledTimes(1);
    expect(input).toEqual(original);
    fixture.destroy();
  });

  it.each([
    ['scope', '升高', 15],
    ['field', '降低', 9],
    ['disabled', '升高', 9],
    ['unavailable', '降低', 3],
    ['report', '降低', 9],
  ] as const)('keeps dial Space activation with its original target across %s', (change, label, expected) => {
    const fixture = TestBed.createComponent(DialWidgetComponent);
    const input = card('dial');
    input.controlScope = 'roomA';
    input.controlAvailable = true;
    input.value = 6;
    input.field = { ...input.field, minimum: 0, maximum: 30, step: 3, value: 6 };
    const update = (next: PanelCard) => {
      fixture.componentRef.setInput('card', next);
      fixture.detectChanges();
    };
    const button = (): HTMLButtonElement => fixture.nativeElement.querySelector(`button[aria-label="${label}"]`);
    const action = vi.fn();
    fixture.componentInstance.act.subscribe(action);
    update(input);
    const old = button();
    old.focus();
    old.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', code: 'Space', bubbles: true }));
    if (change === 'disabled' || change === 'unavailable') {
      update({ ...input, disabled: change === 'disabled', controlAvailable: change !== 'unavailable' });
      expect(button().disabled).toBe(true);
      update(input);
    } else {
      const next = { ...input, value: 12, field: { ...input.field, value: 12 } };
      if (change === 'scope') next.controlScope = 'roomB';
      if (change === 'field') {
        next.widget = { ...input.widget, endpointKey: 'levelB' };
        next.field = { ...next.field, id: 2, key: 'levelB' };
      }
      update(next);
    }
    expect(action).not.toHaveBeenCalled();
    old.dispatchEvent(new KeyboardEvent('keyup', { key: ' ', code: 'Space', bubbles: true }));
    // jsdom needs an explicit replay of the browser's native Space click.
    old.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 0 }));
    if (change === 'report') {
      expect(button()).toBe(old);
      expect(old.ownerDocument.activeElement).toBe(old);
    } else {
      expect(action).not.toHaveBeenCalled();
      expect(button()).not.toBe(old);
      expect(old.ownerDocument.activeElement).not.toBe(old);
      button().click();
    }
    expect(action).toHaveBeenCalledExactlyOnceWith({ kind: 'range', value: expected });
    fixture.destroy();
  });

  function offGridDial(value: number) {
    const fixture = TestBed.createComponent(DialWidgetComponent);
    const input = card('dial');
    input.field = { ...input.field, value, minimum: 0, maximum: 10, step: 3 };
    input.value = value;
    fixture.componentRef.setInput('card', input);
    fixture.detectChanges();
    const action = vi.fn();
    fixture.componentInstance.act.subscribe(action);
    const host = fixture.nativeElement as HTMLElement;
    const slider = host.querySelector('[role="slider"]')!;
    const plus = host.querySelector<HTMLButtonElement>('button[aria-label="升高"]')!;
    const minus = host.querySelector<HTMLButtonElement>('button[aria-label="降低"]')!;
    const key = (key: string) => {
      const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
      slider.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(true);
    };
    return { fixture, action, plus, minus, key };
  }

  it('disables the dial increase button at the last complete step for assistive clicks', () => {
    const t = offGridDial(9);
    t.plus.click();
    expect(t.action).not.toHaveBeenCalled();
    expect(t.plus.disabled).toBe(true);
    expect(t.fixture.componentInstance.local()).toBeNull();
    t.minus.click();
    t.fixture.detectChanges();
    expect(t.plus.disabled).toBe(false);
    t.plus.click();
    expect(t.action.mock.calls.map(([act]) => act.value)).toEqual([6, 9]);
    t.fixture.destroy();
  });

  it('handles dial boundary keys without sending the same step or masking a return to it', () => {
    const t = offGridDial(9);
    for (const key of ['ArrowRight', 'ArrowUp', 'PageUp', 'End']) t.key(key);
    expect(t.action).not.toHaveBeenCalled();
    expect(t.fixture.componentInstance.local()).toBeNull();
    t.key('Home');
    for (const key of ['ArrowLeft', 'ArrowDown', 'PageDown', 'Home']) t.key(key);
    t.key('End');
    t.key('End');
    expect(t.action.mock.calls.map(([act]) => act.value)).toEqual([0, 9]);
    t.fixture.destroy();
  });

  it('keeps the captured dial increase button until the final step is released', () => {
    const t = offGridDial(6);
    geometry(t.plus, 48, 48);
    t.plus.dispatchEvent(Object.assign(new Event('pointerdown', { bubbles: true }), { pointerId: 5 }));
    t.fixture.detectChanges();
    expect(t.plus.disabled).toBe(false);
    expect(t.action).not.toHaveBeenCalled();
    t.plus.dispatchEvent(Object.assign(new Event('pointerup', { bubbles: true }), { pointerId: 5 }));
    t.fixture.detectChanges();
    expect(t.plus.disabled).toBe(true);
    expect(t.action).toHaveBeenCalledExactlyOnceWith({ kind: 'range', value: 9 });
    t.fixture.destroy();
  });

  it('keeps dial min/max key bounds, showButtons=false and disabled controls', () => {
    const fixture = TestBed.createComponent(DialWidgetComponent);
    const input = card('dial');
    fixture.componentRef.setInput('card', { ...input, value: 90 });
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.dl-btns button:last-child').disabled).toBe(true);
    const action = vi.fn();
    const component = fixture.componentInstance;
    component.act.subscribe(action);
    component.key(new KeyboardEvent('keydown', { key: 'Home' }));
    component.key(new KeyboardEvent('keydown', { key: 'End' }));
    expect(action).toHaveBeenNthCalledWith(1, { kind: 'range', value: 10 });
    expect(action).toHaveBeenNthCalledWith(2, { kind: 'range', value: 90 });
    fixture.componentRef.setInput('card', { ...input, value: 10 });
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.dl-btns button:first-child').disabled).toBe(true);
    fixture.componentRef.setInput('card', { ...input, disabled: true });
    fixture.detectChanges();
    action.mockClear();
    const target: Element = fixture.nativeElement.querySelector('.dl-svg');
    geometry(target, 220, component.viewHeight);
    component.turnStart(pointer(target, 127, 23));
    component.repeatStart(pointer(target, 127, 23), 1);
    component.key(new KeyboardEvent('keydown', { key: 'End' }));
    expect(action).not.toHaveBeenCalled();
    expect(target.setPointerCapture).not.toHaveBeenCalled();
    expect(target.getAttribute('aria-disabled')).toBe('true');
    expect(target.getAttribute('tabindex')).toBe('-1');
    fixture.componentRef.setInput('card', { ...input, widget: { ...input.widget,
      options: { ...input.widget.options, showButtons: false, showTicks: false } } });
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.dl-btns')).toBeNull();
    expect(fixture.nativeElement.querySelectorAll('.arc-tick')).toHaveLength(0);
    expect(component.value).toBe(50);
  });
});
