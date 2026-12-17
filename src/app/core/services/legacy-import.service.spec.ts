import { of, Subject } from 'rxjs';
import { API, isGatewayUrl } from '../../configs/api.config';
import { LegacyImportService } from './legacy-import.service';

const source = { sourceCollection: 'devices' as const, sourceId: 'a'.repeat(24), snapshot: { deviceName: 'old-id', displayName: 'Lamp' } };

function harness(get = vi.fn()) {
  const data = { auth: { accessToken: 'test' }, sessionEpoch: 1, authDataChanged: new Subject<void>() };
  return { data, get, service: new LegacyImportService({ get } as any, data as any) };
}

describe('legacy source inventory', () => {
  it('reads only the linked detail and leaves the original layout out of the list cache', async () => {
    const summary = { ...source, logicalDeviceId: 'device_a', snapshot: { ...source.snapshot, layout: { format: 'layouter' } } };
    const detail = { ...summary, snapshot: { ...summary.snapshot, layout: { format: 'layouter', data: { dashboard: [
      { type: 'tex', key: 'missing-key', t0: '标题' },
    ] } } } };
    const get = vi.fn().mockReturnValueOnce(of({ status: 200, data: { items: [source, summary], nextCursor: null } }))
      .mockReturnValueOnce(of({ status: 200, data: detail }));
    const { service } = harness(get);
    const update = vi.fn();
    const sub = service.linkedLayout('device_a').subscribe(update);
    await vi.waitFor(() => expect(update).toHaveBeenLastCalledWith(detail));
    expect(get).toHaveBeenCalledTimes(2);
    expect(get.mock.calls[1][0]).toBe(API.ACCOUNT.LEGACY_IMPORTS + '/devices/' + source.sourceId);
    expect(service.records.value[0].snapshot.layout?.data).toBeUndefined();
    sub.unsubscribe();
  });

  it('drops the late layout on unlink and a mismatched logical target', async () => {
    const summary = { ...source, logicalDeviceId: 'device_a', snapshot: { ...source.snapshot, layout: { format: 'dashboard' } } };
    const late = new Subject<unknown>();
    const get = vi.fn().mockReturnValueOnce(of({ status: 200, data: { items: [summary], nextCursor: null } }))
      .mockReturnValueOnce(late).mockReturnValueOnce(of({ status: 200, data: { ...summary, logicalDeviceId: 'device_b' } }));
    const { service } = harness(get);
    await service.load();
    const update = vi.fn();
    const sub = service.linkedLayout('device_a').subscribe(update);
    service.records.next([]);
    late.next({ status: 200, data: summary });
    service.records.next([summary]);
    await vi.waitFor(() => expect(update).toHaveBeenCalledTimes(2));
    expect(update.mock.calls.every(([record]) => record === undefined)).toBe(true);
    sub.unsubscribe();
  });

  it('loads all source pages, deduplicates records and marks the routes as authenticated', async () => {
    const get = vi.fn()
      .mockReturnValueOnce(of({ status: 200, data: { items: [source], nextCursor: 'next' } }))
      .mockReturnValueOnce(of({ status: 200, data: { items: [source], nextCursor: null } }));
    const { service } = harness(get);
    await expect(service.load()).resolves.toEqual([source]);
    expect(get.mock.calls[1][1]).toEqual({ params: { cursor: 'next' } });
    expect(isGatewayUrl(API.ACCOUNT.LEGACY_IMPORTS + '/preview')).toBe(true);
  });

  it('refuses old-account credentials over a cleartext LAN, while permitting a local development gateway', async () => {
    const post = vi.fn(() => of({ status: 200, data: {} }));
    const data = { auth: { accessToken: 'test' }, sessionEpoch: 1, authDataChanged: new Subject<void>() };
    const service = new LegacyImportService({ post } as any, data as any);
    const endpoint = API.ACCOUNT.LEGACY_IMPORTS;
    const input = { phone: 'example', password: 'fixture' };
    try {
      Object.assign(API.ACCOUNT, { LEGACY_IMPORTS: 'http://192.168.0.195/api/v2/account/legacy-imports' });
      await expect(service.preview(input)).rejects.toThrow('HTTPS');
      expect(post).not.toHaveBeenCalled();
      Object.assign(API.ACCOUNT, { LEGACY_IMPORTS: 'http://127.0.0.1:17000/api/v2/account/legacy-imports' });
      await service.preview(input);
      expect(post).toHaveBeenCalledWith(API.ACCOUNT.LEGACY_IMPORTS + '/preview', input);
    } finally {
      Object.assign(API.ACCOUNT, { LEGACY_IMPORTS: endpoint });
    }
  });

  it('keeps safely saved blocked records whose device name was omitted', async () => {
    const blocked = { ...source, snapshot: { displayName: 'Needs review', issues: [{ path: 'device.deviceName', code: 'UNSAFE_OR_INVALID_FIELD' }] } };
    const { service } = harness(vi.fn(() => of({ status: 200, data: { items: [blocked], nextCursor: null } })));
    await expect(service.load()).resolves.toEqual([blocked]);
  });

  it('blocks cloud creation for a disabled device but allows the existing BLE registration to be checked', async () => {
    const record = { ...source, logicalDeviceId: 'ble_existing', snapshot: { displayName: 'Lamp', disabled: true } };
    const { service } = harness(vi.fn(() => of({ status: 200, data: record })));
    const params = { get: (key: keyof typeof source) => source[key] } as any;
    await expect(service.enrollmentSource(params, 'key')).rejects.toThrow();
    await expect(service.enrollmentSource(params, 'ble')).resolves.toEqual(record);
  });

  it('loads a new registration association after enrollment and clears it on sign out', async () => {
    const linked = { ...source, logicalDeviceId: 'device_a' };
    const get = vi.fn()
      .mockReturnValueOnce(of({ status: 200, data: { items: [source], nextCursor: null } }))
      .mockReturnValueOnce(of({ status: 200, data: source }))
      .mockReturnValueOnce(of({ status: 200, data: { items: [linked], nextCursor: null } }));
    const { data, service } = harness(get);
    await service.load();
    await service.enrollmentSource({ get: (key: keyof typeof source) => source[key] } as any, 'key');
    const update = vi.fn();
    const subscription = service.linkedTo('device_a').subscribe(update);
    await vi.waitFor(() => expect(update).toHaveBeenLastCalledWith(linked));
    data.sessionEpoch++;
    data.authDataChanged.next();
    expect(update).toHaveBeenLastCalledWith(undefined);
    subscription.unsubscribe();
  });

  it('does not publish another account response after a session change', async () => {
    const response = new Subject<unknown>();
    const { data, service } = harness(vi.fn(() => response));
    const pending = service.load();
    data.sessionEpoch += 1;
    data.authDataChanged.next();
    response.next({ status: 200, data: { items: [source], nextCursor: null } });
    await expect(pending).rejects.toThrow('登录账号已改变');
    expect(service.records.value).toEqual([]);
  });

  it('rejects repeated cursors without publishing a partially read list', async () => {
    const { service } = harness(vi.fn(() => of({ status: 200, data: { items: [source], nextCursor: 'repeat' } })));
    await expect(service.load()).rejects.toThrow('分页未完成');
    expect(service.records.value).toEqual([]);
  });
});
