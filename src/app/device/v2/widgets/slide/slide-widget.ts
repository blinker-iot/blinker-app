import { Component, signal } from '@angular/core';

import { UiIconComponent } from '../icon/ui-icon';
import { ValueTransitionDirective } from '../value-transition.directive';
import { SwitchWidgetBase } from '../switch-base';
import { clamp } from '../widget-kit';

// Share of the travel past which a released drag switches.
const SLIDE_THRESHOLD = 0.85;

// 滑动开关: dragging the knob across is itself the confirmation (relays, motors).
@Component({
  selector: 'app-slide-widget',
  standalone: true,
  imports: [ValueTransitionDirective, UiIconComponent],
  templateUrl: './slide-widget.html',
  styleUrls: ['./slide-widget.scss'],
})
export class SlideWidgetComponent extends SwitchWidgetBase {
  readonly position = signal<number | null>(null);
  private drag?: { pointerId: number; startX: number; travel: number; binding: string; on: boolean };

  get thumb(): number { return this.position() ?? (this.on ? 1 : 0); }

  get inputBlocked(): boolean { return this.card.disabled || this.card.controlAvailable === false; }

  override ngOnChanges(): void {
    super.ngOnChanges();
    if (this.drag && (this.inputBlocked || this.drag.binding !== this.controlBinding || this.drag.on !== this.on)) {
      this.clearDrag();
    }
  }

  start(event: PointerEvent): void {
    if (this.inputBlocked || this.drag) return;
    const knob = event.currentTarget as HTMLElement;
    const track = knob.parentElement!;
    const gap = parseFloat(getComputedStyle(track).paddingLeft);
    try { knob.setPointerCapture(event.pointerId); }
    catch { return; }
    this.drag = { pointerId: event.pointerId, startX: event.clientX, travel: track.clientWidth - knob.offsetWidth - 2 * gap,
      binding: this.controlBinding, on: this.on };
  }

  move(event: PointerEvent): void {
    if (this.drag?.pointerId !== event.pointerId) return;
    const base = this.on ? 1 : 0;
    this.position.set(clamp(base + (event.clientX - this.drag.startX) / Math.max(1, this.drag.travel), 0, 1));
  }

  end(event: PointerEvent): void {
    if (this.drag?.pointerId !== event.pointerId) return;
    const position = this.position() ?? (this.on ? 1 : 0);
    this.clearDrag();
    if (this.on ? position <= 1 - SLIDE_THRESHOLD : position >= SLIDE_THRESHOLD) this.toggle(!this.on, true);
  }

  cancel(event: PointerEvent): void {
    if (this.drag?.pointerId !== event.pointerId) return;
    this.clearDrag();
  }

  private clearDrag(): void {
    this.drag = undefined;
    this.position.set(null);
  }
}
