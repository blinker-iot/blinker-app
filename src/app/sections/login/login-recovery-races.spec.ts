// @vitest-environment jsdom
import '@angular/compiler';
import { HttpErrorResponse, HttpHeaders } from '@angular/common/http';
import { SecureStorage } from '@aparajita/capacitor-secure-storage';
import { Capacitor } from '@capacitor/core';
import { Wechat } from 'capacitor-wechat';
import { BehaviorSubject, type Observable, of, Subject, throwError, TimeoutError } from 'rxjs';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { API } from '../../configs/api.config';
import { setServiceRegion } from '../../configs/service-region.config';
import { GatewayHttpError } from '../../core/model/response.model';
import { AuthService } from '../../core/services/auth.service';
import { DataService } from '../../core/services/data.service';
import { UserService } from '../../core/services/user.service';
import { LoginPage } from './login';

vi.mock('@aparajita/capacitor-secure-storage', () => ({
  SecureStorage: {
    setKeyPrefix: vi.fn().mockResolvedValue(undefined),
    get: vi.fn().mockResolvedValue(null),
    set: vi.fn().mockResolvedValue(undefined),
    remove: vi.fn().mockResolvedValue(undefined),
  },
}));
vi.mock('capacitor-wechat', () => ({
  Wechat: {
    isInstalled: vi.fn(async () => ({ value: true })),
    login: vi.fn(async () => ({ state: 'fixture', code: 'code' })),
  },
}));
vi.mock('altcha-lib/v1', () => ({
  solveChallenge: vi.fn(() => ({
    promise: Promise.resolve({ number: 7, took: 1 }), controller: new AbortController(),
  })),
}));

const emailResponse = { data: { access_token: 'first', refresh_token: 'first-refresh' } };
const saved = { accessToken: 'second', refreshToken: 'second-refresh', tokenType: 'bearer' };

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

// Keep the page, login attempt, epoch changes and persistence rollback on their real code paths.
function setup(returnSharing = false) {
  vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(true);
  vi.spyOn(Capacitor, 'getPlatform').mockReturnValue('android');
  vi.spyOn(Capacitor, 'isPluginAvailable').mockReturnValue(true);
  const active = new BehaviorSubject(true);
  const sent = deferred(), response = new Subject<typeof emailResponse>();
  const http = {
    post: vi.fn((url: string): Observable<unknown> => {
      if (url === API.AUTH.WECHAT_MOBILE_START) {
        return of({ data: { login_id: 'login', app_id: 'app', state: 'fixture', scope: 'user', expires_in: 60 } });
      }
      sent.resolve();
      return response;
    }),
    get: vi.fn((url: string): Observable<unknown> => of({ data: url === API.AUTH.ME ? { id: 'fixture-user' } : {} })),
  };
  const nav = { navigateRoot: vi.fn() };
  const notice = { showLoading: vi.fn(), hideLoading: vi.fn(), showToast: vi.fn() };
  const data = new DataService();
  const auth = new AuthService(http as any, data, nav as any, {} as any);
  const user = new UserService(http as any, data, notice as any);
  const page = new LoginPage(auth, user, notice as any, nav as any, {} as any, data,
    { hasPending: false } as any, { snapshot: { queryParamMap: {
      get: (key: string) => returnSharing && key === 'returnSharing' ? '1' : null,
    } } } as any,
    { markForCheck: vi.fn() } as any, { active } as any);
  page.ionViewWillEnter();
  page.selectMethod('email');
  onTestFinished(() => page.ngOnDestroy());
  page.email = 'fixture@example.invalid';
  page.code = '000000';
  return { page, data, auth, user, http, nav, active, sent, response, notice };
}

async function setupRetry() {
  const f = setup();
  vi.mocked(SecureStorage.get).mockRejectedValueOnce(Error('storage locked'));
  await f.data.init();
  expect(f.page.canRestoreSession).toBe(true);
  const reading = deferred(), result = deferred<typeof saved>();
  vi.mocked(SecureStorage.get).mockImplementationOnce(() => {
    reading.resolve();
    return result.promise;
  });
  return { ...f, reading, result };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  localStorage.clear();
  sessionStorage.clear();
});

describe('Login recovery with real session ownership', () => {
  function setupCodeRequest() {
    const f = setup();
    f.http.get.mockReturnValue(of({
      algorithm: 'SHA-256', challenge: 'challenge', maxnumber: 100, salt: 'salt', signature: 'signature',
    }));
    return f;
  }

  it.each(['resume', 'leave', 'replace', 'edit'])('reports a background code failure once only to its original form after %s', async action => {
    const f = setupCodeRequest(), dispatched = deferred(), network = new Subject<never>();
    f.http.post.mockImplementationOnce(() => {
      dispatched.resolve();
      return network;
    });
    const pending = f.page.sendCode(new Event('click'));
    await dispatched.promise;
    f.active.next(false);
    network.error(new HttpErrorResponse({ status: 0 }));
    await pending;
    expect(f.notice.showToast).not.toHaveBeenCalled();
    if (action === 'leave') { f.page.ionViewWillLeave(); f.page.ionViewWillEnter(); }
    if (action === 'replace') await f.data.setAuthData(saved);
    if (action === 'edit') {
      f.page.changeEmail('second@example.invalid');
      f.page.changeEmail('fixture@example.invalid');
    }
    f.active.next(true);
    f.active.next(false);
    f.active.next(true);
    if (action === 'resume') expect(f.notice.showToast).toHaveBeenCalledExactlyOnceWith('sendCodeFailed');
    else expect(f.notice.showToast).not.toHaveBeenCalled();
    expect(f.http.post).toHaveBeenCalledOnce();
    expect(f.page.countdown).toBe(0);
  });

  it('keeps the recipient and code offline and sends only on an explicit retry after resume', async () => {
    const f = setupCodeRequest();
    f.http.post.mockReturnValueOnce(throwError(() => new HttpErrorResponse({ status: 0 })))
      .mockReturnValueOnce(of({ status: 200, data: { expires_in: 180 } }));
    const send = () => f.page.sendCode(new Event('click'));
    await Promise.all([send(), send()]);
    expect(f.notice.showToast).toHaveBeenCalledExactlyOnceWith('sendCodeFailed');
    expect(f.page.sendingCode || f.page.preparingCode).toBe(false);
    f.active.next(false);
    f.active.next(true);
    expect(f.http.post).toHaveBeenCalledOnce();
    expect(f.page.email).toBe('fixture@example.invalid');
    expect(f.page.code).toBe('000000');
    expect(f.page.countdown).toBe(0);
    await Promise.all([send(), send()]);
    expect(f.http.get.mock.calls.map(([url]) => url)).toEqual([API.AUTH.ALTCHA_CHALLENGE, API.AUTH.ALTCHA_CHALLENGE]);
    expect(f.http.post.mock.calls.map(([url]) => url)).toEqual([API.AUTH.EMAIL_CODE, API.AUTH.EMAIL_CODE]);
    expect(f.page.code).toBe('');
    expect(f.page.codeDuration).toBe(3);
    expect(f.page.countdown).toBe(60);
  });

  it('retries only the failed profile read with the committed GitHub session and returns to sharing', async () => {
    const f = setup(true);
    await f.data.setAuthData(saved);
    const epoch = f.data.sessionEpoch;
    f.http.get.mockImplementationOnce(() => throwError(() => new HttpErrorResponse({ status: 0 })));
    expect(await f.user.getAllInfo()).toBe(false);
    expect(f.page.canRestoreSession).toBe(false);
    expect(f.page.canRetryProfile).toBe(true);
    const github = vi.spyOn(f.auth, 'loginWithGithub');
    await Promise.all([f.page.loginWithGithub(), f.page.restoreSession()]);
    expect(f.http.get.mock.calls.filter(([url]) => url === API.AUTH.ME)).toHaveLength(2);
    expect(github).not.toHaveBeenCalled();
    expect(f.http.post).not.toHaveBeenCalled();
    expect(f.data.sessionEpoch).toBe(epoch);
    expect(f.data.auth?.uuid).toBe('fixture-user');
    expect(f.page.canRetryProfile).toBe(false);
    expect(f.nav.navigateRoot).toHaveBeenCalledExactlyOnceWith('/share-manager');
  });

  it.each(['gateway', 'header', 'http-date'])(
    'waits out a 503 across cached login re-entry, then only retries the committed profile on demand (%s)', async source => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
      const f = setup(true);
      await f.data.setAuthData(saved);
      const epoch = f.data.sessionEpoch, github = vi.spyOn(f.auth, 'loginWithGithub');
      const reads = () => f.http.get.mock.calls.filter(([url]) => url === API.AUTH.ME).length;
      const error = source === 'gateway'
        ? new GatewayHttpError({ code: 'HTTP_503', message: 'busy', httpStatus: 503, retryAfterSeconds: 5 })
        : new HttpErrorResponse({ status: 503, headers: new HttpHeaders({
          'Retry-After': source === 'header' ? '5' : new Date(Date.now() + 5000).toUTCString(),
        }) });
      f.http.get.mockImplementationOnce(() => throwError(() => error));
      expect(await f.user.getAllInfo()).toBe(false);
      expect(f.page.canRetryProfile).toBe(false);
      await vi.advanceTimersByTimeAsync(2000);
      f.page.ionViewWillLeave();
      f.page.ionViewWillEnter();
      await vi.advanceTimersByTimeAsync(2999);
      await Promise.all([f.page.restoreSession(), f.page.loginWithGithub()]);
      expect(f.page.canRetryProfile).toBe(false);
      expect(f.page.countdown).toBe(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(f.page.canRetryProfile).toBe(true);
      expect(reads()).toBe(1);
      expect(github).not.toHaveBeenCalled();
      await Promise.all([f.page.restoreSession(), f.page.loginWithGithub()]);
      expect(reads()).toBe(2);
      expect(github).not.toHaveBeenCalled();
      expect(f.http.post).not.toHaveBeenCalled();
      expect(f.data.sessionEpoch).toBe(epoch);
      expect(f.data.auth?.uuid).toBe('fixture-user');
      expect(f.page.canRetryProfile).toBe(false);
      expect(f.nav.navigateRoot).toHaveBeenCalledExactlyOnceWith('/share-manager');
    });

  it.each(['gateway', 'header', 'http-date'])(
    'counts the wait from /me, not the last inventory response or first page subscription (%s)', async source => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
      const f = setup(true), slow = new Subject<unknown>();
      await f.data.setAuthData(saved);
      const epoch = f.data.sessionEpoch, github = vi.spyOn(f.auth, 'loginWithGithub');
      if (source !== 'header') f.page.ionViewWillLeave();
      const error = source === 'gateway'
        ? new GatewayHttpError({ code: 'HTTP_503', message: 'busy', httpStatus: 503, retryAfterSeconds: 5 })
        : new HttpErrorResponse({ status: 503, headers: new HttpHeaders({
          'Retry-After': source === 'header' ? '5' : new Date(Date.now() + 5000).toUTCString(),
        }) });
      f.http.get.mockReturnValueOnce(throwError(() => error)).mockReturnValueOnce(slow);
      const read = f.user.getAllInfo();
      await vi.advanceTimersByTimeAsync(7000);
      slow.next({ data: {} });
      slow.complete();
      expect(await read).toBe(false);
      if (source !== 'header') f.page.ionViewWillEnter();
      const reads = () => f.http.get.mock.calls.filter(([url]) => url === API.AUTH.ME).length;
      expect(reads()).toBe(1);
      expect(f.page.canRetryProfile).toBe(true);
      await f.page.restoreSession();
      expect(reads()).toBe(2);
      expect(f.data.sessionEpoch).toBe(epoch);
      expect(github).not.toHaveBeenCalled();
      expect(f.http.post).not.toHaveBeenCalled();
      expect(f.nav.navigateRoot).toHaveBeenCalledExactlyOnceWith('/share-manager');
    });

  it('does not adopt an earlier /me failure first observed on re-entry under a new session', async () => {
    vi.useFakeTimers();
    const f = setup();
    await f.data.setAuthData(saved);
    f.page.ionViewWillLeave();
    const error = new GatewayHttpError({ code: 'HTTP_503', message: 'busy', httpStatus: 503, retryAfterSeconds: 5 });
    f.http.get.mockReturnValueOnce(throwError(() => error));
    expect(await f.user.getAllInfo()).toBe(false);
    await f.data.setAuthData({ ...saved, accessToken: 'replacement' });
    f.page.ionViewWillEnter();
    await vi.advanceTimersByTimeAsync(5000);
    expect(f.page.canRetryProfile).toBe(false);
    await f.page.restoreSession();
    expect(f.http.get.mock.calls.filter(([url]) => url === API.AUTH.ME)).toHaveLength(1);
    expect(f.http.post).not.toHaveBeenCalled();
  });

  it('does not transfer a delayed retry to a replacement session or authorize other wait responses', async () => {
    vi.useFakeTimers();
    const f = setup();
    await f.data.setAuthData(saved);
    const busy = (status: number) =>
      new GatewayHttpError({ code: 'HTTP_' + status, message: 'wait', httpStatus: status, retryAfterSeconds: 5 });
    f.data.userLoadError.next(busy(503));
    f.active.next(false);
    await f.data.setAuthData({ ...saved, accessToken: 'replacement' });
    await vi.advanceTimersByTimeAsync(5000);
    f.active.next(true);
    expect(f.page.canRetryProfile).toBe(false);
    await f.page.restoreSession();
    for (const error of [busy(401), busy(403), busy(410), busy(429),
      new HttpErrorResponse({ status: 503, headers: new HttpHeaders({ 'Retry-After': '-1' }) })]) {
      f.data.userLoadError.next(error);
      await vi.advanceTimersByTimeAsync(5000);
      expect(f.page.canRetryProfile).toBe(false);
      await f.page.restoreSession();
    }
    expect(f.http.get).not.toHaveBeenCalled();
    expect(f.http.post).not.toHaveBeenCalled();
  });

  it('keeps retry available on a second timeout but not after a denial or session expiry', async () => {
    const f = setup();
    await f.data.setAuthData(saved);
    f.data.userLoadError.next(new TimeoutError());
    f.http.get.mockImplementationOnce(() => throwError(() =>
      new GatewayHttpError({ code: 'NETWORK_ERROR', httpStatus: 0, message: 'offline' })));
    await f.page.restoreSession();
    expect(f.page.canRetryProfile).toBe(true);
    expect(f.page.socialPending).toBe(false);
    for (const status of [401, 403, 410, 429]) {
      f.data.userLoadError.next(new HttpErrorResponse({ status }));
      expect(f.page.canRetryProfile).toBe(false);
    }
    f.data.userLoadError.next(new TimeoutError());
    await f.data.removeAuthData('expired');
    expect(f.page.canRetryProfile).toBe(false);
    expect(f.page.loginStatus).toBe('ACCOUNT.SESSION_ENDED');
    expect(f.http.post).not.toHaveBeenCalled();
    expect(f.nav.navigateRoot).not.toHaveBeenCalled();
  });

  it.each(['resume', 'logout', 'replace', 'region', 'leave'])(
    'retains only the original profile continuation after pause and %s', async action => {
      setServiceRegion('China');
      const f = setup();
      await f.data.setAuthData(saved);
      f.data.userLoadError.next(new TimeoutError());
      const loaded = deferred();
      const read = f.user.getAllInfo.bind(f.user);
      const refresh = vi.spyOn(f.user, 'getAllInfo').mockImplementationOnce(async () => {
        f.active.next(false);
        const result = await read();
        loaded.resolve();
        return result;
      });
      const task = f.page.restoreSession();
      await loaded.promise;
      expect(f.nav.navigateRoot).not.toHaveBeenCalled();
      if (action === 'logout') await f.data.removeAuthData();
      if (action === 'replace') await f.data.setAuthData(saved);
      if (action === 'region') setServiceRegion('Global');
      if (action === 'leave') f.page.ionViewWillLeave();
      f.active.next(true);
      await task;
      expect(refresh).toHaveBeenCalledOnce();
      expect(f.http.post).not.toHaveBeenCalled();
      expect(f.nav.navigateRoot).toHaveBeenCalledTimes(action === 'resume' ? 1 : 0);
    });

  it('checks WeChat once per page submission without timing out the user authorization dialog', async () => {
    vi.useFakeTimers();
    const f = setup(), authorization = deferred<{ state: string; code: string }>();
    vi.mocked(Wechat.login).mockReturnValueOnce(authorization.promise);
    const login = f.page.loginWithWechat();
    await f.page.loginWithWechat();
    await vi.advanceTimersByTimeAsync(0);
    expect(Wechat.isInstalled).toHaveBeenCalledOnce();
    expect(Wechat.login).toHaveBeenCalledOnce();
    expect(f.http.post.mock.calls.map(([url]) => url)).toEqual([API.AUTH.WECHAT_MOBILE_START]);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(f.page.socialPending).toBe(true);
    authorization.resolve({ state: 'fixture', code: 'code' });
    await f.sent.promise;
    vi.useRealTimers();
    f.response.next(emailResponse);
    await login;
    expect(f.http.post.mock.calls.map(([url]) => url)).toEqual([API.AUTH.WECHAT_MOBILE_START, API.AUTH.WECHAT_MOBILE_LOGIN]);
    expect(f.nav.navigateRoot).toHaveBeenCalledOnce();
  });

  it('releases the page after a hung installation check and ignores its late completion', async () => {
    vi.useFakeTimers();
    const f = setup(), stalled = deferred<{ value: boolean }>();
    vi.mocked(Wechat.isInstalled).mockReturnValueOnce(stalled.promise);
    const login = f.page.loginWithWechat();
    await vi.advanceTimersByTimeAsync(2999);
    expect(f.page.socialPending).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    await login;
    expect(f.page.socialPending).toBe(false);
    expect(f.page.socialMessage).toContain('超时');
    stalled.resolve({ value: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(f.http.post).not.toHaveBeenCalled();
    expect(Wechat.login).not.toHaveBeenCalled();
    vi.useRealTimers();
    const email = f.page.login();
    await f.sent.promise;
    f.response.next(emailResponse);
    await email;
    expect(f.http.post.mock.calls.map(([url]) => url)).toEqual([API.AUTH.EMAIL_LOGIN]);
    expect(f.nav.navigateRoot).toHaveBeenCalledOnce();
  });

  it.each(['email', 'wechat'])('prevents a late %s response from replacing the account being restored', async method => {
    const f = await setupRetry();
    const old = method === 'email' ? f.page.login() : f.page.loginWithWechat();
    await f.sent.promise;
    f.page.ionViewWillLeave();
    f.page.ionViewWillEnter();
    const retry = f.page.restoreSession();
    await f.reading.promise;
    f.response.next(emailResponse);
    await old;
    expect(SecureStorage.set).not.toHaveBeenCalled();
    expect(f.data.auth).toBeNull();
    expect(f.page.socialPending).toBe(true);
    f.result.resolve(saved);
    await retry;
    expect(f.data.auth?.accessToken).toBe(saved.accessToken);
    expect(f.nav.navigateRoot).toHaveBeenCalledExactlyOnceWith('/');
  });

  it('repairs an obsolete write if the page leaves during native persistence', async () => {
    const f = setup(), writing = deferred(), finish = deferred();
    vi.mocked(SecureStorage.set).mockImplementationOnce(() => {
      writing.resolve();
      return finish.promise;
    });
    const login = f.page.login();
    await f.sent.promise;
    f.response.next(emailResponse);
    await writing.promise;
    f.page.ionViewWillLeave();
    f.page.ionViewWillEnter();
    finish.resolve();
    await login;
    expect(f.data.auth).toBeNull();
    expect(SecureStorage.remove).toHaveBeenCalledWith('session');
    expect(f.http.get).not.toHaveBeenCalled();
    expect(f.nav.navigateRoot).not.toHaveBeenCalled();
  });

  it('checks the original region before resuming a committed login', async () => {
    const f = setup();
    const submit = vi.spyOn(f.auth, 'loginWithEmailCode');
    const login = f.page.login();
    await f.sent.promise;
    f.active.next(false);
    f.response.next(emailResponse);
    expect(await submit.mock.results[0].value).toBe(true);
    setServiceRegion('Global');
    f.active.next(true);
    await login;
    expect(f.http.get).not.toHaveBeenCalled();
    expect(f.nav.navigateRoot).not.toHaveBeenCalled();
  });

  it('explains a rejected native write after the tentative login epoch changed', async () => {
    const f = setup();
    vi.mocked(SecureStorage.set).mockRejectedValueOnce(Error('storage full'));
    const login = f.page.login();
    await f.sent.promise;
    f.response.next(emailResponse);
    await login;
    expect(f.data.auth).toBeNull();
    expect(f.page.loginStatus).toBe('ACCOUNT.SESSION_SAVE_FAILED');
    expect(f.page.socialPending).toBe(false);
    expect(f.nav.navigateRoot).not.toHaveBeenCalled();
  });

  it('keeps retry available after another native read error without submitting a login', async () => {
    const f = setup();
    vi.mocked(SecureStorage.get).mockRejectedValueOnce(Error('storage locked'))
      .mockRejectedValueOnce(Error('storage still locked'));
    await f.data.init();
    await f.page.restoreSession();
    expect(f.page.loginStatus).toBe('ACCOUNT.SESSION_RESTORE_FAILED');
    expect(f.page.canRestoreSession).toBe(true);
    expect(f.page.socialPending).toBe(false);
    expect(f.http.post).not.toHaveBeenCalled();
    expect(f.nav.navigateRoot).not.toHaveBeenCalled();
  });

  it('resumes the same native read once without loading a profile while paused', async () => {
    const f = await setupRetry();
    const restore = vi.spyOn(f.data, 'retryAuthRestore');
    const retry = f.page.restoreSession();
    await f.reading.promise;
    f.active.next(false);
    f.result.resolve(saved);
    expect(await restore.mock.results[0].value).toBe(true);
    expect(f.http.get).not.toHaveBeenCalled();
    expect(f.nav.navigateRoot).not.toHaveBeenCalled();
    f.active.next(true);
    await retry;
    expect(SecureStorage.get).toHaveBeenCalledTimes(2);
    expect(f.http.post).not.toHaveBeenCalled();
    expect(f.nav.navigateRoot).toHaveBeenCalledExactlyOnceWith('/');
  });

  it('explains expiry on the existing login route without waiting for another view entry', async () => {
    const f = await setupRetry();
    vi.spyOn(f.user, 'getAllInfo').mockImplementationOnce(async () => {
      await f.data.removeAuthData('expired');
      return false;
    });
    const retry = f.page.restoreSession();
    await f.reading.promise;
    f.result.resolve(saved);
    await retry;
    expect(f.page.loginStatus).toBe('ACCOUNT.SESSION_ENDED');
    expect(f.data.takeSessionExpiryNotice()).toBe(false);
    expect(f.nav.navigateRoot).not.toHaveBeenCalled();
  });

  it.each(['logout', 'replace'])('discards a late native read after %s', async action => {
    const f = await setupRetry();
    const retry = f.page.restoreSession();
    await f.reading.promise;
    if (action === 'logout') await f.auth.clearLocalSession();
    else await f.data.setAuthData({ ...saved, accessToken: 'replacement' });
    f.result.resolve(saved);
    await retry;
    expect(f.data.auth?.accessToken).toBe(action === 'logout' ? undefined : 'replacement');
    expect(f.page.loginStatus).toBe('');
    expect(f.http.get).not.toHaveBeenCalled();
    expect(f.nav.navigateRoot).not.toHaveBeenCalledWith('/');
  });
});
