import { linkedPanelMode, savePanelMode, themeLinkEnabled } from './theme-link';
import { Injectable } from '@angular/core';
import { API } from '../../configs/api.config';
import { getServiceRegion } from '../../configs/service-region.config';
import { deviceV2AccountCacheScope, deviceV2AccountStoragePrefix } from '../device-v2/account-scope';
import { canStartLegacyCanvas, legacySource, type LegacyDeviceTheme, type LegacyImportRecord, type LegacySource } from '../model/legacy-import.model';
import { originalDraftKey, originalLinkedBlankDraftKey, restoreSavedBlankCanvas } from '../../device/imported-layout/original-draft';
import { DataService } from './data.service';

@Injectable({ providedIn: 'root' })
export class LegacyDeviceThemeService {
  constructor(private readonly data: DataService) {}

  /** A local view is not an edit grant. Never adopt a pending draft here. */
  hasLinkedCanvas(record: LegacyImportRecord): boolean {
    const { logicalDeviceId: id, snapshot } = record;
    if (!id || !this.data.auth?.accessToken || snapshot.layout?.format !== 'none'
      || snapshot.layout.data != null || (record.previewOnly ? !snapshot.disabled : !canStartLegacyCanvas(record))) return false;
    try {
      const base = originalDraftKey(record, this.data.auth);
      if (!base) return false;
      const raw = localStorage.getItem(originalLinkedBlankDraftKey(base, id));
      return !!raw && !!restoreSavedBlankCanvas(raw);
    } catch { return false; }
  }

  // Keep the original source identity across registration and re-import.
  // Never copy the snapshot, credentials or the current logical device ID.
  private key(source: LegacySource): string | undefined {
    const scope = deviceV2AccountCacheScope(this.data, API.BASE_URL);
    if (!scope) return undefined;
    const { sourceCollection, sourceId } = legacySource(source);
    const prefix = deviceV2AccountStoragePrefix('blinker:legacy-theme:1:', scope);
    return prefix + getServiceRegion() + ':' + sourceCollection + '/' + sourceId;
  }

  read(source: LegacySource): LegacyDeviceTheme {
    try {
      const key = this.key(source);
      const linked = key && linkedPanelMode(this.data, key);
      if (linked) return linked;
      return key && localStorage.getItem(key) === 'modern' ? 'modern' : 'legacy';
    } catch {
      return 'legacy';
    }
  }

  save(source: LegacySource, theme: LegacyDeviceTheme): boolean {
    if (theme !== 'legacy' && theme !== 'modern') return false;
    try {
      const key = this.key(source);
      if (!key) return false;
      return savePanelMode(this.data, key, theme);
    } catch {
      return false;
    }
  }

  /** Linked imports use the account palette. Only independent imports persist per-source choices. */
  saveBatch(sources: readonly LegacySource[], theme: LegacyDeviceTheme, applyHome: () => boolean): boolean {
    if (!this.data.auth?.accessToken || !sources.length || (theme !== 'legacy' && theme !== 'modern')) return false;
    const before = new Map<string, string | null>();
    const writes: string[] = [];
    try {
      const keys = new Set<string>();
      for (const source of sources) {
        const key = this.key(source);
        if (!key || keys.has(key)) return false;
        keys.add(key);
      }
      const linked = themeLinkEnabled(this.data);
      if (linked === undefined) return false;
      if (linked) return applyHome();
      for (const key of keys) before.set(key, localStorage.getItem(key));
      for (const [key, old] of before) {
        if (old === theme) continue;
        writes.push(key);
        localStorage.setItem(key, theme);
        if (localStorage.getItem(key) !== theme) throw new Error('THEME_STORE');
      }
      if (!applyHome()) throw new Error('HOME_THEME_STORE');
      return true;
    } catch {
      for (const key of writes.reverse()) {
        try {
          const original = before.get(key);
          if (original == null) localStorage.removeItem(key);
          else localStorage.setItem(key, original);
        } catch { /* Storage remains unavailable. The page keeps the batch for retry. */ }
      }
      return false;
    }
  }

  private nativeKey(logicalDeviceId: string): string | undefined {
    const scope = deviceV2AccountCacheScope(this.data, API.BASE_URL);
    return scope && logicalDeviceId.trim() ? deviceV2AccountStoragePrefix('blinker:native-device-theme:1:', scope)
      + getServiceRegion() + ':' + encodeURIComponent(logicalDeviceId) : undefined;
  }
  readNative(logicalDeviceId: string): LegacyDeviceTheme {
    try {
      const key = this.nativeKey(logicalDeviceId);
      const linked = key && linkedPanelMode(this.data, key);
      if (linked) return linked;
      return key && localStorage.getItem(key) === 'legacy' ? 'legacy' : 'modern';
    }
    catch { return 'modern'; }
  }
  saveNative(logicalDeviceId: string, theme: LegacyDeviceTheme): boolean {
    if (theme !== 'legacy' && theme !== 'modern') return false;
    try {
      const key = this.nativeKey(logicalDeviceId); if (!key) return false;
      return savePanelMode(this.data, key, theme);
    } catch { return false; }
  }
}
