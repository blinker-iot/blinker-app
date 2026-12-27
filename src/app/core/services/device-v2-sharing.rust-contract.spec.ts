import { HttpClient, HttpErrorResponse, HttpResponse } from '@angular/common/http';
import { of, Subject, throwError } from 'rxjs';
import { API } from '../../configs/api.config';
import { parseMessageAction } from '../../sections/message/message.model';
import { GatewayHttpError } from '../model/response.model';
import type { DataService } from './data.service';
import { DeviceV2ShareInvitationService, openDirectedInvitation } from './device-v2-share-invitation.service';
import { DeviceV2SharingService, leaveShareFailureReason } from './device-v2-sharing.service';

// Rust src/bin/gateway, test image tag d76c570a vs source 6602bc24.
// sharing.rs: new creation = 201, replay = 200. invitations.rs: preview
// returns 410 for revoked/expired/declined, decline can return that row with 200.
// members.rs: grant edits carry expectedVersion, a leave targets one shareId.
// messages.rs and enrollment/cloud/share_inbox.rs: detail action uses invitationId.
// All fixtures are synthetic and exercise the App services without starting a gateway.
const device = 'lamp-one';
const invitationId = 'A'.repeat(22);
const code = 'A'.repeat(43);
const invite = {
  invitationId, role: 'operator', commandEndpointKeys: ['power'], canEditConsole: false,
  targeted: false, replayed: false, state: 'pending', expiresAt: 4_100_000_000_000,
};
const item = {
  ...invite, targeted: true, logicalDeviceId: device, deviceName: '灯', deviceType: 'diy',
};
const grant = {
  shareId: 'grant-one', role: 'viewer', commandEndpointKeys: null, canEditConsole: false,
  version: 2, state: 'active', createdAt: 1000, updatedAt: 2000, revokedAt: null,
};

function setup() {
  const http = { post: vi.fn(), get: vi.fn(), patch: vi.fn(), delete: vi.fn() };
  const api = new DeviceV2SharingService(http as unknown as HttpClient);
  const reader = { auth: { uuid: 'reader' }, sessionEpoch: 1, isAuthCommitted: true,
    authDataChanged: new Subject<void>(), authCommitCompleted: new Subject<number>() };
  const flow = new DeviceV2ShareInvitationService(reader as unknown as DataService, api);
  return { http, api, flow };
}

const ok = (data: unknown, status = 200) => of({ status, data });
const failure = (status: number, errorCode: string) => throwError(() => new HttpErrorResponse({
  status, error: { status, errorCode, errorMessage: 'fixture', data: null },
}));
const normalized = (httpStatus: number, code: string) =>
  throwError(() => new GatewayHttpError({ httpStatus, code, message: 'fixture' }));

describe('Rust Device V2 sharing wire contract', () => {
  it('creates a directed invitation once and resolves its 200 replay without a link or address', async () => {
    const { http, api } = setup();
    const directed = { ...invite, targeted: true };
    http.post.mockReturnValueOnce(ok(directed, 201)).mockReturnValueOnce(ok({ ...directed, replayed: true }));
    const send = () => api.createInvitation(device, 'operator', 'same-key', ['power'], ' Reader@Example.invalid ', false);
    await expect(api.createInvitation(device, 'viewer', 'phone', undefined, '00000000000')).rejects.toThrow();
    expect(http.post).not.toHaveBeenCalled();
    const first = await send();
    const second = await send();
    expect(first.invitationId).toBe(second.invitationId);
    expect(first.replayed).toBe(false);
    expect(second.replayed).toBe(true);
    for (const result of [first, second]) {
      expect(result.targeted).toBe(true);
      expect(result.invitationCode).toBeUndefined();
      expect(result).not.toHaveProperty('recipientAccount');
    }
    expect(http.post.mock.calls).toEqual([1, 2].map(() => [
      API.BASE_URL + '/api/v2/devices/lamp-one/share-invitations',
      { role: 'operator', commandEndpointKeys: ['power'], canEditConsole: false, recipientAccount: 'reader@example.invalid' },
      { headers: { 'Idempotency-Key': 'same-key' } },
    ]));
  });

  it('correlates the detail action with the inbox ID, never an alias or the message ID', async () => {
    const { http, api, flow } = setup();
    const other = { ...item, logicalDeviceId: 'lamp-two', invitationId: 'B'.repeat(21) + 'Q' };
    http.get.mockReturnValueOnce(ok({ items: [other, item], nextCursor: null }));
    const inbox = await api.listPendingInvitations();
    expect(inbox.items.map(row => row.deviceName)).toEqual(['灯', '灯']);
    const action = parseMessageAction({ type: 'share_invitation', invitationId: inbox.items[1].invitationId });
    expect(action).toEqual({ type: 'share_invitation', invitationId });
    expect(parseMessageAction(null)).toBeNull();
    expect(parseMessageAction({ ...action, invitationCode: code })).toBeNull();
    await expect(openDirectedInvitation(flow, action!.invitationId, async () => true)).resolves.toBe('opened');
    expect(http.post).not.toHaveBeenCalled();
    http.post.mockReturnValueOnce(ok({ ...item, currentShare: null }));
    await flow.refresh();
    expect(http.post).toHaveBeenCalledExactlyOnceWith(API.BASE_URL + '/api/v2/share-invitations:preview', { invitationId });
    expect(flow.state().preview).toMatchObject({ logicalDeviceId: device, targeted: true, currentShare: null });
    expect(flow.code).toBeNull();
  });

  it('rejects a notification preview that points to another invitation with the same name', async () => {
    const { http, flow } = setup();
    await openDirectedInvitation(flow, invitationId, async () => true);
    http.post.mockReturnValueOnce(ok({ ...item, invitationId: 'B'.repeat(21) + 'Q', currentShare: null }));
    await flow.refresh();
    await flow.accept();
    expect(flow.state().phase).toBe('error');
    expect(flow.state().preview).toBeUndefined();
    expect(http.post).toHaveBeenCalledExactlyOnceWith(API.DEVICE_V2.PREVIEW_SHARE, { invitationId });
  });

  // checked() returns 410 for revoked, declined and expired links alike.
  // A consumed link is 409 only for a different recipient.
  it.each([
    [404, 'DEVICE_V2_SHARE_INVITATION_NOT_FOUND', '未找到'],
    [409, 'DEVICE_V2_SHARE_INVITATION_CONSUMED', '其他账号'],
    [409, 'DEVICE_V2_SHARE_OWNER_CANNOT_ACCEPT', '自己的设备'],
    [410, 'DEVICE_V2_SHARE_INVITATION_EXPIRED', '已过期或已取消'],
  ] as [number, string, string][])('maps HTTP %i %s without issuing an acceptance', async (status, reason, text) => {
    const { http, flow } = setup();
    http.post.mockReturnValueOnce(failure(status, reason));
    flow.preparePastedInvitation(code);
    await flow.refresh();
    await flow.accept();
    expect(flow.state()).toMatchObject({ phase: 'error', message: expect.stringContaining(text) });
    expect(http.post).toHaveBeenCalledExactlyOnceWith(API.DEVICE_V2.PREVIEW_SHARE, { invitationCode: code });
  });

  it('handles a 410 between a successful link preview and acceptance', async () => {
    const { http, flow } = setup();
    flow.preparePastedInvitation(code);
    http.post.mockReturnValueOnce(ok({ ...item, targeted: false, currentShare: null }))
      .mockReturnValueOnce(normalized(410, 'DEVICE_V2_SHARE_INVITATION_EXPIRED'));
    await flow.refresh();
    await flow.accept();
    expect(flow.state()).toMatchObject({ phase: 'error', message: expect.stringContaining('已过期或已取消') });
    expect(flow.state().result).toBeUndefined();
    expect(http.post.mock.calls).toEqual([
      [API.DEVICE_V2.PREVIEW_SHARE, { invitationCode: code }], [API.DEVICE_V2.ACCEPT_SHARE, { invitationCode: code }],
    ]);
  });

  it.each(['declined', 'expired', 'revoked', 'accepted'])('handles a directed decline raced by %s', async state => {
    const { http, flow } = setup();
    flow.prepareDirectedInvitation(invitationId);
    http.post.mockReturnValueOnce(ok({ ...item, currentShare: null }))
      .mockReturnValueOnce(state === 'accepted'
        ? normalized(409, 'DEVICE_V2_SHARE_INVITATION_CONSUMED')
        : ok({ ...invite, targeted: true, state, replayed: true }));
    await flow.refresh();
    await flow.decline();
    expect(http.post.mock.calls).toEqual([
      [API.DEVICE_V2.PREVIEW_SHARE, { invitationId }], [API.DEVICE_V2.DECLINE_SHARE, { invitationId }],
    ]);
    if (state === 'accepted') expect(flow.state()).toEqual({ phase: 'consumed' });
    else expect(flow.state()).toMatchObject({
      phase: 'declined', message: expect.stringContaining(state === 'declined' ? '已拒绝' : '已失效'),
    });
    expect(flow.hasPending).toBe(false);
    expect(flow.state().result).toBeUndefined();
  });

  it('requires the explicit nullable currentShare field before enabling a decision', async () => {
    const { http, flow } = setup();
    flow.prepareDirectedInvitation(invitationId);
    http.post.mockReturnValueOnce(ok(item));
    await flow.refresh();
    await flow.accept();
    expect(flow.state().phase).toBe('error');
    expect(http.post).toHaveBeenCalledExactlyOnceWith(API.DEVICE_V2.PREVIEW_SHARE, { invitationId });
  });

  // Retry a lost decision by previewing it again. Rust returns the *current*
  // grant, which can now be downgraded or revoked, not the original offer.
  it.each(['active', 'revoked', 'missing'])('keeps the current %s grant after a lost accept response', async state => {
    const { http, flow } = setup();
    const currentShare = state === 'missing' ? null : { ...grant, state, revokedAt: state === 'revoked' ? 3000 : null };
    const preview = { ...item, targeted: false, currentShare: null };
    http.post.mockReturnValueOnce(ok(preview))
      .mockReturnValueOnce(normalized(0, 'GATEWAY_TIMEOUT'))
      .mockReturnValueOnce(ok({ ...preview, state: 'accepted', currentShare }));
    flow.preparePastedInvitation(code);
    await flow.refresh();
    await flow.accept();
    expect(flow.state().phase).toBe('error');
    await flow.refresh();
    await flow.accept();
    expect(flow.state()).toMatchObject({ phase: 'preview', preview: { state: 'accepted', currentShare } });
    expect(flow.state().result).toBeUndefined();
    expect(http.post.mock.calls.map(([url]) => url)).toEqual([
      API.DEVICE_V2.PREVIEW_SHARE, API.DEVICE_V2.ACCEPT_SHARE, API.DEVICE_V2.PREVIEW_SHARE,
    ]);
  });

  it('does not promote an existing viewer on first acceptance of a control invitation', async () => {
    const { http, flow } = setup();
    http.post.mockReturnValueOnce(ok({ ...item, currentShare: grant }))
      .mockReturnValueOnce(ok({ logicalDeviceId: device, share: grant, replayed: false, realtimeRefreshPending: true }));
    flow.prepareDirectedInvitation(invitationId);
    await flow.refresh();
    await flow.accept();
    expect(flow.state().result).toEqual({ logicalDeviceId: device, share: grant, replayed: false,
      realtimeRefreshPending: true, presenceRotationRequired: false });
    expect(http.patch).not.toHaveBeenCalled();
  });

  // Missing endpoints on an operator PATCH preserve the current allowlist.
  // Explicit null has a different meaning on the gateway (all endpoints).
  it('carries grant versions across promotion, an edit-only change and demotion', async () => {
    const { http, api } = setup();
    const operator = { ...grant, role: 'operator', commandEndpointKeys: ['power'], version: 3 };
    const edit = { ...operator, canEditConsole: true, version: 4 };
    const restricted = { ...edit, version: 5, commandEndpointKeys: [] };
    const viewer = { ...grant, version: 6 };
    for (const share of [operator, edit, restricted, viewer]) {
      http.patch.mockReturnValueOnce(ok({ logicalDeviceId: device, share, replayed: false,
        realtimeRefreshPending: false, presenceRotationRequired: false }));
    }
    const first = await api.updateShare(device, grant.shareId, 'operator', ['power'], false, grant.version);
    expect(first.share).toEqual(operator);
    const second = await api.updateShare(device, grant.shareId, 'operator', undefined, true, first.share.version);
    expect(second.share).toEqual(edit);
    const third = await api.updateShare(device, grant.shareId, 'operator', [], true, second.share.version);
    expect(third.share).toEqual(restricted);
    const last = await api.updateShare(device, grant.shareId, 'viewer', undefined, false, third.share.version);
    expect(last.share).toEqual(viewer);
    const url = API.DEVICE_V2.SHARE(device, grant.shareId);
    expect(http.patch.mock.calls).toStrictEqual([
      [url, { role: 'operator', commandEndpointKeys: ['power'], canEditConsole: false, expectedVersion: 2 }],
      [url, { role: 'operator', canEditConsole: true, expectedVersion: 3 }],
      [url, { role: 'operator', commandEndpointKeys: [], canEditConsole: true, expectedVersion: 4 }],
      [url, { role: 'viewer', canEditConsole: false, expectedVersion: 5 }],
    ]);
  });

  it('does not turn a stale version into an unguarded permission write', async () => {
    const { http, api } = setup();
    http.patch.mockReturnValueOnce(normalized(409, 'DEVICE_V2_SHARE_VERSION_CONFLICT'));
    await expect(api.updateShare(device, grant.shareId, 'viewer', undefined, false, grant.version))
      .rejects.toMatchObject({ httpStatus: 409, code: 'DEVICE_V2_SHARE_VERSION_CONFLICT' });
    expect(http.patch).toHaveBeenCalledExactlyOnceWith(API.DEVICE_V2.SHARE(device, grant.shareId),
      { role: 'viewer', canEditConsole: false, expectedVersion: grant.version });
  });

  it('never retries a replaced grant as a device-only leave', async () => {
    const { http, api } = setup();
    http.delete.mockReturnValueOnce(normalized(409, 'DEVICE_V2_SHARE_REPLACED'));
    const result = await api.leaveShare(device, grant.shareId).catch(leaveShareFailureReason);
    expect(result).toBe('CHANGED');
    expect(http.delete).toHaveBeenCalledExactlyOnceWith(API.DEVICE_V2.RECEIVED_SHARE(device, grant.shareId));
  });

  // The older test image sends explicit null timestamps. The later gateway
  // can send an observed time. Missing keys do not prove a full snapshot.
  it('preserves same-name devices by ID across nullable and observed presence', async () => {
    const { http, api } = setup();
    const base = { name: '灯', tenantId: 'tenant', deviceType: 'diy', cloudEnabled: true,
      logicalDeviceId: device, share: grant, cloudReachable: true,
      manifestRevision: null, manifestFingerprint: null, manifestUpdatedAt: null };
    const directory = (devices: unknown[]) => of(new HttpResponse({ body: { status: 200, data: { devices } } }));
    http.get.mockReturnValueOnce(directory([
      { ...base, cloudLastSeenAt: null },
      { ...base, logicalDeviceId: 'lamp-two', share: { ...grant, shareId: 'grant-two' }, cloudLastSeenAt: 12000 },
    ])).mockReturnValueOnce(directory([base]))
      .mockReturnValueOnce(directory([
        { ...base, cloudLastSeenAt: null },
        { ...base, name: '灯二', share: { ...grant, shareId: 'grant-two' }, cloudLastSeenAt: 12000 },
      ]));
    const rows = await api.listReceived();
    expect(rows.map(row => [row.name, row.logicalDeviceId, row.share.shareId, row.cloudLastSeenAt])).toEqual([
      ['灯', device, 'grant-one', null], ['灯', 'lamp-two', 'grant-two', 12000],
    ]);
    await expect(api.listReceived()).rejects.toThrow('共享设备在线状态响应无效');
    await expect(api.listReceived()).rejects.toThrow('共享设备重复');
  });

  it('does not infer edit rights or identity from a legacy member reference', async () => {
    const { http, api } = setup();
    const member = { shareId: grant.shareId, memberRef: 'X'.repeat(16), role: 'viewer', state: 'active',
      version: 2, createdAt: 1000, updatedAt: 2000, commandEndpointKeys: null };
    http.get.mockReturnValueOnce(ok({ logicalDeviceId: device, shares: [member], invitations: [] }));
    const result = await api.listDevice(device);
    expect(result).toEqual({ logicalDeviceId: device, shares: [{ ...member, revokedAt: null }], invitations: [] });
    expect(result.shares[0].canEditConsole).toBeUndefined();
    expect(result.supportsGrantVersionCheck).toBeUndefined();
  });

  // 6602bc24 adds a 409 on creation and first acceptance involving a
  // self-hosted account. A preview may still have succeeded.
  it('surfaces the new tenant restriction to the owner page without a retry', async () => {
    const { http, api } = setup();
    http.post.mockReturnValueOnce(normalized(409, 'UNSUPPORTED_TENANT_RELATIONS'));
    await expect(api.createInvitation(device, 'viewer', 'key-one'))
      .rejects.toMatchObject({ httpStatus: 409, code: 'UNSUPPORTED_TENANT_RELATIONS' });
    expect(http.post).toHaveBeenCalledTimes(1);
  });

  it('keeps an unsupported tenant decision distinct from a delivered grant', async () => {
    const { http, flow } = setup();
    http.post.mockReturnValueOnce(ok({ ...item, targeted: false, currentShare: null }))
      .mockReturnValueOnce(normalized(409, 'UNSUPPORTED_TENANT_RELATIONS'));
    flow.preparePastedInvitation(code);
    await flow.refresh();
    await flow.accept();
    expect(flow.state().phase).toBe('error');
    expect(flow.state().result).toBeUndefined();
    expect(http.post.mock.calls.map(([url]) => url)).toEqual([API.DEVICE_V2.PREVIEW_SHARE, API.DEVICE_V2.ACCEPT_SHARE]);
  });
});
