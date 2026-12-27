import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, provideRouter } from '@angular/router';
import { Capacitor } from '@capacitor/core';
import { AlertController, NavController, ToastController, provideIonicAngular } from '@ionic/angular/standalone';
import { BehaviorSubject, Subject } from 'rxjs';
import { DeviceUiPort } from '../../core/device-v2/device-ui.port';
import { AppVisibilityService } from '../../core/services/app-visibility.service';
import { DataService } from '../../core/services/data.service';
import { DeviceV2ManagementService } from '../../core/services/device-v2-management.service';
import { UserService } from '../../core/services/user.service';
import { Esp32ProvisionPage } from './esp32-provision.page';

const bridge = vi.hoisted(() => ({
  discoverNearbySoftAp: vi.fn<() => Promise<unknown>>(),
  clearState: vi.fn(async () => undefined),
  stopBleScan: vi.fn(async () => undefined),
  createDevice: vi.fn(),
  connect: vi.fn(),
  scanWifiNetworks: vi.fn(),
  provision: vi.fn(),
}));
vi.mock('capacitor-wifiprov', () => ({ WiFiProv: bridge }));
const openAndroid = vi.hoisted(() => vi.fn<(args: { option: string }) => Promise<{ status: boolean }>>());
vi.mock('capacitor-native-settings', () => ({
  AndroidSettings: { ApplicationDetails: 'application_details', Location: 'location' },
  NativeSettings: { openAndroid },
}));

const capabilities = {
  platform: 'android' as const, bleProvisioning: true, softApProvisioning: true,
  customEndpoints: true, qrPayloadImport: true, nativeQrScanner: false, notes: [],
};

async function render(discovery = true, active?: BehaviorSubject<boolean>) {
  if (active) vi.spyOn(Esp32ProvisionPage.prototype as any, 'preparePage').mockResolvedValue(undefined);
  else vi.spyOn(Esp32ProvisionPage.prototype, 'ngOnInit').mockResolvedValue(undefined);
  await TestBed.configureTestingModule({ imports: [Esp32ProvisionPage], providers: [
    provideRouter([]), provideIonicAngular({ animated: false }),
    { provide: ActivatedRoute, useValue: { snapshot: { queryParamMap: { get: () => null } } } },
    { provide: DataService, useValue: { auth: { uuid: 'fixture-owner' }, sessionEpoch: 1, authDataChanged: new Subject<void>() } },
    { provide: DeviceV2ManagementService, useValue: {} }, { provide: UserService, useValue: {} },
    { provide: DeviceUiPort, useValue: {} }, { provide: NavController, useValue: {} },
    { provide: ToastController, useValue: {} }, { provide: AlertController, useValue: {} },
    { provide: AppVisibilityService, useValue: { active: active ?? new BehaviorSubject(true) } },
  ] }).compileComponents();
  const fixture = TestBed.createComponent(Esp32ProvisionPage), page = fixture.componentInstance;
  Object.defineProperty(page, 'nativeSupported', { value: true });
  page.capabilities = discovery ? Object.assign({}, capabilities, { softApNearbyDiscovery: true }) : capabilities;
  page.transport = 'softap';
  fixture.autoDetectChanges();
  await fixture.whenStable();
  return { fixture, page, element: fixture.nativeElement as HTMLElement };
}

describe('nearby SoftAP discovery on the production provisioning template', () => {
  afterEach(() => { TestBed.resetTestingModule(); vi.restoreAllMocks(); vi.clearAllMocks(); });

  it('lists Android discovery-only results without a hidden SSID draft or a connection action', async () => {
    const { fixture, page, element } = await render();
    page.capabilities = { ...page.capabilities!, softApProvisioning: false };
    fixture.detectChanges();
    const ssid = 'BLINKER_111111111111';
    bridge.discoverNearbySoftAp.mockResolvedValueOnce({ hotspots: [{ ssid, rssi: -43 }] });
    const scan = element.querySelector<HTMLButtonElement>('#discover-softap')!;
    scan.click();
    await fixture.whenStable();
    expect(element.querySelector('#hotspot-unavailable')).not.toBeNull();
    expect(element.querySelector('#use-ble-instead')).not.toBeNull();
    expect(element.querySelector('#device-name, #softap-password, #provisioning-pop')).toBeNull();
    expect(element.querySelector('.scan-options .network-row')?.textContent).toContain(ssid);
    expect(element.querySelector('button.network-row')).toBeNull();
    expect(page.nearbySoftApMessage).not.toContain('填写');
    const initial = page.deviceName;
    page.chooseNearbySoftAp(ssid);
    expect(page.deviceName).toBe(initial);
    bridge.discoverNearbySoftAp.mockResolvedValueOnce({ hotspots: [] });
    scan.click();
    await fixture.whenStable();
    expect(page.nearbySoftApMessage).not.toContain('填写');
    expect(element.querySelector('.scan-options .network-row')).toBeNull();
    bridge.discoverNearbySoftAp.mockRejectedValueOnce({ code: 'SOFTAP_DISCOVERY_LOCATION_DISABLED' });
    scan.click();
    await fixture.whenStable();
    expect(page.nearbySoftApMessage).toContain('定位');
    expect(page.nearbySoftApMessage).not.toContain('填写');
    openAndroid.mockResolvedValueOnce({ status: false });
    element.querySelector<HTMLButtonElement>('#nearby-softap-settings')!.click();
    await fixture.whenStable();
    expect(page.nearbySoftApMessage).not.toContain('填写');
    expect(bridge.discoverNearbySoftAp).toHaveBeenCalledTimes(3);
    expect(bridge.createDevice).not.toHaveBeenCalled();
    expect(bridge.connect).not.toHaveBeenCalled();
    expect(bridge.provision).not.toHaveBeenCalled();
  });

  it('keeps the hotspot choice and draft on a second tap and clears them on a real switch', async () => {
    bridge.discoverNearbySoftAp.mockResolvedValueOnce({
      hotspots: [{ ssid: 'BLINKER_111111111111', rssi: -40 }],
    });
    const { fixture, element, page } = await render();
    element.querySelector<HTMLButtonElement>('#discover-softap')!.click();
    await fixture.whenStable();
    element.querySelector<HTMLButtonElement>('.scan-options .network-row')!.click();
    await fixture.whenStable();
    for (const [id, value] of [['softap-password', 'test-password'], ['provisioning-pop', 'fixture-only']]) {
      const input = element.querySelector<HTMLInputElement>('#' + id)!;
      input.value = value;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      await fixture.whenStable();
    }
    expect(page.provisioningPoP).toBe('fixture-only');
    expect(page.softApPassword).toBe('test-password');
    element.querySelector<HTMLButtonElement>('.transport-switch button[aria-pressed="true"]')!.click();
    await fixture.whenStable();
    expect(element.querySelector('.scan-options .network-row')?.getAttribute('aria-pressed')).toBe('true');
    expect(page.provisioningPoP).toBe('fixture-only');
    expect(page.softApPassword).toBe('test-password');
    expect(bridge.discoverNearbySoftAp).toHaveBeenCalledOnce();
    element.querySelector<HTMLButtonElement>('.transport-switch button[aria-pressed="false"]')!.click();
    await fixture.whenStable();
    expect(page.transport).toBe('ble');
    expect(page.nearbySoftAp).toEqual([]);
    expect(page.provisioningPoP).toBe('');
    expect(page.softApPassword).toBe('');
    expect(bridge.createDevice).not.toHaveBeenCalled();
    expect(bridge.connect).not.toHaveBeenCalled();
  });

  it('keeps manual entry available on the old native plugin and never calls the new bridge', async () => {
    const { element, page } = await render(false);
    expect(element.querySelector('#discover-softap')).toBeNull();
    const manual = element.querySelector<HTMLInputElement>('#device-name')!;
    expect(manual.disabled).toBe(false);
    await page.discoverNearbySoftAp();
    expect(bridge.discoverNearbySoftAp).not.toHaveBeenCalled();
  });

  it('starts once, filters bridge data, and only fills the hotspot name on selection', async () => {
    let settle!: (value: unknown) => void;
    bridge.discoverNearbySoftAp.mockReturnValueOnce(new Promise(resolve => { settle = resolve; }));
    const { fixture, element, page } = await render();
    const scan = element.querySelector<HTMLButtonElement>('#discover-softap')!;
    expect(bridge.discoverNearbySoftAp).not.toHaveBeenCalled();
    scan.click();
    fixture.detectChanges();
    expect(scan.disabled).toBe(true);
    expect(page.operationBusy).toBe(true);
    await page.discoverNearbySoftAp();
    await page.connectSoftAp();
    expect(bridge.discoverNearbySoftAp).toHaveBeenCalledOnce();
    settle({ hotspots: [
      { ssid: 'BLINKER_111111111111', rssi: -58 },
      { ssid: 'BLINKER_111111111111', rssi: -40, bssid: 'hidden-radio-identifier' },
      { ssid: 'router-fixture', rssi: -20 },
    ] });
    await fixture.whenStable();
    const choice = element.querySelector<HTMLButtonElement>('.scan-options .network-row')!;
    expect(choice.textContent).toContain('BLINKER_111111111111');
    expect(choice.textContent).toContain('-40 dBm');
    expect(element.textContent).not.toMatch(/hidden-radio-identifier|router-fixture/);
    choice.click();
    await fixture.whenStable();
    expect(element.querySelector<HTMLInputElement>('#device-name')?.value).toBe('BLINKER_111111111111');
    expect(choice.getAttribute('aria-pressed')).toBe('true');
    expect(bridge.createDevice).not.toHaveBeenCalled();
    expect(bridge.connect).not.toHaveBeenCalled();
    expect(bridge.scanWifiNetworks).not.toHaveBeenCalled();
    expect(bridge.provision).not.toHaveBeenCalled();
  });

  it('honours Android restart evidence before suggesting manual entry, settings or another scan', async () => {
    vi.spyOn(Capacitor, 'getPlatform').mockReturnValue('android');
    bridge.discoverNearbySoftAp.mockRejectedValueOnce({
      code: 'WIFIPROV_SCOPE_QUARANTINED', data: { nativeRestartRequired: true },
    });
    const { page, fixture, element } = await render();
    element.querySelector<HTMLButtonElement>('#discover-softap')!.click();
    await fixture.whenStable();
    expect(page.nativeRestartRequired).toBe(true);
    expect(page.phase).toBe('error');
    expect(page.nearbySoftApScanning).toBe(false);
    expect(page.nearbySoftApMessage).toBe('');
    expect(element.querySelector('.status-card')?.textContent).toContain('完全退出并重新打开 App');
    expect(element.querySelector('#discover-softap, #nearby-softap-settings, .status-card .retry-button')).toBeNull();
    expect(element.querySelector<HTMLInputElement>('#device-name')?.disabled).toBe(true);
    await page.startOver(); await page.discoverNearbySoftAp();
    expect(bridge.discoverNearbySoftAp).toHaveBeenCalledOnce();
    expect(openAndroid).not.toHaveBeenCalled();
    expect(bridge.connect).not.toHaveBeenCalled();
  });

  it.each([
    ['SOFTAP_DISCOVERY_PERMISSION_REQUIRED', '精确位置权限'],
    ['SOFTAP_DISCOVERY_TIMEOUT', '未收到新的扫描结果'],
    ['SOFTAP_DISCOVERY_BUSY', '上一次扫描或配网'],
    [undefined, '未发现支持的 ESP32 热点'],
  ] as const)('leaves an editable manual fallback for %s', async (code, expected) => {
    if (code) bridge.discoverNearbySoftAp.mockRejectedValueOnce({ code });
    else bridge.discoverNearbySoftAp.mockResolvedValueOnce({ hotspots: [] });
    const { fixture, element } = await render();
    element.querySelector<HTMLButtonElement>('#discover-softap')!.click();
    await fixture.whenStable();
    expect(element.querySelector('#nearby-softap-status')?.textContent).toContain(expected);
    expect(element.querySelector<HTMLInputElement>('#device-name')?.disabled).toBe(false);
    expect(bridge.discoverNearbySoftAp).toHaveBeenCalledOnce();
  });

  it.each([
    ['SOFTAP_DISCOVERY_PERMISSION_REQUIRED', '打开应用设置', 'application_details'],
    ['SOFTAP_DISCOVERY_LOCATION_DISABLED', '打开定位设置', 'location'],
  ])('offers a targeted Android settings shortcut only after %s and never retries on its own', async (code, label, option) => {
    bridge.discoverNearbySoftAp.mockRejectedValueOnce({ code });
    openAndroid.mockResolvedValueOnce({ status: true });
    const { page, fixture, element } = await render();
    expect(element.querySelector('#nearby-softap-settings')).toBeNull();
    await page.discoverNearbySoftAp();
    expect(openAndroid).not.toHaveBeenCalled();
    const action = element.querySelector<HTMLButtonElement>('#nearby-softap-settings')!;
    expect(action.textContent.trim()).toBe(label);
    action.click();
    action.click();
    await fixture.whenStable();
    expect(openAndroid).toHaveBeenCalledExactlyOnceWith({ option });
    expect(bridge.discoverNearbySoftAp).toHaveBeenCalledOnce();
    expect(bridge.connect).not.toHaveBeenCalled();
    expect(page.operationBusy).toBe(false);
    page.setTransport('ble');
    await page.openNearbySettings();
    expect(page.nearbySettings).toBeUndefined();
    expect(openAndroid).toHaveBeenCalledOnce();
  });

  it('shows the way back to scanning after Android settings pause and requires a manual restart', async () => {
    const active = new BehaviorSubject(true);
    const { page, fixture, element } = await render(true, active);
    bridge.discoverNearbySoftAp.mockRejectedValueOnce({ code: 'SOFTAP_DISCOVERY_PERMISSION_REQUIRED' });
    await page.discoverNearbySoftAp();
    let resolve!: (value: {status: boolean}) => void;
    openAndroid.mockReturnValueOnce(new Promise(done => { resolve = done; }));
    element.querySelector<HTMLButtonElement>('#nearby-softap-settings')!.click();
    expect(openAndroid).toHaveBeenCalledOnce();
    active.next(false);
    resolve({ status: true });
    await vi.waitFor(() => expect(bridge.clearState).toHaveBeenCalledOnce());
    active.next(true);
    await fixture.whenStable();
    const scan = element.querySelector<HTMLButtonElement>('#discover-softap')!;
    expect(scan.disabled).toBe(true);
    expect(element.querySelector('#nearby-softap-help')?.textContent).toContain('重新开始');
    expect(element.querySelector('#nearby-softap-settings')).toBeNull();
    element.querySelector<HTMLButtonElement>('.status-card .retry-button')!.click();
    await vi.waitFor(() => expect(scan.disabled).toBe(false));
    expect(element.querySelector('#nearby-softap-help')?.textContent).not.toContain('重新开始');
    expect(bridge.discoverNearbySoftAp).toHaveBeenCalledOnce();
    expect(bridge.connect).not.toHaveBeenCalled();
  });

  it('keeps manual entry on settings failure, retires stale shortcuts and ignores late native replies', async () => {
    bridge.discoverNearbySoftAp.mockRejectedValueOnce({ code: 'SOFTAP_DISCOVERY_PERMISSION_REQUIRED' })
      .mockRejectedValueOnce({ code: 'SOFTAP_DISCOVERY_TIMEOUT' })
      .mockRejectedValueOnce({ code: 'SOFTAP_DISCOVERY_LOCATION_DISABLED' });
    openAndroid.mockRejectedValueOnce(Error('private native detail'));
    const { page, element } = await render();
    await page.discoverNearbySoftAp();
    await page.openNearbySettings();
    expect(page.nearbySoftApMessage).toContain('直接填写热点名');
    expect(page.nearbySoftApMessage).not.toContain('private');
    expect(element.querySelector<HTMLInputElement>('#device-name')?.disabled).toBe(false);
    await page.discoverNearbySoftAp();
    expect(element.querySelector('#nearby-softap-settings')).toBeNull();
    await page.discoverNearbySoftAp();
    let resolve!: (value: {status: boolean}) => void;
    openAndroid.mockReturnValueOnce(new Promise(done => { resolve = done; }));
    const pending = page.openNearbySettings();
    page.ionViewWillLeave();
    resolve({ status: true });
    await pending;
    expect(page.openingNearbySettings).toBe(false);
    expect(page.nearbySoftApMessage).toBe('');
    expect(bridge.discoverNearbySoftAp).toHaveBeenCalledTimes(3);
    expect(bridge.connect).not.toHaveBeenCalled();
  });

  it('retires discovery on exit and ignores late results from the previous page', async () => {
    let settle!: (value: unknown) => void;
    bridge.discoverNearbySoftAp.mockReturnValueOnce(new Promise(resolve => { settle = resolve; }));
    const { page } = await render();
    const pending = page.discoverNearbySoftAp();
    page.ionViewWillLeave();
    await vi.waitFor(() => expect(bridge.clearState).toHaveBeenCalledOnce());
    settle({ hotspots: [{ ssid: 'BLINKER_111111111111', rssi: -50 }] });
    await pending;
    expect(page.nearbySoftAp).toEqual([]);
    expect(page.nearbySoftApMessage).toBe('');
    expect(page.nearbySoftApScanning).toBe(false);
    expect(bridge.createDevice).not.toHaveBeenCalled();
  });
});
