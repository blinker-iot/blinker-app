import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, provideRouter } from '@angular/router';
import { Capacitor } from '@capacitor/core';
import { AlertController, NavController, ToastController, provideIonicAngular } from '@ionic/angular/standalone';
import { BehaviorSubject, Subject } from 'rxjs';
import { API } from '../../configs/api.config';
import { DeviceUiPort } from '../../core/device-v2/device-ui.port';
import { AppVisibilityService, type AppVisibilityTransition } from '../../core/services/app-visibility.service';
import { DataService } from '../../core/services/data.service';
import { UserService } from '../../core/services/user.service';
import { Esp32ProvisionPage } from './esp32-provision.page';
import { BleScanCooldown, BleScanFeedback } from './ble-scan-feedback';
import { provisioningJournal, provisioningKey } from '../../core/device-v2/ble-direct/provisioning-journal';
import { CapacitorWiFiProvAllocationStore } from '../../core/device-v2/provisioning/wifiprov-allocation-store';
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
  startBleScan: vi.fn(), scanWifiNetworks: vi.fn(), createDevice: vi.fn(), connect: vi.fn(), provision: vi.fn(), provisionBlinkerWifiOnly: vi.fn(),
}));
vi.mock('capacitor-wifiprov', () => ({ WiFiProv: bridge }));

const id = 'device_11111111-1111-4111-8111-111111111111';
const context = { logicalDeviceId: id, credentialVersion: 2, locator: 'AQEBAQEBAQEBAQEBAQEBAQ', state: 'active', cloudEnabled: true };
const headers = { 'Cache-Control': 'private, no-store' };

async function render(preferredTransport?: string, verify = false, platform: 'android' | 'ios' = 'android', reconfigure = true) {
  vi.spyOn(Capacitor, 'getPlatform').mockReturnValue(platform);
  const active = new BehaviorSubject(true);
  const transitions = new Subject<AppVisibilityTransition>();
  const query = new Map<string, string>(reconfigure ? [['mode', 'reconfigure'], ['logicalDeviceId', id]] : []);
  if (preferredTransport) query.set('preferredTransport', preferredTransport);
  if (verify) query.set('verifySwitch','1');
  await TestBed.configureTestingModule({ imports: [Esp32ProvisionPage], providers: [
    provideRouter([]), provideIonicAngular({ animated: false }), provideHttpClient(), provideHttpClientTesting(),
    { provide: ActivatedRoute, useValue: { snapshot: { queryParamMap: query } } },
    { provide: DataService, useValue: { auth: { uuid: 'fixture-owner' }, sessionEpoch: 1, authDataChanged: new Subject<void>() } },
    { provide: AppVisibilityService, useValue: { active, transitions } },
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
  return { active, transitions, element, buttons, restart, automatic, read, settle, http, page: fixture.componentInstance };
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

  it('retires a failed switch query without replay and waits for confirmed hotspot close before refreshing Cloud', async () => {
    const f = await render('softap', true);
    (await f.read()).flush({ status: 200, data: context }, { headers });
    await f.settle();
    const boundary = new WiFiProvCloudBoundary();
    vi.spyOn(wiFiProvCloudBoundary, 'enter').mockImplementation(() => boundary.enter());
    const device = { name: 'BLINKER_FIXTURE', security: 1, transport: 'softap',
      localOwner: { kind: 'isolated-softap', version: 1, session: 'abcdefab-cdef-1234-5678-abcdefabcdef' } };
    bridge.createDevice.mockResolvedValueOnce({ ...device, connected: false });
    bridge.connect.mockResolvedValueOnce({ ...device, connected: true });
    f.page.deviceName = device.name;
    await f.page.connectSoftAp(); await f.settle();
    expect(f.page.sessionReady).toBe(true); expect(boundary.blocked).toBe(true);
    const page = f.page as any;
    // The preceding fixture can finish its teardown during render(). Count
    // only this query's delta and check ownership on this particular page.
    const initialCloses = bridge.clearState.mock.calls.length;
    const release = vi.spyOn(page, 'releasePlugin');
    const key = provisioningKey(page.currentAccount(), id);
    const prior = JSON.stringify({ target: 'softap', id: Array(16).fill(3), origin: Array(32).fill(4) });
    localStorage.setItem(key, prior);
    const raw = vi.spyOn(page.rawProvisioningTransport, 'request').mockRejectedValueOnce(Error('private-native-error'));
    const bytes = (length: number) => new Uint8Array(length).fill(2);
    vi.spyOn(page.controllerCredentials, 'load').mockResolvedValue({
      state: 'active', permissions: 15, logicalDeviceId: id, accessEpoch: 1, credentialVersion: 1,
      controllerId: bytes(16), controllerSecret: bytes(32), deviceInstanceId: bytes(16),
    });
    let close!: () => void;
    bridge.clearState.mockReturnValueOnce(new Promise<undefined>(resolve => { close = () => resolve(undefined); }));
    try {
      await f.page.verifyProvisioningSwitch(); await f.settle();
      expect(raw).toHaveBeenCalledOnce();
      expect(raw.mock.calls[0][0]).toBe('blinker-config');
      expect(f.page.sessionReady).toBe(false); expect(f.page.switchVerified).toBe(false);
      expect(f.element.textContent).toContain('核对原切换请求');
      expect(f.element.textContent).not.toMatch(/private-|安全会话已连接/);
      expect(f.restart()?.disabled).toBe(false);
      expect(release).toHaveBeenCalledOnce();
      expect(bridge.clearState).toHaveBeenCalledTimes(initialCloses + 1);
      f.restart()!.click(); await f.settle();
      expect(boundary.blocked).toBe(true); f.http.expectNone(() => true);
      close();
      const request = await f.read();
      expect(boundary.blocked).toBe(false);
      request.flush({ status: 200, data: context }, { headers }); await f.settle();
      expect(f.page.verifySwitch).toBe(true); expect(f.page.canOperate).toBe(true);
      expect(localStorage.getItem(key)).toBe(prior);
      expect(bridge.clearState).toHaveBeenCalledTimes(initialCloses + 1);
      expect(bridge.connect).toHaveBeenCalledOnce(); expect(raw).toHaveBeenCalledOnce();
      expect(bridge.scanWifiNetworks).not.toHaveBeenCalled(); expect(bridge.provision).not.toHaveBeenCalled();
    } finally {
      close(); localStorage.removeItem(key);
    }
  });

  it.each(['generation', 'ticket', 'device', 'stages'])('does not retire the current connection after a stale %s switch failure', async change => {
    const f = await render('softap', true);
    (await f.read()).flush({ status: 200, data: context }, { headers });
    await f.settle();
    const page = f.page as any;
    const stages = { state: 'local', cancel: vi.fn() };
    Object.assign(page, { phase: 'ready', softApStages: stages,
      selectedDevice: { security: 1, connected: true, transport: 'softap' } });
    const initialCloses = bridge.clearState.mock.calls.length;
    const release = vi.spyOn(page, 'releasePlugin');
    let reject!: () => void;
    vi.spyOn(provisioningJournal, 'execute').mockReturnValueOnce(new Promise((_, fail) => {
      reject = () => fail(Error('retired'));
    }));
    const work = f.page.verifyProvisioningSwitch();
    if (change === 'generation') ++page.generation;
    if (change === 'ticket') page.switchChecking = {};
    if (change === 'device') page.selectedDevice = { ...page.selectedDevice };
    if (change === 'stages') page.softApStages = { state: 'local', cancel: vi.fn() };
    stages.state = 'failed';
    page.switchCheckMessage = 'current';
    reject(); await work;
    expect(page.switchCheckMessage).toBe('current');
    expect(f.page.sessionReady).toBe(true);
    expect(release).not.toHaveBeenCalled();
    expect(bridge.clearState).toHaveBeenCalledTimes(initialCloses);
    page.softApStages = undefined;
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

  it.each(['first-install', 'reconfigure'] as const)('preserves exact space-only and edge-space router names on %s', async purpose => {
    const changing = purpose === 'reconfigure';
    const f = await render('softap', false, 'android', changing);
    if (changing) (await f.read()).flush({ status: 200, data: context }, { headers });
    await f.settle();
    Object.assign(f.page, {
      phase: 'ready', selectedSoftApMode: 'system-connected', firstInstallRequested: !changing, wifiReconfigureRequested: changing,
      capabilities: { ...f.page.capabilities, softApSystemConnectedFirstInstall: true, softApSystemConnectedSpaceOnlySsid: true },
      ssid: '', password: '', selectedDevice: { name: 'device', security: 1, connected: true, transport: 'softap' },
    });
    bridge.scanWifiNetworks.mockResolvedValueOnce({ networks: ['', '   ', '  home ', 'home'].map((ssid, index) => ({
      ssid, rssi: -40 - index, security: 1,
    })) });
    await f.page.scanWifiNetworks(); await f.settle();
    const rows = f.element.querySelectorAll<HTMLButtonElement>('.wifi-card .network-row');
    const input = f.element.querySelector<HTMLInputElement>('#wifi-ssid')!;
    const send = f.element.querySelector<HTMLButtonElement>('.provision-button')!;
    expect(rows.length).toBe(4);
    expect(rows[0].textContent).toContain('隐藏网络');
    rows[0].click(); await f.settle();
    expect(input.value).toBe('');
    expect(send.disabled).toBe(true);
    expect(f.element.querySelector('#wifi-ssid-error')?.textContent).toContain('手动输入完整');
    expect(rows[1].textContent).toContain('仅含 3 个空格');
    expect(rows[2].textContent).toContain('开头 2 个空格');
    expect(rows[2].textContent).toContain('末尾 1 个空格');
    rows[2].click(); await f.settle();
    expect(input.value).toBe('  home ');
    expect(rows[3].getAttribute('aria-pressed')).toBe('false');
    rows[1].click(); await f.settle();
    expect(input.value).toBe('   ');
    expect(f.element.querySelector('#wifi-ssid-spaces')?.textContent).toContain('仅含 3 个空格');
    expect(f.element.querySelector('#wifi-ssid-spaces')?.textContent).toContain('隐藏网络');
    expect(send.disabled).toBe(false);
    const type = async (value: string) => {
      input.value = value; input.dispatchEvent(new Event('input')); await f.settle();
    };
    await type(' '.repeat(32));
    expect(f.page.ssid).toBe(' '.repeat(32)); expect(send.disabled).toBe(false);
    await type(' '.repeat(33)); expect(send.disabled).toBe(true);
    await type(''); expect(send.disabled).toBe(true);
    await type(' '); expect(send.disabled).toBe(false);
    await type('  home '); expect(input.value).toBe('  home ');
    expect(rows[2].getAttribute('aria-pressed')).toBe('true');
    expect(rows[3].getAttribute('aria-pressed')).toBe('false');
    await type(' ');
    Object.assign(f.page, { selectedSoftApMode: 'sdk-managed' }); await f.settle();
    expect(send.disabled).toBe(true);
    Object.assign(f.page, { selectedSoftApMode: 'system-connected',
      capabilities: { ...f.page.capabilities, platform: 'ios' } });
    await f.settle(); expect(send.disabled).toBe(true);
    Object.assign(f.page, {
      capabilities: { ...f.page.capabilities, platform: 'android', softApSystemConnectedSpaceOnlySsid: undefined } });
    await f.settle(); expect(send.disabled).toBe(true);
    expect(bridge.provision).not.toHaveBeenCalled();
    expect(bridge.provisionBlinkerWifiOnly).not.toHaveBeenCalled();
  });

  it.each(['manual', 'scan'] as const)('retires an unsaved password after changing a %s Wi-Fi target on a new SoftAP scan', async source => {
    const f = await render('softap');
    (await f.read()).flush({ status: 200, data: context }, { headers });
    await f.settle();
    Object.assign(f.page, { phase: 'ready', ssid: '', password: '', passwordVisible: true,
      selectedDevice: { security: 1, connected: true, transport: 'softap' } });
    const network = { ssid: 'first-router', security: 1, rssi: -40 };
    bridge.scanWifiNetworks.mockResolvedValueOnce({ networks: [network] });
    await f.page.scanWifiNetworks(); await f.settle();
    const row = () => f.element.querySelector<HTMLButtonElement>('.wifi-card .network-row')!;
    const ssid = f.element.querySelector<HTMLInputElement>('#wifi-ssid')!;
    const password = f.element.querySelector<HTMLInputElement>('#wifi-password')!;
    if (source === 'manual') { ssid.value = network.ssid; ssid.dispatchEvent(new Event('input')); }
    else row().click();
    await f.settle();
    password.value = 'fixture-draft'; password.dispatchEvent(new Event('input')); await f.settle();
    bridge.scanWifiNetworks.mockResolvedValueOnce({ networks: [{ ...network, ssid: 'next-router' }] });
    await f.page.scanWifiNetworks(); await f.settle();
    expect(password.value).toBe('fixture-draft');
    row().click(); await f.settle();
    expect(ssid.value).toBe('next-router');
    expect(password.value).toBe('');
    expect(password.type).toBe('password');
    expect(f.page.rememberNetwork).toBe(false);
    expect(bridge.provision).not.toHaveBeenCalled();
  });

  it.each(['blur', 'rescan', 'row'] as const)('binds a password entered before a manually typed SSID on %s, not on the first character', async boundary => {
    const f = await render('softap');
    (await f.read()).flush({ status: 200, data: context }, { headers });
    await f.settle();
    Object.assign(f.page, { phase: 'ready', ssid: '', password: '',
      selectedDevice: { security: 1, connected: true, transport: 'softap' } });
    const targets = { networks: [{ ssid: 'next-router', security: 1, rssi: -40 }] };
    if (boundary === 'row') {
      bridge.scanWifiNetworks.mockResolvedValueOnce(targets);
      await f.page.scanWifiNetworks();
    }
    await f.settle();
    const ssid = f.element.querySelector<HTMLInputElement>('#wifi-ssid')!;
    const password = f.element.querySelector<HTMLInputElement>('#wifi-password')!;
    password.value = 'fixture-draft'; password.dispatchEvent(new Event('input')); await f.settle();
    const remember = f.element.querySelector<HTMLButtonElement>('.wifi-card .remember-row')!;
    expect(remember.disabled).toBe(true);
    for (const name of ['f', 'first', 'first-router']) {
      ssid.value = name; ssid.dispatchEvent(new Event('input')); await f.settle();
      expect(password.value).toBe('fixture-draft');
    }
    expect(remember.disabled).toBe(false);
    if (boundary === 'blur') {
      ssid.dispatchEvent(new Event('blur')); await f.settle();
      ssid.value = 'next-router'; ssid.dispatchEvent(new Event('input'));
    } else {
      if (boundary === 'rescan') {
        bridge.scanWifiNetworks.mockResolvedValueOnce(targets);
        await f.page.scanWifiNetworks(); await f.settle();
      }
      expect(password.value).toBe('fixture-draft');
      f.element.querySelector<HTMLButtonElement>('.wifi-card .network-row')!.click();
    }
    await f.settle();
    expect(ssid.value).toBe('next-router');
    expect(password.value).toBe('');
    expect(bridge.provision).not.toHaveBeenCalled();
  });

  it.each(['open', 'mixed'] as const)('waits for a fresh choice on a same-name %s SoftAP scan before allowing any setup', async mode => {
    const f = await render('softap');
    (await f.read()).flush({ status: 200, data: context }, { headers });
    await f.settle();
    Object.assign(f.page, { phase: 'ready', ssid: '', password: '',
      selectedDevice: { security: 1, connected: true, transport: 'softap' } });
    const secured = { ssid: 'same-router', security: 1, rssi: -58 };
    const open = { ...secured, security: 0, rssi: -40 };
    const rows = () => f.element.querySelectorAll<HTMLButtonElement>('.wifi-card .network-row');
    const checked = () => [...rows()].filter(row => row.getAttribute('aria-pressed') === 'true');
    const submit = () => f.element.querySelector<HTMLButtonElement>('.wifi-card .provision-button')!;
    bridge.scanWifiNetworks.mockResolvedValueOnce({ networks: [secured] });
    await f.page.scanWifiNetworks(); await f.settle();
    rows()[0].click(); await f.settle();
    const password = f.element.querySelector<HTMLInputElement>('#wifi-password')!;
    password.value = 'fixture-draft'; password.dispatchEvent(new Event('input')); await f.settle();
    expect(submit().disabled).toBe(false);
    bridge.scanWifiNetworks.mockResolvedValueOnce({ networks: mode === 'open' ? [open] : [secured, open] });
    await f.page.scanWifiNetworks(); await f.settle();
    expect(password.value).toBe('fixture-draft');
    expect(checked()).toHaveLength(0);
    expect(submit().disabled).toBe(true);
    expect(f.element.querySelector('.wifi-card')!.textContent).toContain('重新选择');
    const identity = vi.spyOn(f.page as any, 'installBlinkerIdentity');
    await f.page.provision();
    expect(identity).not.toHaveBeenCalled();
    bridge.scanWifiNetworks.mockResolvedValueOnce({ networks: [] });
    await f.page.scanWifiNetworks(); await f.settle();
    expect(password.value).toBe('fixture-draft');
    expect(submit().disabled).toBe(true);
    bridge.scanWifiNetworks.mockResolvedValueOnce({ networks: mode === 'open' ? [open] : [secured, open] });
    await f.page.scanWifiNetworks(); await f.settle();
    expect(checked()).toHaveLength(0);
    if (mode === 'mixed') {
      rows()[1].click(); await f.settle();
      expect(checked()).toEqual([rows()[1]]);
      expect(password.value).toBe('fixture-draft');
      expect(submit().disabled).toBe(false);
    }
    rows()[0].click(); await f.settle();
    expect(checked()).toEqual([rows()[0]]);
    expect(password.value).toBe('');
    expect(submit().disabled).toBe(false);
    // An autofill callback after choosing open must not re-enable the old pair.
    password.value = 'fixture-draft'; password.dispatchEvent(new Event('input')); await f.settle();
    expect(submit().disabled).toBe(true);
    await f.page.provision();
    expect(identity).not.toHaveBeenCalled();
    expect(bridge.provision).not.toHaveBeenCalled();
  });

  it.each(['softap', 'ble'] as const)('does not reuse a remembered password when changing the %s Wi-Fi target', async transport => {
    const key = 'wifiProvNetwork', previous = localStorage.getItem(key);
    const saved = JSON.stringify({ remember: true, ssid: 'fixture-router', password: 'private-password' });
    localStorage.setItem(key, saved);
    try {
      const f = await render(transport);
      (await f.read()).flush({ status: 200, data: context }, { headers });
      await f.settle();
      Object.assign(f.page, { phase: 'ready', passwordVisible: true,
        selectedDevice: { name: 'fixture-device', security: 1, connected: true, transport } });
      const same = { ssid: 'fixture-router', security: 1, rssi: -40 };
      bridge.scanWifiNetworks.mockResolvedValueOnce({ networks: [same, { ssid: 'open', security: 0, rssi: -50 }] });
      await f.page.scanWifiNetworks(); await f.settle();
      const rows = f.element.querySelectorAll<HTMLButtonElement>('.wifi-card .network-row');
      const ssid = f.element.querySelector<HTMLInputElement>('#wifi-ssid')!;
      const password = f.element.querySelector<HTMLInputElement>('#wifi-password')!;
      const remember = f.element.querySelector<HTMLButtonElement>('.remember-row')!;
      rows[0].click(); await f.settle();
      expect(password.value).toBe('private-password');
      expect(remember.getAttribute('aria-pressed')).toBe('true');
      if (transport === 'softap') rows[1].click();
      else {
        ssid.value = same.ssid + ' '; // Trailing spaces are significant in a target SSID.
        ssid.dispatchEvent(new Event('input'));
      }
      await f.settle();
      expect(ssid.value).toBe(transport === 'softap' ? 'open' : same.ssid + ' ');
      expect(password.value).toBe('');
      expect(password.type).toBe('password');
      expect(remember.getAttribute('aria-pressed')).toBe('false');
      expect(f.element.textContent).toContain('未带入');
      expect(f.element.textContent).not.toContain('private-password');
      expect(localStorage.getItem(key)).toBe(saved);
      expect(bridge.provision).not.toHaveBeenCalled();
      expect(bridge.provisionBlinkerWifiOnly).not.toHaveBeenCalled();
      f.element.querySelector<HTMLButtonElement>('.wifi-card .retry-button')!.click(); await f.settle();
      expect(localStorage.getItem(key)).toBeNull();
      expect(f.element.textContent).not.toContain('未带入');
    } finally {
      if (previous === null) localStorage.removeItem(key);
      else localStorage.setItem(key, previous);
    }
  });

  it('masks a manually revealed password during submission and after an identity failure', async () => {
    const f = await render('ble');
    (await f.read()).flush({ status: 200, data: context }, { headers });
    await f.settle();
    Object.assign(f.page, {
      phase: 'ready', ssid: 'fixture-router', password: 'fixture-draft',
      selectedDevice: { name: 'fixture-device', security: 1, connected: true, transport: 'ble' },
    });
    await f.settle();
    const password = f.element.querySelector<HTMLInputElement>('#wifi-password')!;
    const eye = f.element.querySelector<HTMLButtonElement>('.wifi-card .inline-action')!;
    const submit = f.element.querySelector<HTMLButtonElement>('.wifi-card .provision-button')!;
    eye.click(); await f.settle();
    expect(password.type).toBe('text');
    let reject!: (error: Error) => void;
    vi.spyOn(f.page as any, 'installBlinkerIdentity').mockReturnValueOnce(new Promise((_, fail) => { reject = fail; }));
    submit.click(); await f.settle();
    expect(eye.disabled).toBe(true);
    expect(eye.getAttribute('aria-pressed')).toBe('false');
    expect(password.type).toBe('password');
    reject(Error('fixture-error')); await f.settle();
    expect(f.page.phase).toBe('error');
    expect(password.value).toBe('fixture-draft');
    expect(password.type).toBe('password');
    expect(eye.getAttribute('aria-pressed')).toBe('false');
    expect(bridge.provision).not.toHaveBeenCalled();
  });

  it.each(['softap', 'ble'] as const)('retires stale %s scan results while preserving the target draft and manual entry', async transport => {
    const f = await render(transport);
    (await f.read()).flush({ status: 200, data: context }, { headers });
    await f.settle();
    Object.assign(f.page, {
      phase: 'ready', ssid: 'typed-router', password: 'private-target',
      selectedDevice: { name: 'fixture-device', security: 1, connected: true, transport },
    });
    const previous = { ssid: 'previous-router', security: 1, rssi: -40 };
    bridge.scanWifiNetworks.mockResolvedValueOnce({ networks: [previous] });
    await f.page.scanWifiNetworks(); await f.settle();
    const list = () => f.element.querySelector('.wifi-card .network-row');
    const feedback = () => f.element.querySelector('.wifi-card [role="status"]')?.textContent;
    const refresh = f.element.querySelector<HTMLButtonElement>('.wifi-card .refresh-button')!;
    const submit = f.element.querySelector<HTMLButtonElement>('.provision-button')!;
    expect(list()?.textContent).toContain(previous.ssid);
    const password = f.element.querySelector<HTMLInputElement>('#wifi-password')!;
    const eye = f.element.querySelector<HTMLButtonElement>('.wifi-card .inline-action')!;
    eye.click(); await f.settle();
    expect(password.type).toBe('text');
    expect(eye.getAttribute('aria-pressed')).toBe('true');
    expect(password.getAttribute('autocapitalize')).toBe('none');
    expect(password.getAttribute('autocorrect')).toBe('off');
    expect(password.getAttribute('spellcheck')).toBe('false');
    let reject!: (error: unknown) => void;
    bridge.scanWifiNetworks.mockReturnValueOnce(new Promise((_, fail) => { reject = fail; }));
    const present = vi.fn(async () => undefined);
    (f.page as any).toastController = { create: vi.fn(async () => ({ present })) };
    refresh.click(); await f.settle();
    expect(list()).toBeNull();
    expect(feedback()).toContain('扫描');
    expect(refresh.disabled).toBe(true); expect(submit.disabled).toBe(true);
    expect(password.type).toBe('password');
    expect(eye.disabled).toBe(true);
    expect(eye.getAttribute('aria-pressed')).toBe('false');
    reject({ code: 'WIFIPROV_SCAN_FAILED', message: 'private-network-diagnostics' });
    await f.settle();
    expect(list()).toBeNull(); expect(feedback()).toContain('手动输入 SSID');
    // The development-only diagnostics show a fixed failure code outside
    // the target card. The actual prompt stays actionable on every build.
    expect(f.element.textContent).not.toMatch(/private-|previous-router/);
    expect(f.element.querySelector('.wifi-card')!.textContent).not.toContain('WIFIPROV_');
    if (!f.page.provisioningDiagnosticsEnabled) expect(f.element.textContent).not.toContain('WIFIPROV_');
    expect(refresh.disabled).toBe(false); expect(submit.disabled).toBe(false);
    expect(f.page.ssid).toBe('typed-router'); expect(f.page.password).toBe('private-target');
    expect(password.type).toBe('password');
    expect(eye.disabled).toBe(false);
    expect(eye.getAttribute('aria-pressed')).toBe('false');
    bridge.scanWifiNetworks.mockResolvedValueOnce({ networks: [] });
    refresh.click(); await f.settle();
    expect(feedback()).toContain('未返回'); expect(feedback()).not.toContain('失败');
    bridge.scanWifiNetworks.mockResolvedValueOnce({ networks: [{ ...previous, ssid: 'new-router' }] });
    refresh.click(); await f.settle();
    expect(list()?.textContent).toContain('new-router');
    expect(feedback()).not.toContain('未返回');
    expect(bridge.scanWifiNetworks).toHaveBeenCalledTimes(4);
    expect(bridge.provision).not.toHaveBeenCalled();
  });

  it('keeps the identity error on a target refresh and a terminal scan failure takes precedence over manual entry', async () => {
    const f = await render('softap');
    (await f.read()).flush({ status: 200, data: context }, { headers });
    await f.settle();
    Object.assign(f.page, {
      phase: 'error', statusMessage: '请核对原设备身份', ssid: 'typed-router',
      selectedDevice: { name: 'fixture-device', security: 1, connected: true, transport: 'softap' },
    });
    bridge.scanWifiNetworks.mockResolvedValueOnce({ networks: [] });
    await f.page.scanWifiNetworks(); await f.settle();
    expect(f.element.querySelector('.status-head strong')?.textContent).toContain('请核对原设备身份');
    expect(f.element.querySelector('.wifi-card [role="status"]')?.textContent).toContain('未返回');
    bridge.scanWifiNetworks.mockRejectedValueOnce({ code: 'WIFIPROV_RPC_TIMEOUT' });
    await f.page.scanWifiNetworks(); await f.settle();
    expect(f.element.querySelector('.status-head strong')?.textContent).toContain('重新开始');
    expect(f.element.querySelector('.wifi-card [role="status"]')).toBeNull();
    expect(f.element.querySelector<HTMLButtonElement>('.provision-button')?.disabled).toBe(true);
    expect(bridge.provision).not.toHaveBeenCalled();
  });

  it('restores only the idle first-install form after WLAN settings and confirmed cleanup, with a blank PoP', async () => {
    vi.spyOn(CapacitorWiFiProvAllocationStore.prototype, 'listUnknown').mockResolvedValue([]);
    const caps = { platform: 'android', bleProvisioning: true, softApProvisioning: true, softApSystemConnectedReadOnly: true,
      softApSystemConnectedConfigInfoRead: true, softApSystemConnectedFirstInstall: true, softApSystemConnectedWifiReconfigure: false };
    bridge.getCapabilities.mockResolvedValueOnce(caps).mockResolvedValueOnce(caps);
    const f = await render(undefined, false, 'android', false);
    await f.settle();
    f.buttons()[1].click();
    await f.settle();
    const input = (id: string) => f.element.querySelector<HTMLInputElement>(id)!;
    const install = () => f.element.querySelector<HTMLButtonElement>('#first-install-connect')!;
    expect(f.element.querySelector('#system-connected-help')?.textContent).toContain('重新输入配网码');
    for (const [id, value] of [['#device-name', 'BLINKER_FIXTURE'], ['#provisioning-pop', 'discarded-code']]) {
      input(id).value = value;
      input(id).dispatchEvent(new Event('input', { bubbles: true }));
    }
    await f.settle();
    expect(f.page.provisioningPoP).toBe('discarded-code');
    const initialCloses = bridge.clearState.mock.calls.length;
    let finish!: () => void;
    bridge.clearState.mockImplementationOnce(() => new Promise<undefined>(resolve => { finish = () => resolve(undefined); }));
    f.transitions.next({ reason: 'pause', sequence: 1 }); f.active.next(false);
    f.transitions.next({ reason: 'stop', sequence: 2 });
    f.transitions.next({ reason: 'resume', sequence: 3 }); f.active.next(true);
    await f.settle();
    expect(install().disabled).toBe(true);
    expect(input('#provisioning-pop').value).toBe('');
    expect(bridge.getCapabilities).toHaveBeenCalledTimes(1);
    finish();
    await f.settle();
    expect(input('#device-name').value).toBe('BLINKER_FIXTURE');
    expect(input('#provisioning-pop').value).toBe('');
    expect(input('#provisioning-pop').disabled).toBe(false);
    expect(install().disabled).toBe(false);
    expect(f.restart()).toBeNull();
    expect(bridge.getCapabilities).toHaveBeenCalledTimes(2);
    expect(bridge.clearState).toHaveBeenCalledTimes(initialCloses + 1);
    f.element.querySelector<HTMLElement>('.first-install-options summary')!.click();
    install().click();
    await f.settle();
    expect(f.element.querySelector('#provisioning-pop-error')?.textContent).toContain('请输入');
    expect(bridge.requestPermissions).not.toHaveBeenCalled();
    expect(bridge.startBleScan).not.toHaveBeenCalled();
    expect(bridge.scanWifiNetworks).not.toHaveBeenCalled();
    expect(bridge.createDevice).not.toHaveBeenCalled();
    expect(bridge.connect).not.toHaveBeenCalled();
    expect(bridge.provision).not.toHaveBeenCalled();
    f.http.expectNone(() => true);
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
    if (id === 'softap-password') {
      const name = f.element.querySelector<HTMLInputElement>('#device-name')!;
      name.value = 'BLINKER_FIXTURE'; name.dispatchEvent(new Event('input')); await f.settle();
    }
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

  it.each(['ble', 'softap'] as const)('renders the busy state with the %s timing before requesting permission', async transport => {
    const f = await render(transport);
    (await f.read()).flush({ status: 200, data: context }, { headers });
    await f.settle();
    f.page.deviceName = 'BLINKER_FIXTURE';
    const main = f.element.querySelector('main')!;
    expect(main.getAttribute('aria-busy')).toBe('false');
    // Capture the first change detection, before a later test tick can repair a stale view.
    let pending: { busy: string | null; timing?: string | null } | undefined;
    bridge.requestPermissions.mockImplementationOnce(async () => {
      pending = { busy: main.getAttribute('aria-busy'),
        timing: main.querySelector('[data-provisioning-local-timings] summary')?.textContent };
      return { bluetooth: 'granted', location: 'denied', nearbyWifi: 'granted' };
    });
    await (transport === 'ble' ? f.page.startBleScan() : f.page.connectSoftAp());
    await f.settle();
    expect(pending).toEqual({ busy: 'true', timing: expect.stringContaining('权限 · 进行中') });
    expect(main.getAttribute('aria-busy')).toBe('false');
    expect(bridge.requestPermissions).toHaveBeenCalledOnce();
    expect(bridge.startBleScan).not.toHaveBeenCalled();
    expect(bridge.createDevice).not.toHaveBeenCalled();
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

  it('locks both restart actions during close and removes the local shortcut on a changed original card', async () => {
    const f = await render('softap');
    (await f.read()).flush({ status: 200, data: context }, { headers });
    await f.settle();
    const manual = () => f.element.querySelector<HTMLButtonElement>('#wifi-reconfigure-connect');
    let close!: () => void;
    bridge.clearState.mockReturnValueOnce(new Promise<undefined>(resolve => { close = () => resolve(undefined); }));
    try {
      f.active.next(false); await f.settle();
      f.active.next(true); await f.settle();
      expect(manual()?.disabled).toBe(false);
      f.restart()!.click(); await f.settle();
      expect(f.restart()?.disabled).toBe(true);
      expect(manual()?.disabled).toBe(true);
      f.http.expectNone(() => true);
    } finally { close(); }
    (await f.read()).flush({ status: 200, data: { ...context, credentialVersion: 3 } }, { headers });
    await f.settle();
    expect(f.element.textContent).toContain('原设备凭据上下文已变化');
    expect(manual()).toBeNull();
    expect(f.restart()?.disabled).toBe(false);
    f.restart()!.click();
    (await f.read()).flush({ status: 200, data: context }, { headers });
    await f.settle();
    expect(manual()?.disabled).toBe(false);
    expect(bridge.requestPermissions).not.toHaveBeenCalled();
    expect(bridge.createDevice).not.toHaveBeenCalled();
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

  it.each(['automatic', 'manual', 'discovery', 'inconsistent'])('keeps the available hotspot path without suggesting unsupported steps (%s)', async mode => {
    const automatic = mode === 'automatic' || mode === 'manual';
    const caps = {
      platform: 'android', bleProvisioning: true, softApProvisioning: automatic,
      softApSystemConnectedReadOnly: mode === 'manual' || mode === 'inconsistent', softApSystemConnectedConfigInfoRead: false,
      softApSystemConnectedWifiReconfigure: false, softApNearbyDiscovery: mode === 'discovery',
    };
    bridge.getCapabilities.mockResolvedValueOnce(caps);
    const f = await render(undefined, false, 'android', false);
    await f.settle();
    f.buttons()[1].click(); await f.settle();
    expect(!!f.element.querySelector('#discover-softap')).toBe(mode === 'discovery');
    expect(!!f.element.querySelector('#system-connected-help')).toBe(mode === 'manual');
    if (mode === 'manual') {
      const help = f.element.querySelector('#system-connected-help')!.textContent;
      const view = f.element.querySelector<HTMLButtonElement>('button[aria-describedby="system-connected-help"]')!;
      expect(view.disabled).toBe(false);
      expect(view.textContent?.trim()).toBe('已连接热点，只读查看');
      expect(help).toContain('已连接热点，只读查看');
      expect(help).not.toContain('重新开始');
      expect(f.restart()).toBeNull();
    }
    expect(f.element.textContent?.includes('系统 WLAN')).toBe(mode === 'manual');
    expect(!!f.element.querySelector('#device-name')).toBe(automatic);
    expect(f.automatic()?.disabled === false).toBe(automatic);
    expect(bridge.requestPermissions).not.toHaveBeenCalled();
    f.http.expectNone(() => true);
  });

  it.each([true, false])('does not ask for credentials or send a phone without hotspot support to WLAN (BLE %s)', async ble => {
    bridge.getCapabilities.mockResolvedValueOnce({
      platform: 'android', bleProvisioning: ble, softApProvisioning: false, softApSystemConnectedReadOnly: false,
      softApSystemConnectedConfigInfoRead: false, softApSystemConnectedWifiReconfigure: false,
    });
    const f = await render(undefined, false, 'android', false);
    await f.settle();
    f.buttons()[1].click(); await f.settle();
    expect(f.page.transport).toBe('softap');
    expect(f.element.textContent).not.toContain('系统 WLAN');
    expect(f.element.querySelector('#provisioning-pop, #device-name, #softap-password, #system-connected-help')).toBeNull();
    expect(f.automatic()).toBeUndefined();
    expect(f.element.querySelector('#hotspot-unavailable')?.textContent).toContain('不支持通过设备热点配网');
    const fallback = f.element.querySelector<HTMLButtonElement>('#use-ble-instead');
    expect(!!fallback).toBe(ble);
    if (ble) {
      fallback!.click(); await f.settle();
      expect(f.page.transport).toBe('ble');
      expect(f.element.querySelector('#provisioning-pop')).not.toBeNull();
    }
    expect(bridge.requestPermissions).not.toHaveBeenCalled();
    expect(bridge.startBleScan).not.toHaveBeenCalled();
    expect(bridge.createDevice).not.toHaveBeenCalled();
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
    if (supported) {
      expect(button.disabled).toBe(false);
    } else {
      expect(button).toBeUndefined();
      expect(f.element.textContent).toContain('不支持通过设备热点配网');
      const enter = vi.spyOn(wiFiProvCloudBoundary, 'enter');
      await f.page.connectSoftAp();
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

  it.each([26_000, 31_000])('restores the scan button after %i ms away during a throttle, without restarting discovery', async away => {
    const f = await render('ble');
    (await f.read()).flush({ status: 200, data: context }, { headers });
    await f.settle();
    let now = 0;
    Object.defineProperty(f.page, 'scanFeedback', { value: new BleScanFeedback(new BleScanCooldown(() => now)) });
    const scan = () => f.element.querySelector<HTMLButtonElement>('.scan-options button')!;
    const remaining = () => f.element.querySelector('[data-ble-scan-retry-seconds]')?.getAttribute('data-ble-scan-retry-seconds');
    bridge.startBleScan.mockRejectedValueOnce(Error('BLE_SCAN_THROTTLED'));
    scan().click(); await f.settle();
    expect(remaining()).toBe('30');
    expect(scan().disabled).toBe(true);
    f.transitions.next({ reason: 'pause', sequence: 1 }); f.active.next(false);
    await f.settle();
    now = away;
    f.transitions.next({ reason: 'resume', sequence: 2 }); f.active.next(true);
    await f.settle();
    expect(bridge.startBleScan).toHaveBeenCalledOnce();
    expect(f.restart()?.disabled).toBe(false);
    f.restart()!.click();
    (await f.read()).flush({ status: 200, data: context }, { headers });
    await f.settle();
    if (away < 30_000) {
      expect(remaining()).toBe('4');
      expect(scan().disabled).toBe(true);
      now = 30_000;
      await vi.waitFor(() => expect(remaining()).toBeUndefined(), { timeout: 2500 });
    }
    expect(remaining()).toBeUndefined();
    expect(scan().disabled).toBe(false);
    expect(bridge.startBleScan).toHaveBeenCalledOnce();
    bridge.startBleScan.mockResolvedValueOnce(undefined);
    scan().click(); await f.settle();
    expect(bridge.startBleScan).toHaveBeenCalledTimes(2);
    expect(f.page.isScanning).toBe(true);
    await f.page.stopBleScan();
  });

  it.each(['prefix', 'permission', 'busy'] as const)(
    'retires a stopped discovery list on %s before any old row can be selected', async reason => {
      const f = await render('ble', false, 'android', false);
      Object.defineProperty(f.page, 'scanFeedback', { value: new BleScanFeedback(new BleScanCooldown()) });
      bridge.startBleScan.mockResolvedValueOnce({ started: true });
      await f.settle();
      const events = new Map(bridge.addListener.mock.calls as unknown as [string, (event: unknown) => void][]);
      const scan = () => f.element.querySelector<HTMLButtonElement>('.scan-options button')!;
      const row = () => f.element.querySelector<HTMLButtonElement>('.device-row');
      const device = { id: 'old', name: 'BLINKER_old', transport: 'ble' as const };
      scan().click(); await f.settle();
      events.get('bleScanResult')!(device); await f.settle();
      scan().click(); await f.settle();
      expect(row()?.textContent).toContain(device.name);
      expect(row()?.disabled).toBe(false);

      if (reason === 'prefix') {
        const prefix = f.element.querySelector<HTMLInputElement>('#device-prefix')!;
        prefix.value = ' BLINKER_ '; prefix.dispatchEvent(new Event('input')); await f.settle();
        expect(row()?.textContent).toContain(device.name);
        prefix.value = 'OTHER_'; prefix.dispatchEvent(new Event('input')); await f.settle();
        expect(f.element.querySelector('.device-empty strong')?.textContent).toContain('等待扫描');
      } else {
        if (reason === 'permission') {
          bridge.requestPermissions.mockResolvedValueOnce({ bluetooth: 'denied', location: 'granted', nearbyWifi: 'granted' });
        } else {
          vi.spyOn(f.page as any, 'acquireDiscovery').mockRejectedValueOnce(Error('BLE_SCAN_BUSY'));
        }
        scan().click(); await f.settle();
        expect(f.page.phase).toBe('error');
        expect(f.page.statusMessage).toContain(reason === 'permission' ? '权限' : '占用');
      }
      events.get('bleScanResult')!(device); await f.settle();
      expect(row()).toBeNull();
      expect(bridge.startBleScan).toHaveBeenCalledOnce();
      if (reason === 'prefix') {
        bridge.startBleScan.mockResolvedValueOnce({ started: true });
        scan().click(); await f.settle();
        expect(bridge.startBleScan).toHaveBeenLastCalledWith(expect.objectContaining({ prefix: 'OTHER_' }));
        events.get('bleScanResult')!({ ...device, name: 'OTHER_new' });
        events.get('bleScanState')!({ state: 'completed' }); await f.settle();
        expect(row()?.textContent).toContain('OTHER_new');
        expect(row()?.disabled).toBe(false);
      }
      expect(bridge.connect).not.toHaveBeenCalled();
    });

  it('explains the ambiguous Android scan startup failure without asserting Bluetooth is off', async () => {
    const f = await render('ble', false, 'android', false);
    Object.defineProperty(f.page, 'scanFeedback', { value: new BleScanFeedback(new BleScanCooldown()) });
    bridge.startBleScan.mockResolvedValueOnce({ started: true });
    await f.settle();
    f.element.querySelector<HTMLButtonElement>('.scan-options button')!.click(); await f.settle();
    expect(f.page.isScanning).toBe(true);
    const events = new Map(bridge.addListener.mock.calls as unknown as [string, (event: unknown) => void][]);
    events.get('bleScanState')!({ state: 'failed', message: 'Bluetooth is disabled or scanning could not start.' });
    await f.settle();
    expect(f.page.phase).toBe('error');
    expect(f.page.statusMessage).toContain('检查手机蓝牙');
    expect(bridge.connect).not.toHaveBeenCalled();
  });

  it('keeps the last empty discovery result visible until the next scan or a filter change, even without QA diagnostics', async () => {
    const f = await render('ble', false, 'android', false);
    bridge.startBleScan.mockResolvedValueOnce({ started: true }).mockResolvedValueOnce({ started: true });
    Object.defineProperty(f.page, 'provisioningDiagnosticsEnabled', { value: false });
    Object.defineProperty(f.page, 'scanFeedback', { value: new BleScanFeedback(new BleScanCooldown()) });
    await f.settle();
    const events = new Map(bridge.addListener.mock.calls as unknown as [string, (event:unknown) => void][]);
    const send = (state: string) => events.get('bleScanState')!({ state });
    const scan = () => f.element.querySelector<HTMLButtonElement>('.scan-options button')!;
    const empty = () => f.element.querySelector('.device-empty strong')?.textContent?.trim();
    expect(empty()).toBe('等待扫描');
    scan().click(); await f.settle();
    expect(empty(), f.page.phase + ': ' + f.page.statusMessage).toContain('正在发现');
    send('completed'); await f.settle();
    expect(empty()).toContain('未发现设备');
    expect(f.element.querySelector('[data-ble-scan-timings]')).toBeNull();
    const prefix = f.element.querySelector<HTMLInputElement>('#device-prefix')!;
    prefix.value = 'OTHER_'; prefix.dispatchEvent(new Event('input')); await f.settle();
    expect(empty()).toBe('等待扫描');

    scan().click(); await f.settle();
    let close!: () => void;
    bridge.stopBleScan.mockImplementationOnce(() => new Promise<void>(done => { close = done; }));
    scan().click(); await f.settle();
    send('completed'); await f.settle();
    expect(empty()).toContain('正在发现');
    close(); await f.settle();
    expect(empty()).toBe('扫描已停止');
    f.buttons()[1].click(); await f.settle();
    f.buttons()[0].click(); await f.settle();
    expect(empty()).toBe('等待扫描');
    expect(bridge.connect).not.toHaveBeenCalled();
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
    expect(f.element.textContent).not.toContain('等待扫描');
    expect(status()).not.toMatch(/BLE_SCAN|private-/);
    expect(f.page.scanTimingsJson).toContain('BLE_SCAN_BUSY');
    events.get('connectionState')!({state:'failed', message:'private-network-name: exception WIFIPROV_UNKNOWN'});
    await f.settle();
    expect(status()).toContain('连接');
    expect(status()).not.toMatch(/WIFIPROV_|private-/);
    expect(bridge.provision).not.toHaveBeenCalled();
  });
});
