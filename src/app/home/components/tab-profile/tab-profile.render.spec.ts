import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { NavController, provideIonicAngular } from '@ionic/angular/standalone';
import { TranslateService, provideTranslateService } from '@ngx-translate/core';
import { BehaviorSubject, of, Subject } from 'rxjs';
import { DataService } from '../../../core/services/data.service';
import { UpdateService } from '../../../core/services/update.service';
import { AuthService } from '../../../core/services/auth.service';
import { DeviceV2SharingService } from '../../../core/services/device-v2-sharing.service';
import { UserService } from '../../../core/services/user.service';
import { MessageService } from '../../../sections/message/message.service';
import { TabProfileComponent } from './tab-profile';
import { environment } from 'src/environments/environment';
import { localCapabilities } from 'src/environments/deployment';

describe('profile entitlement production template', () => {
  const originalDeployment = environment.deployment;
  beforeEach(() => { environment.deployment = localCapabilities; });
  afterEach(() => { TestBed.resetTestingModule(); environment.deployment = originalDeployment; });

  async function render(name: string | null, limit: number | null, used: number | null, currentVersion = '3.0.0') {
    const data = { auth: { uuid: 'user-a' }, sessionEpoch: 1, authDataChanged: new Subject<void>(),
      user: { username: 'User', avatar: '', phone: '',
        subscriptionPlan: name ? { name: name.toLowerCase(), display_name: name } : null,
        entitlements: limit === null ? {} : { 'iot.devices': limit } },
      ownedDeviceCount: used, userLoadError: new BehaviorSubject<unknown>(null),
      deviceLoadError: new BehaviorSubject<unknown>(null),
    };
    const users = { getAllInfo: vi.fn(async () => true) };
    const navigation = { navigateForward: vi.fn() };
    const auth = { logout: vi.fn() };
    const update = { currentVersion, hasNewVersion: false };
    await TestBed.configureTestingModule({ imports: [TabProfileComponent], providers: [
      provideIonicAngular({ animated: false }), provideTranslateService(), provideRouter([]),
      { provide: DataService, useValue: data },
      { provide: UpdateService, useValue: update },
      { provide: AuthService, useValue: auth },
      { provide: DeviceV2SharingService, useValue: { getOwnedSharedDeviceCount: () => of(0) } },
      { provide: UserService, useValue: users },
      { provide: MessageService, useValue: { unreadTotal: 0, init: vi.fn(async () => undefined) } },
      { provide: NavController, useValue: navigation },
    ] }).compileComponents();
    const translate = TestBed.inject(TranslateService);
    translate.setTranslation('zh-profile-test', { PROFILE: {
      ACCOUNT_ENTITLEMENTS_TITLE: '套餐与设备额度', ACCOUNT_REFRESH: '刷新', ACCOUNT_REFRESHING: '更新中',
      ACCOUNT_REFRESH_FAILED: '更新未完成，当前显示上次获取的数据。', PLAN_LABEL: '当前套餐', PLAN_UNKNOWN: '套餐待查询',
      DEVICE_QUOTA_LABEL: '设备额度', DEVICE_QUOTA_COUNT: '{{used}} / {{limit}} 台',
      DEVICE_QUOTA_UNKNOWN: '待查询', DEVICE_QUOTA_UNLIMITED_COUNT: '已用 {{used}} 台 · 不限量',
      DEVICE_MANAGEMENT: '设备管理', CONNECTION_AND_SERVICES: '连接与服务',
      FEEDBACK: '反馈', ABOUT_US: '关于我们', LOGOUT: '退出登录', SETTINGS: '设置', VERSION: '版本 {{version}}',
    } });
    translate.use('zh-profile-test');
    const fixture = TestBed.createComponent(TabProfileComponent);
    fixture.autoDetectChanges(); await fixture.whenStable();
    return { fixture, data, users, navigation, auth, update, element: fixture.nativeElement as HTMLElement };
  }

  it.each([['Free', 7], ['Pro', 1]] as const)('renders %s and its returned quota without a hard-coded plan allowance', async (name, limit) => {
    const h = await render(name, limit, 1);
    expect(h.element.querySelector('.plan-badge')?.textContent?.trim()).toBe(name);
    expect(h.element.querySelector('.device-quota')?.textContent?.trim()).toBe(`1 / ${limit} 台`);
    expect(h.element.querySelectorAll('app-menu-list')).toHaveLength(2);
    expect(h.users.getAllInfo).not.toHaveBeenCalled();
  });

  it.each([
    { name: 'Free', limit: 0, used: 0, quota: '0 / 0 台', badge: 'Free' },
    { name: 'Free', limit: -1, used: 2, quota: '已用 2 台 · 不限量', badge: 'Free' },
    { name: null, limit: null, used: null, quota: '待查询', badge: '套餐待查询' },
  ])('renders the independent $quota state without inferring a plan or allowance', async ({ name, limit, used, quota, badge }) => {
    const h = await render(name, limit, used);
    expect(h.element.querySelector('.plan-badge')?.textContent?.trim()).toBe(badge);
    expect(h.element.querySelector('.device-quota')?.textContent?.trim()).toBe(quota);
  });

  it('keeps a failed explicit refresh read-only and displays the last account data with a recovery hint', async () => {
    const h = await render('Pro', 3, 2);
    h.users.getAllInfo.mockResolvedValue(false);
    h.element.querySelector<HTMLButtonElement>('.account-refresh')!.click();
    await h.fixture.whenStable();
    expect(h.users.getAllInfo).toHaveBeenCalledOnce();
    expect(h.element.querySelector('[role="status"]')?.textContent).toContain('更新未完成');
    expect(h.element.querySelector('.device-quota')?.textContent?.trim()).toBe('2 / 3 台');
    expect(h.element.querySelector('.plan-badge')?.textContent?.trim()).toBe('Pro');
    h.users.getAllInfo.mockResolvedValue(true);
    h.element.querySelector<HTMLButtonElement>('.account-refresh')!.click();
    await h.fixture.whenStable();
    expect(h.element.querySelector('[role="status"]')).toBeNull();
  });

  it('keeps identity and entitlements in one card with independent refresh, not nested buttons', async () => {
    const h = await render('Pro', 3, 1);
    const card = h.element.querySelector('.account-card')!;
    expect(card.querySelector('.user-info .name')?.textContent?.trim()).toBe('User');
    expect(card.querySelector('.device-quota')).not.toBeNull();
    expect(card.querySelectorAll('button')).toHaveLength(2);
    expect(card.querySelector('button button')).toBeNull();
    expect(card.querySelector('.account-refresh')?.getAttribute('aria-label')).toBe('刷新');
    card.querySelector<HTMLButtonElement>('.user-info')!.click();
    expect(h.navigation.navigateForward).toHaveBeenCalledExactlyOnceWith('/user');
    card.querySelector<HTMLButtonElement>('.account-refresh')!.click();
    await h.fixture.whenStable();
    expect(h.users.getAllInfo).toHaveBeenCalledOnce();
    expect(h.navigation.navigateForward).toHaveBeenCalledOnce();
  });

  it('keeps settings directly reachable when messages and automation are unavailable', async () => {
    environment.deployment = { ...localCapabilities, messages: false, automation: false };
    const h = await render(null, null, null);
    const headerActions = h.element.querySelectorAll<HTMLElement>('ion-button.header-action');
    expect(headerActions).toHaveLength(1);
    expect(headerActions[0].getAttribute('aria-label')).toBe('设置');
    headerActions[0].click();
    expect(h.navigation.navigateForward).toHaveBeenCalledExactlyOnceWith('/settings');
    expect(h.element.querySelector('[aria-labelledby="profile-group-devices"]')?.textContent).toContain('设备管理');
    expect(h.element.querySelector('[aria-labelledby="profile-group-connections"]')?.textContent).toContain('连接与服务');
    expect(h.element.querySelectorAll('.menu-list--settings')).toHaveLength(2);
    expect(h.element.querySelectorAll('.menu-row')).toHaveLength(4);
  });

  it('retains feedback, about and a separately placed logout without making another service route', async () => {
    const h = await render('Free', 2, 1);
    const links = h.element.querySelectorAll<HTMLButtonElement>('.support-links button');
    expect(Array.from(links, button => button.textContent?.trim())).toEqual(['反馈', '关于我们']);
    const account = h.element.querySelector('.account-card')!;
    const menu = h.element.querySelector('.profile-menu-group')!;
    const logout = h.element.querySelector('.support-logout')!;
    expect(account.nextElementSibling).toBe(links[0].parentElement);
    expect(links[0].classList.contains('feedback-entry')).toBe(true);
    expect(h.element.querySelectorAll('.feedback-entry')).toHaveLength(1);
    expect(links[0].compareDocumentPosition(menu) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(menu.compareDocumentPosition(logout) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(links[0].querySelector('i')?.getAttribute('aria-hidden')).toBe('true');
    links[0].click(); links[1].click();
    h.element.querySelector<HTMLButtonElement>('.support-logout')!.click();
    expect(h.navigation.navigateForward.mock.calls).toEqual([['/feedback'], ['/about']]);
    expect(h.auth.logout).toHaveBeenCalledOnce();
    expect(h.users.getAllInfo).not.toHaveBeenCalled();
  });

  it('shows an unknown version instead of a fabricated release number', async () => {
    const h = await render('Free', 2, 1, '');
    expect(h.element.querySelector('.profile-version')?.textContent?.trim()).toBe('版本 —');
  });
});
