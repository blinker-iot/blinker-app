import { Component } from '@angular/core';

import { parseList } from '../../../../core/device-v2/page-widget';
import { levelValueCount } from '../../../../core/device-v2/page-widget-bindings';
import { UiIconComponent } from '../icon/ui-icon';
import { LevelWidgetComponent } from '../level/level-widget';
import { ValueTransitionDirective } from '../value-transition.directive';
import { RangeWidgetBase } from '../range-base';
import { numeric } from '../widget-kit';

// 档位选择: each step of a small integer range is a level; a range starting at 0 has 0 as "off".
@Component({
  selector: 'app-levels-widget',
  standalone: true,
  imports: [ValueTransitionDirective, UiIconComponent, LevelWidgetComponent],
  templateUrl: './levels-widget.html',
  styleUrls: ['./levels-widget.scss'],
  host: { '[class.rowc]': 'rows === 1', '[class.slider-fallback]': 'levelCount === 0' },
})
export class LevelsWidgetComponent extends RangeWidgetBase {
  get style(): string { return this.options.style ?? 'bars'; }
  get hasOff(): boolean { return this.min === 0; }
  get levelCount(): number { return levelValueCount(this.card.field); }

  get levels(): number[] {
    const values = Array.from({ length: this.levelCount }, (_, index) => this.min + index * this.step);
    return this.hasOff ? values.slice(1) : values;
  }

  private get selectedValue(): number | undefined { return this.local() ?? numeric(this.card.value); }

  // Only a real zero on a zero-based grid means off. -1 leaves every radio unchecked.
  get current(): number {
    const value = this.selectedValue;
    if (value === undefined) return -1;
    if (this.hasOff && value === 0) return 0;
    const index = this.levels.indexOf(value);
    return index < 0 ? -1 : index + 1;
  }

  name(level: number): string {
    return parseList(this.options.labels)[level - 1] || `${level} 档`;
  }

  get currentName(): string {
    const current = this.current;
    if (current === 0) return '已关闭';
    return current > 0 ? this.name(current) : String(this.selectedValue ?? '—');
  }

  set(level: number): void {
    const value = this.levels[level - 1];
    if (value === undefined) return;
    if (this.options.allowOff && this.hasOff && level === this.current) this.commit(this.min);
    else this.commit(value);
  }

  height(level: number): number { return 28 + 72 * level / this.levels.length; }
}
