import { Directive, EventEmitter, HostBinding, Input, Output } from '@angular/core';
import type { PageWidgetOptions } from '../../../core/device-v2/page-widget';
import { optionsOf, PanelCard, toneOf, WidgetAct } from './widget-kit';
import { capabilityDisplayName } from '../../../core/device-v2/display-metadata';

// Inputs and host attributes shared by every widget; the host is the card.
@Directive()
export abstract class WidgetBase {
  @Input({ required: true }) card!: PanelCard;
  @Output() act = new EventEmitter<WidgetAct>();

  @HostBinding('attr.data-appearance') get appearance() { return this.card.widget.appearance ?? null; }
  @HostBinding('attr.aria-disabled') get disabled() { return this.card.disabled ? 'true' : null; }
  @HostBinding('style.--ui-accent') get accent() { return toneOf(this.options); }
  get options(): PageWidgetOptions { return optionsOf(this.card); }

  get title(): string {
    const { field, widget } = this.card;
    const title = capabilityDisplayName(undefined, { key: field.key, kind: field.manifestKind,
      type: field.manifestType, valueType: field.valueType }, widget.title);

    return title.charAt(0).toUpperCase() + title.slice(1);
  }

  // Device, account, manifest, widget and endpoint must all survive a native
  // input gesture. A report or a label change alone does not retire the input.
  protected get controlBinding(): string {
    const { controlScope, widget, field } = this.card;
    return JSON.stringify([controlScope, widget.widgetId, widget.endpointKey,
      field.id, field.key, field.role, field.valueType]);
  }

  get showTitle(): boolean { return this.options.showTitle !== false; }
  get unit(): string { return this.card.field.unit ?? ''; }
  get rows(): number { return this.card.widget.grid.height; }
}
