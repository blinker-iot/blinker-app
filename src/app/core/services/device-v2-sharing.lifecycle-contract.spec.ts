import type { HttpClient } from '@angular/common/http';
import { BehaviorSubject, firstValueFrom, of, Subject } from 'rxjs';
import { API } from '../../configs/api.config';
import { MessageService } from '../../sections/message/message.service';
import { DeviceV2ShareInvitationService } from './device-v2-share-invitation.service';
import {
  DeviceV2SharingService, hasNewShareMember, ownerGrantRemovals, ownerInvitationHistory, reconcileOwnerShares,
} from './device-v2-sharing.service';
import type { DataService } from './data.service';
import type { AppVisibilityService } from './app-visibility.service';
import type { NtfyService } from './ntfy.service';

// Corresponds to Rust 6602bc24 src/bin/gateway/enrollment/cloud/share_inbox.rs:325–424.
// The counters are independent snapshots from three APIs. All responses below are synthetic.
const id = 'desk-lamp';
const code = 'A'.repeat(43);
const invitationId = 'A'.repeat(22);
const invite = {
  invitationId, state: 'pending', targeted: false, role: 'operator', commandEndpointKeys: ['power'],
  expiresAt: 4_100_000_000_000, canEditConsole: false, replayed: false,
} as const;
const member = {
  shareId: 'grant-one', state: 'active', role: 'viewer', commandEndpointKeys: null, version: 2,
  canEditConsole: false, createdAt: 1000, updatedAt: 2000, revokedAt: null,
} as const;
const revoked = { ...member, state: 'revoked', version: 3, updatedAt: 3000, revokedAt: 3000 } as const;
const ok = (data: unknown) => ({ status: 200, data });
const reply = (data: unknown) => of(ok(data));
const snapshot = (shares: unknown[], invitations: unknown[] = []) =>
  ({ logicalDeviceId: id, supportsGrantVersionCheck: true, canGrantConsoleEdit: true, shares, invitations });
const notice = (key: string, type: string) => ({
  id: key, type, category: 'device_sharing', unread: true, readAt: null, visibleAt: 1500, createdAt: 1500,
  expiresAt: null, title: '灯', body: '灯',
});

function fixture(cold = false) {
  const http = { get: vi.fn(), post: vi.fn(), delete: vi.fn() };
  const session = {
    auth: cold ? null : { uuid: 'guest' }, sessionEpoch: 1, isAuthCommitted: !cold,
    authDataChanged: new Subject<void>(), authCommitCompleted: new Subject<number>(),
    authRestoreCompleted: new BehaviorSubject(!cold),
    userDataLoader: new BehaviorSubject(false), authDataExpire: new Subject<void>(),
  };
  const data = session as unknown as DataService;
  const transport = http as unknown as HttpClient;
  const shares = new DeviceV2SharingService(transport);
  const invitation = new DeviceV2ShareInvitationService(data, shares);
  const messages = new MessageService(transport, data,
    { active: new BehaviorSubject(false) } as unknown as AppVisibilityService,
    { messageIds$: new Subject<string>(), inboxRecovered$: new Subject<() => boolean>() } as unknown as NtfyService);
  // Isolate the parser from whichever deployment the test runner selected.
  vi.spyOn(messages, 'available', 'get').mockReturnValue(true);
  return { http, session, data, shares, invitation, messages };
}

describe('Rust sharing lifecycle through App services', () => {
  it('counts one shared device once, even with two members, and keeps the original acceptance notice', async () => {
    const { http, shares, messages } = fixture();
    const accepted = notice('msg-accepted', 'share.accepted');
    const second = { ...member, shareId: 'another' };
    const action = { type: 'share_invitation', invitationId };
    const read = async (rows: unknown[], links: unknown[], count: number) => {
      http.get.mockReturnValueOnce(reply(snapshot(rows, links)))
        .mockReturnValueOnce(reply({ ownedSharedDeviceCount: count }));
      const directory = await shares.listDevice(id);
      const total = await firstValueFrom(shares.getOwnedSharedDeviceCount());
      expect(http.get.mock.calls.slice(-2)).toEqual([[API.DEVICE_V2.SHARES(id)], [API.DEVICE_V2.SHARE_SUMMARY]]);
      return { directory, total, people: directory.shares.filter(grant => grant.state === 'active').length };
    };
    const before = await read([], [invite], 0);
    expect(before).toMatchObject({ people: 0, total: 0 });
    const joined = await read([member], [], 1);
    expect(joined).toMatchObject({ people: 1, total: 1 });
    expect(hasNewShareMember(before.directory, joined.directory)).toBe(true);
    const secondRead = await read([member], [], 1);
    expect(hasNewShareMember(joined.directory, secondRead.directory)).toBe(false);
    expect(await read([member, second], [], 1)).toMatchObject({ people: 2, total: 1 });
    expect(await read([revoked, second], [], 1)).toMatchObject({ people: 1, total: 1 });
    const final = await read([revoked, { ...revoked, shareId: second.shareId }], [], 0);
    expect(final).toMatchObject({ people: 0, total: 0 });
    expect(hasNewShareMember(joined.directory, final.directory)).toBe(false);

    http.get.mockReturnValueOnce(reply({ items: [accepted], nextCursor: null }))
      .mockReturnValueOnce(reply({ total: 1, categories: { device_sharing: 1 }, beforeCursor: accepted.id }))
      .mockReturnValueOnce(reply({ ...accepted, action }));
    await messages.loadFirst({ category: 'device_sharing' });
    expect(messages.unreadTotal).toBe(1);
    expect(messages.items.map(row => row.id)).toEqual([accepted.id]);
    // Even a malformed sender cannot turn an accepted notice into an invitation.
    expect(await messages.getMessage(accepted.id)).toMatchObject({ type: 'share.accepted', action: null });
    expect(http.post).not.toHaveBeenCalled();
  });

  it('keeps grant revocation separate from a late invitation cancel receipt', async () => {
    const { http, shares, data } = fixture();
    const closed = ownerInvitationHistory(data, id).closed;
    const removed = new Map<string, number>();
    ownerGrantRemovals(data).set(id, removed);
    http.get.mockReturnValueOnce(reply(snapshot([member])))
      .mockReturnValueOnce(reply(snapshot([member], [invite])));
    const current = await shares.listDevice(id);
    http.delete.mockReturnValueOnce(reply({ ...invite, state: 'accepted', replayed: true }))
      .mockReturnValueOnce(reply({ logicalDeviceId: id, share: revoked, replayed: false,
        presenceRotationRequired: true, realtimeRefreshPending: false }));
    const receipt = await shares.revokeInvitation(id, invitationId);
    expect(receipt).toMatchObject({ state: 'accepted', replayed: true });
    expect(http.delete).toHaveBeenCalledExactlyOnceWith(API.DEVICE_V2.SHARE_INVITATION(id, invitationId));
    closed.add(receipt.invitationId);
    const afterCancel = reconcileOwnerShares(await shares.listDevice(id), current, removed, closed);
    expect(afterCancel.invitations).toEqual([]);
    expect(afterCancel.shares).toEqual([member]);

    const result = await shares.revokeShare(id, member.shareId);
    expect(result.share).toEqual(revoked);
    expect(http.delete.mock.calls[1]).toEqual([API.DEVICE_V2.SHARE(id, member.shareId)]);
    const confirmed = { ...afterCancel, shares: [result.share] };
    const late = reconcileOwnerShares(current, confirmed, removed, closed);
    expect(late.shares).toEqual([revoked]);
    expect(hasNewShareMember(confirmed, late)).toBe(false);
    const replacement = { ...member, shareId: 'grant-two', version: 4 };
    http.get.mockReturnValueOnce(reply(snapshot([replacement])));
    const next = reconcileOwnerShares(await shares.listDevice(id), late, removed, closed);
    expect(hasNewShareMember(late, next)).toBe(true);
    expect(removed.get(member.shareId)).toBe(3);
    expect(reconcileOwnerShares(current, next, removed, closed).shares).toEqual([replacement]);
  });

  it('loads the same link on cold restore without claiming a revoked grant or replaying an acceptance', async () => {
    const { http, invitation, session, messages } = fixture(true);
    const restoring = messages.init({ deferList: true });
    invitation.preparePastedInvitation('diandeng://share/' + code, 'native');
    await invitation.refresh();
    expect(invitation.state().phase).toBe('login');
    session.auth = { uuid: 'guest' };
    session.sessionEpoch++;
    session.authDataChanged.next();
    await invitation.refresh();
    expect(http.get).not.toHaveBeenCalled();
    expect(http.post).not.toHaveBeenCalled();
    http.post.mockReturnValueOnce(reply({ ...invite, state: 'accepted', currentShare: revoked,
      logicalDeviceId: id, deviceName: '灯', deviceType: 'diy' }));
    session.isAuthCommitted = true;
    session.authCommitCompleted.next(session.sessionEpoch);
    session.authRestoreCompleted.next(true);
    await restoring;
    await invitation.accept();
    expect(messages.restoredSessionEpoch).toBe(session.sessionEpoch);
    expect(invitation.state()).toMatchObject({ phase: 'preview', preview: { state: 'accepted', currentShare: revoked } });
    expect(http.post).toHaveBeenCalledExactlyOnceWith(API.DEVICE_V2.PREVIEW_SHARE, { invitationCode: code });
    expect(http.delete).not.toHaveBeenCalled();
  });

  it('rereads an old accepted link after removal and regrant without restoring the original grant', async () => {
    const { http, invitation } = fixture();
    const replacement = { ...member, shareId: 'grant-two', version: 4, updatedAt: 4000 };
    const current = [member, revoked, replacement];
    for (const grant of current) {
      http.post.mockReturnValueOnce(reply({ ...invite, state: 'accepted', currentShare: grant,
        logicalDeviceId: id, deviceName: '灯', deviceType: 'diy' }));
      invitation.clear();
      invitation.preparePastedInvitation('diandeng://share/' + code, 'native');
      await invitation.refresh();
      await invitation.accept();
      expect(invitation.state().preview?.currentShare).toEqual(grant);
      expect(invitation.state().result).toBeUndefined();
    }
    expect(http.post.mock.calls).toEqual(current.map(() => [API.DEVICE_V2.PREVIEW_SHARE, { invitationCode: code }]));
  });

  it('discards an earlier detail action after the refreshed message loses its invitation', async () => {
    const { http, messages } = fixture();
    const original = notice('msg-invite', 'share.invitation');
    const slow = new Subject<unknown>();
    http.get.mockReturnValueOnce(slow).mockReturnValueOnce(reply({ ...original, action: null }));
    const oldRead = messages.getMessage(original.id);
    expect(await messages.getMessage(original.id)).toMatchObject({ id: original.id, action: null });
    slow.next(ok({ ...original, action: { type: 'share_invitation', invitationId } }));
    expect(await oldRead).toBeNull();
    expect(http.get.mock.calls).toEqual([[API.MESSAGE.DETAIL(original.id)], [API.MESSAGE.DETAIL(original.id)]]);
    expect(http.post).not.toHaveBeenCalled();
  });

  it('keeps the later revoke and permission-change inbox when the previous one finishes last', async () => {
    const { http, messages } = fixture();
    const permission = notice('msg-permissions', 'share.permission_changed');
    const revoke = notice('msg-revoked', 'share.revoked');
    const oldItems = new Subject<unknown>(), oldSummary = new Subject<unknown>();
    http.get.mockReturnValueOnce(oldItems).mockReturnValueOnce(oldSummary)
      .mockReturnValueOnce(reply({ items: [revoke, permission], nextCursor: null }))
      .mockReturnValueOnce(reply({ total: 2, categories: { device_sharing: 2 }, beforeCursor: revoke.id }));
    const pending = messages.loadFirst({ category: 'device_sharing' });
    await messages.loadFirst({ category: 'device_sharing' });
    oldItems.next(ok({ items: [permission], nextCursor: null }));
    oldSummary.next(ok({ total: 1, categories: { device_sharing: 1 }, beforeCursor: permission.id }));
    await pending;
    expect(messages.items.map(row => row.type)).toEqual(['share.revoked', 'share.permission_changed']);
    expect(messages.unreadTotal).toBe(2);
    expect(messages.summary.beforeCursor).toBe(revoke.id);
    expect(http.post).not.toHaveBeenCalled();
  });

  it('retires a late accept, an old inbox detail and local removal history on account change', async () => {
    const { http, session, invitation, data, messages } = fixture();
    const accept = new Subject<unknown>(), receipt = new Subject<unknown>();
    const old = notice('msg-invite', 'share.invitation');
    http.get.mockReturnValueOnce(receipt);
    http.post.mockReturnValueOnce(reply({
      ...invite, targeted: true, logicalDeviceId: id, deviceName: '灯', deviceType: 'diy', currentShare: null,
    })).mockReturnValueOnce(accept);
    ownerInvitationHistory(data, 'owned-device').closed.add('owner-invitation');
    ownerGrantRemovals(data).set('owned-device', new Map([['other-grant', revoked.version]]));
    const detail = messages.getMessage(old.id);
    invitation.prepareDirectedInvitation(invitationId);
    await invitation.refresh();
    const decision = invitation.accept();
    expect(http.post.mock.calls[1]).toEqual([API.DEVICE_V2.ACCEPT_SHARE, { invitationId }]);
    session.auth = { uuid: 'another-user' };
    session.sessionEpoch++;
    session.authDataChanged.next();
    accept.next(ok({ logicalDeviceId: id, share: member, replayed: true, realtimeRefreshPending: false }));
    receipt.next(ok({ ...old, action: { type: 'share_invitation', invitationId } }));
    await decision;
    expect(await detail).toBeNull();
    expect(messages.items).toEqual([]);
    expect(invitation.state()).toEqual({ phase: 'empty' });
    expect(invitation.hasPending).toBe(false);
    expect(ownerInvitationHistory(data, 'owned-device').closed.size).toBe(0);
    expect(ownerGrantRemovals(data).size).toBe(0);
    expect(http.post).toHaveBeenCalledTimes(2);
  });
});
