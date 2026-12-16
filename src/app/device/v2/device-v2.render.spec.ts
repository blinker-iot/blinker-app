import { ChangeDetectionStrategy, Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { provideRouter } from '@angular/router';
import { provideIonicAngular } from '@ionic/angular/standalone';
import { BehaviorSubject, Subject } from 'rxjs';
import { DeviceUiConnectivitySnapshot, DeviceUiPort, DeviceUiSnapshot } from '../../core/device-v2/device-ui.port';
import { BlinkerDevice } from '../../core/model/device.model';
import { DeviceV2PageLayoutService } from '../../core/services/device-v2-page-layout.service';
import { DeviceConsoleService } from '../../core/services/device-console.service';
import { DEVICE_CONSOLE_HOST } from '../../core/device-v2/console-host';
import { DeviceV2Page } from './device-v2.page';
import { clientTimings } from '../../core/device-v2/client-timings';

// Retain the production child/render lifecycle, with an OnPush parent reading
// its label exactly as the dynamic DevicePage header does. No device/network I/O.
@Component({ imports: [DeviceV2Page], changeDetection: ChangeDetectionStrategy.OnPush,
  template: '<span class="shell-state">{{ child()?.stateLabel }}</span><app-device-v2-page [device]="device" [embedded]="true" />' })
class EmbeddedDeviceHost {
  readonly child = signal<DeviceV2Page | undefined>(undefined);
  device = { deviceName: 'test-device', config: { mode: 'bbp2', customName: '测试设备' },
    data: {}, subject: new Subject() } as BlinkerDevice;
}

describe('embedded DeviceV2 asynchronous status rendering', () => {
  afterEach(() => TestBed.resetTestingModule());

  it('renders one read-only notice, reconnects on tap and removes the panel after revocation', async () => {
    const state = new BehaviorSubject<DeviceUiSnapshot>({
      fromCache: true, manifestRevision: 1, manifestFingerprint: 'cd'.repeat(32),
      manifestAccepted: true, stateRevision: 1, stateFresh: false,
      endpoints: [{ id: 1, key: 'lamp', role: 'property', valueType: 'boolean',
        readable: true, writable: true, notifies: true, value: true }],
    });
    const connection = new BehaviorSubject('connecting');
    const connectivity = new BehaviorSubject<DeviceUiConnectivitySnapshot>({ activeTransport: 'cloud', directConnectAllowed: false,
      bleAccess: false, bleAdapterEnabled: false, bleState: 'idle', cloudSessionState: 'idle' });
    const openConnection = vi.fn((_id: string, signal: AbortSignal) => ({
      ready: Promise.reject({ code: 'DEVICE_V2_READY_TIMEOUT', message: 'HTTP 504 /private/path' }),
      signal, closed: new Promise<void>(resolve => signal.addEventListener('abort', () => resolve())),
      close: vi.fn(),
    }));
    const sendCommand = vi.fn();
    const port = { appActive: new BehaviorSubject(true), isBleDirect: () => false,
      watchConnection: () => connection, watchConnectivity: () => connectivity,
      watchState: () => state, watchEvents: () => new Subject(), openConnection, sendCommand };
    await TestBed.configureTestingModule({ imports: [EmbeddedDeviceHost], providers: [
      provideRouter([]), provideIonicAngular({ animated: false }), { provide: DeviceUiPort, useValue: port },
      { provide: DeviceV2PageLayoutService, useValue: { get: async () => null } },
      { provide: DeviceConsoleService, useValue: {} },
      { provide: DEVICE_CONSOLE_HOST, useValue: { sessionVersion: 0 } },
    ] }).compileComponents();
    const fixture = TestBed.createComponent(EmbeddedDeviceHost);
    fixture.autoDetectChanges();
    const root: HTMLElement = fixture.nativeElement;
    const child: DeviceV2Page = fixture.debugElement.query(By.directive(DeviceV2Page)).componentInstance;
    fixture.componentInstance.child.set(child);
    const retry = () => root.querySelector<HTMLButtonElement>('.connection-note button');
    await vi.waitFor(() => expect(retry()?.disabled).toBe(false));
    connection.next('retrying');
    await vi.waitFor(() => expect(root.querySelector('.shell-state')?.textContent).toBe('未连接 · 仅查看'));
    expect(root.querySelectorAll('.notice')).toHaveLength(1);
    expect(root.querySelector('.notice')?.textContent).toContain('仅供查看');
    expect(root.textContent).not.toMatch(/HTTP|DEVICE_V2|private|控制指令/);
    expect(root.querySelector('app-page-layout-panel')).toBeTruthy();
    expect(child.panelCards.length).toBeGreaterThan(0);
    expect(child.panelCards.every(card => !card.controlAvailable)).toBe(true);
    const before = openConnection.mock.calls.length;
    retry()!.click();
    await vi.waitFor(() => expect(openConnection).toHaveBeenCalledTimes(before + 1));
    const cached = state.value;
    state.next({ ...cached, accessInvalidated: true, endpoints: [] });
    state.next({ ...cached, stateFresh: true, fromCache: false });
    await vi.waitFor(() => expect(root.querySelector('.connection-empty')?.textContent).toContain('返回设备列表'));
    expect(root.querySelector('.shell-state')?.textContent).toContain('暂时无法访问');
    expect(root.querySelector('app-page-layout-panel')).toBeNull();
    expect(retry()).toBeNull();
    expect(sendCommand).not.toHaveBeenCalled();
    fixture.destroy();
  });

  it('updates the parent header after Ready finalization without a click or parent detectChanges', async () => {
    const connectionState = new BehaviorSubject('connecting');
    const snapshot = new BehaviorSubject<DeviceUiSnapshot>({ manifestRevision: null, manifestFingerprint: null,
      manifestAccepted: false, stateRevision: null, stateFresh: false, endpoints: [] });
    let finish!: () => void;
    const ready = new Promise<void>(resolve => { finish = resolve; });
    const controller = new AbortController();
    const connectivity = new BehaviorSubject<DeviceUiConnectivitySnapshot>({ activeTransport: 'ble', directConnectAllowed: true,
      bleAccess: true, bleAdapterEnabled: true, bleState: 'connecting', cloudSessionState: 'idle' });
    let closed!: () => void;
    const connection = { ready, signal: controller.signal, closed: new Promise<void>(resolve => { closed = resolve; }),
      close: () => { controller.abort(); closed(); } };
    const port = { appActive: new BehaviorSubject(true), isBleDirect: () => true,
      watchConnection: () => connectionState,
      watchConnectivity: () => connectivity,
      watchState: () => snapshot, watchEvents: () => new Subject(), openConnection: () => connection };
    await TestBed.configureTestingModule({ imports: [EmbeddedDeviceHost], providers: [
      provideRouter([]), provideIonicAngular({ animated: false }), { provide: DeviceUiPort, useValue: port },
      { provide: DeviceV2PageLayoutService, useValue: { get: async () => null } },
      { provide: DeviceConsoleService, useValue: {} },
      { provide: DEVICE_CONSOLE_HOST, useValue: { sessionVersion: 0 } },
    ] }).compileComponents();
    const fixture = TestBed.createComponent(EmbeddedDeviceHost);
    fixture.autoDetectChanges();
    // DevicePage similarly retains the dynamically created child instance.
    fixture.componentInstance.child.set(fixture.debugElement.query(By.directive(DeviceV2Page)).componentInstance);
    clientTimings.begin('control', 'command').finish('failure', { queueMs: 0, commandMs: 25 });
    await vi.waitFor(() => expect(fixture.nativeElement.querySelector('[data-client-timing-page="control"]')?.textContent).toContain('命令调用 25 ms'));
    const timing = fixture.nativeElement.querySelector('[data-client-timing-page="control"]');
    expect(timing.tagName).toBe('SMALL'); expect(timing.closest('details')).toBeNull();
    expect(JSON.parse(timing.getAttribute('data-client-timings')).records.at(-1)).toMatchObject({ outcome: 'failure', physicalExecution: 'unobserved' });
    await vi.waitFor(() => expect(fixture.nativeElement.querySelector('.shell-state').textContent).toContain('正在连接并同步'));
    connectionState.next('ready');
    // Ready includes the authenticated Manifest and State, not only a fresh flag.
    snapshot.next({ ...snapshot.value, manifestAccepted: true, manifestRevision: 1,
      manifestFingerprint: 'ab'.repeat(32), stateRevision: 1, stateFresh: true });
    finish();
    await vi.waitFor(() => expect(fixture.componentInstance.child()!.canControl).toBe(true));
    expect(fixture.componentInstance.child()!.stateLabel).toBe('蓝牙已连接');
    await vi.waitFor(() => expect(fixture.nativeElement.querySelector('.shell-state').textContent).toBe('蓝牙已连接'));
    for (const [activeTransport, label] of [['lan', '局域网已连接'], ['cloud', '云端已连接']] as const) {
      connectivity.next({ ...connectivity.value, activeTransport });
      await vi.waitFor(() => expect(fixture.nativeElement.querySelector('.shell-state').textContent).toBe(label));
    }
    snapshot.next({ ...snapshot.value, stateFresh: false });
    await vi.waitFor(() => expect(fixture.nativeElement.querySelector('.shell-state').textContent).toBe('设备状态未同步'));
    connectionState.next('retrying');
    await vi.waitFor(() => expect(fixture.nativeElement.querySelector('.shell-state').textContent).toBe('正在重连'));
    fixture.componentInstance.device.data.cloudReachable = true;
    connectionState.next('stopped');
    await vi.waitFor(() => expect(fixture.nativeElement.querySelector('.shell-state').textContent).toBe('离线'));
    fixture.destroy();
  });
});
