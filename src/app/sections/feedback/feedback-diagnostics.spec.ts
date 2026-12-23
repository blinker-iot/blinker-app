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
  it('classifies current Gateway routes by operation, ignoring identifier and query text', async () => {
    const { API } = await import('../../configs/api.config');
    const d = API.DEVICE_V2;
    const id = 'PRIVATE_SEGMENT';
    const cases: [string, string][] = [
      [d.TASKS(id), 'tasks'], [d.TASK_SNAPSHOT(id), 'tasks'], [d.TASK_BOOTSTRAP_STATUS(id), 'tasks'],
      ['/api/v2/devices/id/tasks', 'tasks'], ['/api/v2/devices/id/tasks:admin-ble-digest', 'tasks'],
      [d.CONSOLE_LINK(id), 'console'], [d.CONSOLE(id), 'console'], [d.LOCATION_LATEST(id), 'maps'],
      [d.SHARES(id), 'sharing'], [d.SHARE_INVITATION(id, id), 'sharing'], [d.ACCEPT_SHARE, 'sharing'],
      [d.RECEIVED_SHARES, 'sharing'], [d.ENABLE_CLOUD, 'devices'], [API.AUTOMATION.LIST, 'automation'],
      [API.NOTIFICATION_INSTALLATIONS.COLLECTION, 'messages'], [API.MESSAGE.MARK_ALL_READ, 'messages'],
      [API.AUTH.LOGIN, 'auth'], [API.AUTH.REFRESH, 'auth'], [API.AUTH.CHECK, 'auth'],
      [API.CONSOLE_LINK_RESOLVE, 'console'], [API.CONSOLE_VIEW_SESSIONS, 'console'],
      [d.STATE('tasks'), 'devices'], [d.STATE('console'), 'devices'], [d.STATE(id), 'devices'],
      [API.FEEDBACK.SUBMIT, 'feedback'], [API.INTERFACE_GENERATE, 'interface'],
      ['/api/v2/devices/id/tasks:PRIVATE_OPERATION', 'devices'], ['/api/v2/PRIVATE_GROUP', 'other-api'],
      ['/unknown', 'external'],
    ];
    const before = (await model.collectFeedbackDiagnosticSnapshot()).events.at(-1)?.sequence ?? 0;
    for (const [url] of cases) model.recordFeedbackHttpEvent({
      url: url + '?query=PRIVATE_QUERY', method: 'POST', status: 503, durationMs: 19, outcome: 'error',
    });
    const captured = await model.collectFeedbackDiagnosticSnapshot();
    expect(captured.events.filter(e => e.kind === 'http' && e.sequence > before).map(e => e.endpoint))
      .toEqual(cases.map(([, label]) => label));
    expect(renderFeedbackDiagnosticSnapshot(captured)).not.toContain('PRIVATE_');
  });

  it('cannot mix either feedback format across a session change during native metadata collection', async () => {
    let finish!: () => void;
    const pending = new Promise<void>(done => { finish = done; });
    info.getInfo.mockReturnValueOnce(pending).mockReturnValueOnce(pending);
    model.recordFeedbackFailure(503);
    const snapshot = model.collectFeedbackDiagnosticSnapshot();
    const legacy = model.collectFeedbackDiagnostics();
    model.resetFeedbackHistory();
    model.recordFeedbackFailure(429);
    finish();
    expect(await snapshot).toBeNull();
    expect(await legacy).toBe('');
    const current = await model.collectFeedbackDiagnostics();
    expect(current).toContain('HTTP_CLIENT_ERROR');
    expect(current).not.toContain('HTTP_SERVER_ERROR');
  });

  it('never runs error name getters or copies bundle-like names from unrelated paths', async () => {
    const name = vi.fn(() => 'TypeError');
    const error = Object.defineProperty({}, 'name', { get: name });
    const emit = (file: string, value: unknown) => window.dispatchEvent(new ErrorEvent('error', {
      error: value, filename: new URL(file, document.baseURI).href,
    }));
    emit('private/chunk-PRIVATE1.js', error);
    emit('https://example.invalid/main-PRIVATE2.js', new Error());
    emit('main-ABCDEF12.js?query=PRIVATE3', new TypeError());
    const captured = await model.collectFeedbackDiagnosticSnapshot();
    expect(name).not.toHaveBeenCalled();
    expect(captured.events.slice(-3)).toMatchObject([
      { errorName: 'other', asset: null }, { errorName: 'Error', asset: null },
      { errorName: 'TypeError', asset: 'main-ABCDEF12.js' },
    ]);
    expect(renderFeedbackDiagnosticSnapshot(captured)).not.toContain('PRIVATE');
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
    expect(model.classifyFeedbackRoute('/tools/esp32-provision?name=SECRET')).toBe('provisioning');
    expect(model.classifyFeedbackRoute('/tools/esp8266-provision')).toBe('provisioning');
    expect(model.classifyFeedbackRoute('/device/SECRET/edit/custom')).toBe('console');
    expect(model.classifyFeedbackRoute('/device/SECRET/edit/widget/timer')).toBe('console');
    expect(model.classifyFeedbackRoute('/device/timer')).toBe('device');
  });
});
