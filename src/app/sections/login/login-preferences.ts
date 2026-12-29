import { captureAuthSessionScope, isAuthSessionScopeCurrent } from '../../core/services/auth-session-scope';

export type CodeMethod = 'phone' | 'email';

export function validLoginRecipient(method: CodeMethod, value: string): boolean {
  return method === 'phone' ? /^1[3-9]\d{9}$/.test(value)
    : value.length <= 320 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

// Device-local form preferences only. Never store a form, code, session or binding.
export class LoginPreferences {
  // Only scope + method keys, never account values. Suppress a stale prefill
  // across page recreation until storage accepts the requested deletion.
  private static readonly pendingRemoval = new Set<string>();
  readonly scope = captureAuthSessionScope();
  readonly phoneAvailable = this.scope.region === 'China';
  private readonly prefix = `blinker.login.v1:${this.scope.authority}:${this.scope.region}:`;

  private read(field: CodeMethod | 'method'): string {
    try { return localStorage.getItem(this.prefix + field) ?? ''; }
    catch { return ''; }
  }

  get method(): CodeMethod {
    return this.phoneAvailable && this.read('method') === 'phone' ? 'phone' : 'email';
  }

  select(method: CodeMethod): void {
    try {
      if (isAuthSessionScopeCurrent(this.scope)) localStorage.setItem(this.prefix + 'method', method);
    } catch { /* Preferences must not prevent manual sign-in. */ }
  }

  recipient(method: CodeMethod): string {
    if (this.removalPending(method) || (method === 'phone' && !this.phoneAvailable)) return '';
    const value = this.read(method);
    return validLoginRecipient(method, value) ? value : '';
  }

  remember(method: CodeMethod, value: string): void {
    if (this.removalPending(method) || !validLoginRecipient(method, value) || (method === 'phone' && !this.phoneAvailable)) return;
    try {
      if (isAuthSessionScopeCurrent(this.scope) && this.read(method) !== value) {
        localStorage.setItem(this.prefix + method, value);
      }
    } catch { /* A disabled or full store must not interrupt input. */ }
  }

  removalPending(method: CodeMethod): boolean {
    return LoginPreferences.pendingRemoval.has(this.prefix + method);
  }

  forget(method: CodeMethod): void {
    const key = this.prefix + method;
    try {
      localStorage.removeItem(key);
      if (localStorage.getItem(key) === null) {
        LoginPreferences.pendingRemoval.delete(key);
        return;
      }
    } catch { /* Keep the removal visible and retryable. */ }
    LoginPreferences.pendingRemoval.add(key);
  }
}
