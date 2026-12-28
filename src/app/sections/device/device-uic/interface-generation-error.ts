// Stream events carry codes that also occur at HTTP admission. The workflow
// can fail on a later model call, after an earlier one consumed credits.
class GenerationStreamError extends Error {
  constructor(readonly code: string) { super(code); }
}

// Only locally constructed failures may claim that no request was sent.
export class GenerationInputError extends Error {}

export function isGenerationStreamError(error: unknown): boolean {
  return error instanceof GenerationStreamError;
}

// The NDJSON code is untrusted. Keep provider text out of Error.message
// and do not accept an admission-only error as a model event.
const streamCodes = new Set([
  'INTERFACE_AI_AUTH_EXPIRED', 'INTERFACE_AI_REGION_MISMATCH', 'SERVICE_REGION_MISMATCH',
  'INTERFACE_AI_ACCESS_DENIED', 'INTERFACE_AI_QUOTA_EXCEEDED', 'INTERFACE_AI_REQUEST_PENDING',
  'INTERFACE_AI_REQUEST_COMPLETED', 'INTERFACE_AI_REQUEST_CONFLICT', 'INTERFACE_AI_UNAVAILABLE',
  'INTERFACE_AI_BUSY', 'INTERFACE_AI_RATE_LIMIT', 'INTERFACE_AI_TIMEOUT', 'INTERFACE_AI_INCOMPLETE',
  'INTERFACE_AI_OUTPUT_TOO_LARGE', 'INTERFACE_AI_INVALID_RESPONSE', 'INTERFACE_AI_INVALID_REQUEST',
  'INTERFACE_AI_CANCELLED', 'NETWORK_ERROR', 'GATEWAY_TIMEOUT',
]);

export function interfaceGenerationError(code: unknown): Error & { code: string } {
  const value = typeof code === 'string' && streamCodes.has(code) ? code : 'INTERFACE_AI_GENERATION_FAILED';

  return new GenerationStreamError(value);
}

// Each editor validates the payload for its own mode. Only an error record
// (or the old single gateway envelope) can identify a model-side rejection.
export function readGenerationEvent(line: string, unterminated: boolean, mode: 'custom' | 'component', first: boolean) {
  let event;
  try {
    event = JSON.parse(line);
  } catch {
    throw interfaceGenerationError(unterminated && line.startsWith('{') && !line.endsWith('}')
      ? 'INTERFACE_AI_INCOMPLETE' : 'INTERFACE_AI_INVALID_RESPONSE');
  }
  if (!event || typeof event !== 'object' || Array.isArray(event)
    || (event.mode !== undefined && event.mode !== mode)) throw interfaceGenerationError('INTERFACE_AI_INVALID_RESPONSE');
  if (event.type === 'error' || event.errorCode || event.error || event.success === false
    || (event.status !== undefined && event.status !== 200)
    || (event.code && ![200, '200', '0'].includes(event.code))) {
    if (event.type !== 'error' && (!first || event.type !== undefined)) {
      throw interfaceGenerationError('INTERFACE_AI_INVALID_RESPONSE');
    }
    throw interfaceGenerationError(event.errorCode || event.code);
  }
  return event;
}

const networkMessage = '网络连接中断，生成结果尚未确认。请勿重复生成。';
const timeoutMessage = '等待生成超时，结果尚未确认。请勿重复生成，以免重复消耗额度。';
const unavailableMessage = 'AI 服务暂不可用，请稍后再试或联系服务管理员。';

export function interfaceGenerationErrorMessage(error: unknown): string {
  if (error instanceof GenerationInputError) {
    return '设备能力与当前组件不匹配，本次生成尚未开始。请重新读取设备能力后再生成。';
  }
  const failure = error as { code?: string; name?: string; httpStatus?: number; status?: number } | null;
  const code = failure?.name === 'TimeoutError' ? 'INTERFACE_AI_TIMEOUT' : failure?.code;
  // Only HTTP responses from the gateway's identity check establish that
  // generation never started. A stream error could follow a billable call.
  const status = failure?.httpStatus ?? failure?.status;
  // The Rust gateway also reports upstream model failures over HTTP 502,
  // including auth failures deliberately kept out of the 401 retry path.
  const usageWarning = error instanceof GenerationStreamError || status === 502
    ? '本次生成可能已消耗额度，请勿重复生成。' : '';
  if (status === 400 && code === 'INVALID_SERVICE_REGION') {
    return '当前服务区域无效，本次生成尚未开始。请检查所选服务区域。';
  }
  if (status === 400 && (code === 'INVALID_REQUEST' || code === 'INTERFACE_AI_INVALID_REQUEST')) {
    return '生成请求未通过校验，本次生成尚未开始。请检查输入和所选组件。';
  }
  if (status === 410 && code === 'SERVICE_ACCOUNT_DELETED') {
    return '当前账号不可用，本次生成尚未开始。请确认登录账号。';
  }
  if (code === 'AUTH_TOKEN_INVALID') {
    // The account endpoint uses this code for all upstream 4xx statuses.
    if (status === 403) return '账号验证被拒绝，本次生成尚未开始。请检查当前账号和服务区域。';
    if (status === 429) return '账号验证请求过于频繁，本次生成尚未开始。请稍后再试。';
    if (status === 408 || status === 425) return '暂时无法验证账号，本次生成尚未开始。请稍后再试。';
  }
  if (status === 504 && code === 'AILY_TIMEOUT') {
    return '账号验证超时，本次生成尚未开始。请稍后再试。';
  }
  if (status === 502) {
    switch (code) {
      case 'AILY_IDENTITY_INVALIDATED':
        return '账号状态已变化，本次生成尚未开始。请确认当前账号后再试。';
      case 'AILY_UNAVAILABLE':
      case 'AILY_INVALID_RESPONSE':
      case 'AILY_INVALID_ME_RESPONSE':
        return '账号验证服务暂不可用，本次生成尚未开始。请稍后再试。';
    }
  }

  switch (code) {
    case 'INTERFACE_AI_AUTH_EXPIRED':
      return '登录已失效，请在当前服务区域重新登录。' + usageWarning;
    case 'INTERFACE_AI_REGION_MISMATCH':
    case 'SERVICE_REGION_MISMATCH':
      return '当前服务区域与登录环境不一致，请切换到对应区域并重新登录。' + usageWarning;
    case 'INTERFACE_AI_ACCESS_DENIED':
      return '当前账号无法使用 AI 生成，请核对账号状态和模型使用权限。' + usageWarning;
    case 'INTERFACE_AI_QUOTA_EXCEEDED':
      return '当前账号的 AI 额度不足。请刷新可用额度，核对当前账号的使用上限。' + usageWarning;
    case 'INTERFACE_AI_REQUEST_PENDING':
      return '本次生成结果尚未确认，请勿重复生成，以免重复消耗额度。';
    case 'INTERFACE_AI_REQUEST_COMPLETED':
      return '本次生成已完成，但无法再次获取结果。重新生成可能会再次消耗额度。';
    case 'INTERFACE_AI_REQUEST_CONFLICT':
      return usageWarning ? '生成请求标识与内容不一致。' + usageWarning : '生成请求标识与内容不一致，请刷新后重新发起。';
    case 'INTERFACE_AI_UNAVAILABLE':
      return usageWarning ? 'AI 服务暂不可用。' + usageWarning : unavailableMessage;
    case 'INTERFACE_AI_BUSY':
      return usageWarning ? 'AI 服务正忙。' + usageWarning : 'AI 服务正忙，请稍后再试。';
    case 'INTERFACE_AI_RATE_LIMIT':
      return usageWarning ? '生成请求过于频繁，请先确认上次生成结果。' + usageWarning : '生成请求过于频繁，请等待当前任务结束后再试。';
    case 'INTERFACE_AI_TIMEOUT':
    case 'GATEWAY_TIMEOUT':
      return timeoutMessage;
    case 'INTERFACE_AI_INCOMPLETE':
      return '生成结果未完整返回，本次调用可能已消耗额度。请勿重复生成。';
    case 'INTERFACE_AI_OUTPUT_TOO_LARGE':
      return usageWarning ? '生成内容过长。' + usageWarning : '生成内容过长，请简化需求后重试。';
    case 'INTERFACE_AI_INVALID_RESPONSE':
      return '生成结果未通过校验，本次调用可能已消耗额度。请勿重复生成。';
    case 'INTERFACE_AI_INVALID_REQUEST':
      return '生成请求未通过校验，请检查输入。' + (usageWarning || '若仍失败，请联系服务管理员。');
    case 'NETWORK_ERROR':
      return networkMessage;
    default:
      // Only a structured ACCESS_DENIED establishes an account or model restriction.
      switch (status) {
        case 0: return networkMessage;
        case 401: return '登录已失效，请重新登录后再生成。';
        case 403: return 'AI 生成请求被拒绝，具体原因尚未确认。请联系服务管理员核查。';
        case 408:
        case 504: return timeoutMessage;
        case 429: return '生成请求较多，请稍后再试。';
        case 503: return unavailableMessage;
        default: return '生成未完成，本次调用可能已消耗额度。请勿重复生成。';
      }
  }
}
