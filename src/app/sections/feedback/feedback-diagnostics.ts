import { App } from '@capacitor/app';
import { Capacitor } from '@capacitor/core';

const events: string[] = [];
function record(code: string): void { events.push(code); if (events.length > 12) events.shift(); }
if (typeof window !== 'undefined') {
  window.addEventListener('error', () => record('APP_RUNTIME_ERROR'));
  window.addEventListener('unhandledrejection', () => record('APP_UNHANDLED_REJECTION'));
}
export function recordFeedbackFailure(status: number): void {
  const code = status === 401 ? 'HTTP_UNAUTHORIZED' : status === 403 ? 'HTTP_FORBIDDEN'
    : status === 0 ? 'NETWORK_UNAVAILABLE' : status >= 500 && status <= 599 ? 'HTTP_SERVER_ERROR'
    : status >= 400 && status <= 499 ? 'HTTP_CLIENT_ERROR' : undefined;
  if (code) record(code);
}

export async function collectFeedbackDiagnostics(): Promise<string> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const native = Capacitor.isNativePlatform();
    const info = native ? await Promise.race([App.getInfo(), new Promise<null>(resolve => {
      timer = setTimeout(() => resolve(null), 500);
    })]) : null;
    const version = typeof info?.version === 'string'
      ? /^(\d{1,4}(?:\.\d{1,4}){1,3})(?:[-+][A-Za-z0-9.-]{1,40})?$/.exec(info.version)?.[1] ?? 'unavailable'
      : 'unavailable';
    // Never serialize userAgent, URLs, exception text, bodies, headers or identifiers.
    const ua = typeof navigator === 'undefined' ? '' : navigator.userAgent;
    const match = /Android (\d{1,2})(?:\.(\d{1,2}))?/.exec(ua)
      || /(?:iPhone OS|CPU OS) (\d{1,2})(?:_(\d{1,2}))?/.exec(ua);
    const os = /Android/.test(ua) ? 'Android' : /iPhone|iPad/.test(ua) ? 'iOS'
      : /Windows/.test(ua) ? 'Windows' : /Macintosh/.test(ua) ? 'macOS' : 'other';
    return '\n\n[App diagnostics v1]\n' + JSON.stringify({ appVersion: version, native,
      os, osVersion: match ? match[1] + (match[2] ? '.' + match[2] : '') : 'unavailable',
      recentErrors: events.slice() });
  } catch { return ''; }
  finally { clearTimeout(timer); }
}
