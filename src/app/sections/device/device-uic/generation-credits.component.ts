import { HttpClient, HttpContext } from '@angular/common/http';
import { ChangeDetectionStrategy, Component, Input, OnChanges, OnDestroy, inject, signal } from '@angular/core';
import { Subscription, timeout } from 'rxjs';
import { API } from '../../../configs/api.config';
import { GATEWAY_NO_AUTH_REPLAY } from '../../../core/injectable/server.interceptor';
import { getAuthSessionBinding, isAuthSessionScopeCurrent } from '../../../core/services/auth-session-scope';
import { DataService } from '../../../core/services/data.service';
import { accountHint } from '../../../core/model/account-hint';

export function generationCreditScope(data: DataService): string | undefined {
  const auth = data.auth;
  if (!data.isAuthCommitted || !auth?.accessToken || !auth.uuid || auth.uuid !== data.user?.id) return;
  const binding = getAuthSessionBinding(auth);
  if (!binding?.isCurrent() || !isAuthSessionScopeCurrent(binding.scope)) return;
  return JSON.stringify([data.sessionEpoch, binding.scope.region, binding.scope.authority, auth.uuid]);
}

// The available amount is calculated by the credit service. Never derive it
// from other fields, an entitlement flag, or the cost of a previous request.
export function availableCredits(body: unknown): string | undefined {
  const result = body as { status?: unknown; data?: {
    available_micros?: unknown; balance_micros?: unknown; reserved_micros?: unknown;
  } } | null;
  const row = result?.data;
  if (result?.status !== 200 || !row || !Number.isSafeInteger(row.available_micros)
    || !Number.isSafeInteger(row.balance_micros) || !Number.isSafeInteger(row.reserved_micros)) return;
  const value = row.available_micros as number;
  const digits = String(Math.abs(value)).padStart(7, '0');
  const fraction = digits.slice(-6).replace(/0+$/, '');
  return (value < 0 ? '-' : '') + digits.slice(0, -6) + (fraction ? '.' + fraction : '');
}

@Component({
  selector: 'app-generation-credits',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div role="status" aria-live="polite" aria-atomic="true">
      @if (account; as label) { <bdi>{{ label }}</bdi> }
      @if (amount() !== undefined) {
        AI 可用额度 <strong>{{ amount() }}</strong> Credits
      } @else {
        {{ pending() ? '正在查询 AI 额度…' : '额度暂时查不到' }}
      }
      @if (settling() && amount() !== undefined) { <small>余额可能稍后更新</small> }
    </div>
    <button type="button" aria-label="刷新 AI 可用额度" [disabled]="pending()" (click)="refresh()">
      {{ pending() ? '查询中' : '刷新' }}
    </button>
  `,
  styles: [`
    :host { display: flex; align-items: center; justify-content: space-between; gap: 6px;
      margin-top: 6px; color: var(--studio-muted); font-size: 12px; line-height: 1.5; }
    div { min-width: 0; overflow-wrap: anywhere; }
    strong { color: var(--studio-ink); font-size: 14px; font-variant-numeric: tabular-nums; }
    bdi { display: block; font-weight: 500; }
    small { display: block; font-size: 11px; }
    button { flex: 0 0 auto; min-width: 44px; min-height: 44px; padding: 0 4px;
      background: transparent; color: var(--studio-accent); font: inherit; }
    button:disabled { color: var(--studio-muted); }
    button:focus-visible { outline: 2px solid currentColor; outline-offset: -2px; }
  `],
})
export class GenerationCreditsComponent implements OnChanges, OnDestroy {
  @Input({ required: true }) scope!: string;
  private readonly data = inject(DataService);
  private readonly http = inject(HttpClient);
  private read?: Subscription;
  readonly amount = signal<string | undefined>(undefined);
  readonly pending = signal(false);
  readonly settling = signal(false);

  get account(): string {
    if (!this.scope || this.scope !== generationCreditScope(this.data)) return '';
    const hint = accountHint(this.data.user, this.data.auth?.uuid);
    return [hint?.tier, hint?.contact].filter(Boolean).join(' · ');
  }

  ngOnChanges(): void {
    this.amount.set(undefined);
    this.settling.set(false);
    this.refresh();
  }

  refresh(afterGeneration = false): void {
    this.read?.unsubscribe();
    this.pending.set(false);
    if (this.scope !== generationCreditScope(this.data)) {
      this.amount.set(undefined);
      return;
    }

    this.settling.set(afterGeneration);
    this.pending.set(true);
    const finish = (value?: unknown) => {
      this.amount.set(this.scope === generationCreditScope(this.data) ? availableCredits(value) : undefined);
      this.pending.set(false);
    };
    // This hint must never initiate credential rotation or delay generation.
    this.read = this.http.get<unknown>(API.CREDITS_ME, {
      context: new HttpContext().set(GATEWAY_NO_AUTH_REPLAY, true),
    }).pipe(timeout(5000)).subscribe({ next: finish, error: () => finish() });
  }

  ngOnDestroy(): void { this.read?.unsubscribe(); }
}
