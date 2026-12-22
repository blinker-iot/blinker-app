import { HTTP_INTERCEPTORS, HttpBackend, HttpClient, provideHttpClient, withInterceptorsFromDi } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { SecureStorage } from '@aparajita/capacitor-secure-storage';
import { Capacitor } from '@capacitor/core';
import { NavController } from '@ionic/angular/standalone';
import { firstValueFrom } from 'rxjs';
import { API } from '../../configs/api.config';
import { DataService } from '../services/data.service';
import { UserService } from '../services/user.service';
import { NoticeService } from '../services/notice.service';
import { ServerInterceptor } from './server.interceptor';

vi.mock('@aparajita/capacitor-secure-storage', () => ({
  SecureStorage: { setKeyPrefix: vi.fn(), get: vi.fn(), set: vi.fn(), remove: vi.fn() },
}));

describe('Native refresh persistence across HTTP requests and cold starts', () => {
  const old = { uuid: 'owner', accessToken: 'access-a', refreshToken: 'refresh-a', tokenType: 'bearer' };
  const pair = { accessToken: 'access-b', refreshToken: 'refresh-b', tokenType: 'bearer' };
  const rotated = { status: 200, data: { access_token: pair.accessToken, refresh_token: pair.refreshToken } };
  const unauthorized = { status: 401, statusText: 'Unauthorized' };
  const write = vi.mocked(SecureStorage.set);
  let stored: Record<string, unknown> | null;
  let data: DataService;
  let http: HttpClient;
  let backend: HttpTestingController;
  const navigateRoot = vi.fn();

  beforeEach(async () => {
    localStorage.clear();
    sessionStorage.clear();
    vi.clearAllMocks();
    vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(true);
    vi.mocked(SecureStorage.setKeyPrefix).mockResolvedValue(undefined);
    vi.mocked(SecureStorage.get).mockImplementation(async () => stored as any);
    vi.mocked(SecureStorage.remove).mockImplementation(async () => { stored = null; return true; });
    write.mockReset().mockImplementation(async (_key, value) => { stored = structuredClone(value as any); });
    (ServerInterceptor as any).ctorParameters = () => [
      { type: HttpBackend }, { type: NavController }, { type: DataService },
    ];
    TestBed.configureTestingModule({
      providers: [DataService, UserService, { provide: NoticeService, useValue: { hideLoading: vi.fn() } },
        { provide: NavController, useValue: { navigateRoot } },
        { provide: HTTP_INTERCEPTORS, useClass: ServerInterceptor, multi: true },
        provideHttpClient(withInterceptorsFromDi()), provideHttpClientTesting()],
    });
    stored = { ...old, authority: API.BASE_URL, region: 'China' };
    data = TestBed.inject(DataService);
    http = TestBed.inject(HttpClient);
    backend = TestBed.inject(HttpTestingController);
    await data.init();
    expect(data.isAuthCommitted).toBe(true);
  });

  afterEach(() => {
    vi.useRealTimers();
    backend.verify();
    vi.restoreAllMocks();
    localStorage.clear();
    sessionStorage.clear();
  });

  const read = () => firstValueFrom(http.get(API.AUTH.ME)).catch(error => error);
  const inventory = () => ({
    me: backend.expectOne(API.AUTH.ME), list: backend.expectOne(API.DEVICE_V2.LIST),
    shares: backend.expectOne(API.DEVICE_V2.RECEIVED_SHARES), regions: backend.expectOne(API.ACCOUNT.REGIONS),
  });
  function finishInventory(requests: ReturnType<typeof inventory>) {
    requests.me.flush({ data: { id: old.uuid, nickname: 'Owner' } });
    requests.list.flush({ data: { devices: [{ logicalDeviceId: 'ble_one', name: 'Sensor',
      deviceType: 'ble', cloudEnabled: true, state: 'active' }] } });
    requests.shares.flush({ status: 200, data: { devices: [] } });
    requests.regions.flush({ data: { revision: 0, order: [], rooms: {} } });
  }

  it('lets four cold inventory reads finish one slow shared renewal and retry with independent budgets', async () => {
    vi.useFakeTimers();
    const loading = TestBed.inject(UserService).getAllInfo();
    const initial = inventory();
    await vi.advanceTimersByTimeAsync(5_000);
    for (const req of Object.values(initial)) req.flush({}, unauthorized);
    const renewal = backend.expectOne(API.AUTH.REFRESH);
    await vi.advanceTimersByTimeAsync(10_000);
    renewal.flush(rotated);
    await vi.advanceTimersByTimeAsync(5_000);
    const retried = inventory();
    for (const req of Object.values(retried)) {
      expect(req.request.method).toBe('GET');
      expect(req.request.headers.get('Authorization')).toBe('Bearer access-b');
      expect(req.cancelled).toBe(false);
    }
    finishInventory(retried);
    await expect(loading).resolves.toBe(true);
    expect(data.userLoadError.value).toBeNull();
    expect(data.deviceLoadError.value).toBeNull();
    expect(data.device.list).toEqual(['ble_one']);
    expect(write).toHaveBeenCalledTimes(1);
  });

  it('survives a delayed first 401 and a slow replay when the cold home already shows saved cards', async () => {
    vi.useFakeTimers();
    const users = TestBed.inject(UserService);
    const initial = users.getAllInfo();
    finishInventory(inventory());
    await initial;
    expect(data.device.list).toEqual(['ble_one']);
    const loading = users.getAllInfo('startup');
    const first = inventory();
    await vi.advanceTimersByTimeAsync(10_100);
    expect(data.device.list).toEqual(['ble_one']);
    for (const req of Object.values(first)) {
      expect(req.cancelled).toBe(false);
      req.flush({}, unauthorized);
    }
    const renewal = backend.expectOne(API.AUTH.REFRESH);
    await vi.advanceTimersByTimeAsync(10_100);
    renewal.flush(rotated);
    await vi.advanceTimersByTimeAsync(10_100);
    const retry = inventory();
    retry.me.flush({ data: { id: old.uuid } });
    retry.list.flush({ data: { devices: [] } });
    retry.shares.flush({ status: 200, data: { devices: [] } });
    retry.regions.flush({ data: { revision: 0, order: [], rooms: {} } });
    await expect(loading).resolves.toBe(true);
    expect(data.device.list).toEqual([]);
    expect(data.userLoadError.value).toBeNull();
    expect(data.deviceLoadError.value).toBeNull();
  });

  it.each([
    ['startup', false, 8_000],
    ['startup', true, 15_000],
    ['interactive', true, 8_000],
  ] as const)('bounds a stalled %s inventory with cached cards = %s at %i ms', async (mode, cached, ms) => {
    vi.useFakeTimers();
    const users = TestBed.inject(UserService);
    if (cached) {
      const seed = users.getAllInfo();
      finishInventory(inventory());
      await seed;
    }
    const loading = users.getAllInfo(mode);
    const pending = Object.values(inventory());
    await vi.advanceTimersByTimeAsync(ms - 1);
    expect(pending.every(req => !req.cancelled)).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(pending.every(req => req.cancelled)).toBe(true);
    await expect(loading).resolves.toBe(false);
    expect(data.userLoadError.value).toMatchObject({ name: 'TimeoutError' });
    expect(data.device.list).toEqual(cached ? ['ble_one'] : []);
  });

  it('does not extend an unrelated read or a stalled retry during a renewal', async () => {
    vi.useFakeTimers();
    const loading = TestBed.inject(UserService).getAllInfo();
    const initial = inventory();
    initial.me.flush({ data: { id: old.uuid } });
    initial.list.flush({}, unauthorized);
    initial.shares.flush({ status: 200, data: { devices: [] } });
    const renewal = backend.expectOne(API.AUTH.REFRESH);
    await vi.advanceTimersByTimeAsync(8_000);
    expect(initial.regions.cancelled).toBe(true);
    renewal.flush(rotated);
    await vi.advanceTimersByTimeAsync(0);
    const replay = backend.expectOne(API.DEVICE_V2.LIST);
    await vi.advanceTimersByTimeAsync(7_999);
    expect(replay.cancelled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(replay.cancelled).toBe(true);
    await expect(loading).resolves.toBe(true);
    expect(data.deviceLoadError.value).toMatchObject({ name: 'TimeoutError' });
    expect(data.configLoadError.value).toMatchObject({ name: 'TimeoutError' });
  });

  it.each(['logout', 'new-login', 'failure', 'timeout'])(
    'does not retry abandoned inventory when renewal ends in %s', async outcome => {
      vi.useFakeTimers();
      const loading = TestBed.inject(UserService).getAllInfo();
      for (const req of Object.values(inventory())) req.flush({}, unauthorized);
      const renewal = backend.expectOne(API.AUTH.REFRESH);
      await vi.advanceTimersByTimeAsync(10_000);
      if (outcome === 'logout') await data.removeAuthData();
      if (outcome === 'new-login') await data.setAuthData({ ...old, uuid: 'replacement', ...pair });
      if (outcome === 'timeout') await vi.advanceTimersByTimeAsync(20_000);
      else if (outcome === 'failure') renewal.flush({}, { status: 503, statusText: 'Unavailable' });
      else renewal.flush(rotated);
      await vi.advanceTimersByTimeAsync(0);
      await expect(loading).resolves.toBe(false);
      expect(data.device.list).toEqual([]);
      expect(data.auth?.uuid).toBe(outcome === 'logout' ? undefined : outcome === 'new-login' ? 'replacement' : old.uuid);
      expect(navigateRoot).not.toHaveBeenCalled();
    });

  it('never replays a superseded inventory after a shared slow renewal', async () => {
    vi.useFakeTimers();
    const users = TestBed.inject(UserService);
    const first = users.getAllInfo();
    for (const req of Object.values(inventory())) req.flush({}, unauthorized);
    const renewal = backend.expectOne(API.AUTH.REFRESH);
    await vi.advanceTimersByTimeAsync(4_000);
    const second = users.getAllInfo();
    for (const req of Object.values(inventory())) req.flush({}, unauthorized);
    await vi.advanceTimersByTimeAsync(9_000);
    renewal.flush(rotated);
    await vi.advanceTimersByTimeAsync(0);
    finishInventory(inventory());
    await expect(first).resolves.toBe(false);
    await expect(second).resolves.toBe(true);
    expect(data.device.list).toEqual(['ble_one']);
  });

  const refresh = () => {
    const request = backend.expectOne(API.AUTH.ME);
    expect(request.request.headers.get('Authorization')).toBe('Bearer access-a');
    request.flush({}, unauthorized);
    const renewal = backend.expectOne(API.AUTH.REFRESH);
    expect(renewal.request.body).toEqual({ refresh_token: old.refreshToken });
    return renewal;
  };

  it('keeps one rotation after temporary network and storage failures, then restores it on restart', async () => {
    const initial = read();
    refresh().flush({}, { status: 503, statusText: 'Unavailable' });
    expect(await initial).toMatchObject({ httpStatus: 503 });
    expect(data.auth).toMatchObject(old);
    expect(write).not.toHaveBeenCalled();
    const renewals = vi.fn();
    data.authTokensRenewed.subscribe(renewals);
    const request = read();
    const parallel = firstValueFrom(http.get(API.DEVICE_V2.LIST)).catch(error => error);
    const exchange = refresh();
    backend.expectOne(API.DEVICE_V2.LIST).flush({}, unauthorized);
    write.mockRejectedValueOnce(Error('temporary storage interruption'));
    exchange.flush(rotated);
    await vi.waitFor(() => expect(write).toHaveBeenCalledTimes(2));
    expect(write.mock.calls[0]).toEqual(write.mock.calls[1]);
    expect(data.isAuthCommitted).toBe(true);
    expect(renewals).toHaveBeenCalledTimes(1);
    for (const url of [API.AUTH.ME, API.DEVICE_V2.LIST]) {
      const replay = backend.expectOne(url);
      expect(replay.request.headers.get('Authorization')).toBe('Bearer access-b');
      replay.flush({ ok: true });
    }
    expect(await Promise.all([request, parallel])).toEqual([{ ok: true }, { ok: true }]);
    backend.expectNone(API.AUTH.REFRESH);
    expect(navigateRoot).not.toHaveBeenCalled();
    const restored = new DataService();
    await restored.init();
    expect(restored.auth).toMatchObject({ ...pair, uuid: old.uuid });
    expect(restored.isAuthCommitted).toBe(true);
  });

  it.each([1, 2])('reconciles a committed rotation when native write %i loses its acknowledgement', async attempt => {
    vi.useFakeTimers();
    if (attempt === 2) write.mockRejectedValueOnce(Error('temporarily unavailable'));
    write.mockImplementation(async (_key, value) => {
      stored = structuredClone(value as any);
      throw Error('lost acknowledgement');
    });
    const renewed = vi.fn();
    data.authTokensRenewed.subscribe(renewed);
    const request = read();
    refresh().flush(rotated);
    await vi.advanceTimersByTimeAsync(600);
    expect(write).toHaveBeenCalledTimes(attempt);
    expect(data.auth).toMatchObject({ ...pair, uuid: old.uuid });
    expect(data.isAuthCommitted).toBe(true);
    expect(renewed).toHaveBeenCalledTimes(1);
    const replay = backend.expectOne(API.AUTH.ME);
    expect(replay.request.headers.get('Authorization')).toBe('Bearer access-b');
    replay.flush({ ok: true });
    expect(await request).toEqual({ ok: true });
    backend.expectNone(API.AUTH.REFRESH);
    const restarted = new DataService();
    await restarted.init();
    expect(restarted.auth).toMatchObject({ ...pair, uuid: old.uuid });
    expect(navigateRoot).not.toHaveBeenCalled();
  });

  it.each(['logout', 'replacement'])('repairs a stale rotation that committed but reported failure after %s', async change => {
    let settle!: () => void;
    write.mockImplementationOnce((_key, value) => new Promise<void>((_, reject) => {
      settle = () => { stored = structuredClone(value as any); reject(Error('late acknowledgement failure')); };
    }));
    const request = read();
    refresh().flush(rotated);
    await vi.waitFor(() => expect(settle).toBeTypeOf('function'));
    const replacement = { ...old, uuid: 'other', accessToken: 'access-c', refreshToken: 'refresh-c' };
    if (change === 'logout') await data.removeAuthData();
    else await data.setAuthData(replacement);
    settle();
    expect(await request).toMatchObject({ code: 'AUTH_SESSION_CHANGED' });
    expect(stored?.['accessToken']).toBe(change === 'logout' ? undefined : replacement.accessToken);
    const restarted = new DataService();
    await restarted.init();
    if (change === 'logout') expect(restarted.auth).toBeNull();
    else expect(restarted.auth).toMatchObject(replacement);
    backend.expectNone(API.AUTH.ME);
    backend.expectNone(API.AUTH.REFRESH);
  });

  it.each(['rejected', 'confirmed'])('waits for a pending replacement login to be %s before repairing storage', async outcome => {
    vi.useFakeTimers();
    let settleOld!: () => void, settleLogin!: () => void;
    write.mockImplementationOnce((_key, value) => new Promise<void>((_, reject) => {
      settleOld = () => { stored = structuredClone(value as any); reject(Error('stale write')); };
    }));
    write.mockImplementationOnce((_key, value) => new Promise<void>((resolve, reject) => {
      if (outcome === 'confirmed') stored = structuredClone(value as any);
      settleLogin = () => outcome === 'confirmed' ? resolve() : reject(Error('login storage unavailable'));
    }));
    const request = read();
    refresh().flush(rotated);
    await vi.advanceTimersByTimeAsync(0);
    const login = data.setAuthData({ ...old, uuid: 'other', accessToken: 'new', refreshToken: 'new-r' })
      .catch(() => false);
    await vi.advanceTimersByTimeAsync(0);
    settleOld();
    await vi.advanceTimersByTimeAsync(0);
    const writesBeforeConfirmation = write.mock.calls.length;
    settleLogin();
    expect(await login).toBe(outcome === 'confirmed');
    expect(await request).toMatchObject({ code: 'AUTH_SESSION_CHANGED' });
    const restarted = new DataService();
    await restarted.init();
    expect(restarted.auth?.uuid).toBe(outcome === 'confirmed' ? 'other' : undefined);
    expect(writesBeforeConfirmation).toBe(2);
    backend.expectNone(API.AUTH.ME);
    backend.expectNone(API.AUTH.REFRESH);
  });

  it.each(['uuid', 'region', 'authority', 'accessToken', 'refreshToken', 'tokenType', 'token', 'invalidated'])(
    'does not confirm an ambiguous rotation on mismatching %s', async field => {
      vi.useFakeTimers();
      write.mockRejectedValue(Error('uncertain local write'));
      vi.mocked(SecureStorage.get).mockImplementation(async () => ({
        ...pair, uuid: old.uuid, token: pair.accessToken, region: 'China', authority: API.BASE_URL,
        [field]: 'mismatch',
      }));
      const request = read();
      refresh().flush(rotated);
      await vi.advanceTimersByTimeAsync(600);
      expect(await request).toMatchObject({ httpStatus: 0 });
      expect(write).toHaveBeenCalledTimes(2);
      expect(data.auth).toMatchObject(old);
      backend.expectNone(API.AUTH.ME);
      backend.expectNone(API.AUTH.REFRESH);
    },
  );

  it.each(['rejection', 'timeout'])('bounds an unconfirmed rotation on read-back %s', async failure => {
    vi.useFakeTimers();
    write.mockRejectedValue(Error('unknown storage outcome'));
    const get = vi.mocked(SecureStorage.get).mockClear();
    if (failure === 'timeout') get.mockImplementation(() => new Promise<never>(() => {}));
    else get.mockRejectedValue(Error('unavailable'));
    const request = read();
    refresh().flush(rotated);
    await vi.advanceTimersByTimeAsync(2_500);
    expect(await request).toMatchObject({ httpStatus: 0 });
    expect(write).toHaveBeenCalledTimes(2);
    expect(get).toHaveBeenCalledTimes(2);
    expect(data.auth).toMatchObject(old);
    expect(navigateRoot).not.toHaveBeenCalled();
    backend.expectNone(API.AUTH.ME);
    backend.expectNone(API.AUTH.REFRESH);
  });

  it.each(['logout', 'replacement'])('ignores an exact read-back if %s happened during confirmation', async change => {
    let confirm!: () => void;
    write.mockImplementationOnce(async (_key, value) => {
      stored = structuredClone(value as any);
      throw Error('lost acknowledgement');
    });
    vi.mocked(SecureStorage.get).mockImplementationOnce(() => new Promise(resolve => {
      const snapshot = stored;
      confirm = () => resolve(snapshot as any);
    }));
    const request = read();
    refresh().flush(rotated);
    await vi.waitFor(() => expect(confirm).toBeTypeOf('function'));
    if (change === 'logout') await data.removeAuthData();
    else await data.setAuthData({ ...pair, uuid: 'other' });
    confirm();
    expect(await request).toMatchObject({ code: 'AUTH_SESSION_CHANGED' });
    const restored = new DataService();
    await restored.init();
    if (change === 'logout') expect(restored.auth).toBeNull();
    else expect(restored.auth?.uuid).toBe('other');
    backend.expectNone(API.AUTH.ME);
    backend.expectNone(API.AUTH.REFRESH);
  });

  it('stops after the second local failure without replaying the operation or signing out', async () => {
    const renewals = vi.fn();
    data.authTokensRenewed.subscribe(renewals);
    write.mockRejectedValue(Error('storage unavailable'));
    const request = read();
    refresh().flush(rotated);
    expect(await request).toMatchObject({ httpStatus: 0 });
    expect(write).toHaveBeenCalledTimes(2);
    expect(renewals).not.toHaveBeenCalled();
    expect(data.auth).toMatchObject(old);
    expect(navigateRoot).not.toHaveBeenCalled();
    backend.expectNone(API.AUTH.REFRESH);
    backend.expectNone(API.AUTH.ME);
  });

  it('checks the session again during the retry delay even if a new login has the same pair', async () => {
    vi.useFakeTimers();
    write.mockRejectedValueOnce(Error('temporary storage interruption'));
    const request = read();
    refresh().flush(rotated);
    await vi.advanceTimersByTimeAsync(0);
    expect(write).toHaveBeenCalledTimes(1);
    expect(data.isAuthCommitted).toBe(false);
    backend.expectNone(API.AUTH.ME);
    await data.setAuthData({ ...pair, uuid: 'other' });
    await vi.advanceTimersByTimeAsync(1000);
    expect(await request).toMatchObject({ code: 'AUTH_SESSION_CHANGED' });
    expect(write).toHaveBeenCalledTimes(2);
    expect(stored?.['uuid']).toBe('other');
    expect(data.isAuthCommitted).toBe(true);
    backend.expectNone(API.AUTH.ME);
  });

  it('repairs a late second write that finishes after logout', async () => {
    vi.useFakeTimers();
    let complete!: () => void;
    write.mockRejectedValueOnce(Error('transient')).mockImplementationOnce((_key, value) =>
      new Promise<void>(resolve => {
        complete = () => { stored = structuredClone(value as any); resolve(); };
      }));
    const request = read();
    refresh().flush(rotated);
    await vi.advanceTimersByTimeAsync(1000);
    expect(write).toHaveBeenCalledTimes(2);
    expect(data.isAuthCommitted).toBe(false);
    backend.expectNone(API.AUTH.ME);
    await data.removeAuthData();
    complete();
    expect(await request).toMatchObject({ code: 'AUTH_SESSION_CHANGED' });
    expect(stored).toBeNull();
    expect(data.auth).toBeNull();
    backend.expectNone(API.AUTH.ME);
  });

  it('does not retry a failed login write', async () => {
    write.mockRejectedValueOnce(Error('interrupted login'));
    await expect(data.setAuthData({ ...pair, uuid: 'other' })).rejects.toThrow('interrupted login');
    expect(data.auth).toMatchObject(old);
    expect(write).toHaveBeenCalledTimes(1);
  });

  it.each(['logout', 'region', 'replacement'])('never retries a stale pair after %s', async change => {
    let fail!: () => void;
    write.mockImplementationOnce(() => new Promise<void>((_resolve, reject) => {
      fail = () => reject(Error('interrupted'));
    }));
    const request = read();
    refresh().flush(rotated);
    await vi.waitFor(() => expect(fail).toBeTypeOf('function'));
    if (change === 'logout') await data.removeAuthData();
    if (change === 'region') localStorage.setItem('service-region', 'Global');
    if (change === 'replacement') await data.setAuthData({ ...old, uuid: 'other', accessToken: 'access-c', refreshToken: 'refresh-c' });
    fail();
    expect(await request).toMatchObject({ code: 'AUTH_SESSION_CHANGED' });
    expect(write.mock.calls.filter(([,value]) => (value as any).accessToken === pair.accessToken)).toHaveLength(1);
    backend.expectNone(API.AUTH.ME);
    const restored = new DataService();
    await restored.init();
    if (change === 'replacement') expect(restored.auth?.uuid).toBe('other');
    else expect(restored.auth).toBeNull();
  });
});
