import type { FeedbackDiagnosticSnapshot } from './feedback-diagnostics-contract.js';

const labels = new Map<string, string>([
  ['SUCCESS', '已收到完整结果'], ['CANCELLED', '已停止等待，服务端结果未知'],
  ['INPUT', '本机准备失败，未发出请求'], ['ACCESS_DENIED', '账号或模型权限受限'],
  ['QUOTA_EXCEEDED', 'AI 可用额度不足'], ['REGION', '服务区域不匹配'],
  ['AUTH', '账号验证失败'], ['RATE_LIMIT', '请求过于频繁'], ['BUSY', '服务繁忙'],
  ['PENDING', '上次请求结果待确认'], ['COMPLETED', '此前已生成，无法重复获取'],
  ['CONFLICT', '请求标识与内容不一致'], ['TIMEOUT', '等待超时'],
  ['NETWORK', '网络连接异常'], ['INCOMPLETE', '生成结果未完整返回'],
  ['INVALID_RESPONSE', '生成结果未通过校验'], ['INVALID_REQUEST', '请求格式未通过校验'],
  ['TOO_LARGE', '生成内容过长'], ['UNAVAILABLE', '服务暂不可用'],
  ['REJECTED', '请求被拒绝，具体原因未知'], ['FAILED', '生成未完成，具体原因未知'],
]);

export function latestGeneration(snapshot?: FeedbackDiagnosticSnapshot | null) {
  if (!snapshot) return;
  for (let i = snapshot.events.length - 1; i >= 0; i--) {
    const event = snapshot.events[i];
    if (event.kind !== 'ai') continue;
    const parts = /^AI_(GENERATE|WORKFLOW|CUSTOM)_([A-Z_]+)$/.exec(event.code);
    const result = parts && labels.get(parts[2]);
    if (!result) return;
    const mode = parts[1] === 'CUSTOM' ? '自定义面板' : parts[1] === 'WORKFLOW' ? '组件编排' : '组件生成';
    const time = new Date(event.at);
    const clock = [time.getHours(), time.getMinutes(), time.getSeconds()].map(n => String(n).padStart(2, '0')).join(':');
    return { mode, clock, result };
  }
  return;
}
