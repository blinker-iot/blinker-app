import { HttpHeaders, HttpResponse } from '@angular/common/http';
import { BehaviorSubject, firstValueFrom, of, Subject, throwError } from 'rxjs';
import { API, isGatewayUrl } from '../../configs/api.config';
import { completeDirectory, receivedDirectory } from '../device-v2/sharing/received-directory';
import { DeviceV2SharingService } from './device-v2-sharing.service';

const deviceId = 'device one';

const grant = {
  shareId: 'share-one',
  role: 'operator' as const,
  commandEndpointKeys: ['power'],
  version: 1,
  state: 'active' as const,
  createdAt: 1000,
  updatedAt: 1000,
  revokedAt: null,
};

const receivedLamp = {
  logicalDeviceId: deviceId, name: 'Shared lamp', deviceType: 'diy', tenantId: 'tenant-a',
  cloudEnabled: true, gatewayRouted: false, cloudReachable: null, cloudLastSeenAt: null,
  manifestRevision: null, manifestFingerprint: null, manifestUpdatedAt: null, share: grant,
};

describe('Received and owned device directories', () => {
  it('allows an older owned wrapper without a status, but still requires both received statuses', () => {
    const legacy = new HttpResponse<any>({ body: { data: { devices: [] } } });
    expect(completeDirectory(legacy)).toBe(legacy.body);
    expect(() => receivedDirectory(legacy)).toThrow();
    expect(() => completeDirectory(legacy.clone({ status: 206 }))).toThrow();
    expect(() => completeDirectory(legacy.clone({ body: { status: 500, data: { devices: [] } } }))).toThrow();
    expect(() => completeDirectory(legacy.clone({ body: { data: { devices: [], hasMore: true } } }))).toThrow();
  });

  it('keeps validated routing and labels, and separates viewer edit rights from control', async () => {
    const displayMetadata = { logicalDeviceId: deviceId, revision: 4, name: receivedLamp.name,
      capabilities: [{ key: 'power', kind: 0, type: 0, displayName: '电源' }] };
    const viewer = { ...grant, role: 'viewer', commandEndpointKeys: null, canEditConsole: true };
    const device = { ...receivedLamp, displayMetadata, share: { ...viewer, extraGrant: true }, deviceKey: 'unused' };
    const response = new HttpResponse<any>({ body: { status: 200, data: { devices: [device] } } });
    const service = new DeviceV2SharingService({ get: () => of(response) } as any);
    const expected = [{ ...receivedLamp, displayMetadata, share: viewer }];
    expect(receivedDirectory(response)).toEqual(expected);
    await expect(service.listReceived()).resolves.toEqual(expected);
    displayMetadata.logicalDeviceId = 'other';
    expect(receivedDirectory(response)[0]).not.toHaveProperty('displayMetadata');
  });

  it('never accepts two different permissions for one device', async () => {
    const conflicting = { ...receivedLamp, share: { ...grant, role: 'viewer', commandEndpointKeys: null, version: 2 } };
    const response = new HttpResponse<any>({ body: { status: 200, data: { devices: [receivedLamp, conflicting] } } });
    expect(() => receivedDirectory(response)).toThrow(/重复/);
    const service = new DeviceV2SharingService({ get: () => of(response) } as any);
    await expect(service.listReceived()).rejects.toThrow(/重复/);
  });

  it.each([
    { canEditConsole: 'false' }, { canEditConsole: 1 }, { canEditConsole: null },
    { state: 'active', revokedAt: 42 }, { version: 0 }, { version: 1.5 },
    { role: 'viewer', commandEndpointKeys: ['power'] },
    { commandEndpointKeys: undefined }, { commandEndpointKeys: ['power', 'power'] },
  ])('rejects malformed grant fields %# without silently broadening permissions', patch => {
    const device = { ...receivedLamp, share: { ...grant, ...patch } };
    const response = new HttpResponse<any>({ body: { status: 200, data: { devices: [device] } } });
    expect(() => receivedDirectory(response)).toThrow();
  });

  it('retains restricted, empty and unrestricted operator scopes distinctly', () => {
    const scopes = [['power', 'light'], [], null];
    const devices = scopes.map((commandEndpointKeys, index) => ({
      ...receivedLamp, logicalDeviceId: 'lamp-' + index,
      share: { ...grant, shareId: 'grant-' + index, commandEndpointKeys, canEditConsole: false },
    }));
    const rows = receivedDirectory(new HttpResponse({ body: { status: 200, data: { devices } } }));
    expect(rows.map(row => row.share.commandEndpointKeys)).toEqual([['light', 'power'], [], null]);
    expect(scopes[0]).toEqual(['power', 'light']);
  });
});

describe('DeviceV2SharingService', () => {
  it('combines a push burst, fences paused snapshots, and stops after leaving', async () => {
    vi.useFakeTimers();
    const active = new BehaviorSubject(true), incoming = new Subject<string>();
    const recovered = new Subject<() => boolean>();
    const service = new DeviceV2SharingService({} as any, { active } as any,
      { messageIds$: incoming, inboxRecovered$: recovered } as any);
    let finish!: () => void;
    const applied: boolean[] = [];
    const read = vi.fn(async (hint: boolean, current: () => boolean) => {
      if (!applied.length && !finish) await new Promise<void>(resolve => finish = resolve);
      if (current()) applied.push(hint);
    });
    const watch = service.watchOwnerChanges(read);
    try {
      recovered.next(() => false);
      await vi.advanceTimersByTimeAsync(1000);
      expect(read).not.toHaveBeenCalled();
      incoming.next('first');
      incoming.next('second');
      await vi.advanceTimersByTimeAsync(350);
      expect(read).toHaveBeenCalledOnce();
      incoming.next('third');
      await vi.advanceTimersByTimeAsync(5000);
      expect(read).toHaveBeenCalledOnce();
      active.next(false);
      finish();
      await vi.advanceTimersByTimeAsync(10000);
      expect(applied).toEqual([]);
      active.next(true);
      recovered.next(() => true);
      await vi.advanceTimersByTimeAsync(350);
      expect(applied).toEqual([true]);
      await vi.advanceTimersByTimeAsync(5000);
      expect(applied).toEqual([true, false]);
      watch.unsubscribe();
      incoming.next('last');
      await vi.advanceTimersByTimeAsync(20000);
      expect(read).toHaveBeenCalledTimes(3);
    } finally { watch.unsubscribe(); vi.useRealTimers(); }
  });

  it('leaves a healthy pending invitation on its original polling deadline when connectivity changes', async () => {
    vi.useFakeTimers();
    const service = new DeviceV2SharingService({} as any);
    const read = vi.fn().mockResolvedValue(undefined);
    const watch = service.watchOwnerChanges(read);
    try {
      await vi.advanceTimersByTimeAsync(4200);
      window.dispatchEvent(new Event('online'));
      await vi.advanceTimersByTimeAsync(799);
      expect(read).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(read).toHaveBeenCalledExactlyOnceWith(false, expect.any(Function), false);
    } finally { watch.unsubscribe(); vi.useRealTimers(); }
  });

  it('coalesces an online burst during a read, without treating it as a push or reviving a retired watch', async () => {
    vi.useFakeTimers();
    const active = new BehaviorSubject(true);
    const service = new DeviceV2SharingService({} as any, { active } as any);
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    const read = vi.fn().mockReturnValueOnce(pending).mockResolvedValue(undefined);
    const watch = service.watchOwnerChanges(read);
    const recover = () => window.dispatchEvent(new Event('online'));
    try {
      await vi.advanceTimersByTimeAsync(5000);
      recover(); recover();
      await vi.advanceTimersByTimeAsync(5000);
      expect(read).toHaveBeenCalledOnce();
      finish();
      await vi.advanceTimersByTimeAsync(2001);
      expect(read).toHaveBeenCalledTimes(2);
      expect(read).toHaveBeenLastCalledWith(false, expect.any(Function), true);
      active.next(false); recover();
      await vi.advanceTimersByTimeAsync(6000);
      expect(read).toHaveBeenCalledTimes(2);
      active.next(true);
      await vi.advanceTimersByTimeAsync(400);
      expect(read).toHaveBeenCalledTimes(3);
      expect(read.mock.calls.at(-1)?.[0]).toBe(true);
      expect(read.mock.calls.at(-1)?.[2]).toBeFalsy();
      watch.unsubscribe(); recover();
      await vi.advanceTimersByTimeAsync(10000);
      expect(read).toHaveBeenCalledTimes(3);
    } finally { watch.unsubscribe(); vi.useRealTimers(); }
  });

  it('backs off missed-push checks on failures and allows only one trailing refresh', async () => {
    vi.useFakeTimers();
    const incoming = new Subject<string>();
    const service = new DeviceV2SharingService({} as any, undefined,
      { messageIds$: incoming, inboxRecovered$: new Subject() } as any);
    const read = vi.fn().mockRejectedValueOnce(Error('offline')).mockResolvedValue(undefined);
    const watch = service.watchOwnerChanges(read);
    try {
      await vi.advanceTimersByTimeAsync(14999);
      expect(read).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(1);
      expect(read).toHaveBeenCalledTimes(2);
      for (let index = 0; index < 5; index++) {
        incoming.next('burst');
        await vi.advanceTimersByTimeAsync(300);
      }
      expect(read).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(500);
      expect(read).toHaveBeenCalledTimes(3);
    } finally { watch.unsubscribe(); vi.useRealTimers(); }
  });

  it('keeps the owner-list permissions contract optional and serializes versions only on negotiated edits', async () => {
    const legacy = { logicalDeviceId: deviceId, shares: [grant], invitations: [] };
    const policy = { supportsGrantVersionCheck: true, canGrantConsoleEdit: false };
    const get = vi.fn().mockReturnValueOnce(of({ status: 200, data: legacy }))
      .mockReturnValueOnce(of({ status: 200, data: { ...legacy, ...policy } }));
    const patch = vi.fn(() => of({ status: 200, data: {
      logicalDeviceId: deviceId, share: grant, replayed: true, realtimeRefreshPending: false,
    } }));
    const service = new DeviceV2SharingService({ get, patch } as any);
    await expect(service.listDevice(deviceId)).resolves.toEqual(legacy);
    await expect(service.listDevice(deviceId)).resolves.toMatchObject(policy);
    await service.updateShare(deviceId, grant.shareId, 'operator', ['power'], true);
    await service.updateShare(deviceId, grant.shareId, 'operator', ['power'], undefined, 4);
    const url = API.DEVICE_V2.SHARE(deviceId, grant.shareId);
    expect(patch.mock.calls).toEqual([
      [url, { role: 'operator', commandEndpointKeys: ['power'], canEditConsole: true }],
      [url, { role: 'operator', commandEndpointKeys: ['power'], expectedVersion: 4 }],
    ]);
  });

  it.each([
    { supportsGrantVersionCheck: false }, { supportsGrantVersionCheck: null }, { supportsGrantVersionCheck: 'true' },
    { canGrantConsoleEdit: 'false' }, { canGrantConsoleEdit: null }, { canGrantConsoleEdit: 0 },
  ])('does not interpret malformed flags as an older owner-list response (%j)', async flags => {
    const data = { logicalDeviceId: deviceId, shares: [grant], invitations: [], ...flags };
    const service = new DeviceV2SharingService({ get: () => of({ status: 200, data }) } as any);
    await expect(service.listDevice(deviceId)).rejects.toThrow();
  });

  it.each([0, -1, 2.5, Number.MAX_SAFE_INTEGER + 1, null, '1'])(
    'does not send an invalid grant version or fall back to an unconditional update (%s)', async version => {
      const patch = vi.fn();
      const service = new DeviceV2SharingService({ patch } as any);
      await expect(service.updateShare(deviceId, grant.shareId, 'viewer', undefined, false, version as number)).rejects.toThrow();
      expect(patch).not.toHaveBeenCalled();
    },
  );

  it('only confirms cancellation for the same invitation in a terminal state', async () => {
    const invitationId = 'A'.repeat(22);
    const data = { invitationId, state: 'pending', role: 'viewer', commandEndpointKeys: null, expiresAt: 2000 };
    const remove = vi.fn(() => of({ status: 200, data }));
    const service = new DeviceV2SharingService({ delete: remove } as any);
    await expect(service.revokeInvitation(deviceId, invitationId)).rejects.toThrow();
    data.state = 'revoked'; data.invitationId = 'B'.repeat(22);
    await expect(service.revokeInvitation(deviceId, invitationId)).rejects.toThrow();
    data.invitationId = invitationId;
    for (const state of ['accepted', 'revoked', 'declined', 'expired']) {
      data.state = state;
      await expect(service.revokeInvitation(deviceId, invitationId)).resolves.toMatchObject({ invitationId, state });
    }
  });

  it('gets one owned-device summary from the authenticated Gateway route', async () => {
    const get = vi.fn(() => of({ status: 200, data: { ownedSharedDeviceCount: 0 } }));
    const service = new DeviceV2SharingService({ get } as any);

    await expect(firstValueFrom(service.getOwnedSharedDeviceCount())).resolves.toBe(0);
    expect(API.DEVICE_V2.SHARE_SUMMARY).toMatch(/\/api\/v2\/shares\/summary$/);
    expect(isGatewayUrl(API.DEVICE_V2.SHARE_SUMMARY)).toBe(true);
    expect(get).toHaveBeenCalledExactlyOnceWith(API.DEVICE_V2.SHARE_SUMMARY);
  });

  it.each([undefined, null, -1, 1.5, '1', Number.MAX_SAFE_INTEGER + 1])(
    'rejects a malformed owned-device count (%s)',
    async ownedSharedDeviceCount => {
      const get = vi.fn(() => of({ status: 200, data: { ownedSharedDeviceCount } }));
      const service = new DeviceV2SharingService({ get } as any);

      await expect(firstValueFrom(service.getOwnedSharedDeviceCount())).rejects.toThrow();
    },
  );

  it('adds console editing without changing the directed recipient parameter or granting command access', async () => {
    const data: any = { invitationId: 'A'.repeat(22), role: 'viewer', commandEndpointKeys: null,
      state: 'pending', expiresAt: 2000, replayed: false, targeted: true, canEditConsole: true };
    const post = vi.fn(() => of({ status: 201, data }));
    const service = new DeviceV2SharingService({ post } as any);
    await expect(service.createInvitation(deviceId, 'viewer', 'op', undefined, ' Reader@Example.COM ', true))
      .resolves.toMatchObject({ targeted: true, canEditConsole: true, invitationCode: undefined });
    expect(post).toHaveBeenCalledWith(API.DEVICE_V2.SHARE_INVITATIONS(deviceId),
      { role: 'viewer', recipientAccount: 'reader@example.com', canEditConsole: true },
      { headers: { 'Idempotency-Key': 'op' } });

    data.targeted = false;
    data.invitationCode = 'A'.repeat(43);
    await expect(service.createInvitation(deviceId, 'viewer', 'open', undefined, undefined, false))
      .resolves.toMatchObject({ invitationCode: 'A'.repeat(43) });
    expect(post).toHaveBeenLastCalledWith(API.DEVICE_V2.SHARE_INVITATIONS(deviceId),
      { role: 'viewer', canEditConsole: false }, { headers: { 'Idempotency-Key': 'open' } });
  });

  it('normalizes directed email and rejects accidental open-code fallback without changing the link API', async () => {
    const data: any = { invitationId: 'A'.repeat(22), role: 'viewer', commandEndpointKeys: null,
      state: 'pending', expiresAt: 2000, replayed: false, targeted: true };
    const post = vi.fn(() => of({ status: 201, data }));
    const service = new DeviceV2SharingService({ post } as any);
    await expect(service.createInvitation(deviceId, 'viewer', 'op', undefined, ' Reader@Example.COM '))
      .resolves.toMatchObject({ targeted: true, invitationCode: undefined });
    expect(post).toHaveBeenCalledWith(API.DEVICE_V2.SHARE_INVITATIONS(deviceId),
      { role: 'viewer', recipientAccount: 'reader@example.com' }, { headers: { 'Idempotency-Key': 'op' } });
    data.invitationCode = 'A'.repeat(43);
    await expect(service.createInvitation(deviceId, 'viewer', 'op', undefined, 'reader@example.com')).rejects.toThrow();
    delete data.invitationCode; data.targeted = false;
    await expect(service.createInvitation(deviceId, 'viewer', 'op', undefined, 'reader@example.com')).rejects.toThrow();
    post.mockClear();
    await expect(service.createInvitation(deviceId, 'viewer', 'op', undefined, 'nickname')).rejects.toThrow(/邮箱/);
    expect(post).not.toHaveBeenCalled();
  });

  it('uses only authenticated V2 invitation and access-grant resources', async () => {
    const get = vi.fn((url: string) => of(
      url === API.DEVICE_V2.RECEIVED_SHARES
        ? new HttpResponse({ body: { status: 200, data: { devices: [{
          logicalDeviceId: deviceId,
          tenantId: 'target-tenant',
          name: 'Shared lamp',
          deviceType: 'diy',
          cloudEnabled: true,
          cloudReachable: true,
          cloudLastSeenAt: 1200,
          manifestRevision: 2,
          manifestFingerprint: 'ab'.repeat(32),
          manifestUpdatedAt: 1100,
          share: grant,
        }] } } })

        : { status: 200, data: {
          logicalDeviceId: deviceId,
          shares: [{ ...grant, memberRef: 'member-one' }],
          invitations: [],
        } },
    ));

    const post = vi.fn((url: string) => of(
      url === API.DEVICE_V2.ACCEPT_SHARE
        ? { status: 200, data: {
          logicalDeviceId: deviceId,
          share: grant,
          replayed: false,
          realtimeRefreshPending: false,
        } }
        : { status: 201, data: {
          invitationId: 'invitation-one',
          invitationCode: 'A'.repeat(43),
          role: 'operator',
          commandEndpointKeys: null,
          state: 'pending',
          expiresAt: 2000,
          replayed: false,
        } },
    ));

    const http = { get, post } as any;
    const service = new DeviceV2SharingService(http);

    await expect(service.listDevice(deviceId)).resolves.toMatchObject({
      logicalDeviceId: deviceId,
      shares: [{ memberRef: 'member-one' }],
    });

    await expect(service.listReceived()).resolves.toMatchObject([{
      logicalDeviceId: deviceId,
      tenantId: 'target-tenant',
      cloudEnabled: true,
      cloudReachable: true,
      manifestRevision: 2,
      share: { role: 'operator' },
    }]);

    await expect(service.createInvitation(
      deviceId,
      'operator',
      'share-operation-one',
    )).resolves.toMatchObject({ invitationCode: 'A'.repeat(43) });

    await expect(service.acceptInvitation('A'.repeat(43)))
      .resolves.toMatchObject({ share: { shareId: 'share-one' }, realtimeRefreshPending: false });

    const urls = [
      API.DEVICE_V2.SHARES(deviceId),
      API.DEVICE_V2.RECEIVED_SHARES,
      API.DEVICE_V2.SHARE_INVITATIONS(deviceId),
      API.DEVICE_V2.ACCEPT_SHARE,
      API.DEVICE_V2.SHARE_INVITATION(deviceId, 'invitation-one'),
      API.DEVICE_V2.SHARE(deviceId, 'share-one'),
      API.DEVICE_V2.RECEIVED_SHARE(deviceId, grant.shareId),
    ];

    expect(urls.every(isGatewayUrl)).toBe(true);
  });

  it('sends role changes, owner revocation, and recipient leave to distinct routes', async () => {
    const mutation = (version: number) => ({ status: 200, data: {
      logicalDeviceId: deviceId,
      share: {
        ...grant,
        version,
        role: version === 2 ? 'viewer' : 'operator',
        commandEndpointKeys: version === 2 ? null : ['power'],
        state: version >= 3 ? 'revoked' : 'active',
        updatedAt: 1000 + version,
        revokedAt: version >= 3 ? 1000 + version : null,
      },
      replayed: false,
      realtimeRefreshPending: false,
    } });

    const patch = vi.fn(() => of(mutation(2)));

    const remove = vi.fn((url: string) => of(
      url === API.DEVICE_V2.SHARE(deviceId, grant.shareId)
        ? mutation(3)
        : mutation(4),
    ));

    const service = new DeviceV2SharingService({ patch, delete: remove } as any);

    await expect(service.updateShare(deviceId, grant.shareId, 'viewer'))
      .resolves.toMatchObject({ share: { role: 'viewer', version: 2 } });
    await expect(service.revokeShare(deviceId, grant.shareId))
      .resolves.toMatchObject({ share: { state: 'revoked', version: 3 } });
    await expect(service.leaveShare(deviceId, grant.shareId)).resolves.toMatchObject({ share: { state: 'revoked', version: 4 } });

    expect(patch).toHaveBeenCalledWith(
      API.DEVICE_V2.SHARE(deviceId, grant.shareId),
      { role: 'viewer' },
    );

    expect(remove).toHaveBeenCalledWith(API.DEVICE_V2.RECEIVED_SHARE(deviceId, grant.shareId));
  });

  it('only exits the grant shown to the recipient, encoding both path segments', async () => {
    const shareId = 'legacy_A+B?#';
    const remove = vi.fn(() => of({ status: 200, data: {
      logicalDeviceId: deviceId, share: { ...grant, shareId, state: 'revoked', revokedAt: 1300 },
      replayed: false, realtimeRefreshPending: false,
    } }));
    const service = new DeviceV2SharingService({ delete: remove } as any);
    await service.leaveShare(deviceId, shareId);
    expect(remove).toHaveBeenCalledExactlyOnceWith(API.DEVICE_V2.RECEIVED_SHARES + '/device%20one/legacy_A%2BB%3F%23');
  });

  it.each([404, 405, 409])('never falls back to the device-only DELETE on HTTP %s', async status => {
    const remove = vi.fn(() => throwError(() => ({ status })));
    const service = new DeviceV2SharingService({ delete: remove } as any);
    await expect(service.leaveShare(deviceId, grant.shareId)).rejects.toMatchObject({ status });
    expect(remove).toHaveBeenCalledExactlyOnceWith(API.DEVICE_V2.RECEIVED_SHARES + '/device%20one/share-one');
  });

  it('refuses empty and unsafe leave paths before sending a DELETE', async () => {
    const remove = vi.fn();
    const service = new DeviceV2SharingService({ delete: remove } as any);
    for (const invalid of ['', '.', '..', 'a/b', 'a\\b', 'a\nb', ' '.repeat(2)]) {
      await expect(service.leaveShare(deviceId, invalid)).rejects.toThrow();
      await expect(service.leaveShare(invalid, grant.shareId)).rejects.toThrow();
    }
    await expect(service.leaveShare(deviceId, 'a'.repeat(65))).rejects.toThrow();
    expect(remove).not.toHaveBeenCalled();
  });

  it.each(['replaced', 'active', 'other-device'])('rejects a %s leave response without retry', async mode => {
    const remove = vi.fn(() => of({ status: 200, data: {
      logicalDeviceId: mode === 'other-device' ? 'other' : deviceId,
      share: { ...grant, shareId: mode === 'replaced' ? 'other' : grant.shareId,
        state: mode === 'active' ? 'active' : 'revoked' },
      replayed: false, realtimeRefreshPending: false,
    } }));
    const service = new DeviceV2SharingService({ delete: remove } as any);
    await expect(service.leaveShare(deviceId, grant.shareId)).rejects.toThrow();
    expect(remove).toHaveBeenCalledTimes(1);
  });

  it('rejects malformed invitation codes before an HTTP request', async () => {
    const post = vi.fn();
    const service = new DeviceV2SharingService({ post } as any);

    await expect(service.acceptInvitation('short')).rejects.toThrow(/邀请码/);
    expect(post).not.toHaveBeenCalled();
  });

  it('loads a bounded authenticated target inbox without exposing a bearer code', async () => {
    const id = 'A'.repeat(22), next = 'B'.repeat(21) + 'Q';
    const item: any = { invitationId: id, state: 'pending', targeted: true, role: 'viewer', commandEndpointKeys: null,
      expiresAt: 2000, logicalDeviceId: deviceId, deviceName: 'Lamp', deviceType: 'diy' };
    const data: any = { items: [item], nextCursor: id };
    const get = vi.fn(() => of({ status: 200, data }));
    const service = new DeviceV2SharingService({ get } as any);
    expect(isGatewayUrl(API.DEVICE_V2.INVITATION_INBOX)).toBe(true);
    expect((await service.listPendingInvitations()).items[0].invitationId).toBe(id);
    expect(get).toHaveBeenCalledWith(API.DEVICE_V2.INVITATION_INBOX, { params: { limit: '20' } });
    await expect(service.listPendingInvitations(id)).rejects.toThrow(/分页/);
    data.nextCursor = next; await expect(service.listPendingInvitations()).rejects.toThrow(/分页/);
    data.nextCursor = null; item.invitationCode = 'A'.repeat(43);
    await expect(service.listPendingInvitations()).rejects.toThrow();
    delete item.invitationCode; item.targeted = false;
    await expect(service.listPendingInvitations()).rejects.toThrow();
  });

  it('uses the same preview/accept API for an ID but only exposes directed decline', async () => {
    const id = 'A'.repeat(22);
    let value: any = { invitationId: id, state: 'pending', targeted: true, role: 'viewer', commandEndpointKeys: null,
      expiresAt: 2000, logicalDeviceId: deviceId, deviceName: 'Lamp', deviceType: 'diy', currentShare: null };
    const post = vi.fn(() => of({ status: 200, data: value }));
    const service = new DeviceV2SharingService({ post } as any);
    await expect(service.previewInvitation({ invitationId: id })).resolves.toMatchObject({ targeted: true });
    expect(post).toHaveBeenCalledWith(API.DEVICE_V2.PREVIEW_SHARE, { invitationId: id });
    value.targeted = false;
    await expect(service.previewInvitation({ invitationId: id })).rejects.toThrow();
    value.targeted = true; value.state = 'declined';
    await expect(service.declineInvitation(id)).resolves.toMatchObject({ state: 'declined' });
    expect(post).toHaveBeenCalledWith(API.DEVICE_V2.DECLINE_SHARE, { invitationId: id });
    expect(isGatewayUrl(API.DEVICE_V2.DECLINE_SHARE)).toBe(true);
    value.state = 'accepted'; await expect(service.declineInvitation(id)).rejects.toThrow();
    value = { logicalDeviceId: deviceId, share: grant, replayed: false, realtimeRefreshPending: true };
    await service.acceptInvitation({ invitationId: id });
    expect(post).toHaveBeenLastCalledWith(API.DEVICE_V2.ACCEPT_SHARE, { invitationId: id });
    const count = post.mock.calls.length;
    await expect(service.acceptInvitation({ invitationId: 'bad' })).rejects.toThrow();
    expect(post).toHaveBeenCalledTimes(count);
  });

  it('uses an authenticated read-only preview endpoint and rejects incomplete device metadata', async () => {
    const data: any = { invitationId: 'invite', state: 'pending', role: 'viewer', commandEndpointKeys: null,
      expiresAt: 2000, logicalDeviceId: deviceId, deviceName: 'Lamp', deviceType: 'diy', currentShare: null };
    const post = vi.fn(() => of({ status: 200, data }));
    const service = new DeviceV2SharingService({ post } as any);
    expect(isGatewayUrl(API.DEVICE_V2.PREVIEW_SHARE)).toBe(true);
    await expect(service.previewInvitation('A'.repeat(43))).resolves.toMatchObject({ deviceName: 'Lamp', currentShare: null });
    expect(post).toHaveBeenCalledWith(API.DEVICE_V2.PREVIEW_SHARE, { invitationCode: 'A'.repeat(43) });
    data.deviceName = '';
    await expect(service.previewInvitation('A'.repeat(43))).rejects.toThrow();
  });

  it('retains pending and revoked replay instead of treating every acceptance as a new share', async () => {
    const data = { logicalDeviceId: deviceId, share: { ...grant, state: 'revoked', version: 2, revokedAt: 2000 },
      replayed: true, realtimeRefreshPending: true, presenceRotationRequired: true };
    const post = vi.fn(() => of({ status: 200, data }));
    const service = new DeviceV2SharingService({ post } as any);
    await expect(service.acceptInvitation('A'.repeat(43))).resolves.toEqual(data);
  });

  it('fails closed for missing synchronization state and mismatched mutation device', async () => {
    const data: any = { logicalDeviceId: deviceId, share: grant, replayed: false };
    const patch = vi.fn(() => of({ status: 200, data }));
    const service = new DeviceV2SharingService({ patch } as any);
    await expect(service.updateShare(deviceId, grant.shareId, 'operator')).rejects.toThrow(/同步响应/);
    data.realtimeRefreshPending = false; data.logicalDeviceId = 'wrong-device';
    await expect(service.updateShare(deviceId, grant.shareId, 'operator')).rejects.toThrow(/同步响应/);
  });

  it('accepts a complete empty directory with ordinary response metadata', async () => {
    const get = vi.fn(() => of(new HttpResponse({ body: {
      status: 200, requestId: 'trace', data: { devices: [], timestamp: 1, total: 0, nextCursor: null, hasMore: false },
    } })));
    const service = new DeviceV2SharingService({ get } as any);
    await expect(service.listReceived()).resolves.toEqual([]);
    expect(get).toHaveBeenCalledWith(API.DEVICE_V2.RECEIVED_SHARES, { observe: 'response' });
  });

  it.each([
    { status: 206 }, { envelope: { status: 206 } }, { envelope: { partial: true } },
    { data: { nextCursor: 'next' } }, { data: { hasMore: true } }, { data: { truncated: true } },
    { data: { pagination: { total: 3 } } }, { data: { pageInfo: { hasNextPage: true } } },
    { headers: new HttpHeaders({ 'Content-Range': 'items 0-0/2' }) },
    { headers: new HttpHeaders({ Link: '</more>; rel="next"' }) },
  ])('does not treat a partial directory as an empty receipt ($status, $data)', async partial => {
    const response = new HttpResponse({
      status: 'status' in partial ? partial.status : 200,
      headers: 'headers' in partial ? partial.headers : undefined,
      body: { status: 200, ...('envelope' in partial ? partial.envelope : {}),
        data: { devices: [], ...('data' in partial ? partial.data : {}) } },
    });
    const service = new DeviceV2SharingService({ get: () => of(response) } as any);
    await expect(service.listReceived()).rejects.toThrow(/不完整/);
  });

  it('rejects shared-device presence that does not match the V2 contract', async () => {
    const get = vi.fn(() => of(new HttpResponse({ body: { status: 200, data: { devices: [{
      logicalDeviceId: deviceId,
      tenantId: 'target-tenant',
      name: 'Shared lamp',
      deviceType: 'diy',
      cloudEnabled: true,
      cloudReachable: 'nearby',
      cloudLastSeenAt: null,
      manifestRevision: null,
      manifestFingerprint: null,
      manifestUpdatedAt: null,
      share: grant,
    }] } } })));
    const service = new DeviceV2SharingService({ get } as any);

    await expect(service.listReceived()).rejects.toThrow(/在线状态/);
  });
});
