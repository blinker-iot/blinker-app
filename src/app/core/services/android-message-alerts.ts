import { Capacitor, registerPlugin } from '@capacitor/core';
import { firstValueFrom, from, timeout } from 'rxjs';

const alerts = registerPlugin<{status(): Promise<{blocked: boolean}>}>('BlinkerMessageAlerts');

// Older APKs do not expose channel state. Keep the permission reported by
// the original subscription in that case, without blocking inbox updates.
export const androidMessageAlerts = {
  async blocked(): Promise<boolean> {
    try {
      if (Capacitor.getPlatform() !== 'android' || !Capacitor.isPluginAvailable('BlinkerMessageAlerts')) return false;
      const status = await firstValueFrom(from(alerts.status()).pipe(timeout(2500)));
      return status?.blocked === true;
    } catch {
      return false;
    }
  },
};
