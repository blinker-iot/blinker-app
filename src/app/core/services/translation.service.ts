import { Injectable } from '@angular/core';
import { TranslateService } from '@ngx-translate/core';
import { firstValueFrom } from 'rxjs';
import languageList from '../../../../public/i18n/i18n.json';
import {
  LanguageCode,
  SUPPORTED_LANGUAGE_CODES,
} from './translation.loader';

export interface LanguageOption {
  name: string;
  code: LanguageCode;
}

const LEGACY_LANGUAGE_CODES: Readonly<Record<string, LanguageCode>> = {
  ch: 'zh_cn',
  '中文': 'zh_cn',
  '简体中文': 'zh_cn',
  English: 'en',
};

const SUPPORTED_LANGUAGE_SET = new Set<string>(SUPPORTED_LANGUAGE_CODES);
const LANGUAGES = languageList.filter((option): option is LanguageOption =>
  SUPPORTED_LANGUAGE_SET.has(option.code)
);

const TIME_ZONE_LANGUAGE_MAP: Readonly<Partial<Record<string, LanguageCode>>> = {
  // Chinese time zones
  'Asia/Shanghai': 'zh_cn',
  'Asia/Chongqing': 'zh_cn',
  'Asia/Harbin': 'zh_cn',
  'Asia/Urumqi': 'zh_cn',
  'Asia/Beijing': 'zh_cn',
  PRC: 'zh_cn',
  'Asia/Hong_Kong': 'zh_hk',
  'Asia/Macau': 'zh_hk',
  'Asia/Taipei': 'zh_hk',

  // Other supported languages with an unambiguous primary time zone
  'Asia/Tokyo': 'ja',
  'Asia/Seoul': 'ko',
  'Asia/Pyongyang': 'ko',
  'Europe/Berlin': 'de',
  'Europe/Vienna': 'de',
  'Europe/Madrid': 'es',
  'Europe/Paris': 'fr',
  'Europe/Lisbon': 'pt',
  'Europe/Moscow': 'ru',
  'Africa/Cairo': 'ar',
  'Asia/Baghdad': 'ar',
  'Asia/Dubai': 'ar',
  'Asia/Riyadh': 'ar',
};

export function getLanguageForTimeZone(timeZone: string | undefined): LanguageCode {
  if (!timeZone) return 'en';
  return TIME_ZONE_LANGUAGE_MAP[timeZone] || 'en';
}

function normalizeLanguageCode(language: string | null): LanguageCode | undefined {
  if (!language) return undefined;
  const code = LEGACY_LANGUAGE_CODES[language] || language.toLowerCase().replace(/-/g, '_');
  return SUPPORTED_LANGUAGE_SET.has(code) ? code as LanguageCode : undefined;
}

export function selectedLanguage(): LanguageCode {
  try {
    const saved = normalizeLanguageCode(localStorage.getItem('language'));
    if (saved) return saved;
  } catch {
    // Storage can be disabled in a WebView. Use the same time-zone choice as a fresh install.
  }
  try {
    return getLanguageForTimeZone(Intl.DateTimeFormat().resolvedOptions().timeZone);
  } catch {
    return 'en';
  }
}

@Injectable({
  providedIn: 'root'
})
export class TranslationService {
  constructor(private translate: TranslateService) {}

  async init(): Promise<void> {
    this.translate.addLangs(LANGUAGES.map(({ code }) => code));
    const selectedLanguage = this.getSelectedLanguage();
    this.translate.setFallbackLang(selectedLanguage);
    try {
      await this.setLanguage(selectedLanguage);
    } catch (error) {
      // A failed startup request must not leave the home labels unusable.
      console.warn('Failed to initialise the selected language:', error);
    }
  }

  async setLanguage(language: string): Promise<void> {
    const code = normalizeLanguageCode(language);
    if (!code) return;

    await firstValueFrom(this.translate.use(code));
    if (this.translate.getCurrentLang() !== code) return;
    localStorage.setItem('language', code);

    if (typeof document !== 'undefined') {
      document.documentElement.lang = code.replace('_', '-');
      document.documentElement.dir = 'ltr';
    }
  }

  getLanguageList(): readonly LanguageOption[] {
    return LANGUAGES;
  }

  getSelectedLanguage(): LanguageCode {
    return selectedLanguage();
  }

  getLanguageImage(code: LanguageCode): string {
    return `i18n/${code}/${code}.jpg`;
  }
}
