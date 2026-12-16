import { describe, expect, it } from 'vitest';
import { androidLabEnabled } from './android-lab';
import { API, isGatewayUrl } from './api.config';

const android = { isNativePlatform: () => true, getPlatform: () => 'android' } as any;
const build = {
  production: true, labOtaEnabled: true, gatewayBaseUrl: 'http://192.168.0.195:17000',
  labRegistrationDirectory: true, labOppoBleAttemptDiagnostics: true,
};

describe('Android lab profile restrictions', () => {
  it('requires explicit independent native build flags and the exact lab origin', () => {
    for (const key of ['labRegistrationDirectory', 'labOppoBleAttemptDiagnostics'] as const) {
      expect(androidLabEnabled(key, build, android)).toBe(true);
      expect(androidLabEnabled(key, { ...build, [key]: undefined }, android)).toBe(false);
      expect(androidLabEnabled(key, { ...build, [key]: 'true' }, android)).toBe(false);
      expect(androidLabEnabled(key, Object.create(build), android)).toBe(false);
      expect(androidLabEnabled(key, { ...build, gatewayBaseUrl: 'https://iot.yiyu.pro' }, android)).toBe(false);
      expect(androidLabEnabled(key, { ...build, production: false }, android)).toBe(false);
      expect(androidLabEnabled(key, { ...build, labOtaEnabled: false }, android)).toBe(false);
      expect(androidLabEnabled(key, build, { ...android, isNativePlatform: () => false })).toBe(false);
      expect(androidLabEnabled(key, build, { ...android, getPlatform: () => 'ios' })).toBe(false);
    }
  });

  it('can enable directory reads without turning on the OPPO-only diagnostics', () => {
    const { labOppoBleAttemptDiagnostics, ...honor } = build;
    expect(androidLabEnabled('labRegistrationDirectory', honor, android)).toBe(true);
    expect(androidLabEnabled('labOppoBleAttemptDiagnostics', honor, android)).toBe(false);
    expect(androidLabEnabled('labRegistrationDirectory', { ...honor, labRegistrationDirectory: false,
      labOppoBleAttemptDiagnostics }, android)).toBe(false);
  });

  it('does not authorize the opt-in endpoint in the ordinary build', () => {
    expect(isGatewayUrl(API.DEVICE_V2.REGISTRATION_BINDING('ble_AgICAgICAgICAgICAgICAg'))).toBe(false);
  });
});
