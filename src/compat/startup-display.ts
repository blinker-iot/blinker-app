import { renderedRoute } from '../app/core/services/app-update-bootstrap';

// Ionic hides the route from accessibility while a modal is open. Uncover
// that modal without letting it count as a rendered route for the updater.
function visibleOverlay(doc: Document): Element | undefined {
  const host = doc.querySelector('ion-app');
  if (!host) return;
  for (const el of Array.from(host.querySelectorAll(
    'ion-modal,ion-alert,ion-loading,ion-action-sheet,ion-popover,ion-picker'
  ))) {
    if (el.closest('.overlay-hidden,.ion-page-hidden,.ion-page-invisible,[hidden],[inert],[aria-hidden="true"]')) continue;
    const rect = el.getBoundingClientRect();
    const view = doc.defaultView!;
    if (!rect.width || !rect.height || rect.bottom <= 0 || rect.right <= 0 ||
        rect.left >= view.innerWidth || rect.top >= view.innerHeight) continue;
    const style = view.getComputedStyle(el);
    if (style.visibility === 'visible' && Number(style.opacity) > 0) return el;
  }
  return;
}

// Only observe route visibility. Bundle acknowledgements belong to the updater.
export function watchStartupDisplay(doc: Document): () => void {
  const surface = doc.getElementById('blinker-startup');
  const win = doc.defaultView;
  if (!surface || !win) return () => {};
  let previous: Element | undefined;
  let frame = 0;
  let retry = 0;

  function stop() {
    win.cancelAnimationFrame(frame);
    win.clearTimeout(retry);
    previous = undefined;
  }
  function finish(failed: boolean) {
    stop();
    doc.removeEventListener('visibilitychange', resume);
    surface.dispatchEvent(new Event(failed ? 'startup-failed' : 'startup-ready'));
    if (!failed) surface.remove();
  }
  function sample() {
    if (doc.hidden) return;
    const page = renderedRoute(doc) ?? visibleOverlay(doc);
    if (page && previous === page) return finish(false);
    previous = page;
    // Avoid measuring an empty outlet on every frame during slow startup.
    if (page) frame = win.requestAnimationFrame(sample);
    else retry = win.setTimeout(resume, 100);
  }
  function resume() {
    stop();
    if (!doc.hidden) frame = win.requestAnimationFrame(sample);
  }

  doc.addEventListener('visibilitychange', resume);
  resume();
  return () => finish(true);
}
