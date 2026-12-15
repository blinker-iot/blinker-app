import { environment } from '../../../environments/environment';

const events = ['request-error', 'replay-error', 'refresh-start', 'refresh-success',
  'refresh-rejected', 'session-retained', 'logout-triggered', 'logout-skipped'] as const;
const codes = ['NONE', 'OTHER', 'HTTP_401', 'HTTP_403', 'HTTP_503', 'NETWORK_ERROR', 'GATEWAY_TIMEOUT',
  'AUTH_REFRESH_TOKEN_MISSING', 'AUTH_REFRESH_TOKEN_EXPIRED', 'AUTH_REFRESH_TOKEN_INVALID',
  'AUTH_TOKEN_PAIR_INCOMPLETE', 'AUTH_SESSION_CHANGED', 'AUTH_SERVICE_TEMPORARILY_UNAVAILABLE',
  'AUTH_RECOVERY_SKIPPED', 'AUTH_OPERATION_ONLY', 'AUTH_RECOVERY_SUPERSEDED'] as const;
export type AuthDiagnosticEvent = typeof events[number];
export type AuthDiagnosticCode = typeof codes[number];
export interface AuthDiagnosticRecord {
  id: number;
  event: AuthDiagnosticEvent;
  httpStatus: number | null;
  code: AuthDiagnosticCode;
  logoutTriggered: boolean;
}

// Accept only scalar facts. Never pass a request, response, credential or error object.
export class AuthDiagnosticBuffer {
  readonly capacity = 64;
  private serial = 0;
  private records: AuthDiagnosticRecord[] = [];
  constructor(private readonly emit = (json: string) => console.info('[BLINKER_AUTH_DIAGNOSTIC] ' + json)) {}

  record(event: AuthDiagnosticEvent, httpStatus: number | null = null, code?: unknown): void {
    if (environment.production || !events.includes(event)) return;
    try {
      const status = typeof httpStatus === 'number' && Number.isInteger(httpStatus)
        && httpStatus >= 0 && httpStatus <= 599 ? httpStatus : null;
      const fallback = status === 401 ? 'HTTP_401' : status === 403 ? 'HTTP_403'
        : status === 503 ? 'HTTP_503' : 'OTHER';
      const row: AuthDiagnosticRecord = { id: ++this.serial, event, httpStatus: status,
        code: codes.includes(code as AuthDiagnosticCode) ? code as AuthDiagnosticCode
          : code === undefined ? fallback : 'OTHER',
        logoutTriggered: event === 'logout-triggered' };
      this.records = [...this.records.slice(-(this.capacity - 1)), row];
      this.emit(JSON.stringify(row));
    } catch { /* Diagnostics must never change authentication outcomes. */ }
  }

  read() {
    return { version: 1, capacity: this.capacity,
      records: environment.production ? [] : this.records.map(row => ({ ...row })) };
  }
  json(): string { return JSON.stringify(this.read()); }
}

export const authDiagnostics = new AuthDiagnosticBuffer();
export const authDiagnosticReader = Object.freeze({
  read: () => authDiagnostics.read(), json: () => authDiagnostics.json(),
});
declare global { interface Window { readonly __BLINKER_AUTH_DIAGNOSTICS__?: typeof authDiagnosticReader; } }

export function installAuthDiagnosticReader(target: object): void {
  if (environment.production) return;
  try {
    Object.defineProperty(target, '__BLINKER_AUTH_DIAGNOSTICS__', {
      value: authDiagnosticReader, writable: false, configurable: true,
    });
  } catch { /* An unavailable debug surface cannot affect authentication. */ }
}
if (typeof window !== 'undefined') installAuthDiagnosticReader(window);
