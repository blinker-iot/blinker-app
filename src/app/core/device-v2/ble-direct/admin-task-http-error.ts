import { HttpErrorResponse } from '@angular/common/http';
import { GatewayHttpError } from '../../model/response.model';

function ownField(value: object, key: string): unknown {
  const field = Object.getOwnPropertyDescriptor(value, key);
  return field?.enumerable && Object.prototype.hasOwnProperty.call(field, 'value') ? field.value : undefined;
}

// Both the interceptor's normalized error and the raw Gateway envelope are in
// use. Only the caller's exact endpoint/status combinations are public.
export function adminTaskHttpCode(error: unknown, status: 409 | 429): string | undefined {
  try {
    let code: unknown;
    if (error instanceof GatewayHttpError) {
      if (ownField(error, 'httpStatus') !== status || ownField(error, 'data') !== null) return;
      code = ownField(error, 'code');
    } else {
      if (!(error instanceof HttpErrorResponse) || ownField(error, 'status') !== status) return;
      const body = ownField(error, 'error');
      if (!body || typeof body !== 'object' || ![Object.prototype, null].includes(Object.getPrototypeOf(body))
        || Reflect.ownKeys(body).length !== 3 || ownField(body, 'status') !== status || ownField(body, 'data') !== null) return;
      code = ownField(body, 'errorCode');
    }
    return typeof code === 'string' ? code : undefined;
  } catch { return; }
}

// A missing route and an inaccessible device may both return 404. This is
// only a diagnostic for the user, never evidence that a new grant is needed.
export function adminTaskEndpointUnavailable(error: unknown): boolean {
  try {
    const key = error instanceof GatewayHttpError ? 'httpStatus'
      : error instanceof HttpErrorResponse ? 'status' : undefined;
    if (!key) return false;
    const status = Object.getOwnPropertyDescriptor(error as object, key)?.value;
    return status === 404 || status === 405 || status === 501;
  } catch { return false; }
}
