import { Component, OnChanges, OnDestroy, OnInit, signal } from '@angular/core';

import { parseList } from '../../../../core/device-v2/page-widget';
import { UiIconComponent } from '../icon/ui-icon';
import { ValueTransitionDirective } from '../value-transition.directive';
import { RangeWidgetBase } from '../range-base';
import { arcPath, duration, numeric, numericDraft } from '../widget-kit';

const DEFAULT_PRESETS = '15,30,60,120';

// 定时 / 倒计时: a writable number of seconds left. Idle it offers presets;
// running it counts down locally between device reports.
@Component({
  selector: 'app-timer-widget',
  standalone: true,
  imports: [ValueTransitionDirective, UiIconComponent],
  templateUrl: './timer-widget.html',
  styleUrls: ['./timer-widget.scss'],
})
export class TimerWidgetComponent extends RangeWidgetBase implements OnInit, OnChanges, OnDestroy {
  readonly now = signal(Date.now());
  private reportedAt = Date.now();
  private clockBinding?: string;
  private lastSeconds?: number;
  private lastPointAt?: number;
  private total = 0;
  private ticker?: ReturnType<typeof setInterval>;

  get style(): string { return this.options.style ?? 'ring'; }

  get presets(): number[] {
    return parseList(this.options.presets ?? DEFAULT_PRESETS).map(Number).filter(minutes => minutes > 0).slice(0, 6);
  }

  get left(): number {
    const reported = numeric(this.card.value) ?? 0;
    return Math.max(0, Math.round(reported - (this.now() - this.reportedAt) / 1000));
  }

  get share(): number { return Math.min(1, this.left / Math.max(1, this.total || this.max)); }
  get time(): string { return duration(this.left); }
  get ring(): string { return arcPath(32, 32, 27, 0, this.share * 360); }
  get ringTrack(): string { return arcPath(32, 32, 27, 0, 360); }

  get finish(): string {
    const at = new Date(this.now() + this.left * 1000);
    return `${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`;
  }

  get actionText(): string { return this.options.actionText ?? '后关闭'; }

  presetLabel(minutes: number): { value: number; unit: string } {
    return minutes >= 60 && minutes % 60 === 0 ? { value: minutes / 60, unit: '小时' } : { value: minutes, unit: '分钟' };
  }

  ngOnInit(): void {
    this.ticker = setInterval(() => { if (this.left > 0) this.now.set(Date.now()); }, 1000);
  }

  override ngOnChanges(): void {
    super.ngOnChanges();
    const binding = this.controlBinding;
    const rebound = binding !== this.clockBinding;
    const seconds = numeric(this.card.value);
    const history = this.card.history;
    const latest = history?.[history.length - 1];
    const previous = history?.[history.length - 2];
    // The panel recreates cards even for unrelated telemetry. State history
    // records changes only, so a stop and restart can share one render. Keep
    // the timestamp, not the array reference (the host appends in place).
    const matchingAt = seconds !== undefined && numeric(latest?.value) === seconds ? latest?.at : undefined;
    const previousSeconds = numeric(previous?.value);
    const changedBetweenRenders = this.lastPointAt !== undefined && matchingAt !== undefined && previous
      && previous.at > this.lastPointAt && matchingAt > previous.at
      && previousSeconds !== undefined && previousSeconds !== seconds;
    this.lastPointAt = matchingAt;
    if (!rebound && seconds === this.lastSeconds && !changedBetweenRenders) return;
    if (rebound || !seconds || changedBetweenRenders) this.total = 0;
    this.clockBinding = binding;
    this.lastSeconds = seconds;
    this.reportedAt = Date.now();
    this.now.set(this.reportedAt);
  }

  presetSeconds(minutes: number): number | undefined {
    const { field } = this.card;
    if (this.rangeBlocked || !field.writable || field.role !== 'property' || !Number.isFinite(minutes)) return;
    const seconds = Math.min(this.max, minutes * 60);
    if (seconds <= 0 || seconds === this.min) return;
    // Keep the maximum clamp, but never snap a preset to another duration or cancel.
    return numericDraft(field.step == null ? { ...field, step: this.step } : field, String(seconds));
  }

  start(minutes: number): void {
    const seconds = this.presetSeconds(minutes);
    if (seconds === undefined) return;
    this.total = seconds;
    this.commit(seconds);
  }

  cancel(): void {
    this.commit(this.min);
  }

  override ngOnDestroy(): void {
    super.ngOnDestroy();
    clearInterval(this.ticker);
  }
}
