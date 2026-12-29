import { ChangeDetectorRef, Component, DoCheck, NgZone, OnDestroy, OnInit, signal } from '@angular/core';
import { DatePipe } from '@angular/common';
import { ActivatedRoute, Router } from '@angular/router';
import { TranslatePipe } from '@ngx-translate/core';
import { Subscription } from 'rxjs';

import {
  IonBackButton,
  IonButton,
  IonButtons,
  IonContent,
  IonHeader,
  IonSpinner,
  IonTitle,
  IonToolbar,
  NavController,
} from '@ionic/angular/standalone';
import { DeviceV2ShareInvitationService } from 'src/app/core/services/device-v2-share-invitation.service';
import { invitationPastDeadline, nextInvitationExpiryDelay } from 'src/app/core/device-v2/sharing/invitation-expiry';
import type { DeviceV2SharePreview } from 'src/app/core/model/response.model';
import { AppVisibilityService } from 'src/app/core/services/app-visibility.service';
import { DataService } from 'src/app/core/services/data.service';
import { UserService } from 'src/app/core/services/user.service';

@Component({
  selector: 'app-share-invitation',
  imports: [
    IonBackButton,
    IonButton,
    IonButtons,
    IonContent,
    IonHeader,
    IonSpinner,
    IonTitle,
    IonToolbar,
    DatePipe,
    TranslatePipe,
  ],
  templateUrl: './share-invitation.page.html',
  styleUrls: ['./share-invitation.page.scss'],
})

export class ShareInvitationPage implements OnInit, DoCheck, OnDestroy {
  private readonly entry = signal<{ view: ReturnType<DeviceV2ShareInvitationService['state']>; error?: string } | null>(null);
  private leavingForLogin = false;
  private cancelling?: object;
  private visit: object | null = {};
  private watching?: DeviceV2SharePreview;
  private expiryTimer?: ReturnType<typeof setTimeout>;
  private visibilitySubscription?: Subscription;
  private finishRecheck?: (resume?: boolean) => void;

  get previewExpired(): boolean {
    const { phase, preview } = this.invitation.state();
    return phase === 'preview' && preview?.state === 'pending' && invitationPastDeadline(preview);
  }

  get opening(): boolean {
    const entry = this.entry();
    return !!entry && !entry.error && entry.view === this.invitation.state();
  }

  get openError(): string {
    const entry = this.entry();
    return entry && entry.view === this.invitation.state() ? entry.error ?? '' : '';
  }

  constructor(public readonly invitation: DeviceV2ShareInvitationService,
    private readonly users: UserService, private readonly data: DataService, private readonly nav: NavController,
    private readonly route: ActivatedRoute, private readonly router: Router,
    private readonly visibility?: AppVisibilityService, private readonly cd?: ChangeDetectorRef,
    private readonly zone?: NgZone) {}

  ngOnInit(): void {
    let paused: { visit: object; epoch: number; preview: DeviceV2SharePreview } | undefined;
    this.visibilitySubscription = this.visibility?.active.subscribe(async active => {
      this.stopWatching();
      const { phase, preview } = this.invitation.state();
      if (!active) {
        this.finishRecheck?.();
        this.finishRecheck = undefined;
        paused = this.visit && phase === 'preview' && preview
          ? { visit: this.visit, epoch: this.data.sessionEpoch, preview } : undefined;
        if (paused && !this.opening && !this.previewExpired && !this.route.snapshot.paramMap.get('code') &&
            (paused.preview.state === 'pending' || paused.preview.currentShare?.state === 'active')) {
          this.finishRecheck = this.invitation.holdNativeLinkUntilRecheck();
        }
        return;
      }
      const previous = paused;
      paused = undefined;
      if (!this.visit) return;
      this.cd?.markForCheck();
      if (!previous) return;
      // Only recheck the preview that was actually backgrounded. Never
      // interrupt a newer link, a decision or the directory check on entry.
      const finish = this.finishRecheck;
      let resume = false;
      try {
        if (previous.visit !== this.visit || previous.epoch !== this.data.sessionEpoch ||
            phase !== 'preview' || !preview || previous.preview !== preview || this.opening) return;
        if (!this.previewExpired && (preview.state === 'pending' || (preview.state === 'accepted' && preview.currentShare?.state === 'active'))) {
          await this.invitation.refresh();
        }
        resume = true;
      } finally {
        finish?.(resume);
        if (this.finishRecheck === finish) this.finishRecheck = undefined;
      }
    });
  }

  ngDoCheck(): void {
    const { phase, preview } = this.invitation.state();
    const target = this.visit && this.visibility?.active.value !== false && phase === 'preview'
      && preview?.state === 'pending' ? preview : undefined;
    if (target === this.watching) return;
    this.stopWatching();
    if (!target) return;
    this.watching = target;
    const delay = nextInvitationExpiryDelay([target]);
    if (delay === undefined) return;
    const arm = () => setTimeout(() => {
      this.watching = undefined;
      this.cd?.markForCheck();
    }, delay);
    this.expiryTimer = this.zone ? this.zone.runOutsideAngular(arm) : arm();
  }

  private stopWatching(): void {
    clearTimeout(this.expiryTimer);
    this.expiryTimer = undefined;
    this.watching = undefined;
  }

  ngOnDestroy(): void {
    this.cancelling = undefined;
    this.visibilitySubscription?.unsubscribe();
    this.ionViewWillLeave();
  }

  ionViewWillEnter(): void {
    this.visit = {};
    this.cancelling = undefined;
    this.leavingForLogin = false;

    const code = this.route.snapshot.paramMap.get('code');

    if (code && !this.invitation.stage(code)) this.invitation.clear();
    else void this.invitation.refresh();
  }

  ionViewWillLeave(): void {
    // Stop automatic entry as soon as the user goes back. The acceptance or
    // catalog read can finish while Ionic is still animating the transition.
    this.visit = null;
    this.finishRecheck?.();
    this.finishRecheck = undefined;
    this.stopWatching();
    this.entry.set(null);
  }

  ionViewDidLeave(): void {
    this.ionViewWillLeave();
    // An outgoing Ionic page must not clear a new invitation opened during its transition.
    if (!this.cancelling && !this.leavingForLogin && !/^\/share-invitation(?:\/|\?|$)/.test(this.router.url)) this.invitation.clear();
  }

  async login(): Promise<void> {
    const visit = this.visit;
    if (!visit || this.leavingForLogin) return;
    this.leavingForLogin = true;
    let opened = false;
    try {
      // A pasted invitation resumes via the in-memory pending flow. Preserve
      // the explicit return parameter only for a pre-existing code route.
      opened = this.route.snapshot.paramMap.get('code')
        ? await this.nav.navigateForward('/login', { queryParams: { returnInvitation: this.invitation.code } })
        : await this.nav.navigateForward('/login');
    } catch { /* The user can retry from the still-visible invitation. */ }
    finally {
      if (!opened && this.visit === visit) this.leavingForLogin = false;
    }
  }

  async cancel(): Promise<void> {
    const visit = this.visit;
    if (!visit || this.cancelling || this.leavingForLogin) return;
    this.cancelling = visit;
    this.ionViewWillLeave();
    this.invitation.clear();
    const cleared = this.invitation.state();
    try {
      if (await this.nav.navigateBack('/share-manager')) return;
    } catch { /* A failed return leaves the manual back action available. */ }
    // Never revive an outgoing view over a newer invitation or page visit.
    if (this.cancelling === visit && this.visit === null && this.invitation.state() === cleared) {
      this.cancelling = undefined;
      this.visit = visit;
    }
  }

  async decline(): Promise<void> {
    if (!this.visit || this.opening || this.previewExpired) return;
    await this.invitation.decline();
  }

  async accept(): Promise<void> {
    const visit = this.visit;
    if (!visit || this.opening || this.previewExpired) return;
    const { preview } = this.invitation.state();
    if (preview?.state === 'accepted') return this.openDevice();
    const epoch = this.data.sessionEpoch;
    await this.invitation.accept();

    const view = this.invitation.state();
    if (visit === this.visit && epoch === this.data.sessionEpoch && view.preview === preview && view.result?.share.state === 'active') {
      await this.openDevice();
    }
  }

  async openDevice(): Promise<void> {
    const view = this.invitation.state();
    if (!this.visit || this.opening || this.previewExpired) return;
    // Opening an existing grant must never consume the pending invitation.
    // Both paths recheck the same grant against the refreshed directory.
    const target = view.phase === 'accepted' ? view.result
      : view.phase === 'preview' && (view.preview?.state === 'pending' || view.preview?.state === 'accepted')
        ? { logicalDeviceId: view.preview.logicalDeviceId, share: view.preview.currentShare } : null;
    if (target?.share?.state !== 'active') return;
    const { logicalDeviceId, share } = target;
    const entry = { view };
    this.entry.set(entry);
    const epoch = this.data.sessionEpoch;
    const current = () => this.entry() === entry && epoch === this.data.sessionEpoch &&
      this.invitation.state() === view;
    let error = '';

    try {
      const loaded = await this.users.getAllInfo();

      if (!current()) return;

      // A successful profile refresh can leave an older device catalog in memory.
      if (!loaded || this.data.deviceLoadError.value) {
        error = '分享已领取，设备列表暂未刷新，请重试进入';
        return;
      }

      const card = this.data.getDevice(logicalDeviceId);
      const grant = this.data.share.received.find(item => item.logicalDeviceId === logicalDeviceId)?.share;
      if (!card?.config?.isShared || card.data?.shareId !== share.shareId || grant?.state !== 'active' ||
          grant.shareId !== share.shareId || !Number.isSafeInteger(grant.version) || grant.version < share.version) {
        error = '暂未确认这次分享的权限，请重试或到“分享给我”查看';
        return;
      }

      // Once inside the device, Back should skip the consumed invitation.
      // Replacing this entry also works when the preview came from a pasted link.
      const entered = await this.nav.navigateForward(['/device', logicalDeviceId], { replaceUrl: true });
      if (!entered) error = '分享已领取，暂时无法进入设备，请重试';
      else if (current()) this.invitation.clear();
    } catch {
      error = '分享已领取，暂时无法进入设备，请重试';
    } finally {
      if (this.entry() === entry) this.entry.set(current() && error
        ? { view, error: view.phase === 'preview' ? 'SHARE_OVERVIEW.INVITE_OPEN_FAILED' : error }
        : null);
    }
  }
}
