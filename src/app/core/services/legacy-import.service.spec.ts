import { of, Subject, throwError } from 'rxjs';
import { HttpErrorResponse } from '@angular/common/http';
import { GatewayHttpError } from '../model/response.model';
import { previewKey } from './legacy-layout-preview';
import { canStartLegacyCanvas, canUseLegacySource, hasLegacyLayout } from '../model/legacy-import.model';
import { originalSkin, readOriginalDocument } from '../../device/imported-layout/imported-document';
import { originalDraftKey, originalLinkedBlankDraftKey, originalPendingDraftKey, storeOriginalDraft } from '../../device/imported-layout/original-draft';
import { API, isGatewayUrl } from '../../configs/api.config';
import { LegacyImportService } from './legacy-import.service';

const source = { sourceCollection: 'devices' as const, sourceId: 'a'.repeat(24), snapshot: { deviceName: 'old-id', displayName: 'Lamp' } };

function harness(get = vi.fn()) {
  const data = { auth: { accessToken: 'test', uuid: 'test-owner' }, sessionEpoch: 1, authDataChanged: new Subject<void>() };
  return { data, get, service: new LegacyImportService({ get } as any, data as any) };
}

describe('legacy source inventory', () => {
  afterEach(() => localStorage.clear());

  const summary = { ...source, logicalDeviceId: 'device_a', snapshot: { ...source.snapshot, layout: { format: 'layouter' } } };
  const full = { ...summary, snapshot: { ...summary.snapshot, parameters: { hidden: 'sensitive' },
    layout: { format: 'layouter', data: { actions: [{ cmd: 'private-action' }], dashboard: [
      { type: 'btn', key: 'lamp', t0: '客厅', cols: 2, rows: 2, mode: 1, val: 'secret-value',
        image: 'https://private.invalid', t1: 'https://private.invalid/test', custom: 'private-payload' },
    ] } } } };
  const page = (items: any[]) => of({ status: 200, data: { items, nextCursor: null } });
  const offline = () => throwError(() => new GatewayHttpError({ httpStatus: 503, code: 'TEMP', message: 'test' }));

  const coldCards = async () => {
    const { service } = harness(vi.fn().mockImplementation(offline));
    await expect(service.load()).rejects.toMatchObject({ httpStatus: 503 });
    return service.records.value;
  };

  it('restores twelve unbound directory-only cards after a cold outage without inventing layouts or enrollment', async () => {
    const rows = Array.from({ length: 13 }, (_, i) => ({
      ...source, sourceId: i.toString(16).padStart(24, 'a'), snapshot: {
        ...full.snapshot, displayName: '盆栽' + i, mode: 'ble', deviceMac: 'private-mac',
        display: { image: 'plant2.png', password: 'private-key' },
        layout: i === 0 ? undefined : i === 1 ? { format: 'none' } : full.snapshot.layout,
      },
    }));
    const { service, get, data } = harness(vi.fn()
      .mockReturnValueOnce(of({ status: 200, data: { items: rows.slice(0, 6), nextCursor: 'next' } }))
      .mockReturnValueOnce(page(rows.slice(6))).mockImplementation(offline));
    await service.load();
    expect(get).toHaveBeenCalledTimes(2);
    const key = previewKey(data.auth, API.ACCOUNT.LEGACY_IMPORTS)!;
    expect(localStorage.getItem(key)).toBeNull();
    const raw = localStorage.getItem(key + 'cards:1')!;
    expect(raw.length).toBeLessThanOrEqual(16 * 1024);
    expect(raw).not.toMatch(/old-id|private|secret|sensitive|dashboard|客厅/);
    await expect(service.load()).rejects.toThrow();
    expect(service.records.value).toEqual(rows); // The current session outranks summaries.
    const cold = harness(vi.fn().mockImplementation(offline));
    await expect(cold.service.load()).rejects.toThrow();
    expect(cold.service.records.value).toHaveLength(12);
    for (const [i, card] of cold.service.records.value.entries()) {
      expect(card).toEqual({ sourceCollection: 'devices', sourceId: rows[i].sourceId, logicalDeviceId: null, previewOnly: true,
        snapshot: { displayName: '盆栽' + i, disabled: true, mode: 'ble', display: { image: 'plant2' }, layout: { format: 'none' } } });
      expect(hasLegacyLayout(card)).toBe(false);
      expect(canUseLegacySource(card, 'key')).toBe(false);
      expect(canUseLegacySource(card, 'ble')).toBe(false);
    }
    await expect(cold.service.detail(rows[0], true)).rejects.toMatchObject({ httpStatus: 503 });
    await expect(cold.service.enrollmentSource({ get: (key: keyof typeof source) => rows[0][key] } as any, 'key'))
      .rejects.toMatchObject({ httpStatus: 503 });
  });

  const garden = { ...source, logicalDeviceId: null, snapshot: { ...source.snapshot, layout: { format: 'none' } } };
  const gardenDetail = () => of({ status: 200, data: garden });
  const saveGarden = async (withDetail = true) => {
    const h = harness(vi.fn().mockReturnValueOnce(page([garden])).mockImplementation(offline));
    await h.service.load();
    if (withDetail) {
      h.get.mockReturnValueOnce(gardenDetail());
      await h.service.detail(garden, true);
    }
    const key = originalPendingDraftKey(originalDraftKey(garden, h.data.auth)!);
    const raw = storeOriginalDraft(key, { dashboard: [], config: {} }, [{ index: -1,
      widget: { type: 'tex', key: 'temp', t0: '花园温度', x: 0, y: 0, cols: 4, rows: 1, lstyle: 0 } }],
    { headerColor: 'transparent', headerStyle: 'dark', background: { img: 'assets/img/bg/1.jpg', isFull: true } });
    return { ...h, key, raw };
  };

  it.each([13, 100])('keeps a confirmed pending edit beyond the first twelve of %i across reload and cold outage', async count => {
    const rows = Array.from({ length: count }, (_, i) => ({
      ...garden, sourceId: (i + 1).toString(16).padStart(24, '0'),
    }));
    const last = rows[count - 1];
    const { get, data, service } = harness(vi.fn().mockReturnValueOnce(page(rows)));
    await service.load();
    get.mockReturnValueOnce(of({ status: 200, data: last }));
    await service.detail(last, true);
    const key = originalPendingDraftKey(originalDraftKey(last, data.auth)!);
    const raw = storeOriginalDraft(key, { dashboard: [], config: {} }, [{ index: -1,
      widget: { type: 'tex', key: 'temp', t0: '尾部花园温度', x: 0, y: 0, cols: 4, rows: 1, lstyle: 0 } }]);
    expect(service.cachedLayout(last)?.pendingCanvasPreview).toBe(true);
    get.mockReturnValueOnce(page(rows));
    expect(await service.load()).toEqual(rows);
    expect(service.records.value.map(row => row.sourceId)).toEqual(rows.map(row => row.sourceId));
    const cold = harness(vi.fn().mockImplementation(offline));
    await expect(cold.service.load()).rejects.toMatchObject({ httpStatus: 503 });
    expect(cold.service.records.value).toHaveLength(12);
    expect(cold.service.records.value.filter(row => row.sourceId === last.sourceId)).toHaveLength(1);
    const preview = await cold.service.detail(last, true);
    expect(preview).toMatchObject({ previewOnly: true, pendingCanvasPreview: true, snapshot: { disabled: true } });
    expect(readOriginalDocument(preview.snapshot.layout)?.dashboard[0]['t0']).toBe('尾部花园温度');
    expect(canUseLegacySource(preview, 'key')).toBe(false);
    expect(canUseLegacySource(preview, 'ble')).toBe(false);
    await expect(cold.service.detail(last)).rejects.toMatchObject({ httpStatus: 503 });
    expect(localStorage.getItem(previewKey(data.auth, API.ACCOUNT.LEGACY_IMPORTS)! + 'cards:1')).not.toContain('尾部花园温度');
    expect(localStorage.getItem(key)).toBe(raw);
    cold.get.mockReturnValueOnce(page(rows.slice(0, -1)));
    await cold.service.load();
    expect(cold.service.cachedLayout(last)).toBeUndefined();
    expect(localStorage.getItem(key)).toBe(raw);
  });

  it('reopens a saved pending blank canvas offline only for display and never copies the draft to the directory', async () => {
    const { get, service, data, key, raw } = await saveGarden();
    get.mockReturnValueOnce(page([{ ...garden, snapshot: { ...garden.snapshot, displayName: '新花园' } }]));
    await service.load();
    const cachedCards = localStorage.getItem(previewKey(data.auth, API.ACCOUNT.LEGACY_IMPORTS)! + 'cards:1')!;
    expect(cachedCards).not.toMatch(/花园温度|dashboard|old-id/);
    const cold = harness(vi.fn().mockImplementation(offline));
    await expect(cold.service.load()).rejects.toThrow();
    const preview = await cold.service.detail(garden, true);
    expect(preview).toMatchObject({ previewOnly: true, logicalDeviceId: null, snapshot: { disabled: true, displayName: '新花园' } });
    const doc = readOriginalDocument(preview.snapshot.layout);
    expect(doc?.dashboard[0]['t0']).toBe('花园温度');
    expect(originalSkin(doc).background.img).toBe('assets/img/bg/1.jpg');
    expect(canStartLegacyCanvas(preview)).toBe(false);
    expect(canUseLegacySource(preview, 'key')).toBe(false);
    expect(canUseLegacySource(preview, 'ble')).toBe(false);
    await expect(cold.service.detail(garden)).rejects.toThrow();
    expect(localStorage.getItem(key)).toBe(raw);
    cold.get.mockReturnValueOnce(gardenDetail());
    await expect(cold.service.detail(garden, true)).resolves.toEqual(garden);
  });

  it('reopens a background-only pending draft offline after a confirmed blank detail without granting access', async () => {
    const { service, data, key, get } = await saveGarden(false);
    const skin = { headerColor: 'transparent' as const, headerStyle: 'light' as const,
      background: { img: 'https://images.invalid/my-garden.jpg', isFull: true } };
    const raw = storeOriginalDraft(key, { dashboard: [], config: {} }, [], skin);
    expect(service.cachedLayout(garden)).toBeUndefined();
    get.mockReturnValueOnce(gardenDetail());
    await service.detail(garden, true);
    const cold = harness(vi.fn().mockImplementation(offline));
    await expect(cold.service.load()).rejects.toThrow();
    const preview = await cold.service.detail(garden, true);
    expect(preview).toMatchObject({ previewOnly: true, pendingCanvasPreview: true, logicalDeviceId: null,
      snapshot: { disabled: true } });
    expect(readOriginalDocument(preview.snapshot.layout)).toEqual({ dashboard: [], config: skin });
    expect(canStartLegacyCanvas(preview)).toBe(false);
    expect(canUseLegacySource(preview, 'key')).toBe(false);
    expect(canUseLegacySource(preview, 'ble')).toBe(false);
    await expect(cold.service.detail(garden)).rejects.toThrow();
    expect(localStorage.getItem(previewKey(data.auth, API.ACCOUNT.LEGACY_IMPORTS)! + 'cards:1')).not.toContain('my-garden');
    expect(localStorage.getItem(key)).toBe(raw);
  });

  it('does not infer a pending baseline from a directory card, empty or corrupt local content, or another account', async () => {
    const { service, data, get, key, raw } = await saveGarden(false);
    await expect(service.detail(garden, true)).rejects.toThrow();
    get.mockReturnValueOnce(gardenDetail());
    await service.detail(garden, true);
    expect(service.cachedLayout(garden)?.previewOnly).toBe(true);
    for (const value of ['', 'invalid', '{"identity":"[]","items":[]}']) {
      localStorage.setItem(key, value);
      expect(service.cachedLayout(garden)).toBeUndefined();
    }
    localStorage.setItem(key, raw!);
    data.auth = { uuid: 'different', accessToken: 'other' };
    data.authDataChanged.next();
    expect(service.cachedLayout(garden)).toBeUndefined();
    expect(localStorage.getItem(key)).toBe(raw);
  });

  it.each(['removed', 'disabled', 'linked', 'new layout', 'issues', 'denied'])(
    'retires a saved pending canvas on %s until re-confirmed by a matching detail', async reason => {
      const { service, get, key, raw } = await saveGarden();
      expect(service.cachedLayout(garden)?.previewOnly).toBe(true);
      const invalid = vi.fn();
      service.displayInvalidated.subscribe(invalid);
      if (reason === 'denied') {
        get.mockReturnValueOnce(throwError(() => new HttpErrorResponse({ status: 403 })));
        await expect(service.detail(garden, true)).rejects.toThrow();
      } else {
        const changed = reason === 'linked' ? { ...garden, logicalDeviceId: 'device_new' } :
          { ...garden, snapshot: { ...garden.snapshot, disabled: reason === 'disabled',
            issues: reason === 'issues' ? [{ code: 'INVALID_STRUCTURE', path: 'layout' }] : [],
            layout: { format: reason === 'new layout' ? 'layouter' : 'none' } } };
        get.mockReturnValueOnce(page(reason === 'removed' ? [] : [changed]));
        await service.load();
      }
      expect(invalid).toHaveBeenCalled();
      get.mockReturnValueOnce(page([garden]));
      await service.load();
      await expect(service.detail(garden, true)).rejects.toThrow();
      expect(localStorage.getItem(key)).toBe(raw);
      get.mockReturnValueOnce(gardenDetail());
      await service.detail(garden, true);
      expect(service.cachedLayout(garden)?.previewOnly).toBe(true);
    });

  it('withdraws a disputed pending preview across an incremental sync and ignores a late pre-conflict detail', async () => {
    const { data, key, raw } = await saveGarden();
    const late = new Subject<unknown>();
    const get = vi.fn().mockReturnValueOnce(offline()).mockReturnValueOnce(late).mockImplementation(offline);
    const post = vi.fn().mockReturnValue(of({ status: 200, data: { results: [{ sourceCollection: garden.sourceCollection,
      sourceId: garden.sourceId, code: 'LEGACY_DEVICE_OWNERSHIP_CONFLICT' }] } }));
    const service = new LegacyImportService({ get, post } as any, data as any);
    await expect(service.load()).rejects.toThrow();
    expect(service.cachedLayout(garden)?.previewOnly).toBe(true);
    const invalid = vi.fn();
    service.displayInvalidated.subscribe(invalid);
    const reading = service.detail(garden, true);
    await service.sync('fixture', 0);
    expect(invalid).toHaveBeenCalledWith(expect.objectContaining({ sourceId: garden.sourceId }));
    late.next({ status: 200, data: garden });
    await expect(reading).rejects.toThrow();
    expect(service.cachedLayout(garden)).toBeUndefined();
    expect(await coldCards()).toEqual([]);
    expect(localStorage.getItem(key)).toBe(raw);
    get.mockReturnValueOnce(page([garden]));
    await service.load();
    await expect(service.detail(garden, true)).rejects.toThrow();
    get.mockReturnValueOnce(gardenDetail());
    await service.detail(garden, true);
    expect(service.cachedLayout(garden)?.previewOnly).toBe(true);
  });

  it('fills only the missing card alongside eleven verified offline previews', async () => {
    const rows = Array.from({ length: 12 }, (_, i) => ({ ...summary, sourceId: i.toString(16).padStart(24, 'b'), logicalDeviceId: null }));
    const { service, get } = harness(vi.fn().mockReturnValueOnce(page(rows)));
    await service.load();
    for (const row of rows.slice(1)) {
      get.mockReturnValueOnce(of({ status: 200, data: { ...row, snapshot: full.snapshot } }));
      await service.detail(row);
    }
    const restored = await coldCards();
    expect(restored).toHaveLength(12);
    expect(restored.map(row => row.sourceId)).toEqual(rows.map(row => row.sourceId));
    expect(restored.filter(row => row.snapshot.layout?.format === 'dashboard')).toHaveLength(11);
    expect(restored.filter(row => row.snapshot.layout?.format === 'none').map(row => row.sourceId)).toEqual([rows[0].sourceId]);
  });

  it('distinguishes a home list with twelve previews from a complete directory for all 100 themes', async () => {
    const rows = Array.from({ length: 100 }, (_, i) => ({
      ...summary, logicalDeviceId: null, sourceId: (i + 1).toString(16).padStart(24, '0'),
    }));
    const { service, get } = harness(vi.fn().mockReturnValueOnce(page(rows)));
    await service.load();
    expect(service.directoryIncomplete).toBe(false);
    for (const row of rows.slice(0, 12)) {
      get.mockReturnValueOnce(of({ status: 200, data: { ...row, snapshot: full.snapshot } }));
      await service.detail(row, true);
    }
    get.mockReturnValueOnce(offline());
    await expect(service.load()).rejects.toMatchObject({ httpStatus: 503 });
    expect(service.records.value).toHaveLength(100);
    expect(service.records.value.filter(row => !row.previewOnly)).toHaveLength(88);
    expect(service.directoryIncomplete).toBe(true);
    get.mockReturnValueOnce(page(rows));
    expect(await service.load()).toEqual(rows);
    expect(service.directoryIncomplete).toBe(false);
  });

  it('ignores an interrupted page and rebuilds the display allowlist on local reads', async () => {
    const { service, get, data } = harness(vi.fn().mockReturnValueOnce(page([source])).mockImplementation(offline));
    await service.load();
    const key = previewKey(data.auth, API.ACCOUNT.LEGACY_IMPORTS)! + 'cards:1';
    const mixed = { ...JSON.parse(localStorage.getItem(key)!)[0], parameters: { unsafe: true }, snapshot: {
      ...full.snapshot, disabled: true, display: { image: 'https://private.invalid' },
    } };
    localStorage.setItem(key, JSON.stringify([mixed]));
    get.mockReturnValueOnce(of({ status: 200, data: { items: [{ ...source, sourceId: 'b'.repeat(24) }], nextCursor: 'more' } }));
    await expect(service.load()).rejects.toThrow();
    const cold = await coldCards();
    expect(cold).toEqual([{ sourceId: source.sourceId, sourceCollection: 'devices', logicalDeviceId: null, previewOnly: true,
      snapshot: { displayName: 'Lamp', display: { image: 'ownlight' }, disabled: true, layout: { format: 'none' } } }]);
    localStorage.setItem(key, JSON.stringify([{ ...mixed, logicalDeviceId: 'device_a' }]));
    expect(await coldCards()).toEqual([]);
    localStorage.setItem(key, JSON.stringify([mixed]) + ' '.repeat(16 * 1024));
    expect(await coldCards()).toEqual([]);
  });

  it.each(['removed', 'disabled', 'linked', 'list denied', 'detail denied', 'detail disabled', 'detail linked', 'signout', 'account'])(
    'retires an unbound summary on %s', async reason => {
      const { service, get, data } = harness(vi.fn().mockReturnValueOnce(page([source])));
      await service.load();
      expect(await coldCards()).toHaveLength(1);
      const disabled = { ...source, snapshot: { ...source.snapshot, disabled: true } };
      const denied = throwError(() => new HttpErrorResponse({ status: 403 }));
      if (reason === 'account' || reason === 'signout') {
        data.auth = reason === 'account' ? { accessToken: 'other', uuid: 'other' } : null as any;
        data.authDataChanged.next();
      } else if (reason.startsWith('detail')) {
        get.mockReturnValueOnce(reason === 'detail denied' ? denied : of({ status: 200,
          data: reason === 'detail disabled' ? disabled : summary }));
        await service.detail(source).catch(() => undefined);
      } else {
        get.mockReturnValueOnce(reason === 'list denied' ? denied : page(reason === 'removed' ? [] : [reason === 'disabled' ? disabled : summary]));
        await service.load().catch(() => undefined);
      }
      expect(await coldCards()).toEqual([]);
    });

  it('shows sanitized cold-start tiles immediately and waits for a verified response before allowing enrollment', async () => {
    const simple = { ...source, sourceId: 'b'.repeat(24) };
    const unbound = { ...full, logicalDeviceId: null };
    const previous = harness(vi.fn().mockReturnValueOnce(page([simple, { ...summary, logicalDeviceId: null }]))
      .mockReturnValueOnce(of({ status: 200, data: unbound })));
    await previous.service.load();
    await previous.service.detail(source);
    const list = new Subject<unknown>(), live = new Subject<unknown>();
    const { service, get } = harness(vi.fn().mockReturnValueOnce(list).mockReturnValueOnce(live));
    const loading = service.load();
    expect(service.records.value.map(row => row.sourceId)).toEqual([simple.sourceId, source.sourceId]);
    expect(service.records.value.every(row => row.previewOnly && row.snapshot.disabled && !row.snapshot.layout?.data)).toBe(true);
    expect(service.cachedLayout(simple)).toBeUndefined();
    const preview = service.cachedLayout(source)!;
    expect(readOriginalDocument(preview.snapshot.layout)?.dashboard[0]['t0']).toBe('客厅');
    expect(JSON.stringify(preview)).not.toMatch(/secret-value|sensitive|private-/);
    expect(canUseLegacySource(preview, 'key')).toBe(false);
    const display = service.detail(source, true);
    list.next({ status: 200, data: { items: [{ ...summary, logicalDeviceId: null }], nextCursor: null } });
    await loading;
    const same = service.detail(source, true);
    live.next({ status: 200, data: unbound });
    await expect(Promise.all([display, same])).resolves.toEqual([unbound, unbound]);
    expect(get).toHaveBeenCalledTimes(2);
    expect(service.records.value).toHaveLength(1);
    expect(service.records.value[0].previewOnly).toBeUndefined();
  });

  it('keeps a preview refresh pending through the matching layout read without refetching either source', async () => {
    const other = { ...summary, sourceId: 'b'.repeat(24), logicalDeviceId: 'device_b' };
    const first = new Subject<unknown>(), second = new Subject<unknown>();
    const { service, get } = harness(vi.fn().mockReturnValueOnce(page([]))
      .mockReturnValueOnce(page([summary, other])).mockReturnValueOnce(first).mockReturnValueOnce(second));
    await service.load();
    const a = vi.fn(), b = vi.fn(), done = vi.fn();
    const subA = service.linkedLayout('device_a').subscribe(a);
    const subB = service.linkedLayout('device_b').subscribe(b);
    try {
      const pending = service.refreshLinkedLayout('device_a').then(done);
      await vi.waitFor(() => expect(get).toHaveBeenCalledTimes(4));
      expect(done).not.toHaveBeenCalled();
      first.next({ status: 200, data: full });
      await pending;
      expect(a).toHaveBeenLastCalledWith(full);
      expect(b).toHaveBeenLastCalledWith(undefined);
      expect(get).toHaveBeenCalledTimes(4);
    } finally {
      second.next({ status: 200, data: other });
      subA.unsubscribe();
      subB.unsubscribe();
    }
  });

  it('uses a current directory page for a title only and drops it when the account changes', async () => {
    const first = new Subject<unknown>(), tail = new Subject<unknown>();
    const { service, data, get } = harness(vi.fn().mockReturnValueOnce(first).mockReturnValueOnce(tail));
    const directory = service.load();
    const opening = vi.fn(), update = vi.fn(), other = vi.fn();
    const sub = service.linkedLayout('device_a', opening).subscribe(update);
    const unknown = service.linkedLayout('device_unknown', other).subscribe();
    try {
      expect(opening).not.toHaveBeenCalled();
      first.next({ status: 200, data: { items: [full], nextCursor: 'more' } });
      await vi.waitFor(() => expect(get).toHaveBeenCalledTimes(2));
      expect(opening).toHaveBeenCalledExactlyOnceWith({
        sourceId: source.sourceId, sourceCollection: 'devices', logicalDeviceId: 'device_a',
        previewOnly: true, snapshot: { displayName: 'Lamp', disabled: true },
      });
      expect(other).not.toHaveBeenCalled();
      expect(update.mock.calls.every(([value]) => value === undefined)).toBe(true);
      expect(service.records.value).toEqual([]);
      update.mockClear();
      data.auth.uuid = 'different-owner';
      data.sessionEpoch++;
      data.authDataChanged.next();
      expect(update).toHaveBeenLastCalledWith(undefined);
      tail.next({ status: 200, data: { items: [], nextCursor: null } });
      await expect(directory).rejects.toThrow();
      expect(get).toHaveBeenCalledTimes(2);
      expect(opening).toHaveBeenCalledTimes(1);
    } finally { sub.unsubscribe(); unknown.unsubscribe(); }
  });

  it('withdraws the title on denial before the next directory page and never resurrects it', async () => {
    const tail = new Subject<unknown>();
    const { service, get } = harness(vi.fn()
      .mockReturnValueOnce(of({ status: 200, data: { items: [summary], nextCursor: 'more' } }))
      .mockReturnValueOnce(tail)
      .mockReturnValueOnce(throwError(() => new HttpErrorResponse({ status: 403 }))));
    const directory = service.load();
    await vi.waitFor(() => expect(get).toHaveBeenCalledTimes(2));
    const opening = vi.fn(), update = vi.fn();
    const sub = service.linkedLayout('device_a', opening).subscribe(update);
    try {
      expect(opening).toHaveBeenCalledTimes(1);
      expect(update).not.toHaveBeenCalled();
      await expect(service.detail(source)).rejects.toMatchObject({ status: 403 });
      expect(update).toHaveBeenLastCalledWith(undefined);
      tail.next({ status: 200, data: { items: [], nextCursor: null } });
      expect(await directory).toEqual([]);
      expect(opening).toHaveBeenCalledTimes(1);
      expect(get).toHaveBeenCalledTimes(3);
    } finally { sub.unsubscribe(); }
  });

  it('starts only the first linked read with a scoped display projection and never demotes a live editor on refresh', async () => {
    const first = new Subject<unknown>(), refresh = new Subject<unknown>();
    const { service, get } = harness(vi.fn().mockReturnValueOnce(of({ status: 200, data: full }))
      .mockReturnValueOnce(page([summary])).mockReturnValueOnce(first)
      .mockReturnValueOnce(page([summary])).mockReturnValueOnce(refresh));
    await service.detail(source);
    await service.load();
    const update = vi.fn(), opening = vi.fn();
    const sub = service.linkedLayout('device_a', opening).subscribe(update);
    try {
      expect(update).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        previewOnly: true, logicalDeviceId: 'device_a', snapshot: expect.objectContaining({ disabled: true }),
      }));
      expect(JSON.stringify(update.mock.lastCall)).not.toMatch(/private-|sensitive|secret-value/);
      expect(opening).not.toHaveBeenCalled();
      first.next({ status: 200, data: full });
      await vi.waitFor(() => expect(update).toHaveBeenLastCalledWith(full));
      await service.load();
      expect(update).toHaveBeenCalledTimes(2);
      expect(update).toHaveBeenLastCalledWith(full);
      expect(get).toHaveBeenCalledTimes(5);
      refresh.next({ status: 200, data: full });
      await vi.waitFor(() => expect(update).toHaveBeenCalledTimes(3));
    } finally { sub.unsubscribe(); }
  });

  it('never borrows a display from another account, target or an ambiguous link on entry', async () => {
    const seed = harness(vi.fn().mockReturnValue(of({ status: 200, data: full })));
    await seed.service.detail(source);
    const other = harness(vi.fn().mockReturnValueOnce(page([summary])).mockReturnValueOnce(new Subject()));
    other.data.auth.uuid = 'other-owner';
    await other.service.load();
    const update = vi.fn(), opening = vi.fn();
    const sub = other.service.linkedLayout('device_a', opening).subscribe(update);
    expect(opening).toHaveBeenCalledExactlyOnceWith(summary);
    expect(update).not.toHaveBeenCalled();
    sub.unsubscribe();

    const { service, get } = harness(vi.fn().mockReturnValueOnce(page([summary, { ...summary, sourceId: 'b'.repeat(24) }])));
    await service.load();
    const ambiguous = service.linkedLayout('device_a', opening).subscribe(update);
    expect(update).toHaveBeenCalledExactlyOnceWith(undefined);
    expect(get).toHaveBeenCalledOnce();
    ambiguous.unsubscribe();
    service.records.next([{ ...summary, logicalDeviceId: 'device_b' }]);
    get.mockReturnValueOnce(new Subject());
    const reassigned = service.linkedLayout('device_b', opening).subscribe(update);
    expect(update).toHaveBeenCalledOnce();
    expect(opening.mock.lastCall?.[0].logicalDeviceId).toBe('device_b');
    reassigned.unsubscribe();
  });

  it('does not restart or grant an enrollment read over a concurrent list completion', async () => {
    const slow = new Subject<unknown>();
    const { service } = harness(vi.fn().mockReturnValueOnce(page([source])).mockReturnValueOnce(slow)
      .mockReturnValueOnce(page([source])));
    await service.load();
    const enrolling = service.enrollmentSource({ get: (p: keyof typeof source) => source[p] } as any, 'key');
    await service.load();
    slow.next({ status: 200, data: { ...full, logicalDeviceId: null } });
    await expect(enrolling).rejects.toThrow('资料已更新');
  });

  it.each(['removed', 'disabled', 'reassigned', 'denied'])('withdraws a pending layout on a %s inventory', async reason => {
    await harness(vi.fn().mockReturnValue(of({ status: 200, data: full }))).service.detail(source);
    const list = new Subject<unknown>(), live = new Subject<unknown>();
    const { service } = harness(vi.fn().mockReturnValueOnce(list).mockReturnValueOnce(live));
    const invalid = vi.fn();
    service.displayInvalidated.subscribe(invalid);
    const loading = service.load();
    expect(service.cachedLayout(source)?.previewOnly).toBe(true);
    const detail = service.detail(source, true);
    if (reason === 'denied') list.error(new HttpErrorResponse({ status: 403 }));
    else list.next({ status: 200, data: { items: reason === 'removed' ? [] : [reason === 'disabled'
      ? { ...summary, snapshot: { ...summary.snapshot, disabled: true } }
      : { ...summary, logicalDeviceId: 'device_b' }], nextCursor: null } });
    await loading.catch(() => undefined);
    expect(invalid).toHaveBeenCalledWith(reason === 'denied' ? null : expect.objectContaining({ sourceId: source.sourceId }));
    expect(service.cachedLayout(source)).toBeUndefined();
    live.next({ status: 200, data: full });
    await expect(detail).rejects.toThrow('资料已更新');
    expect(service.cachedLayout(source)).toBeUndefined();
  });

  it('does not borrow the new binding preview for an earlier interrupted display', async () => {
    const slow = new Subject<unknown>();
    const { service } = harness(vi.fn().mockReturnValueOnce(slow)
      .mockReturnValueOnce(of({ status: 200, data: full })));
    const old = service.detail(source, true);
    await service.detail(source);
    slow.error(new HttpErrorResponse({ status: 0 }));
    await expect(old).rejects.toMatchObject({ status: 0 });
    expect(service.cachedLayout(source)?.logicalDeviceId).toBe('device_a');
  });

  it.each([401, 403, 404])('retires only the rejected source immediately and from a late page (%s)', async status => {
    const other = { ...source, sourceCollection: 'diy_devices' as const };
    const old = new Subject<unknown>();
    const { service } = harness(vi.fn().mockReturnValueOnce(page([source, other]))
      .mockReturnValueOnce(old).mockReturnValueOnce(throwError(() => new HttpErrorResponse({ status }))));
    await service.load();
    const pending = service.load();
    await expect(service.detail(source, true)).rejects.toMatchObject({ status });
    expect(service.records.value).toEqual([other]);
    old.next({ status: 200, data: { items: [other, source], nextCursor: null } });
    expect(await pending).toEqual([other]);
    expect(service.records.value).toEqual([other]);
    expect((await coldCards()).map(row => row.sourceCollection)).toEqual(['diy_devices']);
  });

  it('keeps untouched cold layouts and their pending detail while an incremental receipt replaces another source', async () => {
    const other = { ...full, sourceId: 'b'.repeat(24), logicalDeviceId: null };
    const seed = harness(vi.fn().mockReturnValueOnce(of({ status: 200, data: full }))
      .mockReturnValueOnce(of({ status: 200, data: other }))).service;
    await seed.detail(source);
    await seed.detail(other);
    const oldList = new Subject<unknown>(), delayed = new Subject<unknown>();
    const get = vi.fn().mockReturnValueOnce(oldList).mockReturnValueOnce(delayed);
    const replacement = { ...summary, logicalDeviceId: 'device_new' };
    const post = vi.fn().mockReturnValue(of({ status: 200, data: { results: [
      { record: replacement }, { record: other, code: 'skipped' },
    ] } }));
    const service = new LegacyImportService({ get, post } as any, harness().data as any);
    const invalidate = vi.fn();
    service.displayInvalidated.subscribe(invalidate);
    const listing = service.load();
    expect(service.records.value).toHaveLength(2);
    const pending = service.detail(other, true);
    await service.sync('fixture', 0);
    expect(service.cachedLayout(other)?.previewOnly).toBe(true);
    expect(service.cachedLayout(source)).toBeUndefined();
    expect(invalidate).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sourceId: source.sourceId }));
    oldList.next({ status: 200, data: { items: [summary], nextCursor: null } });
    await listing;
    expect(service.records.value).toContainEqual(replacement);
    delayed.next({ status: 200, data: other });
    await expect(pending).resolves.toEqual(other);
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('withdraws an enabled home tile when its new detail has been disabled during a list refresh', async () => {
    const late = new Subject<unknown>();
    const disabled = { ...full, snapshot: { ...full.snapshot, disabled: true } };
    const { service } = harness(vi.fn().mockReturnValueOnce(page([summary]))
      .mockReturnValueOnce(late).mockReturnValueOnce(of({ status: 200, data: disabled })));
    await service.load();
    const loading = service.load();
    await expect(service.detail(source, true)).resolves.toEqual(disabled);
    expect(service.records.value).toEqual([]);
    late.next({ status: 200, data: { items: [summary], nextCursor: null } });
    expect(await loading).toEqual([]);
    expect(service.cachedLayout(source)).toBeUndefined();
  });

  it('retires a listed association if a display GET contradicts it instead of offering a key', async () => {
    const { service } = harness(vi.fn().mockReturnValueOnce(page([summary]))
      .mockReturnValueOnce(of({ status: 200, data: { ...full, logicalDeviceId: null } })));
    await service.load();
    const invalidate = vi.fn();
    service.displayInvalidated.subscribe(invalidate);
    await expect(service.detail(source, true)).rejects.toThrow('资料已更新');
    expect(service.records.value).toEqual([]);
    expect(service.cachedLayout(source)).toBeUndefined();
    expect(invalidate).toHaveBeenCalledOnce();
  });

  it('does not resurrect a denied directory card through an older in-flight list', async () => {
    const slow = new Subject<unknown>();
    const { service } = harness(vi.fn().mockReturnValueOnce(page([source])).mockReturnValueOnce(slow)
      .mockReturnValueOnce(throwError(() => new HttpErrorResponse({ status: 403 }))));
    await service.load();
    const pending = service.load();
    await expect(service.detail(source)).rejects.toMatchObject({ status: 403 });
    slow.next({ status: 200, data: { items: [source], nextCursor: null } });
    await pending;
    expect(await coldCards()).toEqual([]);
  });

  it('allows an offline display after restart, never an enrollment, and resumes normal detail reads', async () => {
    const cold = harness(vi.fn().mockReturnValue(of({ status: 200, data: full })));
    await cold.service.detail(source);
    const encoded = localStorage.getItem(previewKey(cold.data.auth, API.ACCOUNT.LEGACY_IMPORTS)!);
    expect(encoded).toContain('客厅');
    expect(encoded).not.toMatch(/sensitive|private-|private\.invalid|secret-value/);
    const { service, get } = harness(vi.fn().mockImplementation(offline));
    await expect(service.load()).rejects.toMatchObject({ httpStatus: 503 });
    expect(service.records.value[0].snapshot.layout?.data).toBeUndefined();
    const view = vi.fn();
    const sub = service.linkedLayout('device_a').subscribe(view);
    await vi.waitFor(() => expect(view).toHaveBeenLastCalledWith(expect.objectContaining({ previewOnly: true })));
    const cached = await service.detail(source, true);
    expect(readOriginalDocument(cached.snapshot.layout)?.dashboard[0]).toMatchObject({ key: 'lamp', t0: '客厅' });
    expect(canUseLegacySource(cached, 'key')).toBe(false);
    expect(canUseLegacySource({ ...cached, logicalDeviceId: 'ble_existing' }, 'ble')).toBe(false);
    await expect(service.enrollmentSource({ get: (p: keyof typeof source) => source[p] } as any, 'key'))
      .rejects.toMatchObject({ httpStatus: 503 });
    get.mockReturnValueOnce(page([summary])).mockReturnValueOnce(of({ status: 200, data: full }));
    await service.load();
    await vi.waitFor(() => expect(view).toHaveBeenLastCalledWith(full));
    sub.unsubscribe();
  });

  it('preserves divided 2.0 captions on a cold offline open without treating paths or binding keys as labels', async () => {
    const dashboard = [
      { type: 'btn', key: 'pump', tex: '水泵 // Pump 2', t0: '文本1', t1: '打开//关闭', mode: 1, ico: 'foo//bar' },
      { type: 'tex', key: 'sensors', tex: '温度(°C) // 湿度(%)', tex1: '室内//室外' },
      { type: 'tab', key: 'a//b', t0: '灯//private.invalid', t1: '图片 //private', t2: 'https://private.invalid',
        t3: '说明//private%2Etest', t4: '温度//private/path' },
    ];
    const record = { ...summary, snapshot: { ...summary.snapshot, layout: { format: 'layouter', data: { dashboard } } } };
    const online = harness(vi.fn().mockReturnValue(of({ status: 200, data: record })));
    await online.service.detail(source);
    const key = previewKey(online.data.auth, API.ACCOUNT.LEGACY_IMPORTS)!;
    expect(localStorage.getItem(key)).not.toMatch(/private|foo\/\/bar|a\/\/b/);
    const cold = harness(vi.fn().mockImplementation(offline));
    const preview = await cold.service.detail(source, true);
    expect(preview.previewOnly).toBe(true);
    const restored = readOriginalDocument(preview.snapshot.layout)!.dashboard;
    expect(restored[0]).toMatchObject({ key: 'pump', t0: '水泵 // Pump 2', t1: '打开//关闭' });
    expect(restored[1]).toMatchObject({ tex: '温度(°C) // 湿度(%)', tex1: '室内//室外' });
    expect(restored[2].key).toBe('');
  });

  it('keeps later 2.0 tab slots on a cold offline open without restoring cleared labels or live selections', async () => {
    const dashboard = [
      { type: 'tab', key: 'mode', tex2: '通风', tex3: '浇水 // Pump', tex4: '全部',
        icon1: 'fal fa-lightbulb', icon3: 'fal fa-bolt', icon4: 'fal fa-power-off', val: '11111' },
      { type: 'tab', key: 'other', t2: '', tex2: '已清空', ico4: '', icon4: 'fal fa-lock',
        tex3: 'https://private.invalid', icon2: '//private.invalid', tex4: 0 },
      { type: 'num', key: 'temp', tex3: '非选项', icon2: 'fal fa-lock' },
    ];
    const record = { ...summary, snapshot: { ...summary.snapshot, layout: { format: 'layouter', data: { dashboard } } } };
    const online = harness(vi.fn().mockReturnValue(of({ status: 200, data: record })));
    await online.service.detail(source);
    const key = previewKey(online.data.auth, API.ACCOUNT.LEGACY_IMPORTS)!;
    expect(localStorage.getItem(key)).not.toMatch(/已清空|非选项|fa-lock|private|11111/);
    const cold = harness(vi.fn().mockImplementation(offline));
    const preview = await cold.service.detail(source, true);
    expect(preview.previewOnly).toBe(true);
    const restored = readOriginalDocument(preview.snapshot.layout)!.dashboard;
    expect(restored[0]).toMatchObject({ t2: '通风', t3: '浇水 // Pump', t4: '全部',
      ico1: 'fal fa-lightbulb', ico3: 'fal fa-bolt', ico4: 'fal fa-power-off' });
    expect(restored[1]).toMatchObject({ t2: '', ico4: '', t4: 0 });
    expect(restored[0]['val']).toBeUndefined();
  });

  it('keeps the bundled skin and tile typography on a cold offline open without caching arbitrary settings', async () => {
    const background = { img: 'assets/img/bg/4.jpg', isFull: false };
    const label = { type: 'tex', key: 'mode', bg: 2, size: 14, col: '#222', tex: '工作模式', tex1: '手动' };
    const data = {
      config: { headerStyle: 'dark', background: { ...background, secret: 'private' }, token: 'private' },
      dashboard: [{ ...label, val: 'private', icon: '//private.invalid/icon.png' }],
    };
    const record = { ...summary, snapshot: { ...summary.snapshot, mode: 'ble',
      display: { image: 'plant2.png', url: 'https://private.invalid/never-copy' }, layout: { format: 'layouter', data } } };
    const online = harness(vi.fn().mockReturnValue(of({ status: 200, data: record })));
    await online.service.detail(source);
    const key = previewKey(online.data.auth, API.ACCOUNT.LEGACY_IMPORTS)!;
    expect(localStorage.getItem(key)).not.toContain('private');
    const cold = harness(vi.fn().mockImplementation(offline));
    const cached = await cold.service.detail(source, true);
    const doc = readOriginalDocument(cached.snapshot.layout)!;
    expect(cached.previewOnly).toBe(true);
    expect(cached.snapshot.display).toEqual({ image: 'plant2' });
    expect(cached.snapshot.mode).toBe('ble');
    expect(doc.config).toEqual({ headerStyle: 'dark', headerColor: 'transparent', background });
    expect(doc.dashboard[0]).toMatchObject(label);

    // Reapply the display allowlist even when reading old or modified storage.
    const stored = JSON.parse(localStorage.getItem(key)!);
    stored[0].snapshot.layout.data.config.background.img = 'https://private.invalid/untrusted.jpg';
    stored[0].snapshot.display.image = 'https://private.invalid/untrusted.png';
    stored[0].snapshot.mode = 'not-a-mode';
    localStorage.setItem(key, JSON.stringify(stored));
    const checked = await cold.service.detail(source, true);
    expect(readOriginalDocument(checked.snapshot.layout)?.config).toEqual(originalSkin());
    expect(checked.snapshot.display?.['image']).not.toContain('private');
    expect(checked.snapshot.mode).toBeUndefined();
  });

  it('refreshes only the offline card summary when a list update keeps the same import and binding', async () => {
    const { service, get, data } = harness(vi.fn().mockImplementation(offline));
    get.mockReturnValueOnce(of({ status: 200, data: full }));
    await service.detail(source);
    const key = previewKey(data.auth, API.ACCOUNT.LEGACY_IMPORTS)!;
    const before = JSON.parse(localStorage.getItem(key)!)[0].snapshot.layout;
    const other = previewKey({ uuid: 'other' }, API.ACCOUNT.LEGACY_IMPORTS)!;
    localStorage.setItem(other, 'unrelated');
    get.mockReturnValueOnce(page([{ ...summary, snapshot: {
      ...summary.snapshot, displayName: '阳台', display: { image: 'plant2.png', url: 'https://private.invalid' },
      mode: 'ble', parameters: { password: 'private-secret' }, deviceMac: 'private-mac',
    } }]));
    await service.load();
    const cold = harness(vi.fn().mockImplementation(offline));
    await expect(cold.service.load()).rejects.toMatchObject({ httpStatus: 503 });
    expect(cold.service.records.value[0]).toMatchObject({ previewOnly: true, logicalDeviceId: 'device_a',
      snapshot: { displayName: '阳台', disabled: true, display: { image: 'plant2' }, mode: 'ble' } });
    const cached = await cold.service.detail(source, true);
    expect(cached.snapshot.layout).toEqual(before);
    expect(canUseLegacySource(cached, 'ble')).toBe(false);
    expect(localStorage.getItem(key)).not.toContain('private');
    expect(localStorage.getItem(other)).toBe('unrelated');
  });

  it('retires stale BLE and artwork without accepting inventory data as a new cached layout', async () => {
    const { service, get, data } = harness(vi.fn().mockImplementation(offline));
    get.mockReturnValueOnce(of({ status: 200, data: { ...full,
      snapshot: { ...full.snapshot, mode: 'ble', display: { image: 'plant1' } } } }));
    await service.detail(source);
    get.mockReturnValueOnce(page([{ ...summary, snapshot: { ...summary.snapshot, mode: 'wifi',
      display: { image: 'https://private.invalid' }, layout: { format: 'layouter',
        data: { dashboard: [{ type: 'btn', key: 'swapped', t0: 'private' }] } } } }]));
    await service.load();
    const cached = await service.detail(source, true);
    expect(cached.snapshot.mode).toBeUndefined();
    expect(cached.snapshot.display).toEqual({ image: 'ownlight' });
    expect(readOriginalDocument(cached.snapshot.layout)?.dashboard[0]).toMatchObject({ key: 'lamp', t0: '客厅' });
    expect(localStorage.getItem(previewKey(data.auth, API.ACCOUNT.LEGACY_IMPORTS)!)).not.toContain('private');
  });

  it.each([425, 429])('keeps a read-only layout through a temporary identity response (%i), never as an enrollment', async httpStatus => {
    const warm = harness(vi.fn().mockReturnValueOnce(page([summary])).mockReturnValueOnce(of({ status: 200, data: full })));
    await warm.service.load();
    await warm.service.detail(source);
    // The gateway uses the same code for all upstream 4xx, including a later denial.
    const failure = (status: number) => throwError(() => new GatewayHttpError({
      httpStatus: status, code: 'AUTH_TOKEN_INVALID', message: 'test',
    }));
    const { service, get } = harness(vi.fn().mockImplementation(() => failure(httpStatus)));
    const invalidated = vi.fn();
    service.displayInvalidated.subscribe(invalidated);
    await expect(service.load()).rejects.toMatchObject({ httpStatus });
    expect(service.directoryIncomplete).toBe(true);
    expect(service.records.value).toMatchObject([{ previewOnly: true, logicalDeviceId: summary.logicalDeviceId }]);
    const preview = await service.detail(source, true);
    expect(preview).toMatchObject({ previewOnly: true, snapshot: { disabled: true } });
    expect(readOriginalDocument(preview.snapshot.layout)?.dashboard[0]).toMatchObject({ key: 'lamp', t0: '客厅' });
    await expect(service.enrollmentSource({ get: (key: keyof typeof source) => source[key] } as any, 'key'))
      .rejects.toMatchObject({ httpStatus });
    expect(invalidated).not.toHaveBeenCalled();
    expect(service.cachedLayout(source)).toBeDefined();
    get.mockReturnValueOnce(failure(403));
    await expect(service.detail(source, true)).rejects.toMatchObject({ httpStatus: 403 });
    expect(service.cachedLayout(source)).toBeUndefined();
    expect(service.records.value).toEqual([]);
    expect(invalidated).toHaveBeenCalledOnce();
  });

  it('does not reuse a preview across a target change, account, server or access denial', async () => {
    const { service, get, data } = harness(vi.fn().mockImplementation(offline));
    const seed = async () => {
      get.mockReturnValueOnce(of({ status: 200, data: full }));
      await service.detail(source);
    };
    await seed();
    data.auth.uuid = 'another';
    await expect(service.detail(source, true)).rejects.toThrow();
    data.auth.uuid = 'test-owner';
    const original = API.ACCOUNT.LEGACY_IMPORTS;
    try {
      Object.assign(API.ACCOUNT, { LEGACY_IMPORTS: 'https://other.invalid/v2' });
      await expect(service.detail(source, true)).rejects.toThrow();
    } finally { Object.assign(API.ACCOUNT, { LEGACY_IMPORTS: original }); }
    get.mockReturnValueOnce(page([{ ...summary, logicalDeviceId: 'other' }]));
    await service.load();
    await expect(service.detail(source, true)).rejects.toThrow();
    for (const status of [401, 403, 404]) {
      await seed();
      get.mockReturnValueOnce(throwError(() => new HttpErrorResponse({ status })));
      await expect(service.detail(source, true)).rejects.toMatchObject({ status });
      await expect(service.detail(source, true)).rejects.toThrow();
    }
  });

  it('does not repopulate the preview after unlinking while a detail response is on the way', async () => {
    const late = new Subject<unknown>();
    const { service } = harness(vi.fn().mockReturnValueOnce(late).mockReturnValueOnce(page([])).mockImplementation(offline));
    const pending = service.detail(source);
    await service.load();
    late.next({ status: 200, data: full });
    await expect(pending).rejects.toThrow('资料已更新');
    await expect(service.detail(source, true)).rejects.toThrow();
  });

  it('retires a disabled or replaced binding before its detail arrives', async () => {
    const disabled = { ...summary, snapshot: { ...summary.snapshot, disabled: true } };
    const next = { ...summary, sourceId: 'b'.repeat(24) };
    const slow = new Subject<unknown>();
    const get = vi.fn().mockReturnValueOnce(page([summary])).mockReturnValueOnce(of({ status: 200, data: full }))
      .mockReturnValueOnce(page([disabled])).mockReturnValueOnce(slow)
      .mockReturnValueOnce(page([next])).mockReturnValueOnce(new Subject());
    const { service } = harness(get);
    await service.load();
    const update = vi.fn();
    const sub = service.linkedLayout('device_a').subscribe(update);
    await vi.waitFor(() => expect(update).toHaveBeenLastCalledWith(full));
    await service.load();
    expect(update).toHaveBeenLastCalledWith(disabled);
    slow.next({ status: 200, data: full });
    await vi.waitFor(() => expect(update).toHaveBeenCalledTimes(3));
    expect(update.mock.lastCall?.[0].snapshot.disabled).toBe(true);
    await service.load();
    expect(update).toHaveBeenLastCalledWith(next);
    sub.unsubscribe();
  });

  it('rejects a delayed successful enrollment read superseded by access denial', async () => {
    const late = new Subject<unknown>();
    const { service } = harness(vi.fn().mockReturnValueOnce(late)
      .mockReturnValueOnce(throwError(() => new HttpErrorResponse({ status: 403 }))));
    const pending = service.enrollmentSource({ get: (p: keyof typeof source) => source[p] } as any, 'key');
    await expect(service.detail(source)).rejects.toMatchObject({ status: 403 });
    late.next({ status: 200, data: full });
    await expect(pending).rejects.toThrow('资料已更新');
  });

  it('does not let stale detail override an explicit disablement from the directory', async () => {
    const disabled = { ...summary, snapshot: { ...summary.snapshot, disabled: true } };
    const { service, get } = harness(vi.fn().mockReturnValueOnce(page([disabled]))
      .mockReturnValue(of({ status: 200, data: full })));
    await service.load();
    expect((await service.detail(source, true)).snapshot.disabled).toBe(true);
    await expect(service.enrollmentSource({ get: (p: keyof typeof source) => source[p] } as any, 'key')).rejects.toThrow();
    get.mockImplementation(offline);
    await expect(service.detail(source, true)).rejects.toThrow();
  });

  it('coalesces concurrent display reads for one device without sharing an enrollment grant', async () => {
    const late = new Subject<unknown>();
    const { service, get } = harness(vi.fn().mockReturnValueOnce(late).mockImplementation(offline));
    const a = service.detail(source, true), b = service.detail(source, true);
    expect(get).toHaveBeenCalledOnce();
    late.next({ status: 200, data: full });
    await expect(Promise.all([a, b])).resolves.toEqual([full, full]);
    await expect(service.detail(source)).rejects.toThrow();
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('refreshes an initially empty directory directly after import and discards a late empty page', async () => {
    const late = new Subject<unknown>();
    const get = vi.fn().mockReturnValueOnce(page([])).mockReturnValueOnce(late)
      .mockReturnValueOnce(page([summary])).mockReturnValue(of({ status: 200, data: full }));
    const post = vi.fn().mockReturnValue(of({ status: 200, data: { results: [{ record: summary }] } }));
    const { data } = harness();
    const service = new LegacyImportService({ get, post } as any, data as any);
    await service.load();
    const old = service.load();
    await service.sync('fixture', 0);
    late.next({ status: 200, data: { items: [], nextCursor: null } });
    expect(await old).toEqual([summary]);
    const update = vi.fn();
    const sub = service.linkedLayout('device_a').subscribe(update);
    await vi.waitFor(() => expect(update).toHaveBeenLastCalledWith(full));
    expect(get.mock.calls.filter(([url]) => url === API.ACCOUNT.LEGACY_IMPORTS)).toHaveLength(3);
    sub.unsubscribe();
  });

  it('binds pending reads and preview authorization to the actual account even without an epoch change', async () => {
    const late = new Subject<unknown>();
    const get = vi.fn().mockReturnValueOnce(late).mockReturnValueOnce(page([summary]));
    const { data } = harness();
    const service = new LegacyImportService({ get, post: () => late } as any, data as any);
    data.auth.uuid = '';
    const old = service.load();
    const authorization = service.preview({ phone: 'sample', password: 'fixture' });
    data.auth.uuid = 'confirmed';
    data.authDataChanged.next();
    expect(await service.load()).toEqual([summary]);
    late.next({ status: 200, data: { items: [], nextCursor: null } });
    await expect(old).rejects.toThrow('登录账号已改变');
    await expect(authorization).rejects.toThrow('登录账号已改变');
    expect(service.records.value).toEqual([summary]);
  });

  it('clears the display projection on sign-out and never persists a disabled snapshot', async () => {
    const { service, get, data } = harness(vi.fn().mockReturnValueOnce(of({ status: 200, data: full })).mockImplementation(offline));
    await service.detail(source);
    const key = previewKey(data.auth, API.ACCOUNT.LEGACY_IMPORTS)!;
    expect(localStorage.getItem(key)).toContain('客厅');
    data.sessionEpoch++;
    data.auth = null as any;
    data.authDataChanged.next();
    expect(localStorage.getItem(key)).toBeNull();
    data.auth = { accessToken: 'next', uuid: 'test-owner' };
    data.sessionEpoch++;
    data.authDataChanged.next();
    get.mockReturnValueOnce(of({ status: 200, data: { ...full, snapshot: { ...full.snapshot, disabled: true } } }));
    expect((await service.detail(source)).snapshot.disabled).toBe(true);
    await expect(service.detail(source, true)).rejects.toThrow();
  });

  it('does not label display settings as a broken layout or accept a malformed eligibility note', () => {
    const pref = { ...source, snapshot: { ...source.snapshot, layout: { format: 'none' },
      issues: [{ path: 'config.customName', code: 'UNSAFE_OR_INVALID_FIELD' }] } };
    expect(hasLegacyLayout(pref)).toBe(false);
    expect(canUseLegacySource(pref, 'key')).toBe(true);
    pref.snapshot.issues[0].path = 'config.layouter';
    expect(hasLegacyLayout(pref)).toBe(true);
    pref.snapshot.issues = [null as any];
    expect(hasLegacyLayout(pref)).toBe(false);
    expect(canUseLegacySource(pref, 'key')).toBe(false);
  });
  it('reads only the linked detail and leaves the original layout out of the list cache', async () => {
    const summary = { ...source, logicalDeviceId: 'device_a', snapshot: { ...source.snapshot, layout: { format: 'layouter' } } };
    const detail = { ...summary, snapshot: { ...summary.snapshot, layout: { format: 'layouter', data: { dashboard: [
      { type: 'tex', key: 'missing-key', t0: '标题' },
    ] } } } };
    const get = vi.fn().mockReturnValueOnce(of({ status: 200, data: { items: [source, summary], nextCursor: null } }))
      .mockReturnValueOnce(of({ status: 200, data: detail }));
    const { service } = harness(get);
    const update = vi.fn();
    const sub = service.linkedLayout('device_a').subscribe(update);
    await vi.waitFor(() => expect(update).toHaveBeenLastCalledWith(detail));
    expect(get).toHaveBeenCalledTimes(2);
    expect(get.mock.calls[1][0]).toBe(API.ACCOUNT.LEGACY_IMPORTS + '/devices/' + source.sourceId);
    expect(service.records.value[0].snapshot.layout?.data).toBeUndefined();
    sub.unsubscribe();
  });

  it('drops the late layout on unlink and a mismatched logical target', async () => {
    const summary = { ...source, logicalDeviceId: 'device_a', snapshot: { ...source.snapshot, layout: { format: 'dashboard' } } };
    const late = new Subject<unknown>();
    const get = vi.fn().mockReturnValueOnce(of({ status: 200, data: { items: [summary], nextCursor: null } }))
      .mockReturnValueOnce(late).mockReturnValueOnce(of({ status: 200, data: { ...summary, logicalDeviceId: 'device_b' } }));
    const { service } = harness(get);
    await service.load();
    const update = vi.fn();
    const sub = service.linkedLayout('device_a').subscribe(update);
    service.records.next([]);
    late.next({ status: 200, data: summary });
    service.records.next([summary]);
    await vi.waitFor(() => expect(update).toHaveBeenCalledTimes(2));
    expect(update.mock.calls.every(([record]) => record === undefined)).toBe(true);
    sub.unsubscribe();
  });

  it('loads all source pages, deduplicates records and marks the routes as authenticated', async () => {
    const get = vi.fn()
      .mockReturnValueOnce(of({ status: 200, data: { items: [source], nextCursor: 'next' } }))
      .mockReturnValueOnce(of({ status: 200, data: { items: [source], nextCursor: null } }));
    const { service } = harness(get);
    await expect(service.load()).resolves.toEqual([source]);
    expect(get.mock.calls[1][1]).toEqual({ params: { cursor: 'next' } });
    expect(isGatewayUrl(API.ACCOUNT.LEGACY_IMPORTS + '/preview')).toBe(true);
  });

  it('refuses old-account credentials over a cleartext LAN, while permitting a local development gateway', async () => {
    const post = vi.fn(() => of({ status: 200, data: {} }));
    const data = { auth: { accessToken: 'test' }, sessionEpoch: 1, authDataChanged: new Subject<void>() };
    const service = new LegacyImportService({ post } as any, data as any);
    const endpoint = API.ACCOUNT.LEGACY_IMPORTS;
    const input = { phone: 'example', password: 'fixture' };
    try {
      Object.assign(API.ACCOUNT, { LEGACY_IMPORTS: 'http://192.168.0.195/api/v2/account/legacy-imports' });
      await expect(service.preview(input)).rejects.toThrow('HTTPS');
      expect(post).not.toHaveBeenCalled();
      Object.assign(API.ACCOUNT, { LEGACY_IMPORTS: 'http://127.0.0.1:17000/api/v2/account/legacy-imports' });
      await service.preview(input);
      expect(post).toHaveBeenCalledWith(API.ACCOUNT.LEGACY_IMPORTS + '/preview', input);
    } finally {
      Object.assign(API.ACCOUNT, { LEGACY_IMPORTS: endpoint });
    }
  });

  it('keeps safely saved blocked records whose device name was omitted', async () => {
    const blocked = { ...source, snapshot: { displayName: 'Needs review', issues: [{ path: 'device.deviceName', code: 'UNSAFE_OR_INVALID_FIELD' }] } };
    const { service } = harness(vi.fn(() => of({ status: 200, data: { items: [blocked], nextCursor: null } })));
    await expect(service.load()).resolves.toEqual([blocked]);
  });

  it('blocks cloud creation for a disabled device but allows the existing BLE registration to be checked', async () => {
    const record = { ...source, logicalDeviceId: 'ble_existing', snapshot: { displayName: 'Lamp', disabled: true } };
    const { service } = harness(vi.fn(() => of({ status: 200, data: record })));
    const params = { get: (key: keyof typeof source) => source[key] } as any;
    await expect(service.enrollmentSource(params, 'key')).rejects.toThrow();
    await expect(service.enrollmentSource(params, 'ble')).resolves.toEqual(record);
  });

  const cloudId = 'device_11111111-1111-4111-8111-111111111111';
  const bleId = 'ble_AQEBAQEBAQEBAQEBAQEBAQ';
  const params = { get: (key: keyof typeof source) => source[key] } as any;

  it.each(['key', 'ble'] as const)('keeps the confirmed %s source across a stale directory and temporary outage', async method => {
    const id = method === 'key' ? cloudId : bleId;
    const another = { ...source, sourceCollection: 'diy_devices' as const };
    const old = new Subject<unknown>();
    const detail = { ...full, logicalDeviceId: null };
    const get = vi.fn().mockReturnValueOnce(page([source, another]))
      .mockReturnValueOnce(old).mockReturnValueOnce(of({ status: 200, data: detail }))
      .mockReturnValueOnce(offline());
    const { service, data } = harness(get);
    await service.load();
    const pending = service.load();
    const selected = await service.enrollmentSource(params, method);
    const invalidate = vi.fn();
    service.displayInvalidated.subscribe(invalidate);
    service.confirmEnrollment(selected, id);
    expect(invalidate).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sourceId: source.sourceId }));
    const linked = { ...source, logicalDeviceId: id };
    expect(service.records.value).toEqual([linked, another]);
    old.next({ status: 200, data: { items: [], nextCursor: null } });
    expect(await pending).toEqual([linked, another]);
    await expect(service.load()).rejects.toThrow();
    expect(service.records.value).toEqual([expect.objectContaining({ sourceCollection: source.sourceCollection, sourceId: source.sourceId, logicalDeviceId: id, previewOnly: true }), another]);
    expect(canUseLegacySource(service.records.value[0], method)).toBe(false);
    const encoded = localStorage.getItem(previewKey(data.auth, API.ACCOUNT.LEGACY_IMPORTS)!);
    expect(encoded).toContain(id);
    expect(encoded).not.toMatch(/sensitive|private-|secret-value/);
  });

  it('updates the ID without promoting a preview when a list outage precedes the receipt', async () => {
    const detail = { ...full, logicalDeviceId: null };
    const { service } = harness(vi.fn().mockReturnValueOnce(page([source]))
      .mockReturnValueOnce(of({ status: 200, data: detail })).mockReturnValueOnce(offline())
      .mockReturnValueOnce(offline()));
    await service.load();
    const selected = await service.enrollmentSource(params, 'key');
    await expect(service.load()).rejects.toThrow();
    expect(service.records.value[0].previewOnly).toBe(true);
    service.confirmEnrollment(selected, cloudId);
    expect(service.records.value[0]).toMatchObject({ previewOnly: true, logicalDeviceId: cloudId });
    await expect(service.load()).rejects.toThrow();
    expect(service.records.value[0]).toMatchObject({ previewOnly: true, logicalDeviceId: cloudId });
    expect(canUseLegacySource(service.records.value[0], 'key')).toBe(false);
  });

  it('keeps a linked blank source as a minimal read-only reference and retires it on a later list', async () => {
    const row = { ...source, logicalDeviceId: cloudId, snapshot: { ...source.snapshot, layout: { format: 'none' },
      parameters: { hidden: 'sensitive' }, deviceMac: 'private-mac' } };
    const { service, data } = harness(vi.fn().mockReturnValueOnce(page([row])).mockReturnValueOnce(page([])));
    await service.load();
    const restored = await coldCards();
    expect(restored).toHaveLength(1);
    expect(restored[0]).toMatchObject({ logicalDeviceId: cloudId, previewOnly: true,
      snapshot: { disabled: true, displayName: 'Lamp', layout: { format: 'none' } } });
    expect(canUseLegacySource(restored[0], 'key')).toBe(false);
    expect(service.cachedLayout(row)).toBeUndefined();
    const key = previewKey(data.auth, API.ACCOUNT.LEGACY_IMPORTS)!;
    expect(localStorage.getItem(key + 'blank-links:1')).not.toMatch(/old-id|sensitive|private-mac/);
    await service.load();
    expect(await coldCards()).toEqual([]);
  });

  it('retains the blank reference immediately after enrollment and after opening device information', async () => {
    const row = { ...source, snapshot: { ...source.snapshot, layout: { format: 'none' } } };
    const get = vi.fn().mockReturnValueOnce(page([row]))
      .mockReturnValueOnce(of({ status: 200, data: row }))
      .mockReturnValueOnce(of({ status: 200, data: { ...row, logicalDeviceId: cloudId } }))
      .mockReturnValueOnce(throwError(() => new HttpErrorResponse({ status: 403 })));
    const { service } = harness(get);
    await service.load();
    service.confirmEnrollment(await service.enrollmentSource(params, 'key'), cloudId);
    const matches = [{ logicalDeviceId: cloudId, previewOnly: true, snapshot: { disabled: true } }];
    expect(await coldCards()).toMatchObject(matches);
    await service.detail(source);
    expect(await coldCards()).toMatchObject(matches);
    await expect(service.detail(source)).rejects.toThrow();
    expect(await coldCards()).toEqual([]);
  });

  it('forgets an old offline blank association on a partial rebind to a new source', async () => {
    const row = { ...source, logicalDeviceId: cloudId, snapshot: { ...source.snapshot, layout: { format: 'none' } } };
    const next = { ...row, sourceId: 'b'.repeat(24) };
    const get = vi.fn().mockReturnValueOnce(page([row]));
    const post = vi.fn().mockReturnValue(of({ status: 200, data: { results: [{ record: next }] } }));
    const { data } = harness();
    const service = new LegacyImportService({ get, post } as any, data as any);
    await service.load();
    expect(await coldCards()).toHaveLength(1);
    await service.sync('fixture', 0);
    expect(await coldCards()).toEqual([]);
  });

  it('prioritizes saved linked boards beyond twelve blank sources without evicting pending cards', async () => {
    const links = Array.from({ length: 13 }, (_, i) => ({
      ...source, sourceId: i.toString(16).padStart(24, '0'),
      logicalDeviceId: 'device_11111111-1111-4111-8111-' + String(i).padStart(12, '0'),
      snapshot: { ...source.snapshot, layout: { format: 'none' } },
    }));
    const last = links[12];
    const { data, service } = harness(vi.fn().mockReturnValueOnce(page([...links, source])));
    const base = originalDraftKey(last, data.auth)!;
    localStorage.setItem(originalLinkedBlankDraftKey(base, last.logicalDeviceId), 'presence only');
    await service.load();
    expect((await coldCards()).map(r => r.sourceId)).toEqual([source.sourceId, last.sourceId]);
  });

  it('does not remember ambiguous, damaged or disabled blank associations', async () => {
    const row = { ...source, logicalDeviceId: cloudId, snapshot: { ...source.snapshot, layout: { format: 'none' } } };
    for (const rows of [
      [row, { ...row, sourceId: 'b'.repeat(24) }],
      [{ ...row, snapshot: { ...row.snapshot, issues: [{ path: 'config.layout', code: 'invalid' }] } }],
      [{ ...row, snapshot: { ...row.snapshot, disabled: true } }],
    ]) {
      const { service } = harness(vi.fn().mockReturnValueOnce(page(rows)));
      await service.load();
      expect(await coldCards()).toEqual([]);
    }
  });

  it('keeps a linked summary without a cached layout only until an authoritative list arrives', async () => {
    const get = vi.fn().mockReturnValueOnce(page([source]))
      .mockReturnValueOnce(of({ status: 200, data: source })).mockReturnValueOnce(offline())
      .mockReturnValueOnce(page([]));
    const { service } = harness(get);
    await service.load();
    const selected = await service.enrollmentSource(params, 'key');
    service.confirmEnrollment(selected, cloudId);
    await expect(service.load()).rejects.toThrow();
    expect(service.records.value).toEqual([{ ...source, logicalDeviceId: cloudId }]);
    await service.load();
    service.confirmEnrollment(selected, cloudId);
    expect(service.records.value).toEqual([]);
  });

  it.each(['account', 'session', 'retired', 'changed', 'disabled', 'wrong type', 'bad ID', 'copy', 'preview'])(
    'never replaces a source using a stale or foreign receipt (%s)', async kind => {
      const { data, service } = harness(vi.fn().mockReturnValueOnce(page([source]))
        .mockReturnValueOnce(of({ status: 200, data: source })));
      await service.load();
      const selected = await service.enrollmentSource(params, 'key');
      if (kind === 'account') data.auth.uuid = 'other';
      if (kind === 'session') data.sessionEpoch++;
      if (kind === 'retired') service.records.next([]);
      if (kind === 'changed') service.records.next([summary]);
      if (kind === 'disabled') service.records.next([{ ...source, snapshot: { ...source.snapshot, disabled: true } }]);
      if (kind === 'preview') service.records.next([{ ...source, previewOnly: true }]);
      const before = service.records.value;
      service.confirmEnrollment(kind === 'copy' ? { ...selected } : selected,
        kind === 'wrong type' ? bleId : kind === 'bad ID' ? 'device_/other' : cloudId);
      expect(service.records.value).toBe(before);
    });

  it('loads a new registration association after enrollment and clears it on sign out', async () => {
    const linked = { ...source, logicalDeviceId: 'device_a' };
    const get = vi.fn()
      .mockReturnValueOnce(of({ status: 200, data: { items: [source], nextCursor: null } }))
      .mockReturnValueOnce(of({ status: 200, data: source }))
      .mockReturnValueOnce(of({ status: 200, data: { items: [linked], nextCursor: null } }));
    const { data, service } = harness(get);
    await service.load();
    await service.enrollmentSource({ get: (key: keyof typeof source) => source[key] } as any, 'key');
    const update = vi.fn();
    const subscription = service.linkedTo('device_a').subscribe(update);
    await vi.waitFor(() => expect(update).toHaveBeenLastCalledWith(linked));
    data.sessionEpoch++;
    data.authDataChanged.next();
    expect(update).toHaveBeenLastCalledWith(undefined);
    subscription.unsubscribe();
  });

  it('does not publish another account response after a session change', async () => {
    const response = new Subject<unknown>();
    const { data, service } = harness(vi.fn(() => response));
    const pending = service.load();
    data.sessionEpoch += 1;
    data.authDataChanged.next();
    response.next({ status: 200, data: { items: [source], nextCursor: null } });
    await expect(pending).rejects.toThrow('登录账号已改变');
    expect(service.records.value).toEqual([]);
  });

  it('rejects repeated cursors without publishing a partially read list', async () => {
    const { service } = harness(vi.fn(() => of({ status: 200, data: { items: [source], nextCursor: 'repeat' } })));
    await expect(service.load()).rejects.toThrow('分页未完成');
    expect(service.records.value).toEqual([]);
  });
});


describe('legacy interrupted continuation is session-only and single-use', () => {
  const preview = () => ({ authorization: 'synthetic-continuation', items: [], issues: [],
    nextPage: null, previewComplete: true, total: 2, expiresAt: Date.now() + 60_000 });
  const receipt = (nextOffset: number | null = 1) => ({ results: [], nextOffset,
    summary: { total: 2, processed: 1, saved: 1, failed: 0, incomplete: 0, complete: nextOffset === null },
    expiresAt: Date.now() + 60_000 });
  beforeEach(() => { localStorage.setItem('service-region', 'China'); vi.useFakeTimers(); vi.setSystemTime(new Date('2030-01-01T00:00:00Z')); });
  afterEach(() => { vi.useRealTimers(); localStorage.clear(); vi.restoreAllMocks(); });

  it('takes the same-session continuation once without modifying the formal inventory or reading HTTP', () => {
    const f = harness(); const p = preview(), r = receipt();
    const inventory = f.service.records.value;
    const names = new Map([['devices/a', 'Lamp']]);
    f.service.rememberInterrupted(p, r, names);
    names.clear();
    expect(f.service.takeInterrupted()).toEqual({ preview: p, receipt: r, names: new Map([['devices/a', 'Lamp']]) });
    expect(f.service.takeInterrupted()).toBeUndefined();
    expect(f.service.records.value).toBe(inventory);
    expect(f.get).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('clears explicitly and replaces an earlier continuation instead of retaining two', () => {
    const f = harness(); f.service.rememberInterrupted(preview());
    const next = { ...preview(), authorization: 'second-synthetic' };
    f.service.rememberInterrupted(next);
    expect(vi.getTimerCount()).toBe(1);
    expect(f.service.takeInterrupted()?.preview.authorization).toBe(next.authorization);
    f.service.rememberInterrupted(preview()); f.service.clearInterrupted();
    expect(f.service.takeInterrupted()).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['epoch', 'account', 'logout', 'region'] as const)('rejects continuation after %s changes', change => {
    const f = harness(); f.service.rememberInterrupted(preview());
    if (change === 'epoch') f.data.sessionEpoch++;
    if (change === 'account') f.data.auth = { accessToken: 'other-test', uuid: 'other-owner' };
    if (change === 'logout') f.data.auth = { accessToken: '', uuid: '' };
    if (change === 'region') localStorage.setItem('service-region', 'Global');
    f.data.authDataChanged.next();
    expect(f.service.takeInterrupted()).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['expired', 'complete', 'empty-token'] as const)('does not remember %s work', mode => {
    const f = harness(), p = preview();
    if (mode === 'expired') p.expiresAt = Date.now();
    if (mode === 'empty-token') p.authorization = '';
    f.service.rememberInterrupted(p, mode === 'complete' ? receipt(null) : undefined);
    expect(f.service.takeInterrupted()).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('expires at the server deadline and caps longer retention at thirty minutes', () => {
    const f = harness(); f.service.rememberInterrupted(preview());
    vi.advanceTimersByTime(60_000);
    expect(f.service.takeInterrupted()).toBeUndefined();
    f.service.rememberInterrupted({ ...preview(), expiresAt: Date.now() + 60 * 60_000 });
    vi.advanceTimersByTime(30 * 60_000);
    expect(f.service.takeInterrupted()).toBeUndefined();
  });

  it('does not persist the authorization or restore it in another service instance', () => {
    const f = harness();
    const write = vi.spyOn(Storage.prototype, 'setItem');
    f.service.rememberInterrupted(preview(), receipt());
    expect(write).not.toHaveBeenCalled();
    expect(harness().service.takeInterrupted()).toBeUndefined();
    expect(f.service.takeInterrupted()?.preview.authorization).toBe('synthetic-continuation');
  });
});
