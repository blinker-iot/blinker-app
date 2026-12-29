import type { Type } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { decodeStatePageBody, encodeCommandBody, type DeviceV2ManifestField } from '../../../core/protocol/device-v2';
import { DialWidgetComponent } from './dial/dial-widget';
import { DpadWidgetComponent } from './dpad/dpad-widget';
import { GradientWidgetComponent } from './gradient/gradient-widget';
import { HoldWidgetComponent } from './hold/hold-widget';
import { LevelWidgetComponent } from './level/level-widget';
import { PickerWidgetComponent } from './picker/picker-widget';
import { SlideWidgetComponent } from './slide/slide-widget';
import { StepperWidgetComponent } from './stepper/stepper-widget';
import { TileWidgetComponent } from './tile/tile-widget';
import type { WidgetBase } from './widget-base';
import type { PanelCard } from './widget-kit';

const components = { gradient: GradientWidgetComponent, level: LevelWidgetComponent, dial: DialWidgetComponent,
  picker: PickerWidgetComponent, slide: SlideWidgetComponent, stepper: StepperWidgetComponent,
  hold: HoldWidgetComponent, dpad: DpadWidgetComponent, tile: TileWidgetComponent };
type Kind = keyof typeof components;

describe('QA5 scroll cancellation preserves explicit control actions', () => {
  function setup(kind: Kind) {
    const boolean = kind === 'slide' || kind === 'hold' || kind === 'tile';
    const card: PanelCard = {
      widget: { widgetId: `saved-${kind}`, endpointKey: 'original', type: boolean ? 'switch' : kind === 'picker' ? 'color'
        : kind === 'dpad' ? 'button' : 'slider', variant: kind,
        grid: { x: 0, y: 0, width: 4, height: 2 }, options: kind === 'dpad' ? { momentary: true } : {} },
      field: { id: 1, key: 'original', role: kind === 'dpad' ? 'action' : 'property',
        valueType: boolean ? 'boolean' : kind === 'dpad' ? 'text' : 'integer', readable: true, writable: true,
        notifies: true, minimum: 0, maximum: kind === 'picker' ? 0xffffff : 100, step: 1,
        ...(kind === 'dpad' ? { choices: ['前进', '后退', '左转', '右转', '停止'] } : {}) },
      value: boolean ? false : kind === 'picker' ? 0x3482ff : kind === 'dpad' ? '' : 40,
      display: '', draft: '', disabled: false, error: '',
    };
    const fixture = TestBed.createComponent(components[kind] as Type<WidgetBase>);
    fixture.componentRef.setInput('card', card);
    fixture.detectChanges();
    const action = vi.fn();
    fixture.componentInstance.act.subscribe(action);
    return { fixture, action, card, original: structuredClone(card) };
  }

  function target(element: HTMLElement): HTMLElement {
    element.setPointerCapture = vi.fn();
    element.getBoundingClientRect = () => new DOMRect(0, 0, 100, 100);
    return element;
  }

  function pointer(element: HTMLElement, type: string, x = 20, y = 50, pointerId = 7): void {
    const event = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperties(event, { pointerId: { value: pointerId }, clientX: { value: x }, clientY: { value: y },
      button: { value: 0 }, pointerType: { value: 'touch' } });
    element.dispatchEvent(event);
  }

  beforeEach(async () => {
    vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: true })));
    await TestBed.configureTestingModule({ imports: Object.values(components) }).compileComponents();
  });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

  it.each([
    ['gradient', '.gs-track'], ['level', '.lvl-track'], ['slide', '.slide-knob'], ['tile', ''],
  ] as const)('keeps the %s control out of keyboard navigation until the panel can send', (kind, selector) => {
    const { fixture, action, card } = setup(kind);
    const control = (): HTMLElement => selector ? fixture.nativeElement.querySelector(selector) : fixture.nativeElement;
    expect(control().tabIndex).toBe(0);
    fixture.componentRef.setInput('card', { ...card, disabled: true });
    fixture.detectChanges();
    expect(control().tabIndex).toBe(-1);
    expect(control().getAttribute('aria-disabled')).toBe('true');
    for (const key of ['Enter', 'ArrowRight']) control().dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
    expect(action).not.toHaveBeenCalled();
    fixture.componentRef.setInput('card', { ...card, disabled: false });
    fixture.detectChanges();
    expect(control().tabIndex).toBe(0);
    expect(control().getAttribute('aria-disabled')).not.toBe('true');
  });

  it.each([
    ['gradient', '.gs-track'], ['level', '.lvl-track'], ['dial', '.dl-svg'],
    ['picker', '.cw-box'], ['slide', '.slide-knob'],
  ] as const)('drops %s preview on native scroll cancellation and accepts a fresh explicit release', (kind, selector) => {
    const { fixture, action, card, original } = setup(kind);
    const element = target(fixture.nativeElement.querySelector(selector));
    if (kind === 'slide') {
      element.parentElement!.style.paddingLeft = '4px';
      Object.defineProperty(element.parentElement, 'clientWidth', { value: 200 });
      Object.defineProperty(element, 'offsetWidth', { value: 48 });
    }
    pointer(element, 'pointerdown', 50, 0);
    pointer(element, 'pointermove', 190, 20);
    expect(action).not.toHaveBeenCalled();
    pointer(element, 'pointercancel', 190, 20);
    pointer(element, 'pointerup', 190, 20);
    expect(action).not.toHaveBeenCalled();
    const state = fixture.componentInstance as WidgetBase & { local?: () => unknown; position?: () => unknown };
    expect((state.local ?? state.position)!()).toBeNull();
    pointer(element, 'pointerdown', 50, 0, 8);
    pointer(element, 'pointermove', 190, 20, 8);
    pointer(element, 'pointerup', 190, 20, 8);
    pointer(element, 'pointerup', 190, 20, 8);
    expect(action).toHaveBeenCalledTimes(1);
    expect(card).toEqual(original);
  });

  it.each(['offline-release', 'reconnected-release', 'device', 'unavailable', 'pending'] as const)(
    'retires an active slider on %s even when the reported value stays the same', boundary => {
      const { fixture, action, card } = setup('gradient');
      const component = fixture.componentInstance as GradientWidgetComponent;
      const update = (next: PanelCard) => { fixture.componentRef.setInput('card', next); fixture.detectChanges(); };
      const first = { ...card, controlScope: 'device-a', controlAvailable: true };
      update(first);
      const element = target(fixture.nativeElement.querySelector('.gs-track'));
      pointer(element, 'pointerdown', 40);
      pointer(element, 'pointermove', 80);
      expect(component.value).toBe(80);
      if (boundary === 'device') update({ ...first, controlScope: 'device-b' });
      else if (boundary === 'pending') update({ ...first, disabled: true });
      else update({ ...first, disabled: boundary !== 'unavailable', controlAvailable: false });
      expect(component.local()).toBeNull();
      expect(element.getAttribute('aria-valuenow')).toBe('40');
      if (boundary !== 'device' && boundary !== 'offline-release') update(first);
      pointer(element, 'pointermove', 90);
      pointer(element, 'pointerup', 90);
      if (boundary === 'offline-release') update(first);
      expect(component.value).toBe(40);
      expect(action).not.toHaveBeenCalled();
      pointer(element, 'pointerdown', 65, 50, 8);
      pointer(element, 'pointerup', 65, 50, 8);
      expect(action).toHaveBeenCalledExactlyOnceWith({ kind: 'range', value: 65 });
    });

  it.each([['level', '.lvl-track'], ['gradient', '.gs-track']] as const)(
    'does not resend the decoded Float32 step on %s and preserves a drag across a new report', (kind, selector) => {
      const { fixture, action, card } = setup(kind);
      const field: DeviceV2ManifestField = { id: 1, key: 'original', kind: 0, type: 3, access: 3,
        constraints: { minimum: 0, maximum: 30, step: 0.1, unit: '°C' } };
      const report = (sample: number, revision: number) => {
        const encoded = encodeCommandBody(field, sample);
        const page = decodeStatePageBody(Uint8Array.of(0xa5, 0, revision, 1, 0, 2, 1, 3, 1, 4, ...encoded), [field]);
        const value = page.values[field.key].value;
        expect(value).toBe(Math.fround(sample));
        const next: PanelCard = { ...card, value, controlAvailable: true,
          widget: { ...card.widget, options: { orientation: 'horizontal' } },
          field: { ...card.field, ...field.constraints, value, manifestType: field.type,
            manifestKind: field.kind, valueType: 'number' } };
        fixture.componentRef.setInput('card', next);
        fixture.detectChanges();
        return next;
      };
      const original = report(23.7, 1);
      const track = target(fixture.nativeElement.querySelector(selector));
      track.getBoundingClientRect = () => new DOMRect(0, 0, 300, 100);
      pointer(track, 'pointerdown', 237); pointer(track, 'pointerup', 237);
      expect(action).not.toHaveBeenCalled();
      expect(track.getAttribute('aria-valuenow')).toBe('23.7');
      expect(original.field.value).toBe(Math.fround(23.7));

      pointer(track, 'pointerdown', 237, 50, 8); pointer(track, 'pointermove', 242, 50, 8);
      report(23.9, 2);
      expect(track.getAttribute('aria-valuenow')).toBe('24.2');
      expect(action).not.toHaveBeenCalled();
      pointer(track, 'pointerup', 242, 50, 8);
      expect(action).toHaveBeenCalledExactlyOnceWith({ kind: 'range', value: 24.2 });
    });

  it('keeps the live slider gesture across a report and a label change on the same binding', () => {
    const { fixture, action, card } = setup('gradient');
    const element = target(fixture.nativeElement.querySelector('.gs-track'));
    pointer(element, 'pointerdown', 80);
    fixture.componentRef.setInput('card', { ...card, value: 45, widget: { ...card.widget, title: '新标题' } });
    fixture.detectChanges();
    pointer(element, 'pointerup', 80);
    expect(action).toHaveBeenCalledExactlyOnceWith({ kind: 'range', value: 80 });
  });

  it.each([
    ['gradient', 'tap', 75, 40], ['level', 'return', 75, 40],
    ['gradient', 'cancel', 75, 40], ['level', 'held', 75, 40],
    ['gradient', 'confirmed', 75, 75], ['level', 'corrected', 74, 74],
    ['gradient', 'rebound', 40, 40], ['level', 'revoked', 40, 40],
  ] as const)('keeps the original preview deadline on same-position retouch: %s %s', (kind, end, before, after) => {
    vi.useFakeTimers();
    const { fixture, action, card } = setup(kind);
    const track = target(fixture.nativeElement.querySelector(kind === 'gradient' ? '.gs-track' : '.lvl-track'));
    const component = fixture.componentInstance as GradientWidgetComponent | LevelWidgetComponent;
    const update = (change: Partial<PanelCard>) => {
      fixture.componentRef.setInput('card', { ...card, ...change });
      fixture.detectChanges();
    };
    pointer(track, 'pointerdown', 75, 25); pointer(track, 'pointerup', 75, 25);
    vi.advanceTimersByTime(1000);
    expect(component.value).toBe(75);
    pointer(track, 'pointerdown', 75, 25, 8);
    if (end === 'return') {
      pointer(track, 'pointermove', 65, 35, 8);
      expect(component.value).toBe(65);
      pointer(track, 'pointermove', 75, 25, 8);
    } else if (end === 'cancel') pointer(track, 'pointercancel', 75, 25, 8);
    else if (end === 'confirmed' || end === 'corrected') update({ value: before });
    else if (end === 'rebound') update({ controlScope: 'device-b' });
    else if (end === 'revoked') update({ controlAvailable: false });
    if (end !== 'held') pointer(track, 'pointerup', 75, 25, 8);
    fixture.detectChanges();
    expect(track.getAttribute('aria-valuenow')).toBe(String(before));
    vi.advanceTimersByTime(499);
    expect(component.value).toBe(before);
    vi.advanceTimersByTime(1);
    if (end === 'held') pointer(track, 'pointerup', 75, 25, 8);
    expect(component.value).toBe(after);
    expect(component.local()).toBeNull();
    expect(action).toHaveBeenCalledExactlyOnceWith({ kind: 'range', value: 75 });
  });

  it.each(['release', 'cancel', 'report-cancel'] as const)(
    'keeps the second drag independent of the previous preview on %s', end => {
      vi.useFakeTimers();
      const { fixture, action, card } = setup('gradient');
      const component = fixture.componentInstance as GradientWidgetComponent;
      const track = target(fixture.nativeElement.querySelector('.gs-track'));
      pointer(track, 'pointerdown', 75); pointer(track, 'pointerup', 75);
      vi.advanceTimersByTime(1000);
      pointer(track, 'pointerdown', 60, 50, 8);
      if (end === 'report-cancel') {
        fixture.componentRef.setInput('card', { ...card, value: 74 });
        fixture.detectChanges();
      } else vi.advanceTimersByTime(500);
      expect(component.value).toBe(60);
      if (end !== 'release') pointer(track, 'pointercancel', 60, 50, 8);
      pointer(track, 'pointerup', 60, 50, 8);
      expect(action.mock.calls.map(([act]) => act.value)).toEqual(end === 'release' ? [75, 60] : [75]);
      expect(component.value).toBe(end === 'release' ? 60 : end === 'report-cancel' ? 74 : 40);
      vi.advanceTimersByTime(1500);
      expect(component.value).toBe(end === 'report-cancel' ? 74 : 40);
    });

  it.each([['gradient', '.gs-track'], ['level', '.lvl-track']] as const)(
    'retires the %s drag if capture fails or is lost, without swallowing the next drag', (kind, selector) => {
      const { fixture, action } = setup(kind);
      const track = target(fixture.nativeElement.querySelector(selector));
      vi.mocked(track.setPointerCapture).mockImplementationOnce(() => { throw new Error('cancelled'); });
      pointer(track, 'pointerdown', 80, 20);
      pointer(track, 'pointerup', 80, 20);
      pointer(track, 'pointerdown', 80, 20, 8);
      pointer(track, 'lostpointercapture', 80, 20, 8);
      pointer(track, 'pointerup', 80, 20, 8);
      expect(action).not.toHaveBeenCalled();
      expect((fixture.componentInstance as GradientWidgetComponent).local()).toBeNull();
      pointer(track, 'pointerdown', 65, 35, 9);
      pointer(track, 'pointerup', 65, 35, 9);
      expect(action).toHaveBeenCalledExactlyOnceWith({ kind: 'range', value: 65 });
    });

  it('retains submitted feedback while pending but clears the preview if control is lost', () => {
    const { fixture, action, card } = setup('gradient');
    const component = fixture.componentInstance as GradientWidgetComponent;
    const element = target(fixture.nativeElement.querySelector('.gs-track'));
    pointer(element, 'pointerdown', 80);
    pointer(element, 'pointerup', 80);
    fixture.componentRef.setInput('card', { ...card, disabled: true, controlAvailable: true });
    fixture.detectChanges();
    expect(component.value).toBe(80);
    fixture.componentRef.setInput('card', { ...card, disabled: true, controlAvailable: false });
    fixture.detectChanges();
    expect(component.value).toBe(40);
    expect(action).toHaveBeenCalledExactlyOnceWith({ kind: 'range', value: 80 });
  });

  it('drops late dial moves and release after a scope change', () => {
    const { fixture, action, card } = setup('dial');
    const element = target(fixture.nativeElement.querySelector('.dl-svg'));
    pointer(element, 'pointerdown', 50, 0);
    fixture.componentRef.setInput('card', { ...card, controlScope: 'other-device' });
    fixture.detectChanges();
    pointer(element, 'pointermove', 100, 50);
    pointer(element, 'pointerup', 100, 50);
    expect((fixture.componentInstance as DialWidgetComponent).value).toBe(40);
    expect(action).not.toHaveBeenCalled();
  });

  it('stops dial auto-repeat and ignores the old release after rebinding', () => {
    vi.useFakeTimers();
    const { fixture, action, card } = setup('dial');
    const component = fixture.componentInstance as DialWidgetComponent;
    const element = target(fixture.nativeElement.querySelector('button[aria-label="升高"]'));
    pointer(element, 'pointerdown');
    vi.advanceTimersByTime(450);
    expect(component.value).toBe(42);
    fixture.componentRef.setInput('card', { ...card, controlScope: 'other-device' });
    fixture.detectChanges();
    vi.advanceTimersByTime(1000);
    pointer(element, 'pointerup');
    expect(component.value).toBe(40);
    expect(action).not.toHaveBeenCalled();
  });

  it('does not cancel another active range pointer', () => {
    const { fixture, action } = setup('gradient');
    const element = target(fixture.nativeElement.querySelector('.gs-track'));
    pointer(element, 'pointerdown');
    pointer(element, 'pointermove', 80);
    pointer(element, 'pointercancel', 80, 50, 99);
    expect(action).not.toHaveBeenCalled();
    pointer(element, 'pointerup', 80);
    expect(action).toHaveBeenCalledExactlyOnceWith({ kind: 'range', value: 80 });
  });

  it.each(['stepper', 'dial'] as const)('steps %s once for the owner or a non-pointer click', kind => {
    vi.useFakeTimers();
    const { fixture, action, card } = setup(kind);
    const plus = target(fixture.nativeElement.querySelector('button[aria-label="增加"],button[aria-label="升高"]'));
    const minus: HTMLButtonElement = fixture.nativeElement.querySelector('button[aria-label="减少"],button[aria-label="降低"]');
    pointer(plus, 'pointerdown');
    pointer(plus, 'pointerdown', 20, 50, 8);
    for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) pointer(plus, type, 20, 50, 8);
    minus.click();
    expect(action).not.toHaveBeenCalled();
    vi.advanceTimersByTime(410);
    pointer(plus, 'pointerup');
    pointer(plus, 'lostpointercapture');
    plus.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
    plus.dispatchEvent(Object.assign(new MouseEvent('click', { bubbles: true }), { pointerType: 'touch' }));
    expect(action).toHaveBeenCalledExactlyOnceWith({ kind: 'range', value: 42 });
    minus.click();
    expect(action).toHaveBeenNthCalledWith(2, { kind: 'range', value: 41 });
    plus.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 0 }));
    expect(action).toHaveBeenNthCalledWith(3, { kind: 'range', value: 42 });
    for (const blocked of [{ disabled: true }, { controlAvailable: false }]) {
      fixture.componentRef.setInput('card', { ...card, ...blocked });
      fixture.detectChanges();
      const current = target(fixture.nativeElement.querySelector('button[aria-label="增加"],button[aria-label="升高"]'));
      expect(current.hasAttribute('disabled')).toBe(true);
      for (const button of new Set([plus, current])) {
        button.dispatchEvent(new KeyboardEvent('keyup', { key: ' ', code: 'Space', bubbles: true }));
        button.dispatchEvent(new MouseEvent('click', { detail: 0 }));
        pointer(button, 'pointerdown');
        pointer(button, 'pointerup');
      }
      expect(action).toHaveBeenCalledTimes(3);
    }
    expect(action).toHaveBeenCalledTimes(3);
  });

  it('drops an old dial turn before a fresh button repeat and cancels a lost repeat', () => {
    vi.useFakeTimers();
    const { fixture, action, card } = setup('dial');
    const arc = target(fixture.nativeElement.querySelector('.dl-svg'));
    const oldPlus = target(fixture.nativeElement.querySelector('button[aria-label="升高"]'));
    pointer(arc, 'pointerdown', 20);
    fixture.componentRef.setInput('card', { ...card, controlScope: 'other' });
    fixture.detectChanges();
    expect(fixture.nativeElement.contains(oldPlus)).toBe(false);
    pointer(oldPlus, 'pointerdown', 20, 50, 9);
    expect((fixture.componentInstance as DialWidgetComponent).value).toBe(40);
    pointer(oldPlus, 'pointerup', 20, 50, 9);
    expect(action).not.toHaveBeenCalled();
    const plus = target(fixture.nativeElement.querySelector('button[aria-label="升高"]'));
    expect(plus).not.toBe(oldPlus);
    pointer(plus, 'pointerdown', 20, 50, 8);
    pointer(arc, 'pointermove', 95);
    pointer(arc, 'pointerup', 95);
    expect(action).not.toHaveBeenCalled();
    expect((fixture.componentInstance as DialWidgetComponent).value).toBe(41);
    pointer(plus, 'lostpointercapture', 20, 50, 8);
    vi.advanceTimersByTime(1000);
    pointer(plus, 'pointerup', 20, 50, 8);
    expect(action).not.toHaveBeenCalled();
    expect((fixture.componentInstance as DialWidgetComponent).value).toBe(40);
  });

  it.each(['lost', 'offline', 'disabled', 'rebound'] as const)('retires a %s slide before the next gesture', reason => {
    const { fixture, action, card } = setup('slide');
    const knob = target(fixture.nativeElement.querySelector('.slide-knob'));
    knob.parentElement!.style.paddingLeft = '4px';
    Object.defineProperty(knob.parentElement, 'clientWidth', { value: 200 });
    Object.defineProperty(knob, 'offsetWidth', { value: 48 });
    const component = fixture.componentInstance as SlideWidgetComponent;
    pointer(knob, 'pointerdown', 20);
    pointer(knob, 'pointermove', 190);
    pointer(knob, 'lostpointercapture', 190, 50, 8);
    expect(component.position()).toBe(1);
    if (reason === 'lost') pointer(knob, 'lostpointercapture');
    else {
      fixture.componentRef.setInput('card', { ...card, disabled: reason === 'disabled',
        controlAvailable: reason !== 'offline', controlScope: reason === 'rebound' ? 'other' : undefined });
      fixture.detectChanges();
      fixture.componentRef.setInput('card', card);
      fixture.detectChanges();
    }
    expect(component.position()).toBeNull();
    pointer(knob, 'pointerdown', 20, 50, 8);
    pointer(knob, 'pointermove', 190, 50, 8);
    pointer(knob, 'pointerup', 190);
    expect(action).not.toHaveBeenCalled();
    pointer(knob, 'pointerup', 190, 50, 8);
    expect(action).toHaveBeenCalledExactlyOnceWith({ kind: 'toggle', value: true });
  });

  it.each(['stepper', 'dial'] as const)('cancels %s repeat without submission, late ticks or lost ownership', kind => {
    vi.useFakeTimers();
    const { fixture, action } = setup(kind);
    const element = target(fixture.nativeElement.querySelector('button[aria-label="增加"],button[aria-label="升高"]'));
    pointer(element, 'pointerdown');
    vi.advanceTimersByTime(450);
    pointer(element, 'pointercancel');
    pointer(element, 'pointerup');
    expect(action).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1000);
    expect((fixture.componentInstance as StepperWidgetComponent).value).toBe(40);
    pointer(element, 'pointerdown', 20, 50, 8);
    pointer(element, 'pointercancel', 20, 50, 99);
    pointer(element, 'pointerup', 20, 50, 8);
    expect(action).toHaveBeenCalledExactlyOnceWith({ kind: 'range', value: 41 });
  });

  it.each(['hold', 'dpad'] as const)('still safely releases an already pressed %s on scroll cancellation', kind => {
    const { fixture, action } = setup(kind);
    const element = target(fixture.nativeElement.querySelector(kind === 'hold' ? '.hw' : '.dp-key.up'));
    pointer(element, 'pointerdown');
    pointer(element, 'pointercancel');
    pointer(element, 'lostpointercapture');
    pointer(element, 'pointerup');
    expect(action.mock.calls).toEqual(kind === 'hold'
      ? [[expect.objectContaining({ kind: 'toggle', value: true, hold: expect.objectContaining({ phase: 'press' }) })],
        [expect.objectContaining({ kind: 'toggle', value: false, hold: expect.objectContaining({ phase: 'release' }) })]]
      : [[{ kind: 'select', value: '前进' }], [{ kind: 'select', value: '停止' }]]);
  });

  it('only stops a momentary direction for the owning pointer, including while its press is pending', () => {
    const { fixture, action, card } = setup('dpad');
    const up = target(fixture.nativeElement.querySelector('.dp-key.up'));
    pointer(up, 'pointerdown');
    pointer(up, 'pointerdown', 20, 50, 8);
    fixture.componentRef.setInput('card', { ...card, disabled: true, controlAvailable: true });
    fixture.detectChanges();
    for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) pointer(up, type, 20, 50, 8);
    expect(action).toHaveBeenCalledExactlyOnceWith({ kind: 'select', value: '前进' });
    pointer(up, 'lostpointercapture');
    pointer(up, 'pointerup');
    fixture.destroy();
    expect(action).toHaveBeenCalledTimes(2);
    expect(action).toHaveBeenLastCalledWith({ kind: 'select', value: '停止' });
  });

  it.each(['offline', 'device'] as const)('never sends a stale direction after %s', reason => {
    const { fixture, action, card } = setup('dpad');
    const up = target(fixture.nativeElement.querySelector('.dp-key.up'));
    pointer(up, 'pointerdown');
    fixture.componentRef.setInput('card', { ...card, controlAvailable: reason !== 'offline',
      controlScope: reason === 'device' ? 'other' : undefined });
    fixture.detectChanges();
    if (reason === 'offline') {
      pointer(up, 'pointerdown', 20, 50, 8);
      fixture.nativeElement.querySelector('.dp-key.center').click();
      fixture.componentRef.setInput('card', card);
      fixture.detectChanges();
    }
    pointer(up, 'pointerup');
    expect(action).toHaveBeenCalledExactlyOnceWith({ kind: 'select', value: '前进' });
    pointer(up, 'pointerdown', 20, 50, 9);
    fixture.destroy();
    expect(action).toHaveBeenCalledTimes(3);
    expect(action).toHaveBeenLastCalledWith({ kind: 'select', value: '停止' });
  });

  it('preserves an action-stepper draft when the next press becomes a scroll', () => {
    const { fixture, action, card } = setup('stepper');
    fixture.componentRef.setInput('card', { ...card, field: { ...card.field, role: 'action' } });
    fixture.detectChanges();
    const element = target(fixture.nativeElement.querySelector('button[aria-label="增加"]'));
    pointer(element, 'pointerdown');
    pointer(element, 'pointerup');
    expect((fixture.componentInstance as StepperWidgetComponent).value).toBe(41);
    expect(action).not.toHaveBeenCalled();
    pointer(element, 'pointerdown', 20, 50, 8);
    pointer(element, 'pointercancel', 20, 50, 8);
    expect((fixture.componentInstance as StepperWidgetComponent).value).toBe(41);
    expect(action).not.toHaveBeenCalled();
    fixture.nativeElement.querySelector('.ns-go').click();
    expect(action).toHaveBeenCalledExactlyOnceWith({ kind: 'range', value: 41 });
  });

  it.each([['gradient', '.gs-track'], ['dial', '.dl-svg']] as const)(
    'preserves earlier local %s confirmation while discarding only the cancelled gesture', (kind, selector) => {
      const { fixture, action, card, original } = setup(kind);
      const element = target(fixture.nativeElement.querySelector(selector));
      pointer(element, 'pointerdown', 50, 0);
      pointer(element, 'pointerup', 50, 0);
      const component = fixture.componentInstance as DialWidgetComponent;
      const previous = component.local();
      expect(previous).not.toBeNull();
      expect(action).toHaveBeenCalledTimes(1);
      action.mockClear();
      pointer(element, 'pointerdown', 20, 80, 8);
      pointer(element, 'pointermove', 190, 20, 8);
      pointer(element, 'pointercancel', 190, 20, 8);
      expect(component.local()).toBe(previous);
      expect(action).not.toHaveBeenCalled();
      expect(card).toEqual(original);
    });
});
