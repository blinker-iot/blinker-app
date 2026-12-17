import { Component } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { NativeService } from '../../core/services/native.service';
import { LayouterService } from '../layouter.service';
import { WidgetButtonComponent } from '../layouter2/widgets/widget-button/widget-button';
import type { OriginalWidget } from './imported-document';
import { OriginalTileComponent } from './original-tile';

@Component({
  standalone: true,
  imports: [OriginalTileComponent],
  template: `<app-original-tile [widget]="editable" [value]="true" />
    <button type="button" class="rename" (click)="editable['t1'] = '已开启'">更名</button>
    <button type="button" class="restyle" (click)="editable.lstyle = 3">更换样式</button>`,
})
class EditingHost {
  editable: OriginalWidget = {
    type: 'btn', key: 'lamp', x: 0, y: 1, cols: 4, rows: 2, lstyle: 0, mode: 1, t0: '照明',
  };
}

describe('imported original Blinker tiles', () => {
  const globalSend = vi.fn(), vibrate = vi.fn();
  beforeEach(async () => {
    vi.clearAllMocks();
    await TestBed.configureTestingModule({
      imports: [OriginalTileComponent, EditingHost],
      providers: [
        { provide: LayouterService, useValue: { send: globalSend } },
        { provide: NativeService, useValue: { vibrate } },
      ],
    }).compileComponents();
  });
  afterEach(() => {
    TestBed.resetTestingModule();
    expect(globalSend).not.toHaveBeenCalled();
    expect(vibrate).not.toHaveBeenCalled();
  });

  function render(type: string, options: Record<string, unknown> = {}, value?: unknown, interactive = false) {
    const widget: OriginalWidget = Object.freeze({
      type, key: 'lamp', x: 0, y: 1, cols: 4, rows: 2, lstyle: 0, t0: '照明', ...options,
    });
    const fixture = TestBed.createComponent(OriginalTileComponent);
    const command = vi.fn();
    fixture.componentInstance.command.subscribe(command);
    function set(name: string, next: unknown) {
      fixture.componentRef.setInput(name, next);
      fixture.detectChanges();
    }
    fixture.componentRef.setInput('widget', widget);
    fixture.componentRef.setInput('value', value);
    set('interactive', interactive);
    return { fixture, host: fixture.nativeElement as HTMLElement, command, widget, set };
  }

  it('uses the original text and number widgets and refreshes the display without a command', () => {
    const t = render('tex', { t0: '<img src=x>', size: 900 });
    expect(t.host.querySelector('widget-text .title')?.textContent).toBe('<img src=x>');
    expect(t.host.querySelector('img')).toBeNull();
    t.set('value', false);
    expect(t.host.querySelector('widget-text .title')?.textContent).toBe('false');
    t.set('value', 0);
    expect(t.host.querySelector('widget-text .title')?.textContent).toBe('0');
    t.set('value', undefined);
    t.set('widget', { ...t.widget, type: 'num', uni: '°C' });
    expect(t.host.querySelector('widget-number .value')?.textContent).toBe('—');
    t.set('value', 0);
    expect(t.host.querySelector('widget-number .value')?.textContent).toBe('0');
    t.set('value', 18.5);
    expect(t.host.querySelector('widget-number .value')?.textContent).toBe('18.5');
    expect(t.command).not.toHaveBeenCalled();
  });

  it('fits short labels in a two-column text tile and recalculates after a live reading', () => {
    const t = render('tex', { t0: '工作模式', cols: 2, rows: 1 });
    const box = t.host.querySelector<HTMLElement>('.textbox')!;
    expect(box.style.getPropertyValue('--caption-units')).toBe('4');
    expect(box.style.getPropertyValue('--caption-size')).toBe('14px');
    t.set('value', '进水电磁阀');
    expect(box.style.getPropertyValue('--caption-units')).toBe('5');
    expect(box.querySelector('widget-text .title')?.textContent).toBe('进水电磁阀');
    expect(t.command).not.toHaveBeenCalled();
  });

  it('restores the master switch and full range display without enabling offline controls', () => {
    const t = render('btn', { mode: 1, lstyle: 1, cols: 2, rows: 2, swi: 'off' });
    expect(t.host.querySelector('widget-button .toggle-inner.off')).not.toBeNull();
    expect(t.host.querySelector('widget-button .content')?.textContent).toBe('照明');
    expect(t.host.querySelector<HTMLButtonElement>('.face')?.disabled).toBe(true);
    t.set('widget', { ...t.widget, type: 'ran', lstyle: 3, min: -10, max: 30, val: 5, clr: '#168ab2' });
    const range = t.host.querySelector<HTMLElement>('widget-range')!;
    expect(range.querySelectorAll('.jj-btn').length).toBe(2);
    expect(range.querySelector('.rangebox.full .textbox span:last-child')?.textContent).toBe('5');
    expect(range.style.getPropertyValue('--range-color')).toBe('#168ab2');
    expect(range.style.getPropertyValue('--range-percent')).toBe('37.5%');
    t.set('value', 10);
    expect(range.style.getPropertyValue('--range-percent')).toBe('50%');
    expect(t.host.querySelector<HTMLInputElement>('input[type="range"]')?.disabled).toBe(true);
    expect(t.command).not.toHaveBeenCalled();
  });

  it('updates the preview as the editor changes a widget in place', () => {
    const fixture = TestBed.createComponent(EditingHost);
    fixture.detectChanges();
    const root = fixture.nativeElement as HTMLElement;
    const command = vi.fn();
    fixture.debugElement.query(By.directive(OriginalTileComponent)).componentInstance.command.subscribe(command);
    expect(root.querySelector('widget-button .content')?.textContent).toBe('照明');
    root.querySelector<HTMLButtonElement>('.rename')!.click();
    fixture.detectChanges();
    expect(root.querySelector('widget-button .content')?.textContent).toBe('已开启');
    root.querySelector<HTMLButtonElement>('.restyle')!.click();
    fixture.detectChanges();
    expect(root.querySelector('widget-button .toggle-inner.on')).not.toBeNull();
    expect(command).not.toHaveBeenCalled();
  });

  it.each([2, 3, 6])('displays both text lines and a safe icon in text style %i', lstyle => {
    const t = render('tex', { lstyle, ico: 'fal fa-lightbulb', t1: '详情' });
    expect(t.host.querySelector('.textbox .fa-lightbulb')).not.toBeNull();
    expect(t.host.querySelector('widget-text .title')?.textContent).toBe('照明');
    expect(t.host.querySelector('.subtitle')?.textContent).toBe('详情');
    t.set('value', 0);
    expect(t.host.querySelector('widget-text .title')?.textContent).toBe('0');
    expect(t.host.querySelector('.subtitle')?.textContent).toBe('详情');
    t.set('widget', { ...t.widget, lstyle: 4 });
    expect(t.host.querySelector('.textbox .fa-lightbulb')).not.toBeNull();
    expect(t.host.querySelector('widget-text, .subtitle')).toBeNull();
  });

  it('isolates old tap/hold messages; a deliberate switch click emits one Boolean, never a device key', () => {
    const t = render('btn', { mode: 1, lstyle: 1 }, false, true);
    const original = t.fixture.debugElement.query(By.directive(WidgetButtonComponent)).componentInstance;
    original.tap({}); original.press({}); original.pressup({});
    expect(t.command).not.toHaveBeenCalled();
    const face = t.host.querySelector<HTMLButtonElement>('button.face')!;
    face.click();
    expect(t.command).toHaveBeenCalledExactlyOnceWith(true);
    expect(face.getAttribute('aria-pressed')).toBe('false');
    t.set('value', true);
    expect(face.getAttribute('aria-pressed')).toBe('true');
    face.click();
    expect(t.command).toHaveBeenLastCalledWith(false);
  });

  it('supports ordinary taps only when enabled and discards the old button on rebind', () => {
    const t = render('btn');
    expect(t.host.querySelector('fieldset')!.disabled).toBe(true);
    t.host.querySelector<HTMLButtonElement>('button.face')!.click();
    t.set('interactive', true);
    const old = t.host.querySelector<HTMLButtonElement>('button.face')!;
    old.click();
    expect(t.command).toHaveBeenCalledExactlyOnceWith(null);
    t.set('widget', { ...t.widget, key: 'other' });
    old.click();
    t.set('widget', { ...t.widget, mode: 2, cus: 'legacy custom action' });
    t.host.querySelector<HTMLButtonElement>('button.face')!.click();
    expect(t.command).toHaveBeenCalledTimes(1);
  });

  it('sends the chosen range value only at commit and rejects out-of-range or nonfinite values', () => {
    const t = render('ran', { min: -1, max: 2, step: 0.25 }, 0, true);
    const slider = t.host.querySelector<HTMLInputElement>('input[type=range]')!;
    slider.value = '1.25';
    slider.dispatchEvent(new Event('input'));
    t.fixture.detectChanges();
    expect(t.host.querySelector('widget-range .textbox')?.textContent).toContain('1.25');
    expect(t.command).not.toHaveBeenCalled();
    slider.dispatchEvent(new Event('change'));
    t.fixture.componentInstance.changeRange(3, true);
    t.fixture.componentInstance.changeRange(NaN, true);
    t.set('interactive', false);
    t.fixture.componentInstance.changeRange(0, true);
    expect(t.command).toHaveBeenCalledExactlyOnceWith(1.25);
  });

  it('forwards the original form as plain text, rejects whitespace and retires drafts on target changes', async () => {
    const t = render('inp', {}, undefined, true);
    await t.fixture.whenStable();
    const form = t.host.querySelector('widget-input form')!;
    const input = form.querySelector('input')!;
    const send = (text: string) => {
      input.value = text;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    };
    send('  ');
    send(' { "other": true } ');
    expect(t.command).toHaveBeenCalledExactlyOnceWith(' { "other": true } ');
    t.set('widget', { ...t.widget, key: 'second' });
    await t.fixture.whenStable();
    expect(t.host.querySelector('input')!.value).toBe('');
    send('late');
    expect(t.command).toHaveBeenCalledTimes(1);
  });

  it('only uses the bundled color wheel and emits a packed RGB integer', () => {
    const t = render('col', { url: 'https://invalid.example' }, 0x00ff00, true);
    expect(t.host.querySelector('img')?.getAttribute('src')).toBe('img/layouter/colorpicker.png');
    const color = t.host.querySelector<HTMLInputElement>('input[type=color]')!;
    expect(color.value).toBe('#00ff00');
    color.value = '#ff0033';
    color.dispatchEvent(new Event('change'));
    t.fixture.componentInstance.chooseColor('invalid');
    expect(t.command).toHaveBeenCalledExactlyOnceWith(0xff0033);
  });

  it('commits numeric input and steps only while enabled and valid', () => {
    const t = render('inp', { inputMode: 'number', min: -2, max: 5, step: 0.5 }, 1, true);
    const input = t.host.querySelector<HTMLInputElement>('.number-stepper input[type=number]')!;
    expect(input.value).toBe('1');
    for (const v of ['1.5', '', '6', '1.25']) {
      input.value = v;
      input.dispatchEvent(new Event('change'));
    }
    expect(t.command).toHaveBeenCalledExactlyOnceWith(1.5);
    expect(input.value).toBe('1.5');
    t.host.querySelector<HTMLButtonElement>('.number-stepper button:last-child')!.click();
    expect(t.command).toHaveBeenLastCalledWith(2);
    t.set('interactive', false);
    t.host.querySelector<HTMLButtonElement>('.number-stepper button')!.click();
    expect(t.command).toHaveBeenCalledTimes(2);
  });

  it('isolates monitor contents and shows no command input or native actions', () => {
    const t = render('deb', {}, undefined, true);
    expect(t.host.textContent).toContain('暂无调试数据');
    t.set('value', '<video src=unsafe />');
    expect(t.host.querySelector('.monitor .display')?.textContent).toBe('<video src=unsafe />');
    expect(t.host.querySelector('input,button,video,[src]')).toBeNull();
    t.set('value', false);
    expect(t.host.querySelector('.monitor .display')?.textContent).toBe('false');
    expect(t.command).not.toHaveBeenCalled();
  });

  it('renders series labels for both chart formats without inventing history', () => {
    const t = render('cha', { series: [null, { key: 'temp', label: '温度', color: 'url(unsafe)' }] });
    expect(t.host.querySelector('.series')?.textContent).toContain('温度');
    expect(t.host.innerHTML).not.toContain('unsafe');
    t.set('widget', { ...t.widget, series: [], key0: 'light', key1: 'wind', t1: '风速' });
    expect(t.host.querySelector('.series')?.textContent).toContain('照明');
    expect(t.host.querySelector('.series')?.textContent).toContain('风速');
    expect(t.host.textContent).toContain('暂无历史记录');
    expect(t.host.querySelector('canvas,svg,iframe')).toBeNull();
  });

  it('keeps the joystick, timer and tab selector read-only', () => {
    const t = render('joy', {}, undefined, true);
    expect(t.host.querySelectorAll('.joyout .direction')).toHaveLength(4);
    expect(t.host.querySelector('.joystick-box .stick')).not.toBeNull();
    t.set('widget', { ...t.widget, type: 'tim', lstyle: 1 });
    expect(t.host.querySelector('.timer .fa-alarm-clock')).not.toBeNull();
    expect(t.host.querySelector('.timer')?.textContent).toContain('照明');
    t.set('widget', { ...t.widget, type: 'tab', t1: '调光', val: '01' });
    expect(t.host.querySelector('.tab.selected')?.textContent).toContain('调光');
    expect(t.host.querySelector('fieldset')!.disabled).toBe(true);
    expect(t.host.querySelector('button,input,a')).toBeNull();
    expect(t.command).not.toHaveBeenCalled();
  });

  it.each(['img', 'vid', 'map', 'air', 'wea', 'unknown'])(
    'retains an inert placeholder without activating %s', type => {
      const t = render(type, { url: 'https://invalid.example', list: [{ url: 'https://invalid.example' }] }, undefined, true);
      expect(t.host.textContent).toContain('暂不支持预览');
      expect(t.host.querySelector('input,button,iframe,video,img,[src],a')).toBeNull();
      expect(t.command).not.toHaveBeenCalled();
    },
  );

  it('does not give the original widget an untrusted style, class or dynamic field key', () => {
    const t = render('btn', { key: '__proto__', clr: 'url(https://invalid.example)', ico: 'bad; class' }, true);
    expect(t.host.innerHTML).not.toContain('invalid.example');
    expect(t.host.innerHTML).not.toContain('bad; class');
    expect(t.fixture.componentInstance.display.key).toBe('display');
    expect(t.command).not.toHaveBeenCalled();
  });
});
