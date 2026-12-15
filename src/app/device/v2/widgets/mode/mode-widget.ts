import { AfterViewChecked, Component, ElementRef, Input, ViewChild } from '@angular/core';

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
export class ModeWidgetComponent extends WidgetBase implements AfterViewChecked {
  @Input() readOnly = false;
  @ViewChild('dropdown') private dropdown?: ElementRef<HTMLSelectElement>;
  get style(): string { return this.options.style ?? 'tiles'; }
  get current(): string { return typeof this.card.value === 'string' ? this.card.value : ''; }
  get showIcons(): boolean { return this.options.showIcons !== false; }
  get dropdownValue(): string { return this.choices.some(choice => choice.label === this.current) ? this.current : ''; }
  get dropdownPlaceholder(): string { return !this.choices.length ? '暂无选项' : this.current ? `当前：${this.current}` : '请选择'; }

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
    if (!this.card.disabled && !this.readOnly && choice !== this.current && this.choices.some(item => item.label === choice))
      this.act.emit({ kind: 'select', value: choice });
  }
}
