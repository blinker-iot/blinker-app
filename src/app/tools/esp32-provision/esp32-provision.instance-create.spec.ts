import '@angular/compiler';
import { Capacitor } from '@capacitor/core';
import { BehaviorSubject, of, throwError } from 'rxjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { API } from '../../configs/api.config';
import { base64UrlEncode } from '../../core/device-v2/ble-direct/wire';
import { BlinkerConfigOperation } from '../../core/device-v2/provisioning/esp32-wifiprov';
import { GATEWAY_NO_AUTH_REPLAY } from '../../core/injectable/server.interceptor';
import { GatewayHttpError } from '../../core/model/response.model';
import { DeviceV2ManagementService } from '../../core/services/device-v2-management.service';
import { Esp32ProvisionPage } from './esp32-provision.page';

const storage = vi.hoisted(() => {
  const values = new Map<string, string>();
  return { values, getItem: vi.fn(async (key: string) => values.get(key) ?? null),
    setItem: vi.fn(async (key: string, value: string) => { values.set(key, value); }),
    keys: vi.fn(async () => [...values.keys()]), removeItem: vi.fn() };
});
vi.mock('@aparajita/capacitor-secure-storage', () => ({ SecureStorage: storage }));

const instance = Uint8Array.from({ length: 16 }, (_, i) => 255 - i);
const id = base64UrlEncode(instance);
const journal = () => JSON.parse([...storage.values.values()][0]).record;
const conflict = (code: string, httpStatus = 409) => new GatewayHttpError({ code, httpStatus, message: 'private details' });

// Keep the page, native allocation journal, protected management port and HTTP
// request construction intact. Stop at CREATE, before any device writes.
function setup(capability: string | undefined, failure: Error, bleHint?: string, pending?: string) {
  const creates: { body: any; key: string; record: any; noReplay: boolean }[] = [];
  const post = vi.fn((url: string, body: any, options: any) => {
    if (url === API.DEVICE_V2.RESOLVE_INSTANCE) {
      const mode = body.registrationProduct === 'cloud' ? capability : bleHint;
      return of({ status: 200, headers: { get: () => 'no-store' },
        body: { status: 200, data: { device: null, ...(mode ? { wifiProvCreate: mode } : {}),
          ...(pending ? { wifiProvPending: pending } : {}) } } });
    }
    if (url !== API.DEVICE_V2.CREATE) throw Error('unexpected HTTP operation');
    creates.push({ body, key: options.headers['Idempotency-Key'], record: journal(),
      noReplay: !!options.context?.get(GATEWAY_NO_AUTH_REPLAY) });
    return throwError(() => failure);
  });
  const page = new Esp32ProvisionPage({ run: (work: () => void) => work() } as any,
    { detectChanges: vi.fn() } as any, {} as any, new DeviceV2ManagementService({ post } as any), {} as any,
    { auth: { uuid: 'owner' }, sessionEpoch: 1 } as any, {} as any,
    { snapshot: { queryParamMap: { get: () => null } } } as any, {} as any, {} as any,
    { active: new BehaviorSubject(true) } as any);
  const request = vi.fn(async (_endpoint: string, bytes: Uint8Array) => {
    if (bytes[1] !== BlinkerConfigOperation.GetInfo) throw Error('unexpected device write');
    return Uint8Array.of(2, BlinkerConfigOperation.GetInfo, 0, 2, ...instance, 0, 0, 0, 0);
  });
  Object.assign(page, { provisioningTransport: { request }, controllerCredentials: { findWiFiProv: vi.fn() },
    selectedDevice: { connected: true, transport: 'ble' }, transport: 'ble', ssid: 'Fixture', blinkerDeviceName: 'Lamp' });
  return { page, creates, post, request };
}

describe('WiFiProv ordinary CREATE capability negotiation', () => {
  beforeEach(() => {
    storage.values.clear();
    vi.clearAllMocks();
    vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(true);
  });
  afterEach(() => { vi.restoreAllMocks(); });

  it('keeps the SDK form generic until GetInfo identifies a Blinker session and rejects before CREATE', async () => {
    const f = setup('instance-v1', Error('unexpected CREATE'));
    const persist = vi.spyOn(f.page as any, 'persistNetwork');
    f.page.rememberNetwork = true;
    const input = '密'.repeat(10);
    f.page.editTargetPassword(input);
    expect(f.page.canProvision).toBe(true);
    await f.page.provision();
    expect(f.request.mock.calls.length).toBe(1);
    expect(f.post.mock.calls.length).toBe(0);
    expect(storage.values.size).toBe(0);
    expect(persist.mock.calls.length).toBe(0);
    expect(f.page.statusMessage.includes(input)).toBe(false);
    expect(f.page.targetPasswordError.length > 0).toBe(true);
    expect(f.page.canProvision).toBe(false);
    f.page.editTargetPassword('a'.repeat(8));
    expect(f.page.canProvision).toBe(true);
    f.page.selectedDevice = { ...f.page.selectedDevice! };
    f.page.editTargetPassword(input);
    expect(f.page.canProvision).toBe(true);
  });

  it.each(['wifi', 'ble'])('stops before a second phone journals a %s conflict', async pending => {
    const f = setup('instance-v1', Error('unexpected CREATE'), undefined, pending);
    await f.page.provision();
    expect(f.page.statusMessage).toContain('原手机');
    expect(f.post).toHaveBeenCalledOnce();
    expect(f.creates).toHaveLength(0);
    expect(f.request).toHaveBeenCalledOnce();
    expect(storage.setItem).not.toHaveBeenCalled();
    expect(storage.removeItem).not.toHaveBeenCalled();
  });

  it('lets the first phone reconcile only its original request after a lost response', async () => {
    const f = setup('instance-v1', Error('response lost'));
    await f.page.provision();
    const original = setup('instance-v1', Error('response lost'), undefined, 'wifi');
    await original.page.provision();
    expect(f.creates).toHaveLength(1);
    expect(original.creates).toEqual(f.creates);
    expect(storage.setItem).toHaveBeenCalledOnce();
  });

  it.each([
    ['instance-v1', undefined, true],
    [undefined, 'instance-v1', false],
    ['unknown', undefined, false],
  ] as const)('freezes the first Cloud capability %s across re-entry after response loss', async (mode, other, bound) => {
    const first = setup(mode, Error('response lost'), other);
    await first.page.provision();
    expect(first.post.mock.calls.slice(0, 2).map(([, body]) => body)).toEqual([
      { deviceInstanceId: id, registrationProduct: 'cloud' }, { deviceInstanceId: id, registrationProduct: 'ble_direct' },
    ]);
    expect(first.creates).toHaveLength(1);
    const { key } = first.creates[0];
    expect(key).toMatch(/^wifiprov-[a-f0-9]{32}$/);
    expect(first.creates[0]).toEqual({
      key, noReplay: bound, body: { name: 'Lamp', deviceType: 'diy', ...(bound ? { deviceInstanceId: id } : {}) },
      record: { name: 'Lamp', requestId: key, ...(bound ? { wifiProvCreate: 'instance-v1' } : {}) },
    });
    const next = setup(bound ? undefined : 'instance-v1', Error('deployment changed'));
    next.page.blinkerDeviceName = 'Different name';
    await next.page.provision();
    expect(next.creates).toEqual(first.creates);
    expect(storage.setItem).toHaveBeenCalledOnce();
    expect(storage.removeItem).not.toHaveBeenCalled();
  });

  it.each([
    ['WIFIPROV_EXISTING_ALLOCATION', 'Wi-Fi 配网记录'],
    ['WIFIPROV_BLE_PENDING', '蓝牙添加尚未完成'],
  ])('shows the original phone recovery path for %s without fallback or bootstrap', async (code, reason) => {
    const f = setup('instance-v1', conflict(code));
    await f.page.provision();
    expect(f.page.phase).toBe('error');
    expect(f.page.statusMessage).toContain(reason);
    expect(f.page.statusMessage).toContain('原手机');
    expect(f.page.statusMessage).not.toMatch(/WIFIPROV_|private details/);
    expect(f.post).toHaveBeenCalledTimes(3);
    expect(f.creates).toHaveLength(1);
    expect(f.request).toHaveBeenCalledOnce();
    expect(storage.removeItem).not.toHaveBeenCalled();
    expect(journal()).toEqual(f.creates[0].record);
  });

  it('does not turn a gateway outage into an identity conflict', async () => {
    const f = setup('instance-v1', conflict('WIFIPROV_EXISTING_ALLOCATION', 503));
    await f.page.provision();
    expect(f.page.statusMessage).toBe('Wi-Fi 配置未完成');
    expect(f.creates).toHaveLength(1);
  });
});
