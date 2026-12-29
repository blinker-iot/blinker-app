import { isRegionSnapshot, RegionSnapshot } from '../model/region.model';
import { HttpClient, HttpContext, HttpErrorResponse, HttpResponse } from '@angular/common/http';
import { Injectable } from '@angular/core';
import { BehaviorSubject, firstValueFrom, map, NEVER, switchMap, takeUntil, tap, timeout, TimeoutError } from 'rxjs';
import { completeDirectory, receivedDirectory } from '../device-v2/sharing/received-directory';
import { INVENTORY_RECOVERY, profileRetryWindow } from '../injectable/server.interceptor';
import { API } from 'src/app/configs/api.config';
import { sha256 } from '../functions/func';
import {
  AilyResponse,
  BlinkerResponse,
  CurrentUser,
  DeletedAccountResponse,
  DeviceKeyListResponse,
  DeviceKeyLogicalDevice,
  DeviceV2ReceivedDevice,
  DeviceV2ReceivedSharesResponse,
  GatewayHttpError,
} from '../model/response.model';
import { DataService } from './data.service';
import { NoticeService } from './notice.service';

export const ACCOUNT_DELETION_CONFIRMATION = '我确认要注销';

interface SessionFence {
  epoch: number;
}

interface InventoryActivity extends SessionFence {
  authority: string;
  pending?: () => boolean;
  appliedAt?: number;
  recovering?: boolean;
  gap?: { source: 'regions' | 'received' | 'both' | 'startup'; retryable: boolean; cause: unknown };
}

function transientReadError(error: unknown): boolean {
  if (error instanceof HttpErrorResponse) {
    return !error.headers.has('Retry-After') && [0, 408, 502, 503, 504].includes(error.status);
  }
  if (error instanceof GatewayHttpError) {
    return error.retryAfterSeconds == null && [0, 408, 502, 503, 504].includes(error.httpStatus);
  }
  return error instanceof TimeoutError;
}

@Injectable({ providedIn: 'root' })
export class UserService {
  private inventoryRequest = 0;
  private lastInventory?: InventoryActivity;
  get avatarUploadConfigured(): boolean {
    return API.USER.UPLOAD_AVATAR.trim().length > 0;
  }

  get uuid() {
    return this.dataService.auth?.uuid ?? null;
  }

  get token() {
    return this.dataService.auth?.token ?? null;
  }

  constructor(
    private http: HttpClient,
    private dataService: DataService,
    private noticeService: NoticeService,
  ) {}

  async getAllInfo(mode: 'interactive' | 'startup' = 'interactive'): Promise<boolean> {
    return this.loadInventory(mode);
  }

  forgetOwnedDevice(deviceId: string): void {
    // Invalidate reads started before DELETE, including outstanding retries,
    // before notifying listeners. A later fresh inventory can still rebind.
    ++this.inventoryRequest;
    this.lastInventory = undefined;
    this.dataService.forgetOwnedDevice(deviceId);
  }

  // A device can be added on another phone while this WebView stays alive.
  // Never supersede a manual pull, startup or a post-enrollment refresh.
  async refreshInventoryOnReturn(current: () => boolean): Promise<boolean> {
    const last = this.lastInventory;
    if (!current() || !this.dataService.auth?.uuid || !this.dataService.auth.accessToken) return false;
    if (last && last.epoch === this.dataService.sessionEpoch && last.authority === API.BASE_URL) {
      if (last.pending?.()) return false;
      if (last.appliedAt !== undefined) {
        const age = Date.now() - last.appliedAt;
        if (age >= 0 && age < 30_000) return false;
      }
    }
    // Leaving home invalidated the startup timer's visit. Let this return
    // consume its one longer recovery before a normal read replaces the gap.
    const gap = this.inventoryGap;
    if (gap?.source === 'startup' && gap.retryable) return this.recoverInventoryGap(gap.cause, current);
    return this.loadInventory('interactive', current);
  }

  get inventoryGap() {
    const last = this.lastInventory;
    if (!last?.gap || !this.sessionMatches(last) || last.authority !== API.BASE_URL) return;
    const cause = last.gap.source === 'startup'
      ? this.dataService.userLoadError.value ?? this.dataService.deviceLoadError.value
      : this.dataService.configLoadError.value;
    return last.gap.cause === cause ? last.gap : undefined;
  }

  // A fresh ownership snapshot must accompany any restored grants. Reuse the
  // quiet, fenced directory read, never carry forward an old grant while waiting.
  async recoverInventoryGap(cause: unknown, current: () => boolean): Promise<boolean> {
    const gap = this.inventoryGap;
    if (!gap?.retryable || gap.cause !== cause || this.lastInventory?.pending?.() ||
      !this.dataService.auth?.uuid || !this.dataService.auth.accessToken ||
      !current()) return false;
    if (gap.source !== 'startup' && (this.dataService.deviceLoadError.value || this.dataService.userLoadError.value)) return false;
    return this.loadInventory(gap.source === 'startup' ? 'startup' : 'interactive', current, true);
  }

  private async loadInventory(mode: 'interactive' | 'startup', current?: () => boolean,
    recovering = false): Promise<boolean> {
    const session = this.captureSession();
    if (!session) return false;
    const activity: InventoryActivity = {
      ...session, authority: API.BASE_URL, pending: current ?? (() => true), recovering,
    };
    this.lastInventory = activity;
    try {
      const loaded = await this.fetchInventory(++this.inventoryRequest, activity, mode, current);
      if (loaded && !this.dataService.deviceLoadError.value && !this.dataService.configLoadError.value) {
        activity.appliedAt = Date.now();
      }
      return loaded;
    } finally {
      activity.pending = undefined;
    }
  }

  private async fetchInventory(request: number, session: InventoryActivity,
    mode: 'interactive' | 'startup', current?: () => boolean): Promise<boolean> {
    const receivedAtStart = this.dataService.share?.received;
    const authority = session.authority;
    if (!current) this.resetInventoryErrors();

    // Restored cards are usable while startup runs in the background. A cold
    // WebView can spend more than 8s on its first preflight and 401 alone.
    // Keep the first empty-home attempt and manual reload at eight seconds.
    // The single quiet recovery leaves the reload button available, so it can
    // use the same grace as a startup with restored cards.
    const backgroundStartup = mode === 'startup' && (session.recovering || this.dataService.device?.list?.length);
    const attemptMs = backgroundStartup ? 15_000 : 8_000;
    const read = <T>(url: string, decode?: (response: HttpResponse<T>) => T) =>
      this.readInventory<T>(url, session, request, attemptMs, decode);
    const [userResult, deviceResult, receivedResult, regionResult] = await Promise.allSettled([
      read<AilyResponse<CurrentUser>>(API.AUTH.ME),
      read<DeviceKeyListResponse>(API.DEVICE_V2.LIST, completeDirectory),
      read<DeviceV2ReceivedSharesResponse>(API.DEVICE_V2.RECEIVED_SHARES, response =>
        ({ status: 200, data: { devices: receivedDirectory(response) } })),
      read<AilyResponse<RegionSnapshot>>(API.ACCOUNT.REGIONS),
    ]);
    if (!this.sessionMatches(session) || request !== this.inventoryRequest || API.BASE_URL !== authority) return false;
    if (current) {
      // A quiet refresh must not change the logged-in identity, dismiss a
      // different page's spinner or overwrite a card being edited.
      if (!current() || (userResult.status === 'fulfilled'
        && userResult.value?.data?.id !== this.dataService.auth?.uuid)) return false;
      this.resetInventoryErrors();
    }

    const deletedAccountError =
      userResult.status === 'rejected' &&
      this.isServiceAccountDeletedError(userResult.reason)
        ? userResult.reason
        : deviceResult.status === 'rejected' &&
            this.isServiceAccountDeletedError(deviceResult.reason)
          ? deviceResult.reason
          : receivedResult.status === 'rejected' &&
              this.isServiceAccountDeletedError(receivedResult.reason)
            ? receivedResult.reason
          : null;
    if (deletedAccountError) {
      this.dataService.userLoadError.next(deletedAccountError);
      if (!current) await this.noticeService.hideLoading();
      return false;
    }

    // A cold WebView can time out on the whole first batch. Offer one quiet
    // retry only if every failure is transient. Never retry a partial grant,
    // an authorization error or a response asking the client to wait.
    if (mode === 'startup' && !current && !session.recovering &&
        (userResult.status === 'rejected' || deviceResult.status === 'rejected') &&
        (userResult.status === 'rejected' || userResult.value?.data?.id === this.dataService.auth?.uuid) &&
        (regionResult.status === 'rejected' || isRegionSnapshot(regionResult.value?.data)) &&
        [userResult, deviceResult, receivedResult, regionResult].every(
          result => result.status === 'fulfilled' || transientReadError(result.reason))) {
      const cause = userResult.status === 'rejected' ? userResult.reason
        : deviceResult.status === 'rejected' ? deviceResult.reason : undefined;
      if (cause) session.gap = { source: 'startup', cause, retryable: true };
    }

    if (userResult.status === 'rejected' || !userResult.value?.data?.id) {
      this.dataService.userLoadError.next(
        userResult.status === 'rejected'
          ? userResult.reason
          : new Error('The current-user response is incomplete.'),
      );
      if (!current) await this.noticeService.hideLoading();
      return false;
    }

    const configFailure = (source: 'regions' | 'received', cause: unknown) => {
      const prior = session.gap;
      if (prior?.source !== 'startup') session.gap = {
        source: prior ? 'both' : source, cause,
        retryable: !session.recovering && !this.dataService.deviceLoadError.value &&
          (!prior || prior.retryable) && transientReadError(cause),
      };
      this.dataService.configLoadError.next(cause);
    };
    const applyRegions = () => {
      if (regionResult.status === 'fulfilled' && isRegionSnapshot(regionResult.value?.data)) {
        this.dataService.loadRegions(regionResult.value.data);
      } else {
        configFailure('regions', regionResult.status === 'rejected'
          ? regionResult.reason : new Error('The region response is invalid.'));
      }
    };

    let devices: DeviceKeyLogicalDevice[];
    if (
      deviceResult.status === 'fulfilled'
      && Array.isArray(deviceResult.value?.data?.devices)
    ) {
      devices = deviceResult.value.data.devices;
    } else {
      this.dataService.deviceLoadError.next(
        deviceResult.status === 'rejected'
          ? deviceResult.reason
          : new Error('The device-list response is invalid.'),
      );
      this.dataService.loadGatewayUser(userResult.value.data);
      if (receivedResult.status === 'fulfilled' && receivedAtStart === this.dataService.share?.received
        && this.sessionMatches(session) && request === this.inventoryRequest && API.BASE_URL === authority
        && this.dataService.auth?.uuid === userResult.value.data.id) {
        this.dataService.reconcileExistingShares(receivedResult.value.data.devices);
      }
      applyRegions();
      this.dataService.initCompleted.next(true);
      if (!current) await this.noticeService.hideLoading();
      return true;
    }

    let received: DeviceV2ReceivedDevice[] = [];
    if (receivedResult.status === 'fulfilled'
      && Array.isArray(receivedResult.value?.data?.devices)) {
      received = receivedResult.value.data.devices;
    } else {
      configFailure('received', receivedResult.status === 'rejected'
          ? receivedResult.reason
          : new Error('The received-share response is invalid.'),
      );
    }

    if (!this.sessionMatches(session) || request !== this.inventoryRequest || API.BASE_URL !== authority) return false;
    // A share refresh or leave may have settled while the other GETs were
    // pending. Only reuse that more recent list for the very same principal.
    const latest = this.dataService.share?.received;
    if (latest && receivedAtStart !== latest && this.dataService.auth?.uuid === userResult.value.data.id) {
      received = latest;
    }
    this.dataService.loadGatewayData(userResult.value.data, devices, received, receivedResult.status === 'fulfilled');
    applyRegions();
    if (!current) await this.noticeService.hideLoading();
    return true;
  }

  private resetInventoryErrors(): void {
    this.dataService.userLoadError.next(null);
    this.dataService.deviceLoadError.next(null);
    this.dataService.configLoadError.next(null);
  }

  private readInventory<T>(
    url: string, session: InventoryActivity, request: number, attemptMs: number,
    decode?: (response: HttpResponse<T>) => T,
  ): Promise<T> {
    const budget = new BehaviorSubject(attemptMs);
    const context = new HttpContext().set(INVENTORY_RECOVERY, {
      renewing: () => budget.next(30_000),
      beginRetry: () => {
        if (request !== this.inventoryRequest || !this.sessionMatches(session)
          || API.BASE_URL !== session.authority || !session.pending?.()) return false;
        budget.next(attemptMs);
        return true;
      },
    });
    // Reset only this request's timer on a phase change. A timeout still
    // unsubscribes the GET and yields TimeoutError to the per-source handler.
    const deadline = budget.pipe(switchMap(first => NEVER.pipe(timeout({ first }))));
    const source = decode
      ? this.http.get<T>(url, { context, observe: 'response' }).pipe(map(decode))
      : this.http.get<T>(url, { context });
    // The interceptor normally stamps this first. Also cover raw HTTP errors
    // here, before Promise.allSettled waits for the rest of the inventory.
    const timed = source.pipe(takeUntil(deadline));
    return firstValueFrom(url === API.AUTH.ME
      ? timed.pipe(tap({ error: cause => profileRetryWindow(cause, session.epoch) }))
      : timed);
  }

  getUserInfo(): Promise<boolean> {
    return this.getAllInfo();
  }

  getDeviceInfo(): Promise<boolean> {
    return this.getAllInfo();
  }

  async requestEmailChangeCode(email: string, target?: 'new' | 'current'): Promise<void> {
    const session = this.requireSession();
    const response = await firstValueFrom(
      this.http.post<AilyResponse<null>>(API.AUTH.EMAIL_CHANGE_CODE, {
        new_email: email,
        ...(target ? { target } : {}),
      }),
    );
    this.assertSessionMatches(session);
    if (response?.status !== 200) throw new Error('The email-change code request failed.');
  }

  async bindEmail(email: string, code: string, currentEmailCode?: string): Promise<void> {
    const session = this.requireSession();
    const response = await firstValueFrom(
      this.http.post<AilyResponse<{ email: string }>>(API.AUTH.EMAIL_CHANGE, {
        new_email: email,
        code,
        ...(currentEmailCode ? { current_email_code: currentEmailCode } : {}),
      }),
    );
    this.assertSessionMatches(session);
    if (response?.status !== 200 || !response.data?.email?.trim()) {
      throw new Error('The email-change response is invalid.');
    }
  }

  saveUserConfig(userConfig): Promise<boolean> {
    return firstValueFrom(
      this.http.post<BlinkerResponse>(API.USER.SAVE_CONFIG, {
        uuid: this.uuid,
        token: this.token,
        userConf: JSON.stringify(userConfig),
      }),
    )
      .then((response) => response.message === 1000)
      .catch(this.handleError);
  }

  changePassword(oldPassword, newPassword): Promise<boolean> {
    return firstValueFrom(
      this.http.get<BlinkerResponse>(API.USER.CHANGE_PASSWORD, {
        params: {
          uuid: this.uuid,
          token: this.token,
          oldPassword: sha256(oldPassword),
          newPassword: sha256(newPassword),
        },
      }),
    )
      .then((response) => response.message === 1000)
      .catch(this.handleError);
  }

  changeProfile(Newusername): Promise<any> {
    return firstValueFrom(
      this.http.get<BlinkerResponse>(API.USER.CHANGE_PROFILE, {
        params: {
          uuid: this.uuid,
          token: this.token,
          username: Newusername,
        },
      }),
    )
      .then((response) => response.message === 1000)
      .catch(this.handleError);
  }

  uploadAvatar(newAvatar: Blob): Promise<boolean> {
    if (!this.avatarUploadConfigured) return Promise.resolve(false);

    const formData = new FormData();
    const filename = newAvatar instanceof File ? newAvatar.name : 'avatar.webp';
    formData.append('file', newAvatar, filename);
    formData.append('uuid', this.uuid);
    formData.append('token', this.token);
    return firstValueFrom(
      this.http.post<BlinkerResponse>(API.USER.UPLOAD_AVATAR, formData),
    )
      .then((response) => response.message === 1000)
      .catch(this.handleError);
  }

  async cancelBlinkerAccount(confirmation: string): Promise<DeletedAccountResponse> {
    const session = this.requireSession();
    if (confirmation !== ACCOUNT_DELETION_CONFIRMATION) {
      throw new GatewayHttpError({
        httpStatus: 400,
        code: 'ACCOUNT_DELETION_CONFIRMATION_INVALID',
        message: 'Account deletion requires the exact confirmation text.',
      });
    }
    const response = await firstValueFrom(
      this.http.delete<DeletedAccountResponse>(API.ACCOUNT.ROOT, {
        body: { confirmation },
        observe: 'response',
      }),
    );
    this.assertSessionMatches(session);
    if (
      response.status !== 200
      || response.body?.account?.status !== 'deleted'
    ) {
      throw this.invalidAccountDeletionResponse();
    }
    return response.body;
  }

  cancelAccount(password): Promise<boolean> {
    return firstValueFrom(
      this.http.get<BlinkerResponse>(API.USER.CANCEL_ACCOUNT, {
        params: {
          uuid: this.uuid,
          token: this.token,
          password: sha256(password),
        },
      }),
    )
      .then((response) => response.message === 1000)
      .catch(this.handleError);
  }

  handleError(error: any): boolean {
    console.error('An error occurred', error);
    return false;
  }

  private captureSession(): SessionFence | null {
    const auth = this.dataService.auth;
    return auth
      ? { epoch: this.dataService.sessionEpoch }
      : null;
  }

  private sessionMatches(session: SessionFence): boolean {
    const auth = this.dataService.auth;
    return !!auth && this.dataService.sessionEpoch === session.epoch;
  }

  private requireSession(): SessionFence {
    const session = this.captureSession();
    if (!session) {
      throw new GatewayHttpError({
        httpStatus: 401,
        code: 'AUTH_TOKEN_MISSING',
        message: 'An authenticated session is required.',
      });
    }
    return session;
  }

  private assertSessionMatches(session: SessionFence): void {
    if (this.sessionMatches(session)) return;
    throw new GatewayHttpError({
      httpStatus: 401,
      code: 'AUTH_SESSION_CHANGED',
      message: 'The authenticated session changed during the request.',
    });
  }

  private invalidAccountDeletionResponse(): GatewayHttpError {
    return new GatewayHttpError({
      httpStatus: 502,
      code: 'ACCOUNT_DELETION_RESPONSE_INVALID',
      message: 'The account-deletion response is invalid.',
    });
  }

  private isServiceAccountDeletedError(error: unknown): boolean {
    if (error instanceof GatewayHttpError) {
      return (
        error.httpStatus === 410 && error.code === 'SERVICE_ACCOUNT_DELETED'
      );
    }
    if (!(error instanceof HttpErrorResponse)) return false;
    const body = error.error as
      | { code?: unknown; errorCode?: unknown }
      | null
      | undefined;
    return (
      error.status === 410 &&
      (body?.errorCode === 'SERVICE_ACCOUNT_DELETED' ||
        body?.code === 'SERVICE_ACCOUNT_DELETED')
    );
  }

}
