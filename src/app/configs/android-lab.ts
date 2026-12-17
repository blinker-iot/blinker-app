import { Capacitor } from '@capacitor/core';
import { environment } from '../../environments/environment';

type Option = 'labRegistrationDirectory' | 'labOppoBleAttemptDiagnostics';

/** Two independent build-time options. No query, persisted or development overrides. */
export function androidLabEnabled(key: Option, build: object = environment, platform = Capacitor): boolean {
  try {
    const get = (field: string) => Object.getOwnPropertyDescriptor(build, field)?.value;
    return get(key) === true && get('labOtaEnabled') === true && get('production') === true
      && get('gatewayBaseUrl') === 'http://192.168.0.195:17000'
      && platform.isNativePlatform() && platform.getPlatform() === 'android';
  } catch { return false; }
}

/** Only the authenticated, keyless directory read is available outside Android QA.
 * Do not extend this exception to diagnostics or a custom beta authority. */
export function registrationDirectoryEnabled(build: object = environment, platform = Capacitor): boolean {
  const company = Object.getOwnPropertyDescriptor(build, 'gatewayBaseUrl')?.value === 'https://iot.yiyu.pro'
    && Object.getOwnPropertyDescriptor(build, 'production')?.value === true;
  return company || androidLabEnabled('labRegistrationDirectory', build, platform);
}
