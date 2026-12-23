import '@angular/compiler';
import { GatewayHttpError } from '../../../core/model/response.model';
import { newDeviceOffer } from '../../../core/services/first-device-guide';
import { HttpResponse } from '@angular/common/http';
import { BehaviorSubject, of, Subject, throwError } from 'rxjs';
import { API } from '../../../configs/api.config';
import { DataService } from '../../../core/services/data.service';
import { UserService } from '../../../core/services/user.service';

import { BleDeviceGuidePage } from './ble-device.page';

describe('BleDeviceGuidePage', () => {
  function recoveryFixture(source?: { sourceCollection: string; sourceId: string }) {
    const queryParamMap = { get: (key: 'sourceId' | 'sourceCollection') => source?.[key] ?? null };
    const imports = { enrollmentSource: vi.fn(), confirmEnrollment: vi.fn() };
    const changes = new Subject<void>();
    const active = new BehaviorSubject(true), paramsChanged = new Subject<void>();
    const data = { auth: { accessToken: 'fixture', uuid: 'owner' }, sessionEpoch: 1, authDataChanged: changes };
    const ble = { replayPendingCommit: vi.fn(), pendingEnrollmentLogicalDeviceIds: vi.fn().mockResolvedValue(['ble_pending']),
      accessRegistrationSources: vi.fn().mockResolvedValue([]), accessRegistrationCheckpoints: vi.fn().mockResolvedValue([]),
      resume: vi.fn(), enroll: vi.fn(), discoverProvisioningDevices: vi.fn() };
    const nav = { navigateRoot: vi.fn().mockResolvedValue(true) };
    const users = { getAllInfo: vi.fn().mockResolvedValue(true) };
    const page = new BleDeviceGuidePage(ble as any, data as any, users as any, nav as any,
      { instant: (key: string) => key } as any, { markForCheck: () => {} } as any,
      { active } as any, { snapshot: { queryParamMap }, queryParamMap: paramsChanged } as any, imports as any);
    const session = { close: vi.fn().mockResolvedValue(undefined),
      store: { snapshot: () => ({ manifest: { fields: [{ key: 'power' }] } }) } };
    return { page, ble, data, changes, nav, session, users, imports, active, paramsChanged };
  }

  function guideFixture() {
    const f = recoveryFixture();
    const id = 'ble_AgICAgICAgICAgICAgICAg';
    const card = { id, deviceName: id, cloudEnabled: false, config: { mode: 'bbp2', isShared: false } };
    const data = Object.assign(f.data, { device: { list: [] as string[], dict: { [id]: card } },
      getDevice: () => card, deviceLoadError: new BehaviorSubject(null) });
    const offered = () => !!newDeviceOffer(data as any, id, card as any)?.current();
    const target = { device: { deviceId: 'offline-ble-fixture' } };
    return { ...f, data, id, offered, target };
  }

  it.each(['directory', 'existing', 'account', 'different-id', 'failure', 'resume'] as const)(
    'ties first-panel onboarding to one new direct enrollment with %s', async scenario => {
      const f = guideFixture();
      const { page, data, ble, id, session } = f;
      if (scenario === 'existing') data.device.list.push(id);
      ble.discoverProvisioningDevices.mockResolvedValue([f.target]);
      ble.enroll.mockImplementation(async (_target, _options, observer) => {
        await observer.pendingCredentialSaved(scenario === 'different-id' ? 'other' : id);
        if (scenario === 'failure') throw Error('offline');
        if (scenario === 'directory') data.device.list.push(id);
        if (scenario === 'account') data.auth.uuid = 'another-owner';
        return { logicalDeviceId: id, session };
      });
      page.ionViewWillEnter();
      if (scenario === 'resume') {
        await vi.waitFor(() => expect(page.pendingEnrollments).toContain('ble_pending'));
        ble.resume.mockResolvedValue({ logicalDeviceId: id, session });
        await page.resumeEnrollment('ble_pending');
      } else await page.startDiscovery();
      expect(page.phase).toBe(scenario === 'failure' ? 'failed' : 'ready');
      expect(f.offered()).toBe(scenario === 'directory');
      page.ngOnDestroy();
    });

  it.each(['directory', 'existing', 'replayed', 'recover', 'continue', 'pending'] as const)(
    'distinguishes a new independent BLE card from a registration receipt on %s', async scenario => {
      const { page, data, ble, offered, target, id } = guideFixture();
      const source = { logicalDeviceId: 'original' };
      const record = { phase: 'prepared', intent: { state: 'prepared' },
        request: { sourceLogicalDeviceId: source.logicalDeviceId, requestId: 'prior' } };
      const commit = vi.fn(async () => {
        if (scenario === 'directory') data.device.list.push(id);
        return { intent: { state: 'committed', targetLogicalDeviceId: id, replayed: scenario === 'replayed',
          device: { logicalDeviceId: id, state: 'active' } }, localReferencePending: scenario === 'pending' };
      });
      if (scenario === 'existing') data.device.list.push(id);
      ble.accessRegistrationSources.mockResolvedValue([source]);
      ble.accessRegistrationCheckpoints.mockResolvedValue(['continue', 'recover'].includes(scenario) ? [record] : []);
      Object.assign(ble, { beginAccessRegistration: commit, recoverAccessRegistration: commit,
        continueAccessRegistration: commit, discoverAccessRegistrationTargets: vi.fn().mockResolvedValue([target]) });
      page.ionViewWillEnter();
      const reg = page.registration;
      await vi.waitFor(() => expect(reg.sources).toHaveLength(1));
      if (scenario === 'recover') await reg.recover(reg.records[0]);
      else {
        if (scenario === 'continue') await reg.continuePrepared(reg.records[0]);
        else await reg.selectSource(reg.sources[0]);
        await reg.selectTarget(reg.targets[0], 'Lamp');
      }
      expect(commit).toHaveBeenCalledOnce();
      expect(page.registrationReady).toBe(scenario !== 'pending');
      expect(offered()).toBe(scenario === 'directory');
      page.ngOnDestroy();
    });

  async function migrationCandidate(replacementId?: string) {
    const source = { sourceCollection: 'devices', sourceId: 'a'.repeat(24) };
    const fixture = recoveryFixture(source);
    const { page, imports, ble, session } = fixture;
    const id = 'ble_AgICAgICAgICAgICAgICAg';
    const target = { device: { deviceId: 'AA:BB:CC:00:00:02', name: 'Nearby' } };
    imports.enrollmentSource.mockResolvedValue({ ...source, snapshot: { displayName: 'Lamp' } });
    ble.pendingEnrollmentLogicalDeviceIds.mockResolvedValue(replacementId ? [replacementId] : []);
    ble.discoverProvisioningDevices.mockResolvedValue([target]);
    ble.enroll.mockResolvedValue({ logicalDeviceId: id, session });
    page.ionViewWillEnter();
    await vi.waitFor(() => expect(page.busy).toBe(false));
    await page.startDiscovery(replacementId);
    return { ...fixture, id, source, target: page.candidates[0] };
  }

  it.each([
    [403, 'LEGACY_DEVICE_OWNER_INACTIVE', '核对新版账号'],
    [409, 'LEGACY_DEVICE_OWNERSHIP_CONFLICT', '首次迁入'],
    [409, 'LEGACY_DEVICE_TARGET_CONFLICT', '已有其他接入记录'],
    [409, 'LEGACY_DEVICE_TARGET_UNAVAILABLE', '已关联的设备当前不可用'],
  ] as const)('stops a rejected migration on %i %s without offering replacement or replay', async (httpStatus, code, hint) => {
    const f = await migrationCandidate('ble_pending');
    f.ble.enroll.mockRejectedValueOnce(new GatewayHttpError({ httpStatus, code, message: 'upstream detail' }));
    await f.page.selectCandidate(f.target);
    expect(f.page.error).toContain(hint);
    expect(f.page.error).not.toMatch(/upstream detail|LEGACY_DEVICE_|重新注册/);
    expect(f.page.canStart).toBe(false);
    expect(f.page.pendingEnrollments).toEqual([]);
    expect(f.page.candidates).toEqual([]);
    await f.page.startDiscovery();
    await f.page.startDiscovery('ble_pending');
    await f.page.resumeEnrollment('ble_pending');
    expect(f.ble.enroll).toHaveBeenCalledOnce();
    expect(f.ble.discoverProvisioningDevices).toHaveBeenCalledOnce();
    expect(f.ble.replayPendingCommit).not.toHaveBeenCalled();
    expect(f.ble.resume).not.toHaveBeenCalled();
    expect(f.imports.confirmEnrollment).not.toHaveBeenCalled();
    f.page.ngOnDestroy();
  });

  it('lets the user reselect hardware after a first intent conflicts, without repeating discovery or registration', async () => {
    const f = await migrationCandidate();
    f.ble.enroll.mockRejectedValueOnce(new GatewayHttpError({
      httpStatus: 409, code: 'LEGACY_DEVICE_TARGET_CONFLICT', message: 'upstream detail',
    }));
    await f.page.selectCandidate(f.target);
    await vi.waitFor(() => expect(f.page.busy).toBe(false));
    expect(f.page.error).toContain('核对硬件');
    expect(f.page.error).not.toMatch(/已有其他接入记录|upstream detail/);
    expect(f.page.canStart).toBe(true);
    expect(f.page.candidates).toEqual([]);
    expect(f.ble.pendingEnrollmentLogicalDeviceIds).toHaveBeenLastCalledWith(f.source);
    expect(f.ble.discoverProvisioningDevices).toHaveBeenCalledOnce();
    expect(f.ble.enroll).toHaveBeenCalledOnce();
    expect(f.imports.confirmEnrollment).not.toHaveBeenCalled();

    const next = { ...f.target, device: { deviceId: 'AA:BB:CC:00:00:03', name: 'Other' } };
    f.ble.discoverProvisioningDevices.mockResolvedValueOnce([next]);
    await f.page.startDiscovery();
    expect(f.page.phase).toBe('selecting');
    await f.page.selectCandidate(f.target);
    expect(f.ble.enroll).toHaveBeenCalledOnce();
    await f.page.selectCandidate(next);
    expect(f.ble.enroll).toHaveBeenCalledTimes(2);
    expect(f.ble.enroll).toHaveBeenLastCalledWith(next, expect.objectContaining({ legacySource: f.source }), expect.anything());
    expect(f.page.phase).toBe('ready');
    expect(f.page.error).toBe('');
    f.page.ngOnDestroy();
  });

  it('keeps a target conflict after the first credential checkpoint blocked', async () => {
    const f = await migrationCandidate();
    f.ble.enroll.mockImplementationOnce(async (_target, _options, observer) => {
      await observer.pendingCredentialSaved(f.id);
      throw new GatewayHttpError({ httpStatus: 409, code: 'LEGACY_DEVICE_TARGET_CONFLICT', message: 'conflict' });
    });
    await f.page.selectCandidate(f.target);
    expect(f.page.canStart).toBe(false);
    expect(f.page.error).toContain('返回迁入页面');
    await f.page.startDiscovery();
    expect(f.ble.discoverProvisioningDevices).toHaveBeenCalledOnce();
    expect(f.ble.enroll).toHaveBeenCalledOnce();
    expect(f.ble.replayPendingCommit).not.toHaveBeenCalled();
    expect(f.imports.confirmEnrollment).not.toHaveBeenCalled();
    f.page.ngOnDestroy();
  });

  it.each([undefined, 'ble_pending'])('requires an explicit migration choice for one board (replacement %s)', async pending => {
    const f = await migrationCandidate(pending);
    const card = { deviceName: f.id, config: { mode: 'bbp2', isShared: false } };
    Object.assign(f.data, { device: { list: [], dict: { [f.id]: card } } });
    f.ble.enroll.mockImplementationOnce(async (_target, _options, observer) => {
      await observer.pendingCredentialSaved(f.id);
      return { logicalDeviceId: f.id, session: f.session };
    });
    expect(f.page.phase).toBe('selecting');
    expect(f.page.candidateId(f.target)).toBe('00:00:02');
    expect(f.ble.enroll).not.toHaveBeenCalled();
    await f.page.selectCandidate({ ...f.target }); // stale target, even with the same advertised ID
    expect(f.ble.enroll).not.toHaveBeenCalled();
    await Promise.all([f.page.selectCandidate(f.target), f.page.selectCandidate(f.target)]);
    expect(f.ble.enroll).toHaveBeenCalledExactlyOnceWith(f.target, {
      legacySource: f.source, replacePendingLogicalDeviceId: pending, displayName: 'Lamp',
    }, expect.anything());
    expect(f.page.phase).toBe('ready');
    expect(f.page.logicalDeviceId).toBe(f.id);
    expect(f.imports.confirmEnrollment).toHaveBeenCalledOnce();
    expect(newDeviceOffer(f.data as any, f.id, card as any)).toBeUndefined();
  });

  it.each(['enroll', 'recover'])('rechecks an interrupted migration only on request after the old %s settles', async kind => {
    const f = await migrationCandidate(kind === 'recover' ? 'ble_pending' : undefined);
    let finish!: (value: any) => void;
    const late = new Promise(resolve => { finish = resolve; });
    f.ble.enroll.mockImplementation(async (_target, _options, observer) => {
      await observer.pendingCredentialSaved(f.id);
      return late;
    });
    f.ble.replayPendingCommit.mockReturnValue(late);
    const attempt = kind === 'enroll' ? f.page.selectCandidate(f.target) : f.page.resumeEnrollment('ble_pending');
    await Promise.resolve();
    f.active.next(false);
    f.active.next(true);
    expect(f.page.canStart).toBe(false);
    expect(f.page.error).toContain('核对');
    expect(f.page.pendingEnrollments).toEqual([]);
    expect(f.page.busy).toBe(true);
    await f.page.recheckMigration();
    expect(f.imports.enrollmentSource).toHaveBeenCalledOnce();
    finish(kind === 'enroll' ? { logicalDeviceId: f.id, session: f.session } : true);
    await attempt;
    expect(f.page.busy).toBe(false);
    expect(f.page.phase).toBe('interrupted');
    expect(f.session.close).toHaveBeenCalledTimes(kind === 'enroll' ? 1 : 0);
    expect(f.imports.confirmEnrollment).not.toHaveBeenCalled();
    await f.page.startDiscovery();
    await f.page.startDiscovery('ble_pending');
    await f.page.resumeEnrollment('ble_pending');
    expect(f.ble.pendingEnrollmentLogicalDeviceIds).toHaveBeenCalledOnce();
    f.ble.pendingEnrollmentLogicalDeviceIds.mockResolvedValue([f.id]);
    await Promise.all([f.page.recheckMigration(), f.page.recheckMigration()]);
    expect(f.imports.enrollmentSource).toHaveBeenCalledTimes(2);
    expect(f.ble.pendingEnrollmentLogicalDeviceIds).toHaveBeenCalledTimes(2);
    expect(f.page.pendingEnrollments).toEqual([f.id]);
    expect(f.page.canStart).toBe(false);
    expect(f.ble.discoverProvisioningDevices).toHaveBeenCalledOnce();
    expect(f.ble.enroll).toHaveBeenCalledTimes(kind === 'enroll' ? 1 : 0);
    expect(f.ble.replayPendingCommit).toHaveBeenCalledTimes(kind === 'recover' ? 1 : 0);
    expect(f.ble.resume).not.toHaveBeenCalled();
  });

  it.each(['pending', 'pause', 'leave', 'account'])('blocks retry until the migration failure checklist settles (%s)', async reason => {
    const f = await migrationCandidate();
    let resolve!: (ids: string[]) => void;
    f.ble.pendingEnrollmentLogicalDeviceIds.mockReturnValueOnce(new Promise<string[]>(done => { resolve = done; }));
    f.ble.enroll.mockRejectedValueOnce(Error('BLE_DIRECT_TIMEOUT'));
    await f.page.selectCandidate(f.target);
    expect(f.page.phase).toBe('failed');
    expect(f.page.busy).toBe(true);
    expect(f.page.canStart).toBe(false);
    await f.page.startDiscovery();
    expect(f.ble.discoverProvisioningDevices).toHaveBeenCalledOnce();
    if (reason === 'pause') { f.active.next(false); f.active.next(true); }
    if (reason === 'leave') f.page.ionViewWillLeave();
    if (reason === 'account') { f.data.auth.uuid = 'other'; f.changes.next(); }
    resolve(['ble_pending']);
    await vi.waitFor(() => expect(f.page.busy).toBe(false));
    expect(f.page.pendingEnrollments).toEqual(reason === 'pending' ? ['ble_pending'] : []);
    expect(f.page.canStart).toBe(false);
    if (reason === 'pause') expect(f.page.phase).toBe('interrupted');
    if (reason === 'leave' || reason === 'account') {
      await f.page.recheckMigration();
      expect(f.page.phase).toBe('idle');
      expect(f.imports.enrollmentSource).toHaveBeenCalledOnce();
    }
    expect(f.ble.enroll).toHaveBeenCalledOnce();
    expect(f.ble.resume).not.toHaveBeenCalled();
    expect(f.ble.replayPendingCommit).not.toHaveBeenCalled();
  });

  it('does not claim an interrupted registration is unbound when the new directory reports a link', async () => {
    const f = await migrationCandidate();
    const attempt = f.page.selectCandidate(f.target);
    f.active.next(false);
    await attempt;
    f.active.next(true);
    f.imports.enrollmentSource.mockRejectedValueOnce(Error('offline'));
    await f.page.recheckMigration();
    expect(f.page.canStart).toBe(false);
    f.imports.enrollmentSource.mockResolvedValueOnce({ ...f.source, logicalDeviceId: f.id, snapshot: { displayName: 'Lamp' } });
    await f.page.recheckMigration();
    expect(f.page.replayOnlyId).toBe(f.id);
    expect(f.page.canStart).toBe(false);
    await f.page.startDiscovery();
    expect(f.ble.discoverProvisioningDevices).toHaveBeenCalledOnce();
    expect(f.ble.enroll).toHaveBeenCalledOnce();
    expect(f.ble.resume).not.toHaveBeenCalled();
  });

  it('drops an unselected candidate on pause without requiring registration recovery', async () => {
    const f = await migrationCandidate();
    f.active.next(false); f.active.next(true);
    await f.page.selectCandidate(f.target);
    expect(f.page.phase).toBe('idle');
    expect(f.page.canStart).toBe(true);
    expect(f.page.candidates).toEqual([]);
    expect(f.ble.enroll).not.toHaveBeenCalled();
    expect(f.ble.discoverProvisioningDevices).toHaveBeenCalledOnce();
  });

  it('keeps a committed migration across pause, closes BLE and rechecks ownership only on Finish', async () => {
    const f = await migrationCandidate();
    await f.page.selectCandidate(f.target);
    f.active.next(false);
    await f.page.finish();
    f.active.next(true);
    expect(f.session.close).toHaveBeenCalledOnce();
    expect(f.page.phase).toBe('ready');
    expect(f.page.logicalDeviceId).toBe(f.id);
    expect(f.page.canStart).toBe(false);
    expect(f.users.getAllInfo).not.toHaveBeenCalled();
    expect(f.nav.navigateRoot).not.toHaveBeenCalled();
    await f.page.startDiscovery();
    await f.page.selectCandidate(f.target);
    expect(f.ble.discoverProvisioningDevices).toHaveBeenCalledOnce();
    expect(f.ble.enroll).toHaveBeenCalledOnce();
    const card = { id: f.id, cloudEnabled: false, config: { mode: 'bbp2', isShared: false } };
    f.users.getAllInfo.mockImplementation(async () => {
      Object.assign(f.data, { device: { list: [f.id] }, deviceLoadError: { value: null }, getDevice: () => card });
      return true;
    });
    await f.page.finish();
    expect(f.users.getAllInfo).toHaveBeenCalledOnce();
    expect(f.nav.navigateRoot).toHaveBeenCalledExactlyOnceWith('/device/' + f.id);
    expect(f.session.close).toHaveBeenCalledOnce();
  });

  it.each(['account', 'source', 'collection', 'exit'])('retires the paused completion on %s change', async reason => {
    const f = await migrationCandidate();
    await f.page.selectCandidate(f.target);
    f.active.next(false);
    if (reason === 'account') {
      f.data.auth.uuid = 'other';
      f.changes.next();
    } else if (reason === 'exit') f.page.ionViewWillLeave();
    else {
      if (reason === 'source') f.source.sourceId = 'b'.repeat(24);
      else f.source.sourceCollection = 'diy_devices';
      f.paramsChanged.next();
    }
    f.active.next(true);
    await f.page.finish();
    expect(f.page.phase).toBe('idle');
    expect(f.page.logicalDeviceId).toBe('');
    expect(f.users.getAllInfo).not.toHaveBeenCalled();
    expect(f.nav.navigateRoot).not.toHaveBeenCalledWith('/device/' + f.id);
    expect(f.ble.enroll).toHaveBeenCalledOnce();
  });

  it('does not let a changed migration source accept the previous scan', async () => {
    const f = await migrationCandidate();
    f.source.sourceId = 'b'.repeat(24);
    f.paramsChanged.next();
    await f.page.selectCandidate(f.target);
    expect(f.page.candidates).toEqual([]);
    expect(f.ble.enroll).not.toHaveBeenCalled();
    expect(f.imports.confirmEnrollment).not.toHaveBeenCalled();
  });

  it('recovers only the selected source and finishes confirmed registrations without a new scan', async () => {
    const source = { sourceCollection: 'devices', sourceId: 'c'.repeat(24) };
    const f = recoveryFixture(source);
    f.imports.enrollmentSource.mockResolvedValue({ ...source, snapshot: { displayName: 'Lamp' } });
    f.page.ionViewWillEnter();
    await vi.waitFor(() => expect(f.page.busy).toBe(false));
    expect(f.ble.pendingEnrollmentLogicalDeviceIds).toHaveBeenCalledWith(source);
    expect(f.ble.accessRegistrationSources).not.toHaveBeenCalled();
    await f.page.startDiscovery();
    expect(f.ble.discoverProvisioningDevices).not.toHaveBeenCalled();
    f.ble.replayPendingCommit.mockResolvedValue(true);
    await f.page.resumeEnrollment('ble_pending');
    expect(f.ble.replayPendingCommit).toHaveBeenCalledWith('ble_pending', source);
    expect(f.imports.confirmEnrollment).toHaveBeenCalledExactlyOnceWith(
      { ...source, snapshot: { displayName: 'Lamp' } }, 'ble_pending');
    expect(f.page.phase).toBe('ready');
    expect(f.ble.resume).not.toHaveBeenCalled();
    f.active.next(false);
    f.active.next(true);
    expect(f.page.phase).toBe('ready');
    expect(f.page.registrationReady).toBe(true);
    expect(f.page.logicalDeviceId).toBe('ble_pending');
    expect(f.ble.replayPendingCommit).toHaveBeenCalledOnce();
  });

  it('limits an already linked disabled device to the matching confirmed receipt without allowing replacement', async () => {
    const source = { sourceCollection: 'devices', sourceId: 'd'.repeat(24) };
    const f = recoveryFixture(source);
    f.imports.enrollmentSource.mockResolvedValue({ ...source, logicalDeviceId: 'ble_pending',
      snapshot: { displayName: 'Lamp', disabled: true } });
    f.ble.pendingEnrollmentLogicalDeviceIds.mockResolvedValue(['ble_other', 'ble_pending']);
    f.page.ionViewWillEnter();
    await vi.waitFor(() => expect(f.page.pendingEnrollments).toEqual(['ble_pending']));
    await f.page.startDiscovery();
    await f.page.startDiscovery('ble_pending');
    expect(f.ble.discoverProvisioningDevices).not.toHaveBeenCalled();
    f.ble.replayPendingCommit.mockResolvedValue(false);
    await f.page.resumeEnrollment('ble_pending');
    expect(f.ble.resume).not.toHaveBeenCalled();
    expect(f.page.phase).toBe('failed');
    f.ble.replayPendingCommit.mockResolvedValue(true);
    await f.page.resumeEnrollment('ble_pending');
    expect(f.page.phase).toBe('ready');
    expect(f.ble.enroll).not.toHaveBeenCalled();
  });

  it('lists pending checkpoints without scanning/connecting; an explicit choice resumes the original identity', async () => {
    const f = recoveryFixture();
    f.page.ionViewWillEnter();
    await vi.waitFor(() => expect(f.page.pendingEnrollments).toEqual(['ble_pending']));
    expect(f.ble.resume).not.toHaveBeenCalled(); expect(f.ble.discoverProvisioningDevices).not.toHaveBeenCalled();
    f.ble.resume.mockResolvedValue({ logicalDeviceId: 'ble_pending', session: f.session });
    await f.page.resumeEnrollment('ble_unlisted');
    expect(f.ble.resume).not.toHaveBeenCalled();
    await f.page.resumeEnrollment('ble_pending');
    expect(f.ble.resume).toHaveBeenCalledExactlyOnceWith('ble_pending', expect.any(AbortSignal));
    expect(f.ble.enroll).not.toHaveBeenCalled();
    expect(f.page.phase).toBe('ready'); expect(f.page.logicalDeviceId).toBe('ble_pending');
    expect(f.page.endpointCount).toBe(1); expect(f.page.pendingEnrollments).toEqual([]);
  });

  it.each(['leave', 'account'])('%s cancels recovery; late success closes without populating the page', async reason => {
    const f = recoveryFixture(); let complete!: (result: any) => void;
    f.page.pendingEnrollments = ['ble_pending'];
    f.ble.resume.mockImplementation(() => new Promise(resolve => { complete = resolve; }));
    const attempt = f.page.resumeEnrollment('ble_pending');
    const signal = f.ble.resume.mock.calls[0][1] as AbortSignal;
    await f.page.resumeEnrollment('ble_pending'); // no overlapping recovery
    expect(f.ble.resume).toHaveBeenCalledOnce();
    if (reason === 'leave') f.page.ionViewWillLeave();
    else { f.data.sessionEpoch++; f.changes.next(); }
    expect(signal.aborted).toBe(true);
    complete({ logicalDeviceId: 'ble_pending', session: f.session }); await attempt;
    expect(f.session.close).toHaveBeenCalledOnce(); expect(f.page.logicalDeviceId).toBe('');
    expect(f.page.phase).toBe('idle'); expect(f.page.pendingEnrollments).toEqual([]);
  });

  it('late failure/list result cannot overwrite a successor page or account', async () => {
    const f = recoveryFixture(); let reject!: (reason: Error) => void, list!: (ids: string[]) => void;
    f.ble.pendingEnrollmentLogicalDeviceIds.mockImplementation(() => new Promise(resolve => { list = resolve; }));
    f.page.ionViewWillEnter(); f.page.pendingEnrollments = ['ble_pending'];
    f.ble.resume.mockImplementation(() => new Promise((_, fail) => { reject = fail; }));
    const attempt = f.page.resumeEnrollment('ble_pending');
    f.data.sessionEpoch++; f.changes.next();
    reject(Error('old failure')); list(['ble_old']); await attempt;
    expect(f.page.phase).toBe('idle'); expect(f.page.error).toBe(''); expect(f.page.pendingEnrollments).toEqual([]);
  });

  it('retired recovery is visible and remains pending rather than automatically enrolling another device', async () => {
    const f = recoveryFixture(); f.page.pendingEnrollments = ['ble_pending'];
    f.ble.resume.mockRejectedValue(new GatewayHttpError({ httpStatus: 410,
      code: 'DEVICE_V2_BLE_ENROLLMENT_DEVICE_RETIRED', message: 'retired' }));
    await f.page.resumeEnrollment('ble_pending');
    expect(f.page.phase).toBe('failed'); expect(f.page.error).toBe('DEVICE_GUIDE.BLE_DEVICE_RETIRED');
    expect(f.ble.resume).toHaveBeenCalledOnce(); expect(f.ble.enroll).not.toHaveBeenCalled();
    expect(f.page.pendingEnrollments).toEqual(['ble_pending']);
  });

  it('a storage listing failure is visible rather than silently treated as no pending transaction', async () => {
    const f = recoveryFixture(); f.ble.pendingEnrollmentLogicalDeviceIds.mockRejectedValue(Error('storage'));
    f.page.ionViewWillEnter();
    await vi.waitFor(() => expect(f.page.error).toBe('DEVICE_GUIDE.BLE_RECOVERY_LOAD_FAILED'));
    expect(f.ble.resume).not.toHaveBeenCalled(); expect(f.ble.enroll).not.toHaveBeenCalled();
  });

  it('late ordinary enrollment failure does not corrupt the successor account page', async () => {
    const f = recoveryFixture(); let reject!: (error: Error) => void;
    f.ble.enroll.mockImplementation(() => new Promise((_, fail) => { reject = fail; }));
    f.page.phase = 'selecting';
    const attempt = f.page.selectCandidate({} as any);
    f.data.sessionEpoch++; f.changes.next(); reject(Error('old enrollment')); await attempt;
    expect(f.page.phase).toBe('idle'); expect(f.page.error).toBe('');
  });

  it.each([
    ['BLE_DIRECT_WIFI_RECORD_EXISTS', '本机已有这台设备的 Wi-Fi 配网记录。请返回原设备，或继续之前的 Wi-Fi 配网。'],
    ['BLE_DIRECT_WIFI_RECORD_UNAVAILABLE', '暂时无法核对本机 Wi-Fi 配网记录。请确认当前账号和服务区域后重试。'],
  ])('explains local Wi-Fi history without claiming server ownership for %s', async (code, copy) => {
    const f = recoveryFixture();
    f.ble.enroll.mockRejectedValue(Error(code));
    f.page.phase = 'selecting';
    await f.page.selectCandidate({} as any);
    expect(f.page.phase).toBe('failed');
    expect(f.page.error).toBe(copy);
    expect(f.page.cloudIdentityConflict).toBe(false);
    expect(f.page.logicalDeviceId).toBe('');
    expect(f.ble.resume).not.toHaveBeenCalled();
    expect(f.nav.navigateRoot).not.toHaveBeenCalled();
  });

  it('directs an existing Wi-Fi allocation back to the original phone without offering a reset', async () => {
    const f = recoveryFixture();
    f.ble.enroll.mockRejectedValue(new GatewayHttpError({
      httpStatus: 409, code: 'WIFIPROV_EXISTING_ALLOCATION', message: 'private details',
    }));
    f.page.phase = 'selecting';
    await f.page.selectCandidate({} as any);
    expect(f.page.phase).toBe('failed');
    expect(f.page.error).toContain('原手机');
    expect(f.page.error).toContain('Wi-Fi 配网记录');
    expect(f.page.error).not.toMatch(/重置|private details|WIFIPROV_/);
    expect(f.page.cloudIdentityConflict).toBe(false);
    expect(f.ble.enroll).toHaveBeenCalledOnce();
    expect(f.ble.resume).not.toHaveBeenCalled();
    expect(f.nav.navigateRoot).not.toHaveBeenCalled();
  });

  it('account replacement during finish cannot navigate to the previous account device', async () => {
    const f = recoveryFixture();
    f.page.ionViewWillEnter(); f.page.phase = 'ready'; f.page.logicalDeviceId = 'ble_previous';
    f.users.getAllInfo.mockImplementation(async () => { f.data.sessionEpoch++; f.changes.next(); return true; });
    await f.page.finish();
    expect(f.nav.navigateRoot).toHaveBeenCalledExactlyOnceWith('/home/device');
  });
  it('ignores the previous page’s refresh even when another confirmed card is already refreshing', async () => {
    const f = recoveryFixture();
    let old!: (ok: boolean) => void, next!: (ok: boolean) => void;
    f.users.getAllInfo.mockImplementationOnce(() => new Promise<boolean>(resolve => { old = resolve; }))
      .mockImplementationOnce(() => new Promise<boolean>(resolve => { next = resolve; }));
    f.page.ionViewWillEnter(); f.page.phase = 'ready'; f.page.logicalDeviceId = 'ble_old';
    const first = f.page.finish();
    f.page.ionViewWillLeave();
    f.page.ionViewWillEnter(); f.page.phase = 'ready'; f.page.logicalDeviceId = 'ble_new';
    const second = f.page.finish();
    old(false); await first;
    expect(f.page.finishing).toBe(true);
    expect(f.page.error).toBe('');
    expect(f.page.logicalDeviceId).toBe('ble_new');
    next(false); await second;
    expect(f.page.finishing).toBe(false);
    expect(f.page.error).toBe('DEVICE_GUIDE.BLE_REGISTRATION_REFRESH_FAILED');
    expect(f.nav.navigateRoot).not.toHaveBeenCalled();
  });
  it.each([
    [410, 'DEVICE_V2_BLE_ENROLLMENT_DEVICE_RETIRED', 'BLE_DEVICE_RETIRED'],
    [403, 'DEVICE_V2_BLE_ENROLLMENT_OWNER_INACTIVE', 'BLE_OWNER_INACTIVE'],
    [409, 'DEVICE_V2_BLE_RESET_REQUIRED', 'BLE_RESET_REQUIRED'],
    [503, 'DEVICE_V2_BLE_ENROLLMENT_UNAVAILABLE', 'BLE_ENROLL_FAILED'],
  ] as const)('shows the precise enrollment failure for HTTP %s without claiming completion', async (status, code, message) => {
    const error = new GatewayHttpError({ httpStatus: status, code, message: 'Enrollment unavailable' });
    const ble = { enroll: vi.fn().mockRejectedValue(error) };
    const nav = { navigateRoot: vi.fn() };
    const page = new BleDeviceGuidePage(
      ble as any,
      { auth: { accessToken: 'token' }, sessionEpoch: 1, authDataChanged: new Subject<void>() } as any,
      {} as any, nav as any, { instant: (key: string) => key } as any,
      { markForCheck: () => undefined } as any,
      { active: new BehaviorSubject(true) } as any,
      { snapshot: { queryParamMap: { get: () => null } } } as any, {} as any,
    );
    page.phase = 'selecting';
    await page.selectCandidate({} as any);
    expect(page.phase).toBe('failed');
    expect(page.error).toBe(`DEVICE_GUIDE.${message}`);
    expect(page.logicalDeviceId).toBe('');
    expect(nav.navigateRoot).not.toHaveBeenCalled();
    expect(ble.enroll).toHaveBeenCalledOnce();
  });
  describe('ordinary BLE completion with the production account and inventory services', () => {
    const id = 'ble_AgICAgICAgICAgICAgICAg';
    const owner = { id: 'fixture-owner', nickname: 'Owner' };
    const device = { logicalDeviceId: id, name: 'Lamp', deviceType: 'ble', cloudEnabled: false, state: 'active' };
    afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });
    async function enrolled() {
      vi.stubGlobal('localStorage', { getItem: () => null, setItem: vi.fn(), removeItem: vi.fn() });
      const data = new DataService();
      Object.assign(data, { _auth: { accessToken: 'fixture', uuid: owner.id } });
      const failed = () => throwError(() => Error('offline'));
      const responses = { state: 'ok' };
      const http = { get(url: string) {
        const { state } = responses;
        if (url === API.AUTH.ME) return state === 'account' ? failed() : of({ data: owner });
        if (url === API.DEVICE_V2.LIST) {
          if (state === 'directory') return failed();
          const devices = state === 'missing' || state === 'shared' ? [] : [{ ...device,
            cloudEnabled: state === 'cloud', state: state === 'disabled' ? 'deleted' : 'active' }];
          return of(new HttpResponse({ body: { status: 200, data: { devices } } }));
        }
        if (url === API.DEVICE_V2.RECEIVED_SHARES) return of(new HttpResponse({ body: {
          status: 200, data: { devices: state === 'shared' ? [{
            ...device, tenantId: 'lab', cloudReachable: null, cloudLastSeenAt: null,
            manifestRevision: null, manifestFingerprint: null, manifestUpdatedAt: null,
            share: { state: 'active', shareId: 'fixture', role: 'viewer', version: 1,
              createdAt: 1, updatedAt: 1, commandEndpointKeys: null },
          }] : [] },
        } }));
        if (url === API.ACCOUNT.REGIONS) return failed(); // Optional, independent of the owned card.
        throw Error('Unexpected request');
      } };
      const users = new UserService(http as any, data, { hideLoading: async () => {} } as any);
      const reads = vi.spyOn(users, 'getAllInfo');
      const { ble, nav, session } = recoveryFixture();
      ble.discoverProvisioningDevices.mockResolvedValue([{}]);
      ble.enroll.mockResolvedValue({ logicalDeviceId: id, session });
      const active = new BehaviorSubject(true);
      const page = new BleDeviceGuidePage(ble as any, data, users, nav as any,
        { instant: (key: string) => key } as any, { markForCheck: () => {} } as any,
        { active } as any, { snapshot: { queryParamMap: { get: () => null } } } as any, {} as any);
      page.ionViewWillEnter();
      await page.startDiscovery();
      expect(page.phase).toBe('ready');
      return { page, data, responses, reads, ble, nav, session, active };
    }
    it('refreshes inventory and enters the enrolled device instead of dropping the session on home', async () => {
      const f = await enrolled();
      await f.page.finish();
      expect(f.reads).toHaveBeenCalledOnce();
      expect(f.session.close).toHaveBeenCalledOnce();
      expect(f.nav.navigateRoot).toHaveBeenCalledExactlyOnceWith(`/device/${id}`);
    });
    it.each(['account', 'directory', 'missing', 'shared', 'disabled', 'cloud'])(
      'keeps the confirmed session across %s failure and retries only the list', async state => {
        const f = await enrolled();
        f.data.loadGatewayData(owner as any, [device as any]); // An older matching card is insufficient.
        f.responses.state = state;
        await f.page.finish();
        expect(f.page.phase).toBe('ready');
        expect(f.page.logicalDeviceId).toBe(id);
        expect(f.page.error).toBe('DEVICE_GUIDE.BLE_REGISTRATION_REFRESH_FAILED');
        expect(f.session.close).not.toHaveBeenCalled();
        expect(f.nav.navigateRoot).not.toHaveBeenCalled();
        f.responses.state = 'ok';
        await f.page.finish();
        expect(f.page.error).toBe('');
        expect(f.reads).toHaveBeenCalledTimes(2);
        expect(f.ble.enroll).toHaveBeenCalledOnce();
        expect(f.ble.discoverProvisioningDevices).toHaveBeenCalledOnce();
        expect(f.session.close).toHaveBeenCalledOnce();
        expect(f.nav.navigateRoot).toHaveBeenCalledExactlyOnceWith(`/device/${id}`);
      });
    it.each(['removed', 'background'])('rechecks the target after closing the session (%s)', async reason => {
      const f = await enrolled();
      f.session.close.mockImplementationOnce(async () => {
        if (reason === 'removed') f.data.loadGatewayData(owner as any, []);
        else f.active.next(false);
      });
      await f.page.finish();
      expect(f.session.close).toHaveBeenCalledOnce();
      expect(f.nav.navigateRoot).not.toHaveBeenCalled();
      expect(f.page.error).toBe(reason === 'removed' ? 'DEVICE_GUIDE.BLE_REGISTRATION_REFRESH_FAILED' : '');
    });
  });

  it('requires an explicit choice when several provisioning devices are nearby', async () => {
    const candidates = [
      { device: { deviceId: 'AA:BB:CC:00:00:01', name: 'Blinker' }, rssi: -70 },
      { device: { deviceId: 'AA:BB:CC:00:00:02', name: 'Blinker' }, rssi: -40 },
    ];
    const ble = {
      discoverProvisioningDevices: vi.fn().mockResolvedValue(candidates),
      enroll: vi.fn(),
    };
    const page = new BleDeviceGuidePage(
      ble as any,
      {
        auth: { accessToken: 'token' },
        sessionEpoch: 1,
        authDataChanged: new Subject<void>(),
      } as any,
      {} as any,
      {} as any,
      { instant: (key: string) => key } as any,
      { markForCheck: () => undefined } as any,
      { active: new BehaviorSubject(true) } as any,
      { snapshot: { queryParamMap: { get: () => null } } } as any, {} as any,
    );

    await page.startDiscovery();

    expect(page.phase).toBe('selecting');
    expect(page.candidates.map(target => target.device.deviceId)).toEqual([
      'AA:BB:CC:00:00:02',
      'AA:BB:CC:00:00:01',
    ]);
    expect(page.candidateId(page.candidates[0])).toBe('00:00:02');
    expect(ble.enroll).not.toHaveBeenCalled();
  });

  it('closes an enrolled session and leaves the device context on account change', async () => {
    const authDataChanged = new Subject<void>();
    const data = {
      auth: { accessToken: 'account-a-token' },
      sessionEpoch: 1,
      authDataChanged,
    };
    const nav = { navigateRoot: vi.fn().mockResolvedValue(true) };
    const close = vi.fn().mockResolvedValue(undefined);
    const page = new BleDeviceGuidePage(
      {} as any,
      data as any,
      {} as any,
      nav as any,
      { instant: (key: string) => key } as any,
      { markForCheck: () => undefined } as any,
      { active: new BehaviorSubject(true) } as any,
      { snapshot: { queryParamMap: { get: () => null } } } as any, {} as any,
    );
    page.logicalDeviceId = 'ble_account_a';
    page.phase = 'ready';
    (page as any).session = { close };

    data.auth = { accessToken: 'account-b-token' };
    data.sessionEpoch += 1;
    authDataChanged.next();

    await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
    expect(page.logicalDeviceId).toBe('');
    expect(page.phase).toBe('idle');
    expect(nav.navigateRoot).toHaveBeenCalledWith('/home/device');
  });
});
