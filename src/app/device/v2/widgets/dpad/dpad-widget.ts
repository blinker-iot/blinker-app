import { Component, OnChanges, OnDestroy, signal } from '@angular/core';

import { UiIconComponent } from '../icon/ui-icon';
import { WidgetBase } from '../widget-base';

// The allowed values of a direction pad, in declaration order.
const DIRECTIONS = ['up', 'down', 'left', 'right', 'center'] as const;
type Direction = typeof DIRECTIONS[number];
const TAP_MS = 1200;
type PressOwner = { pointerId: number } | { key: string };
interface TapTarget { direction: Direction; binding: string; label: string; momentary: boolean }

// 方向键: an action whose four or five allowed values are, in order, up, down,
// left, right and the centre key, e.g. a car or a pan-tilt head. A tap sends a
// direction once. With `momentary` release requests the centre key (stop).
// The panel owns dispatch and command receipts. This widget only observes input.
@Component({
  selector: 'app-dpad-widget',
  standalone: true,
  imports: [UiIconComponent],
  templateUrl: './dpad-widget.html',
  styleUrls: ['./dpad-widget.scss'],
  host: { '(window:blur)': 'release()' },
})
export class DpadWidgetComponent extends WidgetBase implements OnChanges, OnDestroy {
  readonly directions = DIRECTIONS;
  // The direction held down, or the key just tapped.
  readonly active = signal<Direction | null>(null);
  private held?: { owner: PressOwner; direction: Direction; binding: string; label: string; stop: string };
  private pointerTap?: TapTarget & { pointerId: number; released: boolean };
  private spaceTap?: TapTarget;
  private tapFeedback?: { binding: string; label: string };
  private timer?: ReturnType<typeof setTimeout>;

  // Pending must not disable the held button before its release arrives.
  override get disabled() { return !this.available || this.card.disabled && !this.held ? 'true' : null; }

  get available(): boolean { return this.card.controlAvailable !== false && this.card.field.writable; }

  blocked(direction: Direction): boolean {
    return !this.available || (this.card.disabled && this.held?.direction !== direction);
  }

  get momentary(): boolean { return this.options.momentary === true && !!this.choice('center'); }

  get status(): string {
    const direction = this.active();
    if (!direction || this.card.error) return '';
    if (this.held) return `正按住 ${this.held.label}`;
    return this.tapFeedback ? `刚按下 ${this.tapFeedback.label}` : '';
  }

  choice(direction: Direction): string | undefined {
    return this.card.field.choices?.[DIRECTIONS.indexOf(direction)];
  }

  ngOnChanges(): void {
    if (this.pointerTap && !this.ownsTap(this.pointerTap)) this.pointerTap = undefined;
    if (this.spaceTap && !this.ownsTap(this.spaceTap)) this.spaceTap = undefined;
    const direction = this.active();
    if (this.tapFeedback && (!direction || !this.available || this.card.error
      || this.tapFeedback.binding !== this.controlBinding || this.tapFeedback.label !== this.choice(direction))) this.clearTap();
    if (this.held && !this.ownsHold()) {
      this.held = undefined;
      this.active.set(null);
    } else if (this.held && this.held.label !== this.choice(this.held.direction)) {
      // Don't highlight a replacement label. The same endpoint still owns its stop.
      this.active.set(null);
    }
  }

  // Pending alone disables new presses, but the same target still needs its stop.
  private ownsHold(): boolean {
    return !!this.held && this.available && this.held.binding === this.controlBinding
      && this.held.stop === this.choice('center');
  }

  // Buttons are reused by direction, even when the card or mode changes.
  private tapTarget(direction: Direction): TapTarget | undefined {
    const label = this.choice(direction);
    return label && this.available && !this.card.disabled
      ? { direction, binding: this.controlBinding, label, momentary: this.momentary } : undefined;
  }

  private ownsTap(tap: TapTarget, direction = tap.direction): boolean {
    return this.available && !this.card.disabled && tap.direction === direction
      && tap.binding === this.controlBinding && tap.momentary === this.momentary && tap.label === this.choice(direction);
  }

  // Momentary keys own the release. Ordinary taps and the centre key keep
  // native button activation, with repeated keydowns suppressed.
  keyDown(event: KeyboardEvent, direction: Direction): void {
    if (event.key === 'Escape') { this.keyBlur(direction); return; }
    if (event.key !== 'Enter' && event.key !== ' ') return;
    if (!this.momentary || direction === 'center') {
      if (event.repeat) event.preventDefault();
      else if (event.key === ' ') this.spaceTap = this.tapTarget(direction);
      return;
    }
    event.preventDefault();
    if (event.repeat || event.isComposing || this.held || this.blocked(direction)) return;
    this.begin(direction, { key: event.key });
  }

  keyUp(event: KeyboardEvent, direction: Direction): void {
    // Space activates a native button on keyup, after the DOM may have been
    // rebound. Cancel only the stale default, never all detail=0 clicks.
    if (event.key === ' ') {
      if (!this.spaceTap || !this.ownsTap(this.spaceTap, direction)) event.preventDefault();
      this.spaceTap = undefined;
    }
    const held = this.held;
    if (!held || !('key' in held.owner) || held.direction !== direction || held.owner.key !== event.key) return;
    event.preventDefault();
    this.release();
  }

  keyBlur(direction: Direction): void {
    if (this.spaceTap?.direction === direction) this.spaceTap = undefined;
    if (this.held?.direction === direction && 'key' in this.held.owner) this.release();
  }

  press(event: PointerEvent, direction: Direction): void {
    if (event.button !== 0) return;
    this.pointerTap = undefined;
    if (!this.available || this.card.disabled) return;
    if (!this.momentary || direction === 'center') {
      const tap = this.tapTarget(direction);
      if (tap) this.pointerTap = { ...tap, pointerId: event.pointerId, released: false };
      return;
    }
    if (this.held) return;
    try { (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId); }
    catch { return; }
    this.begin(direction, { pointerId: event.pointerId });
  }

  private begin(direction: Direction, owner: PressOwner): void {
    const stop = this.choice('center');
    const label = this.choice(direction);
    if (!stop || !label) return;
    this.clearTap();
    this.held = { owner, direction, binding: this.controlBinding, label, stop };
    this.active.set(direction);
    this.send(direction);
  }

  release(event?: PointerEvent, direction?: Direction): void {
    const tap = this.pointerTap;
    if (!event) { this.pointerTap = undefined; this.spaceTap = undefined; }
    else if (tap && tap.pointerId === event.pointerId) {
      // Touch can release implicit capture between pointerup and click.
      if (event.type === 'pointerup' && tap.direction === direction) tap.released = true;
      else if (event.type !== 'lostpointercapture' || !tap.released) this.pointerTap = undefined;
    }
    if (!this.held || event && (!('pointerId' in this.held.owner) || event.pointerId !== this.held.owner.pointerId)) return;
    const sendStop = this.ownsHold();
    this.held = undefined;
    this.active.set(null);
    if (sendStop) this.send('center');
  }

  // A tap: every key without momentary, the centre key with it.
  tap(direction: Direction, event: MouseEvent): void {
    const tap = this.pointerTap;
    const owned = tap?.released && this.ownsTap(tap, direction)
      && (!('pointerId' in event) || event.pointerId === tap.pointerId);
    this.pointerTap = undefined;
    if (event.detail > 0 && !owned) return;
    if ((this.momentary && direction !== 'center') || !this.available || this.card.disabled) return;
    if (this.held) {
      if (direction === 'center') this.release();
      return;
    }
    const label = this.choice(direction);
    if (!label) return;
    this.clearTap();
    this.tapFeedback = { binding: this.controlBinding, label };
    this.active.set(direction);
    this.timer = setTimeout(() => this.clearTap(), TAP_MS);
    this.send(direction);
  }

  ngOnDestroy(): void {
    this.clearTap();
    this.release();
  }

  private send(direction: Direction): void {
    const value = this.choice(direction);
    if (value !== undefined) this.act.emit({ kind: 'select', value });
  }

  private clearTap(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.tapFeedback = undefined;
    if (!this.held) this.active.set(null);
  }
}
