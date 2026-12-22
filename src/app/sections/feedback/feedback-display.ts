import { Capacitor, registerPlugin } from '@capacitor/core';
import { API } from 'src/app/configs/api.config';
import {
  MAX_BYTES, type FeedbackDiagnosticSnapshot, type FeedbackScreen, validateFeedbackDiagnosticSnapshot,
} from './feedback-diagnostics-contract.js';

interface DisplayInfo {
  getSize(): Promise<{ pixelWidth: number; pixelHeight: number }>;
}

export interface DisplayReading { screen: FeedbackScreen; include: boolean }

// Only the feedback page makes this anonymous check. A legacy server rejects
// any extra fields. Resolve the format before preview and never retry a POST.
async function supportsScreen(signal: AbortSignal): Promise<boolean> {
  try {
    const response = await fetch(API.FEEDBACK.DIAGNOSTICS_CAPABILITIES, {
      credentials: 'omit', cache: 'no-store', redirect: 'error', signal,
    });
    if (response.status !== 200 || !response.headers.get('content-type')?.startsWith('application/json')) return false;
    const result = await response.json();
    return result?.status === 200 && result.data?.screen === true;
  } catch { return false; }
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

export async function readFeedbackDisplay(mode: 'initial' | 'manual' = 'initial'): Promise<DisplayReading | undefined> {
  try {
    const { width, height } = window.screen;
    if (![width, height].every(n => Number.isInteger(n) && n > 0 && n <= 16384)) return;
    const insets = safeArea();
    const controller = new AbortController();
    // Keep the first render fast. A deliberate refresh can wait longer for
    // the anonymous gateway check, independently of the native display call.
    let nativeTimer: ReturnType<typeof setTimeout> | undefined;
    let gatewayTimer: ReturnType<typeof setTimeout> | undefined;
    const nativeDeadline = new Promise<undefined>(resolve => {
      nativeTimer = setTimeout(() => resolve(undefined), 320);
    });
    const gatewayDeadline = new Promise<undefined>(resolve => {
      gatewayTimer = setTimeout(() => { controller.abort(); resolve(undefined); }, mode === 'manual' ? 2000 : 320);
    });
    const [size, include] = await Promise.all([
      Promise.race([displayMode(), nativeDeadline]).finally(() => clearTimeout(nativeTimer)),
      Promise.race([supportsScreen(controller.signal), gatewayDeadline]).finally(() => clearTimeout(gatewayTimer)),
    ]);
    if (width !== window.screen.width || height !== window.screen.height) return;
    return { screen: { width, height, pixelWidth: size?.pixelWidth ?? null, pixelHeight: size?.pixelHeight ?? null,
      ...insets }, include: include === true };
  } catch { return; }
}

export function previewWithDisplay(snapshot: FeedbackDiagnosticSnapshot, reading?: DisplayReading): FeedbackDiagnosticSnapshot {
  if (!reading?.include) return snapshot;
  // Preserve the exact preview and keep the same event priority at the size limit.
  const next = { ...snapshot, viewport: { ...snapshot.viewport, screen: reading.screen }, events: snapshot.events.slice() };
  while (('[App diagnostics v2]\n' + JSON.stringify(next, null, 2)).length > MAX_BYTES && next.events.length) {
    next.events.shift();
    next.truncated = true;
  }
  return validateFeedbackDiagnosticSnapshot(next);
}
