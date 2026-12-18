import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, provideRouter } from '@angular/router';
import { Capacitor } from '@capacitor/core';
import { AlertController, NavController, ToastController, provideIonicAngular } from '@ionic/angular/standalone';
import { BehaviorSubject, Subject } from 'rxjs';
import { API } from '../../configs/api.config';
import { DeviceUiPort } from '../../core/device-v2/device-ui.port';
import { AppVisibilityService } from '../../core/services/app-visibility.service';
import { DataService } from '../../core/services/data.service';
import { UserService } from '../../core/services/user.service';
import { Esp32ProvisionPage } from './esp32-provision.page';
import { provisioningJournal } from '../../core/device-v2/ble-direct/provisioning-journal';
import { WiFiProvCloudBoundary, wiFiProvCloudBoundary } from '../../core/device-v2/provisioning/wifiprov-cloud-boundary';

const bridge = vi.hoisted(() => ({
  getCapabilities: vi.fn(async () => ({
    platform: 'android', bleProvisioning: true, softApProvisioning: true, softApSystemConnectedReadOnly: true,
    softApSystemConnectedConfigInfoRead: true, softApSystemConnectedWifiReconfigure: true,
  })),
  getProvisioningNetworkState: vi.fn(async () => ({ softApAttempted: false })),
  requestPermissions: vi.fn(async () => ({ bluetooth: 'granted', location: 'granted', nearbyWifi: 'granted' })),
  addListener: vi.fn(async () => ({ remove: vi.fn(async () => undefined) })),
  stopBleScan: vi.fn(async () => undefined), clearState: vi.fn(async () => undefined),
  startBleScan: vi.fn(), createDevice: vi.fn(), connect: vi.fn(), provision: vi.fn(), provisionBlinkerWifiOnly: vi.fn(),
}));
vi.mock('capacitor-wifiprov', () => ({ WiFiProv: bridge }));

const id = 'device_11111111-1111-4111-8111-111111111111';
const context = { logicalDeviceId: id, credentialVersion: 2, locator: 'AQEBAQEBAQEBAQEBAQEBAQ', state: 'active', cloudEnabled: true };
const headers = { 'Cache-Control': 'private, no-store' };

async function render(preferredTransport?: string, verify = false, platform: 'android' | 'ios' = 'android') {
  vi.spyOn(Capacitor, 'getPlatform').mockReturnValue(platform);
  const active = new BehaviorSubject(true);
  const query = new Map([['mode', 'reconfigure'], ['logicalDeviceId', id]]);
  if (preferredTransport) query.set('preferredTransport', preferredTransport);
  if (verify) query.set('verifySwitch','1');
  await TestBed.configureTestingModule({ imports: [Esp32ProvisionPage], providers: [
    provideRouter([]), provideIonicAngular({ animated: false }), provideHttpClient(), provideHttpClientTesting(),
    { provide: ActivatedRoute, useValue: { snapshot: { queryParamMap: query } } },
    { provide: DataService, useValue: { auth: { uuid: 'fixture-owner' }, sessionEpoch: 1, authDataChanged: new Subject<void>() } },
    { provide: AppVisibilityService, useValue: { active } },
    { provide: DeviceUiPort, useValue: {} }, { provide: UserService, useValue: {} },
    { provide: ToastController, useValue: {} }, { provide: AlertController, useValue: {} }, { provide: NavController, useValue: {} },
  ] }).compileComponents();
  const http = TestBed.inject(HttpTestingController);
  const fixture = TestBed.createComponent(Esp32ProvisionPage);
  Object.defineProperty(fixture.componentInstance, 'nativeSupported', { value: true });
  const element = fixture.nativeElement as HTMLElement;
  const buttons = () => element.querySelectorAll<HTMLButtonElement>('.transport-switch button');
  const restart = () => element.querySelector<HTMLButtonElement>('.status-card .retry-button');
  const automatic = () => [...element.querySelectorAll<HTMLButtonElement>('button.primary-button')]
    .find(item => item.textContent?.includes('连接 ESP32 热点'))!;
  const read = async () => vi.waitFor(() => http.expectOne({ method: 'GET', url: API.DEVICE_V2.DETAIL(id) }));
  const settle = async () => {
    // The native capability and release promises are not Angular pending tasks.
    await new Promise<void>(done => setTimeout(done, 0));
    await fixture.whenStable();
    fixture.componentRef.changeDetectorRef.markForCheck();
    fixture.detectChanges();
  };
  fixture.detectChanges();
  return { active, element, buttons, restart, automatic, read, settle, http, page: fixture.componentInstance };
}

describe('same-device BLE and SoftAP recovery on the production page', () => {
  afterEach(() => {
    TestBed.inject(HttpTestingController).verify();
    TestBed.resetTestingModule();
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  it.each(['ble', 'softap'] as const)('isolates a %s reconciliation route and never accepts Wi-Fi writes', async transport => {
    const f = await render(transport,true);
    (await f.read()).flush({status:200, data:context},{headers});
    await f.settle();
    expect(f.page.verifySwitch).toBe(true);
    expect(f.page.canUseWifiReconfigure).toBe(false);
    expect(f.element.textContent).toContain('只核对原请求');
    Object.assign(f.page, {phase:'ready', ssid:'local-fixture', selectedDevice:{security:1,connected:true,transport}});
    await f.settle();
    expect(f.element.querySelector('.wifi-card')).toBeNull();
    expect(f.element.querySelector('#check-mode')).not.toBeNull();
    expect(f.page.canProvision).toBe(false);
    await f.page.provision();
    await f.page.scanWifiNetworks();
    await f.page.verifyProvisioningSwitch();
    expect(bridge.provision).not.toHaveBeenCalled();
    expect(bridge.provisionBlinkerWifiOnly).not.toHaveBeenCalled();
    expect(bridge.createDevice).not.toHaveBeenCalled();
    expect(bridge.connect).not.toHaveBeenCalled();
  });

  it.each([false,true])('continues only the same verified session after a separate click (replaced=%s)', async replaced => {
    const f = await render('ble',true);
    (await f.read()).flush({status:200,data:context},{headers});
    await f.settle();
    const selected = {security:1, connected:true, transport:'ble'};
    Object.assign(f.page,{phase:'ready',selectedDevice:selected});
    const query = vi.spyOn(provisioningJournal,'execute').mockResolvedValue('ready');
    const scan = vi.spyOn(f.page,'scanWifiNetworks').mockResolvedValue();
    await f.page.verifyProvisioningSwitch();
    await f.settle();
    expect(query).toHaveBeenCalledOnce();
    expect(query.mock.calls[0][1]).toBeUndefined(); // existing operation query only
    expect(scan).not.toHaveBeenCalled();
    const next = f.element.querySelector<HTMLButtonElement>('#continue-mode')!;
    expect(next).not.toBeNull();
    if (replaced) Object.assign(f.page,{selectedDevice:{...selected}});
    next.click(); await f.settle();
    expect(scan).toHaveBeenCalledTimes(replaced?0:1);
    expect(f.page.verifySwitch).toBe(replaced);
    expect(bridge.provision).not.toHaveBeenCalled();
    expect(bridge.provisionBlinkerWifiOnly).not.toHaveBeenCalled();
  });

  it.each([['softap', 'softap'], ['ble', 'ble'], ['other', 'ble']])(
    'treats %s as a tab hint only after reading the original device', async (hint, expected) => {
      const f = await render(hint);
      const request = await f.read();
      expect(f.page.transport).toBe('ble');
      request.flush({ status: 200, data: context }, { headers });
      await f.settle();
      expect(f.page.transport).toBe(expected);
      expect(f.buttons()[expected === 'softap' ? 1 : 0].getAttribute('aria-pressed')).toBe('true');
      if (expected === 'softap') {
        expect(f.page.statusMessage).toContain('热点配网');
        f.buttons()[0].click(); await f.settle();
        expect(f.page.transport).toBe('ble');
      }
      for (const fn of [bridge.startBleScan, bridge.createDevice, bridge.connect, bridge.provision, bridge.provisionBlinkerWifiOnly]) {
        expect(fn).not.toHaveBeenCalled();
      }
    });

  it.each([
    ['wifi-ssid', '网'.repeat(11), '32'],
    ['wifi-password', '密'.repeat(22), '64'],
  ])('explains the target %s byte limit and enables submission only after correction', async (field, value, limit) => {
    const f = await render('softap');
    (await f.read()).flush({ status: 200, data: context }, { headers });
    await f.settle();
    Object.assign(f.page, {
      phase: 'ready', ssid: 'fixture-target', password: '',
      selectedDevice: { name: 'fixture-device', security: 1, connected: true, transport: 'softap' },
    });
    await f.settle();
    const input = f.element.querySelector<HTMLInputElement>('#' + field)!;
    const send = f.element.querySelector<HTMLButtonElement>('.provision-button')!;
    expect(send.disabled).toBe(false);
    input.value = value;
    input.dispatchEvent(new Event('input')); await f.settle();
    expect(send.disabled).toBe(true);
    expect(input.getAttribute('aria-invalid')).toBe('true');
    const describedBy = input.getAttribute('aria-describedby');
    expect(describedBy).toBe(field + '-error');
    const explanation = f.element.querySelector('#' + describedBy)!.textContent;
    expect(explanation).toContain(limit + ' 字节');
    expect(explanation).not.toContain(value);
    input.value = 'fixture-corrected';
    input.dispatchEvent(new Event('input')); await f.settle();
    expect(input.getAttribute('aria-invalid')).toBeNull();
    expect(f.element.querySelector('#' + describedBy)).toBeNull();
    expect(send.disabled).toBe(false);
    expect(bridge.provision).not.toHaveBeenCalled();
    expect(bridge.provisionBlinkerWifiOnly).not.toHaveBeenCalled();
  });

  it('keeps an explicit way back to BLE after switching to the local-only hotspot form on resume', async () => {
    const f = await render();
    (await f.read()).flush({ status: 200, data: context }, { headers });
    await f.settle();
    expect(f.buttons()[0].disabled, f.page.phase + ': ' + f.page.statusMessage).toBe(false);
    f.active.next(false);
    await f.settle();
    f.active.next(true);
    await f.settle();
    expect(f.restart()?.disabled).toBe(false);
    expect(f.buttons()[0].disabled).toBe(true);
    expect(f.buttons()[1].disabled).toBe(false);
    f.buttons()[1].click();
    await f.settle();
    expect(f.element.querySelector<HTMLButtonElement>('#wifi-reconfigure-connect')?.disabled).toBe(false);
    expect(f.buttons()[0].disabled).toBe(true);
    expect(f.restart()?.textContent).toContain('重新开始');
    expect(f.element.textContent).toContain('要改用 BLE');
    f.restart()!.click();
    (await f.read()).error(new ProgressEvent('error'));
    await f.settle();
    expect(f.element.querySelector('.status-card')?.textContent).toContain('恢复网络');
    expect(f.buttons()[0].disabled).toBe(true);
    window.dispatchEvent(new Event('online'));
    await f.settle();
    f.http.expectNone(() => true);
    f.restart()!.click();
    (await f.read()).flush({ status: 200, data: context }, { headers });
    await f.settle();
    expect(f.buttons()[0].disabled).toBe(false);
    f.buttons()[0].click();
    await f.settle();
    expect(f.buttons()[0].getAttribute('aria-pressed')).toBe('true');
    expect(f.element.textContent).not.toContain('要改用 BLE');
    for (const op of [bridge.startBleScan, bridge.createDevice, bridge.connect, bridge.provision, bridge.provisionBlinkerWifiOnly]) {
      expect(op).not.toHaveBeenCalled();
    }
  });

  it.each([
    ['device-name', '热'.repeat(11), '32'],
    ['softap-password', 'p'.repeat(65), '64'],
  ])('reports an oversized %s in the form, preserves BLE and does not start a native call', async (id, value, max) => {
    const f = await render('softap');
    (await f.read()).flush({ status: 200, data: context }, { headers });
    await f.settle();
    const input = f.element.querySelector<HTMLInputElement>('#' + id)!;
    input.value = value; input.dispatchEvent(new Event('input')); await f.settle();
    const button = f.automatic();
    const initialCloses = bridge.clearState.mock.calls.length;
    expect(button.disabled).toBe(false);
    button.click(); await f.settle();
    const notice = f.element.querySelector('.field-error[role="alert"]')?.textContent;
    expect(notice).toContain(max + ' 字节');
    expect(notice).not.toContain(value);
    expect(input.getAttribute('aria-invalid')).toBe('true');
    input.value = 'short'; input.dispatchEvent(new Event('input')); await f.settle();
    expect(input.getAttribute('aria-invalid')).toBeNull();
    f.buttons()[0].click(); await f.settle();
    expect(f.page.transport).toBe('ble');
    expect(f.page.canOperate).toBe(true);
    expect(bridge.requestPermissions).not.toHaveBeenCalled();
    expect(bridge.createDevice).not.toHaveBeenCalled();
    expect(bridge.clearState).toHaveBeenCalledTimes(initialCloses);
    f.http.expectNone(() => true);
  });

  it('waits for the Android capability result before offering automatic hotspot selection', async () => {
    let finish!: (value: Awaited<ReturnType<typeof bridge.getCapabilities>>) => void;
    bridge.getCapabilities.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const f = await render('softap');
    (await f.read()).flush({ status: 200, data: context }, { headers });
    await f.settle();
    f.page.deviceName = 'BLINKER_FIXTURE';
    expect(f.automatic().disabled).toBe(true);
    expect(f.element.textContent).toContain('正在检查热点');
    f.automatic().click();
    await f.page.connectSoftAp();
    expect(bridge.requestPermissions).not.toHaveBeenCalled();
    expect(bridge.createDevice).not.toHaveBeenCalled();
    finish({ platform: 'android', bleProvisioning: true, softApProvisioning: true, softApSystemConnectedReadOnly: false,
      softApSystemConnectedConfigInfoRead: false, softApSystemConnectedWifiReconfigure: false });
    await f.settle();
    expect(f.automatic().disabled).toBe(false);
    expect(bridge.createDevice).not.toHaveBeenCalled();
    f.http.expectNone(() => true);
  });

  it.each(['permissions', 'scanning'] as const)('keeps BLE %s in control when the hotspot capability fails late', async phase => {
    let incomplete!: () => void;
    bridge.getCapabilities.mockReturnValueOnce(new Promise((resolve, reject) => {
      incomplete = phase === 'permissions'
        ? () => resolve({ platform: 'android' } as Awaited<ReturnType<typeof bridge.getCapabilities>>)
        : () => reject(new Error('private-bridge-error'));
    }));
    const f = await render('ble');
    (await f.read()).flush({ status: 200, data: context }, { headers });
    await f.settle();
    let resume!: () => void;
    if (phase === 'permissions') {
      bridge.requestPermissions.mockReturnValueOnce(new Promise(resolve => {
        resume = () => resolve({ bluetooth: 'granted', location: 'granted', nearbyWifi: 'granted' });
      }));
      bridge.startBleScan.mockResolvedValueOnce(undefined);
    } else {
      bridge.startBleScan.mockReturnValueOnce(new Promise<void>(resolve => { resume = resolve; }));
    }
    const scanning = f.page.startBleScan();
    await f.settle();
    expect(f.page.phase).toBe(phase);
    incomplete(); await f.settle();
    const disabled = f.buttons()[1].disabled;
    f.buttons()[1].click(); await f.settle();
    const afterClick = { disabled, phase: f.page.phase, transport: f.page.transport };
    resume(); await scanning; await f.settle();
    const stillScanning = f.page.isScanning;
    await f.page.stopBleScan(); await f.settle();
    expect(afterClick).toEqual({ disabled: true, phase, transport: 'ble' });
    expect(stillScanning).toBe(true);
    expect(bridge.startBleScan).toHaveBeenCalledOnce();
    expect(bridge.requestPermissions).toHaveBeenCalledExactlyOnceWith({ transport: 'ble' });
    f.buttons()[1].click(); await f.settle();
    expect(f.automatic().disabled).toBe(true);
    expect(f.element.textContent).toContain('无法确认热点');
    expect(f.restart()?.disabled).toBe(false);
    expect(bridge.createDevice).not.toHaveBeenCalled();
    f.http.expectNone(() => true);
  });

  it('preserves iOS automatic hotspot access and its native permission gate after a late capability rejection', async () => {
    let fail!: () => void, deny!: () => void;
    bridge.getCapabilities.mockReturnValueOnce(new Promise((_, reject) => {
      fail = () => reject(new Error('private-bridge-error'));
    }));
    bridge.requestPermissions.mockReturnValueOnce(new Promise(resolve => {
      deny = () => resolve({ bluetooth: 'granted', location: 'denied', nearbyWifi: 'granted' });
    }));
    const f = await render('softap', false, 'ios');
    (await f.read()).flush({ status: 200, data: context }, { headers });
    await f.settle();
    expect(f.automatic().disabled).toBe(false);
    f.page.deviceName = 'BLINKER_FIXTURE';
    const connecting = f.page.connectSoftAp();
    fail(); await f.settle();
    const pending = { phase: f.page.phase, disabled: f.buttons()[0].disabled };
    deny(); await connecting; await f.settle();
    expect(pending).toEqual({ phase: 'permissions', disabled: true });
    expect(bridge.requestPermissions).toHaveBeenCalledExactlyOnceWith({ transport: 'softap' });
    expect(f.page.statusMessage).toContain('配网所需权限');
    expect(f.automatic().disabled).toBe(false);
    expect(bridge.createDevice).not.toHaveBeenCalled();
    expect(bridge.connect).not.toHaveBeenCalled();
    f.http.expectNone(() => true);
  });

  it.each(['rejected', 'incomplete'])('invalidates stale Android hotspot support on %s refresh until explicit retry', async result => {
    const f = await render('softap');
    (await f.read()).flush({ status: 200, data: context }, { headers });
    await f.settle();
    expect(f.automatic().disabled).toBe(false);
    if (result === 'rejected') bridge.getCapabilities.mockRejectedValueOnce(new Error('private-bridge-error'));
    else bridge.getCapabilities.mockResolvedValueOnce({ platform: 'android' } as Awaited<ReturnType<typeof bridge.getCapabilities>>);
    const retry = f.page.startOver();
    (await f.read()).flush({ status: 200, data: context }, { headers });
    await retry;
    await f.settle();
    expect(f.automatic().disabled).toBe(true);
    expect(f.page.canBeginWifiReconfigure).toBe(false);
    expect(f.element.textContent).not.toContain('private-bridge-error');
    expect(f.element.textContent).toContain('无法确认热点');
    f.buttons()[0].click(); await f.settle();
    expect(f.page.transport).toBe('ble');
    f.buttons()[1].click(); await f.settle();
    expect(f.restart()?.disabled).toBe(false);
    f.page.deviceName = 'BLINKER_FIXTURE';
    f.automatic().click();
    await f.page.connectSoftAp();
    window.dispatchEvent(new Event('online'));
    await f.settle();
    f.http.expectNone(() => true);
    expect(bridge.getCapabilities).toHaveBeenCalledTimes(2);
    f.restart()!.click();
    (await f.read()).flush({ status: 200, data: context }, { headers });
    await f.settle();
    expect(f.automatic().disabled).toBe(false);
    expect(f.page.canBeginWifiReconfigure).toBe(true);
    expect(bridge.requestPermissions).not.toHaveBeenCalled();
    expect(bridge.createDevice).not.toHaveBeenCalled();
    f.http.expectNone(() => true);
  });

  it('keeps an unknown native create fenced even after a successful clear', async () => {
    const f = await render('softap');
    (await f.read()).flush({ status: 200, data: context }, { headers });
    await f.settle();
    // An unresolved owner is deliberately not released. Use an isolated
    // boundary so this test cannot affect another page in the same process.
    const boundary = new WiFiProvCloudBoundary();
    vi.spyOn(wiFiProvCloudBoundary, 'enter').mockImplementation(() => boundary.enter());
    bridge.createDevice.mockRejectedValueOnce({ code: 'WIFIPROV_WORKER_UNAVAILABLE' });
    f.page.deviceName = 'BLINKER_FIXTURE';
    const initialCloses = bridge.clearState.mock.calls.length;
    await f.page.connectSoftAp();
    expect(boundary.blocked).toBe(true);
    await f.page.startOver();
    expect(bridge.clearState).toHaveBeenCalledTimes(initialCloses + 1);
    expect(boundary.blocked).toBe(true);
    expect(f.page.canOperate).toBe(false);
    expect(f.page.statusMessage).toContain('关闭尚未确认');
    await f.settle();
    expect(f.element.textContent).toContain('重新打开 App');
    expect(f.restart()).toBeNull();
    f.page.ionViewWillLeave();
    await f.page.ionViewWillEnter();
    await f.settle();
    expect(f.element.textContent).toContain('重新打开 App');
    expect(f.restart()).toBeNull();
    expect(f.buttons()[0].disabled).toBe(true);
    await f.page.startOver();
    expect(bridge.clearState).toHaveBeenCalledTimes(initialCloses + 1);
    expect(bridge.connect).not.toHaveBeenCalled();
    f.http.expectNone(() => true);
  });

  it.each([false, true])('keeps the automatic hotspot capability independent of missing manual support (%s)', async supported => {
    bridge.getCapabilities.mockResolvedValueOnce({
      platform: 'android', bleProvisioning: true, softApProvisioning: supported, softApSystemConnectedReadOnly: false,
      softApSystemConnectedConfigInfoRead: false, softApSystemConnectedWifiReconfigure: false,
    });
    const f = await render('softap');
    (await f.read()).flush({ status: 200, data: context }, { headers });
    await f.settle();
    const button = f.automatic();
    expect(button.disabled).toBe(!supported);
    if (!supported) {
      expect(f.element.textContent).toContain('不支持自动连接热点');
      const enter = vi.spyOn(wiFiProvCloudBoundary, 'enter');
      button.click(); await f.page.connectSoftAp();
      expect(enter).not.toHaveBeenCalled();
      expect(bridge.requestPermissions).not.toHaveBeenCalled();
      expect(bridge.createDevice).not.toHaveBeenCalled();
    }
    f.buttons()[0].click(); await f.settle();
    expect(f.page.transport).toBe('ble');
    expect(f.page.canOperate).toBe(true);
    f.http.expectNone(() => true);
  });

  it('does not expose a rejected context response or allow either transport without the original owner context', async () => {
    const f = await render();
    (await f.read()).flush({ status: 200, data: { ...context, logicalDeviceId: 'device_other' } }, { headers });
    await f.settle();
    const message = f.element.querySelector('.status-card')?.textContent;
    expect(message).not.toMatch(/DEVICE_V2_|http|device_other/);
    expect(message).toContain('核对原设备');
    expect(f.buttons()[0].disabled).toBe(true);
    expect(f.buttons()[1].disabled).toBe(true);
    expect(f.restart()?.disabled).toBe(false);
  });

  it('keeps the rendered form usable and explains a failed save without leaking storage details', async () => {
    const f = await render('ble');
    (await f.read()).flush({status:200, data:context},{headers});
    await f.settle();
    Object.assign(f.page, { phase:'ready', ssid:'fixture', password:'private-password', rememberNetwork:false,
      selectedDevice:{security:1,connected:true,transport:'ble'} });
    await f.settle();
    vi.spyOn(localStorage,'setItem').mockImplementation(() => {
      throw new DOMException('private-storage-failure', 'QuotaExceededError');
    });
    const toggle = f.element.querySelector<HTMLButtonElement>('.remember-row')!;
    toggle.click(); await f.settle();
    expect(toggle.getAttribute('aria-pressed')).toBe('false');
    expect(f.element.textContent).toContain('未能保存');
    expect(f.element.textContent).not.toMatch(/QuotaExceeded|private-/);
    expect(f.element.querySelector<HTMLButtonElement>('.provision-button')?.disabled).toBe(false);
    expect(bridge.provision).not.toHaveBeenCalled();
  });

  it('shows actionable scan and connection failures instead of raw bridge output', async () => {
    const f = await render('ble');
    (await f.read()).flush({status:200,data:context},{headers});
    await f.settle();
    const events = new Map(bridge.addListener.mock.calls as unknown as [string, (event:unknown) => void][]);
    Object.assign(f.page, {phase:'scanning'});
    f.page.scanFeedback.begin();
    events.get('error')!({ operation:'startBleScan', code:'BLE_SCAN_BUSY', message:'BLE_SCAN_BUSY private-native-data' });
    await f.settle();
    const status = () => f.element.querySelector('.status-head strong')?.textContent;
    expect(status()).toContain('占用');
    expect(status()).not.toMatch(/BLE_SCAN|private-/);
    expect(f.page.scanTimingsJson).toContain('BLE_SCAN_BUSY');
    events.get('connectionState')!({state:'failed', message:'private-network-name: exception WIFIPROV_UNKNOWN'});
    await f.settle();
    expect(status()).toContain('连接');
    expect(status()).not.toMatch(/WIFIPROV_|private-/);
    expect(bridge.provision).not.toHaveBeenCalled();
  });
});
