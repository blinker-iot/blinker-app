import { homeCardStyle, saveHomeCardStyle } from '../../core/services/home-card-style';
import { Capacitor } from '@capacitor/core';
import { App } from '@capacitor/app';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, provideRouter } from '@angular/router';
import { provideIonicAngular } from '@ionic/angular/standalone';
import { provideTranslateService, TranslateService } from '@ngx-translate/core';
import { AuthService } from '../../core/services/auth.service';
import { ViewService } from '../../core/services/view.service';
import { DataService } from '../../core/services/data.service';
import { saveTheme } from '../../core/theme/theme';
import { TranslationService } from '../../core/services/translation.service';
import type { LanguageCode } from '../../core/services/translation.loader';
import { setServiceRegion } from '../../configs/service-region.config';
import { SettingsPage } from './settings.page';
import { BehaviorSubject } from 'rxjs';
import { AppUpdateState, UpdateService } from '../../core/services/update.service';

vi.mock('@capacitor/app', () => ({ App: { getInfo: vi.fn() } }));
afterEach(() => vi.restoreAllMocks());

function deferred() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

describe('Settings grouped production UI and existing preference actions', () => {
  let originalRegion: string | null;
  beforeEach(() => {
    originalRegion = localStorage.getItem('service-region');
    setServiceRegion('China');
  });
  afterEach(() => {
    TestBed.resetTestingModule();
    if (originalRegion === null) localStorage.removeItem('service-region');
    else localStorage.setItem('service-region', originalRegion);
  });

  async function render(from = '', signedIn = false) {
    let language: LanguageCode = 'en';
    const translations = {
      getLanguageList: () => [{ code: 'en', name: 'English' }, { code: 'zh_cn', name: '简体中文' }],
      getSelectedLanguage: () => language,
      setLanguage: vi.fn(async (next: LanguageCode) => { language = next; }),
    };
    const view = { theme: 'light', setTheme: vi.fn((theme: 'dark' | 'light') => {
      view.theme = theme;
      if (signedIn) saveTheme(theme);
    }) };
    const auth = { logout: vi.fn(async (_region: string) => undefined) };
    const updates = {
      state$: new BehaviorSubject<AppUpdateState>({ phase: 'idle', supported: true, busy: false, automatic: false,
        nativeAutomatic: false, nativeWorking: false, preference: null, saving: false, currentVersion: '1.0', availableVersion: '', progress: null, cached: false, error: null }),
      init: vi.fn(async () => undefined), setAutomatic: vi.fn(async () => true),
      checkUpdate: vi.fn(async () => undefined), refreshStatus: vi.fn(async () => undefined),
      cancelCheck: vi.fn(), downloadUpdate: vi.fn(async () => undefined), applyUpdate: vi.fn(async () => undefined),
    };
    await TestBed.configureTestingModule({ imports: [SettingsPage], providers: [
      provideRouter([]), provideIonicAngular({ animated: false }), provideTranslateService(),
      { provide: ActivatedRoute, useValue: { snapshot: { queryParamMap: { get: () => from } } } },
      { provide: ViewService, useValue: view },
      { provide: DataService, useValue: { auth: signedIn ? { uuid: 'settings-link-owner', accessToken: 'fixture' } : null } },
      { provide: TranslationService, useValue: translations },
      { provide: AuthService, useValue: auth },
      { provide: UpdateService, useValue: updates },
    ] }).compileComponents();
    const translate = TestBed.inject(TranslateService);
    translate.setTranslation('ui2-test', { SETTINGS: {
      TITLE: '设置', LANGUAGE_SECTION: '语言', LANGUAGE_HINT: '选择界面语言',
      APPEARANCE: '外观', THEME_HINT: '选择显示风格', LIGHT: '浅色', DARK: '深色',
      LIGHT_DESC: '明亮', DARK_DESC: '柔和', SAVED_HINT: '选择自动保存',
      SERVICE_REGION: '服务地区', SERVICE_REGION_HINT: '切换后需要重新登录',
      LANGUAGE_SAVE_FAILED: '未能应用语言，请重试', REGION_CHANGE_FAILED: '切换未完成，请核对后重试',
      UPDATE: { TITLE: '应用更新', AUTOMATIC: '自动检查并下载', CHECK: '检查更新', REFRESH: '刷新状态',
        NO_FEED: '此安装包未启用更新通道', NATIVE_READY: '保存操作后，请将应用切到后台再返回。',
        STOP_WAITING: '停止等待', DOWNLOAD: '下载更新', RESTART: '重启并应用', STATE_idle: '尚未检查',
        STATE_checking: '正在检查', STATE_waiting: '等待原请求', ERROR_check: '暂时无法检查新版本，可继续使用当前版本。',
        STATE_error: '更新未完成', ERROR_download: '下载失败', ERROR_apply: '启用失败' },
    } });
    translate.use('ui2-test');
    const fixture = TestBed.createComponent(SettingsPage);
    fixture.autoDetectChanges();
    await fixture.whenStable();
    const element = fixture.nativeElement as HTMLElement;
    return { fixture, element, page: fixture.componentInstance, translations, view, auth, updates };
  }

  it.each([['', '/home/profile'], ['login', '/login']])('preserves the %s return destination', async (from, href) => {
    const f = await render(from);
    expect(f.page.defaultBackHref).toBe(href);
    expect(f.element.querySelector('ion-back-button')?.getAttribute('ng-reflect-default-href')
      ?? (f.element.querySelector('ion-back-button') as any)?.defaultHref).toBe(href);
  });

  it('keeps home selection local on the signed-out settings page', async () => {
    const f = await render(), before = homeCardStyle();
    try {
      const choices = Array.from(f.element.querySelectorAll<HTMLInputElement>('input[name="home-card-style"]'));
      expect(choices).toHaveLength(2);
      choices[1].click(); f.fixture.detectChanges();
      expect(homeCardStyle()).toBe('classic');
      choices[0].click(); f.fixture.detectChanges();
      expect(homeCardStyle()).toBe('modern');
      expect(f.view.setTheme).not.toHaveBeenCalled();
      expect(f.auth.logout).not.toHaveBeenCalled();
    } finally { saveHomeCardStyle(before); }
  });

  it('links the home only on a selection and offers independent device and home choices', async () => {
    const before = homeCardStyle();
    const storage = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key),
    });
    try {
      saveHomeCardStyle('modern');
      const f = await render('', true);
      const toggle = f.element.querySelector<HTMLButtonElement>('.theme-link[role=switch]')!;
      const click = (selector: string) => {
        f.element.querySelector<HTMLElement>(selector)!.click();
        f.fixture.detectChanges();
      };
      expect(toggle.getAttribute('aria-checked')).toBe('true');
      expect(f.page.themeLink.deviceDefault()).toBeUndefined();
      expect(f.element.querySelector('#home-style-hint')?.textContent).toContain('所有自有设备');
      click('input[name=home-card-style][value=modern]'); // Re-selecting the current home is explicit.
      expect(f.page.themeLink.deviceDefault()).toBe('natural');
      click('input[name=app-theme][value=dark]');
      expect(f.page.themeLink.deviceDefault()).toBe('dark');
      click('input[name=home-card-style][value=classic]');
      expect(f.page.themeLink.deviceDefault()).toBe('legacy');
      click('.theme-link');
      expect(toggle.getAttribute('aria-checked')).toBe('false');
      expect(f.page.themeLink.deviceDefault()).toBeUndefined();
      click('input[name=home-card-style][value=modern]');
      expect(homeCardStyle()).toBe('modern');
      expect(f.page.themeLink.deviceDefault()).toBeUndefined();
      expect(f.auth.logout).not.toHaveBeenCalled();
    } finally {
      saveHomeCardStyle(before);
      vi.unstubAllGlobals();
    }
  });

  it('opens low-frequency choices without changing any preference or service scope', async () => {
    const f = await render();
    const details = Array.from(f.element.querySelectorAll<HTMLDetailsElement>('details'));
    expect(details).toHaveLength(4);
    expect(details.every(detail => !detail.open)).toBe(true);
    details.forEach(detail => detail.open = true);
    f.fixture.detectChanges();
    expect(f.translations.setLanguage).not.toHaveBeenCalled();
    expect(f.view.setTheme).not.toHaveBeenCalled();
    expect(f.auth.logout).not.toHaveBeenCalled();
    for (const fieldset of f.element.querySelectorAll('fieldset')) {
      for (const id of (fieldset.getAttribute('aria-labelledby') || '').split(' ')) {
        expect(f.element.querySelector(`#${id}`)?.textContent?.trim()).toBeTruthy();
      }
    }
    expect(f.element.querySelector('#service-region-hint')?.textContent).toContain('重新登录');
    expect(Array.from(f.element.querySelectorAll<HTMLInputElement>('input[name="app-theme"]')).map(el => el.value))
      .toEqual(['light', 'dark']);
  });

  it('connects ordinary update choices and check actions to the shared service', async () => {
    const f = await render();
    expect(f.element.querySelector('#app-update-heading')?.textContent).toContain('应用更新');
    const toggle = f.element.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    toggle.checked = true; toggle.dispatchEvent(new Event('change'));
    const button = Array.from(f.element.querySelectorAll<HTMLButtonElement>('.update-actions button'))
      .find(value => value.textContent?.includes('检查更新'))!;
    button.click(); await f.fixture.whenStable();
    expect(f.updates.setAutomatic).toHaveBeenCalledWith(true);
    expect(f.updates.checkUpdate).toHaveBeenCalledWith(true);
    expect(f.auth.logout).not.toHaveBeenCalled();
  });

  it('formats the active and offered beta independently without changing raw OTA identities', async () => {
    vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(true);
    vi.spyOn(Capacitor, 'getPlatform').mockReturnValue('android');
    vi.mocked(App.getInfo).mockResolvedValue({
      id: 'tech.diandeng.iot.beta', name: '点灯 测试3.0.12', version: '3.0.12-beta', build: '123',
    });
    const f = await render();
    const state = f.updates.state$;
    state.next({ ...state.value, currentVersion: '3.0.12-beta', availableVersion: '3.0.13-beta', phase: 'available' });
    f.fixture.detectChanges();
    const panel = f.element.querySelector('section[aria-labelledby="app-update-heading"]')!;
    expect(panel.querySelector('summary .row-value')?.textContent).toBe('测试3.0.12');
    expect(panel.querySelector('[role=status]')?.textContent).toContain('测试3.0.13');
    expect(state.value).toMatchObject({ currentVersion: '3.0.12-beta', availableVersion: '3.0.13-beta' });
    state.next({ ...state.value, currentVersion: '3.0.13-beta', availableVersion: '3.0.14-rc1' });
    f.fixture.detectChanges();
    expect(panel.querySelector('summary .row-value')?.textContent).toBe('测试3.0.13');
    expect(panel.querySelector('[role=status]')?.textContent).toContain('3.0.14-rc1');
  });

  it('shows plain versions for the renamed beta without changing OTA identities', async () => {
    vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(true);
    vi.spyOn(Capacitor, 'getPlatform').mockReturnValue('android');
    vi.mocked(App.getInfo).mockResolvedValue({
      id: 'tech.diandeng.iot.beta', name: '点灯3.0.100', version: '3.0.100-beta', build: '3000100',
    });
    const f = await render();
    const state = f.updates.state$;
    state.next({ ...state.value, currentVersion: '3.0.100-beta', availableVersion: '3.0.101-beta', phase: 'available' });
    f.fixture.detectChanges();
    const panel = f.element.querySelector('section[aria-labelledby="app-update-heading"]')!;
    expect(panel.querySelector('summary .row-value')?.textContent).toBe('3.0.100');
    expect(panel.querySelector('[role=status] span')?.textContent).toBe('3.0.101');
    expect(state.value).toMatchObject({ currentVersion: '3.0.100-beta', availableVersion: '3.0.101-beta' });
  });

  it('shows the installed version without offering checks on an unconfigured package', async () => {
    const f = await render();
    f.updates.state$.next({ ...f.updates.state$.value, supported: false, phase: 'unsupported' });
    f.fixture.detectChanges();
    const panel = f.element.querySelector('#app-update-heading')?.closest('details');
    expect(panel?.textContent).toContain('1.0');
    expect(panel?.textContent).toContain('此安装包未启用更新通道');
    expect(panel?.querySelector('input,button')).toBeNull();
  });

  it.each([true, false])('distinguishes an unavailable check from a failed update (native automatic: %s)', async nativeAutomatic => {
    const f = await render();
    f.updates.state$.next({ ...f.updates.state$.value, nativeAutomatic, phase: 'error', error: 'check',
      currentVersion: '3.0.148', availableVersion: 'unverified' });
    f.fixture.detectChanges();
    const panel = f.element.querySelector('section[aria-labelledby="app-update-heading"]')!;
    expect(panel.querySelector('summary')?.textContent).toContain('3.0.148');
    expect(panel.querySelector('[role=status]')?.textContent).toContain('暂时无法检查新版本');
    expect(panel.textContent).not.toMatch(/更新未完成|unverified/);
    expect(panel.querySelector('[role=alert]')).toBeNull();
    const buttons = panel.querySelectorAll<HTMLButtonElement>('.update-actions button');
    expect(buttons).toHaveLength(2);
    expect(f.updates.checkUpdate).not.toHaveBeenCalled();
    buttons[0].click();
    expect(f.updates.checkUpdate).toHaveBeenCalledExactlyOnceWith(true);
    expect(f.updates.downloadUpdate).not.toHaveBeenCalled();
    expect(f.updates.applyUpdate).not.toHaveBeenCalled();
    f.updates.state$.next({ ...f.updates.state$.value, phase: 'checking', error: null, availableVersion: '' });
    f.fixture.detectChanges();
    expect(panel.querySelector('[role=status]')?.textContent).toContain('正在检查');
    expect(panel.textContent).not.toContain('暂时无法检查新版本');
  });

  it.each(['download', 'apply'] as const)('keeps a distinct alert for a real %s failure', async error => {
    const f = await render();
    f.updates.state$.next({ ...f.updates.state$.value, phase: 'error', error, availableVersion: '3.0.149' });
    f.fixture.detectChanges();
    const panel = f.element.querySelector('section[aria-labelledby="app-update-heading"]')!;
    expect(panel.querySelector('[role=alert]')?.textContent).toContain(error === 'download' ? '下载失败' : '启用失败');
    expect(panel.querySelector('[role=status]')?.textContent).toContain('3.0.149');
    expect(panel.textContent).not.toContain('暂时无法检查新版本');
  });

  it('offers an explicit native check, locking it while the native queue runs', async () => {
    const f = await render();
    f.updates.state$.next({ ...f.updates.state$.value, nativeAutomatic: true });
    f.fixture.detectChanges();
    const check = f.element.querySelector<HTMLButtonElement>('.update-actions button')!;
    expect(check.textContent).toContain('检查更新');
    check.click();
    expect(f.updates.checkUpdate).toHaveBeenCalledWith(true);
    f.updates.state$.next({ ...f.updates.state$.value, phase: 'checking' });
    f.fixture.detectChanges();
    expect(check.disabled).toBe(true);
    expect(f.element.querySelector('.update-actions')?.textContent).not.toContain('停止等待');
    expect(f.element.querySelector('.update-choice')).toBeNull();
  });

  it('only offers a status refresh when the native shell owns a pending automatic update', async () => {
    const f = await render();
    f.updates.state$.next({ ...f.updates.state$.value, nativeAutomatic: true, phase: 'ready', availableVersion: '2.0' });
    f.fixture.detectChanges();
    const buttons = Array.from(f.element.querySelectorAll<HTMLButtonElement>('.update-actions button'));
    expect(buttons.map(button => button.textContent?.trim())).toEqual(['刷新状态']);
    expect(f.element.textContent).toContain('切到后台再返回');
    expect(f.element.querySelector('.update-choice')).toBeNull();
    buttons[0].click();
    expect(f.updates.refreshStatus).toHaveBeenCalledOnce();
    expect(f.updates.applyUpdate).not.toHaveBeenCalled();
  });

  it('keeps controls locked while the native request settles and never offers fake download cancellation', async () => {
    const f = await render();
    f.updates.state$.next({ ...f.updates.state$.value, phase: 'checking', busy: true });
    f.fixture.detectChanges();
    const buttons = Array.from(f.element.querySelectorAll<HTMLButtonElement>('.update-actions button'));
    expect(buttons.find(button => button.textContent?.includes('检查更新'))!.disabled).toBe(true);
    buttons.find(button => button.textContent?.includes('停止等待'))!.click();
    expect(f.updates.cancelCheck).toHaveBeenCalledOnce();
    f.updates.state$.next({ ...f.updates.state$.value, phase: 'downloading' });
    f.fixture.detectChanges();
    expect(f.element.querySelector('.update-actions')?.textContent).not.toContain('停止等待');
  });

  it('applies theme immediately through the existing service without switching account or language', async () => {
    const f = await render();
    f.element.querySelector<HTMLInputElement>('input[name="app-theme"][value="dark"]')!.click();
    await f.fixture.whenStable();
    expect(f.view.setTheme).toHaveBeenCalledExactlyOnceWith('dark');
    expect(f.page.currentTheme).toBe('dark');
    expect(f.translations.setLanguage).not.toHaveBeenCalled();
    expect(f.auth.logout).not.toHaveBeenCalled();
    f.page.selectTheme('system' as any);
    expect(f.view.setTheme).toHaveBeenCalledOnce();
  });

  it('uses supported native language choices and saves only a changed selection', async () => {
    const f = await render();
    expect(f.page.currentLanguageName).toBe('English');
    f.element.querySelector<HTMLInputElement>('input[name="app-language"][value="zh_cn"]')!.click();
    await f.fixture.whenStable();
    expect(f.translations.setLanguage).toHaveBeenCalledExactlyOnceWith('zh_cn');
    expect(f.page.currentLanguageName).toBe('简体中文');
    await f.page.selectLanguage('zh_cn');
    await f.page.selectLanguage('invalid' as any);
    expect(f.translations.setLanguage).toHaveBeenCalledOnce();
    expect(f.auth.logout).not.toHaveBeenCalled();
  });

  it('blocks duplicate language changes while pending and restores the real radio on failure', async () => {
    const f = await render(), pending = deferred();
    f.translations.setLanguage.mockReturnValueOnce(pending.promise);
    const next = f.element.querySelector<HTMLInputElement>('input[name="app-language"][value="zh_cn"]')!;
    next.click(); f.fixture.detectChanges();
    expect(f.page.languageSaving).toBe(true);
    expect(f.element.querySelector<HTMLFieldSetElement>('.language-options')!.disabled).toBe(true);
    expect(next.checked).toBe(true);
    await f.page.selectLanguage('zh_cn');
    expect(f.translations.setLanguage).toHaveBeenCalledOnce();
    pending.reject(new Error('offline'));
    await vi.waitFor(() => expect(f.element.querySelector<HTMLInputElement>('input[name="app-language"][value="en"]')!.checked).toBe(true));
    expect(f.page.languageSaving).toBe(false);
    expect(f.page.currentLanguage).toBe('en');
    expect(f.element.querySelector<HTMLInputElement>('input[name="app-language"][value="en"]')!.checked).toBe(true);
    expect(next.checked).toBe(false);
    expect(f.element.querySelector('[role="alert"]')?.textContent).toContain('请重试');
    f.translations.setLanguage.mockResolvedValueOnce(undefined);
    await f.page.selectLanguage('zh_cn'); f.fixture.detectChanges();
    expect(f.element.querySelector('[role="alert"]')).toBeNull();
  });

  it('keeps the region logout contract, busy exclusion and failure recovery without promising migration', async () => {
    const f = await render(), pending = deferred();
    f.auth.logout.mockReturnValueOnce(pending.promise);
    const next = f.element.querySelector<HTMLInputElement>('input[name="service-region"][value="Global"]')!;
    next.click(); f.fixture.detectChanges();
    expect(f.auth.logout).toHaveBeenCalledExactlyOnceWith('Global');
    expect(f.page.currentRegion).toBe('China');
    expect(f.page.selectedRegion).toBe('Global');
    expect(f.element.querySelector<HTMLFieldSetElement>('.service-region-options')!.disabled).toBe(true);
    await f.page.selectRegion('Development');
    expect(f.auth.logout).toHaveBeenCalledOnce();
    pending.reject(new Error('unavailable'));
    await vi.waitFor(() => expect(f.element.querySelector<HTMLInputElement>('input[name="service-region"][value="China"]')!.checked).toBe(true));
    expect(f.page.switchingRegion).toBe(false);
    expect(f.page.regionChangeFailed).toBe(true);
    expect(f.element.querySelector<HTMLInputElement>('input[name="service-region"][value="China"]')!.checked).toBe(true);
    expect(next.checked).toBe(false);
    expect(f.element.querySelector('[role="alert"]')?.textContent).toContain('核对');
    await f.page.selectRegion('China');
    await f.page.selectRegion('invalid' as any);
    expect(f.auth.logout).toHaveBeenCalledOnce();
    f.auth.logout.mockResolvedValueOnce(undefined);
    await f.page.selectRegion('Global');
    expect(f.auth.logout).toHaveBeenCalledTimes(2);
    expect(f.page.regionChangeFailed).toBe(false);
  });

  it('renders a delayed accepted language without another user event', async () => {
    const f = await render(), pending = deferred();
    f.translations.setLanguage.mockReturnValueOnce(pending.promise);
    f.element.querySelector<HTMLInputElement>('input[name="app-language"][value="zh_cn"]')!.click();
    f.fixture.detectChanges();
    expect(f.element.querySelector('summary ion-spinner')).not.toBeNull();
    vi.spyOn(f.translations, 'getSelectedLanguage').mockReturnValue('zh_cn');
    pending.resolve();
    await vi.waitFor(() => expect(f.element.querySelector('summary ion-spinner')).toBeNull());
    expect(f.page.currentLanguageName).toBe('简体中文');
    expect(f.element.querySelector<HTMLInputElement>('input[name="app-language"][value="zh_cn"]')!.checked).toBe(true);
    expect(f.element.querySelector('.row-value')?.textContent).toContain('简体中文');
  });
});
