import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { previewWithDisplay, readFeedbackDisplay, readFeedbackSupport } from './feedback-display';
import {
  MAX_BYTES, validateFeedbackDiagnosticSnapshot, renderFeedbackDiagnosticSnapshot, parseFeedbackDiagnosticText,
} from './feedback-diagnostics-contract.js';

const platform = vi.hoisted(() => vi.fn());
const getSize = vi.hoisted(() => vi.fn());
vi.mock('@capacitor/core', () => ({
  Capacitor: { getPlatform: platform, isPluginAvailable: () => true },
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
const ai = { sequence: 1, at: sample.capturedAt, kind: 'ai', code: 'AI_GENERATE_ACCESS_DENIED', route: 'ai',
  endpoint: null, method: null, status: null, durationMs: null, errorName: null, asset: null, line: null, column: null };
const opened = { ...ai, sequence: 2, kind: 'feedback', code: 'FEEDBACK_OPENED', route: 'feedback' };
const request = vi.fn();
const supported = { status: 200, data: { screen: true } };
beforeEach(() => {
  vi.stubGlobal('screen', { width: 320, height: 704 });
  vi.stubGlobal('fetch', request.mockReset().mockResolvedValue(Response.json(supported)));
  platform.mockReset().mockReturnValue('android');
  getSize.mockReset().mockResolvedValue({ pixelWidth: 1080, pixelHeight: 2376, serial: 'do-not-send' });
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe('independent AI and display support in feedback', () => {
  it.each([
    { data: { screen: true }, include: true, aiGeneration: false },
    { data: { screen: true, aiGeneration: 'true' }, include: true, aiGeneration: false },
    { data: { screen: false, aiGeneration: true }, include: false, aiGeneration: true },
    { data: { aiGeneration: true }, include: false, aiGeneration: true },
    { data: { screen: 'true', aiGeneration: true }, include: false, aiGeneration: true },
    { data: { screen: true, aiGeneration: true }, include: true, aiGeneration: true },
  ])('negotiates each field from one anonymous response %#', async ({ data, include, aiGeneration }) => {
    request.mockResolvedValue(Response.json({ status: 200, data }));
    const support = await readFeedbackSupport();
    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0][1]).toMatchObject({ credentials: 'omit', redirect: 'error', cache: 'no-store' });
    expect(support).toMatchObject({ display: { include }, aiGeneration });
  });

  it.each([
    Response.json({ status: 200, data: { aiGeneration: true } }, { status: 404 }),
    Response.json({ status: 503, data: { aiGeneration: true } }),
    new Response('{"status":200,"data":{"aiGeneration":true}}'),
  ])('ignores unsupported response envelopes %#', async reply => {
    request.mockResolvedValue(reply);
    expect(await readFeedbackSupport()).toMatchObject({ aiGeneration: false, display: { include: false } });
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('filters every AI event before a legacy preview without changing other events or the captured snapshot', () => {
    const snapshot = validateFeedbackDiagnosticSnapshot({ ...sample, events: [ai, opened, { ...ai, sequence: 3 }] });
    const legacy = previewWithDisplay(snapshot);
    expect(legacy).toEqual({ ...base, events: [opened] });
    expect(renderFeedbackDiagnosticSnapshot(legacy)).not.toContain(ai.code);
    expect(Object.isFrozen(legacy.events)).toBe(true);
    expect(snapshot.events).toHaveLength(3);
    expect(previewWithDisplay(snapshot, { screen, include: false }, true)).toBe(snapshot);
    const displayOnly = previewWithDisplay(snapshot, { screen, include: true });
    expect(displayOnly.viewport.screen).toEqual(screen);
    expect(displayOnly.events).toEqual([opened]);
    const all = previewWithDisplay(snapshot, { screen, include: true }, true);
    expect(parseFeedbackDiagnosticText(renderFeedbackDiagnosticSnapshot(all)).events).toEqual(snapshot.events);
  });

  it('keeps the newest events inside the existing frozen payload limit', () => {
    const events = Array.from({ length: 100 }, (_, i) => ({ ...ai, sequence: i + 1 }));
    const snapshot = validateFeedbackDiagnosticSnapshot({ ...sample, events });
    const next = previewWithDisplay(snapshot, { screen, include: true }, true);
    expect(renderFeedbackDiagnosticSnapshot(next).length).toBeLessThanOrEqual(MAX_BYTES);
    expect(next.truncated).toBe(true);
    expect(next.events.at(-1)?.sequence).toBe(100);
    expect(Object.isFrozen(next.events)).toBe(true);
    expect(snapshot.events).toHaveLength(100);
    expect(previewWithDisplay(snapshot, { screen, include: true }).events).toEqual([]);
  });

  it('keeps the AI capability without a usable screen or native pixel reading', async () => {
    request.mockImplementation(async () => Response.json({ status: 200, data: { screen: true, aiGeneration: true } }));
    vi.stubGlobal('screen', undefined);
    expect(await readFeedbackSupport()).toEqual({ aiGeneration: true });
    expect(getSize).not.toHaveBeenCalled();
    vi.stubGlobal('screen', { width: 320, height: 704 });
    getSize.mockRejectedValue(new Error('unsupported'));
    expect(await readFeedbackSupport()).toMatchObject({ aiGeneration: true,
      display: { include: true, screen: { pixelWidth: null, pixelHeight: null } } });
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('drops stale dimensions only when the screen rotates during a manual refresh', async () => {
    vi.useFakeTimers();
    request.mockImplementation(() => new Promise(resolve => setTimeout(() =>
      resolve(Response.json({ status: 200, data: { screen: true, aiGeneration: true } })), 900)));
    const reading = readFeedbackSupport('manual');
    await vi.advanceTimersByTimeAsync(400);
    vi.stubGlobal('screen', { width: 704, height: 320 });
    await vi.advanceTimersByTimeAsync(510);
    expect(await reading).toEqual({ aiGeneration: true });
    expect(request).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['initial', 'manual'] as const)('retains AI support if the display plugin times out first (%s)', async mode => {
    vi.useFakeTimers();
    getSize.mockReturnValue(new Promise(() => {}));
    request.mockResolvedValue(Response.json({ status: 200, data: { screen: true, aiGeneration: true } }));
    const reading = readFeedbackSupport(mode);
    await vi.advanceTimersByTimeAsync(320);
    expect(await reading).toMatchObject({ aiGeneration: true, display: { include: true, screen: { pixelWidth: null } } });
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['initial', 'manual'] as const)('omits AI after the %s gateway deadline, even while parsing JSON', async mode => {
    vi.useFakeTimers();
    request.mockResolvedValue({ status: 200, headers: new Headers({ 'content-type': 'application/json' }),
      json: () => new Promise(() => {}) });
    const reading = readFeedbackSupport(mode);
    await vi.advanceTimersByTimeAsync(mode === 'manual' ? 15_000 : 2000);
    expect(await reading).toMatchObject({ aiGeneration: false, display: { include: false, limitation: 'timeout' } });
    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0][1].signal.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('optional screen metrics in the private feedback preview', () => {
  it('starts the anonymous lookup before the synchronous inset read and native bridge dispatch', async () => {
    const insets = vi.spyOn(window, 'getComputedStyle');
    try {
      const reading = await readFeedbackDisplay();
      expect(reading?.include).toBe(true);
      expect(request).toHaveBeenCalledBefore(insets);
      expect(request).toHaveBeenCalledBefore(getSize);
      expect(request).toHaveBeenCalledTimes(1);
    } finally { insets.mockRestore(); }
  });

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

  it('allows a cold Android lookup beyond the local deadline without probing twice', async () => {
    vi.useFakeTimers();
    request.mockImplementation(() => new Promise(resolve => setTimeout(() => resolve(Response.json(supported)), 900)));
    const first = readFeedbackDisplay();
    await vi.advanceTimersByTimeAsync(500);
    expect(request.mock.calls[0][1].signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(400);
    expect(await first).toMatchObject({ include: true, screen: { pixelHeight: 2376 } });
    expect(request).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['ios', 'web'])('preserves the short initial lookup on %s and allows a manual refresh', async name => {
    platform.mockReturnValue(name);
    vi.useFakeTimers();
    request.mockImplementation(() => new Promise(resolve => setTimeout(() => resolve(Response.json(supported)), 900)));
    const first = readFeedbackDisplay();
    await vi.advanceTimersByTimeAsync(500);
    expect(await first).toMatchObject({ include: false, limitation: 'timeout' });
    const manual = readFeedbackDisplay('manual');
    await vi.advanceTimersByTimeAsync(910);
    const result = await manual;
    expect(request).toHaveBeenCalledTimes(2);
    expect(result?.include).toBe(true);
    expect(result?.limitation).toBeUndefined();
    expect(previewWithDisplay(base, result).viewport.screen?.width).toBe(320);
    expect(getSize).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['ios', 'web'])('keeps a two-second manual deadline on %s', async name => {
    platform.mockReturnValue(name);
    vi.useFakeTimers();
    request.mockReturnValue(new Promise(() => {}));
    const manual = readFeedbackDisplay('manual');
    await vi.advanceTimersByTimeAsync(2000);
    expect(await manual).toMatchObject({ include: false, limitation: 'timeout' });
    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0][1].signal.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('bounds an Android manual check at fifteen seconds and keeps the native reading local', async () => {
    vi.useFakeTimers();
    request.mockReturnValue(new Promise(() => {}));
    const manual = readFeedbackDisplay('manual');
    await vi.advanceTimersByTimeAsync(14999);
    expect(request.mock.calls[0][1].signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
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
    await vi.advanceTimersByTimeAsync(2000);
    expect(await read).toMatchObject({ include: false, screen: { pixelWidth: null, pixelHeight: null } });
    expect(request.mock.calls[0][1].signal.aborted).toBe(true);
  });
});
