import { getServiceRegion, setServiceRegion } from '../../configs/service-region.config';
import type { LegacyImportRecord, LegacySource } from '../model/legacy-import.model';
import type { DataService } from './data.service';
import { LegacyDeviceThemeService } from './legacy-device-theme.service';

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
