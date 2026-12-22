import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { previewWithDisplay, readFeedbackDisplay } from './feedback-display';
import {
  validateFeedbackDiagnosticSnapshot, renderFeedbackDiagnosticSnapshot, parseFeedbackDiagnosticText,
} from './feedback-diagnostics-contract.js';

const getSize = vi.hoisted(() => vi.fn());
vi.mock('@capacitor/core', () => ({
  Capacitor: { getPlatform: () => 'android', isPluginAvailable: () => true },
  registerPlugin: () => ({ getSize }),
}));

const viewport = { width: 320, height: 684, pixelRatio: 3.38 };
const screen = { width: 320, height: 704, pixelWidth: 1080, pixelHeight: 2376,
  insetTop: 23, insetRight: 0, insetBottom: 12, insetLeft: 0 };
const sample = {
  schema: 'app-feedback-diagnostics/2', capturedAt: '2026-12-21T00:00:00.000Z',
  appVersion: '3.0.16', appBuild: '3000016', native: true, platform: 'android', os: 'Android',
  osVersion: '16', browser: 'Chrome', browserMajor: 135, language: 'zh', route: 'feedback',
  online: true, visibility: 'visible', viewport, windowMinutes: 15, maxEvents: 100, truncated: false, events: [],
};
const base = validateFeedbackDiagnosticSnapshot(sample);
const request = vi.fn();
const supported = { status: 200, data: { screen: true } };
beforeEach(() => {
  vi.stubGlobal('screen', { width: 320, height: 704 });
  vi.stubGlobal('fetch', request.mockReset().mockResolvedValue(Response.json(supported)));
  getSize.mockReset().mockResolvedValue({ pixelWidth: 1080, pixelHeight: 2376, serial: 'do-not-send' });
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe('optional screen metrics in the private feedback preview', () => {
  it('checks the public capability anonymously, includes only dimensions and removes its probe', async () => {
    const count = document.body.childElementCount;
    const reading = await readFeedbackDisplay();
    expect(request).toHaveBeenCalledWith(expect.stringMatching(/\/api\/v1\/feedback\/diagnostics-capabilities$/),
      expect.objectContaining({ credentials: 'omit', redirect: 'error', cache: 'no-store' }));
    expect(reading?.include).toBe(true);
    expect(reading?.screen).toMatchObject({ width: 320, height: 704, pixelWidth: 1080, pixelHeight: 2376 });
    expect(reading?.screen).not.toHaveProperty('serial');
    expect(document.body.childElementCount).toBe(count);
  });

  it('round trips the exact frozen preview without mutating a legacy snapshot', () => {
    const next = previewWithDisplay(base, { screen, include: true });
    expect(parseFeedbackDiagnosticText(renderFeedbackDiagnosticSnapshot(next)).viewport.screen).toEqual(screen);
    expect(Object.isFrozen(next.viewport.screen)).toBe(true);
    expect(base.viewport).not.toHaveProperty('screen');
    expect(previewWithDisplay(base, { screen, include: false })).toBe(base);
  });

  it.each([null, { ...screen, width: -1 }, { ...screen, insetTop: 2.75 },
    { ...screen, deviceId: 'never' }, { ...screen, pixelWidth: null }, { ...screen, insetLeft: 5000 }])
    ('rejects a malformed field set %#', invalid => {
      expect(() => validateFeedbackDiagnosticSnapshot({ ...sample, viewport: { ...viewport, screen: invalid } })).toThrow();
    });

  it.each([new Response(null, { status: 404 }), Response.json({ status: 200, data: { screen: 'true' } }),
    new Response('<html>')])('keeps the old server payload for unsupported gateways %#', async reply => {
    request.mockResolvedValue(reply);
    const info = await readFeedbackDisplay();
    expect(info?.include).toBe(false);
    expect(previewWithDisplay(base, info)).toBe(base);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('does not invent native dimensions on an older APK', async () => {
    getSize.mockRejectedValue(new Error('unsupported'));
    const reading = await readFeedbackDisplay();
    expect(reading?.screen).toMatchObject({ pixelWidth: null, pixelHeight: null, width: 320 });
    expect(previewWithDisplay(base, reading).viewport.screen?.pixelWidth).toBeNull();
  });

  it('distinguishes a service opt-out from a failed check and never puts either reason into the draft', async () => {
    request.mockResolvedValueOnce(Response.json({ status: 200, data: { screen: false } }))
      .mockRejectedValueOnce(new Error('private network details'))
      .mockResolvedValueOnce(Response.json({ status: 200, data: { screen: 'true' } }));
    for (const limitation of ['unsupported', 'unavailable', 'unavailable']) {
      const reading = await readFeedbackDisplay('manual');
      expect(reading).toMatchObject({ include: false, limitation });
      expect(JSON.stringify(reading)).not.toContain('private network details');
      expect(previewWithDisplay(base, reading)).toBe(base);
    }
    expect(request).toHaveBeenCalledTimes(3);
  });

  it('lets an explicit refresh use one slower capability response without delaying the first preview', async () => {
    vi.useFakeTimers();
    request.mockImplementation(() => new Promise(resolve => setTimeout(() => resolve(Response.json(supported)), 900)));
    const first = readFeedbackDisplay();
    await vi.advanceTimersByTimeAsync(321);
    expect(await first).toMatchObject({ include: false, limitation: 'timeout' });
    const manual = readFeedbackDisplay('manual');
    await vi.advanceTimersByTimeAsync(910);
    const result = await manual;
    expect(request).toHaveBeenCalledTimes(2);
    expect(result?.include).toBe(true);
    expect(result?.limitation).toBeUndefined();
    expect(previewWithDisplay(base, result).viewport.screen?.pixelHeight).toBe(2376);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('stops an unresponsive manual gateway lookup after two seconds and keeps the native reading local', async () => {
    vi.useFakeTimers();
    request.mockReturnValue(new Promise(() => {}));
    const manual = readFeedbackDisplay('manual');
    await vi.advanceTimersByTimeAsync(2001);
    expect(await manual).toMatchObject({ include: false, limitation: 'timeout', screen: { pixelWidth: 1080, pixelHeight: 2376 } });
    expect(request.mock.calls[0][1].signal.aborted).toBe(true);
    expect(request).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps an unresponsive capability probe and display plugin inside the preview deadline', async () => {
    vi.useFakeTimers();
    request.mockReturnValue(new Promise(() => {}));
    getSize.mockReturnValue(new Promise(() => {}));
    const read = readFeedbackDisplay();
    await vi.advanceTimersByTimeAsync(350);
    expect(await read).toMatchObject({ include: false, screen: { pixelWidth: null, pixelHeight: null } });
    expect(request.mock.calls[0][1].signal.aborted).toBe(true);
  });
});
