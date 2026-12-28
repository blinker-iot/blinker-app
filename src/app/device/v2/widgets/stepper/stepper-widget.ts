import { NgTemplateOutlet } from '@angular/common';
import { Component, ElementRef, Input, OnDestroy, ViewChild, signal } from '@angular/core';

import { UiIconComponent } from '../icon/ui-icon';
import { RangeWidgetBase } from '../range-base';
import { ValueTransitionDirective } from '../value-transition.directive';
import { numeric, numericInput, quantize } from '../widget-kit';

const SENT_MS = 1200;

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
  private stepStartedEmpty = false;
  private sentTimer?: ReturnType<typeof setTimeout>;
  private binding?: string;
  lastStep = 0;
  sendKeys: { id: string }[] = [];

  get hold(): boolean { return this.options.longPress !== false; }
  get showRange(): boolean { return this.options.showRange !== false; }
  get command(): boolean { return this.card.field.role === 'action'; }

  // The range minimum is a starting point for gestures and stateless actions.
  // It is not a device report, even when it happens to be zero.
  private get missingReading(): boolean {
    return !this.command && this.local() === null && numeric(this.card.value) === undefined;
  }
  get entryValue(): string { return this.missingReading ? '' : String(this.value); }
  override get reading(): { text: string; unit: string } {
    return this.missingReading ? { text: '—', unit: '' } : super.reading;
  }

  get inputBlocked(): boolean {
    const { field } = this.card;
    return this.card.disabled || this.readOnly || this.card.controlAvailable === false
      || !field.writable || (field.role !== 'property' && field.role !== 'action')
      || (field.valueType !== 'integer' && field.valueType !== 'number');
  }

  override ngOnChanges(): void {
    const binding = JSON.stringify([this.controlBinding, this.min, this.max, this.step, this.rows, this.unit]);
    const rebound = this.binding !== undefined && this.binding !== binding;
    if (this.binding !== binding) this.lastStep = quantize(this.max, this.min, this.max, this.step) ?? this.max;
    // Retire the pressed button with its listener when a target or control
    // window changes. Fresh keyboard and assistive clicks need no pointerdown.
    const sendKey = (this.inputBlocked ? 'blocked/' : 'ready/') + binding;
    if (this.sendKeys[0]?.id !== sendKey) this.sendKeys = [{ id: sendKey }];
    // A pending command can briefly disable the card. Keep its feedback,
    // but stop active gestures and discard input when control is revoked.
    if (rebound || this.inputBlocked) this.cancelNumber();
    const retire = rebound || this.readOnly || !this.card.field.writable || this.card.controlAvailable === false
      || (this.dragging && this.card.disabled);
    if (retire) this.resetInput();
    // A rejected or unconfirmed send retires its feedback, not the user's draft.
    if (retire || this.card.error) {
      clearTimeout(this.sentTimer);
      this.sentTimer = undefined;
      this.sent.set(false);
    }
    this.binding = binding;
    super.ngOnChanges();
    if (!this.numberEditing && this.numberInput) this.numberInput.nativeElement.value = this.entryValue;
  }

  private get parsedDraft(): number | undefined {
    const raw = numericInput(this.numberDraft);
    return raw !== undefined && raw >= this.min && raw <= this.max
      ? quantize(raw, this.min, this.max, this.step) : undefined;
  }

  get stepBase(): number {
    return this.numberEditing && this.numberDraft !== this.numberStart ? this.parsedDraft ?? this.value : this.value;
  }

  // Use the live draft as the starting point without submitting it first.
  private takeStepBase(): number | undefined {
    if (!this.numberEditing) return this.value;
    const input = this.numberInput?.nativeElement;
    if (!input || this.numberComposing) return undefined;
    if (this.parsedDraft === undefined) {
      this.finishNumber(input, true);
      return undefined;
    }
    const base = this.stepBase;
    this.cancelNumber(input, true);
    return base;
  }

  override nudge(direction: number): void {
    if (this.inputBlocked || this.dragging) return;
    const editing = this.numberEditing;
    const base = this.takeStepBase();
    if (base === undefined) return;
    const next = base + direction * this.step;
    if (editing && !this.command && !this.missingReading && quantize(next, this.min, this.max, this.step) === this.value) return;
    this.commit(next);
  }

  override repeatStart(event: PointerEvent, direction: number, hold = true): void {
    if (this.inputBlocked || this.dragging) return;
    this.stepStartedEmpty = this.numberEditing && this.missingReading;
    if (!this.numberEditing) return super.repeatStart(event, direction, hold);

    event.preventDefault();
    const base = this.takeStepBase();
    if (base === undefined) return;
    // Capture the pre-edit value for cancellation and keep all subsequent
    // repeats at one step, even when the typed value was far away.
    super.repeatStart(event, direction, hold);
    if (this.dragging) this.preview(base + direction * this.step);
  }

  beginNumber(input: HTMLInputElement): void {
    if (this.inputBlocked || this.numberEditing) return;
    this.numberEditing = true;
    this.numberStart = this.numberDraft = this.entryValue;
    this.numberInvalid = false;
    this.numberComposing = false;
    input.setCustomValidity('');
    input.value = this.numberDraft;
  }

  updateNumber(input: HTMLInputElement): void {
    if (!this.numberEditing || this.inputBlocked) return;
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
    if (this.inputBlocked || this.numberComposing) { this.cancelNumber(input); return false; }
    const value = this.parsedDraft;
    if (value === undefined) {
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
    this.numberInvalid = false;
    input.setCustomValidity('');
    // Focusing alone must not overwrite a newer device report. Actions keep
    // their existing draft-only behavior until an explicit send or Enter.
    if (changed && (this.missingReading || value !== this.value)) this.commit(value);
    input.value = this.entryValue;
    if (submit && this.command) this.send();
    return true;
  }

  cancelNumber(input = this.numberInput?.nativeElement, blur = false): void {
    this.numberEditing = false;
    this.numberInvalid = false;
    this.numberComposing = false;
    if (input) {
      input.setCustomValidity(''); input.value = this.entryValue;
      if (blur || input === input.ownerDocument.activeElement) input.blur();
    }
  }

  // An action only moves the value on screen; send() fires it.
  override commit(raw: number): void {
    if (this.inputBlocked) return;
    if (this.command) this.preview(raw);
    else super.commit(raw);
  }

  send(): void {
    if (this.inputBlocked || !this.command) return;
    if (this.numberEditing) {
      const input = this.numberInput?.nativeElement;
      if (input && this.finishNumber(input, true)) input.blur();
      return;
    }
    const value = this.value;
    if (quantize(value, this.min, this.max, this.step) !== value) return;
    this.sent.set(true);
    clearTimeout(this.sentTimer);
    this.sentTimer = setTimeout(() => this.sent.set(false), SENT_MS);
    this.act.emit({ kind: 'range', value });
  }

  protected override settle(startValue: number): void {
    if (this.command) this.dragging = false;
    else if (this.stepStartedEmpty && this.dragging) {
      // The range's start was a fallback. Drop the preview to see any first
      // report that arrived during the press before deciding whether to send.
      const selected = this.local();
      this.discardInteraction(null);
      if (selected !== null && (this.missingReading || selected !== this.value)) this.commit(selected);
    } else super.settle(startValue);
  }

  override ngOnDestroy(): void {
    this.cancelNumber();
    super.ngOnDestroy();
    clearTimeout(this.sentTimer);
  }
}
