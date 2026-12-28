import { Component } from '@angular/core';

import { UiIconComponent } from '../icon/ui-icon';
import { ValueTransitionDirective } from '../value-transition.directive';
import { SwitchWidgetBase } from '../switch-base';

// 胶囊开关行: icon, title and caption with a pill switch at the end.
@Component({
  selector: 'app-toggle-widget',
  standalone: true,
  imports: [ValueTransitionDirective, UiIconComponent],
  templateUrl: './toggle-widget.html',
  styleUrls: ['./toggle-widget.scss'],
})
export class ToggleWidgetComponent extends SwitchWidgetBase {
  protected buttonKeys: { id: number; binding: string }[] = [];
  protected spaceOn?: boolean;

  override ngOnChanges(): void {
    super.ngOnChanges();
    const binding = JSON.stringify([this.controlBinding, this.card.disabled || this.card.controlAvailable === false,
      !!this.options.confirm]);
    // Space activates on release. Retire the old button if the target or
    // intended action changed, keeping focus on idle State updates.
    const current = this.buttonKeys[0];
    if (current?.binding !== binding || (this.spaceOn !== undefined && this.spaceOn !== this.on)) {
      this.buttonKeys = [{ id: (current?.id ?? 0) + 1, binding }];
      this.spaceOn = undefined;
    }
  }

  protected buttonDown(event: KeyboardEvent): void {
    if (event.key === 'Enter' && event.repeat) event.preventDefault();
    if (event.key === ' ' && !event.repeat) this.spaceOn = this.on;
  }

  get iconStyle(): string { return this.options.iconStyle ?? 'circle'; }
  get caption(): string { return this.armed() ? this.state : this.options.caption ?? ''; }
}
