import { HttpClient, HttpErrorResponse, HttpParams, HttpResponse } from '@angular/common/http';
import { computed, Injectable, NgZone, OnDestroy, signal } from '@angular/core';
import { filter, firstValueFrom, Subject, take, takeUntil, tap, timeout, TimeoutError } from 'rxjs';
import { API } from 'src/app/configs/api.config';
import { wiFiProvCloudBoundary } from 'src/app/core/device-v2/provisioning/wifiprov-cloud-boundary';
import {
  AilyResponse,
  GatewayHttpError,
} from 'src/app/core/model/response.model';
import { AppVisibilityService } from 'src/app/core/services/app-visibility.service';
import { getAuthSessionBinding, isAuthSessionScopeCurrent } from 'src/app/core/services/auth-session-scope';
import { DataService } from 'src/app/core/services/data.service';
import { normalizeMessageId } from 'src/app/core/services/message-deep-link';
import { NtfyService } from 'src/app/core/services/ntfy.service';
import { ReceivedShareRefreshService } from 'src/app/core/services/received-share-refresh.service';
import { environment } from 'src/environments/environment';
import {
  MessageDeleteResult,
  MessageItem,
  MessageListFilters,
  MessagePage,
  MessageReadResult,
  UnreadSummary,
  parseMessageAction,
} from './message.model';

import { completeUnread, dotCounts, LocalMessageDots, unreadRows, unreadSnapshot } from './message-local-dots';

interface RequestContext {
  sessionEpoch: number;
  generation: number;
}

interface ShareHints {
  scope: string;
  seen: Set<string>;
  pending: Set<string>;
  reading: Set<string>;
  stop: Subject<void>;
}

class InvalidUnreadSummary extends Error {}
class InvalidMessageReceipt extends Error {}

function validReceiptTime(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0;
}

@Injectable({ providedIn: 'root' })
export class MessageService implements OnDestroy {
  get available(): boolean { return environment.deployment.messages; }
  // Native push callbacks can run outside Angular. Notify the list and badge
  // independently, including when the screen is idle and no tap follows.
  private readonly currentItems = signal<MessageItem[]>([]);
  private readonly currentSummary = signal<UnreadSummary>(this.emptySummary());
  private readonly dots = new LocalMessageDots();
  private readonly knownUnread = signal<ReadonlyMap<string, string>>(new Map());
  private readonly counts = computed(() => dotCounts(this.currentSummary(), this.knownUnread(), this.dots.marks()));
  private localScope?: string;
  private readonly checkingDots = signal(false);
  private dotLookupId = 0;
  private readonly summaryUnavailable = signal(false);
  private readonly summaryReceived = signal(false);
  private currentNextCursor: string | null = null;
  private currentFilters: MessageListFilters = { limit: 15 };
  private loaded = false;
  // A cold notification can fail after the inbox itself failed to load.
  // Dismissing the linked detail must leave the first page retry available.
  private firstPageFailure: string | null = null;
  // The visible filter is committed only after its first page succeeds.
  // A local dismissal must not take ownership of an in-flight category change.
  private pendingFilters?: MessageListFilters;
  private get firstPageLoading(): boolean { return this.pendingFilters !== undefined; }
  private nextPageLoading = false;
  // Retire the retry destination together with its banner. A later list
  // failure must never reopen (and mark read) an unrelated notification.
  private currentError: {
    message: string;
    retry?: { cursor: string } | { detailId: string } | { filters: Readonly<MessageListFilters> };
  } | null = null;

  private observedSessionEpoch: number;
  private generation = 0;
  private listRequestId = 0;
  private summaryRequestId = 0;
  private markAllRequestId = 0;
  // Overlay only changes acknowledged while a snapshot is in flight.
  // A timestamp means read, null means removed, absence means unchanged.
  private readonly pageChanges = new Map<string, number | null>();
  // Only the currently opened detail may reconcile the inbox or own a retry.
  private pendingDetail?: { id: string; readAt?: number | null };
  // Read receipts and counter requests may outlive the detail GET.
  private detailRevision = 0;
  private expirationTimer?: ReturnType<typeof setTimeout>;
  private expirationEpoch = 0;
  // A recovered first page is a reason to recheck an inconclusive expiry,
  // never proof that an off-page notification no longer exists.
  private readonly inboxRefreshed = new Subject<void>();
  readonly inboxRefreshed$ = this.inboxRefreshed.asObservable();
  private readonly expirationChecks = new Map<string, Promise<boolean | null>>();
  private lastExpiration?: { key: string; at: number; missing: boolean | null };
  private readonly expirationAttempts = new WeakSet<MessageItem>();
  private initialized = false;
  private restoredEpoch?: number | null;
  private lifecycleRefreshQueued?: { context: RequestContext; current?: () => boolean; deferred?: boolean };
  private foregroundListId?: number;
  private shareHints?: ShareHints;
  private readonly unsubscribeLocal?: () => void;

  constructor(
    private readonly http: HttpClient,
    private readonly dataService: DataService,
    private readonly appVisibility: AppVisibilityService,
    private readonly ntfyService: NtfyService,
    private readonly zone?: NgZone,
    private readonly receivedShares?: ReceivedShareRefreshService,
  ) {
    this.observedSessionEpoch = this.dataService.sessionEpoch;
    // Local also retires IDs received while hidden, before a GET exists.
    if (receivedShares) {
      this.unsubscribeLocal = wiFiProvCloudBoundary.subscribe(blocked => {
        if (blocked) this.retireShareHints();
      });
    }
    this.observeLifecycle();
  }

  ngOnDestroy(): void {
    this.unsubscribeLocal?.();
    this.retireShareHints();
  }

  get items(): readonly MessageItem[] {
    this.syncSession();
    return this.currentItems();
  }

  get sessionEpoch(): number { return this.dataService.sessionEpoch; }
  get restoringSession(): boolean {
    return !this.dataService.auth && this.dataService.authRestoreCompleted?.value === false;
  }
  get restoredSessionEpoch(): number | null | undefined { return this.restoredEpoch; }

  private captureInitialSession(): void {
    if (this.restoredEpoch === undefined) {
      this.restoredEpoch = this.dataService.auth ? this.sessionEpoch : null;
    }
  }

  get summary(): Readonly<UnreadSummary> {
    this.syncSession();
    return this.counts().badge;
  }

  get localMarks() {
    this.syncSession();
    return this.dots.marks();
  }

  get dotTotal(): number {
    this.syncSession();
    return this.counts().remaining;
  }

  get categoryFilter(): string | undefined {
    this.syncSession();
    return this.currentFilters.category;
  }

  // Keep the committed filter on the rows until both responses settle.
  // An omitted category is a real destination when returning to all messages.
  get switchingCategory(): string | undefined {
    this.syncSession();
    const next = this.pendingFilters;
    return next && next.category !== this.currentFilters.category ? next.category ?? 'all' : undefined;
  }

  get hasUnreadSummary(): boolean {
    this.syncSession();
    return this.summaryReceived();
  }

  get nextCursor(): string | null {
    this.syncSession();
    return this.currentNextCursor;
  }

  get hasLoaded(): boolean {
    this.syncSession();
    return this.loaded;
  }

  get loading(): boolean {
    this.syncSession();
    return this.firstPageLoading;
  }

  get loadingMore(): boolean {
    this.syncSession();
    return this.nextPageLoading;
  }

  get errorMessage(): string | null {
    this.syncSession();
    return this.currentError?.message ?? null;
  }

  get initialListError(): string | null {
    this.syncSession();
    return this.firstPageFailure;
  }

  get retryTarget() {
    this.syncSession();
    return this.currentError?.retry;
  }

  dismissDetailRetry(messageId: string): void {
    const target = this.retryTarget;
    if (target && 'detailId' in target && target.detailId === messageId) this.currentError = null;
  }

  get unreadTotal(): number {
    return this.summary.total;
  }

  get unreadUnavailable(): boolean {
    this.syncSession();
    return this.summaryUnavailable() || this.checkingDots();
  }

  get checkingLocalDots(): boolean { return this.checkingDots(); }

  get hasMore(): boolean {
    // The visible rows still belong to the last successful category. Infinite
    // scroll must not replace a switch retry with that category's next page.
    const retry = this.retryTarget;
    return this.nextCursor !== null && !(retry && 'filters' in retry);
  }

  async init({ deferList = false } = {}): Promise<void> {
    if (!this.available) return;
    // A cold notification/deep link can arrive before secure session restore.
    const restored = this.dataService.authRestoreCompleted;
    if (restored?.value === false) {
      try {
        // Bind a cold link at restore, before a subsequent account can replace it.
        await firstValueFrom(restored.pipe(filter(done => done), take(1),
          tap(() => this.captureInitialSession()), timeout(15000)));
      } catch {
        this.currentError = { message: '登录状态恢复超时，请稍后重试。' };
        throw new Error('MESSAGE_AUTH_RESTORE_UNAVAILABLE');
      }
    }
    this.syncSession();
    if (this.initialized) return;
    this.captureInitialSession();
    this.initialized = true;
    // A routed filter chooses its first page after restore and view entry.
    if (deferList || !this.canRefreshInBackground()) return;
    await this.loadFirst();
  }

  loadFirst(filters: MessageListFilters = this.currentFilters): Promise<void> {
    return this.loadFirstPage(filters);
  }

  private get failedSwitch() {
    const error = this.currentError;
    return error?.retry && 'filters' in error.retry ? error : null;
  }

  // A row request can finish after the user has left its detail and failed
  // to switch categories or load older rows. Keep that list retry actionable.
  private get listRetry() {
    const retry = this.currentError?.retry;
    return retry && !('detailId' in retry) ? retry : undefined;
  }

  private async loadFirstPage(filters: MessageListFilters, preserveSwitchRetry = false): Promise<void> {
    this.syncSession();
    if (!this.available || !this.dataService.auth) return;

    const normalizedFilters = this.normalizeFilters(filters);
    const context = this.requestContext();
    const listRequestId = ++this.listRequestId;
    // This first-page request covers all earlier hints. Subsequent deliveries
    // share one follow-up instead of invalidating a successful page mid-flight.
    this.lifecycleRefreshQueued = undefined;
    this.foregroundListId = this.appVisibility.active.value ? listRequestId : undefined;
    const summaryRequestId = ++this.summaryRequestId;
    this.pageChanges.clear();
    this.pendingFilters = normalizedFilters;
    this.firstPageFailure = null;
    this.nextPageLoading = false;
    // Once a switch fails, only an explicit retry should select that category.
    // A push can update the visible page without dismissing its retry.
    const retained = preserveSwitchRetry ? this.failedSwitch : null;
    this.currentError = retained;

    try {
      const [pageResponse, summary] = await Promise.all([
        firstValueFrom(this.http.get<AilyResponse<MessagePage>>(
          API.MESSAGE.COLLECTION,
          { params: this.listParams(normalizedFilters) },
        )),
        this.fetchSummary().catch(error => {
          // A failed counter must not discard a successful inbox page.
          // Access denial still fails the whole request.
          if (summaryRequestId !== this.summaryRequestId || this.counterUnavailable(error)) return null;
          throw error;
        }),
      ]);
      if (!this.isCurrent(context) || listRequestId !== this.listRequestId) return;

      const page = this.responseData(pageResponse);
      this.currentItems.set(this.dedupe([], page.items, normalizedFilters));
      this.acceptNextCursor(page.nextCursor);
      if (summaryRequestId === this.summaryRequestId) {
        this.summaryUnavailable.set(!summary);
        if (summary) this.acceptSummary(summary);
        else this.bindDots();
      } else if (this.summaryReceived()) {
        // A more recent receipt supplied the totals while this list was in flight.
        this.acceptSummary(this.currentSummary());
      }
      this.currentFilters = normalizedFilters;
      this.loaded = true;
      this.scheduleExpiration();
      if (this.canRefreshInBackground()) this.inboxRefreshed.next();
    } catch (error) {
      if (!this.isCurrent(context) || listRequestId !== this.listRequestId) return;
      // Commit the new selection only when its first page succeeds. Keep the
      // requested filters, including the absence of a category for “全部”.
      if (retained && this.currentError !== retained) throw error;
      this.currentError = retained ?? {
        message: this.errorMessageFor(error),
        ...(normalizedFilters.category !== this.currentFilters.category
          ? { retry: { filters: normalizedFilters } } : {}),
      };
      if (!this.loaded) this.firstPageFailure = this.currentError.message;
      throw error;
    } finally {
      if (this.isCurrent(context) && listRequestId === this.listRequestId) {
        this.pageChanges.clear();
        this.pendingFilters = undefined;
        this.foregroundListId = undefined;
        if (this.lifecycleRefreshQueued) queueMicrotask(() => this.flushLifecycleRefresh());
      }
    }
  }

  async loadMore(): Promise<void> {
    this.syncSession();
    const cursor = this.currentNextCursor;
    if (!this.available || !this.dataService.auth || !cursor || !this.hasMore || this.firstPageLoading
      || this.nextPageLoading) return;

    const context = this.requestContext();
    const requestId = ++this.listRequestId;
    this.pageChanges.clear();
    this.nextPageLoading = true;
    this.currentError = null;

    try {
      const response = await firstValueFrom(this.http.get<AilyResponse<MessagePage>>(
        API.MESSAGE.COLLECTION,
        { params: this.listParams(this.currentFilters, cursor) },
      ));
      if (!this.isCurrent(context) || requestId !== this.listRequestId) return;

      const page = this.responseData(response);
      this.currentItems.update(items => this.dedupe(items, page.items, this.currentFilters));
      const known = new Map(this.knownUnread());
      for (const row of this.currentItems()) {
        if (row.unread) known.set(row.id, row.category);
        else known.delete(row.id);
      }
      this.knownUnread.set(known);
      this.acceptNextCursor(page.nextCursor, cursor);
      this.scheduleExpiration();
    } catch (error) {
      if (!this.isCurrent(context) || requestId !== this.listRequestId) return;
      if (this.errorCode(error) === 'MESSAGE_CURSOR_INVALID') {
        this.currentNextCursor = null;
        this.nextPageLoading = false;
        await this.loadFirst(this.currentFilters);
        return;
      }
      this.currentError = { message: this.errorMessageFor(error), retry: { cursor } };
      throw error;
    } finally {
      if (this.isCurrent(context) && requestId === this.listRequestId) {
        this.pageChanges.clear();
        this.nextPageLoading = false;
      }
    }
  }

  refresh(): Promise<void> {
    return this.loadFirst(this.currentFilters);
  }

  async getMessage(messageId: string): Promise<MessageItem | null> {
    this.syncSession();
    if (!this.available || !this.dataService.auth) return null;
    const context = this.requestContext();
    const pending: { id: string; readAt?: number | null } = { id: messageId };
    this.detailRevision++;
    this.pendingDetail = pending;
    this.currentError = null;

    try {
      const response = await firstValueFrom(this.http.get<AilyResponse<MessageItem>>(
        API.MESSAGE.DETAIL(messageId),
      ));
      if (!this.isCurrent(context) || this.pendingDetail !== pending || pending.readAt === null) return null;
      const value = this.responseData(response);
      if (value.id !== messageId) throw new Error('Message identity mismatch');
      const item = { ...value, action: value.type === 'share.invitation' && value.category === 'device_sharing'
        ? parseMessageAction(value.action) : null };
      const listed = this.currentItems().find(row => row.id === messageId);
      // There is no mark-unread operation. A delayed GET cannot undo a read
      // already observed from a newer list or another detail.
      const readAt = pending.readAt ?? (listed?.unread === false ? listed.readAt : null);
      if (readAt != null && (pending.readAt !== undefined || item.unread)) {
        item.readAt = readAt;
        item.unread = false;
      }
      if (!item.unread && item.readAt != null && pending.readAt === undefined) {
        // Another client may have read it. Reconcile without sending a duplicate POST.
        this.applyRead(item.id, item.readAt, item);
        if (listed?.unread || this.firstPageLoading || this.nextPageLoading
          || (!listed && this.currentSummary().total > 0)) void this.bestEffortUnreadSummary();
      } else {
        this.replaceLocalItem(item);
      }
      return item;
    } catch (error) {
      if (!this.isCurrent(context) || this.pendingDetail !== pending || pending.readAt === null) return null;
      if (this.messageMissing(error)) {
        this.removeLocalItem(messageId);
        await this.bestEffortUnreadSummary();
        return null;
      }
      if (!this.listRetry) this.currentError = { message: this.errorMessageFor(error), retry: { detailId: messageId } };
      throw error;
    } finally {
      if (this.pendingDetail === pending) this.pendingDetail = undefined;
    }
  }

  async markRead(messageId: string): Promise<MessageReadResult | null> {
    this.syncSession();
    if (!this.available || !this.dataService.auth) return null;
    const context = this.requestContext();
    const owner = this.detailRevision;
    this.currentError = null;

    try {
      const response = await firstValueFrom(this.http.post<AilyResponse<MessageReadResult>>(
        API.MESSAGE.READ(messageId),
        null,
        { observe: 'response' },
      ));
      if (!this.isCurrent(context)) return null;
      const result = this.confirmReceipt(response, data =>
        data.id === messageId && validReceiptTime(data.readAt));
      // A confirmed read still belongs to its row, but an older detail must
      // not clear or replace the current notification's retry.
      this.applyRead(messageId, result.readAt);
      await this.bestEffortUnreadSummary(owner);
      return this.isCurrent(context) ? result : null;
    } catch (error) {
      if (!this.isCurrent(context)) return null;
      if (this.messageMissing(error)) {
        this.removeLocalItem(messageId);
        await this.bestEffortUnreadSummary(owner);
        return null;
      }
      if (owner === this.detailRevision && !this.listRetry) this.currentError = { message: this.errorMessageFor(error) };
      throw error;
    }
  }

  private dotScope(): string | undefined {
    const auth = this.dataService.auth;
    if (!this.available || !auth?.uuid || !this.dataService.isAuthCommitted) return;
    try {
      const binding = getAuthSessionBinding(auth);
      if (!binding?.isCurrent() || !isAuthSessionScopeCurrent(binding.scope)) return;
      return JSON.stringify([binding.scope.authority, binding.scope.region, auth.uuid]);
    } catch { return; }
  }

  private bindDots(): void {
    this.localScope = this.dotScope();
    this.dots.bind(this.localScope);
  }

  private acceptSummary(summary: UnreadSummary): void {
    this.currentSummary.set(summary);
    this.summaryReceived.set(true);
    this.bindDots();
    const rows = this.currentItems();
    const visible = unreadRows(rows);
    // Keep a previously verified off-page set across a filter change or
    // prepend, but only while it still fits the exact server counts and head.
    const previous = this.knownUnread();
    if (this.localMarks.size && previous.size && visible.size < summary.total) {
      const merged = new Map(previous);
      for (const row of rows) {
        if (row.unread) merged.set(row.id, row.category);
        else merged.delete(row.id);
      }
      this.knownUnread.set(completeUnread(summary, merged) ? merged : visible);
    } else {
      this.knownUnread.set(visible);
    }
    this.reconcileDots(summary);
  }

  private reconcileDots(summary: UnreadSummary): void {
    const revision = ++this.dotLookupId;
    this.checkingDots.set(false);
    const scope = this.localScope;
    const marks = this.localMarks;
    const known = this.knownUnread();
    if (!scope || !marks.size) return;
    if (completeUnread(summary, known)) {
      try { this.dots.prune(scope, known); } catch { /* Pruning is optional. */ }
      return;
    }
    if (!summary.total || (known.size < summary.total && [...marks.keys()].every(id => known.has(id)))) return;
    const context = this.requestContext();
    const current = () => this.isCurrent(context) && scope === this.dotScope()
      && revision === this.dotLookupId && summary === this.currentSummary() && this.canRefreshInBackground();
    // Hide the number, not the inbox, while verifying IDs outside this page.
    // A failed lookup cannot re-light a dismissed badge or hide a fresh alert.
    this.checkingDots.set(true);
    void this.collectUnread(summary, current).then(ids => {
      if (!current()) return;
      this.knownUnread.set(ids);
      try { this.dots.prune(scope, ids); } catch { /* Pruning is optional. */ }
    }).catch(() => {
      if (revision === this.dotLookupId && this.currentSummary() === summary) this.summaryUnavailable.set(true);
    }).finally(() => {
      if (revision === this.dotLookupId && this.currentSummary() === summary) this.checkingDots.set(false);
    });
  }

  private collectUnread(summary: UnreadSummary, current: () => boolean) {
    return unreadSnapshot(summary, this.knownUnread(), async cursor => {
      if (!current() || wiFiProvCloudBoundary.blocked) throw new InvalidUnreadSummary();
      const response = await firstValueFrom(this.http.get<AilyResponse<MessagePage>>(
        API.MESSAGE.COLLECTION, { params: this.listParams({ unread: true, limit: 50 }, cursor) },
      ).pipe(timeout(15000)));
      if (!current() || response?.status !== 200 || response.errorCode != null || !response.data) {
        throw new InvalidUnreadSummary();
      }
      return response.data;
    });
  }

  markVisible(rows: readonly MessageItem[], epoch: number): void {
    this.syncSession();
    const scope = this.localScope;
    if (!scope || scope !== this.dotScope() || epoch !== this.sessionEpoch || !this.canRefreshInBackground()) return;
    const listed = this.currentItems();
    const ids = rows.filter(row => row.unread && !this.localMarks.has(row.id) && listed.includes(row)).map(row => row.id);
    if (ids.length) this.dots.update(scope, ids, 'seen');
  }

  // Explicit bulk dismissal is device-local too. Only opening a detail can POST a read.
  async markAllRead(): Promise<number | null> {
    this.syncSession();
    const scope = this.localScope;
    if (!this.canRefreshInBackground() || this.unreadUnavailable || !this.dotTotal) return null;
    if (!scope || scope !== this.dotScope()) throw new InvalidUnreadSummary();
    const context = this.requestContext();
    const requestId = ++this.markAllRequestId;
    const snapshot = this.currentSummary();
    const current = () => this.isCurrent(context) && requestId === this.markAllRequestId
      && scope === this.dotScope() && this.canRefreshInBackground();
    try {
      const ids = await this.collectUnread(snapshot, current);
      if (!current()) return null;
      this.dots.update(scope, [...ids.keys()], 'dismissed');
      if (this.currentSummary() === snapshot) this.knownUnread.set(ids);
      else this.reconcileDots(this.currentSummary());
      return ids.size;
    } catch (error) {
      if (!current()) return null;
      throw error;
    }
  }

  async deleteMessage(messageId: string): Promise<MessageDeleteResult | null> {
    this.syncSession();
    if (!this.available || !this.dataService.auth) return null;
    const context = this.requestContext();
    const owner = this.detailRevision;
    this.currentError = null;

    try {
      const response = await firstValueFrom(this.http.delete<AilyResponse<MessageDeleteResult>>(
        API.MESSAGE.DETAIL(messageId),
        { observe: 'response' },
      ));
      if (!this.isCurrent(context)) return null;
      const result = this.confirmReceipt(response, data =>
        data.id === messageId && validReceiptTime(data.deletedAt));
      this.removeLocalItem(messageId);
      await this.bestEffortUnreadSummary(owner);
      return this.isCurrent(context) ? result : null;
    } catch (error) {
      if (!this.isCurrent(context)) return null;
      if (this.messageMissing(error)) {
        this.removeLocalItem(messageId);
        await this.bestEffortUnreadSummary(owner);
        return null;
      }
      if (owner === this.detailRevision && !this.listRetry) this.currentError = { message: this.errorMessageFor(error) };
      throw error;
    }
  }

  reset(): void {
    this.generation += 1;
    this.retireShareHints();
    this.lifecycleRefreshQueued = undefined;
    this.foregroundListId = undefined;
    this.stopExpiration();
    this.expirationChecks.clear();
    this.lastExpiration = undefined;
    this.pageChanges.clear();
    this.pendingDetail = undefined;
    this.listRequestId += 1;
    this.summaryRequestId += 1;
    this.observedSessionEpoch = this.dataService.sessionEpoch;
    this.currentItems.set([]);
    this.localScope = undefined;
    this.dots.bind(undefined);
    this.knownUnread.set(new Map());
    this.checkingDots.set(false);
    this.currentSummary.set(this.emptySummary());
    this.summaryReceived.set(false);
    this.summaryUnavailable.set(false);
    this.currentNextCursor = null;
    this.currentFilters = { limit: 15 };
    this.loaded = false;
    this.firstPageFailure = null;
    this.pendingFilters = undefined;
    this.nextPageLoading = false;
    this.currentError = null;
  }

  private observeLifecycle(): void {
    let subscriptionsReady = false;
    this.dataService.authDataExpire.subscribe(() => {
      this.reset();
    });
    this.dataService.userDataLoader.subscribe(loaded => {
      if (!subscriptionsReady) return;
      this.syncSession();
      if (loaded) {
        this.queueLifecycleRefresh();
        this.readQueuedShareHints();
      }
    });
    this.appVisibility.active.subscribe(active => {
      if (!active) {
        // Native IDs will not be redelivered. Keep them, not the old network reads.
        if (this.shareHints?.reading.size) this.retireShareHints(true);
        this.lifecycleRefreshQueued = undefined;
        this.foregroundListId = undefined;
        this.stopExpiration();
        this.expirationEpoch++;
        this.expirationChecks.clear();
        this.lastExpiration = undefined;
      }
      if (subscriptionsReady && active) {
        this.queueLifecycleRefresh();
        this.readQueuedShareHints();
      }
    });
    this.ntfyService.messageIds$.subscribe(id => {
      if (!subscriptionsReady) return;
      this.queueLifecycleRefresh();
      this.queueShareHint(id);
    });
    this.ntfyService.inboxRecovered$.subscribe(current => {
      if (subscriptionsReady) this.queueLifecycleRefresh(current);
    });
    subscriptionsReady = true;
  }

  private retireShareHints(keepPending = false): void {
    const batch = this.shareHints;
    if (!batch) return;
    // Invalidate queued Promise continuations before synchronously unsubscribing HTTP.
    this.shareHints = keepPending && batch.scope === this.shareHintScope()
      ? { ...batch, reading: new Set(), stop: new Subject<void>() } : undefined;
    batch.stop.next();
    batch.stop.complete();
  }

  // The revoke may be outside the visible category or page. Never open the
  // detail in the UI, mark it read, or infer a grant change from push text.
  private queueShareHint(id: string): void {
    if (!this.receivedShares || !this.initialized || !this.available
      || typeof id !== 'string' || normalizeMessageId(id) !== id
      || id === '.' || id === '..') return;
    // Ntfy has already verified this delivery. Its old stream may close
    // independently of the account that owns the inbox.
    const scope = this.shareHintScope();
    if (this.shareHints?.scope !== scope) this.retireShareHints();
    if (!scope) return;
    const batch: ShareHints = this.shareHints ??= {
      scope, seen: new Set<string>(), pending: new Set<string>(), reading: new Set<string>(), stop: new Subject<void>(),
    };
    if (batch.seen.has(id)) return;
    batch.seen.add(id);
    if (batch.seen.size > 256) {
      const oldest = batch.seen.values().next().value!;
      batch.seen.delete(oldest);
      batch.pending.delete(oldest);
    }
    batch.pending.add(id);
    this.readQueuedShareHints();
  }

  private shareHintScope(): string | undefined {
    const auth = this.dataService.auth;
    if (!auth?.uuid || !this.dataService.isAuthCommitted || wiFiProvCloudBoundary.blocked) return;
    const binding = getAuthSessionBinding(auth);
    try {
      if (!binding?.isCurrent() || !isAuthSessionScopeCurrent(binding.scope)) return;
      return JSON.stringify([auth.uuid, this.sessionEpoch, binding.scope.authority, binding.scope.region]);
    } catch { return; } // Region storage may be unavailable.
  }

  private readQueuedShareHints(): void {
    const batch = this.shareHints;
    if (!batch?.pending.size || !this.canRefreshInBackground()) return;
    if (batch.scope !== this.shareHintScope()
      || !this.dataService.device.list.some(key => this.dataService.device.dict[key]?.config?.isShared)) {
      this.retireShareHints();
      return;
    }
    for (const id of batch.pending) {
      if (batch.reading.size >= 2) break;
      if (batch.reading.has(id)) continue;
      batch.reading.add(id);
      void this.readShareHint(batch, id);
    }
  }

  private async readShareHint(batch: ShareHints, id: string): Promise<void> {
    const current = () => this.shareHints === batch && batch.pending.has(id)
      && this.canRefreshInBackground() && batch.scope === this.shareHintScope();
    try {
      await Promise.resolve();
      if (!current()) return;
      const response = await firstValueFrom(this.http.get<AilyResponse<MessageItem>>(
        API.MESSAGE.DETAIL(id), { observe: 'response' },
      ).pipe(timeout(15000), takeUntil(batch.stop)));
      // Server visibility wins over a fast phone clock or a read on another client.
      const item = this.confirmReceipt(response, row => row.id === id
        && (row.expiresAt === null || validReceiptTime(row.expiresAt)));
      if (current() && item.category === 'device_sharing'
        && (item.type === 'share.revoked' || item.type === 'share.permission_changed')) {
        this.receivedShares?.hint(item.id);
      }
    } catch {
      // An inconclusive read must not affect membership or the visible retry.
    } finally {
      if (this.shareHints === batch) {
        if (!current()) batch.seen.delete(id);
        batch.pending.delete(id);
        batch.reading.delete(id);
        this.readQueuedShareHints();
      }
    }
  }

  private stopExpiration(): void {
    clearTimeout(this.expirationTimer);
    this.expirationTimer = undefined;
  }

  // The phone clock only schedules a GET. It cannot decide that a message
  // has expired. Probe one row at a time and never loop on a fast clock or
  // failing connection. A new page from the server gets a fresh opportunity.
  private scheduleExpiration(): void {
    this.stopExpiration();
    if (!this.canRefreshInBackground()) return;
    let next: MessageItem | undefined;
    for (const row of this.currentItems()) {
      if (!row.expiresAt || !Number.isSafeInteger(row.expiresAt) || row.expiresAt < 0
        || this.expirationAttempts.has(row)) continue;
      if (!next || row.expiresAt < next.expiresAt!) next = row;
    }
    if (!next) return;
    const item = next;
    const context = this.requestContext();
    const due = item.expiresAt! + 1000;
    const delay = Math.min(0x7fffffff, Math.max(1000, due - Date.now()));
    const probe = () => {
      if (timer !== this.expirationTimer || !this.isCurrent(context)) return;
      this.expirationTimer = undefined;
      if (!this.canRefreshInBackground()) return;
      if (Date.now() < due || !this.currentItems().includes(item) || this.expirationAttempts.has(item)) {
        this.scheduleExpiration();
        return;
      }
      void this.recheckExpiration(item).then(() => {
        if (this.isCurrent(context) && this.expirationTimer === undefined) this.scheduleExpiration();
      });
    };
    // Days-long deadlines must not block Angular's first stable render.
    const arm = () => setTimeout(probe, delay);
    const timer = this.zone ? this.zone.runOutsideAngular(arm) : arm();
    this.expirationTimer = timer;
  }

  // A linked detail need not be on the loaded page. Share its in-flight
  // availability check without opening the message or marking it read.
  // true = confirmed missing, false = still visible or replaced, null = unconfirmed.
  recheckExpiration(item: MessageItem, retryCurrent?: () => boolean): Promise<boolean | null> {
    this.syncSession();
    if (!this.canRefreshInBackground()) return Promise.resolve(null);
    if (!item.expiresAt || !Number.isSafeInteger(item.expiresAt)
      || item.expiresAt <= 0 || item.expiresAt > Date.now()) return Promise.resolve(false);
    const key = JSON.stringify([item.id, item.expiresAt]);
    const listed = this.currentItems().find(row => row.id === item.id);
    if (listed && listed.expiresAt !== item.expiresAt) return Promise.resolve(false);
    if (listed) this.expirationAttempts.add(listed);
    const pending = this.expirationChecks.get(key);
    if (pending) return pending;
    // Two timers can run in separate tasks, with a fast GET fully settled
    // between them. Never reuse a missing result over a newly listed row.
    const last = this.lastExpiration;
    if (last?.key === key && !(retryCurrent && last.missing === null) &&
        (!last.missing || !listed) && performance.now() - last.at < 1000) {
      return Promise.resolve(last.missing);
    }
    const check = this.confirmExpiration(item, this.requestContext(), retryCurrent).then(missing => {
      if (this.expirationChecks.get(key) === check) {
        this.expirationChecks.delete(key);
        this.lastExpiration = { key, at: performance.now(), missing };
      }
      return missing;
    });
    this.expirationChecks.set(key, check);
    return check;
  }

  private async confirmExpiration(
    item: MessageItem, context: RequestContext, retryCurrent?: () => boolean,
  ): Promise<boolean | null> {
    const epoch = this.expirationEpoch;
    try {
      const response = await firstValueFrom(this.http.get<AilyResponse<MessageItem>>(
        API.MESSAGE.DETAIL(item.id),
      ).pipe(timeout(15000)));
      if (retryCurrent && !retryCurrent()) return null;
      return response?.status === 200 && response.data?.id === item.id ? false : null;
    } catch (error) {
      if (epoch !== this.expirationEpoch || !this.isCurrent(context) || !this.canRefreshInBackground()) return false;
      const listed = this.currentItems().find(row => row.id === item.id);
      if (listed && listed.expiresAt !== item.expiresAt) return false;
      if (!this.messageMissing(error) || (retryCurrent && !retryCurrent())) return null;
      this.removeLocalItem(item.id);
      void this.refreshUnreadSummary(true).catch(() => undefined);
      return true;
    }
  }

  private queueLifecycleRefresh(current?: () => boolean): void {
    if (!this.initialized) return;
    this.syncSession();
    const pending = this.lifecycleRefreshQueued;
    // The buffered IDs emitted with a recovery share its ownership check.
    // A later delivery must not depend on that stream remaining connected.
    if (pending && this.isCurrent(pending.context) && (!pending.current || (!pending.deferred && pending.current()))) return;
    this.lifecycleRefreshQueued = { context: this.requestContext(), current };
    queueMicrotask(() => this.flushLifecycleRefresh());
  }

  private flushLifecycleRefresh(): void {
    const queued = this.lifecycleRefreshQueued;
    if (!queued) return;
    if (this.foregroundListId === this.listRequestId) {
      queued.deferred = true;
      return;
    }
    this.lifecycleRefreshQueued = undefined;
    if (!this.isCurrent(queued.context) || (queued.current && !queued.current()) || !this.canRefreshInBackground()) return;
    void this.loadFirstPage(this.pendingFilters ?? this.currentFilters, true).catch(() => undefined);
  }

  private counterUnavailable(error: unknown): boolean {
    if (error instanceof TimeoutError || error instanceof InvalidUnreadSummary) return true;
    const status = this.httpStatus(error);
    return status !== undefined && (status === 0 || status === 408 || status === 429 || status >= 500);
  }

  private async fetchSummary(): Promise<UnreadSummary> {
    const response = await firstValueFrom(this.http.get<AilyResponse<UnreadSummary>>(
      API.MESSAGE.UNREAD_SUMMARY,
    ).pipe(timeout(15000)));
    const value = response?.data;
    if (response?.status === 401 || response?.status === 403) {
      throw new GatewayHttpError({ httpStatus: response.status, code: 'MESSAGE_ACCESS_DENIED', message: '消息访问受限' });
    }
    if (response?.status !== 200 || !value || !Number.isSafeInteger(value.total) || value.total < 0
      || !value.categories || typeof value.categories !== 'object' || Array.isArray(value.categories)
      || Object.values(value.categories).some(count => !Number.isSafeInteger(count) || count < 0)
      || (value.beforeCursor !== null && (typeof value.beforeCursor !== 'string' || !value.beforeCursor.trim()))) {
      throw new InvalidUnreadSummary();
    }
    return value;
  }

  private async refreshUnreadSummary(silent = false, owner = this.detailRevision): Promise<UnreadSummary | null> {
    this.syncSession();
    if (!this.available || !this.dataService.auth) return null;
    const context = this.requestContext();
    const requestId = ++this.summaryRequestId;
    if (!silent && owner === this.detailRevision && !this.listRetry) this.currentError = null;
    try {
      const summary = await this.fetchSummary();
      if (!this.isCurrent(context)) return null;
      if (requestId === this.summaryRequestId) {
        this.acceptSummary(summary);
        this.summaryUnavailable.set(false);
      }
      return summary;
    } catch (error) {
      if (!this.isCurrent(context)) return null;
      if (requestId === this.summaryRequestId) {
        if (this.counterUnavailable(error)) this.summaryUnavailable.set(true);
        if (!silent && owner === this.detailRevision && !this.listRetry) this.currentError = { message: this.errorMessageFor(error) };
      }
      throw error;
    }
  }

  private async bestEffortUnreadSummary(owner = this.detailRevision): Promise<void> {
    try {
      await this.refreshUnreadSummary(false, owner);
    } catch {
      // The mutation already succeeded; errorMessage exposes the refresh failure.
    }
  }

  private syncSession(): void {
    if (this.observedSessionEpoch !== this.dataService.sessionEpoch) this.reset();
  }

  private requestContext(): RequestContext {
    return {
      sessionEpoch: this.dataService.sessionEpoch,
      generation: this.generation,
    };
  }

  private isCurrent(context: RequestContext): boolean {
    if (context.sessionEpoch !== this.dataService.sessionEpoch) {
      this.syncSession();
      return false;
    }
    return context.generation === this.generation;
  }

  private canRefreshInBackground(): boolean {
    return this.available && !!this.dataService.auth
      && this.dataService.userDataLoader.value
      && this.appVisibility.active.value;
  }

  private normalizeFilters(filters: MessageListFilters): MessageListFilters {
    const limit = filters.limit ?? 15;
    if (!Number.isInteger(limit) || limit < 1 || limit > 50) {
      throw new Error('Message list limit must be an integer from 1 to 50.');
    }
    if (filters.unread !== undefined && typeof filters.unread !== 'boolean') {
      throw new Error('Message unread filter must be a boolean.');
    }
    const category = filters.category?.trim();
    if (filters.category !== undefined
      && (!category || category.length > 32 || !/^[a-z0-9_]+$/.test(category))) {
      throw new Error('Message category filter is invalid.');
    }
    return {
      ...(category ? { category } : {}),
      ...(filters.unread !== undefined ? { unread: filters.unread } : {}),
      limit,
    };
  }

  private acceptNextCursor(value: unknown, consumed?: string): void {
    // Keep valid rows, but do not let infinite scroll spin on a broken cursor.
    // Valid cursors are opaque and must be passed back unchanged.
    this.currentNextCursor = null;
    if (value === null) return;
    if (typeof value !== 'string' || !value.trim() || value === consumed) {
      this.currentError ??= { message: '暂时无法加载更早的消息，请刷新重试。' };
      return;
    }
    this.currentNextCursor = value;
  }

  private listParams(filters: MessageListFilters, cursor?: string): HttpParams {
    let params = new HttpParams().set('limit', String(filters.limit ?? 15));
    if (filters.category !== undefined) params = params.set('category', filters.category);
    if (filters.unread !== undefined) params = params.set('unread', String(filters.unread));
    if (cursor) params = params.set('cursor', cursor);
    return params;
  }

  private responseData<T>(response: AilyResponse<T>): T {
    return response.data;
  }

  private confirmReceipt<T>(response: HttpResponse<AilyResponse<T>>, matches: (data: T) => boolean): T {
    const body = response.body;
    // A malformed receipt does not tell us whether the write reached the server.
    if (response.status !== 200 || body?.status !== 200 || body.errorCode != null
      || !body.data || !matches(body.data)) throw new InvalidMessageReceipt();
    return body.data;
  }

  private recordChange(id: string, readAt: number | null): void {
    // A late read receipt cannot undo a deletion. Keep unrelated rows and
    // the cursor from the pending push/foreground refresh or next page.
    if ((this.firstPageLoading || this.nextPageLoading) && this.pageChanges.get(id) !== null) {
      this.pageChanges.set(id, readAt);
    }
    const detail = this.pendingDetail;
    if (detail?.id === id && detail.readAt !== null) detail.readAt = readAt;
  }

  private dedupe(existing: readonly MessageItem[], incoming: readonly MessageItem[], filters: MessageListFilters): MessageItem[] {
    const merged = [...existing];
    const indexes = new Map(merged.map((item, index) => [item.id, index]));
    for (const value of incoming) {
      const readAt = this.pageChanges.get(value.id);
      if (readAt === null || (readAt !== undefined && filters.unread === true)) continue;
      const item = readAt === undefined ? value : { ...value, readAt, unread: false };
      const index = indexes.get(item.id);
      if (index === undefined) {
        indexes.set(item.id, merged.length);
        merged.push(item);
      } else {
        merged[index] = item;
      }
    }
    return merged;
  }

  private replaceLocalItem(item: MessageItem): void {
    if (!this.currentItems().some(value => value.id === item.id)) return;
    this.currentItems.update(items => items.map(value => value.id === item.id ? item : value));
  }

  private applyRead(messageId: string, readAt: number, detail?: MessageItem): void {
    this.recordChange(messageId, readAt);
    this.forgetUnread(messageId);
    const item = this.currentItems().find(row => row.id === messageId);
    if (!item) return;
    if (this.currentFilters.unread === true) {
      this.currentItems.update(items => items.filter(row => row.id !== messageId));
    } else {
      this.replaceLocalItem(detail ?? { ...item, readAt, unread: false });
    }
    if (item.unread) this.decrementUnread(item.category);
  }

  private removeLocalItem(messageId: string): void {
    this.recordChange(messageId, null);
    this.forgetUnread(messageId);
    const item = this.currentItems().find(value => value.id === messageId);
    this.currentItems.update(items => items.filter(value => value.id !== messageId));
    if (item?.unread) this.decrementUnread(item.category);
  }

  private decrementUnread(category: string): void {
    this.checkingDots.set(false);
    const summary = this.currentSummary();
    const categories = { ...summary.categories };
    const categoryTotal = Math.max(0, (categories[category] || 0) - 1);
    if (categoryTotal === 0) delete categories[category];
    else categories[category] = categoryTotal;
    this.currentSummary.set({
      ...summary,
      total: Math.max(0, summary.total - 1),
      categories,
    });
  }

  private forgetUnread(id: string): void {
    const unread = this.knownUnread();
    if (!unread.has(id)) return;
    const next = new Map(unread);
    next.delete(id);
    this.knownUnread.set(next);
  }

  private httpStatus(error: unknown): number | undefined {
    return error instanceof GatewayHttpError ? error.httpStatus
      : error instanceof HttpErrorResponse ? error.status : undefined;
  }

  private messageMissing(error: unknown): boolean {
    return this.httpStatus(error) === 404 && this.errorCode(error) === 'MESSAGE_NOT_FOUND';
  }

  private errorCode(error: unknown): string | null {
    if (error instanceof GatewayHttpError) return error.code;
    if (!(error instanceof HttpErrorResponse)
      || !error.error || typeof error.error !== 'object') return null;
    const body = error.error as Record<string, unknown>;
    const code = body['errorCode'] ?? body['code'];
    return typeof code === 'string' ? code : null;
  }

  private errorMessageFor(error: unknown): string {
    if (error instanceof InvalidMessageReceipt) return '消息状态待确认，请刷新后核对。';
    const code = this.errorCode(error);
    const status = this.httpStatus(error);
    if (status === 401) return '登录状态已失效，请重新登录。';
    if (status === 403) return '当前账号暂时无法访问消息，请检查账号权限。';
    if (status === 429) return '请求过于频繁，请稍后重试。';
    if (error instanceof TimeoutError || (status === 0 && code === 'GATEWAY_TIMEOUT')) {
      return '消息请求超时，请稍后重试。';
    }
    if (status === 0 && (error instanceof HttpErrorResponse || code === 'NETWORK_ERROR' || code === 'HTTP_0')) {
      return '网络连接失败，请检查网络后重试。';
    }
    if (code === 'MESSAGE_INVALID_INPUT'
      || code === 'MESSAGE_INVALID_LIMIT'
      || code === 'MESSAGE_CURSOR_INVALID'
      || status === 405
      || status === 413) {
      return '消息请求暂时无法处理，请更新应用后重试。';
    }
    return '消息服务暂时不可用，请稍后重试。';
  }

  private emptySummary(): UnreadSummary {
    return { total: 0, categories: {}, beforeCursor: null };
  }
}
