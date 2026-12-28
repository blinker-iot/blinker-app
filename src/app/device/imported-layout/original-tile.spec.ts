import { Component } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { NativeService } from '../../core/services/native.service';
import { DeviceV2EndpointKind, DeviceV2ValueType } from '../../core/protocol/device-v2';
import { LayouterService } from '../layouter.service';
import { WidgetButtonComponent } from '../layouter2/widgets/widget-button/widget-button';
import { readOriginalDocument, type OriginalWidget } from './imported-document';
import { entriesOf, pastedDraftEntry } from './original-draft';
import { parseOriginalLayoutPaste } from './original-layout-paste';
import { acceptsOriginalCommand, canUseOriginalControl, originalField } from './original-binding';
import { OriginalTileComponent } from './original-tile';

@Component({
  standalone: true,
  imports: [OriginalTileComponent],
  template: `<app-original-tile [widget]="editable" [value]="true" />
    <button type="button" class="rename" (click)="editable['t1'] = '已开启'">更名</button>
    <button type="button" class="restyle" (click)="editable.lstyle = 3">更换样式</button>`,
})
class EditingHostComponent {
  editable: OriginalWidget = {
    type: 'btn', key: 'lamp', x: 0, y: 1, cols: 4, rows: 2, lstyle: 0, mode: 1, t0: '照明',
  };
}

describe('imported original Blinker tiles', () => {
  const globalSend = vi.fn(), vibrate = vi.fn();
  beforeEach(async () => {
    vi.clearAllMocks();
    await TestBed.configureTestingModule({
      imports: [OriginalTileComponent, EditingHostComponent],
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
    fixture.componentInstance.tileCommand.subscribe(command);
    function set(name: string, next: unknown) {
      fixture.componentRef.setInput(name, next);
      fixture.detectChanges();
    }
    fixture.componentRef.setInput('widget', widget);
    fixture.componentRef.setInput('value', value);
    set('interactive', interactive);
    return { fixture, host: fixture.nativeElement as HTMLElement, command, widget, set };
  }

  it.each([false, true].flatMap(fromOn => [
    { fromOn, peak: 12, lastMove: true },
    { fromOn, peak: 12, lastMove: false },
    { fromOn, peak: 21, lastMove: false },
  ]))('cancels a deliberate reverse drag from $fromOn (peak $peak, last move $lastMove)', ({ fromOn, peak, lastMove }) => {
    vi.useFakeTimers();
    try {
      const t = render('btn', { mode: 1, lstyle: fromOn ? 3 : 1 }, fromOn, true);
      const face = t.host.querySelector<HTMLButtonElement>('button.face')!;
      const widget = t.host.querySelector('widget-button')!;
      const pointer = (type: string, offset = 0) => {
        face.dispatchEvent(new MouseEvent(type, { clientX: 32 + (fromOn ? -offset : offset) }));
        t.fixture.detectChanges();
      };
      pointer('pointerdown');
      vi.advanceTimersByTime(310);
      pointer('pointermove', peak);
      // The browser may coalesce the final movement into pointerup.
      if (lastMove) pointer('pointermove', 4);
      pointer('pointerup', 4);
      face.dispatchEvent(new MouseEvent('click', { detail: 1 }));
      t.fixture.detectChanges();
      expect(t.command).not.toHaveBeenCalled();
      expect(widget.getAttribute('data-flight')).toBe('drag-returning');
      expect(face.getAttribute('aria-pressed')).toBe(String(fromOn));
      vi.advanceTimersByTime(351); t.fixture.detectChanges();
      expect(t.host.querySelector('.toggle-glass-lens')).toBeNull();
      face.click(); // Keyboard activation remains independent.
      expect(t.command).toHaveBeenCalledExactlyOnceWith(!fromOn);
    } finally { vi.useRealTimers(); }
  });

  it('keeps a quick tap, a new press after a cancelled drag and a committed drag distinct', () => {
    vi.useFakeTimers();
    try {
      const t = render('btn', { mode: 1, lstyle: 1 }, false, true);
      const face = t.host.querySelector<HTMLButtonElement>('button.face')!;
      const pointer = (type: string, clientX = 0) => face.dispatchEvent(new MouseEvent(type, { clientX }));
      const click = () => face.dispatchEvent(new MouseEvent('click', { detail: 1 }));
      pointer('pointerdown');
      vi.advanceTimersByTime(300);
      pointer('pointermove', 12);
      pointer('pointermove', 4);
      pointer('pointercancel');
      expect(t.command).not.toHaveBeenCalled();
      pointer('pointerdown');
      vi.advanceTimersByTime(299);
      pointer('pointermove', 12);
      pointer('pointermove', 4);
      pointer('pointerup', 4);
      click();
      expect(t.command).toHaveBeenCalledExactlyOnceWith(true);
      vi.advanceTimersByTime(1500);
      pointer('pointerdown');
      vi.advanceTimersByTime(300);
      pointer('pointermove', 12);
      pointer('pointermove', 4);
      pointer('pointermove', 21);
      pointer('pointerup', 21);
      click();
      expect(t.command).toHaveBeenCalledTimes(2);
      expect(t.command).toHaveBeenLastCalledWith(true);
    } finally { vi.useRealTimers(); }
  });

  it.each([false, true])('does not invert an external State received during a press starting at %s', fromOn => {
    vi.useFakeTimers();
    try {
      const t = render('btn', { mode: 1, lstyle: 1 }, fromOn, true);
      const face = t.host.querySelector<HTMLButtonElement>('button.face')!;
      face.dispatchEvent(new MouseEvent('pointerdown'));
      t.set('value', !fromOn);
      face.dispatchEvent(new MouseEvent('pointerup'));
      face.click();
      expect(t.command).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1500); t.fixture.detectChanges();
      expect(face.getAttribute('aria-pressed')).toBe(String(!fromOn));
      expect(t.host.querySelector('.toggle-glass-lens')).toBeNull();
      face.click(); // A new keyboard activation has its own intent.
      expect(t.command).toHaveBeenCalledExactlyOnceWith(fromOn);
    } finally { vi.useRealTimers(); }
  });

  it.each([false, true])('never settles from a saved switch default when the live %s reading drops', initial => {
    vi.useFakeTimers();
    try {
      const t = render('btn', {mode: 1, lstyle: 1, swi: initial ? 'off' : 'on'}, initial, true);
      t.set('endpoint', {id: 3, key: 'lamp', role: 'property', valueType: 'boolean', readable: true, writable: true});
      const face = () => t.host.querySelector<HTMLButtonElement>('button.face')!;
      face().click();
      t.set('awaiting', true);
      t.set('value', undefined);
      vi.advanceTimersByTime(860); t.fixture.detectChanges();
      expect(t.host.querySelector('.toggle-glass-lens')).toBeNull();
      expect(face().getAttribute('aria-pressed')).toBeNull();
      expect(face().disabled).toBe(true);
      t.set('awaiting', false);
      face().click();
      expect(t.command).toHaveBeenCalledExactlyOnceWith(!initial);
      t.set('value', !initial);
      expect(face().getAttribute('aria-pressed')).toBe(String(!initial));
    } finally { vi.useRealTimers(); }
  });

  it('keeps the legacy green default for unstyled switches and honors an explicit accent', () => {
    const t = render('btn', { mode: 1, lstyle: 1 }, true, true);
    const accent = () => t.host.querySelector<HTMLElement>('widget-button')!.style.getPropertyValue('--widget-accent');
    expect(accent()).toBe('');
    t.set('widget', { ...t.widget, clr: '#00b000' });
    expect(accent()).toBe('#00b000');
    t.set('widget', t.widget);
    expect(accent()).toBe('');
  });

  it('cancels touch previews, drops late updates on a route switch and never treats timers as State', () => {
    vi.useFakeTimers();
    try {
      const t = render('btn', { mode: 1, lstyle: 1 }, false, true);
      const lens = () => t.host.querySelector('.toggle-glass-lens');
      const old = t.host.querySelector<HTMLButtonElement>('button.face')!;
      old.dispatchEvent(new MouseEvent('pointerdown')); t.fixture.detectChanges();
      expect(lens()).not.toBeNull();
      expect(t.host.querySelector('widget-button.original-switch.toggle-on')).not.toBeNull();
      expect(old.getAttribute('aria-pressed')).toBe('false');
      expect(t.host.querySelector('.glass-sample')).toBeNull();
      old.dispatchEvent(new MouseEvent('pointercancel')); t.fixture.detectChanges();
      expect(lens()).toBeNull();
      expect(t.host.querySelector('widget-button.toggle-on')).toBeNull();
      expect(t.command).not.toHaveBeenCalled();
      old.click();
      t.set('awaiting', true); t.set('interactive', false);
      expect(lens()).not.toBeNull();
      t.set('controlScope', 'different device');
      expect(lens()).toBeNull();
      t.set('awaiting', false); t.set('interactive', true);
      old.click();
      vi.advanceTimersByTime(5000); t.fixture.detectChanges();
      expect(t.command).toHaveBeenCalledExactlyOnceWith(true);
      expect(t.host.querySelector('button.face')!.getAttribute('aria-pressed')).toBe('false');
      expect(lens()).toBeNull();
    } finally { vi.useRealTimers(); }
  });

  it('shows a read-only Dashboard slider with live data but never treats a pasted reading as current', () => {
    const t = render('sli', { dir: 'x', t0: '测试', clr: '#389BEE', min: 0, max: 100, val: 77 }, undefined, true);
    const field = { id: 1, key: 'lamp', role: 'property', valueType: 'integer', readable: true, writable: true,
      notifies: true, manifestKind: DeviceV2EndpointKind.Property, manifestType: DeviceV2ValueType.SignedInteger } as const;
    expect(originalField(t.widget, [field])).toBe(field);
    expect(originalField(t.widget, [{ ...field, readable: false }])).toBeUndefined();
    expect(originalField(t.widget, [field, field])).toBeUndefined();
    expect(originalField(t.widget, [{ ...field, valueType: 'text' }])).toBeUndefined();
    expect(canUseOriginalControl(t.widget, field)).toBe(false);
    expect(acceptsOriginalCommand(t.widget, field, 50)).toBe(false);
    t.set('endpoint', field);
    const bar = () => t.host.querySelector<HTMLElement>('.dashboard-slider')!;
    const progress = () => bar().style.getPropertyValue('--progress');
    expect(bar().querySelector('.text')?.textContent).toBe('测试');
    expect(bar().querySelector('.value')?.textContent).toBe('—');
    expect(progress()).toBe('0%');
    t.set('value', 25);
    expect(progress()).toBe('25%');
    expect(bar().querySelector('.activebar .value')?.textContent).toBe('25');
    t.set('widget', { ...t.widget, dir: 'y', min: -25, max: 75 });
    expect(bar().classList.contains('vertical')).toBe(true);
    expect(progress()).toBe('50%');
    t.set('value', 0);
    expect(bar().querySelector('.value')?.textContent).toBe('0');
    t.set('value', 135);
    expect(progress()).toBe('100%');
    expect(bar().querySelector('.value')?.textContent).toBe('135');
    t.set('value', undefined);
    expect(bar().querySelector('.value')?.textContent).toBe('—');
    expect(progress()).toBe('0%');
    expect(t.host.querySelector('input, button, widget-range')).toBeNull();
    expect(t.fixture.componentInstance.enabled).toBe(false);
    bar().click();
    expect(t.command).not.toHaveBeenCalled();
  });

  it('provides contrast on plain boards without recoloring the original 2.0 document', () => {
    const t = render('tex', { clr: '#FFF', bg: 2 });
    const tile = t.fixture.componentInstance;
    expect(tile.captionColor).toBe('var(--plain-caption-ink, #FFFFFF)');
    expect(tile.textColor).toBe('#FFFFFF');
    expect(t.widget['clr']).toBe('#FFF');
    t.set('widget', { ...t.widget, clr: 0xf6f6f7 });
    expect(tile.captionColor).toBe('var(--plain-caption-ink, #f6f6f7)');
    t.set('widget', { ...t.widget, clr: '#155499' });
    expect(tile.captionColor).toBe('#155499');
    t.set('widget', { ...t.widget, clr: undefined });
    expect(tile.captionColor).toBeUndefined();
  });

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

  it.each([
    [1.15, '1.15'], [0.29, '0.29'], [-1.1, '-1.1'], [Math.fround(23.4), '23.4'],
    [32.375, '32.38'], [-32.375, '-32.38'], [999.999, '1000'],
    [0, '0'], [-0.004, '0'], [1e-7, '0'],
  ] as const)('rounds the displayed reading %s without changing its sample or unit', (value, expected) => {
    const t = render('num', { lstyle: 1, t0: '温度', uni: '°C' }, value);
    expect(t.host.querySelector('widget-number .value')?.textContent).toBe(expected);
    expect(t.host.querySelector('widget-number .unit')?.textContent).toBe('°C');
    expect(t.host.querySelector('fieldset')?.classList.contains('long-reading')).toBe(false);
    expect(t.fixture.componentInstance.readingLength).toBe(expected.length);
    expect(t.fixture.componentInstance.display.val).toBe(value);
    expect(t.command).not.toHaveBeenCalled();
  });

  it('keeps a cleared unit and exact gauge position when rounding the caption', () => {
    const t = render('num', { lstyle: 4, uni: '', min: 0, max: 100 }, 32.375);
    t.set('endpoint', { id: 1, key: 'lamp', role: 'property', valueType: 'number', readable: true, unit: '°C' });
    expect(t.host.querySelector('.gauge-value')?.textContent).toBe('32.38');
    expect(t.host.querySelector('.gauge .amount')?.getAttribute('stroke-dasharray')).toBe('32.375 100');
    expect(t.host.querySelector('widget-number .label2')?.textContent).toBe('');
    t.set('value', undefined);
    expect(t.host.querySelector('.gauge-value')?.textContent).toBe('—');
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

  it('keeps the master ZIPSON button caption when converted to a switch, unless an on-label is set', () => {
    // First button of Blinker master IeconfigPage.default. Switching modes
    // in the original editor changed only mode, retaining the default t1.
    const zipson = '{¨dashboard¨|{¨type¨¨btn¨¨ico¨¨fal fa-power-off¨¨mode¨É¨t0¨¨点我开关灯¨¨t1¨¨文本2¨¨bg¨É¨cols¨Ë¨rows¨Ë¨key¨¨btn-abc¨´x´Ï´y´Ê¨speech¨|÷¨lstyle¨É}÷}';
    const { widget } = pastedDraftEntry(parseOriginalLayoutPaste(zipson).document.dashboard[0]);
    const t = render('btn', { ...widget, mode: 1 }, false);
    const caption = () => t.host.querySelector('widget-button .content')?.textContent;
    const face = t.host.querySelector<HTMLButtonElement>('button.face')!;
    expect(caption()).toBe('点我开关灯');
    t.set('value', true);
    expect(face.getAttribute('aria-pressed')).toBe('true');
    expect(face.getAttribute('aria-label')).toBe('点我开关灯');
    expect(caption()).toBe('点我开关灯');
    expect(t.widget['t1']).toBe('文本2');
    for (const source of [{ t1: ' 文本2 ' }, { t1: '文本 ２' }, { t1: undefined, tex1: '文本2' }, { t1: '' }]) {
      t.set('widget', { ...t.widget, ...source });
      expect(caption()).toBe('点我开关灯');
    }
    t.set('widget', { ...t.widget, t1: undefined, tex1: '通电' });
    expect(caption()).toBe('通电');
    t.set('widget', { ...t.widget, t1: '文本2号灯已开启' });
    expect(caption()).toBe('文本2号灯已开启');
    t.set('value', false);
    expect(caption()).toBe('点我开关灯');
    t.set('widget', { ...t.widget, type: 'tex', lstyle: 2 });
    expect(t.host.querySelector('.subtitle')?.textContent).toBe('文本2');
    expect(t.command).not.toHaveBeenCalled();
  });

  it.each([
    { type: 'btn ', t1: '文本2', swi: 'on', bound: false },
    { type: 'btn', t1: '文本2\u200c', swi: 'off', bound: true },
  ])('hides the imported switch placeholder without changing its binding (bound=$bound)', ({ type, t1, swi, bound }) => {
    // Direct imports retain swi. A pasted draft deliberately discards it.
    const row = { type, key: 'lamp', mode: 1, swi, t0: '温室灯', t1, x: 0, y: 0, cols: 2, rows: 2, lstyle: 0 };
    const doc = readOriginalDocument({ format: 'layouter', data: JSON.stringify({ dashboard: [row] }) })!;
    const [{ widget }] = entriesOf(doc);
    const lamp = { id: 1, key: 'lamp', role: 'property', valueType: 'boolean', value: true,
      readable: true, writable: true, notifies: true,
      manifestKind: DeviceV2EndpointKind.Property, manifestType: DeviceV2ValueType.Boolean } as const;
    const field = originalField(widget, [lamp]);
    expect(field).toBe(bound ? lamp : undefined);
    const t = render(widget.type, widget, field?.value, !!field && canUseOriginalControl(widget, field));
    t.set('endpoint', field);
    const face = t.host.querySelector<HTMLButtonElement>('button.face')!;
    expect(face.disabled).toBe(!bound);
    expect(face.getAttribute('aria-pressed')).toBe('true');
    expect(t.host.querySelector('widget-button .content')?.textContent).toBe('温室灯');
    expect(face.getAttribute('aria-label')).toBe('温室灯');
    expect(doc.dashboard[0]).toEqual(row);
    expect(t.widget['t1']).toBe(t1);
    expect(t.command).not.toHaveBeenCalled();
  });

  it('updates the preview as the editor changes a widget in place', () => {
    const fixture = TestBed.createComponent(EditingHostComponent);
    fixture.detectChanges();
    const root = fixture.nativeElement as HTMLElement;
    const command = vi.fn();
    fixture.debugElement.query(By.directive(OriginalTileComponent)).componentInstance.tileCommand.subscribe(command);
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

  it('updates a disabled editor preview in place as the key and limits change', () => {
    const t = render('ran', { min: 0, max: 100, step: 1 }, 20);
    const preview = t.host.querySelector('widget-range')!;
    const slider = t.host.querySelector<HTMLInputElement>('input[type=range]')!;
    t.set('widget', { ...t.widget, key: 'level', max: 50 });
    expect(t.host.querySelector('widget-range')).toBe(preview);
    expect(t.host.querySelector('input[type=range]')).toBe(slider);
    expect(slider.max).toBe('50');
    expect(slider.disabled).toBe(true);
    expect(t.command).not.toHaveBeenCalled();
  });

  const level = { id: 1, key: 'lamp', role: 'property', valueType: 'number', readable: true, writable: true,
    manifestKind: DeviceV2EndpointKind.Property, manifestType: DeviceV2ValueType.Float64,
    minimum: 0, maximum: 100, step: 1 };

  it('labels both slider layers with the precise reading while only sending a bounded number', () => {
    const t = render('ran', { lstyle: 3, t0: '调温', min: -5, max: 5, step: 2.5, uni: '°C' }, 5.875, true);
    t.set('endpoint', { ...level, minimum: -5, maximum: 6, step: 2.5, unit: '°C' });
    const input = t.host.querySelector<HTMLInputElement>('input[type=range]')!;
    const check = (expected: string) => {
      const values = t.host.querySelectorAll('widget-range .textbox span:last-child');
      expect(Array.from(values, node => node.textContent)).toEqual([expected, expected]);
      expect(input.getAttribute('aria-valuetext')).toBe(expected);
      expect(input.getAttribute('aria-label')).toBe('调温');
    };
    expect(input.max).toBe('5');
    expect(input.value).toBe('5');
    check('5.875°C');
    input.value = '0';
    input.dispatchEvent(new Event('input'));
    t.fixture.detectChanges();
    check('0°C');
    input.dispatchEvent(new Event('change'));
    t.fixture.detectChanges();
    expect(t.command).toHaveBeenCalledExactlyOnceWith(0);
    check('5.875°C');
    t.set('value', -2.5);
    check('-2.5°C');
  });

  it('keeps legacy sliders unitless unless they declare a unit, including an explicit blank override', () => {
    const t = render('ran', { min: 10, max: 40 }, 21.5);
    t.set('endpoint', { ...level, unit: '°C' });
    const value = () => t.host.querySelector('widget-range .textbox span:last-child')?.textContent;
    expect(value()).toBe('21.5');
    expect(t.host.querySelector('input[type=range]')?.getAttribute('aria-valuetext')).toBeNull();
    t.set('widget', { ...t.widget, unit: '°F' });
    expect(value()).toBe('21.5°F');
    t.set('widget', { ...t.widget, unit: '°F', uni: '' });
    expect(value()).toBe('21.5');
  });

  it.each(['ran', 'inp'])('keeps the active %s draft through a new reading until a single explicit commit', type => {
    const t = render(type, { inputMode: 'number' }, 20, true);
    t.set('endpoint', level);
    const selector = type === 'ran' ? 'input[type=range]' : 'input[type=number]';
    const input = t.host.querySelector<HTMLInputElement>(selector)!;
    input.focus();
    input.value = '75';
    input.dispatchEvent(new Event('input'));
    t.fixture.detectChanges();
    t.set('value', 23);
    expect(t.host.querySelector(selector)).toBe(input);
    expect(document.activeElement).toBe(input);
    expect(input.value).toBe('75');
    if (type === 'ran') expect(t.host.querySelector('widget-range .textbox')?.textContent).toContain('75');
    expect(t.command).not.toHaveBeenCalled();
    input.dispatchEvent(new Event('change'));
    input.blur();
    t.fixture.detectChanges();
    expect(t.command).toHaveBeenCalledExactlyOnceWith(75);
    expect(input.value).toBe('23');
    t.set('value', 48);
    expect(input.value).toBe('48');
  });

  it.each([['ran', 'pointercancel'], ['inp', 'blur'], ['inp', 'change']])(
    'restores the latest reading on %s %s without submitting a cancelled or invalid draft', (type, event) => {
      const t = render(type, { inputMode: 'number' }, 20, true);
      t.set('endpoint', level);
      const selector = type === 'ran' ? 'input[type=range]' : 'input[type=number]';
      const input = t.host.querySelector<HTMLInputElement>(selector)!;
      input.value = type === 'ran' ? '0' : '';
      input.dispatchEvent(new Event('input'));
      t.set('value', 23);
      expect(input.value).toBe(type === 'ran' ? '0' : '');
      input.dispatchEvent(new Event(event));
      t.fixture.detectChanges();
      expect(input.value).toBe('23');
      t.set('value', 47);
      expect(input.value).toBe('47');
      expect(t.command).not.toHaveBeenCalled();
    });

  it.each(['ran', 'inp'])('retires a pending %s draft on a control handoff and ignores a late change', type => {
    const t = render(type, { inputMode: 'number' }, 20, true);
    t.set('endpoint', level);
    t.set('controlScope', 'cloud');
    const selector = type === 'ran' ? 'input[type=range]' : 'input[type=number]';
    const stale = t.host.querySelector<HTMLInputElement>(selector)!;
    stale.value = '75';
    stale.dispatchEvent(new Event('input'));
    t.fixture.detectChanges();
    t.set('controlScope', 'ble');
    const active = t.host.querySelector<HTMLInputElement>(selector)!;
    expect(active).not.toBe(stale);
    expect(active.value).toBe('20');
    stale.dispatchEvent(new Event('change'));
    expect(t.command).not.toHaveBeenCalled();
  });

  it.each(['ran', 'inp'])('rejects a synchronous %s commit during removal of the previous control', type => {
    const t = render(type, { inputMode: 'number' }, 20, true);
    t.set('endpoint', level);
    t.set('controlScope', 'cloud');
    const stale = t.host.querySelector<HTMLInputElement>('input')!;
    const fieldset = stale.closest('fieldset')!;
    stale.focus();
    stale.value = '75';
    stale.dispatchEvent(new Event('input'));
    const remove = fieldset.remove.bind(fieldset);
    let duringRemoval = false;
    // Chromium may commit the focused control as removal starts,
    // before Angular has disposed its listeners. jsdom omits this step.
    const spy = vi.spyOn(fieldset, 'remove').mockImplementation(() => {
      duringRemoval = stale.isConnected;
      stale.dispatchEvent(new Event('change'));
      stale.dispatchEvent(new Event('blur'));
      remove();
    });
    try { t.set('controlScope', 'ble'); } finally { spy.mockRestore(); }
    expect(duringRemoval).toBe(true);
    expect(t.command).not.toHaveBeenCalled();
    const next = t.host.querySelector<HTMLInputElement>('input')!;
    expect(next).not.toBe(stale);
    next.value = '42';
    next.dispatchEvent(new Event('change'));
    expect(t.command).toHaveBeenCalledExactlyOnceWith(42);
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

  it('keeps the original slot keys, shows only exact matches and never sends commands from a chart', () => {
    const t = render('cha', { series: [null, { key: 'temp', label: '温度' }], key2: 'humi', t2: '湿度' });
    const lookup = (key: string) => key === 'temp' ? { points: [{ at: 2000, value: 23 }], unit: '°C', scope: 't' }
      : key === 'humi' ? { points: [{ at: 3000, value: 61 }], unit: '%', scope: 'h' } : undefined;
    t.set('chartLookup', lookup);
    expect(t.host.textContent).toContain('23°C');
    t.host.querySelectorAll<HTMLButtonElement>('.series button')[1].click();
    t.fixture.detectChanges();
    expect(t.host.textContent).toContain('61%');
    t.set('widget', { ...t.widget, key1: ' temp ' });
    expect(t.host.querySelector('svg')).toBeNull();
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

  it('overlays individual chart fields by slot and leaves later imported groups read-only', () => {
    const series = Object.freeze([
      Object.freeze({ key: 'temperature', label: '温度', color: '#112233' }),
      Object.freeze({ key: 'pressure', label: '气压', color: '#223344' }),
      Object.freeze({ key: 'humidity', color: '#334455' }),
      Object.freeze({ key: 'wind', label: '风速', color: '#445566' }),
    ]);
    const t = render('cha', { series, t0: undefined });
    const labels = () => Array.from(t.host.querySelectorAll('.series span:not(.period)'), el => el.textContent);
    expect(labels()).toEqual(['温度', '气压', 'humidity', '风速']);
    t.set('widget', { ...t.widget, key0: '', t1: '当地气压', clr1: '#123abc',
      key2: 'relative', key3: '', t3: '只读', clr3: '#000000' });
    expect(labels()).toEqual(['当地气压', 'relative', '风速']);
    expect(t.fixture.componentInstance.series.map(item => item.color)).toEqual(['#123abc', '#334455', '#445566']);
    t.set('widget', { ...t.widget, t0: '', clr: '', t1: '', key2: '' });
    expect(labels()).toEqual(['', '', '风速']);
    expect(t.fixture.componentInstance.series[0].color).not.toBe('#112233');
    t.set('widget', { ...t.widget, series: [series[0]], key2: 'added', t2: '新增组', clr2: '#456789' });
    expect(labels()).toEqual(['温度', '新增组']);
    expect(t.fixture.componentInstance.series[1].color).toBe('#456789');
    expect(t.command).not.toHaveBeenCalled();
  });

  it('keeps cleared tab labels and icons empty without shifting later selection bits', () => {
    const t = render('tab', { t0: '', tex: '旧文本', ico: '', icon: 'fal fa-font', t1: '调光', val: '01' });
    expect(t.host.querySelectorAll('.tab')).toHaveLength(1);
    expect(t.host.querySelector('.tab.selected')?.textContent).toContain('调光');
    expect(t.host.textContent).not.toContain('旧文本');
    expect(t.host.querySelector('.fa-font')).toBeNull();
    expect(t.command).not.toHaveBeenCalled();
  });

  it('keeps the joystick, timer and tab selector read-only', () => {
    const t = render('joy', {}, undefined, true);
    expect(t.host.querySelector('.joyout img')?.getAttribute('src')).toBe('img/layouter/joyout.png');
    expect(t.host.querySelector('.joystick-box .stick')).not.toBeNull();
    t.set('widget', { ...t.widget, type: 'tim', lstyle: 1 });
    expect(t.host.querySelector('.timer .fa-alarm-clock')).not.toBeNull();
    expect(t.host.querySelector('.timer')?.textContent).toContain('照明');
    t.set('value', '010');
    expect(t.host.querySelector('.timer .has-task')).not.toBeNull();
    t.set('value', '000');
    expect(t.host.querySelector('.timer .has-task')).toBeNull();
    t.set('value', undefined);
    t.set('widget', { ...t.widget, type: 'tab', t1: '调光', val: '01' });
    expect(t.host.querySelector('.tab.selected')?.textContent).toContain('调光');
    expect(t.host.querySelector('fieldset')!.disabled).toBe(true);
    expect(t.host.querySelector('button,input,a')).toBeNull();
    expect(t.command).not.toHaveBeenCalled();
  });

  it.each([0, 1, 2, 3, 4])('preserves button style %i between a live display and a disabled editor preview', lstyle => {
    const t = render('btn', { mode: 1, lstyle, t1: '已开启', ico: 'fad fa-arrow-alt-up r45', clr: '#45a343' }, true, true);
    const rendered = () => t.host.querySelector('widget-button .btnbox')!;
    const before = rendered().innerHTML;
    const toggle = lstyle === 1 || lstyle === 3;
    expect(!!rendered().querySelector('.toggle-inner.on')).toBe(toggle);
    expect(!!rendered().querySelector('.fa-arrow-alt-up.r45')).toBe(!toggle);
    expect(!!rendered().querySelector('.content')).toBe(lstyle < 3);
    t.set('interactive', false);
    expect(rendered().innerHTML).toBe(before);
    t.host.querySelector<HTMLButtonElement>('button.face')!.click();
    expect(t.command).not.toHaveBeenCalled();
  });

  it('honours font sizes, numeric icon glyphs and explicitly cleared fields in classic style previews', () => {
    const t = render('tex', { lstyle: 3, t0: '', tex: 'old text', ico: 'iconfont icon-n4', size: '32px' });
    expect(t.host.querySelector('.textbox .original-icons.icon-n4')).not.toBeNull();
    expect(t.host.querySelector('.title')?.textContent).toBe('');
    expect(t.host.querySelector<HTMLElement>('.textbox')!.style.getPropertyValue('--caption-size')).toBe('32px');
    t.set('widget', { ...t.widget, ico: '', icon: 'fal fa-question', size: 8 });
    expect(t.host.querySelector('.textbox i')).toBeNull();
    expect(t.host.querySelector<HTMLElement>('.textbox')!.style.getPropertyValue('--caption-size')).toBe('8px');
    t.set('widget', { ...t.widget, type: 'num', lstyle: 0, ico: 'iconfont icon-n6' });
    expect(t.host.querySelector('.icon-n6')).toBeNull();
    t.set('widget', { ...t.widget, type: 'num', lstyle: 1 });
    expect(t.host.querySelector('.numbox1 .original-icons.icon-n4')).not.toBeNull();
  });

  it('shows an empty bound reading once without duplicating its title or hiding genuine old text', () => {
    const t = render('tex', { lstyle: 6, t0: '状态', t1: '状态' });
    const title = () => t.host.querySelector('widget-text .title')?.textContent;
    expect(title()).toBe('状态');
    t.set('endpoint', { id: 1, role: 'property', key: 'lamp', valueType: 'boolean', readable: true });
    expect(title()).toBe('—');
    expect(t.host.querySelector('.subtitle')?.textContent).toBe('状态');
    t.set('value', false);
    expect(title()).toBe('false');
    t.set('value', undefined);
    t.set('widget', { ...t.widget, t0: '缺水', t1: '状态' });
    expect(title()).toBe('缺水');
    expect(t.command).not.toHaveBeenCalled();
  });

  it('uses exact digits for 64-bit counts in both data and text widgets', () => {
    const count = BigInt('18446744073709551615');
    const t = render('num', { lstyle: 4, uni: '次', val: '18446744073709551615' });
    expect(t.host.querySelector('.gauge-value')?.textContent).toBe('18446744073709551615');
    t.set('value', count);
    expect(t.host.querySelector('.gauge-value')?.textContent).toBe('18446744073709551615');
    expect(t.host.querySelector('fieldset')?.classList.contains('long-reading')).toBe(true);
    expect(t.host.querySelector('.gauge .amount')?.getAttribute('stroke-dasharray')).toBe('100 100');
    t.set('value', BigInt('-9223372036854775808'));
    expect(t.host.querySelector('.gauge-value')?.textContent).toBe('-9223372036854775808');
    expect(t.host.querySelector('.gauge .amount')?.getAttribute('stroke-dasharray')).toBe('0 100');
    t.set('widget', { ...t.widget, type: 'tex', lstyle: 6, cols: 8 });
    expect(t.host.querySelector('.title')?.textContent).toBe('-9223372036854775808');
    expect(t.command).not.toHaveBeenCalled();
  });

  it.each([2, 3, 4, 5])('inherits a sensor scale and unit only when omitted in dial %i', lstyle => {
    const t = render('num', { lstyle, step: 0 }, -20);
    const field = { id: 1, key: 'lamp', role: 'property', valueType: 'number', readable: true,
      writable: false, minimum: -50, maximum: -10, unit: '°C' };
    const gauge = () => t.host.querySelector('.gauge .amount')!.getAttribute('stroke-dasharray');
    t.set('endpoint', field);
    expect(gauge()).toBe('75 100');
    expect(t.host.textContent).toContain('°C');
    t.set('endpoint', { ...field, unit: '℃' });
    expect(t.host.textContent).toContain('℃');
    t.set('widget', { ...t.widget, uni: '', min: -60, max: 20 });
    expect(gauge()).toBe('50 100');
    expect(t.host.textContent).not.toContain('℃');
    t.set('widget', { ...t.widget, unit: '度', max: 40 });
    t.set('value', 10);
    expect(gauge()).toBe('25 100');
    expect(t.host.textContent).toContain('度');
    expect(t.command).not.toHaveBeenCalled();
  });

  it.each([2, 3, 4, 5])('shows a bounded original number dial in style %i without creating any test reading', lstyle => {
    const t = render('num', { lstyle, min: -10, max: 30, uni: '°C', clr: '#0a88f0' });
    const gauge = () => t.host.querySelector('.gauge .amount')!;
    expect(gauge().getAttribute('stroke-dasharray')).toBe('0 100');
    expect(gauge().getAttribute('stroke')).toBe('#0a88f0');
    expect(t.host.textContent).toContain('—');
    expect(t.host.textContent).toContain('°C');
    t.set('value', 10);
    expect(gauge().getAttribute('stroke-dasharray')).toBe('50 100');
    t.set('value', 100);
    expect(gauge().getAttribute('stroke-dasharray')).toBe('100 100');
    expect(t.host.textContent).toContain('100');
    expect(t.command).not.toHaveBeenCalled();
  });

  it.each([0, 1, 2, 3])('keeps the original brightness bar only on the labelled color picker styles (%i)', lstyle => {
    const t = render('col', { lstyle }, [1, 2, 3, 51]);
    expect(!!t.host.querySelector('.color-box img.full')).toBe(lstyle >= 2);
    expect(!!t.host.querySelector('.brightness')).toBe(lstyle < 2);
    if (lstyle < 2) {
      const track = t.host.querySelector<HTMLElement>('.brightness .track')!;
      expect(track.style.getPropertyValue('--rgb')).toBe('#010203');
      expect(track.querySelector('span')!.style.left).toBe('20%');
    }
    expect(t.command).not.toHaveBeenCalled();
  });

  it('shows the lab video slot as a local still only, ignoring runtime URLs and clicks', () => {
    const t = render('vid', { key: 'video', str: 'mjpg', url: 'assets/img/bg/3.jpg' }, 'https://invalid.example', true);
    const image = t.host.querySelector('img')!;
    expect(image.getAttribute('src')).toBe('assets/img/bg/3.jpg');
    expect(t.host.querySelector('video,source,iframe,button,a')).toBeNull();
    image.click();
    t.set('value', 'assets/img/bg/2.jpg');
    expect(t.host.querySelector('img')?.getAttribute('src')).toBe('assets/img/bg/3.jpg');
    for (const url of ['https://invalid.example', 'assets/img/bg/../bg/3.jpg', 'assets/img/bg/3.jpg?x']) {
      t.set('widget', { ...t.widget, url });
      expect(t.host.querySelector('[src],video,iframe,a,button')).toBeNull();
    }
    expect(t.command).not.toHaveBeenCalled();
  });

  it('renders only the selected bundled image and never activates imported URLs', () => {
    const list = [{ url: 'https://invalid.example/1.png' }, { url: 'assets/img/bg/f1.jpg' }];
    const t = render('img', { list, img: 1 }, undefined, true);
    expect(t.host.querySelector('img')?.getAttribute('src')).toBe('assets/img/bg/f1.jpg');
    expect(t.host.innerHTML).not.toContain('invalid.example');
    for (const value of [0, -1, 5, '1/../image', 1.2]) {
      t.set('value', value);
      expect(t.host.querySelector('img,[src],a,button')).toBeNull();
    }
    t.set('widget', { ...t.widget, list: [{ url: 'assets/img/bg/1.jpg?redirect=https://invalid.example' }] });
    t.set('value', 0);
    expect(t.host.querySelector('[src]')).toBeNull();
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
