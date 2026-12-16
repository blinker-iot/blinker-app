import { HttpClient } from '@angular/common/http';
import { Injectable } from '@angular/core';
import { Capacitor } from '@capacitor/core';
import { NavController } from '@ionic/angular/standalone';
import { firstValueFrom, fromEvent, takeUntil, timeout } from 'rxjs';
import { solveChallenge } from 'altcha-lib/v1';
import { Wechat } from 'capacitor-wechat';
import { API } from 'src/app/configs/api.config';
import { ServiceRegion, setServiceRegion } from 'src/app/configs/service-region.config';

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
import { AuthSessionScope, bindAuthSessionScope, captureAuthSessionScope, getAuthSessionBinding, isAuthSessionScopeCurrent } from './auth-session-scope';

export interface EmailCodeGuard {
  readonly signal: AbortSignal;
  readonly canSend: () => boolean;
  readonly onSending: () => void;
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
    return !!this.getPendingWechatBind();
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

  sendEmailCode(email: string, guard?: EmailCodeGuard): Promise<boolean> {
    const pending = this.emailCodeRequest;
    if (pending && !pending.guard?.signal.aborted) {
      // A different page or address must not inherit the original receipt.
      return pending.email === email && pending.guard === guard ? pending.result : Promise.resolve(false);
    }
    const result = this.sendEmailCodeOnce(email, guard).finally(() => {
      if (this.emailCodeRequest?.result === result) this.emailCodeRequest = undefined;
    });
    this.emailCodeRequest = { email, guard, result };
    return result;
  }

  async loginWithEmailCode(email: string, code: string, guard?: LoginGuard): Promise<boolean> {
    const attempt = this.beginLogin(guard);
    try {
      const response = await firstValueFrom(
        this.http.post<AilyResponse<AuthTokenResponseData>>(
          API.AUTH.EMAIL_LOGIN,
          {
            email,
            code,
            device_id: this.dataService.getInstallationId(),
          },
        ),
      );
      const tokens = this.toTokenPair(response?.data);
      if (!tokens) return false;
      if (!await this.storeLoginAuth(tokens, attempt)) return false;
      await this.bindPendingWechatIfPossible();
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

  async loginWithWechat(guard?: LoginGuard): Promise<boolean> {
    const attempt = this.beginLogin(guard);
    const platform = Capacitor.getPlatform();
    if (
      !Capacitor.isNativePlatform() ||
      (platform !== 'android' && platform !== 'ios')
    ) {
      return this.loginWithLegacyWechat(attempt);
    }

    try {
      const installed = await Wechat.isInstalled();
      if (!installed.value || !this.isLoginAttemptCurrent(attempt)) return false;

      const deviceId = this.dataService.getInstallationId();
      const startResponse = await firstValueFrom(
        this.http.post<AilyResponse<WechatStartData>>(
          API.AUTH.WECHAT_MOBILE_START,
          { device_id: deviceId, platform },
        ),
      );
      const start = startResponse?.data;
      if (!this.isValidWechatStart(start) || !this.isLoginAttemptCurrent(attempt)) return false;

      const expiresAt = Date.now() + start.expires_in * 1000;
      const sdkResult = await Wechat.login({
        scope: start.scope,
        state: start.state,
      });
      if (!sdkResult?.code || sdkResult.state !== start.state || Date.now() >= expiresAt
        || !this.isLoginAttemptCurrent(attempt)) {
        return false;
      }

      try {
        const loginResponse = await firstValueFrom(
          this.http.post<AilyResponse<AuthTokenResponseData>>(
            API.AUTH.WECHAT_MOBILE_LOGIN,
            {
              login_id: start.login_id,
              code: sdkResult.code,
              state: sdkResult.state,
              device_id: deviceId,
            },
          ),
        );
        const tokens = this.toTokenPair(loginResponse?.data);
        if (!tokens) return false;
        if (!await this.storeLoginAuth(tokens, attempt)) return false;
        this.pendingWechatBind = null;
        return true;
      } catch (error) {
        if (this.isLoginAttemptCurrent(attempt)
          && error instanceof GatewayHttpError && error.code === 'AUTH_WECHAT_NOT_BOUND') {
          this.pendingWechatBind = {
            loginId: start.login_id,
            expiresAt,
          };
        }
        return false;
      }
    } catch {
      return false;
    }
  }

  async logout(nextRegion?: ServiceRegion): Promise<void> {
    this.loginSequence += 1;
    const expectedEpoch = this.dataService.sessionEpoch;
    try {
      await this.ntfyService.revokeForLogout();
    } catch {
      // Server logout and local cleanup must still complete if revocation is unavailable.
    }
    if (this.dataService.sessionEpoch !== expectedEpoch) return;
    try {
      if (this.dataService.auth?.accessToken) {
        // Offline logout must still retire the local session. Never retry a
        // timed out request against a later account.
        await firstValueFrom(this.http.post(API.AUTH.LOGOUT, {}).pipe(timeout(8_000)));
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
    this.pendingWechatBind = null;
    this.dataService.authDataExpire.next(true);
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

  async loginWithGithub(): Promise<boolean> {
    const attempt = this.beginLogin();
    try {
      const response = await firstValueFrom(
        this.http.get<BlinkerResponse>(API.AUTH.GITHUB_LOGIN),
      );
      return await this.storeLegacyAuth(response, attempt);
    } catch (error) {
      return this.handleError(error);
    }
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

  private async sendEmailCodeOnce(email: string, guard?: EmailCodeGuard): Promise<boolean> {
    const scope = captureAuthSessionScope();
    const eligible = () => isAuthSessionScopeCurrent(scope)
      && (!guard || (!guard.signal.aborted && guard.canSend()));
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
      const response = await firstValueFrom(
        this.http.post<AilyResponse<null>>(API.AUTH.EMAIL_CODE, { email, altcha }),
      );
      return response?.status === 200;
    } catch {
      return false;
    }
  }

  private async bindPendingWechatIfPossible(): Promise<void> {
    const pending = this.getPendingWechatBind();
    if (!pending) return;
    try {
      const response = await firstValueFrom(
        this.http.post<AilyResponse<WechatBindData>>(
          API.AUTH.WECHAT_MOBILE_BIND,
          { login_id: pending.loginId },
        ),
      );
      if (response?.data?.bound === true && this.pendingWechatBind === pending) this.pendingWechatBind = null;
    } catch {
      // Email authentication remains valid even if the optional bind fails.
    }
  }

  private getPendingWechatBind(): PendingWechatBind | null {
    if (this.pendingWechatBind && this.pendingWechatBind.expiresAt > Date.now()) {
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
