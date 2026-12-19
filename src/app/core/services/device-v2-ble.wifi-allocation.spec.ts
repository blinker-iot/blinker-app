import { Capacitor } from '@capacitor/core';
import { BehaviorSubject, Subject } from 'rxjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { environment } from 'src/environments/environment';
import { localCapabilities } from 'src/environments/deployment';
import { API } from '../../configs/api.config';
import { setServiceRegion } from '../../configs/service-region.config';
import { HttpBleEnrollmentApi } from '../device-v2/ble-direct/api';
import { CapacitorBleControllerCredentialStore } from '../device-v2/ble-direct/credential-store';
import { NoiseNnInitiator } from '../device-v2/ble-direct/crypto';
import { CapacitorBleDirectRecordLink } from '../device-v2/ble-direct/transport';
import { BleApplicationMode, LocalSecureRecordType, encodeLocalSecureRecord } from '../device-v2/ble-direct/wire';
import { WiFiProvAllocation } from '../device-v2/provisioning/wifiprov-allocation';
import { CapacitorWiFiProvAllocationStore } from '../device-v2/provisioning/wifiprov-allocation-store';
import { encodeCanonicalByteString as b, encodeCanonicalMap as map, encodeCanonicalUnsigned as u } from '../protocol/device-v2';
import { DeviceV2BleService } from './device-v2-ble.service';
import { bindAuthSessionScope, captureAuthSessionScope } from './auth-session-scope';

const storage = vi.hoisted(() => {
  const values = new Map<string, string>();
  return { values, getItem: vi.fn(async (key: string) => values.get(key) ?? null),
    setItem: vi.fn(async (key: string, value: string) => { values.set(key, value); }),
    removeItem: vi.fn(async (key: string) => { values.delete(key); }) };
});
vi.mock('@aparajita/capacitor-secure-storage', () => ({ SecureStorage: storage }));

const bytes = (size: number, value: number) => new Uint8Array(size).fill(value);
const instance = bytes(16, 1);
const cloud = { logicalDeviceId: 'device_11111111-1111-4111-8111-111111111111',
  credentialVersion: 1, locator: 'AQEBAQEBAQEBAQEBAQEBAQ' };
const deployment = environment.deployment;

describe('ordinary BLE enrollment after a local WiFiProv allocation', () => {
  let service: DeviceV2BleService;
  let originalRegion: string | null;
  beforeEach(() => {
    environment.deployment = localCapabilities;
    originalRegion = localStorage.getItem('service-region');
    setServiceRegion('China');
    storage.values.clear();
    vi.clearAllMocks();
    vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(true);
  });
  afterEach(() => {
    service?.ngOnDestroy();
    vi.restoreAllMocks();
    if (originalRegion === null) localStorage.removeItem('service-region');
    else localStorage.setItem('service-region', originalRegion);
    environment.deployment = deployment;
  });

  function setup() {
    const account = { auth: { uuid: 'owner' }, sessionEpoch: 1, authDataChanged: new Subject<void>(),
      deviceDataLoader: new BehaviorSubject(false) };
    service = new DeviceV2BleService({} as any, {} as any, account as any,
      { active: new BehaviorSubject(true) } as any);
    const store = new CapacitorWiFiProvAllocationStore(() => ({ accountId: 'owner', authority: API.BASE_URL }));
    const find = vi.spyOn(CapacitorBleControllerCredentialStore.prototype, 'findPending').mockResolvedValue(undefined);
    const issue = vi.spyOn(HttpBleEnrollmentApi.prototype, 'issue').mockRejectedValue(Error('ISSUE_BOUNDARY'));
    const locator = bytes(8, 2);
    const transport = CapacitorBleDirectRecordLink.prototype;
    const link = { connect: vi.spyOn(transport, 'connect').mockResolvedValue(undefined),
      sendRecord: vi.spyOn(transport, 'sendRecord').mockResolvedValue(undefined),
      disconnect: vi.spyOn(transport, 'disconnect').mockResolvedValue(undefined),
      receiveRecord: vi.spyOn(transport, 'receiveRecord')
        .mockResolvedValue(encodeLocalSecureRecord(LocalSecureRecordType.ResponderHandshake, bytes(48, 3))) };
    const noise = { writeInitiator: vi.fn().mockResolvedValue(bytes(32, 1)), clear: vi.fn(),
      readResponder: vi.fn().mockResolvedValue(map([
        [0, u(2)], [1, u(2)], [2, u(1)], [3, b(instance)], [4, b(bytes(16, 4))],
        [5, b(locator)], [6, u(7)], [7, u(1)], [8, u(1)], [9, u(1)],
      ])), transcriptHash: () => bytes(32, 5) };
    vi.spyOn(NoiseNnInitiator, 'create').mockResolvedValue(noise as any);
    const enroll = () => service.enroll({
      device: { deviceId: 'rotating-scan-id' },
      profile: { mode: BleApplicationMode.Provisioning, wireVersion: 1, capabilities: 7, modeLocator: locator },
    }, { displayName: 'Lamp' });
    return { store, account, issue, find, link, enroll };
  }

  it.each(['CREATE', 'REVEAL'])('keeps the original journal after %s loss and stops before BLE cancellation or issue', async phase => {
    const f = setup();
    const allocation = new WiFiProvAllocation(f.store, {
      createDeviceKeyV2: vi.fn(async () => {
        if (phase === 'CREATE') throw Error('CREATE');
        return { status: 201, data: { device: { ...cloud, state: 'active', deviceType: 'diy' } } };
      }), revealDeviceKeyV2: vi.fn().mockRejectedValue(Error('REVEAL')),
    } as any, () => {});
    await expect(allocation.create(instance, 'Different name')).rejects.toThrow(phase);
    const original = [...storage.values];
    await expect(f.enroll()).rejects.toThrow('BLE_DIRECT_WIFI_RECORD_EXISTS');
    expect(f.find).not.toHaveBeenCalled();
    expect(f.issue).not.toHaveBeenCalled();
    expect(f.link.sendRecord).toHaveBeenCalledOnce();
    expect(f.link.disconnect).toHaveBeenCalledOnce();
    expect([...storage.values]).toEqual(original);
  });

  it.each(['instance', 'account', 'authority', 'retired'])('ignores a different or retired %s record', async kind => {
    const f = setup();
    const scope = { accountId: kind === 'account' ? 'other' : 'owner',
      authority: kind === 'authority' ? 'https://other.test' : API.BASE_URL };
    const store = new CapacitorWiFiProvAllocationStore(() => scope);
    const entry = await store.prepare(kind === 'instance' ? bytes(16, 6) : instance, 'Lamp');
    if (kind === 'retired') {
      await store.bind(instance, entry.requestId, cloud);
      await store.complete(instance, cloud.logicalDeviceId);
    }
    await expect(f.enroll()).rejects.toThrow('ISSUE_BOUNDARY');
    expect(f.issue).toHaveBeenCalledOnce();
  });

  it.each(['account', 'epoch', 'region', 'storage'])('stops on %s failure during the local lookup', async change => {
    const f = setup();
    storage.getItem.mockImplementationOnce(async () => {
      if (change === 'account') f.account.auth.uuid = 'replacement';
      if (change === 'epoch') f.account.sessionEpoch++;
      if (change === 'region') setServiceRegion('Global');
      if (change === 'storage') throw Error('native storage error');
      return null;
    });
    await expect(f.enroll()).rejects.toThrow('BLE_DIRECT_WIFI_RECORD_UNAVAILABLE');
    expect(f.find).not.toHaveBeenCalled();
    expect(f.issue).not.toHaveBeenCalled();
    expect(f.link.disconnect).toHaveBeenCalledOnce();
  });

  it.each(['old-region', 'expired', 'current'])('checks a %s login binding before reading Wi-Fi history', async state => {
    const f = setup();
    bindAuthSessionScope(f.account.auth as any, captureAuthSessionScope(), () => state !== 'expired');
    if (state === 'old-region') setServiceRegion('Global');
    if (state === 'current') {
      await expect(f.enroll()).rejects.toThrow('ISSUE_BOUNDARY');
      expect(f.issue).toHaveBeenCalledOnce();
    } else {
      await expect(f.enroll()).rejects.toThrow('BLE_DIRECT_WIFI_RECORD_UNAVAILABLE');
      expect(storage.getItem).not.toHaveBeenCalled();
      expect(f.find).not.toHaveBeenCalled();
      expect(f.issue).not.toHaveBeenCalled();
    }
  });

  it('rechecks the exact instance after pending BLE cleanup before issuing a new grant', async () => {
    const f = setup();
    f.find.mockImplementationOnce(async () => {
      await f.store.prepare(instance, 'Lamp');
      return undefined;
    });
    await expect(f.enroll()).rejects.toThrow('BLE_DIRECT_WIFI_RECORD_EXISTS');
    expect(f.issue).not.toHaveBeenCalled();
    expect(f.link.disconnect).toHaveBeenCalledOnce();
  });

  it('releases the BLE link and the read lock if the native Wi-Fi journal stalls', async () => {
    const f = setup();
    let finish!: (value: null) => void;
    const delayed = new Promise<null>(resolve => { finish = resolve; });
    storage.getItem.mockReturnValueOnce(delayed);
    vi.useFakeTimers();
    try {
      const result = f.enroll().catch((failure: Error) => failure.message);
      await vi.advanceTimersByTimeAsync(0);
      expect(storage.getItem).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(4001);
      expect(f.link.disconnect).toHaveBeenCalledOnce();
      expect(await result).toBe('BLE_DIRECT_WIFI_RECORD_UNAVAILABLE');
      // The late read must neither clear a newer entry nor resume BLE issuance.
      const newer = await f.store.prepare(instance, 'Lamp');
      finish(null);
      await vi.advanceTimersByTimeAsync(0);
      expect(await f.store.load(instance)).toEqual(newer);
      expect(f.find).not.toHaveBeenCalled();
      expect(f.issue).not.toHaveBeenCalled();
    } finally {
      finish(null);
      vi.useRealTimers();
    }
  });

  it('checks pending sealed first installations in Development even after the pilot switch has been disabled', async () => {
    setServiceRegion('Development');
    const f = setup();
    vi.spyOn(CapacitorWiFiProvAllocationStore.prototype, 'sealedInstallationsAvailable', 'get').mockReturnValue(true);
    const load = vi.spyOn(CapacitorWiFiProvAllocationStore.prototype, 'loadSealedInstallation')
      .mockResolvedValue({ phase: 'create-dispatched' } as any);
    await expect(f.enroll()).rejects.toThrow('BLE_DIRECT_WIFI_RECORD_EXISTS');
    expect(load).toHaveBeenCalledWith(instance, 'Development');
    expect(f.find).not.toHaveBeenCalled();
    expect(f.issue).not.toHaveBeenCalled();
  });

  it('does not treat an archived wifi-confirmed sealed receipt as a pending operation', async () => {
    setServiceRegion('Development');
    const f = setup();
    vi.spyOn(CapacitorWiFiProvAllocationStore.prototype, 'sealedInstallationsAvailable', 'get').mockReturnValue(true);
    vi.spyOn(CapacitorWiFiProvAllocationStore.prototype, 'loadSealedInstallation')
      .mockResolvedValue({ phase: 'wifi-confirmed' } as any);
    await expect(f.enroll()).rejects.toThrow('ISSUE_BOUNDARY');
    expect(f.issue).toHaveBeenCalledOnce();
  });
});
