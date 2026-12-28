import { NgZone } from '@angular/core';
import { PlatformLocation } from '@angular/common';
import { DefaultUrlSerializer, Router } from '@angular/router';
import { App } from '@capacitor/app';
import {
  ActionSheetController, MenuController, ModalController, NavController, Platform,
} from '@ionic/angular/standalone';
import { Subject } from 'rxjs';
import { AuthService } from './auth.service';
import { DataService } from './data.service';
import { DeviceV2ShareInvitationService } from './device-v2-share-invitation.service';
import { NoticeService } from './notice.service';
import { NtfyService } from './ntfy.service';
import { UserService } from './user.service';
import { ViewService } from './view.service';

const appLinks = vi.hoisted(() => ({ listener: null as ((event: { url: string }) => void) | null }));
vi.mock('@capacitor/app', () => ({
  App: {
    addListener: vi.fn(async (_event: string, listener: (event: { url: string }) => void) => {
      appLinks.listener = listener;
      return { remove: vi.fn().mockResolvedValue(undefined) };
    }),
    getLaunchUrl: vi.fn(),
  },
}));
vi.mock('capacitor-android-shortcuts', () => ({
  AndroidShortcuts: { addListener: vi.fn().mockResolvedValue({ remove: vi.fn() }) },
}));

describe('ViewService app links', () => {
  let service: ViewService;
  let session: { sessionEpoch: number; auth: { uuid: string } | null };
  let complete: ReturnType<typeof vi.fn>;
  let getAllInfo: ReturnType<typeof vi.fn>;
  let navigateRoot: ReturnType<typeof vi.fn>;
  let navigate: ReturnType<typeof vi.fn>;
  let location: { url: string; parseUrl: DefaultUrlSerializer['parse'] };
  let notice: {
    showLoading: ReturnType<typeof vi.fn>;
    hideLoading: ReturnType<typeof vi.fn>;
    showToast: ReturnType<typeof vi.fn>;
  };
  let invitation: { hasPending: boolean; preparePastedInvitation: ReturnType<typeof vi.fn> };
  let notificationActions: Subject<string>;

  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    sessionStorage.clear();
    vi.mocked(App.getLaunchUrl).mockResolvedValue(undefined);
    complete = vi.fn().mockReturnValue(null);
    getAllInfo = vi.fn().mockResolvedValue(true);
    navigateRoot = vi.fn().mockResolvedValue(true);
    navigate = vi.fn().mockResolvedValue(true);
    location = { url: '/', parseUrl: url => new DefaultUrlSerializer().parse(url) };
    notice = {
      showLoading: vi.fn().mockResolvedValue(undefined),
      hideLoading: vi.fn().mockResolvedValue(undefined),
      showToast: vi.fn().mockResolvedValue(undefined),
    };
    invitation = { hasPending: false, preparePastedInvitation: vi.fn().mockReturnValue(vi.fn()) };
    notificationActions = new Subject<string>();
    session = { sessionEpoch: 11, auth: { uuid: 'fixture' } };
    service = createView(session as unknown as DataService);
  });

  function createView(data: DataService) {
    return new ViewService(
      {} as ActionSheetController,
      { navigateRoot } as unknown as NavController,
      { is: () => false } as unknown as Platform,
      {} as PlatformLocation,
      {} as MenuController,
      Object.assign(location, { navigate }) as unknown as Router,
      {} as ModalController,
      { run: (work: () => unknown) => work() } as unknown as NgZone,
      { completeGithubLogin: complete, isLogin: () => !!data.auth } as unknown as AuthService,
      { getAllInfo } as unknown as UserService,
      notice as unknown as NoticeService,
      invitation as unknown as DeviceV2ShareInvitationService,
      { notificationActions$: notificationActions.asObservable() } as unknown as NtfyService,
      data,
    );
  }

  afterEach(() => {
    notificationActions.complete();
    sessionStorage.clear();
    vi.restoreAllMocks();
  });

  it.each([
    { cold: false, pending: false, destination: '/' },
    { cold: true, pending: false, destination: '/' },
    { cold: false, pending: true, destination: '/share-invitation' },
  ])('completes GitHub login once and resumes the destination: %j', async ({ cold, pending, destination }) => {
    const url = 'tech.diandeng.iot://auth/github?code=test-code&state=test-state';
    vi.mocked(App.getLaunchUrl).mockResolvedValue(cold ? { url } : undefined);
    invitation.hasPending = pending;
    let consumed = false;
    complete.mockImplementation((value?: string) => {
      if (value !== url || consumed) return null;
      consumed = true;
      return Promise.resolve('success');
    });

    await service.checkShortcut();
    if (!cold) appLinks.listener!({ url });
    await new Promise((resolve) => setTimeout(resolve, 0));
    appLinks.listener!({ url });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(App.addListener).toHaveBeenCalledExactlyOnceWith('appUrlOpen', expect.any(Function));
    expect(App.getLaunchUrl).toHaveBeenCalledOnce();
    expect(getAllInfo).toHaveBeenCalledOnce();
    expect(navigateRoot).toHaveBeenCalledExactlyOnceWith(destination);
    expect(notice.showLoading).toHaveBeenCalledOnce();
    expect(notice.hideLoading).toHaveBeenCalledOnce();
    expect(notice.showToast).not.toHaveBeenCalled();
    expect(invitation.preparePastedInvitation).not.toHaveBeenCalled();
  });

  it.each([
    ['/login?returnSharing=1', '/share-manager'],
    ['/login?returnInvitation=' + 'A'.repeat(43), '/share-invitation/' + 'A'.repeat(43)],
    ['/login?returnInvitation=invalid', '/'],
    ['/other?returnSharing=1', '/'],
  ])('resumes a validated destination only from the current login route %s', async (url, destination) => {
    location.url = url;
    complete.mockResolvedValueOnce('success');
    await service.checkShortcut();
    appLinks.listener!({ url: 'tech.diandeng.iot://auth/github?code=x&state=y&returnSharing=1' });
    await vi.waitFor(() => expect(navigateRoot).toHaveBeenCalledExactlyOnceWith(destination));
  });

  it.each(['home', 'sharing', 'no-profile', 'logout', 'new-login', 'region-change'] as const)(
    'waits for a confirmed account on the first GitHub login (%s)', async scenario => {
      const data = new DataService();
      service = createView(data);
      location.url = scenario === 'home' ? '/login' : '/login?returnSharing=1';
      const tokens = { accessToken: 'fixture-access', refreshToken: 'fixture-refresh', tokenType: 'bearer' };
      complete.mockImplementationOnce(async () => {
        // A successful token exchange has no UUID until /me supplies the profile.
        return await data.setAuthData(tokens) ? 'success' : 'failed';
      });
      let done!: (loaded: boolean) => void;
      getAllInfo.mockReturnValueOnce(new Promise<boolean>(resolve => { done = resolve; }));
      await service.checkShortcut();
      appLinks.listener!({ url: 'tech.diandeng.iot://auth/github?code=x&state=y' });
      await vi.waitFor(() => expect(getAllInfo).toHaveBeenCalledOnce());
      expect(data.auth?.uuid).toBeUndefined();
      expect(navigateRoot).not.toHaveBeenCalled();
      if (scenario === 'logout') await data.removeAuthData();
      if (scenario === 'new-login') await data.setAuthData(tokens);
      if (scenario !== 'no-profile' && scenario !== 'logout') {
        data.loadGatewayUser({ id: 'resolved', nickname: null, phone: null, avatar: null, email: 'test@example.invalid',
          permissions: [], rbac_permissions: [], subscription_plan: null, entitlements: {} });
      }
      if (scenario === 'region-change') localStorage.setItem('service-region', 'Global');
      done(scenario !== 'no-profile');
      await vi.waitFor(() => expect(notice.hideLoading).toHaveBeenCalledOnce());
      if (scenario === 'home' || scenario === 'sharing') {
        expect(navigateRoot).toHaveBeenCalledExactlyOnceWith(scenario === 'home' ? '/' : '/share-manager');
      } else {
        expect(navigateRoot).not.toHaveBeenCalled();
      }
    });

  it('does not apply an earlier callback to a different session while the loading overlay opens', async () => {
    let opened!: () => void;
    notice.showLoading.mockReturnValueOnce(new Promise<void>(resolve => { opened = resolve; }));
    complete.mockResolvedValueOnce('success');
    await service.checkShortcut();
    appLinks.listener!({ url: 'tech.diandeng.iot://auth/github?code=x&state=y' });
    await new Promise(resolve => setTimeout(resolve, 0));
    session.sessionEpoch++;
    session.auth = { uuid: 'replacement' };
    opened();
    await vi.waitFor(() => expect(notice.hideLoading).toHaveBeenCalledOnce());
    expect(getAllInfo).not.toHaveBeenCalled();
    expect(navigateRoot).not.toHaveBeenCalled();
  });

  it.each(['switch', 'same-account-login', 'logout', 'renewal', 'changed-profile'] as const)(
    'returns only for the same login after inventory loading (%s)', async change => {
      location.url = '/login?returnSharing=1';
      complete.mockImplementationOnce(async () => {
        // Do not assume how far a successful login advanced the session.
        session.sessionEpoch = 37;
        return 'success';
      });
      let done!: (value: boolean) => void;
      getAllInfo.mockReturnValueOnce(new Promise<boolean>(resolve => { done = resolve; }));
      await service.checkShortcut();
      appLinks.listener!({ url: 'tech.diandeng.iot://auth/github?code=x&state=y' });
      await vi.waitFor(() => expect(getAllInfo).toHaveBeenCalledOnce());
      if (change !== 'renewal' && change !== 'changed-profile') session.sessionEpoch = 102;
      session.auth = change === 'logout' ? null : { uuid: change === 'switch' || change === 'changed-profile' ? 'replacement' : 'fixture' };
      done(false);
      await vi.waitFor(() => expect(notice.hideLoading).toHaveBeenCalledOnce());
      if (change === 'renewal') expect(navigateRoot).toHaveBeenCalledExactlyOnceWith('/share-manager');
      else expect(navigateRoot).not.toHaveBeenCalled();
      expect(notice.showToast).not.toHaveBeenCalled();
    });

  it('restores the validated console region and does not copy OAuth parameters', async () => {
    const link = 'A'.repeat(43);
    location.url = '/login?returnConsole=' + link + '&returnConsoleRegion=Global';
    complete.mockResolvedValueOnce('success');
    await service.checkShortcut();
    appLinks.listener!({ url: 'tech.diandeng.iot://auth/github?code=x&state=y' });
    await vi.waitFor(() => expect(navigateRoot).toHaveBeenCalledExactlyOnceWith(
      '/s/' + link, { queryParams: { region: 'Global' } },
    ));
  });

  it('keeps the pending ticket out of navigation while returning to the login screen', async () => {
    complete.mockResolvedValueOnce('needs_wechat_bind');
    await service.checkShortcut();
    appLinks.listener!({ url: 'tech.diandeng.iot://auth/github?code=test-code&state=test-state' });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(navigateRoot).toHaveBeenCalledExactlyOnceWith('/login');
    expect(notice.showToast).toHaveBeenCalledWith('githubNeedsWechat');
    expect(getAllInfo).not.toHaveBeenCalled();
  });

  it.each([true, false])('stages only a valid share invitation app link (valid: %s)', async (valid) => {
    const url = 'diandeng://share/' + (valid ? 'A'.repeat(43) : 'invalid');
    vi.mocked(App.getLaunchUrl).mockResolvedValue({ url });

    await service.checkShortcut();

    if (valid) {
      expect(invitation.preparePastedInvitation).toHaveBeenCalledExactlyOnceWith(url, 'native');
      expect(navigate).toHaveBeenCalledExactlyOnceWith(['/share-invitation'], { replaceUrl: true });
    } else {
      expect(invitation.preparePastedInvitation).not.toHaveBeenCalled();
      expect(navigate).not.toHaveBeenCalled();
    }
    expect(getAllInfo).not.toHaveBeenCalled();
    expect(navigateRoot).not.toHaveBeenCalled();
  });

  it('uses the launch already read by AppComponent and keeps the warm listener active', async () => {
    const url = 'diandeng://share/' + 'A'.repeat(43);
    await service.checkShortcut({ url });
    expect(App.getLaunchUrl).not.toHaveBeenCalled();
    expect(invitation.preparePastedInvitation).toHaveBeenCalledExactlyOnceWith(url, 'native');
    expect(navigate).toHaveBeenCalledExactlyOnceWith(['/share-invitation'], { replaceUrl: true });
    const token = 'B'.repeat(42) + 'A';
    appLinks.listener!({ url: 'diandeng://console/' + token });
    expect(navigate).toHaveBeenLastCalledWith(['/s', token], { replaceUrl: true });
  });

  it('opens a message from a native notification tap', async () => {
    await service.checkShortcut();

    notificationActions.next('message-1');

    expect(navigate).toHaveBeenCalledExactlyOnceWith(['/message'], {
      queryParams: { messageId: 'message-1' },
      replaceUrl: true,
    });
  });
});
