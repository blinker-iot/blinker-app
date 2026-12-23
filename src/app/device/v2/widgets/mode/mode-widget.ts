import { AfterViewChecked, Component, ElementRef, Input, OnChanges, ViewChild } from '@angular/core';

import { UiIconComponent } from '../icon/ui-icon';
import { WidgetBase } from '../widget-base';
import { choicesOf } from '../widget-kit';

// 模式宫格: an enumerated text endpoint as icon tiles, a segmented bar or chips.
// Choices may carry their own icon and tone (choiceIcons, choiceTones).
@Component({
  selector: 'app-mode-widget',
  standalone: true,
  imports: [UiIconComponent],
  templateUrl: './mode-widget.html',
  styleUrls: ['./mode-widget.scss'],
  host: { '[class.rowc]': 'rows === 1' },
})
export class ModeWidgetComponent extends WidgetBase implements OnChanges, AfterViewChecked {
  @Input() readOnly = false;
  @ViewChild('dropdown') private dropdown?: ElementRef<HTMLSelectElement>;
  inputKeys: { id: string }[] = [];
  private wasBlocked = false;
  private generation = 0;
  get inputBlocked(): boolean {
    const { field } = this.card;
    return this.card.disabled || this.readOnly || this.card.controlAvailable === false
      || !field.writable || field.role !== 'property' || field.valueType !== 'text' || !field.choices?.length;
  }

  ngOnChanges(): void {
    // Retire old controls when the target changes or access returns. A
    // delayed click or native change then has no listener on the old node.
    if (this.wasBlocked && !this.inputBlocked) this.generation++;
    this.wasBlocked = this.inputBlocked;
    // Native pickers may return an index. Adding/removing the leading
    // placeholder shifts every index, even if the enum itself is unchanged.
    const placeholder = this.style === 'dropdown' && !this.dropdownValue;
    const key = JSON.stringify([this.generation, this.controlBinding, this.style, placeholder, this.card.field.choices]);
    if (this.inputKeys[0]?.id !== key) this.inputKeys = [{ id: key }];
  }

  get style(): string { return this.options.style ?? 'tiles'; }
  get current(): string { return typeof this.card.value === 'string' ? this.card.value : ''; }
  get showIcons(): boolean { return this.options.showIcons !== false; }
  get dropdownValue(): string { return this.card.field.choices?.includes(this.current) ? this.current : ''; }
  get dropdownPlaceholder(): string {
    if (!this.choices.length) return '暂无选项';
    if (this.current) return `当前：${this.current}`;
    return this.inputBlocked ? '暂无读数' : '请选择';
  }

  ngAfterViewChecked(): void {
    // Native selects can auto-pick a new option when their option list changes.
    const input = this.dropdown?.nativeElement, value = this.dropdownValue;
    if (input && input.value !== value) input.value = value;
  }

  select(input: HTMLSelectElement): void {
    const value = input.value;
    // The native control must not pretend an unconfirmed value is device state.
    input.value = this.dropdownValue;
    this.pick(value);
  }

  // Tiles always draw an icon; segments and chips only the ones configured.
  get choices(): { label: string; icon: string; tone: string }[] {
    const tiles = this.style === 'tiles';
    return choicesOf(this.card).map(choice => ({ ...choice, icon: choice.icon || (tiles ? 'auto' : '') }));
  }

  pick(choice: string): void {
    if (!this.inputBlocked && choice !== this.current && this.choices.some(item => item.label === choice))
      this.act.emit({ kind: 'select', value: choice });
  }
}
