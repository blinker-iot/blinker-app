import { signal } from '@angular/core';

// Layouter2's measured playback rate was 1.2 (900/760 ms before scaling).
// This clock only moves the lens. It never emits a command or supplies State.
const OUTBOUND = 750;
const LANDING = 633;
const CHECKPOINT = 90;
const MIN_FEEDBACK = 240;

export class OriginalSwitchMotion {
  readonly phase = signal<'outbound' | 'landing' | 'return' | null>(null);
  toOn = false;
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
      this.source = source;
    }
    this.confirmed = on;
    this.awaiting = awaiting;
    if (this.phase() === 'outbound') this.settle();
    else if (this.phase() && (on === this.toOn) !== (this.phase() === 'landing')) {
      // Newer feedback always wins, including a late correction on the way down.
      this.reset();
    }
  }

  preview(e: PointerEvent): void {
    if (!this.source || this.awaiting || e.isPrimary === false || e.button !== 0) return;
    this.lift();
    this.pointer = e.pointerId;
  }

  release(e: PointerEvent): void {
    if (this.pointer !== e.pointerId || this.committed) return;
    // Some touch browsers synthesize click after pointerup. A cancelled scroll
    // or release outside the hit area must never leave a lens suspended.
    this.pointer = undefined;
    if (e.type === 'pointerup') this.timer = setTimeout(() => this.reset(), 450);
    else this.reset();
  }

  allowClick(): boolean {
    if (this.awaiting) return false;
    if (!this.source) return true;
    if (!this.phase() || this.committed) this.lift();
    // Another controller may have reached our target between pointerdown and
    // click. Finish that visual trip without reversing the user's intent.
    const shouldSend = this.toOn !== this.confirmed;
    clearTimeout(this.timer);
    this.committed = true;
    this.pointer = undefined;
    this.timer = setTimeout(() => {
      this.ready = true;
      this.settle();
    }, Math.max(MIN_FEEDBACK, OUTBOUND + CHECKPOINT - (performance.now() - this.started)));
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
    if (!this.ready || this.phase() !== 'outbound') return;
    const arrived = this.confirmed === this.toOn;
    // While still waiting for a reading, hold the clear lens above its
    // destination. If the write ends without that reading, return to source.
    if (!arrived && this.awaiting) return;
    this.phase.set(arrived ? 'landing' : 'return');
    this.timer = setTimeout(() => this.reset(), LANDING);
  }
}
