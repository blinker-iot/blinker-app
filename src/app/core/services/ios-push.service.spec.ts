import { HttpClient, HttpErrorResponse, HttpHeaders, HttpResponse } from '@angular/common/http';
import { Capacitor } from '@capacitor/core';
import { BehaviorSubject, of, Subject, throwError } from 'rxjs';
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { API } from '../../configs/api.config';
import { environment } from '../../../environments/environment';
import { environment as iosQA } from '../../../environments/environment.cloud-ios-qa';
import { setServiceRegion } from '../../configs/service-region.config';
import { GATEWAY_NO_AUTH_REPLAY, ServerInterceptor } from '../injectable/server.interceptor';
import { bindAuthSessionScope, captureAuthSessionScope } from './auth-session-scope';
import { NtfyService as IosPush } from './ios-push.service';
import type { NtfyService as AndroidPush } from './ntfy.service';

const originalDeployment = environment.deployment;
const native = vi.hoisted(() => ({
  addListener: vi.fn(), checkPermissions: vi.fn(), requestPermissions: vi.fn(),
  register: vi.fn(), unregister: vi.fn(),
}));
const storage = vi.hoisted(() => ({
  setKeyPrefix: vi.fn(), get: vi.fn(), set: vi.fn(), remove: vi.fn(),
}));
vi.mock('@aparajita/capacitor-secure-storage', () => ({
  SecureStorage: storage, KeychainAccess: { whenUnlockedThisDeviceOnly: 1 },
}));
vi.mock('@capacitor/push-notifications', () => ({ PushNotifications: native }));

const first = '0123456789abcdef'.repeat(4);
const second = 'ab'.repeat(48);
const server = '11111111-1111-4111-8111-111111111111';
const message = '22222222-2222-4222-8222-222222222222';
const other = '33333333-3333-4333-8333-333333333333';
const installed = '44444444-4444-4444-8444-444444444444';
const saved = { account: 'one', authority: API.BASE_URL, region: 'China', serverId: server, installationId: installed, key: other };
const payload = { sequence_id: message, installation_id: server, url: 'invalid:never-open' };
const callbacks: Record<string, (event: any) => void> = {};
const emit = (name: string, event: any) => callbacks[name](event);
const tap = (data = payload, actionId = 'tap') => emit('pushNotificationActionPerformed', { actionId, notification: { data } });
const notify = (data = payload) => emit('pushNotificationReceived', { data });
const receipt = (id: string, state = 'active', extra = {}) => new HttpResponse({
  status: 200, headers: new HttpHeaders({ 'Cache-Control': 'private, no-store' }),
  body: { status: 200, data: { installation: { id: server, platform: 'ios', state, installationId: id, ...extra } } },
});
const auth = (uuid: string) => {
  const user = { uuid, accessToken: 'synthetic' };
  bindAuthSessionScope(user as any, captureAuthSessionScope(), () => true);
  return user;
};
function fixture() {
  const data = {
    sessionEpoch: 1, auth: auth('one'), authDataChanged: new Subject<void>(), authRestoreCompleted: new BehaviorSubject(true),
    userDataLoader: new BehaviorSubject(true), authTokensRenewed: new Subject<void>(), isAuthCommitted: true,
  };
  const visibility = { active: new BehaviorSubject(true) };
  const post = vi.fn((_url: string, body: any, _options: any) => of(receipt(body.installationId)));
  const del = vi.fn((_url: string, _options: any) => of(receipt(installed, 'revoked')));
  const service = new IosPush({ post, delete: del } as any, data as any, visibility as any);
  const inbox = vi.fn(), actions = vi.fn();
  service.messageIds$.subscribe(inbox);
  service.notificationActions$.subscribe(actions);
  const resume = async () => {
    visibility.active.next(false);
    visibility.active.next(true);
    await service['tail'];
  };
  return { service, data, active: visibility.active, post, del, actions, inbox, resume };
}

describe('iOS-only message delivery', () => {
  let h: ReturnType<typeof fixture>;
  beforeEach(() => {
    vi.resetAllMocks();
    Object.assign(environment, { deployment: iosQA.deployment, iosPushQA: iosQA.iosPushQA });
    vi.spyOn(Capacitor, 'getPlatform').mockReturnValue('ios');
    setServiceRegion('China');
    native.addListener.mockImplementation(async (name, fn) => {
      callbacks[name] = fn;
      return { remove: vi.fn(async () => { delete callbacks[name]; }) };
    });
    native.register.mockImplementation(async () => emit('registration', { value: first.toUpperCase() }));
    native.unregister.mockResolvedValue(undefined);
    native.checkPermissions.mockResolvedValue({ receive: 'granted' });
    native.requestPermissions.mockResolvedValue({ receive: 'granted' });
    storage.setKeyPrefix.mockResolvedValue(undefined);
    storage.get.mockResolvedValue(null);
    storage.set.mockResolvedValue(undefined);
    storage.remove.mockResolvedValue(true);
    h = fixture();
  });
  afterEach(() => {
    h.service.ngOnDestroy();
    environment.deployment = originalDeployment;
    Reflect.deleteProperty(environment, 'iosPushQA');
    vi.useRealTimers();
    vi.restoreAllMocks(); vi.unstubAllGlobals();
    setServiceRegion('China');
  });

  it('does not activate the iOS adapter for other notification-enabled builds', async () => {
    Reflect.deleteProperty(environment, 'iosPushQA');
    await h.service.init();
    expect(native.addListener).not.toHaveBeenCalled();
    expect(storage.get).not.toHaveBeenCalled();
  });

  it('removes a handle returned after destruction and stops before installing further listeners', async () => {
    const remove = vi.fn(async () => {});
    let finish!: () => void;
    native.addListener.mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve({ remove });
    }));
    const opening = h.service.init();
    h.service.ngOnDestroy();
    finish();
    await opening;
    await h.service.init();
    expect(remove).toHaveBeenCalledOnce();
    expect(native.addListener).toHaveBeenCalledOnce();
    expect(storage.setKeyPrefix).not.toHaveBeenCalled();
    expect(h.data.authDataChanged.observed).toBe(false);
  });

  it('drops queued and late taps from a timed-out listener even after a successful retry', async () => {
    vi.useFakeTimers();
    const remove = vi.fn(async () => {});
    let finish!: () => void;
    let oldTap!: () => void;
    native.addListener.mockImplementationOnce((_name, callback) => new Promise(resolve => {
      oldTap = () => callback({ actionId: 'tap', notification: { data: payload } });
      finish = () => resolve({ remove });
    }));
    const completed = vi.fn();
    const opening = h.service.init().then(completed);
    oldTap();
    await vi.advanceTimersByTimeAsync(10_001);
    expect(completed).toHaveBeenCalledOnce();
    await opening;
    expect(storage.get).not.toHaveBeenCalled();

    storage.get.mockResolvedValue({ ...saved });
    await h.service.init();
    oldTap();
    finish();
    await Promise.resolve();
    expect(remove).toHaveBeenCalledOnce();
    expect(h.actions).not.toHaveBeenCalled();
    tap();
    expect(h.actions).toHaveBeenCalledExactlyOnceWith(message);
    expect(h.post).toHaveBeenCalledOnce();
  });

  it('unwinds partial subscriptions on failure and isolates a retry from stale registration callbacks', async () => {
    vi.spyOn(h.data.authTokensRenewed, 'subscribe').mockImplementationOnce(() => { throw Error('subscription failed'); });
    await h.service.init();
    const oldRegistration = native.addListener.mock.calls[3][1];
    expect(h.data.authDataChanged.observed).toBe(false);
    expect(Object.keys(callbacks)).toHaveLength(0);
    await h.service.init();
    oldRegistration({ value: second });
    await h.service['tail'];
    expect(h.post).toHaveBeenCalledOnce();
    expect(h.data.authDataChanged.observers).toHaveLength(1);
    h.service.ngOnDestroy();
    expect(h.data.authDataChanged.observed).toBe(false);
  });

  it('shares concurrent initialization without reading storage before the prefix is ready', async () => {
    let finish!: () => void;
    storage.setKeyPrefix.mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve; }));
    const firstInit = h.service.init(), secondInit = h.service.init();
    await vi.waitFor(() => expect(storage.setKeyPrefix).toHaveBeenCalledOnce());
    expect(storage.get).not.toHaveBeenCalled();
    finish();
    await Promise.all([firstInit, secondInit]);
    await h.service.init();
    expect(native.addListener).toHaveBeenCalledTimes(4);
    expect(storage.get).toHaveBeenCalledOnce();
    expect(native.requestPermissions).not.toHaveBeenCalled();
    expect(native.register).toHaveBeenCalledOnce();
  });

  it('satisfies the shared notification API without reporting an Android stream recovery on APNs', async () => {
    const shared: Pick<AndroidPush, 'init' | 'revokeForLogout' | 'messageIds$'
      | 'notificationActions$' | 'inboxRecovered$'> = h.service;
    const recovered = vi.fn();
    shared.inboxRecovered$.subscribe(recovered);
    await shared.init();
    await h.resume();
    notify();
    expect(h.inbox).toHaveBeenCalledExactlyOnceWith(message);
    expect(recovered).not.toHaveBeenCalled();
  });

  it.each(['web', 'android'])('does not invoke iOS push or touch storage on %s', async platform => {
    vi.mocked(Capacitor.getPlatform).mockReturnValue(platform);
    await h.service.init();
    expect(storage.get).not.toHaveBeenCalled();
    expect(native.addListener).not.toHaveBeenCalled();
    expect(native.register).not.toHaveBeenCalled();
    expect(h.post).not.toHaveBeenCalled();
  });

  it('requests permission on the first signed-in foreground and registers once when the dialog closes', async () => {
    h.data.isAuthCommitted = false;
    h.data.userDataLoader.next(false);
    native.checkPermissions.mockResolvedValueOnce({ receive: 'prompt' });
    native.requestPermissions.mockImplementationOnce(async () => {
      h.active.next(false);
      return { receive: 'granted' };
    });
    await h.service.init();
    h.data.userDataLoader.next(true);
    await h.service['tail'];
    expect(native.checkPermissions).not.toHaveBeenCalled();
    h.active.next(false);
    h.data.isAuthCommitted = true;
    h.data.authDataChanged.next();
    await h.service['tail'];
    expect(native.requestPermissions).not.toHaveBeenCalled();
    h.active.next(true);
    await vi.waitFor(() => expect(native.requestPermissions).toHaveBeenCalledOnce());
    expect(native.register).not.toHaveBeenCalled();
    h.active.next(true);
    await h.service['tail'];
    expect(native.requestPermissions).toHaveBeenCalledOnce();
    expect(native.register).toHaveBeenCalledOnce();
    expect(h.post).toHaveBeenCalledOnce();
  });

  it('rebinds a changed token, persists neither token and ignores repeated callbacks', async () => {
    await h.service.init();
    expect(h.post).toHaveBeenCalledOnce();
    const [url, body, options] = h.post.mock.calls[0];
    expect(url).toBe(API.NOTIFICATION_INSTALLATIONS.COLLECTION);
    expect(body).toEqual({ installationId: expect.any(String), platform: 'ios', deviceToken: first });
    expect(options.context.get(GATEWAY_NO_AUTH_REPLAY)).toBe(true);
    const key = options.headers['Idempotency-Key'];
    expect(key).not.toBe(body.installationId);
    emit('registration', { value: first });
    emit('registration', { value: second });
    await vi.waitFor(() => expect(h.post).toHaveBeenCalledTimes(2));
    expect(h.post.mock.calls[1][1]).toEqual({ ...body, deviceToken: second });
    expect(h.post.mock.calls[1][2].headers['Idempotency-Key']).toBe(key);
    const persisted = JSON.stringify(storage.set.mock.calls).toLowerCase();
    expect(persisted).not.toContain(first);
    expect(persisted).not.toContain(second);
    expect(persisted).not.toContain('synthetic');
  });

  it('does not enroll after denial or replay the denied prompt on resume', async () => {
    native.checkPermissions.mockResolvedValue({ receive: 'prompt' });
    native.requestPermissions.mockResolvedValue({ receive: 'denied' });
    await h.service.init();
    await h.resume();
    expect(native.requestPermissions).toHaveBeenCalledOnce();
    expect(storage.set).not.toHaveBeenCalled();
    expect(native.register).not.toHaveBeenCalled();
    expect(h.post).not.toHaveBeenCalled();
  });

  it('automatically registers on return from granting permission in system settings', async () => {
    native.checkPermissions.mockResolvedValueOnce({ receive: 'denied' });
    await h.service.init();
    expect(native.register).not.toHaveBeenCalled();
    expect(h.post).not.toHaveBeenCalled();
    await h.resume();
    expect(native.requestPermissions).not.toHaveBeenCalled();
    expect(native.register).toHaveBeenCalledOnce();
    expect(h.post).toHaveBeenCalledOnce();
  });

  it('does not lose a native rotation while the first installation response is pending', async () => {
    const reply = new Subject<ReturnType<typeof receipt>>();
    h.post.mockImplementationOnce(() => reply);
    const firstWrite = h.service.init();
    await vi.waitFor(() => expect(h.post).toHaveBeenCalledOnce());
    emit('registration', { value: second });
    const id = h.post.mock.calls[0][1].installationId;
    reply.next(receipt(id));
    await firstWrite;
    await vi.waitFor(() => expect(h.post).toHaveBeenCalledTimes(2));
    expect(h.post.mock.calls[1][1]).toEqual({ platform: 'ios', deviceToken: second, installationId: id });
    expect(h.post.mock.calls[0][2].headers).toEqual(h.post.mock.calls[1][2].headers);
  });

  it('does not infer registration from a resolved register call or from a native registration error', async () => {
    native.register.mockImplementation(async () => emit('registrationError', { error: 'do not expose native errors' }));
    await h.service.init();
    expect(native.register).toHaveBeenCalledOnce();
    expect(h.post).not.toHaveBeenCalled();
  });

  it('will not overwrite an unreadable installation at startup or on resume', async () => {
    storage.get.mockRejectedValue(new Error('unavailable'));
    await h.service.init();
    await h.resume();
    expect(storage.set).not.toHaveBeenCalled();
    expect(native.requestPermissions).not.toHaveBeenCalled();
  });

  it('revokes an existing installation even when logout precedes the foreground profile read', async () => {
    h.data.userDataLoader.next(false);
    storage.get.mockResolvedValue({ ...saved });
    storage.remove.mockRejectedValue(new Error('unavailable'));
    await h.service.init();
    expect(await h.service.revokeForLogout()).toBe(true);
    expect(h.del.mock.calls[0][0]).toBe(API.NOTIFICATION_INSTALLATIONS.DETAIL(server));
    expect(storage.set.mock.calls[0][1]).toEqual({ ...saved, retired: true });
    expect(native.register).not.toHaveBeenCalled();
  });

  it.each(['other-account', 'region', 'inactive', 'profile'])('rechecks the session before requesting permission after %s', async reason => {
    native.checkPermissions.mockImplementationOnce(async () => {
      if (reason === 'other-account') { h.data.auth = auth('two'); h.data.sessionEpoch++; }
      if (reason === 'region') setServiceRegion('Global');
      if (reason === 'inactive') h.active.next(false);
      if (reason === 'profile') h.data.userDataLoader.next(false);
      return { receive: 'prompt' };
    });
    await h.service.init();
    expect(native.requestPermissions).not.toHaveBeenCalled();
    expect(native.register).not.toHaveBeenCalled();
    expect(h.post).not.toHaveBeenCalled();
  });

  it.each(['a1'.repeat(15), 'ab'.repeat(257), 'z'.repeat(64), first + '0', first + '\n'])(
    'rejects malformed APNs tokens without logging or uploading', async value => {
      native.register.mockImplementation(async () => emit('registration', { value }));
      await h.service.init();
      expect(native.register).toHaveBeenCalledOnce();
      expect(h.post).not.toHaveBeenCalled();
    });

  it('waits for restored account, matching server installation and activation before routing a cold tap', async () => {
    h.data.authRestoreCompleted.next(false);
    h.data.userDataLoader.next(false);
    h.active.next(false);
    storage.get.mockResolvedValue({ ...saved });
    await h.service.init();
    tap({ ...payload, installation_id: other });
    tap(payload, 'dismiss'); tap(); tap();
    expect(h.actions).not.toHaveBeenCalled();
    h.data.authRestoreCompleted.next(true);
    h.active.next(true);
    expect(h.actions).not.toHaveBeenCalled();
    h.data.userDataLoader.next(true);
    await vi.waitFor(() => expect(h.actions).toHaveBeenCalledExactlyOnceWith(message));
    expect(h.post.mock.calls[0][1].installationId).toBe(installed);
    expect(h.post.mock.calls[0][2].headers['Idempotency-Key']).toBe(other);
    expect(native.requestPermissions).not.toHaveBeenCalled();
    expect(h.inbox).not.toHaveBeenCalled();
  });

  it('deduplicates receive and tap separately and ignores system IDs, unrelated actions, URLs and wrong installations', async () => {
    await h.service.init();
    emit('pushNotificationReceived', { id: message, data: { installation_id: server } });
    notify({ ...payload, installation_id: other });
    notify({ ...payload, sequence_id: 'https://invalid.invalid' });
    tap(payload, 'dismiss'); tap({ ...payload, installation_id: other });
    expect(h.inbox).not.toHaveBeenCalled();
    expect(h.actions).not.toHaveBeenCalled();
    notify(); notify(); tap(); tap();
    expect(h.actions).toHaveBeenCalledExactlyOnceWith(message);
    expect(h.inbox).toHaveBeenCalledExactlyOnceWith(message);
    h.active.next(false);
    tap({ ...payload, sequence_id: other });
    expect(h.actions).toHaveBeenCalledOnce();
    h.active.next(true);
    await vi.waitFor(() => expect(h.actions).toHaveBeenCalledTimes(2));
    expect(h.actions).toHaveBeenLastCalledWith(other);
  });

  it.each([0, 503])('automatically retries the same installation after status %i and backoff', async status => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const now = Date.now();
    h.post.mockImplementationOnce(() => throwError(() => new HttpErrorResponse({ status })));
    await h.service.init();
    vi.setSystemTime(now + 299_999);
    await h.resume();
    expect(h.post).toHaveBeenCalledOnce();
    vi.setSystemTime(now + 300_000);
    await h.resume();
    expect(h.post).toHaveBeenCalledTimes(2);
    expect(h.post.mock.calls[0][1]).toEqual(h.post.mock.calls[1][1]);
    expect(h.post.mock.calls[0][2].headers).toEqual(h.post.mock.calls[1][2].headers);
  });

  it('renews a long-lived installation on the first foreground after 24h, with no prompt or repeated POST', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const now = Date.now();
    storage.get.mockResolvedValue({ ...saved });
    await h.service.init();
    vi.setSystemTime(now + 86_399_999);
    await h.resume();
    expect(h.post).toHaveBeenCalledOnce();
    vi.setSystemTime(now + 86_400_000);
    await h.resume();
    await h.resume();
    expect(h.post).toHaveBeenCalledTimes(2);
    expect(h.post.mock.calls[1][1]).toEqual(h.post.mock.calls[0][1]);
    expect(h.post.mock.calls[1][2].headers).toEqual(h.post.mock.calls[0][2].headers);
    vi.setSystemTime(now + 2 * 86_400_000);
    native.checkPermissions.mockResolvedValueOnce({ receive: 'prompt' });
    await h.resume();
    expect(native.requestPermissions).not.toHaveBeenCalled();
    expect(h.post).toHaveBeenCalledTimes(2);
  });

  it('limits automatic retries on an unavailable service but accepts a changed token', async () => {
    storage.get.mockResolvedValue({ ...saved });
    h.post.mockImplementationOnce(() => throwError(() => new HttpErrorResponse({ status: 503 })));
    await h.service.init();
    await h.resume();
    await h.resume();
    expect(h.post).toHaveBeenCalledOnce();
    native.register.mockImplementationOnce(async () => emit('registration', { value: second }));
    await h.resume();
    expect(h.post).toHaveBeenCalledTimes(2);
    expect(h.post.mock.calls[1][1].deviceToken).toBe(second);
  });

  it('normalizes a token-in-use error through the gateway and never uses the new account to delete the owner', async () => {
    const interceptor = new ServerInterceptor({} as any, {} as any, h.data as any);
    const http = new HttpClient({ handle: request => interceptor.intercept(request, {
      handle: () => throwError(() => new HttpErrorResponse({ status: 409, error: {
        errorCode: 'NOTIFICATION_APNS_TOKEN_IN_USE', code: 'ignored', data: { installation: { id: server } },
      } })),
    }) });
    h.post.mockImplementationOnce((url, body, options) => http.post(url, body, options) as any);
    await h.service.init();
    const row = storage.set.mock.calls.at(-1)![1];
    expect(row.tokenInUse).toBe(true);
    expect(row.serverId).toBeUndefined();
    expect(row.retired).toBeUndefined();
    tap(); notify(); emit('registration', { value: second });
    await h.resume();
    expect(h.post).toHaveBeenCalledOnce();
    expect(h.actions).not.toHaveBeenCalled();
    expect(h.inbox).not.toHaveBeenCalled();
    expect(await h.service.revokeForLogout()).toBe(true);
    expect(h.del).not.toHaveBeenCalled();
  });

  it('keeps the same id and key blocked after a rotation conflict, including across restarts', async () => {
    storage.get.mockResolvedValue({ ...saved });
    h.post.mockImplementationOnce(() => throwError(() => new HttpErrorResponse({ status: 409,
      error: { code: 'NOTIFICATION_APNS_TOKEN_IN_USE' } })));
    await h.service.init();
    const blocked = storage.set.mock.calls.at(-1)![1];
    expect(blocked).toEqual({ ...saved, tokenInUse: true });
    h.service.ngOnDestroy();
    storage.get.mockResolvedValue(blocked);
    h = fixture();
    await h.service.init();
    tap(); emit('registration', { value: second });
    await h.resume();
    expect(h.post).not.toHaveBeenCalled();
    expect(native.register).toHaveBeenCalledOnce();
    expect(storage.set).toHaveBeenCalledOnce();
    expect(h.actions).not.toHaveBeenCalled();
    expect(h.del).not.toHaveBeenCalled();
  });

  it('does not restore a retired installation or create a replacement on restart', async () => {
    storage.get.mockResolvedValue({ ...saved });
    h.post.mockImplementationOnce(() => throwError(() => new HttpErrorResponse({ status: 409 })));
    await h.service.init();
    const retired = storage.set.mock.calls.at(-1)![1];
    expect(retired).toEqual({ ...saved, retired: true });
    h.service.ngOnDestroy();
    storage.get.mockResolvedValue(retired);
    h = fixture();
    await h.service.init();
    tap(); emit('registration', { value: second });
    await h.resume();
    expect(h.actions).not.toHaveBeenCalled();
    expect(h.post).not.toHaveBeenCalled();
    expect(storage.remove).not.toHaveBeenCalled();
  });

  it('does not publish an unconfirmed installation on missing or mismatched replies', async () => {
    h.post.mockImplementationOnce(() => of(receipt(other)));
    await h.service.init();
    tap(); notify();
    expect(h.inbox).not.toHaveBeenCalled();
    expect(h.actions).not.toHaveBeenCalled();
  });

  it('rejects concurrent reads of a retired identity, revokes on logout and uses fresh IDs for the next user', async () => {
    storage.get.mockResolvedValueOnce({ ...saved });
    await h.service.init();
    expect(await h.service.revokeForLogout()).toBe(true);
    expect(native.unregister).toHaveBeenCalledOnce();
    const [url, options] = h.del.mock.calls[0];
    expect(url).toBe(API.NOTIFICATION_INSTALLATIONS.DETAIL(server));
    expect(options.context.get(GATEWAY_NO_AUTH_REPLAY)).toBe(true);
    notify(); tap(); emit('registration', { value: second });
    h.data.auth = auth('two'); h.data.sessionEpoch++; h.data.authDataChanged.next();
    await h.service['tail'];
    expect(h.post.mock.calls[1][1].installationId).not.toBe(installed);
    expect(h.post.mock.calls[1][2].headers['Idempotency-Key']).not.toBe(other);
    expect(h.inbox).not.toHaveBeenCalled();
    expect(h.actions).not.toHaveBeenCalled();
  });

  it('drops an old in-flight enrollment and tap on account switch, without using the next bearer to revoke', async () => {
    const reply = new Subject<ReturnType<typeof receipt>>();
    h.post.mockImplementationOnce(() => reply);
    const old = h.service.init();
    await vi.waitFor(() => expect(h.post).toHaveBeenCalledOnce());
    tap();
    h.data.auth = auth('two'); h.data.sessionEpoch++; h.data.authDataChanged.next();
    reply.next(receipt(h.post.mock.calls[0][1].installationId));
    await old;
    await h.service['tail'];
    expect(h.actions).not.toHaveBeenCalled();
    expect(h.del).not.toHaveBeenCalled();
    expect(h.post).toHaveBeenCalledTimes(2);
    const prior = h.post.mock.calls[0][1].installationId;
    expect(h.post.mock.calls[1][1].installationId).not.toBe(prior);
    expect(storage.set.mock.calls.filter(([, row]) => row.serverId).map(([, row]) => row.account)).toEqual(['two']);
    expect(native.unregister).toHaveBeenCalledOnce();
  });

  it('requires the original logout scope for late DELETE and rejects incoming taps during cleanup', async () => {
    const reply = new Subject<ReturnType<typeof receipt>>();
    h.post.mockImplementationOnce(() => reply);
    const attempt = h.service.init();
    await vi.waitFor(() => expect(h.post).toHaveBeenCalledOnce());
    const logout = h.service.revokeForLogout();
    const id = h.post.mock.calls[0][1].installationId;
    h.del.mockImplementationOnce(() => of(receipt(id, 'revoked')));
    tap(); notify();
    reply.next(receipt(id));
    await attempt;
    expect(await logout).toBe(true);
    expect(h.del).toHaveBeenCalledOnce();
    expect(h.inbox).not.toHaveBeenCalled();
    expect(h.actions).not.toHaveBeenCalled();
  });
});
