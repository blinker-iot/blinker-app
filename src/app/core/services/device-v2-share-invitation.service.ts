import { Injectable, signal } from '@angular/core';
import { DeviceV2ShareMutation, DeviceV2SharePreview } from '../model/response.model';
import { invitationPastDeadline } from '../device-v2/sharing/invitation-expiry';
import { parseShareInvitation, parseShareInvitationId } from '../device-v2/sharing/invitation-link';
import { DataService } from './data.service';
import { DeviceV2SharingService, ShareInvitationReference } from './device-v2-sharing.service';

type Phase = 'empty' | 'login' | 'loading' | 'preview' | 'accepting' | 'accepted' | 'declining' | 'declined' | 'consumed' | 'error';

interface InvitationState {
  phase: Phase;
  preview?: DeviceV2SharePreview;
  result?: DeviceV2ShareMutation;
  message?: string;
  invalidatedEpoch?: number;
}

// One memory-only invitation flow shared by paste, native links and future
// notification input. Transport and account authority remain separate services.
@Injectable({ providedIn: 'root' })

export class DeviceV2ShareInvitationService {
  readonly state = signal<InvitationState>({ phase: 'empty' });
  private reference: ShareInvitationReference | null = null;
  private navigation?: object;
  private generation = 0;
  private previewEpoch = -1;
  private deferredPreview?: { generation: number; epoch: number };
  private resumeLink?: { visit: object; epoch: number; url?: string };

  constructor(private readonly data: DataService, private readonly sharing: DeviceV2SharingService) {
    let account = data.auth?.uuid;
    let epoch = data.sessionEpoch;

    const resume = (committed: number) => {
      if (this.deferredPreview?.epoch === committed && data.isAuthCommitted) void this.refresh();
    };
    data.authCommitCompleted?.subscribe(resume);
    data.authDataChanged.subscribe(() => {
      const next = data.auth?.uuid;
      // Token rotation and its storage rollback both emit without replacing
      // the session. Neither should retire an invitation already being handled.
      if (next && account === next && epoch === data.sessionEpoch) {
        // A failed token write can restore the previous committed session.
        resume(epoch);
        return;
      }
      this.deferredPreview = undefined;

      // Preserve an anonymous invitation across initial login only. Account
      // switching/logout cannot carry an old member's confirmation forward.
      if (account) this.clear();
      else {
        this.generation++;

        this.previewEpoch = -1;

        this.state.set({ phase: this.reference && !next ? 'login' : 'empty' });
      }

      account = next;
      epoch = data.sessionEpoch;

      // When login is still writing, the returning preview page refreshes
      // after commit. A rolled-back login must never send the pasted code.
      if (next && this.reference && data.isAuthCommitted) void this.refresh();
    });
  }

  get hasPending(): boolean { return this.reference !== null; }
  get code(): string | null { return typeof this.reference === 'string' ? this.reference : null; }

  // Android can deliver a link on either side of the foreground event.
  // Keep at most one until the visible page has rechecked its old preview.
  holdNativeLinkUntilRecheck(): (resume?: boolean) => void {
    const visit = {};
    this.resumeLink = { visit, epoch: this.data.sessionEpoch };
    return (resume = false) => {
      const held = this.resumeLink;
      if (!held || held.visit !== visit) return;
      this.resumeLink = undefined;
      if (resume && held.url && held.epoch === this.data.sessionEpoch && this.data.isAuthCommitted &&
          this.preparePastedInvitation(held.url, 'native')) void this.refresh();
    };
  }

  // Pasted and native invitations stay out of URLs, history and logs.
  // The receiving page loads the preview after navigation succeeds.
  preparePastedInvitation(input: string, source: 'home' | 'manual' | 'native' = 'home'): (() => void) | undefined {
    if (source === 'native' && !input.startsWith('diandeng://share/')) return;
    const code = parseShareInvitation(input);
    // Explicit native links and manual input may continue through login.
    // Never bind a paste to a replacement account still being saved.
    const anonymous = (source === 'manual' || source === 'native') && !this.data.auth;
    if (!code || (!anonymous && (!this.data.isAuthCommitted || !this.data.auth?.uuid))) return;
    const held = this.resumeLink;
    if (source === 'native' && held && held.epoch === this.data.sessionEpoch && this.reference &&
        code !== this.reference && (this.state().phase === 'preview' || this.state().phase === 'loading')) {
      held.url ??= input;
      return;
    }
    if (this.busy) return;
    if (this.reference && (source !== 'native' || code === this.reference || !this.canReplaceInvitation())) return;
    return this.reserveNavigation(code);
  }

  // Only an explicit new link can replace an unusable invitation. A network
  // error leaves the original invitation available for retry.
  private canReplaceInvitation(): boolean {
    if (!this.data.auth?.uuid) return false;
    const { phase, preview, invalidatedEpoch } = this.state();
    if (phase === 'error') return invalidatedEpoch === this.data.sessionEpoch;
    if (phase !== 'preview' || !preview || this.previewEpoch !== this.data.sessionEpoch) return false;
    return preview.state === 'pending' ? invitationPastDeadline(preview)
      : preview.state === 'accepted' && preview.currentShare?.state === 'revoked';
  }

  stage(input: unknown): boolean {
    const code = parseShareInvitation(input);

    if (!code) return false;

    return this.stageReference(code);
  }

  stageDirected(input: unknown): boolean {
    const invitationId = parseShareInvitationId(input);

    return invitationId ? this.stageReference({ invitationId }) : false;
  }

  // The inbox and message center already know the recipient. Reserve only
  // this session's invitation and let the receiving page request its preview.
  prepareDirectedInvitation(input: unknown): (() => void) | undefined {
    const invitationId = parseShareInvitationId(input);
    if (!invitationId || this.reference || this.busy || !this.data.isAuthCommitted || !this.data.auth?.uuid) return;
    return this.reserveNavigation({ invitationId });
  }

  private reserveNavigation(reference: ShareInvitationReference): () => void {
    // Early page entry can start and finish a preview before navigation settles.
    // Keep the visit distinct across refreshes and retries with the same code.
    this.resumeLink = undefined;
    const visit = this.navigation = {};
    this.generation++;
    this.reference = reference;
    this.previewEpoch = -1;
    this.state.set({ phase: 'empty' });
    return () => {
      if (this.navigation === visit && this.reference) this.clear();
    };
  }

  private stageReference(reference: ShareInvitationReference): boolean {
    if (JSON.stringify(this.reference) === JSON.stringify(reference) && this.busy) return true;

    this.resumeLink = undefined;
    this.navigation = undefined;
    this.generation++;

    this.reference = reference;
    this.previewEpoch = -1;

    this.state.set({ phase: this.data.auth?.uuid ? 'empty' : 'login' });
    void this.refresh();

    return true;
  }

  private get busy(): boolean { return ['loading', 'accepting', 'declining'].includes(this.state().phase); }

  clear(): void {
    this.resumeLink = undefined;
    this.navigation = undefined;
    this.deferredPreview = undefined;
    this.generation++;

    this.reference = null;
    this.previewEpoch = -1;

    this.state.set({ phase: 'empty' });
  }

  async refresh(): Promise<void> {
    const pending = this.deferredPreview;
    if (pending && this.current(pending.generation, pending.epoch) && this.data.isAuthCommitted) {
      this.deferredPreview = undefined;
      return this.loadPreview(pending.generation, pending.epoch);
    }
    if (!this.reference || this.busy) return;
    if (!this.data.auth?.uuid) { this.state.set({ phase: 'login' }); return; }

    const epoch = this.data.sessionEpoch, generation = ++this.generation;
    this.state.set({ phase: 'loading' });
    // Page re-entry and old code routes may run before login storage settles.
    // Resume only this read, never an accept or decline, for this exact visit.
    if (!this.data.isAuthCommitted) {
      this.deferredPreview = { generation, epoch };
      return;
    }
    await this.loadPreview(generation, epoch);
  }

  private async loadPreview(generation: number, epoch: number): Promise<void> {
    const reference = this.reference;
    if (!reference || !this.current(generation, epoch)) return;
    try {
      const preview = await this.sharing.previewInvitation(reference);

      if (!this.current(generation, epoch)) return;

      this.previewEpoch = epoch;

      this.state.set({ phase: 'preview', preview });
    } catch (error) {
      this.failed(generation, epoch, error, 'preview');
    }
  }

  // Rotation keeps the account and epoch. Until storage settles, resume only
  // the preview and require a fresh decision, leaving in-flight writes alone.
  private canDecide(): boolean {
    return this.previewEpoch === this.data.sessionEpoch && !!this.data.auth?.uuid && this.data.isAuthCommitted;
  }

  async accept(): Promise<void> {
    const view = this.state();

    if (view.phase !== 'preview' || view.preview?.state !== 'pending' || !this.reference) return;
    if (!this.canDecide()) { await this.refresh(); return; }

    const reference = this.reference, epoch = this.data.sessionEpoch, generation = ++this.generation;

    // An explicit decision now owns the result, even if navigation cancels late.
    this.navigation = undefined;
    this.state.set({ ...view, phase: 'accepting' });

    try {
      const result = await this.sharing.acceptInvitation(reference);

      if (!this.current(generation, epoch)) return;
      if (result.logicalDeviceId !== view.preview.logicalDeviceId) throw new Error('INVITATION_DEVICE_MISMATCH');

      this.reference = null; // No accepted bearer proof retained for later sessions.

      this.state.set({ phase: 'accepted', result, preview: view.preview });
    } catch (error) {
      this.failed(generation, epoch, error, 'decision');
    }
  }

  async decline(): Promise<void> {
    const view = this.state();

    if (view.phase !== 'preview' || view.preview?.state !== 'pending' || !view.preview.targeted || !this.reference) return;
    if (!this.canDecide()) { await this.refresh(); return; }

    const epoch = this.data.sessionEpoch, generation = ++this.generation;

    this.navigation = undefined;
    this.state.set({ ...view, phase: 'declining' });

    try {
      const result = await this.sharing.declineInvitation(view.preview.invitationId);

      if (!this.current(generation, epoch)) return;

      this.reference = null;

      this.state.set({ phase: 'declined', message: result.state === 'declined' ? '已拒绝此次邀请，已有设备分享不受影响' : '该邀请已失效' });
    } catch (error) {
      this.failed(generation, epoch, error, 'decision');
    }
  }

  private failed(generation: number, epoch: number, error: unknown, operation: 'preview' | 'decision'): void {
    if (!this.current(generation, epoch) || !this.reference) return;
    const item = error as { code?: string; error?: { errorCode?: string } };
    const code = item?.code || item?.error?.errorCode;
    // A directed invitation belongs to this account. Another session can
    // accept it before a stale decline, without proving the grant is still live.
    if (code === 'DEVICE_V2_SHARE_INVITATION_CONSUMED' && typeof this.reference !== 'string') {
      this.reference = null;
      this.state.set({ phase: 'consumed' });
      return;
    }
    // An unusable preview can yield to another explicit link. A failed
    // decision still needs a status recheck for the original invitation.
    const unavailablePreview = operation === 'preview' &&
      (code === 'DEVICE_V2_SHARE_OWNER_CANNOT_ACCEPT' || code === 'DEVICE_V2_DEVICE_NOT_FOUND');
    const invalidated = unavailablePreview || code === 'DEVICE_V2_SHARE_INVITATION_EXPIRED' ||
      code === 'DEVICE_V2_SHARE_INVITATION_NOT_FOUND' || code === 'DEVICE_V2_SHARE_INVITATION_CONSUMED';
    this.state.set({ phase: 'error', message: invitationError(code), invalidatedEpoch: invalidated ? epoch : undefined });
  }

  private current(generation: number, epoch: number): boolean {
    return generation === this.generation && epoch === this.data.sessionEpoch && !!this.data.auth?.uuid;
  }
}

export async function openDirectedInvitation(
  flow: DeviceV2ShareInvitationService, invitationId: string, navigate: () => Promise<boolean>,
): Promise<'blocked' | 'opened' | 'cancelled'> {
  const abandon = flow.prepareDirectedInvitation(invitationId);
  if (!abandon) return 'blocked';
  try {
    if (await navigate()) return 'opened';
  } catch { /* A failed transition leaves the current page in control. */ }
  abandon();
  return 'cancelled';
}

function invitationError(code: string | undefined): string {
  switch (code) {
    case 'DEVICE_V2_SHARE_INVITATION_EXPIRED': return '邀请已过期或已取消，请让所有者重新邀请';
    case 'DEVICE_V2_SHARE_INVITATION_CONSUMED': return '邀请已被其他账号领取';
    case 'DEVICE_V2_SHARE_OWNER_CANNOT_ACCEPT': return '这是你自己的设备，无需领取分享';
    case 'DEVICE_V2_SHARE_INVITATION_NOT_FOUND': return '未找到有效邀请，请检查链接';
    case 'DEVICE_V2_ROUTE_NOT_READY':
    case 'BROKER_ALLOCATION_PENDING': return '通信服务准备中，请稍后重试';
    case 'DEVICE_V2_CROSS_SHARD_SHARE_UNSUPPORTED': return '当前服务尚未开放此账号间的分享，请稍后重试';
    case 'DEVICE_V2_DEVICE_NOT_FOUND': return '该设备或所有者当前不可用';
    default: return '暂时无法获取邀请，请检查登录或网络后重试';
  }
}
