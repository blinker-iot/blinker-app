import { CommonModule } from '@angular/common';
import { ChangeDetectionStrategy, Component, DestroyRef, OnInit } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { NavigationEnd, Router, RouterModule } from '@angular/router';
import { filter } from 'rxjs';
import { canUseLegacySource, legacyImportPath } from '../../../core/model/legacy-import.model';
import { DataService } from '../../../core/services/data.service';
import { LegacyImportService } from '../../../core/services/legacy-import.service';

@Component({
  selector: 'app-legacy-import-cards',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.Eager,
  imports: [CommonModule, RouterModule],
  template: `
    @if (error) { <p role="alert">{{ error }} <button type="button" (click)="refresh()">重试</button></p> }
    @for (record of imports.records | async; track path(record)) {
      @if (!record.logicalDeviceId) {
        <a class="source" [routerLink]="path(record)">
          <strong>{{ record.snapshot.displayName || record.snapshot.deviceName }}</strong>
          <span>已同步，待接入{{ record.snapshot.disabled ? ' · 已禁用' : '' }}</span>
          @if (!record.snapshot.disabled && !canUse(record, 'key')) {
            <span>接入前需核对设备信息</span>
          } @else if (record.snapshot.layout && record.snapshot.layout.format !== 'none') {
            <span>查看旧界面</span>
          } @else if (record.snapshot.issues?.length) { <span>查看同步说明</span> }
        </a>
      }
    }
  `,
  styles: [`
    :host { display: block; }
    .source { display: block; margin-bottom: 12px; padding: 16px; overflow-wrap: anywhere; color: var(--blinker-text-primary);
      border: 1px solid var(--blinker-border); border-radius: var(--blinker-radius-card); background: var(--blinker-surface); text-decoration: none; }
    .source span { display: block; margin-top: 6px; color: var(--ion-color-medium); font-size: 13px; }
  `],
})
export class LegacyImportCards implements OnInit {
  error = '';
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
    this.error = '';
    if (!this.data.auth?.accessToken) return;
    const epoch = this.data.sessionEpoch;
    try { await this.imports.load(); }
    catch {
      if (epoch === this.data.sessionEpoch && this.imports.records.value.some(record => !record.logicalDeviceId)) {
        this.error = '旧设备资料更新失败，请重试';
      }
    }
  }
}
