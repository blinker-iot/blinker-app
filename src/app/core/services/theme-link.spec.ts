import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setServiceRegion } from '../../configs/service-region.config';
import { saveTheme, type AppTheme } from '../theme/theme';
import type { DataService } from './data.service';
import { homeCardStyle, saveHomeCardStyle } from './home-card-style';
import { LegacyDeviceThemeService } from './legacy-device-theme.service';
import { linkedDeviceDefault, ThemeLinkService } from './theme-link';

describe('local home and device theme linking', () => {
  const previousStyle = homeCardStyle();
  const values = new Map<string, string>();
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: vi.fn((key: string, value: string) => { values.set(key, value); }),
    removeItem: (key: string) => values.delete(key),
  };
  beforeEach(() => {
    values.clear();
    vi.stubGlobal('localStorage', storage);
    saveHomeCardStyle('modern');
    storage.setItem.mockClear();
  });
  afterEach(() => {
    saveHomeCardStyle(previousStyle);
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function setup() {
    const auth = { uuid: 'owner-a', accessToken: 'fixture' };
    const data = { auth } as unknown as DataService;
    const view = { theme: 'light' as AppTheme, setTheme: vi.fn((theme: AppTheme) => {
      view.theme = theme; saveTheme(theme);
    }) };
    const injector = { get: vi.fn(() => view) };
    const link = new ThemeLinkService(data, injector as never);
    return { auth, data, link, view, injector };
  }

  it('leaves old preferences untouched until an explicit choice and restores both when unlinked', () => {
    const { data, link, injector } = setup();
    const preferences = new LegacyDeviceThemeService(data);
    const source = { sourceCollection: 'devices' as const, sourceId: 'a'.repeat(24) };
    expect(preferences.save(source, 'modern')).toBe(true);
    expect(preferences.saveNative('lamp', 'legacy')).toBe(true);
    storage.setItem.mockClear();
    expect(link.enabled()).toBe(true);
    expect(linkedDeviceDefault(data)).toBeUndefined();
    expect(preferences.read(source)).toBe('modern');
    expect(preferences.readNative('lamp')).toBe('legacy');
    expect(storage.setItem).not.toHaveBeenCalled();
    expect(injector.get).not.toHaveBeenCalled();

    expect(link.selectHome('classic', 'light')).toBe(true);
    expect(link.deviceDefault()).toBe('legacy');
    expect(preferences.read(source)).toBe('legacy');
    expect(link.selectHome('modern', 'dark')).toBe(true);
    expect(link.deviceDefault()).toBe('dark');
    expect(preferences.readNative('lamp')).toBe('modern');
    expect(link.setEnabled(false)).toBe(true);
    expect(link.deviceDefault()).toBeUndefined();
    expect(preferences.read(source)).toBe('modern');
    expect(preferences.readNative('lamp')).toBe('legacy');
    expect(link.selectDevice('legacy')).toBe(false);
    expect(homeCardStyle()).toBe('modern');
    expect(link.selectHome('classic', 'dark')).toBe(true);
    expect(preferences.read(source)).toBe('modern');
    expect(link.setEnabled(true)).toBe(true);
    expect(link.deviceDefault()).toBeUndefined();
  });

  it('retains independently confirmed panels until the next linked choice without changing the palette or other accounts', () => {
    const { auth, data, link } = setup();
    const choices = new LegacyDeviceThemeService(data);
    const source = { sourceCollection: 'devices' as const, sourceId: 'a'.repeat(24) };
    expect(choices.save(source, 'modern')).toBe(true);
    expect(link.selectDevice('electronic')).toBe(true);
    expect(choices.saveNative('strip', 'legacy')).toBe(true);
    expect(choices.save(source, 'legacy')).toBe(true);
    expect(choices.readNative('strip')).toBe('legacy');
    expect(choices.readNative('other')).toBe('modern');
    expect(choices.read(source)).toBe('legacy');
    expect(link.deviceDefault()).toBe('electronic');
    expect(homeCardStyle()).toBe('modern');
    auth.uuid = 'another-owner';
    expect(choices.readNative('strip')).toBe('modern');
    auth.uuid = 'owner-a';
    expect(choices.saveNative('strip', 'modern')).toBe(true);
    expect(choices.readNative('strip')).toBe('modern');
    expect(choices.read(source)).toBe('legacy');
    expect(link.selectDevice('electronic')).toBe(true);
    expect(choices.read(source)).toBe('modern');
    expect(link.setEnabled(false)).toBe(true);
    expect(choices.read(source)).toBe('modern');
    expect(choices.readNative('strip')).toBe('modern');
  });

  it('preserves the linked palette and other panel choices when an individual save runs out of space', () => {
    const { data, link } = setup();
    const choices = new LegacyDeviceThemeService(data);
    expect(link.selectDevice('legacy')).toBe(true);
    expect(choices.saveNative('kept', 'modern')).toBe(true);
    const before = new Map(values);
    storage.setItem.mockImplementationOnce(() => { throw new Error('quota'); });
    expect(choices.saveNative('second', 'modern')).toBe(false);
    expect(values).toEqual(before);
    expect(choices.readNative('kept')).toBe('modern');
    expect(choices.readNative('second')).toBe('legacy');
    expect(homeCardStyle()).toBe('classic');
    expect(link.deviceDefault()).toBe('legacy');
  });

  it('uses the actual panel luminance and preserves the current brightness for a classic home', () => {
    const { link, view } = setup();
    for (const [device, style, theme] of [
      ['electronic', 'modern', 'dark'], ['legacy', 'classic', 'dark'],
      ['natural', 'modern', 'light'], ['dark', 'modern', 'dark'],
    ] as const) {
      expect(link.selectDevice(device)).toBe(true);
      expect(link.deviceDefault()).toBe(device);
      expect(homeCardStyle()).toBe(style);
      expect(view.theme).toBe(theme);
    }
    expect(view.setTheme.mock.calls).toEqual([['dark'], ['light'], ['dark']]);
  });

  it('links the whole account on an explicit import unless independent mode is selected', () => {
    const { link, view } = setup();
    expect(link.applyImport('legacy')).toBe(true);
    expect(homeCardStyle()).toBe('classic');
    expect(link.deviceDefault()).toBe('legacy');
    link.selectDevice('electronic');
    expect(link.applyImport('modern')).toBe(true);
    expect(homeCardStyle()).toBe('modern');
    expect(view.theme).toBe('light');
    expect(link.deviceDefault()).toBe('natural');
    link.setEnabled(false);
    expect(link.applyImport('legacy')).toBe(true);
    expect(homeCardStyle()).toBe('classic');
    expect(link.enabled()).toBe(false);
    expect(link.deviceDefault()).toBeUndefined();
  });

  it('does not reuse a theme selection across accounts, regions or signed-out sessions', () => {
    const { auth, link } = setup();
    link.selectDevice('dark');
    auth.uuid = 'owner-b';
    expect(link.deviceDefault()).toBeUndefined();
    link.setEnabled(false);
    auth.uuid = 'owner-a';
    expect(link.deviceDefault()).toBe('dark');
    setServiceRegion('Global');
    expect(link.deviceDefault()).toBeUndefined();
    expect(link.enabled()).toBe(true);
    setServiceRegion('China');
    expect(link.deviceDefault()).toBe('dark');
    auth.accessToken = '';
    storage.setItem.mockClear();
    expect(link.available()).toBe(false);
    expect(link.deviceDefault()).toBeUndefined();
    expect(link.applyImport('legacy')).toBe(false);
    expect(link.selectDevice('natural')).toBe(false);
    expect(storage.setItem).not.toHaveBeenCalled();
  });

  it('restores the existing home and palette if a linked selection cannot be persisted', () => {
    const { link, view } = setup();
    expect(link.selectDevice('legacy')).toBe(true);
    storage.setItem.mockImplementationOnce((key, value) => { values.set(key, value); })
      .mockImplementationOnce((key, value) => { values.set(key, value); })
      .mockImplementationOnce(() => { throw new Error('quota'); });
    expect(link.selectDevice('dark')).toBe(false);
    expect(link.deviceDefault()).toBe('legacy');
    expect(homeCardStyle()).toBe('classic');
    expect(view.theme).toBe('light');
    vi.stubGlobal('localStorage', { getItem() { throw new Error('private mode'); } });
    expect(link.available()).toBe(false);
    expect(link.enabled()).toBe(false);
    expect(link.deviceDefault()).toBeUndefined();
  });
});
