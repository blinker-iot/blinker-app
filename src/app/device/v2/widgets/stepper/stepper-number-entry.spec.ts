import { TestBed } from '@angular/core/testing';
import { StepperWidgetComponent } from './stepper-widget';
import type { PanelCard } from '../widget-kit';

describe('stepper native numeric entry', () => {
  beforeEach(async () => {
    vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: true })));
    await TestBed.configureTestingModule({ imports: [StepperWidgetComponent] }).compileComponents();
    vi.useFakeTimers();
  });
  afterEach(() => { TestBed.resetTestingModule(); vi.useRealTimers(); vi.unstubAllGlobals(); });

  function create(role: 'property' | 'action' = 'property', rows = 2) {
    let model: PanelCard = {
      widget: { widgetId: 'numeric-stepper', endpointKey: 'level', type: 'slider', variant: 'stepper', title: '设定值',
        grid: { x: 0, y: 0, width: 4, height: rows } },
      field: { id: 1, key: 'level', role, valueType: 'number', readable: true, writable: true, notifies: true,
        minimum: 0, maximum: 100, step: 1, unit: '%' },
      value: 40, display: '40', draft: '', error: '', disabled: false,
    };
    const fixture = TestBed.createComponent(StepperWidgetComponent), act = vi.fn();
    fixture.componentRef.setInput('card', model); fixture.detectChanges();
    fixture.componentInstance.act.subscribe(act);
    const input: HTMLInputElement = fixture.nativeElement.querySelector('input.ns-input');
    const key = (value: string, options: KeyboardEventInit = {}) => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: value, bubbles: true, cancelable: true, ...options }));
      fixture.detectChanges();
    };
    return { fixture, input, act, component: fixture.componentInstance, key, get model() { return model; },
      focus() { input.dispatchEvent(new FocusEvent('focus')); fixture.detectChanges(); },
      type(value: string) { input.value = value; input.dispatchEvent(new Event('input', { bubbles: true })); fixture.detectChanges(); },
      blur() { input.dispatchEvent(new FocusEvent('blur')); fixture.detectChanges(); },
      step(type: string, label = '增加') {
        const button: HTMLButtonElement = fixture.nativeElement.querySelector('button[aria-label="' + label + '"]');
        expect(button.disabled).toBe(false);
        button.setPointerCapture = vi.fn();
        const event = new Event(type, { bubbles: true, cancelable: true });
        Object.defineProperty(event, 'pointerId', { value: 3 });
        button.dispatchEvent(event); fixture.detectChanges();
      },
      update(next: PanelCard) { model = next; fixture.componentRef.setInput('card', next); fixture.detectChanges(); },
      send() { fixture.nativeElement.querySelector('button.ns-go').click(); fixture.detectChanges(); },
    };
  }

  function liveFloat(card: PanelCard, sample: number, overrides: Partial<PanelCard['field']> = {}): PanelCard {
    const value = Math.fround(sample);
    return { ...card, controlAvailable: true, value, field: { ...card.field, value, manifestKind: 0,
      manifestType: 3, minimum: 0, maximum: 30, step: 0.1, ...overrides } };
  }

  it('does not send when the same decoded Float32 step is re-entered, even with trailing zeroes', () => {
    const t = create();
    t.update(liveFloat(t.model, 23.7));
    t.focus(); t.type('23.70'); t.blur();
    expect(t.act).not.toHaveBeenCalled();
    expect(t.input.value).toBe('23.7');
    expect(t.input.getAttribute('aria-valuenow')).toBe('23.7');
    expect(t.model.value).toBe(Math.fround(23.7));
    t.focus(); t.type('24.2');
    t.update(liveFloat(t.model, 23.9));
    expect(t.input.value).toBe('24.2');
    t.key('Enter'); t.blur();
    expect(t.act).toHaveBeenCalledExactlyOnceWith({ kind: 'range', value: 24.2 });
  });

  it('disables plus at a Float32 upper step and decrements once from the confirmed step', () => {
    const t = create();
    t.update(liveFloat(t.model, 23.9, { maximum: 23.9 }));
    expect(t.fixture.nativeElement.querySelector('button[aria-label="增加"]').disabled).toBe(true);
    t.step('pointerdown', '减少'); t.step('pointerup', '减少');
    expect(t.act).toHaveBeenCalledExactlyOnceWith({ kind: 'range', value: 23.8 });
  });

  it('does not infer a Float32 step from unavailable, mismatched, off-grid or ambiguous samples', () => {
    const t = create();
    const field = liveFloat(t.model, 23.7);
    for (const next of [liveFloat(t.model, 23.7, { manifestType: 4 }), liveFloat(t.model, 23.75),
      liveFloat(t.model, 23.7, { step: 1e-7 }), liveFloat(t.model, 23.7, { step: undefined }),
      liveFloat(t.model, 23.7, { value: Math.fround(23.9) }), { ...field, controlAvailable: false }]) {
      t.update(next);
      expect(t.component.value).toBe(next.value);
    }
    expect(t.act).not.toHaveBeenCalled();
  });

  it('isolates invalid drafts and starts clean after destruction', () => {
    const a = create(), b = create();
    a.focus(); a.type('101'); a.key('Enter');
    expect(a.component.numberInvalid).toBe(true); expect(a.act).not.toHaveBeenCalled();
    expect(b.component.numberInvalid).toBe(false); expect(b.input.validationMessage).toBe('');
    expect(b.input.value).toBe('40');
    b.focus(); b.type('23'); b.key('Enter'); b.blur();
    expect(b.act).toHaveBeenCalledExactlyOnceWith({ kind: 'range', value: 23 });
    a.fixture.destroy(); a.input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
    expect(a.act).not.toHaveBeenCalled();
    const rebuilt = create();
    expect(rebuilt.component.numberInvalid).toBe(false); expect(rebuilt.component.numberEditing).toBe(false);
    expect(rebuilt.input.validationMessage).toBe(''); expect(rebuilt.input.value).toBe('40');
    expect(rebuilt.act).not.toHaveBeenCalled();
  });

  it.each([1, 2])('uses a real, bounded numeric input with the existing %s-row layout', rows => {
    const t = create('property', rows);
    expect(t.input.type).toBe('number'); expect(t.input.inputMode).toBe('decimal');
    expect([t.input.min, t.input.max, t.input.step]).toEqual(['0', '100', '1']);
    expect(t.input.getAttribute('aria-label')).toBe('设定值 (%)');
    expect(t.fixture.nativeElement.querySelectorAll('input.ns-input')).toHaveLength(1);
    expect(t.model.widget.grid.height).toBe(rows);
  });

  it('emits one property command on Enter, not on typing or the subsequent blur', () => {
    const t = create(); t.focus(); t.type('63'); expect(t.act).not.toHaveBeenCalled();
    t.key('Enter'); t.blur(); expect(t.act).toHaveBeenCalledExactlyOnceWith({ kind: 'range', value: 63 });
    expect(t.input.value).toBe('63'); expect(t.component.numberEditing).toBe(false);
  });

  it.each([1, 2])('does not present the lower limit as an offline reading in %i rows', rows => {
    const t = create('property', rows);
    const display = () => t.fixture.nativeElement.querySelector('.ns-digits').textContent.trim();
    t.update({ ...t.model, field: { ...t.model.field, minimum: -20 }, value: undefined, controlAvailable: false });
    expect(display()).toBe('—');
    expect(t.input.value).toBe('');
    expect(t.input.hasAttribute('aria-valuenow')).toBe(false);
    expect(t.input.disabled).toBe(true);
    t.update({ ...t.model, value: 0 });
    expect(display()).toBe('0%');
    expect(t.input.value).toBe('0');
    expect(t.input.getAttribute('aria-valuenow')).toBe('0');
    expect(t.act).not.toHaveBeenCalled();
  });

  it.each([0, -20])('sends an explicit first value equal to the lower limit %i after reconnect', minimum => {
    const t = create();
    t.update({ ...t.model, field: { ...t.model.field, minimum }, value: undefined, controlAvailable: false });
    t.update({ ...t.model, controlAvailable: true });
    t.focus(); t.blur();
    expect(t.act).not.toHaveBeenCalled();
    t.focus(); t.type(String(minimum)); t.key('Enter'); t.blur();
    expect(t.act).toHaveBeenCalledExactlyOnceWith({ kind: 'range', value: minimum });
    expect(t.input.value).toBe(String(minimum));
    vi.advanceTimersByTime(1600); t.fixture.detectChanges();
    expect(t.input.value).toBe('');
    expect(t.fixture.nativeElement.querySelector('.ns-digits').textContent.trim()).toBe('—');
    t.update({ ...t.model, value: minimum });
    expect(t.input.value).toBe(String(minimum));
    t.focus(); t.key('Enter'); t.blur();
    expect(t.act).toHaveBeenCalledTimes(1);
  });

  it.each([0, -20])('distinguishes a missing reading from a reported minimum of %i on both step paths', minimum => {
    for (const activation of ['pointer', 'assistive']) {
      const t = create();
      t.update({ ...t.model, field: { ...t.model.field, minimum }, value: undefined, controlAvailable: false });
      t.update({ ...t.model, controlAvailable: true });
      const decrement = () => {
        t.focus(); t.type(String(minimum + 1));
        if (activation === 'pointer') {
          t.step('pointerdown', '减少');
          expect(t.act).not.toHaveBeenCalled();
          t.step('pointerup', '减少');
        } else {
          t.fixture.nativeElement.querySelector('button[aria-label="减少"]').click();
        }
        t.blur();
      };
      decrement();
      expect(t.act).toHaveBeenCalledExactlyOnceWith({ kind: 'range', value: minimum });
      expect(t.input.value).toBe(String(minimum));
      t.update({ ...t.model, value: minimum });
      t.act.mockClear();
      decrement();
      expect(t.act).not.toHaveBeenCalled();
      t.fixture.destroy();
    }
  });

  it.each([0, 7])('honors the first reading %i arriving before a typed decrement is released', value => {
    const t = create();
    t.update({ ...t.model, value: undefined, controlAvailable: true });
    t.focus(); t.type('1'); t.step('pointerdown', '减少');
    t.update({ ...t.model, value });
    expect(t.act).not.toHaveBeenCalled();
    t.step('pointerup', '减少'); t.blur();
    if (value === 0) expect(t.act).not.toHaveBeenCalled();
    else expect(t.act).toHaveBeenCalledExactlyOnceWith({ kind: 'range', value: 0 });
  });

  it.each(['cancel', 'rebind', 'revoke'])('discards a missing-reading decrement on %s', change => {
    const t = create();
    t.update({ ...t.model, value: undefined, controlAvailable: true });
    t.focus(); t.type('1');
    const button: HTMLButtonElement = t.fixture.nativeElement.querySelector('button[aria-label="减少"]');
    t.step('pointerdown', '减少');
    if (change === 'cancel') t.step('pointercancel', '减少');
    else if (change === 'rebind') t.update({ ...t.model, controlScope: 'other' });
    else t.update({ ...t.model, controlAvailable: false });
    const up = new Event('pointerup', { bubbles: true });
    Object.defineProperty(up, 'pointerId', { value: 3 });
    button.dispatchEvent(up);
    t.blur();
    vi.advanceTimersByTime(500);
    expect(t.act).not.toHaveBeenCalled();
    expect(t.component.entryValue).toBe('');
  });

  it('keeps the explicit send default on a stateless action', () => {
    const t = create('action');
    t.update({ ...t.model, value: undefined });
    expect(t.input.value).toBe('0');
    t.send();
    expect(t.act).toHaveBeenCalledExactlyOnceWith({ kind: 'range', value: 0 });
  });

  it('retires an open number input if the live manifest revokes write access', () => {
    const t = create(); t.focus(); t.type('60');
    t.update({ ...t.model, field: { ...t.model.field, writable: false } });
    expect(t.input.disabled).toBe(true);
    t.key('Enter'); t.blur();
    expect(t.act).not.toHaveBeenCalled();
  });

  it('applies a valid property edit on blur once', () => {
    const t = create(); t.focus(); t.type('52'); t.blur(); t.blur();
    expect(t.act).toHaveBeenCalledExactlyOnceWith({ kind: 'range', value: 52 });
  });

  it.each([1, 2])('steps the typed value once even if the reported value was at its limit (%i rows)', rows => {
    const t = create('property', rows);
    t.update({ ...t.model, value: 100 });
    t.focus(); t.type('52'); t.step('pointerdown'); t.blur();
    expect(t.act).not.toHaveBeenCalled();
    expect(t.component.value).toBe(53);
    t.step('pointerup'); t.blur();
    expect(t.act).toHaveBeenCalledExactlyOnceWith({ kind: 'range', value: 53 });
  });

  it('continues from a typed action draft by one per repeat and waits for send', () => {
    const t = create('action');
    t.focus(); t.type('72'); t.step('pointerdown', '减少'); t.blur();
    vi.advanceTimersByTime(400); t.step('pointerup', '减少');
    expect(t.component.value).toBe(70); expect(t.act).not.toHaveBeenCalled();
    t.send(); expect(t.act).toHaveBeenCalledExactlyOnceWith({ kind: 'range', value: 70 });
  });

  it.each(['property', 'action'] as const)('steps a focused %s draft once on assistive activation', role => {
    const t = create(role);
    t.focus(); t.type('72');
    const less: HTMLButtonElement = t.fixture.nativeElement.querySelector('button[aria-label="减少"]');
    less.click();
    t.blur();
    expect(t.component.value).toBe(71);
    if (role === 'action') {
      expect(t.act).not.toHaveBeenCalled();
      t.send();
    }
    expect(t.act).toHaveBeenCalledExactlyOnceWith({ kind: 'range', value: 71 });
  });

  it('does not use a stale value for a click during composition or an invalid edit', () => {
    const t = create();
    const more: HTMLButtonElement = t.fixture.nativeElement.querySelector('button[aria-label="增加"]');
    t.focus(); t.type('54');
    t.input.dispatchEvent(new Event('compositionstart'));
    more.click();
    t.input.dispatchEvent(new Event('compositionend'));
    t.type('101');
    more.click();
    expect(t.component.numberInvalid).toBe(true);
    expect(t.act).not.toHaveBeenCalled();
  });

  it('restores the original value if a typed step is cancelled by scrolling', () => {
    const t = create();
    t.focus(); t.type('74'); t.step('pointerdown'); t.blur(); t.step('pointercancel');
    vi.advanceTimersByTime(500); t.step('pointerup');
    expect(t.component.value).toBe(40); expect(t.act).not.toHaveBeenCalled();
  });

  it.each(['invalid', 'composing'])('does not step the previous value with an %s draft', kind => {
    const t = create(); t.focus(); t.type(kind === 'invalid' ? '101' : '59');
    if (kind === 'composing') t.input.dispatchEvent(new Event('compositionstart'));
    t.step('pointerdown'); t.step('pointerup');
    expect(t.component.numberEditing).toBe(true);
    expect(t.component.value).toBe(40); expect(t.act).not.toHaveBeenCalled();
  });

  it.each(['', '101', '-1', 'invalid'])('never sends invalid or empty entry %s as zero or as the old value', text => {
    const t = create('action'); t.focus(); t.type(text); t.send();
    expect(t.act).not.toHaveBeenCalled(); expect(t.component.numberInvalid).toBe(true);
    t.blur(); expect(t.act).not.toHaveBeenCalled(); expect(t.input.value).toBe('40');
  });

  it('corrects a rejected value without retaining browser custom validity', () => {
    const t = create(); t.focus(); t.type('101'); t.key('Enter'); expect(t.input.validationMessage).not.toBe('');
    t.type('60'); t.key('Enter'); expect(t.input.validationMessage).toBe('');
    expect(t.act).toHaveBeenCalledExactlyOnceWith({ kind: 'range', value: 60 });
  });

  it('snaps accepted input using the same endpoint step as the buttons', () => {
    const t = create(); t.update({ ...t.model, field: { ...t.model.field, step: 15 } });
    t.focus(); t.type('38'); t.key('Enter');
    expect(t.act).toHaveBeenCalledExactlyOnceWith({ kind: 'range', value: 45 }); expect(t.input.value).toBe('45');
  });

  it.each([
    { minimum: 0.5, maximum: 9.5, step: 1, draft: '1.5', expected: 1.5, display: '1.5' },
    { minimum: 0.25, maximum: 4.25, step: 0.5, draft: '1.25', expected: 1.25, display: '1.25' },
    { minimum: -1.25, maximum: 1, step: 0.5, draft: '-1', expected: -0.75, display: '-0.75' },
    { minimum: -0.3, maximum: 0.3, step: 0.1, draft: '0.3', expected: 0.3, display: '0.3' },
    { minimum: 0, maximum: 1, step: 1e-5, draft: '0.00001', expected: 1e-5, display: '0.00001' },
    { minimum: 0, maximum: 1, step: 2.5e-7, draft: '5e-7', expected: 5e-7, display: '0.00000050' },
    { minimum: 0, maximum: 1, step: 1e-110, draft: '1e-110', expected: 1e-110, display: '1e-110' },
  ])('preserves the grid origin and reading for $draft / $step', ({ minimum, maximum, step, draft, expected, display }) => {
    const t = create();
    t.update({ ...t.model, value: minimum, field: { ...t.model.field, minimum, maximum, step } });
    t.focus(); t.type(draft); t.key('Enter'); t.blur();
    expect(t.act).toHaveBeenCalledExactlyOnceWith({ kind: 'range', value: expected });
    expect(t.component.reading.text).toBe(display);
    expect(Number(t.input.value)).toBe(expected);
  });

  it('stops on the last full step and disables plus when the limit is off grid', () => {
    const t = create();
    t.update({ ...t.model, value: 75, field: { ...t.model.field, step: 15 } });
    t.focus(); t.type('100'); t.key('Enter');
    expect(t.act).toHaveBeenCalledExactlyOnceWith({ kind: 'range', value: 90 });
    expect(t.fixture.nativeElement.querySelector('button[aria-label="增加"]').disabled).toBe(true);
    t.step('pointerdown', '减少'); t.step('pointerup', '减少');
    expect(t.act).toHaveBeenLastCalledWith({ kind: 'range', value: 75 });
  });

  it('keeps an offset action on grid across typing, increment and explicit send', () => {
    const t = create('action', 1);
    t.update({ ...t.model, value: 0.03, field: { ...t.model.field, minimum: 0.03, maximum: 1, step: 0.1 } });
    t.focus(); t.type('0.13'); t.step('pointerdown'); t.step('pointerup');
    expect(t.act).not.toHaveBeenCalled();
    expect(t.component.reading.text).toBe('0.23');
    t.send();
    expect(t.act).toHaveBeenCalledExactlyOnceWith({ kind: 'range', value: 0.23 });
  });

  it('never sends a rounded unsafe integer from an action draft or its initial state', () => {
    const t = create('action');
    t.update({ ...t.model, value: 9007199254740993n,
      field: { ...t.model.field, valueType: 'integer', maximum: 1e16, step: 1 } });
    t.send();
    t.focus(); t.type('9007199254740993'); t.key('Enter'); t.send(); t.blur();
    expect(t.act).not.toHaveBeenCalled();
  });

  it('keeps an action blur draft local until its existing send button is clicked', () => {
    const t = create('action'); t.focus(); t.type('70'); t.blur(); expect(t.act).not.toHaveBeenCalled();
    expect(t.component.value).toBe(70); t.send(); expect(t.act).toHaveBeenCalledExactlyOnceWith({ kind: 'range', value: 70 });
  });

  it('sends a focused action draft once from the send button, including its later blur', () => {
    const t = create('action'); t.focus(); t.type('75');
    const pointer = new Event('pointerdown', { bubbles: true, cancelable: true });
    t.fixture.nativeElement.querySelector('button.ns-go').dispatchEvent(pointer); expect(pointer.defaultPrevented).toBe(true);
    t.send(); t.blur(); expect(t.act).toHaveBeenCalledExactlyOnceWith({ kind: 'range', value: 75 });
  });

  it.each([1, 2])('keeps explicit send usable with the title hidden (%i rows)', rows => {
    const t = create('action', rows);
    t.update({ ...t.model, widget: { ...t.model.widget, options: { showTitle: false } } });
    expect(t.fixture.nativeElement.querySelector('.hd-t, .rc-copy strong')).toBeNull();
    expect(t.fixture.nativeElement.querySelector('button.ns-go')).not.toBeNull();
    t.focus(); t.type('77'); t.send(); t.blur();
    expect(t.act).toHaveBeenCalledExactlyOnceWith({ kind: 'range', value: 77 });
  });

  it('discards typed property input when the same widget is reused on another device', () => {
    const t = create(); t.focus(); t.type('81');
    t.update({ ...t.model, controlScope: 'second' }); t.key('Enter'); t.blur();
    expect(t.act).not.toHaveBeenCalled(); expect(t.input.value).toBe('40');
  });

  it('preserves explicit Enter-to-send for an action', () => {
    const t = create('action'); t.focus(); t.type('80'); t.key('Enter'); t.blur();
    expect(t.act).toHaveBeenCalledExactlyOnceWith({ kind: 'range', value: 80 });
  });

  it('leaves focus after a successful send so another tap starts a fresh draft', () => {
    const t = create('action'); t.input.focus(); t.fixture.detectChanges(); t.type('75'); t.send();
    expect(document.activeElement).not.toBe(t.input); expect(t.component.numberEditing).toBe(false);
    t.input.focus(); t.fixture.detectChanges(); expect(t.component.numberEditing).toBe(true);
    t.type('80'); t.send(); expect(t.act.mock.calls).toEqual([[{ kind: 'range', value: 75 }], [{ kind: 'range', value: 80 }]]);
  });

  it('cancels Escape without a command, including its subsequent blur', () => {
    const t = create(); t.focus(); t.type('89'); t.key('Escape'); t.blur();
    expect(t.act).not.toHaveBeenCalled(); expect(t.input.value).toBe('40');
  });

  it('does not overwrite a new report when the user only focused the value', () => {
    const t = create(); t.focus(); t.update({ ...t.model, value: 55 }); t.blur();
    expect(t.act).not.toHaveBeenCalled(); expect(t.input.value).toBe('55');
  });

  it('keeps a deliberate draft across same-binding reports and title changes', () => {
    const t = create(); t.focus(); t.type('62');
    t.update({ ...t.model, value: 55, widget: { ...t.model.widget, title: '新名称' } });
    expect(t.input.value).toBe('62'); t.key('Enter');
    expect(t.act).toHaveBeenCalledExactlyOnceWith({ kind: 'range', value: 62 });
  });

  it.each(['binding', 'limits', 'disabled', 'rows', 'unit'] as const)('retires pending entry on %s change without a late write', change => {
    const t = create(); t.focus(); t.type('90');
    t.update(change === 'binding' ? { ...t.model, field: { ...t.model.field, id: 2, key: 'other' } }
      : change === 'limits' ? { ...t.model, field: { ...t.model.field, maximum: 50 } }
      : change === 'disabled' ? { ...t.model, disabled: true }
      : change === 'unit' ? { ...t.model, field: { ...t.model.field, unit: 'm' } }
      : { ...t.model, widget: { ...t.model.widget, grid: { ...t.model.widget.grid, height: 1 } } });
    t.key('Enter'); t.blur(); expect(t.act).not.toHaveBeenCalled(); expect(t.component.numberEditing).toBe(false);
  });

  it('does not submit an IME candidate on Enter', () => {
    const t = create(); t.focus(); t.type('65'); t.key('Enter', { isComposing: true });
    expect(t.act).not.toHaveBeenCalled(); expect(t.component.numberEditing).toBe(true);
    t.key('Enter'); expect(t.act).toHaveBeenCalledExactlyOnceWith({ kind: 'range', value: 65 });
  });

  it('keeps read-only previews from entering numeric edit or sending commands', () => {
    const t = create('action'); t.fixture.componentRef.setInput('readOnly', true); t.fixture.detectChanges();
    t.focus(); t.type('80'); t.key('Enter'); t.send();
    expect(t.input.readOnly).toBe(true); expect(t.component.numberEditing).toBe(false); expect(t.act).not.toHaveBeenCalled();
  });
});
