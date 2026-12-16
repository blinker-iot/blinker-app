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

const bridge = vi.hoisted(() => ({
  getCapabilities: vi.fn(async () => ({
    platform: 'android', bleProvisioning: true, softApProvisioning: true, softApSystemConnectedReadOnly: true,
    softApSystemConnectedConfigInfoRead: true, softApSystemConnectedWifiReconfigure: true,
  })),
  getProvisioningNetworkState: vi.fn(async () => ({ softApAttempted: false })),
  addListener: vi.fn(async () => ({ remove: vi.fn(async () => undefined) })),
  stopBleScan: vi.fn(async () => undefined), clearState: vi.fn(async () => undefined),
  startBleScan: vi.fn(), createDevice: vi.fn(), connect: vi.fn(), provision: vi.fn(), provisionBlinkerWifiOnly: vi.fn(),
}));
vi.mock('capacitor-wifiprov', () => ({ WiFiProv: bridge }));

const id = 'device_11111111-1111-4111-8111-111111111111';
const context = { logicalDeviceId: id, credentialVersion: 2, locator: 'AQEBAQEBAQEBAQEBAQEBAQ', state: 'active', cloudEnabled: true };
const headers = { 'Cache-Control': 'private, no-store' };

async function render(preferredTransport?: string) {
  vi.spyOn(Capacitor, 'getPlatform').mockReturnValue('android');
  const active = new BehaviorSubject(true);
  const query = new Map([['mode', 'reconfigure'], ['logicalDeviceId', id]]);
  if (preferredTransport) query.set('preferredTransport', preferredTransport);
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
  const read = async () => vi.waitFor(() => http.expectOne({ method: 'GET', url: API.DEVICE_V2.DETAIL(id) }));
  const settle = async () => {
    // The native capability and release promises are not Angular pending tasks.
    await new Promise<void>(done => setTimeout(done, 0));
    await fixture.whenStable();
    fixture.componentRef.changeDetectorRef.markForCheck();
    fixture.detectChanges();
  };
  fixture.detectChanges();
  return { active, element, buttons, restart, read, settle, http, page: fixture.componentInstance };
}

describe('same-device BLE and SoftAP recovery on the production page', () => {
  afterEach(() => {
    TestBed.inject(HttpTestingController).verify();
    TestBed.resetTestingModule();
    vi.restoreAllMocks();
    vi.clearAllMocks();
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
});
