import { AfterViewInit, DestroyRef, Directive, ElementRef } from '@angular/core';

import { measureLegacyPanel } from '../../../compat/legacy-panel-measurement';
export { measureLegacyPanel } from '../../../compat/legacy-panel-measurement';

@Directive({ selector: '.panel', standalone: true })
export class LegacyPanelSizingDirective implements AfterViewInit {
  private resize?: ResizeObserver;
  private changes?: MutationObserver;
  constructor(private readonly element: ElementRef<HTMLElement>, destroy: DestroyRef) {
    destroy.onDestroy(() => { this.resize?.disconnect(); this.changes?.disconnect(); });
  }
  ngAfterViewInit(): void {
    if (typeof CSS === 'undefined' || CSS.supports('width', '1cqw')) return;
    const panel = this.element.nativeElement, update = () => measureLegacyPanel(panel);
    // Only old kernels need measured pixels; current browsers keep native container queries.
    update();
    this.resize = new ResizeObserver(update);
    this.resize.observe(panel);
    this.changes = new MutationObserver(records => {
      if (records.some(record => record.type === 'childList'
        ? record.target === panel || record.target instanceof HTMLElement && record.target.matches('app-page-widget,app-memory-widget')
        : record.target.parentElement === panel)) update();
    });
    this.changes.observe(panel, { childList: true, subtree: true, attributes: true, attributeFilter: ['style'] });
  }
}
