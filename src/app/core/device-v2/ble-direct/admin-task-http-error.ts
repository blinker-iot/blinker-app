import { HttpErrorResponse } from '@angular/common/http';
import { GatewayHttpError } from '../../model/response.model';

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
