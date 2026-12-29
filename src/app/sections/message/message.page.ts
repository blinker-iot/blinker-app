import { DatePipe } from '@angular/common';
import { afterNextRender, AfterRenderRef, AfterViewChecked, ChangeDetectionStrategy, ChangeDetectorRef, Component, DoCheck, ElementRef, Injector, NgZone, OnDestroy, OnInit, signal, ViewChild } from '@angular/core';
import { ActivatedRoute, Router, RouterModule } from '@angular/router';

import {
  InfiniteScrollCustomEvent,
  IonBackButton,
  IonButton,
  IonButtons,
  IonContent,
  IonHeader,
  IonInfiniteScroll,
  IonRefresher,
  IonRefresherContent,
  IonRouterOutlet,
  IonSpinner,
  IonTitle,
  IonToolbar,
  NavController,
  Platform,
  RefresherCustomEvent,
} from '@ionic/angular/standalone';
import { Subscription, take } from 'rxjs';

import { normalizeMessageId } from 'src/app/core/services/message-deep-link';
import { AppVisibilityService } from 'src/app/core/services/app-visibility.service';
import { DeviceV2ShareInvitationService, openDirectedInvitation } from 'src/app/core/services/device-v2-share-invitation.service';
import { DEVICE_ALARM_MESSAGE_CATEGORY, MessageItem } from './message.model';
import { MessageService } from './message.service';
import { DotStorageFull } from './message-local-dots';

interface FailedNotification {
  readonly id: string;
  readonly epoch: number;
  readonly request: number;
}

interface ReadAttempt {
  readonly epoch: number;
  pending?: ReturnType<MessageService['markRead']>;
}

@Component({
  selector: 'app-message',
  templateUrl: './message.page.html',
  styleUrls: ['./message.page.scss'],
  standalone: true,
  // MessageService exposes mutable state; match the existing profile badge.
  changeDetection: ChangeDetectionStrategy.Eager,
  imports: [
    DatePipe,
    IonBackButton,
    IonButton,
    IonButtons,
    IonContent,
    IonHeader,
    IonInfiniteScroll,
    IonRefresher,
    IonRefresherContent,
    IonSpinner,
    IonTitle,
    IonToolbar,
    RouterModule,
  ],
})
export class MessagePage implements OnInit, DoCheck, AfterViewChecked, OnDestroy {
  private readonly currentDetail = signal<MessageItem | null>(null);
  private readonly detailFetched = signal(false);
  private detailEpoch = -1;
  private foreground = true;
  private visibilitySubscription?: Subscription;
  private expiryTimer?: ReturnType<typeof setTimeout>;
  private expiryChecked = false;
  private expiryRecovery?: Subscription;
  private expiryRecoveryDue = false;
  readonly expiryUnconfirmed = signal(false);
  private readonly expiryCheck = signal<{ item: MessageItem } | null>(null);
  private destroyed = false;
  private visible = true;
  private refreshOnEnter = false;
  private restoreFailed = false;
  private readonly inviteRequest = signal<{ request: number; epoch: number } | null>(null);
  get openingInvitation(): boolean {
    if (this.expiryCheck()?.item === this.detailItem) return true;
    const active = this.inviteRequest();
    return !!active && this.currentRequest(active.request, active.epoch);
  }
  get detailItem(): MessageItem | null {
    return this.detailEpoch === this.messageService.sessionEpoch ? this.currentDetail() : null;
  }
  get detailBody(): string {
    const item = this.detailItem;
    // A list row has no action. Only the authenticated detail can tell us
    // there is no usable invitation, and it doesn't say why.
    if (!this.detailFetched() || item?.type !== 'share.invitation' ||
        item.category !== 'device_sharing' || item.action !== null) return item?.body ?? '';
    const body = typeof item.body === 'string' ? item.body.trim() : '';
    const context = body.replace(/(?:你收到一条设备分享邀请。)?请核对设备和权限后选择接受或拒绝。$/, '').trim();
    return [context, '此邀请当前无法操作。可在“分享给我”查看共享状态。'].filter(Boolean).join('\n');
  }
  set detailItem(item: MessageItem | null) {
    this.cancelExpiry();
    this.expiryRecovery?.unsubscribe();
    this.expiryRecoveryDue = false;
    this.expiryUnconfirmed.set(false);
    this.expiryChecked = false;
    this.currentDetail.set(item);
    this.detailEpoch = this.messageService.sessionEpoch;
    this.scheduleExpiry();
  }
  // A notification outside the selected list has no item to show until
  // its authenticated GET finishes. Keep loading observable even for null → null.
  // The authenticated body is ready before the read receipt and badge refresh.
  // Keep the in-flight guards for both phases, but only block display for the GET.
  private readonly detailPhase = signal<'idle' | 'fetching' | 'confirming'>('idle');
  get detailLoading(): boolean { return this.detailPhase() !== 'idle'; }
  get confirmingRead(): boolean { return this.detailPhase() === 'confirming'; }
  get openingLinkedDetail(): boolean {
    return this.detailLoading && !this.detailItem && this.detailEpoch === this.messageService.sessionEpoch
      && this.currentLink !== null;
  }
  private readonly detailIssue = signal('');
  get detailError(): string { return this.detailIssue(); }
  set detailError(value: string) { this.detailIssue.set(value); }
  private notice?: { epoch: number; text: string; removed?: boolean };
  private markingEpoch?: number;
  private deleting?: { epoch: number; id: string };
  get actionError(): string {
    return this.notice && this.notice.epoch === this.messageService.sessionEpoch ? this.notice.text : '';
  }
  set actionError(text: string) {
    this.notice = text ? { epoch: this.messageService.sessionEpoch, text } : undefined;
  }
  private showRemovalNotice(): void {
    this.notice = { epoch: this.messageService.sessionEpoch, text: '该消息已不可用，列表已更新', removed: true };
  }
  get removalConfirmed(): boolean {
    return !!this.notice?.removed && this.notice.epoch === this.messageService.sessionEpoch;
  }
  get markingAllRead(): boolean {
    return this.markingEpoch !== undefined && this.markingEpoch === this.messageService.sessionEpoch;
  }
  get deletingMessageId(): string | null {
    return this.deleting && this.deleting.epoch === this.messageService.sessionEpoch ? this.deleting.id : null;
  }

  private detailRequestId = 0;
  private deferredRead?: { request: number; epoch: number; item: MessageItem };
  // A dispatched write may have succeeded even when its response was lost.
  private readonly readAttempts = new Map<string, ReadAttempt>();
  private routeMessageId: string | null = null;
  private routeEpoch: number | null = null;
  private alarmQuery = false;
  private alarmEntry?: { epoch: number | null; ready: boolean };
  private linkOnEnter?: number;
  private readonly failedLink = signal<FailedNotification | undefined>(undefined);
  private routeSubscription: Subscription | null = null;
  private backSubscription?: Subscription;
  private readonly outlet?: IonRouterOutlet | null;
  private returningHome = false;
  @ViewChild(IonContent) private content?: IonContent;
  private inboxElement?: HTMLElement;
  private entered = false;
  private rowObserver?: IntersectionObserver;
  private observedRows?: readonly MessageItem[];
  private visibilityTimer?: ReturnType<typeof setTimeout>;
  private stopCoverWatch?: () => void;
  private rowRefresh?: Subscription;
  private rowRender?: AfterRenderRef;
  private returnRow?: { epoch: number; category: MessageService['categoryFilter']; id: string; nextId?: string; top: number };

  // The loading card temporarily collapses the Ionic scroll area. Restore by
  // message identity, since an incoming alarm can shift all the row indices.
  @ViewChild('inbox')
  private set inbox(value: ElementRef<HTMLElement> | undefined) {
    this.stopWatchingRows();
    const list = this.inboxElement = value?.nativeElement;
    const anchor = this.returnRow;
    if (!list || !anchor) return;
    this.returnRow = undefined;
    const request = this.detailRequestId;
    void this.content?.getScrollElement().then(scroll => {
      if (this.inboxElement !== list || !this.currentRequest(request, anchor.epoch)
        || anchor.category !== this.messageService.categoryFilter || !this.foreground) return;
      const index = this.messages.findIndex(item => item.id === anchor.id);
      const target = index >= 0 ? index : this.messages.findIndex(item => item.id === anchor.nextId);
      const row = target < 0 ? null : list.children.item(target);
      if (row) scroll.scrollTop += row.getBoundingClientRect().top - anchor.top;
    }).catch(() => undefined);
  }

  constructor(
    public readonly messageService: MessageService,
    private readonly route: ActivatedRoute,
    private readonly router: Router,
    private readonly invitationFlow: DeviceV2ShareInvitationService,
    private readonly injector?: Injector,
  ) {
    this.outlet = injector?.get(IonRouterOutlet, null);
  }

  // A cold notification may own the only view. Ionic's pop then does
  // nothing, and defaultHref alone leaves the inbox in browser history.
  get rootInbox(): boolean {
    return !!this.outlet?.isActivated && this.outlet.component === this
      && !this.outlet.parentOutlet && !this.outlet.canGoBack();
  }

  async leaveRootInbox(): Promise<void> {
    if (this.returningHome || !this.visible || !this.foreground || this.destroyed ||
        this.detailItem || this.openingLinkedDetail || !this.rootInbox) return;
    this.returningHome = true;
    try {
      await this.injector?.get(NavController).navigateRoot('/home/device', { replaceUrl: true });
    } finally {
      this.returningHome = false;
    }
  }

  get messages(): readonly MessageItem[] {
    return this.messageService.items;
  }

  // DatePipe is pure. Retained cards need a new Date on resume after a
  // system time-zone change, but a stable reference during change detection.
  private readonly displayDates = signal(new WeakMap<MessageItem, Date>());
  displayDate(item: MessageItem): Date {
    const dates = this.displayDates();
    const cached = dates.get(item);
    if (cached && cached.getTime() === item.createdAt) return cached;
    const date = new Date(item.createdAt);
    dates.set(item, date);
    return date;
  }

  get unreadTotal(): number {
    return this.messageService.unreadTotal;
  }

  get dotTotal(): number {
    return this.messageService.dotTotal ?? this.unreadTotal;
  }

  dotFor(row: MessageItem): 'unseen' | 'seen' | null {
    if (!row.unread) return null;
    const mark = this.messageService.localMarks?.get(row.id);
    return mark === 'dismissed' ? null : mark ?? 'unseen';
  }

  get sharingUnreadCount(): number {
    return this.messageService.summary.categories['device_sharing'] || 0;
  }

  get initialLoading(): boolean {
    return this.messages.length === 0 && (this.messageService.loading ||
      (this.messageService.restoringSession && !this.restoreFailed && !this.pageError));
  }

  get categoryProgress(): string {
    switch (this.messageService.switchingCategory) {
      case 'device_alarm': return '正在加载设备报警';
      case 'device_sharing': return '正在加载分享消息';
      case 'all': return '正在加载全部消息';
      default: return '';
    }
  }

  get pageError(): string {
    return this.messageService.errorMessage || (this.removalConfirmed ? '' : this.actionError);
  }

  get listError(): string {
    const initial = this.messageService.initialListError;
    if (initial) return initial;
    const target = this.messageService.retryTarget;
    if (target && 'filters' in target) {
      const category = target.filters.category;
      const label = category === 'device_alarm' ? '设备报警' : category === 'device_sharing' ? '分享' : !category ? '全部' : '';
      if (label) return `未能加载“${label}”。${this.messageService.errorMessage ?? ''}`;
    }
    return target && 'detailId' in target ? '' : this.messageService.errorMessage || '';
  }

  // A foreground list refresh owns its own errors and cursor. It cannot
  // settle an off-page notification or silently open it on the user's behalf.
  get failedNotification(): FailedNotification | undefined {
    const failed = this.failedLink();
    if (failed && !this.detailItem && this.currentLink === failed.id
      && this.currentRequest(failed.request, failed.epoch)) return failed;
  }

  async retryNotification(failed: FailedNotification): Promise<void> {
    if (!failed || failed !== this.failedNotification || !this.foreground || this.retryBusy) return;
    await this.openMessageById(failed.id);
  }

  cancelNotification(failed: FailedNotification): void {
    if (!failed || failed !== this.failedNotification || !this.foreground) return;
    this.messageService.dismissDetailRetry(failed.id);
    this.closeDetail();
  }

  get retryBusy(): boolean {
    return this.messageService.loading || this.messageService.loadingMore
      || (this.detailLoading && this.detailEpoch === this.messageService.sessionEpoch);
  }

  private get currentLink(): string | null {
    const epoch = this.routeEpoch ?? this.messageService.restoredSessionEpoch;
    return !this.destroyed && this.visible && epoch === this.messageService.sessionEpoch ? this.routeMessageId : null;
  }

  private cancelExpiry(): void {
    clearTimeout(this.expiryTimer);
    this.expiryTimer = undefined;
    this.expiryCheck.set(null);
  }

  private scheduleExpiry(): void {
    const item = this.detailItem;
    const expires = item?.expiresAt;
    if (!item || typeof expires !== 'number' || !Number.isSafeInteger(expires) || expires <= 0 ||
        this.expiryChecked || this.expiryTimer !== undefined || this.expiryCheck() ||
        this.destroyed || !this.foreground || !this.visible || this.detailLoading || this.openingInvitation ||
        (this.routeMessageId && this.routeMessageId !== item.id)) return;
    const request = this.detailRequestId, epoch = this.detailEpoch;
    const due = expires + 1000;
    const schedule = () => {
      this.expiryTimer = setTimeout(() => {
        this.expiryTimer = undefined;
        if (!this.currentRequest(request, epoch) || this.detailItem !== item || !this.foreground) return;
        // Re-arm after a long wait or a clock adjustment. An active user GET
        // owns the detail until its finally block schedules the next check.
        if (Date.now() < due) return this.scheduleExpiry();
        if (!this.detailLoading && !this.openingInvitation) void this.checkExpiry(item, request, epoch);
      }, Math.min(0x7fffffff, Math.max(0, due - Date.now())));
    };
    // A future message deadline must not hold Angular stability open.
    const zone = this.injector?.get(NgZone);
    if (zone) zone.runOutsideAngular(schedule);
    else schedule();
  }

  retryExpiry(): void {
    const item = this.detailItem;
    if (!item || !this.expiryUnconfirmed() || !this.foreground || !this.visible || this.destroyed ||
        this.detailLoading || this.openingInvitation || (this.routeMessageId && this.routeMessageId !== item.id)) return;
    this.expiryRecovery?.unsubscribe();
    this.expiryRecoveryDue = false;
    void this.checkExpiry(item, this.detailRequestId, this.detailEpoch);
  }

  private awaitExpiryRefresh(): void {
    const item = this.detailItem;
    if (!item || !this.expiryRecoveryDue || !this.visible || this.destroyed) return;
    const request = this.detailRequestId, epoch = this.detailEpoch;
    this.expiryRecovery?.unsubscribe();
    this.expiryRecovery = this.messageService.inboxRefreshed$.pipe(take(1)).subscribe(() => {
      if (this.currentRequest(request, epoch) && this.detailItem === item) this.retryExpiry();
    });
  }

  private async checkExpiry(item: MessageItem, request: number, epoch: number): Promise<void> {
    const check = { item };
    this.expiryCheck.set(check);
    const retry = this.expiryUnconfirmed();
    const current = () => this.expiryCheck() === check && this.currentRequest(request, epoch)
      && this.detailItem === item && this.foreground;
    const missing = await (retry ? this.messageService.recheckExpiration(item, current)
      : this.messageService.recheckExpiration(item));
    if (this.expiryCheck() !== check) return;
    this.expiryCheck.set(null);
    if (!this.currentRequest(request, epoch) || this.detailItem !== item || !this.foreground) return;
    this.expiryChecked = true;
    this.expiryUnconfirmed.set(missing === null);
    if (missing === null && !retry) {
      // Share one recovery opportunity across resume, push and manual list
      // refresh. Subsequent failures leave only the explicit read-only check.
      this.expiryRecoveryDue = true;
      this.awaitExpiryRefresh();
    }
    if (!missing || (this.routeMessageId && this.routeMessageId !== item.id)) return;
    this.closeDetail();
    this.showRemovalNotice();
  }

  ngDoCheck(): void {
    // Setting only detailItem to null would adopt a previous account's busy
    // phase. Its late finally is fenced and cannot unlock the new filters.
    if (this.detailEpoch !== -1 && this.detailEpoch !== this.messageService.sessionEpoch) {
      this.returnRow = undefined;
      this.clearDetailState();
    }
  }

  ionViewDidEnter(): void {
    this.entered = true;
    this.watchRows();
  }

  ngAfterViewChecked(): void {
    this.watchRows();
  }

  // A foreground refresh can replace every row while Ionic retains the list.
  // Never pair freshly returned messages with the previous render's elements.
  private refreshRowWatch(): void {
    const list = this.inboxElement;
    if (!this.injector || !list || !this.entered || !this.visible || !this.foreground || this.destroyed ||
      this.detailItem || this.openingLinkedDetail || this.observedRows === this.messages) return;
    const rows = this.messages;
    const epoch = this.messageService.sessionEpoch;
    this.stopWatchingRows();
    const render = afterNextRender(() => {
      if (this.rowRender !== render) return;
      this.rowRender = undefined;
      if (this.inboxElement !== list || epoch !== this.messageService.sessionEpoch || this.messages !== rows) return;
      this.watchRows();
    }, { injector: this.injector });
    this.rowRender = render;
    this.injector.get(ChangeDetectorRef).markForCheck();
  }

  private stopWatchingRows(): void {
    this.rowRender?.destroy();
    this.rowRender = undefined;
    this.rowObserver?.disconnect();
    this.rowObserver = undefined;
    this.observedRows = undefined;
    this.stopCoverWatch?.();
    clearTimeout(this.visibilityTimer);
    this.visibilityTimer = undefined;
  }

  // Removing a fixed overlay does not change any intersection ratio. Watch
  // only the elements blocking row centres and their direct ancestry.
  private watchCovers(blockers: Set<Element>, settle: () => void): void {
    if (!blockers.size || typeof MutationObserver === 'undefined') return;
    const chain = new Set<Element>();
    for (const blocker of blockers) {
      for (let el: Element | null = blocker; el && !chain.has(el); el = el.parentElement) {
        chain.add(el);
      }
    }
    const changes = new MutationObserver(records => {
      if (records.some(record => record.type === 'attributes'
        || Array.from(record.removedNodes).some(node => chain.has(node as Element)))) settle();
    });
    const finished = (event: Event) => {
      if (event.target === event.currentTarget) settle();
    };
    for (const el of chain) {
      changes.observe(el, { childList: true, attributes: true, attributeFilter: ['class', 'style', 'hidden', 'open'] });
      el.addEventListener('transitionend', finished);
      el.addEventListener('animationend', finished);
    }
    this.stopCoverWatch = () => {
      changes.disconnect();
      for (const el of chain) {
        el.removeEventListener('transitionend', finished);
        el.removeEventListener('animationend', finished);
      }
      this.stopCoverWatch = undefined;
    };
  }

  private watchRows(): void {
    const list = this.inboxElement;
    if (!list || !this.entered || !this.visible || !this.foreground || this.destroyed ||
      this.detailItem || this.openingLinkedDetail || typeof IntersectionObserver === 'undefined') return;
    const rows = this.messages;
    if (this.observedRows === rows) return;
    this.stopWatchingRows();
    this.observedRows = rows;
    const epoch = this.messageService.sessionEpoch;
    const current = () => this.rowObserver === observer && this.inboxElement === list
      && this.entered && this.foreground && this.visible && !this.destroyed && !document.hidden
      && !this.detailItem && !this.openingLinkedDetail && epoch === this.messageService.sessionEpoch
      && this.messages === rows;
    const targets = new Map<Element, MessageItem>();
    const intersecting = new Set<Element>();
    // Require the viewport to settle on a row. Collapse initial intersections
    // into one storage write, including after a retained Ionic view returns.
    const settle = () => {
      if (!current()) return;
      clearTimeout(this.visibilityTimer);
      if (!intersecting.size) {
        this.stopCoverWatch?.();
        return;
      }
      this.visibilityTimer = setTimeout(() => {
        if (!current()) return;
        this.visibilityTimer = undefined;
        this.stopCoverWatch?.();
        const blockers = new Set<Element>();
        const seen: MessageItem[] = [];
        for (const el of intersecting) {
          const row = targets.get(el);
          if (!row || !list.contains(el) || this.dotFor(row) !== 'unseen') continue;
          const box = el.getBoundingClientRect();
          if (box.width <= 0 || box.height <= 0) continue;
          // Fullscreen ion-content can pass behind the toolbar or an overlay.
          if (document.elementFromPoint) {
            const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
            if (!el.contains(hit)) {
              if (hit) blockers.add(hit);
              continue;
            }
          }
          seen.push(row);
        }
        this.watchCovers(blockers, settle);
        if (!seen.length) return;
        try { this.messageService.markVisible(seen, epoch); }
        catch { this.actionError = '未能在本机保存浏览状态，请稍后重试'; }
      }, 300);
    };
    const observer: IntersectionObserver = new IntersectionObserver(entries => {
      if (!current()) return;
      for (const entry of entries) {
        if (!targets.has(entry.target)) continue;
        if (entry.isIntersecting && entry.intersectionRatio >= 0.5) intersecting.add(entry.target);
        else intersecting.delete(entry.target);
      }
      settle();
    }, { threshold: 0.5 });
    this.rowObserver = observer;
    list.querySelectorAll('.message-item').forEach((el, index) => {
      const row = rows[index];
      if (row && this.dotFor(row) === 'unseen') {
        targets.set(el, row);
        observer.observe(el);
      }
    });
  }

  ngOnInit(): void {
    // The detail lives inside the inbox route. Let Ionic close overlays
    // first, but handle this view before ViewService pops the whole page.
    this.backSubscription = this.injector?.get(Platform, null)?.backButton.subscribeWithPriority(2, next => {
      if (this.visible && this.foreground && !this.destroyed) {
        if (this.detailItem || this.openingLinkedDetail) return this.closeDetail();
        if (this.rootInbox) return this.leaveRootInbox();
      }
      next();
    });
    this.rowRefresh = this.messageService.inboxRefreshed$?.subscribe(() => this.refreshRowWatch());
    this.visibilitySubscription = this.injector?.get(AppVisibilityService).active.subscribe(active => {
      this.foreground = active;
      if (active) {
        this.displayDates.set(new WeakMap());
        this.watchRows();
        this.scheduleExpiry();
        const pending = this.deferredRead;
        if (pending) void this.coordinateDetailRead(pending.item, pending.request, pending.epoch);
      }
      else {
        this.stopWatchingRows();
        this.cancelExpiry();
        this.inviteRequest.set(null);
      }
    });
    this.refreshOnEnter = this.messageService.hasLoaded;
    let initialization: Promise<void> | undefined;
    this.routeSubscription = this.route.queryParamMap.subscribe(params => {
      const messageId = normalizeMessageId(params.get('messageId'));
      // This is a one-shot list shortcut, never a message action. A notification
      // owns its route even when an alarm category was included alongside it.
      const alarm = params.get('category') === DEVICE_ALARM_MESSAGE_CATEGORY && params.getAll('category').length === 1;
      const enterAlarm = alarm && !this.alarmQuery && !params.has('messageId');
      this.alarmQuery = alarm;
      initialization ??= this.initialize(enterAlarm);
      if (!alarm || params.has('messageId')) this.alarmEntry = undefined;
      if (enterAlarm) {
        this.cancelExpiry();
        this.returnRow = undefined;
        this.routeMessageId = null;
        this.resetDetail();
        const entry = { epoch: this.messageService.restoringSession ? null : this.messageService.sessionEpoch, ready: false };
        this.alarmEntry = entry;
        void initialization.then(() => {
          entry.ready = true;
          this.openAlarmEntry();
        });
        return;
      }
      if (messageId === this.routeMessageId) return;

      this.cancelExpiry();
      const previousMessageId = this.routeMessageId;
      this.routeEpoch = this.messageService.restoringSession ? null : this.messageService.sessionEpoch;
      this.routeMessageId = messageId;
      if (!messageId) {
        if (previousMessageId) this.resetDetail();
        return;
      }
      const request = ++this.detailRequestId;
      void initialization.then(() => {
        if (this.destroyed || this.restoreFailed || this.detailRequestId !== request) return;
        // Ionic updates a retained view's route before its enter transition.
        // Keep only that navigation, without opening or reading a hidden message.
        if (!this.visible) this.linkOnEnter = request;
        else if (this.currentLink === messageId) return this.openMessageById(messageId);
      });
    });
  }

  private openAlarmEntry(): boolean {
    const entry = this.alarmEntry;
    if (!entry || !this.visible || this.destroyed) return false;
    const epoch = entry.epoch ?? this.messageService.restoredSessionEpoch;
    // Leave the ordinary inbox refresh available when Ionic retained a
    // shortcut for an account that has since signed out.
    if (epoch != null && epoch !== this.messageService.sessionEpoch) {
      this.alarmEntry = undefined;
      return false;
    }
    if (!entry.ready || this.restoreFailed) return true;
    this.alarmEntry = undefined;
    if (epoch == null) return false;
    this.actionError = '';
    // A routed first page supersedes older list or cursor requests. The
    // service retains the last good filter and an explicit retry on failure.
    void this.messageService.loadFirst({ category: DEVICE_ALARM_MESSAGE_CATEGORY, limit: 15 }).catch(() => undefined);
    return true;
  }

  ionViewWillEnter(): void {
    this.visible = true;
    const link = this.linkOnEnter === this.detailRequestId ? this.currentLink : null;
    this.linkOnEnter = undefined;
    if (link) void this.openMessageById(link);
    // A retained view dropped its subscription on leave. Only rebind the
    // same detail's unused opportunity, never re-arm a dispatched retry.
    else if (this.expiryRecoveryDue) this.awaitExpiryRefresh();
    else this.scheduleExpiry();
    const refresh = this.refreshOnEnter;
    this.refreshOnEnter = true;
    if (this.openAlarmEntry()) return;
    // Push is optional. Reconcile an existing list on return, without
    // competing with initial load, pagination or notification detail reads.
    if (refresh && !this.destroyed && !this.currentLink && !this.detailItem
      && !this.messageService.loading && !this.messageService.loadingMore
      && !this.markingAllRead && !this.deletingMessageId) {
      void this.messageService.refresh().catch(() => undefined);
    }
  }

  ionViewWillLeave(): void {
    this.entered = false;
    this.stopWatchingRows();
    this.visible = false;
    this.alarmEntry = undefined;
    this.alarmQuery = false;
    this.expiryRecovery?.unsubscribe();
    this.deferredRead = undefined;
    this.cancelExpiry();
    // Ionic may retain this component. A pending GET must never turn into an
    // automatic read receipt after its destination has been left.
    if (this.detailLoading || !this.detailItem) {
      this.routeMessageId = null;
      this.resetDetail();
    } else {
      this.detailRequestId++;
    }
  }

  ngOnDestroy(): void {
    this.destroyed = true;
    this.stopWatchingRows();
    this.backSubscription?.unsubscribe();
    this.visibilitySubscription?.unsubscribe();
    this.rowRefresh?.unsubscribe();
    this.resetDetail();
    this.routeSubscription?.unsubscribe();
  }

  private async initialize(deferList: boolean): Promise<void> {
    try {
      await this.messageService.init({ deferList });
    } catch (error) {
      // The service exposes a stable UI-safe error; the page renders it below.
      this.restoreFailed = error instanceof Error && error.message === 'MESSAGE_AUTH_RESTORE_UNAVAILABLE';
      return;
    }
    if (!this.destroyed && this.visible && !this.alarmEntry && !this.messageService.hasLoaded && !this.messageService.loading) {
      await this.loadFirst();
    }
  }

  async loadFirst(source: 'current' | 'list' = 'current'): Promise<void> {
    // A failed unread counter can keep the Retry button visible while a
    // page or linked detail is already retrying. Pull-to-refresh is separate.
    if (this.retryBusy) return;
    const epoch = this.messageService.sessionEpoch;
    this.actionError = '';
    try {
      if (this.restoreFailed) {
        await this.messageService.init({ deferList: !!this.alarmEntry });
        if (this.destroyed) return;
        this.restoreFailed = false;
        if (this.alarmEntry) {
          this.openAlarmEntry();
          return;
        }
        if (this.currentLink) {
          await this.openMessageById(this.currentLink);
          return;
        }
        if (this.messageService.hasLoaded) return;
      }
      const retry = this.messageService.retryTarget;
      if (retry && 'filters' in retry) {
        await this.messageService.loadFirst(retry.filters);
        return;
      }
      if (retry && 'cursor' in retry && retry.cursor === this.messageService.nextCursor) {
        await this.loadMoreMessages();
        return;
      }
      // A linked item can live outside the loaded page. Only retry it when
      // the visible failure still belongs to this link and this session.
      const failed = this.failedNotification;
      if (source === 'current' && failed && retry && 'detailId' in retry && retry.detailId === failed.id) {
        await this.retryNotification(failed);
        return;
      }
      await this.messageService.loadFirst();
    } catch {
      if (!this.destroyed && epoch === this.messageService.sessionEpoch && !this.messageService.errorMessage) {
        this.actionError = '消息加载失败，请稍后重试';
      }
    }
  }

  async refreshMessages(event: RefresherCustomEvent): Promise<void> {
    const epoch = this.messageService.sessionEpoch;
    this.actionError = '';
    try {
      await this.messageService.refresh();
    } catch {
      if (!this.destroyed && epoch === this.messageService.sessionEpoch && !this.messageService.errorMessage) {
        this.actionError = '刷新失败，请稍后重试';
      }
    } finally {
      await event.target.complete();
    }
  }

  async loadMoreMessages(event?: InfiniteScrollCustomEvent): Promise<void> {
    const epoch = this.messageService.sessionEpoch;
    try {
      if (!this.messageService.hasMore || this.messageService.loadingMore) return;
      await this.messageService.loadMore();
    } catch {
      if (!this.destroyed && epoch === this.messageService.sessionEpoch && !this.messageService.errorMessage) {
        this.actionError = '加载更多消息失败，请稍后重试';
      }
    } finally {
      if (event) {
        event.target.disabled = !this.messageService.hasMore;
        await event.target.complete();
      }
    }
  }

  private currentItem(message: MessageItem): boolean {
    // Old DOM events can outlive a session. Matching only the ID is insufficient.
    return !this.destroyed && this.visible && (this.detailItem === message || this.messages.includes(message));
  }

  async openMessage(message: MessageItem): Promise<void> {
    if (!this.currentItem(message)) return;
    // A failed link can leave the list visible with a different message in
    // the URL. Retire that link before starting a new detail. The query
    // removal callback then cannot dismiss the newly selected item.
    if (this.routeMessageId && this.routeMessageId !== message.id) this.closeDetail();
    const index = this.messages.indexOf(message);
    const row = index < 0 ? null : this.inboxElement?.children.item(index);
    if (row) {
      this.returnRow = {
        epoch: this.messageService.sessionEpoch, category: this.messageService.categoryFilter,
        id: message.id, nextId: this.messages[index + 1]?.id, top: row.getBoundingClientRect().top,
      };
    }
    await this.openMessageDetail(message.id, message);
  }

  async openMessageById(messageId: string): Promise<void> {
    const item = this.messages.find(message => message.id === messageId) || null;
    await this.openMessageDetail(messageId, item);
  }

  private async openMessageDetail(
    messageId: string,
    initialItem: MessageItem | null,
  ): Promise<void> {
    if (this.destroyed || !this.visible) return;
    const epoch = this.messageService.sessionEpoch;
    const requestId = ++this.detailRequestId;
    this.failedLink.set(undefined);
    this.deferredRead = undefined;
    for (const [id, attempt] of this.readAttempts) {
      if (attempt.epoch !== epoch) this.readAttempts.delete(id);
    }
    this.detailPhase.set('fetching');
    this.detailFetched.set(false);
    this.detailItem = initialItem;
    this.detailError = '';
    this.actionError = '';

    try {
      const detail = await this.messageService.getMessage(messageId);
      if (!this.currentRequest(requestId, epoch)) return;
      if (!detail) {
        this.closeDetail();
        this.showRemovalNotice();
        return;
      }

      this.detailFetched.set(true);
      this.detailItem = detail;
      if (!detail.unread) {
        this.readAttempts.delete(detail.id);
        return;
      }

      await this.coordinateDetailRead(detail, requestId, epoch);
    } catch {
      if (this.currentRequest(requestId, epoch)) {
        this.detailError =
          this.messageService.errorMessage ||
          '消息详情加载失败，请稍后重试';
        if (!this.detailItem && this.currentLink === messageId) {
          this.failedLink.set({ id: messageId, epoch, request: requestId });
        }
      }
    } finally {
      if (this.currentRequest(requestId, epoch)) {
        this.detailPhase.set('idle');
        this.scheduleExpiry();
      }
    }
  }

  private async coordinateDetailRead(item: MessageItem, request: number, epoch: number): Promise<void> {
    if (!this.currentRequest(request, epoch) || this.detailItem !== item || !item.unread) {
      if (this.deferredRead?.request === request) this.deferredRead = undefined;
      return;
    }
    // Returning to the same message can finish a second GET before the
    // original receipt arrives. Share only that write, never the old detail.
    const previous = this.readAttempts.get(item.id);
    const inSession = previous?.epoch === epoch ? previous : undefined;
    if (inSession && !inSession.pending) {
      this.detailError = '已读状态待确认，请刷新详情。';
      return;
    }
    if (!inSession && !this.foreground) {
      this.deferredRead = { item, request, epoch };
      return;
    }
    this.deferredRead = undefined;
    const attempt: ReadAttempt = inSession ?? { epoch };
    this.readAttempts.set(item.id, attempt);
    this.detailPhase.set('confirming');
    try {
      attempt.pending ??= this.messageService.markRead(item.id);
      const result = await attempt.pending;
      if (this.readAttempts.get(item.id) === attempt) this.readAttempts.delete(item.id);
      if (!this.currentRequest(request, epoch) || this.detailItem !== item) return;
      if (!result) {
        this.closeDetail();
        this.showRemovalNotice();
        return;
      }
      this.detailItem = { ...item, readAt: result.readAt, unread: false };
    } catch {
      // Unknown outcome: a subsequent retry may only GET the server state.
      delete attempt.pending;
      if (this.currentRequest(request, epoch) && this.detailItem === item) {
        this.detailError = this.messageService.errorMessage || '已读状态待确认，请刷新详情。';
      }
    } finally {
      if (this.currentRequest(request, epoch)) {
        this.detailPhase.set('idle');
        this.scheduleExpiry();
      }
    }
  }

  retryDetail(): void {
    if (this.detailItem) void this.openMessage(this.detailItem);
  }

  async openInvitation(): Promise<void> {
    const item = this.detailItem;
    if (this.openingInvitation || this.expiryUnconfirmed() || this.detailLoading || this.detailError ||
        !item?.action || !this.visible || !this.foreground || this.destroyed) return;
    const request = this.detailRequestId, epoch = this.messageService.sessionEpoch;
    const active = { request, epoch };
    const started = Date.now();
    this.inviteRequest.set(active);
    try {
      // Re-read authenticated detail: the invite may have been revoked since it
      // appeared. The shared confirmation flow performs its own preview next.
      const current = await this.messageService.getMessage(item.id);
      if (this.inviteRequest() !== active || !this.currentRequest(request, epoch) || this.detailItem !== item) return;
      const received = Date.now();
      if ([item.expiresAt, current?.expiresAt].some(time => typeof time === 'number' && started < time && time <= received)) {
        this.detailError = '核对期间已到邀请有效期，请重试以确认最新状态';
        return;
      }
      if (current?.id === item.id && current.type === 'share.invitation' &&
          current.category === 'device_sharing' && current.action === null) {
        this.detailFetched.set(true);
        this.detailItem = current;
        return;
      }
      if (current?.id !== item.id || current.action?.invitationId !== item.action.invitationId) {
        this.detailError = '该邀请已不可操作，请到“分享给我”查看当前状态';
        return;
      }
      const outcome = await openDirectedInvitation(this.invitationFlow, item.action.invitationId,
        () => this.router.navigateByUrl('/share-invitation'));
      if (this.inviteRequest() !== active || !this.currentRequest(request, epoch) || this.detailItem !== item) return;
      if (outcome === 'blocked') {
        this.detailError = '该邀请已不可操作，请到“分享给我”查看当前状态';
      } else if (outcome === 'cancelled') {
        this.detailError = '未能打开设备分享邀请，请重试';
      }
    } catch {
      if (this.inviteRequest() === active && this.currentRequest(request, epoch)) this.detailError = '邀请加载失败，请重试';
    } finally {
      if (this.inviteRequest() === active) {
        this.inviteRequest.set(null);
        this.scheduleExpiry();
      }
    }
  }

  private currentRequest(request: number, epoch: number): boolean {
    return !this.destroyed && this.visible && request === this.detailRequestId && epoch === this.messageService.sessionEpoch;
  }

  closeDetail(): void {
    const hadRouteMessage = this.routeMessageId !== null;
    this.routeMessageId = null;
    this.resetDetail();
    if (hadRouteMessage) {
      void this.router.navigate([], {
        relativeTo: this.route,
        queryParams: { messageId: null },
        queryParamsHandling: 'merge',
        replaceUrl: true,
      });
    }
  }

  private resetDetail(): void {
    this.detailRequestId += 1;
    this.clearDetailState();
  }

  // A new route can already be queued for the next account before DoCheck.
  // Retiring stale UI must leave that request's ID and route ownership intact.
  private clearDetailState(): void {
    if (!this.messages.length || !this.visible) this.returnRow = undefined;
    this.failedLink.set(undefined);
    this.deferredRead = undefined;
    this.inviteRequest.set(null);
    this.detailFetched.set(false);
    this.detailItem = null;
    this.detailPhase.set('idle');
    this.detailError = '';
  }

  async markAllRead(): Promise<void> {
    if (this.destroyed || !this.visible || !this.foreground || this.detailItem || this.openingLinkedDetail
      || this.markingAllRead || this.messageService.unreadUnavailable || this.dotTotal === 0) return;

    const epoch = this.messageService.sessionEpoch;
    this.markingEpoch = epoch;
    this.actionError = '';
    try {
      await this.messageService.markAllRead();
    } catch (error) {
      if (this.destroyed || epoch !== this.messageService.sessionEpoch) return;
      this.actionError = error instanceof DotStorageFull
        ? '本机存储空间不足，未完成全部已读。请清理空间或打开部分消息后重试。'
        : '未能在本机全部标为已读，请刷新后重试';
    } finally {
      if (this.markingEpoch === epoch) this.markingEpoch = undefined;
    }
  }

  async deleteMessage(message: MessageItem, event?: Event): Promise<void> {
    event?.stopPropagation();
    if (this.deletingMessageId || !this.currentItem(message)) return;

    const epoch = this.messageService.sessionEpoch;
    const attempt = this.deleting = { epoch, id: message.id };
    this.actionError = '';
    try {
      const result = await this.messageService.deleteMessage(message.id);
      if (this.destroyed || epoch !== this.messageService.sessionEpoch) return;
      if (this.detailItem?.id === message.id) this.closeDetail();
      if (!result) {
        this.showRemovalNotice();
      }
    } catch {
      if (this.destroyed || epoch !== this.messageService.sessionEpoch) return;
      const fallback = '删除失败，请稍后重试';
      const retry = this.messageService.retryTarget;
      if (this.detailItem?.id === message.id) {
        this.detailError = this.messageService.errorMessage || fallback;
      } else if (retry && !('detailId' in retry)) {
        this.actionError = '删除状态待确认，请刷新后核对。';
      } else if (!this.messageService.errorMessage) {
        this.actionError = fallback;
      }
    } finally {
      if (this.deleting === attempt) this.deleting = undefined;
    }
  }

  get alarmUnreadCount(): number {
    return this.messageService.summary.categories[DEVICE_ALARM_MESSAGE_CATEGORY] || 0;
  }

  async selectCategory(category?: 'device_sharing' | 'device_alarm'): Promise<void> {
    if (this.messageService.loading || this.messageService.loadingMore || this.retryBusy) return;
    this.alarmEntry = undefined;
    this.returnRow = undefined;
    const epoch = this.messageService.sessionEpoch;
    this.actionError = '';
    try { await this.messageService.loadFirst({ limit: 15, ...(category ? { category } : {}) }); }
    catch {
      // The list already renders the service error with a retry action.
      if (!this.destroyed && epoch === this.messageService.sessionEpoch && !this.listError) {
        this.actionError = '消息加载失败，请稍后重试';
      }
    }
  }

  categoryLabel(message: MessageItem): string {
    if (message.category === DEVICE_ALARM_MESSAGE_CATEGORY) return '设备报警';
    return message.category === 'device_sharing' ? '分享' : '消息';
  }

  categoryTone(message: MessageItem): 'sharing' | 'alarm' | 'generic' {
    if (message.category === DEVICE_ALARM_MESSAGE_CATEGORY) return 'alarm';
    return message.category === 'device_sharing' ? 'sharing' : 'generic';
  }

  categoryIcon(message: MessageItem): string {
    if (message.category === DEVICE_ALARM_MESSAGE_CATEGORY) return 'fa-light fa-bell';
    return message.category === 'device_sharing'
      ? 'fa-light fa-share-nodes'
      : 'fa-light fa-envelope';
  }

  isDeleting(message: MessageItem): boolean {
    return this.deletingMessageId === message.id;
  }
}
