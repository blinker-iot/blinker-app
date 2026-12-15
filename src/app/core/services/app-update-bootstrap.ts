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
    const timeout = setTimeout(() => { cancelAnimationFrame(frame); resolve(undefined); }, 9000);
    const sample = () => {
      const page = renderedRoute(document);
      if (page && page === previous) {
        clearTimeout(timeout);
        resolve(page);
        return;
      }
      previous = page;
      frame = requestAnimationFrame(sample);
    };
    frame = requestAnimationFrame(sample);
  });
}

function same(a: AppBundle, b?: AppBundle): boolean {
  return !!a.id && !!a.version && a.id === b?.id && a.version === b.version &&
    (b.status === 'pending' || b.status === 'success');
}

export async function acknowledgeRenderedApp(native: StartupPort,
  paint = paintedPage, currentPage = () => renderedRoute(document)): Promise<boolean> {
  try {
    const start = (await native.current()).bundle;
    if (!same(start, start)) return false;
    const page = await paint();
    if (!page || !same(start, (await native.current()).bundle) || page !== currentPage()) return false;
    const receipt = await native.notifyAppReady();
    const active = (await native.current()).bundle;
    if (!same(start, receipt?.bundle) || !same(start, active) || active.status !== 'success') return false;
    const marker = document.documentElement.dataset;
    marker['otaVersion'] = active.version;
    marker['otaStatus'] = active.status;
    return true;
  } catch {
    // Let the updater handle its own timeout and rollback. Never select,
    // download, reload or acknowledge a second bundle here.
    return false;
  }
}

function supportsStartup(updater: AppUpdaterPort): updater is AppUpdaterPort & StartupPort {
  return typeof (updater as Partial<StartupPort>).notifyAppReady === 'function';
}

export function startAppUpdateCheck(updater: AppUpdaterPort): void {
  if (supportsStartup(updater)) void acknowledgeRenderedApp(updater);
}
