import { HttpClient, HttpContext } from '@angular/common/http';
import { Injectable, signal } from '@angular/core';
import { Browser } from '@capacitor/browser';
import { SecureStorage } from '@aparajita/capacitor-secure-storage';
import { Capacitor } from '@capacitor/core';
import { NavController } from '@ionic/angular/standalone';
import { firstValueFrom, fromEvent, takeUntil, timeout } from 'rxjs';
import { solveChallenge } from 'altcha-lib/v1';
import { Wechat } from 'capacitor-wechat';
import { API } from 'src/app/configs/api.config';
import { GATEWAY_NO_AUTH_REPLAY } from '../injectable/server.interceptor';
import { getServiceRegion, ServiceRegion, setServiceRegion } from 'src/app/configs/service-region.config';

import {
  AilyResponse,
  AltchaChallenge,
  AuthTokenPair,
  AuthTokenResponseData,
  BlinkerResponse,
  CurrentUser,
  GatewayHttpError,
} from '../model/response.model';
import { sha256 } from '../functions/func';
import { AuthData } from '../model/data.model';
import { DataService } from './data.service';
import { NtfyService } from './ntfy.service';
import { checkWechatInstallation } from './wechat-installation';
import { AuthSessionScope, bindAuthSessionScope, captureAuthSessionScope, getAuthSessionBinding, isAuthSessionScopeCurrent } from './auth-session-scope';

export interface EmailCodeGuard {
  readonly signal: AbortSignal;
  readonly canSend: () => boolean;
  readonly onSending: () => void;
  /** Optional validity supplied by the code endpoint, independent of resend limits. */
  readonly onCodeLifetime?: (seconds: number) => void;
  /** A rejected delivery may still have a retry deadline. It never counts as a sent email. */
  readonly onCodeRateLimited?: (seconds: number, installationLimit: boolean) => void;
}

export interface LoginGuard {
  readonly isCurrent: () => boolean;
  readonly onPersistenceError: () => void;
}

interface LoginAttempt {
  readonly guard?: LoginGuard;
  readonly sequence: number;
  readonly epoch: number;
  readonly scope: AuthSessionScope;
}

interface PhoneTicket {
  status: 'needs_email_bind';
  login_id: string;
  expires_in: number;
}

export interface PendingPhoneLogin {
  attempt: LoginAttempt;
  loginId: string;
  deviceId: string;
  expiresAt: number;
}

type CodeSendResult = boolean | { retryAfterSeconds: number };

export const GITHUB_CALLBACK_URL = 'tech.diandeng.iot://auth/github';
const GITHUB_PENDING_KEY = 'github-login';

interface GithubStartData {
  authorization_url: string;
  state: string;
  provider: string;
}

interface WechatTicket {
  status: 'needs_wechat_bind';
  pending_ticket: string;
  expires_in?: number;
}

export type GithubLoginResult = 'success' | 'cancelled' | 'failed' | 'needs_wechat_bind' | 'ignored';
export type WechatCompletionResult = 'success' | 'expired' | 'conflict' | 'failed';
export type WechatBindingResult = WechatCompletionResult | 'cancelled' | 'not_installed' | 'unsupported';

interface WechatStartData {
  login_id: string;
  app_id: string;
  state: string;
  scope: string;
  expires_in: number;
}

interface WechatBindData {
  bound: boolean;
}

interface PendingWechatBind {
  loginId: string;
  expiresAt: number;
  scope: AuthSessionScope;
  epoch: number;
}

@Injectable({ providedIn: 'root' })
export class AuthService {
  private emailCodeRequest?: {
    email: string;
    guard?: EmailCodeGuard;
    result: Promise<boolean>;
  };
  private pendingWechatBind: PendingWechatBind | null = null;
  private loginSequence = 0;
  private githubStarting = false;
  private githubCallbackRunning = false;
  private githubAttempt: LoginAttempt | null = null;
  private wechatBindingRunning = false;
  private readonly wechatTicket = signal<{ ticket: string; attempt: LoginAttempt; expiresAt?: number } | null>(null);

  get githubLoginSupported(): boolean {
    return Capacitor.isNativePlatform();
  }

  get emailNeedsWechatBinding(): boolean {
    return this.wechatTicket() !== null;
  }

  cancelEmailWechatBinding(): void {
    if (this.pendingWechatBind || this.wechatTicket()) this.loginSequence++;
    this.wechatTicket.set(null);
    this.pendingWechatBind = null;
  }

  get accessToken(): string | null {
    return this.dataService.auth?.accessToken || null;
  }

  get uuid(): string | undefined {
    return this.dataService.auth?.uuid;
  }

  get token(): string | undefined {
    return this.dataService.auth?.token;
  }

  get wechatNeedsBinding(): boolean {
    // Keep the choice visible until the next action can explain the expiry.
    return this.pendingWechatBind !== null;
  }

  captureWechatBindingCheck(): () => boolean {
    // A replacement authorization must never validate an earlier code request.
    const pending = this.pendingWechatBind;
    return () => !!pending && this.pendingWechatBind === pending && this.getPendingWechatBind() === pending;
  }

  constructor(
    private http: HttpClient,
    private dataService: DataService,
    private navCtrl: NavController,
    private ntfyService: NtfyService,
  ) {}

  init(): void {
    this.dataService.authCheck.subscribe((state) => {
      if (state) void this.checkAuthState();
    });
  }

  isLogin(): boolean {
    return !!(
      this.dataService.auth?.accessToken &&
      this.dataService.auth?.refreshToken
    );
  }

  async checkAuthState(): Promise<boolean> {
    if (!this.isLogin()) return false;
    try {
      const response = await firstValueFrom(
        this.http.get<AilyResponse<CurrentUser>>(API.AUTH.ME),
      );
      return !!response?.data?.id;
    } catch {
      return false;
    }
  }

  async login(username: string, password: string): Promise<boolean> {
    const attempt = this.beginLogin();
    try {
      const response = await firstValueFrom(
        this.http.get<BlinkerResponse>(API.AUTH.LOGIN, {
          params: {
            username,
            password: sha256(password),
          },
        }),
      );
      return await this.storeLegacyAuth(response, attempt);
    } catch (error) {
      return this.handleError(error);
    }
  }

  async register(
    phone: string,
    smscode: string,
    password: string,
  ): Promise<boolean> {
    const attempt = this.beginLogin();
    try {
      const response = await firstValueFrom(
        this.http.get<BlinkerResponse>(API.AUTH.REGISTER, {
          params: {
            phone,
            smsCode: smscode,
            password: sha256(password),
          },
        }),
      );
      return await this.storeLegacyAuth(response, attempt);
    } catch (error) {
      return this.handleError(error);
    }
  }

  async retrieve(
    phone: string,
    smscode: string,
    password: string,
  ): Promise<boolean> {
    try {
      const response = await firstValueFrom(
        this.http.get<BlinkerResponse>(API.AUTH.RETRIEVE, {
          params: {
            phone,
            smsCode: smscode,
            password: sha256(password),
          },
        }),
      );
      return response.message === 1000;
    } catch (error) {
      return this.handleError(error);
    }
  }

  async getSmscode(phone: string, action: string): Promise<boolean> {
    try {
      const response = await firstValueFrom(
        this.http.get<BlinkerResponse>(API.AUTH.SMSCODE, {
          params: { phone, sendType: action },
        }),
      );
      return response.message === 1000;
    } catch (error) {
      return this.handleError(error);
    }
  }

  sendPhoneCode(phone: string, guard?: EmailCodeGuard): Promise<CodeSendResult> {
    return this.sendCodeOnce({ phone }, guard);
  }

  async loginWithPhoneCode(phone: string, code: string, guard?: LoginGuard): Promise<boolean | 'review_required' | PendingPhoneLogin> {
    if (getServiceRegion() !== 'China' || this.wechatBindingRunning
      || this.emailNeedsWechatBinding || this.wechatNeedsBinding || (guard && !guard.isCurrent())) return false;
    const attempt = this.beginLogin(guard);
    try {
      const deviceId = this.dataService.getInstallationId();
      const response = await firstValueFrom(
        this.http.post<AilyResponse<AuthTokenResponseData | PhoneTicket>>(API.AUTH.PHONE_LOGIN, {
          phone, code, device_id: deviceId,
        }),
      );
      const data = response?.data;
      if (response?.status !== 200 || !data || !this.isLoginAttemptCurrent(attempt)) return false;
      if ('status' in data) {
        if (data.status !== 'needs_email_bind' || !data.login_id?.trim()
          || !Number.isSafeInteger(data.expires_in) || data.expires_in <= 0
          || 'access_token' in data || 'refresh_token' in data) return false;
        // The next screen owns the ticket. Its submit uses a fresh UI guard on this same login.
        return { attempt: { ...attempt, guard: undefined }, loginId: data.login_id, deviceId,
          expiresAt: Date.now() + data.expires_in * 1000 };
      }
      const tokens = this.toTokenPair(data);
      return !!tokens && await this.storeLoginAuth(tokens, attempt);
    } catch (error) {
      if (this.isLoginAttemptCurrent(attempt) && error instanceof GatewayHttpError
        && error.httpStatus === 409 && error.code === 'AUTH_PHONE_ACCOUNT_REVIEW_REQUIRED') {
        return 'review_required';
      }
      return false;
    }
  }

  isPhoneLoginCurrent(pending: PendingPhoneLogin): boolean {
    return this.isLoginAttemptCurrent(pending.attempt) && Date.now() < pending.expiresAt
      && pending.deviceId === this.dataService.getInstallationId();
  }

  async completePhoneLogin(pending: PendingPhoneLogin, choice: { email: string; code: string } | { skip_email: true },
    guard: LoginGuard): Promise<'success' | 'expired' | 'review_required' | 'conflict' | 'invalid_code' | 'failed'> {
    if (!guard.isCurrent() || !this.isPhoneLoginCurrent(pending)) return 'expired';
    const attempt = { ...pending.attempt, guard };
    try {
      const response = await firstValueFrom(
        this.http.post<AilyResponse<AuthTokenResponseData>>(API.AUTH.PHONE_COMPLETE, {
          login_id: pending.loginId, device_id: pending.deviceId, ...choice,
        }),
      );
      const tokens = response?.status === 200 && response.data && !('status' in response.data)
        ? this.toTokenPair(response.data) : null;
      return tokens && await this.storeLoginAuth(tokens, attempt) ? 'success' : 'failed';
    } catch (error) {
      if (this.isLoginAttemptCurrent(attempt) && error instanceof GatewayHttpError) {
        if (error.code === 'AUTH_PHONE_LOGIN_SESSION_NOT_FOUND') return 'expired';
        if (error.code === 'AUTH_PHONE_ACCOUNT_REVIEW_REQUIRED') return 'review_required';
        if (error.code === 'AUTH_PHONE_ALREADY_BOUND') return 'conflict';
        if (error.code === 'AUTH_VERIFICATION_FAILED') return 'invalid_code';
      }
      return 'failed';
    }
  }

  sendEmailCode(email: string, guard?: EmailCodeGuard): Promise<boolean> {
    const pending = this.emailCodeRequest;
    if (pending && !pending.guard?.signal.aborted) {
      // A different page or address must not inherit the original receipt.
      return pending.email === email && pending.guard === guard ? pending.result : Promise.resolve(false);
    }
    const result = this.sendCodeOnce({ email }, guard).then(sent => sent === true).finally(() => {
      if (this.emailCodeRequest?.result === result) this.emailCodeRequest = undefined;
    });
    this.emailCodeRequest = { email, guard, result };
    return result;
  }

  async loginWithEmailCode(email: string, code: string, guard?: LoginGuard): Promise<boolean> {
    if (this.wechatBindingRunning) return false;
    this.wechatTicket.set(null);
    const verified = this.getPendingWechatBind();
    const attempt = this.beginLogin(guard);
    try {
      const response = await firstValueFrom(
        this.http.post<AilyResponse<AuthTokenResponseData | WechatTicket>>(
          API.AUTH.EMAIL_LOGIN,
          {
            email,
            code,
            device_id: this.dataService.getInstallationId(),
          },
        ),
      );
      if (!this.isLoginAttemptCurrent(attempt)) return false;
      const data = response?.data;
      if (!data) return false;
      if ('status' in data) {
        this.stageWechatTicket(data, attempt);
        return false;
      }
      const tokens = this.toTokenPair(data);
      if (!tokens) return false;
      if (!await this.storeLoginAuth(tokens, attempt)) return false;
      if (verified && this.pendingWechatBind === verified && this.isLoginCommitCurrent(attempt)) {
        this.pendingWechatBind = null;
        if (verified.expiresAt > Date.now()) await this.bindPendingWechatIfPossible(verified);
      }
      return this.isLoginCommitCurrent(attempt);
    } catch {
      return false;
    }
  }

  async refreshSession(): Promise<AuthTokenPair | null> {
    const current = this.dataService.auth;
    const epoch = this.dataService.sessionEpoch;
    if (!current?.refreshToken) return null;
    const scope = getAuthSessionBinding(current)?.scope;
    if (!scope || !isAuthSessionScopeCurrent(scope)) return null;
    try {
      const response = await firstValueFrom(
        this.http.post<AilyResponse<AuthTokenResponseData>>(
          API.AUTH.REFRESH,
          { refresh_token: current.refreshToken },
        ),
      );
      const tokens = this.toTokenPair(response?.data);
      if (!tokens) return null;
      if (this.dataService.sessionEpoch !== epoch || !isAuthSessionScopeCurrent(scope)) return null;
      const replaced = await this.dataService.replaceAuthData(current, tokens);
      return replaced ? tokens : null;
    } catch {
      return null;
    }
  }

  private async authorizeWechat(attempt: LoginAttempt, deviceId: string, platform: string) {
    const installation = await checkWechatInstallation(attempt.guard);
    if (!this.isLoginAttemptCurrent(attempt)) return 'failed';
    if (installation === 'not_installed') return 'not_installed';
    if (installation !== 'installed') return 'failed';
    const response = await firstValueFrom(
      this.http.post<AilyResponse<WechatStartData>>(API.AUTH.WECHAT_MOBILE_START, {
        device_id: deviceId, platform,
      }),
    );
    const start = response?.data;
    if (!this.isValidWechatStart(start) || !this.isLoginAttemptCurrent(attempt)) return 'failed';
    const expiresAt = Date.now() + start.expires_in * 1000;
    const result = await Wechat.login({ scope: start.scope, state: start.state });
    if (!result?.code || result.state !== start.state || Date.now() >= expiresAt
      || !this.isLoginAttemptCurrent(attempt)) return 'failed';
    return {
      authorization: { login_id: start.login_id, code: result.code, state: result.state },
      expiresAt,
    };
  }

  async loginWithWechat(guard?: LoginGuard): Promise<boolean> {
    if (this.emailNeedsWechatBinding || this.wechatBindingRunning) return false;
    const attempt = this.beginLogin(guard);
    this.pendingWechatBind = null;
    const platform = Capacitor.getPlatform();
    if (!Capacitor.isNativePlatform() || (platform !== 'android' && platform !== 'ios')) {
      return this.loginWithLegacyWechat(attempt);
    }
    try {
      const deviceId = this.dataService.getInstallationId();
      const verified = await this.authorizeWechat(attempt, deviceId, platform);
      if (typeof verified === 'string' || !this.isLoginAttemptCurrent(attempt)) return false;
      try {
        const response = await firstValueFrom(
          this.http.post<AilyResponse<AuthTokenResponseData>>(API.AUTH.WECHAT_MOBILE_LOGIN, {
            ...verified.authorization, device_id: deviceId,
          }),
        );
        const tokens = this.toTokenPair(response?.data);
        return !!tokens && await this.storeLoginAuth(tokens, attempt);
      } catch (error) {
        if (this.isLoginAttemptCurrent(attempt) && error instanceof GatewayHttpError &&
          (error.code === 'AUTH_WECHAT_NOT_BOUND' || error.code === 'AUTH_WECHAT_EMAIL_REQUIRED')) {
          this.pendingWechatBind = {
            loginId: verified.authorization.login_id, expiresAt: verified.expiresAt,
            scope: attempt.scope, epoch: attempt.epoch,
          };
        }
        return false;
      }
    } catch {
      return false;
    }
  }

  async completeWechatLogin(email?: string, code?: string, guard?: LoginGuard): Promise<WechatCompletionResult> {
    if (this.wechatBindingRunning || this.emailNeedsWechatBinding) return 'failed';
    const pending = this.getPendingWechatBind();
    if (!pending) return 'expired';
    const attempt = this.beginLogin(guard);
    this.wechatBindingRunning = true;
    try {
      const response = await firstValueFrom(
        this.http.post<AilyResponse<AuthTokenResponseData>>(API.AUTH.WECHAT_MOBILE_COMPLETE, {
          login_id: pending.loginId,
          device_id: this.dataService.getInstallationId(),
          ...(email === undefined ? { skip_email: true } : { email, code }),
        }),
      );
      const tokens = this.toTokenPair(response?.data);
      if (!tokens || !await this.storeLoginAuth(tokens, attempt)) return 'failed';
      this.pendingWechatBind = null;
      return 'success';
    } catch (error) {
      if (this.isLoginAttemptCurrent(attempt) && error instanceof GatewayHttpError) {
        if (error.code === 'AUTH_WECHAT_LOGIN_SESSION_NOT_FOUND') {
          this.pendingWechatBind = null;
          return 'expired';
        }
        if (error.code === 'AUTH_WECHAT_ALREADY_BOUND' || error.code === 'AUTH_WECHAT_USER_ALREADY_BOUND' ||
            error.code === 'AUTH_EMAIL_ALREADY_USED') return 'conflict';
      }
      return 'failed';
    } finally {
      this.wechatBindingRunning = false;
    }
  }

  // OAuth can return a ticket without a local expiry. The server still validates it on bind.
  private stageWechatTicket(data: WechatTicket, attempt: LoginAttempt): boolean {
    if (data.status !== 'needs_wechat_bind' || !data.pending_ticket?.trim() ||
        'access_token' in data || 'refresh_token' in data ||
        (data.expires_in !== undefined && (!Number.isSafeInteger(data.expires_in) || data.expires_in <= 0))) {
      return false;
    }
    this.wechatTicket.set({
      ticket: data.pending_ticket, attempt,
      expiresAt: data.expires_in === undefined ? undefined : Date.now() + data.expires_in * 1000,
    });
    return true;
  }

  async bindWechatForLogin(guard?: LoginGuard): Promise<WechatBindingResult> {
    if (this.wechatBindingRunning) return 'failed';
    const pending = this.wechatTicket();
    // Binding is a new UI request. Preserve the ticket's original login,
    // account and region fences, but retire the completed form's guard.
    const attempt = pending && { ...pending.attempt, guard };
    if (!pending || !attempt || !this.isLoginAttemptCurrent(attempt) ||
      (pending.expiresAt !== undefined && Date.now() >= pending.expiresAt)) {
      this.cancelEmailWechatBinding();
      return 'expired';
    }
    const platform = Capacitor.getPlatform();
    if (!Capacitor.isNativePlatform() || (platform !== 'android' && platform !== 'ios')) return 'unsupported';
    this.wechatBindingRunning = true;
    try {
      const deviceId = this.dataService.getInstallationId();
      const verified = this.getPendingWechatBind();
      let authorization: { login_id: string; code?: string; state?: string };
      if (verified) {
        authorization = { login_id: verified.loginId };
      } else {
        const fresh = await this.authorizeWechat(attempt, deviceId, platform);
        if (typeof fresh === 'string') return fresh;
        authorization = fresh.authorization;
      }
      if (!this.isLoginAttemptCurrent(attempt)) return 'failed';
      if (pending.expiresAt !== undefined && Date.now() >= pending.expiresAt) {
        this.cancelEmailWechatBinding();
        return 'expired';
      }
      const response = await firstValueFrom(
        this.http.post<AilyResponse<AuthTokenResponseData>>(API.AUTH.WECHAT_MOBILE_BIND, {
          ...authorization, pending_ticket: pending.ticket, device_id: deviceId,
        }),
      );
      const tokens = this.toTokenPair(response?.data);
      if (!tokens || !await this.storeLoginAuth(tokens, attempt)) return 'failed';
      this.wechatTicket.set(null);
      this.pendingWechatBind = null;
      return 'success';
    } catch (error) {
      if (!this.isLoginAttemptCurrent(attempt)) return 'failed';
      const code = error && typeof error === 'object' && 'code' in error ? error.code : '';
      if (code === 'AUTH_WECHAT_PENDING_LOGIN_EXPIRED') {
        this.cancelEmailWechatBinding();
        return 'expired';
      }
      if (code === 'WECHAT_USER_CANCELLED' || code === 'WECHAT_AUTH_DENIED') return 'cancelled';
      if (code === 'WECHAT_NOT_INSTALLED') return 'not_installed';
      this.pendingWechatBind = null;
      if (code === 'AUTH_WECHAT_ALREADY_BOUND' || code === 'AUTH_WECHAT_USER_ALREADY_BOUND') return 'conflict';
      return 'failed';
    } finally {
      this.wechatBindingRunning = false;
    }
  }

  async logout(nextRegion?: ServiceRegion): Promise<void> {
    this.loginSequence += 1;
    this.wechatTicket.set(null);
    this.pendingWechatBind = null;
    const expectedEpoch = this.dataService.sessionEpoch;
    try {
      await this.ntfyService.revokeForLogout();
    } catch {
      // Server logout and local cleanup must still complete if revocation is unavailable.
    }
    if (this.dataService.sessionEpoch !== expectedEpoch) return;
    try {
      if (this.dataService.auth?.accessToken) {
        // An already rejected bearer is a completed local logout. Refreshing
        // here could instead expire the session and skip the region change.
        await firstValueFrom(this.http.post(API.AUTH.LOGOUT, {}, {
          context: new HttpContext().set(GATEWAY_NO_AUTH_REPLAY, true),
        }).pipe(timeout(8_000)));
      }
    } catch {
      // Local cleanup is required even when the server session is unavailable.
    } finally {
      await this.clearLocalSession(expectedEpoch, nextRegion);
    }
  }

  async clearLocalSession(
    expectedEpoch = this.dataService.sessionEpoch,
    nextRegion?: ServiceRegion,
  ): Promise<boolean> {
    if (this.dataService.sessionEpoch !== expectedEpoch) return false;
    this.loginSequence += 1;
    this.wechatTicket.set(null);
    this.pendingWechatBind = null;
    if (this.githubLoginSupported) {
      await this.clearPendingGithubLogin().catch(() => undefined);
      if (this.dataService.sessionEpoch !== expectedEpoch) return false;
    }
    this.dataService.authDataExpire.next(true);
    if (this.dataService.sessionEpoch !== expectedEpoch) return false;
    await this.dataService.removeAuthData();
    if (
      this.dataService.sessionEpoch !== expectedEpoch + 1 ||
      this.dataService.auth
    ) {
      return false;
    }

    if (nextRegion) setServiceRegion(nextRegion);

    await this.navCtrl.navigateRoot('/login');
    return true;
  }

  // The browser can finish before open() resolves. Publish the attempt only after secure persistence.
  async loginWithGithub(): Promise<boolean> {
    if (!this.githubLoginSupported || this.isLogin() || this.githubStarting ||
        this.githubCallbackRunning || this.wechatBindingRunning || this.emailNeedsWechatBinding) return false;
    this.githubStarting = true;
    const attempt = this.beginLogin();
    this.pendingWechatBind = null;
    try {
      await this.clearPendingGithubLogin();
      const codeVerifier = this.encodeBase64Url(crypto.getRandomValues(new Uint8Array(32)));
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(codeVerifier));
      if (!this.isLoginAttemptCurrent(attempt)) return false;
      const codeChallenge = this.encodeBase64Url(new Uint8Array(digest));
      const response = await firstValueFrom(
        this.http.post<AilyResponse<GithubStartData>>(API.AUTH.GITHUB_START, {
          code_challenge: codeChallenge, code_challenge_method: 'S256',
        }),
      );
      const start = response?.data;
      if (!start?.state?.trim() || start.provider !== 'github' || !this.isLoginAttemptCurrent(attempt)) return false;
      const authorization = new URL(start.authorization_url);
      const expected = {
        state: start.state, redirect_uri: GITHUB_CALLBACK_URL,
        code_challenge: codeChallenge, code_challenge_method: 'S256',
      };
      if (authorization.origin !== 'https://github.com' || authorization.pathname !== '/login/oauth/authorize' ||
          authorization.username || authorization.password || authorization.hash ||
          Object.entries(expected).some(([key, value]) => {
            const values = authorization.searchParams.getAll(key);
            return values.length !== 1 || values[0] !== value;
          })) return false;

      await SecureStorage.set(GITHUB_PENDING_KEY, {
        ...attempt.scope, state: start.state, codeVerifier, expiresAt: Date.now() + 10 * 60 * 1000,
      }, false, false);
      if (!this.isLoginAttemptCurrent(attempt)) {
        await SecureStorage.remove(GITHUB_PENDING_KEY, false);
        return false;
      }
      this.githubAttempt = attempt;
      await Browser.open({ url: authorization.href });
      return true;
    } catch {
      await SecureStorage.remove(GITHUB_PENDING_KEY, false).catch(() => undefined);
      return false;
    } finally {
      this.githubStarting = false;
    }
  }

  completeGithubLogin(url?: string): Promise<GithubLoginResult> | null {
    if (!url?.startsWith(GITHUB_CALLBACK_URL + '?') || url.includes('#') ||
        !this.githubLoginSupported || this.githubCallbackRunning) return null;
    // A fresh service may resume a cold launch. Never upgrade a stale callback
    // into a new login attempt after logout or after a competing login.
    if (this.isLogin() || (!this.githubAttempt && this.loginSequence !== 0) ||
        (this.githubAttempt && !this.isLoginAttemptCurrent(this.githubAttempt))) {
      return Promise.resolve('ignored');
    }
    const attempt = this.githubAttempt ?? {
      sequence: this.loginSequence, epoch: this.dataService.sessionEpoch, scope: captureAuthSessionScope(),
    };
    this.githubCallbackRunning = true;
    return this.completeGithubLoginOnce(new URL(url), attempt).finally(() => {
      this.githubCallbackRunning = false;
    });
  }

  private async completeGithubLoginOnce(callback: URL, attempt: LoginAttempt): Promise<GithubLoginResult> {
    let closeBrowser = false;
    try {
      await SecureStorage.setKeyPrefix('blinker_');
      const saved = await SecureStorage.get(GITHUB_PENDING_KEY, false, false);
      if (!saved || typeof saved !== 'object' || Array.isArray(saved) || saved instanceof Date) return 'ignored';
      if (saved['authority'] !== attempt.scope.authority || saved['region'] !== attempt.scope.region ||
          typeof saved['state'] !== 'string' || !saved['state'] ||
          typeof saved['codeVerifier'] !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(saved['codeVerifier']) ||
          typeof saved['expiresAt'] !== 'number' || !Number.isFinite(saved['expiresAt']) ||
          saved['expiresAt'] <= Date.now()) {
        await SecureStorage.remove(GITHUB_PENDING_KEY, false);
        return 'failed';
      }
      const states = callback.searchParams.getAll('state');
      if (states.length !== 1 || states[0] !== saved['state']) return 'failed';
      closeBrowser = true;
      // Consume before exchange: the launch intent and appUrlOpen can deliver the same callback.
      if (!await SecureStorage.remove(GITHUB_PENDING_KEY, false)) return 'failed';
      if (!this.isLoginAttemptCurrent(attempt)) return 'ignored';
      const errors = callback.searchParams.getAll('error');
      const codes = callback.searchParams.getAll('code');
      if (errors.length) return !codes.length && errors.length === 1 && errors[0] === 'access_denied'
        ? 'cancelled' : 'failed';
      if (codes.length !== 1 || !codes[0].trim()) return 'failed';

      const response = await firstValueFrom(
        this.http.post<AilyResponse<AuthTokenResponseData | WechatTicket>>(API.AUTH.GITHUB_LOGIN, {
          code: codes[0], state: states[0], code_verifier: saved['codeVerifier'],
          device_id: this.dataService.getInstallationId(),
        }),
      );
      if (!this.isLoginAttemptCurrent(attempt)) return 'ignored';
      const data = response?.data;
      if (!data) return 'failed';
      if ('status' in data) return this.stageWechatTicket(data, attempt) ? 'needs_wechat_bind' : 'failed';
      const tokens = this.toTokenPair(data);
      return tokens && await this.storeLoginAuth(tokens, attempt) ? 'success' : 'failed';
    } catch {
      return 'failed';
    } finally {
      if (closeBrowser) await Browser.close().catch(() => undefined);
    }
  }

  private async clearPendingGithubLogin(): Promise<void> {
    this.githubAttempt = null;
    await SecureStorage.setKeyPrefix('blinker_');
    await SecureStorage.remove(GITHUB_PENDING_KEY, false);
  }

  private encodeBase64Url(bytes: Uint8Array): string {
    return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  private async loginWithLegacyWechat(attempt: LoginAttempt): Promise<boolean> {
    try {
      const response = await firstValueFrom(
        this.http.get<BlinkerResponse>(API.AUTH.WECHAT_LOGIN),
      );
      return await this.storeLegacyAuth(response, attempt);
    } catch (error) {
      return this.handleError(error);
    }
  }

  private async sendCodeOnce(recipient: { email: string } | { phone: string }, guard?: EmailCodeGuard): Promise<CodeSendResult> {
    const scope = captureAuthSessionScope();
    if ('phone' in recipient && scope.region !== 'China') return false;
    const eligible = () => isAuthSessionScopeCurrent(scope)
      && (!guard || (!guard.signal.aborted && guard.canSend()));
    let requestedCode = false;
    try {
      if (!eligible()) return false;
      const source = this.http.get<AltchaChallenge>(API.AUTH.ALTCHA_CHALLENGE);
      const challenge = await firstValueFrom(
        guard ? source.pipe(takeUntil(fromEvent(guard.signal, 'abort'))) : source,
      );
      if (!eligible() || !this.isValidChallenge(challenge)) return false;
      const work = solveChallenge(
        challenge.challenge,
        challenge.salt,
        challenge.algorithm,
        challenge.maxnumber,
      );
      const cancel = () => work.controller.abort();
      guard?.signal.addEventListener('abort', cancel, { once: true });
      const solution = await work.promise.finally(() => guard?.signal.removeEventListener('abort', cancel));
      if (!solution || !eligible()) return false;

      const altcha = this.encodeAltchaPayload({
        algorithm: challenge.algorithm,
        challenge: challenge.challenge,
        number: solution.number,
        salt: challenge.salt,
        signature: challenge.signature,
      });
      // After dispatch, wait for one authoritative response even if hidden.
      guard?.onSending();
      if (!isAuthSessionScopeCurrent(scope)) return false;
      requestedCode = true;
      const response = await firstValueFrom('phone' in recipient
        ? this.http.post<AilyResponse<{ expires_in?: number } | null>>(API.AUTH.PHONE_CODE, {
          ...recipient, altcha, device_id: this.dataService.getInstallationId(),
        })
        : this.http.post<AilyResponse<{ expires_in?: number } | null>>(API.AUTH.EMAIL_CODE, { ...recipient, altcha }));
      if (response?.status !== 200) return false;
      const lifetime = response.data?.expires_in;
      if (typeof lifetime === 'number' && Number.isSafeInteger(lifetime) && lifetime > 0 && lifetime <= 86400) {
        guard?.onCodeLifetime?.(lifetime);
      }
      return true;
    } catch (error) {
      // Only the delivery POST can set a resend deadline. A challenge failure cannot.
      const installationLimit = 'phone' in recipient && error instanceof GatewayHttpError && error.smsInstallationLimit === true;
      if (requestedCode && error instanceof GatewayHttpError && error.httpStatus === 429
        && error.code === 'COMMON_RATE_LIMITED' && error.retryAfterSeconds !== undefined
        && Number.isInteger(error.retryAfterSeconds) && error.retryAfterSeconds >= 1 && error.retryAfterSeconds <= (installationLimit ? 86400 : 3600)) {
        guard?.onCodeRateLimited?.(error.retryAfterSeconds, installationLimit);
        return { retryAfterSeconds: error.retryAfterSeconds };
      }
      return false;
    }
  }

  private async bindPendingWechatIfPossible(pending: PendingWechatBind): Promise<void> {
    try {
      await firstValueFrom(
        this.http.post<AilyResponse<WechatBindData>>(
          API.AUTH.WECHAT_MOBILE_BIND,
          { login_id: pending.loginId },
        ),
      );
    } catch {
      // Email authentication remains valid even if the optional bind fails.
    }
  }

  private getPendingWechatBind(): PendingWechatBind | null {
    if (this.pendingWechatBind && this.pendingWechatBind.expiresAt > Date.now()
      && this.pendingWechatBind.epoch === this.dataService.sessionEpoch
      && isAuthSessionScopeCurrent(this.pendingWechatBind.scope)) {
      return this.pendingWechatBind;
    }
    this.pendingWechatBind = null;
    return null;
  }

  private toTokenPair(data: AuthTokenResponseData | null | undefined): AuthTokenPair | null {
    if (!data?.access_token?.trim() || !data?.refresh_token?.trim()) return null;
    return {
      accessToken: data.access_token,
      refreshToken: data.refresh_token,
      tokenType: data.token_type?.trim() || 'bearer',
    };
  }

  private beginLogin(guard?: LoginGuard): LoginAttempt {
    return {
      guard,
      sequence: ++this.loginSequence,
      epoch: this.dataService.sessionEpoch,
      scope: captureAuthSessionScope(),
    };
  }

  private ownsLogin(attempt: LoginAttempt): boolean {
    return this.loginSequence === attempt.sequence
      && isAuthSessionScopeCurrent(attempt.scope)
      && (!attempt.guard || attempt.guard.isCurrent());
  }

  private isLoginAttemptCurrent(attempt: LoginAttempt): boolean {
    return this.ownsLogin(attempt) && this.dataService.sessionEpoch === attempt.epoch;
  }

  private async storeLoginAuth(auth: AuthData, attempt: LoginAttempt): Promise<boolean> {
    if (!this.isLoginAttemptCurrent(attempt)) return false;
    if (this.githubLoginSupported && !this.githubCallbackRunning) {
      await this.clearPendingGithubLogin();
      if (!this.isLoginAttemptCurrent(attempt)) return false;
    }
    bindAuthSessionScope(auth, attempt.scope, () => this.ownsLogin(attempt));
    try {
      return await this.dataService.setAuthData(auth) && this.isLoginCommitCurrent(attempt);
    } catch (error) {
      // A failed write rolls back the account but still consumes its epoch.
      if (this.ownsLogin(attempt) && this.dataService.sessionEpoch === attempt.epoch + 1) {
        attempt.guard?.onPersistenceError();
      }
      throw error;
    }
  }

  private isLoginCommitCurrent(attempt: LoginAttempt): boolean {
    return this.ownsLogin(attempt)
      && this.dataService.sessionEpoch === attempt.epoch + 1 && this.isLogin();
  }

  private async storeLegacyAuth(response: BlinkerResponse, attempt: LoginAttempt): Promise<boolean> {
    if (response?.message !== 1000) return false;
    const auth = this.toLegacyAuth(response.detail);
    if (!auth) return false;
    return this.storeLoginAuth(auth, attempt);
  }

  private toLegacyAuth(detail: unknown): AuthData | null {
    if (typeof detail !== 'object' || detail === null) return null;
    const legacy = detail as { uuid?: unknown; token?: unknown };
    if (
      typeof legacy.uuid !== 'string' ||
      !legacy.uuid.trim() ||
      typeof legacy.token !== 'string' ||
      !legacy.token.trim()
    ) {
      return null;
    }
    return {
      accessToken: legacy.token,
      refreshToken: legacy.token,
      tokenType: 'legacy',
      uuid: legacy.uuid,
      token: legacy.token,
    };
  }

  private isValidChallenge(challenge: AltchaChallenge): boolean {
    return !!(
      challenge?.challenge &&
      challenge?.salt &&
      challenge?.signature &&
      challenge?.algorithm &&
      Number.isInteger(challenge.maxnumber) &&
      challenge.maxnumber > 0
    );
  }

  private isValidWechatStart(data: WechatStartData | null | undefined): data is WechatStartData {
    return !!(
      data?.login_id &&
      data?.app_id &&
      data?.state &&
      data?.scope &&
      Number.isInteger(data?.expires_in) &&
      data.expires_in > 0
    );
  }

  private encodeAltchaPayload(payload: Record<string, string | number>): string {
    const bytes = new TextEncoder().encode(JSON.stringify(payload));
    let binary = '';
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return btoa(binary);
  }

  handleError(error: unknown): boolean {
    console.error('An error occurred', error);
    return false;
  }
}
