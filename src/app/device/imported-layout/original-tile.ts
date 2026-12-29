import { ChangeDetectionStrategy, Component, DoCheck, OnDestroy, ViewChild, EventEmitter, Input, Output } from '@angular/core';
import { OriginalSwitchMotion } from './original-switch-motion';
import { OriginalHistoryComponent, type ChartLookup, type ChartSeries } from './original-history';
import { NativeService } from '../../core/services/native.service';
import { LayouterService } from '../layouter.service';
import { WidgetButtonComponent } from '../layouter2/widgets/widget-button/widget-button';
import { WidgetInputComponent } from '../layouter2/widgets/widget-input/widget-input';
import { WidgetNumberComponent, widgetNumberReading } from '../layouter2/widgets/widget-number/widget-number';
import { WidgetRangeComponent } from '../layouter2/widgets/widget-range/widget-range';
import { WidgetTextComponent } from '../layouter2/widgets/widget-text/widget-text';
import { isOriginalImagePath, originalSkin, type OriginalWidget } from './imported-document';
import type { DeviceUiEndpoint } from '../../core/device-v2/device-ui.port';
import { deviceUiRange } from '../../core/device-v2/endpoint-control';
import { quantize } from '../v2/widgets/widget-kit';
import { acceptsOriginalCommand } from './original-binding';
import { adjacentValue, originalRange } from './original-range';
import { defaultColor, numeric, rgb, seriesColors, textSize, displayWidgetValue as widgetValue } from './original-widget-values';

const SPECIAL = new Map([
  ['map', ['地图', 'fal fa-map']], ['vid', ['视频', 'fal fa-video']],
  ['img', ['图片', 'fal fa-image']], ['wea', ['天气', 'fal fa-cloud-sun']],
  ['air', ['空气质量', 'fal fa-wind']],
]);

function text(value: unknown): string {
  return typeof value === 'string' ? value.slice(0, 160).trim() : '';
}

function reading(value: unknown): string {
  if (typeof value === 'boolean' || typeof value === 'bigint' ||
      (typeof value === 'number' && Number.isFinite(value))) return String(value);
  return text(value);
}

function icon(value: unknown): string {
  const name = text(value);
  if (value === '') return ''; // The first entry in the original icon picker clears the icon.
  if (/^(?:iconfont|original-icons) icon-n[1-5]$/.test(name)) return 'original-icons ' + name.split(' ')[1];
  return /^(?:fa[slrbtd]?|fa-(?:light|regular|solid|brands|duotone|thin)) fa-[a-z0-9-]{1,48}(?: r(?:45|135|225))?$/.test(name)
    ? name : 'fal fa-circle';
}

// A 2.0 heading may be white for the original photo. Pasting only the
// components onto a plain board must not turn that label white on white.
function captionInk(hex?: string): string | undefined {
  if (!hex) return undefined;
  const value = Number.parseInt(hex.slice(1), 16);
  const r = value >> 16, g = (value >> 8) & 255, b = value & 255;
  const luma = 0.299 * r + 0.587 * g + 0.114 * b;
  return luma > 205 ? `var(--plain-caption-ink, ${hex})` : hex;
}

function imageSource(w: OriginalWidget, value: unknown): string {
  const index = numeric(value ?? w['img'] ?? 0);
  if (index === undefined || !Number.isInteger(index) || index < 0 || index >= 20 || !Array.isArray(w['list'])) return '';
  const path = w['list'][index]?.url;
  // Use the same bundled-only image policy as the original page background.
  // Never preload a remote or inactive image from an imported configuration.
  return originalSkin({ dashboard: [], config: { background: { img: path } } }).background.img;
}

// Original number styles 2–5. SVG geometry is fixed locally and the amount
// shown is derived from the same reading and bounds as the numeric label.
const gaugeArcs: Record<number, string> = {
  2: 'M10 45 A40 40 0 0 1 90 45',
  3: 'M90 5 A40 40 0 0 1 10 5',
  4: 'M21.716 78.284 A40 40 0 1 1 78.284 78.284',
  5: 'M50 10 A40 40 0 1 1 49.999 10',
};

function chartSeries(w: OriginalWidget) {
  const sources: unknown[] = Array.isArray(w['series']) ? w['series'] : [];
  const result: ChartSeries[] = [];
  // Match by original slot, not by the index after filtering out empty keys.
  // Local drafts keep only three scalar overrides, never the imported series.
  for (let i = 0; i < Math.min(16, Math.max(3, sources.length)); i++) {
    const source = sources[i];
    const item = source && typeof source === 'object' && !Array.isArray(source)
      ? source as Record<string, unknown> : undefined;
    const raw = (i < 3 ? w['key' + i] : undefined) ?? item?.['key'];
    const key = text(raw);
    if (!key) continue;
    const label = (i < 3 ? w['t' + i] : undefined) ?? item?.['label'];
    const color = (i < 3 ? w['clr' + (i || '')] : undefined) ?? item?.['color'];
    result.push({ key: key === raw ? key : '', label: typeof label === 'string' ? text(label) : reading(label) || key,
      color: rgb(color) ?? seriesColors[i % 3] });
  }
  return result;
}

// The original widgets receive a fresh, local display model. Even a legacy
// gesture fired by the platform cannot reach an active editor or device.
@Component({
  selector: 'app-original-tile',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.Eager,
  imports: [WidgetTextComponent, WidgetNumberComponent, WidgetButtonComponent,
    WidgetRangeComponent, WidgetInputComponent, OriginalHistoryComponent],
  viewProviders: [
    { provide: LayouterService, useValue: Object.freeze({ send: () => {} }) },
    { provide: NativeService, useValue: Object.freeze({ vibrate: () => {} }) },
  ],
  templateUrl: './original-tile.html',
  styleUrls: ['./original-tile.scss'],
})
export class OriginalTileComponent implements DoCheck, OnDestroy {
  readonly motion = new OriginalSwitchMotion();
  private controlSizeObserver?: ResizeObserver;

  // Preserve the legacy widget's entire optical coordinate system at small
  // grid sizes. Its inner [widget] node is stable across state changes.
  @ViewChild(WidgetButtonComponent)
  set buttonView(view: WidgetButtonComponent | undefined) {
    this.controlSizeObserver?.disconnect();
    this.controlSizeObserver = undefined;
    if (!view) return;
    const element = view.button.nativeElement as HTMLElement;
    const resize = () => {
      const size = Math.min(element.clientWidth, element.clientHeight);
      if (size > 0) element.style.setProperty('--widget-control-scale', String(Math.max(0.62, Math.min(1, size / 100))));
    };
    resize();
    if (typeof ResizeObserver !== 'undefined') {
      this.controlSizeObserver = new ResizeObserver(resize);
      this.controlSizeObserver.observe(element);
    }
  }

  @Input() awaiting = false;
  @Input({ required: true }) widget!: OriginalWidget;
  @Input() value: unknown;
  @Input() endpoint?: DeviceUiEndpoint;
  @Input() chartLookup?: ChartLookup;
  @Input() chartEditing = false;
  @Input() interactive = false;
  @Input() controlScope = '';
  @Output() readonly tileCommand = new EventEmitter<unknown>();

  readonly displayDevice = { data: { display: {} } };
  type = '';
  label = '';
  placeholder = '';
  placeholderIcon = '';
  subtitle = '';
  textColor?: string;
  captionColor?: string;
  captionUnits = 1;
  captionCols = 1;
  showTextIcon = false;
  numericInput = false;
  timerLabel = '';
  image = '';
  brightness = 0;
  gaugeArc = '';
  readingLength = 0;
  monitor = '';
  series: ChartSeries[] = [];
  tabs: { label: string; icon: string; selected: boolean }[] = [];
  on = false;
  toggle = false;
  unknownSwitch = false;
  enabled = false;
  min = 0;
  max = 100;
  step = 1;
  color = '#389bee';
  binding: { id: string; draft?: number | string } = { id: '' };
  display = {
    key: 'display', lstyle: 0, t0: '', ico: '', clr: '', align: '', size: 14,
    val: '—' as number | string, uni: '', min: 0, max: 100, swi: 'off', mode: 0,
  };

  private previous: unknown[] = [];
  private readingValue: number | string = '—';

  ngDoCheck(): void {
    const w = this.widget;
    // The layout editor changes individual properties on the same widget.
    // Observe just the consumed scalars, never serialize a whole imported record.
    const inputs = [this.value, this.interactive, this.awaiting, this.controlScope, w?.type, w?.key, w?.lstyle, w?.cols, w?.['t0'],
      w?.['t1'], w?.['tex'], w?.['text'], w?.['mode'], w?.['swi'], w?.['switch'],
      w?.['min'], w?.['max'], w?.['step'], w?.['clr'], w?.['col'], w?.['color'],
      w?.['val'], w?.['value'], w?.['ico'], w?.['icon'], w?.['align'], w?.['size'], w?.['uni'], w?.['unit'],
      w?.['tex1'], w?.['inputMode'], w?.['series'], w?.['clr1'], w?.['clr2'], w?.['key0'], w?.['key1'], w?.['key2'],
      w?.['ico1'], w?.['ico2'], w?.['ico3'], w?.['ico4'], w?.['t2'], w?.['t3'], w?.['t4'],
      w?.['icon1'], w?.['icon2'], w?.['icon3'], w?.['icon4'], w?.['tex2'], w?.['tex3'], w?.['tex4'],
      w?.['brightness']];
    const field = this.endpoint;
    if (field) inputs.push(field.id, field.key, field.role, field.valueType, field.manifestKind, field.manifestType,
      field.minimum, field.maximum, field.step, field.unit, field.readable, field.writable);
    const still = w?.type === 'vid' ? Object.getOwnPropertyDescriptor(w, 'url')?.value : undefined;
    const image = w?.type === 'img' ? imageSource(w, this.value) : isOriginalImagePath(still) ? still : '';
    if (w?.type === 'img' || w?.type === 'vid') inputs.push(image);
    if (w?.type === 'col' && Array.isArray(this.value)) inputs.push(...this.value.slice(0, 4));
    if (w?.type === 'cha' && Array.isArray(w['series'])) {
      for (const s of w['series'].slice(0, 16)) inputs.push(s?.key, s?.label, s?.color);
    }
    if (inputs.length === this.previous.length && inputs.every((v, i) => Object.is(v, this.previous[i]))) return;
    this.previous = inputs;
    this.type = text(w?.type);
    const key = text(w?.key);
    const caption = widgetValue(w, 't0');
    const glyph = widgetValue(w, 'ico');
    this.label = caption === '' ? '' : reading(caption) || key || '未命名组件';
    [this.placeholder, this.placeholderIcon] = SPECIAL.get(this.type) || ['未知组件', 'fal fa-layer-group'];
    this.numericInput = this.type === 'inp' && w['inputMode'] === 'number';
    this.timerLabel = text(w?.['t0']) || '定时任务';
    this.subtitle = reading(widgetValue(w, 't1'));
    this.image = image;
    this.showTextIcon = !!text(glyph);
    this.textColor = rgb(widgetValue(w, 'clr'));
    this.captionColor = this.type === 'tex' ? captionInk(this.textColor) : undefined;
    this.monitor = this.type === 'deb'
      ? typeof this.value === 'string' ? this.value.slice(0, 4096) : reading(this.value ?? w['val'] ?? w['value'])
      : '';
    this.series = this.type === 'cha' ? chartSeries(w) : [];
    const mask = text(this.value ?? w?.['val']);
    this.tabs = this.type === 'tab' ? [0, 1, 2, 3, 4].flatMap(i => {
      const suffix = i || '';
      const symbol = text(widgetValue(w, 'ico' + suffix));
      const label = reading(widgetValue(w, 't' + i));
      return symbol || label ? [{ icon: icon(symbol), label, selected: mask[i] === '1' }] : [];
    }) : [];
    const mode = numeric(w?.['mode']) ?? 0;
    this.toggle = mode === 1;
    const state = this.value ?? w?.['swi'] ?? w?.['switch'];
    // Template defaults belong to unbound previews. A missing live reading
    // must never satisfy a pending write, in either direction.
    this.unknownSwitch = this.type === 'btn' && this.toggle && field?.role === 'property' &&
      (!field.readable || typeof this.value !== 'boolean');
    this.on = !this.unknownSwitch && (state === true || state === 'on' || state === 1);
    if (this.type === 'tim' && typeof state === 'string' && /^[01]{3}$/.test(state)) this.on = state !== '000';
    // Both button factories seed t1 with a placeholder. Layouter2 kept
    // showing t0 when switched on. Only a custom on-label should replace it.
    if (this.type === 'btn' && this.toggle && this.on) {
      this.label = this.subtitle || this.label;
    }
    const numericControl = this.type === 'ran' || this.numericInput;
    const range = originalRange(w, numericControl || this.type === 'num' ? field : undefined);
    this.min = range?.min ?? 0;
    this.max = range?.max ?? 100;
    this.step = range?.step ?? 1;
    this.enabled = this.interactive === true && !this.unknownSwitch && !!key && ['btn', 'ran', 'inp', 'col'].includes(this.type) &&
      (!numericControl || !!range) && (this.type !== 'btn' || mode === 0 || this.toggle);
    // A new target must never receive a late click or an old text draft.
    // A cloud-to-BLE handoff can keep both the field and its enabled state.
    // Retire the live controls on that handoff, but keep them for new readings.
    // Disabled editor samples have no command target. Changing their key or
    // bounds should update the existing preview instead of replacing it.
    // A focused native input may fire change while Angular removes it. Its
    // handler compares the captured binding to this one before touching state.
    const identity = this.enabled || this.awaiting ? JSON.stringify([this.type, key, field?.id, field?.key, field?.manifestKind, field?.manifestType,
      mode, this.min, this.max, this.step, this.numericInput, this.controlScope]) : '';
    const id = this.enabled ? identity : '';
    if (this.binding.id !== id) this.binding = { id };
    const clr = this.textColor ?? defaultColor(w);
    this.color = rgb(this.value) ?? rgb(w?.['val']) ?? clr;
    if (this.type === 'col') {
      const channels = Array.isArray(this.value) ? this.value : [];
      if (channels.length >= 3 && channels.slice(0, 3).every(c => Number.isInteger(c) && c >= 0 && c <= 255)) {
        this.color = rgb((channels[0] << 16) | (channels[1] << 8) | channels[2])!;
      }
      this.brightness = Math.min(255, Math.max(0, numeric(channels[3] ?? w['brightness']) ?? 0));
    }
    // The 2.6 Dashboard slider is display-only. A saved value is not a fresh
    // reading, even if the same numeric field is writable on a newer device.
    const slider = this.type === 'sli';
    const sample = slider ? this.value : this.value ?? w?.['val'] ?? w?.['value'];
    const v = numeric(sample);
    // Counters can arrive as bigint or as integer text in a saved layout.
    // Keep their exact digits in readouts, never in controls.
    const exactCounter = typeof sample === 'bigint' || (typeof sample === 'string' && v !== undefined &&
      Math.abs(v) > Number.MAX_SAFE_INTEGER && /^[+-]?\d+$/.test(sample.trim()));
    const readout = (this.type === 'num' || slider) && exactCounter ? String(sample).trim() : v;
    const style = numeric(w?.lstyle) ?? 0;
    const maxStyle = this.type === 'tex' ? 6 : this.type === 'btn' ? 4 : 5;
    const missingReading = this.type === 'tex' && style === 6 && field?.readable &&
      this.subtitle && this.subtitle === this.label;
    const liveText = reading(this.value) || (missingReading ? '—' : '');
    this.display = {
      key: 'display',
      lstyle: Number.isInteger(style) && style >= 0 && style <= maxStyle ? style : 0,
      t0: this.type === 'tex' ? liveText || this.label : this.label,
      ico: icon(glyph), clr,
      align: text(w?.['align']), size: textSize(w?.['size']),
      val: this.type === 'ran' || this.numericInput
        ? Math.min(this.max, Math.max(this.min, v ?? (this.numericInput ? 0 : this.min))) : readout ?? '—',
      uni: reading(widgetValue(w, 'uni') ?? (this.type === 'num' && field?.readable ? field.unit : undefined)),
      min: this.min, max: this.max,
      swi: this.on ? 'on' : 'off', mode,
    };
    this.readingValue = this.display.val;
    const movingSwitch = this.type === 'btn' && this.toggle && (this.display.lstyle === 1 || this.display.lstyle === 3);
    this.motion.sync(movingSwitch && !this.unknownSwitch && identity ? identity + ':' + this.display.lstyle : '', this.on, this.awaiting);
    if (this.binding.draft !== undefined) this.display.val = this.binding.draft;
    this.readingLength = this.type === 'num' ? String(widgetNumberReading(this.readingValue)).length : 0;
    this.gaugeArc = this.type === 'num' ? gaugeArcs[this.display.lstyle] ?? '' : '';
    if (this.type === 'tex') {
      this.captionCols = Math.min(8, Math.max(1, numeric(w.cols) ?? 1));
      // Fit the original single-line labels to the space left after the icon.
      // A CJK glyph occupies one em, a digit or Latin letter usually less.
      this.captionUnits = Math.max(1, Array.from(this.display.t0)
        .reduce((width, char) => width + (/^[0-9a-z ]$/.test(char) ? .6 : 1), 0));
    }
  }

  // An actual reading can exceed the last selectable tick. Keep the knob
  // bounded and the command numeric, but show the exact measurement.
  get rangeReadout(): number | string {
    if (!this.display.uni || this.binding.draft !== undefined) return this.display.val;
    const sample = this.value ?? this.widget?.['val'] ?? this.widget?.['value'];
    return typeof sample === 'bigint' || numeric(sample) !== undefined ? reading(sample) : this.display.val;
  }

  get rangePercent(): number {
    return ((Number(this.display.val) - this.min) / (this.max - this.min)) * 100;
  }

  get gaugePercent(): number {
    // The SVG is a bounded visual fraction. Its label retains the exact digits.
    return this.display.val === '—' ? 0 : Math.min(100, Math.max(0, this.rangePercent));
  }

  ngOnDestroy(): void {
    this.controlSizeObserver?.disconnect();
    this.motion.reset();
  }

  beginSwitch(event: PointerEvent): void {
    const face = event.currentTarget as HTMLElement;
    const track = this.toggle && face.parentElement?.querySelector('.toggle-box');
    this.motion.preview(event, track ? track.getBoundingClientRect().width / 60 : 1);
  }

  press(event: MouseEvent): void {
    if (!this.enabled || this.awaiting || this.type !== 'btn') return;
    if (!this.motion.allowClick(event)) return;
    this.tileCommand.emit(this.toggle ? !this.on : null);
  }

  editNumber(): void {
    // Leave the native input in charge of partially typed numbers. Keeping
    // the bound value stable stops a fresh reading from moving the caret.
    if (this.enabled && this.numericInput && this.endpoint) this.binding.draft = this.display.val;
  }

  cancelDraft(input: HTMLInputElement): void {
    if (this.binding.draft !== undefined) this.restoreReading(input);
  }

  private restoreReading(input?: HTMLInputElement): void {
    this.binding.draft = undefined;
    this.display = { ...this.display, val: this.readingValue };
    if (input) input.value = String(this.readingValue);
  }

  changeRange(value: number, commit: boolean, input?: HTMLInputElement): void {
    // A local drag is a preview. A command is not a confirmed device reading.
    if (commit && this.endpoint) this.restoreReading(input);
    if (!this.enabled || (this.type !== 'ran' && !this.numericInput) || !Number.isFinite(value) ||
        value < this.min || value > this.max) return;
    if (commit && this.endpoint && !acceptsOriginalCommand(this.widget, this.endpoint, value)) return;
    if (!commit && this.endpoint) this.binding.draft = value;
    if (!commit || !this.endpoint) this.display = { ...this.display, val: value };
    if (commit) this.tileCommand.emit(value);
  }

  adjust(direction: 1 | -1): void {
    const next = adjacentValue(this.adjustmentStart(), this.min, this.step, direction);
    this.changeRange(next, true);
  }

  private adjustmentStart(): number {
    const current = Number(this.display.val);
    const field = this.endpoint;
    if (!this.enabled || this.awaiting || this.binding.draft !== undefined
      || field?.manifestType !== 3 || field.valueType !== 'number' || field.key !== this.widget.key
      || current !== this.value || current !== field.value || !Number.isFinite(current)
      || Math.fround(current) !== current) return current;

    // A coarser imported step can hide multiple device ticks with the same
    // Float32 encoding. Prove uniqueness on the live grid first.
    const range = deviceUiRange(field);
    if (!range || current < range.minimum || current > range.maximum) return current;
    const { minimum, maximum, step } = range;
    const candidate = quantize(current, minimum, maximum, step);
    if (candidate === undefined || Math.fround(candidate) !== current) return current;
    for (const adjacent of [candidate - step, candidate + step]) {
      if (adjacent === candidate) return current;
      const neighbour = quantize(adjacent, minimum, maximum, step);
      if (neighbour === undefined || neighbour !== candidate && Math.fround(neighbour) === current) return current;
    }
    // Real off-grid samples still move to the next tick in the requested direction.
    return quantize(candidate, this.min, this.max, this.step) === candidate ? candidate : current;
  }

  enterNumber(input: HTMLInputElement): void {
    if (!this.enabled || !this.numericInput || !input.value.trim() || !input.validity.valid) {
      this.cancelDraft(input);
      input.value = String(this.display.val);
      return;
    }
    this.changeRange(input.valueAsNumber, true, input);
  }

  submit(event: Event, draft: string): void {
    event.preventDefault();
    event.stopPropagation();
    if (this.enabled && this.type === 'inp' && !this.numericInput && typeof draft === 'string' && draft.trim()) {
      this.tileCommand.emit(draft);
    }
  }

  chooseColor(hex: string): void {
    if (this.enabled && this.type === 'col' && /^#[a-f0-9]{6}$/i.test(hex)) {
      this.tileCommand.emit(parseInt(hex.slice(1), 16));
    }
  }
}
