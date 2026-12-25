import { CommonModule } from '@angular/common';
import { ChangeDetectionStrategy, Component, computed, DestroyRef, OnInit, signal } from '@angular/core';
import { takeUntilDestroyed, toSignal } from '@angular/core/rxjs-interop';
import { NavigationEnd, Router, RouterModule } from '@angular/router';
import { combineLatest, filter, map, startWith } from 'rxjs';
import { LegacyDeviceCard, LegacyDeviceGrid } from '../../../core/components/legacy-device-card/legacy-device-card.component';
import { legacyImportPath, type LegacyImportRecord } from '../../../core/model/legacy-import.model';
import { DataService } from '../../../core/services/data.service';
import { homeCardStyle } from '../../../core/services/home-card-style';
import { LegacyImportService } from '../../../core/services/legacy-import.service';

type HomeSource = LegacyImportRecord & { sourceOnly?: true };

@Component({
  selector: 'app-legacy-import-cards',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.Eager,
  imports: [CommonModule, RouterModule, LegacyDeviceCard, LegacyDeviceGrid],
  template: `
    @if (state() === 'loading' && !cards().length) {
      <p class="import-notice" role="status">正在读取旧设备资料…</p>
    } @else if (state() === 'retry' || state() === 'denied') {
      <div class="import-notice" role="status">
        <span>{{ state() === 'denied' ? '暂时无法验证旧设备的访问权限，请检查当前账号。'
          : '暂时无法更新旧设备资料。' }}</span>
        <button type="button" (click)="refresh()">重试</button>
      </div>
    }
    @if (cards().length) {
      <app-legacy-device-grid [class.classic]="homeCardStyle() === 'classic'">
        @for (record of cards(); track path(record)) {
          <a class="source" [compact]="homeCardStyle() === 'classic'" [legacyDeviceCard]="record" [routerLink]="path(record)"
            [queryParams]="record.sourceOnly ? { view: 'source' } : null"></a>
        }
      </app-legacy-device-grid>
    }
  `,
  styles: [`
    :host { display: block; }
    app-legacy-device-grid { margin: 0 -7px 12px; padding-top: 10px; }
    app-legacy-device-grid.classic { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .import-notice button { color: var(--ion-color-primary); }
    .import-notice { display: flex; align-items: center; justify-content: space-between; padding-inline: 10px;
      margin: 0 0 12px; min-height: 44px; color: var(--blinker-text-secondary); font-size: 14px; }
    p.import-notice { justify-content: center; font-size: 13px; }
    .import-notice button { flex: none; margin-inline-start: 8px; min-width: 44px; min-height: 44px; background: transparent; }
  `],
})
export class LegacyImportCards implements OnInit {
  readonly homeCardStyle = homeCardStyle;
  readonly state = signal<'loading' | 'ready' | 'retry' | 'denied'>('loading');
  readonly cards = toSignal(combineLatest([
    this.imports.records, this.data.deviceDataLoader.pipe(startWith(false)),
  ]).pipe(map(([records]) => {
    // Only a unique link to a visible directory entry can replace a source.
    // Ambiguous targets have no linked layout or artwork. Keep each source route.
    // Match the All list before room filtering and cloud/BLE grouping. A
    // disabled directory row has no ordinary card to carry its old layout.
    const listed = new Set(this.data.device?.list ?? []);
    const dict = this.data.device?.dict ?? {};
    const bySource = new Map(records.map(record => [legacyImportPath(record), record]));
    const links = new Map<string, number>();
    for (const { logicalDeviceId: id } of bySource.values()) {
      if (id) links.set(id, (links.get(id) ?? 0) + 1);
    }
    // Registration may arrive before the directory. Keep those sources ahead
    // of unconnected imports without modifying the sync or card editor order.
    const linked: HomeSource[] = [], pending: HomeSource[] = [];
    for (const record of bySource.values()) {
      const id = record.logicalDeviceId;
      if (!id) pending.push(record);
      else if (listed.has(id) && (!Object.hasOwn(dict, id) || dict[id]?.config?.disabled)) {
        // Display projection only. Never change the stored source or let an
        // unavailable target look like an active registration.
        linked.push({ ...record, sourceOnly: true, snapshot: { ...record.snapshot, disabled: true } });
      } else if (!listed.has(id) || links.get(id) !== 1) linked.push(record);
    }
    return linked.concat(pending);
  })), { requireSync: true });
  readonly empty = computed(() => this.state() === 'ready' && !this.cards().length);
  private loading?: { epoch: number; account?: string };
  readonly path = legacyImportPath;
  constructor(
    readonly imports: LegacyImportService,
    private readonly data: DataService,
    private readonly router: Router,
    private readonly destroyRef: DestroyRef,
  ) {}
  ngOnInit(): void {
    void this.refresh();
    this.router.events.pipe(
      filter(event => event instanceof NavigationEnd && event.urlAfterRedirects.split(/[?#]/)[0] === '/home/device'),
      takeUntilDestroyed(this.destroyRef),
    ).subscribe(() => void this.refresh());
    this.data.authDataChanged.pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe(() => void this.refresh());
  }
  async refresh(): Promise<void> {
    if (!this.data.auth?.accessToken) {
      this.loading = undefined;
      this.state.set('ready');
      return;
    }
    const epoch = this.data.sessionEpoch;
    const account = this.data.auth.uuid;
    if (this.loading?.epoch === epoch && this.loading.account === account) return;
    const attempt = this.loading = { epoch, account };
    const current = () => !this.destroyRef.destroyed && this.loading === attempt && this.data.sessionEpoch === epoch
      && this.data.auth?.uuid === account;
    this.state.set('loading');
    try {
      await this.imports.load();
      if (current()) this.state.set('ready');
    } catch (error) {
      if (!current()) return;
      const response = error as { httpStatus?: number; status?: number } | null;
      const status = response?.httpStatus ?? response?.status;
      // A gateway without migration support can still serve the normal device list.
      if (status === 404 && !this.imports.records.value.length) this.state.set('ready');
      else this.state.set(status === 401 || status === 403 ? 'denied' : 'retry');
    } finally {
      if (this.loading === attempt) this.loading = undefined;
    }
  }
}
