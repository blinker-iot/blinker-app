import type { AppBundle, AppUpdaterPort } from './app-updater.port';

// This capability is kept outside the Settings update workflow. Only the
// application shell may confirm that the web bundle actually reached a page.
type StartupPort = Pick<AppUpdaterPort, 'current'> & {
  notifyAppReady(): Promise<{ bundle: AppBundle }>;
};

export function renderedRoute(doc: Document): Element | undefined {
  if (doc.visibilityState !== 'visible') return;
  const pages = doc.querySelectorAll('ion-app > ion-router-outlet .ion-page');
  for (const page of Array.from(pages)) {
    if (page.closest('.ion-page-hidden,.ion-page-invisible,[hidden],[inert],[aria-hidden="true"]')) continue;
    const target = page.querySelector('ion-content,main,form');
    if (!target || !target.childElementCount || !target.getClientRects().length) continue;
    const rect = target.getBoundingClientRect();
    const style = doc.defaultView?.getComputedStyle(target);
    if (rect.width > 0 && rect.height > 0 && style?.visibility === 'visible' && Number(style.opacity) > 0) return page;
  }
  return;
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
    for (;;) {
      const page = await paint();
      if (!page || retired) return false;
      const paintedVisit = visit;
      if (!same(start, (await native.current()).bundle) || retired) return false;
      if (paintedVisit !== visit) continue;
      if (page !== currentPage()) return false;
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
