import { TestBed } from '@angular/core/testing';
import { Clipboard } from '@capacitor/clipboard';
import { NavController, provideIonicAngular } from '@ionic/angular/standalone';
import { BehaviorSubject, Subject } from 'rxjs';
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

  afterEach(() => {
    TestBed.resetTestingModule();
    localStorage.clear();
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  async function renderDetail(selected = item) {
    const f = setup();
    f.component.ngOnDestroy();
    await TestBed.configureTestingModule({
      imports: [OfficialTemplateDetailComponent],
      providers: [provideIonicAngular({ animated: false }),
        { provide: DataService, useValue: f.data }, { provide: UserService, useValue: f.users },
        { provide: OriginalLayoutApplyService, useValue: f.layouts }, { provide: NavController, useValue: f.nav },
        { provide: DeviceConsoleService, useValue: f.consoles }, { provide: LegacyImportService, useValue: f.imports }],
    }).compileComponents();
    const fixture = TestBed.createComponent(OfficialTemplateDetailComponent);
    fixture.componentRef.setInput('view', { item: selected, opened: true });
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    return { f, fixture, el };
  }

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

  it('revokes a cancelled navigation and passes only one unforgeable info object on success', async () => {
    const f = setup();
    f.nav.navigateForward.mockResolvedValueOnce(false);
    await f.component.create();
    expect(takeTemplateKeyRequest(f.nav.navigateForward.mock.calls[0][1].info)).toBeUndefined();
    await Promise.all([f.component.create(), f.component.create()]);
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
    const f = setup();
    await f.component.existing();
    const choices = f.component.choices()!;
    expect(choices.map(c => c.id)).toEqual([owner]);
    await f.component.choose(choices[0]);
    expect(f.component.pending()?.plan.replacing).toBe(false);
    expect(localStorage.getItem(f.key)).toBeNull();
    f.nav.navigateForward.mockResolvedValueOnce(false);
    const write = vi.spyOn(f.themes, 'saveNative');
    await Promise.all([f.component.apply(), f.component.apply()]);
    expect(f.themes.readNative(owner)).toBe('legacy');
    expect(restoreOriginalDraft(localStorage.getItem(f.key)!, { dashboard: [], config: {} })![0].widget['t0']).toBe('测试');
    await f.component.reopen();
    expect(write).toHaveBeenCalledExactlyOnceWith(owner, 'legacy');
    expect(f.nav.navigateForward.mock.calls).toEqual([['/device/device-a'], ['/device/device-a']]);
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
