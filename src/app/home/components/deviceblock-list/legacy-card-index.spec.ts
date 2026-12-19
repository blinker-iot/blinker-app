import { TestBed } from '@angular/core/testing';
import { convertToParamMap } from '@angular/router';
import { of, Subject, throwError } from 'rxjs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { API } from '../../../configs/api.config';
import { canUseLegacySource, type LegacyImportRecord } from '../../../core/model/legacy-import.model';
import { GatewayHttpError } from '../../../core/model/response.model';
import { LegacyImportService } from '../../../core/services/legacy-import.service';
import { previewKey } from '../../../core/services/legacy-layout-preview';
import { LegacyCardIndex } from './legacy-card-index';

const source = { sourceCollection: 'devices' as const, sourceId: 'a'.repeat(24) };
const params = convertToParamMap(source);
const cloud = 'device_11111111-1111-4111-8111-111111111111';
const ble = 'ble_AQEBAQEBAQEBAQEBAQEBAQ';
const detail = (): LegacyImportRecord => ({
  ...source, logicalDeviceId: null,
  snapshot: {
    displayName: '盆栽', display: { image: 'plant3.png', token: 'private-token' },
    deviceName: 'private-device', parameters: { hidden: 'private-parameter' },
    layout: { format: 'layouter', data: { dashboard: [{ type: 'btn', key: 'pump', cols: 2, rows: 2 }] } },
  },
});
const offline = () => throwError(() => new GatewayHttpError({ httpStatus: 503, code: 'TEMP', message: 'test' }));
const page = (items: LegacyImportRecord[]) => of({ status: 200, data: { items, nextCursor: null } });
const summary = { ...source, snapshot: { displayName: '同名', layout: { format: 'layouter' } } };
const art = { name: '盆栽', image: 'img/legacy-import/devices/plant3.png', source: 'devices/' + source.sourceId };

function indexFor(service: LegacyImportService) {
  TestBed.configureTestingModule({ providers: [LegacyCardIndex, { provide: LegacyImportService, useValue: service }] });
  return TestBed.inject(LegacyCardIndex);
}

async function duringOutage(method: 'key' | 'ble' = 'key') {
  const data = { auth: { uuid: 'owner', accessToken: 'fixture' }, sessionEpoch: 1, authDataChanged: new Subject<void>() };
  const get = vi.fn().mockReturnValueOnce(page([summary]))
    .mockReturnValueOnce(of({ status: 200, data: detail() })).mockImplementation(offline);
  const service = new LegacyImportService({ get } as any, data as any);
  await service.load();
  const selected = await service.enrollmentSource(params, method);
  const key = previewKey(data.auth, API.ACCOUNT.LEGACY_IMPORTS)!;
  // Even a locally substituted summary must never supply the registered cover.
  const cached = JSON.parse(localStorage.getItem(key)!);
  cached[0].snapshot.displayName = '本地预览';
  cached[0].snapshot.display.image = 'plant1';
  localStorage.setItem(key, JSON.stringify(cached));
  await expect(service.load()).rejects.toMatchObject({ httpStatus: 503 });
  expect(service.records.value[0]).toMatchObject({ previewOnly: true, snapshot: { displayName: '本地预览' } });
  return { data, service, selected, get, key };
}

describe('first registered cover during an interrupted import listing', () => {
  afterEach(() => { TestBed.resetTestingModule(); localStorage.clear(); });

  it.each(['key', 'ble'] as const)('shows the authenticated %s illustration without promoting the preview', async method => {
    const { service, selected, get, key } = await duringOutage(method);
    const index = indexFor(service);
    const id = method === 'key' ? cloud : ble;
    expect(index.artwork().has(id)).toBe(false);
    service.confirmEnrollment(selected, id);
    expect(index.artwork().get(id)).toEqual(art);
    const row = service.records.value[0];
    expect(row).toMatchObject({ logicalDeviceId: id, previewOnly: true, snapshot: { disabled: true } });
    expect(canUseLegacySource(row, method)).toBe(false);
    expect(JSON.stringify([row, index.artwork().get(id), localStorage.getItem(key)])).not.toContain('private-');
    await expect(service.load()).rejects.toMatchObject({ httpStatus: 503 });
    expect(index.artwork().get(id)).toEqual(art);
    expect(get).toHaveBeenCalledTimes(4);
    get.mockReturnValueOnce(page([{ ...summary, logicalDeviceId: id, snapshot: {
      ...summary.snapshot, display: { image: 'plant2' },
    } }]));
    await service.load();
    expect(index.artwork().get(id)?.image).toBe('img/legacy-import/devices/plant2.png');
  });

  it('keeps the receipt until the tab opens but cannot recreate it from a cold preview', async () => {
    const { service, selected, data } = await duringOutage();
    service.confirmEnrollment(selected, cloud);
    await expect(service.load()).rejects.toThrow();
    expect(indexFor(service).artwork().get(cloud)).toEqual(art);
    TestBed.resetTestingModule();
    const cold = new LegacyImportService({ get: offline } as any, data as any);
    await expect(cold.load()).rejects.toThrow();
    const index = indexFor(cold);
    expect(index.artwork().has(cloud)).toBe(true);
    expect(index.artwork().get(cloud)).toBeUndefined();
  });

  it.each(['copy', 'other source', 'other method', 'id conflict', 'source conflict', 'old session'])(
    'does not infer the first cover from %s', async reason => {
      const { service, selected, data } = await duringOutage();
      const index = indexFor(service);
      const [preview] = service.records.value;
      if (reason === 'other source') selected.sourceCollection = 'diy_devices';
      if (reason === 'old session') { ++data.sessionEpoch; data.authDataChanged.next(); }
      if (reason === 'id conflict') service.records.next([preview,
        { ...preview, sourceCollection: 'diy_devices', logicalDeviceId: cloud }]);
      if (reason === 'source conflict') service.records.next([preview, { ...preview, logicalDeviceId: ble }]);
      service.confirmEnrollment(reason === 'copy' ? { ...selected } : selected, reason === 'other method' ? ble : cloud);
      expect(index.artwork().get(cloud)).toBeUndefined();
      expect(index.artwork().get(ble)).toBeUndefined();
    });

  it.each(['account', 'session', 'removed', 'conflict', 'different source'])(
    'retires the receipt after %s even if the old preview returns', async reason => {
      const { service, selected, data } = await duringOutage();
      const index = indexFor(service);
      service.confirmEnrollment(selected, cloud);
      expect(index.artwork().get(cloud)).toEqual(art);
      const [row] = service.records.value;
      const other = { ...row, sourceCollection: 'diy_devices' as const };
      if (reason === 'account') { data.auth.uuid = 'other'; data.authDataChanged.next(); }
      if (reason === 'session') { ++data.sessionEpoch; data.authDataChanged.next(); }
      if (reason === 'removed') service.records.next([]);
      if (reason === 'conflict') service.records.next([row, other]);
      if (reason === 'different source') service.records.next([other]);
      expect(index.artwork().get(cloud)).toBeUndefined();
      service.records.next([row]);
      expect(index.artwork().get(cloud)).toBeUndefined();
    });
});
