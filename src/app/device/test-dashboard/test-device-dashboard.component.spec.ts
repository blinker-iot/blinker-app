import { NavController } from '@ionic/angular';
import { BehaviorSubject, Subject } from 'rxjs';
import { BlinkerDevice } from '../../core/model/device.model';
import { DeviceService } from '../../core/services/device.service';
import { TestDeviceDashboardComponent } from './test-device-dashboard.component';

vi.mock('@ionic/angular', () => ({
  NavController: class {},
}));

vi.mock('@ionic/angular/standalone', () => ({
  NavController: class {},
  LoadingController: class {},
  Platform: class {},
  ToastController: class {},
}));

describe('TestDeviceDashboardComponent interface actions', () => {
  const navigateForward = vi.fn().mockResolvedValue(true);
  const saveDeviceConfig = vi.fn().mockResolvedValue(true);
  const subjectNext = vi.fn();
  let device: BlinkerDevice;
  let component: TestDeviceDashboardComponent;

  beforeEach(() => {
    vi.clearAllMocks();

    device = {
      id: 'device-1',
      deviceName: 'device-1',
      config: {
        broker: 'blinker',
        customName: '测试设备',
        mode: 'mqtt',
        component: 'TestDashboard',
      },
      data: {},
      storage: {},
      subject: { next: subjectNext },
    } as unknown as BlinkerDevice;

    component = new TestDeviceDashboardComponent(
      { saveDeviceConfig } as unknown as DeviceService,
      { navigateForward } as unknown as NavController,
      {} as never,
      { markForCheck: vi.fn() } as never,
    );

    component.device = device;
  });

  it('offers AI generation and manual panel editing', () => {
    expect(component.interfaceActions.map(action => action.id)).toEqual(['ai', 'layouter']);
  });

  it.each([
    [0, '/device-manager/device-1/uic'],
    [1, '/device/device-1/edit'],
  ] as const)('opens action %i at %s without switching the saved interface', async (index, path) => {
    await component.selectInterface(component.interfaceActions[index]);
    expect(navigateForward).toHaveBeenCalledWith(path);
    expect(saveDeviceConfig).not.toHaveBeenCalled();
    expect(subjectNext).not.toHaveBeenCalled();
    expect(device.config.component).toBe('TestDashboard');
  });

  it('keeps the dashboard active when navigation fails', async () => {
    navigateForward.mockResolvedValueOnce(false);
    await component.selectInterface(component.interfaceActions[0]);
    expect(device.config.component).toBe('TestDashboard');
    expect(subjectNext).not.toHaveBeenCalled();
  });

  it('opens the editor for preview devices without saving through the API', async () => {
    device.config.isPreview = true;

    await component.selectInterface(component.interfaceActions[1]);
    expect(saveDeviceConfig).not.toHaveBeenCalled();
    expect(navigateForward).toHaveBeenCalledWith('/device/device-1/edit');
    expect(device.config.component).toBe('TestDashboard');
  });
});

describe('TestDeviceDashboardComponent offline state', () => {
  const snapshot = () => ({
    manifestAccepted: true, stateFresh: true,
    endpoints: [
      { key: 'switch', role: 'property', valueType: 'boolean', writable: true, readable: true, value: true },
      { key: 'temp', readable: true, value: 27, unit: '°C' },
      { key: 'hidden', readable: true, value: 18 },
      { key: 'writeOnly', readable: false, value: 15 },
    ],
  });
  function setup(shared = false) {
    const state = new Subject<any>();
    const link = new BehaviorSubject('ready');
    const connectivity = new Subject<any>();
    const connection = (ready: Promise<void>) => ({
      ready, signal: new AbortController().signal, closed: new Promise<void>(() => {}), close: vi.fn(),
    });
    const port = {
      appActive: new BehaviorSubject(true),
      watchState: vi.fn(() => state), watchConnectivity: () => connectivity, watchConnection: () => link,
      openConnection: vi.fn(() => connection(Promise.reject(new Error('DEVICE_V2_OFFLINE')))),
      readStoredSnapshot: vi.fn().mockResolvedValue(snapshot()), sendCommand: vi.fn().mockResolvedValue(undefined),
    };
    const c = new TestDeviceDashboardComponent({} as never, {} as never, port as never, { markForCheck: vi.fn() } as never);
    c.device = {
      deviceName: 'lamp', cloudEnabled: true, subject: new Subject(),
      config: { mode: 'bbp2', component: 'TestDashboard', isShared: shared, hiddenEndpointKeys: ['hidden'] },
      data: { cloudReachable: false },
    } as unknown as BlinkerDevice;
    return { c, port, connection, connectivity, state, link };
  }

  it('shows saved capabilities without stale values, timestamps or commands', async () => {
    const { c, port, state } = setup();
    const stamp = c.refreshedAt;
    c.ngOnInit();
    await Promise.resolve();
    state.next({ manifestAccepted: false, endpoints: [] });
    expect(c.connectionHint).toBe('设备暂未连接');
    expect(c.showingNotice).toBe(true);
    expect(c.transportLabel).toBe('未连接');
    expect(c.error).toBe('');
    expect(c.metrics.map(m => [m.label, m.value, m.unit])).toEqual([
      ['switch', '—', ''], ['温度', '—', ''], ['writeOnly', '—', ''],
    ]);
    expect(c.refreshedAt).toBe(stamp);
    expect(c.switchKnown || c.switchOn || c.canControl).toBe(false);
    c.toggleSwitch();
    expect(port.sendCommand).not.toHaveBeenCalled();
    c.ngOnDestroy();
  });

  it('lets a live LAN state win over a late cache read, then disables controls on disconnect', async () => {
    const { c, port, connection, state, connectivity, link } = setup();
    port.openConnection.mockReturnValueOnce(connection(Promise.resolve()));
    c.ngOnInit();
    connectivity.next({ activeTransport: 'lan' });
    state.next(snapshot());
    await Promise.resolve();
    expect(c.transportLabel).toBe('局域网');
    expect(c.metrics.map(m => m.value)).toEqual(['true', '27', '—']);
    expect(c.canControl).toBe(true);
    const old = c.switchField!;
    state.next(snapshot());
    await c.toggleField(old);
    expect(port.sendCommand).not.toHaveBeenCalled();
    await c.toggleField(c.switchField!);
    expect(port.sendCommand).toHaveBeenCalledWith('lamp', 'switch', false);
    link.next('stopped');
    expect(c.canControl).toBe(false);
    expect(c.metrics.every(m => m.value === '—')).toBe(true);
    c.ngOnDestroy();
  });

  it('does not reload revoked capabilities or keep a pending connection', async () => {
    const { c, port, state, connection } = setup();
    const open = connection(Promise.resolve());
    port.openConnection.mockReturnValueOnce(open);
    c.ngOnInit();
    state.next({ accessInvalidated: true, manifestAccepted: false, endpoints: [] });
    await Promise.resolve();
    c.refresh();
    expect(c.unavailable).toBe(true);
    expect(c.metrics).toEqual([]);
    expect(open.close).toHaveBeenCalledOnce();
    expect(port.openConnection).toHaveBeenCalledOnce();
    c.ngOnDestroy();
  });

  it('discards the first device read on switching to a shared device', async () => {
    const { c, port } = setup();
    c.ngOnInit();
    c.device = { ...c.device, deviceName: 'second', config: { ...c.device.config, isShared: true } };
    c.ngOnChanges({ device: {} as never });
    await Promise.resolve();
    expect(port.readStoredSnapshot).toHaveBeenCalledOnce();
    expect(c.metrics).toEqual([]);
    c.ngOnDestroy();
  });

  it('handles synchronous connection errors and coalesces retry clicks without writing', async () => {
    const { c, port } = setup();
    port.openConnection.mockImplementationOnce(() => { throw new Error('HTTP 503'); });
    port.readStoredSnapshot.mockRejectedValue(new Error('read error'));
    c.ngOnInit();
    expect(c.error).toBe('');
    expect(c.connectionHint).toBe('设备暂未连接');
    c.refresh();
    c.refresh();
    expect(c.refreshing).toBe(true);
    expect(port.openConnection).toHaveBeenCalledTimes(2);
    await Promise.resolve();
    expect(c.refreshing).toBe(false);
    expect(c.metrics).toEqual([]);
    expect(port.sendCommand).not.toHaveBeenCalled();
    c.ngOnDestroy();
  });

  it('resubscribes on manual retry after a state stream error and ignores late data when hidden', async () => {
    const { c, port, state } = setup();
    c.ngOnInit();
    state.error(new Error('network'));
    port.watchState.mockReturnValueOnce(new Subject());
    c.refresh();
    expect(port.watchState).toHaveBeenCalledTimes(2);
    c.viewActive = false;
    await Promise.resolve();
    expect(c.metrics).toEqual([]);
    expect(c.canControl).toBe(false);
    c.ngOnDestroy();
  });
});
