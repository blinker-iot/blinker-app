import { TestBed } from '@angular/core/testing';
import type { Router } from '@angular/router';
import { Clipboard } from '@capacitor/clipboard';
import { ModalController, NavController, provideIonicAngular } from '@ionic/angular/standalone';
import type { TranslateService } from '@ngx-translate/core';
import { BehaviorSubject, EMPTY, Subject } from 'rxjs';
import { DataService } from '../../../core/services/data.service';
import { LegacyImportService } from '../../../core/services/legacy-import.service';
import { DeviceConsoleService } from '../../../core/services/device-console.service';
import { UserService } from '../../../core/services/user.service';
import { LegacyDeviceThemeService } from '../../../core/services/legacy-device-theme.service';
import { originalDraftKey, restoreOriginalDraft, type NativeOriginalContext } from '../../../device/imported-layout/original-draft';
import { OriginalLayoutApplyService } from '../../../sections/device/device-uic/original-layout-apply.service';
import { takeTemplateKeyRequest } from '../../../sections/guide/key-device/official-template-request';
import { KeyDeviceGuidePage } from '../../../sections/guide/key-device/key-device.page';
import { officialTemplates } from './official-templates';
import { OfficialTemplateDetailComponent } from './official-template-detail';
import { OfficialTemplateOverlayComponent, type TemplateOverlayContent } from './official-template-overlay';
import { TabCommunityComponent } from './tab-community';

vi.mock('@capacitor/clipboard', () => ({ Clipboard: { write: vi.fn() } }));

describe('official template detail', () => {
  const item = officialTemplates[0];
  const layout = '{¨dashboard¨|{¨type¨¨tex¨¨t0¨¨测试¨}÷}';
  const owner = 'device-a';
  const card = (id: string) => ({
    id, deviceName: id, tenantId: 'current', deviceType: 'diy', cloudEnabled: true,
    config: { mode: 'bbp2', canEditConsole: true, customName: '同名', isShared: false, disabled: false },
  });
  const directory = () => {
    const shared = card('other'), disabled = card('expired'), denied = card('denied');
    shared.config.isShared = true;
    disabled.config.disabled = true;
    denied.config.canEditConsole = false;
    return { list: [owner, 'other', 'expired', 'denied'], dict: {
      [owner]: card(owner), other: shared, expired: disabled, denied,
    } };
  };

  function setup() {
    const data = {
      isAuthCommitted: true, auth: { uuid: 'account', accessToken: 'fixture' }, sessionEpoch: 4,
      deviceLoadError: { value: null as unknown }, authDataChanged: new Subject<void>(), device: directory(),
      getDevice(id: string) { return this.device.dict[id]; },
    };
    const users = { getAllInfo: vi.fn(async () => { data.device = directory(); return true; }) };
    const imports = { records: new BehaviorSubject([]), load: async () => imports.records.value };
    const consoles = { get: vi.fn(async () => ({
      logicalDeviceId: owner, capabilities: { canRead: true, canEditConsole: true },
      defaultMode: 'normal', availableModes: ['normal'], revision: 0, uiConfig: {},
    })) };
    const themes = new LegacyDeviceThemeService(data as any);
    const layouts = new OriginalLayoutApplyService(data as any, imports as any, themes, consoles as any);
    const nav = { navigateForward: vi.fn().mockResolvedValue(true) };
    const view = { item, opened: true };
    const component = new OfficialTemplateDetailComponent(data as any, users as any, layouts, nav as any);
    component.view = view;
    // Isolate package I/O, leaving the actual paste reader, owner checks,
    // draft serialization and preference change in the path.
    const fetch = vi.fn(async () => ({ ok: true, arrayBuffer: async () => new TextEncoder().encode(layout).buffer }));
    vi.stubGlobal('fetch', fetch);
    const digest = vi.fn(async () => Uint8Array.from(item.zipson.sha256.match(/../g)!, s => parseInt(s, 16)).buffer);
    vi.stubGlobal('crypto', { subtle: { digest } });
    const native: NativeOriginalContext = { kind: 'native-device', logicalDeviceId: owner, snapshot: { displayName: '同名' } };
    const key = originalDraftKey(native, data.auth)!;
    return { component, data, users, imports, consoles, themes, layouts, nav, view, fetch, digest, key };
  }

  async function withParent() {
    const f = setup();
    // Keep the parent event stream idle while the detail drives navigation.
    const router: Pick<Router, 'events'> = { events: EMPTY };
    const dismiss = vi.fn(async () => true);
    const dialog = Object.assign(document.createElement('div'), { dismiss, present: vi.fn(async () => {}) });
    const create = vi.fn(async (_options: Parameters<ModalController['create']>[0]) => dialog);
    const page = new TabCommunityComponent({} as TranslateService, router as unknown as Router,
      { create } as unknown as ModalController, f.data as unknown as DataService);
    await page.openTemplate(item);
    const view = page.detail!;
    const content = create.mock.calls[0][0].componentProps!['content'] as TemplateOverlayContent;
    expect(content.detail).toBe(view);
    expect(dialog.present).toHaveBeenCalledTimes(1);
    f.component.view = view;
    f.component.closeDetail.subscribe(content.close);
    return { ...f, view, page, dismiss };
  }

  afterEach(() => {
    TestBed.resetTestingModule();
    localStorage.clear();
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  async function configureDetail() {
    const f = setup();
    f.component.ngOnDestroy();
    await TestBed.configureTestingModule({
      imports: [OfficialTemplateDetailComponent, OfficialTemplateOverlayComponent],
      providers: [provideIonicAngular({ animated: false }),
        { provide: DataService, useValue: f.data }, { provide: UserService, useValue: f.users },
        { provide: OriginalLayoutApplyService, useValue: f.layouts }, { provide: NavController, useValue: f.nav },
        { provide: DeviceConsoleService, useValue: f.consoles }, { provide: LegacyImportService, useValue: f.imports }],
    }).compileComponents();
    return f;
  }

  async function renderDetail(selected = item) {
    const f = await configureDetail();
    const fixture = TestBed.createComponent(OfficialTemplateDetailComponent);
    fixture.componentRef.setInput('view', { item: selected, opened: true });
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    return { f, fixture, el };
  }

  it('renders the guarded detail and binds its own enlarge and close outputs through the controller content', async () => {
    await configureDetail();
    const wrapper = TestBed.createComponent(OfficialTemplateOverlayComponent);
    const close = vi.fn(), enlarge = vi.fn();
    const detail = { item, opened: true };
    wrapper.componentRef.setInput('content', { detail, close, enlarge });
    wrapper.detectChanges();
    const el = wrapper.nativeElement as HTMLElement;
    expect(el.querySelector('app-official-template-detail ion-title')?.textContent?.trim()).toBe(item.name);
    const picture = el.querySelector<HTMLButtonElement>('button.picture')!;
    picture.click();
    expect(enlarge).toHaveBeenCalledExactlyOnceWith(item.screenshot.path);
    detail.opened = false;
    picture.click();
    expect(enlarge).toHaveBeenCalledTimes(1);
    el.querySelector<HTMLElement>('ion-buttons ion-button')!.click();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('keeps the independent picture controls and zoom state outside the detail component', async () => {
    await configureDetail();
    const wrapper = TestBed.createComponent(OfficialTemplateOverlayComponent);
    const close = vi.fn();
    const picture = { path: item.screenshot.path, zoomed: false };
    wrapper.componentRef.setInput('content', { picture, close, enlarge: vi.fn() });
    wrapper.detectChanges();
    const el = wrapper.nativeElement as HTMLElement;
    expect(el.querySelector('app-official-template-detail')).toBeNull();
    expect(el.querySelector('.expanded-picture img')?.getAttribute('src')).toBe(picture.path);
    const zoom = el.querySelector<HTMLButtonElement>('button[aria-label="放大"]')!;
    zoom.click();
    wrapper.detectChanges();
    expect(el.querySelector('img.zoomed')).not.toBeNull();
    expect(zoom.getAttribute('aria-label')).toBe('缩小');
    zoom.click();
    wrapper.detectChanges();
    expect(picture.zoomed).toBe(false);
    expect(close).not.toHaveBeenCalled();
    el.querySelector<HTMLButtonElement>('button[aria-label="关闭大图"]')!.click();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('renders three distinct actions before the actual screenshot and only mapped case images', async () => {
    const { f, el } = await renderDetail();
    expect([...el.querySelectorAll('main > .actions button')].map(button => button.textContent?.trim()))
      .toEqual(['复制ZIPSON', '加载到设备列表', '加载到现成设备']);
    expect([...el.querySelectorAll('main img')].map(img => img.getAttribute('src')))
      .toEqual([item.screenshot.path, ...item.projectImages.map(image => image.path)]);
    expect(f.fetch).not.toHaveBeenCalled();
    expect(f.users.getAllInfo).not.toHaveBeenCalled();
  });

  it('shows the socket collage caption below its image only while that case is displayed', async () => {
    const socket = officialTemplates.find(template => template.id === 'blinker-socket')!;
    const { fixture, el } = await renderDetail(socket);
    const captions = el.querySelectorAll('main .picture-caption');
    expect(captions.length).toBe(1);
    expect(captions[0].textContent?.trim()).toBe('案例拼图');
    expect(captions[0].previousElementSibling?.querySelector('img')?.getAttribute('src'))
      .toBe(socket.projectImages[0].path);

    const strip = officialTemplates.find(template => template.id === 'blinker-strip')!;
    fixture.componentRef.setInput('view', { item: strip, opened: true });
    fixture.detectChanges();
    expect(el.querySelector('.picture-caption')).toBeNull();
  });

  it('blocks both pictures during guide navigation, including a click before render, then allows zoom on cancellation', async () => {
    const { f, fixture, el } = await renderDetail();
    const detail = fixture.componentInstance;
    const paths: string[] = [];
    detail.enlarge.subscribe(path => paths.push(path));
    const pictures = [...el.querySelectorAll<HTMLButtonElement>('button.picture')];
    expect(pictures.length).toBeGreaterThan(1);
    f.nav.navigateForward.mockResolvedValueOnce(false);
    const pending = detail.create();
    expect(detail.busy()).toBe(true);
    for (const picture of pictures) picture.dispatchEvent(new MouseEvent('click'));
    expect(paths).toEqual([]);
    fixture.detectChanges();
    expect(pictures.every(button => button.disabled)).toBe(true);
    await pending;
    expect(f.nav.navigateForward).toHaveBeenCalledTimes(1);
    fixture.detectChanges();
    expect(pictures.every(button => !button.disabled)).toBe(true);
    for (const picture of pictures) picture.click();
    expect(paths).toEqual([item.screenshot.path, ...item.projectImages.map(image => image.path)]);
  });

  it('only enlarges this live template’s own catalog assets', () => {
    const { component, view } = setup();
    const show = vi.fn();
    component.enlarge.subscribe(show);
    component.enlargePicture(officialTemplates[1].screenshot);
    component.enlargePicture({ ...item.screenshot, path: 'https://unrelated.example/image' });
    view.opened = false;
    component.enlargePicture(item.screenshot);
    view.opened = true;
    component.retire();
    component.enlargePicture(item.projectImages[0]);
    expect(show).not.toHaveBeenCalled();
  });

  it('copies the selected ZIPSON independently of the two loading paths', async () => {
    const f = setup();
    await f.component.copy();
    expect(f.fetch).toHaveBeenCalledExactlyOnceWith(item.zipson.path, expect.objectContaining({ credentials: 'omit' }));
    expect(Clipboard.write).toHaveBeenCalledExactlyOnceWith({ string: layout });
    expect(f.nav.navigateForward).not.toHaveBeenCalled();
    expect(f.users.getAllInfo).not.toHaveBeenCalled();
  });

  it('blocks altered layout bytes before copying or issuing a navigation request', async () => {
    const f = setup();
    f.digest.mockResolvedValue(new Uint8Array(32).buffer);
    await f.component.copy();
    await f.component.create();
    expect(Clipboard.write).not.toHaveBeenCalled();
    expect(f.nav.navigateForward).not.toHaveBeenCalled();
  });

  it.each(['cancelled', 'rejected'] as const)('revokes a %s navigation and passes only one unforgeable info object on success', async reason => {
    const f = await withParent();
    if (reason === 'cancelled') f.nav.navigateForward.mockResolvedValueOnce(false);
    else f.nav.navigateForward.mockRejectedValueOnce(new Error('route'));
    await f.component.create();
    expect(takeTemplateKeyRequest(f.nav.navigateForward.mock.calls[0][1].info)).toBeUndefined();
    expect(f.dismiss).not.toHaveBeenCalled();
    expect(f.view.opened).toBe(true);
    expect(f.component.message()).toContain('请重试');
    await Promise.all([f.component.create(), f.component.create()]);
    expect(f.dismiss).toHaveBeenCalledTimes(1);
    expect(f.page.detail).toBeUndefined();
    expect(f.nav.navigateForward).toHaveBeenCalledTimes(2);
    const [path, options] = f.nav.navigateForward.mock.calls[1];
    expect(path).toBe('/guide/key');
    expect(JSON.stringify(options)).toBe('{"info":{}}');
    expect(takeTemplateKeyRequest({})).toBeUndefined();
    const request = takeTemplateKeyRequest(options.info)!;
    expect(request.current(f.data as any)).toBe(true);
    expect(request.zipson).toBe(layout);
    expect(takeTemplateKeyRequest(options.info)).toBeUndefined();
  });

  it('requires explicit owner selection and confirmation, then retries navigation without a second write', async () => {
    const f = await withParent();
    await f.component.existing();
    const choices = f.component.choices()!;
    expect(choices.map(c => c.id)).toEqual([owner]);
    await f.component.choose(choices[0]);
    expect(f.component.pending()?.plan.replacing).toBe(false);
    expect(localStorage.getItem(f.key)).toBeNull();
    f.nav.navigateForward.mockResolvedValueOnce(false);
    const write = vi.spyOn(f.themes, 'saveNative');
    await Promise.all([f.component.apply(), f.component.apply()]);
    expect(f.dismiss).not.toHaveBeenCalled();
    expect(f.view.opened).toBe(true);
    expect(f.component.message()).toContain('模板已保存');
    expect(f.themes.readNative(owner)).toBe('legacy');
    expect(restoreOriginalDraft(localStorage.getItem(f.key)!, { dashboard: [], config: {} })![0].widget['t0']).toBe('测试');
    await f.component.reopen();
    expect(f.dismiss).toHaveBeenCalledTimes(1);
    expect(f.page.detail).toBeUndefined();
    expect(write).toHaveBeenCalledExactlyOnceWith(owner, 'legacy');
    expect(f.nav.navigateForward.mock.calls).toEqual([['/device/device-a'], ['/device/device-a']]);
  });

  it.each(['close', 'leave', 'account'] as const)('does not navigate after %s during a pending template read', async reason => {
    const f = await withParent();
    const pending = f.component.create();
    expect(f.fetch).toHaveBeenCalledTimes(1);
    if (reason === 'close') f.component.closeDetail.emit();
    if (reason === 'leave') f.page.ionViewWillLeave();
    if (reason === 'account') { f.data.sessionEpoch++; f.data.authDataChanged.next(); }
    expect(f.view.opened).toBe(false);
    expect(f.dismiss).toHaveBeenCalledTimes(1);
    await pending;
    expect(f.nav.navigateForward).not.toHaveBeenCalled();
    expect(f.page.detail).toBeUndefined();
  });

  it('carries the selected layout through the key page and saves the original UI only for the fresh receipt card', async () => {
    const f = setup();
    f.data.device.list = [];
    await f.component.create();
    const [path, extras] = f.nav.navigateForward.mock.calls[0];
    expect(path).toBe('/guide/key');
    const context = { logicalDeviceId: owner, credentialVersion: 1, locator: 'A'.repeat(22) };
    const management = {
      createDeviceKeyV2: vi.fn(async () => ({ status: 201, data: { replayed: false,
        device: { ...context, state: 'active', deviceType: 'diy', tenantId: 'current' } } })),
      revealDeviceKeyV2: vi.fn(async () => ({ status: 200, data: { ...context, deviceKey: 'fixture' } })),
    };
    const nav = { navigateRoot: vi.fn().mockResolvedValue(true) };
    const guide = new KeyDeviceGuidePage(f.data as any, management as any, f.users as any, nav as any,
      {} as any, { instant: (key: string) => key } as any, { markForCheck: vi.fn() } as any,
      { snapshot: { queryParamMap: { get: () => null } } } as any, f.imports as any,
      { currentNavigation: () => ({ extras }) } as any, f.layouts);
    await guide.ionViewWillEnter();
    expect(management.createDeviceKeyV2).not.toHaveBeenCalled();
    await guide.createKeyDevice();
    expect(guide.phase).toBe('revealed');
    expect(localStorage.getItem(f.key)).toBeNull();
    await guide.finishKeySetup();
    expect(nav.navigateRoot).toHaveBeenCalledExactlyOnceWith('/device/device-a');
    expect(f.themes.readNative(owner)).toBe('legacy');
    expect(restoreOriginalDraft(localStorage.getItem(f.key)!, { dashboard: [], config: {} })![0].widget['t0']).toBe('测试');
    expect(localStorage.getItem(f.key)).not.toContain('fixture');
    guide.ngOnDestroy();
  });

  it.each(['cancel', 'dismiss', 'session', 'stale-inventory'] as const)('does not write on %s', async reason => {
    const f = setup();
    if (reason === 'stale-inventory') f.users.getAllInfo.mockImplementation(async () => true);
    await f.component.existing();
    if (reason !== 'stale-inventory') {
      await f.component.choose(f.component.choices()![0]);
      if (reason === 'cancel') f.component.cancelChoice();
      if (reason === 'dismiss') f.view.opened = false;
      if (reason === 'session') { f.data.sessionEpoch++; f.data.authDataChanged.next(); }
      await f.component.apply();
    } else {
      expect(f.component.choices()).toBeUndefined();
    }
    expect(localStorage.getItem(f.key)).toBeNull();
    expect(f.nav.navigateForward).not.toHaveBeenCalled();
  });
});
