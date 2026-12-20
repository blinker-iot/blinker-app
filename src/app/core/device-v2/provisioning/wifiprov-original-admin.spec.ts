import { webcrypto } from 'node:crypto';
import { BleDirectCrypto } from '../ble-direct/crypto';
import type { BleControllerCredential } from '../ble-direct/credential-store';
import { base64UrlEncode } from '../ble-direct/wire';
import { decodeBlinkerConfigInfo, encodeBlinkerConfigBootstrap } from './esp32-wifiprov';
import { installOriginalAdmin } from './wifiprov-original-admin';

describe('first Admin on the original manual Wi-Fi card', () => {
  const logicalDeviceId = 'device_11111111-1111-4111-8111-111111111111';
  const context = { logicalDeviceId, credentialVersion: 3, locator: 'AQEBAQEBAQEBAQEBAQEBAQ' };
  const deviceKey = 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8';
  const instance = new Uint8Array(16).fill(5);
  const info = (id = instance, flags = 2) => Uint8Array.of(2, 1, 0, flags, ...id, 0, 0, 0, flags & 4 ? 1 : 0);
  const crypto = new BleDirectCrypto(webcrypto as unknown as Crypto);
  const copy = (c: BleControllerCredential) => ({
    ...c, controllerId: c.controllerId.slice(), controllerSecret: c.controllerSecret.slice(),
    deviceInstanceId: c.deviceInstanceId.slice(), cloudContext: { ...c.cloudContext! },
  });

  function fixture() {
    const events: string[] = [], sent: Uint8Array[] = [];
    const state = {
      credential: undefined as BleControllerCredential | undefined,
      admin: null as null | {logicalDeviceId: string; controllerId: string; accessEpoch: number; credentialVersion: number},
      lost: '', visible: true, board: info(), key: deviceKey, fingerprint: new Uint8Array(32),
    };
    const store = {
      load: vi.fn(async () => state.credential && copy(state.credential)),
      findWiFiProv: vi.fn(),
      inspectForProvisioning: vi.fn().mockResolvedValue({ hasAny: false, hasUnconfirmed: false }),
      saveOriginalAdmin: vi.fn(async (next: BleControllerCredential, expected?: string) => {
        expect(state.credential?.originalAdmin).toBe(expected);
        const phase = next.originalAdmin ?? next.state;
        events.push(phase);
        if (state.lost === 'save-' + phase) throw Error('store unavailable');
        state.credential = copy(next);
        if (state.lost === 'account-' + phase) state.visible = false;
      }),
    };
    const service = {
      resolveDeviceInstanceV2: vi.fn(async (_: Uint8Array, product?: string) =>
        ({ status: 200, data: { device: product === 'cloud' ? { ...context, state: 'active',
          cloudEnabled: true, registrationProduct: 'cloud' } : null } })),
      getDirectAdminV2: vi.fn(async () => state.admin),
      originalAdminV2: vi.fn(async (_: unknown, id: Uint8Array, reg?: { controllerId: Uint8Array; fingerprint: Uint8Array }) => {
        expect(id).toEqual(instance);
        events.push(reg ? 'register' : 'check');
        if (!reg) return;
        if (state.lost === 'before-register') throw Error('offline');
        state.fingerprint.set(reg.fingerprint);
        state.admin = { logicalDeviceId, accessEpoch: 1, credentialVersion: 1, controllerId: base64UrlEncode(reg.controllerId) };
        if (state.lost === 'after-register') throw Error('no response');
      }),
      revealDeviceKeyV2: vi.fn(async () => ({ status: 200, data: { ...context, deviceKey: state.key } })),
    };
    const transport = { request: vi.fn(async (endpoint: string, value: Uint8Array) => {
      expect(endpoint).toBe('blinker-config');
      if (value[1] === 1) { events.push('info'); return state.board; }
      events.push('write');
      sent.push(value.slice());
      if (state.lost === 'write') throw Error('timeout');
      return state.lost === 'malformed' ? Uint8Array.of(2, 2, 0) : Uint8Array.of(2, 3, 0);
    }) };
    const allocations = { load: vi.fn().mockResolvedValue(undefined) };
    const current = () => { if (!state.visible) throw Error('account changed'); };
    const network = async () => {
      current();
      if (events.includes('info') && !events.includes('register')) {
        if (state.lost === 'network-before-register') throw Error('network unavailable');
        if (state.lost === 'account-before-register') state.visible = false;
      }
    };
    const install = (packet = info()) => installOriginalAdmin(context, decodeBlinkerConfigInfo(packet), {
      service: service as unknown as Parameters<typeof installOriginalAdmin>[2]['service'],
      store, allocations, transport, current, network,
    }, crypto);
    return { state, events, service, sent, store, transport, allocations, install };
  }

  it('binds the current Cloud card and sends its exact key and the committed Admin only once', async () => {
    const f = fixture();
    await f.install();
    expect(f.events).toEqual(['check','info','prepared','register','registered','info','dispatched','write','active']);
    expect(f.service.resolveDeviceInstanceV2.mock.calls.map(c => c[1])).toEqual(['cloud', 'ble_direct']);
    const active = f.state.credential!;
    expect(active.state).toBe('active');
    expect(active.originalAdmin).toBeUndefined();
    expect(active.cloudContext).toEqual({ credentialVersion: 3, locator: context.locator });
    expect(JSON.stringify(active)).not.toContain(deviceKey);
    expect(f.state.fingerprint).toEqual(await crypto.adminFingerprint(active.controllerId, active.controllerSecret));
    expect(f.sent).toEqual([encodeBlinkerConfigBootstrap(deviceKey, active)]);
    expect(f.transport.request.mock.calls.at(-1)![1].some(Boolean)).toBe(false);
    await expect(f.install()).rejects.toThrow();
    expect(f.sent).toHaveLength(1);
  });

  it.each(['wrong card','new version','different locator','BLE card','existing admin','allocation','local reference',
    'pending reference','zero key','bad key','changed instance','existing access','existing key','denied'])(
    'never registers or dispatches for %s', async reason => {
      const f = fixture();
      if (reason === 'wrong card' || reason === 'new version' || reason === 'different locator') {
        const changed = reason === 'wrong card' ? { logicalDeviceId: logicalDeviceId.replace('1', '2') }
          : reason === 'new version' ? { credentialVersion: 4 } : { locator: base64UrlEncode(instance) };
        f.service.resolveDeviceInstanceV2.mockResolvedValueOnce({ status: 200, data: {
          device: { ...context, ...changed, state: 'active', cloudEnabled: true, registrationProduct: 'cloud' },
        } });
      }
      if (reason === 'BLE card') f.service.resolveDeviceInstanceV2.mockResolvedValue({ status: 200,
        data: { device: { ...context, state: 'active', cloudEnabled: true, registrationProduct: 'cloud' } } });
      if (reason === 'existing admin') f.state.admin = { logicalDeviceId, controllerId: 'other', accessEpoch: 1, credentialVersion: 1 };
      if (reason === 'allocation') f.allocations.load.mockResolvedValueOnce({});
      if (reason.endsWith('reference')) f.store.inspectForProvisioning.mockResolvedValueOnce({
        hasAny: true, hasUnconfirmed: reason === 'pending reference',
      });
      if (reason === 'zero key') f.state.key = 'A'.repeat(43);
      if (reason === 'bad key') f.state.key = 'abc';
      if (reason === 'changed instance') f.state.board = info(new Uint8Array(16).fill(7));
      if (reason === 'denied') f.service.originalAdminV2.mockRejectedValueOnce(Error('forbidden'));
      await expect(f.install(info(instance, reason === 'existing access' ? 7 : reason === 'existing key' ? 3 : 2))).rejects.toThrow();
      expect(f.state.credential).toBeUndefined();
      expect(f.events).not.toContain('register');
      expect(f.sent).toHaveLength(0);
    });

  it.each([
    ['network-before-register', 'network unavailable'],
    ['account-before-register', 'account changed'],
  ])('leaves no registration intent when the last local gate fails: %s', async (failure, message) => {
    const f = fixture();
    f.state.lost = failure;
    await expect(f.install()).rejects.toThrow(message);
    expect(f.events).toEqual(['check', 'info']);
    expect(f.store.saveOriginalAdmin).not.toHaveBeenCalled();
    expect(f.state.credential).toBeUndefined();
    expect(f.sent).toHaveLength(0);

    // A new user action must repeat the checks and issue the first registration just once.
    f.state.lost = '';
    f.state.visible = true;
    f.events.length = 0;
    await f.install();
    expect(f.events).toEqual(['check','info','prepared','register','registered','info','dispatched','write','active']);
    expect(f.sent).toHaveLength(1);
  });

  it.each(['after-register', 'save-registered', 'save-dispatched'])(
    'continues after %s only with the existing matching Admin and no repeat registration', async lost => {
      const f = fixture();
      f.state.lost = lost;
      await expect(f.install()).rejects.toThrow();
      expect(f.sent).toHaveLength(0);
      const saved = f.state.admin!;
      f.state.lost = '';
      f.state.admin = { ...saved, controllerId: 'other' };
      await expect(f.install()).rejects.toThrow('ORIGINAL_ADMIN_UNKNOWN');
      expect(f.sent).toHaveLength(0);
      f.state.admin = saved;
      await f.install();
      expect(f.sent).toHaveLength(1);
      expect(f.events.filter(e => e === 'register')).toHaveLength(1);
      expect(f.state.credential?.state).toBe('active');
    });

  it.each(['before-register','write','malformed','save-active','account-dispatched','account-prepared'])(
    'keeps the original intent after %s and never retries an uncertain effect', async lost => {
      const f = fixture();
      f.state.lost = lost;
      await expect(f.install()).rejects.toThrow();
      expect(f.state.credential?.state).toBe('pending');
      expect(f.sent).toHaveLength(['write','malformed','save-active'].includes(lost) ? 1 : 0);
      f.state.visible = true;
      f.state.lost = '';
      const before = f.events.slice();
      await expect(f.install()).rejects.toThrow('ORIGINAL_ADMIN_UNKNOWN');
      expect(f.events).toEqual(before);
    });

  it('stops when the cloud version changes following registration', async () => {
    const f = fixture();
    f.service.revealDeviceKeyV2.mockResolvedValueOnce({ status: 200, data: { ...context, deviceKey } })
      .mockResolvedValueOnce({ status: 200, data: { ...context, credentialVersion: 4, deviceKey } });
    await expect(f.install()).rejects.toThrow();
    expect(f.state.credential?.originalAdmin).toBe('registered');
    expect(f.sent).toHaveLength(0);
  });
});
