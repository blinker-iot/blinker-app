import { Capacitor } from '@capacitor/core';
import { SecureStorage } from '@aparajita/capacitor-secure-storage';
import { Subject } from 'rxjs';
import { API } from '../../configs/api.config';
import { loadDeviceCatalog, saveDeviceCatalog } from '../device-v2/device-catalog-cache';
import { environment } from '../../../environments/environment';
import { newDeviceOffer, rememberNewDevice } from './first-device-guide';
import type { BlinkerDevice } from '../model/device.model';
import {
  AUTH_INVALIDATED_STORAGE_KEY,
  DEV_WEB_AUTH_STORAGE_KEY,
  WEB_AUTH_STORAGE_KEY,
  DataService,
} from './data.service';

vi.mock('@aparajita/capacitor-secure-storage', () => ({
  SecureStorage: {
    setKeyPrefix: vi.fn().mockResolvedValue(undefined),
    get: vi.fn().mockResolvedValue(null),
    set: vi.fn().mockResolvedValue(undefined),
    remove: vi.fn().mockResolvedValue(undefined),
  },
}));

describe('DataService', () => {
  let service: DataService;

  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    sessionStorage.clear();
    vi.mocked(SecureStorage.setKeyPrefix).mockReset().mockResolvedValue(undefined);
    vi.mocked(SecureStorage.get).mockReset().mockResolvedValue(null);
    vi.mocked(SecureStorage.set).mockReset().mockResolvedValue(undefined);
    vi.mocked(SecureStorage.remove).mockReset().mockResolvedValue(undefined);
    service = new DataService();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const scope = () => ({ authority: API.BASE_URL, accountId: 'user-a' });
  const auth = { accessToken: 'a', refreshToken: 'r', tokenType: 'bearer', uuid: 'user-a' };
  const item = { device: { logicalDeviceId: 'ble_one', name: 'Sensor', deviceType: 'ble', cloudEnabled: true },
    state: 'active', shared: true, access: { shareId: 'share-1', role: 'viewer' as const } };

  describe('pending first-panel invitation across authentication changes', () => {
    const id = 'new-owner-card';
    const other = { ...auth, uuid: 'user-b', accessToken: 'b', refreshToken: 'rb' };

    function showCard(data: DataService, deviceId = id): BlinkerDevice {
      const device = { deviceName: deviceId, config: { mode: 'bbp2', isShared: false } } as BlinkerDevice;
      data.device = { list: [deviceId], dict: { [deviceId]: device } };
      return device;
    }

    async function coldOwner() {
      vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(true);
      let saved: unknown = null;
      vi.mocked(SecureStorage.get).mockImplementation(async () => saved as any);
      vi.mocked(SecureStorage.set).mockImplementation(async (_key, value) => { saved = value; });
      vi.mocked(SecureStorage.remove).mockImplementation(async () => { saved = null; return true; });
      await service.setAuthData(auth);
      const writes = vi.spyOn(localStorage, 'setItem');
      rememberNewDevice(service, id);
      const pendingKey = writes.mock.calls.find(([key]) => key.endsWith(':pending'))![0];
      writes.mockRestore();
      const cold = new DataService();
      await cold.init();
      // No guide lookup, card visit or invitation watcher in this WebView yet.
      expect(cold.auth?.uuid).toBe(auth.uuid);
      expect(localStorage.getItem(pendingKey)).not.toBeNull();
      return { cold, pendingKey };
    }

    it.each(['logout', 'login replacement', 'legacy replacement'] as const)(
      'does not revive an unopened cold invitation after %s and logging back in', async change => {
        const { cold, pendingKey } = await coldOwner();
        if (change === 'logout') await cold.removeAuthData();
        else if (change === 'login replacement') await cold.setAuthData(other);
        else cold.auth = other;
        expect(localStorage.getItem(pendingKey)).toBeNull();
        await cold.setAuthData(auth);
        expect(newDeviceOffer(cold, id, showCard(cold))).toBeUndefined();
      },
    );

    it.each([false, true])('preserves the old invitation when a replacement write fails (opened=%s)', async opened => {
      const { cold, pendingKey } = await coldOwner();
      const old = opened ? newDeviceOffer(cold, id, showCard(cold)) : undefined;
      let fail!: (error: Error) => void;
      vi.mocked(SecureStorage.set).mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject; }));
      const rejected = expect(cold.setAuthData(other)).rejects.toThrow('replacement write rejected');
      await vi.waitFor(() => expect(fail).toBeDefined());
      expect(cold.isAuthCommitted).toBe(false);
      expect(old?.current() ?? false).toBe(false);
      expect(localStorage.getItem(pendingKey)).not.toBeNull();
      fail(Error('replacement write rejected'));
      await rejected;
      expect(cold.auth?.uuid).toBe(auth.uuid);
      expect(newDeviceOffer(cold, id, showCard(cold))?.current()).toBe(true);
      expect(old?.current() ?? false).toBe(false);
    });

    it('retires the previous invitation before committed-session listeners create a successor', async () => {
      const { cold, pendingKey } = await coldOwner();
      const nextId = 'new-successor-card';
      let retiredBeforeCommit = false;
      const subscription = cold.authCommitCompleted.subscribe(() => {
        retiredBeforeCommit = localStorage.getItem(pendingKey) === null;
        rememberNewDevice(cold, nextId);
      });
      try { await cold.setAuthData({ ...auth, accessToken: 'new-a', refreshToken: 'new-ra' }); }
      finally { subscription.unsubscribe(); }
      expect(retiredBeforeCommit).toBe(true);
      expect(JSON.parse(localStorage.getItem(pendingKey)!).device).toBe(nextId);
      expect(newDeviceOffer(cold, nextId, showCard(cold, nextId))?.current()).toBe(true);
    });

    it('keeps an unopened invitation across a normal in-session token renewal', async () => {
      const { cold, pendingKey } = await coldOwner();
      const before = localStorage.getItem(pendingKey);
      await expect(cold.replaceAuthData(auth, { ...auth, accessToken: 'renewed-a', refreshToken: 'renewed-ra' }))
        .resolves.toBe(true);
      expect(localStorage.getItem(pendingKey)).toBe(before);
      expect(newDeviceOffer(cold, id, showCard(cold))?.current()).toBe(true);
    });

    it.each(['logout', 'replacement', 'legacy replacement'] as const)(
      'retires the original scope when an unsettled replacement is superseded by %s', async action => {
        const { cold, pendingKey } = await coldOwner();
        const write = vi.mocked(SecureStorage.set).getMockImplementation()!;
        let release!: () => void;
        vi.mocked(SecureStorage.set).mockImplementationOnce((key, value) => new Promise<void>((resolve, reject) => {
          release = () => { void Promise.resolve(write(key, value)).then(resolve, reject); };
        }));
        const pending = cold.setAuthData(other);
        const replacement = { ...auth, uuid: 'user-c', accessToken: 'c', refreshToken: 'rc' };
        const nextId = 'successor-during-old-write';
        let next: BlinkerDevice | undefined;
        try {
          await vi.waitFor(() => expect(release).toBeDefined());
          expect(localStorage.getItem(pendingKey)).not.toBeNull();
          if (action === 'logout') await cold.removeAuthData();
          else if (action === 'legacy replacement') cold.auth = replacement;
          else await cold.setAuthData(replacement);
          expect(localStorage.getItem(pendingKey)).toBeNull();
          if (action !== 'logout') {
            rememberNewDevice(cold, nextId);
            next = showCard(cold, nextId);
          }
        } finally {
          release?.();
          await expect(pending).resolves.toBe(false);
        }
        if (next) {
          expect(cold.auth?.uuid).toBe(replacement.uuid);
          expect(newDeviceOffer(cold, nextId, next)?.current()).toBe(true);
        }
        await cold.setAuthData(auth);
        expect(newDeviceOffer(cold, id, showCard(cold))).toBeUndefined();
      },
    );

    it('retires an unopened invitation when an already-resolved profile changes to another account', async () => {
      const { cold, pendingKey } = await coldOwner();
      cold.loadGatewayUser({ id: other.uuid } as any);
      expect(cold.auth?.uuid).toBe(other.uuid);
      expect(localStorage.getItem(pendingKey)).toBeNull();
      await cold.setAuthData(auth);
      expect(newDeviceOffer(cold, id, showCard(cold))).toBeUndefined();
    });

    it('keeps the invitation on a same-account profile refresh', async () => {
      const { cold, pendingKey } = await coldOwner();
      const before = localStorage.getItem(pendingKey);
      cold.loadGatewayUser({ id: auth.uuid } as any);
      expect(localStorage.getItem(pendingKey)).toBe(before);
      expect(newDeviceOffer(cold, id, showCard(cold))?.current()).toBe(true);
    });
  });

  it('displays a forced sign-out only once, without inferring expiry from the logout marker', async () => {
    service.auth = auth;
    await service.removeAuthData('expired');
    expect(service.auth).toBeNull();
    expect(localStorage.getItem(AUTH_INVALIDATED_STORAGE_KEY)).toBe('1');
    expect(service.takeSessionExpiryNotice()).toBe(true);
    expect(service.takeSessionExpiryNotice()).toBe(false);
    expect(new DataService().takeSessionExpiryNotice()).toBe(false);
    service.auth = auth;
    await service.removeAuthData();
    expect(service.takeSessionExpiryNotice()).toBe(false);
  });

  it('cannot carry an old expiry notice into a replacement login or logout', async () => {
    service.auth = auth;
    await service.removeAuthData('expired');
    await service.setAuthData({ ...auth, uuid: 'other' });
    expect(service.takeSessionExpiryNotice()).toBe(false);
    await service.removeAuthData('expired');
    await service.removeAuthData();
    expect(service.takeSessionExpiryNotice()).toBe(false);
  });

  it('restores directory only after native auth; no fake user, online state, values or credential', async () => {
    vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(true);
    vi.mocked(SecureStorage.get).mockResolvedValue(auth);
    saveDeviceCatalog(scope(), [item]);
    await service.init();
    expect(service.getDevice('ble_one')).toMatchObject({ deviceType: 'ble', cloudEnabled: true,
      config: { mode: 'bbp2', isShared: true }, data: { enable: false, cloudReachable: null, canCommand: false } });
    expect(service.deviceDataLoader.value).toBe(true);
    expect(service.initCompleted.value).toBe(true);
    expect(service.userDataLoader.value).toBe(false);
    expect(service.ownedDeviceCount).toBeNull();
    expect(service.user.id).toBeUndefined();
    expect(service.getDevice('ble_one')?.data.power).toBeUndefined();
    expect(SecureStorage.get).toHaveBeenCalledExactlyOnceWith('session');
  });

  it('announces initial account restoration only after the native read settles and only once', async () => {
    vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(true);
    let restore!: (saved: typeof auth) => void;
    vi.mocked(SecureStorage.get).mockReturnValueOnce(new Promise(resolve => { restore = resolve; }));
    const completed: boolean[] = [];
    const subscription = service.authRestoreCompleted.subscribe(value => completed.push(value));
    const loading = service.init();
    await vi.waitFor(() => expect(restore).toBeDefined());
    expect(completed).toEqual([false]); expect(service.auth).toBeNull();
    restore(auth); await loading;
    expect(service.auth?.uuid).toBe('user-a'); expect(completed).toEqual([false, true]);
    vi.mocked(SecureStorage.get).mockResolvedValue(auth); await service.init();
    expect(completed).toEqual([false, true]); subscription.unsubscribe();
  });

  it.each(['empty', 'read-failure'] as const)('finishes initial account restoration for %s without pretending the account or catalog is ready', async kind => {
    vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(true);
    if (kind === 'read-failure') vi.mocked(SecureStorage.get).mockRejectedValueOnce(Error('temporary read failure'));
    await service.init();
    expect(service.authRestoreCompleted.value).toBe(true); expect(service.auth).toBeNull();
    expect(service.authDataLoader.value).toBe(false); expect(service.initCompleted.value).toBe(false);
    expect(SecureStorage.get).toHaveBeenCalledOnce(); expect(SecureStorage.set).not.toHaveBeenCalled();
  });

  it('allows an explicit auth reload after transient native storage configuration failure, without an automatic retry', async () => {
    vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(true);
    vi.mocked(SecureStorage.setKeyPrefix).mockRejectedValueOnce(Error('temporary configuration failure'));
    vi.mocked(SecureStorage.get).mockResolvedValue(auth);

    await service.loadAuthData();
    await Promise.resolve();
    expect(service.auth).toBeNull();
    expect(SecureStorage.setKeyPrefix).toHaveBeenCalledOnce();
    expect(SecureStorage.get).not.toHaveBeenCalled();
    expect(SecureStorage.set).not.toHaveBeenCalled();
    expect(SecureStorage.remove).not.toHaveBeenCalled();

    await service.loadAuthData();
    expect(SecureStorage.setKeyPrefix).toHaveBeenCalledTimes(2);
    expect(SecureStorage.get).toHaveBeenCalledExactlyOnceWith('session');
    expect(service.auth?.uuid).toBe('user-a');
    expect(SecureStorage.set).not.toHaveBeenCalled();
    expect(SecureStorage.remove).not.toHaveBeenCalled();
  });

  it.each(['native', 'web', 'development'] as const)(
    'keeps stored credentials untouched when reading the logout marker fails (%s)', async platform => {
      const prior = environment.production;
      const native = platform === 'native';
      vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(native);
      environment.production = platform !== 'development';
      try {
        if (native) vi.mocked(SecureStorage.get).mockResolvedValue(auth);
        else await new DataService().setAuthData(auth);
        const key = environment.production ? WEB_AUTH_STORAGE_KEY : DEV_WEB_AUTH_STORAGE_KEY;
        const saved = sessionStorage.getItem(key);
        const read = localStorage.getItem.bind(localStorage);
        const marker = vi.spyOn(localStorage, 'getItem').mockImplementation(k => {
          if (k === AUTH_INVALIDATED_STORAGE_KEY) throw new Error('marker temporarily unavailable');
          return read(k);
        });
        await service.init();
        expect(service.auth).toBeNull();
        expect(service.authRestoreCompleted.value).toBe(true);
        expect(service.takeSessionExpiryNotice()).toBe(false);
        expect(SecureStorage.get).not.toHaveBeenCalled();
        expect(SecureStorage.remove).not.toHaveBeenCalled();
        expect(await service.retryAuthRestore(() => true)).toBe(false);
        marker.mockRestore();
        expect(sessionStorage.getItem(key)).toBe(saved);
        expect(service.canRetryAuthRestore).toBe(true);
        expect(await service.retryAuthRestore(() => true)).toBe(true);
        expect(service.auth?.uuid).toBe('user-a');
        expect(service.canRetryAuthRestore).toBe(false);
      } finally { environment.production = prior; }
    },
  );

  it.each(['revoked', 'switched', 'after-read'] as const)(
    'rechecks the logout marker and session before restoring native auth (%s)', async action => {
      vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(true);
      let blocked = action !== 'after-read';
      vi.mocked(SecureStorage.get).mockImplementation(async () => {
        if (action === 'after-read') blocked = true;
        return auth;
      });
      const read = localStorage.getItem.bind(localStorage);
      const marker = vi.spyOn(localStorage, 'getItem').mockImplementation(k => {
        if (blocked && k === AUTH_INVALIDATED_STORAGE_KEY) throw new Error('unavailable');
        return read(k);
      });
      await service.init();
      expect(service.auth).toBeNull();
      expect(SecureStorage.remove).not.toHaveBeenCalled();
      marker.mockRestore();
      if (action === 'revoked') localStorage.setItem(AUTH_INVALIDATED_STORAGE_KEY, '1');
      if (action === 'switched') await service.setAuthData({ ...auth, uuid: 'other' });
      expect(await service.retryAuthRestore(() => true)).toBe(action === 'after-read');
      expect(service.auth?.uuid).toBe(action === 'switched' ? 'other' : action === 'revoked' ? undefined : 'user-a');
    },
  );

  it.each(['bound', 'unscoped', 'other-region', 'revoked'] as const)(
    'requires a matching scoped native record after the whole storage API was unavailable (%s)', async kind => {
      vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(true);
      vi.mocked(SecureStorage.get).mockResolvedValue(kind === 'unscoped' ? auth : {
        ...auth, authority: API.BASE_URL, region: kind === 'other-region' ? 'Global' : 'China',
      });
      const storage = localStorage;
      Object.defineProperty(globalThis, 'localStorage', {
        configurable: true, get: () => { throw new Error('storage denied'); },
      });
      try {
        await service.init();
        expect(service.auth).toBeNull();
        expect(SecureStorage.get).not.toHaveBeenCalled();
        expect(SecureStorage.remove).not.toHaveBeenCalled();
      } finally {
        Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: storage });
      }
      if (kind === 'revoked') storage.setItem(AUTH_INVALIDATED_STORAGE_KEY, '1');
      expect(await service.retryAuthRestore(() => true)).toBe(kind === 'bound');
      expect(service.auth?.uuid).toBe(kind === 'bound' ? 'user-a' : undefined);
      expect(SecureStorage.remove).not.toHaveBeenCalled();
    },
  );

  it('allows one explicit recovery after a secure read failure, without reauthorizing a logged-out account', async () => {
    vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(true);
    vi.mocked(SecureStorage.get).mockRejectedValueOnce(Error('temporarily unavailable')).mockResolvedValue(auth);
    await service.init();
    expect(service.canRetryAuthRestore).toBe(true);
    expect(service.auth).toBeNull();
    expect(SecureStorage.get).toHaveBeenCalledOnce();
    const first = service.retryAuthRestore(() => true);
    expect(await service.retryAuthRestore(() => true)).toBe(false);
    expect(await first).toBe(true);
    expect(service.auth?.uuid).toBe('user-a');
    expect(service.canRetryAuthRestore).toBe(false);
    expect(SecureStorage.get).toHaveBeenCalledTimes(2);
    expect(SecureStorage.set).not.toHaveBeenCalled();
    await service.removeAuthData();
    expect(await service.retryAuthRestore(() => true)).toBe(false);
    expect(SecureStorage.get).toHaveBeenCalledTimes(2);
  });

  it.each(['left', 'invalidated', 'logout', 'different-login', 'wrong-region', 'missing'] as const)(
    'does not revive cached auth if the retry is stale or untrusted (%s)', async action => {
      vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(true);
      let deliver!: (value: any) => void;
      vi.mocked(SecureStorage.get).mockRejectedValueOnce(Error('unavailable'))
        .mockImplementationOnce(() => new Promise(resolve => { deliver = resolve; }));
      await service.init();
      let active = true;
      const pending = service.retryAuthRestore(() => active);
      await vi.waitFor(() => expect(deliver).toBeTypeOf('function'));
      if (action === 'left') active = false;
      if (action === 'invalidated') localStorage.setItem(AUTH_INVALIDATED_STORAGE_KEY, '1');
      if (action === 'logout') await service.removeAuthData();
      if (action === 'different-login') await service.setAuthData({ ...auth, uuid: 'other' });
      deliver(action === 'missing' ? null : action === 'wrong-region'
        ? { ...auth, authority: API.BASE_URL, region: 'unrelated' } : auth);
      expect(await pending).toBe(false);
      expect(service.auth?.uuid).toBe(action === 'different-login' ? 'other' : undefined);
      expect(service.canRetryAuthRestore).toBe(action === 'left');
    },
  );

  describe('bounded native session reads', () => {
    beforeEach(() => {
      vi.useFakeTimers();
      vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(true);
    });
    afterEach(() => { vi.useRealTimers(); });

    it.each(['prefix', 'get'])('releases startup and each manual retry when %s never returns', async stage => {
      const stalled = new Promise<never>(() => {});
      const call = stage === 'prefix' ? SecureStorage.setKeyPrefix : SecureStorage.get;
      vi.mocked(call).mockReturnValueOnce(stalled).mockReturnValueOnce(stalled);
      vi.mocked(SecureStorage.get).mockResolvedValue(auth);
      const loading = service.init();
      await vi.advanceTimersByTimeAsync(9_999);
      expect(service.authRestoreCompleted.value).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(service.authRestoreCompleted.value).toBe(true);
      await loading;
      expect(service.sessionEpoch).toBe(0);
      expect(service.canRetryAuthRestore).toBe(true);
      expect(service.takeSessionExpiryNotice()).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(call).toHaveBeenCalledOnce();
      const retry = service.retryAuthRestore(() => true);
      expect(await service.retryAuthRestore(() => true)).toBe(false);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(await retry).toBe(false);
      expect(service.canRetryAuthRestore).toBe(true);
      expect(await service.retryAuthRestore(() => true)).toBe(true);
      expect(service.auth?.uuid).toBe(auth.uuid);
      expect(SecureStorage.setKeyPrefix).toHaveBeenCalledTimes(stage === 'prefix' ? 3 : 1);
      expect(SecureStorage.get).toHaveBeenCalledTimes(stage === 'get' ? 3 : 1);
      expect(SecureStorage.set).not.toHaveBeenCalled();
      expect(SecureStorage.remove).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    });

    it.each(['valid', 'malformed', 'rejected'])('discards a late %s read without touching storage', async kind => {
      let release!: () => void;
      vi.mocked(SecureStorage.setKeyPrefix).mockImplementationOnce(() =>
        new Promise(resolve => setTimeout(resolve, 7_000)));
      vi.mocked(SecureStorage.get).mockImplementationOnce(() => new Promise((resolve, reject) => {
        release = () => kind === 'rejected' ? reject(Error('late'))
          : resolve(kind === 'valid' ? auth : { invalidated: true });
      }));
      const loading = service.init();
      await vi.advanceTimersByTimeAsync(10_000); // Configuration and get share the same deadline.
      expect(service.authRestoreCompleted.value).toBe(true);
      await loading;
      release();
      await vi.advanceTimersByTimeAsync(0);
      expect(service.auth).toBeNull();
      expect(service.sessionEpoch).toBe(0);
      expect(service.canRetryAuthRestore).toBe(true);
      expect(SecureStorage.set).not.toHaveBeenCalled();
      expect(SecureStorage.remove).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    });

    it('does not issue a read from a late prefix after a successful explicit recovery', async () => {
      let release!: () => void;
      vi.mocked(SecureStorage.setKeyPrefix).mockReturnValueOnce(new Promise(resolve => { release = resolve; }));
      vi.mocked(SecureStorage.get).mockResolvedValue(auth);
      const loading = service.init();
      await vi.advanceTimersByTimeAsync(10_000);
      await loading;
      expect(SecureStorage.get).not.toHaveBeenCalled();
      expect(await service.retryAuthRestore(() => true)).toBe(true);
      release();
      await vi.advanceTimersByTimeAsync(0);
      expect(SecureStorage.get).toHaveBeenCalledOnce();
      expect(service.auth?.uuid).toBe(auth.uuid);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('checks elapsed time before handling a record when the timer task was suspended', async () => {
      const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
      vi.mocked(SecureStorage.get).mockImplementationOnce(async () => {
        clock.mockReturnValue(10_001);
        return { invalidated: true };
      });
      await service.init();
      clock.mockRestore();
      expect(service.authRestoreCompleted.value).toBe(true);
      expect(service.canRetryAuthRestore).toBe(true);
      expect(SecureStorage.remove).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    });

    it('preserves an already committed session when a later native read hangs', async () => {
      await service.setAuthData(auth);
      const original = service.auth;
      const epoch = service.sessionEpoch;
      vi.mocked(SecureStorage.get).mockReturnValueOnce(new Promise<never>(() => {}));
      const reading = service.loadAuthData();
      await vi.advanceTimersByTimeAsync(10_000);
      await reading;
      expect(service.auth).toBe(original);
      expect(service.sessionEpoch).toBe(epoch);
      expect(service.isAuthCommitted).toBe(true);
      expect(service.canRetryAuthRestore).toBe(false);
      expect(SecureStorage.set).toHaveBeenCalledOnce();
      expect(SecureStorage.remove).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    });

    it.each(['login', 'region', 'revoked'])('does not offer an obsolete retry after %s', async action => {
      localStorage.setItem('service-region', 'China');
      let release!: () => void;
      vi.mocked(SecureStorage.get).mockImplementationOnce(() => new Promise(resolve => { release = () => resolve(auth); }));
      const loading = service.init();
      await vi.advanceTimersByTimeAsync(1);
      if (action === 'login') await service.setAuthData({ ...auth, uuid: 'replacement' });
      if (action === 'region') localStorage.setItem('service-region', 'Global');
      if (action === 'revoked') localStorage.setItem(AUTH_INVALIDATED_STORAGE_KEY, '1');
      await vi.advanceTimersByTimeAsync(9_999);
      await loading;
      release();
      await vi.advanceTimersByTimeAsync(0);
      expect(service.canRetryAuthRestore).toBe(false);
      expect(await service.retryAuthRestore(() => true)).toBe(false);
      expect(service.auth?.uuid).toBe(action === 'login' ? 'replacement' : undefined);
      expect(SecureStorage.set).toHaveBeenCalledTimes(action === 'login' ? 1 : 0);
      expect(SecureStorage.remove).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  describe('native rotation and logout acknowledgements', () => {
    const renewed = { ...auth, accessToken: 'next', refreshToken: 'next-r' };
    const other = { ...auth, uuid: 'other', accessToken: 'other', refreshToken: 'other-r' };
    let stored: any;
    beforeEach(() => {
      vi.useFakeTimers();
      vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(true);
      stored = null;
      vi.mocked(SecureStorage.get).mockImplementation(async () => stored);
      vi.mocked(SecureStorage.set).mockImplementation(async (_key, record) => { stored = record; });
      vi.mocked(SecureStorage.remove).mockImplementation(async () => { stored = null; return true; });
    });
    afterEach(() => { vi.useRealTimers(); });

    it('never restores an unacknowledged rotation written after logout and a new login', async () => {
      await service.setAuthData(auth);
      let apply!: () => void;
      vi.mocked(SecureStorage.set).mockImplementationOnce((_key, record) => {
        apply = () => { stored = record; };
        return new Promise<never>(() => {});
      });
      const pending = service.replaceAuthData(auth, renewed).catch(error => error);
      await vi.advanceTimersByTimeAsync(11_000);
      expect(await pending).toBeInstanceOf(Error);
      await service.removeAuthData();
      await service.setAuthData(other);
      const signedIn = new DataService();
      await signedIn.init();
      expect(signedIn.auth).toMatchObject(other);
      apply();
      const restarted = new DataService();
      await restarted.init();
      expect(restarted.auth).toBeNull();
    });

    it('bounds cleanup if a superseded logout needs a repair write without acknowledgement', async () => {
      await service.setAuthData(auth);
      let release!: () => void;
      vi.mocked(SecureStorage.remove).mockImplementationOnce(() => new Promise(resolve => {
        release = () => { stored = null; resolve(true); };
      }));
      const settled = vi.fn();
      void service.removeAuthData().then(settled);
      await vi.advanceTimersByTimeAsync(1);
      await service.setAuthData(other);
      vi.mocked(SecureStorage.set).mockImplementationOnce((_key, record) => {
        stored = record;
        return new Promise<never>(() => {});
      });
      release();
      await vi.advanceTimersByTimeAsync(11_000);
      expect(settled).toHaveBeenCalledOnce();
      expect(stored).toMatchObject(other);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('settles an initial login after exact native readback when no acknowledgement arrives', async () => {
      vi.mocked(SecureStorage.set).mockImplementationOnce((_key, record) => {
        stored = record;
        return new Promise<never>(() => {});
      });
      const settled = vi.fn();
      void service.setAuthData(auth).then(settled, settled);
      await vi.advanceTimersByTimeAsync(11_000);
      expect(settled).toHaveBeenCalledWith(true);
      expect(service.isAuthCommitted).toBe(true);
      expect(SecureStorage.set).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    });

    it('does not block startup if deleting a malformed native record stalls', async () => {
      stored = { invalidated: true };
      vi.mocked(SecureStorage.remove).mockReturnValueOnce(new Promise<never>(() => {}));
      void service.init();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(service.authRestoreCompleted.value).toBe(true);
      expect(service.auth).toBeNull();
      expect(SecureStorage.remove).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    });

    it('keeps a timed-out initial login quarantined if the write lands after a negative read', async () => {
      let apply!: () => void;
      vi.mocked(SecureStorage.set).mockImplementationOnce((_key, record) => {
        apply = () => { stored = record; };
        return new Promise<never>(() => {});
      });
      const failed = expect(service.setAuthData(auth)).rejects.toThrow('not acknowledged');
      await vi.advanceTimersByTimeAsync(10_000);
      await failed;
      expect(service.auth).toBeNull();
      expect(SecureStorage.get).toHaveBeenCalledOnce();
      expect(SecureStorage.set).toHaveBeenCalledOnce();
      apply();
      const restarted = new DataService();
      await restarted.init();
      expect(restarted.auth).toBeNull();
      expect(vi.getTimerCount()).toBe(0);
    });

    it('does not start a second rotation on an uncommitted login', async () => {
      let release!: () => void;
      vi.mocked(SecureStorage.set).mockImplementationOnce((_key, value) => new Promise(resolve => {
        release = () => { stored = value; resolve(); };
      })).mockRejectedValueOnce(Error('not writable')).mockRejectedValueOnce(Error('still not writable'));
      const login = vi.fn(), rotation = vi.fn();
      void service.setAuthData(auth).then(login, login);
      await vi.advanceTimersByTimeAsync(1);
      void service.replaceAuthData(auth, renewed).then(rotation, rotation);
      await vi.advanceTimersByTimeAsync(1);
      release();
      await vi.advanceTimersByTimeAsync(500);
      expect(login).toHaveBeenCalledWith(true);
      expect(rotation).toHaveBeenCalledWith(false);
      expect(service.isAuthCommitted).toBe(true);
      expect(SecureStorage.set).toHaveBeenCalledOnce();
    });

    it.each(['login', 'renewal'] as const)('does not commit a native %s with a stale required marker', async stage => {
      await service.setAuthData(auth);
      await service.removeAuthData();
      if (stage === 'renewal') await service.setAuthData(auth);
      const commit = vi.fn();
      service.authCommitCompleted.subscribe(commit);
      const set = localStorage.setItem.bind(localStorage);
      vi.spyOn(localStorage, 'setItem').mockImplementation((key, value) => {
        if (key === AUTH_INVALIDATED_STORAGE_KEY) throw Error('marker unavailable');
        set(key, value);
      });
      const save = stage === 'login' ? service.setAuthData(other) : service.replaceAuthData(auth, renewed);
      await expect(save).rejects.toThrow();
      expect(commit).not.toHaveBeenCalled();
      expect(service.authStorageCleanupError.value).toBeInstanceOf(Error);
      expect(service.auth?.accessToken).toBe(stage === 'login' ? undefined : auth.accessToken);
    });

    it('retries only the required marker when its first update fails', async () => {
      await service.removeAuthData();
      await service.setAuthData(auth);
      vi.spyOn(localStorage, 'setItem').mockImplementationOnce(() => { throw Error('temporary'); });
      await expect(service.replaceAuthData(auth, renewed)).resolves.toBe(true);
      expect(SecureStorage.set).toHaveBeenCalledTimes(2);
      const restarted = new DataService();
      await restarted.init();
      expect(restarted.auth).toMatchObject(renewed);
    });

    it('tags delayed profile writes and rejects them after logout and a new login', async () => {
      let release!: () => void, apply!: () => void;
      vi.mocked(SecureStorage.set).mockImplementationOnce((_key, value) => new Promise(resolve => {
        release = () => { stored = value; resolve(); };
      })).mockImplementationOnce((_key, value) => {
        apply = () => { stored = value; };
        return new Promise<never>(() => {});
      });
      const login = service.setAuthData({ ...auth, uuid: undefined });
      await vi.advanceTimersByTimeAsync(1);
      service.loadGatewayUser({ id: 'resolved' } as any);
      await vi.advanceTimersByTimeAsync(1);
      const beforeAck = vi.mocked(SecureStorage.set).mock.calls.length;
      release();
      expect(await login).toBe(true);
      await vi.advanceTimersByTimeAsync(1);
      await service.removeAuthData();
      await service.setAuthData(other);
      apply();
      const restarted = new DataService();
      await restarted.init();
      expect(restarted.auth).toBeNull();
      expect(beforeAck).toBe(1);
      expect(stored.loginWriteId).toBeTruthy();
      expect(stored.uuid).toBe('resolved');
      await vi.advanceTimersByTimeAsync(11_000);
    });

    it('rejects a stale untagged native record once an exclusive login marker exists', async () => {
      await service.removeAuthData();
      await service.setAuthData(other);
      stored = { ...auth };
      const restarted = new DataService();
      await restarted.init();
      expect(restarted.auth).toBeNull();
    });

    it.each([1, 2])('rechecks a late write after a read failure without blindly repairing (%s errors)', async errors => {
      let release!: () => void;
      vi.mocked(SecureStorage.set).mockImplementationOnce((_key, value) => new Promise(resolve => {
        release = () => { stored = value; resolve(); };
      }));
      const failed = expect(service.setAuthData(auth)).rejects.toThrow();
      await vi.advanceTimersByTimeAsync(10_000);
      await failed;
      await service.removeAuthData();
      await service.setAuthData(other);
      for (let i = 0; i < errors; i++) vi.mocked(SecureStorage.get).mockRejectedValueOnce(Error('unavailable'));
      release();
      await vi.advanceTimersByTimeAsync(0);
      if (errors === 1) expect(stored).toMatchObject(other);
      else {
        expect(service.authStorageCleanupError.value).toBeInstanceOf(Error);
        expect(SecureStorage.set).toHaveBeenCalledTimes(2);
      }
      const restarted = new DataService();
      await restarted.init();
      if (errors === 1) expect(restarted.auth).toMatchObject(other);
      else expect(restarted.auth).toBeNull();
    });

    it.each(['login', 'renewal', 'legacy renewal'])('rejects late profile persistence after %s without a logout', async stage => {
      const initial = { ...auth, uuid: undefined };
      expect(localStorage.getItem(AUTH_INVALIDATED_STORAGE_KEY)).toBeNull();
      if (stage === 'legacy renewal') {
        stored = { ...initial };
        await service.init();
        expect(service.auth).toMatchObject({ accessToken: initial.accessToken });
      } else await service.setAuthData(initial);
      let apply!: () => void;
      vi.mocked(SecureStorage.set).mockImplementationOnce((_key, value) => {
        apply = () => { stored = value; };
        return new Promise<never>(() => {});
      });
      service.loadGatewayUser({ id: 'resolved-owner' } as any);
      await vi.advanceTimersByTimeAsync(1);
      const grant = stage === 'login' ? service.setAuthData(other) : service.replaceAuthData(initial, renewed);
      expect(await grant).toBe(true);
      const good = new DataService();
      await good.init();
      expect(good.auth?.accessToken).toBe(stage === 'login' ? other.accessToken : renewed.accessToken);
      apply();
      const restarted = new DataService();
      await restarted.init();
      expect(restarted.auth).toBeNull();
      await vi.advanceTimersByTimeAsync(11_000);
    });

    it('rejects a superseded initial write even before its acknowledgement timeout', async () => {
      let apply!: () => void;
      vi.mocked(SecureStorage.set).mockImplementationOnce((_key, value) => {
        apply = () => { stored = value; };
        return new Promise<never>(() => {});
      });
      const old = service.setAuthData(auth).catch(error => error);
      await vi.advanceTimersByTimeAsync(1);
      await service.setAuthData(other);
      apply();
      const restarted = new DataService();
      await restarted.init();
      expect(restarted.auth).toBeNull();
      await vi.advanceTimersByTimeAsync(11_000);
      expect(await old).toBeInstanceOf(Error);
      expect(stored).toMatchObject(other);
    });

    it.each(['', 'only:broken', 'invalid,marker'])('leaves native storage intact for a malformed marker (%s)', async marker => {
      stored = { ...auth };
      localStorage.setItem(AUTH_INVALIDATED_STORAGE_KEY, marker);
      await service.init();
      expect(service.auth).toBeNull();
      expect(SecureStorage.get).not.toHaveBeenCalled();
      expect(SecureStorage.remove).not.toHaveBeenCalled();
      expect(SecureStorage.set).not.toHaveBeenCalled();
      localStorage.removeItem(AUTH_INVALIDATED_STORAGE_KEY);
      expect(await service.retryAuthRestore(() => true)).toBe(true);
      expect(service.auth).toMatchObject(auth);
    });

    it('does not treat a denied marker read as a missing marker on an initial login', async () => {
      const get = localStorage.getItem.bind(localStorage);
      vi.spyOn(localStorage, 'getItem').mockImplementation(key => {
        if (key === AUTH_INVALIDATED_STORAGE_KEY) throw Error('denied');
        return get(key);
      });
      await expect(service.setAuthData(auth)).rejects.toThrow();
      expect(service.auth).toBeNull();
      expect(service.isAuthCommitted).toBe(false);
      expect(service.authStorageCleanupError.value).toBeInstanceOf(Error);
    });

    it('does not silently disable stale-write protection after read-only first login', async () => {
      vi.spyOn(localStorage, 'setItem').mockImplementation(() => { throw Error('read only'); });
      await expect(service.setAuthData({ ...auth, uuid: undefined })).resolves.toBe(true);
      vi.mocked(SecureStorage.set).mockReturnValueOnce(new Promise<never>(() => {}));
      service.loadGatewayUser({ id: auth.uuid } as any);
      await vi.advanceTimersByTimeAsync(1);
      await expect(service.setAuthData(other)).rejects.toThrow();
      expect(service.auth).toMatchObject(auth);
      expect(stored).toMatchObject(auth);
      await vi.advanceTimersByTimeAsync(11_000);
    });

    it.each(['initial', 'legacy'] as const)('allows a marker-free read-only %s installation to renew without overlap', async stage => {
      vi.spyOn(localStorage, 'setItem').mockImplementation(() => { throw Error('read only'); });
      if (stage === 'initial') await expect(service.setAuthData(auth)).resolves.toBe(true);
      else {
        stored = { ...auth };
        await service.init();
      }
      expect(service.auth).toMatchObject(auth);
      await expect(service.replaceAuthData(auth, renewed)).resolves.toBe(true);
      const restarted = new DataService();
      await restarted.init();
      expect(restarted.auth).toMatchObject(renewed);
      expect(localStorage.getItem(AUTH_INVALIDATED_STORAGE_KEY)).toBeNull();
    });

    it('migrates a legacy untagged installation on first renewal without rewriting it at startup', async () => {
      stored = { ...auth };
      await service.init();
      expect(service.auth).toMatchObject(auth);
      expect(SecureStorage.set).not.toHaveBeenCalled();
      expect(localStorage.getItem(AUTH_INVALIDATED_STORAGE_KEY)).toBeNull();
      await expect(service.replaceAuthData(auth, renewed)).resolves.toBe(true);
      expect(stored.loginWriteId).toBeTruthy();
      expect(localStorage.getItem(AUTH_INVALIDATED_STORAGE_KEY)).toBe('only:' + stored.loginWriteId);
      const restarted = new DataService();
      await restarted.init();
      expect(restarted.auth).toMatchObject(renewed);
    });

    it('commits an exact native rotation once if the acknowledgement never arrives', async () => {
      localStorage.setItem(AUTH_INVALIDATED_STORAGE_KEY, 'only:');
      await service.setAuthData(auth);
      const renewedNotice = vi.fn();
      service.authTokensRenewed.subscribe(renewedNotice);
      vi.mocked(SecureStorage.set).mockImplementationOnce((_key, record) => {
        stored = record;
        return new Promise<never>(() => {});
      });
      const pending = service.replaceAuthData(auth, renewed);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(await pending).toBe(true);
      expect(service.isAuthCommitted).toBe(true);
      expect(renewedNotice).toHaveBeenCalledOnce();
      expect(SecureStorage.set).toHaveBeenCalledTimes(2);
      const restarted = new DataService();
      await restarted.init();
      expect(restarted.auth).toMatchObject(renewed);
      expect(vi.getTimerCount()).toBe(0);
    });

    it.each(['resolved', 'rejected'])('isolates a late timed-out rotation after replacement (%s)', async ack => {
      await service.setAuthData(auth);
      let release!: () => void;
      vi.mocked(SecureStorage.set).mockImplementationOnce((_key, record) => new Promise((resolve, reject) => {
        release = () => { stored = record; ack === 'resolved' ? resolve() : reject(Error('late')); };
      }));
      const pending = service.replaceAuthData(auth, renewed).catch(error => error);
      await vi.advanceTimersByTimeAsync(11_000);
      expect(await pending).toBeInstanceOf(Error);
      expect(service.auth).toMatchObject(auth);
      expect(service.isAuthCommitted).toBe(true);
      expect(SecureStorage.set).toHaveBeenCalledTimes(2);
      await service.setAuthData(other);
      release();
      await vi.advanceTimersByTimeAsync(0);
      expect(stored).toMatchObject(other);
      expect(service.auth).toMatchObject(other);
      expect(vi.getTimerCount()).toBe(0);
    });

    it.each(['logout', 'startup', 'prefix'])('bounds native cleanup without repeating unknown operations (%s)', async stage => {
      if (stage === 'logout') await service.setAuthData(auth);
      else localStorage.setItem(AUTH_INVALIDATED_STORAGE_KEY, '1');
      if (stage === 'prefix') vi.mocked(SecureStorage.setKeyPrefix).mockReturnValueOnce(new Promise<never>(() => {}));
      vi.mocked(SecureStorage.remove).mockReturnValueOnce(new Promise<never>(() => {}));
      const pending = stage === 'logout' ? service.removeAuthData() : service.init();
      await vi.advanceTimersByTimeAsync(10_000);
      await pending;
      expect(service.auth).toBeNull();
      if (stage !== 'logout') expect(service.authRestoreCompleted.value).toBe(true);
      expect(service.authStorageCleanupError.value).toBeInstanceOf(Error);
      expect(localStorage.getItem(AUTH_INVALIDATED_STORAGE_KEY)).toBe('1');
      expect(service.canRetryAuthRestore).toBe(false);
      expect(SecureStorage.remove).toHaveBeenCalledTimes(stage === 'prefix' ? 0 : 1);
      expect(SecureStorage.get).not.toHaveBeenCalled();
      expect(SecureStorage.set).toHaveBeenCalledTimes(stage === 'logout' ? 1 : 0);
      expect(vi.getTimerCount()).toBe(0);
    });

    it.each([1, 10_000])('stops old cleanup and repairs a late deletion after a new login (%s ms)', async wait => {
      await service.setAuthData(auth);
      let release!: () => void;
      vi.mocked(SecureStorage.remove).mockImplementationOnce(() => new Promise((_resolve, reject) => {
        release = () => { stored = null; reject(Error('late')); };
      }));
      const removing = service.removeAuthData();
      await vi.advanceTimersByTimeAsync(wait);
      await service.setAuthData(other);
      release();
      await vi.advanceTimersByTimeAsync(0);
      await removing;
      expect(SecureStorage.remove).toHaveBeenCalledOnce();
      expect(stored).toMatchObject(other);
      expect(service.auth).toMatchObject(other);
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  it('shares pending native configuration and keeps the successful configuration cached', async () => {
    vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(true);
    let configure!: () => void;
    vi.mocked(SecureStorage.setKeyPrefix).mockReturnValueOnce(new Promise<void>(resolve => { configure = resolve; }));
    vi.mocked(SecureStorage.get).mockResolvedValue(auth);

    const first = service.loadAuthData(), second = service.loadAuthData();
    expect(SecureStorage.setKeyPrefix).toHaveBeenCalledOnce();
    expect(SecureStorage.get).not.toHaveBeenCalled();
    configure();
    await Promise.all([first, second]);
    expect(service.auth?.uuid).toBe('user-a');
    await service.loadAuthData();
    expect(SecureStorage.setKeyPrefix).toHaveBeenCalledExactlyOnceWith('blinker_');
    expect(SecureStorage.set).not.toHaveBeenCalled();
  });

  it('does not discard successful configuration when only the native auth read fails', async () => {
    vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(true);
    vi.mocked(SecureStorage.get).mockRejectedValueOnce(Error('temporary read failure')).mockResolvedValue(auth);

    await service.loadAuthData();
    expect(service.auth).toBeNull();
    expect(SecureStorage.get).toHaveBeenCalledOnce();
    await service.loadAuthData();
    expect(service.auth?.uuid).toBe('user-a');
    expect(SecureStorage.setKeyPrefix).toHaveBeenCalledOnce();
    expect(SecureStorage.get).toHaveBeenCalledTimes(2);
    expect(SecureStorage.remove).not.toHaveBeenCalled();
  });

  it('keeps logout authoritative when the old pending native configuration fails', async () => {
    vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(true);
    let fail!: (reason: Error) => void;
    vi.mocked(SecureStorage.setKeyPrefix).mockReturnValueOnce(new Promise<void>((_resolve, reject) => { fail = reject; }));
    vi.mocked(SecureStorage.get).mockResolvedValue(auth);

    const loading = service.loadAuthData(), logout = service.removeAuthData();
    fail(Error('late configuration failure'));
    await Promise.all([loading, logout]);
    expect(service.auth).toBeNull();
    expect(localStorage.getItem(AUTH_INVALIDATED_STORAGE_KEY)).toBe('1');
    expect(SecureStorage.get).not.toHaveBeenCalled();

    await service.loadAuthData();
    expect(service.auth).toBeNull();
    expect(SecureStorage.get).not.toHaveBeenCalled();
    expect(SecureStorage.remove).toHaveBeenCalledExactlyOnceWith('session');
  });

  it('clears old account view synchronously and does not restore another account catalog', async () => {
    saveDeviceCatalog(scope(), [item]);
    await service.setAuthData(auth);
    expect(service.device.list).toEqual(['ble_one']);
    const changed = service.setAuthData({ ...auth, uuid: 'user-b', accessToken: 'b' });
    expect(service.device.list).toEqual([]);
    await changed;
    expect(service.device.list).toEqual([]);
  });

  it.each(['logout', 'login'])('a late SecureStorage read cannot undo %s', async action => {
    vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(true);
    let resolve!: (value: any) => void;
    vi.mocked(SecureStorage.get).mockImplementationOnce(() => new Promise(r => { resolve = r; }));
    const loading = service.loadAuthData();
    await vi.waitFor(() => expect(resolve).toBeDefined());
    saveDeviceCatalog(scope(), [item]);
    if (action === 'logout') await service.removeAuthData();
    else await service.setAuthData({ ...auth, uuid: 'user-b', accessToken: 'b' });
    resolve(auth); await loading;
    expect(service.auth?.uuid).toBe(action === 'logout' ? undefined : 'user-b');
    expect(service.device.list).toEqual([]);
  });

  it('logout removes the current catalog and full server replacement removes revoked shared entries', async () => {
    await service.setAuthData(auth);
    saveDeviceCatalog(scope(), [item]);
    service.loadGatewayData({ id: 'user-a' } as any, [], [{ ...item.device,
      share: { state: 'revoked', shareId: 'share-1', role: 'viewer' } } as any]);
    expect(loadDeviceCatalog(scope())).toEqual([]);
    expect(service.device.list).toEqual([]);
    expect(service.share.received).toEqual([]);
    await service.removeAuthData();
    expect(loadDeviceCatalog(scope())).toBeUndefined();
  });

  it('partial online directories cannot be persisted as a complete shared inventory', async () => {
    await service.setAuthData(auth);
    saveDeviceCatalog(scope(), [item]);
    service.loadGatewayData({ id: 'user-a' } as any, [], [], false);
    expect(loadDeviceCatalog(scope())).toBeUndefined();
  });

  it('retains the current owned cards alone when the optional received directory fails', async () => {
    await service.setAuthData(auth);
    const device = { ...item.device, logicalDeviceId: 'owned', state: 'active' };
    saveDeviceCatalog(scope(), [item, { ...item, device: { ...item.device, logicalDeviceId: 'obsolete' },
      shared: false, access: null }]);
    service.loadGatewayData({ id: 'user-a' } as any, [device as any], [], false);
    expect(loadDeviceCatalog(scope())).toMatchObject([{ shared: false, access: null, device: { logicalDeviceId: 'owned' } }]);
    const cold = new DataService();
    vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(true);
    vi.mocked(SecureStorage.get).mockResolvedValue(auth);
    await cold.init();
    expect(cold.device.list).toEqual(['owned']);
    expect(cold.ownedDeviceCount).toBeNull();
    expect(cold.userDataLoader.value).toBe(false);
    expect(cold.getDevice('owned')?.data).toMatchObject({ enable: false, cloudReachable: null });
  });

  it('retires only the confirmed owner row across cold restore and leaves shared and other-account cards intact', async () => {
    vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(true);
    vi.mocked(SecureStorage.get).mockResolvedValue(auth);
    await service.init();
    const other = { ...scope(), accountId: 'user-b' };
    const wifi = { ...item.device, logicalDeviceId: 'wifi', deviceType: 'wifi', state: 'active' };
    const ble = { ...wifi, logicalDeviceId: 'ble', deviceType: 'ble', cloudEnabled: false };
    saveDeviceCatalog(other, [{ device: wifi, state: 'active', shared: false, access: null }]);
    service.loadGatewayData({ id: 'user-a' } as any, [wifi, ble] as any,
      [{ ...item.device, share: { ...item.access, state: 'active' } } as any]);
    const shared = service.getDevice('ble_one');
    service.forgetOwnedDevice('wifi');
    service.forgetOwnedDevice('wifi');
    service.forgetOwnedDevice('ble_one');
    expect(service.ownedDeviceCount).toBe(1);
    expect(service.getDevice('ble_one')).toBe(shared);
    expect(loadDeviceCatalog(other)?.[0].device.logicalDeviceId).toBe('wifi');

    const cold = new DataService();
    await cold.init();
    expect(cold.device.list).toEqual(['ble', 'ble_one']);
    expect(cold.getDevice('wifi')).toBeUndefined();
    expect(cold.getDevice('ble_one')?.config.isShared).toBe(true);
    cold.forgetOwnedDevice('ble');
    expect(cold.ownedDeviceCount).toBeNull();
    expect(loadDeviceCatalog(scope())?.map(row => row.device.logicalDeviceId)).toEqual(['ble_one']);
  });

  it('cannot write a removed grant back to disk when a subscriber removes it during refresh', async () => {
    await service.setAuthData(auth);
    const removed = vi.spyOn(service, 'removeReceivedShareCard');
    const sub = service.deviceDataLoader.subscribe(() => {
      if (service.share.received.length) service.removeReceivedShareCard('ble_one', 'share-1');
    });
    service.loadGatewayData({ id: 'user-a' } as any, [], [{ ...item.device, share: { ...item.access, state: 'active' } } as any]);
    sub.unsubscribe();
    expect(removed).toHaveBeenCalledOnce();
    expect(service.device.list).toEqual([]);
    expect(loadDeviceCatalog(scope())).toEqual([]);
  });

  it('restores an operator display without enabling commands or editing until a verified refresh', async () => {
    vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(true);
    vi.mocked(SecureStorage.get).mockResolvedValue(auth);
    const grant = { ...item.access, role: 'operator' as const, canEditConsole: true,
      commandEndpointKeys: ['light'], state: 'active', version: 1 };
    saveDeviceCatalog(scope(), [{ ...item, access: grant }]);
    await service.init();
    expect(service.share.received).toEqual([]);
    expect(service.getDevice('ble_one')).toMatchObject({
      config: { isShared: true, canEditConsole: false },
      data: { shareId: 'share-1', canCommand: false, commandEndpointKeys: [] },
    });
    const snapshots: string[][] = [];
    const sub = service.deviceDataLoader.subscribe(() => snapshots.push(service.share.received.map(d => d.logicalDeviceId)));
    service.loadGatewayData({ id: 'user-a' } as any, [], [{ ...item.device, share: grant } as any]);
    expect(snapshots.at(-1)).toEqual(['ble_one']);
    const old = service.getDevice('ble_one')!;
    expect(old.data).toMatchObject({ canCommand: true, commandEndpointKeys: ['light'] });
    expect(old.config.canEditConsole).toBe(true);
    service.loadGatewayData({ id: 'user-a' } as any, [{ ...item.device, state: 'active' } as any],
      [{ ...item.device, share: grant } as any]);
    const owned = service.getDevice('ble_one')!;
    expect(snapshots.at(-1)).toEqual([]);
    expect(owned.config.isShared).toBe(false);
    expect(owned.config).not.toBe(old.config);
    for (const key of ['shareId', 'accessRole', 'canCommand', 'commandEndpointKeys']) expect(owned.data).not.toHaveProperty(key);
    sub.unsubscribe();
  });

  it('counts only the complete owned response, independent of shared catalog and optional sharing errors', async () => {
    await service.setAuthData(auth);
    const owned = (id: string, state: string) => ({ ...item.device, logicalDeviceId: id, state });
    service.loadGatewayData({ id: 'user-a' } as any, [
      owned('own-a', 'active'), owned('own-a', 'active'), owned('own-b', 'disabled'), owned('deleted', 'deleted'),
    ] as any, [{ ...item.device, share: { state: 'active', shareId: 'share-1', role: 'viewer' } } as any], false);
    expect(service.ownedDeviceCount).toBe(2);
    await service.setAuthData({ ...auth, uuid: 'user-b' });
    expect(service.ownedDeviceCount).toBeNull();
    service.loadGatewayData({ id: 'user-b' } as any, []);
    expect(service.ownedDeviceCount).toBe(0);
  });

  it('uses server display names, retains newer CAS receipts across stale inventory and offline restart', async () => {
    await service.setAuthData(auth);
    const metadata = { logicalDeviceId: 'device_a', revision: 1, name: 'Server name',
      capabilities: [{ key: 'power', kind: 0, type: 0, displayName: '电源' }] };
    const device = { ...item.device, logicalDeviceId: 'device_a', name: metadata.name, displayMetadata: metadata, state: 'active' };
    service.loadGatewayData({ id: 'user-a' } as any, [device as any]);
    const current = service.getDevice('device_a');
    const sharedConfig = current.config;
    const panel = { html: '<main>Control</main>' };
    Object.assign(sharedConfig, { panelMode: 'custom', customPanel: panel });
    current.config.customName = 'Stale local name';
    service.loadGatewayData({ id: 'user-a' } as any, [device as any]);
    expect(service.getDevice('device_a').config).toBe(sharedConfig);
    expect(service.getDevice('device_a').config.panelMode).toBe('custom');
    expect(service.getDevice('device_a').config.customPanel).toBe(panel);
    expect(service.getDevice('device_a').config.customName).toBe('Server name');
    const saved = { ...metadata, revision: 2, name: '客厅灯',
      capabilities: [{ key: 'power', kind: 0, type: 0, displayName: '电源开关' }] };
    service.updateDeviceV2DisplayMetadata(saved);
    service.loadGatewayData({ id: 'user-a' } as any, [device as any]);
    expect(service.getDevice('device_a').config).toBe(sharedConfig);
    expect(service.getDevice('device_a').displayMetadata).toEqual(saved);
    expect(service.getDevice('device_a').config.customName).toBe('客厅灯');
    expect(loadDeviceCatalog(scope())?.[0].device.displayMetadata).toEqual(saved);
    const restarted = new DataService(); await restarted.setAuthData(auth);
    expect(restarted.getDevice('device_a').displayMetadata).toEqual(saved);
    expect(restarted.getDevice('device_a').config.customName).toBe('客厅灯');
    await service.setAuthData({ ...auth, uuid: 'user-b' });
    expect(service.getDevice('device_a')).toBeUndefined();
  });

  it('refreshes a shared card name without replacing live State or restoring command rights', async () => {
    await service.setAuthData(auth);
    const id = item.device.logicalDeviceId;
    const shared = (name: string, revision: number, shareId = item.access.shareId, createdAt = 10) => ({
      ...item.device, name, tenantId: 'tenant', cloudReachable: false, cloudLastSeenAt: 10,
      displayMetadata: { logicalDeviceId: id, name, revision, capabilities: [] },
      share: { shareId, role: 'operator' as const, state: 'active' as const, version: 1, createdAt,
        commandEndpointKeys: ['power'] },
    });
    service.loadGatewayData({ id: auth.uuid } as any, [], [shared('Old', 1)] as any);
    const card = service.getDevice(id)!;
    card.data.canCommand = false;
    service.updateDeviceV2Presence(id, true, 50);
    const changed = vi.fn();
    const reloaded = vi.spyOn(service.deviceDataLoader, 'next');
    const sub = card.subject.subscribe(changed);
    try {
      const renamed = shared('New', 2);
      service.updateReceivedShareCards([renamed] as any);
      expect(service.getDevice(id)).toBe(card);
      expect(card.config.customName).toBe('New');
      expect(card.data).toMatchObject({ canCommand: false, cloudReachable: true, cloudLastSeenAt: 50 });
      expect(changed).toHaveBeenCalledExactlyOnceWith({ displayMetadata: renamed.displayMetadata });
      service.updateReceivedShareCards([shared('Older', 1)] as any);
      service.updateReceivedShareCards([shared('Conflict', 2)] as any);
      service.updateReceivedShareCards([shared('Retired', 8, 'old-share', 5)] as any);
      service.updateReceivedShareCards([], [shared('Unconfirmed', 9)] as any);
      expect(changed).toHaveBeenCalledOnce();
      expect(reloaded).not.toHaveBeenCalled();
      expect(card.displayMetadata).toEqual(renamed.displayMetadata);
      expect(loadDeviceCatalog(scope())?.[0].device.name).toBe('New');
      const cold = new DataService();
      await cold.setAuthData(auth);
      expect(cold.getDevice(id)?.config.customName).toBe('New');
      expect(cold.getDevice(id)?.data.canCommand).toBe(false);
    } finally { sub.unsubscribe(); reloaded.mockRestore(); }
  });

  it('keeps the displayed shared name on cold restore when only the older received directory arrives', async () => {
    await service.setAuthData(auth);
    const id = item.device.logicalDeviceId;
    const shared = (name: string, revision: number, shareId = item.access.shareId) => ({
      ...item.device, name, displayMetadata: { logicalDeviceId: id, name, revision, capabilities: [] },
      share: { ...item.access, shareId, state: 'active', version: 1, createdAt: 1 },
    });
    const owned = { ...item.device, logicalDeviceId: 'owned', state: 'active' };
    service.loadGatewayData({ id: auth.uuid } as any, [owned] as any, [shared('New', 2)] as any);
    // The owner GET failed, but a stale share GET finished for the same grant.
    service.reconcileExistingShares([shared('Old', 1)] as any);
    expect(service.getDevice(id)?.config.customName).toBe('New');
    const cold = new DataService();
    await cold.setAuthData(auth);
    expect(cold.device.list).toEqual(['owned', id]);
    expect(cold.getDevice(id)?.displayMetadata).toMatchObject({ name: 'New', revision: 2 });
    expect(cold.getDevice(id)?.config.customName).toBe('New');
    service.reconcileExistingShares([shared('Replacement', 1, 'grant-2')] as any);
    expect(loadDeviceCatalog(scope())?.find(row => row.shared)?.device.name).toBe('Replacement');
  });

  it('only announces a committed current login and refresh, never a superseded storage completion', async () => {
    vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(true);
    const commits: Array<[number, boolean, string | undefined]> = [];
    service.authCommitCompleted.subscribe(epoch => {
      commits.push([epoch, service.isAuthCommitted, service.auth?.uuid]);
    });
    let release!: () => void;
    vi.mocked(SecureStorage.set).mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
    const oldLogin = service.setAuthData(auth);
    await vi.waitFor(() => expect(release).toBeDefined());
    expect(commits).toEqual([]);
    const current = { ...auth, uuid: 'user-b', accessToken: 'b', refreshToken: 'br' };
    expect(await service.setAuthData(current)).toBe(true);
    const expected = [service.sessionEpoch, true, 'user-b'];
    expect(commits).toEqual([expected]);
    release();
    expect(await oldLogin).toBe(false);
    expect(commits).toEqual([expected]);
    expect(await service.replaceAuthData(current, { ...current, accessToken: 'b2', refreshToken: 'br2' })).toBe(true);
    expect(commits).toEqual([expected, expected]);
  });

  it('persists the native token pair in secure storage', async () => {
    vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(true);

    await expect(service.setAuthData({
      accessToken: 'access-token',
      refreshToken: 'refresh-token',
      tokenType: 'bearer',
    })).resolves.toBe(true);

    expect(SecureStorage.set).toHaveBeenCalledWith('session', {
      accessToken: 'access-token',
      refreshToken: 'refresh-token',
      tokenType: 'bearer',
      token: 'access-token',
      authority: API.BASE_URL,
      region: 'China',
      loginWriteId: expect.stringMatching(/^[0-9a-f-]{36}$/i),
    });
    expect(service.auth).not.toHaveProperty('loginWriteId');
    expect(service.auth).toMatchObject({
      accessToken: 'access-token',
      refreshToken: 'refresh-token',
      token: 'access-token',
    });
    expect(localStorage.getItem('auth')).toBeNull();
  });

  it('persists and restores only the configured Web session in the current tab', async () => {
    vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(false);

    await expect(service.setAuthData({
      accessToken: 'web-access',
      refreshToken: 'web-refresh',
      tokenType: 'bearer',
      uuid: 'web-user',
    })).resolves.toBe(true);

    const saved = {
      accessToken: 'web-access',
      refreshToken: 'web-refresh',
      tokenType: 'bearer',
      uuid: 'web-user',
    };
    const key = environment.production ? WEB_AUTH_STORAGE_KEY : DEV_WEB_AUTH_STORAGE_KEY;
    expect(JSON.parse(sessionStorage.getItem(key) ?? '')).toEqual(environment.production
      ? { version: 1, authority: API.BASE_URL, region: 'China', auth: saved } : saved);
    expect(sessionStorage.getItem(environment.production ? DEV_WEB_AUTH_STORAGE_KEY : WEB_AUTH_STORAGE_KEY)).toBeNull();
    expect(localStorage.getItem(WEB_AUTH_STORAGE_KEY)).toBeNull();
    expect(localStorage.getItem(DEV_WEB_AUTH_STORAGE_KEY)).toBeNull();

    const restarted = new DataService();
    await restarted.loadAuthData();

    expect(restarted.auth).toEqual({
      accessToken: 'web-access',
      refreshToken: 'web-refresh',
      tokenType: 'bearer',
      uuid: 'web-user',
      token: 'web-access',
    });
  });

  it('removes malformed development Web sessions instead of restoring them', async () => {
    vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(false);
    sessionStorage.setItem(DEV_WEB_AUTH_STORAGE_KEY, '{not-json');

    await service.loadAuthData();

    expect(service.auth).toBeNull();
    expect(sessionStorage.getItem(DEV_WEB_AUTH_STORAGE_KEY)).toBeNull();
  });

  it('clears the development Web session when local auth is removed', async () => {
    vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(false);
    await service.setAuthData({
      accessToken: 'web-access',
      refreshToken: 'web-refresh',
      tokenType: 'bearer',
    });

    await service.removeAuthData();

    expect(service.auth).toBeNull();
    expect(sessionStorage.getItem(DEV_WEB_AUTH_STORAGE_KEY)).toBeNull();
    expect(localStorage.getItem(AUTH_INVALIDATED_STORAGE_KEY)).toBe('1');
  });

  it('restores production Web login after a same-tab reload without importing development credentials', async () => {
    vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(false);
    const previousProduction = environment.production;
    environment.production = true;
    sessionStorage.setItem(DEV_WEB_AUTH_STORAGE_KEY, JSON.stringify({
      accessToken: 'stale-access',
      refreshToken: 'stale-refresh',
      tokenType: 'bearer',
    }));

    try {
      await expect(service.setAuthData({
        accessToken: 'production-access',
        refreshToken: 'production-refresh',
        tokenType: 'bearer',
      })).resolves.toBe(true);

      expect(sessionStorage.getItem(DEV_WEB_AUTH_STORAGE_KEY)).toBeNull();
      expect(localStorage.getItem(WEB_AUTH_STORAGE_KEY)).toBeNull();
      expect(SecureStorage.set).not.toHaveBeenCalled();

      const restarted = new DataService();
      await restarted.init();
      expect(restarted.auth).toMatchObject({ accessToken: 'production-access', refreshToken: 'production-refresh' });
      expect(restarted.authRestoreCompleted.value).toBe(true);
      expect(restarted.userDataLoader.value).toBe(false);
      sessionStorage.clear();
      const independentTab = new DataService();
      await independentTab.init();
      expect(independentTab.auth).toBeNull();
    } finally {
      environment.production = previousProduction;
    }
  });

  describe('production Web session boundaries', () => {
    let production: boolean;
    beforeEach(() => {
      production = environment.production; environment.production = true;
      vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(false);
    });
    afterEach(() => { environment.production = production; });

    it.each(['authority', 'region', 'version', 'auth', 'json', 'development', 'logout'])(
      'does not restore a mismatched, invalid or logged-out session: %s', async kind => {
        await service.setAuthData(auth);
        const saved = JSON.parse(sessionStorage.getItem(WEB_AUTH_STORAGE_KEY)!);
        if (kind === 'authority') saved.authority = 'https://different.invalid';
        if (kind === 'region') saved.region = 'Global';
        if (kind === 'version') saved.version = 2;
        if (kind === 'auth') delete saved.auth.refreshToken;
        sessionStorage.setItem(WEB_AUTH_STORAGE_KEY, kind === 'json' ? '{broken' : JSON.stringify(saved));
        if (kind === 'development') {
          sessionStorage.removeItem(WEB_AUTH_STORAGE_KEY);
          sessionStorage.setItem(DEV_WEB_AUTH_STORAGE_KEY, JSON.stringify(auth));
        }
        if (kind === 'logout') localStorage.setItem(AUTH_INVALIDATED_STORAGE_KEY, '1');
        const restarted = new DataService(); await restarted.init();
        expect(restarted.auth).toBeNull(); expect(restarted.authRestoreCompleted.value).toBe(true);
        expect(sessionStorage.getItem(WEB_AUTH_STORAGE_KEY)).toBeNull();
        expect(sessionStorage.getItem(DEV_WEB_AUTH_STORAGE_KEY)).toBeNull();
      });

    it('persists only the rotated pair, and logout prevents restoration on a subpage reload', async () => {
      await service.setAuthData(auth);
      const epoch = service.sessionEpoch;
      await expect(service.replaceAuthData(auth, { ...auth, accessToken: 'rotated', refreshToken: 'rotated-refresh' })).resolves.toBe(true);
      expect(service.sessionEpoch).toBe(epoch);
      const restarted = new DataService(); await restarted.init();
      expect(restarted.auth).toMatchObject({ accessToken: 'rotated', refreshToken: 'rotated-refresh', uuid: auth.uuid });
      await restarted.removeAuthData();
      expect(sessionStorage.getItem(WEB_AUTH_STORAGE_KEY)).toBeNull();
      const loggedOut = new DataService(); await loggedOut.init(); expect(loggedOut.auth).toBeNull();
    });

    it.each(['region', 'authority'] as const)('rejects a refresh after %s drifts without relabeling the China session', async kind => {
      await service.setAuthData(auth);
      const original = sessionStorage.getItem(WEB_AUTH_STORAGE_KEY);
      const authority = API.BASE_URL;
      try {
        if (kind === 'region') localStorage.setItem('service-region', 'Global');
        else Object.defineProperty(API, 'BASE_URL', { value: 'https://other.invalid' });
        await expect(service.replaceAuthData(auth, { ...auth, accessToken: 'rotated', refreshToken: 'rotated-r' })).resolves.toBe(false);
        expect(service.auth?.accessToken).toBe(auth.accessToken);
        expect(sessionStorage.getItem(WEB_AUTH_STORAGE_KEY)).toBe(original);
        const restarted = new DataService(); await restarted.init();
        expect(restarted.auth).toBeNull();
      } finally { Object.defineProperty(API, 'BASE_URL', { value: authority }); }
    });

    it('does not relabel a restored China session when user metadata arrives after a cross-tab region change', async () => {
      await service.setAuthData(auth);
      const restarted = new DataService(); await restarted.init();
      localStorage.setItem('service-region', 'Global');
      restarted.loadGatewayUser({ id: 'resolved-user' } as any);
      await Promise.resolve();
      const saved = JSON.parse(sessionStorage.getItem(WEB_AUTH_STORAGE_KEY)!);
      expect(saved.region).toBe('China');
      expect(saved.auth.accessToken).toBe(auth.accessToken);
      const globalReload = new DataService(); await globalReload.init();
      expect(globalReload.auth).toBeNull();
    });

    it('rolls back a refresh if the region changes while its persistence is pending', async () => {
      await service.setAuthData(auth);
      let release!: () => void;
      const internals = service as unknown as { persistAuthData(auth: unknown): Promise<void> };
      vi.spyOn(internals, 'persistAuthData').mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
      const refresh = service.replaceAuthData(auth, { ...auth, accessToken: 'rotated', refreshToken: 'rotated-r' });
      localStorage.setItem('service-region', 'Global');
      release();
      await expect(refresh).resolves.toBe(false);
      expect(service.auth?.accessToken).toBe(auth.accessToken);
      expect(JSON.parse(sessionStorage.getItem(WEB_AUTH_STORAGE_KEY)!).region).toBe('China');
      const restarted = new DataService(); await restarted.init(); expect(restarted.auth).toBeNull();
    });

    it('fails a login closed when session storage is unavailable without falling back to localStorage', async () => {
      const committed = vi.fn();
      service.authCommitCompleted.subscribe(committed);
      vi.spyOn(sessionStorage, 'setItem').mockImplementation(() => { throw new Error('storage unavailable'); });
      await expect(service.setAuthData(auth)).rejects.toThrow('storage unavailable');
      expect(committed).not.toHaveBeenCalled();
      expect(service.auth).toBeNull(); expect(localStorage.getItem(WEB_AUTH_STORAGE_KEY)).toBeNull();
    });

    it('finishes restoration signed out when the browser denies session storage access', async () => {
      const storage = sessionStorage;
      Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, get: () => { throw new Error('storage denied'); } });
      try {
        await service.init(); expect(service.auth).toBeNull(); expect(service.authRestoreCompleted.value).toBe(true);
        await expect(service.setAuthData(auth)).rejects.toThrow('Session storage is unavailable');
        expect(service.auth).toBeNull(); expect(localStorage.getItem(WEB_AUTH_STORAGE_KEY)).toBeNull();
      } finally { Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: storage }); }
    });
  });

  it('restores a valid native token pair and never restores through a logout tombstone', async () => {
    vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(true);
    vi.mocked(SecureStorage.get).mockResolvedValue({
      accessToken: 'saved-access',
      refreshToken: 'saved-refresh',
      tokenType: 'bearer',
    });

    await service.loadAuthData();

    expect(service.auth).toEqual({
      accessToken: 'saved-access',
      refreshToken: 'saved-refresh',
      tokenType: 'bearer',
      token: 'saved-access',
    });

    localStorage.setItem(AUTH_INVALIDATED_STORAGE_KEY, '1');
    const restarted = new DataService();
    vi.mocked(SecureStorage.get).mockClear();
    await restarted.loadAuthData();

    expect(SecureStorage.get).not.toHaveBeenCalled();
    expect(restarted.auth).toBeNull();
  });

  it.each(['region', 'authority'] as const)('does not restore a native session under a different %s', async kind => {
    vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(true);
    vi.mocked(SecureStorage.get).mockResolvedValue({ ...auth,
      authority: kind === 'authority' ? 'https://other.invalid' : API.BASE_URL,
      region: kind === 'region' ? 'Global' : 'China' });
    await service.loadAuthData();
    expect(service.auth).toBeNull();
  });

  it('does not restore a native read completed after a region switch', async () => {
    vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(true);
    let release!: (value: any) => void;
    vi.mocked(SecureStorage.get).mockReturnValueOnce(new Promise(resolve => { release = resolve; }));
    const loading = service.loadAuthData();
    await vi.waitFor(() => expect(SecureStorage.get).toHaveBeenCalledOnce());
    localStorage.setItem('service-region', 'Global');
    release(auth); await loading;
    expect(service.auth).toBeNull();
  });

  it.each([
    ['write', 'confirmed'], ['remove', 'confirmed'],
    ['write', 'rejected'], ['remove', 'rejected'],
  ] as const)('reconciles a late native repair %s after a newer login (ack %s)', async (repair, ack) => {
    vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(true);
    let saved: any = null;
    let releaseOld!: () => void;
    let releaseRepair!: () => void;
    let middleWrites = 0, removals = 0;
    vi.mocked(SecureStorage.set).mockImplementation(async (_key, value: any) => {
      if (value.accessToken === 'old') await new Promise<void>(resolve => { releaseOld = resolve; });
      if (value.accessToken === 'middle' && ++middleWrites === 2) {
        await new Promise<void>(resolve => { releaseRepair = resolve; });
      }
      saved = value;
      if (value.accessToken === 'middle' && middleWrites === 2 && ack === 'rejected') throw Error('late write');
    });
    vi.mocked(SecureStorage.remove).mockImplementation(async () => {
      if (++removals === 2) await new Promise<void>(resolve => { releaseRepair = resolve; });
      saved = null;
      if (removals === 2 && ack === 'rejected') throw Error('late remove');
      return true;
    });
    vi.mocked(SecureStorage.get).mockImplementation(async () => saved);
    const old = service.setAuthData({ ...auth, accessToken: 'old' });
    await vi.waitFor(() => expect(releaseOld).toBeDefined());
    if (repair === 'write') await service.setAuthData({ ...auth, accessToken: 'middle' });
    else await service.removeAuthData();
    releaseOld();
    await vi.waitFor(() => expect(releaseRepair).toBeDefined());
    await service.setAuthData({ ...auth, accessToken: 'latest' });
    releaseRepair();
    await expect(old).resolves.toBe(false);
    expect(saved.accessToken).toBe('latest');
    const restarted = new DataService(); await restarted.loadAuthData();
    expect(restarted.auth?.accessToken).toBe('latest');
  });

  it.each(['initial', 'replacing', 'not-written', 'new-login', 'same-pair', 'logout', 'new-pending', 'new-fails'] as const)(
    'does not restore a rejected native login after a lost write acknowledgement (%s)', async scenario => {
      vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(true);
      let saved: any = null;
      let releaseFirst!: () => void, releaseNext!: () => void;
      const previous = { ...auth, uuid: 'previous', accessToken: 'old', refreshToken: 'old-r' };
      const next = scenario === 'same-pair' ? { ...auth, uuid: 'next' }
        : { ...auth, uuid: 'next', accessToken: 'next-a', refreshToken: 'next-r' };
      const keepPrevious = scenario === 'replacing' || scenario === 'not-written';
      const pending = scenario === 'new-pending' || scenario === 'new-fails';
      const writes: string[] = [];
      vi.mocked(SecureStorage.get).mockImplementation(async () => saved);
      vi.mocked(SecureStorage.remove).mockImplementation(async () => { saved = null; return true; });
      vi.mocked(SecureStorage.set).mockImplementation(async (_key, value: any) => {
        writes.push(value.uuid);
        if (value.uuid === auth.uuid) {
          await new Promise<void>(resolve => { releaseFirst = resolve; });
          if (scenario !== 'not-written') saved = value;
          throw Error('first write rejected');
        }
        if (value.uuid === 'next' && pending && !releaseNext) {
          await new Promise<void>(resolve => { releaseNext = resolve; });
          if (scenario === 'new-fails') throw Error('next write rejected');
        }
        saved = value;
      });
      if (keepPrevious) await service.setAuthData(previous);
      const first = expect(service.setAuthData(auth)).rejects.toThrow('first write rejected');
      await vi.waitFor(() => expect(releaseFirst).toBeDefined());
      if (scenario === 'logout') await service.removeAuthData();
      if (scenario === 'new-login' || scenario === 'same-pair') await service.setAuthData(next);
      const newer = pending ? service.setAuthData(next) : null;
      if (pending) await vi.waitFor(() => expect(releaseNext).toBeDefined());
      releaseFirst();
      if (newer) {
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(writes.filter(id => id === 'next')).toHaveLength(1);
        releaseNext();
        if (scenario === 'new-fails') await expect(newer).rejects.toThrow('next write rejected');
        else await expect(newer).resolves.toBe(true);
      }
      await first;
      expect(writes.filter(id => id === auth.uuid)).toHaveLength(1);
      if (scenario === 'not-written') expect(writes).toEqual(['previous', auth.uuid]);
      const expected = keepPrevious ? previous :
        ['new-login', 'same-pair', 'new-pending'].includes(scenario) ? next : null;
      if (expected) expect(saved).toMatchObject(expected);
      else expect(saved).toBeNull();
      const restarted = new DataService();
      await restarted.init();
      for (const state of [service.auth, restarted.auth]) {
        if (expected) expect(state).toMatchObject(expected);
        else expect(state).toBeNull();
      }
    });

  it.each(['unknown', 'timeout', 'unrelated', 'logout', 'same-user-retry', 'second-failure'] as const)(
    'isolates an unconfirmed native login across restart when readback fails (%s)', async scenario => {
      vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(true);
      const rejected = { ...auth, accessToken: 'rejected-access', refreshToken: 'rejected-refresh' };
      const other = { ...rejected, uuid: 'different-owner', authority: API.BASE_URL, region: 'China' };
      let saved: any = scenario === 'unrelated' ? other : null;
      let write = 0;
      vi.mocked(SecureStorage.set).mockImplementation(async (_key, value) => {
        if (++write === 1 && scenario !== 'unrelated') saved = value;
        if (write === 2 && scenario === 'same-user-retry') { saved = value; return; }
        throw Error('bridge did not acknowledge');
      });
      vi.mocked(SecureStorage.get).mockImplementation(async () => {
        if (scenario === 'timeout') return new Promise<never>(() => undefined);
        throw Error('unavailable');
      });
      vi.mocked(SecureStorage.remove).mockImplementation(async () => { saved = null; return true; });
      if (scenario === 'logout') await service.removeAuthData();
      vi.useFakeTimers();
      try {
        const first = expect(service.setAuthData(rejected)).rejects.toThrow('bridge did not acknowledge');
        await vi.advanceTimersByTimeAsync(1100);
        await first;
        expect(service.auth).toBeNull();
        if (scenario === 'same-user-retry') await expect(service.setAuthData(rejected)).resolves.toBe(true);
        if (scenario === 'second-failure') {
          await expect(service.setAuthData({ ...rejected, uuid: 'second' })).rejects.toThrow('bridge did not acknowledge');
        }
      } finally {
        vi.useRealTimers();
      }
      if (scenario === 'logout') expect(localStorage.getItem(AUTH_INVALIDATED_STORAGE_KEY)).toBe('1');
      expect(JSON.stringify(localStorage)).not.toMatch(/rejected-access|rejected-refresh|user-a/);
      vi.mocked(SecureStorage.get).mockImplementation(async () => saved);
      const restarted = new DataService();
      await restarted.init();
      if (scenario === 'same-user-retry') expect(restarted.auth).toMatchObject(rejected);
      else expect(restarted.auth?.uuid).not.toBe(rejected.uuid);
      expect(restarted.auth ?? {}).not.toHaveProperty('loginWriteId');
      if (scenario === 'unrelated') {
        expect(saved).toEqual(other);
        expect(SecureStorage.remove).not.toHaveBeenCalled();
      }
    });

  it('ignores a late unconfirmed write even after a different login has successfully committed', async () => {
    vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(true);
    let saved: any = null, release!: () => void;
    vi.mocked(SecureStorage.set).mockImplementation(async (_key, value: any) => {
      if (value.uuid === auth.uuid) {
        await new Promise<void>(resolve => { release = resolve; });
        saved = value;
        throw Error('old write failed');
      }
      saved = value;
    });
    vi.mocked(SecureStorage.get).mockRejectedValueOnce(Error('cannot confirm'))
      .mockImplementation(async () => saved);
    const first = expect(service.setAuthData(auth)).rejects.toThrow('old write failed');
    await vi.waitFor(() => expect(release).toBeDefined());
    const current = { ...auth, uuid: 'later' };
    await service.setAuthData(current);
    const committed = saved;
    release();
    await first;
    expect(service.auth).toMatchObject(current);
    const restart = new DataService();
    await restart.init();
    expect(restart.auth?.uuid).not.toBe(auth.uuid);
    expect(SecureStorage.remove).not.toHaveBeenCalled();
    saved = committed;
    const restored = new DataService();
    await restored.init();
    expect(restored.auth).toMatchObject(current);
    expect(restored.auth).not.toHaveProperty('loginWriteId');
  });

  it.each(['readback', 'cleanup'])('never restores a rejected login during native %s', async phase => {
    vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(true);
    let saved: any = null, release!: () => void;
    vi.mocked(SecureStorage.set).mockImplementationOnce(async (_key, value) => {
      saved = value;
      throw Error('lost write acknowledgement');
    });
    const pause = () => new Promise<void>(resolve => { release = resolve; });
    vi.mocked(SecureStorage.get).mockImplementationOnce(async () => {
      if (phase === 'readback') await pause();
      return saved;
    }).mockImplementation(async () => saved);
    vi.mocked(SecureStorage.remove).mockImplementationOnce(async () => {
      if (phase === 'cleanup') await pause();
      saved = null;
      return true;
    });
    const failed = expect(service.setAuthData(auth)).rejects.toThrow('lost write acknowledgement');
    await vi.waitFor(() => expect(release).toBeDefined());
    const restart = new DataService();
    await restart.init();
    release();
    await failed;
    expect(restart.auth).toBeNull();
    expect(SecureStorage.remove).toHaveBeenCalledOnce();
  });

  it.each(['absent', 'logout', 'other failure'] as const)(
    'releases only its own missing write marker after a late read (%s)', async scenario => {
      vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(true);
      vi.mocked(SecureStorage.set).mockRejectedValueOnce(Error('rejected'));
      let release!: () => void;
      vi.mocked(SecureStorage.get).mockImplementationOnce(async () => {
        await new Promise<void>(resolve => { release = resolve; });
        return null;
      });
      const failed = expect(service.setAuthData(auth)).rejects.toThrow('rejected');
      await vi.waitFor(() => expect(release).toBeDefined());
      const held = localStorage.getItem(AUTH_INVALIDATED_STORAGE_KEY);
      expect(held).toBeTruthy();
      const later = scenario === 'absent' ? null : scenario === 'logout' ? '1' : held + ',other-attempt';
      if (later) localStorage.setItem(AUTH_INVALIDATED_STORAGE_KEY, later);
      release();
      await failed;
      expect(localStorage.getItem(AUTH_INVALIDATED_STORAGE_KEY)).toBe(later);
      expect(SecureStorage.remove).not.toHaveBeenCalled();
    });

  it.each(['cleared', 'read-only'] as const)(
    'keeps acknowledged native logins independent of a %s WebView store', async state => {
      vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(true);
      let saved: any;
      vi.mocked(SecureStorage.set).mockImplementation(async (_key, value) => { saved = value; });
      vi.mocked(SecureStorage.get).mockImplementation(async () => saved);
      if (state === 'read-only') vi.spyOn(localStorage, 'setItem').mockImplementation(() => { throw Error('denied'); });
      await expect(service.setAuthData(auth)).resolves.toBe(true);
      if (state === 'cleared') localStorage.clear();
      const restarted = new DataService();
      await restarted.init();
      expect(restarted.auth).toMatchObject(auth);
      expect(restarted.auth).not.toHaveProperty('loginWriteId');
    });

  it('bounds unresolved write IDs without silently reauthorizing an older failed login', async () => {
    vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(true);
    localStorage.setItem(AUTH_INVALIDATED_STORAGE_KEY, Array.from({ length: 64 }, (_, i) => 'failed-' + i).join(','));
    let saved: any = null;
    vi.mocked(SecureStorage.set).mockImplementationOnce(async (_key, value) => {
      saved = value;
      throw Error('lost acknowledgement');
    }).mockImplementation(async (_key, value) => { saved = value; });
    vi.mocked(SecureStorage.get).mockRejectedValueOnce(Error('read unavailable')).mockImplementation(async () => saved);
    await expect(service.setAuthData(auth)).rejects.toThrow('lost acknowledgement');
    const rejected = saved;
    const blocked = new DataService();
    await blocked.init();
    expect(blocked.auth).toBeNull();
    expect(SecureStorage.remove).not.toHaveBeenCalled();
    await expect(service.setAuthData(auth)).resolves.toBe(true);
    const allowed = new DataService();
    await allowed.init();
    expect(allowed.auth).toMatchObject(auth);
    saved = rejected;
    const stale = new DataService();
    await stale.init();
    expect(stale.auth).toBeNull();
    expect(localStorage.getItem(AUTH_INVALIDATED_STORAGE_KEY)!.length).toBeLessThan(64);
  });

  it('repairs a stale removal of a malformed native record even when the bridge rejects after deleting', async () => {
    vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(true);
    let saved: any = { malformed: true }, release!: () => void;
    vi.mocked(SecureStorage.get).mockImplementation(async () => saved);
    vi.mocked(SecureStorage.set).mockImplementation(async (_key, value) => { saved = value; });
    vi.mocked(SecureStorage.remove).mockImplementationOnce(async () => {
      await new Promise<void>(resolve => { release = resolve; });
      saved = null;
      throw Error('lost removal acknowledgement');
    });
    const restore = service.init();
    await vi.waitFor(() => expect(release).toBeDefined());
    await service.setAuthData(auth);
    release();
    await restore;
    expect(service.auth).toMatchObject(auth);
    const restarted = new DataService();
    await restarted.init();
    expect(restarted.auth).toMatchObject(auth);
  });

  it('does not let a late refresh replace a newer login', async () => {
    await service.setAuthData({
      accessToken: 'old-access',
      refreshToken: 'old-refresh',
      tokenType: 'bearer',
    });

    let releaseStorageWrite: () => void = () => undefined;
    const storageWrite = new Promise<void>((resolve) => {
      releaseStorageWrite = resolve;
    });
    const internals = service as unknown as {
      persistAuthData(auth: unknown): Promise<void>;
    };
    vi.spyOn(internals, 'persistAuthData').mockImplementation(
      async () => storageWrite,
    );

    const refresh = service.replaceAuthData(
      { accessToken: 'old-access', refreshToken: 'old-refresh' },
      {
        accessToken: 'refreshed-access',
        refreshToken: 'refreshed-refresh',
        tokenType: 'bearer',
      },
    );
    const login = service.setAuthData({
      accessToken: 'new-login-access',
      refreshToken: 'new-login-refresh',
      tokenType: 'bearer',
    });
    releaseStorageWrite();

    await expect(refresh).resolves.toBe(false);
    await expect(login).resolves.toBe(true);
    expect(service.auth?.accessToken).toBe('new-login-access');
  });

  it('maps V2 inventory onto the app device model without clearing other domains', async () => {
    await service.setAuthData({
      accessToken: 'access',
      refreshToken: 'refresh',
      tokenType: 'bearer',
    });

    const deviceId = 'device_1234567890abcdef';
    const subject = new Subject<unknown>();
    const storage = { cached: true };
    service.device = {
      list: [deviceId],
      dict: {
        [deviceId]: {
          deviceType: 'diy',
          config: { customName: 'Previous name' },
          data: { humidity: 45, state: 'offline' },
          storage,
          subject,
        },
      },
    };
    const room = { dict: { Bedroom: [deviceId] }, list: ['Bedroom'] };
    const scene = { dict: { Night: {} }, list: ['Night'] };
    const share = {
      byDevice: {},
      received: [],
    };
    const brokers = { dict: { blinker: { connected: true } }, list: ['blinker'] };
    service.room = room;
    service.scene = scene;
    service.share = share;
    service.brokers = brokers;

    service.loadGatewayData(
      {
        id: 'user-1',
        nickname: 'Person',
        email: 'person@example.com',
        phone: '+8613800008888',
        avatar: 'https://example.com/avatar.png',
        subscription_plan: {
          name: 'pro',
          display_name: 'Pro',
          service_tier: 'dedicated',
          subscription_id: 'subscription-1',
          status: 'active',
          end_date: '2026-12-01T00:00:00Z',
        },
        permissions: ['device.read'],
        rbac_permissions: ['devices:*'],
        entitlement_revision: 7,
        entitlements: { 'iot.devices': 10 },
      },
      [
        {
          logicalDeviceId: deviceId,
          tenantId: 'tenant-1',
          name: 'Temperature sensor',
          deviceType: 'diy',
          cloudEnabled: true,
          state: 'active',
          credentialVersion: 1,
          locator: 'AQIDBA',
          createdAt: 1,
          updatedAt: 2,
        },
      ],
    );

    const device = service.device.dict[deviceId];
    expect(service.device.list).toEqual([deviceId]);
    expect(device.id).toBe(deviceId);
    expect(device.deviceName).toBe(deviceId);
    expect(device.config).toMatchObject({
      customName: 'Temperature sensor',
      image: 'diyarduino.png',
      broker: 'blinker',
      mode: 'bbp2',
      disabled: false,
    });
    expect(device.data).toMatchObject({
      humidity: 45,
      state: 'waiting',
      enable: false,
    });
    expect(device.storage).toBe(storage);
    expect(device.subject).toBe(subject);
    expect(service.room).toBe(room);
    expect(service.scene).toBe(scene);
    expect(service.share).toBe(share);
    expect(service.brokers).toBe(brokers);
    expect(service.user).toEqual({
      id: 'user-1',
      nickname: 'Person',
      email: 'person@example.com',
      username: 'Person',
      avatar: 'https://example.com/avatar.png',
      phone: '+8613800008888',
      subscriptionPlan: {
        name: 'pro',
        display_name: 'Pro',
        service_tier: 'dedicated',
        subscription_id: 'subscription-1',
        status: 'active',
        end_date: '2026-12-01T00:00:00Z',
      },
      permissions: ['device.read'],
      rbacPermissions: ['devices:*'],
      entitlementRevision: 7,
      entitlements: { 'iot.devices': 10 },
    });
    expect(service.userDataLoader.value).toBe(true);

    expect(service.auth).toMatchObject({
      uuid: 'user-1',
      token: 'access',
    });
  });

  it('retires the old reading, artwork and bindings when an owned logical ID changes device type', async () => {
    await service.setAuthData(auth);
    const user = { id: auth.uuid } as any;
    const owner = { ...item.device, state: 'active', credentialVersion: 1, locator: null,
      tenantId: 'tenant-1', createdAt: 1, updatedAt: 2 };
    service.loadGatewayData(user, [owner]);
    const original = service.getDevice(owner.logicalDeviceId)!;
    original.data.humidity = 45;
    original.config.image = 'development-boards/ai-vox.webp';
    original.storage.cached = true;

    service.loadGatewayData(user, [{ ...owner, deviceType: 'diy' }]);
    const next = service.getDevice(owner.logicalDeviceId)!;
    expect(next.deviceType).toBe('diy');
    expect(next.data.humidity).toBeUndefined();
    expect(next.config.image).toBe('diyarduino.png');
    expect(next.config).not.toBe(original.config);
    expect(next.storage).not.toBe(original.storage);
    expect(next.subject).not.toBe(original.subject);
  });

  it('falls back to the full email when the nickname is blank', () => {
    const entitlements = { enabled: true, limit: 0 };

    service.loadGatewayUser(
      {
        id: 'user-2',
        nickname: '   ',
        email: 'fallback@example.com',
        phone: null,
        avatar: null,
        subscription_plan: null,
        permissions: [],
        rbac_permissions: [],
        entitlements,
      },
    );

    expect(service.user).toEqual({
      id: 'user-2',
      nickname: '   ',
      email: 'fallback@example.com',
      username: 'fallback@example.com',
      avatar: '',
      phone: '',
      subscriptionPlan: null,
      permissions: [],
      rbacPermissions: [],
      entitlementRevision: undefined,
      entitlements,
    });
    expect(service.userDataLoader.value).toBe(true);
  });

  it('keeps a stable installation id', () => {
    const first = service.getInstallationId();
    const second = service.getInstallationId();

    expect(second).toBe(first);
    expect(first).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
  });
});
