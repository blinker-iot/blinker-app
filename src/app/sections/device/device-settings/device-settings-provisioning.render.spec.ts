import { Component, Input } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, convertToParamMap, provideRouter } from '@angular/router';
import { Capacitor } from '@capacitor/core';
import { AlertController, NavController, provideIonicAngular } from '@ionic/angular/standalone';
import { provideTranslateService } from '@ngx-translate/core';
import { BehaviorSubject, Subject } from 'rxjs';
import { API } from '../../../configs/api.config';
import { BDeviceImgComponent } from '../../../core/components/b-device-img/b-device-img.component';
import { TASK_BLE_CARRIER_PROFILE } from '../../../core/device-v2/tasks/task-carrier-context';
import { AppVisibilityService } from '../../../core/services/app-visibility.service';
import { DataService } from '../../../core/services/data.service';
import { LegacyImportService } from '../../../core/services/legacy-import.service';
import { LegacyDeviceThemeService } from '../../../core/services/legacy-device-theme.service';
import type { LegacyImportRecord } from '../../../core/model/legacy-import.model';
import { DevicePanelService } from '../../../core/services/device-panel.service';
import { DeviceService } from '../../../core/services/device.service';
import { DeviceShortcutService } from '../../../core/services/device-shortcut.service';
import { DeviceV2BleService } from '../../../core/services/device-v2-ble.service';
import { DeviceV2ManagementService } from '../../../core/services/device-v2-management.service';
import { DeviceV2ManifestCache } from '../../../core/services/device-v2-manifest-cache.service';
import { DeviceV2SharingService } from '../../../core/services/device-v2-sharing.service';
import { NoticeService } from '../../../core/services/notice.service';
import { UserService } from '../../../core/services/user.service';
import { DeviceCardSettingsPanel } from '../../../home/components/device-card-settings/device-card-settings';
import { DeviceCardEditor } from '../../../home/device-card-editor.service';
import { RoomService } from '../../room/room.service';
import { environment } from '../../../../environments/environment';
import { localCapabilities } from '../../../../environments/deployment';
import { DeviceSettingsPage } from './device-settings';

@Component({ selector: 'b-device-img', template: '' })
class ImageStub { @Input() filename = ''; }
@Component({ selector: 'home-card-settings', template: '' })
class CardStub {}

const deployment = environment.deployment;
const id = 'device_11111111-1111-4111-8111-111111111111';
type Availability = 'available' | 'pending' | 'connectable' | 'unavailable';
async function render(initial: Availability = 'available', shared = false, deviceType = 'wifi') {
  environment.deployment = localCapabilities;
  const device = {
    logicalDeviceId: id, id, deviceName: id, deviceType, state: 'active', cloudEnabled: true,
    locator: 'AQEBAQEBAQEBAQEBAQEBAQ', credentialVersion: 3,
    config: { customName: '测试灯', mode: 'bbp2', isShared: shared, disabled: false }, data: {}, storage: {},
  };
  const active = new BehaviorSubject(true);
  const state = new BehaviorSubject<Availability>(initial);
  const watch = vi.fn(() => state.asObservable());
  const connect = vi.fn().mockImplementation(async () => {
    state.next('available');
    return 'available';
  });
  const request = vi.fn().mockResolvedValue('accepted'), query = vi.fn().mockResolvedValue('ready');
  const nav = vi.fn(), alert = vi.fn();
  const records = new BehaviorSubject<LegacyImportRecord[]>([]);
  const themes = { read: vi.fn().mockReturnValue('legacy'), readNative: vi.fn().mockReturnValue('modern') };
  const route = new BehaviorSubject(convertToParamMap({ id }));
  const data = {
    auth: { uuid: 'owner' }, sessionEpoch: 1, authDataChanged: new Subject<void>(), room: { list: [], dict: {} },
    device: { dict: { [id]: device } },
    deviceDataLoader: new BehaviorSubject(true), getDevice: (name: string) => name === id ? device : undefined,
  };
  await TestBed.configureTestingModule({ imports: [DeviceSettingsPage], providers: [
    provideRouter([]), provideIonicAngular({ animated: false }), provideTranslateService(),
    { provide: ActivatedRoute, useValue: { paramMap: route } },
    { provide: DataService, useValue: data }, { provide: AppVisibilityService, useValue: { active } },
    { provide: LegacyImportService, useValue: { records } },
    { provide: LegacyDeviceThemeService, useValue: themes },
    { provide: DeviceV2BleService, useValue: {
      watchProvisioningSwitch: watch, connectProvisioningSwitch: connect,
      requestProvisioningSwitch: request, queryProvisioningSwitch: query,
    } },
    { provide: TASK_BLE_CARRIER_PROFILE, useValue: null },
    { provide: NavController, useValue: { navigateForward: nav } },
    { provide: AlertController, useValue: { create: alert } },
    ...[UserService, DeviceService, DeviceV2SharingService, DeviceV2ManagementService, DeviceV2ManifestCache,
      DeviceShortcutService, NoticeService, DevicePanelService, RoomService].map(provide => ({ provide, useValue: {} })),
  ] }).overrideComponent(DeviceSettingsPage, {
    remove: { imports: [BDeviceImgComponent, DeviceCardSettingsPanel], providers: [DeviceCardEditor] },
    add: { imports: [ImageStub, CardStub], providers: [
      { provide: DeviceCardEditor, useValue: { cancel: vi.fn(), error: () => '' } },
    ] },
  }).compileComponents();
  const fixture = TestBed.createComponent(DeviceSettingsPage);
  const root = fixture.nativeElement as HTMLElement;
  const button = (label: string) => Array.from(root.querySelectorAll<HTMLButtonElement>('.reconfigure-card button'))
    .find(item => item.textContent?.trim() === label);
  const text = () => root.querySelector('.provisioning-switch')?.textContent ?? '';
  const click = (label: string) => { button(label)!.click(); fixture.detectChanges(); };
  const settle = async () => { await Promise.resolve(); fixture.detectChanges(); };
  fixture.detectChanges();
  // Ionic queues fullscreen measurement after its first render, then renders
  // once more with the measured insets. Drain both reads before tearing down.
  await fixture.whenStable();
  for (let frame = 0; frame < 3; frame++) await new Promise(requestAnimationFrame);
  return { device, active, state, data, watch, connect, request, query, nav, alert, route, fixture, button, text, click, settle,
    root, records, themes };
}

describe('first Bluetooth administration on an existing QA card', () => {
  const label = '核对原设备';
  const previous = Object.getOwnPropertyDescriptor(environment, 'cloudPhoneBleTaskCarrier');
  const profile = (override: object = {}) => Object.defineProperty(environment, 'cloudPhoneBleTaskCarrier', {
    configurable: true, enumerable: true, value: {
      contract: 'admin-ble-tasks/3', sealed: true, bindings: [{
        authority: API.BASE_URL, accountId: 'owner', deviceId: id, authorityOperation: 1,
        snapshotBudget: { maxTargets: 4, maxRecords: 4 }, ...override,
      }],
    },
  });
  beforeEach(() => {
    vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(true);
    profile();
  });
  afterEach(() => {
    TestBed.resetTestingModule();
    vi.restoreAllMocks();
    environment.deployment = deployment;
    if (previous) Object.defineProperty(environment, 'cloudPhoneBleTaskCarrier', previous);
    else Reflect.deleteProperty(environment, 'cloudPhoneBleTaskCarrier');
  });

  it('opens only the original card check, without a reset dialog, switch, or duplicate navigation', async () => {
    const f = await render('unavailable', false, 'diy');
    const action = f.button(label)!;
    const card = action.closest('section')!;
    expect(card.querySelector('h2')?.textContent).toBe('首次开通蓝牙管理');
    expect(card.textContent).toContain('双路固件');
    expect(card.textContent).toContain('保留原设备卡和授权码');
    expect(card.textContent).toContain('设备确认后再发送所选 Wi-Fi 配置');
    expect(f.button('开始')).toBeDefined();
    expect(f.nav).not.toHaveBeenCalled();
    action.click(); action.click(); await f.settle();
    expect(f.nav).toHaveBeenCalledExactlyOnceWith('/tools/esp32-provision', {
      queryParams: { mode: 'original-admin', logicalDeviceId: id },
    });
    expect(f.alert).not.toHaveBeenCalled();
    expect(f.connect).not.toHaveBeenCalled();
    expect(f.request).not.toHaveBeenCalled();
    expect(f.query).not.toHaveBeenCalled();
  });

  it.each(['ordinary', 'other account', 'other card', 'rebind', 'web', 'shared'])('hides and denies entry for %s', async kind => {
    if (kind === 'ordinary') Reflect.deleteProperty(environment, 'cloudPhoneBleTaskCarrier');
    if (kind === 'other account') profile({ accountId: 'other' });
    if (kind === 'other card') profile({ deviceId: 'device_22222222-2222-4222-8222-222222222222' });
    if (kind === 'rebind') profile({ authorityOperation: 2 });
    if (kind === 'web') vi.mocked(Capacitor.isNativePlatform).mockReturnValue(false);
    const f = await render('unavailable', kind === 'shared', 'diy');
    expect(f.button(label)).toBeUndefined();
    await f.fixture.componentInstance.startOriginalAdmin();
    expect(f.nav).not.toHaveBeenCalled();
  });

  it('blocks a selected or pending provisioning switch and a busy Key operation', async () => {
    const f = await render('available', false, 'diy');
    const page = f.fixture.componentInstance;
    page.keyOperation = 'rotate';
    await page.startOriginalAdmin();
    page.keyOperation = '';
    f.click('切换到蓝牙配网');
    expect(f.button(label)?.disabled).toBe(true);
    await page.startOriginalAdmin();
    f.click('取消');
    f.state.next('pending'); await f.settle();
    expect(f.button(label)?.disabled).toBe(true);
    await page.startOriginalAdmin();
    expect(f.nav).not.toHaveBeenCalled();
    expect(f.request).not.toHaveBeenCalled();
    expect(f.query).not.toHaveBeenCalled();
  });

  it.each(['leave', 'pause', 'credential', 'revoked', 'missing key', 'epoch'])('rechecks stale clicks after %s', async change => {
    const f = await render('unavailable', false, 'diy');
    const action = f.button(label)!;
    if (change === 'leave') f.fixture.componentInstance.ionViewWillLeave();
    if (change === 'pause') f.active.next(false);
    if (change === 'credential') f.device.credentialVersion++;
    if (change === 'revoked') f.device.config.isShared = true;
    if (change === 'missing key') f.device.locator = '';
    if (change === 'epoch') f.data.sessionEpoch++;
    action.click(); await f.settle();
    expect(f.nav).not.toHaveBeenCalled();
    expect(f.request).not.toHaveBeenCalled();
  });
});

describe('authorized network mode in device settings', () => {
  afterEach(() => { TestBed.resetTestingModule(); environment.deployment = deployment; });

  it('uses the active native or unique original source theme without replacing controls or granting owner access', async () => {
    const { data, device, fixture, root, records, themes, nav } = await render();
    const source: LegacyImportRecord = { sourceCollection: 'devices', sourceId: 'a'.repeat(24),
      logicalDeviceId: id, snapshot: { displayName: '旧灯' } };
    const classic = () => root.classList.contains('original-settings');
    const refresh = () => { data.deviceDataLoader.next(true); fixture.detectChanges(); };
    const names = () => Array.from(root.querySelectorAll('.menu-row .menu-title'), e => e.textContent);
    const current = names();
    expect(current).toContain('设备共享');
    expect(classic()).toBe(false);
    themes.readNative.mockReturnValue('legacy');
    Object.assign(data.auth, { accessToken: 'fixture' });
    refresh();
    expect(classic()).toBe(true);
    expect(root.querySelector('.device-name-row h1')?.textContent).toContain('设备名称');
    expect(root.querySelector('.change-icon')?.textContent).toContain('修改设备图片');
    expect(names()).toEqual(current);
    themes.readNative.mockReturnValue('modern');
    fixture.componentInstance.ionViewWillEnter();
    fixture.detectChanges();
    expect(classic()).toBe(false);
    records.next([source]);
    fixture.detectChanges();
    expect(themes.read).toHaveBeenCalledWith(source);
    expect(classic()).toBe(true);
    expect(names()).toEqual(current);
    records.next([source, { ...source, sourceId: 'b'.repeat(24) }]);
    fixture.detectChanges();
    expect(classic()).toBe(false);
    records.next([source]);
    device.config.isShared = true;
    refresh();
    expect(classic()).toBe(false);
    expect(root.querySelector('.change-icon, .access-card, .rename-button')).toBeNull();
    expect(names()).not.toContain('设备共享');
    expect(nav).not.toHaveBeenCalled();
  });

  it('acquires Direct only on tap and holds it after negotiation until the settings page leaves', async () => {
    const f = await render('connectable');
    expect(f.connect).not.toHaveBeenCalled();
    expect(f.button('切换到热点配网')).toBeUndefined();
    const button = f.button('连接设备蓝牙')!;
    button.click(); button.click(); await f.settle();
    expect(f.connect).toHaveBeenCalledExactlyOnceWith(id, expect.any(AbortSignal));
    const signal = f.connect.mock.calls[0][1] as AbortSignal;
    expect(signal.aborted).toBe(false);
    expect(f.button('连接设备蓝牙')).toBeUndefined();
    f.click('切换到热点配网');
    expect(f.button('确认切换')).toBeDefined();
    expect(f.request).not.toHaveBeenCalled();
    f.fixture.componentInstance.ionViewWillLeave();
    expect(signal.aborted).toBe(true);
    expect(f.query).not.toHaveBeenCalled();
  });

  it.each(['unavailable', 'unsupported', 'throw'])('offers manual setup on %s without revealing internal details', async outcome => {
    const f = await render('connectable');
    if (outcome === 'throw') f.connect.mockRejectedValueOnce(Error('RAW_PRIVATE_FAILURE'));
    else f.connect.mockResolvedValueOnce(outcome);
    f.click('连接设备蓝牙'); await f.settle();
    expect(f.connect.mock.calls[0][1].aborted).toBe(true);
    expect(f.text()).not.toContain('RAW_PRIVATE_FAILURE');
    expect(f.button('手动配网')?.disabled).toBe(false);
    expect(f.text()).toContain(outcome === 'unsupported' ? '请使用手动配网' : '暂时无法连接');
    expect(!!f.button('连接设备蓝牙')).toBe(outcome !== 'unsupported');
    expect(f.request).not.toHaveBeenCalled();
    expect(f.query).not.toHaveBeenCalled();
  });

  it('does not trust a late available promise when the owner already disconnected', async () => {
    const f = await render('connectable');
    f.connect.mockImplementationOnce(async () => {
      f.state.next('available'); f.state.next('connectable');
      return 'available';
    });
    f.click('连接设备蓝牙'); await f.settle();
    expect(f.connect.mock.calls[0][1].aborted).toBe(true);
    expect(f.button('切换到热点配网')).toBeUndefined();
    expect(f.button('连接设备蓝牙')?.disabled).toBe(false);
    expect(f.request).not.toHaveBeenCalled();
  });

  it.each(['background', 'account', 'key', 'route', 'revoked', 'destroy'])(
    'retires the settings connection on %s and ignores late negotiation', async change => {
      const f = await render('connectable');
      let resolve!: (result: string) => void;
      f.connect.mockImplementationOnce(() => new Promise<string>(done => resolve = done));
      f.click('连接设备蓝牙');
      const signal = f.connect.mock.calls[0][1] as AbortSignal;
      expect(f.text()).toContain('正在连接');
      if (change === 'background') f.active.next(false);
      if (change === 'account') { f.data.sessionEpoch++; f.data.authDataChanged.next(); }
      if (change === 'key') { f.device.credentialVersion++; f.data.deviceDataLoader.next(true); }
      if (change === 'route') f.route.next(convertToParamMap({ id: 'other' }));
      if (change === 'revoked') { f.device.config.isShared = true; f.data.deviceDataLoader.next(true); }
      if (change === 'destroy') f.fixture.destroy();
      expect(signal.aborted).toBe(true);
      resolve('available');
      if (change !== 'destroy') {
        await f.settle();
        expect(f.button('切换到热点配网')).toBeUndefined();
      }
      expect(f.connect).toHaveBeenCalledOnce();
      expect(f.query).not.toHaveBeenCalled();
      expect(f.request).not.toHaveBeenCalled();
    });

  it('gives a concurrent pending receipt priority over connection or switch controls', async () => {
    const f = await render('connectable');
    f.connect.mockImplementationOnce(async () => {
      f.state.next('pending');
      return 'unavailable';
    });
    f.click('连接设备蓝牙'); await f.settle();
    expect(f.button('连接设备蓝牙')).toBeUndefined();
    expect(f.button('切换到热点配网')).toBeUndefined();
    expect(f.button('核对上次结果')?.disabled).toBe(false);
    expect(f.button('连接设备核对')?.disabled).toBe(false);
    expect(f.query).not.toHaveBeenCalled();
    expect(f.request).not.toHaveBeenCalled();
  });

  it.each([['蓝牙', 'ble'], ['热点', 'softap']])('confirms %s explicitly, suppresses duplicates and checks only on tap', async (name, target) => {
    const f = await render();
    f.click('切换到' + name + '配网');
    expect(f.text()).toContain('这台设备进入' + name);
    f.click('取消');
    expect(f.request).not.toHaveBeenCalled();
    f.click('切换到' + name + '配网');
    const confirm = f.button('确认切换')!;
    confirm.click(); confirm.click();
    await f.settle();
    expect(f.request).toHaveBeenCalledExactlyOnceWith(id, target, expect.any(AbortSignal));
    expect(f.text()).toContain('已收到请求');
    expect(f.text()).not.toContain('已进入');
    f.state.next('pending'); f.state.next('unavailable'); f.state.next('available');
    await f.settle();
    expect(f.button('切换到蓝牙配网')).toBeUndefined();
    expect(f.button('开始')?.disabled).toBe(true);
    expect(f.query).not.toHaveBeenCalled();
    f.click('核对上次结果'); await f.settle();
    expect(f.query).toHaveBeenCalledExactlyOnceWith(id, expect.any(AbortSignal));
    expect(f.request).toHaveBeenCalledOnce();
    expect(f.text()).toContain('已进入配网模式');
    expect(f.text()).toContain('保持联网');
    if (target === 'softap') expect(f.text()).toContain('再连接设备热点');
    expect(f.nav).not.toHaveBeenCalled();
    expect(f.alert).not.toHaveBeenCalled();
    f.click('继续配网');
    expect(f.nav).toHaveBeenCalledExactlyOnceWith('/tools/esp32-provision', {
      queryParams: { mode: 'reconfigure', logicalDeviceId: id, preferredTransport: target },
    });
  });

  it('offers an explicit check on the new bearer after a signed acknowledgement and Direct disconnect', async () => {
    const f = await render();
    expect(f.button('连接设备核对')).toBeUndefined();
    f.click('切换到热点配网'); f.click('确认切换'); await f.settle();
    f.state.next('unavailable'); await f.settle();
    expect(f.text()).toContain('保持手机联网');
    expect(f.nav).not.toHaveBeenCalled();
    f.nav.mockResolvedValueOnce(true);
    const check = f.button('连接设备核对')!;
    check.click(); check.click();
    f.click('核对上次结果');
    await f.settle();
    expect(f.nav).toHaveBeenCalledExactlyOnceWith('/tools/esp32-provision', {
      queryParams: { mode: 'reconfigure', logicalDeviceId: id, verifySwitch: '1', preferredTransport: 'softap' },
    });
    expect(f.query).not.toHaveBeenCalled();
    expect(f.request).toHaveBeenCalledOnce();
    expect(f.button('开始')?.disabled).toBe(true);
    expect(f.button('继续配网')).toBeUndefined();
  });

  it('reads the live journal state on return from a verification that cleared the receipt', async () => {
    const f = await render('pending');
    f.nav.mockResolvedValueOnce(true);
    f.click('连接设备核对'); await f.settle();
    f.fixture.componentInstance.ionViewWillLeave();
    expect(f.state.observed).toBe(false);
    f.state.next('available');
    f.fixture.componentInstance.ionViewWillEnter();
    await f.settle();
    expect(f.watch).toHaveBeenCalledTimes(2);
    expect(f.button('连接设备核对')).toBeUndefined();
    expect(f.button('核对上次结果')).toBeUndefined();
    expect(f.button('切换到热点配网')?.disabled).toBe(false);
    expect(f.request).not.toHaveBeenCalled();
    expect(f.query).not.toHaveBeenCalled();
  });

  it('keeps restored receipts pending when the verification route fails, without guessing a target', async () => {
    const f = await render('pending');
    f.nav.mockRejectedValueOnce(Error('INTERNAL_ROUTE_FAILURE'));
    f.click('连接设备核对'); await f.settle();
    expect(f.nav).toHaveBeenCalledExactlyOnceWith('/tools/esp32-provision', {
      queryParams: { mode: 'reconfigure', logicalDeviceId: id, verifySwitch: '1' },
    });
    expect(f.text()).toContain('仍待确认');
    expect(f.text()).not.toContain('INTERNAL_ROUTE_FAILURE');
    expect(f.button('连接设备核对')?.disabled).toBe(false);
    expect(f.button('开始')?.disabled).toBe(true);
    expect(f.query).not.toHaveBeenCalled();
    expect(f.request).not.toHaveBeenCalled();
  });

  it('never uses an unacknowledged selection as the target of a check', async () => {
    const f = await render();
    f.request.mockResolvedValueOnce('unknown');
    f.click('切换到蓝牙配网'); f.click('确认切换'); await f.settle();
    f.click('连接设备核对'); await f.settle();
    expect(f.nav).toHaveBeenCalledExactlyOnceWith('/tools/esp32-provision', {
      queryParams: { mode: 'reconfigure', logicalDeviceId: id, verifySwitch: '1' },
    });
    expect(f.request).toHaveBeenCalledOnce();
  });

  it('does not navigate on a stale check button after owner access was revoked', async () => {
    const f = await render('pending');
    const check = f.button('连接设备核对')!;
    f.device.config.isShared = true;
    check.click(); await f.settle();
    expect(f.nav).not.toHaveBeenCalled();
    expect(f.request).not.toHaveBeenCalled();
    expect(f.query).not.toHaveBeenCalled();
  });

  it('restores only manual status checks for a pending action and never retries a lost query', async () => {
    const f = await render('pending');
    f.query.mockRejectedValueOnce(Error('RAW_FAILURE_PRIVATE'));
    f.click('核对上次结果'); await f.settle();
    expect(f.text()).toContain('尚未确认');
    expect(f.text()).not.toContain('RAW_FAILURE_PRIVATE');
    f.fixture.componentInstance.ionViewWillLeave();
    f.fixture.componentInstance.ionViewWillEnter();
    await f.settle();
    expect(f.query).toHaveBeenCalledOnce();
    expect(f.request).not.toHaveBeenCalled();
    expect(f.button('核对上次结果')?.disabled).toBe(false);
    f.click('核对上次结果'); await f.settle();
    f.click('继续配网');
    expect(f.nav).toHaveBeenCalledExactlyOnceWith('/tools/esp32-provision', {
      queryParams: { mode: 'reconfigure', logicalDeviceId: id },
    });
  });

  it('keeps manual reconfiguration available for older devices and withdraws stale confirmation', async () => {
    const f = await render('unavailable');
    expect(f.button('开始')?.disabled).toBe(false);
    expect(f.text()).toBe('');
    f.state.next('available'); await f.settle();
    f.click('切换到热点配网');
    const old = f.button('确认切换')!;
    f.state.next('unavailable'); old.click(); await f.settle();
    expect(f.request).not.toHaveBeenCalled();
    expect(f.text()).toContain('蓝牙连接');
    expect(f.button('开始')?.disabled).toBe(false);
  });

  it.each(['unknown', 'pending', 'rejected', 'unavailable'])('keeps %s distinct from a successful switch', async result => {
    const f = await render();
    f.request.mockResolvedValueOnce(result);
    f.click('切换到热点配网'); f.click('确认切换'); await f.settle();
    expect(f.text()).not.toContain('已进入配网模式');
    if (result === 'unknown' || result === 'pending') {
      expect(f.button('核对上次结果')).toBeDefined();
      expect(f.button('切换到热点配网')).toBeUndefined();
      f.query.mockResolvedValueOnce('unavailable');
      f.click('核对上次结果'); await f.settle();
      expect(f.text()).toContain('尚未确认');
      expect(f.button('切换到热点配网')).toBeUndefined();
    } else {
      expect(f.text()).toContain(result === 'rejected' ? '未接受' : '无法切换');
      expect(f.button('核对上次结果')).toBeUndefined();
    }
    expect(f.nav).not.toHaveBeenCalled();
    expect(f.request).toHaveBeenCalledOnce();
  });

  it('does not infer the prior target from a pending response to another selection', async () => {
    const f = await render();
    f.request.mockResolvedValueOnce('pending');
    f.click('切换到热点配网'); f.click('确认切换'); await f.settle();
    f.click('核对上次结果'); await f.settle();
    f.click('继续配网');
    expect(f.nav).toHaveBeenCalledExactlyOnceWith('/tools/esp32-provision', {
      queryParams: { mode: 'reconfigure', logicalDeviceId: id },
    });
  });

  it('rechecks the original target even before Angular receives a credential change event', async () => {
    const f = await render();
    f.click('切换到蓝牙配网');
    f.device.locator = 'AgICAgICAgICAgICAgICAg';
    f.click('确认切换');
    expect(f.request).not.toHaveBeenCalled();
    expect(f.text()).toBe('');
  });

  it('does not watch or offer the controller to a shared user', async () => {
    const f = await render('available', true);
    expect(f.watch).not.toHaveBeenCalled();
    expect(f.text()).toBe('');
    expect(f.button('开始')).toBeUndefined();
  });

  it.each(['leave', 'pause', 'epoch', 'key', 'route', 'destroy'])('retires the pending operation on %s', async change => {
    const f = await render();
    let reply!: (value: string) => void;
    f.request.mockImplementationOnce(() => new Promise<string>(resolve => reply = resolve));
    f.click('切换到蓝牙配网'); f.click('确认切换');
    const signal = f.request.mock.calls[0][2] as AbortSignal;
    if (change === 'leave') f.fixture.componentInstance.ionViewWillLeave();
    if (change === 'pause') f.active.next(false);
    if (change === 'epoch') { f.data.sessionEpoch++; f.data.authDataChanged.next(); }
    if (change === 'key') { f.device.credentialVersion++; f.data.deviceDataLoader.next(true); }
    if (change === 'route') f.route.next(convertToParamMap({ id: 'other' }));
    if (change === 'destroy') f.fixture.destroy();
    expect(signal.aborted).toBe(true);
    reply('ready');
    if (change !== 'destroy') {
      await f.settle();
      expect(f.text()).not.toContain('已进入配网模式');
    }
    expect(f.nav).not.toHaveBeenCalled();
    expect(f.query).not.toHaveBeenCalled();
    expect(f.request).toHaveBeenCalledOnce();
  });
});
