import { HttpClient, HttpContext } from '@angular/common/http';
import { Ntfy } from 'capacitor-ntfy';
import { firstValueFrom, from, timeout } from 'rxjs';
import { API } from '../../configs/api.config';
import { GATEWAY_NO_AUTH_REPLAY } from '../injectable/server.interceptor';
import { androidMessageAlerts } from './android-message-alerts';

interface Destination {
  baseUrl: string;
  topic: string;
}

interface Installation extends Destination {
  serverInstallationId: string;
  installationId: string;
}

interface Gap {
  id: string;
  startedAgoMs: number;
  endedAgoMs: number;
}

interface Alarm {
  messageId: string;
  providerMessageId: string;
}

// Native extensions are optional. An older installed APK may load newer web
// assets, and Capacitor can expose a proxy even for an absent native method.
interface AlarmBridge {
  takeAlarmRecoveryWindow(options: Destination): Promise<{ window: Gap | null }>;
  showRecoveredAlarm(options: Destination & Alarm & { windowId: string }): Promise<{ shown: boolean }>;
}

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const bridge = Ntfy as typeof Ntfy & Partial<AlarmBridge>;

function validGap(gap?: Gap | null): gap is Gap {
  return !!gap && typeof gap.id === 'string' && /^[0-9a-f]{32}$/.test(gap.id)
    && Number.isSafeInteger(gap.endedAgoMs) && Number.isSafeInteger(gap.startedAgoMs)
    && gap.endedAgoMs >= 0 && gap.endedAgoMs < gap.startedAgoMs && gap.startedAgoMs <= 900_000;
}

function validAlarm(alarm?: Alarm | null): alarm is Alarm {
  return !!alarm && Object.keys(alarm).length === 2 && typeof alarm.messageId === 'string'
    && uuid.test(alarm.messageId) && typeof alarm.providerMessageId === 'string'
    && /^[A-Za-z0-9_-]{1,64}$/.test(alarm.providerMessageId);
}

/** Only cover an observed transport gap on a verified, existing installation.
 * This never reads message bodies, advances a cursor, changes read state or
 * republishes anything. The gateway and native service each retain veto power. */
export async function recoverAndroidAlarm(
  http: HttpClient,
  installation: Installation,
  current: () => boolean,
  seen: (id: string) => boolean,
): Promise<void> {
  try {
    const { baseUrl, topic, installationId, serverInstallationId } = installation;
    if (!current() || !uuid.test(serverInstallationId) || !/^blinker_[0-9a-f]{32}$/.test(topic)
      || !/^[A-Za-z0-9_-]{1,128}$/.test(installationId)
      || !bridge.takeAlarmRecoveryWindow || !bridge.showRecoveredAlarm) return;
    const destination = { baseUrl, topic };
    const native = await firstValueFrom(from(bridge.takeAlarmRecoveryWindow(destination)).pipe(timeout(2500)));
    const gap = native?.window;
    if (!current() || !validGap(gap)) return;
    const response = await firstValueFrom(http.post<{ status: number; data: { alarm: Alarm | null } }>(
      API.NOTIFICATION_INSTALLATIONS.DETAIL(serverInstallationId) + '/missed-alarm',
      { installationId, topic, startedAgoMs: gap.startedAgoMs, endedAgoMs: gap.endedAgoMs },
      { observe: 'response', context: new HttpContext().set(GATEWAY_NO_AUTH_REPLAY, true) },
    ).pipe(timeout(6000)));
    const alarm = response.body?.data?.alarm;
    if (!current() || response.status !== 200 || response.body?.status !== 200
      || !response.headers.get('Cache-Control')?.split(',').some(part => part.trim().toLowerCase() === 'no-store')
      || !validAlarm(alarm) || seen(alarm.messageId)) return;
    // Query immediately after measuring the gap. Channel state can take a
    // while to resolve, so recheck it and the installation just before display.
    if (await androidMessageAlerts.blocked() || !current() || seen(alarm.messageId)) return;
    await firstValueFrom(from(bridge.showRecoveredAlarm({
      ...destination, windowId: gap.id, messageId: alarm.messageId, providerMessageId: alarm.providerMessageId,
    })).pipe(timeout(2500)));
  } catch {
    // Unsupported bridge, old gateway and offline cases keep inbox-only
    // recovery. Never enroll again or retry a consumed window.
  }
}
