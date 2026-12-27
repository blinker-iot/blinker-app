import { provideHttpClient } from '@angular/common/http';
import {
  HttpTestingController,
  provideHttpClientTesting,
} from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { API } from 'src/app/configs/api.config';
import { INVENTORY_RECOVERY } from '../injectable/server.interceptor';
import { sha256 } from '../functions/func';
import { DataService } from './data.service';
import { NoticeService } from './notice.service';
import { UserService } from './user.service';
import { loadDeviceCatalog } from '../device-v2/device-catalog-cache';

describe('UserService API contracts', () => {
  let service: UserService;
  let dataService: DataService;
  let httpTesting: HttpTestingController;

  beforeEach(() => {
    localStorage.clear();
    TestBed.configureTestingModule({
      providers: [
        UserService,
        DataService,
        {
          provide: NoticeService,
          useValue: { hideLoading: vi.fn().mockResolvedValue(undefined) },
        },
        provideHttpClient(),
        provideHttpClientTesting(),
      ],
    });
    service = TestBed.inject(UserService);
    dataService = TestBed.inject(DataService);
    httpTesting = TestBed.inject(HttpTestingController);
    dataService.auth = {
      accessToken: 'access-token',
      refreshToken: 'refresh-token',
      tokenType: 'bearer',
      uuid: 'legacy-uuid',
      token: 'legacy-token',
    };
  });

  afterEach(() => {
    vi.useRealTimers();
    httpTesting.verify();
    vi.restoreAllMocks();
  });

  function inventoryRequests() {
    return { user: httpTesting.expectOne(API.AUTH.ME), owned: httpTesting.expectOne(API.DEVICE_V2.LIST),
      shared: httpTesting.expectOne(API.DEVICE_V2.RECEIVED_SHARES),
      regions: httpTesting.expectOne(API.ACCOUNT.REGIONS) };
  }
  function flushInventory(requests: ReturnType<typeof inventoryRequests>, present: boolean) {
    requests.user.flush({ data: { id: 'legacy-uuid', nickname: 'User' } });
    requests.owned.flush({ data: { devices: present ? [{ logicalDeviceId: 'ble_one', name: 'Sensor',
      deviceType: 'ble', cloudEnabled: true, state: 'active' }] : [] } });
    requests.shared.flush({ status: 200, data: { devices: [] } });
    requests.regions.flush({ data: { revision: 0, order: [], rooms: {} } });
  }

  const owner = { logicalDeviceId: 'owned', name: 'Sensor', deviceType: 'ble', cloudEnabled: true, state: 'active' };
  const guest = { ...owner, logicalDeviceId: 'guest', tenantId: 'lab', cloudReachable: null,
    cloudLastSeenAt: null, manifestRevision: null, manifestFingerprint: null, manifestUpdatedAt: null,
    share: { shareId: 'grant', role: 'operator', version: 1, createdAt: 1, updatedAt: 1,
      state: 'active', commandEndpointKeys: null, canEditConsole: true } };

  function respondToProfile(requests: ReturnType<typeof inventoryRequests>) {
    requests.user.flush({ data: { id: 'legacy-uuid', nickname: 'User' } });
    requests.regions.flush({ data: { revision: 0, order: [], rooms: {} } });
  }

  it.each(['partial', 'truncated', 'unavailable'])('retains only verified owned cards for %s shared inventory', async kind => {
    dataService.loadGatewayData({ id: 'legacy-uuid' } as any, [], [guest] as any);
    const loading = service.getAllInfo(), requests = inventoryRequests();
    respondToProfile(requests);
    requests.owned.flush({ status: 200, data: { devices: [owner] } });
    if (kind === 'unavailable') requests.shared.flush({}, { status: 503, statusText: 'Unavailable' });
    else if (kind === 'partial') requests.shared.flush({ status: 200, data: { devices: [guest] } },
      { status: 206, statusText: 'Partial Content' });
    else requests.shared.flush({ status: 200, data: { devices: [guest], nextCursor: 'another' } });
    await expect(loading).resolves.toBe(true);
    expect(dataService.device.list).toEqual(['owned']);
    expect(dataService.share.received).toEqual([]);
    expect(dataService.ownedDeviceCount).toBe(1);
    expect(dataService.configLoadError.value).toBeTruthy();
    expect(service.inventoryGap?.retryable).toBe(kind === 'unavailable');
    expect(loadDeviceCatalog({ authority: API.BASE_URL, accountId: 'legacy-uuid' })?.map(row =>
      row.device.logicalDeviceId)).toEqual(['owned']);
  });


  async function failOwned(mode: 'startup' | 'interactive' = 'startup') {
    const loading = service.getAllInfo(mode), requests = inventoryRequests();
    respondToProfile(requests);
    requests.owned.flush({}, { status: 503, statusText: 'Unavailable' });
    requests.shared.flush({ status: 200, data: { devices: [] } });
    await loading;
    return dataService.deviceLoadError.value;
  }

  it.each(['wifi', 'ble'])('keeps the other registration when deleting %s races an old list and the next read fails', async removed => {
    const scope = { authority: API.BASE_URL, accountId: 'legacy-uuid' };
    const pair = ['wifi', 'ble'].map(id => ({ ...owner, logicalDeviceId: id, deviceType: id, cloudEnabled: id === 'wifi' }));
    const kept = removed === 'wifi' ? 'ble' : 'wifi';
    dataService.loadGatewayData({ id: scope.accountId } as any, pair as any);
    const peer = dataService.getDevice(kept)!;
    const old = service.getAllInfo(), pending = inventoryRequests();
    pending.owned.flush({ status: 200, data: { devices: pair } });
    service.forgetOwnedDevice(removed);
    expect(dataService.device.list).toEqual([kept]);
    expect(dataService.ownedDeviceCount).toBe(1);
    expect(loadDeviceCatalog(scope)?.map(row => row.device.logicalDeviceId)).toEqual([kept]);
    respondToProfile(pending);
    pending.shared.flush({ status: 200, data: { devices: [] } });
    await expect(old).resolves.toBe(false);
    expect(await failOwned('interactive')).toBeTruthy();
    expect(dataService.getDevice(kept)).toBe(peer);
    expect(dataService.getDevice(removed)).toBeUndefined();
    expect(loadDeviceCatalog(scope)?.map(row => row.device.logicalDeviceId)).toEqual([kept]);

    // A fresh, authoritative directory can legitimately reuse the ID.
    const fresh = service.getAllInfo(), requests = inventoryRequests();
    respondToProfile(requests);
    requests.owned.flush({ status: 200, data: { devices: pair } });
    requests.shared.flush({ status: 200, data: { devices: [] } });
    await expect(fresh).resolves.toBe(true);
    expect(dataService.getDevice(removed)).toBeDefined();
    expect(dataService.getDevice(kept)?.config).toBe(peer.config);
  });

  it('recovers a cold start once and quietly after all four inventory GETs time out', async () => {
    vi.useFakeTimers();
    const boot = service.getAllInfo('startup'), pending = inventoryRequests();
    await vi.advanceTimersByTimeAsync(8_000);
    await expect(boot).resolves.toBe(false);
    expect(Object.values(pending).every(request => request.cancelled)).toBe(true);
    expect(dataService.device.list).toEqual([]);
    const cause = dataService.userLoadError.value;
    expect(cause).toMatchObject({ name: 'TimeoutError' });
    expect(service.inventoryGap).toMatchObject({ source: 'startup', retryable: true, cause });
    const retry = service.recoverInventoryGap(cause, () => true);
    const requests = inventoryRequests();
    await expect(service.recoverInventoryGap(cause, () => true)).resolves.toBe(false);
    // A ten-second response missed both identical eight-second deadlines on a cold WebView.
    await vi.advanceTimersByTimeAsync(10_100);
    expect(Object.values(requests).every(request => !request.cancelled)).toBe(true);
    flushInventory(requests, true);
    await expect(retry).resolves.toBe(true);
    expect(dataService.device.list).toEqual(['ble_one']);
    expect(dataService.userLoadError.value).toBeNull();
    expect(service.inventoryGap).toBeUndefined();
    expect(TestBed.inject(NoticeService).hideLoading).toHaveBeenCalledOnce();
  });

  it('ends the cold recovery at fifteen seconds and leaves the next attempt to the user', async () => {
    vi.useFakeTimers();
    const cause = await failOwned();
    const retry = service.recoverInventoryGap(cause, () => true);
    const requests = inventoryRequests();
    await vi.advanceTimersByTimeAsync(14_999);
    expect(requests.owned.cancelled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(retry).resolves.toBe(false);
    expect(Object.values(requests).every(request => request.cancelled)).toBe(true);
    expect(service.inventoryGap?.retryable).not.toBe(true);
    const manual = service.getAllInfo();
    const manualRequests = inventoryRequests();
    await vi.advanceTimersByTimeAsync(8_000);
    await expect(manual).resolves.toBe(false);
    expect(manualRequests.owned.cancelled).toBe(true);
  });

  it('offers one startup recovery for an owned outage even if the retry also fails', async () => {
    dataService.loadGatewayData({ id: 'legacy-uuid' } as any, [owner] as any, []);
    const cause = await failOwned();
    expect(dataService.device.list).toEqual(['owned']);
    expect(service.inventoryGap).toMatchObject({ source: 'startup', retryable: true, cause });
    const retry = service.recoverInventoryGap(cause, () => true);
    const requests = inventoryRequests();
    for (const request of Object.values(requests)) request.flush({}, { status: 503, statusText: 'Unavailable' });
    await expect(retry).resolves.toBe(false);
    expect(dataService.device.list).toEqual(['owned']);
    expect(service.inventoryGap?.retryable).not.toBe(true);
    await expect(service.recoverInventoryGap(dataService.userLoadError.value, () => true)).resolves.toBe(false);
  });

  it.each([401, 403, 404, 503])('blocks startup recovery when another GET returns %s or Retry-After', async status => {
    const boot = service.getAllInfo('startup'), requests = inventoryRequests();
    respondToProfile(requests);
    requests.owned.flush({}, { status: 502, statusText: 'Bad Gateway' });
    requests.shared.flush({}, { status, statusText: 'Rejected', headers: status === 503 ? { 'Retry-After': '90' } : {} });
    await boot;
    expect(service.inventoryGap?.retryable).not.toBe(true);
    await expect(service.recoverInventoryGap(dataService.deviceLoadError.value, () => true)).resolves.toBe(false);
  });

  it('does not infer a startup outage from a manual failure or a verified empty directory', async () => {
    const manual = await failOwned('interactive');
    await expect(service.recoverInventoryGap(manual, () => true)).resolves.toBe(false);
    const boot = service.getAllInfo('startup');
    flushInventory(inventoryRequests(), false);
    await expect(boot).resolves.toBe(true);
    expect(service.inventoryGap).toBeUndefined();
  });

  it.each(['leave', 'logout', 'newer read'])('discards a delayed startup recovery after %s', async action => {
    const cause = await failOwned();
    let current = true;
    const retry = service.recoverInventoryGap(cause, () => current), stale = inventoryRequests();
    if (action === 'leave') current = false;
    else if (action === 'logout') dataService.auth = null;
    else {
      const manual = service.getAllInfo();
      flushInventory(inventoryRequests(), false);
      await manual;
    }
    expect(stale.owned.request.context.get(INVENTORY_RECOVERY)?.beginRetry()).toBe(false);
    flushInventory(stale, true);
    await expect(retry).resolves.toBe(false);
    expect(dataService.device.list).toEqual([]);
  });

  async function failShares(status = 503) {
    const boot = service.getAllInfo('startup');
    const requests = inventoryRequests();
    respondToProfile(requests);
    requests.owned.flush({ status: 200, data: { devices: [owner] } });
    requests.shared.flush({}, { status, statusText: 'Unavailable' });
    await boot;
    return dataService.configLoadError.value;
  }

  it('recovers a missing shared card only with a new complete directory and no interactive spinner', async () => {
    const cause = await failShares();
    expect(service.inventoryGap).toMatchObject({ source: 'received', retryable: true });
    expect(dataService.device.list).toEqual(['owned']);
    const refresh = service.recoverInventoryGap(cause, () => true);
    const requests = inventoryRequests();
    await expect(service.recoverInventoryGap(cause, () => true)).resolves.toBe(false);
    respondToProfile(requests);
    requests.shared.flush({ status: 200, data: { devices: [guest] } });
    expect(dataService.device.list).toEqual(['owned']);
    requests.owned.flush({ status: 200, data: { devices: [owner] } });
    await expect(refresh).resolves.toBe(true);
    expect(dataService.device.list).toEqual(['owned', 'guest']);
    expect(dataService.configLoadError.value).toBeNull();
    expect(service.inventoryGap).toBeUndefined();
    expect(TestBed.inject(NoticeService).hideLoading).toHaveBeenCalledOnce();
  });

  it('automatically tries only once even if a different optional directory times out next', async () => {
    const cause = await failShares(502);
    const retry = service.recoverInventoryGap(cause, () => true);
    const requests = inventoryRequests();
    requests.user.flush({ data: { id: 'legacy-uuid', nickname: 'User' } });
    requests.owned.flush({ data: { devices: [owner] } });
    requests.shared.flush({ status: 200, data: { devices: [] } });
    requests.regions.flush({}, { status: 504, statusText: 'Timeout' });
    await retry;
    expect(service.inventoryGap).toMatchObject({ source: 'regions', retryable: false });
    await expect(service.recoverInventoryGap(dataService.configLoadError.value, () => true)).resolves.toBe(false);
    expect(dataService.device.list).toEqual(['owned']);
  });

  it.each([401, 403, 404, 429])('does not schedule a quiet retry for HTTP %s', async status => {
    const cause = await failShares(status);
    expect(service.inventoryGap?.retryable).toBe(false);
    await expect(service.recoverInventoryGap(cause, () => true)).resolves.toBe(false);
  });

  it('honors a server retry delay and both errors when both lists fail', async () => {
    const task = service.getAllInfo(), req = inventoryRequests();
    req.user.flush({ data: { id: 'legacy-uuid', nickname: 'User' } });
    req.owned.flush({ data: { devices: [owner] } });
    req.shared.flush({}, { status: 503, statusText: 'Busy', headers: { 'Retry-After': '95' } });
    req.regions.flush({}, { status: 503, statusText: 'Busy' });
    await task;
    expect(service.inventoryGap).toMatchObject({ source: 'both', retryable: false });
  });

  it('does not revive a partial read after a newer request, another visit or account reset', async () => {
    const stale = await failShares();
    await expect(service.recoverInventoryGap(stale, () => false)).resolves.toBe(false);
    const fresh = service.getAllInfo();
    const requests = inventoryRequests();
    await expect(service.recoverInventoryGap(stale, () => true)).resolves.toBe(false);
    flushInventory(requests, true);
    await fresh;
    const other = await failShares();
    await expect(service.recoverInventoryGap(stale, () => true)).resolves.toBe(false);
    dataService.auth = null;
    await expect(service.recoverInventoryGap(other, () => true)).resolves.toBe(false);
  });

  it('updates a stale home after another phone adds a card, without hiding another loading indicator', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    const boot = service.getAllInfo('startup');
    const bootRead = inventoryRequests();
    await expect(service.refreshInventoryOnReturn(() => true)).resolves.toBe(false);
    flushInventory(bootRead, false);
    await boot;
    expect(dataService.device.list).toEqual([]);
    await expect(service.refreshInventoryOnReturn(() => true)).resolves.toBe(false);
    now.mockReturnValue(1_030_000);
    const returning = service.refreshInventoryOnReturn(() => true);
    const read = inventoryRequests();
    await expect(service.refreshInventoryOnReturn(() => true)).resolves.toBe(false);
    flushInventory(read, true);
    await expect(returning).resolves.toBe(true);
    expect(dataService.device.list).toEqual(['ble_one']);
    expect(TestBed.inject(NoticeService).hideLoading).toHaveBeenCalledOnce();
  });

  it('does not apply a delayed automatic read after the user leaves or starts editing', async () => {
    let current = true;
    const leaving = service.refreshInventoryOnReturn(() => current);
    const read = inventoryRequests();
    current = false;
    expect(read.owned.request.context.get(INVENTORY_RECOVERY)?.beginRetry()).toBe(false);
    flushInventory(read, true);
    await expect(leaving).resolves.toBe(false);
    expect(dataService.device.list).toEqual([]);
    dataService.auth = null;
    await expect(service.refreshInventoryOnReturn(() => true)).resolves.toBe(false);
    expect(TestBed.inject(NoticeService).hideLoading).not.toHaveBeenCalled();
  });

  it('replaces an obsolete visit immediately and ignores its late response', async () => {
    let firstVisit = true;
    const first = service.refreshInventoryOnReturn(() => firstVisit);
    const old = inventoryRequests();
    firstVisit = false;
    const second = service.refreshInventoryOnReturn(() => true);
    flushInventory(inventoryRequests(), true);
    await expect(second).resolves.toBe(true);
    flushInventory(old, false);
    await expect(first).resolves.toBe(false);
    expect(dataService.device.list).toEqual(['ble_one']);
  });

  it('does not publish a home snapshot after logout or on a mismatched identity', async () => {
    const first = service.refreshInventoryOnReturn(() => true);
    const mismatched = inventoryRequests();
    mismatched.user.flush({ data: { id: 'different-account' } });
    mismatched.owned.flush({ data: { devices: [owner] } });
    mismatched.shared.flush({ status: 200, data: { devices: [] } });
    mismatched.regions.flush({ data: { revision: 0, order: [], rooms: {} } });
    await expect(first).resolves.toBe(false);
    expect(dataService.auth?.uuid).toBe('legacy-uuid');
    const second = service.refreshInventoryOnReturn(() => true);
    const delayed = inventoryRequests();
    dataService.auth = null;
    flushInventory(delayed, true);
    await expect(second).resolves.toBe(false);
    expect(dataService.device.list).toEqual([]);
  });

  it('allows a later manual refresh to win even when the previous automatic read settles last', async () => {
    const auto = service.refreshInventoryOnReturn(() => true);
    const stale = inventoryRequests();
    const manual = service.getAllInfo();
    flushInventory(inventoryRequests(), false);
    await manual;
    flushInventory(stale, true);
    await expect(auto).resolves.toBe(false);
    expect(dataService.device.list).toEqual([]);
  });

  it('keeps a previous owned card and quota on incomplete owner lookup', async () => {
    dataService.loadGatewayData({ id: 'legacy-uuid' } as any, [owner] as any);
    const loading = service.getAllInfo(), requests = inventoryRequests();
    respondToProfile(requests);
    requests.shared.flush({ status: 200, data: { devices: [] } });
    requests.owned.flush({ status: 200, data: { devices: [], pagination: { totalCount: 1 } } });
    await loading;
    expect(dataService.deviceLoadError.value).toBeTruthy();
    expect(dataService.device.list).toEqual(['owned']);
    expect(dataService.ownedDeviceCount).toBe(1);
  });

  it('applies verified share removals even during an owner outage without replacing the live owner', async () => {
    dataService.loadGatewayData({ id: 'legacy-uuid' } as any, [owner] as any, [guest] as any);
    const existing = dataService.getDevice('owned');
    const loading = service.getAllInfo(), requests = inventoryRequests();
    respondToProfile(requests);
    requests.owned.flush({}, { status: 503, statusText: 'Unavailable' });
    requests.shared.flush({ status: 200, data: { devices: [{ ...guest, logicalDeviceId: 'other' }] } });
    await loading;
    expect(dataService.device.list).toEqual(['owned']);
    expect(dataService.getDevice('owned')).toBe(existing);
    expect(dataService.ownedDeviceCount).toBe(1);
    expect(loadDeviceCatalog({ authority: API.BASE_URL, accountId: 'legacy-uuid' })?.map(row =>
      row.device.logicalDeviceId)).toEqual(['owned']);
  });

  it('does not reintroduce a removed grant while the owner lookup is still pending', async () => {
    dataService.loadGatewayData({ id: 'legacy-uuid' } as any, [], [guest] as any);
    const loading = service.getAllInfo(), requests = inventoryRequests();
    respondToProfile(requests);
    requests.shared.flush({ status: 200, data: { devices: [guest] } });
    dataService.removeReceivedShareCard('guest', 'grant');
    requests.owned.flush({ status: 200, data: { devices: [owner] } });
    await loading;
    expect(dataService.device.list).toEqual(['owned']);
    expect(dataService.share.received).toEqual([]);
  });

  it.each(['logout', 'account-switch'])('does not refill a successor after a late inventory %s', async action => {
    const loading = service.getAllInfo(), requests = inventoryRequests();
    if (action === 'logout') await dataService.removeAuthData();
    else dataService.auth = { ...dataService.auth!, uuid: 'next-user', accessToken: 'next-token' };
    flushInventory(requests, true);
    await expect(loading).resolves.toBe(false);
    expect(dataService.device.list).toEqual([]);
    expect(loadDeviceCatalog({ authority: API.BASE_URL, accountId: 'next-user' })).toBeUndefined();
  });

  it('an older same-session list cannot resurrect a device after a newer complete removal', async () => {
    const old = service.getAllInfo(), oldRequests = inventoryRequests();
    const current = service.getAllInfo(), currentRequests = inventoryRequests();
    flushInventory(currentRequests, false);
    await expect(current).resolves.toBe(true);
    flushInventory(oldRequests, true);
    await expect(old).resolves.toBe(false);
    expect(dataService.device.list).toEqual([]);
    expect(loadDeviceCatalog({ authority: API.BASE_URL, accountId: 'legacy-uuid' })).toEqual([]);
  });

  it('cancels a stalled inventory refresh and keeps the current list until a verified empty replacement', async () => {
    vi.useFakeTimers();
    const initial = service.getAllInfo();
    flushInventory(inventoryRequests(), true);
    await initial;
    const loading = service.getAllInfo(), pending = inventoryRequests();
    pending.user.flush({ data: { id: 'legacy-uuid', nickname: 'User' } });
    await vi.advanceTimersByTimeAsync(8_000);
    await loading;
    expect(pending.owned.cancelled && pending.shared.cancelled && pending.regions.cancelled).toBe(true);
    expect(dataService.deviceLoadError.value).toMatchObject({ name: 'TimeoutError' });
    expect(dataService.device.list).toEqual(['ble_one']);
    const retry = service.getAllInfo();
    flushInventory(inventoryRequests(), false);
    await retry;
    expect(dataService.device.list).toEqual([]);
    expect(dataService.deviceLoadError.value).toBeNull();
  });

  it('keeps the device inventory usable when optional region metadata is unavailable', async () => {
    const loading = service.getAllInfo(), requests = inventoryRequests();
    requests.regions.flush({ message: 'Unavailable' }, { status: 503, statusText: 'Unavailable' });
    requests.user.flush({ data: { id: 'legacy-uuid', nickname: 'User' } });
    requests.owned.flush({ data: { devices: [] } });
    requests.shared.flush({ status: 200, data: { devices: [] } });
    await expect(loading).resolves.toBe(true);
    expect(dataService.configLoadError.value).toMatchObject({ status: 503 });
    expect(dataService.auth?.uuid).toBe('legacy-uuid');
  });

  it('retains the last owned quota count on refresh failure and does not count received shares', async () => {
    const first = service.getAllInfo(), firstRequests = inventoryRequests();
    flushInventory(firstRequests, true); await first;
    expect(dataService.ownedDeviceCount).toBe(1);
    const loading = service.getAllInfo(), requests = inventoryRequests();
    requests.user.flush({ data: { id: 'legacy-uuid', nickname: 'User' } });
    requests.owned.flush({ message: 'Unavailable' }, { status: 503, statusText: 'Unavailable' });
    requests.shared.flush({ status: 200, data: { devices: [] } });
    requests.regions.flush({ data: { revision: 0, order: [], rooms: {} } });
    await expect(loading).resolves.toBe(true);
    expect(dataService.deviceLoadError.value).toMatchObject({ status: 503 });
    expect(dataService.ownedDeviceCount).toBe(1);
  });

  it('loads the V2 device inventory without Legacy JSON subresource requests', async () => {
    const deviceId = 'device_1234567890abcdef';
    const loading = service.getAllInfo();

    httpTesting.expectOne(API.AUTH.ME).flush({
      status: 200,
      data: {
        id: 'user-1',
        nickname: 'Person',
        email: 'person@example.com',
        email_is_virtual: true,
        phone: null,
        avatar: null,
        subscription_plan: {
          name: 'pro',
          display_name: 'Pro',
          service_tier: 'shared',
          subscription_id: null,
          status: 'active',
          end_date: null,
        },
        permissions: [],
        rbac_permissions: [],
        entitlements: {},
      },
    });
    httpTesting.expectOne(API.DEVICE_V2.LIST).flush({
      status: 200,
      data: { devices: [
        {
          logicalDeviceId: deviceId,
          tenantId: 'tenant-1',
          name: 'Sensor',
          deviceType: 'diy',
          state: 'active',
          credentialVersion: 1,
          locator: 'AQIDBA',
          createdAt: 1,
          updatedAt: 2,
        },
      ] },
    });
    httpTesting.expectOne(API.DEVICE_V2.RECEIVED_SHARES).flush({
      status: 200,
      data: { devices: [{
        logicalDeviceId: 'device_shared',
        cloudEnabled: true,
        tenantId: 'tenant-shared',
        name: 'Shared lamp',
        deviceType: 'diy',
        cloudReachable: true,
        cloudLastSeenAt: 100,
        manifestRevision: 1,
        manifestFingerprint: 'ab'.repeat(32),
        manifestUpdatedAt: 90,
        share: {
          shareId: 'share-1',
          role: 'viewer',
          commandEndpointKeys: null,
          version: 1,
          state: 'active',
          createdAt: 1,
          updatedAt: 1,
          revokedAt: null,
        },
      }] },
    });

    httpTesting.expectOne(API.ACCOUNT.REGIONS).flush({ data: { revision: 0, order: [], rooms: {} } });
    await expect(loading).resolves.toBe(true);
    expect(dataService.user.id).toBe('user-1');
    expect(dataService.user.emailIsVirtual).toBe(true);
    expect(dataService.device.list).toEqual([deviceId, 'device_shared']);
    expect(dataService.ownedDeviceCount).toBe(1);
    expect(dataService.device.dict['device_shared'].config.isShared).toBe(true);
    expect(dataService.device.dict['device_shared'].data.cloudReachable).toBe(true);
    expect(dataService.device.dict['device_shared'].data.canCommand).toBe(false);
  });

  it('saves the existing user configuration through the legacy API', async () => {
    const config = { deviceList: ['device-2', 'device-1'] };
    const saving = service.saveUserConfig(config);
    const request = httpTesting.expectOne(
      (candidate) => candidate.url === API.USER.SAVE_CONFIG,
    );

    expect(request.request.method).toBe('POST');
    expect(request.request.body).toEqual({
      uuid: 'legacy-uuid',
      token: 'legacy-token',
      userConf: JSON.stringify(config),
    });
    request.flush({ message: 1000, detail: null });

    await expect(saving).resolves.toBe(true);
  });

  it('keeps password and profile changes on their legacy endpoints', async () => {
    const passwordChange = service.changePassword('old-pass', 'new-pass');
    const passwordRequest = httpTesting.expectOne(
      (candidate) => candidate.url === API.USER.CHANGE_PASSWORD,
    );
    expect(passwordRequest.request.method).toBe('GET');
    expect(passwordRequest.request.params.get('uuid')).toBe('legacy-uuid');
    expect(passwordRequest.request.params.get('token')).toBe('legacy-token');
    expect(passwordRequest.request.params.get('oldPassword')).toBe(
      sha256('old-pass').toString(),
    );
    expect(passwordRequest.request.params.get('newPassword')).toBe(
      sha256('new-pass').toString(),
    );
    passwordRequest.flush({ message: 1000, detail: null });
    await expect(passwordChange).resolves.toBe(true);

    const profileChange = service.changeProfile('New name');
    const profileRequest = httpTesting.expectOne(
      (candidate) => candidate.url === API.USER.CHANGE_PROFILE,
    );
    expect(profileRequest.request.method).toBe('GET');
    expect(profileRequest.request.params.get('uuid')).toBe('legacy-uuid');
    expect(profileRequest.request.params.get('token')).toBe('legacy-token');
    expect(profileRequest.request.params.get('username')).toBe('New name');
    profileRequest.flush({ message: 1000, detail: null });
    await expect(profileChange).resolves.toBe(true);
  });

  it('keeps the original avatar-upload guard and request shape', async () => {
    const uploading = service.uploadAvatar(new Blob(['avatar']));

    if (!service.avatarUploadConfigured) {
      await expect(uploading).resolves.toBe(false);
      return;
    }

    const request = httpTesting.expectOne(API.USER.UPLOAD_AVATAR);
    expect(request.request.method).toBe('POST');
    const body = request.request.body as FormData;
    expect(body.get('uuid')).toBe('legacy-uuid');
    expect(body.get('token')).toBe('legacy-token');
    request.flush({ message: 1000, detail: null });
    await expect(uploading).resolves.toBe(true);
  });

  it('keeps cancelAccount(password) on the legacy endpoint', async () => {
    const cancellation = service.cancelAccount('account-password');
    const request = httpTesting.expectOne(
      (candidate) => candidate.url === API.USER.CANCEL_ACCOUNT,
    );

    expect(request.request.method).toBe('GET');
    expect(request.request.params.get('uuid')).toBe('legacy-uuid');
    expect(request.request.params.get('token')).toBe('legacy-token');
    expect(request.request.params.get('password')).toBe(
      sha256('account-password').toString(),
    );
    httpTesting.expectNone(
      (candidate) => candidate.url === API.ACCOUNT.ROOT,
    );
    request.flush({ message: 1000, detail: null });

    await expect(cancellation).resolves.toBe(true);
  });

  it('requests current and new email codes and only supplies a current code for real mailboxes', async () => {
    const email = 'next@example.com';
    for (const target of ['current', undefined] as const) {
      const sending = service.requestEmailChangeCode(email, target);
      const request = httpTesting.expectOne({ url: API.AUTH.EMAIL_CHANGE_CODE, method: 'POST' });
      expect(request.request.body).toEqual({ new_email: email, ...(target ? { target } : {}) });
      request.flush({ status: 200, data: null });
      await sending;
      const binding = service.bindEmail(email, '123456', target ? '654321' : undefined);
      const change = httpTesting.expectOne({ url: API.AUTH.EMAIL_CHANGE, method: 'POST' });
      expect(change.request.body).toEqual({
        new_email: email, code: '123456', ...(target ? { current_email_code: '654321' } : {}),
      });
      change.flush({ status: 200, data: { email } });
      await binding;
    }
  });

  it('does not report an old email change as successful after account replacement', async () => {
    const email = 'next@example.com';
    const change = service.bindEmail(email, '123456');
    dataService.auth = { ...dataService.auth!, accessToken: 'other-account' };
    httpTesting.expectOne(API.AUTH.EMAIL_CHANGE).flush({ status: 200, data: { email } });
    await expect(change).rejects.toMatchObject({ code: 'AUTH_SESSION_CHANGED' });
  });

  it('sends the exact confirmation and leaves local cleanup to logout after 200', async () => {
    const clearData = vi.spyOn(dataService, 'clearBlinkerData');
    const expireAuth = vi.spyOn(dataService.authDataExpire, 'next');
    const cancellation = service.cancelBlinkerAccount('我确认要注销');
    const request = httpTesting.expectOne(API.ACCOUNT.ROOT);

    expect(request.request.method).toBe('DELETE');
    expect(request.request.body).toEqual({ confirmation: '我确认要注销' });
    httpTesting.expectNone(API.AUTH.EMAIL_LOGIN);
    request.flush({
      account: {
        accountId: 'user-1',
        tenantId: 'tenant-1',
        status: 'deleted',
        deletedAt: 3,
      },
    });

    await expect(cancellation).resolves.toEqual({
      account: {
        accountId: 'user-1',
        tenantId: 'tenant-1',
        status: 'deleted',
        deletedAt: 3,
      },
    });
    expect(clearData).not.toHaveBeenCalled();
    expect(expireAuth).not.toHaveBeenCalled();
    expect(dataService.auth?.accessToken).toBe('access-token');
  });

  it('rejects an inexact confirmation without sending a DELETE', async () => {
    await expect(service.cancelBlinkerAccount(' 我确认要注销')).rejects.toMatchObject({
      code: 'ACCOUNT_DELETION_CONFIRMATION_INVALID',
    });
    httpTesting.expectNone(API.ACCOUNT.ROOT);
  });

  it('rejects a successful DELETE from a previous session', async () => {
    const cancellation = service.cancelBlinkerAccount('我确认要注销');
    dataService.auth = { ...dataService.auth!, accessToken: 'other-account' };
    httpTesting.expectOne(API.ACCOUNT.ROOT).flush({ account: { status: 'deleted' } });
    await expect(cancellation).rejects.toMatchObject({ code: 'AUTH_SESSION_CHANGED' });
  });

  it('does not accept a deleted body from a non-200 DELETE response', async () => {
    const cancellation = service.cancelBlinkerAccount('我确认要注销');
    httpTesting.expectOne(API.ACCOUNT.ROOT).flush(
      {
        account: {
          accountId: 'user-1',
          tenantId: 'tenant-1',
          status: 'deleted',
          deletedAt: 3,
        },
      },
      { status: 202, statusText: 'Accepted' },
    );

    await expect(cancellation).rejects.toMatchObject({
      code: 'ACCOUNT_DELETION_RESPONSE_INVALID',
    });
    expect(dataService.auth?.accessToken).toBe('access-token');
  });

  it('preserves the session and permits retrying the same DELETE after failure', async () => {
    const clearData = vi.spyOn(dataService, 'clearBlinkerData');
    const expireAuth = vi.spyOn(dataService.authDataExpire, 'next');
    const firstAttempt = service.cancelBlinkerAccount('我确认要注销');
    httpTesting.expectOne(API.ACCOUNT.ROOT).flush(
      {
        status: 409,
        errorCode: 'ACCOUNT_DELETION_IN_PROGRESS',
        errorMessage: 'internal cleanup detail',
      },
      { status: 409, statusText: 'Conflict' },
    );

    await expect(firstAttempt).rejects.toMatchObject({ status: 409 });
    expect(clearData).not.toHaveBeenCalled();
    expect(expireAuth).not.toHaveBeenCalled();
    expect(dataService.auth?.accessToken).toBe('access-token');

    const retry = service.cancelBlinkerAccount('我确认要注销');
    const retryRequest = httpTesting.expectOne(API.ACCOUNT.ROOT);
    expect(retryRequest.request.body).toEqual({ confirmation: '我确认要注销' });
    retryRequest.flush({
      account: {
        accountId: 'user-1',
        tenantId: 'tenant-1',
        status: 'deleted',
        deletedAt: 4,
      },
    });

    await expect(retry).resolves.toMatchObject({
      account: { status: 'deleted' },
    });
  });
});
