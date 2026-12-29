import { TestBed } from '@angular/core/testing';
import { PageLayoutPanelComponent, type PanelAction, type PanelCard } from '../../panel/page-layout-panel';

describe('direction pad through the live panel renderer', () => {
  const choices = ['前进', '后退', '左转', '右转', '停止'];

  beforeEach(async () => {
    vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: true })));
    await TestBed.configureTestingModule({ imports: [PageLayoutPanelComponent] }).compileComponents();
    vi.useFakeTimers();
  });
  afterEach(() => { TestBed.resetTestingModule(); vi.useRealTimers(); vi.unstubAllGlobals(); });

  function setup(momentary = true, values = choices) {
    const fixture = TestBed.createComponent(PageLayoutPanelComponent);
    const events: PanelAction[] = [];
    fixture.componentInstance.action.subscribe(action => events.push(action));
    fixture.componentRef.setInput('interactive', true);
    const card: PanelCard = {
      widget: { widgetId: 'pad', endpointKey: 'drive', title: '方向', type: 'button', variant: 'dpad',
        grid: { x: 0, y: 0, width: 4, height: 3 }, options: { momentary } },
      field: { id: 4, key: 'drive', role: 'action', valueType: 'text', readable: false,
        writable: true, notifies: false, choices: values },
      value: undefined, display: '', draft: '', error: '', disabled: false, controlAvailable: true, controlScope: 'A',
    };
    function update(change: Partial<PanelCard> = {}) {
      fixture.componentRef.setInput('cards', [{ ...card, ...change }]);
      fixture.detectChanges();
    }
    update();
    const button = (direction: string): HTMLButtonElement => fixture.nativeElement.querySelector('.dp-key.' + direction);
    const up = button('up');
    up.setPointerCapture = vi.fn();
    function pointer(type: string, pointerId = 7) {
      const event = new Event(type, { bubbles: true, cancelable: true });
      Object.defineProperties(event, { pointerId: { value: pointerId }, button: { value: 0 } });
      up.dispatchEvent(event);
      fixture.detectChanges();
    }
    function click(target = up, pointerId?: number) {
      const event = new MouseEvent('click', { detail: 1, bubbles: true });
      if (pointerId !== undefined) Object.defineProperty(event, 'pointerId', { value: pointerId });
      target.dispatchEvent(event);
      fixture.detectChanges();
    }
    function key(type: 'keydown' | 'keyup', key: string, repeat = false, target = up) {
      const event = new KeyboardEvent(type, { key, repeat, bubbles: true, cancelable: true });
      target.dispatchEvent(event);
      fixture.detectChanges();
      return event.defaultPrevented;
    }
    const status = (): string => fixture.nativeElement.querySelector('.hd-v')?.textContent?.trim() ?? '';
    return { fixture, card, events, up, button, update, key, pointer, click, status, values: () => events.map(event => event.value) };
  }

  it.each(['Enter', ' '])('pairs %j with one stop even while pending and suppresses repeats and synthetic clicks', key => {
    const t = setup();
    const prevented = t.key('keydown', key);
    expect(t.values()).toEqual(['前进']);
    expect(prevented).toBe(true);
    expect(t.status()).toContain('按住');
    t.key('keydown', key, true);
    t.key('keyup', key === 'Enter' ? ' ' : 'Enter');
    t.key('keyup', key, false, t.button('down'));
    t.up.click();
    expect(t.values()).toEqual(['前进']);
    t.update({ disabled: true });
    expect(t.up.disabled).toBe(false);
    expect(t.button('down').disabled).toBe(true);
    t.key('keyup', key);
    t.key('keyup', key);
    t.update(); t.up.click();
    expect(t.values()).toEqual(['前进', '停止']);
    for (const action of t.events) expect(action).toMatchObject({
      widgetId: 'pad', field: { key: 'drive' }, kind: 'select', rendered: { scope: 'A' },
    });
  });

  it.each(['blur', 'window', 'Escape'] as const)('stops once on %s and ignores the late keyup', reason => {
    const t = setup();
    t.key('keydown', 'Enter');
    if (reason === 'Escape') t.key('keydown', 'Escape');
    else (reason === 'blur' ? t.up : window).dispatchEvent(new Event('blur'));
    expect(t.values()).toEqual(['前进', '停止']);
    window.dispatchEvent(new Event('blur'));
    t.key('keyup', 'Enter');
    expect(t.values()).toEqual(['前进', '停止']);
  });

  it('does not let a pointer cancellation or another button blur release a keyboard press', () => {
    const t = setup();
    t.key('keydown', ' ');
    t.pointer('pointerdown'); t.pointer('pointercancel'); t.pointer('lostpointercapture'); t.pointer('pointerup');
    t.button('left').dispatchEvent(new Event('blur'));
    expect(t.values()).toEqual(['前进']);
    t.key('keyup', ' ');
    expect(t.values()).toEqual(['前进', '停止']);
  });

  it('retires the press before a synchronous stop listener can cause another blur', () => {
    const t = setup();
    let nested = false;
    t.fixture.componentInstance.action.subscribe(action => {
      if (action.value !== '停止' || nested) return;
      nested = true;
      window.dispatchEvent(new Event('blur'));
    });
    t.key('keydown', ' ');
    t.key('keyup', ' ');
    t.fixture.destroy();
    expect(nested).toBe(true);
    expect(t.values()).toEqual(['前进', '停止']);
  });

  it('keeps the captured pointer through keyboard events and stops only once on scroll cancellation', () => {
    const t = setup();
    t.pointer('pointerdown');
    t.key('keydown', 'Enter'); t.key('keyup', 'Enter');
    t.up.dispatchEvent(new Event('blur'));
    t.update({ disabled: true });
    t.pointer('pointercancel', 8);
    expect(t.values()).toEqual(['前进']);
    t.pointer('pointercancel'); t.pointer('lostpointercapture'); t.pointer('pointerup');
    expect(t.values()).toEqual(['前进', '停止']);
  });

  it('does not let a lost pointer finish the next key press', () => {
    const t = setup();
    t.pointer('pointerdown'); t.pointer('pointercancel');
    t.key('keydown', ' ');
    t.pointer('lostpointercapture'); t.pointer('pointerup');
    expect(t.values()).toEqual(['前进', '停止', '前进']);
    t.key('keyup', ' ');
    expect(t.values()).toEqual(['前进', '停止', '前进', '停止']);
  });

  it.each(['mode', 'device'] as const)('never turns a momentary release into a new physical tap after a %s change', boundary => {
    const t = setup();
    t.pointer('pointerdown');
    if (boundary === 'mode') t.update({ widget: { ...t.card.widget, options: { momentary: false } } });
    else t.update({ controlScope: 'B', field: { ...t.card.field, choices: ['升高', '降低', '左转', '右转'] } });
    expect(t.button('up')).toBe(t.up);
    t.pointer('pointerup'); t.click();
    const commands = boundary === 'mode' ? ['前进', '停止'] : ['前进'];
    expect(t.values()).toEqual(commands);
    t.pointer('pointerdown', 8); t.pointer('pointerup', 8); t.pointer('lostpointercapture', 8); t.click();
    expect(t.values()).toEqual([...commands, boundary === 'mode' ? '前进' : '升高']);
  });

  it.each(['cancel', 'scope', 'direction', 'choice', 'pending', 'lost', 'pointer'] as const)(
    'requires the original physical tap after %s, then accepts one new press', boundary => {
      const t = setup(false);
      t.pointer('pointerdown');
      if (boundary === 'cancel') t.pointer('pointercancel');
      if (boundary === 'lost') t.pointer('lostpointercapture');
      if (boundary === 'pending') { t.update({ disabled: true }); t.update(); }
      if (boundary === 'scope') { t.update({ controlScope: 'B' }); t.update(); }
      if (boundary === 'choice') t.update({ field: { ...t.card.field, choices: ['升高', ...choices.slice(1)] } });
      t.pointer('pointerup');
      t.click(boundary === 'direction' ? t.button('down') : t.up, boundary === 'pointer' ? 8 : undefined);
      t.click();
      expect(t.events).toEqual([]);
      t.pointer('pointerdown', 8); t.pointer('pointerup', 8); t.click(); t.click();
      expect(t.values()).toEqual([boundary === 'choice' ? '升高' : '前进']);
      t.up.click();
      expect(t.events).toHaveLength(2);
    });

  it('retains the original stop on a cosmetic change and never announces device movement', () => {
    const t = setup();
    t.key('keydown', 'Enter');
    t.update({ widget: { ...t.card.widget, title: '新标题' } });
    expect(t.status()).toBe('正按住 前进');
    t.update({ error: '操作结果尚未确认' });
    expect(t.status()).toBe('');
    expect(t.values()).toEqual(['前进']);
    t.key('keyup', 'Enter');
    expect(t.values()).toEqual(['前进', '停止']);
  });

  it('does not claim a replacement direction but preserves the same endpoint stop', () => {
    const t = setup();
    t.key('keydown', ' ');
    t.update({ disabled: true, field: { ...t.card.field, choices: ['升高', ...choices.slice(1)] } });
    expect(t.status()).toBe('');
    expect(t.up.classList.contains('on')).toBe(false);
    expect(t.up.disabled).toBe(false);
    t.key('keyup', ' ');
    expect(t.values()).toEqual(['前进', '停止']);
  });

  it('blocks new presses while disabled and requires a fresh key after control returns', () => {
    const t = setup();
    for (const change of [{ disabled: true }, { controlAvailable: false },
      { field: { ...t.card.field, writable: false } }]) {
      t.update(change);
      expect(t.up.disabled).toBe(true);
      t.key('keydown', 'Enter'); t.pointer('pointerdown'); t.button('center').click();
      t.update();
      t.key('keydown', 'Enter', true); t.key('keyup', 'Enter'); t.pointer('pointerup');
    }
    expect(t.events).toEqual([]);
    t.key('keydown', 'Enter'); t.key('keyup', 'Enter');
    expect(t.values()).toEqual(['前进', '停止']);
  });

  it.each(['scope', 'endpoint', 'offline', 'permission', 'stop'] as const)(
    'does not send a keyboard stop to a new target after %s changes', reason => {
      const t = setup();
      t.key('keydown', ' ');
      const { field } = t.card;
      if (reason === 'scope') t.update({ controlScope: 'B' });
      if (reason === 'endpoint') t.update({ field: { ...field, id: 5 } });
      if (reason === 'offline') t.update({ controlAvailable: false });
      if (reason === 'permission') t.update({ field: { ...field, writable: false } });
      if (reason === 'stop') t.update({ field: { ...field, choices: [...choices.slice(0, 4), '复位'] } });
      t.update();
      t.key('keydown', ' ', true); t.key('keyup', ' ');
      expect(t.values()).toEqual(['前进']);
      expect(t.status()).toBe('');
    });

  it.each(['four', 'center', 'ordinary'] as const)('cancels a stale native Space click on %s without suppressing assistive clicks', mode => {
    const t = setup(mode !== 'ordinary', mode === 'four' ? choices.slice(0, 4) : choices);
    const direction = mode === 'center' ? 'center' : 'up';
    const button = t.button(direction);
    expect(t.key('keydown', ' ', false, button)).toBe(false);
    t.update({ controlScope: 'B' });
    expect(t.button(direction)).toBe(button);
    // Chrome synthesizes a trusted detail=0 click unless Space keyup was cancelled.
    if (!t.key('keyup', ' ', false, button)) button.click();
    expect(t.events).toEqual([]);
    button.click();
    expect(t.values()).toEqual([mode === 'center' ? '停止' : '前进']);
    expect(t.events[0].rendered?.scope).toBe('B');
  });

  it.each(['up', 'center'])('leaves native %s activation intact for a single tap', direction => {
    const t = setup(true, direction === 'up' ? choices.slice(0, 4) : choices);
    const button = t.button(direction);
    expect(t.key('keydown', 'Tab', false, button)).toBe(false);
    expect(t.key('keydown', ' ', false, button)).toBe(false);
    expect(t.key('keydown', ' ', true, button)).toBe(true);
    expect(t.key('keyup', ' ', false, button)).toBe(false);
    expect(t.values()).toEqual([]);
    // JSDOM does not synthesize the native button click for an unhandled Enter.
    for (const repeat of [false, true]) {
      if (!t.key('keydown', 'Enter', repeat, button)) button.click();
    }
    t.key('keyup', 'Enter', false, button);
    expect(t.values()).toEqual([direction === 'up' ? '前进' : '停止']);
  });

  it('keeps cosmetic updates within the original feedback timeout and cancels the prior timer on the next tap', () => {
    const t = setup(false);
    t.up.click();
    vi.advanceTimersByTime(900);
    t.button('down').click();
    vi.advanceTimersByTime(300);
    t.update({ widget: { ...t.card.widget, title: '云台' } });
    expect(t.status()).toBe('刚按下 后退');
    vi.advanceTimersByTime(900);
    t.fixture.detectChanges();
    expect(t.status()).toBe('');
    expect(t.values()).toEqual(['前进', '后退']);
  });

  it.each([true, false])('reports only a local press for four choices or ordinary taps (momentary=%s)', momentary => {
    const t = setup(momentary, momentary ? choices.slice(0, 4) : choices);
    t.up.click(); t.fixture.detectChanges();
    expect(t.status()).toBe('刚按下 前进');
    t.update({ disabled: true });
    expect(t.up.disabled).toBe(true);
    t.update({ error: '指令发送失败' });
    expect(t.status()).toBe('');
    expect(t.fixture.nativeElement.querySelector('[role="alert"]').textContent).toContain('指令发送失败');
    expect(t.values()).toEqual(['前进']);
  });

  it.each(['label', 'device', 'offline'] as const)('never relabels a tap after a %s change', reason => {
    const t = setup(false);
    t.up.click(); t.fixture.detectChanges();
    if (reason === 'label') t.update({ field: { ...t.card.field, choices: ['升高', ...choices.slice(1)] } });
    if (reason === 'device') t.update({ controlScope: 'B' });
    if (reason === 'offline') t.update({ controlAvailable: false });
    expect(t.status()).toBe('');
    expect(t.up.classList.contains('on')).toBe(false);
    expect(t.values()).toEqual(['前进']);
  });
});
