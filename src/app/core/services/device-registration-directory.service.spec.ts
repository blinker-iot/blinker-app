import '@angular/compiler';
import { HttpHeaders, HttpResponse } from '@angular/common/http';
import { BehaviorSubject, NEVER, of, Subject, throwError } from 'rxjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Capacitor } from '@capacitor/core';
import { environment } from '../../../environments/environment';
import { bindAuthSessionScope, captureAuthSessionScope } from './auth-session-scope';
import { DataService } from './data.service';
import { DeviceRegistrationDirectoryService } from './device-registration-directory.service';
import { DeviceblockListComponent } from '../../home/components/deviceblock-list/deviceblock-list';

const labBuild = {
  production: true, labOtaEnabled: true, labRegistrationDirectory: true,
  gatewayBaseUrl: 'http://192.168.0.195:17000',
};
const original = Object.keys(labBuild).map(key => [key, Object.getOwnPropertyDescriptor(environment, key)] as const);
const cloud = 'device_11111111-1111-4111-8111-111111111111', ble = 'ble_AgICAgICAgICAgICAgICAg';
const ids = [ble, cloud];
const card = (id: string) => ({ id, tenantId: 'same', cloudEnabled: id === cloud, config: { mode: 'bbp2', isShared: false } });
function response(id: string, extra = {}) {
  return new HttpResponse({ status: 200, headers: new HttpHeaders({ 'Cache-Control': 'private, no-store' }),
    body: { status: 200, data: { contract: 'access-registration-binding-read-v1', logicalDeviceId: id,
      observedAtUtc: '2026-11-24T08:00:00.000Z', state: 'committed-current',
      binding: {
        rootBindingId: 'AQEBAQEBAQEBAQEBAQEBAQ', bindingRevision: 1,
        materialOwnerLogicalDeviceId: ble, sourceLogicalDeviceId: ble, targetLogicalDeviceId: cloud,
        sourceProduct: 'ble_direct', targetProduct: 'cloud', accessEpoch: 1, adminCredentialVersion: 1,
        cloudCredentialVersion: 1, proofKind: 'app-verified-installation-service-reconciled-v1', ...extra,
      } } } });
}
function fixture() {
  const data = new DataService(), active = new BehaviorSubject(true);
  (data as any)._auth = { uuid: 'owner', accessToken: 'test' };
  bindAuthSessionScope(data.auth!, captureAuthSessionScope(), () => true);
  data.device = { dict: { [cloud]: card(cloud), [ble]: card(ble) }, list: ids.slice() };
  const get = vi.fn((url: string) => of(response(url.includes(cloud) ? cloud : ble)));
  const directory = new DeviceRegistrationDirectoryService({ get } as any, data, { active } as any);
  return { get, data, active, directory, refresh: () => directory.refresh(new AbortController().signal) };
}

describe('foreground Android lab registration directory', () => {
  beforeEach(() => {
    Object.assign(environment, labBuild);
    vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(true);
    vi.spyOn(Capacitor, 'getPlatform').mockReturnValue('android');
    vi.stubGlobal('localStorage', { getItem: () => null });
  });
  afterEach(() => {
    for (const [key, descriptor] of original) {
      if (descriptor) Object.defineProperty(environment, key, descriptor);
      else Reflect.deleteProperty(environment, key);
    }
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('projects both visible members without persisting, reordering, or changing editing inputs', async () => {
    const h = fixture();
    await h.refresh();
    expect(h.get).toHaveBeenCalledTimes(2);
    expect(h.directory.project(ids)).toEqual([cloud]);
    expect(h.directory.project([ble])).toEqual([ble]);
    expect(h.data.device.list).toEqual(ids);
    const begin = vi.fn(), editing = vi.fn(() => false), navigate = vi.fn();
    const view = Object.assign(Object.create(DeviceblockListComponent.prototype), {
      dataService: h.data, directory: h.directory, appActive: true,
      router: { url: '/home/device', navigate },
      deviceUi: { isOnline: () => false },
      cardEditor: { active: () => true, begin, editing, isEditingView: () => true, order: (_: unknown, order: string[]) => order },
    });
    expect(view.deviceDataList).toEqual([cloud]);
    const route = view.registeredBle(cloud), event = { stopPropagation: vi.fn() };
    view.openRegisteredBle(route, event);
    expect(navigate).toHaveBeenCalledExactlyOnceWith(['/device', ble]);
    await h.refresh();
    view.openRegisteredBle(route, event);
    expect(navigate).toHaveBeenCalledOnce();
    h.data.device.dict[ble].config.isShared = true;
    expect(view.deviceDataList).toEqual(ids);
    expect(view.registeredBle(cloud)).toBeUndefined();
    h.data.device.dict[ble].config.isShared = false;
    view.onContextMenu(cloud, { preventDefault() {} });
    expect(begin).toHaveBeenCalledWith(undefined, ids, cloud);
    editing.mockReturnValue(true);
    expect(view.deviceDataList).toEqual(ids);
    h.directory.ngOnDestroy();
  });

  it('never reads for a disabled profile, shared card, missing tenant or offline catalog', async () => {
    const h = fixture();
    Object.assign(environment, { labRegistrationDirectory: false });
    await h.refresh();
    Object.assign(environment, { labRegistrationDirectory: true });
    h.data.device.dict[cloud].config.isShared = true;
    await h.refresh();
    h.data.device.dict[cloud].config.isShared = false;
    delete h.data.device.dict[cloud].tenantId;
    await h.refresh();
    h.data.device.dict[cloud] = card(cloud);
    h.data.deviceLoadError.next(Error('offline'));
    await h.refresh();
    expect(h.get).not.toHaveBeenCalled();
    expect(h.directory.project(ids)).toEqual(ids);
    h.directory.ngOnDestroy();
  });

  it('does not query a mixed view with no eligible same-tenant pair', async () => {
    const h = fixture();
    h.data.device.dict[ble].tenantId = 'unrelated';
    await h.refresh();
    expect(h.get).not.toHaveBeenCalled();
    h.data.device.dict[ble].tenantId = 'same';
    await h.directory.refresh(new AbortController().signal, [cloud]);
    expect(h.get).not.toHaveBeenCalled();
    h.directory.ngOnDestroy();
  });

  it('reads one BLE candidate and only its named visible Cloud peer in a large directory', async () => {
    const h = fixture();
    for (let index = 1; index <= 100; index++) {
      const id = 'device_22222222-2222-4222-8222-' + String(index).padStart(12, '0');
      h.data.device.list.push(id);
      h.data.device.dict[id] = { ...card(id), cloudEnabled: true };
    }
    await h.refresh();
    expect(h.get).toHaveBeenCalledTimes(2);
    expect(h.get.mock.calls[0][0]).toContain('/' + ble + '/registration-binding');
    expect(h.get.mock.calls[1][0]).toContain('/' + cloud + '/registration-binding');
    expect(h.directory.project(h.data.device.list)).toEqual(h.data.device.list.filter(id => id !== ble));
    h.directory.ngOnDestroy();
  });

  it.each([401, 403, 404, 429, 503])('stops an unsupported or rejected directory read (%i) and retires the previous pair', async httpStatus => {
    const h = fixture();
    const other = 'device_33333333-3333-4333-8333-333333333333';
    h.data.device.list.push(other);
    h.data.device.dict[other] = { ...card(other), cloudEnabled: true };
    await h.refresh();
    expect(h.directory.project(ids)).toEqual([cloud]);
    h.get.mockClear();
    h.get.mockReturnValueOnce(throwError(() => ({ httpStatus })));
    await h.refresh();
    expect(h.get).toHaveBeenCalledTimes(1);
    expect(h.directory.project(ids)).toEqual(ids);
    expect(h.directory.alternate(cloud)).toBeUndefined();
    h.directory.ngOnDestroy();
  });

  it('does not follow an invisible or foreign peer named in a server response', async () => {
    const h = fixture();
    const foreign = 'device_33333333-3333-4333-8333-333333333333';
    const other = 'device_44444444-4444-4444-8444-444444444444';
    h.data.device.list.push(foreign, other);
    h.data.device.dict[foreign] = { ...card(foreign), cloudEnabled: true, tenantId: 'foreign' };
    h.data.device.dict[other] = { ...card(other), cloudEnabled: true };
    h.get.mockReturnValueOnce(of(response(ble, { targetLogicalDeviceId: foreign })));
    await h.refresh();
    expect(h.get).toHaveBeenCalledTimes(1);
    expect(h.directory.project(ids)).toEqual(ids);
    h.directory.ngOnDestroy();
  });

  it.each(['background', 'same-id inventory', 'account', 'network failure'])('drops a late read after %s', async change => {
    const h = fixture();
    await h.refresh();
    const late = new Subject<ReturnType<typeof response>>();
    h.get.mockReturnValueOnce(late);
    const pending = h.refresh();
    expect(h.directory.project(ids)).toEqual(ids);
    if (change === 'background') h.active.next(false);
    if (change === 'same-id inventory') h.data.deviceDataLoader.next(true);
    if (change === 'account') {
      (h.data as any)._sessionEpoch++;
      h.data.authDataChanged.next();
    }
    if (change === 'network failure') h.data.deviceLoadError.next(Error('offline'));
    late.next(response(ble));
    await pending;
    expect(h.directory.project(ids)).toEqual(ids);
    h.directory.ngOnDestroy();
  });

  it('fails closed for foreign response fields or a hung endpoint', async () => {
    const h = fixture();
    vi.useFakeTimers();
    h.get.mockReturnValueOnce(of(response(ble, { unexpected: true })));
    await h.refresh();
    expect(h.directory.project(ids)).toEqual(ids);
    h.get.mockReturnValueOnce(NEVER);
    const pending = h.refresh();
    await vi.advanceTimersByTimeAsync(4100);
    await pending;
    expect(h.directory.project(ids)).toEqual(ids);
    h.directory.ngOnDestroy();
  });
});
