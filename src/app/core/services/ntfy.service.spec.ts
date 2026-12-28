import '@angular/compiler';

import { environment } from 'src/environments/environment';
import { installLabScreenGuard } from 'src/compat/lab-screen-guard';
import { localCapabilities } from 'src/environments/deployment';
import {
  HttpBackend,
  HttpClient,
  provideHttpClient,
} from '@angular/common/http';
import {
  HttpTestingController,
  provideHttpClientTesting,
} from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { convertToParamMap } from '@angular/router';
import type { NavController } from '@ionic/angular/standalone';
import { SecureStorage } from '@aparajita/capacitor-secure-storage';
import { Capacitor, type PluginListenerHandle } from '@capacitor/core';
import { Ntfy, type NtfyMessage, type NtfyStatus } from 'capacitor-ntfy';
import { BehaviorSubject, Subject } from 'rxjs';

import { API } from '../../configs/api.config';
import { GATEWAY_NO_AUTH_REPLAY, ServerInterceptor } from '../injectable/server.interceptor';
import { NTFY_CONFIG } from '../../configs/ntfy.config';
import { setServiceRegion } from '../../configs/service-region.config';
import { DataService } from './data.service';
import { NtfyService } from './ntfy.service';
import { ViewService } from './view.service';
import { NoticeService } from './notice.service';
import { androidMessageAlerts } from './android-message-alerts';
import { AppVisibilityService } from './app-visibility.service';
import { MessageService } from '../../sections/message/message.service';
import { MessagePage } from '../../sections/message/message.page';
import { bindAuthSessionScope, captureAuthSessionScope } from './auth-session-scope';
import type { AuthData } from '../model/data.model';

vi.mock('@capacitor/app', () => ({ App: {
  addListener: async () => ({ remove: async () => {} }), getLaunchUrl: async () => undefined,
} }));
vi.mock('capacitor-android-shortcuts', () => ({ AndroidShortcuts: {
  addListener: async () => ({ remove: async () => {} }),
} }));

vi.mock('@aparajita/capacitor-secure-storage', () => ({
  SecureStorage: {
    setKeyPrefix: vi.fn().mockResolvedValue(undefined),
    get: vi.fn().mockResolvedValue(null),
    set: vi.fn().mockResolvedValue(undefined),
    remove: vi.fn().mockResolvedValue(undefined),
  },
}));

vi.mock('capacitor-ntfy', () => ({
  Ntfy: {
    addListener: vi.fn(),
    getNotificationPermission: vi.fn(),
    requestNotificationPermission: vi.fn(),
    start: vi.fn(),
    stop: vi.fn(),
    getStatus: vi.fn(),
    getMessages: vi.fn(),
    clearMessages: vi.fn(),
    consumeNotificationAction: vi.fn(),
    takeAlarmRecoveryWindow: vi.fn(),
    showRecoveredAlarm: vi.fn(),
  },
}));

interface DataServiceDouble {
  isAuthCommitted: boolean;
  auth: { accessToken: string; uuid?: string } | null;
  user: { id?: string };
  sessionEpoch: number;
  authDataChanged: Subject<void>;
  authCommitCompleted: Subject<number>;
  authRestoreCompleted: BehaviorSubject<boolean>;
  userDataLoader: BehaviorSubject<boolean>;
}

const connectedStatus: NtfyStatus = {
  state: 'connected',
  running: true,
  connected: true,
  batteryOptimizationsIgnored: false,
  notificationPermission: 'granted',
};

const credentials = {
  baseUrl: 'https://ntfy.example.test',
  username: 'subscriber',
  topic: 'private-topic',
  token: 'private-token',
};

const originalDeployment = environment.deployment;
beforeEach(() => { environment.deployment = localCapabilities; });
afterEach(() => { environment.deployment = originalDeployment; });

describe('NtfyService backend installation', () => {
  let service: NtfyService;
  let active: BehaviorSubject<boolean>;
  let httpTesting: HttpTestingController;
  let dataService: DataServiceDouble;
  let messageListener: ((message: NtfyMessage) => void) | null;
  let actionListener: (() => void) | null;
  let statusListener: ((status: NtfyStatus) => void) | null;
  let previewListener: ((value: unknown) => void) | null;
  let offerListener: ((value: unknown) => void) | null;
  let onOfferRegistration: (() => void) | undefined;

  beforeEach(() => {
    // A rejected or short-circuited test must not export a queued bridge reply to the next installation.
    vi.resetAllMocks();
    vi.spyOn(Capacitor, 'getPlatform').mockReturnValue('android');
    messageListener = null;
    actionListener = null;
    statusListener = null;
    previewListener = null;
    offerListener = null;
    onOfferRegistration = undefined;
    active = new BehaviorSubject(true);
    let auth: DataServiceDouble['auth'] = null;
    dataService = {
      isAuthCommitted: true,
      get auth() { return auth; },
      set auth(value) {
        auth = value;
        if (value) bindAuthSessionScope(value as AuthData, captureAuthSessionScope(), () => auth === value);
      },
      authRestoreCompleted: new BehaviorSubject(true),
      user: { id: 'account-a' },
      sessionEpoch: 1,
      authDataChanged: new Subject<void>(),
      authCommitCompleted: new Subject<number>(),
      userDataLoader: new BehaviorSubject(true),
    };

    dataService.auth = { accessToken: 'access-token', uuid: 'account-a' };
    vi.mocked(SecureStorage.setKeyPrefix).mockResolvedValue(undefined);
    vi.mocked(SecureStorage.get).mockResolvedValue(null);
    vi.mocked(SecureStorage.set).mockResolvedValue(undefined);
    vi.mocked(SecureStorage.remove).mockResolvedValue(true);
    vi.mocked(Ntfy.addListener).mockImplementation(async (event, listener) => {
      if (String(event) === 'messageReceived') messageListener = listener as unknown as (message: NtfyMessage) => void;
      if (event === 'notificationAction') actionListener = listener as () => void;
      if (String(event) === 'statusChanged') statusListener = listener as unknown as (status: NtfyStatus) => void;
      if (String(event) === 'alarmPreviewRequested') previewListener = listener as unknown as (value: unknown) => void;
      if (String(event) === 'alarmPreviewOffered') {
        offerListener = listener as unknown as (value: unknown) => void;
        onOfferRegistration?.();
      }
      return { remove: vi.fn().mockResolvedValue(undefined) } as PluginListenerHandle;
    });
    vi.mocked(Ntfy.getNotificationPermission).mockResolvedValue({ state: 'granted' });
    vi.mocked(Ntfy.requestNotificationPermission).mockResolvedValue({ state: 'granted' });
    vi.mocked(Ntfy.getStatus).mockResolvedValue({ ...connectedStatus, state: 'stopped', running: false, connected: false });
    vi.mocked(Ntfy.start).mockResolvedValue(connectedStatus);
    vi.mocked(Ntfy.stop).mockResolvedValue({
      ...connectedStatus,
      state: 'stopped',
      running: false,
      connected: false,
    });
    vi.mocked(Ntfy.getMessages).mockResolvedValue({ messages: [] });
    vi.mocked(Ntfy.clearMessages).mockResolvedValue(undefined);
    vi.mocked(Ntfy.consumeNotificationAction).mockResolvedValue({});

    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
      ],
    });
    service = new NtfyService(
      TestBed.inject(HttpClient),
      dataService as unknown as DataService,
      { active } as AppVisibilityService,
    );
    httpTesting = TestBed.inject(HttpTestingController);
  });

  afterEach(() => {
    vi.useRealTimers();
    try {
      httpTesting.verify();
    } finally {
      TestBed.resetTestingModule();
      vi.restoreAllMocks();
    }
  });

  const running = { ...connectedStatus, baseUrl: credentials.baseUrl, topics: [credentials.topic] };
  const disconnected: NtfyStatus = { ...running, state: 'reconnecting', connected: false };
  function inherit(current: object = storedState(storedActiveInstallation(), [])) {
    vi.mocked(SecureStorage.get).mockImplementation(async key =>
      key === NTFY_CONFIG.secureStorageKey ? current as Record<string, unknown> : null);
    vi.mocked(Ntfy.getStatus).mockResolvedValue(running);
  }

  describe('Android alarm recovery for an existing installation', () => {
    const installation = '0168e44a-4310-4c78-97f6-e70952cbbbcc';
    const topic = 'blinker_' + '1a'.repeat(16);
    const stream = { ...running, topics: [topic] };
    const ticket = { id: 'f1'.repeat(16), startedAgoMs: 7000, endedAgoMs: 15 };
    const alarm = { messageId: '74e910c4-8cb7-4d73-9636-7c2a82a923ec', providerMessageId: 'transport-1' };
    const path = API.NOTIFICATION_INSTALLATIONS.DETAIL(installation) + '/missed-alarm';
    const headers = { 'Cache-Control': 'private, no-store' };
    const bridge = Ntfy as typeof Ntfy & {
      takeAlarmRecoveryWindow: ReturnType<typeof vi.fn>;
      showRecoveredAlarm: ReturnType<typeof vi.fn>;
    };

    async function connect() {
      const record = storedActiveInstallation();
      inherit(storedState({ ...record, serverInstallationId: installation, ntfy: { ...credentials, topic } }, []));
      vi.mocked(Ntfy.getStatus).mockResolvedValue(stream);
      bridge.takeAlarmRecoveryWindow.mockResolvedValue({ window: null });
      bridge.showRecoveredAlarm.mockResolvedValue({ shown: true });
      await service.init();
      await settle();
      httpTesting.expectNone(path);
    }

    describe('posted alarm preview', () => {
      const native = Ntfy as unknown as { applyAlarmPreview?: ReturnType<typeof vi.fn> };
      const card = { topic, ...alarm, ticket: 'c2'.repeat(16) };
      const text = '温室设备：31 C';
      const preview = { ...alarm, text };
      const endpoint = API.NOTIFICATION_INSTALLATIONS.DETAIL(installation) + '/alarm-preview';
      beforeEach(() => { native.applyAlarmPreview = vi.fn().mockResolvedValue({ updated: true }); });
      afterEach(() => { delete native.applyAlarmPreview; });

      const arriving = { ...message(alarm.providerMessageId, { sequence_id: alarm.messageId }), topic };

      describe('per-card preview claims', () => {
        const modern = Ntfy as unknown as { claimAlarmPreview?: ReturnType<typeof vi.fn> };
        const accepted = { claimed: true, remainingMs: 6000 };
        beforeEach(() => { modern.claimAlarmPreview = vi.fn().mockResolvedValue(accepted); });
        afterEach(() => { delete modern.claimAlarmPreview; });

        it('accepts a pending offer drained during registration before the legacy listener exists', async () => {
          let beforeLegacy = false;
          onOfferRegistration = () => {
            beforeLegacy = !previewListener;
            offerListener?.(card);
          };
          await connect();
          expect(beforeLegacy).toBe(true);
          expect(modern.claimAlarmPreview).toHaveBeenCalledOnce();
          httpTesting.expectOne(endpoint).flush({ status: 200, data: { preview } }, { headers });
          await settle();
          expect(native.applyAlarmPreview).toHaveBeenCalledOnce();
          assertUntouched();
        });

        it('registers offers first, confirms the stream before claiming and reads the card only once', async () => {
          await connect();
          expect(vi.mocked(Ntfy.addListener).mock.calls.map(([name]) => String(name))
            .filter(name => name.startsWith('alarmPreview'))).toEqual(['alarmPreviewOffered', 'alarmPreviewRequested']);
          const { finish } = holdVerification('message');
          offerListener?.({ ...card, extra: true });
          offerListener?.(card);
          offerListener?.(card);
          await settle();
          expect(modern.claimAlarmPreview).not.toHaveBeenCalled();
          httpTesting.expectNone(endpoint);
          finish(stream);
          await settle();
          expect(modern.claimAlarmPreview).toHaveBeenCalledExactlyOnceWith({ baseUrl: credentials.baseUrl, ...card });
          const req = httpTesting.expectOne(endpoint);
          expect(req.request.body).toEqual({ installationId: 'client-installation', topic, ...alarm });
          req.flush({ status: 200, data: { preview } }, { headers });
          await settle();
          offerListener?.(card);
          await settle();
          expect(modern.claimAlarmPreview).toHaveBeenCalledOnce();
          expect(native.applyAlarmPreview).toHaveBeenCalledExactlyOnceWith({ baseUrl: credentials.baseUrl, ...card, text });
          assertUntouched();
        });

        it('retains the old shell event without requiring a claim even with a proxy method present', async () => {
          await connect();
          previewListener?.(card);
          await settle();
          httpTesting.expectOne(endpoint).flush({ status: 200, data: { preview } }, { headers });
          await settle();
          expect(modern.claimAlarmPreview).not.toHaveBeenCalled();
          expect(native.applyAlarmPreview).toHaveBeenCalledOnce();
          assertUntouched();
        });

        it.each(['denied', 'expired', 'oversized', 'fraction', 'invalid', 'error', 'switch', 'late'] as const)(
          'does not start HTTP or downgrade an offer on %s', async reason => {
            vi.useFakeTimers();
            vi.spyOn(performance, 'now').mockImplementation(() => Date.now());
            await connect();
            let release!: (value: unknown) => void;
            let fail!: () => void;
            modern.claimAlarmPreview!.mockReturnValueOnce(new Promise((resolve, reject) => {
              release = resolve;
              fail = () => reject(new Error('bridge unavailable'));
            }));
            offerListener?.(card);
            await settle();
            expect(modern.claimAlarmPreview).toHaveBeenCalledOnce();
            httpTesting.expectNone(endpoint);
            if (reason === 'switch') dataService.sessionEpoch++;
            if (reason === 'late') await vi.advanceTimersByTimeAsync(120);
            if (reason === 'error') fail();
            else release({
              claimed: reason === 'invalid' ? 'true' : reason !== 'denied',
              remainingMs: reason === 'expired' ? 0 : reason === 'oversized' ? 8001 :
                reason === 'fraction' ? 7500.5 : reason === 'late' ? 120 : 2000,
            });
            await settle();
            offerListener?.(card);
            previewListener?.(card);
            await settle();
            expect(modern.claimAlarmPreview).toHaveBeenCalledOnce();
            expect(native.applyAlarmPreview).not.toHaveBeenCalled();
            assertUntouched();
          },
        );

        it('subtracts the bridge delay from the original native window before timing out HTTP', async () => {
          vi.useFakeTimers();
          vi.spyOn(performance, 'now').mockImplementation(() => Date.now());
          await connect();
          let release!: (value: unknown) => void;
          modern.claimAlarmPreview!.mockReturnValueOnce(new Promise(resolve => { release = resolve; }));
          offerListener?.(card);
          await settle();
          await vi.advanceTimersByTimeAsync(80);
          release({ claimed: true, remainingMs: 100 });
          await settle();
          const req = httpTesting.expectOne(endpoint);
          await vi.advanceTimersByTimeAsync(21);
          expect(req.cancelled).toBe(true);
          expect(native.applyAlarmPreview).not.toHaveBeenCalled();
          assertUntouched();
        });
      });

      describe('native background preview capability', () => {
        const grants = Ntfy as unknown as {
          prepareAlarmPreviewGrant?: ReturnType<typeof vi.fn>;
          setAlarmPreviewGrant?: ReturnType<typeof vi.fn>;
          clearAlarmPreviewGrant?: ReturnType<typeof vi.fn>;
        };
        const grantPath = API.NOTIFICATION_INSTALLATIONS.DETAIL(installation) + '/alarm-preview-grant';
        const bindingId = 'c0'.repeat(16);
        const credentialSha256 = '0b'.repeat(32);
        const digest = vi.fn();
        const payload = () => ({ grant: 'Z3JhbnQ', expiresAt: Date.now() + 60_000 });
        let original: PropertyDescriptor | undefined;
        let originalRegion: string | null;

        beforeEach(() => {
          originalRegion = localStorage.getItem('service-region');
          original = Object.getOwnPropertyDescriptor(globalThis.crypto, 'subtle');
          digest.mockResolvedValue(new Uint8Array(32).fill(11).buffer);
          Object.defineProperty(globalThis.crypto, 'subtle', { configurable: true, value: { digest } });
          grants.prepareAlarmPreviewGrant = vi.fn().mockResolvedValue({ bindingId });
          grants.setAlarmPreviewGrant = vi.fn().mockResolvedValue({ installed: true });
          grants.clearAlarmPreviewGrant = vi.fn().mockResolvedValue({ cleared: true });
        });

        afterEach(() => {
          if (original) Object.defineProperty(globalThis.crypto, 'subtle', original);
          else Reflect.deleteProperty(globalThis.crypto, 'subtle');
          delete grants.prepareAlarmPreviewGrant;
          delete grants.setAlarmPreviewGrant;
          delete grants.clearAlarmPreviewGrant;
          if (originalRegion === null) localStorage.removeItem('service-region');
          else localStorage.setItem('service-region', originalRegion);
        });

        it('hands off only the current fingerprint and installation without blocking inbox messages', async () => {
          await connect();
          expect(digest).toHaveBeenCalledExactlyOnceWith('SHA-256', new TextEncoder().encode(credentials.token));
          expect(grants.prepareAlarmPreviewGrant).toHaveBeenCalledExactlyOnceWith({
            baseUrl: credentials.baseUrl, topic, credentialSha256,
          });
          const req = httpTesting.expectOne(grantPath);
          expect(req.request.method).toBe('POST');
          expect(req.request.headers.getAll('x-region')).toEqual(['China']);
          expect(req.request.context.get(GATEWAY_NO_AUTH_REPLAY)).toBe(true);
          expect(req.request.body).toEqual({ installationId: 'client-installation', topic, credentialSha256 });
          const ids: string[] = [];
          service.messageIds$.subscribe(id => ids.push(id));
          messageListener?.(arriving);
          await settle();
          expect(ids).toEqual([alarm.messageId]);
          const data = payload();
          req.flush({ status: 200, data }, { headers });
          await settle();
          expect(grants.setAlarmPreviewGrant).toHaveBeenCalledExactlyOnceWith({
            bindingId, gatewayOrigin: 'https://iot.yiyu.pro', serverInstallationId: installation,
            installationId: 'client-installation', topic, credentialSha256, ...data,
          });
          // Native-owned cards emit the regular message only, no JS preview event.
          httpTesting.expectNone(endpoint);
          expect(native.applyAlarmPreview).not.toHaveBeenCalled();
          expect(SecureStorage.set).not.toHaveBeenCalled();
        });

        it.each(['Global', 'Development'] as const)(
          'keeps a valid %s subscription on the original foreground path only', async region => {
            setServiceRegion(region);
            dataService.auth = { accessToken: 'regional', uuid: 'account-a' };
            expect(captureAuthSessionScope().region).toBe(region);
            await connect();
            expect(grants.prepareAlarmPreviewGrant).not.toHaveBeenCalled();
            httpTesting.expectNone(grantPath);
            previewListener?.(card);
            await settle();
            httpTesting.expectOne(endpoint).flush({ status: 200, data: { preview } }, { headers });
            await settle();
            expect(native.applyAlarmPreview).toHaveBeenCalledOnce();
            expect(grants.setAlarmPreviewGrant).not.toHaveBeenCalled();
          },
        );

        it('rejects the pending China binding when the service region changes before issuance', async () => {
          let ready!: () => void;
          grants.prepareAlarmPreviewGrant!.mockReturnValueOnce(new Promise(resolve => {
            ready = () => resolve({ bindingId });
          }));
          await connect();
          expect(grants.prepareAlarmPreviewGrant).toHaveBeenCalledOnce();
          setServiceRegion('Global');
          expect(captureAuthSessionScope().region).toBe('Global');
          ready();
          await settle();
          httpTesting.expectNone(grantPath);
          expect(grants.setAlarmPreviewGrant).not.toHaveBeenCalled();
        });

        it('retires a late China grant on an actual region change with the same account', async () => {
          await connect();
          const req = httpTesting.expectOne(grantPath);
          setServiceRegion('Development');
          expect(captureAuthSessionScope().region).toBe('Development');
          dataService.auth = { accessToken: 'regional', uuid: 'account-a' };
          dataService.authDataChanged.next();
          expect(grants.clearAlarmPreviewGrant).toHaveBeenCalledOnce();
          req.flush({ status: 200, data: payload() }, { headers });
          await settle();
          expect(grants.setAlarmPreviewGrant).not.toHaveBeenCalled();
          httpTesting.expectNone(grantPath);
        });

        it.each(['unsupported', 'native token mismatch', 'invalid binding', 'server token mismatch'] as const)(
          'keeps the foreground ticket fallback on %s', async mode => {
            if (mode === 'unsupported') grants.prepareAlarmPreviewGrant!.mockRejectedValueOnce(new Error('unsupported'));
            if (mode === 'native token mismatch') grants.prepareAlarmPreviewGrant!.mockResolvedValueOnce({ bindingId: null });
            if (mode === 'invalid binding') grants.prepareAlarmPreviewGrant!.mockResolvedValueOnce({ bindingId: 'abc' });
            await connect();
            if (mode === 'server token mismatch') {
              httpTesting.expectOne(grantPath).flush({}, noStoreResponse(403, 'Forbidden'));
            } else httpTesting.expectNone(grantPath);
            await settle();
            expect(grants.setAlarmPreviewGrant).not.toHaveBeenCalled();
            previewListener?.(card);
            await settle();
            httpTesting.expectOne(endpoint).flush({ status: 200, data: { preview } }, { headers });
            await settle();
            expect(native.applyAlarmPreview).toHaveBeenCalledExactlyOnceWith({ baseUrl: credentials.baseUrl, ...card, text });
          },
        );

        it.each(['account', 'epoch', 'token', 'scope', 'installation', 'manual', 'hidden', 'expired', 'cacheable',
          'malformed', 'uncommitted'] as const)('discards a late or unsafe grant on %s', async change => {
          await connect();
          const req = httpTesting.expectOne(grantPath);
          const data = payload();
          const record = Reflect.get(service, 'storedInstallation');
          if (change === 'account') dataService.auth = { accessToken: 'other', uuid: 'account-b' };
          if (change === 'epoch') dataService.sessionEpoch++;
          if (change === 'token') record.ntfy.token = 'rotated';
          if (change === 'scope') record.scope = { ...record.scope, authority: 'https://other.invalid' };
          if (change === 'installation') record.serverInstallationId = 'other';
          if (change === 'manual') record.manualReviewRequired = true;
          if (change === 'hidden') active.next(false);
          if (change === 'expired') data.expiresAt = Date.now();
          if (change === 'malformed') data.grant += '=';
          if (change === 'uncommitted') dataService.isAuthCommitted = false;
          req.flush({ status: 200, data }, change === 'cacheable' ? {} : { headers });
          await settle();
          expect(grants.setAlarmPreviewGrant).not.toHaveBeenCalled();
        });

        it.each(['connected', 'denied', 'write failed'] as const)(
          'waits for confirmed native start and successful recovery storage (%s)', async mode => {
            vi.mocked(Ntfy.getStatus).mockResolvedValue({ ...running, state: 'stopped', connected: false, running: false });
            vi.mocked(Ntfy.start).mockResolvedValueOnce({
              ...stream, notificationPermission: mode === 'denied' ? 'denied' : 'granted',
            });
            let release!: () => void;
            const blocked = new Promise<void>((resolve, reject) => {
              release = () => mode === 'write failed' ? reject(new Error('storage busy')) : resolve();
            });
            vi.mocked(SecureStorage.set).mockResolvedValueOnce(undefined).mockResolvedValueOnce(undefined)
              .mockReturnValueOnce(blocked);
            const init = service.init();
            await settle();
            const registration = httpTesting.expectOne(API.NOTIFICATION_INSTALLATIONS.COLLECTION);
            registration.flush(installationEnvelope(201, registration.request.body.installationId, installation,
              'active', { ...credentials, topic }), noStoreResponse(201, 'Created'));
            await init;
            await settle();
            expect(Ntfy.start).toHaveBeenCalledOnce();
            expect(grants.prepareAlarmPreviewGrant).not.toHaveBeenCalled();
            release();
            await settle();
            if (mode === 'connected') {
              const req = httpTesting.expectOne(grantPath);
              req.flush({ status: 200, data: payload() }, { headers });
              await settle();
              expect(grants.setAlarmPreviewGrant).toHaveBeenCalledOnce();
            } else {
              httpTesting.expectNone(grantPath);
              expect(grants.prepareAlarmPreviewGrant).not.toHaveBeenCalled();
            }
          },
        );

        it('clears immediately on account switch even while the old grant reply and native stop are pending', async () => {
          await connect();
          const req = httpTesting.expectOne(grantPath);
          let finish!: (value: NtfyStatus) => void;
          vi.mocked(Ntfy.stop).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
          dataService.sessionEpoch++;
          dataService.auth = { accessToken: 'other', uuid: 'account-b' };
          dataService.authDataChanged.next();
          expect(grants.clearAlarmPreviewGrant).toHaveBeenCalledOnce();
          req.flush({ status: 200, data: payload() }, { headers });
          await settle();
          expect(grants.setAlarmPreviewGrant).not.toHaveBeenCalled();
          finish({ ...disconnected, state: 'stopped', running: false });
          await settle();
          expect(grants.setAlarmPreviewGrant).not.toHaveBeenCalled();
        });

        it.each(['account-a', 'account-b', 'logout', 'retry', 'profile'] as const)(
          'clears a cold native grant only on a confirmed account change or logout (%s)', async owner => {
            dataService.authRestoreCompleted.next(false);
            dataService.auth = null;
            dataService.userDataLoader.next(false);
            inherit();
            await service.init();
            dataService.sessionEpoch++;
            if (owner === 'retry') Object.assign(dataService, { canRetryAuthRestore: true });
            else if (owner === 'profile') dataService.auth = { accessToken: 'restored' };
            else if (owner !== 'logout') dataService.auth = { accessToken: 'restored', uuid: owner };
            dataService.authDataChanged.next();
            await settle();
            expect(grants.clearAlarmPreviewGrant).not.toHaveBeenCalled();
            dataService.authRestoreCompleted.next(true);
            await settle();
            expect(grants.clearAlarmPreviewGrant).toHaveBeenCalledTimes(owner === 'account-b' || owner === 'logout' ? 1 : 0);
            httpTesting.expectNone(grantPath);
          },
        );

        it('retires an inherited grant when the confirmed region differs', async () => {
          const state = storedState(storedActiveInstallation(), []);
          state.current!.scope = { ...state.current!.scope, authority: 'https://other.invalid' };
          inherit(state);
          await service.init();
          expect(grants.clearAlarmPreviewGrant).toHaveBeenCalledOnce();
          expect(grants.prepareAlarmPreviewGrant).not.toHaveBeenCalled();
        });

        it('keeps the owner fence when startup storage is unavailable', async () => {
          vi.mocked(SecureStorage.get).mockRejectedValueOnce(new Error('storage busy'));
          await service.init();
          expect(grants.clearAlarmPreviewGrant).not.toHaveBeenCalled();
          dataService.sessionEpoch++;
          dataService.auth = { accessToken: 'other', uuid: 'account-b' };
          dataService.authDataChanged.next();
          expect(grants.clearAlarmPreviewGrant).toHaveBeenCalledOnce();
          httpTesting.expectNone(grantPath);
        });
      });

      function holdVerification(trigger: 'message' | 'refresh' | 'reconnect') {
        let finish!: (status: NtfyStatus) => void;
        let reject!: (reason: Error) => void;
        vi.mocked(Ntfy.getStatus).mockReturnValueOnce(new Promise<NtfyStatus>((resolve, fail) => {
          finish = resolve;
          reject = fail;
        }));
        if (trigger === 'refresh') dataService.userDataLoader.next(true);
        else {
          statusListener?.({ ...disconnected, topics: [topic] });
          if (trigger === 'reconnect') statusListener?.(stream);
        }
        messageListener?.(arriving);
        expect(service.confirmationPending()).toBe(true);
        return { finish, reject };
      }

      it.each(['message', 'refresh', 'reconnect'] as const)(
        'delivers the first posted preview once after the matching %s status check', async trigger => {
          await connect();
          const ids: string[] = [];
          service.messageIds$.subscribe(id => ids.push(id));
          const { finish } = holdVerification(trigger);
          previewListener?.({ ...card, topic: 'wrong' });
          previewListener?.({ ...card, extra: true });
          previewListener?.(card);
          previewListener?.(card);
          await settle();
          expect(ids).toEqual([]);
          httpTesting.expectNone(endpoint);
          finish(stream);
          await settle();
          expect(ids).toEqual([alarm.messageId]);
          expect(service.confirmationPending()).toBe(false);
          const req = httpTesting.expectOne(endpoint);
          expect(req.request.body).toEqual({ installationId: 'client-installation', topic, ...alarm });
          expect(req.request.context.get(GATEWAY_NO_AUTH_REPLAY)).toBe(true);
          req.flush({ status: 200, data: { preview } }, { headers });
          await settle();
          expect(native.applyAlarmPreview).toHaveBeenCalledExactlyOnceWith({ baseUrl: credentials.baseUrl, ...card, text });
          assertUntouched();
        },
      );

      it.each(['account', 'epoch', 'record', 'installation', 'client-id', 'credentials', 'token', 'username',
        'topic', 'scope', 'review', 'permission',
        'uncommitted', 'hidden', 'replaced', 'rejected', 'wrong-stream'] as const)(
        'retires a waiting preview on %s', async change => {
          await connect();
          const { finish, reject } = holdVerification('reconnect');
          previewListener?.(card);
          const record = Reflect.get(service, 'storedInstallation');
          if (change === 'account') dataService.auth = { accessToken: 'other', uuid: 'account-b' };
          if (change === 'epoch') dataService.sessionEpoch++;
          if (change === 'record') Reflect.set(service, 'storedInstallation', { ...record });
          if (change === 'installation') record.serverInstallationId = alarm.messageId;
          if (change === 'client-id') record.installationId = 'other-installation';
          if (change === 'credentials') record.ntfy = { ...record.ntfy };
          if (change === 'token') record.ntfy.token += '-rotated';
          if (change === 'username') record.ntfy.username += '-other';
          if (change === 'topic') record.ntfy.topic = 'blinker_' + 'b2'.repeat(16);
          if (change === 'scope') record.scope = { ...record.scope, authority: 'https://other.example' };
          if (change === 'review') record.manualReviewRequired = true;
          if (change === 'uncommitted') dataService.isAuthCommitted = false;
          if (change === 'hidden') active.next(false);
          if (change === 'replaced') {
            statusListener?.({ ...disconnected, topics: [topic] });
            statusListener?.(stream);
          }
          if (change === 'rejected') reject(new Error('bridge unavailable'));
          else if (change === 'permission') finish({ ...stream, notificationPermission: 'denied' });
          else finish(change === 'wrong-stream' ? running : stream);
          await settle();
          expect(native.applyAlarmPreview).not.toHaveBeenCalled();
          assertUntouched();
        },
      );

      it('never starts a status check or subscription from a preview alone', async () => {
        await connect();
        statusListener?.({ ...disconnected, topics: [topic] });
        vi.mocked(Ntfy.getStatus).mockClear();
        previewListener?.(card);
        await settle();
        expect(Ntfy.getStatus).not.toHaveBeenCalled();
        statusListener?.(stream);
        await settle();
        expect(service.confirmationPending()).toBe(false);
        assertUntouched();
      });

      it('drops an expired preview even if the same ticket arrived again before verification', async () => {
        vi.useFakeTimers();
        await connect();
        const { finish } = holdVerification('message');
        previewListener?.(card);
        await vi.advanceTimersByTimeAsync(7000);
        previewListener?.(card);
        await vi.advanceTimersByTimeAsync(1000);
        finish(stream);
        await settle();
        expect(service.confirmationPending()).toBe(false);
        expect(native.applyAlarmPreview).not.toHaveBeenCalled();
        assertUntouched();
      });

      it('bounds the preview HTTP read by the time left after verification', async () => {
        vi.useFakeTimers();
        vi.spyOn(performance, 'now').mockImplementation(() => Date.now());
        await connect();
        const { finish } = holdVerification('message');
        previewListener?.(card);
        await vi.advanceTimersByTimeAsync(7000);
        finish(stream);
        await settle();
        const req = httpTesting.expectOne(endpoint);
        await vi.advanceTimersByTimeAsync(501);
        expect(req.cancelled).toBe(true);
        expect(native.applyAlarmPreview).not.toHaveBeenCalled();
        assertUntouched();
      });

      it('does not replay a queued ticket when the native card disappeared', async () => {
        await connect();
        native.applyAlarmPreview!.mockResolvedValueOnce({ updated: false });
        const { finish } = holdVerification('refresh');
        previewListener?.(card);
        finish(stream);
        await settle();
        httpTesting.expectOne(endpoint).flush({ status: 200, data: { preview } }, { headers });
        await settle();
        previewListener?.(card);
        await settle();
        expect(native.applyAlarmPreview).toHaveBeenCalledTimes(1);
        expect(bridge.showRecoveredAlarm).not.toHaveBeenCalled();
        assertUntouched();
      });

      it('admits only fresh tickets on a second status read after a rejected first read', async () => {
        await connect();
        const { reject } = holdVerification('message');
        previewListener?.(card);
        let finish!: (status: NtfyStatus) => void;
        vi.mocked(Ntfy.getStatus).mockReturnValueOnce(new Promise<NtfyStatus>(resolve => { finish = resolve; }));
        reject(new Error('bridge unavailable'));
        await settle();
        const next = { messageId: '84107316-7fa8-4721-a4f7-10cd0ceee905', providerMessageId: 'transport-2' };
        const nextCard = { ...card, ...next, ticket: 'd3'.repeat(16) };
        messageListener?.({ ...message(next.providerMessageId, { sequence_id: next.messageId }), topic });
        previewListener?.(nextCard);
        httpTesting.expectNone(endpoint);
        finish(stream);
        await settle();
        const req = httpTesting.expectOne(endpoint);
        expect(req.request.body).toEqual({ installationId: 'client-installation', topic, ...next });
        req.flush({ status: 200, data: { preview: { ...next, text } } }, { headers });
        await settle();
        expect(native.applyAlarmPreview).toHaveBeenCalledExactlyOnceWith({ baseUrl: credentials.baseUrl, ...nextCard, text });
        assertUntouched();
      });

      function markedInstallation() {
        const saved = storedState({ ...storedActiveInstallation(), serverInstallationId: installation,
          ntfy: { ...credentials, topic } }, []);
        const record = Object.assign(saved.current!, { manualReviewRequired: true as const });
        inherit(saved);
        bridge.takeAlarmRecoveryWindow.mockResolvedValue({ window: null });
        vi.mocked(Ntfy.getStatus).mockResolvedValue(stream);
        return record;
      }

      function lastReviewFlag() {
        const saved = vi.mocked(SecureStorage.set).mock.calls.at(-1)?.[1] as
          { current: { manualReviewRequired?: true } };
        return saved.current.manualReviewRequired;
      }

      it('holds the first card through a verified recovery write, preserving the opening and its message', async () => {
        const record = markedInstallation();
        const ids: string[] = [];
        service.messageIds$.subscribe(id => ids.push(id));
        let finish!: (status: NtfyStatus) => void;
        vi.mocked(Ntfy.getStatus).mockReturnValueOnce(new Promise<NtfyStatus>(resolve => { finish = resolve; }));
        let release!: () => void;
        vi.mocked(SecureStorage.set).mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
        const init = service.init();
        await settle();
        messageListener?.(arriving);
        previewListener?.(card);
        finish(stream);
        await settle();
        expect(SecureStorage.set).toHaveBeenCalledTimes(1);
        expect(record.manualReviewRequired).toBe(true);
        httpTesting.expectNone(() => true);
        release();
        await init;
        await settle();
        expect(Reflect.get(service, 'storedInstallation')).toBe(record);
        expect(record.manualReviewRequired).toBe(undefined);
        expect(lastReviewFlag()).toBe(undefined);
        expect(ids).toEqual([alarm.messageId]);
        expect(Ntfy.start).not.toHaveBeenCalled();
        httpTesting.expectOne(endpoint).flush({ status: 200, data: { preview } }, { headers });
        await settle();
        expect(native.applyAlarmPreview).toHaveBeenCalledTimes(1);
        httpTesting.expectNone(() => true);
      });

      it.each(['write failure', 'denied', 'pending cleanup', 'bad client', 'missing server',
        'bad server', 'uncommitted', 'credential value', 'credential object', 'server change',
        'unknown scope', 'account switch', 'new epoch', 'replaced', 'logout', 'hidden'] as const)(
        'keeps recovery restricted on %s without a new registration or preview', async change => {
          const record = markedInstallation();
          if (change === 'bad client') record.installationId = 'invalid client id';
          if (change === 'missing server') Reflect.deleteProperty(record, 'serverInstallationId');
          if (change === 'bad server') record.serverInstallationId = 'unknown';
          if (change === 'unknown scope') Reflect.deleteProperty(record, 'scope');
          if (change === 'write failure') vi.mocked(SecureStorage.set).mockRejectedValueOnce(new Error('storage'));
          const ids: string[] = [];
          service.messageIds$.subscribe(id => ids.push(id));
          let finish!: (status: NtfyStatus) => void;
          vi.mocked(Ntfy.getStatus).mockReturnValueOnce(new Promise<NtfyStatus>(resolve => { finish = resolve; }));
          const init = service.init();
          await settle();
          messageListener?.(arriving);
          previewListener?.(card);
          if (change === 'pending cleanup') Reflect.set(service, 'pendingCleanup', [{ ...record }]);
          if (change === 'uncommitted') dataService.isAuthCommitted = false;
          if (change === 'credential value') record.ntfy.token += '-rotated';
          if (change === 'credential object') record.ntfy = { ...record.ntfy };
          if (change === 'server change') record.serverInstallationId = alarm.messageId;
          if (change === 'account switch') dataService.auth = { accessToken: 'other', uuid: 'account-b' };
          if (change === 'new epoch') dataService.sessionEpoch++;
          if (change === 'replaced') Reflect.set(service, 'storedInstallation', { ...record });
          if (change === 'logout') dataService.auth = null;
          if (change === 'hidden') active.next(false);
          finish(change === 'denied' ? { ...stream, notificationPermission: 'denied' } : stream);
          await init;
          previewListener?.(card);
          await settle();
          if (change === 'write failure' || change === 'denied') {
            expect(ids).toEqual([alarm.messageId]);
            expect(service.confirmationPending()).toBe(false);
          }
          expect(SecureStorage.set).toHaveBeenCalledTimes(change === 'write failure' ? 1 : 0);
          expect(record.manualReviewRequired).toBe(true);
          expect(native.applyAlarmPreview).not.toHaveBeenCalled();
          expect(Ntfy.start).not.toHaveBeenCalled();
          httpTesting.expectNone(() => true);
        },
      );

      it('restores the stored restriction when the session changes during the recovery write', async () => {
        const record = markedInstallation();
        let release!: () => void;
        vi.mocked(SecureStorage.set).mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
        const init = service.init();
        await settle();
        expect(SecureStorage.set).toHaveBeenCalledTimes(1);
        previewListener?.(card);
        dataService.sessionEpoch++;
        release();
        await init;
        expect(SecureStorage.set).toHaveBeenCalledTimes(2);
        expect(lastReviewFlag()).toBe(true);
        expect(record.manualReviewRequired).toBe(true);
        httpTesting.expectNone(() => true);
      });

      it.each(['connected', 'starting', 'denied'] as const)(
        'only resolves a new active recovery on a confirmed native start (%s)', async state => {
          vi.mocked(Ntfy.getStatus).mockResolvedValue({ ...running, state: 'stopped', connected: false, running: false });
          vi.mocked(Ntfy.start).mockResolvedValueOnce(state === 'starting'
            ? { ...stream, state: 'starting', connected: false }
            : { ...stream, notificationPermission: state === 'denied' ? 'denied' : 'granted' });
          const init = service.init();
          await settle();
          const req = httpTesting.expectOne(API.NOTIFICATION_INSTALLATIONS.COLLECTION);
          req.flush(installationEnvelope(201, req.request.body.installationId, installation, 'active', { ...credentials, topic }),
            noStoreResponse(201, 'Created'));
          await init;
          await settle();
          expect(Ntfy.start).toHaveBeenCalledTimes(1);
          expect(lastReviewFlag()).toBe(state === 'connected' ? undefined : true);
          previewListener?.(card);
          if (state === 'connected') httpTesting.expectOne(endpoint).flush({ status: 200, data: { preview } }, { headers });
          await settle();
          expect(native.applyAlarmPreview).toHaveBeenCalledTimes(state === 'connected' ? 1 : 0);
          httpTesting.expectNone(() => true);
        },
      );

      it.each(['queued', 'writing', 'replaced'] as const)(
        'confirms ordinary messages without releasing a stalled %s review write', async phase => {
          vi.useFakeTimers();
          const record = markedInstallation();
          const ids: string[] = [];
          service.messageIds$.subscribe(id => ids.push(id));
          let finish!: (status: NtfyStatus) => void;
          vi.mocked(Ntfy.getStatus).mockReturnValueOnce(new Promise<NtfyStatus>(resolve => { finish = resolve; }));
          let release!: () => void;
          const blocked = new Promise<void>(resolve => { release = resolve; });
          let initialized = false;
          const init = service.init().then(() => { initialized = true; });
          await settle();
          if (phase === 'queued') Reflect.set(service, 'storageMutation', blocked);
          else vi.mocked(SecureStorage.set).mockReturnValueOnce(blocked);
          messageListener?.(arriving);
          previewListener?.(card);
          finish(stream);
          await settle();
          let stored = false;
          const queued = (Reflect.get(service, 'storageMutation') as Promise<void>).then(() => { stored = true; });
          await vi.advanceTimersByTimeAsync(10_001);
          expect(initialized).toBe(true);
          expect(service.confirmationPending()).toBe(false);
          expect(ids).toEqual([alarm.messageId]);
          expect(record.manualReviewRequired).toBe(true);
          expect(stored).toBe(false);
          expect(SecureStorage.set).toHaveBeenCalledTimes(phase === 'queued' ? 0 : 1);
          httpTesting.expectNone(() => true);
          const replacement = { ...record, ownerAccountId: 'account-b', installationId: 'new-client' };
          if (phase === 'replaced') {
            dataService.sessionEpoch++;
            dataService.auth = { accessToken: 'other', uuid: 'account-b' };
            Reflect.set(service, 'storedInstallation', replacement);
          }
          release();
          await queued;
          await init;
          expect(record.manualReviewRequired).toBe(true);
          expect(replacement.manualReviewRequired).toBe(true);
          expect(SecureStorage.set).toHaveBeenCalledTimes(phase === 'queued' ? 0 : phase === 'writing' ? 2 : 1);
          if (phase === 'writing') expect(lastReviewFlag()).toBe(true);
          expect(native.applyAlarmPreview).not.toHaveBeenCalled();
          httpTesting.expectNone(() => true);
        },
      );

      async function startWithPendingReview() {
        vi.useFakeTimers();
        vi.mocked(Ntfy.getStatus).mockResolvedValue({ ...running, state: 'stopped', connected: false, running: false });
        let connected!: (status: NtfyStatus) => void;
        vi.mocked(Ntfy.start).mockReturnValueOnce(new Promise<NtfyStatus>(resolve => { connected = resolve; }));
        let release!: () => void;
        vi.mocked(SecureStorage.set).mockResolvedValueOnce(undefined).mockResolvedValueOnce(undefined)
          .mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
        let initialized = false;
        const init = service.init().then(() => { initialized = true; });
        await settle();
        const req = httpTesting.expectOne(API.NOTIFICATION_INSTALLATIONS.COLLECTION);
        req.flush(installationEnvelope(200, req.request.body.installationId, installation, 'active', { ...credentials, topic }),
          noStoreResponse(200, 'OK'));
        await settle();
        await vi.advanceTimersByTimeAsync(9900);
        connected(stream);
        await settle();
        expect(SecureStorage.set).toHaveBeenCalledTimes(3);
        expect(Reflect.get(service, 'nativeStartInFlight')).toBe(null);
        expect(initialized).toBe(true);
        expect(service.confirmationPending()).toBe(false);
        const ids: string[] = [];
        service.messageIds$.subscribe(id => ids.push(id));
        vi.mocked(Ntfy.getStatus).mockClear();
        messageListener?.(arriving);
        previewListener?.(card);
        previewListener?.(card);
        await settle();
        expect(ids).toEqual([alarm.messageId]);
        httpTesting.expectNone(() => true);
        return { release, init, ids };
      }

      it('releases a connected native start at 9.9s without waiting for the third storage write', async () => {
        const { release, init, ids } = await startWithPendingReview();
        await vi.advanceTimersByTimeAsync(10_001);
        expect(ids).toEqual([alarm.messageId]);
        expect(Reflect.get(service, 'storedInstallation').manualReviewRequired).toBe(true);
        expect(Ntfy.start).toHaveBeenCalledTimes(1);
        httpTesting.expectNone(() => true);
        release();
        await init;
        await settle();
        expect(lastReviewFlag()).toBe(true);
        expect(native.applyAlarmPreview).not.toHaveBeenCalled();
        httpTesting.expectNone(() => true);
      });

      it.each(['committed', 'switch', 'expired', 'replaced stream'] as const)(
        'keeps the first posted card only for its connected start review (%s)', async outcome => {
          const { release, init } = await startWithPendingReview();
          if (outcome === 'switch') {
            dataService.sessionEpoch++;
            dataService.auth = { accessToken: 'other', uuid: 'account-b' };
          }
          if (outcome === 'expired') await vi.advanceTimersByTimeAsync(1001);
          if (outcome === 'replaced stream') statusListener?.({ ...disconnected, topics: [topic] });
          httpTesting.expectNone(() => true);
          release();
          await init;
          await settle();
          if (outcome === 'committed') {
            expect(lastReviewFlag()).toBe(undefined);
            const req = httpTesting.expectOne(endpoint);
            expect(req.request.body).toEqual({ installationId: Reflect.get(service, 'storedInstallation').installationId,
              topic, ...alarm });
            expect(req.request.context.get(GATEWAY_NO_AUTH_REPLAY)).toBe(true);
            req.flush({ status: 200, data: { preview } }, { headers });
            await settle();
            expect(native.applyAlarmPreview).toHaveBeenCalledExactlyOnceWith({ baseUrl: credentials.baseUrl, ...card, text });
          } else {
            expect(lastReviewFlag()).toBe(true);
            expect(native.applyAlarmPreview).not.toHaveBeenCalled();
          }
          expect(Ntfy.getStatus).not.toHaveBeenCalled();
          expect(Ntfy.start).toHaveBeenCalledTimes(1);
          httpTesting.expectNone(() => true);
        },
      );

      it.each(['foreground', 'background'])('updates only the posted card in %s without a receipt or a new post', async phase => {
        await connect();
        if (phase === 'background') active.next(false);
        previewListener?.(card);
        previewListener?.(card);
        const req = httpTesting.expectOne(endpoint);
        expect(req.request.context.get(GATEWAY_NO_AUTH_REPLAY)).toBe(true);
        expect(req.request.body).toEqual({ installationId: 'client-installation', topic, ...alarm });
        req.flush({ status: 200, data: { preview } }, { headers });
        await settle();
        expect(native.applyAlarmPreview).toHaveBeenCalledExactlyOnceWith({ baseUrl: credentials.baseUrl, ...card, text });
        expect(bridge.showRecoveredAlarm).not.toHaveBeenCalled();
        assertUntouched();
      });

      it('keeps a different in-flight detail and its unread state while the preview completes first', async () => {
        await connect();
        const inbox = new MessageService(TestBed.inject(HttpClient),
          Object.assign(dataService, { authDataExpire: new Subject<boolean>() }) as unknown as DataService,
          { active } as AppVisibilityService, service);
        const id = '161efde9-69be-4f84-b3dd-73363d5b05eb';
        const pending = inbox.getMessage(id);
        const detail = httpTesting.expectOne(API.MESSAGE.DETAIL(id));
        previewListener?.(card);
        httpTesting.expectOne(endpoint).flush({ status: 200, data: { preview } }, { headers });
        await settle();
        expect(native.applyAlarmPreview).toHaveBeenCalledExactlyOnceWith({ baseUrl: credentials.baseUrl, ...card, text });
        const other = { id, body: '另一台设备的详情', type: 'device.alarm', category: 'device_alarm', unread: true, readAt: null };
        detail.flush({ status: 200, data: other });
        expect(await pending).toMatchObject(other);
        assertUntouched();
      });

      it.each(['switch', 'logout', 'disconnect', 'provider', 'message', 'control', 'cacheable', 'error'] as const)(
        'retains generic text after %s', async reason => {
          await connect();
          previewListener?.({ ...card, topic: 'wrong' });
          previewListener?.({ ...card, text: 'untrusted' });
          previewListener?.(card);
          const req = httpTesting.expectOne(endpoint);
          if (reason === 'switch') dataService.sessionEpoch++;
          if (reason === 'logout') dataService.auth = null;
          if (reason === 'disconnect') statusListener?.({ ...disconnected, topics: [topic] });
          const value = reason === 'provider' ? { ...preview, providerMessageId: 'other' }
            : reason === 'message' ? { ...preview, messageId: installation }
            : reason === 'control' ? { ...preview, text: 'line\nbreak' } : preview;
          if (reason === 'error') req.flush({}, { status: 404, statusText: 'Not Found' });
          else req.flush({ status: 200, data: { preview: value } }, reason === 'cacheable' ? {} : { headers });
          await settle();
          expect(native.applyAlarmPreview).not.toHaveBeenCalled();
          assertUntouched();
        },
      );

      it.each(['gateway', 'native'])('does not retry an unanswered %s preview operation', async stalled => {
        vi.useFakeTimers();
        await connect();
        native.applyAlarmPreview!.mockReturnValueOnce(new Promise(() => {}));
        previewListener?.(card);
        const pending = httpTesting.expectOne(endpoint);
        if (stalled === 'native') pending.flush({ status: 200, data: { preview } }, { headers });
        await vi.advanceTimersByTimeAsync(9000);
        if (stalled === 'gateway') expect(pending.cancelled).toBe(true);
        expect(native.applyAlarmPreview).toHaveBeenCalledTimes(stalled === 'native' ? 1 : 0);
        expect(bridge.showRecoveredAlarm).not.toHaveBeenCalled();
        assertUntouched();
      });

      it.each(['accepted', 'still-empty', 'retired'])('rechecks the same late delivery once (%s)', async state => {
        vi.useFakeTimers();
        await connect();
        previewListener?.(card);
        httpTesting.expectOne(endpoint).flush({ status: 200, data: { preview: null } }, { headers });
        await vi.advanceTimersByTimeAsync(499);
        httpTesting.expectNone(endpoint);
        if (state === 'retired') dataService.sessionEpoch++;
        await vi.advanceTimersByTimeAsync(1);
        if (state !== 'retired') {
          httpTesting.expectOne(endpoint).flush({ status: 200, data: { preview: state === 'accepted' ? preview : null } }, { headers });
        }
        await vi.advanceTimersByTimeAsync(8000);
        expect(native.applyAlarmPreview).toHaveBeenCalledTimes(state === 'accepted' ? 1 : 0);
        assertUntouched();
      });
    });

    async function reconnect() {
      bridge.takeAlarmRecoveryWindow.mockResolvedValueOnce({ window: ticket });
      statusListener?.({ ...disconnected, topics: [topic] });
      statusListener?.(stream);
      statusListener?.(stream);
      await settle();
      return httpTesting.expectOne(path);
    }

    it('checks the original installation once and posts just the two confirmed IDs without marking read', async () => {
      await connect();
      const ids = vi.fn();
      service.messageIds$.subscribe(ids);
      const request = await reconnect();
      expect(request.request.method).toBe('POST');
      expect(request.request.context.get(GATEWAY_NO_AUTH_REPLAY)).toBe(true);
      expect(request.request.body).toEqual({
        installationId: 'client-installation', topic, startedAgoMs: 7000, endedAgoMs: 15,
      });
      request.flush({ status: 200, data: { alarm } }, { headers });
      await settle();
      expect(bridge.showRecoveredAlarm).toHaveBeenCalledTimes(1);
      expect(bridge.showRecoveredAlarm).toHaveBeenCalledWith({
        baseUrl: credentials.baseUrl, topic, windowId: ticket.id, ...alarm,
      });
      expect(ids).not.toHaveBeenCalled();
      expect(service.confirmationPending()).toBe(false);
      assertUntouched();
    });

    it.each(['logout', 'switch', 'pause', 'disconnect', 'live', 'uncommitted', 'channel'] as const)(
      'drops a late alarm check on %s', async mode => {
        await connect();
        const request = await reconnect();
        if (mode === 'logout') dataService.auth = null;
        if (mode === 'switch') dataService.sessionEpoch++;
        if (mode === 'uncommitted') dataService.isAuthCommitted = false;
        if (mode === 'pause') active.next(false);
        if (mode === 'disconnect') statusListener?.({ ...disconnected, topics: [topic] });
        if (mode === 'channel') vi.spyOn(androidMessageAlerts, 'blocked').mockResolvedValue(true);
        if (mode === 'live') messageListener?.({ ...message('live', { sequence_id: alarm.messageId }), topic });
        request.flush({ status: 200, data: { alarm } }, { headers });
        await settle();
        expect(bridge.showRecoveredAlarm).not.toHaveBeenCalled();
        httpTesting.expectNone(() => true);
      },
    );

    it.each(['old gateway', 'cacheable', 'no candidate', 'bad ID', 'payload'] as const)(
      'keeps normal inbox recovery without a card for %s', async mode => {
        await connect();
        const inbox = vi.fn();
        service.inboxRecovered$.subscribe(inbox);
        const request = await reconnect();
        if (mode === 'old gateway') request.flush({}, { status: 404, statusText: 'Not Found' });
        else {
          const value = mode === 'no candidate' ? null : mode === 'bad ID' ? { ...alarm, providerMessageId: '../bad' }
            : mode === 'payload' ? { ...alarm, title: 'untrusted' } : alarm;
          request.flush({ status: 200, data: { alarm: value } }, mode === 'cacheable' ? {} : { headers });
        }
        await settle();
        expect(bridge.showRecoveredAlarm).not.toHaveBeenCalled();
        expect(inbox).toHaveBeenCalledTimes(1);
        expect(service.confirmationPending()).toBe(false);
        assertUntouched();
      },
    );

    it('keeps the one-shot lookup across a same-session account refresh', async () => {
      await connect();
      const request = await reconnect();
      const count = bridge.takeAlarmRecoveryWindow.mock.calls.length;
      dataService.userDataLoader.next(true);
      await settle();
      request.flush({ status: 200, data: { alarm } }, { headers });
      await settle();
      expect(bridge.takeAlarmRecoveryWindow).toHaveBeenCalledTimes(count);
      expect(bridge.showRecoveredAlarm).toHaveBeenCalledTimes(1);
    });

    it('leaves an incoming notification tap in charge while its native read is pending', async () => {
      await connect();
      const request = await reconnect();
      const taps = vi.fn();
      service.notificationActions$.subscribe(taps);
      let finish!: () => void;
      vi.mocked(Ntfy.consumeNotificationAction).mockImplementationOnce(() => new Promise(resolve => {
        finish = () => resolve({ message: { ...message('tap', { sequence_id: alarm.messageId }), topic } });
      }));
      actionListener?.();
      await settle();
      request.flush({ status: 200, data: { alarm } }, { headers });
      await settle();
      finish();
      await settle();
      expect(taps).toHaveBeenCalledWith(alarm.messageId);
      expect(bridge.showRecoveredAlarm).not.toHaveBeenCalled();
    });

    it('lets a late click outrank gap recovery on return without holding up foreground verification', async () => {
      await connect();
      const taps = vi.fn();
      service.notificationActions$.subscribe(taps);
      let finish!: () => void;
      vi.mocked(Ntfy.consumeNotificationAction).mockImplementationOnce(() => new Promise(resolve => {
        finish = () => resolve({ message: { ...message('tap', { sequence_id: alarm.messageId }), topic } });
      }));
      actionListener?.();
      active.next(false);
      const beforeResume = bridge.takeAlarmRecoveryWindow.mock.calls.length;
      active.next(true);
      await settle();
      expect(service.confirmationPending()).toBe(false);
      expect(bridge.takeAlarmRecoveryWindow).toHaveBeenCalledTimes(beforeResume);
      dataService.userDataLoader.next(true);
      await settle();
      finish();
      await settle();
      expect(taps).toHaveBeenCalledExactlyOnceWith(alarm.messageId);
      assertUntouched();
    });

    it.each(['empty', 'failed', 'next pause'] as const)(
      'preserves an unconsumed recovery window after a late %s tap read', async outcome => {
        await connect();
        let finish!: () => void;
        vi.mocked(Ntfy.consumeNotificationAction).mockImplementationOnce(() => new Promise((resolve, reject) => {
          finish = () => outcome === 'failed' ? reject(new Error('read interrupted')) : resolve({});
        }));
        actionListener?.();
        active.next(false);
        const beforeResume = bridge.takeAlarmRecoveryWindow.mock.calls.length;
        bridge.takeAlarmRecoveryWindow.mockResolvedValueOnce({ window: ticket });
        active.next(true);
        await settle();
        expect(service.confirmationPending()).toBe(false);
        expect(bridge.takeAlarmRecoveryWindow).toHaveBeenCalledTimes(beforeResume);
        if (outcome === 'next pause') active.next(false);
        finish();
        await settle();
        if (outcome === 'next pause') {
          expect(bridge.takeAlarmRecoveryWindow).toHaveBeenCalledTimes(beforeResume);
          httpTesting.expectNone(path);
        } else {
          expect(bridge.takeAlarmRecoveryWindow).toHaveBeenCalledTimes(beforeResume + 1);
          httpTesting.expectOne(path).flush({ status: 200, data: { alarm } }, { headers });
          await settle();
          expect(bridge.showRecoveredAlarm).toHaveBeenCalledOnce();
        }
        assertUntouched();
      });

    it('uses a native window from the background on foreground verification even without an interruption event', async () => {
      await connect();
      active.next(false);
      await settle();
      bridge.takeAlarmRecoveryWindow.mockResolvedValueOnce({ window: ticket });
      active.next(true);
      await settle();
      httpTesting.expectOne(path).flush({ status: 200, data: { alarm } }, { headers });
      await settle();
      expect(bridge.showRecoveredAlarm).toHaveBeenCalledTimes(1);
      assertUntouched();
    });

    it('does not send stale, reversed or unproven windows, or retry an unsupported bridge', async () => {
      await connect();
      for (const window of [{ ...ticket, startedAgoMs: 900001 }, { ...ticket, endedAgoMs: 7000 },
        { ...ticket, id: '' }, { ...ticket, endedAgoMs: -1 }, { ...ticket, startedAgoMs: 99.7 }, null]) {
        if (window) bridge.takeAlarmRecoveryWindow.mockResolvedValueOnce({ window });
        else bridge.takeAlarmRecoveryWindow.mockRejectedValueOnce(new Error('not implemented'));
        statusListener?.({ ...disconnected, topics: [topic] });
        statusListener?.(stream);
        await settle();
        expect(service.confirmationPending()).toBe(false);
        assertUntouched();
      }
      expect(bridge.showRecoveredAlarm).not.toHaveBeenCalled();
    });
  });

  function assertUntouched() {
    for (const call of [Ntfy.start, Ntfy.stop, Ntfy.clearMessages, Ntfy.requestNotificationPermission,
      SecureStorage.remove, SecureStorage.set]) expect(call).not.toHaveBeenCalled();
    httpTesting.expectNone(() => true);
  }

  it.each(['prefix', 'read', 'message-listener', 'tap-listener'] as const)(
    'recovers one owned notification stream on return after a temporary startup failure (%s)', async failure => {
      inherit();
      const error = new Error('bridge temporarily unavailable');
      const remove = vi.fn().mockResolvedValue(undefined);
      const retired: Array<(value: NtfyMessage) => void> = [];
      if (failure === 'prefix') vi.mocked(SecureStorage.setKeyPrefix).mockRejectedValueOnce(error);
      if (failure === 'read') vi.mocked(SecureStorage.get).mockRejectedValueOnce(error);
      if (failure === 'message-listener') vi.mocked(Ntfy.addListener).mockRejectedValueOnce(error);
      if (failure === 'tap-listener') {
        vi.mocked(Ntfy.addListener).mockImplementationOnce(async (_, listener) => {
          retired.push(listener as unknown as (value: NtfyMessage) => void);
          return { remove };
        }).mockRejectedValueOnce(error);
      }
      const taps: string[] = [], ids: string[] = [];
      service.notificationActions$.subscribe(id => taps.push(id));
      service.messageIds$.subscribe(id => ids.push(id));
      vi.mocked(Ntfy.consumeNotificationAction).mockResolvedValueOnce({
        message: message('clicked', { sequence_id: 'while-locked' }),
      });
      await service.init();
      expect(service.confirmationPending()).toBe(true);
      expect(remove).toHaveBeenCalledTimes(failure === 'tap-listener' ? 1 : 0);
      active.next(false);
      await settle();
      expect(Ntfy.getStatus).not.toHaveBeenCalled();
      expect(Ntfy.consumeNotificationAction).not.toHaveBeenCalled();

      const before = vi.mocked(Ntfy.addListener).mock.calls.length;
      active.next(true);
      await settle();
      expect(service.confirmationPending()).toBe(false);
      expect(taps).toEqual(['while-locked']);
      expect(Ntfy.consumeNotificationAction).toHaveBeenCalledOnce();
      expect(Ntfy.getStatus).toHaveBeenCalledOnce();
      for (const listener of retired) listener(message('stale', { sequence_id: 'retired-listener' }));
      messageListener?.(message('new', { sequence_id: 'later' }));
      expect(ids).toEqual(['later']);
      active.next(false);
      active.next(true);
      await settle();
      expect(Ntfy.getStatus).toHaveBeenCalledTimes(2);
      expect(taps).toEqual(['while-locked']);
      expect(vi.mocked(Ntfy.addListener).mock.calls.slice(before).map(([event]) => event))
        .toEqual(['messageReceived', 'notificationAction', 'statusChanged']);
      expect(SecureStorage.setKeyPrefix).toHaveBeenCalledTimes(failure === 'prefix' ? 2 : 1);
      assertUntouched();
    },
  );

  it('does not start a competing recovery while another foreground is still waiting for storage', async () => {
    inherit();
    let release!: () => void;
    vi.mocked(SecureStorage.setKeyPrefix).mockRejectedValueOnce(new Error('busy'))
      .mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
    await service.init();
    active.next(false); active.next(true);
    await settle();
    active.next(false); active.next(true);
    void service.init();
    await settle();
    expect(SecureStorage.setKeyPrefix).toHaveBeenCalledTimes(2);
    expect(Ntfy.addListener).not.toHaveBeenCalled();
    release();
    await settle();
    expect(Ntfy.addListener).toHaveBeenCalledTimes(3);
    expect(Ntfy.getStatus).toHaveBeenCalledOnce();
    expect(service.confirmationPending()).toBe(false);
    assertUntouched();
  });

  it('coalesces foreground returns while a partial listener is retiring, even if its removal rejects', async () => {
    inherit();
    let release!: () => void;
    const remove = vi.fn(() => new Promise<void>((_, reject) => {
      release = () => reject(new Error('native removal failed'));
    }));
    let oldListener!: (value: NtfyMessage) => void;
    vi.mocked(Ntfy.addListener).mockImplementationOnce(async (_, listener) => {
      oldListener = listener as unknown as (value: NtfyMessage) => void;
      return { remove };
    }).mockRejectedValueOnce(new Error('tap listener failed'));
    const ids: string[] = [];
    service.messageIds$.subscribe(id => ids.push(id));
    const startup = service.init();
    await settle();
    expect(remove).toHaveBeenCalledOnce();
    active.next(false); active.next(true);
    active.next(false); active.next(true);
    await settle();
    expect(Ntfy.addListener).toHaveBeenCalledTimes(2);
    expect(Ntfy.getStatus).not.toHaveBeenCalled();
    release();
    await startup;
    await settle();
    expect(Ntfy.addListener).toHaveBeenCalledTimes(5);
    expect(Ntfy.getStatus).toHaveBeenCalledOnce();
    oldListener(message('old', { sequence_id: 'retired' }));
    messageListener?.(message('current', { sequence_id: 'active' }));
    expect(ids).toEqual(['active']);
    assertUntouched();
  });

  it.each(['logout', 'account', 'foreign-stream'] as const)(
    'does not consume a previous installation tap after a startup retry with %s', async change => {
      inherit();
      vi.mocked(SecureStorage.get).mockRejectedValueOnce(new Error('storage busy'));
      const taps = vi.fn(), ids = vi.fn();
      service.notificationActions$.subscribe(taps);
      service.messageIds$.subscribe(ids);
      await service.init();
      active.next(false);
      if (change === 'foreign-stream') {
        vi.mocked(Ntfy.getStatus).mockResolvedValue({ ...running, topics: ['other-topic'] });
      } else {
        dataService.sessionEpoch++;
        dataService.auth = change === 'logout' ? null : { accessToken: 'other', uuid: 'account-b' };
        dataService.authDataChanged.next();
      }
      active.next(true);
      await settle();
      expect(Ntfy.addListener).toHaveBeenCalledTimes(3);
      messageListener?.(message('previous', { sequence_id: 'old-account' }));
      actionListener?.();
      await settle();
      expect(service.confirmationPending()).toBe(true);
      expect(Ntfy.consumeNotificationAction).not.toHaveBeenCalled();
      expect(taps).not.toHaveBeenCalled();
      expect(ids).not.toHaveBeenCalled();
      assertUntouched();
    },
  );

  it('keeps a malformed installation untouched across startup retries', async () => {
    inherit({ version: 2, current: { broken: true }, pendingCleanup: [] });
    await service.init();
    active.next(false); active.next(true);
    await settle();
    expect(Ntfy.addListener).not.toHaveBeenCalled();
    expect(Ntfy.consumeNotificationAction).not.toHaveBeenCalled();
    expect(Ntfy.getStatus).not.toHaveBeenCalled();
    expect(service.confirmationPending()).toBe(true);
    assertUntouched();
  });

  it('does not restart, register or discard a live Android stream on cold start or same-session token refresh', async () => {
    inherit();
    await service.init();
    dataService.auth = { accessToken: 'rotated', uuid: 'account-a' };
    dataService.authDataChanged.next();
    await settle();
    expect(service.confirmationPending()).toBe(false);
    expect(Ntfy.getStatus).toHaveBeenCalledTimes(2);
    assertUntouched();
  });

  it.each(['denied', 'prompt'] as const)('keeps inbox delivery while Android permission is %s and rechecks on return', async permission => {
    inherit();
    const ids: string[] = [];
    service.messageIds$.subscribe(id => ids.push(id));
    await service.init();
    active.next(false);
    vi.mocked(Ntfy.getStatus).mockResolvedValueOnce({ ...running, notificationPermission: permission });
    active.next(true); await settle();
    messageListener?.(message('a', { sequence_id: 'inbox-only' }));
    expect(ids).toEqual(['inbox-only']);
    expect(service.confirmationPending()).toBe(false);
    active.next(false); active.next(true); await settle();
    expect(service.confirmationPending()).toBe(false);
    expect(Ntfy.getStatus).toHaveBeenCalledTimes(3);
    expect(Ntfy.getNotificationPermission).not.toHaveBeenCalled();
    assertUntouched();
  });

  it('resumes registration after the Android notification channel is enabled in system settings', async () => {
    vi.spyOn(androidMessageAlerts, 'blocked').mockResolvedValueOnce(true).mockResolvedValue(false);
    await service.init();
    assertUntouched();
    active.next(false); active.next(true);
    await settle();
    const request = httpTesting.expectOne(API.NOTIFICATION_INSTALLATIONS.COLLECTION);
    request.flush(installationEnvelope(200, request.request.body.installationId, 'server-installation', 'active', credentials),
      noStoreResponse(200, 'OK'));
    await settle();
    expect(Ntfy.start).toHaveBeenCalledOnce();
    expect(Ntfy.requestNotificationPermission).not.toHaveBeenCalled();
  });

  it.each(['waitingForNetwork', 'reconnecting'] as const)(
    'keeps an offline startup pending after a permission change (%s) without accepting taps', async state => {
      inherit();
      const offline: NtfyStatus = { ...disconnected, state, notificationPermission: 'denied' };
      vi.mocked(Ntfy.getStatus).mockResolvedValue(offline);
      await service.init();
      expect(service.confirmationPending()).toBe(true);
      statusListener?.(offline);
      statusListener?.({ ...offline, state: 'connecting' });

      // Changing the permission in Settings need not bring back the network.
      active.next(false);
      vi.mocked(Ntfy.getStatus).mockResolvedValue(disconnected);
      active.next(true); await settle();
      expect(service.confirmationPending()).toBe(true);
      statusListener?.(offline);
      expect(Ntfy.getStatus).toHaveBeenCalledTimes(2);
      expect(Ntfy.consumeNotificationAction).not.toHaveBeenCalled();
      assertUntouched();
    },
  );

  it.each(['hide', 'switch', 'topic', 'origin', 'stopped', 'inconsistent'] as const)(
    'does not consume taps from an obsolete or unrelated offline snapshot (%s)', async change => {
      inherit();
      let release!: (value: NtfyStatus) => void;
      vi.mocked(Ntfy.getStatus).mockReturnValueOnce(new Promise(resolve => { release = resolve; }));
      const starting = service.init();
      await settle();
      expect(Ntfy.getStatus).toHaveBeenCalledOnce();
      const offline: NtfyStatus = { ...disconnected, notificationPermission: 'denied' };
      if (change === 'hide') active.next(false);
      if (change === 'switch') ++dataService.sessionEpoch;
      if (change === 'topic') offline.topics = ['other'];
      if (change === 'origin') offline.baseUrl = 'https://other.example.test';
      if (change === 'stopped') { offline.running = false; offline.state = 'stopped'; }
      if (change === 'inconsistent') offline.state = 'connected';
      release(offline); await starting;
      expect(service.confirmationPending()).toBe(true);
      expect(Ntfy.consumeNotificationAction).not.toHaveBeenCalled();
      assertUntouched();
    },
  );

  it('recovers an existing stream on native reconnect without changing foreground or re-registering', async () => {
    inherit();
    vi.mocked(Ntfy.getStatus).mockResolvedValueOnce(disconnected);
    const ids: string[] = [], taps: string[] = [];
    service.messageIds$.subscribe(id => ids.push(id));
    service.notificationActions$.subscribe(id => taps.push(id));
    await service.init();
    expect(service.confirmationPending()).toBe(true);
    const first = message('transport', { sequence_id: 'first-id' });
    vi.mocked(Ntfy.consumeNotificationAction).mockResolvedValueOnce({ message: first });
    statusListener?.(running);
    statusListener?.(running);
    messageListener?.(first);
    messageListener?.({ ...first, topic: 'another-topic', raw: { sequence_id: 'foreign' } });
    expect(ids).toEqual([]);
    await settle();
    expect(service.confirmationPending()).toBe(false);
    expect(Ntfy.getStatus).toHaveBeenCalledTimes(2);
    messageListener?.(first);
    expect(ids).toEqual(['first-id']);
    expect(taps).toEqual(['first-id']);
    expect(Ntfy.consumeNotificationAction).toHaveBeenCalledOnce();
    assertUntouched();
  });

  it.each(['waitingForNetwork', 'reconnecting', 'connecting'] as const)('reconciles the real inbox once after an offline resume (%s)', async state => {
    inherit();
    const inbox = new MessageService(TestBed.inject(HttpClient),
      Object.assign(dataService, { authDataExpire: new Subject<boolean>() }) as unknown as DataService,
      { active } as AppVisibilityService, service);
    const flush = (ids: string[]) => {
      httpTesting.expectOne(req => req.url === API.MESSAGE.COLLECTION && req.method === 'GET')
        .flush({ status: 200, data: { items: ids.map(id => ({ id, category: 'device_sharing', unread: true })), nextCursor: null } });
      httpTesting.expectOne(API.MESSAGE.UNREAD_SUMMARY).flush({
        status: 200,
        data: { total: ids.length, categories: ids.length ? { device_sharing: ids.length } : {}, beforeCursor: ids[0] ?? null },
      });
    };
    const initialized = inbox.init();
    flush([]);
    await initialized;
    await service.init();
    active.next(false);
    // Android has advanced its cursor in the background. The open event
    // does not guarantee a new delivery of this business message.
    const missed = message('cursor', { sequence_id: 'already-received' });
    messageListener?.(missed);
    await settle();
    const offline: NtfyStatus = { ...disconnected, state, lastMessageId: 'cursor' };
    statusListener?.(offline);
    vi.mocked(Ntfy.getStatus).mockResolvedValueOnce(offline);
    active.next(true);
    await settle();
    httpTesting.expectOne(req => req.url === API.MESSAGE.COLLECTION).error(new ProgressEvent('offline'));
    httpTesting.expectOne(API.MESSAGE.UNREAD_SUMMARY).error(new ProgressEvent('offline'));
    await settle();
    expect(inbox.errorMessage).toContain('网络');
    statusListener?.(running);
    statusListener?.(running);
    await settle();
    expect(service.confirmationPending()).toBe(false);
    flush(['already-received']);
    await settle();
    expect(inbox.items.map(item => item.id)).toEqual(['already-received']);
    expect(inbox.unreadTotal).toBe(1);
    expect(inbox.unreadUnavailable).toBe(false);
    expect(inbox.errorMessage).toBeNull();
    statusListener?.({ ...running, streamEvent: 'keepalive' });
    messageListener?.(missed);
    await settle();
    expect(Ntfy.getMessages).not.toHaveBeenCalled();
    assertUntouched();
  });

  it.each(['read', 'event', 'foreign'] as const)(
    'reconciles a live Android handoff during a same-account user refresh (%s)', async mode => {
      inherit();
      const recovered = vi.fn();
      service.inboxRecovered$.subscribe(recovered);
      await service.init();
      const connecting: NtfyStatus = { ...disconnected, state: 'connecting' };
      let finish!: (status: NtfyStatus) => void;
      vi.mocked(Ntfy.getStatus).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
      dataService.userDataLoader.next(true);
      await settle();
      if (mode === 'read') finish(connecting);
      else statusListener?.(mode === 'event' ? connecting : { ...connecting, topics: ['unrelated'] });
      await settle();
      expect(service.confirmationPending()).toBe(true);
      expect(recovered).not.toHaveBeenCalled();
      statusListener?.(running);
      await settle();
      if (mode !== 'read') finish(connecting); // obsolete native read
      await settle();
      expect(service.confirmationPending()).toBe(false);
      expect(recovered).toHaveBeenCalledTimes(mode === 'foreign' ? 0 : 1);
      if (mode !== 'foreign') expect(recovered.mock.calls[0][0]()).toBe(true);
      assertUntouched();
    },
  );

  it.each(['cold', 'foreign', 'event-only', 'unconfirmed', 'new-session'] as const)(
    'does not manufacture an inbox recovery from a connecting status (%s)', async condition => {
      inherit();
      const recovered = vi.fn();
      service.inboxRecovered$.subscribe(recovered);
      const connecting: NtfyStatus = { ...disconnected, state: 'connecting' };
      if (condition !== 'cold') {
        await service.init();
        active.next(false);
        statusListener?.(connecting);
        if (condition === 'new-session') {
          dataService.sessionEpoch++;
          dataService.auth = { accessToken: 'new-login', uuid: 'account-a' };
        }
      }
      if (condition === 'event-only') vi.mocked(Ntfy.getStatus).mockResolvedValueOnce(running);
      else if (condition === 'unconfirmed') vi.mocked(Ntfy.getStatus).mockRejectedValueOnce(new Error('bridge'));
      else vi.mocked(Ntfy.getStatus).mockResolvedValueOnce(
        condition === 'foreign' ? { ...connecting, topics: ['different'] } : connecting,
      );
      if (condition === 'cold') await service.init();
      else active.next(true);
      await settle();
      statusListener?.(running);
      await settle();
      expect(recovered).not.toHaveBeenCalled();
      assertUntouched();
    },
  );

  it('requires an owned interruption and a fresh verified reply, never a foreground read or heartbeat alone', async () => {
    inherit();
    const recovered = vi.fn();
    service.inboxRecovered$.subscribe(recovered);
    await service.init();
    active.next(false);
    statusListener?.(disconnected);
    active.next(true);
    await settle();
    statusListener?.({ ...running, streamEvent: 'keepalive' });
    statusListener?.({ ...disconnected, topics: ['foreign'] });
    statusListener?.(running);
    await settle();
    expect(recovered).not.toHaveBeenCalled();
    statusListener?.(disconnected);
    statusListener?.(disconnected);
    vi.mocked(Ntfy.getStatus).mockResolvedValueOnce({ ...running, topics: ['foreign'] });
    statusListener?.(running);
    await settle();
    expect(recovered).not.toHaveBeenCalled();
    statusListener?.(running);
    await settle();
    expect(recovered).toHaveBeenCalledOnce();
    const [current] = recovered.mock.calls[0];
    expect(current()).toBe(true);
    statusListener?.({ ...running, streamEvent: 'keepalive' });
    dataService.authDataChanged.next();
    await settle();
    expect(recovered).toHaveBeenCalledOnce();
    expect(current()).toBe(false);
    assertUntouched();
  });

  it.each(['hide', 'switch', 'disconnect', 'logout'] as const)(
    'retires a verified inbox recovery before the queued read on %s', async change => {
      inherit();
      let current!: () => boolean;
      service.inboxRecovered$.subscribe(check => { current = check; });
      await service.init();
      statusListener?.({ ...disconnected, state: 'connecting' });
      statusListener?.(running);
      await settle();
      expect(current()).toBe(true);
      if (change === 'hide') active.next(false);
      if (change === 'disconnect') statusListener?.(disconnected);
      if (change === 'switch') {
        dataService.sessionEpoch++;
        dataService.auth = { accessToken: 'other-token', uuid: 'account-b' };
      }
      if (change === 'logout') {
        const stop = service.revokeForLogout();
        expect(current()).toBe(false);
        await settle();
        httpTesting.expectOne(API.NOTIFICATION_INSTALLATIONS.DETAIL('server-installation'))
          .flush(installationEnvelope(200, 'client-installation', 'server-installation', 'revoked'), noStoreResponse(200, 'OK'));
        expect(await stop).toBe(true);
      }
      expect(current()).toBe(false);
    },
  );

  it.each(['open', 'message', 'tap'] as const)(
    'rechecks an overlapping %s when a foreground status read captured an earlier disconnect', async hint => {
      inherit();
      const incoming = message('event', { sequence_id: 'overlap' });
      const ids: string[] = [], taps: string[] = [];
      service.messageIds$.subscribe(id => ids.push(id));
      service.notificationActions$.subscribe(id => taps.push(id));
      let finish!: (status: NtfyStatus) => void;
      vi.mocked(Ntfy.getStatus).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
      const init = service.init();
      await settle();
      if (hint === 'message') messageListener?.(incoming);
      else if (hint === 'tap') {
        vi.mocked(Ntfy.consumeNotificationAction).mockResolvedValueOnce({ message: incoming });
        actionListener?.();
      } else statusListener?.(running);
      expect(Ntfy.getStatus).toHaveBeenCalledOnce();
      expect(Ntfy.consumeNotificationAction).not.toHaveBeenCalled();
      finish(disconnected);
      await init;
      expect(Ntfy.getStatus).toHaveBeenCalledTimes(2);
      expect(service.confirmationPending()).toBe(false);
      expect(ids).toEqual(hint === 'message' ? ['overlap'] : []);
      expect(taps).toEqual(hint === 'tap' ? ['overlap'] : []);
      assertUntouched();
    },
  );

  it.each(['message', 'tap'] as const)(
    'recovers a lone %s without an open event when its own Android status read rejects', async hint => {
      inherit();
      vi.mocked(Ntfy.getStatus).mockResolvedValueOnce(disconnected);
      const recovered = vi.fn(), ids = vi.fn(), taps = vi.fn();
      service.inboxRecovered$.subscribe(recovered);
      service.messageIds$.subscribe(ids);
      service.notificationActions$.subscribe(taps);
      await service.init();
      const first = message('only', { sequence_id: 'first-id' });
      vi.mocked(Ntfy.getStatus).mockRejectedValueOnce(new Error('bridge busy'));
      if (hint === 'message') messageListener?.(first);
      else {
        vi.mocked(Ntfy.consumeNotificationAction).mockResolvedValueOnce({ message: first });
        actionListener?.();
      }
      expect(Ntfy.consumeNotificationAction).not.toHaveBeenCalled();
      await settle();
      expect(service.confirmationPending()).toBe(false);
      expect(Ntfy.getStatus).toHaveBeenCalledTimes(3);
      expect(recovered).toHaveBeenCalledOnce();
      expect(Ntfy.consumeNotificationAction).toHaveBeenCalledOnce();
      if (hint === 'message') messageListener?.(first);
      expect(ids.mock.calls).toEqual(hint === 'message' ? [['first-id']] : []);
      expect(taps.mock.calls).toEqual(hint === 'tap' ? [['first-id']] : []);
      assertUntouched();
    },
  );

  it.each(['reject', 'timeout', 'foreign-stream', 'foreign-tap', 'switch', 'offline', 'malformed'] as const)(
    'keeps one lone tap scoped and bounded after %s', async change => {
      vi.useFakeTimers();
      inherit();
      vi.mocked(Ntfy.getStatus).mockResolvedValueOnce(disconnected);
      const taps = vi.fn();
      service.notificationActions$.subscribe(taps);
      await service.init();
      if (change === 'timeout') vi.mocked(Ntfy.getStatus).mockImplementationOnce(() => new Promise(() => {}));
      else if (change === 'offline') vi.mocked(Ntfy.getStatus).mockResolvedValueOnce(disconnected);
      else if (change === 'malformed') vi.mocked(Ntfy.getStatus).mockResolvedValueOnce(null as unknown as NtfyStatus);
      else vi.mocked(Ntfy.getStatus).mockRejectedValueOnce(new Error('bridge busy'));
      if (change === 'reject') vi.mocked(Ntfy.getStatus).mockRejectedValueOnce(new Error('still busy'));
      if (change === 'foreign-stream') vi.mocked(Ntfy.getStatus).mockResolvedValueOnce({ ...running, topics: ['other'] });
      const first = message('only', { sequence_id: 'first-id' });
      vi.mocked(Ntfy.consumeNotificationAction).mockResolvedValueOnce({
        message: change === 'foreign-tap' ? { ...first, topic: 'other' } : first,
      });
      actionListener?.();
      if (change === 'switch') {
        dataService.sessionEpoch++;
        dataService.auth = { accessToken: 'other-token', uuid: 'account-b' };
      }
      await vi.advanceTimersByTimeAsync(20_000);
      expect(Ntfy.getStatus).toHaveBeenCalledTimes(['switch', 'timeout', 'offline', 'malformed'].includes(change) ? 2 : 3);
      expect(Ntfy.consumeNotificationAction).toHaveBeenCalledTimes(change === 'foreign-tap' ? 1 : 0);
      expect(taps).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
      assertUntouched();
    },
  );

  it.each(['open', 'message', 'tap'] as const)(
    'rechecks one overlapping %s if Android rejects the original reconnect read', async hint => {
      inherit();
      vi.mocked(Ntfy.getStatus).mockResolvedValueOnce(disconnected);
      const recovered = vi.fn(), ids = vi.fn(), taps = vi.fn();
      service.inboxRecovered$.subscribe(recovered);
      service.messageIds$.subscribe(ids);
      service.notificationActions$.subscribe(taps);
      await service.init();
      const incoming = message('event', { sequence_id: 'first-id' });
      vi.mocked(Ntfy.getStatus).mockRejectedValueOnce(new Error('bridge busy'));
      statusListener?.(running);
      if (hint === 'tap') vi.mocked(Ntfy.consumeNotificationAction).mockResolvedValueOnce({ message: incoming });
      for (let i = 0; i < 2; ++i) {
        if (hint === 'message') messageListener?.(incoming);
        else if (hint === 'tap') actionListener?.();
        else statusListener?.(running);
      }
      expect(Ntfy.getStatus).toHaveBeenCalledTimes(2);
      expect(ids).not.toHaveBeenCalled(); expect(taps).not.toHaveBeenCalled();
      await settle();
      expect(Ntfy.getStatus).toHaveBeenCalledTimes(3);
      expect(service.confirmationPending()).toBe(false);
      expect(recovered).toHaveBeenCalledOnce();
      expect(ids.mock.calls).toEqual(hint === 'message' ? [['first-id']] : []);
      expect(taps.mock.calls).toEqual(hint === 'tap' ? [['first-id']] : []);
      expect(Ntfy.consumeNotificationAction).toHaveBeenCalledOnce();
      assertUntouched();
    },
  );

  it.each(['logout', 'switch', 'foreign-message', 'no-hint'] as const)(
    'does not recheck a rejected Android read without a still-current hint (%s)', async change => {
      inherit();
      vi.mocked(Ntfy.getStatus).mockResolvedValueOnce(disconnected);
      const delivery = vi.fn();
      service.inboxRecovered$.subscribe(delivery);
      service.messageIds$.subscribe(delivery);
      await service.init();
      vi.mocked(Ntfy.getStatus).mockRejectedValueOnce(new Error('bridge busy'));
      statusListener?.(running);
      const incoming = message('event', { sequence_id: 'first-id' });
      if (change === 'foreign-message') messageListener?.({ ...incoming, topic: 'other' });
      if (change === 'switch' || change === 'logout') messageListener?.(incoming);
      if (change === 'switch') {
        dataService.sessionEpoch++;
        dataService.auth = { accessToken: 'other-token', uuid: 'account-b' };
      }
      const logout = change === 'logout' ? service.revokeForLogout() : null;
      await settle();
      if (logout) {
        httpTesting.expectOne(API.NOTIFICATION_INSTALLATIONS.DETAIL('server-installation'))
          .flush(installationEnvelope(200, 'client-installation', 'server-installation', 'revoked'), noStoreResponse(200, 'OK'));
        expect(await logout).toBe(true);
      } else assertUntouched();
      expect(delivery).not.toHaveBeenCalled();
      expect(Ntfy.getStatus).toHaveBeenCalledTimes(2);
      expect(Ntfy.consumeNotificationAction).not.toHaveBeenCalled();
    },
  );

  it.each(['logout', 'foreign', 'reject'] as const)(
    'discards buffered delivery after a rejected reconnect read followed by %s, without a retry loop', async outcome => {
      inherit();
      vi.mocked(Ntfy.getStatus).mockResolvedValueOnce(disconnected);
      const delivery = vi.fn();
      service.inboxRecovered$.subscribe(delivery);
      service.messageIds$.subscribe(delivery);
      service.notificationActions$.subscribe(delivery);
      await service.init();
      let finish!: (status: NtfyStatus) => void, fail!: (error: Error) => void;
      vi.mocked(Ntfy.getStatus).mockRejectedValueOnce(new Error('bridge busy'))
        .mockImplementationOnce(() => new Promise((resolve, reject) => { finish = resolve; fail = reject; }));
      const incoming = message('event', { sequence_id: 'first-id' });
      statusListener?.(running); messageListener?.(incoming);
      await settle();
      expect(Ntfy.getStatus).toHaveBeenCalledTimes(3);
      statusListener?.(running); actionListener?.(); messageListener?.(incoming);
      const logout = outcome === 'logout' ? service.revokeForLogout() : null;
      if (outcome === 'reject') fail(new Error('still busy'));
      else finish(outcome === 'foreign' ? { ...running, topics: ['other'] } : running);
      await settle();
      if (logout) {
        httpTesting.expectOne(API.NOTIFICATION_INSTALLATIONS.DETAIL('server-installation'))
          .flush(installationEnvelope(200, 'client-installation', 'server-installation', 'revoked'), noStoreResponse(200, 'OK'));
        expect(await logout).toBe(true);
        statusListener?.(running); actionListener?.(); messageListener?.(incoming);
        await settle();
      } else assertUntouched();
      expect(Ntfy.getStatus).toHaveBeenCalledTimes(3);
      expect(Ntfy.consumeNotificationAction).not.toHaveBeenCalled();
      expect(delivery).not.toHaveBeenCalled();
    },
  );

  it('lets a tap request a status read after an unseen reconnect, without trusting the event', async () => {
    inherit();
    vi.mocked(Ntfy.getStatus).mockResolvedValueOnce(disconnected);
    const taps: string[] = [];
    service.notificationActions$.subscribe(id => taps.push(id));
    await service.init();
    vi.mocked(Ntfy.consumeNotificationAction).mockResolvedValueOnce({message: message('tap', {sequence_id: 'real'})});
    vi.mocked(Ntfy.getStatus).mockResolvedValueOnce({ ...running, topics: ['other'] });
    actionListener?.();
    await settle();
    expect(Ntfy.consumeNotificationAction).not.toHaveBeenCalled();
    actionListener?.();
    await settle();
    expect(taps).toEqual(['real']);
    expect(Ntfy.consumeNotificationAction).toHaveBeenCalledOnce();
    assertUntouched();
  });

  it.each(['disconnected', 'topic', 'source', 'hide', 'exit', 'new-account'] as const)(
    'bounds coalesced reads and rejects stale notification hints after %s', async change => {
      inherit();
      const ids: string[] = [];
      service.messageIds$.subscribe(id => ids.push(id));
      let finish!: (status: NtfyStatus) => void, retry!: (status: NtfyStatus) => void;
      vi.mocked(Ntfy.getStatus)
        .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
        .mockImplementationOnce(() => new Promise(resolve => { retry = resolve; }));
      const init = service.init();
      await settle();
      const incoming = message('queued', {sequence_id: 'queued'});
      messageListener?.(incoming);
      statusListener?.(running);
      finish(disconnected);
      await settle();
      expect(Ntfy.getStatus).toHaveBeenCalledTimes(2);
      statusListener?.(running);
      actionListener?.();
      messageListener?.(incoming);
      if (change === 'hide') active.next(false);
      if (change === 'exit') statusListener?.(disconnected);
      if (change === 'new-account') dataService.sessionEpoch++;
      retry(change === 'disconnected' ? disconnected : change === 'topic' ? {...running, topics: ['other']}
        : change === 'source' ? {...running, baseUrl: 'https://other.example'} : running);
      await init;
      expect(ids).toEqual([]);
      expect(service.confirmationPending()).toBe(true);
      expect(Ntfy.getStatus).toHaveBeenCalledTimes(2);
      expect(Ntfy.consumeNotificationAction).not.toHaveBeenCalled();
      assertUntouched();
    },
  );

  it('rechecks the first valid live message after a failed open without another native open event', async () => {
    inherit();
    vi.mocked(Ntfy.getStatus).mockResolvedValueOnce(disconnected);
    const ids: string[] = [];
    service.messageIds$.subscribe(id => ids.push(id));
    await service.init();
    vi.mocked(Ntfy.getStatus).mockRejectedValueOnce(new Error('bridge busy'));
    statusListener?.(running);
    await settle();
    messageListener?.({ ...message('other', { sequence_id: 'other' }), topic: 'unrelated' });
    messageListener?.(message('invalid', {}));
    expect(Ntfy.getStatus).toHaveBeenCalledTimes(2);
    for (const sequence_id of ['live1', 'live2', 'live2']) messageListener?.(message('m', { sequence_id }));
    expect(ids).toEqual([]);
    await settle();
    expect(Ntfy.getStatus).toHaveBeenCalledTimes(3);
    expect(ids).toEqual(['live1', 'live2']);
    expect(service.confirmationPending()).toBe(false);
    assertUntouched();
  });

  it.each(['auth', 'user'])('keeps the first message and a consumed tap during a same-account %s refresh', async source => {
    inherit();
    vi.mocked(Ntfy.getStatus).mockResolvedValueOnce(disconnected);
    const ids: string[] = [], taps: string[] = [];
    service.messageIds$.subscribe(id => ids.push(id));
    service.notificationActions$.subscribe(id => taps.push(id));
    await service.init();
    const refresh = () => {
      if (source === 'auth') {
        dataService.auth = { accessToken: 'renewed', uuid: 'account-a' };
        dataService.authDataChanged.next();
      } else dataService.userDataLoader.next(true);
    };
    let resume!: (status: NtfyStatus) => void;
    let finish!: (value: { message: NtfyMessage }) => void;
    vi.mocked(Ntfy.getStatus).mockImplementationOnce(() => new Promise(resolve => { resume = resolve; }));
    vi.mocked(Ntfy.consumeNotificationAction).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    statusListener?.(running);
    const first = message('first', { sequence_id: 'first' });
    messageListener?.(first);
    refresh();
    resume(running);
    await settle();
    expect(ids).toEqual(['first']);
    refresh();
    await settle();
    finish({ message: first });
    await settle();
    expect(taps).toEqual(['first']);
    expect(Ntfy.getStatus).toHaveBeenCalledTimes(2);
    expect(Ntfy.consumeNotificationAction).toHaveBeenCalledOnce();
    assertUntouched();
  });

  it('retires a connected stream immediately and ignores a delayed open from the previous connection', async () => {
    inherit();
    const ids: string[] = [];
    service.messageIds$.subscribe(id => ids.push(id));
    await service.init();
    statusListener?.(disconnected);
    expect(service.confirmationPending()).toBe(true);
    let finish!: (state: NtfyStatus) => void;
    vi.mocked(Ntfy.getStatus).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    statusListener?.(running);
    messageListener?.(message('a', {sequence_id:'old'}));
    statusListener?.(disconnected);
    finish(running);
    await settle();
    expect(service.confirmationPending()).toBe(true);
    statusListener?.(running);
    await settle();
    messageListener?.(message('b', {sequence_id:'new'}));
    expect(ids).toEqual(['new']);
    assertUntouched();
  });

  it('treats a native event only as a hint and never routes queued ids after a mismatched snapshot', async () => {
    inherit();
    const ids: string[] = [];
    service.messageIds$.subscribe(id => ids.push(id));
    vi.mocked(Ntfy.getStatus).mockResolvedValueOnce(disconnected);
    await service.init();
    vi.mocked(Ntfy.getStatus).mockResolvedValueOnce({ ...running, topics: ['other'] });
    statusListener?.(running);
    messageListener?.(message('a', {sequence_id:'old'}));
    await settle();
    expect(Ntfy.getStatus).toHaveBeenCalledTimes(2);
    expect(service.confirmationPending()).toBe(true);
    expect(Ntfy.consumeNotificationAction).not.toHaveBeenCalled();
    statusListener?.(running);
    await settle();
    expect(service.confirmationPending()).toBe(false);
    expect(ids).toEqual([]);
    assertUntouched();
  });

  it.each(['hide', 'switch', 'timeout'])('discards messages queued during an obsolete reconnect (%s)', async action => {
    vi.useFakeTimers();
    inherit();
    vi.mocked(Ntfy.getStatus).mockResolvedValueOnce(disconnected);
    await service.init();
    const ids: string[] = [];
    service.messageIds$.subscribe(id => ids.push(id));
    let finish!: (status: NtfyStatus) => void;
    vi.mocked(Ntfy.getStatus).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    statusListener?.(running);
    messageListener?.(message('transport', { sequence_id: 'queued' }));
    if (action === 'hide') active.next(false);
    if (action === 'switch') {
      dataService.sessionEpoch++;
      dataService.auth = { accessToken: 'new-token', uuid: 'account-b' };
    }
    if (action === 'timeout') await vi.advanceTimersByTimeAsync(10_000);
    finish(running);
    await settle();
    statusListener?.({ ...running, baseUrl: '%%' });
    expect(ids).toEqual([]);
    expect(service.confirmationPending()).toBe(true);
    expect(Ntfy.consumeNotificationAction).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    assertUntouched();
  });

  it('finishes checking a connected stream even when the tap bridge hangs and ignores its late reply', async () => {
    vi.useFakeTimers();
    inherit();
    const taps: string[] = [];
    service.notificationActions$.subscribe(id => taps.push(id));
    let finish!: (value: { message: NtfyMessage }) => void;
    vi.mocked(Ntfy.consumeNotificationAction).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const init = service.init();
    await vi.advanceTimersByTimeAsync(10_000);
    await init;
    finish({ message: message('late', { sequence_id: 'late' }) });
    await settle();
    expect(taps).toEqual([]);
    expect(service.confirmationPending()).toBe(false);
    expect(Ntfy.consumeNotificationAction).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
    assertUntouched();
  });

  it('does not confirm a fresh native start until the provider stream actually opens', async () => {
    vi.mocked(Ntfy.start).mockResolvedValueOnce({ ...running, state:'starting', connected:false });
    const init = service.init();
    await settle();
    const request = httpTesting.expectOne(API.NOTIFICATION_INSTALLATIONS.COLLECTION);
    request.flush(installationEnvelope(200, request.request.body.installationId,
      'server-installation', 'active', credentials), noStoreResponse(200, 'OK'));
    await init;
    expect(service.confirmationPending()).toBe(true);
    expect(Ntfy.getMessages).not.toHaveBeenCalled();
    vi.mocked(Ntfy.getStatus).mockResolvedValueOnce(running);
    statusListener?.(running);
    await settle();
    expect(service.confirmationPending()).toBe(false);
    expect(Ntfy.start).toHaveBeenCalledOnce();
    httpTesting.expectNone(() => true);
  });

  it('retains a pre-scope v2 installation without replaying a token or consuming private notifications', async () => {
    const v2 = storedState(storedActiveInstallation(), []);
    delete (v2.current as {scope?: unknown}).scope;
    inherit(v2);
    const ids: string[] = [];
    service.messageIds$.subscribe(id => ids.push(id));
    await service.init();
    messageListener?.(message('m', { sequence_id: 'old' }));
    expect(ids).toEqual([]);
    expect(Ntfy.consumeNotificationAction).not.toHaveBeenCalled();
    expect(service.confirmationPending()).toBe(true);
    assertUntouched();
  });

  it('defers restoration without assuming a missing account or uuid means logout', async () => {
    inherit();
    dataService.authRestoreCompleted.next(false);
    dataService.auth = null;
    dataService.userDataLoader.next(false);
    await service.init();
    dataService.sessionEpoch++;
    dataService.auth = { accessToken: 'restored' };
    dataService.authDataChanged.next();
    dataService.authRestoreCompleted.next(true);
    await settle();
    expect(Ntfy.getStatus).not.toHaveBeenCalled();
    expect(service.confirmationPending()).toBe(true);
    assertUntouched();
    dataService.auth = { accessToken: 'restored', uuid: 'account-a' };
    dataService.authDataChanged.next();
    await settle();
    expect(service.confirmationPending()).toBe(false);
    assertUntouched();
  });

  it.each(['other-owner', 'other-region', 'other-authority', 'invalid-storage', 'retired'] as const)(
    'never sends current credentials or recovers a stored stream with %s', async kind => {
      const v2 = storedState(storedActiveInstallation(), []);
      if (kind === 'other-owner') v2.current!.ownerAccountId = 'different';
      if (kind === 'other-authority') v2.current!.scope = { ...captureAuthSessionScope(), authority: 'https://foreign.example' };
      if (kind === 'other-region') v2.current!.scope = { ...captureAuthSessionScope(), region: 'Development' };
      inherit(kind === 'invalid-storage' ? { version: 11 } : v2);
      if (kind === 'retired') bindAuthSessionScope(dataService.auth as AuthData, captureAuthSessionScope(), () => false);
      await service.init();
      expect(service.confirmationPending()).toBe(true);
      expect(Ntfy.consumeNotificationAction).not.toHaveBeenCalled();
      expect(Ntfy.getStatus).not.toHaveBeenCalled();
      assertUntouched();
    },
  );

  it.each(['stopped', 'unknown', 'wrong-origin', 'foreign-topic', 'extra-topic', 'old-plugin'] as const)(
    'keeps an inherited subscription pending on %s without prompting or routing', async kind => {
      inherit();
      if (kind === 'old-plugin') vi.mocked(Ntfy.getStatus).mockRejectedValue(new Error('unsupported'));
      else vi.mocked(Ntfy.getStatus).mockResolvedValue({
        ...running,
        ...(kind === 'stopped' ? { state: 'stopped' as const, running: false, connected: false } : {}),
        ...(kind === 'unknown' ? { topics: undefined } : {}),
        ...(kind === 'foreign-topic' ? { topics: ['another-topic'] } : {}),
        ...(kind === 'extra-topic' ? { topics: [credentials.topic, 'other'] } : {}),
        ...(kind === 'wrong-origin' ? { baseUrl: 'https://another.example' } : {}),
      });
      const received: string[] = [];
      service.messageIds$.subscribe(id => received.push(id));
      await service.init();
      messageListener?.(message('m', { sequence_id: 'old' }));
      expect(received).toEqual([]);
      expect(service.confirmationPending()).toBe(true);
      expect(Ntfy.consumeNotificationAction).not.toHaveBeenCalled();
      assertUntouched();
    },
  );

  const stopped = { ...running, state: 'stopped' as const, running: false, connected: false };

  it('registers once when the user profile arrives before the login storage commit', async () => {
    vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(true);
    const data = new DataService();
    await data.init();
    const notifications = new NtfyService(TestBed.inject(HttpClient), data, { active } as AppVisibilityService);
    await notifications.init();
    const changed = vi.fn();
    const watch = data.authDataChanged.subscribe(changed);
    let release!: () => void;
    vi.mocked(SecureStorage.set).mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
    const login = data.setAuthData({ accessToken: 'a', refreshToken: 'r', tokenType: 'bearer' });
    await settle();
    expect(release).toBeTypeOf('function');
    data.loadGatewayUser({
      id: 'account-a', nickname: null, email: 'user@example.test', phone: null, avatar: null,
      subscription_plan: null, permissions: [], rbac_permissions: [], entitlements: {},
    });
    await settle();
    expect(data.auth?.uuid).toBe('account-a');
    expect(data.isAuthCommitted).toBe(false);
    httpTesting.expectNone(() => true);
    expect(Ntfy.start).not.toHaveBeenCalled();
    changed.mockClear();
    release();
    expect(await login).toBe(true);
    await settle();
    expect(data.isAuthCommitted).toBe(true);
    expect(changed).not.toHaveBeenCalled();
    watch.unsubscribe();
    const req = httpTesting.expectOne(API.NOTIFICATION_INSTALLATIONS.COLLECTION);
    req.flush(installationEnvelope(200, req.request.body.installationId, 'server-installation', 'active', credentials),
      noStoreResponse(200, 'OK'));
    await settle();
    expect(Ntfy.start).toHaveBeenCalledOnce();
  });

  it.each(['granted', 'denied'] as const)('waits for the first Android permission choice (%s) before registering', async choice => {
    const empty = { ...connectedStatus, state: 'stopped' as const, running: false, connected: false };
    vi.mocked(Ntfy.getStatus).mockResolvedValue({ ...empty, notificationPermission: 'prompt' });
    vi.mocked(Ntfy.getNotificationPermission).mockResolvedValue({ state: 'prompt' });
    let answer!: (value: { state: typeof choice }) => void;
    vi.mocked(Ntfy.requestNotificationPermission).mockReturnValueOnce(new Promise(resolve => { answer = resolve; }));
    dataService.isAuthCommitted = false;
    await service.init();
    expect(Ntfy.requestNotificationPermission).not.toHaveBeenCalled();
    dataService.isAuthCommitted = true;
    dataService.userDataLoader.next(true);
    await settle();
    expect(Ntfy.requestNotificationPermission).toHaveBeenCalledOnce();
    httpTesting.expectNone(() => true);
    vi.mocked(Ntfy.getStatus).mockResolvedValue({ ...empty, notificationPermission: choice });
    vi.mocked(Ntfy.getNotificationPermission).mockResolvedValue({ state: choice });
    answer({ state: choice });
    if (choice === 'denied') {
      await settle();
      httpTesting.expectNone(() => true);
      expect(Ntfy.start).not.toHaveBeenCalled();
      active.next(false);
      vi.mocked(Ntfy.getStatus).mockResolvedValue(empty);
      vi.mocked(Ntfy.getNotificationPermission).mockResolvedValue({ state: 'granted' });
      active.next(true);
    }
    await settle();
    const req = httpTesting.expectOne(API.NOTIFICATION_INSTALLATIONS.COLLECTION);
    req.flush(installationEnvelope(200, req.request.body.installationId, 'server-installation', 'active', credentials),
      noStoreResponse(200, 'OK'));
    await settle();
    expect(Ntfy.start).toHaveBeenCalledOnce();
    expect(Ntfy.requestNotificationPermission).toHaveBeenCalledOnce();
    expect(Ntfy.getNotificationPermission).toHaveBeenCalledOnce();
  });

  it('resumes the same first registration if the active reply arrived in the background', async () => {
    const init = service.init();
    await settle();
    const first = httpTesting.expectOne(API.NOTIFICATION_INSTALLATIONS.COLLECTION);
    const reply = installationEnvelope(200, first.request.body.installationId, 'server', 'active', credentials);
    active.next(false);
    first.flush(reply, noStoreResponse(200, 'OK'));
    await init;
    expect(Ntfy.start).not.toHaveBeenCalled();
    active.next(true);
    await settle();
    const retry = httpTesting.expectOne(API.NOTIFICATION_INSTALLATIONS.COLLECTION);
    expect(retry.request.body).toEqual(first.request.body);
    expect(retry.request.headers.get('Idempotency-Key')).toBe(first.request.headers.get('Idempotency-Key'));
    retry.flush(reply, noStoreResponse(200, 'OK'));
    await settle();
    expect(Ntfy.start).toHaveBeenCalledOnce();
  });

  const expired = { ...disconnected, lastError: 'ntfy HTTP 401', lastMessageId: 'same-cursor' };
  const renewed = { ...credentials, token: 'renewed-token' };

  function initRejectedStream(status: NtfyStatus = expired) {
    inherit();
    vi.mocked(Ntfy.getStatus).mockResolvedValue(status);
    return service.init();
  }

  it.each(['401', '403'])('rechecks a foreground rejection after an established stream loses HTTP %s', async code => {
    vi.useFakeTimers();
    inherit();
    await service.init();
    expect(service.confirmationPending()).toBe(false);
    const denied = { ...expired, lastError: 'ntfy HTTP ' + code };
    // Native reconnect attempts first announce the transition without an error.
    const reconnecting = { ...disconnected, lastMessageId: denied.lastMessageId };
    vi.mocked(Ntfy.getStatus).mockResolvedValue(denied);
    statusListener?.(reconnecting);
    statusListener?.(denied);
    statusListener?.(denied);
    await settle();
    const first = httpTesting.expectOne(API.NOTIFICATION_INSTALLATIONS.COLLECTION);
    expect(first.request.body).toEqual({ installationId: 'client-installation', platform: 'android' });
    expect(first.request.context.get(GATEWAY_NO_AUTH_REPLAY)).toBe(true);
    first.flush(installationEnvelope(202, 'client-installation', 'server-installation', 'provisioning'),
      noStoreResponse(202, 'Accepted'));
    await settle();
    statusListener?.(reconnecting);
    statusListener?.(denied);
    await vi.advanceTimersByTimeAsync(2_000);
    const poll = httpTesting.expectOne(API.NOTIFICATION_INSTALLATIONS.COLLECTION);
    expect(poll.request.headers.get('Idempotency-Key')).toBe('operation-key');
    vi.mocked(Ntfy.start).mockResolvedValueOnce({ ...running, connected: false, state: 'starting' });
    poll.flush(installationEnvelope(200, 'client-installation', 'server-installation', 'active', renewed),
      noStoreResponse(200, 'OK'));
    await settle();
    expect(Ntfy.start).toHaveBeenCalledOnce();
    expect(Ntfy.start).toHaveBeenCalledWith(expect.objectContaining({
      topics: [credentials.topic], token: renewed.token, initialSince: '0s',
    }));
    expect(Ntfy.stop).not.toHaveBeenCalled();
    expect(Ntfy.requestNotificationPermission).not.toHaveBeenCalled();
    expect(service.confirmationPending()).toBe(true);
    vi.mocked(Ntfy.getStatus).mockResolvedValue(running);
    statusListener?.(running);
    await settle();
    expect(service.confirmationPending()).toBe(false);
  });

  it('limits a foreground rejection to one recovery until a new verified stream', async () => {
    inherit();
    await service.init();
    vi.mocked(Ntfy.getStatus).mockResolvedValue(expired);
    statusListener?.(expired);
    await settle();
    httpTesting.expectOne(API.NOTIFICATION_INSTALLATIONS.COLLECTION)
      .flush(installationEnvelope(200, 'client-installation', 'server-installation', 'active', credentials),
        noStoreResponse(200, 'OK'));
    await settle();
    vi.mocked(Ntfy.getStatus).mockClear();
    for (let i = 0; i < 3; i++) {
      statusListener?.(disconnected);
      statusListener?.(expired);
      await settle();
    }
    expect(Ntfy.getStatus).not.toHaveBeenCalled();
    assertUntouched();
    // Only another native read confirming a live stream arms the next visit.
    vi.mocked(Ntfy.getStatus).mockResolvedValue(running);
    statusListener?.(running);
    await settle();
    expect(service.confirmationPending()).toBe(false);
    vi.mocked(Ntfy.getStatus).mockResolvedValue(expired);
    statusListener?.(expired);
    await settle();
    httpTesting.expectOne(API.NOTIFICATION_INSTALLATIONS.COLLECTION)
      .flush(installationEnvelope(200, 'client-installation', 'server-installation', 'active', credentials),
        noStoreResponse(200, 'OK'));
    await settle();
    assertUntouched();
  });

  it('ignores ordinary disconnects and unscoped foreground rejections', async () => {
    inherit();
    await service.init();
    vi.mocked(Ntfy.getStatus).mockClear().mockResolvedValue(expired);
    statusListener?.(disconnected);
    statusListener?.({ ...expired, lastError: 'ntfy HTTP 503' });
    statusListener?.({ ...expired, topics: ['unrelated'] });
    statusListener?.({ ...expired, baseUrl: 'https://other.example' });
    statusListener?.({ ...expired, running: false });
    statusListener?.({ ...expired, notificationPermission: 'denied' });
    active.next(false);
    statusListener?.(expired);
    await settle();
    expect(Ntfy.getStatus).not.toHaveBeenCalled();
    assertUntouched();
  });

  it.each(['network', 'topic', 'permission', 'channel', 'hidden', 'logout', 'account', 'stopped', 'cursor', 'open'] as const)(
    'requires fresh native and account proof after a foreground rejection (%s)', async mode => {
      inherit();
      await service.init();
      let finish!: (status: NtfyStatus) => void;
      vi.mocked(Ntfy.getStatus).mockClear().mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
        .mockResolvedValue(expired);
      statusListener?.(expired);
      expect(Ntfy.getStatus).toHaveBeenCalledOnce();
      if (mode === 'hidden') active.next(false);
      if (mode === 'logout') dataService.auth = null;
      if (mode === 'account') dataService.sessionEpoch++;
      if (mode === 'channel') vi.spyOn(androidMessageAlerts, 'blocked').mockResolvedValue(true);
      if (mode === 'permission') vi.mocked(Ntfy.getNotificationPermission).mockResolvedValue({ state: 'denied' });
      finish(mode === 'open' ? running : mode === 'cursor' ? { ...expired, lastMessageId: 'changed' }
        : mode === 'network' ? disconnected : mode === 'topic' ? { ...expired, topics: ['other'] }
        : mode === 'stopped' ? stopped : expired);
      await settle();
      if (mode === 'open') expect(service.confirmationPending()).toBe(false);
      assertUntouched();
    },
  );

  it.each(['401', '403'])('renews only the current Android installation after HTTP %s', async code => {
    vi.useFakeTimers();
    const init = initRejectedStream({ ...expired, lastError: 'ntfy HTTP ' + code });
    await settle();
    const pending = httpTesting.expectOne(API.NOTIFICATION_INSTALLATIONS.COLLECTION);
    expect(pending.request.body).toEqual({ installationId: 'client-installation', platform: 'android' });
    expect(pending.request.headers.get('Idempotency-Key')).toBe('operation-key');
    expect(pending.request.context.get(GATEWAY_NO_AUTH_REPLAY)).toBe(true);
    pending.flush(installationEnvelope(202, 'client-installation', 'server-installation', 'provisioning'),
      noStoreResponse(202, 'Accepted'));
    await vi.advanceTimersByTimeAsync(1_999);
    assertUntouched();
    await vi.advanceTimersByTimeAsync(1);
    const request = httpTesting.expectOne(API.NOTIFICATION_INSTALLATIONS.COLLECTION);
    expect(request.request.headers.get('Idempotency-Key')).toBe('operation-key');
    vi.mocked(Ntfy.start).mockResolvedValueOnce({ ...running, connected: false, state: 'starting' });
    request.flush(installationEnvelope(200, 'client-installation', 'server-installation', 'active', renewed),
      noStoreResponse(200, 'OK'));
    await init;
    expect(Ntfy.start).toHaveBeenCalledOnce();
    expect(Ntfy.start).toHaveBeenCalledWith(expect.objectContaining({
      topics: [credentials.topic], token: renewed.token, username: credentials.username, initialSince: '0s',
    }));
    expect(Ntfy.stop).not.toHaveBeenCalled();
    expect(Ntfy.clearMessages).not.toHaveBeenCalled();
    expect(Ntfy.getMessages).not.toHaveBeenCalled();
    expect(service.confirmationPending()).toBe(true);
    vi.mocked(Ntfy.getStatus).mockResolvedValue(running);
    statusListener?.(running);
    await settle();
    expect(service.confirmationPending()).toBe(false);
  });

  it.each(['network', 'live', 'stopped', 'other-topic', 'other-server', 'unsupported', 'status-only',
    'missing-id', 'unknown-owner', 'no-native-topic', 'cleanup'] as const)(
    'does not renew the Android installation based on %s', async mode => {
      const record = storedActiveInstallation();
      const state = storedState(record, []);
      if (mode === 'missing-id') Reflect.deleteProperty(state.current!, 'serverInstallationId');
      if (mode === 'cleanup') state.pendingCleanup.push({ ownerAccountId: record.ownerAccountId,
        installationId: record.installationId, idempotencyKey: record.idempotencyKey });
      inherit(mode === 'unknown-owner' ? storedState(null, []) : state);
      const status: NtfyStatus = { ...expired };
      if (mode === 'live') Object.assign(status, running);
      if (mode === 'stopped') Object.assign(status, stopped);
      if (mode === 'other-topic') status.topics = ['foreign'];
      if (mode === 'no-native-topic') delete status.topics;
      if (mode === 'other-server') status.baseUrl = 'https://other.example';
      if (mode === 'network') status.lastError = 'ntfy HTTP 503';
      if (mode === 'unsupported') status.lastError = 'ntfy HTTP 401 invalid';
      if (mode === 'status-only') status.running = false;
      vi.mocked(Ntfy.getStatus).mockResolvedValue(status);
      await service.init();
      assertUntouched();
    },
  );

  it.each(['same-token', 'changed-topic', 'changed-user', 'changed-origin', 'changed-id', 'no-store',
    'native-open', 'native-stop', 'permission', 'cursor', 'other-account', 'logout', 'write-failure'] as const)(
    'does not replace the Android stream after renewal encountered %s', async mode => {
      const init = initRejectedStream();
      await settle();
      const request = httpTesting.expectOne(API.NOTIFICATION_INSTALLATIONS.COLLECTION);
      const fresh = { ...renewed };
      if (mode === 'same-token') fresh.token = credentials.token;
      if (mode === 'changed-topic') fresh.topic = 'foreign';
      if (mode === 'changed-user') fresh.username = 'other';
      if (mode === 'changed-origin') fresh.baseUrl = 'https://other.example';
      if (mode === 'native-open') vi.mocked(Ntfy.getStatus).mockResolvedValue(running);
      if (mode === 'native-stop') vi.mocked(Ntfy.getStatus).mockResolvedValue(stopped);
      if (mode === 'permission') vi.mocked(Ntfy.getNotificationPermission).mockResolvedValue({ state: 'denied' });
      if (mode === 'cursor') vi.mocked(Ntfy.getStatus).mockResolvedValue({ ...expired, lastMessageId: 'moved' });
      if (mode === 'other-account') dataService.sessionEpoch++;
      if (mode === 'logout') dataService.auth = null;
      if (mode === 'write-failure') vi.mocked(SecureStorage.set).mockRejectedValueOnce(new Error('no space'));
      request.flush(installationEnvelope(200, 'client-installation',
        mode === 'changed-id' ? 'other-installation' : 'server-installation', 'active', fresh),
        mode === 'no-store' ? { status: 200, statusText: 'OK' } : noStoreResponse(200, 'OK'));
      await init;
      expect(service.confirmationPending()).toBe(true);
      if (mode !== 'write-failure') expect(SecureStorage.set).not.toHaveBeenCalled();
      expect(Ntfy.stop).not.toHaveBeenCalled();
      expect(Ntfy.start).not.toHaveBeenCalled();
    },
  );

  it.each(['permission', 'background', 'native'] as const)(
    'retries renewal on foreground after a pre-start %s change while saving', async mode => {
      vi.mocked(SecureStorage.set).mockImplementationOnce(async () => {
        if (mode === 'background') active.next(false);
        if (mode === 'native') vi.mocked(Ntfy.getStatus).mockResolvedValue(stopped);
        if (mode === 'permission') vi.mocked(Ntfy.getNotificationPermission).mockResolvedValue({ state: 'denied' });
      });
      const flush = () => httpTesting.expectOne(API.NOTIFICATION_INSTALLATIONS.COLLECTION)
        .flush(installationEnvelope(200, 'client-installation', 'server-installation', 'active', renewed),
          noStoreResponse(200, 'OK'));
      const init = initRejectedStream();
      await settle();
      flush();
      await init;
      expect(Ntfy.start).not.toHaveBeenCalled();
      expect(SecureStorage.set).toHaveBeenCalledTimes(2);
      vi.mocked(Ntfy.getStatus).mockResolvedValue(expired);
      vi.mocked(Ntfy.getNotificationPermission).mockResolvedValue({ state: 'granted' });
      active.next(false); active.next(true);
      await settle();
      flush();
      await settle();
      expect(Ntfy.start).toHaveBeenCalledOnce();
    },
  );

  it.each([
    ['account-a', false], ['account-b', false], ['account-a', true],
  ] as const)('registers a fresh destination after login into %s (interrupted logout: %s)', async (id, interrupted) => {
    vi.useFakeTimers();
    inherit();
    await service.init();
    vi.mocked(Ntfy.stop).mockImplementation(async () => {
      vi.mocked(Ntfy.getStatus).mockResolvedValue(stopped);
      statusListener?.(stopped);
      return stopped;
    });
    const logout = service.revokeForLogout();
    await settle();
    const url = API.NOTIFICATION_INSTALLATIONS.DETAIL('server-installation');
    const revoked = installationEnvelope(200, 'client-installation', 'server-installation', 'revoked');
    const revoke = httpTesting.expectOne({ method: 'DELETE', url });
    if (interrupted) await vi.advanceTimersByTimeAsync(2_001);
    else revoke.flush(revoked, noStoreResponse(200, 'OK'));
    expect(await logout).toBe(!interrupted);
    dataService.sessionEpoch++;
    dataService.auth = null;
    dataService.authDataChanged.next();
    if (interrupted) {
      revoke.error(new ProgressEvent('error'));
      await vi.advanceTimersByTimeAsync(1_000);
    }
    await settle();
    httpTesting.expectNone(() => true);
    vi.mocked(Ntfy.consumeNotificationAction).mockClear();
    dataService.sessionEpoch++;
    dataService.auth = { accessToken: 'next', uuid: id };
    dataService.authDataChanged.next();
    await settle();
    expect(service.confirmationPending()).toBe(true);
    if (interrupted) {
      httpTesting.expectNone(API.NOTIFICATION_INSTALLATIONS.COLLECTION);
      const retry = httpTesting.expectOne({ method: 'DELETE', url });
      expect(retry.request.context.get(GATEWAY_NO_AUTH_REPLAY)).toBe(true);
      retry.flush(revoked, noStoreResponse(200, 'OK'));
      await settle();
    }
    const request = httpTesting.expectOne(API.NOTIFICATION_INSTALLATIONS.COLLECTION);
    expect(request.request.body.installationId).not.toBe('client-installation');
    const fresh = { ...credentials, topic: 'new-topic', token: 'new-token' };
    request.flush(installationEnvelope(201, request.request.body.installationId,
      'new-installation', 'active', fresh), noStoreResponse(201, 'Created'));
    await settle();
    expect(Ntfy.start).toHaveBeenCalledTimes(1);
    expect(Ntfy.start).toHaveBeenCalledWith(expect.objectContaining({
      topics: [fresh.topic], token: fresh.token, initialSince: '0s',
    }));
    expect(Ntfy.requestNotificationPermission).not.toHaveBeenCalled();
    expect(Ntfy.getMessages).not.toHaveBeenCalled();
    expect(Ntfy.consumeNotificationAction).not.toHaveBeenCalled();
    expect(service.confirmationPending()).toBe(true);
  });

  it.each(['denied', 'scope', 'hidden', 'native', 'destination', 'old-topic'] as const)(
    'does not replace a stopped destination after a change during registration: %s', async kind => {
      vi.mocked(Ntfy.getStatus).mockResolvedValue(stopped);
      const init = service.init();
      await settle();
      const req = httpTesting.expectOne(API.NOTIFICATION_INSTALLATIONS.COLLECTION);
      if (kind === 'denied') vi.mocked(Ntfy.getNotificationPermission).mockResolvedValue({state: 'denied'});
      if (kind === 'scope') bindAuthSessionScope(dataService.auth as AuthData,
        { ...captureAuthSessionScope(), authority: 'https://elsewhere.example' }, () => true);
      if (kind === 'hidden') active.next(false);
      if (kind === 'native') vi.mocked(Ntfy.getStatus).mockResolvedValue(running);
      const next = { ...credentials, token: 'fresh', topic: kind === 'old-topic' ? credentials.topic : 'new-topic',
        baseUrl: kind === 'destination' ? 'https://elsewhere.example' : credentials.baseUrl };
      req.flush(installationEnvelope(201, req.request.body.installationId, 'next', 'active', next),
        noStoreResponse(201, 'Created'));
      await init;
      expect(Ntfy.start).not.toHaveBeenCalled();
      expect(Ntfy.requestNotificationPermission).not.toHaveBeenCalled();
      expect(Ntfy.getMessages).not.toHaveBeenCalled();
      if (kind === 'denied') {
        vi.mocked(Ntfy.getNotificationPermission).mockResolvedValue({state: 'granted'});
        active.next(false); active.next(true);
        await settle();
        const retried = httpTesting.expectOne(API.NOTIFICATION_INSTALLATIONS.COLLECTION);
        expect(retried.request.body.installationId).toBe(req.request.body.installationId);
        expect(retried.request.headers.get('Idempotency-Key')).toBe(req.request.headers.get('Idempotency-Key'));
        retried.flush(installationEnvelope(200, req.request.body.installationId, 'next', 'active', next),
          noStoreResponse(200, 'OK'));
        await settle();
        expect(Ntfy.start).toHaveBeenCalledOnce();
      }
    },
  );

  it.each(['active', 'wrong-id', 'hide', 'switch'] as const)('follows a pending registration for the same foreground session: %s', async outcome => {
    vi.useFakeTimers();
    vi.mocked(Ntfy.getStatus).mockResolvedValue(stopped);
    const init = service.init();
    await settle();
    const req = httpTesting.expectOne(API.NOTIFICATION_INSTALLATIONS.COLLECTION);
    expect(req.request.context.get(GATEWAY_NO_AUTH_REPLAY)).toBe(true);
    const id = req.request.body.installationId;
    req.flush(installationEnvelope(202, id, 'pending-id', 'provisioning'), noStoreResponse(202, 'Accepted'));
    await vi.advanceTimersByTimeAsync(1_999);
    expect(Ntfy.start).not.toHaveBeenCalled();
    httpTesting.expectNone(() => true);
    if (outcome === 'hide') active.next(false);
    if (outcome === 'switch') dataService.sessionEpoch++;
    await vi.advanceTimersByTimeAsync(1);
    if (outcome === 'hide' || outcome === 'switch') {
      await init;
      httpTesting.expectNone(() => true);
      expect(Ntfy.start).not.toHaveBeenCalled();
      return;
    }
    const follow = httpTesting.expectOne(API.NOTIFICATION_INSTALLATIONS.COLLECTION);
    expect(follow.request.context.get(GATEWAY_NO_AUTH_REPLAY)).toBe(true);
    expect(follow.request.body.installationId).toBe(id);
    expect(follow.request.headers.get('Idempotency-Key')).toBe(req.request.headers.get('Idempotency-Key'));
    follow.flush(installationEnvelope(200, id, outcome === 'active' ? 'pending-id' : 'wrong-id', 'active', { ...credentials, topic: 'new' }),
      noStoreResponse(200, 'OK'));
    await init;
    expect(Ntfy.start).toHaveBeenCalledTimes(outcome === 'active' ? 1 : 0);
  });

  it('resumes the saved provisioning identity without importing a previous destination', async () => {
    const saved = storedState(storedActiveInstallation(), []);
    saved.current!.state = 'provisioning';
    Reflect.deleteProperty(saved.current!, 'ntfy');
    inherit(saved);
    vi.mocked(Ntfy.getStatus).mockResolvedValue({ ...stopped, lastMessageId: 'old-position' });
    const init = service.init();
    await settle();
    const request = httpTesting.expectOne(API.NOTIFICATION_INSTALLATIONS.COLLECTION);
    expect(request.request.body.installationId).toBe(saved.current!.installationId);
    expect(request.request.headers.get('Idempotency-Key')).toBe(saved.current!.idempotencyKey);
    request.flush(installationEnvelope(200, 'client-installation', 'server-installation', 'active',
      { ...credentials, topic: 'new-topic' }), noStoreResponse(200, 'OK'));
    await init;
    expect(Ntfy.start).toHaveBeenCalledWith(expect.objectContaining({ topics: ['new-topic'], initialSince: '0s' }));
    expect(Ntfy.getMessages).not.toHaveBeenCalled();
  });

  it('does not register after a rejected write of the installation identity', async () => {
    vi.mocked(Ntfy.getStatus).mockResolvedValue(stopped);
    vi.mocked(SecureStorage.set).mockRejectedValue(new Error('unavailable'));
    await service.init();
    active.next(false); active.next(true);
    await settle();
    httpTesting.expectNone(() => true);
    expect(SecureStorage.set).toHaveBeenCalledTimes(2);
    expect(Ntfy.start).not.toHaveBeenCalled();
  });

  it.each(['intent', 'active'])('does not register or start on a late %s write and reuses the identity on foreground', async phase => {
    vi.useFakeTimers();
    vi.mocked(Ntfy.getStatus).mockResolvedValue(stopped);
    let release!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; });
    if (phase === 'intent') vi.mocked(SecureStorage.set).mockReturnValueOnce(wait);
    const init = service.init();
    await settle();
    const intent = vi.mocked(SecureStorage.set).mock.calls[0][1] as { current: { installationId: string; idempotencyKey: string } };
    const reply = installationEnvelope(200, intent.current.installationId, 'new-id', 'active', { ...credentials, topic: 'new-topic' });
    if (phase === 'active') {
      vi.mocked(SecureStorage.set).mockReturnValueOnce(wait);
      httpTesting.expectOne(API.NOTIFICATION_INSTALLATIONS.COLLECTION).flush(reply, noStoreResponse(200, 'OK'));
    }
    await vi.advanceTimersByTimeAsync(20_001);
    release();
    await init;
    httpTesting.expectNone(() => true);
    expect(Ntfy.start).not.toHaveBeenCalled();
    active.next(false); active.next(true);
    await settle();
    const retry = httpTesting.expectOne(API.NOTIFICATION_INSTALLATIONS.COLLECTION);
    expect(retry.request.body.installationId).toBe(intent.current.installationId);
    expect(retry.request.headers.get('Idempotency-Key')).toBe(intent.current.idempotencyKey);
    retry.flush(reply, noStoreResponse(200, 'OK'));
    await settle();
    expect(Ntfy.start).toHaveBeenCalledOnce();
  });

  it.each(['active', 'provisioning', 'unknown'] as const)(
    'keeps only the old installation identity on a late %s reply after an account switch', async state => {
      vi.mocked(Ntfy.getStatus).mockResolvedValue(stopped);
      const init = service.init();
      await settle();
      const request = httpTesting.expectOne(API.NOTIFICATION_INSTALLATIONS.COLLECTION);
      active.next(false);
      dataService.sessionEpoch++;
      dataService.auth = { accessToken: 'new', uuid: 'account-c' };
      dataService.authDataChanged.next();
      await settle();
      if (state === 'unknown') request.flush({}, { status: 503, statusText: 'Unavailable' });
      else {
        const code = state === 'active' ? 201 : 202;
        request.flush(installationEnvelope(code, request.request.body.installationId, 'old-srv', state,
          state === 'active' ? { ...credentials, topic: 'other-private' } : undefined),
          noStoreResponse(code, state === 'active' ? 'Created' : 'Accepted'));
      }
      await init;
      await settle();
      const value = vi.mocked(SecureStorage.set).mock.calls.at(-1)?.[1] as {
        current: unknown; pendingCleanup: Array<{ ownerAccountId: string; installationId: string; serverInstallationId?: string; ntfy?: unknown }>;
      };
      expect(value.current).toBeNull();
      expect(value.pendingCleanup).toHaveLength(1);
      const [saved] = value.pendingCleanup;
      expect(saved.ownerAccountId).toBe('account-a');
      expect(saved.installationId).toBe(request.request.body.installationId);
      expect(saved.serverInstallationId).toBe(state === 'unknown' ? undefined : 'old-srv');
      expect(saved.ntfy).toBeUndefined();
      expect(JSON.stringify(value)).not.toContain('other-private');
      expect(Ntfy.start).not.toHaveBeenCalled();
      dataService.sessionEpoch++;
      dataService.auth = { accessToken: 'return', uuid: 'account-a' };
      dataService.authDataChanged.next();
      await settle();
      active.next(true); await settle();
      httpTesting.expectNone(() => true);
    },
  );

  it.each(['empty', 'stopped'] as const)('does not revoke or replace pending cleanup on startup with a %s target', async target => {
    inherit(storedState(null, [{
      ownerAccountId: 'account-a', installationId: 'old-client', idempotencyKey: 'old-operation', serverInstallationId: 'old-server',
    }]));
    vi.mocked(Ntfy.getStatus).mockResolvedValue(target === 'stopped' ? stopped
      : { ...stopped, baseUrl: undefined, topics: undefined });
    await service.init();
    active.next(false); active.next(true);
    await settle();
    assertUntouched();
  });

  it('does not restart a stopped installation with a saved cursor', async () => {
    inherit();
    vi.mocked(Ntfy.getStatus).mockResolvedValue({ ...stopped, lastMessageId: 'old-position' });
    await service.init();
    expect(service.confirmationPending()).toBe(true);
    assertUntouched();
  });

  it('does not register a replacement while a logout stop is still owned by the old account', async () => {
    vi.useFakeTimers();
    inherit();
    await service.init();
    let resolve!: (status: NtfyStatus) => void;
    vi.mocked(Ntfy.stop).mockImplementationOnce(() => new Promise(done => { resolve = done; }));
    const logout = service.revokeForLogout();
    await settle();
    httpTesting.expectOne(API.NOTIFICATION_INSTALLATIONS.DETAIL('server-installation'))
      .flush(installationEnvelope(200, 'client-installation', 'server-installation', 'revoked'), noStoreResponse(200, 'OK'));
    await vi.advanceTimersByTimeAsync(2001);
    expect(await logout).toBe(false);
    vi.mocked(Ntfy.getStatus).mockResolvedValue(stopped);
    dataService.auth = { accessToken: 'another', uuid: 'account-b' };
    dataService.sessionEpoch++;
    dataService.authDataChanged.next();
    await settle();
    httpTesting.expectNone(() => true);
    active.next(false);
    resolve(stopped);
    await settle();
    httpTesting.expectNone(() => true);
    expect(Ntfy.start).not.toHaveBeenCalled();
  });

  it('does not auto-register when the native status reports an explicit denial', async () => {
    vi.mocked(Ntfy.getStatus).mockResolvedValue({
      ...connectedStatus, state: 'stopped', running: false, connected: false, notificationPermission: 'denied',
    });
    await service.init();
    expect(service.confirmationPending()).toBe(true);
    assertUntouched();
    vi.mocked(Ntfy.getStatus).mockResolvedValue({ ...running, notificationPermission: 'denied' });
    active.next(false); active.next(true); await settle();
    assertUntouched();
  });

  it('does not accept inconsistent native state as proof of the current installation', async () => {
    inherit();
    vi.mocked(Ntfy.getStatus).mockResolvedValue({ ...running, state: 'stopped' });
    await service.init();
    expect(service.confirmationPending()).toBe(true);
    expect(Ntfy.consumeNotificationAction).not.toHaveBeenCalled();
    assertUntouched();
  });

  it('only inspects the foreground and discards a reply from a previous foreground visit', async () => {
    inherit();
    active.next(false);
    await service.init();
    expect(Ntfy.getStatus).not.toHaveBeenCalled();
    let release!: (value: NtfyStatus) => void;
    vi.mocked(Ntfy.getStatus).mockReturnValueOnce(new Promise(resolve => { release = resolve; }));
    active.next(true);
    await settle();
    active.next(false);
    active.next(true);
    await settle();
    expect(service.confirmationPending()).toBe(false);
    release({ ...running, connected: false });
    await settle();
    expect(Ntfy.getStatus).toHaveBeenCalledTimes(2);
    expect(Ntfy.consumeNotificationAction).toHaveBeenCalledTimes(1);
    expect(service.confirmationPending()).toBe(false);
    assertUntouched();
  });

  it('does not treat a status timeout as permission to replace the native subscriber', async () => {
    vi.useFakeTimers();
    inherit();
    let release!: (value: NtfyStatus) => void;
    vi.mocked(Ntfy.getStatus).mockReturnValueOnce(new Promise(resolve => { release = resolve; }));
    const pending = service.init();
    await settle();
    await vi.advanceTimersByTimeAsync(10_000);
    await pending;
    release(running);
    await settle();
    expect(service.confirmationPending()).toBe(true);
    expect(Ntfy.consumeNotificationAction).not.toHaveBeenCalled();
    assertUntouched();
  });

  it.each([true, false])('settles a late start only for its exact retained session (same session = %s)', async same => {
    vi.useFakeTimers();
    let release!: (status: NtfyStatus) => void;
    vi.mocked(Ntfy.start).mockReturnValueOnce(new Promise(resolve => { release = resolve; }));
    const pending = service.ensureInstallation();
    await settle();
    const request = httpTesting.expectOne(API.NOTIFICATION_INSTALLATIONS.COLLECTION);
    request.flush(installationEnvelope(200, request.request.body.installationId,
      'server-installation', 'active', credentials), noStoreResponse(200, 'OK'));
    await settle();
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(pending).resolves.toBe(false);
    await expect(service.ensureInstallation()).resolves.toBe(false);
    if (!same) {
      dataService.sessionEpoch++;
      dataService.auth = null;
    }
    release(running);
    await settle();
    expect(Ntfy.start).toHaveBeenCalledTimes(1);
    expect(Ntfy.stop).toHaveBeenCalledTimes(same ? 0 : 1);
    expect(Ntfy.clearMessages).toHaveBeenCalledTimes(same ? 0 : 1);
    httpTesting.expectNone(() => true);
  });

  it('does nothing outside Android', async () => {
    vi.mocked(Capacitor.getPlatform).mockReturnValue('web');

    await service.init();

    expect(SecureStorage.get).not.toHaveBeenCalled();
    expect(Ntfy.addListener).not.toHaveBeenCalled();
    expect(Ntfy.start).not.toHaveBeenCalled();
  });

  it('stops inherited native activity once when deployment is closed without touching stored intent or HTTP', async () => {
    vi.spyOn(NTFY_CONFIG, 'enabled', 'get').mockReturnValue(false);
    await service.init();
    await service.init();
    await expect(service.ensureInstallation()).resolves.toBe(false);
    await expect(service.revoke()).resolves.toBe(true);
    await expect(service.revokeForLogout()).resolves.toBe(true);
    expect(Ntfy.stop).toHaveBeenCalledTimes(1);
    for (const fn of [SecureStorage.get, SecureStorage.set, SecureStorage.remove,
      Ntfy.addListener, Ntfy.getNotificationPermission, Ntfy.requestNotificationPermission,
      Ntfy.start, Ntfy.clearMessages]) expect(fn).not.toHaveBeenCalled();
    httpTesting.expectNone(() => true);
  });

  it('does not open another permission prompt on resume or register on a late answer', async () => {
    vi.useFakeTimers();
    vi.mocked(Ntfy.getStatus).mockResolvedValue({ ...stopped, notificationPermission: 'prompt' });
    vi.mocked(Ntfy.getNotificationPermission).mockResolvedValue({ state: 'prompt' });
    let release!: (value: { state: 'granted' }) => void;
    vi.mocked(Ntfy.requestNotificationPermission).mockImplementation(() => new Promise(resolve => { release = resolve; }));
    const init = service.init();
    await settle();
    active.next(false);
    active.next(true);
    await vi.advanceTimersByTimeAsync(10_000);
    await init;
    release({ state: 'granted' });
    await settle();
    expect(Ntfy.requestNotificationPermission).toHaveBeenCalledOnce();
    expect(Ntfy.start).not.toHaveBeenCalled();
    httpTesting.expectNone(() => true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('leaves registration pending when the system permission cannot be read', async () => {
    vi.mocked(Ntfy.getStatus).mockResolvedValue({ ...stopped, notificationPermission: 'prompt' });
    vi.mocked(Ntfy.getNotificationPermission).mockRejectedValue(new Error('native permission unavailable'));
    await service.init();
    assertUntouched();
  });

  it('cancels a stalled HTTP request and releases provisioning for a fresh retry', async () => {
    vi.useFakeTimers();
    const result = service.ensureInstallation(); await settle();
    const first = httpTesting.expectOne(API.NOTIFICATION_INSTALLATIONS.COLLECTION);
    const body = first.request.body, key = first.request.headers.get('Idempotency-Key');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(first.cancelled).toBe(true);
    await expect(result).resolves.toBe(false);
    const recovered = service.ensureInstallation(); await settle();
    const retry = httpTesting.expectOne(API.NOTIFICATION_INSTALLATIONS.COLLECTION);
    expect(retry.request.body).toEqual(body);
    expect(retry.request.headers.get('Idempotency-Key')).toBe(key);
    retry.flush(installationEnvelope(200, body.installationId,
      'server-installation', 'active', credentials), noStoreResponse(200, 'OK'));
    await expect(recovered).resolves.toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('quarantines a hung native start and stops its late completion before allowing another start', async () => {
    vi.useFakeTimers();
    let release!: (value: NtfyStatus) => void;
    vi.mocked(Ntfy.start).mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const port = service as unknown as { startSubscription(c: typeof credentials, a: string, e: number): Promise<boolean> };
    const first = port.startSubscription(credentials, 'account-a', 1); await settle();
    await vi.advanceTimersByTimeAsync(10_000); await expect(first).resolves.toBe(false);
    await expect(port.startSubscription(credentials, 'account-a', 1)).resolves.toBe(false);
    expect(Ntfy.start).toHaveBeenCalledTimes(1);
    release(connectedStatus); await settle();
    expect(Ntfy.stop).toHaveBeenCalledTimes(1);
    await expect(port.startSubscription(credentials, 'account-a', 1)).resolves.toBe(true);
    expect(Ntfy.start).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps live delivery available when optional history never settles', async () => {
    vi.useFakeTimers();
    vi.mocked(Ntfy.start).mockResolvedValueOnce(running);
    vi.mocked(Ntfy.getMessages).mockImplementation(() => new Promise(() => {}));
    const result = service.ensureInstallation();
    await settle();
    const request = httpTesting.expectOne(API.NOTIFICATION_INSTALLATIONS.COLLECTION);
    request.flush(installationEnvelope(200, request.request.body.installationId,
      'server-installation', 'active', credentials), noStoreResponse(200, 'OK'));
    await settle();
    expect(Ntfy.getMessages).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(10_000); await expect(result).resolves.toBe(true);
    expect(Ntfy.start).toHaveBeenCalledTimes(1); expect(Ntfy.stop).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  async function startWithStoredInstallation(): Promise<void> {
    vi.mocked(SecureStorage.get).mockImplementation(key => Promise.resolve(
      key === NTFY_CONFIG.secureStorageKey ? storedState(storedActiveInstallation(), []) : null,
    ));
    vi.mocked(Ntfy.getStatus).mockResolvedValue({ ...connectedStatus, baseUrl: credentials.baseUrl, topics: [credentials.topic] });
    await service.init();
    httpTesting.expectNone(API.NOTIFICATION_INSTALLATIONS.COLLECTION);
  }

  // Native Android removes the tap on consumption. Drive the real subscriber,
  // navigation and toast code so recovery never depends on another native tap.
  function attachTapRouter() {
    type RetryToast = { message: string; buttons: Array<{ text: string; handler?: () => void }> };
    const offers: RetryToast[] = [];
    const dismiss = vi.fn(async () => true);
    const toastCtrl = { create: async (options: RetryToast) => ({
      present: async () => { offers.push(options); }, dismiss, onDidDismiss: () => new Promise(() => {}),
    }) };
    const notice = TestBed.runInInjectionContext(() => new NoticeService(toastCtrl as never,
      {} as never, {} as never, {} as never));
    const router = { navigate: vi.fn().mockResolvedValue(true), url: '/home/device' };
    const args = [{}, {}, { is: () => false }, {}, {}, router, {}, { run: (work: () => unknown) => work() },
      {}, {}, notice, {}, service] as unknown as ConstructorParameters<typeof ViewService>;
    new ViewService(...args).checkShortcut();
    const tap = async (id: string) => {
      vi.mocked(Ntfy.consumeNotificationAction).mockResolvedValueOnce({
        message: message('android', { sequence_id: id }),
      });
      actionListener?.();
      await settle();
    };
    const retry = () => {
      const button = offers[0]?.buttons.find(option => option.text === '重新打开');
      expect(button?.handler).toBeTypeOf('function');
      button!.handler!();
    };
    return { router, tap, offers, retry, dismiss };
  }

  it('only wakes the idle test display for a verified notification tap, and re-arms it', async () => {
    vi.useFakeTimers();
    const { router, tap } = attachTapRouter();
    await startWithStoredInstallation();
    const guard = installLabScreenGuard(document, window, { showTestBadge: false })!;
    const oldField = document.createElement('input');
    document.body.appendChild(oldField);
    oldField.focus();
    try {
      await vi.advanceTimersByTimeAsync(60_000);
      expect(guard.state().active).toBe(true);
      messageListener?.(message('arrival', { sequence_id: 'alarm-1' }));
      await tap('');
      expect(router.navigate).not.toHaveBeenCalled();
      expect(guard.state().active).toBe(true);
      await tap('alarm-1');
      expect(router.navigate).toHaveBeenCalledExactlyOnceWith(['/message'], {
        queryParams: { messageId: 'alarm-1' }, replaceUrl: true,
      });
      expect(guard.state().active).toBe(false);
      expect(document.activeElement).not.toBe(oldField);
      await vi.advanceTimersByTimeAsync(59_999);
      expect(guard.state().active).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(guard.state().active).toBe(true);
    } finally {
      guard.dispose();
      oldField.remove();
      vi.useRealTimers();
    }
  });

  it.each(['cold', 'empty sharing filter'] as const)('opens the Rust device alarm from a verified Android tap with %s', async mode => {
    const { router } = attachTapRouter();
    await startWithStoredInstallation();
    const inbox = new MessageService(TestBed.inject(HttpClient),
      Object.assign(dataService, { authDataExpire: new Subject<boolean>() }) as unknown as DataService,
      { active } as AppVisibilityService, service);
    const queryParamMap = new BehaviorSubject(convertToParamMap({}));
    router.navigate.mockImplementation(async (_: unknown, options: { queryParams: object }) => {
      queryParamMap.next(convertToParamMap(options.queryParams));
      return true;
    });
    const page = new MessagePage(inbox, { queryParamMap } as never, router as never, {} as never);
    const api = API.MESSAGE;
    const summary = (unread: boolean) => httpTesting.expectOne(api.UNREAD_SUMMARY).flush({
      status: 200, data: { total: unread ? 1 : 0, categories: unread ? { device_alarm: 1 } : {}, beforeCursor: unread ? 'cursor' : null },
    });
    const empty = (filter: string | null) => {
      httpTesting.expectOne(r => r.url === api.COLLECTION && r.params.get('category') === filter)
        .flush({ status: 200, data: { items: [], nextCursor: null } });
      summary(true);
    };
    const id = '161efde9-69be-4f84-b3dd-73363d5b05eb';
    // Gateway provider.rs uses sequence_id for the inbox UUID. The Android
    // bridge retains it in raw; its top-level transport id is unrelated.
    const raw = { id: 'transport', time: 1000, event: 'message', topic: credentials.topic, sequence_id: id,
      title: '设备报警', message: '设备触发了报警，点按查看详情。' };
    const event = { ...message(raw.id, raw), title: raw.title, message: raw.message };
    const alarm = { id, type: 'device.alarm', category: 'device_alarm', title: raw.title, body: '温室设备：温度过高',
      createdAt: 1000000, visibleAt: 1000000, expiresAt: null, readAt: null, unread: true };
    try {
      if (mode !== 'cold') {
        page.ngOnInit();
        empty(null);
        await settle();
        const filter = page.selectCategory('device_sharing');
        empty('device_sharing');
        await filter;
        messageListener?.(event);
        await settle();
        empty('device_sharing');
        await settle();
        expect(router.navigate).not.toHaveBeenCalled();
      }
      vi.mocked(Ntfy.consumeNotificationAction).mockResolvedValueOnce({ message: event });
      actionListener?.();
      await settle();
      expect(router.navigate).toHaveBeenCalledExactlyOnceWith(['/message'], {
        queryParams: { messageId: id }, replaceUrl: true,
      });
      if (mode === 'cold') {
        page.ngOnInit();
        empty(null);
        await settle();
      }
      expect(page.openingLinkedDetail).toBe(true);
      expect(page.detailItem).toBeNull();
      httpTesting.expectNone(api.READ(id));
      httpTesting.expectOne(api.DETAIL(id)).flush({ status: 200, data: alarm });
      await settle();
      const read = httpTesting.expectOne(api.READ(id));
      expect(read.request.method).toBe('POST');
      read.flush({ status: 200, data: { id, readAt: 1002000 } });
      await settle();
      summary(false);
      await settle();
      expect(page.detailItem).toMatchObject({ id, body: alarm.body, category: 'device_alarm', unread: false, action: null });
      expect(page.messages).toEqual([]);
      expect(page.alarmUnreadCount).toBe(0);
      expect(inbox.categoryFilter).toBe(mode === 'cold' ? undefined : 'device_sharing');
    } finally {
      page.ngOnDestroy();
    }
  });

  it.each([
    ['设备分享邀请', '你收到一条设备分享邀请，请核对设备和权限。'],
    ['设备共享已接受', '对方已接受共享邀请，可在共享成员中查看。'],
    ['设备共享已撤销', '设备所有者已撤销共享，你无法再访问这台设备。'],
    ['设备共享权限已更新', '设备所有者已更新你的共享权限。'],
    ['成员已退出设备共享', '一名成员已退出你的设备共享。'],
    ['Blinker', '你有一条新消息，请打开应用查看。'],
  ])('uses only the verified sequence for Android share alert %s', async (title, body) => {
    const { router } = attachTapRouter();
    const incoming = vi.fn();
    service.messageIds$.subscribe(incoming);
    await startWithStoredInstallation();
    const sequence = '22222222-2222-4222-8222-222222222222';
    const summary = { title, message: body, click: 'diandeng://device/retired' };
    const event = { ...message('transport', { sequence_id: sequence, ...summary }), ...summary };
    messageListener?.(event);
    messageListener?.(event);
    expect(incoming).toHaveBeenCalledExactlyOnceWith(sequence);
    expect(router.navigate).not.toHaveBeenCalled();
    vi.mocked(Ntfy.consumeNotificationAction).mockResolvedValueOnce({ message: event });
    actionListener?.();
    await settle();
    expect(router.navigate).toHaveBeenCalledExactlyOnceWith(['/message'], {
      queryParams: { messageId: sequence }, replaceUrl: true,
    });
  });

  it.each(['cancel', 'reject'])('lets the user retry a consumed Android tap once after navigation %s', async mode => {
    const { router, offers, retry } = attachTapRouter();
    if (mode === 'cancel') router.navigate.mockResolvedValueOnce(false);
    else router.navigate.mockRejectedValueOnce(new Error('navigation interrupted'));
    vi.mocked(Ntfy.consumeNotificationAction).mockResolvedValueOnce({
      message: message('cold', { sequence_id: 'message-1' }),
    });
    await startWithStoredInstallation();
    await settle();
    expect(router.navigate).toHaveBeenCalledTimes(1);
    expect(offers).toHaveLength(1);
    expect(offers[0].message).not.toContain('message-1');
    retry(); retry(); await settle();
    expect(router.navigate).toHaveBeenCalledTimes(2);
    expect(router.navigate).toHaveBeenLastCalledWith(['/message'], {
      queryParams: { messageId: 'message-1' }, replaceUrl: true,
    });
    expect(Ntfy.consumeNotificationAction).toHaveBeenCalledTimes(1);
    expect(offers).toHaveLength(1);
  });

  it.each(['profile', 'renew'])('keeps a failed Android tap retry across a verified same-session %s refresh', async mode => {
    const { router, offers, retry, tap } = attachTapRouter();
    await startWithStoredInstallation();
    router.navigate.mockResolvedValueOnce(false);
    await tap('alarm-1');
    expect(offers).toHaveLength(1);
    const checks = vi.mocked(Ntfy.getStatus).mock.calls.length;
    if (mode === 'profile') dataService.userDataLoader.next(true);
    else {
      dataService.isAuthCommitted = false;
      dataService.auth = { accessToken: 'renewed', uuid: 'account-a' };
      dataService.authDataChanged.next();
      dataService.isAuthCommitted = true;
      dataService.authCommitCompleted.next(dataService.sessionEpoch);
    }
    await settle();
    expect(vi.mocked(Ntfy.getStatus).mock.calls.length).toBeGreaterThan(checks);
    const reads = vi.mocked(Ntfy.consumeNotificationAction).mock.calls.length;
    retry(); retry(); await settle();
    expect(router.navigate).toHaveBeenCalledTimes(2);
    expect(router.navigate).toHaveBeenLastCalledWith(['/message'], {
      queryParams: { messageId: 'alarm-1' }, replaceUrl: true,
    });
    expect(Ntfy.consumeNotificationAction).toHaveBeenCalledTimes(reads);
  });

  it.each(['disconnect', 'pause', 'wrong-topic', 'read-error', 'recheck', 'new-tap', 'identity-change'])(
    'never revives a retired Android retry after %s and a successful refresh', async change => {
      const { router, offers, retry, tap } = attachTapRouter();
      await startWithStoredInstallation();
      router.navigate.mockResolvedValueOnce(false);
      await tap('alarm-1');
      expect(offers).toHaveLength(1);
      if (change === 'disconnect') {
        statusListener?.(disconnected);
        statusListener?.(running);
      } else if (change === 'pause') {
        active.next(false);
        active.next(true);
      } else if (change === 'new-tap') {
        await tap('share-2');
      } else if (change === 'identity-change') {
        dataService.isAuthCommitted = false;
        dataService.auth = { accessToken: 'another', uuid: 'account-b' };
        dataService.authDataChanged.next();
        dataService.auth = { accessToken: 'renewed', uuid: 'account-a' };
        dataService.isAuthCommitted = true;
        dataService.authCommitCompleted.next(dataService.sessionEpoch);
      } else {
        if (change === 'wrong-topic') vi.mocked(Ntfy.getStatus).mockResolvedValueOnce({ ...running, topics: ['other'] });
        else vi.mocked(Ntfy.getStatus).mockRejectedValueOnce(new Error('status unavailable'));
        dataService.userDataLoader.next(true);
        if (change === 'recheck') statusListener?.(running);
      }
      await settle();
      if (change === 'recheck') expect(service.confirmationPending()).toBe(false);
      dataService.userDataLoader.next(true);
      await settle();
      expect(service.confirmationPending()).toBe(false);
      retry(); await settle();
      expect(router.navigate).toHaveBeenCalledTimes(change === 'new-tap' ? 2 : 1);
    });

  it.each(['logout', 'disconnect', 'pause', 'new-tap', 'already-open'])(
    'retires the Android notification retry on %s', async change => {
      const { router, offers, retry, tap } = attachTapRouter();
      await startWithStoredInstallation();
      router.navigate.mockResolvedValueOnce(false);
      await tap('first');
      expect(offers).toHaveLength(1);
      if (change === 'logout') dataService.sessionEpoch++;
      if (change === 'disconnect') statusListener?.(disconnected);
      if (change === 'pause') active.next(false);
      if (change === 'new-tap') await tap('second');
      if (change === 'already-open') router.url = '/message?messageId=first';
      retry(); await settle();
      expect(router.navigate).toHaveBeenCalledTimes(change === 'new-tap' ? 2 : 1);
    });

  it('dismisses an obsolete retry prompt when another Android notification opens', async () => {
    const { router, tap, offers, dismiss } = attachTapRouter();
    await startWithStoredInstallation();
    router.navigate.mockResolvedValueOnce(false);
    await tap('first');
    expect(offers).toHaveLength(1);
    await tap('second');
    expect(dismiss).toHaveBeenCalledTimes(1);
    expect(offers).toHaveLength(1);
    expect(router.navigate).toHaveBeenCalledTimes(2);
  });

  it('ignores cancelled Android routes already open or superseded by a later tap', async () => {
    const { router, offers, tap } = attachTapRouter();
    await startWithStoredInstallation();
    router.url = '/message?messageId=first&from=test';
    router.navigate.mockResolvedValueOnce(false);
    await tap('first');
    router.url = '/home/device';
    let finishOld!: (value: boolean) => void;
    router.navigate.mockReturnValueOnce(new Promise<boolean>(resolve => { finishOld = resolve; }));
    await tap('earlier'); await tap('latest');
    finishOld(false); await settle();
    expect(router.navigate).toHaveBeenCalledTimes(3);
    expect(offers).toEqual([]);
  });

  it.each(['account-a', 'account-b', null])('opens a cold Android notification only after its account is restored (%s)', async owner => {
    const { router } = attachTapRouter();
    dataService.authRestoreCompleted.next(false);
    dataService.auth = null;
    vi.mocked(Ntfy.consumeNotificationAction).mockResolvedValueOnce({
      message: message('cold', { sequence_id: 'destination' }),
    });
    await startWithStoredInstallation();
    actionListener?.();
    await settle();
    expect(Ntfy.consumeNotificationAction).not.toHaveBeenCalled();
    expect(router.navigate).not.toHaveBeenCalled();

    dataService.sessionEpoch++;
    dataService.auth = owner ? { accessToken: 'restored', uuid: owner } : null;
    dataService.authDataChanged.next();
    dataService.authRestoreCompleted.next(true);
    await settle();
    if (owner === 'account-a') {
      expect(Ntfy.consumeNotificationAction).toHaveBeenCalledOnce();
      expect(router.navigate).toHaveBeenCalledExactlyOnceWith(['/message'], {
        queryParams: { messageId: 'destination' }, replaceUrl: true,
      });
    } else {
      expect(Ntfy.consumeNotificationAction).not.toHaveBeenCalled();
      expect(router.navigate).not.toHaveBeenCalled();
    }
  });

  it.each(['cold', 'warm'])('does not let a late %s tap replace a newer Android destination or its retry', async origin => {
    const { router, tap, offers, retry } = attachTapRouter();
    if (origin === 'warm') await startWithStoredInstallation();
    let finish!: (value: { message: NtfyMessage }) => void;
    vi.mocked(Ntfy.consumeNotificationAction).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const startup = origin === 'cold' ? startWithStoredInstallation() : undefined;
    if (startup) await vi.waitFor(() => expect(Ntfy.consumeNotificationAction).toHaveBeenCalledOnce());
    else actionListener?.();

    router.navigate.mockResolvedValueOnce(false);
    await tap('newer');
    expect(offers).toHaveLength(1);
    finish({ message: message('old', { sequence_id: 'earlier' }) });
    await startup;
    await settle();
    expect(router.navigate).toHaveBeenCalledTimes(1);
    retry();
    await settle();
    expect(router.navigate.mock.calls).toEqual([
      [['/message'], { queryParams: { messageId: 'newer' }, replaceUrl: true }],
      [['/message'], { queryParams: { messageId: 'newer' }, replaceUrl: true }],
    ]);
  });

  it.each(['empty', 'wrong topic'])('keeps the pending Android tap when a faster read returns %s', async result => {
    const { router } = attachTapRouter();
    await startWithStoredInstallation();
    let finish!: (value: { message: NtfyMessage }) => void;
    vi.mocked(Ntfy.consumeNotificationAction)
      .mockReturnValueOnce(new Promise(resolve => { finish = resolve; }))
      .mockResolvedValueOnce(result === 'empty' ? {} : {
        message: { ...message('other', { sequence_id: 'unrelated' }), topic: 'another-installation' },
      });
    actionListener?.();
    actionListener?.();
    await settle();
    expect(router.navigate).not.toHaveBeenCalled();
    finish({ message: message('valid', { sequence_id: 'original' }) });
    await settle();
    expect(router.navigate).toHaveBeenCalledExactlyOnceWith(['/message'], {
      queryParams: { messageId: 'original' }, replaceUrl: true,
    });
  });

  it('consumes a cold-start tap then routes warm taps independently of received-message deduplication', async () => {
    const tapped = message('transport-1', { sequence_id: 'message-1', click: 'https://untrusted.invalid' });
    vi.mocked(Ntfy.consumeNotificationAction).mockResolvedValueOnce({ message: tapped });
    const actions: string[] = [], received: string[] = [];
    service.notificationActions$.subscribe(id => actions.push(id));
    service.messageIds$.subscribe(id => received.push(id));
    await startWithStoredInstallation();
    expect(actions).toEqual(['message-1']);
    messageListener?.(tapped);
    vi.mocked(Ntfy.consumeNotificationAction).mockResolvedValueOnce({ message: tapped });
    actionListener?.(); await settle();
    expect(actions).toEqual(['message-1', 'message-1']);
    expect(received).toEqual(['message-1']);
  });

  it.each(['renew', 'disconnect'])('delivers a pending warm tap only on the same live connection (%s)', async mode => {
    const actions: string[] = [];
    service.notificationActions$.subscribe(id => actions.push(id));
    await startWithStoredInstallation();
    let finish!: (value: { message: NtfyMessage }) => void;
    vi.mocked(Ntfy.consumeNotificationAction).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    actionListener?.();
    if (mode === 'disconnect') {
      statusListener?.(disconnected);
      statusListener?.(running);
    } else {
      dataService.auth = { accessToken: 'renewed', uuid: 'account-a' };
      dataService.authDataChanged.next();
    }
    await settle();
    finish({ message: message('t', { sequence_id: 'warm' }) });
    await settle();
    expect(actions).toEqual(mode === 'renew' ? ['warm'] : []);
    assertUntouched();
  });

  // The Android plugin removes the tap before its bridge promise resolves.
  // A later foreground read returns an empty object unless another card was tapped.
  async function pendingTapAtPause() {
    const route = attachTapRouter();
    await startWithStoredInstallation();
    let finish!: (value: { message: NtfyMessage }) => void;
    vi.mocked(Ntfy.consumeNotificationAction).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    actionListener?.();
    expect(Ntfy.consumeNotificationAction).toHaveBeenCalledTimes(2);
    active.next(false);
    return { ...route, finish: () => finish({ message: message('transport', { sequence_id: 'paused-alarm' }) }) };
  }

  async function takeBeforePause() {
    const route = await pendingTapAtPause();
    route.finish();
    await settle();
    expect(route.router.navigate).not.toHaveBeenCalled();
    return route;
  }

  it.each(['status', 'tap', 'empty'] as const)(
    'delivers a slow native tap only after the immediate return is verified and empty (reply during %s)', async phase => {
      const { router, finish } = await pendingTapAtPause();
      let connected!: (status: NtfyStatus) => void;
      let empty!: (value: { message?: NtfyMessage }) => void;
      vi.mocked(Ntfy.getStatus).mockReturnValueOnce(new Promise(resolve => { connected = resolve; }));
      vi.mocked(Ntfy.consumeNotificationAction).mockReturnValueOnce(new Promise(resolve => { empty = resolve; }));
      active.next(true);
      if (phase === 'status') finish();
      await settle();
      expect(router.navigate).not.toHaveBeenCalled();
      connected(running);
      await settle();
      expect(Ntfy.consumeNotificationAction).toHaveBeenCalledTimes(3);
      if (phase === 'tap') finish();
      await settle();
      expect(router.navigate).not.toHaveBeenCalled();
      empty({});
      if (phase === 'empty') {
        await settle();
        expect(router.navigate).not.toHaveBeenCalled();
        finish();
      }
      await settle();
      expect(router.navigate).toHaveBeenCalledExactlyOnceWith(['/message'], {
        queryParams: { messageId: 'paused-alarm' }, replaceUrl: true,
      });
      assertUntouched();
    },
  );

  it.each(['on return', 'after return'] as const)('opens a newer tap %s without waiting for the old bridge reply', async when => {
    const { router, finish, tap } = await pendingTapAtPause();
    if (when === 'on return') {
      vi.mocked(Ntfy.consumeNotificationAction).mockResolvedValueOnce({
        message: message('new', { sequence_id: 'new-share' }),
      });
    }
    active.next(true);
    await settle();
    if (when === 'after return') await tap('new-share');
    expect(router.navigate).toHaveBeenCalledExactlyOnceWith(['/message'], {
      queryParams: { messageId: 'new-share' }, replaceUrl: true,
    });
    finish();
    await settle();
    expect(router.navigate).toHaveBeenCalledOnce();
    assertUntouched();
  });

  it.each(['second pause', 'disconnect', 'account', 'installation', 'denied', 'wrong topic', 'bad reply', 'timeout'] as const)(
    'does not open a late native tap after %s', async change => {
      vi.useFakeTimers();
      const { router, finish } = await pendingTapAtPause();
      if (change === 'denied') vi.mocked(Ntfy.getStatus).mockResolvedValueOnce({ ...running, notificationPermission: 'denied' });
      if (change === 'wrong topic') vi.mocked(Ntfy.getStatus).mockResolvedValueOnce({ ...running, topics: ['other'] });
      if (change === 'bad reply') vi.mocked(Ntfy.consumeNotificationAction).mockResolvedValueOnce([] as never);
      active.next(true);
      await settle();
      if (change === 'second pause') { active.next(false); active.next(true); }
      if (change === 'disconnect') { statusListener?.(disconnected); statusListener?.(running); }
      if (change === 'account') {
        dataService.sessionEpoch++;
        dataService.auth = { accessToken: 'new', uuid: 'account-b' };
      }
      if (change === 'installation') {
        const current = (service as unknown as { storedInstallation: ReturnType<typeof storedActiveInstallation> }).storedInstallation;
        current.serverInstallationId = 'replaced';
      }
      if (change === 'timeout') await vi.advanceTimersByTimeAsync(10_001);
      await settle();
      finish();
      await settle();
      expect(router.navigate).not.toHaveBeenCalled();
      assertUntouched();
    },
  );

  it('delivers a tap taken just before pause once, only after verifying the returning stream and checking for a newer tap', async () => {
    const { router } = await takeBeforePause();
    let connected!: (status: NtfyStatus) => void;
    let empty!: (value: { message?: NtfyMessage }) => void;
    vi.mocked(Ntfy.getStatus).mockReturnValueOnce(new Promise(resolve => { connected = resolve; }));
    vi.mocked(Ntfy.consumeNotificationAction).mockReturnValueOnce(new Promise(resolve => { empty = resolve; }));
    active.next(true);
    await settle();
    expect(router.navigate).not.toHaveBeenCalled();
    expect(Ntfy.consumeNotificationAction).toHaveBeenCalledTimes(2);
    connected(running);
    await settle();
    expect(Ntfy.consumeNotificationAction).toHaveBeenCalledTimes(3);
    expect(router.navigate).not.toHaveBeenCalled();
    empty({});
    await settle();
    expect(router.navigate).toHaveBeenCalledExactlyOnceWith(['/message'], {
      queryParams: { messageId: 'paused-alarm' }, replaceUrl: true,
    });
    active.next(false);
    active.next(true);
    await settle();
    expect(router.navigate).toHaveBeenCalledOnce();
    assertUntouched();
  });

  it.each(['switch', 'new-session', 'disconnect', 'wrong-topic', 'other-installation', 'other-subscription',
    'offline', 'status-failure', 'tap-failure', 'invalid-reply', 'malformed-reply',
  ] as const)('retires a tap taken before pause on %s, even after a later healthy check', async change => {
    const { router } = await takeBeforePause();
    if (change === 'switch' || change === 'new-session') {
      dataService.sessionEpoch++;
      dataService.auth = { accessToken: 'new-session', uuid: change === 'switch' ? 'account-b' : 'account-a' };
      dataService.authDataChanged.next();
      await settle();
    }
    if (change === 'disconnect') statusListener?.(disconnected);
    if (change === 'wrong-topic') vi.mocked(Ntfy.getStatus).mockResolvedValueOnce({ ...running, topics: ['other'] });
    const stored = (service as unknown as { storedInstallation: ReturnType<typeof storedActiveInstallation> }).storedInstallation;
    if (change === 'other-installation') stored.serverInstallationId = 'replacement';
    if (change === 'other-subscription') stored.ntfy = { ...stored.ntfy };
    if (change === 'offline') vi.mocked(Ntfy.getStatus).mockResolvedValueOnce(disconnected);
    if (change === 'status-failure') vi.mocked(Ntfy.getStatus).mockRejectedValueOnce(Error('no status'));
    if (change === 'tap-failure') vi.mocked(Ntfy.consumeNotificationAction).mockRejectedValueOnce(Error('no reply'));
    if (change === 'malformed-reply') vi.mocked(Ntfy.consumeNotificationAction).mockResolvedValueOnce([] as never);
    if (change === 'invalid-reply') vi.mocked(Ntfy.consumeNotificationAction).mockResolvedValueOnce({
      message: { ...message('other', { sequence_id: 'foreign-id' }), topic: 'other' },
    });
    active.next(true);
    await settle();
    active.next(false);
    active.next(true);
    await settle();
    expect(router.navigate).not.toHaveBeenCalled();
  });

  it.each(['on return', 'during the return read'])('keeps only the newer tap %s when an earlier tap completed in pause', async when => {
    const { router, tap } = await takeBeforePause();
    let release!: (value: { message?: NtfyMessage }) => void;
    if (when === 'on return') {
      vi.mocked(Ntfy.consumeNotificationAction).mockResolvedValueOnce({
        message: message('new', { sequence_id: 'new-share' }),
      });
    } else {
      vi.mocked(Ntfy.consumeNotificationAction).mockReturnValueOnce(new Promise(resolve => { release = resolve; }));
    }
    active.next(true);
    await settle();
    if (when === 'during the return read') {
      await tap('new-share');
      release({});
      await settle();
    }
    expect(router.navigate).toHaveBeenCalledExactlyOnceWith(['/message'], {
      queryParams: { messageId: 'new-share' }, replaceUrl: true,
    });
  });

  it('ignores consumed taps for another topic, invalid business IDs, or a changed account session', async () => {
    const actions: string[] = [];
    service.notificationActions$.subscribe(id => actions.push(id));
    await startWithStoredInstallation();
    for (const invalid of [
      { ...message('t', { sequence_id: 'm' }), topic: 'another-installation' },
      message('t', { sequence_id: 'bad\nmessage' }),
      message('t', { click: 'diandeng://share/' + 'A'.repeat(43) }),
    ]) {
      vi.mocked(Ntfy.consumeNotificationAction).mockResolvedValueOnce({ message: invalid });
      actionListener?.(); await settle();
    }
    let release!: (value: { message: NtfyMessage }) => void;
    vi.mocked(Ntfy.consumeNotificationAction).mockReturnValueOnce(new Promise(resolve => { release = resolve; }));
    actionListener?.();
    dataService.sessionEpoch += 1;
    dataService.auth = { accessToken: 'another-token', uuid: 'account-b' };
    release({ message: message('t', { sequence_id: 'old-account' }) }); await settle();
    expect(actions).toEqual([]);
  });

  it('does not route a tap from a retired installation or while logged out', async () => {
    const actions: string[] = [];
    service.notificationActions$.subscribe(id => actions.push(id));
    await startWithStoredInstallation();
    (service as any).storedInstallation.state = 'revoke_pending';
    vi.mocked(Ntfy.consumeNotificationAction).mockResolvedValue({ message: message('t', { sequence_id: 'm' }) });
    actionListener?.(); await settle();
    (service as any).storedInstallation.state = 'active';
    dataService.auth = null;
    actionListener?.(); await settle();
    expect(actions).toEqual([]);
  });

  it('replays a provisioning POST with the same body and key, then starts server credentials', async () => {
    vi.useFakeTimers();
    const result = service.ensureInstallation();
    await settle();

    const first = httpTesting.expectOne(API.NOTIFICATION_INSTALLATIONS.COLLECTION);
    const firstBody = first.request.body;
    const firstKey = first.request.headers.get('Idempotency-Key');
    expect(first.request.method).toBe('POST');
    expect(firstBody).toEqual({
      installationId: expect.any(String),
      platform: 'android',
    });
    expect(firstKey).toEqual(expect.any(String));
    first.flush(
      installationEnvelope(202, firstBody.installationId, 'server-installation', 'provisioning'),
      noStoreResponse(202, 'Accepted'),
    );

    await settle();
    await vi.advanceTimersByTimeAsync(1_999);
    httpTesting.expectNone(() => true);
    await vi.advanceTimersByTimeAsync(1);
    await settle();
    const replay = httpTesting.expectOne(API.NOTIFICATION_INSTALLATIONS.COLLECTION);
    expect(replay.request.body).toEqual(firstBody);
    expect(replay.request.headers.get('Idempotency-Key')).toBe(firstKey);
    replay.flush(
      installationEnvelope(200, firstBody.installationId, 'server-installation', 'active', credentials),
      noStoreResponse(200, 'OK'),
    );

    await expect(result).resolves.toBe(true);
    expect(Ntfy.start).toHaveBeenCalledWith(expect.objectContaining({
      baseUrl: credentials.baseUrl,
      username: credentials.username,
      topics: [credentials.topic],
      token: credentials.token,
      autoStartOnBoot: true,
      foregroundText: NTFY_CONFIG.foregroundText,
    }));
    const saved = vi.mocked(SecureStorage.set).mock.calls.at(-1)?.[1];
    expect(saved).toMatchObject({
      version: 2,
      current: {
        ownerAccountId: 'account-a',
        installationId: firstBody.installationId,
        idempotencyKey: firstKey,
        serverInstallationId: 'server-installation',
        state: 'active',
        ntfy: credentials,
      },
      pendingCleanup: [],
    });
  });

  it('rotates both client identifiers after a 409 conflict', async () => {
    const result = service.ensureInstallation();
    await settle();

    const first = httpTesting.expectOne(API.NOTIFICATION_INSTALLATIONS.COLLECTION);
    const firstId = first.request.body.installationId;
    const firstKey = first.request.headers.get('Idempotency-Key');
    first.flush(
      {
        status: 409,
        errorCode: 'NOTIFICATION_IDEMPOTENCY_CONFLICT',
        errorMessage: 'conflict',
        data: null,
      },
      { status: 409, statusText: 'Conflict' },
    );

    await settle();
    const replacement = httpTesting.expectOne(API.NOTIFICATION_INSTALLATIONS.COLLECTION);
    expect(replacement.request.body.installationId).not.toBe(firstId);
    expect(replacement.request.headers.get('Idempotency-Key')).not.toBe(firstKey);
    replacement.flush(
      installationEnvelope(
        201,
        replacement.request.body.installationId,
        'replacement-server-id',
        'active',
        credentials,
      ),
      noStoreResponse(201, 'Created'),
    );

    await expect(result).resolves.toBe(true);
  });

  it('preserves a different-account cleanup handle while provisioning current credentials', async () => {
    vi.mocked(SecureStorage.get).mockResolvedValue({
      ...storedActiveInstallation(),
      ownerAccountId: 'account-b',
    });
    const result = service.ensureInstallation();
    await settle();

    const request = httpTesting.expectOne(API.NOTIFICATION_INSTALLATIONS.COLLECTION);
    expect(request.request.body.installationId).not.toBe('client-installation');
    expect(request.request.headers.get('Idempotency-Key')).not.toBe('operation-key');
    request.flush(
      installationEnvelope(
        201,
        request.request.body.installationId,
        'new-account-server-id',
        'active',
        credentials,
      ),
      noStoreResponse(201, 'Created'),
    );

    await expect(result).resolves.toBe(true);
    expect(Ntfy.stop).toHaveBeenCalled();
    expect(Ntfy.clearMessages).toHaveBeenCalled();
    const saved = vi.mocked(SecureStorage.set).mock.calls.at(-1)?.[1];
    expect(saved).toMatchObject({
      version: 2,
      current: {
        ownerAccountId: 'account-a',
        serverInstallationId: 'new-account-server-id',
        ntfy: credentials,
      },
      pendingCleanup: [{
        ownerAccountId: 'account-b',
        installationId: 'client-installation',
        idempotencyKey: 'operation-key',
        serverInstallationId: 'server-installation',
      }],
    });
  });

  it('preserves the server id from a stale old-account POST before provisioning the new account', async () => {
    const init = service.init();
    await settle();

    const accountARequest = httpTesting.expectOne(
      API.NOTIFICATION_INSTALLATIONS.COLLECTION,
    );
    dataService.sessionEpoch += 1;
    dataService.auth = { accessToken: 'account-b-token' };
    dataService.authDataChanged.next();

    accountARequest.flush(
      installationEnvelope(
        201,
        accountARequest.request.body.installationId,
        'account-a-server-id',
        'active',
        credentials,
      ),
      noStoreResponse(201, 'Created'),
    );
    await init;
    await settle();

    expect(Ntfy.start).not.toHaveBeenCalled();
    httpTesting.expectNone(API.NOTIFICATION_INSTALLATIONS.COLLECTION);

    dataService.userDataLoader.next(false);
    dataService.user = { id: 'account-b' };
    dataService.userDataLoader.next(true);
    await settle();

    const accountBRequest = httpTesting.expectOne(
      API.NOTIFICATION_INSTALLATIONS.COLLECTION,
    );
    expect(accountBRequest.request.body.installationId).not.toBe(
      accountARequest.request.body.installationId,
    );
    const accountBCredentials = {
      ...credentials,
      username: 'account-b-subscriber',
      topic: 'account-b-topic',
      token: 'account-b-token',
    };
    accountBRequest.flush(
      installationEnvelope(
        201,
        accountBRequest.request.body.installationId,
        'account-b-server-id',
        'active',
        accountBCredentials,
      ),
      noStoreResponse(201, 'Created'),
    );
    await settle();

    expect(Ntfy.start).toHaveBeenCalledTimes(1);
    expect(Ntfy.start).toHaveBeenCalledWith(expect.objectContaining({
      username: accountBCredentials.username,
      topics: [accountBCredentials.topic],
      token: accountBCredentials.token,
    }));
    expect(vi.mocked(SecureStorage.set).mock.calls.at(-1)?.[1]).toMatchObject({
      version: 2,
      current: {
        ownerAccountId: 'account-b',
        serverInstallationId: 'account-b-server-id',
        state: 'active',
        ntfy: accountBCredentials,
      },
      pendingCleanup: [{
        ownerAccountId: 'account-a',
        installationId: accountARequest.request.body.installationId,
        idempotencyKey: accountARequest.request.headers.get('Idempotency-Key'),
        serverInstallationId: 'account-a-server-id',
      }],
    });
  });

  it('keeps account A pending after forced expiry while account B provisions normally', async () => {
    vi.mocked(SecureStorage.get).mockResolvedValue(storedActiveInstallation());
    const init = service.init();
    await settle();

    httpTesting.expectNone(API.NOTIFICATION_INSTALLATIONS.COLLECTION);
    await init;

    dataService.sessionEpoch += 1;
    dataService.auth = null;
    dataService.authDataChanged.next();
    await settle();

    dataService.sessionEpoch += 1;
    dataService.auth = {
      accessToken: 'account-b-access-token',
      uuid: 'account-b',
    };
    dataService.user = { id: 'account-b' };
    dataService.authDataChanged.next();
    await settle();

    httpTesting.expectNone(
      API.NOTIFICATION_INSTALLATIONS.DETAIL('server-installation'),
    );
    const accountBPost = httpTesting.expectOne(
      API.NOTIFICATION_INSTALLATIONS.COLLECTION,
    );
    const accountBCredentials = {
      ...credentials,
      username: 'account-b-subscriber',
      topic: 'account-b-topic',
      token: 'account-b-token',
    };
    accountBPost.flush(
      installationEnvelope(
        201,
        accountBPost.request.body.installationId,
        'account-b-server-id',
        'active',
        accountBCredentials,
      ),
      noStoreResponse(201, 'Created'),
    );
    await settle();

    expect(vi.mocked(SecureStorage.set).mock.calls.at(-1)?.[1]).toMatchObject({
      version: 2,
      current: {
        ownerAccountId: 'account-b',
        serverInstallationId: 'account-b-server-id',
        ntfy: accountBCredentials,
      },
      pendingCleanup: [{
        ownerAccountId: 'account-a',
        installationId: 'client-installation',
        idempotencyKey: 'operation-key',
        serverInstallationId: 'server-installation',
      }],
    });
  });

  it('recovers a pending account A server id before deleting and reprovisioning', async () => {
    vi.mocked(SecureStorage.get).mockResolvedValue(storedState(null, [{
      ownerAccountId: 'account-a',
      installationId: 'orphan-client-installation',
      idempotencyKey: 'orphan-operation-key',
    }]));

    const result = service.ensureInstallation();
    await settle();
    const recoveryPost = httpTesting.expectOne(
      API.NOTIFICATION_INSTALLATIONS.COLLECTION,
    );
    expect(recoveryPost.request.body).toEqual({
      installationId: 'orphan-client-installation',
      platform: 'android',
    });
    expect(recoveryPost.request.headers.get('Idempotency-Key')).toBe(
      'orphan-operation-key',
    );
    recoveryPost.flush(
      installationEnvelope(
        202,
        'orphan-client-installation',
        'orphan-server-installation',
        'provisioning',
      ),
      noStoreResponse(202, 'Accepted'),
    );
    await settle();

    const cleanupDelete = httpTesting.expectOne(
      API.NOTIFICATION_INSTALLATIONS.DETAIL('orphan-server-installation'),
    );
    cleanupDelete.flush(
      installationEnvelope(
        200,
        'orphan-client-installation',
        'orphan-server-installation',
        'revoked',
      ),
      { status: 200, statusText: 'OK' },
    );
    await settle();

    const replacementPost = httpTesting.expectOne(
      API.NOTIFICATION_INSTALLATIONS.COLLECTION,
    );
    expect(replacementPost.request.body.installationId).not.toBe(
      'orphan-client-installation',
    );
    replacementPost.flush(
      installationEnvelope(
        201,
        replacementPost.request.body.installationId,
        'replacement-server-installation',
        'active',
        credentials,
      ),
      noStoreResponse(201, 'Created'),
    );

    await expect(result).resolves.toBe(true);
    expect(vi.mocked(SecureStorage.set).mock.calls.at(-1)?.[1]).toMatchObject({
      version: 2,
      current: {
        ownerAccountId: 'account-a',
        serverInstallationId: 'replacement-server-installation',
        ntfy: credentials,
      },
      pendingCleanup: [],
    });
  });

  it('blocks reprovisioning when owned cleanup fails and drops an already-revoked pending record', async () => {
    vi.mocked(SecureStorage.get).mockResolvedValue(storedState(null, [
      {
        ownerAccountId: 'account-a',
        installationId: 'already-revoked-client-installation',
        idempotencyKey: 'already-revoked-operation-key',
      },
      {
        ownerAccountId: 'account-a',
        installationId: 'blocked-client-installation',
        idempotencyKey: 'blocked-operation-key',
        serverInstallationId: 'blocked-server-installation',
      },
    ]));

    const result = service.ensureInstallation();
    await settle();
    const recoveryPost = httpTesting.expectOne(
      API.NOTIFICATION_INSTALLATIONS.COLLECTION,
    );
    expect(recoveryPost.request.body.installationId).toBe(
      'already-revoked-client-installation',
    );
    recoveryPost.flush(
      {
        status: 409,
        errorCode: 'NOTIFICATION_INSTALLATION_REVOKED',
        errorMessage: 'installation already revoked',
        data: null,
      },
      { status: 409, statusText: 'Conflict' },
    );
    await settle();

    const cleanupDelete = httpTesting.expectOne(
      API.NOTIFICATION_INSTALLATIONS.DETAIL('blocked-server-installation'),
    );
    cleanupDelete.flush(
      {
        status: 403,
        errorCode: 'AUTH_FORBIDDEN',
        errorMessage: 'forbidden',
        data: null,
      },
      { status: 403, statusText: 'Forbidden' },
    );

    await expect(result).resolves.toBe(false);
    httpTesting.expectNone(API.NOTIFICATION_INSTALLATIONS.COLLECTION);
    expect(vi.mocked(SecureStorage.set).mock.calls.at(-1)?.[1]).toEqual({
      version: 2,
      current: null,
      pendingCleanup: [{
        ownerAccountId: 'account-a',
        installationId: 'blocked-client-installation',
        idempotencyKey: 'blocked-operation-key',
        serverInstallationId: 'blocked-server-installation',
      }],
    });
  });

  it('emits only current-account exact-topic business IDs, ignoring stale sessions and transport IDs', async () => {
    vi.mocked(SecureStorage.get).mockImplementation(key => Promise.resolve(
      key === NTFY_CONFIG.secureStorageKey ? storedState(storedActiveInstallation(), []) : null,
    ));
    const ids: string[] = [];
    service.messageIds$.subscribe((id) => ids.push(id));
    vi.mocked(Ntfy.getStatus).mockResolvedValue({ ...connectedStatus, baseUrl: credentials.baseUrl, topics: [credentials.topic] });
    await service.init();
    httpTesting.expectNone(API.NOTIFICATION_INSTALLATIONS.COLLECTION);
    expect(messageListener).not.toBeNull();
    messageListener?.(message('transport-1', { sequence_id: 'message-1' }));
    messageListener?.(message('transport-2', { sequence_id: 'message-1' }));
    messageListener?.(message('transport-3', { sequence_id: 'message-2' }));
    messageListener?.(message('message-3', {}));
    messageListener?.({ ...message('transport-4', { sequence_id: 'wrong-topic' }), topic: 'another-installation' });
    messageListener?.(message('transport-5', { sequence_id: 'bad\nmessage' }));
    dataService.auth = { accessToken: 'another-token', uuid: 'account-b' };
    messageListener?.(message('transport-6', { sequence_id: 'old-account' }));
    dataService.auth = null;
    messageListener?.(message('transport-7', { sequence_id: 'logged-out' }));

    expect(ids).toEqual(['message-1', 'message-2']);
  });

  it('rejects multi-topic and path-bearing credentials rather than widening subscription scope', async () => {
    for (const invalid of [{ ...credentials, topic: 'private-topic,another-topic' },
      { ...credentials, topic: '*' }, { ...credentials, baseUrl: 'https://ntfy.example.test/other' },
      { ...credentials, token: 'token\nheader' }]) {
      const result = service.ensureInstallation(); await settle();
      const req = httpTesting.expectOne(API.NOTIFICATION_INSTALLATIONS.COLLECTION);
      req.flush(installationEnvelope(200, req.request.body.installationId, 'server-installation', 'active', invalid), noStoreResponse(200, 'OK'));
      await expect(result).resolves.toBe(false);
    }
    expect(Ntfy.start).not.toHaveBeenCalled();
  });

  it('coalesces logout, stops local delivery and acknowledges a prompt remote revocation', async () => {
    vi.useFakeTimers();
    vi.mocked(SecureStorage.get).mockResolvedValue(storedActiveInstallation());
    const result = service.revokeForLogout();
    expect(service.revokeForLogout()).toBe(result);
    await settle();
    const request = httpTesting.expectOne(API.NOTIFICATION_INSTALLATIONS.DETAIL('server-installation'));
    expect(request.request.method).toBe('DELETE');
    expect(Ntfy.stop).toHaveBeenCalled(); expect(Ntfy.clearMessages).toHaveBeenCalled();
    await expect(service.ensureInstallation()).resolves.toBe(false);
    const ids: string[] = [];
    service.messageIds$.subscribe(id => ids.push(id));
    (service as any).handleMessage(message('old', { sequence_id: 'message-old' }));
    expect(ids).toEqual([]);
    request.flush(installationEnvelope(200, 'client-installation', 'server-installation', 'revoked'), noStoreResponse(200, 'OK'));
    await expect(result).resolves.toBe(true);
    expect(SecureStorage.remove).toHaveBeenCalledWith(NTFY_CONFIG.secureStorageKey);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['stop', 'clearMessages'] as const)('bounds logout while native %s hangs without letting a late stop affect a new login', async method => {
    vi.useFakeTimers();
    vi.mocked(SecureStorage.get).mockResolvedValue(storedActiveInstallation());
    let release!: () => void;
    const pause = new Promise<void>(resolve => { release = resolve; });
    if (method === 'stop') vi.mocked(Ntfy.stop).mockImplementationOnce(async () => {
      await pause;
      return { ...connectedStatus, state: 'stopped', running: false, connected: false };
    });
    else vi.mocked(Ntfy.clearMessages).mockImplementationOnce(() => pause);
    let result: boolean | undefined;
    service.revokeForLogout().then(value => { result = value; });
    await settle();
    const request = httpTesting.expectOne(API.NOTIFICATION_INSTALLATIONS.DETAIL('server-installation'));
    request.flush(installationEnvelope(200, 'client-installation', 'server-installation', 'revoked'), noStoreResponse(200, 'OK'));
    await vi.advanceTimersByTimeAsync(2000);
    expect(result).toBe(false);
    expect(Ntfy.stop).toHaveBeenCalledOnce();
    dataService.sessionEpoch++;
    dataService.auth = { accessToken: 'new-token', uuid: 'account-b' };
    const next = service.ensureInstallation();
    await settle();
    httpTesting.expectNone(() => true);
    release();
    await settle();
    expect(Ntfy.clearMessages).toHaveBeenCalledOnce();
    const provision = httpTesting.expectOne(API.NOTIFICATION_INSTALLATIONS.COLLECTION);
    provision.flush(installationEnvelope(201, provision.request.body.installationId, 'next-server-id', 'active',
      { ...credentials, topic:'b-topic' }), noStoreResponse(201, 'Created'));
    await expect(next).resolves.toBe(true);
    expect(Ntfy.start).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not start another storage read or hang logout if the first read stalls', async () => {
    vi.useFakeTimers();
    vi.mocked(SecureStorage.get).mockImplementationOnce(() => new Promise(() => {}));
    let result: boolean | undefined;
    service.revokeForLogout().then(value => { result = value; });
    await vi.advanceTimersByTimeAsync(2000);
    expect(result).toBe(false);
    expect(SecureStorage.get).toHaveBeenCalledOnce();
    expect(Ntfy.stop).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
    httpTesting.expectNone(() => true);
  });

  it('never refreshes the login during either step of an Android logout revocation', async () => {
    const data = new DataService();
    await data.init();
    await data.setAuthData({ uuid: 'account-a', accessToken: 'a', refreshToken: 'r', tokenType: 'bearer' });
    const backend = TestBed.inject(HttpBackend);
    const navigateRoot = vi.fn().mockResolvedValue(true);
    const interceptor = new ServerInterceptor(backend, { navigateRoot } as unknown as NavController, data);
    const http = new HttpClient({ handle: request => interceptor.intercept(request, backend) });
    const notifications = new NtfyService(http, data, { active } as AppVisibilityService);
    vi.mocked(SecureStorage.get).mockResolvedValue({
      version: 1, ownerAccountId: 'account-a', installationId: 'client-installation',
      idempotencyKey: 'operation-key', state: 'provisioning',
    });
    const result = notifications.revokeForLogout();
    await settle();
    const registration = httpTesting.expectOne(API.NOTIFICATION_INSTALLATIONS.COLLECTION);
    expect(registration.request.headers.get('Authorization')).toBe('Bearer a');
    expect(registration.request.context.get(GATEWAY_NO_AUTH_REPLAY)).toBe(true);
    registration.flush(installationEnvelope(201, 'client-installation', 'server-installation', 'active',
      credentials), noStoreResponse(201, 'Created'));
    await settle();
    const revoke = httpTesting.expectOne(API.NOTIFICATION_INSTALLATIONS.DETAIL('server-installation'));
    expect(revoke.request.headers.get('Authorization')).toBe('Bearer a');
    expect(revoke.request.context.get(GATEWAY_NO_AUTH_REPLAY)).toBe(true);
    revoke.flush({}, { status: 401, statusText: 'Unauthorized' });
    httpTesting.expectNone(API.AUTH.REFRESH);
    await expect(result).resolves.toBe(false);
    httpTesting.expectNone(() => true);
    expect(navigateRoot).not.toHaveBeenCalled();
    expect(data.auth?.uuid).toBe('account-a');
    expect(data.takeSessionExpiryNotice()).toBe(false);
  });

  it('bounds logout during retriable DELETE failures and persists credential-free cleanup intent', async () => {
    vi.useFakeTimers();
    vi.mocked(SecureStorage.get).mockResolvedValue(storedActiveInstallation());
    const result = service.revokeForLogout(); await settle();
    httpTesting.expectOne(API.NOTIFICATION_INSTALLATIONS.DETAIL('server-installation')).flush(
      { errorCode: 'NOTIFICATION_UNAVAILABLE' }, { status: 503, statusText: 'Unavailable' });
    await vi.advanceTimersByTimeAsync(999); await settle();
    httpTesting.expectNone(API.NOTIFICATION_INSTALLATIONS.DETAIL('server-installation'));
    await vi.advanceTimersByTimeAsync(1); await settle();
    httpTesting.expectOne(API.NOTIFICATION_INSTALLATIONS.DETAIL('server-installation')).flush(
      { errorCode: 'NOTIFICATION_UNAVAILABLE' }, { status: 503, statusText: 'Unavailable' });
    await vi.advanceTimersByTimeAsync(1000); await expect(result).resolves.toBe(false);
    expect(vi.mocked(SecureStorage.set).mock.calls.at(-1)?.[1]).toEqual({ version: 2, current: null,
      pendingCleanup: [{ ownerAccountId: 'account-a', installationId: 'client-installation',
        idempotencyKey: 'operation-key', serverInstallationId: 'server-installation' }] });
    await expect(service.ensureInstallation()).resolves.toBe(false);
    dataService.sessionEpoch++; dataService.auth = null; dataService.user = {};
    await vi.advanceTimersByTimeAsync(10000); await settle();
    httpTesting.expectNone(() => true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not wait indefinitely for provisioning or persist its late active credentials after logout', async () => {
    vi.useFakeTimers();
    const provisioning = service.ensureInstallation(); await settle();
    const request = httpTesting.expectOne(API.NOTIFICATION_INSTALLATIONS.COLLECTION);
    const installationId = request.request.body.installationId;
    const result = service.revokeForLogout(); await settle();
    await vi.advanceTimersByTimeAsync(2000); await expect(result).resolves.toBe(false);
    expect(vi.mocked(SecureStorage.set).mock.calls.at(-1)?.[1]).toMatchObject({ version: 2, current: null,
      pendingCleanup: [{ ownerAccountId: 'account-a', installationId }] });
    dataService.sessionEpoch++; dataService.auth = null; dataService.user = {};
    request.flush(installationEnvelope(201, installationId, 'late-server-id', 'active', credentials), noStoreResponse(201, 'Created'));
    await expect(provisioning).resolves.toBe(false); await settle();
    expect(Ntfy.start).not.toHaveBeenCalled();
    const saved = vi.mocked(SecureStorage.set).mock.calls.at(-1)?.[1];
    expect(saved).toMatchObject({ version: 2, current: null,
      pendingCleanup: [{ ownerAccountId: 'account-a', installationId, serverInstallationId: 'late-server-id' }] });
    expect(JSON.stringify(saved)).not.toContain('private-token');
    httpTesting.expectNone(() => true); expect(vi.getTimerCount()).toBe(0);
  });

  it('honors an explicit zero Retry-After rather than treating it as absent', async () => {
    vi.useFakeTimers();
    vi.mocked(SecureStorage.get).mockResolvedValue(storedActiveInstallation());
    const result = service.revokeForLogout(); await settle();
    httpTesting.expectOne(API.NOTIFICATION_INSTALLATIONS.DETAIL('server-installation')).flush(
      { errorCode: 'NOTIFICATION_UNAVAILABLE' }, { status: 503, statusText: 'Unavailable', headers: { 'Retry-After': '0' } });
    await vi.advanceTimersByTimeAsync(1); await settle();
    httpTesting.expectOne(API.NOTIFICATION_INSTALLATIONS.DETAIL('server-installation')).flush(
      installationEnvelope(200, 'client-installation', 'server-installation', 'revoked'), noStoreResponse(200, 'OK'));
    await expect(result).resolves.toBe(true); expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps late old-account revocation serialized and never erases a newer account record', async () => {
    vi.useFakeTimers();
    vi.mocked(SecureStorage.get).mockResolvedValue(storedActiveInstallation());
    const logout = service.revokeForLogout(); await settle();
    const oldDelete = httpTesting.expectOne(API.NOTIFICATION_INSTALLATIONS.DETAIL('server-installation'));
    await vi.advanceTimersByTimeAsync(2000); await expect(logout).resolves.toBe(false);
    dataService.sessionEpoch++; dataService.auth = { accessToken: 'b-token', uuid: 'account-b' }; dataService.user = { id: 'account-b' };
    const provisioning = service.ensureInstallation(); await settle();
    httpTesting.expectNone(API.NOTIFICATION_INSTALLATIONS.COLLECTION);
    oldDelete.flush(installationEnvelope(200, 'client-installation', 'server-installation', 'revoked'), noStoreResponse(200, 'OK'));
    await settle();
    const next = httpTesting.expectOne(API.NOTIFICATION_INSTALLATIONS.COLLECTION);
    const nextCredentials = { ...credentials, username: 'b-user', topic: 'b-topic', token: 'b-private-token' };
    next.flush(installationEnvelope(201, next.request.body.installationId, 'b-server-id', 'active', nextCredentials), noStoreResponse(201, 'Created'));
    await expect(provisioning).resolves.toBe(true); await settle();
    expect(vi.mocked(SecureStorage.set).mock.calls.at(-1)?.[1]).toMatchObject({ version: 2,
      current: { ownerAccountId: 'account-b', serverInstallationId: 'b-server-id', ntfy: nextCredentials }, pendingCleanup: [] });
    expect(Ntfy.start).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('replays DELETE for revoke_pending and removes the secure record after revoked', async () => {
    vi.useFakeTimers();
    vi.mocked(SecureStorage.get).mockImplementation((key) => Promise.resolve(
      key === NTFY_CONFIG.legacySecureStorageKey
        ? storedActiveInstallation()
        : null,
    ));
    const result = service.revoke();
    await settle();

    const first = httpTesting.expectOne(
      API.NOTIFICATION_INSTALLATIONS.DETAIL('server-installation'),
    );
    expect(first.request.method).toBe('DELETE');
    expect(first.request.context.get(GATEWAY_NO_AUTH_REPLAY)).toBe(false);
    first.flush(
      installationEnvelope(202, 'client-installation', 'server-installation', 'revoke_pending'),
      { status: 202, statusText: 'Accepted' },
    );

    await settle();
    await vi.advanceTimersByTimeAsync(NTFY_CONFIG.revokeRetryDelaysMs[0]);
    await settle();
    const replay = httpTesting.expectOne(
      API.NOTIFICATION_INSTALLATIONS.DETAIL('server-installation'),
    );
    replay.flush(
      installationEnvelope(200, 'client-installation', 'server-installation', 'revoked'),
      { status: 200, statusText: 'OK' },
    );

    await expect(result).resolves.toBe(true);
    expect(Ntfy.stop).toHaveBeenCalled();
    expect(Ntfy.clearMessages).toHaveBeenCalled();
    expect(SecureStorage.remove).toHaveBeenCalledWith(
      NTFY_CONFIG.legacySecureStorageKey,
    );
    expect(SecureStorage.remove).toHaveBeenCalledWith(NTFY_CONFIG.secureStorageKey);
  });

  it.each([
    [
      'unavailable',
      { accessToken: 'access-token' },
      {},
    ],
    [
      'a different account',
      { accessToken: 'account-b-access-token', uuid: 'account-b' },
      { id: 'account-b' },
    ],
  ])('preserves the stored owner when the current account is %s', async (
    _description,
    auth,
    user,
  ) => {
    dataService.auth = auth;
    dataService.user = user;
    vi.mocked(SecureStorage.get).mockResolvedValue(storedActiveInstallation());

    const result = service.revoke();
    await settle();
    httpTesting.expectNone(
      API.NOTIFICATION_INSTALLATIONS.DETAIL('server-installation'),
    );
    httpTesting.expectNone(API.NOTIFICATION_INSTALLATIONS.COLLECTION);

    await expect(result).resolves.toBe(false);
    expect(vi.mocked(SecureStorage.set).mock.calls.at(-1)?.[1]).toEqual({
      version: 2,
      current: null,
      pendingCleanup: [{
        ownerAccountId: 'account-a',
        installationId: 'client-installation',
        idempotencyKey: 'operation-key',
        serverInstallationId: 'server-installation',
      }],
    });
  });

  it('moves an explicit revoke failure to pending cleanup without credentials', async () => {
    vi.mocked(SecureStorage.get).mockResolvedValue(storedActiveInstallation());

    const result = service.revoke();
    await settle();
    const request = httpTesting.expectOne(
      API.NOTIFICATION_INSTALLATIONS.DETAIL('server-installation'),
    );
    request.flush(
      {
        status: 403,
        errorCode: 'AUTH_FORBIDDEN',
        errorMessage: 'forbidden',
        data: null,
      },
      { status: 403, statusText: 'Forbidden' },
    );

    await expect(result).resolves.toBe(false);
    expect(vi.mocked(SecureStorage.set).mock.calls.at(-1)?.[1]).toEqual({
      version: 2,
      current: null,
      pendingCleanup: [{
        ownerAccountId: 'account-a',
        installationId: 'client-installation',
        idempotencyKey: 'operation-key',
        serverInstallationId: 'server-installation',
      }],
    });
  });

  it('waits for an old-account revoke before persisting the new account', async () => {
    vi.mocked(SecureStorage.get).mockResolvedValue(storedActiveInstallation());
    const revoke = service.revoke();
    await settle();

    const accountADelete = httpTesting.expectOne(
      API.NOTIFICATION_INSTALLATIONS.DETAIL('server-installation'),
    );
    dataService.sessionEpoch += 1;
    dataService.auth = {
      accessToken: 'account-b-access-token',
      uuid: 'account-b',
    };
    dataService.user = { id: 'account-b' };
    const provisionAccountB = service.ensureInstallation();
    await settle();
    httpTesting.expectNone(API.NOTIFICATION_INSTALLATIONS.COLLECTION);

    accountADelete.flush(
      installationEnvelope(
        200,
        'client-installation',
        'server-installation',
        'revoked',
      ),
      { status: 200, statusText: 'OK' },
    );
    await settle();

    const accountBPost = httpTesting.expectOne(
      API.NOTIFICATION_INSTALLATIONS.COLLECTION,
    );
    const accountBCredentials = {
      ...credentials,
      username: 'account-b-subscriber',
      topic: 'account-b-topic',
      token: 'account-b-token',
    };
    accountBPost.flush(
      installationEnvelope(
        201,
        accountBPost.request.body.installationId,
        'account-b-server-id',
        'active',
        accountBCredentials,
      ),
      noStoreResponse(201, 'Created'),
    );

    await expect(revoke).resolves.toBe(true);
    await expect(provisionAccountB).resolves.toBe(true);
    expect(vi.mocked(SecureStorage.set).mock.calls.at(-1)?.[1]).toMatchObject({
      version: 2,
      current: {
        ownerAccountId: 'account-b',
        serverInstallationId: 'account-b-server-id',
        state: 'active',
        ntfy: accountBCredentials,
      },
      pendingCleanup: [],
    });
  });

  it('does not accept active credentials without Cache-Control no-store', async () => {
    const result = service.ensureInstallation();
    await settle();
    const request = httpTesting.expectOne(API.NOTIFICATION_INSTALLATIONS.COLLECTION);
    request.flush(
      installationEnvelope(
        201,
        request.request.body.installationId,
        'server-installation',
        'active',
        credentials,
      ),
      { status: 201, statusText: 'Created' },
    );

    await expect(result).resolves.toBe(false);
    expect(Ntfy.start).not.toHaveBeenCalled();
  });
});

function installationEnvelope(
  status: number,
  installationId: string,
  serverId: string,
  state: 'provisioning' | 'active' | 'revoke_pending' | 'revoked',
  ntfy?: typeof credentials,
) {
  return {
    status,
    data: {
      installation: {
        id: serverId,
        installationId,
        platform: 'android',
        state,
      },
      ...(ntfy ? { ntfy } : {}),
    },
  };
}

function noStoreResponse(status: number, statusText: string) {
  return {
    status,
    statusText,
    headers: { 'Cache-Control': 'no-store' },
  };
}

function storedActiveInstallation() {
  return {
    version: 1,
    ownerAccountId: 'account-a',
    installationId: 'client-installation',
    idempotencyKey: 'operation-key',
    serverInstallationId: 'server-installation',
    state: 'active',
    ntfy: credentials,
  };
}

function storedState(
  current: ReturnType<typeof storedActiveInstallation> | null,
  pendingCleanup: Array<{
    ownerAccountId: string;
    installationId: string;
    idempotencyKey: string;
    serverInstallationId?: string;
  }>,
) {
  return {
    version: 2,
    current: current ? {
      scope: captureAuthSessionScope(),
      ownerAccountId: current.ownerAccountId,
      installationId: current.installationId,
      idempotencyKey: current.idempotencyKey,
      serverInstallationId: current.serverInstallationId,
      state: current.state,
      ntfy: current.ntfy,
    } : null,
    pendingCleanup,
  };
}

function message(id: string, raw: Record<string, unknown>): NtfyMessage {
  return {
    id,
    time: 1,
    event: 'message',
    topic: 'private-topic',
    raw,
  };
}

async function settle(): Promise<void> {
  for (let index = 0; index < 64; index += 1) await Promise.resolve();
}
