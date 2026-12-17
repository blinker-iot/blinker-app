import { describe, expect, it } from 'vitest';
import { androidLabEnabled, registrationDirectoryEnabled } from './android-lab';
import { environment } from '../../environments/environment';
import { environment as production } from '../../environments/environment.prod';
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

  it('opens only the authenticated directory for the exact company build, independently of QA', () => {
    expect(registrationDirectoryEnabled(production)).toBe(true);
    expect(androidLabEnabled('labOppoBleAttemptDiagnostics', production, android)).toBe(false);
    expect(registrationDirectoryEnabled({ ...production, production: false })).toBe(false);
    expect(registrationDirectoryEnabled(Object.create(production))).toBe(false);
    for (const gatewayBaseUrl of ['http://iot.yiyu.pro', 'https://iot.yiyu.pro:444',
        'https://iot.yiyu.pro.invalid', 'https://iot.yiyu.pro@invalid.test', 'https://iot.yiyu.pro/api',
        'https://custom.invalid', 'http://192.168.0.195:17000']) {
      expect(registrationDirectoryEnabled({ ...production, gatewayBaseUrl }, android)).toBe(false);
    }
    expect(registrationDirectoryEnabled(build, android)).toBe(true);
    expect(registrationDirectoryEnabled(build, { ...android, isNativePlatform: () => false })).toBe(false);
  });

  it('allows no alternate host, malformed identity or query in the directory URL', () => {
    const url = API.DEVICE_V2.REGISTRATION_BINDING('ble_AgICAgICAgICAgICAgICAg');
    expect(isGatewayUrl(url)).toBe(registrationDirectoryEnabled(environment));
    expect(isGatewayUrl(url + '?tenantId=foreign')).toBe(false);
    expect(isGatewayUrl(url + '#foreign')).toBe(false);
    expect(isGatewayUrl(url.replace(API.BASE_URL, 'https://custom.invalid'))).toBe(false);
    expect(isGatewayUrl(API.DEVICE_V2.REGISTRATION_BINDING('invalid/id'))).toBe(false);
  });
});
