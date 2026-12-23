import { HTTP_INTERCEPTORS, provideHttpClient, withInterceptorsFromDi } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { NavController } from '@ionic/angular/standalone';
import { of, Subject } from 'rxjs';
import { DeviceV2ManagementService } from './device-v2-management.service';
import { API, isGatewayUrl } from '../../configs/api.config';
import { base64UrlEncode } from '../device-v2/ble-direct/wire';
import { GATEWAY_NO_AUTH_REPLAY, ServerInterceptor } from '../injectable/server.interceptor';
import { DataService } from './data.service';
import { bindAuthSessionScope, captureAuthSessionScope } from './auth-session-scope';

it('adds just the validated import identity to the usual cloud creation request', async () => {
  const post = vi.fn(() => of({ status: 201, body: { status: 201, data: { device: {} } } }));
  const client = new DeviceV2ManagementService({ post } as any);
  const source = { sourceCollection: 'diy_devices' as const, sourceId: 'c'.repeat(24) };
  const record = { ...source, snapshot: { displayName: 'Lamp' } };
  await client.createDeviceKeyV2('Lamp', 'request-1', 'diy', record);
  expect(post).toHaveBeenCalledWith(API.DEVICE_V2.CREATE, { name: 'Lamp', deviceType: 'diy', legacySource: source },
    { headers: { 'Idempotency-Key': 'request-1' }, observe: 'response' });
});

it('restricts instance-aware creation to ordinary WiFiProv requests before HTTP', async () => {
  const post = vi.fn();
  const client = new DeviceV2ManagementService({ post } as any);
  const instance = new Uint8Array(16).fill(1);
  const id = 'wifiprov-' + 'f'.repeat(32);
  const source = { sourceCollection: 'diy_devices' as const, sourceId: 'c'.repeat(24) };
  await expect(client.createDeviceKeyV2('Lamp', id, 'diy', source, instance)).rejects.toThrow();
  await expect(client.createDeviceKeyV2('Lamp', id, 'other', undefined, instance)).rejects.toThrow();
  for (const key of ['request-1', id.toUpperCase(), id.slice(0, -1), id + '0']) {
    await expect(client.createDeviceKeyV2('Lamp', key, 'diy', undefined, instance)).rejects.toThrow();
  }
  for (const invalid of [new Uint8Array(16), instance.slice(1), new Uint8Array(17).fill(1)]) {
    await expect(client.createDeviceKeyV2('Lamp', id, 'diy', undefined, invalid)).rejects.toThrow();
  }
  expect(post).not.toHaveBeenCalled();
});

describe('Device V2 display metadata CAS', () => {
  const value = { logicalDeviceId: 'device_a', revision: 2, name: '客厅灯',
    capabilities: [{ key: 'power', kind: 0, type: 0, displayName: '电源开关' }] };
  function harness(result = { ...value, revision: 3 }, status = 200) {
    const headers = { get: () => 'no-store' };
    const http = { get: vi.fn(() => of({ status, body: { status, data: value }, headers })),
      put: vi.fn(() => of({ status, body: { status, data: result }, headers })) };
    return { client: new DeviceV2ManagementService(http as any), http };
  }
  it('uses only the V2 metadata route and verifies the exact next revision/target', async () => {
    const f = harness();
    await expect(f.client.getDisplayMetadataV2('device_a')).resolves.toEqual(value);
    await expect(f.client.saveDisplayMetadataV2(value)).resolves.toEqual({ ...value, revision: 3 });
    expect(f.http.put.mock.calls[0]).toEqual([API.DEVICE_V2.DISPLAY_METADATA('device_a'),
      { expectedRevision: 2, name: '客厅灯', capabilities: value.capabilities }, { observe: 'response' }]);
    expect(isGatewayUrl(API.DEVICE_V2.DISPLAY_METADATA('device_a'))).toBe(true);
  });
  it('rejects malformed writes before HTTP and inconsistent save receipts without fallback/retry', async () => {
    const f = harness();
    await expect(f.client.saveDisplayMetadataV2({ ...value, revision: -1 })).rejects.toThrow();
    expect(f.http.put).not.toHaveBeenCalled();
    for (const result of [{ ...value }, { ...value, revision: 3, name: 'other' },
      { ...value, revision: 3, logicalDeviceId: 'other' }, { ...value, revision: 3, capabilities: [] }]) {
      const h = harness(result); await expect(h.client.saveDisplayMetadataV2(value)).rejects.toThrow();
      expect(h.http.put).toHaveBeenCalledTimes(1);
    }
  });
  it.each(['read', 'write'])('ends a stalled metadata %s and releases its HTTP subscription once', async operation => {
    vi.useFakeTimers();
    const stalled = new Subject<never>();
    const request = vi.fn(() => stalled);
    try {
      const client = new DeviceV2ManagementService({ get: request, put: request } as any);
      const pending = operation === 'read' ? client.getDisplayMetadataV2(value.logicalDeviceId) : client.saveDisplayMetadataV2(value);
      const result = pending.catch(error => error.name);
      await vi.advanceTimersByTimeAsync(15_001);
      expect(stalled.observed).toBe(false);
      expect(await result).toBe('TimeoutError');
      expect(request).toHaveBeenCalledOnce();
    } finally { stalled.complete(); vi.useRealTimers(); }
  });
});

describe('AR-4l identity prerequisite HTTP does not opt in to auth replay', () => {
  it('marks Admin, Key and instance reads as no-auth-replay without changing their wire body', async () => {
    const id = 'device_11111111-1111-4111-8111-111111111111';
    const context = { logicalDeviceId: id, credentialVersion: 1, locator: 'AQEBAQEBAQEBAQEBAQEBAQ' };
    const http = { get: vi.fn((_url: string, _options: any) => of({ status: 200, headers: { get: () => 'private, no-store' },
      body: { status: 200, data: { record: null } } })),
      post: vi.fn((_url: string, _body: unknown, _options: unknown) => of({ status: 200,
        headers: { get: () => 'private, no-store' }, body: { status: 200, data: context } })) };
    const service = new DeviceV2ManagementService(http as any);
    await service.getDirectAdminV2(id); await service.revealDeviceKeyV2(context);
    await service.resolveDeviceInstanceV2(new Uint8Array(16).fill(1));
    expect(http.get.mock.calls[0][1].context.get(GATEWAY_NO_AUTH_REPLAY)).toBe(true);
    for (const call of http.post.mock.calls) expect((call[2] as any).context.get(GATEWAY_NO_AUTH_REPLAY)).toBe(true);
    expect(http.post.mock.calls[0][1]).toEqual({});
    expect(http.post.mock.calls[1][1]).toEqual({ deviceInstanceId: context.locator });
  });
});

describe('Device V2 exact owner state lookup', () => {
  const id = 'device_11111111-1111-4111-8111-111111111111';
  it('accepts only a 200 exact owner state, never absence or an arbitrary response as deletion', async () => {
    for (const state of ['active', 'deleted', null, 'revoked']) {
      const http = { get: vi.fn(() => of({ status: 200, body: { status: 200, data: { logicalDeviceId: id, state } } })) };
      const result = new DeviceV2ManagementService(http as any).readDeviceStateV2(id);
      if (state === 'active' || state === 'deleted') await expect(result).resolves.toBe(state);
      else await expect(result).rejects.toThrow();
    }
    for (const value of [{ status: 404, data: { logicalDeviceId: id, state: 'deleted' } },
      { status: 200, data: { logicalDeviceId: 'other', state: 'deleted' } }]) {
      const http = { get: vi.fn(() => of({ status: value.status, body: value })) };
      await expect(new DeviceV2ManagementService(http as any).readDeviceStateV2(id)).rejects.toThrow();
    }
  });
});

describe('Device V2 fresh reconfigure context owner read', () => {
  const id = 'device_11111111-1111-4111-8111-111111111111';
  const locator = base64UrlEncode(new Uint8Array(16).fill(1));
  const context = { logicalDeviceId: id, credentialVersion: 1, locator };
  const value = { ...context, state: 'active', cloudEnabled: true,
    name: 'Device', deviceKey: 'never-return', controllerSecret: 'never-return' };
  const headers = { 'Cache-Control': 'private, no-store' };
  const url = () => API.DEVICE_V2.DETAIL(id);
  let service: DeviceV2ManagementService, http: HttpTestingController;
  let data: { auth: any; sessionEpoch: number; authDataChanged: Subject<void>; replaceAuthData: ReturnType<typeof vi.fn> };
  let nav: { navigateRoot: ReturnType<typeof vi.fn> };
  const read = (target = id, signal = new AbortController().signal) => service.readDeviceContextV2(target, signal);

  beforeEach(() => {
    data = { auth: { uuid: 'owner', tokenType: 'Bearer', accessToken: 'access-test', refreshToken: 'refresh-test' }, sessionEpoch: 1,
      authDataChanged: new Subject<void>(), replaceAuthData: vi.fn() };
    const { auth, sessionEpoch } = data;
    bindAuthSessionScope(auth, captureAuthSessionScope(), () => data.auth === auth && data.sessionEpoch === sessionEpoch);
    nav = { navigateRoot: vi.fn() };
    TestBed.configureTestingModule({ providers: [provideHttpClient(withInterceptorsFromDi()), provideHttpClientTesting(),
      { provide: HTTP_INTERCEPTORS, useClass: ServerInterceptor, multi: true },
      { provide: DataService, useValue: data }, { provide: NavController, useValue: nav }] });
    service = TestBed.inject(DeviceV2ManagementService); http = TestBed.inject(HttpTestingController);
  });
  afterEach(() => { http.verify(); TestBed.resetTestingModule(); vi.useRealTimers(); vi.restoreAllMocks(); });

  it('projects one fresh exact owner GET to only the three public context fields', async () => {
    const promise = read(), request = http.expectOne(url());
    expect(request.request.method).toBe('GET'); expect(request.request.body).toBeNull();
    expect(request.request.params.keys()).toEqual([]);
    expect(request.request.headers.get('Authorization')).toBe('Bearer access-test');
    expect(request.request.headers.get('X-Request-ID')).toBeTruthy();
    expect(request.request.context.get(GATEWAY_NO_AUTH_REPLAY)).toBe(true);
    expect(isGatewayUrl(url())).toBe(true);
    request.flush({ status: 200, data: value }, { headers });
    await expect(promise).resolves.toEqual(context);
    http.expectNone(API.DEVICE_V2.LIST); http.expectNone(() => true);
  });

  it('accepts the uint32 upper version bound and never caches a later explicit read', async () => {
    for (const credentialVersion of [0xffffffff, 2]) {
      const promise = read();
      http.expectOne(url()).flush({ status: 200, data: { ...value, credentialVersion } }, { headers });
      await expect(promise).resolves.toEqual({ ...context, credentialVersion });
    }
    http.expectNone(() => true);
  });

  it('uses cancellation without requiring the newer throwIfAborted method', async () => {
    const controller = new AbortController();
    Object.defineProperty(controller.signal, 'throwIfAborted', { value: undefined });
    const promise = read(id, controller.signal).catch(error => error);
    const requests = http.match(url());
    requests[0]?.flush({ status: 200, data: value }, { headers });
    await expect(promise).resolves.toEqual(context);
    expect(requests).toHaveLength(1);
  });

  it('rejects a wrong status, envelope or freshness contract without follow-up requests', async () => {
    for (const candidate of [
      { status: 201, body: { status: 201, data: value }, cache: 'no-store' },
      { status: 200, body: { status: 201, data: value }, cache: 'no-store' },
      { status: 200, body: { status: 200, data: value }, cache: 'private, max-age=0' },
      { status: 200, body: { status: 200, data: value }, cache: '' },
      { status: 200, body: { status: 200, data: null }, cache: 'no-store' },
      { status: 200, body: value, cache: 'no-store' },
    ]) {
      const promise = read(), rejected = expect(promise).rejects.toThrow();
      http.expectOne(url()).flush(candidate.body, { status: candidate.status, statusText: 'OK',
        headers: { 'Cache-Control': candidate.cache } });
      await rejected; http.expectNone(() => true);
    }
  });

  it('requires the exact active cloud-enabled device, canonical nonzero locator and integer version', async () => {
    for (const patch of [
      { logicalDeviceId: 'device_22222222-2222-4222-8222-222222222222' },
      { state: 'deleted' }, { state: undefined }, { cloudEnabled: false }, { cloudEnabled: 'true' },
      { credentialVersion: 0 }, { credentialVersion: -1 }, { credentialVersion: 1.5 },
      { credentialVersion: '1' }, { credentialVersion: 0x100000000 },
      { locator: '' }, { locator: locator + '==' }, { locator: locator.slice(0, -1) + 'R' },
      { locator: base64UrlEncode(new Uint8Array(16)) },
      { locator: base64UrlEncode(new Uint8Array(15).fill(1)) },
    ]) {
      const promise = read(), rejected = expect(promise).rejects.toThrow();
      http.expectOne(url()).flush({ status: 200, data: { ...value, ...patch } }, { headers });
      await rejected; http.expectNone(() => true);
    }
  });

  it.each([[401, 'AUTH_TOKEN_EXPIRED'], [403, 'DEVICE_ACCESS_DENIED'], [404, 'DEVICE_NOT_FOUND'],
    [429, 'RATE_LIMIT_EXCEEDED'], [503, 'SERVICE_UNAVAILABLE']])(
    'preserves HTTP %s without credential refresh, replay or account change', async (status, code) => {
      const promise = read(), rejected = expect(promise).rejects.toMatchObject({ httpStatus: status, code });
      http.expectOne(url()).flush({ status, errorCode: code }, { status: Number(status), statusText: 'Rejected' });
      await rejected; http.expectNone(API.AUTH.REFRESH); http.expectNone(() => true);
      expect(data.replaceAuthData).not.toHaveBeenCalled(); expect(nav.navigateRoot).not.toHaveBeenCalled();
      expect(data.auth.accessToken).toBe('access-test');
    });

  it('rejects invalid IDs and an already cancelled read before HTTP', async () => {
    for (const target of ['', 'a/b', ' ' + id]) await expect(read(target)).rejects.toThrow();
    const controller = new AbortController(); controller.abort();
    await expect(read(id, controller.signal)).rejects.toThrow(); http.expectNone(() => true);
  });

  it('unsubscribes a pending read on cancellation without another HTTP call', async () => {
    const controller = new AbortController(), promise = read(id, controller.signal);
    const rejected = expect(promise).rejects.toThrow(), request = http.expectOne(url());
    controller.abort(); await rejected; expect(request.cancelled).toBe(true); http.expectNone(() => true);
  });

  it('cancels the single request at its 15-second deadline without retry', async () => {
    vi.useFakeTimers();
    const promise = read(), rejected = expect(promise).rejects.toThrow();
    const request = http.expectOne(url());
    await vi.advanceTimersByTimeAsync(14999); expect(request.cancelled).toBe(false);
    await vi.advanceTimersByTimeAsync(1); await rejected;
    expect(request.cancelled).toBe(true); http.expectNone(() => true);
  });
});

describe('Device V2 removal contract', () => {
  const id = 'device_11111111-1111-4111-8111-111111111111';
  const body = (pending = true) => ({ status: pending ? 202 : 200, data: {
    logicalDeviceId: id, state: 'deleted', deletedAt: 1234, cloudAuthorization: 'revoked',
    brokerCleanupPending: pending, realtimeRefreshPending: false, localAccess: 'not_confirmed',
  } });
  function service(value: any, status = value?.status) {
    const http = { delete: vi.fn((_url: string, _options: unknown) => of({ status, body: value })) };
    return { client: new DeviceV2ManagementService(http as any), http };
  }
  it('distinguishes accepted cleanup from completed cloud cleanup, never local reset', async () => {
    for (const pending of [true, false]) {
      const value = body(pending), { client, http } = service(value);
      expect(await client.deleteDeviceV2(id)).toEqual(value);
      expect(http.delete.mock.calls[0][0]).toContain(id);
    }
  });
  it('rejects empty, wrong-target, false-complete and malformed deletion receipts', async () => {
    const invalid = [null, { ...body(), status: 200 },
      { ...body(), data: { ...body().data, logicalDeviceId: id + '-other' } },
      { ...body(), data: { ...body().data, localAccess: 'cleared' } },
      { ...body(), data: { ...body().data, cloudAuthorization: 'active' } },
      { ...body(), data: { ...body().data, deletedAt: -1 } },
      { ...body(), data: { ...body().data, brokerCleanupPending: 'yes' } }];
    for (const value of invalid) await expect(service(value).client.deleteDeviceV2(id)).rejects.toThrow();
    await expect(service(body(), 204).client.deleteDeviceV2(id)).rejects.toThrow();
  });
});

describe('Direct Admin metadata contract', () => {
  const id = 'device_11111111-1111-4111-8111-111111111111';
  const controller = new Uint8Array(16).fill(1), fingerprint = new Uint8Array(32).fill(2);
  const record = { logicalDeviceId: id, accessEpoch: 1, credentialVersion: 1,
    controllerId: base64UrlEncode(controller), replayed: false };
  function harness(data: any, status = 201, cache = 'no-store') {
    const result = { status, body: { status, data }, headers: { get: () => cache } };
    const http = { put: vi.fn(() => of(result)), patch: vi.fn(() => of(result)), get: vi.fn(() => of(result)) };
    return { client: new DeviceV2ManagementService(http as any), http };
  }
  it('uses the account gateway route and sends only the three non-secret metadata fields', async () => {
    const h = harness(record);
    await h.client.registerDirectAdminV2(id, controller, fingerprint);
    expect(isGatewayUrl(API.DEVICE_V2.DIRECT_ADMIN(id))).toBe(true);
    const [url, body] = h.http.put.mock.calls[0] as unknown as [string, object];
    expect(url).toBe(API.DEVICE_V2.DIRECT_ADMIN(id));
    expect(body).toEqual({ controllerId: base64UrlEncode(controller), credentialVersion: 1,
      fingerprint: base64UrlEncode(fingerprint) });
    await expect(harness({ ...record, replayed: true }, 200).client.registerDirectAdminV2(id, controller, fingerprint))
      .resolves.toMatchObject({ replayed: true });
  });
  it('validates no-store, exact context and create/replay status', async () => {
    for (const value of [null, { ...record, accessEpoch: 0 }, { ...record, controllerId: 'bad' },
      { ...record, logicalDeviceId: 'other' }, { ...record, credentialVersion: 2 }, { ...record, replayed: true }]) {
      await expect(harness(value).client.registerDirectAdminV2(id, controller, fingerprint)).rejects.toThrow();
    }
    await expect(harness(record, 201, 'public').client.registerDirectAdminV2(id, controller, fingerprint)).rejects.toThrow();
    await expect(harness(record).client.registerDirectAdminV2(id, new Uint8Array(16), fingerprint)).rejects.toThrow();
  });
  it('reads nullable owner metadata, never treats malformed or unavailable reads as empty', async () => {
    await expect(harness({ record }, 200).client.getDirectAdminV2(id)).resolves.toMatchObject({ logicalDeviceId: id });
    await expect(harness({ record: null }, 200).client.getDirectAdminV2(id)).resolves.toBeNull();
    await expect(harness({}, 200).client.getDirectAdminV2(id)).rejects.toThrow();
    await expect(harness({ record: null }, 201).client.getDirectAdminV2(id)).rejects.toThrow();
    await expect(harness({ record: null }, 200, 'public').client.getDirectAdminV2(id)).rejects.toThrow();
  });
  const reset = () => ({ operationId: base64UrlEncode(new Uint8Array(16).fill(3)),
    deviceInstanceId: base64UrlEncode(new Uint8Array(16).fill(4)), expectedAccessEpoch: 1,
    expectedControllerId: base64UrlEncode(new Uint8Array(16).fill(5)), cloudCredentialVersion: 2,
    controllerId: record.controllerId, credentialVersion: 1 as const, fingerprint: base64UrlEncode(fingerprint) });
  it('replaces only by explicit CAS metadata and strips any extra secret fields', async () => {
    const h = harness({ ...record, accessEpoch: 2 });
    await h.client.resetDirectAdminV2(id, { ...reset(), controllerSecret: 'never-send' } as any);
    const [url, body] = h.http.patch.mock.calls[0] as unknown as [string, object];
    expect(url).toBe(API.DEVICE_V2.DIRECT_ADMIN(id));
    expect(body).toEqual(reset());
    expect(h.http.put).not.toHaveBeenCalled();
    await expect(harness({ ...record, accessEpoch: 2, replayed: true }, 200).client.resetDirectAdminV2(id, reset()))
      .resolves.toMatchObject({ accessEpoch: 2, replayed: true });
  });
  it('rejects exhausted/stale generations and invalid reset identifiers before HTTP', async () => {
    for (const patch of [{ operationId: 'invalid' }, { deviceInstanceId: base64UrlEncode(new Uint8Array(16)) },
      { expectedControllerId: record.controllerId }, { expectedAccessEpoch: 0xffffffff },
      { expectedAccessEpoch: 0 }, { cloudCredentialVersion: 1 }, { cloudCredentialVersion: 0x100000000 },
      { credentialVersion: 2 }]) {
      const h = harness({ ...record, accessEpoch: 2 });
      await expect(h.client.resetDirectAdminV2(id, { ...reset(), ...patch } as any)).rejects.toThrow();
      expect(h.http.patch).not.toHaveBeenCalled();
    }
  });
  it('requires the exact next epoch, owner target and response replay semantics', async () => {
    for (const data of [record, { ...record, accessEpoch: 3 }, { ...record, accessEpoch: 2, logicalDeviceId: 'other' },
      { ...record, accessEpoch: 2, replayed: true }]) {
      await expect(harness(data).client.resetDirectAdminV2(id, reset())).rejects.toThrow();
    }
    await expect(harness({ ...record, accessEpoch: 2 }, 201, 'public').client.resetDirectAdminV2(id, reset())).rejects.toThrow();
  });
});
