import { ConsoleLink, DeviceConsoleService, cloudConsole, consoleLink } from '../../../core/services/device-console.service';
import { DEVICE_CONSOLE_HOST, DeviceConsoleHost } from '../../../core/device-v2/console-host';
import type { DeviceV2OwnerShares, DeviceV2ShareGrant, DeviceV2ShareInvitation } from '../../../core/model/response.model';
import { ChangeDetectorRef, Component, Inject, NgZone, OnDestroy, OnInit } from '@angular/core';
import { ActivatedRoute } from '@angular/router';

import {
  AlertController,
  IonBackButton,
  IonButtons,
  IonContent,
  IonHeader,
  IonModal,
  IonSpinner,
  IonTitle,
  IonToolbar,
} from '@ionic/angular/standalone';
import { Subscription } from 'rxjs';
import { DatePipe } from '@angular/common';
import { TranslatePipe } from '@ngx-translate/core';
import { DeviceV2ShareRole, GatewayHttpError } from 'src/app/core/model/response.model';
import { shareInvitationLink } from 'src/app/core/device-v2/sharing/invitation-link';
import { invitationPastDeadline, nextInvitationExpiryDelay } from 'src/app/core/device-v2/sharing/invitation-expiry';
import { DataService } from 'src/app/core/services/data.service';
import { AppVisibilityService } from 'src/app/core/services/app-visibility.service';
import { DeviceV2SharingService, hasNewShareMember, OwnerPollRetries, ownerGrantRemovals, ownerInvitationHistory, recentlyChangedGrant, reconcileOwnerShares } from 'src/app/core/services/device-v2-sharing.service';
import { DeviceV2BleService } from 'src/app/core/services/device-v2-ble.service';
import { NoticeService } from 'src/app/core/services/notice.service';
import { environment } from 'src/environments/environment';
import { API } from '../../../configs/api.config';
import { waitForDevicePageBootstrap } from '../../../core/device-v2/device-page-bootstrap';

// Keep this hint with the existing per-session, per-device history. A key
// lives only as long as a reader still holds the replaced owner snapshot.
export type OwnerInvitationHistory = ReturnType<typeof ownerInvitationHistory> & {
  acceptedReplacements?: WeakMap<DeviceV2OwnerShares, DeviceV2OwnerShares>;
};

@Component({
  selector: 'device-share',
  templateUrl: 'device-share.html',
  styleUrls: ['device-share.scss'],
  imports: [
    IonBackButton,
    IonButtons,
    IonContent,
    IonHeader,
    IonModal,
    IonSpinner,
    IonTitle,
    IonToolbar,
    DatePipe,
    TranslatePipe,
  ],
})

export class DeviceSharePage implements OnInit, OnDestroy {
  readonly directedSharingAvailable = environment.deployment.directedSharing;
  id = '';
  device;
  busyId = '';
  membersLoading = false;
  membersError = '';

  viewLink: ConsoleLink | null = null;
  linkLoading = true;
  publicAccessEnabled = false;
  linkError = '';
  linkSettingsOpen = false;
  linkDays: number | null = 7;
  publicFields: string[] = [];
  private displayedInvitation: DeviceV2ShareInvitation | null = null;
  private expiryTimer?: ReturnType<typeof setTimeout>;
  private visibilitySubscription?: Subscription;
  private invitationCopyAlert?: HTMLIonAlertElement;
  private copyAttempt?: object;
  private creatingAlert?: object;
  private readonly retiredInvitationIds = new Set<string>();

  get invitationDetails(): DeviceV2ShareInvitation | null { return this.displayedInvitation; }
  set invitationDetails(item: DeviceV2ShareInvitation | null) {
    this.displayedInvitation = item;
    this.scheduleInvitationExpiry();
  }

  get invitationExpired(): boolean {
    const item = this.invitationDetails;
    return !!item && (invitationPastDeadline(item) || !!this.access?.invitations?.some(row =>
      row.invitationId === item.invitationId && invitationPastDeadline(row)));
  }

  get invitationUnavailable(): boolean {
    const item = this.invitationDetails;
    return !!item && (this.invitationExpired || this.retiredInvitationIds.has(item.invitationId)
      || ownerInvitationHistory(this.dataService, this.id).closed.has(item.invitationId));
  }
  permissionsOpen = false;
  permissionRole: DeviceV2ShareRole = 'viewer';
  permissionEdit = false;
  private permissionRecipient?: string;
  private permissionMember?: DeviceV2ShareGrant;
  private linkRequest?: { key: string; body: string };

  get supportsConsoleLink(): boolean { return this.ownerView && environment.deployment.consoleLinks && cloudConsole(this.device); }
  get linkActive(): boolean { return this.viewLink?.state === 'active' && (this.viewLink.expiresAt === null || this.viewLink.expiresAt > Date.now()); }

  get publicLink(): string {
    return this.linkActive && this.viewLink ? consoleLink(this.viewLink.token) : '';
  }

  get publicBrowserLink(): string {
    return this.publicLink && this.viewLink && this.host.consoleWebBaseUrl
      ? new URL(`s/${this.viewLink.token}`, this.host.consoleWebBaseUrl.replace(/\/?$/, '/')).href
      : '';
  }

  get linkExpiryLabel(): string {
    if (!this.linkActive) return this.viewLink ? '链接已失效' : '尚未生成链接';

    return this.viewLink?.expiresAt ? new Date(this.viewLink.expiresAt).toLocaleDateString('zh-CN') + ' 到期' : '长期有效';
  }

  // In the shared pool the owner may see an old invitation whose
  // console edit permission makes it impossible to claim.
  get invitationNeedsReplacement(): boolean {
    return this.invitationDetails?.canEditConsole === true && this.access?.canGrantConsoleEdit === false;
  }

  get invitationLink(): string {
    if (this.invitationUnavailable || this.invitationNeedsReplacement) return '';
    return this.invitationDetails?.invitationCode ? shareInvitationLink(this.invitationDetails.invitationCode) : '';
  }

  get permissionTitle(): string {
    return this.permissionMember ? '成员权限' : this.permissionRecipient ? '邮箱邀请权限' : '邀请权限';
  }

  private entered = false;
  private memberWatch?: Subscription;
  private pendingMemberHint?: () => boolean;
  private activeMemberTicks = 0;
  private readonly pollRetries = new OwnerPollRetries();
  private foregroundEpoch = 0;
  private loadSubscription?: Subscription;
  private sessionSubscription?: Subscription;
  private linkDeviceKey = '';
  private destroyed = false;
  private hidden = false;
  private alert?: HTMLIonAlertElement;
  private pageEpoch = 0;
  private bootstrap?: AbortController;
  private readGeneration = 0;
  private pendingInvitation?: { canEditConsole: boolean; recipientAccount?: string;
    role: DeviceV2ShareRole; idempotencyKey: string; epoch: number; deviceId: string };

  get access() {
    return this.ownerView ? this.dataService.share.byDevice[this.id] : undefined;
  }

  private get ownerView(): boolean {
    return !this.hidden && !this.destroyed && !!this.id && !!this.dataService.auth?.uuid
      && !!this.device && !this.device.config.isShared;
  }

  get pendingShares() {
    const now = Date.now();
    return this.access?.invitations?.filter(item => item.state === 'pending' && !invitationPastDeadline(item, now)) ?? [];
  }

  get activeShares() {
    return this.access?.shares.filter((share) => share.state === 'active') ?? [];
  }

  get sharedUserCount(): number {
    return this.activeShares.length;
  }

  get defaultBackHref(): string {
    return this.route.snapshot.queryParamMap.get('from') === 'device-settings'
      ? `/device-manager/${this.id}`
      : '/share-manager';
  }

  constructor(
    private readonly route: ActivatedRoute,
    private readonly dataService: DataService,
    private readonly sharing: DeviceV2SharingService,
    private readonly ble: DeviceV2BleService,
    private readonly alerts: AlertController,
    private readonly notices: NoticeService,
    private readonly consoles: DeviceConsoleService,
    @Inject(DEVICE_CONSOLE_HOST) private readonly host: DeviceConsoleHost,
    private readonly cd: ChangeDetectorRef,
    private readonly visibility?: AppVisibilityService,
    private readonly zone?: NgZone,
  ) {}

  ngOnInit(): void {
    this.bindDevice();
    this.visibilitySubscription = this.visibility?.active.subscribe(active => {
      if (!active) {
        this.foregroundEpoch++;
        this.activeMemberTicks = 0;
        this.pollRetries.clear();
      }
      this.scheduleInvitationExpiry();
      if (active && this.ownerView) this.cd.markForCheck();
    });

    let session = this.host.sessionVersion;

    this.sessionSubscription = this.host.sessionChanges.subscribe(() => {
      if (session === this.host.sessionVersion) return;

      session = this.host.sessionVersion;
      this.retireView();
      this.device = undefined;

      this.cd.markForCheck();
    });

    this.loadSubscription = this.dataService.deviceDataLoader.subscribe((loaded) => {
      if (loaded && !this.hidden) this.bindDevice();
    });
  }

  ngOnDestroy(): void {
    this.destroyed = true;
    this.bootstrap?.abort();
    this.retireView();

    this.loadSubscription?.unsubscribe();
    this.sessionSubscription?.unsubscribe();
    this.visibilitySubscription?.unsubscribe();
  }

  async ionViewWillEnter(): Promise<void> {
    this.hidden = false;
    this.bootstrap?.abort();
    const controller = this.bootstrap = new AbortController();
    this.membersLoading = true;
    this.membersError = '';
    try {
      if (this.dataService.authRestoreCompleted?.value === false || this.dataService.initCompleted?.value === false) {
        await waitForDevicePageBootstrap(this.dataService, controller.signal, () => API.BASE_URL,
          { changed: 'DEVICE_V2_SHARE_ACCOUNT_CHANGED', unavailable: 'DEVICE_V2_SHARE_CONTEXT_UNAVAILABLE' });
      }
      if (controller.signal.aborted || this.destroyed || controller !== this.bootstrap) return;
      if (!this.dataService.auth?.uuid) throw Error('DEVICE_V2_SHARE_ACCOUNT_CHANGED');
      // Push and reconnect events are not replayed. Subscribe before the first
      // owner GET, even if the Ionic transition has not finished yet.
      this.entered = true;
      this.bindDevice();
      await this.refresh();
    } catch (error) {
      if (controller.signal.aborted || this.destroyed || controller !== this.bootstrap) return;
      this.membersError = error instanceof Error && error.message === 'DEVICE_V2_SHARE_ACCOUNT_CHANGED'
        ? '登录账号已变化，请重新进入共享管理。' : '账号或设备目录尚未就绪，请重新进入共享管理。';
    } finally {
      if (!controller.signal.aborted && !this.destroyed && controller === this.bootstrap) {
        this.membersLoading = false;
        this.cd.markForCheck();
      }
    }
  }

  ionViewDidEnter(): void {
    if (this.hidden || this.destroyed) return;
    this.entered = true;
    this.watchMembers();
    this.scheduleInvitationExpiry();
  }

  // A phone deadline can hide stale actions, but cannot prove acceptance or
  // change the server's invitation state. Recheck after suspension or clock drift.
  private scheduleInvitationExpiry(): void {
    clearTimeout(this.expiryTimer);
    this.expiryTimer = undefined;
    if (this.invitationCopyAlert && !this.invitationLink) this.dismissInvitationCopy();
    if (!this.entered || !this.ownerView || this.visibility?.active.value === false) return;
    const rows = this.access?.invitations ?? [];
    const delay = nextInvitationExpiryDelay(this.invitationDetails && !this.invitationUnavailable
      ? [...rows, this.invitationDetails] : rows);
    if (delay === undefined) return;
    const arm = () => setTimeout(() => {
      this.scheduleInvitationExpiry();
      this.cd.markForCheck();
    }, delay);
    this.expiryTimer = this.zone ? this.zone.runOutsideAngular(arm) : arm();
  }

  private dismissInvitationCopy(): void {
    const alert = this.invitationCopyAlert;
    this.invitationCopyAlert = undefined;
    if (alert && this.alert === alert) void alert.dismiss().catch(() => undefined);
  }

  private watchMembers(): void {
    // An Ionic transition can finish before the account and inventory restore.
    if (this.entered && this.ownerView && !this.memberWatch
      && this.dataService.authRestoreCompleted?.value !== false && this.dataService.initCompleted?.value !== false) {
      this.memberWatch = this.sharing.watchOwnerChanges((hint, active, reconnected) =>
        this.refreshMembers(hint, active, reconnected));
      this.memberWatch?.add(ownerInvitationHistory(this.dataService, this.id).changed.subscribe(() => {
        this.scheduleInvitationExpiry();
        this.cd.markForCheck();
      }));
    }
  }

  private async refreshMembers(hint: boolean, active: () => boolean, reconnected = false): Promise<void> {
    const current = this.scope();
    // The watcher consumes each hint once. Keep it through an in-flight entry
    // read, an open editor or a failed GET until a valid owner read settles.
    if (hint && current() && active()) this.pendingMemberHint = () => current() && active();
    const pending = this.pendingMemberHint;
    if (reconnected && !hint && !pending?.() && this.pollRetries.resumeOnReconnect() !== this.id) return;
    const generation = this.readGeneration;
    const before = this.access;
    // A clipboard fallback only displays the link. Keep checking it so a
    // confirmed acceptance or revocation can dismiss the now-stale copy field.
    const ready = () => current() && active() && generation === this.readGeneration && this.access === before
      && !this.membersLoading && !this.busyId && !this.permissionsOpen && !this.linkSettingsOpen
      && (!this.alert || this.alert === this.invitationCopyAlert);
    if (!ready()) return;
    const waiting = !!this.pendingShares.length || !!this.invitationLink;
    if (!pending?.() && !waiting && !this.pollRetries.due(this.id)) {
      // A member may leave or be removed on another phone without a push.
      // Use the next foreground tick for recent changes. Older memberships
      // need only every fourth tick. Stop after the last member leaves.
      const members = this.activeShares;
      if (!members.length) {
        this.activeMemberTicks = 0;
        return;
      }
      const now = Date.now();
      if (++this.activeMemberTicks < 4 && !members.some(grant => recentlyChangedGrant(grant, now))) return;
    }
    this.activeMemberTicks = 0;
    let access: DeviceV2OwnerShares;
    try {
      access = await this.sharing.listDevice(this.id);
    } catch (error) {
      if (ready()) {
        if (!pending?.()) this.pollRetries.failed(this.id, waiting, () => current() && active() && this.access === before);
        this.membersError = '共享成员暂未刷新，请重试。';
        this.cd.markForCheck();
      }
      // Keep the confirmed list and let the watcher back off on a failed read.
      throw error;
    }
    if (!ready()) return;
    if (this.pendingMemberHint === pending) this.pendingMemberHint = undefined;
    this.storeAccess(access, true);
    this.membersError = '';
    this.cd.markForCheck();
  }

  ionViewWillLeave(): void {
    this.hidden = true;
    this.entered = false;
    this.bootstrap?.abort();
    this.retireView(true);
  }

  private retireView(keepRetryKeys = false): void {
    this.memberWatch?.unsubscribe();
    this.memberWatch = undefined;
    this.pendingMemberHint = undefined;
    this.activeMemberTicks = 0;
    this.pollRetries.clear();
    this.pageEpoch++;
    this.readGeneration++;
    this.busyId = '';
    this.membersLoading = false;
    this.membersError = '';
    this.linkDeviceKey = '';
    this.retiredInvitationIds.clear();
    this.viewLink = null;
    this.publicAccessEnabled = false;
    this.publicFields = [];
    this.linkError = '';
    this.linkLoading = false;
    this.linkSettingsOpen = false;
    // A navigation alone does not make a lost response safe to replay
    // with a new key. A change of device, owner or session does.
    if (!keepRetryKeys) {
      this.linkRequest = undefined;
      this.pendingInvitation = undefined;
    }
    this.permissionsOpen = false;
    this.permissionMember = undefined;
    this.permissionRecipient = undefined;
    this.displayedInvitation = null;
    clearTimeout(this.expiryTimer);
    this.expiryTimer = undefined;
    this.invitationCopyAlert = undefined;
    this.copyAttempt = undefined;
    this.creatingAlert = undefined;
    if (this.alert) void this.alert.dismiss().catch(() => undefined);
    this.alert = undefined;
  }

  private async present(options: Parameters<AlertController['create']>[0], current: () => boolean,
    invitationCopy = false): Promise<void> {
    // Reserve the single overlay before Ionic starts creating it. Otherwise
    // rapid taps leave an untracked dialog behind when the session changes.
    if (this.alert || this.creatingAlert || !current()) return;
    const attempt = this.creatingAlert = {};
    let alert: HTMLIonAlertElement;
    try {
      alert = await this.alerts.create(options);
    } finally {
      if (this.creatingAlert === attempt) this.creatingAlert = undefined;
    }
    if (!current()) { alert.remove(); return; }
    if (invitationCopy) this.invitationCopyAlert = alert;
    this.alert = alert;
    const release = () => {
      if (this.alert === alert) this.alert = undefined;
      if (this.invitationCopyAlert === alert) this.invitationCopyAlert = undefined;
    };
    // The deadline can dismiss a clipboard fallback during its transition.
    void alert.onDidDismiss().then(release, release);
    try {
      await alert.present();
      if (!current()) await alert.dismiss().catch(() => undefined);
    } catch (error) {
      release();
      throw error;
    }
  }

  async inviteAccount(): Promise<void> {
    if (!this.directedSharingAvailable || this.busyId || !this.ownerView) return;
    const current = this.scope();
    await this.present({
      header: '通过邮箱邀请',
      message: '填写对方注册使用的邮箱。只有该账号可以在“分享给我的”接受或拒绝；不会自动获得设备权限。',
      inputs: [{ name: 'email', type: 'email', placeholder: '对方的注册邮箱', attributes: { maxlength: 254 } }],
      buttons: [{ text: '取消', role: 'cancel' }, {
        text: '选择权限', handler: (value: { email?: string }) => {
          if (!current()) return;
          try { void this.addShare(this.sharing.recipientEmail(value?.email ?? '')); }
          catch { void this.notices.showToast('请输入对方注册使用的邮箱'); return false; }
        },
      }],
    }, current);
  }

  async addShare(recipientAccount?: string): Promise<void> {
    if ((recipientAccount !== undefined && !this.directedSharingAvailable) || this.busyId || !this.ownerView) return;

    this.permissionMember = undefined;
    this.permissionRecipient = recipientAccount;
    this.permissionRole = 'viewer';
    this.permissionEdit = false;
    this.permissionsOpen = true;

    this.cd.markForCheck();
  }

  editPermissions(member: DeviceV2ShareGrant): void {
    if (this.busyId || !this.ownerView) return;
    this.permissionMember = member;
    this.permissionRecipient = undefined;
    this.permissionRole = member.role;
    this.permissionEdit = member.canEditConsole === true;
    this.permissionsOpen = true;
  }

  async savePermissions(): Promise<void> {
    if (!this.permissionsOpen || !this.ownerView || this.permissionSaveBlocked) return;
    const member = this.permissionMember;

    if (member) {
      // The sheet can open from the cached list while the entry read is pending.
      // The gateway advances the grant version on every permissions change.
      const latest = this.activeShares.find(item => item.shareId === member.shareId);
      const checkVersion = this.access?.supportsGrantVersionCheck === true;
      if (!latest || latest.version !== member.version
        || (checkVersion && (!Number.isSafeInteger(member.version) || member.version < 1))) {
        this.permissionsOpen = false;
        this.permissionMember = undefined;
        this.cd.markForCheck();
        await this.notices.showToast('成员权限已变化，请重新查看成员列表');
        return;
      }
      if (this.permissionRole === member.role && this.displayedPermissionEdit === (member.canEditConsole === true)) {
        this.permissionsOpen = false;
        return;
      }
      await this.run(member.shareId, async current => {
        let result;
        try {
          // Omit edit access on a restricted server. Sending false here would
          // revoke a previously granted permission when only control changed.
          result = await this.sharing.updateShare(this.id, member.shareId, this.permissionRole,
            this.permissionRole === 'operator' ? member.commandEndpointKeys ?? undefined : undefined,
            this.canGrantConsoleEdit ? this.permissionEdit : undefined, checkVersion ? member.version : undefined);
        } catch (error) {
          if (!(error instanceof GatewayHttpError)) throw error;
          const stale = (error.httpStatus === 409 && (error.code === 'DEVICE_V2_SHARE_VERSION_CONFLICT'
            || error.code === 'DEVICE_V2_SHARE_REVOKED'))
            || (error.httpStatus === 404 && error.code === 'DEVICE_V2_SHARE_NOT_FOUND');
          if (!stale) throw error;
          if (!current()) return;
          this.permissionsOpen = false;
          this.permissionMember = undefined;
          const refreshed = await this.refresh();
          if (current()) await this.notices.showToast(refreshed
            ? '成员权限已变化，请重新核对后再修改' : '成员权限已变化，请重新读取成员列表');
          return;
        }
        if (!current()) return;
        this.applyGrant(member.shareId, result.share, 'active');
        this.permissionsOpen = false;
        await this.refresh();
        if (!current()) return;
        await this.notices.showToast(result.realtimeRefreshPending ? '权限已保存，通信权限同步中' : '成员权限已更新');
      });
    } else {
      this.permissionsOpen = false;

      await this.createInvitation(this.permissionRole, this.permissionRecipient, this.canGrantConsoleEdit && this.permissionEdit);
    }
  }

  get permissionSaveBlocked(): boolean {
    return !!this.busyId || (!!this.permissionMember && (this.membersLoading || !!this.membersError));
  }

  get canGrantConsoleEdit(): boolean {
    return !this.membersLoading && !this.membersError && this.access?.canGrantConsoleEdit !== false;
  }

  get displayedPermissionEdit(): boolean {
    return this.canGrantConsoleEdit ? this.permissionEdit : this.permissionMember?.canEditConsole === true;
  }

  async retryMembers(): Promise<void> {
    if (!this.busyId && !this.membersLoading) await this.refresh(true);
  }

  async refreshLink(): Promise<void> {
    if (!this.id || !this.supportsConsoleLink || this.device?.config.isShared) { this.linkLoading = false; return; }

    const current = this.scope();

    this.linkLoading = true;
    this.linkError = '';

    this.cd.markForCheck();

    try {
      const settings = await this.consoles.getLink(this.id);

      if (current()) {
        this.viewLink = settings.link;
        this.publicAccessEnabled = settings.publicAccessEnabled;
      }
    } catch { if (current()) this.linkError = '链接状态暂不可用'; }

    finally {
      if (current()) {
        this.linkLoading = false;

        this.cd.markForCheck();
      }
    }
  }

  async setPublicAccess(enabled: boolean): Promise<void> {
    if (!this.supportsConsoleLink || this.busyId || this.linkLoading || this.destroyed) return;

    const current = this.scope();
    const previous = this.publicAccessEnabled;

    this.publicAccessEnabled = enabled;
    this.busyId = 'public-access';
    this.linkError = '';

    try {
      const settings = await this.consoles.setPublicAccess(this.id, enabled);

      if (!current()) return;

      this.publicAccessEnabled = settings.publicAccessEnabled;
      this.linkRequest = undefined;
      this.linkSettingsOpen = false;

      await this.refreshLink();
    } catch {
      if (current()) {
        this.publicAccessEnabled = previous;
        this.linkError = '未能更新公开访问，请重试';
      }
    } finally {
      if (current()) this.finish();
    }
  }

  openLinkSettings(): void {
    if (!this.supportsConsoleLink || !this.publicAccessEnabled || this.busyId || this.linkLoading) return;

    this.publicFields = [...this.viewLink?.publicFields || []];
    this.linkDays = this.viewLink?.expiresAt === null ? null : 7;
    this.linkSettingsOpen = true;
  }

  async saveViewLink(rotate = false): Promise<void> {
    if (!this.supportsConsoleLink || this.busyId || this.destroyed || !this.publicAccessEnabled || this.linkLoading) return;

    const current = this.scope();
    const body = { ...(this.viewLink ? { expectedVersion: this.viewLink.version } : {}),
      expiresInDays: this.linkDays, rotate,
      ...(this.viewLink ? { publicFields: this.publicFields } : {}) };

    const serialized = JSON.stringify(body);

    if (this.linkRequest?.body !== serialized) this.linkRequest = { key: crypto.randomUUID(), body: serialized };

    this.busyId = 'console-link';

    try {
      const link = await this.consoles.saveLink(this.id, body, this.linkRequest.key);

      if (!current()) return;

      this.viewLink = link;
      this.linkRequest = undefined;
      this.linkSettingsOpen = false;
    } catch {
      if (current()) this.linkError = '保存失败，请重新读取链接状态后重试';
    } finally {
      if (current()) this.finish();
    }
  }

  async copyViewLink(kind: 'app' | 'browser'): Promise<void> {
    if (!this.publicAccessEnabled || this.busyId || this.linkLoading) return;

    const link = kind === 'app' ? this.publicLink : this.publicBrowserLink;

    if (link) await this.copyLink(link, kind === 'app' ? 'App 链接已复制' : '浏览器链接已复制');
  }

  async revokeViewLink(): Promise<void> {
    if (!this.supportsConsoleLink) return;
    const valid = this.scope();
    await this.present({ header: '停用控制台链接？',
      message: '通过此链接的查看将停止，已授权成员不受影响。',
      buttons: [{ text: '保留', role: 'cancel' }, { text: '停用', role: 'destructive', handler: () => {
        if (!valid()) return;
        void this.run('console-link', async current => {
          await this.consoles.revokeLink(this.id);
          if (!current()) return;
          this.viewLink = null;
          this.linkSettingsOpen = false;

          await this.refreshLink();
        });
      } }] }, valid);
  }

  async cancelInvitation(invitationId: string): Promise<void> {
    await this.run(invitationId, async current => {
      const id = this.id;
      const history = ownerInvitationHistory(this.dataService, id);
      const invitation = await this.sharing.revokeInvitation(id, invitationId);
      // The service verifies the ID and terminal state. A confirmed cancellation
      // still applies after navigation, but never to a different login.
      if (history !== ownerInvitationHistory(this.dataService, id)) return;
      this.recordClosedInvitation(id, invitationId, invitation.state);
      if (!current()) return;
      await this.refresh();
      if (!current()) return;
      await this.notices.showToast(invitation.state === 'accepted'
        ? '邀请已被领取，请在共享成员中解除分享' : '邀请已取消');
    });
  }

  private recordClosedInvitation(id: string, invitationId: string, state: DeviceV2ShareInvitation['state']): void {
    const history: OwnerInvitationHistory = ownerInvitationHistory(this.dataService, id);
    history.closed.add(invitationId);
    const share = this.dataService.share;
    const access = share.byDevice[id];
    if (access?.invitations?.some(row => row.invitationId === invitationId)) {
      const invitations = access.invitations.filter(row => row.invitationId !== invitationId);
      const updated = { ...access, invitations };
      if (state === 'accepted') (history.acceptedReplacements ??= new WeakMap()).set(access, updated);
      this.dataService.share = { ...share, byDevice: { ...share.byDevice, [id]: updated } };
    }
    history.changed.next(invitationId);
  }

  async removeShare(shareId: string): Promise<void> {
    await this.run(shareId, async current => {
      const id = this.id;
      const session = ownerGrantRemovals(this.dataService);
      const result = await this.sharing.revokeShare(id, shareId);
      if (!current()) {
        // The user may now be looking at the overview. Apply only the
        // confirmed mutation in its original session, with no page effects.
        if (result.logicalDeviceId === id && result.share.shareId === shareId &&
          result.share.state === 'revoked' && ownerGrantRemovals(this.dataService) === session) {
          this.recordDetachedRevocation(id, result.share);
        }
        return;
      }
      this.applyGrant(shareId, result.share, 'revoked');
      const manage = await this.ble.canManagePresenceCredential(this.id).catch(() => false);
      if (!current()) return;
      if (manage) {
        // Cloud ACL is already committed. BLE rotation is best effort here and
        // remains durable server-side if the peripheral is currently offline.
        void this.ble.syncPresenceCredential(this.id).catch(() => undefined);
      }

      await this.refresh();
      if (!current()) return;
      await this.notices.showToast(result.realtimeRefreshPending
        ? '已解除分享，通信权限同步中；离线本地凭据需设备同步或到期后失效'
        : '已解除分享；离线本地凭据需设备同步或到期后失效');
    });
  }

  roleLabel(role: DeviceV2ShareRole): string {
    return role === 'operator' ? '可控制' : '仅查看';
  }

  private bindDevice(): void {
    const id = this.route.snapshot.params['id'] ?? '';
    const device = this.dataService.getDevice(id);
    if (this.id && (this.id !== id || !device || device.config.isShared)) this.retireView();
    this.id = id;
    this.device = device;
    this.watchMembers();

    this.cd.markForCheck();

    if (this.dataService.authRestoreCompleted?.value === false || this.dataService.initCompleted?.value === false
      || !this.dataService.auth?.uuid) return;

    const key = this.supportsConsoleLink && !this.device?.config.isShared ? `${this.host.sessionVersion}:${this.id}` : '';

    if (key === this.linkDeviceKey) return;

    this.linkDeviceKey = key;
    this.viewLink = null;

    if (key) void this.refreshLink();
  }

  private async createInvitation(role: DeviceV2ShareRole, recipientAccount?: string, canEditConsole = false): Promise<void> {
    if (this.busyId || !this.ownerView) return;

    const epoch = this.dataService.sessionEpoch, deviceId = this.id, pageEpoch = this.pageEpoch;

    const current = this.scope();
    this.busyId = 'create-invitation';

    if (this.pendingInvitation?.canEditConsole !== canEditConsole || this.pendingInvitation?.role !== role
      || this.pendingInvitation.recipientAccount !== recipientAccount
      || this.pendingInvitation.epoch !== epoch || this.pendingInvitation.deviceId !== deviceId) {
      this.pendingInvitation = { role, recipientAccount, canEditConsole, epoch, deviceId,
        idempotencyKey: `app-share-${Date.now()}-${this.randomSuffix()}` };
    }

    try {
      const invitation = await this.sharing.createInvitation(
        deviceId,
        role,
        this.pendingInvitation.idempotencyKey,
        undefined,
        recipientAccount,
        canEditConsole,
      );

      if (!current()) return;
      // A replay can confirm the original invitation was consumed even when
      // the directory still reports it as pending or cannot be refreshed.
      if (invitation.state !== 'pending') this.recordClosedInvitation(deviceId, invitation.invitationId, invitation.state);
      this.invitationDetails = null;
      const directory = await this.refresh();

      if (!current()) return;

      // A replay returns the original row even if it has since been consumed
      // or cancelled. A pending owner row can also lag its deadline.
      if (invitation.state === 'pending' && !directory && invitation.replayed !== false) {
        // Keep the original operation key for the next explicit attempt.
        await this.notices.showToast('暂时无法确认邀请是否有效，请联网后重试');
        return;
      }
      this.pendingInvitation = undefined;
      if (invitation.state !== 'pending') {
        await this.notices.showToast(invitation.state === 'accepted' ? '邀请已被领取，请查看共享成员'
          : invitation.state === 'declined' ? '对方已拒绝邀请' : '原邀请已失效，请重新邀请');
        return;
      }
      const latest = directory
        ? directory.invitations.find(item => item.invitationId === invitation.invitationId)
        : invitation;
      // A directed invite has no copied link to drive polling. If its first
      // owner read failed or lagged behind the POST, allow two read-only
      // checks on the existing foreground watcher. Never synthesize a member.
      if (recipientAccount && invitation.targeted && invitation.replayed === false && (!directory || !latest)
        && !this.retiredInvitationIds.has(invitation.invitationId) && !invitationPastDeadline(invitation)) {
        const before = this.access;
        this.pollRetries.failed(deviceId, true, () => current() && this.access === before);
      }
      if (!latest || latest.state !== 'pending') {
        await this.notices.showToast('该邀请已不在待接受列表，请核对共享成员');
        return;
      }
      if (invitationPastDeadline(invitation) || invitationPastDeadline(latest)) {
        await this.notices.showToast('按本机时间，邀请已到期，请联网核对共享成员');
        return;
      }
      if ([invitation, latest].some(item => item.role !== role || (item.canEditConsole ?? false) !== canEditConsole
        || !!item.targeted !== !!recipientAccount || item.commandEndpointKeys !== null)) {
        await this.notices.showToast('邀请权限已变更，请重新查看待接受的邀请');
        return;
      }

      if (recipientAccount) {
        await this.notices.showToast('邀请已创建，对方可在“分享给我的”查看。');
      } else this.invitationDetails = invitation;
    } catch (error) {
      if (current()) {
        const code = error?.code || error?.error?.errorCode;

        const messages: Record<string, string> = {
          DEVICE_V2_SHARE_INVITATION_NOT_CONFIGURED: '邀请服务暂不可用，请稍后重试',
          DEVICE_V2_SHARE_LIMIT_REACHED: '待领取邀请过多，请先取消不再使用的链接',
          DEVICE_V2_SHARE_IDEMPOTENCY_CONFLICT: '本次邀请权限已变化，请重新生成链接',
          DEVICE_V2_ROUTE_NOT_READY: '设备通信服务准备中，请稍后重试',
          DEVICE_V2_SHARE_RECIPIENT_NOT_FOUND: '未找到可接收邀请的账号，请确认对方的注册邮箱',
          DEVICE_V2_SHARE_DIRECTORY_UNAVAILABLE: '邮箱邀请服务暂不可用，请稍后重试；也可另行创建分享链接',
          DEVICE_V2_SHARE_DIRECTORY_RATE_LIMITED: '邀请查询过于频繁，请稍后重试',
          DEVICE_V2_SHARE_ALREADY_PENDING: '对方已有该设备的待领取邀请，请勿重复创建',
          DEVICE_V2_SHARE_OWNER_CANNOT_ACCEPT: '不能邀请设备所有者本人',
        };

        await this.notices.showToast(messages[code] ?? '创建共享邀请失败，请稍后重试');
      }
    } finally {
      if (this.current(epoch, deviceId, pageEpoch)) this.finish();
    }
  }

  async openInvitation(item: DeviceV2ShareInvitation): Promise<void> {
    if (this.busyId || !this.ownerView || item.targeted || invitationPastDeadline(item)) return;

    const epoch = this.dataService.sessionEpoch, deviceId = this.id, pageEpoch = this.pageEpoch;

    const access = this.access;
    this.busyId = item.invitationId;

    try {
      const invitation = await this.sharing.getInvitation(deviceId, item.invitationId);

      if (this.current(epoch, deviceId, pageEpoch) && this.access === access) this.invitationDetails = invitation;
    } catch {
      if (this.current(epoch, deviceId, pageEpoch)) {
        await this.notices.showToast('邀请链接暂不可用，请刷新后重试');
        if (this.current(epoch, deviceId, pageEpoch)) await this.refresh();
      }
    } finally {
      if (this.current(epoch, deviceId, pageEpoch)) this.finish();
    }
  }

  async updateInvitationPermission(permission: 'control' | 'edit', enabled: boolean): Promise<void> {
    const item = this.invitationDetails;

    if (!item || this.invitationUnavailable || this.busyId || !this.ownerView || (permission === 'edit' && !this.canGrantConsoleEdit)) return;

    const epoch = this.dataService.sessionEpoch, deviceId = this.id, pageEpoch = this.pageEpoch;

    const change: { role?: DeviceV2ShareRole; canEditConsole?: boolean } = permission === 'control'
      ? { role: enabled ? 'operator' : 'viewer' } : { canEditConsole: enabled };

    const pending = { ...item, ...change };

    this.invitationDetails = pending;
    this.busyId = 'invitation-permissions';

    try {
      const updated = await this.sharing.updateInvitation(deviceId, item.invitationId, change);

      if (!this.current(epoch, deviceId, pageEpoch)) return;
      if (this.invitationDetails === pending) this.invitationDetails = updated;

      await this.refresh(false, updated);
    } catch {
      if (!this.current(epoch, deviceId, pageEpoch)) return;

      const latest = await this.sharing.getInvitation(deviceId, item.invitationId).catch(() => null);

      if (!this.current(epoch, deviceId, pageEpoch)) return;
      if (this.invitationDetails === pending) this.invitationDetails = latest;

      await this.notices.showToast(latest ? '未能确认修改，已重新读取权限' : '邀请暂不可修改，请重新打开');
      if (this.current(epoch, deviceId, pageEpoch)) await this.refresh(false, latest ?? undefined);
    } finally {
      if (this.current(epoch, deviceId, pageEpoch)) this.finish();
    }
  }

  async copyInvitation(): Promise<void> {
    const link = this.invitationLink;
    if (link && !this.busyId) await this.copyLink(link, '邀请链接已复制', this.invitationDetails);
  }

  private async copyLink(link: string, message = '分享链接已复制', invitation?: DeviceV2ShareInvitation | null): Promise<void> {
    if (!this.ownerView || this.copyAttempt || this.creatingAlert || this.alert) return;
    const inScope = this.scope();
    const current = () => inScope() && (invitation
      ? this.invitationDetails === invitation && this.invitationLink === link
      : this.publicAccessEnabled && (this.publicLink === link || this.publicBrowserLink === link));
    if (!current()) return;
    // Do not lock the foreground member watcher while copying.
    const attempt = this.copyAttempt = {};
    try {
      await this.host.copyText(link);
    } catch {
      await this.present({ header: '分享链接', message: '可以长按下方链接复制。',
        inputs: [{ type: 'text', value: link, attributes: { readonly: true } }],
        buttons: [{ text: '完成', role: 'confirm' }] }, current, !!invitation);
      return;
    } finally {
      if (this.copyAttempt === attempt) this.copyAttempt = undefined;
    }
    if (current()) await this.notices.showToast(message);
  }

  private storeAccess(access: DeviceV2OwnerShares, notify = false): DeviceV2OwnerShares {
    const before = this.access;
    access = reconcileOwnerShares(access, before, this.removalsFor(this.id),
      ownerInvitationHistory(this.dataService, this.id).closed);
    this.activeMemberTicks = 0;
    this.pollRetries.clear(this.id);
    // A missing row alone only retires this visit's open link.
    if (this.retiredInvitationIds.size) {
      const invitations = access.invitations.filter(item => !this.retiredInvitationIds.has(item.invitationId));
      if (invitations.length !== access.invitations.length) access = { ...access, invitations };
    }
    this.syncOpenInvitation(access);
    this.dataService.share = {
      ...this.dataService.share,
      byDevice: { ...this.dataService.share.byDevice, [this.id]: access },
    };
    this.scheduleInvitationExpiry();
    if (notify && this.entered && hasNewShareMember(before, access)) {
      void this.notices.showToast('有人已接受分享邀请，成员列表已更新');
    }
    return access;
  }

  private syncOpenInvitation(access: DeviceV2OwnerShares): void {
    const shown = this.displayedInvitation;
    if (!shown) return;
    const row = access.invitations.find(item => item.invitationId === shown.invitationId);
    if (!row) {
      this.retiredInvitationIds.add(shown.invitationId);
      return;
    }
    if (row.targeted || (row.invitationCode && row.invitationCode !== shown.invitationCode)) {
      this.displayedInvitation = null;
      return;
    }
    // A read started before a local edit must not replace its optimistic object.
    if (this.busyId === 'invitation-permissions') return;
    const expiresAt = Math.min(shown.expiresAt, row.expiresAt);
    if (shown.role === row.role && !!shown.canEditConsole === !!row.canEditConsole
      && JSON.stringify(shown.commandEndpointKeys) === JSON.stringify(row.commandEndpointKeys)
      && shown.expiresAt === expiresAt) return;
    // A directory does not normally include the code. Retain it only in the
    // sheet, and make a manual copier review the new permissions first.
    this.displayedInvitation = { ...shown, role: row.role, canEditConsole: row.canEditConsole,
      commandEndpointKeys: row.commandEndpointKeys, expiresAt };
    this.dismissInvitationCopy();
  }

  private removalsFor(deviceId: string): Map<string, number> {
    const history = ownerGrantRemovals(this.dataService);
    let removed = history.get(deviceId);
    if (!removed) {
      removed = new Map();
      history.set(deviceId, removed);
    }
    return removed;
  }

  private rememberRemoval(grant: DeviceV2ShareGrant, id = this.id): void {
    const removed = this.removalsFor(id);
    removed.set(grant.shareId, Math.max(grant.version, removed.get(grant.shareId) ?? 0));
  }

  private recordDetachedRevocation(id: string, grant: DeviceV2ShareGrant): void {
    const share = this.dataService.share;
    const access = share.byDevice[id];
    const member = access?.shares.find(row => row.shareId === grant.shareId);
    if (member && member.version > grant.version) return;
    this.rememberRemoval(grant, id);
    if (!member) return;
    const updated = { ...access, shares: access.shares.filter(row => row.shareId !== grant.shareId) };
    this.dataService.share = { ...share, byDevice: { ...share.byDevice, [id]: updated } };
  }

  // A later failure to reload members must not restore an older grant.
  private applyGrant(id: string, grant: DeviceV2ShareGrant, state: DeviceV2ShareGrant['state']): void {
    if (grant.shareId !== id || grant.state !== state) throw new Error('共享权限响应不匹配');
    const access = this.access;
    // An overlapping owner read may already have removed the row.
    if (state === 'revoked' && !access?.shares.some(item => item.shareId === id)) this.rememberRemoval(grant);
    if (!access) return;
    this.readGeneration++;
    this.storeAccess({ ...access, shares: access.shares.map(previous =>
      previous.shareId === id && previous.version <= grant.version ? { ...previous, ...grant } : previous) });
  }

  // Match only a still-pending open link. Never put its private code into
  // the directory or recreate an invitation omitted by the owner response.
  private withConfirmedPermissions(access: DeviceV2OwnerShares, confirmed: DeviceV2ShareInvitation): DeviceV2OwnerShares {
    const row = access.invitations.find(item => item.invitationId === confirmed.invitationId);
    if (!row || row.state !== 'pending' || row.targeted || (row.invitationCode && row.invitationCode !== confirmed.invitationCode)) {
      return access;
    }
    const permissions = { role: confirmed.role, canEditConsole: confirmed.canEditConsole,
      commandEndpointKeys: confirmed.commandEndpointKeys };
    return { ...access, invitations: access.invitations.map(item => item === row ? { ...item, ...permissions } : item) };
  }

  private async refresh(manual = false, confirmed?: DeviceV2ShareInvitation): Promise<DeviceV2OwnerShares | undefined> {
    if (!this.ownerView) return;

    // The follow-up GET can fail or briefly lag the invitation PATCH. Honor
    // the confirmed permissions for this read, then resume normal polling.
    if (confirmed && this.access) {
      const updated = this.withConfirmedPermissions(this.access, confirmed);
      if (updated !== this.access) this.storeAccess(updated);
    }
    const current = this.scope();
    let before = this.access;
    const generation = ++this.readGeneration, foreground = this.foregroundEpoch;
    const sameRead = () => current() && generation === this.readGeneration;
    const visible = () => foreground === this.foregroundEpoch && this.visibility?.active.value !== false;
    const canConfirm = () => visible() && this.entered && !this.busyId && !this.permissionsOpen && !this.linkSettingsOpen;
    let confirming = false;
    const applicable = () => sameRead() && this.access === before
      && (!manual || visible()) && (!confirming || canConfirm());
    this.membersLoading = true;
    this.membersError = '';

    try {
      let access = await this.sharing.listDevice(this.id);
      const latest = this.access;
      if (before && latest && before !== latest && sameRead() && !confirmed && canConfirm()) {
        const history: OwnerInvitationHistory = ownerInvitationHistory(this.dataService, this.id);
        if (history.acceptedReplacements?.get(before) !== latest) return;
        // A prior page's DELETE saw "accepted" during our GET. Neither the
        // receipt nor the obsolete GET can establish current membership.
        confirming = true;
        before = latest;
        access = await this.sharing.listDevice(this.id);
      }

      if (!applicable()) return;

      return this.storeAccess(confirmed ? this.withConfirmedPermissions(access, confirmed) : access, manual || confirming);
    } catch {
      if (applicable()) {
        this.membersError = '共享成员暂不可用，请重试。';
      }
    } finally {
      if (current() && generation === this.readGeneration) {
        this.membersLoading = false;
        this.cd.markForCheck();
      }
    }
  }

  private current(epoch: number, deviceId: string, pageEpoch: number): boolean {
    return this.ownerView && this.dataService.sessionEpoch === epoch && this.id === deviceId && this.pageEpoch === pageEpoch;
  }

  private scope(): () => boolean {
    const epoch = this.dataService.sessionEpoch, deviceId = this.id, pageEpoch = this.pageEpoch;
    const account = this.dataService.auth?.uuid, authority = API.BASE_URL;
    return () => this.current(epoch, deviceId, pageEpoch) && this.dataService.auth?.uuid === account
      && API.BASE_URL === authority;
  }

  private finish(): void {
    this.busyId = '';
    this.cd.markForCheck();
  }

  private async run(id: string, work: (current: () => boolean) => Promise<void>): Promise<void> {
    if (this.busyId || !this.ownerView) return;
    const current = this.scope();

    this.busyId = id;

    try {
      await work(current);
    } catch {
      if (current()) await this.notices.showToast('更新共享权限失败，请稍后重试');
    } finally {
      if (current()) this.finish();
    }
  }

  private randomSuffix(): string {
    return globalThis.crypto?.randomUUID?.().slice(0, 12)
      ?? Math.random().toString(36).slice(2, 14);
  }
}
