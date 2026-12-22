// @vitest-environment jsdom
import '@angular/compiler';
import { Injector } from '@angular/core';
import { cloudPhoneTimerProfile } from '../../../../environments/cloud-phone-timer';
import { ADMITTED_ADMIN_BLE_TYPED_TASKS, admittedTypedBleTasksFactory } from '../../services/device-v2-ble.service';
import { environmentTaskCarrierProfile, snapshotNonceBudget, TASK_BLE_CARRIER_PROFILE } from './task-carrier-context';
import { TypedBleTaskApi } from './typed-ble-task-api';

const account = { authority: 'https://timer.example.test', accountId: 'synthetic-owner', sessionEpoch: 1 };
const deviceId = 'device_11111111-2222-4333-8444-555555555555';
const otherId = 'device_11111111-2222-4333-8444-666666666666';
const row = { authority: account.authority, accountId: account.accountId, deviceId, authorityOperation: 1,
  snapshotBudget: { maxTargets: 4, maxRecords: 4 } };
const profile = (binding: object) => ({ contract: 'admin-ble-tasks/3', sealed: true, bindings: [binding] });
const company = (binding: object) => ({
  cloudPhoneBleTaskCarrier: cloudPhoneTimerProfile(JSON.stringify(profile(binding)), account.authority),
});

function resolve(source: object) {
  const injector = Injector.create({ providers: [
    { provide: TASK_BLE_CARRIER_PROFILE, useFactory: () => environmentTaskCarrierProfile(source) },
    { provide: ADMITTED_ADMIN_BLE_TYPED_TASKS, useFactory: admittedTypedBleTasksFactory },
  ] });
  return { enabled: injector.get(ADMITTED_ADMIN_BLE_TYPED_TASKS), carrier: injector.get(TASK_BLE_CARRIER_PROFILE) };
}

describe('company QA timer admission', () => {
  it('enables only the selected original card and retains BLE when its link is missing', () => {
    const { enabled, carrier } = resolve(company(row));
    expect(enabled).toBe(true);
    expect(snapshotNonceBudget(carrier.bindings[0])).toBe(11);
    const api = new TypedBleTaskApi({} as never, {} as never, {
      captureAdminTaskPrivateContext: () => undefined,
    } as never, carrier, () => account);
    expect(api.selectCarrier(deviceId, account)).toBe('ble-typed-v3');
    expect(api.selectCarrier(otherId, account)).toBe('cloud-v1');
    expect(api.selectCarrier(deviceId, { ...account, accountId: 'another' })).toBe('cloud-v1');
    expect(api.selectCarrier(deviceId, { ...account, authority: 'https://other.example.test' })).toBe('cloud-v1');
    const choice = api.captureCarrier(deviceId, account);
    expect(choice.carrier).toBe('ble-typed-v3');
    expect(choice.assertCurrent).toThrow('TASK_BLE_CONNECTION_REQUIRED');
  });

  it('confines the paired carrier to its exact account and secondary card, with no Init or Rebind', () => {
    const paired = { ...row, deviceId: 'ble_AgICAgICAgICAgICAgICAg', authorityOperation: 'existing' };
    expect(() => resolve({ typedBleTaskCarrier: profile(paired) })).toThrow('CLOUD_PHONE_TIMER_PROFILE_INVALID');
    const { enabled, carrier } = resolve(company(paired));
    expect(enabled).toBe(true);
    const api = new TypedBleTaskApi({} as never, {} as never, {
      captureAdminTaskPrivateContext: () => undefined,
    } as never, carrier, () => account);
    expect(api.selectCarrier(paired.deviceId, account)).toBe('ble-typed-v3');
    expect(api.selectCarrier(deviceId, account)).toBe('cloud-v1');
    expect(api.selectCarrier(paired.deviceId, { ...account, accountId: 'other' })).toBe('cloud-v1');
    expect(api.captureCarrier(paired.deviceId, account).authorityOperation).toBe('existing');
    expect(() => api.captureCarrier(paired.deviceId, account).assertCurrent()).toThrow('TASK_BLE_CONNECTION_REQUIRED');
    for (const invalid of [{ ...paired, authorityOperation: 1 }, { ...paired, authorityOperation: 2 },
      { ...paired, deviceId }, { ...paired, deviceId: 'ble_AgICAgICAgICAgICAgICAx' }]) {
      expect(() => resolve({ cloudPhoneBleTaskCarrier: profile(invalid) })).toThrow('CLOUD_PHONE_TIMER_PROFILE_INVALID');
    }
  });

  it('keeps the paired ATT20 selector scoped to a single existing four-record peer', () => {
    const paired = { ...row, deviceId: 'ble_AgICAgICAgICAgICAgICAg', authorityOperation: 'existing',
      att20Pacing: 'esp32-nimble-paired-ack' };
    const { enabled, carrier } = resolve(company(paired));
    expect(enabled).toBe(true);
    expect(carrier.bindings).toEqual([paired]);
    expect(snapshotNonceBudget(carrier.bindings[0])).toBe(11);
    expect(() => resolve({ typedBleTaskCarrier: profile(paired) })).toThrow('CLOUD_PHONE_TIMER_PROFILE_INVALID');
    for (const invalid of [{ ...row, att20Pacing: paired.att20Pacing },
      { ...paired, authorityOperation: 1 }, { ...paired, authorityOperation: 2 },
      { ...paired, att20Pacing: 'esp32-nimble-ack' }, { ...paired, att20Pacing: true },
      { ...paired, snapshotBudget: { maxTargets: 1, maxRecords: 5 } }]) {
      expect(() => resolve({ cloudPhoneBleTaskCarrier: profile(invalid) })).toThrow('CLOUD_PHONE_TIMER_PROFILE_INVALID');
    }
    const unsafe = { ...paired, get att20Pacing(): string { throw Error('getter must not run'); } };
    expect(() => resolve({ cloudPhoneBleTaskCarrier: profile(unsafe) })).toThrow('CLOUD_PHONE_TIMER_PROFILE_INVALID');
  });

  it('preserves an explicit rebind class and optional warm proof', () => {
    const { enabled, carrier } = resolve(company({ ...row, authorityOperation: 2, offlineAnchor: 'warm' }));
    expect(enabled).toBe(true);
    expect(carrier.bindings[0]).toMatchObject({ authorityOperation: 2, offlineAnchor: 'warm' });
    expect(snapshotNonceBudget(carrier.bindings[0])).toBe(12);
  });

  it('keeps ordinary builds off and local profiles separate', () => {
    expect(resolve({}).enabled).toBe(false);
    const local = { typedBleTaskCarrier: profile({ ...row, authority: 'http://127.0.0.1:17000',
      deviceId: 'ble_AgICAgICAgICAgICAgICAg', att20Pacing: 'esp32-nimble-ack' }) };
    expect(resolve(local).enabled).toBe(true);
    expect(() => resolve({ ...local, ...company(row) })).toThrow('CLOUD_PHONE_TIMER_PROFILE_INVALID');
    expect(() => resolve({ cloudPhoneBleTaskCarrier: {} })).toThrow('CLOUD_PHONE_TIMER_PROFILE_INVALID');
    expect(() => resolve({ get cloudPhoneBleTaskCarrier() { throw Error('getter must not run'); } }))
      .toThrow('CLOUD_PHONE_TIMER_PROFILE_INVALID');
  });
});
