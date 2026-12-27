import { HttpClient } from '@angular/common/http';
import { Injectable, NgZone } from '@angular/core';
import { AppVisibilityService } from './app-visibility.service';
import { NtfyService } from './ntfy.service';
import { firstValueFrom, map, Observable, Subject, Subscription } from 'rxjs';
import { API } from '../../configs/api.config';
import type { DataService } from './data.service';
import {
  receivedDirectory, shareDeviceId, shareEndpointKeys, shareGrant, shareRole, shareText,
} from '../device-v2/sharing/received-directory';
import { parseShareInvitationId } from '../device-v2/sharing/invitation-link';

import {
  DeviceV2OwnerShares,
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

// Reuse the existing 5 s foreground timer for the first 20 s after a grant
// changes. The gateway keeps createdAt when re-granting, so use updatedAt.
// This is only a scheduling hint. Never infer access from the client clock.
export function recentlyChangedGrant(grant: DeviceV2ShareGrant | undefined, now: number): boolean {
  if (grant?.state !== 'active' || !Number.isSafeInteger(grant.updatedAt)) return false;
  const age = now - grant.updatedAt;
  return age >= 0 && age <= 20_000;
}

// A failed poll can span the local invitation deadline. The recipient may
// already have accepted, so keep two more chances on the watcher's existing
// backoff. Expiry by itself never starts reads and cannot establish a grant.
export class OwnerPollRetries {
  private readonly checks = new Map<string, { remaining: number; current: () => boolean }>();

  due(id: string): boolean {
    const check = this.checks.get(id);
    if (check?.current()) return check.remaining > 0;
    this.checks.delete(id);
    return false;
  }

  failed(id: string, wasPending: boolean, current: () => boolean): void {
    const remaining = wasPending ? 2 : (this.checks.get(id)?.remaining ?? 0) - 1;
    // A zero balance never polls. Retain only the failed invitation's
    // snapshot so a later network recovery can check its actual outcome.
    if (remaining >= 0) this.checks.set(id, { remaining, current });
    else this.checks.delete(id);
  }

  resumeOnReconnect(): string | undefined {
    let first: string | undefined;
    for (const [id, check] of this.checks) {
      if (!check.current()) { this.checks.delete(id); continue; }
      if (check.remaining === 0) check.remaining = 1;
      first ??= id;
    }
    return first;
  }

  clear(id?: string): void {
    if (id === undefined) this.checks.clear();
    else this.checks.delete(id);
  }
}

// Both owner screens use the same account inventory. Leaving either screen
// must not make an older member response valid again. Keep only IDs/versions
// in memory, scoped to this instance, gateway, signed-in user and session.
const ownerHistory = new WeakMap<DataService, {
  authority: string; account: string; epoch: number;
  devices: Map<string, Map<string, number>>;
  invitations: Map<string, { closed: Set<string>; changed: Subject<string> }>;
}>();

function ownerSession(data: DataService) {
  const authority = API.BASE_URL, account = data.auth?.uuid ?? '', epoch = data.sessionEpoch;
  let state = ownerHistory.get(data);
  if (!state || state.epoch !== epoch || state.account !== account || state.authority !== authority) {
    state = { authority, account, epoch, devices: new Map(), invitations: new Map() };
    ownerHistory.set(data, state);
  }
  return state;
}

export function ownerGrantRemovals(data: DataService): Map<string, Map<string, number>> {
  return ownerSession(data).devices;
}

// Remember confirmed terminal IDs, never link codes or recipient addresses.
// Another instance of the detail page may already be displaying the link.
export function ownerInvitationHistory(data: DataService, deviceId: string) {
  const devices = ownerSession(data).invitations;
  let history = devices.get(deviceId);
  if (!history) {
    history = { closed: new Set<string>(), changed: new Subject<string>() };
    devices.set(deviceId, history);
  }
  return history;
}

// A full owner list defines membership, but its grants can lag a confirmed
// permission change. A new grant ID starts a separate version sequence.
export function reconcileOwnerShares(
  next: DeviceV2OwnerShares,
  before: DeviceV2OwnerShares | undefined,
  removed: Map<string, number>,
  closedInvitations: Set<string>,
): DeviceV2OwnerShares {
  const previous = new Map(before?.shares.map(grant => [grant.shareId, grant] as const));
  const shares: DeviceV2ShareGrant[] = [];
  let stale = false;
  for (const grant of next.shares) {
    const old = previous.get(grant.shareId);
    previous.delete(grant.shareId);
    const retired = removed.get(grant.shareId);
    if (retired !== undefined && grant.version <= retired) {
      if (grant.state === 'active') stale = true;
      continue;
    }
    removed.delete(grant.shareId);
    const keepOld = old && (old.version > grant.version ||
      (old.version === grant.version && old.state === 'revoked'));
    if (keepOld && grant.state === 'active') stale = true;
    shares.push(keepOld ? old : grant);
  }
  for (const grant of previous.values()) {
    // An older active grant proves this list can predate its replacement.
    // Do not permanently retire a newer member on that omission alone.
    if (stale && grant.state === 'active') shares.push(grant);
    else removed.set(grant.shareId, Math.max(grant.version, removed.get(grant.shareId) ?? 0));
  }
  for (const item of next.invitations ?? []) {
    if (item.state !== 'pending') closedInvitations.add(item.invitationId);
  }
  const invitations = closedInvitations.size && next.invitations
    ? next.invitations.filter(item => !closedInvitations.has(item.invitationId)) : next.invitations;
  return shares.length === next.shares.length && shares.every((grant, i) => grant === next.shares[i])
    && invitations?.length === next.invitations?.length ? next : { ...next, shares, invitations };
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
  watchOwnerChanges(
    read: (hint: boolean, current: () => boolean, reconnected?: boolean) => Promise<void>,
    needsRecovery?: () => boolean,
  ): Subscription {
    const watch = new Subscription();
    let active = this.visibility?.active.value ?? true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let generation = 0;
    let hinted = false;
    let reconnected = false;
    let failedSinceReconnect = false;
    let ordinaryAt = 0;
    let reading = false;
    let delay = 5000;
    let nextHintAt = 0;
    const schedule = (ms: number, recoveryOnly = false) => {
      clearTimeout(timer);
      if (!active || watch.closed || reading) return;
      if (!recoveryOnly) ordinaryAt = Date.now() + ms;
      const arm = () => setTimeout(check, ms);
      timer = this.zone ? this.zone.runOutsideAngular(arm) : arm();
    };
    const check = async () => {
      const view = generation;
      const current = () => !watch.closed && active && view === generation;
      if (!current()) return;
      reading = true;
      nextHintAt = Date.now() + 2000;
      const hint = hinted, online = reconnected && !hint;
      // An expedited targeted read must not move the last pre-expiry poll
      // of a different device. Keep both reads serial on this one timer.
      const restoreAt = online ? ordinaryAt : 0;
      if (online) failedSinceReconnect = false;
      hinted = reconnected = false;
      try {
        await read(hint, current, online);
        delay = 5000;
      } catch {
        // Keep confirmed members usable and cap retries while offline.
        if (current()) failedSinceReconnect = true;
        delay = Math.min(60000, delay * 2);
      } finally {
        reading = false;
        if (hinted) schedule(2000);
        else if (reconnected) {
          // Online arrived during a pending read; its trailing check does
          // not itself count as the next regular tick.
          ordinaryAt = restoreAt || Date.now() + delay;
          schedule(2000, true);
        } else {
          const remaining = restoreAt ? Math.max(0, restoreAt - Date.now()) : delay;
          schedule(Math.min(remaining, delay));
        }
      }
    };
    const wake = () => {
      if (active && !hinted) {
        hinted = true;
        schedule(Math.max(300, Math.min(2000, nextHintAt - Date.now())));
      }
    };
    // An online event carries no share information. Coalesce it with the
    // existing timer, but never turn it into a full inventory/push sweep.
    if (typeof window !== 'undefined') {
      const online = () => {
        // Recipient reads handle their own errors and retry budget. Let that
        // view opt into this same coalesced timer after its last retry fails.
        if (!active || reconnected || hinted || (!failedSinceReconnect && !reading && !needsRecovery?.())) return;
        reconnected = true;
        if (reading) return;
        const now = Date.now();
        schedule(Math.min(Math.max(0, ordinaryAt - now), Math.max(300, nextHintAt - now)), true);
      };
      window.addEventListener('online', online);
      watch.add(() => window.removeEventListener('online', online));
    }
    watch.add(() => clearTimeout(timer));
    watch.add(this.visibility?.active.subscribe(next => {
      if (active === next) return;
      active = next;
      generation++;
      clearTimeout(timer);
      failedSinceReconnect = false;
      hinted = reconnected = false;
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
    const id = shareDeviceId(logicalDeviceId);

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

    return receivedDirectory(response);
  }

  async createInvitation(
    logicalDeviceId: string,
    role: DeviceV2ShareRole,
    idempotencyKey: string,
    commandEndpointKeys?: readonly string[],
    recipientAccount?: string,
    canEditConsole?: boolean,
  ): Promise<DeviceV2ShareInvitation> {
    const id = shareDeviceId(logicalDeviceId);
    const access = { ...this.access(role, commandEndpointKeys),
      ...(canEditConsole === undefined ? {} : { canEditConsole }) };
    const email = recipientAccount === undefined ? undefined : this.recipientEmail(recipientAccount);

    const response = await firstValueFrom(this.http.post<InvitationResponse>(
      API.DEVICE_V2.SHARE_INVITATIONS(id),
      email === undefined ? access : { ...access, recipientAccount: email },
      { headers: { 'Idempotency-Key': shareText(idempotencyKey, 128) } },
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
      API.DEVICE_V2.SHARE_INVITATION(shareDeviceId(logicalDeviceId), this.invitationId(invitationId)),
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
      API.DEVICE_V2.SHARE_INVITATION(shareDeviceId(logicalDeviceId), this.invitationId(invitationId)),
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
        shareDeviceId(logicalDeviceId),
        shareText(invitationId, 64),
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
      logicalDeviceId: shareDeviceId(value.logicalDeviceId),
      deviceName: shareText(value.deviceName, 256),
      deviceType: shareText(value.deviceType, 64),
      currentShare: value.currentShare === null ? null : shareGrant(value.currentShare),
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
        invitationId: this.invitationId(item.invitationId), logicalDeviceId: shareDeviceId(item.logicalDeviceId),
        deviceName: shareText(item.deviceName, 256), deviceType: shareText(item.deviceType, 64) };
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
    const id = shareDeviceId(logicalDeviceId);
    if (expectedVersion !== undefined && (!Number.isSafeInteger(expectedVersion) || expectedVersion < 1)) {
      throw new Error('共享权限版本无效');
    }

    const response = await firstValueFrom(this.http.patch<ShareMutationResponse>(
      API.DEVICE_V2.SHARE(id, shareText(shareId, 64)),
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
    const id = shareDeviceId(logicalDeviceId);

    const response = await firstValueFrom(this.http.delete<ShareMutationResponse>(
      API.DEVICE_V2.SHARE(id, shareText(shareId, 64)),
    ));

    return this.mutation(this.body(response).data, id);
  }

  async leaveShare(logicalDeviceId: string, shareId: string): Promise<DeviceV2ShareMutation> {
    const id = shareDeviceId(logicalDeviceId);
    const grant = shareText(shareId, 64);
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
      logicalDeviceId: shareDeviceId(value.logicalDeviceId),
      share: shareGrant(value.share),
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
      shares: value.shares.map((share) => shareGrant(share)),
      invitations: value.invitations.map((item) => this.invitation(item, false)),
    };
  }

  private invitation(
    value: DeviceV2ShareInvitation,
    requireCode: boolean,
  ): DeviceV2ShareInvitation {
    if (!value || !Number.isSafeInteger(value.expiresAt)
      || !['pending', 'accepted', 'revoked', 'expired', 'declined'].includes(value.state)
      || (value.targeted !== undefined && typeof value.targeted !== 'boolean')
      || (value.canEditConsole !== undefined && typeof value.canEditConsole !== 'boolean')) {
      throw new Error('共享邀请响应无效');
    }

    const role = shareRole(value.role);
    const code = value.invitationCode;

    if (requireCode && !code) throw new Error('共享邀请码响应无效');

    return {
      ...value,
      invitationId: shareText(value.invitationId, 64),
      invitationCode: code ? this.invitationCode(code) : undefined,
      role,
      commandEndpointKeys: role === 'operator'
        ? shareEndpointKeys(value.commandEndpointKeys)
        : null,
    };
  }

  private access(
    role: DeviceV2ShareRole,
    commandEndpointKeys?: readonly string[],
  ): { role: DeviceV2ShareRole; commandEndpointKeys?: string[] } {
    const normalizedRole = shareRole(role);

    if (normalizedRole === 'viewer') return { role: normalizedRole };

    const keys = shareEndpointKeys(commandEndpointKeys ?? null);

    return keys === null
      ? { role: normalizedRole }
      : { role: normalizedRole, commandEndpointKeys: keys };
  }

  private invitationCode(value: string): string {
    const code = value.trim();

    if (!/^[A-Za-z0-9_-]{43}$/.test(code)) throw new Error('共享邀请码无效');

    return code;
  }

  private body<T extends { status: number; data: unknown }>(value: T): T {
    if (!value?.data || !Number.isSafeInteger(value.status)
      || value.status < 200 || value.status >= 300) {
      throw new Error('共享服务响应无效');
    }

    return value;
  }
}
