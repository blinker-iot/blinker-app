import { App } from '@capacitor/app';
import { Capacitor } from '@capacitor/core';
import { CODES, ERROR_NAMES, MAX_BYTES, MAX_EVENTS, METHODS, WINDOW_MS, validateFeedbackDiagnosticSnapshot,
  FeedbackDiagnosticEvent, FeedbackDiagnosticSnapshot, FeedbackRoute } from './feedback-diagnostics-contract.js';

export { FeedbackDiagnosticSnapshot, renderFeedbackDiagnosticSnapshot } from './feedback-diagnostics-contract.js';
const legacyEvents: string[] = [];
const timeline: FeedbackDiagnosticEvent[] = [];
let sequence = 0;
let truncated = false;
function legacy(code: string): void { legacyEvents.push(code); if (legacyEvents.length > 12) legacyEvents.shift(); }
export function classifyFeedbackRoute(raw: string): FeedbackRoute {
  try {
    const path = new URL(raw, 'http://localhost').pathname;
    if (/^\/feedback\/?$/.test(path)) return 'feedback';
    if (/^\/(?:home\/)?profile\/?$/.test(path)) return 'profile';
    if (/^\/(?:home(?:\/device)?|)\/?$/.test(path)) return 'home';
    if (/^\/settings\/?$/.test(path)) return 'settings';
    if (/\/(?:timer|timers)(?:\/|$)/.test(path)) return 'timer';
    if (/^\/(?:device|device-manager)\/[^/]+\/settings\/?$/.test(path)) return 'device-settings';
    if (/^\/(?:device|device-manager)\/[^/]+\/?$/.test(path)) return 'device';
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
  try { const name = (value as { name?: unknown }).name; return typeof name === 'string' && ERROR_NAMES.includes(name) ? name : 'other'; }
  catch { return 'other'; }
}
function runtime(code: 'APP_RUNTIME_ERROR' | 'APP_UNHANDLED_REJECTION', error: unknown, filename?: string, line?: unknown, column?: unknown): void {
  legacy(code);
  let asset: string | null = null;
  try {
    const url = new URL(filename || '', typeof location === 'undefined' ? 'http://localhost' : location.href);
    const localOrigin = typeof location === 'undefined' ? 'http://localhost' : location.origin;
    const basename = url.pathname.split('/').pop() || '';
    if (url.origin === localOrigin && /^(?:main|polyfills|runtime|chunk)(?:-[A-Za-z0-9]{6,16})?\.js$/.test(basename)) asset = basename;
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
export function recordFeedbackHttpEvent(input: { url: string; method: string; status: number | null; durationMs: number; outcome: 'response' | 'error' | 'cancelled' }): void {
  try {
    const url = new URL(input.url, typeof location === 'undefined' ? 'http://localhost' : location.href);
    let endpoint = 'external';
    const match = /^\/api\/v[12]\/([^/]+)(?:\/|$)/.exec(url.pathname);
    if (match) {
      const group = match[1];
      endpoint = group === 'auth' || group === 'users' ? 'auth' : group === 'feedback' ? 'feedback'
        : group === 'maps' || group === 'location' ? 'maps' : group === 'messages' ? 'messages'
        : group === 'automation' ? 'automation' : /^(?:share|sharing|grants)$/.test(group) ? 'sharing'
        : /^(?:interface|interfaces)$/.test(group) ? 'interface' : group === 'devices'
          ? /\/tasks(?:\/|$)/.test(url.pathname) ? 'tasks' : /\/console(?:\/|$)/.test(url.pathname) ? 'console' : 'devices'
        : 'other-api';
    }
    event('http', input.outcome === 'response' ? 'HTTP_RESPONSE' : input.outcome === 'error' ? 'HTTP_ERROR' : 'HTTP_CANCELLED', {
      endpoint, method: METHODS.includes(input.method) ? input.method : 'OTHER',
      status: Number.isInteger(input.status) && input.status >= 0 && input.status <= 599 ? input.status : null,
      durationMs: Number.isFinite(input.durationMs) ? Math.max(0, Math.min(300000, Math.round(input.durationMs))) : 0,
    });
  } catch { /* No raw URL or exception is retained. */ }
}
async function metadata(): Promise<{ version?: string; build?: string } | null> {
  if (!Capacitor.isNativePlatform()) return null;
  let timer: ReturnType<typeof setTimeout>;
  try { return await Promise.race([App.getInfo(), new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), 500); })]); }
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
    let info = null;
    try { info = await metadata(); } catch { /* Missing metadata does not prevent a safe snapshot. */ }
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
    const env = environment(await metadata());
    return '\n\n[App diagnostics v1]\n' + JSON.stringify({ appVersion: env.appVersion, native: env.native,
      os: env.os, osVersion: env.osVersion, recentErrors: legacyEvents.slice() });
  } catch { return ''; }
}
