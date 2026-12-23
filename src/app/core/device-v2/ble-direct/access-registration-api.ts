import { HttpClient, HttpContext, HttpErrorResponse } from '@angular/common/http';
import { firstValueFrom, fromEvent, takeUntil, timeout } from 'rxjs';
import { API } from '../../../configs/api.config';
import { GATEWAY_NO_AUTH_REPLAY, GATEWAY_PRESERVE_CONFLICT } from '../../injectable/server.interceptor';
import { GatewayHttpError } from '../../model/response.model';
import { AccessRegistrationIntent, AccessRegistrationRootContext,
  accessRegistrationRootJson, accessRegistrationRootTuple,
  validateAccessRegistrationIntent, validateAccessRegistrationRoot } from './access-registration-contract';
import { base64UrlDecode } from './wire';

export interface AccessRegistrationRequest {
  requestId: string;
  sourceLogicalDeviceId: string;
  targetProduct: 'ble_direct';
  name: string;
  expectedRoot: AccessRegistrationRootContext;
}
export interface AccessRegistrationApi {
  prepare(request: AccessRegistrationRequest, signal: AbortSignal): Promise<AccessRegistrationIntent>;
  read(intentId: string, signal: AbortSignal): Promise<AccessRegistrationIntent>;
  commit(intent: AccessRegistrationIntent, commitId: string, confirmationDigest: string, signal: AbortSignal): Promise<AccessRegistrationIntent>;
  cancel(intentId: string, signal: AbortSignal): Promise<AccessRegistrationIntent>;
}

export class HttpAccessRegistrationApi implements AccessRegistrationApi {
  constructor(private readonly http: HttpClient) {}
  async prepare(request: AccessRegistrationRequest, signal: AbortSignal): Promise<AccessRegistrationIntent> {
    nonzero(request.requestId, 16); validateAccessRegistrationRoot(request.expectedRoot);
    if (request.targetProduct !== 'ble_direct' || !request.name.trim() || request.name.trim() !== request.name)
      throw Error('ACCESS_REGISTRATION_REQUEST_INVALID');
    const value = await this.request('POST', API.DEVICE_V2.ACCESS_REGISTRATION_INTENTS, {
      requestId: request.requestId, sourceLogicalDeviceId: request.sourceLogicalDeviceId,
      targetProduct: request.targetProduct, name: request.name, expectedRoot: accessRegistrationRootJson(request.expectedRoot),
    }, signal);
    if (value.intentId !== request.requestId || value.sourceLogicalDeviceId !== request.sourceLogicalDeviceId
      || JSON.stringify(accessRegistrationRootTuple(value.expectedRoot)) !== JSON.stringify(accessRegistrationRootTuple(request.expectedRoot))) throw Error('ACCESS_REGISTRATION_RESPONSE_CONTEXT_INVALID');
    return value;
  }
  async read(intentId: string, signal: AbortSignal): Promise<AccessRegistrationIntent> {
    nonzero(intentId, 16);
    const value = await this.request('GET', API.DEVICE_V2.ACCESS_REGISTRATION_INTENT(intentId), undefined, signal);
    if (value.intentId !== intentId) throw Error('ACCESS_REGISTRATION_RESPONSE_CONTEXT_INVALID');
    return value;
  }
  async commit(intent: AccessRegistrationIntent, commitId: string, confirmationDigest: string, signal: AbortSignal): Promise<AccessRegistrationIntent> {
    validateAccessRegistrationIntent(intent); nonzero(commitId, 16); nonzero(confirmationDigest, 32);
    const value = await this.request('POST', API.DEVICE_V2.ACCESS_REGISTRATION_COMMIT(intent.intentId),
      { commitId, method2Confirmed: true, clientNonce: intent.clientNonce, confirmationDigest }, signal);
    if (!sameIntent(intent, value) || value.state !== 'committed') throw Error('ACCESS_REGISTRATION_RESPONSE_CONTEXT_INVALID');
    return value;
  }
  async cancel(intentId: string, signal: AbortSignal): Promise<AccessRegistrationIntent> {
    nonzero(intentId, 16);
    const value = await this.request('POST', API.DEVICE_V2.ACCESS_REGISTRATION_CANCEL(intentId), {}, signal);
    if (value.intentId !== intentId || !['cancelled', 'expired', 'invalidated'].includes(value.state))
      throw Error('ACCESS_REGISTRATION_RESPONSE_CONTEXT_INVALID');
    return value;
  }
  private async request(method: 'GET' | 'POST', url: string, body: unknown, signal: AbortSignal): Promise<AccessRegistrationIntent> {
    check(signal);
    const prepare = method === 'POST' && url === API.DEVICE_V2.ACCESS_REGISTRATION_INTENTS;
    const context = new HttpContext().set(GATEWAY_NO_AUTH_REPLAY, true);
    if (prepare) context.set(GATEWAY_PRESERVE_CONFLICT, true);
    const response = await firstValueFrom(this.http.request<{ status: number; data: AccessRegistrationIntent }>(method, url, {
      body, observe: 'response', context,
    }).pipe(timeout(15000), takeUntil(fromEvent(signal, 'abort')))).catch((error: unknown) => {
      if (!prepare) throw error;
      check(signal);
      throw prepareFailure(error, url);
    });
    check(signal);
    if (![200, 201].includes(response.status) || response.body?.status !== response.status
      || !response.headers.get('Cache-Control')?.toLowerCase().split(',').some(value => value.trim() === 'no-store'))
      throw Error('ACCESS_REGISTRATION_RESPONSE_INVALID');
    validateAccessRegistrationIntent(response.body.data);
    return response.body.data;
  }
}

// Node and Rust both return these four fields. The common error normalizer
// accepts aliases and stringifies arrays, which could wrongly retire a request.
function prepareFailure(error: unknown, url: string): unknown {
  const invalid = () => Error('ACCESS_REGISTRATION_RESPONSE_INVALID');
  if (error instanceof GatewayHttpError && error.httpStatus === 409) return invalid();
  if (!(error instanceof HttpErrorResponse) || error.status !== 409) return error;
  const body: unknown = error.error;
  if (error.redirected || (error.url !== null && error.url !== url)
    || !error.headers.get('Cache-Control')?.toLowerCase().split(',').some(item => item.trim() === 'no-store')
    || !body || typeof body !== 'object' || ![Object.prototype, null].includes(Object.getPrototypeOf(body))
    || Reflect.ownKeys(body).length !== 4) return invalid();
  const field = (name: string) => Object.getOwnPropertyDescriptor(body, name)?.value;
  const code: unknown = field('errorCode'), message: unknown = field('errorMessage');
  if (field('status') !== 409 || field('data') !== null || typeof code !== 'string' || typeof message !== 'string')
    return invalid();
  return new GatewayHttpError({ httpStatus: 409, code, message, data: null });
}

export function sameIntent(expected: AccessRegistrationIntent, actual: AccessRegistrationIntent): boolean {
  return expected.intentId === actual.intentId && expected.sourceLogicalDeviceId === actual.sourceLogicalDeviceId
    && expected.targetLogicalDeviceId === actual.targetLogicalDeviceId && expected.rootBindingId === actual.rootBindingId
    && expected.bindingRevision === actual.bindingRevision && expected.clientNonce === actual.clientNonce
    && expected.registrationProduct === actual.registrationProduct
    && JSON.stringify(accessRegistrationRootTuple(expected.expectedRoot)) === JSON.stringify(accessRegistrationRootTuple(actual.expectedRoot));
}
function nonzero(value: string, length: number): void {
  if (!base64UrlDecode(value, length).some(Boolean)) throw Error('ACCESS_REGISTRATION_REQUEST_INVALID');
}
function check(signal: AbortSignal): void {
  if (signal.aborted) throw signal.reason ?? Error('ACCESS_REGISTRATION_CANCELLED');
}
