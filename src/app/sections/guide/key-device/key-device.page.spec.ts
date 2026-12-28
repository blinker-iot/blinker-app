import { Subject } from 'rxjs';

import { API } from '../../../configs/api.config';
import { getServiceRegion, setServiceRegion } from '../../../configs/service-region.config';
import { bindAuthSessionScope, captureAuthSessionScope } from '../../../core/services/auth-session-scope';
import { newDeviceOffer } from '../../../core/services/first-device-guide';
import { GatewayHttpError } from '../../../core/model/response.model';
import { KeyDeviceGuidePage } from './key-device.page';
import { requestLegacyKey } from '../../legacy-device-migration/legacy-key-request';
import { requestTemplateKey, takeTemplateKeyRequest } from './official-template-request';

describe('KeyDeviceGuidePage DeviceKey V2 flow', () => {
  const deviceKey = 'A'.repeat(43);

  beforeEach(() => {
    // Each case reuses the same account and device. A previous case's pending
    // guide would otherwise be restored as if this were an app restart.
    localStorage.clear();
  });

  function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((next) => {
      resolve = next;
    });
    return { promise, resolve };
  }

  function ownedDirectory() {
    const id = createResponse().data.device.logicalDeviceId;
    const card = { id, deviceName: id, deviceType: 'diy', tenantId: 'tenant-1',
      config: { mode: 'bbp2', isShared: false, disabled: false, isPreview: false } };
    return { list: [id], dict: { [id]: card } };
  }

  function createHarness(source?: { sourceCollection: string; sourceId: string }) {
    const imports = { enrollmentSource: vi.fn(), confirmEnrollment: vi.fn() };
    const router = { currentNavigation: vi.fn(), lastSuccessfulNavigation: vi.fn() };
    const queryParamMap = { get: (key: 'sourceId' | 'sourceCollection') => source?.[key] ?? null };
    const authDataChanged = new Subject<void>();
    const dataService = {
      auth: {
        accessToken: 'test-access-token',
        uuid: 'account-a',
      },
      sessionEpoch: 1,
      authDataChanged,
      device: { list: [], dict: {} } as ReturnType<typeof ownedDirectory>,
      getDevice(id: string) { return this.device.dict[id]; },
      deviceLoadError: { value: null as unknown },
    };
    const deviceService = {
      createDevice: vi.fn(),
      createDeviceKeyV2: vi.fn(),
      revealDeviceKeyV2: vi.fn(),
    };
    const userService = {
      getAllInfo: vi.fn().mockImplementation(async () => {
        dataService.device = ownedDirectory();
        return true;
      }),
    };
    const navController = {
      navigateRoot: vi.fn().mockResolvedValue(true),
    };
    const toast = {
      present: vi.fn().mockResolvedValue(undefined),
    };
    const toastController = {
      create: vi.fn().mockResolvedValue(toast),
    };
    const translate = {
      instant: vi.fn((key: string) => key),
    };
    const cd = {
      markForCheck: vi.fn(),
    };
    const layouts = { templateTarget: vi.fn(() => true), prepareTemplate: vi.fn() };
    const page = new KeyDeviceGuidePage(
      dataService as any,
      deviceService as any,
      userService as any,
      navController as any,
      toastController as any,
      translate as any,
      cd as any, { snapshot: { queryParamMap } } as any, imports as any, router as any, layouts as any,
    );

    return {
      page, imports, router, layouts,
      dataService,
      deviceService,
      userService,
      navController,
      toastController,
      authDataChanged,
    };
  }

  function createResponse() {
    return {
      status: 201,
      data: {
        device: {
          logicalDeviceId: 'logical/device #1',
          tenantId: 'tenant-1',
          name: 'Desk sensor',
          deviceType: 'diy',
          state: 'active',
          credentialVersion: 1,
          locator: 'A'.repeat(22),
          createdAt: 1,
          updatedAt: 1,
        },
        replayed: false,
      },
    };
  }

  function revealResponse() {
    return {
      status: 200,
      data: {
        logicalDeviceId: 'logical/device #1',
        credentialVersion: 1,
        locator: 'A'.repeat(22),
        deviceKey,
      },
    };
  }

  function offered(data: ReturnType<typeof createHarness>['dataService']) {
    const id = createResponse().data.device.logicalDeviceId;
    return !!newDeviceOffer(data as any, id, data.getDevice(id) as any)?.current();
  }

  const template = '{¨dashboard¨|{¨type¨¨tex¨¨t0¨¨温度¨}÷}';
  function templateGuide() {
    const f = createHarness();
    const data = Object.assign(f.dataService, { isAuthCommitted: true });
    const info = requestTemplateKey(data as any, '传感器', template);
    f.router.currentNavigation.mockReturnValue({ extras: { info } });
    f.deviceService.createDeviceKeyV2.mockResolvedValue(createResponse());
    f.deviceService.revealDeviceKeyV2.mockResolvedValue(revealResponse());
    const confirm = vi.fn(async () => true);
    f.layouts.prepareTemplate.mockResolvedValue({ replacing: false, confirm });
    return { ...f, info, confirm };
  }

  it('hands a template to the actual key form once and retries only navigation after a successful local save', async () => {
    const f = templateGuide();
    await f.page.ionViewWillEnter();
    expect(takeTemplateKeyRequest(f.info)).toBeUndefined();
    expect(f.page.deviceName).toBe('传感器');
    expect(f.deviceService.createDeviceKeyV2).not.toHaveBeenCalled();
    await Promise.all([f.page.createKeyDevice(), f.page.createKeyDevice()]);
    expect(f.page.phase).toBe('revealed');
    expect(f.imports.confirmEnrollment).not.toHaveBeenCalled();
    f.userService.getAllInfo.mockResolvedValueOnce(false);
    await f.page.finishKeySetup();
    expect(f.layouts.prepareTemplate).not.toHaveBeenCalled();
    f.navController.navigateRoot.mockResolvedValueOnce(false).mockRejectedValueOnce(new Error());
    await Promise.all([f.page.finishKeySetup(), f.page.finishKeySetup()]);
    await f.page.finishKeySetup();
    await f.page.finishKeySetup();
    expect(f.deviceService.createDeviceKeyV2).toHaveBeenCalledExactlyOnceWith('传感器', expect.any(String), 'diy');
    expect(f.deviceService.revealDeviceKeyV2).toHaveBeenCalledOnce();
    expect(f.layouts.prepareTemplate).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ id: createResponse().data.device.logicalDeviceId }), template, expect.any(Function));
    expect(f.confirm).toHaveBeenCalledOnce();
    expect(f.navController.navigateRoot).toHaveBeenCalledTimes(3);
    expect(f.page.secretKey).toBe('');
    expect(offered(f.dataService)).toBe(false);
  });

  it.each(['wrong-owner', 'retired', 'earlier-card', 'another-reveal', 'existing-draft', 'lost-edit', 'dismissed'] as const)(
    'will not install a template with %s', async reason => {
      const f = templateGuide();
      if (reason === 'retired') f.dataService.sessionEpoch++;
      if (reason === 'earlier-card') f.dataService.device = ownedDirectory();
      if (reason === 'another-reveal') {
        const other = revealResponse();
        other.data.logicalDeviceId = 'different';
        f.deviceService.revealDeviceKeyV2.mockResolvedValueOnce(other);
      }
      await f.page.ionViewWillEnter();
      await f.page.createKeyDevice();
      if (reason === 'wrong-owner') f.userService.getAllInfo.mockImplementationOnce(async () => {
        const directory = ownedDirectory();
        directory.dict[directory.list[0]].tenantId = 'unexpected';
        f.dataService.device = directory;
        return true;
      });
      if (reason === 'lost-edit') f.layouts.templateTarget.mockReturnValue(false);
      if (reason === 'existing-draft') f.layouts.prepareTemplate.mockResolvedValue({ replacing: true, confirm: f.confirm });
      const late = deferred<unknown>();
      if (reason === 'dismissed') f.layouts.prepareTemplate.mockReturnValue(late.promise);
      const finish = f.page.finishKeySetup();
      if (reason === 'dismissed') {
        await vi.waitFor(() => expect(f.layouts.prepareTemplate).toHaveBeenCalledOnce());
        f.page.ionViewWillLeave();
        late.resolve({ replacing: false, confirm: f.confirm });
      }
      await finish;
      expect(f.confirm).not.toHaveBeenCalled();
      expect(f.navController.navigateRoot).not.toHaveBeenCalled();
      if (reason === 'retired') expect(f.deviceService.createDeviceKeyV2).not.toHaveBeenCalled();
      if (reason === 'another-reveal') expect(f.page.secretKey).toBe('');
    });

  it('retains the request key across uncertain creation and never reissues after reveal or local save failure', async () => {
    const f = templateGuide();
    f.deviceService.createDeviceKeyV2.mockRejectedValueOnce(new Error()).mockResolvedValueOnce({
      status: 200, data: { ...createResponse().data, replayed: true },
    });
    f.deviceService.revealDeviceKeyV2.mockRejectedValueOnce(new Error());
    await f.page.ionViewWillEnter();
    await f.page.createKeyDevice();
    f.page.deviceName = 'changed-after-timeout';
    await f.page.createKeyDevice();
    expect(f.deviceService.createDeviceKeyV2.mock.calls[1]).toEqual(f.deviceService.createDeviceKeyV2.mock.calls[0]);
    await f.page.retryReveal();
    f.confirm.mockResolvedValueOnce(false);
    await f.page.finishKeySetup();
    expect(f.page.finishError).toContain('模板未保存');
    expect(f.navController.navigateRoot).not.toHaveBeenCalled();
    await f.page.finishKeySetup();
    expect(f.navController.navigateRoot).toHaveBeenCalledOnce();
    expect(f.deviceService.createDeviceKeyV2).toHaveBeenCalledTimes(2);
    expect(f.deviceService.revealDeviceKeyV2).toHaveBeenCalledTimes(2);
  });

  it.each(['racing-directory', 'existing-id', 'replay', 'success-200', 'replayed-201',
    'account', 'region', 'gateway'] as const)('checks the pre-submit directory and account on %s', async scenario => {
    const f = createHarness();
    const data = f.dataService;
    const original = API.BASE_URL;
    const region = localStorage.getItem('service-region');
    const response = createResponse();
    if (scenario === 'replay' || scenario === 'success-200') response.status = 200;
    response.data.replayed = scenario === 'replay' || scenario === 'replayed-201';
    if (scenario === 'existing-id') data.device = ownedDirectory();
    else data.device.list.push('unrelated-device');
    const creating = deferred<typeof response>();
    f.deviceService.createDeviceKeyV2.mockReturnValue(creating.promise);
    f.deviceService.revealDeviceKeyV2.mockResolvedValue(revealResponse());
    try {
      const submitted = f.page.createKeyDevice();
      // A background refresh completes before the POST response reaches this page.
      data.device = ownedDirectory();
      if (scenario === 'account') data.auth.uuid = 'another';
      if (scenario === 'region') setServiceRegion(getServiceRegion() === 'Global' ? 'China' : 'Global');
      if (scenario === 'gateway') Object.assign(API, { BASE_URL: original + '/other' });
      creating.resolve(response);
      await submitted;
      await f.page.finishKeySetup();
      expect(offered(data)).toBe(scenario === 'racing-directory');
      if (scenario === 'racing-directory') expect(f.navController.navigateRoot).toHaveBeenCalledOnce();
    } finally {
      Object.assign(API, { BASE_URL: original });
      if (region === null) localStorage.removeItem('service-region');
      else localStorage.setItem('service-region', region);
    }
  });

  it.each(['same', 'unbound', 'replacement', 'epoch', 'tenant', 'profile', 'pending'] as const)(
    'requires a proven login and fresh owner card when the profile arrives late: %s', async scenario => {
      const f = createHarness();
      const data = f.dataService;
      const login = captureAuthSessionScope();
      data.auth.uuid = undefined;
      if (scenario !== 'unbound') bindAuthSessionScope(data.auth as any, login, () => true);
      f.deviceService.createDeviceKeyV2.mockResolvedValue(createResponse());
      f.deviceService.revealDeviceKeyV2.mockResolvedValue(revealResponse());
      f.userService.getAllInfo.mockResolvedValueOnce(false).mockImplementationOnce(async () => {
        // Mirrors loadGatewayUser replacing the auth object but retaining the original scope.
        data.auth = { ...data.auth, uuid: 'account-a' };
        bindAuthSessionScope(data.auth as any, scenario === 'replacement' ? captureAuthSessionScope() : login, () => true);
        if (scenario === 'epoch') data.sessionEpoch++;
        Object.assign(data, { user: { id: scenario === 'profile' ? 'account-b' : 'account-a' },
          isAuthCommitted: scenario !== 'pending' });
        data.device = ownedDirectory();
        if (scenario === 'tenant') data.getDevice(data.device.list[0]).tenantId = 'tenant-2';
        return true;
      });
      await f.page.createKeyDevice();
      await f.page.finishKeySetup();
      expect(offered(data)).toBe(scenario === 'same');
    },
  );

  it('does not create or reveal before the user submits', () => {
    const { page, deviceService } = createHarness();

    page.ionViewWillEnter();

    expect(deviceService.createDeviceKeyV2).not.toHaveBeenCalled();
    expect(deviceService.revealDeviceKeyV2).not.toHaveBeenCalled();
    expect(deviceService.createDevice).not.toHaveBeenCalled();
  });

  it('redirects an unauthenticated user without creating a device', async () => {
    const { page, dataService, deviceService, navController } = createHarness();
    dataService.auth = null as any;

    page.ionViewWillEnter();
    await page.createKeyDevice();

    expect(navController.navigateRoot).toHaveBeenCalledWith('/login');
    expect(deviceService.createDeviceKeyV2).not.toHaveBeenCalled();
    expect(deviceService.revealDeviceKeyV2).not.toHaveBeenCalled();
  });

  it('only submits an imported source after checking its record and blocks creation after account change', async () => {
    const source = { sourceCollection: 'diy_devices', sourceId: 'c'.repeat(24) };
    const { page, imports, deviceService, authDataChanged, dataService } = createHarness(source);
    imports.enrollmentSource.mockResolvedValue({ ...source, snapshot: { displayName: 'Lamp' } });
    const loading = page.ionViewWillEnter();
    await page.createKeyDevice();
    expect(deviceService.createDeviceKeyV2).not.toHaveBeenCalled();
    await loading;
    deviceService.createDeviceKeyV2.mockResolvedValue(createResponse());
    deviceService.revealDeviceKeyV2.mockResolvedValue(revealResponse());
    await page.createKeyDevice();
    expect(deviceService.createDeviceKeyV2).toHaveBeenCalledWith('Lamp', expect.any(String), 'diy', source);
    expect(imports.confirmEnrollment).toHaveBeenCalledExactlyOnceWith(
      { ...source, snapshot: { displayName: 'Lamp' } }, createResponse().data.device.logicalDeviceId);
    dataService.sessionEpoch++;
    authDataChanged.next();
    await page.createKeyDevice();
    expect(deviceService.createDeviceKeyV2).toHaveBeenCalledOnce();
    expect(page.secretKey).toBe('');
  });

  const pending = { sourceCollection: 'devices' as const, sourceId: 'a'.repeat(24),
    snapshot: { deviceName: 'old', displayName: 'Lamp' } };

  it.each([
    [403, 'LEGACY_DEVICE_OWNER_INACTIVE', '核对新版账号'],
    [409, 'LEGACY_DEVICE_OWNERSHIP_CONFLICT', '首次迁入'],
    [409, 'LEGACY_DEVICE_TARGET_CONFLICT', '已有其他接入记录'],
    [409, 'LEGACY_DEVICE_TARGET_UNAVAILABLE', '已关联的设备当前不可用'],
  ] as const)('stops a migrated key request on %i %s without suggesting a new creation', async (httpStatus, code, hint) => {
    const f = createHarness(pending);
    f.imports.enrollmentSource.mockResolvedValue(pending);
    f.deviceService.createDeviceKeyV2.mockRejectedValue(new GatewayHttpError({ httpStatus, code, message: 'upstream detail' }));
    await f.page.ionViewWillEnter();
    await f.page.createKeyDevice();
    expect(f.page.phase).toBe('create-blocked');
    expect(f.page.showsCreateForm).toBe(false);
    expect(f.page.keyError).toContain(hint);
    expect(f.page.keyError).not.toMatch(/upstream detail|LEGACY_DEVICE_|重新创建/);
    await f.page.createKeyDevice();
    expect(f.deviceService.createDeviceKeyV2).toHaveBeenCalledOnce();
    expect(f.deviceService.revealDeviceKeyV2).not.toHaveBeenCalled();
    expect(f.imports.confirmEnrollment).not.toHaveBeenCalled();
  });

  it('consumes the detail tap once, then uses the normal reveal and waiting device page', async () => {
    const { page, imports, router, dataService, deviceService, navController } = createHarness(pending);
    const info = requestLegacyKey(dataService as any, pending);
    router.lastSuccessfulNavigation.mockReturnValue({ extras: { info } });
    const live = deferred<typeof pending>();
    imports.enrollmentSource.mockReturnValue(live.promise);
    deviceService.createDeviceKeyV2.mockResolvedValue(createResponse());
    deviceService.revealDeviceKeyV2.mockResolvedValue(revealResponse());
    const opening = page.ionViewWillEnter();
    await page.ionViewWillEnter();
    await page.createKeyDevice();
    expect(imports.enrollmentSource).toHaveBeenCalledOnce();
    expect(deviceService.createDeviceKeyV2).not.toHaveBeenCalled();
    live.resolve(pending);
    await opening;
    expect(deviceService.createDeviceKeyV2).toHaveBeenCalledExactlyOnceWith('Lamp', expect.any(String), 'diy',
      { sourceCollection: 'devices', sourceId: pending.sourceId });
    expect(deviceService.revealDeviceKeyV2).toHaveBeenCalledOnce();
    expect(page.phase).toBe('revealed');
    expect(page.keyVisible).toBe(true);
    await page.finishKeySetup();
    expect(navController.navigateRoot).toHaveBeenCalledWith('/device/logical%2Fdevice%20%231');
    expect(offered(dataService)).toBe(false);
    expect(page.secretKey).toBe('');
    await page.ionViewWillEnter();
    expect(deviceService.createDeviceKeyV2).toHaveBeenCalledOnce();
    expect(deviceService.revealDeviceKeyV2).toHaveBeenCalledOnce();
  });

  it.each(['url', 'other-source', 'other-session', 'other-account', 'linked', 'offline-preview', 'disabled', 'left'] as const)(
    'never auto-registers or reveals for %s', async scenario => {
      const { page, imports, router, dataService, deviceService } = createHarness(pending);
      const info = requestLegacyKey(dataService as any, pending);
      router.currentNavigation.mockReturnValue({ extras: {
        info: scenario === 'url' ? JSON.parse(JSON.stringify(info)) : info,
        queryParams: { auto: 'true', sourceId: pending.sourceId, sourceCollection: 'devices' },
      } });
      if (scenario === 'other-session') dataService.sessionEpoch++;
      if (scenario === 'other-account') dataService.auth.uuid = 'account-b';
      imports.enrollmentSource.mockResolvedValue({
        ...pending,
        ...(scenario === 'other-source' ? { sourceId: 'b'.repeat(24) } : {}),
        ...(scenario === 'linked' ? { logicalDeviceId: 'device_exists' } : {}),
        ...(scenario === 'offline-preview' ? { previewOnly: true } : {}),
        ...(scenario === 'disabled' ? { snapshot: { ...pending.snapshot, disabled: true } } : {}),
      });
      const open = page.ionViewWillEnter();
      if (scenario === 'left') page.ionViewWillLeave();
      await open;
      expect(deviceService.createDeviceKeyV2).not.toHaveBeenCalled();
      expect(deviceService.revealDeviceKeyV2).not.toHaveBeenCalled();
      expect(page.secretKey).toBe('');
    },
  );

  it('publishes the association before revealing and never repeats it on a reveal retry', async () => {
    const f = createHarness(pending);
    f.imports.enrollmentSource.mockResolvedValue(pending);
    await f.page.ionViewWillEnter();
    f.deviceService.createDeviceKeyV2.mockResolvedValue(createResponse());
    f.deviceService.revealDeviceKeyV2.mockRejectedValueOnce(Error('offline')).mockResolvedValue(revealResponse());
    await f.page.createKeyDevice();
    expect(f.imports.confirmEnrollment).toHaveBeenCalledBefore(f.deviceService.revealDeviceKeyV2);
    expect(f.page.phase).toBe('reveal-failed');
    await f.page.retryReveal();
    expect(f.imports.confirmEnrollment).toHaveBeenCalledOnce();
    expect(f.deviceService.createDeviceKeyV2).toHaveBeenCalledOnce();
  });

  it('reuses the migration idempotency key on explicit retry and never repeats creation on reveal failure', async () => {
    const { page, imports, router, dataService, deviceService } = createHarness(pending);
    router.currentNavigation.mockReturnValue({ extras: { info: requestLegacyKey(dataService as any, pending) } });
    imports.enrollmentSource.mockResolvedValue(pending);
    deviceService.createDeviceKeyV2.mockRejectedValueOnce(new Error('offline')).mockResolvedValue(createResponse());
    deviceService.revealDeviceKeyV2.mockRejectedValueOnce(new Error('offline')).mockResolvedValue(revealResponse());
    await page.ionViewWillEnter();
    expect(page.phase).toBe('create-failed');
    await page.createKeyDevice();
    expect(deviceService.createDeviceKeyV2.mock.calls[0]).toEqual(deviceService.createDeviceKeyV2.mock.calls[1]);
    expect(page.phase).toBe('reveal-failed');
    await page.retryReveal();
    expect(page.phase).toBe('revealed');
    expect(deviceService.createDeviceKeyV2).toHaveBeenCalledTimes(2);
    expect(deviceService.revealDeviceKeyV2).toHaveBeenCalledTimes(2);
  });

  it('does not open the old waiting device after a session change during the final refresh', async () => {
    const { page, imports, router, dataService, deviceService, userService, navController } = createHarness(pending);
    router.currentNavigation.mockReturnValue({ extras: { info: requestLegacyKey(dataService as any, pending) } });
    imports.enrollmentSource.mockResolvedValue(pending);
    deviceService.createDeviceKeyV2.mockResolvedValue(createResponse());
    deviceService.revealDeviceKeyV2.mockResolvedValue(revealResponse());
    await page.ionViewWillEnter();
    const refresh = deferred<boolean>();
    userService.getAllInfo.mockReturnValueOnce(refresh.promise);
    const finishing = page.finishKeySetup();
    dataService.sessionEpoch++;
    dataService.authDataChanged.next();
    refresh.resolve(true);
    await finishing;
    expect(page.secretKey).toBe('');
    expect(navController.navigateRoot).toHaveBeenCalledExactlyOnceWith('/home/device');
  });

  it.each(['offline', 'profile-only', 'unchanged', 'missing', 'not-listed', 'mismatched', 'shared', 'preview', 'disabled'] as const)(
    'keeps the registered source and retries only the list when the directory is %s', async scenario => {
      const f = createHarness(pending);
      const id = createResponse().data.device.logicalDeviceId;
      f.imports.enrollmentSource.mockResolvedValue(pending);
      f.deviceService.createDeviceKeyV2.mockResolvedValue(createResponse());
      f.deviceService.revealDeviceKeyV2.mockResolvedValue(revealResponse());
      await f.page.ionViewWillEnter();
      await f.page.createKeyDevice();
      f.userService.getAllInfo.mockImplementationOnce(async () => {
        if (scenario === 'offline') throw Error('offline');
        if (scenario === 'unchanged') return true;
        const directory = ownedDirectory();
        const card = directory.dict[id];
        if (scenario === 'profile-only') f.dataService.deviceLoadError.value = Error('no inventory');
        if (scenario === 'missing') directory.dict = {};
        if (scenario === 'not-listed') directory.list = [];
        if (scenario === 'mismatched') card.deviceName = 'different';
        if (scenario === 'shared') card.config.isShared = true;
        if (scenario === 'preview') card.config.isPreview = true;
        if (scenario === 'disabled') card.config.disabled = true;
        f.dataService.device = directory;
        return true;
      });

      await f.page.finishKeySetup();
      expect(f.navController.navigateRoot).not.toHaveBeenCalled();
      expect(f.page.phase).toBe('revealed');
      expect(f.page.secretKey).toBe(deviceKey);
      expect(f.page.keyVisible).toBe(false);
      expect(f.page.finishError).toBe('DEVICE_GUIDE.BLE_REGISTRATION_REFRESH_FAILED');
      expect(f.page.finishing).toBe(false);
      await f.page.createKeyDevice();
      await f.page.retryReveal();
      f.dataService.deviceLoadError.value = null;
      await f.page.finishKeySetup();
      expect(f.navController.navigateRoot).toHaveBeenCalledExactlyOnceWith('/device/' + encodeURIComponent(id));
      expect(f.page.secretKey).toBe('');
      expect(f.page.finishError).toBe('');
      expect(f.deviceService.createDeviceKeyV2).toHaveBeenCalledOnce();
      expect(f.imports.confirmEnrollment).toHaveBeenCalledOnce();
      expect(f.deviceService.revealDeviceKeyV2).toHaveBeenCalledOnce();
    },
  );

  it('keeps completion single-flight and ignores the old directory after leaving or changing account', async () => {
    for (const scenario of ['leave', 'account']) {
      const f = createHarness();
      f.deviceService.createDeviceKeyV2.mockResolvedValue(createResponse());
      f.deviceService.revealDeviceKeyV2.mockResolvedValue(revealResponse());
      await f.page.createKeyDevice();
      const refresh = deferred<boolean>();
      f.userService.getAllInfo.mockReturnValueOnce(refresh.promise);
      const completing = f.page.finishKeySetup();
      await f.page.finishKeySetup();
      expect(f.page.finishing).toBe(true);
      expect(f.userService.getAllInfo).toHaveBeenCalledTimes(2);
      if (scenario === 'leave') f.page.ionViewWillLeave();
      else f.dataService.auth.uuid = 'account-b';
      f.dataService.device = ownedDirectory();
      refresh.resolve(true);
      await completing;
      expect(f.page.secretKey).toBe('');
      expect(f.page.finishing).toBe(false);
      expect(f.navController.navigateRoot).not.toHaveBeenCalled();
    }
  });

  it.each([false, true])('does not repeat registration when navigation is cancelled or rejects (blocked=%s)', async blocked => {
    const f = createHarness();
    f.deviceService.createDeviceKeyV2.mockResolvedValue(createResponse());
    if (blocked) f.deviceService.revealDeviceKeyV2.mockRejectedValue(
      new GatewayHttpError({ httpStatus: 403, code: 'DEVICE_KEY_FORBIDDEN', message: 'denied' }),
    );
    else f.deviceService.revealDeviceKeyV2.mockResolvedValue(revealResponse());
    await f.page.createKeyDevice();
    f.navController.navigateRoot.mockResolvedValueOnce(false).mockRejectedValueOnce(Error('cancelled'));
    for (let attempt = 0; attempt < 2; attempt++) {
      await f.page.finishKeySetup();
      expect(f.page.phase).toBe(blocked ? 'reveal-blocked' : 'revealed');
      expect(f.page.finishError).toBe('DEVICE_GUIDE.BLE_REGISTRATION_OPEN_FAILED');
      expect(f.page.finishing).toBe(false);
    }
    await f.page.finishKeySetup();
    expect(f.page.phase).toBe('idle');
    expect(f.page.secretKey).toBe('');
    expect(f.deviceService.createDeviceKeyV2).toHaveBeenCalledOnce();
    expect(f.deviceService.revealDeviceKeyV2).toHaveBeenCalledOnce();
  });

  it('creates once and reveals with the locked non-secret context', async () => {
    const { page, deviceService, userService } = createHarness();
    deviceService.createDeviceKeyV2.mockResolvedValue(createResponse());
    deviceService.revealDeviceKeyV2.mockResolvedValue(revealResponse());
    page.deviceName = '  Desk sensor  ';

    await page.createKeyDevice();

    expect(deviceService.createDeviceKeyV2).toHaveBeenCalledWith(
      'Desk sensor',
      expect.any(String),
      'diy'
    );
    expect(deviceService.revealDeviceKeyV2).toHaveBeenCalledWith({
      logicalDeviceId: 'logical/device #1',
      credentialVersion: 1,
      locator: 'A'.repeat(22),
    });
    expect(deviceService.createDevice).not.toHaveBeenCalled();
    expect(page.phase).toBe('revealed');
    expect(page.secretKey).toBe(deviceKey);
    expect(userService.getAllInfo).toHaveBeenCalledTimes(1);
  });

  it('retries only reveal with the original logical device context', async () => {
    const { page, deviceService } = createHarness();
    deviceService.createDeviceKeyV2.mockResolvedValue(createResponse());
    deviceService.revealDeviceKeyV2
      .mockRejectedValueOnce(new GatewayHttpError({
        httpStatus: 503, code: 'DEVICE_KEY_STEP_UP_UNAVAILABLE', message: 'temporary failure',
      }))
      .mockResolvedValueOnce(revealResponse());

    await page.createKeyDevice();
    const firstRevealContext =
      deviceService.revealDeviceKeyV2.mock.calls[0][0];

    expect(page.phase).toBe('reveal-failed');
    expect(page.secretKey).toBe('');

    await page.retryReveal();

    expect(deviceService.createDeviceKeyV2).toHaveBeenCalledTimes(1);
    expect(deviceService.revealDeviceKeyV2).toHaveBeenCalledTimes(2);
    expect(deviceService.revealDeviceKeyV2.mock.calls[1][0]).toEqual(
      firstRevealContext
    );
    expect(page.phase).toBe('revealed');
  });

  it('discards a create response that settles after leaving the page', async () => {
    const { page, deviceService } = createHarness();
    const pendingCreate = deferred<ReturnType<typeof createResponse>>();
    deviceService.createDeviceKeyV2.mockReturnValue(pendingCreate.promise);

    const operation = page.createKeyDevice();
    expect(page.phase).toBe('creating');
    page.ionViewWillLeave();
    pendingCreate.resolve(createResponse());
    await operation;

    expect(page.phase).toBe('idle');
    expect(page.secretKey).toBe('');
    expect(deviceService.createDeviceKeyV2).toHaveBeenCalledTimes(1);
    expect(deviceService.revealDeviceKeyV2).not.toHaveBeenCalled();
  });

  it('discards a reveal response that settles after leaving the page', async () => {
    const { page, deviceService } = createHarness();
    const pendingReveal = deferred<ReturnType<typeof revealResponse>>();
    deviceService.createDeviceKeyV2.mockResolvedValue(createResponse());
    deviceService.revealDeviceKeyV2.mockReturnValue(pendingReveal.promise);

    const operation = page.createKeyDevice();
    await vi.waitFor(() => {
      expect(deviceService.revealDeviceKeyV2).toHaveBeenCalledTimes(1);
    });
    page.ionViewWillLeave();
    pendingReveal.resolve(revealResponse());
    await operation;

    expect(page.phase).toBe('idle');
    expect(page.secretKey).toBe('');
    expect(deviceService.createDeviceKeyV2).toHaveBeenCalledTimes(1);
    expect(deviceService.revealDeviceKeyV2).toHaveBeenCalledTimes(1);
  });

  it('discards a reveal response that settles after logout', async () => {
    const {
      page,
      dataService,
      deviceService,
      navController,
      authDataChanged,
    } = createHarness();
    const pendingReveal = deferred<ReturnType<typeof revealResponse>>();
    deviceService.createDeviceKeyV2.mockResolvedValue(createResponse());
    deviceService.revealDeviceKeyV2.mockReturnValue(pendingReveal.promise);

    const operation = page.createKeyDevice();
    await vi.waitFor(() => {
      expect(deviceService.revealDeviceKeyV2).toHaveBeenCalledTimes(1);
    });
    dataService.auth = null as any;
    dataService.sessionEpoch += 1;
    authDataChanged.next();
    pendingReveal.resolve(revealResponse());
    await operation;

    expect(page.phase).toBe('idle');
    expect(page.secretKey).toBe('');
    expect(navController.navigateRoot).toHaveBeenCalledWith('/login');
    expect(deviceService.createDeviceKeyV2).toHaveBeenCalledTimes(1);
    expect(deviceService.revealDeviceKeyV2).toHaveBeenCalledTimes(1);
  });

  it('keeps the create idempotency key stable for a manual create retry', async () => {
    const { page, deviceService } = createHarness();
    deviceService.createDeviceKeyV2
      .mockRejectedValueOnce(new Error('temporary failure'))
      .mockResolvedValueOnce(createResponse());
    deviceService.revealDeviceKeyV2.mockResolvedValue(revealResponse());
    page.deviceName = 'Desk sensor';

    await page.createKeyDevice();
    const firstIdempotencyKey =
      deviceService.createDeviceKeyV2.mock.calls[0][1];
    await page.createKeyDevice();

    expect(deviceService.createDeviceKeyV2).toHaveBeenCalledTimes(2);
    expect(deviceService.createDeviceKeyV2.mock.calls[1][1]).toBe(
      firstIdempotencyKey
    );
    expect(deviceService.revealDeviceKeyV2).toHaveBeenCalledTimes(1);
  });

  it('does not automatically retry pending Broker allocation and preserves the identity for a manual retry', async () => {
    const { page, deviceService } = createHarness();
    const pending = new GatewayHttpError({
      httpStatus: 503,
      code: 'BROKER_ALLOCATION_PENDING',
      message: 'pending',
    });
    deviceService.createDeviceKeyV2
      .mockRejectedValueOnce(pending)
      .mockResolvedValueOnce(createResponse());
    deviceService.revealDeviceKeyV2.mockResolvedValue(revealResponse());

    await page.createKeyDevice();

    expect(deviceService.createDeviceKeyV2).toHaveBeenCalledTimes(1);
    expect(deviceService.revealDeviceKeyV2).not.toHaveBeenCalled();
    expect(page.phase).toBe('create-failed');
    expect(page.keyError).toBe('DEVICE_GUIDE.KEY_CREATE_PREPARING_DESCRIPTION');
    const firstIdentity = deviceService.createDeviceKeyV2.mock.calls[0][1];

    await page.createKeyDevice();

    expect(deviceService.createDeviceKeyV2).toHaveBeenCalledTimes(2);
    expect(deviceService.createDeviceKeyV2.mock.calls[1][1]).toBe(firstIdentity);
    expect(page.phase).toBe('revealed');
  });

  it('stops a terminal create conflict without submitting create again', async () => {
    const { page, deviceService } = createHarness();
    deviceService.createDeviceKeyV2.mockRejectedValue(
      new GatewayHttpError({
        httpStatus: 409,
        code: 'IDEMPOTENCY_CONFLICT',
        message: 'conflict',
      })
    );

    await page.createKeyDevice();
    await page.createKeyDevice();

    expect(page.phase).toBe('create-blocked');
    expect(deviceService.createDeviceKeyV2).toHaveBeenCalledTimes(1);
    expect(deviceService.revealDeviceKeyV2).not.toHaveBeenCalled();
    expect(deviceService.createDevice).not.toHaveBeenCalled();
  });

  it.each([
    ['DEVICE_LIMIT_REACHED', 'KEY_DEVICE_LIMIT'],
    ['DEVICE_ENTITLEMENT_INVALID', 'KEY_DEVICE_ENTITLEMENT'],
  ])('explains %s without replaying create or revealing a key', async (code, key) => {
    const { page, deviceService, userService, dataService, navController } = createHarness();
    const originalAuth = dataService.auth;
    deviceService.createDeviceKeyV2.mockRejectedValue(new GatewayHttpError({
      httpStatus: 403, code, message: 'private upstream diagnostic',
      data: { limit: 1, plan: 'unverified-snapshot' },
    }));

    await page.createKeyDevice();
    const idempotencyKey = deviceService.createDeviceKeyV2.mock.calls[0][1];
    await page.createKeyDevice();
    await page.retryReveal();

    expect(page.phase).toBe('create-blocked');
    expect(page.createBlockedTitleKey).toBe(`DEVICE_GUIDE.${key}_TITLE`);
    expect(page.keyError).toBe(`DEVICE_GUIDE.${key}_DESCRIPTION`);
    expect(page.keyError).not.toContain('private upstream diagnostic');
    expect(page.showsCreateForm).toBe(false);
    expect(deviceService.createDeviceKeyV2).toHaveBeenCalledTimes(1);
    expect((page as any).idempotencyKey).toBe(idempotencyKey);
    expect(deviceService.revealDeviceKeyV2).not.toHaveBeenCalled();
    expect(deviceService.createDevice).not.toHaveBeenCalled();
    expect(userService.getAllInfo).not.toHaveBeenCalled();
    expect(navController.navigateRoot).not.toHaveBeenCalled();
    expect(dataService.auth).toBe(originalAuth);

    page.ionViewWillLeave();
    expect(page.createBlockedTitleKey).toBe('DEVICE_GUIDE.KEY_CREATE_BLOCKED_TITLE');
    expect(page.phase).toBe('idle');
    page.ngOnDestroy();
  });

  it.each([
    [403, 'DEVICE_OWNER_REQUIRED', 'KEY_CREATE_DENIED'],
    [400, 'DEVICE_LIMIT_REACHED', 'KEY_CREATE_INVALID'],
    [409, 'DEVICE_ENTITLEMENT_INVALID', 'KEY_CREATE_CONFLICT'],
  ])('does not mislabel HTTP %s / %s as an allowance rejection', async (httpStatus, code, key) => {
    const { page, deviceService } = createHarness();
    deviceService.createDeviceKeyV2.mockRejectedValue(new GatewayHttpError({
      httpStatus, code, message: 'private upstream diagnostic',
    }));

    await page.createKeyDevice();

    expect(page.phase).toBe('create-blocked');
    expect(page.createBlockedTitleKey).toBe(`DEVICE_GUIDE.${key}_TITLE`);
    expect(page.keyError).toBe(`DEVICE_GUIDE.${key}_DESCRIPTION`);
    expect(deviceService.createDeviceKeyV2).toHaveBeenCalledTimes(1);
    expect(deviceService.revealDeviceKeyV2).not.toHaveBeenCalled();
    page.ngOnDestroy();
  });

  it.each([
    [400, 'INVALID_REQUEST', 'KEY_CREATE_INVALID', 'create-blocked'],
    [401, 'AUTH_TOKEN_MISSING', 'KEY_CREATE_AUTH', 'create-blocked'],
    [403, 'AILY_REQUEST_REJECTED', 'KEY_CREATE_DENIED', 'create-blocked'],
    [404, 'HTTP_404', 'KEY_CREATE_ENDPOINT', 'create-blocked'],
    [405, 'METHOD_NOT_ALLOWED', 'KEY_CREATE_ENDPOINT', 'create-blocked'],
    [409, 'IDEMPOTENCY_CONFLICT', 'KEY_CREATE_CONFLICT', 'create-blocked'],
    [409, 'DEVICE_NOT_ACTIVE', 'KEY_CREATE_CONFLICT', 'create-blocked'],
    [410, 'SERVICE_ACCOUNT_DELETED', 'KEY_CREATE_ACCOUNT_UNAVAILABLE', 'create-blocked'],
    [429, 'COMMON_RATE_LIMITED', 'KEY_CREATE_RATE_LIMITED', 'create-failed'],
    [0, 'NETWORK_ERROR', 'KEY_CREATE_NETWORK', 'create-failed'],
    [0, 'GATEWAY_TIMEOUT', 'KEY_CREATE_TIMEOUT', 'create-failed'],
    [500, 'DEVICE_V2_INTERNAL_ERROR', 'KEY_CREATE_SERVICE', 'create-failed'],
    [502, 'AILY_UNAVAILABLE', 'KEY_CREATE_SERVICE', 'create-failed'],
    [503, 'BROKER_UNAVAILABLE', 'KEY_CREATE_SERVICE', 'create-failed'],
    [503, 'DEVICE_V2_UNAVAILABLE', 'KEY_CREATE_SERVICE', 'create-failed'],
    [503, 'BROKER_ALLOCATION_PENDING', 'KEY_CREATE_PREPARING', 'create-failed'],
    [418, 'UNKNOWN_CREATE_CODE', 'KEY_CREATE_BLOCKED', 'create-failed'],
  ])('classifies HTTP %s / %s without automatically repeating create', async (httpStatus, code, key, phase) => {
    const { page, deviceService, dataService, navController } = createHarness();
    const auth = dataService.auth;
    deviceService.createDeviceKeyV2.mockRejectedValue(new GatewayHttpError({
      httpStatus: Number(httpStatus), code: String(code), message: 'private upstream diagnostic',
    }));

    await page.createKeyDevice();
    await page.retryReveal();

    expect(page.phase).toBe(phase);
    expect(page.createBlockedTitleKey).toBe(`DEVICE_GUIDE.${key}_TITLE`);
    expect(page.keyError).toBe(`DEVICE_GUIDE.${key}_DESCRIPTION`);
    expect(page.keyError).not.toContain('private upstream diagnostic');
    expect(deviceService.createDeviceKeyV2).toHaveBeenCalledTimes(1);
    expect(deviceService.revealDeviceKeyV2).not.toHaveBeenCalled();
    expect(deviceService.createDevice).not.toHaveBeenCalled();
    expect(dataService.auth).toBe(auth);
    expect(navController.navigateRoot).not.toHaveBeenCalled();
    page.ngOnDestroy();
  });

  it('uses a safe unknown-result description for an unexpected failure', async () => {
    const { page, deviceService } = createHarness();
    deviceService.createDeviceKeyV2.mockRejectedValue(new Error('private failure'));

    await page.createKeyDevice();

    expect(page.keyError).toBe('DEVICE_GUIDE.KEY_CREATE_BLOCKED_DESCRIPTION');
    expect(deviceService.createDeviceKeyV2).toHaveBeenCalledTimes(1);
    expect(deviceService.revealDeviceKeyV2).not.toHaveBeenCalled();
    page.ngOnDestroy();
  });

  it('treats terminal reveal responses as blocked without a retry action', async () => {
    const { page, deviceService } = createHarness();
    deviceService.createDeviceKeyV2.mockResolvedValue(createResponse());
    deviceService.revealDeviceKeyV2.mockRejectedValue(
      new GatewayHttpError({
        httpStatus: 404,
        code: 'DEVICE_NOT_FOUND',
        message: 'not found',
      })
    );

    await page.createKeyDevice();
    await page.retryReveal();

    expect(page.phase).toBe('reveal-blocked');
    expect(deviceService.revealDeviceKeyV2).toHaveBeenCalledTimes(1);
    expect(deviceService.createDeviceKeyV2).toHaveBeenCalledTimes(1);
  });

  it('clears the key on leave, completion, logout, and destroy', async () => {
    const leaveHarness = createHarness();
    leaveHarness.deviceService.createDeviceKeyV2.mockResolvedValue(
      createResponse()
    );
    leaveHarness.deviceService.revealDeviceKeyV2.mockResolvedValue(
      revealResponse()
    );
    await leaveHarness.page.createKeyDevice();

    leaveHarness.page.ionViewWillLeave();

    expect(leaveHarness.page.secretKey).toBe('');

    const finishHarness = createHarness();
    finishHarness.deviceService.createDeviceKeyV2.mockResolvedValue(
      createResponse()
    );
    finishHarness.deviceService.revealDeviceKeyV2.mockResolvedValue(
      revealResponse()
    );
    await finishHarness.page.createKeyDevice();

    await finishHarness.page.finishKeySetup();

    expect(finishHarness.page.secretKey).toBe('');
    expect(finishHarness.userService.getAllInfo).toHaveBeenCalledTimes(2);
    expect(finishHarness.navController.navigateRoot).toHaveBeenCalledWith(
      '/device/logical%2Fdevice%20%231'
    );

    const logoutHarness = createHarness();
    logoutHarness.deviceService.createDeviceKeyV2.mockResolvedValue(
      createResponse()
    );
    logoutHarness.deviceService.revealDeviceKeyV2.mockResolvedValue(
      revealResponse()
    );
    await logoutHarness.page.createKeyDevice();
    logoutHarness.dataService.auth = null as any;

    logoutHarness.authDataChanged.next();

    expect(logoutHarness.page.secretKey).toBe('');
    expect(logoutHarness.navController.navigateRoot).toHaveBeenCalledWith(
      '/login'
    );

    const destroyHarness = createHarness();
    destroyHarness.deviceService.createDeviceKeyV2.mockResolvedValue(
      createResponse()
    );
    destroyHarness.deviceService.revealDeviceKeyV2.mockResolvedValue(
      revealResponse()
    );
    await destroyHarness.page.createKeyDevice();

    destroyHarness.page.ngOnDestroy();

    expect(destroyHarness.page.secretKey).toBe('');
  });

  it('clears a revealed key when the authenticated session changes', async () => {
    const {
      page,
      dataService,
      deviceService,
      navController,
      authDataChanged,
    } = createHarness();
    deviceService.createDeviceKeyV2.mockResolvedValue(createResponse());
    deviceService.revealDeviceKeyV2.mockResolvedValue(revealResponse());
    await page.createKeyDevice();
    expect(page.secretKey).toBe(deviceKey);

    dataService.sessionEpoch += 1;
    dataService.auth = { accessToken: 'second-session-token', uuid: 'account-b' };
    authDataChanged.next();

    expect(page.phase).toBe('idle');
    expect(page.secretKey).toBe('');
    expect(navController.navigateRoot).not.toHaveBeenCalledWith('/login');
  });

  it('copies a revealed DeviceKey without persisting it', async () => {
    const { page, toastController } = createHarness();
    const clipboardWrite = vi
      .spyOn(page as any, 'writeClipboard')
      .mockResolvedValue(undefined);
    page.phase = 'revealed';
    page.secretKey = deviceKey;

    try {
      await page.copyKey();

      expect(clipboardWrite).toHaveBeenCalledWith(deviceKey);
      expect(toastController.create).toHaveBeenCalledWith(
        expect.objectContaining({ message: 'DEVICE_GUIDE.KEY_COPIED' })
      );
    } finally {
      clipboardWrite.mockRestore();
    }
  });

  it('keeps the Arduino example aligned with the public Wi-Fi facade', () => {
    const { page } = createHarness();

    expect(page.arduinoExample).toContain('#include <BlinkerWiFi.h>');
    expect(page.arduinoExample).toContain('Blinker.begin(');
    expect(page.arduinoExample).toContain('REPLACE_WITH_DEVICE_KEY');
    expect(page.arduinoExample).not.toContain(deviceKey);
  });

  it('reports a Clipboard failure without clearing the visible key', async () => {
    const { page, toastController } = createHarness();
    const clipboardWrite = vi
      .spyOn(page as any, 'writeClipboard')
      .mockRejectedValue(new Error('denied'));
    page.phase = 'revealed';
    page.secretKey = deviceKey;

    try {
      await page.copyKey();

      expect(page.secretKey).toBe(deviceKey);
      expect(toastController.create).toHaveBeenCalledWith(
        expect.objectContaining({ message: 'DEVICE_GUIDE.KEY_COPY_FAILED' })
      );
    } finally {
      clipboardWrite.mockRestore();
    }
  });
});
