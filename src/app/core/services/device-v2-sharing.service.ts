import { HttpClient } from '@angular/common/http';
import { Injectable, NgZone } from '@angular/core';
import { AppVisibilityService } from './app-visibility.service';
import { NtfyService } from './ntfy.service';
import { firstValueFrom, map, Observable, Subscription } from 'rxjs';
import { API } from '../../configs/api.config';
import { parseShareInvitationId } from '../device-v2/sharing/invitation-link';

import {
  DeviceV2OwnerShares,
  DeviceV2PresenceMetadata,
  DeviceV2ReceivedDevice,
  DeviceV2ReceivedSharesResponse,
  DeviceV2ShareGrant,
  DeviceV2ShareInvitation,
  DeviceV2ShareMutation,
  DeviceV2SharePreview,
  DeviceV2ShareRole,
  DeviceV2InvitationInbox,
  DeviceV2PendingInvitation,
  GatewayHttpError,
} from '../model/response.model';

interface OwnerSharesResponse {
  status: number;
  data: DeviceV2OwnerShares;
}

interface InvitationResponse {
  status: number;
  data: DeviceV2ShareInvitation;
}

interface ShareMutationResponse {
  status: number;
  data: Omit<DeviceV2ShareMutation, 'presenceRotationRequired'> & { presenceRotationRequired?: boolean };
}

// /shares/received returns a full directory, unlike the invitation inbox.
// Never interpret a partial page as proof that the omitted devices disappeared.
function partialDirectory(value: unknown, count: number): boolean {
  if (!value || typeof value !== 'object') return false;
  const meta = value as Record<string, unknown>;
  return ['partial', 'truncated', 'hasMore', 'hasNextPage'].some(key => meta[key] != null && meta[key] !== false)
    || ['nextCursor', 'previousCursor', 'nextPage'].some(key => meta[key] != null && meta[key] !== '')
    || ['total', 'totalCount'].some(key => meta[key] != null && meta[key] !== count)
    || (meta['complete'] != null && meta['complete'] !== true)
    || (meta['offset'] != null && meta['offset'] !== 0)
    || (meta['totalPages'] != null && meta['totalPages'] !== 1 && meta['totalPages'] !== 0);
}

export type ShareInvitationReference = string | { invitationId: string };

export function leaveShareFailureReason(error: unknown): 'CHANGED' | 'LEAVE_UNAVAILABLE' | 'LEAVE_UNCONFIRMED' {
  if (error instanceof GatewayHttpError) {
    if (error.code === 'DEVICE_V2_SHARE_REPLACED') return 'CHANGED';
    if (error.httpStatus === 404 || error.httpStatus === 405) return 'LEAVE_UNAVAILABLE';
  }
  return 'LEAVE_UNCONFIRMED';
}

export function leaveShareFailure(error: unknown): string {
  switch (leaveShareFailureReason(error)) {
    case 'CHANGED': return '设备共享已变更，请刷新列表后重新确认';
    case 'LEAVE_UNAVAILABLE': return '未找到这份共享或服务暂不支持退出，请刷新列表后核对';
    case 'LEAVE_UNCONFIRMED': return '尚未确认退出结果，请刷新设备列表后核对';
  }
}

// Never infer acceptance from the disappearance of an invitation. It may
// have been declined, cancelled or expired instead.
export function hasNewShareMember(before: DeviceV2OwnerShares | undefined, after: DeviceV2OwnerShares): boolean {
  return !!before && after.shares.some(member => member.state === 'active' &&
    !before.shares.some(old => old.state === 'active' && old.shareId === member.shareId));
}

// A full owner list defines membership, but its grants can lag a confirmed
// permission change. Scope removed versions to one device in the current view.
export function reconcileOwnerShares(
  next: DeviceV2OwnerShares,
  before: DeviceV2OwnerShares | undefined,
  removed: Map<string, number>,
): DeviceV2OwnerShares {
  const previous = new Map(before?.shares.map(grant => [grant.shareId, grant] as const));
  const shares: DeviceV2ShareGrant[] = [];
  for (const grant of next.shares) {
    const old = previous.get(grant.shareId);
    previous.delete(grant.shareId);
    const retired = removed.get(grant.shareId);
    if (retired !== undefined && grant.version <= retired) continue;
    removed.delete(grant.shareId);
    const keepOld = old && (old.version > grant.version ||
      (old.version === grant.version && old.state === 'revoked'));
    shares.push(keepOld ? old : grant);
  }
  for (const { shareId, version } of previous.values()) {
    removed.set(shareId, Math.max(version, removed.get(shareId) ?? 0));
  }
  return shares.length === next.shares.length && shares.every((grant, i) => grant === next.shares[i])
    ? next : { ...next, shares };
}

@Injectable({ providedIn: 'root' })

export class DeviceV2SharingService {
  constructor(
    private readonly http: HttpClient,
    private readonly visibility?: AppVisibilityService,
    private readonly push?: NtfyService,
    private readonly zone?: NgZone,
  ) {}

  // A push ID is only a hint. Only the authenticated owner list may change
  // membership. The caller selects pending invitations for the slower fallback.
  watchOwnerChanges(read: (hint: boolean, current: () => boolean) => Promise<void>): Subscription {
    const watch = new Subscription();
    let active = this.visibility?.active.value ?? true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let generation = 0;
    let hinted = false;
    let reading = false;
    let delay = 5000;
    let nextHintAt = 0;
    const schedule = (ms: number) => {
      clearTimeout(timer);
      if (!active || watch.closed || reading) return;
      const arm = () => setTimeout(check, ms);
      timer = this.zone ? this.zone.runOutsideAngular(arm) : arm();
    };
    const check = async () => {
      const view = generation;
      const current = () => !watch.closed && active && view === generation;
      if (!current()) return;
      reading = true;
      nextHintAt = Date.now() + 2000;
      const hint = hinted;
      hinted = false;
      try {
        await read(hint, current);
        delay = 5000;
      } catch {
        // Keep confirmed members usable and cap retries while offline.
        delay = Math.min(60000, delay * 2);
      } finally {
        reading = false;
        schedule(hinted ? 2000 : delay);
      }
    };
    const wake = () => {
      if (active && !hinted) {
        hinted = true;
        schedule(Math.max(300, Math.min(2000, nextHintAt - Date.now())));
      }
    };
    watch.add(() => clearTimeout(timer));
    watch.add(this.visibility?.active.subscribe(next => {
      if (active === next) return;
      active = next;
      generation++;
      clearTimeout(timer);
      hinted = false;
      if (active) wake();
    }));
    watch.add(this.push?.messageIds$.subscribe(wake));
    watch.add(this.push?.inboxRecovered$.subscribe(current => { if (current()) wake(); }));
    schedule(delay);
    return watch;
  }

  getOwnedSharedDeviceCount(): Observable<number> {
    return this.http.get<{ status: number; data: { ownedSharedDeviceCount: unknown } }>(
      API.DEVICE_V2.SHARE_SUMMARY,
    ).pipe(map(response => {
      const count = this.body(response).data.ownedSharedDeviceCount;
      if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) {
        throw new Error('共享设备计数响应无效');
      }
      return count;
    }));
  }

  async listDevice(logicalDeviceId: string): Promise<DeviceV2OwnerShares> {
    const id = this.deviceId(logicalDeviceId);

    const response = await firstValueFrom(
      this.http.get<OwnerSharesResponse>(API.DEVICE_V2.SHARES(id)),
    );

    return this.ownerShares(this.body(response).data, id);
  }

  async listReceived(): Promise<DeviceV2ReceivedDevice[]> {
    const response = await firstValueFrom(
      this.http.get<DeviceV2ReceivedSharesResponse>(
        API.DEVICE_V2.RECEIVED_SHARES,
        { observe: 'response' },
      ),
    );

    const body = response.body;
    if (response.status !== 200 || body?.status !== 200 || !Array.isArray(body.data?.devices)
      || response.headers.has('Content-Range') || /\brel\s*=\s*"?next\b/i.test(response.headers.get('Link') ?? '')) {
      throw new Error('共享设备响应无效或不完整');
    }
    const devices = body.data.devices;
    for (const source of [body, body.data]) {
      const fields = source as unknown as Record<string, unknown>;
      if ([source, fields['pagination'], fields['pageInfo'], fields['meta']].some(meta => partialDirectory(meta, devices.length))) {
        throw new Error('共享设备目录不完整');
      }
    }

    return devices.map((device) => this.receivedDevice(device));
  }

  async createInvitation(
    logicalDeviceId: string,
    role: DeviceV2ShareRole,
    idempotencyKey: string,
    commandEndpointKeys?: readonly string[],
    recipientAccount?: string,
    canEditConsole?: boolean,
  ): Promise<DeviceV2ShareInvitation> {
    const id = this.deviceId(logicalDeviceId);
    const access = { ...this.access(role, commandEndpointKeys),
      ...(canEditConsole === undefined ? {} : { canEditConsole }) };
    const email = recipientAccount === undefined ? undefined : this.recipientEmail(recipientAccount);

    const response = await firstValueFrom(this.http.post<InvitationResponse>(
      API.DEVICE_V2.SHARE_INVITATIONS(id),
      email === undefined ? access : { ...access, recipientAccount: email },
      { headers: { 'Idempotency-Key': this.text(idempotencyKey, 128) } },
    ));

    const invitation = this.invitation(this.body(response).data, email === undefined);

    if (email === undefined ? (!invitation.invitationCode || invitation.targeted === true)
      : (invitation.targeted !== true || invitation.invitationCode !== undefined)) throw new Error('共享邀请响应无效');

    return invitation;
  }

  recipientEmail(input: string): string {
    const email = typeof input === 'string' ? input.trim().toLowerCase() : '';
    if (new TextEncoder().encode(email).length > 254
      || !/^[^\s@\u0000-\u001f\u007f]+@[^\s@\u0000-\u001f\u007f]+\.[^\s@\u0000-\u001f\u007f]+$/.test(email)) {
      throw new Error('请输入对方注册使用的邮箱');
    }
    return email;
  }

  async getInvitation(logicalDeviceId: string, invitationId: string): Promise<DeviceV2ShareInvitation> {
    const response = await firstValueFrom(this.http.get<InvitationResponse>(
      API.DEVICE_V2.SHARE_INVITATION(this.deviceId(logicalDeviceId), this.invitationId(invitationId)),
    ));

    const invitation = this.invitation(this.body(response).data, true);

    if (invitation.targeted || invitation.state !== 'pending' || invitation.invitationId !== invitationId) {
      throw new Error('邀请链接不可用');
    }

    return invitation;
  }

  async updateInvitation(
    logicalDeviceId: string,
    invitationId: string,
    permissions: { role?: DeviceV2ShareRole; canEditConsole?: boolean },
  ): Promise<DeviceV2ShareInvitation> {
    const response = await firstValueFrom(this.http.patch<InvitationResponse>(
      API.DEVICE_V2.SHARE_INVITATION(this.deviceId(logicalDeviceId), this.invitationId(invitationId)),
      permissions,
    ));

    const invitation = this.invitation(this.body(response).data, true);

    if (invitation.targeted || invitation.state !== 'pending' || invitation.invitationId !== invitationId) {
      throw new Error('邀请链接不可用');
    }

    return invitation;
  }

  async revokeInvitation(
    logicalDeviceId: string,
    invitationId: string,
  ): Promise<DeviceV2ShareInvitation> {
    const response = await firstValueFrom(this.http.delete<InvitationResponse>(
      API.DEVICE_V2.SHARE_INVITATION(
        this.deviceId(logicalDeviceId),
        this.text(invitationId, 64),
      ),
    ));

    const result = this.invitation(this.body(response).data, false);
    if (result.invitationId !== invitationId || result.state === 'pending') {
      throw new Error('未确认邀请撤销结果');
    }
    return result;
  }

  async acceptInvitation(reference: ShareInvitationReference): Promise<DeviceV2ShareMutation> {
    const response = await firstValueFrom(this.http.post<ShareMutationResponse>(
      API.DEVICE_V2.ACCEPT_SHARE,
      this.invitationReference(reference),
    ));

    return this.mutation(this.body(response).data);
  }

  async previewInvitation(reference: ShareInvitationReference): Promise<DeviceV2SharePreview> {
    const response = await firstValueFrom(this.http.post<{ status: number; data: DeviceV2SharePreview }>(
      API.DEVICE_V2.PREVIEW_SHARE,
      this.invitationReference(reference),
    ));

    const value = this.body(response).data;

    if (value.state !== 'pending' && value.state !== 'accepted') throw new Error('共享邀请预览无效');

    if (typeof reference !== 'string' && (value.invitationId !== reference.invitationId || value.targeted !== true)) {
      throw new Error('定向邀请响应无效');
    }

    return {
      ...this.invitation(value, false),
      logicalDeviceId: this.deviceId(value.logicalDeviceId),
      deviceName: this.text(value.deviceName, 256),
      deviceType: this.text(value.deviceType, 64),
      currentShare: value.currentShare === null ? null : this.grant(value.currentShare),
    };
  }

  async declineInvitation(invitationId: string): Promise<DeviceV2ShareInvitation> {
    const reference = this.invitationReference({ invitationId });
    const response = await firstValueFrom(this.http.post<InvitationResponse>(API.DEVICE_V2.DECLINE_SHARE, reference));
    const result = this.invitation(this.body(response).data, false);

    if (result.invitationId !== invitationId || !result.targeted || !['declined', 'expired', 'revoked'].includes(result.state)) {
      throw new Error('拒绝邀请响应无效');
    }

    return result;
  }

  async listPendingInvitations(before?: string): Promise<DeviceV2InvitationInbox> {
    const params: Record<string, string> = { limit: '20' };

    if (before !== undefined) params['before'] = this.invitationId(before);

    const response = await firstValueFrom(this.http.get<{ status: number; data: DeviceV2InvitationInbox }>(
      API.DEVICE_V2.INVITATION_INBOX, { params }));

    const value = this.body(response).data;

    if (!Array.isArray(value.items) || value.items.length > 20) throw new Error('邀请列表响应无效');

    const items: DeviceV2PendingInvitation[] = value.items.map(item => {
      if (item.state !== 'pending' || item.targeted !== true || item.invitationCode !== undefined) throw new Error('定向邀请响应无效');

      return { ...this.invitation(item, false), state: 'pending', targeted: true,
        invitationId: this.invitationId(item.invitationId), logicalDeviceId: this.deviceId(item.logicalDeviceId),
        deviceName: this.text(item.deviceName, 256), deviceType: this.text(item.deviceType, 64) };
    });

    const nextCursor = value.nextCursor === null ? null : this.invitationId(value.nextCursor);

    if (new Set(items.map(item => item.invitationId)).size !== items.length
      || (nextCursor !== null && (nextCursor === before || nextCursor !== items.at(-1)?.invitationId))) {
      throw new Error('邀请分页响应无效');
    }

    return { items, nextCursor };
  }

  private invitationId(value: string): string {
    const id = parseShareInvitationId(value);

    if (!id) throw new Error('邀请标识无效');

    return id;
  }

  private invitationReference(reference: ShareInvitationReference): { invitationCode: string } | { invitationId: string } {
    return typeof reference === 'string' ? { invitationCode: this.invitationCode(reference) }
      : { invitationId: this.invitationId(reference?.invitationId) };
  }

  async updateShare(
    logicalDeviceId: string,
    shareId: string,
    role: DeviceV2ShareRole,
    commandEndpointKeys?: readonly string[],
    canEditConsole?: boolean,
    expectedVersion?: number,
  ): Promise<DeviceV2ShareMutation> {
    const id = this.deviceId(logicalDeviceId);
    if (expectedVersion !== undefined && (!Number.isSafeInteger(expectedVersion) || expectedVersion < 1)) {
      throw new Error('共享权限版本无效');
    }

    const response = await firstValueFrom(this.http.patch<ShareMutationResponse>(
      API.DEVICE_V2.SHARE(id, this.text(shareId, 64)),
      { ...this.access(role, commandEndpointKeys),
        ...(canEditConsole === undefined ? {} : { canEditConsole }),
        ...(expectedVersion === undefined ? {} : { expectedVersion }) },
    ));

    return this.mutation(this.body(response).data, id);
  }

  async revokeShare(
    logicalDeviceId: string,
    shareId: string,
  ): Promise<DeviceV2ShareMutation> {
    const id = this.deviceId(logicalDeviceId);

    const response = await firstValueFrom(this.http.delete<ShareMutationResponse>(
      API.DEVICE_V2.SHARE(id, this.text(shareId, 64)),
    ));

    return this.mutation(this.body(response).data, id);
  }

  async leaveShare(logicalDeviceId: string, shareId: string): Promise<DeviceV2ShareMutation> {
    const id = this.deviceId(logicalDeviceId);
    const grant = this.text(shareId, 64);
    // A dot segment can collapse this URL to the legacy device-only DELETE.
    for (const segment of [id, grant]) {
      if (segment === '.' || segment === '..' || /[\/\\\u0000-\u001f\u007f]/.test(segment)) {
        throw new Error('共享参数无效');
      }
    }

    // Never retry on a gateway that only supports leaving by device ID.
    const response = await firstValueFrom(this.http.delete<ShareMutationResponse>(
      API.DEVICE_V2.RECEIVED_SHARE(id, grant),
    ));
    const result = this.mutation(this.body(response).data, id);
    if (result.share.state !== 'revoked' || result.share.shareId !== grant) {
      throw new Error('退出共享未确认');
    }
    return result;
  }

  private mutation(value: ShareMutationResponse['data'], expectedId?: string): DeviceV2ShareMutation {
    if (!value || typeof value.replayed !== 'boolean'
      || typeof value.realtimeRefreshPending !== 'boolean'
      || (value.presenceRotationRequired !== undefined && typeof value.presenceRotationRequired !== 'boolean')
      || (expectedId !== undefined && value.logicalDeviceId !== expectedId)) {
      throw new Error('共享权限同步响应无效');
    }

    return {
      logicalDeviceId: this.deviceId(value.logicalDeviceId),
      share: this.grant(value.share),
      replayed: value.replayed,
      realtimeRefreshPending: value.realtimeRefreshPending,
      presenceRotationRequired: value.presenceRotationRequired === true,
    };
  }

  private ownerShares(value: DeviceV2OwnerShares, id: string): DeviceV2OwnerShares {
    if (!value || value.logicalDeviceId !== id
      || ('supportsGrantVersionCheck' in value && value.supportsGrantVersionCheck !== true)
      || ('canGrantConsoleEdit' in value && typeof value.canGrantConsoleEdit !== 'boolean')
      || !Array.isArray(value.shares) || !Array.isArray(value.invitations)) {
      throw new Error('设备共享响应无效');
    }

    return {
      logicalDeviceId: id,
      ...(value.supportsGrantVersionCheck ? { supportsGrantVersionCheck: true as const } : {}),
      ...(value.canGrantConsoleEdit === undefined ? {} : { canGrantConsoleEdit: value.canGrantConsoleEdit }),
      shares: value.shares.map((share) => this.grant(share)),
      invitations: value.invitations.map((item) => this.invitation(item, false)),
    };
  }

  private receivedDevice(value: DeviceV2ReceivedDevice): DeviceV2ReceivedDevice {
    if (!value || !value.tenantId || !value.name || !value.deviceType
      || typeof value.cloudEnabled !== 'boolean') {
      throw new Error('共享设备响应无效');
    }

    return {
      logicalDeviceId: this.deviceId(value.logicalDeviceId),
      tenantId: this.text(value.tenantId, 128),
      name: this.text(value.name, 256),
      deviceType: this.text(value.deviceType, 64),
      cloudEnabled: value.cloudEnabled,
      share: this.grant(value.share),
      ...this.presence(value),
    };
  }

  private presence(value: DeviceV2PresenceMetadata): DeviceV2PresenceMetadata {
    const integerOrNull = (input: unknown) => input === null
      || typeof input === 'number' && Number.isSafeInteger(input) && input >= 0;

    const fingerprintOrNull = value.manifestFingerprint === null
      || typeof value.manifestFingerprint === 'string'
        && /^[0-9a-f]{64}$/.test(value.manifestFingerprint);

    if ((value.cloudReachable !== null && typeof value.cloudReachable !== 'boolean')
      || !integerOrNull(value.cloudLastSeenAt)
      || !integerOrNull(value.manifestRevision)
      || !fingerprintOrNull
      || !integerOrNull(value.manifestUpdatedAt)) {
      throw new Error('共享设备在线状态响应无效');
    }

    return {
      cloudReachable: value.cloudReachable,
      cloudLastSeenAt: value.cloudLastSeenAt,
      manifestRevision: value.manifestRevision,
      manifestFingerprint: value.manifestFingerprint,
      manifestUpdatedAt: value.manifestUpdatedAt,
    };
  }

  private grant(value: DeviceV2ShareGrant): DeviceV2ShareGrant {
    if (!value || !Number.isSafeInteger(value.version) || value.version < 1
      || !Number.isSafeInteger(value.createdAt)
      || !Number.isSafeInteger(value.updatedAt)
      || (value.state !== 'active' && value.state !== 'revoked')) {
      throw new Error('共享权限响应无效');
    }

    const role = this.role(value.role);

    const keys = role === 'operator'
      ? this.endpointKeys(value.commandEndpointKeys)
      : null;

    return {
      ...value,
      shareId: this.text(value.shareId, 64),
      role,
      commandEndpointKeys: keys,
      memberRef: value.memberRef
        ? this.text(value.memberRef, 64)
        : undefined,
    };
  }

  private invitation(
    value: DeviceV2ShareInvitation,
    requireCode: boolean,
  ): DeviceV2ShareInvitation {
    if (!value || !Number.isSafeInteger(value.expiresAt)
      || !['pending', 'accepted', 'revoked', 'expired', 'declined'].includes(value.state)
      || (value.targeted !== undefined && typeof value.targeted !== 'boolean')) {
      throw new Error('共享邀请响应无效');
    }

    const role = this.role(value.role);
    const code = value.invitationCode;

    if (requireCode && !code) throw new Error('共享邀请码响应无效');

    return {
      ...value,
      invitationId: this.text(value.invitationId, 64),
      invitationCode: code ? this.invitationCode(code) : undefined,
      role,
      commandEndpointKeys: role === 'operator'
        ? this.endpointKeys(value.commandEndpointKeys)
        : null,
    };
  }

  private access(
    role: DeviceV2ShareRole,
    commandEndpointKeys?: readonly string[],
  ): { role: DeviceV2ShareRole; commandEndpointKeys?: string[] } {
    const normalizedRole = this.role(role);

    if (normalizedRole === 'viewer') return { role: normalizedRole };

    const keys = this.endpointKeys(commandEndpointKeys ?? null);

    return keys === null
      ? { role: normalizedRole }
      : { role: normalizedRole, commandEndpointKeys: keys };
  }

  private endpointKeys(value: readonly string[] | null): string[] | null {
    if (value === null) return null;

    if (!Array.isArray(value) || value.length > 64) {
      throw new Error('共享端点范围无效');
    }

    const keys = value.map((key) => this.text(key, 64)).sort();

    if (new Set(keys).size !== keys.length) throw new Error('共享端点范围无效');

    return keys;
  }

  private role(value: string): DeviceV2ShareRole {
    if (value !== 'viewer' && value !== 'operator') {
      throw new Error('共享角色无效');
    }

    return value;
  }

  private invitationCode(value: string): string {
    const code = value.trim();

    if (!/^[A-Za-z0-9_-]{43}$/.test(code)) throw new Error('共享邀请码无效');

    return code;
  }

  private deviceId(value: string): string {
    const id = this.text(value, 128);

    if (id.includes('/')) throw new Error('Device V2 标识无效');

    return id;
  }

  private text(value: string, maximum: number): string {
    if (typeof value !== 'string' || !value || value !== value.trim()
      || value.includes('\0') || new TextEncoder().encode(value).length > maximum) {
      throw new Error('共享参数无效');
    }

    return value;
  }

  private body<T extends { status: number; data: unknown }>(value: T): T {
    if (!value?.data || !Number.isSafeInteger(value.status)
      || value.status < 200 || value.status >= 300) {
      throw new Error('共享服务响应无效');
    }

    return value;
  }
}
