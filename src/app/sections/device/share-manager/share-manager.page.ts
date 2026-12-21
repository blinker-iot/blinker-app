import { parseConsoleLink } from '../../../core/services/device-console.service';
import { ServiceRegion } from '../../../configs/service-region.config';
import { ChangeDetectorRef, Component, OnDestroy, OnInit } from '@angular/core';
import { RouterModule } from '@angular/router';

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
import { TranslatePipe } from '@ngx-translate/core';
import { skip, Subscription } from 'rxjs';
import { BDeviceImgComponent } from 'src/app/core/components/b-device-img/b-device-img.component';
import { ShareDate } from 'src/app/core/model/data.model';
import { DeviceV2PendingInvitation } from 'src/app/core/model/response.model';
import { DataService } from 'src/app/core/services/data.service';
import { API } from '../../../configs/api.config';
import { DeviceV2SharingService, leaveShareFailure } from 'src/app/core/services/device-v2-sharing.service';
import { DeviceV2ShareInvitationService } from 'src/app/core/services/device-v2-share-invitation.service';
import { PublicConsoleBookmarksService } from 'src/app/core/services/public-console-bookmarks.service';
import { NoticeService } from 'src/app/core/services/notice.service';
import { UserService } from 'src/app/core/services/user.service';
import { environment } from 'src/environments/environment';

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
  loadError = '';
  private loadGeneration = 0;
  pendingInvitations: DeviceV2PendingInvitation[] = [];

  invitationCursor: string | null = null;
  invitationsLoading = false;
  invitationError = '';
  private inboxGeneration = 0;
  private inboxEpoch = -1;
  private viewEpoch = 0;
  private visible = true;
  private pasteAlert?: HTMLIonAlertElement;
  private leaveAlert?: HTMLIonAlertElement;
  private deviceSubscription?: Subscription;
  private authSubscription?: Subscription;

  get authenticated(): boolean { return !!this.dataService.auth?.accessToken; }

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
  ) {}

  ngOnInit(): void {
    if (!this.authenticated) this.tab = 'received';

    this.authSubscription = this.dataService.authDataChanged.subscribe(() => {
      this.closeDialogs();
      this.clearInbox();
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
      if (loaded && this.visible) void this.loadShares();
    });
  }

  ngOnDestroy(): void {
    this.ionViewWillLeave();
    this.deviceSubscription?.unsubscribe();
    this.authSubscription?.unsubscribe();
  }

  changeTab(tab: string): void {
    if (tab === 'sharing' || tab === 'received') this.tab = tab;
  }

  ionViewWillEnter(): void {
    this.visible = true;
    if (!this.authenticated) this.tab = 'received';

    void this.bookmarks.load();
    void this.loadShares();
  }

  ionViewWillLeave(): void {
    this.visible = false;
    this.closeDialogs();
    this.viewEpoch++;
    this.loadGeneration++;
    this.clearInbox();
    // Ionic can cache this page. Leaving cancels a dialog, not a sent DELETE.
    if (!this.leaveOperation?.awaitingReceipt) this.leaveOperation = undefined;
  }

  private closeDialogs(): void {
    if (this.leaveAlert) void this.leaveAlert.dismiss().catch(() => undefined);
    this.leaveAlert = undefined;
    if (this.pasteAlert) void this.pasteAlert.dismiss().catch(() => undefined);
    this.pasteAlert = undefined;
  }

  private scope(): () => boolean {
    const epoch = this.dataService.sessionEpoch, view = this.viewEpoch;
    const account = this.dataService.auth?.uuid, authority = API.BASE_URL;
    return () => this.visible && this.viewEpoch === view && this.dataService.sessionEpoch === epoch
      && account === this.dataService.auth?.uuid && authority === API.BASE_URL;
  }

  login(): void {
    void this.nav.navigateForward('/login', { queryParams: { returnSharing: '1' } });
  }

  async removePublicDevice(deviceId: string, region: ServiceRegion): Promise<void> {
    try {
      await this.bookmarks.remove(deviceId, region);
    } catch {
      await this.notices.showToast('未能移除本机设备，请重试');
    }
  }

  openPendingInvitation(invitationId: string): void {
    if (!environment.deployment.directedSharing) return;
    if (this.invitation.stageDirected(invitationId)) void this.nav.navigateForward('/share-invitation');
  }

  private clearInbox(): void {
    this.inboxGeneration++;

    this.inboxEpoch = this.dataService.sessionEpoch;
    this.pendingInvitations = [];
    this.invitationCursor = null;
    this.invitationError = '';
    this.invitationsLoading = false;
  }

  async loadPendingInvitations(more = false): Promise<void> {
    if (!environment.deployment.directedSharing) return;
    if (this.inboxEpoch !== this.dataService.sessionEpoch) this.clearInbox();
    if (!this.dataService.auth?.uuid || (more && (!this.invitationCursor || this.invitationsLoading))) return;

    const epoch = this.dataService.sessionEpoch, generation = ++this.inboxGeneration;
    const cursor = more ? this.invitationCursor! : undefined;

    this.invitationsLoading = true; this.invitationError = '';

    try {
      const page = await this.sharing.listPendingInvitations(cursor);

      if (epoch !== this.dataService.sessionEpoch || generation !== this.inboxGeneration) return;

      this.pendingInvitations = more
        ? [...new Map([...this.pendingInvitations, ...page.items].map(item => [item.invitationId, item])).values()]
        : page.items;

      this.invitationCursor = page.nextCursor;
    } catch {
      if (epoch === this.dataService.sessionEpoch && generation === this.inboxGeneration) {
        this.invitationError = '待处理邀请暂未刷新，请重试';
      }
    } finally {
      if (epoch === this.dataService.sessionEpoch && generation === this.inboxGeneration) {
        this.invitationsLoading = false;

        this.cd.markForCheck();
      }
    }
  }

  activeShareCount(deviceId: string): number {
    return this.shareData.byDevice[deviceId]?.shares.filter(
      (share) => share.state === 'active',
    ).length ?? 0;
  }

  roleLabel(role: 'viewer' | 'operator'): string {
    return role === 'operator' ? '可控制' : '仅查看';
  }

  async showAcceptInvitation(): Promise<void> {
    const current = this.scope();
    const alert = await this.alerts.create({
      header: '粘贴分享链接',
      message: '控制台链接可直接查看；成员邀请需核对权限后接受。',
      inputs: [{ name: 'code', type: 'text', placeholder: '分享链接或邀请码' }],
      buttons: [
        { text: '取消', role: 'cancel' },
        {
          text: '打开',
          handler: (data: { code?: string }) => {
            if (!current()) return;
            const consoleToken = parseConsoleLink(data.code);

            if (consoleToken) { void this.nav.navigateForward('/s/' + consoleToken); return true; }

            if (!this.invitation.stage(data.code ?? '')) {
              void this.notices.showToast('分享链接或邀请码格式无效');

              return false;
            }

            void this.nav.navigateForward(['/share-invitation', this.invitation.code]);

            return true;
          },
        },
      ],
    });

    if (!current()) { alert.remove(); return; }
    this.pasteAlert = alert;
    await alert.present();
    if (!current()) await alert.dismiss().catch(() => undefined);
    else void alert.onDidDismiss().then(() => { if (this.pasteAlert === alert) this.pasteAlert = undefined; });
  }

  async leaveShare(logicalDeviceId: string, shareId: string): Promise<void> {
    if (this.busyDeviceId || !this.visible || !this.authenticated || !this.dataService.auth.uuid) return;

    const current = this.scope();
    const epoch = this.dataService.sessionEpoch, account = this.dataService.auth.uuid, authority = API.BASE_URL;
    const matching = () => this.receivedDevices.find(item => item.logicalDeviceId === logicalDeviceId
      && item.share?.shareId === shareId && item.share.state === 'active');
    const item = matching();
    if (!shareId || !item) {
      await this.notices.showToast('设备共享已变更，请刷新列表后重新确认');
      return;
    }
    const operation = { deviceId: logicalDeviceId, epoch, awaitingReceipt: false };
    this.leaveOperation = operation;

    try {
      const dialog = await this.alerts.create({
        header: '确认退出分享',
        subHeader: item.name,
        message: '退出后，你将失去该设备的分享权限',
        buttons: [{ text: '取消', role: 'cancel' }, { text: '退出分享', role: 'confirm' }],
      });
      if (!current()) { dialog.remove(); return; }
      this.leaveAlert = dialog;
      await dialog.present();
      if (!current()) { await dialog.dismiss(); return; }
      const { role } = await dialog.onDidDismiss();
      if (this.leaveAlert !== dialog || !current() || !this.authenticated || role !== 'confirm') return;
      this.leaveAlert = undefined;
      if (!matching()) {
        await this.notices.showToast('设备共享已变更，请刷新列表后重新确认');
        return;
      }

      operation.awaitingReceipt = true;
      const result = await this.sharing.leaveShare(logicalDeviceId, shareId);
      operation.awaitingReceipt = false;
      if (epoch !== this.dataService.sessionEpoch || !this.authenticated
        || account !== this.dataService.auth.uuid || authority !== API.BASE_URL) return;
      if (result.share.state !== 'revoked' || result.share.shareId !== shareId) throw new Error('退出共享未确认');

      // The server has already removed this grant. An earlier list must
      // not restore it, and a failed refresh must not prompt another DELETE.
      const stillDisplayed = matching();
      if (current() && stillDisplayed) this.loadGeneration++;
      this.dataService.forgetReceivedShare(logicalDeviceId, shareId);
      if (!current() || !stillDisplayed) return;
      this.cd.markForCheck();
      const refreshed = await this.userService.getAllInfo().catch(() => false);
      if (!current()) return;

      const message = result.realtimeRefreshPending ? '已退出分享，通信权限同步中' : '已退出分享';
      await this.notices.showToast(refreshed && !this.dataService.deviceLoadError?.value
        ? message : message + '，设备列表暂未刷新');
    } catch (error) {
      if (current()) await this.notices.showToast(leaveShareFailure(error));
    } finally {
      if (this.leaveOperation === operation) {
        this.leaveAlert = undefined;
        this.leaveOperation = undefined;
        if (this.visible) this.cd.markForCheck();
      }
    }
  }

  async loadShares(): Promise<void> {
    const generation = ++this.loadGeneration, epoch = this.dataService.sessionEpoch;

    if (!this.authenticated) {
      this.loaded = true;
      this.loadError = '';

      this.cd.markForCheck();

      return;
    }

    void this.loadPendingInvitations();

    this.loadError = '';
    const initial = this.shareData.byDevice;

    try {
      const [received, ...ownerShares] = await Promise.allSettled([
        this.sharing.listReceived(),
        ...this.shareableDeviceList.map((deviceId) => this.sharing.listDevice(deviceId)),
      ]);

      if (generation !== this.loadGeneration || epoch !== this.dataService.sessionEpoch) return;

      this.dataService.share = {
        received: received.status === 'fulfilled' ? received.value.filter(item => item.share?.state !== 'revoked' &&
          !this.dataService.hasLeftShare(item.logicalDeviceId, item.share?.shareId)) : this.shareData.received,
        byDevice: { ...this.shareData.byDevice, ...Object.fromEntries(ownerShares.flatMap(result =>
          result.status === 'fulfilled' && initial[result.value.logicalDeviceId] === this.shareData.byDevice[result.value.logicalDeviceId]
            ? [[result.value.logicalDeviceId, result.value]] : [])) },
      };

      if ([received, ...ownerShares].some(result => result.status === 'rejected')) {
        this.loadError = '部分分享信息暂未刷新，请重试';
      }
    } finally {
      if (generation === this.loadGeneration && epoch === this.dataService.sessionEpoch) {
        this.loaded = true;

        this.cd.markForCheck();
      }
    }
  }
}
