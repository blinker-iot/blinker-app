import { NgTemplateOutlet } from '@angular/common';
import { Component, ElementRef, Input, OnDestroy, ViewChild, signal } from '@angular/core';

import { UiIconComponent } from '../icon/ui-icon';
import { RangeWidgetBase } from '../range-base';
import { ValueTransitionDirective } from '../value-transition.directive';
import { quantize } from '../widget-kit';

const SENT_MS = 1200;

interface DraftBinding {
  widgetId: string;
  endpointKey: string;
  fieldId: number;
  fieldKey: string;
  command: boolean;
}

// 数值步进器: − value +; one row high it becomes a row with the value between the buttons.
// Bound to an action (e.g. "turn to 90°") it has no state to follow: − / + only
// pick the value on screen and the send key fires it.
@Component({
  selector: 'app-stepper-widget',
  standalone: true,
  imports: [ValueTransitionDirective, UiIconComponent, NgTemplateOutlet],
  templateUrl: './stepper-widget.html',
  styleUrls: ['./stepper-widget.scss'],
  host: { '[class.rowc]': 'rows === 1' },
})
export class StepperWidgetComponent extends RangeWidgetBase implements OnDestroy {
  @Input() readOnly = false;
  @ViewChild('numberInput') private numberInput?: ElementRef<HTMLInputElement>;
  readonly sent = signal(false);
  numberEditing = false;
  numberDraft = '';
  numberInvalid = false;
  numberComposing = false;
  private numberStart = '';
  private numberScope?: { min: number; max: number; step: number; rows: number; unit: string };
  private sentTimer?: ReturnType<typeof setTimeout>;
  private binding?: DraftBinding;

  get hold(): boolean { return this.options.longPress !== false; }
  get showRange(): boolean { return this.options.showRange !== false; }
  get command(): boolean { return this.card.field.role === 'action'; }

  override ngOnChanges(): void {
    const { widget, field } = this.card;
    const binding: DraftBinding = { widgetId: widget.widgetId, endpointKey: widget.endpointKey,
      fieldId: field.id, fieldKey: field.key, command: this.command };
    const previous = this.binding;
    const rebound = !!previous && (previous.widgetId !== binding.widgetId || previous.endpointKey !== binding.endpointKey
      || previous.fieldId !== binding.fieldId || previous.fieldKey !== binding.fieldKey || previous.command !== binding.command);
    const scope = this.numberScope;

    if (rebound || this.card.disabled || this.readOnly || scope && (scope.min !== this.min || scope.max !== this.max
      || scope.step !== this.step || scope.rows !== this.rows || scope.unit !== this.unit)) this.cancelNumber();

    if (rebound && (previous!.command || binding.command)) {
      this.resetInput();
      clearTimeout(this.sentTimer);
      this.sentTimer = undefined;
      this.sent.set(false);
    }

    this.binding = binding;
    super.ngOnChanges();
    if (!this.numberEditing && this.numberInput) this.numberInput.nativeElement.value = String(this.value);
  }

  beginNumber(input: HTMLInputElement): void {
    if (this.card.disabled || this.readOnly || this.numberEditing) return;
    this.numberEditing = true;
    this.numberStart = this.numberDraft = String(this.value);
    this.numberScope = { min: this.min, max: this.max, step: this.step, rows: this.rows, unit: this.unit };
    this.numberInvalid = false;
    this.numberComposing = false;
    input.setCustomValidity('');
    input.value = this.numberDraft;
  }

  updateNumber(input: HTMLInputElement): void {
    if (!this.numberEditing || this.card.disabled || this.readOnly) return;
    this.numberDraft = input.value;
    this.numberInvalid = false;
    input.setCustomValidity('');
  }

  numberKey(event: KeyboardEvent, input: HTMLInputElement): void {
    if (event.isComposing || event.keyCode === 229 || this.numberComposing || !this.numberEditing) return;
    if (event.key === 'Escape') {
      event.preventDefault(); event.stopPropagation(); this.cancelNumber(input, true);
    } else if (event.key === 'Enter') {
      event.preventDefault(); event.stopPropagation();
      if (this.finishNumber(input, true)) input.blur();
    }
  }

  finishNumber(input: HTMLInputElement, submit = false): boolean {
    if (!this.numberEditing) return false;
    const raw = Number(this.numberDraft);
    if (this.card.disabled || this.readOnly || this.numberComposing) { this.cancelNumber(input); return false; }
    if (!this.numberDraft.trim() || !Number.isFinite(raw) || raw < this.min || raw > this.max) {
      if (!submit) this.cancelNumber(input);
      else {
        this.numberInvalid = true;
        input.setCustomValidity(`请输入 ${this.min} 至 ${this.max} 范围内的有效数值`);
        input.reportValidity();
      }
      return false;
    }
    const changed = this.numberDraft !== this.numberStart;
    this.numberEditing = false;
    this.numberScope = undefined;
    this.numberInvalid = false;
    input.setCustomValidity('');
    const value = quantize(raw, this.min, this.max, this.step);
    // Focusing alone must not overwrite a newer device report. Actions keep
    // their existing draft-only behavior until an explicit send or Enter.
    if (changed && value !== this.value) this.commit(value);
    input.value = String(this.value);
    if (submit && this.command) this.send();
    return true;
  }

  cancelNumber(input = this.numberInput?.nativeElement, blur = false): void {
    this.numberEditing = false;
    this.numberScope = undefined;
    this.numberInvalid = false;
    this.numberComposing = false;
    if (input) {
      input.setCustomValidity(''); input.value = String(this.value);
      if (blur || input === input.ownerDocument.activeElement) input.blur();
    }
  }

  // An action only moves the value on screen; send() fires it.
  override commit(raw: number): void {
    if (this.card.disabled || this.readOnly) return;
    if (this.command) this.preview(raw);
    else super.commit(raw);
  }

  send(): void {
    if (this.card.disabled || this.readOnly || !this.command) return;
    if (this.numberEditing) {
      const input = this.numberInput?.nativeElement;
      if (input && this.finishNumber(input, true)) input.blur();
      return;
    }
    this.act.emit({ kind: 'range', value: this.value });
    this.sent.set(true);
    clearTimeout(this.sentTimer);
    this.sentTimer = setTimeout(() => this.sent.set(false), SENT_MS);
  }

  protected override settle(startValue: number): void {
    if (this.command) this.dragging = false;
    else super.settle(startValue);
  }

  override ngOnDestroy(): void {
    this.cancelNumber();
    super.ngOnDestroy();
    clearTimeout(this.sentTimer);
  }
}
