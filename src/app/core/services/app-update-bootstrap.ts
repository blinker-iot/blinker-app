import type { AppBundle, AppUpdaterPort } from './app-updater.port';

// This capability is kept outside the Settings update workflow. Only the
// application shell may confirm that the web bundle actually reached a page.
type StartupPort = Pick<AppUpdaterPort, 'current'> & {
  notifyAppReady(): Promise<{ bundle: AppBundle }>;
};

export function renderedRoute(doc: Document): Element | undefined {
  const view = doc.defaultView;
  if (!view || doc.visibilityState !== 'visible') return;
  const pages = doc.querySelectorAll('ion-app > ion-router-outlet .ion-page');
  let visible: Element | undefined;
  for (const page of Array.from(pages)) {
    // The home tabs share a persistent outer page. Its first descendant can
    // belong to an invisible or departing tab that still has layout boxes.
    for (const target of Array.from(page.querySelectorAll('ion-content,main,form'))) {
      if (target.closest('.ion-page') !== page || !target.childElementCount ||
          target.closest('.ion-page-hidden,.ion-page-invisible,[hidden],[inert],[aria-hidden="true"]') ||
          !target.getClientRects().length) continue;
      const rect = target.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0 || rect.right <= 0 || rect.bottom <= 0 ||
          rect.left >= view.innerWidth || rect.top >= view.innerHeight) continue;
      // Opacity is not inherited. A fully transparent parent hides the
      // content even when getComputedStyle(target).opacity is still "1".
      let element: Element | null = target;
      while (element) {
        const style = view.getComputedStyle(element);
        if (style.visibility !== 'visible' || Number(style.opacity) === 0 || style.display === 'none') break;
        element = element.parentElement;
      }
      if (element) continue;
      if (visible) return; // The two participants in a route transition are still on screen.
      visible = page;
      break;
    }
  }
  return visible;
}

function paintedPage(): Promise<Element | undefined> {
  return new Promise(resolve => {
    let previous: Element | undefined;
    let frame = 0;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const stop = () => {
      clearTimeout(timeout);
      cancelAnimationFrame(frame);
      previous = undefined;
    };
    const finish = (page?: Element) => {
      stop();
      document.removeEventListener('visibilitychange', watch);
      window.removeEventListener('pagehide', abandon);
      resolve(page);
    };
    const abandon = () => finish();
    const sample = () => {
      const page = renderedRoute(document);
      if (page && page === previous) return finish(page);
      previous = page;
      frame = requestAnimationFrame(sample);
    };
    // A background reload can be frozen for longer than the ready timeout.
    // Match native's foreground window and never count frames across visits.
    const watch = () => {
      stop();
      if (document.visibilityState !== 'visible') return;
      timeout = setTimeout(abandon, 9000);
      frame = requestAnimationFrame(sample);
    };
    document.addEventListener('visibilitychange', watch);
    window.addEventListener('pagehide', abandon);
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
  let retired = false;
  const changed = () => { visit++; };
  const retire = () => { retired = true; };
  document.addEventListener('visibilitychange', changed);
  window.addEventListener('pagehide', retire);
  try {
    const start = (await native.current()).bundle;
    if (retired || !same(start, start)) return false;
    // A background transition during the bridge read invalidates the paint,
    // not the bundle. Resample before sending the single ready acknowledgement.
    let redirected = false;
    for (;;) {
      const page = await paint();
      if (!page || retired) return false;
      const paintedVisit = visit;
      if (!same(start, (await native.current()).bundle) || retired) return false;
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
    const receipt = await native.notifyAppReady();
    const active = (await native.current()).bundle;
    if (retired || !same(start, receipt?.bundle) || !same(start, active) || active.status !== 'success') return false;
    const marker = document.documentElement.dataset;
    marker['otaVersion'] = active.version;
    marker['otaStatus'] = active.status;
    return true;
  } catch {
    // Let the updater handle its own timeout and rollback. Never select,
    // download, reload or acknowledge a second bundle here.
    return false;
  } finally {
    document.removeEventListener('visibilitychange', changed);
    window.removeEventListener('pagehide', retire);
  }
}

function supportsStartup(updater: AppUpdaterPort): updater is AppUpdaterPort & StartupPort {
  return typeof (updater as Partial<StartupPort>).notifyAppReady === 'function';
}

export function startAppUpdateCheck(updater: AppUpdaterPort): void {
  if (supportsStartup(updater)) void acknowledgeRenderedApp(updater);
}
