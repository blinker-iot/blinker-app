import { describe, expect, it } from 'vitest';
import { oppoLabEnabled } from './oppo-lab';
import { API, isGatewayUrl } from './api.config';

const android = { isNativePlatform: () => true, getPlatform: () => 'android' } as any;
const build = {
  production: true, labOtaEnabled: true, gatewayBaseUrl: 'http://192.168.0.195:17000',
  labOppoRegistrationDirectory: true, labOppoBleAttemptDiagnostics: true,
};

describe('OPPO lab profile', () => {
  it('requires explicit independent native build flags and the exact lab origin', () => {
    for (const key of ['labOppoRegistrationDirectory', 'labOppoBleAttemptDiagnostics'] as const) {
      expect(oppoLabEnabled(key, build, android)).toBe(true);
      expect(oppoLabEnabled(key, { ...build, [key]: undefined }, android)).toBe(false);
      expect(oppoLabEnabled(key, { ...build, [key]: 'true' }, android)).toBe(false);
      expect(oppoLabEnabled(key, Object.create(build), android)).toBe(false);
      expect(oppoLabEnabled(key, { ...build, gatewayBaseUrl: 'https://iot.yiyu.pro' }, android)).toBe(false);
      expect(oppoLabEnabled(key, { ...build, production: false }, android)).toBe(false);
      expect(oppoLabEnabled(key, { ...build, labOtaEnabled: false }, android)).toBe(false);
      expect(oppoLabEnabled(key, build, { ...android, isNativePlatform: () => false })).toBe(false);
      expect(oppoLabEnabled(key, build, { ...android, getPlatform: () => 'ios' })).toBe(false);
    }
  });

  it('does not authorize the opt-in endpoint in the ordinary build', () => {
    expect(isGatewayUrl(API.DEVICE_V2.REGISTRATION_BINDING('ble_AgICAgICAgICAgICAgICAg'))).toBe(false);
  });
});
