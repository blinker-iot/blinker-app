import { Injectable } from '@angular/core';
import {
  HttpBackend,
  HttpContext,
  HttpContextToken,
  HttpClient,
  HttpErrorResponse,
  HttpEvent,
  HttpHandler,
  HttpInterceptor,
  HttpRequest,
  HttpResponse,
} from '@angular/common/http';
import { NavController } from '@ionic/angular/standalone';
import {
  Observable,
  TimeoutError,
  catchError,
  defer,
  finalize,
  from,
  map,
  of,
  shareReplay,
  switchMap,
  throwError,
  tap,
  timeout,
} from 'rxjs';
import { API, isGatewayUrl } from 'src/app/configs/api.config';
import { getServiceRegion, isServiceRegion } from 'src/app/configs/service-region.config';

import {
  AilyResponse,
  AuthTokenPair,
  AuthTokenResponseData,
  GatewayHttpError,
  NormalizedHttpError,
} from '../model/response.model';
import { DataService } from '../services/data.service';
import { getAuthSessionBinding, isAuthSessionScopeCurrent } from '../services/auth-session-scope';
import { authDiagnostics } from './auth-diagnostics';
import { feedbackHistoryVersion, recordFeedbackFailure, recordFeedbackHttpEvent, resetFeedbackHistory } from '../../sections/feedback/feedback-diagnostics';

type AuthSessionBinding = NonNullable<ReturnType<typeof getAuthSessionBinding>>;
const REQUEST_RETRIED = new HttpContextToken<boolean>(() => false);
const REQUEST_REFRESH_TOKEN = new HttpContextToken<string>(() => '');
const REQUEST_AUTH_BINDING = new HttpContextToken<AuthSessionBinding | null>(() => null);
const REQUEST_AUTH_EPOCH = new HttpContextToken<number>(() => -1);
// Opt-in for management operations whose caller must reconcile explicitly.
export const GATEWAY_NO_AUTH_REPLAY = new HttpContextToken<boolean>(() => false);
// A short inventory timeout belongs to one GET attempt. Only a request
// admitted to recovery may borrow the shared renewal's longer deadline.
export const INVENTORY_RECOVERY = new HttpContextToken<{
  renewing: () => void;
  beginRetry: () => boolean;
} | null>(() => null);
// The admitted one-shot read can repair its own session, never repeat the POST.
// Bind the opt-in to the logical device so copied contexts cannot enable it elsewhere.
export const GATEWAY_TASK_SNAPSHOT_RENEW = new HttpContextToken<string>(() => '');
// A typed caller may need the original wire fields to validate a conflict.
// Normalization drops extra fields, aliases "code" and coerces values to strings.
export const GATEWAY_PRESERVE_CONFLICT = new HttpContextToken<boolean>(() => false);
const GATEWAY_REQUEST_TIMEOUT_MS = 30_000;
const GATEWAY_UPLOAD_TIMEOUT_MS = 120_000;
let requestSequence = 0;

// The other inventory requests can finish much later than /me. Keep that
// response's wait in memory, without exposing its headers on GatewayHttpError.
type ProfileRetryWindow = { epoch: number; remainingMs?: () => number };
const profileWaits = new WeakMap<object, ProfileRetryWindow>();

function steadyTime(): number | undefined {
  try {
    const now = globalThis.performance?.now?.();
    if (Number.isFinite(now)) return now;
  } catch { /* Older WebViews may only have a wall clock. */ }
  return undefined;
}

export function profileRetryWindow(error: unknown, epoch: number, response?: HttpErrorResponse): ProfileRetryWindow | undefined {
  if (error instanceof HttpErrorResponse) {
    if (error.status !== 503) return;
    response = error;
  } else if (!(error instanceof GatewayHttpError) || error.httpStatus !== 503) return;

  const previous = profileWaits.get(error);
  if (previous) return previous;
  const values = response?.headers.getAll('Retry-After');
  const seconds = error instanceof GatewayHttpError ? error.retryAfterSeconds : undefined;
  if (!values && seconds == null) return;

  // A present but invalid hint must not turn into an immediate retry.
  const retry: ProfileRetryWindow = { epoch };
  profileWaits.set(error, retry);
  const wall = Date.now(), start = steadyTime();
  let delay: number;
  if (values) {
    if (values.length !== 1) return retry;
    const value = values[0].trim();
    if (/^\d+$/.test(value)) delay = Number(value) * 1000;
    else {
      const date = Date.parse(value);
      if (!Number.isFinite(date) || new Date(date).toUTCString() !== value) return retry;
      delay = Math.max(0, date - wall);
    }
  } else {
    if (seconds == null || !Number.isSafeInteger(seconds)) return retry;
    delay = seconds * 1000;
  }
  if (!Number.isSafeInteger(delay) || delay < 0) return retry;
  let elapsed = 0;
  retry.remainingMs = () => {
    const now = steadyTime();
    // As in the login cooldown, sleep may pause the steady clock and a
    // correction may move the wall clock back. Never restore elapsed time.
    const steady = start !== undefined && now !== undefined ? now - start : 0;
    elapsed = Math.max(elapsed, Date.now() - wall, steady);
    return Math.max(0, delay - elapsed);
  };
  return retry;
}

@Injectable()
export class ServerInterceptor implements HttpInterceptor {
  private readonly rawHttp: HttpClient;
  private refreshRequest: Observable<AuthTokenPair> | null = null;
  private refreshSource: {
    accessToken: string;
    refreshToken: string;
    binding: AuthSessionBinding;
    epoch: number;
  } | null = null;
  private refreshTarget: {
    accessToken: string;
    refreshToken: string;
  } | null = null;
  private lastRefresh: {
    sourceAccessToken: string;
    sourceRefreshToken: string;
    tokens: AuthTokenPair;
    binding: AuthSessionBinding;
    epoch: number;
  } | null = null;

  constructor(
    httpBackend: HttpBackend,
    private navCtrl: NavController,
    private dataService: DataService,
  ) {
    this.rawHttp = new HttpClient(httpBackend);
    let previousEpoch = this.dataService.sessionEpoch;
    let previousUser = this.dataService.auth?.uuid;
    let hadSession = !!this.dataService.auth;
    this.dataService.authDataChanged.subscribe(() => {
      // Preserve sign-in diagnostics and an ordinary token rotation. Retire
      // the old history on logout, account replacement or login rollback.
      const auth = this.dataService.auth;
      if (hadSession && (!auth || previousEpoch !== this.dataService.sessionEpoch
        || (previousUser && previousUser !== auth.uuid))) resetFeedbackHistory();
      previousEpoch = this.dataService.sessionEpoch;
      previousUser = auth?.uuid;
      hadSession = !!auth;

      if (
        this.lastRefresh &&
        (!this.tokensMatchCurrentSession(this.lastRefresh.tokens) ||
          this.lastRefresh.epoch !== this.dataService.sessionEpoch ||
          !this.bindingMatchesCurrentSession(this.lastRefresh.binding))
      ) {
        this.lastRefresh = null;
      }
      const current = this.dataService.auth;
      if (this.refreshRequest && this.refreshSource) {
        const matchesSource =
          this.refreshSource.epoch === this.dataService.sessionEpoch &&
          this.bindingMatchesCurrentSession(this.refreshSource.binding) &&
          this.refreshSource.accessToken === current?.accessToken &&
          this.refreshSource.refreshToken === current?.refreshToken;
        const matchesTarget =
          this.refreshSource.epoch === this.dataService.sessionEpoch &&
          this.bindingMatchesCurrentSession(this.refreshSource.binding) &&
          this.refreshTarget?.accessToken === current?.accessToken &&
          this.refreshTarget?.refreshToken === current?.refreshToken;
        if (!matchesSource && !matchesTarget) {
          this.refreshRequest = null;
          this.refreshSource = null;
          this.refreshTarget = null;
        }
      }
      if (
        this.refreshSource &&
        !this.refreshRequest &&
        (this.refreshSource.accessToken !== current?.accessToken ||
          this.refreshSource.refreshToken !== current?.refreshToken)
      ) {
        this.refreshSource = null;
      }
    });
  }

  intercept(
    request: HttpRequest<unknown>,
    next: HttpHandler,
  ): Observable<HttpEvent<unknown>> {
    // Keep admission and session capture synchronous; do not move them into defer.
    const history = feedbackHistoryVersion();
    const source = this.interceptOwned(request, next);
    return defer(() => {
      const started = performance.now();
      let recorded = false;
      const record = (outcome: 'response' | 'error' | 'cancelled', status: number | null = null) => {
        if (recorded) return;
        recorded = true;
        const durationMs = performance.now() - started;
        if (history !== feedbackHistoryVersion()) return;
        try {
          if (outcome === 'error' && status !== null && isGatewayUrl(request.url)) recordFeedbackFailure(status);
          recordFeedbackHttpEvent({ url: request.url, method: request.method, status, durationMs, outcome });
        } catch { /* Diagnostics must not change the request's result. */ }
      };
      return source.pipe(
        tap({
          // Record before forwarding: a subscriber may synchronously render a
          // large response, and that work is not HTTP response latency.
          next: result => { if (result instanceof HttpResponse) record('response', result.status); },
          error: error => {
            let status: number | null = null;
            try {
              status = error instanceof GatewayHttpError ? error.httpStatus : typeof error?.status === 'number' ? error.status : null;
            } catch { status = null; }
            record('error', status);
          },
        }),
        finalize(() => record('cancelled')),
      );
    });
  }

  private interceptOwned(
    request: HttpRequest<unknown>,
    next: HttpHandler,
  ): Observable<HttpEvent<unknown>> {
    if (request.url.startsWith(API.BASE_URL + '/api/')) {
      const requestedRegion = request.headers.get('x-region');

      const region = this.isConsoleViewUrl(request.url) && isServiceRegion(requestedRegion)
        ? requestedRegion : getServiceRegion();

      request = request.clone({ setHeaders: { 'x-region': region } });
    }

    if (!isGatewayUrl(request.url)) return next.handle(request);

    const prepared = this.prepareGatewayRequest(request);
    if (!prepared) return this.sessionChanged();
    const requestEpoch = this.dataService.sessionEpoch;
    return this.withGatewayTimeout(
      defer(() => this.requestScopeIsCurrent(prepared) ? next.handle(prepared) : this.sessionChanged()),
      this.gatewayTimeoutMs(prepared.url),
    ).pipe(
      catchError((error: unknown) => {
        authDiagnostics.record('request-error', error instanceof HttpErrorResponse ? error.status : 0);
        if (!this.requestScopeIsCurrent(prepared)) return this.sessionChanged();
        if (error instanceof HttpErrorResponse && error.status === 401
          && prepared.method === 'DELETE' && prepared.url === API.ACCOUNT.ROOT) {
          authDiagnostics.record('session-retained', 401, 'AUTH_OPERATION_ONLY');
          return throwError(() => this.normalizeError(error));
        }
        const snapshotId = prepared.context.get(GATEWAY_TASK_SNAPSHOT_RENEW);
        const renewSnapshot = !!snapshotId && prepared.method === 'POST' &&
          prepared.urlWithParams === API.DEVICE_V2.TASK_SNAPSHOT(snapshotId);
        if (
          error instanceof HttpErrorResponse &&
          error.status === 401 &&
          this.isProtected(prepared) &&
          !this.isConsoleViewUrl(prepared.url) &&
          !prepared.context.get(REQUEST_RETRIED) &&
          (!prepared.context.get(GATEWAY_NO_AUTH_REPLAY) || renewSnapshot) &&
          !!this.dataService.auth?.refreshToken
        ) {
          const recovery = this.tokensForUnauthorized(prepared);
          if (!recovery) {
            authDiagnostics.record('session-retained', 401, 'AUTH_RECOVERY_SKIPPED');
            return throwError(() => this.normalizeError(error));
          }
          const joinedRefresh = recovery === this.refreshRequest;
          const inventory = prepared.method === 'GET' ? prepared.context.get(INVENTORY_RECOVERY) : null;
          inventory?.renewing();
          return recovery.pipe(
            catchError((refreshError: unknown) => {
              if (!this.requestScopeIsCurrent(prepared)) return this.sessionChanged();
              const normalized = this.normalizeError(refreshError);
              const matchesCurrent = this.requestMatchesCurrentSession(prepared);
              // A late GET can share the same refresh after its bearer rotates.
              // Only the original binding, epoch and region may see the failure.
              const joinedCurrentSession = joinedRefresh && prepared.method === 'GET' &&
                this.dataService.sessionEpoch === requestEpoch &&
                prepared.headers.get('x-region') === getServiceRegion();
              if ((matchesCurrent || joinedCurrentSession) && !this.isRefreshRejection(normalized)) {
                authDiagnostics.record('session-retained', normalized.httpStatus, normalized.code);
                if (renewSnapshot) return throwError(() => new GatewayHttpError({
                  httpStatus: normalized.httpStatus, code: 'TASK_SNAPSHOT_REFRESH_UNAVAILABLE',
                  message: 'The task snapshot could not renew its session.',
                }));
                return throwError(() => normalized);
              }
              if (matchesCurrent) {
                return this.expireSessionAndThrow(normalized, prepared.context.get(REQUEST_AUTH_BINDING),
                  prepared.context.get(REQUEST_AUTH_EPOCH));
              }
              authDiagnostics.record('session-retained', 401, 'AUTH_SESSION_CHANGED');
              return throwError(() => this.normalizeError(error));
            }),
            switchMap((tokens) => {
              if (!this.requestScopeIsCurrent(prepared)) return this.sessionChanged();
              if (!this.tokensMatchCurrentSession(tokens)) {
                authDiagnostics.record('session-retained', 401, 'AUTH_SESSION_CHANGED');
                return throwError(() => this.normalizeError(error));
              }
              if (renewSnapshot) return throwError(() => new GatewayHttpError({
                httpStatus: 401, code: 'TASK_SNAPSHOT_SESSION_RENEWED',
                message: 'Session renewed. The task snapshot was not replayed.',
              }));
              if (inventory && !inventory.beginRetry()) return this.sessionChanged();
              const replay = prepared.clone({
                headers: prepared.headers.set(
                  'Authorization',
                  'Bearer ' + tokens.accessToken,
                ),
                context: this.copyContext(prepared)
                  .set(REQUEST_RETRIED, true)
                  .set(REQUEST_REFRESH_TOKEN, tokens.refreshToken),
              });
              return this.withGatewayTimeout(
                defer(() => this.requestScopeIsCurrent(replay) ? next.handle(replay) : this.sessionChanged()),
                this.gatewayTimeoutMs(replay.url),
              ).pipe(
                catchError((replayError: unknown) => {
                  authDiagnostics.record('replay-error', replayError instanceof HttpErrorResponse ? replayError.status : 0);
                  if (!this.requestScopeIsCurrent(replay)) return this.sessionChanged();
                  if (
                    replayError instanceof HttpErrorResponse &&
                    replayError.status === 401
                  ) {
                    if (
                      !this.tokensMatchCurrentSession(tokens) ||
                      this.refreshInFlightFor(tokens)
                    ) {
                      authDiagnostics.record('session-retained', 401, 'AUTH_RECOVERY_SUPERSEDED');
                      return throwError(() => this.normalizeError(replayError));
                    }
                    return this.expireSessionAndThrow(replayError, replay.context.get(REQUEST_AUTH_BINDING),
                      replay.context.get(REQUEST_AUTH_EPOCH));
                  }
                  return throwError(() => this.normalizeError(replayError, replay.url === API.AUTH.ME ? replay : undefined));
                }),
              );
            }),
          );
        }
        authDiagnostics.record('session-retained', error instanceof HttpErrorResponse ? error.status : 0,
          'AUTH_RECOVERY_SKIPPED');
        if (error instanceof HttpErrorResponse && error.status === 409 &&
            prepared.context.get(GATEWAY_NO_AUTH_REPLAY) && prepared.context.get(GATEWAY_PRESERVE_CONFLICT)) {
          return throwError(() => error);
        }
        return throwError(() => this.normalizeError(error, prepared));
      }),
      // A successful initial response or replay can also outlive logout or an
      // account switch. Ordinary token rotation leaves the session epoch intact.
      tap(() => {
        if (!this.requestScopeIsCurrent(prepared)) throw this.sessionChangedError();
      }),
    );
  }

  private copyContext(request: HttpRequest<unknown>): HttpContext {
    // HttpClient can dispatch the same request on every subscription. Angular's
    // mutable context would let another dispatch replace our epoch or retry flag.
    const context = new HttpContext();
    for (const token of request.context.keys()) context.set(token, request.context.get(token));
    return context;
  }

  private isConsoleViewUrl(url: string): boolean {
    return url === API.CONSOLE_VIEW_SESSIONS || url.startsWith(API.CONSOLE_VIEW_SESSIONS + '/');
  }

  private prepareGatewayRequest(
    request: HttpRequest<unknown>,
  ): HttpRequest<unknown> | null {
    let headers = request.headers;
    let sessionRefreshToken = '';
    let binding: AuthSessionBinding | null = null;
    const existingRequestId = headers.get('X-Request-ID')?.trim();
    const requestId = existingRequestId && existingRequestId.length <= 128
      ? existingRequestId
      : this.createRequestId();
    headers = headers.set('X-Request-ID', requestId);

    if (this.isConsoleViewUrl(request.url)) {
      if (request.url === API.CONSOLE_VIEW_SESSIONS || !/^ConsoleView [A-Za-z0-9_-]{43}$/.test(headers.get('Authorization') || '')) {
        headers = headers.delete('Authorization');
      }
    } else if (this.isPublic(request)) {
      headers = headers.delete('Authorization');
    } else {
      const auth = this.dataService.auth;
      binding = auth ? getAuthSessionBinding(auth) ?? null : null;
      if (auth && (!this.isBindingCurrent(binding) || !this.requestMatchesScope(request, binding))) return null;
      if (headers.has('Authorization') && !auth?.accessToken) return null;
      const token = auth?.accessToken;
      if (token) headers = headers.set('Authorization', 'Bearer ' + token);
      sessionRefreshToken = auth?.refreshToken || '';
    }

    const body = this.isConsoleViewUrl(request.url) || request.url === API.CONSOLE_LINK_RESOLVE
      ? request.body : this.stripLegacyAuthBody(request.body);
    if (this.shouldUseJsonContentType(request, body)) {
      headers = headers.set('Content-Type', 'application/json');
    }

    return request.clone({
      headers,
      body,
      context: this.copyContext(request).set(
        REQUEST_REFRESH_TOKEN,
        sessionRefreshToken,
      ).set(REQUEST_AUTH_BINDING, binding)
        .set(REQUEST_AUTH_EPOCH, binding ? this.dataService.sessionEpoch : -1),
      params: request.params.delete('uuid').delete('token'),
    });
  }

  private refreshTokens(
    sourceAccessToken: string,
    sourceRefreshToken: string,
  ): Observable<AuthTokenPair> {
    const current = this.dataService.auth;
    const binding = current ? getAuthSessionBinding(current) : undefined;
    const epoch = this.dataService.sessionEpoch;
    if (!this.bindingMatchesCurrentSession(binding)) return this.sessionChanged();
    if (this.refreshRequest) return this.refreshSource?.epoch === epoch && this.bindingMatchesCurrentSession(this.refreshSource?.binding)
      ? this.refreshRequest : this.sessionChanged();
    const refreshToken = this.dataService.auth?.refreshToken;
    if (!refreshToken) {
      return throwError(() => new GatewayHttpError({
        httpStatus: 401,
        code: 'AUTH_REFRESH_TOKEN_MISSING',
        message: 'The refresh token is missing.',
      }));
    }

    this.refreshSource = {
      accessToken: sourceAccessToken,
      refreshToken: sourceRefreshToken,
      binding,
      epoch,
    };
    let createdRequest!: Observable<AuthTokenPair>;
    createdRequest = this.withGatewayTimeout(
      defer(() => {
        if (this.dataService.sessionEpoch !== epoch || !this.bindingMatchesCurrentSession(binding) ||
          this.dataService.auth?.accessToken !== sourceAccessToken ||
          this.dataService.auth?.refreshToken !== sourceRefreshToken ||
          !API.AUTH.REFRESH.startsWith(binding.scope.authority + '/api/')) return this.sessionChanged();
        return this.rawHttp.post<AilyResponse<AuthTokenResponseData>>(
          API.AUTH.REFRESH,
          { refresh_token: refreshToken },
          {
            headers: {
              'Content-Type': 'application/json',
              'X-Request-ID': this.createRequestId(),
              'x-region': binding.scope.region,
            },
          },
        );
      }),
    ).pipe(
        tap({ subscribe: () => authDiagnostics.record('refresh-start', null, 'NONE') }),
        map((response) => {
          if (this.dataService.sessionEpoch !== epoch || !this.bindingMatchesCurrentSession(binding)) throw this.sessionChangedError();
          const data = response?.data;
          if (!data?.access_token?.trim() || !data?.refresh_token?.trim()) {
            throw new GatewayHttpError({
              httpStatus: 401,
              code: 'AUTH_TOKEN_PAIR_INCOMPLETE',
              message: 'The refreshed token pair is incomplete.',
            });
          }
          return {
            accessToken: data.access_token,
            refreshToken: data.refresh_token,
            tokenType: data.token_type?.trim() || 'bearer',
          };
        }),
        switchMap((tokens) => {
          if (this.refreshRequest === createdRequest) {
            this.refreshTarget = {
              accessToken: tokens.accessToken,
              refreshToken: tokens.refreshToken,
            };
          }
          const current = this.dataService.auth;
          if (
            this.dataService.sessionEpoch !== epoch || !this.bindingMatchesCurrentSession(binding) ||
            current?.accessToken !== sourceAccessToken ||
            current.refreshToken !== sourceRefreshToken
          ) {
            return throwError(() => new GatewayHttpError({
              httpStatus: 401,
              code: 'AUTH_SESSION_CHANGED',
              message: 'The authenticated session changed during refresh.',
            }));
          }
          return from(this.dataService.replaceAuthData(
            {
              accessToken: sourceAccessToken,
              refreshToken: sourceRefreshToken,
            },
            tokens,
          )).pipe(
            switchMap((replaced) => {
              if (!replaced || this.dataService.sessionEpoch !== epoch || !this.bindingMatchesCurrentSession(binding)) {
                return throwError(() => new GatewayHttpError({
                  httpStatus: 401,
                  code: 'AUTH_SESSION_CHANGED',
                  message: 'The authenticated session changed during refresh.',
                }));
              }
              this.lastRefresh = {
                sourceAccessToken,
                sourceRefreshToken,
                tokens: { ...tokens },
                binding,
                epoch,
              };
              return of(tokens);
            }),
          );
        }),
        tap(() => authDiagnostics.record('refresh-success', null, 'NONE')),
        catchError((error: unknown) => {
          const normalized = this.normalizeError(error);
          authDiagnostics.record('refresh-rejected', error instanceof HttpErrorResponse ? error.status : null, normalized.code);
          return throwError(() => normalized);
        }),
        finalize(() => {
          if (this.refreshRequest === createdRequest) {
            this.refreshRequest = null;
            this.refreshSource = null;
            this.refreshTarget = null;
          }
        }),
        shareReplay({ bufferSize: 1, refCount: false }),
      );
    this.refreshRequest = createdRequest;
    return createdRequest;
  }

  private tokensForUnauthorized(
    request: HttpRequest<unknown>,
  ): Observable<AuthTokenPair> | null {
    if (!this.requestScopeIsCurrent(request)) return this.sessionChanged();
    const attemptedToken = request.headers
      .get('Authorization')
      ?.replace(/^Bearer\s+/i, '');
    const attemptedRefreshToken = request.context.get(REQUEST_REFRESH_TOKEN);
    const current = this.dataService.auth;
    if (!attemptedToken || !attemptedRefreshToken || !current) return null;

    if (
      this.refreshRequest &&
      this.refreshSource?.accessToken === attemptedToken &&
      this.refreshSource.refreshToken === attemptedRefreshToken
    ) {
      return this.refreshRequest;
    }

    if (
      attemptedToken === current.accessToken &&
      attemptedRefreshToken === current.refreshToken
    ) {
      if (this.refreshRequest) {
        return this.refreshSource?.accessToken === current.accessToken &&
          this.refreshSource.refreshToken === current.refreshToken
          ? this.refreshRequest
          : null;
      }
      return this.refreshTokens(current.accessToken, current.refreshToken);
    }

    const lastRefresh = this.lastRefresh;
    if (
      lastRefresh?.sourceAccessToken === attemptedToken &&
      lastRefresh.sourceRefreshToken === attemptedRefreshToken &&
      lastRefresh.epoch === this.dataService.sessionEpoch &&
      this.bindingMatchesCurrentSession(lastRefresh.binding) &&
      this.tokensMatchCurrentSession(lastRefresh.tokens)
    ) {
      if (this.refreshInFlightFor(lastRefresh.tokens)) {
        return this.refreshRequest;
      }
      return of({
        accessToken: current.accessToken,
        refreshToken: current.refreshToken,
        tokenType: current.tokenType,
      });
    }
    return null;
  }

  private requestMatchesCurrentSession(
    request: HttpRequest<unknown>,
  ): boolean {
    const attemptedToken = request.headers
      .get('Authorization')
      ?.replace(/^Bearer\s+/i, '');
    const attemptedRefreshToken = request.context.get(REQUEST_REFRESH_TOKEN);
    const current = this.dataService.auth;
    return !!attemptedToken &&
      this.requestScopeIsCurrent(request) &&
      !!attemptedRefreshToken &&
      attemptedToken === current?.accessToken &&
      attemptedRefreshToken === current.refreshToken;
  }

  private tokensMatchCurrentSession(tokens: AuthTokenPair): boolean {
    const current = this.dataService.auth;
    return !!current &&
      this.bindingMatchesCurrentSession(getAuthSessionBinding(current)) &&
      current.accessToken === tokens.accessToken &&
      current.refreshToken === tokens.refreshToken;
  }

  private refreshInFlightFor(
    tokens: Pick<AuthTokenPair, 'accessToken' | 'refreshToken'>,
  ): boolean {
    return !!this.refreshRequest &&
      this.refreshSource?.epoch === this.dataService.sessionEpoch &&
      this.bindingMatchesCurrentSession(this.refreshSource?.binding) &&
      this.refreshSource?.accessToken === tokens.accessToken &&
      this.refreshSource.refreshToken === tokens.refreshToken;
  }

  private isRefreshRejection(error: GatewayHttpError): boolean {
    // Routing, parsing and request errors cannot establish revocation. Fail
    // this operation without replay. An incomplete pair is already a 401.
    return error.httpStatus === 401 || error.httpStatus === 403;
  }

  private expireSessionAndThrow(
    error: unknown,
    binding: AuthSessionBinding | null,
    expectedEpoch: number,
  ): Observable<never> {
    if (this.dataService.sessionEpoch !== expectedEpoch || !this.bindingMatchesCurrentSession(binding)) return this.sessionChanged();
    const normalized = this.normalizeError(error);
    return from(this.clearExpiredSession(expectedEpoch,
      error instanceof HttpErrorResponse ? error.status : null, normalized.code, binding)).pipe(
      switchMap(() => throwError(() => normalized)),
    );
  }

  private async clearExpiredSession(expectedEpoch: number, status: number | null, code: string,
    binding: AuthSessionBinding): Promise<void> {
    if (!this.bindingMatchesCurrentSession(binding)) throw this.sessionChangedError();
    if (this.dataService.sessionEpoch !== expectedEpoch) {
      authDiagnostics.record('logout-skipped', status, 'AUTH_SESSION_CHANGED');
      throw this.sessionChangedError();
    }
    authDiagnostics.record('logout-triggered', status, code);
    this.dataService.authDataExpire.next(true);
    if (this.dataService.sessionEpoch !== expectedEpoch || !this.bindingMatchesCurrentSession(binding)) {
      throw this.sessionChangedError();
    }
    await this.dataService.removeAuthData('expired');
    if (!this.isBindingCurrent(binding)) throw this.sessionChangedError();
    if (
      this.dataService.sessionEpoch === expectedEpoch + 1 &&
      !this.dataService.auth
    ) {
      await this.navCtrl.navigateRoot('/login');
    }
  }

  private isBindingCurrent(binding: AuthSessionBinding | null | undefined): binding is AuthSessionBinding {
    return !!binding && isAuthSessionScopeCurrent(binding.scope) && binding.isCurrent();
  }

  private bindingMatchesCurrentSession(binding: AuthSessionBinding | null | undefined): binding is AuthSessionBinding {
    const auth = this.dataService.auth;
    const current = auth ? getAuthSessionBinding(auth) : undefined;
    return this.isBindingCurrent(binding) && this.isBindingCurrent(current) &&
      binding.scope.authority === current.scope.authority && binding.scope.region === current.scope.region;
  }

  private requestMatchesScope(request: HttpRequest<unknown>, binding: AuthSessionBinding): boolean {
    return request.url.startsWith(binding.scope.authority + '/api/') &&
      request.headers.get('x-region') === binding.scope.region;
  }

  private requestScopeIsCurrent(request: HttpRequest<unknown>): boolean {
    const binding = request.context.get(REQUEST_AUTH_BINDING);
    return !binding || request.context.get(REQUEST_AUTH_EPOCH) === this.dataService.sessionEpoch &&
      this.bindingMatchesCurrentSession(binding) && this.requestMatchesScope(request, binding);
  }

  private sessionChangedError(): GatewayHttpError {
    return new GatewayHttpError({ httpStatus: 401, code: 'AUTH_SESSION_CHANGED',
      message: 'The authenticated session scope changed.' });
  }

  private sessionChanged(): Observable<never> {
    authDiagnostics.record('session-retained', null, 'AUTH_SESSION_CHANGED');
    return throwError(() => this.sessionChangedError());
  }

  private normalizeError(error: unknown, request?: HttpRequest<unknown>): GatewayHttpError {
    if (error instanceof GatewayHttpError) return error;
    if (error instanceof TimeoutError) {
      return new GatewayHttpError({
        httpStatus: 0,
        code: 'GATEWAY_TIMEOUT',
        message: 'Gateway request timed out.',
      });
    }
    if (!(error instanceof HttpErrorResponse)) {
      return new GatewayHttpError({
        httpStatus: 0,
        code: 'NETWORK_ERROR',
        message: error instanceof Error ? error.message : 'Network request failed.',
      });
    }

    let payload = error.error;
    if (typeof payload === 'string') {
      try { payload = JSON.parse(payload); } catch { /* Keep plain-text error responses. */ }
    }
    const body = this.isRecord(payload) ? payload : {};
    const responseText = typeof error.error === 'string' ? error.error.trim() : '';
    const codePost = request?.method === 'POST' &&
      (request.url === API.AUTH.EMAIL_CODE || request.url === API.AUTH.PHONE_CODE);
    const codeValue = body['errorCode'] ?? body['code'];
    const messageValue = body['errorMessage'] ?? body['message'];
    const smsInstallationLimit = codePost && request.url === API.AUTH.PHONE_CODE && error.status === 429
      && codeValue === 'COMMON_RATE_LIMITED' && body['scope'] === 'sms_install_day';
    const normalized: NormalizedHttpError = {
      httpStatus: error.status,
      code: codeValue === null || codeValue === undefined || codeValue === ''
        ? 'HTTP_' + error.status
        : String(codeValue),
      message: typeof messageValue === 'string' && messageValue.trim()
        ? messageValue
        : responseText || error.message || 'Gateway request failed.',
      requestId:
        error.headers?.get('X-Request-ID') ||
        (typeof body['requestId'] === 'string' ? body['requestId'] : undefined),
      data: body['data'],
      smsInstallationLimit,
      retryAfterSeconds: codePost
        ? this.parseCodeDelay(error.headers?.getAll('Retry-After'), smsInstallationLimit ? 86400 : 3600)
        : this.parseRetryAfter(error.headers?.get('Retry-After')),
    };
    const result = new GatewayHttpError(normalized);
    if (request?.method === 'GET' && request.url === API.AUTH.ME && error.status === 503) {
      profileRetryWindow(result, request.context.get(REQUEST_AUTH_EPOCH), error);
    }
    return result;
  }

  private isPublic({ url, body }: HttpRequest<unknown>): boolean {
    if (url === API.AUTH.WECHAT_MOBILE_BIND) {
      return this.isRecord(body) && typeof body['pending_ticket'] === 'string'
        && !!body['pending_ticket'].trim();
    }
    return [
      API.AUTH.ALTCHA_CHALLENGE,
      API.AUTH.PHONE_CODE,
      API.AUTH.PHONE_LOGIN,
      API.AUTH.PHONE_COMPLETE,
      API.AUTH.EMAIL_CODE,
      API.AUTH.EMAIL_LOGIN,
      API.AUTH.GITHUB_START,
      API.AUTH.GITHUB_LOGIN,
      API.AUTH.WECHAT_MOBILE_START,
      API.AUTH.WECHAT_MOBILE_LOGIN,
      API.AUTH.WECHAT_MOBILE_COMPLETE,
      API.AUTH.REFRESH,
    ].includes(url as never);
  }

  private isProtected(request: HttpRequest<unknown>): boolean {
    if (this.isPublic(request)) return false;
    const { url } = request;
    return url !== API.FEEDBACK.SUBMIT && url !== API.FEEDBACK.UPLOAD_IMAGE;
  }

  private shouldUseJsonContentType(
    request: HttpRequest<unknown>,
    body: unknown,
  ): boolean {
    return ['POST', 'PUT', 'PATCH', 'DELETE'].includes(request.method) &&
      body !== null &&
      body !== undefined &&
      !(body instanceof FormData) &&
      !(body instanceof Blob) &&
      !(body instanceof ArrayBuffer);
  }

  private stripLegacyAuthBody(body: unknown): unknown {
    if (
      body instanceof FormData ||
      body instanceof Blob ||
      body instanceof ArrayBuffer ||
      ArrayBuffer.isView(body)
    ) {
      return body;
    }
    if (!this.isRecord(body)) return body;
    const clone = { ...body };
    delete clone['uuid'];
    delete clone['token'];
    return clone;
  }

  private createRequestId(): string {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID();
    }
    requestSequence += 1;
    return 'app-' + Date.now().toString(36) + '-' + requestSequence.toString(36);
  }

  private isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
  }

  // The code endpoints expose one decimal delay in seconds, never a date or a list.
  private parseCodeDelay(values: string[] | null | undefined, maximum: number): number | undefined {
    if (values?.length !== 1 || !/^[1-9]\d{0,4}$/.test(values[0])) return undefined;
    const seconds = Number(values[0]);
    return seconds <= maximum ? seconds : undefined;
  }

  private parseRetryAfter(value: string | null | undefined): number | undefined {
    const normalized = value?.trim();
    if (!normalized) return undefined;
    if (/^\d+$/.test(normalized)) {
      const seconds = Number(normalized);
      return Number.isSafeInteger(seconds) ? seconds : undefined;
    }

    const retryAt = Date.parse(normalized);
    if (!Number.isFinite(retryAt)) return undefined;
    return Math.max(0, Math.ceil((retryAt - Date.now()) / 1000));
  }

  private gatewayTimeoutMs(url: string): number {
    if (url === API.INTERFACE_GENERATE) return 55_000;
    if (url === API.INTERFACE_WORKFLOW || url === API.INTERFACE_REFINE) return 420_000;
    return url === API.FEEDBACK.UPLOAD_IMAGE
      ? GATEWAY_UPLOAD_TIMEOUT_MS
      : GATEWAY_REQUEST_TIMEOUT_MS;
  }

  private withGatewayTimeout<T>(
    source: Observable<T>,
    timeoutMs = GATEWAY_REQUEST_TIMEOUT_MS,
  ): Observable<T> {
    return source.pipe(timeout({ each: timeoutMs }));
  }
}
