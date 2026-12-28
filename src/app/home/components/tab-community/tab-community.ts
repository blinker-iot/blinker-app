import { AfterViewChecked, ChangeDetectionStrategy, Component, ElementRef, OnDestroy, signal, ViewChild } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { NavigationEnd, Router } from '@angular/router';
import { IonButtons, IonContent, IonHeader, IonModal, IonTitle, IonToolbar } from '@ionic/angular/standalone';
import { TranslatePipe, TranslateService } from '@ngx-translate/core';
import type { Subscription } from 'rxjs';

import {
  COMMUNITY_CATEGORIES, COMMUNITY_PRODUCTS, COMMUNITY_STORIES, CommunityCategoryId,
  filterCommunityStories, matchesTranslatedContent, pageCommunityItems,
} from '../../community-content';

import { ProjectCard, ProjectNetworkError, readProjects } from './project-feed';
import { officialPoster, officialTemplates, type OfficialTemplate } from './official-templates';
import { OfficialTemplateDetailComponent } from './official-template-detail';

type OverlayView = { opened: boolean; closing?: Promise<boolean>; finishGesture?: () => void };
type TemplateView = OverlayView & { item: OfficialTemplate; pictureExit?: Promise<boolean> };
type PictureView = OverlayView & { path: string; zoomed: boolean; owner?: TemplateView };

@Component({
  selector: 'app-tab-community',
  templateUrl: 'tab-community.html',
  styleUrls: ['tab-community.scss'],
  standalone: true,
  changeDetection: ChangeDetectionStrategy.Eager,
  host: {
    '(window:offline)': 'networkChanged(false)',
    '(window:online)': 'networkChanged(true)',
  },
  imports: [FormsModule, IonHeader, IonToolbar, IonTitle, IonButtons, IonContent, IonModal, TranslatePipe,
    OfficialTemplateDetailComponent],
})
export class TabCommunityComponent implements AfterViewChecked, OnDestroy {
  @ViewChild(IonContent) private content?: IonContent;
  @ViewChild('categoryTabs') private categoryTabs?: ElementRef<HTMLElement>;
  @ViewChild('detailOverlay') detailOverlay?: Pick<IonModal, 'dismiss'>;
  @ViewChild('pictureOverlay') pictureOverlay?: Pick<IonModal, 'dismiss'>;
  readonly categories = COMMUNITY_CATEGORIES;
  readonly inspirationCards = COMMUNITY_STORIES;
  readonly products = COMMUNITY_PRODUCTS;
  readonly poster = officialPoster;
  detail?: TemplateView;
  picture?: PictureView;
  private overlayNavigation?: Subscription;
  private online = navigator.onLine !== false;
  private tabActive = true;
  private request?: AbortController;
  private timeoutId?: number;
  private readonly projectCards = signal<ProjectCard[]>([]);
  private readonly feedStatus = signal<'idle' | 'loading' | 'ready' | 'empty' | 'offline' | 'error'>(
    this.online ? 'idle' : 'offline',
  );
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
  get templatePage() {
    const keyword = this.keyword.trim().toLowerCase();
    const matches = officialTemplates.filter(item => !keyword ||
      (item.name + ' ' + item.category).toLowerCase().includes(keyword));
    return pageCommunityItems(matches, this.positions.templates.page);
  }
  get visibleTemplates() {
    if (this.activeCategory === 'templates') return this.templatePage.items;
    return this.activeCategory === 'recommended' ? this.templatePage.items.slice(0, 2) : [];
  }
  get pagination() {
    if (this.activeCategory === 'templates') return this.templatePage;
    return this.activeCategory === 'products' ? this.productPage : this.storyPage;
  }

  openTemplate(item: OfficialTemplate): void {
    if (!this.tabActive || this.destroyed || this.detail || this.picture) return;
    this.detail = { item, opened: true };
    this.watchOverlayNavigation();
  }

  openPicture(path: string, owner?: TemplateView): void {
    if (!this.tabActive || this.destroyed || this.picture || this.detail !== owner) return;
    if (owner) {
      if (!owner.opened || (owner.item.screenshot.path !== path &&
        !owner.item.projectImages.some(image => image.path === path))) return;
    } else if (!this.poster || path !== this.poster.path) return;
    this.picture = { path, owner, opened: true, zoomed: false };
    this.watchOverlayNavigation();
  }

  private watchOverlayNavigation(): void {
    if (this.overlayNavigation) return;
    // Leaving the entire tabs outlet can cache this tab without a child leave event.
    // A cancelled navigation must leave the detail (and any saved result) available.
    this.overlayNavigation = this.router.events.subscribe(event => {
      if (event instanceof NavigationEnd && event.urlAfterRedirects.split(/[?#]/, 1)[0] !== '/home/community') {
        this.closeOverlays();
      }
    });
  }

  private stopWatchingIfClosed(): void {
    if (this.picture || this.detail) return;
    this.overlayNavigation?.unsubscribe();
    this.overlayNavigation = undefined;
  }

  templatePresented(view: TemplateView): void {
    // Ionic defers the first present() to the next frame. A close before
    // that frame can return false, followed by a real presentation.
    if (!view.opened) void this.closeTemplate(view);
  }

  picturePresented(image: PictureView): void {
    if (!image.opened) void this.closePicture(image);
  }

  overlayWillDismiss(view: OverlayView): void {
    view.opened = false;
    // A backdrop or hardware back dismissal may already be animating when
    // navigation begins. Join that exit instead of dismissing the modal again.
    if (!view.closing) {
      view.closing = new Promise<boolean>(resolve => { view.finishGesture = () => resolve(true); });
    }
  }

  closeTemplate(view: TemplateView): Promise<boolean> {
    if (this.detail !== view) return Promise.resolve(false);
    return this.dismissOverlay(view, this.detailOverlay);
  }

  closePicture(image: PictureView): Promise<boolean> {
    if (this.picture !== image) return Promise.resolve(false);
    // Retrying a refused picture exit must also finish the pending departure
    // from its detail. A normal zoom close leaves the detail open.
    if (image.owner && this.detail === image.owner && !image.owner.opened && !image.closing) {
      return this.closeTemplate(image.owner);
    }
    return this.dismissOverlay(image, this.pictureOverlay);
  }

  private dismissOverlay(view: TemplateView | PictureView, modal: Pick<IonModal, 'dismiss'> | undefined): Promise<boolean> {
    if (view.closing) return view.closing;
    view.opened = false;
    // Reserve before calling Ionic: a second leave signal must join this
    // entire operation, including the time spent waiting for the picture.
    let finish!: (ok: boolean) => void;
    const closing = new Promise<boolean>(resolve => { finish = resolve; });
    view.closing = closing;
    const run = async () => {
      let closed = false;
      try {
        if ('item' in view) {
          // Ionic counts non-hidden overlays before the animation. Its
          // didDismiss event precedes overlay-hidden, so await dismiss() itself.
          const image = this.picture;
          const exit = image?.owner === view ? this.dismissOverlay(image, this.pictureOverlay) : view.pictureExit;
          if (exit && !(await exit)) return;
          if (this.detail !== view || this.detailOverlay !== modal || this.picture) return;
        }
        // There is no modal yet if the tab left before the inline view mounted.
        if (modal && !(await modal.dismiss())) return;
        if ('item' in view) this.templateDismissed(view);
        else this.pictureDismissed(view);
        closed = true;
      } catch {
        // Keep this view available for an explicit close retry.
      } finally {
        view.closing = undefined;
        finish(closed);
      }
    };
    void run();
    return closing;
  }

  templateDismissed(view: TemplateView): void {
    if (this.detail !== view) return;
    view.opened = false;
    view.finishGesture?.();
    this.detail = undefined;
    if (this.picture?.owner === view && this.picture.opened) void this.closePicture(this.picture);
    this.stopWatchingIfClosed();
  }

  pictureDismissed(image: PictureView): void {
    if (this.picture !== image) return;
    image.opened = false;
    // The event can remove the inline view before Ionic finishes dismiss().
    // Keep the same exit available to a navigation arriving in that gap.
    const { owner, closing } = image;
    if (owner && closing) {
      owner.pictureExit = closing;
      void closing.then(() => {
        if (owner.pictureExit === closing) owner.pictureExit = undefined;
      });
    }
    image.finishGesture?.();
    this.picture = undefined;
    this.stopWatchingIfClosed();
  }

  private closeOverlays(): void {
    // The full-size picture is a sibling of the detail, not a nested Ionic modal.
    if (this.detail) void this.closeTemplate(this.detail);
    else if (this.picture) void this.closePicture(this.picture);
  }

  ionViewWillLeave(): void {
    this.closeOverlays();
  }

  constructor(private translate: TranslateService, private readonly router: Router) {}

  ionViewWillEnter() {
    this.tabActive = true;
    if (this.projectState === 'idle') this.reloadProjects();
  }

  ionViewDidLeave() {
    this.tabActive = false;
    this.clearProjects();
  }

  get projectState() { return this.feedStatus(); }

  get visibleProjects() {
    const keyword = this.keyword.trim().toLowerCase();
    return this.projectCards().filter(card => !keyword
      || card.title.toLowerCase().includes(keyword) || card.summary.toLowerCase().includes(keyword)).slice(0, 6);
  }

  networkChanged(online: boolean) {
    if (this.online === online) return;
    this.online = online;
    // Keep only this open gallery's anonymous cards searchable during an
    // interruption. Leaving the tab or category still releases the list.
    this.cancelProjectRequest();
    this.feedStatus.set(online ? 'idle' : 'offline');
    if (online) this.reloadProjects();
  }

  coverFailed(event: Event) {
    if (event.target instanceof HTMLImageElement) event.target.hidden = true;
  }

  reloadProjects() {
    if (this.destroyed || !this.tabActive || this.activeCategory !== 'projects' || !this.online || this.request) return;
    if (typeof AbortController !== 'function' || typeof fetch !== 'function') {
      this.feedStatus.set('error');
      return;
    }
    const request = new AbortController();
    this.request = request;
    this.feedStatus.set('loading');
    this.timeoutId = window.setTimeout(() => {
      if (this.request !== request) return;
      this.cancelProjectRequest();
      this.feedStatus.set('error');
    }, 10000);
    void readProjects(request.signal).then(cards => {
      if (this.request !== request) return;
      this.projectCards.set(cards);
      this.feedStatus.set(cards.length ? 'ready' : 'empty');
    }).catch(error => {
      if (this.request !== request) return;
      if (!(error instanceof ProjectNetworkError)) this.projectCards.set([]);
      this.feedStatus.set('error');
    }).finally(() => {
      if (this.request === request) {
        window.clearTimeout(this.timeoutId);
        this.request = undefined;
      }
    });
  }

  private cancelProjectRequest() {
    window.clearTimeout(this.timeoutId);
    this.request?.abort();
    this.request = undefined;
  }

  private clearProjects() {
    this.cancelProjectRequest();
    this.projectCards.set([]);
    this.feedStatus.set(this.online ? 'idle' : 'offline');
    this.positions.projects.scrollTop = 0;
  }

  selectCategory(category: CommunityCategoryId) {
    if (category === this.activeCategory) return;
    this.rememberScroll();
    if (this.activeCategory === 'projects') this.clearProjects();
    this.activeCategory = category;
    if (category === 'projects') this.reloadProjects();
    this.requestScrollRestore();
  }

  viewAll(category: CommunityCategoryId) {
    this.selectCategory(category);
    this.positions[category].scrollTop = 0;
    this.requestScrollRestore();
  }

  // Normal tab changes retain a query. These shortcuts promise an unfiltered destination.
  browseCategory(category: 'projects' | 'inspiration') {
    this.searchVisible = false;
    this.searchKeyword = '';
    this.viewAll(category);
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

  ngOnDestroy() {
    this.ionViewWillLeave();
    this.overlayNavigation?.unsubscribe();
    this.destroyed = true; this.clearProjects(); this.scrollRevision++; this.scrollElement = undefined;
  }
}
