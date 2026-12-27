import { Component, OnChanges, OnDestroy, signal } from '@angular/core';

import { UiIconComponent } from '../icon/ui-icon';
import { WidgetBase } from '../widget-base';

// The allowed values of a direction pad, in declaration order.
const DIRECTIONS = ['up', 'down', 'left', 'right', 'center'] as const;
type Direction = typeof DIRECTIONS[number];
const SENT_MS = 1200;

// 方向键: an action whose four or five allowed values are, in order, up, down,
// left, right and the centre key, e.g. a car or a pan-tilt head. A tap sends a
// direction once. With `momentary` a direction runs while held and its release
// sends the centre key (stop), which must always go out.
@Component({
  selector: 'app-dpad-widget',
  standalone: true,
  imports: [UiIconComponent],
  templateUrl: './dpad-widget.html',
  styleUrls: ['./dpad-widget.scss'],
})
export class DpadWidgetComponent extends WidgetBase implements OnChanges, OnDestroy {
  readonly directions = DIRECTIONS;
  // The direction held down, or the key just sent.
  readonly active = signal<Direction | null>(null);
  private held?: { pointerId: number; binding: string; stop: string };
  private timer?: ReturnType<typeof setTimeout>;

  // A held direction is never disabled under the finger: its release still has to arrive.
  override get disabled() { return !this.available || this.card.disabled && !this.held ? 'true' : null; }

  get available(): boolean { return this.card.controlAvailable !== false && this.card.field.writable; }

  get momentary(): boolean { return this.options.momentary === true && !!this.choice('center'); }

  get status(): string {
    const direction = this.active();
    if (!direction) return '';
    return this.held ? `${this.choice(direction)} 中` : `已发送 ${this.choice(direction)}`;
  }

  choice(direction: Direction): string | undefined {
    return this.card.field.choices?.[DIRECTIONS.indexOf(direction)];
  }

  ngOnChanges(): void {
    if (this.held && !this.ownsHold()) {
      this.held = undefined;
      this.active.set(null);
    }
  }

  // Pending alone disables new presses, but the same target still needs its stop.
  private ownsHold(): boolean {
    return !!this.held && this.available && this.held.binding === this.controlBinding
      && this.held.stop === this.choice('center');
  }

  // Momentary: pressing a direction sends it at once and keeps the pointer.
  press(event: PointerEvent, direction: Direction): void {
    const stop = this.choice('center');
    if (!this.momentary || !stop || direction === 'center' || !this.available || this.card.disabled || this.held || event.button !== 0) return;
    try { (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId); }
    catch { return; }
    this.held = { pointerId: event.pointerId, binding: this.controlBinding, stop };
    this.clear();
    this.active.set(direction);
    this.send(direction);
  }

  release(event?: PointerEvent): void {
    if (!this.held || event && event.pointerId !== this.held.pointerId) return;
    const sendStop = this.ownsHold();
    this.held = undefined;
    this.active.set(null);
    if (sendStop) this.send('center');
  }

  // A tap: every key without momentary, the centre key with it.
  tap(direction: Direction): void {
    if ((this.momentary && direction !== 'center') || !this.available || this.card.disabled) return;
    if (this.held) {
      if (direction === 'center') this.release();
      return;
    }
    this.send(direction);
    this.active.set(direction);
    this.clear();
    this.timer = setTimeout(() => this.active.set(null), SENT_MS);
  }

  ngOnDestroy(): void {
    this.clear();
    this.release();
  }

  private send(direction: Direction): void {
    const value = this.choice(direction);
    if (value !== undefined) this.act.emit({ kind: 'select', value });
  }

  private clear(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
  }
}
