import { TestBed } from '@angular/core/testing';
import { StepperWidgetComponent } from './stepper-widget';
import type { PanelCard } from '../widget-kit';

describe('QA5 stepper draft binding', () => {
  function create(role: 'action' | 'property' = 'action', rows = 2) {
    let model: PanelCard = {
      widget: { widgetId: 'stepper-original', endpointKey: 'value-a', type: 'slider', variant: 'stepper',
        title: '数值动作', grid: { x: 0, y: 0, width: 4, height: rows } },
      field: { id: 1, key: 'value-a', role, valueType: 'integer', readable: true, writable: true, notifies: true,
        minimum: 0, maximum: 100, step: 1 },
      value: 40, display: '40', draft: '', error: '', disabled: false,
    };
    const fixture = TestBed.createComponent(StepperWidgetComponent), action = vi.fn();
    fixture.componentRef.setInput('card', model); fixture.detectChanges(); fixture.componentInstance.act.subscribe(action);
    const component = fixture.componentInstance;
    const button = (label = '增加'): HTMLButtonElement => fixture.nativeElement.querySelector(`button[aria-label="${label}"]`);
    const held = new Map<number, HTMLButtonElement>();
    const pointer = (type: string, pointerId = 7) => {
      // Deliver a late release to the button on which this pointer started.
      const target = held.get(pointerId) ?? button();
      if (type === 'pointerdown') {
        target.setPointerCapture = vi.fn();
        held.set(pointerId, target);
      } else held.delete(pointerId);
      const event = new Event(type, { bubbles: true, cancelable: true });
      Object.defineProperties(event, { pointerId: { value: pointerId }, button: { value: 0 } });
      target.dispatchEvent(event); fixture.detectChanges();
    };
    return { fixture, component, action, get model() { return model; }, pointer, button,
      update(next: PanelCard) { model = next; fixture.componentRef.setInput('card', next); fixture.detectChanges(); },
      nudge() { pointer('pointerdown'); pointer('pointerup'); },
      send() { fixture.nativeElement.querySelector('button[aria-label="发送"]').click(); fixture.detectChanges(); },
    };
  }
  const rebound = (model: PanelCard): PanelCard => ({ ...model,
    widget: { ...model.widget, endpointKey: 'value-b' }, field: { ...model.field, key: 'value-b', id: 2 } });

  beforeEach(async () => {
    vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: true })));
    await TestBed.configureTestingModule({ imports: [StepperWidgetComponent] }).compileComponents();
    vi.useFakeTimers();
  });
  afterEach(() => { TestBed.resetTestingModule(); vi.useRealTimers(); vi.unstubAllGlobals(); });

  it.each([
    [1, '增加', 'scope', 41],
    [2, '减少', 'field', 39],
    [1, '减少', 'disabled', 39],
    [2, '增加', 'unavailable', 41],
  ] as const)('retires the %i-row %s Space target across %s', (rows, label, boundary, expected) => {
    const t = create('property', rows);
    const old = t.button(label);
    old.focus();
    old.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', code: 'Space', bubbles: true }));
    if (boundary === 'scope') t.update({ ...t.model, controlScope: 'next' });
    else if (boundary === 'field') t.update(rebound(t.model));
    else {
      const original = t.model;
      t.update({ ...original, disabled: boundary === 'disabled', controlAvailable: boundary !== 'unavailable' });
      expect(t.button(label).disabled).toBe(true);
      t.update(original);
    }
    old.dispatchEvent(new KeyboardEvent('keyup', { key: ' ', code: 'Space', bubbles: true }));
    // jsdom does not synthesize the native click on keyup. Replay its detail=0 tail.
    old.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 0 }));
    expect(t.action).not.toHaveBeenCalled();
    expect(t.button(label)).not.toBe(old);
    expect(old.ownerDocument.activeElement).not.toBe(old);
    t.button(label).click();
    expect(t.action).toHaveBeenCalledExactlyOnceWith({ kind: 'range', value: expected });
  });

  it('keeps the step button and focused Space activation across a same-binding report', () => {
    const t = create('property');
    const plus = t.button();
    plus.focus();
    plus.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', code: 'Space', bubbles: true }));
    t.update({ ...t.model, value: 55, widget: { ...t.model.widget, title: '新标题' } });
    expect(t.button()).toBe(plus);
    expect(plus.ownerDocument.activeElement).toBe(plus);
    plus.dispatchEvent(new KeyboardEvent('keyup', { key: ' ', code: 'Space', bubbles: true }));
    plus.click();
    expect(t.action).toHaveBeenCalledExactlyOnceWith({ kind: 'range', value: 56 });
  });

  it.each(['widget', 'endpoint', 'field-id'] as const)('does not send the old action draft after %s rebinding at the same reported value', binding => {
    const t = create(); t.nudge(); expect(t.component.value).toBe(41); expect(t.action).not.toHaveBeenCalled();
    t.update(binding === 'widget' ? { ...t.model, widget: { ...t.model.widget, widgetId: 'stepper-new' } }
      : binding === 'endpoint' ? rebound(t.model) : { ...t.model, field: { ...t.model.field, id: 2 } });
    expect(t.action).not.toHaveBeenCalled();
    t.send(); expect(t.action).toHaveBeenCalledExactlyOnceWith({ kind: 'range', value: 40 });
    expect(t.component.value).toBe(40);
    expect(t.model.value).toBe(40);
  });

  it('discards held property input on a new endpoint even with an equal reported value', () => {
    const t = create('property'); t.pointer('pointerdown'); t.update(rebound(t.model));
    vi.advanceTimersByTime(500); t.pointer('pointerup');
    expect(t.action).not.toHaveBeenCalled(); expect(t.component.value).toBe(40);
  });

  it('rejects the previous finger release after a new hold starts', () => {
    const t = create('property'); t.pointer('pointerdown', 7); t.pointer('pointercancel', 7);
    t.pointer('pointerdown', 8); t.pointer('pointerup', 7); expect(t.action).not.toHaveBeenCalled();
    t.pointer('pointerup', 8); expect(t.action).toHaveBeenCalledExactlyOnceWith({ kind: 'range', value: 41 });
  });

  it('does not reuse action drafts across loss of control or a new session', () => {
    const t = create(); t.nudge(); t.update({ ...t.model, controlScope: 'second' });
    expect(t.component.value).toBe(40); t.nudge();
    t.update({ ...t.model, controlAvailable: false }); t.send(); expect(t.action).not.toHaveBeenCalled();
    t.update({ ...t.model, controlAvailable: true }); t.send();
    expect(t.action).toHaveBeenCalledExactlyOnceWith({ kind: 'range', value: 40 });
  });

  it('prevents preview buttons from changing the displayed value', () => {
    const t = create(); t.fixture.componentRef.setInput('readOnly', true); t.fixture.detectChanges();
    t.nudge(); expect(t.component.value).toBe(40);
    expect(t.fixture.nativeElement.querySelectorAll('button:disabled')).toHaveLength(3);
  });

  it.each(['device', 'endpoint', 'offline', 'pending'] as const)('ignores a delayed send click after %s changes', change => {
    const t = create();
    const input: HTMLInputElement = t.fixture.nativeElement.querySelector('input');
    input.focus(); input.value = '68'; input.dispatchEvent(new Event('input')); t.fixture.detectChanges();
    const oldSend: HTMLButtonElement = t.fixture.nativeElement.querySelector('button.ns-go');
    const press = new Event('pointerdown', { bubbles: true, cancelable: true });
    oldSend.dispatchEvent(press);
    expect(press.defaultPrevented).toBe(true);
    if (change === 'device') t.update({ ...t.model, controlScope: 'another-device' });
    else if (change === 'endpoint') t.update(rebound(t.model));
    else {
      t.update({ ...t.model, disabled: true, controlAvailable: change === 'pending' });
      t.update({ ...t.model, disabled: false, controlAvailable: true });
    }
    oldSend.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(t.action).not.toHaveBeenCalled();
    expect(t.component.sent()).toBe(false);
    t.send();
    expect(t.action).toHaveBeenCalledExactlyOnceWith({ kind: 'range', value: 40 });
  });

  it('preserves an unsent draft across same-binding title and display refresh', () => {
    const t = create(); t.nudge();
    const send: HTMLButtonElement = t.fixture.nativeElement.querySelector('button.ns-go');
    t.update({ ...t.model, display: '四十', widget: { ...t.model.widget, title: '新标题' } });
    expect(t.fixture.nativeElement.querySelector('button.ns-go')).toBe(send);
    expect(t.component.value).toBe(41); expect(t.action).not.toHaveBeenCalled();
    t.send(); expect(t.action).toHaveBeenCalledExactlyOnceWith({ kind: 'range', value: 41 });
  });

  it.each([1, 2])('accepts a fresh assistive click and keyboard Enter after reconnect (%i rows)', rows => {
    const t = create('action', rows);
    t.update({ ...t.model, controlAvailable: false });
    t.update({ ...t.model, controlAvailable: true });
    const send: HTMLButtonElement = t.fixture.nativeElement.querySelector('button.ns-go');
    send.focus();
    send.dispatchEvent(new MouseEvent('click', { detail: 0, bubbles: true }));
    expect(t.action).toHaveBeenCalledExactlyOnceWith({ kind: 'range', value: 40 });
    const input: HTMLInputElement = t.fixture.nativeElement.querySelector('input');
    input.focus(); input.value = '73'; input.dispatchEvent(new Event('input'));
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    expect(t.action).toHaveBeenCalledTimes(2);
    expect(t.action).toHaveBeenLastCalledWith({ kind: 'range', value: 73 });
  });

  it('discards the old repeat and late release on rebinding without writing the new target', () => {
    const t = create(); t.pointer('pointerdown'); vi.advanceTimersByTime(450); expect(t.component.value).toBe(42);
    t.update(rebound(t.model)); expect(t.component.value).toBe(40);
    vi.advanceTimersByTime(1000); t.pointer('pointerup');
    expect(t.component.value).toBe(40); expect(t.action).not.toHaveBeenCalled();
    t.nudge(); expect(t.component.value).toBe(41); expect(t.action).not.toHaveBeenCalled();
    t.send(); expect(t.action).toHaveBeenCalledExactlyOnceWith({ kind: 'range', value: 41 });
  });

  it('cannot turn the old action hold into a property command after a mode change', () => {
    const t = create(); t.pointer('pointerdown');
    t.update({ ...t.model, field: { ...t.model.field, role: 'property' } });
    expect(t.component.value).toBe(40); t.pointer('pointerup');
    vi.advanceTimersByTime(500); expect(t.action).not.toHaveBeenCalled();
    t.nudge(); expect(t.action).toHaveBeenCalledExactlyOnceWith({ kind: 'range', value: 41 });
  });

  it('does not let a previous property settle timer erase a new action draft', () => {
    const t = create('property'); t.nudge(); expect(t.action).toHaveBeenCalledExactlyOnceWith({ kind: 'range', value: 41 });
    vi.advanceTimersByTime(500);
    t.update({ ...rebound(t.model), field: { ...rebound(t.model).field, role: 'action' } });
    expect(t.component.value).toBe(40); t.action.mockClear(); t.nudge(); expect(t.component.value).toBe(41);
    vi.advanceTimersByTime(1000); expect(t.component.value).toBe(41); expect(t.action).not.toHaveBeenCalled();
    t.send(); expect(t.action).toHaveBeenCalledExactlyOnceWith({ kind: 'range', value: 41 });
  });

  it.each(['action', 'property'] as const)('keeps the existing same-binding %s report-following behavior', role => {
    const t = create(role); t.nudge(); t.action.mockClear();
    t.update({ ...t.model, value: 55, display: '55' });
    expect(t.component.local()).toBeNull(); expect(t.component.value).toBe(55);
    expect(t.fixture.nativeElement.querySelector('[aria-valuenow]').getAttribute('aria-valuenow')).toBe('55');
    vi.advanceTimersByTime(1600); expect(t.component.value).toBe(55); expect(t.action).not.toHaveBeenCalled();
  });

  it.each(['指令发送失败', '操作结果尚未确认'])('retires the check on %s without losing the draft', error => {
    const t = create();
    t.nudge(); t.send();
    expect(t.component.sent()).toBe(true);
    expect(t.fixture.nativeElement.querySelector('.ns-go app-ui-icon').getAttribute('name')).toBe('arrow');
    t.update({ ...t.model, error });
    expect(t.component.sent()).toBe(false);
    expect(t.fixture.nativeElement.querySelector('.ns-go.sent')).toBeNull();
    t.update({ ...t.model, error: '' });
    expect(t.component.sent()).toBe(false);
    expect(t.component.value).toBe(41);
    expect(t.action).toHaveBeenCalledExactlyOnceWith({ kind: 'range', value: 41 });
  });

  it('clears sent feedback on rebinding without leaking its old timeout', () => {
    const t = create(); t.send(); expect(t.component.sent()).toBe(true); vi.advanceTimersByTime(400);
    t.update(rebound(t.model)); expect(t.component.sent()).toBe(false); expect(t.action).toHaveBeenCalledTimes(1);
    t.send(); vi.advanceTimersByTime(800); expect(t.component.sent()).toBe(true);
    vi.advanceTimersByTime(399); expect(t.component.sent()).toBe(true);
    vi.advanceTimersByTime(1); expect(t.component.sent()).toBe(false);
    expect(t.action).toHaveBeenCalledTimes(2);
  });
});
