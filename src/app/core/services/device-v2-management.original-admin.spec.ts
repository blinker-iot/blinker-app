import { HTTP_INTERCEPTORS, provideHttpClient, withInterceptorsFromDi } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { NavController } from '@ionic/angular/standalone';
import { Subject } from 'rxjs';

import { API, isGatewayUrl } from '../../configs/api.config';
import { getServiceRegion } from '../../configs/service-region.config';
import { base64UrlEncode } from '../device-v2/ble-direct/wire';
import { GATEWAY_NO_AUTH_REPLAY, GATEWAY_TASK_SNAPSHOT_RENEW, ServerInterceptor } from '../injectable/server.interceptor';
import type { DeviceKeyContext } from '../model/response.model';
import { bindAuthSessionScope, captureAuthSessionScope } from './auth-session-scope';
import { DataService } from './data.service';
import { DeviceV2ManagementService } from './device-v2-management.service';

describe('original Admin on an existing device card through the account gateway', () => {
  const id = 'device_11111111-1111-4111-8111-111111111111';
  const other = 'device_22222222-2222-4222-8222-222222222222';
  const bytes = (size: number, value: number) => new Uint8Array(size).fill(value);
  const instance = bytes(16, 2), controllerId = bytes(16, 3), fingerprint = bytes(32, 4);
  const locator = base64UrlEncode(bytes(16, 1));
  const context = { logicalDeviceId: id, locator, credentialVersion: 0xffffffff };
  const registration = { controllerId, fingerprint };
  const match = { deviceInstanceId: base64UrlEncode(instance), locator, cloudCredentialVersion: context.credentialVersion };
  const eligible = { logicalDeviceId: id, eligible: true, ...match };
  const registered = { logicalDeviceId: id, controllerId: base64UrlEncode(controllerId), accessEpoch: 1,
    credentialVersion: 1, replayed: false };
  const headers = { 'Cache-Control': 'private, NO-STORE' };
  const url = API.DEVICE_V2.ORIGINAL_ADMIN(id);
  const sentinel = 'synthetic-secret-must-not-travel';
  type Action = 'check' | 'register';
  let service: DeviceV2ManagementService, http: HttpTestingController;
  let data: { auth: any; sessionEpoch: number; authDataChanged: Subject<void>; replaceAuthData: ReturnType<typeof vi.fn> };
  let nav: { navigateRoot: ReturnType<typeof vi.fn> };

  beforeEach(() => {
    data = { auth: { uuid: 'owner', tokenType: 'Bearer', accessToken: 'access-test', refreshToken: 'refresh-test' },
      sessionEpoch: 1, authDataChanged: new Subject<void>(), replaceAuthData: vi.fn() };
    const { auth, sessionEpoch } = data;
    bindAuthSessionScope(auth, captureAuthSessionScope(), () => data.auth === auth && data.sessionEpoch === sessionEpoch);
    nav = { navigateRoot: vi.fn() };
    TestBed.configureTestingModule({ providers: [provideHttpClient(withInterceptorsFromDi()), provideHttpClientTesting(),
      { provide: HTTP_INTERCEPTORS, useClass: ServerInterceptor, multi: true },
      { provide: DataService, useValue: data }, { provide: NavController, useValue: nav }] });
    service = TestBed.inject(DeviceV2ManagementService);
    http = TestBed.inject(HttpTestingController);
  });

  afterEach(() => {
    http.verify();
    TestBed.resetTestingModule();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function send(action: Action) {
    const card = { ...context, deviceKey: sentinel, accessToken: sentinel };
    const pending = { ...registration, controllerSecret: sentinel, credentialVersion: 8, accessEpoch: 8 };
    return service.originalAdminV2(card, instance, action === 'register' ? pending : undefined);
  }

  function singlePost(action: Action) {
    const req = http.expectOne(url);
    expect(req.request.method).toBe('POST');
    expect(req.request.urlWithParams).toBe(url);
    expect(req.request.params.keys()).toEqual([]);
    expect(req.request.headers.get('Authorization')).toBe('Bearer access-test');
    expect(req.request.headers.get('x-region')).toBe(getServiceRegion());
    expect(req.request.headers.get('X-Request-ID')).toBeTruthy();
    expect(req.request.context.get(GATEWAY_NO_AUTH_REPLAY)).toBe(true);
    expect(req.request.context.get(GATEWAY_TASK_SNAPSHOT_RENEW)).toBe('');
    expect(req.request.body).toStrictEqual(action === 'check' ? { ...match, action } : {
      ...match, action, controllerId: registered.controllerId, credentialVersion: 1, fingerprint: base64UrlEncode(fingerprint),
    });
    const wire = [req.request.urlWithParams, req.request.serializeBody(),
      ...req.request.headers.keys().map(key => req.request.headers.getAll(key))];
    expect(JSON.stringify(wire)).not.toContain(sentinel);
    expect(JSON.stringify(wire)).not.toContain('refresh-test');
    return req;
  }

  it('recognizes the exact account path and rejects lookalikes, BLE cards and added query data', () => {
    expect(url).toBe(API.BASE_URL + '/api/v2/devices/' + id + '/direct-admin:bootstrap');
    expect(isGatewayUrl(url)).toBe(true);
    for (const invalid of [url + '?retry=1', url + '#part', url + '/', url + '/next',
      url.replace('direct-admin:bootstrap', 'direct-admin%3Abootstrap'), 'https://other.invalid/' + url,
      ...['ble_' + locator, 'device_invalid', id + '/extra', ' ' + id].map(API.DEVICE_V2.ORIGINAL_ADMIN)]) {
      expect(isGatewayUrl(invalid)).toBe(false);
    }
  });

  for (const action of ['check', 'register'] as const) {
    const status = action === 'register' ? 201 : 200;
    const receipt = action === 'register' ? registered : eligible;
    const options = { status, statusText: 'OK', headers };

    it(action + ' sends exactly the public fields and returns no response material', async () => {
      const result = send(action);
      singlePost(action).flush({ status, data: { ...receipt, deviceKey: sentinel, controllerSecret: sentinel } }, options);
      await expect(result).resolves.toBeUndefined();
      http.expectNone(() => true);
    });

    it(action + ' rejects another card, invalid receipts and stale or mismatched response envelopes', async () => {
      const wrong = action === 'register' ? [
        { replayed: true }, { replayed: undefined }, { replayed: 0 }, { controllerId: base64UrlEncode(instance) },
        { accessEpoch: 2 }, { accessEpoch: '1' }, { credentialVersion: 2 }, { credentialVersion: '1' },
      ] : [
        { eligible: false }, { eligible: 1 }, { deviceInstanceId: registered.controllerId },
        { cloudCredentialVersion: 1 }, { cloudCredentialVersion: String(context.credentialVersion) },
        { locator: base64UrlEncode(instance) },
      ];
      for (const change of [{ logicalDeviceId: other }, ...wrong]) {
        const rejected = expect(send(action)).rejects.toThrow('DIRECT_ADMIN_RESPONSE_INVALID');
        singlePost(action).flush({ status, data: { ...receipt, ...change, deviceKey: sentinel } }, options);
        await rejected;
        http.expectNone(() => true);
      }
      const otherStatus = status === 201 ? 200 : 201;
      for (const sample of [
        { body: { status: otherStatus, data: receipt }, httpStatus: otherStatus, cache: 'no-store' },
        { body: { status: otherStatus, data: receipt }, httpStatus: status, cache: 'no-store' },
        { body: { status, data: null }, httpStatus: status, cache: 'no-store' },
        { body: receipt, httpStatus: status, cache: 'no-store' },
        { body: { status, data: receipt }, httpStatus: status, cache: 'private, max-age=0' },
        { body: { status, data: receipt }, httpStatus: status, cache: 'no-store-extra' },
        { body: { status, data: receipt }, httpStatus: status, cache: '' },
      ]) {
        const rejected = expect(send(action)).rejects.toThrow();
        singlePost(action).flush(sample.body, { status: sample.httpStatus, statusText: 'OK',
          headers: { 'Cache-Control': sample.cache } });
        await rejected;
        http.expectNone(() => true);
      }
    });

    it(action + ' does not refresh, replay, fall back to PUT or change the account on rejection', async () => {
      for (const [httpStatus, code] of [[401, 'AUTH_TOKEN_EXPIRED'], [409, 'FIRST_ADMIN_CONFLICT']] as const) {
        const rejected = expect(send(action)).rejects.toMatchObject({ httpStatus, code });
        singlePost(action).flush({ status: httpStatus, errorCode: code }, { status: httpStatus, statusText: 'Rejected' });
        http.expectNone(API.AUTH.REFRESH);
        http.expectNone(API.DEVICE_V2.DIRECT_ADMIN(id));
        await rejected;
        http.expectNone(() => true);
        expect(data.replaceAuthData).not.toHaveBeenCalled();
        expect(nav.navigateRoot).not.toHaveBeenCalled();
        expect(data.auth.accessToken).toBe('access-test');
      }
    });

    it(action + ' rejects a valid but late receipt from a previous account session', async () => {
      const rejected = expect(send(action)).rejects.toMatchObject({ code: 'AUTH_SESSION_CHANGED' });
      const req = singlePost(action);
      data.sessionEpoch++;
      req.flush({ status, data: receipt }, options);
      await rejected;
      http.expectNone(() => true);
    });
  }

  it('cancels an unresolved registration at 15 seconds and never dispatches another request', async () => {
    vi.useFakeTimers();
    const rejected = expect(send('register')).rejects.toThrow();
    const req = singlePost('register');
    await vi.advanceTimersByTimeAsync(14999);
    expect(req.cancelled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await rejected;
    expect(req.cancelled).toBe(true);
    http.expectNone(() => true);
  });

  it('checks the cloud identity, canonical locator and uint32 version before sending', async () => {
    for (const patch of [
      { logicalDeviceId: 'ble_' + locator }, { logicalDeviceId: id + '/next' }, { logicalDeviceId: ' ' + id },
      { locator: '' }, { locator: locator + '==' }, { locator: locator.slice(0, -1) + 'R' },
      { locator: base64UrlEncode(bytes(16, 0)) }, { locator: base64UrlEncode(bytes(15, 1)) },
      ...[0, -1, 1.5, '1', 0x100000000].map(credentialVersion => ({ credentialVersion })),
    ]) {
      await expect(service.originalAdminV2({ ...context, ...patch } as DeviceKeyContext, instance)).rejects.toThrow();
    }
    http.expectNone(() => true);
  });

  it('does not coerce identity objects or treat a malformed registration as a check', async () => {
    for (const patch of [{ logicalDeviceId: { toString: () => id } }, { locator: { toString: () => locator } }]) {
      const invalid = { ...context, ...patch } as unknown as DeviceKeyContext;
      await expect(service.originalAdminV2(invalid, instance)).rejects.toThrow('DIRECT_ADMIN_INVALID');
    }
    for (const invalid of [null, false, 0, '', {}, { controllerId }, { fingerprint }]) {
      await expect(service.originalAdminV2(context, instance, invalid as unknown as typeof registration))
        .rejects.toThrow('DIRECT_ADMIN_INVALID');
    }
    http.expectNone(() => true);
  });

  it('rejects non-byte, wrong-size or zero-valued instance, controller and fingerprint inputs locally', async () => {
    const invalid = (length: number) => [null, [], Array(length).fill(1), bytes(length, 0),
      bytes(length - 1, 1), bytes(length + 1, 1), new Uint16Array(length).fill(1)];
    for (const field of ['instance', 'controllerId', 'fingerprint'] as const) {
      for (const value of invalid(field === 'fingerprint' ? 32 : 16)) {
        const target = field === 'instance' ? value as Uint8Array : instance;
        const candidate = field === 'instance' ? undefined : { ...registration, [field]: value };
        await expect(service.originalAdminV2(context, target, candidate)).rejects.toThrow();
      }
    }
    http.expectNone(() => true);
  });
});
