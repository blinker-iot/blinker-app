import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { provideRouter, Router } from '@angular/router';
import { provideIonicAngular } from '@ionic/angular/standalone';
import { BehaviorSubject, of } from 'rxjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { API } from '../../../configs/api.config';
import { DeviceUiPort } from '../../../core/device-v2/device-ui.port';
import { AppVisibilityService } from '../../../core/services/app-visibility.service';
import { DataService } from '../../../core/services/data.service';
import { NoticeService } from '../../../core/services/notice.service';
import { UserService } from '../../../core/services/user.service';
import { TabDeviceComponent } from './tab-device';

// Exercise the tab's real visit guards and recovery timer together with the
// inventory service and HTTP deadlines, without starting radio or child views.
describe('device tab cold inventory on return', () => {
  let active: BehaviorSubject<boolean>;
  let data: DataService;
  let users: UserService;
  let http: HttpTestingController;
  let tab: TabDeviceComponent;

  beforeEach(() => {
    localStorage.clear();
    active = new BehaviorSubject(true);
    TestBed.configureTestingModule({ imports: [TabDeviceComponent], providers: [
      provideRouter([]), provideIonicAngular({ animated: false }), provideHttpClient(), provideHttpClientTesting(),
      { provide: AppVisibilityService, useValue: { active } },
      { provide: DeviceUiPort, useValue: { watchBleAdapterEnabled: () => of(false) } },
      { provide: NoticeService, useValue: { hideLoading: vi.fn().mockResolvedValue(undefined) } },
    ] }).overrideComponent(TabDeviceComponent, { set: { template: '', imports: [] } });
    vi.spyOn(TestBed.inject(Router), 'url', 'get').mockReturnValue('/home/device');
    http = TestBed.inject(HttpTestingController);
    users = TestBed.inject(UserService);
    data = TestBed.inject(DataService);
    data.auth = { uuid: 'owner', accessToken: 'access', refreshToken: 'refresh', tokenType: 'bearer', token: 'access' };
    const fixture = TestBed.createComponent(TabDeviceComponent);
    fixture.detectChanges();
    tab = fixture.componentInstance;
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    http.verify();
  });

  function batch() {
    return { user: http.expectOne(API.AUTH.ME), devices: http.expectOne(API.DEVICE_V2.LIST),
      received: http.expectOne(API.DEVICE_V2.RECEIVED_SHARES), regions: http.expectOne(API.ACCOUNT.REGIONS) };
  }

  async function startupTimeout() {
    const boot = users.getAllInfo('startup'), first = batch();
    await vi.advanceTimersByTimeAsync(8_000);
    await expect(boot).resolves.toBe(false);
    expect(Object.values(first).every(request => request.cancelled)).toBe(true);
    expect(users.inventoryGap).toMatchObject({ source: 'startup', retryable: true });
    expect(tab.inventoryNotice).toContain('暂时无法获取设备列表');
  }

  it.each([10_000, 12_000])('uses the one longer recovery on return at %i ms', async resumeAt => {
    await startupTimeout();
    await vi.advanceTimersByTimeAsync(1_000);
    active.next(false);
    await vi.advanceTimersByTimeAsync(resumeAt - 9_000);
    http.verify();
    active.next(true);
    const recovery = batch();
    await vi.advanceTimersByTimeAsync(10_000);
    http.verify(); // The previous visit's timer must not dispatch another batch.
    expect(Object.values(recovery).every(request => !request.cancelled)).toBe(true);
    recovery.user.flush({ data: { id: 'owner', nickname: 'User' } });
    recovery.devices.flush({ data: { devices: [{ logicalDeviceId: 'sensor', name: 'Sensor',
      deviceType: 'ble', cloudEnabled: true, state: 'active' }] } });
    recovery.received.flush({ status: 200, data: { devices: [] } });
    recovery.regions.flush({ data: { revision: 0, order: [], rooms: {} } });
    await vi.advanceTimersByTimeAsync(0);
    expect(data.device.list).toEqual(['sensor']);
    expect(tab.inventoryNotice).toBe('');
    expect(users.inventoryGap).toBeUndefined();
    expect(TestBed.inject(NoticeService).hideLoading).toHaveBeenCalledOnce();
  });

  it('stops after fifteen seconds and does not schedule another quiet batch', async () => {
    await startupTimeout();
    active.next(false);
    active.next(true);
    const recovery = batch();
    await vi.advanceTimersByTimeAsync(14_999);
    expect(recovery.devices.cancelled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(Object.values(recovery).every(request => request.cancelled)).toBe(true);
    expect(users.inventoryGap?.retryable).not.toBe(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(tab.inventoryNotice).toContain('暂时无法获取设备列表');
  });

  it('does not carry the longer recovery into a replacement session with the same UUID', async () => {
    await startupTimeout();
    active.next(false);
    data.auth = { ...data.auth!, accessToken: 'replacement' };
    active.next(true);
    const ordinary = batch();
    await vi.advanceTimersByTimeAsync(8_000);
    expect(Object.values(ordinary).every(request => request.cancelled)).toBe(true);
    expect(users.inventoryGap?.retryable).not.toBe(true);
  });
});
