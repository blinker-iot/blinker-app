export type BleScanPhase = 'permissions' | 'ownership' | 'native-start' | 'discovery' | 'native-stop';
export type BleScanOutcome = 'enter' | 'ok' | 'first-result' | 'completed' | 'stopped' | 'cancelled' | 'deadline' | 'failure';
export interface BleScanTiming {
  readonly run: number;
  readonly phase: BleScanPhase;
  readonly outcome: BleScanOutcome;
  readonly elapsedMs: number;
  readonly code?: string;
}

const permissionReasons = new Map([
  ['WIFIPROV_PERMISSION_TIMEOUT', '确认超时'],
  ['WIFIPROV_PERMISSION_REQUIRED', '授权不完整'],
  ['WIFIPROV_LOCATION_PERMISSION_REQUIRED', '需要位置权限'],
  ['WIFIPROV_OPERATION_BUSY', '等待确认'],
]);
const codes = new Set([...permissionReasons.keys(), 'BLE_SCAN_BUSY', 'BLE_SCAN_THROTTLED', 'BLE_SCAN_CANCELLED', 'BLE_SCAN_PERMISSION',
  'BLE_SCAN_DISABLED', 'BLE_SCAN_FAILED', 'BLE_SCAN_CLOSE_FAILED', 'BLE_SCAN_BUDGET_STORAGE_FAILED',
  'BLE_SCAN_FILTER_INVALID', 'BLE_SCAN_ID_INVALID', 'BLE_SCAN_DEADLINE']);
export function bleScanFailureCode(error: unknown): string {
  const value = error as { code?: unknown; message?: unknown } | null;
  const code = value?.code ?? (typeof error === 'string' ? error : value?.message);
  return typeof code === 'string' && codes.has(code) ? code : 'BLE_SCAN_FAILED';
}

export class BleScanCooldown {
  private until = 0;
  constructor(private readonly now = () => performance.now()) {}
  get remainingMs(): number { return Math.max(0, this.until - this.now()); }
  block(): void { this.until = Math.max(this.until, this.now() + 30_000); }
}

// The installed WiFiProv bridge drops native retryAfterMs. Its shared Android
// scanner caps cooldown at 30 seconds; keep that conservative wait across pages.
const sharedCooldown = new BleScanCooldown();

export class BleScanFeedback {
  events: readonly BleScanTiming[] = [];
  active = false;
  get permissionFailure(): string | undefined {
    const last = this.events[this.events.length - 1];
    return last?.phase === 'permissions' && last.outcome === 'failure'
      ? permissionReasons.get(last.code ?? '') : undefined;
  }
  private run = 0;
  private phase: BleScanPhase = 'permissions';
  private phaseStarted = 0;
  private firstObserved = false;
  constructor(private readonly cooldown = sharedCooldown, private readonly now = () => performance.now()) {}
  get retrySeconds(): number { return Math.ceil(this.cooldown.remainingMs / 1000); }
  begin(): void {
    this.run++;
    this.active = true;
    this.firstObserved = false;
    this.phase = 'permissions';
    this.phaseStarted = this.now();
    this.record('enter');
  }
  advance(phase: BleScanPhase, previous: 'ok' | 'deadline' | 'cancelled' = 'ok'): void {
    if (!this.active) return;
    this.record(previous);
    this.phase = phase;
    this.phaseStarted = this.now();
    this.record('enter');
  }
  firstResult(): void {
    if (!this.active || !['native-start', 'discovery'].includes(this.phase) || this.firstObserved) return;
    this.firstObserved = true;
    this.record('first-result');
  }
  end(outcome: 'completed' | 'stopped' | 'cancelled'): void {
    if (!this.active) return;
    this.record(outcome);
    this.active = false;
  }
  fail(error: unknown): void {
    if (!this.active) return;
    const code = bleScanFailureCode(error);
    if (code === 'BLE_SCAN_THROTTLED') this.cooldown.block();
    this.record('failure', code);
    this.active = false;
  }
  private record(outcome: BleScanOutcome, code?: string): void {
    this.events = [...this.events.slice(-31), { run: this.run, phase: this.phase, outcome,
      elapsedMs: Math.max(0, Math.round(this.now() - this.phaseStarted)), ...(code ? { code } : {}) }];
  }
}
