import { Injectable } from '@angular/core';
import { API } from '../../configs/api.config';
import { getServiceRegion } from '../../configs/service-region.config';
import { deviceV2AccountCacheScope, deviceV2AccountStoragePrefix } from '../device-v2/account-scope';
import { canStartLegacyCanvas, legacySource, type LegacyDeviceTheme, type LegacyImportRecord, type LegacySource } from '../model/legacy-import.model';
import { originalDraftKey, originalLinkedBlankDraftKey, restoreOriginalDraft } from '../../device/imported-layout/original-draft';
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
      return !!raw && !!restoreOriginalDraft(raw, { dashboard: [], config: {} })?.length;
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
      localStorage.setItem(key, theme);
      return localStorage.getItem(key) === theme;
    } catch {
      return false;
    }
  }

  private nativeKey(logicalDeviceId: string): string | undefined {
    const scope = deviceV2AccountCacheScope(this.data, API.BASE_URL);
    return scope && logicalDeviceId.trim() ? deviceV2AccountStoragePrefix('blinker:native-device-theme:1:', scope)
      + getServiceRegion() + ':' + encodeURIComponent(logicalDeviceId) : undefined;
  }
  readNative(logicalDeviceId: string): LegacyDeviceTheme {
    try { const key = this.nativeKey(logicalDeviceId); return key && localStorage.getItem(key) === 'legacy' ? 'legacy' : 'modern'; }
    catch { return 'modern'; }
  }
  saveNative(logicalDeviceId: string, theme: LegacyDeviceTheme): boolean {
    if (theme !== 'legacy' && theme !== 'modern') return false;
    try {
      const key = this.nativeKey(logicalDeviceId); if (!key) return false;
      localStorage.setItem(key, theme); return localStorage.getItem(key) === theme;
    } catch { return false; }
  }
}
