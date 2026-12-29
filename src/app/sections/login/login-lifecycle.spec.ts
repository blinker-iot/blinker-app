import '@angular/compiler';
import { Capacitor } from '@capacitor/core';
import { Wechat } from 'capacitor-wechat';
import { BehaviorSubject, Subject } from 'rxjs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LoginPage } from './login';
import { setServiceRegion } from '../../configs/service-region.config';

vi.mock('capacitor-wechat', () => ({ Wechat: { isInstalled: vi.fn() } }));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

function setup() {
  setServiceRegion('Global');
  vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(true);
  vi.spyOn(Capacitor, 'getPlatform').mockReturnValue('android');
  vi.spyOn(Capacitor, 'isPluginAvailable').mockReturnValue(true);
  vi.mocked(Wechat.isInstalled).mockResolvedValue({ value: true });
  const active = new BehaviorSubject(true);
  const data = { sessionEpoch: 14, authDataChanged: new Subject<void>(), takeSessionExpiryNotice: vi.fn(() => false) };
  // Mirror the AuthService contract: a successful commit advances exactly
  // one session epoch. No browser navigation, real credentials or HTTP.
  const commit = async () => { data.sessionEpoch++; return true; };
  const auth = {
    loginWithEmailCode: vi.fn(commit), loginWithWechat: vi.fn(commit),
    isLogin: vi.fn(() => true), wechatNeedsBinding: false, emailNeedsWechatBinding: false,
    githubLoginSupported: true, loginWithGithub: vi.fn().mockResolvedValue(true),
    bindWechatForLogin: vi.fn(async () => { data.sessionEpoch++; return 'success'; }),
    completeWechatLogin: vi.fn(async () => { data.sessionEpoch++; return 'success'; }),
    cancelEmailWechatBinding: vi.fn(),
  };
  const notice = { showLoading: vi.fn(async () => {}), hideLoading: vi.fn(async () => {}), showToast: vi.fn() };
  const user = { getAllInfo: vi.fn(async () => true) };
  const nav = { navigateRoot: vi.fn() };
  const page = new LoginPage(auth as any, user as any, notice as any, nav as any,
    {} as any, data as any, { hasPending: true } as any,
    { snapshot: { queryParamMap: { get: () => null } } } as any,
    { markForCheck: vi.fn() } as any, { active } as any);
  page.ionViewWillEnter();
  page.email = 'fixture@example.invalid';
  page.code = '000000';
  return { page, data, user, nav, auth, notice, active };
}

afterEach(() => { vi.restoreAllMocks(); vi.clearAllMocks(); });

describe('LoginPage expiry during entry and submission', () => {
  async function issuedEmail() {
    vi.useFakeTimers();
    const f = setup();
    Object.assign(f.auth, {
      sendEmailCode: async (_address: string, guard: { onSending(): void; onCodeLifetime(seconds: number): void }) => {
        guard.onSending();
        guard.onCodeLifetime(30);
        return true;
      },
    });
    await f.page.sendCode(new Event('click'));
    f.page.code = '0123';
    expect(f.page.codeDuration).toBe(30);
    return f;
  }

  afterEach(() => { vi.useRealTimers(); });

  it('keeps an expired email code blocked across whitespace-only edits but allows retyping', async () => {
    const f = await issuedEmail();
    vi.setSystemTime(Date.now() + 30_000);
    f.page.code = ' 0123 ';
    await f.page.login();
    expect(f.auth.loginWithEmailCode).not.toHaveBeenCalled();
    expect(f.page.expiredEntry).toBe(true);
    expect(f.page.countdown).toBe(30);
    f.page.code = '';
    f.page.code = '0123';
    await f.page.login();
    expect(f.auth.loginWithEmailCode).toHaveBeenCalledOnce();
    f.page.ngOnDestroy();
  });

  it('does not send a code expiring while the loading overlay opens', async () => {
    const f = await issuedEmail(), overlay = deferred<void>();
    f.notice.showLoading.mockImplementationOnce(() => overlay.promise);
    const pending = f.page.login();
    expect(f.page.codeBusy).toBe(true);
    vi.setSystemTime(Date.now() + 30_000);
    overlay.resolve();
    await pending;
    expect(f.auth.loginWithEmailCode).not.toHaveBeenCalled();
    expect(f.notice.hideLoading).toHaveBeenCalledOnce();
    expect(f.page.codeBusy).toBe(false);
    expect(f.page.expiredEntry).toBe(true);
    f.page.ngOnDestroy();
  });

  it('drops keyboard and click candidates when the session ends on the login route', () => {
    const f = setup();
    f.page.changeEmail('example@si');
    f.page.suggestEmail();
    f.page.onEmailKey(new KeyboardEvent('keydown', { key: 'ArrowDown' }));
    const option = f.page.emailOptions[f.page.activeEmailOption];
    expect(option).toBe('example@sina.com');
    f.data.takeSessionExpiryNotice.mockReturnValueOnce(true);
    f.data.authDataChanged.next();
    f.page.onEmailKey(new KeyboardEvent('keydown', { key: 'Enter' }));
    f.page.selectEmail(option);
    expect(f.page.email).toBe('');
    expect(f.page.emailOptions).toEqual([]);
    expect(f.page.activeEmailOption).toBe(-1);
    f.page.ngOnDestroy();
  });
});

describe('LoginPage session and cached-page boundaries', () => {
  it('consumes Enter only for an open suffix menu, leaving composition and the typed address alone', () => {
    const f = setup();
    f.page.changeEmail('example@si');
    f.page.suggestEmail();
    const enter = (isComposing: boolean) => {
      const event = new KeyboardEvent('keydown', { key: 'Enter', isComposing, cancelable: true });
      f.page.onEmailKey(event);
      return event.defaultPrevented;
    };
    expect(enter(true)).toBe(false);
    expect(f.page.emailOptions).toHaveLength(2);
    expect(enter(false)).toBe(true);
    expect(f.page.emailOptions).toHaveLength(0);
    expect(f.page.email).toBe('example@si');
    expect(enter(false)).toBe(false);
    f.page.ngOnDestroy();
  });

  it('observes confirmed expiry only while visible, with one subscription per visit', () => {
    const { page, data, active } = setup();
    page.ionViewWillEnter();
    data.takeSessionExpiryNotice.mockClear();
    data.authDataChanged.next();
    expect(data.takeSessionExpiryNotice).toHaveBeenCalledOnce();
    page.ionViewWillLeave();
    expect(data.authDataChanged.observed).toBe(false);
    data.takeSessionExpiryNotice.mockClear().mockReturnValueOnce(true);
    data.authDataChanged.next();
    active.next(false);
    active.next(true);
    expect(data.takeSessionExpiryNotice).not.toHaveBeenCalled();
    page.ionViewWillEnter();
    expect(page.loginStatus).toBe('ACCOUNT.SESSION_ENDED');
    expect(data.takeSessionExpiryNotice).toHaveBeenCalledOnce();
    page.ngOnDestroy();
    expect(data.authDataChanged.observed).toBe(false);
  });

  it.each(['email', 'wechat'])('resumes a committed %s login once without resubmitting while backgrounded', async method => {
    const f = setup(), pending = deferred<boolean>(), sent = deferred<void>();
    const submit = method === 'email' ? f.auth.loginWithEmailCode : f.auth.loginWithWechat;
    submit.mockImplementationOnce(() => { sent.resolve(); return pending.promise; });
    const login = method === 'email' ? f.page.login() : f.page.loginWithWechat();
    await sent.promise;
    f.active.next(false);
    f.data.sessionEpoch++;
    pending.resolve(true);
    await Promise.resolve();
    expect(f.user.getAllInfo).not.toHaveBeenCalled();
    expect(f.nav.navigateRoot).not.toHaveBeenCalled();
    f.active.next(true);
    await login;
    f.active.next(true);
    expect(submit).toHaveBeenCalledOnce();
    expect(f.user.getAllInfo).toHaveBeenCalledOnce();
    expect(f.notice.hideLoading).toHaveBeenCalledOnce();
    expect(f.nav.navigateRoot).toHaveBeenCalledExactlyOnceWith('/share-invitation');
    f.page.ngOnDestroy();
  });

  it.each(['resume', 'leave', 'logout', 'replace', 'destroy'])(
    'protects pending login navigation if the profile arrives while paused and then %s', async action => {
      const f = setup(), loaded = deferred<boolean>(), started = deferred<void>();
      f.user.getAllInfo.mockImplementationOnce(() => { started.resolve(); return loaded.promise; });
      const pending = f.page.login();
      await started.promise;
      f.active.next(false);
      loaded.resolve(true);
      for (let turn = 0; turn < 10; turn++) await Promise.resolve();
      expect(f.nav.navigateRoot).not.toHaveBeenCalled();
      if (action === 'leave') { f.page.ionViewWillLeave(); f.page.ionViewWillEnter(); }
      if (action === 'destroy') f.page.ngOnDestroy();
      if (action === 'logout' || action === 'replace') f.data.sessionEpoch++;
      if (action === 'logout') f.auth.isLogin.mockReturnValue(false);
      if (action === 'leave' || action === 'destroy') await pending;
      f.active.next(true);
      await pending;
      expect(f.nav.navigateRoot).toHaveBeenCalledTimes(action === 'resume' ? 1 : 0);
      expect(f.auth.loginWithEmailCode).toHaveBeenCalledOnce();
      expect(f.user.getAllInfo).toHaveBeenCalledOnce();
      expect(f.notice.hideLoading).toHaveBeenCalledOnce();
      if (action !== 'destroy') f.page.ngOnDestroy();
    },
  );

  it('returns exactly once when WeChat succeeds, including a double click', async () => {
    const f = setup();
    await Promise.all([f.page.loginWithWechat(), f.page.loginWithWechat()]);
    expect(f.auth.loginWithWechat).toHaveBeenCalledOnce();
    expect(f.nav.navigateRoot).toHaveBeenCalledExactlyOnceWith('/share-invitation');
    expect(f.notice.hideLoading).toHaveBeenCalledOnce();
    f.page.ngOnDestroy();
  });

  it('does not navigate after logout during loading dismissal', async () => {
    const f = setup(), hidden = deferred<void>(), started = deferred<void>();
    f.notice.hideLoading.mockImplementationOnce(() => { started.resolve(); return hidden.promise; });
    const pending = f.page.loginWithWechat();
    await started.promise;
    f.data.sessionEpoch++; f.auth.isLogin.mockReturnValue(false);
    hidden.resolve(); await pending;
    expect(f.nav.navigateRoot).not.toHaveBeenCalled();
    expect(f.notice.hideLoading).toHaveBeenCalledOnce();
    expect(f.page.socialPending).toBe(false);
    f.page.ngOnDestroy();
  });

  it('keeps a newer email overlay and request when an older provider rejects', async () => {
    const f = setup(), confirm = deferred<boolean>(), login = deferred<boolean>(), started = deferred<void>();
    f.auth.loginWithWechat.mockImplementationOnce(() => { started.resolve(); return confirm.promise; });
    const provider = f.page.loginWithWechat();
    await started.promise;
    f.auth.loginWithEmailCode.mockImplementationOnce(() => login.promise);
    const email = f.page.login();
    confirm.resolve(false); await provider;
    expect(f.page.socialMessage).toBe('');
    expect(f.notice.hideLoading).not.toHaveBeenCalled();
    f.data.sessionEpoch++; login.resolve(true); await email;
    expect(f.nav.navigateRoot).toHaveBeenCalledOnce();
    expect(f.notice.hideLoading).toHaveBeenCalledOnce();
    f.page.ngOnDestroy();
  });

  it.each(['email', 'wechat'])('does not navigate on a late %s inventory result after account replacement', async method => {
    const f = setup(), read = deferred<boolean>(), started = deferred<void>();
    f.user.getAllInfo.mockImplementationOnce(() => { started.resolve(); return read.promise; });
    const pending = method === 'wechat' ? f.page.loginWithWechat() : f.page.login();
    await started.promise;
    f.data.sessionEpoch++; // Another signed-in account, so isLogin() alone is insufficient.
    read.resolve(false);
    await pending;
    expect(f.nav.navigateRoot).not.toHaveBeenCalled();
    expect(f.notice.hideLoading).toHaveBeenCalledOnce();
    f.page.ngOnDestroy();
  });

  it('does not start WeChat login after a preflight returned to a newer cached view', async () => {
    const f = setup(), installed = deferred<{ value: boolean }>();
    vi.mocked(Wechat.isInstalled).mockReturnValueOnce(installed.promise);
    const pending = f.page.loginWithWechat();
    f.page.ionViewWillLeave(); f.page.ionViewWillEnter();
    installed.resolve({ value: true }); await pending;
    expect(f.auth.loginWithWechat).not.toHaveBeenCalled();
    expect(f.nav.navigateRoot).not.toHaveBeenCalled();
    expect(f.page.socialPending).toBe(false);
    f.page.ngOnDestroy();
  });

  it('coalesces repeated email submissions and returns once to an existing invitation', async () => {
    const f = setup();
    await Promise.all([f.page.login(), f.page.login()]);
    expect(f.auth.loginWithEmailCode).toHaveBeenCalledOnce();
    expect(f.nav.navigateRoot).toHaveBeenCalledExactlyOnceWith('/share-invitation');
    f.page.ngOnDestroy();
  });

  it('does not start email auth after leaving during loading presentation', async () => {
    const f = setup(), overlay = deferred<void>();
    f.notice.showLoading.mockReturnValueOnce(overlay.promise);
    const pending = f.page.login();
    f.page.ionViewWillLeave(); f.page.ionViewWillEnter(); overlay.resolve(); await pending;
    expect(f.auth.loginWithEmailCode).not.toHaveBeenCalled();
    expect(f.notice.hideLoading).toHaveBeenCalledOnce();
    f.page.ngOnDestroy();
  });

  it('discards a delayed WeChat preflight if the user chose the email fallback', async () => {
    const f = setup(), installed = deferred<{ value: boolean }>();
    vi.mocked(Wechat.isInstalled).mockReturnValueOnce(installed.promise);
    const wechat = f.page.loginWithWechat();
    await f.page.login();
    installed.resolve({ value: true }); await wechat;
    expect(f.auth.loginWithWechat).not.toHaveBeenCalled();
    expect(f.nav.navigateRoot).toHaveBeenCalledOnce();
    f.page.ngOnDestroy();
  });

  it('keeps email available after a rejected provider and does not echo technical detail', async () => {
    const f = setup();
    f.auth.loginWithWechat.mockRejectedValueOnce(Error('AUTH_WECHAT_PROVIDER_FAIL'));
    await f.page.loginWithWechat();
    expect(f.page.socialPending).toBe(false);
    expect(f.page.socialMessage).toBe('ACCOUNT.NOTICE.wechatLoginFailed');
    expect(f.page.socialMessage).not.toContain('AUTH_WECHAT');
    await f.page.login();
    expect(f.nav.navigateRoot).toHaveBeenCalledOnce();
    f.page.ngOnDestroy();
  });

  it('keeps email available after the native provider cancels', async () => {
    const f = setup();
    f.auth.loginWithWechat.mockResolvedValueOnce(false);
    await f.page.loginWithWechat();
    expect(f.page.socialMessage).toBe('ACCOUNT.NOTICE.wechatLoginFailed');
    await f.page.login();
    expect(f.nav.navigateRoot).toHaveBeenCalledOnce();
    f.page.ngOnDestroy();
  });

  it.each([true, false])('completes an authorized WeChat session, skip email = %s', async skip => {
    const f = setup();
    f.auth.loginWithWechat.mockImplementationOnce(async () => { f.auth.wechatNeedsBinding = true; return false; });
    await f.page.loginWithWechat();
    expect(f.page.code).toBe('');
    expect(f.nav.navigateRoot).not.toHaveBeenCalled();
    if (skip) {
      await f.page.completeEmailChoice(true);
      expect(f.auth.completeWechatLogin).toHaveBeenCalledExactlyOnceWith(
        undefined, undefined, expect.objectContaining({ isCurrent: expect.any(Function) }));
    } else {
      f.page.chooseEmailBinding(true);
      f.page.code = '123456';
      await f.page.login();
      expect(f.auth.completeWechatLogin).toHaveBeenCalledExactlyOnceWith(
        f.page.email, '123456', expect.objectContaining({ isCurrent: expect.any(Function) }));
    }
    expect(f.auth.loginWithEmailCode).not.toHaveBeenCalled();
    expect(f.nav.navigateRoot).toHaveBeenCalledExactlyOnceWith('/share-invitation');
    f.page.ngOnDestroy();
  });

  it('does not sign in a user whose email still needs WeChat authorization', async () => {
    const f = setup();
    f.auth.loginWithEmailCode.mockImplementationOnce(async () => { f.auth.emailNeedsWechatBinding = true; return false; });
    await f.page.login();
    expect(f.page.code).toBe('');
    expect(f.user.getAllInfo).not.toHaveBeenCalled();
    f.auth.bindWechatForLogin.mockResolvedValueOnce('cancelled');
    await f.page.bindWechatForLogin();
    expect(f.auth.bindWechatForLogin).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ isCurrent: expect.any(Function) }));
    expect(f.notice.showToast).toHaveBeenCalledWith('wechatBindingCancelled');
    expect(f.nav.navigateRoot).not.toHaveBeenCalled();
    await f.page.bindWechatForLogin();
    expect(f.nav.navigateRoot).toHaveBeenCalledExactlyOnceWith('/share-invitation');
    f.page.ngOnDestroy();
  });

  it('only opens GitHub once and leaves login completion to the callback', async () => {
    const f = setup();
    await Promise.all([f.page.loginWithGithub(), f.page.loginWithGithub()]);
    expect(f.auth.loginWithGithub).toHaveBeenCalledOnce();
    expect(f.user.getAllInfo).not.toHaveBeenCalled();
    expect(f.nav.navigateRoot).not.toHaveBeenCalled();
    f.page.ngOnDestroy();
  });
});
