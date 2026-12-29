import 'zone.js';

import { DatePipe, Location } from '@angular/common';
import { Component, provideZoneChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import {
  ActivatedRoute,
  convertToParamMap,
  type ParamMap,
  provideRouter,
  RouteReuseStrategy,
  Router,
} from '@angular/router';
import {
  IonApp, IonContent, IonicRouteStrategy, IonRouterOutlet, Platform, provideIonicAngular,
} from '@ionic/angular/standalone';
import {
  InfiniteScrollCustomEvent,
  RefresherCustomEvent,
} from '@ionic/angular';
import { BehaviorSubject, EMPTY, firstValueFrom, Subject, timeout } from 'rxjs';

import { MessageItem } from './message.model';
import { MessagePage } from './message.page';
import { MessageService } from './message.service';
import { AppVisibilityService } from 'src/app/core/services/app-visibility.service';
import { DeviceV2ShareInvitationService } from 'src/app/core/services/device-v2-share-invitation.service';
import { TabProfileComponent } from '../../home/components/tab-profile/tab-profile';

describe('MessagePage', () => {
  let fixture: ComponentFixture<MessagePage>;
  let page: MessagePage;
  let service: ReturnType<typeof createMessageService>;
  let queryParamMap: BehaviorSubject<ParamMap>;
  let active: BehaviorSubject<boolean>;

  beforeEach(async () => {
    service = createMessageService();
    active = new BehaviorSubject(true);
    queryParamMap = new BehaviorSubject(convertToParamMap({}));

    await TestBed.configureTestingModule({
      imports: [MessagePage],
      providers: [
        provideZoneChangeDetection(),
        provideIonicAngular(),
        provideRouter([]),
        {
          provide: ActivatedRoute,
          useValue: { queryParamMap },
        },
        { provide: MessageService, useValue: service },
        { provide: AppVisibilityService, useValue: { active } },
        { provide: DeviceV2ShareInvitationService, useValue: { prepareDirectedInvitation: vi.fn().mockReturnValue(vi.fn()), accept: vi.fn() } },
      ],
    }).compileComponents();

  });

  function createFixture(beforeDetect?: () => void): void {
    fixture = TestBed.createComponent(MessagePage);
    page = fixture.componentInstance;
    beforeDetect?.();
    fixture.detectChanges();
  }

  it('displays server alarm text and keeps unknown and sharing categories compatible', () => {
    const alarm = message({ type: 'device.alarm', category: 'device_alarm', title: '设备报警', body: '温室设备：温度过高' });
    service.items = [alarm];
    createFixture();
    expect(page.categoryLabel(alarm)).toBe('设备报警');
    expect(page.categoryTone(alarm)).toBe('alarm');
    expect(fixture.nativeElement.textContent).toContain(alarm.body);
    expect(page.categoryTone(message())).toBe('sharing');
    expect(page.categoryTone(message({ type: 'future.event', category: 'future' }))).toBe('generic');
  });

  it.each(['list', 'detail'])('reformats the same %s instant on resume without opening or reading the alert', view => {
    const alarm = message({ type: 'device.alarm', category: 'device_alarm', createdAt: Date.UTC(2026, 11, 27, 23, 59) });
    const format = vi.spyOn(DatePipe.prototype, 'transform');
    try {
      service.items = [alarm];
      createFixture(() => { if (view === 'detail') page.detailItem = alarm; });
      const time = fixture.nativeElement.querySelector('time');
      expect(time).not.toBeNull();
      format.mockClear();
      fixture.detectChanges();
      expect(format).not.toHaveBeenCalled();
      active.next(false);
      active.next(true);
      fixture.detectChanges();
      expect(fixture.nativeElement.querySelector('time')).toBe(time);
      expect(format).toHaveBeenCalledWith(new Date(alarm.createdAt), view === 'detail' ? 'yyyy-MM-dd HH:mm' : 'MM-dd HH:mm');
      expect(service.getMessage).not.toHaveBeenCalled();
      expect(service.markRead).not.toHaveBeenCalled();
    } finally { format.mockRestore(); }
  });

  it('distinguishes open and delete controls on simultaneous alarm cards with the same title', () => {
    const alarm = message({ type: 'device.alarm', category: 'device_alarm', title: '设备报警', unread: true });
    service.items = ['温室', '仓库', '温室'].map((name, index) => ({
      ...alarm, id: 'alarm-' + index, body: name + '：温度过高',
    }));
    createFixture();
    const root = fixture.nativeElement as HTMLElement;
    for (const selector of ['.message-open', '.delete-action']) {
      const labels = Array.from(root.querySelectorAll(selector), el => el.getAttribute('aria-label'));
      expect(new Set(labels).size).toBe(3);
      service.items.forEach((row, index) => {
        expect(labels[index]).toContain(row.body);
        expect(labels[index]).toContain(selector === '.message-open' ? '未读' : '删除消息');
      });
    }
    expect(service.getMessage).not.toHaveBeenCalled();
    expect(service.markRead).not.toHaveBeenCalled();
    expect(service.deleteMessage).not.toHaveBeenCalled();
  });

  it.each(['insert', 'remove', 'replace', 'switch', 'leave'])(
    'restores only the original inbox row or its successor on return (%s)', async change => {
      const viewed = message({ id: 'viewed', unread: false });
      const next = message({ id: 'next', unread: false });
      const older = message({ id: 'older', unread: false });
      service.items = [viewed, next, older];
      service.getMessage.mockResolvedValueOnce(viewed);
      createFixture();
      const content = fixture.debugElement.query(By.directive(IonContent)).injector.get(IonContent);
      const scroll = document.createElement('div');
      vi.spyOn(content, 'getScrollElement').mockResolvedValue(scroll);
      const rows = () => Array.from<HTMLElement>(fixture.nativeElement.querySelectorAll('.message-item'));
      vi.spyOn(rows()[0], 'getBoundingClientRect').mockReturnValue({ top: 204 } as DOMRect);
      await page.openMessage(viewed);
      fixture.detectChanges();
      expect(rows()).toHaveLength(0);
      const fresh = message({ id: 'fresh' });
      if (change === 'insert') service.items = [fresh, { ...viewed }, next, older];
      if (change === 'remove') service.items = [next, older];
      if (change === 'replace') service.items = [fresh, older];
      page.closeDetail();
      fixture.detectChanges();
      rows().forEach((row, i) => vi.spyOn(row, 'getBoundingClientRect').mockReturnValue({ top: 650 + i * 120 } as DOMRect));
      if (change === 'switch') service.sessionEpoch++;
      if (change === 'leave') page.ionViewWillLeave();
      await Promise.resolve();
      expect(scroll.scrollTop).toBe(change === 'insert' ? 566 : change === 'remove' ? 446 : 0);
      expect(service.markRead).not.toHaveBeenCalled();
    },
  );

  it('requests alarm and sharing filters without inventing device actions', async () => {
    createFixture();
    await page.selectCategory('device_alarm');
    expect(service.loadFirst).toHaveBeenLastCalledWith({ limit: 15, category: 'device_alarm' });
    await page.selectCategory('device_sharing');
    expect(service.loadFirst).toHaveBeenLastCalledWith({ limit: 15, category: 'device_sharing' });
    await page.selectCategory();
    expect(service.loadFirst).toHaveBeenLastCalledWith({ limit: 15 });
  });

  it('closes an inline detail before Android pops the inbox, without marking a late GET read', async () => {
    const item = message();
    service.items = [item];
    let finish!: () => void;
    service.getMessage.mockReturnValueOnce(new Promise<void>(resolve => finish = resolve).then(() => item));
    const spy = vi.spyOn(TestBed.inject(Platform).backButton, 'subscribeWithPriority');
    createFixture();
    const call = spy.mock.calls.findIndex(([priority]) => priority === 2);
    expect(call).toBeGreaterThanOrEqual(0);
    const back = spy.mock.calls[call][1];
    const listener = spy.mock.results[call].value;
    spy.mockRestore();
    const next = vi.fn();
    const opening = page.openMessage(item);
    back(next);
    expect(next).not.toHaveBeenCalled();
    finish();
    await opening;
    expect(page.detailItem).toBeNull();
    expect(service.markRead).not.toHaveBeenCalled();
    back(next);
    expect(next).toHaveBeenCalledOnce();
    page.detailItem = item;
    page.ionViewWillLeave();
    back(next);
    expect(next).toHaveBeenCalledTimes(2);
    fixture.destroy();
    expect(listener.closed).toBe(true);
  });

  it.each([true, false])('shows one retryable category error, including an empty inbox (empty=%s)', async empty => {
    service.items = empty ? [] : [message()];
    service.loadFirst.mockImplementationOnce(async () => {
      service.errorMessage = '网络连接失败';
      throw new Error('offline');
    });
    createFixture();
    await page.selectCategory('device_alarm');
    fixture.detectChanges();
    const root = fixture.nativeElement as HTMLElement;
    expect(root.textContent?.match(/网络连接失败/g)).toHaveLength(1);
    expect(root.querySelector<HTMLButtonElement>('[role="alert"] button')?.disabled).toBe(false);
    expect(page.actionError).toBe('');
  });

  it.each([true, false])('retries a failed alarm switch from the visible error button (empty=%s)', async empty => {
    service.items = empty ? [] : [message()];
    service.errorMessage = '网络连接失败';
    const filters = { limit: 15, category: 'device_alarm' };
    service.retryTarget = { filters };
    createFixture();
    const root = fixture.nativeElement as HTMLElement;
    const banner = root.querySelector('[role="alert"]')!;
    expect(banner.textContent).toContain('设备报警');
    banner.querySelector('button')!.click();
    expect(service.loadFirst).toHaveBeenCalledWith(filters);
    expect(service.getMessage).not.toHaveBeenCalled();
    expect(service.markRead).not.toHaveBeenCalled();
  });

  it.each(['fetching', 'confirming'] as const)(
    'frees the new account’s filters when the old detail is still %s', async phase => {
      const old = message({ title: '原账号的消息' });
      service.items = [old];
      let finish!: () => void;
      const wait = new Promise<void>(resolve => { finish = resolve; });
      service.getMessage.mockResolvedValue(old);
      if (phase === 'fetching') service.getMessage.mockReturnValueOnce(wait.then(() => old));
      else service.markRead.mockReturnValueOnce(wait.then(() => ({ id: old.id, readAt: 123 })));
      createFixture();
      const opening = page.openMessage(old);
      await Promise.resolve();
      expect(page.confirmingRead).toBe(phase === 'confirming');
      expect(page.retryBusy).toBe(true);
      service.sessionEpoch++;
      service.items = [];
      fixture.detectChanges();
      expect(page.detailItem).toBeNull();
      expect(page.detailLoading).toBe(false);
      const alarm = (fixture.nativeElement as HTMLElement).querySelectorAll<HTMLButtonElement>('.message-filters button')[2];
      expect(alarm.disabled).toBe(false);
      alarm.click();
      expect(service.loadFirst).toHaveBeenCalledWith({ limit: 15, category: 'device_alarm' });
      finish();
      await opening;
      expect(service.markRead).toHaveBeenCalledTimes(phase === 'confirming' ? 1 : 0);
      expect(page.detailItem).toBeNull();
      expect(page.retryBusy).toBe(false);
    },
  );

  it('keeps a new notification queued before the previous account’s detail is retired', async () => {
    const old = message({ unread: false, readAt: 2 });
    const next = message({ id: 'incoming-alarm', category: 'device_alarm', unread: false, readAt: 3 });
    service.items = [old];
    service.getMessage.mockResolvedValueOnce(old).mockResolvedValueOnce(next);
    createFixture();
    await page.openMessage(old);
    service.sessionEpoch++;
    service.items = [];
    queryParamMap.next(convertToParamMap({ messageId: next.id }));
    fixture.detectChanges();
    await vi.waitFor(() => expect(page.detailItem?.id).toBe(next.id));
    expect(service.getMessage).toHaveBeenCalledTimes(2);
    expect(service.markRead).not.toHaveBeenCalled();
  });

  it.each(['device_alarm', 'device_sharing'] as const)('keeps all categories reachable after an empty %s result', filter => {
    Object.assign(service, { categoryFilter: filter });
    createFixture();
    const root = fixture.nativeElement as HTMLElement;
    const buttons = root.querySelectorAll<HTMLButtonElement>('.message-filters button');
    const alarm = filter === 'device_alarm';
    expect(root.querySelector('[data-testid="message-empty"]')?.textContent).toContain(alarm ? '暂无设备报警' : '暂无分享消息');
    expect(buttons).toHaveLength(3);
    expect(buttons[alarm ? 2 : 1].getAttribute('aria-pressed')).toBe('true');
    buttons[alarm ? 1 : 2].click();
    expect(service.loadFirst).toHaveBeenLastCalledWith({ limit: 15, category: alarm ? 'device_sharing' : 'device_alarm' });
    buttons[0].click();
    expect(service.loadFirst).toHaveBeenLastCalledWith({ limit: 15 });
  });

  it('shows detail loading for an uncached alarm and returns to an empty sharing filter with working controls', async () => {
    const alarm = message({ id: 'alarm-notification', type: 'device.alarm', category: 'device_alarm',
      title: '设备报警', body: '温室设备：温度过高', action: null, unread: false, readAt: 123 });
    Object.assign(service, { categoryFilter: 'device_sharing' });
    let finish!: (item: MessageItem) => void;
    service.getMessage.mockReturnValueOnce(new Promise<MessageItem>(resolve => { finish = resolve; }));
    queryParamMap.next(convertToParamMap({ messageId: alarm.id }));
    vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
    createFixture();
    const root = fixture.nativeElement as HTMLElement;
    await vi.waitFor(() => expect(service.getMessage).toHaveBeenCalledWith(alarm.id));
    fixture.detectChanges();
    expect(root.querySelector('[data-testid="message-detail-loading"]')).not.toBeNull();
    expect(root.querySelector('[data-testid="message-empty"], .message-filters, [aria-label="删除当前消息"]')).toBeNull();
    finish(alarm);
    await vi.waitFor(() => expect(page.detailItem?.id).toBe(alarm.id));
    fixture.detectChanges();
    expect(root.querySelector('.message-detail-card p')?.textContent).toBe(alarm.body);
    // Ionic moves aria-label onto the native button inside the shadow root.
    const back = root.querySelector<HTMLElement>('ion-button.header-back')!;
    expect(back.getAttribute('aria-label') ?? back.shadowRoot?.querySelector('button')?.getAttribute('aria-label'))
      .toBe('返回消息列表');
    back.click();
    fixture.detectChanges();
    expect(root.querySelector('[data-testid="message-empty"]')?.textContent).toContain('暂无分享消息');
    root.querySelectorAll<HTMLButtonElement>('.message-filters button')[2].click();
    expect(service.loadFirst).toHaveBeenLastCalledWith({ limit: 15, category: 'device_alarm' });
  });

  it('opens an alarm notification through its authenticated message detail without a sharing action', async () => {
    const alarm = message({ id: 'alarm-notification', type: 'device.alarm', category: 'device_alarm',
      title: '设备报警', body: '温室设备：温度过高', action: null });
    queryParamMap.next(convertToParamMap({ messageId: alarm.id }));
    service.getMessage.mockResolvedValue(alarm);
    service.markRead.mockResolvedValue({ id: alarm.id, readAt: 123 });
    createFixture();
    await vi.waitFor(() => expect(page.detailItem?.id).toBe(alarm.id));
    await vi.waitFor(() => expect(page.detailItem?.unread).toBe(false));
    fixture.detectChanges();
    expect(service.markRead).toHaveBeenCalledExactlyOnceWith(alarm.id);
    expect(service.getMessage).toHaveBeenCalledWith(alarm.id);
    expect(fixture.nativeElement.textContent).toContain(alarm.body);
    expect(fixture.nativeElement.querySelector('[data-testid="message-invitation-action"]')).toBeNull();
  });

  it.each(['confirmed', 'interrupted'])('shows authenticated alarm text while its read receipt is pending (%s)', async result => {
    const alarm = message({ id: 'alarm-unread', type: 'device.alarm', category: 'device_alarm',
      title: '设备报警', body: '温室设备：温度过高', action: null });
    let finish!: () => void;
    service.getMessage.mockResolvedValue(alarm);
    service.markRead.mockImplementation(() => new Promise((resolve, reject) => {
      finish = () => result === 'confirmed' ? resolve({ id: alarm.id, readAt: 123 }) : reject(new Error('offline'));
    }));
    queryParamMap.next(convertToParamMap({ messageId: alarm.id }));
    createFixture();
    await vi.waitFor(() => expect(service.markRead).toHaveBeenCalledExactlyOnceWith(alarm.id));
    fixture.detectChanges();
    const root = fixture.nativeElement as HTMLElement;
    expect(root.querySelector('[data-testid="message-detail-loading"]')).toBeNull();
    expect(root.querySelector('.message-detail-card p')?.textContent).toBe(alarm.body);
    expect(root.querySelector('.detail-status')?.textContent).toContain('正在同步已读状态');
    expect(page.detailItem?.unread).toBe(true);
    active.next(false); active.next(true);
    finish();
    await vi.waitFor(() => expect(page.detailLoading).toBe(false));
    fixture.detectChanges();
    expect(root.querySelector('.message-detail-card p')?.textContent).toBe(alarm.body);
    expect(root.querySelector('.detail-status')?.textContent?.trim()).toBe(result === 'confirmed' ? '已读' : '未读');
    expect(service.markRead).toHaveBeenCalledExactlyOnceWith(alarm.id);
  });

  it.each(['confirmed', 'interrupted'])('follows one delayed receipt when reopening an alarm from the list (%s)', async outcome => {
    const first = message({ type: 'device.alarm', category: 'device_alarm', body: '首次查看' });
    const reopened = { ...first, body: '重新获取的详情' };
    service.items = [first];
    service.getMessage.mockResolvedValueOnce(first).mockResolvedValue(reopened);
    let finish!: () => void;
    service.markRead.mockImplementationOnce(() => new Promise((resolve, reject) => {
      finish = () => outcome === 'confirmed' ? resolve({ id: first.id, readAt: 123 }) : reject(new Error('offline'));
    }));
    queryParamMap.next(convertToParamMap({ messageId: first.id }));
    vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
    createFixture();
    const root = fixture.nativeElement as HTMLElement;
    await vi.waitFor(() => expect(page.confirmingRead).toBe(true));
    fixture.detectChanges();
    root.querySelector<HTMLElement>('ion-button.header-back')!.click();
    queryParamMap.next(convertToParamMap({}));
    fixture.detectChanges();
    root.querySelector<HTMLButtonElement>('.message-open')!.click();
    await vi.waitFor(() => expect(page.detailItem?.body).toBe(reopened.body));
    expect(page.confirmingRead).toBe(true);
    expect(page.detailError).toBe('');
    active.next(false); active.next(true);
    finish();
    await vi.waitFor(() => expect(page.detailLoading).toBe(false));
    expect(service.getMessage).toHaveBeenCalledTimes(2);
    expect(page.detailItem?.body).toBe(reopened.body);
    if (outcome === 'interrupted') {
      expect(page.detailError).toContain('待确认');
      expect(page.detailItem?.unread).toBe(true);
      service.getMessage.mockResolvedValue({ ...reopened, unread: false, readAt: 123 });
      page.retryDetail();
      await vi.waitFor(() => expect(page.detailLoading).toBe(false));
      expect(service.getMessage).toHaveBeenCalledTimes(3);
    }
    expect(page.detailError).toBe('');
    expect(page.detailItem).toMatchObject({ body: reopened.body, unread: false, readAt: 123 });
    expect(service.markRead).toHaveBeenCalledExactlyOnceWith(first.id);
  });

  it('does not share an in-flight read with another account opening the same message id', async () => {
    const first = message(), next = { ...first, body: '新账号消息' };
    service.items = [first];
    service.getMessage.mockResolvedValueOnce(first).mockResolvedValueOnce(next);
    let finish!: () => void;
    service.markRead.mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve({ id: first.id, readAt: 123 });
    })).mockResolvedValueOnce({ id: next.id, readAt: 456 });
    createFixture();
    const opening = page.openMessage(first);
    await vi.waitFor(() => expect(page.confirmingRead).toBe(true));
    service.sessionEpoch++;
    service.items = [next];
    fixture.detectChanges();
    queryParamMap.next(convertToParamMap({ messageId: next.id }));
    await vi.waitFor(() => expect(page.detailItem?.readAt).toBe(456));
    finish();
    await opening;
    expect(page.detailItem).toMatchObject({ body: next.body, unread: false, readAt: 456 });
    expect(service.markRead).toHaveBeenCalledTimes(2);
  });

  it('keeps a subsequent notification behind its own GET when the previous receipt settles late', async () => {
    const first = message({ id: 'first-alarm', type: 'device.alarm', category: 'device_alarm', body: '第一条报警' });
    const second = message({ ...first, id: 'next-alarm', body: '第二条报警', unread: false, readAt: 123 });
    service.items = [{ ...second, body: '列表摘要' }];
    let finishRead!: () => void, finishDetail!: () => void;
    service.getMessage.mockResolvedValueOnce(first).mockImplementationOnce(() => new Promise(resolve => {
      finishDetail = () => resolve(second);
    }));
    service.markRead.mockImplementation(() => new Promise(resolve => {
      finishRead = () => resolve({ id: first.id, readAt: 123 });
    }));
    queryParamMap.next(convertToParamMap({ messageId: first.id }));
    createFixture();
    const root = fixture.nativeElement as HTMLElement;
    await vi.waitFor(() => expect(page.confirmingRead).toBe(true));
    queryParamMap.next(convertToParamMap({ messageId: second.id }));
    await vi.waitFor(() => expect(service.getMessage).toHaveBeenLastCalledWith(second.id));
    finishRead();
    await Promise.resolve(); await Promise.resolve();
    fixture.detectChanges();
    expect(root.querySelector('[data-testid="message-detail-loading"]')).not.toBeNull();
    expect(root.querySelector('.message-detail-card')).toBeNull();
    finishDetail();
    await vi.waitFor(() => expect(page.detailLoading).toBe(false));
    fixture.detectChanges();
    expect(root.querySelector('.message-detail-card p')?.textContent).toBe(second.body);
    expect(service.markRead).toHaveBeenCalledExactlyOnceWith(first.id);
  });

  it('shows the empty inbox without notification setup or permission prompts', () => {
    createFixture();
    expect(fixture.nativeElement.querySelector('[data-testid="message-empty"]')).not.toBeNull();
    expect(fixture.nativeElement.querySelector('.status-banner')).toBeNull();
    expect(fixture.nativeElement.querySelector('ion-back-button')).not.toBeNull();
  });

  it('loads the first page after initializing an empty state', async () => {
    service.hasLoaded = false;
    createFixture();

    await vi.waitFor(() => {
      expect(service.init).toHaveBeenCalled();
      expect(service.loadFirst).toHaveBeenCalled();
    });
  });

  it('does not turn a session-restore timeout into a false missing-message result', async () => {
    const item = message({ id: 'message-deferred', unread: false });
    queryParamMap.next(convertToParamMap({ messageId: item.id }));
    service.init.mockRejectedValueOnce(new Error('MESSAGE_AUTH_RESTORE_UNAVAILABLE'));
    service.getMessage.mockResolvedValue(item);
    createFixture();
    await vi.waitFor(() => expect(service.init).toHaveBeenCalledOnce());
    await Promise.resolve(); expect(service.getMessage).not.toHaveBeenCalled();
    await page.loadFirst();
    expect(service.init).toHaveBeenCalledTimes(2);
    expect(service.getMessage).toHaveBeenCalledExactlyOnceWith(item.id);
    expect(page.detailItem?.id).toBe(item.id);
  });

  it('does not open a queued deep link after the page has been destroyed', async () => {
    let finish!: () => void;
    service.init.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
    queryParamMap.next(convertToParamMap({ messageId: 'message-deferred' }));
    createFixture(); fixture.destroy(); finish();
    await Promise.resolve(); await Promise.resolve();
    expect(service.getMessage).not.toHaveBeenCalled();
  });

  it('renders server content and falls back safely for unknown message types', () => {
    service.items = [
      message({
        id: 'share-1',
        type: 'share.accepted',
        category: 'device_sharing',
        title: '设备共享已接受',
        body: '你的设备共享邀请已被接受。',
      }),
      message({
        id: 'future-1',
        type: 'future.type',
        category: 'future_category',
        title: '服务端未知类型标题',
        body: '服务端未知类型正文',
      }),
    ];
    service.summary.categories = {
      device_sharing: 2,
      future_category: 7,
    };
    createFixture();

    const element = fixture.nativeElement as HTMLElement;
    const categories = Array.from(
      element.querySelectorAll<HTMLElement>('.message-category')
    ).map((node) => node.textContent?.trim());
    expect(categories).toEqual(['分享', '消息']);
    expect(element.textContent).toContain('设备共享已接受');
    expect(element.textContent).toContain('服务端未知类型正文');
    expect(element.querySelector('time')?.textContent).toContain('08-28');
    expect(element.querySelector('.category-unread-badge')?.textContent)
      .toContain('分享 2');
  });

  it('labels the global unread total and bulk action when the only unread message belongs to another category', () => {
    Object.assign(service, { categoryFilter: 'device_alarm' });
    service.items = [message({ type: 'device.alarm', category: 'device_alarm', title: '设备报警', readAt: 123, unread: false })];
    service.unreadTotal = 1;
    service.summary = { total: 1, categories: { device_sharing: 1 }, beforeCursor: null };
    createFixture();
    const element = fixture.nativeElement as HTMLElement;
    expect(element.querySelector('.message-summary strong')?.textContent?.trim()).toBe('全部分类共 1 条未读');
    expect(element.querySelector('.category-unread-badge')?.textContent).toContain('分享 1');
    expect(element.querySelector('.message-filters [aria-pressed="true"]')?.textContent?.trim()).toBe('设备报警');
    expect(element.querySelector('ion-button.header-action')?.getAttribute('aria-label')).toBe('在本机将所有分类的消息标为已读，共1条');
    expect(service.markAllRead).not.toHaveBeenCalled();
  });

  it('distinguishes loading, retryable error, and empty states', async () => {
    service.items = [];
    service.hasLoaded = false;
    service.loading = true;
    createFixture();
    expect(
      fixture.nativeElement.querySelector('[data-testid="message-loading"]')
    ).not.toBeNull();

    fixture.destroy();
    service.loading = false;
    service.errorMessage = '消息服务暂时不可用，请稍后重试。';
    createFixture();
    const retry = fixture.nativeElement.querySelector(
      '[data-testid="message-error"] button'
    ) as HTMLButtonElement;
    expect(retry).not.toBeNull();
    retry.click();
    await vi.waitFor(() => expect(service.loadFirst).toHaveBeenCalled());

    fixture.destroy();
    service.errorMessage = null;
    service.hasLoaded = true;
    createFixture();
    expect(
      fixture.nativeElement.querySelector('[data-testid="message-empty"]')
    ).not.toBeNull();
  });

  it.each([false, true])('keeps a counter retry beside an empty alarm page (hasMore=%s)', async hasMore => {
    Object.assign(service, { categoryFilter: 'device_alarm', unreadUnavailable: true, hasMore });
    createFixture();
    const element = fixture.nativeElement as HTMLElement;
    expect(element.querySelector(hasMore ? '[data-testid="message-older"]' : '[data-testid="message-empty"]')).not.toBeNull();
    const alert = element.querySelector<HTMLElement>('[role="alert"]')!;
    expect(alert.textContent).toContain('未读数暂不可用');
    alert.querySelector('button')!.click();
    await vi.waitFor(() => expect(service.loadFirst).toHaveBeenCalledOnce());
    expect(service.getMessage).not.toHaveBeenCalled();
    expect(service.markRead).not.toHaveBeenCalled();
    expect(service.markAllRead).not.toHaveBeenCalled();

    service.errorMessage = '列表加载失败';
    fixture.detectChanges();
    expect(element.querySelectorAll('[role="alert"]')).toHaveLength(1);
    expect(element.querySelector('[data-testid="message-error"]')?.textContent).toContain('列表加载失败');
  });

  it.each([true, false])('offers one explicit retry for a notification outside the restored list (empty=%s)', async empty => {
    const target = message({ id: 'remote', unread: false, readAt: 123 });
    service.items = empty ? [] : [message()];
    service.getMessage.mockImplementationOnce(async () => {
      service.errorMessage = '网络连接失败，请检查网络后重试。';
      service.retryTarget = { detailId: target.id };
      throw Error('offline');
    }).mockResolvedValueOnce(target);
    queryParamMap.next(convertToParamMap({ messageId: target.id }));
    createFixture();
    await vi.waitFor(() => expect(page.failedNotification?.id).toBe(target.id));
    fixture.detectChanges();
    const element = fixture.nativeElement as HTMLElement;
    const retry = () => element.querySelector<HTMLButtonElement>('[data-testid="notification-open-error"] button:not(.cancel-review)')!;
    expect(retry().textContent).toContain('重试打开');
    expect(element.querySelectorAll('[role="alert"]')).toHaveLength(1);
    expect(element.querySelectorAll('[role="alert"] button')).toHaveLength(2);
    expect(element.querySelector('[role="alert"]')?.textContent).toContain('网络');
    service.errorMessage = null;
    service.retryTarget = undefined;
    fixture.detectChanges();
    expect(retry().disabled).toBe(false);
    expect(element.querySelector('[role="alert"]')?.textContent).not.toContain('网络');
    expect(service.getMessage).toHaveBeenCalledOnce();
    active.next(false);
    retry().click();
    expect(service.getMessage).toHaveBeenCalledOnce();
    active.next(true);
    retry().click();
    await vi.waitFor(() => expect(page.detailItem?.id).toBe(target.id));
    fixture.detectChanges();
    expect(retry()).toBeNull();
    expect(service.getMessage).toHaveBeenCalledTimes(2);
    expect(service.markRead).not.toHaveBeenCalled();
  });

  it('leaves a visible list retry after closing a failed notification on a cold offline start', async () => {
    vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
    service.hasLoaded = false;
    service.init.mockImplementationOnce(async () => {
      service.initialListError = '暂时无法加载列表';
      throw Error('offline');
    });
    service.getMessage.mockImplementationOnce(async () => {
      service.errorMessage = '详情请求超时';
      service.retryTarget = { detailId: 'remote' };
      throw Error('timeout');
    });
    service.dismissDetailRetry.mockImplementationOnce(() => {
      service.errorMessage = null;
      service.retryTarget = undefined;
    });
    queryParamMap.next(convertToParamMap({ messageId: 'remote' }));
    createFixture();
    await vi.waitFor(() => expect(page.failedNotification?.id).toBe('remote'));
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    const error = () => el.querySelector<HTMLElement>('[data-testid="message-error"]')!;
    expect(error().textContent).toContain('暂时无法加载列表');
    expect(error().textContent).not.toContain('详情请求超时');
    el.querySelector<HTMLButtonElement>('[data-testid="notification-open-error"] .cancel-review')!.click();
    fixture.detectChanges();
    expect(el.querySelector('[data-testid="notification-open-error"]')).toBeNull();
    expect(error().textContent).toContain('暂时无法加载列表');
    expect(service.loadFirst).not.toHaveBeenCalled();
    error().querySelector('button')!.click();
    await vi.waitFor(() => expect(service.loadFirst).toHaveBeenCalledTimes(1));
    expect(service.getMessage).toHaveBeenCalledTimes(1);
    expect(service.markRead).not.toHaveBeenCalled();
  });

  it('keeps the unread-count retry separate and cancels the failed notification without reading it', async () => {
    const router = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
    service.items = [message()];
    service.unreadUnavailable = true;
    service.getMessage.mockImplementationOnce(async () => {
      service.errorMessage = '网络连接失败，请检查网络后重试。';
      service.retryTarget = { detailId: 'remote' };
      throw Error('offline');
    });
    queryParamMap.next(convertToParamMap({ messageId: 'remote' }));
    createFixture();
    await vi.waitFor(() => expect(page.failedNotification?.id).toBe('remote'));
    fixture.detectChanges();
    const element = fixture.nativeElement as HTMLElement;
    const count = element.querySelector<HTMLElement>('[role="alert"]:not([data-testid="notification-open-error"])')!;
    expect(count.textContent).toContain('未读数暂不可用');
    count.querySelector('button')!.click();
    await vi.waitFor(() => expect(service.loadFirst).toHaveBeenCalledOnce());
    expect(page.failedNotification?.id).toBe('remote');
    const cancel = element.querySelector<HTMLButtonElement>('[data-testid="notification-open-error"] .cancel-review')!;
    expect(cancel.textContent).toContain('取消');
    cancel.click();
    fixture.detectChanges();
    expect(element.querySelector('[data-testid="notification-open-error"]')).toBeNull();
    expect(service.dismissDetailRetry).toHaveBeenCalledExactlyOnceWith('remote');
    expect(router).toHaveBeenCalledWith([], expect.objectContaining({ queryParams: { messageId: null }, replaceUrl: true }));
    expect(service.getMessage).toHaveBeenCalledOnce();
    expect(service.markRead).not.toHaveBeenCalled();
  });

  it('loads detail and marks an unread message before displaying it as read', async () => {
    const item = message({ id: 'message-1', unread: true, readAt: null });
    service.items = [item];
    service.getMessage.mockResolvedValue(item);
    service.markRead.mockResolvedValue({ id: item.id, readAt: 1_777_000_000_000 });
    createFixture();

    await page.openMessage(item);

    expect(service.getMessage).toHaveBeenCalledWith(item.id);
    expect(service.markRead).toHaveBeenCalledWith(item.id);
    expect(service.getMessage.mock.invocationCallOrder[0]).toBeLessThan(
      service.markRead.mock.invocationCallOrder[0]
    );
    expect(page.detailItem).toMatchObject({
      id: item.id,
      unread: false,
      readAt: 1_777_000_000_000,
    });
  });

  it('defers an unread receipt returned in background until the same detail resumes once', async () => {
    const item = message({ unread: true, readAt: null });
    service.items = [item];
    let finish!: (item: MessageItem) => void;
    service.getMessage.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    service.markRead.mockResolvedValue({ id: item.id, readAt: 123 });
    createFixture();
    const opening = page.openMessage(item);
    active.next(false); finish(item); await opening;
    expect(service.markRead).not.toHaveBeenCalled();
    active.next(true);
    await vi.waitFor(() => expect(service.markRead).toHaveBeenCalledTimes(1));
    active.next(false); active.next(true);
    expect(service.markRead).toHaveBeenCalledTimes(1);
  });

  it.each(['close', 'leave', 'account'] as const)('retires a background deferred receipt on %s', async reason => {
    const item = message({ unread: true, readAt: null });
    service.items = [item];
    let finish!: (item: MessageItem) => void;
    service.getMessage.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    createFixture(); const opening = page.openMessage(item);
    active.next(false); finish(item); await opening;
    if (reason === 'close') page.closeDetail();
    if (reason === 'leave') page.ionViewWillLeave();
    if (reason === 'account') service.sessionEpoch++;
    active.next(true);
    await Promise.resolve(); await Promise.resolve();
    expect(service.markRead).not.toHaveBeenCalled();
  });

  it('only coordinates the newer detail when two unread details complete in background', async () => {
    const first = message({ id: 'first', unread: true, readAt: null });
    const second = message({ id: 'second', unread: true, readAt: null });
    service.items = [first, second];
    service.getMessage.mockResolvedValueOnce(first).mockResolvedValueOnce(second);
    service.markRead.mockResolvedValue({ id: second.id, readAt: 123 });
    createFixture(); active.next(false);
    await page.openMessage(first); await page.openMessage(second);
    expect(service.markRead).not.toHaveBeenCalled();
    active.next(true);
    await vi.waitFor(() => expect(service.markRead).toHaveBeenCalledExactlyOnceWith(second.id));
  });

  it('does not resend a still pending read on foreground transitions', async () => {
    const item = message({ unread: true, readAt: null });
    service.items = [item];
    let finish!: (value: { id: string; readAt: number }) => void;
    service.getMessage.mockResolvedValue(item);
    service.markRead.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    createFixture(); const opening = page.openMessage(item);
    await vi.waitFor(() => expect(service.markRead).toHaveBeenCalledTimes(1));
    active.next(false); active.next(true); active.next(false); active.next(true);
    expect(service.markRead).toHaveBeenCalledTimes(1);
    finish({ id: item.id, readAt: 123 }); await opening;
  });

  it('does not resend an unknown read after foreground transitions or detail retry', async () => {
    const item = message({ unread: true, readAt: null });
    service.items = [item];
    service.getMessage.mockResolvedValue(item);
    service.markRead.mockRejectedValue(new Error('unknown transport outcome'));
    createFixture(); await page.openMessage(item);
    active.next(false); active.next(true);
    await page.openMessage(item);
    expect(service.markRead).toHaveBeenCalledTimes(1);
    expect(page.detailItem?.unread).toBe(true);
    service.getMessage.mockResolvedValue({ ...item, unread: false, readAt: 123 });
    await page.openMessage(item);
    expect(page.detailItem?.unread).toBe(false);
    expect(page.detailError).toBe('');
    expect(service.markRead).toHaveBeenCalledTimes(1);
  });

  it('opens the pushed business message id without requiring it in the list', async () => {
    const item = message({ id: 'pushed-message', unread: false, readAt: 100 });
    service.getMessage.mockResolvedValue(item);
    queryParamMap.next(convertToParamMap({ messageId: item.id }));
    createFixture();

    await vi.waitFor(() => {
      expect(service.getMessage).toHaveBeenCalledWith(item.id);
      expect(page.detailItem).toEqual(item);
    });
    expect(service.markRead).not.toHaveBeenCalled();
  });

  it('renders blue, grey and dismissed dots without mutating detail-read eligibility', () => {
    const rows = ['blue', 'grey', 'off', 'server-read'].map(id => message({ id }));
    rows[3] = { ...rows[3], unread: false, readAt: 42 };
    service.items = rows;
    service.localMarks.set('grey', 'seen');
    service.localMarks.set('off', 'dismissed');
    Object.assign(service, { unreadTotal: 1, dotTotal: 2 });
    createFixture();
    const root = fixture.nativeElement as HTMLElement;
    const buttons = root.querySelectorAll('.message-open');
    expect(root.querySelectorAll('.unread-dot')).toHaveLength(2);
    expect(buttons[0].querySelector('.unread-dot.is-seen')).toBeNull();
    expect(buttons[1].querySelector('.unread-dot.is-seen')).not.toBeNull();
    expect(buttons[1].getAttribute('aria-label')).toContain('已浏览');
    expect(buttons[2].querySelector('.unread-dot')).toBeNull();
    expect(buttons[3].querySelector('.unread-dot')).toBeNull();
    service.localMarks.set('blue', 'seen');
    service.unreadTotal = 0;
    fixture.detectChanges();
    expect((root.querySelector('ion-button.header-action') as HTMLButtonElement).disabled).toBe(false);
    expect(root.querySelector('.message-summary strong')?.textContent).toContain('0 条未读');
    expect(rows.slice(0, 3).every(row => row.unread)).toBe(true);
    expect(service.markRead).not.toHaveBeenCalled();
  });

  it('observes only actual foreground intersections and retires pending rows on leave, epoch change and return', () => {
    service.items = [message({ id: 'first' }), message({ id: 'second' }), message({ id: 'third' })];
    createFixture();
    const root = fixture.nativeElement as HTMLElement;
    const rows = Array.from(root.querySelectorAll('.message-item'));
    const observers: Array<{ fire: (index: number, ratio: number) => void; disconnect: ReturnType<typeof vi.fn> }> = [];
    vi.useFakeTimers();
    try {
      vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
      if (document.elementFromPoint) vi.spyOn(document, 'elementFromPoint').mockImplementation(() => rows[0]);
      for (const row of rows) vi.spyOn(row, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 300, 80));
      vi.stubGlobal('IntersectionObserver', class {
        disconnect = vi.fn();
        observe = vi.fn();
        constructor(notify: (entries: Partial<IntersectionObserverEntry>[]) => void) {
          observers.push({ disconnect: this.disconnect, fire: (index, ratio) => notify([{
            target: rows[index], isIntersecting: ratio > 0, intersectionRatio: ratio,
          }]) });
        }
      });
      page.ionViewDidEnter();
      const first = observers[0];
      expect(service.markVisible).not.toHaveBeenCalled();
      first.fire(0, 1);
      first.fire(1, 0.9);
      first.fire(1, 0);
      first.fire(2, 0.1);
      vi.advanceTimersByTime(300);
      expect(service.markVisible).toHaveBeenCalledTimes(1);
      expect(service.markVisible).toHaveBeenCalledWith([service.items[0]], service.sessionEpoch);
      first.fire(0, 1);
      active.next(false);
      vi.advanceTimersByTime(350);
      expect(first.disconnect).toHaveBeenCalled();
      active.next(true);
      const second = observers.at(-1)!;
      second.fire(0, 1);
      page.ionViewWillLeave();
      vi.advanceTimersByTime(350);
      first.fire(0, 1);
      expect(second.disconnect).toHaveBeenCalled();
      page.ionViewWillEnter();
      page.ionViewDidEnter();
      const last = observers.at(-1)!;
      last.fire(0, 1);
      service.sessionEpoch++;
      vi.advanceTimersByTime(350);
      expect(service.markVisible).toHaveBeenCalledTimes(1);
      expect(service.markRead).not.toHaveBeenCalled();
      expect(service.markAllRead).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
      vi.useRealTimers();
    }
  });

  describe('retained list visibility', () => {
    let refreshed: Subject<void>;
    let row: Element;
    let hit: () => Element;
    let originalHit: PropertyDescriptor | undefined;
    let observers: { elements: Element[]; fire: () => void; disconnect: ReturnType<typeof vi.fn> }[];

    beforeEach(() => {
      refreshed = new Subject<void>();
      service.items = [message({ id: 'original' })];
      Object.assign(service, { inboxRefreshed$: refreshed });
      createFixture();
      vi.useFakeTimers();
      row = fixture.nativeElement.querySelector('.message-item');
      hit = () => row;
      originalHit = Object.getOwnPropertyDescriptor(document, 'elementFromPoint');
      Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: () => hit() });
      vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
      vi.spyOn(row, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 300, 80));
      observers = [];
      vi.stubGlobal('IntersectionObserver', class {
        elements: Element[] = [];
        disconnect = vi.fn();
        observe(el: Element) { this.elements.push(el); }
        constructor(notify: (entries: Partial<IntersectionObserverEntry>[]) => void) {
          observers.push({ elements: this.elements, disconnect: this.disconnect,
            fire: () => notify(this.elements.map(target => ({ target, isIntersecting: true, intersectionRatio: 1 }))) });
        }
      });
      page.ionViewDidEnter();
    });

    afterEach(() => {
      page.ionViewWillLeave();
      if (originalHit) Object.defineProperty(document, 'elementFromPoint', originalHit);
      else Reflect.deleteProperty(document, 'elementFromPoint');
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
      vi.useRealTimers();
    });

    it.each(['remove', 'hide'])('requires a fresh dwell after an overlay parent is cleared (%s)', async mode => {
      const overlay = document.createElement('div');
      const child = overlay.appendChild(document.createElement('span'));
      fixture.nativeElement.appendChild(overlay);
      hit = () => overlay.isConnected && !overlay.hidden ? child : row;
      observers[0].fire();
      vi.advanceTimersByTime(700);
      expect(service.markVisible).not.toHaveBeenCalled();
      if (mode === 'remove') overlay.remove();
      else overlay.hidden = true;
      await Promise.resolve();
      vi.advanceTimersByTime(299);
      expect(service.markVisible).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(service.markVisible).toHaveBeenCalledExactlyOnceWith([service.items[0]], service.sessionEpoch);
      expect(service.markRead).not.toHaveBeenCalled();
      expect(service.markAllRead).not.toHaveBeenCalled();
    });

    it('retires the obstruction listener on pause even when the cover disappears later', async () => {
      const cover = document.createElement('div');
      fixture.nativeElement.appendChild(cover);
      hit = () => cover.isConnected ? cover : row;
      observers[0].fire();
      vi.advanceTimersByTime(300);
      active.next(false);
      cover.remove();
      await Promise.resolve();
      vi.advanceTimersByTime(400);
      expect(service.markVisible).not.toHaveBeenCalled();
    });

    it('binds replacement rows only after the resumed list has rendered', () => {
      active.next(false);
      active.next(true);
      const old = observers.at(-1)!;
      old.fire();
      const replacement = message({ id: 'replacement' });
      service.items = [replacement];
      refreshed.next();
      expect(old.disconnect).toHaveBeenCalled();
      expect(observers.at(-1)).toBe(old);
      old.fire();
      fixture.detectChanges();
      TestBed.tick();
      const next = observers.at(-1)!;
      const rendered = fixture.nativeElement.querySelector('.message-item');
      expect(rendered).not.toBe(row);
      expect(next.elements).toHaveLength(1);
      expect(next.elements[0]).toBe(rendered);
      vi.spyOn(rendered, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 300, 80));
      hit = () => rendered;
      vi.advanceTimersByTime(350);
      expect(service.markVisible).not.toHaveBeenCalled();
      next.fire();
      vi.advanceTimersByTime(300);
      expect(service.markVisible).toHaveBeenCalledExactlyOnceWith([replacement], service.sessionEpoch);
    });
  });

  it('uses the local snapshot action for all dots', async () => {
    service.unreadTotal = 3;
    createFixture();

    await page.markAllRead();

    expect(service.markAllRead).toHaveBeenCalledOnce();
    expect(page.markingAllRead).toBe(false);
  });

  it('explains a notification with no invitation action through read confirmation without changing the list', async () => {
    const item = message({ type: 'share.invitation', title: '设备分享邀请', action: null,
      body: '你收到一条设备分享邀请。请核对设备和权限后选择接受或拒绝。' });
    service.items = [item];
    queryParamMap.next(convertToParamMap({ messageId: item.id }));
    service.getMessage.mockResolvedValue(item);
    let finish!: () => void;
    service.markRead.mockImplementation(() => new Promise(resolve => {
      finish = () => resolve({ id: item.id, readAt: 123 });
    }));
    createFixture();
    await vi.waitFor(() => expect(service.markRead).toHaveBeenCalledExactlyOnceWith(item.id));
    const root = fixture.nativeElement as HTMLElement;
    fixture.detectChanges();
    expect(root.querySelector('.message-detail-card p')?.textContent)
      .toBe('此邀请当前无法操作。可在“分享给我”查看共享状态。');
    expect(root.querySelector('[data-testid="message-invitation-action"]')).toBeNull();
    finish();
    await vi.waitFor(() => expect(page.detailLoading).toBe(false));
    fixture.detectChanges();
    expect(root.querySelector('.detail-status')?.textContent?.trim()).toBe('已读');
    expect(root.querySelector('.message-detail-card p')?.textContent).toContain('当前无法操作');
    expect(root.textContent).not.toContain('接受或拒绝');
    expect(page.detailItem?.body).toBe(item.body);
    expect(service.items[0].body).toContain('接受或拒绝');
    await page.openInvitation();
    expect(service.getMessage).toHaveBeenCalledOnce();
    expect(TestBed.inject(DeviceV2ShareInvitationService).prepareDirectedInvitation).not.toHaveBeenCalled();
  });

  it('does not infer a closed invitation from a list or a failed detail GET', async () => {
    const item = message({ type: 'share.invitation', title: '设备分享邀请', body: '小明邀请你查看温室。', action: null });
    service.items = [item];
    service.getMessage.mockRejectedValueOnce(new Error('offline'));
    createFixture();
    const root = fixture.nativeElement as HTMLElement;
    expect(root.querySelector('.message-preview')?.textContent).toBe(item.body);
    await page.openMessage(item);
    fixture.detectChanges();
    expect(root.querySelector('.message-detail-card p')?.textContent).toBe(item.body);
    expect(root.textContent).not.toContain('当前无法操作');
    expect(root.textContent).toContain('加载失败');
    expect(service.markRead).not.toHaveBeenCalled();
  });

  it('keeps inviter and device names when the invitation disappears during revalidation', async () => {
    const context = '「小明」邀请你查看「温室」。';
    const item = message({ type: 'share.invitation', title: '设备分享邀请', unread: false, readAt: 123,
      body: context + '请核对设备和权限后选择接受或拒绝。',
      action: { type: 'share_invitation', invitationId: 'A'.repeat(22) } });
    service.items = [item];
    service.getMessage.mockResolvedValueOnce(item).mockResolvedValueOnce({ ...item, action: null });
    createFixture();
    const root = fixture.nativeElement as HTMLElement;
    await page.openMessage(item);
    fixture.detectChanges();
    expect(root.querySelector('.message-detail-card p')?.textContent).toBe(item.body);
    expect(root.querySelector('[data-testid="message-invitation-action"]')).not.toBeNull();
    await page.openInvitation();
    fixture.detectChanges();
    expect(root.querySelector('.message-detail-card p')?.textContent).toContain(context);
    expect(root.textContent).toContain('当前无法操作');
    expect(root.textContent).not.toContain('接受或拒绝');
    expect(root.querySelector('[data-testid="message-invitation-action"]')).toBeNull();
    expect(TestBed.inject(DeviceV2ShareInvitationService).prepareDirectedInvitation).not.toHaveBeenCalled();
  });

  it('revalidates the authenticated message action and enters the sole confirmation flow without accepting', async () => {
    const invitationId = 'A'.repeat(22);
    const item = message({ type: 'share.invitation', unread: false, readAt: 100,
      action: { type: 'share_invitation', invitationId } });
    service.getMessage.mockResolvedValue(item);
    service.items = [item];
    createFixture(); await page.openMessage(item);
    const navigate = vi.spyOn(TestBed.inject(Router), 'navigateByUrl').mockResolvedValue(true);
    const flow = TestBed.inject(DeviceV2ShareInvitationService);
    expect(page.detailItem).toEqual(item);
    expect(page.detailLoading).toBe(false);
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('[data-testid="message-invitation-action"]')).not.toBeNull();
    await page.openInvitation();
    expect(service.getMessage).toHaveBeenCalledTimes(2);
    expect(flow.prepareDirectedInvitation).toHaveBeenCalledWith(invitationId);
    expect(flow.accept).not.toHaveBeenCalled();
    expect(navigate).toHaveBeenCalledWith('/share-invitation');
  });

  it('blocks an action revoked after detail display rather than deriving permission from notification text', async () => {
    const item = message({ action: { type: 'share_invitation', invitationId: 'A'.repeat(22) } });
    createFixture(() => { page.detailItem = item; });
    service.getMessage.mockResolvedValue({ ...item, action: null });
    await page.openInvitation();
    expect(TestBed.inject(DeviceV2ShareInvitationService).prepareDirectedInvitation).not.toHaveBeenCalled();
    expect(page.detailError).toContain('已不可操作');
  });

  it.each(['cancel', 'reject'])('releases the invitation for retry on router %s', async mode => {
    const item = message({ action: { type: 'share_invitation', invitationId: 'A'.repeat(22) }, unread: false });
    createFixture(() => { page.detailItem = item; });
    service.getMessage.mockResolvedValue(item);
    const abandon = vi.fn();
    vi.mocked(TestBed.inject(DeviceV2ShareInvitationService).prepareDirectedInvitation).mockReturnValueOnce(abandon);
    const navigate = vi.spyOn(TestBed.inject(Router), 'navigateByUrl').mockResolvedValue(true);
    if (mode === 'cancel') navigate.mockResolvedValueOnce(false);
    else navigate.mockRejectedValueOnce(new Error('navigation failed'));
    await page.openInvitation();
    expect(abandon).toHaveBeenCalledOnce();
    expect(page.detailError).toContain('未能打开');
    expect(page.openingInvitation).toBe(false);
    await page.openMessage(item);
    await page.openInvitation();
    expect(navigate).toHaveBeenCalledTimes(2);
    expect(TestBed.inject(DeviceV2ShareInvitationService).accept).not.toHaveBeenCalled();
  });

  it('does not substitute a different invitation when rechecking a message', async () => {
    const item = message({ action: { type: 'share_invitation', invitationId: 'A'.repeat(22) } });
    createFixture(() => { page.detailItem = item; });
    service.getMessage.mockResolvedValue(message({ ...item, action: {
      type: 'share_invitation', invitationId: 'B'.repeat(22),
    } }));
    const navigate = vi.spyOn(TestBed.inject(Router), 'navigateByUrl').mockResolvedValue(true);
    await page.openInvitation();
    expect(TestBed.inject(DeviceV2ShareInvitationService).prepareDirectedInvitation).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
    expect(page.detailError).toContain('已不可操作');
  });

  it('can check a second invite while the closed detail has an outstanding request', async () => {
    const first = message({ id: 'old', action: { type: 'share_invitation', invitationId: 'A'.repeat(22) } });
    const second = message({ id: 'new', action: { type: 'share_invitation', invitationId: 'B'.repeat(22) } });
    createFixture(() => { page.detailItem = first; });
    let finishFirst!: (item: MessageItem) => void;
    let finishSecond!: (item: MessageItem) => void;
    service.getMessage.mockReturnValueOnce(new Promise(done => { finishFirst = done; }))
      .mockReturnValueOnce(new Promise(done => { finishSecond = done; }));
    const navigate = vi.spyOn(TestBed.inject(Router), 'navigateByUrl').mockResolvedValue(true);
    const old = page.openInvitation();
    page.closeDetail();
    page.detailItem = second;
    const current = page.openInvitation();
    expect(service.getMessage).toHaveBeenCalledTimes(2);
    finishFirst(first);
    await old;
    expect(page.openingInvitation).toBe(true);
    finishSecond(second);
    await current;
    expect(TestBed.inject(DeviceV2ShareInvitationService).prepareDirectedInvitation).toHaveBeenCalledExactlyOnceWith('B'.repeat(22));
    expect(navigate).toHaveBeenCalledTimes(1);
  });

  it('ignores duplicate clicks and a late action response after account change', async () => {
    const item = message({ action: { type: 'share_invitation', invitationId: 'A'.repeat(22) } });
    createFixture(() => { page.detailItem = item; });
    let resolve!: (value: MessageItem) => void;
    service.getMessage.mockReturnValue(new Promise(done => { resolve = done; }));
    const first = page.openInvitation(); await page.openInvitation();
    expect(service.getMessage).toHaveBeenCalledTimes(1);
    service.sessionEpoch++;
    resolve(item); await first;
    expect(TestBed.inject(DeviceV2ShareInvitationService).prepareDirectedInvitation).not.toHaveBeenCalled();
    expect(page.detailItem).toBeNull();
  });

  it('does not reopen a destroyed page from a late authenticated detail response', async () => {
    let resolve!: (value: MessageItem) => void;
    service.getMessage.mockReturnValue(new Promise(done => { resolve = done; }));
    createFixture(); const pending = page.openMessageById('later');
    fixture.destroy(); resolve(message({ id: 'later' })); await pending;
    expect(page.detailItem).toBeNull(); expect(service.markRead).not.toHaveBeenCalled();
  });

  describe('message expiry', () => {
    beforeEach(async () => {
      createFixture();
      await fixture.whenStable();
      vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    });
    afterEach(() => vi.useRealTimers());

    it('waits for the current detail GET, checks once without marking and keeps a server-visible item', async () => {
      const item = message({ expiresAt: Date.now() + 100, unread: false });
      service.items = [item];
      let finish!: (value: MessageItem) => void;
      service.getMessage.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
      const detail = page.openMessage(item);
      await vi.advanceTimersByTimeAsync(1100);
      expect(service.recheckExpiration).not.toHaveBeenCalled();
      finish(item);
      await detail;
      await vi.advanceTimersByTimeAsync(5000);
      expect(service.recheckExpiration).toHaveBeenCalledExactlyOnceWith(item);
      expect(page.detailItem).toBe(item);
      expect(service.markRead).not.toHaveBeenCalled();
      expect(service.deleteMessage).not.toHaveBeenCalled();
    });

    it('labels unconfirmed content, pauses invitation actions and retries without reading an unread message', async () => {
      page.detailItem = message({ expiresAt: Date.now(), unread: true, type: 'share.invitation',
        action: { type: 'share_invitation', invitationId: 'A'.repeat(22) } });
      service.recheckExpiration.mockResolvedValueOnce(null).mockResolvedValueOnce(false);
      await vi.advanceTimersByTimeAsync(1000);
      fixture.detectChanges();
      const status = fixture.nativeElement.querySelector('[data-testid="message-expiry-unconfirmed"]');
      expect(status.textContent).toContain('上次加载');
      expect(fixture.nativeElement.querySelector('[data-testid="message-invitation-action"]')).toBeNull();
      await page.openInvitation();
      status.querySelector('button').click();
      await vi.advanceTimersByTimeAsync(0);
      fixture.detectChanges();
      expect(service.recheckExpiration).toHaveBeenCalledTimes(2);
      expect(page.detailItem?.unread).toBe(true);
      expect(page.expiryUnconfirmed()).toBe(false);
      expect(service.getMessage).not.toHaveBeenCalled();
      expect(service.markRead).not.toHaveBeenCalled();
    });

    it('closes a server-confirmed missing detail outside the list only after the grace period', async () => {
      const item = message({ expiresAt: Date.now() + 100 });
      page.detailItem = item;
      service.recheckExpiration.mockResolvedValue(true);
      await vi.advanceTimersByTimeAsync(1099);
      expect(service.recheckExpiration).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(page.detailItem).toBeNull();
      expect(page.actionError).toContain('已不可用');
      expect(service.markRead).not.toHaveBeenCalled();
      expect(service.deleteMessage).not.toHaveBeenCalled();
    });

    it('does not close a newer retained link when an old expiry check settles', async () => {
      const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
      const next = message({ id: 'new-message', unread: false });
      let finish!: (missing: boolean) => void;
      service.recheckExpiration.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
      page.detailItem = message({ expiresAt: Date.now() });
      await vi.advanceTimersByTimeAsync(1000);
      page.ionViewWillLeave();
      service.getMessage.mockResolvedValueOnce(next);
      queryParamMap.next(convertToParamMap({ messageId: next.id }));
      await vi.advanceTimersByTimeAsync(0);
      page.ionViewWillEnter();
      await vi.advanceTimersByTimeAsync(0);
      finish(true);
      await Promise.resolve();
      expect(page.detailItem).toBe(next);
      expect(service.recheckExpiration).toHaveBeenCalledOnce();
      expect(navigate).not.toHaveBeenCalled();
    });

    it('suspends long deadlines in background and drops work after a session change or destruction', async () => {
      const deadline = Date.now() + 0x80000000;
      page.detailItem = message({ expiresAt: deadline });
      await vi.advanceTimersByTimeAsync(5);
      expect(service.recheckExpiration).not.toHaveBeenCalled();
      active.next(false);
      vi.setSystemTime(deadline);
      await vi.advanceTimersByTimeAsync(2000);
      expect(service.recheckExpiration).not.toHaveBeenCalled();
      active.next(true);
      await vi.advanceTimersByTimeAsync(1);
      expect(service.recheckExpiration).toHaveBeenCalledOnce();
      page.detailItem = message({ expiresAt: Date.now() });
      service.sessionEpoch++;
      fixture.detectChanges();
      await vi.advanceTimersByTimeAsync(1000);
      expect(page.detailItem).toBeNull();
      page.detailItem = message({ expiresAt: Date.now() });
      fixture.destroy();
      active.next(false);
      active.next(true);
      await vi.advanceTimersByTimeAsync(1000);
      expect(service.recheckExpiration).toHaveBeenCalledOnce();
    });

    it('requires another explicit confirmation when the invitation GET crosses its deadline', async () => {
      const item = message({ expiresAt: Date.now() + 100, unread: false,
        action: { type: 'share_invitation', invitationId: 'A'.repeat(22) } });
      const navigate = vi.spyOn(TestBed.inject(Router), 'navigateByUrl').mockResolvedValue(true);
      page.detailItem = item;
      let finish!: (value: MessageItem) => void;
      service.getMessage.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
      const pending = page.openInvitation();
      await vi.advanceTimersByTimeAsync(1100);
      expect(service.recheckExpiration).not.toHaveBeenCalled();
      finish(item);
      await pending;
      expect(page.detailError).toContain('重试');
      expect(TestBed.inject(DeviceV2ShareInvitationService).prepareDirectedInvitation).not.toHaveBeenCalled();
      expect(navigate).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(service.recheckExpiration).toHaveBeenCalledExactlyOnceWith(item);
    });
  });

  it('fetches the next page without an Ionic event when all currently loaded rows expired', async () => {
    createFixture();
    service.hasMore = true;
    service.loadMore.mockImplementationOnce(async () => {
      service.items = [message({ id: 'earlier' })];
      service.hasMore = false;
    });
    await page.loadMoreMessages();
    expect(page.messages[0].id).toBe('earlier');
    await page.loadMoreMessages();
    expect(service.loadMore).toHaveBeenCalledOnce();
  });

  it.each([false, true])('disables the inbox retry while the next page is loading (empty=%s)', empty => {
    service.items = empty ? [] : [message()];
    service.hasMore = true;
    service.loadingMore = true;
    if (empty) service.errorMessage = '网络连接失败';
    else Object.assign(service, { unreadUnavailable: true });
    createFixture();
    if (!empty) {
      expect(fixture.nativeElement.querySelector('.message-summary')).toBeNull();
      expect(fixture.nativeElement.querySelector('main').textContent).not.toContain('正在加载更多消息');
      expect(fixture.nativeElement.querySelector('ion-infinite-scroll').textContent).toContain('正在加载更多消息');
    }
    const button: HTMLButtonElement = fixture.nativeElement.querySelector('[role="alert"] button');
    expect(button.disabled).toBe(true);
    button.click();
    expect(service.loadFirst).not.toHaveBeenCalled();
    service.loadingMore = false;
    fixture.detectChanges();
    expect(button.disabled).toBe(false);
  });

  it('completes refresh and disables infinite scroll at the final cursor', async () => {
    createFixture();
    const refreshTarget = {
      complete: vi.fn().mockResolvedValue(undefined),
    };
    await page.refreshMessages({ target: refreshTarget } as unknown as RefresherCustomEvent);
    expect(service.refresh).toHaveBeenCalledOnce();
    expect(refreshTarget.complete).toHaveBeenCalledOnce();

    service.hasMore = true;
    service.loadMore.mockImplementation(async () => {
      service.hasMore = false;
    });
    const infiniteTarget = {
      complete: vi.fn().mockResolvedValue(undefined),
      disabled: false,
    };
    await page.loadMoreMessages({
      target: infiniteTarget,
    } as unknown as InfiniteScrollCustomEvent);

    expect(service.loadMore).toHaveBeenCalledOnce();
    expect(infiniteTarget.complete).toHaveBeenCalledOnce();
    expect(infiniteTarget.disabled).toBe(true);
  });

  it('disables other alarm delete actions while only the pending row shows progress', async () => {
    const alarm = message({ type: 'device.alarm', category: 'device_alarm', title: '设备报警' });
    const first = { ...alarm, id: 'a' };
    const second = { ...alarm, id: 'b' };
    service.items = [first, second];
    let finish!: () => void;
    service.deleteMessage.mockReturnValueOnce(new Promise(resolve => {
      finish = () => resolve({ id: first.id, deletedAt: 1234 });
    }));
    createFixture();

    const write = page.deleteMessage(first);
    fixture.detectChanges();
    const element = fixture.nativeElement as HTMLElement;
    const actions = element.querySelectorAll<HTMLButtonElement>('.delete-action');
    expect(actions[0].disabled).toBe(true);
    expect(actions[0].querySelector('ion-spinner')).not.toBeNull();
    expect(actions[1].disabled).toBe(true);
    expect(actions[1].querySelector('ion-spinner')).toBeNull();
    actions[1].click();
    expect(element.querySelectorAll<HTMLButtonElement>('.message-open')[1].disabled).toBe(false);

    page.detailItem = second;
    fixture.detectChanges();
    const header = element.querySelector<HTMLElement & { disabled: boolean }>('ion-button[aria-label="删除当前消息"]')!;
    expect(header.disabled).toBe(true);
    expect(header.querySelector('ion-spinner')).toBeNull();
    finish();
    await write;
    fixture.detectChanges();
    expect(header.disabled).toBe(false);
    expect(page.detailItem).toBe(second);
    expect(service.deleteMessage).toHaveBeenCalledExactlyOnceWith(first.id);
  });

  it('removes a stale 404 detail without retrying delete', async () => {
    const item = message({ id: 'missing-message' });
    service.items = [item];
    service.deleteMessage.mockImplementation(async () => {
      service.items = [];
      return null;
    });
    createFixture(() => {
      page.detailItem = item;
    });

    await page.deleteMessage(item);

    expect(service.deleteMessage).toHaveBeenCalledOnce();
    expect(page.detailItem).toBeNull();
    expect(page.actionError).toContain('已不可用');
    fixture.detectChanges();
    expect(fixture.nativeElement.textContent.match(/该消息已不可用/g)).toHaveLength(1);
    expect(fixture.nativeElement.querySelector('[data-testid="message-empty"]')).not.toBeNull();
    expect(fixture.nativeElement.querySelector('[data-testid="message-error"]')).toBeNull();
    service.errorMessage = '网络连接失败';
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('[data-testid="message-error"] button')).not.toBeNull();
    expect(fixture.nativeElement.textContent).toContain('网络连接失败');
    expect(fixture.nativeElement.textContent.match(/该消息已不可用/g)).toHaveLength(1);
  });

  it('shows a failed list action once with retry, preserving independent notices', async () => {
    const item = message();
    service.items = [item];
    service.errorMessage = '网络连接失败';
    service.deleteMessage.mockRejectedValue(new Error('network failure'));
    createFixture();
    await page.deleteMessage(item);
    fixture.detectChanges();
    const element = fixture.nativeElement as HTMLElement;
    expect(element.textContent?.match(/网络连接失败/g)).toHaveLength(1);
    expect(element.querySelector('[role="alert"] button')).not.toBeNull();
    page.actionError = '该消息已不可用，列表已更新';
    fixture.detectChanges();
    expect(element.textContent).toContain(page.actionError);
    expect(element.textContent).toContain(service.errorMessage);
  });

  it.each(['markAll', 'delete'] as const)(
    'keeps the current account’s %s busy when the previous account finishes late', async kind => {
      const item = message();
      service.items = [item];
      service.unreadTotal = 1;
      const write = kind === 'markAll' ? service.markAllRead : service.deleteMessage;
      const act = () => kind === 'markAll' ? page.markAllRead() : page.deleteMessage(service.items[0]);
      const busy = () => kind === 'markAll' ? page.markingAllRead : page.isDeleting(service.items[0]);
      let previous!: () => void, current!: () => void;
      write.mockReturnValueOnce(new Promise<void>(resolve => { previous = resolve; }))
        .mockReturnValueOnce(new Promise<void>(resolve => { current = resolve; }));
      createFixture();
      const first = act();
      expect(busy()).toBe(true);
      page.actionError = '上一账号的提示';
      service.sessionEpoch++;
      service.items = [{ ...item }];
      fixture.detectChanges();
      expect(busy()).toBe(false);
      expect(page.actionError).toBe('');
      const second = act();
      previous();
      await first;
      expect(busy()).toBe(true);
      await act();
      expect(write).toHaveBeenCalledTimes(2);
      current();
      await second;
      expect(busy()).toBe(false);
    },
  );

  it('shows a delete failure inside an open detail', async () => {
    const item = message({ id: 'detail-message' });
    service.items = [item];
    service.errorMessage = '消息服务暂时不可用，请稍后重试。';
    service.deleteMessage.mockRejectedValue(new Error('network failure'));
    createFixture(() => {
      page.detailItem = item;
    });

    await page.deleteMessage(item);

    expect(page.detailItem).toBe(item);
    expect(page.detailError).toBe(service.errorMessage);

    fixture.destroy();
    createFixture(() => {
      page.detailItem = item;
      page.detailError = service.errorMessage || '';
    });
    expect(fixture.nativeElement.textContent).toContain(service.errorMessage);
  });
});

@Component({
  imports: [IonApp, IonRouterOutlet],
  template: '<ion-app><ion-router-outlet [animated]="false" /></ion-app>',
})
class InboxHost {}

@Component({ template: '<p>Home</p>' })
class HomeStub {}

describe('MessagePage in the Ionic navigation stack', () => {
  async function start() {
    const service = createMessageService();
    service.items = [message({ unread: false })];
    service.getMessage.mockResolvedValue(service.items[0]);
    await TestBed.configureTestingModule({
      imports: [InboxHost],
      providers: [
        provideIonicAngular({ animated: false }),
        provideRouter([
          { path: 'home/device', component: HomeStub },
          { path: 'home/profile', component: HomeStub },
          { path: 'message', component: MessagePage },
        ]),
        { provide: RouteReuseStrategy, useClass: IonicRouteStrategy },
        { provide: MessageService, useValue: service },
        { provide: AppVisibilityService, useValue: { active: new BehaviorSubject(true) } },
        { provide: DeviceV2ShareInvitationService, useValue: {} },
      ],
    }).compileComponents();
    const fixture = TestBed.createComponent(InboxHost);
    fixture.autoDetectChanges();
    const outlet = fixture.debugElement.query(By.directive(IonRouterOutlet)).componentInstance as IonRouterOutlet;
    const router = TestBed.inject(Router);
    const push = async (url: string) => {
      const changed = firstValueFrom(outlet.stackDidChange.pipe(timeout(3000)));
      await router.navigateByUrl(url);
      await changed;
      await fixture.whenStable();
    };
    const button = (selector: string) =>
      (fixture.nativeElement as HTMLElement).querySelector<HTMLElement>('app-message ' + selector)!;
    return { fixture, outlet, router, service, push, button };
  }

  it.each(['/home/device', '/home/profile'])('pops to %s after tapping the three category filters', async origin => {
    const { fixture, outlet, router, service, push, button } = await start();
    await push(origin);
    await push('/message');
    expect(outlet.canGoBack()).toBe(true);
    for (const n of [2, 3, 1]) {
      button(`.message-filters button:nth-child(${n})`).click();
      await fixture.whenStable();
    }
    expect(service.loadFirst.mock.calls.map(([options]) => options.category)).toEqual([
      'device_sharing', 'device_alarm', undefined,
    ]);
    button('ion-back-button').click();
    await vi.waitFor(() => expect(router.url).toBe(origin));
    expect(outlet.canGoBack()).toBe(false);
  });

  it.each(['hardware', 'toolbar'])('closes the detail, then leaves a cold inbox by %s without a history loop', async source => {
    const { fixture, outlet, router, push, button } = await start();
    await push('/message?messageId=message-1');
    expect(outlet.canGoBack()).toBe(false);
    expect(button('.message-detail-card')).toBeTruthy();
    const back = () => {
      if (source === 'toolbar') return button('ion-buttons[slot="start"] > *').click();
      const handlers: { priority: number; run: (next: () => void) => void }[] = [];
      TestBed.inject(Platform).backButton.next({
        register: (priority, run) => handlers.push({ priority, run }),
      });
      handlers.sort((a, b) => a.priority - b.priority);
      const next = () => handlers.pop()?.run(next);
      next();
    };
    back();
    await vi.waitFor(() => expect(router.url).toBe('/message'));
    await fixture.whenStable();
    expect(button('.message-filters')).toBeTruthy();
    const replace = vi.spyOn(TestBed.inject(Location), 'replaceState');
    back();
    await vi.waitFor(() => expect(router.url).toBe('/home/device'));
    expect(replace.mock.calls.some(([url]) => url === '/home/device')).toBe(true);
    expect(outlet.canGoBack()).toBe(false);
    expect(router.url).toBe('/home/device');
  });
});

describe('TabProfileComponent message badge', () => {
  it('initializes messages and hides zero while capping large unread counts', async () => {
    const messageService = {
      unreadTotal: 0,
      init: vi.fn().mockResolvedValue(undefined),
    };
    const profile = new TabProfileComponent(
      { authDataChanged: EMPTY } as never,
      {} as never,
      {} as never,
      { instant: (key: string) => key } as never,
      {} as never,
      messageService as never,
      {} as never,
      {} as never,
      { url: '/', events: EMPTY } as never,
      { active: new BehaviorSubject(true) } as never,
    );

    profile.ngOnInit();
    await Promise.resolve();
    expect(messageService.init).toHaveBeenCalledOnce();
    expect(profile.showUnreadMessageBadge).toBe(false);

    messageService.unreadTotal = 7;
    expect(profile.showUnreadMessageBadge).toBe(true);
    expect(profile.unreadMessageBadge).toBe('7');

    messageService.unreadTotal = 100;
    expect(profile.unreadMessageBadge).toBe('99+');
    profile.ngOnDestroy();
  });
});

function message(overrides: Partial<MessageItem> = {}): MessageItem {
  return {
    id: 'message-1',
    type: 'share.accepted',
    category: 'device_sharing',
    title: '设备共享已接受',
    body: '你的设备共享邀请已被接受。',
    createdAt: Date.UTC(2026, 7, 28, 12),
    visibleAt: Date.UTC(2026, 7, 28, 12),
    expiresAt: null,
    readAt: null,
    unread: true,
    ...overrides,
  };
}

function createMessageService() {
  return {
    sessionEpoch: 1,
    items: [] as MessageItem[],
    summary: { total: 0, categories: {}, beforeCursor: null },
    unreadTotal: 0,
    hasUnreadSummary: true,
    unreadUnavailable: false,
    hasMore: false,
    hasLoaded: true,
    loading: false,
    loadingMore: false,
    initialListError: null as string | null,
    errorMessage: null as string | null,
    retryTarget: undefined as MessageService['retryTarget'],
    dismissDetailRetry: vi.fn(),
    init: vi.fn().mockResolvedValue(undefined),
    loadFirst: vi.fn().mockResolvedValue(undefined),
    loadMore: vi.fn().mockResolvedValue(undefined),
    refresh: vi.fn().mockResolvedValue(undefined),
    getMessage: vi.fn().mockResolvedValue(null),
    inboxRefreshed$: EMPTY,
    recheckExpiration: vi.fn().mockResolvedValue(false),
    markRead: vi.fn().mockResolvedValue(null),
    localMarks: new Map<string, 'seen' | 'dismissed'>(),
    markVisible: vi.fn(),
    markAllRead: vi.fn().mockResolvedValue(null),
    deleteMessage: vi.fn().mockResolvedValue(null),
  };
}
