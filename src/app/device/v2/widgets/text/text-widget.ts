import { Component, Input } from '@angular/core';
import { UiIconComponent } from '../icon/ui-icon';
import { WidgetBase } from '../widget-base';
import { numericDraft } from '../widget-kit';

// 文本输入: a writable text or number in a one-piece composer: the field, its
// counter and the send key share one box; the head shows what the device holds.
@Component({
  selector: 'app-text-widget',
  standalone: true,
  imports: [UiIconComponent],
  templateUrl: './text-widget.html',
  styleUrls: ['./text-widget.scss'],
  host: { '[class.compact-multiline]': 'multiline && rows <= 2' },
})

export class TextWidgetComponent extends WidgetBase {
  @Input() readOnly = false;

  get numeric(): boolean { return this.card.field.valueType === 'number' || this.card.field.valueType === 'integer'; }
  get keyboard(): string | null {
    if (!this.numeric) return null;
    const { valueType, minimum } = this.card.field;
    return valueType === 'integer' && minimum != null && minimum >= 0 ? 'numeric' : 'decimal';
  }
  get blocked(): boolean {
    const { field } = this.card;
    return this.card.disabled || this.card.controlAvailable === false || !field.writable
      || (field.role !== 'property' && field.role !== 'action') || (!this.numeric && field.valueType !== 'text');
  }
  get inputKey(): string {
    return this.controlBinding + '/' + (this.readOnly || this.blocked ? 'blocked' : 'ready');
  }
  get invalidNumber(): boolean {
    return this.numeric && this.card.draft !== '' && numericDraft(this.card.field, this.card.draft) === undefined;
  }
  get entryHint(): string {
    const { minimum, maximum, step } = this.card.field;
    const range = minimum != null && maximum != null ? `${minimum}–${maximum}`
      : minimum != null ? `不小于 ${minimum}` : maximum != null ? `不大于 ${maximum}` : '';
    return [this.card.field.valueType === 'integer' ? '请输入整数' : '请输入数值', range,
      step != null ? `步长 ${step}` : ''].filter(Boolean).join(' · ');
  }
  get limit(): number | null { return this.card.field.maxLength ?? null; }

  get last(): string {
    const value = this.card.value;

    if (value === undefined || value === null) return '尚未发送';
    if (value === '') return this.numeric ? '尚未发送' : '当前（空文本）';

    return `当前 ${this.card.display}`;
  }

  get multiline(): boolean { return !!this.options.multiline && !this.numeric; }

  get canSend(): boolean {
    const { field, draft } = this.card;
    if (this.readOnly || this.blocked) return false;
    if (this.numeric) return numericDraft(field, draft) !== undefined;
    return !field.choices?.length || field.choices.includes(draft);
  }

  get counter(): string {
    const length = [...this.card.draft].length;

    return this.limit ? `${length}/${this.limit}` : String(length);
  }

  draft(value: string): void {
    if (!this.readOnly && !this.blocked) this.act.emit({ kind: 'draft', value });
  }

  send(event?: Event): void {
    // Enter may confirm an IME candidate, including legacy WebView's 229 key.
    // Leave its default action intact; only an explicit submit emits commit.
    const keyboard = event as KeyboardEvent | undefined;
    if (keyboard?.isComposing || keyboard?.keyCode === 229) return;

    if (this.canSend) this.act.emit({ kind: 'commit' });
  }
}
