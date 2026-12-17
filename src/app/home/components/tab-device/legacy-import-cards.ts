import { CommonModule } from '@angular/common';
import { ChangeDetectionStrategy, Component, computed, DestroyRef, OnInit, signal } from '@angular/core';
import { takeUntilDestroyed, toSignal } from '@angular/core/rxjs-interop';
import { NavigationEnd, Router, RouterModule } from '@angular/router';
import { combineLatest, filter, map, startWith } from 'rxjs';
import { canUseLegacySource, legacyImportPath } from '../../../core/model/legacy-import.model';
import { DataService } from '../../../core/services/data.service';
import { LegacyImportService } from '../../../core/services/legacy-import.service';

@Component({
  selector: 'app-legacy-import-cards',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.Eager,
  imports: [CommonModule, RouterModule],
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
    @for (record of cards(); track path(record)) {
      <a class="source" [routerLink]="path(record)">
        <strong>{{ record.snapshot.displayName || record.snapshot.deviceName || '旧设备' }}</strong>
        @if (record.previewOnly) {
          <span>上次保存在本机的资料</span>
          <span class="open">打开本机预览</span>
        } @else {
          <span>已同步，待接入{{ record.snapshot.disabled ? ' · 已禁用' : '' }}</span>
          @if (!record.snapshot.disabled && !canUse(record, 'key')) {
            <span>接入前需核对设备信息</span>
          }
          <span class="open">{{ record.snapshot.issues?.length ? '打开设备资料和同步说明' : '打开设备资料' }}</span>
        }
      </a>
    }
  `,
  styles: [`
    :host { display: block; }
    .source { display: block; margin-bottom: 12px; padding: 16px; overflow-wrap: anywhere; color: var(--blinker-text-primary);
      border: 1px solid var(--blinker-border); border-radius: var(--blinker-radius-card); background: var(--blinker-surface); text-decoration: none; }
    .source span { display: block; margin-top: 6px; color: var(--ion-color-medium); font-size: 13px; }
    .source .open, .import-notice button { color: var(--ion-color-primary); }
    .import-notice { display: flex; align-items: center; justify-content: space-between; gap: 8px;
      margin: 0 0 12px; min-height: 44px; color: var(--blinker-text-secondary); font-size: 14px; }
    .import-notice button { flex: none; min-width: 44px; min-height: 44px; background: transparent; }
  `],
})
export class LegacyImportCards implements OnInit {
  readonly state = signal<'loading' | 'ready' | 'retry' | 'denied'>('loading');
  readonly cards = toSignal(combineLatest([
    this.imports.records, this.data.deviceDataLoader.pipe(startWith(false)),
  ]).pipe(map(([records]) => {
    const present = new Set(this.data.device?.list ?? []);
    return records.filter(record => !record.logicalDeviceId || (record.previewOnly && !present.has(record.logicalDeviceId)));
  })), { requireSync: true });
  readonly empty = computed(() => this.state() === 'ready' && !this.cards().length);
  private loading?: { epoch: number; account?: string };
  readonly path = legacyImportPath;
  readonly canUse = canUseLegacySource;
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
