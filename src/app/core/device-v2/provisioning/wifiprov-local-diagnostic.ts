export type WiFiProvLocalPhase = 'ble-permissions' | 'softap-permissions' | 'softap-manual-permissions'
  | 'softap-discovery' | 'select' | 'connect' | 'wifi-scan';

const diagnosticCodes = ['BLE_SCAN_BUSY', 'BLE_SCAN_PERMISSION', 'BLE_SCAN_THROTTLED', 'BLE_SCAN_CLOSE_FAILED',
  'WIFIPROV_OPERATION_CANCELLED', 'WIFIPROV_CLOSE_UNCONFIRMED', 'WIFIPROV_OWNER_NOT_CURRENT',
  'WIFIPROV_LOCAL_OWNER_MISMATCH', 'WIFIPROV_SESSION_FAILED', 'WIFIPROV_CONNECT_TIMEOUT',
  'WIFIPROV_CONNECT_FAILED', 'WIFIPROV_PERMISSION_REQUIRED', 'WIFIPROV_SERVICE_REQUIRED',
  'WIFIPROV_PERMISSION_TIMEOUT', 'WIFIPROV_LOCATION_PERMISSION_REQUIRED', 'WIFIPROV_OPERATION_BUSY',
  'SOFTAP_DISCOVERY_PERMISSION_REQUIRED', 'SOFTAP_DISCOVERY_LOCATION_DISABLED', 'SOFTAP_DISCOVERY_TIMEOUT',
  'SOFTAP_DISCOVERY_BUSY', 'SOFTAP_DISCOVERY_NOT_STARTED', 'SOFTAP_DISCOVERY_CANCELLED',
  'SOFTAP_DISCOVERY_SCAN_FAILED', 'SOFTAP_DISCOVERY_UNSUPPORTED',
  'WIFIPROV_SCOPE_QUARANTINED', 'WIFIPROV_CONNECT_LOST',
  'WIFIPROV_SCAN_FAILED', 'WIFIPROV_RPC_TIMEOUT', 'WIFIPROV_RPC_UNKNOWN', 'PROVISIONING_RESULT_UNKNOWN'] as const;

export interface WiFiProvLocalDiagnostic {
  readonly phase: WiFiProvLocalPhase;
  readonly outcome: 'enter' | 'success' | 'failure';
  readonly elapsedMs: number;
  readonly code?: typeof diagnosticCodes[number] | 'OTHER';
}

function diagnosticFailure(error: unknown): NonNullable<WiFiProvLocalDiagnostic['code']> {
  if (!error || (typeof error !== 'object' && typeof error !== 'function')) return 'OTHER';
  // Exact own data fields only; never invoke accessors, coercion or inspect nested errors.
  for (const field of ['code', 'message'] as const) {
    try {
      const raw = Object.getOwnPropertyDescriptor(error, field)?.value;
      const code = diagnosticCodes.find(allowed => allowed === raw);
      if (code) return code;
    } catch { /* A hostile descriptor cannot replace the original failure. */ }
  }
  return 'OTHER';
}

/** Observes one local operation, not authentication or provisioning completion. */
export function observeWiFiProvLocal<T>(phase: WiFiProvLocalPhase, work: () => Promise<T>,
  diagnostic?: (event: WiFiProvLocalDiagnostic) => void, now = () => performance.now()): Promise<T> {
  if (!diagnostic) {
    try { return work(); } catch (error) { return Promise.reject(error); }
  }

  const readClock = (): number | undefined => {
    try {
      const value = now();
      return Number.isFinite(value) ? value : undefined;
    } catch { return undefined; }
  };
  const started = readClock();
  const diagnose = (outcome: WiFiProvLocalDiagnostic['outcome'], error?: unknown) => {
    try {
      const ended = outcome === 'enter' ? started : readClock();
      const elapsed = started === undefined || ended === undefined ? 0 : ended - started;
      diagnostic({ phase, outcome, elapsedMs: Number.isFinite(elapsed)
        ? Math.min(Number.MAX_SAFE_INTEGER, Math.round(Math.max(0, elapsed))) : 0,
        ...(outcome === 'failure' ? { code: diagnosticFailure(error) } : {}) });
    } catch { /* Observability must not alter the operation's result or failure. */ }
  };

  diagnose('enter');
  try {
    const pending = work();
    // Observe the original promise without adding an acquisition/owner handoff.
    void pending.then(() => diagnose('success'), error => diagnose('failure', error));
    return pending;
  } catch (error) {
    diagnose('failure', error);
    return Promise.reject(error);
  }
}
