import { ChangeDetectorRef, ViewContainerRef } from '@angular/core';
import { ActivatedRoute } from '@angular/router';
import { BehaviorSubject, Subject } from 'rxjs';
import { deviceComponentDict } from '../configs/components.config';
import { BlinkerDevice } from '../core/model/device.model';
import { DataService } from '../core/services/data.service';
import { homeCardStyle } from '../core/services/home-card-style';
import { DebugService } from '../debug/debug.service';
import { DevicePage } from './device.page';

const ionicMock = vi.hoisted(() => {
  class IonicStub {}

  return new Proxy(
    { IonicModule: IonicStub, ModalController: IonicStub,
      IonBackButton: IonicStub, IonButton: IonicStub, IonButtons: IonicStub,
      IonContent: IonicStub, IonHeader: IonicStub, IonModal: IonicStub, IonRouterLink: IonicStub,
      IonRouterLinkWithHref: IonicStub, IonSpinner: IonicStub, IonTitle: IonicStub, IonToolbar: IonicStub,
      IonPopover: IonicStub, IonRadio: IonicStub, IonRadioGroup: IonicStub,
      AlertController: IonicStub, NavController: IonicStub },
    {
      get: (target, property: string | symbol) => {
        if (property === 'then' || typeof property === 'symbol') return undefined;

        return target[property as keyof typeof target] ?? IonicStub;
      },
    },
  );
});

vi.mock('@ionic/angular', () => ionicMock);
vi.mock('@ionic/angular/standalone', () => ionicMock);

describe('DevicePage component switching', () => {
  let device: BlinkerDevice;
  let dataService: DataService;
  let page: DevicePage;
  let createComponent: ReturnType<typeof vi.fn>;
  let detectChanges: ReturnType<typeof vi.fn>;
  let deviceDict: Record<string, BlinkerDevice>;
  let saveDeviceConfig: ReturnType<typeof vi.fn>;

  let componentRefs: Array<{
    instance: Record<string, unknown>;
    setInput: ReturnType<typeof vi.fn>;
    changeDetectorRef: { detectChanges: ReturnType<typeof vi.fn> };
    destroy: ReturnType<typeof vi.fn>;
  }>;

  beforeEach(() => {
    device = {
      id: 'device-1',
      deviceName: 'device-1',
      config: {
        broker: 'blinker',
        customName: '测试设备',
        mode: 'mqtt',
        component: 'Layouter2Component',
        isPreview: true,
      },
      data: {},
      storage: {},
      subject: new Subject(),
    };

    componentRefs = [];

    createComponent = vi.fn(() => {
      const ref = {
        instance: {},
        setInput: vi.fn(),
        changeDetectorRef: { detectChanges: vi.fn() },
        destroy: vi.fn(),
      };

      componentRefs.push(ref);

      return ref;
    });

    const route = {
      snapshot: { queryParamMap: { get: () => null } },
      paramMap: new BehaviorSubject({
        get: (key: string) => (key === 'id' ? 'device-1' : null),
      }),
    } as unknown as ActivatedRoute;

    deviceDict = { 'device-1': device };
    detectChanges = vi.fn();
    saveDeviceConfig = vi.fn().mockResolvedValue(true);
    dataService = {
      device: { dict: deviceDict },
      deviceDataLoader: new BehaviorSubject(false),
    } as unknown as DataService;

    page = new DevicePage(
      route,
      { url: '/device/device-1', events: new Subject() } as never,
      {
        connectDevice: vi.fn(),
        disconnectDevice: vi.fn(),
        queryDevice: vi.fn(),
        saveDeviceConfig,
      } as never,
      dataService,
      { devicePageIsRoot: false } as never,
      { init: vi.fn(), end: vi.fn() } as unknown as DebugService,
      { create: vi.fn() } as never,
      { detectChanges, markForCheck: vi.fn() } as unknown as ChangeDetectorRef,
      { showToast: vi.fn() } as never,
      { get: vi.fn().mockResolvedValue(null) } as never,
    );

    page.ngOnInit();

    page.deviceView = {
      clear: vi.fn(),
      createComponent,
    } as unknown as ViewContainerRef;
  });

  afterEach(() => {
    page.ngOnDestroy();
  });

  function replayFixture() {
    Object.assign(dataService, { auth: { uuid: 'guide-owner', accessToken: 'fixture' }, isAuthCommitted: true, sessionEpoch: 1 });
    Object.assign(device.config, { mode: 'bbp2', component: 'DeviceV2', isPreview: false, isShared: false });
    device.subject.next({ key: 'component', value: 'DeviceV2' });
    return Object.assign(componentRefs[1].instance, {
      device, snapshot: { accessInvalidated: false }, originalThemeAvailable: true,
      selectOriginalTheme: vi.fn(() => true), beginPanelEdit: vi.fn(() => true),
    });
  }

  it('opens an owner replay only on the explicit picker dismissal and can replay after skipping', () => {
    const panel = replayFixture();
    page.openThemePicker();
    expect(page.canReplayGuide).toBe(true);
    expect(page.showGuide).toBe(false);
    page.onThemePickerDismiss('backdrop');
    expect(page.showGuide).toBe(false);
    page.openThemePicker();
    page.onThemePickerDismiss('replay-guide');
    expect(page.themePickerOpen).toBe(false);
    expect(page.showGuide && page.replayingGuide).toBe(true);
    page.finishGuide();
    expect(panel.selectOriginalTheme).not.toHaveBeenCalled();
    expect(page.showGuide).toBe(false);
    page.openThemePicker();
    page.onThemePickerDismiss('replay-guide');
    page.finishGuide({ panel: 'legacy', edit: false });
    expect(panel.selectOriginalTheme).toHaveBeenCalledOnce();
    expect(panel.beginPanelEdit).not.toHaveBeenCalled();
    expect(saveDeviceConfig).not.toHaveBeenCalled();
  });

  it('omits replay for imported, original 2.0 and editable shared panels and rechecks the session when the picker closes', () => {
    const panel = replayFixture();
    for (const key of ['legacyRecord', 'originalThemeSelected', 'showOriginal']) {
      panel[key] = true;
      page.openThemePicker();
      expect(page.canReplayGuide).toBe(false);
      page.onThemePickerDismiss();
      delete panel[key];
    }
    Object.assign(device.config, { isShared: true, canEditConsole: true });
    page.openThemePicker();
    expect(page.canReplayGuide).toBe(false);
    page.onThemePickerDismiss();
    device.config.isShared = false;
    page.openThemePicker();
    expect(page.canReplayGuide).toBe(true);
    Object.assign(dataService, { sessionEpoch: 2 });
    page.onThemePickerDismiss('replay-guide');
    expect(page.showGuide).toBe(false);
  });

  it.each(['session', 'access', 'disabled', 'destroy'])('rejects replay choices after %s changes', reason => {
    const panel = replayFixture();
    const before = homeCardStyle();
    page.openThemePicker();
    page.onThemePickerDismiss('replay-guide');
    expect(page.showGuide).toBe(true);
    if (reason === 'session') Object.assign(dataService, { sessionEpoch: 2 });
    if (reason === 'access') panel.snapshot.accessInvalidated = true;
    if (reason === 'disabled') device.config.disabled = true;
    if (reason === 'destroy') page.ngOnDestroy();
    expect(page.showGuide).toBe(false);
    page.finishGuide({ panel: 'legacy', home: before === 'classic' ? 'modern' : 'classic', edit: true });
    expect(homeCardStyle()).toBe(before);
    expect(panel.selectOriginalTheme).not.toHaveBeenCalled();
    expect(panel.beginPanelEdit).not.toHaveBeenCalled();
  });

  it('routes the fourth theme to the original renderer and modern themes back without overwriting the other layout', () => {
    const selectOriginalTheme = vi.fn(() => true), selectModernTheme = vi.fn(() => true);
    Object.assign(componentRefs[0].instance, { originalThemeAvailable: true,
      originalThemeSelected: true, selectOriginalTheme, selectModernTheme });
    page.selectOriginalTheme();
    expect(selectOriginalTheme).toHaveBeenCalledOnce(); expect(page.themeSaved).toBe(true);
    page.selectDeviceTheme('electronic');
    expect(selectModernTheme).toHaveBeenCalledOnce();
    expect(page.selectedDeviceTheme).toBe('electronic');
    expect(createComponent).toHaveBeenCalledTimes(1);
  });

  it.each(['palette', 'ignored palette', 'mode', 'rollback'])(
    'keeps the independent original view on %s failure and accepts a later retry', failure => {
      const panel = Object.assign(replayFixture(), { canLinkHomeTheme: true, originalThemeSelected: true });
      const link = { enabled: () => false, selectDevice: vi.fn() };
      Object.assign(page, { themeLink: link, selectedDeviceTheme: 'natural' });
      let retry = false;
      const switchMode = vi.fn(() => {
        if (!retry && (failure === 'mode' || failure === 'rollback')) return false;
        panel.originalThemeSelected = false;
        return true;
      });
      Object.assign(panel, { selectModernTheme: switchMode });

      const key = 'blinker-device-theme:device-1', previous = localStorage.getItem(key);
      localStorage.setItem(key, 'warm'); // A legacy alias of natural must survive a rollback verbatim.
      const set = localStorage.setItem.bind(localStorage);
      const write = vi.spyOn(localStorage, 'setItem').mockImplementation((k, value) => {
        if (!retry && k === key) {
          if (failure === 'ignored palette') return;
          if (failure === 'palette' || (failure === 'rollback' && value === 'warm')) throw new Error('quota');
        }
        set(k, value);
      });
      try {
        page.selectDeviceTheme('dark');
        expect(page.themeSaved).toBe(false);
        expect(page.originalThemeSelected).toBe(true);
        expect(page.selectedDeviceTheme).toBe('natural');
        expect(switchMode).toHaveBeenCalledTimes(failure.includes('palette') ? 0 : 1);
        expect(localStorage.getItem(key)).toBe(failure === 'rollback' ? 'dark' : 'warm');
        retry = true;
        page.selectDeviceTheme('dark');
        expect(page.themeSaved).toBe(true);
        expect(page.originalThemeSelected).toBe(false);
        expect(page.selectedDeviceTheme).toBe('dark');
        expect(localStorage.getItem(key)).toBe('dark');
        expect(link.selectDevice).not.toHaveBeenCalled();
      } finally {
        write.mockRestore();
        if (previous === null) localStorage.removeItem(key);
        else localStorage.setItem(key, previous);
      }
    });

  it('links the explicit palette once without replacing a saved independent choice or moving on a failed save', () => {
    const panel = Object.assign(replayFixture(), { canLinkHomeTheme: true, selectModernTheme: vi.fn(() => true) });
    const link = { enabled: () => true, selectDevice: vi.fn().mockReturnValueOnce(false).mockReturnValue(true) };
    Object.assign(page, { themeLink: link, selectedDeviceTheme: 'natural' });
    const previous = localStorage.getItem('blinker-device-theme:device-1');
    page.selectDeviceTheme('dark');
    expect(page.themeSaved).toBe(false);
    expect(panel.selectModernTheme).not.toHaveBeenCalled();
    page.selectDeviceTheme('electronic');
    expect(link.selectDevice.mock.calls).toEqual([['dark'], ['electronic']]);
    expect(panel.selectModernTheme).toHaveBeenCalledExactlyOnceWith(false);
    expect(page.themeSaved).toBe(true);
    expect(page.selectedDeviceTheme).toBe('natural');
    expect(localStorage.getItem('blinker-device-theme:device-1')).toBe(previous);
    page.selectOriginalTheme();
    expect(panel.selectOriginalTheme).toHaveBeenCalledOnce();
    expect(link.selectDevice).toHaveBeenCalledTimes(2);
  });

  it.each(['shared', 'disabled', 'preview', 'readonly', 'unlinked'])('does not change the home palette for %s', reason => {
    const panel = Object.assign(replayFixture(), {
      canLinkHomeTheme: reason !== 'readonly', selectModernTheme: vi.fn(() => true),
    });
    const link = { enabled: () => reason !== 'unlinked', selectDevice: vi.fn() };
    Object.assign(page, { themeLink: link });
    if (reason === 'shared') device.config.isShared = true;
    if (reason === 'disabled') device.config.disabled = true;
    if (reason === 'preview') device.config.isPreview = true;
    const key = 'blinker-device-theme:device-1', previous = localStorage.getItem(key);
    try {
      page.selectDeviceTheme('dark');
      expect(link.selectDevice).not.toHaveBeenCalled();
      expect(panel.selectModernTheme).toHaveBeenCalledExactlyOnceWith(false);
      expect(page.selectedDeviceTheme).toBe('dark');
    } finally {
      if (previous === null) localStorage.removeItem(key);
      else localStorage.setItem(key, previous);
    }
  });

  it('rebuilds the cached device view when the component event is emitted', () => {
    expect(createComponent).toHaveBeenLastCalledWith(
      deviceComponentDict['Layouter2Component'],
    );

    device.config.component = 'Customizer';

    device.subject.next({ key: 'component', value: 'Customizer' });
    expect(createComponent).toHaveBeenCalledTimes(2);

    expect(createComponent).toHaveBeenLastCalledWith(
      deviceComponentDict['Customizer'],
    );

    expect(componentRefs[1].setInput).toHaveBeenCalledWith(
      'customizerUrl',
      '',
    );
  });

  it('does not rebuild for unrelated device data events', () => {
    device.subject.next({ key: 'switch', value: true });
    expect(createComponent).toHaveBeenCalledTimes(1);
  });

  it('mounts only once when change detection reveals the default V2 host synchronously', async () => {
    device.config.mode = 'bbp2';
    delete device.config.component;
    detectChanges.mockImplementationOnce(() => {
      page.deviceView = { clear: vi.fn(), createComponent } as unknown as ViewContainerRef;
    });
    await page.resolveDefaultView();
    expect(createComponent.mock.calls.filter(([type]) => type === deviceComponentDict['DeviceV2'])).toHaveLength(1);
    expect(componentRefs[0].destroy).toHaveBeenCalledOnce();
    expect(componentRefs[1].setInput).toHaveBeenCalledWith('device', device);
  });

  it('retires the old draft and pending header when the selected device disappears', async () => {
    componentRefs[0].instance['panelEditSession'] = {};
    expect(page.panelEditing).toBe(true);
    delete deviceDict['device-1'];
    page.ionViewWillEnter();
    const renders = detectChanges.mock.calls.length;
    await Promise.resolve();
    expect(detectChanges).toHaveBeenCalledTimes(renders);
    expect(componentRefs[0].destroy).toHaveBeenCalledOnce();
    expect(page.panelEditing).toBe(false);
    expect(page.device).toBeUndefined();
    expect(page.deviceHeaderActions).toBeNull();
    deviceDict['device-1'] = device;
    page.ionViewWillEnter();
    expect(createComponent).toHaveBeenCalledTimes(2);
  });

  it.each(['cancel', 'navigation'])('ignores %s confirmation after the active draft changes', async action => {
    const original = { panelEditSession: {}, panelEditor: { canDeactivate: vi.fn().mockResolvedValue(true) },
      endPanelEdit: vi.fn() };
    componentRefs[0].instance = original;
    const pending = action === 'cancel' ? page.cancelPanelEdit() : page.canDeactivate();
    device.config.component = 'TestDashboard';
    device.subject.next({ key: 'component', value: 'TestDashboard' });
    const replacement = { panelEditSession: {}, endPanelEdit: vi.fn() };
    componentRefs[1].instance = replacement;
    const result = await pending;
    if (action === 'navigation') expect(result).toBe(false);
    expect(original.panelEditor.canDeactivate).toHaveBeenCalledOnce();
    expect(original.endPanelEdit).not.toHaveBeenCalled();
    expect(replacement.endPanelEdit).not.toHaveBeenCalled();
    expect(componentRefs[1].changeDetectorRef.detectChanges).toHaveBeenCalledOnce();
  });

  it('does not apply an earlier return-to-panel save to a new device', async () => {
    device.config.mode = 'bbp2';
    device.config.isPreview = false;
    device.config.component = 'TestDashboard';
    const pending = page.returnToPanel();
    expect(saveDeviceConfig).toHaveBeenCalledOnce();
    const replacement = { ...device, config: { ...device.config, isPreview: true }, subject: new Subject() };
    deviceDict['device-1'] = replacement;
    page.ionViewWillEnter();
    await pending;
    expect(page.device).toBe(replacement);
    expect(replacement.config.component).toBe('TestDashboard');
    expect(createComponent).toHaveBeenCalledTimes(2);
  });

  it('reloads a changed component when re-entering an Ionic cached page', () => {
    device.config.component = 'TestDashboard';

    page.ionViewWillEnter();
    expect(createComponent).toHaveBeenCalledTimes(2);

    expect(createComponent).toHaveBeenLastCalledWith(
      deviceComponentDict['TestDashboard'],
    );
  });

  it('passes the URL from a legacy Customizer configuration', () => {
    device.config.component = 'Customizer?https://example.com/device-ui';

    page.ionViewWillEnter();

    expect(createComponent).toHaveBeenLastCalledWith(
      deviceComponentDict['Customizer'],
    );

    expect(componentRefs[1].setInput).toHaveBeenCalledWith(
      'customizerUrl',
      'https://example.com/device-ui',
    );
  });

  it('uses the normal control center for bbp2 devices without a saved layout or explicit component', async () => {
    device.config.mode = 'bbp2';

    delete device.config.component;
    await page.resolveDefaultView();
    expect(page.usesV2DevicePage).toBe(true);

    expect(createComponent).toHaveBeenLastCalledWith(
      deviceComponentDict['DeviceV2'],
    );

    expect(componentRefs[1].setInput).toHaveBeenCalledWith('device', device);
    expect(componentRefs[1].setInput).toHaveBeenCalledWith('viewActive', true);
  });

  it('keeps an explicit component authoritative for a bbp2 device', () => {
    device.config.mode = 'bbp2';
    device.config.component = 'TestDashboard';

    page.ionViewWillEnter();
    expect(page.usesV2DevicePage).toBe(false);

    expect(createComponent).toHaveBeenLastCalledWith(
      deviceComponentDict['TestDashboard'],
    );

    expect(componentRefs[1].setInput).not.toHaveBeenCalledWith(
      'embedded',
      true,
    );
  });

  it.each([undefined, 'DeviceV2', 'RetiredDashboard'])('does not create a shell-owned one-shot connection for V2 component %s', async component => {
    device.config.mode = 'bbp2';
    device.config.isPreview = false;
    device.config.component = component;
    // Resolve ownership even before the dynamic component has loaded.
    await page.connectDevice();
    expect(page.deviceService.connectDevice).not.toHaveBeenCalled();
    expect(page.deviceService.queryDevice).not.toHaveBeenCalled();
  });

  it('leaves the debug V2 connection with its cancellable child scope', async () => {
    device.config.mode = 'bbp2'; device.config.isPreview = false;
    device.config.component = 'TestDashboard';
    await page.connectDevice();
    expect(page.deviceService.connectDevice).not.toHaveBeenCalled();
  });

  it('falls back to DeviceV2 when a bbp2 component is unknown', () => {
    device.config.mode = 'bbp2';
    device.config.component = 'RetiredDashboard';

    page.ionViewWillEnter();
    expect(page.usesV2DevicePage).toBe(true);

    expect(createComponent).toHaveBeenLastCalledWith(
      deviceComponentDict['DeviceV2'],
    );
  });

  it('bridges the Device V2 state label from the loaded component to the shell', () => {
    device.config.mode = 'bbp2';
    device.config.component = 'DeviceV2';

    page.ionViewWillEnter();

    componentRefs[1].instance['stateLabel'] = '\u5728\u7ebf';

    expect(page.deviceStateLabel).toBe('\u5728\u7ebf');

    device.config.component = 'TestDashboard';

    page.ionViewWillEnter();
    expect(page.deviceStateLabel).toBe('离线');

    device.data.state = 'waiting';

    expect(page.deviceStateLabel).toBe('正在连接');

    device.data.enable = true;

    expect(page.deviceStateLabel).toBe('在线');
  });
});

describe('DevicePage delayed BLE connection lifecycle', () => {
  let page: DevicePage | undefined;
  let routeParams: BehaviorSubject<{ get: (key: string) => string | null }>;
  let deviceDict: Record<string, BlinkerDevice>;
  let connectDevice: ReturnType<typeof vi.fn>;
  let disconnectDevice: ReturnType<typeof vi.fn>;
  let queryDevice: ReturnType<typeof vi.fn>;
  let resolveBleConnection: (connected: boolean) => void;
  let bleConnection: Promise<boolean>;
  let installPanel: ReturnType<typeof vi.fn>;
  let resolvePanel: () => void;

  const makeDevice = (
    id: string,
    mode: string,
    component?: string,
  ): BlinkerDevice => ({
    id,
    deviceName: id,
    config: {
      broker: 'blinker',
      customName: id,
      mode,
      component,
    },
    data: {},
    storage: {},
    subject: new Subject(),
  });

  beforeEach(() => {
    vi.useFakeTimers();

    const bleDevice = makeDevice('ble-device', 'ble', 'Layouter2Component');

    deviceDict = { [bleDevice.id!]: bleDevice };

    routeParams = new BehaviorSubject({
      get: (key: string) => (key === 'id' ? bleDevice.id! : null),
    });

    bleConnection = new Promise<boolean>((resolve) => {
      resolveBleConnection = resolve;
    });

    connectDevice = vi.fn((target: BlinkerDevice) =>
      target === bleDevice ? bleConnection : Promise.resolve(true),
    );

    disconnectDevice = vi.fn();
    queryDevice = vi.fn();
    installPanel = vi.fn();
    const panel = new Promise(resolve => { resolvePanel = () => resolve({ panel: { view: 'normal' } }); });

    page = new DevicePage(
      { paramMap: routeParams } as unknown as ActivatedRoute,
      { url: '/device/ble-device', events: new Subject() } as never,
      { connectDevice, disconnectDevice, queryDevice } as never,
      {
        device: { dict: deviceDict },
        deviceDataLoader: new BehaviorSubject(false),
      } as unknown as DataService,
      { devicePageIsRoot: false } as never,
      { init: vi.fn(), end: vi.fn() } as unknown as DebugService,
      { create: vi.fn() } as never,
      { detectChanges: vi.fn(), markForCheck: vi.fn() } as unknown as ChangeDetectorRef,
      { showToast: vi.fn() } as never,
      { get: vi.fn(() => panel), install: installPanel } as never,
    );

    page.ngOnInit();
  });

  afterEach(() => {
    page?.ngOnDestroy();
    vi.useRealTimers();
  });

  it.each(['destroy', 'refresh', 'editing', 'current'])('applies delayed restore only to the original live panel (%s)', async state => {
    const instance: Record<string, unknown> = {};
    const createComponent = vi.fn(() => ({ instance, setInput: vi.fn(), destroy: vi.fn(),
      changeDetectorRef: { detectChanges: vi.fn() } }));
    page!.deviceView = { clear: vi.fn(), createComponent } as unknown as ViewContainerRef;
    if (state === 'destroy') {
      page!.ngOnDestroy();
      page = undefined;
    } else if (state === 'refresh') {
      deviceDict['ble-device'].subject.next({ key: 'component', value: 'Layouter2Component' });
    } else if (state === 'editing') instance['panelEditSession'] = {};
    const initialMounts = createComponent.mock.calls.length;
    resolvePanel();
    await Promise.resolve();
    const restored = state === 'current' ? 1 : 0;
    expect(installPanel).toHaveBeenCalledTimes(restored);
    expect(createComponent).toHaveBeenCalledTimes(initialMounts + restored);
  });

  it('does not query or start a heartbeat after switching devices while BLE connects', async () => {
    const v2Device = makeDevice('v2-device', 'bbp2');

    deviceDict[v2Device.id!] = v2Device;

    routeParams.next({
      get: (key: string) => (key === 'id' ? v2Device.id! : null),
    });

    resolveBleConnection(true);

    await bleConnection;

    await Promise.resolve();
    vi.advanceTimersByTime(60_000);
    expect(disconnectDevice).toHaveBeenCalledWith(deviceDict['ble-device']);
    expect(queryDevice).not.toHaveBeenCalled();
  });

  it('does not query or start a heartbeat when destroyed while BLE connects', async () => {
    const destroyedPage = page!;

    destroyedPage.ngOnDestroy();

    page = undefined;

    resolveBleConnection(true);

    await bleConnection;

    await Promise.resolve();
    vi.advanceTimersByTime(60_000);
    expect(disconnectDevice).toHaveBeenCalledWith(deviceDict['ble-device']);
    expect(queryDevice).not.toHaveBeenCalled();
  });
});
