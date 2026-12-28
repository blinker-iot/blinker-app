import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { ChangeDetectorRef, TemplateRef, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { ActivatedRoute, provideRouter } from '@angular/router';
import { AlertController, IonModal, NavController, provideIonicAngular } from '@ionic/angular/standalone';
import { provideTranslateService, TranslateService } from '@ngx-translate/core';
import { Subject, of } from 'rxjs';
import { ImageService } from '../../core/services/image.service';
import { DEVICE_CONSOLE_HOST } from '../../core/device-v2/console-host';
import { DataService } from '../../core/services/data.service';
import { DeviceConsoleService } from '../../core/services/device-console.service';
import { DeviceV2BleService } from '../../core/services/device-v2-ble.service';
import { DeviceV2ShareInvitationService } from '../../core/services/device-v2-share-invitation.service';
import { DeviceV2SharingService } from '../../core/services/device-v2-sharing.service';
import { NoticeService } from '../../core/services/notice.service';
import { PublicConsoleBookmarksService } from '../../core/services/public-console-bookmarks.service';
import { UserService } from '../../core/services/user.service';
import { cloudBetaCapabilities, localCapabilities } from '../../../environments/deployment';
import { environment } from '../../../environments/environment';
import { DeviceSharePage } from './device-share/device-share';
import { ShareInvitationPage } from './share-invitation/share-invitation.page';
import { ShareManagerPage } from './share-manager/share-manager.page';

const ID = 'ui6-owned-device', TOKEN = 'A'.repeat(43);
const dictionary = JSON.parse(readFileSync(resolve('public/i18n/zh_cn/zh_cn.json'), 'utf8'));
const originalDeployment = environment.deployment;
const modalViews: { destroy(): void }[] = [];

async function render(kind: 'manager' | 'device' | 'invitation', authenticated = true) {
  const device: any = { cloudEnabled: true, config: { mode: 'bbp2', customName: '客厅设备与长名称', isShared: false } };
  const data: any = Object.defineProperties(new DataService(), {
    auth: { value: authenticated ? { uuid: 'ui6-account', accessToken: 'fixture' } : null, writable: true },
    sessionEpoch: { value: 1, writable: true },
  });
  data.device = { list: [ID], dict: { [ID]: device } };
  data.getDevice = vi.fn(() => device);
  data.authRestoreCompleted.next(true);
  data.initCompleted.next(true);
  const sharing = { watchOwnerChanges: vi.fn(() => ({ unsubscribe: vi.fn() })),
    listReceived: vi.fn(async () => []), listPendingInvitations: vi.fn(async () => ({ items: [], nextCursor: null })),
    listDevice: vi.fn(async () => ({ logicalDeviceId: ID, shares: [], invitations: [] })), createInvitation: vi.fn(),
    revokeShare: vi.fn(), leaveShare: vi.fn(), updateShare: vi.fn(), revokeInvitation: vi.fn(), getInvitation: vi.fn() };
  const invitation = { state: signal<any>({ phase: 'empty' }), refresh: vi.fn(), accept: vi.fn(), decline: vi.fn(),
    clear: vi.fn(), stage: vi.fn(() => true), prepareDirectedInvitation: vi.fn(() => vi.fn()), code: TOKEN };
  const users = { getAllInfo: vi.fn(async () => true) }, notices = { showToast: vi.fn() };
  const nav = { navigateForward: vi.fn(), navigateBack: vi.fn() };
  const bookmarks = { items: signal<any[]>([]), loading: signal(false), error: signal(''), load: vi.fn(), remove: vi.fn() };
  const consoles = { getLink: vi.fn(async () => ({ publicAccessEnabled: false, link: null })), saveLink: vi.fn() };
  const host = { sessionVersion: 1, sessionChanges: new Subject<void>(), consoleWebBaseUrl: 'https://example.invalid/' };
  const type = kind === 'manager' ? ShareManagerPage : kind === 'device' ? DeviceSharePage : ShareInvitationPage;
  const module = TestBed.configureTestingModule({ imports: [type], providers: [provideRouter([]), provideIonicAngular({ animated: false }),
    provideTranslateService(), { provide: ActivatedRoute, useValue: { snapshot: { params: { id: ID }, paramMap: { get: () => null }, queryParamMap: { get: () => null } } } },
    { provide: DataService, useValue: data }, { provide: DeviceV2SharingService, useValue: sharing },
    { provide: ImageService, useValue: { loader: of(true), resolveDeviceImage: () => ({
      light: 'devices/home-living/unknown-device-light.webp', dark: 'devices/home-living/unknown-device-dark.webp',
    }) } },
    { provide: DeviceV2ShareInvitationService, useValue: invitation }, { provide: UserService, useValue: users },
    { provide: NoticeService, useValue: notices }, { provide: NavController, useValue: nav },
    { provide: PublicConsoleBookmarksService, useValue: bookmarks }, { provide: DeviceConsoleService, useValue: consoles },
    { provide: DeviceV2BleService, useValue: { canManagePresenceCredential: vi.fn(async () => false) } },
    { provide: DEVICE_CONSOLE_HOST, useValue: host }, { provide: AlertController, useValue: { create: vi.fn() } }] });
  await module.compileComponents();
  const translate = TestBed.inject(TranslateService);
  translate.setTranslation('zh_cn', dictionary);
  translate.use('zh_cn');
  const fixture = TestBed.createComponent(type as typeof ShareManagerPage);
  const page = fixture.componentInstance as any;
  if (kind === 'manager') page.loaded = true;
  fixture.autoDetectChanges(); await fixture.whenStable();
  return { fixture, page, element: fixture.nativeElement as HTMLElement, data, device, sharing, invitation, users, nav, bookmarks, consoles };
}

// Render the original Angular ng-template, not an alternate modal template.
// Overlay focus, keyboard and native dismissal remain a UI7 concern.
function modal(f: Awaited<ReturnType<typeof render>>, index: number) {
  const template = f.fixture.debugElement.queryAll(By.directive(IonModal))[index].componentInstance.template as TemplateRef<unknown>;
  const view = template.createEmbeddedView({}); modalViews.push(view); view.detectChanges();
  const element = document.createElement('div');
  for (const node of view.rootNodes) element.appendChild(node);
  return { element, update: () => view.detectChanges() };
}

async function update(f: Awaited<ReturnType<typeof render>>) {
  // Model delivery normally marks the page; direct fixture mutations must mark
  // the actual OnPush component view too, not only the TestBed host view.
  f.fixture.debugElement.injector.get(ChangeDetectorRef).markForCheck();
  await f.fixture.whenStable();
}

describe('UI6 production sharing grouping and permission boundaries', () => {
  // Ionic checks the viewport when presenting the share sheet. The test DOM
  // has no media-query implementation, unlike the WebView on the phone.
  beforeAll(() => {
    if (!window.matchMedia) vi.stubGlobal('matchMedia', vi.fn(() => ({
      matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn(),
    })));
  });
  afterAll(() => vi.unstubAllGlobals());
  beforeEach(() => { environment.deployment = localCapabilities; });
  afterEach(() => { modalViews.splice(0).forEach(view => view.destroy()); TestBed.resetTestingModule(); environment.deployment = originalDeployment; });

  it('uses the active language for both sharing tabs, the link dialog and the received list', async () => {
    const f = await render('manager');
    const translate = TestBed.inject(TranslateService);
    translate.setTranslation('en', JSON.parse(readFileSync(resolve('public/i18n/en/en.json'), 'utf8')));
    translate.use('en');
    await update(f);
    const tabs = Array.from(f.element.querySelectorAll<HTMLButtonElement>('.share-categories button'));
    expect(tabs.map(tab => tab.textContent?.trim())).toEqual(['My devices', 'Shared with me']);
    expect(f.element.querySelector('ion-button[aria-label="Open sharing link"]')).not.toBeNull();
    f.page.ionViewWillEnter();
    await update(f);
    const create = vi.mocked(TestBed.inject(AlertController).create);
    create.mockResolvedValueOnce({ present: vi.fn(), onDidDismiss: async () => ({ role: 'cancel' }) } as any);
    await f.page.showAcceptInvitation();
    expect(create).toHaveBeenCalledWith(expect.objectContaining({
      header: 'Paste a sharing link',
      inputs: [expect.objectContaining({ placeholder: 'Sharing link or invitation code' })],
    }));
    tabs[1].click();
    await update(f);
    expect(f.element.querySelector('.received-devices')?.textContent).toContain('No shared devices yet');
    expect(f.element.querySelector('.local-bookmarks')?.textContent).toContain('Bookmarks');
    expect(f.element.textContent).not.toMatch(/SHARE_OVERVIEW\.|分享给我|本机收藏|待处理邀请/);
    translate.use('zh_cn');
    await update(f);
    expect(tabs[1].textContent?.trim()).toBe('分享给我');
    expect(f.element.querySelector('.received-devices')?.textContent).toContain('暂无接收的设备');
  });

  it('provides matching labels and interpolation variables for every supported language', () => {
    const languages = JSON.parse(readFileSync(resolve('public/i18n/i18n.json'), 'utf8')) as { code: string }[];
    const variables = (label: string) => (label.match(/{{\s*\w+\s*}}/g) ?? []).sort();
    for (const { code } of languages) {
      const labels = JSON.parse(readFileSync(resolve('public/i18n', code, code + '.json'), 'utf8')).SHARE_OVERVIEW;
      expect(Object.keys(labels).sort(), code).toEqual(Object.keys(dictionary.SHARE_OVERVIEW).sort());
      for (const key of Object.keys(labels)) {
        expect(labels[key].trim(), code + '.' + key).toBeTruthy();
        expect(variables(labels[key]), code + '.' + key).toEqual(variables(dictionary.SHARE_OVERVIEW[key]));
      }
    }
  });

  it('replaces a pending invitation with a member when the link is accepted on the open list', async () => {
    const f = await render('manager');
    expect(f.element.querySelector('.device-copy small')?.textContent).toContain('未添加成员');
    f.data.share.byDevice[ID] = { logicalDeviceId: ID, shares: [], invitations: [{ invitationId: 'open', state: 'pending' }] };
    let check!: (hint: boolean, current: () => boolean) => Promise<void>;
    Object.assign(f.sharing, { watchOwnerChanges: (read: typeof check) => { check = read; } });
    f.page.ionViewDidEnter();
    await update(f);
    const before = f.element.querySelector('.device-copy small')?.textContent;
    expect(before).toContain('0 位成员');
    expect(before).toContain('1 条邀请待接受');
    expect(before).not.toContain('未添加成员');
    f.sharing.listDevice.mockResolvedValue({ logicalDeviceId: ID, invitations: [],
      shares: [{ shareId: 'grant', state: 'active' }] } as any);
    await check(true, () => true);
    await f.fixture.whenStable();
    expect(f.element.querySelector('.device-copy small')?.textContent).toContain('1 位成员');
    expect(f.element.querySelector('.device-copy small')?.textContent).not.toContain('待接受');
    expect(f.sharing.listDevice).toHaveBeenCalledOnce();
    expect(f.sharing.leaveShare).not.toHaveBeenCalled();
  });

  it('does not present an offline owner check as an empty member list and coalesces manual retries', async () => {
    const f = await render('manager');
    let check!: (hint: boolean, current: () => boolean) => Promise<void>;
    Object.assign(f.sharing, { watchOwnerChanges: (read: typeof check) => { check = read; } });
    f.page.ionViewDidEnter();
    f.sharing.listDevice.mockRejectedValueOnce(Error('offline'));
    await expect(check(true, () => true)).rejects.toThrow('offline');
    await f.fixture.whenStable();
    expect(f.element.querySelector('.device-copy')?.textContent).not.toContain('未添加成员');
    expect(f.element.querySelector('[role=alert]')?.textContent).toContain('部分分享信息暂未刷新');
    const retry = f.element.querySelector<HTMLButtonElement>('[role=alert] button')!;
    expect(retry.textContent).toContain('重试');
    let finish!: () => void;
    f.sharing.listDevice.mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve({ logicalDeviceId: ID, invitations: [], shares: [{ shareId: 's', state: 'active' }] } as any);
    }));
    retry.click();
    retry.click();
    await f.fixture.whenStable();
    expect(retry.disabled).toBe(true);
    expect(f.sharing.listDevice).toHaveBeenCalledTimes(2);
    finish();
    await vi.waitFor(() => expect(f.page.loadError).toBe(''));
    await f.fixture.whenStable();
    expect(f.element.querySelector('[role=alert]')).toBeNull();
    expect(f.element.querySelector('.device-copy small')?.textContent).toContain('1 位成员');
    await check(false, () => true);
    expect(f.sharing.listDevice).toHaveBeenCalledTimes(2);
  });

  it('keeps a pending link sheet open but removes spent links and permission toggles', async () => {
    const f = await render('device');
    const invitation = { invitationId: 'open', invitationCode: TOKEN, state: 'pending', role: 'viewer' };
    f.data.share.byDevice[ID] = { logicalDeviceId: ID, shares: [], invitations: [invitation] };
    await update(f);
    expect(f.element.querySelector('#sharing-members-title')?.textContent).toContain('0 位成员');
    expect(f.element.querySelector('#sharing-members-title')?.textContent).toContain('1 条邀请待接受');
    expect(f.element.querySelector('.empty-members')).toBeNull();
    f.page.invitationDetails = invitation;
    const opened = modal(f, 0);
    expect(opened.element.querySelector('.invitation-link')).not.toBeNull();
    let check!: (hint: boolean, current: () => boolean) => Promise<void>;
    Object.assign(f.sharing, { watchOwnerChanges: (read: typeof check) => { check = read; } });
    f.page.ionViewDidEnter();
    f.sharing.listDevice.mockResolvedValue({ logicalDeviceId: ID, invitations: [],
      shares: [{ shareId: 'grant', state: 'active', role: 'viewer' }] } as any);
    await check(true, () => true);
    await f.fixture.whenStable();
    expect(f.element.querySelector('#sharing-members-title')?.textContent).toContain('1 位成员');
    expect(f.element.querySelector('#sharing-members-title')?.textContent).not.toContain('待接受');
    opened.update();
    expect(opened.element.querySelector('[role=status]')?.textContent).toContain('已不在待接受列表');
    expect(opened.element.querySelector('.invitation-link, .toggle')).toBeNull();
    expect(f.page.invitationDetails).toBe(invitation);
    expect(f.sharing.updateShare).not.toHaveBeenCalled();
  });

  it('does not report an empty member list while the first read is loading or failed', async () => {
    const f = await render('device');
    f.page.membersLoading = true; await update(f);
    expect(f.element.querySelector('.member-list [role="status"]')?.textContent).toContain('正在读取共享成员');
    expect(f.element.querySelector('.member-list')?.textContent).not.toContain('暂无成员');
    f.page.membersLoading = false; f.page.membersError = '共享成员暂不可用，请重新进入共享管理。'; await update(f);
    expect(f.element.querySelector('.member-list [role="alert"]')?.textContent).toContain('共享成员暂不可用');
    expect(f.element.querySelector('.member-list')?.textContent).not.toContain('暂无成员');
    expect(f.sharing.createInvitation).not.toHaveBeenCalled();
    expect(f.sharing.revokeShare).not.toHaveBeenCalled();
  });

  it.each([true, false])('refreshes only recipient lists on tab entry without changing grants (directed=%s)', async directed => {
    environment.deployment = directed ? localCapabilities : cloudBetaCapabilities;
    const f = await render('manager');
    const extra = { acceptInvitation: vi.fn(), declineInvitation: vi.fn(), updateInvitation: vi.fn(), previewInvitation: vi.fn() };
    Object.assign(f.sharing, extra);
    const owned = f.data.share.byDevice;
    f.sharing.listReceived.mockResolvedValue([{ logicalDeviceId: 'received', name: '已共享设备',
      share: { shareId: 'active-share', state: 'active', role: 'viewer' } }]);
    f.sharing.listPendingInvitations.mockResolvedValue({ items: [
      { invitationId: 'pending', deviceName: '待接受设备', role: 'viewer' },
    ], nextCursor: null });
    expect(f.element.querySelector('.device-copy strong')?.textContent).toBe(f.device.config.customName);
    expect(f.element.querySelector('.received-devices')).toBeNull();
    expect(f.sharing.listReceived).not.toHaveBeenCalled();
    expect(f.sharing.listPendingInvitations).not.toHaveBeenCalled();
    const tabs = f.element.querySelectorAll<HTMLButtonElement>('.share-categories button');
    tabs[1].click();
    await f.fixture.whenStable();
    expect(f.element.querySelector('.received-devices h2')?.textContent).toBe('已接收设备');
    expect(f.element.querySelector('.received-devices strong')?.textContent).toBe('已共享设备');
    expect(f.element.querySelector('.pending-invitations strong')?.textContent).toBe(directed ? '待接受设备' : undefined);
    expect(f.element.querySelector('[aria-label="我的设备"]')).toBeNull();
    tabs[1].click();
    tabs[0].click();
    await f.fixture.whenStable();
    expect(f.element.querySelector('.device-copy strong')?.textContent).toBe(f.device.config.customName);
    expect(f.element.querySelector('.received-devices, .pending-invitations')).toBeNull();
    expect(f.data.share.byDevice).toBe(owned);
    expect(f.sharing.listReceived).toHaveBeenCalledOnce();
    expect(f.sharing.listPendingInvitations).toHaveBeenCalledTimes(directed ? 1 : 0);
    expect(f.sharing.listDevice).not.toHaveBeenCalled();
    expect(f.users.getAllInfo).not.toHaveBeenCalled();
    expect(f.invitation.accept).not.toHaveBeenCalled();
    for (const action of [f.invitation.stage, f.invitation.prepareDirectedInvitation, f.invitation.decline, f.invitation.refresh,
      f.sharing.createInvitation, f.sharing.getInvitation, f.sharing.revokeInvitation, f.sharing.revokeShare,
      f.sharing.leaveShare, f.sharing.updateShare, f.nav.navigateForward, ...Object.values(extra)]) {
      expect(action).not.toHaveBeenCalled();
    }
  });

  it('separates pending invitations, account shares and local public bookmarks, retaining exact actions', async () => {
    const f = await render('manager'); f.page.tab = 'received';
    f.nav.navigateForward.mockResolvedValueOnce(true);
    f.page.pendingInvitations = [{ invitationId: 'invite', deviceName: '待接受设备', role: 'viewer', canEditConsole: true }];
    f.data.share.received = [{ logicalDeviceId: 'received', name: '已共享设备', share: { role: 'operator', canEditConsole: false } }];
    f.bookmarks.items.set([{ region: 'china', logicalDeviceId: 'public', name: '公开收藏', token: TOKEN }]); await update(f);
    expect(f.element.querySelectorAll('.pending-invitations, .received-devices, .local-bookmarks')).toHaveLength(3);
    expect(f.element.querySelector('.pending-invitations small')?.textContent).toContain('仅查看 · 可编辑');
    expect(f.element.querySelector('.local-bookmarks .section-note')?.textContent).toContain('不代表已加入账号共享');
    expect(f.element.querySelector('.local-bookmarks small')?.textContent).toContain('公开设备 · 仅查看');
    f.element.querySelector<HTMLButtonElement>('.pending-invitations .device-row')!.click(); await f.fixture.whenStable();
    expect(f.invitation.prepareDirectedInvitation).toHaveBeenCalledWith('invite'); expect(f.nav.navigateForward).toHaveBeenCalledWith('/share-invitation');
    expect(f.invitation.accept).not.toHaveBeenCalled();
  });

  it('retains loaded shares beside partial refresh errors rather than replacing them with an empty success', async () => {
    const f = await render('manager'); f.page.tab = 'received';
    f.sharing.listReceived.mockRejectedValueOnce(Error('offline'));
    await f.page.loadShares();
    f.page.invitationError = '待处理邀请暂未刷新，请重试';
    f.data.share.received = [{ logicalDeviceId: 'received', name: '保留的设备', share: { role: 'viewer' } }]; await update(f);
    expect(f.element.querySelectorAll('[role="alert"]')).toHaveLength(2);
    expect(f.element.querySelector('.received-devices strong')?.textContent).toBe('保留的设备');
    expect(f.element.querySelector('.pending-invitations .text-action')?.textContent).toBe('重试');
  });

  it('shows anonymous local bookmarks without claiming account permission or showing member categories', async () => {
    const f = await render('manager', false);
    expect(f.element.querySelector('.share-categories')).toBeNull(); expect(f.element.querySelector('.received-devices')).toBeNull();
    expect(f.element.querySelector('.local-bookmarks')).not.toBeNull(); expect(f.sharing.listReceived).not.toHaveBeenCalled();
  });

  it('honors closed deployment gates while keeping open-link membership invitations available', async () => {
    environment.deployment = cloudBetaCapabilities;
    const f = await render('device');
    expect(f.element.querySelector('.public-card')).toBeNull();
    expect(f.element.querySelectorAll('.invite-actions button')).toHaveLength(1);
    expect(f.element.querySelector('.invite-actions button')?.textContent).toBe('邀请链接');
    expect(f.consoles.getLink).not.toHaveBeenCalled(); expect(f.sharing.createInvitation).not.toHaveBeenCalled();
  });

  it('keeps owner-only public and invitation controls out of a shared-device view', async () => {
    const f = await render('device'); f.device.config.isShared = true; await update(f);
    expect(f.element.querySelector('.public-card')).toBeNull(); expect(f.element.querySelector('.invite-actions')).toBeNull();
    expect(f.element.querySelector('.sharing-heading h1')?.textContent).toBe(f.device.config.customName);
  });
  it('removes cached member names and grant controls when an owner device becomes shared', async () => {
    const f = await render('device');
    f.data.share.byDevice[ID] = { shares: [{ shareId: 's', memberRef: '旧成员', state: 'active', role: 'operator' }],
      invitations: [{ invitationId: 'i', state: 'pending', role: 'viewer', expiresAt: Date.now() + 1000 }] };
    await update(f);
    expect(f.element.querySelectorAll('.member-row')).toHaveLength(2);
    f.device.config.isShared = true; f.data.deviceDataLoader.next(true); await update(f);
    expect(f.element.querySelector('.member-row')).toBeNull();
    expect(f.element.textContent).not.toContain('旧成员');
  });

  it('retains full public links and disables unavailable reads without hiding public-access risk', async () => {
    const f = await render('device'); f.page.publicAccessEnabled = true;
    f.page.viewLink = { token: TOKEN, version: 7, state: 'active', expiresAt: null, publicFields: ['power'] };
    await update(f);
    expect(f.element.querySelectorAll('.copy-action')).toHaveLength(2);
    expect(f.element.querySelector('.public-link')?.textContent).toContain(TOKEN);
    expect(f.element.querySelector('.public-note')?.textContent).toContain('不授予账号成员控制权限');
    f.page.linkError = '链接状态暂不可用'; await update(f);
    expect(f.element.querySelector<HTMLInputElement>('.public-access-row input')?.disabled).toBe(true);
    expect(f.element.querySelector('.link-row[role="alert"]')?.textContent).toContain('重试');
    expect(f.element.querySelectorAll('.copy-action')).toHaveLength(0);
  });

  it('offers only one public link action when a link expires', async () => {
    const f = await render('device'); f.page.publicAccessEnabled = true;
    f.page.viewLink = { token: TOKEN, version: 7, state: 'active', expiresAt: null, publicFields: [] };
    await update(f);
    expect(f.element.querySelector('.link-row .link-settings-action')).not.toBeNull();
    f.page.viewLink.expiresAt = 1; await update(f);
    const actions = f.element.querySelectorAll('.public-card .link-row button');
    expect(actions).toHaveLength(1);
    expect(actions[0].textContent).toBe('生成链接');
  });

  it('distinguishes active members and pending directed invitations with busy action gates intact', async () => {
    const f = await render('device');
    f.data.share.byDevice[ID] = { shares: [{ shareId: 'active', state: 'active', role: 'viewer', memberRef: '当前成员' }],
      invitations: [{ invitationId: 'targeted', state: 'pending', targeted: true, role: 'operator', expiresAt: Date.now() + 1000 },
        { invitationId: 'open', state: 'pending', targeted: false, role: 'viewer', expiresAt: Date.now() + 1000 }] };
    await update(f);
    expect(f.element.querySelector('#sharing-members-title')?.textContent).toContain('1 位成员');
    expect(f.element.querySelector('#sharing-members-title')?.textContent).toContain('2 条邀请待接受');
    const entries = f.element.querySelectorAll<HTMLButtonElement>('.invitation-entry');
    expect(entries[0].disabled).toBe(true); expect(entries[1].disabled).toBe(false);
    expect(entries[0].textContent).toContain('定向邀请'); expect(entries[0].textContent).toContain('待接受');
    f.page.busyId = 'targeted'; await update(f);
    expect([...f.element.querySelectorAll<HTMLButtonElement>('.member-row button')].every(button => button.disabled)).toBe(true);
  });

  it('uses the original permission modal draft and save action without merging control and Console-edit rights', async () => {
    const f = await render('device'); f.page.permissionRole = 'viewer'; f.page.permissionEdit = true;
    const sheet = modal(f, 1), switches = sheet.element.querySelectorAll<HTMLInputElement>('.permission-option input');
    expect(switches[0].checked).toBe(false); expect(switches[1].checked).toBe(true);
    switches[0].checked = true; switches[0].dispatchEvent(new Event('change', { bubbles: true })); sheet.update();
    expect(f.page.permissionRole).toBe('operator'); expect(f.page.permissionEdit).toBe(true);
    expect(f.sharing.createInvitation).not.toHaveBeenCalled();
    f.page.busyId = 'saving'; sheet.update(); expect(sheet.element.querySelector<HTMLButtonElement>('.options-save')?.disabled).toBe(true);
  });

  it('retains public-link failure draft and explicit rotate/revoke controls in the original modal', async () => {
    const f = await render('device'); f.page.publicAccessEnabled = true; f.page.linkDays = 30;
    f.page.viewLink = { token: TOKEN, version: 7, state: 'active', expiresAt: null, publicFields: [] };
    f.page.linkError = '保存失败，请重新读取链接状态后重试';
    const sheet = modal(f, 2);
    expect(sheet.element.querySelector('.expiry-options .selected')?.textContent?.trim()).toBe('30 天');
    expect(sheet.element.querySelector('[role="alert"]')?.textContent).toContain('保存失败');
    expect(sheet.element.querySelectorAll('.link-management button')).toHaveLength(2);
    expect(sheet.element.querySelector('.options-note')?.textContent).toContain('不改变已授权成员的权限');
    expect(f.consoles.saveLink).not.toHaveBeenCalled(); expect(f.page.linkDays).toBe(30);
  });

  it('shows targeted rejection only for a pending directed invitation and blocks actions while accepting', async () => {
    const f = await render('invitation');
    const preview = { deviceName: '待分享的设备', role: 'viewer', canEditConsole: true, targeted: true, state: 'pending', expiresAt: Date.now() + 1000 };
    f.invitation.state.set({ phase: 'preview', preview }); await f.fixture.whenStable();
    expect(f.element.querySelector('.invitation-details')?.textContent).toContain('仅查看');
    expect(f.element.querySelector('.invitation-details')?.textContent).toContain('编辑控制台');
    expect(f.element.querySelectorAll('.invitation-actions ion-button')).toHaveLength(2);
    f.invitation.state.set({ phase: 'accepting', preview }); await f.fixture.whenStable();
    expect([...f.element.querySelectorAll<any>('.invitation-actions ion-button')].every(button => button.disabled)).toBe(true);
    f.invitation.state.set({ phase: 'preview', preview: { ...preview, targeted: false } }); await f.fixture.whenStable();
    expect(f.element.querySelectorAll('.invitation-actions ion-button')).toHaveLength(1);
    expect(f.invitation.accept).not.toHaveBeenCalled(); expect(f.invitation.decline).not.toHaveBeenCalled();
  });

  it('does not offer accepting again after an accepted share has been revoked', async () => {
    const f = await render('invitation'); f.invitation.state.set({ phase: 'preview', preview: {
      deviceName: '已解除设备', role: 'viewer', state: 'accepted', currentShare: { state: 'revoked' } } }); await f.fixture.whenStable();
    expect(f.element.querySelector('.status-message')?.textContent).toContain('分享已解除');
    expect(f.element.querySelectorAll('.invitation-actions ion-button')).toHaveLength(0);
  });

  it('keeps accepted state and shows a retry without another tap after a delayed inventory failure', async () => {
    const f = await render('invitation');
    let finish!: (loaded: boolean) => void;
    f.users.getAllInfo.mockReturnValueOnce(new Promise<boolean>(resolve => { finish = resolve; }));
    f.invitation.state.set({ phase: 'accepted', result: { logicalDeviceId: ID, share: { state: 'active' }, realtimeRefreshPending: true } });
    const opening = f.page.openDevice();
    await f.fixture.whenStable();
    expect(f.element.querySelector('ion-button')?.textContent).toBe('正在进入…');
    finish(false);
    await opening; await f.fixture.whenStable();
    expect(f.element.querySelector('.status-panel h1')?.textContent).toBe('已接受分享');
    expect(f.element.querySelector('.sync-notice')?.textContent).toBe('设备权限同步中');
    expect(f.element.querySelector('.open-error')?.textContent).toContain('分享已领取');
    expect(f.element.querySelector('ion-button')?.textContent).toBe('进入设备');
    expect(f.invitation.accept).not.toHaveBeenCalled(); expect(f.users.getAllInfo).toHaveBeenCalledTimes(1);
  });

  it('keeps loading, failed reads and empty invitation states distinct without automatic acceptance', async () => {
    const f = await render('invitation'); f.invitation.state.set({ phase: 'loading' }); await f.fixture.whenStable();
    expect(f.element.querySelector('[role="status"]')?.textContent).toContain('正在读取邀请');
    f.invitation.state.set({ phase: 'error', message: '邀请暂不可用，请重试' }); await f.fixture.whenStable();
    expect(f.element.querySelector('[role="alert"]')?.textContent).toContain('邀请暂不可用');
    expect(f.element.querySelector('ion-button')?.textContent).toBe('重试');
    f.invitation.state.set({ phase: 'empty' }); await f.fixture.whenStable();
    expect(f.element.querySelector('.status-message')?.textContent).toBe('请从邀请链接打开');
    expect(f.invitation.accept).not.toHaveBeenCalled(); expect(f.sharing.createInvitation).not.toHaveBeenCalled();
  });
});
