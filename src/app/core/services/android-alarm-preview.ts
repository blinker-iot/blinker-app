import { HttpClient, HttpContext } from '@angular/common/http';
import type { PluginListenerHandle } from '@capacitor/core';
import { Ntfy } from 'capacitor-ntfy';
import { firstValueFrom, from, timeout } from 'rxjs';
import { API } from '../../configs/api.config';
import { GATEWAY_NO_AUTH_REPLAY } from '../injectable/server.interceptor';

interface Card {
  ticket: string;
  topic: string;
  messageId: string;
  providerMessageId: string;
}

interface Source {
  baseUrl: string;
  topic: string;
  serverInstallationId: string;
  installationId: string;
}

// Optional native capability. Older APKs keep displaying generic summaries.
interface PreviewBridge {
  addListener(name: 'alarmPreviewRequested' | 'alarmPreviewOffered', handler: (value: unknown) => void): Promise<PluginListenerHandle>;
  claimAlarmPreview(options: Card & { baseUrl: string }): Promise<{ claimed: boolean; remainingMs: number }>;
  applyAlarmPreview(options: Card & { baseUrl: string; text: string }): Promise<{ updated: boolean }>;
}

const bridge = Ntfy as unknown as Partial<PreviewBridge>;
// Count verification time against the original budget; native enforces its own 8 s limit.
export const ALARM_PREVIEW_BUDGET_MS = 7500;
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const valid = (value: unknown, pattern: RegExp): value is string =>
  typeof value === 'string' && pattern.test(value);
const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

export async function listenForAlarmPreviews(
  handler: (value: unknown, claimRequired: boolean) => void,
): Promise<PluginListenerHandle | undefined> {
  if (!bridge.applyAlarmPreview || !bridge.addListener) return;
  // Register the claim path first. Never hold the old shell's listener behind
  // an optional registration or leave a late handle alive after teardown.
  let closed = false;
  const handles: PluginListenerHandle[] = [];
  async function listen(event: 'alarmPreviewOffered' | 'alarmPreviewRequested') {
    try {
      const handle = await bridge.addListener!(event, value => {
        if (!closed) handler(value, event === 'alarmPreviewOffered');
      });
      if (closed) await handle.remove();
      else handles.push(handle);
    } catch { /* One unsupported event must not prevent the other. */ }
  }
  if (bridge.claimAlarmPreview) void listen('alarmPreviewOffered');
  void listen('alarmPreviewRequested');
  return { remove: async () => {
    closed = true;
    await Promise.allSettled(handles.splice(0).map(async handle => handle.remove()));
  } };
}

// Validate and copy before reserving a ticket. A malformed event must not
// suppress the real card callback in the same turn.
export function previewCard(candidate: unknown, expectedTopic: string): Card | null {
  if (!object(candidate) || Object.keys(candidate).length !== 4) return null;
  const { ticket, topic, messageId, providerMessageId } = candidate;
  if (!valid(ticket, /^[0-9a-f]{32}$/) || topic !== expectedTopic
    || !valid(topic, /^blinker_[0-9a-f]{32}$/) || !valid(messageId, uuid)
    || !valid(providerMessageId, /^[A-Za-z0-9_-]{1,64}$/)) return null;
  return { ticket, topic, messageId, providerMessageId };
}

export function validPreviewInstallation(clientId: string, serverId?: string): boolean {
  return valid(clientId, /^[A-Za-z0-9_-]{1,128}$/) && valid(serverId, uuid);
}

// The provider never sees inbox text. This read has no MessageService detail
// owner, no persistence and no read receipt, even while a detail GET is pending.
export async function previewAndroidAlarm(
  http: HttpClient, source: Source, candidate: Card, current: () => boolean, deadline: number, claimRequired: boolean,
): Promise<void> {
  try {
    if (!current() || !bridge.applyAlarmPreview
      || !validPreviewInstallation(source.installationId, source.serverInstallationId)) return;
    const { ticket, messageId, providerMessageId } = candidate;
    const { serverInstallationId, installationId, topic, baseUrl } = source;
    const live = () => current() && performance.now() < deadline;
    const remaining = (limit: number) => Math.max(1, Math.min(limit, deadline - performance.now()));
    if (claimRequired) {
      if (!live() || !bridge.claimAlarmPreview) return;
      // Charge the full round trip. Native sampled the remaining time after
      // this instant, so a queued response cannot restart the per-card clock.
      const started = performance.now();
      const result = await firstValueFrom(from(bridge.claimAlarmPreview({
        baseUrl, topic, ticket, messageId, providerMessageId,
      })).pipe(timeout(remaining(ALARM_PREVIEW_BUDGET_MS))));
      if (result?.claimed !== true || !Number.isSafeInteger(result.remainingMs)
        || result.remainingMs < 1 || result.remainingMs > 8000) return;
      deadline = Math.min(deadline, started + result.remainingMs);
    }
    for (let attempt = 0; attempt < 2 && live(); attempt++) {
      const reply = await firstValueFrom(http.post<{ status: number; data: { preview: unknown } }>(
        API.NOTIFICATION_INSTALLATIONS.DETAIL(serverInstallationId) + '/alarm-preview',
        { installationId, topic, messageId, providerMessageId },
        { observe: 'response', context: new HttpContext().set(GATEWAY_NO_AUTH_REPLAY, true) },
      ).pipe(timeout(remaining(3000))));
      if (!live() || reply.status !== 200 || reply.body?.status !== 200
        || !reply.headers.get('Cache-Control')?.split(',').some(token => token.trim().toLowerCase() === 'no-store')) return;
      const preview = reply.body.data?.preview;
      // A live card may precede commit of the provider receipt. Retry only
      // an explicit empty result once, never a bridge call or a transport error.
      if (preview === null && attempt === 0) {
        if (deadline - performance.now() <= 500) return;
        await new Promise<void>(resolve => setTimeout(resolve, 500));
        continue;
      }
      if (!object(preview) || Object.keys(preview).length !== 3) return;
      const { messageId: target, providerMessageId: receipt, text } = preview;
      if (target !== messageId || receipt !== providerMessageId || typeof text !== 'string'
        || !text.trim() || text.length > 480 || Array.from(text).length > 240
        || /[\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/.test(text)) return;
      if (!live()) return;
      await firstValueFrom(from(bridge.applyAlarmPreview({
        baseUrl, topic, ticket, messageId, providerMessageId, text,
      })).pipe(timeout(remaining(1000))));
      return;
    }
  } catch {
    // Unknown outcome, unavailable native bridge and stale cards keep the
    // original delivery. Never issue another notify or retry a consumed ticket.
  }
}
