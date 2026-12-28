import { NgTemplateOutlet } from '@angular/common';
import {
  AfterViewChecked, AfterViewInit, ChangeDetectorRef, Component, ElementRef, EventEmitter, HostListener,
  Input, OnChanges, OnDestroy, Output, SimpleChanges, ViewChild, inject,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import type { DeviceUiEndpoint } from '../../core/device-v2/device-ui.port';
import { HorizontalDragScrollDirective } from '../layouter2/horizontal-drag-scroll.directive';
import { originalBackground, type OriginalWidget } from './imported-document';
import { originalField } from './original-binding';
import { originalImages } from './original-background-picker.component';
import { editorFields, isChoice, type EditorField } from './original-editor-fields';
import { originalIcons } from './original-editor-icons';
import { originalStyles } from './original-editor-styles';
import { hasNumericInput, originalRange, originalRangeSettings } from './original-range';
import { OriginalTileComponent } from './original-tile';
import { defaultColor, readingScale, rgb, textSize, displayWidgetValue as widgetValue } from './original-widget-values';

@Component({
  selector: 'app-original-widget-editor',
  standalone: true,
  imports: [FormsModule, NgTemplateOutlet, HorizontalDragScrollDirective, OriginalTileComponent],
  templateUrl: './original-widget-editor.component.html',
  styleUrls: ['./original-widget-editor.component.scss'],
})
export class OriginalWidgetEditorComponent implements OnChanges, AfterViewInit, AfterViewChecked, OnDestroy {
  @Input({ required: true }) widget!: OriginalWidget;
  @Input() boardBox?: HTMLElement;
  @Input() endpoints: readonly DeviceUiEndpoint[] = [];
  @Input() value?: unknown;
  @Input() editing = false;
  @Input() error = '';
  @Input() canRelocate = false;
  @Output() readonly relocated = new EventEmitter<void>();
  @Output() readonly confirmed = new EventEmitter<void>();
  @Output() readonly cancelled = new EventEmitter<void>();
  @Output() readonly removed = new EventEmitter<void>();

  @ViewChild('strip') private strip?: ElementRef<HTMLElement>;
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly changes = inject(ChangeDetectorRef);
  private observer?: ResizeObserver;

  readonly icons = originalIcons;
  readonly images = originalImages;
  readonly weights = [['fad', '双色'], ['fas', '实体'], ['far', '常规'], ['fal', '纤细']];
  readonly colors = ['#595959', '#FFF', '#EA0909', '#00A90C', '#076EEF', '#6010E4', '#FBA613'];
  readonly selected = isChoice;
  readonly background = originalBackground;

  picking = '';
  weight = 'fad';
  previews: OriginalWidget[] = [];
  custom?: OriginalWidget;
  private sampleHeight = 102;
  options: DeviceUiEndpoint[] = [];
  parameters: EditorField[] = [];
  extra: EditorField[] = [];
  scale = 1;
  pitch = 41;
  bound?: DeviceUiEndpoint;

  private readonly manualEdits = new Set<string>();

  ngOnChanges(changes: SimpleChanges): void {
    if (changes['widget']) this.manualEdits.clear();
    this.sync();
  }

  ngAfterViewInit(): void {
    if (typeof ResizeObserver !== 'undefined') {
      this.observer = new ResizeObserver(() => this.measure());
      this.observer.observe(this.strip!.nativeElement);
      if (this.boardBox) this.observer.observe(this.boardBox);
    } else {
      queueMicrotask(() => this.measure());
    }
  }

  private revealCurrent = true;

  ngAfterViewChecked(): void {
    if (!this.revealCurrent || this.picking) return;
    const strip = this.strip?.nativeElement;
    if (!strip?.clientWidth) return;
    this.revealCurrent = false;
    const sample = strip.querySelector<HTMLElement>('.sample .widgetitem.selected');
    if (!sample) return;
    const frame = strip.getBoundingClientRect();
    const item = sample.getBoundingClientRect();
    if (item.left < frame.left || item.right > frame.right) {
      // Scroll only the horizontal picker. Moving a page or Ionic sheet
      // would also move the component underneath it.
      strip.scrollLeft += item.left - frame.left + (item.width - frame.width) / 2;
    }
  }

  ngOnDestroy(): void { this.observer?.disconnect(); }

  // Match the board's eight columns and the original sample scales. On short
  // screens let the largest variant fit instead of cutting off its lower half.
  @HostListener('window:resize')
  measure(): void {
    const strip = this.strip?.nativeElement;
    const width = this.host.nativeElement.clientWidth;
    if (!strip?.clientHeight || width < 80) return;
    // The board uses 5vw below 341px and accommodates safe areas on
    // landscape phones. Also works when the first cell has not been added.
    let boardWidth = width <= 340 ? width * .9 : Math.min(width, 760) - 36;
    if (this.boardBox?.clientWidth) {
      const style = getComputedStyle(this.boardBox);
      boardWidth = this.boardBox.clientWidth - (parseFloat(style.paddingLeft) || 0) - (parseFloat(style.paddingRight) || 0);
    }
    this.revealCurrent = true;
    this.pitch = (boardWidth + 5) / 8;
    const type = this.widget.type;
    const normal = type === 'tex' ? 1 : type === 'vid' ? .42 : type === 'img' || type === 'col' ? .355 : .7;
    // A tall custom widget must not shrink the whole preset strip.
    const rows = Math.max(1, ...originalStyles(type).map(v => v.rows));
    this.sampleHeight = Math.max(30, strip.clientHeight - 10);
    this.scale = Math.min(normal, this.sampleHeight / (rows * this.pitch - 5));
    this.changes.markForCheck();
  }

  get customScale(): number {
    return this.custom ? Math.min(this.scale, this.sampleHeight / (this.custom.rows * this.pitch - 5)) : this.scale;
  }

  private sync(): void {
    const w = this.widget;
    const variants = originalStyles(w.type);
    this.previews = variants.map(({ cols, rows }, lstyle) => ({ ...w, cols, rows, lstyle }));
    // Keep the preset beside the actual size so the original dimensions can
    // be restored explicitly. Empty or invalid intermediate inputs never render.
    const preset = variants[w.lstyle];
    this.custom = undefined;
    // Dashboard sliders have a direction and an exact size, not layouter2 presets.
    if ((variants.length || w.type === 'sli') && (preset?.cols !== w.cols || preset?.rows !== w.rows) &&
        Number.isInteger(w.cols) && w.cols >= 1 && w.cols <= 8 &&
        Number.isInteger(w.rows) && w.rows >= 1 && w.rows <= 200) {
      this.custom = { ...w };
      // An import can use a style from a different release. Give its current
      // appearance a selected preview without coercing the stored style id.
      this.previews.splice(preset ? w.lstyle + 1 : 0, 0, this.custom);
    }
    this.bound = originalField(w, this.endpoints);
    // Do not offer duplicate keys. Each preview must resolve back to exactly
    // the same endpoint as it would on the live panel.
    const counts = new Map<string, number>();
    for (const field of this.endpoints) counts.set(field.key, (counts.get(field.key) ?? 0) + 1);
    this.options = this.endpoints.filter(e =>
      counts.get(e.key) === 1 && originalField({ ...w, key: e.key }, [e]) === e);
    const config = editorFields(w, this.options.length > 0);
    this.parameters = config.fields;
    this.extra = config.extra;
  }

  get previewValue(): unknown {
    if (this.endpoints.length) return this.bound?.readable ? this.bound.value : undefined;
    return this.value;
  }

  changeStyle(index: number): void {
    const size = originalStyles(this.widget.type)[index];
    if (!size) return;
    this.revealCurrent = true;
    this.widget.lstyle = index;
    this.widget.cols = size.cols;
    this.widget.rows = size.rows;
    this.widget.x = Math.min(this.widget.x, 8 - size.cols);
    this.widget.y = Math.min(this.widget.y, 200 - size.rows);
    this.sync();
  }

  fieldValue(field: EditorField): string | number | boolean {
    const value = widgetValue(this.widget, field.key);
    if (this.widget.type === 'num' && value == null) {
      if (field.key === 'uni' && this.bound?.readable) return this.bound.unit ?? '';
      if ((field.key === 'min' || field.key === 'max') && value === undefined) {
        return originalRangeSettings(this.widget, this.bound)[field.key];
      }
    }
    // Normalize exported CSS sizes, but do not clamp a number mid-keystroke.
    if (field.key === 'size' && (value === undefined || typeof value === 'string')) return textSize(value);
    if (typeof value === 'number' || typeof value === 'string' || typeof value === 'boolean') return value;
    return field.fallback ?? '';
  }

  limitHint(key: string): number | null {
    if (this.widget[key] != null || (key !== 'min' && key !== 'max' && key !== 'step')) return null;
    return originalRangeSettings(this.widget, this.bound)[key];
  }

  customColor(field: EditorField): string {
    return rgb(this.fieldValue(field)) ?? defaultColor(this.widget, field.key);
  }

  // Only the component draft supplied by the parent changes here. No
  // LayouterService, native endpoint, URL loader or device command is used.
  update(key: string, value: string | number | boolean | null): void {
    // A newly edited max of -20 must not turn the displayed -50..-10
    // into the (invalid) legacy max-only shorthand 0..-20.
    if (this.widget.type === 'num' && (key === 'min' || key === 'max') && value != null &&
        this.widget['min'] == null && this.widget['max'] == null) {
      const scale = readingScale(this.bound);
      const other = key === 'min' ? 'max' : 'min';
      if (scale) this.widget[other] = scale[other];
    }
    this.widget[key] = value;
    if (key === 'key') this.syncNewGauge();
    if (key === 'cols' || key === 'rows') this.revealCurrent = true;
    if (key === 'min' || key === 'max' || key === 'step' || key === 'uni') this.manualEdits.add(key);
    if (key === 'inputMode' && value === 'number') {
      const { min, max, step } = originalRangeSettings(this.widget, originalField(this.widget, this.endpoints));
      this.widget['min'] ??= min;
      this.widget['max'] ??= max;
      this.widget['step'] ??= step;
    }
    this.sync();
  }

  private syncNewGauge(): void {
    if (this.widget.type !== 'num' || this.editing) return;
    // Both the original key input and the V2 picker can select a sensor.
    // Replace only the new widget's untouched placeholders. Never carry
    // another sensor's scale or unit across a partial or ambiguous key.
    const target = originalField(this.widget, this.endpoints);
    const scale = readingScale(target);
    if (!this.manualEdits.has('uni')) this.widget['uni'] = target?.readable ? target.unit ?? '' : '';
    if (!this.manualEdits.has('min')) this.widget['min'] = scale?.min ?? 0;
    if (!this.manualEdits.has('max')) this.widget['max'] = scale?.max ?? 100;
  }

  bind(key: string): void {
    if (key === this.widget.key) return;
    this.widget.key = key;
    this.syncNewGauge();
    // Adopt writable limits only on an explicit choice, never while typing
    // a key or receiving a measurement. Keep compatible custom ticks.
    if (hasNumericInput(this.widget)) {
      const target = originalField(this.widget, this.endpoints);
      const { live } = originalRangeSettings(this.widget, target);
      if (live) {
        const candidate = { ...this.widget };
        if (!this.editing) {
          for (const prop of ['min', 'max', 'step']) {
            if (!this.manualEdits.has(prop)) delete candidate[prop];
          }
        }
        Object.assign(this.widget, originalRange(candidate, target)
          ?? { min: live.minimum, max: live.maximum, step: live.step });
      }
    }
    this.sync();
  }

  choose(field: EditorField, value: string | number | boolean): void {
    this.update(field.key, field.key === 'rt' ? !isChoice(this.fieldValue(field), true) : value);
  }

  imageAt(index: number): string {
    const list = this.widget['list'];
    const path = Array.isArray(list) ? list[index]?.url ?? '' : '';
    return this.images.some(item => item.img === path) ? path : 'retained';
  }

  chooseImage(index: number, path: string): void {
    if (this.widget.type !== 'img' || !Number.isInteger(index) || index < 0 || index >= 5 ||
        !this.images.some(item => item.img === path)) return;
    // The editor receives a shallow copy. Neither a URL nor an index can
    // leak through a cancelled draft into the imported device document.
    const source = this.widget['list'];
    const list = Array.isArray(source) ? source.slice() : [];
    while (list.length <= index) list.push({ url: '' });
    const old = list[index];
    list[index] = { ...(old && typeof old === 'object' ? old : {}), url: path };
    this.widget['list'] = list;
    this.widget['img'] = index;
    this.sync();
  }

  iconClass(source: string): string {
    return source.replace(/^fad /, this.weight + ' ');
  }

  pick(source: string): void {
    if (!this.picking) return;
    this.update(this.picking, this.iconClass(source));
    this.picking = '';
  }

  close(): void {
    if (this.picking) this.picking = '';
    else this.cancelled.emit();
  }
}
