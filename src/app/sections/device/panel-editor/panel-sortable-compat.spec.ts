import { installLegacyInlineTouchAction, installLegacyPanelFeedback, panelLayoutKeyframes } from './panel-sortable-compat';

describe('legacy inline panel gesture ownership', () => {
  let element: HTMLElement;
  let release: () => void;
  beforeEach(() => {
    vi.stubGlobal('CSS', { supports: vi.fn(() => false) });
    element = document.createElement('div');
    release = () => {};
  });
  afterEach(() => { release(); vi.unstubAllGlobals(); });

  it('reserves only the inline host before a pointer can be taken by scrolling and restores an absent property', () => {
    const outside = document.createElement('div'), child = document.createElement('button');
    element.append(child); element.style.color = 'blue';
    release = installLegacyInlineTouchAction(element);
    expect(element.style.getPropertyValue('touch-action')).toBe('none');
    expect(child.style.getPropertyValue('touch-action')).toBe('');
    expect(outside.style.getPropertyValue('touch-action')).toBe('');
    release();
    expect(element.style.getPropertyValue('touch-action')).toBe('');
    expect(element.style.color).toBe('blue');
    element.style.setProperty('touch-action', 'pan-x'); release();
    expect(element.style.getPropertyValue('touch-action')).toBe('pan-x');
  });

  it('restores the exact original touch action and priority', () => {
    element.style.setProperty('touch-action', 'pan-y', 'important');
    release = installLegacyInlineTouchAction(element);
    expect(element.style.getPropertyValue('touch-action')).toBe('none');
    expect(element.style.getPropertyPriority('touch-action')).toBe('important');
    release();
    expect(element.style.getPropertyValue('touch-action')).toBe('pan-y');
    expect(element.style.getPropertyPriority('touch-action')).toBe('important');
  });

  it('preserves newer external style or priority ownership', () => {
    for (const [value, priority] of [['pan-x', ''], ['none', 'important']]) {
      element.style.removeProperty('touch-action');
      release = installLegacyInlineTouchAction(element);
      element.style.setProperty('touch-action', value, priority); release();
      expect(element.style.getPropertyValue('touch-action')).toBe(value);
      expect(element.style.getPropertyPriority('touch-action')).toBe(priority);
    }
  });

  it('leaves a modern engine touch policy untouched and performs no style mutation', () => {
    vi.stubGlobal('CSS', { supports: vi.fn(() => true) });
    element.style.setProperty('touch-action', 'pan-y', 'important');
    const set = vi.spyOn(element.style, 'setProperty'), remove = vi.spyOn(element.style, 'removeProperty');
    release = installLegacyInlineTouchAction(element); release();
    expect(set).not.toHaveBeenCalled(); expect(remove).not.toHaveBeenCalled();
    expect(element.style.getPropertyValue('touch-action')).toBe('pan-y');
    expect(element.style.getPropertyPriority('touch-action')).toBe('important');
  });
});

describe('old WebView panel feedback compatibility', () => {
  let element: HTMLElement;
  let release: () => void;
  const settle = async () => { await Promise.resolve(); await Promise.resolve(); };
  const begin = (translate = '10px 20px 0', transform = 'none') => {
    element.style.setProperty('--dnd-transform', transform);
    element.style.setProperty('--dnd-translate', translate);
    element.setAttribute('data-dnd-dragging', 'true');
  };
  beforeEach(() => {
    vi.stubGlobal('CSS', { supports: vi.fn(() => false) });
    element = document.createElement('div'); document.body.append(element);
    release = installLegacyPanelFeedback(element);
  });
  afterEach(() => { release(); element.remove(); vi.unstubAllGlobals(); });

  it('bridges translation for geometry without changing the authored transform', async () => {
    element.style.transform = 'rotate(3deg)';
    begin('12px -24.5px 0', 'matrix(1, 0, 0, 1, 2, 3)'); await settle();
    expect(element.style.getPropertyValue('--dnd-transform')).toBe('translate3d(12px, -24.5px, 0px) matrix(1, 0, 0, 1, 2, 3)');
    expect(element.style.transform).toBe('rotate(3deg)');
  });

  it('updates without accumulating previous translations or observer loops', async () => {
    begin(); await settle();
    element.style.setProperty('--dnd-translate', '30px 40px 0'); await settle();
    const value = element.style.getPropertyValue('--dnd-transform');
    expect(value).toBe('translate3d(30px, 40px, 0px)');
    await settle(); expect(element.style.getPropertyValue('--dnd-transform')).toBe(value);
  });

  it('accepts a new library-owned base instead of retaining a previous drag', async () => {
    begin(); await settle();
    element.removeAttribute('data-dnd-dragging'); await settle();
    expect(element.style.getPropertyValue('--dnd-transform')).toBe('none');
    begin('4px 5px 0', 'scale(2)'); await settle();
    expect(element.style.getPropertyValue('--dnd-transform')).toBe('translate3d(4px, 5px, 0px) scale(2)');
  });

  it('does not recreate a property removed by the library during cleanup', async () => {
    begin(); await settle();
    element.style.removeProperty('--dnd-transform'); element.removeAttribute('data-dnd-dragging'); await settle();
    expect(element.style.getPropertyValue('--dnd-transform')).toBe('');
  });

  it('restores only owned feedback and disconnects on item destruction', async () => {
    begin(); await settle(); release();
    expect(element.style.getPropertyValue('--dnd-transform')).toBe('none');
    element.style.setProperty('--dnd-translate', '80px 90px 0'); await settle();
    expect(element.style.getPropertyValue('--dnd-transform')).toBe('none');
  });

  it('preserves a newer external base when disposed', async () => {
    begin(); await settle(); element.style.setProperty('--dnd-transform', 'scale(3)'); release();
    expect(element.style.getPropertyValue('--dnd-transform')).toBe('scale(3)');
  });

  it('does not observe or rewrite feedback on modern engines', async () => {
    release(); vi.stubGlobal('CSS', { supports: vi.fn(() => true) });
    release = installLegacyPanelFeedback(element); begin(); await settle();
    expect(element.style.getPropertyValue('--dnd-transform')).toBe('none');
  });

  it('does not bridge inactive elements or invalid translations', async () => {
    element.style.setProperty('--dnd-translate', '10px 20px 0'); await settle();
    expect(element.style.getPropertyValue('--dnd-transform')).toBe('');
    begin('invalid'); await settle(); expect(element.style.getPropertyValue('--dnd-transform')).toBe('none');
  });

  it('uses supported FLIP transforms and preserves the underlying card transform', () => {
    element.style.transform = 'scale(0.9)';
    expect(panelLayoutKeyframes(element, 10, -20)).toEqual([
      { transform: 'translate3d(10px, -20px, 0) scale(0.9)' },
      { transform: 'translate3d(0, 0, 0) scale(0.9)' },
    ]);
  });

  it('leaves modern individual-translate animation unchanged', () => {
    vi.stubGlobal('CSS', { supports: vi.fn(() => true) });
    expect(panelLayoutKeyframes(element, 10, -20)).toEqual([{ translate: '10px -20px' }, { translate: '0px 0px' }]);
  });
});
