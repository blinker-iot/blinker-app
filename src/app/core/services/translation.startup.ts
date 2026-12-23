import { Injectable } from '@angular/core';
import {
  getValue,
  MissingTranslationHandler,
  MissingTranslationHandlerParams,
  provideMissingTranslationHandler,
  provideTranslateLoader,
  provideTranslateService,
} from '@ngx-translate/core';
import { LanguageCode, StaticTranslationLoader } from './translation.loader';
import { selectedLanguage } from './translation.service';

// Only reference the three first-screen groups. The bundler removes the rest
// of each lazy JSON dictionary. The full selected dictionary always wins.
import * as zh_cn from '../../../../public/i18n/zh_cn/zh_cn.json';
import * as zh_hk from '../../../../public/i18n/zh_hk/zh_hk.json';
import * as en from '../../../../public/i18n/en/en.json';
import * as ar from '../../../../public/i18n/ar/ar.json';
import * as de from '../../../../public/i18n/de/de.json';
import * as es from '../../../../public/i18n/es/es.json';
import * as fr from '../../../../public/i18n/fr/fr.json';
import * as ja from '../../../../public/i18n/ja/ja.json';
import * as ko from '../../../../public/i18n/ko/ko.json';
import * as pt from '../../../../public/i18n/pt/pt.json';
import * as ru from '../../../../public/i18n/ru/ru.json';

const HOME_LABELS = {
  zh_cn: { NAVIGATION: zh_cn.NAVIGATION, HOME: zh_cn.HOME, TAB_DEVICE: zh_cn.TAB_DEVICE },
  zh_hk: { NAVIGATION: zh_hk.NAVIGATION, HOME: zh_hk.HOME, TAB_DEVICE: zh_hk.TAB_DEVICE },
  en: { NAVIGATION: en.NAVIGATION, HOME: en.HOME, TAB_DEVICE: en.TAB_DEVICE },
  ar: { NAVIGATION: ar.NAVIGATION, HOME: ar.HOME, TAB_DEVICE: ar.TAB_DEVICE },
  de: { NAVIGATION: de.NAVIGATION, HOME: de.HOME, TAB_DEVICE: de.TAB_DEVICE },
  es: { NAVIGATION: es.NAVIGATION, HOME: es.HOME, TAB_DEVICE: es.TAB_DEVICE },
  fr: { NAVIGATION: fr.NAVIGATION, HOME: fr.HOME, TAB_DEVICE: fr.TAB_DEVICE },
  ja: { NAVIGATION: ja.NAVIGATION, HOME: ja.HOME, TAB_DEVICE: ja.TAB_DEVICE },
  ko: { NAVIGATION: ko.NAVIGATION, HOME: ko.HOME, TAB_DEVICE: ko.TAB_DEVICE },
  pt: { NAVIGATION: pt.NAVIGATION, HOME: pt.HOME, TAB_DEVICE: pt.TAB_DEVICE },
  ru: { NAVIGATION: ru.NAVIGATION, HOME: ru.HOME, TAB_DEVICE: ru.TAB_DEVICE },
} satisfies Record<LanguageCode, unknown>;

@Injectable()
class StartupHomeLabels implements MissingTranslationHandler {
  private readonly initialLanguage = selectedLanguage();

  handle({ key, translateService }: MissingTranslationHandlerParams): string {
    // The router can render before TranslationService.init() starts.
    const language = translateService.getCurrentLang() ?? this.initialLanguage;
    if (!Object.prototype.hasOwnProperty.call(HOME_LABELS, language)) return key;
    const label = getValue(HOME_LABELS[language as LanguageCode], key);
    return typeof label === 'string' ? label : key;
  }
}

export function provideAppTranslations() {
  return provideTranslateService({
    loader: provideTranslateLoader(StaticTranslationLoader),
    missingTranslationHandler: provideMissingTranslationHandler(StartupHomeLabels),
  });
}
