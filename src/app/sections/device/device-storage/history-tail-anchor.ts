import type { NgZone } from '@angular/core';

// Keep a reader at the tail only across an orientation reflow of the same
// query. Ionic scrolls inside its shadow root, not on window or ion-content.
export async function trackHistoryTail(
  content: { getScrollElement(): Promise<HTMLElement> } | undefined,
  signal: AbortSignal,
  currentQuery: () => number | undefined,
  zone?: NgZone,
): Promise<void> {
  if (signal.aborted || !content?.getScrollElement) return;
  let scroll: HTMLElement;
  try { scroll = await content.getScrollElement(); } catch { return; }
  const win = scroll?.ownerDocument?.defaultView;
  if (signal.aborted || !win?.requestAnimationFrame || !win.cancelAnimationFrame) return;

  let width = win.innerWidth, height = win.innerHeight;
  let tail: { query: number; top: number } | undefined;
  let frame: number | undefined;
  const cancel = () => {
    if (frame !== undefined) win.cancelAnimationFrame(frame);
    frame = undefined;
    tail = undefined;
  };
  const remember = () => {
    if (frame !== undefined || win.innerWidth !== width || win.innerHeight !== height) return;
    const max = scroll.scrollHeight - scroll.clientHeight;
    const top = scroll.scrollTop;
    const query = max > 2 && Math.abs(max - top) <= 2 ? currentQuery() : undefined;
    tail = query === undefined ? undefined : { query, top };
  };
  const interrupt = () => {
    if (frame !== undefined || width !== win.innerWidth || height !== win.innerHeight) cancel();
  };
  // <details> can move the end without moving scrollTop. Capture its
  // non-bubbling toggle before reusing a previously measured tail.
  const contentChanged = () => { cancel(); remember(); };
  const resize = () => {
    const w = win.innerWidth, h = win.innerHeight;
    if (w === width && h === height) return;
    // Keyboard, address bar and ordinary same-orientation resizes do not qualify.
    const rotated = (w > h) !== (width > height) && (w - width) * (h - height) < 0;
    width = w; height = h;
    const previous = tail;
    cancel();
    if (!rotated) { remember(); return; }
    if (!previous || currentQuery() !== previous.query) return;
    // Give Ionic a layout frame before measuring the newly wrapped rows.
    frame = win.requestAnimationFrame(() => {
      frame = win.requestAnimationFrame(() => {
        frame = undefined;
        if (signal.aborted || !scroll.isConnected || currentQuery() !== previous.query
          || win.innerWidth !== w || win.innerHeight !== h) return;
        if (Math.abs(scroll.scrollTop - previous.top) <= 2) {
          scroll.scrollTop = scroll.scrollHeight - scroll.clientHeight;
        }
        remember();
      });
    });
  };
  const inputs = ['wheel', 'touchstart', 'pointerdown', 'keydown'];
  // Scroll reads/writes are DOM-only. Don't recheck up to 200 rows on every input.
  const listen = () => {
    for (const type of inputs) scroll.addEventListener(type, interrupt, { capture: true, passive: true });
    scroll.addEventListener('scroll', remember, { passive: true });
    scroll.addEventListener('toggle', contentChanged, true);
    win.addEventListener('resize', resize);
  };
  if (zone) zone.runOutsideAngular(listen);
  else listen();
  signal.addEventListener('abort', () => {
    cancel();
    win.removeEventListener('resize', resize);
    scroll.removeEventListener('scroll', remember);
    scroll.removeEventListener('toggle', contentChanged, true);
    for (const type of inputs) scroll.removeEventListener(type, interrupt, true);
  }, { once: true });
}
