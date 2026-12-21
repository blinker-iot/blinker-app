import type { DeviceV2ShareInvitation } from '../../model/response.model';

// A local deadline can hide stale actions. Only the server confirms acceptance.
export function invitationPastDeadline(item: DeviceV2ShareInvitation, now = Date.now()): boolean {
  return Number.isSafeInteger(item.expiresAt) && item.expiresAt <= now;
}

export function nextInvitationExpiryDelay(items: readonly DeviceV2ShareInvitation[], now = Date.now()): number | undefined {
  let next = Infinity;
  for (const item of items) {
    if (item.state === 'pending' && Number.isSafeInteger(item.expiresAt) && item.expiresAt > now) {
      next = Math.min(next, item.expiresAt);
    }
  }
  // Longer delays overflow the WebView's signed 32-bit timer.
  return Number.isFinite(next) ? Math.min(0x7fffffff, next - now) : undefined;
}
