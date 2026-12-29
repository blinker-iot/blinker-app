import { HttpClient, HttpContext } from '@angular/common/http';
import { Ntfy } from 'capacitor-ntfy';
import { firstValueFrom, from, timeout } from 'rxjs';
import { API } from '../../configs/api.config';
import { getServiceRegion } from '../../configs/service-region.config';
import { GATEWAY_NO_AUTH_REPLAY } from '../injectable/server.interceptor';
import { validPreviewInstallation } from './android-alarm-preview';

interface Source {
  baseUrl: string;
  topic: string;
  token: string;
  installationId: string;
  serverInstallationId: string;
}

interface GrantBridge {
  clearAlarmPreviewGrant(): Promise<{ cleared: boolean }>;
  prepareAlarmPreviewGrant(input: {
    baseUrl: string; topic: string; credentialSha256: string;
  }): Promise<{ bindingId: string | null }>;
  setAlarmPreviewGrant(input: {
    bindingId: string; gatewayOrigin: string; serverInstallationId: string; installationId: string;
    topic: string; credentialSha256: string; grant: string; expiresAt: number;
  }): Promise<{ installed: boolean }>;
}

const bridge = Ntfy as unknown as Partial<GrantBridge>;
const gatewayOrigin = 'https://iot.yiyu.pro';
const previewRegion = 'China';
const validString = (value: unknown, pattern: RegExp): value is string =>
  typeof value === 'string' && pattern.test(value);

// Invalidate the native generation immediately, independently of pending HTTP.
// The normal stop path remains in charge of retiring the subscription.
export function clearAlarmPreviewGrant(): void {
  try {
    void bridge.clearAlarmPreviewGrant?.().catch(() => undefined);
  } catch { /* Older plugins do not implement the method. */ }
}

// Optional Android capability. Absence, refusal or timeout leaves the existing
// foreground path intact. Neither credential is sent to the other service.
export async function bindAlarmPreviewGrant(http: HttpClient, source: Source, current: () => boolean): Promise<boolean> {
  try {
    // current() also checks the installation's saved scope and account.
    const eligible = () => API.BASE_URL === gatewayOrigin && getServiceRegion() === previewRegion && current();
    if (!eligible() || !bridge.clearAlarmPreviewGrant
      || !bridge.prepareAlarmPreviewGrant || !bridge.setAlarmPreviewGrant
      || !validPreviewInstallation(source.installationId, source.serverInstallationId)
      || !/^blinker_[0-9a-f]{32}$/.test(source.topic) || !globalThis.crypto?.subtle) return false;
    const { baseUrl, topic, installationId, serverInstallationId } = source;
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(source.token));
    const credentialSha256 = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
    if (!eligible()) return false;
    // A Capacitor proxy can expose a method name even on older installations.
    // Require a live, matching native generation before asking for a grant.
    const binding = await firstValueFrom(from(bridge.prepareAlarmPreviewGrant({
      baseUrl, topic, credentialSha256,
    })).pipe(timeout(2000)));
    if (!eligible() || !validString(binding?.bindingId, /^[a-f0-9]{32}$/)) return false;
    const bindingId = binding.bindingId;
    const response = await firstValueFrom(http.post<{
      status: number; data: { grant: string; expiresAt: number };
    }>(API.NOTIFICATION_INSTALLATIONS.DETAIL(serverInstallationId) + '/alarm-preview-grant',
      { installationId, topic, credentialSha256 },
      { observe: 'response', headers: { 'x-region': previewRegion },
        context: new HttpContext().set(GATEWAY_NO_AUTH_REPLAY, true) },
    ).pipe(timeout(5000)));
    const data = response.body?.data;
    if (!eligible() || response.status !== 200 || response.body?.status !== 200
      || !response.headers.get('Cache-Control')?.split(',').some(value => value.trim().toLowerCase() === 'no-store')
      || !data || !validString(data.grant, /^[A-Za-z0-9_-]{1,4096}$/)
      || !Number.isSafeInteger(data.expiresAt) || data.expiresAt <= Date.now()) return false;
    const result = await firstValueFrom(from(bridge.setAlarmPreviewGrant({
      bindingId, gatewayOrigin, serverInstallationId, installationId, topic, credentialSha256,
      grant: data.grant, expiresAt: data.expiresAt,
    })).pipe(timeout(2000)));
    return eligible() && result?.installed === true;
  } catch {
    return false;
  }
}
