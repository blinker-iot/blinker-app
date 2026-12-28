import { Capacitor, registerPlugin } from '@capacitor/core';
import { API } from 'src/app/configs/api.config';
import {
  MAX_BYTES, type FeedbackDiagnosticSnapshot, type FeedbackScreen, validateFeedbackDiagnosticSnapshot,
} from './feedback-diagnostics-contract.js';

interface DisplayInfo {
  getSize(): Promise<{ pixelWidth: number; pixelHeight: number }>;
}

type ScreenLimitation = 'timeout' | 'unsupported' | 'unavailable';
export interface DisplayReading { screen: FeedbackScreen; include: boolean; limitation?: ScreenLimitation }
interface GatewaySupport { screen: 'supported' | ScreenLimitation; aiGeneration: boolean }
type ReadingMode = 'initial' | 'manual';

// Bound the local snapshot independently of the optional capability GET.
export const SNAPSHOT_BUDGET_MS = 500;
const STANDARD_LOOKUP_MS = 500;
const EXTENDED_LOOKUP_MS = 2000;
const ANDROID_MANUAL_LOOKUP_MS = 15_000;

// Only the feedback page makes this anonymous check. A legacy server rejects
// any extra fields. Resolve the format before preview and never retry a POST.
async function gatewaySupport(mode: ReadingMode, cancel?: AbortSignal): Promise<GatewaySupport> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stop: (() => void) | undefined;
  try {
    // The slower deadline is opt-in. A cold visit must not wait for a
    // congested Android WebView, and a refresh must never resend feedback.
    const android = Capacitor.getPlatform() === 'android';
    const budget = android && mode === 'manual' ? ANDROID_MANUAL_LOOKUP_MS
      : android || mode === 'manual' ? EXTENDED_LOOKUP_MS : STANDARD_LOOKUP_MS;
    const controller = new AbortController();
    const deadline = new Promise<GatewaySupport>(resolve => {
      stop = () => {
        resolve({ screen: 'unavailable', aiGeneration: false });
        controller.abort();
      };
      cancel?.addEventListener('abort', stop, { once: true });
      timer = setTimeout(() => {
        resolve({ screen: 'timeout', aiGeneration: false });
        controller.abort();
      }, budget);
    });
    if (cancel?.aborted) { stop?.(); return await deadline; }
    return await Promise.race([fetchSupport(controller.signal), deadline]);
  } catch { return { screen: 'unavailable', aiGeneration: false }; }
  finally {
    clearTimeout(timer);
    if (stop) cancel?.removeEventListener('abort', stop);
  }
}

async function fetchSupport(signal: AbortSignal): Promise<GatewaySupport> {
  const response = await fetch(API.FEEDBACK.DIAGNOSTICS_CAPABILITIES, {
    credentials: 'omit', cache: 'no-store', redirect: 'error', signal,
  });
  if (response.status !== 200 || !response.headers.get('content-type')?.startsWith('application/json')) {
    return { screen: 'unavailable', aiGeneration: false };
  }
  const result = await response.json();
  const data = result?.status === 200 ? result.data : undefined;
  return {
    screen: typeof data?.screen !== 'boolean' ? 'unavailable' : data.screen ? 'supported' : 'unsupported',
    aiGeneration: data?.aiGeneration === true,
  };
}

let displayPlugin: DisplayInfo | undefined;
async function displayMode() {
  try {
    if (Capacitor.getPlatform() !== 'android' || !Capacitor.isPluginAvailable('BlinkerDisplayInfo')) return;
    displayPlugin ??= registerPlugin<DisplayInfo>('BlinkerDisplayInfo');
    const size = await displayPlugin.getSize();
    if ([size.pixelWidth, size.pixelHeight].every(n => Number.isInteger(n) && n > 0 && n <= 32768)) {
      return { pixelWidth: size.pixelWidth, pixelHeight: size.pixelHeight };
    }
  } catch { /* Web, older APK or inactive window. Do not infer pixels from rounded CSS dimensions. */ }
  return;
}

function safeArea() {
  const probe = document.createElement('div');
  probe.style.cssText = 'position:fixed;visibility:hidden;pointer-events:none;width:0;height:0;' +
    'padding:var(--ion-safe-area-top,0px) var(--ion-safe-area-right,0px) ' +
    'var(--ion-safe-area-bottom,0px) var(--ion-safe-area-left,0px)';
  try {
    document.body.appendChild(probe);
    const css = getComputedStyle(probe);
    const inset = (v: string) => Math.min(4096, Math.max(0, Math.round(parseFloat(v) || 0)));
    return { insetTop: inset(css.paddingTop), insetRight: inset(css.paddingRight),
      insetBottom: inset(css.paddingBottom), insetLeft: inset(css.paddingLeft) };
  } finally { probe.remove(); }
}

async function localScreen(): Promise<FeedbackScreen | undefined> {
  let nativeTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    const { width, height } = window.screen;
    if (![width, height].every(n => Number.isInteger(n) && n > 0 && n <= 16384)) return;
    const insets = safeArea();
    const nativeDeadline = new Promise<undefined>(resolve => {
      nativeTimer = setTimeout(() => resolve(undefined), 320);
    });
    const size = await Promise.race([displayMode(), nativeDeadline]);
    return { width, height, pixelWidth: size?.pixelWidth ?? null, pixelHeight: size?.pixelHeight ?? null, ...insets };
  } catch { return; }
  finally { clearTimeout(nativeTimer); }
}

function stillCurrent(screen: FeedbackScreen | undefined): screen is FeedbackScreen {
  try {
    return !!screen && screen.width === window.screen.width && screen.height === window.screen.height;
  } catch { return false; }
}

export async function readFeedbackSupport(mode: ReadingMode = 'initial',
  onLocal?: (screen: FeedbackScreen) => void, cancel?: AbortSignal): Promise<{ display?: DisplayReading; aiGeneration: boolean }> {
  // Start both reads once. Showing local metrics never grants permission to attach them.
  const pending = gatewaySupport(mode, cancel);
  const screen = await localScreen();
  if (onLocal && stillCurrent(screen) && (mode === 'initial' || Capacitor.getPlatform() === 'android')) onLocal({ ...screen });
  const support = await pending;
  const { aiGeneration } = support;
  // A slow gateway can outlast a rotation even if the native call already finished.
  if (!stillCurrent(screen)) return { aiGeneration };
  return { aiGeneration, display: { screen, include: support.screen === 'supported',
    limitation: support.screen === 'supported' ? undefined : support.screen } };
}

export async function readFeedbackDisplay(mode: ReadingMode = 'initial'): Promise<DisplayReading | undefined> {
  return (await readFeedbackSupport(mode)).display;
}

export function previewWithDisplay(snapshot: FeedbackDiagnosticSnapshot, reading?: DisplayReading,
  aiGeneration = false): FeedbackDiagnosticSnapshot {
  const events = aiGeneration === true ? snapshot.events.slice() : snapshot.events.filter(event => event.kind !== 'ai');
  if (!reading?.include && events.length === snapshot.events.length) return snapshot;
  // Preserve the exact preview and keep the same event priority at the size limit.
  const viewport = reading?.include ? { ...snapshot.viewport, screen: reading.screen } : snapshot.viewport;
  const next = { ...snapshot, viewport, events };
  while (('[App diagnostics v2]\n' + JSON.stringify(next, null, 2)).length > MAX_BYTES && next.events.length) {
    next.events.shift();
    next.truncated = true;
  }
  return validateFeedbackDiagnosticSnapshot(next);
}
