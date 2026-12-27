import { consoleLinkUnavailable, enteredShare, openPastedInvitation, pastedShare, type PastedShare } from '../../../core/services/share-paste';
import { ServiceRegion } from '../../../configs/service-region.config';
import { ChangeDetectorRef, Component, HostListener, NgZone, OnDestroy, OnInit } from '@angular/core';
import { Router, RouterModule } from '@angular/router';

import {
  AlertController,
  IonBackButton,
  IonButton,
  IonButtons,
  IonContent,
  IonHeader,
  IonRouterLinkWithHref,
  IonSpinner,
  IonTitle,
  IonToolbar,
  NavController,
} from '@ionic/angular/standalone';
import { TranslatePipe, TranslateService } from '@ngx-translate/core';
import { skip, Subscription } from 'rxjs';
import { BDeviceImgComponent } from 'src/app/core/components/b-device-img/b-device-img.component';
import { invitationPastDeadline, nextInvitationExpiryDelay } from 'src/app/core/device-v2/sharing/invitation-expiry';
import { ShareDate } from 'src/app/core/model/data.model';
import { DeviceV2OwnerShares, DeviceV2PendingInvitation } from 'src/app/core/model/response.model';
import { AppVisibilityService } from 'src/app/core/services/app-visibility.service';
import { DataService } from 'src/app/core/services/data.service';
import { API } from '../../../configs/api.config';
import { DeviceV2SharingService, hasNewShareMember, leaveShareFailureReason, OwnerPollRetries, ownerGrantRemovals, ownerInvitationHistory, recentlyChangedGrant, reconcileOwnerShares } from 'src/app/core/services/device-v2-sharing.service';
import { DeviceV2ShareInvitationService, openDirectedInvitation } from 'src/app/core/services/device-v2-share-invitation.service';
import { PublicConsoleBookmarksService } from 'src/app/core/services/public-console-bookmarks.service';
import { NoticeService } from 'src/app/core/services/notice.service';
import { UserService } from 'src/app/core/services/user.service';
import { environment } from 'src/environments/environment';
import type { OwnerInvitationHistory } from '../device-share/device-share';

@Component({
  selector: 'app-share-manager',
  standalone: true,
  templateUrl: './share-manager.page.html',
  styleUrls: ['./share-manager.page.scss'],
  imports: [
    IonBackButton,
    IonButton,
    IonButtons,
    IonContent,
    IonHeader,
    IonRouterLinkWithHref,
    IonSpinner,
    IonTitle,
    IonToolbar,
    RouterModule,
    TranslatePipe,
    BDeviceImgComponent,
  ],
})

export class ShareManagerPage implements OnInit, OnDestroy {
  loaded = false;

  tab: 'sharing' | 'received' = 'sharing';
  private leaveOperation?: { deviceId: string; epoch: number; awaitingReceipt: boolean };
  private receivedError = '';
  protected readonly staleOwners = new Set<string>();
  private loadGeneration = 0;
  protected loading = false;
  private memberWatch?: Subscription;
  private memberCursor = 0;
  private activeOwnerTicks = 0;
  private activeOwnerCursor = 0;
  private recentOwnerCursor = 0;
  private readonly pollRetries = new OwnerPollRetries();
  private visibleOwners = new WeakSet<DeviceV2OwnerShares>();
  private ownerWake?: { current: () => boolean; remaining: Set<string>; loadGeneration: number };
  private receivedRead?: object;
  private receivedWake?: () => boolean;
  private receivedRetry?: { current: () => boolean; remaining: number };
  private receivedTicks = 0;
  private retiringReceivedCards = false;
  private receiveOnEntry = false;
  private entered = false;
  private pasteOpening?: object;
  private fromHome = false;
  private lastNavigationId?: number;
  private inboxItems: DeviceV2PendingInvitation[] = [];
  private expiryTimer?: ReturnType<typeof setTimeout>;
  private visibilitySubscription?: Subscription;

  get pendingInvitations(): DeviceV2PendingInvitation[] {
    const now = Date.now();
    return this.inboxItems.filter(item => !invitationPastDeadline(item, now));
  }

  set pendingInvitations(items: DeviceV2PendingInvitation[]) {
    this.inboxEpoch = this.dataService.sessionEpoch;
    this.inboxItems = items;
    this.scheduleInvitationExpiry();
  }

  invitationCursor: string | null = null;
  invitationsLoading = false;
  invitationError = '';
  private inboxGeneration = 0;
  private inboxEpoch = -1;
  private inboxPause = 0;
  private inboxWake?: () => boolean;
  private badgeCheck?: { current: () => boolean; remaining: number };
  private viewEpoch = 0;
  private visible = true;
  private pasteAlert?: HTMLIonAlertElement;
  private leaveAlert?: HTMLIonAlertElement;
  private deviceSubscription?: Subscription;
  private authSubscription?: Subscription;

  get authenticated(): boolean { return !!this.dataService.auth?.accessToken; }

  get loadError(): string {
    return this.tab === 'sharing' && this.staleOwners.size ? this.text('PARTIAL') : this.receivedError;
  }

  get defaultBackHref(): string {
    if (!this.authenticated) return '/login';
    return this.fromHome ? '/home/device' : '/home/profile';
  }

  get busyDeviceId(): string { return this.leaveOperation?.deviceId ?? ''; }

  get deviceDataDict() {
    return this.dataService.device?.dict ?? {};
  }

  get shareData(): ShareDate {
    return this.dataService.share;
  }

  get shareableDeviceList(): string[] {
    return (this.dataService.device?.list ?? []).filter(
      (deviceId) => !this.deviceDataDict[deviceId]?.config?.isShared,
    );
  }

  get receivedDevices() {
    return this.shareData.received;
  }

  constructor(
    private readonly sharing: DeviceV2SharingService,
    private readonly dataService: DataService,
    private readonly userService: UserService,
    private readonly alerts: AlertController,
    private readonly notices: NoticeService,
    private readonly invitation: DeviceV2ShareInvitationService,
    private readonly nav: NavController,
    readonly bookmarks: PublicConsoleBookmarksService,
    private readonly cd: ChangeDetectorRef,
    private readonly translate: TranslateService,
    private readonly router?: Router,
    private readonly visibility?: AppVisibilityService,
    private readonly zone?: NgZone,
  ) {
    this.readEntry();
  }

  private readEntry(): void {
    const nav = this.router?.currentNavigation?.() ?? this.router?.getCurrentNavigation?.()
      ?? this.router?.lastSuccessfulNavigation?.();
    if (!nav || nav.id === this.lastNavigationId || nav.trigger !== 'imperative') return;
    this.lastNavigationId = nav.id;
    const state = nav.extras.state;
    if (state?.['receiveShare'] !== true || state['backHref'] !== '/home/device') return;
    this.fromHome = true;
    this.receiveOnEntry = true;
    this.tab = 'received';
  }

  ngOnInit(): void {
    if (!this.authenticated) this.tab = 'received';
    this.visibilitySubscription = this.visibility?.active.subscribe(active => {
      if (!active) {
        this.inboxPause++;
        this.activeOwnerTicks = 0;
        this.receivedTicks = 0;
        this.inboxWake = undefined;
        this.badgeCheck = undefined;
        this.visibleOwners = new WeakSet();
        this.pollRetries.clear();
      }
      this.scheduleInvitationExpiry();
      if (active && this.visible) this.cd.markForCheck();
    });

    let sameSession = this.scopeSession();
    this.authSubscription = this.dataService.authDataChanged.subscribe(() => {
      if (!sameSession()) {
        const watching = !!this.memberWatch;
        this.stopMemberWatch();
        if (watching && this.visible) this.watchMembers();
        this.receiveOnEntry = false;
        this.closeDialogs();
        this.clearInbox();
        sameSession = this.scopeSession();
      }
      this.loadGeneration++;
      // A token renewal also emits authDataChanged without changing sessions.
      if (this.leaveOperation?.epoch !== this.dataService.sessionEpoch) this.leaveOperation = undefined;

      if (!this.authenticated) this.tab = 'received';

      if (this.visible) void this.loadShares();
      this.cd.markForCheck();
    });

    // The current value is a snapshot; the view entry owns the initial read.
    // Later catalog-load notifications still refresh the existing page.
    this.deviceSubscription = this.dataService.deviceDataLoader.pipe(skip(1)).subscribe((loaded) => {
      if (loaded && this.visible && !this.retiringReceivedCards) void this.loadShares();
    });
  }

  ngOnDestroy(): void {
    this.ionViewWillLeave();
    this.visibilitySubscription?.unsubscribe();
    this.deviceSubscription?.unsubscribe();
    this.authSubscription?.unsubscribe();
  }

  changeTab(tab: string): void {
    if ((tab !== 'sharing' && tab !== 'received') || this.tab === tab) return;
    this.tab = tab;
    this.activeOwnerTicks = 0;
    this.visibleOwners = new WeakSet();
    this.scheduleInvitationExpiry();
    // Keep unprocessed devices, but invalidate reads from the prior tab visit
    // even when the user switches back before a request finishes.
    if (this.ownerWake) this.ownerWake = { ...this.ownerWake, remaining: new Set(this.ownerWake.remaining) };
    this.resetReceivedRefresh();
    // The entry read includes both tabs, but a push received since it started
    // can invalidate its recipient snapshot even before the user switches tabs.
    if (tab === 'received') {
      if (!this.loading) void this.refreshReceived();
      else if (this.ownerWake?.loadGeneration === this.loadGeneration) void this.refreshReceived(this.ownerWake.current);
    }
  }

  ionViewWillEnter(): void {
    this.visible = true;
    this.readEntry();
    if (!this.authenticated) this.tab = 'received';
    this.scheduleInvitationExpiry();

    // Push and recovery notifications are not replayed after the transition.
    this.watchMembers();
    void this.bookmarks.load();
    void this.loadShares();
  }

  ionViewDidEnter(): void {
    if (!this.visible) return;
    this.entered = true;
    this.watchMembers();
    if (!this.receiveOnEntry) return;
    this.receiveOnEntry = false;
    void this.showAcceptInvitation();
  }

  // Both tabs show the inbox badge. Only the sharing tab shows owner counts.
  // Repaint at the nearest deadline without refreshing or resetting pagination.
  private scheduleInvitationExpiry(): void {
    clearTimeout(this.expiryTimer);
    this.expiryTimer = undefined;
    if (!this.visible || !this.authenticated || this.visibility?.active.value === false) return;
    const rows = this.tab === 'sharing'
      ? this.shareableDeviceList.flatMap(id => this.shareData.byDevice[id]?.invitations ?? []).concat(this.inboxItems)
      : this.inboxItems;
    const delay = nextInvitationExpiryDelay(rows);
    if (delay === undefined) return;
    const arm = () => setTimeout(() => {
      this.scheduleInvitationExpiry();
      this.cd.markForCheck();
    }, delay);
    this.expiryTimer = this.zone ? this.zone.runOutsideAngular(arm) : arm();
  }

  private watchMembers(): void {
    if (this.memberWatch) return;
    const current = this.scope();
    this.memberWatch = this.sharing.watchOwnerChanges((hint, active, reconnected) =>
      this.refreshMembers(hint, () => current() && active(), reconnected),
      () => current() && this.canRecoverReceived());
  }

  private stopMemberWatch(): void {
    this.memberWatch?.unsubscribe();
    this.memberWatch = undefined;
    this.memberCursor = 0;
    this.activeOwnerTicks = 0;
    this.activeOwnerCursor = 0;
    this.recentOwnerCursor = 0;
    this.receivedTicks = 0;
    this.visibleOwners = new WeakSet();
    this.pollRetries.clear();
    this.badgeCheck = undefined;
    this.ownerWake = undefined;
    this.staleOwners.clear();
    this.receivedError = '';
  }

  private async refreshMembers(hint: boolean, active: () => boolean, reconnected = false): Promise<void> {
    const current = this.scope();
    if (!current() || !active() || !this.authenticated || this.visibility?.active.value === false) return;
    const resumeId = reconnected && !hint ? this.pollRetries.resumeOnReconnect() : undefined;
    if (reconnected && !hint && this.tab === 'received') {
      if (this.canRecoverReceived()) await this.refreshReceived(active, 0);
      return;
    }
    if (reconnected && !hint && !resumeId) return;
    if (this.tab === 'received' && !hint) {
      const retry = this.receivedRetry;
      if (retry && retry.remaining > 0 && retry.current() && !this.loading && !this.invitationsLoading && !this.busyDeviceId) {
        await this.refreshReceived(active, retry.remaining - 1);
      } else if (this.receivedRead || !this.canCheckGrants() || !this.hasReceivedGrants()) {
        this.receivedTicks = 0;
      } else if (++this.receivedTicks >= 2 || this.receivedDevices.some(row => recentlyChangedGrant(row.share, Date.now()))) {
        // Only the grant directory needs checking. Keep the invitation list
        // and cursor, and return to every other tick after a recent change.
        await this.refreshReceived(active, 'grants-only');
      }
      return;
    }
    const ids = this.shareableDeviceList;
    const now = Date.now();
    const pending = ids.filter(id => this.shareData.byDevice[id]?.invitations?.some(
      item => item.state === 'pending' && !invitationPastDeadline(item, now)));
    const polling = new Set(pending);
    // A hint carries no device ID. Keep a single bounded sweep through visible
    // owners, including those without an invitation. Repeated hints coalesce.
    if (this.ownerWake && !this.ownerWake.current()) this.ownerWake = undefined;
    if (hint) {
      // Revisit pending links before unrelated devices on a new hint. Keep
      // unvisited pending devices ahead of those checked on the last tick.
      const queued = [...(this.ownerWake?.remaining ?? [])];
      const remaining = new Set([...queued.filter(id => polling.has(id)), ...pending, ...queued, ...ids]);
      this.ownerWake = { current: () => current() && active(), remaining, loadGeneration: this.loadGeneration };
    }
    // The same hint may describe an owner change while viewing received shares.
    // Queue it above, then defer owner reads until the sharing tab is visible.
    if (this.tab === 'received') {
      await this.refreshReceived(active);
      return;
    }
    // The badge is visible even without owned devices. Only a failed hint
    // gets two follow-ups on existing ticks, never an idle inbox poll.
    if (hint && environment.deployment.directedSharing) {
      const check = {
        current: (): boolean => this.badgeCheck === check && current() && active(),
        remaining: 2,
      };
      this.badgeCheck = check;
      void this.loadPendingInvitations(false, check.current);
    } else {
      const retry = this.badgeCheck;
      if (retry?.current() && !this.invitationsLoading && this.invitationError && retry.remaining > 0) {
        retry.remaining--;
        void this.loadPendingInvitations(false, retry.current);
      }
    }
    let wake = this.ownerWake;
    const generation = this.loadGeneration;
    const ready = () => current() && active() && generation === this.loadGeneration && this.authenticated
      && this.tab === 'sharing' && !this.loading && !this.busyDeviceId && !this.pasteOpening && !this.pasteAlert;
    if (!ready()) return;
    // One owner read per tick, even for an account with hundreds of devices.
    if (wake || this.staleOwners.size) {
      const visible = new Set(ids);
      if (wake) {
        for (const id of wake.remaining) if (!visible.has(id)) wake.remaining.delete(id);
        // A catalog reload can remove every owner still queued for this push.
        // Finish the sweep here so it cannot suppress all future active checks.
        if (!wake.remaining.size) {
          this.ownerWake = undefined;
          wake = undefined;
        }
      }
      for (const id of this.staleOwners) if (!visible.has(id)) {
        this.staleOwners.delete(id);
        this.pollRetries.clear(id);
        this.cd.markForCheck();
      }
    }
    // A missed leave/revocation has no pending invitation to poll. Rotate
    // one active-only device every fourth tick, never alongside a push sweep
    // or as an additional request. Keep the invitation cursor independent.
    const candidates: string[] = [], activeOnly: string[] = [];
    for (const id of ids) {
      if (polling.has(id) || this.pollRetries.due(id)) candidates.push(id);
      else if (!wake && this.activeShareCount(id) > 0) activeOnly.push(id);
    }
    const checkActive = activeOnly.length > 0 && ++this.activeOwnerTicks >= 4;
    if (!activeOnly.length || checkActive) this.activeOwnerTicks = 0;
    if (resumeId && !ids.includes(resumeId)) return;
    let id = resumeId ?? wake?.remaining.values().next().value ??
      (checkActive ? activeOnly[this.activeOwnerCursor++ % activeOnly.length] :
        candidates.length ? candidates[this.memberCursor++ % candidates.length] : undefined);
    // Only use an otherwise idle slot. Never displace an invitation, a retry,
    // a push sweep or the normal rotation through older active grants.
    if (!id) {
      const recent = activeOnly.filter(key => this.shareData.byDevice[key]?.shares.some(
        grant => recentlyChangedGrant(grant, now)));
      if (!recent.length) return;
      id = recent[this.recentOwnerCursor++ % recent.length];
    }
    const before = this.shareData.byDevice[id];
    const observed = this.visibleOwners;
    const applicable = () => ready() && this.visibleOwners === observed && this.ownerWake === wake && this.shareData.byDevice[id] === before
      && this.shareableDeviceList.includes(id);
    let result: DeviceV2OwnerShares;
    try {
      result = await this.sharing.listDevice(id);
    } catch (error) {
      if (!applicable()) return;
      // A failed device must not own the sweep forever. Give it the same two
      // follow-ups as an expiring invitation, interleaved with ordinary polls.
      const fromHint = wake?.remaining.delete(id);
      if (wake && !wake.remaining.size) this.ownerWake = undefined;
      this.pollRetries.failed(id, !!fromHint || polling.has(id),
        () => current() && active() && this.shareData.byDevice[id] === before);
      this.staleOwners.add(id);
      this.cd.markForCheck();
      throw error;
    }
    if (!applicable()) return;
    if (wake) {
      wake.remaining.delete(id);
      if (!wake.remaining.size) this.ownerWake = undefined;
    }
    const access = this.ownerSnapshot(result, before);
    this.staleOwners.delete(id);
    this.dataService.share = { ...this.shareData, byDevice: { ...this.shareData.byDevice, [id]: access } };
    this.scheduleInvitationExpiry();
    this.cd.markForCheck();
    if (hasNewShareMember(before, access)) this.announceMember(id);
  }

  private announceMember(id: string): void {
    const name = this.deviceDataDict[id]?.config?.customName || this.text('DEVICE');
    void this.notices.showToast(this.text('ACCEPTED', { name }));
  }

  private resetReceivedRefresh(): void {
    this.badgeCheck = undefined;
    this.receivedTicks = 0;
    this.receivedRead = undefined;
    this.receivedWake = undefined;
    this.receivedRetry = undefined;
  }

  private resumeReceivedRefresh(): void {
    if (!this.receivedWake || this.loading || this.invitationsLoading || this.receivedRead || this.busyDeviceId) return;
    const active = this.receivedWake;
    this.receivedWake = undefined;
    if (active()) void this.refreshReceived(active);
  }

  private receivedCardGrant(id: string): string | undefined {
    const card = this.deviceDataDict[id];
    return card?.config?.isShared ? card.data?.shareId : undefined;
  }

  private hasReceivedGrants(): boolean {
    // Another grant can disappear between the two reads. The directory may
    // already be empty while its home card still needs a second confirmation.
    return this.receivedDevices.length > 0 ||
      !!this.dataService.device?.list.some(id => this.receivedCardGrant(id));
  }

  private currentReceived(rows: ShareDate['received']): ShareDate['received'] {
    return rows.filter(item => item.share?.state !== 'revoked' &&
      !this.dataService.hasLeftShare(item.logicalDeviceId, item.share?.shareId));
  }

  // The gateway can omit a grant that changed while presence was read. Confirm
  // missing home cards once against a second full directory. Neither an
  // omission nor a failed confirmation is evidence that the recipient left.
  private async prepareReceivedUpdate(current: () => boolean): Promise<() => void> {
    const inventory = this.dataService.device;
    const before = this.receivedDevices;
    const cards = new Map<string, string>();
    for (const id of inventory.list) {
      const shareId = this.receivedCardGrant(id);
      if (shareId) cards.set(id, shareId);
    }
    const valid = () => current() && inventory === this.dataService.device && before === this.receivedDevices;
    const canApply = () => valid() && !this.receivedWake && this.visibility?.active.value !== false;
    const excludeVisible = (rows: ShareDate['received']) => {
      for (const row of rows) {
        const id = row.logicalDeviceId;
        if (row.share?.state !== 'revoked' || row.share.shareId !== cards.get(id)) {
          cards.delete(id);
        }
      }
    };
    const first = await this.sharing.listReceived();
    let rows = first;
    if (!valid()) return () => {};
    excludeVisible(rows);
    if (cards.size) {
      if (this.receivedWake || this.visibility?.active.value === false) return () => {};
      try {
        rows = await this.sharing.listReceived();
      } catch (error) {
        // Preserve membership, but don't keep command access just because
        // another card needs confirmation. Supply only read-only observations
        // to the same grant/version merge used by a successful pair of reads.
        if (canApply()) {
          const restrictions = this.currentReceived(first).filter(({ share }) =>
            share?.state === 'active' && share.role === 'viewer' && !share.canEditConsole);
          if (restrictions.length) {
            this.retiringReceivedCards = true;
            try { this.dataService.updateReceivedShareCards(before, restrictions); }
            finally { this.retiringReceivedCards = false; }
          }
        }
        throw error;
      }
      excludeVisible(rows);
    }
    // A full page read can still be waiting on its owner requests at this point.
    return () => {
      if (!canApply()) return;
      this.retiringReceivedCards = true;
      try {
        this.dataService.updateReceivedShareCards(this.currentReceived(rows),
          first === rows ? [] : this.currentReceived(first));
        for (const [id, shareId] of cards) {
          if (!current()) break;
          if (this.receivedCardGrant(id) === shareId) this.dataService.removeReceivedShareCard(id, shareId);
        }
      } finally { this.retiringReceivedCards = false; }
    };
  }

  private canCheckGrants(): boolean {
    return !this.loading && !this.invitationsLoading && !this.busyDeviceId && !this.receivedWake
      && !this.pasteOpening && !this.pasteAlert;
  }

  private canRecoverReceived(): boolean {
    const retry = this.receivedRetry;
    return retry?.remaining === 0 && retry.current() && !this.receivedRead && this.canCheckGrants()
      && !!(this.receivedError || this.invitationError);
  }

  // A push refreshes both endpoints. The slower grants-only check never
  // queues work behind a user action or consumes the inbox retry budget.
  private async refreshReceived(active: () => boolean = () => true, retries: number | 'grants-only' = 2): Promise<void> {
    const current = this.scope();
    const pause = this.inboxPause;
    const ready = () => current() && active() && this.authenticated && this.tab === 'received'
      && (retries !== 'grants-only' || (pause === this.inboxPause && this.canCheckGrants()));
    if (!ready()) return;
    this.receivedTicks = 0;
    if (this.loading || this.invitationsLoading || this.receivedRead || this.busyDeviceId) {
      this.receivedWake = ready;
      return;
    }
    // A grants-only check cannot settle an outstanding inbox failure.
    if (retries !== 'grants-only') this.receivedRetry = undefined;
    const request = this.receivedRead = {};
    const valid = () => this.receivedRead === request && ready();
    const invitations = retries === 'grants-only' ? undefined : this.loadPendingInvitations(false, valid);
    let failed = false;
    try {
      const apply = await this.prepareReceivedUpdate(valid);
      if (!valid()) return;
      apply();
      this.receivedError = '';
      this.cd.markForCheck();
    } catch {
      failed = true;
      if (valid() && !this.receivedError) {
        this.receivedError = this.text('RECEIVED_FAILED');
        this.cd.markForCheck();
      }
    } finally {
      await invitations;
      if (this.receivedRead === request) {
        if (typeof retries === 'number' && ready() && (failed || this.invitationError)) {
          // Zero stops periodic retries. An empty directory has no grants to
          // poll, so retain the failed visit for a subsequent online event.
          this.receivedRetry = { current: ready, remaining: retries };
        }
        this.receivedRead = undefined;
        this.resumeReceivedRefresh();
      }
    }
  }

  ionViewWillLeave(): void {
    this.entered = false;
    this.visible = false;
    this.resetReceivedRefresh();
    this.stopMemberWatch();
    this.receiveOnEntry = false;
    this.closeDialogs();
    this.viewEpoch++;
    this.loadGeneration++;
    this.clearInbox();
    // Ionic can cache this page. Leaving cancels a dialog, not a sent DELETE.
    if (!this.leaveOperation?.awaitingReceipt) this.leaveOperation = undefined;
  }

  private closeDialogs(): void {
    this.pasteOpening = undefined;
    if (this.leaveAlert) void this.leaveAlert.dismiss().catch(() => undefined);
    this.leaveAlert = undefined;
    if (this.pasteAlert) void this.pasteAlert.dismiss().catch(() => undefined);
    this.pasteAlert = undefined;
  }

  private scopeSession(): () => boolean {
    const epoch = this.dataService.sessionEpoch, account = this.dataService.auth?.uuid, authority = API.BASE_URL;
    const authenticated = this.authenticated;
    return () => this.dataService.sessionEpoch === epoch && account === this.dataService.auth?.uuid
      && authority === API.BASE_URL && authenticated === this.authenticated;
  }

  private scope(): () => boolean {
    const view = this.viewEpoch, sameSession = this.scopeSession();
    return () => this.visible && this.viewEpoch === view && sameSession();
  }

  login(): void {
    void this.nav.navigateForward('/login', { queryParams: { returnSharing: '1' } });
  }

  async removePublicDevice(deviceId: string, region: ServiceRegion): Promise<void> {
    try {
      await this.bookmarks.remove(deviceId, region);
    } catch {
      await this.notices.showToast(this.text('REMOVE_FAILED'));
    }
  }

  async openPendingInvitation(invitationId: string): Promise<void> {
    const foreground = () => this.visibility?.active.value !== false;
    if (!environment.deployment.directedSharing || !this.visible || !this.authenticated
      || this.pasteOpening || this.pasteAlert || !foreground()
      || this.inboxEpoch !== this.dataService.sessionEpoch
      || !this.pendingInvitations.some(item => item.invitationId === invitationId)) return;
    const current = this.scope();
    const outcome = await openDirectedInvitation(this.invitation, invitationId,
      () => this.nav.navigateForward('/share-invitation'));
    if (outcome === 'cancelled' && current() && foreground()) {
      void this.notices.showToast(this.text('INVITE_OPEN_FAILED'));
    }
  }

  private clearInbox(): void {
    this.inboxGeneration++;
    this.inboxWake = undefined;
    this.pendingInvitations = [];
    this.invitationCursor = null;
    this.invitationError = '';
    this.invitationsLoading = false;
  }

  async loadPendingInvitations(more = false, current = this.scope()): Promise<void> {
    if (!environment.deployment.directedSharing || this.visibility?.active.value === false || !current()) return;
    if (this.inboxEpoch !== this.dataService.sessionEpoch) this.clearInbox();
    if (!this.dataService.auth?.uuid || (more && (!this.invitationCursor || this.invitationsLoading))) return;
    if (this.badgeCheck?.current !== current) this.badgeCheck = undefined;
    if (this.invitationsLoading) {
      this.inboxWake = current;
      return;
    }

    const epoch = this.dataService.sessionEpoch, generation = ++this.inboxGeneration;
    const pause = this.inboxPause;
    const valid = () => current() && epoch === this.dataService.sessionEpoch && generation === this.inboxGeneration
      && pause === this.inboxPause && !this.inboxWake?.() && !this.receivedWake?.();
    const cursor = more ? this.invitationCursor! : undefined;

    this.invitationsLoading = true; this.invitationError = '';

    try {
      const page = await this.sharing.listPendingInvitations(cursor);

      if (!valid()) return;

      this.pendingInvitations = more
        ? [...new Map([...this.inboxItems, ...page.items].map(item => [item.invitationId, item])).values()]
        : page.items;

      this.invitationCursor = page.nextCursor;
      if (this.badgeCheck?.current === current) this.badgeCheck = undefined;
    } catch {
      if (valid()) {
        this.invitationError = this.text('INVITES_FAILED');
        if (this.badgeCheck?.current === current && !this.badgeCheck.remaining) this.badgeCheck = undefined;
      }
    } finally {
      if (epoch === this.dataService.sessionEpoch && generation === this.inboxGeneration) {
        this.invitationsLoading = false;
        // Coalesce overlapping hints. A queued recipient refresh already
        // fetches the same first page when switching tabs.
        const wake = this.inboxWake;
        this.inboxWake = undefined;
        this.cd.markForCheck();
        if (wake?.() && !this.receivedWake?.()) void this.loadPendingInvitations(false, wake);
        this.resumeReceivedRefresh();
      }
    }
  }

  activeShareCount(deviceId: string): number {
    return this.shareData.byDevice[deviceId]?.shares.filter(
      (share) => share.state === 'active',
    ).length ?? 0;
  }

  pendingShareCount(deviceId: string): number {
    const now = Date.now();
    return this.shareData.byDevice[deviceId]?.invitations?.filter(
      (item) => item.state === 'pending' && !invitationPastDeadline(item, now),
    ).length ?? 0;
  }

  private text(key: string, params?: Record<string, string>): string {
    return this.translate.instant('SHARE_OVERVIEW.' + key, params);
  }

  roleLabel(role: 'viewer' | 'operator'): string {
    return role === 'operator' ? this.text('CONTROL') : this.text('READ_ONLY');
  }

  private pastePageActive(): boolean {
    return this.entered && this.visible && !document.hidden && !!this.visibility?.active.value
      && this.router?.url?.split(/[?#]/, 1)[0] === '/share-manager' && !this.router.currentNavigation?.()
      && this.authenticated && !!this.dataService.auth?.uuid && this.dataService.isAuthCommitted;
  }

  // A real paste carries its own data. Do not read the system clipboard on
  // entry/resume, or consume text intended for an editor or another Ionic view.
  @HostListener('document:paste', ['$event'])
  async onSharePaste(event: ClipboardEvent): Promise<void> {
    if (!event.isTrusted || event.defaultPrevented || !this.pastePageActive() || this.pasteOpening
      || this.pasteAlert || this.leaveAlert || this.busyDeviceId || this.invitation.hasPending) return;
    const path = event.composedPath?.() ?? [];
    if ([event.target, document.activeElement, ...path].some(node => node instanceof HTMLElement &&
      (node.isContentEditable || node.closest('input,textarea,select,ion-input,ion-textarea,ion-searchbar,[role="textbox"],[contenteditable]:not([contenteditable="false"])')))) return;
    if (document.querySelector('ion-modal:not(.overlay-hidden),ion-alert:not(.overlay-hidden),ion-action-sheet:not(.overlay-hidden),ion-popover:not(.overlay-hidden),ion-loading:not(.overlay-hidden),dialog[open]')) return;

    let link: PastedShare | null;
    try {
      const data = event.clipboardData;
      link = pastedShare(data?.getData('text/plain') || data?.getData('Text'), environment.consoleWebBaseUrl);
    } catch { return; } // Some WebViews deny access even on a paste event.
    if (!link) return;
    event.preventDefault();
    const current = this.scope(), pause = this.inboxPause;
    const attempt = this.pasteOpening = {};
    try {
      await this.previewShare(link, () => current() && pause === this.inboxPause && this.pastePageActive());
    } finally {
      if (this.pasteOpening === attempt) this.pasteOpening = undefined;
    }
  }

  private async previewShare(link: PastedShare, active: () => boolean): Promise<boolean> {
    if (link.kind === 'console' && !environment.deployment.consoleLinks) {
      void this.notices.showToast(consoleLinkUnavailable);
      return false;
    }
    try {
      if (link.kind === 'console'
        ? await this.nav.navigateForward(['/s', link.token])
        : await openPastedInvitation(this.invitation, this.nav, link.code, 'manual')) return true;
    } catch { /* A cancelled transition can be retried by the user. */ }
    if (active()) void this.notices.showToast(this.text('CHANGED'));
    return false;
  }

  async showAcceptInvitation(): Promise<void> {
    if (!this.visible || this.pasteAlert || this.pasteOpening || this.busyDeviceId) return;
    const attempt = this.pasteOpening = {};
    try {
      // Login can open sharing again while the anonymous invitation is still
      // reserved. Resume it without putting its code in the route or replacing it.
      const pending = !this.dataService.auth && this.invitation.code ? this.invitation.state() : undefined;
      if (pending?.phase === 'login') {
        const current = this.scope();
        const foreground = () => this.visibility?.active.value !== false;
        if (!foreground()) return;
        try {
          if (await this.nav.navigateForward('/share-invitation')) return;
        } catch { /* Keep the reservation for an explicit retry. */ }
        if (current() && foreground() && this.invitation.state() === pending) {
          void this.notices.showToast(this.text('INVITE_OPEN_FAILED'));
        }
        return;
      }
      await this.presentInvitationDialog();
    } finally {
      if (this.pasteOpening === attempt) this.pasteOpening = undefined;
    }
  }

  private async presentInvitationDialog(): Promise<void> {
    const current = this.scope();
    let opening = false;
    let closing = false;
    const active = (): boolean => !closing && this.pasteAlert === alert && current() && this.visibility?.active.value !== false;
    const preview = async (value: unknown, source: 'paste' | 'button'): Promise<boolean> => {
      if (!active() || opening) return false;
      const link = (source === 'paste' ? pastedShare : enteredShare)(value, environment.consoleWebBaseUrl);
      if (!link) {
        if (source === 'button') void this.notices.showToast(this.text('INVALID'));
        return false;
      }
      opening = true;
      try {
        if (!await this.previewShare(link, active)) return false;
        // Ionic dismisses on a successful button click, but not on input.
        if (source === 'paste' && this.pasteAlert === alert && !closing) await alert.dismiss().catch(() => undefined);
        return true;
      } finally { opening = false; }
    };

    // Some older WebViews omit inputType. Only pair the paste with the
    // following input in this turn, and parse the field after insertion.
    let pasteTurn: ReturnType<typeof setTimeout> | undefined;
    const clearPaste = () => { clearTimeout(pasteTurn); pasteTurn = undefined; };
    const onPaste = (event: ClipboardEvent) => {
      if (!active() || event.defaultPrevented) return;
      clearPaste();
      pasteTurn = setTimeout(clearPaste, 0);
    };
    const onInput = (event: InputEvent) => {
      const paste = event.inputType === 'insertFromPaste' || pasteTurn !== undefined;
      clearPaste();
      if (!paste || event.isComposing || event.defaultPrevented || !(event.target instanceof HTMLInputElement)) return;
      const value = event.target.value;
      const open = () => preview(value, 'paste');
      return this.zone ? this.zone.run(open) : open();
    };
    const alert = await this.alerts.create({
      header: this.text('PASTE'),
      message: this.text('PERMISSIONS'),
      inputs: [{ name: 'code', type: 'text', placeholder: this.text('PLACEHOLDER'), attributes: { onPaste, onInput } }],
      buttons: [
        { text: this.text('CANCEL'), role: 'cancel' },
        { text: this.text('OPEN'), handler: (data: { code?: string }) => preview(data.code, 'button') },
      ],
    });

    if (!current()) { alert.remove(); return; }
    this.pasteAlert = alert;
    void alert.onWillDismiss?.().then(() => { closing = true; clearPaste(); });
    await alert.present();
    if (!current()) await alert.dismiss().catch(() => undefined);
    else void alert.onDidDismiss().then(() => { if (this.pasteAlert === alert) this.pasteAlert = undefined; });
  }

  async leaveShare(logicalDeviceId: string, shareId: string): Promise<void> {
    if (this.busyDeviceId || this.pasteOpening || this.pasteAlert || !this.visible
      || !this.authenticated || !this.dataService.auth.uuid) return;

    const current = this.scope();
    const epoch = this.dataService.sessionEpoch, account = this.dataService.auth.uuid, authority = API.BASE_URL;
    const matching = () => this.receivedDevices.find(item => item.logicalDeviceId === logicalDeviceId
      && item.share?.shareId === shareId && item.share.state === 'active');
    const item = matching();
    if (!shareId || !item) {
      await this.notices.showToast(this.text('CHANGED'));
      return;
    }
    const operation = { deviceId: logicalDeviceId, epoch, awaitingReceipt: false };
    this.leaveOperation = operation;

    try {
      const dialog = await this.alerts.create({
        header: this.text('LEAVE_TITLE'),
        subHeader: item.name,
        message: this.text('LEAVE_MESSAGE'),
        buttons: [{ text: this.text('CANCEL'), role: 'cancel' }, { text: this.text('LEAVE_CONFIRM'), role: 'confirm' }],
      });
      if (!current()) { dialog.remove(); return; }
      this.leaveAlert = dialog;
      await dialog.present();
      if (!current()) { await dialog.dismiss(); return; }
      const { role } = await dialog.onDidDismiss();
      if (this.leaveAlert !== dialog || !current() || !this.authenticated || role !== 'confirm') return;
      this.leaveAlert = undefined;
      if (!matching()) {
        await this.notices.showToast(this.text('CHANGED'));
        return;
      }

      operation.awaitingReceipt = true;
      const result = await this.sharing.leaveShare(logicalDeviceId, shareId);
      operation.awaitingReceipt = false;
      if (epoch !== this.dataService.sessionEpoch || !this.authenticated
        || account !== this.dataService.auth.uuid || authority !== API.BASE_URL) return;
      if (result.share.state !== 'revoked' || result.share.shareId !== shareId) throw new Error('share-leave-unconfirmed');

      // The server has already removed this grant. An earlier list must
      // not restore it, and a failed refresh must not prompt another DELETE.
      const stillDisplayed = matching();
      if (current() && stillDisplayed) {
        this.loadGeneration++;
        this.loading = false;
      }
      this.dataService.forgetReceivedShare(logicalDeviceId, shareId);
      if (!current() || !stillDisplayed) return;
      this.cd.markForCheck();
      const refreshed = await this.userService.getAllInfo().catch(() => false);
      if (!current()) return;

      const stale = !refreshed || !!this.dataService.deviceLoadError?.value;
      const key = result.realtimeRefreshPending
        ? (stale ? 'LEFT_PENDING_STALE' : 'LEFT_PENDING')
        : (stale ? 'LEFT_STALE' : 'LEFT');
      await this.notices.showToast(this.text(key));
    } catch (error) {
      if (current()) await this.notices.showToast(this.text(leaveShareFailureReason(error)));
    } finally {
      if (this.leaveOperation === operation) {
        this.leaveAlert = undefined;
        this.leaveOperation = undefined;
        this.resumeReceivedRefresh();
        if (this.visible) this.cd.markForCheck();
      }
    }
  }

  private ownerSnapshot(next: DeviceV2OwnerShares, before?: DeviceV2OwnerShares): DeviceV2OwnerShares {
    const history = ownerGrantRemovals(this.dataService);
    const removed = history.get(next.logicalDeviceId) ?? new Map<string, number>();
    const snapshot = reconcileOwnerShares(next, before, removed, ownerInvitationHistory(this.dataService, next.logicalDeviceId).closed);
    if (this.visible && this.tab === 'sharing' && this.visibility?.active.value !== false) {
      this.visibleOwners.add(snapshot);
    }
    this.pollRetries.clear(next.logicalDeviceId);
    if (removed.size) history.set(next.logicalDeviceId, removed);
    else history.delete(next.logicalDeviceId);
    return snapshot;
  }

  async retryShares(): Promise<void> {
    if (!this.loading && this.visible && this.authenticated) await this.loadShares(this.tab === 'sharing');
  }

  async loadShares(manual = false): Promise<void> {
    this.resetReceivedRefresh();
    const generation = ++this.loadGeneration, epoch = this.dataService.sessionEpoch;
    const sameSession = this.scopeSession(), pause = this.inboxPause;
    const current = () => sameSession() && (!manual || (this.visible && this.inboxPause === pause &&
      this.visibility?.active.value !== false));

    if (!this.authenticated) {
      this.loading = false;
      this.loaded = true;
      this.receivedError = '';
      this.staleOwners.clear();

      this.cd.markForCheck();

      return;
    }

    this.loading = true;
    void this.loadPendingInvitations();

    const wake = this.ownerWake;
    const initial = { ...this.shareData.byDevice };
    const observed = this.visibleOwners;
    const owners = this.shareableDeviceList;

    try {
      const [received, ...ownerShares] = await Promise.allSettled([
        this.prepareReceivedUpdate(() => generation === this.loadGeneration && current()),
        ...owners.map((deviceId) => this.sharing.listDevice(deviceId)),
      ]);

      if (generation !== this.loadGeneration || !current()) return;

      // A detached invitation cancellation may confirm a claim while the
      // initial directory is loading. Reread only that owner's snapshot once.
      const canConfirm = () => this.visible && this.tab === 'sharing' && this.visibleOwners === observed
        && this.inboxPause === pause && this.visibility?.active.value !== false && !this.busyDeviceId;
      const claims: { index: number; id: string; snapshot: DeviceV2OwnerShares }[] = [];
      if (canConfirm()) {
        owners.forEach((id, index) => {
          const snapshot = this.shareData.byDevice[id];
          if (!initial[id] || !snapshot || initial[id] === snapshot) return;
          const history: OwnerInvitationHistory = ownerInvitationHistory(this.dataService, id);
          if (history.acceptedReplacements?.get(initial[id]) === snapshot && this.shareableDeviceList.includes(id)) {
            claims.push({ index, id, snapshot });
          }
        });
      }
      if (claims.length) {
        const reads = await Promise.allSettled(claims.map(({ id }) => this.sharing.listDevice(id)));
        if (generation !== this.loadGeneration || !current()) return;
        if (canConfirm()) claims.forEach(({ index, id, snapshot }, i) => {
          initial[id] = snapshot;
          ownerShares[index] = reads[i];
        });
      }

      const visible = new Set(this.shareableDeviceList);
      for (const id of this.staleOwners) if (!visible.has(id)) this.staleOwners.delete(id);
      const byDevice = { ...this.shareData.byDevice };
      let joined: string | undefined;
      ownerShares.forEach((result, i) => {
        const id = owners[i];
        if (!visible.has(id) || initial[id] !== byDevice[id]) return;
        if (result.status === 'rejected') {
          this.staleOwners.add(id);
          return;
        }
        byDevice[id] = this.ownerSnapshot(result.value, initial[id]);
        // A session renewal may confirm a new member before the push sweep.
        // Compare only against an owner read shown during this foreground visit.
        const shown = observed === this.visibleOwners && observed.has(initial[id]);
        if (!joined && (manual || shown) && hasNewShareMember(initial[id], byDevice[id])) joined = id;
        this.staleOwners.delete(id);
        // A newer push replaces the sweep and must still get its own read.
        if (wake && this.ownerWake === wake) wake.remaining.delete(id);
      });
      if (wake && this.ownerWake === wake && !wake.remaining.size) this.ownerWake = undefined;
      this.dataService.share = { ...this.shareData, byDevice };
      if (joined && this.tab === 'sharing') this.announceMember(joined);
      if (received.status === 'fulfilled' && !this.receivedWake?.()) received.value();
      this.receivedError = received.status === 'rejected' ? this.text('PARTIAL') : '';
    } finally {
      if (generation === this.loadGeneration && epoch === this.dataService.sessionEpoch) {
        this.loading = false;
        this.loaded = true;
        this.scheduleInvitationExpiry();

        this.cd.markForCheck();
        this.resumeReceivedRefresh();
      }
    }
  }
}
