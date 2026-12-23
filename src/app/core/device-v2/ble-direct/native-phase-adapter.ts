// Actual WiFiProvPlugin ABI at 38fc193; no inferred subphase.
const PHASES = ['connect'] as const;
const CODES = ['WIFIPROV_CONNECT_FAILED', 'WIFIPROV_CONNECT_TIMEOUT', 'WIFIPROV_CONNECT_LOST', 'WIFIPROV_PERMISSION_REQUIRED', 'WIFIPROV_SERVICE_REQUIRED', 'WIFIPROV_OPERATION_CANCELLED'] as const;
export function isNativeConnectFailure(value: unknown): value is typeof CODES[number] {
  return CODES.some(code => code === value);
}
export interface NativePhaseObservation {
  readonly attemptId: number;
  readonly phase: typeof PHASES[number];
  readonly outcome: 'started' | 'success' | 'failure';
  readonly nativeElapsedMs: number | null;
  readonly code?: typeof CODES[number];
}
/** Own listener callback consumer. No device ID, raw payload or operation ID is exported. */
export class NativePhaseAdapter {
  private binding?: { operationId: string; attemptId: number };
  private readonly retired = new Set<string>();
  private rows: NativePhaseObservation[] = [];
  constructor(private readonly enabled = false) {}
  bind(operationId: string, attemptId: number): boolean {
    this.retire();
    // Bound history prevents a late callback from being relabelled by ID reuse.
    if (!this.enabled || !/^[A-Za-z0-9_-]{1,80}$/.test(operationId)
      || !Number.isSafeInteger(attemptId) || attemptId <= 0 || this.retired.has(operationId)
      || this.retired.size >= 256) return false;
    this.binding = { operationId, attemptId }; return true;
  }
  retire(): void {
    if (this.binding) this.retired.add(this.binding.operationId);
    this.binding = undefined;
  }
  retireOwned(operationId: string): void {
    if (this.binding?.operationId === operationId) this.retire();
  }
  accept(event: unknown): boolean {
    const b = this.binding; if (!b) return false;
    try {
      if (!event || typeof event !== 'object') return false;
      const fields = Object.getOwnPropertyDescriptors(event);
      const keys = Reflect.ownKeys(fields);
      if (keys.some(k => typeof k !== 'string' || !['operationId', 'phase', 'outcome', 'elapsedMs', 'code'].includes(k))
        || !['operationId', 'phase', 'outcome', 'elapsedMs'].every(k => Object.hasOwn(fields, k))
        || keys.some(k => !Object.hasOwn(fields[k as string], 'value'))) return false;
      const id = fields['operationId'].value, phase = fields['phase'].value, outcome = fields['outcome'].value;
      const elapsed = fields['elapsedMs'].value, code = fields['code']?.value;
      if (id !== b.operationId || !PHASES.includes(phase) || !['started', 'success', 'failure'].includes(outcome)
        || !(elapsed === null || (typeof elapsed === 'number' && Number.isFinite(elapsed) && elapsed >= 0 && elapsed <= 180000))
        || (Object.hasOwn(fields, 'code') && !isNativeConnectFailure(code))) return false;
      this.rows = [...this.rows.slice(-63), { attemptId: b.attemptId, phase, outcome,
        nativeElapsedMs: elapsed, ...(code !== undefined ? { code } : {}) }];
      if (outcome !== 'started') this.retire();
      return true;
    } catch { return false; }
  }
  snapshot(): readonly NativePhaseObservation[] { return this.rows.map(row => ({ ...row })); }
}
