import '@angular/compiler';

import { environment } from 'src/environments/environment';
import { localCapabilities } from 'src/environments/deployment';
import { HttpClient, provideHttpClient } from '@angular/common/http';
import {
  HttpTestingController,
  provideHttpClientTesting,
} from '@angular/common/http/testing';
import { Component, NgZone } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { BehaviorSubject, Subject } from 'rxjs';
import { API, isGatewayUrl } from 'src/app/configs/api.config';
import { getServiceRegion, setServiceRegion } from 'src/app/configs/service-region.config';
import { removeDeviceCatalog } from 'src/app/core/device-v2/device-catalog-cache';
import { wiFiProvCloudBoundary } from 'src/app/core/device-v2/provisioning/wifiprov-cloud-boundary';
import type { CurrentUser } from 'src/app/core/model/response.model';
import { AppVisibilityService } from 'src/app/core/services/app-visibility.service';
import { DataService } from 'src/app/core/services/data.service';
import { DeviceV2SharingService } from 'src/app/core/services/device-v2-sharing.service';
import { NtfyService } from 'src/app/core/services/ntfy.service';
import { ReceivedShareRefreshService } from 'src/app/core/services/received-share-refresh.service';
import { MessageItem, MessagePage, UnreadSummary } from './message.model';
import { MessageService } from './message.service';
import { bindAuthSessionScope, captureAuthSessionScope } from '../../core/services/auth-session-scope';
import { DOT_STORAGE_KEY, LocalMessageDots, unreadSnapshot } from './message-local-dots';

@Component({ template: '{{ inbox.items[0]?.title }}|{{ inbox.unreadTotal }}' })
class InboxPreviewComponent {
  inbox!: MessageService;
}

const originalDeployment = environment.deployment;
beforeEach(() => { environment.deployment = localCapabilities; });
afterEach(() => { environment.deployment = originalDeployment; });

describe('MessageService', () => {
  let service: MessageService;
  let httpTesting: HttpTestingController;
  let dataService: {
    auth: Record<string, string> | null;
    sessionEpoch: number;
    authDataExpire: Subject<boolean>;
    authRestoreCompleted: BehaviorSubject<boolean>;
    userDataLoader: BehaviorSubject<boolean>;
  };
  let appVisibility: { active: BehaviorSubject<boolean> };
  let ntfyMessageIds: Subject<string>;
  let inboxRecovered: Subject<() => boolean>;

  beforeEach(() => {
    dataService = {
      auth: {
        accessToken: 'access-1',
        refreshToken: 'refresh-1',
        tokenType: 'Bearer',
      },
      sessionEpoch: 1,
      authDataExpire: new Subject<boolean>(),
      authRestoreCompleted: new BehaviorSubject(true),
      userDataLoader: new BehaviorSubject(true),
    };
    appVisibility = { active: new BehaviorSubject(true) };
    ntfyMessageIds = new Subject<string>();
    inboxRecovered = new Subject<() => boolean>();

    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
      ],
    });

    service = new MessageService(
      TestBed.inject(HttpClient),
      dataService as unknown as DataService,
      appVisibility as unknown as AppVisibilityService,
      { messageIds$: ntfyMessageIds, inboxRecovered$: inboxRecovered } as unknown as NtfyService,
    );
    httpTesting = TestBed.inject(HttpTestingController);
  });

  afterEach(() => {
    httpTesting.verify();
    vi.restoreAllMocks();
  });

  it('makes closed deployment startup, foreground events and explicit inbox operations inert', async () => {
    vi.spyOn(service, 'available', 'get').mockReturnValue(false);
    await service.init();
    dataService.userDataLoader.next(true);
    appVisibility.active.next(false); appVisibility.active.next(true);
    ntfyMessageIds.next('message-1');
    await Promise.resolve();
    await service.loadFirst(); await service.loadMore(); await service.refresh();
    expect(await service.getMessage('message-1')).toBeNull();
    expect(await service.markRead('message-1')).toBeNull();
    expect(await service.markAllRead()).toBeNull();
    expect(await service.deleteMessage('message-1')).toBeNull();
    expect(service.unreadTotal).toBe(0);
    httpTesting.expectNone(() => true);
  });

  it('waits for restored authentication before initializing cold message links', async () => {
    dataService.auth = null; dataService.authRestoreCompleted.next(false);
    const pending = service.init();
    httpTesting.expectNone(() => true);
    dataService.auth = { accessToken: 'restored', refreshToken: 'refresh', tokenType: 'Bearer' };
    dataService.sessionEpoch++;
    dataService.authRestoreCompleted.next(true);
    await settleAsync();
    flushFirstPage([], null, { total: 0, categories: {}, beforeCursor: null });
    await pending; expect(service.hasLoaded).toBe(true);
    expect(dataService.authRestoreCompleted.observed).toBe(false);
  });

  it('bounds restoration wait, unsubscribes, and permits an explicit retry', async () => {
    vi.useFakeTimers();
    try {
      dataService.auth = null; dataService.authRestoreCompleted.next(false);
      const failed = expect(service.init()).rejects.toThrow('MESSAGE_AUTH_RESTORE_UNAVAILABLE');
      await vi.advanceTimersByTimeAsync(15000); await failed;
      expect(service.errorMessage).toContain('恢复超时');
      expect(dataService.authRestoreCompleted.observed).toBe(false);
      httpTesting.expectNone(() => true);
      dataService.auth = { accessToken: 'restored', refreshToken: 'refresh', tokenType: 'Bearer' };
      dataService.sessionEpoch++; dataService.authRestoreCompleted.next(true);
      const retried = service.init();
      flushFirstPage([], null, { total: 0, categories: {}, beforeCursor: null });
      await retried; expect(service.hasLoaded).toBe(true); expect(service.errorMessage).toBeNull();
    } finally { vi.useRealTimers(); }
  });

  it('only accepts typed canonical actions from matching authenticated message details', async () => {
    const valid = { type: 'share_invitation', invitationId: 'A'.repeat(22) };
    for (const [action, expected] of [[valid, valid], [null, null],
      [{ ...valid, url: 'https://outside.invalid' }, null], [{ ...valid, invitationId: 'bad' }, null],
      [{ type: 'open_url', url: 'diandeng://share/' + 'A'.repeat(43) }, null]] as const) {
      const pending = service.getMessage('target');
      httpTesting.expectOne(API.MESSAGE.DETAIL('target')).flush(envelope(message('target', {
        type: 'share.invitation', category: 'device_sharing', action: action as any,
      })));
      expect((await pending)?.action).toEqual(expected);
    }
    const spoof = service.getMessage('target');
    httpTesting.expectOne(API.MESSAGE.DETAIL('target')).flush(envelope(message('target', {
      body: 'Invitation: ' + valid.invitationId, action: valid as any,
    })));
    expect((await spoof)?.action).toBeNull();
    const mismatched = service.getMessage('target');
    const rejection = expect(mismatched).rejects.toThrow('Message identity mismatch');
    httpTesting.expectOne(API.MESSAGE.DETAIL('target')).flush(envelope(message('other')));
    await rejection;
  });

  it.each(['network', 'unavailable', 'invalid'] as const)(
    'keeps the new list and its cursor if only the unread count fails (%s)', async kind => {
      const first = service.loadFirst();
      const old = { total: 8, categories: { device_sharing: 8 }, beforeCursor: 'old' };
      flushFirstPage([message('old')], null, old);
      await first;
      const next = service.refresh();
      const badge = httpTesting.expectOne(API.MESSAGE.UNREAD_SUMMARY);
      if (kind === 'invalid') badge.flush(envelope({ ...old, categories: null }));
      else if (kind === 'network') badge.error(new ProgressEvent('error'));
      else badge.flush(null, { status: 503, statusText: 'Unavailable' });
      await settleAsync();
      httpTesting.expectOne(req => req.url === API.MESSAGE.COLLECTION)
        .flush(envelope({ items: [message('new')], nextCursor: 'more' }));
      await expect(next).resolves.toBeUndefined();
      expect(service.items.map(row => row.id)).toEqual(['new']);
      expect(service.nextCursor).toBe('more');
      expect(service.errorMessage).toBeNull();
      expect(service.unreadUnavailable).toBe(true);
      const recovery = service.refresh();
      flushFirstPage([message('new')], 'more', { total: 1, categories: { device_sharing: 1 }, beforeCursor: 'new' });
      await recovery;
      expect(service.unreadUnavailable).toBe(false);
      expect(service.unreadTotal).toBe(1);
    });

  it('does not apply a partial response on access denial or across accounts', async () => {
    const cold = service.loadFirst();
    httpTesting.expectOne(req => req.url === API.MESSAGE.COLLECTION)
      .flush(envelope({ items: [message('denied')], nextCursor: null }));
    httpTesting.expectOne(API.MESSAGE.UNREAD_SUMMARY).flush(null, { status: 403, statusText: 'Forbidden' });
    await expect(cold).rejects.toMatchObject({ status: 403 });
    expect(service.hasLoaded).toBe(false);
    const denied = service.loadFirst();
    httpTesting.expectOne(req => req.url === API.MESSAGE.COLLECTION)
      .flush(envelope({ items: [message('secret')], nextCursor: null }));
    httpTesting.expectOne(API.MESSAGE.UNREAD_SUMMARY).flush({ status: 401, data: null });
    await expect(denied).rejects.toMatchObject({ httpStatus: 401 });
    expect(service.items).toEqual([]);
    const old = service.loadFirst();
    httpTesting.expectOne(API.MESSAGE.UNREAD_SUMMARY).flush(null, { status: 503, statusText: 'Unavailable' });
    ++dataService.sessionEpoch;
    httpTesting.expectOne(req => req.url === API.MESSAGE.COLLECTION)
      .flush(envelope({ items: [message('other-account')], nextCursor: null }));
    await old;
    expect(service.items).toEqual([]);
    expect(service.unreadUnavailable).toBe(false);
  });

  it('bounds a hung unread counter and does not reuse an earlier bulk cursor', async () => {
    vi.useFakeTimers();
    try {
      const pending = service.loadFirst();
      httpTesting.expectOne(req => req.url === API.MESSAGE.COLLECTION)
        .flush(envelope({ items: [message('live')], nextCursor: null }));
      const badge = httpTesting.expectOne(API.MESSAGE.UNREAD_SUMMARY);
      await vi.advanceTimersByTimeAsync(15000);
      expect(badge.cancelled).toBe(true);
      await pending;
      expect(service.items[0]?.id).toBe('live');
      expect(service.loading).toBe(false);
      expect(service.unreadUnavailable).toBe(true);
      const fresh = service.refresh();
      flushFirstPage([message('live')], null, { total: 1, categories: { system: 1 }, beforeCursor: 'old' });
      await fresh;
      const invalid = service.refresh();
      flushFirstPage([message('live')], null, { total: 1, categories: {}, beforeCursor: 5 as never });
      await invalid;
      expect(await service.markAllRead()).toBeNull();
      expect(service.unreadUnavailable).toBe(true);
      httpTesting.expectNone(API.MESSAGE.MARK_ALL_READ);
    } finally {
      vi.useRealTimers();
    }
  });

  it('loads the first page and summary with the V2 filter contract', async () => {
    const pending = service.loadFirst({
      category: 'device_sharing',
      unread: true,
      limit: 2,
    });

    const listRequest = httpTesting.expectOne(request =>
      request.url === API.MESSAGE.COLLECTION
    );
    expect(listRequest.request.method).toBe('GET');
    expect(listRequest.request.params.keys().sort()).toEqual([
      'category',
      'limit',
      'unread',
    ]);
    expect(listRequest.request.params.get('category')).toBe('device_sharing');
    expect(listRequest.request.params.get('unread')).toBe('true');
    expect(listRequest.request.params.get('limit')).toBe('2');
    expect(listRequest.request.params.has('uuid')).toBe(false);
    expect(listRequest.request.params.has('token')).toBe(false);
    expect(listRequest.request.params.has('page')).toBe(false);

    const summaryRequest = httpTesting.expectOne(API.MESSAGE.UNREAD_SUMMARY);
    expect(summaryRequest.request.method).toBe('GET');
    listRequest.flush(envelope<MessagePage>({
      items: [message('message-1')],
      nextCursor: 'next-1',
    }));
    summaryRequest.flush(envelope<UnreadSummary>({
      total: 1,
      categories: { device_sharing: 1 },
      beforeCursor: 'before-1',
    }));

    await pending;
    expect(service.items.map(item => item.id)).toEqual(['message-1']);
    expect(service.unreadTotal).toBe(1);
    expect(service.nextCursor).toBe('next-1');
    expect(service.hasMore).toBe(true);
    expect(service.hasLoaded).toBe(true);
    expect(service.loading).toBe(false);

    expect(isGatewayUrl(API.MESSAGE.COLLECTION)).toBe(true);
    expect(isGatewayUrl(API.MESSAGE.DETAIL('id/with/slash'))).toBe(true);
    expect(isGatewayUrl(API.MESSAGE.READ('message-1'))).toBe(true);
    expect(isGatewayUrl(API.MESSAGE.MARK_ALL_READ)).toBe(true);
    expect(isGatewayUrl(API.NOTIFICATION_INSTALLATIONS.COLLECTION)).toBe(true);
    expect(isGatewayUrl(API.NOTIFICATION_INSTALLATIONS.DETAIL('install/1'))).toBe(true);
  });

  it('rejects filters that the Gateway cannot accept before sending a request', async () => {
    await expect(service.loadFirst({ category: 'a'.repeat(33) })).rejects.toThrow(
      'Message category filter is invalid.',
    );
    await expect(service.loadFirst({ limit: 51 })).rejects.toThrow(
      'Message list limit must be an integer from 1 to 50.',
    );
  });

  it('passes the opaque cursor and dedupes appended pages by message id', async () => {
    const first = service.loadFirst({ limit: 2 });
    flushFirstPage(
      [message('message-1'), message('message-2', { title: 'old title' })],
      'opaque-cursor',
      { total: 2, categories: { device_sharing: 2 }, beforeCursor: 'before-1' },
    );
    await first;

    const more = service.loadMore();
    const request = httpTesting.expectOne(value =>
      value.url === API.MESSAGE.COLLECTION
      && value.params.get('cursor') === 'opaque-cursor'
    );
    expect(request.request.params.get('limit')).toBe('2');
    request.flush(envelope<MessagePage>({
      items: [
        message('message-2', { title: 'new title' }),
        message('message-3'),
      ],
      nextCursor: null,
    }));
    await more;

    expect(service.items.map(item => item.id)).toEqual([
      'message-1',
      'message-2',
      'message-3',
    ]);
    expect(service.items[1].title).toBe('new title');
    expect(service.hasMore).toBe(false);
    expect(service.loadingMore).toBe(false);
  });

  it.each([
    { outcome: 'successful', failed: false, expectedId: 'refreshed-message', nextCursor: 'new-cursor' },
    { outcome: 'failed', failed: true, expectedId: 'initial-message', nextCursor: 'old-cursor' },
  ])('unblocks pagination after a $outcome refresh supersedes a page', async ({ failed, expectedId, nextCursor }) => {
    const summary: UnreadSummary = { total: 0, categories: {}, beforeCursor: null };
    const first = service.loadFirst();
    flushFirstPage([message('initial-message')], 'old-cursor', summary);
    await first;

    const stalePage = service.loadMore();
    const staleRequest = httpTesting.expectOne(request =>
      request.url === API.MESSAGE.COLLECTION && request.params.get('cursor') === 'old-cursor'
    );
    expect(service.loadingMore).toBe(true);

    const refresh = service.refresh();
    if (failed) {
      const refreshList = httpTesting.expectOne(request =>
        request.url === API.MESSAGE.COLLECTION && !request.params.has('cursor')
      );
      const refreshSummary = httpTesting.expectOne(API.MESSAGE.UNREAD_SUMMARY);
      refreshList.flush(null, { status: 503, statusText: 'Unavailable' });
      refreshSummary.flush(envelope(summary));
      await expect(refresh).rejects.toMatchObject({ status: 503 });
    } else {
      flushFirstPage([message('refreshed-message')], nextCursor, summary);
      await refresh;
    }
    expect(service.loadingMore).toBe(false);

    const currentPage = service.loadMore();
    const currentRequest = httpTesting.expectOne(request =>
      request.url === API.MESSAGE.COLLECTION && request.params.get('cursor') === nextCursor
    );
    staleRequest.flush(envelope<MessagePage>({ items: [message('stale-message')], nextCursor: null }));
    await stalePage;
    expect(service.items.map(item => item.id)).toEqual([expectedId]);
    expect(service.nextCursor).toBe(nextCursor);
    expect(service.loadingMore).toBe(true);

    currentRequest.flush(envelope<MessagePage>({ items: [message('current-message')], nextCursor: null }));
    await currentPage;
    expect(service.items.map(item => item.id)).toEqual([expectedId, 'current-message']);
    expect(service.loadingMore).toBe(false);
  });

  it('uses detail, read, and delete endpoints and converges local state', async () => {
    const first = service.loadFirst();
    flushFirstPage(
      [message('message-1'), message('message-2')],
      null,
      { total: 2, categories: { device_sharing: 2 }, beforeCursor: 'before-1' },
    );
    await first;

    const detailPending = service.getMessage('message-1');
    const detailRequest = httpTesting.expectOne(API.MESSAGE.DETAIL('message-1'));
    expect(detailRequest.request.method).toBe('GET');
    detailRequest.flush(envelope(message('message-1', { body: 'detail body' })));
    await expect(detailPending).resolves.toMatchObject({ body: 'detail body' });

    const readPending = service.markRead('message-1');
    const readRequest = httpTesting.expectOne(API.MESSAGE.READ('message-1'));
    expect(readRequest.request.method).toBe('POST');
    expect(readRequest.request.body).toBeNull();
    readRequest.flush(envelope({ id: 'message-1', readAt: 100 }));
    await settleAsync();
    httpTesting.expectOne(API.MESSAGE.UNREAD_SUMMARY).flush(
      envelope<UnreadSummary>({
        total: 1,
        categories: { device_sharing: 1 },
        beforeCursor: 'before-2',
      }),
    );
    await expect(readPending).resolves.toEqual({ id: 'message-1', readAt: 100 });
    expect(service.items[0]).toMatchObject({ readAt: 100, unread: false });
    expect(service.unreadTotal).toBe(1);

    const deletePending = service.deleteMessage('message-2');
    const deleteRequest = httpTesting.expectOne(API.MESSAGE.DETAIL('message-2'));
    expect(deleteRequest.request.method).toBe('DELETE');
    deleteRequest.flush(envelope({ id: 'message-2', deletedAt: 200 }));
    await settleAsync();
    httpTesting.expectOne(API.MESSAGE.UNREAD_SUMMARY).flush(
      envelope<UnreadSummary>({ total: 0, categories: {}, beforeCursor: null }),
    );
    await expect(deletePending).resolves.toEqual({ id: 'message-2', deletedAt: 200 });
    expect(service.items.map(item => item.id)).toEqual(['message-1']);
    expect(service.unreadTotal).toBe(0);
  });

  it.each(['read', 'delete'] as const)(
    'keeps the pushed row and fresh badge when a %s overtakes the list and notification detail',
    async operation => {
      const initialized = service.init();
      const summary = { total: 1, categories: { device_sharing: 1 }, beforeCursor: 'old' };
      flushFirstPage([message('old')], null, summary);
      await initialized;
      const detail = service.getMessage('old');
      const lateDetail = httpTesting.expectOne(API.MESSAGE.DETAIL('old'));
      ntfyMessageIds.next('new');
      await settleAsync();
      const list = httpTesting.expectOne(req => req.url === API.MESSAGE.COLLECTION);
      const oldSummary = httpTesting.expectOne(API.MESSAGE.UNREAD_SUMMARY);

      const mutation = operation === 'read' ? service.markRead('old') : service.deleteMessage('old');
      httpTesting.expectOne(operation === 'read' ? API.MESSAGE.READ('old') : API.MESSAGE.DETAIL('old'))
        .flush(envelope(operation === 'read' ? { id: 'old', readAt: 42 } : { id: 'old', deletedAt: 42 }));
      await settleAsync();
      httpTesting.expectOne(API.MESSAGE.UNREAD_SUMMARY).flush(envelope({ ...summary, beforeCursor: 'new' }));
      await mutation;

      list.flush(envelope<MessagePage>({ items: [message('new'), message('old')], nextCursor: 'cursor' }));
      if (operation === 'read') {
        oldSummary.flush(envelope({ total: 2, categories: { device_sharing: 2 }, beforeCursor: 'stale' }));
      } else {
        oldSummary.flush(null, { status: 503, statusText: 'Unavailable' });
      }
      await settleAsync();
      lateDetail.flush(envelope(message('old')));
      const result = await detail;
      expect(service.items[0]).toMatchObject({ id: 'new', unread: true });
      if (operation === 'read') {
        expect(result).toMatchObject({ id: 'old', readAt: 42, unread: false });
        expect(service.items[1]).toMatchObject({ id: 'old', readAt: 42, unread: false });
      } else {
        expect(result).toBeNull();
        expect(service.items).toHaveLength(1);
      }
      expect(service.nextCursor).toBe('cursor');
      expect(service.summary).toEqual({ ...summary, beforeCursor: 'new' });
      expect(service.errorMessage).toBeNull();
      expect(service.loading).toBe(false);
    },
  );

  it('keeps unread pagination moving when a notification detail is read before its page arrives', async () => {
    const first = service.loadFirst({ unread: true });
    flushFirstPage([message('first')], 'page-2', {
      total: 3, categories: { device_sharing: 3 }, beforeCursor: 'first',
    });
    await first;
    const more = service.loadMore();
    const list = httpTesting.expectOne(req => req.params.get('cursor') === 'page-2');
    const read = service.markRead('linked');
    httpTesting.expectOne(API.MESSAGE.READ('linked')).flush(envelope({ id: 'linked', readAt: 42 }));
    await settleAsync();
    httpTesting.expectOne(API.MESSAGE.UNREAD_SUMMARY).flush(envelope({
      total: 2, categories: { device_sharing: 2 }, beforeCursor: 'first',
    }));
    await read;
    list.flush(envelope<MessagePage>({ items: [message('linked'), message('last')], nextCursor: null }));
    await more;
    expect(service.items.map(item => item.id)).toEqual(['first', 'last']);
    expect(service.loadingMore).toBe(false);
    expect(service.nextCursor).toBeNull();
  });

  describe('device-local message dots', () => {
    const count = (total: number, beforeCursor: string | null): UnreadSummary =>
      ({ total, categories: { device_sharing: total }, beforeCursor });
    const login = (uuid = 'local-dot-owner') => {
      dataService.sessionEpoch++;
      dataService.auth = { uuid };
      Object.assign(dataService, { isAuthCommitted: true });
      bindAuthSessionScope(dataService.auth as never, captureAuthSessionScope(), () => true);
    };
    const load = async (rows: MessageItem[], total = rows.length, newest = rows[0]?.id ?? null) => {
      const pending = service.loadFirst();
      flushFirstPage(rows, null, count(total, newest));
      await pending;
    };
    const unreadPage = () => httpTesting.expectOne(req => req.method === 'GET'
      && req.url === API.MESSAGE.COLLECTION && req.params.get('unread') === 'true'
      && req.params.get('limit') === '50' && !req.params.has('category'));
    let saved: string | null;
    beforeEach(() => {
      saved = localStorage.getItem(DOT_STORAGE_KEY);
      localStorage.removeItem(DOT_STORAGE_KEY);
      login();
    });
    afterEach(() => {
      vi.restoreAllMocks();
      if (saved === null) localStorage.removeItem(DOT_STORAGE_KEY);
      else localStorage.setItem(DOT_STORAGE_KEY, saved);
      httpTesting.expectNone(API.MESSAGE.MARK_ALL_READ);
    });

    it('deducts seen rows once, leaves grey actionable and never changes the wire unread flag', async () => {
      await load([message('first'), message('older')]);
      const epoch = service.sessionEpoch;
      const [first, older] = service.items;
      service.markVisible([first, first], epoch);
      expect(service.unreadTotal).toBe(1);
      expect(service.summary.categories['device_sharing']).toBe(1);
      service.markVisible([older], epoch);
      expect(service.unreadTotal).toBe(0);
      expect(service.dotTotal).toBe(2);
      expect(await service.markAllRead()).toBe(2);
      service.markVisible([first], epoch);
      expect(service.localMarks.get(first.id)).toBe('dismissed');
      expect(service.dotTotal).toBe(0);
      expect(service.items.every(row => row.unread && row.readAt === null)).toBe(true);
      expect(localStorage.getItem(DOT_STORAGE_KEY)).not.toContain('body-');
      httpTesting.expectNone(() => true);
    });

    it('deducts only IDs still unread after remote reads, replacement and expiry', async () => {
      await load([message('a'), message('b')]);
      service.markVisible(service.items, service.sessionEpoch);
      await load([message('fresh'), message('a', { unread: false, readAt: 10 })], 1);
      expect(service.unreadTotal).toBe(1);
      expect(service.dotTotal).toBe(1);
      expect(service.localMarks.has('fresh')).toBe(false);
      const fresh = service.items[0];
      service.markVisible([fresh], service.sessionEpoch);
      const deleting = service.deleteMessage('fresh');
      httpTesting.expectOne(API.MESSAGE.DETAIL('fresh')).flush(envelope({ id: 'fresh', deletedAt: 20 }));
      await settleAsync();
      httpTesting.expectOne(API.MESSAGE.UNREAD_SUMMARY).flush(envelope(count(0, null)));
      await deleting;
      expect(service.unreadTotal).toBe(0);
      expect(service.dotTotal).toBe(0);
    });

    it('restores only the same authority, region and UUID while retiring old epochs, including same-UUID relogin', async () => {
      const region = getServiceRegion();
      try {
        await load([message('a'), message('b')]);
        const old = service.items;
        const epoch = service.sessionEpoch;
        service.markVisible([old[0]], epoch);
        const pending = service.markAllRead();
        login();
        await expect(pending).resolves.toBeNull();
        await load([message('a'), message('b')]);
        service.markVisible([old[1]], epoch);
        expect(service.localMarks.get('a')).toBe('seen');
        expect(service.unreadTotal).toBe(1);
        login('other-dot-owner');
        await load([message('a')]);
        expect(service.unreadTotal).toBe(1);
        setServiceRegion(region === 'China' ? 'Global' : 'China');
        login();
        await load([message('a')]);
        expect(service.unreadTotal).toBe(1);
        setServiceRegion(region);
        login();
        await load([message('a')]);
        expect(service.unreadTotal).toBe(0);
      } finally { setServiceRegion(region); }
    });

    it('rejects late viewport and snapshot updates across a region switch even without an epoch bump', async () => {
      const region = getServiceRegion();
      try {
        await load([message('a')], 2);
        const pending = service.markAllRead();
        const call = unreadPage();
        setServiceRegion(region === 'China' ? 'Global' : 'China');
        service.markVisible(service.items, service.sessionEpoch);
        call.flush(envelope({ items: [message('a'), message('b')], nextCursor: null }));
        await expect(pending).resolves.toBeNull();
        expect(service.localMarks.size).toBe(0);
        expect(localStorage.getItem(DOT_STORAGE_KEY)).toBeNull();
      } finally { setServiceRegion(region); }
    });

    it('keeps a newer push blue when a saved snapshot finishes late, including across pages', async () => {
      const first = service.init();
      flushFirstPage([message('old')], 'old', count(2, 'old'));
      await first;
      const marked = service.markAllRead();
      const snapshot = unreadPage();
      ntfyMessageIds.next('new');
      await settleAsync();
      flushFirstPage([message('new'), message('old'), message('oldest')], null, count(3, 'new'));
      await settleAsync();
      snapshot.flush(envelope({ items: [message('new'), message('old')], nextCursor: 'old' }));
      await settleAsync();
      const tail = unreadPage();
      expect(tail.request.params.get('cursor')).toBe('old');
      tail.flush(envelope({ items: [message('oldest')], nextCursor: null }));
      await expect(marked).resolves.toBe(2);
      expect(service.items.map(x => x.unread)).toEqual([true, true, true]);
      expect([...service.localMarks.keys()]).toEqual(['old', 'oldest']);
      expect(service.unreadTotal).toBe(1);
      expect(service.dotTotal).toBe(1);
      expect(service.summary.beforeCursor).toBe('new');
    });

    it('does not discard a pending list or its queued push when a detail enabled the local action first', async () => {
      const initial = service.init();
      const late = httpTesting.expectOne(req => req.url === API.MESSAGE.COLLECTION);
      httpTesting.expectOne(API.MESSAGE.UNREAD_SUMMARY).flush(envelope(count(1, 'old')));
      const read = service.markRead('open');
      httpTesting.expectOne(API.MESSAGE.READ('open')).flush(envelope({ id: 'open', readAt: 10 }));
      await settleAsync();
      httpTesting.expectOne(API.MESSAGE.UNREAD_SUMMARY).flush(envelope(count(1, 'old')));
      await read;
      const marked = service.markAllRead();
      const page = unreadPage();
      ntfyMessageIds.next('during');
      await settleAsync();
      httpTesting.expectNone(() => true);
      page.flush(envelope({ items: [message('old')], nextCursor: null }));
      await marked;
      late.flush(envelope({ items: [message('old')], nextCursor: null }));
      await initial;
      await settleAsync();
      flushFirstPage([message('during'), message('old')], null, count(2, 'during'));
      await settleAsync();
      expect(service.items.map(item => item.id)).toEqual(['during', 'old']);
      expect(service.unreadTotal).toBe(1);
      ntfyMessageIds.next('later');
      await settleAsync();
      flushFirstPage([message('later'), message('during'), message('old')], null, count(3, 'later'));
      await settleAsync();
      expect(service.unreadTotal).toBe(2);
    });

    it('retires a superseded bulk lookup and reconciles an off-page mark without opening any detail', async () => {
      await load([message('a')], 2);
      const older = service.markAllRead();
      const first = unreadPage();
      const newer = service.markAllRead();
      const result = envelope({ items: [message('a'), message('b')], nextCursor: null });
      unreadPage().flush(result);
      expect(await newer).toBe(2);
      first.flush(result);
      await expect(older).resolves.toBeNull();
      await load([message('a')], 2);
      expect(service.dotTotal).toBe(0);
      httpTesting.expectNone(() => true);
      login();
      await load([message('a')], 2);
      expect(service.unreadUnavailable).toBe(true);
      unreadPage().flush(result);
      await settleAsync();
      expect(service.dotTotal).toBe(0);
      expect(service.unreadTotal).toBe(0);
    });

    it('does not partially dismiss when the next page fails, a cursor repeats or storage rejects', async () => {
      await load([message('a')], 2);
      service.markVisible(service.items, service.sessionEpoch);
      const before = localStorage.getItem(DOT_STORAGE_KEY);
      for (const reason of ['offline', 'duplicate', 'quota']) {
        const pending = service.markAllRead();
        unreadPage().flush(envelope({ items: [message('a')], nextCursor: 'a' }));
        await settleAsync();
        const tail = unreadPage();
        if (reason === 'offline') tail.flush({}, { status: 503, statusText: 'offline' });
        else {
          if (reason === 'quota') vi.spyOn(localStorage, 'setItem').mockImplementationOnce(() => { throw new Error('quota'); });
          tail.flush(envelope({ items: [message(reason === 'duplicate' ? 'a' : 'b')], nextCursor: null }));
        }
        await expect(pending).rejects.toBeTruthy();
        expect(localStorage.getItem(DOT_STORAGE_KEY)).toBe(before);
        expect(service.localMarks.get('a')).toBe('seen');
        expect(service.dotTotal).toBe(2);
      }
    });

    it('keeps a full day of IDs across 50-row pages without reviving earlier dismissals', async () => {
      const rows = Array.from({ length: 8640 }, (_, i) => message('alarm-' + i));
      let start = 0;
      const ids = await unreadSnapshot(count(rows.length, rows[0].id), new Map(), async cursor => {
        expect(cursor).toBe(rows[start - 1]?.id);
        const items = rows.slice(start, start + 50);
        start += items.length;
        return { items, nextCursor: start < rows.length ? items.at(-1)!.id : null };
      });
      const dots = new LocalMessageDots();
      dots.bind('fixture');
      dots.update('fixture', [...ids.keys()], 'dismissed');
      dots.update('fixture', ['new'], 'seen');
      const restored = new LocalMessageDots();
      restored.bind('fixture');
      expect(restored.marks().size).toBe(8641);
      expect(restored.marks().get('alarm-0')).toBe('dismissed');
      expect(restored.marks().get('alarm-8639')).toBe('dismissed');
    });

    it('rejects a nonterminal tail even at the expected count and keeps both local kinds intact', async () => {
      await load([message('a')], 2);
      service.markVisible(service.items, service.sessionEpoch);
      const marking = service.markAllRead();
      unreadPage().flush(envelope({ items: [message('a'), message('b')], nextCursor: 'b' }));
      await expect(marking).rejects.toBeTruthy();
      expect(service.localMarks.get('a')).toBe('seen');
      expect(service.localMarks.has('b')).toBe(false);
      expect(service.dotTotal).toBe(2);
    });
  });

  it('keeps an externally read detail out of an in-flight unread page and its stale badge', async () => {
    const unread = { total: 1, categories: { device_sharing: 1 }, beforeCursor: 'first' };
    const first = service.loadFirst({ unread: true });
    flushFirstPage([message('old')], null, unread);
    await first;
    const refresh = service.refresh();
    const list = httpTesting.expectOne(req => req.url === API.MESSAGE.COLLECTION);
    const oldSummary = httpTesting.expectOne(API.MESSAGE.UNREAD_SUMMARY);
    const detail = service.getMessage('old');
    httpTesting.expectOne(API.MESSAGE.DETAIL('old')).flush(envelope(message('old', { unread: false, readAt: 42 })));
    await settleAsync();
    httpTesting.expectOne(API.MESSAGE.UNREAD_SUMMARY).flush(envelope({
      total: 0, categories: {}, beforeCursor: null,
    }));
    await detail;
    expect(service.items).toEqual([]);
    list.flush(envelope({ items: [message('old')], nextCursor: 'next' }));
    oldSummary.flush(envelope(unread));
    await refresh;
    expect(service.items).toEqual([]);
    expect(service.unreadTotal).toBe(0);
    expect(service.nextCursor).toBe('next');
  });

  it('drops stale responses after an account switch', async () => {
    const stalePending = service.loadFirst();
    const staleList = httpTesting.expectOne(request =>
      request.url === API.MESSAGE.COLLECTION
    );
    const staleSummary = httpTesting.expectOne(API.MESSAGE.UNREAD_SUMMARY);

    dataService.sessionEpoch += 1;
    dataService.auth = {
      accessToken: 'access-2',
      refreshToken: 'refresh-2',
      tokenType: 'Bearer',
    };
    dataService.authDataExpire.next(true);
    staleList.flush(envelope<MessagePage>({
      items: [message('old-account-message')],
      nextCursor: 'old-cursor',
    }));
    staleSummary.flush(envelope<UnreadSummary>({
      total: 1,
      categories: { device_sharing: 1 },
      beforeCursor: 'old-before',
    }));
    await stalePending;
    expect(service.items).toEqual([]);
    expect(service.unreadTotal).toBe(0);
    expect(service.nextCursor).toBeNull();

    const currentPending = service.loadFirst();
    flushFirstPage(
      [message('new-account-message')],
      null,
      { total: 1, categories: { device_sharing: 1 }, beforeCursor: 'new-before' },
    );
    await currentPending;
    expect(service.items.map(item => item.id)).toEqual(['new-account-message']);
  });

  it('recovers an invalid pagination cursor from the first page', async () => {
    const first = service.loadFirst();
    flushFirstPage(
      [message('message-1')],
      'invalid-cursor',
      { total: 1, categories: { device_sharing: 1 }, beforeCursor: 'before-1' },
    );
    await first;

    const pending = service.loadMore();
    const invalidRequest = httpTesting.expectOne(request =>
      request.url === API.MESSAGE.COLLECTION
      && request.params.get('cursor') === 'invalid-cursor'
    );
    invalidRequest.flush(
      {
        status: 400,
        errorCode: 'MESSAGE_CURSOR_INVALID',
        errorMessage: 'cursor is invalid',
        data: null,
      },
      { status: 400, statusText: 'Bad Request' },
    );
    await settleAsync();

    const retryList = httpTesting.expectOne(request =>
      request.url === API.MESSAGE.COLLECTION && !request.params.has('cursor')
    );
    const retrySummary = httpTesting.expectOne(API.MESSAGE.UNREAD_SUMMARY);
    retryList.flush(envelope<MessagePage>({
      items: [message('message-2')],
      nextCursor: null,
    }));
    retrySummary.flush(envelope<UnreadSummary>({
      total: 1,
      categories: { device_sharing: 1 },
      beforeCursor: 'before-2',
    }));
    await pending;
    expect(service.items.map(item => item.id)).toEqual(['message-2']);
    expect(service.errorMessage).toBeNull();
  });

  it('converges MESSAGE_NOT_FOUND and never exposes server diagnostics', async () => {
    const first = service.loadFirst();
    flushFirstPage(
      [message('message-1')],
      null,
      { total: 1, categories: { device_sharing: 1 }, beforeCursor: 'before-1' },
    );
    await first;

    const detailPending = service.getMessage('message-1');
    httpTesting.expectOne(API.MESSAGE.DETAIL('message-1')).flush(
      {
        status: 404,
        errorCode: 'MESSAGE_NOT_FOUND',
        errorMessage: 'internal resource details',
        data: null,
      },
      { status: 404, statusText: 'Not Found' },
    );
    await settleAsync();
    httpTesting.expectOne(API.MESSAGE.UNREAD_SUMMARY).flush(
      envelope<UnreadSummary>({ total: 0, categories: {}, beforeCursor: null }),
    );
    await expect(detailPending).resolves.toBeNull();
    expect(service.items).toEqual([]);
    expect(service.errorMessage).toBeNull();

    const failedRefresh = service.loadFirst();
    const listRequest = httpTesting.expectOne(request =>
      request.url === API.MESSAGE.COLLECTION
    );
    const summaryRequest = httpTesting.expectOne(API.MESSAGE.UNREAD_SUMMARY);
    listRequest.flush(
      {
        status: 503,
        errorCode: 'AILY_UNAVAILABLE',
        errorMessage: 'sensitive upstream diagnostic',
        data: null,
      },
      { status: 503, statusText: 'Service Unavailable' },
    );
    summaryRequest.flush(envelope<UnreadSummary>({
      total: 0,
      categories: {},
      beforeCursor: null,
    }));
    await expect(failedRefresh).rejects.toBeTruthy();
    expect(service.errorMessage).toBe('消息服务暂时不可用，请稍后重试。');
    expect(service.errorMessage).not.toContain('upstream');
  });

  it.each(['read', 'delete'] as const)(
    'returns null when the account changes during a successful %s summary refresh',
    async operation => {
      const first = service.loadFirst();
      flushFirstPage(
        [message('message-1')],
        null,
        { total: 1, categories: { device_sharing: 1 }, beforeCursor: 'before-1' },
      );
      await first;

      const pending = operation === 'read'
        ? service.markRead('message-1')
        : service.deleteMessage('message-1');
      const mutation = httpTesting.expectOne(operation === 'read'
        ? API.MESSAGE.READ('message-1')
        : API.MESSAGE.DETAIL('message-1'));
      expect(mutation.request.method).toBe(operation === 'read' ? 'POST' : 'DELETE');
      mutation.flush(envelope(operation === 'read'
        ? { id: 'message-1', readAt: 100 }
        : { id: 'message-1', deletedAt: 100 }));
      await settleAsync();
      const oldSummary = httpTesting.expectOne(API.MESSAGE.UNREAD_SUMMARY);

      dataService.sessionEpoch += 1;
      dataService.auth = {
        accessToken: 'access-2',
        refreshToken: 'refresh-2',
        tokenType: 'Bearer',
      };
      dataService.authDataExpire.next(true);
      oldSummary.flush(envelope<UnreadSummary>({
        total: 0,
        categories: {},
        beforeCursor: null,
      }));

      await expect(pending).resolves.toBeNull();
      expect(service.items).toEqual([]);
      expect(service.unreadTotal).toBe(0);
    },
  );

  it('loads list and summary when initialized before the user becomes ready', async () => {
    dataService.auth = null;
    dataService.userDataLoader.next(false);
    await service.init();

    dataService.sessionEpoch += 1;
    dataService.auth = {
      accessToken: 'access-2',
      refreshToken: 'refresh-2',
      tokenType: 'Bearer',
    };
    dataService.authDataExpire.next(true);
    dataService.userDataLoader.next(true);
    await settleAsync();

    flushFirstPage(
      [message('message-after-login')],
      null,
      { total: 1, categories: { device_sharing: 1 }, beforeCursor: 'before-1' },
    );
    await settleAsync();

    expect(service.hasLoaded).toBe(true);
    expect(service.items.map(item => item.id)).toEqual(['message-after-login']);
    expect(service.unreadTotal).toBe(1);
  });

  describe('expiration checks while the inbox is open', () => {
    const survivor = message('keep');
    const remaining: UnreadSummary = { total: 1, categories: { device_sharing: 1 }, beforeCursor: survivor.id };
    const original: UnreadSummary = { total: 2, categories: { device_sharing: 2 }, beforeCursor: 'expiring' };

    beforeEach(() => {
      vi.useFakeTimers();
      vi.setSystemTime(Date.UTC(2026, 11, 19, 8));
    });

    afterEach(() => {
      try { service.reset(); } finally { vi.useRealTimers(); }
    });

    function expiring(): MessageItem {
      return message('expiring', { createdAt: Date.now(), visibleAt: Date.now(), expiresAt: Date.now() + 5000 });
    }

    async function initialize(): Promise<MessageItem> {
      const item = expiring();
      const initialized = service.init();
      flushFirstPage([item, survivor], 'page-2', original);
      await initialized;
      return item;
    }

    function detail() {
      return httpTesting.expectOne({ method: 'GET', url: API.MESSAGE.DETAIL('expiring') });
    }

    function missing(request: ReturnType<typeof detail>): void {
      request.flush({ status: 404, errorCode: 'MESSAGE_NOT_FOUND', data: null },
        { status: 404, statusText: 'Not Found' });
    }

    async function flushRemainingSummary(): Promise<void> {
      await vi.advanceTimersByTimeAsync(0);
      httpTesting.expectOne({ method: 'GET', url: API.MESSAGE.UNREAD_SUMMARY }).flush(envelope(remaining));
      await vi.advanceTimersByTimeAsync(0);
    }

    it('shares the automatic GET with a detail check and only removes the confirmed missing row', async () => {
      const item = await initialize();
      await vi.advanceTimersByTimeAsync(5999);
      httpTesting.expectNone(() => true);
      await vi.advanceTimersByTimeAsync(1);
      const automatic = detail();
      expect(service.items).toEqual([item, survivor]);
      const duplicate = service.recheckExpiration({ ...item });
      await vi.advanceTimersByTimeAsync(0);
      httpTesting.expectNone(() => true);
      missing(automatic);
      await flushRemainingSummary();
      expect(await duplicate).toBe(true);
      expect(service.items).toEqual([survivor]);
      expect(service.summary).toEqual(remaining);
      expect(service.nextCursor).toBe('page-2');
      expect(service.errorMessage).toBeNull();
      httpTesting.expectNone(() => true);
    });

    it.each(['visible', 'unavailable', 'untyped-404', 'wrong-status'] as const)(
      'retains the item without a tight retry loop when the server says %s', async outcome => {
        const item = await initialize();
        await vi.advanceTimersByTimeAsync(6000);
        const request = detail();
        const duplicate = service.recheckExpiration({ ...item });
        if (outcome === 'visible') {
          request.flush(envelope(item));
        } else if (outcome === 'unavailable') {
          request.flush({ errorCode: 'MESSAGE_UNAVAILABLE' }, { status: 503, statusText: 'Unavailable' });
        } else if (outcome === 'wrong-status') {
          request.flush({ errorCode: 'MESSAGE_NOT_FOUND' }, { status: 503, statusText: 'Unavailable' });
        } else {
          request.flush({}, { status: 404, statusText: 'Not Found' });
        }
        await vi.advanceTimersByTimeAsync(1000);
        httpTesting.expectNone(() => true);
        expect(await duplicate).toBe(outcome === 'visible' ? false : null);
        expect(service.items).toEqual([item, survivor]);
        expect(service.summary).toEqual(original);
        expect(service.nextCursor).toBe('page-2');
      },
    );

    it('stays idle while hidden and schedules the fresh row returned on foreground recovery', async () => {
      await initialize();
      appVisibility.active.next(false);
      await vi.advanceTimersByTimeAsync(6000);
      httpTesting.expectNone(() => true);
      appVisibility.active.next(true);
      await vi.advanceTimersByTimeAsync(0);
      const fresh = expiring();
      flushFirstPage([fresh, survivor], 'resumed', original);
      await vi.advanceTimersByTimeAsync(4999);
      httpTesting.expectNone(() => true);
      await vi.advanceTimersByTimeAsync(1001);
      missing(detail());
      await flushRemainingSummary();
      expect(service.items).toEqual([survivor]);
      expect(service.nextCursor).toBe('resumed');
      httpTesting.expectNone(() => true);
    });

    it.each(['account', 'expiry', 'hidden'] as const)(
      'ignores a late absence for the same id after a change of %s', async change => {
        const item = await initialize();
        await vi.advanceTimersByTimeAsync(6000);
        const previous = detail();
        const previousResult = service.recheckExpiration(item);
        if (change === 'account') {
          dataService.sessionEpoch++;
          dataService.authDataExpire.next(true);
        }
        // Keep the exact same ID and deadline across accounts to exercise the session guard.
        const replacement = { ...item, title: 'current',
          expiresAt: change === 'expiry' ? Date.now() + 60000 : item.expiresAt };
        const refresh = service.refresh();
        flushFirstPage([replacement, survivor], 'current', original);
        await refresh;
        if (change === 'hidden') appVisibility.active.next(false);
        missing(previous);
        await vi.advanceTimersByTimeAsync(0);
        httpTesting.expectNone(() => true);
        expect(await previousResult).toBe(false);
        expect(service.items).toEqual([replacement, survivor]);
        expect(service.summary).toEqual(original);
        expect(service.nextCursor).toBe('current');
      },
    );

    it('ignores a pre-background 404 received after a successful resume', async () => {
      const item = await initialize();
      await vi.advanceTimersByTimeAsync(6000);
      const old = detail();
      appVisibility.active.next(false);
      appVisibility.active.next(true);
      await vi.advanceTimersByTimeAsync(0);
      flushFirstPage([{ ...item }, survivor], 'resumed', original);
      await vi.advanceTimersByTimeAsync(0);
      missing(old);
      await vi.advanceTimersByTimeAsync(0);
      httpTesting.expectNone(() => true);
      expect(service.items).toEqual([item, survivor]);
      expect(service.nextCursor).toBe('resumed');
    });

    it('does not restore an expired message from a page already in flight', async () => {
      const item = await initialize();
      const more = service.loadMore();
      const page = httpTesting.expectOne(req => req.method === 'GET' && req.url === API.MESSAGE.COLLECTION
        && req.params.get('cursor') === 'page-2');
      await vi.advanceTimersByTimeAsync(6000);
      missing(detail());
      await flushRemainingSummary();
      const older = message('older', { unread: false, readAt: 2 });
      page.flush(envelope<MessagePage>({ items: [item, older], nextCursor: 'page-3' }));
      await more;
      expect(service.items).toEqual([survivor, older]);
      expect(service.summary).toEqual(remaining);
      expect(service.nextCursor).toBe('page-3');
      httpTesting.expectNone(() => true);
    });
  });

  it('refreshes loaded state on foreground recovery and ntfy message ids', async () => {
    const initialized = service.init();
    flushFirstPage(
      [message('message-1')],
      null,
      { total: 1, categories: { device_sharing: 1 }, beforeCursor: 'before-1' },
    );
    await initialized;

    appVisibility.active.next(false);
    appVisibility.active.next(true);
    await settleAsync();
    flushFirstPage(
      [message('message-2')],
      null,
      { total: 1, categories: { device_sharing: 1 }, beforeCursor: 'before-2' },
    );
    await settleAsync();
    expect(service.items.map(item => item.id)).toEqual(['message-2']);

    ntfyMessageIds.next('message-3');
    await settleAsync();
    flushFirstPage(
      [message('message-3')],
      null,
      { total: 1, categories: { device_sharing: 1 }, beforeCursor: 'before-3' },
    );
    await settleAsync();
    expect(service.items.map(item => item.id)).toEqual(['message-3']);
  });

  it('renders the new row and badge after a native push without another tap or resume', async () => {
    const initialized = service.init();
    flushFirstPage([], null, { total: 0, categories: {}, beforeCursor: 'old' });
    await initialized;
    const view = TestBed.createComponent(InboxPreviewComponent);
    view.componentInstance.inbox = service;
    view.autoDetectChanges();
    expect(view.nativeElement.textContent).toBe('|0');

    await TestBed.inject(NgZone).runOutsideAngular(async () => {
      ntfyMessageIds.next('fresh');
      await settleAsync();
      flushFirstPage([message('fresh')], null, {
        total: 1, categories: { device_sharing: 1 }, beforeCursor: 'new',
      });
      await settleAsync();
    });
    expect(service.unreadTotal).toBe(1);
    await view.whenStable();
    expect(view.nativeElement.textContent).toBe('title-fresh|1');
  });

  it('retains an already received page and badge when the next push refresh goes offline', async () => {
    const initialized = service.init();
    flushFirstPage([], null, { total: 0, categories: {}, beforeCursor: null });
    await initialized;
    ntfyMessageIds.next('first');
    await settleAsync();
    const page = httpTesting.expectOne(req => req.url === API.MESSAGE.COLLECTION);
    const summary = httpTesting.expectOne(API.MESSAGE.UNREAD_SUMMARY);
    ntfyMessageIds.next('second');
    await settleAsync();
    page.flush(envelope<MessagePage>({ items: [message('first')], nextCursor: 'older' }));
    summary.flush(envelope({ total: 1, categories: { device_sharing: 1 }, beforeCursor: 'first' }));
    await settleAsync();
    httpTesting.expectOne(req => req.url === API.MESSAGE.COLLECTION).error(new ProgressEvent('offline'));
    httpTesting.expectOne(API.MESSAGE.UNREAD_SUMMARY).error(new ProgressEvent('offline'));
    await settleAsync();
    expect(service.items.map(item => item.id)).toEqual(['first']);
    expect(service.nextCursor).toBe('older');
    expect(service.unreadTotal).toBe(1);
    expect(service.errorMessage).toBeTruthy();
  });

  it('coalesces a burst into one follow-up even when the current foreground read fails', async () => {
    const initialized = service.init();
    flushFirstPage([], null, { total: 0, categories: {}, beforeCursor: null });
    await initialized;
    appVisibility.active.next(false);
    appVisibility.active.next(true);
    await settleAsync();
    const page = httpTesting.expectOne(req => req.url === API.MESSAGE.COLLECTION);
    const summary = httpTesting.expectOne(API.MESSAGE.UNREAD_SUMMARY);
    for (const id of ['first', 'second', 'third']) {
      ntfyMessageIds.next(id);
      await settleAsync();
    }
    httpTesting.expectNone(() => true);
    page.error(new ProgressEvent('offline'));
    summary.error(new ProgressEvent('offline'));
    await settleAsync();
    flushFirstPage([message('third'), message('second'), message('first')], null,
      { total: 3, categories: { device_sharing: 3 }, beforeCursor: 'third' });
    await settleAsync();
    expect(service.items.map(item => item.id)).toEqual(['third', 'second', 'first']);
    expect(service.unreadTotal).toBe(3);
    expect(service.errorMessage).toBeNull();
  });

  it('does not tie a later independent delivery to the older reconnect callback', async () => {
    const initialized = service.init();
    let connected = true;
    inboxRecovered.next(() => connected);
    ntfyMessageIds.next('buffered');
    await settleAsync();
    ntfyMessageIds.next('new');
    await settleAsync();
    connected = false;
    flushFirstPage([], null, { total: 0, categories: {}, beforeCursor: null });
    await initialized;
    await settleAsync();
    flushFirstPage([message('new')], null, { total: 1, categories: { device_sharing: 1 }, beforeCursor: 'new' });
    await settleAsync();
    expect(service.items.map(item => item.id)).toEqual(['new']);
  });

  it.each(['retired', 'switch', 'resume', 'manual'] as const)(
    'retires a deferred recovery on %s without holding up a fresh visit', async reason => {
      const initialized = service.init();
      flushFirstPage([], null, { total: 0, categories: {}, beforeCursor: null });
      await initialized;
      ntfyMessageIds.next('first');
      await settleAsync();
      const page = httpTesting.expectOne(req => req.url === API.MESSAGE.COLLECTION);
      const summary = httpTesting.expectOne(API.MESSAGE.UNREAD_SUMMARY);
      let valid = true;
      inboxRecovered.next(() => valid);
      await settleAsync();
      httpTesting.expectNone(() => true);
      if (reason === 'retired') valid = false;
      if (reason === 'switch') dataService.sessionEpoch++;
      if (reason === 'resume') {
        appVisibility.active.next(false);
        appVisibility.active.next(true);
      }
      if (reason === 'manual') void service.refresh();
      if (reason === 'manual' || reason === 'resume') {
        await settleAsync();
        flushFirstPage([message('fresh')], null, { total: 1, categories: { device_sharing: 1 }, beforeCursor: null });
        await settleAsync();
      }
      page.flush(envelope<MessagePage>({ items: [message('first')], nextCursor: null }));
      summary.flush(envelope({ total: 1, categories: { device_sharing: 1 }, beforeCursor: 'first' }));
      await settleAsync();
      expect(service.items.map(item => item.id)).toEqual(reason === 'switch' ? [] : [reason === 'retired' ? 'first' : 'fresh']);
      httpTesting.expectNone(() => true);
    });

  it('coalesces a verified recovery with a buffered push into one list and summary read', async () => {
    const initialized = service.init();
    flushFirstPage([], null, { total: 0, categories: {}, beforeCursor: null });
    await initialized;
    inboxRecovered.next(() => true);
    ntfyMessageIds.next('first-after-reconnect');
    await settleAsync();
    flushFirstPage([message('first-after-reconnect')], null,
      { total: 1, categories: { device_sharing: 1 }, beforeCursor: null });
    await settleAsync();
    expect(service.unreadTotal).toBe(1);
  });

  it.each(['retired', 'with-id', 'hidden', 'switch', 'reset'] as const)(
    'discards a queued recovery if its session or stream changed (%s)', async change => {
      const initialized = service.init();
      flushFirstPage([], null, { total: 0, categories: {}, beforeCursor: null });
      await initialized;
      let valid = true;
      inboxRecovered.next(() => valid);
      if (change === 'with-id') ntfyMessageIds.next('buffered');
      if (change === 'retired' || change === 'with-id') valid = false;
      if (change === 'hidden') appVisibility.active.next(false);
      if (change === 'switch') dataService.sessionEpoch++;
      if (change === 'reset') dataService.authDataExpire.next(true);
      await settleAsync();
      httpTesting.expectNone(() => true);
    },
  );

  function flushFirstPage(
    items: MessageItem[],
    nextCursor: string | null,
    summary: UnreadSummary,
  ): void {
    const listRequest = httpTesting.expectOne(request =>
      request.url === API.MESSAGE.COLLECTION
    );
    const summaryRequest = httpTesting.expectOne(API.MESSAGE.UNREAD_SUMMARY);
    listRequest.flush(envelope<MessagePage>({ items, nextCursor }));
    summaryRequest.flush(envelope(summary));
  }
});

describe('MessageService received share hints', () => {
  const account = 'inbox-share-fixture';
  const lamp = {
    logicalDeviceId: 'shared-lamp', name: 'Lamp', tenantId: 'fixture', deviceType: 'diy',
    cloudEnabled: true, cloudReachable: null, cloudLastSeenAt: null, manifestRevision: null,
    manifestFingerprint: null, manifestUpdatedAt: null,
    share: { shareId: 'grant', role: 'operator', state: 'active', version: 1, commandEndpointKeys: null,
      createdAt: 1, updatedAt: 1, revokedAt: null },
  } as const;
  const alarm = message('alarm', { category: 'device_alarm', type: 'device.alarm', action: null });
  let ids: Subject<string>;
  let recovered: Subject<() => boolean>;
  let active: BehaviorSubject<boolean>;
  let data: DataService;
  let inbox: MessageService;
  let http: HttpTestingController;

  function signIn() {
    data.auth = { uuid: account, accessToken: 'fixture', refreshToken: 'fixture-refresh', tokenType: 'Bearer' };
    data.loadGatewayData({ id: account } as CurrentUser, [], [lamp]);
  }

  function flushAlarms() {
    const list = http.expectOne(req => req.url === API.MESSAGE.COLLECTION);
    expect(list.request.params.get('category')).toBe('device_alarm');
    list.flush(envelope({ items: [alarm], nextCursor: 'older' }));
    http.expectOne(API.MESSAGE.UNREAD_SUMMARY).flush(envelope({
      total: 1, categories: { device_alarm: 1 }, beforeCursor: alarm.id,
    }));
  }

  beforeEach(async () => {
    ids = new Subject<string>();
    recovered = new Subject<() => boolean>();
    active = new BehaviorSubject(true);
    TestBed.configureTestingModule({ providers: [
      provideHttpClient(), provideHttpClientTesting(),
      { provide: AppVisibilityService, useValue: { active } },
      { provide: NtfyService, useValue: { messageIds$: ids, inboxRecovered$: recovered } },
      // The lightweight JIT runner doesn't emit Angular constructor metadata.
      { provide: DeviceV2SharingService, useFactory: (client: HttpClient) =>
        new DeviceV2SharingService(client), deps: [HttpClient] },
      { provide: MessageService, useFactory: (...args: unknown[]) => Reflect.construct(MessageService, args),
        deps: [HttpClient, DataService, AppVisibilityService, NtfyService, NgZone, ReceivedShareRefreshService] },
    ] });
    http = TestBed.inject(HttpTestingController);
    data = TestBed.inject(DataService);
    vi.spyOn(data as any, 'persistAuthData').mockResolvedValue(undefined);
    data.authRestoreCompleted.next(true);
    signIn();
    inbox = TestBed.inject(MessageService);
    await inbox.init({ deferList: true });
    const loaded = inbox.loadFirst({ category: 'device_alarm' });
    flushAlarms();
    await loaded;
  });

  afterEach(() => {
    removeDeviceCatalog({ authority: API.BASE_URL, accountId: account });
    vi.restoreAllMocks();
    http.verify();
  });

  it('checks an off-filter revoke without taking over an open detail or marking anything read', async () => {
    const open = inbox.getMessage(alarm.id);
    const pending = http.expectOne(API.MESSAGE.DETAIL(alarm.id));
    ids.next('revoked');
    await settleAsync();
    flushAlarms();
    const details = http.match({ method: 'GET', url: API.MESSAGE.DETAIL('revoked') });
    for (const detail of details) {
      // A server-visible read message stays a hint even if the local clock is ahead.
      detail.flush(envelope(message('revoked', { type: 'share.revoked', unread: false, readAt: 2, expiresAt: 3 })));
    }
    await settleAsync();
    const reads = http.match({ method: 'GET', url: API.DEVICE_V2.RECEIVED_SHARES });
    expect({ details: details.length, received: reads.length }).toEqual({ details: 1, received: 1 });
    expect(data.device.list).toEqual([lamp.logicalDeviceId]);
    reads[0].flush(envelope({ devices: [] }));
    await settleAsync();
    expect(data.device.list).toEqual([]);
    expect(data.share.received).toEqual([]);
    pending.flush(envelope(alarm));
    await expect(open).resolves.toMatchObject({ id: alarm.id, unread: true });
    expect(inbox.categoryFilter).toBe('device_alarm');
    expect(inbox.nextCursor).toBe('older');
    expect(inbox.items).toEqual([alarm]);
    expect(inbox.unreadTotal).toBe(1);
  });

  it('coalesces the same hint and changes permissions only from the authenticated directory', async () => {
    ids.next('change');
    ids.next('change');
    await settleAsync();
    flushAlarms();
    const detail = http.expectOne(API.MESSAGE.DETAIL('change'));
    detail.flush(envelope(message('change', { type: 'share.permission_changed' })));
    await settleAsync();
    expect(data.getDevice(lamp.logicalDeviceId)?.data?.canCommand).toBe(true);
    http.expectOne(API.DEVICE_V2.RECEIVED_SHARES).flush(envelope({ devices: [
      { ...lamp, share: { ...lamp.share, role: 'viewer', version: 2, updatedAt: 2 } },
    ] }));
    await settleAsync();
    expect(data.getDevice(lamp.logicalDeviceId)?.data?.canCommand).toBe(false);
    expect(data.share.received[0].share.role).toBe('viewer');
  });

  it('drops an earlier detail when the same user signs in again, without losing the new hint', async () => {
    const hint = vi.spyOn(TestBed.inject(ReceivedShareRefreshService), 'hint');
    ids.next('same');
    await settleAsync();
    flushAlarms();
    const old = http.expectOne(API.MESSAGE.DETAIL('same'));
    const epoch = data.sessionEpoch;
    // The HTTP response already resolved, but its Promise continuation is still queued.
    old.flush(envelope(message('same', { type: 'share.revoked' })));
    signIn();
    expect(data.sessionEpoch).toBeGreaterThan(epoch);
    ids.next('same');
    await settleAsync();
    http.expectOne(req => req.url === API.MESSAGE.COLLECTION).flush(envelope({ items: [], nextCursor: null }));
    http.expectOne(API.MESSAGE.UNREAD_SUMMARY).flush(envelope({ total: 0, categories: {}, beforeCursor: null }));
    // A current 404 must not consume the coordinator's id dedupe slot and mask a stale call.
    http.expectOne(API.MESSAGE.DETAIL('same')).flush(null, { status: 404, statusText: 'Not Found' });
    await settleAsync();
    expect(hint).not.toHaveBeenCalled();
    http.expectNone(API.DEVICE_V2.RECEIVED_SHARES);
    expect(data.device.list).toEqual([lamp.logicalDeviceId]);
  });

  it.each(['missing', 'status', 'id', 'category', 'type', 'expiry'])(
    'ignores an inconclusive hint without disturbing the visible retry (%s)', async kind => {
      ids.next('change');
      await settleAsync();
      flushAlarms();
      const detail = http.expectOne(API.MESSAGE.DETAIL('change'));
      const open = inbox.getMessage(alarm.id);
      http.expectOne(API.MESSAGE.DETAIL(alarm.id)).flush(null, { status: 503, statusText: 'Unavailable' });
      await expect(open).rejects.toBeTruthy();
      expect(inbox.retryTarget).toEqual({ detailId: alarm.id });
      const row = message('change', { type: 'share.revoked' });
      if (kind === 'missing') detail.flush(null, { status: 404, statusText: 'Not Found' });
      else {
        if (kind === 'id') row.id = 'other';
        if (kind === 'category') row.category = 'device_alarm';
        if (kind === 'type') row.type = 'share.accepted';
        if (kind === 'expiry') row.expiresAt = -1;
        detail.flush({ status: kind === 'status' ? 403 : 200, data: row });
      }
      await settleAsync();
      http.expectNone(API.DEVICE_V2.RECEIVED_SHARES);
      expect(inbox.retryTarget).toEqual({ detailId: alarm.id });
      expect(data.device.list).toEqual([lamp.logicalDeviceId]);
    },
  );

  it('rechecks once for out-of-order hints outside page one without applying an older absence', async () => {
    function flushFirstPage() {
      const page = http.expectOne(req => req.url === API.MESSAGE.COLLECTION);
      expect(page.request.params.has('category')).toBe(false);
      page.flush(envelope({ items: [alarm], nextCursor: 'older' }));
      http.expectOne(API.MESSAGE.UNREAD_SUMMARY).flush(envelope({
        total: 1, categories: { device_alarm: 1 }, beforeCursor: alarm.id,
      }));
    }
    const firstPage = inbox.loadFirst({ limit: 1 });
    flushFirstPage();
    await firstPage;
    ids.next('first');
    ids.next('second');
    await settleAsync();
    flushFirstPage();
    const first = http.expectOne(API.MESSAGE.DETAIL('first'));
    const second = http.expectOne(API.MESSAGE.DETAIL('second'));
    second.flush(envelope(message('second', { type: 'share.permission_changed' })));
    await settleAsync();
    const earlier = http.expectOne(API.DEVICE_V2.RECEIVED_SHARES);
    first.flush(envelope(message('first', { type: 'share.revoked' })));
    await settleAsync();
    http.expectNone(API.DEVICE_V2.RECEIVED_SHARES);
    earlier.flush(envelope({ devices: [] }));
    await settleAsync();
    expect(data.device.list).toEqual([lamp.logicalDeviceId]);
    http.expectOne(API.DEVICE_V2.RECEIVED_SHARES).flush(envelope({ devices: [lamp] }));
    await settleAsync();
    expect(data.device.list).toEqual([lamp.logicalDeviceId]);
    expect(inbox.items).toEqual([alarm]);
    expect(inbox.nextCursor).toBe('older');
  });

  it('does not retire an authenticated message ID with an earlier stream recovery', async () => {
    let connected = true;
    recovered.next(() => connected);
    ids.next('delivered');
    await settleAsync();
    flushAlarms();
    const delivery = http.expectOne(API.MESSAGE.DETAIL('delivered'));
    connected = false;
    delivery.flush(envelope(message('delivered', { type: 'share.revoked' })));
    await settleAsync();
    http.expectOne(API.DEVICE_V2.RECEIVED_SHARES).flush(envelope({ devices: [] }));
    await settleAsync();
    expect(data.device.list).toEqual([]);
  });

  it('classifies a hidden delivery once on foreground even with the alarm filter and no redelivery', async () => {
    active.next(false);
    ids.next('hidden');
    ids.next('hidden');
    ids.next('unrelated');
    await settleAsync();
    http.expectNone(() => true);
    active.next(true);
    await settleAsync();
    flushAlarms();
    http.expectOne(API.MESSAGE.DETAIL('unrelated')).flush(envelope(message('unrelated')));
    http.expectOne(API.MESSAGE.DETAIL('hidden')).flush(envelope(message('hidden', { type: 'share.revoked' })));
    await settleAsync();
    expect(data.device.list).toEqual([lamp.logicalDeviceId]);
    http.expectOne(API.DEVICE_V2.RECEIVED_SHARES).flush(envelope({ devices: [] }));
    await settleAsync();
    expect(data.device.list).toEqual([]);
    expect(inbox.categoryFilter).toBe('device_alarm');
  });

  it('discards hidden IDs across Local even when no detail request was ever started', async () => {
    active.next(false);
    ids.next('before-local');
    await settleAsync();
    http.expectNone(() => true);
    const local = wiFiProvCloudBoundary.enter();
    try {
      http.expectNone(() => true);
    } finally {
      await local.retire(async () => undefined);
    }
    active.next(true);
    await settleAsync();
    flushAlarms();
    http.expectNone(API.MESSAGE.DETAIL('before-local'));
    await settleAsync();
    http.expectNone(API.DEVICE_V2.RECEIVED_SHARES);
    expect(data.device.list).toEqual([lamp.logicalDeviceId]);

    ids.next('after-local');
    await settleAsync();
    flushAlarms();
    http.expectOne(API.MESSAGE.DETAIL('after-local')).flush(envelope(message('after-local', { type: 'share.revoked' })));
    await settleAsync();
    http.expectOne(API.DEVICE_V2.RECEIVED_SHARES).flush(envelope({ devices: [] }));
    await settleAsync();
    expect(data.device.list).toEqual([]);
  });

  it('retires hidden IDs before the same account returns with a new epoch', async () => {
    active.next(false);
    ids.next('retired');
    const epoch = data.sessionEpoch;
    signIn();
    expect(data.sessionEpoch).toBeGreaterThan(epoch);
    await settleAsync();
    http.expectNone(() => true);
    active.next(true);
    await settleAsync();
    http.expectOne(req => req.url === API.MESSAGE.COLLECTION).flush(envelope({ items: [], nextCursor: null }));
    http.expectOne(API.MESSAGE.UNREAD_SUMMARY).flush(envelope({ total: 0, categories: {}, beforeCursor: null }));
    await settleAsync();
    http.expectNone(API.MESSAGE.DETAIL('retired'));
    expect(data.device.list).toEqual([lamp.logicalDeviceId]);
  });

  it('does not reserve a dedupe slot for a delivery in a mismatched region', async () => {
    const region = getServiceRegion();
    try {
      setServiceRegion(region === 'Global' ? 'China' : 'Global');
      ids.next('region');
      await settleAsync();
      flushAlarms();
      http.expectNone(API.MESSAGE.DETAIL('region'));
    } finally {
      setServiceRegion(region);
    }
    ids.next('region');
    await settleAsync();
    flushAlarms();
    http.expectOne(API.MESSAGE.DETAIL('region')).flush(envelope(message('region', { type: 'share.revoked' })));
    await settleAsync();
    http.expectOne(API.DEVICE_V2.RECEIVED_SHARES).flush(envelope({ devices: [] }));
    await settleAsync();
    expect(data.device.list).toEqual([]);
  });

  it('rechecks an interrupted detail but ignores the old response and a changed authority', async () => {
    const hint = vi.spyOn(TestBed.inject(ReceivedShareRefreshService), 'hint');
    const authority = API.BASE_URL;
    ids.next('background');
    await settleAsync();
    flushAlarms();
    const late = http.expectOne(API.MESSAGE.DETAIL('background'));
    late.flush(envelope(message('background', { type: 'share.revoked' })));
    active.next(false);
    active.next(true);
    ids.next('authority');
    await settleAsync();
    flushAlarms();
    expect(hint).not.toHaveBeenCalled();
    http.expectOne(API.MESSAGE.DETAIL('background')).flush(envelope(message('background')));
    await settleAsync();
    const other = http.expectOne(API.MESSAGE.DETAIL('authority'));
    try {
      Object.assign(API, { BASE_URL: 'https://elsewhere.example' });
      other.flush(envelope(message('authority', { type: 'share.revoked' })));
      await settleAsync();
      expect(hint).not.toHaveBeenCalled();
      expect(data.device.list).toEqual([lamp.logicalDeviceId]);
    } finally {
      Object.assign(API, { BASE_URL: authority });
    }
  });

  it('cancels both pending details before every resume and only rechecks unfinished IDs', async () => {
    ids.next('one');
    ids.next('two');
    for (let visit = 0; visit < 3; visit++) {
      await settleAsync();
      flushAlarms();
      const a = http.expectOne(API.MESSAGE.DETAIL('one'));
      const b = http.expectOne(API.MESSAGE.DETAIL('two'));
      expect([a.cancelled, b.cancelled]).toEqual([false, false]);
      active.next(false);
      expect([a.cancelled, b.cancelled]).toEqual([true, true]);
      http.expectNone(() => true);
      active.next(true);
    }
    await settleAsync();
    flushAlarms();
    http.expectOne(API.MESSAGE.DETAIL('one')).flush(envelope(message('one')));
    const unfinished = http.expectOne(API.MESSAGE.DETAIL('two'));
    await settleAsync();
    active.next(false);
    expect(unfinished.cancelled).toBe(true);
    active.next(true);
    await settleAsync();
    flushAlarms();
    http.expectNone(API.MESSAGE.DETAIL('one'));
    http.expectOne(API.MESSAGE.DETAIL('two')).flush(envelope(message('two', { type: 'share.revoked' })));
    await settleAsync();
    http.expectOne(API.DEVICE_V2.RECEIVED_SHARES).flush(envelope({ devices: [] }));
    await settleAsync();
    expect(data.device.list).toEqual([]);
  });

  it.each(['reset', 'login', 'region', 'local'] as const)(
    'cancels outstanding details and discards queued IDs on %s', async reason => {
      ids.next('first');
      ids.next('second');
      ids.next('queued');
      await settleAsync();
      flushAlarms();
      const a = http.expectOne(API.MESSAGE.DETAIL('first'));
      const b = http.expectOne(API.MESSAGE.DETAIL('second'));
      const region = getServiceRegion();
      const local = reason === 'local' ? wiFiProvCloudBoundary.enter() : undefined;
      try {
        if (reason === 'reset') inbox.reset();
        if (reason === 'login') signIn();
        if (reason === 'region') {
          setServiceRegion(region === 'Global' ? 'China' : 'Global');
          ids.next('different-region');
        }
        expect([a.cancelled, b.cancelled]).toEqual([true, true]);
      } finally {
        if (reason === 'region') setServiceRegion(region);
        if (local) await local.retire(async () => undefined);
      }
      await settleAsync();
      if (reason === 'login') {
        http.expectOne(req => req.url === API.MESSAGE.COLLECTION).flush(envelope({ items: [], nextCursor: null }));
        http.expectOne(API.MESSAGE.UNREAD_SUMMARY).flush(envelope({ total: 0, categories: {}, beforeCursor: null }));
      }
      if (reason === 'region') flushAlarms();
      await settleAsync();
      http.expectNone(() => true);
      expect(data.device.list).toEqual([lamp.logicalDeviceId]);
    },
  );

  it('bounds detail concurrency and releases slots after timeout without removing a card', async () => {
    vi.useFakeTimers();
    try {
      ids.next('slow-a');
      ids.next('slow-b');
      ids.next('third');
      await vi.advanceTimersByTimeAsync(0);
      flushAlarms();
      const first = http.expectOne(API.MESSAGE.DETAIL('slow-a'));
      const second = http.expectOne(API.MESSAGE.DETAIL('slow-b'));
      http.expectNone(API.MESSAGE.DETAIL('third'));
      await vi.advanceTimersByTimeAsync(15000);
      expect(first.cancelled && second.cancelled).toBe(true);
      http.expectOne(API.MESSAGE.DETAIL('third')).flush(envelope(message('third')));
      await vi.advanceTimersByTimeAsync(0);
      http.expectNone(API.DEVICE_V2.RECEIVED_SHARES);
      expect(data.device.list).toEqual([lamp.logicalDeviceId]);
    } finally {
      vi.useRealTimers();
    }
  });
});

function envelope<T>(data: T): { status: number; data: T } {
  return { status: 200, data };
}

function settleAsync(): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, 0));
}

function message(id: string, overrides: Partial<MessageItem> = {}): MessageItem {
  return {
    id,
    type: 'share.accepted',
    category: 'device_sharing',
    title: `title-${id}`,
    body: `body-${id}`,
    createdAt: 1,
    visibleAt: 1,
    expiresAt: null,
    readAt: null,
    unread: true,
    ...overrides,
  };
}
