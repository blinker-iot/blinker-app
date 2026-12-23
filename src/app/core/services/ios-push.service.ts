import { HttpClient, HttpContext, HttpErrorResponse, HttpResponse } from '@angular/common/http';
import { Injectable, OnDestroy } from '@angular/core';
import { KeychainAccess, SecureStorage } from '@aparajita/capacitor-secure-storage';
import { App } from '@capacitor/app';
import { Capacitor, type PluginListenerHandle } from '@capacitor/core';
import { PushNotifications } from '@capacitor/push-notifications';
import CryptoJS from 'crypto-js';
import { EMPTY, filter, firstValueFrom, from, type Observable, skip, Subject, Subscription, takeUntil, timeout } from 'rxjs';
import { environment } from '../../../environments/environment';
import { API } from '../../configs/api.config';
import { GATEWAY_NO_AUTH_REPLAY } from '../injectable/server.interceptor';
import { GatewayHttpError } from '../model/response.model';
import { AppVisibilityService } from './app-visibility.service';
import { type AuthSessionScope, getAuthSessionBinding, isAuthSessionScopeCurrent } from './auth-session-scope';
import { DataService } from './data.service';

interface Owner extends AuthSessionScope {
  account: string;
}
interface Session extends Owner { epoch: number }
interface Installation extends Owner {
  installationId: string;
  key: string;
  serverId?: string;
  retired?: boolean;
  tokenInUse?: boolean;
}
interface Hint { installation: string; message: string; tap: boolean; stillOpen?: () => boolean }
interface RecordEnvelope {
  status: number;
  data: { installation: { platform: string; state: string; id: string; installationId: string } };
}
const STORAGE_KEY = 'ios-apns-installation-v1';
const IOS_BUNDLE = 'tech.diandeng.iot';
const LEGACY_BUNDLE = 'iot.diandeng.tech';
type PushBundle = typeof IOS_BUNDLE | typeof LEGACY_BUNDLE;
const ID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const DEVICE_TOKEN = /^(?:[0-9a-f]{2}){16,256}$/i;
const IO_MS = 10_000;
const RENEW_MS = 24 * 60 * 60_000;
const RETRY_DELAY_MS = 5 * 60_000;

function uuid(value: unknown): value is string {
  return typeof value === 'string' && ID.test(value);
}

function newId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  return Array.from(bytes, (b, i) => ([4, 6, 8, 10].includes(i) ? '-' : '') + b.toString(16).padStart(2, '0')).join('');
}

function same(a: Owner, b: Owner): boolean {
  return !!a && !!b && a.authority === b.authority && a.region === b.region && a.account === b.account;
}

function bounded<T>(promise: Promise<T>): Promise<T> {
  return firstValueFrom(from(promise).pipe(timeout(IO_MS)));
}

// Replaces only the notification service module in the iOS QA build. The
// inbox, logout and tap router use the same API.
@Injectable({ providedIn: 'root' })
export class NtfyService implements OnDestroy {
  private readonly incoming = new Subject<string>();
  private readonly actions = new Subject<string>();
  private readonly sessionEnded = new Subject<void>();
  readonly messageIds$ = this.incoming.asObservable();
  // APNs has no app-owned stream. Foreground and push events already refresh the inbox.
  readonly inboxRecovered$: Observable<() => boolean> = EMPTY;
  readonly notificationActions$ = this.actions.asObservable();

  private subscriptions?: Subscription;
  private ready = Promise.resolve();
  private readonly seen = new Map<string, Hint>();
  private hints: Hint[] = [];
  private destroyed = false;
  private logoutEpoch?: number;
  private session?: Session;
  private installation?: Installation;
  private verified = false;
  private canPrompt = true;
  private tokenDigest?: string;
  private confirmedAt?: number;
  private failedPost?: { digest: string; at: number };
  private offlineRecheck?: ReturnType<typeof setTimeout>;
  private foregroundPending = false;
  private waiting?: (token?: string) => void;
  private tail = Promise.resolve();
  private busy = false;

  constructor(
    private readonly http: HttpClient,
    private readonly data: DataService,
    private readonly visibility: AppVisibilityService,
  ) {}

  async init(): Promise<void> {
    if (this.subscriptions) return this.ready;
    if (this.destroyed || Capacitor.getPlatform() !== 'ios'
      || !('iosPushQA' in environment && environment.iosPushQA)
      || !environment.deployment.messages || !environment.deployment.notifications) return;
    const scope = this.subscriptions = new Subscription();
    this.ready = this.setup(scope);
    return this.ready;
  }

  private async setup(scope: Subscription): Promise<void> {
    // Attach cleanup before applying the timeout. RxJS runs newly added
    // teardowns immediately if this attempt has already been closed.
    const listen = (pending: Promise<PluginListenerHandle>) => bounded(pending.then(handle => {
      scope.add(async () => {
        try { await handle.remove(); } catch { /* Closed callbacks stay inert even if the bridge fails. */ }
      });
    }));
    try {
      await listen(PushNotifications.addListener('pushNotificationActionPerformed', event => {
        if (!scope.closed && event.actionId === 'tap') this.receive(event.notification?.data, true);
      }));
      if (scope.closed) return;
      await listen(PushNotifications.addListener('pushNotificationReceived', event => {
        if (!scope.closed) this.receive(event.data, false);
      }));
      if (scope.closed) return;
      await listen(PushNotifications.addListener('registrationError', () => {
        if (!scope.closed) this.waiting?.();
      }));
      if (scope.closed) return;
      await listen(PushNotifications.addListener('registration', event => {
        if (!scope.closed) this.registered(event.value);
      }));
      if (scope.closed) return;
      await bounded(SecureStorage.setKeyPrefix('blinker_'));
      if (scope.closed) return;
      scope.add(this.data.authDataChanged.subscribe(() => this.sessionChanged()));
      scope.add(this.data.authTokensRenewed.subscribe(() => this.sessionChanged()));
      scope.add(this.data.authRestoreCompleted.pipe(skip(1)).subscribe(() => this.sessionChanged()));
      scope.add(this.data.userDataLoader.pipe(skip(1)).subscribe(() => this.sessionChanged()));
      scope.add(this.visibility.active.pipe(skip(1)).subscribe(active => {
        if (active) this.sessionChanged(true);
      }));
      await this.reconcile(false);
    } catch {
      if (scope.closed) return;
      scope.unsubscribe();
      this.subscriptions = undefined;
      this.forget();
    }
  }

  ngOnDestroy(): void {
    this.destroyed = true;
    this.subscriptions?.unsubscribe();
    this.subscriptions = undefined;
    this.forget();
  }

  // HTTP and Keychain mutations for an installation are ordered. No token
  // goes into storage, diagnostics, URL parameters or the error text.
  private serial<T>(work: () => Promise<T>): Promise<T> {
    const job = this.tail.then(work);
    this.tail = job.then(() => undefined, () => undefined);
    return job;
  }

  private identity(): Session | undefined {
    const auth = this.data.auth;
    if (!auth?.accessToken || !this.data.authRestoreCompleted.value || !this.data.isAuthCommitted
      || this.destroyed || this.logoutEpoch === this.data.sessionEpoch) return;
    const binding = getAuthSessionBinding(auth);
    if (!binding?.isCurrent() || !isAuthSessionScopeCurrent(binding.scope)
      || !binding.scope.authority.startsWith('https://') || !auth.uuid) return;
    return { ...binding.scope, account: auth.uuid, epoch: this.data.sessionEpoch };
  }

  private current(session: Session): boolean {
    const live = this.identity();
    return this.session === session && same(live, session) && live.epoch === session.epoch;
  }

  private forget(): void {
    this.cancelOfflineRecheck();
    this.foregroundPending = false;
    this.sessionEnded.next();
    this.waiting?.();
    this.session = undefined;
    this.installation = undefined;
    this.tokenDigest = undefined;
    this.confirmedAt = this.failedPost = undefined;
    this.verified = false;
    this.seen.clear();
    this.hints = [];
  }

  private sessionChanged(resume = false): void {
    if (!this.subscriptions || this.destroyed) return;
    const active = this.session;
    if (active && (active.epoch !== this.data.sessionEpoch || this.data.isAuthCommitted && !this.current(active))) {
      const owned = this.installation;
      this.forget();
      // The previous bearer is no longer ours. Do not DELETE with another
      // identity. Normal logout revokes before the account is retired.
      if (owned) void this.serial(() => this.stopLocal(owned));
    }
    void this.reconcile(resume);
  }

  private deferForeground(session?: Session): void {
    if (session && this.session === session && session.epoch === this.data.sessionEpoch && !this.data.isAuthCommitted) {
      this.foregroundPending = true;
    }
  }

  private async reconcile(resume: boolean): Promise<void> {
    if (!this.visibility.active.value || !this.data.userDataLoader.value) return;
    const live = this.identity();
    if (!live) {
      // A foreground event may arrive while this same session is saving a
      // renewal. Recheck native permission once the account is committed.
      if (resume) this.deferForeground(this.session);
      return;
    }
    if (this.session && this.current(this.session) && !resume && !this.foregroundPending) {
      this.flush();
      return;
    }
    if (this.session && this.busy) return;
    this.foregroundPending = false;
    const session = this.session ??= live;
    await this.serial(async () => {
      const valid = () => {
        if (!this.visibility.active.value || !this.data.userDataLoader.value) return false;
        // The save can also start after a native check was dispatched.
        // Discard its late result and repeat admission, never a sent POST.
        if (!this.current(session)) {
          this.deferForeground(session);
          return false;
        }
        this.foregroundPending = false;
        return true;
      };
      if (!valid()) return;
      this.busy = true;
      try {
        if (!this.installation) {
          const saved = await bounded(SecureStorage.get(STORAGE_KEY, false, false));
          if (!valid()) return;
          if (saved !== null) {
            const row = saved as unknown as Installation;
            if (!same(row, session) || !uuid(row.installationId) || !uuid(row.key)
              || (row.serverId !== undefined && !uuid(row.serverId))) {
              this.hints = [];
              if (!await this.stopLocal() || !valid()) return;
            } else this.installation = row;
          }
        }
        if (this.installation?.tokenInUse || this.installation?.retired) {
          this.hints = [];
          return;
        }
        const bundleId = await this.pushBundle();
        if (!valid()) return;
        let permission = await bounded(PushNotifications.checkPermissions());
        if (!valid()) return;
        const prompt = this.canPrompt && permission.receive === 'prompt';
        this.canPrompt = false;
        if (prompt) {
          permission = await bounded(PushNotifications.requestPermissions());
          // A system permission dialog may temporarily make the scene inactive.
          if (!this.visibility.active.value) {
            await firstValueFrom(this.visibility.active.pipe(filter(Boolean), timeout(IO_MS)));
          }
          if (!valid()) return;
        }
        if (permission.receive !== 'granted') {
          this.cancelOfflineRecheck();
          this.verified = false;
          this.hints = [];
          return;
        }
        if (!this.installation) {
          const { account, authority, region } = session;
          const fresh = { account, authority, region, installationId: newId(), key: newId() };
          await this.save(fresh);
          if (!valid()) return;
          this.installation = fresh;
        }
        const record = this.installation;
        // Only the registration event carries the APNs token.
        const token = await this.requestToken();
        if (!valid() || record !== this.installation) return;
        if (token) await this.bind(session, record, token, bundleId);
        else this.verified = false;
      } catch {
        if (this.current(session)) this.verified = false;
      } finally {
        this.busy = false;
      }
    });
  }

  private async save(record: Installation): Promise<void> {
    const { account, authority, region, key, installationId, serverId, retired, tokenInUse } = record;
    await bounded(SecureStorage.set(STORAGE_KEY,
      { account, authority, region, key, installationId, ...(serverId ? { serverId } : {}),
        ...(retired ? { retired: true } : {}), ...(tokenInUse ? { tokenInUse: true } : {}) },
      false, false, KeychainAccess.whenUnlockedThisDeviceOnly));
  }

  private cancelOfflineRecheck(): void {
    clearTimeout(this.offlineRecheck);
    this.offlineRecheck = undefined;
  }

  // A return during backoff may be the only foreground signal for a queued
  // notification. Re-run native admission once, without retaining the token.
  private recheckAfterOffline(session: Session, record: Installation): void {
    this.offlineRecheck = setTimeout(() => {
      this.offlineRecheck = undefined;
      if (this.session === session && this.installation === record && !record.retired && !record.tokenInUse) {
        void this.reconcile(true);
      }
    }, RETRY_DELAY_MS);
  }

  // The same web bundle can run in either native app. Never infer the APNs
  // topic from the web build, and don't hold up logout if the bridge stalls.
  private async pushBundle(): Promise<PushBundle> {
    const { id } = await firstValueFrom(from(App.getInfo()).pipe(timeout(IO_MS), takeUntil(this.sessionEnded)));
    if (id !== IOS_BUNDLE && id !== LEGACY_BUNDLE) throw new Error('Unsupported iOS bundle');
    return id;
  }

  private requestToken(): Promise<string | undefined> {
    return new Promise(resolve => {
      const finish = (value?: string) => {
        if (this.waiting !== finish) return;
        clearTimeout(timer);
        this.waiting = undefined;
        resolve(value);
      };
      const timer = setTimeout(finish, IO_MS);
      this.waiting = finish;
      void PushNotifications.register().catch(() => finish());
    });
  }

  private registered(value: unknown): void {
    const token = typeof value === 'string' && DEVICE_TOKEN.test(value) ? value.toLowerCase() : undefined;
    if (this.waiting) {
      this.waiting(token);
      return;
    }
    // Out-of-band renewals must not create new installations or recover a
    // revoked one. Reuse the installation and its original idempotency key.
    const session = this.session, record = this.installation;
    if (!session || !token || !record || record.retired || record.tokenInUse || (!record.serverId && !this.busy)
      || !this.current(session) || !this.visibility.active.value) return;
    void this.serial(async () => {
      if (!this.current(session) || this.installation !== record || record.retired || record.tokenInUse
        || !record.serverId || !this.visibility.active.value) return;
      try {
        const bundleId = await this.pushBundle();
        if (!this.current(session) || this.installation !== record || !this.visibility.active.value) return;
        const permission = await bounded(PushNotifications.checkPermissions());
        if (!this.current(session)) return;
        if (permission.receive === 'granted') await this.bind(session, record, token, bundleId);
        else {
          this.cancelOfflineRecheck();
          this.verified = false;
        }
      } catch { if (this.current(session)) this.verified = false; }
    });
  }

  private validate(response: HttpResponse<RecordEnvelope>, record: Installation, state: 'active' | 'revoked'): string {
    const row = response.body?.data?.installation;
    if (response.status !== 200 || response.body?.status !== 200
      || !response.headers.get('Cache-Control')?.split(',').some(v => v.trim().toLowerCase() === 'no-store')
      || !row || row.state !== state || row.platform !== 'ios' || !uuid(row.id)
      || row.installationId !== record.installationId || record.serverId && record.serverId !== row.id) {
      throw new Error('Invalid installation receipt');
    }
    return row.id;
  }

  private async bind(session: Session, record: Installation, token: string, bundleId: PushBundle): Promise<void> {
    const valid = () => this.current(session) && this.installation === record && !record.retired;
    // Capacitor origins may not expose SubtleCrypto. The fingerprint lives
    // only for this JS session and is never used as an access credential.
    const digest = CryptoJS.SHA256(token).toString();
    if (!valid() || !this.visibility.active.value || !this.data.userDataLoader.value) return;
    // Reconfirm a long-lived foreground session well before server expiry.
    // A token change bypasses transient backoff.
    const now = Date.now();
    if (this.failedPost?.digest === digest && now >= this.failedPost.at
      && now - this.failedPost.at < RETRY_DELAY_MS) return;
    if (digest !== this.tokenDigest || !this.verified || this.confirmedAt === undefined
      || now < this.confirmedAt || now - this.confirmedAt >= RENEW_MS) {
      this.cancelOfflineRecheck();
      try {
        const response = await firstValueFrom(this.http.post<RecordEnvelope>(
          API.NOTIFICATION_INSTALLATIONS.COLLECTION,
          { installationId: record.installationId, platform: 'ios', deviceToken: token,
            ...(bundleId === IOS_BUNDLE ? { bundleId } : {}) },
          { observe: 'response', headers: { 'Idempotency-Key': record.key },
            context: new HttpContext().set(GATEWAY_NO_AUTH_REPLAY, true) },
        ).pipe(timeout(IO_MS)));
        // Preserve the ID for a serialized logout racing this response.
        record.serverId = this.validate(response, record, 'active');
        if (!valid()) return;
        await this.save(record);
        if (!valid()) return;
        this.tokenDigest = digest;
        this.confirmedAt = Date.now();
        this.failedPost = undefined;
      } catch (error) {
        if (!valid()) return;
        this.verified = false;
        const status = error instanceof GatewayHttpError ? error.httpStatus
          : error instanceof HttpErrorResponse ? error.status : 0;
        if (status === 409) {
          const code = error instanceof GatewayHttpError ? error.code
            : error instanceof HttpErrorResponse ? error.error?.errorCode ?? error.error?.code : undefined;
          // A different live owner must revoke its own installation. Never
          // adopt an ID from an error or reissue our key to compete with it.
          if (code === 'NOTIFICATION_APNS_TOKEN_IN_USE') record.tokenInUse = true;
          else record.retired = true;
          this.hints = [];
          await this.save(record);
          return;
        }
        // A malformed receipt or storage failure is not a network outage.
        // Server rejections still require a subsequent foreground event.
        const firstFailure = this.failedPost?.digest !== digest;
        this.failedPost = { digest, at: Date.now() };
        if (firstFailure && status === 0 && (error instanceof GatewayHttpError || error instanceof HttpErrorResponse)) {
          this.recheckAfterOffline(session, record);
        }
        return;
      }
    }
    this.verified = true;
    this.flush();
  }

  private receive(data: unknown, tap: boolean): void {
    if (!this.subscriptions || this.destroyed || this.logoutEpoch === this.data.sessionEpoch || this.installation?.tokenInUse
      || this.installation?.retired || !data || typeof data !== 'object') return;
    const { installation_id: installation, sequence_id: message } = data as Record<string, unknown>;
    if (!uuid(installation) || !uuid(message)) return;
    if (this.data.authRestoreCompleted.value && !this.data.auth?.accessToken) return;
    const hint = { installation, message, tap };
    // The retained launch action can precede account restore. Keep only
    // bounded opaque IDs, never an alert, URL, credentials or native payload.
    if (this.hints.length >= 32) {
      // Passive refresh hints can be recovered from the inbox. They must
      // not evict a user's explicit action while the app is resuming.
      const passive = this.hints.findIndex(item => !item.tap);
      if (passive < 0 && !tap) return;
      this.hints.splice(Math.max(0, passive), 1);
    }
    this.hints.push(hint);
    this.flush();
  }

  private flush(): void {
    const session = this.session;
    if (!session || !this.current(session) || !this.verified || !this.visibility.active.value
      || !this.data.userDataLoader.value) return;
    for (const hint of this.hints.splice(0)) {
      if (!this.current(session) || !this.verified || !this.visibility.active.value) break;
      if (hint.installation !== this.installation?.serverId || this.installation.retired) continue;
      const key = (hint.tap ? 'tap.' : 'inbox.') + hint.installation + '.' + hint.message;
      const prior = this.seen.get(key);
      // A bridge replay while routing, or a second callback for the open
      // detail, is a duplicate. An explicit tap after leaving it is not.
      if (prior && (!prior.stillOpen || prior.stillOpen())) continue;
      if (prior) this.seen.delete(key);
      this.seen.set(key, hint);
      if (this.seen.size > 128) {
        // Keep the bounded history, preferring to evict an inbox entry or
        // a completed tap whose detail is no longer open.
        let oldest = this.seen.keys().next().value!;
        for (const [id, item] of this.seen) {
          if (!item.tap || item.stillOpen?.() === false) { oldest = id; break; }
        }
        this.seen.delete(oldest);
      }
      (hint.tap ? this.actions : this.incoming).next(hint.message);
    }
  }

  /** A cancelled navigation must not swallow the user's next explicit tap. */
  trackNotificationNavigation(messageId: string, opened: Promise<boolean>, stillOpen?: () => boolean): void {
    const key = 'tap.' + this.installation?.serverId + '.' + messageId;
    const attempt = this.seen.get(key);
    if (!attempt) return;
    const release = () => {
      // A prior navigation can finish after logout, a new tap or eviction.
      // Never clear a newer attempt or route an old action into a new session.
      if (this.seen.get(key) === attempt) this.seen.delete(key);
    };
    void opened.then(success => {
      if (!success) release();
      else if (this.seen.get(key) === attempt) attempt.stillOpen = stillOpen;
    }, release);
  }

  private async stopLocal(record?: Installation): Promise<boolean> {
    const remove = async () => {
      try {
        if (await bounded(SecureStorage.remove(STORAGE_KEY, false))
          || await bounded(SecureStorage.get(STORAGE_KEY, false, false)) === null) return;
      } catch { /* Prevent automatic resumption if removal alone failed. */ }
      if (!record) throw new Error('Local cleanup not confirmed');
      await this.save({ ...record, retired: true });
    };
    const results = await Promise.allSettled([bounded(PushNotifications.unregister()), remove()]);
    return results.every(result => result.status === 'fulfilled');
  }

  async revokeForLogout(): Promise<boolean> {
    if (!this.subscriptions || this.logoutEpoch === this.data.sessionEpoch) return true;
    const committed = this.identity();
    // A pending renewal has no committed bearer. Retire its callbacks and
    // local installation now, without sending a DELETE under that identity.
    const session = committed ?? this.session;
    let record = this.installation;
    this.logoutEpoch = this.data.sessionEpoch;
    this.forget();
    if (!session || session.epoch !== this.logoutEpoch || this.data.auth?.uuid !== session.account) return !record;
    const cleanup = this.serial(async () => {
      // Logout may precede userDataLoader and the first foreground status read.
      if (!record) {
        try {
          const stored = await bounded(SecureStorage.get(STORAGE_KEY, false, false)) as unknown as Installation;
          if (same(stored, session) && uuid(stored.serverId)
            && uuid(stored.installationId) && uuid(stored.key)) record = stored;
        } catch {
          await this.stopLocal();
          return false;
        }
      }
      const local = this.stopLocal(record);
      try {
        if (!record?.serverId || record.retired) return await local;
        if (!committed || !this.data.isAuthCommitted
          || this.data.sessionEpoch !== session.epoch || this.data.auth?.uuid !== session.account
          || !same(record, session) || !isAuthSessionScopeCurrent(session)) return false;
        const response = await firstValueFrom(this.http.delete<RecordEnvelope>(
          API.NOTIFICATION_INSTALLATIONS.DETAIL(record.serverId),
          { observe: 'response', context: new HttpContext().set(GATEWAY_NO_AUTH_REPLAY, true) },
        ).pipe(timeout(1_800)));
        this.validate(response, record, 'revoked');
        return await local;
      } catch {
        return false;
      } finally { await local; }
    });
    let timer: ReturnType<typeof setTimeout>;
    try {
      return await Promise.race([cleanup, new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), 2000); })]);
    } finally { clearTimeout(timer); }
  }
}
