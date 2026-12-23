// Candidate-only, installed by the WebView80 polyfill before App bootstrap.
// This observes real Animation objects; it supplies no replacement WAAPI.
// Angular may emit polyfills and main as separate bundles. Share the enrolled
// realm's observer across those module instances without exporting fake APIs.
const TRACKER_KEY = Symbol.for('blinker.webview80.dnd.motion.v1');
const REJECTED_KEY = Symbol.for('blinker.webview80.dnd.geometryRejected.v1');
const getTracker = win => win?.[TRACKER_KEY];
export const geometryRejected = manager => manager[REJECTED_KEY] === true;
const moving = animation => animation.pending || !['idle', 'finished'].includes(animation.playState);
function containsComposed(parent, child) {
  const seen = new Set();
  for (let node = child; node; node = composedParent(node, child.ownerDocument)) {
    if (seen.has(node) || node.ownerDocument !== parent.ownerDocument) throw blocked('cyclic or foreign geometry ancestry');
    seen.add(node);
    if (node === parent) return true;
  }
  return false;
}
function composedParent(element, ownerDocument) {
  const parent = element.parentElement ?? element.getRootNode?.().host;
  if (parent && parent.ownerDocument !== ownerDocument) throw blocked('foreign geometry ancestry');
  return parent;
}
const related = (a, b) => containsComposed(a, b) || containsComposed(b, a);
const MAX_OBSERVED_ANIMATIONS = 2048;
const documentRootSupport = new WeakMap();
const interactionSurfaces = new WeakMap();
const INTERACTION_ATTRIBUTE = 'data-dnd-legacy-surface';

export function legacyInteractionSelector() {
  return isLegacyDnd() ? `[${INTERACTION_ATTRIBUTE}], [${INTERACTION_ATTRIBUTE}] *` : '*';
}

function markInteractionSurfaces(roots, owner) {
  const leased = [];
  for (const element of new Set(roots)) {
    let record = interactionSurfaces.get(element);
    if (!record) {
      const previous = element.getAttribute(INTERACTION_ATTRIBUTE);
      record = { owners:new Set(), previous, installed:previous ?? '' };
      interactionSurfaces.set(element, record);
      if (previous === null) element.setAttribute(INTERACTION_ATTRIBUTE, '');
    }
    record.owners.add(owner); leased.push([element, record]);
  }
  return () => {
    for (const [element, record] of leased) {
      record.owners.delete(owner);
      if (record.owners.size || interactionSurfaces.get(element) !== record) continue;
      interactionSurfaces.delete(element);
      if (element.getAttribute(INTERACTION_ATTRIBUTE) !== record.installed) continue;
      if (record.previous === null) element.removeAttribute(INTERACTION_ATTRIBUTE);
      else element.setAttribute(INTERACTION_ATTRIBUTE, record.previous);
    }
  };
}

export function legacyIntersectionRoot(element, root) {
  if (!isLegacyDnd(element) || root?.nodeType !== 9) return root;
  if (!documentRootSupport.has(root)) {
    let observer;
    try {
      observer = new root.defaultView.IntersectionObserver(() => {}, { root });
      documentRootSupport.set(root, true);
    } catch { documentRootSupport.set(root, false); }
    finally { observer?.disconnect(); }
  }
  if (documentRootSupport.get(root)) return root;
  // Null is the same document viewport only for a top-level enrolled realm.
  const win = root.defaultView;
  if (win !== globalThis.window || win.top !== win) throw blocked('nested legacy intersection viewport unsupported');
  return null;
}

export function isLegacyDnd(element) {
  const doc = element?.ownerDocument ?? globalThis.document;
  return !!doc && (typeof doc.getAnimations !== 'function'
    || typeof (element ?? doc.documentElement)?.getAnimations !== 'function');
}

function blocked(reason) {
  const error = new Error(`Legacy drag requires static geometry: ${reason}`);
  error.code = 'LEGACY_DND_MOTION_BLOCKED';
  return error;
}

export function installLegacyMotionTracking(win = globalThis.window) {
  if (!win || !isLegacyDnd(win.document.documentElement)) return false;
  if (getTracker(win)) {
    if (!getTracker(win).valid) throw blocked('bootstrap motion observer failed');
    return true;
  }
  const prototype = win.Element.prototype;
  const original = prototype.animate;
  if (typeof original !== 'function') throw blocked('native animate unavailable');
  const tracker = { animations: new Map(), active: new Map(), shadows: new WeakMap(), wrapper: undefined, valid: false };
  Object.defineProperty(win, TRACKER_KEY, { value: tracker });
  const remember = (animation, target) => {
    if (!tracker.animations.has(animation) && tracker.animations.size >= MAX_OBSERVED_ANIMATIONS) {
      tracker.valid = false; // fail closed rather than evict a replayable handle
      return;
    }
    tracker.animations.set(animation, target);
  };
  const rejectNewMotion = target => {
    for (const roots of tracker.active.values()) {
      if (!target || roots.some(root => related(root, target))) throw blocked('animation requested during drag');
    }
  };
  tracker.wrapper = function (...args) {
    rejectNewMotion(this);
    const animation = Reflect.apply(original, this, args);
    // Keep real handles after finish/cancel: play/reverse can reactivate them.
    remember(animation, this);
    return animation;
  };
  prototype.animate = tracker.wrapper;
  const attachShadow = prototype.attachShadow;
  tracker.attachShadow = function (...args) {
    const shadow = Reflect.apply(attachShadow, this, args);
    tracker.shadows.set(this, shadow); // includes roots opened with mode:closed
    return shadow;
  };
  prototype.attachShadow = tracker.attachShadow;
  const NativeAnimation = win.Animation;
  if (typeof NativeAnimation === 'function') {
    const wrapped = new Proxy(NativeAnimation, {
      construct(Target, args, NewTarget) {
        rejectNewMotion(args[0]?.target);
        const animation = Reflect.construct(Target, args, NewTarget === wrapped ? Target : NewTarget);
        remember(animation, args[0]?.target);
        return animation;
      },
    });
    const descriptor = Object.getOwnPropertyDescriptor(NativeAnimation.prototype, 'constructor');
    Object.defineProperty(NativeAnimation.prototype, 'constructor', { ...descriptor, value: wrapped });
    win.Animation = wrapped;
    tracker.animationConstructor = wrapped;
    tracker.nativeAnimationPrototype = NativeAnimation.prototype;
    tracker.methods = new Map();
    for (const name of ['play', 'reverse']) {
      const method = NativeAnimation.prototype[name];
      const wrapper = function (...args) {
        rejectNewMotion(this.effect?.target);
        remember(this, this.effect?.target);
        return Reflect.apply(method, this, args);
      };
      NativeAnimation.prototype[name] = wrapper;
      tracker.methods.set(name, wrapper);
    }
  }
  tracker.valid = true;
  return true;
}

function positiveDuration(value) {
  if (value == null || value === '' || value === '0s' || value === '0ms') return false;
  return (value ?? '').split(',').some(part => parseFloat(part) > 0);
}

function checkStaticGeometry(element) {
  if (!isLegacyDnd(element)) return;
  const win = element.ownerDocument.defaultView;
  legacyIntersectionRoot(element, element.ownerDocument);
  const tracker = getTracker(win);
  if (!tracker?.valid || win.Element.prototype.animate !== tracker.wrapper
    || win.Element.prototype.attachShadow !== tracker.attachShadow
    || tracker.animationConstructor && (win.Animation !== tracker.animationConstructor
      || tracker.nativeAnimationPrototype.constructor !== tracker.animationConstructor
      || [...tracker.methods].some(([name, method]) => tracker.nativeAnimationPrototype[name] !== method))) {
    throw blocked('bootstrap motion observer unavailable or replaced');
  }
  for (const [animation, initialTarget] of tracker.animations) {
    if (!moving(animation)) continue;
    const target = animation.effect?.target ?? initialTarget;
    if (!target || related(element, target)) throw blocked('native animation pending, running or paused');
  }
  const elements = new Set([element, ...element.querySelectorAll('*')]);
  const ancestors = new Set([element]);
  for (let parent = composedParent(element, element.ownerDocument); parent; parent = composedParent(parent, element.ownerDocument)) {
    if (ancestors.has(parent)) throw blocked('cyclic geometry ancestry');
    ancestors.add(parent);
    elements.add(parent);
  }
  for (const node of elements) {
    for (const pseudo of [null, '::before', '::after']) {
      const style = win.getComputedStyle(node, pseudo);
      // Without CSS animation enumeration, do not guess which keyframes move
      // geometry. Even a configured delayed animation is outside this contract.
      const animationName = style.animationName ?? 'none';
      if (animationName !== 'none' && animationName.split(',').some(name => name.trim() !== 'none')
        && (positiveDuration(style.animationDuration) || positiveDuration(style.animationDelay))) throw blocked('CSS animation configured');
      if (positiveDuration(style.transitionDuration) || positiveDuration(style.transitionDelay)) {
        const transitions = (style.transitionProperty ?? 'all').split(',').map(value => value.trim());
        if (transitions.some(property => !['none', 'opacity', 'color', 'background-color', 'border-color', 'box-shadow'].includes(property))) {
          throw blocked('CSS geometry transition configured');
        }
      }
    }
    const shadow = node.shadowRoot ?? tracker.shadows.get(node);
    if (shadow) for (const child of shadow.querySelectorAll('*')) elements.add(child);
  }
}

export function assertStaticGeometry(element) {
  try { checkStaticGeometry(element); }
  catch (error) {
    const tracker = getTracker(element.ownerDocument.defaultView);
    if (error.code === 'LEGACY_DND_MOTION_BLOCKED' && tracker) {
      for (const [manager, roots] of tracker.active) {
        if (!roots.some(root => related(root, element))) continue;
        rejectGeometry(manager, element, error, manager.dragOperation.controller);
      }
    }
    throw error;
  }
}

// A placeholder is a sibling clone, not necessarily related to the source in
// the DOM. Its observer must reject the captured owner, never a later gesture.
export function rejectGeometry(manager, element, error, controller) {
  if (!controller || controller.signal.aborted || manager.dragOperation.controller !== controller
    || error?.code !== 'LEGACY_DND_MOTION_BLOCKED' || !isLegacyDnd(element)) return false;
  getTracker(element.ownerDocument.defaultView)?.active.delete(manager);
  manager[REJECTED_KEY] = true;
  manager.collisionObserver.disable();
  manager.dragOperation.shape = null;
  manager.actions.stop({ canceled: true });
  element.dispatchEvent(new element.ownerDocument.defaultView.CustomEvent('paneldndcompatblocked', {
    bubbles: true, detail: { code: error.code, message: error.message },
  }));
  return true;
}

export function installManagerMotionGuard(manager) {
  let tracker;
  let clearInteraction = () => {}, detachAbort = () => {};
  if (isLegacyDnd()) {
    const enable = manager.collisionObserver.enable.bind(manager.collisionObserver);
    // An existing directive continuation can run after a rejection. It must
    // not reopen collision observation before a new successful preflight.
    manager.collisionObserver.enable = (...args) => {
      if (!geometryRejected(manager)) return enable(...args);
    };
  }
  const release = () => {
    detachAbort(); detachAbort = () => {};
    clearInteraction(); clearInteraction = () => {};
    tracker?.active.delete(manager);
  };
  manager.monitor.addEventListener('beforedragstart', event => {
    const source = manager.dragOperation.source?.element;
    if (!source || !isLegacyDnd(source)) return;
    const roots = [...new Set([source,
      ...Array.from(manager.registry.droppables, item => item.element).filter(Boolean)])];
    try {
      for (const root of roots) assertStaticGeometry(root);
      tracker = getTracker(source.ownerDocument.defaultView);
      const wasRejected = geometryRejected(manager);
      manager[REJECTED_KEY] = false;
      if (wasRejected) manager.collisionObserver.enable();
      tracker.active.set(manager, roots);
    } catch (error) {
      event.preventDefault();
      source.dispatchEvent(new source.ownerDocument.defaultView.CustomEvent('paneldndcompatblocked', {
        bubbles: true, detail: { code: error.code, message: error.message },
      }));
    }
  });
  manager.monitor.addEventListener('dragstart', () => {
    const roots = tracker?.active.get(manager), controller = manager.dragOperation.controller;
    if (!roots || !controller || controller.signal.aborted) return;
    clearInteraction(); detachAbort();
    clearInteraction = markInteractionSurfaces(roots, manager);
    controller.signal.addEventListener('abort', release, { once:true });
    detachAbort = () => controller.signal.removeEventListener('abort', release);
  });
  manager.monitor.addEventListener('dragend', release);
  const destroy = manager.destroy.bind(manager);
  manager.destroy = () => { release(); return destroy(); };
}
