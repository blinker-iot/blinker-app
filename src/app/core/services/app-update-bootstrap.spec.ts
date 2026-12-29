import { acknowledgeRenderedApp, renderedRoute } from './app-update-bootstrap';
import { App } from '@capacitor/app';
import { Capacitor } from '@capacitor/core';

vi.mock('@capacitor/app', () => ({ App: { getInfo: vi.fn() } }));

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
    vi.mocked(App.getInfo).mockReset();
    delete document.documentElement.dataset['otaStatus'];
    delete document.documentElement.dataset['otaVersion'];
  });

  const beta = { id: 'tech.diandeng.iot.beta', name: '点灯 测试3.0.2', version: '3.0.2-beta', build: '3000002' };
  const beta100 = { ...beta, name: '点灯3.0.100', version: '3.0.100-beta', build: '3000100' };
  function installed(info = beta, platform = 'android') {
    vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(platform !== 'web');
    vi.spyOn(Capacitor, 'getPlatform').mockReturnValue(platform);
    return vi.mocked(App.getInfo).mockResolvedValue(info);
  }

  it('accepts a slow beta launch only after the actual page paints, ignoring both startup overlays', async () => {
    vi.useFakeTimers();
    installed();
    const native = fixture();
    const host = document.createElement('div');
    host.innerHTML = '<div id="blinker-startup"><span>正在启动点灯…</span></div><div id="blinker-lab-screen-guard"></div>';
    document.body.append(host);
    try {
      await vi.advanceTimersByTimeAsync(7000);
      const ready = acknowledgeRenderedApp(native);
      await vi.advanceTimersByTimeAsync(31114);
      expect(native.notifyAppReady).not.toHaveBeenCalled();
      host.innerHTML = '<ion-app><ion-router-outlet><section class="ion-page"><main><button>Start</button></main></section></ion-router-outlet></ion-app>';
      visibleBox(host.querySelector('main')!);
      visibleBox(host.querySelector('button')!);
      await vi.advanceTimersByTimeAsync(16);
      expect(native.notifyAppReady).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(144);
      expect(await ready).toBe(true);
      expect(native.notifyAppReady).toHaveBeenCalledOnce();
      expect(document.documentElement.dataset['otaVersion']).toBe(confirmed.version);
    } finally { host.remove(); }
  });

  it('leaves a blank home shell unconfirmed until the foreground deadline', async () => {
    vi.useFakeTimers();
    const native = fixture();
    const outlet = document.createElement('ion-app');
    outlet.innerHTML = `<ion-router-outlet><app-device class="ion-page"><ion-content>
      <div slot="fixed" class="top-scroll-mask" aria-hidden="true"></div>
      <div class="device-page"><p></p><span>   </span></div>
      <div aria-hidden="true"><button>Decoration</button></div>
      <div style="opacity:0"><input></div>
    </ion-content></app-device></ion-router-outlet>`;
    document.body.append(outlet);
    try {
      for (const el of Array.from(outlet.querySelectorAll('ion-content,div,p,button,input'))) visibleBox(el);
      expect(renderedRoute(document)).toBeUndefined();
      const ready = acknowledgeRenderedApp(native);
      await vi.advanceTimersByTimeAsync(25001);
      expect(await ready).toBe(false);
      expect(native.notifyAppReady).not.toHaveBeenCalled();
      expect(document.documentElement.dataset['otaStatus']).toBeUndefined();
      expect(vi.getTimerCount()).toBe(0);
    } finally { outlet.remove(); }
  });

  it('waits for login controls to become visible and then acknowledges only once', async () => {
    vi.useFakeTimers();
    const native = fixture();
    const outlet = document.createElement('ion-app');
    outlet.innerHTML = `<ion-router-outlet><app-login class="ion-page"><ion-content>
      <div class="login-container" hidden><form><input type="email"></form></div>
    </ion-content></app-login></ion-router-outlet>`;
    document.body.append(outlet);
    try {
      visibleBox(outlet.querySelector('ion-content')!);
      visibleBox(outlet.querySelector('form')!);
      const box = visibleBox(outlet.querySelector('input')!);
      const ready = acknowledgeRenderedApp(native);
      await vi.advanceTimersByTimeAsync(250);
      expect(native.notifyAppReady).not.toHaveBeenCalled();
      outlet.querySelector<HTMLElement>('.login-container')!.hidden = false;
      box.mockReturnValue(new DOMRect(window.innerWidth, 0, 100, 42));
      expect(renderedRoute(document)).toBeUndefined();
      box.mockReturnValue(new DOMRect(8, 8, 100, 42));
      await vi.advanceTimersByTimeAsync(16);
      expect(native.notifyAppReady).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(144);
      expect(await ready).toBe(true);
      expect(native.notifyAppReady).toHaveBeenCalledOnce();
    } finally { outlet.remove(); }
  });

  it('accepts a painted text-only route without requiring a control or a particular language', () => {
    const outlet = document.createElement('ion-app');
    outlet.innerHTML = '<ion-router-outlet><section class="ion-page"><main><p>Bienvenue</p></main></section></ion-router-outlet>';
    document.body.append(outlet);
    try {
      visibleBox(outlet.querySelector('main')!);
      const range = document.createRange();
      const textBox = vi.fn(() => new DOMRect(0, 0, 0, 0));
      Object.defineProperty(range, 'getBoundingClientRect', { value: textBox });
      vi.spyOn(document, 'createRange').mockReturnValue(range);
      expect(renderedRoute(document)).toBeUndefined();
      textBox.mockReturnValue(new DOMRect(12, 18, 80, 18));
      expect(renderedRoute(document)).toBe(outlet.querySelector('.ion-page'));
      expect(range.toString()).toBe('Bienvenue');
    } finally { outlet.remove(); }
  });

  it.each([
    ['old beta', { name: '点灯 测试3.0.1', version: '3.0.1-beta', build: '3000001' }, 'android'],
    ['release', { id: 'tech.diandeng.iot' }, 'android'],
    ['release with the same short label', { ...beta100, id: 'tech.diandeng.iot' }, 'android'],
    ['short label with mismatched version', { ...beta100, version: '3.0.99-beta' }, 'android'],
    ['short label with mismatched build', { ...beta100, build: '3000099' }, 'android'],
    ['wrong version', { version: '3.0.3-beta' }, 'android'],
    ['wrong label', { name: 'Blinker 3.0 内测' }, 'android'],
    ['wrong build', { build: '3000001' }, 'android'],
    ['noncanonical patch', { name: '点灯 测试3.0.02', version: '3.0.02-beta' }, 'android'],
    ['out of range', { name: '点灯 测试3.0.1000000', version: '3.0.1000000-beta', build: '4000000' }, 'android'],
    ['iOS', {}, 'ios'],
    ['web', {}, 'web'],
  ] as const)('preserves the original 25 s deadline for %s even with a newer web bundle', async (_, fields, platform) => {
    vi.useFakeTimers();
    installed({ ...beta, ...fields }, platform);
    await vi.advanceTimersByTimeAsync(12000);
    const native = fixture();
    native.current.mockReset().mockImplementationOnce(() => new Promise(() => {}));
    const ready = acknowledgeRenderedApp(native);
    await vi.advanceTimersByTimeAsync(24999);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(await ready).toBe(false);
    expect(native.notifyAppReady).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not wait for package metadata, extend a retired attempt, or require native metadata to acknowledge', async () => {
    vi.useFakeTimers();
    let late!: () => void;
    const info = installed().mockImplementationOnce(() => new Promise(resolve => {
      late = () => resolve(beta);
    }));
    const native = fixture();
    native.current.mockReset().mockImplementationOnce(() => new Promise(() => {}));
    const ready = acknowledgeRenderedApp(native);
    expect(native.current).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(25000);
    expect(await ready).toBe(false);
    late();
    await vi.advanceTimersByTimeAsync(1);
    expect(native.notifyAppReady).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    info.mockImplementationOnce(() => new Promise(() => {}));
    expect(await acknowledgeRenderedApp(fixture(), page, () => route)).toBe(true);
    info.mockRejectedValueOnce(Error('unavailable'));
    expect(await acknowledgeRenderedApp(fixture(), page, () => route)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    { ...beta, name: '点灯 测试3.0.10', version: '3.0.10-beta', build: '3000010' },
    beta100,
  ])('counts parsing and late package metadata against the same 55 s deadline for $name', async later => {
    vi.useFakeTimers();
    installed(later).mockImplementationOnce(() => new Promise(resolve => setTimeout(() => resolve(later), 12000)));
    await vi.advanceTimersByTimeAsync(8000);
    const native = fixture();
    native.current.mockReset().mockImplementationOnce(() => new Promise(() => {}));
    const ready = acknowledgeRenderedApp(native);
    await vi.advanceTimersByTimeAsync(46999);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(await ready).toBe(false);
    expect(native.notifyAppReady).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not allow a fresh beta timer after the navigation deadline has already elapsed', async () => {
    vi.useFakeTimers();
    installed();
    await vi.advanceTimersByTimeAsync(55100);
    const native = fixture();
    const ready = acknowledgeRenderedApp(native, page, () => route);
    expect(await ready).toBe(false);
    expect(native.notifyAppReady).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps the beta foreground window separate from background time and rejects stale bundles', async () => {
    vi.useFakeTimers();
    installed();
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    const native = fixture();
    native.current.mockReset().mockResolvedValueOnce({ bundle: active })
      .mockResolvedValueOnce({ bundle: { ...active, id: 'replaced' } });
    let show!: () => void;
    const paint = () => new Promise<Element>(resolve => { show = () => resolve(route); });
    const ready = acknowledgeRenderedApp(native, paint, () => route);
    await vi.advanceTimersByTimeAsync(90000);
    visibility.mockReturnValue('visible');
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(40000);
    show();
    expect(await ready).toBe(false);
    expect(native.current).toHaveBeenCalledTimes(2);
    expect(native.notifyAppReady).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('waits for two fresh visible frames after a long background reload', async () => {
    vi.useFakeTimers();
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    const native = fixture();
    const outlet = document.createElement('ion-app');
    outlet.innerHTML = '<ion-router-outlet><section class="ion-page"><main><input></main></section></ion-router-outlet>';
    document.body.append(outlet);
    try {
      const main = outlet.querySelector('main')!;
      visibleBox(main);
      visibleBox(main.querySelector('input')!);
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
      outlet.innerHTML = '<ion-router-outlet><section class="ion-page"><main><input></main></section></ion-router-outlet>';
      document.body.append(outlet);
      visibleBox(outlet.querySelector('main')!);
      visibleBox(outlet.querySelector('input')!);
      await vi.advanceTimersByTimeAsync(16);
      expect(native.notifyAppReady).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(144);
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
      <app-device class="ion-page ion-page-invisible"><ion-content><div aria-hidden="true"></div><div><ion-button>Add</ion-button></div></ion-content></app-device>
      <app-profile class="ion-page ion-page-hidden"><main><button>Settings</button></main></app-profile>
      </ion-router-outlet></ion-tabs></app-home></ion-router-outlet>`;
    document.body.append(outlet);
    try {
      const first = outlet.querySelector<HTMLElement>('app-device')!;
      const second = outlet.querySelector<HTMLElement>('app-profile')!;
      const box = visibleBox(first.querySelector('ion-content')!);
      visibleBox(first.querySelector('ion-button')!);
      visibleBox(second.querySelector('main')!);
      visibleBox(second.querySelector('button')!);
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
      await vi.advanceTimersToNextTimerAsync(); // Blank-page retry.
      await vi.advanceTimersToNextTimerAsync(); // First painted tab frame.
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
    outlet.innerHTML = '<ion-router-outlet><section class="ion-page ion-page-hidden"><main><input></main></section></ion-router-outlet>';
    document.body.append(outlet);
    try {
      const main = outlet.querySelector('main')!;
      visibleBox(main.querySelector('input')!);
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
