import { signal } from '@angular/core';
import { HttpResponse } from '@angular/common/http';
import { BehaviorSubject, of, Subject, throwError } from 'rxjs';
import { API } from 'src/app/configs/api.config';
import { DataService } from 'src/app/core/services/data.service';
import { DeviceV2ShareInvitationService } from 'src/app/core/services/device-v2-share-invitation.service';
import { UserService } from 'src/app/core/services/user.service';
import { ViewService } from 'src/app/core/services/view.service';
import { ShareInvitationPage } from './share-invitation.page';

describe('ShareInvitationPage opens only current accepted devices', () => {
  function fixture() {
    const result = { logicalDeviceId: 'device-one', share: { state: 'active', shareId: 'grant-a', version: 2 }, realtimeRefreshPending: true };
    const flow = { state: signal<any>({ phase: 'preview' }), refresh: vi.fn(), clear: vi.fn(),
      holdNativeLinkUntilRecheck: vi.fn(), stage: vi.fn().mockReturnValue(true), decline: vi.fn(), code: null,
      accept: vi.fn(async () => { flow.state.set({ phase: 'accepted', result }); }) };
    const data: any = { sessionEpoch: 1, deviceLoadError: { value: null },
      share: { received: [{ logicalDeviceId: 'device-one', share: { ...result.share } }] },
      getDevice: vi.fn().mockReturnValue({ id: 'device-one', config: { isShared: true }, data: { shareId: 'grant-a' } }) };
    const users = { getAllInfo: vi.fn().mockResolvedValue(true) };
    const nav = { navigateForward: vi.fn().mockResolvedValue(true), navigateBack: vi.fn() };
    const route = { snapshot: { paramMap: { get: vi.fn().mockReturnValue(null) } } };
    const router = { url: '/home/device' };
    const active = new BehaviorSubject(true), cd = { markForCheck: vi.fn() };
    const page = new ShareInvitationPage(flow as any, users as any, data, nav as any, route as any, router as any,
      { active } as any, cd as any);
    return { page, flow, result, data, users, nav, route, router, active, cd };
  }
  it('dispatches only one return for a double cancel', async () => {
    const f = fixture();
    let finish!: (value: boolean) => void;
    f.nav.navigateBack.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const first = f.page.cancel();
    await f.page.cancel();
    expect(f.flow.clear).toHaveBeenCalledOnce();
    expect(f.nav.navigateBack).toHaveBeenCalledExactlyOnceWith('/share-manager');
    finish(true); await first;
  });

  it('does not clear a newer invitation from an outgoing cancelled page', async () => {
    const f = fixture();
    f.nav.navigateBack.mockResolvedValueOnce(true);
    await f.page.cancel();
    const newer = { phase: 'preview', preview: { state: 'pending' } };
    f.flow.state.set(newer);
    f.page.ionViewDidLeave();
    await f.page.cancel();
    expect(f.flow.clear).toHaveBeenCalledOnce();
    expect(f.flow.state()).toBe(newer);
    expect(f.nav.navigateBack).toHaveBeenCalledOnce();
  });

  it('allows a manual cancel retry after return navigation fails', async () => {
    const f = fixture();
    f.nav.navigateBack.mockRejectedValueOnce(Error('navigation')).mockResolvedValueOnce(true);
    await f.page.cancel(); await f.page.cancel();
    expect(f.nav.navigateBack).toHaveBeenCalledTimes(2);
  });

  it('does not reopen a destroyed visit when back navigation resolves late', async () => {
    const f = fixture();
    let finish!: (value: boolean) => void;
    f.nav.navigateBack.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const first = f.page.cancel();
    f.page.ngOnDestroy();
    finish(false);
    await first;
    await f.page.cancel();
    expect(f.flow.clear).toHaveBeenCalledOnce();
    expect(f.nav.navigateBack).toHaveBeenCalledOnce();
  });

  it.each([true, false])('retires an expired pending preview before either action (targeted=%s)', async targeted => {
    vi.useFakeTimers();
    const f = fixture(), preview = { state: 'pending', targeted, expiresAt: Date.now() + 1000 };
    try {
      f.flow.state.set({ phase: 'preview', preview });
      f.page.ngOnInit();
      f.page.ngDoCheck();
      f.cd.markForCheck.mockClear();
      await vi.advanceTimersByTimeAsync(999);
      expect(f.page.previewExpired).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(f.cd.markForCheck).toHaveBeenCalledOnce();
      expect(f.page.previewExpired).toBe(true);
      await f.page.accept();
      if (targeted) await f.page.decline();
      expect(f.flow.accept).not.toHaveBeenCalled();
      expect(f.flow.decline).not.toHaveBeenCalled();
      expect(f.nav.navigateForward).not.toHaveBeenCalled();
      f.flow.state.set({ phase: 'preview', preview: { ...preview, state: 'accepted', currentShare: f.result.share } });
      expect(f.page.previewExpired).toBe(false);
      await f.page.accept();
      expect(f.flow.accept).not.toHaveBeenCalled();
    } finally { f.page.ngOnDestroy(); vi.useRealTimers(); }
  });

  it('rechecks a suspended invitation before the next tap and cancels timers on exit', async () => {
    vi.useFakeTimers();
    const f = fixture(), preview = { state: 'pending', targeted: true, expiresAt: Date.now() + 1000 };
    try {
      f.flow.state.set({ phase: 'preview', preview });
      f.page.ngOnInit();
      f.page.ngDoCheck();
      f.active.next(false);
      f.cd.markForCheck.mockClear();
      await vi.advanceTimersByTimeAsync(1000);
      expect(f.cd.markForCheck).not.toHaveBeenCalled();
      f.active.next(true);
      await f.page.decline();
      expect(f.flow.decline).not.toHaveBeenCalled();
      expect(f.cd.markForCheck).toHaveBeenCalledOnce();
      f.flow.state.set({ phase: 'preview', preview: { ...preview, expiresAt: Date.now() + 1000 } });
      f.page.ngDoCheck();
      f.page.ionViewWillLeave();
      f.cd.markForCheck.mockClear();
      await vi.advanceTimersByTimeAsync(1000);
      expect(f.cd.markForCheck).not.toHaveBeenCalled();
    } finally { f.page.ngOnDestroy(); vi.useRealTimers(); }
  });
  it.each(['pending', 'accepted'])('rechecks a %s preview once after a real background interval', state => {
    const f = existingShare();
    f.flow.state.set({ phase: 'preview', preview: { ...f.preview, state } });
    f.page.ngOnInit();
    try {
      f.active.next(true);
      expect(f.flow.refresh).not.toHaveBeenCalled();
      f.active.next(false);
      f.active.next(false);
      f.active.next(true);
      f.active.next(true);
      expect(f.flow.refresh).toHaveBeenCalledOnce();
      expect(f.flow.accept).not.toHaveBeenCalled();
      expect(f.flow.decline).not.toHaveBeenCalled();
    } finally { f.page.ngOnDestroy(); }
  });

  it.each(['expired before resume', 'expired during recheck', 'revoked', 'deleted', 'valid', 'offline', 'switched', 'left', 'paused again'])
    ('only previews a new native link after this visit confirms the old invitation is unusable (%s)', async reason => {
      const f = fixture();
      Object.assign(f.data, { auth: { uuid: 'one' }, isAuthCommitted: true, authDataChanged: new Subject<void>() });
      const first = 'A'.repeat(43), next = 'B'.repeat(42) + 'A';
      const pending = { state: 'pending', expiresAt: Date.now() + 60000 };
      const api = { previewInvitation: vi.fn().mockResolvedValue(pending), acceptInvitation: vi.fn(), declineInvitation: vi.fn() };
      const flow = new DeviceV2ShareInvitationService(f.data, api as never);
      const router = { url: '/share-invitation', navigate: vi.fn() };
      const page = new ShareInvitationPage(flow, f.users as any, f.data, f.nav as any, f.route as any, router as any,
        { active: f.active } as any, f.cd as any);
      const context = { shareInvitation: flow, router, ngzone: { run: (work: () => void) => work() } };
      const open = () => ViewService.prototype['openAppLink'].call(context, 'diandeng://share/' + next);
      page.ngOnInit();
      try {
        if (reason === 'revoked') api.previewInvitation.mockResolvedValueOnce({ state: 'accepted', currentShare: { state: 'active' } });
        flow.preparePastedInvitation(first);
        await flow.refresh();
        let finish!: () => void;
        api.previewInvitation.mockImplementationOnce(() => new Promise((resolve, reject) => {
          finish = () => {
            if (reason === 'valid') resolve(pending);
            else if (reason === 'revoked') resolve({ state: 'accepted', currentShare: { state: 'revoked' } });
            else reject({ code: reason === 'offline' ? 'HTTP_0' : reason === 'deleted'
              ? 'DEVICE_V2_DEVICE_NOT_FOUND' : 'DEVICE_V2_SHARE_INVITATION_EXPIRED' });
          };
        }));
        const refresh = vi.spyOn(flow, 'refresh');
        f.active.next(false);
        if (reason === 'expired before resume') open();
        f.active.next(true);
        if (reason !== 'expired before resume') { open(); open(); }
        expect(api.previewInvitation.mock.calls).toEqual([[first], [first]]);
        if (reason === 'left') page.ionViewWillLeave();
        if (reason === 'paused again') f.active.next(false);
        if (reason === 'switched') {
          f.data.auth = { uuid: 'two' };
          f.data.sessionEpoch++;
          f.data.authDataChanged.next();
        }
        finish();
        await refresh.mock.results[0].value;
        const replace = ['expired before resume', 'expired during recheck', 'revoked', 'deleted'].includes(reason);
        expect(refresh).toHaveBeenCalledTimes(replace ? 2 : 1);
        if (replace) await refresh.mock.results[1].value;
        expect(api.previewInvitation.mock.calls).toEqual(replace ? [[first], [first], [next]] : [[first], [first]]);
        expect(flow.code).toBe(reason === 'switched' ? null : replace ? next : first);
        if (replace) expect(flow.state()).toEqual({ phase: 'preview', preview: pending });
        if (reason === 'offline') expect(flow.state().phase).toBe('error');
        expect(router.navigate).not.toHaveBeenCalled();
        expect(api.acceptInvitation).not.toHaveBeenCalled();
        expect(api.declineInvitation).not.toHaveBeenCalled();
      } finally { page.ngOnDestroy(); }
    });

  it.each(['left', 'different session', 'accepting', 'declining', 'expired', 'new invitation', 'opening'])
    ('never replays a decision or supersedes a newer flow on resume (%s)', async reason => {
      const f = existingShare(true);
      f.page.ngOnInit();
      let opening: Promise<void> | undefined;
      try {
        if (reason === 'opening') opening = f.page.openDevice();
        if (reason === 'expired') f.preview.expiresAt = 1;
        f.active.next(false);
        if (reason === 'left') f.page.ionViewWillLeave();
        if (reason === 'different session') f.data.sessionEpoch++;
        if (reason === 'accepting' || reason === 'declining') f.flow.state.set({ phase: reason, preview: f.preview });
        if (reason === 'new invitation') f.flow.state.set({ phase: 'preview', preview: { ...f.preview, invitationId: 'another' } });
        f.active.next(true);
        expect(f.flow.refresh).not.toHaveBeenCalled();
        expect(f.flow.accept).not.toHaveBeenCalled();
        expect(f.flow.decline).not.toHaveBeenCalled();
        await opening;
      } finally { f.page.ngOnDestroy(); }
    });

  it.each(['active', 'revoked', 'stale', 'offline'])('reopens accepted invitations only through current catalog (%s)', async reason => {
    const f = existingShare();
    f.flow.state.set({ phase: 'preview', preview: { ...f.preview, state: 'accepted', expiresAt: 1 } });
    if (reason === 'revoked') f.data.share.received[0].share.state = 'revoked';
    if (reason === 'stale') f.data.share.received[0].share.version--;
    if (reason === 'offline') f.users.getAllInfo.mockResolvedValueOnce(false);
    await f.page.openDevice();
    expect(f.users.getAllInfo).toHaveBeenCalledOnce();
    expect(f.nav.navigateForward).toHaveBeenCalledTimes(reason === 'active' ? 1 : 0);
    expect(f.flow.clear).toHaveBeenCalledTimes(reason === 'active' ? 1 : 0);
    expect(f.flow.accept).not.toHaveBeenCalled();
    expect(f.flow.decline).not.toHaveBeenCalled();
    if (reason !== 'active') expect(f.page.openError).toBeTruthy();
  });

  function existingShare(targeted = false) {
    const f = fixture();
    const preview = { state: 'pending', targeted, expiresAt: Date.now() + 60_000,
      logicalDeviceId: f.result.logicalDeviceId, currentShare: { ...f.result.share } };
    f.flow.state.set({ phase: 'preview', preview });
    return { ...f, preview };
  }

  it.each([false, true])('opens an existing grant without consuming a pending invitation (targeted=%s)', async targeted => {
    const f = existingShare(targeted);
    await f.page.openDevice();
    expect(f.users.getAllInfo).toHaveBeenCalledOnce();
    expect(f.nav.navigateForward).toHaveBeenCalledExactlyOnceWith(['/device', 'device-one'], { replaceUrl: true });
    expect(f.flow.clear).toHaveBeenCalledOnce();
    expect(f.flow.accept).not.toHaveBeenCalled();
    expect(f.flow.decline).not.toHaveBeenCalled();
  });

  it.each(['offline', 'replaced', 'older', 'revoked', 'wrong-card', 'cancelled'])('does not claim the invitation on existing device entry failure (%s)', async reason => {
    const f = existingShare();
    const grant = f.data.share.received[0].share;
    if (reason === 'offline') f.users.getAllInfo.mockResolvedValueOnce(false);
    if (reason === 'replaced') grant.shareId = f.data.getDevice().data.shareId = 'different-grant';
    if (reason === 'older') grant.version--;
    if (reason === 'revoked') grant.state = 'revoked';
    if (reason === 'wrong-card') f.data.getDevice().data.shareId = 'another-card';
    if (reason === 'cancelled') f.nav.navigateForward.mockResolvedValueOnce(false);
    await f.page.openDevice();
    expect(f.page.openError).toBeTruthy();
    expect(f.page.openError).not.toContain('已领取');
    expect(f.nav.navigateForward).toHaveBeenCalledTimes(reason === 'cancelled' ? 1 : 0);
    expect(f.flow.clear).not.toHaveBeenCalled();
    expect(f.flow.accept).not.toHaveBeenCalled();
    expect(f.flow.decline).not.toHaveBeenCalled();
  });

  it.each(['account', 'new-preview', 'left'])('ignores stale existing grant reads and blocks competing taps (%s)', async reason => {
    const f = existingShare(true);
    let finish!: (done: boolean) => void;
    f.users.getAllInfo.mockReturnValueOnce(new Promise(done => { finish = done; }));
    const entry = f.page.openDevice();
    expect(f.page.opening).toBe(true);
    await f.page.accept(); await f.page.decline(); await f.page.openDevice();
    if (reason === 'account') f.data.sessionEpoch++;
    if (reason === 'new-preview') f.flow.state.set({ phase: 'preview', preview: { ...f.preview } });
    if (reason === 'left') f.page.ionViewWillLeave();
    finish(true); await entry;
    expect(f.users.getAllInfo).toHaveBeenCalledOnce();
    expect(f.nav.navigateForward).not.toHaveBeenCalled();
    expect(f.flow.clear).not.toHaveBeenCalled();
    expect(f.flow.accept).not.toHaveBeenCalled();
    expect(f.flow.decline).not.toHaveBeenCalled();
    expect(f.page.opening).toBe(false);
    expect(f.page.openError).toBe('');
  });

  it('requires a current pending preview and an active grant for direct entry', async () => {
    const f = existingShare();
    f.preview.currentShare.state = 'revoked';
    await f.page.openDevice();
    f.preview.currentShare.state = 'active';
    f.flow.state.set({ phase: 'accepting', preview: f.preview });
    await f.page.openDevice();
    f.flow.state.set({ phase: 'preview', preview: { ...f.preview, expiresAt: 1 } });
    await f.page.openDevice();
    expect(f.users.getAllInfo).not.toHaveBeenCalled();
    expect(f.nav.navigateForward).not.toHaveBeenCalled();
    expect(f.flow.accept).not.toHaveBeenCalled();
  });

  it('opens the existing device page after directory refresh and does not put proof in the route', async () => {
    const f = fixture(); await f.page.accept();
    expect(f.users.getAllInfo).toHaveBeenCalledOnce();
    expect(f.nav.navigateForward).toHaveBeenCalledWith(['/device', 'device-one'], { replaceUrl: true });
    expect(f.flow.clear).toHaveBeenCalledOnce();
  });
  it('retries opening a committed share without accepting again after inventory failure', async () => {
    const f = fixture(); f.users.getAllInfo.mockResolvedValueOnce(false);
    await f.page.accept(); expect(f.nav.navigateForward).not.toHaveBeenCalled();
    expect(f.page.openError).toContain('已领取');
    await f.page.openDevice(); expect(f.flow.accept).toHaveBeenCalledOnce();
    expect(f.nav.navigateForward).toHaveBeenCalledOnce();
  });
  it.each(['unavailable', 'empty', 'confirmed'])('does not enter a cached card when the owner directory fails (shares %s)', async shares => {
    const f = fixture();
    const data = new DataService();
    vi.spyOn(data, 'auth', 'get').mockReturnValue({ uuid: 'receiver', accessToken: 'test' } as any);
    const entry = { ...f.data.share.received[0], name: 'Lamp', tenantId: 'lab', deviceType: 'ble', cloudEnabled: true,
      cloudReachable: null, cloudLastSeenAt: null, manifestRevision: null, manifestFingerprint: null, manifestUpdatedAt: null,
      share: { ...f.result.share, role: 'viewer', commandEndpointKeys: null, createdAt: 1, updatedAt: 2 } };
    const http = { get: (url: string) => {
      if (url === API.AUTH.ME) return of({ data: { id: 'receiver' } });
      if (url === API.DEVICE_V2.LIST) return throwError(() => new Error('directory unavailable'));
      if (url === API.ACCOUNT.REGIONS) return of({ data: { revision: 0, order: [], rooms: {} } });
      if (shares === 'unavailable') return throwError(() => new Error('shares unavailable'));
      return of(new HttpResponse({ body: { status: 200, data: { devices: shares === 'confirmed' ? [entry] : [] } } }));
    } };
    const users = new UserService(http as any, data, { hideLoading: vi.fn() } as any);
    data.loadGatewayData({ id: 'receiver' } as any, [], [entry], false);
    const page = new ShareInvitationPage(f.flow as any, users, data, f.nav as any, f.route as any, f.router as any);
    await page.accept();
    if (shares === 'empty') expect(data.device.list).toEqual([]);
    else expect(data.getDevice('device-one')?.data.shareId).toBe('grant-a');
    expect(data.deviceLoadError.value).toBeInstanceOf(Error);
    expect(f.nav.navigateForward).not.toHaveBeenCalled();
    expect(page.openError).toContain('未刷新');
    expect(f.flow.clear).not.toHaveBeenCalled();
  });
  it.each(['replaced', 'older', 'revoked', 'owner', 'wrong-card'])('refuses invalid grant context (%s) even for the same device', async mode => {
    const f = fixture();
    const grant = f.data.share.received[0].share, card = f.data.getDevice();
    if (mode === 'replaced') card.data.shareId = grant.shareId = 'grant-b';
    if (mode === 'older') grant.version--;
    if (mode === 'revoked') grant.state = 'revoked';
    if (mode === 'owner') card.config.isShared = false;
    if (mode === 'wrong-card') card.data.shareId = 'older-card';
    await f.page.accept();
    expect(f.nav.navigateForward).not.toHaveBeenCalled();
    expect(f.flow.clear).not.toHaveBeenCalled();
    expect(f.page.openError).toContain('分享');
  });
  it('keeps a committed share when navigation is cancelled, then opens a newer version without accepting twice', async () => {
    const f = fixture();
    f.nav.navigateForward.mockResolvedValueOnce(false);
    await f.page.accept();
    expect(f.flow.clear).not.toHaveBeenCalled();
    expect(f.page.openError).toContain('重试');
    f.data.share.received[0].share.version++;
    await f.page.openDevice();
    expect(f.flow.accept).toHaveBeenCalledOnce();
    expect(f.nav.navigateForward).toHaveBeenCalledTimes(2);
    expect(f.nav.navigateForward).toHaveBeenLastCalledWith(['/device', 'device-one'], { replaceUrl: true });
    expect(f.flow.clear).toHaveBeenCalledOnce();
  });
  it('does not replace a successor invitation with an older directory error', async () => {
    const f = fixture();
    let reject!: (error: Error) => void;
    f.users.getAllInfo.mockReturnValueOnce(new Promise((_, fail) => { reject = fail; }));
    f.flow.state.set({ phase: 'accepted', result: f.result });
    const pending = f.page.openDevice();
    f.flow.state.set({ phase: 'accepted', result: { ...f.result } });
    expect(f.page.opening).toBe(false);
    await f.page.openDevice();
    reject(new Error('old response'));
    await pending;
    expect(f.page.openError).toBe('');
    expect(f.nav.navigateForward).toHaveBeenCalledOnce();
  });
  it('does not enter a different invitation that was accepted while a prior acceptance was pending', async () => {
    const f = fixture();
    f.flow.state.set({ phase: 'preview', preview: { invitationId: 'first' } });
    f.flow.accept.mockImplementationOnce(async () => {
      f.flow.state.set({ phase: 'accepted', result: f.result, preview: { invitationId: 'second' } });
    });
    await f.page.accept();
    expect(f.users.getAllInfo).not.toHaveBeenCalled();
    expect(f.nav.navigateForward).not.toHaveBeenCalled();
  });
  it('does not navigate for a revoked result or a late old-account refresh', async () => {
    const f = fixture(); f.result.share.state = 'revoked';
    await f.page.accept(); expect(f.users.getAllInfo).not.toHaveBeenCalled();
    f.result.share.state = 'active'; let resolve!: (v: boolean) => void;
    f.users.getAllInfo.mockReturnValue(new Promise(done => { resolve = done; }));
    const task = f.page.openDevice(); f.data.sessionEpoch++; resolve(true); await task;
    expect(f.nav.navigateForward).not.toHaveBeenCalled();
  });
  it('does not reopen the device if acceptance finishes during the back transition', async () => {
    const f = fixture();
    let resolve!: () => void;
    f.flow.accept.mockImplementationOnce(async () => {
      await new Promise<void>(done => { resolve = done; });
      f.flow.state.set({ phase: 'accepted', result: f.result });
    });
    f.page.ionViewWillEnter();
    const pending = f.page.accept();
    f.page.ionViewWillLeave();
    resolve();
    await pending;
    expect(f.users.getAllInfo).not.toHaveBeenCalled();
    expect(f.nav.navigateForward).not.toHaveBeenCalled();
    expect(f.flow.clear).not.toHaveBeenCalled();
    f.page.ionViewDidLeave();
    expect(f.flow.clear).toHaveBeenCalledOnce();
  });

  it('ignores the directory response during page exit, then allows a fresh entry', async () => {
    const f = fixture();
    let resolve!: (value: boolean) => void;
    f.users.getAllInfo.mockReturnValueOnce(new Promise(done => { resolve = done; }));
    f.flow.state.set({ phase: 'accepted', result: f.result });
    f.page.ionViewWillEnter();
    const read = f.page.openDevice();
    f.page.ionViewWillLeave();
    resolve(true);
    await read;
    await f.page.openDevice();
    expect(f.users.getAllInfo).toHaveBeenCalledOnce();
    expect(f.nav.navigateForward).not.toHaveBeenCalled();
    expect(f.page.opening).toBe(false);
    f.page.ionViewWillEnter();
    await f.page.openDevice();
    expect(f.nav.navigateForward).toHaveBeenCalledOnce();
    expect(f.flow.accept).not.toHaveBeenCalled();
  });

  it('preserves pending input for login, but clears it when otherwise leaving the confirmation page', () => {
    const f = fixture();
    Object.assign(f.flow, { code: 'A'.repeat(43) });
    f.page.login(); f.page.ionViewDidLeave();
    expect(f.nav.navigateForward).toHaveBeenCalledExactlyOnceWith('/login');
    expect(f.flow.clear).not.toHaveBeenCalled();
    f.page.ionViewWillEnter(); f.page.ionViewDidLeave(); expect(f.flow.clear).toHaveBeenCalledOnce();
  });

  it('does not retain a pasted code after a cancelled login transition followed by back', async () => {
    const f = fixture();
    f.nav.navigateForward.mockResolvedValueOnce(false);
    await f.page.login();
    f.page.ionViewDidLeave();
    expect(f.flow.clear).toHaveBeenCalledOnce();
  });

  it('preserves the explicit return flow for a pre-existing code route', async () => {
    const f = fixture(), code = 'A'.repeat(43);
    f.route.snapshot.paramMap.get.mockReturnValue(code);
    Object.assign(f.flow, { code });
    await f.page.login();
    expect(f.nav.navigateForward).toHaveBeenCalledExactlyOnceWith('/login', { queryParams: { returnInvitation: code } });
  });

  it('does not clear a successor invitation during the old page transition', () => {
    const f = fixture();
    f.router.url = '/share-invitation/' + 'B'.repeat(43);
    f.page.ionViewDidLeave();
    expect(f.flow.clear).not.toHaveBeenCalled();
  });

  it('uses the routed invitation through the common preview flow and rejects invalid input', () => {
    const f = fixture(), code = 'A'.repeat(43);
    f.route.snapshot.paramMap.get.mockReturnValue(code);
    f.page.ionViewWillEnter();
    expect(f.flow.stage).toHaveBeenCalledWith(code);
    expect(f.flow.refresh).toHaveBeenCalledOnce();
    expect(f.flow.accept).not.toHaveBeenCalled();
    f.flow.stage.mockReturnValue(false);
    f.page.ionViewWillEnter();
    expect(f.flow.clear).toHaveBeenCalledOnce();
  });
});
