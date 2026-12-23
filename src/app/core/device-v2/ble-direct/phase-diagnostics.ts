import { isNativeConnectFailure } from './native-phase-adapter';

/** RAM-only diagnostics. Callers retain operation/generation ownership. */
export const BLE_PHASES = ['scan-start', 'scan-stop', 'connect', 'service-discovery', 'mtu', 'subscribe', 'handshake', 'wifi-scan', 'disconnect'] as const;
export type BlePhase = typeof BLE_PHASES[number];
export type BlePhaseOutcome = 'success' | 'failure' | 'cancelled';
const CODES = ['BLE_SCAN_FAILED', 'BLE_SCAN_BUSY', 'BLE_SCAN_PERMISSION', 'BLE_SCAN_THROTTLED', 'BLE_SCAN_CLOSE_FAILED', 'BLE_SCAN_CANCELLED', 'BLE_CONNECT_FAILED', 'BLE_SERVICE_DISCOVERY_FAILED', 'BLE_MTU_FAILED', 'BLE_SUBSCRIBE_FAILED', 'BLE_HANDSHAKE_FAILED', 'BLE_WIFI_SCAN_FAILED', 'BLE_DISCONNECTED'] as const;
export interface BlePhaseEvent {
  readonly attemptId: number;
  readonly phase: BlePhase;
  readonly outcome: BlePhaseOutcome;
  readonly elapsedMs: number | null;
  readonly code?: string;
}
export class BlePhaseDiagnostics {
  private sequence = 0;
  private active?: { id: number; started?: number; last?: number };
  private rows: BlePhaseEvent[] = [];
  constructor(private readonly enabled = false, private readonly now: () => number = () => performance.now()) {}
  private clock(): number | undefined {
    try { const n = this.now(); return Number.isFinite(n) && n >= 0 ? n : undefined; } catch { return undefined; }
  }
  begin(): number | undefined {
    if (!this.enabled) return undefined;
    const started = this.clock();
    this.active = { id: ++this.sequence, started, last: started };
    return this.active.id;
  }
  record(id: number | undefined, phase: BlePhase, outcome: BlePhaseOutcome, error?: unknown): void {
    const a = this.active;
    if (!a || a.id !== id || !BLE_PHASES.includes(phase) || !['success', 'failure', 'cancelled'].includes(outcome)) return;
    const n = this.clock();
    if (n === undefined || (a.last !== undefined && n < a.last)) a.started = undefined;
    a.last = n;
    // Never inspect error.message/stack or execute an error getter.
    let code: string | undefined;
    try {
      const d = error && typeof error === 'object' ? Object.getOwnPropertyDescriptor(error, 'code') : undefined;
      if (d && Object.hasOwn(d, 'value') && typeof d.value === 'string') {
        // connect() can reject with a bridge code even if no native timing event arrived.
        const known = (CODES as readonly string[]).includes(d.value)
          || (phase === 'connect' && outcome === 'failure' && isNativeConnectFailure(d.value));
        code = known ? d.value : 'OTHER';
      } else if (error !== undefined) code = 'OTHER';
    } catch { code = 'OTHER'; }
    const elapsedMs = a.started !== undefined && n !== undefined ? Math.round(n - a.started) : null;
    this.rows = [...this.rows.slice(-63), { attemptId: a.id, phase, outcome, elapsedMs, ...(code ? { code } : {}) }];
    if (outcome !== 'success' || phase === 'wifi-scan' || phase === 'disconnect') this.active = undefined;
  }
  retire(): void { this.active = undefined; }
  snapshot(): readonly BlePhaseEvent[] { return this.rows.map(row => ({ ...row })); }
}
