import { Directive, OnChanges, OnDestroy, signal } from '@angular/core';
import { deviceUiRange } from '../../../core/device-v2/endpoint-control';
import { WidgetBase } from './widget-base';
import { AnimatedNumber } from './animated-number';
import { clamp, decimalsOf, numeric, present, quantize, ratio } from './widget-kit';

// Keep the dragged value on screen until the device reports back.
const SETTLE_MS = 1500;
// Press-and-hold on − / +: first repeat, then the repeat interval.
const REPEAT_DELAY_MS = 400;
const REPEAT_EVERY_MS = 90;

interface LinearDrag {
  pointerId: number;
  relative: boolean;
  vertical: boolean;
  startValue: number;
  startLocal: number | null;
  startPosition: number;
  box: DOMRect;
}

// Shared value handling of writable numeric ranges (slider and dial families).
@Directive()
export abstract class RangeWidgetBase extends WidgetBase implements OnChanges, OnDestroy {
  readonly local = signal<number | null>(null);
  protected dragging = false;
  private rangeBinding?: string;
  private reported?: number;
  private reportedStep?: number;
  private timer?: ReturnType<typeof setTimeout>;
  private linear?: LinearDrag;
  private repeater?: { pointerId: number; start: number; startLocal: number | null; timer?: ReturnType<typeof setTimeout> };
  private readonly displayed = new AnimatedNumber();

  get min(): number { return this.card.field.minimum ?? 0; }
  get max(): number { return this.card.field.maximum ?? 100; }
  get step(): number { return this.card.field.step && this.card.field.step > 0 ? this.card.field.step : 1; }

  get value(): number {
    return this.local() ?? this.reportedStep ?? clamp(numeric(this.card.value) ?? this.min, this.min, this.max);
  }

  // Use the same decimal step for the gesture start and its preview. Never
  // reinterpret local edits, telemetry overrides or stateless action drafts.
  private readbackStep(): number | undefined {
    const { field, value, controlAvailable } = this.card;
    if (controlAvailable !== true || field.manifestType !== 3 || field.valueType !== 'number'
      || typeof value !== 'number' || value !== field.value || !Number.isFinite(value)
      || Math.fround(value) !== value) return undefined;
    const range = deviceUiRange(field);
    if (!range || value < range.minimum || value > range.maximum) return undefined;
    const { minimum, maximum, step } = range;
    const candidate = quantize(value, minimum, maximum, step);
    if (candidate === undefined || Math.fround(candidate) !== value) return undefined;
    for (const adjacent of [candidate - step, candidate + step]) {
      if (adjacent === candidate) return undefined;
      // At an endpoint quantize can return the candidate itself.
      const neighbour = quantize(adjacent, minimum, maximum, step);
      if (neighbour === undefined || neighbour !== candidate && Math.fround(neighbour) === value) return undefined;
    }
    return candidate;
  }

  protected get displayedValue(): number { return this.displayed.value() ?? this.value; }

  get level(): number { return ratio(this.displayedValue, this.min, this.max); }

  get reading(): { text: string; unit: string } {
    const decimals = Math.max(decimalsOf(this.min), decimalsOf(this.step));
    return present(this.displayedValue, { decimals, ...this.options }, this.card.field);
  }

  protected get rangeBlocked(): boolean {
    return this.card.disabled || this.card.controlAvailable === false;
  }

  ngOnChanges(): void {
    this.reportedStep = this.readbackStep();
    // A pending command can temporarily disable its own card. Preserve its
    // feedback, but never carry a live gesture across a disabled interval.
    const binding = JSON.stringify([this.controlBinding, this.min, this.max, this.step, this.card.controlAvailable !== false]);
    if ((this.rangeBinding !== undefined && this.rangeBinding !== binding) || (this.dragging && this.rangeBlocked)) {
      this.resetInput();
    }
    this.rangeBinding = binding;
    const reported = numeric(this.card.value);

    if (reported !== this.reported) {
      this.reported = reported;
      // A new report supersedes the previous submitted preview, even when
      // another drag currently owns the thumb.
      clearTimeout(this.timer);
      this.timer = undefined;
      if (!this.dragging) this.local.set(null);
    }

    this.displayed.set(this.value);
  }

  preview(raw: number): void {
    // A dial can still receive captured pointer events after reset. Only
    // stateless action steppers also preview an explicit keyboard draft.
    if (this.rangeBlocked || (!this.dragging && this.card.field.role !== 'action')) return;
    this.setLocal(quantize(raw, this.min, this.max, this.step) ?? null);
  }

  commit(raw: number): void {
    if (this.rangeBlocked || !Number.isFinite(raw)) return;

    const value = quantize(raw, this.min, this.max, this.step);
    if (value === undefined) return;

    this.setLocal(value);

    clearTimeout(this.timer);

    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (!this.dragging) this.setLocal(null);
    }, SETTLE_MS);

    this.act.emit({ kind: 'range', value });
  }

  protected get dialUpperStep(): number {
    return quantize(this.max, this.min, this.max, this.step) ?? this.max;
  }

  private commitKeyStep(raw: number): void {
    // Match the dial's pointer release. Compare with the visible selection
    // so a deliberate return from a local preview is still a change.
    if (this.card.widget.variant === 'dial' && this.card.field.role === 'property') {
      const selected = this.local() ?? this.reportedStep ?? this.reported;
      if (selected !== undefined && quantize(raw, this.min, this.max, this.step) === selected) return;
    }
    this.commit(raw);
  }

  nudge(direction: number): void {
    this.commitKeyStep(this.value + direction * this.step);
  }

  // Native button activation by keyboard or accessibility has no pointer.
  // A physical press has already taken its step through repeatStart/Stop.
  stepClick(event: MouseEvent, direction: number): void {
    if (event.detail !== 0 || ('pointerType' in event && event.pointerType)
      || this.dragging || this.rangeBlocked || (event.currentTarget as HTMLButtonElement).disabled) return;
    this.nudge(direction);
  }

  key(event: KeyboardEvent): void {
    const keys: Record<string, number> = { ArrowRight: 1, ArrowUp: 1, ArrowLeft: -1, ArrowDown: -1, PageUp: 10, PageDown: -10 };

    if (event.key === 'Home') this.commitKeyStep(this.min);
    else if (event.key === 'End') this.commitKeyStep(this.max);
    else if (keys[event.key]) this.nudge(keys[event.key]);
    else return;

    event.preventDefault();
  }

  // Linear drag. Absolute: the pointer position is the value. Relative: the
  // drag distance moves the value, so a tap never jumps it.
  dragStart(event: PointerEvent, relative = false, vertical = false): void {
    if (this.rangeBlocked || this.dragging) return;

    const element = event.currentTarget as HTMLElement;

    try { element.setPointerCapture(event.pointerId); }
    catch { return; }

    this.dragging = true;

    this.linear = {
      pointerId: event.pointerId, relative, vertical, startValue: this.value, startLocal: this.local(),
      startPosition: vertical ? event.clientY : event.clientX, box: element.getBoundingClientRect(),
    };

    if (!relative) this.dragMove(event);
  }

  dragMove(event: PointerEvent): void {
    const drag = this.linear;

    if (drag?.pointerId !== event.pointerId) return;

    const span = this.max - this.min;
    const size = Math.max(1, drag.vertical ? drag.box.height : drag.box.width);

    if (drag.relative) {
      const delta = drag.vertical ? drag.startPosition - event.clientY : event.clientX - drag.startPosition;

      this.preview(drag.startValue + delta / size * span);

      return;
    }

    const position = drag.vertical ? drag.box.bottom - event.clientY : event.clientX - drag.box.left;

    this.preview(this.min + clamp(position / size, 0, 1) * span);
  }

  dragEnd(event: PointerEvent): void {
    if (this.linear?.pointerId !== event.pointerId) return;

    const { startValue, startLocal } = this.linear;
    this.linear = undefined;

    // Returning to a submitted preview must not clear or renew its deadline.
    if (!this.rangeBlocked && this.card.field.role === 'property'
      && startLocal !== null && this.local() === startLocal) {
      this.discardInteraction(startLocal);
      return;
    }
    this.settle(startValue);
  }

  // Native scrolling or interrupted ownership is not a submitted value.
  dragCancel(event: PointerEvent): void {
    if (this.linear?.pointerId !== event.pointerId) return;
    const local = this.linear.startLocal;
    this.linear = undefined;
    this.discardInteraction(local);
  }

  // − / + held down: steps on screen while held, one command on release.
  // Without `hold` each press is a single step.
  repeatStart(event: PointerEvent, direction: number, hold = true): void {
    if (this.rangeBlocked || this.dragging) return;

    try { (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId); }
    catch { return; }

    this.dragging = true;
    this.repeater = { pointerId: event.pointerId, start: this.value, startLocal: this.local() };

    this.preview(this.value + direction * this.step);

    if (hold) this.repeat(direction, REPEAT_DELAY_MS);
  }

  repeatStop(event?: PointerEvent): void {
    if (!this.repeater || event && this.repeater.pointerId !== event.pointerId) return;

    clearTimeout(this.repeater.timer);

    const start = this.repeater.start;

    this.repeater = undefined;

    this.settle(start);
  }

  repeatCancel(event: PointerEvent): void {
    if (this.repeater?.pointerId !== event.pointerId) return;
    const local = this.repeater.startLocal;
    clearTimeout(this.repeater.timer);
    this.repeater = undefined;
    this.discardInteraction(local);
  }

  private repeat(direction: number, delay: number): void {
    const repeater = this.repeater;

    if (!repeater) return;

    repeater.timer = setTimeout(() => {
      if (this.repeater !== repeater) return;
      this.preview(this.value + direction * this.step);
      this.repeat(direction, REPEAT_EVERY_MS);
    }, delay);
  }

  // Drop both in-flight gestures and the previous binding's settle timer.
  protected resetInput(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    clearTimeout(this.repeater?.timer);
    this.repeater = undefined;
    this.linear = undefined;
    this.dragging = false;
    this.displayed.set(undefined);
    this.setLocal(null);
  }

  // Ends any drag: commit a changed value, otherwise drop the preview.
  protected settle(startValue: number): void {
    if (!this.dragging) return;
    if (this.rangeBlocked) { this.resetInput(); return; }
    this.dragging = false;

    const value = this.local();

    if (value !== null && value !== startValue) this.commit(value);
    else this.setLocal(null);
  }

  protected discardInteraction(local: number | null): void {
    if (!this.dragging) return;
    this.dragging = false;
    // Never restore an expired or superseded optimistic value. Action
    // steppers instead have an unsent draft with no settlement deadline.
    this.setLocal(this.card.field.role === 'action' || this.timer !== undefined ? local : null);
  }

  private setLocal(value: number | null): void {
    this.local.set(value);
    this.displayed.set(this.value);
  }

  ngOnDestroy(): void {
    this.displayed.destroy();

    clearTimeout(this.timer);
    clearTimeout(this.repeater?.timer);
    this.repeater = undefined;
    this.linear = undefined;
    this.dragging = false;
  }
}
