import { Subject } from 'rxjs';
import { DeviceV2ShareInvitationService } from './device-v2-share-invitation.service';
import { ViewService } from './view.service';
import { LoginPage } from '../../sections/login/login';

describe('share entry routing', () => {
  it('routes notification IDs to the existing message page, never directly to an invitation', () => {
    const router = { navigate: vi.fn() };
    const context = { router, ngzone: { run: (work: () => void) => work() } };
    (ViewService.prototype as any).openMessageFromLink.call(context, 'message-1');
    expect(router.navigate).toHaveBeenCalledWith(['/message'], {
      queryParams: { messageId: 'message-1' }, replaceUrl: true,
    });
  });
  const code = 'A'.repeat(43), other = 'B'.repeat(42) + 'A';
  function nativeLink(signedIn = true) {
    const data = { auth: signedIn ? { uuid: 'sample' } : null, isAuthCommitted: signedIn,
      sessionEpoch: 1, authDataChanged: new Subject<void>() };
    const api = { previewInvitation: vi.fn().mockResolvedValue({ state: 'pending' }), acceptInvitation: vi.fn() };
    const flow = new DeviceV2ShareInvitationService(data as never, api as never);
    const router = { url: '/home/device', navigate: vi.fn().mockResolvedValue(true) };
    const context = { shareInvitation: flow, router, ngzone: { run: (work: () => void) => work() }, openDeviceFromLink: vi.fn() };
    const open = (url: string) => ViewService.prototype['openAppLink'].call(context, url);
    return { api, flow, router, open };
  }

  it('keeps a native proof out of the router and defers preview to arrival with no automatic acceptance', async () => {
    const { api, flow, router, open } = nativeLink();
    open('https://untrusted.example/share/' + code);
    expect(flow.hasPending).toBe(false);
    open('diandeng://share/' + code);
    open('diandeng://share/' + code);
    expect(router.navigate).toHaveBeenCalledExactlyOnceWith(['/share-invitation'], { replaceUrl: true });
    expect(JSON.stringify(router.navigate.mock.calls)).not.toContain(code);
    expect(api.previewInvitation).not.toHaveBeenCalled();
    await flow.refresh();
    open('diandeng://share/' + other);
    expect(flow.code).toBe(code);
    expect(api.previewInvitation).toHaveBeenCalledExactlyOnceWith(code);
    expect(api.acceptInvitation).not.toHaveBeenCalled();
  });

  it.each(['cancel', 'error'])('releases a blocked native link on %s so paste still works', async outcome => {
    const { api, flow, router, open } = nativeLink();
    if (outcome === 'cancel') router.navigate.mockResolvedValueOnce(false);
    else router.navigate.mockRejectedValueOnce(new Error('cancelled'));
    open('diandeng://share/' + code);
    await Promise.resolve();
    expect(flow.hasPending).toBe(false);
    expect(flow.preparePastedInvitation(other)).toBeTypeOf('function');
    expect(api.previewInvitation).not.toHaveBeenCalled();
    expect(api.acceptInvitation).not.toHaveBeenCalled();
  });

  it('leaves a newer confirmation intact when the earlier navigation cancels late', async () => {
    const { api, flow, router, open } = nativeLink();
    let cancel!: (opened: boolean) => void;
    router.navigate.mockReturnValueOnce(new Promise<boolean>(resolve => { cancel = resolve; }));
    open('diandeng://share/' + code);
    flow.clear();
    flow.preparePastedInvitation(other);
    cancel(false);
    await Promise.resolve();
    expect(flow.code).toBe(other);
    expect(api.previewInvitation).not.toHaveBeenCalled();
  });

  it('keeps an explicit anonymous native link at the login prompt and rejects a bare native code', async () => {
    const { api, flow, open } = nativeLink(false);
    expect(flow.preparePastedInvitation(code, 'native')).toBeUndefined();
    open('diandeng://share/' + code);
    await flow.refresh();
    expect(flow.state().phase).toBe('login');
    expect(flow.code).toBe(code);
    expect(api.previewInvitation).not.toHaveBeenCalled();
    expect(api.acceptInvitation).not.toHaveBeenCalled();
  });

  it('can preview a link on an already mounted empty invitation page without replacing pending work', async () => {
    const { api, flow, router, open } = nativeLink();
    router.url = '/share-invitation';
    open('diandeng://share/' + code);
    await Promise.resolve();
    open('diandeng://share/' + other);
    expect(router.navigate).not.toHaveBeenCalled();
    expect(flow.code).toBe(code);
    expect(api.previewInvitation).toHaveBeenCalledExactlyOnceWith(code);
    expect(api.acceptInvitation).not.toHaveBeenCalled();
  });
  it('returns a successful login to the pending confirmation, otherwise preserves the normal home route', () => {
    const navCtrl = { navigateRoot: vi.fn() }, shareInvitation = { hasPending: true };
    const route = { snapshot: { queryParamMap: { get: () => null } } };
    (LoginPage.prototype as any).returnAfterLogin.call({ navCtrl, shareInvitation, route });
    expect(navCtrl.navigateRoot).toHaveBeenLastCalledWith('/share-invitation');
    shareInvitation.hasPending = false;
    (LoginPage.prototype as any).returnAfterLogin.call({ navCtrl, shareInvitation, route });
    expect(navCtrl.navigateRoot).toHaveBeenLastCalledWith('/');
  });
});
