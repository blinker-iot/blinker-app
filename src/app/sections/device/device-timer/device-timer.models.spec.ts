import { taskEntryState, taskErrorText, taskOperationText } from './device-timer.models';

describe('Bluetooth task authorization failures', () => {
  it.each([
    ['TASK_REQUEST_CONFLICT', '先查询原请求的结果'],
    ['TASK_BLE_AUTHORITY_CHANGED', '先核对当前设备的绑定'],
    ['TASK_IN_FLIGHT', '仍在处理中'],
    ['TASK_ISSUER_UNAVAILABLE', '暂时无法确认蓝牙定时授权'],
    ['TASK_BLE_RATE_LIMITED', '请求过于频繁，请稍后手动查询任务结果，勿重复下发'],
    ['TASK_BOOTSTRAP_RATE_LIMITED', '查询过于频繁，请稍后手动查询当前任务'],
    ['TASK_BLE_AUTH_SERVICE_UNAVAILABLE', '无法访问此设备的蓝牙定时授权服务'],
    ['TASK_BOOTSTRAP_STATUS_UNAVAILABLE', '手机联网'],
    ['TASK_BOOTSTRAP_STATUS_INVALID', '未通过核对'],
    ['TASK_BOOTSTRAP_STATUS_UNKNOWN', '授权状态尚未确认'],
    ['TASK_BOOTSTRAP_STATUS_REQUIRED', '当前版本'],
    ['TASK_BOOTSTRAP_PROFILE_MISMATCH', '授权配置'],
    ['TASK_PAIRED_ORIGINAL_REQUIRED', '请先在原 Wi-Fi 设备上启用或重新绑定定时，再用这张蓝牙卡管理。'],
    ['TASK_DIGEST_CONFIRMED_RESULT_UNAVAILABLE', '本机没有原操作结果'],
  ])('explains %s without suggesting a fresh submission or revealing protocol details', (code, hint) => {
    const message = taskErrorText(new Error(code));
    expect(message).toContain(hint);
    expect(message).not.toMatch(/TASK_|ADMIN_BLE_|重新提交|手动重试|启用\/同步|启用本机任务/);
  });
});

describe('task entry describes query eligibility, not cached permission or capacity', () => {
  it.each([
    ['initialize', '启用/同步任务授权'], ['read', '查询任务'], ['catalog', '读取任务能力'],
    ['create', '创建任务'], ['replace', '修改任务'], ['remove', '删除任务'],
    ['start', '开始倒计时'], ['enable', '修改任务启停状态'],
  ] as const)('describes %s in user-facing Chinese without changing its protocol operation', (operation, label) => {
    expect(taskOperationText(operation)).toBe(label);
  });
  it.each([
    [undefined, '尚未找到设备'],
    [{ config: { mode: 'bbp2', isPreview: true } }, '预览设备'],
    [{ config: { mode: 'bbp2', isShared: true } }, '所有者'],
    [{ config: { mode: 'bbp2', disabled: true } }, '设备已停用'],
    [{ config: { mode: 'json' } }, '未使用 BBP/2'],
    [{ config: { mode: 'bbp2' }, deviceType: 'ble' }, 'BLE 设备'],
    [{ config: { mode: 'bbp2' }, deviceType: 'ble', cloudEnabled: true }, '网关子设备'],
    [{ config: { mode: 'bbp2' }, deviceType: 'diy', cloudEnabled: false }, '未启用云端连接'],
    [{ config: { mode: 'bbp2' }, cloudEnabled: false }, '未启用云端连接'],
    [{ config: { mode: 'bbp2' }, deviceType: 'edge-hub' }, '网关设备'],
    [{ config: { mode: 'bbp2' }, gatewayRouted: true }, '网关子设备'],
    [{ config: { mode: 'bbp2' }, deviceType: 'ble', gatewayRouted: true }, '网关子设备'],
  ] as const)('rejects unsupported entry %j with its actual reason', (device, reason) => {
    const state = taskEntryState(device);
    expect(state.available).toBe(false); expect(state.description).toContain(reason);
    expect(state.description).not.toContain('0 条');
  });
  it('keeps paired identities separate and admits only the selected direct card shapes', () => {
    const config = { mode: 'bbp2', disabled: false, isShared: false };
    const ble = { deviceType: 'ble', cloudEnabled: false, gatewayRouted: false, config };
    const original = { ...ble, deviceType: 'diy', cloudEnabled: true };
    expect(taskEntryState(ble).available).toBe(false);
    expect(taskEntryState(original).description).toContain('云端');
    for (const card of [ble, original]) {
      expect(taskEntryState(card, true).available).toBe(true);
      expect(taskEntryState(card, true).description).toContain('蓝牙');
      expect(taskEntryState({ ...card, cloudEnabled: !card.cloudEnabled }, true).available).toBe(false);
      expect(taskEntryState({ ...card, gatewayRouted: true }, true).available).toBe(false);
      expect(taskEntryState({ ...card, config: { ...config, isShared: true } }, true).available).toBe(false);
      expect(taskEntryState({ ...card, config: { mode: 'bbp2' } }, true).available).toBe(false);
    }
  });
  it('allows querying an owned WiFi entry without asserting task support, time readiness or four slots', () => {
    const state = taskEntryState({ config: { mode: 'bbp2' } });
    expect(state.available).toBe(true); expect(state.description).toContain('查询结果');
    expect(state.description).not.toContain('已支持'); expect(state.description).not.toContain('授时');
    expect(state.description).not.toContain('4');
  });
  it('distinguishes service and catalog/table unavailability from an empty or stopped device task table', () => {
    expect(taskErrorText(new Error('TASK_UNAVAILABLE'))).toContain('不代表设备离线');
    expect(taskErrorText(new Error('TASK_UNAVAILABLE'))).toContain('任务已停止');
    for (const code of ['TASK_CATALOG_UNAVAILABLE', 'TASK_CATALOG_INVALID'])
      expect(taskErrorText(new Error(code))).toContain('容量和可用属性尚未确认');
    expect(taskErrorText(new Error('TASK_TABLE_UNAVAILABLE'))).toContain('不能据此判断任务为空或已停止');
    expect(taskErrorText(new Error('TASK_TABLE_CHANGED'))).toContain('手动刷新');
  });
});
