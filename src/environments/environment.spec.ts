import { describe, expect, it } from 'vitest';
import { environment as development } from './environment';
import { environment as production } from './environment.prod';
import { environment as local } from './environment.local';
import { environment as device } from './environment.local-device';
import { environment as priorityTest } from './environment.ble-priority-test';
import { environment as cloudBeta } from './environment.cloud-beta';
import { environment as cloudPhoneQA } from './environment.cloud-phone-qa';
import { cloudBetaCapabilities, localCapabilities } from './deployment';

describe('build-time device communication profiles', () => {
  it('pairs the company phone inbox and push service with idle protection only in phone QA', () => {
    expect(cloudPhoneQA).toEqual({
      ...cloudBeta, labScreenGuard: true, labScreenBadge: false,
      deployment: { ...cloudBeta.deployment, messages: true, notifications: true },
    });
    for (const profile of [development, production, cloudBeta]) {
      expect(profile).not.toHaveProperty('labScreenGuard');
      expect(profile.deployment.notifications).toBe(false);
      expect(profile.deployment.messages).toBe(false);
    }
  });
  it('keeps the deployed cloud boundary separate from the existing local capabilities', () => {
    for (const profile of [development, production]) {
      expect(profile.gatewayBaseUrl).toBe('https://iot.yiyu.pro');
      expect(profile.deployment).toEqual(cloudBetaCapabilities);
      expect(Object.values(profile.deployment).every(value => value === false)).toBe(true);
    }
    for (const profile of [local, device, priorityTest]) {
      expect(profile.deployment).toEqual(localCapabilities);
      expect(Object.values(profile.deployment).every(Boolean)).toBe(true);
    }
  });
  it('opens existing Direct access, automation and Task routes in beta without changing ordinary profiles', () => {
    expect(cloudBeta).toEqual({ ...production, deployment: {
      notifications: false, messages: false, tasks: true, automation: true,
      directAccess: true, directedSharing: false, consoleLinks: false,
    } });
    expect(Object.isFrozen(cloudBetaCapabilities)).toBe(true);
    expect(cloudBeta.gatewayBaseUrl).toBe('https://iot.yiyu.pro');
    expect(cloudBeta.deployment).not.toBe(cloudBetaCapabilities);
    for (const profile of [development, production]) {
      expect(profile.deployment).toBe(cloudBetaCapabilities);
      expect(Object.values(profile.deployment).every(value => value === false)).toBe(true);
    }
  });
  it('keeps browser local and Android hardware authorities explicit and separate', () => {
    expect(local.gatewayBaseUrl).toBe('http://127.0.0.1:17000');
    expect(device).toEqual({ ...local, gatewayBaseUrl: 'https://127.0.0.1:17000' });
    expect(device.production).toBe(false);
  });

  it('never promotes local endpoints or preview LAN into production', () => {
    expect(production.production).toBe(true);
    for (const profile of [development, production]) {
      const authority = new URL(profile.gatewayBaseUrl);
      expect(authority.protocol).toBe('https:');
      expect(['localhost', '127.0.0.1', '[::1]']).not.toContain(authority.hostname);
    }
    for (const profile of [development, production, local, device]) {
      expect(profile.deviceV2LanEnabled).toBe(false);
      expect(profile.deviceV2BleBootstrapPriorityEnabled).toBe(false);
    }
  });

  it('confines the opt-in priority hint to the explicit USB experiment', () => {
    expect(priorityTest).toEqual({ ...device, deviceV2BleBootstrapPriorityEnabled: true });
    expect(priorityTest.production).toBe(false);
    expect(priorityTest.deviceV2LanEnabled).toBe(false);
  });
});
