import { TaskCatalog, TaskDefinition, TaskIntent, TaskRecord } from '../../../core/device-v2/tasks/contract';
import { decimalInput } from '../../../core/device-v2/numeric-input';
import { directTaskCard, isGatewayRoutedDevice } from '../../../core/device-v2/device-routing';
import { DeviceV2EndpointAccess, DeviceV2EndpointKind, DeviceV2Manifest, DeviceV2ManifestConstraints } from '../../../core/protocol/device-v2/types';

export type TaskTarget = TaskCatalog['targets'][number] & { constraints?: DeviceV2ManifestConstraints };
const types: readonly TaskDefinition['valueType'][] = ['boolean', 'int', 'uint', 'float32', 'float64'];
const operationLabels: Record<TaskIntent['operation'], string> = {
  initialize: '启用/同步任务授权', read: '查询任务', catalog: '读取任务能力',
  create: '创建任务', replace: '修改任务', remove: '删除任务', start: '开始倒计时', enable: '修改任务启停状态',
};
export function taskOperationText(operation: TaskIntent['operation']): string { return operationLabels[operation]; }

type TaskEntryDevice = {
  config?: { mode?: string; isPreview?: boolean; isShared?: boolean; disabled?: boolean };
  deviceType?: string; gatewayRouted?: boolean; cloudEnabled?: boolean;
};

export const bleTaskSourceText = '设备本地执行。查询和新操作通过已认证的蓝牙连接完成，手机需联网授权。';

// Availability grants access to a read-only query, not task support or authority.
// Only the fresh authenticated catalog/table can confirm capacity and targets.
export function taskEntryState(device?: TaskEntryDevice | null, typedBleSelected = false): { available: boolean; description: string } {
  let description: string;
  if (!device) description = '尚未找到设备，暂不能查询定时任务。';
  else if (device.config?.isPreview) description = '预览设备不能管理定时任务，请先完成认领。';
  else if (device.config?.isShared) description = '当前仅设备所有者可管理定时任务。';
  else if (device.config?.disabled) description = '设备已停用，暂不能管理定时任务。';
  else if (device.config?.mode !== 'bbp2') description = '此设备未使用 BBP/2，暂不能查询定时任务。';
  else if (device.deviceType === 'edge-hub') description = '网关设备的定时管理暂未开放。';
  else if (isGatewayRoutedDevice(device)) description = '网关子设备的定时管理暂未开放。';
  else if (typedBleSelected) {
    if (directTaskCard(device)) return { available: true, description: bleTaskSourceText };
    description = '蓝牙定时暂不可用，请核对设备类型和管理权限。';
  } else if (device.deviceType === 'ble') description = 'BLE 设备的定时管理暂未开放。';
  // Older Wi-Fi inventories omit this flag. An explicit false cannot use Cloud.
  else if (device.cloudEnabled === false) description = '此设备未启用云端连接，无法通过云端管理定时任务。';
  else return { available: true, description: '设备本地执行，通过云端查询和管理；容量以设备查询结果为准。' };
  return { available: false, description };
}

// At most one complete candidate, in manifest order. Never send property
// values, permutations, subsets or a caller-provided fingerprint.
export function taskManifestCandidate(manifest?: DeviceV2Manifest): TaskCatalog['targets'] | undefined {
  const rows: TaskCatalog['targets'][number][] = [];
  for (const field of manifest?.fields ?? []) {
    if (field.kind !== DeviceV2EndpointKind.Property || !Number.isSafeInteger(field.access) || field.access < 0
        || !(field.access & DeviceV2EndpointAccess.Write) || !Number.isInteger(field.type)
        || !types[field.type]) continue;
    if (rows.length >= 32 || rows.some(row => row.key === field.key)) return undefined;
    rows.push({ key: field.key, valueType: types[field.type] });
  }
  return rows.length ? rows : undefined;
}

// Cached Manifest constraints are display hints, never scheduling permission.
// The fresh authenticated catalog is authoritative; MCU revalidates the value.
export function taskTargets(catalog: TaskCatalog, manifest?: DeviceV2Manifest): TaskTarget[] {
  return catalog.targets.map(target => {
    const field = manifest?.fields.find(f => f.key === target.key && f.kind === 0
      && (f.access & 2) !== 0 && types[f.type] === target.valueType);
    return { ...target, constraints: field?.constraints };
  });
}
export function taskScheduleText(record: TaskRecord): string {
  const schedule = record.definition.schedule;
  if (schedule.kind === 'countdown') return `${schedule.durationMillis / 1000} 秒倒计时`;
  if (schedule.kind === 'once') return new Date(schedule.utcMillis).toLocaleString();
  const days = ['一', '二', '三', '四', '五', '六', '日'].filter((_, i) => (schedule.weekdays & (1 << i)) !== 0);
  const offset = schedule.utcOffsetMinutes;
  return `${String(Math.floor(schedule.minuteOfDay / 60)).padStart(2, '0')}:${String(schedule.minuteOfDay % 60).padStart(2, '0')} 周${days.join('、')} UTC${offset >= 0 ? '+' : '-'}${Math.floor(Math.abs(offset) / 60)}:${String(Math.abs(offset) % 60).padStart(2, '0')}`;
}
export function taskProgressText(record: TaskRecord): string {
  // None is absence of an execution record, not proof of a future deadline.
  // A calendar occurrence missed while UTC was unavailable is not caught up.
  const idle = record.definition.schedule.kind === 'countdown' ? '等待手动开始' : '尚无执行记录';
  const progress = [idle, '倒计时已开始', '执行结果未知，不自动重放', '本次执行已完成', '执行失败', '本次已跳过', '已中止，需明确重新开始'];
  return `${record.definition.enabled ? '已启用' : '已停用'} · ${progress[record.progress] ?? '未知状态'}`;
}
export function taskErrorCode(error: unknown): string {
  const e = error as { code?: string; error?: { errorCode?: string }; message?: string };
  return e?.code ?? e?.error?.errorCode ?? e?.message ?? '';
}
export function taskErrorText(error: unknown): string {
  if (taskErrorCode(error) === 'TASK_SUBMISSION_TIMEOUT') return '3 秒内未完成下发确认；请手动查询结果，勿重复下发。';
  if (taskErrorCode(error) === 'TASK_READBACK_TIMEOUT') return '3 秒内未收到完整任务列表，请手动查询。';
  const code = taskErrorCode(error);
  const rejected = '本次提交被拒。原请求已保留，不会自动重发。请点“查询当前任务”核对之前是否生效。';
  const messages: Record<string, string> = {
    TASK_JOURNAL_CHANGED: '请求记录已变化，请重新查询并核对当前任务。',
    TASK_SNAPSHOT_DISABLED: '当前设备的合并查询权限已变化，请重新进入定时页。',
    TASK_SNAPSHOT_NOT_ADMITTED: '当前设备还未获准合并查询，请核对设备和服务配置。',
    TASK_SNAPSHOT_INVALID: '没有收到可核对的完整定时列表，请手动重新查询。',
    TASK_SNAPSHOT_TABLE_MISMATCH: '设备任务已变化，请手动重新查询。',
    TASK_SNAPSHOT_CATALOG_MISMATCH: '设备定时目录已变化，请手动重新查询。',
    TASK_SNAPSHOT_CONTEXT_CHANGED: '当前设备连接已变化，请重新查询。',
    TASK_SNAPSHOT_SESSION_RENEWED: '登录已续期，本次查询未自动重发。请手动查询定时任务。',
    TASK_SNAPSHOT_REFRESH_UNAVAILABLE: '登录暂时无法续期，请检查网络后手动查询定时任务。',
    TASK_SNAPSHOT_AUTH_REQUIRED: '未能确认登录状态，请确认已登录后手动查询定时任务。',
    TASK_LIST_UNVERIFIED: '任务列表未能核实，请稍后手动查询。',
    TASK_SNAPSHOT_UNVERIFIED: '未能核实完整的定时目录和任务列表，请稍后手动查询。',
    TASK_LIST_PROOF_INVALID: '任务列表校验失败，请手动查询后再操作。',
    TASK_SNAPSHOT_CANCELLED_OR_EXPIRED: '本次定时查询已取消或超时，请手动重新查询。',
    TASK_SNAPSHOT_INVALID_INPUT: '定时查询参数不符合服务要求，请核对应用版本后重新进入定时页。',
    TASK_SCOPE_REQUIRED: '设备尚未启用本机任务，请明确确认后启用。',
    TASK_AUTHORITY_REQUIRED: '任务授权尚未就绪，请确认后启用/同步授权。',
    TASK_AUTHORITY_ALREADY_CURRENT: '当前任务授权已有确认，请重新查询核对；不会自动清除未确认请求。',
    TASK_AUTHORITY_RECOVERY_UNSUPPORTED: '此前的任务授权初始化或同步尚未确认，且设备 Key 已变更。当前试点暂不支持恢复此状态；原请求与日志已保留，不会自动重新初始化或重试。',
    TASK_INTENT_HELD: '原操作已暂停重提，请查询任务并明确核对。同步授权不会重发原操作。',
    TASK_REQUEST_CONFLICT: '本次操作与原请求冲突。请先查询原请求的结果，核对设备和任务设置，勿重复提交。',
    TASK_BLE_AUTHORITY_CHANGED: '蓝牙定时授权已变化，请先核对当前设备的绑定账号，再查询原请求的结果。',
    TASK_BLE_TIME_WINDOW_INVALID: '蓝牙定时授权时间异常。请开启手机自动设置时间，检查网络后手动查询。',
    TASK_ISSUER_UNAVAILABLE: '暂时无法确认蓝牙定时授权。请检查手机网络，稍后查询任务结果，勿重复提交。',
    TASK_BLE_RATE_LIMITED: '蓝牙定时授权请求过于频繁，请稍后手动查询任务结果，勿重复下发。',
    TASK_BOOTSTRAP_RATE_LIMITED: '蓝牙定时授权查询过于频繁，请稍后手动查询当前任务。',
    TASK_BLE_AUTH_SERVICE_UNAVAILABLE: '无法访问此设备的蓝牙定时授权服务。请核对设备绑定和服务版本，勿重复下发。',
    TASK_BOOTSTRAP_STATUS_UNAVAILABLE: '蓝牙定时需要手机联网确认授权。请检查手机网络，稍后手动查询。',
    TASK_BOOTSTRAP_STATUS_INVALID: '蓝牙定时授权信息未通过核对。请确认设备和应用版本，稍后手动查询。',
    TASK_BOOTSTRAP_STATUS_UNKNOWN: '蓝牙定时授权状态尚未确认，请稍后手动查询，勿重复下发。',
    TASK_BOOTSTRAP_STATUS_REQUIRED: '当前版本无法查询蓝牙定时授权，请检查应用版本。',
    TASK_BOOTSTRAP_PROFILE_MISMATCH: '设备与当前应用的蓝牙定时授权配置不匹配，请核对绑定的设备和服务。',
    TASK_PAIRED_ORIGINAL_REQUIRED: '请先在原 Wi-Fi 设备上启用或重新绑定定时，再用这张蓝牙卡管理。',
    TASK_DIGEST_CONFIRMED_RESULT_UNAVAILABLE: '服务已核对回执，但本机没有原操作结果。请查询当前任务，勿重复下发。',
    TASK_PROFILE_NOT_ADMITTED: '本设备暂未开放任务管理试点。',
    TASK_FORBIDDEN: '只有当前设备所有者可以管理任务。',
    TASK_HISTORY_EXPIRED: '原请求历史已过期。先刷新核对任务，不能自动重新开始。',
    TASK_JOURNAL_CAPACITY: '任务管理请求额度已满，请稍后手动刷新；不会清除未确认请求。',
    TASK_JOURNAL_UNAVAILABLE: '请求日志未能确认持久保存或清理，请检查存储空间或更新系统 WebView；先恢复记录，不要重复创建相同操作。',
    TASK_RATE_LIMITED: '请求过快，请稍后手动重试。',
    TASK_BUSY: '设备管理繁忙，请稍后手动重试。',
    TASK_IN_FLIGHT: '原请求仍在处理中，请稍后查询结果，勿重复提交。',
    TASK_UNAVAILABLE: '定时管理服务暂不可用，请稍后手动查询。这不代表设备离线或设备上的任务已停止。',
    TASK_CATALOG_UNAVAILABLE: '尚未取得设备定时能力目录，容量和可用属性尚未确认，请稍后手动查询。',
    TASK_CATALOG_INVALID: '设备定时能力目录未能通过核对，容量和可用属性尚未确认，请刷新后再操作。',
    TASK_TABLE_UNAVAILABLE: '尚未取得设备当前任务表，不能据此判断任务为空或已停止，请稍后手动查询。',
    TASK_DEVICE_OFFLINE: '设备当前没有可用的云端连接，请等待设备上线后手动查询。原未确认请求仍保留，不会自动重发。',
    TASK_CONNECTION_NOT_READY: '设备云端连接尚未就绪，请稍后手动查询。这不是设备任务额度或冷却限制。',
    TASK_CONNECTION_AMBIGUOUS: '设备存在多个云端连接，暂不能确定任务通道，请稍后手动查询。不会自动选择连接或重发操作。',
    TASK_BLE_ACCESS_UNAVAILABLE: '当前账号或设备未获得本机蓝牙定时授权，请确认后重新进入。',
    TASK_BLE_CREDENTIAL_TIMEOUT: '3 秒内未能核对这台手机的蓝牙授权，请重新查询。',
    TASK_BLE_CONNECTION_REQUIRED: '未能连接设备，请确认手机蓝牙已开启、设备在附近，再手动查询。',
    TASK_BLE_CAPABILITY_REQUIRED: '当前蓝牙连接未获得定时任务权限，请核对本机授权和设备固件。',
    BLE_DIRECT_CREDENTIAL_NOT_FOUND: '这台手机没有该设备的有效蓝牙授权，请先确认设备授权。',
    BLE_ADAPTER_DISABLED: '手机蓝牙已关闭，请开启后重新查询。',
    BLE_DIRECT_SCAN_TIMEOUT: '未在附近找到已授权的设备，请靠近设备后重新查询。',
    TASK_CONNECTION_CHANGED: '设备云端连接或协商状态已变化，请稍后手动查询；原未确认请求仍保留。',
    TASK_OUTCOME_UNKNOWN: '尚未取得可验证的操作结果，请先查询当前任务。恢复原请求可能在限制解除后执行，不是只读查询。',
    TASK_ATTEMPT_WRITE_BUDGET: '设备写入额度不足，' + rejected,
    TASK_ATTEMPT_START_COOLDOWN: '任务仍在启动冷却期，' + rejected,
    TASK_RETRY_LIMIT: '原请求重试次数已用完，请先刷新核对任务。',
    TASK_NUMBER_INVALID: '请输入有效的十进制数值，检查小数位数和数值范围。',
    TASK_LOCAL_TIME_INVALID: '所选日期或时间在手机当前时区不存在，请重新选择。',
    TASK_CONTRACT_INVALID: '参数或响应不符合任务合同，请核对数值和时间。',
    TASK_ACCOUNT_CHANGED: '账号会话已变化，请重新进入任务页面。',
    TASK_CONTEXT_UNAVAILABLE: '账号或设备列表尚未加载完成，请检查连接后手动重新查询。',
    TASK_PAGE_UNAVAILABLE: '仅支持当前账号拥有的普通 WiFi 设备；预览、分享和网关任务暂未开放。',
    TASK_TABLE_CHANGED: '任务表已变化，请手动刷新后再操作。',
    TASK_TARGET_UNAVAILABLE: '固件没有允许这个属性参与定时，请刷新后检查设备代码。',
  };
  return messages[code] ?? '未能确认操作结果，请检查连接并刷新。未确认写入会保留，不会自动重发。';
}
export function taskValue(target: TaskTarget, input: string | boolean): TaskDefinition['value'] {
  if (target.valueType === 'boolean') {
    if (typeof input !== 'boolean') throw new Error('TASK_CONTRACT_INVALID');
    return input;
  }
  if (typeof input !== 'string') throw new Error('TASK_CONTRACT_INVALID');
  // The task editor also accepts a leading plus and a trailing dot (e.g. +1.e2).
  const raw = input.trim().replace(/^\+(?=[\d.])/, '').replace(/^(-?\d+)\.(?=[eE]|$)/, '$1');
  const value = decimalInput(raw);
  if (value === undefined) throw new Error('TASK_NUMBER_INVALID');
  return value; // Exact scalar widths/ranges are checked by the shared contract.
}
