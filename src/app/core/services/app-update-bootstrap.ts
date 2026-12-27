import type { AppBundle, AppUpdaterPort } from './app-updater.port';
import { installedBetaApp } from './app-version-label';

// This capability is kept outside the Settings update workflow. Only the
// application shell may confirm that the web bundle actually reached a page.
type StartupPort = Pick<AppUpdaterPort, 'current'> & {
  notifyAppReady(): Promise<{ bundle: AppBundle }>;
};

const HIDDEN = '.ion-page-hidden,.ion-page-invisible,[hidden],[inert],[aria-hidden="true"]';
const ROUTE_CONTROLS = 'input:not([type="hidden"]),button,select,textarea,ion-input,ion-button,' +
  'ion-select,ion-toggle,ion-textarea,ion-searchbar,ion-checkbox,ion-radio,ion-range,' +
  'canvas,video[controls],iframe[src],iframe[srcdoc]';

function inViewport(rect: DOMRect, view: Window): boolean {
  return rect.width > 0 && rect.height > 0 && rect.right > 0 && rect.bottom > 0 &&
    rect.left < view.innerWidth && rect.top < view.innerHeight;
}

function shown(element: Element, view: Window): boolean {
  const style = view.getComputedStyle(element);
  return style.visibility === 'visible' && Number(style.opacity) !== 0 && style.display !== 'none';
}

// An outlet can already fill the screen while its only child is a scroll
// mask or a hidden login form. Stop at the first painted piece of the route.
function hasContent(target: Element, view: Window): boolean {
  const doc = target.ownerDocument;
  const { Node, NodeFilter } = doc.defaultView!;
  const walker = doc.createTreeWalker(target, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      if (node.nodeType === Node.TEXT_NODE) {
        if (!node.nodeValue?.trim()) return NodeFilter.FILTER_SKIP;
        const range = doc.createRange();
        range.selectNodeContents(node);
        return typeof range.getBoundingClientRect === 'function' && inViewport(range.getBoundingClientRect(), view)
          ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
      }
      const el = node as Element;
      if (el.matches(`${HIDDEN},.ion-page,script,style,template,noscript`) || !shown(el, view)) {
        return NodeFilter.FILTER_REJECT;
      }
      const image = el.localName === 'img' && (el as HTMLImageElement).naturalWidth > 0;
      if ((image || el.matches(ROUTE_CONTROLS)) &&
          inViewport(el.getBoundingClientRect(), view)) return NodeFilter.FILTER_ACCEPT;
      return NodeFilter.FILTER_SKIP;
    },
  });
  return !!walker.nextNode();
}

export function renderedRoute(doc: Document): Element | undefined {
  const view = doc.defaultView;
  if (!view || doc.visibilityState !== 'visible') return;
  const pages = doc.querySelectorAll('ion-app > ion-router-outlet .ion-page');
  let visible: Element | undefined;
  for (const page of Array.from(pages)) {
    // The home tabs share a persistent outer page. Its first descendant can
    // belong to an invisible or departing tab that still has layout boxes.
    for (const target of Array.from(page.querySelectorAll('ion-content,main,form'))) {
      if (target.closest('.ion-page') !== page || !target.hasChildNodes() || target.closest(HIDDEN) ||
          !target.getClientRects().length || !inViewport(target.getBoundingClientRect(), view)) continue;
      // Opacity is not inherited. A fully transparent parent hides the
      // content even when getComputedStyle(target).opacity is still "1".
      let element: Element | null = target;
      while (element && shown(element, view)) element = element.parentElement;
      if (element || !hasContent(target, view)) continue;
      if (visible) return; // The two participants in a route transition are still on screen.
      visible = page;
      break;
    }
  }
  return visible;
}

// Default native timeout is 30 s. Only a matching installed Android beta
// (3.0.2+) is built with 60 s. Reserve five seconds for the bridge.
const FOREGROUND_READY_MS = 25_000;
const BETA_READY_MS = 55_000;

function paintedPage(signal: AbortSignal): Promise<Element | undefined> {
  return new Promise(resolve => {
    let previous: Element | undefined;
    let frame = 0;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const stop = () => {
      cancelAnimationFrame(frame);
      clearTimeout(retry);
      previous = undefined;
    };
    const finish = (page?: Element) => {
      stop();
      document.removeEventListener('visibilitychange', watch);
      signal.removeEventListener('abort', abandon);
      resolve(page);
    };
    const abandon = () => finish();
    const sample = () => {
      const page = renderedRoute(document);
      if (page && page === previous) return finish(page);
      previous = page;
      // Keep consecutive frames for confirmation, but don't walk a blank
      // document on every frame while waiting for a route to load.
      if (page) frame = requestAnimationFrame(sample);
      else retry = setTimeout(watch, 100);
    };
    // A background reload can be frozen for longer than the ready timeout.
    // Match native's foreground window and never count frames across visits.
    const watch = () => {
      stop();
      if (document.visibilityState !== 'visible') return;
      frame = requestAnimationFrame(sample);
    };
    if (signal.aborted) return abandon();
    document.addEventListener('visibilitychange', watch);
    signal.addEventListener('abort', abandon);
    watch();
  });
}

function same(a: AppBundle, b?: AppBundle): boolean {
  return !!a.id?.trim() && !!a.version?.trim() && a.id === b?.id && a.version === b.version &&
    (a.checksum ?? '') === (b.checksum ?? '') &&
    (b.status === 'pending' || b.status === 'success');
}

export async function acknowledgeRenderedApp(native: StartupPort,
  paint = paintedPage, currentPage = () => renderedRoute(document)): Promise<boolean> {
  let visit = 0;
  const lifetime = new AbortController();
  const retire = () => lifetime.abort();
  const retired = new Promise<undefined>(resolve => {
    lifetime.signal.addEventListener('abort', () => resolve(undefined), { once: true });
  });
  // Bridge calls cannot be cancelled. Stop observing them at retirement, and
  // check the clock as well in case a busy WebView delayed the timeout task.
  const observe = <T>(request: Promise<T>) => Promise.race([request, retired]);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let deadline: number | undefined;
  let extended = false;
  let foregroundStart = 0;
  const expired = () => lifetime.signal.aborted || (deadline !== undefined && performance.now() >= deadline);
  const arm = (until: number | undefined) => {
    clearTimeout(timer);
    deadline = until;
    if (until === undefined) return;
    const remaining = until - performance.now();
    if (remaining <= 0) retire();
    else timer = setTimeout(retire, Math.ceil(remaining));
  };
  const changed = () => {
    visit++;
    if (expired()) return retire();
    const visible = document.visibilityState === 'visible';
    if (visible === (deadline !== undefined)) return;
    if (!visible) return arm(undefined);
    // On cold start performance.now() already includes parsing the web bundle.
    // A new foreground visit after suspension has a fresh native window.
    const now = performance.now();
    foregroundStart = visit === 1 ? 0 : now;
    arm(extended ? foregroundStart + BETA_READY_MS : now + FOREGROUND_READY_MS);
  };
  document.addEventListener('visibilitychange', changed);
  window.addEventListener('pagehide', retire);
  try {
    changed();
    // Query the native package in parallel. Never wait for it, grant a fresh
    // window from its response time, or revive an already retired attempt.
    void observe(installedBetaApp()).then(app => {
      if (!app?.nativePatch || app.nativePatch < 2 || expired()) return;
      extended = true;
      if (deadline !== undefined) arm(foregroundStart + BETA_READY_MS);
    });
    const start = (await observe(native.current()))?.bundle;
    if (!start || expired() || !same(start, start)) return false;
    // A background transition during the bridge read invalidates the paint,
    // not the bundle. Resample before sending the single ready acknowledgement.
    let redirected = false;
    for (;;) {
      const page = await observe(paint(lifetime.signal));
      if (!page || expired()) return false;
      const paintedVisit = visit;
      if (!same(start, (await observe(native.current()))?.bundle) || expired()) return false;
      if (paintedVisit !== visit) continue;
      if (page !== currentPage()) {
        // A startup redirect (e.g. to login) can finish during current().
        // Allow one fresh two-frame sample, never a second native ACK.
        if (redirected) return false;
        redirected = true;
        continue;
      }
      break;
    }
    if (expired() || document.visibilityState !== 'visible') return false;
    const receipt = await observe(native.notifyAppReady());
    if (!same(start, receipt?.bundle) || expired()) return false;
    const active = (await observe(native.current()))?.bundle;
    if (!active || expired() || !same(start, active) || active.status !== 'success') return false;
    const marker = document.documentElement.dataset;
    marker['otaVersion'] = active.version;
    marker['otaStatus'] = active.status;
    return true;
  } catch {
    // Let the updater handle its own timeout and rollback. Never select,
    // download, reload or acknowledge a second bundle here.
    return false;
  } finally {
    clearTimeout(timer);
    document.removeEventListener('visibilitychange', changed);
    window.removeEventListener('pagehide', retire);
    retire();
  }
}

function supportsStartup(updater: AppUpdaterPort): updater is AppUpdaterPort & StartupPort {
  return typeof (updater as Partial<StartupPort>).notifyAppReady === 'function';
}

export function startAppUpdateCheck(updater: AppUpdaterPort): void {
  if (supportsStartup(updater)) void acknowledgeRenderedApp(updater);
}
