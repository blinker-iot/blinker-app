import {
  ChangeDetectionStrategy,
  Component,
  OnDestroy,
  OnInit,
  signal,
} from '@angular/core';

import { NavigationEnd, Router } from '@angular/router';
import { IonicModule, NavController } from '@ionic/angular';
import { TranslatePipe, TranslateService } from '@ngx-translate/core';
import {
  catchError, combineLatest, distinctUntilChanged, EMPTY, filter, map,
  startWith, Subject, Subscription, switchMap,
} from 'rxjs';
import { AppVisibilityService } from '../../../core/services/app-visibility.service';
import { DataService } from '../../../core/services/data.service';
import { accountHint } from '../../../core/model/account-hint';
import { DeviceV2SharingService } from '../../../core/services/device-v2-sharing.service';
import { UpdateService } from '../../../core/services/update.service';
import { createVersionLabel } from '../../../core/services/app-version-label';
import { AuthService } from '../../../core/services/auth.service';
import { UserService } from '../../../core/services/user.service';
import { MessageService } from '../../../sections/message/message.service';
import { MenuListComponent } from '../../../core/components/menu-list/menu-list';
import { createProfileMenuGroups } from './profile-menu.config';
import { environment } from 'src/environments/environment';
import { profileEntitlements } from './profile-entitlements';
import { profileReceivedDeviceCount } from './profile-sharing';

@Component({
  selector: 'app-tab-profile',
  templateUrl: 'tab-profile.html',
  styleUrls: ['tab-profile.scss'],
  standalone: true,
  changeDetection: ChangeDetectionStrategy.Eager,
  imports: [
    IonicModule,
    TranslatePipe,
    MenuListComponent,
  ],
})
export class TabProfileComponent implements OnInit, OnDestroy {
  readonly messagesAvailable = environment.deployment.messages;
  private readonly versionLabel = createVersionLabel();
  refreshingAccount = false;
  private failedAccountEpoch: number | null = null;
  private readonly ownedSharedDeviceCount = signal<number | null>(null);
  private readonly sharingRefresh = new Subject<void>();
  private sharingSummarySubscription?: Subscription;

  get menuGroups() {
    return createProfileMenuGroups(
      {
        roomNum: this.roomNum,
        receivedDeviceNum: this.receivedDeviceNum,
        ownedSharedDeviceCount: this.ownedSharedDeviceCount(),
        currentVersion: this.currentVersion,
        showNewVersion: this.showNewVersion,
      },
      (key, params) => this.translate.instant(key, params)
    );
  }

  get user() {
    return this.dataService.user;
  }

  get userName() {
    return (
      this.user?.username ||
      this.translate.instant('PROFILE.DEFAULT_USER_NAME')
    );
  }

  get avatar() {
    return this.user?.avatar || '';
  }

  get contactHint(): string {
    return accountHint(this.user, this.dataService.auth?.uuid)?.contact ?? '';
  }

  get accountEntitlements() {
    return profileEntitlements(this.user, this.dataService.ownedDeviceCount);
  }

  get deviceQuotaLabel(): string {
    const { limit, used } = this.accountEntitlements;
    const key = limit === -1
      ? used === null ? 'DEVICE_QUOTA_UNLIMITED' : 'DEVICE_QUOTA_UNLIMITED_COUNT'
      : limit === null
        ? used === null ? 'DEVICE_QUOTA_UNKNOWN' : 'DEVICE_QUOTA_USAGE'
        : used === null ? 'DEVICE_QUOTA_LIMIT' : 'DEVICE_QUOTA_COUNT';
    return this.translate.instant(`PROFILE.${key}`, { used, limit });
  }

  get showAccountRefreshFailure(): boolean {
    return this.failedAccountEpoch === this.dataService.sessionEpoch
      || (!!this.user?.id && (!!this.dataService.userLoadError.value
        || !!this.dataService.deviceLoadError.value));
  }

  get roomNum() {
    return this.dataService.room?.list?.length ?? 0;
  }

  get receivedDeviceNum(): number | null {
    const count = this.dataService.ownedDeviceCount;
    const available = !!this.dataService.auth && count !== null && Number.isSafeInteger(count) && count >= 0
      && this.dataService.userLoadError?.value === null
      && this.dataService.deviceLoadError?.value === null
      && this.dataService.configLoadError?.value === null;
    return profileReceivedDeviceCount(this.dataService.share?.received, available);
  }

  get showNewVersion() {
    return this.updateService.hasNewVersion;
  }

  get currentVersion() {
    return this.versionLabel(this.updateService.currentVersion || '—');
  }

  get unreadMessageCount(): number {
    return this.messageService.unreadTotal;
  }

  get unreadMessageBadge(): string {
    return this.unreadMessageCount > 99
      ? '99+'
      : String(this.unreadMessageCount);
  }

  get showUnreadMessageBadge(): boolean {
    return !this.messageService.unreadUnavailable && this.unreadMessageCount > 0;
  }

  get messageButtonLabel(): string {
    if (this.messageService.unreadUnavailable) return '消息中心，未读数暂不可用';
    return this.unreadMessageCount > 0
      ? `消息中心，${this.unreadMessageCount}条未读`
      : '消息中心，暂无未读消息';
  }

  constructor(
    private dataService: DataService,
    private updateService: UpdateService,
    private authService: AuthService,
    private translate: TranslateService,
    private navController: NavController,
    private messageService: MessageService,
    private userService: UserService,
    private sharing: DeviceV2SharingService,
    private router: Router,
    private visibility: AppVisibilityService,
  ) {}

  ngOnInit(): void {
    void this.messageService.init().catch(() => undefined);

    // Returning from a root-level page can reuse this nested Ionic tab without
    // entering its own outlet again. The final router URL covers both paths.
    const profileRoute = this.router.events.pipe(
      filter((event): event is NavigationEnd => event instanceof NavigationEnd),
      map(event => event.urlAfterRedirects),
      startWith(this.router.url),
      map(url => url.split(/[?#]/, 1)[0] === '/home/profile'),
    );
    const profileVisible = combineLatest([profileRoute, this.visibility.active]).pipe(
      map(([onProfile, foreground]) => onProfile && foreground),
      distinctUntilChanged(),
    );
    const account = this.dataService.authDataChanged.pipe(
      startWith(undefined),
      map(() => ({
        epoch: this.dataService.sessionEpoch,
        uuid: this.dataService.auth?.uuid,
        authenticated: !!this.dataService.auth?.accessToken,
      })),
      distinctUntilChanged((a, b) => a.epoch === b.epoch
        && a.uuid === b.uuid && a.authenticated === b.authenticated),
    );
    this.sharingSummarySubscription = combineLatest([
      profileVisible, account, this.sharingRefresh.pipe(startWith(undefined)),
    ]).pipe(
      switchMap(([visible, session]) => {
        this.ownedSharedDeviceCount.set(null);
        if (!visible || !session.authenticated) return EMPTY;
        return this.sharing.getOwnedSharedDeviceCount().pipe(catchError(() => EMPTY));
      }),
    ).subscribe(count => this.ownedSharedDeviceCount.set(count));
  }

  ngOnDestroy(): void {
    this.sharingSummarySubscription?.unsubscribe();
  }

  async refreshAccount(): Promise<void> {
    if (this.refreshingAccount || !this.dataService.auth) return;
    this.refreshingAccount = true;
    this.failedAccountEpoch = null;
    const epoch = this.dataService.sessionEpoch;
    this.sharingRefresh.next();
    try {
      const loaded = await this.userService.getAllInfo();
      if (epoch === this.dataService.sessionEpoch && !loaded) this.failedAccountEpoch = epoch;
    } catch {
      if (epoch === this.dataService.sessionEpoch) this.failedAccountEpoch = epoch;
    } finally {
      this.refreshingAccount = false;
    }
  }

  goto(page?: string) {
    if (!page) return;
    void this.navController.navigateForward(page);
  }

  logout() {
    this.authService.logout();
  }
}
