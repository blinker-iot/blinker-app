import { TestBed } from '@angular/core/testing';
import { EndpointHistory } from '../../../core/device-v2/endpoint-history';
import { TimerWidgetComponent } from './timer/timer-widget';
import type { PanelCard } from './widget-kit';

describe('Timer touch presentation preserves the existing range command boundary', () => {
  function card(value = 0): PanelCard {
    return {
      widget: { widgetId: 'saved-timer', endpointKey: 'remaining', title: '关闭延时', type: 'slider', variant: 'timer',
        grid: { x: 4, y: 3, width: 4, height: 2 },
        options: { presets: '1,5,15,30,60,120' } },
      field: { id: 1, key: 'remaining', role: 'property', valueType: 'integer', readable: true,
        writable: true, notifies: true, minimum: 0, maximum: 7200, step: 1, unit: 's' },
      value, display: String(value), draft: '', error: '', disabled: false,
    };
  }

  beforeEach(async () => {
    vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: true })));
    await TestBed.configureTestingModule({ imports: [TimerWidgetComponent] }).compileComponents();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  function running(initial: PanelCard) {
    const fixture = TestBed.createComponent(TimerWidgetComponent);
    const timer = fixture.componentInstance;
    const action = vi.fn();
    timer.act.subscribe(action);
    const update = (next: PanelCard) => {
      fixture.componentRef.setInput('card', next);
      fixture.detectChanges();
    };
    update(initial);
    return { fixture, timer, action, update };
  }

  it('keeps counting through unrelated panel refreshes and restarts from a changed reading', () => {
    const t = running(card(90));
    const finish = t.timer.finish;
    for (let i = 1; i <= 5; i++) {
      vi.advanceTimersByTime(1000);
      const next = card(90);
      next.widget.title = '关闭延时 ' + i;
      next.disabled = i === 2;
      t.update(next);
      expect(t.timer.left).toBe(90 - i);
      expect(t.timer.finish).toBe(finish);
    }
    t.update(card(0));
    expect(t.timer.left).toBe(0);
    t.update(card(90));
    expect(t.timer.left).toBe(90);
    expect(t.action).not.toHaveBeenCalled();
    t.fixture.destroy();
  });

  it('recognizes a stop and same-duration restart coalesced into one panel render', () => {
    const history = new EndpointHistory();
    const report = (seconds: number) => history.record('remaining', seconds, true);
    const refresh = () => ({ ...card(60), history: history.points('remaining') });
    report(60);
    const t = running(refresh());
    vi.advanceTimersByTime(4000);
    report(60);
    t.update(refresh());
    expect(t.timer.left).toBe(56);
    report(0);
    vi.advanceTimersByTime(1000);
    report(60);
    t.update(refresh());
    expect(t.timer.left).toBe(60);
    vi.advanceTimersByTime(1000);
    t.update(refresh());
    expect(t.timer.left).toBe(59);
    expect(t.action).not.toHaveBeenCalled();
    t.fixture.destroy();
  });

  it('does not treat a late history baseline or missing reading as proof of a restart', () => {
    const t = running(card(60));
    vi.advanceTimersByTime(2000);
    const history = [{ at: 1, value: 0 }, { at: 2, value: 60 }];
    t.update({ ...card(60), history });
    expect(t.timer.left).toBe(58);
    vi.advanceTimersByTime(1000);
    t.update({ ...card(60), history: [...history, { at: 3, value: null }, { at: 4, value: 60 }] });
    expect(t.timer.left).toBe(57);
    expect(t.action).not.toHaveBeenCalled();
    t.fixture.destroy();
  });

  it.each(['field', 'scope'] as const)('drops the old preset and restarts an equal reading on %s replacement', change => {
    const t = running({ ...card(), controlScope: 'A' });
    t.timer.start(1);
    t.update({ ...card(60), controlScope: 'A' });
    vi.advanceTimersByTime(3000);
    expect(t.timer.share).toBe(57 / 60);
    const next = { ...card(60), controlScope: change === 'scope' ? 'B' : 'A' };
    if (change === 'field') next.field.id = 2;
    t.update(next);
    expect(t.timer.left).toBe(60);
    expect(t.timer.share).toBe(60 / 7200);
    t.update({ ...next, value: 180, display: '180' });
    expect(t.timer.share).toBe(180 / 7200);
    expect(t.action).toHaveBeenCalledExactlyOnceWith({ kind: 'range', value: 60 });
    t.fixture.destroy();
  });

  it('retains six configured presets and emits their original second values without changing the layout', () => {
    const fixture = TestBed.createComponent(TimerWidgetComponent);
    const input = card();
    const saved = structuredClone(input);
    fixture.componentRef.setInput('card', input);
    fixture.detectChanges();
    const action = vi.fn();
    fixture.componentInstance.act.subscribe(action);
    const choices = [...fixture.nativeElement.querySelectorAll('.tm-p')] as HTMLButtonElement[];
    expect(choices).toHaveLength(6);
    expect(fixture.nativeElement.querySelector('.tm-presets').getAttribute('aria-label')).toBe('倒计时预设');
    expect(choices.map(choice => choice.textContent?.replace(/\s/g, ''))).toEqual(['1分钟', '5分钟', '15分钟', '30分钟', '1小时', '2小时']);
    choices[0].click();
    choices[5].click();
    expect(action).toHaveBeenNthCalledWith(1, { kind: 'range', value: 60 });
    expect(action).toHaveBeenNthCalledWith(2, { kind: 'range', value: 7200 });
    expect(input).toEqual(saved);
    fixture.destroy();
  });

  it.each([120, 300])('rejects a one-minute preset instead of rounding to another duration on step %i', step => {
    const input = card();
    input.field.step = step;
    const t = running(input);
    const choices = t.fixture.nativeElement.querySelectorAll('.tm-p') as NodeListOf<HTMLButtonElement>;
    expect(choices[0].disabled).toBe(true);
    choices[0].click();
    t.timer.start(1);
    expect(t.action).not.toHaveBeenCalled();

    // An unrelated countdown must not inherit a rejected preset's duration.
    t.update({ ...input, value: step, display: String(step) });
    expect(t.timer.share).toBe(step / 7200);
    (t.fixture.nativeElement.querySelector('.tm-x') as HTMLButtonElement).click();
    expect(t.action).toHaveBeenCalledExactlyOnceWith({ kind: 'range', value: 0 });
    t.fixture.destroy();
  });

  it('checks default presets against the current step and keeps exact choices available after a rebind', () => {
    const input = card();
    input.widget.options = {};
    input.field.step = 3600;
    const t = running(input);
    const buttons = () => [...t.fixture.nativeElement.querySelectorAll('.tm-p')] as HTMLButtonElement[];
    expect(buttons().map(button => button.disabled)).toEqual([true, true, false, false]);
    buttons()[0].click();
    t.timer.start(15);
    expect(t.action).not.toHaveBeenCalled();
    buttons()[2].click();
    expect(t.action).toHaveBeenCalledExactlyOnceWith({ kind: 'range', value: 3600 });

    t.update({ ...input, field: { ...input.field, id: 2, step: 60 } });
    expect(buttons()[0].disabled).toBe(false);
    buttons()[0].click();
    expect(t.action).toHaveBeenNthCalledWith(2, { kind: 'range', value: 900 });
    t.fixture.destroy();
  });

  it('does not start or seed progress while control is unavailable', () => {
    const t = running({ ...card(), controlAvailable: false });
    const button = t.fixture.nativeElement.querySelector('.tm-p') as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    button.click();
    t.timer.start(1);
    t.update({ ...card(60), controlAvailable: false });
    expect(t.timer.share).toBe(60 / 7200);
    expect(t.action).not.toHaveBeenCalled();
    t.fixture.destroy();
  });

  it('keeps the default preset selection and endpoint maximum clamp', () => {
    const fixture = TestBed.createComponent(TimerWidgetComponent);
    const input = card();
    input.widget.options = {};
    input.field.maximum = 3600;
    fixture.componentRef.setInput('card', input);
    fixture.detectChanges();
    expect(fixture.componentInstance.presets).toEqual([15, 30, 60, 120]);
    const action = vi.fn();
    fixture.componentInstance.act.subscribe(action);
    fixture.nativeElement.querySelector('.tm-p:last-child').click();
    expect(action).toHaveBeenCalledExactlyOnceWith({ kind: 'range', value: 3600 });
    fixture.destroy();
  });

  it.each(['ring', 'bar', 'text'] as const)('keeps the %s running state and one original cancellation command', style => {
    const fixture = TestBed.createComponent(TimerWidgetComponent);
    const input = card(90);
    input.widget.options = { ...input.widget.options, style };
    const saved = structuredClone(input);
    fixture.componentRef.setInput('card', input);
    fixture.detectChanges();
    const action = vi.fn();
    fixture.componentInstance.act.subscribe(action);
    const cancel = fixture.nativeElement.querySelector('.tm-x') as HTMLButtonElement;
    expect(cancel.getAttribute('aria-label')).toBe('取消关闭延时倒计时');
    expect(fixture.nativeElement.querySelector('.tm-presets')).toBeNull();
    cancel.click();
    expect(action).toHaveBeenCalledExactlyOnceWith({ kind: 'range', value: 0 });
    expect(input).toEqual(saved);
    fixture.destroy();
  });

  it.each([0, 90])('blocks disabled native and handler commands while value=%i', value => {
    const fixture = TestBed.createComponent(TimerWidgetComponent);
    const input = { ...card(value), disabled: true };
    const saved = structuredClone(input);
    fixture.componentRef.setInput('card', input);
    fixture.detectChanges();
    const action = vi.fn();
    fixture.componentInstance.act.subscribe(action);
    for (const button of fixture.nativeElement.querySelectorAll('button')) {
      expect(button.disabled).toBe(true);
      button.click();
    }
    fixture.componentInstance.start(5);
    fixture.componentInstance.cancel();
    expect(action).not.toHaveBeenCalled();
    expect(input).toEqual(saved);
    fixture.destroy();
  });
});
