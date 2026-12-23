import { readFileSync } from 'node:fs';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { getValue, TranslateService } from '@ngx-translate/core';
import { provideIonicAngular } from '@ionic/angular/standalone';
import { HomePage } from '../../home/home.page';
import { SUPPORTED_LANGUAGE_CODES } from './translation.loader';
import { TranslationService } from './translation.service';
import { provideAppTranslations } from './translation.startup';
import { ViewService } from './view.service';

const read = (path: string) => readFileSync(path, 'utf8');
const dictionary = (code: string) => JSON.parse(read('public/i18n/' + code + '/' + code + '.json'));
const homeKeys = new Set(
  ['home.page', 'components/tab-device/tab-device', 'components/room-list/room-list']
    .flatMap(name => Array.from(read('src/app/home/' + name + '.html').matchAll(/'([A-Z_.]+)'\s*\|\s*translate/g),
      match => match[1]))
);

describe('Home translations during asynchronous startup', () => {
  const previousDir = document.documentElement.dir;
  const previousLang = document.documentElement.lang;

  afterEach(() => {
    TestBed.inject(HttpTestingController).verify();
    TestBed.resetTestingModule();
    localStorage.removeItem('language');
    document.documentElement.dir = previousDir;
    document.documentElement.lang = previousLang;
    vi.restoreAllMocks();
  });

  function setup(language: string) {
    localStorage.setItem('language', language);
    TestBed.configureTestingModule({
      imports: [HomePage],
      providers: [
        provideIonicAngular({ animated: false }), provideRouter([]),
        provideHttpClient(), provideHttpClientTesting(), provideAppTranslations(),
        { provide: ViewService, useValue: { disableMenuSwipe: vi.fn() } },
      ],
    });
    return {
      service: TestBed.inject(TranslationService),
      translate: TestBed.inject(TranslateService),
      http: TestBed.inject(HttpTestingController),
    };
  }

  it.each(SUPPORTED_LANGUAGE_CODES)('shows the official %s labels before init and while loading', async code => {
    const { service, translate, http } = setup(code);
    const expected = dictionary(code);
    expect(service.getLanguageList()).toEqual(JSON.parse(read('public/i18n/i18n.json')));
    expect(homeKeys).toContain('HOME.ALL');
    expect(homeKeys).toContain('NAVIGATION.DEVICE');
    const checkHome = () => {
      for (const key of homeKeys) {
        expect(translate.instant(key)).toBe(getValue(expected, key));
        expect(translate.translate(key)()).toBe(getValue(expected, key));
      }
      expect(translate.instant('UNRELATED.UNKNOWN')).toBe('UNRELATED.UNKNOWN');
    };
    checkHome();
    const init = service.init();
    checkHome();
    if (code !== 'zh_cn') http.expectOne('i18n/' + code + '/' + code + '.json').flush(expected);
    await init;
    checkHome();
    expect(translate.getCurrentLang()).toBe(code);
    expect(translate.instant('PROFILE')).toEqual(expected.PROFILE);
  });

  it('renders live tab labels before the delayed dictionary arrives and switches in place', async () => {
    const { service, http } = setup('English');
    const fixture = TestBed.createComponent(HomePage);
    fixture.autoDetectChanges();
    await fixture.whenStable();
    function tabs() {
      // Stencil overrides ion-label.textContent under JSDOM. Inspect its rendered DOM text.
      const text = Object.getOwnPropertyDescriptor(Node.prototype, 'textContent')!.get!;
      return Array.from(fixture.nativeElement.querySelectorAll('ion-tab-button ion-label'),
        (label: Element) => text.call(label).trim());
    }
    expect(tabs()).toEqual(['Devices', 'Discover', 'Tools', 'Me']);
    const init = service.init();
    const request = http.expectOne('i18n/en/en.json');
    await fixture.whenStable();
    expect(tabs()).toEqual(['Devices', 'Discover', 'Tools', 'Me']);
    const en = dictionary('en');
    en.NAVIGATION.DEVICE = 'Updated';
    request.flush(en);
    await init;
    await fixture.whenStable();
    expect(tabs()[0]).toBe('Updated');
    await service.setLanguage('zh-CN');
    await fixture.whenStable();
    expect(tabs()).toEqual(['设备', '发现', '工具', '我的']);
    expect(localStorage.getItem('language')).toBe('zh_cn');
    expect(document.documentElement.lang).toBe('zh-cn');
  });

  it('leaves missing keys untouched for locales outside the app list', () => {
    const { translate } = setup('zh_cn');
    translate.setTranslation('other', {});
    translate.use('other');
    expect(translate.instant('HOME.ALL')).toBe('HOME.ALL');
    expect(translate.instant('NAVIGATION.DEVICE')).toBe('NAVIGATION.DEVICE');
  });

  it('retains navigation after a failed cold load and preserves the current language on switch failure', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { service, translate, http } = setup('ja');
    const init = service.init();
    http.expectOne('i18n/ja/ja.json').flush(null, { status: 503, statusText: 'unavailable' });
    await init;
    expect(translate.instant('NAVIGATION.DEVICE')).toBe('デバイス');
    await service.setLanguage('ch');
    const changing = service.setLanguage('ja');
    http.expectOne('i18n/ja/ja.json').flush(null, { status: 503, statusText: 'unavailable' });
    await expect(changing).rejects.toBeDefined();
    expect(translate.instant('HOME.ALL')).toBe('全部');
    expect(localStorage.getItem('language')).toBe('zh_cn');
  });

  it('does not overwrite a newer selection when startup finishes late', async () => {
    const { service, translate, http } = setup('en');
    const init = service.init();
    const old = http.expectOne('i18n/en/en.json');
    await service.setLanguage('简体中文');
    old.flush(dictionary('en'));
    await init;
    expect(translate.getCurrentLang()).toBe('zh_cn');
    expect(translate.instant('HOME.ALL')).toBe('全部');
    expect(document.documentElement.lang).toBe('zh-cn');
    expect(localStorage.getItem('language')).toBe('zh_cn');
  });
});
