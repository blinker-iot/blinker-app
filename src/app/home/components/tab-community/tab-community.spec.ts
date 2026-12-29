import { TestBed } from '@angular/core/testing';
import { NavigationCancel, NavigationEnd, provideRouter, Router } from '@angular/router';
import { ModalController, provideIonicAngular } from '@ionic/angular/standalone';
import { TranslateService, provideTranslateService } from '@ngx-translate/core';
import { EMPTY, Subject } from 'rxjs';
import { PROJECT_FEED, publicProjectCards } from './project-feed';
import { TabCommunityComponent } from './tab-community';
import { OfficialTemplateOverlayComponent, type TemplateOverlayContent } from './official-template-overlay';
import type { DataService } from '../../../core/services/data.service';
import { officialTemplates } from './official-templates';
import workspace from '../../../../../angular.json';

const labels: Record<string, string> = {
  CATEGORY_PROJECTS: 'Project gallery', CATEGORY_TEMPLATES: 'Interface templates', CATEGORY_HARDWARE: 'Official hardware',
  PROJECTS_EMPTY: 'No projects', PROJECTS_FAILED: 'Cannot load projects', PROJECTS_RETRY: 'Retry',
  PROJECTS_VIEWS: 'Views', PROJECTS_FAVORITES: 'Favorites',
  PROJECT_HUB: 'aily Project', OPEN_HUB: 'Open in a browser', LOCAL_EXAMPLES: 'Local examples',
  HUB_OFFLINE: 'Offline',
  HUB_WAIT: 'Loading…', HUB_SLOW: 'Still waiting?', HUB_BLANK: 'Blank page?',
  HUB_OPEN: 'Open separately', HUB_DISMISS: 'Dismiss tip',
  SEARCH: 'Search content', CLOSE_SEARCH: 'Close search', CATEGORY_FILTER: 'Filter content',
  SEARCH_PLACEHOLDER: 'Search ideas, products, and tips',
  CATEGORY_RECOMMENDED: 'Recommended', CATEGORY_INSPIRATION: 'Smart ideas',
  CATEGORY_PRODUCTS: 'Product guide', CATEGORY_TIPS: 'Tips', CATEGORY_EVENTS: 'Events',
  SMART_INSPIRATION: 'Smart ideas', COMING_SOON: 'Coming soon',
  VIEW_ALL: 'View all', PRODUCT_PREVIEW: 'Product preview',
  PREVIOUS_PAGE: 'Previous page', NEXT_PAGE: 'Next page',
  PAGE_STATUS: 'Page {{page}} of {{total}}', PAGINATION: 'Content pages',
  DAILY_CLEANING_TITLE: 'Everyday cleaning automation',
  DAILY_CLEANING_DESCRIPTION: 'Set a schedule and come home to a tidy space',
  KITCHEN_AIR_TITLE: 'Kitchen air management guide',
  KITCHEN_AIR_DESCRIPTION: 'Link cooking-fume detection with air purification',
  OMNI_STATION_NAME: 'Omni Base Station',
  OMNI_STATION_DESCRIPTION: 'Cleaning, dust collection, and drying in one',
  LOCAL_PREVIEW_NOTE: 'Local examples for preview only.',
  PRODUCT_PREVIEW_STATUS: 'Product example, not a release announcement.',
  NO_RESULTS: 'No matching content. Change category or keyword.',
  DAILY_CLEANING_META: '8 min read · 12K views',
  KITCHEN_AIR_META: '6 min read · 8,643 views',
  OMNI_STATION_LAUNCH: 'Coming in Q3 2026',
};

const categories = [
  ['recommended', 2, 1], ['inspiration', 1, 0], ['products', 0, 1],
  ['tips', 1, 0], ['events', 0, 0],
] as const;

describe('discover local content filtering', () => {
  function component() {
    // Direct construction only needs the tab's router event stream.
    const router: Pick<Router, 'events'> = { events: EMPTY };
    return new TabCommunityComponent({
      instant: (key: string) => labels[key.replace(/^COMMUNITY\./, '')] ?? key,
    } as TranslateService, router as unknown as Router, {} as ModalController, {} as DataService);
  }

  it.each(categories)('filters %s consistently across stories and products', (id, stories, products) => {
    const page = component();
    page.selectCategory(id);
    expect(page.filteredCards).toHaveLength(stories);
    expect(page.filteredProducts).toHaveLength(products);
  });

  it.each([
    ['  CLEANING AUTOMATION  ', 1, 0], ['tidy', 1, 0], ['FUME', 1, 0],
    ['  OMNI  ', 0, 1], ['DRYING', 0, 1], ['not-in-local-content', 0, 0],
  ] as const)('matches translated titles and descriptions for %s', (keyword, stories, products) => {
    const page = component();
    page.searchKeyword = keyword;
    expect(page.filteredCards).toHaveLength(stories);
    expect(page.filteredProducts).toHaveLength(products);
  });

  it('does not let search bypass category filtering and clears it only when closed', () => {
    const page = component();
    page.toggleSearch();
    page.searchKeyword = 'omni';
    page.selectCategory('inspiration');
    expect(page.searchKeyword).toBe('omni');
    expect(page.filteredCards).toHaveLength(0);
    expect(page.filteredProducts).toHaveLength(0);
    page.toggleSearch();
    expect(page.searchVisible).toBe(false);
    expect(page.searchKeyword).toBe('');
    expect(page.filteredCards).toHaveLength(1);
    expect(page.filteredProducts).toHaveLength(0);
  });
});

describe('official template overlay ownership', () => {
  function modal() {
    const el = document.createElement('div');
    return Object.assign(el, {
      present: vi.fn(async (): Promise<void> => {}),
      dismiss: vi.fn(async () => true),
      remove: vi.fn(),
      fire: (event: string) => el.dispatchEvent(new CustomEvent(event)),
    });
  }

  function community() {
    const events = new Subject<NavigationEnd | NavigationCancel>();
    const create = vi.fn(async (_options: Parameters<ModalController['create']>[0]) => modal());
    const data = { sessionEpoch: 1, auth: { uuid: 'one' } };
    const page = new TabCommunityComponent({} as TranslateService, { events } as unknown as Router,
      { create } as unknown as ModalController, data as unknown as DataService);
    const content = (index: number) => create.mock.calls[index][0].componentProps!['content'] as TemplateOverlayContent;
    return { page, events, data, create, content };
  }

  async function opened() {
    const f = community();
    const dialog = modal();
    f.create.mockResolvedValueOnce(dialog);
    await f.page.openTemplate(officialTemplates[0]);
    expect(dialog.present).toHaveBeenCalledTimes(1);
    return { ...f, view: f.page.detail!, dialog, dismiss: dialog.dismiss };
  }

  it('closes both sibling overlays on external navigation without relying on a tab leave callback', async () => {
    const { page, events, view, dismiss, create } = await opened();
    const photo = modal(), pictureDismiss = photo.dismiss;
    create.mockResolvedValueOnce(photo);
    await page.openPicture(view.item.projectImages[0].path, view);
    const image = page.picture!;
    expect(image.owner).toBe(view);
    expect(photo.present).toHaveBeenCalledTimes(1);
    events.next(new NavigationCancel(1, '/device/a', 'cancelled'));
    expect(pictureDismiss).not.toHaveBeenCalled();
    expect(dismiss).not.toHaveBeenCalled();
    events.next(new NavigationEnd(2, '/outside', '/device/a'));
    expect(image.opened).toBe(false);
    expect(view.opened).toBe(false);
    expect(pictureDismiss).toHaveBeenCalledTimes(1);
    expect(dismiss).not.toHaveBeenCalled();
    expect(await view.closing).toBe(true);
    expect(dismiss).toHaveBeenCalledTimes(1);
    expect(page.picture).toBeUndefined();
    expect(page.detail).toBeUndefined();
    expect(events.observed).toBe(false);
  });

  async function withPicture() {
    const fixture = await opened();
    const { page, view } = fixture;
    const photo = modal();
    fixture.create.mockResolvedValueOnce(photo);
    await page.openPicture(view.item.screenshot.path, view);
    expect(photo.present).toHaveBeenCalledTimes(1);
    return { ...fixture, photo, pictureDismiss: photo.dismiss, image: page.picture! };
  }

  async function withDelayedPictureExit() {
    const fixture = await withPicture();
    let hidden!: (ok: boolean) => void;
    fixture.pictureDismiss.mockImplementationOnce(() => new Promise<boolean>(resolve => { hidden = resolve; }));
    return { ...fixture, finishHiding: () => hidden(true) };
  }

  it('shares the whole leave operation and waits past picture didDismiss for Ionic to finish hiding it', async () => {
    const { page, events, view, image, photo, pictureDismiss, dismiss, finishHiding } = await withDelayedPictureExit();
    const closing = page.closeTemplate(view);
    photo.fire('ionModalWillDismiss');
    page.ionViewWillLeave();
    events.next(new NavigationEnd(3, '/home/device', '/home/device'));
    expect(page.closeTemplate(view)).toBe(closing);
    expect(page.closePicture(image)).toBe(image.closing);
    expect(pictureDismiss).toHaveBeenCalledTimes(1);
    expect(dismiss).not.toHaveBeenCalled();
    photo.fire('ionModalDidDismiss');
    await Promise.resolve();
    expect(page.picture).toBeUndefined();
    expect(page.closeTemplate(view)).toBe(closing);
    expect(dismiss).not.toHaveBeenCalled();
    finishHiding();
    expect(await closing).toBe(true);
    expect(dismiss).toHaveBeenCalledTimes(1);
    expect(page.detail).toBeUndefined();
    expect(events.observed).toBe(false);
  });

  it('waits for a close button dismissal even if navigation starts just after picture didDismiss', async () => {
    const { page, view, image, photo, pictureDismiss, dismiss, finishHiding } = await withDelayedPictureExit();
    const pictureExit = page.closePicture(image);
    photo.fire('ionModalDidDismiss');
    const closing = page.closeTemplate(view);
    await Promise.resolve();
    expect(dismiss).not.toHaveBeenCalled();
    finishHiding();
    expect(await pictureExit).toBe(true);
    expect(await closing).toBe(true);
    expect(pictureDismiss).toHaveBeenCalledTimes(1);
    expect(dismiss).toHaveBeenCalledTimes(1);
  });

  it('waits for an in-progress backdrop dismissal without starting another picture animation', async () => {
    const { page, view, photo, pictureDismiss, dismiss } = await withPicture();
    photo.fire('ionModalWillDismiss');
    const closing = page.closeTemplate(view);
    page.ionViewWillLeave();
    await Promise.resolve();
    expect(pictureDismiss).not.toHaveBeenCalled();
    expect(dismiss).not.toHaveBeenCalled();
    photo.fire('ionModalDidDismiss');
    expect(dismiss).not.toHaveBeenCalled();
    expect(await closing).toBe(true);
    expect(dismiss).toHaveBeenCalledTimes(1);
  });

  it.each(['false', 'throw'] as const)('keeps both views when picture dismiss returns %s and allows a retry', async failure => {
    const { page, view, events, image, pictureDismiss, dismiss } = await withPicture();
    if (failure === 'false') pictureDismiss.mockResolvedValueOnce(false);
    else pictureDismiss.mockImplementationOnce(() => { throw new Error('picture dismissal'); });
    expect(await page.closeTemplate(view)).toBe(false);
    expect(page.detail).toBe(view);
    expect(page.picture).toBe(image);
    expect(events.observed).toBe(true);
    expect(dismiss).not.toHaveBeenCalled();
    expect(pictureDismiss).toHaveBeenCalledTimes(1);
    const retry = failure === 'false' ? page.closeTemplate(view) : page.closePicture(image);
    expect(await retry).toBe(true);
    expect(pictureDismiss).toHaveBeenCalledTimes(2);
    expect(dismiss).toHaveBeenCalledTimes(1);
    expect(page.picture).toBeUndefined();
    expect(page.detail).toBeUndefined();
    expect(events.observed).toBe(false);
  });

  it('retries only the detail if the picture closed but the detail dismissal failed', async () => {
    const { page, view, pictureDismiss, dismiss } = await withPicture();
    dismiss.mockRejectedValueOnce(new Error('detail dismissal'));
    expect(await page.closeTemplate(view)).toBe(false);
    expect(page.picture).toBeUndefined();
    expect(page.detail).toBe(view);
    expect(await page.closeTemplate(view)).toBe(true);
    expect(pictureDismiss).toHaveBeenCalledTimes(1);
    expect(dismiss).toHaveBeenCalledTimes(2);
    expect(page.detail).toBeUndefined();
  });

  it('does not dismiss a replacement detail when the earlier picture finishes late', async () => {
    const { page, view, create, dialog, photo, dismiss, finishHiding } = await withDelayedPictureExit();
    const closing = page.closeTemplate(view);
    photo.fire('ionModalDidDismiss');
    dialog.fire('ionModalDidDismiss');
    const replacement = modal(), nextDismiss = replacement.dismiss;
    create.mockResolvedValueOnce(replacement);
    await page.openTemplate(view.item);
    const next = page.detail!;
    finishHiding();
    expect(await closing).toBe(false);
    expect(dismiss).not.toHaveBeenCalled();
    expect(nextDismiss).not.toHaveBeenCalled();
    expect(next).not.toBe(view);
    expect(page.detail).toBe(next);
    expect(next.opened).toBe(true);
    page.ngOnDestroy();
  });

  it.each(['navigation', 'leave', 'destroy'] as const)('retires the standalone poster on %s', async reason => {
    const { page, events, create } = community();
    const poster = modal(), dismiss = poster.dismiss;
    create.mockResolvedValueOnce(poster);
    await page.openPicture(page.poster.path);
    const image = page.picture!;
    expect(image.path).toBe(page.poster.path);
    expect(page.detail).toBeUndefined();
    expect(poster.present).toHaveBeenCalledTimes(1);
    events.next(new NavigationEnd(1, '/home/community', '/home/community#templates'));
    expect(dismiss).not.toHaveBeenCalled();
    if (reason === 'navigation') events.next(new NavigationEnd(2, '/home/device', '/home/device'));
    if (reason === 'leave') page.ionViewWillLeave();
    if (reason === 'destroy') page.ngOnDestroy();
    expect(dismiss).toHaveBeenCalledTimes(1);
    expect(image.opened).toBe(false);
    await Promise.resolve();
    expect(page.picture).toBeUndefined();
    expect(events.observed).toBe(false);
  });

  it('ignores late events and resolution from an earlier opening of the same image', async () => {
    const { page, view, events, create, dismiss, image: first, photo, content, finishHiding } = await withDelayedPictureExit();
    const path = view.item.screenshot.path;
    first.zoomed = true;
    const closing = page.closePicture(first);
    photo.fire('ionModalDidDismiss');
    expect(page.detail).toBe(view);
    expect(events.observed).toBe(true);
    const replacement = modal(), nextDismiss = replacement.dismiss;
    create.mockResolvedValueOnce(replacement);
    await page.openPicture(path, view);
    const next = page.picture!;
    expect(next).not.toBe(first);
    expect(next.zoomed).toBe(false);
    finishHiding();
    await closing;
    content(1).close();
    photo.fire('ionModalWillDismiss');
    photo.fire('ionModalDidDismiss');
    await page.closePicture(first);
    expect(page.picture).toBe(next);
    expect(next.opened).toBe(true);
    expect(nextDismiss).not.toHaveBeenCalled();
    expect(dismiss).not.toHaveBeenCalled();
    await page.closeTemplate(view);
    expect(nextDismiss).toHaveBeenCalledTimes(1);
    expect(dismiss).toHaveBeenCalledTimes(1);
    expect(events.observed).toBe(false);
  });

  it('cannot open a picture from a retired detail, an arbitrary path or a different template', async () => {
    const { page, view } = await opened();
    page.openPicture(officialTemplates[1].screenshot.path, view);
    page.openPicture(page.poster.path);
    expect(page.picture).toBeUndefined();
    await page.closeTemplate(view);
    page.openPicture(view.item.screenshot.path, view);
    page.openPicture('https://unrelated.example/image');
    expect(page.picture).toBeUndefined();
  });

  it('dismisses only after a committed route change even if the tab receives no further view checks', async () => {
    const { page, events, view, dismiss } = await opened();
    events.next(new NavigationCancel(1, '/guide/key', 'cancelled'));
    events.next(new NavigationEnd(2, '/home/community', '/home/community?from=home'));
    events.next(new NavigationEnd(3, '/home/community', '/home/community#templates'));
    expect(view.opened).toBe(true);
    expect(dismiss).not.toHaveBeenCalled();
    events.next(new NavigationEnd(4, '/outside', '/home/device'));
    expect(dismiss).toHaveBeenCalledTimes(1);
    expect(view.opened).toBe(false);
    await Promise.resolve();
    expect(page.detail).toBeUndefined();
    expect(events.observed).toBe(false);
  });

  it('coalesces simultaneous close signals and ignores a late dismissal from an earlier template', async () => {
    const { page, events, view, dismiss, create, dialog, content } = await opened();
    let finish!: (ok: boolean) => void;
    dismiss.mockImplementationOnce(() => new Promise<boolean>(resolve => { finish = resolve; }));
    const closing = page.closeTemplate(view);
    page.ionViewWillLeave();
    events.next(new NavigationEnd(1, '/guide/key', '/guide/key'));
    expect(view.opened).toBe(false);
    expect(page.detail).toBe(view);
    expect(dismiss).toHaveBeenCalledTimes(1);
    dialog.fire('ionModalDidDismiss');
    page.ionViewWillEnter();
    const replacement = modal(), nextDismiss = replacement.dismiss;
    create.mockResolvedValueOnce(replacement);
    await page.openTemplate(officialTemplates[1]);
    const next = page.detail!;
    finish(true);
    await closing;
    content(0).close();
    content(0).enlarge(view.item.screenshot.path);
    dialog.fire('ionModalWillDismiss');
    dialog.fire('ionModalDidDismiss');
    expect(page.picture).toBeUndefined();
    await page.closeTemplate(view);
    expect(next.item).toBe(officialTemplates[1]);
    expect(page.detail).toBe(next);
    expect(next.opened).toBe(true);
    expect(nextDismiss).not.toHaveBeenCalled();
    page.ngOnDestroy();
    expect(nextDismiss).toHaveBeenCalledTimes(1);
    expect(events.observed).toBe(false);
  });

  it('dismisses a late first presentation only when the same view has already retired', async () => {
    const { page, create, content } = community();
    const dialog = modal();
    let presented!: () => void;
    dialog.present.mockImplementationOnce(() => new Promise<void>(resolve => { presented = resolve; }));
    dialog.dismiss.mockResolvedValueOnce(false);
    create.mockResolvedValueOnce(dialog);
    const pending = page.openTemplate(officialTemplates[0]);
    await Promise.resolve();
    expect(dialog.present).toHaveBeenCalledTimes(1);
    const view = page.detail!;
    page.ionViewWillLeave();
    const closing = view.closing!;
    expect(view.opened).toBe(false);
    expect(dialog.dismiss).not.toHaveBeenCalled();
    presented();
    await pending;
    expect(await closing).toBe(false);
    expect(page.detail).toBe(view);
    expect(dialog.dismiss).toHaveBeenCalledTimes(1);
    content(0).close();
    await view.closing;
    expect(dialog.dismiss).toHaveBeenCalledTimes(2);
    expect(page.detail).toBeUndefined();
  });

  it.each(['leave', 'account', 'destroy'] as const)('discards only its own unpresented controller after %s', async reason => {
    const { page, create, content, data } = community();
    const old = modal(), next = modal();
    let release!: (value: typeof old) => void;
    create.mockImplementationOnce(() => new Promise<typeof old>(resolve => { release = resolve; }));
    const pending = page.openTemplate(officialTemplates[0]);
    const stale = page.detail!;
    if (reason === 'account') data.sessionEpoch++;
    else if (reason === 'destroy') page.ngOnDestroy();
    else {
      page.ionViewWillLeave();
      expect(stale.opened).toBe(false);
      page.ionViewWillEnter();
      create.mockResolvedValueOnce(next);
      await page.openTemplate(stale.item);
    }
    release(old);
    await pending;
    expect(old.remove).toHaveBeenCalledTimes(1);
    expect(old.present).not.toHaveBeenCalled();
    expect(old.dismiss).not.toHaveBeenCalled();
    content(0).close();
    content(0).enlarge(stale.item.screenshot.path);
    expect(page.picture).toBeUndefined();
    expect(stale.opened).toBe(false);
    if (reason === 'leave') {
      expect(page.detail).not.toBe(stale);
      expect(page.detail?.opened).toBe(true);
      expect(next.present).toHaveBeenCalledTimes(1);
      expect(next.dismiss).not.toHaveBeenCalled();
      expect(next.remove).not.toHaveBeenCalled();
    } else expect(page.detail).toBeUndefined();
    page.ngOnDestroy();
  });

  it('discards a late picture without presenting it over another detail', async () => {
    const { page, view, create, dismiss, content } = await opened();
    const photo = modal(), next = modal();
    let release!: (el: typeof photo) => void;
    create.mockImplementationOnce(() => new Promise<typeof photo>(resolve => { release = resolve; }));
    const pending = page.openPicture(view.item.screenshot.path, view);
    const image = page.picture!;
    expect(await page.closeTemplate(view)).toBe(true);
    expect(dismiss).toHaveBeenCalledTimes(1);
    expect(image.opened).toBe(false);
    create.mockResolvedValueOnce(next);
    await page.openTemplate(officialTemplates[1]);
    release(photo);
    await pending;
    content(1).close();
    expect(photo.remove).toHaveBeenCalledTimes(1);
    expect(photo.present).not.toHaveBeenCalled();
    expect(page.detail?.item).toBe(officialTemplates[1]);
    expect(next.dismiss).not.toHaveBeenCalled();
    expect(next.remove).not.toHaveBeenCalled();
    page.ngOnDestroy();
  });

  it('discards a picture created after a gesture has started retiring its detail', async () => {
    const { page, view, create, dialog } = await opened();
    const photo = modal();
    create.mockResolvedValueOnce(photo);
    const pending = page.openPicture(view.item.screenshot.path, view);
    dialog.fire('ionModalWillDismiss');
    await pending;
    expect(page.picture).toBeUndefined();
    expect(photo.present).not.toHaveBeenCalled();
    expect(photo.remove).toHaveBeenCalledTimes(1);
    expect(page.detail).toBe(view);
    expect(view.opened).toBe(false);
    dialog.fire('ionModalDidDismiss');
    expect(page.detail).toBeUndefined();
  });

  it('waits for the picture enter transition on tab destruction before closing either overlay', async () => {
    const { page, view, create, dismiss } = await opened();
    const photo = modal();
    let presented!: () => void;
    photo.present.mockImplementationOnce(() => new Promise<void>(resolve => { presented = resolve; }));
    create.mockResolvedValueOnce(photo);
    const pending = page.openPicture(view.item.screenshot.path, view);
    await Promise.resolve();
    expect(photo.present).toHaveBeenCalledTimes(1);
    const image = page.picture!;
    page.ngOnDestroy();
    const closing = view.closing;
    expect(view.opened).toBe(false);
    expect(image.opened).toBe(false);
    expect(photo.dismiss).not.toHaveBeenCalled();
    expect(dismiss).not.toHaveBeenCalled();
    presented();
    await pending;
    expect(await closing).toBe(true);
    expect(photo.dismiss).toHaveBeenCalledTimes(1);
    expect(dismiss).toHaveBeenCalledTimes(1);
    expect(photo.dismiss.mock.invocationCallOrder[0]).toBeLessThan(dismiss.mock.invocationCallOrder[0]);
  });

  it('finishes the detail exit if its pending picture rejects before willPresent on leave', async () => {
    const { page, view, create, dismiss, events } = await opened();
    const photo = modal();
    let reject!: (error: Error) => void;
    photo.present.mockImplementationOnce(() => new Promise<void>((_, fail) => { reject = fail; }));
    create.mockResolvedValueOnce(photo);
    const pending = page.openPicture(view.item.screenshot.path, view);
    await Promise.resolve();
    expect(photo.present).toHaveBeenCalledTimes(1);
    const image = page.picture!;
    page.ionViewWillLeave();
    const pictureExit = image.closing, detailExit = view.closing;
    expect(image.opened).toBe(false);
    expect(view.opened).toBe(false);
    expect(dismiss).not.toHaveBeenCalled();
    reject(new Error('enter failed'));
    await pending;
    expect(await pictureExit).toBe(true);
    expect(await detailExit).toBe(true);
    expect(photo.remove).toHaveBeenCalledTimes(1);
    expect(photo.dismiss).not.toHaveBeenCalled();
    expect(dismiss).toHaveBeenCalledTimes(1);
    expect(photo.remove.mock.invocationCallOrder[0]).toBeLessThan(dismiss.mock.invocationCallOrder[0]);
    expect(page.picture).toBeUndefined();
    expect(page.detail).toBeUndefined();
    expect(events.observed).toBe(false);
  });

  it('retains both controller handles across tab destruction until the picture has finished exiting', async () => {
    const { page, view, create, events, image, photo, dismiss, finishHiding, content } = await withDelayedPictureExit();
    expect(create.mock.calls.map(([opts]) => opts.component)).toEqual([
      OfficialTemplateOverlayComponent, OfficialTemplateOverlayComponent,
    ]);
    expect(create.mock.calls[1][0].cssClass).toBe('official-template-picture');
    expect(content(0).detail).toBe(view);
    expect(content(1).picture).toBe(image);
    events.next(new NavigationEnd(8, '/home/device', '/home/device'));
    const closing = view.closing;
    page.ngOnDestroy();
    expect(events.observed).toBe(false);
    expect(view.opened).toBe(false);
    expect(image.opened).toBe(false);
    photo.fire('ionModalWillDismiss');
    photo.fire('ionModalDidDismiss');
    await Promise.resolve();
    expect(dismiss).not.toHaveBeenCalled();
    finishHiding();
    expect(await closing).toBe(true);
    expect(photo.dismiss).toHaveBeenCalledTimes(1);
    expect(dismiss).toHaveBeenCalledTimes(1);
    expect(page.detail).toBeUndefined();
  });

  it.each(['create', 'present'] as const)('releases a failed %s and allows a new opening', async reason => {
    const { page, create, events } = community();
    const failed = modal();
    if (reason === 'create') create.mockRejectedValueOnce(new Error('create'));
    else {
      failed.present.mockRejectedValueOnce(new Error('present'));
      create.mockResolvedValueOnce(failed);
    }
    await page.openTemplate(officialTemplates[0]);
    expect(page.detail).toBeUndefined();
    expect(events.observed).toBe(false);
    expect(failed.remove).toHaveBeenCalledTimes(reason === 'create' ? 0 : 1);
    const next = modal();
    create.mockResolvedValueOnce(next);
    await page.openTemplate(officialTemplates[0]);
    expect(next.present).toHaveBeenCalledTimes(1);
    expect(page.detail?.opened).toBe(true);
    page.ngOnDestroy();
  });

  it('does not claim a refused or rejected exit, and allows another explicit close', async () => {
    const { page, view, dismiss } = await opened();
    dismiss.mockResolvedValueOnce(false).mockRejectedValueOnce(new Error('overlay'));
    await page.closeTemplate(view);
    expect(page.detail).toBe(view);
    await page.closeTemplate(view);
    expect(page.detail).toBe(view);
    await page.closeTemplate(view);
    expect(dismiss).toHaveBeenCalledTimes(3);
    expect(page.detail).toBeUndefined();
  });
});

describe('discover production template', () => {
  afterEach(() => { TestBed.resetTestingModule(); vi.unstubAllGlobals(); });

  async function render() {
    await TestBed.configureTestingModule({
      imports: [TabCommunityComponent],
      providers: [provideRouter([]), provideIonicAngular({ animated: false }), provideTranslateService()],
    }).compileComponents();
    const translate = TestBed.inject(TranslateService);
    translate.setTranslation('discover-test', {
      NAVIGATION: { COMMUNITY: 'Discover' }, COMMUNITY: labels, DATA: { NODATA: 'No Data' },
    });
    translate.use('discover-test');
    const fixture = TestBed.createComponent(TabCommunityComponent);
    fixture.autoDetectChanges();
    await fixture.whenStable();
    const element = fixture.nativeElement as HTMLElement;
    // Use the same Angular event bindings as the user. A plain field assignment
    // cannot schedule a zoneless view update, even if a test forces a tick.
    function choose(category: string) {
      element.querySelector<HTMLButtonElement>(`.category-tabs [data-category="${category}"]`)!.click();
    }
    return { fixture, element, choose };
  }

  const preview = (id: number) => ({
    id: String(id), title: 'Project ' + id, summary: 'Smart sensor ' + id,
    visibility: 'public', moderation_status: 'published',
    source_url: 'https://unrelated.example/', views: 0, favorites: 3,
    cover_url: '/api/v1/hub/projects/' + id + '/files/ab45c3fe-7597-4cc1-aaff-bbcceb975140/download',
  });
  const response = (items: unknown[]) => ({ ok: true, json: async () => ({ status: 200, data: { items } }) }) as Response;
  const settle = () => new Promise<void>(resolve => window.setTimeout(resolve, 0));

  it('opens local recommendations first, and reads only the public card feed in the gallery', async () => {
    const read = vi.fn().mockResolvedValue(response(Array.from({ length: 8 }, (_, i) => preview(i + 1))));
    vi.stubGlobal('fetch', read);
    const { fixture, element, choose } = await render();
    const page = fixture.componentInstance;
    expect(page.activeCategory).toBe('recommended');
    expect(read).not.toHaveBeenCalled();
    expect(element.querySelector('iframe')).toBeNull();
    expect(Array.from(element.querySelectorAll('.category-tabs button'), b => b.textContent?.trim()).slice(0, 5))
      .toEqual(['Recommended', 'Project gallery', 'Smart ideas', 'Interface templates', 'Official hardware']);
    choose('projects');
    await settle();
    await fixture.whenStable();
    expect(read).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledWith(PROJECT_FEED, expect.objectContaining({
      credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer', redirect: 'error',
      headers: { Accept: 'application/json' },
    }));
    expect(element.querySelector('iframe, .local-preview-note, .story-card, .product-card, .no-result')).toBeNull();
    const cards = [...element.querySelectorAll<HTMLAnchorElement>('a.project-card')];
    expect(cards).toHaveLength(6);
    expect([cards[0].href, cards[0].target, cards[0].rel])
      .toEqual(['https://hub.yiyu.pro/p/1', '_blank', 'noopener noreferrer']);
    expect(cards[0].textContent).toContain('Project 1');
    expect(cards[0].textContent).toContain('Views0');
    expect(cards[0].textContent).toContain('Favorites3');
    const image = cards[0].querySelector<HTMLImageElement>('img')!;
    expect(image.src).toBe('https://hub.yiyu.pro' + preview(1).cover_url);
    image.dispatchEvent(new Event('error'));
    expect(image.hidden).toBe(true);
    element.querySelector<HTMLButtonElement>('.header-action')!.click();
    await fixture.whenStable();
    const search = element.querySelector<HTMLInputElement>('input[type="search"]')!;
    search.value = '  SeNsOr 8 ';
    search.dispatchEvent(new Event('input', { bubbles: true }));
    await fixture.whenStable();
    expect(element.querySelectorAll('.project-card')).toHaveLength(1);
    expect(element.querySelector('.project-card')?.textContent).toContain('Project 8');
    search.value = 'no local match';
    search.dispatchEvent(new Event('input', { bubbles: true }));
    await fixture.whenStable();
    expect(element.querySelector('[role="status"]')?.textContent).toContain(labels['NO_RESULTS']);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it.each(['same', 'replacement'])('retries a failed %s cover for the same project without carrying over stale image errors', async kind => {
    const item = preview(1);
    const cover = kind === 'same' ? item.cover_url : item.cover_url.replace('ab45c3fe', 'bb45c3fe');
    const read = vi.fn().mockResolvedValueOnce(response([item]))
      .mockRejectedValueOnce(new TypeError('Connection lost'))
      .mockResolvedValueOnce(response([{ ...item, cover_url: cover }]));
    vi.stubGlobal('fetch', read);
    const { fixture, element, choose } = await render();
    choose('projects');
    await settle();
    await fixture.whenStable();
    const card = element.querySelector<HTMLAnchorElement>('.project-card')!;
    window.dispatchEvent(new Event('offline'));
    await fixture.whenStable();
    expect(card.querySelector('img')).toBeNull();
    window.dispatchEvent(new Event('online'));
    await settle();
    await fixture.whenStable();

    // The failed refresh keeps the old project on screen while the retry is offered.
    const failed = card.querySelector<HTMLImageElement>('img')!;
    failed.dispatchEvent(new Event('error'));
    await fixture.whenStable();
    expect(failed.hidden).toBe(true);
    expect(card.querySelector('img')).toBe(failed);
    expect(card.querySelector('.fa-microchip')).not.toBeNull();
    element.querySelector<HTMLButtonElement>('.hub-retry')!.click();
    await settle();
    await fixture.whenStable();

    expect(read).toHaveBeenCalledTimes(3);
    expect(element.querySelector('.project-card')).toBe(card);
    const fresh = card.querySelector<HTMLImageElement>('img')!;
    expect(fresh).not.toBe(failed);
    expect(fresh.src).toBe('https://hub.yiyu.pro' + cover);
    expect(fresh.getAttribute('crossorigin')).toBe('anonymous');
    expect(fresh.getAttribute('referrerpolicy')).toBe('no-referrer');
    fresh.dispatchEvent(new Event('load'));
    failed.dispatchEvent(new Event('error'));
    await fixture.whenStable();
    expect(card.querySelector('img')).toBe(fresh);
    expect(fresh.hidden).toBe(false);
  });

  it('discards unpublished rows, malformed ids, untrusted covers and fake counts', () => {
    const cards = publicProjectCards({ status: 200, data: { items: [
      null, { ...preview(2), visibility: 'private' }, { ...preview(3), moderation_status: 'pending' },
      { ...preview(4), id: '../user' }, { ...preview(5), id: 'https://unrelated.example/' },
      { ...preview(6), cover_url: preview(2).cover_url, views: -1, favorites: '9' },
      { ...preview(7), cover_url: '//unrelated.example/image' },
      { ...preview(8), cover_url: preview(8).cover_url + '?redirect=elsewhere' }, preview(6),
    ] } });
    expect(cards.map(card => card.id)).toEqual(['6', '7', '8']);
    expect(cards.every(card => !card.cover)).toBe(true);
    expect(cards[0].views).toBeUndefined();
    expect(cards[0].favorites).toBeUndefined();
    expect(() => publicProjectCards({ status: 403, data: { items: [] } })).toThrow();
    expect(() => publicProjectCards({ status: 200, data: { items: [null] } })).toThrow();
  });

  it('shows failure with an independent link, allows one manual retry and distinguishes an empty gallery', async () => {
    const read = vi.fn().mockResolvedValueOnce({ ok: false }).mockResolvedValueOnce(response([]));
    vi.stubGlobal('fetch', read);
    const { fixture, element, choose } = await render();
    choose('projects');
    await settle();
    await fixture.whenStable();
    expect(element.querySelector('[role="status"]')?.textContent).toContain(labels['PROJECTS_FAILED']);
    const link = element.querySelector<HTMLAnchorElement>('.hub-link')!;
    expect([link.href, link.target, link.rel]).toEqual(['https://hub.yiyu.pro/', '_blank', 'noopener noreferrer']);
    expect(link.textContent).toContain(labels['OPEN_HUB']);
    expect(element.querySelectorAll('.hub-link')).toHaveLength(1);
    element.querySelector<HTMLButtonElement>('.hub-retry')!.click();
    fixture.componentInstance.reloadProjects();
    await settle();
    await fixture.whenStable();
    expect(read).toHaveBeenCalledTimes(2);
    expect(element.querySelector('[role="status"]')?.textContent).toContain(labels['PROJECTS_EMPTY']);
    expect(element.querySelector('.hub-retry')).toBeNull();
  });

  it('offers the official browser destination after a blocked fetch, without repeating requests or embedding a page', async () => {
    const read = vi.fn().mockRejectedValue(new TypeError('Load failed'));
    vi.stubGlobal('fetch', read);
    const { fixture, element, choose } = await render();
    choose('projects');
    await settle();
    await fixture.whenStable();
    const open = element.querySelector<HTMLAnchorElement>('.no-result a.hub-link')!;
    expect(open.textContent).toContain(labels['OPEN_HUB']);
    expect([open.href, open.target, open.rel]).toEqual(['https://hub.yiyu.pro/', '_blank', 'noopener noreferrer']);
    expect(element.querySelector('iframe, .project-card, .local-preview-note')).toBeNull();
    expect(read).toHaveBeenCalledTimes(1);
    choose('recommended');
    await fixture.whenStable();
    expect(element.querySelectorAll('.story-card')).toHaveLength(2);
  });

  it('keeps visible public projects searchable offline, refreshes once, and lets the user retry a network failure', async () => {
    const read = vi.fn().mockResolvedValueOnce(response([preview(1), preview(2)]))
      .mockRejectedValueOnce(new TypeError('Load failed')).mockResolvedValueOnce(response([preview(3)]));
    vi.stubGlobal('fetch', read);
    const { fixture, element, choose } = await render();
    choose('projects');
    await settle();
    await fixture.whenStable();
    window.dispatchEvent(new Event('offline'));
    await fixture.whenStable();
    expect(element.querySelector('[role="status"]')?.textContent).toContain(labels['HUB_OFFLINE']);
    expect(element.querySelectorAll('.project-card')).toHaveLength(2);
    expect(element.querySelector('.project-card[href], .hub-link, .hub-retry')).toBeNull();
    element.querySelector<HTMLButtonElement>('.header-action')!.click();
    await fixture.whenStable();
    const search = element.querySelector<HTMLInputElement>('input[type="search"]')!;
    search.value = 'sensor 2';
    search.dispatchEvent(new Event('input', { bubbles: true }));
    await fixture.whenStable();
    expect(element.querySelectorAll('.project-card')).toHaveLength(1);
    expect(element.querySelector('.project-card')?.textContent).toContain('Project 2');
    expect(read).toHaveBeenCalledTimes(1);
    window.dispatchEvent(new Event('online'));
    window.dispatchEvent(new Event('online'));
    await settle();
    await fixture.whenStable();
    expect(read).toHaveBeenCalledTimes(2);
    expect(element.querySelector('[role="status"]')?.textContent).toContain(labels['PROJECTS_FAILED']);
    expect(element.querySelector('.project-card')?.getAttribute('href')).toBe('https://hub.yiyu.pro/p/2');
    element.querySelector<HTMLButtonElement>('.hub-retry')!.click();
    await settle();
    await fixture.whenStable();
    expect(read).toHaveBeenCalledTimes(3);
    expect(element.querySelector('[role="status"]')?.textContent).toContain(labels['NO_RESULTS']);
    element.querySelector<HTMLButtonElement>('.header-action')!.click();
    await fixture.whenStable();
    expect(element.querySelectorAll('.project-card')).toHaveLength(1);
    expect(element.querySelector('.project-card')?.textContent).toContain('Project 3');
  });

  it('discards the previous public cards after withdrawal or when leaving the gallery', async () => {
    const read = vi.fn().mockResolvedValueOnce(response([preview(1)]))
      .mockResolvedValueOnce(response([{ ...preview(1), visibility: 'private' }]))
      .mockResolvedValueOnce(response([preview(2)]));
    vi.stubGlobal('fetch', read);
    const { fixture, choose } = await render();
    const page = fixture.componentInstance;
    choose('projects');
    await settle();
    window.dispatchEvent(new Event('offline'));
    expect(page.visibleProjects).toHaveLength(1);
    window.dispatchEvent(new Event('online'));
    await settle();
    expect(page.visibleProjects).toEqual([]);
    expect(page.projectState).toBe('error');
    page.reloadProjects();
    await settle();
    window.dispatchEvent(new Event('offline'));
    expect(page.visibleProjects.map(item => item.id)).toEqual(['2']);
    choose('tips');
    choose('projects');
    expect(page.visibleProjects).toEqual([]);
    expect(read).toHaveBeenCalledTimes(3);
  });

  it('keeps unsupported WebViews in local navigation with a standalone project link', async () => {
    const { fixture, element, choose } = await render();
    const read = vi.fn();
    vi.stubGlobal('fetch', read);
    vi.stubGlobal('AbortController', undefined);
    try {
      choose('projects');
      await fixture.whenStable();
      expect(element.querySelector('iframe')).toBeNull();
      expect(element.querySelector('.hub-link')?.getAttribute('href')).toBe('https://hub.yiyu.pro/');
      expect(element.querySelector('[role="status"]')?.textContent).toContain(labels['PROJECTS_FAILED']);
      choose('recommended');
      await fixture.whenStable();
      expect(element.querySelectorAll('.story-card')).toHaveLength(2);
      expect(read).not.toHaveBeenCalled();
    } finally { vi.unstubAllGlobals(); }
  });

  it('bounds a slow request and rejects a late success after retry', async () => {
    let resolve!: (value: Response) => void;
    const read = vi.fn().mockImplementationOnce(() => new Promise<Response>(done => { resolve = done; }))
      .mockResolvedValueOnce(response([preview(2)]));
    vi.stubGlobal('fetch', read);
    const { fixture, choose } = await render();
    const page = fixture.componentInstance;
    const scheduled = vi.spyOn(window, 'setTimeout');
    try {
      choose('projects');
      expect(page.projectState).toBe('loading');
      const expire = scheduled.mock.calls.find(call => call[1] === 10000)?.[0];
      if (typeof expire !== 'function') throw new Error('No bounded project request');
      expire();
      expect(page.projectState).toBe('error');
      expect(read.mock.calls[0][1].signal.aborted).toBe(true);
      page.reloadProjects();
      await settle();
      resolve(response([preview(1)]));
      await settle();
      expect(page.visibleProjects.map(card => card.id)).toEqual(['2']);
    } finally { scheduled.mockRestore(); }
  });

  it('cancels a pending request on leave and only reconnects an active gallery', async () => {
    const read = vi.fn().mockImplementation(() => new Promise<Response>(() => {}));
    vi.stubGlobal('fetch', read);
    const { fixture, choose } = await render();
    const page = fixture.componentInstance;
    window.dispatchEvent(new Event('offline'));
    choose('projects');
    expect(page.projectState).toBe('offline');
    expect(read).not.toHaveBeenCalled();
    page.ionViewDidLeave();
    window.dispatchEvent(new Event('online'));
    expect(read).not.toHaveBeenCalled();
    page.ionViewWillEnter();
    expect(read).toHaveBeenCalledTimes(1);
    choose('recommended');
    expect(read.mock.calls[0][1].signal.aborted).toBe(true);
    choose('projects');
    page.ionViewDidLeave();
    expect(read.mock.calls[1][1].signal.aborted).toBe(true);
    page.ionViewWillEnter();
    fixture.destroy();
    expect(read.mock.calls[2][1].signal.aborted).toBe(true);
  });

  it('ships the same template catalog and local layouts in the default and WebView80 builds', () => {
    const build = workspace.projects.app.architect.build;
    for (const assets of [build.options.assets, build.configurations.webview80.assets]) {
      expect(assets.filter(asset => asset.input === 'src/assets/official-templates')).toEqual([
        { glob: '**/*', input: 'src/assets/official-templates', output: 'assets/official-templates' },
      ]);
    }
    expect(officialTemplates).toHaveLength(11);
    expect(new Set(officialTemplates.map(item => item.id)).size).toBe(11);
    for (const item of officialTemplates) {
      expect(item.zipson.path).toBe('assets/official-templates/' + item.id + '/interface.zipson');
      expect(item.zipson.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(item.screenshot.path).toBe('assets/official-templates/' + item.id + '/preview.png');
    }
  });

  it('opens the official catalog from recommendations with the poster first, then filters local screenshots', async () => {
    const read = vi.fn();
    vi.stubGlobal('fetch', read);
    const { fixture, element } = await render();
    expect(element.querySelectorAll('.template-card')).toHaveLength(2);
    element.querySelector<HTMLButtonElement>('.view-all[data-category="templates"]')!.click();
    await fixture.whenStable();
    expect(element.querySelector('#community-results')?.firstElementChild?.classList).toContain('template-poster');
    expect(element.querySelector('.template-poster img')?.getAttribute('src')).toBe('assets/official-templates/poster.jpg');
    expect(element.querySelector('.template-poster img')?.getAttribute('loading')).toBe('lazy');
    expect(element.querySelector('.template-poster img')?.getAttribute('width')).toBe('1750');
    expect(element.querySelector('.template-poster img')?.getAttribute('height')).toBe('1432');
    const cards = [...element.querySelectorAll('.template-card')];
    expect(cards.map(card => card.querySelector('img')?.getAttribute('src')))
      .toEqual(officialTemplates.map(item => item.screenshot.path));
    expect(element.querySelector('.no-result, .reserved-category')).toBeNull();
    element.querySelector<HTMLButtonElement>('.header-action')!.click();
    await fixture.whenStable();
    const input = element.querySelector<HTMLInputElement>('input[type="search"]')!;
    input.value = 'rgb';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await fixture.whenStable();
    expect(element.querySelectorAll('.template-card')).toHaveLength(1);
    expect(element.querySelector('.template-card')?.textContent).toContain('RGB');
    expect(element.querySelector('.template-poster')).toBeNull();
    expect(read).not.toHaveBeenCalled();
  });

  it.each(['hardware', 'events'] as const)('explains the empty %s tab without search or a release promise', async id => {
    const read = vi.fn();
    vi.stubGlobal('fetch', read);
    const { fixture, element, choose } = await render();
    choose(id);
    await fixture.whenStable();
    const status = element.querySelector('.no-result[role="status"]')!;
    expect(status.querySelector('#category-empty')?.textContent?.trim()).toBe('No Data');
    expect(status.textContent).not.toContain(labels['COMING_SOON']);
    expect(status.textContent).not.toContain(labels['NO_RESULTS']);
    expect(Array.from(status.querySelectorAll('button'), button => button.textContent?.trim()))
      .toEqual([labels['CATEGORY_PROJECTS'], labels['CATEGORY_INSPIRATION']]);
    expect(element.querySelector('.story-card, .product-card, .project-card, .collection-project, iframe, .local-preview-note')).toBeNull();
    const search = element.querySelector<HTMLButtonElement>('.header-action')!;
    expect(search.getAttribute('aria-disabled')).toBe('true');
    expect(search.disabled).toBe(true);
    expect(search.getAttribute('aria-describedby')).toBe('category-empty');
    search.click();
    await fixture.whenStable();
    expect(element.querySelector('input[type="search"], .search-visible')).toBeNull();
    expect(read).not.toHaveBeenCalled();
  });

  it.each(['inspiration', 'projects'] as const)('preserves search across tabs but opens unfiltered %s from the empty state', async target => {
    const read = vi.fn().mockResolvedValue(response([preview(1)]));
    vi.stubGlobal('fetch', read);
    const { fixture, element, choose } = await render();
    const owner = element.querySelector('ion-content');
    element.querySelector<HTMLButtonElement>('.header-action')!.click();
    await fixture.whenStable();
    const input = element.querySelector<HTMLInputElement>('input[type="search"]')!;
    input.value = 'unmatched';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await fixture.whenStable();
    choose('events');
    await fixture.whenStable();
    expect(element.querySelector('input[type="search"], .search-visible')).toBeNull();
    expect(element.querySelector('.no-result')?.textContent).not.toContain(labels['NO_RESULTS']);
    choose('recommended');
    await fixture.whenStable();
    expect(element.querySelector<HTMLInputElement>('input[type="search"]')?.value).toBe('unmatched');
    expect(element.querySelector('.no-result')?.textContent).toContain(labels['NO_RESULTS']);
    choose('hardware');
    await fixture.whenStable();
    expect(read).not.toHaveBeenCalled();
    element.querySelector<HTMLButtonElement>(`.no-result button[data-category="${target}"]`)!.click();
    await settle();
    await fixture.whenStable();
    expect(fixture.componentInstance.searchKeyword).toBe('');
    expect(element.querySelector('input[type="search"], .no-result')).toBeNull();
    expect(element.querySelector('.category-tabs [aria-pressed="true"]')?.getAttribute('data-category')).toBe(target);
    expect(element.querySelector('ion-content')).toBe(owner);
    expect(element.querySelectorAll(target === 'projects' ? '.project-card' : '.collection-project')).toHaveLength(1);
    expect(read).toHaveBeenCalledTimes(target === 'projects' ? 1 : 0);
  });

  it('keeps both original stories in truthful recommendation groups and the original product without a fictional pager', async () => {
    const h = await render();
    const header = h.element.querySelector('ion-header')!;
    for (const name of ['main-tab-header', 'home-tab-header', 'discover-header']) {
      expect(header.classList).toContain(name);
    }
    expect(h.element.querySelectorAll('.content-section')).toHaveLength(4);
    expect(h.element.querySelectorAll('.inspiration-grid .story-card')).toHaveLength(2);
    expect(h.element.querySelectorAll('.product-list .product-card')).toHaveLength(1);
    expect(h.element.querySelector('.local-preview-note')?.textContent?.trim()).toBe(labels['LOCAL_PREVIEW_NOTE']);
    expect(h.element.querySelector('.product-copy small')?.textContent?.trim()).toBe(labels['PRODUCT_PREVIEW_STATUS']);
    expect(h.element.querySelector('.no-result')).toBeNull();
    expect(h.element.querySelector('.story-copy small')).toBeNull();
    expect(h.element.querySelectorAll('.view-all')).toHaveLength(4);
    expect(h.element.querySelector('a.view-all, .product-card button, .content-pagination')).toBeNull();
    expect([...h.element.querySelectorAll('.story-image .category-label')].map(label => label.textContent?.trim()))
      .toEqual([labels['CATEGORY_INSPIRATION'], labels['CATEGORY_TIPS']]);
    for (const key of ['DAILY_CLEANING_META', 'KITCHEN_AIR_META', 'OMNI_STATION_LAUNCH']) {
      expect(h.element.textContent).not.toContain(labels[key]);
    }
    expect(h.element.textContent).not.toContain('COMMUNITY.');
  });

  it.each(categories)('selects %s through native filters without an unrelated empty section', async (id, stories, products) => {
    const h = await render();
    const filters = h.element.querySelector('.category-tabs')!;
    expect(filters.getAttribute('role')).toBe('group');
    expect(filters.getAttribute('aria-label')).toBe(labels['CATEGORY_FILTER']);
    const buttons = Array.from(filters.querySelectorAll<HTMLButtonElement>('button'));
    const index = h.fixture.componentInstance.categories.findIndex(category => category.id === id);
    buttons[index].click();
    await h.fixture.whenStable();
    expect(buttons[index].getAttribute('aria-pressed')).toBe('true');
    expect(filters.querySelectorAll('[aria-pressed="true"]')).toHaveLength(1);
    expect(filters.querySelector('[role="tab"], [aria-selected]')).toBeNull();
    expect(buttons.every(button => button.getAttribute('aria-controls') === 'community-results')).toBe(true);
    expect(h.element.querySelectorAll('.story-card, .collection-project')).toHaveLength(stories);
    expect(h.element.querySelectorAll('.product-card')).toHaveLength(products);
    expect(h.element.querySelectorAll('.content-section')).toHaveLength(id === 'recommended' ? 4 : Number(stories > 0) + Number(products > 0));
    if (id !== 'recommended') {
      expect(h.element.querySelector('.story-image .category-label, .collection-type, .view-all')).toBeNull();
      expect(h.element.querySelectorAll('.collection-project')).toHaveLength(stories);
    }
    expect(h.element.querySelector('.content-pagination')).toBeNull();
    expect(h.element.querySelectorAll('.no-result')).toHaveLength(id === 'events' ? 1 : 0);
    if (id === 'events') {
      expect(h.element.querySelector('.no-result')?.getAttribute('role')).toBe('status');
    }
  });

  it.each(['inspiration', 'tips', 'products'] as const)('view all selects %s inside this component without an independent page', async category => {
    const h = await render();
    const content = h.element.querySelector('ion-content');
    h.element.querySelector<HTMLButtonElement>(`.view-all[data-category="${category}"]`)!.click();
    await h.fixture.whenStable();
    expect(h.fixture.componentInstance.activeCategory).toBe(category);
    expect(h.element.querySelector('.category-tabs [aria-pressed="true"]')?.getAttribute('data-category')).toBe(category);
    expect(h.element.querySelector('ion-content')).toBe(content);
    expect(h.element.querySelector('ion-back-button, .view-all, .category-label')).toBeNull();
    expect(h.element.querySelectorAll(category === 'products' ? '.product-card' : '.collection-project')).toHaveLength(1);
  });

  it('keeps search constraints when viewing all rather than silently showing an unrelated set', async () => {
    const h = await render();
    h.element.querySelector<HTMLElement>('.header-action')!.click();
    await h.fixture.whenStable();
    const search = h.element.querySelector<HTMLInputElement>('input[type="search"]')!;
    search.value = 'FUME';
    search.dispatchEvent(new Event('input', { bubbles: true }));
    await h.fixture.whenStable();
    expect(h.element.querySelector('.view-all[data-category="inspiration"]')).toBeNull();
    h.element.querySelector<HTMLButtonElement>('.view-all[data-category="tips"]')!.click();
    await h.fixture.whenStable();
    expect(h.fixture.componentInstance.searchKeyword).toBe('FUME');
    expect(h.element.querySelector('.collection-title')?.textContent).toContain(labels['KITCHEN_AIR_TITLE']);
  });

  it('bounds a controlled 13-record test fixture to 12 then 1, without appending or changing the production source', async () => {
    const h = await render();
    const source = h.fixture.componentInstance.inspirationCards;
    const fixtureRecords = Array.from({ length: 13 }, (_, index) => ({ ...source[0], titleKey: `test-only-${index}` }));
    vi.spyOn(h.fixture.componentInstance, 'filteredCards', 'get').mockReturnValue(fixtureRecords);
    h.element.querySelector<HTMLButtonElement>('.category-tabs [data-category="inspiration"]')!.click();
    await h.fixture.whenStable();
    expect(h.element.querySelectorAll('.collection-project')).toHaveLength(12);
    const buttons = () => [...h.element.querySelectorAll<HTMLButtonElement>('.content-pagination button')];
    expect(buttons()[0].disabled).toBe(true);
    buttons()[1].click();
    await h.fixture.whenStable();
    expect(h.element.querySelectorAll('.collection-project')).toHaveLength(1);
    expect(buttons()[1].disabled).toBe(true);
    buttons()[0].click();
    await h.fixture.whenStable();
    expect(h.element.querySelectorAll('.collection-project')).toHaveLength(12);
    expect(source).toHaveLength(2);
  });

  it('connects the named search control to its field and filters products through real input events', async () => {
    const h = await render();
    const toggle = h.element.querySelector<HTMLElement>('.header-action')!;
    expect(toggle.getAttribute('aria-label')).toBe(labels['SEARCH']);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(h.element.querySelector(`#${toggle.getAttribute('aria-controls')}`)).not.toBeNull();
    toggle.click();
    await h.fixture.whenStable();
    expect(toggle.getAttribute('aria-label')).toBe(labels['CLOSE_SEARCH']);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    const input = h.element.querySelector<HTMLInputElement>('input[type="search"]')!;
    expect(input.getAttribute('aria-label')).toBe(labels['SEARCH']);
    expect(input.getAttribute('aria-controls')).toBe('community-results');
    input.value = '  oMNi  ';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await h.fixture.whenStable();
    expect(h.element.querySelectorAll('.story-card')).toHaveLength(0);
    expect(h.element.querySelectorAll('.product-card')).toHaveLength(1);
    expect(h.element.querySelectorAll('.content-section')).toHaveLength(1);
    expect(h.element.querySelector('.no-result')).toBeNull();
    toggle.click();
    await h.fixture.whenStable();
    expect(h.element.querySelector('input[type="search"]')).toBeNull();
    expect(h.fixture.componentInstance.searchKeyword).toBe('');
    expect(h.element.querySelectorAll('.story-card')).toHaveLength(2);
    expect(h.element.querySelectorAll('.product-card')).toHaveLength(1);
  });

  it('shows one status for an unmatched search and hides all decorative icons from assistive technology', async () => {
    const h = await render();
    h.element.querySelector<HTMLElement>('.header-action')!.click();
    await h.fixture.whenStable();
    const input = h.element.querySelector<HTMLInputElement>('input[type="search"]')!;
    input.value = 'not-in-local-content';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await h.fixture.whenStable();
    expect(h.element.querySelectorAll('.no-result[role="status"]')).toHaveLength(1);
    expect(h.element.querySelector('.no-result')?.textContent).toContain(labels['NO_RESULTS']);
    expect(h.element.querySelectorAll('.content-section')).toHaveLength(0);
    for (const icon of h.element.querySelectorAll('i')) {
      expect(icon.getAttribute('aria-hidden')).toBe('true');
    }
  });
});
