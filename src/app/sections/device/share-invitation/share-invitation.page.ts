import { Component, signal } from '@angular/core';
import { DatePipe } from '@angular/common';
import { ActivatedRoute, Router } from '@angular/router';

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
import type { DeviceV2ShareMutation } from 'src/app/core/model/response.model';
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
  ],
  templateUrl: './share-invitation.page.html',
  styleUrls: ['./share-invitation.page.scss'],
})

export class ShareInvitationPage {
  private readonly entry = signal<{ result: DeviceV2ShareMutation; error?: string } | null>(null);
  private leavingForLogin = false;
  private visit: object | null = {};

  get opening(): boolean {
    const entry = this.entry();
    return !!entry && !entry.error && entry.result === this.invitation.state().result;
  }

  get openError(): string {
    const entry = this.entry();
    return entry && entry.result === this.invitation.state().result ? entry.error ?? '' : '';
  }

  constructor(public readonly invitation: DeviceV2ShareInvitationService,
    private readonly users: UserService, private readonly data: DataService, private readonly nav: NavController,
    private readonly route: ActivatedRoute, private readonly router: Router) {}

  ionViewWillEnter(): void {
    this.visit = {};
    this.leavingForLogin = false;

    const code = this.route.snapshot.paramMap.get('code');

    if (code && !this.invitation.stage(code)) this.invitation.clear();
    else void this.invitation.refresh();
  }

  ionViewWillLeave(): void {
    // Stop automatic entry as soon as the user goes back. The acceptance or
    // catalog read can finish while Ionic is still animating the transition.
    this.visit = null;
    this.entry.set(null);
  }

  ionViewDidLeave(): void {
    this.ionViewWillLeave();
    // An outgoing Ionic page must not clear a new invitation opened during its transition.
    if (!this.leavingForLogin && !/^\/share-invitation(?:\/|\?|$)/.test(this.router.url)) this.invitation.clear();
  }

  login(): void {
    this.leavingForLogin = true;

    void this.nav.navigateForward('/login', { queryParams: { returnInvitation: this.invitation.code } });
  }

  cancel(): void {
    this.invitation.clear();
    void this.nav.navigateBack('/share-manager');
  }

  async accept(): Promise<void> {
    const visit = this.visit;
    if (!visit) return;
    const { preview } = this.invitation.state();
    const epoch = this.data.sessionEpoch;
    await this.invitation.accept();

    const view = this.invitation.state();
    if (visit === this.visit && epoch === this.data.sessionEpoch && view.preview === preview && view.result?.share.state === 'active') {
      await this.openDevice();
    }
  }

  async openDevice(): Promise<void> {
    const result = this.invitation.state().result;

    if (!this.visit || this.opening || result?.share.state !== 'active') return;

    const entry = { result };
    this.entry.set(entry);
    const epoch = this.data.sessionEpoch;
    const current = () => this.entry() === entry && epoch === this.data.sessionEpoch &&
      this.invitation.state().result === result;
    let error = '';

    try {
      const loaded = await this.users.getAllInfo();

      if (!current()) return;

      // A successful profile refresh can leave an older device catalog in memory.
      if (!loaded || this.data.deviceLoadError.value) {
        error = '分享已领取，设备列表暂未刷新，请重试进入';
        return;
      }

      const { logicalDeviceId, share } = result;
      const card = this.data.getDevice(logicalDeviceId);
      const grant = this.data.share.received.find(item => item.logicalDeviceId === logicalDeviceId)?.share;
      if (!card?.config?.isShared || card.data?.shareId !== share.shareId || grant?.state !== 'active' ||
          grant.shareId !== share.shareId || !Number.isSafeInteger(grant.version) || grant.version < share.version) {
        error = '暂未确认这次分享的权限，请重试或到“分享给我”查看';
        return;
      }

      const entered = await this.nav.navigateForward(['/device', logicalDeviceId]);
      if (!entered) error = '分享已领取，暂时无法进入设备，请重试';
      else if (current()) this.invitation.clear();
    } catch {
      error = '分享已领取，暂时无法进入设备，请重试';
    } finally {
      if (this.entry() === entry) this.entry.set(current() && error ? { result, error } : null);
    }
  }
}
