import { TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { PageWidgetComponent } from '../panel/page-widget';
import { SlideWidgetComponent } from './slide/slide-widget';
import { TileWidgetComponent } from './tile/tile-widget';
import { ToggleWidgetComponent } from './toggle/toggle-widget';
import type { PanelCard } from './widget-kit';

describe('QA5 confirmation ownership', () => {
  function card(variant: 'tile' | 'toggle' | 'slide' = 'tile'): PanelCard {
    return {
      widget: { widgetId: 'original-switch', endpointKey: 'power', type: 'switch', variant,
        title: '电源', grid: { x: 0, y: 0, width: 4, height: 2 }, options: { confirm: true } },
      field: { id: 1, key: 'power', role: 'property', valueType: 'boolean', readable: true, writable: true, notifies: true },
      value: false, display: 'false', draft: '', error: '', disabled: false,
    };
  }
  beforeEach(async () => {
    vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: true })));
    await TestBed.configureTestingModule({ imports: [TileWidgetComponent, ToggleWidgetComponent, SlideWidgetComponent, PageWidgetComponent] }).compileComponents();
    vi.useFakeTimers();
  });
  afterEach(() => { TestBed.resetTestingModule(); vi.useRealTimers(); vi.unstubAllGlobals(); });

  function create(variant: 'tile' | 'toggle' = 'tile') {
    const fixture = TestBed.createComponent<TileWidgetComponent | ToggleWidgetComponent>(variant === 'tile' ? TileWidgetComponent : ToggleWidgetComponent);
    let model = card(variant);
    fixture.componentRef.setInput('card', model); fixture.detectChanges();
    const action = vi.fn(); fixture.componentInstance.act.subscribe(action);
    return { fixture, action, get model() { return model; },
      update(next: PanelCard) { model = next; fixture.componentRef.setInput('card', model); fixture.detectChanges(); },
      click() { (variant === 'tile' ? fixture.nativeElement : fixture.nativeElement.querySelector('button.sw')).click(); fixture.detectChanges(); },
    };
  }

  it.each(['Enter', ' '])('requires two distinct tile activations for %j', key => {
    const t = create();
    const press = (repeat: boolean) => t.fixture.nativeElement.dispatchEvent(
      new KeyboardEvent('keydown', { key, repeat, cancelable: true, bubbles: true }));
    press(false); press(true);
    expect(t.fixture.componentInstance.armed()).toBe(true);
    expect(t.action).not.toHaveBeenCalled();
    t.fixture.nativeElement.dispatchEvent(new KeyboardEvent('keyup', { key }));
    press(false);
    expect(t.action).toHaveBeenCalledExactlyOnceWith({ kind: 'toggle', value: true });
  });

  it('keeps native button activation but prevents Enter auto-repeat from confirming a toggle', () => {
    const t = create('toggle');
    const button = t.fixture.nativeElement.querySelector('button.sw') as HTMLButtonElement;
    const press = (repeat: boolean) => {
      // The DOM test host does not synthesize the browser default click.
      if (button.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', repeat, cancelable: true }))) button.click();
    };
    press(false); press(true);
    expect(t.action).not.toHaveBeenCalled();
    expect(button.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', cancelable: true }))).toBe(true);
    press(false);
    expect(t.action).toHaveBeenCalledExactlyOnceWith({ kind: 'toggle', value: true });
  });

  it.each(['scope', 'field', 'disabled', 'offline', 'unavailable', 'state', 'confirm'] as const)(
    'retires the old toggle Space activation across %s', change => {
      const t = create('toggle');
      const button = (): HTMLButtonElement => t.fixture.nativeElement.querySelector('button.sw');
      const input = { ...t.model, controlScope: 'roomA', controlAvailable: true,
        widget: { ...t.model.widget, options: { confirm: change === 'confirm' } } };
      t.update(input);
      const old = button();
      old.focus();
      old.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', code: 'Space', bubbles: true }));
      if (change === 'scope') t.update({ ...input, controlScope: 'roomB' });
      else if (change === 'field') t.update({ ...input, widget: { ...input.widget, endpointKey: 'light' },
        field: { ...input.field, id: 2, key: 'light' } });
      else if (change === 'state') t.update({ ...input, value: true, display: 'true' });
      else if (change === 'confirm') t.update({ ...input, widget: { ...input.widget, options: { confirm: false } } });
      else {
        t.update({ ...input, disabled: change !== 'unavailable', controlAvailable: change === 'disabled' });
        t.update(input);
      }
      old.dispatchEvent(new KeyboardEvent('keyup', { key: ' ', code: 'Space', bubbles: true }));
      // jsdom does not synthesize the native Space click.
      old.dispatchEvent(new MouseEvent('click', { detail: 0, bubbles: true }));
      expect(t.action).not.toHaveBeenCalled();
      expect(button()).not.toBe(old);
      expect(t.fixture.componentInstance.armed()).toBe(false);
      t.click();
      expect(t.action).toHaveBeenCalledExactlyOnceWith({ kind: 'toggle', value: change !== 'state' });
    });

  it('keeps toggle focus across a same-state rename during Space and an idle State change after release', () => {
    const t = create('toggle');
    t.update({ ...t.model, widget: { ...t.model.widget, options: { confirm: false } } });
    const button = t.fixture.nativeElement.querySelector('button.sw') as HTMLButtonElement;
    button.focus();
    const press = (type: string) => button.dispatchEvent(new KeyboardEvent(type,
      { key: ' ', code: 'Space', bubbles: true, cancelable: true }));
    expect(press('keydown')).toBe(true);
    t.update({ ...t.model, widget: { ...t.model.widget, title: '新标题' } });
    expect(button.ownerDocument.activeElement).toBe(button);
    expect(press('keyup')).toBe(true);
    button.click();
    expect(t.action).toHaveBeenCalledExactlyOnceWith({ kind: 'toggle', value: true });
    t.update({ ...t.model, value: true, display: 'true' });
    expect(t.fixture.nativeElement.querySelector('button.sw')).toBe(button);
    expect(button.ownerDocument.activeElement).toBe(button);
    button.click();
    expect(t.action).toHaveBeenNthCalledWith(2, { kind: 'toggle', value: false });
  });

  it('executes the slide keyboard shortcut only once per key press', () => {
    const fixture = TestBed.createComponent(SlideWidgetComponent), action = vi.fn();
    fixture.componentRef.setInput('card', card('slide')); fixture.detectChanges();
    fixture.componentInstance.act.subscribe(action);
    const knob = fixture.nativeElement.querySelector('.slide-knob') as HTMLElement;
    for (const repeat of [false, true]) knob.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', repeat }));
    expect(action).toHaveBeenCalledExactlyOnceWith({ kind: 'toggle', value: true });
  });

  it.each(['tile', 'toggle'] as const)('requires fresh %s confirmation when a new State reverses the intended operation', variant => {
    const t = create(variant), original = structuredClone(t.model);
    t.click(); expect(t.fixture.componentInstance.armed()).toBe(true); expect(t.action).not.toHaveBeenCalled();
    t.update({ ...t.model, value: true, display: 'true' });
    expect(t.fixture.componentInstance.armed()).toBe(false); expect(t.action).not.toHaveBeenCalled();
    t.click(); expect(t.fixture.componentInstance.armed()).toBe(true); expect(t.action).not.toHaveBeenCalled();
    t.click(); expect(t.action.mock.calls).toEqual([[{ kind: 'toggle', value: false }]]);
    expect(t.fixture.componentInstance.card.value).toBe(true); expect(original.value).toBe(false);
  });

  it.each(['tile', 'toggle'] as const)('does not reuse %s confirmation after an observed disabled interval', variant => {
    const t = create(variant); t.click();
    t.update({ ...t.model, disabled: true });
    expect(t.fixture.componentInstance.armed()).toBe(false);
    t.click(); expect(t.action).not.toHaveBeenCalled();
    t.update({ ...t.model, disabled: false });
    t.click(); expect(t.action).not.toHaveBeenCalled();
    t.click(); expect(t.action.mock.calls).toEqual([[{ kind: 'toggle', value: true }]]);
  });

  it.each(['tile', 'toggle'] as const)('requires two fresh %s taps when only the control scope changes', variant => {
    const t = create(variant);
    t.update({ ...t.model, controlScope: 'device-a' });
    t.click();
    expect(t.fixture.componentInstance.armed()).toBe(true);
    t.update({ ...t.model, controlScope: 'device-b' });
    expect(t.fixture.componentInstance.armed()).toBe(false);
    t.click();
    expect(t.action).not.toHaveBeenCalled();
    t.click();
    expect(t.action).toHaveBeenCalledExactlyOnceWith({ kind: 'toggle', value: true });
  });

  it('does not arm or carry confirmation through a loss of control availability', () => {
    const t = create();
    t.click();
    t.update({ ...t.model, controlAvailable: false });
    t.click();
    expect(t.fixture.componentInstance.armed()).toBe(false);
    t.update({ ...t.model, controlAvailable: true });
    t.click();
    expect(t.action).not.toHaveBeenCalled();
    t.click();
    expect(t.action).toHaveBeenCalledExactlyOnceWith({ kind: 'toggle', value: true });
  });

  it.each(['widget', 'endpoint', 'field-id'] as const)('invalidates only the old %s confirmation on rebinding', binding => {
    const t = create(); t.click();
    const model = t.model;
    t.update(binding === 'widget' ? { ...model, widget: { ...model.widget, widgetId: 'new-widget' } }
      : binding === 'endpoint' ? { ...model, widget: { ...model.widget, endpointKey: 'relay' }, field: { ...model.field, key: 'relay' } }
      : { ...model, field: { ...model.field, id: 2 } });
    expect(t.fixture.componentInstance.armed()).toBe(false); expect(t.action).not.toHaveBeenCalled();
    t.click(); expect(t.action).not.toHaveBeenCalled();
    t.click(); expect(t.action.mock.calls).toEqual([[{ kind: 'toggle', value: true }]]);
  });

  it('does not resurrect confirmation when the confirm setting is removed then restored', () => {
    const t = create(); t.click();
    t.update({ ...t.model, widget: { ...t.model.widget, options: { confirm: false } } });
    expect(t.fixture.componentInstance.armed()).toBe(false);
    t.update({ ...t.model, widget: { ...t.model.widget, options: { confirm: true } } });
    t.click(); expect(t.action).not.toHaveBeenCalled();
  });

  it.each(['tile', 'toggle'] as const)('preserves %s confirmation and its original deadline across cosmetic same-state refresh', variant => {
    const t = create(variant); t.click(); vi.advanceTimersByTime(2000);
    t.update({ ...t.model, display: '关闭', widget: { ...t.model.widget, title: '新昵称' } });
    expect(t.fixture.componentInstance.armed()).toBe(true);
    t.click(); expect(t.action.mock.calls).toEqual([[{ kind: 'toggle', value: true }]]);
    t.click(); expect(t.fixture.componentInstance.armed()).toBe(true);
    vi.advanceTimersByTime(2000);
    t.update({ ...t.model }); vi.advanceTimersByTime(1000);
    expect(t.fixture.componentInstance.armed()).toBe(false);
    expect(t.action).toHaveBeenCalledTimes(1);
  });

  it('expires without emitting and requires a new first click after the original three-second window', () => {
    const t = create(); t.click(); vi.advanceTimersByTime(3000);
    expect(t.fixture.componentInstance.armed()).toBe(false); expect(t.action).not.toHaveBeenCalled();
    t.click(); expect(t.action).not.toHaveBeenCalled(); t.fixture.destroy();
    vi.advanceTimersByTime(3000); expect(t.action).not.toHaveBeenCalled();
  });

  it.each([['tile', 3000], ['toggle', 3001]] as const)(
    'requires a fresh %s confirmation at %i ms even when the timer callback is delayed', (variant, elapsed) => {
      const t = create(variant);
      let now = 100;
      const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
      const timers = vi.spyOn(globalThis, 'setTimeout');
      try {
        t.click();
        const expireOld = timers.mock.calls.find(([, delay]) => delay === 3000)?.[0];
        if (typeof expireOld !== 'function') throw new Error('Missing confirmation timer');
        // Advance the monotonic clock only. Keep the timer queue paused.
        now += 2000;
        t.update({ ...t.model, widget: { ...t.model.widget, title: '新昵称' } });
        now = 100 + elapsed;
        expect(t.fixture.componentInstance.armed()).toBe(true);
        t.click();
        expect(t.action).not.toHaveBeenCalled();
        expect(t.fixture.componentInstance.armed()).toBe(true);
        expireOld();
        expect(t.fixture.componentInstance.armed()).toBe(true);
        now += 2999;
        t.click();
        expect(t.action).toHaveBeenCalledExactlyOnceWith({ kind: 'toggle', value: true });
      } finally {
        timers.mockRestore();
        clock.mockRestore();
      }
    });

  it('keeps the slide completed-gesture confirmation path explicit rather than requiring two extra clicks', () => {
    const fixture = TestBed.createComponent(SlideWidgetComponent), action = vi.fn(), model = card('slide');
    fixture.componentRef.setInput('card', model); fixture.detectChanges(); fixture.componentInstance.act.subscribe(action);
    fixture.componentInstance.toggle(true, true);
    expect(action.mock.calls).toEqual([[{ kind: 'toggle', value: true }]]);
    expect(fixture.componentInstance.armed()).toBe(false); expect(model.value).toBe(false);
  });

  it('keeps the shared preview inert while State and disabled inputs change', () => {
    const fixture = TestBed.createComponent(PageWidgetComponent), action = vi.fn();
    fixture.componentRef.setInput('card', card()); fixture.detectChanges(); fixture.componentInstance.action.subscribe(action);
    const child = fixture.debugElement.query(By.directive(TileWidgetComponent)).componentInstance as TileWidgetComponent;
    child.toggle(); fixture.componentRef.setInput('card', { ...card(), value: true, disabled: true }); fixture.detectChanges();
    fixture.componentRef.setInput('card', { ...card(), value: true }); fixture.detectChanges(); child.toggle();
    expect(fixture.nativeElement.hasAttribute('inert')).toBe(true); expect(action).not.toHaveBeenCalled();
  });
});
