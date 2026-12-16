import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest';
import { parseFeedbackDiagnosticText, validateFeedbackDiagnosticSnapshot, renderFeedbackDiagnosticSnapshot } from './feedback-diagnostics-contract.js';

const info = vi.hoisted(() => ({ getInfo: vi.fn(), native: vi.fn() }));
vi.mock('@capacitor/app', () => ({ App: { getInfo: info.getInfo } }));
vi.mock('@capacitor/core', () => ({ Capacitor: { isNativePlatform: info.native } }));
let model: typeof import('./feedback-diagnostics');
beforeEach(async () => {
  vi.resetModules(); info.native.mockReturnValue(true);
  info.getInfo.mockResolvedValue({ version: '3.0.1-lab', build: '2026112701', id: 'SECRET_NATIVE_ID' });
  Object.defineProperty(navigator, 'userAgent', { configurable: true, value: 'Mozilla Android 14 Chrome/80.0.3987.0 secret@example.com token=SECRET_TOKEN' });
  Object.defineProperty(navigator, 'language', { configurable: true, value: 'zh-CN' });
  model = await import('./feedback-diagnostics');
});
afterEach(() => vi.useRealTimers());
describe('bounded feedback diagnostic snapshots', () => {
  it('records useful request context but never raw URLs, bodies or error messages', async () => {
    model.recordFeedbackHttpEvent({ url: 'https://private.example/api/v2/devices/SECRET_DEVICE/tasks?token=SECRET_TOKEN', method: 'GET', status: 503, durationMs: 42.9, outcome: 'error' });
    window.dispatchEvent(new ErrorEvent('error', { error: new TypeError('SECRET_PASSWORD'), filename: 'http://localhost/main-ABCDEF12.js?secret=SECRET_QUERY', lineno: 12, colno: 4 }));
    const snapshot = await model.collectFeedbackDiagnosticSnapshot();
    const text = renderFeedbackDiagnosticSnapshot(snapshot);
    expect(snapshot.events.find(e => e.kind === 'http')).toMatchObject({ endpoint: 'tasks', status: 503, durationMs: 43, code: 'HTTP_ERROR' });
    expect(snapshot.events.at(-1)).toMatchObject({ errorName: 'TypeError', line: 12, column: 4 });
    expect(snapshot).toMatchObject({ appVersion: '3.0.1', appBuild: '2026112701', os: 'Android', osVersion: '14', browserMajor: 80 });
    for (const secret of ['SECRET', 'private.example', 'secret@example', 'userAgent', 'password', 'query']) expect(text).not.toContain(secret);
    expect(parseFeedbackDiagnosticText(text)).toEqual(snapshot);
    expect(Object.isFrozen(snapshot)).toBe(true); expect(Object.isFrozen(snapshot.events)).toBe(true);
    expect(Object.isFrozen(snapshot.events[0])).toBe(true); expect(Object.isFrozen(snapshot.viewport)).toBe(true);
  });
  it('keeps preview immutable while later requests continue', async () => {
    const before = await model.collectFeedbackDiagnosticSnapshot(); const preview = renderFeedbackDiagnosticSnapshot(before);
    model.recordFeedbackAction('FEEDBACK_SUBMIT_STARTED');
    expect(renderFeedbackDiagnosticSnapshot(before)).toBe(preview);
    expect((await model.collectFeedbackDiagnosticSnapshot()).events.at(-1).code).toBe('FEEDBACK_SUBMIT_STARTED');
  });
  it('caps events and bytes, keeping the newest records', async () => {
    for (let i = 0; i < 250; i++) model.recordFeedbackHttpEvent({ url: '/api/v2/devices/id/tasks', method: 'POST', status: i === 249 ? 418 : 200, durationMs: 300001, outcome: 'response' });
    const s = await model.collectFeedbackDiagnosticSnapshot(); const text = renderFeedbackDiagnosticSnapshot(s);
    expect(s.events.length).toBeLessThanOrEqual(100); expect(s.truncated).toBe(true);
    expect(new TextEncoder().encode(text).length).toBeLessThanOrEqual(32768);
    expect(s.events.at(-1)).toMatchObject({ status: 418, durationMs: 300000 });
  });
  it('expires events after fifteen minutes', async () => {
    vi.useFakeTimers(); model.recordFeedbackAction('FEEDBACK_OPENED');
    vi.advanceTimersByTime(900001);
    expect((await model.collectFeedbackDiagnosticSnapshot()).events).toHaveLength(0);
  });
  it('metadata timeout and rejection do not block safe collection', async () => {
    vi.useFakeTimers(); info.getInfo.mockImplementation(() => new Promise(() => {}));
    const capture = model.collectFeedbackDiagnosticSnapshot(); await vi.advanceTimersByTimeAsync(500);
    expect(await capture).toMatchObject({ appVersion: 'unavailable' });
    info.getInfo.mockRejectedValue(new Error('SECRET_NATIVE_FAILURE'));
    expect(await model.collectFeedbackDiagnosticSnapshot()).toMatchObject({ appVersion: 'unavailable' });
  });
  it('does not collect native metadata for web', async () => {
    info.native.mockReturnValue(false); info.getInfo.mockClear();
    expect((await model.collectFeedbackDiagnosticSnapshot()).platform).toBe('web'); expect(info.getInfo).not.toHaveBeenCalled();
  });
  it('keeps legacy v1 behavior for old callers', async () => {
    for (let i = 0; i < 25; i++) model.recordFeedbackFailure(503);
    const text = await model.collectFeedbackDiagnostics();
    const old = JSON.parse(text.split('[App diagnostics v1]\n')[1]);
    expect(old.recentErrors).toHaveLength(12); expect(old.appVersion).toBe('3.0.1');
  });
  it('strictly rejects extra fields, accessors, arbitrary strings and noncanonical text', async () => {
    const snapshot = await model.collectFeedbackDiagnosticSnapshot();
    const clone = () => JSON.parse(JSON.stringify(snapshot));
    let s = clone(); s.token = 'SECRET'; expect(() => validateFeedbackDiagnosticSnapshot(s)).toThrow('FEEDBACK_DIAGNOSTICS_INVALID');
    s = clone(); Object.defineProperty(s, 'route', { get() { throw new Error('SECRET'); } }); expect(() => validateFeedbackDiagnosticSnapshot(s)).toThrow('FEEDBACK_DIAGNOSTICS_INVALID');
    s = clone(); s.route = '/device/SECRET'; expect(() => validateFeedbackDiagnosticSnapshot(s)).toThrow();
    s = clone(); s.viewport.extra = 'SECRET'; expect(() => validateFeedbackDiagnosticSnapshot(s)).toThrow();
    const canonical = renderFeedbackDiagnosticSnapshot(snapshot);
    expect(() => parseFeedbackDiagnosticText(canonical + '\n')).toThrow();
    expect(() => parseFeedbackDiagnosticText(canonical.replace('"native": true', '"native": false,"native":true'))).toThrow();
  });
  it('rejects unknown events and out-of-window timestamps', async () => {
    model.recordFeedbackAction('FEEDBACK_OPENED'); const s = JSON.parse(JSON.stringify(await model.collectFeedbackDiagnosticSnapshot()));
    s.events[0].at = new Date(Date.parse(s.capturedAt) - 900001).toISOString(); expect(() => validateFeedbackDiagnosticSnapshot(s)).toThrow();
    s.events = [{ ...s.events[0], at: s.capturedAt, code: 'SECRET' }]; expect(() => validateFeedbackDiagnosticSnapshot(s)).toThrow();
  });
  it('classifies routes without retaining identifiers or queries', () => {
    expect(model.classifyFeedbackRoute('/device-manager/SECRET/settings?token=SECRET')).toBe('device-settings');
    expect(model.classifyFeedbackRoute('/device/SECRET/timer')).toBe('timer');
    expect(model.classifyFeedbackRoute('/unknown/SECRET')).toBe('other');
  });
});
