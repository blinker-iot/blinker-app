import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, provideRouter } from '@angular/router';
import { NavController, provideIonicAngular } from '@ionic/angular/standalone';
import { Subject } from 'rxjs';
import { DataService } from 'src/app/core/services/data.service';
import { DeviceService } from 'src/app/core/services/device.service';
import { NoticeService } from 'src/app/core/services/notice.service';
import { DeviceUpdatePage } from './device-update';

async function render(mode: string, data: Record<string, unknown>, id = 'legacy_01', isPreview = false) {
  const device = { deviceName: id, data, config: { mode, isPreview } };
  const service = {
    queryDevice: vi.fn(),
    checkDeviceUpdate: vi.fn().mockResolvedValue(0),
    checkDeviceNewVersion: vi.fn().mockResolvedValue(true),
    sendData: vi.fn(),
  };
  await TestBed.configureTestingModule({
    imports: [DeviceUpdatePage],
    providers: [
      provideRouter([]), provideIonicAngular({ animated: false }),
      { provide: ActivatedRoute, useValue: { snapshot: { paramMap: { get: () => id } } } },
      { provide: DataService, useValue: { userDataLoader: new Subject<boolean>(), device: { dict: { [id]: device } } } },
      { provide: DeviceService, useValue: service },
      { provide: NoticeService, useValue: { showToast: vi.fn() } },
      { provide: NavController, useValue: {} },
    ],
  }).compileComponents();
  const fixture = TestBed.createComponent(DeviceUpdatePage);
  fixture.detectChanges();
  await fixture.whenStable();
  fixture.detectChanges();
  return { fixture, page: fixture.componentInstance, service, el: fixture.nativeElement as HTMLElement };
}

describe('Device firmware page transport and demo isolation', () => {
  afterEach(() => TestBed.resetTestingModule());

  it('does not simulate an update on a real Device V2 record with no legacy version', async () => {
    const { page, service, el } = await render('bbp2', { enable: true });
    expect(el.textContent).toContain('此设备暂不支持在 APP 中更新固件');
    expect(el.textContent).not.toContain('1.6.0');
    expect(el.querySelector('.test-data-note, .status-action, .update-progress')).toBeNull();
    expect(el.querySelector('[aria-label="检查更新"]')).toBeNull();
    page.updateDevice();
    await page.refreshStatus();
    expect(page.isWorking).toBe(false);
    expect(service.sendData).not.toHaveBeenCalled();
    expect(service.checkDeviceUpdate).not.toHaveBeenCalled();
    expect(service.checkDeviceNewVersion).not.toHaveBeenCalled();
  });

  it('rejects stale legacy update fields even after an error on a V2 reference', async () => {
    const id = 'device_f43e445d-6d53-4e6b-9040-6e5adbc39535';
    const f = await render('mqtt', { enable: true, version: '2.0.0', newVersion: '3.0.0',
      hasNewVersion: true, upgradeData: { step: -1 } }, id);
    expect(f.el.textContent).not.toContain('重新尝试');
    expect(f.el.textContent).not.toContain('3.0.0');
    f.page.updateDevice();
    expect(f.service.queryDevice).not.toHaveBeenCalled();
    expect(f.service.sendData).not.toHaveBeenCalled();
  });

  it('reports an unreported real legacy version without manufacturing a release', async () => {
    const f = await render('mqtt', { enable: true });
    expect(f.el.textContent).toContain('尚未收到设备固件版本');
    expect(f.el.querySelector('.test-data-note, .primary-action')).toBeNull();
    expect(f.service.checkDeviceNewVersion).not.toHaveBeenCalled();
  });

  it('preserves the explicitly marked preview demo without contacting a device', async () => {
    const f = await render('bbp2', {}, 'local_preview', true);
    expect(f.el.querySelector('.test-data-note')).not.toBeNull();
    f.page.updateDevice();
    expect(f.page.isWorking).toBe(true);
    expect(f.service.sendData).not.toHaveBeenCalled();
    expect(f.service.checkDeviceUpdate).not.toHaveBeenCalled();
    f.fixture.destroy();
  });

  it('keeps the supported legacy update call explicit', async () => {
    const f = await render('mqtt', { enable: true, version: '1.4.2', newVersion: '1.6.0', hasNewVersion: true });
    expect(f.service.checkDeviceUpdate).toHaveBeenCalledTimes(1);
    expect(f.service.checkDeviceNewVersion).toHaveBeenCalledTimes(1);
    expect(f.el.querySelector('.test-data-note')).toBeNull();
    f.page.updateDevice();
    expect(f.service.sendData).toHaveBeenCalledWith(expect.anything(), '{"set":{"upgrade":true}}');
    f.fixture.destroy();
  });
});
