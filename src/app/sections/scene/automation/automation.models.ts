import { AutomationCondition, AutomationEndpoint, AutomationExecution, AutomationRule, AutomationScalarType,
  AutomationStatus, automationErrorCode, automationTargetValue } from '../../../core/device-v2/automation/contract';
import { DeviceV2Manifest } from '../../../core/protocol/device-v2/types';
import { capabilityDisplayName, deviceDisplayName } from '../../../core/device-v2/display-metadata';
import { historyReading } from '../../../core/device-v2/state-history';
export interface AutomationChoice { id: string; label: string; endpoint: AutomationEndpoint; source: boolean; target: boolean;
  minimum?: number; maximum?: number; step?: number; }
export interface AutomationCapabilityGuidance {
  deviceId: string; name: string; reason: 'ready' | 'manifest-missing' | 'capabilities-missing' | 'unsupported';
  source: boolean; target: boolean; description: string;
}
const scalarTypes: readonly AutomationScalarType[] = ['boolean', 'int32', 'uint32', 'float32', 'float64'];
function unsupportedDeviceReason(device: any): string | undefined {
  if (device?.config?.isPreview) return '预览设备尚未认领，不能管理自动化。';
  if (device?.config?.isShared) return '分享设备的权限不包含自动化管理。';
  if (device?.config?.disabled) return '设备已停用，暂不能参与自动化。';
  if (device?.gatewayRouted) return '网关子设备的自动化暂未开放。';
  if (device?.deviceType === 'edge-hub') return '网关设备的自动化暂未开放。';
  if (device?.deviceType === 'ble') return 'BLE 设备的自动化暂未开放。';
  if (device?.config?.mode !== 'bbp2') return '此设备未使用当前通信协议，暂不支持自动化。';
  if (device?.deviceType !== 'diy') return '目前仅支持所属账号的普通 WiFi 设备。';
  return undefined;
}
export function automationDeviceName(devices: Record<string, any>, deviceId: string): string {
  const index = Object.keys(devices || {}).sort().indexOf(deviceId);
  return deviceDisplayName(devices?.[deviceId], index < 0 ? '设备不在当前列表' : `未命名设备 ${index + 1}`);
}
export function automationChoices(devices: Record<string, any>, manifest: (id: string) => DeviceV2Manifest | undefined): AutomationChoice[] {
  const choices: AutomationChoice[] = [];
  for (const [deviceId, device] of Object.entries(devices || {})) {
    if (unsupportedDeviceReason(device)) continue;
    const m = manifest(deviceId); if (!m) continue;
    for (const field of m.fields) {
      if (!Number.isInteger(field.type) || field.type < 0 || field.type >= scalarTypes.length) continue;
      const valueType = scalarTypes[field.type];
      if (field.kind !== 0 || !valueType) continue;
      const source = (field.access & 5) === 5, target = ['boolean', 'uint32'].includes(valueType) && (field.access & 2) === 2;
      if (source || target) choices.push({ id: `${deviceId}:${field.id}`,
        label: `${automationDeviceName(devices, deviceId)} · ${capabilityDisplayName(device, field)}`,
        endpoint: { deviceId, key: field.key, fingerprint: m.fingerprint, valueType }, source, target,
        ...(valueType !== 'boolean' && field.constraints ? { minimum: field.constraints.minimum, maximum: field.constraints.maximum,
          step: field.constraints.step } : {}) });
    }
  }
  return choices; // Cached selection only. Gateway rechecks live permissions and capabilities.
}
// Explain the existing cache selection; never discover, connect or grant access.
export function automationCapabilityGuidance(devices: Record<string, any>, manifest: (id: string) => DeviceV2Manifest | undefined): AutomationCapabilityGuidance[] {
  return Object.entries(devices || {}).map<AutomationCapabilityGuidance>(([deviceId, device]) => {
    const name = automationDeviceName(devices, deviceId), unsupported = unsupportedDeviceReason(device);
    if (unsupported) return { deviceId, name, reason: 'unsupported', source: false, target: false, description: unsupported };
    const m = manifest(deviceId);
    if (!m) return { deviceId, name, reason: 'manifest-missing', source: false, target: false,
      description: '尚未取得设备能力。请打开控制页，连接并读取能力后返回。' };
    const choices = automationChoices({ [deviceId]: device }, () => m);
    const source = choices.some(choice => choice.source), target = choices.some(choice => choice.target);
    const description = [!source && '没有可读取并通知变化的开关或数值条件',
      !target && '没有可写的开关或非负整数动作'].filter(Boolean).join('；');
    return { deviceId, name, reason: source && target ? 'ready' : 'capabilities-missing', source, target,
      description: description ? `${description}。已取得能力，打开控制页不会自动补出固件未提供的属性。` : '已取得可用条件与动作能力。' };
  });
}
export function automationChoiceValue(choice: Pick<AutomationChoice, 'endpoint' | 'minimum' | 'maximum' | 'step'>, input: unknown): boolean | number {
  // Form text is converted here, never by the persisted management contract.
  const raw = choice.endpoint.valueType === 'uint32' && typeof input === 'string' && /^[0-9]+$/.test(input)
    ? Number(input) : input;
  const value = automationTargetValue(choice.endpoint.valueType, raw);
  if (typeof value === 'number' && ((choice.minimum !== undefined && value < choice.minimum)
    || (choice.maximum !== undefined && value > choice.maximum)
    || (choice.step !== undefined && (value - (choice.minimum ?? 0)) % choice.step !== 0))) throw new Error('AUTOMATION_INVALID_INPUT');
  return value;
}
// First binary32 sample inside the manifest limit. The nearest sample may be
// outside it, including when a tiny negative limit rounds to negative zero.
function float32Limit(limit: number, lower: boolean): number {
  const value = new Float32Array([limit]);
  if (lower ? value[0] < limit : value[0] > limit) {
    const bits = new Uint32Array(value.buffer);
    bits[0] += (limit > 0) === lower ? 1 : -1;
  }
  return value[0];
}

export function automationRangeError(source: AutomationEndpoint, condition: AutomationRule['condition'],
  choices: readonly AutomationChoice[]): string {
  if (condition === 'rising-boolean' || condition.kind !== 'numeric-threshold') return '';
  const type = source.valueType;
  const choice = choices.find(c => c.source && c.endpoint.deviceId === source.deviceId && c.endpoint.key === source.key
    && c.endpoint.fingerprint === source.fingerprint && c.endpoint.valueType === type);
  let low = choice?.minimum ?? -Number.MAX_VALUE, high = choice?.maximum ?? Number.MAX_VALUE;
  if (type === 'int32' || type === 'uint32') {
    low = Math.max(Math.ceil(low), type === 'uint32' ? 0 : -2147483648);
    high = Math.min(Math.floor(high), type === 'uint32' ? 4294967295 : 2147483647);
    const base = choice?.minimum ?? 0, step = choice?.step ?? 1;
    if (Number.isSafeInteger(step) && step > 0 && Number.isSafeInteger(base)
        && Number.isSafeInteger(low - base) && Number.isSafeInteger(high - base)) {
      const remainder = (n: number) => { const r = n % step; return r < 0 ? r + step : r; };
      low += remainder(base - low);
      high -= remainder(high - base);
    }
  } else if (type === 'float32') {
    low = float32Limit(low, true);
    high = float32Limit(high, false);
  }
  // Keep the original binary64 comparisons. A floating-point step is checked
  // on the actual report by the broker, never used as a decimal display grid.
  const above = condition.direction === 'above', threshold = condition.threshold;
  if (low > high || (above ? high < threshold : low > threshold)) return '源属性无法达到触发阈值，请调整阈值。';
  if (above ? low > threshold - condition.hysteresis : high < threshold + condition.hysteresis)
    return '源属性无法回到恢复边界，请减小回差或调整阈值。';
  return '';
}

function boundaryText(limit: number, rising: boolean, type?: AutomationScalarType): string {
  // Match the history page's round-trippable label. Only the wording changes:
  // e.g. 23.7f is above 23.7 and cannot rearm a rule that requires <= 23.7.
  if (type === 'float32') {
    const nearest = Math.fround(limit);
    if (Number.isFinite(nearest)) {
      const label = historyReading(3, nearest);
      if (nearest !== limit || label !== String(limit)) {
        const inclusive = rising ? nearest >= limit : nearest <= limit;
        const comparison = rising ? (inclusive ? '不低于' : '高于') : (inclusive ? '不高于' : '低于');
        return `历史读数${comparison} ${label}`;
      }
    }
  }
  return rising ? `升至 ${limit} 或以上` : `降至 ${limit} 或以下`;
}
export function automationConditionText(condition: AutomationRule['condition'] | AutomationCondition,
  labels = { on: '开', off: '关' }, type?: AutomationScalarType): string {
  if (condition === 'rising-boolean') return `从${labels.off}变为${labels.on}`;
  if (condition.kind === 'boolean-edge') return condition.direction === 'rising'
    ? `从${labels.off}变为${labels.on}` : `从${labels.on}变为${labels.off}`;
  const above = condition.direction === 'above';
  const reset = above ? condition.threshold - condition.hysteresis : condition.threshold + condition.hysteresis;
  return `${boundaryText(condition.threshold, above, type)}；${boundaryText(reset, !above, type)} 后可再次触发`;
}
export function automationTriggerText(condition: AutomationRule['condition'] | AutomationCondition,
  labels = { on: '开', off: '关' }, type?: AutomationScalarType): string {
  if (condition === 'rising-boolean' || condition.kind === 'boolean-edge') return automationConditionText(condition, labels);
  return boundaryText(condition.threshold, condition.direction === 'above', type);
}
// Enabled is configuration, not evidence of device presence or recent execution.
export function automationRuleStatus(rule: AutomationRule): string {
  // The gateway reports unresolved commands for the whole target device.
  const state = rule.retiredAtMs !== null ? '已删除' : rule.enabled ? '已启用' : '未启用';
  if (rule.targetOutcomeUnknown || rule.status === 'execution-unknown') return `${state} · 目标设备有待确认的动作`;
  return rule.retiredAtMs === null && rule.enabled && rule.status === 'waiting-baseline' ? `${state} · 等待首次数据` : state;
}
export const automationStatusText: Record<AutomationStatus, string> = { disabled: '已保存 · 停用', 'waiting-baseline': '等待源设备基线',
  observing: '近期收到源设备数据', paused: '暂无近期观察确认（不代表停用或离线）', 'execution-unknown': '目标执行结果未知', retired: '已删除，历史保留' };
export const automationExecutionText: Record<AutomationExecution['state'], string> = { prepared: '待准入，尚未发送', dispatching: '投递结果确认中',
  acknowledged: '设备已确认', rejected: '设备拒绝', outcome_unknown: '结果未知，不自动重发', expired: '未发送，已过期', cancelled: '未发送，已取消' };
export function automationErrorText(error: unknown): string {
  const messages: Record<string, string> = {
    NETWORK_ERROR: '网络连接异常，请检查网络后手动重新读取。若有未确认请求，仍会保留，不会自动重发。',
    GATEWAY_TIMEOUT: '服务器响应超时，请稍后手动重新读取。若有未确认请求，仍会保留，不会自动重发。',
    AUTOMATION_UNAVAILABLE: '服务器尚未开启自动化或暂时不可用。', HTTP_404: '当前服务器尚未提供自动化管理入口。',
    AUTOMATION_FORBIDDEN: '仅设备所属账号可管理自动化，分享权限不包含规则管理。',
    AUTOMATION_REVISION: '规则版本已变化，请查询当前配置后明确确认，不会自动覆盖。',
    AUTOMATION_PENDING_CREATE: '已有未确认的新建请求，请先核对原规则，不能换一个 ID 重建。',
    AUTOMATION_PENDING_INTENT: '此规则已有未确认操作，请先查询原请求。',
    AUTOMATION_CAPACITY: '自动化容量已达上限。停用不会释放名额；未达到账号上限时，请联系管理员核对服务容量。',
    AUTOMATION_STORAGE_CAPACITY: '自动化保留记录已达试点上限，不能通过删除历史绕过。',
    AUTOMATION_CAPABILITY_CHANGED: '设备能力已变化，请重新读取设备能力，再核对规则端点。',
    AUTOMATION_CAPABILITY_REQUIRED: '设备当前能力或目标值尚未确认，请确认在线、刷新能力并核对目标范围。',
    AUTOMATION_PROFILE: '当前试点仅支持同账号的普通 WiFi 设备，不包含网关和子设备。',
    AUTOMATION_DUPLICATE_RULE: '已有相同规则，请使用现有规则，不重复创建。',
    AUTOMATION_TARGET_CONFLICT: '此目标属性存在可能同时触发的不同动作，请调整触发条件或目标。',
    AUTOMATION_CHAIN_FORBIDDEN: '当前试点不支持连锁自动化，请选择独立的源和目标。',
    AUTOMATION_RATE_LIMITED: '请求过于频繁，请稍后再操作。',
    AUTOMATION_JOURNAL_UNAVAILABLE: '请求日志无法持久保存或清理，请检查存储空间和 WebView；不会换 ID 重发。',
    AUTOMATION_JOURNAL_INVALID: '本机请求记录损坏，已停止新写入；请保留数据排查。',
    AUTOMATION_ACCOUNT_CHANGED: '账号已变化，请重新进入自动化页面。',
    AUTOMATION_BUSY: '上一项操作尚未结束，请稍后再试。',
    AUTOMATION_NOT_FOUND: '规则不存在或当前账号不可访问，请核对原请求。',
    AUTOMATION_INVALID_INPUT: '名称、条件、阈值/回差或目标值无效；未发送新请求。',
    AUTOMATION_UNSUPPORTED_VERSION: '服务器与规则版本不匹配，不会降级重发；未确认的原请求请保留排查。',
    AUTOMATION_WRITE_NOT_CONFIRMED: '返回配置尚未确认与原请求一致；请求记录已保留，请查询原请求。',
    AUTOMATION_RESPONSE_INVALID: '服务器回复无法按规则合同校验，请保留原请求排查，不会猜测或转换条件。',
  };
  return messages[automationErrorCode(error)] || '尚未确认操作结果，请刷新核对。未确认请求会保留，不会自动重发。';
}
