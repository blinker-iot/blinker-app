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
  afterEach(() => {
    delete document.documentElement.dataset['otaStatus'];
    delete document.documentElement.dataset['otaVersion'];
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
      vi.spyOn(main, 'getClientRects').mockReturnValue([{}] as unknown as DOMRectList);
      vi.spyOn(main, 'getBoundingClientRect').mockReturnValue({ width: 320, height: 580 } as DOMRect);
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
