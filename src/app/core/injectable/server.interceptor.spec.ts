import {
  HTTP_INTERCEPTORS,
  HttpBackend,
  HttpErrorResponse,
  HttpEventType,
  HttpHandler,
  HttpHeaders,
  HttpClient,
  HttpContext,
  HttpRequest,
  provideHttpClient,
  withInterceptorsFromDi,
} from '@angular/common/http';
import {
  HttpTestingController,
  provideHttpClientTesting,
} from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { Capacitor } from '@capacitor/core';
import { NavController } from '@ionic/angular/standalone';
import { NEVER, concat, firstValueFrom, of } from 'rxjs';
import { API } from 'src/app/configs/api.config';
import { GatewayHttpError } from '../model/response.model';
import { DataService, WEB_AUTH_STORAGE_KEY } from '../services/data.service';
import { DeviceV2SharingService } from '../services/device-v2-sharing.service';
import { environment } from '../../../environments/environment';
import { GATEWAY_NO_AUTH_REPLAY, GATEWAY_TASK_SNAPSHOT_RENEW, profileRetryWindow, ServerInterceptor } from './server.interceptor';
import { authDiagnostics } from './auth-diagnostics';
import { bindAuthSessionScope, getAuthSessionBinding } from '../services/auth-session-scope';
import { HttpAdminTaskDigestIssuer } from '../device-v2/ble-direct/http-admin-task-digest-issuer';
import { taskOperationDeadline } from '../device-v2/tasks/task-carrier-context';
import { base64UrlEncode } from '../device-v2/base64url';
import { HttpAutomationApi } from '../device-v2/automation/http';
import { DeviceTaskClient, HttpTaskApi } from '../device-v2/tasks/client';
import { TimerService } from '../../sections/device/device-timer/timer.service';
import { taskErrorText } from '../../sections/device/device-timer/device-timer.models';

import { collectFeedbackDiagnostics, collectFeedbackDiagnosticSnapshot, renderFeedbackDiagnosticSnapshot } from '../../sections/feedback/feedback-diagnostics';

describe('ServerInterceptor', () => {
  let http: HttpClient;
  let httpTesting: HttpTestingController;
  let dataService: DataService;
  let navigateRoot: ReturnType<typeof vi.fn>;
  let diagnosticStart: number;
  const buildProduction = environment.production;
  // Production intentionally has no diagnostic buffer. Only tests of the
  // development console itself should opt into that sink.
  function enableTestConsole() {
    environment.production = false;
    diagnosticStart = authDiagnostics.read().records.at(-1)?.id || 0;
  }
  const diagnostics = () => authDiagnostics.read().records.filter(row => row.id > diagnosticStart);

  beforeEach(() => {
    // The standalone Vite runner does not emit Angular constructor metadata.
    (ServerInterceptor as any).ctorParameters = () => [
      { type: HttpBackend }, { type: NavController }, { type: DataService },
    ];
    diagnosticStart = authDiagnostics.read().records.at(-1)?.id || 0;
    localStorage.clear();
    sessionStorage.clear();
    navigateRoot = vi.fn().mockResolvedValue(true);
    TestBed.configureTestingModule({
      providers: [
        DataService,
        { provide: NavController, useValue: { navigateRoot } },
        {
          provide: HTTP_INTERCEPTORS,
          useClass: ServerInterceptor,
          multi: true,
        },
        provideHttpClient(withInterceptorsFromDi()),
        provideHttpClientTesting(),
      ],
    });
    http = TestBed.inject(HttpClient);
    httpTesting = TestBed.inject(HttpTestingController);
    dataService = TestBed.inject(DataService);
    dataService.auth = {
      accessToken: 'old-access',
      refreshToken: 'old-refresh',
      tokenType: 'bearer',
    };
  });

  afterEach(() => {
    try {
      httpTesting.verify();
    } finally {
      environment.production = buildProduction;
      vi.restoreAllMocks();
    }
  });

  it.each([API.AUTH.PHONE_CODE, API.AUTH.PHONE_LOGIN, API.AUTH.PHONE_COMPLETE, API.AUTH.GITHUB_START, API.AUTH.GITHUB_LOGIN,
    API.AUTH.WECHAT_MOBILE_COMPLETE, API.AUTH.WECHAT_MOBILE_BIND])('keeps anonymous mobile auth isolated from an old session at %s', async url => {
    const body = url === API.AUTH.WECHAT_MOBILE_BIND ? { pending_ticket: 'ticket' } : {};
    const operation = firstValueFrom(http.post(url, body, { headers: { Authorization: 'Bearer stale' } }));
    const request = httpTesting.expectOne(url);
    expect(request.request.headers.get('x-region')).toBe('China');
    expect(request.request.headers.has('Authorization')).toBe(false);
    request.flush({}, { status: 401, statusText: 'Unauthorized' });
    await expect(operation).rejects.toMatchObject({ httpStatus: 401 });
    httpTesting.expectNone(API.AUTH.REFRESH);
    expect(dataService.auth?.accessToken).toBe('old-access');
  });

  it.each([API.AUTH.WECHAT_MOBILE_BIND, API.AUTH.EMAIL_CHANGE_CODE, API.AUTH.EMAIL_CHANGE])(
    'uses the signed-in account for authenticated operations at %s', async url => {
      const operation = firstValueFrom(http.post(url, { login_id: 'verified' }));
      const request = httpTesting.expectOne(url);
      expect(request.request.headers.get('Authorization')).toBe('Bearer old-access');
      request.flush({});
      await operation;
    },
  );

  it('does not turn malformed BLE conflict bodies into permission to initialize tasks', async () => {
    const issuer = new HttpAdminTaskDigestIssuer(http);
    const code = 'ADMIN_BLE_DIGEST_ACTIVE_SCOPE_REQUIRED';
    const valid = {status:409, errorCode:code, data:null};
    const cases = [
      [valid, 'TASK_SCOPE_REQUIRED'],
      [{...valid, errorCode:'ADMIN_BLE_DIGEST_REQUEST_CONFLICT'}, 'TASK_REQUEST_CONFLICT'],
      [{...valid, status:503}, 'TASK_ISSUER_UNAVAILABLE'],
      [{...valid, reason:'unexpected'}, 'TASK_ISSUER_UNAVAILABLE'],
      [{...valid, errorCode:[code]}, 'TASK_ISSUER_UNAVAILABLE'],
      [{status:409, code, data:null}, 'TASK_ISSUER_UNAVAILABLE'],
    ] as const;
    const id = (n: number) => base64UrlEncode(new Uint8Array(16).fill(n));
    const url = API.BASE_URL + '/api/v2/devices/fixture_device/tasks:admin-ble-digest';
    for (const [body, message] of cases) {
      const result = issuer.request('fixture_device', {
        contract:'admin-ble-tasks/3', action:'begin', operationClass:1, requestId:id(1),
        peer:{deviceInstanceId:id(2),controllerId:id(3),transportId:id(4),sessionId:id(5),
          domain:2,accessEpoch:1,credentialVersion:1,permissions:15,generation:1},
      },new AbortController().signal,taskOperationDeadline());
      const checked = expect(result).rejects.toMatchObject({message});
      await Promise.resolve();
      const request = httpTesting.expectOne(url);
      expect(request.request.context.get(GATEWAY_NO_AUTH_REPLAY)).toBe(true);
      request.flush(body, {status:409, statusText:'Conflict'});
      await checked;
      httpTesting.expectNone(url);
    }
    // Ordinary API clients retain the common GatewayHttpError shape.
    const normal = firstValueFrom(http.post(url, {}));
    httpTesting.expectOne(url).flush(valid, {status:409, statusText:'Conflict'});
    await expect(normal).rejects.toBeInstanceOf(GatewayHttpError);
    expect(navigateRoot).not.toHaveBeenCalled();
  });

  it('records the actual HTTP outcome without storing URL, credentials or response body', async () => {
    const url = API.BASE_URL + '/api/v2/devices/PRIVATE_DEVICE/tasks?token=PRIVATE_QUERY';
    http.post(url, { secret: 'PRIVATE_BODY' }).subscribe();
    httpTesting.expectOne(url).flush({ private: 'PRIVATE_RESPONSE' });
    const snapshot = await collectFeedbackDiagnosticSnapshot();
    expect(snapshot.events.at(-1)).toMatchObject({ kind: 'http', endpoint: 'tasks', method: 'POST', status: 200, code: 'HTTP_RESPONSE' });
    const text = renderFeedbackDiagnosticSnapshot(snapshot);
    for (const secret of ['PRIVATE_', 'old-access', 'old-refresh', API.BASE_URL]) expect(text).not.toContain(secret);
  });

  it.each(['response', 'error'] as const)('ends HTTP %s timing before a slow downstream observer', async outcome => {
    const before = (await collectFeedbackDiagnosticSnapshot()).events.at(-1)?.sequence ?? 0;
    let clock = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => clock);
    const observed = vi.fn(() => {
      // Advance only the clock: no real blocking, network or timer delay.
      clock = outcome === 'response' ? 5060 : 10026;
    });
    const url = 'i18n/en/en.json';
    http.get(url).subscribe({ next: observed, error: observed });
    const request = httpTesting.expectOne(url);
    clock = 363;
    if (outcome === 'response') request.flush({ title: 'Synthetic translation' });
    else request.flush({}, { status: 503, statusText: 'Unavailable' });
    expect(observed).toHaveBeenCalledOnce();
    expect(clock).toBe(outcome === 'response' ? 5060 : 10026);
    const snapshot = await collectFeedbackDiagnosticSnapshot();
    const events = snapshot.events.filter(row => row.sequence > before && row.kind === 'http');
    expect(events).toHaveLength(1); // finalize must not add a cancellation after either terminal event.
    expect(events[0]).toMatchObject({
      endpoint: 'external', method: 'GET', durationMs: 363,
      status: outcome === 'response' ? 200 : 503,
      code: outcome === 'response' ? 'HTTP_RESPONSE' : 'HTTP_ERROR',
    });
  });

  it('records cancellation separately from a completed response', async () => {
    const before = (await collectFeedbackDiagnosticSnapshot()).events.at(-1)?.sequence ?? 0;
    let clock = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => clock);
    const url = API.BASE_URL + '/api/v2/devices/private-id/tasks';
    const subscription = http.get(url).subscribe();
    const request = httpTesting.expectOne(url);
    clock = 363;
    subscription.unsubscribe();
    expect(request.cancelled).toBe(true);
    const events = (await collectFeedbackDiagnosticSnapshot()).events.filter(row => row.sequence > before && row.kind === 'http');
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ code: 'HTTP_CANCELLED', status: null, durationMs: 363 });
  });

  it('records a single final event for an authorized request recovered through token rotation', async () => {
    const record = vi.spyOn(authDiagnostics, 'record');
    const before = (await collectFeedbackDiagnosticSnapshot()).events.at(-1)?.sequence ?? 0;
    http.get(API.AUTH.ME).subscribe();
    httpTesting.expectOne(API.AUTH.ME).flush({}, { status: 401, statusText: 'Unauthorized' });
    httpTesting.expectOne(API.AUTH.REFRESH).flush({
      data: { access_token: 'PRIVATE_ACCESS', refresh_token: 'PRIVATE_REFRESH' },
    });
    await vi.waitFor(() => expect(record).toHaveBeenCalledWith('refresh-success', null, 'NONE'));
    if (environment.production) expect(diagnostics()).toEqual([]);
    else expect(diagnostics().some(row => row.event === 'refresh-success')).toBe(true);
    httpTesting.expectOne(API.AUTH.ME).flush({ account: 'PRIVATE_ACCOUNT' });
    const snapshot = await collectFeedbackDiagnosticSnapshot();
    const observed = snapshot.events.filter(row => row.sequence > before && row.kind === 'http');
    expect(observed).toHaveLength(1);
    expect(observed[0]).toMatchObject({ code: 'HTTP_RESPONSE', status: 200, method: 'GET' });
    expect(renderFeedbackDiagnosticSnapshot(snapshot)).not.toContain('PRIVATE_');
  });

  it.each(['logout', 'switch', 'same-user login'] as const)(
    'isolates both feedback histories and discards late HTTP activity across %s', async change => {
      const url = API.AUTH.ME;
      dataService.auth = { ...dataService.auth!, uuid: 'first' };
      const fail = () => http.get(url).subscribe({ error: () => undefined });
      fail();
      httpTesting.expectOne(url).flush({}, { status: 503, statusText: 'Unavailable' });
      expect(await collectFeedbackDiagnostics()).toContain('HTTP_SERVER_ERROR');
      fail();
      const late = httpTesting.expectOne(url);
      const pending = fail();
      const cancelled = httpTesting.expectOne(url);
      if (change === 'logout') await dataService.removeAuthData();
      else dataService.auth = { ...dataService.auth!, uuid: change === 'switch' ? 'second' : 'first' };
      late.flush({}, { status: 503, statusText: 'Late' });
      pending.unsubscribe();
      expect(cancelled.cancelled).toBe(true);
      expect((await collectFeedbackDiagnosticSnapshot()).events.filter(e => e.kind === 'http')).toEqual([]);
      expect(await collectFeedbackDiagnostics()).not.toContain('HTTP_SERVER_ERROR');
    },
  );

  it('keeps the signed-out login error and the current session on ordinary renewal', async () => {
    http.get(API.AUTH.ME).subscribe();
    httpTesting.expectOne(API.AUTH.ME).flush({});
    await dataService.removeAuthData();
    http.post(API.AUTH.EMAIL_LOGIN, {}).subscribe({ error: () => undefined });
    httpTesting.expectOne(API.AUTH.EMAIL_LOGIN).flush({}, { status: 429, statusText: 'Slow down' });
    const pair = { accessToken: 'new', refreshToken: 'renew', tokenType: 'bearer', uuid: 'second' };
    await dataService.setAuthData(pair);
    await dataService.replaceAuthData(pair, { ...pair, accessToken: 'rotated' });
    expect((await collectFeedbackDiagnosticSnapshot()).events.filter(e => e.kind === 'http').map(e => e.status)).toEqual([429]);
    expect(await collectFeedbackDiagnostics()).toContain('HTTP_CLIENT_ERROR');
  });

  it('keeps the HTTP status after Gateway error normalization', async () => {
    const url = API.BASE_URL + '/api/v2/devices/private-id/tasks';
    http.get(url).subscribe({ error: () => {} });
    httpTesting.expectOne(url).flush({ errorCode: 'TASK_UNAVAILABLE', message: 'PRIVATE_ERROR' }, { status: 503, statusText: 'Unavailable' });
    const snapshot = await collectFeedbackDiagnosticSnapshot();
    expect(snapshot.events.at(-1)).toMatchObject({ code: 'HTTP_ERROR', status: 503 });
    expect(renderFeedbackDiagnosticSnapshot(snapshot)).not.toContain('PRIVATE_ERROR');
  });

  describe('bound authority and region fences', () => {
    const drift = (kind: 'region' | 'authority') => {
      if (kind === 'region') localStorage.setItem('service-region', 'Global');
      else Object.defineProperty(API, 'BASE_URL', { value: 'https://other.invalid' });
    };
    let authority: string;
    beforeEach(() => { authority = API.BASE_URL; });
    afterEach(() => { Object.defineProperty(API, 'BASE_URL', { value: authority }); });

    it.each(['region', 'authority'] as const)('does not dispatch a GET with old credentials after %s changes', kind => {
      const original = dataService.auth, binding = getAuthSessionBinding(original!);
      const remove = vi.spyOn(dataService, 'removeAuthData');
      let received: unknown;
      drift(kind);
      http.get(API.AUTH.ME).subscribe({ error: error => received = error });
      expect(received).toMatchObject({ httpStatus: 401, code: 'AUTH_SESSION_CHANGED' });
      httpTesting.expectNone(() => true);
      expect(dataService.auth).toBe(original);
      expect(getAuthSessionBinding(dataService.auth!)).toBe(binding);
      expect(binding!.scope).toEqual({ authority, region: 'China' });
      expect(remove).not.toHaveBeenCalled(); expect(navigateRoot).not.toHaveBeenCalled();
    });

    it.each(['region', 'authority'] as const)('does not refresh or expire an inflight 401 after %s changes', kind => {
      const original = dataService.auth, remove = vi.spyOn(dataService, 'removeAuthData');
      const expire = vi.spyOn(dataService.authDataExpire, 'next');
      let received: unknown;
      http.get(API.AUTH.ME).subscribe({ error: error => received = error });
      const request = httpTesting.expectOne(API.AUTH.ME);
      drift(kind);
      request.flush({}, { status: 401, statusText: 'Unauthorized' });
      expect(received).toMatchObject({ code: 'AUTH_SESSION_CHANGED' });
      httpTesting.expectNone(() => true);
      expect(dataService.auth).toBe(original);
      expect(expire).not.toHaveBeenCalled(); expect(remove).not.toHaveBeenCalled();
      expect(navigateRoot).not.toHaveBeenCalled();
    });

    it.each(['region', 'authority'] as const)('does not persist or replay a late refresh response after %s changes', async kind => {
      const original = dataService.auth, replace = vi.spyOn(dataService, 'replaceAuthData');
      const remove = vi.spyOn(dataService, 'removeAuthData'), expire = vi.spyOn(dataService.authDataExpire, 'next');
      let received: unknown;
      http.get(API.AUTH.ME).subscribe({ error: error => received = error });
      httpTesting.expectOne(API.AUTH.ME).flush({}, { status: 401, statusText: 'Unauthorized' });
      const refresh = httpTesting.expectOne(API.AUTH.REFRESH);
      expect(refresh.request.headers.get('x-region')).toBe('China');
      drift(kind);
      refresh.flush({ data: { access_token: 'late-access', refresh_token: 'late-refresh' } });
      await vi.waitFor(() => expect(received).toMatchObject({ code: 'AUTH_SESSION_CHANGED' }));
      expect(replace).not.toHaveBeenCalled(); expect(dataService.auth).toBe(original);
      expect(remove).not.toHaveBeenCalled(); expect(expire).not.toHaveBeenCalled();
      expect(navigateRoot).not.toHaveBeenCalled(); httpTesting.expectNone(() => true);
      if (environment.production) expect(diagnostics()).toEqual([]);
      else expect(diagnostics().find(row => row.event === 'refresh-rejected')).toMatchObject({ httpStatus: null, code: 'AUTH_SESSION_CHANGED' });
    });

    it('rechecks scope at deferred request dispatch', () => {
      const interceptor = TestBed.inject(HTTP_INTERCEPTORS).find(value => value instanceof ServerInterceptor)!;
      const handle = vi.fn(() => NEVER);
      const pending = interceptor.intercept(new HttpRequest('GET', API.AUTH.ME), { handle });
      drift('region');
      let received: unknown;
      pending.subscribe({ error: error => received = error });
      expect(received).toMatchObject({ code: 'AUTH_SESSION_CHANGED' });
      expect(handle).not.toHaveBeenCalled();
    });

    it('rechecks scope immediately before the fresh refresh dispatch', () => {
      enableTestConsole();
      vi.spyOn(console, 'info').mockImplementation(line => {
        if (String(line).includes('"event":"refresh-start"')) drift('region');
      });
      let received: unknown;
      http.get(API.AUTH.ME).subscribe({ error: error => received = error });
      httpTesting.expectOne(API.AUTH.ME).flush({}, { status: 401, statusText: 'Unauthorized' });
      expect(received).toMatchObject({ code: 'AUTH_SESSION_CHANGED' });
      httpTesting.expectNone(() => true);
      expect(dataService.auth?.accessToken).toBe('old-access');
      expect(navigateRoot).not.toHaveBeenCalled();
    });

    it('does not replay if scope changes after token persistence resolves', async () => {
      const replace = dataService.replaceAuthData.bind(dataService);
      vi.spyOn(dataService, 'replaceAuthData').mockImplementationOnce(async (expected, tokens) => {
        const accepted = await replace(expected, tokens);
        drift('region');
        return accepted;
      });
      let received: unknown;
      http.get(API.AUTH.ME).subscribe({ error: error => received = error });
      httpTesting.expectOne(API.AUTH.ME).flush({}, { status: 401, statusText: 'Unauthorized' });
      httpTesting.expectOne(API.AUTH.REFRESH).flush({ data: { access_token: 'rotated', refresh_token: 'rotated-r' } });
      await vi.waitFor(() => expect(received).toMatchObject({ code: 'AUTH_SESSION_CHANGED' }));
      httpTesting.expectNone(() => true);
      expect(getAuthSessionBinding(dataService.auth!)!.scope.region).toBe('China');
      expect(navigateRoot).not.toHaveBeenCalled();
    });

    it('does not expire the session when an inflight replay 401 arrives after a region flip', async () => {
      const record = vi.spyOn(authDiagnostics, 'record');
      const remove = vi.spyOn(dataService, 'removeAuthData');
      let received: unknown;
      http.get(API.AUTH.ME).subscribe({ error: error => received = error });
      httpTesting.expectOne(API.AUTH.ME).flush({}, { status: 401, statusText: 'Unauthorized' });
      httpTesting.expectOne(API.AUTH.REFRESH).flush({ data: { access_token: 'rotated', refresh_token: 'rotated-r' } });
      await vi.waitFor(() => expect(record).toHaveBeenCalledWith('refresh-success', null, 'NONE'));
      if (environment.production) expect(diagnostics()).toEqual([]);
      else expect(diagnostics().some(row => row.event === 'refresh-success')).toBe(true);
      const replay = httpTesting.expectOne(API.AUTH.ME);
      drift('region');
      replay.flush({}, { status: 401, statusText: 'Unauthorized' });
      expect(received).toMatchObject({ code: 'AUTH_SESSION_CHANGED' });
      expect(remove).not.toHaveBeenCalled(); expect(navigateRoot).not.toHaveBeenCalled();
      expect(dataService.auth?.accessToken).toBe('rotated');
      httpTesting.expectNone(() => true);
    });

    it('does not mistake identical token strings in a new realm for the old request session', () => {
      let received: unknown;
      http.get(API.AUTH.ME).subscribe({ error: error => received = error });
      const request = httpTesting.expectOne(API.AUTH.ME), old = dataService.auth;
      drift('region');
      dataService.auth = { accessToken: old!.accessToken, refreshToken: old!.refreshToken, tokenType: 'bearer' };
      const replacement = dataService.auth;
      request.flush({}, { status: 401, statusText: 'Unauthorized' });
      expect(received).toMatchObject({ code: 'AUTH_SESSION_CHANGED' });
      expect(dataService.auth).toBe(replacement);
      expect(getAuthSessionBinding(replacement!)!.scope.region).toBe('Global');
      httpTesting.expectNone(() => true); expect(navigateRoot).not.toHaveBeenCalled();
    });

    it('does not refresh a newer same-realm session with identical token strings', () => {
      let received: unknown;
      http.get(API.AUTH.ME).subscribe({ error: error => received = error });
      const request = httpTesting.expectOne(API.AUTH.ME), original = dataService.auth;
      dataService.auth = { accessToken: original!.accessToken, refreshToken: original!.refreshToken, tokenType: 'bearer' };
      const replacement = dataService.auth;
      request.flush({}, { status: 401, statusText: 'Unauthorized' });
      expect(received).toMatchObject({ code: 'AUTH_SESSION_CHANGED' });
      expect(dataService.auth).toBe(replacement);
      httpTesting.expectNone(() => true); expect(navigateRoot).not.toHaveBeenCalled();
    });

    it('rechecks the logout fence after synchronous expiry subscribers change scope', async () => {
      const remove = vi.spyOn(dataService, 'removeAuthData');
      const subscription = dataService.authDataExpire.subscribe(() => {
        drift('region');
        dataService.auth = { accessToken: 'global-access', refreshToken: 'global-refresh', tokenType: 'bearer' };
      });
      try {
        let received: unknown;
        http.get(API.AUTH.ME).subscribe({ error: error => received = error });
        httpTesting.expectOne(API.AUTH.ME).flush({}, { status: 401, statusText: 'Unauthorized' });
        httpTesting.expectOne(API.AUTH.REFRESH).flush({}, { status: 403, statusText: 'Forbidden' });
        await vi.waitFor(() => expect(received).toMatchObject({ code: 'AUTH_SESSION_CHANGED' }));
        expect(dataService.auth?.accessToken).toBe('global-access');
        expect(remove).not.toHaveBeenCalled(); expect(navigateRoot).not.toHaveBeenCalled();
      } finally { subscription.unsubscribe(); }
    });

    it('fails closed for an unbound credential-bearing test double rather than rebinding it', () => {
      const unbound = { accessToken: 'unbound-access', refreshToken: 'unbound-refresh', tokenType: 'bearer' };
      vi.spyOn(dataService, 'auth', 'get').mockReturnValue(unbound);
      let received: unknown;
      http.get(API.AUTH.ME).subscribe({ error: error => received = error });
      expect(received).toMatchObject({ code: 'AUTH_SESSION_CHANGED' });
      expect(getAuthSessionBinding(unbound)).toBeUndefined(); httpTesting.expectNone(() => true);
    });

    it('honors the binding validity callback even while authority and region are unchanged', () => {
      const auth = dataService.auth!, scope = getAuthSessionBinding(auth)!.scope;
      bindAuthSessionScope(auth, scope, () => false);
      let received: unknown;
      http.get(API.AUTH.ME).subscribe({ error: error => received = error });
      expect(received).toMatchObject({ code: 'AUTH_SESSION_CHANGED' }); httpTesting.expectNone(() => true);
    });

    it.each(['China', 'Global'])('preserves explicit console-view requested region %s without account credentials', region => {
      const url = API.CONSOLE_VIEW_SESSIONS + '/session';
      const authorization = 'ConsoleView ' + 'a'.repeat(43);
      http.get(url, { headers: { 'x-region': region, Authorization: authorization } }).subscribe();
      const request = httpTesting.expectOne(url);
      expect(request.request.headers.get('x-region')).toBe(region);
      expect(request.request.headers.get('Authorization')).toBe(authorization);
      request.flush({ ok: true });
    });

    it('preserves signed-out requests with no account credentials or refresh attempt', () => {
      dataService.auth = null;
      let received: unknown;
      http.get(API.AUTH.ME).subscribe({ error: error => received = error });
      const request = httpTesting.expectOne(API.AUTH.ME);
      expect(request.request.headers.has('Authorization')).toBe(false);
      request.flush({}, { status: 401, statusText: 'Unauthorized' });
      expect(received).toMatchObject({ code: 'HTTP_401' }); httpTesting.expectNone(API.AUTH.REFRESH);
    });

    it('does not forward a caller-supplied Bearer without a bound account session', () => {
      dataService.auth = null;
      drift('region');
      let received: unknown;
      http.get(API.AUTH.ME, { headers: { Authorization: 'Bearer stale-access' } })
        .subscribe({ error: error => received = error });
      expect(received).toMatchObject({ code: 'AUTH_SESSION_CHANGED' });
      httpTesting.expectNone(() => true);
      expect(dataService.auth).toBeNull(); expect(navigateRoot).not.toHaveBeenCalled();
    });
  });

  it.each([401, 403, 503])('diagnoses refresh HTTP %s and the actual logout decision without payloads', async status => {
    enableTestConsole();
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const expire = vi.spyOn(dataService.authDataExpire, 'next');
    let received: unknown;
    const url = API.DEVICE_V2.STATE_HISTORY('private-device') + '?email=private-email&token=private-query';
    http.post(url, { deviceId: 'private-body-id', email: 'private-email', credential: 'private-credential' },
      { headers: { 'X-Request-ID': 'private-request-id' } }).subscribe({ error: error => received = error });
    httpTesting.expectOne(url).flush({ errorCode: 'private-code', message: 'private-body', stack: 'private-stack' },
      { status: 401, statusText: 'private-status', headers: { 'X-Request-ID': 'private-response-id' } });
    httpTesting.expectOne(API.AUTH.REFRESH).flush({ errorCode: 'AUTH_REFRESH_TOKEN_EXPIRED', message: 'private-response' },
      { status, statusText: 'Refresh failed' });
    await vi.waitFor(() => expect(received).toBeInstanceOf(GatewayHttpError));
    expect(diagnostics().map(row => row.event)).toEqual([
      'request-error', 'refresh-start', 'refresh-rejected', status === 503 ? 'session-retained' : 'logout-triggered',
    ]);
    expect(dataService.takeSessionExpiryNotice()).toBe(status !== 503);
    expect(dataService.takeSessionExpiryNotice()).toBe(false);
    expect(diagnostics()[0]).toMatchObject({ httpStatus: 401, code: 'HTTP_401', logoutTriggered: false });
    expect(diagnostics()[2]).toMatchObject({ httpStatus: status, code: 'AUTH_REFRESH_TOKEN_EXPIRED', logoutTriggered: false });
    expect(diagnostics().at(-1)).toMatchObject({ httpStatus: status === 503 ? status : null, logoutTriggered: status !== 503 });
    expect(expire).toHaveBeenCalledTimes(status === 503 ? 0 : 1);
    expect(navigateRoot).toHaveBeenCalledTimes(status === 503 ? 0 : 1);
    expect(!!dataService.auth).toBe(status === 503);
    httpTesting.expectNone(url); httpTesting.expectNone(API.AUTH.REFRESH);
    expect(JSON.stringify(diagnostics())).not.toMatch(/private|old-access|old-refresh|https?:|Bearer|\/api\//);
    expect(info.mock.calls.map(([line]) => line).join('\n')).not.toMatch(/private|old-access|old-refresh/);
  });

  it.each([403, 503])('records original HTTP %s without refreshing or logging out', status => {
    enableTestConsole();
    http.get(API.AUTH.ME).subscribe({ error: () => undefined });
    httpTesting.expectOne(API.AUTH.ME).flush({}, { status, statusText: 'Rejected' });
    expect(diagnostics().map(row => row.event)).toEqual(['request-error', 'session-retained']);
    expect(diagnostics()[0]).toMatchObject({ httpStatus: status, code: 'HTTP_' + status });
    expect(navigateRoot).not.toHaveBeenCalled();
    httpTesting.expectNone(API.AUTH.REFRESH);
  });

  it('records one coalesced refresh success and still fails closed on a replay 401', async () => {
    enableTestConsole();
    let firstError: unknown;
    http.get(API.AUTH.ME).subscribe({ error: error => firstError = error });
    http.get(API.AUTH.ME).subscribe();
    for (const request of httpTesting.match(API.AUTH.ME)) request.flush({}, { status: 401, statusText: 'Unauthorized' });
    httpTesting.expectOne(API.AUTH.REFRESH).flush({ data: { access_token: 'private-new-access', refresh_token: 'private-new-refresh' } });
    await vi.waitFor(() => expect(diagnostics().some(row => row.event === 'refresh-success')).toBe(true));
    const replays = httpTesting.match(API.AUTH.ME);
    expect(replays).toHaveLength(2);
    replays[1].flush({ ok: true });
    replays[0].flush({}, { status: 401, statusText: 'Unauthorized' });
    await vi.waitFor(() => expect(firstError).toBeInstanceOf(GatewayHttpError));
    expect(diagnostics().filter(row => row.event === 'refresh-start')).toHaveLength(1);
    expect(diagnostics().filter(row => row.event === 'refresh-success')).toHaveLength(1);
    expect(diagnostics().slice(-2).map(row => row.event)).toEqual(['replay-error', 'logout-triggered']);
    expect(dataService.auth).toBeNull();
    expect(navigateRoot).toHaveBeenCalledWith('/login');
    httpTesting.expectNone(API.AUTH.REFRESH); httpTesting.expectNone(API.AUTH.ME);
    expect(JSON.stringify(diagnostics())).not.toMatch(/private|old-access|old-refresh/);
  });

  it('does not collect or emit auth diagnostics in production while preserving rejection', () => {
    const production = environment.production;
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    environment.production = true;
    try {
      let received: unknown;
      http.get(API.AUTH.ME).subscribe({ error: error => received = error });
      httpTesting.expectOne(API.AUTH.ME).flush({}, { status: 403, statusText: 'Forbidden' });
      expect(received).toMatchObject({ httpStatus: 403 });
      expect(authDiagnostics.read().records).toEqual([]);
      expect(info.mock.calls.some(([line]) => String(line).startsWith('[BLINKER_AUTH_DIAGNOSTIC]'))).toBe(false);
      httpTesting.expectNone(API.AUTH.REFRESH);
    } finally { environment.production = production; }
    expect(diagnostics()).toEqual([]);
  });

  it('replaces arbitrary refresh error codes with OTHER without changing the caller error', async () => {
    enableTestConsole();
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    let received: unknown;
    http.get(API.AUTH.ME).subscribe({ error: error => received = error });
    httpTesting.expectOne(API.AUTH.ME).flush({}, { status: 401, statusText: 'Unauthorized' });
    httpTesting.expectOne(API.AUTH.REFRESH).flush({ errorCode: 'private-code', message: 'private-message', stack: 'private-stack' },
      { status: 403, statusText: 'Forbidden', headers: { 'X-Request-ID': 'private-header' } });
    await vi.waitFor(() => expect(received).toBeInstanceOf(GatewayHttpError));
    expect(received).toMatchObject({ code: 'private-code', httpStatus: 403 });
    expect(diagnostics().find(row => row.event === 'refresh-rejected')).toMatchObject({ code: 'OTHER', httpStatus: 403 });
    expect(JSON.stringify(diagnostics())).not.toContain('private');
    expect(JSON.stringify(info.mock.calls)).not.toContain('private');
    expect(navigateRoot).toHaveBeenCalledWith('/login');
  });

  it('does not let a throwing diagnostic console sink affect refresh and replay', async () => {
    enableTestConsole();
    vi.spyOn(console, 'info').mockImplementation(() => { throw Error('diagnostic sink failed'); });
    let received: unknown;
    http.get(API.AUTH.ME).subscribe(value => received = value);
    httpTesting.expectOne(API.AUTH.ME).flush({}, { status: 401, statusText: 'Unauthorized' });
    httpTesting.expectOne(API.AUTH.REFRESH).flush({ data: { access_token: 'new-access', refresh_token: 'new-refresh' } });
    await vi.waitFor(() => expect(diagnostics().some(row => row.event === 'refresh-success')).toBe(true));
    httpTesting.expectOne(API.AUTH.ME).flush({ ok: true });
    expect(received).toEqual({ ok: true });
    expect(navigateRoot).not.toHaveBeenCalled();
    httpTesting.expectNone(API.AUTH.REFRESH);
  });

  it.each([503, 401, 403])('production Web persistence survives only transient refresh failure, HTTP %s', async status => {
    const production = environment.production;
    environment.production = true;
    vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(false);
    try {
      await dataService.setAuthData({ accessToken: 'web-access', refreshToken: 'web-refresh', tokenType: 'bearer' });
      const saved = sessionStorage.getItem(WEB_AUTH_STORAGE_KEY);
      expect(saved).not.toBeNull();
      let received: unknown;
      http.get(API.AUTH.ME).subscribe({ error: error => received = error });
      httpTesting.expectOne(API.AUTH.ME).flush({}, { status: 401, statusText: 'Unauthorized' });
      httpTesting.expectOne(API.AUTH.REFRESH).flush({}, { status, statusText: 'Refresh failure' });
      await vi.waitFor(() => expect(received).toBeInstanceOf(GatewayHttpError));
      httpTesting.expectNone(API.AUTH.ME); httpTesting.expectNone(API.AUTH.REFRESH);
      expect(authDiagnostics.read().records).toEqual([]);
      const restarted = new DataService(); await restarted.init();
      if (status === 503) {
        expect(sessionStorage.getItem(WEB_AUTH_STORAGE_KEY)).toBe(saved);
        expect(restarted.auth?.refreshToken).toBe('web-refresh');
        expect(navigateRoot).not.toHaveBeenCalled();
      } else {
        expect(sessionStorage.getItem(WEB_AUTH_STORAGE_KEY)).toBeNull();
        expect(restarted.auth).toBeNull();
        expect(navigateRoot).toHaveBeenCalledWith('/login');
      }
    } finally { environment.production = production; sessionStorage.clear(); }
  });

  it('never leaks Gateway credentials or request ids to another origin', () => {
    http.get('https://example.com/public.json').subscribe();
    const request = httpTesting.expectOne('https://example.com/public.json');

    expect(request.request.headers.has('Authorization')).toBe(false);
    expect(request.request.headers.has('X-Request-ID')).toBe(false);
    expect(request.request.params.has('uuid')).toBe(false);
    expect(request.request.params.has('token')).toBe(false);
    request.flush({ ok: true });
  });

  it('adds Bearer and a bounded request id only to protected Gateway calls', () => {
    http.get(API.AUTH.ME).subscribe();
    const request = httpTesting.expectOne(API.AUTH.ME);

    expect(request.request.headers.get('Authorization')).toBe(
      'Bearer old-access',
    );
    const requestId = request.request.headers.get('X-Request-ID');
    expect(requestId).toBeTruthy();
    expect(requestId!.length).toBeLessThanOrEqual(128);
    request.flush({ status: 200, data: { id: 'user-1' } });
  });

  it('uses the same account Bearer and request-id chain for a ranged State history GET', () => {
    const url = API.DEVICE_V2.STATE_HISTORY('device_a') + '?from=1000&to=2000&limit=50&key=power&before=YWJj';
    http.get(url).subscribe(); const request = httpTesting.expectOne(url);
    expect(request.request.method).toBe('GET'); expect(request.request.body).toBeNull();
    expect(request.request.headers.get('Authorization')).toBe('Bearer old-access');
    expect(request.request.headers.get('X-Request-ID')).toBeTruthy();
    expect(request.request.params.has('uuid')).toBe(false); expect(request.request.params.has('token')).toBe(false);
    request.flush({ message: 1000, detail: { items: [] } });
  });

  it('preserves the account deletion confirmation with Bearer and JSON headers', () => {
    http.delete(API.ACCOUNT.ROOT, {
      body: { confirmation: '我确认要注销' },
    }).subscribe();
    const deleteRequest = httpTesting.expectOne(API.ACCOUNT.ROOT);
    expect(deleteRequest.request.method).toBe('DELETE');
    expect(deleteRequest.request.body).toEqual({ confirmation: '我确认要注销' });
    expect(deleteRequest.request.headers.get('Authorization')).toBe(
      'Bearer old-access',
    );
    expect(deleteRequest.request.headers.get('Content-Type')).toBe(
      'application/json',
    );
    deleteRequest.flush({ account: { status: 'deleted' } });
  });

  it.each(['seconds', 'date'])('dates the /me 503 wait at receipt despite wall-clock changes (%s)', kind => {
    const start = Date.parse('2026-01-01T00:00:00Z');
    const wall = vi.spyOn(Date, 'now').mockReturnValue(start);
    const steady = vi.spyOn(performance, 'now').mockReturnValue(100);
    let received: unknown;
    http.get(API.AUTH.ME).subscribe({ error: error => received = error });
    httpTesting.expectOne(API.AUTH.ME).flush({}, {
      status: 503, statusText: 'Unavailable',
      headers: { 'Retry-After': kind === 'seconds' ? '5' : new Date(start + 5000).toUTCString() },
    });
    expect(received).toBeInstanceOf(GatewayHttpError);
    expect(received).not.toHaveProperty('headers');
    steady.mockReturnValue(2100);
    wall.mockReturnValue(start - 3600000);
    const retry = profileRetryWindow(received, dataService.sessionEpoch);
    expect(retry?.remainingMs?.()).toBe(3000);
    wall.mockReturnValue(start + 7000);
    expect(retry?.remainingMs?.()).toBe(0);
    wall.mockReturnValue(start - 3600000);
    expect(retry?.remainingMs?.()).toBe(0);
    httpTesting.expectNone(API.AUTH.ME);
  });

  it('retains elapsed /me wait across clock rollback without a usable monotonic source', () => {
    const start = Date.now();
    const wall = vi.spyOn(Date, 'now').mockReturnValue(start);
    vi.spyOn(performance, 'now').mockReturnValue(Number.NaN);
    let received: unknown;
    http.get(API.AUTH.ME).subscribe({ error: error => received = error });
    httpTesting.expectOne(API.AUTH.ME).flush({}, {
      status: 503, statusText: 'Unavailable', headers: { 'Retry-After': '5' },
    });
    const retry = profileRetryWindow(received, dataService.sessionEpoch);
    wall.mockReturnValue(start + 2000);
    expect(retry?.remainingMs?.()).toBe(3000);
    wall.mockReturnValue(start - 1000);
    expect(retry?.remainingMs?.()).toBe(3000);
    wall.mockReturnValue(start + 5000);
    expect(retry?.remainingMs?.()).toBe(0);
    wall.mockReturnValue(start);
    expect(retry?.remainingMs?.()).toBe(0);
  });

  it.each([{ values: ['invalid'] }, { values: ['-1'] }, { values: ['1.5'] }, { values: ['5', '30'] }])(
    'does not turn invalid or repeated /me Retry-After values into a retry ($values)', ({ values }) => {
      let received: unknown;
      http.get(API.AUTH.ME).subscribe({ error: error => received = error });
      httpTesting.expectOne(API.AUTH.ME).flush({}, {
        status: 503, statusText: 'Unavailable', headers: { 'Retry-After': values },
      });
      expect(profileRetryWindow(received, dataService.sessionEpoch)).toEqual({ epoch: dataService.sessionEpoch });
    });

  it('keeps a late /me wait bound to the prepared request even if normalized after account replacement', () => {
    const original = dataService.sessionEpoch;
    let received: unknown;
    http.get(API.AUTH.ME).subscribe({ error: error => received = error });
    const pending = httpTesting.expectOne(API.AUTH.ME);
    dataService.auth = { accessToken: 'new', refreshToken: 'new-r', tokenType: 'bearer' };
    expect(dataService.sessionEpoch).not.toBe(original);
    const headers = new HttpHeaders({ 'Retry-After': '5' });
    // The outer guard normally rejects a stale response before normalization.
    // Exercise the receipt independently with the same outgoing HttpRequest.
    const interceptor = TestBed.inject(HTTP_INTERCEPTORS).find(value => value instanceof ServerInterceptor)!;
    const late = interceptor['normalizeError'](new HttpErrorResponse({ status: 503, headers }), pending.request);
    expect(profileRetryWindow(late, dataService.sessionEpoch)?.epoch).toBe(original);
    pending.flush({}, { status: 503, statusText: 'Unavailable', headers });
    expect(received).toMatchObject({ httpStatus: 401, code: 'AUTH_SESSION_CHANGED' });
  });

  it('normalizes Retry-After without exposing response headers wholesale', () => {
    let received: unknown;
    http.post(API.AUTH.EMAIL_CODE, {}).subscribe({
      error: (error) => (received = error),
    });
    httpTesting.expectOne(API.AUTH.EMAIL_CODE).flush(
      {
        errorCode: 'RATE_LIMITED',
        errorMessage: 'upstream internal diagnostic',
      },
      {
        status: 429,
        statusText: 'Too Many Requests',
        headers: { 'Retry-After': '37' },
      },
    );

    expect(received).toBeInstanceOf(GatewayHttpError);
    expect(received).toMatchObject({
      code: 'RATE_LIMITED',
      retryAfterSeconds: 37,
    });
  });

  it.each(['AUTH_TOKEN_MISSING', 'AUTH_TOKEN_EXPIRED'])('does not replay deletion on 401 %s', async code => {
    const operation = firstValueFrom(http.delete(API.ACCOUNT.ROOT, {
      body: { confirmation: '我确认要注销' },
    }));
    httpTesting.expectOne(API.ACCOUNT.ROOT).flush({ errorCode: code }, {
      status: 401, statusText: 'Unauthorized',
    });
    httpTesting.expectNone(API.AUTH.REFRESH);
    httpTesting.expectNone(API.ACCOUNT.ROOT);
    await expect(operation).rejects.toMatchObject({ code });
    expect(dataService.auth?.accessToken).toBe('old-access');
    expect(navigateRoot).not.toHaveBeenCalled();
  });

  it('does not attach Bearer to public authentication calls', () => {
    http.post(API.AUTH.EMAIL_LOGIN, { email: 'person@example.com' }).subscribe();
    const request = httpTesting.expectOne(API.AUTH.EMAIL_LOGIN);

    expect(request.request.headers.has('Authorization')).toBe(false);
    expect(request.request.headers.get('Content-Type')).toBe('application/json');
    expect(request.request.headers.has('X-Request-ID')).toBe(true);
    request.flush({ status: 200, data: {} });
  });

  it('adds App auth only to Device V2 management endpoints', () => {
    const context = {
      logicalDeviceId: 'device/a b',
      credentialVersion: 1,
      locator: 'AQIDBAUGBwgJCgsMDQ4PEA',
    };
    const managementUrls = [
      API.DEVICE_V2.CREATE,
      API.DEVICE_V2.DETAIL(context.logicalDeviceId),
      API.DEVICE_V2.REVEAL(context.logicalDeviceId),
      API.DEVICE_V2.ROTATE(context.logicalDeviceId),
      API.DEVICE_V2.TASKS(context.logicalDeviceId),
      API.DEVICE_V2.PRESENCE_KEY(context.logicalDeviceId),
      API.DEVICE_V2.ALLOCATE_PRESENCE_KEY(context.logicalDeviceId),
      API.DEVICE_V2.ROTATE_PRESENCE_KEY(context.logicalDeviceId),
      API.DEVICE_V2.SYNC_PRESENCE_KEY(context.logicalDeviceId),
      API.DEVICE_V2.CONFIRM_PRESENCE_KEY(context.logicalDeviceId),
      API.DEVICE_V2.SHARES(context.logicalDeviceId),
      API.DEVICE_V2.SHARE_INVITATIONS(context.logicalDeviceId),
      API.DEVICE_V2.SHARE(context.logicalDeviceId, 'share-1'),
      API.DEVICE_V2.ACCEPT_SHARE,
      API.DEVICE_V2.RECEIVED_SHARES,
      API.DEVICE_V2.RECEIVED_SHARE(context.logicalDeviceId, 'share-1'),
    ];
    const deviceUrls = [
      API.BASE_URL + '/api/v2/device-auth/challenges',
      API.BASE_URL + '/api/v2/device-sessions',
    ];

    for (const url of managementUrls) {
      http.post(url, {}).subscribe();
      const request = httpTesting.expectOne(url);
      expect(request.request.headers.get('Authorization')).toBe(
        'Bearer old-access',
      );
      expect(request.request.headers.has('X-Request-ID')).toBe(true);
      request.flush({ status: 200, data: {} });
    }

    for (const url of deviceUrls) {
      http.post(url, new ArrayBuffer(0)).subscribe();
      const request = httpTesting.expectOne(url);
      expect(request.request.headers.has('Authorization')).toBe(false);
      expect(request.request.headers.has('X-Request-ID')).toBe(false);
      request.flush({});
    }
  });

  it('does not authenticate task lookalikes or foreign authorities', () => {
    for (const url of [
      'https://untrusted.example/api/v2/devices/device-1/tasks:execute',
      API.DEVICE_V2.TASKS('device-1') + '/extra',
      API.DEVICE_V2.TASKS('device-1') + '-other',
    ]) {
      http.post(url, {}).subscribe();
      const request = httpTesting.expectOne(url);
      expect(request.request.headers.has('Authorization')).toBe(false);
      expect(request.request.headers.has('X-Request-ID')).toBe(false);
      request.flush({});
    }
  });

  it('authenticates the actual automation list client, including pagination query', async () => {
    const api = new HttpAutomationApi(http);
    const pending = api.list(false, 'rule_1', new AbortController().signal);
    const request = httpTesting.expectOne(API.AUTOMATION.LIST + '?retired=false&after=rule_1');
    expect(request.request.headers.get('Authorization')).toBe('Bearer old-access');
    expect(request.request.headers.has('X-Request-ID')).toBe(true);
    request.flush({ status: 200, data: { rules: [], nextAfter: null } },
      { headers: { 'Cache-Control': 'private, no-store' } });
    expect(await pending).toEqual({ rules: [], nextAfter: null });
  });

  it('authenticates the owner share summary client on its exact Gateway route', async () => {
    const client = new DeviceV2SharingService(http);
    const pending = firstValueFrom(client.getOwnedSharedDeviceCount());
    const request = httpTesting.expectOne({ method: 'GET', url: API.DEVICE_V2.SHARE_SUMMARY });
    expect(request.request.headers.get('Authorization')).toBe('Bearer old-access');
    expect(request.request.headers.has('X-Request-ID')).toBe(true);
    request.flush({ status: 200, data: { ownedSharedDeviceCount: 1 } });
    await expect(pending).resolves.toBe(1);
  });

  it('does not authenticate automation lookalikes, foreign origins or unknown paths', () => {
    for (const url of [
      'https://untrusted.example/api/v2/automations?retired=false',
      API.AUTOMATION.LIST + '-other',
      API.AUTOMATION.LIST + '/rule_1/execute',
      API.AUTOMATION.LIST + '/rule_1/retire/extra',
      API.AUTOMATION.LIST + '/rule_1/../other',
    ]) {
      http.get(url).subscribe();
      const request = httpTesting.expectOne(url);
      expect(request.request.headers.has('Authorization')).toBe(false);
      expect(request.request.headers.has('X-Request-ID')).toBe(false);
      request.flush({});
    }
  });

  it('preserves automation rule id, CAS body and trace across one token refresh', async () => {
    const url = API.AUTOMATION.RULE('rule_1');
    const endpoint = { deviceId: 'source', key: 'power', fingerprint: 'ab'.repeat(32), valueType: 'boolean' };
    const body = { expectedRevision: 3, enabled: true, source: endpoint,
      target: { ...endpoint, deviceId: 'target', value: true } };
    http.put(url, body).subscribe();
    const initial = httpTesting.expectOne(url);
    expect(initial.request.headers.get('Authorization')).toBe('Bearer old-access');
    expect(initial.request.headers.get('Content-Type')).toBe('application/json');
    expect(initial.request.body).toEqual(body);
    const traceId = initial.request.headers.get('X-Request-ID');
    initial.flush({ errorCode: 'AUTH_TOKEN_EXPIRED' }, { status: 401, statusText: 'Unauthorized' });
    httpTesting.expectOne(API.AUTH.REFRESH).flush({ status: 200, data: {
      access_token: 'new-access', refresh_token: 'new-refresh', token_type: 'bearer',
    } });
    await vi.waitFor(() => {
      const replay = httpTesting.expectOne(url);
      expect(replay.request.headers.get('Authorization')).toBe('Bearer new-access');
      expect(replay.request.headers.get('X-Request-ID')).toBe(traceId);
      expect(replay.request.body).toEqual(body);
      replay.flush({ status: 200, data: {} });
    });
    for (const [method, suffix, data] of [['GET', '', undefined], ['POST', '/retire', { expectedRevision: 4 }]] as const) {
      http.request(method, url + suffix, { body: data }).subscribe();
      const request = httpTesting.expectOne(url + suffix);
      expect(request.request.headers.get('Authorization')).toBe('Bearer new-access');
      expect(request.request.body).toEqual(data ?? null);
      request.flush({ status: 200, data: {} });
    }
  });

  it('preserves the complete task intent and original id across token refresh', async () => {
    const url = API.DEVICE_V2.TASKS('device-1');
    const body = { contract: 'device-tasks/1', requestId: 'AQEBAQEBAQEBAQEBAQEBAQ',
      operation: 'start', expectedRevision: 3, taskId: 1 };
    let response: unknown;
    http.post(url, body).subscribe(value => response = value);
    const initial = httpTesting.expectOne(url);
    expect(initial.request.headers.get('Authorization')).toBe('Bearer old-access');
    expect(initial.request.headers.get('Content-Type')).toBe('application/json');
    expect(initial.request.body).toEqual(body);
    const traceId = initial.request.headers.get('X-Request-ID');
    initial.flush({ errorCode: 'AUTH_TOKEN_EXPIRED' }, { status: 401, statusText: 'Unauthorized' });
    httpTesting.expectOne(API.AUTH.REFRESH).flush({ status: 200, data: {
      access_token: 'new-access', refresh_token: 'new-refresh', token_type: 'bearer',
    } });
    await vi.waitFor(() => {
      const replay = httpTesting.expectOne(url);
      expect(replay.request.headers.get('Authorization')).toBe('Bearer new-access');
      expect(replay.request.headers.get('X-Request-ID')).toBe(traceId);
      expect(replay.request.body).toEqual(body);
      replay.flush({ status: 200, data: { verified: true } });
    });
    expect(response).toEqual({ status: 200, data: { verified: true } });
  });

  it('authenticates LAN context and grant only at the configured account authority', () => {
    const id = 'device/a b';
    const url = API.DEVICE_V2.LOCAL_ACCESS(id);
    expect(url).toContain('/devices/device%2Fa%20b/local-access');
    for (const method of ['GET', 'POST']) {
      http.request(method, url).subscribe();
      const request = httpTesting.expectOne(url);
      expect(request.request.headers.get('Authorization')).toBe('Bearer old-access');
      expect(request.request.headers.has('X-Request-ID')).toBe(true);
      request.flush({ status: 200, data: {} });
    }
    // Discovery targets and lookalike hosts must never receive the account token.
    for (const foreign of ['http://192.0.2.10:8920/bbp2',
      'https://untrusted.example/api/v2/devices/device-1/local-access']) {
      http.get(foreign).subscribe();
      const request = httpTesting.expectOne(foreign);
      expect(request.request.headers.has('Authorization')).toBe(false);
      expect(request.request.headers.has('X-Request-ID')).toBe(false);
      request.flush({});
    }
  });

  it('preserves V2 create body and idempotency key across one 401 replay', async () => {
    const body = { name: 'Kitchen sensor', deviceType: 'diy' };
    let response: unknown;
    http.post(
      API.DEVICE_V2.CREATE,
      body,
      { headers: { 'Idempotency-Key': 'v2-create-operation-1' } },
    ).subscribe((value) => (response = value));

    const initial = httpTesting.expectOne(API.DEVICE_V2.CREATE);
    expect(initial.request.body).toEqual(body);
    expect(initial.request.headers.get('Idempotency-Key')).toBe(
      'v2-create-operation-1',
    );
    initial.flush(
      { errorCode: 'AUTH_TOKEN_EXPIRED' },
      { status: 401, statusText: 'Unauthorized' },
    );

    httpTesting.expectOne(API.AUTH.REFRESH).flush({
      status: 200,
      data: {
        access_token: 'new-access',
        refresh_token: 'new-refresh',
        token_type: 'bearer',
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    const replay = httpTesting.expectOne(API.DEVICE_V2.CREATE);
    expect(replay.request.body).toEqual(body);
    expect(replay.request.headers.get('Idempotency-Key')).toBe(
      'v2-create-operation-1',
    );
    expect(replay.request.headers.get('Authorization')).toBe(
      'Bearer new-access',
    );
    replay.flush({ status: 201, data: { replayed: false } });

    expect(response).toEqual({ status: 201, data: { replayed: false } });
  });

  it('does not refresh or retry a blocked V2 reveal', () => {
    let received: unknown;
    const url = API.DEVICE_V2.REVEAL('device-1');
    http.post(url, {}).subscribe({ error: (error) => (received = error) });
    httpTesting.expectOne(url).flush(
      {
        status: 503,
        errorCode: 'DEVICE_KEY_STEP_UP_UNAVAILABLE',
        errorMessage: 'Verified step-up is unavailable.',
      },
      { status: 503, statusText: 'Service Unavailable' },
    );

    expect(received).toBeInstanceOf(GatewayHttpError);
    expect(received).toMatchObject({
      httpStatus: 503,
      code: 'DEVICE_KEY_STEP_UP_UNAVAILABLE',
    });
    httpTesting.expectNone(API.AUTH.REFRESH);
  });

  it.each([
    API.DEVICE_V2.REVEAL('device-1'),
    API.DEVICE_V2.ROTATE('device-1'),
    API.DEVICE_V2.ENABLE_CLOUD,
  ])('preserves a recent-auth rejection on %s without token refresh, logout or replay', url => {
    let received: unknown;
    const original = { ...dataService.auth };
    http.post(url, {}).subscribe({ error: error => received = error });
    httpTesting.expectOne(url).flush({
      errorCode: 'DEVICE_KEY_RECENT_AUTH_REQUIRED', errorMessage: 'Recent authentication required',
    }, { status: 403, statusText: 'Forbidden', headers: { 'X-Request-ID': 'fixture-recent-auth' } });
    expect(received).toBeInstanceOf(GatewayHttpError);
    expect(received).toMatchObject({ httpStatus: 403, code: 'DEVICE_KEY_RECENT_AUTH_REQUIRED', requestId: 'fixture-recent-auth' });
    expect(dataService.auth).toEqual(original);
    expect(navigateRoot).not.toHaveBeenCalled();
    httpTesting.expectNone(API.AUTH.REFRESH);
    httpTesting.expectNone(url);
  });

  it('preserves multipart feedback uploads and lets the browser set the boundary', () => {
    const formData = new FormData();
    formData.append('file', new Blob(['image'], { type: 'image/png' }));

    http.post(API.FEEDBACK.UPLOAD_IMAGE, formData).subscribe();
    const request = httpTesting.expectOne(API.FEEDBACK.UPLOAD_IMAGE);

    expect(request.request.body).toBe(formData);
    expect(request.request.headers.has('Content-Type')).toBe(false);
    request.flush({ status: 200, data: { url: 'https://example.com/image.png' } });
  });

  it('normalizes errors and never refreshes a 403', () => {
    let received: unknown;
    http.get(API.DEVICE_V2.LIST).subscribe({ error: (error) => (received = error) });
    const request = httpTesting.expectOne(API.DEVICE_V2.LIST);
    request.flush(
      {
        errorCode: 'DEVICE_ENTITLEMENT_INVALID',
        errorMessage: 'Device entitlement is invalid.',
        data: { entitlement: 'iot.devices' },
      },
      {
        status: 403,
        statusText: 'Forbidden',
        headers: { 'X-Request-ID': 'request-403' },
      },
    );

    expect(received).toBeInstanceOf(GatewayHttpError);
    expect(received).toMatchObject({
      httpStatus: 403,
      code: 'DEVICE_ENTITLEMENT_INVALID',
      requestId: 'request-403',
      data: { entitlement: 'iot.devices' },
    });
    httpTesting.expectNone(API.AUTH.REFRESH);
  });

  it.each([
    [403, 'DEVICE_V2_BLE_ENROLLMENT_OWNER_INACTIVE'],
    [410, 'DEVICE_V2_BLE_ENROLLMENT_DEVICE_RETIRED'],
    [409, 'DEVICE_V2_BLE_RESET_REQUIRED'],
  ] as const)('preserves BLE enrollment denial %s without refreshing or replaying', (status, code) => {
    const url = API.DEVICE_V2.BLE_ENROLLMENT_COMMIT('retirement-fixture');
    let received: unknown;
    http.post(url, { method2Confirmed: true }).subscribe({ error: error => received = error });
    httpTesting.expectOne(url).flush({ errorCode: code, errorMessage: 'Enrollment unavailable', data: null },
      { status, statusText: 'Enrollment denied' });
    expect(received).toBeInstanceOf(GatewayHttpError);
    expect(received).toMatchObject({ httpStatus: status, code });
    httpTesting.expectNone(url);
    httpTesting.expectNone(API.AUTH.REFRESH);
  });

  it('preserves structured AI errors when the streaming transport requests text', () => {
    let received: unknown;
    http.post(API.INTERFACE_GENERATE, {}, { responseType: 'text' }).subscribe({ error: error => received = error });
    const request = httpTesting.expectOne(API.INTERFACE_GENERATE);
    expect(request.request.headers.get('Authorization')).toBe('Bearer old-access');
    request.flush(JSON.stringify({ errorCode: 'INTERFACE_AI_UNAVAILABLE', errorMessage: 'not configured' }), { status: 503, statusText: 'Service Unavailable' });
    expect(received).toMatchObject({ code: 'INTERFACE_AI_UNAVAILABLE', httpStatus: 503 });
  });

  it('allows AI generation to exceed 30 seconds but keeps a bounded timeout', async () => {
    vi.useFakeTimers();
    try {
      let received: unknown;
      http.post(API.INTERFACE_GENERATE, {}).subscribe({ error: error => received = error });
      const request = httpTesting.expectOne(API.INTERFACE_GENERATE);
      await vi.advanceTimersByTimeAsync(45_001);
      expect(request.cancelled).toBe(false); expect(received).toBeUndefined();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(request.cancelled).toBe(true); expect(received).toMatchObject({ code: 'GATEWAY_TIMEOUT' });
    } finally { vi.useRealTimers(); }
  });

  it('times out a pending Gateway request with a normalized error', async () => {
    vi.useFakeTimers();
    try {
      let received: unknown;
      http.get(API.AUTH.ME).subscribe({
        error: (error) => (received = error),
      });
      const request = httpTesting.expectOne(API.AUTH.ME);

      await vi.advanceTimersByTimeAsync(30_001);

      expect(request.cancelled).toBe(true);
      expect(received).toBeInstanceOf(GatewayHttpError);
      expect(received).toMatchObject({
        httpStatus: 0,
        code: 'GATEWAY_TIMEOUT',
      });
      httpTesting.expectNone(API.AUTH.REFRESH);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the timeout active after the backend emits Sent', async () => {
    vi.useFakeTimers();
    try {
      let received: unknown;
      const handler = {
        handle: vi.fn(() =>
          concat(
            of({ type: HttpEventType.Sent }),
            NEVER,
          ),
        ),
      } as HttpHandler;
      const interceptor = (TestBed.inject(HTTP_INTERCEPTORS) as unknown[])
        .find((value) => value instanceof ServerInterceptor) as
        | ServerInterceptor
        | undefined;

      interceptor!
        .intercept(new HttpRequest('GET', API.AUTH.ME), handler)
        .subscribe({ error: (error) => (received = error) });
      await vi.advanceTimersByTimeAsync(30_001);

      expect(handler.handle).toHaveBeenCalledOnce();
      expect(received).toMatchObject({
        httpStatus: 0,
        code: 'GATEWAY_TIMEOUT',
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('times out a pending refresh without discarding the session or replaying the request', async () => {
    vi.useFakeTimers();
    try {
      let received: unknown;
      http.get(API.AUTH.ME).subscribe({
        error: (error) => (received = error),
      });
      httpTesting.expectOne(API.AUTH.ME).flush(
        { errorCode: 'AUTH_TOKEN_EXPIRED' },
        { status: 401, statusText: 'Unauthorized' },
      );
      const refresh = httpTesting.expectOne(API.AUTH.REFRESH);

      await vi.advanceTimersByTimeAsync(30_001);

      expect(refresh.cancelled).toBe(true);
      expect(received).toBeInstanceOf(GatewayHttpError);
      expect(received).toMatchObject({
        httpStatus: 0,
        code: 'GATEWAY_TIMEOUT',
      });
      expect(dataService.auth?.accessToken).toBe('old-access');
      expect(dataService.auth?.refreshToken).toBe('old-refresh');
      expect(navigateRoot).not.toHaveBeenCalled();
      httpTesting.expectNone(API.AUTH.ME);
      httpTesting.expectNone(API.AUTH.REFRESH);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([0, 408, 425, 429, 500, 502, 503, 504])(
    'preserves the current session on transient refresh HTTP %s without automatic replay', async status => {
      let received: unknown;
      const epoch = dataService.sessionEpoch;
      const expire = vi.spyOn(dataService.authDataExpire, 'next');
      const remove = vi.spyOn(dataService, 'removeAuthData');
      http.get(API.AUTH.ME).subscribe({ error: error => received = error });
      httpTesting.expectOne(API.AUTH.ME).flush({ errorCode: 'AUTH_TOKEN_EXPIRED' },
        { status: 401, statusText: 'Unauthorized' });
      const refresh = httpTesting.expectOne(API.AUTH.REFRESH);
      if (status === 0) refresh.error(new ProgressEvent('error'));
      else refresh.flush({ errorCode: 'AUTH_SERVICE_TEMPORARILY_UNAVAILABLE' },
        { status, statusText: 'Refresh temporarily unavailable' });
      await vi.waitFor(() => expect(received).toBeInstanceOf(GatewayHttpError));
      expect(received).toMatchObject({ httpStatus: status });
      expect(dataService.auth).toMatchObject({ accessToken: 'old-access', refreshToken: 'old-refresh' });
      expect(dataService.sessionEpoch).toBe(epoch);
      expect(expire).not.toHaveBeenCalled(); expect(remove).not.toHaveBeenCalled();
      expect(navigateRoot).not.toHaveBeenCalled();
      httpTesting.expectNone(API.AUTH.ME); httpTesting.expectNone(API.AUTH.REFRESH);
    },
  );

  it('coalesces a failed transient refresh and recovers on a later explicit request', async () => {
    const errors: unknown[] = [], values: unknown[] = [];
    http.get(API.AUTH.ME).subscribe({ error: error => errors.push(error) });
    http.get(API.DEVICE_V2.LIST).subscribe({ error: error => errors.push(error) });
    const first = httpTesting.expectOne(API.AUTH.ME), second = httpTesting.expectOne(API.DEVICE_V2.LIST);
    first.flush({}, { status: 401, statusText: 'Unauthorized' });
    second.flush({}, { status: 401, statusText: 'Unauthorized' });
    httpTesting.expectOne(API.AUTH.REFRESH).flush({ errorCode: 'AUTH_SERVICE_TEMPORARILY_UNAVAILABLE' },
      { status: 503, statusText: 'Service Unavailable' });
    await vi.waitFor(() => expect(errors).toHaveLength(2));
    expect(dataService.auth?.refreshToken).toBe('old-refresh');
    httpTesting.expectNone(API.AUTH.ME); httpTesting.expectNone(API.DEVICE_V2.LIST);
    httpTesting.expectNone(API.AUTH.REFRESH);

    http.get(API.AUTH.ME).subscribe(body => values.push(body));
    httpTesting.expectOne(API.AUTH.ME).flush({}, { status: 401, statusText: 'Unauthorized' });
    const refresh = httpTesting.expectOne(API.AUTH.REFRESH);
    expect(refresh.request.body).toEqual({ refresh_token: 'old-refresh' });
    refresh.flush({ status: 200, data: { access_token: 'new-access', refresh_token: 'new-refresh', token_type: 'bearer' } });
    await vi.waitFor(() => expect(dataService.auth?.accessToken).toBe('new-access'));
    await new Promise(resolve => setTimeout(resolve, 0));
    const replay = httpTesting.expectOne(API.AUTH.ME);
    expect(replay.request.headers.get('Authorization')).toBe('Bearer new-access');
    replay.flush({ ok: true });
    expect(values).toEqual([{ ok: true }]); expect(navigateRoot).not.toHaveBeenCalled();
    httpTesting.expectNone(API.AUTH.REFRESH);
  });

  it('times out a pending replay without refreshing or clearing the new session', async () => {
    vi.useFakeTimers();
    try {
      let received: unknown;
      http.get(API.AUTH.ME).subscribe({
        error: (error) => (received = error),
      });
      httpTesting.expectOne(API.AUTH.ME).flush(
        { errorCode: 'AUTH_TOKEN_EXPIRED' },
        { status: 401, statusText: 'Unauthorized' },
      );
      httpTesting.expectOne(API.AUTH.REFRESH).flush({
        status: 200,
        data: {
          access_token: 'new-access',
          refresh_token: 'new-refresh',
          token_type: 'bearer',
        },
      });
      await vi.advanceTimersByTimeAsync(0);
      const replay = httpTesting.expectOne(API.AUTH.ME);

      await vi.advanceTimersByTimeAsync(30_001);

      expect(replay.cancelled).toBe(true);
      expect(received).toBeInstanceOf(GatewayHttpError);
      expect(received).toMatchObject({
        httpStatus: 0,
        code: 'GATEWAY_TIMEOUT',
      });
      expect(dataService.auth?.accessToken).toBe('new-access');
      expect(navigateRoot).not.toHaveBeenCalled();
      httpTesting.expectNone(API.AUTH.REFRESH);
    } finally {
      vi.useRealTimers();
    }
  });

  it('allows feedback image uploads a longer bounded timeout', async () => {
    vi.useFakeTimers();
    try {
      let received: unknown;
      http.post(API.FEEDBACK.UPLOAD_IMAGE, new FormData()).subscribe({
        error: (error) => (received = error),
      });
      const upload = httpTesting.expectOne(API.FEEDBACK.UPLOAD_IMAGE);

      await vi.advanceTimersByTimeAsync(30_001);
      expect(upload.cancelled).toBe(false);
      expect(received).toBeUndefined();

      await vi.advanceTimersByTimeAsync(90_000);
      expect(upload.cancelled).toBe(true);
      expect(received).toMatchObject({
        httpStatus: 0,
        code: 'GATEWAY_TIMEOUT',
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('coalesces concurrent 401 responses into one refresh and replays once', async () => {
    const results: string[] = [];
    http.get<{ value: string }>(API.AUTH.ME).subscribe((body) => {
      results.push(body.value);
    });
    http.get<{ value: string }>(API.DEVICE_V2.LIST).subscribe((body) => {
      results.push(body.value);
    });

    httpTesting.expectOne(API.AUTH.ME).flush(
      { errorCode: 'AUTH_TOKEN_EXPIRED' },
      { status: 401, statusText: 'Unauthorized' },
    );
    httpTesting.expectOne(API.DEVICE_V2.LIST).flush(
      { errorCode: 'AUTH_TOKEN_EXPIRED' },
      { status: 401, statusText: 'Unauthorized' },
    );

    const refreshRequests = httpTesting.match(API.AUTH.REFRESH);
    expect(refreshRequests).toHaveLength(1);
    expect(refreshRequests[0].request.body).toEqual({
      refresh_token: 'old-refresh',
    });
    expect(refreshRequests[0].request.headers.has('Authorization')).toBe(false);
    refreshRequests[0].flush({
      status: 200,
      data: {
        access_token: 'new-access',
        refresh_token: 'new-refresh',
        token_type: 'bearer',
      },
    });

    await new Promise((resolve) => setTimeout(resolve, 0));
    const replayMe = httpTesting.expectOne(API.AUTH.ME);
    const replayDevices = httpTesting.expectOne(API.DEVICE_V2.LIST);
    expect(replayMe.request.headers.get('Authorization')).toBe('Bearer new-access');
    expect(replayDevices.request.headers.get('Authorization')).toBe(
      'Bearer new-access',
    );
    replayMe.flush({ value: 'me' });
    replayDevices.flush({ value: 'devices' });

    expect(results).toEqual(['me', 'devices']);
    expect(dataService.auth).toEqual(expect.objectContaining({
      accessToken: 'new-access',
      refreshToken: 'new-refresh',
      tokenType: 'bearer',
      token: 'new-access',
    }));
  });

  it('keeps late old-token 401s joined while refreshed tokens are being stored', async () => {
    let releaseStorage: () => void = () => undefined;
    const storage = new Promise<void>((resolve) => {
      releaseStorage = resolve;
    });
    const internals = dataService as unknown as { persistAuthData(auth: unknown): Promise<void> };
    const persist = internals.persistAuthData.bind(dataService);
    vi.spyOn(internals, 'persistAuthData').mockImplementationOnce(
      async (auth) => {
        await storage;
        await persist(auth);
      },
    );
    const results: string[] = [];
    http.get<{ value: string }>(API.AUTH.ME).subscribe((body) => {
      results.push(body.value);
    });
    http.get<{ value: string }>(API.DEVICE_V2.LIST).subscribe((body) => {
      results.push(body.value);
    });

    const first = httpTesting.expectOne(API.AUTH.ME);
    const late = httpTesting.expectOne(API.DEVICE_V2.LIST);
    first.flush(
      { errorCode: 'AUTH_TOKEN_EXPIRED' },
      { status: 401, statusText: 'Unauthorized' },
    );
    httpTesting.expectOne(API.AUTH.REFRESH).flush({
      status: 200,
      data: {
        access_token: 'new-access',
        refresh_token: 'new-refresh',
        token_type: 'bearer',
      },
    });
    late.flush(
      { errorCode: 'AUTH_TOKEN_EXPIRED' },
      { status: 401, statusText: 'Unauthorized' },
    );
    httpTesting.expectNone(API.AUTH.REFRESH);

    releaseStorage();
    await new Promise((resolve) => setTimeout(resolve, 0));
    const replayMe = httpTesting.expectOne(API.AUTH.ME);
    const replayDevices = httpTesting.expectOne(API.DEVICE_V2.LIST);
    replayMe.flush({ value: 'me' });
    replayDevices.flush({ value: 'devices' });

    expect(results).toEqual(['me', 'devices']);
  });

  it('replays a late stale-token 401 without refreshing the rotated token again', async () => {
    const results: string[] = [];
    http.get<{ value: string }>(API.AUTH.ME).subscribe((body) => {
      results.push(body.value);
    });
    http.get<{ value: string }>(API.DEVICE_V2.LIST).subscribe((body) => {
      results.push(body.value);
    });

    const first = httpTesting.expectOne(API.AUTH.ME);
    const late = httpTesting.expectOne(API.DEVICE_V2.LIST);
    first.flush(
      { errorCode: 'AUTH_TOKEN_EXPIRED' },
      { status: 401, statusText: 'Unauthorized' },
    );
    httpTesting.expectOne(API.AUTH.REFRESH).flush({
      status: 200,
      data: {
        access_token: 'new-access',
        refresh_token: 'new-refresh',
        token_type: 'bearer',
      },
    });

    await new Promise((resolve) => setTimeout(resolve, 0));
    const replayFirst = httpTesting.expectOne(API.AUTH.ME);
    expect(replayFirst.request.headers.get('Authorization')).toBe(
      'Bearer new-access',
    );
    replayFirst.flush({ value: 'me' });

    late.flush(
      { errorCode: 'AUTH_TOKEN_EXPIRED' },
      { status: 401, statusText: 'Unauthorized' },
    );
    httpTesting.expectNone(API.AUTH.REFRESH);
    const replayLate = httpTesting.expectOne(API.DEVICE_V2.LIST);
    expect(replayLate.request.headers.get('Authorization')).toBe(
      'Bearer new-access',
    );
    replayLate.flush({ value: 'devices' });

    expect(results).toEqual(['me', 'devices']);
  });

  it('waits for a second refresh before replaying a two-generation stale request', async () => {
    http.get(API.AUTH.ME).subscribe();
    http.get(API.DEVICE_V2.LIST).subscribe();
    const firstA = httpTesting.expectOne(API.AUTH.ME);
    const lateA = httpTesting.expectOne(API.DEVICE_V2.LIST);
    firstA.flush(
      { errorCode: 'AUTH_TOKEN_EXPIRED' },
      { status: 401, statusText: 'Unauthorized' },
    );
    httpTesting.expectOne(API.AUTH.REFRESH).flush({
      status: 200,
      data: {
        access_token: 'token-b',
        refresh_token: 'refresh-b',
        token_type: 'bearer',
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    httpTesting.expectOne(API.AUTH.ME).flush({ status: 200, data: {} });

    http.get(API.ACCOUNT.CONNECTION).subscribe();
    httpTesting.expectOne(API.ACCOUNT.CONNECTION).flush(
      { errorCode: 'AUTH_TOKEN_EXPIRED' },
      { status: 401, statusText: 'Unauthorized' },
    );
    const refreshToC = httpTesting.expectOne(API.AUTH.REFRESH);
    lateA.flush(
      { errorCode: 'AUTH_TOKEN_EXPIRED' },
      { status: 401, statusText: 'Unauthorized' },
    );
    httpTesting.expectNone(API.DEVICE_V2.LIST);

    refreshToC.flush({
      status: 200,
      data: {
        access_token: 'token-c',
        refresh_token: 'refresh-c',
        token_type: 'bearer',
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    const replayCurrent = httpTesting.expectOne(API.ACCOUNT.CONNECTION);
    const replayStale = httpTesting.expectOne(API.DEVICE_V2.LIST);
    expect(replayCurrent.request.headers.get('Authorization')).toBe(
      'Bearer token-c',
    );
    expect(replayStale.request.headers.get('Authorization')).toBe(
      'Bearer token-c',
    );
    replayCurrent.flush({ status: 200, data: {} });
    replayStale.flush({ devices: [] });

    expect(dataService.auth?.accessToken).toBe('token-c');
    expect(navigateRoot).not.toHaveBeenCalled();
  });

  it.each([
    { sameSession: true, httpStatus: 503, code: 'AUTH_SERVICE_TEMPORARILY_UNAVAILABLE' },
    { sameSession: false, httpStatus: 401, code: 'AUTH_SESSION_CHANGED' },
  ])('reports a joined refresh failure to a late GET only in its own session ($sameSession)', async ({
    sameSession, httpStatus, code,
  }) => {
    let lateError: unknown;
    let currentError: unknown;
    http.get(API.AUTH.ME).subscribe();
    http.get(API.DEVICE_V2.LIST).subscribe({ error: error => lateError = error });
    const first = httpTesting.expectOne(API.AUTH.ME);
    const late = httpTesting.expectOne(API.DEVICE_V2.LIST);
    const expired = { errorCode: 'AUTH_TOKEN_EXPIRED' };
    const unauthorized = { status: 401, statusText: 'Unauthorized' };
    first.flush(expired, unauthorized);
    httpTesting.expectOne(API.AUTH.REFRESH).flush({
      status: 200, data: { access_token: 'token-b', refresh_token: 'refresh-b', token_type: 'bearer' },
    });
    await new Promise(resolve => setTimeout(resolve, 0));
    httpTesting.expectOne(API.AUTH.ME).flush({ status: 200, data: {} });

    http.get(API.ACCOUNT.CONNECTION).subscribe({ error: error => currentError = error });
    httpTesting.expectOne(API.ACCOUNT.CONNECTION).flush(expired, unauthorized);
    const pending = httpTesting.expectOne(API.AUTH.REFRESH);
    expect(pending.request.body).toEqual({ refresh_token: 'refresh-b' });
    late.flush(expired, unauthorized);
    httpTesting.expectNone(API.AUTH.REFRESH);
    const joinedEpoch = dataService.sessionEpoch;
    if (!sameSession) dataService.auth = { ...dataService.auth! };
    expect(dataService.sessionEpoch === joinedEpoch).toBe(sameSession);
    const epoch = dataService.sessionEpoch;
    pending.flush({ errorCode: 'AUTH_SERVICE_TEMPORARILY_UNAVAILABLE' }, {
      status: 503, statusText: 'Service Unavailable',
    });

    // Both requests belong to the old epoch when a new session takes over.
    // Neither may leak a refresh error from that session to its replacement.
    expect(currentError).toMatchObject({ httpStatus, code });
    expect(lateError).toMatchObject({ httpStatus, code });
    expect(dataService.auth?.accessToken).toBe('token-b');
    expect(dataService.sessionEpoch).toBe(epoch);
    expect(navigateRoot).not.toHaveBeenCalled();
    httpTesting.expectNone(API.DEVICE_V2.LIST);
    httpTesting.expectNone(API.ACCOUNT.CONNECTION);
    httpTesting.expectNone(API.AUTH.REFRESH);
  });

  it('does not clear the session when an old replay fails during its token refresh', async () => {
    let staleError: unknown;
    http.get(API.AUTH.ME).subscribe();
    http.get(API.DEVICE_V2.LIST).subscribe({
      error: (error) => (staleError = error),
    });
    const firstA = httpTesting.expectOne(API.AUTH.ME);
    const lateA = httpTesting.expectOne(API.DEVICE_V2.LIST);
    firstA.flush(
      { errorCode: 'AUTH_TOKEN_EXPIRED' },
      { status: 401, statusText: 'Unauthorized' },
    );
    httpTesting.expectOne(API.AUTH.REFRESH).flush({
      status: 200,
      data: {
        access_token: 'token-b',
        refresh_token: 'refresh-b',
        token_type: 'bearer',
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    httpTesting.expectOne(API.AUTH.ME).flush({ status: 200, data: {} });

    lateA.flush(
      { errorCode: 'AUTH_TOKEN_EXPIRED' },
      { status: 401, statusText: 'Unauthorized' },
    );
    const replayStale = httpTesting.expectOne(API.DEVICE_V2.LIST);
    http.get(API.ACCOUNT.CONNECTION).subscribe();
    httpTesting.expectOne(API.ACCOUNT.CONNECTION).flush(
      { errorCode: 'AUTH_TOKEN_EXPIRED' },
      { status: 401, statusText: 'Unauthorized' },
    );
    const refreshToC = httpTesting.expectOne(API.AUTH.REFRESH);
    replayStale.flush(
      { errorCode: 'AUTH_TOKEN_EXPIRED' },
      { status: 401, statusText: 'Unauthorized' },
    );

    expect(staleError).toBeInstanceOf(GatewayHttpError);
    expect(dataService.auth?.accessToken).toBe('token-b');
    expect(navigateRoot).not.toHaveBeenCalled();

    refreshToC.flush({
      status: 200,
      data: {
        access_token: 'token-c',
        refresh_token: 'refresh-c',
        token_type: 'bearer',
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    httpTesting.expectOne(API.ACCOUNT.CONNECTION).flush({ status: 200, data: {} });

    expect(dataService.auth?.accessToken).toBe('token-c');
    expect(navigateRoot).not.toHaveBeenCalled();
  });

  it.each(['logout', 'replacement', 'replay-logout', 'replay-replacement'] as const)(
    'withholds a successful old profile response after %s', async change => {
      const next = vi.fn(), error = vi.fn();
      http.get(API.AUTH.ME).subscribe({ next, error });
      if (change.startsWith('replay-')) {
        httpTesting.expectOne(API.AUTH.ME).flush({ errorCode: 'AUTH_TOKEN_INVALID' },
          { status: 401, statusText: 'Unauthorized' });
        httpTesting.expectOne(API.AUTH.REFRESH).flush({
          status: 200, data: { access_token: 'rotated-access', refresh_token: 'rotated-refresh' },
        });
        await new Promise(resolve => setTimeout(resolve, 0));
      }
      const old = httpTesting.expectOne(API.AUTH.ME);
      if (change.endsWith('logout')) await dataService.removeAuthData();
      else await dataService.setAuthData({ accessToken: 'other-access', refreshToken: 'other-refresh', tokenType: 'Bearer' });
      const current = dataService.auth;
      old.flush({ status: 200, data: { id: 'old-profile' } });
      expect(next).not.toHaveBeenCalled();
      expect(error).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ code: 'AUTH_SESSION_CHANGED' }));
      expect(dataService.auth).toBe(current);
      expect(navigateRoot).not.toHaveBeenCalled();
      httpTesting.expectNone(API.AUTH.REFRESH);
    });

  it('isolates a reused HttpClient observable across sessions even if both token strings match', () => {
    const context = new HttpContext();
    const profile = http.get(API.AUTH.ME, { context });
    const stale = vi.fn(), current = vi.fn();
    profile.subscribe({ error: stale });
    const old = httpTesting.expectOne(API.AUTH.ME);
    dataService.auth = { ...dataService.auth! };
    profile.subscribe({ next: current });
    const fresh = httpTesting.expectOne(API.AUTH.ME);
    old.flush({ errorCode: 'AUTH_TOKEN_INVALID' }, { status: 401, statusText: 'Unauthorized' });
    fresh.flush({ status: 200, data: { id: 'current' } });
    expect(stale).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ code: 'AUTH_SESSION_CHANGED' }));
    expect(current).toHaveBeenCalledOnce();
    expect([...context.keys()]).toEqual([]);
    httpTesting.expectNone(API.AUTH.REFRESH);
    expect(navigateRoot).not.toHaveBeenCalled();
  });

  it.each([
    [502, 'AILY_INVALID_REFRESH_RESPONSE'], [502, 'AILY_INVALID_RESPONSE'],
    [502, 'AILY_UNAVAILABLE'], [504, 'AILY_TIMEOUT'],
  ] as const)('keeps the rotated login after a later subscription encounters Rust %i %s', async (status, code) => {
    const profile = http.get(API.AUTH.ME);
    const unauthorized = { status: 401, statusText: 'Unauthorized' };
    const first = firstValueFrom(profile);
    httpTesting.expectOne(API.AUTH.ME).flush({ errorCode: 'AUTH_TOKEN_INVALID' }, unauthorized);
    httpTesting.expectOne(API.AUTH.REFRESH).flush({
      status: 200, data: { access_token: 'rotated-access', refresh_token: 'rotated-refresh' },
    });
    await new Promise(resolve => setTimeout(resolve, 0));
    httpTesting.expectOne(API.AUTH.ME).flush({ status: 200, data: { id: 'current' } });
    await first;

    const error = vi.fn();
    profile.subscribe({ error });
    httpTesting.expectOne(API.AUTH.ME).flush({ errorCode: 'AUTH_TOKEN_INVALID' }, unauthorized);
    const refresh = httpTesting.expectOne(API.AUTH.REFRESH);
    expect(refresh.request.body).toEqual({ refresh_token: 'rotated-refresh' });
    refresh.flush({ errorCode: code }, { status, statusText: 'Gateway failure' });
    expect(error).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ httpStatus: status, code }));
    expect(dataService.auth?.accessToken).toBe('rotated-access');
    expect(dataService.isAuthCommitted).toBe(true);
    httpTesting.expectNone(API.AUTH.ME);
    expect(navigateRoot).not.toHaveBeenCalled();
  });

  it('accepts a pending profile response across a committed rotation in the same session', async () => {
    const result = firstValueFrom(http.get(API.AUTH.ME));
    const pending = httpTesting.expectOne(API.AUTH.ME);
    expect(await dataService.replaceAuthData(dataService.auth!, {
      accessToken: 'next-access', refreshToken: 'next-refresh', tokenType: 'Bearer',
    })).toBe(true);
    const profile = { status: 200, data: { id: 'same-account' } };
    pending.flush(profile);
    await expect(result).resolves.toEqual(profile);
    httpTesting.expectNone(API.AUTH.REFRESH);
  });

  it('never replays an old-session write against a newly signed-in account', async () => {
    let received: unknown;
    http.put(API.ACCOUNT.REGIONS, {}).subscribe({
      error: (error) => (received = error),
    });
    const oldWrite = httpTesting.expectOne(API.ACCOUNT.REGIONS);

    await dataService.setAuthData({
      accessToken: 'other-account-access',
      refreshToken: 'other-account-refresh',
      tokenType: 'bearer',
    });
    oldWrite.flush(
      { errorCode: 'AUTH_TOKEN_EXPIRED' },
      { status: 401, statusText: 'Unauthorized' },
    );

    expect(received).toBeInstanceOf(GatewayHttpError);
    httpTesting.expectNone(API.AUTH.REFRESH);
    httpTesting.expectNone(API.ACCOUNT.REGIONS);
    expect(dataService.auth?.accessToken).toBe('other-account-access');
    expect(navigateRoot).not.toHaveBeenCalled();
  });

  it('lets a new account refresh independently from an old refresh in flight', async () => {
    let oldError: unknown;
    let newError: unknown;
    let newValue: unknown;
    http.get(API.AUTH.ME).subscribe({ error: (error) => (oldError = error) });
    httpTesting.expectOne(API.AUTH.ME).flush(
      { errorCode: 'AUTH_TOKEN_EXPIRED' },
      { status: 401, statusText: 'Unauthorized' },
    );
    const oldRefresh = httpTesting.expectOne(API.AUTH.REFRESH);

    await dataService.setAuthData({
      accessToken: 'other-account-access',
      refreshToken: 'other-account-refresh',
      tokenType: 'bearer',
    });
    http.get(API.DEVICE_V2.LIST).subscribe({
      next: (value) => (newValue = value),
      error: (error) => (newError = error),
    });
    httpTesting.expectOne(API.DEVICE_V2.LIST).flush(
      { errorCode: 'AUTH_TOKEN_EXPIRED' },
      { status: 401, statusText: 'Unauthorized' },
    );
    const newRefresh = httpTesting.expectOne(API.AUTH.REFRESH);
    expect(newRefresh.request.body).toEqual({
      refresh_token: 'other-account-refresh',
    });
    newRefresh.flush({
      status: 200,
      data: {
        access_token: 'other-account-new-access',
        refresh_token: 'other-account-new-refresh',
        token_type: 'bearer',
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    const replayNew = httpTesting.expectOne(API.DEVICE_V2.LIST);
    expect(replayNew.request.headers.get('Authorization')).toBe(
      'Bearer other-account-new-access',
    );
    replayNew.flush({ value: 'new-account-devices' });

    oldRefresh.flush({
      status: 200,
      data: {
        access_token: 'discarded-access',
        refresh_token: 'discarded-refresh',
        token_type: 'bearer',
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(oldError).toBeInstanceOf(GatewayHttpError);
    expect(newError).toBeUndefined();
    if (environment.production) expect(diagnostics()).toEqual([]);
    else expect(diagnostics().find(row => row.event === 'refresh-rejected')).toMatchObject({
      httpStatus: null, code: 'AUTH_SESSION_CHANGED', logoutTriggered: false,
    });
    expect(diagnostics().some(row => row.logoutTriggered)).toBe(false);
    expect(newValue).toEqual({ value: 'new-account-devices' });
    expect(dataService.auth?.accessToken).toBe('other-account-new-access');
    expect(navigateRoot).not.toHaveBeenCalled();
  });

  it.each([404, 405, 413, 422, 429, 502])(
    'keeps the account but never replays the write when refresh fails with HTTP %s', async status => {
      const original = dataService.auth;
      let received: unknown;
      http.post(API.DEVICE_V2.LIST, { fixture: true }).subscribe({ error: error => received = error });
      httpTesting.expectOne(API.DEVICE_V2.LIST).flush({}, { status: 401, statusText: 'Unauthorized' });
      httpTesting.expectOne(API.AUTH.REFRESH).flush(
        { errorCode: 'REQUEST_FAILED' }, { status, statusText: 'Request failed' });
      await vi.waitFor(() => expect(received).toBeInstanceOf(GatewayHttpError));
      expect(received).toMatchObject({ httpStatus: status, code: 'REQUEST_FAILED' });
      expect(dataService.auth).toBe(original);
      expect(navigateRoot).not.toHaveBeenCalled();
      httpTesting.expectNone(API.DEVICE_V2.LIST);
      httpTesting.expectNone(API.AUTH.REFRESH);
    });

  it.each([401, 403])('clears the session when refresh credentials are rejected with HTTP %s', async status => {
    let received: unknown;
    http.get(API.AUTH.ME).subscribe({ error: (error) => (received = error) });
    httpTesting.expectOne(API.AUTH.ME).flush(
      { errorCode: 'AUTH_TOKEN_EXPIRED' },
      { status: 401, statusText: 'Unauthorized' },
    );
    httpTesting.expectOne(API.AUTH.REFRESH).flush(
      { errorCode: 'AUTH_REFRESH_TOKEN_EXPIRED' },
      { status, statusText: 'Credentials rejected' },
    );

    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(received).toBeInstanceOf(GatewayHttpError);
    expect(dataService.auth).toBeNull();
    expect(navigateRoot).toHaveBeenCalledWith('/login');
  });

  it('still fails closed when a refresh response has an incomplete token pair', async () => {
    let received: unknown;
    http.get(API.AUTH.ME).subscribe({ error: error => received = error });
    httpTesting.expectOne(API.AUTH.ME).flush({}, { status: 401, statusText: 'Unauthorized' });
    httpTesting.expectOne(API.AUTH.REFRESH).flush({ status: 200, data: { access_token: 'incomplete-access' } });
    await vi.waitFor(() => expect(received).toBeInstanceOf(GatewayHttpError));
    expect(received).toMatchObject({ httpStatus: 401, code: 'AUTH_TOKEN_PAIR_INCOMPLETE' });
    if (environment.production) expect(diagnostics()).toEqual([]);
    else expect(diagnostics().filter(row => row.event === 'refresh-rejected' || row.event === 'logout-triggered'))
      .toEqual([
        expect.objectContaining({ event: 'refresh-rejected', httpStatus: null, code: 'AUTH_TOKEN_PAIR_INCOMPLETE' }),
        expect.objectContaining({ event: 'logout-triggered', httpStatus: null, code: 'AUTH_TOKEN_PAIR_INCOMPLETE' }),
      ]);
    expect(dataService.auth).toBeNull(); expect(navigateRoot).toHaveBeenCalledWith('/login');
    httpTesting.expectNone(API.AUTH.ME);
  });

  it.each([
    ['GET', API.DEVICE_V2.BLE_ENROLLMENT_COMMIT('device_a')],
    ['POST', API.DEVICE_V2.BLE_ENROLLMENT_COMMIT('device_a')],
    ['DELETE', API.NOTIFICATION_INSTALLATIONS.DETAIL('old-server')],
    ['POST', API.NOTIFICATION_INSTALLATIONS.COLLECTION],
  ])('does not refresh or replay an opt-out management %s %s after 401', async (method, url) => {
    let received: unknown;
    http.request(method, url, { context: new HttpContext().set(GATEWAY_NO_AUTH_REPLAY, true) })
      .subscribe({ error: error => received = error });
    httpTesting.expectOne(url).flush({}, { status: 401, statusText: 'Unauthorized' });
    expect(received).toBeInstanceOf(GatewayHttpError);
    expect(dataService.auth?.accessToken).toBe('old-access');
    expect(navigateRoot).not.toHaveBeenCalled();
    httpTesting.expectNone(url); httpTesting.expectNone(API.AUTH.REFRESH);
  });

  describe('one-shot cloud task snapshots', () => {
    const id = 'fixture_timer', url = API.DEVICE_V2.TASK_SNAPSHOT(id);
    const denied = { status: 401, statusText: 'Unauthorized' };
    const renewed = { data: { access_token: 'new-access', refresh_token: 'new-refresh' } };
    const requestId = (n: number) => base64UrlEncode(new Uint8Array(16).fill(n));
    function snapshot(signal = new AbortController().signal) {
      return new HttpTaskApi(http, () => 4).snapshot(id, {
        contract: 'device-task-snapshot/1', requestId: requestId(1), catalogRequestId: requestId(2),
        listRequestId: requestId(3), catalogCandidates: [],
      }, signal).catch(error => error);
    }

    it('renews the actual timer page session once, keeps the pending write and asks for a manual read', async () => {
      dataService.auth = { ...dataService.auth!, uuid: 'fixture_owner' };
      dataService.device.dict[id] = { config: { mode: 'bbp2' } } as never;
      dataService.authRestoreCompleted.next(true);
      dataService.initCompleted.next(true);
      const epoch = dataService.sessionEpoch;
      const pending = { contract: 'device-tasks/1', operation: 'remove', taskId: 1,
        expectedRevision: 9, requestId: requestId(8) };
      const storage = { getItem: () => JSON.stringify(pending), setItem: vi.fn(), removeItem: vi.fn() };
      let nextId = 0;
      const client = new DeviceTaskClient(new HttpTaskApi(http, () => 4), storage,
        () => ({ authority: API.BASE_URL, accountId: dataService.auth!.uuid!, sessionEpoch: dataService.sessionEpoch }),
        () => new Uint8Array(16).fill(++nextId));
      const page = new TimerService(client, dataService, { load: () => undefined } as never);
      try {
        const work = page.open(id);
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(page.error).toBe('');
        const first = httpTesting.expectOne(url);
        expect(first.request.method).toBe('POST');
        expect(first.request.context.get(GATEWAY_NO_AUTH_REPLAY)).toBe(true);
        first.flush({}, denied);
        httpTesting.expectOne(API.AUTH.REFRESH).flush(renewed);
        await work;
        expect(page.error).toContain('登录已续期');
        expect(page.error).toContain('手动查询');
        expect(page.canRefresh).toBe(true); expect(page.canWrite).toBe(false);
        expect(page.pending).toEqual(pending);
        expect(storage.removeItem).not.toHaveBeenCalled(); expect(storage.setItem).not.toHaveBeenCalled();
        expect(dataService.sessionEpoch).toBe(epoch);
        expect(dataService.auth?.accessToken).toBe('new-access');
        expect(navigateRoot).not.toHaveBeenCalled();
        httpTesting.expectNone(url); httpTesting.expectNone(API.DEVICE_V2.TASKS(id));
      } finally { page.ngOnDestroy(); }
    });

    it('shares a concurrent GET refresh, accepts a late 401 in that epoch and replays only the GET', async () => {
      const get = firstValueFrom(http.get(API.AUTH.ME));
      const concurrent = snapshot(), later = snapshot();
      const [first, late] = httpTesting.match(url);
      httpTesting.expectOne(API.AUTH.ME).flush({}, denied);
      first.flush({}, denied);
      httpTesting.expectOne(API.AUTH.REFRESH).flush(renewed);
      await new Promise(resolve => setTimeout(resolve, 0));
      httpTesting.expectOne(API.AUTH.ME).flush({});
      await get;
      late.flush({}, denied);
      for (const response of await Promise.all([concurrent, later])) {
        expect(response).toMatchObject({ httpStatus: 401, code: 'TASK_SNAPSHOT_SESSION_RENEWED' });
      }
      httpTesting.expectNone(API.AUTH.REFRESH); httpTesting.expectNone(url);
    });

    it('never applies the refresh to another epoch, even with the same credentials', async () => {
      const work = snapshot();
      httpTesting.expectOne(url).flush({}, denied);
      const refresh = httpTesting.expectOne(API.AUTH.REFRESH);
      dataService.auth = { ...dataService.auth! };
      refresh.flush(renewed);
      expect(await work).toMatchObject({ code: 'AUTH_SESSION_CHANGED' });
      expect(dataService.auth?.accessToken).toBe('old-access');
      httpTesting.expectNone(url); expect(navigateRoot).not.toHaveBeenCalled();
    });

    it('does not even start renewal if the epoch changed before the first 401', async () => {
      const work = snapshot();
      dataService.auth = { ...dataService.auth! };
      httpTesting.expectOne(url).flush({}, denied);
      expect(await work).toMatchObject({ code: 'AUTH_SESSION_CHANGED' });
      httpTesting.expectNone(API.AUTH.REFRESH); httpTesting.expectNone(url);
      expect(navigateRoot).not.toHaveBeenCalled();
    });

    it('keeps login and fails only the query if the refresh service is temporarily missing', async () => {
      const work = snapshot();
      httpTesting.expectOne(url).flush({}, denied);
      httpTesting.expectOne(API.AUTH.REFRESH).flush({}, {status: 404, statusText: 'Not Found'});
      const error = await work;
      expect(error).toMatchObject({ httpStatus: 404 });
      expect(taskErrorText(error)).toContain('暂时无法续期');
      expect(dataService.auth?.accessToken).toBe('old-access');
      httpTesting.expectNone(url); expect(navigateRoot).not.toHaveBeenCalled();
    });

    it('retains the existing expiry policy for an explicit refresh denial', async () => {
      const work = snapshot();
      httpTesting.expectOne(url).flush({}, denied);
      httpTesting.expectOne(API.AUTH.REFRESH).flush({}, denied);
      const error = await work;
      expect(error).toMatchObject({ httpStatus: 401 });
      expect(taskErrorText(error)).toContain('确认已登录');
      expect(dataService.auth).toBeNull();
      expect(navigateRoot).toHaveBeenCalledWith('/login');
      httpTesting.expectNone(url);
    });

    it.each([
      ['POST', url, ''],
      ['POST', url, 'other_device'],
      ['GET', url, id],
      ['POST', API.DEVICE_V2.TASKS(id), id],
      ['POST', API.DEVICE_V2.BLE_ENROLLMENT_COMMIT(id), id],
    ])('does not renew a missing or mismatched one-shot marker on %s %s (%s)', async (method, target, marker) => {
      const context = new HttpContext().set(GATEWAY_NO_AUTH_REPLAY, true);
      if (marker) context.set(GATEWAY_TASK_SNAPSHOT_RENEW, marker);
      const work = firstValueFrom(http.request(method, target, { context }));
      httpTesting.expectOne(target).flush({}, denied);
      await expect(work).rejects.toMatchObject({ httpStatus: 401 });
      httpTesting.expectNone(API.AUTH.REFRESH); httpTesting.expectNone(target);
      expect(navigateRoot).not.toHaveBeenCalled();
    });

    it('allows an already shared renewal to settle after cancellation without reviving the snapshot', async () => {
      const abort = new AbortController();
      const work = snapshot(abort.signal);
      httpTesting.expectOne(url).flush({}, denied);
      const refresh = httpTesting.expectOne(API.AUTH.REFRESH);
      abort.abort();
      expect(await work).toBeInstanceOf(Error);
      refresh.flush(renewed);
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(dataService.auth?.accessToken).toBe('new-access');
      httpTesting.expectNone(url); httpTesting.expectNone(API.AUTH.REFRESH);
    });

    it('does not restart the three-second deadline while awaiting renewal', async () => {
      vi.useFakeTimers();
      try {
        const work = snapshot();
        const request = httpTesting.expectOne(url);
        await vi.advanceTimersByTimeAsync(2500);
        request.flush({}, denied);
        const refresh = httpTesting.expectOne(API.AUTH.REFRESH);
        await vi.advanceTimersByTimeAsync(500);
        expect(await work).toMatchObject({ name: 'TimeoutError' });
        refresh.flush(renewed);
        await vi.advanceTimersByTimeAsync(0);
        expect(dataService.auth?.accessToken).toBe('new-access');
        httpTesting.expectNone(url); httpTesting.expectNone(API.AUTH.REFRESH);
      } finally { vi.useRealTimers(); }
    });
  });

  it('drops remembered refresh lineage when local auth is cleared', async () => {
    http.get(API.AUTH.ME).subscribe();
    httpTesting.expectOne(API.AUTH.ME).flush(
      { errorCode: 'AUTH_TOKEN_EXPIRED' },
      { status: 401, statusText: 'Unauthorized' },
    );
    httpTesting.expectOne(API.AUTH.REFRESH).flush({
      status: 200,
      data: {
        access_token: 'new-access',
        refresh_token: 'new-refresh',
        token_type: 'bearer',
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    httpTesting.expectOne(API.AUTH.ME).flush({ status: 200, data: {} });

    const interceptor = (TestBed.inject(HTTP_INTERCEPTORS) as unknown[])
      .find((value) => value instanceof ServerInterceptor) as unknown as
      | { lastRefresh: unknown }
      | undefined;
    expect(interceptor?.lastRefresh).toBeTruthy();

    await dataService.removeAuthData();
    expect(interceptor?.lastRefresh).toBeNull();
  });
});
