import { TimeoutError } from 'rxjs';

// A missing response does not establish whether the server persisted a layout.
// Make callers obtain a fresh revision instead of offering a second write.
export function panelWriteUnconfirmed(error: unknown): boolean {
  if (error instanceof TimeoutError) return true;
  const http = error as { httpStatus?: unknown; status?: unknown } | null;
  const status = http?.httpStatus ?? http?.status;
  return typeof status === 'number' && (status === 0 || status === 408 || (status >= 500 && status < 600));
}
