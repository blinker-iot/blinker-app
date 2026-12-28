import { Directive, OnChanges, OnDestroy, signal } from '@angular/core';

import { WidgetBase } from './widget-base';
import type { PanelCard } from './widget-kit';

const CONFIRM_WINDOW_MS = 3000;

interface SwitchConfirmation {
  binding: string;
  value: PanelCard['value'];
  expiresAt: number;
}

// Shared state of writable booleans (tile, toggle and slide).
@Directive()
export abstract class SwitchWidgetBase extends WidgetBase implements OnChanges, OnDestroy {
  readonly armed = signal(false);
  private timer?: ReturnType<typeof setTimeout>;
  private confirmation?: SwitchConfirmation;

  private get switchBlocked(): boolean {
    return this.card.disabled || this.card.controlAvailable === false;
  }

  get on(): boolean { return this.card.value === true; }
  get onText(): string { return this.options.onText ?? '已开启'; }
  get offText(): string { return this.options.offText ?? '已关闭'; }

  get state(): string {
    if (this.armed()) return '再次点击确认';
    return this.on ? this.onText : this.offText;
  }

  ngOnChanges(): void {
    this.syncConfirmation();
  }

  // A held key is one activation, never the second confirmation.
  keyToggle(event: Event, confirmed = false): void {
    event.preventDefault();
    if (!(event as KeyboardEvent).repeat) this.toggle(!this.on, confirmed);
  }

  // With `confirm`, the first tap arms the switch and a second one within the window sends.
  toggle(next = !this.on, confirmed = false): void {
    this.syncConfirmation();
    if (this.switchBlocked || next === this.on) return;

    if (this.options.confirm && !confirmed && !this.armed()) {
      const confirmation: SwitchConfirmation = {
        binding: this.controlBinding, value: this.card.value, expiresAt: performance.now() + CONFIRM_WINDOW_MS,
      };
      this.confirmation = confirmation;
      this.armed.set(true);
      this.timer = setTimeout(() => {
        if (this.confirmation === confirmation) this.clearConfirmation();
      }, CONFIRM_WINDOW_MS);
      return;
    }

    this.clearConfirmation();
    this.act.emit({ kind: 'toggle', value: next });
  }

  // A confirmation belongs to the observed operation, not the lifetime of a
  // cached widget. Cosmetic refreshes keep its original deadline unchanged.
  private syncConfirmation(): void {
    const confirmation = this.confirmation;
    // Input can be dispatched before an overdue timer callback.
    if (confirmation && (performance.now() >= confirmation.expiresAt || this.switchBlocked || !this.options.confirm
      || confirmation.value !== this.card.value || confirmation.binding !== this.controlBinding)) this.clearConfirmation();
  }

  private clearConfirmation(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.confirmation = undefined;
    this.armed.set(false);
  }

  ngOnDestroy(): void {
    this.clearConfirmation();
  }
}
