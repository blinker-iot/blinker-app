import { Component, OnChanges, OnDestroy, signal } from '@angular/core';

import { UiIconComponent } from '../icon/ui-icon';
import { WidgetBase } from '../widget-base';
import { choicesOf } from '../widget-kit';

const SENT_MS = 1200;

// 指令键盘: an action with allowed values, one key per value, e.g. IR remote keys
// or buzzer tunes. A key sends its value; an action keeps no state, so the key
// just pressed only glows for a moment. An emitted choice is not a receipt.
@Component({
  selector: 'app-keys-widget',
  standalone: true,
  imports: [UiIconComponent],
  templateUrl: './keys-widget.html',
  styleUrls: ['./keys-widget.scss'],
  host: { '[class.inline]': 'rows === 1', '[style.--ui-keypad-rows]': 'keypadRows' },
})
export class KeysWidgetComponent extends WidgetBase implements OnChanges, OnDestroy {
  readonly sent = signal<string | null>(null);
  private timer?: ReturnType<typeof setTimeout>;
  private binding?: string;

  get blocked(): boolean { return this.card.disabled || this.card.controlAvailable === false || !this.card.field.writable; }
  get keys(): { label: string; icon: string; tone: string }[] { return choicesOf(this.card); }

  // As many rows of keys as the card has rows, filled evenly.
  get columns(): number {
    const count = this.keys.length || 1;
    return Math.ceil(count / Math.min(count, this.rows));
  }

  get keypadRows(): number { return Math.max(1, Math.ceil(this.keys.length / this.columns)); }

  ngOnChanges(): void {
    const label = this.sent();
    if (label !== null && (this.binding !== this.controlBinding || this.card.error
      || this.card.controlAvailable === false || !this.card.field.writable || !this.card.field.choices?.includes(label))) {
      clearTimeout(this.timer);
      this.sent.set(null);
    }
    this.binding = this.controlBinding;
  }

  press(label: string): void {
    if (this.blocked || !this.card.field.choices?.includes(label)) return;
    this.sent.set(label);
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.sent.set(null), SENT_MS);
    this.act.emit({ kind: 'select', value: label });
  }

  ngOnDestroy(): void {
    clearTimeout(this.timer);
  }
}
