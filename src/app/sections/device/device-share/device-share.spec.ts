import { DeviceSharePage } from './device-share';
import { BehaviorSubject, Subject, Subscription } from 'rxjs';
import { GatewayHttpError } from 'src/app/core/model/response.model';
import { DeviceV2SharingService } from 'src/app/core/services/device-v2-sharing.service';

import { environment } from 'src/environments/environment';
import { cloudBetaCapabilities, localCapabilities } from 'src/environments/deployment';

const originalDeployment = environment.deployment;
beforeEach(() => { environment.deployment = localCapabilities; });
afterEach(() => { environment.deployment = originalDeployment; });

describe('DeviceSharePage sharing contract', () => {
  it('blocks closed email and Console access without blocking open invitations', async () => {
    environment.deployment = cloudBetaCapabilities;
    try {
      const f = fixture();
      f.page.device = { cloudEnabled: true, config: { mode: 'bbp2', isShared: false } };
      expect(f.page.supportsConsoleLink).toBe(false);
      await f.page.refreshLink(); await f.page.inviteAccount();
      await f.page.addShare('reader@example.com');
      expect(f.page.permissionsOpen).toBe(false);
      expect(f.alerts.create).not.toHaveBeenCalled();
      expect(f.sharing.createInvitation).not.toHaveBeenCalled();
      await f.page.addShare(); expect(f.page.permissionsOpen).toBe(true);
    } finally { environment.deployment = localCapabilities; }
  });
  function fixture() {
    const device = { cloudEnabled: false, config: { mode: 'bbp2', isShared: false } };
    const data = { share: { byDevice: {} }, sessionEpoch: 1, auth: { uuid: 'owner' } as { uuid: string } | null,
      authRestoreCompleted: new BehaviorSubject(true), initCompleted: new BehaviorSubject(true),
      authDataChanged: new Subject<void>(), deviceDataLoader: new BehaviorSubject(true),
      getDevice: vi.fn(() => device) };
    const sharing = { watchOwnerChanges: vi.fn(), createInvitation: vi.fn(), revokeInvitation: vi.fn(), updateShare: vi.fn(), revokeShare: vi.fn(),
      listDevice: vi.fn().mockResolvedValue({ logicalDeviceId: 'device-one', shares: [], invitations: [] }) };
    const alerts = { create: vi.fn().mockResolvedValue({ present: async () => {}, dismiss: async () => true,
      onDidDismiss: () => new Promise(() => {}) }) };
    const notices = { showToast: vi.fn() };
    const ble = { canManagePresenceCredential: vi.fn(async () => false), syncPresenceCredential: vi.fn(async () => {}) };
    const host = { get sessionVersion() { return data.sessionEpoch; }, sessionChanges: data.authDataChanged, copyText: vi.fn() };
    const consoles = { getLink: vi.fn(), revokeLink: vi.fn() };
    const active = new BehaviorSubject(true), cd = { markForCheck: vi.fn() };
    const page = new DeviceSharePage({ snapshot: { params: { id: 'device-one' } } } as any, data as any, sharing as any,
      ble as any, alerts as any, notices as any, consoles as any, host as any, cd as any, { active } as any);
    page.id = 'device-one'; page.device = device;
    return { page, sharing, alerts, notices, data, ble, host, consoles, device, active, cd };
  }

  const member = { shareId: 's', role: 'operator', commandEndpointKeys: null, state: 'active',
    memberRef: 'reader', version: 1, createdAt: 1, updatedAt: 1, revokedAt: null } as const;

  const pending = { invitationId: 'a'.repeat(22), state: 'pending', role: 'viewer', canEditConsole: false,
    commandEndpointKeys: null, targeted: false, expiresAt: Date.now() + 86_400_000 } as const;
  const ownerList = (...invitations: unknown[]) => ({ logicalDeviceId: 'device-one', shares: [], invitations });
  const open = { ...pending, invitationCode: 'A'.repeat(43) };

  it('does not restore old invitation permissions after a newer owner directory arrives', async () => {
    const f = fixture();
    const original = ownerList(pending);
    f.data.share.byDevice = { 'device-one': original };
    let finish!: (value: unknown) => void;
    Object.assign(f.sharing, { getInvitation: vi.fn(() => new Promise(resolve => { finish = resolve; })) });
    const reading = f.page.openInvitation(pending);
    expect(f.page.busyId).toBe(pending.invitationId);
    const updated = { ...pending, role: 'operator' as const };
    f.data.share.byDevice = { 'device-one': ownerList(updated) };
    finish(open);
    await reading;
    expect(f.page.invitationDetails).toBeNull();
    expect(f.page.invitationLink).toBe('');
    expect(f.page.busyId).toBe('');
    // An explicit fresh read can still open the current permissions.
    (f.sharing as any).getInvitation.mockResolvedValue({ ...open, ...updated });
    await f.page.openInvitation(updated);
    expect(f.page.invitationDetails?.role).toBe('operator');
    expect(f.page.invitationLink).toContain(open.invitationCode);
  });

  it.each(['pending', 'offline'])('stops copying and editing at the exact deadline when the directory is %s', async mode => {
    vi.useFakeTimers();
    const f = fixture(), expiresAt = Date.now() + 1000;
    const row = { ...pending, expiresAt };
    const updateInvitation = vi.fn();
    Object.assign(f.sharing, { updateInvitation });
    f.data.share.byDevice = { 'device-one': ownerList(row) };
    f.page.invitationDetails = { ...open, expiresAt };
    f.page.ionViewDidEnter();
    try {
      const check = f.sharing.watchOwnerChanges.mock.calls[0][0];
      await vi.advanceTimersByTimeAsync(999);
      expect(f.page.invitationLink).toContain(open.invitationCode);
      expect(f.page.pendingShares).toEqual([row]);
      f.cd.markForCheck.mockClear();
      await vi.advanceTimersByTimeAsync(1);
      expect(f.cd.markForCheck).toHaveBeenCalled();
      expect(f.page.invitationExpired).toBe(true);
      expect(f.page.invitationLink).toBe('');
      expect(f.page.pendingShares).toEqual([]);
      await check(false, () => true);
      expect(f.sharing.listDevice).not.toHaveBeenCalled();
      if (mode === 'offline') {
        f.sharing.listDevice.mockRejectedValueOnce(Error('offline'));
        await expect(check(true, () => true)).rejects.toThrow('offline');
      } else {
        f.sharing.listDevice.mockResolvedValueOnce(ownerList(row));
        await check(true, () => true);
      }
      await f.page.copyInvitation();
      await f.page.updateInvitationPermission('control', true);
      expect(f.host.copyText).not.toHaveBeenCalled();
      expect(updateInvitation).not.toHaveBeenCalled();
      expect(f.page.access?.invitations).toEqual([row]);
      expect(f.page.activeShares).toEqual([]);
      expect(f.notices.showToast).not.toHaveBeenCalled();
    } finally { f.page.ngOnDestroy(); vi.useRealTimers(); }
  });

  it('rechecks a suspended link on resume and cancels the next deadline on leaving', async () => {
    vi.useFakeTimers();
    const f = fixture(), expiresAt = Date.now() + 1000;
    f.page.ngOnInit();
    f.page.ionViewDidEnter();
    try {
      f.page.invitationDetails = { ...open, expiresAt };
      f.active.next(false);
      f.cd.markForCheck.mockClear();
      await vi.advanceTimersByTimeAsync(1001);
      expect(f.cd.markForCheck).not.toHaveBeenCalled();
      f.active.next(true);
      expect(f.cd.markForCheck).toHaveBeenCalled();
      await f.page.copyInvitation();
      expect(f.host.copyText).not.toHaveBeenCalled();
      f.page.invitationDetails = { ...open, invitationId: 'other', expiresAt: Date.now() + 1000 };
      expect(f.page.invitationUnavailable).toBe(false);
      f.page.ionViewWillLeave();
      f.cd.markForCheck.mockClear();
      await vi.advanceTimersByTimeAsync(1500);
      expect(f.cd.markForCheck).not.toHaveBeenCalled();
      expect(f.sharing.listDevice).not.toHaveBeenCalled();
    } finally { f.page.ngOnDestroy(); vi.useRealTimers(); }
  });

  it.each(['waiting', 'shown'])('prevents manual copying at expiry while the fallback is %s', async phase => {
    vi.useFakeTimers();
    const f = fixture(), dismiss = vi.fn(async () => true);
    let reject!: (error: Error) => void;
    f.host.copyText.mockReturnValueOnce(new Promise((_, fail) => { reject = fail; }));
    f.alerts.create.mockResolvedValueOnce({ present: async () => {}, dismiss, onDidDismiss: () => new Promise(() => {}) });
    f.page.ionViewDidEnter();
    try {
      f.page.invitationDetails = { ...open, expiresAt: Date.now() + 1000 };
      const copying = f.page.copyInvitation();
      if (phase === 'waiting') await vi.advanceTimersByTimeAsync(1000);
      reject(Error('clipboard'));
      await copying;
      if (phase === 'shown') {
        expect(f.alerts.create).toHaveBeenCalledOnce();
        await vi.advanceTimersByTimeAsync(1000);
        expect(dismiss).toHaveBeenCalledOnce();
      } else expect(f.alerts.create).not.toHaveBeenCalled();
      expect(f.notices.showToast).not.toHaveBeenCalled();
    } finally { f.page.ngOnDestroy(); vi.useRealTimers(); }
  });

  it.each(['revoked', 'leave', 'reopen'])('keeps only one clipboard fallback through rapid taps and %s', async mode => {
    const f = fixture(), dismiss = vi.fn(async () => true);
    let close!: () => void;
    const closed = new Promise<void>(resolve => { close = resolve; });
    f.host.copyText.mockRejectedValue(Error('clipboard unavailable'));
    f.alerts.create.mockResolvedValue({ present: async () => {}, dismiss, onDidDismiss: () => closed });
    f.data.share.byDevice = { 'device-one': ownerList(pending) };
    f.page.invitationDetails = open;
    f.page.ionViewDidEnter();
    try {
      await Promise.all([f.page.copyInvitation(), f.page.copyInvitation()]);
      await f.page.copyInvitation();
      expect(f.host.copyText).toHaveBeenCalledOnce();
      expect(f.alerts.create).toHaveBeenCalledOnce();
      if (mode === 'reopen') {
        close();
        await closed;
        f.host.copyText.mockResolvedValueOnce(undefined);
        await f.page.copyInvitation();
        expect(f.host.copyText).toHaveBeenCalledTimes(2);
        expect(f.notices.showToast).toHaveBeenCalledOnce();
        return;
      }
      if (mode === 'leave') f.page.ionViewWillLeave();
      else {
        f.sharing.listDevice.mockResolvedValueOnce(ownerList({ ...pending, state: 'revoked' }));
        await f.sharing.watchOwnerChanges.mock.calls[0][0](true, () => true);
      }
      expect(dismiss).toHaveBeenCalledOnce();
      expect(f.page.invitationLink).toBe('');
      expect(f.notices.showToast).not.toHaveBeenCalled();
    } finally { f.page.ngOnDestroy(); }
  });

  it.each(['accepted', 'revoked'])('retires a manually copied link once the owner confirms it is %s', async state => {
    vi.useFakeTimers();
    const f = fixture(), messageIds$ = new Subject<string>(), inboxRecovered$ = new Subject<() => boolean>();
    const service = new DeviceV2SharingService({} as any, undefined, { messageIds$, inboxRecovered$ } as any);
    f.sharing.watchOwnerChanges.mockImplementation(read => service.watchOwnerChanges(read));
    const dismiss = vi.fn(async () => true);
    f.host.copyText.mockRejectedValueOnce(Error('clipboard unavailable'));
    f.alerts.create.mockResolvedValueOnce({ present: async () => {}, dismiss, onDidDismiss: () => new Promise(() => {}) });
    f.data.share.byDevice = { 'device-one': ownerList(pending) };
    f.page.invitationDetails = open;
    f.sharing.listDevice.mockRejectedValueOnce(Error('offline')).mockResolvedValueOnce(
      state === 'accepted' ? { ...ownerList(), shares: [member] } : ownerList({ ...pending, state }));
    f.page.ionViewDidEnter();
    try {
      await f.page.copyInvitation();
      expect(f.alerts.create).toHaveBeenCalledOnce();
      messageIds$.next('sharing-change');
      await vi.advanceTimersByTimeAsync(350);
      expect(f.sharing.listDevice).toHaveBeenCalledOnce();
      expect(f.page.membersError).toContain('重试');
      expect(dismiss).not.toHaveBeenCalled();
      expect(f.notices.showToast).not.toHaveBeenCalled();

      inboxRecovered$.next(() => true);
      await vi.advanceTimersByTimeAsync(2000);
      expect(f.sharing.listDevice).toHaveBeenCalledTimes(2);
      expect(dismiss).toHaveBeenCalledOnce();
      expect(f.page.invitationLink).toBe('');
      expect(f.page.pendingShares).toEqual([]);
      expect(f.page.activeShares).toEqual(state === 'accepted' ? [member] : []);
      if (state === 'accepted') expect(f.notices.showToast).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('已接受'));
      else expect(f.notices.showToast).not.toHaveBeenCalled();
      await f.page.copyInvitation();
      expect(f.host.copyText).toHaveBeenCalledOnce();
    } finally { f.page.ngOnDestroy(); vi.useRealTimers(); }
  });

  it.each(['email', 'console'])('owns only one %s dialog through rapid taps and a change of account', async kind => {
    const f = fixture(), dismiss = vi.fn(async () => true);
    f.page.ngOnInit();
    f.page.publicAccessEnabled = true;
    f.page.linkLoading = false;
    f.page.viewLink = { token: 'A'.repeat(43), state: 'active', expiresAt: null, version: 1, publicFields: [] };
    f.host.copyText.mockRejectedValue(Error('clipboard unavailable'));
    f.alerts.create.mockResolvedValue({ present: async () => {}, dismiss, onDidDismiss: () => new Promise(() => {}) });
    const tap = () => kind === 'email' ? f.page.inviteAccount() : f.page.copyViewLink('app');
    try {
      await Promise.all([tap(), tap()]);
      await tap();
      expect(f.alerts.create).toHaveBeenCalledOnce();
      expect(f.host.copyText).toHaveBeenCalledTimes(kind === 'email' ? 0 : 1);
      f.data.sessionEpoch++;
      f.data.auth = { uuid: 'another' };
      f.data.authDataChanged.next();
      expect(dismiss).toHaveBeenCalledOnce();
      expect(f.sharing.createInvitation).not.toHaveBeenCalled();
    } finally { f.page.ngOnDestroy(); }
  });

  it('does not let an old email dialog unlock or confirm the next visit while Ionic is creating it', async () => {
    const f = fixture();
    const old = { present: vi.fn(), remove: vi.fn() };
    let first!: (value: unknown) => void, second!: (value: unknown) => void;
    f.alerts.create.mockReturnValueOnce(new Promise(resolve => { first = resolve; }))
      .mockReturnValueOnce(new Promise(resolve => { second = resolve; }));
    f.page.ngOnInit();
    try {
      const previous = f.page.inviteAccount();
      const confirm = f.alerts.create.mock.calls[0][0].buttons[1].handler;
      f.data.sessionEpoch++;
      f.data.authDataChanged.next();
      await f.page.ionViewWillEnter();
      const current = f.page.inviteAccount();
      first(old);
      await previous;
      confirm({ email: 'reader@example.com' });
      expect(old.remove).toHaveBeenCalledOnce();
      expect(old.present).not.toHaveBeenCalled();
      expect(f.page.permissionsOpen).toBe(false);
      await f.page.inviteAccount();
      expect(f.alerts.create).toHaveBeenCalledTimes(2);
      const present = vi.fn();
      second({ present, dismiss: async () => true, onDidDismiss: () => new Promise(() => {}) });
      await current;
      expect(present).toHaveBeenCalledOnce();
    } finally { f.page.ngOnDestroy(); }
  });

  it('does not display the old console link when clipboard failure follows link rotation', async () => {
    const f = fixture();
    f.page.publicAccessEnabled = true;
    f.page.linkLoading = false;
    f.page.viewLink = { token: 'A'.repeat(43), state: 'active', expiresAt: null, version: 1, publicFields: [] };
    f.host.copyText.mockRejectedValueOnce(Error('clipboard unavailable'));
    const copying = f.page.copyViewLink('app');
    f.page.viewLink = { ...f.page.viewLink, token: 'B'.repeat(42) + 'A', version: 2 };
    await copying;
    expect(f.host.copyText).toHaveBeenCalledOnce();
    expect(f.alerts.create).not.toHaveBeenCalled();
    expect(f.notices.showToast).not.toHaveBeenCalled();
    f.page.ngOnDestroy();
  });

  it('removes the unpresented browser copy dialog if public access closes during creation', async () => {
    const f = fixture();
    Object.assign(f.host, { consoleWebBaseUrl: 'https://example.invalid/console/' });
    f.page.publicAccessEnabled = true;
    f.page.linkLoading = false;
    f.page.viewLink = { token: 'A'.repeat(43), state: 'active', expiresAt: null, version: 1, publicFields: [] };
    f.host.copyText.mockRejectedValueOnce(Error('clipboard unavailable'));
    const present = vi.fn(), remove = vi.fn();
    f.alerts.create.mockImplementationOnce(async () => {
      f.page.publicAccessEnabled = false;
      return { present, remove, onDidDismiss: () => new Promise(() => {}) };
    });
    await f.page.copyViewLink('browser');
    expect(remove).toHaveBeenCalledOnce();
    expect(present).not.toHaveBeenCalled();
    expect(f.notices.showToast).not.toHaveBeenCalled();
    f.page.ngOnDestroy();
  });

  it('defers the same member hint while the owner is typing an invitation address', async () => {
    const f = fixture(), dismiss = vi.fn(async () => true);
    let dismissed!: () => void;
    const closed = new Promise<void>(resolve => { dismissed = resolve; });
    f.alerts.create.mockResolvedValueOnce({ present: async () => {}, dismiss, onDidDismiss: () => closed });
    f.data.share.byDevice = { 'device-one': { ...ownerList(), shares: [member] } };
    f.page.ionViewDidEnter();
    try {
      const check = f.sharing.watchOwnerChanges.mock.calls[0][0];
      await f.page.inviteAccount();
      await check(true, () => true);
      expect(f.sharing.listDevice).not.toHaveBeenCalled();
      expect(dismiss).not.toHaveBeenCalled();
      dismissed();
      await closed;
      await check(false, () => true);
      expect(f.sharing.listDevice).toHaveBeenCalledOnce();
      expect(f.page.activeShares).toEqual([]);
      expect(f.sharing.createInvitation).not.toHaveBeenCalled();
    } finally { f.page.ngOnDestroy(); }
  });

  it.each([false, true])('rejects a pending row already past its deadline after creation (directed=%s)', async directed => {
    const f = fixture();
    f.sharing.createInvitation.mockResolvedValue({ ...open, targeted: directed, replayed: true });
    f.sharing.listDevice.mockResolvedValue(ownerList({ ...pending, targeted: directed, expiresAt: Date.now() - 1 }));
    await f.page.addShare(directed ? 'reader@example.com' : undefined);
    await f.page.savePermissions();
    expect(f.page.invitationDetails).toBeNull();
    expect(f.notices.showToast).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('已到期'));
    expect(f.sharing.createInvitation).toHaveBeenCalledOnce();
    f.page.ngOnDestroy();
  });

  it('counts active grants separately from pending links and directed invitations', () => {
    const f = fixture();
    const directed = { ...pending, invitationId: 'directed', targeted: true };
    f.data.share.byDevice = { 'device-one': {
      ...ownerList(pending, directed, { ...pending, invitationId: 'done', state: 'accepted' },
        { ...pending, invitationId: 'old', state: 'expired' }, { ...pending, invitationId: 'removed', state: 'revoked' }),
      shares: [member, { ...member, shareId: 'former', state: 'revoked' }],
    } };
    expect(f.page.sharedUserCount).toBe(1);
    expect(f.page.pendingShares).toEqual([pending, directed]);
  });

  it.each([true, false])('syncs another phone’s open-link permissions and rechecks copy eligibility (edit allowed: %s)', async allowed => {
    const f = fixture(), dismiss = vi.fn(async () => true);
    f.host.copyText.mockRejectedValueOnce(Error('clipboard unavailable'));
    f.alerts.create.mockResolvedValueOnce({ present: async () => {}, dismiss, onDidDismiss: () => new Promise(() => {}) });
    f.data.share.byDevice = { 'device-one': ownerList(pending) };
    f.page.invitationDetails = open;
    const changed = { ...pending, role: 'operator', commandEndpointKeys: ['lamp'], canEditConsole: true };
    f.sharing.listDevice.mockResolvedValueOnce(ownerList(pending))
      .mockResolvedValueOnce({ ...ownerList(changed), canGrantConsoleEdit: allowed })
      .mockResolvedValueOnce(ownerList(pending));
    f.page.ionViewDidEnter();
    try {
      const check = f.sharing.watchOwnerChanges.mock.calls[0][0];
      await f.page.copyInvitation();
      await check(false, () => true);
      expect(f.page.invitationDetails).toBe(open);
      expect(dismiss).not.toHaveBeenCalled();
      await check(true, () => true);
      expect(f.page.pendingShares).toEqual([changed]);
      expect(f.page.invitationDetails).toEqual({ ...changed, invitationCode: open.invitationCode });
      expect(f.page.invitationNeedsReplacement).toBe(!allowed);
      expect(!!f.page.invitationLink).toBe(allowed);
      expect(dismiss).toHaveBeenCalledOnce();
      if (!allowed) {
        await f.page.copyInvitation();
        expect(f.host.copyText).toHaveBeenCalledOnce();
      }
      await f.page.retryMembers();
      expect(f.page.invitationDetails).toEqual(open);
      expect(f.page.invitationLink).toContain(open.invitationCode);
      expect(f.notices.showToast).not.toHaveBeenCalled();
    } finally { f.page.ngOnDestroy(); }
  });

  it.each(['targeted', 'replaced'])('stops offering a link if its owner row is now %s', async mode => {
    const f = fixture();
    f.data.share.byDevice = { 'device-one': ownerList(pending) };
    f.page.invitationDetails = open;
    const changed = mode === 'targeted' ? { ...pending, targeted: true } : { ...pending, invitationCode: 'B'.repeat(43) };
    f.sharing.listDevice.mockResolvedValue(ownerList(changed));
    try {
      await f.page.retryMembers();
      expect(f.page.invitationDetails).toBeNull();
      await f.page.copyInvitation();
      expect(f.host.copyText).not.toHaveBeenCalled();
      expect(f.page.pendingShares).toEqual([changed]);
    } finally { f.page.ngOnDestroy(); }
  });

  it.each(['patched', 'recovered', 'accepted', 'offline'])('keeps the pending toggle through an earlier read and honors a %s response', async mode => {
    const f = fixture();
    f.data.share.byDevice = { 'device-one': ownerList(pending) };
    f.page.invitationDetails = open;
    const updated = { ...open, role: 'operator' };
    let answer!: (data: unknown) => void, finish!: () => void;
    f.sharing.listDevice.mockReturnValueOnce(new Promise(resolve => { answer = resolve; }));
    if (mode === 'offline') f.sharing.listDevice.mockRejectedValueOnce(Error('offline'));
    else f.sharing.listDevice.mockResolvedValueOnce(mode === 'accepted' ? ownerList({ ...pending, state: 'accepted' }) : ownerList(pending));
    f.sharing.listDevice.mockResolvedValue(ownerList(pending));
    const updateInvitation = vi.fn(() => new Promise((resolve, reject) => {
      finish = () => mode === 'recovered' ? reject(Error('lost reply')) : resolve(updated);
    }));
    const getInvitation = vi.fn().mockResolvedValue(updated);
    Object.assign(f.sharing, { updateInvitation, getInvitation });
    try {
      const read = f.page.retryMembers();
      const edit = f.page.updateInvitationPermission('control', true);
      const optimistic = f.page.invitationDetails;
      answer(ownerList({ ...pending, canEditConsole: true }));
      await read;
      expect(f.page.invitationDetails).toBe(optimistic);
      expect(f.page.invitationDetails?.role).toBe('operator');
      expect(f.page.busyId).toBe('invitation-permissions');
      finish();
      await edit;
      expect(updateInvitation).toHaveBeenCalledOnce();
      expect(getInvitation).toHaveBeenCalledTimes(mode === 'recovered' ? 1 : 0);
      expect(f.page.busyId).toBe('');
      expect(!!f.page.membersError).toBe(mode === 'offline');
      if (mode === 'accepted') {
        expect(f.page.pendingShares).toEqual([]);
        expect(f.page.invitationLink).toBe('');
      } else {
        expect(f.page.invitationDetails).toEqual(updated);
        expect(f.page.pendingShares).toEqual([{ ...pending, role: 'operator' }]);
        await f.page.retryMembers();
        expect(f.page.invitationDetails).toEqual(open);
        expect(f.page.pendingShares).toEqual([pending]);
      }
    } finally { f.page.ngOnDestroy(); }
  });

  it('honors a shortened link deadline without extending it again from an older owner list', async () => {
    vi.useFakeTimers();
    const f = fixture(), expiresAt = Date.now() + 1000;
    f.data.share.byDevice = { 'device-one': ownerList(pending) };
    f.page.invitationDetails = open;
    f.sharing.listDevice.mockResolvedValueOnce(ownerList({ ...pending, expiresAt })).mockResolvedValueOnce(ownerList(pending));
    f.page.ionViewDidEnter();
    try {
      await f.page.retryMembers();
      await f.page.retryMembers();
      expect(f.page.invitationDetails?.expiresAt).toBe(expiresAt);
      await vi.advanceTimersByTimeAsync(1000);
      expect(f.page.invitationExpired).toBe(true);
      expect(f.page.invitationLink).toBe('');
      expect(f.notices.showToast).not.toHaveBeenCalled();
    } finally { f.page.ngOnDestroy(); vi.useRealTimers(); }
  });

  it('refreshes membership without closing the copied link sheet and stops offering the spent invitation', async () => {
    const f = fixture();
    const before = ownerList(pending);
    const next = { ...ownerList(), shares: [member] };
    f.data.share.byDevice = { 'device-one': before };
    f.page.invitationDetails = open;
    f.sharing.listDevice.mockResolvedValue(next);
    f.page.ionViewDidEnter();
    try {
      const check = f.sharing.watchOwnerChanges.mock.calls[0][0];
      await check(true, () => true);
      expect(f.page.activeShares).toEqual([member]);
      expect(f.page.pendingShares).toEqual([]);
      expect(f.page.invitationDetails).toBe(open);
      expect(f.page.invitationUnavailable).toBe(true);
      expect(f.page.invitationLink).toBe('');
      await f.page.copyInvitation();
      expect(f.host.copyText).not.toHaveBeenCalled();
      expect(f.notices.showToast).toHaveBeenCalledWith(expect.stringContaining('已接受'));
      await check(false, () => true);
      expect(f.sharing.listDevice).toHaveBeenCalledOnce();
      await check(true, () => true);
      expect(f.notices.showToast).toHaveBeenCalledOnce();
    } finally { f.page.ngOnDestroy(); }
  });

  it.each(['accepted', 'revoked', 'expired', 'declined'])(
    'retires the open link when the owner list still contains its %s row', async state => {
      const f = fixture();
      f.data.share.byDevice = { 'device-one': ownerList(pending) };
      f.page.invitationDetails = open;
      f.sharing.listDevice.mockResolvedValue(ownerList({ ...pending, state }));
      f.page.ionViewDidEnter();
      try {
        const check = f.sharing.watchOwnerChanges.mock.calls[0][0];
        await check(true, () => true);
        expect(f.page.invitationUnavailable).toBe(true);
        expect(f.page.invitationLink).toBe('');
        expect(f.page.pendingShares).toEqual([]);
        await f.page.copyInvitation();
        await check(false, () => true);
        expect(f.host.copyText).not.toHaveBeenCalled();
        expect(f.sharing.listDevice).toHaveBeenCalledOnce();
        expect(f.notices.showToast).not.toHaveBeenCalled();
      } finally { f.page.ngOnDestroy(); }
    });

  it.each(['viewing', 'editing'])('checks a newly accepted grant on the first available tick without a push (%s)', async mode => {
    vi.useFakeTimers();
    const f = fixture(), service = new DeviceV2SharingService({} as any, { active: f.active } as any);
    f.sharing.watchOwnerChanges.mockImplementation(read => service.watchOwnerChanges(read));
    const now = Date.now(), fresh = { ...member, createdAt: now, updatedAt: now };
    f.data.share.byDevice = { 'device-one': { ...ownerList(), shares: [fresh] } };
    f.page.permissionsOpen = mode === 'editing';
    f.page.ionViewDidEnter();
    try {
      if (mode === 'editing') {
        await vi.advanceTimersByTimeAsync(5000);
        expect(f.sharing.listDevice).not.toHaveBeenCalled();
        expect(f.page.permissionsOpen).toBe(true);
        f.page.permissionsOpen = false;
      }
      await vi.advanceTimersByTimeAsync(4999);
      expect(f.sharing.listDevice).not.toHaveBeenCalled();
      expect(f.page.activeShares).toEqual([fresh]);
      await vi.advanceTimersByTimeAsync(1);
      expect(f.sharing.listDevice).toHaveBeenCalledExactlyOnceWith('device-one');
      expect(f.page.activeShares).toEqual([]);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(f.sharing.listDevice).toHaveBeenCalledOnce();
      expect(f.notices.showToast).not.toHaveBeenCalled();
      expect(f.sharing.revokeShare).not.toHaveBeenCalled();
    } finally { f.page.ngOnDestroy(); vi.useRealTimers(); }
  });

  it('rechecks a sole active grant after a missed leave and stops as soon as the last member goes', async () => {
    vi.useFakeTimers();
    const f = fixture(), service = new DeviceV2SharingService({} as any, { active: f.active } as any);
    f.sharing.watchOwnerChanges.mockImplementation(read => service.watchOwnerChanges(read));
    f.data.share.byDevice = { 'device-one': { ...ownerList(), shares: [member] } };
    f.sharing.listDevice.mockResolvedValue(ownerList());
    f.page.ionViewDidEnter();
    try {
      await vi.advanceTimersByTimeAsync(19_999);
      expect(f.sharing.listDevice).not.toHaveBeenCalled();
      expect(f.page.activeShares).toEqual([member]);
      await vi.advanceTimersByTimeAsync(1);
      expect(f.page.activeShares).toEqual([]);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(f.sharing.listDevice).toHaveBeenCalledExactlyOnceWith('device-one');
      expect(f.notices.showToast).not.toHaveBeenCalled();
      expect(f.sharing.revokeShare).not.toHaveBeenCalled();
    } finally { f.page.ngOnDestroy(); vi.useRealTimers(); }
  });

  it('keeps active-only polling out of editors and gives a new invitation the next tick', async () => {
    const f = fixture();
    f.data.share.byDevice = { 'device-one': { ...ownerList(), shares: [member] } };
    f.page.ionViewDidEnter();
    try {
      const tick = f.sharing.watchOwnerChanges.mock.calls[0][0];
      f.page.permissionsOpen = true;
      for (let i = 0; i < 6; i++) await tick(false, () => true);
      expect(f.sharing.listDevice).not.toHaveBeenCalled();
      f.page.permissionsOpen = false;
      f.data.share.byDevice = { 'device-one': { ...ownerList(pending), shares: [member] } };
      f.sharing.listDevice.mockResolvedValue({ ...ownerList(), shares: [member, { ...member, shareId: 'second' }] });
      await tick(false, () => true);
      expect(f.sharing.listDevice).toHaveBeenCalledOnce();
      expect(f.page.activeShares).toHaveLength(2);
      expect(f.notices.showToast).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('已接受'));
    } finally { f.page.ngOnDestroy(); }
  });

  it.each(['accepted', 'revoked', 'offline'])('finishes a missed fallback poll across local expiry (%s)', async result => {
    vi.useFakeTimers();
    const f = fixture(), service = new DeviceV2SharingService({} as any, { active: f.active } as any);
    f.sharing.watchOwnerChanges.mockImplementation(read => service.watchOwnerChanges(read));
    f.data.share.byDevice = { 'device-one': ownerList({ ...pending, expiresAt: Date.now() + 9000 }) };
    f.sharing.listDevice.mockRejectedValueOnce(Error('offline'));
    if (result === 'offline') f.sharing.listDevice.mockRejectedValue(Error('offline'));
    else f.sharing.listDevice.mockResolvedValue({ ...ownerList(), shares: result === 'accepted' ? [member] : [] });
    f.page.ionViewDidEnter();
    try {
      await vi.advanceTimersByTimeAsync(14999);
      expect(f.page.pendingShares).toEqual([]);
      expect(f.page.membersError).toContain('重试');
      expect(f.sharing.listDevice).toHaveBeenCalledOnce();
      expect(f.notices.showToast).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(f.sharing.listDevice).toHaveBeenCalledTimes(2);
      expect(f.page.activeShares).toEqual(result === 'accepted' ? [member] : []);
      expect(!!f.page.membersError).toBe(result === 'offline');
      await vi.advanceTimersByTimeAsync(180000);
      // After acceptance only, the remaining active grant gets a check every 20 seconds.
      expect(f.sharing.listDevice).toHaveBeenCalledTimes(result === 'offline' ? 3 : result === 'accepted' ? 2 + 9 : 2);
      expect(f.notices.showToast).toHaveBeenCalledTimes(result === 'accepted' ? 1 : 0);
    } finally { f.page.ngOnDestroy(); vi.useRealTimers(); }
  });

  it.each(['foreground', 'leave'] as const)('recovers an expired invitation after exhausted offline polls only on the current visit (%s)', async mode => {
    vi.useFakeTimers();
    const f = fixture(), service = new DeviceV2SharingService({} as any, { active: f.active } as any);
    f.sharing.watchOwnerChanges.mockImplementation(read => service.watchOwnerChanges(read));
    f.data.share.byDevice = { 'device-one': ownerList({ ...pending, expiresAt: Date.now() + 9000 }) };
    f.sharing.listDevice.mockRejectedValue(Error('offline'));
    f.page.ionViewDidEnter();
    try {
      await vi.advanceTimersByTimeAsync(195000);
      expect(f.sharing.listDevice).toHaveBeenCalledTimes(3);
      expect(f.page.pendingShares).toEqual([]);
      expect(f.page.activeShares).toEqual([]);
      expect(f.page.membersError).toContain('重试');
      expect(f.notices.showToast).not.toHaveBeenCalled();
      f.sharing.listDevice.mockResolvedValue({ ...ownerList(), shares: [member] });
      if (mode === 'leave') f.page.ionViewWillLeave();
      window.dispatchEvent(new Event('online'));
      window.dispatchEvent(new Event('online'));
      await vi.advanceTimersByTimeAsync(2000);
      expect(f.sharing.listDevice).toHaveBeenCalledTimes(mode === 'foreground' ? 4 : 3);
      expect(f.page.activeShares).toEqual(mode === 'foreground' ? [member] : []);
      expect(f.notices.showToast).toHaveBeenCalledTimes(mode === 'foreground' ? 1 : 0);
      if (mode === 'foreground') {
        expect(f.page.membersError).toBe('');
        expect(f.notices.showToast).toHaveBeenCalledWith(expect.stringContaining('已接受'));
      }
      expect(f.sharing.createInvitation).not.toHaveBeenCalled();
      expect(f.sharing.revokeInvitation).not.toHaveBeenCalled();
      expect(f.sharing.updateShare).not.toHaveBeenCalled();
      expect(f.sharing.revokeShare).not.toHaveBeenCalled();
    } finally { f.page.ngOnDestroy(); vi.useRealTimers(); }
  });

  it.each(['retry', 'pause', 'account'])('publishes a manual retry only for the original foreground owner (%s)', async mode => {
    vi.useFakeTimers();
    const f = fixture(), push = new Subject<string>();
    const service = new DeviceV2SharingService({} as any, { active: f.active } as any,
      { messageIds$: push, inboxRecovered$: new Subject() } as any);
    f.sharing.watchOwnerChanges.mockImplementation(read => service.watchOwnerChanges(read));
    let finish!: (value: unknown) => void;
    const active = { ...ownerList(), shares: [member] };
    f.data.share.byDevice = { 'device-one': ownerList(pending) };
    f.sharing.listDevice.mockRejectedValueOnce(Error('offline'))
      .mockReturnValueOnce(new Promise(done => { finish = done; })).mockResolvedValue(active);
    f.page.ngOnInit();
    f.page.ionViewDidEnter();
    try {
      await vi.advanceTimersByTimeAsync(5000);
      expect(f.page.membersError).toContain('重试');
      const retry = f.page.retryMembers();
      push.next('member');
      if (mode === 'account') { f.data.sessionEpoch++; f.data.authDataChanged.next(); }
      if (mode === 'pause') { f.active.next(false); f.active.next(true); }
      finish(active);
      await retry;
      if (mode === 'retry') {
        expect(f.notices.showToast).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('已接受'));
        await vi.advanceTimersByTimeAsync(15000);
        expect(f.page.activeShares).toEqual([member]);
        expect(f.notices.showToast).toHaveBeenCalledOnce();
        expect(f.sharing.listDevice).toHaveBeenCalledTimes(3);
      } else {
        expect(f.notices.showToast).not.toHaveBeenCalled();
        expect(f.page.activeShares).toEqual([]);
      }
    } finally { f.page.ngOnDestroy(); vi.useRealTimers(); }
  });

  it('indicates a stale member list on a failed live check and clears it only on recovery', async () => {
    const f = fixture();
    f.data.share.byDevice = { 'device-one': ownerList(pending) };
    f.sharing.listDevice.mockRejectedValueOnce(Error('offline'))
      .mockResolvedValueOnce({ ...ownerList(), shares: [member] });
    f.page.ionViewDidEnter();
    try {
      const check = f.sharing.watchOwnerChanges.mock.calls[0][0];
      await expect(check(true, () => true)).rejects.toThrow('offline');
      expect(f.page.membersError).toContain('重试');
      expect(f.page.pendingShares).toEqual([pending]);
      expect(f.notices.showToast).not.toHaveBeenCalled();
      await check(false, () => true);
      expect(f.page.membersError).toBe('');
      expect(f.page.activeShares).toEqual([member]);
      expect(f.notices.showToast).toHaveBeenCalledOnce();
    } finally { f.page.ngOnDestroy(); }
  });

  it('ignores an old live error after a successful manual refresh', async () => {
    const f = fixture();
    let reject!: (error: Error) => void;
    f.sharing.listDevice.mockReturnValueOnce(new Promise((_, fail) => { reject = fail; }))
      .mockResolvedValueOnce({ ...ownerList(), shares: [member] });
    f.page.ionViewDidEnter();
    try {
      const check = f.sharing.watchOwnerChanges.mock.calls[0][0];
      const old = check(true, () => true);
      await f.page.retryMembers();
      reject(Error('timeout'));
      await expect(old).rejects.toThrow('timeout');
      expect(f.page.membersError).toBe('');
      expect(f.page.activeShares).toEqual([member]);
    } finally { f.page.ngOnDestroy(); }
  });

  it('defers live reads during editing and does not confuse expiry with an acceptance', async () => {
    const f = fixture();
    f.data.share.byDevice = { 'device-one': ownerList(pending) };
    f.page.ionViewDidEnter();
    try {
      const check = f.sharing.watchOwnerChanges.mock.calls[0][0];
      f.page.permissionsOpen = true;
      await check(true, () => true);
      expect(f.sharing.listDevice).not.toHaveBeenCalled();
      f.page.permissionsOpen = false;
      await check(false, () => true);
      expect(f.page.activeShares).toEqual([]);
      expect(f.page.pendingShares).toEqual([]);
      expect(f.notices.showToast).not.toHaveBeenCalled();
    } finally { f.page.ngOnDestroy(); }
  });

  it('cannot apply a late member result when editing begins in flight', async () => {
    const f = fixture();
    const before = ownerList(pending);
    f.data.share.byDevice = { 'device-one': before };
    let settle!: (value: unknown) => void;
    f.sharing.listDevice.mockReturnValue(new Promise(resolve => settle = resolve));
    f.page.ionViewDidEnter();
    try {
      const check = f.sharing.watchOwnerChanges.mock.calls[0][0];
      const updating = check(false, () => true);
      f.page.permissionsOpen = true;
      settle({ ...ownerList(), shares: [member] });
      await updating;
      expect(f.page.access).toBe(before);
      expect(f.page.permissionsOpen).toBe(true);
      expect(f.notices.showToast).not.toHaveBeenCalled();
    } finally { f.page.ngOnDestroy(); }
  });

  it.each(['message', 'recovery'])('captures %s during the first GET before Ionic DidEnter with the real watcher', async signal => {
    vi.useFakeTimers();
    const f = fixture();
    const messageIds$ = new Subject<string>(), inboxRecovered$ = new Subject<() => boolean>();
    const service = new DeviceV2SharingService({} as any, undefined, { messageIds$, inboxRecovered$ } as any);
    f.sharing.watchOwnerChanges.mockImplementation(read => service.watchOwnerChanges(read));
    let settle!: (value: unknown) => void;
    f.sharing.listDevice.mockReturnValueOnce(new Promise(done => { settle = done; }));
    try {
      f.page.ngOnInit();
      const opening = f.page.ionViewWillEnter();
      expect(f.sharing.listDevice).toHaveBeenCalledOnce();
      if (signal === 'message') messageIds$.next('member-removed');
      else inboxRecovered$.next(() => true);
      await vi.advanceTimersByTimeAsync(350);
      expect(f.sharing.listDevice).toHaveBeenCalledOnce();
      f.page.ionViewDidEnter();
      expect(f.sharing.watchOwnerChanges).toHaveBeenCalledOnce();
      settle({ ...ownerList(), shares: [member] });
      await opening;
      await vi.advanceTimersByTimeAsync(5000);
      expect(f.sharing.listDevice).toHaveBeenCalledTimes(2);
      expect(f.page.activeShares).toEqual([]);
      f.page.ionViewWillLeave();
      messageIds$.next('later');
      await vi.advanceTimersByTimeAsync(10000);
      expect(f.sharing.listDevice).toHaveBeenCalledTimes(2);
    } finally { f.page.ngOnDestroy(); vi.useRealTimers(); }
  });

  it.each(['opening', 'editing', 'offline'])('rechecks a member hint lost while %s even without a pending link', async reason => {
    const f = fixture();
    const before = { ...ownerList(), shares: [member] };
    f.data.share.byDevice = { 'device-one': before };
    f.sharing.listDevice.mockResolvedValue(ownerList());
    let settle!: (value: unknown) => void;
    if (reason === 'opening') f.sharing.listDevice.mockReturnValueOnce(new Promise(done => { settle = done; }));
    if (reason === 'offline') f.sharing.listDevice.mockRejectedValueOnce(Error('offline'));
    const opening = reason === 'opening' ? f.page.ionViewWillEnter() : undefined;
    f.page.ionViewDidEnter();
    try {
      const check = f.sharing.watchOwnerChanges.mock.calls[0][0];
      if (reason === 'editing') f.page.editPermissions(member);
      if (reason === 'offline') await expect(check(true, () => true)).rejects.toThrow('offline');
      else await check(true, () => true);
      if (reason === 'opening') { settle(before); await opening; }
      if (reason === 'editing') {
        expect(f.sharing.listDevice).not.toHaveBeenCalled();
        expect(f.page.permissionsOpen).toBe(true);
        f.page.permissionsOpen = false;
      }
      expect(f.page.activeShares).toEqual([member]);
      f.sharing.listDevice.mockClear();
      await check(false, () => true);
      expect(f.page.activeShares).toEqual([]);
      await check(false, () => true);
      expect(f.sharing.listDevice).toHaveBeenCalledExactlyOnceWith('device-one');
      expect(f.sharing.revokeShare).not.toHaveBeenCalled();
      expect(f.sharing.updateShare).not.toHaveBeenCalled();
      expect(f.notices.showToast).not.toHaveBeenCalled();
    } finally { f.page.ngOnDestroy(); }
  });

  it.each(['pause', 'account', 'leave'])('discards the deferred member hint after %s', async reason => {
    const f = fixture();
    f.data.share.byDevice = { 'device-one': ownerList() };
    f.page.ionViewDidEnter();
    try {
      const check = f.sharing.watchOwnerChanges.mock.calls[0][0];
      let active = true;
      f.page.permissionsOpen = true;
      await check(true, () => active);
      f.page.permissionsOpen = false;
      if (reason === 'pause') active = false;
      if (reason === 'account') f.data.sessionEpoch++;
      if (reason === 'leave') {
        f.page.ionViewWillLeave();
        await f.page.ionViewWillEnter();
        f.page.ionViewDidEnter();
        f.sharing.listDevice.mockClear();
      }
      await f.sharing.watchOwnerChanges.mock.calls.at(-1)![0](false, () => true);
      expect(f.sharing.listDevice).not.toHaveBeenCalled();
    } finally { f.page.ngOnDestroy(); }
  });

  it('does not restore a retired grant from a delayed initial read over a newer owner snapshot', async () => {
    const f = fixture();
    const before = { ...ownerList(), shares: [member] };
    const fresh = { ...ownerList(), shares: [{ ...member, version: 2, state: 'revoked' }] };
    f.data.share.byDevice = { 'device-one': before };
    let settle!: (value: unknown) => void;
    f.sharing.listDevice.mockReturnValueOnce(new Promise(done => { settle = done; }));
    const opening = f.page.ionViewWillEnter();
    expect(f.sharing.listDevice).toHaveBeenCalledOnce();
    f.data.share.byDevice = { 'device-one': fresh };
    settle(before);
    await opening;
    expect(f.page.access).toBe(fresh);
    expect(f.page.activeShares).toEqual([]);
    expect(f.page.membersLoading).toBe(false);
    expect(f.notices.showToast).not.toHaveBeenCalled();
    f.page.ngOnDestroy();
  });

  it.each([1, 2])('does not restore or announce an active v%i after a confirmed v2 revocation', async version => {
    const f = fixture();
    f.data.share.byDevice = { 'device-one': { ...ownerList(), shares: [member] } };
    const stale = { ...ownerList(), shares: [{ ...member, version }] };
    f.sharing.revokeShare.mockResolvedValue({ share: { ...member, state: 'revoked', version: 2 } });
    f.sharing.listDevice.mockResolvedValue(stale);
    f.page.ionViewDidEnter();
    try {
      await f.page.removeShare(member.shareId);
      expect(f.page.activeShares).toEqual([]);
      expect(f.page.access?.shares[0]).toMatchObject({ state: 'revoked', version: 2 });
      const check = f.sharing.watchOwnerChanges.mock.calls[0][0];
      f.notices.showToast.mockClear();
      await check(true, () => true);
      expect(f.page.activeShares).toEqual([]);
      expect(f.notices.showToast).not.toHaveBeenCalled();
      const other = { ...member, shareId: 'another-grant' };
      f.sharing.listDevice.mockResolvedValueOnce({ ...ownerList(pending), shares: [...stale.shares, other] });
      await check(true, () => true);
      expect(f.page.activeShares).toEqual([other]);
      expect(f.page.pendingShares).toEqual([pending]);
      expect(f.notices.showToast).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('已接受'));
    } finally { f.page.ngOnDestroy(); }
  });

  it('keeps a revoked grant retired across same-session re-entry but accepts a new grant for the same member', async () => {
    const f = fixture();
    const stale = { ...ownerList(), shares: [member] };
    const replacement = { ...member, shareId: 'new-grant', role: 'viewer', createdAt: 3, updatedAt: 3 };
    f.sharing.revokeShare.mockResolvedValue({ share: {
      ...member, state: 'revoked', version: 2, updatedAt: 2, revokedAt: 2,
    } });
    f.sharing.listDevice.mockResolvedValueOnce(stale)
      .mockResolvedValueOnce(ownerList())
      .mockResolvedValueOnce(stale)
      .mockResolvedValueOnce({ ...ownerList(), shares: [member, replacement] });
    f.page.ngOnInit();
    try {
      await f.page.ionViewWillEnter();
      f.page.ionViewDidEnter();
      expect(f.page.activeShares).toEqual([member]);
      await f.page.removeShare(member.shareId);
      expect(f.sharing.revokeShare).toHaveBeenCalledExactlyOnceWith('device-one', member.shareId);
      expect(f.page.access?.shares).toEqual([]);
      f.notices.showToast.mockClear();

      f.page.ionViewWillLeave();
      await f.page.ionViewWillEnter();
      f.page.ionViewDidEnter();
      expect(f.sharing.listDevice).toHaveBeenCalledTimes(3);
      expect(f.page.activeShares).toEqual([]);
      expect(f.notices.showToast).not.toHaveBeenCalled();

      await f.page.retryMembers();
      expect(f.page.activeShares).toEqual([replacement]);
      expect(f.page.sharedUserCount).toBe(1);
      expect(f.notices.showToast).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('已接受'));
    } finally { f.page.ngOnDestroy(); }
  });

  it('keeps the replacement member through a later directory containing only the retired grant', async () => {
    const f = fixture();
    const replacement = { ...member, shareId: 'replacement', role: 'viewer', createdAt: 3, updatedAt: 3 };
    const stale = { ...ownerList(), shares: [member] };
    const latest = { ...ownerList(), shares: [replacement] };
    f.sharing.revokeShare.mockResolvedValueOnce({ share: {
      ...member, state: 'revoked', version: 2, updatedAt: 2, revokedAt: 2,
    } });
    f.sharing.listDevice.mockResolvedValueOnce(stale).mockResolvedValueOnce(ownerList())
      .mockResolvedValueOnce(latest).mockResolvedValueOnce(stale).mockResolvedValueOnce(latest);
    f.page.ngOnInit();
    try {
      await f.page.ionViewWillEnter();
      f.page.ionViewDidEnter();
      await f.page.removeShare(member.shareId);
      expect(f.page.activeShares).toEqual([]);
      f.notices.showToast.mockClear();
      await f.page.retryMembers();
      expect(f.page.activeShares).toEqual([replacement]);
      expect(f.notices.showToast).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('已接受'));
      f.notices.showToast.mockClear();

      // The old snapshot predates the replacement. Its omission cannot retire the new ID.
      f.page.ionViewWillLeave();
      await f.page.ionViewWillEnter();
      f.page.ionViewDidEnter();
      expect(f.page.activeShares).toEqual([replacement]);
      await f.page.retryMembers();
      expect(f.page.activeShares).toEqual([replacement]);
      expect(f.sharing.listDevice).toHaveBeenCalledTimes(5);
      expect(f.sharing.revokeShare).toHaveBeenCalledOnce();
      expect(f.notices.showToast).not.toHaveBeenCalled();
    } finally { f.page.ngOnDestroy(); }
  });

  it.each(['same session', 'different account'] as const)(
    'applies a successful revoke after leaving only to the original owner (%s)', async scope => {
      const f = fixture();
      const other = { ...member, shareId: 'other', memberRef: 'other-reader' };
      let finish!: (result: unknown) => void;
      f.sharing.revokeShare.mockReturnValueOnce(new Promise(done => { finish = done; }));
      f.sharing.listDevice.mockResolvedValueOnce({ ...ownerList(), shares: [member] });
      f.page.ngOnInit();
      try {
        await f.page.ionViewWillEnter();
        f.page.ionViewDidEnter();
        const removal = f.page.removeShare(member.shareId);
        expect(f.sharing.revokeShare).toHaveBeenCalledExactlyOnceWith('device-one', member.shareId);
        f.page.ionViewWillLeave();
        if (scope === 'different account') {
          f.data.sessionEpoch++;
          f.data.auth = { uuid: 'owner-two' };
          f.data.share.byDevice = {};
          f.data.authDataChanged.next();
        }
        // The overview has already published another member while the DELETE is outstanding.
        f.data.share.byDevice = { 'device-one': { ...ownerList(), shares: [member, other] } };
        finish({ logicalDeviceId: 'device-one', share: {
          ...member, state: 'revoked', version: 2, updatedAt: 2, revokedAt: 2,
        } });
        await removal;
        expect(f.sharing.listDevice).toHaveBeenCalledOnce();
        expect(f.ble.canManagePresenceCredential).not.toHaveBeenCalled();
        expect(f.ble.syncPresenceCredential).not.toHaveBeenCalled();
        expect(f.notices.showToast).not.toHaveBeenCalled();

        const expected = scope === 'same session' ? [other] : [member, other];
        f.sharing.listDevice.mockResolvedValueOnce({ ...ownerList(), shares: [member, other] });
        const opening = f.page.ionViewWillEnter();
        expect(f.page.activeShares).toEqual(expected);
        await opening;
        f.page.ionViewDidEnter();
        expect(f.page.activeShares).toEqual(expected);
        expect(f.sharing.listDevice).toHaveBeenCalledTimes(2);
        expect(f.sharing.revokeShare).toHaveBeenCalledOnce();
        expect(f.notices.showToast).not.toHaveBeenCalled();
      } finally { f.page.ngOnDestroy(); }
    });

  it('remembers the acknowledged revocation version when the opening read already removed the row', async () => {
    const f = fixture();
    f.data.share.byDevice = { 'device-one': { ...ownerList(), shares: [member] } };
    let finish!: (result: unknown) => void;
    f.sharing.revokeShare.mockReturnValueOnce(new Promise(done => { finish = done; }));
    f.sharing.listDevice.mockResolvedValueOnce(ownerList()).mockResolvedValueOnce({
      ...ownerList(), shares: [{ ...member, version: 2 }],
    });
    try {
      const opening = f.page.ionViewWillEnter();
      const removal = f.page.removeShare(member.shareId);
      await opening;
      expect(f.page.access?.shares).toEqual([]);
      finish({ share: { ...member, state: 'revoked', version: 2 } });
      await removal;
      expect(f.sharing.listDevice).toHaveBeenCalledTimes(2);
      expect(f.page.access?.shares).toEqual([]);
    } finally { f.page.ngOnDestroy(); }
  });

  it('does not undo a concurrent revocation when an equal-version edit response arrives late', async () => {
    const f = fixture();
    f.data.share.byDevice = { 'device-one': { ...ownerList(), shares: [member] } };
    f.page.editPermissions(member);
    f.page.permissionRole = 'viewer';
    const edited = { ...member, role: 'viewer', version: 2 };
    f.sharing.updateShare.mockResolvedValue({ share: edited });
    f.sharing.listDevice.mockResolvedValue({ ...ownerList(), shares: [edited] });
    const save = f.page.savePermissions();
    f.data.share.byDevice = { 'device-one': { ...ownerList(), shares: [{ ...member, state: 'revoked', version: 2 }] } };
    await save;
    expect(f.page.activeShares).toEqual([]);
    expect(f.sharing.updateShare).toHaveBeenCalledOnce();
  });

  it('honors removals, allows higher grant versions, and forgets removed versions on account switch', async () => {
    const f = fixture();
    f.data.share.byDevice = { 'device-one': { ...ownerList(), shares: [{ ...member, state: 'revoked', version: 2 }] } };
    f.page.ngOnInit();
    try {
      await f.page.ionViewWillEnter();
      expect(f.page.access?.shares).toEqual([]);
      f.sharing.listDevice.mockResolvedValue({ ...ownerList(), shares: [member] });
      await f.page.retryMembers();
      expect(f.page.activeShares).toEqual([]);
      const newer = { ...member, version: 3 };
      f.sharing.listDevice.mockResolvedValueOnce({ ...ownerList(), shares: [newer] });
      await f.page.retryMembers();
      expect(f.page.activeShares).toEqual([newer]);
      await f.page.retryMembers();
      expect(f.page.activeShares).toEqual([newer]);
      f.sharing.listDevice.mockResolvedValueOnce(ownerList());
      await f.page.retryMembers();
      expect(f.page.access?.shares).toEqual([]);
      f.data.sessionEpoch++;
      f.data.auth = { uuid: 'other' };
      f.data.share.byDevice = {};
      f.data.authDataChanged.next();
      f.data.deviceDataLoader.next(true);
      await f.page.ionViewWillEnter();
      expect(f.page.activeShares).toEqual([member]);
    } finally { f.page.ngOnDestroy(); }
  });

  it('closes unchanged member permissions silently but still saves a Console-only change', async () => {
    const f = fixture();
    f.data.share.byDevice = { 'device-one': { ...ownerList(), shares: [member] } };
    f.page.editPermissions(member);
    await f.page.savePermissions();
    expect(f.page.permissionsOpen).toBe(false);
    expect(f.sharing.updateShare).not.toHaveBeenCalled();
    expect(f.sharing.listDevice).not.toHaveBeenCalled();
    expect(f.notices.showToast).not.toHaveBeenCalled();

    f.page.editPermissions(member);
    f.page.permissionEdit = true;
    f.sharing.updateShare.mockResolvedValue({ share: { ...member, canEditConsole: true } });
    await f.page.savePermissions();
    expect(f.sharing.updateShare).toHaveBeenCalledExactlyOnceWith('device-one', 's', 'operator', undefined, true, undefined);
  });

  it('does not fall back to cached unversioned writes on a failed read and retries the list only', async () => {
    const f = fixture();
    const cached = { ...ownerList(), shares: [member] };
    const latest = { ...cached, supportsGrantVersionCheck: true, canGrantConsoleEdit: true };
    f.data.share.byDevice = { 'device-one': cached };
    f.sharing.listDevice.mockRejectedValueOnce(new Error('invalid owner policy')).mockResolvedValue(latest);
    f.sharing.updateShare.mockResolvedValue({ share: { ...member, version: 2, canEditConsole: true } });
    await f.page.ionViewWillEnter();
    f.page.editPermissions(member);
    expect(f.page.permissionSaveBlocked).toBe(true);
    expect(f.page.canGrantConsoleEdit).toBe(false);
    await f.page.savePermissions();
    await f.page.retryMembers();
    expect(f.sharing.updateShare).not.toHaveBeenCalled();
    expect(f.page.permissionSaveBlocked).toBe(false);
    expect(f.page.canGrantConsoleEdit).toBe(true);
    f.page.permissionEdit = true;
    await f.page.savePermissions();
    expect(f.sharing.updateShare).toHaveBeenCalledExactlyOnceWith('device-one', 's', 'operator', undefined, true, 1);
  });

  it('keeps new invitations available without granting edit access when the member list is offline', async () => {
    const f = fixture();
    f.sharing.listDevice.mockRejectedValue(new Error('offline'));
    f.sharing.createInvitation.mockResolvedValue({ ...open, replayed: false });
    await f.page.ionViewWillEnter();
    await f.page.addShare();
    expect(f.page.permissionSaveBlocked).toBe(false);
    expect(f.page.canGrantConsoleEdit).toBe(false);
    await f.page.savePermissions();
    expect(f.sharing.createInvitation).toHaveBeenCalledExactlyOnceWith(
      'device-one', 'viewer', expect.any(String), undefined, undefined, false);
    expect(f.page.invitationLink).toContain(open.invitationCode);
  });

  it.each([true, false])('reloads a version conflict without resending or falling back (reload succeeds: %s)', async loaded => {
    const f = fixture();
    const policy = { ...ownerList(), supportsGrantVersionCheck: true, canGrantConsoleEdit: true };
    f.data.share.byDevice = { 'device-one': { ...policy, shares: [member] } };
    f.sharing.updateShare.mockRejectedValueOnce(new GatewayHttpError({ httpStatus: 409,
      code: 'DEVICE_V2_SHARE_VERSION_CONFLICT', message: 'changed' }));
    if (loaded) f.sharing.listDevice.mockResolvedValueOnce({ ...policy, shares: [{ ...member, role: 'viewer', version: 2 }] });
    else f.sharing.listDevice.mockRejectedValueOnce(new Error('offline'));
    f.page.editPermissions(member);
    f.page.permissionEdit = true;
    await f.page.savePermissions();
    await f.page.savePermissions();
    expect(f.sharing.updateShare).toHaveBeenCalledExactlyOnceWith('device-one', 's', 'operator', undefined, true, 1);
    expect(f.sharing.listDevice).toHaveBeenCalledExactlyOnceWith('device-one');
    expect(f.page.permissionsOpen).toBe(false);
    expect(f.page.busyId).toBe('');
    expect(f.notices.showToast).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('重新'));
    if (loaded) expect(f.page.activeShares[0]).toMatchObject({ role: 'viewer', version: 2 });
    else expect(f.page.membersError).not.toBe('');
  });

  it.each([
    [409, 'DEVICE_V2_SHARE_REVOKED'],
    [404, 'DEVICE_V2_SHARE_NOT_FOUND'],
  ] as const)('closes the stale editor and reads the directory once after %i %s', async (httpStatus, code) => {
    const f = fixture();
    f.data.share.byDevice = { 'device-one': { ...ownerList(), shares: [member] } };
    f.sharing.updateShare.mockRejectedValueOnce(new GatewayHttpError({ httpStatus, code, message: 'changed' }));
    f.sharing.listDevice.mockResolvedValueOnce(ownerList());
    f.page.editPermissions(member);
    f.page.permissionRole = 'viewer';
    await f.page.savePermissions();
    await f.page.savePermissions();
    expect(f.page.permissionsOpen).toBe(false);
    expect(f.sharing.updateShare).toHaveBeenCalledOnce();
    expect(f.sharing.listDevice).toHaveBeenCalledExactlyOnceWith('device-one');
    expect(f.page.activeShares).toHaveLength(0);
  });

  it('keeps the permission draft after an offline save without retrying automatically', async () => {
    const f = fixture();
    f.data.share.byDevice = { 'device-one': { ...ownerList(), shares: [member] } };
    f.sharing.updateShare.mockRejectedValueOnce(Error('offline'));
    f.page.editPermissions(member);
    f.page.permissionRole = 'viewer';
    f.page.permissionEdit = true;
    await f.page.savePermissions();
    expect(f.page.permissionsOpen).toBe(true);
    expect(f.page.permissionRole).toBe('viewer');
    expect(f.page.permissionEdit).toBe(true);
    expect(f.page.activeShares).toEqual([member]);
    expect(f.sharing.updateShare).toHaveBeenCalledOnce();
    expect(f.sharing.listDevice).not.toHaveBeenCalled();
  });

  it('hides an unclaimable console invitation after switching to the shared pool', async () => {
    const f = fixture();
    f.data.share.byDevice = { 'device-one': { ...ownerList(), canGrantConsoleEdit: false } };
    f.page.invitationDetails = { ...open, canEditConsole: true };
    expect(f.page.invitationLink).toBe('');
    await f.page.copyInvitation();
    expect(f.host.copyText).not.toHaveBeenCalled();
    f.page.invitationDetails = { ...open, canEditConsole: false };
    expect(f.page.invitationLink).toContain(open.invitationCode);
    f.data.share.byDevice = { 'device-one': ownerList() };
    f.page.invitationDetails = { ...open, canEditConsole: true };
    expect(f.page.invitationLink).toContain(open.invitationCode);
  });

  it('does not refresh the old device for a late version conflict after leaving', async () => {
    const f = fixture();
    f.data.share.byDevice = { 'device-one': { ...ownerList(), supportsGrantVersionCheck: true, shares: [member] } };
    f.sharing.updateShare.mockRejectedValueOnce(new GatewayHttpError({ httpStatus: 409,
      code: 'DEVICE_V2_SHARE_VERSION_CONFLICT', message: 'changed' }));
    f.page.editPermissions(member);
    f.page.permissionRole = 'viewer';
    const task = f.page.savePermissions();
    f.page.ionViewWillLeave();
    await task;
    expect(f.sharing.updateShare).toHaveBeenCalledOnce();
    expect(f.sharing.listDevice).not.toHaveBeenCalled();
    expect(f.notices.showToast).not.toHaveBeenCalled();
  });

  it.each([true, false])('keeps existing console edit (%s) unchanged when only control can be edited', async canEditConsole => {
    const f = fixture();
    const item = { ...member, canEditConsole };
    const policy = { ...ownerList(), canGrantConsoleEdit: false, supportsGrantVersionCheck: true, shares: [item] };
    f.data.share.byDevice = { 'device-one': policy };
    f.sharing.listDevice.mockResolvedValueOnce({ ...policy, shares: [{ ...item, role: 'viewer', version: 2 }] });
    f.sharing.updateShare.mockResolvedValue({ share: { ...item, role: 'viewer', version: 2 } });
    f.page.editPermissions(item);
    expect(f.page.permissionEdit).toBe(canEditConsole);
    f.page.permissionEdit = !canEditConsole;
    expect(f.page.canGrantConsoleEdit).toBe(false);
    expect(f.page.displayedPermissionEdit).toBe(canEditConsole);
    f.page.permissionRole = 'viewer';
    await f.page.savePermissions();
    expect(f.sharing.updateShare).toHaveBeenCalledExactlyOnceWith('device-one', 's', 'viewer', undefined, undefined, 1);
    expect(f.page.activeShares[0].canEditConsole).toBe(canEditConsole);
  });

  it('never grants console editing in a new invitation or alters existing invite edit rights on a restricted server', async () => {
    const f = fixture();
    const policy = { ...ownerList(pending), canGrantConsoleEdit: false };
    f.data.share.byDevice = { 'device-one': policy };
    f.sharing.listDevice.mockResolvedValue(policy);
    f.sharing.createInvitation.mockResolvedValue(open);
    await f.page.addShare();
    f.page.permissionEdit = true;
    await f.page.savePermissions();
    expect(f.sharing.createInvitation).toHaveBeenCalledExactlyOnceWith(
      'device-one', 'viewer', expect.any(String), undefined, undefined, false);
    const old = { ...open, canEditConsole: true };
    const updateInvitation = vi.fn().mockResolvedValue({ ...old, role: 'operator' });
    Object.assign(f.sharing, { updateInvitation });
    f.page.invitationDetails = old;
    await f.page.updateInvitationPermission('edit', false);
    expect(updateInvitation).not.toHaveBeenCalled();
    await f.page.updateInvitationPermission('control', true);
    expect(updateInvitation).toHaveBeenCalledExactlyOnceWith('device-one', old.invitationId, { role: 'operator' });
    expect(f.page.invitationDetails?.canEditConsole).toBe(true);
  });

  it.each(['downgraded', 'revoked', 'reassigned', 'restricted', 'missing'])(
    'does not overwrite a %s member with a permission sheet opened from the cached list', async change => {
      const f = fixture();
      f.data.share.byDevice = { 'device-one': { ...ownerList(), shares: [member] } };
      const latest = { ...member, version: 2,
        ...(change === 'downgraded' ? { role: 'viewer' } : {}),
        ...(change === 'revoked' ? { state: 'revoked' } : {}),
        ...(change === 'reassigned' ? { shareId: 'other' } : {}),
        ...(change === 'restricted' ? { commandEndpointKeys: ['power'] } : {}) };
      const fresh = { ...ownerList(), shares: change === 'missing' ? [] : [latest] };
      f.sharing.listDevice.mockResolvedValueOnce(fresh);
      const entering = f.page.ionViewWillEnter();
      f.page.editPermissions(f.page.activeShares[0]);
      f.page.permissionEdit = true;
      await entering;
      await f.page.savePermissions();
      expect(f.sharing.updateShare).not.toHaveBeenCalled();
      expect(f.sharing.createInvitation).not.toHaveBeenCalled();
      expect(f.page.permissionsOpen).toBe(false);
      expect(f.page.access).toBe(fresh);
      expect(f.notices.showToast).toHaveBeenCalledWith(expect.stringContaining('重新'));
    },
  );

  it('waits for the owner read and keeps an unchanged member draft for explicit confirmation', async () => {
    const f = fixture();
    const restricted = { ...member, commandEndpointKeys: ['power'] };
    f.data.share.byDevice = { 'device-one': { ...ownerList(), shares: [restricted] } };
    f.sharing.listDevice.mockResolvedValueOnce({ ...ownerList(), shares: [{ ...restricted }] });
    f.sharing.updateShare.mockResolvedValue({ share: { ...restricted, version: 2, canEditConsole: true } });
    const entering = f.page.ionViewWillEnter();
    f.page.editPermissions(f.page.activeShares[0]);
    f.page.permissionEdit = true;
    await f.page.savePermissions();
    await entering;
    expect(f.sharing.updateShare).not.toHaveBeenCalled();
    expect(f.page.permissionsOpen).toBe(true);
    await f.page.savePermissions();
    expect(f.sharing.updateShare).toHaveBeenCalledExactlyOnceWith('device-one', 's', 'operator', ['power'], true, undefined);
    expect(f.page.permissionsOpen).toBe(false);
  });

  it.each(['remove', 'downgrade', 'cancel'])('drops a late %s after switching accounts before any follow-up', async action => {
    const f = fixture(); f.page.ngOnInit();
    f.data.share.byDevice = { 'device-one': { ...ownerList(), shares: [member] } };
    f.ble.canManagePresenceCredential.mockResolvedValue(true);
    f.sharing.revokeShare.mockResolvedValue({ share: { ...member, state: 'revoked' } });
    f.sharing.updateShare.mockResolvedValue({ share: { ...member, role: 'viewer' } });
    f.sharing.revokeInvitation.mockResolvedValue({ state: 'revoked' });
    f.page.editPermissions(member);
    f.page.permissionRole = 'viewer';
    const task = action === 'remove' ? f.page.removeShare('s')
      : action === 'downgrade' ? f.page.savePermissions() : f.page.cancelInvitation('invite');
    f.data.sessionEpoch++; f.data.auth = { uuid: 'other' }; f.data.authDataChanged.next();
    await task;
    expect(f.ble.canManagePresenceCredential).not.toHaveBeenCalled();
    expect(f.ble.syncPresenceCredential).not.toHaveBeenCalled();
    expect(f.sharing.listDevice).not.toHaveBeenCalled();
    expect(f.notices.showToast).not.toHaveBeenCalled();
    expect(f.page.device).toBeFalsy();
    expect(f.page.busyId).toBe('');
    f.page.ngOnDestroy();
  });

  it('does not sync an old BLE credential after another session arrives mid-probe', async () => {
    const f = fixture();
    f.sharing.revokeShare.mockResolvedValue({ share: { ...member, state: 'revoked' } });
    f.ble.canManagePresenceCredential.mockImplementationOnce(async () => { f.data.sessionEpoch++; return true; });
    await f.page.removeShare('s');
    expect(f.ble.canManagePresenceCredential).toHaveBeenCalledWith('device-one');
    expect(f.ble.syncPresenceCredential).not.toHaveBeenCalled();
    expect(f.sharing.listDevice).not.toHaveBeenCalled();
    expect(f.notices.showToast).not.toHaveBeenCalled();
  });

  it.each(['remove', 'downgrade'])('keeps a confirmed %s if the subsequent member refresh is offline', async action => {
    const f = fixture();
    f.data.share.byDevice = { 'device-one': { logicalDeviceId: 'device-one', shares: [member], invitations: [] } };
    f.sharing.listDevice.mockRejectedValue(new Error('offline'));
    f.sharing.revokeShare.mockResolvedValue({ share: { ...member, state: 'revoked', version: 2 } });
    f.sharing.updateShare.mockResolvedValue({ share: { ...member, role: 'viewer', version: 2 } });
    if (action === 'remove') await f.page.removeShare('s');
    else {
      f.page.editPermissions(member); f.page.permissionRole = 'viewer';
      await f.page.savePermissions();
    }
    expect(f.page.membersError).toContain('暂不可用');
    expect(f.page.activeShares.map(x => x.role)).toEqual(action === 'remove' ? [] : ['viewer']);
  });

  it('keeps old permission sheets and console confirmations from executing in a new session', async () => {
    const f = fixture(); f.device.cloudEnabled = true;
    f.consoles.getLink.mockResolvedValue({ link: null, publicAccessEnabled: false });
    f.page.ngOnInit(); f.page.editPermissions(member);
    await f.page.revokeViewLink();
    const confirm = f.alerts.create.mock.calls[0][0].buttons[1].handler;
    f.data.sessionEpoch++; f.data.auth = { uuid: 'other' }; f.data.authDataChanged.next();
    await f.page.savePermissions(); confirm();
    expect(f.sharing.updateShare).not.toHaveBeenCalled();
    expect(f.sharing.createInvitation).not.toHaveBeenCalled();
    expect(f.consoles.revokeLink).not.toHaveBeenCalled();
    f.page.ngOnDestroy();
  });

  it('never shows a prior owner invitation link after clipboard failure and account switch', async () => {
    const f = fixture(); f.page.ngOnInit();
    f.page.invitationDetails = { invitationCode: 'A'.repeat(43) } as any;
    f.host.copyText.mockRejectedValue(new Error('clipboard'));
    const task = f.page.copyInvitation();
    f.data.sessionEpoch++; f.data.authDataChanged.next();
    await task;
    expect(f.alerts.create).not.toHaveBeenCalled();
    f.page.ngOnDestroy();
  });

  it('does not read before cold auth/catalog restoration and reads once on view entry', async () => {
    const f = fixture(); f.data.auth = null;
    f.data.authRestoreCompleted.next(false); f.data.initCompleted.next(false);
    f.page.ngOnInit(); const pending = f.page.ionViewWillEnter();
    expect(f.sharing.listDevice).not.toHaveBeenCalled(); expect(f.page.membersLoading).toBe(true);
    f.data.auth = { uuid: 'owner' }; f.data.sessionEpoch++; f.data.authDataChanged.next();
    f.data.authRestoreCompleted.next(true); f.data.deviceDataLoader.next(true);
    expect(f.sharing.listDevice).not.toHaveBeenCalled();
    f.data.initCompleted.next(true); await pending;
    expect(f.sharing.listDevice).toHaveBeenCalledExactlyOnceWith('device-one');
    expect(f.page.membersError).toBe(''); expect(f.page.membersLoading).toBe(false);
    f.page.ngOnDestroy();
  });

  it.each(['leave', 'destroy', 'account'])('never reads after pending bootstrap is invalidated by %s', async reason => {
    const f = fixture(); f.data.initCompleted.next(false);
    f.page.ngOnInit(); const pending = f.page.ionViewWillEnter();
    if (reason === 'leave') f.page.ionViewWillLeave();
    if (reason === 'destroy') f.page.ngOnDestroy();
    if (reason === 'account') {
      f.data.auth = { uuid: 'other' }; f.data.sessionEpoch++; f.data.authDataChanged.next();
    }
    f.data.initCompleted.next(true); await pending;
    expect(f.sharing.listDevice).not.toHaveBeenCalled();
    if (reason !== 'destroy') f.page.ngOnDestroy();
  });

  it('does not retry denied reads or issue any invitation write during initialization', async () => {
    const f = fixture(); f.sharing.listDevice.mockRejectedValue({ status: 401 });
    const warn = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      f.page.ngOnInit(); await f.page.ionViewWillEnter();
      expect(f.sharing.listDevice).toHaveBeenCalledTimes(1);
      expect(f.page.membersError).toContain('暂不可用');
      expect(f.sharing.createInvitation).not.toHaveBeenCalled();
      expect(f.sharing.updateShare).not.toHaveBeenCalled();
      expect(f.sharing.revokeShare).not.toHaveBeenCalled();
    } finally { f.page.ngOnDestroy(); warn.mockRestore(); }
  });

  it('discards a successful response received after leaving the page', async () => {
    const f = fixture(); let resolve!: (value: any) => void;
    f.sharing.listDevice.mockReturnValue(new Promise(done => { resolve = done; }));
    f.page.ngOnInit(); const pending = f.page.ionViewWillEnter();
    f.page.ionViewWillLeave();
    resolve({ logicalDeviceId: 'device-one', shares: [], invitations: [] }); await pending;
    expect(f.data.share.byDevice).toEqual({}); f.page.ngOnDestroy();
  });

  it('defaults invitations to view-only and lets the server own quotas', async () => {
    const f = fixture();
    vi.spyOn(f.page, 'sharedUserCount', 'get').mockReturnValue(10);
    await f.page.addShare();
    expect(f.page.permissionsOpen).toBe(true);
    expect(f.page.permissionRole).toBe('viewer');
    expect(f.page.permissionEdit).toBe(false);
  });

  it('reuses the invitation operation key after a lost response', async () => {
    const f = fixture();
    f.sharing.listDevice.mockResolvedValue(ownerList(pending));
    f.sharing.createInvitation.mockRejectedValueOnce(new Error('timeout'))
      .mockResolvedValueOnce({ ...open, replayed: true });
    await (f.page as any).createInvitation('viewer');
    await (f.page as any).createInvitation('viewer');
    expect(f.sharing.createInvitation.mock.calls[0][2]).toBe(f.sharing.createInvitation.mock.calls[1][2]);
    expect(f.page.invitationLink).toContain(open.invitationCode);
  });

  it.each(['revoked', 'expired', 'accepted', 'declined'])('does not offer a replayed %s invitation as new', async state => {
    const f = fixture();
    const directed = state === 'declined';
    const row = { ...pending, targeted: directed };
    f.data.share.byDevice = { 'device-one': ownerList(row) };
    f.sharing.listDevice.mockResolvedValueOnce(ownerList(row));
    const create = () => (f.page as any).createInvitation('viewer', directed ? 'reader@example.com' : undefined);
    f.sharing.createInvitation.mockRejectedValueOnce(Error('timeout'))
      .mockResolvedValueOnce({ ...(directed ? pending : open), state, targeted: directed, replayed: true });
    await create(); await create();
    await f.page.copyInvitation();
    expect(f.page.invitationDetails).toBeNull();
    expect(f.page.pendingShares).toEqual([]);
    expect(f.page.activeShares).toEqual([]);
    expect(f.host.copyText).not.toHaveBeenCalled();
    expect(f.notices.showToast).toHaveBeenLastCalledWith(expect.stringContaining(
      state === 'accepted' ? '领取' : state === 'declined' ? '拒绝' : '失效'));
    expect(f.sharing.createInvitation).toHaveBeenCalledTimes(2);
    f.sharing.createInvitation.mockRejectedValueOnce(Error('timeout'));
    await create();
    const keys = f.sharing.createInvitation.mock.calls.map(call => call[2]);
    expect(keys[0]).toBe(keys[1]); expect(keys[2]).not.toBe(keys[0]);
  });

  it.each(['missing', 'permission', 'edit', 'target'])('does not expose a stale pending link after changes to the list (%s)', async change => {
    const f = fixture();
    f.sharing.createInvitation.mockResolvedValue({ ...open, replayed: true });
    const record = change === 'missing' ? { ...pending, invitationId: 'b'.repeat(22) }
      : change === 'edit' ? { ...pending, canEditConsole: true }
      : change === 'target' ? { ...pending, targeted: true } : { ...pending, role: 'operator' };
    f.sharing.listDevice.mockResolvedValue(ownerList(record));
    await f.page.addShare(); await f.page.savePermissions();
    expect(f.page.invitationLink).toBe('');
    expect(f.page.pendingShares).toEqual([record]);
    expect(f.sharing.createInvitation).toHaveBeenCalledTimes(1);
    expect(f.sharing.listDevice).toHaveBeenCalledTimes(1);
  });

  it('honors a newly issued operator link even when the subsequent member read fails', async () => {
    const f = fixture();
    f.sharing.createInvitation.mockResolvedValue({ ...open, role: 'operator', canEditConsole: true, replayed: false });
    f.sharing.listDevice.mockRejectedValueOnce(Error('offline'));
    await f.page.addShare(); f.page.permissionRole = 'operator'; f.page.permissionEdit = true;
    await f.page.savePermissions();
    expect(f.page.invitationLink).toContain(open.invitationCode);
    expect(f.page.membersError).not.toBe('');
    expect(f.sharing.createInvitation).toHaveBeenCalledOnce();
  });

  it.each(['accepted', 'omitted', 'offline'])(
    'rechecks a fresh directed invitation without a push when the first list misses it (%s)', async mode => {
      vi.useFakeTimers();
      const f = fixture(), service = new DeviceV2SharingService({} as any, { active: f.active } as any);
      f.sharing.watchOwnerChanges.mockImplementation(read => service.watchOwnerChanges(read));
      f.data.share.byDevice = { 'device-one': ownerList() };
      f.sharing.createInvitation.mockResolvedValue({ ...pending, targeted: true, replayed: false });
      if (mode === 'omitted') f.sharing.listDevice.mockResolvedValueOnce(ownerList());
      else f.sharing.listDevice.mockRejectedValueOnce(Error('offline'));
      if (mode === 'offline') f.sharing.listDevice.mockRejectedValue(Error('offline'));
      else f.sharing.listDevice.mockResolvedValue({ ...ownerList(), shares: [member] });
      f.page.ionViewDidEnter();
      try {
        await f.page.addShare('reader@example.com');
        await f.page.savePermissions();
        expect(f.page.invitationLink).toBe('');
        expect(f.page.pendingShares).toEqual([]);
        expect(f.page.activeShares).toEqual([]);
        if (mode === 'omitted') expect(f.notices.showToast).not.toHaveBeenCalledWith(expect.stringContaining('邀请已创建'));
        f.notices.showToast.mockClear();
        await vi.advanceTimersByTimeAsync(4999);
        expect(f.sharing.listDevice).toHaveBeenCalledOnce();
        await vi.advanceTimersByTimeAsync(1);
        expect(f.sharing.listDevice).toHaveBeenCalledTimes(2);
        expect(f.page.activeShares).toEqual(mode === 'offline' ? [] : [member]);
        expect(!!f.page.membersError).toBe(mode === 'offline');
        await vi.advanceTimersByTimeAsync(180000);
        expect(f.sharing.listDevice).toHaveBeenCalledTimes(mode === 'offline' ? 3 : 2 + 9);
        expect(f.sharing.createInvitation).toHaveBeenCalledOnce();
        if (mode === 'offline') expect(f.notices.showToast).not.toHaveBeenCalled();
        else expect(f.notices.showToast).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('已接受'));
      } finally { f.page.ngOnDestroy(); vi.useRealTimers(); }
    });

  it.each(['account', 'device', 'leave', 'replay'])(
    'never carries a directed invitation recheck across %s', async reason => {
      const f = fixture();
      f.data.share.byDevice = { 'device-one': ownerList() };
      f.sharing.createInvitation.mockResolvedValue({ ...pending, targeted: true, replayed: reason === 'replay' });
      f.sharing.listDevice.mockRejectedValueOnce(Error('offline'));
      f.page.ionViewDidEnter();
      try {
        const check = f.sharing.watchOwnerChanges.mock.calls[0][0];
        await f.page.addShare('reader@example.com');
        await f.page.savePermissions();
        if (reason === 'account') f.data.auth = { uuid: 'other' };
        if (reason === 'device') f.page.id = 'device-two';
        if (reason === 'leave') f.page.ionViewWillLeave();
        await check(false, () => true);
        expect(f.sharing.listDevice).toHaveBeenCalledOnce();
        expect(f.sharing.createInvitation).toHaveBeenCalledOnce();
      } finally { f.page.ngOnDestroy(); }
    });

  it('never reports a directed invitation as delivered when the pending directory omits it', async () => {
    const f = fixture();
    f.sharing.createInvitation.mockResolvedValue({ ...pending, targeted: true, replayed: true });
    await f.page.addShare('reader@example.com'); await f.page.savePermissions();
    expect(f.notices.showToast).toHaveBeenCalledWith(expect.stringContaining('核对共享成员'));
    expect(f.notices.showToast).not.toHaveBeenCalledWith(expect.stringContaining('邀请已创建'));
    expect(f.sharing.createInvitation).toHaveBeenCalledOnce();
  });

  it('never falls back to a cached list on replay and retains the operation key for an explicit recheck', async () => {
    const f = fixture();
    f.data.share.byDevice = { 'device-one': ownerList(pending) };
    f.sharing.createInvitation.mockResolvedValue({ ...open, replayed: true });
    f.sharing.listDevice.mockRejectedValueOnce(Error('offline')).mockResolvedValueOnce(ownerList(pending));
    await f.page.addShare(); await f.page.savePermissions();
    expect(f.page.invitationLink).toBe('');
    expect(f.sharing.createInvitation).toHaveBeenCalledTimes(1);
    await f.page.addShare(); await f.page.savePermissions();
    expect(f.sharing.createInvitation.mock.calls[0][2]).toBe(f.sharing.createInvitation.mock.calls[1][2]);
    expect(f.page.invitationLink).toContain(open.invitationCode);
  });

  it('keeps the same invitation retry key on re-entry while fencing old completions', async () => {
    const f = fixture(); f.page.ngOnInit();
    let old!: (v: unknown) => void, latest!: (v: unknown) => void;
    f.sharing.createInvitation.mockReturnValueOnce(new Promise(done => { old = done; }))
      .mockReturnValueOnce(new Promise(done => { latest = done; }));
    await f.page.addShare();
    const first = f.page.savePermissions();
    f.page.ionViewWillLeave(); await f.page.ionViewWillEnter();
    await f.page.addShare();
    const second = f.page.savePermissions();
    expect(f.sharing.createInvitation).toHaveBeenCalledTimes(2);
    expect(f.sharing.createInvitation.mock.calls[0][2]).toBe(f.sharing.createInvitation.mock.calls[1][2]);
    f.sharing.listDevice.mockResolvedValueOnce(ownerList(pending));
    old(open); await first;
    expect(f.page.busyId).toBe('create-invitation');
    expect(f.page.invitationDetails).toBeNull();
    latest({ ...pending, invitationCode: 'E'.repeat(43) }); await second;
    expect(f.page.invitationLink).toContain('E'.repeat(43));
    expect(f.page.busyId).toBe('');
    f.page.ngOnDestroy();
  });

  it('does not treat an active or mismatched grant as a confirmed removal', async () => {
    const f = fixture();
    for (const share of [member, { ...member, shareId: 'other', state: 'revoked' }]) {
      f.sharing.revokeShare.mockResolvedValueOnce({ share });
      await f.page.removeShare('s');
      expect(f.notices.showToast).toHaveBeenLastCalledWith(expect.stringContaining('失败'));
    }
    expect(f.ble.canManagePresenceCredential).not.toHaveBeenCalled();
  });

  it('creates a directed invitation without a bearer link or a false notification success', async () => {
    const f = fixture(); f.sharing.createInvitation.mockResolvedValue({ ...pending, targeted: true });
    f.sharing.listDevice.mockResolvedValue(ownerList({ ...pending, targeted: true }));
    await f.page.addShare('reader@example.com');
    expect(f.page.permissionRole).toBe('viewer');
    expect(f.page.permissionEdit).toBe(false);
    await (f.page as any).createInvitation('viewer', 'reader@example.com');
    expect(f.sharing.createInvitation).toHaveBeenCalledWith('device-one', 'viewer', expect.any(String), undefined, 'reader@example.com', false);
    expect(f.alerts.create).not.toHaveBeenCalled();
    expect(f.notices.showToast).toHaveBeenCalledWith(expect.stringContaining('分享给我的'));
    expect(f.notices.showToast).not.toHaveBeenCalledWith(expect.stringMatching(/通知已发送|通知尚未接通/));
  });

  it('keeps retry keys scoped to recipient, role, account session and device', async () => {
    const f = fixture(); f.sharing.createInvitation.mockRejectedValue(new Error('timeout'));
    const create = (email: string) => (f.page as any).createInvitation('viewer', email);
    await create('one@example.com'); await create('one@example.com'); await create('two@example.com');
    f.data.sessionEpoch++; await create('two@example.com');
    f.page.id = 'another-device'; await create('two@example.com');
    const keys = f.sharing.createInvitation.mock.calls.map(call => call[2]);
    expect(keys[0]).toBe(keys[1]); expect(new Set(keys.slice(1)).size).toBe(4);
  });

  it('discards late invitation/directory responses after account switch or page disposal', async () => {
    for (const destroy of [false, true]) {
      const f = fixture(); let resolve!: (value: any) => void;
      f.sharing.createInvitation.mockReturnValue(new Promise(done => { resolve = done; }));
      const pending = (f.page as any).createInvitation('viewer', 'reader@example.com');
      if (destroy) f.page.ngOnDestroy(); else f.data.sessionEpoch++;
      resolve({ targeted: true }); await pending;
      expect(f.sharing.listDevice).not.toHaveBeenCalled();
      expect(f.notices.showToast).not.toHaveBeenCalled(); expect(f.alerts.create).not.toHaveBeenCalled();
    }
  });

  it('keeps a failed directed operation directed; never silently creates an open link', async () => {
    const f = fixture();
    f.sharing.createInvitation.mockRejectedValue({ error: { errorCode: 'DEVICE_V2_SHARE_DIRECTORY_UNAVAILABLE' } });
    await (f.page as any).createInvitation('viewer', 'reader@example.com');
    expect(f.sharing.createInvitation).toHaveBeenCalledTimes(1);
    expect(f.sharing.createInvitation.mock.calls[0][4]).toBe('reader@example.com');
    expect(f.notices.showToast).toHaveBeenCalledWith(expect.stringContaining('邮箱邀请服务暂不可用'));
  });

  it.each(['accepted', 'revoked'])('retires only the confirmed %s invitation after leaving and re-entering', async state => {
    const f = fixture(), other = { ...pending, invitationId: 'b'.repeat(22) };
    const owner = { ...ownerList(pending, other), shares: [member] };
    f.data.share.byDevice = { 'device-one': owner, another: owner };
    f.sharing.listDevice.mockResolvedValue(owner);
    let finish!: (value: unknown) => void;
    f.sharing.revokeInvitation.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const cancelling = f.page.cancelInvitation(pending.invitationId);
    f.page.ionViewWillLeave();
    finish({ ...pending, state });
    await cancelling;
    expect(f.data.share.byDevice).toEqual({
      'device-one': { ...owner, invitations: [other] }, another: owner,
    });
    expect(f.sharing.listDevice).not.toHaveBeenCalled();
    expect(f.notices.showToast).not.toHaveBeenCalled();
    try {
      await f.page.ionViewWillEnter();
      expect(f.page.pendingShares).toEqual([other]);
      expect(f.page.activeShares).toEqual([member]);
      expect(f.sharing.revokeShare).not.toHaveBeenCalled();
      expect(owner.invitations).toEqual([pending, other]);
    } finally { f.page.ngOnDestroy(); }
  });

  it.each(['accepted', 'revoked', 'leave', 'pause', 'permission', 'new-session', 'no-grant', 'superseded'])(
    'rechecks a claim during detail entry only for the same live owner snapshot (%s)', async change => {
      const f = fixture(), cancel = new Subject<unknown>(), first = new Subject<unknown>(), fresh = new Subject<unknown>();
      const http = { delete: vi.fn(() => cancel), get: vi.fn().mockReturnValueOnce(first) };
      const service = new DeviceV2SharingService(http as any);
      f.sharing.revokeInvitation.mockImplementation(service.revokeInvitation.bind(service));
      f.sharing.listDevice.mockImplementation(service.listDevice.bind(service));
      f.data.share.byDevice = { 'device-one': ownerList(pending) };
      f.page.ngOnInit();
      try {
        const cancelling = f.page.cancelInvitation(pending.invitationId);
        f.page.ionViewWillLeave();
        const entering = f.page.ionViewWillEnter();
        expect(http.get).toHaveBeenCalledOnce();
        const state = change === 'revoked' ? 'revoked' : 'accepted';
        cancel.next({ status: 200, data: { ...pending, state, replayed: true } });
        await cancelling;
        expect(f.page.pendingShares).toEqual([]);
        expect(f.page.sharedUserCount).toBe(0);
        if (change === 'leave') f.page.ionViewWillLeave();
        if (change === 'pause') { f.active.next(false); f.active.next(true); }
        if (change === 'permission') f.device.config.isShared = true;
        let started!: () => void;
        const reread = new Promise<void>(resolve => { started = resolve; });
        http.get.mockImplementationOnce(() => { started(); return fresh; });
        // Even a stale active grant may not resurrect a revoked or absent member.
        first.next({ status: 200, data: { ...ownerList(), shares: [{ ...member, shareId: 'stale' }] } });
        await Promise.race([entering, reread]);
        const retry = !['revoked', 'leave', 'pause', 'permission'].includes(change);
        expect(http.get).toHaveBeenCalledTimes(retry ? 2 : 1);
        expect(f.page.sharedUserCount).toBe(0);
        if (change === 'new-session') f.data.sessionEpoch++;
        const newer = { 'device-one': ownerList() };
        if (change === 'superseded') f.data.share.byDevice = newer;
        fresh.next({ status: 200, data: { ...ownerList(pending), shares: change === 'no-grant' ? [] : [member] } });
        await entering;
        expect(f.page.activeShares.map(row => row.shareId)).toEqual(change === 'accepted' ? [member.shareId] : []);
        expect(f.page.pendingShares).toEqual([]);
        if (change === 'superseded') expect(f.data.share.byDevice).toBe(newer);
        expect(http.delete).toHaveBeenCalledOnce();
        expect(http.get).toHaveBeenCalledTimes(retry ? 2 : 1);
        if (change !== 'accepted') expect(f.notices.showToast).not.toHaveBeenCalled();
      } finally { f.page.ngOnDestroy(); }
    });

  it('withdraws a copied link when a prior page confirms its cancellation after re-entry', async () => {
    const f = fixture(), dismiss = vi.fn(async () => true);
    f.data.share.byDevice = { 'device-one': ownerList(pending) };
    f.sharing.watchOwnerChanges.mockImplementation(() => new Subscription());
    f.sharing.listDevice.mockResolvedValue(ownerList(pending));
    f.host.copyText.mockRejectedValueOnce(Error('clipboard unavailable'));
    f.alerts.create.mockResolvedValueOnce({ present: async () => {}, dismiss, onDidDismiss: () => new Promise(() => {}) });
    let finish!: (value: unknown) => void;
    f.sharing.revokeInvitation.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const cancelling = f.page.cancelInvitation(pending.invitationId);
    f.page.ngOnDestroy();
    const next = new DeviceSharePage({ snapshot: { params: { id: 'device-one' } } } as any, f.data as any,
      f.sharing as any, f.ble as any, f.alerts as any, f.notices as any, f.consoles as any, f.host as any, f.cd as any);
    try {
      await next.ionViewWillEnter();
      next.invitationDetails = open;
      await next.copyInvitation();
      expect(f.alerts.create).toHaveBeenCalledOnce();
      finish({ ...pending, state: 'revoked' });
      await cancelling;
      expect(dismiss).toHaveBeenCalledOnce();
      expect(next.invitationLink).toBe('');
      expect(next.pendingShares).toEqual([]);
      await next.copyInvitation();
      expect(f.host.copyText).toHaveBeenCalledOnce();
      expect(f.notices.showToast).not.toHaveBeenCalled();
    } finally { next.ngOnDestroy(); }
  });

  it('does not apply a late cancellation to a new login for the same account', async () => {
    const f = fixture(), owner = ownerList(pending);
    f.sharing.revokeInvitation.mockResolvedValue({ ...pending, state: 'revoked' });
    const cancelling = f.page.cancelInvitation(pending.invitationId);
    f.page.ionViewWillLeave();
    f.data.sessionEpoch++;
    const next = { 'device-one': owner };
    f.data.share.byDevice = next;
    await cancelling;
    expect(f.data.share.byDevice).toBe(next);
    f.sharing.listDevice.mockResolvedValueOnce(owner);
    try {
      await f.page.ionViewWillEnter();
      expect(f.page.pendingShares).toEqual([pending]);
    } finally { f.page.ngOnDestroy(); }
  });

  it.each(['accepted', 'revoked'])('does not restore a confirmed %s invitation from a lagging owner list', async state => {
    const f = fixture();
    const other = { ...pending, invitationId: 'b'.repeat(22) };
    f.data.share.byDevice = { 'device-one': ownerList(pending, other) };
    f.sharing.revokeInvitation.mockResolvedValue({ ...pending, state });
    const stale = ownerList(pending, other);
    f.sharing.listDevice.mockResolvedValue(stale);
    await f.page.cancelInvitation(pending.invitationId);
    expect(f.page.pendingShares).toEqual([other]);
    await f.page.retryMembers();
    expect(f.page.pendingShares).toEqual([other]);
    expect(f.sharing.revokeInvitation).toHaveBeenCalledOnce();
    expect(f.sharing.revokeShare).not.toHaveBeenCalled();
    expect(stale.invitations).toEqual([pending, other]);
    f.page.ngOnDestroy();
  });

  it('distinguishes cancelling a consumed invitation from removing its member', async () => {
    const f = fixture(); f.sharing.revokeInvitation.mockResolvedValue({ state: 'accepted' });
    await f.page.cancelInvitation('invite');
    expect(f.notices.showToast).toHaveBeenCalledWith('邀请已被领取，请在共享成员中解除分享');
    expect(f.sharing.revokeShare).not.toHaveBeenCalled();
  });

  it('does not report pending Broker delivery or offline local retirement as complete', async () => {
    const f = fixture(); f.sharing.updateShare.mockResolvedValue({ realtimeRefreshPending: true,
      share: { ...member, shareId: 'share', role: 'viewer' } });
    f.data.share.byDevice = { 'device-one': { ...ownerList(), shares: [{ ...member, shareId: 'share' }] } };
    f.page.editPermissions(f.page.activeShares[0]);
    f.page.permissionRole = 'viewer';
    await f.page.savePermissions();
    expect(f.notices.showToast).toHaveBeenCalledWith('权限已保存，通信权限同步中');
    f.sharing.revokeShare.mockResolvedValue({ realtimeRefreshPending: false,
      share: { ...member, shareId: 'share', state: 'revoked' } });
    await f.page.removeShare('share');
    expect(f.notices.showToast).toHaveBeenLastCalledWith(expect.stringContaining('离线本地凭据'));
  });

  it('keeps console editing independent of control for directed and open invitations', async () => {
    const f = fixture();
    const directed = { ...pending, targeted: true, canEditConsole: true };
    f.sharing.createInvitation.mockResolvedValue(directed);
    f.sharing.listDevice.mockResolvedValueOnce(ownerList(directed));
    await f.page.addShare('reader@example.com');
    f.page.permissionEdit = true;
    await f.page.savePermissions();
    expect(f.sharing.createInvitation).toHaveBeenLastCalledWith(
      'device-one', 'viewer', expect.any(String), undefined, 'reader@example.com', true);
    expect(f.page.invitationDetails).toBeNull();

    f.sharing.createInvitation.mockResolvedValue(open);
    f.sharing.listDevice.mockResolvedValueOnce(ownerList(pending));
    await f.page.addShare();
    expect(f.page.permissionEdit).toBe(false);
    await f.page.savePermissions();
    expect(f.sharing.createInvitation).toHaveBeenLastCalledWith(
      'device-one', 'viewer', expect.any(String), undefined, undefined, false);
    expect(f.page.invitationLink).toContain('A'.repeat(43));
  });
});
