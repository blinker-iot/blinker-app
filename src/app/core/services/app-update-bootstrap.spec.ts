import { acknowledgeRenderedApp, renderedRoute } from './app-update-bootstrap';

describe('Native startup acknowledgement', () => {
  const active = { id: 'b1', version: '3.0.85', status: 'pending' };
  const confirmed = { ...active, status: 'success' };
  const route = document.createElement('section');
  const page = async () => route;
  const fixture = () => ({
    current: vi.fn().mockResolvedValueOnce({ bundle: active }).mockResolvedValueOnce({ bundle: active })
      .mockResolvedValue({ bundle: confirmed }),
    notifyAppReady: vi.fn().mockResolvedValue({ bundle: confirmed }),
  });
  function visibleBox(element: Element, left = 0) {
    vi.spyOn(element, 'getClientRects').mockReturnValue([{}] as unknown as DOMRectList);
    return vi.spyOn(element, 'getBoundingClientRect').mockReturnValue(new DOMRect(left, 0, 320, 580));
  }
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    delete document.documentElement.dataset['otaStatus'];
    delete document.documentElement.dataset['otaVersion'];
  });

  it('waits for two fresh visible frames after a long background reload', async () => {
    vi.useFakeTimers();
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    const native = fixture();
    const outlet = document.createElement('ion-app');
    outlet.innerHTML = '<ion-router-outlet><section class="ion-page"><main><p></p></main></section></ion-router-outlet>';
    document.body.append(outlet);
    try {
      const main = outlet.querySelector('main')!;
      visibleBox(main);
      const ready = acknowledgeRenderedApp(native);
      await vi.advanceTimersByTimeAsync(40000);
      expect(native.notifyAppReady).not.toHaveBeenCalled();
      visibility.mockReturnValue('visible');
      document.dispatchEvent(new Event('visibilitychange'));
      await vi.advanceTimersByTimeAsync(16);
      expect(native.notifyAppReady).not.toHaveBeenCalled();
      visibility.mockReturnValue('hidden');
      document.dispatchEvent(new Event('visibilitychange'));
      await vi.advanceTimersByTimeAsync(40000);
      visibility.mockReturnValue('visible');
      document.dispatchEvent(new Event('visibilitychange'));
      await vi.advanceTimersByTimeAsync(16);
      expect(native.notifyAppReady).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(64);
      expect(await ready).toBe(true);
      expect(native.notifyAppReady).toHaveBeenCalledTimes(1);
      document.dispatchEvent(new Event('visibilitychange'));
      await vi.advanceTimersByTimeAsync(10000);
      expect(native.notifyAppReady).toHaveBeenCalledTimes(1);
    } finally { outlet.remove(); }
  });

  it('accepts a slow first route after ten seconds only once two visible frames agree', async () => {
    vi.useFakeTimers();
    const native = fixture();
    const outlet = document.createElement('ion-app');
    const ready = acknowledgeRenderedApp(native);
    try {
      await vi.advanceTimersByTimeAsync(10000);
      expect(native.notifyAppReady).not.toHaveBeenCalled();
      outlet.innerHTML = '<ion-router-outlet><section class="ion-page"><main><p></p></main></section></ion-router-outlet>';
      document.body.append(outlet);
      visibleBox(outlet.querySelector('main')!);
      await vi.advanceTimersByTimeAsync(16);
      expect(native.notifyAppReady).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(48);
      expect(await ready).toBe(true);
      expect(native.notifyAppReady).toHaveBeenCalledOnce();
    } finally { outlet.remove(); }
  });

  it('abandons an unpainted foreground document and ignores later visibility changes', async () => {
    vi.useFakeTimers();
    const native = fixture();
    const ready = acknowledgeRenderedApp(native);
    await vi.advanceTimersByTimeAsync(25001);
    expect(await ready).toBe(false);
    document.dispatchEvent(new Event('visibilitychange'));
    expect(vi.getTimerCount()).toBe(0);
    expect(native.notifyAppReady).not.toHaveBeenCalled();
  });

  it('does not grant a startup redirect a new window after a slow bridge read', async () => {
    vi.useFakeTimers();
    const native = fixture();
    const login = document.createElement('app-login');
    native.current.mockReset().mockResolvedValueOnce({ bundle: active }).mockImplementationOnce(async () => {
      await new Promise(resolve => setTimeout(resolve, 24000));
      return { bundle: active };
    }).mockResolvedValue({ bundle: confirmed });
    const paint = vi.fn(page).mockResolvedValueOnce(route).mockImplementationOnce(async () => {
      await new Promise(resolve => setTimeout(resolve, 1500));
      return login;
    });
    const ready = acknowledgeRenderedApp(native, paint, () => login);
    await vi.advanceTimersByTimeAsync(26000);
    expect(await ready).toBe(false);
    expect(native.notifyAppReady).not.toHaveBeenCalled();
    expect(document.documentElement.dataset['otaVersion']).toBeUndefined();
  });

  it('ignores a late native identity read after the foreground deadline', async () => {
    vi.useFakeTimers();
    const native = fixture();
    native.current.mockReset().mockResolvedValueOnce({ bundle: active }).mockImplementationOnce(async () => {
      await new Promise(resolve => setTimeout(resolve, 26000));
      return { bundle: active };
    }).mockResolvedValue({ bundle: confirmed });
    const ready = acknowledgeRenderedApp(native, page, () => route);
    await vi.advanceTimersByTimeAsync(20000);
    // A repeated visible event invalidates a paint but gives no extra time.
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(5001);
    expect(await ready).toBe(false);
    await vi.advanceTimersByTimeAsync(1000);
    expect(native.current).toHaveBeenCalledTimes(2);
    expect(native.notifyAppReady).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('retires a stalled acknowledgement without a second call or a late success marker', async () => {
    vi.useFakeTimers();
    const native = fixture();
    let confirm!: () => void;
    native.notifyAppReady.mockImplementationOnce(() => new Promise(resolve => {
      confirm = () => resolve({ bundle: confirmed });
    }));
    const ready = acknowledgeRenderedApp(native, page, () => route);
    await vi.advanceTimersByTimeAsync(25001);
    expect(await ready).toBe(false);
    confirm();
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(1000);
    expect(native.notifyAppReady).toHaveBeenCalledOnce();
    expect(native.current).toHaveBeenCalledTimes(2);
    expect(document.documentElement.dataset['otaStatus']).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('requires two frames of the same visible tab, not the enclosing home route', async () => {
    vi.useFakeTimers();
    const native = fixture();
    const outlet = document.createElement('ion-app');
    outlet.innerHTML = `<ion-router-outlet><app-home class="ion-page"><ion-tabs><ion-router-outlet>
      <app-device class="ion-page ion-page-invisible"><ion-content><div></div></ion-content></app-device>
      <app-profile class="ion-page ion-page-hidden"><main><p></p></main></app-profile>
      </ion-router-outlet></ion-tabs></app-home></ion-router-outlet>`;
    document.body.append(outlet);
    try {
      const first = outlet.querySelector<HTMLElement>('app-device')!;
      const second = outlet.querySelector<HTMLElement>('app-profile')!;
      const box = visibleBox(first.querySelector('ion-content')!);
      visibleBox(second.querySelector('main')!);
      const ready = acknowledgeRenderedApp(native);
      await vi.advanceTimersByTimeAsync(48);
      expect(native.notifyAppReady).not.toHaveBeenCalled();
      first.classList.remove('ion-page-invisible');
      first.style.opacity = '0';
      expect(renderedRoute(document)).toBeUndefined();
      first.style.opacity = '1';
      box.mockReturnValue(new DOMRect(window.innerWidth, 0, 320, 580));
      expect(renderedRoute(document)).toBeUndefined();
      box.mockReturnValue(new DOMRect(0, 0, 320, 580));
      expect(renderedRoute(document)).toBe(first);
      await vi.advanceTimersByTimeAsync(16);
      second.classList.remove('ion-page-hidden');
      expect(renderedRoute(document)).toBeUndefined();
      first.classList.add('ion-page-hidden');
      expect(renderedRoute(document)).toBe(second);
      await vi.advanceTimersByTimeAsync(16);
      expect(native.notifyAppReady).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(32);
      expect(await ready).toBe(true);
      expect(native.notifyAppReady).toHaveBeenCalledOnce();
    } finally { outlet.remove(); }
  });

  it('retires a hidden page on navigation without acknowledging a later foreground document', async () => {
    vi.useFakeTimers();
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    const native = fixture();
    const ready = acknowledgeRenderedApp(native);
    await vi.advanceTimersByTimeAsync(1);
    window.dispatchEvent(new Event('pagehide'));
    visibility.mockReturnValue('visible');
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(9001);
    expect(await ready).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    expect(native.notifyAppReady).not.toHaveBeenCalled();
  });

  it('discards both sampled frames if visibility changes during the last native read', async () => {
    const native = fixture();
    const paint = vi.fn(page);
    native.current.mockReset().mockResolvedValueOnce({ bundle: active }).mockImplementationOnce(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      return { bundle: active };
    }).mockResolvedValue({ bundle: confirmed });
    expect(await acknowledgeRenderedApp(native, paint, () => route)).toBe(true);
    expect(paint).toHaveBeenCalledTimes(2);
    expect(native.notifyAppReady).toHaveBeenCalledTimes(1);
  });

  it('does not acknowledge a replaced checksum with the same bundle ID and version', async () => {
    const native = fixture();
    native.current.mockReset().mockResolvedValueOnce({ bundle: { ...active, checksum: '1'.repeat(64) } })
      .mockResolvedValue({ bundle: { ...confirmed, checksum: '2'.repeat(64) } });
    expect(await acknowledgeRenderedApp(native, page, () => route)).toBe(false);
    expect(native.notifyAppReady).not.toHaveBeenCalled();
  });

  it('does not publish a ready marker on a mismatching acknowledgement checksum', async () => {
    const native = fixture();
    native.notifyAppReady.mockResolvedValueOnce({ bundle: { ...confirmed, checksum: '3'.repeat(64) } });
    expect(await acknowledgeRenderedApp(native, page, () => route)).toBe(false);
    expect(native.notifyAppReady).toHaveBeenCalledTimes(1);
    expect(document.documentElement.dataset['otaVersion']).toBeUndefined();
  });

  it('checks the original native bundle, rendered page and final success before recording ready', async () => {
    const native = fixture();
    expect(await acknowledgeRenderedApp(native, page, () => route)).toBe(true);
    expect(native.notifyAppReady).toHaveBeenCalledTimes(1);
    expect(document.documentElement.dataset['otaVersion']).toBe('3.0.85');
  });

  it('does not accept an empty outlet, an old hidden view or an unpainted screen', () => {
    const outlet = document.createElement('ion-app');
    outlet.innerHTML = '<ion-router-outlet><section class="ion-page ion-page-hidden"><main><p></p></main></section></ion-router-outlet>';
    document.body.append(outlet);
    try {
      const main = outlet.querySelector('main')!;
      expect(renderedRoute(document)).toBeUndefined();
      main.parentElement!.classList.remove('ion-page-hidden');
      expect(renderedRoute(document)).toBeUndefined();
      visibleBox(main);
      expect(renderedRoute(document)).toBe(main.parentElement);
    } finally { outlet.remove(); }
  });

  it('does not confirm a different bundle or a page that disappeared', async () => {
    const native = fixture();
    native.current.mockReset().mockResolvedValueOnce({ bundle: active })
      .mockResolvedValue({ bundle: { ...active, id: 'other' } });
    expect(await acknowledgeRenderedApp(native, page, () => route)).toBe(false);
    expect(native.notifyAppReady).not.toHaveBeenCalled();
    const hidden = fixture();
    expect(await acknowledgeRenderedApp(hidden, page, () => undefined)).toBe(false);
    expect(hidden.notifyAppReady).not.toHaveBeenCalled();
  });

  it('resamples one completed startup redirect under the same bundle and refuses continued churn', async () => {
    const login = document.createElement('app-login');
    const native = fixture();
    const paint = vi.fn(page).mockResolvedValueOnce(route).mockResolvedValueOnce(login);
    expect(await acknowledgeRenderedApp(native, paint, () => login)).toBe(true);
    expect(paint).toHaveBeenCalledTimes(2);
    expect(native.current).toHaveBeenCalledTimes(4);
    expect(native.notifyAppReady).toHaveBeenCalledOnce();

    const unstable = fixture(), stale = vi.fn(page);
    expect(await acknowledgeRenderedApp(unstable, stale, () => login)).toBe(false);
    expect(stale).toHaveBeenCalledTimes(2);
    expect(unstable.notifyAppReady).not.toHaveBeenCalled();
  });

  it('leaves rollback decisions to native on missing, failing or inconsistent receipts', async () => {
    for (const state of ['failure', 'pending', 'other']) {
      const native = fixture();
      if (state === 'failure') native.notifyAppReady.mockRejectedValueOnce(new Error('bridge offline'));
      if (state === 'pending') native.current.mockResolvedValue({ bundle: active });
      if (state === 'other') native.notifyAppReady.mockResolvedValue({ bundle: { ...confirmed, id: 'other' } });
      expect(await acknowledgeRenderedApp(native, page, () => route)).toBe(false);
      expect(native.notifyAppReady).toHaveBeenCalledTimes(1);
      expect(document.documentElement.dataset['otaStatus']).toBeUndefined();
    }
  });
});
