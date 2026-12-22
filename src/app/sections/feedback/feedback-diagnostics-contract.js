'use strict';
const SCHEMA = 'app-feedback-diagnostics/2';
const PREFIX = '[App diagnostics v2]\n';
const MAX_BYTES = 32768;
const MAX_EVENTS = 100;
const WINDOW_MS = 15 * 60 * 1000;
const ROUTES = ['home', 'profile', 'device', 'device-settings', 'settings', 'timer', 'feedback', 'login', 'provisioning', 'console', 'ai', 'other'];
const ENDPOINTS = ['auth', 'devices', 'tasks', 'console', 'feedback', 'maps', 'messages', 'automation', 'sharing', 'interface', 'other-api', 'external'];
const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS', 'OTHER'];
const ERROR_NAMES = ['Error', 'TypeError', 'ReferenceError', 'SyntaxError', 'RangeError', 'URIError', 'EvalError', 'TimeoutError', 'AbortError', 'HttpErrorResponse', 'other'];
const CODES = {
  ai: ['GENERATE', 'WORKFLOW', 'CUSTOM'].flatMap(mode => [
    'SUCCESS', 'CANCELLED', 'INPUT', 'ACCESS_DENIED', 'QUOTA_EXCEEDED', 'REGION', 'AUTH',
    'RATE_LIMIT', 'BUSY', 'PENDING', 'COMPLETED', 'CONFLICT', 'TIMEOUT', 'NETWORK',
    'INCOMPLETE', 'INVALID_RESPONSE', 'INVALID_REQUEST', 'TOO_LARGE', 'UNAVAILABLE', 'REJECTED', 'FAILED',
  ].map(outcome => 'AI_' + mode + '_' + outcome)),
  http: ['HTTP_RESPONSE', 'HTTP_ERROR', 'HTTP_CANCELLED'],
  runtime: ['APP_RUNTIME_ERROR', 'APP_UNHANDLED_REJECTION'],
  lifecycle: ['APP_STARTED', 'PAGE_VISIBLE', 'PAGE_HIDDEN', 'NETWORK_ONLINE', 'NETWORK_OFFLINE'],
  feedback: ['FEEDBACK_OPENED', 'FEEDBACK_SNAPSHOT_REFRESHED', 'FEEDBACK_SUBMIT_STARTED', 'FEEDBACK_SUBMIT_COMPLETE', 'FEEDBACK_SUBMIT_PARTIAL', 'FEEDBACK_SUBMIT_FAILED'],
};
const TOP_KEYS = ['schema', 'capturedAt', 'appVersion', 'appBuild', 'native', 'platform', 'os', 'osVersion', 'browser', 'browserMajor', 'language', 'route', 'online', 'visibility', 'viewport', 'windowMinutes', 'maxEvents', 'truncated', 'events'];
const EVENT_KEYS = ['sequence', 'at', 'kind', 'code', 'route', 'endpoint', 'method', 'status', 'durationMs', 'errorName', 'asset', 'line', 'column'];
function invalid() { throw new Error('FEEDBACK_DIAGNOSTICS_INVALID'); }
function plain(value, keys) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid();
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) invalid();
  const own = Reflect.ownKeys(value);
  if (own.length !== keys.length || keys.some(key => !own.includes(key))) invalid();
  const result = {};
  for (const key of keys) {
    const d = Object.getOwnPropertyDescriptor(value, key);
    if (!d || !Object.prototype.hasOwnProperty.call(d, 'value')) invalid();
    result[key] = d.value;
  }
  return result;
}
function oneOf(value, allowed) { if (!allowed.includes(value)) invalid(); return value; }
function bool(value) { if (typeof value !== 'boolean') invalid(); return value; }
function integer(value, min, max) { if (!Number.isSafeInteger(value) || value < min || value > max) invalid(); return value; }
function nullable(value, validate) { return value === null ? null : validate(value); }
function numeric(value, pattern) { if (typeof value !== 'string' || !pattern.test(value)) invalid(); return value; }
function instant(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) invalid();
  const n = Date.parse(value);
  if (!Number.isFinite(n) || new Date(n).toISOString() !== value) invalid();
  return n;
}
function freeze(value) {
  if (value && typeof value === 'object') { for (const item of Object.values(value)) freeze(item); Object.freeze(value); }
  return value;
}
function validateFeedbackDiagnosticSnapshot(input) {
  const s = plain(input, TOP_KEYS);
  oneOf(s.schema, [SCHEMA]);
  const end = instant(s.capturedAt);
  numeric(s.appVersion, /^(?:unavailable|\d{1,4}(?:\.\d{1,4}){1,3})$/);
  numeric(s.appBuild, /^(?:unavailable|\d{1,12})$/);
  bool(s.native); oneOf(s.platform, ['android', 'ios', 'web']);
  oneOf(s.os, ['Android', 'iOS', 'Windows', 'macOS', 'other']);
  numeric(s.osVersion, /^(?:unavailable|\d{1,3}(?:\.\d{1,3}){0,2})$/);
  oneOf(s.browser, ['Chrome', 'Safari', 'other']); nullable(s.browserMajor, n => integer(n, 1, 999));
  oneOf(s.language, ['zh', 'en', 'other']); oneOf(s.route, ROUTES); nullable(s.online, bool);
  oneOf(s.visibility, ['visible', 'hidden', 'unknown']);
  const hasScreen = s.viewport != null && Object.prototype.hasOwnProperty.call(s.viewport, 'screen');
  const v = plain(s.viewport, hasScreen ? ['width', 'height', 'pixelRatio', 'screen'] : ['width', 'height', 'pixelRatio']);
  if (hasScreen) {
    const screen = plain(v.screen, ['width', 'height', 'pixelWidth', 'pixelHeight', 'insetTop', 'insetRight', 'insetBottom', 'insetLeft']);
    integer(screen.width, 1, 16384); integer(screen.height, 1, 16384);
    if (screen.pixelWidth !== null || screen.pixelHeight !== null) {
      integer(screen.pixelWidth, 1, 32768); integer(screen.pixelHeight, 1, 32768);
    }
    for (const key of ['insetTop', 'insetRight', 'insetBottom', 'insetLeft']) integer(screen[key], 0, 4096);
    v.screen = screen;
  }
  integer(v.width, 0, 8192); integer(v.height, 0, 8192);
  if (typeof v.pixelRatio !== 'number' || !Number.isFinite(v.pixelRatio) || v.pixelRatio < 0.5 || v.pixelRatio > 8 || Math.abs(v.pixelRatio * 100 - Math.round(v.pixelRatio * 100)) > 1e-8) invalid();
  oneOf(s.windowMinutes, [15]); oneOf(s.maxEvents, [MAX_EVENTS]); bool(s.truncated);
  if (!Array.isArray(s.events) || s.events.length > MAX_EVENTS) invalid();
  let previousSequence = 0, previousTime = end - WINDOW_MS;
  const events = s.events.map(inputEvent => {
    const e = plain(inputEvent, EVENT_KEYS);
    integer(e.sequence, previousSequence + 1, Number.MAX_SAFE_INTEGER);
    const at = instant(e.at);
    if (at < previousTime || at > end) invalid();
    oneOf(e.kind, Object.keys(CODES)); oneOf(e.code, CODES[e.kind]); oneOf(e.route, ROUTES);
    if (e.kind === 'ai' && e.route !== 'ai') invalid();
    nullable(e.endpoint, value => oneOf(value, ENDPOINTS)); nullable(e.method, value => oneOf(value, METHODS));
    nullable(e.status, value => integer(value, 0, 599)); nullable(e.durationMs, value => integer(value, 0, 300000));
    nullable(e.errorName, value => oneOf(value, ERROR_NAMES));
    nullable(e.asset, value => numeric(value, /^(?:main|polyfills|runtime|chunk)(?:-[A-Za-z0-9]{6,16})?\.js$/));
    nullable(e.line, value => integer(value, 1, 10000000)); nullable(e.column, value => integer(value, 1, 1000000));
    if (e.kind === 'http') { if (e.endpoint === null || e.method === null || e.durationMs === null) invalid(); }
    else if (e.endpoint !== null || e.method !== null || e.status !== null || e.durationMs !== null) invalid();
    if (e.kind !== 'runtime' && (e.asset !== null || e.line !== null || e.column !== null || e.errorName !== null)) invalid();
    previousSequence = e.sequence; previousTime = at;
    return e;
  });
  s.viewport = v; s.events = events;
  return freeze(s);
}
function renderFeedbackDiagnosticSnapshot(input) {
  const result = PREFIX + JSON.stringify(validateFeedbackDiagnosticSnapshot(input), null, 2);
  // All permitted strings are ASCII: code units and UTF-8 bytes are identical.
  if (result.length > MAX_BYTES) invalid();
  return result;
}
function parseFeedbackDiagnosticText(text) {
  if (typeof text !== 'string' || text.length > MAX_BYTES || !text.startsWith(PREFIX)) invalid();
  let value;
  try { value = JSON.parse(text.slice(PREFIX.length)); } catch { invalid(); }
  const snapshot = validateFeedbackDiagnosticSnapshot(value);
  if (renderFeedbackDiagnosticSnapshot(snapshot) !== text) invalid();
  return snapshot;
}
module.exports = { SCHEMA, PREFIX, MAX_BYTES, MAX_EVENTS, WINDOW_MS, ROUTES, ENDPOINTS, METHODS, ERROR_NAMES, CODES,
  validateFeedbackDiagnosticSnapshot, renderFeedbackDiagnosticSnapshot, parseFeedbackDiagnosticText };
