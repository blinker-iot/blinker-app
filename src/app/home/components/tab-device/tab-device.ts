import { NgTemplateOutlet } from '@angular/common';
import {
  ChangeDetectionStrategy,
  ChangeDetectorRef,
  Component,
  DestroyRef,
  ElementRef,
  EventEmitter,
  Input,
  Injector,
  HostListener,
  OnInit,
  Output,
  ViewChild,
} from '@angular/core';

import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { AlertController, IonicModule, NavController, Platform } from '@ionic/angular';
import { NavigationEnd, Router, RouterModule } from '@angular/router';
import { TranslatePipe } from '@ngx-translate/core';
import { BehaviorSubject, combineLatest, distinctUntilChanged, filter, map, merge, of, switchMap } from 'rxjs';
import { RoomListComponent } from '../room-list/room-list';
import { LegacyImportCards } from './legacy-import-cards';
import { LegacyCardIndex } from '../deviceblock-list/legacy-card-index';
import { DeviceblockZone } from '../deviceblock-zone/deviceblock-zone';
import { DataService } from '../../../core/services/data.service';
import { homeCardStyle } from '../../../core/services/home-card-style';
import { DeviceV2ShareInvitationService } from '../../../core/services/device-v2-share-invitation.service';
import {
  consoleLinkUnavailable, openPastedInvitation, pastedShare, readPastedShare, type PastedShare,
} from '../../../core/services/share-paste';
import { UserService } from '../../../core/services/user.service';
import { wiFiProvCloudBoundary } from '../../../core/device-v2/provisioning/wifiprov-cloud-boundary';
import { DeviceUiPort } from '../../../core/device-v2/device-ui.port';
import { BlePresenceRefresh } from '../../../core/device-v2/ble-direct/presence-refresh';
import { AppVisibilityService } from '../../../core/services/app-visibility.service';
import { API } from '../../../configs/api.config';
import { DeviceCardEditor } from '../../device-card-editor.service';
import { DeviceCardSettingsPanel } from '../device-card-settings/device-card-settings';
import { DeviceCardControl } from '../../device-card-control.service';
import { environment } from 'src/environments/environment';

@Component({
  selector: 'app-tab-device',
  templateUrl: 'tab-device.html',
  styleUrls: ['tab-device.scss'],
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  providers: [DeviceCardEditor, DeviceCardControl, LegacyCardIndex],
  host: {
    '[class.card-editing]': 'cardEditor.editing()',
    '[class.card-editor-error]': '!!cardEditor.error()',
  },
  imports: [
    IonicModule,
    NgTemplateOutlet,
    RouterModule,
    TranslatePipe,
    RoomListComponent,
    DeviceblockZone,
    LegacyImportCards,
    DeviceCardSettingsPanel,
  ],
})

export class TabDeviceComponent implements OnInit {
  readonly homeCardStyle = homeCardStyle;
  readonly messagesAvailable = environment.deployment.messages;
  private _roomid = -1;
  private addMenuLayoutFrame?: number;
  private readonly presenceRefresh: BlePresenceRefresh;
  private readonly homeVisible = new BehaviorSubject(false);
  private inventoryVisit = 0;
  private bleEnabled: boolean | null = null;
  private exitDecision?: Promise<boolean>;
  private discardAlert?: HTMLIonAlertElement;

  @ViewChild('deviceAddMenuTrigger', { read: ElementRef })
  private deviceAddMenuTrigger?: ElementRef<HTMLElement>;

  @ViewChild('deviceAddMenu', { read: ElementRef })
  private deviceAddMenu?: ElementRef<HTMLIonPopoverElement>;

  @Input()
  set roomid(roomid: number) {
    if (this.cardEditor.editing()) return;
    if (roomid !== this._roomid) this.cardControls?.stop();
    this._roomid = roomid;
  }

  get roomid() {
    return this._roomid;
  }

  @Output() roomidChange = new EventEmitter<number>();

  get includeImports(): boolean {
    // Keep one account-bound source while the room slides change. Only the
    // All slide projects it, including on a cancelled swipe back from a room.
    return !!this.dataService.auth?.accessToken && !this.cardEditor.editing();
  }

  get deviceNum() {
    return this.dataService.device?.list?.length || 0;
  }

  retrying = false;
  private retryFailed = false;

  get inventoryBlocked(): boolean {
    // A denied or empty inventory can have a generic reload button without
    // any eligible Presence target. The network boundary still applies.
    return wiFiProvCloudBoundary.blocked || this.deviceUi.inventoryCloudPause === 'blocked';
  }

  get inventoryNotice(): string {
    const data = this.dataService;
    if (!data.auth?.uuid || this.cardEditor.editing()) return '';
    if (this.inventoryBlocked) return '配网连接尚未关闭，云端连接已暂停。';
    if (this.retrying) return '正在更新设备列表…';
    const failure = data.userLoadError?.value ?? data.deviceLoadError?.value;
    if (failure || this.retryFailed) {
      const error = (failure ?? {}) as { httpStatus?: number; status?: number };
      if ([401, 403].includes(error.httpStatus ?? error.status ?? 0)) {
        return '暂时无法验证云端访问权限，请检查当前账号。';
      }
      return this.deviceNum ? '列表未能更新，仍可查看已有设备。' : '暂时无法获取设备列表，请检查网络后重试。';
    }
    if (this.deviceUi.inventoryCloudPause === 'released') return '云端连接已暂停，重新加载可更新设备状态。';
    if (data.configLoadError?.value) {
      const gap = this.users?.inventoryGap?.source;
      if (gap === 'received') return '共享设备列表暂未更新。';
      if (gap === 'regions') return '设备区域暂未更新。';
      return '部分区域或共享信息未能更新。';
    }
    if (data.ownedDeviceCount === null) {
      if (this.deviceNum) return '当前显示上次获取的设备列表。';
      return '还未获取设备列表，请检查连接后重新加载。';
    }
    return '';
  }

  async retryInventory(): Promise<void> {
    if (!this.users || !this.dataService.auth?.uuid || this.cardEditor.editing() || this.retrying || this.inventoryBlocked
      || !this.homeVisible.value || !this.visibility.active.value) return;
    const epoch = this.dataService.sessionEpoch;
    this.retrying = true;
    this.retryFailed = false;
    this.cd.markForCheck();
    try {
      await this.users.getAllInfo();
    } catch {
      if (this.dataService.sessionEpoch === epoch) this.retryFailed = true;
    } finally {
      this.retrying = false;
      this.cd.markForCheck();
    }
  }

  constructor(
    private dataService: DataService,
    private router: Router,
    private navController: NavController,
    private deviceUi: DeviceUiPort,
    private cd: ChangeDetectorRef,
    private destroyRef: DestroyRef,
    private visibility: AppVisibilityService,
    public readonly cardEditor: DeviceCardEditor,
    private readonly alerts: AlertController,
    platform: Platform,
    readonly cardControls?: DeviceCardControl,
    private readonly users?: UserService,
    private readonly injector?: Injector,
  ) {
    this.destroyRef.onDestroy(wiFiProvCloudBoundary.subscribe(() => this.cd.markForCheck()));
    this.presenceRefresh = new BlePresenceRefresh((ids, signal) => this.deviceUi.refreshBlePresence(ids, signal));
    this.destroyRef.onDestroy(() => {
      this.presenceRefresh.close();
      this.cardControls?.setVisible(false);
      this.cardEditor.setActive(false);
      this.cardEditor.cancel();
      void this.discardAlert?.dismiss(undefined, 'cancel');
      if (typeof this.addMenuLayoutFrame !== 'undefined') {
        window.cancelAnimationFrame(this.addMenuLayoutFrame);
      }
    });
    const back = platform.backButton.subscribeWithPriority(10000, processNext => {
      if (!this.homeVisible.value || !this.cardEditor.active() || !this.cardEditor.editing()) {
        processNext();
        return;
      }

      if (this.cardEditor.settingsId()) this.cardEditor.closeSettings();
      else if (this.discardAlert) void this.discardAlert.dismiss(undefined, 'cancel');
      else void this.canDeactivate();
    });
    this.destroyRef.onDestroy(() => back.unsubscribe());
  }

  ngOnInit() {
    // Only the Android compatibility build lists local device modules.
    // Fetch them in parallel here without executing the device route.
    const hints = typeof document !== 'undefined' &&
      document.head?.querySelector<HTMLMetaElement>('meta[name="blinker-device-modules"]');
    if (hints) {
      hints.remove();
      for (const name of hints.content.split(' ')) {
        if (!/^chunk-[A-Z0-9_-]+\.js$/.test(name)) continue;
        const link = document.createElement('link');
        link.rel = 'modulepreload';
        link.href = name;
        document.head.appendChild(link);
      }
    }
    this.homeVisible.next(this.router.url.split(/[?#]/, 1)[0] === '/home/device');
    this.dataService.userDataLoader
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe(() => {
        this.cardEditor.refresh();
        if (this._roomid >= (this.dataService.room?.list?.length ?? 0)) {
          this.onRoomidChange(-1);
        }

        this.cd.markForCheck();
      });

    this.router.events
      .pipe(
        filter((event): event is NavigationEnd => event instanceof NavigationEnd),
        takeUntilDestroyed(this.destroyRef)
      )
      .subscribe((event) => {
        const visible = event.urlAfterRedirects.split(/[?#]/, 1)[0] === '/home/device';

        this.homeVisible.next(visible);
        if (!visible) {
          this.cardEditor.cancel();
          void this.discardAlert?.dismiss(undefined, 'cancel');
        }
        this.refreshPresenceDemand();
      });
    merge(this.visibility.active, this.dataService.authDataChanged, this.dataService.deviceDataLoader)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe(() => {
        this.cardEditor.refresh();
        this.refreshPresenceDemand();
        this.retryFailed = false;
        this.cd.markForCheck();
      });
    combineLatest([this.homeVisible, this.visibility.active])
      .pipe(map(([home, active]) => home && active), distinctUntilChanged(), takeUntilDestroyed(this.destroyRef))
      .subscribe(visible => {
        this.cardEditor.setActive(visible);
        this.cardControls?.setVisible(visible);
        // A notification can open the inbox before the first home visit.
        // Startup and recent successful reads are deduplicated by UserService.
        const visit = ++this.inventoryVisit;
        if (!visible || (visit === 1 && !this.dataService.initCompleted?.value)
          || !this.users?.refreshInventoryOnReturn) return;
        const current = this.inventoryGuard(visit);
        if (current()) void this.users.refreshInventoryOnReturn(current).catch(() => undefined);
      });
    let recovery: ReturnType<typeof setTimeout> | undefined;
    this.destroyRef.onDestroy(() => clearTimeout(recovery));
    const scheduleRecovery = (cause: unknown) => {
      this.cd.markForCheck();
      const gap = this.users?.inventoryGap;
      if (!gap?.retryable) { clearTimeout(recovery); return; }
      if (!cause || gap.cause !== cause) return;
      clearTimeout(recovery);
      const current = this.inventoryGuard(this.inventoryVisit);
      if (!current()) return;
      recovery = setTimeout(() => {
        if (current()) void this.users?.recoverInventoryGap(cause, current).catch(() => undefined);
      }, 3000);
    };
    for (const source of [this.dataService.userLoadError, this.dataService.deviceLoadError, this.dataService.configLoadError]) {
      source?.pipe(takeUntilDestroyed(this.destroyRef)).subscribe(scheduleRecovery);
    }
    combineLatest([this.homeVisible, this.visibility.active])
      .pipe(
        map(([home, active]) => home && active),
        distinctUntilChanged(),
        switchMap(visible => visible ? this.deviceUi.watchBleAdapterEnabled() : of(null)),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe(enabled => { this.bleEnabled = enabled; this.refreshPresenceDemand(); });
  }

  private inventoryGuard(visit: number): () => boolean {
    const generation = this.cardEditor.generation();
    const epoch = this.dataService.sessionEpoch;
    return () => visit === this.inventoryVisit && !this.destroyRef.destroyed
      && this.homeVisible.value && this.visibility.active.value && epoch === this.dataService.sessionEpoch
      && generation === this.cardEditor.generation() && !this.cardEditor.editing()
      && !this.retrying && !this.inventoryBlocked && !this.deviceUi.inventoryCloudPause;
  }

  private refreshPresenceDemand(): void {
    const auth = this.dataService.auth;
    const enabled = this.homeVisible.value && this.visibility.active.value && this.bleEnabled === true
      && this.dataService.deviceDataLoader.value && !!auth?.uuid;
    this.presenceRefresh.setDemand(enabled
      ? `${API.BASE_URL}\0${auth!.uuid}\0${this.dataService.sessionEpoch}` : undefined,
      this.dataService.device?.list ?? []);
  }

  onRoomidChange(value: number) {
    if (this.cardEditor.editing()) return;
    if (value !== this._roomid) this.cardControls?.stop();
    this._roomid = value;

    this.roomidChange.emit(value);
    this.cd.markForCheck();
  }

  async canDeactivate(): Promise<boolean> {
    if (this.cardEditor.saving()) return false;
    if (!this.cardEditor.editing()) return true;
    if (!this.cardEditor.dirty()) {
      this.cardEditor.cancel();
      return true;
    }
    if (!this.exitDecision) {
      this.exitDecision = this.confirmDiscard().catch(() => false).finally(() => { this.exitDecision = undefined; });
    }

    return this.exitDecision;
  }

  private async confirmDiscard(): Promise<boolean> {
    const epoch = this.dataService.sessionEpoch;
    const generation = this.cardEditor.generation();
    const stale = () => epoch !== this.dataService.sessionEpoch || generation !== this.cardEditor.generation();
    const alert = await this.alerts.create({
      header: '放弃未保存的卡片修改？',
      message: '已保存的卡片大小和顺序不会改变。',
      buttons: [{ text: '继续编辑', role: 'cancel' }, { text: '放弃修改', role: 'destructive' }],
    });

    this.discardAlert = alert;
    try {
      if (stale()) {
        alert.remove();
        return !this.cardEditor.editing();
      }
      await alert.present();
      if (stale()) {
        await alert.dismiss();
        return !this.cardEditor.editing();
      }
      const discard = (await alert.onDidDismiss()).role === 'destructive';
      if (stale()) return !this.cardEditor.editing();
      if (discard) this.cardEditor.cancel();
      return discard;
    } finally {
      if (this.discardAlert === alert) this.discardAlert = undefined;
    }
  }

  private openingAddPage = false;

  @HostListener('document:paste', ['$event'])
  onSharePaste(event: ClipboardEvent): void {
    // Never take a paste intended for an input, editor, modal or another tab.
    if (!event.isTrusted || event.defaultPrevented || this.openingAddPage
      || !this.canPasteShare() || !this.shareEntryActive()) return;
    const path = event.composedPath?.() ?? [];
    if ([event.target, document.activeElement, ...path].some(node => node instanceof HTMLElement &&
      (node.isContentEditable || node.closest('input,textarea,select,ion-input,ion-textarea,ion-searchbar,[role="textbox"],[contenteditable]:not([contenteditable="false"])')))) return;
    let link: PastedShare | null;
    try {
      const data = event.clipboardData;
      link = pastedShare(data?.getData('text/plain') || data?.getData('Text'), environment.consoleWebBaseUrl);
    } catch { return; } // A denied paste must never trigger a second, system clipboard read.
    if (!link) return;
    event.preventDefault();
    void this.openAddPage('/share-manager', link);
  }

  private canPasteShare(): boolean {
    return !!this.injector && !!this.dataService.auth?.uuid && this.dataService.isAuthCommitted;
  }

  private shareEntryActive(menuGesture = false): boolean {
    if (this.destroyRef.destroyed || !this.homeVisible.value || !this.visibility.active.value
      || document.hidden || this.cardEditor.editing() || this.router.currentNavigation?.()
      || this.router.url.split(/[?#]/, 1)[0] !== '/home/device'
      || (this.dataService.auth?.uuid && this.dataService.isAuthCommitted === false)) return false;
    const guard = document.getElementById('blinker-lab-screen-guard');
    if (guard && guard.style.display !== 'none') return false;
    // Only the Receive button may start inside the add menu. An ordinary paste
    // must leave every open overlay alone, including that same menu.
    const menu = menuGesture ? this.deviceAddMenu?.nativeElement : undefined;
    const overlays = document.querySelectorAll('ion-modal:not(.overlay-hidden),ion-alert:not(.overlay-hidden),ion-action-sheet:not(.overlay-hidden),ion-popover:not(.overlay-hidden),ion-loading:not(.overlay-hidden),dialog[open]');
    return !Array.from(overlays).some(el => el !== menu) && !this.injector?.get(DeviceV2ShareInvitationService).hasPending;
  }

  private async openPastedShare(link: PastedShare, current: () => boolean): Promise<void> {
    if (link.kind === 'console') {
      if (!environment.deployment.consoleLinks) {
        const alert = await this.alerts.create({
          header: '这是多人查看链接',
          message: consoleLinkUnavailable,
          buttons: ['知道了'],
        });
        if (current() && this.canPasteShare()) await alert.present();
        else alert.remove();
        return;
      }
      await this.navController.navigateForward(['/s', link.token]);
      return;
    }
    const flow = this.injector!.get(DeviceV2ShareInvitationService);
    await openPastedInvitation(flow, this.navController, link.code, 'home');
  }

  async openAddPage(url: '/guide' | '/room-manager' | '/share-manager', pasted?: PastedShare): Promise<void> {
    if (this.openingAddPage || this.cardEditor.editing()) return;
    if (url === '/share-manager' && !this.shareEntryActive(!pasted)) return;
    this.openingAddPage = true;
    const epoch = this.dataService.sessionEpoch;
    const account = this.dataService.auth?.uuid;
    const visit = this.inventoryVisit;
    const current = () => !this.destroyRef.destroyed && this.homeVisible.value && this.visibility.active.value
      && !this.cardEditor.editing() && visit === this.inventoryVisit
      && this.dataService.sessionEpoch === epoch && this.dataService.auth?.uuid === account
      && (url !== '/share-manager' || this.shareEntryActive());
    try {
      // Read during the menu gesture, before the popover's asynchronous dismissal.
      const input = url === '/share-manager' && this.canPasteShare()
        ? pasted ?? readPastedShare(environment.consoleWebBaseUrl) : null;
      await this.dismissAddMenu();
      const link = await input;
      if (!current()) return;
      if (link) {
        // Only missing or unreadable input opens the manual dialog. A cancelled
        // preview must not supersede the user's next navigation with a second one.
        if (this.canPasteShare()) {
          try { await this.openPastedShare(link, current); } catch { /* Retry on a new gesture. */ }
        }
        return;
      }
      const state = url === '/share-manager'
        ? { backHref: '/home/device', receiveShare: true }
        : url === '/room-manager' ? { backHref: '/home/device' } : undefined;
      await this.navController.navigateForward(url, { state });
    } finally {
      this.openingAddPage = false;
    }
  }

  private async dismissAddMenu(): Promise<void> {
    await this.deviceAddMenu?.nativeElement.dismiss();
  }

  scheduleAddMenuPosition(): void {
    if (typeof window === 'undefined') return;

    if (typeof this.addMenuLayoutFrame !== 'undefined') {
      window.cancelAnimationFrame(this.addMenuLayoutFrame);
    }

    this.addMenuLayoutFrame = window.requestAnimationFrame(() => {
      this.addMenuLayoutFrame = undefined;

      const popover = this.deviceAddMenu?.nativeElement;
      const root = popover?.shadowRoot;
      const menu = root?.querySelector<HTMLElement>('.popover-content');
      const trigger = this.deviceAddMenuTrigger?.nativeElement;

      if (!popover || !menu || !trigger) {
        return;
      }

      popover.style.setProperty('--offset-x', '0px');
      popover.style.setProperty('--offset-y', '0px');

      const menuRect = menu.getBoundingClientRect();
      const triggerRect = trigger.getBoundingClientRect();
      const visualViewport = window.visualViewport;
      const viewportLeft = visualViewport?.offsetLeft ?? 0;

      const viewportRight =
        viewportLeft + (visualViewport?.width ?? window.innerWidth);

      const viewportTop = visualViewport?.offsetTop ?? 0;

      const viewportBottom =
        viewportTop + (visualViewport?.height ?? window.innerHeight);

      const appRect = trigger.closest('ion-app')?.getBoundingClientRect();
      const edgeInset = 12;

      const minLeft =
        Math.max(viewportLeft, appRect?.left ?? viewportLeft) + edgeInset;

      const maxRight =
        Math.min(viewportRight, appRect?.right ?? viewportRight) - edgeInset;

      const minTop =
        Math.max(viewportTop, appRect?.top ?? viewportTop) + edgeInset;

      const maxBottom =
        Math.min(viewportBottom, appRect?.bottom ?? viewportBottom) - edgeInset;

      let offsetX = 0;

      if (menuRect.right > maxRight) {
        offsetX = maxRight - menuRect.right;
      }

      if (menuRect.left + offsetX < minLeft) {
        offsetX += minLeft - (menuRect.left + offsetX);
      }

      popover.style.setProperty('--offset-x', `${offsetX}px`);

      const preferredTop = triggerRect.bottom + 10;
      const maxTop = maxBottom - menuRect.height;
      const targetTop = Math.max(minTop, Math.min(preferredTop, maxTop));

      popover.style.setProperty('--offset-y', `${targetTop - menuRect.top}px`);
    });
  }
}
