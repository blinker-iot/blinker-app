// @vitest-environment jsdom
import '@angular/compiler';
import { HttpClient, HttpErrorResponse, HttpEvent, HttpRequest, HttpResponse } from '@angular/common/http';
import { convertToParamMap } from '@angular/router';
import { BehaviorSubject, Observable, Subject, of, throwError } from 'rxjs';
import { API } from 'src/app/configs/api.config';
import { DeviceV2ReceivedDevice, GatewayHttpError } from 'src/app/core/model/response.model';
import { DeviceV2ShareInvitationService } from 'src/app/core/services/device-v2-share-invitation.service';
import { DeviceV2SharingService } from 'src/app/core/services/device-v2-sharing.service';
import { parseMessageDeepLink } from 'src/app/core/services/message-deep-link';
import { localCapabilities } from 'src/environments/deployment';
import { environment } from 'src/environments/environment';
import { MessageItem } from './message.model';
import { MessagePage } from './message.page';
import { MessageService } from './message.service';
import { bindAuthSessionScope, captureAuthSessionScope } from '../../core/services/auth-session-scope';
import { DOT_STORAGE_KEY } from './message-local-dots';

const api = API.MESSAGE;
const deployment = environment.deployment;
beforeEach(() => { environment.deployment = localCapabilities; });
afterEach(() => { environment.deployment = deployment; });

const item = (id: string): MessageItem => ({
  id, type: 'test', category: 'system', title: '站内消息 ' + id, body: '测试内容',
  unread: true, readAt: null, createdAt: 1000, visibleAt: 1000, expiresAt: null,
});
const response = (data: unknown) => new HttpResponse({ body: { status: 200, data } });
const tick = () => new Promise<void>(resolve => setTimeout(resolve, 0));

// A real HttpClient with an in-process terminal handler: no platform, account,
// HTTP transport or push subscriber is created by this fixture.
function inbox() {
  const session = { auth: { uuid: 'recipient' } as object | null, sessionEpoch: 1, authDataExpire: new Subject<boolean>(),
    isAuthCommitted: true, authDataChanged: new Subject<void>(),
    authRestoreCompleted: new BehaviorSubject(true), userDataLoader: new BehaviorSubject(true) };
  const active = new BehaviorSubject(true), messageIds$ = new Subject<string>();
  const inboxRecovered$ = new Subject<() => boolean>();
  const server = { items: [item('first')], online: true,
    override: (_: HttpRequest<unknown>): Observable<HttpEvent<unknown>> | undefined => undefined };
  const calls: Array<{method: string; url: string; epoch: number; body: unknown}> = [];
  const client = new HttpClient({
    handle(req) {
      const { method, url, body } = req;
      calls.push({ method, url, epoch: session.sessionEpoch, body });
      const override = server.override(req);
      if (override) return override;
      if (!server.online) return throwError(() => new HttpErrorResponse({ status: 0 }));
      if (method === 'GET' && url === api.COLLECTION) return of(response({items: server.items, nextCursor: null}));
      if (method === 'GET' && url === api.UNREAD_SUMMARY) {
        const total = server.items.filter(x => x.unread).length;
        return of(response({ total, categories: { system: total }, beforeCursor: server.items.find(x => x.unread)?.id ?? null }));
      }
      for (const entry of server.items) {
        if (method === 'GET' && url === api.DETAIL(entry.id)) return of(response(entry));
        if (method === 'POST' && url === api.READ(entry.id)) {
          server.items = server.items.map(m => m === entry ? {...entry, unread: false, readAt: 2000} : m);
          return of(response({ id: entry.id, readAt: 2000 }));
        }
      }
      return throwError(() => new Error('unexpected fixture request'));
    },
  });
  const service = new MessageService(client, session as never, {active} as never,
    { messageIds$, inboxRecovered$ } as never);
  const sharing = new DeviceV2SharingService(client);
  const invitationFlow = new DeviceV2ShareInvitationService(session as never, sharing);
  const queryParamMap = new BehaviorSubject(convertToParamMap({}));
  const routeTo = (messageId: string) => queryParamMap.next(convertToParamMap({messageId}));
  const router = { navigate: vi.fn(async () => { queryParamMap.next(convertToParamMap({})); return true; }),
    navigateByUrl: vi.fn(async () => true) };
  const enter = () => {
    const page = new MessagePage(service, {queryParamMap} as never, router as never, invitationFlow);
    page.ngOnInit();
    page.ionViewWillEnter();
    return page;
  };
  const changeAccount = () => {
    session.sessionEpoch++;
    session.authDataExpire.next(true);
    session.auth = { uuid: 'other' };
    session.authDataChanged.next();
    server.items = [item('other')];
  };
  return { enter, calls, session, active, messageIds$, inboxRecovered$, server, service, routeTo, changeAccount, router,
    queryParamMap, sharing, invitationFlow };
}

describe('MessagePage with MessageService', () => {
  const alarms = convertToParamMap({ category: 'device_alarm' });

  it('shows pending destinations over the last good list, including a return to all while only the counter is late', async () => {
    const f = alarmInbox();
    const page = f.enter();
    try {
      await tick();
      const respond = f.server.override;
      for (const [destination, label] of [
        ['device_alarm', '正在加载设备报警'], ['device_sharing', '正在加载分享消息'], [undefined, '正在加载全部消息'],
      ] as const) {
        const old = f.service.categoryFilter;
        const rows = page.messages;
        expect(rows.length).toBeGreaterThan(0);
        const counter = new Subject<HttpEvent<unknown>>();
        f.server.override = req => req.url === api.UNREAD_SUMMARY ? counter : respond(req);
        const work = page.selectCategory(destination);
        await tick();
        expect(page.categoryProgress).toBe(label);
        expect(page.initialLoading).toBe(false);
        expect(page.retryBusy).toBe(true);
        expect(page.messages).toBe(rows);
        expect(f.service.categoryFilter).toBe(old);
        counter.next(response({ total: 3, categories: { device_alarm: 2, device_sharing: 1 }, beforeCursor: 'before' }));
        await work;
        expect(f.service.categoryFilter).toBe(destination);
        expect(page.categoryProgress).toBe('');
        expect(f.service.hasUnreadSummary).toBe(true);
      }
    } finally { page.ngOnDestroy(); f.service.reset(); }
  });

  it('retires the pending label and previous unread count when the session changes', async () => {
    const f = alarmInbox();
    const page = f.enter();
    try {
      await tick();
      const responseGate = new Subject<HttpEvent<unknown>>();
      f.server.override = req => req.url === api.COLLECTION ? responseGate : undefined;
      const work = page.selectCategory('device_alarm');
      expect(page.categoryProgress).toBe('正在加载设备报警');
      expect(f.service.hasUnreadSummary).toBe(true);
      f.changeAccount();
      expect(page.categoryProgress).toBe('');
      expect(f.service.hasUnreadSummary).toBe(false);
      responseGate.next(response({ items: [], nextCursor: null }));
      await work;
      expect(page.categoryProgress).toBe('');
      expect(f.service.categoryFilter).toBeUndefined();
    } finally { page.ngOnDestroy(); f.service.reset(); }
  });

  function alarmInbox() {
    const f = inbox();
    const lists: Array<string | null> = [];
    f.server.items = [
      { ...item('one'), type: 'device.alarm', category: 'device_alarm' },
      { ...item('two'), type: 'device.alarm', category: 'device_alarm' },
      { ...item('share'), type: 'share.invitation', category: 'device_sharing' },
    ];
    f.server.override = req => {
      if (req.url === api.UNREAD_SUMMARY) return of(response({
        total: 3, categories: { device_alarm: 2, device_sharing: 1 }, beforeCursor: 'before',
      }));
      if (req.url !== api.COLLECTION) return;
      const category = req.params.get('category');
      lists.push(category);
      expect(req.params.get('limit')).toBe('15');
      expect(req.params.keys().sort()).toEqual(category ? ['category', 'limit'] : ['limit']);
      return of(response({ items: f.server.items.filter(row => !category || row.category === category), nextCursor: null }));
    };
    return { ...f, lists };
  }

  it('enters all device alarms once after restore, without opening, authorizing or reading anything', async () => {
    const f = alarmInbox();
    f.session.auth = null;
    f.session.authRestoreCompleted.next(false);
    f.queryParamMap.next(convertToParamMap({ category: 'device_alarm', deviceId: 'one', unread: 'true', limit: 1, action: 'accept' }));
    const page = f.enter();
    await tick();
    expect(f.calls).toEqual([]);
    expect(page.initialLoading).toBe(true);
    expect(f.service.hasUnreadSummary).toBe(false);
    f.session.auth = {};
    f.session.sessionEpoch++;
    f.session.authRestoreCompleted.next(true);
    await tick();
    expect(f.lists).toEqual(['device_alarm']);
    expect(page.messages.map(row => row.id)).toEqual(['one', 'two']);
    expect(page.sharingUnreadCount).toBe(1);
    expect(page.unreadTotal).toBe(3);
    expect(page.detailItem).toBeNull();
    expect(f.calls.map(c => [c.method, c.url])).toEqual([['GET', api.COLLECTION], ['GET', api.UNREAD_SUMMARY]]);
    page.ngOnDestroy();
  });

  it('defers a retained alarm shortcut until visible, overriding the old share filter only once', async () => {
    const f = alarmInbox(), page = f.enter();
    await tick();
    await page.selectCategory('device_sharing');
    page.ionViewWillLeave();
    f.queryParamMap.next(alarms);
    await tick();
    expect(f.lists).toEqual([null, 'device_sharing']);
    page.ionViewWillEnter();
    await tick();
    expect(page.messages.map(row => row.id)).toEqual(['one', 'two']);
    await page.selectCategory('device_sharing');
    f.queryParamMap.next(convertToParamMap({ category: 'device_alarm', unrelated: 'ignored' }));
    await tick();
    expect(f.lists).toEqual([null, 'device_sharing', 'device_alarm', 'device_sharing']);
    expect(page.messages[0]).toMatchObject({ id: 'share', unread: true });
    expect(f.calls.every(c => c.method === 'GET')).toBe(true);
    page.ngOnDestroy();
  });

  it('keeps a notification detail ahead of the shortcut and returns to the original list', async () => {
    const f = alarmInbox();
    f.queryParamMap.next(convertToParamMap({ category: 'device_alarm', messageId: 'share' }));
    const page = f.enter();
    await tick();
    expect(page.detailItem?.id).toBe('share');
    expect(f.calls.filter(c => c.method !== 'GET').map(c => c.url)).toEqual([api.READ('share')]);
    // The router merges query params on close. Only messageId is removed.
    f.router.navigate.mockImplementationOnce(async () => { f.queryParamMap.next(alarms); return true; });
    page.closeDetail();
    await tick();
    expect(f.router.navigate).toHaveBeenCalledWith([], expect.objectContaining({
      queryParams: { messageId: null }, queryParamsHandling: 'merge', replaceUrl: true,
    }));
    expect(page.detailItem).toBeNull();
    expect(f.lists).toEqual([null]);
    page.ngOnDestroy();
  });

  it('retires the pending detail read when an alarm shortcut replaces it on a retained page', async () => {
    const f = alarmInbox(), page = f.enter();
    await tick();
    const detail = new Subject<HttpEvent<unknown>>();
    const respond = f.server.override;
    f.server.override = req => req.url === api.DETAIL('share') ? detail : respond(req);
    f.routeTo('share');
    await tick();
    expect(page.detailLoading).toBe(true);
    f.queryParamMap.next(alarms);
    detail.next(response(f.server.items[2]));
    await tick();
    expect(page.detailItem).toBeNull();
    expect(f.lists).toEqual([null, 'device_alarm']);
    expect(f.calls.every(c => c.method === 'GET')).toBe(true);
    page.ngOnDestroy();
  });

  it('keeps the share list after a failed alarm shortcut, then retries just the filter', async () => {
    const f = alarmInbox(), page = f.enter();
    await tick();
    await page.selectCategory('device_sharing');
    const respond = f.server.override;
    f.server.override = req => req.params.get('category') === 'device_alarm'
      ? throwError(() => new HttpErrorResponse({ status: 503 })) : respond(req);
    f.queryParamMap.next(alarms);
    await tick();
    expect(f.service.categoryFilter).toBe('device_sharing');
    expect(page.messages[0]).toMatchObject({ id: 'share', unread: true });
    expect(f.service.retryTarget).toEqual({ filters: { category: 'device_alarm', limit: 15 } });
    f.server.override = respond;
    await page.loadFirst('list');
    expect(f.service.categoryFilter).toBe('device_alarm');
    expect(page.sharingUnreadCount).toBe(1);
    expect(f.calls.every(c => c.method === 'GET')).toBe(true);
    page.ngOnDestroy();
  });

  it('ignores other categories, duplicate values and a stale account shortcut', async () => {
    const f = alarmInbox(), page = f.enter();
    await tick();
    for (const category of ['device_sharing', ' device_alarm', 'DEVICE_ALARM', ['device_alarm', 'other']]) {
      f.queryParamMap.next(convertToParamMap({ category }));
    }
    await tick();
    page.ionViewWillLeave();
    f.queryParamMap.next(alarms);
    f.changeAccount();
    page.ionViewWillEnter();
    await tick();
    expect(f.lists).toEqual([null, null]);
    expect(page.messages.map(row => row.id)).toEqual(['other']);
    expect(f.calls.every(c => c.method === 'GET')).toBe(true);
    page.ngOnDestroy();
  });

  it('keeps a revoked share in the authenticated inbox with its actor and device, never as a device link', async () => {
    const f = inbox(), page = f.enter();
    try {
      await tick();
      const revoked = {
        ...item('revoked'), type: 'share.revoked', category: 'device_sharing',
        title: '设备共享已撤销', body: '设备所有者「小林」已撤销「客厅温湿度计」的共享。',
        // Stale invitation metadata must not turn a revocation into an action.
        action: { type: 'share_invitation' as const, invitationId: 'A'.repeat(22) },
      };
      f.server.items.unshift(revoked);
      f.messageIds$.next(revoked.id);
      await tick();
      expect(page.messages[0]).toMatchObject({ id: revoked.id, body: revoked.body, unread: true });
      expect(f.calls.filter(c => c.method !== 'GET')).toEqual([]);
      f.routeTo(revoked.id);
      await tick();
      expect(page.detailItem).toMatchObject({
        id: revoked.id, type: 'share.revoked', body: revoked.body, action: null, unread: false,
      });
      expect(page.detailBody).toBe(revoked.body);
      await page.openInvitation();
      expect(f.router.navigate).not.toHaveBeenCalled();
      expect(f.calls.filter(c => c.method !== 'GET').map(c => c.url)).toEqual([api.READ(revoked.id)]);
    } finally {
      page.ngOnDestroy();
      f.service.reset();
    }
  });

  it.each(['pending', 'regranted'] as const)(
    'opens the original revocation after a new invitation for the same device (%s)', async state => {
      const f = inbox();
      const original: DeviceV2ReceivedDevice = {
        logicalDeviceId: 'lamp', name: '阳台灯', deviceType: 'diy', tenantId: 'tenant', cloudEnabled: true,
        cloudReachable: null, cloudLastSeenAt: null, manifestRevision: null, manifestFingerprint: null, manifestUpdatedAt: null,
        share: { shareId: 'old', role: 'operator', commandEndpointKeys: ['power'], state: 'active',
          version: 1, createdAt: 100, updatedAt: 100, revokedAt: null },
      };
      const replacement: DeviceV2ReceivedDevice = { ...original, name: '阅读灯',
        share: { ...original.share, shareId: 'new', role: 'viewer', commandEndpointKeys: null, createdAt: 1700, updatedAt: 1700 } };
      const action = { type: 'share_invitation', invitationId: 'A'.repeat(22) };
      const invitation = { ...item('new-invitation'), type: 'share.invitation', category: 'device_sharing',
        title: '设备分享邀请', body: '林工邀请你查看「阅读灯」。', createdAt: 1500, visibleAt: 1500 };
      let devices = [original];
      f.server.override = req => {
        if (req.url === API.DEVICE_V2.RECEIVED_SHARES) return of(response({ devices }));
        if (req.url === API.DEVICE_V2.INVITATION_INBOX && state === 'pending') {
          return of(response({ items: [{
            invitationId: action.invitationId, state: 'pending', targeted: true, expiresAt: Date.now() + 60000,
            logicalDeviceId: replacement.logicalDeviceId, deviceName: replacement.name, deviceType: replacement.deviceType,
            role: 'viewer', commandEndpointKeys: null,
          }], nextCursor: null }));
        }
        if (req.url === api.UNREAD_SUMMARY) {
          const total = f.server.items.filter(row => row.unread).length;
          return of(response({ total, categories: { device_sharing: total }, beforeCursor: total ? 'before' : null }));
        }
        if (req.url === api.DETAIL(invitation.id) && state === 'pending') {
          return of(response({ ...f.server.items.find(row => row.id === invitation.id), action }));
        }
      };
      const [card] = await f.sharing.listReceived();
      expect(card.share.role).toBe('operator');
      devices = [];
      await expect(f.sharing.listReceived()).resolves.toEqual([]);
      const revoked = { ...item('old-revocation'), type: 'share.revoked', category: 'device_sharing',
        title: '设备共享已撤销', body: '设备所有者「小林」已撤销「' + card.name + '」的共享。' };
      const tap = parseMessageDeepLink('diandeng://message?messageId=' + revoked.id);
      f.server.items = [revoked];
      const page = f.enter();
      try {
        await tick();
        expect(page.sharingUnreadCount).toBe(1);
        if (state === 'regranted') devices = [replacement];
        f.server.items.unshift(invitation);
        f.messageIds$.next(invitation.id);
        await tick();
        expect(page.messages.map(row => row.id)).toEqual([invitation.id, revoked.id]);
        expect(page.sharingUnreadCount).toBe(2);
        if (state === 'pending') {
          const pending = await f.sharing.listPendingInvitations();
          expect(pending.items).toMatchObject([{
            invitationId: action.invitationId, logicalDeviceId: card.logicalDeviceId, role: 'viewer',
          }]);
        }
        expect(f.calls.every(c => c.method === 'GET')).toBe(true);

        f.calls.length = 0;
        f.routeTo(tap?.messageId ?? '');
        await tick();
        expect(page.detailItem).toMatchObject({ id: revoked.id, type: 'share.revoked', action: null, unread: false });
        expect(page.detailBody).toBe('设备所有者「小林」已撤销「阳台灯」的共享。');
        await page.openInvitation();
        expect(f.router.navigate).not.toHaveBeenCalled();
        expect(f.router.navigateByUrl).not.toHaveBeenCalled();
        expect(f.invitationFlow.hasPending).toBe(false);
        expect(f.calls.map(c => [c.method, c.url])).toEqual([
          ['GET', api.DETAIL(revoked.id)], ['POST', api.READ(revoked.id)], ['GET', api.UNREAD_SUMMARY],
        ]);
        expect(page.messages.map(row => [row.id, row.unread])).toEqual([[invitation.id, true], [revoked.id, false]]);
        expect(page.unreadTotal).toBe(1);
        expect(page.sharingUnreadCount).toBe(1);
        if (state === 'regranted') {
          await expect(f.sharing.listReceived()).resolves.toMatchObject([{
            logicalDeviceId: card.logicalDeviceId, share: { shareId: 'new', role: 'viewer', commandEndpointKeys: null },
          }]);
        } else {
          await expect(f.sharing.listReceived()).resolves.toEqual([]);
          // Only deliberately opening the newer invitation can stage its preview.
          await page.openMessage(page.messages[0]);
          await page.openInvitation();
          expect(f.router.navigateByUrl).toHaveBeenCalledExactlyOnceWith('/share-invitation');
          expect(f.invitationFlow.hasPending).toBe(true);
          expect(f.calls.filter(c => c.method !== 'GET').map(c => c.url)).toEqual([api.READ(revoked.id), api.READ(invitation.id)]);
        }
        f.changeAccount();
        expect(page.detailItem).toBeNull();
        expect(page.sharingUnreadCount).toBe(0);
        expect(f.invitationFlow.hasPending).toBe(false);
      } finally { page.ngOnDestroy(); f.service.reset(); }
    });

  it('retires an expired detail, keeps the other message and sends no read receipt during the check', async () => {
    vi.useFakeTimers();
    const f = inbox();
    const watched = { ...item('first'), expiresAt: Date.now() + 5000, readAt: 2000, unread: false };
    f.server.items = [watched, item('second')];
    const page = f.enter();
    try {
      await vi.advanceTimersByTimeAsync(0);
      await page.openMessage(page.messages[0]);
      expect(page.detailItem?.id).toBe('first');
      expect(page.unreadTotal).toBe(1);
      f.calls.length = 0;
      f.server.items.shift();
      f.server.override = req => req.url === api.DETAIL('first') ? throwError(() =>
        new HttpErrorResponse({ status: 404, error: { errorCode: 'MESSAGE_NOT_FOUND' } })) : undefined;
      await vi.advanceTimersByTimeAsync(7000);
      expect(page.detailItem).toBeNull();
      expect(page.messages.map(m => m.id)).toEqual(['second']);
      expect(page.unreadTotal).toBe(1);
      expect(f.calls.map(c => [c.method, c.url])).toEqual([
        ['GET', api.DETAIL('first')], ['GET', api.UNREAD_SUMMARY],
      ]);
    } finally {
      page.ngOnDestroy();
      f.service.reset();
      vi.useRealTimers();
    }
  });

  describe('revocation detail expired while offline', () => {
    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => { vi.useRealTimers(); });

    async function expiredLink() {
      const f = inbox();
      const revoked = { ...item('revoked'), type: 'share.revoked', category: 'device_sharing',
        body: '设备所有者「小林」已撤销「阳台灯」的共享。', unread: false, readAt: Date.now(), expiresAt: Date.now() + 100 };
      f.server.items.push(revoked);
      f.routeTo(revoked.id);
      const page = f.enter();
      await vi.advanceTimersByTimeAsync(0);
      expect(page.detailBody).toBe(revoked.body);
      f.server.online = false;
      f.server.items.pop();
      f.calls.length = 0;
      await vi.advanceTimersByTimeAsync(1100);
      expect(page.expiryUnconfirmed()).toBe(true);
      expect(page.detailBody).toBe(revoked.body);
      expect(f.calls.map(c => c.url)).toEqual([api.DETAIL(revoked.id)]);
      f.calls.length = 0;
      f.server.online = true;
      return { ...f, page, revoked, close: () => { page.ngOnDestroy(); f.service.reset(); } };
    }

    const missing = () => new HttpErrorResponse({ status: 404, error: { errorCode: 'MESSAGE_NOT_FOUND' } });

    it.each(['resume', 'reconnect'])('confirms absence once after %s, even inside the duplicate window', async source => {
      const f = await expiredLink();
      try {
        const detail = api.DETAIL(f.revoked.id);
        f.server.override = req => req.url === detail ? throwError(missing) : undefined;
        if (source === 'resume') { f.active.next(false); f.active.next(true); }
        else f.inboxRecovered$.next(() => true);
        await vi.advanceTimersByTimeAsync(0);
        expect(f.page.detailItem).toBeNull();
        expect(f.page.actionError).toContain('已不可用');
        expect(f.page.messages.map(row => row.id)).toEqual(['first']);
        expect(f.page.messages[0].unread).toBe(true);
        expect(f.calls.filter(c => c.url === detail)).toHaveLength(1);
        expect(f.calls.every(c => c.method === 'GET')).toBe(true);
      } finally { f.close(); }
    });

    it.each(['missing', 'unknown'] as const)('rebinds the unused expiry check once on retained re-entry (%s)', async result => {
      const f = await expiredLink();
      try {
        const detail = api.DETAIL(f.revoked.id);
        f.server.override = req => req.url === detail
          ? throwError(() => result === 'missing' ? missing() : new HttpErrorResponse({ status: 0 })) : undefined;
        f.page.ionViewWillLeave();
        f.inboxRecovered$.next(() => true);
        await vi.advanceTimersByTimeAsync(0);
        expect(f.calls.some(c => c.url === detail)).toBe(false);
        f.page.ionViewWillEnter();
        f.active.next(false);
        f.active.next(true);
        await vi.advanceTimersByTimeAsync(0);
        expect(f.calls.filter(c => c.url === detail)).toHaveLength(1);
        if (result === 'missing') {
          expect(f.page.detailItem).toBeNull();
          expect(f.page.actionError).toContain('已不可用');
        } else {
          f.page.ionViewWillLeave();
          f.page.ionViewWillEnter();
          f.inboxRecovered$.next(() => true);
          await vi.advanceTimersByTimeAsync(30000);
          expect(f.page.expiryUnconfirmed()).toBe(true);
          expect(f.page.detailBody).toBe(f.revoked.body);
          expect(f.calls.filter(c => c.url === detail)).toHaveLength(1);
        }
        expect(f.calls.every(c => c.method === 'GET')).toBe(true);
      } finally { f.close(); }
    });

    it('keeps an inconclusive retry manual across more reconnects and never marks read', async () => {
      const f = await expiredLink();
      try {
        const detail = api.DETAIL(f.revoked.id);
        f.server.override = req => req.url === detail ? throwError(() => new HttpErrorResponse({ status: 404 })) : undefined;
        for (let n = 0; n < 3; n++) {
          f.inboxRecovered$.next(() => true);
          await vi.advanceTimersByTimeAsync(30000);
        }
        expect(f.calls.filter(c => c.url === detail)).toHaveLength(1);
        expect(f.page.expiryUnconfirmed()).toBe(true);
        expect(f.page.detailBody).toBe(f.revoked.body);
        f.server.override = req => req.url === detail ? of(response(f.revoked)) : undefined;
        f.page.retryExpiry();
        f.page.retryExpiry();
        await vi.advanceTimersByTimeAsync(30000);
        expect(f.calls.filter(c => c.url === detail)).toHaveLength(2);
        expect(f.page.expiryUnconfirmed()).toBe(false);
        expect(f.page.detailBody).toBe(f.revoked.body);
        expect(f.calls.every(c => c.method === 'GET')).toBe(true);
      } finally { f.close(); }
    });

    it.each(['leave', 'switch', 'replace'])('discards the late retry after %s', async reason => {
      const f = await expiredLink(), late = new Subject<HttpEvent<unknown>>();
      try {
        f.server.override = req => req.url === api.DETAIL(f.revoked.id) ? late : undefined;
        f.inboxRecovered$.next(() => true);
        await vi.advanceTimersByTimeAsync(0);
        expect(f.calls.at(-1)?.url).toBe(api.DETAIL(f.revoked.id));
        if (reason === 'leave') f.page.ionViewWillLeave();
        if (reason === 'switch') f.changeAccount();
        if (reason === 'replace') {
          f.server.items.push({ ...item('new'), unread: false, readAt: Date.now() });
          f.routeTo('new');
          await vi.advanceTimersByTimeAsync(0);
        }
        const before = f.calls.length;
        late.error(missing());
        await vi.advanceTimersByTimeAsync(0);
        expect(f.calls).toHaveLength(before);
        expect(f.page.actionError).toBe('');
        expect(f.router.navigate).not.toHaveBeenCalled();
        if (reason === 'replace') expect(f.page.detailItem?.id).toBe('new');
        if (reason === 'switch') expect(f.page.detailItem).toBeNull();
      } finally { f.close(); }
    });
  });

  it('receives new messages on foreground, opens the requested detail, reads once and reopens it', async () => {
    const f = inbox(), page = f.enter();
    await tick();
    expect(page.unreadTotal).toBe(1);
    f.active.next(false);
    f.server.items.unshift(item('second'));
    f.messageIds$.next('second');
    await tick();
    expect(page.messages.map(m => m.id)).toEqual(['first']);
    f.active.next(true);
    f.messageIds$.next('second');
    await tick();
    expect(page.unreadTotal).toBe(2);
    f.routeTo('second');
    await tick();
    expect(page.detailItem).toMatchObject({id: 'second', unread: false});
    expect(page.unreadTotal).toBe(1);
    page.closeDetail();
    expect(f.router.navigate).toHaveBeenCalledWith([], expect.objectContaining({queryParams: { messageId: null }, replaceUrl: true}));
    page.ngOnDestroy();
    const reopened = f.enter();
    await tick();
    await reopened.openMessage(reopened.messages[0]);
    expect(reopened.detailItem).toMatchObject({id: 'second', unread: false});
    expect(f.calls.filter(c => c.method !== 'GET').map(c => c.url)).toEqual([api.READ('second')]);
  });

  it('keeps the loaded list readable and unread through an outage until explicitly retried', async () => {
    const f = inbox(), page = f.enter();
    await tick();
    f.server.online = false;
    f.messageIds$.next('first');
    await tick();
    expect(page.messages).toHaveLength(1);
    expect(page.pageError).toContain('网络');
    await page.openMessage(page.messages[0]);
    expect(page.detailItem?.unread).toBe(true);
    expect(page.detailLoading).toBe(false);
    expect(page.detailError).toContain('网络');
    expect(f.calls.every(c => c.method === 'GET')).toBe(true);
    f.server.online = true;
    page.retryDetail();
    await tick();
    expect(page.detailItem?.unread).toBe(false);
    expect(page.unreadTotal).toBe(0);
  });

  it.each(['detail', 'read', 'delete'] as const)('keeps the unread row on a misleading %s error', async operation => {
    const f = inbox(), page = f.enter();
    await tick();
    f.calls.length = 0;
    const method = operation === 'detail' ? 'GET' : operation === 'read' ? 'POST' : 'DELETE';
    const url = operation === 'read' ? api.READ('first') : api.DETAIL('first');
    f.server.override = req => req.method === method && req.url === url ? throwError(() => operation === 'detail'
      ? new HttpErrorResponse({ status: 503, error: { errorCode: 'MESSAGE_NOT_FOUND' } })
      : new GatewayHttpError({ httpStatus: 503, code: 'MESSAGE_NOT_FOUND', message: 'internal details' })) : undefined;
    if (operation === 'delete') await page.deleteMessage(page.messages[0]);
    else await page.openMessage(page.messages[0]);
    expect(page.messages).toMatchObject([{ id: 'first', unread: true }]);
    expect(page.unreadTotal).toBe(1);
    expect(operation === 'delete' ? page.listError : page.detailError).toBe('消息服务暂时不可用，请稍后重试。');
    expect(f.calls.some(c => c.url === api.UNREAD_SUMMARY)).toBe(false);
  });

  it.each(['HTTP_404', 'MESSAGE_NOT_FOUND'])('requires a message-specific 404 to remove a row (%s)', async code => {
    const f = inbox(), page = f.enter();
    await tick();
    f.server.override = req => {
      if (req.method !== 'DELETE') return undefined;
      if (code === 'MESSAGE_NOT_FOUND') f.server.items = [];
      return throwError(() => new GatewayHttpError({ httpStatus: 404, code, message: 'internal details' }));
    };
    await page.deleteMessage(page.messages[0]);
    const missing = code === 'MESSAGE_NOT_FOUND';
    expect(page.messages).toHaveLength(missing ? 0 : 1);
    expect(page.unreadTotal).toBe(missing ? 0 : 1);
    expect(missing ? page.actionError : page.listError).toContain(missing ? '该消息已不可用' : '暂时不可用');
  });

  it.each([
    { operation: 'read', reason: 'other id', reply: response({ id: 'other', readAt: 1 }) },
    { operation: 'read', reason: 'no time', reply: response({ id: 'first' }) },
    { operation: 'read', reason: 'zero time', reply: response({ id: 'first', readAt: 0 }) },
    { operation: 'read', reason: 'not final', reply: new HttpResponse({
      status: 202, body: { status: 200, data: { id: 'first', readAt: 1 } },
    }) },
    { operation: 'delete', reason: 'other id', reply: response({ id: 'other', deletedAt: 1 }) },
    { operation: 'delete', reason: 'bad time', reply: response({ id: 'first', deletedAt: 1.5 }) },
    { operation: 'delete', reason: 'failed envelope', reply: new HttpResponse({
      body: { status: 503, data: { id: 'first', deletedAt: 1 } },
    }) },
    { operation: 'delete', reason: 'conflicting error', reply: new HttpResponse({
      body: { status: 200, errorCode: 'MESSAGE_NOT_FOUND', data: { id: 'first', deletedAt: 1 } },
    }) },
  ])('keeps state on an unconfirmed $operation receipt ($reason)', async ({ operation, reply }) => {
    const f = inbox(), page = f.enter();
    await tick();
    f.calls.length = 0;
    f.server.override = req => req.method === 'GET' ? undefined : of(reply);
    if (operation === 'read') await page.openMessage(page.messages[0]);
    else await page.deleteMessage(page.messages[0]);

    expect(page.messages).toMatchObject([{ id: 'first', unread: true, readAt: null }]);
    expect(page.unreadTotal).toBe(1);
    expect(operation === 'read' ? page.detailError : page.listError).toContain('待确认');
    expect(f.calls.filter(c => c.url === api.UNREAD_SUMMARY)).toHaveLength(0);
    if (operation === 'read') {
      expect(page.detailItem?.unread).toBe(true);
      page.retryDetail();
      await tick();
      expect(page.detailError).toContain('待确认');
      f.server.items = [{ ...item('first'), unread: false, readAt: 123 }];
      page.retryDetail();
      await tick();
      expect(page.detailItem?.readAt).toBe(123);
      expect(page.unreadTotal).toBe(0);
    }
    expect(f.calls.filter(c => c.method !== 'GET')).toHaveLength(1);
  });

  it.each([
    ['NETWORK_ERROR', '网络连接失败'], ['HTTP_0', '网络连接失败'], ['GATEWAY_TIMEOUT', '超时'],
  ])('shows a safe detail hint after the interceptor normalizes %s', async (code, hint) => {
    const f = inbox(), page = f.enter();
    await tick();
    f.server.override = () => throwError(() => new GatewayHttpError({ httpStatus: 0, code, message: 'internal details' }));
    await page.openMessage(page.messages[0]);
    expect(page.detailError).toContain(hint);
    expect(page.detailError).not.toContain('internal');
    expect(page.detailItem?.unread).toBe(true);
  });

  it.each([
    [403, 'ACCOUNT_UNAVAILABLE', '账号权限'],
    [401, 'AUTH_REQUIRED', '重新登录'],
  ] as const)('distinguishes access denial from an expired login (%s)', async (httpStatus, code, hint) => {
    const f = inbox(), page = f.enter();
    await tick();
    f.calls.length = 0;
    f.server.override = () => throwError(() => new GatewayHttpError({ httpStatus, code, message: 'internal' }));
    await page.openMessage(page.messages[0]);
    expect(page.detailError).toContain(hint);
    if (httpStatus === 403) expect(page.detailError).not.toContain('重新登录');
    expect(page.unreadTotal).toBe(1);
    expect(f.calls.map(c => c.method)).toEqual(['GET']);
  });

  it('does not open an earlier account link after an in-flight initial list settles', async () => {
    const f = inbox(), wait = new Subject<HttpEvent<unknown>>();
    f.server.override = req => req.url === api.COLLECTION ? wait : undefined;
    f.routeTo('other');
    const page = f.enter();
    f.changeAccount();
    f.server.override = () => undefined;
    wait.next(response({items: [item('first')], nextCursor:null}));
    await tick();
    expect(f.calls.filter(c => c.url.includes('/other'))).toEqual([]);
    expect(page.detailItem).toBeNull();
    expect(page.messages.every(m => m.id === 'other')).toBe(true);
    f.routeTo('missing');
    f.routeTo('other');
    await tick();
    expect(page.detailItem?.id).toBe('other');
  });

  it('allows a cold link after session restore, but only for that restored account', async () => {
    const f = inbox();
    f.session.auth = null;
    f.session.authRestoreCompleted.next(false);
    f.routeTo('first');
    const page = f.enter();
    await tick();
    expect(f.calls).toEqual([]);
    f.session.auth = {};
    f.session.sessionEpoch++;
    f.session.authRestoreCompleted.next(true);
    await tick();
    expect(page.detailItem).toMatchObject({ id: 'first', unread: false });
  });

  it('does not transfer a cold link between restore completion and the next microtask', async () => {
    const f = inbox();
    f.session.auth = null;
    f.session.authRestoreCompleted.next(false);
    f.routeTo('other');
    const page = f.enter();
    f.session.auth = {};
    f.session.sessionEpoch++;
    f.session.authRestoreCompleted.next(true);
    f.changeAccount();
    await tick();
    expect(page.detailItem).toBeNull();
    expect(f.calls.filter(c => c.url.includes('/other'))).toEqual([]);
  });

  it('rejects stale card events and late delete results even if the new account uses the same id', async () => {
    const f = inbox(), page = f.enter();
    await tick();
    const old = page.messages[0], wait = new Subject<HttpEvent<unknown>>();
    f.server.override = req => req.method === 'DELETE' ? wait : undefined;
    const deleting = page.deleteMessage(old);
    f.changeAccount();
    f.server.items = [{ ...item('first'), title: '当前账号消息' }];
    await page.loadFirst();
    const current = page.messages[0];
    await page.openMessage(old);
    expect(page.detailItem).toBeNull();
    await page.openMessage(current);
    wait.next(response({ id: 'first', deletedAt: 2222 }));
    await deleting;
    expect(page.detailItem?.title).toBe('当前账号消息');
    expect(page.actionError).toBe('');
    const calls = f.calls.length;
    await page.deleteMessage(old);
    expect(f.calls).toHaveLength(calls);
  });

  it('refreshes a reopened inbox without relying on push and never preempts a pending refresh', async () => {
    const f = inbox(), page = f.enter();
    await tick();
    const lists = () => f.calls.filter(c => c.url === api.COLLECTION);
    expect(lists()).toHaveLength(1);
    page.ionViewWillLeave();
    f.server.items = [item('later'), item('first')];
    page.ionViewWillEnter();
    await tick();
    expect(page.messages.map(m => m.id)).toEqual(['later', 'first']);
    expect(lists()).toHaveLength(2);
    page.ionViewWillLeave();
    const wait = new Subject<HttpEvent<unknown>>();
    f.server.override = req => req.url === api.COLLECTION ? wait : undefined;
    const loading = f.service.refresh();
    page.ionViewWillEnter();
    await tick();
    expect(lists()).toHaveLength(3);
    wait.next(response({ items: f.server.items, nextCursor: null }));
    await loading;
  });

  it('does not mark a linked item read when its detail arrives after the Ionic page is hidden', async () => {
    const f = inbox(), page = f.enter(), wait = new Subject<HttpEvent<unknown>>();
    await tick();
    f.server.override = req => req.url === api.DETAIL('first') ? wait : undefined;
    f.routeTo('first');
    await tick();
    expect(page.detailLoading).toBe(true);
    page.ionViewWillLeave();
    wait.next(response(item('first')));
    await tick();
    expect(f.calls.filter(c => c.method === 'POST')).toEqual([]);
    expect(page.detailLoading).toBe(false);
    expect(page.unreadTotal).toBe(1);
    f.server.override = () => undefined;
    page.ionViewWillEnter();
    await tick();
    expect(f.calls.filter(c => c.method === 'POST')).toEqual([]);
    await page.openMessage(page.messages[0]);
    expect(page.detailItem).toMatchObject({id: 'first', unread: false});
  });

  it('opens just the latest notification when Ionic updates a retained route before showing the inbox', async () => {
    const f = inbox(), page = f.enter();
    await tick();
    page.ionViewWillLeave();
    f.server.items = [item('second'), item('third')];
    f.routeTo('second');
    await tick();
    f.routeTo('third');
    await tick();
    expect(f.calls.filter(c => c.url.includes('/second') || c.url.includes('/third'))).toEqual([]);
    page.ionViewWillEnter();
    await tick();
    expect(page.detailItem).toMatchObject({ id: 'third', unread: false });
    expect(f.calls.filter(c => c.method === 'POST').map(c => c.url)).toEqual([api.READ('third')]);
    expect(f.calls.some(c => c.url === api.DETAIL('second'))).toBe(false);
  });

  it.each(['cancel', 'switch'] as const)('discards a retained notification before enter on %s', async reason => {
    const f = inbox(), page = f.enter();
    await tick();
    page.ionViewWillLeave();
    f.routeTo('other');
    await tick();
    if (reason === 'cancel') f.routeTo('');
    else f.changeAccount();
    page.ionViewWillEnter();
    await tick();
    expect(page.detailItem).toBeNull();
    expect(f.calls.some(c => c.url.includes('/other') || c.method !== 'GET')).toBe(false);
  });

  it('retires the unread badge if another phone already read the notification', async () => {
    const f = inbox(), page = f.enter();
    await tick();
    expect(page.unreadTotal).toBe(1);
    f.server.items = [{ ...item('first'), unread: false, readAt: 123 }];
    await page.openMessage(page.messages[0]);
    expect(page.detailItem?.readAt).toBe(123);
    page.closeDetail();
    await tick();
    expect(page.messages[0].unread).toBe(false);
    expect(page.unreadTotal).toBe(0);
    expect(f.calls.filter(c => c.method !== 'GET')).toEqual([]);
  });

  it('does not post a second receipt when a refreshed list confirms the read before an older detail returns', async () => {
    const f = inbox(), page = f.enter(), detail = new Subject<HttpEvent<unknown>>();
    await tick();
    f.server.override = req => req.url === api.DETAIL('first') ? detail : undefined;
    const opening = page.openMessage(page.messages[0]);
    f.server.items = [{ ...item('first'), unread: false, readAt: 123 }];
    await f.service.refresh();
    detail.next(response(item('first')));
    await opening;
    expect(page.detailItem).toMatchObject({ id: 'first', unread: false, readAt: 123 });
    expect(page.unreadTotal).toBe(0);
    expect(f.calls.filter(c => c.method !== 'GET')).toEqual([]);
  });

  // Bind the same public scope the real DataService assigns on restore. Other
  // flow fixtures don't need device-local storage or an authenticated scope.
  function dotInbox() {
    const f = inbox();
    bindAuthSessionScope(f.session.auth as never, captureAuthSessionScope(), () => true);
    f.server.items.push(item('older'));
    return f;
  }

  let previousDots: string | null;
  beforeEach(() => {
    previousDots = localStorage.getItem(DOT_STORAGE_KEY);
    localStorage.removeItem(DOT_STORAGE_KEY);
  });
  afterEach(() => {
    if (previousDots === null) localStorage.removeItem(DOT_STORAGE_KEY);
    else localStorage.setItem(DOT_STORAGE_KEY, previousDots);
  });

  it('leaves server unread after seen and dismiss, then sends one real receipt on detail only', async () => {
    const f = dotInbox(), page = f.enter();
    try {
      await tick();
      const [first] = page.messages;
      f.service.markVisible(page.messages, f.session.sessionEpoch);
      expect(page.dotFor(first)).toBe('seen');
      expect(page.unreadTotal).toBe(0);
      expect(page.dotTotal).toBe(2);
      await page.markAllRead();
      expect(page.dotFor(first)).toBeNull();
      expect(page.dotTotal).toBe(0);
      expect(f.server.items.every(row => row.unread)).toBe(true);
      expect(f.calls.every(call => call.method === 'GET')).toBe(true);
      await f.service.refresh();
      expect(page.dotFor(page.messages[0])).toBeNull();
      await page.openMessage(page.messages[0]);
      expect(page.detailItem?.unread).toBe(false);
      expect(f.calls.filter(c => c.method === 'POST').map(c => c.url)).toEqual([api.READ('first')]);
      expect(f.server.items.map(row => row.unread)).toEqual([false, true]);
      expect(page.unreadTotal).toBe(0);
    } finally { page.ngOnDestroy(); f.service.reset(); }
  });

  it('does not partially dismiss if a read-only page fails, and leaves the button usable for retry', async () => {
    const f = dotInbox(), page = f.enter();
    try {
      await tick();
      const cursors: (string | null)[] = [];
      f.server.override = req => {
        if (req.url !== api.COLLECTION || req.params.has('unread')) return undefined;
        const cursor = req.params.get('cursor');
        cursors.push(cursor);
        return of(response(cursor === 'first'
          ? { items: [item('older')], nextCursor: null }
          : { items: [item('first')], nextCursor: 'first' }));
      };
      await f.service.refresh();
      f.server.online = false;
      await page.markAllRead();
      expect(page.actionError).toContain('本机');
      expect(page.dotTotal).toBe(2);
      expect(page.dotFor(page.messages[0])).toBe('unseen');
      expect(f.service.nextCursor).toBe('first');
      f.server.online = true;
      await page.markAllRead();
      expect(page.dotTotal).toBe(0);
      expect(page.actionError).toBe('');
      await page.loadMoreMessages();
      expect(cursors).toEqual([null, 'first']);
      expect(f.service.nextCursor).toBeNull();
      expect(page.messages.map(row => row.id)).toEqual(['first', 'older']);
      expect(page.messages.map(row => page.dotFor(row))).toEqual([null, null]);
      expect(f.calls.every(c => c.method === 'GET')).toBe(true);
    } finally { page.ngOnDestroy(); f.service.reset(); }
  });

  it('ties the snapshot and mark-all request to the same account even across microtasks', async () => {
    const f = dotInbox(), page = f.enter();
    await tick();
    const marking = page.markAllRead();
    f.changeAccount();
    await marking;
    expect(f.calls.filter(c => c.url === api.MARK_ALL_READ)).toEqual([]);
    expect(localStorage.getItem(DOT_STORAGE_KEY)).toBeNull();
    expect(page.actionError).toBe('');
    expect(page.unreadTotal).toBe(0);
    page.ngOnDestroy();
  });

  it.each([
    { order: 'mark-first', to: 'device_alarm', fail: false },
    { order: 'switch-first', to: undefined, fail: false },
    { order: 'switch-first', to: 'device_alarm', fail: true },
    { order: 'mark-first', to: 'device_alarm', fail: true },
  ] as const)('keeps the pending category when local mark-all wins ($order, offline=$fail)',
    async ({ order, to, fail }) => {
      const f = dotInbox(), page = f.enter(), categories: (string | null)[] = [];
      const late = new Subject<HttpEvent<unknown>>(), snapshot = new Subject<HttpEvent<unknown>>();
      try {
        await tick();
        f.server.override = req => req.url === api.COLLECTION
          ? of(response({ items: [item('first')], nextCursor: null })) : undefined;
        await page.selectCategory('device_sharing');
        f.server.override = req => {
          if (req.url !== api.COLLECTION) return;
          if (req.params.has('unread')) return snapshot;
          categories.push(req.params.get('category'));
          return late;
        };
        const first = order === 'mark-first' ? page.markAllRead() : page.selectCategory(to);
        await tick();
        const second = order === 'mark-first' ? page.selectCategory(to) : page.markAllRead();
        await tick();
        expect(snapshot.observed).toBe(true);
        snapshot.next(response({ items: f.server.items, nextCursor: null }));
        await tick();
        expect(page.dotTotal).toBe(0);
        expect(f.service.switchingCategory).toBe(to ?? 'all');
        if (fail) late.error(new HttpErrorResponse({ status: 503 }));
        else late.next(response({ items: f.server.items, nextCursor: null }));
        await Promise.all([first, second]);
        expect(categories).toEqual([to ?? null]);
        if (fail) {
          expect(f.service.categoryFilter).toBe('device_sharing');
          expect(page.listError).toContain('设备报警');
          f.server.override = req => {
            if (req.url === api.COLLECTION) categories.push(req.params.get('category'));
            return undefined;
          };
          f.messageIds$.next('fresh');
          await tick();
          expect(page.listError).toContain('设备报警');
          await page.loadFirst('list');
          expect(categories).toEqual([to, 'device_sharing', to]);
        }
        expect(f.service.categoryFilter).toBe(to);
        expect(page.messages.every(row => row.unread && !page.dotFor(row))).toBe(true);
        expect(page.unreadTotal).toBe(0);
        expect(f.calls.every(call => call.method === 'GET')).toBe(true);
      } finally { page.ngOnDestroy(); f.service.reset(); }
    });

  it.each(['detail', 'read', 'delete'] as const)('keeps a newer failed alarm filter when a previous %s fails late', async operation => {
    const f = inbox(), page = f.enter(), late = new Subject<HttpEvent<unknown>>();
    const categories: (string | null)[] = [];
    try {
      await tick();
      f.server.override = req => {
        if (req.url === api.COLLECTION) categories.push(req.params.get('category'));
        if (req.url === (operation === 'read' ? api.READ('first') : api.DETAIL('first'))) return late;
      };
      const action = operation === 'delete' ? page.deleteMessage(page.messages[0]) : page.openMessage(page.messages[0]);
      await tick();
      expect(late.observed).toBe(true);
      if (operation !== 'delete') page.closeDetail();
      f.server.online = false;
      await page.selectCategory('device_alarm');
      expect(page.listError).toContain('设备报警');
      late.error(new HttpErrorResponse({ status: 503 }));
      await action;
      expect(page.listError).toContain('设备报警');
      if (operation === 'delete') expect(page.actionError).toContain('删除状态待确认');
      expect(f.service.retryTarget).toEqual({ filters: { category: 'device_alarm', limit: 15 } });
      expect(page.messages.map(row => row.id)).toEqual(['first']);
      f.server.online = true;
      f.server.items = [{ ...item('alarm'), type: 'device.alarm', category: 'device_alarm' }];
      const retryStart = f.calls.length;
      await page.loadFirst('list');
      expect(categories).toEqual(['device_alarm', 'device_alarm']);
      expect(page.messages.map(row => row.id)).toEqual(['alarm']);
      expect(f.calls.slice(retryStart).map(c => [c.method, c.url])).toEqual([
        ['GET', api.COLLECTION], ['GET', api.UNREAD_SUMMARY],
      ]);
    } finally { page.ngOnDestroy(); f.service.reset(); }
  });

  it.each(['delete success', 'delete failure', 'mark-all failure'])('keeps an offline history cursor after a pending %s', async outcome => {
    const f = dotInbox(), late = new Subject<HttpEvent<unknown>>();
    const cursors: (string | null)[] = [];
    f.server.override = req => {
      if (req.method === 'DELETE' || req.params.has('unread')) return late;
      if (req.url !== api.COLLECTION) return;
      const cursor = req.params.get('cursor');
      cursors.push(cursor);
      if (f.server.online) return of(response(cursor ? { items: [item('older')], nextCursor: null }
        : { items: [f.server.items[0]], nextCursor: 'older-page' }));
    };
    const page = f.enter();
    try {
      await tick();
      const action = outcome === 'mark-all failure' ? page.markAllRead() : page.deleteMessage(page.messages[0]);
      await tick();
      expect(late.observed).toBe(true);
      f.server.online = false;
      await page.loadMoreMessages();
      expect(f.service.retryTarget).toEqual({ cursor: 'older-page' });
      f.server.online = true;
      if (outcome === 'delete success') {
        f.server.items = [];
        late.next(response({ id: 'first', deletedAt: 2000 }));
      } else late.error(new HttpErrorResponse({ status: 503 }));
      await action;
      expect(f.service.retryTarget).toEqual({ cursor: 'older-page' });
      if (outcome === 'delete failure') expect(page.actionError).toContain('删除状态待确认');
      if (outcome === 'mark-all failure') expect(page.actionError).toContain('本机');
      const before = f.calls.length;
      await page.loadFirst('list');
      expect(cursors).toEqual([null, 'older-page', 'older-page']);
      expect(f.calls.slice(before).map(c => [c.method, c.url])).toEqual([['GET', api.COLLECTION]]);
      expect(page.messages.map(row => row.id)).toEqual(outcome === 'delete success' ? ['older'] : ['first', 'older']);
    } finally { page.ngOnDestroy(); f.service.reset(); }
  });

  it.each(['success', 'failure'] as const)('retains a failed filter retry through a later mark-all %s', async outcome => {
    const f = dotInbox(), categories: (string | null)[] = [];
    const snapshot = new Subject<HttpEvent<unknown>>();
    f.server.override = req => req.url === api.COLLECTION
      ? of(response({ items: [item('first')], nextCursor: 'first' })) : undefined;
    const page = f.enter();
    try {
      await tick();
      f.server.override = req => {
        if (req.params.has('unread')) return snapshot;
        if (req.url === api.COLLECTION) categories.push(req.params.get('category'));
      };
      const marking = page.markAllRead();
      await tick();
      f.server.online = false;
      await page.selectCategory('device_alarm');
      expect(page.listError).toContain('设备报警');
      f.server.online = true;
      if (outcome === 'success') snapshot.next(response({ items: f.server.items, nextCursor: null }));
      else snapshot.error(new HttpErrorResponse({ status: 503 }));
      await marking;
      expect(f.service.categoryFilter).toBeUndefined();
      expect(page.messages[0].unread).toBe(true);
      expect(page.dotFor(page.messages[0])).toBe(outcome === 'failure' ? 'unseen' : null);
      expect(page.listError).toContain('设备报警');
      expect(categories).toEqual(['device_alarm']);
      await page.loadFirst('list');
      expect(f.service.categoryFilter).toBe('device_alarm');
      expect(page.listError).toBe('');
      expect(f.calls.every(call => call.method === 'GET')).toBe(true);
    } finally { page.ngOnDestroy(); f.service.reset(); }
  });

  it.each([
    { from: 'device_sharing', to: 'device_alarm', label: '设备报警', empty: true },
    { from: 'device_alarm', to: 'device_sharing', label: '分享', empty: false },
    { from: 'device_alarm', to: undefined, label: '全部', empty: false },
  ] as const)('retries the requested category after going offline ($from → $label)', async ({ from, to, label, empty }) => {
    const f = inbox(), categories: (string | null)[] = [];
    f.server.override = req => {
      if (req.url !== api.COLLECTION) return;
      const category = req.params.get('category');
      categories.push(category);
      if (!f.server.online) return;
      const items = empty && category === from ? [] : [{ ...item(category ?? 'all'), category: category ?? 'system' }];
      return of(response({ items, nextCursor: category === from && !empty ? 'old-cursor' : null }));
    };
    const page = f.enter();
    try {
      await tick();
      await page.selectCategory(from);
      const rows = page.messages;
      f.server.online = false;
      await page.selectCategory(to);
      expect(page.listError).toContain(label);
      expect(page.listError).toContain('网络');
      expect(f.service.categoryFilter).toBe(from);
      expect(page.messages).toBe(rows);
      // A queued infinite-scroll event must not consume the old cursor.
      expect(f.service.nextCursor).toBe(empty ? null : 'old-cursor');
      const complete = vi.fn();
      await page.loadMoreMessages({ target: { complete } } as never);
      await f.service.loadMore();
      expect(complete).toHaveBeenCalledOnce();
      expect(categories).toEqual([null, from, to ?? null]);
      f.server.online = true;
      await page.loadFirst('list');
      expect(categories).toEqual([null, from, to ?? null, to ?? null]);
      expect(f.service.categoryFilter).toBe(to);
      expect(page.messages.map(m => m.id)).toEqual([to ?? 'all']);
      expect(page.listError).toBe('');
      expect(f.service.retryTarget).toBeUndefined();
      expect(f.calls.every(c => c.method === 'GET')).toBe(true);
    } finally { page.ngOnDestroy(); f.service.reset(); }
  });

  it.each(['switch', 'refresh'] as const)('retires a failed alarm filter on account change or list refresh (%s)', async reason => {
    const f = inbox(), page = f.enter();
    try {
      await tick();
      f.server.online = false;
      await page.selectCategory('device_alarm');
      expect(f.service.retryTarget).toEqual({ filters: { limit: 15, category: 'device_alarm' } });
      f.server.online = true;
      if (reason === 'switch') f.changeAccount();
      else await f.service.refresh();
      expect(f.service.retryTarget).toBeUndefined();
      await page.loadFirst('list');
      expect(f.service.categoryFilter).toBeUndefined();
      expect(page.messages[0].id).toBe(reason === 'switch' ? 'other' : 'first');
    } finally { page.ngOnDestroy(); f.service.reset(); }
  });

  it.each([false, true])('retries the failed page without losing rows or reading a previous link (link=%s)', async linked => {
    const f = inbox();
    const cursors: Array<string | null> = [];
    f.server.items = [item('first'), item('second'), item('third'), item('remote')];
    f.server.override = req => {
      if (req.url !== api.COLLECTION) return;
      const cursor = req.params.get('cursor');
      cursors.push(cursor);
      if (!f.server.online) return;
      const index = cursor === 'next-2' ? 1 : cursor === 'next-3' ? 2 : 0;
      return of(response({ items: [f.server.items[index]], nextCursor: index === 2 ? null : 'next-' + (index + 2) }));
    };
    const page = f.enter();
    await tick();
    await page.loadMoreMessages();
    f.server.online = false;
    if (linked) {
      f.routeTo('remote');
      await tick();
      expect(page.detailError).toContain('网络');
    }
    await page.loadMoreMessages();
    expect(page.pageError).toContain('网络');
    expect(page.messages.map(row => row.id)).toEqual(['first', 'second']);
    f.server.online = true;
    const beforeRetry = f.calls.length;
    await page.loadFirst(); // Both inbox Retry buttons use this handler.
    expect(f.calls.slice(beforeRetry).map(call => [call.method, call.url])).toEqual([['GET', api.COLLECTION]]);
    expect(cursors).toEqual([null, 'next-2', 'next-3', 'next-3']);
    expect(page.messages.map(row => row.id)).toEqual(['first', 'second', 'third']);
    expect(page.detailItem).toBeNull();
    expect(page.unreadTotal).toBe(4);
    expect(page.pageError).toBe('');
    expect(f.service.hasMore).toBe(false);
  });

  it.each([false, true])('ignores repeat retries while paging with a failed count, but allows pull refresh (%s)', async pull => {
    const f = inbox(), third = new Subject<HttpEvent<unknown>>();
    const cursors: Array<string | null> = [];
    let failed = false;
    f.server.override = req => {
      if (req.url === api.UNREAD_SUMMARY) return throwError(() => new HttpErrorResponse({ status: 503 }));
      if (req.url !== api.COLLECTION) return;
      const cursor = req.params.get('cursor');
      cursors.push(cursor);
      if (!cursor) return of(response({ items: [item(failed ? 'fresh' : 'first')], nextCursor: 'p2' }));
      if (cursor === 'p2') return of(response({ items: [item('second')], nextCursor: 'p3' }));
      if (failed) return third;
      failed = true;
      return throwError(() => new HttpErrorResponse({ status: 0 }));
    };
    const page = f.enter();
    await tick();
    await page.loadMoreMessages();
    await page.loadMoreMessages();
    expect(f.service.unreadUnavailable).toBe(true);
    expect(page.pageError).toContain('网络');
    const retry = page.loadFirst();
    expect(f.service.loadingMore).toBe(true);
    await page.loadFirst();
    expect(cursors).toEqual([null, 'p2', 'p3', 'p3']);
    if (pull) {
      const complete = vi.fn();
      await page.refreshMessages({ target: { complete } } as never);
      expect(complete).toHaveBeenCalledOnce();
      expect(cursors).toEqual([null, 'p2', 'p3', 'p3', null]);
    }
    third.next(response({ items: [item('third')], nextCursor: null }));
    await retry;
    expect(page.messages.map(row => row.id)).toEqual(pull ? ['fresh'] : ['first', 'second', 'third']);
    expect(f.service.nextCursor).toBe(pull ? 'p2' : null);
  });

  it('retires an offline notification link when a different list item opens and accepts the next tap', async () => {
    const f = inbox(), page = f.enter();
    await tick();
    f.server.online = false;
    f.routeTo('remote');
    await tick();
    expect(page.pageError).toContain('网络');
    expect(page.detailItem).toBeNull();
    f.server.online = true;
    await page.openMessage(page.messages[0]);
    expect(page.detailItem?.id).toBe('first');
    f.server.items.push(item('remote'));
    f.routeTo('remote');
    await tick();
    expect(page.detailItem?.id).toBe('remote');
    expect(f.router.navigate).toHaveBeenCalledExactlyOnceWith([], expect.objectContaining({
      queryParams: { messageId: null }, replaceUrl: true,
    }));
    expect(f.calls.filter(call => call.url === api.READ('remote'))).toHaveLength(1);
  });

  it.each(['network', 'missing', 'read'] as const)('keeps the latest failed link retry when an earlier detail settles late (%s)', async outcome => {
    const f = inbox(), old = new Subject<HttpEvent<unknown>>();
    const page = f.enter();
    await tick();
    f.server.override = req => req.url === api.DETAIL('old') ? old : undefined;
    f.routeTo('old');
    await tick();
    f.server.online = false;
    f.routeTo('new');
    await tick();
    expect(page.pageError).toContain('网络');
    f.server.online = true;
    if (outcome === 'read') old.next(response({ ...item('old'), unread: false, readAt: 123 }));
    else old.error(outcome === 'missing'
      ? new HttpErrorResponse({ status: 404, error: { errorCode: 'MESSAGE_NOT_FOUND' } })
      : new HttpErrorResponse({ status: 503 }));
    await tick();
    expect(page.pageError).toContain('网络');
    expect(f.service.retryTarget).toEqual({ detailId: 'new' });
    f.server.items.push(item('new'));
    const before = f.calls.length;
    await page.loadFirst();
    expect(f.calls.slice(before).map(call => call.url)).toEqual([api.DETAIL('new'), api.READ('new'), api.UNREAD_SUMMARY]);
    expect(page.detailItem).toMatchObject({ id: 'new', unread: false });
  });

  it.each(['read-ack', 'read-error', 'counter-error'] as const)('keeps the current retry through an older %s', async outcome => {
    const f = inbox(), old = new Subject<HttpEvent<unknown>>();
    const page = f.enter();
    await tick();
    const read = { ...item('first'), unread: false, readAt: 123 };
    const endpoint = outcome === 'counter-error' ? api.UNREAD_SUMMARY : api.READ('first');
    if (outcome === 'counter-error') f.server.items = [read];
    f.server.override = req => req.url === endpoint ? old : undefined;
    f.routeTo('first');
    await tick();
    expect(f.calls.at(-1)?.url).toBe(endpoint);
    f.server.online = false;
    f.routeTo('new');
    await tick();
    expect(page.pageError).toContain('网络');
    f.server.online = true;
    if (outcome === 'read-ack') {
      f.server.items = [read];
      old.next(response({ id: 'first', readAt: 123 }));
    } else old.error(new HttpErrorResponse({ status: 503 }));
    await tick();
    expect(page.messages[0].unread).toBe(outcome === 'read-error');
    expect(page.pageError).toContain('网络');
    expect(f.service.retryTarget).toEqual({ detailId: 'new' });
    expect(f.calls.filter(call => call.method === 'POST')).toHaveLength(outcome === 'counter-error' ? 0 : 1);
  });

  it.each(['', '  ', 'repeat'])('stops on an unusable next cursor without losing valid rows (%j)', async cursor => {
    const f = inbox();
    f.server.override = req => {
      if (req.url !== api.COLLECTION) return;
      const second = req.params.has('cursor');
      return of(response({ items: [item(second ? 'second' : 'first')], nextCursor: cursor }));
    };
    const page = f.enter();
    await tick();
    await page.loadMoreMessages();
    await page.loadMoreMessages();
    expect(f.service.hasMore).toBe(false);
    expect(page.pageError).toContain('刷新');
    expect(page.messages.map(row => row.id)).toEqual(cursor === 'repeat' ? ['first', 'second'] : ['first']);
    expect(f.calls.filter(call => call.url === api.COLLECTION)).toHaveLength(cursor === 'repeat' ? 2 : 1);
    f.server.override = () => undefined;
    await page.loadFirst();
    expect(page.pageError).toBe('');
  });

  it.each(['refresh', 'switch'] as const)('retires old pagination and link retries after a %s', async reason => {
    const f = inbox();
    const cursors: Array<string | null> = [];
    f.server.override = req => {
      if (req.url !== api.COLLECTION) return;
      cursors.push(req.params.get('cursor'));
      if (f.server.online) return of(response({ items: [f.server.items[0]], nextCursor: 'again' }));
    };
    const page = f.enter();
    await tick();
    f.server.online = false;
    f.routeTo('remote');
    await tick();
    await page.loadMoreMessages();
    if (reason === 'switch') f.changeAccount();
    f.server.online = true;
    await f.service.refresh();
    f.server.online = false;
    await expect(f.service.refresh()).rejects.toBeDefined();
    f.server.online = true;
    f.server.items.push(item('remote'));
    const beforeRetry = f.calls.length;
    await page.loadFirst();
    expect(f.calls.slice(beforeRetry).map(call => call.url)).toEqual([api.COLLECTION, api.UNREAD_SUMMARY]);
    expect(cursors).toEqual([null, 'again', null, null, null]);
    expect(page.detailItem).toBeNull();
    expect(f.calls.filter(call => call.method !== 'GET')).toEqual([]);
  });

  it.each(['success', 'missing', 'failure'])('keeps a newer alarm retry when an earlier delete settles with %s', async outcome => {
    const f = inbox(), page = f.enter(), pending = new Subject<HttpEvent<unknown>>();
    try {
      await tick();
      f.server.override = req => {
        if (req.method === 'DELETE') return pending;
        if (req.url === api.DETAIL('remote')) return throwError(() => new HttpErrorResponse({ status: 0 }));
      };
      const deleting = page.deleteMessage(page.messages[0]);
      f.routeTo('remote');
      await tick();
      expect(f.service.retryTarget).toEqual({ detailId: 'remote' });
      if (outcome !== 'failure') f.server.items = [];
      if (outcome === 'success') pending.next(response({ id: 'first', deletedAt: 1001 }));
      else if (outcome === 'missing') pending.error(new HttpErrorResponse({ status: 404, error: { errorCode: 'MESSAGE_NOT_FOUND' } }));
      else pending.error(new HttpErrorResponse({ status: 503 }));
      await deleting;
      expect(f.service.retryTarget).toEqual({ detailId: 'remote' });
      expect(page.pageError).toContain('网络');
      expect(page.messages).toHaveLength(outcome === 'failure' ? 1 : 0);
      expect(page.failedNotification?.id).toBe('remote');
      f.server.override = () => undefined;
      f.server.items.push({ ...item('remote'), type: 'device.alarm', category: 'device_alarm' });
      f.calls.length = 0;
      await page.loadFirst();
      expect(page.detailItem).toMatchObject({ id: 'remote', unread: false });
      expect(f.calls.map(c => [c.method, c.url])).toEqual([
        ['GET', api.DETAIL('remote')], ['POST', api.READ('remote')], ['GET', api.UNREAD_SUMMARY],
      ]);
    } finally { page.ngOnDestroy(); f.service.reset(); }
  });

  it('keeps an explicit notification retry after a foreground refresh restores only the first page', async () => {
    const f = inbox(), page = f.enter();
    try {
      await tick();
      f.server.online = false;
      f.routeTo('remote');
      await tick();
      expect(page.detailItem).toBeNull();
      expect(f.service.retryTarget).toEqual({ detailId: 'remote' });
      expect(page.pageError).toContain('网络');
      f.active.next(false);
      f.server.items.push(item('remote'));
      f.server.override = req => req.url === api.COLLECTION
        ? of(response({ items: f.server.items.slice(0, 1), nextCursor: 'older' })) : undefined;
      f.server.online = true;
      f.calls.length = 0;
      f.active.next(true);
      await tick();
      expect(f.calls.map(c => c.url)).toEqual([api.COLLECTION, api.UNREAD_SUMMARY]);
      expect(page.messages.map(m => m.id)).toEqual(['first']);
      expect(page.unreadTotal).toBe(2);
      expect(page.detailItem).toBeNull();
      expect(page.pageError).toBe('');
      expect(f.service.retryTarget).toBeUndefined();
      const failed = page.failedNotification!;
      expect(failed).toMatchObject({ id: 'remote' });
      f.calls.length = 0;
      await page.loadFirst('list');
      expect(f.calls.map(c => c.url)).toEqual([api.COLLECTION, api.UNREAD_SUMMARY]);
      expect(page.failedNotification).toBe(failed);
      f.calls.length = 0;
      await Promise.all([page.retryNotification(failed), page.retryNotification(failed)]);
      expect(f.calls.map(c => [c.method, c.url])).toEqual([
        ['GET', api.DETAIL('remote')], ['POST', api.READ('remote')], ['GET', api.UNREAD_SUMMARY],
      ]);
      expect(page.detailItem).toMatchObject({ id: 'remote', unread: false });
      expect(page.failedNotification).toBeUndefined();
      expect(page.unreadTotal).toBe(1);
    } finally { page.ngOnDestroy(); f.service.reset(); }
  });

  it.each(['leave', 'switch', 'cancel', 'replace', 'same-id', 'item', 'destroy'] as const)(
    'retires a failed notification retry on %s and ignores earlier button events', async reason => {
      const f = inbox(), page = f.enter();
      try {
        await tick();
        f.server.online = false;
        f.routeTo('remote');
        await tick();
        const old = page.failedNotification!;
        expect(old?.id).toBe('remote');
        if (reason === 'leave') { page.ionViewWillLeave(); page.ionViewWillEnter(); }
        if (reason === 'switch') f.changeAccount();
        if (reason === 'cancel') f.routeTo('');
        if (reason === 'replace') f.routeTo('new');
        if (reason === 'same-id') { f.routeTo(''); f.routeTo('remote'); }
        if (reason === 'item') await page.openMessage(page.messages[0]);
        if (reason === 'destroy') page.ngOnDestroy();
        await tick();
        f.server.online = true;
        f.server.items.push(item('remote'));
        f.calls.length = 0;
        page.cancelNotification(old);
        await page.retryNotification(old);
        expect(f.calls).toEqual([]);
        expect(page.failedNotification).not.toBe(old);
        expect(page.failedNotification?.id).toBe(reason === 'replace' ? 'new' : reason === 'same-id' ? 'remote' : undefined);
      } finally {
        if (reason !== 'destroy') page.ngOnDestroy();
        f.service.reset();
      }
    });

  it.each([false, true])('cancels an initial failed link without dropping another list retry or marking read (paging=%s)', async paging => {
    const f = inbox();
    f.server.items.push(item('remote'));
    f.server.override = req => {
      if (req.url === api.COLLECTION && !req.params.has('cursor')) {
        return of(response({ items: f.server.items.slice(0, 1), nextCursor: 'older' }));
      }
      if (req.url === api.DETAIL('remote') || req.params.has('cursor')) {
        return throwError(() => new HttpErrorResponse({ status: 0 }));
      }
    };
    f.routeTo('remote');
    const page = f.enter();
    try {
      await tick();
      const failed = page.failedNotification!;
      expect(failed?.id).toBe('remote');
      expect(f.service.retryTarget).toEqual({ detailId: 'remote' });
      expect(page.unreadTotal).toBe(2);
      if (paging) await page.loadMoreMessages();
      const before = f.calls.length;
      page.cancelNotification(failed);
      await page.retryNotification(failed);
      expect(f.router.navigate).toHaveBeenCalledExactlyOnceWith([], expect.objectContaining({
        queryParams: { messageId: null }, replaceUrl: true,
      }));
      expect(page.failedNotification).toBeUndefined();
      expect(f.service.retryTarget).toEqual(paging ? { cursor: 'older' } : undefined);
      expect(!!page.pageError).toBe(paging);
      expect(f.calls).toHaveLength(before);
      expect(f.calls.every(c => c.method === 'GET')).toBe(true);
      expect(page.unreadTotal).toBe(2);
      expect(f.server.items.every(row => row.unread)).toBe(true);
    } finally { page.ngOnDestroy(); f.service.reset(); }
  });

  it.each(['cancel', 'keep', 'reset'])('retains the first page failure independently of an offline notification (%s)', async action => {
    const f = inbox();
    f.server.online = false;
    f.routeTo('remote');
    const page = f.enter();
    try {
      await tick();
      const failed = page.failedNotification!;
      expect(failed?.id).toBe('remote');
      expect(f.service.hasLoaded).toBe(false);
      expect(f.service.retryTarget).toEqual({ detailId: 'remote' });
      expect(page.listError).toBeTruthy();
      const before = f.calls.length;
      if (action === 'reset') {
        f.service.reset();
        expect(page.listError).toBe('');
        return;
      }
      if (action === 'cancel') page.cancelNotification(failed);
      expect(page.listError).toBeTruthy();
      expect(f.calls).toHaveLength(before);
      f.server.online = true;
      await page.loadFirst('list');
      expect(f.calls.slice(before).map(c => c.url)).toEqual([api.COLLECTION, api.UNREAD_SUMMARY]);
      expect(f.calls.every(c => c.method === 'GET')).toBe(true);
      expect(page.messages[0].unread).toBe(true);
      expect(page.listError).toBe('');
      expect(page.failedNotification?.id).toBe(action === 'keep' ? 'remote' : undefined);
    } finally { page.ngOnDestroy(); f.service.reset(); }
  });

  it('retries a linked message missing from the loaded page after an offline detail failure', async () => {
    const f = inbox(), page = f.enter();
    await tick();
    f.server.online = false;
    f.routeTo('remote');
    await tick();
    expect(page.detailItem).toBeNull();
    expect(page.pageError).toContain('网络');
    f.server.online = true;
    f.server.items.push(item('remote'));
    await page.loadFirst();
    expect(page.detailItem).toMatchObject({id: 'remote', unread: false});
  });
});
