import { BehaviorSubject } from 'rxjs';


import { DeviceSettingsPage } from './device-settings';
import { GatewayHttpError } from '../../../core/model/response.model';
import { CapacitorWiFiProvAllocationStore } from '../../../core/device-v2/provisioning/wifiprov-allocation-store';
import { DeviceCardEditor } from '../../../home/device-card-editor.service';
import { Capacitor } from '@capacitor/core';
import { CapacitorBleControllerCredentialStore } from '../../../core/device-v2/ble-direct/credential-store';
import { environment } from 'src/environments/environment';
import { cloudBetaCapabilities, localCapabilities } from 'src/environments/deployment';
import { API } from 'src/app/configs/api.config';
import { readTaskCarrierProfile, type TaskCarrierProfile } from '../../../core/device-v2/tasks/task-carrier-context';

const originalDeployment = environment.deployment;
beforeEach(() => { environment.deployment = localCapabilities; });
afterEach(() => { environment.deployment = originalDeployment; });

describe('DeviceSettingsPage V2 access flow', () => {
  it('distinguishes closed service tasks from device capability without hiding H1/H2', () => {
    environment.deployment = cloudBetaCapabilities;
    let f: ReturnType<typeof harness> | undefined;
    try {
      f = harness(); f.device.deviceType = 'wifi';
      const timer = f.page.deviceMenuItems.find(item => item.id === 'timer')!;
      expect(timer.disabled).toBe(true); expect(timer.description).toContain('当前服务环境');
      f.page.selectMenuItem(timer); expect(f.nav.navigateForward).not.toHaveBeenCalled();
      expect(f.page.supportsWifiProvisioning).toBe(false); expect(f.page.supportsGatewayEnrollment).toBe(false);
      expect(f.page.deviceMenuItems.some(item => item.id === 'storage')).toBe(true);
      expect(f.page.deviceMenuItems.some(item => item.id === 'trends')).toBe(true);
    } finally { f?.page.ngOnDestroy(); environment.deployment = localCapabilities; }
  });
  const logicalDeviceId = 'device_11111111-1111-4111-8111-111111111111';
  const deviceKey = 'A'.repeat(43);

  function harness(confirmRole = 'confirm', cardEditor?: Partial<DeviceCardEditor>, taskProfile?: TaskCarrierProfile) {
    const device: any = {
      logicalDeviceId,
      credentialVersion: 1,
      locator: 'locator-v1',
      id: logicalDeviceId,
      deviceName: logicalDeviceId,
      deviceType: 'edge-hub',
      state: 'active',
      cloudEnabled: true,
      config: {
        customName: 'Hybrid light',
        image: 'diyarduino.png',
        isShared: false,
        mode: 'bbp2',
      },
      data: {},
      storage: {},
      cloudLastSeenAt: 1_700_000_000_000,
    };
    const route = {
      paramMap: new BehaviorSubject<{ get: (name: string) => string | null }>({ get: (name: string) => name === 'id' ? logicalDeviceId : null }),
    };
    const data = {
      auth: { uuid: 'owner', accessToken: 'test' }, sessionEpoch: 1,
      room: { list: [], dict: {} },
      share: { received: [] as any[] }, forgetReceivedShare: vi.fn(),
      authDataChanged: new BehaviorSubject<void>(undefined),
      deviceDataLoader: new BehaviorSubject(true),
      getDevice: vi.fn(() => device),
      updateDeviceV2DisplayMetadata: vi.fn(value => { device.displayMetadata = value; device.name = value.name; device.config.customName = value.name; }),
    };
    const management = {
      revealDeviceKeyV2: vi.fn().mockResolvedValue({
        status: 200,
        data: { logicalDeviceId, credentialVersion: 1, locator: 'locator-v1', deviceKey },
      }),
      rotateDeviceKeyV2: vi.fn(),
      deleteDeviceV2: vi.fn(),
      getDisplayMetadataV2: vi.fn().mockResolvedValue({ logicalDeviceId, revision: 0, name: 'Hybrid light', capabilities: [] }),
      saveDisplayMetadataV2: vi.fn().mockImplementation(async value => ({ ...value, revision: value.revision + 1 })),
    };
    const users = { getAllInfo: vi.fn().mockResolvedValue(true), forgetOwnedDevice: vi.fn() };
    const alert = {
      present: vi.fn().mockResolvedValue(undefined),
      remove: vi.fn(),
      dismiss: vi.fn().mockResolvedValue(true),
      onDidDismiss: vi.fn().mockResolvedValue({ role: confirmRole }),
    };
    const alerts = { create: vi.fn().mockResolvedValue(alert) };
    const nav = { navigateForward: vi.fn().mockResolvedValue(true), navigateRoot: vi.fn() };
    const sharing = { leaveShare: vi.fn(), listReceived: vi.fn().mockResolvedValue([]) };
    const notice = { showToast: vi.fn().mockResolvedValue(undefined) };
    const cd = { markForCheck: vi.fn() };
    const page = new DeviceSettingsPage(
      route as any,
      users as any,
      {} as any,
      data as any,
      alerts as any,
      nav as any,
      {} as any,
      sharing as any,
      management as any,
      { isAvailable: false } as any,
      notice as any,
      cd as any,
      { load: () => ({ fields: [{ key: 'power', kind: 0, type: 0, id: 1, access: 7 }] }) } as any,
      undefined,
      undefined,
      cardEditor as DeviceCardEditor | undefined,
      taskProfile,
    );
    page.ngOnInit();
    return { page, device, data, management, users, alerts, alert, nav, notice, route, sharing };
  }

  it('shows BLE tasks only for the current service, owner and device, and rechecks on tap', () => {
    const profile = readTaskCarrierProfile({ value: {
      contract: 'admin-ble-tasks/3', sealed: true,
      bindings: [{ authority: API.BASE_URL, accountId: 'owner', deviceId: logicalDeviceId, authorityOperation: 1 }],
    } });
    const f = harness('confirm', undefined, profile);
    const native = vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(true);
    try {
      f.device.deviceType = 'ble';
      f.device.cloudEnabled = false;
      f.device.config.disabled = false;
      const timer = () => f.page.deviceMenuItems.find(item => item.id === 'timer')!;
      const entry = timer();
      expect(entry.disabled).toBe(false);
      expect(entry.description).toContain('蓝牙');
      f.data.auth.uuid = 'other';
      expect(timer().disabled).toBe(true);
      f.page.selectMenuItem(entry);
      f.data.auth.uuid = 'owner';
      f.device.config.isShared = true;
      f.page.selectMenuItem(entry);
      f.device.config.isShared = false;
      native.mockReturnValue(false);
      expect(timer().disabled).toBe(true);
      f.page.selectMenuItem(entry);
      native.mockReturnValue(true);
      environment.deployment = { ...localCapabilities, directAccess: false };
      expect(timer().disabled).toBe(true);
      f.page.selectMenuItem(entry);
      environment.deployment = localCapabilities;
      f.device.cloudEnabled = true;
      expect(timer().disabled).toBe(true);
      f.page.selectMenuItem(entry);
      f.device.cloudEnabled = false;
      f.page.selectMenuItem({ ...entry, route: '/device-manager/other/timer' });
      expect(f.nav.navigateForward).not.toHaveBeenCalled();
      f.page.selectMenuItem(entry);
      expect(f.nav.navigateForward).toHaveBeenCalledExactlyOnceWith(`/device-manager/${logicalDeviceId}/timer`);
      environment.deployment = cloudBetaCapabilities;
      expect(timer().disabled).toBe(true);
    } finally { native.mockRestore(); f.page.ngOnDestroy(); }
  });

  it.each(['ble', 'wifi'])('blocks an unsealed BLE binding on a %s card without falling back to Cloud', deviceType => {
    const profile = readTaskCarrierProfile({ value: {
      contract: 'admin-ble-tasks/3', sealed: false,
      bindings: [{ authority: API.BASE_URL, accountId: 'owner', deviceId: logicalDeviceId, authorityOperation: 1 }],
    } });
    const f = harness('confirm', undefined, profile);
    try {
      f.device.deviceType = deviceType;
      f.device.cloudEnabled = deviceType !== 'ble';
      f.device.config.disabled = false;
      const timer = () => f.page.deviceMenuItems.find(item => item.id === 'timer')!;
      f.data.auth.uuid = 'other';
      const previous = timer();
      if (deviceType === 'wifi') {
        expect(previous.disabled).toBe(false); expect(previous.description).toContain('云端');
      } else expect(previous.disabled).toBe(true);
      f.data.auth.uuid = 'owner';
      const entry = timer();
      f.page.selectMenuItem(previous);
      f.page.selectMenuItem({ ...entry, disabled: false, route: `/device-manager/${logicalDeviceId}/timer` });
      expect.soft(f.nav.navigateForward).not.toHaveBeenCalled();
      expect(entry.disabled).toBe(true); expect(entry.showChevron).toBe(false);
      expect(entry.route).toBeUndefined(); expect(entry.description).toContain('蓝牙定时暂不可用');
    } finally { f.page.ngOnDestroy(); }
  });

  it('does not open a stale cloud task route when the directory turns off cloud access', () => {
    const f = harness();
    try {
      f.device.deviceType = 'diy';
      const timer = () => f.page.deviceMenuItems.find(item => item.id === 'timer')!;
      const previous = timer();
      expect(previous.disabled).toBe(false);
      f.device.cloudEnabled = false;
      expect(timer().disabled).toBe(true);
      expect(timer().route).toBeUndefined();
      expect(timer().description).toContain('未启用云端连接');
      f.page.selectMenuItem(previous);
      expect(f.nav.navigateForward).not.toHaveBeenCalled();
    } finally { f.page.ngOnDestroy(); }
  });

  it('keeps one task entry for ordinary WiFi candidates without promising firmware support or a fixed capacity', () => {
    const f = harness(); f.device.deviceType = 'wifi';
    const entry = f.page.deviceMenuItems.find(item => item.id === 'timer')!;
    expect(entry.disabled).toBe(false);
    expect(entry.description).toContain('查询');
    expect(entry.description).not.toContain('4');
    f.page.selectMenuItem(entry);
    expect(f.nav.navigateForward).toHaveBeenCalledExactlyOnceWith(`/device-manager/${logicalDeviceId}/timer`);
    f.page.ngOnDestroy();
  });

  it('reuses the existing storage route as actual State history without advertising fabricated quota', () => {
    const f = harness(); const entry = f.page.deviceMenuItems.find(item => item.id === 'storage')!;
    expect(entry.title).toBe('状态历史'); expect(entry.description).toContain('服务器实际收到');
    expect(entry.description).not.toContain('用量'); f.page.selectMenuItem(entry);
    expect(f.nav.navigateForward).toHaveBeenCalledExactlyOnceWith(`/device-manager/${logicalDeviceId}/storage`);
    f.page.ngOnDestroy();
  });

  it('keeps online trends separate from H1 and makes its read entry available to shared V2 users', () => {
    const f = harness(); f.device.config.isShared = true;
    const entry = f.page.deviceMenuItems.find(item => item.id === 'trends')!;
    expect(entry.title).toBe('在线趋势'); expect(entry.description).toContain('周期归档');
    f.page.selectMenuItem(entry);
    expect(f.nav.navigateForward).toHaveBeenCalledExactlyOnceWith(`/device-manager/${logicalDeviceId}/trends`);
    f.device.config.isPreview = true; expect(f.page.deviceMenuItems.some(item => item.id === 'trends')).toBe(false);
    f.page.ngOnDestroy();
  });

  it('opens the shared personal home-card editor without owner config writes or navigation', () => {
    const editor = { beginSingle: vi.fn().mockReturnValue(true), openSettings: vi.fn(), cancel: vi.fn() };
    const f = harness('confirm', editor);
    f.device.config.isShared = true;
    const original = structuredClone(f.device.config);
    const entry = f.page.deviceMenuItems.find(item => item.id === 'home-card')!;
    expect(entry.title).toBe('首页卡片');
    expect(entry.description).toContain('当前账号在本机');
    f.page.selectMenuItem(entry);
    expect(editor.beginSingle).toHaveBeenCalledExactlyOnceWith(logicalDeviceId);
    expect(editor.openSettings).toHaveBeenCalledExactlyOnceWith(logicalDeviceId);
    expect(f.management.saveDisplayMetadataV2).not.toHaveBeenCalled();
    expect(f.nav.navigateForward).not.toHaveBeenCalled();
    expect(f.device.config).toEqual(original);
    f.page.ngOnDestroy();
    expect(editor.cancel).toHaveBeenCalledTimes(1);
  });

  it('does not open settings after the personal editor rejects its account or storage context', () => {
    const editor = { beginSingle: vi.fn().mockReturnValue(false), openSettings: vi.fn(), cancel: vi.fn() };
    const f = harness('confirm', editor);
    f.page.openHomeCardSettings();
    expect(editor.beginSingle).toHaveBeenCalledExactlyOnceWith(logicalDeviceId);
    expect(editor.openSettings).not.toHaveBeenCalled();
    f.page.ngOnDestroy();
  });

  it('cancels the personal card draft when Ionic caches a settings page on leave', () => {
    const editor = { beginSingle: vi.fn().mockReturnValue(true), openSettings: vi.fn(), cancel: vi.fn() };
    const f = harness('confirm', editor);
    f.page.openHomeCardSettings(); f.page.ionViewWillLeave();
    expect(editor.cancel).toHaveBeenCalledOnce();
    expect(f.management.saveDisplayMetadataV2).not.toHaveBeenCalled();
    f.page.ngOnDestroy();
  });

  it('cancels the old personal draft when a cached settings component changes device ID', () => {
    const editor = { beginSingle: vi.fn().mockReturnValue(true), openSettings: vi.fn(), cancel: vi.fn() };
    const f = harness('confirm', editor);
    f.page.openHomeCardSettings();
    f.route.paramMap.next({ get: name => name === 'id' ? 'another-device' : null });
    expect(editor.cancel).toHaveBeenCalledOnce();
    expect(f.page.id).toBe('another-device');
    f.page.ngOnDestroy();
  });

  it.each(['preview', 'disabled', 'legacy', 'invisible'] as const)(
    'rechecks %s devices before opening personal home-card settings', kind => {
      const editor = { beginSingle: vi.fn().mockReturnValue(true), openSettings: vi.fn(), cancel: vi.fn() };
      const f = harness('confirm', editor);
      if (kind === 'preview') f.device.config.isPreview = true;
      if (kind === 'disabled') f.device.config.disabled = true;
      if (kind === 'legacy') f.device.config.mode = 'legacy';
      if (kind === 'invisible') f.data.getDevice.mockReturnValue(undefined);
      expect(f.page.deviceMenuItems.some(item => item.id === 'home-card')).toBe(false);
      f.page.selectMenuItem({ id: 'home-card', title: '首页卡片' });
      expect(editor.beginSingle).not.toHaveBeenCalled();
      expect(editor.openSettings).not.toHaveBeenCalled();
      f.page.ngOnDestroy();
    });

  it.each([
    ['预览', { config: { isPreview: true } }], ['分享', { config: { isShared: true } }],
    ['停用', { config: { disabled: true } }], ['旧协议', { config: { mode: 'legacy' } }],
    ['BLE', { deviceType: 'ble' }], ['网关', { deviceType: 'edge-hub' }], ['子设备', { gatewayRouted: true }],
  ])('disables the task entry for %s and rechecks direct selection', (_label, patch: any) => {
    const f = harness(); f.device.deviceType = 'wifi';
    Object.assign(f.device, { ...patch, config: { ...f.device.config, ...patch.config } });
    const entry = f.page.deviceMenuItems.find(item => item.id === 'timer')!;
    expect(entry.disabled).toBe(true); expect(entry.showChevron).toBe(false);
    expect(entry.description).toBeTruthy(); expect(entry.route).toBeUndefined();
    f.page.selectMenuItem({ ...entry, disabled: false, route: `/device-manager/${logicalDeviceId}/timer` });
    expect(f.nav.navigateForward).not.toHaveBeenCalled();
    f.page.ngOnDestroy();
  });


  it('keeps the open alias draft editable when the trimmed device name is unchanged', async () => {
    const f = harness();
    await f.page.loadDisplayMetadata();
    f.page.displayRows[0].displayName = '电源';
    await f.page.saveName('  Hybrid light  ');
    expect(f.management.saveDisplayMetadataV2).not.toHaveBeenCalled();
    expect(f.notice.showToast).not.toHaveBeenCalled();
    expect(f.page.canSaveDisplay).toBe(true);
    expect(f.page.displayRows[0].displayName).toBe('电源');
    f.page.ngOnDestroy();
  });

  it('renames through V2 CAS and preserves existing shared capability aliases', async () => {
    const f = harness();
    const current = { logicalDeviceId, revision: 3, name: 'Hybrid light', capabilities: [
      { key: 'power', kind: 0, type: 0, displayName: '电源' } ] };
    f.management.getDisplayMetadataV2.mockResolvedValue(current);
    await f.page.saveName('  客厅灯  ');
    expect(f.management.saveDisplayMetadataV2).toHaveBeenCalledExactlyOnceWith({ ...current, name: '客厅灯' });
    expect(f.data.updateDeviceV2DisplayMetadata).toHaveBeenCalledWith({ ...current, revision: 4, name: '客厅灯' });
    expect(f.device.config.customName).toBe('客厅灯');
    expect(f.notice.showToast).not.toHaveBeenCalled();
    f.page.ngOnDestroy();
  });

  it('freezes the nickname dialog revision before editing and does not fetch a newer base after confirmation', async () => {
    const f = harness();
    const baseline = { logicalDeviceId, revision: 1, name: '旧名称', capabilities: [
      { key: 'power', kind: 0, type: 0, displayName: '电源' } ] };
    f.management.getDisplayMetadataV2.mockResolvedValue(baseline);
    await f.page.showChangeNameConfirm();
    const options = f.alerts.create.mock.calls[0][0] as any;
    expect(options.inputs[0].value).toBe('旧名称');
    f.management.getDisplayMetadataV2.mockResolvedValue({ ...baseline, revision: 2, name: '另一端修改' });
    f.management.saveDisplayMetadataV2.mockRejectedValueOnce(new GatewayHttpError({ httpStatus: 409,
      code: 'DEVICE_V2_DISPLAY_METADATA_CONFLICT', message: 'Conflict' }));
    options.buttons[1].handler({ customName: '我的修改' });
    await vi.waitFor(() => expect(f.page.displayBusy).toBe(false));
    expect(f.management.getDisplayMetadataV2).toHaveBeenCalledTimes(1);
    expect(f.management.saveDisplayMetadataV2).toHaveBeenCalledExactlyOnceWith({ ...baseline, name: '我的修改' });
    expect(f.page.displayError).toContain('不会自动覆盖');
  });

  it('keeps alias form revision on save, preserves orphan aliases and explicitly stops after CAS conflict', async () => {
    const f = harness();
    const current = { logicalDeviceId, revision: 4, name: 'Lamp', capabilities: [
      { key: 'removed', kind: 0, type: 2, displayName: '旧能力' } ] };
    f.management.getDisplayMetadataV2.mockResolvedValue(current);
    await f.page.loadDisplayMetadata();
    f.page.displayRows[0].displayName = '电源开关';
    f.page.displayRows[0].trueLabel = '亮';
    f.management.saveDisplayMetadataV2.mockRejectedValueOnce(new GatewayHttpError({ httpStatus: 409,
      code: 'DEVICE_V2_DISPLAY_METADATA_CONFLICT', message: 'Conflict' }));
    await f.page.saveDisplayMetadata();
    expect(f.management.getDisplayMetadataV2).toHaveBeenCalledTimes(1);
    expect(f.management.saveDisplayMetadataV2).toHaveBeenCalledExactlyOnceWith({ ...current, capabilities: [
      ...current.capabilities, { key: 'power', kind: 0, type: 0, displayName: '电源开关', trueLabel: '亮' } ] });
    expect(f.page.displayError).toContain('不会自动覆盖');
    expect(f.page.canSaveDisplay).toBe(false);
    await f.page.saveDisplayMetadata();
    expect(f.management.saveDisplayMetadataV2).toHaveBeenCalledTimes(1);
    f.page.ngOnDestroy();
  });

  it.each(['read', 'write'])('does not apply a late nickname %s result to another account', async operation => {
    const f = harness();
    const current = { logicalDeviceId, revision: 0, name: 'Hybrid light', capabilities: [] };
    if (operation === 'read') f.management.getDisplayMetadataV2.mockImplementationOnce(async () => {
      f.data.sessionEpoch++; return current;
    });
    else f.management.saveDisplayMetadataV2.mockImplementationOnce(async value => {
      f.data.sessionEpoch++; return { ...value, revision: 1 };
    });
    await f.page.saveName('客厅灯');
    expect(f.data.updateDeviceV2DisplayMetadata).not.toHaveBeenCalled();
    if (operation === 'read') expect(f.management.saveDisplayMetadataV2).not.toHaveBeenCalled();
    f.page.ngOnDestroy();
  });

  it('does not let shared users edit global display metadata', async () => {
    const f = harness(); f.device.config.isShared = true;
    await f.page.saveName('Shared name'); await f.page.loadDisplayMetadata();
    expect(f.management.getDisplayMetadataV2).not.toHaveBeenCalled();
    expect(f.management.saveDisplayMetadataV2).not.toHaveBeenCalled(); f.page.ngOnDestroy();
  });

  it('renders matching catalog aliases immediately but only a current read enables saving', async () => {
    const f = harness();
    vi.useFakeTimers();
    try {
      const cached = { logicalDeviceId, revision: 1, name: 'Light', capabilities: [
        { key: 'power', kind: 0, type: 0, displayName: '旧开关', trueLabel: '亮' }] };
      f.device.displayMetadata = cached;
      let finish!: (record: typeof cached) => void;
      f.management.getDisplayMetadataV2.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
      const pending = f.page.loadDisplayMetadata();
      expect(f.page.displayRows[0]).toMatchObject({ displayName: '旧开关', trueLabel: '亮' });
      expect(f.page.canSaveDisplay).toBe(false);
      await vi.advanceTimersByTimeAsync(5500);
      await pending;
      expect(f.page.displayBusy).toBe(false);
      expect(f.page.displayError).toContain('仅供查看');
      expect(f.page.displayError).not.toContain('保存');
      await f.page.saveDisplayMetadata();
      expect(f.management.saveDisplayMetadataV2).not.toHaveBeenCalled();
      f.management.getDisplayMetadataV2.mockResolvedValueOnce({ ...cached, revision: 3, capabilities: [
        { key: 'power', kind: 0, type: 0, displayName: '新开关' }] });
      await f.page.loadDisplayMetadata();
      finish({ ...cached, revision: 2 });
      await Promise.resolve();
      expect(f.page.displayRows[0].displayName).toBe('新开关');
      expect(f.page.canSaveDisplay).toBe(true);
      expect(f.data.updateDeviceV2DisplayMetadata).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); f.page.ngOnDestroy(); }
  });

  it('does not expose an old catalog or a raw server message after access is denied', async () => {
    const f = harness();
    f.device.displayMetadata = { logicalDeviceId, revision: 1, name: 'Light', capabilities: [
      { key: 'power', kind: 0, type: 0, displayName: '旧开关' }] };
    f.management.getDisplayMetadataV2.mockRejectedValueOnce(new GatewayHttpError({
      httpStatus: 403, code: 'FORBIDDEN', message: 'raw-device-error' }));
    await f.page.loadDisplayMetadata();
    expect(f.page.displayRows).toEqual([]);
    expect(f.page.displayError).toContain('权限');
    expect(f.page.displayError).not.toContain('raw-device-error');
    f.management.getDisplayMetadataV2.mockRejectedValueOnce(new Error('offline'));
    const retry = f.page.loadDisplayMetadata();
    expect(f.page.displayRows).toEqual([]);
    await retry;
    expect(f.page.canSaveDisplay).toBe(false);
    f.page.ngOnDestroy();
  });

  it('retires displayed aliases on removal and does not restore them on a late read', async () => {
    const f = harness();
    const pending = f.page.loadDisplayMetadata();
    f.data.getDevice.mockReturnValue(undefined);
    f.data.deviceDataLoader.next(true);
    await pending;
    expect(f.page.loaded).toBe(false);
    expect(f.page.displayRows).toEqual([]);
    expect(f.page.displayBusy).toBe(false);
    expect(f.data.updateDeviceV2DisplayMetadata).not.toHaveBeenCalled();
    f.page.ngOnDestroy();
  });

  it('fences an old form load after leaving and returning to the same device, including the new busy state', async () => {
    const f = harness();
    let resolveOld!: (value: any) => void, resolveNew!: (value: any) => void;
    f.management.getDisplayMetadataV2
      .mockImplementationOnce(() => new Promise(resolve => { resolveOld = resolve; }))
      .mockImplementationOnce(() => new Promise(resolve => { resolveNew = resolve; }));
    const oldLoad = f.page.loadDisplayMetadata();
    for (const id of ['other_device', logicalDeviceId]) {
      f.route.paramMap.next({ get: (name: string) => name === 'id' ? id : null });
    }
    const newLoad = f.page.loadDisplayMetadata();
    resolveOld({ logicalDeviceId, revision: 1, name: 'Old', capabilities: [] }); await oldLoad;
    expect(f.page.displayBusy).toBe(true);
    expect(f.data.updateDeviceV2DisplayMetadata).not.toHaveBeenCalled();
    resolveNew({ logicalDeviceId, revision: 2, name: 'New', capabilities: [
      { key: 'power', kind: 0, type: 0, displayName: '新电源名称' } ] }); await newLoad;
    expect(f.page.displayRows[0].displayName).toBe('新电源名称');
    expect(f.page.displayBusy).toBe(false); f.page.ngOnDestroy();
  });

  it('reveals and copies the current key without persisting it in the device model', async () => {
    const { page, device, management } = harness();
    const copy = vi.spyOn(page as any, 'writeClipboard').mockResolvedValue(undefined);

    await page.toggleKey();
    await page.copyKey();

    expect(management.revealDeviceKeyV2).toHaveBeenCalledWith({
      logicalDeviceId,
      credentialVersion: 1,
      locator: 'locator-v1',
    });
    expect(copy).toHaveBeenCalledWith(deviceKey);
    expect(device.deviceKey).toBeUndefined();
  });

  it('keeps the current identity and device when the owner check rejects a Key read', async () => {
    const f = harness(), original = structuredClone(f.device), originalAuth = f.data.auth;
    f.management.revealDeviceKeyV2.mockRejectedValue(new GatewayHttpError({
      httpStatus: 403, code: 'DEVICE_FORBIDDEN', message: 'Rejected',
    }));
    await f.page.revealKey();
    expect(f.page.keyError).toContain('只有设备所有者');
    expect(f.page.secretKey).toBe('');
    expect(f.page.keyVisible).toBe(false);
    expect(f.page.keyBusy).toBe(false);
    expect(f.management.revealDeviceKeyV2).toHaveBeenCalledTimes(1);
    expect(f.management.rotateDeviceKeyV2).not.toHaveBeenCalled();
    expect(f.management.deleteDeviceV2).not.toHaveBeenCalled();
    expect(f.data.auth).toBe(originalAuth);
    expect(f.device).toEqual(original);
    f.page.ngOnDestroy();
  });

  it.each([
    [403, 'DEVICE_KEY_RECENT_AUTH_REQUIRED', '请先退出并重新登录'],
    [503, 'DEVICE_KEY_STEP_UP_UNAVAILABLE', '安全校验暂时不可用'],
    [403, 'DEVICE_FORBIDDEN', '只有设备所有者'],
  ])('distinguishes Key rotate errors %s/%s and retains the original transaction id', async (httpStatus, code, hint) => {
    const f = harness(), original = structuredClone(f.device);
    f.management.rotateDeviceKeyV2.mockRejectedValue(new GatewayHttpError({ httpStatus, code, message: 'Rejected' }));
    await f.page.refreshKey();
    expect(f.page.keyError).toContain(hint);
    expect(f.page.secretKey).toBe('');
    expect(f.page.keyBusy).toBe(false);
    expect(f.management.rotateDeviceKeyV2).toHaveBeenCalledTimes(1);
    expect(f.management.revealDeviceKeyV2).not.toHaveBeenCalled();
    expect(f.device).toEqual(original);
    expect((f.page as any).rotateIdempotencyKey).toBe(f.management.rotateDeviceKeyV2.mock.calls[0][1]);
    f.page.ngOnDestroy();
  });

  it.each(['copyKey', 'showAuthKey'] as const)('does not apply a delayed %s after an account switch', async method => {
    const f = harness();
    const copy = vi.spyOn(f.page as any, 'writeClipboard').mockResolvedValue(undefined);
    const pending = f.page[method]();
    expect(f.management.revealDeviceKeyV2).toHaveBeenCalledOnce();
    ++f.data.sessionEpoch;
    f.data.authDataChanged.next();
    await pending;
    expect(f.page.secretKey).toBe('');
    expect(f.page.displayedAuthKey).toBe('');
    expect(f.page.keyVisible || f.page.showKey).toBe(false);
    expect(copy).not.toHaveBeenCalled();
    f.page.ngOnDestroy();
  });

  it('does not copy a Key or tell the owner to log out if an older gateway blocks the read', async () => {
    const f = harness(), copy = vi.spyOn(f.page as any, 'writeClipboard');
    f.management.revealDeviceKeyV2.mockRejectedValue(new GatewayHttpError({
      httpStatus: 403, code: 'DEVICE_KEY_RECENT_AUTH_REQUIRED', message: 'Rejected',
    }));
    await f.page.copyKey();
    expect(copy).not.toHaveBeenCalled();
    expect(f.page.keyError).toContain('无法读取设备 Key');
    f.page.ngOnDestroy();
  });

  it('uses the same Key error guidance without logging raw responses on the secondary reveal path', async () => {
    const f = harness(), log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    f.management.revealDeviceKeyV2.mockRejectedValue(new GatewayHttpError({
      httpStatus: 403, code: 'DEVICE_KEY_RECENT_AUTH_REQUIRED', message: 'Rejected',
    }));
    try {
      await f.page.showAuthKey();
      expect(f.notice.showToast).toHaveBeenCalledWith(expect.stringContaining('设备密钥读取失败'));
      expect(log).not.toHaveBeenCalled();
      expect(f.page.showKey).toBe(false);
    } finally { log.mockRestore(); f.page.ngOnDestroy(); }
  });

  it('owner removal clears displayed Key but does not claim local credentials were erased', async () => {
    const { page, management, notice } = harness(); page.secretKey = deviceKey;
    management.deleteDeviceV2.mockResolvedValue({ data: { brokerCleanupPending: true, realtimeRefreshPending: false } });
    expect(await (page as any).removeOwnedDevice()).toBe(true);
    expect(page.secretKey).toBe('');
    expect(notice.showToast).toHaveBeenCalledWith('云端授权已撤销，通信清理中；本地权限尚未确认清除');
  });

  it('confirms independent registration removal before waiting for local cleanup and keeps another card explicit', async () => {
    const f = harness(); f.page.secretKey = deviceKey;
    let release!: (value: undefined) => void, settled = false;
    const pending = new Promise<undefined>(resolve => { release = resolve; });
    const find = vi.spyOn(CapacitorWiFiProvAllocationStore.prototype, 'findDevice').mockReturnValueOnce(pending);
    f.management.deleteDeviceV2.mockResolvedValue({ data: { brokerCleanupPending: false,
      realtimeRefreshPending: false, rootDisposition: 'retained_for_other_registration' } });
    try {
      const work = (f.page as any).removeOwnedDevice().then((result: boolean) => { settled = true; return result; });
      await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
      expect(f.page.secretKey).toBe(''); expect(settled).toBe(false);
      expect(f.users.forgetOwnedDevice).toHaveBeenCalledExactlyOnceWith(logicalDeviceId);
      expect(f.notice.showToast).toHaveBeenCalledWith('设备已移除；同一设备的其它设备卡保留，本地权限尚未确认清除');
      release(undefined); expect(await work).toBe(true);
    } finally { release(undefined); find.mockRestore(); f.page.ngOnDestroy(); }
  });

  it('keeps a confirmed Key rotation when local shared-root invalidation fails', async () => {
    const f = harness();
    const native = vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(true);
    const secret = new Uint8Array(32).fill(3);
    const load = vi.spyOn(CapacitorBleControllerCredentialStore.prototype, 'load').mockResolvedValue({ logicalDeviceId,
      rootCredentialRef: 'root', cloudContext: { credentialVersion: 1 }, controllerSecret: secret } as any);
    const invalidate = vi.spyOn(CapacitorBleControllerCredentialStore.prototype, 'invalidateRootReferences').mockRejectedValue(Error('disk'));
    f.management.rotateDeviceKeyV2.mockResolvedValue({ status: 200, data: { logicalDeviceId,
      credentialVersion: 2, locator: 'locator-v2', deviceKey: 'B'.repeat(43) } });
    try {
      await f.page.refreshKey();
      expect(invalidate).toHaveBeenCalledExactlyOnceWith('root'); expect(secret.some(Boolean)).toBe(false);
      expect(f.device.credentialVersion).toBe(2); expect(f.page.secretKey).toBe('B'.repeat(43));
      expect((f.page as any).rotateIdempotencyKey).toBe('');
      expect(f.page.keyError).toContain('Key 已刷新'); expect(f.page.keyError).toContain('本机');
    } finally { load.mockRestore(); invalidate.mockRestore(); native.mockRestore(); f.page.ngOnDestroy(); }
  });

  it('reports local allocation cleanup failure separately from confirmed cloud removal', async () => {
    const { page, management, notice } = harness();
    management.deleteDeviceV2.mockResolvedValue({ data: { brokerCleanupPending: false, realtimeRefreshPending: false } });
    const find = vi.spyOn(CapacitorWiFiProvAllocationStore.prototype, 'findDevice').mockRejectedValue(Error('disk'));
    try {
      expect(await (page as any).removeOwnedDevice()).toBe(true);
      expect(notice.showToast).toHaveBeenCalledWith('设备已移除，本机授权或未决记录待核对；其它设备卡不受影响');
    } finally { find.mockRestore(); }
  });

  it('keeps the owned card while DELETE is pending and when the response is lost', async () => {
    const { page, management, users } = harness();
    let fail!: (error: Error) => void;
    management.deleteDeviceV2.mockReturnValueOnce(new Promise((_, reject) => { fail = reject; }));
    try {
      const pending = (page as any).removeOwnedDevice();
      expect(management.deleteDeviceV2).toHaveBeenCalledExactlyOnceWith(logicalDeviceId);
      expect(users.forgetOwnedDevice).not.toHaveBeenCalled();
      fail(new Error('offline'));
      await expect(pending).resolves.toBe(false);
      expect(users.forgetOwnedDevice).not.toHaveBeenCalled();
    } finally { page.ngOnDestroy(); }
  });

  it('does not let an account switch during DELETE clean native records', async () => {
    const { page, management, data, users } = harness();
    const find = vi.spyOn(CapacitorWiFiProvAllocationStore.prototype, 'findDevice');
    management.deleteDeviceV2.mockImplementationOnce(async () => { data.sessionEpoch++; return { data: {} }; });
    try {
      expect(await (page as any).removeOwnedDevice()).toBe(false);
      expect(find).not.toHaveBeenCalled();
      expect(users.forgetOwnedDevice).not.toHaveBeenCalled();
    } finally { find.mockRestore(); }
  });

  it('pure BLE removal completes cloud work without claiming local erasure or requiring a Key', async () => {
    const { page, device, management, notice, users } = harness();
    device.deviceType = 'ble';
    device.cloudEnabled = false;
    device.credentialVersion = null;
    management.deleteDeviceV2.mockResolvedValue({ data: { brokerCleanupPending: false, realtimeRefreshPending: false } });
    expect(await (page as any).removeOwnedDevice()).toBe(true);
    expect(management.deleteDeviceV2).toHaveBeenCalledExactlyOnceWith(logicalDeviceId);
    expect(users.forgetOwnedDevice).toHaveBeenCalledExactlyOnceWith(logicalDeviceId);
    expect(management.revealDeviceKeyV2).not.toHaveBeenCalled();
    expect(notice.showToast).toHaveBeenCalledWith('设备已从云端移除；本地权限尚未确认清除');
  });

  it.each([false, true])('distinguishes cloud owner removal from shared-member exit: shared=%s', async shared => {
    const { page, device, alerts, management, sharing } = harness('cancel');
    device.config.isShared = shared;
    device.data.shareId = 'legacy_before';
    (page as any).bindDevice();
    await page.showUnbindConfirm();
    const options = alerts.create.mock.calls[0][0];
    expect(options.header).toBe(shared ? '确认退出分享' : '确认移除设备');
    expect(options.buttons[1].text).toBe(shared ? '退出分享' : '移除设备');
    if (!shared) expect(options.message).toContain('仅重启或移除云端记录不代表本地权限已清除');
    expect(management.deleteDeviceV2).not.toHaveBeenCalled();
    expect(sharing.leaveShare).not.toHaveBeenCalled();
  });

  it.each(['owner', 'new-grant', 'account', 'device', 'cached-view'])(
    'does not redirect an open exit confirmation after a change of %s', async change => {
      const f = harness();
      f.device.config.isShared = true;
      f.device.data.shareId = 'before';
      const remove = vi.spyOn(f.page as any, 'removeOwnedDevice').mockResolvedValue(true);
      f.alert.present.mockImplementation(async () => {
        if (change === 'owner') f.device.config.isShared = false;
        if (change === 'new-grant') f.device.data.shareId = 'new-grant';
        if (change === 'account') f.data.sessionEpoch++;
        if (change === 'device') f.device.id = 'other';
        if (change === 'cached-view') { f.page.ionViewWillLeave(); f.page.ionViewWillEnter(); }
      });
      await f.page.showUnbindConfirm();
      expect(f.alert.present).toHaveBeenCalledOnce();
      expect(remove).not.toHaveBeenCalled();
      expect(f.sharing.leaveShare).not.toHaveBeenCalled();
      expect(f.data.forgetReceivedShare).not.toHaveBeenCalled();
      expect(f.nav.navigateRoot).not.toHaveBeenCalled();
    },
  );

  it('binds a shared card exit to the displayed grant and forgets that grant on confirmed success', async () => {
    const f = harness();
    f.device.config.isShared = true;
    f.device.data.shareId = 'legacy_before';
    f.sharing.leaveShare.mockResolvedValue({ logicalDeviceId, share: { shareId: 'legacy_before', state: 'revoked' } });
    await f.page.showUnbindConfirm();
    expect(f.alert.onDidDismiss).toHaveBeenCalledOnce();
    expect(f.sharing.leaveShare).toHaveBeenCalledExactlyOnceWith(logicalDeviceId, 'legacy_before');
    expect(f.sharing.listReceived).not.toHaveBeenCalled();
    expect(f.data.forgetReceivedShare).toHaveBeenCalledExactlyOnceWith(logicalDeviceId, 'legacy_before');
    expect(f.nav.navigateRoot).toHaveBeenCalledExactlyOnceWith('/');
  });

  it('resolves an older shared card without a grant ID before asking for confirmation', async () => {
    const f = harness();
    f.device.config.isShared = true;
    f.sharing.listReceived.mockResolvedValue([{ logicalDeviceId, name: 'Desk light',
      share: { state: 'active', shareId: 'legacy_grant' } }]);
    f.sharing.leaveShare.mockResolvedValue({ logicalDeviceId, share: { shareId: 'legacy_grant', state: 'revoked' } });
    await f.page.showUnbindConfirm();
    expect(f.sharing.listReceived).toHaveBeenCalledBefore(f.alerts.create);
    expect(f.alerts.create.mock.calls[0][0].subHeader).toBe('Desk light');
    expect(f.alert.onDidDismiss).toHaveBeenCalledBefore(f.sharing.leaveShare);
    expect(f.sharing.leaveShare).toHaveBeenCalledExactlyOnceWith(logicalDeviceId, 'legacy_grant');
  });

  it('ignores duplicate exit taps and drops a late grant lookup after switching accounts', async () => {
    const f = harness();
    f.device.config.isShared = true;
    let release!: (rows: any[]) => void;
    f.sharing.listReceived.mockReturnValue(new Promise<any[]>(resolve => { release = resolve; }));
    const first = f.page.showUnbindConfirm();
    const second = f.page.showUnbindConfirm();
    f.data.auth.uuid = 'other-account';
    f.data.sessionEpoch++;
    release([{ logicalDeviceId, name: 'Desk light', share: { state: 'active', shareId: 'old' } }]);
    await Promise.all([first, second]);
    expect(f.sharing.listReceived).toHaveBeenCalledOnce();
    expect(f.alerts.create).not.toHaveBeenCalled();
    expect(f.sharing.leaveShare).not.toHaveBeenCalled();
    expect(f.nav.navigateRoot).not.toHaveBeenCalled();
  });

  it('does not launch the owner action when an owned card becomes shared during confirmation', async () => {
    const f = harness();
    const remove = vi.spyOn(f.page as any, 'removeOwnedDevice').mockResolvedValue(true);
    f.alert.onDidDismiss.mockImplementation(async () => {
      f.device.config.isShared = true;
      f.device.data.shareId = 'new';
      return { role: 'confirm' };
    });
    await f.page.showUnbindConfirm();
    expect(remove).not.toHaveBeenCalled();
    expect(f.sharing.leaveShare).not.toHaveBeenCalled();
    expect(f.nav.navigateRoot).not.toHaveBeenCalled();
  });

  it('does not open a confirmation if no active grant is available for an old card', async () => {
    const f = harness();
    f.device.config.isShared = true;
    await f.page.showUnbindConfirm();
    expect(f.alerts.create).not.toHaveBeenCalled();
    expect(f.sharing.leaveShare).not.toHaveBeenCalled();
    expect(f.notice.showToast).toHaveBeenCalledWith(expect.stringContaining('刷新'));
  });

  it.each(['replaced', 'wrong-receipt', 'account'])('protects the new card on %s before the exit response', async change => {
    const f = harness();
    f.device.config.isShared = true;
    f.device.data.shareId = 'before';
    f.sharing.leaveShare.mockImplementation(async () => {
      if (change === 'replaced') f.device.data.shareId = 'after';
      if (change === 'account') f.data.sessionEpoch++;
      return { logicalDeviceId, share: { shareId: change === 'wrong-receipt' ? 'after' : 'before', state: 'revoked' } };
    });
    await f.page.showUnbindConfirm();
    expect(f.sharing.leaveShare).toHaveBeenCalledExactlyOnceWith(logicalDeviceId, 'before');
    if (change === 'replaced') expect(f.data.forgetReceivedShare).toHaveBeenCalledExactlyOnceWith(logicalDeviceId, 'before');
    else expect(f.data.forgetReceivedShare).not.toHaveBeenCalled();
    expect(f.nav.navigateRoot).not.toHaveBeenCalled();
    expect(f.users.getAllInfo).not.toHaveBeenCalled();
  });

  it('unsupported mixed/gateway removal does not pretend the device was removed', async () => {
    const { page, management, notice, users } = harness();
    management.deleteDeviceV2.mockRejectedValue(new GatewayHttpError({ httpStatus: 409,
      code: 'DEVICE_V2_REMOVAL_LOCAL_LIFECYCLE_REQUIRED', message: 'Unavailable' }));
    expect(await (page as any).removeOwnedDevice()).toBe(false);
    expect(users.forgetOwnedDevice).not.toHaveBeenCalled();
    expect(notice.showToast).toHaveBeenCalledWith('该接入类型的移除流程尚未开放，设备未被移除');
  });

  it('does not fall back to the removed legacy deletion API', async () => {
    const { page, device, management, notice } = harness();
    device.config.mode = 'legacy';
    expect(await (page as any).removeOwnedDevice()).toBe(false);
    expect(management.deleteDeviceV2).not.toHaveBeenCalled();
    expect(notice.showToast).toHaveBeenCalledWith('当前仅支持 V2 设备移除，请先确认设备接入类型');
  });

  it('keeps one idempotency key when a rotate response must be retried', async () => {
    const { page, device, management } = harness();
    management.rotateDeviceKeyV2
      .mockRejectedValueOnce(new Error('timeout'))
      .mockResolvedValueOnce({
        status: 200,
        data: {
          logicalDeviceId,
          credentialVersion: 2,
          locator: 'locator-v2',
          deviceKey: 'B'.repeat(43),
        },
      });

    await page.refreshKey();
    await page.refreshKey();

    expect(management.rotateDeviceKeyV2).toHaveBeenCalledTimes(2);
    expect(management.rotateDeviceKeyV2.mock.calls[0][1]).toBe(
      management.rotateDeviceKeyV2.mock.calls[1][1],
    );
    expect(device.credentialVersion).toBe(2);
    expect(device.locator).toBe('locator-v2');
    expect(page.secretKey).toBe('B'.repeat(43));
  });

  it('never offers the add-device guide as an alternative to reconfiguration', async () => {
    const { page, nav, alerts } = harness();
    try {
      for (const profile of [localCapabilities, cloudBetaCapabilities]) {
        environment.deployment = profile;
        expect(page.managementMenuItems.some(item => item.id === 'guide' || item.route?.startsWith('/guide'))).toBe(false);
        page.selectMenuItem({ id: 'guide', title: '设备配置' });
      }
      await page.startReconfigure();
      await page.startGatewayEnrollment();
      expect(alerts.create).not.toHaveBeenCalled();
      expect(nav.navigateForward).not.toHaveBeenCalled();
    } finally { page.ngOnDestroy(); }
  });

  it.each(['startReconfigure', 'refreshKey'] as const)(
    'discards a delayed %s dialog after leaving the original page', async action => {
      const { page, alerts, alert, nav, management } = harness();
      try {
        const opening = page[action]();
        const duplicate = page[action]();
        page.ionViewWillLeave();
        page.ionViewWillEnter();
        await Promise.all([opening, duplicate]);
        expect(alerts.create).toHaveBeenCalledOnce();
        expect(alert.remove).toHaveBeenCalledOnce();
        expect(alert.present).not.toHaveBeenCalled();
        expect(nav.navigateForward).not.toHaveBeenCalled();
        expect(management.rotateDeviceKeyV2).not.toHaveBeenCalled();
      } finally { page.ngOnDestroy(); }
    },
  );

  it.each(['startReconfigure', 'refreshKey'] as const)(
    'dismisses the open %s confirmation on an account change and ignores late confirmation', async action => {
      const { page, alert, data, nav, management } = harness();
      try {
        alert.onDidDismiss.mockImplementationOnce(async () => {
          data.sessionEpoch++;
          data.authDataChanged.next();
          return { role: 'confirm' };
        });
        await page[action]();
        expect(alert.present).toHaveBeenCalledOnce();
        expect(alert.dismiss).toHaveBeenCalledOnce();
        expect(nav.navigateForward).not.toHaveBeenCalled();
        expect(management.rotateDeviceKeyV2).not.toHaveBeenCalled();
      } finally { page.ngOnDestroy(); }
    },
  );

  it('rechecks the original device after the reset confirmation', async () => {
    const { page, device, alert, nav } = harness();
    try {
      alert.onDidDismiss.mockImplementationOnce(async () => {
        device.cloudEnabled = false;
        return { role: 'confirm' };
      });
      await page.startReconfigure();
      expect(alert.onDidDismiss).toHaveBeenCalledOnce();
      expect(page.supportsWifiProvisioning).toBe(false);
      expect(nav.navigateForward).not.toHaveBeenCalled();
    } finally { page.ngOnDestroy(); }
  });

  it('requires reset confirmation and keeps the original logical device in the route', async () => {
    const { page, nav, alerts } = harness();
    expect(page.supportsWifiProvisioning).toBe(true);

    await page.startReconfigure();

    const message = alerts.create.mock.calls[0][0].message as string;
    expect(message).toContain('仅重置网络时保留 Key');
    expect(message).toContain('清除了全部接入信息');
    expect(message).toContain('刷新 Key 并重建本地权限');
    expect(message).not.toContain('不会刷新 Key');

    expect(nav.navigateForward).toHaveBeenCalledWith('/tools/esp32-provision', {
      queryParams: { mode: 'reconfigure', logicalDeviceId },
    });
  });

  it('offers gateway enrollment only for an online owner Edge Hub', async () => {
    const { page, device, nav } = harness();
    expect(page.supportsGatewayEnrollment).toBe(true);

    await page.startGatewayEnrollment();

    expect(nav.navigateForward).toHaveBeenCalledWith(
      `/device/${encodeURIComponent(logicalDeviceId)}/gateway-enrollment`,
    );
    device.deviceType = 'wifi';
    (page as any).bindDevice();
    expect(page.supportsGatewayEnrollment).toBe(false);
  });

  it('does nothing when the reset warning is cancelled', async () => {
    const { page, nav } = harness('cancel');
    expect(page.supportsWifiProvisioning).toBe(true);

    await page.startReconfigure();

    expect(nav.navigateForward).not.toHaveBeenCalled();
  });

  it('offers reconfiguration to an activated cloud device before its first cloud login', () => {
    const { page, device } = harness();
    device.cloudLastSeenAt = null;

    (page as any).bindDevice();

    expect(page.supportsWifiProvisioning).toBe(true);
  });

  it('does not offer reconfiguration before activation or without cloud capability', () => {
    const { page, device } = harness();
    device.state = 'pending';
    (page as any).bindDevice();
    expect(page.supportsWifiProvisioning).toBe(false);

    device.state = 'active';
    device.cloudEnabled = false;
    (page as any).bindDevice();
    expect(page.supportsWifiProvisioning).toBe(false);
  });

  it('binds a cold-start deep link only after the device inventory is ready', () => {
    const { page, device, data } = harness();
    data.deviceDataLoader = new BehaviorSubject(false) as any;
    data.getDevice.mockReturnValue(undefined);

    // Recreate the page with an inventory that is still loading. User profile
    // readiness is intentionally irrelevant to a device route.
    const route = {
      paramMap: new BehaviorSubject({
        get: (name: string) => name === 'id' ? logicalDeviceId : null,
      }),
    };
    const coldPage = new DeviceSettingsPage(
      route as any,
      {} as any,
      {} as any,
      data as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      { isAvailable: false } as any,
      { showToast: vi.fn() } as any,
      { markForCheck: vi.fn() } as any,
    );
    coldPage.ngOnInit();
    expect(coldPage.loaded).toBe(false);

    data.getDevice.mockReturnValue(device);
    data.deviceDataLoader.next(true);

    expect(coldPage.loaded).toBe(true);
    expect(coldPage.device?.logicalDeviceId).toBe(logicalDeviceId);
    coldPage.ngOnDestroy();
    page.ngOnDestroy();
  });
});
