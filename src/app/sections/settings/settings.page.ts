import { ChangeDetectionStrategy, Component, signal } from '@angular/core';
import { ActivatedRoute } from '@angular/router';
import { AsyncPipe } from '@angular/common';
import { UpdateService } from '../../core/services/update.service';
import { createVersionLabel } from '../../core/services/app-version-label';
import {
  IonBackButton,
  IonButtons,
  IonContent,
  IonHeader,
  IonSpinner,
  IonTitle,
  IonToolbar,
} from '@ionic/angular/standalone';
import { TranslatePipe } from '@ngx-translate/core';
import { AuthService } from '../../core/services/auth.service';
import { ViewService } from '../../core/services/view.service';
import {
  LanguageOption,
  TranslationService,
} from '../../core/services/translation.service';
import { LanguageCode } from '../../core/services/translation.loader';
import { homeCardStyle, type HomeCardStyle } from '../../core/services/home-card-style';
import { ThemeLinkService } from '../../core/services/theme-link';
import { AppTheme } from '../../core/theme/theme';
import {
  getServiceRegion,
  SERVICE_REGIONS,
  ServiceRegion,
} from '../../configs/service-region.config';

@Component({
  selector: 'app-settings',
  standalone: true,
  templateUrl: './settings.page.html',
  styleUrls: ['./settings.page.scss'],
  changeDetection: ChangeDetectionStrategy.Eager,
  imports: [
    IonBackButton,
    IonButtons,
    IonContent,
    IonHeader,
    IonSpinner,
    IonTitle,
    IonToolbar,
    TranslatePipe,
    AsyncPipe,
  ],
})
export class SettingsPage {
  readonly languageList: readonly LanguageOption[];
  readonly defaultBackHref: string;
  readonly serviceRegions = SERVICE_REGIONS;
  readonly versionLabel = createVersionLabel();

  readonly homeStyle = homeCardStyle;
  homeSaveFailed = false;

  selectHomeStyle(style: HomeCardStyle): void {
    this.homeSaveFailed = !this.themeLink.selectHome(style, this.currentTheme);
  }

  toggleThemeLink(): void {
    this.homeSaveFailed = !this.themeLink.setEnabled(!this.themeLink.enabled());
  }

  languageSaveFailed = false;
  regionChangeFailed = false;
  private readonly pendingLanguage = signal<LanguageCode | undefined>(undefined);
  private readonly pendingRegion = signal<ServiceRegion | undefined>(undefined);

  get languageSaving(): boolean {
    return this.pendingLanguage() !== undefined;
  }

  get switchingRegion(): boolean {
    return this.pendingRegion() !== undefined;
  }

  get currentTheme(): AppTheme {
    return this.viewService.theme;
  }

  get currentLanguage(): LanguageCode {
    return this.translationService.getSelectedLanguage();
  }

  get currentLanguageName(): string {
    return this.languageList.find(language => language.code === this.currentLanguage)?.name
      || this.currentLanguage;
  }

  get selectedLanguage(): LanguageCode {
    return this.pendingLanguage() ?? this.currentLanguage;
  }

  get selectedRegion(): ServiceRegion {
    return this.pendingRegion() ?? this.currentRegion;
  }

  get currentRegion(): ServiceRegion {
    return getServiceRegion();
  }

  constructor(
    private viewService: ViewService,
    private translationService: TranslationService,
    private authService: AuthService,
    route: ActivatedRoute,
    public readonly updates: UpdateService,
    readonly themeLink: ThemeLinkService,
  ) {
    this.languageList = this.translationService.getLanguageList();
    this.defaultBackHref =
      route.snapshot.queryParamMap.get('from') === 'login'
        ? '/login'
        : '/home/profile';
  }

  ionViewWillEnter(): void { void this.updates.init(); }

  selectTheme(theme: AppTheme): void {
    if (theme !== 'light' && theme !== 'dark') return;
    if (this.themeLink.enabled()) {
      this.homeSaveFailed = !this.themeLink.selectHome(this.homeStyle(), theme);
    } else {
      this.viewService.setTheme(theme);
    }
  }

  async selectLanguage(language: LanguageCode): Promise<void> {
    if (this.languageSaving || language === this.currentLanguage
      || !this.languageList.some(option => option.code === language)) return;
    this.pendingLanguage.set(language);
    this.languageSaveFailed = false;
    try {
      await this.translationService.setLanguage(language);
    } catch {
      this.languageSaveFailed = true;
    } finally {
      this.pendingLanguage.set(undefined);
    }
  }

  async selectRegion(region: ServiceRegion): Promise<void> {
    if (this.switchingRegion || region === this.currentRegion || !this.serviceRegions.includes(region)) return;

    this.pendingRegion.set(region);
    this.regionChangeFailed = false;

    try {
      await this.authService.logout(region);
    } catch {
      this.regionChangeFailed = true;
    } finally {
      this.pendingRegion.set(undefined);
    }
  }
}
