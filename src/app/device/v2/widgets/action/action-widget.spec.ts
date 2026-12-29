import { TestBed } from '@angular/core/testing';
import type { PanelCard } from '../widget-kit';
import { ActionWidgetComponent } from './action-widget';

describe('ActionWidgetComponent command lifetime', () => {
  beforeEach(async () => {
    await TestBed.configureTestingModule({ imports: [ActionWidgetComponent] }).compileComponents();
    vi.useFakeTimers();
  });

  afterEach(() => { TestBed.resetTestingModule(); vi.useRealTimers(); });

  function create(shape: 'card' | 'circle' = 'card', hold = false) {
    const model: PanelCard = {
      widget: { widgetId: 'restart', endpointKey: 'reboot', type: 'button', variant: 'action',
        title: '重启', grid: { x: 0, y: 0, width: 4, height: 2 },
        options: { shape, hold, showCount: true, doneText: '已重启' } },
      field: { id: 1, key: 'reboot', role: 'action', valueType: 'null', readable: false, writable: true, notifies: false },
      value: null, display: '', draft: '', error: '', disabled: false, controlScope: 'device-A', controlAvailable: true,
    };
    const fixture = TestBed.createComponent(ActionWidgetComponent);
    const host: HTMLElement = fixture.nativeElement;
    const invoke = vi.fn();
    fixture.componentInstance.act.subscribe(invoke);
    function update(patch: Partial<PanelCard>) {
      fixture.componentRef.setInput('card', { ...model, ...patch });
      fixture.detectChanges();
    }
    update({});
    const button = host.querySelector('button')!;
    const pointer = (type: string) => button.dispatchEvent(new Event(type, { bubbles: true, cancelable: true }));
    const click = () => button.dispatchEvent(new MouseEvent('click', { detail: 1, bubbles: true }));
    function advance(ms: number) { vi.advanceTimersByTime(ms); fixture.detectChanges(); }
    function noSuccess() {
      expect(host.textContent).not.toMatch(/已重启|已执行|上次/);
      expect(host.querySelector('.op-count')).toBeNull();
      expect(host.classList.contains('done')).toBe(false);
    }
    return { fixture, host, button, invoke, update, pointer, click, advance, noSuccess };
  }

  it.each(['card', 'circle'] as const)('never infers %s success from time, pending or its removal', shape => {
    const t = create(shape);
    t.button.click();
    t.advance(650);
    t.noSuccess();
    t.update({ disabled: true });
    t.advance(3000);
    expect(t.host.textContent).toContain('等待响应');
    t.noSuccess();
    t.button.click();
    t.update({ disabled: false });
    t.noSuccess();
    t.advance(3000);
    t.noSuccess();
    expect(t.invoke).toHaveBeenCalledExactlyOnceWith({ kind: 'invoke' });
  });

  it.each(['指令发送失败', '指令结果未知'])('does not override the panel error %s or retry', error => {
    const t = create();
    t.button.click();
    t.update({ disabled: true });
    t.update({ error });
    expect(t.button.classList.contains('run')).toBe(false);
    t.advance(650);
    t.noSuccess();
    t.advance(2000);
    t.noSuccess();
    expect(t.invoke).toHaveBeenCalledTimes(1);
  });

  it.each(['card', 'circle'] as const)('retires the %s hold across scope changes and permits one fresh hold', shape => {
    const t = create(shape, true);
    t.pointer('pointerdown');
    t.advance(400);
    t.update({ controlScope: 'device-B' });
    expect(t.fixture.componentInstance.holding()).toBe(false);
    t.update({ controlScope: 'device-A' });
    t.advance(400);
    expect(t.invoke).not.toHaveBeenCalled();
    t.pointer('pointerdown');
    t.advance(800);
    t.advance(1000);
    t.pointer('pointerup'); t.click();
    t.noSuccess();
    expect(t.invoke).toHaveBeenCalledExactlyOnceWith({ kind: 'invoke' });
  });

  it('checks the scope again at the hold deadline even without an input refresh', () => {
    const t = create('card', true);
    t.pointer('pointerdown');
    t.fixture.componentInstance.card.controlScope = 'device-B';
    t.advance(800);
    expect(t.invoke).not.toHaveBeenCalled();
  });

  it('cancels when control is withdrawn or the window loses focus', () => {
    const t = create('card', true);
    t.pointer('pointerdown');
    t.update({ controlAvailable: false });
    expect(t.button.disabled).toBe(true);
    t.update({});
    t.advance(800);
    t.pointer('pointerdown');
    window.dispatchEvent(new Event('blur'));
    t.advance(800);
    expect(t.invoke).not.toHaveBeenCalled();
  });

  it('rejects a click from an old scope but accepts a fresh touch or keyboard activation', () => {
    const t = create();
    t.pointer('pointerdown');
    t.update({ controlScope: 'device-B' });
    t.pointer('pointerup'); t.click();
    expect(t.invoke).not.toHaveBeenCalled();
    t.pointer('pointerdown'); t.pointer('pointerup'); t.pointer('pointerleave'); t.click();
    expect(t.invoke).toHaveBeenCalledTimes(1);
    t.update({ controlScope: 'device-C' });
    t.button.click();
    expect(t.invoke).toHaveBeenCalledTimes(2);
  });

  it('guards reentrant and rapid clicks before output subscribers run', () => {
    const t = create();
    t.fixture.componentInstance.act.subscribe(() => {
      if (t.invoke.mock.calls.length === 1) t.button.click();
    });
    t.button.click(); t.button.click();
    expect(t.invoke).toHaveBeenCalledExactlyOnceWith({ kind: 'invoke' });
    t.fixture.destroy();
    vi.advanceTimersByTime(3000);
    expect(t.invoke).toHaveBeenCalledTimes(1);
  });
});
