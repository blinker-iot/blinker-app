import { Directive, ElementRef, inject, signal } from '@angular/core';

// The picker's probe may have succeeded before the screen was reopened
// offline. Use the visible image itself, without requesting the URL again.
// Its host view is keyed by URL so late events belong to the old element.
@Directive({
  selector: 'img[appOriginalBackdrop]',
  standalone: true,
  host: {
    '[style.visibility]': "ready() ? null : 'hidden'",
    '(load)': 'loaded()',
    '(error)': 'ready.set(false)',
  },
})
export class OriginalBackdropDirective {
  private readonly image = inject<ElementRef<HTMLImageElement>>(ElementRef).nativeElement;
  protected readonly ready = signal(false);

  protected loaded(): void {
    this.ready.set(this.image.naturalWidth > 0 && this.image.naturalHeight > 0);
  }

  // During a source change the parent's view query may still point to the
  // previous node until Angular finishes refreshing the embedded view.
  visibleFor(url: string | undefined): boolean {
    return !!url && this.ready() && this.image.getAttribute('src') === url;
  }
}
