import { feedbackHistoryVersion, recordGenerationOutcome } from '../../feedback/feedback-diagnostics';
import { GenerationInputError } from './interface-generation-error';

// Report the result observed in the editor. Neither an HTTP 200 nor a parsed
// preview alone is a final result. Never store a prompt, identifier or exception.
function classify(error: unknown): string {
  if (error === undefined) return 'SUCCESS';
  if (error instanceof GenerationInputError) return 'INPUT';
  const cause = error as { code?: unknown; name?: unknown; httpStatus?: unknown; status?: unknown } | null;
  if (cause?.name === 'TimeoutError') return 'TIMEOUT';
  const status = cause?.httpStatus ?? cause?.status;
  switch (cause?.code) {
    case 'INTERFACE_AI_CANCELLED': return 'CANCELLED';
    case 'INTERFACE_AI_AUTH_EXPIRED':
    case 'SERVICE_ACCOUNT_DELETED': return 'AUTH';
    case 'INTERFACE_AI_ACCESS_DENIED': return 'ACCESS_DENIED';
    case 'INTERFACE_AI_QUOTA_EXCEEDED': return 'QUOTA_EXCEEDED';
    case 'INVALID_SERVICE_REGION':
    case 'SERVICE_REGION_MISMATCH':
    case 'INTERFACE_AI_REGION_MISMATCH': return 'REGION';
    case 'INTERFACE_AI_REQUEST_PENDING': return 'PENDING';
    case 'INTERFACE_AI_REQUEST_COMPLETED': return 'COMPLETED';
    case 'INTERFACE_AI_REQUEST_CONFLICT': return 'CONFLICT';
    case 'INTERFACE_AI_RATE_LIMIT': return 'RATE_LIMIT';
    case 'INTERFACE_AI_BUSY': return 'BUSY';
    case 'INTERFACE_AI_INCOMPLETE': return 'INCOMPLETE';
    case 'INTERFACE_AI_OUTPUT_TOO_LARGE': return 'TOO_LARGE';
    case 'INTERFACE_AI_INVALID_RESPONSE': return 'INVALID_RESPONSE';
    case 'INTERFACE_AI_INVALID_REQUEST':
    case 'INVALID_REQUEST': return 'INVALID_REQUEST';
    case 'AILY_TIMEOUT':
    case 'GATEWAY_TIMEOUT':
    case 'INTERFACE_AI_TIMEOUT': return 'TIMEOUT';
    case 'NETWORK_ERROR': return 'NETWORK';
    case 'AILY_UNAVAILABLE':
    case 'INTERFACE_AI_UNAVAILABLE': return 'UNAVAILABLE';
  }
  switch (status) {
    case 0: return 'NETWORK';
    case 401: return 'AUTH';
    case 403: return 'REJECTED';
    case 408:
    case 504: return 'TIMEOUT';
    case 429: return 'RATE_LIMIT';
    case 503: return 'UNAVAILABLE';
    default: return 'FAILED';
  }
}

export function generationDiagnostic(mode: 'GENERATE' | 'WORKFLOW' | 'CUSTOM') {
  const version = feedbackHistoryVersion();
  let recorded = false;
  return (error?: unknown) => {
    if (recorded) return;
    recorded = true;
    try {
      recordGenerationOutcome(version, 'AI_' + mode + '_' + classify(error));
    } catch { /* An unusual exception must not change the editor's outcome. */ }
  };
}
