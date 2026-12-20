import '@angular/compiler';
import { HttpClient, HttpErrorResponse, HttpRequest, HttpResponse, HttpHeaders } from '@angular/common/http';
import { of, throwError } from 'rxjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Capacitor } from '@capacitor/core';
import { environment } from '../../../environments/environment';
import { API } from '../../configs/api.config';
import { getServiceRegion } from '../../configs/service-region.config';
import { GATEWAY_NO_AUTH_REPLAY, ServerInterceptor } from '../injectable/server.interceptor';
import { HttpRegistrationBindingApi } from '../device-v2/registration-binding-api';
import { DataService } from './data.service';
import { bindAuthSessionScope, captureAuthSessionScope } from './auth-session-scope';

const labBuild = {
  production: true, labOtaEnabled: true, labRegistrationDirectory: true,
  gatewayBaseUrl: 'http://192.168.0.195:17000',
};
const original = Object.keys(labBuild).map(key => [key, Object.getOwnPropertyDescriptor(environment, key)] as const);

const id = 'device_11111111-1111-4111-8111-111111111111';
function fixture(unauthorized = false, cacheControl = 'private, no-store', url?: string, redirected = false) {
  const data = new DataService();
  (data as any)._auth = { uuid: 'synthetic-owner', accessToken: 'synthetic-access', refreshToken: 'synthetic-refresh' };
  bindAuthSessionScope(data.auth!, captureAuthSessionScope(), () => true);
  const requests: HttpRequest<unknown>[] = [];
  const backend = { handle: vi.fn((request: HttpRequest<unknown>) => {
    requests.push(request);
    return unauthorized ? throwError(() => new HttpErrorResponse({ status: 401, error: { errorCode: 'UNAUTHORIZED' } }))
      : of(new HttpResponse({ status: 200, headers: new HttpHeaders({ 'Cache-Control': cacheControl }), url, redirected,
        body: { status: 200, data: { contract: 'access-registration-binding-read-v1', logicalDeviceId: id,
          observedAtUtc: '2026-11-24T08:00:00.000Z', state: 'unbound', binding: null } } }));
  }) };
  const interceptor = new ServerInterceptor(backend as any, { navigateRoot: vi.fn() } as any, data);
  const http = new HttpClient({ handle: request => interceptor.intercept(request, backend) });
  return { api: new HttpRegistrationBindingApi(http), requests, backend };
}

describe('registration binding normal account HTTP chain', () => {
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
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });
  it('sends the exact GET through the real Bearer, region and request-id interceptor', async () => {
    const h = fixture();
    expect((await h.api.read(id, new AbortController().signal)).state).toBe('unbound');
    expect(h.requests).toHaveLength(1);
    const request = h.requests[0];
    expect(request.method).toBe('GET'); expect(request.body).toBeNull();
    expect(request.url).toBe(API.DEVICE_V2.REGISTRATION_BINDING(id));
    expect(request.headers.get('Authorization')).toBe('Bearer synthetic-access');
    expect(request.headers.get('x-region')).toBe(getServiceRegion());
    expect(request.headers.get('X-Request-ID')).toBeTruthy();
    expect(request.context.get(GATEWAY_NO_AUTH_REPLAY)).toBe(true);
    expect(request.params.keys()).toEqual([]);
  });

  it('rejects 401 without refreshing, replaying or changing the read into a write', async () => {
    const h = fixture(true);
    await expect(h.api.read(id, new AbortController().signal)).rejects.toBeDefined();
    expect(h.backend.handle).toHaveBeenCalledTimes(1);
    expect(h.requests.every(request => request.method === 'GET')).toBe(true);
  });

  it('rejects a cacheable binding response even after normal account authentication', async () => {
    const h = fixture(false, 'public, max-age=60');
    await expect(h.api.read(id, new AbortController().signal)).rejects.toThrow('REGISTRATION_BINDING_READ_INVALID');
    expect(h.backend.handle).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['https://other.invalid/api/v2/devices/' + id + '/registration-binding', false],
    [API.DEVICE_V2.REGISTRATION_BINDING(id), true],
  ] as const)('rejects a binding supplied by an unexpected endpoint or redirect (%s)', async (url, redirected) => {
    const h = fixture(false, 'private, no-store', url, redirected);
    await expect(h.api.read(id, new AbortController().signal)).rejects.toThrow('REGISTRATION_BINDING_READ_INVALID');
    expect(h.backend.handle).toHaveBeenCalledTimes(1);
  });
});
