import { getServiceRegion, setServiceRegion } from '../../configs/service-region.config';
import type { LegacyImportRecord, LegacySource } from '../model/legacy-import.model';
import type { DataService } from './data.service';
import { LegacyDeviceThemeService } from './legacy-device-theme.service';
import { originalDraftKey, originalLinkedBlankDraftKey, originalPendingDraftKey, storeOriginalDraft } from '../../device/imported-layout/original-draft';

describe('LegacyDeviceThemeService', () => {
  const source: LegacySource = { sourceCollection: 'devices', sourceId: 'a'.repeat(24) };
  const values = new Map<string, string>();
  const storage = {
    getItem: vi.fn((key: string) => values.get(key) ?? null),
    setItem: vi.fn((key: string, value: string) => { values.set(key, value); }),
  };
  const data = { auth: { uuid: 'account-a', accessToken: 'private-test' } as { uuid: string; accessToken: string } | null };
  const service = () => new LegacyDeviceThemeService(data as unknown as DataService);

  beforeEach(() => {
    data.auth = { uuid: 'account-a', accessToken: 'private-test' };
    values.clear();
    vi.stubGlobal('localStorage', storage);
  });
  afterEach(() => vi.unstubAllGlobals());

  it('only recognizes an already saved, nonempty canvas for the current owner, source and linked device', () => {
    const id = 'device_11111111-1111-4111-8111-111111111111';
    const record = { ...source, logicalDeviceId: id, snapshot: { displayName: 'Lamp', layout: { format: 'none' } } };
    const cached = { ...record, previewOnly: true as const, snapshot: { ...record.snapshot, disabled: true } };
    const base = originalDraftKey(record, data.auth)!;
    const linked = originalLinkedBlankDraftKey(base, id);
    const pending = originalPendingDraftKey(base);
    const doc = { dashboard: [], config: {} };
    const item = { index: -1, widget: { type: 'tex', key: 'temp', x: 0, y: 0, cols: 4, rows: 2, lstyle: 0, t0: '室温' } };
    storeOriginalDraft(pending, doc, [item]);
    expect(service().hasLinkedCanvas(cached)).toBe(false);
    expect(values.has(linked)).toBe(false);
    storeOriginalDraft(linked, doc, [item]);
    expect(service().hasLinkedCanvas(record)).toBe(true);
    expect(service().hasLinkedCanvas(cached)).toBe(true);
    expect(service().hasLinkedCanvas({ ...record, snapshot: cached.snapshot })).toBe(false);
    expect(service().hasLinkedCanvas({ ...record, snapshot: { ...record.snapshot, issues: [{ code: 'damaged' }] } })).toBe(false);
    expect(service().hasLinkedCanvas({ ...cached, sourceId: 'b'.repeat(24) })).toBe(false);
    expect(service().hasLinkedCanvas({ ...cached, logicalDeviceId: 'another' })).toBe(false);
    data.auth!.uuid = 'account-b';
    expect(service().hasLinkedCanvas(cached)).toBe(false);
    data.auth!.uuid = 'account-a';
    values.set(linked, '{');
    expect(service().hasLinkedCanvas(cached)).toBe(false);
    expect(values.has(pending)).toBe(true);
  });

  it('only counts an explicit validated background as content on a linked board without widgets', () => {
    const id = 'device_11111111-1111-4111-8111-111111111111';
    const record = { ...source, logicalDeviceId: id, snapshot: { displayName: 'Lamp', layout: { format: 'none' } } };
    const cached = { ...record, previewOnly: true as const, snapshot: { ...record.snapshot, disabled: true } };
    const key = originalLinkedBlankDraftKey(originalDraftKey(record, data.auth)!, id);
    const doc = { dashboard: [], config: {} };
    const skin = { headerColor: 'transparent' as const, headerStyle: 'dark' as const,
      background: { img: 'assets/img/bg/f3.jpg', isFull: true } };
    const raw = storeOriginalDraft(key, doc, [], skin)!;
    expect(service().hasLinkedCanvas(record)).toBe(true);
    expect(service().hasLinkedCanvas(cached)).toBe(true);
    expect(service().hasLinkedCanvas({ ...cached, logicalDeviceId: 'another' })).toBe(false);
    const draft = JSON.parse(raw);
    for (const changed of [
      { ...draft, identity: 'other' }, { ...draft, skin: null }, { ...draft, background: skin.background },
      { ...draft, skin: { ...skin, extra: true } },
      { ...draft, skin: { ...skin, background: { ...skin.background, extra: true } } },
      { ...draft, skin: { ...skin, background: { ...skin.background, img: 'file:///bad.jpg' } } },
    ]) {
      values.set(key, JSON.stringify(changed));
      expect(service().hasLinkedCanvas(cached)).toBe(false);
    }
    storeOriginalDraft(key, doc, [], { headerColor: 'transparent', headerStyle: 'light',
      background: { img: '', isFull: false } });
    expect(service().hasLinkedCanvas(cached)).toBe(false);
  });

  it('defaults to 2.0 and reads the saved selection after registration, re-import and service recreation', () => {
    const record: LegacyImportRecord = { ...source, snapshot: { displayName: 'Private label' } };
    expect(service().read(record)).toBe('legacy');
    expect(service().save(record, 'modern')).toBe(true);
    const linked = { ...record, logicalDeviceId: 'device-other', snapshot: { displayName: 'New label' } };
    expect(service().read(linked)).toBe('modern');
    expect([...values.values()]).toEqual(['modern']);
    expect([...values.keys()].join()).not.toMatch(/Private label|private-test|device-other/);
    expect(service().save(linked, 'legacy')).toBe(true);
    expect(service().read(source)).toBe('legacy');
  });

  it('separates regions, accounts, collections and individual devices', () => {
    expect(service().save(source, 'modern')).toBe(true);
    expect(service().read({ ...source, sourceCollection: 'diy_devices' })).toBe('legacy');
    expect(service().read({ ...source, sourceId: 'b'.repeat(24) })).toBe('legacy');
    const original = getServiceRegion();
    setServiceRegion('Global');
    expect(service().read(source)).toBe('legacy');
    setServiceRegion(original);
    data.auth!.uuid = 'account-b';
    expect(service().read(source)).toBe('legacy');
    data.auth!.uuid = 'account-a';
    expect(service().read(source)).toBe('modern');
    data.auth = null;
    expect(service().read(source)).toBe('legacy');
    expect(service().save(source, 'modern')).toBe(false);
  });

  it('rejects invalid sources and values, and falls back safely on corrupt or unavailable storage', () => {
    expect(service().save({ ...source, sourceId: 'invalid' }, 'modern')).toBe(false);
    expect(service().save(source, 'unknown' as any)).toBe(false);
    expect(values.size).toBe(0);
    storage.setItem.mockImplementationOnce(() => undefined);
    expect(service().save(source, 'legacy')).toBe(false);
    storage.setItem.mockImplementationOnce(() => { throw new Error('quota'); });
    expect(service().save(source, 'modern')).toBe(false);
    expect(service().save(source, 'modern')).toBe(true);
    storage.getItem.mockImplementationOnce(() => { throw new Error('unavailable'); });
    expect(service().read(source)).toBe('legacy');
    for (const key of values.keys()) values.set(key, 'invalid');
    expect(service().read(source)).toBe('legacy');
  });
});
