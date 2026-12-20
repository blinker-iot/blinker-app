import 'zone.js';
import { Capacitor } from '@capacitor/core';
import { AndroidSettings, NativeSettings } from 'capacitor-native-settings';

import { provideZoneChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import {
  ActivatedRoute,
  convertToParamMap,
  type ParamMap,
  provideRouter,
  Router,
} from '@angular/router';
import { provideIonicAngular } from '@ionic/angular/standalone';
import {
  InfiniteScrollCustomEvent,
  RefresherCustomEvent,
} from '@ionic/angular';
import { BehaviorSubject, EMPTY } from 'rxjs';

import { MessageItem } from './message.model';
import { MessagePage } from './message.page';
import { MessageService } from './message.service';
import { AppVisibilityService } from 'src/app/core/services/app-visibility.service';
import { NtfyService } from 'src/app/core/services/ntfy.service';
import { DeviceV2ShareInvitationService } from 'src/app/core/services/device-v2-share-invitation.service';
import { TabProfileComponent } from '../../home/components/tab-profile/tab-profile';

vi.mock('capacitor-native-settings', () => ({
  AndroidSettings: { AppNotification: 'app_notification' },
  NativeSettings: { openAndroid: vi.fn() },
}));

describe('MessagePage', () => {
  let fixture: ComponentFixture<MessagePage>;
  let page: MessagePage;
  let service: ReturnType<typeof createMessageService>;
  let queryParamMap: BehaviorSubject<ParamMap>;
  let prepareRecovery: ReturnType<typeof vi.fn>;
  let active: BehaviorSubject<boolean>;

  beforeEach(async () => {
    service = createMessageService();
    prepareRecovery = vi.fn();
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
        { provide: NtfyService, useValue: { prepareNotificationRecovery: prepareRecovery } },
        { provide: DeviceV2ShareInvitationService, useValue: { stageDirected: vi.fn().mockReturnValue(true), accept: vi.fn() } },
      ],
    }).compileComponents();

  });

  function createFixture(beforeDetect?: () => void): void {
    fixture = TestBed.createComponent(MessagePage);
    page = fixture.componentInstance;
    beforeDetect?.();
    fixture.detectChanges();
  }

  it('keeps list navigation available while native notifications await confirmation', () => {
    service.notificationPending = true;
    createFixture();
    expect(fixture.nativeElement.querySelector('[role="status"]').textContent).toContain('通知订阅状态待确认');
    expect(fixture.nativeElement.querySelector('ion-back-button')).not.toBeNull();
    expect(fixture.nativeElement.querySelector('[data-testid="message-loading"]')).toBeNull();
    service.notificationPending = false;
    fixture.detectChanges();
    expect(fixture.nativeElement.textContent).not.toContain('通知订阅状态待确认');
  });

  it('explains disabled system alerts without offering to replace a working subscription', () => {
    service.notificationPermissionRequired = true;
    service.items = [message()];
    createFixture();
    const banner = fixture.nativeElement.querySelector('.status-banner') as HTMLElement;
    expect(banner?.textContent).toContain('系统设置');
    expect(banner?.textContent).toContain('站内消息');
    expect(banner.querySelector('button')).toBeNull();
    expect(fixture.nativeElement.textContent).toContain(service.items[0].title);
    expect(prepareRecovery).not.toHaveBeenCalled();
    service.notificationPermissionRequired = false;
    fixture.detectChanges();
    expect(fixture.nativeElement.textContent).not.toContain('系统设置');
  });

  it('only opens Android settings on request and keeps the inbox available if settings cannot open', async () => {
    const platform = vi.spyOn(Capacitor, 'getPlatform').mockReturnValue('android');
    const open = vi.mocked(NativeSettings.openAndroid).mockRejectedValueOnce(new Error('unavailable'));
    try {
      service.notificationPermissionRequired = true;
      service.items = [message()];
      createFixture();
      const banner = fixture.nativeElement.querySelector('.status-banner') as HTMLElement;
      expect(banner.textContent).toContain('消息提醒（默认）');
      expect(open).not.toHaveBeenCalled();
      const button = banner.querySelector('button')!;
      button.click(); button.click();
      await vi.waitFor(() => expect(page.notificationSettingsFailed).toBe(true));
      fixture.detectChanges();
      expect(open).toHaveBeenCalledTimes(1);
      expect(open).toHaveBeenCalledWith({ option: AndroidSettings.AppNotification });
      expect(banner.textContent).toContain('应用管理');
      expect(fixture.nativeElement.textContent).toContain(service.items[0].title);
      expect(prepareRecovery).not.toHaveBeenCalled();
      service.notificationPermissionRequired = false;
      await page.openNotificationSettings();
      expect(open).toHaveBeenCalledTimes(1);
    } finally {
      platform.mockRestore();
      open.mockReset();
    }
  });

  it('offers an account review before a single explicit notification request', async () => {
    service.notificationPending = true;
    const confirm = vi.fn().mockResolvedValue('正在等待连接。');
    prepareRecovery.mockResolvedValue({label: '账号尾号 1234 · 中国区', confirm});
    createFixture();
    const banner = fixture.nativeElement.querySelector('.status-banner') as HTMLElement;
    expect(prepareRecovery).not.toHaveBeenCalled();
    banner.querySelector('button')!.click();
    await Promise.resolve();
    fixture.detectChanges();
    expect(banner.textContent).toContain('账号尾号 1234');
    expect(confirm).not.toHaveBeenCalled();
    banner.querySelector<HTMLButtonElement>('.cancel-review')!.click();
    fixture.detectChanges();
    expect(banner.textContent).not.toContain('账号尾号');
    await page.reviewNotifications();
    fixture.detectChanges();
    const button = banner.querySelector<HTMLButtonElement>('.notification-review button:last-child')!;
    expect(button.textContent?.trim()).toBe('确认启用');
    button.click();
    button.click();
    expect(confirm).toHaveBeenCalledOnce();
    await Promise.resolve();
    fixture.detectChanges();
    expect(banner.textContent).toContain('正在等待连接');
  });

  it('explains renewal of the current subscription without offering a replacement or revocation', async () => {
    service.notificationPending = true;
    const confirm = vi.fn().mockResolvedValue('正在等待连接。');
    prepareRecovery.mockResolvedValue({label: '账号尾号 1234 · 中国区', renewOnly: true, confirm});
    createFixture();
    await page.reviewNotifications();
    fixture.detectChanges();
    const banner = fixture.nativeElement.querySelector('.status-banner') as HTMLElement;
    expect(banner.textContent).toContain('当前订阅');
    expect(banner.textContent).not.toContain('替换');
    expect(banner.textContent).not.toContain('撤销');
    const button = banner.querySelector<HTMLButtonElement>('.notification-review button:last-child')!;
    expect(button.textContent?.trim()).toBe('确认续订');
    expect(confirm).not.toHaveBeenCalled();
    button.click(); button.click();
    expect(confirm).toHaveBeenCalledOnce();
    await Promise.resolve();
  });

  it('reviews old subscription removal separately and waits for a fresh enable request', async () => {
    service.notificationPending = true;
    const label = '账号尾号 1234 · 中国区';
    const revoke = vi.fn().mockResolvedValue('已撤销旧通知订阅。');
    const enable = vi.fn();
    prepareRecovery.mockResolvedValue({label, cleanupOnly: true, confirm: revoke});
    createFixture();
    const banner = fixture.nativeElement.querySelector('.status-banner') as HTMLElement;
    const confirmButton = () => banner.querySelector<HTMLButtonElement>('.notification-review button:last-child')!;
    await page.reviewNotifications();
    fixture.detectChanges();
    expect(banner.textContent).toContain(label);
    expect(banner.textContent).toContain('仅撤销此账号的旧通知订阅');
    expect(banner.textContent).toContain('不会删除站内消息');
    expect(banner.textContent).toContain('请再点“启用通知”');
    expect(confirmButton().textContent?.trim()).toBe('确认撤销旧订阅');
    banner.querySelector<HTMLButtonElement>('.cancel-review')!.click();
    fixture.detectChanges();
    expect(banner.querySelector('.notification-review')).toBeNull();
    expect(revoke).not.toHaveBeenCalled();

    await page.reviewNotifications();
    fixture.detectChanges();
    prepareRecovery.mockResolvedValue({label, cleanupOnly: false, confirm: enable});
    confirmButton().click();
    await Promise.resolve();
    fixture.detectChanges();
    expect(revoke).toHaveBeenCalledOnce();
    expect(prepareRecovery).toHaveBeenCalledTimes(2);
    expect(banner.textContent).toContain('已撤销旧通知订阅');
    const retry = banner.querySelector('button')!;
    expect(retry.textContent?.trim()).toBe('启用通知');
    retry.click();
    await Promise.resolve();
    fixture.detectChanges();
    expect(confirmButton().textContent?.trim()).toBe('确认启用');
    expect(banner.textContent).toContain('不会导入历史通知');
    expect(banner.textContent).not.toContain('撤销');
    expect(enable).not.toHaveBeenCalled();
  });

  it('retires confirmation on session change and cancels in-flight work when leaving', async () => {
    service.notificationPending = true;
    const confirm = vi.fn().mockResolvedValue('正在等待连接。');
    const review = {label: '账号尾号 1234', confirm};
    prepareRecovery.mockResolvedValue(review);
    createFixture();
    await page.reviewNotifications();
    service.sessionEpoch++;
    await page.reviewNotifications(review);
    expect(confirm).not.toHaveBeenCalled();
    expect(page.notificationRecovery).toBeUndefined();
    await page.reviewNotifications();
    const action = page.reviewNotifications(review);
    page.ionViewWillLeave();
    expect(confirm.mock.calls[0][0].aborted).toBe(true);
    await action;
    expect(page.notificationRecovery).toBeUndefined();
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

  it('uses service-side snapshot semantics for mark all read', async () => {
    service.unreadTotal = 3;
    createFixture();

    await page.markAllRead();

    expect(service.markAllRead).toHaveBeenCalledOnce();
    expect(page.markingAllRead).toBe(false);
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
    expect(flow.stageDirected).toHaveBeenCalledWith(invitationId);
    expect(flow.accept).not.toHaveBeenCalled();
    expect(navigate).toHaveBeenCalledWith('/share-invitation');
  });

  it('blocks an action revoked after detail display rather than deriving permission from notification text', async () => {
    const item = message({ action: { type: 'share_invitation', invitationId: 'A'.repeat(22) } });
    createFixture(() => { page.detailItem = item; });
    service.getMessage.mockResolvedValue({ ...item, action: null });
    await page.openInvitation();
    expect(TestBed.inject(DeviceV2ShareInvitationService).stageDirected).not.toHaveBeenCalled();
    expect(page.detailError).toContain('已不可操作');
  });

  it('keeps the invitation retryable when the router cancels without throwing', async () => {
    const item = message({ action: { type: 'share_invitation', invitationId: 'A'.repeat(22) }, unread: false });
    createFixture(() => { page.detailItem = item; });
    service.getMessage.mockResolvedValue(item);
    const navigate = vi.spyOn(TestBed.inject(Router), 'navigateByUrl').mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    await page.openInvitation();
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
    expect(TestBed.inject(DeviceV2ShareInvitationService).stageDirected).not.toHaveBeenCalled();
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
    expect(TestBed.inject(DeviceV2ShareInvitationService).stageDirected).toHaveBeenCalledExactlyOnceWith('B'.repeat(22));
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
    expect(TestBed.inject(DeviceV2ShareInvitationService).stageDirected).not.toHaveBeenCalled();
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
      expect(TestBed.inject(DeviceV2ShareInvitationService).stageDirected).not.toHaveBeenCalled();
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
  });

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
    unreadUnavailable: false,
    hasMore: false,
    hasLoaded: true,
    notificationPending: false,
    notificationPermissionRequired: false,
    loading: false,
    loadingMore: false,
    initialListError: null as string | null,
    errorMessage: null as string | null,
    retryTarget: undefined as { detailId: string } | undefined,
    dismissDetailRetry: vi.fn(),
    init: vi.fn().mockResolvedValue(undefined),
    loadFirst: vi.fn().mockResolvedValue(undefined),
    loadMore: vi.fn().mockResolvedValue(undefined),
    refresh: vi.fn().mockResolvedValue(undefined),
    getMessage: vi.fn().mockResolvedValue(null),
    recheckExpiration: vi.fn().mockResolvedValue(false),
    markRead: vi.fn().mockResolvedValue(null),
    markAllRead: vi.fn().mockResolvedValue(null),
    deleteMessage: vi.fn().mockResolvedValue(null),
  };
}
