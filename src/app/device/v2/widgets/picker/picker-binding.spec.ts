import { TestBed } from '@angular/core/testing';
import { PageWidgetComponent } from '../../panel/page-widget';
import { PickerWidgetComponent } from './picker-widget';
import type { PanelCard } from '../widget-kit';

describe('picker control lifetime', () => {
  beforeEach(async () => {
    vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: true })));
    await TestBed.configureTestingModule({ imports: [PickerWidgetComponent, PageWidgetComponent] }).compileComponents();
  });
  afterEach(() => vi.unstubAllGlobals());

  function model(): PanelCard {
    return {
      widget: { widgetId: 'rgb', endpointKey: 'rgb', type: 'color', variant: 'picker',
        grid: { x: 0, y: 0, width: 4, height: 2 }, options: { mode: 'both', palette: '#FF0000,#00FF00' } },
      field: { id: 1, key: 'rgb', role: 'property', valueType: 'integer', readable: true, writable: true,
        notifies: true, minimum: 0, maximum: 0xffffff, step: 1 },
      value: 0xff0000, display: '', draft: '', error: '', disabled: false, controlScope: 'first',
    };
  }

  function pointer(el: HTMLElement, type: string, id = 7) {
    if (type === 'pointerdown') {
      el.setPointerCapture = vi.fn();
      el.getBoundingClientRect = () => new DOMRect(0, 0, 100, 100);
    }
    el.dispatchEvent(Object.assign(new Event(type), { pointerId: id, clientX: 100, clientY: 50 }));
  }

  function setup() {
    const fixture = TestBed.createComponent(PickerWidgetComponent);
    const card = model();
    const update = (next: PanelCard) => { fixture.componentRef.setInput('card', next); fixture.detectChanges(); };
    update(card);
    const component = fixture.componentInstance, act = vi.fn();
    component.act.subscribe(act);
    const wheel = (): HTMLElement => fixture.nativeElement.querySelector('.cw-box');
    const green = (): HTMLButtonElement => fixture.nativeElement.querySelectorAll('.swc')[1];
    return { card, update, act, component, wheel, green, pointer };
  }

  it('disables the embedded preview even where the WebView ignores inert', () => {
    const fixture = TestBed.createComponent(PageWidgetComponent);
    fixture.componentRef.setInput('card', model());
    fixture.detectChanges();
    const wheel: HTMLElement = fixture.nativeElement.querySelector('.cw-box');
    expect(fixture.nativeElement.hasAttribute('inert')).toBe(true);
    expect(wheel.tabIndex).toBe(-1);
    expect(wheel.getAttribute('aria-disabled')).toBe('true');
    expect(fixture.nativeElement.querySelector('.swc').disabled).toBe(true);
    pointer(wheel, 'pointerdown');
    expect(wheel.setPointerCapture).not.toHaveBeenCalled();
    expect(fixture.nativeElement.querySelector('.hd-v').textContent).toBe('#FF0000');
  });

  it('drops a pressed colour when the panel switches from preview to edit and back', () => {
    const fixture = TestBed.createComponent(PageWidgetComponent), action = vi.fn();
    fixture.componentInstance.action.subscribe(action);
    function mode(interactive: boolean) {
      fixture.componentRef.setInput('card', model());
      fixture.componentRef.setInput('interactive', interactive);
      fixture.detectChanges();
    }
    mode(true);
    const wheel: HTMLElement = fixture.nativeElement.querySelector('.cw-box');
    pointer(wheel, 'pointerdown');
    expect(wheel.setPointerCapture).toHaveBeenCalledOnce();
    mode(false);
    mode(true);
    pointer(wheel, 'pointerup');
    expect(action).not.toHaveBeenCalled();
    fixture.nativeElement.querySelectorAll('.swc')[1].click();
    expect(action).toHaveBeenCalledExactlyOnceWith({ kind: 'range', value: 0x00ff00 });
  });

  it.each(['device', 'field', 'offline', 'pending', 'permission', 'wheel-removed'] as const)(
    'retires the old hue drag after %s even if the same widget is reused', reason => {
      const t = setup(), first = t.wheel();
      t.pointer(first, 'pointerdown');
      expect(t.component.local()).not.toBeNull();
      if (reason === 'device') t.update({ ...t.card, controlScope: 'second' });
      else if (reason === 'field') t.update({ ...t.card, field: { ...t.card.field, id: 2 } });
      else {
        if (reason === 'offline') t.update({ ...t.card, controlAvailable: false });
        if (reason === 'pending') t.update({ ...t.card, disabled: true });
        if (reason === 'permission') t.update({ ...t.card, field: { ...t.card.field, writable: false } });
        if (reason === 'wheel-removed') t.update({ ...t.card, widget: { ...t.card.widget, options: { mode: 'swatches' } } });
        t.update({ ...t.card });
      }
      t.pointer(first, 'pointerup');
      expect(t.act).not.toHaveBeenCalled();
      expect(t.component.local()).toBeNull();
      const next = t.wheel();
      t.pointer(next, 'pointerdown', 8);
      t.pointer(next, 'pointerup', 8);
      expect(t.act).toHaveBeenCalledOnce();
    });

  it('does not deliver an old swatch click to the next device', () => {
    const t = setup(), old = t.green();
    old.dispatchEvent(new Event('pointerdown'));
    t.update({ ...t.card, controlScope: 'second' });
    old.click();
    expect(t.act).not.toHaveBeenCalled();
    t.green().click();
    expect(t.act).toHaveBeenCalledExactlyOnceWith({ kind: 'range', value: 0x00ff00 });
  });

  it.each(['swatch', 'unchanged', 'keyboard'] as const)('retires a wheel drag when superseded by %s', source => {
    const t = setup(), wheel = t.wheel();
    t.pointer(wheel, 'pointerdown');
    expect(t.component.local()).not.toBeNull();
    if (source === 'keyboard') wheel.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight' }));
    else if (source === 'unchanged') t.green().parentElement!.querySelector<HTMLButtonElement>('.swc')!.click();
    else t.green().click();
    expect(t.component.local()).toBeNull();
    if (source === 'swatch') expect(t.act).toHaveBeenCalledExactlyOnceWith({ kind: 'range', value: 0x00ff00 });
    const expected = source === 'unchanged' ? 0 : 1;
    expect(t.act).toHaveBeenCalledTimes(expected);
    t.pointer(wheel, 'pointermove');
    t.pointer(wheel, 'pointerup');
    expect(t.act).toHaveBeenCalledTimes(expected);
    t.pointer(wheel, 'pointerdown', 8);
    t.pointer(wheel, 'pointerup', 8);
    expect(t.act).toHaveBeenCalledTimes(expected + 1);
  });

  it('keeps the reported colour visible offline and disables every input path', () => {
    const t = setup();
    t.update({ ...t.card, controlAvailable: false });
    t.green().click();
    t.wheel().dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight' }));
    t.pointer(t.wheel(), 'pointerdown');
    t.pointer(t.wheel(), 'pointerup');
    expect(t.act).not.toHaveBeenCalled();
    expect(t.component.hex).toBe('#FF0000');
    expect(t.wheel().tabIndex).toBe(-1);
    expect(t.green().disabled).toBe(true);
  });

  it('drops a lost capture and allows a new drag across an ordinary report', () => {
    const t = setup(), wheel = t.wheel();
    t.pointer(wheel, 'pointerdown');
    t.pointer(wheel, 'lostpointercapture');
    expect(t.component.local()).toBeNull();
    t.pointer(wheel, 'pointerup');
    expect(t.act).not.toHaveBeenCalled();
    t.pointer(wheel, 'pointerdown', 8);
    const preview = t.component.local();
    t.update({ ...t.card, value: 0x0000ff });
    expect(t.wheel()).toBe(wheel);
    expect(t.component.local()).toBe(preview);
    t.pointer(wheel, 'pointerup', 8);
    expect(t.act).toHaveBeenCalledExactlyOnceWith({ kind: 'range', value: preview });
  });
});
