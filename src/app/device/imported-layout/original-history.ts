import { ChangeDetectionStrategy, ChangeDetectorRef, Component, DoCheck, inject, Injector, Input, OnDestroy } from '@angular/core';
import type { HistoryPoint } from '../../core/device-v2/endpoint-history';
import { historyReading, STATE_HISTORY_PAGE_LIMIT } from '../../core/device-v2/state-history';
import { DeviceV2HistoryService } from '../../core/services/device-v2-history.service';

export interface ChartSeries { key: string; label: string; color: string }
export interface ChartChannel {
  scope: string;
  points: readonly HistoryPoint[];
  unit?: string;
  archive?: { id: string; fingerprint: string; type: number };
}
export type ChartLookup = (key: string) => ChartChannel | undefined;

const windows = { hour: 3600000, day: 86400000, week: 604800000 };
type Period = 'live' | keyof typeof windows;
const empty: readonly HistoryPoint[] = [];

function timeLabel(at: number, date: boolean): string {
  const local = new Date(at);
  const two = (n: number) => String(n).padStart(2, '0');
  return (date ? two(local.getMonth() + 1) + '/' + two(local.getDate()) + ' ' : '')
    + two(local.getHours()) + ':' + two(local.getMinutes()) + (date ? '' : ':' + two(local.getSeconds()));
}

// State pages are newest first. Distinct changes may share a millisecond.
// For each timestamp keep the newest observed value, never a placeholder zero.
function plot(points: readonly HistoryPoint[], unit: string, period: Period, type?: number) {
  const values = new Map<number, number>();
  for (const { at, value } of points) {
    if (typeof value === 'number' && Number.isFinite(value) && Number.isSafeInteger(at)
      && at >= 0 && at <= 8640000000000000 && !values.has(at)) values.set(at, value);
  }
  const entries = Array.from(values.entries()).sort((a, b) => a[0] - b[0]);
  if (!entries.length) return;
  const first = entries[0][0], last = entries[entries.length - 1][0];
  const samples = entries.map(([, value]) => value);
  const low = Math.min(...samples), high = Math.max(...samples);
  const scale = Math.max(Math.abs(low), Math.abs(high)) || 1;
  const span = high / scale - low / scale;
  const coords = entries.map(([at, value]) => ({
    x: last === first ? 150 : 4 + 292 * (at - first) / (last - first),
    y: !span ? 45 : 82 - 74 * ((value / scale - low / scale) / span),
  }));
  const date = period === 'day' || period === 'week';
  return {
    line: coords.map(p => p.x.toFixed(2) + ',' + p.y.toFixed(2)).join(' '),
    end: coords[coords.length - 1],
    count: entries.length, start: timeLabel(first, date), finish: timeLabel(last, date),
    reading: historyReading(type ?? -1, samples[samples.length - 1]) + unit,
  };
}

@Component({
  standalone: true,
  selector: 'app-original-history',
  changeDetection: ChangeDetectionStrategy.Eager,
  templateUrl: './original-history.html',
  styleUrls: ['./original-history.scss'],
})
export class OriginalHistoryComponent implements DoCheck, OnDestroy {
  @Input() series: readonly ChartSeries[] = [];
  @Input() lookup?: ChartLookup;
  @Input() editing = false;
  private readonly injector = inject(Injector);
  private readonly cd = inject(ChangeDetectorRef);
  private request?: AbortController;
  private identity = '';
  private previous?: readonly HistoryPoint[];
  private selection?: ChartSeries;

  selected = 0;
  period: Period = 'live';
  archived = false;
  graph?: ReturnType<typeof plot>;
  loading = false;
  truncated = false;
  failed = false;

  ngDoCheck() { this.syncChannel(); }

  private syncChannel() {
    if (this.selection !== this.series[this.selected]) {
      this.selected = 0;
      this.selection = this.series[0];
      this.reset();
    }
    const channel = this.channel();
    const identity = this.scope(channel);
    if (this.identity !== identity) this.reset();
    this.identity = identity;
    this.archived = !!channel?.archive;
    if (this.period === 'live' && channel?.points !== this.previous) {
      this.previous = channel?.points;
      this.graph = plot(channel?.points ?? empty, channel?.unit ?? '', 'live', channel?.archive?.type);
    }
  }

  private channel(): ChartChannel | undefined {
    const key = this.selection?.key;
    return key ? this.lookup?.(key) : undefined;
  }

  private scope(channel?: ChartChannel): string {
    return channel ? JSON.stringify([channel.scope, this.selection?.key, channel.unit, channel.archive, this.editing]) : '';
  }

  private reset() {
    this.request?.abort();
    this.request = undefined;
    this.previous = undefined;
    this.graph = undefined;
    this.period = 'live';
    this.loading = this.failed = this.truncated = false;
  }

  ngOnDestroy() { this.reset(); }

  selectSeries(index: number) {
    if (this.editing || !this.lookup || !this.series[index] || index === this.selected) return;
    const previous = this.period;
    this.selected = index;
    this.selection = this.series[index];
    this.reset();
    this.syncChannel();
    if (this.archived && previous !== 'live') void this.choose(previous);
  }

  // Only an explicit selection can start a read. Opening, rendering or editing
  // even a very large imported dashboard never issues a history request.
  async choose(period: string) {
    if (this.editing || !this.lookup) return;
    const channel = this.channel();
    if (!channel || !this.selection || this.scope(channel) !== this.identity) return;
    this.reset();
    this.cd.markForCheck();
    if (!channel.archive || (period !== 'hour' && period !== 'day' && period !== 'week')) return;
    const { id, fingerprint, type } = channel.archive;
    const identity = this.identity;
    const key = this.selection.key;
    this.period = period;
    const controller = this.request = new AbortController();
    const current = () => this.request === controller && this.scope(this.channel()) === identity;
    this.loading = true;
    try {
      const to = Date.now();
      const page = await this.injector.get(DeviceV2HistoryService).read(id,
        { key, from: to - windows[period], to, limit: STATE_HISTORY_PAGE_LIMIT }, controller.signal);
      if (!current()) return;
      const points = page.items.filter(row => row.key === key && row.manifestFingerprint === fingerprint && row.type === type)
        .map(row => ({ at: row.observedAt, value: row.state.value ?? null }));
      this.graph = plot(points, channel.unit ?? '', period, type);
      this.truncated = !!page.nextCursor;
    } catch {
      if (current()) this.failed = true;
    } finally {
      if (this.request === controller) {
        this.request = undefined;
        this.loading = false;
        this.cd.markForCheck();
      }
    }
  }
}
