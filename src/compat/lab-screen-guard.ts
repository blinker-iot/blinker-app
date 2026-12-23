export interface LabScreenGuard {
  wake(): void;
  dispose(): void;
  state(): { active: boolean; disposed: boolean; shifts: number; idleMs: number };
}

declare global {
  interface Window { __BLINKER_LAB_SCREEN_GUARD__?: LabScreenGuard; }
}

export function installLabScreenGuard(doc: Document, win: Window,
  options: { idleMs?: number; shiftMs?: number; showTestBadge?: boolean } = {}): LabScreenGuard | undefined {
  if (win.__BLINKER_LAB_SCREEN_GUARD__) return win.__BLINKER_LAB_SCREEN_GUARD__;
  try {
    if (new URLSearchParams(win.location.search).get('burnin') === 'off'
      || win.localStorage.getItem('blinker.burnin-guard') === 'off') return;
  } catch { /* Storage is optional; protection does not require account data. */ }
  const idleMs = options.idleMs ?? 60000, shiftMs = options.shiftMs ?? 1000;
  const showTestBadge = options.showTestBadge !== false;
  if (!Number.isFinite(idleMs) || idleMs < 1000 || !Number.isFinite(shiftMs) || shiftMs < 1000) {
    throw Error('Invalid screen guard timing');
  }
  const root = doc.createElement('div'), label = doc.createElement('div'), badge = doc.createElement('div');
  root.id = 'blinker-lab-screen-guard'; root.setAttribute('role', 'button'); root.tabIndex = -1;
  root.setAttribute('aria-label', '\u6d4b\u8bd5\u5f85\u673a\uff0c\u8f7b\u89e6\u7ee7\u7eed');
  root.style.cssText = 'display:none;position:fixed;top:0;right:0;bottom:0;left:0;z-index:2147483000;background:#000;touch-action:none;user-select:none;cursor:pointer';
  label.textContent = '\u6d4b\u8bd5\u5f85\u673a \u00b7 \u8f7b\u89e6\u7ee7\u7eed';
  label.style.cssText = 'position:absolute;left:0;top:0;width:200px;max-width:calc(100% - 24px);color:#888;font:14px/1.5 system-ui,sans-serif;text-align:center;pointer-events:none';
  badge.id = 'blinker-lab-test-badge'; badge.setAttribute('aria-hidden', 'true');
  badge.textContent = 'AI \u81ea\u52a8\u6d4b\u8bd5\u4e2d\uff0c\u52ff\u52a8';
  badge.style.cssText = 'display:none;position:fixed;left:0;top:0;z-index:2147482999;box-sizing:border-box;width:220px;max-width:calc(100% - 24px);padding:8px;border-radius:8px;background:rgba(0,0,0,.85);color:#aaa;font:14px/1.5 system-ui,sans-serif;text-align:center;pointer-events:none;user-select:none';
  root.appendChild(label); doc.body.append(root);
  if (showTestBadge) doc.body.append(badge);
  let active = false, disposed = false, shifts = 0;
  let x = 12, y = 12, vx = 26, vy = 38, lastMove = Date.now();
  let maxX = 12, maxY = 12;
  let previousFocus: HTMLElement | null = null;
  let idle: number | undefined, motion: number | undefined;
  const reducedMotion = win.matchMedia?.('(prefers-reduced-motion: reduce)');
  const cadence = () => reducedMotion?.matches ? Math.max(20000, shiftMs) : shiftMs;
  const clearTimers = () => { win.clearTimeout(idle); win.clearInterval(motion); idle = motion = undefined; };
  const paint = () => {
    const target = active ? label : badge;
    target.style.transform = `translate3d(${x}px,${y}px,0)`;
  };
  const measure = () => {
    const target = active ? label : badge;
    maxX = Math.max(0, win.innerWidth - (target.offsetWidth || (active ? 200 : 220)) - 12);
    maxY = Math.max(0, win.innerHeight - (target.offsetHeight || (active ? 21 : 37)) - 12);
    x = Math.min(maxX, Math.max(Math.min(12, maxX), x));
    y = Math.min(maxY, Math.max(Math.min(12, maxY), y));
    target.style.transition = 'none'; paint();
  };
  const move = () => {
    const now = Date.now(), seconds = Math.min(cadence(), Math.max(0, now - lastMove)) / 1000;
    lastMove = now; shifts++;
    if (reducedMotion?.matches) {
      const step = (shifts * 7) % 16;
      x = maxX * (step % 4) / 3; y = maxY * Math.floor(step / 4) / 3;
    } else {
      x += vx * seconds; y += vy * seconds;
      if (x >= maxX || x <= 0) { x = Math.min(maxX, Math.max(0, x)); vx *= -1; }
      if (y >= maxY || y <= 0) { y = Math.min(maxY, Math.max(0, y)); vy *= -1; }
    }
    (active ? label : badge).style.transition = reducedMotion?.matches ? 'none' : `transform ${shiftMs}ms linear`;
    paint();
  };
  const animate = () => {
    if (motion !== undefined) return;
    lastMove = Date.now();
    motion = win.setInterval(move, cadence());
  };
  const hide = () => {
    active = false; root.style.display = badge.style.display = 'none'; root.tabIndex = -1; clearTimers();
  };
  const show = () => {
    idle = undefined;
    if (disposed || doc.visibilityState === 'hidden') return;
    previousFocus = doc.activeElement instanceof HTMLElement ? doc.activeElement : null;
    active = true; root.style.display = 'block'; badge.style.display = 'none'; root.tabIndex = 0;
    measure(); animate(); root.focus({ preventScroll: true });
  };
  const wake = (reason?: 'navigation') => {
    if (disposed) return;
    if (doc.visibilityState === 'hidden') { hide(); return; }
    const wasActive = active;
    active = false; root.style.display = 'none'; root.tabIndex = -1;
    // A notification opens a different page. Restoring the old input here
    // can bring its keyboard back over the incoming message.
    if (reason !== 'navigation' && wasActive && doc.activeElement === root && previousFocus?.isConnected) {
      previousFocus.focus({ preventScroll: true });
    }
    previousFocus = null;
    if (showTestBadge) {
      badge.style.display = 'block';
      if (wasActive || motion === undefined) measure();
      animate();
    } else if (wasActive) {
      win.clearInterval(motion); motion = undefined;
    }
    win.clearTimeout(idle); idle = win.setTimeout(show, idleMs);
  };
  const activity = (event: Event) => {
    if (event.type === 'pointermove' && !(event as PointerEvent).buttons) return;
    if (active) {
      // The wake-up gesture must not activate a device control underneath.
      if (event.type !== 'click' && event.type !== 'keydown') {
        event.stopImmediatePropagation();
        if (event.type === 'wheel' || event.type === 'input') event.preventDefault();
        return;
      }
      event.preventDefault(); event.stopImmediatePropagation();
    }
    wake();
  };
  const visible = () => { if (doc.visibilityState === 'hidden') hide(); else wake(); };
  const suspend = () => {
    // Focusing a sandboxed panel blurs the outer window while the document
    // remains foreground. Frame input cannot bubble out to re-arm this timer.
    if (doc.visibilityState === 'visible' && doc.activeElement?.tagName === 'IFRAME' && doc.hasFocus()) {
      if (!active) wake();
      return;
    }
    hide();
  };
  // show() focuses the guard itself, which can move focus out of an iframe.
  // Only a subsequent user gesture should dismiss that surface.
  const resume = () => { if (!active) wake(); };
  const notificationTap = () => wake('navigation');
  const events = ['pointerdown', 'pointermove', 'touchstart', 'touchmove', 'click', 'keydown', 'input', 'wheel'];
  for (const name of events) doc.addEventListener(name, activity, { capture: true, passive: false });
  doc.addEventListener('visibilitychange', visible);
  win.addEventListener('blinker-notification-tap', notificationTap);
  win.addEventListener('resize', measure); win.addEventListener('focus', resume); win.addEventListener('blur', suspend);
  const motionPreference = () => {
    win.clearInterval(motion); motion = undefined;
    if (!disposed && doc.visibilityState !== 'hidden' && (badge.style.display !== 'none' || active)) animate();
    measure();
  };
  reducedMotion?.addListener(motionPreference);
  const controller: LabScreenGuard = {
    wake, state: () => ({ active, disposed, shifts, idleMs }),
    dispose: () => {
      if (disposed) return;
      disposed = true; hide();
      for (const name of events) doc.removeEventListener(name, activity, true);
      doc.removeEventListener('visibilitychange', visible);
      win.removeEventListener('blinker-notification-tap', notificationTap);
      win.removeEventListener('resize', measure); win.removeEventListener('focus', resume); win.removeEventListener('blur', suspend);
      reducedMotion?.removeListener(motionPreference);
      root.remove(); badge.remove();
      if (win.__BLINKER_LAB_SCREEN_GUARD__ === controller) delete win.__BLINKER_LAB_SCREEN_GUARD__;
    },
  };
  win.__BLINKER_LAB_SCREEN_GUARD__ = controller; wake();
  return controller;
}
