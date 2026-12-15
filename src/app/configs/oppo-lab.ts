import { Capacitor } from '@capacitor/core';
import { environment } from '../../environments/environment';

type Option = 'labOppoRegistrationDirectory' | 'labOppoBleAttemptDiagnostics';

/** Two independent build-time options. No query, persisted or development overrides. */
export function oppoLabEnabled(key: Option, build: object = environment, platform = Capacitor): boolean {
  try {
    const get = (field: string) => Object.getOwnPropertyDescriptor(build, field)?.value;
    return get(key) === true && get('labOtaEnabled') === true && get('production') === true
      && get('gatewayBaseUrl') === 'http://192.168.0.195:17000'
      && platform.isNativePlatform() && platform.getPlatform() === 'android';
  } catch { return false; }
}
