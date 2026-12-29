import { Component, OnChanges, OnDestroy, signal } from '@angular/core';

import { UiIconComponent } from '../icon/ui-icon';
import { ValueTransitionDirective } from '../value-transition.directive';
import { WidgetBase } from '../widget-base';

// Matches the hold progress of .act.holding and .op-hold.
const HOLD_MS = 800;
const COOLDOWN_MS = 650;

interface PendingHold {
  binding: string;
  key?: string;
  pointerId?: number;
  timer?: ReturnType<typeof setTimeout>;
}

// 场景按钮: an action endpoint as a round key, or as an action card (a card
// two rows tall, a bar one row tall) that is pressed as a whole.
@Component({
  selector: 'app-action-widget',
  standalone: true,
  imports: [ValueTransitionDirective, UiIconComponent],
  templateUrl: './action-widget.html',
  styleUrls: ['./action-widget.scss'],
  host: {
    '[class.op-card]': 'shape === "card"',
    '[class.wide]': 'rows === 1',
    '(window:blur)': 'cancelPress()',
  },
})
export class ActionWidgetComponent extends WidgetBase implements OnChanges, OnDestroy {
  readonly holding = signal(false);
  private readonly cooling = signal(false);
  private cooldown?: ReturnType<typeof setTimeout>;
  private binding?: string;
  private tapBinding?: string;
  private hold?: PendingHold;

  get shape(): string { return this.options.shape ?? 'circle'; }
  get icon(): string { return this.options.icon ?? 'play'; }
  get blocked(): boolean { return this.card.disabled || this.card.controlAvailable === false; }

  // The panel exposes pending and errors, but no execution receipt. Neither
  // elapsed time nor the end of pending confirms a successful device action.
  private get pending(): boolean { return this.card.disabled && this.card.controlAvailable === true; }
  get active(): boolean { return !this.card.error && (this.pending || this.cooling()); }

  get caption(): string {
    if (this.pending && !this.card.error) return '等待响应…';
    return this.options.hold ? `长按 ${HOLD_MS / 1000} 秒执行` : '轻点执行';
  }

  // Taller round keys have room for the caption; a one-row card shows it in its copy.
  get showCaption(): boolean { return this.shape === 'card' || this.rows > 1; }

  ngOnChanges(): void {
    const binding = this.shape + '/' + this.controlBinding;
    if (this.binding !== binding || this.blocked) this.cancelPress();
    if (this.binding !== binding || this.card.controlAvailable === false) this.clearCooldown();
    if (this.hold && !this.options.hold) this.holdEnd();
    if (this.options.hold) this.tapBinding = undefined;
    this.binding = binding;
  }

  tap(event: MouseEvent): void {
    // Keyboard and assistive clicks have no preceding pointerdown.
    const current = !event.detail || this.tapBinding === this.controlBinding;
    this.tapBinding = undefined;
    if (current && !this.options.hold) this.run();
  }

  holdStart(event: PointerEvent): void {
    if (event.button > 0 || event.isPrimary === false || this.hold || this.blocked || this.cooling()) return;
    if (!this.options.hold) {
      this.tapBinding = this.controlBinding;
      return;
    }
    event.preventDefault();
    this.beginHold({ binding: this.controlBinding, pointerId: event.pointerId });
  }

  keyDown(event: KeyboardEvent): void {
    if (event.key === 'Escape') { this.cancelPress(); return; }
    if (event.key !== 'Enter' && event.key !== ' ') return;
    if (!this.options.hold && !event.repeat) return;
    event.preventDefault();
    if (event.repeat || event.isComposing || this.hold || this.blocked || this.cooling()) return;
    this.beginHold({ binding: this.controlBinding, key: event.key });
  }

  keyUp(event: KeyboardEvent): void {
    if (this.hold?.key === event.key) this.holdEnd();
  }

  private beginHold(hold: PendingHold): void {
    this.hold = hold;
    this.holding.set(true);
    hold.timer = setTimeout(() => {
      if (this.hold !== hold) return;
      this.holdEnd();
      if (this.options.hold && hold.binding === this.controlBinding) this.run();
    }, HOLD_MS);
  }

  holdEnd(event?: PointerEvent): void {
    if (event && this.hold && (this.hold.key !== undefined || event.pointerId !== this.hold.pointerId)) return;
    clearTimeout(this.hold?.timer);
    this.hold = undefined;
    this.holding.set(false);
  }

  cancelPress(event?: PointerEvent): void {
    this.tapBinding = undefined;
    this.holdEnd(event);
  }

  private run(): void {
    if (this.blocked || this.cooling()) return;
    // Guard synchronous subscribers as well as rapid double taps.
    this.cooling.set(true);
    this.cooldown = setTimeout(() => this.clearCooldown(), COOLDOWN_MS);
    this.act.emit({ kind: 'invoke' });
  }

  private clearCooldown(): void {
    clearTimeout(this.cooldown);
    this.cooldown = undefined;
    this.cooling.set(false);
  }

  ngOnDestroy(): void {
    this.cancelPress();
    this.clearCooldown();
  }
}
