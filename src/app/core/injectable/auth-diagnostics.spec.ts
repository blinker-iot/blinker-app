import { environment } from '../../../environments/environment';
import { AuthDiagnosticBuffer, authDiagnosticReader, installAuthDiagnosticReader } from './auth-diagnostics';

describe('bounded, scalar-only auth diagnostics', () => {
  let production: boolean;
  beforeEach(() => { production = environment.production; environment.production = false; });
  afterEach(() => { environment.production = production; vi.restoreAllMocks(); });

  it('keeps only the latest 64 detached records', () => {
    const buffer = new AuthDiagnosticBuffer(() => undefined);
    for (let i = 0; i < 80; i++) buffer.record('request-error', 401);
    const snapshot = buffer.read();
    expect(snapshot.records).toHaveLength(64);
    expect(snapshot.records[0].id).toBe(17);
    expect(snapshot.records.at(-1)!.id).toBe(80);
    snapshot.records[0].httpStatus = 999;
    snapshot.records.length = 0;
    expect(buffer.read().records).toHaveLength(64);
    expect(buffer.json()).not.toContain('999');
  });

  it('whitelists fixed codes and statuses without coercing or inspecting objects', () => {
    const emit = vi.fn(), buffer = new AuthDiagnosticBuffer(emit);
    const poison = new Proxy({}, { get: () => { throw Error('must not inspect'); } });
    buffer.record('request-error', 401, 'private-token@example.test');
    buffer.record('refresh-rejected', 403, poison);
    buffer.record('refresh-rejected', Infinity, 'AUTH_REFRESH_TOKEN_EXPIRED');
    buffer.record('request-error', poison as any, poison);
    buffer.record(poison as any, 401, poison);
    buffer.record('private-url' as any, 503, poison);
    expect(buffer.read().records.map(row => [row.httpStatus, row.code])).toEqual([
      [401, 'OTHER'], [403, 'OTHER'], [null, 'AUTH_REFRESH_TOKEN_EXPIRED'], [null, 'OTHER'],
    ]);
    expect(buffer.json()).not.toMatch(/private|@|example|must not inspect/);
    expect(emit).toHaveBeenCalledTimes(4);
    expect(Object.keys(buffer.read().records[0])).toEqual(['id', 'event', 'httpStatus', 'code', 'logoutTriggered']);
  });

  it.each([401, 403, 503])('keeps HTTP %s distinct without reading a response body', status => {
    const buffer = new AuthDiagnosticBuffer(() => undefined);
    buffer.record('request-error', status);
    expect(buffer.read().records[0]).toMatchObject({ httpStatus: status, code: 'HTTP_' + status, logoutTriggered: false });
  });

  it('exposes only frozen read/json methods and installs no timers', () => {
    const target = {}, interval = vi.spyOn(globalThis, 'setInterval'), timeout = vi.spyOn(globalThis, 'setTimeout');
    installAuthDiagnosticReader(target);
    expect(Object.getOwnPropertyDescriptor(target, '__BLINKER_AUTH_DIAGNOSTICS__')).toMatchObject({
      value: authDiagnosticReader, writable: false,
    });
    expect(Object.keys(authDiagnosticReader)).toEqual(['read', 'json']);
    expect(Object.isFrozen(authDiagnosticReader)).toBe(true);
    expect(window.__BLINKER_AUTH_DIAGNOSTICS__).toBe(authDiagnosticReader);
    expect(JSON.parse(authDiagnosticReader.json())).toEqual(authDiagnosticReader.read());
    expect(interval).not.toHaveBeenCalled(); expect(timeout).not.toHaveBeenCalled();
  });

  it('does not expose, retain or emit diagnostics in production', () => {
    const emit = vi.fn(), buffer = new AuthDiagnosticBuffer(emit), target = {};
    buffer.record('request-error', 401);
    environment.production = true;
    const poison = new Proxy({}, { get: () => { throw Error('production inspected data'); } });
    expect(() => buffer.record(poison as any, poison as any, poison)).not.toThrow();
    installAuthDiagnosticReader(target);
    expect(Object.hasOwn(target, '__BLINKER_AUTH_DIAGNOSTICS__')).toBe(false);
    expect(buffer.read().records).toEqual([]);
    expect(emit).toHaveBeenCalledTimes(1);
    environment.production = false;
    expect(buffer.read().records).toHaveLength(1);
  });

  it('contains unavailable debug surfaces and console failures', () => {
    const buffer = new AuthDiagnosticBuffer(() => { throw Error('console unavailable'); });
    expect(() => buffer.record('logout-triggered', 401)).not.toThrow();
    expect(buffer.read().records[0].logoutTriggered).toBe(true);
    expect(() => installAuthDiagnosticReader(Object.freeze({}))).not.toThrow();
  });

  it('logs only a fixed prefix and the sanitized scalar record', () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const buffer = new AuthDiagnosticBuffer();
    buffer.record('refresh-start', null, 'NONE');
    expect(info).toHaveBeenCalledWith('[BLINKER_AUTH_DIAGNOSTIC] ' + JSON.stringify(buffer.read().records[0]));
  });
});
