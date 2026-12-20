import { AfterViewChecked, ChangeDetectionStrategy, Component, Directive, ElementRef, inject, NgZone, OnDestroy, signal, ViewChild } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { Capacitor } from '@capacitor/core';
import { IonButtons, IonContent, IonHeader, IonTitle, IonToolbar } from '@ionic/angular/standalone';
import { TranslatePipe, TranslateService } from '@ngx-translate/core';

import {
  COMMUNITY_CATEGORIES, COMMUNITY_PRODUCTS, COMMUNITY_STORIES, CommunityCategoryId,
  filterCommunityStories, matchesTranslatedContent, pageCommunityItems,
} from '../../community-content';

// Capacitor's Android WebMessageListener filters subframes and exposes event
// methods. The legacy addJavascriptInterface bridge only exposes postMessage
// and injects it into every frame. Never load a remote page in that WebView
// or in a native runtime for which subframe isolation is not established.
export function supportsProjectFrame(platform: string, origin: string, bridge?: {
  postMessage?: unknown; addEventListener?: unknown; removeEventListener?: unknown;
}, userAgent = navigator.userAgent): boolean {
  if (origin === 'https://hub.yiyu.pro') return false;
  if (platform === 'web') return !bridge;
  // The Honor WebView based on Chromium 99 can terminate the renderer on
  // this embed even with an isolated bridge. Use the existing link and
  // local examples on older or unidentified Android engines.
  const chromium = /\bChrome\/(\d+)\./.exec(userAgent);
  if (!chromium || Number(chromium[1]) < 100) return false;
  return platform === 'android' && typeof bridge?.postMessage === 'function'
    && typeof bridge.addEventListener === 'function' && typeof bridge.removeEventListener === 'function';
}

// One timer per actual frame. Removing the iframe on leave, offline or local
// mode also removes its timer. No reads of the remote document or retry loop.
@Directive({
  selector: 'iframe[hubHint]',
  standalone: true,
  exportAs: 'hubHint',
  host: { '(load)': 'onLoad()' },
})
export class HubHintDirective implements OnDestroy {
  readonly message = signal('COMMUNITY.HUB_WAIT');
  private readonly zone = inject(NgZone);
  private readonly delay = this.zone.runOutsideAngular(() =>
    window.setTimeout(() => this.zone.run(() => this.message.set('COMMUNITY.HUB_SLOW')), 8000));

  onLoad() {
    // Even an empty or blocked cross-origin response can fire load.
    window.clearTimeout(this.delay);
    if (this.message()) this.message.set('COMMUNITY.HUB_BLANK');
  }

  dismiss() {
    window.clearTimeout(this.delay);
    this.message.set('');
  }

  ngOnDestroy() { window.clearTimeout(this.delay); }
}

@Component({
  selector: 'app-tab-community',
  templateUrl: 'tab-community.html',
  styleUrls: ['tab-community.scss'],
  standalone: true,
  changeDetection: ChangeDetectionStrategy.Eager,
  host: {
    '(window:offline)': 'online.set(false)',
    '(window:online)': 'online.set(true)',
  },
  imports: [FormsModule, IonHeader, IonToolbar, IonTitle, IonButtons, IonContent, TranslatePipe, HubHintDirective],
})
export class TabCommunityComponent implements AfterViewChecked, OnDestroy {
  @ViewChild(IonContent) private content?: IonContent;
  @ViewChild('categoryTabs') private categoryTabs?: ElementRef<HTMLElement>;
  readonly categories = COMMUNITY_CATEGORIES;
  readonly inspirationCards = COMMUNITY_STORIES;
  readonly products = COMMUNITY_PRODUCTS;
  readonly online = signal(navigator.onLine !== false);
  readonly tabActive = signal(true);
  readonly supportsFrame = supportsProjectFrame(Capacitor.getPlatform(), location.origin,
    (window as Window & { androidBridge?: Parameters<typeof supportsProjectFrame>[2] }).androidBridge);
  showProjects = true;
  activeCategory: CommunityCategoryId = 'recommended';
  searchVisible = false;
  private keyword = '';
  private readonly positions = Object.fromEntries(COMMUNITY_CATEGORIES.map(({ id }) =>
    [id, { page: 1, scrollTop: 0 }])) as Record<CommunityCategoryId, { page: number; scrollTop: number }>;
  private scrollElement?: HTMLElement;
  private restorePending = false;
  private scrollRevision = 0;
  private destroyed = false;

  get searchKeyword() { return this.keyword; }
  set searchKeyword(value: string) {
    if (value === this.keyword) return;
    this.keyword = value;
    for (const position of Object.values(this.positions)) { position.page = 1; position.scrollTop = 0; }
    this.requestScrollRestore();
  }

  get filteredCards() {
    return filterCommunityStories(this.activeCategory, this.searchKeyword, key => this.translate.instant(key));
  }

  get filteredProducts() {
    if (this.activeCategory !== 'recommended' && this.activeCategory !== 'products') return [];
    return this.products.filter(product => matchesTranslatedContent(
      this.searchKeyword, key => this.translate.instant(key), product.nameKey, product.descriptionKey,
    ));
  }

  get recommendedSections() {
    return this.categories.filter(category => category.id === 'inspiration' || category.id === 'tips')
      .map(category => ({ ...category, cards: filterCommunityStories(
        category.id, this.searchKeyword, key => this.translate.instant(key),
      ).slice(0, 2) })).filter(section => section.cards.length > 0);
  }

  get storyPage() { return pageCommunityItems(this.filteredCards, this.positions[this.activeCategory].page); }
  get productPage() { return pageCommunityItems(this.filteredProducts, this.positions[this.activeCategory].page); }
  get pagination() { return this.activeCategory === 'products' ? this.productPage : this.storyPage; }

  constructor(private translate: TranslateService) {}

  ionViewWillEnter() { this.tabActive.set(true); }
  ionViewDidLeave() { this.tabActive.set(false); }

  toggleProjects() {
    if (!this.showProjects) this.rememberScroll();
    this.showProjects = !this.showProjects;
    this.scrollRevision++;
    this.scrollElement = undefined;
    this.restorePending = !this.showProjects;
  }

  selectCategory(category: CommunityCategoryId) {
    if (category === this.activeCategory) return;
    this.rememberScroll();
    this.activeCategory = category;
    this.requestScrollRestore();
  }

  viewAll(category: CommunityCategoryId) {
    this.selectCategory(category);
    this.positions[category].scrollTop = 0;
    this.requestScrollRestore();
  }

  selectPage(page: number) {
    if (!Number.isSafeInteger(page) || page < 1 || page > this.pagination.pageCount) return;
    this.positions[this.activeCategory] = { page, scrollTop: 0 };
    this.requestScrollRestore();
  }

  toggleSearch() {
    this.searchVisible = !this.searchVisible;
    if (!this.searchVisible) this.searchKeyword = '';
  }

  rememberScroll(event?: { detail: { scrollTop: number } }) {
    if (this.restorePending) return;
    const top = this.scrollElement?.scrollTop ?? event?.detail.scrollTop;
    if (top !== undefined) this.positions[this.activeCategory].scrollTop = Math.max(0, top);
  }

  private requestScrollRestore() { this.restorePending = true; this.scrollRevision++; }

  ngAfterViewChecked() {
    if (!this.restorePending || !this.content) return;
    this.restorePending = false;
    const tabs = this.categoryTabs?.nativeElement;
    const selected = tabs?.querySelector<HTMLElement>('[aria-pressed="true"]');
    if (tabs && selected) {
      const start = selected.offsetLeft, end = start + selected.offsetWidth;
      if (start < tabs.scrollLeft) tabs.scrollLeft = start;
      else if (end > tabs.scrollLeft + tabs.clientWidth) tabs.scrollLeft = end - tabs.clientWidth;
    }
    const revision = this.scrollRevision;
    const category = this.activeCategory;
    const top = this.positions[category].scrollTop;
    // Resolve the existing Ionic owner after Angular has rendered the new list.
    // No timers or second scroll container; late results cannot scroll another view.
    void this.content.getScrollElement().then(element => {
      if (this.destroyed || revision !== this.scrollRevision || category !== this.activeCategory) return;
      this.scrollElement = element;
      element.scrollTop = top;
    }).catch(() => { /* Keep content usable without starting a scroll-owner retry loop. */ });
  }

  ngOnDestroy() { this.destroyed = true; this.scrollRevision++; this.scrollElement = undefined; }
}
