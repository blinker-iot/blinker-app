import { App } from '@capacitor/app';
import { Capacitor } from '@capacitor/core';
import { CODES, ERROR_NAMES, MAX_BYTES, MAX_EVENTS, METHODS, WINDOW_MS, validateFeedbackDiagnosticSnapshot,
  FeedbackDiagnosticEvent, FeedbackDiagnosticSnapshot, FeedbackRoute } from './feedback-diagnostics-contract.js';

export { FeedbackDiagnosticSnapshot, renderFeedbackDiagnosticSnapshot } from './feedback-diagnostics-contract.js';
const legacyEvents: string[] = [];
const timeline: FeedbackDiagnosticEvent[] = [];
let sequence = 0;
let truncated = false;
let historyVersion = 0;
export function feedbackHistoryVersion(): number { return historyVersion; }
export function resetFeedbackHistory(): void {
  ++historyVersion;
  legacyEvents.length = timeline.length = 0;
  sequence = 0;
  truncated = false;
}
function legacy(code: string): void { legacyEvents.push(code); if (legacyEvents.length > 12) legacyEvents.shift(); }
export function classifyFeedbackRoute(raw: string): FeedbackRoute {
  try {
    const path = new URL(raw, 'http://localhost').pathname;
    if (/^\/feedback\/?$/.test(path)) return 'feedback';
    if (/^\/(?:home\/)?profile\/?$/.test(path)) return 'profile';
    if (/^\/(?:home(?:\/device)?|)\/?$/.test(path)) return 'home';
    if (/^\/settings\/?$/.test(path)) return 'settings';
    if (/^\/(?:device|device-manager)\/[^/]+\/settings\/?$/.test(path)) return 'device-settings';
    if (/^\/(?:device|device-manager)\/[^/]+\/?$/.test(path)) return 'device';
    if (/^\/device\/[^/]+\/edit(?:\/|$)/.test(path)) return 'console';
    if (/^\/tools\/(?:esp32|esp8266)-provision\/?$/.test(path)) return 'provisioning';
    if (/\/(?:timer|timers)(?:\/|$)/.test(path)) return 'timer';
    if (/\/(?:login|register|password)(?:\/|$)/.test(path)) return 'login';
    if (/\/(?:guide|provision|provisioning)(?:\/|$)/.test(path)) return 'provisioning';
    if (/\/ai(?:\/|$)/.test(path)) return 'ai';
    if (/\/(?:console|uic)(?:\/|$)/.test(path)) return 'console';
  } catch { /* Unknown routes deliberately collapse to a fixed label. */ }
  return 'other';
}
function route(): FeedbackRoute { return classifyFeedbackRoute(typeof location === 'undefined' ? '' : location.href); }
function event(kind: FeedbackDiagnosticEvent['kind'], code: string, extra: Partial<FeedbackDiagnosticEvent> = {}): void {
  try {
    const time = Math.max(Date.now(), timeline.length ? Date.parse(timeline[timeline.length - 1].at) : 0);
    while (timeline.length && Date.parse(timeline[0].at) < time - WINDOW_MS) timeline.shift();
    timeline.push(Object.freeze({ sequence: ++sequence, at: new Date(time).toISOString(), kind, code,
      route: route(), endpoint: null, method: null, status: null, durationMs: null, errorName: null,
      asset: null, line: null, column: null, ...extra }));
    if (timeline.length > MAX_EVENTS) { timeline.shift(); truncated = true; }
  } catch { /* Diagnostics must never alter application behavior. */ }
}
function boundedInt(value: unknown, max: number): number | null {
  return Number.isSafeInteger(value) && Number(value) > 0 && Number(value) <= max ? Number(value) : null;
}
function safeErrorName(value: unknown): string | null {
  if (!value || typeof value !== 'object') return null;
  try {
    // Standard Error names are inherited. Never invoke a thrown object's name getter.
    let object: object | null = value;
    for (let i = 0; object && i < 6; i++, object = Object.getPrototypeOf(object)) {
      const field = Object.getOwnPropertyDescriptor(object, 'name');
      if (field) return typeof field.value === 'string' && ERROR_NAMES.includes(field.value) ? field.value : 'other';
    }
  } catch { /* An inaccessible object carries no trusted error class. */ }
  return 'other';
}
function runtime(code: 'APP_RUNTIME_ERROR' | 'APP_UNHANDLED_REJECTION', error: unknown, filename?: string, line?: unknown, column?: unknown): void {
  legacy(code);
  let asset: string | null = null;
  try {
    if (filename) {
      const local = new URL(typeof location === 'undefined' ? 'http://localhost/' : location.href);
      const base = new URL(typeof document === 'undefined' ? '/' : document.baseURI, local);
      const url = new URL(filename, base);
      const basename = url.pathname.split('/').pop() || '';
      // Nested URLs can end in a bundle-like filename containing private path data.
      if (url.protocol === local.protocol && url.host === local.host && url.pathname === new URL(basename, base).pathname
        && /^(?:main|polyfills|runtime|chunk)(?:-[A-Za-z0-9]{6,16})?\.js$/.test(basename)) asset = basename;
    }
  } catch { /* Do not include arbitrary script URLs. */ }
  event('runtime', code, { errorName: safeErrorName(error), asset,
    line: boundedInt(line, 10000000), column: boundedInt(column, 1000000) });
}
if (typeof window !== 'undefined') {
  window.addEventListener('error', e => runtime('APP_RUNTIME_ERROR', e.error, e.filename, e.lineno, e.colno));
  window.addEventListener('unhandledrejection', e => runtime('APP_UNHANDLED_REJECTION', e.reason));
  window.addEventListener('online', () => event('lifecycle', 'NETWORK_ONLINE'));
  window.addEventListener('offline', () => event('lifecycle', 'NETWORK_OFFLINE'));
  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', () => {
    event('lifecycle', document.visibilityState === 'hidden' ? 'PAGE_HIDDEN' : 'PAGE_VISIBLE');
  });
  event('lifecycle', 'APP_STARTED');
}
export function recordFeedbackFailure(status: number): void {
  const code = status === 401 ? 'HTTP_UNAUTHORIZED' : status === 403 ? 'HTTP_FORBIDDEN'
    : status === 0 ? 'NETWORK_UNAVAILABLE' : status >= 500 && status <= 599 ? 'HTTP_SERVER_ERROR'
    : status >= 400 && status <= 499 ? 'HTTP_CLIENT_ERROR' : undefined;
  if (code) legacy(code);
}
export function recordFeedbackAction(code: string): void { if (CODES['feedback'].includes(code)) event('feedback', code); }
export function recordGenerationOutcome(version: number, code: string): void {
  if (version === historyVersion && CODES['ai'].includes(code)) event('ai', code, { route: 'ai' });
}
function feedbackEndpoint(path: string): string {
  // Classify route positions, never the identifier, request parameters or body.
  const [, api, version, group, resource, operation] = path.split('/', 6);
  if (api !== 'api' || (version !== 'v1' && version !== 'v2') || !group) return 'external';
  switch (group) {
    case 'auth': case 'users': return 'auth';
    case 'user': return resource === 'device' ? 'devices' : 'auth';
    case 'web': return ['register', 'password', 'sms'].includes(resource) ? 'auth' : 'other-api';
    case 'feedback': return 'feedback';
    case 'maps': case 'location': return 'maps';
    case 'messages': case 'messages:mark-all-read': case 'notification-installations': return 'messages';
    case 'automation': case 'automations': return 'automation';
    case 'share': case 'sharing': case 'grants': case 'shares': case 'share-invitations':
    case 'share-invitations:accept': case 'share-invitations:preview': case 'share-invitations:decline': return 'sharing';
    case 'interface': case 'interfaces': return 'interface';
    case 'console-links:resolve': case 'console-view-sessions': return 'console';
    case 'devices:install-status': case 'devices:resolve-instance': case 'devices:enable-cloud':
    case 'ble-enrollment': case 'access-registrations': case 'edge-gateway': return 'devices';
    case 'devices':
      switch (operation) {
        case 'tasks': case 'tasks:execute': case 'tasks:snapshot':
        case 'tasks:admin-ble-digest': case 'tasks:admin-ble-bootstrap-status': return 'tasks';
        case 'console': case 'console-link': return 'console';
        case 'shares': case 'share-invitations': return 'sharing';
        case 'location': return 'maps';
        default: return 'devices';
      }
    default: return 'other-api';
  }
}
export function recordFeedbackHttpEvent(input: { url: string; method: string; status: number | null; durationMs: number; outcome: 'response' | 'error' | 'cancelled' }): void {
  try {
    const url = new URL(input.url, typeof location === 'undefined' ? 'http://localhost' : location.href);
    const endpoint = feedbackEndpoint(url.pathname);
    event('http', input.outcome === 'response' ? 'HTTP_RESPONSE' : input.outcome === 'error' ? 'HTTP_ERROR' : 'HTTP_CANCELLED', {
      endpoint, method: METHODS.includes(input.method) ? input.method : 'OTHER',
      status: Number.isInteger(input.status) && input.status >= 0 && input.status <= 599 ? input.status : null,
      durationMs: Number.isFinite(input.durationMs) ? Math.max(0, Math.min(300000, Math.round(input.durationMs))) : 0,
    });
  } catch { /* No raw URL or exception is retained. */ }
}
async function metadata(timeoutMs = 500): Promise<{ version?: string; build?: string } | null> {
  if (!Capacitor.isNativePlatform()) return null;
  let timer: ReturnType<typeof setTimeout>;
  try { return await Promise.race([App.getInfo(), new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), timeoutMs); })]); }
  finally { clearTimeout(timer); }
}
function environment(info: { version?: string; build?: string } | null) {
  const ua = typeof navigator === 'undefined' ? '' : navigator.userAgent;
  const match = /Android (\d{1,2})(?:\.(\d{1,2}))?/.exec(ua) || /(?:iPhone OS|CPU OS) (\d{1,2})(?:_(\d{1,2}))?/.exec(ua);
  const os: FeedbackDiagnosticSnapshot['os'] = /Android/.test(ua) ? 'Android' : /iPhone|iPad/.test(ua) ? 'iOS' : /Windows/.test(ua) ? 'Windows' : /Macintosh/.test(ua) ? 'macOS' : 'other';
  const version = typeof info?.version === 'string' ? /^(\d{1,4}(?:\.\d{1,4}){1,3})(?:[-+][A-Za-z0-9.-]{1,40})?$/.exec(info.version)?.[1] ?? 'unavailable' : 'unavailable';
  return { appVersion: version, appBuild: typeof info?.build === 'string' && /^\d{1,12}$/.test(info.build) ? info.build : 'unavailable',
    native: Capacitor.isNativePlatform(), os, osVersion: match ? match[1] + (match[2] ? '.' + match[2] : '') : 'unavailable' };
}
export async function collectFeedbackDiagnosticSnapshot(): Promise<FeedbackDiagnosticSnapshot | null> {
  try {
    const version = historyVersion;
    let info = null;
    // Match the native display budget and leave time to produce a sanitized
    // snapshot before the page's 500 ms deadline, even if App.getInfo stalls.
    try { info = await metadata(320); } catch { /* Missing metadata does not prevent a safe snapshot. */ }
    if (version !== historyVersion) return null;
    const env = environment(info);
    const ua = typeof navigator === 'undefined' ? '' : navigator.userAgent;
    const chrome = /(?:Chrome|CriOS)\/(\d{1,3})\./.exec(ua);
    const safari = !chrome && /Version\/(\d{1,3})\..*Safari\//.exec(ua);
    const lang = typeof navigator === 'undefined' ? '' : navigator.language;
    const time = Math.max(Date.now(), timeline.length ? Date.parse(timeline[timeline.length - 1].at) : 0);
    const events = timeline.filter(e => Date.parse(e.at) >= time - WINDOW_MS).slice();
    const snapshot = { schema: 'app-feedback-diagnostics/2' as const, capturedAt: new Date(time).toISOString(), ...env,
      platform: (env.native ? env.os === 'iOS' ? 'ios' : 'android' : 'web') as FeedbackDiagnosticSnapshot['platform'],
      browser: (chrome ? 'Chrome' : safari ? 'Safari' : 'other') as FeedbackDiagnosticSnapshot['browser'],
      browserMajor: chrome || safari ? Number((chrome || safari)[1]) : null,
      language: (/^zh(?:-|$)/i.test(lang) ? 'zh' : /^en(?:-|$)/i.test(lang) ? 'en' : 'other') as FeedbackDiagnosticSnapshot['language'],
      route: route(), online: typeof navigator === 'undefined' || typeof navigator.onLine !== 'boolean' ? null : navigator.onLine,
      visibility: (typeof document !== 'undefined' && ['visible', 'hidden'].includes(document.visibilityState) ? document.visibilityState : 'unknown') as FeedbackDiagnosticSnapshot['visibility'],
      viewport: { width: typeof window === 'undefined' ? 0 : Math.max(0, Math.min(8192, Math.round(window.innerWidth || 0))),
        height: typeof window === 'undefined' ? 0 : Math.max(0, Math.min(8192, Math.round(window.innerHeight || 0))),
        pixelRatio: typeof window === 'undefined' ? 1 : Math.max(0.5, Math.min(8, Math.round((window.devicePixelRatio || 1) * 100) / 100)) },
      windowMinutes: 15 as const, maxEvents: 100 as const, truncated, events };
    while (('[App diagnostics v2]\n' + JSON.stringify(snapshot, null, 2)).length > MAX_BYTES && events.length) { events.shift(); snapshot.truncated = true; }
    return validateFeedbackDiagnosticSnapshot(snapshot);
  } catch { return null; }
}
export async function collectFeedbackDiagnostics(): Promise<string> {
  try {
    const version = historyVersion;
    const env = environment(await metadata());
    if (version !== historyVersion) return '';
    return '\n\n[App diagnostics v1]\n' + JSON.stringify({ appVersion: env.appVersion, native: env.native,
      os: env.os, osVersion: env.osVersion, recentErrors: legacyEvents.slice() });
  } catch { return ''; }
}
