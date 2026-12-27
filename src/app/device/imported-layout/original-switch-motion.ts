import { signal } from '@angular/core';

// Layouter2's measured playback rate was 1.2 (900/760 ms before scaling).
// This clock only moves the lens. It never emits a command or supplies State.
const OUTBOUND = 750;
const LANDING = 633;
const CHECKPOINT = 90;
const MIN_FEEDBACK = 240;
const DRAG_RETURN = 350;
const TRAVEL = 22;

export class OriginalSwitchMotion {
  readonly phase = signal<'outbound' | 'landing' | 'return' | 'dragging' | 'drag-returning' | 'awaiting' | null>(null);
  toOn = false;
  translate = 0;
  private startX = 0;
  private scale = 1;
  private peak = 0;
  private reversed = false;
  private cancelledClick = false;
  get atEdge(): boolean { return (this.toOn ? this.translate : TRAVEL - this.translate) >= TRAVEL * 0.9; }
  private source = '';
  private pointer?: number;
  private committed = false;
  private ready = false;
  private started = 0;
  private confirmed = false;
  private awaiting = false;
  private timer?: ReturnType<typeof setTimeout>;

  sync(source: string, on: boolean, awaiting: boolean): void {
    if (source !== this.source) {
      this.reset();
      this.cancelledClick = false;
      this.source = source;
    }
    this.confirmed = on;
    this.awaiting = awaiting;
    const phase = this.phase();
    if (phase === 'outbound' || phase === 'awaiting') this.settle();
    else if ((phase === 'landing' || phase === 'return') && (on === this.toOn) !== (phase === 'landing')) {
      // Newer feedback always wins, including a late correction on the way down.
      this.reset();
    }
  }

  preview(e: PointerEvent, scale = 1): void {
    if (!this.source || this.awaiting || e.isPrimary === false || e.button !== 0) return;
    this.cancelledClick = false;
    this.lift();
    this.pointer = e.pointerId ?? 0;
    this.startX = e.clientX;
    this.scale = scale > 0 ? scale : 1;
    this.peak = 0;
    this.reversed = false;
  }

  move(e: PointerEvent): void {
    if (this.pointer !== (e.pointerId ?? 0)) return;
    // Original ios26.1: wait for the hold and forward motion before taking the drag.
    const distance = (e.clientX - this.startX) * (this.toOn ? 1 : -1);
    if (this.phase() !== 'dragging') {
      if (performance.now() - this.started < 300 || distance < 4) return;
      const face = e.currentTarget as HTMLElement;
      try { face.setPointerCapture?.(this.pointer); } catch { /* pointerleave still cancels */ }
      this.phase.set('dragging');
    }
    const progress = Math.min(1, Math.max(0, distance / this.scale / TRAVEL));
    this.translate = TRAVEL * (this.toOn ? progress : 1 - progress);
    this.peak = Math.max(this.peak, progress);
    if (this.peak >= 0.35 && this.peak - progress >= 0.2) this.reversed = true;
  }

  release(e: PointerEvent): void {
    if (this.pointer !== (e.pointerId ?? 0) || this.committed) return;
    // The last reversal may arrive only on release. Never start a drag here.
    if (e.type === 'pointerup' && this.phase() === 'dragging') this.move(e);
    // Some touch browsers synthesize click after pointerup. A cancelled scroll
    // or release outside the hit area must never leave a lens suspended.
    this.pointer = undefined;
    if (this.phase() === 'dragging') {
      if (e.type !== 'pointerup' || (this.reversed && !this.atEdge)) {
        this.cancelledClick = true;
        this.phase.set('drag-returning');
        this.timer = setTimeout(() => this.reset(), DRAG_RETURN);
        return;
      }
      // A partial drag with no explicit reversal is a tap in the original app.
      if (this.atEdge) this.phase.set('awaiting');
      else {
        // Keep the intent captured at pointerdown across a concurrent State.
        this.started = performance.now();
        this.phase.set('outbound');
      }
    }
    if (e.type === 'pointerup') this.timer = setTimeout(() => this.reset(), 450);
    else {
      this.cancelledClick = true;
      this.reset();
    }
  }

  allowClick(click: MouseEvent): boolean {
    // Consume only this gesture's synthesized click. A new press or a keyboard
    // activation must still work if the browser never emitted that click.
    if (this.cancelledClick && click.detail !== 0) {
      this.cancelledClick = false;
      return false;
    }
    if (this.awaiting) return false;
    if (!this.source) return true;
    if (!this.phase() || this.committed || this.phase() === 'drag-returning') this.lift();
    // Another controller may have reached our target between pointerdown and
    // click. Finish that visual trip without reversing the user's intent.
    const shouldSend = this.toOn !== this.confirmed;
    clearTimeout(this.timer);
    this.committed = true;
    this.pointer = undefined;
    this.timer = setTimeout(() => {
      this.ready = true;
      this.settle();
    }, this.phase() === 'awaiting' ? MIN_FEEDBACK
      : Math.max(MIN_FEEDBACK, OUTBOUND + CHECKPOINT - (performance.now() - this.started)));
    return shouldSend;
  }

  reset(): void {
    clearTimeout(this.timer);
    this.pointer = undefined;
    this.committed = this.ready = false;
    this.phase.set(null);
  }

  private lift(): void {
    this.reset();
    this.started = performance.now();
    this.toOn = !this.confirmed;
    this.phase.set('outbound');
  }

  private settle(): void {
    if (!this.ready || (this.phase() !== 'outbound' && this.phase() !== 'awaiting')) return;
    const arrived = this.confirmed === this.toOn;
    // While still waiting for a reading, hold the clear lens above its
    // destination. If the write ends without that reading, return to source.
    if (!arrived && this.awaiting) return;
    this.phase.set(arrived ? 'landing' : 'return');
    this.timer = setTimeout(() => this.reset(), LANDING);
  }
}
