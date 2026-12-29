import '@angular/compiler';
import { HttpClient, provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { API } from '../../configs/api.config';
import { getServiceRegion, setServiceRegion } from '../../configs/service-region.config';
import { wiFiProvCloudBoundary } from '../device-v2/provisioning/wifiprov-cloud-boundary';
import type { DeviceV2ReceivedDevice } from '../model/response.model';
import { DataService } from './data.service';
import { DeviceV2SharingService } from './device-v2-sharing.service';
import { ReceivedShareRefreshService } from './received-share-refresh.service';

describe('ReceivedShareRefreshService', () => {
  const id = 'device_01234567-89ab-cdef-0123-456789abcdef';
  const owned = 'device_11111111-1111-4111-8111-111111111111';
  const directory = API.DEVICE_V2.RECEIVED_SHARES;
  const empty = { status: 200, data: { devices: [] } };
  const turn = () => new Promise<void>(resolve => setTimeout(resolve, 0));
  const viewer = (shareId = 'one', createdAt = 100): DeviceV2ReceivedDevice => ({
    logicalDeviceId: id, name: 'Lamp', deviceType: 'diy', tenantId: 'tenant-a',
    cloudEnabled: true, cloudReachable: null, cloudLastSeenAt: null,
    manifestRevision: null, manifestFingerprint: null, manifestUpdatedAt: null,
    share: {
      shareId, state: 'active', role: 'viewer', version: 1, commandEndpointKeys: null,
      createdAt, updatedAt: createdAt, revokedAt: null,
    },
  });

  let data: DataService;
  let http: HttpTestingController;
  let service: ReceivedShareRefreshService;

  function load(rows: DeviceV2ReceivedDevice[] = [viewer()]) {
    data.loadGatewayData({ id: data.auth!.uuid! } as any, [
      { logicalDeviceId: owned, name: 'Owner lamp', state: 'active', cloudEnabled: true } as any,
    ], rows);
  }

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(), provideHttpClientTesting(),
        // Only the HTTP port is needed for the real listReceived decoder.
        { provide: DeviceV2SharingService, useFactory: (client: HttpClient) =>
          new DeviceV2SharingService(client), deps: [HttpClient] },
      ],
    });
    data = TestBed.inject(DataService);
    data.auth = { uuid: 'user-a', accessToken: 'access', refreshToken: 'refresh', tokenType: 'bearer' };
    load();
    http = TestBed.inject(HttpTestingController);
    service = TestBed.inject(ReceivedShareRefreshService);
  });

  afterEach(() => http.verify());

  it('coalesces both hints and reconciles only existing shares without replacing owners', async () => {
    const owner = data.getDevice(owned);
    service.hint('notice');
    service.hint();
    await turn();
    const read = http.expectOne(directory);
    expect(read.request.method).toBe('GET');
    service.hint('notice');
    expect(data.getDevice(id)).toBeDefined();
    read.flush({ status: 200, data: { devices: [{ ...viewer(), logicalDeviceId: 'unseen' }] } });
    await turn();
    expect(data.getDevice(owned)).toBe(owner);
    expect(data.device.list).toEqual([owned]);
    expect(data.share.received).toEqual([]);
    expect(data.hasLeftShare(id, 'one')).toBe(false);
    http.expectNone(() => true);
  });

  it.each(['loss', 'message'])('queues a trailing %s even if the first read would remove every card', async source => {
    service.hint('first');
    await turn();
    const first = http.expectOne(directory);
    const next = source === 'loss' ? undefined : 'second';
    service.hint(next);
    service.hint(next);
    await turn();
    http.expectNone(() => true);
    first.flush(empty);
    await turn();
    expect(data.getDevice(id)?.data.shareId).toBe('one');
    const last = http.expectOne(directory);
    last.flush({ status: 200, data: { devices: [viewer('two', 200)] } });
    await turn();
    expect(data.getDevice(id)?.data.shareId).toBe('two');
    service.hint('first');
    if (next) service.hint(next);
    await turn();
    http.expectNone(() => true);
  });

  it('runs the trailing read after a failed request and ignores duplicate hints in the same batch', async () => {
    service.hint();
    await turn();
    const lost = http.expectOne(directory);
    service.hint('message');
    service.hint('message');
    lost.flush(null, { status: 503, statusText: 'Unavailable' });
    await turn();
    const retry = http.expectOne(directory);
    expect(data.getDevice(id)?.data.shareId).toBe('one');
    retry.flush(empty);
    await turn();
    expect(data.getDevice(id)).toBeUndefined();
    http.expectNone(() => true);
  });

  it.each(['partial', 'missing', 'timeout', 'failed'])('keeps the current grant on a %s response', async mode => {
    const card = data.getDevice(id);
    service.hint();
    await turn();
    const read = http.expectOne(directory);
    if (mode === 'partial') read.flush({ status: 200, data: { devices: [], hasMore: true } });
    if (mode === 'missing') read.flush({ status: 200, data: {} });
    if (mode === 'timeout') read.error(new ProgressEvent('timeout'));
    if (mode === 'failed') read.flush(null, { status: 503, statusText: 'Unavailable' });
    await turn();
    expect(data.getDevice(id)).toBe(card);
    expect(data.share.received[0].share.shareId).toBe('one');
    http.expectNone(() => true);
  });

  it.each(['user-a', 'user-b'])('does not block a replacement login or apply a late omission (%s)', async uuid => {
    service.hint('notice');
    await turn();
    const old = http.expectOne(directory);
    service.hint('trailing');
    data.auth = { ...data.auth!, uuid };
    load([viewer('two', 200)]);
    service.hint('notice');
    await turn();
    const fresh = http.expectOne(directory);
    old.flush(empty);
    await turn();
    expect(data.getDevice(id)?.data.shareId).toBe('two');
    fresh.flush(empty);
    await turn();
    expect(data.getDevice(id)).toBeUndefined();
    http.expectNone(() => true);
  });

  it.each(['list', 'version', 'card', 'authority', 'region'])('fences a changed %s during the GET', async change => {
    const authority = API.BASE_URL, region = getServiceRegion();
    try {
      service.hint();
      await turn();
      const read = http.expectOne(directory);
      if (change === 'list') data.share.received = [...data.share.received];
      if (change === 'version') data.share.received[0].share.version++;
      if (change === 'card') data.getDevice(id)!.data.shareId = 'new';
      if (change === 'authority') Object.assign(API, { BASE_URL: 'https://elsewhere.example' });
      if (change === 'region') setServiceRegion(region === 'Global' ? 'China' : 'Global');
      read.flush(empty);
      await turn();
      expect(data.getDevice(id)?.data.shareId).toBe(change === 'card' ? 'new' : 'one');
    } finally {
      Object.assign(API, { BASE_URL: authority });
      setServiceRegion(region);
    }
  });

  it('drops a queued read on grant replacement and ignores hints with only owners', async () => {
    service.hint();
    load([viewer('two', 200)]);
    await turn();
    http.expectNone(() => true);
    load([]);
    service.hint('notice');
    await turn();
    http.expectNone(() => true);
  });

  it('retires queued and in-flight results on Local entry without fetching on release', async () => {
    service.hint();
    await turn();
    const read = http.expectOne(directory);
    service.hint('next');
    const lease = wiFiProvCloudBoundary.enter();
    try { service.hint('blocked'); } finally { await lease.retire(async () => undefined); }
    read.flush(empty);
    await turn();
    http.expectNone(() => true);
    expect(data.getDevice(id)?.data.shareId).toBe('one');
    service.hint('blocked');
    await turn();
    http.expectOne(directory).flush(empty);
    await turn();
    expect(data.getDevice(id)).toBeUndefined();
  });
});
