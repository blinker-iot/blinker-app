import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { HttpResponse } from '@angular/common/http';
import { ShareManagerPage } from './share-manager.page';
import { DeviceSharePage } from '../device-share/device-share';
import { ShareInvitationPage } from '../share-invitation/share-invitation.page';
import { DeviceV2ShareInvitationService } from '../../../core/services/device-v2-share-invitation.service';
import { DataService } from '../../../core/services/data.service';
import { installConsole } from '../../../core/services/device-console.service';
import { DeviceV2SharingService } from '../../../core/services/device-v2-sharing.service';
import { BehaviorSubject, of, Subject, TimeoutError } from 'rxjs';
import { type DeviceV2ReceivedDevice, GatewayHttpError } from '../../../core/model/response.model';
import { API } from '../../../configs/api.config';
import { loadDeviceCatalog, removeDeviceCatalog } from '../../../core/device-v2/device-catalog-cache';
import { environment } from 'src/environments/environment';
import { cloudBetaCapabilities, localCapabilities } from 'src/environments/deployment';

describe('ShareManagerPage input and inventory', () => {
  const originalDeployment = environment.deployment;
  const originalWebBase = environment.consoleWebBaseUrl;
  beforeEach(() => { environment.deployment = localCapabilities; });
  afterEach(() => { environment.deployment = originalDeployment; environment.consoleWebBaseUrl = originalWebBase; });
  const overview = JSON.parse(readFileSync(resolve('public/i18n/zh_cn/zh_cn.json'), 'utf8')).SHARE_OVERVIEW;
  const language = {
    instant: (key: string, args?: { name: string }) => overview[key.split('.')[1]].replace('{{name}}', args?.name ?? ''),
  };

  function fixture(inventory?: DataService, router?: any, flow?: DeviceV2ShareInvitationService) {
    const sharing = { watchOwnerChanges: vi.fn(), acceptInvitation: vi.fn(), leaveShare: vi.fn(), listReceived: vi.fn().mockResolvedValue([]), listDevice: vi.fn(),
      listPendingInvitations: vi.fn().mockResolvedValue({ items: [], nextCursor: null }) };
    const data: any = inventory ?? Object.defineProperties(new DataService(), {
      auth: { value: { uuid: 'reader', accessToken: 'test-access' }, writable: true },
      sessionEpoch: { value: 1, writable: true },
    });
    const users = { getAllInfo: vi.fn().mockResolvedValue(true) };
    const notices = { showToast: vi.fn() };
    const alerts = { create: vi.fn().mockImplementation(async ({ inputs }) => ({
      present: async () => {}, dismiss: async () => true, remove: vi.fn(),
      onDidDismiss: () => inputs ? new Promise(() => {}) : Promise.resolve({ role: 'confirm' }),
    })) };
    const abandon = vi.fn();
    const invitation = { stage: vi.fn(), preparePastedInvitation: vi.fn().mockReturnValue(abandon), prepareDirectedInvitation: vi.fn().mockReturnValue(abandon) };
    const nav = { navigateForward: vi.fn().mockResolvedValue(true) };
    const bookmarks = { load: vi.fn(), remove: vi.fn() };
    const active = new BehaviorSubject(true), cd = { markForCheck: vi.fn() };
    const page = new ShareManagerPage(sharing as any, data, users as any, alerts as any, notices as any,
      (flow ?? invitation) as any, nav as any, bookmarks as any, cd as any, language as any, router, { active } as any);
    return { page, sharing, data, alerts, invitation, nav, notices, users, active, cd, abandon };
  }
  function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>(done => { resolve = done; });
    return { promise, resolve };
  }
  describe('foreground share manager paste', () => {
    const code = 'A'.repeat(43), invite = 'diandeng://share/' + code;
    function manager() {
      const router = { url: '/share-manager?from=home', currentNavigation: vi.fn() };
      const f = fixture(undefined, router);
      Object.defineProperty(f.data, 'isAuthCommitted', { value: true, writable: true });
      f.page.ngOnInit();
      f.page.ionViewDidEnter();
      return { ...f, router };
    }
    function paste(value = invite, props: Partial<ClipboardEvent> = {}) {
      return {
        isTrusted: true, preventDefault: vi.fn(), clipboardData: { getData: vi.fn(() => value) },
        composedPath: () => [document.body, document], ...props,
      } as unknown as ClipboardEvent;
    }
    it.each(['diandeng://share/', 'diandeng://console/', 'https://example.test/view/s/'])(
      'opens only the preview for a complete %s link', async prefix => {
        const f = manager();
        environment.consoleWebBaseUrl = 'https://example.test/view';
        const event = paste('  ' + prefix + code + '\n');
        try {
          await f.page.onSharePaste(event);
          expect(event.preventDefault).toHaveBeenCalledOnce();
          if (prefix === 'diandeng://share/') {
            expect(f.invitation.preparePastedInvitation).toHaveBeenCalledExactlyOnceWith(code, 'manual');
            expect(f.nav.navigateForward).toHaveBeenCalledExactlyOnceWith('/share-invitation');
          } else {
            expect(f.invitation.preparePastedInvitation).not.toHaveBeenCalled();
            expect(f.nav.navigateForward).toHaveBeenCalledExactlyOnceWith(['/s', code]);
          }
          expect(f.sharing.acceptInvitation).not.toHaveBeenCalled();
        } finally { f.page.ngOnDestroy(); }
      });
    it('ignores prose, bare codes and denied clipboard access, and respects disabled consoles', async () => {
      const f = manager();
      try {
        for (const value of [code, '请查收 ' + invite, invite + '。', invite + ' ' + invite]) {
          const event = paste(value);
          await f.page.onSharePaste(event);
          expect(event.preventDefault).not.toHaveBeenCalled();
        }
        const denied = paste();
        vi.mocked(denied.clipboardData!.getData).mockImplementation(() => { throw new Error('denied'); });
        await f.page.onSharePaste(denied);
        expect(denied.preventDefault).not.toHaveBeenCalled();
        environment.deployment = cloudBetaCapabilities;
        await f.page.onSharePaste(paste('diandeng://console/' + code));
        expect(f.notices.showToast).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('未开放多人查看'));
        expect(f.nav.navigateForward).not.toHaveBeenCalled();
        expect(f.invitation.preparePastedInvitation).not.toHaveBeenCalled();
      } finally { f.page.ngOnDestroy(); }
    });
    it.each(['untrusted', 'handled', 'editor', 'input', 'overlay', 'dialog', 'other route', 'leaving',
      'background', 'account pending', 'invitation pending', 'busy'])('does not read paste data during %s', async reason => {
      const f = manager(), overlay = document.createElement('ion-popover');
      const editor = document.createElement('div');
      editor.setAttribute('contenteditable', 'true');
      const child = editor.appendChild(document.createElement('span'));
      try {
        const event = paste(invite, {
          isTrusted: reason !== 'untrusted', defaultPrevented: reason === 'handled',
          target: reason === 'editor' ? child : document.body,
          composedPath: reason === 'input' ? () => [document.createElement('input')] : undefined,
        });
        if (reason === 'overlay') document.body.appendChild(overlay);
        if (reason === 'dialog') await f.page.showAcceptInvitation();
        if (reason === 'other route') f.router.url = '/share-manager/owned';
        if (reason === 'leaving') f.page.ionViewWillLeave();
        if (reason === 'background') f.active.next(false);
        if (reason === 'account pending') f.data.isAuthCommitted = false;
        if (reason === 'invitation pending') Object.assign(f.invitation, { hasPending: true });
        if (reason === 'busy') Object.assign(f.page, { leaveOperation: { deviceId: 'lamp' } });
        await f.page.onSharePaste(event);
        expect(event.clipboardData!.getData).not.toHaveBeenCalled();
        expect(event.preventDefault).not.toHaveBeenCalled();
        expect(f.nav.navigateForward).not.toHaveBeenCalled();
      } finally { overlay.remove(); f.page.ngOnDestroy(); }
    });
    it('serializes legacy WebView paste with menu taps and suppresses a late cancellation on leaving', async () => {
      const f = manager(), transition = deferred<boolean>();
      const legacy = paste(invite, { composedPath: undefined });
      vi.mocked(legacy.clipboardData!.getData).mockImplementation(type => type === 'Text' ? invite : '');
      f.nav.navigateForward.mockReturnValueOnce(transition.promise);
      try {
        const first = f.page.onSharePaste(legacy);
        await f.page.onSharePaste(paste());
        await f.page.showAcceptInvitation();
        expect(f.nav.navigateForward).toHaveBeenCalledOnce();
        expect(f.alerts.create).not.toHaveBeenCalled();
        f.page.ionViewWillLeave();
        transition.resolve(false);
        await first;
        expect(f.abandon).toHaveBeenCalledOnce();
        expect(f.notices.showToast).not.toHaveBeenCalled();
      } finally { f.page.ngOnDestroy(); }
    });
  });

  describe('anonymous invitation return', () => {
    const first = 'A'.repeat(43);
    async function pendingLogin() {
      const data = new DataService();
      const api = { previewInvitation: vi.fn(), acceptInvitation: vi.fn(), declineInvitation: vi.fn() };
      const flow = new DeviceV2ShareInvitationService(data, api as any);
      const f = fixture(data, undefined, flow);
      const router = { url: '/login' };
      const back = vi.fn().mockResolvedValue(true);
      const confirmation = new ShareInvitationPage(flow, f.users as any, data,
        { navigateForward: vi.fn().mockResolvedValue(true), navigateBack: back } as any,
        { snapshot: { paramMap: { get: () => null } } } as any, router as any);
      expect(flow.preparePastedInvitation(first, 'manual')).toBeTypeOf('function');
      confirmation.ionViewWillEnter();
      await confirmation.login();
      confirmation.ionViewDidLeave();
      expect(flow.state().phase).toBe('login');
      return { ...f, flow, api, confirmation, router };
    }

    it.each(['back', 'cancel'])('resumes once on double click and permits a different paste after %s', async exit => {
      const f = await pendingLogin(), nav = deferred<boolean>();
      f.nav.navigateForward.mockReturnValueOnce(nav.promise);
      const opening = f.page.showAcceptInvitation();
      await f.page.showAcceptInvitation();
      nav.resolve(true);
      await opening;
      expect(f.nav.navigateForward).toHaveBeenCalledExactlyOnceWith('/share-invitation');
      expect(f.alerts.create).not.toHaveBeenCalled();
      expect(f.flow.code).toBe(first);
      f.confirmation.ionViewWillEnter();
      if (exit === 'cancel') await f.confirmation.cancel();
      f.router.url = '/share-manager';
      f.confirmation.ionViewDidLeave();
      expect(f.flow.hasPending).toBe(false);

      await f.page.showAcceptInvitation();
      const input = document.createElement('input'), second = 'B'.repeat(42) + 'A';
      input.value = 'diandeng://share/' + second;
      await f.alerts.create.mock.calls[0][0].inputs[0].attributes.onInput({ inputType: 'insertFromPaste', target: input });
      expect(f.nav.navigateForward.mock.calls).toEqual([['/share-invitation'], ['/share-invitation']]);
      expect(f.flow.code).toBe(second);
      expect(f.notices.showToast).not.toHaveBeenCalled();
      expect(f.api.previewInvitation).not.toHaveBeenCalled();
      expect(f.api.acceptInvitation).not.toHaveBeenCalled();
      expect(f.api.declineInvitation).not.toHaveBeenCalled();
    });

    it.each(['cancelled', 'rejected'])('keeps the original invitation retryable after navigation is %s', async result => {
      const f = await pendingLogin();
      if (result === 'cancelled') f.nav.navigateForward.mockResolvedValueOnce(false);
      else f.nav.navigateForward.mockRejectedValueOnce(Error('navigation'));
      await f.page.showAcceptInvitation();
      expect(f.flow.code).toBe(first);
      expect(f.alerts.create).not.toHaveBeenCalled();
      expect(f.notices.showToast).toHaveBeenCalledExactlyOnceWith(overview.INVITE_OPEN_FAILED);
      await f.page.showAcceptInvitation();
      expect(f.nav.navigateForward.mock.calls).toEqual([['/share-invitation'], ['/share-invitation']]);
      expect(f.api.previewInvitation).not.toHaveBeenCalled();
    });

    it.each(['leave', 'login'])('drops the old return error after %s', async change => {
      const f = await pendingLogin(), nav = deferred<boolean>();
      f.nav.navigateForward.mockReturnValueOnce(nav.promise);
      const opening = f.page.showAcceptInvitation();
      if (change === 'leave') f.page.ionViewWillLeave();
      else {
        Object.defineProperty(f.data, 'sessionEpoch', { value: f.data.sessionEpoch + 1 });
        Object.defineProperty(f.data, 'auth', { value: { uuid: 'new-reader' } });
        f.data.authDataChanged.next();
      }
      nav.resolve(false);
      await opening;
      expect(f.nav.navigateForward).toHaveBeenCalledOnce();
      expect(f.notices.showToast).not.toHaveBeenCalled();
      expect(f.flow.code).toBe(first);
    });
  });

  async function pasteDialog() {
    const f = fixture(), closing = deferred<void>(), closed = deferred<void>();
    const dismiss = vi.fn(async () => { closing.resolve(); closed.resolve(); return true; });
    f.alerts.create.mockResolvedValueOnce({ present: async () => {}, dismiss,
      onWillDismiss: () => closing.promise, onDidDismiss: () => closed.promise });
    await f.page.showAcceptInvitation();
    const options = f.alerts.create.mock.calls[0][0];
    const attrs = options.inputs[0].attributes;
    const target = document.createElement('input');
    const insert = (value: string, inputType = 'insertFromPaste') => {
      target.value = value;
      return attrs.onInput({ inputType, target });
    };
    return { ...f, insert, attrs, closing, dismiss, confirm: options.buttons[1].handler };
  }
  it.each(['diandeng://share/', 'diandeng://console/', 'https://example.test/view/s/'])(
    'opens the preview on a complete link pasted into the receive dialog via %s', async prefix => {
      environment.consoleWebBaseUrl = 'https://example.test/view';
      const f = await pasteDialog(), code = 'A'.repeat(43);
      await f.insert('  ' + prefix + code + '  ');
      if (prefix === 'diandeng://share/') {
        expect(f.invitation.preparePastedInvitation).toHaveBeenCalledExactlyOnceWith(code, 'manual');
        expect(f.nav.navigateForward).toHaveBeenCalledExactlyOnceWith('/share-invitation');
      } else {
        expect(f.invitation.preparePastedInvitation).not.toHaveBeenCalled();
        expect(f.nav.navigateForward).toHaveBeenCalledExactlyOnceWith(['/s', code]);
      }
      expect(f.dismiss).toHaveBeenCalledOnce();
      expect(f.sharing.acceptInvitation).not.toHaveBeenCalled();
    });
  it('leaves typed links, bare codes and mixed text for the manual button', async () => {
    const f = await pasteDialog(), code = 'A'.repeat(43), link = 'diandeng://share/' + code;
    await f.insert(link, 'insertText');
    await f.insert(code);
    await f.insert('other ' + link);
    expect(f.nav.navigateForward).not.toHaveBeenCalled();
    expect(f.notices.showToast).not.toHaveBeenCalled();
    expect(await f.confirm({ code })).toBe(true);
    expect(f.nav.navigateForward).toHaveBeenCalledOnce();
  });
  it('pairs legacy paste with only its immediate input, serializes navigation and permits retry after failure', async () => {
    vi.useFakeTimers();
    try {
      const f = await pasteDialog(), code = 'A'.repeat(43), link = 'diandeng://share/' + code;
      f.attrs.onPaste({});
      await vi.advanceTimersByTimeAsync(1);
      await f.insert(link, '');
      expect(f.nav.navigateForward).not.toHaveBeenCalled();
      const transition = deferred<boolean>();
      f.nav.navigateForward.mockReturnValueOnce(transition.promise);
      f.attrs.onPaste({});
      const attempt = f.insert(link, '');
      await f.insert(link);
      expect(await f.confirm({ code })).toBe(false);
      expect(f.nav.navigateForward).toHaveBeenCalledOnce();
      transition.resolve(false);
      await attempt;
      expect(f.abandon).toHaveBeenCalledOnce();
      expect(f.dismiss).not.toHaveBeenCalled();
      await f.insert(link);
      expect(f.nav.navigateForward).toHaveBeenCalledTimes(2);
      expect(f.dismiss).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); }
  });
  it.each(['account', 'background', 'leave', 'cancel'])('ignores a late pasted link after %s', async change => {
    const f = await pasteDialog();
    if (change === 'account') f.data.sessionEpoch++;
    if (change === 'background') f.active.next(false);
    if (change === 'leave') f.page.ionViewWillLeave();
    if (change === 'cancel') { f.closing.resolve(); await Promise.resolve(); }
    await f.insert('diandeng://share/' + 'A'.repeat(43));
    expect(f.invitation.preparePastedInvitation).not.toHaveBeenCalled();
    expect(f.nav.navigateForward).not.toHaveBeenCalled();
  });
  it('keeps a pasted read-only link open for correction when the feature is unavailable', async () => {
    environment.deployment = cloudBetaCapabilities;
    const f = await pasteDialog();
    await f.insert('diandeng://console/' + 'A'.repeat(43));
    expect(f.notices.showToast).toHaveBeenCalledWith(expect.stringContaining('未开放多人查看'));
    expect(f.nav.navigateForward).not.toHaveBeenCalled();
    expect(f.dismiss).not.toHaveBeenCalled();
  });
  it('opens the home receive action once, keeps pasted input across renewal and never auto-accepts', async () => {
    const current = { id: 18, trigger: 'imperative', extras: { state: { receiveShare: true, backHref: '/home/device' } } };
    const router = { getCurrentNavigation: () => current };
    const f = fixture(undefined, router);
    const dismiss = vi.fn(async () => true);
    f.alerts.create.mockResolvedValue({ present: async () => {}, dismiss, onDidDismiss: () => new Promise(() => {}) });
    f.page.ngOnInit();
    try {
      f.page.ionViewWillEnter();
      expect(f.page.defaultBackHref).toBe('/home/device');
      expect(f.page.tab).toBe('received');
      expect(f.alerts.create).not.toHaveBeenCalled();
      f.page.ionViewDidEnter();
      await f.page.showAcceptInvitation();
      expect(f.alerts.create).toHaveBeenCalledOnce();
      expect(f.alerts.create.mock.calls[0][0].header).toBe('粘贴分享链接');
      f.data.auth.accessToken = 'renewed';
      f.data.authDataChanged.next();
      expect(dismiss).not.toHaveBeenCalled();
      f.page.ionViewWillLeave();
      expect(dismiss).toHaveBeenCalledOnce();
      current.id++;
      current.trigger = 'popstate';
      f.page.ionViewWillEnter();
      f.page.ionViewDidEnter();
      expect(f.alerts.create).toHaveBeenCalledOnce();
      expect(f.sharing.acceptInvitation).not.toHaveBeenCalled();
      expect(f.invitation.stage).not.toHaveBeenCalled();
    } finally { f.page.ngOnDestroy(); }
  });

  it('rechecks a just-changed member on the first tick without delaying a pending invitation', async () => {
    vi.useFakeTimers();
    const f = fixture(), service = new DeviceV2SharingService({} as any, { active: f.active } as any);
    f.sharing.watchOwnerChanges.mockImplementation(read => service.watchOwnerChanges(read));
    const grant = { state: 'active', version: 4, shareId: 'changed', createdAt: 1, updatedAt: Date.now() };
    f.data.device.list = ['old', 'new', 'pending'];
    f.data.share.byDevice = {
      old: { shares: [{ ...grant, updatedAt: 1 }], invitations: [] },
      new: { shares: [grant], invitations: [] },
      pending: { shares: [], invitations: [{ state: 'pending' }] },
    };
    f.sharing.listDevice.mockImplementation(async id => ({ logicalDeviceId: id, shares: [], invitations: [] }));
    f.page.ionViewDidEnter();
    try {
      await vi.advanceTimersByTimeAsync(5000);
      expect(f.sharing.listDevice).toHaveBeenCalledExactlyOnceWith('pending');
      await vi.advanceTimersByTimeAsync(5000);
      expect(f.sharing.listDevice.mock.calls.flat()).toEqual(['pending', 'new']);
      expect(f.page.activeShareCount('new')).toBe(0);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(f.sharing.listDevice.mock.calls.flat()).toEqual(['pending', 'new', 'old']);
      expect(f.notices.showToast).not.toHaveBeenCalled();
    } finally { f.page.ngOnDestroy(); vi.useRealTimers(); }
  });

  it('limits the faster checks to recent active grants even with future or malformed times', async () => {
    vi.useFakeTimers();
    const f = fixture(), service = new DeviceV2SharingService({} as any, { active: f.active } as any);
    f.sharing.watchOwnerChanges.mockImplementation(read => service.watchOwnerChanges(read));
    const row = { logicalDeviceId: 'owned', invitations: [], shares: [
      { state: 'active', version: 1, shareId: 'new', updatedAt: Date.now() },
      { state: 'active', version: 1, shareId: 'future', updatedAt: Date.now() + 86_400_000 },
      { state: 'active', version: 1, shareId: 'missing' },
    ] };
    f.data.device.list = ['owned'];
    f.data.share.byDevice = { owned: row };
    f.sharing.listDevice.mockResolvedValue(row);
    f.page.ionViewDidEnter();
    try {
      await vi.advanceTimersByTimeAsync(20_000);
      expect(f.sharing.listDevice).toHaveBeenCalledTimes(4);
      await vi.advanceTimersByTimeAsync(19_999);
      expect(f.sharing.listDevice).toHaveBeenCalledTimes(4);
      await vi.advanceTimersByTimeAsync(1);
      expect(f.sharing.listDevice).toHaveBeenCalledTimes(5);
      expect(f.notices.showToast).not.toHaveBeenCalled();
    } finally { f.page.ngOnDestroy(); vi.useRealTimers(); }
  });

  it('checks only visible active owner grants on missed revocation and stops after the last member', async () => {
    vi.useFakeTimers();
    const f = fixture(), service = new DeviceV2SharingService({} as any, { active: f.active } as any);
    f.sharing.watchOwnerChanges.mockImplementation(read => service.watchOwnerChanges(read));
    const grant = { state: 'active', version: 1, shareId: 'reader' };
    f.data.device = { list: ['empty', 'owned', 'received'], dict: { received: { config: { isShared: true } } } };
    f.data.share.byDevice = {
      owned: { shares: [grant], invitations: [] },
      received: { shares: [grant], invitations: [] },
    };
    f.sharing.listDevice.mockResolvedValue({ logicalDeviceId: 'owned', shares: [], invitations: [] });
    f.page.ionViewDidEnter();
    try {
      await vi.advanceTimersByTimeAsync(19_999);
      expect(f.sharing.listDevice).not.toHaveBeenCalled();
      expect(f.page.activeShareCount('owned')).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(f.page.activeShareCount('owned')).toBe(0);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(f.sharing.listDevice).toHaveBeenCalledExactlyOnceWith('owned');
      expect(f.sharing.listReceived).not.toHaveBeenCalled();
      expect(f.sharing.listPendingInvitations).not.toHaveBeenCalled();
      expect(f.notices.showToast).not.toHaveBeenCalled();
    } finally { f.page.ngOnDestroy(); vi.useRealTimers(); }
  });

  it('resumes slow checks when the catalog drops the last unvisited owner in a push sweep', async () => {
    const f = fixture();
    const row = (id: string) => ({
      logicalDeviceId: id, invitations: [], shares: [{ shareId: id, state: 'active', version: 1 }],
    });
    f.data.device.list = ['a', 'b'];
    f.data.share.byDevice = { a: row('a'), b: row('b') };
    f.sharing.listDevice.mockImplementation(async (id: string) => row(id));
    f.page.ngOnInit();
    f.page.ionViewDidEnter();
    try {
      const tick = f.sharing.watchOwnerChanges.mock.calls[0][0];
      await tick(true, () => true); // Only A was reached before the catalog changed.
      f.data.device.list = ['a'];
      delete f.data.share.byDevice.b;
      await f.page.loadShares();
      expect(f.sharing.listDevice.mock.calls.flat()).toEqual(['a', 'a']);
      f.sharing.listDevice.mockResolvedValue({ logicalDeviceId: 'a', invitations: [], shares: [] });
      for (let i = 0; i < 3; i++) await tick(false, () => true);
      expect(f.page.activeShareCount('a')).toBe(1);
      await tick(false, () => true);
      expect(f.page.activeShareCount('a')).toBe(0);
      for (let i = 0; i < 8; i++) await tick(false, () => true);
      expect(f.sharing.listDevice.mock.calls.flat()).toEqual(['a', 'a', 'a']);
      expect(f.notices.showToast).not.toHaveBeenCalled();
    } finally { f.page.ngOnDestroy(); }
  });

  it('rotates active grants without doubling requests or starving pending invitations', async () => {
    const f = fixture();
    f.data.device.list = ['pending', 'a', 'b'];
    const row = (id: string) => ({
      logicalDeviceId: id,
      invitations: id === 'pending' ? [{ state: 'pending' }] : [],
      shares: id === 'pending' ? [] : [{ state: 'active', version: 1, shareId: id }],
    });
    f.data.share.byDevice = { pending: row('pending'), a: row('a'), b: row('b') };
    f.sharing.listDevice.mockImplementation(async (id: string) => row(id));
    f.page.ionViewDidEnter();
    try {
      const tick = f.sharing.watchOwnerChanges.mock.calls[0][0];
      for (let i = 1; i <= 8; i++) {
        await tick(false, () => true);
        expect(f.sharing.listDevice).toHaveBeenCalledTimes(i);
      }
      expect(f.sharing.listDevice.mock.calls.flat()).toEqual([
        'pending', 'pending', 'pending', 'a', 'pending', 'pending', 'pending', 'b',
      ]);
      expect(f.notices.showToast).not.toHaveBeenCalled();
    } finally { f.page.ngOnDestroy(); }
  });

  it('ignores an active-only check completed after a round trip to the received tab', async () => {
    const f = fixture(), delayed = deferred<any>();
    f.data.device.list = ['owned'];
    f.data.share.byDevice = { owned: { shares: [{ shareId: 'one', state: 'active', version: 1 }], invitations: [] } };
    f.sharing.listDevice.mockReturnValueOnce(delayed.promise);
    f.page.ionViewDidEnter();
    try {
      const tick = f.sharing.watchOwnerChanges.mock.calls[0][0];
      for (let i = 0; i < 3; i++) await tick(false, () => true);
      const read = tick(false, () => true);
      expect(f.sharing.listDevice).toHaveBeenCalledOnce();
      f.page.changeTab('received');
      f.page.changeTab('sharing');
      delayed.resolve({ logicalDeviceId: 'owned', shares: [], invitations: [] });
      await read;
      expect(f.page.activeShareCount('owned')).toBe(1);
      expect(f.notices.showToast).not.toHaveBeenCalled();
    } finally { f.page.ngOnDestroy(); }
  });

  it('keeps the default sharing entry and refreshes only pending owners until confirmed acceptance', async () => {
    const f = fixture();
    f.data.device = { list: ['other', 'owned'], dict: { owned: { config: { customName: '书房' } } } };
    const snapshot = (logicalDeviceId: string, accepted = false) => ({ logicalDeviceId,
      invitations: logicalDeviceId === 'owned' && !accepted ? [{ invitationId: 'x', state: 'pending' }] : [],
      shares: accepted ? [{ state: 'active', shareId: 'reader' }] : [],
    });
    f.sharing.listDevice.mockImplementation(async id => snapshot(id));
    f.page.ngOnInit();
    try {
      await f.page.loadShares();
      f.page.ionViewDidEnter();
      expect(f.page.defaultBackHref).toBe('/home/profile');
      expect(f.alerts.create).not.toHaveBeenCalled();
      expect(f.page.activeShareCount('owned')).toBe(0);
      expect(f.page.pendingShareCount('owned')).toBe(1);
      expect(f.page.pendingShareCount('other')).toBe(0);
      const check = f.sharing.watchOwnerChanges.mock.calls[0][0];
      f.sharing.listDevice.mockClear().mockResolvedValue(snapshot('owned', true));
      await check(false, () => true);
      expect(f.sharing.listDevice).toHaveBeenCalledExactlyOnceWith('owned');
      expect(f.page.activeShareCount('owned')).toBe(1);
      expect(f.page.pendingShareCount('owned')).toBe(0);
      expect(f.notices.showToast).toHaveBeenCalledWith(expect.stringContaining('书房'));
      await check(false, () => true);
      expect(f.sharing.listDevice).toHaveBeenCalledOnce();
      expect(f.notices.showToast).toHaveBeenCalledOnce();
      expect(f.sharing.listReceived).toHaveBeenCalledOnce();
    } finally { f.page.ngOnDestroy(); }
  });

  it.each(['transition', 'loading'])('keeps an owner hint during %s with the actual watcher and no pending link', async phase => {
    vi.useFakeTimers();
    const f = fixture(), first = deferred<any>();
    const messageIds$ = new Subject<string>(), inboxRecovered$ = new Subject<() => boolean>();
    const service = new DeviceV2SharingService({} as any, undefined, { messageIds$, inboxRecovered$ } as any);
    f.sharing.watchOwnerChanges.mockImplementation(read => service.watchOwnerChanges(read));
    f.data.device.list = ['owned'];
    const empty = { logicalDeviceId: 'owned', invitations: [], shares: [] };
    f.sharing.listDevice.mockReturnValueOnce(first.promise).mockResolvedValue(empty);
    try {
      f.page.ngOnInit();
      f.page.ionViewWillEnter();
      if (phase === 'transition') messageIds$.next('share-event');
      f.page.ionViewDidEnter();
      if (phase === 'loading') inboxRecovered$.next(() => true);
      await vi.advanceTimersByTimeAsync(350);
      expect(f.sharing.watchOwnerChanges).toHaveBeenCalledOnce();
      expect(f.sharing.listDevice).toHaveBeenCalledOnce();
      first.resolve({ ...empty, shares: [{ shareId: 'prior', state: 'active', version: 1 }] });
      await vi.advanceTimersByTimeAsync(10000);
      expect(f.sharing.listDevice).toHaveBeenCalledTimes(2);
      expect(f.page.activeShareCount('owned')).toBe(0);
      expect(f.sharing.listReceived).toHaveBeenCalledOnce();
      expect(f.notices.showToast).not.toHaveBeenCalled();
      f.page.ionViewWillLeave();
      messageIds$.next('after-leave');
      await vi.advanceTimersByTimeAsync(10000);
      expect(f.sharing.listDevice).toHaveBeenCalledTimes(2);
    } finally { f.page.ngOnDestroy(); vi.useRealTimers(); }
  });

  it.each(['before sweep', 'during sweep'])('announces the confirmed join once when an auth renewal wins %s', async timing => {
    vi.useFakeTimers();
    const f = fixture(), push = new Subject<string>(), delayed = deferred<any>();
    const service = new DeviceV2SharingService({} as any, { active: f.active } as any,
      { messageIds$: push, inboxRecovered$: new Subject() } as any);
    f.sharing.watchOwnerChanges.mockImplementation(read => service.watchOwnerChanges(read));
    f.data.device = { list: ['owned'], dict: { owned: { config: { customName: '花房' } } } };
    const waiting = { logicalDeviceId: 'owned', invitations: [{ invitationId: 'i', state: 'pending' }], shares: [] };
    const joined = { logicalDeviceId: 'owned', invitations: [], shares: [{ shareId: 'reader', state: 'active', version: 1 }] };
    f.sharing.listDevice.mockResolvedValueOnce(waiting).mockReturnValueOnce(delayed.promise).mockResolvedValue(joined);
    try {
      f.page.ngOnInit(); f.page.ionViewWillEnter(); f.page.ionViewDidEnter();
      await vi.advanceTimersByTimeAsync(0);
      expect(f.page.pendingShareCount('owned')).toBe(1);
      f.data.auth.accessToken = 'renewed';
      f.data.authDataChanged.next();
      push.next('accepted');
      await vi.advanceTimersByTimeAsync(timing === 'before sweep' ? 100 : 400);
      expect(f.notices.showToast).not.toHaveBeenCalled();
      delayed.resolve(joined);
      await vi.advanceTimersByTimeAsync(0);
      expect(f.page.activeShareCount('owned')).toBe(1);
      expect(f.notices.showToast).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('花房'));
      await vi.advanceTimersByTimeAsync(15_000);
      expect(f.sharing.listDevice).toHaveBeenCalledTimes(3);
      expect(f.notices.showToast).toHaveBeenCalledOnce();
    } finally { f.page.ngOnDestroy(); vi.useRealTimers(); }
  });

  it.each(['initial', 'failed', 'removed', 'account', 'pause', 'tab', 'leave'])(
    'does not infer a new acceptance during an automatic reload after %s', async mode => {
      const f = fixture();
      const waiting = { logicalDeviceId: 'owned', invitations: [{ invitationId: 'i', state: 'pending' }], shares: [] };
      const joined = { logicalDeviceId: 'owned', invitations: [], shares: [{ shareId: 'reader', state: 'active', version: 1 }] };
      f.data.device.list = ['owned'];
      f.data.share.byDevice = { owned: waiting };
      f.page.ngOnInit(); f.page.ionViewDidEnter();
      try {
        if (mode !== 'initial') {
          f.sharing.listDevice.mockResolvedValueOnce(waiting);
          await f.page.loadShares();
        }
        const delayed = deferred<void>();
        f.sharing.listDevice.mockImplementationOnce(async () => {
          await delayed.promise;
          if (mode === 'failed') throw Error('offline');
          return mode === 'removed' ? { ...waiting, invitations: [] } : joined;
        });
        const loading = f.page.loadShares();
        if (mode === 'account') f.data.sessionEpoch++;
        if (mode === 'pause') { f.active.next(false); f.active.next(true); }
        if (mode === 'tab') { f.page.changeTab('received'); f.page.changeTab('sharing'); }
        if (mode === 'leave') f.page.ionViewWillLeave();
        delayed.resolve();
        await loading;
        if (mode === 'failed') expect(f.page.loadError).toBe(overview.PARTIAL);
        expect(f.notices.showToast).not.toHaveBeenCalled();
      } finally { f.page.ngOnDestroy(); }
    });

  it.each(['accepted', 'offline', 'pause', 'account'])('bounds a failed owner poll through expiry (%s)', async mode => {
    vi.useFakeTimers();
    const f = fixture();
    const service = new DeviceV2SharingService({} as any, { active: f.active } as any);
    f.sharing.watchOwnerChanges.mockImplementation(read => service.watchOwnerChanges(read));
    f.data.device.list = ['owned', 'unrelated'];
    const row = { logicalDeviceId: 'owned', invitations: [], shares: [] };
    f.data.share.byDevice = { owned: { ...row, invitations: [{ state: 'pending', expiresAt: Date.now() + 9000 }] } };
    f.sharing.listDevice.mockRejectedValueOnce(Error('offline'));
    if (mode === 'offline') f.sharing.listDevice.mockRejectedValue(Error('offline'));
    else f.sharing.listDevice.mockResolvedValue({ ...row, shares: [{ shareId: 'member', state: 'active', version: 1 }] });
    f.page.ionViewDidEnter();
    try {
      await vi.advanceTimersByTimeAsync(9001);
      expect(f.page.pendingShareCount('owned')).toBe(0);
      expect(f.page.loadError).toBe(overview.PARTIAL);
      expect(f.notices.showToast).not.toHaveBeenCalled();
      if (mode === 'account') f.data.sessionEpoch++;
      if (mode === 'pause') f.active.next(false);
      await vi.advanceTimersByTimeAsync(180000);
      // The accepted member stays active from t=15s until t=189s (eight slow checks).
      expect(f.sharing.listDevice).toHaveBeenCalledTimes(mode === 'accepted' ? 2 + 8 : mode === 'offline' ? 3 : 1);
      expect(f.sharing.listDevice).not.toHaveBeenCalledWith('unrelated');
      expect(f.page.activeShareCount('owned')).toBe(mode === 'accepted' ? 1 : 0);
      expect(f.notices.showToast).toHaveBeenCalledTimes(mode === 'accepted' ? 1 : 0);
      if (mode === 'accepted') expect(f.page.loadError).toBe('');
    } finally { f.page.ngOnDestroy(); vi.useRealTimers(); }
  });

  it('preserves the last regular pending check when another device recovers just before it', async () => {
    vi.useFakeTimers();
    const f = fixture();
    const service = new DeviceV2SharingService({} as any, { active: f.active } as any);
    f.sharing.watchOwnerChanges.mockImplementation(read => service.watchOwnerChanges(read));
    const row = { logicalDeviceId: 'owned', invitations: [], shares: [] };
    f.data.device.list = ['owned'];
    f.data.share.byDevice = { owned: { ...row, invitations: [{ state: 'pending', expiresAt: Date.now() + 9000 }] } };
    f.sharing.listDevice.mockRejectedValue(Error('offline'));
    f.page.ionViewDidEnter();
    try {
      await vi.advanceTimersByTimeAsync(189000); // Next regular poll at t=190s.
      const other = { logicalDeviceId: 'another', invitations: [], shares: [] };
      f.data.device.list = ['owned', 'another'];
      f.data.share.byDevice.another = { ...other, invitations: [{ state: 'pending', expiresAt: Date.now() + 2000 }] };
      f.sharing.listDevice.mockResolvedValueOnce(row).mockResolvedValueOnce({
        ...other, shares: [{ shareId: 'confirmed', state: 'active', version: 1 }],
      });
      window.dispatchEvent(new Event('online'));
      await vi.advanceTimersByTimeAsync(1001);
      expect(f.sharing.listDevice.mock.calls.slice(-2)).toEqual([['owned'], ['another']]);
      expect(f.page.activeShareCount('another')).toBe(1);
    } finally { f.page.ngOnDestroy(); vi.useRealTimers(); }
  });

  it('recovers the first accepted member on online after expired invitation retries are exhausted', async () => {
    vi.useFakeTimers();
    const f = fixture();
    const service = new DeviceV2SharingService({} as any, { active: f.active } as any);
    f.sharing.watchOwnerChanges.mockImplementation(read => service.watchOwnerChanges(read));
    f.data.device.list = ['owned', 'unrelated'];
    const row = { logicalDeviceId: 'owned', invitations: [], shares: [] };
    f.data.share.byDevice = { owned: { ...row, invitations: [{ state: 'pending', expiresAt: Date.now() + 9000 }] } };
    f.sharing.listDevice.mockRejectedValue(Error('offline'));
    f.page.ngOnInit();
    f.page.ionViewDidEnter();
    try {
      await vi.advanceTimersByTimeAsync(189001);
      expect(f.sharing.listDevice.mock.calls).toEqual([['owned'], ['owned'], ['owned']]);
      expect(f.page.pendingShareCount('owned')).toBe(0);
      expect(f.page.activeShareCount('owned')).toBe(0);
      expect(f.page.loadError).toBe(overview.PARTIAL);
      expect(f.notices.showToast).not.toHaveBeenCalled();

      f.sharing.listDevice.mockResolvedValue({ ...row, shares: [{ shareId: 'member', state: 'active', version: 1 }] });
      window.dispatchEvent(new Event('online'));
      await vi.advanceTimersByTimeAsync(2000);
      expect(f.sharing.listDevice.mock.calls).toEqual([['owned'], ['owned'], ['owned'], ['owned']]);
      expect(f.page.activeShareCount('owned')).toBe(1);
      expect(f.page.loadError).toBe('');
      expect(f.notices.showToast).toHaveBeenCalledOnce();

      // Later confirmation reads must not repeat the join notification.
      await vi.advanceTimersByTimeAsync(25000);
      expect(f.sharing.listDevice.mock.calls.every(([id]) => id === 'owned')).toBe(true);
      expect(f.page.activeShareCount('owned')).toBe(1);
      expect(f.notices.showToast).toHaveBeenCalledOnce();
      expect(f.sharing.acceptInvitation).not.toHaveBeenCalled();
      expect(f.sharing.leaveShare).not.toHaveBeenCalled();
    } finally { f.page.ngOnDestroy(); vi.useRealTimers(); }
  });

  it.each(['manual', 'pause', 'account'])('keeps manual retries and delayed pushes in one owner scope (%s)', async mode => {
    const f = fixture(), delayed = deferred<any>();
    f.data.device = { list: ['owned'], dict: { owned: { config: { customName: '客厅' } } } };
    const row = { logicalDeviceId: 'owned', invitations: [], shares: [] };
    f.data.share.byDevice = { owned: row };
    const joined = { ...row, shares: [{ shareId: 'member', state: 'active', version: 1 }] };
    f.sharing.listDevice.mockRejectedValueOnce(Error('offline')).mockReturnValueOnce(delayed.promise).mockResolvedValue(joined);
    f.page.ngOnInit();
    f.page.ionViewDidEnter();
    try {
      const check = f.sharing.watchOwnerChanges.mock.calls[0][0];
      await expect(check(true, () => true)).rejects.toThrow('offline');
      expect(f.page.loadError).toBe(overview.PARTIAL);
      const retry = f.page.retryShares();
      if (mode === 'account') f.data.sessionEpoch++;
      if (mode === 'pause') { f.active.next(false); f.active.next(true); }
      delayed.resolve(joined);
      await retry;
      if (mode === 'manual') {
        expect(f.notices.showToast).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('客厅'));
        await check(true, () => true);
        expect(f.notices.showToast).toHaveBeenCalledOnce();
        expect(f.page.activeShareCount('owned')).toBe(1);
      } else {
        expect(f.page.activeShareCount('owned')).toBe(0);
        expect(f.notices.showToast).not.toHaveBeenCalled();
      }
    } finally { f.page.ngOnDestroy(); }
  });

  it('prioritizes a pending acceptance on a second push during a long sweep, one device per tick', async () => {
    vi.useFakeTimers();
    const f = fixture(), push = new Subject<string>();
    const service = new DeviceV2SharingService({} as any, { active: f.active } as any,
      { messageIds$: push, inboxRecovered$: new Subject() } as any);
    f.sharing.watchOwnerChanges.mockImplementation(read => service.watchOwnerChanges(read));
    const ids = Array.from({ length: 12 }, (_, i) => 'd' + i);
    f.data.device.list = ids;
    let accepted = false;
    f.sharing.listDevice.mockImplementation(async (id: string) => ({
      logicalDeviceId: id,
      invitations: id === 'd0' && !accepted ? [{ state: 'pending' }] : [],
      shares: id === 'd0' && accepted ? [{ state: 'active', shareId: 'member', version: 1 }] : [],
    }));
    try {
      f.page.ngOnInit(); f.page.ionViewWillEnter(); f.page.ionViewDidEnter();
      await vi.advanceTimersByTimeAsync(0);
      f.sharing.listDevice.mockClear();
      push.next('unrelated');
      await vi.advanceTimersByTimeAsync(1000);
      expect(f.sharing.listDevice).toHaveBeenCalledExactlyOnceWith('d0');
      accepted = true;
      push.next('accepted'); push.next('another');
      await vi.advanceTimersByTimeAsync(1299);
      expect(f.sharing.listDevice).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(1);
      expect(f.sharing.listDevice.mock.calls).toEqual([['d0'], ['d0']]);
      expect(f.page.activeShareCount('d0')).toBe(1);
      expect(f.notices.showToast).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(80_000);
      // Only after the sweep completes does the active member get its slow recheck.
      expect(f.sharing.listDevice.mock.calls.flat()).toEqual(['d0', ...ids, 'd0']);
      expect(f.sharing.acceptInvitation).not.toHaveBeenCalled();
      expect(f.sharing.leaveShare).not.toHaveBeenCalled();
    } finally { f.page.ngOnDestroy(); vi.useRealTimers(); }
  });

  it('bounds a broken owner retry without starving a pending device that missed its push', async () => {
    vi.useFakeTimers();
    const f = fixture(), push = new Subject<string>();
    const service = new DeviceV2SharingService({} as any, { active: f.active } as any,
      { messageIds$: push, inboxRecovered$: new Subject() } as any);
    f.sharing.watchOwnerChanges.mockImplementation(read => service.watchOwnerChanges(read));
    f.data.device.list = ['pending', 'broken'];
    const row = { logicalDeviceId: 'pending', invitations: [{ state: 'pending' }], shares: [] };
    f.data.share.byDevice = { pending: row };
    let accepted = false;
    f.sharing.listDevice.mockImplementation(async (id: string) => {
      if (id === 'broken') throw Error('offline');
      return accepted ? { ...row, invitations: [], shares: [{ state: 'active', shareId: 'new', version: 1 }] } : row;
    });
    try {
      f.page.ionViewDidEnter();
      push.next('unrelated');
      await vi.advanceTimersByTimeAsync(1000);
      accepted = true;
      await vi.advanceTimersByTimeAsync(15_000);
      expect(f.sharing.listDevice.mock.calls.flat()).toEqual(['pending', 'broken', 'pending']);
      expect(f.page.activeShareCount('pending')).toBe(1);
      expect(f.notices.showToast).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(300_000);
      const reads = f.sharing.listDevice.mock.calls.flat();
      expect(reads.slice(0, 5)).toEqual(['pending', 'broken', 'pending', 'broken', 'broken']);
      // Slow checks continue only on the active grant, never on the broken device.
      expect(reads.slice(5)).toEqual(Array(14).fill('pending'));
      expect(f.notices.showToast).toHaveBeenCalledOnce();
      expect(f.page.loadError).toBe(overview.PARTIAL);
      expect(f.sharing.acceptInvitation).not.toHaveBeenCalled();
      expect(f.sharing.leaveShare).not.toHaveBeenCalled();
    } finally { f.page.ngOnDestroy(); vi.useRealTimers(); }
  });

  it('warns on a missed owner update and clears the warning after the confirmed retry', async () => {
    vi.useFakeTimers();
    const f = fixture(), push = new Subject<string>();
    const service = new DeviceV2SharingService({} as any, { active: f.active } as any,
      { messageIds$: push, inboxRecovered$: new Subject() } as any);
    f.sharing.watchOwnerChanges.mockImplementation(read => service.watchOwnerChanges(read));
    f.data.device.list = ['owned'];
    const row = { logicalDeviceId: 'owned', invitations: [], shares: [] };
    f.sharing.listDevice.mockResolvedValueOnce(row).mockRejectedValueOnce(Error('offline'))
      .mockResolvedValue({ ...row, shares: [{ shareId: 'member', version: 1, state: 'active' }] });
    try {
      f.page.ngOnInit();
      f.page.ionViewWillEnter();
      f.page.ionViewDidEnter();
      await vi.advanceTimersByTimeAsync(1);
      push.next('accepted');
      push.next('accepted');
      await vi.advanceTimersByTimeAsync(300);
      expect(f.page.loadError).toBe(overview.PARTIAL);
      expect(f.page.activeShareCount('owned')).toBe(0);
      expect(f.notices.showToast).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(f.page.loadError).toBe('');
      expect(f.page.activeShareCount('owned')).toBe(1);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(f.sharing.listDevice).toHaveBeenCalledTimes(4);
      expect(f.notices.showToast).toHaveBeenCalledOnce();
    } finally { f.page.ngOnDestroy(); vi.useRealTimers(); }
  });

  it('checks other owners behind a pending invitation, retries failures and drops devices no longer owned', async () => {
    const f = fixture();
    const grant = { shareId: 's', state: 'active', version: 1 };
    const row = (logicalDeviceId: string) => ({ logicalDeviceId, shares: [], invitations: [] });
    f.data.device.list = ['a', 'b', 'c'];
    f.data.share.byDevice = { a: { ...row('a'), invitations: [{}] }, b: { ...row('b'), shares: [grant] } };
    f.sharing.listDevice.mockRejectedValueOnce(Error('offline')).mockImplementation(async id => row(id));
    f.page.ionViewDidEnter();
    try {
      const check = f.sharing.watchOwnerChanges.mock.calls[0][0];
      await expect(check(true, () => true)).rejects.toThrow('offline');
      expect(f.sharing.listDevice).toHaveBeenCalledExactlyOnceWith('a');
      expect(f.page.loadError).toBe(overview.PARTIAL);
      f.data.device.dict.c = { config: { isShared: true } };
      await check(false, () => true);
      expect(f.page.activeShareCount('b')).toBe(0);
      expect(f.page.loadError).toBe(overview.PARTIAL);
      await check(false, () => true);
      expect(f.page.loadError).toBe('');
      await check(false, () => true);
      expect(f.sharing.listDevice.mock.calls).toEqual([['a'], ['b'], ['a']]);
      expect(f.notices.showToast).not.toHaveBeenCalled();
    } finally { f.page.ngOnDestroy(); }
  });

  it('retires only the owner checks covered by a manual refresh and preserves received failures', async () => {
    const f = fixture();
    const row = { logicalDeviceId: 'owned', invitations: [], shares: [] };
    f.data.device.list = ['owned'];
    f.data.share.byDevice = { owned: row };
    f.sharing.listDevice.mockRejectedValueOnce(Error('offline')).mockResolvedValue(row);
    f.sharing.listReceived.mockRejectedValueOnce(Error('received offline'));
    f.page.ionViewDidEnter();
    try {
      const check = f.sharing.watchOwnerChanges.mock.calls[0][0];
      await expect(check(true, () => true)).rejects.toThrow('offline');
      await f.page.loadShares();
      await check(false, () => true);
      expect(f.sharing.listDevice).toHaveBeenCalledTimes(2);
      expect(f.page.loadError).toBe(overview.PARTIAL);
      await check(true, () => true);
      expect(f.page.loadError).toBe(overview.PARTIAL);
      f.page.changeTab('received');
      await vi.waitFor(() => expect(f.page.loadError).toBe(''));
    } finally { f.page.ngOnDestroy(); }
  });

  it.each(['account', 'leave', 'tab', 'snapshot', 'removed', 'manual'])('does not mark a newer owner list stale after %s', async change => {
    const f = fixture(), delayed = deferred<void>();
    const row = { logicalDeviceId: 'owned', invitations: [], shares: [] };
    f.data.device.list = ['owned'];
    f.data.share.byDevice = { owned: row };
    f.sharing.listDevice.mockImplementationOnce(async () => { await delayed.promise; throw Error('late'); })
      .mockResolvedValue(row);
    f.page.ngOnInit();
    f.page.ionViewDidEnter();
    try {
      const check = f.sharing.watchOwnerChanges.mock.calls[0][0];
      const work = check(true, () => true);
      if (change === 'account') { f.data.sessionEpoch++; f.data.authDataChanged.next(); }
      if (change === 'leave') f.page.ionViewWillLeave();
      if (change === 'tab') { f.page.changeTab('received'); f.page.changeTab('sharing'); }
      if (change === 'snapshot') f.data.share.byDevice.owned = { ...row };
      if (change === 'removed') f.data.device.list = [];
      if (change === 'manual') await f.page.loadShares();
      delayed.resolve();
      await work;
      expect(f.page.loadError).toBe('');
      expect(f.notices.showToast).not.toHaveBeenCalled();
    } finally { f.page.ngOnDestroy(); }
  });

  it('never announces an old version as accepted but allows a new grant and a new account', async () => {
    const f = fixture();
    const grant = { shareId: 's', state: 'active', version: 2 };
    const row = (...shares: unknown[]) => ({ logicalDeviceId: 'owned', invitations: [], shares });
    f.data.device.list = ['owned'];
    f.data.share.byDevice = { owned: row({ ...grant, state: 'revoked' }) };
    f.sharing.listDevice.mockResolvedValue(row(grant));
    f.page.ngOnInit();
    f.page.ionViewDidEnter();
    try {
      await f.page.loadShares();
      expect(f.page.activeShareCount('owned')).toBe(0);
      const check = f.sharing.watchOwnerChanges.mock.calls[0][0];
      f.sharing.listDevice.mockResolvedValueOnce(row());
      await check(true, () => true);
      expect(f.data.share.byDevice.owned.shares).toEqual([]);
      await check(true, () => true);
      expect(f.page.activeShareCount('owned')).toBe(0);
      expect(f.notices.showToast).not.toHaveBeenCalled();
      f.sharing.listDevice.mockResolvedValueOnce(row(grant, { ...grant, shareId: 'new' }));
      await check(true, () => true);
      expect(f.page.activeShareCount('owned')).toBe(1);
      expect(f.notices.showToast).toHaveBeenCalledOnce();
      f.data.auth = { uuid: 'owner-two', accessToken: 'other' };
      f.data.sessionEpoch++;
      f.data.share.byDevice = {};
      f.data.authDataChanged.next();
      await vi.waitFor(() => expect(f.data.share.byDevice.owned).toEqual(row(grant)));
      f.sharing.listDevice.mockClear();
      await check(true, () => true);
      expect(f.sharing.listDevice).not.toHaveBeenCalled();
    } finally { f.page.ngOnDestroy(); }
  });

  it.each(['accepted', 'revoked', 'leave', 'tab', 'removed', 'new-account', 'permission', 'superseded', 'failed'])(
    'rechecks a claim during overview entry only for the original visible device (%s)', async change => {
      const f = fixture(), cancel = deferred<unknown>(), first = deferred<unknown>(), fresh = deferred<unknown>();
      const started = deferred<void>(), invitation = { invitationId: 'pending', state: 'pending' };
      const row = { logicalDeviceId: 'owned', shares: [], invitations: [invitation] };
      const other = { logicalDeviceId: 'other', shares: [], invitations: [] };
      const device = { config: { isShared: false } };
      f.data.device = { list: ['owned', 'other'], dict: { owned: device, other: { config: {} } } };
      f.data.share.byDevice = { owned: row };
      const revokeInvitation = vi.fn(() => cancel.promise);
      const detail = new DeviceSharePage({} as any, f.data, { revokeInvitation } as any, {} as any,
        f.alerts as any, f.notices as any, {} as any, {} as any, f.cd as any);
      detail.id = 'owned';
      detail.device = device;
      const cancelling = detail.cancelInvitation(invitation.invitationId);
      detail.ngOnDestroy();
      f.sharing.listDevice.mockReturnValueOnce(first.promise).mockResolvedValueOnce(other).mockImplementationOnce(() => {
        started.resolve();
        if (change === 'failed') return Promise.reject(Error('offline'));
        return fresh.promise;
      });
      f.page.ionViewDidEnter();
      try {
        const loading = f.page.loadShares();
        cancel.resolve({ ...invitation, state: change === 'revoked' ? 'revoked' : 'accepted' });
        await cancelling;
        expect(f.page.pendingShareCount('owned')).toBe(0);
        if (change === 'leave') f.page.ionViewWillLeave();
        if (change === 'tab') { f.page.changeTab('received'); f.page.changeTab('sharing'); }
        if (change === 'removed') f.data.device.list = ['other'];
        first.resolve({ ...row, invitations: [], shares: [{ state: 'active', shareId: 'stale' }] });
        await Promise.race([loading, started.promise]);
        const retry = !['revoked', 'leave', 'tab', 'removed'].includes(change);
        expect(f.sharing.listDevice.mock.calls).toEqual(retry ? [['owned'], ['other'], ['owned']] : [['owned'], ['other']]);
        expect(f.page.activeShareCount('owned')).toBe(0);
        if (change === 'new-account') f.data.auth.uuid = 'changed';
        if (change === 'permission') device.config.isShared = true;
        const newer = { ...row, invitations: [] };
        if (change === 'superseded') f.data.share.byDevice.owned = newer;
        fresh.resolve({ ...row, shares: [{ state: 'active', shareId: 'confirmed' }] });
        await loading;
        expect(f.page.activeShareCount('owned')).toBe(change === 'accepted' ? 1 : 0);
        expect(f.page.pendingShareCount('owned')).toBe(0);
        if (change === 'accepted') {
          expect(f.data.share.byDevice.owned.shares[0].shareId).toBe('confirmed');
          expect(f.data.share.byDevice.other).toEqual(other);
        }
        if (change === 'superseded') expect(f.data.share.byDevice.owned).toBe(newer);
        if (change === 'failed') expect(f.page.loadError).toBe(overview.PARTIAL);
        expect(f.sharing.listDevice).toHaveBeenCalledTimes(retry ? 3 : 2);
        expect(f.sharing.listReceived).toHaveBeenCalledOnce();
        expect(revokeInvitation).toHaveBeenCalledOnce();
        expect(f.notices.showToast).not.toHaveBeenCalled();
      } finally { f.page.ngOnDestroy(); }
    });

  it('preserves concurrent received and owner changes and skips a removed device during a full read', async () => {
    const f = fixture(), delayed = deferred<any[]>();
    f.data.device.list = ['a', 'b'];
    f.sharing.listReceived.mockReturnValueOnce(delayed.promise);
    f.sharing.listDevice.mockImplementation(async logicalDeviceId => ({ logicalDeviceId, shares: [], invitations: [] }));
    const reading = f.page.loadShares();
    const updated = { logicalDeviceId: 'a', shares: [{ state: 'active' }], invitations: [] };
    f.data.share.byDevice.a = updated;
    f.data.device.list = ['a'];
    const received = [{ logicalDeviceId: 'fresh' }];
    f.data.share.received = received;
    delayed.resolve([]);
    await reading;
    expect(f.data.share.byDevice).toEqual({ a: updated });
    expect(f.page.receivedDevices).toBe(received);
  });

  it.each(['pause', 'mutation', 'leave', 'tab', 'account'])('does not apply a stale owner refresh after %s', async change => {
    const f = fixture(), delayed = deferred<any>();
    f.data.device.list = ['owned'];
    f.data.share.byDevice = { owned: { logicalDeviceId: 'owned', invitations: [{}], shares: [] } };
    f.sharing.listDevice.mockReturnValue(delayed.promise);
    f.page.ionViewDidEnter();
    const check = f.sharing.watchOwnerChanges.mock.calls[0][0];
    let active = true;
    const work = check(true, () => active);
    if (change === 'pause') active = false;
    if (change === 'mutation') f.data.share.byDevice.owned = { shares: [{ shareId: 's', state: 'revoked' }] };
    if (change === 'leave') f.page.ionViewWillLeave();
    if (change === 'tab') f.page.changeTab('received');
    if (change === 'account') f.data.sessionEpoch++;
    delayed.resolve({ logicalDeviceId: 'owned', shares: [{ shareId: 's', state: 'active' }], invitations: [] });
    await work;
    expect(f.page.activeShareCount('owned')).toBe(0);
    expect(f.notices.showToast).not.toHaveBeenCalled();
    f.page.ngOnDestroy();
  });

  it('refreshes only the receiving tab on entry and hints, without inferring acceptance from a push', async () => {
    const f = fixture();
    const invitation = { invitationId: 'pending' };
    const grant = { logicalDeviceId: 'shared', share: { shareId: 'grant', state: 'active' } };
    f.data.device.list = ['owned'];
    f.sharing.listPendingInvitations.mockResolvedValueOnce({ items: [invitation], nextCursor: null });
    f.page.ionViewDidEnter();
    const check = f.sharing.watchOwnerChanges.mock.calls[0][0];
    f.page.changeTab('received');
    f.page.changeTab('received');
    await vi.waitFor(() => expect(f.page.pendingInvitations).toEqual([invitation]));
    await check(false, () => true);
    expect(f.sharing.listReceived).toHaveBeenCalledOnce();
    expect(f.sharing.listPendingInvitations).toHaveBeenCalledOnce();
    f.sharing.listReceived.mockResolvedValueOnce([grant]);
    await check(true, () => true);
    expect(f.page.pendingInvitations).toEqual([]);
    expect(f.page.receivedDevices).toEqual([grant]);
    await check(true, () => true);
    expect(f.page.receivedDevices).toEqual([]);
    expect(f.sharing.listDevice).not.toHaveBeenCalled();
    expect(f.sharing.acceptInvitation).not.toHaveBeenCalled();
    expect(f.sharing.leaveShare).not.toHaveBeenCalled();
    expect(f.notices.showToast).not.toHaveBeenCalled();
    f.page.ngOnDestroy();
  });

  it.each(['joined', 'left'])('rechecks an owner without pending links after a member %s on the receiving tab', async change => {
    vi.useFakeTimers();
    const f = fixture();
    const messageIds$ = new Subject<string>(), inboxRecovered$ = new Subject<() => boolean>();
    const service = new DeviceV2SharingService({} as any, undefined, { messageIds$, inboxRecovered$ } as any);
    f.sharing.watchOwnerChanges.mockImplementation(read => service.watchOwnerChanges(read));
    f.data.device.list = ['owned'];
    const row = (active: boolean) => ({ logicalDeviceId: 'owned', invitations: [],
      shares: active ? [{ shareId: 'member', state: 'active', version: 1 }] : [] });
    const joined = change === 'joined';
    f.sharing.listDevice.mockResolvedValueOnce(row(!joined)).mockResolvedValue(row(joined));
    try {
      f.page.ngOnInit();
      f.page.tab = 'received';
      f.page.ionViewWillEnter();
      f.page.ionViewDidEnter();
      await vi.advanceTimersByTimeAsync(1);
      messageIds$.next('share-event');
      await vi.advanceTimersByTimeAsync(500);
      inboxRecovered$.next(() => true);
      await vi.advanceTimersByTimeAsync(8000);
      expect(f.sharing.listDevice).toHaveBeenCalledOnce();
      expect(f.page.activeShareCount('owned')).toBe(joined ? 0 : 1);
      expect(f.notices.showToast).not.toHaveBeenCalled();

      f.page.changeTab('sharing');
      await vi.advanceTimersByTimeAsync(15000);
      expect(f.sharing.listDevice).toHaveBeenCalledTimes(2);
      expect(f.page.activeShareCount('owned')).toBe(joined ? 1 : 0);
      expect(f.notices.showToast).toHaveBeenCalledTimes(joined ? 1 : 0);
    } finally { f.page.ngOnDestroy(); vi.useRealTimers(); }
  });

  it('resumes the unfinished owners after a tab switch without accepting a read from the previous tab visit', async () => {
    const f = fixture(), delayed = deferred<any>();
    const row = (logicalDeviceId: string) => ({ logicalDeviceId, invitations: [], shares: [] });
    f.data.device.list = ['a', 'b', 'c'];
    f.data.share.byDevice = { a: row('a'), b: row('b'), c: row('c') };
    f.sharing.listDevice.mockResolvedValueOnce(row('a')).mockReturnValueOnce(delayed.promise)
      .mockImplementation(async id => row(id));
    f.page.ionViewDidEnter();
    try {
      const check = f.sharing.watchOwnerChanges.mock.calls[0][0];
      await check(true, () => true);
      const read = check(false, () => true);
      f.page.changeTab('received');
      f.page.changeTab('sharing');
      delayed.resolve({ ...row('b'), shares: [{ shareId: 'stale', state: 'active', version: 1 }] });
      await read;
      expect(f.page.activeShareCount('b')).toBe(0);
      expect(f.notices.showToast).not.toHaveBeenCalled();
      await check(false, () => true);
      expect(f.sharing.listDevice.mock.calls).toEqual([['a'], ['b'], ['b']]);
      await check(false, () => true);
      await check(false, () => true);
      expect(f.sharing.listDevice.mock.calls).toEqual([['a'], ['b'], ['b'], ['c']]);
    } finally { f.page.ngOnDestroy(); }
  });

  it.each(['foreground', 'resume'])('updates the default tab inbox badge on %s without polling or loading grants', async mode => {
    vi.useFakeTimers();
    const f = fixture(), push = new Subject<string>(), recovered = new Subject<() => boolean>();
    const service = new DeviceV2SharingService({} as any, { active: f.active } as any,
      { messageIds$: push, inboxRecovered$: recovered } as any);
    f.sharing.watchOwnerChanges.mockImplementation(read => service.watchOwnerChanges(read));
    const row = { invitationId: 'inbox' };
    const before = mode === 'resume' ? [row] : [], after = mode === 'resume' ? [] : [row];
    f.sharing.listPendingInvitations.mockResolvedValueOnce({ items: before, nextCursor: null })
      .mockResolvedValueOnce({ items: after, nextCursor: null });
    try {
      f.page.ngOnInit();
      f.page.ionViewWillEnter();
      f.page.ionViewDidEnter();
      await vi.advanceTimersByTimeAsync(0);
      expect(f.page.tab).toBe('sharing');
      expect(f.page.pendingInvitations).toEqual(before);
      if (mode === 'resume') {
        f.active.next(false);
        await vi.advanceTimersByTimeAsync(6000);
        f.active.next(true);
      } else {
        push.next('invitation');
        recovered.next(() => true);
      }
      await vi.advanceTimersByTimeAsync(299);
      expect(f.sharing.listPendingInvitations).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(1);
      expect(f.page.pendingInvitations).toEqual(after);
      await vi.advanceTimersByTimeAsync(15_000);
      expect(f.sharing.listPendingInvitations).toHaveBeenCalledTimes(2);
      expect(f.sharing.listReceived).toHaveBeenCalledOnce();
      expect(f.sharing.listDevice).not.toHaveBeenCalled();
      expect(f.sharing.acceptInvitation).not.toHaveBeenCalled();
      expect(f.notices.showToast).not.toHaveBeenCalled();
    } finally { f.page.ngOnDestroy(); vi.useRealTimers(); }
  });

  it.each(['push', 'recovery', 'offline'])('retries only the failed overview badge after %s, then goes idle', async mode => {
    vi.useFakeTimers();
    const f = fixture(), push = new Subject<string>(), recovered = new Subject<() => boolean>();
    const service = new DeviceV2SharingService({} as any, { active: f.active } as any,
      { messageIds$: push, inboxRecovered$: recovered } as any);
    f.sharing.watchOwnerChanges.mockImplementation(read => service.watchOwnerChanges(read));
    const prior = { invitationId: 'prior' }, fresh = { invitationId: 'fresh' };
    f.sharing.listPendingInvitations.mockResolvedValueOnce({ items: [prior], nextCursor: null })
      .mockRejectedValueOnce(Error('offline'));
    if (mode === 'offline') f.sharing.listPendingInvitations.mockRejectedValue(Error('offline'));
    else f.sharing.listPendingInvitations.mockResolvedValue({ items: [fresh], nextCursor: null });
    try {
      f.page.ngOnInit(); f.page.ionViewWillEnter(); f.page.ionViewDidEnter();
      await vi.advanceTimersByTimeAsync(0);
      if (mode === 'recovery') recovered.next(() => true);
      else push.next('directed');
      await vi.advanceTimersByTimeAsync(300);
      expect(f.page.pendingInvitations).toEqual([prior]);
      expect(f.page.invitationError).toBeTruthy();
      await vi.advanceTimersByTimeAsync(4999);
      expect(f.sharing.listPendingInvitations).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(f.page.pendingInvitations).toEqual(mode === 'offline' ? [prior] : [fresh]);
      expect(!!f.page.invitationError).toBe(mode === 'offline');
      await vi.advanceTimersByTimeAsync(60_000);
      expect(f.sharing.listPendingInvitations).toHaveBeenCalledTimes(mode === 'offline' ? 4 : 3);
      expect(f.sharing.listReceived).toHaveBeenCalledOnce();
      expect(f.sharing.listDevice).not.toHaveBeenCalled();
      expect(f.sharing.acceptInvitation).not.toHaveBeenCalled();
    } finally { f.page.ngOnDestroy(); vi.useRealTimers(); }
  });

  it.each(['entry', 'leave', 'account', 'pause', 'tab', 'manual'])('does not retry an obsolete or unprompted badge read after %s', async change => {
    const f = fixture();
    f.sharing.listPendingInvitations.mockRejectedValueOnce(Error('offline'));
    try {
      f.page.ngOnInit(); f.page.ionViewDidEnter();
      const check = f.sharing.watchOwnerChanges.mock.calls[0][0];
      if (change === 'entry') await f.page.loadPendingInvitations();
      else await check(true, () => true);
      expect(f.page.invitationError).toBeTruthy();
      if (change === 'leave') f.page.ionViewWillLeave();
      if (change === 'account') f.data.sessionEpoch++;
      if (change === 'pause') { f.active.next(false); f.active.next(true); }
      if (change === 'tab') { f.page.changeTab('received'); f.page.changeTab('sharing'); }
      if (change === 'manual') await f.page.loadPendingInvitations();
      for (let i = 0; i < 5; i++) await check(false, () => true);
      expect(f.sharing.listPendingInvitations).toHaveBeenCalledTimes(['manual', 'tab'].includes(change) ? 2 : 1);
    } finally { f.page.ngOnDestroy(); }
  });

  it('coalesces fresh hints during a slow badge retry without applying the obsolete response', async () => {
    const f = fixture(), slow = deferred<any>();
    f.sharing.listPendingInvitations.mockRejectedValueOnce(Error('offline')).mockReturnValueOnce(slow.promise)
      .mockResolvedValueOnce({ items: [{ invitationId: 'latest' }], nextCursor: null });
    try {
      f.page.ngOnInit(); f.page.ionViewDidEnter();
      const check = f.sharing.watchOwnerChanges.mock.calls[0][0];
      await check(true, () => true);
      await check(false, () => true);
      await check(false, () => true);
      await check(true, () => true);
      await check(true, () => true);
      expect(f.sharing.listPendingInvitations).toHaveBeenCalledTimes(2);
      slow.resolve({ items: [{ invitationId: 'stale' }], nextCursor: 'old' });
      await vi.waitFor(() => expect(f.page.pendingInvitations).toEqual([{ invitationId: 'latest' }]));
      expect(f.page.invitationCursor).toBeNull();
      await check(false, () => true);
      expect(f.sharing.listPendingInvitations).toHaveBeenCalledTimes(3);
      expect(f.sharing.listReceived).not.toHaveBeenCalled();
    } finally { f.page.ngOnDestroy(); }
  });

  it.each(['sharing', 'received'])('serializes a suspended inbox read and overlapping hints on %s', async tab => {
    const f = fixture(), first = deferred<any>(), next = deferred<any>();
    f.sharing.listPendingInvitations.mockReturnValueOnce(first.promise).mockReturnValueOnce(next.promise);
    try {
      f.page.ngOnInit();
      f.page.ionViewDidEnter();
      const check = f.sharing.watchOwnerChanges.mock.calls[0][0];
      const initial = f.page.loadPendingInvitations();
      f.active.next(false);
      f.active.next(true);
      await check(true, () => true);
      await check(true, () => true);
      if (tab === 'received') f.page.changeTab('received');
      expect(f.sharing.listPendingInvitations).toHaveBeenCalledOnce();
      first.resolve({ items: [{ invitationId: 'obsolete' }], nextCursor: 'stale' });
      await initial;
      expect(f.page.pendingInvitations).toEqual([]);
      expect(f.page.invitationCursor).toBeNull();
      expect(f.sharing.listPendingInvitations).toHaveBeenCalledTimes(2);
      next.resolve({ items: [{ invitationId: 'current' }], nextCursor: null });
      await next.promise;
      expect(f.page.pendingInvitations).toEqual([{ invitationId: 'current' }]);
      expect(f.sharing.listReceived).toHaveBeenCalledTimes(tab === 'received' ? 1 : 0);
      expect(f.sharing.listPendingInvitations).toHaveBeenCalledTimes(2);
    } finally { f.page.ngOnDestroy(); }
  });

  it.each(['leave', 'account', 'pause'])('discards a queued badge refresh and its late read on %s', async change => {
    const f = fixture(), first = deferred<any>();
    f.sharing.listPendingInvitations.mockReturnValueOnce(first.promise);
    try {
      f.page.ngOnInit();
      f.page.ionViewDidEnter();
      const initial = f.page.loadPendingInvitations();
      await f.sharing.watchOwnerChanges.mock.calls[0][0](true, () => true);
      if (change === 'leave') f.page.ionViewWillLeave();
      if (change === 'account') f.data.sessionEpoch++;
      if (change === 'pause') { f.active.next(false); f.active.next(true); }
      first.resolve({ items: [{ invitationId: 'obsolete' }], nextCursor: 'stale' });
      await initial;
      expect(f.sharing.listPendingInvitations).toHaveBeenCalledOnce();
      expect(f.page.pendingInvitations).toEqual([]);
      expect(f.page.invitationCursor).toBeNull();
    } finally { f.page.ngOnDestroy(); }
  });

  it.each(['revoked', 'no hint', 'account', 'leave'])('keeps a pre-tab push during slower owner loading (%s)', async mode => {
    vi.useFakeTimers();
    const f = fixture(), push = new Subject<string>(), delayed = deferred<any>();
    const service = new DeviceV2SharingService({} as any, { active: f.active } as any,
      { messageIds$: push, inboxRecovered$: new Subject() } as any);
    f.sharing.watchOwnerChanges.mockImplementation(read => service.watchOwnerChanges(read));
    const card = { config: { isShared: true }, data: { shareId: 'grant' } };
    f.data.device = { list: ['owned', 'shared'], dict: { shared: card } };
    const grant = { logicalDeviceId: 'shared', share: { state: 'active', shareId: 'grant' } };
    const remove = vi.spyOn(f.data, 'removeReceivedShareCard');
    f.sharing.listReceived.mockResolvedValueOnce([grant]).mockResolvedValue([]);
    f.sharing.listDevice.mockReturnValueOnce(delayed.promise);
    try {
      f.page.ngOnInit(); f.page.ionViewWillEnter(); f.page.ionViewDidEnter();
      await vi.advanceTimersByTimeAsync(100);
      if (mode !== 'no hint') push.next('revocation');
      await vi.advanceTimersByTimeAsync(400);
      f.page.changeTab('received');
      expect(f.sharing.listReceived).toHaveBeenCalledOnce();
      if (mode === 'account') f.data.sessionEpoch++;
      if (mode === 'leave') f.page.ionViewWillLeave();
      delayed.resolve({ logicalDeviceId: 'owned', shares: [], invitations: [] });
      // Only an earlier hint can start the immediate recheck when the owner read settles.
      await vi.advanceTimersByTimeAsync(1);
      expect(f.sharing.listReceived).toHaveBeenCalledTimes(mode === 'revoked' ? 3 : 1);
      expect(f.page.receivedDevices).toEqual(mode === 'no hint' ? [grant] : []);
      if (mode !== 'revoked') expect(remove).not.toHaveBeenCalled();

      // Without a hint, the visible grant is still checked on the second timer tick.
      await vi.advanceTimersByTimeAsync(60_000);
      const stillViewing = mode === 'revoked' || mode === 'no hint';
      expect(f.sharing.listReceived).toHaveBeenCalledTimes(stillViewing ? 3 : 1);
      expect(f.page.receivedDevices).toEqual([]);
      expect(f.data.device.list.includes('shared')).toBe(!stillViewing);
      if (stillViewing) expect(remove).toHaveBeenCalledExactlyOnceWith('shared', 'grant');
      else expect(remove).not.toHaveBeenCalled();
      expect(f.sharing.listDevice).toHaveBeenCalledOnce();
      expect(f.sharing.acceptInvitation).not.toHaveBeenCalled();
      expect(f.sharing.leaveShare).not.toHaveBeenCalled();
      expect(f.notices.showToast).not.toHaveBeenCalled();
    } finally { f.page.ngOnDestroy(); vi.useRealTimers(); }
  });

  it('coalesces receiving hints during the initial read and rechecks just once after it finishes', async () => {
    const f = fixture(), first = deferred<any[]>();
    f.sharing.listReceived.mockReturnValueOnce(first.promise).mockResolvedValueOnce([]);
    const initial = f.page.loadShares();
    f.page.ionViewDidEnter();
    const check = f.sharing.watchOwnerChanges.mock.calls[0][0];
    f.page.changeTab('received');
    await check(true, () => true);
    await check(true, () => true);
    expect(f.sharing.listReceived).toHaveBeenCalledOnce();
    first.resolve([{ logicalDeviceId: 'old', share: { shareId: 'revoked-later', state: 'active' } }]);
    await initial;
    await vi.waitFor(() => expect(f.sharing.listReceived).toHaveBeenCalledTimes(2));
    expect(f.sharing.listPendingInvitations).toHaveBeenCalledTimes(2);
    expect(f.page.receivedDevices).toEqual([]);
    f.page.ngOnDestroy();
  });

  it.each(['pause', 'leave', 'tab', 'account', 'newer inventory'])('ignores a late received hint after %s', async change => {
    const f = fixture(), devices = deferred<any[]>(), invitations = deferred<any>();
    const keep = { logicalDeviceId: 'keep', share: { shareId: 'current', state: 'active' } };
    f.page.tab = 'received';
    f.page.ionViewDidEnter();
    f.data.share.received = [keep];
    f.sharing.listReceived.mockReturnValueOnce(devices.promise);
    f.sharing.listPendingInvitations.mockReturnValueOnce(invitations.promise);
    const check = f.sharing.watchOwnerChanges.mock.calls[0][0];
    let active = true;
    const pending = check(true, () => active);
    expect(f.sharing.listReceived).toHaveBeenCalledOnce();
    if (change === 'pause') active = false;
    if (change === 'leave') f.page.ionViewWillLeave();
    if (change === 'tab') f.page.changeTab('sharing');
    if (change === 'account') f.data.sessionEpoch++;
    if (change === 'newer inventory') await f.page.loadShares();
    devices.resolve([{ logicalDeviceId: 'stale', share: { shareId: 'stale', state: 'active' } }]);
    invitations.resolve({ items: [{ invitationId: 'stale' }], nextCursor: null });
    await pending;
    expect(f.page.receivedDevices).toEqual(change === 'newer inventory' ? [] : [keep]);
    expect(f.page.pendingInvitations).toEqual([]);
    f.page.ngOnDestroy();
  });

  it('preserves confirmed grants and invitations on refresh failure and retries independently', async () => {
    const f = fixture();
    const grant = { logicalDeviceId: 'kept', share: { shareId: 'auth', state: 'active' } };
    const invitation = { invitationId: 'keep' };
    f.page.tab = 'received';
    f.sharing.listReceived.mockResolvedValueOnce([grant]).mockRejectedValueOnce(Error('offline'));
    f.sharing.listPendingInvitations.mockResolvedValueOnce({ items: [invitation], nextCursor: null })
      .mockRejectedValueOnce(Error('offline'));
    await f.page.loadShares();
    f.page.ionViewDidEnter();
    const check = f.sharing.watchOwnerChanges.mock.calls[0][0];
    await check(true, () => true);
    expect(f.page.receivedDevices).toEqual([grant]);
    expect(f.page.pendingInvitations).toEqual([invitation]);
    expect(f.page.loadError).toContain('暂未刷新');
    expect(f.page.invitationError).toContain('暂未刷新');
    await check(true, () => true);
    expect(f.page.receivedDevices).toEqual([]);
    expect(f.page.pendingInvitations).toEqual([]);
    expect(f.page.loadError).toBe('');
    expect(f.page.invitationError).toBe('');
    f.page.ngOnDestroy();
  });

  it('rechecks newly received access on the first tick without reloading invitations', async () => {
    vi.useFakeTimers();
    const f = fixture(), service = new DeviceV2SharingService({} as any, { active: f.active } as any);
    f.sharing.watchOwnerChanges.mockImplementation(read => service.watchOwnerChanges(read));
    const grant = { logicalDeviceId: 'lamp', share: { shareId: 'new', state: 'active', updatedAt: Date.now() } };
    f.sharing.listReceived.mockResolvedValueOnce([grant]);
    try {
      f.page.tab = 'received';
      f.page.ngOnInit(); f.page.ionViewWillEnter(); f.page.ionViewDidEnter();
      await vi.advanceTimersByTimeAsync(4999);
      expect(f.page.receivedDevices).toEqual([grant]);
      await vi.advanceTimersByTimeAsync(1);
      expect(f.page.receivedDevices).toEqual([]);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(f.sharing.listReceived).toHaveBeenCalledTimes(2);
      expect(f.sharing.listPendingInvitations).toHaveBeenCalledOnce();
      expect(f.sharing.listDevice).not.toHaveBeenCalled();
    } finally { f.page.ngOnDestroy(); vi.useRealTimers(); }
  });

  it('detects a missed revocation on the second tick, keeps inbox pagination and stops on empty', async () => {
    vi.useFakeTimers();
    const f = fixture();
    const service = new DeviceV2SharingService({} as any, { active: f.active } as any);
    f.sharing.watchOwnerChanges.mockImplementation(read => service.watchOwnerChanges(read));
    const grant = { logicalDeviceId: 'lamp', share: { shareId: 'prior', state: 'active' } };
    const invitation = { invitationId: 'pending' };
    f.sharing.listReceived.mockResolvedValueOnce([grant]);
    f.sharing.listPendingInvitations.mockResolvedValueOnce({ items: [invitation], nextCursor: 'page-2' });
    try {
      f.page.tab = 'received';
      f.page.ngOnInit(); f.page.ionViewWillEnter(); f.page.ionViewDidEnter();
      await vi.advanceTimersByTimeAsync(9999);
      expect(f.page.receivedDevices).toEqual([grant]);
      expect(f.sharing.listReceived).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(1);
      expect(f.page.receivedDevices).toEqual([]);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(f.sharing.listReceived).toHaveBeenCalledTimes(2);
      expect(f.sharing.listPendingInvitations).toHaveBeenCalledOnce();
      expect(f.page.pendingInvitations).toEqual([invitation]);
      expect(f.page.invitationCursor).toBe('page-2');
      expect(f.sharing.listDevice).not.toHaveBeenCalled();
      expect(f.sharing.leaveShare).not.toHaveBeenCalled();
      expect(f.notices.showToast).not.toHaveBeenCalled();
    } finally { f.page.ngOnDestroy(); vi.useRealTimers(); }
  });

  it.each(['account', 'leave', 'pause', 'tab', 'paste', 'inbox', 'busy'])(
    'skips stale or busy recipient checks, including in-flight results, on %s', async mode => {
      const f = fixture(), delayed = deferred<any[]>(), inbox = deferred<any>(), confirm = deferred<any>();
      const grant = { logicalDeviceId: 'lamp', share: { shareId: 'prior', state: 'active' } };
      f.data.share.received = [grant];
      f.sharing.listReceived.mockReturnValueOnce(delayed.promise);
      f.page.tab = 'received';
      f.page.ngOnInit(); f.page.ionViewDidEnter();
      try {
        const tick = () => f.sharing.watchOwnerChanges.mock.calls[0][0](false, () => true);
        await tick();
        const read = tick();
        if (mode === 'account') f.data.sessionEpoch++;
        if (mode === 'leave') f.page.ionViewWillLeave();
        if (mode === 'pause') { f.active.next(false); f.active.next(true); }
        if (mode === 'tab') f.page.changeTab('sharing');
        if (mode === 'paste') await f.page.showAcceptInvitation();
        if (mode === 'inbox') {
          f.sharing.listPendingInvitations.mockReturnValueOnce(inbox.promise);
          void f.page.loadPendingInvitations();
        }
        if (mode === 'busy') {
          f.alerts.create.mockResolvedValueOnce({ present: async () => {}, onDidDismiss: () => confirm.promise, dismiss: async () => true });
          void f.page.leaveShare('lamp', 'prior');
        }
        delayed.resolve([]);
        await read;
        await tick();
        if (mode !== 'pause') await tick();
        expect(f.sharing.listReceived).toHaveBeenCalledOnce();
        expect(f.page.receivedDevices).toEqual([grant]);
        expect(f.sharing.listPendingInvitations).toHaveBeenCalledTimes(mode === 'inbox' ? 1 : 0);
      } finally {
        confirm.resolve({ role: 'cancel' }); inbox.resolve({ items: [], nextCursor: null });
        f.page.ngOnDestroy();
      }
    });

  it('preserves a grant on a failed fallback and leaves the next push its full inbox retry budget', async () => {
    const f = fixture();
    const grant = { logicalDeviceId: 'lamp', share: { shareId: 'prior', state: 'active' } };
    f.data.share.received = [grant];
    f.sharing.listReceived.mockRejectedValueOnce(Error('offline')).mockResolvedValue([grant]);
    f.sharing.listPendingInvitations.mockRejectedValue(Error('offline'));
    f.page.tab = 'received';
    f.page.ionViewDidEnter();
    try {
      const check = f.sharing.watchOwnerChanges.mock.calls[0][0];
      await check(false, () => true); await check(false, () => true);
      expect(f.page.receivedDevices).toEqual([grant]);
      expect(f.page.loadError).toBeTruthy();
      expect(f.sharing.listPendingInvitations).not.toHaveBeenCalled();
      await check(true, () => true);
      for (let i = 0; i < 6; i++) await check(false, () => true);
      expect(f.sharing.listReceived).toHaveBeenCalledTimes(6);
      expect(f.sharing.listPendingInvitations).toHaveBeenCalledTimes(3);
      expect(f.page.loadError).toBe('');
      expect(f.page.invitationError).toBeTruthy();
    } finally { f.page.ngOnDestroy(); }
  });

  it('recovers from an offline push on an ordinary tick and then stops reading', async () => {
    vi.useFakeTimers();
    const f = fixture(), push = new Subject<string>();
    const service = new DeviceV2SharingService({} as any, { active: f.active } as any,
      { messageIds$: push, inboxRecovered$: new Subject() } as any);
    f.sharing.watchOwnerChanges.mockImplementation(read => service.watchOwnerChanges(read));
    const grant = { logicalDeviceId: 'kept', share: { shareId: 'old', state: 'active' } };
    f.data.share.received = [grant];
    f.sharing.listReceived.mockRejectedValueOnce(Error('offline')).mockResolvedValue([]);
    f.sharing.listPendingInvitations.mockRejectedValueOnce(Error('offline'));
    try {
      f.page.tab = 'received';
      f.page.ionViewDidEnter();
      push.next('share-changed');
      await vi.advanceTimersByTimeAsync(300);
      expect(f.page.receivedDevices).toEqual([grant]);
      expect(f.page.loadError).toBeTruthy();
      await vi.advanceTimersByTimeAsync(5000);
      expect(f.page.receivedDevices).toEqual([]);
      expect(f.page.loadError).toBe('');
      expect(f.page.invitationError).toBe('');
      await vi.advanceTimersByTimeAsync(60_000);
      expect(f.sharing.listReceived).toHaveBeenCalledTimes(2);
      expect(f.sharing.listPendingInvitations).toHaveBeenCalledTimes(2);
    } finally { f.page.ngOnDestroy(); vi.useRealTimers(); }
  });

  it.each(['link', 'directed', 'still offline', 'leave', 'account', 'tab', 'pause', 'dialog'])(
    'recovers an empty recipient tab on reconnect only after bounded reads fail (%s)', async mode => {
      vi.useFakeTimers();
      environment.deployment = mode === 'directed' ? localCapabilities : cloudBetaCapabilities;
      const f = fixture(), push = new Subject<string>();
      const service = new DeviceV2SharingService({} as any, { active: f.active } as any,
        { messageIds$: push, inboxRecovered$: new Subject() } as any);
      f.sharing.watchOwnerChanges.mockImplementation(service.watchOwnerChanges.bind(service));
      f.sharing.listReceived.mockRejectedValue(Error('offline'));
      f.sharing.listPendingInvitations.mockRejectedValue(Error('offline'));
      const grant = { logicalDeviceId: 'first', share: { shareId: 'new', state: 'active' } };
      const invite = { invitationId: 'fresh' };
      try {
        f.page.tab = 'received';
        f.page.ngOnInit(); f.page.ionViewDidEnter();
        push.next('share-changed');
        await vi.advanceTimersByTimeAsync(30_300);
        expect(f.sharing.listReceived).toHaveBeenCalledTimes(3);
        expect(f.page.receivedDevices).toEqual([]);
        expect(f.page.loadError).toBeTruthy();
        if (mode !== 'still offline') {
          f.sharing.listReceived.mockResolvedValue([grant]);
          f.sharing.listPendingInvitations.mockResolvedValue({ items: [invite], nextCursor: null });
        }
        if (mode === 'dialog') await f.page.showAcceptInvitation();
        window.dispatchEvent(new Event('online'));
        window.dispatchEvent(new Event('online'));
        if (mode === 'leave') f.page.ionViewWillLeave();
        if (mode === 'account') f.data.sessionEpoch++;
        if (mode === 'tab') f.page.changeTab('sharing');
        if (mode === 'pause') f.active.next(false);
        await vi.advanceTimersByTimeAsync(2100);
        const recovered = mode === 'link' || mode === 'directed';
        expect(f.page.receivedDevices).toEqual(recovered ? [grant] : []);
        if (recovered) expect(f.page.loadError).toBe('');
        expect(f.page.pendingInvitations).toEqual(mode === 'directed' ? [invite] : []);
        if (mode === 'still offline') await vi.advanceTimersByTimeAsync(60_000);
        expect(f.sharing.listReceived).toHaveBeenCalledTimes(recovered || mode === 'still offline' ? 4 : 3);
        expect(f.sharing.listPendingInvitations).toHaveBeenCalledTimes(mode === 'directed' ? 4 : 0);
        expect(f.sharing.listDevice).not.toHaveBeenCalled();
        expect(f.sharing.acceptInvitation).not.toHaveBeenCalled();
        expect(f.sharing.leaveShare).not.toHaveBeenCalled();
      } finally { f.page.ngOnDestroy(); vi.useRealTimers(); }
    });

  it('keeps a failed inbox eligible for reconnect through successful grants-only checks', async () => {
    vi.useFakeTimers();
    const f = fixture(), push = new Subject<string>();
    const service = new DeviceV2SharingService({} as any, { active: f.active } as any,
      { messageIds$: push, inboxRecovered$: new Subject() } as any);
    f.sharing.watchOwnerChanges.mockImplementation(service.watchOwnerChanges.bind(service));
    const grant = { logicalDeviceId: 'lamp', share: { shareId: 'kept', state: 'active' } };
    f.sharing.listReceived.mockResolvedValue([grant]);
    f.sharing.listPendingInvitations.mockRejectedValue(Error('offline'));
    try {
      f.page.tab = 'received';
      f.page.ngOnInit(); f.page.ionViewDidEnter();
      push.next('invitation');
      await vi.advanceTimersByTimeAsync(30_300);
      expect(f.sharing.listReceived).toHaveBeenCalledTimes(5);
      expect(f.sharing.listPendingInvitations).toHaveBeenCalledTimes(3);
      expect(f.page.invitationError).toBeTruthy();
      const invite = { invitationId: 'fresh' };
      f.sharing.listPendingInvitations.mockResolvedValue({ items: [invite], nextCursor: null });
      window.dispatchEvent(new Event('online'));
      await vi.advanceTimersByTimeAsync(2100);
      expect(f.sharing.listPendingInvitations).toHaveBeenCalledTimes(4);
      expect(f.page.pendingInvitations).toEqual([invite]);
      expect(f.page.invitationError).toBe('');
      expect(f.page.receivedDevices).toEqual([grant]);
      expect(f.sharing.listDevice).not.toHaveBeenCalled();
    } finally { f.page.ngOnDestroy(); vi.useRealTimers(); }
  });

  it.each(['offline', 'leave', 'account', 'paused'])('bounds recipient recovery and drops stale checks after %s', async reason => {
    const f = fixture();
    f.page.tab = 'received';
    f.page.ionViewDidEnter();
    f.sharing.listReceived.mockRejectedValue(Error('offline'));
    let active = true;
    try {
      const check = f.sharing.watchOwnerChanges.mock.calls[0][0];
      await check(true, () => active);
      if (reason === 'leave') f.page.ionViewWillLeave();
      if (reason === 'account') f.data.sessionEpoch++;
      if (reason === 'paused') active = false;
      for (let i = 0; i < 6; i++) await check(false, () => true);
      expect(f.sharing.listReceived).toHaveBeenCalledTimes(reason === 'offline' ? 3 : 1);
      expect(f.sharing.leaveShare).not.toHaveBeenCalled();
      expect(f.sharing.acceptInvitation).not.toHaveBeenCalled();
    } finally { f.page.ngOnDestroy(); }
  });

  it('drops a queued hint on leaving and never restores a rejected grant from the outstanding read', async () => {
    const f = fixture(), delayed = deferred<any[]>();
    f.page.tab = 'received';
    f.page.ionViewDidEnter();
    const check = f.sharing.watchOwnerChanges.mock.calls[0][0];
    f.sharing.listReceived.mockReturnValueOnce(delayed.promise);
    const first = check(true, () => true);
    await check(true, () => true);
    f.page.ionViewWillLeave();
    delayed.resolve([{ logicalDeviceId: 'stale', share: { state: 'active', shareId: 'retired' } }]);
    await first;
    expect(f.sharing.listReceived).toHaveBeenCalledOnce();
    expect(f.sharing.listPendingInvitations).toHaveBeenCalledOnce();
    expect(f.page.receivedDevices).toEqual([]);
    f.page.ngOnDestroy();
  });

  it('keeps confirmed invitations across a failed same-session renewal and clears them on account switch', async () => {
    const f = fixture(), invitation = { invitationId: 'confirmed' };
    f.page.ngOnInit();
    f.sharing.listPendingInvitations.mockResolvedValueOnce({ items: [invitation], nextCursor: null })
      .mockRejectedValueOnce(Error('offline'));
    await f.page.loadShares();
    f.data.auth.accessToken = 'renewed';
    f.data.authDataChanged.next();
    await vi.waitFor(() => expect(f.page.invitationError).toContain('暂未刷新'));
    expect(f.page.pendingInvitations).toEqual([invitation]);
    f.data.auth.uuid = 'another-reader';
    f.data.sessionEpoch++;
    f.data.authDataChanged.next();
    expect(f.page.pendingInvitations).toEqual([]);
    f.page.ngOnDestroy();
  });

  it('only applies a current non-revoked grant and preserves a newer catalog loaded during refresh', async () => {
    const f = fixture(), delayed = deferred<any[]>();
    const item = (shareId: string, state = 'active') => ({ logicalDeviceId: 'shared', share: { state, shareId } });
    f.page.tab = 'received';
    f.page.ionViewDidEnter();
    const check = f.sharing.watchOwnerChanges.mock.calls[0][0];
    vi.spyOn(f.data, 'hasLeftShare').mockImplementation((_device, id) => id === 'left');
    f.sharing.listReceived.mockResolvedValueOnce([item('retired', 'revoked'), item('left'), item('fresh')])
      .mockReturnValueOnce(delayed.promise);
    await check(true, () => true);
    expect(f.page.receivedDevices).toEqual([item('fresh')]);
    const stale = check(true, () => true);
    f.data.share.received = [item('new')];
    delayed.resolve([]);
    await stale;
    expect(f.page.receivedDevices).toEqual([item('new')]);
    f.page.ngOnDestroy();
  });

  it('does not call a closed directed inbox or hide active shares and open invitation links', async () => {
    environment.deployment = cloudBetaCapabilities;
    const f = fixture();
    const shared = { logicalDeviceId: 'shared', share: { state: 'active', shareId: 's' } };
    f.sharing.listReceived.mockResolvedValue([shared]);
    f.sharing.listPendingInvitations.mockRejectedValue(new Error('route not enabled'));
    await f.page.loadShares();
    f.page.tab = 'received';
    f.page.ionViewDidEnter();
    await f.sharing.watchOwnerChanges.mock.calls[0][0](true, () => true);
    expect(f.sharing.listReceived).toHaveBeenCalledTimes(2);
    await f.page.loadPendingInvitations();
    f.page.openPendingInvitation('A'.repeat(22));
    expect(f.sharing.listPendingInvitations).not.toHaveBeenCalled();
    expect(f.invitation.prepareDirectedInvitation).not.toHaveBeenCalled();
    expect(f.page.invitationError).toBe('');
    expect(f.page.receivedDevices).toEqual([shared]);
    await f.page.showAcceptInvitation();
    await f.alerts.create.mock.calls[0][0].buttons[1].handler({ code: 'diandeng://share/' + 'A'.repeat(43) });
    expect(f.invitation.preparePastedInvitation).toHaveBeenCalledExactlyOnceWith('A'.repeat(43), 'manual');
    expect(f.nav.navigateForward).toHaveBeenCalledExactlyOnceWith('/share-invitation');
  });
  it('keeps one exit pending through repeated taps and a same-session token renewal', async () => {
    const f = fixture(), result = deferred<any>();
    const grant = { logicalDeviceId: 'shared', share: { state: 'active', shareId: 'prior' } };
    f.data.share.received = [grant];
    f.sharing.listReceived.mockResolvedValue([grant]);
    f.sharing.leaveShare.mockReturnValue(result.promise);
    f.page.ngOnInit();
    try {
      const first = f.page.leaveShare('shared', 'prior');
      await f.page.leaveShare('shared', 'prior');
      await vi.waitFor(() => expect(f.sharing.leaveShare).toHaveBeenCalledOnce());
      f.data.auth.accessToken = 'renewed';
      f.data.authDataChanged.next();
      await f.page.leaveShare('shared', 'prior');
      expect(f.alerts.create).toHaveBeenCalledOnce();
      expect(f.sharing.leaveShare).toHaveBeenCalledExactlyOnceWith('shared', 'prior');
      result.resolve({ share: { shareId: 'prior', state: 'revoked' } });
      await first;
      expect(f.page.busyDeviceId).toBe('');
      expect(f.page.receivedDevices).toEqual([]);
    } finally { f.page.ngOnDestroy(); }
  });

  it.each(['revoked', 'offline'])('keeps a sent exit busy across a cached return until its receipt (%s)', async state => {
    const f = fixture(), result = deferred<any>();
    const grant = { logicalDeviceId: 'shared', share: { state: 'active', shareId: 'prior' } };
    f.data.share.received = [grant];
    f.sharing.listReceived.mockResolvedValue([grant]);
    f.sharing.leaveShare.mockReturnValue(result.promise);
    f.page.ngOnInit();
    try {
      const first = f.page.leaveShare('shared', 'prior');
      await vi.waitFor(() => expect(f.sharing.leaveShare).toHaveBeenCalledOnce());
      f.page.ionViewWillLeave();
      f.page.ionViewWillEnter();
      await vi.waitFor(() => expect(f.page.loaded).toBe(true));
      const busy = f.page.busyDeviceId;
      const repeated = f.page.leaveShare('shared', 'prior');
      // Allow a duplicate confirmation to run before settling the first request.
      await new Promise(resolve => setTimeout(resolve, 0));
      result.resolve(state === 'offline' ? Promise.reject(new Error('offline')) : { share: { shareId: 'prior', state } });
      await Promise.all([first, repeated]);
      expect(f.sharing.leaveShare).toHaveBeenCalledExactlyOnceWith('shared', 'prior');
      expect(f.alerts.create).toHaveBeenCalledOnce();
      expect(busy).toBe('shared');
      expect(f.page.busyDeviceId).toBe('');
      expect(f.page.receivedDevices).toEqual(state === 'revoked' ? [] : [grant]);
      expect(f.users.getAllInfo).not.toHaveBeenCalled();
      expect(f.notices.showToast).not.toHaveBeenCalled();
    } finally { f.page.ngOnDestroy(); }
  });
  it('does not let a previous account exit settle the new account confirmation', async () => {
    const f = fixture(), old = deferred<any>(), next = deferred<any>();
    const grant = (shareId: string) => ({ logicalDeviceId: 'shared', share: { state: 'active', shareId } });
    f.data.share.received = [grant('old')];
    f.sharing.leaveShare.mockReturnValueOnce(old.promise).mockReturnValueOnce(next.promise);
    f.page.ngOnInit();
    try {
      const first = f.page.leaveShare('shared', 'old');
      await vi.waitFor(() => expect(f.sharing.leaveShare).toHaveBeenCalledOnce());
      f.data.auth.uuid = 'other-reader';
      f.data.sessionEpoch++;
      f.data.share.received = [grant('next')];
      f.sharing.listReceived.mockResolvedValue(f.data.share.received);
      f.data.authDataChanged.next();
      const second = f.page.leaveShare('shared', 'next');
      await vi.waitFor(() => expect(f.sharing.leaveShare).toHaveBeenCalledTimes(2));
      old.resolve({ share: { shareId: 'old', state: 'revoked' } }); await first;
      expect(f.page.busyDeviceId).toBe('shared');
      expect(f.page.receivedDevices).toEqual([grant('next')]);
      next.resolve({ share: { shareId: 'next', state: 'revoked' } }); await second;
      expect(f.page.busyDeviceId).toBe('');
      expect(f.page.receivedDevices).toEqual([]);
    } finally { f.page.ngOnDestroy(); }
  });
  it.each(['cancel', 'account', 'regranted', 'missing', 'closed'])('does not exit on %s while confirming', async change => {
    const f = fixture();
    const grant = { logicalDeviceId: 'shared', share: { state: 'active', shareId: 'prior' } };
    f.data.share.received = [grant];
    f.alerts.create.mockResolvedValueOnce({ present: async () => {}, dismiss: async () => true,
      onDidDismiss: async () => {
        if (change === 'account') f.data.sessionEpoch++;
        if (change === 'regranted') grant.share.shareId = 'fresh';
        if (change === 'closed') { f.page.ionViewWillLeave(); f.page.ionViewWillEnter(); }
        return { role: change === 'cancel' ? 'cancel' : 'confirm' };
      },
    });
    await f.page.leaveShare('shared', change === 'missing' ? '' : 'prior');
    expect(f.sharing.leaveShare).not.toHaveBeenCalled();
    expect(f.users.getAllInfo).not.toHaveBeenCalled();
    if (change === 'missing') expect(f.alerts.create).not.toHaveBeenCalled();
  });

  it.each([404, 409])('retains grants and asks to refresh after rejected leave (%s)', async httpStatus => {
    const f = fixture();
    const grant = { logicalDeviceId: 'shared', share: { state: 'active', shareId: 'prior' } };
    f.data.share.received = [grant];
    f.sharing.leaveShare.mockRejectedValue(new GatewayHttpError({
      httpStatus, code: httpStatus === 409 ? 'DEVICE_V2_SHARE_REPLACED' : 'NOT_FOUND', message: 'unavailable',
    }));
    await f.page.leaveShare('shared', 'prior');
    expect(f.sharing.leaveShare).toHaveBeenCalledExactlyOnceWith('shared', 'prior');
    expect(f.page.receivedDevices).toEqual([grant]);
    expect(f.users.getAllInfo).not.toHaveBeenCalled();
    expect(f.notices.showToast).toHaveBeenCalledWith(expect.stringContaining('刷新'));
  });

  it.each(['entry', 'push', 'fallback'])('removes a missing shared card only after two complete directories on %s', async mode => {
    const f = fixture(), confirm = deferred<any[]>();
    const scope = { authority: API.BASE_URL, accountId: 'recipient-card-' + mode };
    f.data.auth.uuid = scope.accountId;
    const lamp = { logicalDeviceId: 'lamp', name: 'Lamp', deviceType: 'diy', cloudEnabled: true, state: 'active' };
    const owned = { ...lamp, logicalDeviceId: 'owner' };
    const grant = { shareId: 'old', role: 'viewer', state: 'active', version: 1 };
    const shared = { ...lamp, share: grant };
    const restore = () => f.data.loadGatewayData({ id: scope.accountId }, [owned], [shared]);
    try {
      restore();
      f.sharing.listDevice.mockResolvedValue({ logicalDeviceId: 'owner', shares: [], invitations: [] });
      f.sharing.listReceived.mockResolvedValueOnce([]).mockReturnValueOnce(confirm.promise);
      f.page.ngOnInit();
      f.page.tab = 'received';
      f.page.ionViewDidEnter();
      const check = f.sharing.watchOwnerChanges.mock.calls[0][0];
      if (mode === 'fallback') await check(false, () => true);
      const read = mode === 'entry' ? f.page.loadShares() : check(mode === 'push', () => true);
      await vi.waitFor(() => expect(f.sharing.listReceived).toHaveBeenCalledTimes(2));
      expect(f.page.receivedDevices).toEqual([shared]);
      expect(f.data.device.list).toContain('lamp');
      expect(loadDeviceCatalog(scope)?.some(row => row.access?.shareId === 'old')).toBe(true);
      confirm.resolve([]);
      await read;
      expect(f.page.receivedDevices).toEqual([]);
      expect(f.data.device.list).toEqual(['owner']);
      expect(f.data.device.dict.lamp).toBeUndefined();
      expect(loadDeviceCatalog(scope)?.map(row => row.device.logicalDeviceId)).toEqual(['owner']);
      expect(f.data.hasLeftShare('lamp', 'old')).toBe(false);
      expect(f.sharing.listReceived).toHaveBeenCalledTimes(2);
      expect(f.sharing.leaveShare).not.toHaveBeenCalled();
      expect(f.page.bookmarks.remove).not.toHaveBeenCalled();
      f.page.ionViewWillLeave();
      restore();
      expect(f.data.device.dict.lamp.data.shareId).toBe('old');
      expect(loadDeviceCatalog(scope)?.some(row => row.access?.shareId === 'old')).toBe(true);
    } finally { f.page.ngOnDestroy(); removeDeviceCatalog(scope); }
  });

  function receivedCards(label: string) {
    const f = fixture();
    const scope = { authority: API.BASE_URL, accountId: 'recipient-refresh-' + label };
    f.data.auth.uuid = scope.accountId;
    const lamp: DeviceV2ReceivedDevice = {
      logicalDeviceId: 'lamp', name: 'Lamp', tenantId: 'tenant', deviceType: 'diy', cloudEnabled: true,
      cloudReachable: null, cloudLastSeenAt: null, manifestRevision: null, manifestFingerprint: null, manifestUpdatedAt: null,
      share: { shareId: 'G1', state: 'active', role: 'operator', commandEndpointKeys: ['power'], canEditConsole: true,
        version: 4, createdAt: 100, updatedAt: 400, revokedAt: null },
    };
    const fan = { ...lamp, logicalDeviceId: 'fan', name: 'Fan', share: { ...lamp.share, shareId: 'F' } };
    const viewer: DeviceV2ReceivedDevice = { ...lamp, share: {
      ...lamp.share, role: 'viewer', commandEndpointKeys: null, canEditConsole: false, version: 5, updatedAt: 500,
    } };
    const owner = { logicalDeviceId: 'owned', name: 'Owner', deviceType: 'diy', cloudEnabled: true, state: 'active' };
    const response = (...devices: DeviceV2ReceivedDevice[]) => new HttpResponse({
      status: 200, body: { status: 200, data: { devices } },
    });
    const get = vi.fn();
    const sharing = new DeviceV2SharingService({ get } as any, { active: f.active } as any);
    f.sharing.listReceived.mockImplementation(() => sharing.listReceived());
    f.sharing.watchOwnerChanges.mockImplementation(read => sharing.watchOwnerChanges(read));
    f.sharing.listDevice.mockResolvedValue({ logicalDeviceId: 'owned', shares: [], invitations: [] });
    const start = (initial = lamp) => {
      f.data.loadGatewayData({ id: scope.accountId }, [owner], [initial, fan]);
      f.page.tab = 'received';
      f.page.ngOnInit();
    };
    const close = () => { f.page.ngOnDestroy(); removeDeviceCatalog(scope); };
    return { f, scope, lamp, fan, viewer, get, response, start, close };
  }

  it.each(['regrant', 'downgrade'] as const)(
    'updates the home card and offline directory on a received %s and rejects old grants', async change => {
      vi.useFakeTimers();
      const { f, scope, lamp, fan, viewer, get, response, start, close } = receivedCards(change);
      // Grant versions are local to a share. A replacement can start below G1's version.
      const next = change === 'downgrade' ? viewer : { ...viewer, share: {
        ...viewer.share, shareId: 'G2', createdAt: 500, version: 1,
      } };
      get.mockReturnValue(of(response(next, fan)));
      const expectViewer = () => {
        expect(f.page.receivedDevices.find(row => row.logicalDeviceId === 'lamp')?.share).toEqual(next.share);
        expect(f.data.device.dict.lamp.data).toMatchObject({
          shareId: next.share.shareId, accessRole: 'viewer', canCommand: false, commandEndpointKeys: null,
        });
        expect(f.data.device.dict.lamp.config.canEditConsole).toBe(false);
        const catalog = loadDeviceCatalog(scope)!;
        expect(catalog.find(row => row.device.logicalDeviceId === 'lamp')?.access)
          .toEqual({ shareId: next.share.shareId, role: 'viewer' });
        expect(catalog.find(row => row.device.logicalDeviceId === 'fan')?.access?.shareId).toBe('F');
        expect(catalog.find(row => row.device.logicalDeviceId === 'owned')?.shared).toBe(false);
        expect(f.data.device.dict.fan.data).toMatchObject({ shareId: 'F', canCommand: true });
      };
      try {
        start();
        expect(f.data.device.dict.lamp.data).toMatchObject({ shareId: 'G1', canCommand: true });
        f.page.ionViewDidEnter();
        // Only the received directory changes. No outside catalog reload installs the new grant.
        await vi.advanceTimersByTimeAsync(10_000);
        expect(get).toHaveBeenCalledWith(API.DEVICE_V2.RECEIVED_SHARES, { observe: 'response' });
        expectViewer();

        // A slow background read is superseded by a full refresh before the old result arrives.
        const late = new Subject<ReturnType<typeof response>>();
        get.mockReturnValueOnce(late);
        await vi.advanceTimersByTimeAsync(10_000);
        expect(late.observed).toBe(true);
        await f.page.retryShares();
        late.next(response(lamp, fan));
        late.complete();
        await vi.advanceTimersByTimeAsync(0);
        expectViewer();

        // Even a new request may hit a lagging directory after the replacement was confirmed.
        get.mockReturnValue(of(response(lamp, fan)));
        await f.page.retryShares();
        expectViewer();
        expect(f.sharing.leaveShare).not.toHaveBeenCalled();
        expect(f.sharing.acceptInvitation).not.toHaveBeenCalled();
      } finally { close(); vi.useRealTimers(); }
    });

  it.each(['stale', 'empty'] as const)(
    'keeps a confirmed downgrade when checking a different missing card returns a %s directory', async second => {
      const { f, scope, lamp, fan, viewer, get, response, start, close } = receivedCards(second);
      try {
        start();
        get.mockReturnValueOnce(of(response(viewer)))
          .mockReturnValueOnce(of(second === 'stale' ? response(lamp, fan) : response()));
        await f.page.loadShares();
        expect(get).toHaveBeenCalledTimes(2);
        expect(f.page.receivedDevices).toEqual(second === 'stale' ? [viewer, fan] : []);
        expect(f.data.device.dict.lamp.data).toMatchObject({ accessRole: 'viewer', canCommand: false });
        expect(f.data.device.dict.lamp.config.canEditConsole).toBe(false);
        const catalog = loadDeviceCatalog(scope)!;
        expect(catalog.find(row => row.device.logicalDeviceId === 'lamp')?.access?.role).toBe('viewer');
        expect(catalog.some(row => row.device.logicalDeviceId === 'fan')).toBe(second === 'stale');
        expect(f.data.device.list.includes('fan')).toBe(second === 'stale');
        expect(f.data.hasLeftShare('fan', 'F')).toBe(false);
      } finally { close(); }
    });

  it.each(['entry', 'push', 'fallback'] as const)(
    'keeps the verified downgrade, the missing card and the error if confirmation times out on %s', async mode => {
      const { f, scope, fan, viewer, get, response, start, close } = receivedCards('timeout-' + mode);
      const confirm = new Subject<ReturnType<typeof response>>();
      try {
        start();
        get.mockReturnValueOnce(of(response(viewer))).mockReturnValueOnce(confirm);
        f.page.ionViewDidEnter();
        const check = f.sharing.watchOwnerChanges.mock.calls[0][0];
        if (mode === 'fallback') await check(false, () => true);
        const read = mode === 'entry' ? f.page.loadShares() : check(mode === 'push', () => true);
        await vi.waitFor(() => expect(confirm.observed).toBe(true));
        confirm.error(new TimeoutError());
        await read;
        expect(get).toHaveBeenCalledTimes(2);
        expect(f.page.loadError).toBe(mode === 'entry' ? overview.PARTIAL : overview.RECEIVED_FAILED);
        expect(f.page.receivedDevices).toEqual([viewer, fan]);
        expect(f.data.device.dict.lamp.data).toMatchObject({ shareId: 'G1', accessRole: 'viewer', canCommand: false });
        expect(f.data.device.dict.lamp.config.canEditConsole).toBe(false);
        expect(f.data.device.dict.fan.data).toMatchObject({ shareId: 'F', canCommand: true });
        const catalog = loadDeviceCatalog(scope)!;
        expect(catalog.find(row => row.device.logicalDeviceId === 'lamp')?.access?.role).toBe('viewer');
        expect(catalog.find(row => row.device.logicalDeviceId === 'fan')?.access?.shareId).toBe('F');
        expect(catalog.find(row => row.device.logicalDeviceId === 'owned')?.shared).toBe(false);
        expect(f.data.hasLeftShare('fan', 'F')).toBe(false);
        expect(f.sharing.leaveShare).not.toHaveBeenCalled();
      } finally { confirm.complete(); close(); }
    });

  it.each(['account', 'older-version', 'older-grant', 'upgrade', 'partial', 'new-directory'] as const)(
    'does not apply an unsafe received snapshot after a failed recheck (%s)', async scenario => {
      const { f, scope, lamp, fan, viewer, get, response, start, close } = receivedCards('guard-' + scenario);
      const confirm = new Subject<ReturnType<typeof response>>();
      const initial = scenario === 'upgrade' ? viewer : lamp;
      const observed = scenario === 'upgrade' ? { ...lamp, share: { ...lamp.share, version: 6, updatedAt: 600 } }
        : scenario === 'older-version' ? { ...viewer, share: { ...viewer.share, version: 3, updatedAt: 300 } }
        : scenario === 'older-grant' ? { ...viewer, share: { ...viewer.share, shareId: 'previous', createdAt: 50 } }
        : viewer;
      try {
        start(initial);
        const first = response(observed);
        get.mockReturnValueOnce(of(scenario === 'partial' ? first.clone({ status: 206 }) : first))
          .mockReturnValueOnce(confirm);
        const read = f.page.loadShares();
        if (scenario !== 'partial') {
          await vi.waitFor(() => expect(confirm.observed).toBe(true));
          if (scenario === 'account') f.data.sessionEpoch++;
          if (scenario === 'new-directory') f.data.share.received = [fan, initial];
          confirm.error(new TimeoutError());
        }
        await read;
        expect(get).toHaveBeenCalledTimes(scenario === 'partial' ? 1 : 2);
        expect(f.page.receivedDevices).toEqual(scenario === 'new-directory' ? [fan, initial] : [initial, fan]);
        expect(f.data.device.dict.lamp.data).toMatchObject({
          shareId: 'G1', accessRole: initial.share.role, canCommand: scenario !== 'upgrade',
        });
        expect(f.data.device.dict.lamp.config.canEditConsole).toBe(scenario !== 'upgrade');
        expect(loadDeviceCatalog(scope)?.find(row => row.device.logicalDeviceId === 'lamp')?.access?.role)
          .toBe(initial.share.role);
        expect(f.data.device.list).toContain('fan');
      } finally { confirm.complete(); close(); }
    });

  it('does not enable new control from a first read if the confirmation no longer lists that grant', async () => {
    const { f, scope, lamp, fan, viewer, get, response, start, close } = receivedCards('upgrade-gap');
    try {
      start(viewer);
      const next = { ...lamp, share: { ...lamp.share, version: 6, updatedAt: 600 } };
      get.mockReturnValueOnce(of(response(next))).mockReturnValueOnce(of(response(fan)))
        .mockReturnValueOnce(of(response(next, fan)));
      await f.page.loadShares();
      expect(f.page.receivedDevices).toEqual([fan]);
      expect(f.data.device.dict.lamp.data.canCommand).toBe(false);
      expect(f.data.device.dict.lamp.config.canEditConsole).toBe(false);
      expect(loadDeviceCatalog(scope)?.find(r => r.device.logicalDeviceId === 'lamp')?.access?.role).toBe('viewer');
      await f.page.loadShares();
      expect(f.data.device.dict.lamp.data.canCommand).toBe(true);
      expect(f.data.device.dict.lamp.config.canEditConsole).toBe(true);
      expect(get).toHaveBeenCalledTimes(3);
    } finally { close(); }
  });

  it('retains the latest same-role version across an empty directory until a card is confirmed missing', async () => {
    const { f, scope, lamp, fan, viewer, get, response, start, close } = receivedCards('version-gap');
    try {
      // The first and last confirmed permissions match, but the intervening operator grant is obsolete.
      start({ ...viewer, share: { ...viewer.share, version: 3, updatedAt: 300 } });
      get.mockReturnValueOnce(of(response(viewer, fan)))
        .mockReturnValueOnce(of(response(viewer))).mockReturnValueOnce(of(response()))
        .mockReturnValueOnce(of(response(lamp)));
      await f.page.loadShares();
      expect(f.page.receivedDevices[0].share.version).toBe(5);
      await f.page.loadShares();
      expect(f.page.receivedDevices).toEqual([]);
      expect(f.data.device.list).toEqual(['owned', 'lamp']);
      await f.page.loadShares();
      expect(get).toHaveBeenCalledTimes(4);
      expect(f.page.receivedDevices).toEqual([viewer]);
      expect(f.data.device.dict.lamp.data).toMatchObject({ accessRole: 'viewer', canCommand: false });
      expect(loadDeviceCatalog(scope)?.find(row => row.shared)?.access?.role).toBe('viewer');
    } finally { close(); }
  });

  it('waits for both directories before retiring an explicitly revoked grant', async () => {
    const { f, scope, lamp, fan, get, response, start, close } = receivedCards('revoked');
    const confirm = new Subject<ReturnType<typeof response>>();
    const revoked: DeviceV2ReceivedDevice = { ...lamp, share: {
      ...lamp.share, state: 'revoked', version: 5, updatedAt: 500, revokedAt: 500,
    } };
    try {
      start();
      get.mockReturnValueOnce(of(response(revoked, fan))).mockReturnValueOnce(confirm);
      const read = f.page.loadShares();
      await vi.waitFor(() => expect(confirm.observed).toBe(true));
      expect(f.data.device.list).toContain('lamp');
      expect(loadDeviceCatalog(scope)?.some(row => row.access?.shareId === 'G1')).toBe(true);
      confirm.next(response(revoked, fan));
      await read;
      expect(get).toHaveBeenCalledTimes(2);
      expect(f.page.receivedDevices).toEqual([fan]);
      expect(f.data.device.list).toEqual(['owned', 'fan']);
      expect(loadDeviceCatalog(scope)?.some(row => row.access?.shareId === 'G1')).toBe(false);
      expect(f.data.hasLeftShare('lamp', 'G1')).toBe(false);
      expect(f.sharing.leaveShare).not.toHaveBeenCalled();
    } finally { confirm.complete(); close(); }
  });

  it('preserves narrower live console capabilities when only another grant changes', async () => {
    const { f, lamp, fan, viewer, get, response, start, close } = receivedCards('live-console');
    try {
      start();
      installConsole(f.data.device.dict.lamp, {
        logicalDeviceId: 'lamp', name: 'Lamp', deviceType: 'diy', revision: 7, layout: null,
        uiConfig: {}, defaultMode: 'normal', availableModes: ['normal'],
        capabilities: { canRead: true, canCommand: false, commandEndpointKeys: [],
          canEditConsole: false, canManageSharing: false },
      });
      const changedFan = { ...fan, share: { ...viewer.share, shareId: 'F' } };
      get.mockReturnValueOnce(of(response(lamp, changedFan)));
      await f.page.loadShares();
      expect(f.page.receivedDevices).toEqual([lamp, changedFan]);
      expect(f.data.device.dict.fan.data).toMatchObject({ accessRole: 'viewer', canCommand: false });
      expect(f.data.device.dict.lamp.data).toMatchObject({ accessRole: 'operator', canCommand: false, commandEndpointKeys: [] });
      expect(f.data.device.dict.lamp.config.canEditConsole).toBe(false);
    } finally { close(); }
  });

  it('rechecks the last shared home card when a second revocation lands during confirmation', async () => {
    const f = fixture();
    const scope = { authority: API.BASE_URL, accountId: 'recipient-consecutive' };
    f.data.auth.uuid = scope.accountId;
    const card = (id: string) => ({
      logicalDeviceId: id, name: id, deviceType: 'diy', cloudEnabled: true, state: 'active',
      share: { shareId: id + '-grant', role: 'viewer', state: 'active', version: 1 },
    });
    const lamp = card('lamp'), fan = card('fan');
    try {
      f.data.loadGatewayData({ id: scope.accountId }, [], [lamp, fan]);
      f.sharing.listReceived.mockResolvedValueOnce([fan]).mockResolvedValue([]);
      f.page.ngOnInit();
      f.page.tab = 'received';
      f.page.ionViewDidEnter();
      const check = f.sharing.watchOwnerChanges.mock.calls[0][0];
      const tick = () => check(false, () => true);

      await tick(); await tick();
      expect(f.page.receivedDevices).toEqual([]);
      expect(f.data.device.list).toEqual(['fan']);
      expect(loadDeviceCatalog(scope)?.map(row => row.access?.shareId)).toEqual(['fan-grant']);
      await tick();
      expect(f.sharing.listReceived).toHaveBeenCalledTimes(2);
      await tick();
      expect(f.data.device.list).toEqual([]);
      expect(loadDeviceCatalog(scope) ?? []).toEqual([]);
      expect(f.data.hasLeftShare('fan', 'fan-grant')).toBe(false);

      await tick(); await tick();
      expect(f.sharing.listReceived).toHaveBeenCalledTimes(4);
      expect(f.sharing.listPendingInvitations).not.toHaveBeenCalled();
      expect(f.sharing.leaveShare).not.toHaveBeenCalled();
    } finally { f.page.ngOnDestroy(); removeDeviceCatalog(scope); }
  });

  it.each(['offline', 'transient gap', 'regranted', 'account', 'leave'])('preserves a shared card across %s during confirmation', async reason => {
    const f = fixture(), confirm = deferred<any[]>();
    const scope = { authority: API.BASE_URL, accountId: 'recipient-confirm' };
    f.data.auth.uuid = scope.accountId;
    const lamp = { logicalDeviceId: 'lamp', name: 'Lamp', deviceType: 'diy', cloudEnabled: true };
    const shared = (shareId: string) => ({ ...lamp, share: { shareId, state: 'active', role: 'viewer', version: 1 } });
    const restore = (id: string) => f.data.loadGatewayData({ id: scope.accountId }, [], [shared(id)]);
    try {
      restore('old');
      f.sharing.listReceived.mockResolvedValueOnce([]);
      if (reason === 'offline') f.sharing.listReceived.mockRejectedValueOnce(Error('incomplete'));
      else f.sharing.listReceived.mockReturnValueOnce(confirm.promise);
      f.page.tab = 'received';
      f.page.ionViewDidEnter();
      const read = f.sharing.watchOwnerChanges.mock.calls[0][0](true, () => true);
      await vi.waitFor(() => expect(f.sharing.listReceived).toHaveBeenCalledTimes(2));
      if (reason === 'regranted') restore('next');
      if (reason === 'account') f.data.sessionEpoch++;
      if (reason === 'leave') f.page.ionViewWillLeave();
      confirm.resolve(reason === 'transient gap' ? [shared('old')] : []);
      await read;
      const expected = reason === 'regranted' ? 'next' : 'old';
      expect(f.page.receivedDevices).toEqual([shared(expected)]);
      expect(f.data.device.dict.lamp.data.shareId).toBe(expected);
      expect(loadDeviceCatalog(scope)?.[0].access?.shareId).toBe(expected);
      expect(f.data.hasLeftShare('lamp', 'old')).toBe(false);
      expect(f.sharing.leaveShare).not.toHaveBeenCalled();
    } finally { f.page.ngOnDestroy(); removeDeviceCatalog(scope); }
  });

  it.each(['left', 'regranted', 'owned', 'unconfirmed'])('updates the home and offline catalogs after leave (%s)', async mode => {
    const state = new DataService();
    const scope = { authority: API.BASE_URL, accountId: 'catalog-reader' };
    const item = { logicalDeviceId: 'shared', name: 'Light', deviceType: 'diy', cloudEnabled: true, state: 'active' };
    const grant = { shareId: 'prior', role: 'viewer', state: 'active' };
    const other = { ...item, logicalDeviceId: 'other', share: { ...grant, shareId: 'keep' } };
    const refresh = (shareId: string, owned = false) => state.loadGatewayData({ id: scope.accountId } as any,
      owned ? [item as any] : [], (owned ? [other] : [{ ...item, share: { ...grant, shareId } }, other]) as any);
    try {
      state.auth = { uuid: scope.accountId, accessToken: 'test', refreshToken: 'refresh', tokenType: 'bearer' };
      refresh('prior');
      const f = fixture(state), pending = deferred<any>();
      f.sharing.leaveShare.mockReturnValueOnce(pending.promise);
      f.users.getAllInfo.mockRejectedValueOnce(Error('connection lost'));
      const leave = f.page.leaveShare('shared', 'prior');
      await vi.waitFor(() => expect(f.sharing.leaveShare).toHaveBeenCalledExactlyOnceWith('shared', 'prior'));
      if (mode === 'regranted') refresh('next');
      if (mode === 'owned') refresh('', true);
      pending.resolve({ share: { shareId: 'prior', state: mode === 'unconfirmed' ? 'active' : 'revoked' } });
      await leave;
      const ids = mode === 'left' ? ['other'] : ['shared', 'other'];
      expect(state.device.list).toEqual(ids);
      expect(Object.keys(state.device.dict)).toEqual(ids);
      const persisted = loadDeviceCatalog(scope)!;
      expect(persisted.map(row => row.device.logicalDeviceId)).toEqual(ids);
      if (mode === 'left') {
        refresh('prior');
        expect(state.device.list).toEqual(['other']);
        expect(loadDeviceCatalog(scope)?.map(row => row.device.logicalDeviceId)).toEqual(['other']);
        refresh('fresh');
        expect(state.device.dict['shared'].data.shareId).toBe('fresh');
      }
      if (mode === 'regranted') expect(persisted[0].access?.shareId).toBe('next');
      if (mode === 'owned') expect(persisted[0].shared).toBe(false);
      expect(f.sharing.leaveShare).toHaveBeenCalledTimes(1);
    } finally {
      removeDeviceCatalog(scope);
      sessionStorage.clear();
    }
  });
  it.each(['account', 'destroy'])('retires leave callbacks on %s before another account is refreshed', async change => {
    const f = fixture(); f.page.ngOnInit();
    f.data.share.received = [{ logicalDeviceId: 'shared', share: { state: 'active', shareId: 'prior' } }];
    const pending = deferred<any>();
    f.sharing.leaveShare.mockReturnValueOnce(pending.promise);
    const task = f.page.leaveShare('shared', 'prior');
    await vi.waitFor(() => expect(f.sharing.leaveShare).toHaveBeenCalledExactlyOnceWith('shared', 'prior'));
    if (change === 'account') { f.data.sessionEpoch++; f.data.authDataChanged.next(); }
    else f.page.ngOnDestroy();
    pending.resolve({ share: { state: 'revoked', shareId: 'prior' }, realtimeRefreshPending: false });
    await task;
    expect(f.data.hasLeftShare('shared', 'prior')).toBe(change === 'destroy');
    expect(f.users.getAllInfo).not.toHaveBeenCalled();
    expect(f.notices.showToast).not.toHaveBeenCalled();
    if (change === 'account') f.page.ngOnDestroy();
  });
  it('does not revive a left device from a prior list or request another leave on catalog refresh failure', async () => {
    const f = fixture(), stale = deferred<any[]>();
    const item = { logicalDeviceId: 'shared', share: { state: 'active', shareId: 's' } };
    f.data.share.received = [item, { logicalDeviceId: 'other' }];
    f.sharing.listReceived.mockReturnValueOnce(stale.promise);
    const loading = f.page.loadShares();
    f.sharing.leaveShare.mockResolvedValue({ share: { state: 'revoked', shareId: 's' }, realtimeRefreshPending: false });
    f.users.getAllInfo.mockRejectedValue(new Error('offline'));
    await f.page.leaveShare('shared', 's');
    stale.resolve([item]); await loading;
    expect(f.page.receivedDevices).toEqual([{ logicalDeviceId: 'other' }]);
    expect(f.sharing.leaveShare).toHaveBeenCalledTimes(1);
    expect(f.notices.showToast).toHaveBeenCalledWith(expect.stringMatching(/已退出分享.*刷新/));
  });
  it('DS-5 warm entry reads received, each owner and inbox once rather than treating the initial snapshot as a new load', async () => {
    const f = fixture(), received = deferred<any[]>(), owner = deferred<any>(), inbox = deferred<any>();
    f.data.device = { list: ['owned'], dict: { owned: { config: { isShared: false } } } };
    f.data.deviceDataLoader.next(true);
    f.sharing.listReceived.mockReturnValue(received.promise);
    f.sharing.listDevice.mockReturnValue(owner.promise);
    f.sharing.listPendingInvitations.mockReturnValue(inbox.promise);
    try {
      f.page.ngOnInit(); f.page.ionViewWillEnter();
      expect(f.sharing.listReceived).toHaveBeenCalledTimes(1);
      expect(f.sharing.listDevice).toHaveBeenCalledTimes(1);
      expect(f.sharing.listDevice).toHaveBeenCalledWith('owned');
      expect(f.sharing.listPendingInvitations).toHaveBeenCalledTimes(1);
      expect(f.sharing.acceptInvitation).not.toHaveBeenCalled(); expect(f.sharing.leaveShare).not.toHaveBeenCalled();
    } finally {
      received.resolve([]); owner.resolve({ logicalDeviceId: 'owned', shares: [], invitations: [] });
      inbox.resolve({ items: [], nextCursor: null }); await Promise.resolve(); await Promise.resolve();
      f.page.ngOnDestroy();
    }
  });
  it('DS-5 cold replay remains inert while later real loaded notifications still refresh', async () => {
    const f = fixture();
    try {
      f.page.ngOnInit(); expect(f.sharing.listReceived).not.toHaveBeenCalled();
      f.page.ionViewWillEnter(); await vi.waitFor(() => expect(f.page.loaded).toBe(true));
      expect(f.sharing.listReceived).toHaveBeenCalledTimes(1);
      f.data.deviceDataLoader.next(false); expect(f.sharing.listReceived).toHaveBeenCalledTimes(1);
      f.data.deviceDataLoader.next(true);
      expect(f.sharing.listReceived).toHaveBeenCalledTimes(2);
      await Promise.resolve(); await Promise.resolve();
      expect(f.sharing.listPendingInvitations).toHaveBeenCalledTimes(2);
      expect(f.sharing.acceptInvitation).not.toHaveBeenCalled(); expect(f.sharing.leaveShare).not.toHaveBeenCalled();
    } finally { f.page.ngOnDestroy(); }
  });
  it('DS-5 a failed warm read waits for explicit refresh rather than getting a second initial request', async () => {
    const f = fixture(); f.data.deviceDataLoader.next(true);
    f.sharing.listReceived.mockRejectedValueOnce(new Error('offline'));
    try {
      f.page.ngOnInit(); f.page.ionViewWillEnter(); await vi.waitFor(() => expect(f.page.loaded).toBe(true));
      expect(f.sharing.listReceived).toHaveBeenCalledTimes(1); expect(f.page.loadError).toContain('部分');
      await Promise.resolve(); await Promise.resolve(); expect(f.sharing.listReceived).toHaveBeenCalledTimes(1);
      await f.page.loadShares(); expect(f.sharing.listReceived).toHaveBeenCalledTimes(2); expect(f.page.loadError).toBe('');
      expect(f.sharing.acceptInvitation).not.toHaveBeenCalled(); expect(f.sharing.leaveShare).not.toHaveBeenCalled();
    } finally { f.page.ngOnDestroy(); }
  });
  it.each(['account', 'destroy'])('DS-5 retires the single warm read after %s without restoring stale owner or inbox state', async change => {
    const f = fixture(), received = deferred<any[]>(), owner = deferred<any>(), inbox = deferred<any>();
    f.data.device = { list: ['owned'], dict: { owned: { config: { isShared: false } } } };
    f.data.deviceDataLoader.next(true);
    f.sharing.listReceived.mockReturnValueOnce(received.promise);
    f.sharing.listDevice.mockReturnValue(owner.promise);
    f.sharing.listPendingInvitations.mockReturnValueOnce(inbox.promise);
    f.page.ngOnInit(); f.page.ionViewWillEnter();
    if (change === 'account') {
      f.data.auth = { uuid: 'next-owner', accessToken: 'next-test-access' };
      f.data.sessionEpoch++; f.data.device = { list: [], dict: {} }; f.data.authDataChanged.next();
    } else f.page.ngOnDestroy();
    received.resolve([]); owner.resolve({ logicalDeviceId: 'owned', shares: [], invitations: [] });
    inbox.resolve({ items: [], nextCursor: null });
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    expect(f.data.share.byDevice).toEqual({}); expect(f.page.pendingInvitations).toEqual([]);
    f.page.ngOnDestroy();
    const calls = f.sharing.listReceived.mock.calls.length;
    f.data.deviceDataLoader.next(true); f.data.authDataChanged.next();
    expect(f.sharing.listReceived).toHaveBeenCalledTimes(calls);
    expect(f.sharing.acceptInvitation).not.toHaveBeenCalled(); expect(f.sharing.leaveShare).not.toHaveBeenCalled();
  });
  it('keeps owner and received categories and sends paste to confirmation, never directly accepts', async () => {
    const f = fixture();
    expect(f.page.tab).toBe('sharing');
    f.page.changeTab('received');
    expect(f.page.tab).toBe('received');
    f.page.changeTab('sharing');
    expect(f.page.tab).toBe('sharing');
    f.page.changeTab('other');
    expect(f.page.tab).toBe('sharing');
    await f.page.showAcceptInvitation();
    const confirm = f.alerts.create.mock.calls[0][0].buttons[1];
    expect(await confirm.handler({ code: 'bad' })).toBe(false);
    expect(await confirm.handler({ code: 'diandeng://share/' + 'A'.repeat(43) })).toBe(true);
    expect(f.invitation.preparePastedInvitation).toHaveBeenCalledExactlyOnceWith('A'.repeat(43), 'manual');
    expect(f.invitation.stage).not.toHaveBeenCalled();
    expect(f.nav.navigateForward).toHaveBeenCalledExactlyOnceWith('/share-invitation');
    expect(f.abandon).not.toHaveBeenCalled();
    expect(f.sharing.acceptInvitation).not.toHaveBeenCalled();
  });
  it.each(['diandeng://console/', 'https://example.test/view/s/'])('opens a manually entered read-only link via %s without a grant', async prefix => {
    environment.consoleWebBaseUrl = 'https://example.test/view';
    const f = fixture(), token = 'A'.repeat(43);
    await f.page.showAcceptInvitation();
    const confirm = f.alerts.create.mock.calls[0][0].buttons[1];
    expect(await confirm.handler({ code: 'https://other.test/view/s/' + token })).toBe(false);
    expect(await confirm.handler({ code: prefix + token })).toBe(true);
    expect(f.nav.navigateForward).toHaveBeenCalledExactlyOnceWith(['/s', token]);
    expect(f.invitation.preparePastedInvitation).not.toHaveBeenCalled();
    expect(f.invitation.stage).not.toHaveBeenCalled();
    expect(f.sharing.acceptInvitation).not.toHaveBeenCalled();
  });
  it('keeps the paste dialog open when the deployment cannot open a read-only console', async () => {
    environment.deployment = { ...localCapabilities, consoleLinks: false };
    const f = fixture();
    await f.page.showAcceptInvitation();
    const confirm = f.alerts.create.mock.calls[0][0].buttons[1];
    expect(await confirm.handler({ code: 'diandeng://console/' + 'A'.repeat(43) })).toBe(false);
    expect(f.notices.showToast).toHaveBeenCalledWith(expect.stringContaining('未开放多人查看'));
    expect(f.nav.navigateForward).not.toHaveBeenCalled();
    expect(f.invitation.preparePastedInvitation).not.toHaveBeenCalled();
  });
  it('keeps a bare code manual, serializes confirmation and drops only the cancelled navigation', async () => {
    const f = fixture(), code = 'A'.repeat(43), transition = deferred<boolean>();
    await f.page.showAcceptInvitation();
    const confirm = f.alerts.create.mock.calls[0][0].buttons[1];
    f.nav.navigateForward.mockReturnValueOnce(transition.promise);
    const attempt = confirm.handler({ code });
    expect(await confirm.handler({ code })).toBe(false);
    expect(f.invitation.preparePastedInvitation).toHaveBeenCalledExactlyOnceWith(code, 'manual');
    transition.resolve(false);
    expect(await attempt).toBe(false);
    expect(f.abandon).toHaveBeenCalledOnce();
    f.nav.navigateForward.mockRejectedValueOnce(new Error('offline'));
    expect(await confirm.handler({ code })).toBe(false);
    expect(f.abandon).toHaveBeenCalledTimes(2);
    expect(await confirm.handler({ code })).toBe(true);
    expect(f.abandon).toHaveBeenCalledTimes(2);
    expect(f.nav.navigateForward.mock.calls).toEqual(Array(3).fill(['/share-invitation']));
  });
  it('keeps received devices usable when an owner inventory fails', async () => {
    const f = fixture(); f.data.device.list = ['own-device'];
    f.sharing.listDevice.mockRejectedValue(new Error('offline'));
    f.sharing.listReceived.mockResolvedValue([{ logicalDeviceId: 'shared' }]);
    await f.page.loadShares();
    expect(f.page.receivedDevices).toEqual([{ logicalDeviceId: 'shared' }]);
    expect(f.page.loadError).toContain('部分'); expect(f.page.loaded).toBe(true);
  });
  it('dismisses an open paste dialog on account change and ignores its old callback', async () => {
    const f = fixture(); f.page.ngOnInit();
    const dismiss = vi.fn(async () => true);
    f.alerts.create.mockResolvedValueOnce({ present: async () => {}, dismiss, onDidDismiss: () => new Promise(() => {}) });
    await f.page.showAcceptInvitation();
    const confirm = f.alerts.create.mock.calls[0][0].buttons[1];
    f.data.sessionEpoch++; f.data.authDataChanged.next();
    expect(await confirm.handler({ code: 'A'.repeat(43) })).toBe(false);
    expect(f.invitation.preparePastedInvitation).not.toHaveBeenCalled();
    expect(dismiss).toHaveBeenCalledTimes(1);
    expect(f.invitation.stage).not.toHaveBeenCalled();
    expect(f.nav.navigateForward).not.toHaveBeenCalled();
    f.page.ngOnDestroy();
  });
  it('keeps a terminal invitation off the overview when a later GET lags behind', async () => {
    const f = fixture();
    const pending = { invitationId: 'closed', state: 'pending', expiresAt: Date.now() + 60_000 };
    const other = { ...pending, invitationId: 'another' };
    const owner = { logicalDeviceId: 'owned', shares: [], invitations: [pending, other] };
    f.data.device = { list: ['owned'], dict: { owned: { config: { isShared: false } } } };
    f.sharing.listDevice.mockResolvedValueOnce({ ...owner, invitations: [{ ...pending, state: 'accepted' }, other] })
      .mockResolvedValue(owner);
    try {
      await f.page.loadShares();
      await f.page.loadShares();
      expect(f.sharing.listDevice).toHaveBeenCalledTimes(2);
      expect(f.page.pendingShareCount('owned')).toBe(1);
      expect(f.data.share.byDevice.owned.invitations).toEqual([other]);
      expect(owner.invitations).toEqual([pending, other]);
      expect(f.page.activeShareCount('owned')).toBe(0);
      expect(f.notices.showToast).not.toHaveBeenCalled();
    } finally { f.page.ngOnDestroy(); }
  });

  it('does not let an earlier manager read undo a concurrently confirmed owner grant change', async () => {
    const f = fixture(), stale = deferred<any>();
    f.data.device.list = ['owned']; f.sharing.listDevice.mockReturnValueOnce(stale.promise);
    const loading = f.page.loadShares();
    const changed = { logicalDeviceId: 'owned', shares: [{ shareId: 's', state: 'revoked' }] };
    f.data.share.byDevice = { owned: changed };
    stale.resolve({ logicalDeviceId: 'owned', shares: [{ shareId: 's', state: 'active' }] }); await loading;
    expect(f.data.share.byDevice.owned).toBe(changed);
    expect(f.page.activeShareCount('owned')).toBe(0);
  });
  it('keeps owned devices separate from received shares with the new category controls', () => {
    const f = fixture();
    f.data.device = { list: ['owned', 'shared'], dict: {
      owned: { config: { isShared: false } }, shared: { config: { isShared: true } },
    } };
    f.data.share.received = [{ logicalDeviceId: 'shared' }];
    expect(f.page.shareableDeviceList).toEqual(['owned']);
    expect(f.page.receivedDevices).toEqual([{ logicalDeviceId: 'shared' }]);
  });
  it('cannot write old-account inventory back after an account change', async () => {
    const f = fixture(); let resolve!: (v: unknown) => void;
    f.sharing.listReceived.mockReturnValue(new Promise(done => { resolve = done; }));
    const task = f.page.loadShares(); f.data.sessionEpoch++;
    resolve([{ logicalDeviceId: 'old-account' }]); await task;
    expect(f.data.share.received).toEqual([]);
  });

  it('expires owner and inbox counts together, then waits for a confirmed member before notifying', async () => {
    vi.useFakeTimers();
    const f = fixture(), expiresAt = Date.now() + 1000;
    const row = { invitationId: 'outgoing', state: 'pending', expiresAt };
    const incoming = { ...row, invitationId: 'A'.repeat(22), targeted: true };
    const owner = { logicalDeviceId: 'owned', shares: [], invitations: [row] };
    f.data.device.list = ['owned'];
    f.sharing.listDevice.mockResolvedValue(owner);
    f.sharing.listPendingInvitations.mockResolvedValue({ items: [incoming], nextCursor: null });
    try {
      f.page.ngOnInit();
      await f.page.loadShares();
      f.page.ionViewDidEnter();
      const check = f.sharing.watchOwnerChanges.mock.calls[0][0];
      await vi.advanceTimersByTimeAsync(999);
      expect(f.page.pendingShareCount('owned')).toBe(1);
      expect(f.page.pendingInvitations).toEqual([incoming]);
      f.cd.markForCheck.mockClear();
      await vi.advanceTimersByTimeAsync(1);
      expect(f.cd.markForCheck).toHaveBeenCalledOnce();
      expect(f.page.pendingShareCount('owned')).toBe(0);
      expect(f.page.pendingInvitations).toEqual([]);
      expect(f.data.share.byDevice.owned.invitations).toEqual([row]);
      f.page.openPendingInvitation(incoming.invitationId);
      expect(f.invitation.prepareDirectedInvitation).not.toHaveBeenCalled();
      expect(f.nav.navigateForward).not.toHaveBeenCalled();
      await check(false, () => true);
      expect(f.sharing.listDevice).toHaveBeenCalledOnce();
      expect(f.sharing.listPendingInvitations).toHaveBeenCalledOnce();
      await check(true, () => true);
      expect(f.page.pendingShareCount('owned')).toBe(0);
      expect(f.notices.showToast).not.toHaveBeenCalled();
      f.sharing.listDevice.mockResolvedValue({ ...owner, invitations: [], shares: [{ shareId: 'member', state: 'active' }] });
      await check(true, () => true);
      expect(f.page.activeShareCount('owned')).toBe(1);
      expect(f.notices.showToast).toHaveBeenCalledOnce();
    } finally { f.page.ngOnDestroy(); vi.useRealTimers(); }
  });

  it('keeps a cursor through an expired first page and an offline retry, ignoring expired duplicates', async () => {
    vi.useFakeTimers();
    const f = fixture(), expired = { invitationId: 'A'.repeat(22), state: 'pending', expiresAt: Date.now() };
    const valid = { ...expired, invitationId: 'B'.repeat(22), expiresAt: Date.now() + 1000 };
    f.page.tab = 'received';
    f.sharing.listPendingInvitations.mockResolvedValueOnce({ items: [expired], nextCursor: 'next' })
      .mockRejectedValueOnce(Error('offline'))
      .mockResolvedValueOnce({ items: [expired, valid], nextCursor: null });
    try {
      await f.page.loadPendingInvitations();
      expect(f.page.pendingInvitations).toEqual([]);
      expect(f.page.invitationCursor).toBe('next');
      await f.page.loadPendingInvitations(true);
      expect(f.page.invitationError).toBeTruthy();
      expect(f.page.invitationCursor).toBe('next');
      await f.page.loadPendingInvitations(true);
      expect(f.sharing.listPendingInvitations).toHaveBeenLastCalledWith('next');
      expect(f.page.invitationError).toBe('');
      expect(f.page.pendingInvitations).toEqual([valid]);
      f.page.openPendingInvitation(expired.invitationId);
      f.page.openPendingInvitation(valid.invitationId);
      expect(f.invitation.prepareDirectedInvitation).toHaveBeenCalledExactlyOnceWith(valid.invitationId);
      // The click can arrive before a suspended WebView runs its timer.
      vi.setSystemTime(valid.expiresAt);
      f.page.openPendingInvitation(valid.invitationId);
      expect(f.invitation.prepareDirectedInvitation).toHaveBeenCalledOnce();
    } finally { f.page.ngOnDestroy(); vi.useRealTimers(); }
  });

  it('rechecks a suspended inbox on resume, schedules the next deadline and cancels on leave', async () => {
    vi.useFakeTimers();
    const f = fixture(), now = Date.now();
    const rows = [1, 2, 3].map(n => ({ invitationId: String(n), state: 'pending', expiresAt: now + n * 1000 }));
    f.sharing.listPendingInvitations.mockResolvedValue({ items: rows, nextCursor: null });
    try {
      f.page.ngOnInit();
      f.page.tab = 'received';
      await f.page.loadPendingInvitations();
      f.active.next(false);
      f.cd.markForCheck.mockClear();
      await vi.advanceTimersByTimeAsync(1500);
      expect(f.cd.markForCheck).not.toHaveBeenCalled();
      f.active.next(true);
      expect(f.cd.markForCheck).toHaveBeenCalledOnce();
      expect(f.page.pendingInvitations).toEqual(rows.slice(1));
      await vi.advanceTimersByTimeAsync(500);
      expect(f.cd.markForCheck).toHaveBeenCalledTimes(2);
      expect(f.page.pendingInvitations).toEqual(rows.slice(2));
      f.page.ionViewWillLeave();
      f.cd.markForCheck.mockClear();
      await vi.advanceTimersByTimeAsync(1000);
      expect(f.cd.markForCheck).not.toHaveBeenCalled();
      expect(f.sharing.listPendingInvitations).toHaveBeenCalledOnce();
    } finally { f.page.ngOnDestroy(); vi.useRealTimers(); }
  });

  it.each(['cancel', 'reject'])('releases the pending invitation after %s and allows a fresh retry', async mode => {
    const f = fixture(), id = 'A'.repeat(22);
    f.sharing.listPendingInvitations.mockResolvedValueOnce({ items: [{ invitationId: id }] as any, nextCursor: null });
    await f.page.loadPendingInvitations();
    if (mode === 'cancel') f.nav.navigateForward.mockResolvedValueOnce(false);
    else f.nav.navigateForward.mockRejectedValueOnce(new Error('navigation failed'));
    await f.page.openPendingInvitation(id);
    expect(f.abandon).toHaveBeenCalledOnce();
    expect(f.notices.showToast).toHaveBeenCalledWith(overview.INVITE_OPEN_FAILED);
    await f.page.openPendingInvitation(id);
    expect(f.nav.navigateForward).toHaveBeenCalledTimes(2);
    expect(f.abandon).toHaveBeenCalledOnce();
    expect(f.sharing.acceptInvitation).not.toHaveBeenCalled();
  });

  it('shows only real pending invitations, paginates and opens the common confirmation page', async () => {
    const f = fixture(), id = 'A'.repeat(22);
    f.sharing.listPendingInvitations.mockResolvedValueOnce({ items: [{ invitationId: id }] as any, nextCursor: id as any });
    await f.page.loadPendingInvitations(); expect(f.page.pendingInvitations).toHaveLength(1);
    expect(f.page.receivedDevices).toHaveLength(0);
    f.page.openPendingInvitation(id); expect(f.invitation.prepareDirectedInvitation).toHaveBeenCalledWith(id);
    expect(f.nav.navigateForward).toHaveBeenCalledWith('/share-invitation');
    expect(f.sharing.acceptInvitation).not.toHaveBeenCalled();
    f.sharing.listPendingInvitations.mockResolvedValueOnce({ items: [{ invitationId: 'other' }] as any, nextCursor: null });
    await f.page.loadPendingInvitations(true); expect(f.page.pendingInvitations).toHaveLength(2);
    expect(f.sharing.listPendingInvitations).toHaveBeenLastCalledWith(id);
  });

  it('isolates inbox failures and clears loaded and late old-account entries', async () => {
    const f = fixture(); f.page.ngOnInit();
    f.sharing.listPendingInvitations.mockRejectedValueOnce(new Error('offline'));
    await f.page.loadPendingInvitations(); expect(f.page.invitationError).toContain('暂未刷新');
    expect(f.page.loadError).toBe('');
    f.page.pendingInvitations = [{ invitationId: 'old' }] as any;
    let resolve!: (v: unknown) => void;
    f.sharing.listPendingInvitations.mockReturnValue(new Promise(done => { resolve = done; }));
    const task = f.page.loadPendingInvitations(); f.data.auth = null; f.data.sessionEpoch++; f.data.authDataChanged.next();
    expect(f.page.pendingInvitations).toEqual([]);
    resolve({ items: [{ invitationId: 'old' }], nextCursor: null }); await task;
    expect(f.page.pendingInvitations).toEqual([]); f.page.ngOnDestroy();
  });
});
