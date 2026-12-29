import { HttpBackend, HttpClient, provideHttpClient } from '@angular/common/http';
import {
  HttpTestingController,
  provideHttpClientTesting,
} from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { Capacitor } from '@capacitor/core';
import { SecureStorage } from '@aparajita/capacitor-secure-storage';
import { NavController } from '@ionic/angular/standalone';
import { API } from 'src/app/configs/api.config';
import { getServiceRegion } from 'src/app/configs/service-region.config';
import { ServerInterceptor } from '../injectable/server.interceptor';
import { sha256 } from '../functions/func';
import { AuthService } from './auth.service';
import { captureAuthSessionScope } from './auth-session-scope';
import { AUTH_INVALIDATED_STORAGE_KEY, DataService, WEB_AUTH_STORAGE_KEY } from './data.service';
import { NtfyService } from './ntfy.service';
import { environment } from '../../../environments/environment';

vi.mock('@aparajita/capacitor-secure-storage', () => ({
  SecureStorage: {
    setKeyPrefix: vi.fn().mockResolvedValue(undefined),
    get: vi.fn().mockResolvedValue(null),
    set: vi.fn().mockResolvedValue(undefined),
    remove: vi.fn().mockResolvedValue(undefined),
  },
}));

vi.mock('altcha-lib/v1', () => ({
  solveChallenge: vi.fn(() => ({
    promise: Promise.resolve({ number: 7, took: 1 }),
    controller: new AbortController(),
  })),
}));

describe('AuthService Gateway authentication', () => {
  let service: AuthService;
  let dataService: DataService;
  let httpTesting: HttpTestingController;
  let navigateRoot: ReturnType<typeof vi.fn>;
  let revokeNtfy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    vi.mocked(SecureStorage.setKeyPrefix).mockReset().mockResolvedValue(undefined);
    vi.mocked(SecureStorage.get).mockReset().mockResolvedValue(null);
    vi.mocked(SecureStorage.set).mockReset().mockResolvedValue(undefined);
    vi.mocked(SecureStorage.remove).mockReset().mockResolvedValue(undefined);
    navigateRoot = vi.fn().mockResolvedValue(true);
    revokeNtfy = vi.fn().mockResolvedValue(true);
    TestBed.configureTestingModule({
      providers: [
        DataService,
        provideHttpClient(),
        provideHttpClientTesting(),
      ],
    });
    dataService = TestBed.inject(DataService);
    service = new AuthService(
      TestBed.inject(HttpClient),
      dataService,
      { navigateRoot } as unknown as NavController,
      { revokeForLogout: revokeNtfy } as unknown as NtfyService,
    );
    httpTesting = TestBed.inject(HttpTestingController);
  });

  afterEach(() => {
    try {
      httpTesting.verify();
    } finally {
      TestBed.resetTestingModule();
      vi.restoreAllMocks();
    }
  });

  it('solves a fresh ALTCHA and coalesces duplicate email-code requests', async () => {
    const first = service.sendEmailCode('person@example.com');
    const second = service.sendEmailCode('person@example.com');
    expect(second).toBe(first);

    const challengeRequest = httpTesting.expectOne(API.AUTH.ALTCHA_CHALLENGE);
    expect(challengeRequest.request.method).toBe('GET');
    challengeRequest.flush({
      algorithm: 'SHA-256',
      challenge: 'challenge',
      maxnumber: 100,
      salt: 'salt',
      signature: 'signature',
    });

    await new Promise((resolve) => setTimeout(resolve, 0));
    const codeRequest = httpTesting.expectOne(API.AUTH.EMAIL_CODE);
    expect(codeRequest.request.method).toBe('POST');
    expect(codeRequest.request.body.email).toBe('person@example.com');
    const payload = JSON.parse(atob(codeRequest.request.body.altcha));
    expect(payload).toEqual({
      algorithm: 'SHA-256',
      challenge: 'challenge',
      number: 7,
      salt: 'salt',
      signature: 'signature',
    });
    codeRequest.flush({ status: 200, data: null });

    await expect(first).resolves.toBe(true);
    await expect(second).resolves.toBe(true);
  });

  it('stores a login only when both tokens are present', async () => {
    const login = service.loginWithEmailCode('person@example.com', '654321');
    const request = httpTesting.expectOne(API.AUTH.EMAIL_LOGIN);
    expect(request.request.method).toBe('POST');
    expect(request.request.body).toEqual({
      email: 'person@example.com',
      code: '654321',
      device_id: expect.any(String),
    });
    request.flush({
      status: 200,
      data: {
        access_token: 'new-access',
        refresh_token: 'new-refresh',
        token_type: 'bearer',
      },
    });

    await expect(login).resolves.toBe(true);
    expect(dataService.auth).toMatchObject({
      accessToken: 'new-access',
      refreshToken: 'new-refresh',
      tokenType: 'bearer',
    });
    expect(localStorage.getItem('auth')).toBeNull();
  });

  it('rejects an incomplete login token pair', async () => {
    const login = service.loginWithEmailCode('person@example.com', '654321');
    httpTesting.expectOne(API.AUTH.EMAIL_LOGIN).flush({
      status: 200,
      data: { access_token: 'access-only' },
    });

    await expect(login).resolves.toBe(false);
    expect(dataService.auth).toBeNull();
  });

  const loginResponse = (access = 'late-access') => ({ status: 200,
    data: { access_token: access, refresh_token: `${access}-refresh`, token_type: 'bearer' } });
  const phoneChoice = { status: 'needs_email_bind', login_id: 'pending-phone', expires_in: 300 };

  it.each([
    { ...loginResponse(), status: 401 },
    { status: 200, data: { access_token: 'incomplete' } },
    { status: 200, data: { ...phoneChoice, ...loginResponse().data } },
    { status: 200, data: { ...phoneChoice, login_id: '' } },
    { status: 200, data: { ...phoneChoice, expires_in: 0 } },
  ])('does not commit a rejected or incomplete phone login', async response => {
    const login = service.loginWithPhoneCode('13800000000', '012345');
    httpTesting.expectOne(API.AUTH.PHONE_LOGIN).flush(response);
    await expect(login).resolves.toBe(false);
    expect(dataService.auth).toBeNull();
  });

  async function verifyNewPhone() {
    const login = service.loginWithPhoneCode('13800000000', '012345');
    httpTesting.expectOne(API.AUTH.PHONE_LOGIN).flush({ status: 200, data: phoneChoice });
    const result = await login;
    if (typeof result !== 'object') throw new Error('Expected a pending phone login');
    return result;
  }

  const guard = { isCurrent: () => true, onPersistenceError: vi.fn() };
  it.each(['expiry', 'region', 'installation', 'logout'] as const)('discards the phone choice after %s', async change => {
    const pending = await verifyNewPhone();
    if (change === 'expiry') vi.spyOn(Date, 'now').mockReturnValue(pending.expiresAt);
    if (change === 'region') localStorage.setItem('service-region', 'Global');
    if (change === 'installation') vi.spyOn(dataService, 'getInstallationId').mockReturnValue('another-install');
    if (change === 'logout') await service.logout();
    await expect(service.completePhoneLogin(pending, { skip_email: true }, guard)).resolves.toBe('expired');
    httpTesting.expectNone(API.AUTH.PHONE_COMPLETE);
  });

  it('ignores a late completion from a superseded phone login', async () => {
    const pending = await verifyNewPhone();
    const completion = service.completePhoneLogin(pending, { skip_email: true }, guard);
    const request = httpTesting.expectOne(API.AUTH.PHONE_COMPLETE);
    await verifyNewPhone();
    request.flush(loginResponse());
    await expect(completion).resolves.toBe('failed');
    expect(dataService.auth).toBeNull();
  });

  it('does not send a phone code to another region if the ALTCHA response arrives late', async () => {
    const sent = service.sendPhoneCode('13800000000');
    localStorage.setItem('service-region', 'Global');
    httpTesting.expectOne(API.AUTH.ALTCHA_CHALLENGE).flush({
      algorithm: 'SHA-256', challenge: 'challenge', maxnumber: 100, salt: 'salt', signature: 'signature',
    });
    await expect(sent).resolves.toBe(false);
    httpTesting.expectNone(API.AUTH.PHONE_CODE);
  });

  it.each(['logout', 'clear', 'external-remove', 'region-switch'] as const)(
    'rejects an email response arriving after %s', async action => {
      const login = service.loginWithEmailCode('person@example.com', '654321');
      const request = httpTesting.expectOne(API.AUTH.EMAIL_LOGIN);
      if (action === 'logout') await service.logout();
      if (action === 'clear') await service.clearLocalSession();
      if (action === 'external-remove') await dataService.removeAuthData();
      if (action === 'region-switch') await service.logout('Global');
      request.flush(loginResponse());
      await expect(login).resolves.toBe(false);
      expect(dataService.auth).toBeNull();
      expect(localStorage.getItem(AUTH_INVALIDATED_STORAGE_KEY)).toBe('1');
      if (action === 'region-switch') expect(localStorage.getItem('service-region')).toBe('Global');
    });

  it('invalidates pending email login as soon as logout starts, before notification revocation completes', async () => {
    let release!: (value: boolean) => void;
    revokeNtfy.mockReturnValueOnce(new Promise<boolean>(resolve => { release = resolve; }));
    const login = service.loginWithEmailCode('person@example.com', '654321');
    const request = httpTesting.expectOne(API.AUTH.EMAIL_LOGIN);
    const logout = service.logout();
    request.flush(loginResponse());
    await expect(login).resolves.toBe(false);
    expect(dataService.auth).toBeNull();
    release(true); await logout;
    expect(navigateRoot).toHaveBeenCalledWith('/login');
  });

  it.each(['region', 'authority'] as const)('rejects email login after cross-tab %s drift without changing an existing session', async kind => {
    await dataService.setAuthData({ accessToken: 'existing', refreshToken: 'existing-r', tokenType: 'bearer' });
    const epoch = dataService.sessionEpoch;
    const authority = API.BASE_URL;
    const login = service.loginWithEmailCode('person@example.com', '654321');
    const request = httpTesting.expectOne(API.AUTH.EMAIL_LOGIN);
    try {
      if (kind === 'region') localStorage.setItem('service-region', 'Global');
      else Object.defineProperty(API, 'BASE_URL', { value: 'https://other.invalid' });
      request.flush(loginResponse());
      await expect(login).resolves.toBe(false);
      expect(dataService.auth?.accessToken).toBe('existing');
      expect(dataService.sessionEpoch).toBe(epoch);
    } finally { Object.defineProperty(API, 'BASE_URL', { value: authority }); }
  });

  it.each(['old-first', 'new-first'] as const)('only accepts the newest email login request: %s', async order => {
    const oldLogin = service.loginWithEmailCode('old@example.com', '111111');
    const oldRequest = httpTesting.expectOne(API.AUTH.EMAIL_LOGIN);
    const newLogin = service.loginWithEmailCode('new@example.com', '222222');
    const newRequest = httpTesting.expectOne(API.AUTH.EMAIL_LOGIN);
    if (order === 'old-first') {
      oldRequest.flush(loginResponse('old'));
      await expect(oldLogin).resolves.toBe(false);
      expect(dataService.auth).toBeNull();
    }
    newRequest.flush(loginResponse('new'));
    await expect(newLogin).resolves.toBe(true);
    if (order === 'new-first') oldRequest.flush(loginResponse('old'));
    await expect(oldLogin).resolves.toBe(false);
    expect(dataService.auth?.accessToken).toBe('new');
  });

  it('shares the login sequence with the legacy login entry points', async () => {
    const email = service.loginWithEmailCode('old@example.com', '111111');
    const emailRequest = httpTesting.expectOne(API.AUTH.EMAIL_LOGIN);
    const legacy = service.login('legacy-user', 'test-only');
    const legacyRequest = httpTesting.expectOne(request => request.url === API.AUTH.LOGIN);
    emailRequest.flush(loginResponse('old'));
    await expect(email).resolves.toBe(false);
    legacyRequest.flush({ message: 1000, detail: { uuid: 'legacy-user', token: 'legacy-token' } });
    await expect(legacy).resolves.toBe(true);
    expect(dataService.auth?.accessToken).toBe('legacy-token');
  });

  it('does not accept an older email response after the newer login fails', async () => {
    const older = service.loginWithEmailCode('old@example.com', '111111');
    const oldRequest = httpTesting.expectOne(API.AUTH.EMAIL_LOGIN);
    const newer = service.loginWithEmailCode('new@example.com', '222222');
    httpTesting.expectOne(API.AUTH.EMAIL_LOGIN).flush({}, { status: 503, statusText: 'Unavailable' });
    await expect(newer).resolves.toBe(false);
    oldRequest.flush(loginResponse('old'));
    await expect(older).resolves.toBe(false);
    expect(dataService.auth).toBeNull();
  });

  it('does not restore a superseded provisional login when its successor storage write fails', async () => {
    vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(true);
    let saved: any = null;
    let release!: () => void;
    vi.mocked(SecureStorage.set).mockImplementation(async (_key, value: any) => {
      if (value.accessToken === 'old') await new Promise<void>(resolve => { release = resolve; });
      if (value.accessToken === 'new') throw new Error('storage unavailable');
      saved = value;
    });
    vi.mocked(SecureStorage.remove).mockImplementation(async () => { saved = null; return true; });
    vi.mocked(SecureStorage.get).mockImplementation(async () => saved);
    const older = service.loginWithEmailCode('old@example.com', '111111');
    httpTesting.expectOne(API.AUTH.EMAIL_LOGIN).flush(loginResponse('old'));
    await vi.waitFor(() => expect(release).toBeDefined());
    const newer = service.loginWithEmailCode('new@example.com', '222222');
    httpTesting.expectOne(API.AUTH.EMAIL_LOGIN).flush(loginResponse('new'));
    await expect(newer).resolves.toBe(false);
    release();
    await expect(older).resolves.toBe(false);
    expect(dataService.auth).toBeNull(); expect(saved).toBeNull();
    const restarted = new DataService(); await restarted.init(); expect(restarted.auth).toBeNull();
  });

  it('does not report login success after optional binding encounters session cleanup', async () => {
    Object.assign(service, { pendingWechatBind: {
      loginId: 'pending', expiresAt: Date.now() + 60000, scope: captureAuthSessionScope(), epoch: dataService.sessionEpoch,
    } });
    const login = service.loginWithEmailCode('person@example.com', '654321');
    httpTesting.expectOne(API.AUTH.EMAIL_LOGIN).flush(loginResponse());
    await vi.waitFor(() => expect(dataService.auth).not.toBeNull());
    await Promise.resolve();
    const bind = httpTesting.expectOne(API.AUTH.WECHAT_MOBILE_BIND);
    await dataService.removeAuthData();
    bind.flush({}, { status: 401, statusText: 'Unauthorized' });
    await expect(login).resolves.toBe(false);
    expect(dataService.auth).toBeNull();
  });

  it.each([401, 503])('keeps an existing session on email login HTTP %s', async status => {
    await dataService.setAuthData({ accessToken: 'existing', refreshToken: 'existing-r', tokenType: 'bearer' });
    const login = service.loginWithEmailCode('person@example.com', '654321');
    httpTesting.expectOne(API.AUTH.EMAIL_LOGIN).flush({}, { status, statusText: 'Rejected' });
    await expect(login).resolves.toBe(false);
    expect(dataService.auth?.accessToken).toBe('existing');
  });

  it.each(['region', 'new-login', 'logout'] as const)('rejects a login invalidated during native persistence: %s', async action => {
    vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(true);
    let release!: () => void;
    vi.mocked(SecureStorage.set).mockReturnValueOnce(new Promise<void>(resolve => { release = resolve; }));
    const login = service.loginWithEmailCode('person@example.com', '654321');
    httpTesting.expectOne(API.AUTH.EMAIL_LOGIN).flush(loginResponse('old'));
    await vi.waitFor(() => expect(SecureStorage.set).toHaveBeenCalledOnce());
    let newer: Promise<boolean> | undefined;
    let logout: Promise<void> | undefined;
    if (action === 'region') localStorage.setItem('service-region', 'Global');
    if (action === 'new-login') newer = service.loginWithEmailCode('new@example.com', '222222');
    if (action === 'logout') {
      logout = service.logout(); await Promise.resolve();
      httpTesting.expectOne(API.AUTH.LOGOUT).flush({ status: 200, data: null });
    }
    release();
    await expect(login).resolves.toBe(false);
    expect(dataService.auth).toBeNull();
    if (newer) {
      httpTesting.expectOne(API.AUTH.EMAIL_LOGIN).flush(loginResponse('new'));
      await expect(newer).resolves.toBe(true);
      expect(dataService.auth?.accessToken).toBe('new');
    }
    if (logout) { await logout; expect(navigateRoot).toHaveBeenCalledWith('/login'); }
  });

  it('rejects the reproduced China refresh response after cross-tab Global selection and reload', async () => {
    const production = environment.production; environment.production = true;
    try {
      await dataService.setAuthData({ accessToken: 'china', refreshToken: 'china-r', tokenType: 'bearer' });
      const refresh = service.refreshSession();
      const request = httpTesting.expectOne(API.AUTH.REFRESH);
      expect(request.request.body).toEqual({ refresh_token: 'china-r' });
      localStorage.setItem('service-region', 'Global');
      request.flush(loginResponse('rotated-china'));
      await expect(refresh).resolves.toBeNull();
      const saved = JSON.parse(sessionStorage.getItem(WEB_AUTH_STORAGE_KEY)!);
      expect(saved.region).toBe('China'); expect(saved.auth.accessToken).toBe('china');
      const restarted = new DataService(); await restarted.init();
      expect(restarted.auth).toBeNull();
      await expect(service.refreshSession()).resolves.toBeNull();
      httpTesting.expectNone(API.AUTH.REFRESH);
    } finally { environment.production = production; }
  });

  it('rotates a current session normally without changing its epoch', async () => {
    await dataService.setAuthData({ accessToken: 'old', refreshToken: 'old-r', tokenType: 'bearer' });
    const epoch = dataService.sessionEpoch;
    const refresh = service.refreshSession();
    httpTesting.expectOne(API.AUTH.REFRESH).flush(loginResponse('rotated'));
    await expect(refresh).resolves.toMatchObject({ accessToken: 'rotated', refreshToken: 'rotated-refresh' });
    expect(dataService.sessionEpoch).toBe(epoch);
  });

  it.each(['same-region', 'different-region'] as const)('rejects an old same-token refresh after a new %s session', async region => {
    const tokens = { accessToken: 'same', refreshToken: 'same-r', tokenType: 'bearer' };
    await dataService.setAuthData(tokens);
    const refresh = service.refreshSession();
    const request = httpTesting.expectOne(API.AUTH.REFRESH);
    if (region === 'different-region') localStorage.setItem('service-region', 'Global');
    await dataService.setAuthData(tokens);
    const replace = vi.spyOn(dataService, 'replaceAuthData');
    request.flush({ status: 200, data: { access_token: 'same', refresh_token: 'same-r', token_type: 'bearer' } });
    await expect(refresh).resolves.toBeNull();
    expect(replace).not.toHaveBeenCalled();
    expect(dataService.auth?.accessToken).toBe('same');
  });

  it.each([401, 503])('does not commit or remove a session on refresh HTTP %s', async status => {
    await dataService.setAuthData({ accessToken: 'old', refreshToken: 'old-r', tokenType: 'bearer' });
    const refresh = service.refreshSession();
    httpTesting.expectOne(API.AUTH.REFRESH).flush({}, { status, statusText: 'Rejected' });
    await expect(refresh).resolves.toBeNull();
    expect(dataService.auth?.accessToken).toBe('old');
  });

  it('adapts a legacy username login into the compatible token pair', async () => {
    const login = service.login('legacy-user', 'secret');
    const request = httpTesting.expectOne(
      (candidate) => candidate.url === API.AUTH.LOGIN,
    );
    expect(request.request.method).toBe('GET');
    expect(request.request.params.get('username')).toBe('legacy-user');
    expect(request.request.params.get('password')).toBe(
      sha256('secret').toString(),
    );
    request.flush({
      message: 1000,
      detail: { uuid: 'legacy-uuid', token: 'legacy-token' },
    });

    await expect(login).resolves.toBe(true);
    expect(dataService.auth).toMatchObject({
      accessToken: 'legacy-token',
      refreshToken: 'legacy-token',
      tokenType: 'legacy',
      uuid: 'legacy-uuid',
      token: 'legacy-token',
    });
  });

  it('keeps register, retrieve, and SMS requests on their legacy endpoints', async () => {
    const register = service.register('13800000000', '123456', 'secret');
    const registerRequest = httpTesting.expectOne(
      (candidate) => candidate.url === API.AUTH.REGISTER,
    );
    expect(registerRequest.request.method).toBe('GET');
    expect(registerRequest.request.params.get('phone')).toBe('13800000000');
    expect(registerRequest.request.params.get('smsCode')).toBe('123456');
    expect(registerRequest.request.params.get('password')).toBe(
      sha256('secret').toString(),
    );
    registerRequest.flush({
      message: 1000,
      detail: { uuid: 'registered-uuid', token: 'registered-token' },
    });
    await expect(register).resolves.toBe(true);

    const retrieve = service.retrieve('13800000000', '654321', 'new-secret');
    const retrieveRequest = httpTesting.expectOne(
      (candidate) => candidate.url === API.AUTH.RETRIEVE,
    );
    expect(retrieveRequest.request.method).toBe('GET');
    expect(retrieveRequest.request.params.get('smsCode')).toBe('654321');
    retrieveRequest.flush({ message: 1000, detail: null });
    await expect(retrieve).resolves.toBe(true);

    const sms = service.getSmscode('13800000000', 'register');
    const smsRequest = httpTesting.expectOne(
      (candidate) => candidate.url === API.AUTH.SMSCODE,
    );
    expect(smsRequest.request.method).toBe('GET');
    expect(smsRequest.request.params.get('sendType')).toBe('register');
    smsRequest.flush({ message: 1000, detail: null });
    await expect(sms).resolves.toBe(true);
  });

  it('keeps GitHub native-only and retains the non-native WeChat legacy fallback', async () => {
    vi.spyOn(Capacitor, 'getPlatform').mockReturnValue('web');
    vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(false);
    await expect(service.loginWithGithub()).resolves.toBe(false);
    httpTesting.expectNone(API.AUTH.GITHUB_START);
    httpTesting.expectNone(API.AUTH.GITHUB_LOGIN);
    const wechat = service.loginWithWechat();
    const wechatRequest = httpTesting.expectOne(API.AUTH.WECHAT_LOGIN);
    expect(wechatRequest.request.method).toBe('GET');
    wechatRequest.flush({
      message: 1000,
      detail: { uuid: 'wechat-uuid', token: 'wechat-token' },
    });
    await expect(wechat).resolves.toBe(true);
  });

  it.each(['denied', 'offline', 'replaced'] as const)(
    'logs out through the real interceptor without refreshing or expiring a session (%s)', async failure => {
      const backend = TestBed.inject(HttpBackend);
      const nav = { navigateRoot } as unknown as NavController;
      const interceptor = new ServerInterceptor(backend, nav, dataService);
      const client = new HttpClient({ handle: request => interceptor.intercept(request, backend) });
      const auth = new AuthService(client, dataService, nav, { revokeForLogout: revokeNtfy } as unknown as NtfyService);
      await dataService.setAuthData({ accessToken: 'old', refreshToken: 'old-refresh', tokenType: 'bearer' });
      const logout = auth.logout('Global');
      await Promise.resolve();
      const request = httpTesting.expectOne(API.AUTH.LOGOUT);
      expect(request.request.headers.get('x-region')).toBe('China');
      expect(request.request.headers.get('Authorization')).toBe('Bearer old');
      if (failure === 'replaced') {
        await dataService.setAuthData({ accessToken: 'new', refreshToken: 'new-refresh', tokenType: 'bearer' });
      }
      if (failure === 'offline') request.error(new ProgressEvent('error'));
      else request.flush({}, { status: 401, statusText: 'Unauthorized' });
      const refreshes = httpTesting.match(API.AUTH.REFRESH);
      for (const refresh of refreshes) refresh.flush({}, { status: 401, statusText: 'Unauthorized' });
      await logout;
      expect(dataService.takeSessionExpiryNotice()).toBe(false);
      expect(getServiceRegion()).toBe(failure === 'replaced' ? 'China' : 'Global');
      expect(dataService.auth?.accessToken).toBe(failure === 'replaced' ? 'new' : undefined);
      expect(navigateRoot).toHaveBeenCalledTimes(failure === 'replaced' ? 0 : 1);
      expect(refreshes).toHaveLength(0);
    },
  );

  it('retains a replacement account started synchronously by an expiry listener', async () => {
    await dataService.setAuthData({ accessToken: 'old', refreshToken: 'old-refresh', tokenType: 'bearer' });
    const sub = dataService.authDataExpire.subscribe(() => {
      dataService.auth = { accessToken: 'new', refreshToken: 'new-refresh', tokenType: 'bearer' };
    });
    try {
      expect(await service.clearLocalSession(dataService.sessionEpoch, 'Global')).toBe(false);
      expect(dataService.auth?.accessToken).toBe('new');
      expect(getServiceRegion()).toBe('China');
      expect(navigateRoot).not.toHaveBeenCalled();
    } finally { sub.unsubscribe(); }
  });

  it('calls server logout and always clears the local session', async () => {
    await dataService.setAuthData({
      accessToken: 'access',
      refreshToken: 'refresh',
      tokenType: 'bearer',
    });
    let finishRevocation: (value: boolean) => void = () => undefined;
    revokeNtfy.mockReturnValue(new Promise<boolean>((resolve) => {
      finishRevocation = resolve;
    }));

    const logout = service.logout();
    await Promise.resolve();
    expect(httpTesting.match(API.AUTH.LOGOUT)).toHaveLength(0);
    finishRevocation(true);
    await Promise.resolve();
    const request = httpTesting.expectOne(API.AUTH.LOGOUT);
    expect(request.request.method).toBe('POST');
    request.flush({ status: 200, data: null });

    await logout;
    expect(revokeNtfy).toHaveBeenCalledOnce();
    expect(dataService.auth).toBeNull();
    expect(navigateRoot).toHaveBeenCalledWith('/login');
  });

  it.each(['pending-cleanup', 'revocation-error'])('still clears local auth when %s and server logout are unavailable', async mode => {
    await dataService.setAuthData({ accessToken: 'access', refreshToken: 'refresh', tokenType: 'bearer' });
    if (mode === 'pending-cleanup') revokeNtfy.mockResolvedValue(false);
    else revokeNtfy.mockRejectedValue(new Error('Secure notification cleanup unavailable'));
    const logout = service.logout(); await Promise.resolve();
    httpTesting.expectOne(API.AUTH.LOGOUT).flush({ errorCode: 'AUTH_VERIFICATION_FAILED' }, { status: 401, statusText: 'Unauthorized' });
    await logout;
    expect(dataService.auth).toBeNull(); expect(navigateRoot).toHaveBeenCalledWith('/login');
  });

  it.each([false, true])('cancels a stalled logout without clearing a replacement session (replaced=%s)', async replaced => {
    vi.useFakeTimers();
    try {
      await dataService.setAuthData({ accessToken: 'old', refreshToken: 'refresh', tokenType: 'bearer' });
      const logout = service.logout();
      await Promise.resolve();
      const request = httpTesting.expectOne(API.AUTH.LOGOUT);
      if (replaced) await dataService.setAuthData({ accessToken: 'new', refreshToken: 'next', tokenType: 'bearer' });
      await vi.advanceTimersByTimeAsync(8_000);
      expect(request.cancelled).toBe(true);
      await logout;
      expect(dataService.auth?.accessToken).toBe(replaced ? 'new' : undefined);
      if (replaced) expect(navigateRoot).not.toHaveBeenCalled();
      else expect(navigateRoot).toHaveBeenCalledWith('/login');
    } finally { vi.useRealTimers(); }
  });

  it('does not let a late logout clear a newer login session', async () => {
    await dataService.setAuthData({
      accessToken: 'old-access',
      refreshToken: 'old-refresh',
      tokenType: 'bearer',
    });

    const logout = service.logout();
    await Promise.resolve();
    const request = httpTesting.expectOne(API.AUTH.LOGOUT);
    await dataService.setAuthData({
      accessToken: 'new-access',
      refreshToken: 'new-refresh',
      tokenType: 'bearer',
    });
    request.flush({ status: 200, data: null });

    await logout;
    expect(dataService.auth?.accessToken).toBe('new-access');
    expect(navigateRoot).not.toHaveBeenCalled();
  });

  it('does not send server logout when the session changes during ntfy revocation', async () => {
    await dataService.setAuthData({
      accessToken: 'old-access',
      refreshToken: 'old-refresh',
      tokenType: 'bearer',
    });
    let finishRevocation: (value: boolean) => void = () => undefined;
    revokeNtfy.mockReturnValue(new Promise<boolean>((resolve) => {
      finishRevocation = resolve;
    }));

    const logout = service.logout();
    await Promise.resolve();
    await dataService.setAuthData({
      accessToken: 'new-access',
      refreshToken: 'new-refresh',
      tokenType: 'bearer',
    });
    finishRevocation(true);
    await logout;

    expect(httpTesting.match(API.AUTH.LOGOUT)).toHaveLength(0);
    expect(dataService.auth?.accessToken).toBe('new-access');
    expect(navigateRoot).not.toHaveBeenCalled();
  });
});
