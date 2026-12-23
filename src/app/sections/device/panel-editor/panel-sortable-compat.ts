import { parseTranslate } from '@dnd-kit/dom/utilities';

const feedbackTransform = '--dnd-transform';

export function supportsIndividualTranslate(): boolean {
  return typeof CSS !== 'undefined' && CSS.supports('translate', '1px 1px');
}

// Reserve the legacy inline drag surface before pointerdown. Waiting for the
// 8px sensor threshold is too late once native panning cancels the pointer.
// Modern engines retain the existing inline scroll/activation behavior.
export function installLegacyInlineTouchAction(element: HTMLElement): () => void {
  if (supportsIndividualTranslate()) return () => {};
  const property = 'touch-action';
  const base = element.style.getPropertyValue(property);
  const priority = element.style.getPropertyPriority(property);
  element.style.setProperty(property, 'none', priority);
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    if (element.style.getPropertyValue(property) !== 'none'
      || element.style.getPropertyPriority(property) !== priority) return;
    if (base) element.style.setProperty(property, base, priority);
    else element.style.removeProperty(property);
  };
}

// Feedback measures the moved element for collisions. On old WebViews its
// individual translate is ignored, so bridge only this panel's owned feedback.
export function installLegacyPanelFeedback(element: HTMLElement): () => void {
  if (supportsIndividualTranslate()) return () => {};
  let base: string | undefined, priority = '', applied: string | undefined;
  const restore = () => {
    if (applied === undefined || element.style.getPropertyValue(feedbackTransform) !== applied) return;
    if (base) element.style.setProperty(feedbackTransform, base, priority);
    else element.style.removeProperty(feedbackTransform);
  };
  const update = () => {
    if (!element.hasAttribute('data-dnd-dragging')) {
      restore(); base = applied = undefined;
      return;
    }
    const translate = parseTranslate(element.style.getPropertyValue('--dnd-translate'));
    if (!translate || ![translate.x, translate.y, translate.z].every(Number.isFinite)) return;
    const current = element.style.getPropertyValue(feedbackTransform);
    if (applied === undefined || current !== applied) {
      base = current; priority = element.style.getPropertyPriority(feedbackTransform);
    }
    const value = `translate3d(${translate.x}px, ${translate.y}px, ${translate.z}px)`
      + (base && base !== 'none' ? ` ${base}` : '');
    if (current !== value) {
      applied = value;
      element.style.setProperty(feedbackTransform, value, priority);
    }
  };
  const observer = new MutationObserver(update);
  observer.observe(element, { attributes: true, attributeFilter: ['style', 'data-dnd-dragging'] });
  update();
  return () => { observer.disconnect(); restore(); };
}

export function panelLayoutKeyframes(card: Element, x: number, y: number): Keyframe[] {
  if (supportsIndividualTranslate()) return [{ translate: `${x}px ${y}px` }, { translate: '0px 0px' }];
  const transform = getComputedStyle(card).transform;
  const base = transform && transform !== 'none' ? ` ${transform}` : '';
  return [{ transform: `translate3d(${x}px, ${y}px, 0)${base}` }, { transform: `translate3d(0, 0, 0)${base}` }];
}
