import { ChangeDetectionStrategy, Component, DoCheck, EventEmitter, Input, Output } from '@angular/core';
import { NativeService } from '../../core/services/native.service';
import { LayouterService } from '../layouter.service';
import { WidgetButtonComponent } from '../layouter2/widgets/widget-button/widget-button';
import { WidgetInputComponent } from '../layouter2/widgets/widget-input/widget-input';
import { WidgetNumberComponent } from '../layouter2/widgets/widget-number/widget-number';
import { WidgetRangeComponent } from '../layouter2/widgets/widget-range/widget-range';
import { WidgetTextComponent } from '../layouter2/widgets/widget-text/widget-text';
import { normalizeTextWidgetFontSize } from '../layouter2/widgets/widget-text/widget-text-layout';
import type { OriginalWidget } from './imported-document';

const SPECIAL = new Map([
  ['map', ['地图', 'fal fa-map']], ['vid', ['视频', 'fal fa-video']],
  ['img', ['图片', 'fal fa-image']], ['wea', ['天气', 'fal fa-cloud-sun']],
  ['air', ['空气质量', 'fal fa-wind']],
]);

function text(value: unknown): string {
  return typeof value === 'string' ? value.slice(0, 160).trim() : '';
}

function numeric(value: unknown): number | undefined {
  const n = typeof value === 'string' && value.length <= 40 && value.trim() ? Number(value) : value;
  return typeof n === 'number' && Number.isFinite(n) ? n : undefined;
}

function reading(value: unknown): string {
  if (typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) return String(value);
  return text(value);
}

function rgb(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 0xffffff) {
    return '#' + value.toString(16).padStart(6, '0');
  }
  const hex = text(value).replace(/^#/, '');
  if (/^[a-f0-9]{6}$/i.test(hex)) return '#' + hex;
  if (/^[a-f0-9]{3}$/i.test(hex)) return '#' + hex.replace(/./g, '$&$&');
  return undefined;
}

function icon(value: unknown): string {
  const name = text(value);
  return /^(?:fa[slrbtd]?|fa-(?:light|regular|solid|brands|duotone|thin)) fa-[a-z0-9-]{1,48}$/.test(name)
    ? name : 'fal fa-circle';
}

function chartSeries(w: OriginalWidget) {
  const colors = ['#389bee', '#ef984a', '#34b88d'];
  const sources: unknown[] = Array.isArray(w['series']) && w['series'].length
    ? w['series'].slice(0, 16)
    : [0, 1, 2].map(i => ({
      key: w['key' + i], label: w['t' + i], color: w['clr' + (i || '')],
    }));
  return sources.flatMap((source, i) => {
    if (!source || typeof source !== 'object' || Array.isArray(source)) return [];
    const item = source as Record<string, unknown>;
    const key = text(item['key']);
    return key ? [{ label: text(item['label']) || key, color: rgb(item['color']) ?? colors[i % 3] }] : [];
  });
}

// The original widgets receive a fresh, local display model. Even a legacy
// gesture fired by the platform cannot reach an active editor or device.
@Component({
  selector: 'app-original-tile',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.Eager,
  imports: [WidgetTextComponent, WidgetNumberComponent, WidgetButtonComponent,
    WidgetRangeComponent, WidgetInputComponent],
  viewProviders: [
    { provide: LayouterService, useValue: Object.freeze({ send: () => {} }) },
    { provide: NativeService, useValue: Object.freeze({ vibrate: () => {} }) },
  ],
  templateUrl: './original-tile.html',
  styleUrls: ['./original-tile.scss'],
})
export class OriginalTileComponent implements DoCheck {
  @Input({ required: true }) widget!: OriginalWidget;
  @Input() value: unknown;
  @Input() interactive = false;
  @Output() readonly command = new EventEmitter<unknown>();

  readonly displayDevice = { data: { display: {} } };
  type = '';
  label = '';
  placeholder = '';
  placeholderIcon = '';
  subtitle = '';
  textColor?: string;
  captionUnits = 1;
  captionCols = 1;
  showTextIcon = false;
  numericInput = false;
  timerLabel = '';
  monitor = '';
  series: { label: string; color: string }[] = [];
  tabs: { label: string; icon: string; selected: boolean }[] = [];
  on = false;
  toggle = false;
  enabled = false;
  min = 0;
  max = 100;
  step = 1;
  color = '#389bee';
  binding = '';
  display = {
    key: 'display', lstyle: 0, t0: '', ico: '', clr: '', align: '', size: 14,
    val: '—' as number | string, uni: '', min: 0, max: 100, swi: 'off', mode: 0,
  };

  private previous: unknown[] = [];

  ngDoCheck(): void {
    const w = this.widget;
    // The layout editor changes individual properties on the same widget.
    // Observe just the consumed scalars, never serialize a whole imported record.
    const inputs = [this.value, this.interactive, w?.type, w?.key, w?.lstyle, w?.cols, w?.['t0'],
      w?.['t1'], w?.['tex'], w?.['text'], w?.['mode'], w?.['swi'], w?.['switch'],
      w?.['min'], w?.['max'], w?.['step'], w?.['clr'], w?.['col'], w?.['color'],
      w?.['val'], w?.['value'], w?.['ico'], w?.['icon'], w?.['align'], w?.['size'], w?.['uni'], w?.['unit'],
      w?.['tex1'], w?.['inputMode'], w?.['series'], w?.['clr1'], w?.['clr2'], w?.['key0'], w?.['key1'], w?.['key2'],
      w?.['ico1'], w?.['ico2'], w?.['ico3'], w?.['ico4'], w?.['t2'], w?.['t3'], w?.['t4'],
      w?.['icon1'], w?.['icon2'], w?.['icon3'], w?.['icon4'], w?.['tex2'], w?.['tex3'], w?.['tex4']];
    if (inputs.length === this.previous.length && inputs.every((v, i) => Object.is(v, this.previous[i]))) return;
    this.previous = inputs;
    this.type = text(w?.type);
    const key = text(w?.key);
    this.label = text(w?.['t0']) || text(w?.['tex']) || text(w?.['text']) || key || '未命名组件';
    [this.placeholder, this.placeholderIcon] = SPECIAL.get(this.type) || ['未知组件', 'fal fa-layer-group'];
    this.numericInput = this.type === 'inp' && w['inputMode'] === 'number';
    this.timerLabel = text(w?.['t0']) || '定时任务';
    this.subtitle = text(w?.['t1']) || text(w?.['tex1']);
    this.showTextIcon = !!text(w?.['ico'] ?? w?.['icon']);
    this.textColor = rgb(w?.['clr'] ?? w?.['col'] ?? w?.['color']);
    this.monitor = this.type === 'deb' ? reading(this.value ?? w['val'] ?? w['value']) : '';
    this.series = this.type === 'cha' ? chartSeries(w) : [];
    const mask = text(this.value ?? w?.['val']);
    this.tabs = this.type === 'tab' ? [0, 1, 2, 3, 4].flatMap(i => {
      const suffix = i || '';
      const symbol = text(w['ico' + suffix] ?? w['icon' + suffix]);
      const label = text(w['t' + i]) || text(w['tex' + suffix]);
      return symbol || label ? [{ icon: icon(symbol), label, selected: mask[i] === '1' }] : [];
    }) : [];
    const mode = numeric(w?.['mode']) ?? 0;
    this.toggle = mode === 1;
    const state = this.value ?? w?.['swi'] ?? w?.['switch'];
    this.on = state === true || state === 'on' || state === 1;
    if (this.type === 'btn' && this.toggle && this.on) this.label = text(w?.['t1']) || this.label;
    const min = numeric(w?.['min']) ?? 0, max = numeric(w?.['max']) ?? 100;
    const step = numeric(w?.['step']) ?? 1;
    const validRange = min < max && Number.isFinite(max - min) && step > 0;
    this.min = validRange ? min : 0;
    this.max = validRange ? max : 100;
    this.step = validRange ? step : 1;
    this.enabled = this.interactive === true && !!key && ['btn', 'ran', 'inp', 'col'].includes(this.type) &&
      (!(this.type === 'ran' || this.numericInput) || validRange) && (this.type !== 'btn' || mode === 0 || this.toggle);
    // A new target must never receive a late click or an old text draft.
    this.binding = JSON.stringify([this.type, key, mode, min, max, step, this.enabled, this.numericInput]);
    const clr = this.textColor ?? (this.type === 'btn' && !this.toggle ? '#959595' : '#389bee');
    this.color = rgb(this.value) ?? rgb(w?.['val']) ?? clr;
    const v = numeric(this.value ?? w?.['val'] ?? w?.['value']);
    const style = numeric(w?.lstyle) ?? 0;
    const maxStyle = this.type === 'tex' ? 6 : this.type === 'btn' ? 4 : 5;
    const liveText = reading(this.value);
    this.display = {
      key: 'display',
      lstyle: Number.isInteger(style) && style >= 0 && style <= maxStyle ? style : 0,
      t0: this.type === 'tex' ? liveText || this.label : this.label,
      ico: icon(w?.['ico'] ?? w?.['icon']), clr,
      align: text(w?.['align']), size: normalizeTextWidgetFontSize(numeric(w?.['size'])),
      val: this.type === 'ran' || this.numericInput
        ? Math.min(this.max, Math.max(this.min, v ?? (this.numericInput ? 0 : this.min))) : v ?? '—',
      uni: text(w?.['uni'] ?? w?.['unit']), min: this.min, max: this.max,
      swi: this.on ? 'on' : 'off', mode,
    };
    if (this.type === 'tex') {
      this.captionCols = Math.min(8, Math.max(1, numeric(w.cols) ?? 1));
      // Fit the original single-line labels to the space left after the icon.
      // A CJK glyph occupies one em, a digit or Latin letter usually less.
      this.captionUnits = Math.max(1, Array.from(this.display.t0)
        .reduce((width, char) => width + (/^[0-9a-z ]$/.test(char) ? .6 : 1), 0));
    }
  }

  get rangePercent(): number {
    return ((Number(this.display.val) - this.min) / (this.max - this.min)) * 100;
  }

  press(): void {
    if (this.enabled && this.type === 'btn') this.command.emit(this.toggle ? !this.on : null);
  }

  changeRange(value: number, commit: boolean): void {
    if (!this.enabled || (this.type !== 'ran' && !this.numericInput) || !Number.isFinite(value) ||
        value < this.min || value > this.max) return;
    this.display = { ...this.display, val: value };
    if (commit) this.command.emit(value);
  }

  adjust(direction: number): void {
    const next = Number((Number(this.display.val) + direction * this.step).toPrecision(15));
    this.changeRange(next, true);
  }

  enterNumber(input: HTMLInputElement): void {
    if (!this.enabled || !this.numericInput || !input.value.trim() || !input.validity.valid) {
      input.value = String(this.display.val);
      return;
    }
    this.changeRange(input.valueAsNumber, true);
  }

  submit(event: Event, draft: string): void {
    event.preventDefault();
    event.stopPropagation();
    if (this.enabled && this.type === 'inp' && !this.numericInput && typeof draft === 'string' && draft.trim()) {
      this.command.emit(draft);
    }
  }

  chooseColor(hex: string): void {
    if (this.enabled && this.type === 'col' && /^#[a-f0-9]{6}$/i.test(hex)) {
      this.command.emit(parseInt(hex.slice(1), 16));
    }
  }
}
