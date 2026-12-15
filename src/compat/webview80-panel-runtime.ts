// Custom panels have their own Document and no Angular sizing directive.
import './abort-signal';
import './modern-apis';
import { measureLegacyPanel } from './legacy-panel-measurement';

if (typeof ResizeObserver === 'function' && !globalThis.CSS?.supports('width', '1cqw')) {
  const panels = new Set<HTMLElement>();
  const resize = new ResizeObserver(entries => {
    for (const {target} of entries) {
      if (target instanceof HTMLElement && panels.has(target)) measureLegacyPanel(target);
    }
  });
  let frame = 0;
  function sync() {
    frame = 0;
    for (const panel of panels) {
      if (!panel.isConnected || !panel.matches('.panel')) {
        resize.unobserve(panel);
        panels.delete(panel);
      }
    }
    for (const panel of Array.from(document.querySelectorAll<HTMLElement>('.panel'))) {
      if (!panels.has(panel)) {
        resize.observe(panel);
        panels.add(panel);
      }
      measureLegacyPanel(panel);
    }
  }
  function schedule() {
    if (!frame) frame = requestAnimationFrame(sync);
  }
  const changes = new MutationObserver(records => {
    if (records.some(r => r.type === 'childList' || (r.target as Element).matches('.panel,.cell'))) schedule();
  });
  changes.observe(document, {childList:true, subtree:true, attributes:true, attributeFilter:['style','class']});
  schedule();
  window.addEventListener('pagehide', event => {
    if (event.persisted) return;
    if (frame) cancelAnimationFrame(frame);
    changes.disconnect();
    resize.disconnect();
    panels.clear();
  }, {once:true});
}
