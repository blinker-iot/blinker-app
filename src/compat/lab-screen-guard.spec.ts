import { installLabScreenGuard, LabScreenGuard } from './lab-screen-guard';

describe('lab-only OLED screen protection', () => {
  let guard: LabScreenGuard | undefined;
  beforeEach(() => { vi.useFakeTimers(); localStorage.removeItem('blinker.burnin-guard'); });
  afterEach(() => { guard?.dispose(); guard = undefined; vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); document.body.innerHTML = ''; });
  const install = () => guard = installLabScreenGuard(document, window);

  it('protects a manually operated cloud phone after idle without an automation badge', async () => {
    const control = document.createElement('button');
    const clicked = vi.fn();
    control.onclick = clicked;
    document.body.append(control);
    guard = installLabScreenGuard(document, window, { showTestBadge: false });
    expect(document.getElementById('blinker-lab-test-badge')).toBeNull();
    await vi.advanceTimersByTimeAsync(59999);
    expect(guard!.state()).toMatchObject({ active: false, shifts: 0 });
    await vi.advanceTimersByTimeAsync(1);
    expect(guard!.state().active).toBe(true);
    await vi.advanceTimersByTimeAsync(20000);
    const shifts = guard!.state().shifts;
    expect(shifts).toBeGreaterThan(0);
    control.click();
    expect(clicked).not.toHaveBeenCalled();
    expect(guard!.state().active).toBe(false);
    await vi.advanceTimersByTimeAsync(5000);
    expect(guard!.state().shifts).toBe(shifts);
    control.click();
    expect(clicked).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60000);
    expect(guard!.state().active).toBe(true);
    expect(document.querySelectorAll('#blinker-lab-screen-guard')).toHaveLength(1);
  });
  it('starts hidden, then replaces static content with a black idle surface', async () => {
    install(); expect(guard!.state().active).toBe(false);
    await vi.advanceTimersByTimeAsync(60000);
    expect(guard!.state().active).toBe(true);
    expect(document.getElementById('blinker-lab-screen-guard')!.style.background).toBe('rgb(0, 0, 0)');
  });
  it('moves a low-luminance, click-through test badge before idle', async () => {
    install();
    const badge = document.getElementById('blinker-lab-test-badge')!;
    const initial = badge.style.transform;
    expect(badge.style.pointerEvents).toBe('none');
    expect(badge.getAttribute('aria-hidden')).toBe('true');
    expect(badge.style.color).toBe('rgb(170, 170, 170)');
    await vi.advanceTimersByTimeAsync(2000);
    expect(badge.style.transform).not.toBe(initial);
    expect(guard!.state().active).toBe(false);
    await vi.advanceTimersByTimeAsync(58000);
    expect(badge.style.display).toBe('none');
  });
  it('also moves while idle and stops all timers on disposal', async () => {
    install(); await vi.advanceTimersByTimeAsync(60000);
    const label = document.querySelector('#blinker-lab-screen-guard > div') as HTMLElement;
    const initial = label.style.transform;
    await vi.advanceTimersByTimeAsync(20000); expect(label.style.transform).not.toBe(initial);
    guard!.dispose(); expect(vi.getTimerCount()).toBe(0);
    expect(window.__BLINKER_LAB_SCREEN_GUARD__).toBeUndefined();
    expect(document.getElementById('blinker-lab-test-badge')).toBeNull();
  });
  it('consumes the first click, preserving the underlying control and entered text', async () => {
    const control = document.createElement('button'), clicked = vi.fn();
    control.onclick = clicked; document.body.append(control);
    install(); await vi.advanceTimersByTimeAsync(60000);
    control.click(); expect(clicked).not.toHaveBeenCalled(); expect(guard!.state().active).toBe(false);
    control.click(); expect(clicked).toHaveBeenCalledOnce();
  });
  it('resets on activity without adding multiple guard instances', async () => {
    install(); await vi.advanceTimersByTimeAsync(59000);
    document.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    await vi.advanceTimersByTimeAsync(2000); expect(guard!.state().active).toBe(false);
    expect(installLabScreenGuard(document, window)).toBe(guard);
    expect(document.querySelectorAll('#blinker-lab-screen-guard').length).toBe(1);
  });
  it('does not show or animate in the background', async () => {
    install(); vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(120000); expect(guard!.state().active).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    expect(document.getElementById('blinker-lab-test-badge')!.style.display).toBe('none');
  });
  it('supports the existing explicit off preference without touching other storage', () => {
    localStorage.setItem('blinker.burnin-guard', 'off');
    const timers = vi.getTimerCount();
    expect(install()).toBeUndefined(); expect(vi.getTimerCount()).toBe(timers);
    expect(document.getElementById('blinker-lab-screen-guard')).toBeNull();
    expect(document.getElementById('blinker-lab-test-badge')).toBeNull();
  });
  it('has no RGB flashing timer or global brightness changes', async () => {
    install(); await vi.advanceTimersByTimeAsync(360000);
    expect(document.querySelector('.burnin-flash')).toBeNull();
    expect(guard!.state().active).toBe(true);
    expect(vi.getTimerCount()).toBe(1);
  });
  it('lets ordinary foreground controls receive input and click events', () => {
    const control = document.createElement('button'), clicked = vi.fn();
    control.onclick = clicked; document.body.append(control); install();
    control.click(); expect(clicked).toHaveBeenCalledOnce();
  });
  it('does not wake or send a wheel event to the page behind the idle surface', async () => {
    const wheel = vi.fn(); document.body.addEventListener('wheel', wheel);
    install(); await vi.advanceTimersByTimeAsync(60000);
    const event = new WheelEvent('wheel', { bubbles: true, cancelable: true });
    document.body.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true); expect(wheel).not.toHaveBeenCalled();
    expect(guard!.state().active).toBe(true);
    document.body.removeEventListener('wheel', wheel);
  });
  it('swallows a complete touch wake gesture without passing it through', async () => {
    const control = document.createElement('button'), clicked = vi.fn();
    control.onclick = clicked; document.body.append(control); install();
    await vi.advanceTimersByTimeAsync(60000);
    control.dispatchEvent(new Event('touchstart', { bubbles: true, cancelable: true }));
    expect(guard!.state().active).toBe(true);
    control.click(); expect(clicked).not.toHaveBeenCalled();
    expect(guard!.state().active).toBe(false);
    // JSDOM queues selectionchange after programmatic focus changes.
    await vi.advanceTimersByTimeAsync(1);
    expect(vi.getTimerCount()).toBe(2);
  });
  it('restores focus while consuming the first key after idle', async () => {
    const input = document.createElement('input'); document.body.append(input); input.focus(); install();
    await vi.advanceTimersByTimeAsync(60000);
    expect(document.activeElement?.id).toBe('blinker-lab-screen-guard');
    const event = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    document.activeElement!.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(input); expect(input.value).toBe('');
  });
  it('keeps the black surface active on resize and clamps text inside the viewport', async () => {
    install(); await vi.advanceTimersByTimeAsync(60000);
    vi.spyOn(window, 'innerWidth', 'get').mockReturnValue(240);
    vi.spyOn(window, 'innerHeight', 'get').mockReturnValue(180);
    window.dispatchEvent(new Event('resize'));
    expect(guard!.state().active).toBe(true);
    const transform = (document.querySelector('#blinker-lab-screen-guard > div') as HTMLElement).style.transform;
    const [x, y] = transform.match(/[\d.]+(?=px)/g)!.map(Number);
    expect(x).toBeLessThanOrEqual(28); expect(y).toBeLessThanOrEqual(147);
  });
  it('keeps guarding a visible embedded panel when focus moves into and out of its frame', async () => {
    const frame = document.createElement('iframe');
    frame.setAttribute('sandbox', 'allow-scripts');
    document.body.append(frame);
    guard = installLabScreenGuard(document, window, { showTestBadge: false });
    vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    await vi.advanceTimersByTimeAsync(55000);
    frame.focus();
    window.dispatchEvent(new Event('blur'));
    await vi.advanceTimersByTimeAsync(59999);
    expect(guard!.state().active).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    window.dispatchEvent(new Event('focus'));
    expect(guard!.state().active).toBe(true);
    expect(document.activeElement?.id).toBe('blinker-lab-screen-guard');
    document.activeElement?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(guard!.state().active).toBe(false);
    expect(document.activeElement).toBe(frame);
    await vi.advanceTimersByTimeAsync(60000);
    expect(guard!.state().active).toBe(true);
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(60000);
    expect(guard!.state().active).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });
  it('suspends on blur, resumes on focus, and never creates duplicate motion timers', async () => {
    install(); window.dispatchEvent(new Event('blur')); expect(vi.getTimerCount()).toBe(0);
    window.dispatchEvent(new Event('focus')); guard!.wake(); guard!.wake();
    expect(vi.getTimerCount()).toBe(2);
    await vi.advanceTimersByTimeAsync(60001);
    expect(vi.getTimerCount()).toBe(1);
    guard!.dispose(); window.dispatchEvent(new Event('focus')); expect(vi.getTimerCount()).toBe(0);
  });
  it('uses infrequent non-animated position changes with reduced motion', async () => {
    const addListener = vi.fn(), removeListener = vi.fn();
    vi.stubGlobal('matchMedia', vi.fn().mockReturnValue({ matches: true, addListener, removeListener }));
    install(); const badge = document.getElementById('blinker-lab-test-badge')!, initial = badge.style.transform;
    await vi.advanceTimersByTimeAsync(19000); expect(badge.style.transform).toBe(initial);
    await vi.advanceTimersByTimeAsync(1000); expect(badge.style.transform).not.toBe(initial);
    expect(badge.style.transition).toBe('none');
    guard!.dispose(); expect(removeListener).toHaveBeenCalledWith(addListener.mock.calls[0][0]);
  });
  it('continues protecting the screen when local storage is unavailable', async () => {
    vi.spyOn(window.localStorage, 'getItem').mockImplementation(() => { throw new Error('Storage disabled'); });
    install(); await vi.advanceTimersByTimeAsync(60000); expect(guard!.state().active).toBe(true);
  });
  it('rejects invalid timers without mounting elements', () => {
    expect(() => installLabScreenGuard(document, window, { idleMs: 0 })).toThrow('Invalid screen guard timing');
    expect(() => installLabScreenGuard(document, window, { shiftMs: NaN })).toThrow('Invalid screen guard timing');
    expect(document.getElementById('blinker-lab-test-badge')).toBeNull();
  });
});
