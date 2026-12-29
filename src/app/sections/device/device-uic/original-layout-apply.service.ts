import { Injectable } from '@angular/core';
import { getServiceRegion } from '../../../configs/service-region.config';
import { deviceV2AccountCacheScope, deviceV2AccountStoragePrefix } from '../../../core/device-v2/account-scope';
import type { DeviceUiEndpoint } from '../../../core/device-v2/device-ui.port';
import type { BlinkerDevice } from '../../../core/model/device.model';
import { canStartLegacyCanvas, hasLegacyLayout, legacySource, type LegacySource } from '../../../core/model/legacy-import.model';
import { DataService } from '../../../core/services/data.service';
import { captureAuthSessionScope, isAuthSessionScopeCurrent } from '../../../core/services/auth-session-scope';
import { cloudConsole, DeviceConsoleService, installedConsoleRevision } from '../../../core/services/device-console.service';
import { LegacyDeviceThemeService } from '../../../core/services/legacy-device-theme.service';
import { LegacyImportService } from '../../../core/services/legacy-import.service';
import { sameSource } from '../../../core/services/legacy-layout-preview';
import { linkedPanelMode } from '../../../core/services/theme-link';
import { isOriginalEditing } from './original-layout-editing';
import { readDevicePanelMode } from '../../../device/device-panel-mode';
import { originalSkin, readOriginalDocument, type OriginalSkin } from '../../../device/imported-layout/imported-document';
import { originalField } from '../../../device/imported-layout/original-binding';
import { originalAiDraft } from '../../../device/imported-layout/original-ai-layout';
import { parseOriginalLayoutPaste } from '../../../device/imported-layout/original-layout-paste';
import {
  originalDraftKey, originalLinkedBlankDraftKey, originalPendingDraftKey,
  pastedDraftEntry, restoreOriginalDraft, restoreOriginalSkin, storeOriginalDraft,
  type DraftEntry, type OriginalLayoutContext,
} from '../../../device/imported-layout/original-draft';

export interface OriginalLayoutApplication {
  replacing: boolean;
  readonly skin: OriginalSkin;
  confirm(entries: DraftEntry[], fields: readonly DeviceUiEndpoint[]): boolean;
}

export interface TemplateApplication {
  readonly replacing: boolean;
  confirm(): Promise<boolean>;
}

// Only bundled, public layouts may enter the template flow. Check the original
// tree before projecting the fields the local editor can persist.
export function readTemplateLayout(zipson: string) {
  const parsed = parseOriginalLayoutPaste(zipson);
  if (!parsed.document.dashboard.length) throw new Error('EMPTY_TEMPLATE');
  JSON.parse(parsed.json, (name, value) => {
    if (/^(authkey|devicekey|auth|accessToken|refreshToken|token|password|secret|credentials|ssid)$/i.test(name)) {
      throw new Error('PRIVATE_TEMPLATE_FIELD');
    }
    return value;
  });
  return parsed.document;
}

/** A saved local edit exists, but its contents or source no longer match. */
export class OriginalLayoutDraftError extends Error {}

// Display defaults cannot prove a write: an unreadable imported theme displays
// as legacy. Check the persisted choice for this account and panel instead.
function storedLegacyPanel(data: DataService, id: string, source?: LegacySource): boolean {
  const { authority, region } = captureAuthSessionScope();
  const account = deviceV2AccountCacheScope(data, authority);
  if (!account) return false;
  const prefix = (name: string) => deviceV2AccountStoragePrefix(name, account) + region;
  const panel = source
    ? prefix('blinker:legacy-theme:1:') + ':' + source.sourceCollection + '/' + source.sourceId
    : prefix('blinker:native-device-theme:1:') + ':' + encodeURIComponent(id);
  const link = localStorage.getItem(prefix('blinker:theme-link:1:'));
  return link === null || link === 'on' || link === 'off'
    ? localStorage.getItem(panel) === 'legacy'
    : linkedPanelMode(data, panel) === 'legacy';
}

@Injectable({ providedIn: 'root' })
export class OriginalLayoutApplyService {
  constructor(private readonly data: DataService, private readonly imports: LegacyImportService,
    private readonly themes: LegacyDeviceThemeService, private readonly consoles?: DeviceConsoleService) {}

  // Called only after the modern layout and component mode have both been
  // accepted. The original editor draft and its background stay untouched.
  async selectModern(device: BlinkerDevice, current: () => boolean): Promise<boolean> {
    try {
      const id = device.deviceName, epoch = this.data.sessionEpoch, account = this.data.auth?.uuid;
      const region = getServiceRegion();
      const owned = () => current() && !!account && this.data.auth?.uuid === account && !!this.data.auth.accessToken
        && this.data.isAuthCommitted && epoch === this.data.sessionEpoch && region === getServiceRegion()
        && this.data.device?.dict?.[id] === device && device.deviceName === id && device.config.mode === 'bbp2'
        && !device.config.isShared && !device.config.isPreview && !device.config.disabled
        && device.config.canEditConsole !== false && readDevicePanelMode(device) === 'normal' && !isOriginalEditing(id);
      if (!owned()) return false;
      const inventory = this.imports.records.value;
      const rows = inventory.some(row => row.logicalDeviceId === id && !row.previewOnly)
        ? inventory : await this.imports.load();
      const matches = rows.filter(row => row.logicalDeviceId === id);
      if (!owned() || rows !== this.imports.records.value || matches.length > 1
        || matches[0]?.previewOnly || matches[0]?.snapshot.disabled) return false;
      return matches[0] ? this.themes.save(matches[0], 'modern') : this.themes.saveNative(id, 'modern');
    } catch {
      // A local preference failure must not prompt a duplicate Console save.
      return false;
    }
  }

  async prepare(device: BlinkerDevice): Promise<OriginalLayoutApplication | undefined> {
    const target = await this.destination(device);
    if (!target) return;
    let consumed = false;
    return {
      replacing: target.replacing,
      skin: { ...target.skin, background: { ...target.skin.background } },
      confirm: (entries, fields) => {
        if (consumed) return false;
        consumed = true;
        const keys = new Set(entries.map(entry => entry.widget.key));
        if (!entries.length || keys.size !== entries.length ||
          entries.some(entry => entry.index !== -1 || !originalField(entry.widget, fields))) return false;
        return target.save(originalAiDraft(entries, fields), target.skin);
      },
    };
  }

  // The original editor belongs to an owner even if a share allows modern Console edits.
  templateTarget(device?: BlinkerDevice): boolean {
    const id = device?.deviceName;
    return !!id && this.data.isAuthCommitted && !!this.data.auth?.uuid && !!this.data.auth.accessToken
      && this.data.deviceLoadError.value === null && this.data.device.list.includes(id)
      && this.data.device.dict[id] === device && device.id === id && !!device.tenantId
      && device.config.mode === 'bbp2' && device.config.disabled === false && device.config.isShared === false
      && !device.config.isPreview && device.config.canEditConsole === true
      && (!device.config.component || ['DeviceV2', 'Layouter2Component', 'Layouter2'].includes(device.config.component))
      && readDevicePanelMode(device) === 'normal' && !isOriginalEditing(id);
  }

  async prepareTemplate(device: BlinkerDevice, zipson: string, active: () => boolean): Promise<TemplateApplication | undefined> {
    const scope = captureAuthSessionScope(), epoch = this.data.sessionEpoch, user = this.data.auth?.uuid;
    const id = device.deviceName, tenant = device.tenantId, cloud = cloudConsole(device);
    const current = () => active() && isAuthSessionScopeCurrent(scope) && this.data.sessionEpoch === epoch
      && this.data.auth?.uuid === user && device.deviceName === id && device.tenantId === tenant
      && cloudConsole(device) === cloud && this.templateTarget(device);
    if (!current()) return;
    const document = readTemplateLayout(zipson);
    const entries = document.dashboard.map(pastedDraftEntry);
    const skin = originalSkin(document);
    const canWrite = async (expected?: number) => {
      if (!cloud) return current();
      const record = await this.consoles?.get(id);
      return current() && record?.logicalDeviceId === id && record.capabilities.canRead === true
        && record.capabilities.canEditConsole === true && record.defaultMode === 'normal'
        && record.uiConfig.panelMode !== 'custom' && record.availableModes.includes('normal')
        && record.revision >= (installedConsoleRevision(device) ?? 0)
        && (expected === undefined || record.revision === expected) ? record.revision : false;
    };
    const revision = await canWrite();
    if (revision === false || !current()) return;
    const target = await this.destination(device);
    if (!target || !current()) return;
    let consumed = false;
    return {
      replacing: target.replacing,
      confirm: async () => {
        if (consumed || !current()) return false;
        consumed = true;
        // Recheck after the human confirmation. This is a local 2.0 board,
        // never a PUT of the device's separate 3.0 Console.
        if (typeof revision === 'number' && await canWrite(revision) === false) return false;
        return current() && target.save(entries, skin, current);
      },
    };
  }

  // Resolve the actual editor's source before offering to replace its local
  // layout. A missing or ambiguous directory response isn't a native device.
  private async destination(device: BlinkerDevice) {
    const id = device.deviceName, epoch = this.data.sessionEpoch, account = this.data.auth?.uuid;
    const region = getServiceRegion();
    const owned = () => !!id && !!account && this.data.auth?.uuid === account && !!this.data.auth.accessToken
      && this.data.isAuthCommitted && this.data.sessionEpoch === epoch && getServiceRegion() === region
      && this.data.device?.dict?.[id] === device && device.deviceName === id && device.config.mode === 'bbp2'
      && !device.config.isShared && !device.config.isPreview && !device.config.disabled
      && device.config.canEditConsole !== false && readDevicePanelMode(device) === 'normal'
      && !isOriginalEditing(id);
    if (!owned()) return;
    const rows = await this.imports.load();
    const matches = rows.filter(row => row.logicalDeviceId === id);
    const source = matches[0];
    const identity = source && legacySource(source);
    const current = () => owned() && rows === this.imports.records.value
      && (!source || (sameSource(identity, source) && source.logicalDeviceId === id
        && !source.previewOnly && !source.snapshot.disabled));
    if (!current() || matches.length > 1) return;
    let record: OriginalLayoutContext;
    if (source) {
      record = hasLegacyLayout(source) ? await this.imports.detail(source) : source;
      if (!current() || !sameSource(source, record) || record.logicalDeviceId !== id
        || record.previewOnly || record.snapshot.disabled) return;
    } else {
      record = { kind: 'native-device' as const, logicalDeviceId: id, snapshot: { displayName: device.config.customName } };
    }
    const original = readOriginalDocument(record.snapshot.layout);
    if (!original && source && (hasLegacyLayout(source) || !('kind' in record) && hasLegacyLayout(record))) return;
    const baseline = original ?? { dashboard: [], config: {} };
    const base = originalDraftKey(record, this.data.auth);
    if (!base) return;
    const blank = source && !original ? source : undefined;
    const key = blank ? originalLinkedBlankDraftKey(base, id) : base;
    const previous = localStorage.getItem(key);
    // The modern theme may have kept the old editor from opening after enrollment.
    // Preview the pending board in place. Cancel must not move or discard it.
    const pendingKey = blank && previous === null ? originalPendingDraftKey(base) : undefined;
    const pending = pendingKey ? localStorage.getItem(pendingKey) : null;
    if (pending !== null && (!blank || !canStartLegacyCanvas(blank))) return;
    const existing = previous ?? pending;
    // Reading the skin also checks the saved board and its source identity.
    // Only pre-skin edits may omit it. Never replace an unreadable draft or
    // silently fall back to a plain background when a saved one is invalid.
    const savedSkin = existing !== null ? restoreOriginalSkin(existing, baseline) : undefined;
    if (existing !== null && !savedSkin &&
        (!restoreOriginalDraft(existing, baseline) || Object.prototype.hasOwnProperty.call(JSON.parse(existing), 'skin'))) {
      throw new OriginalLayoutDraftError();
    }
    const skin = savedSkin ?? originalSkin(baseline);
    return {
      replacing: existing !== null || !!baseline.dashboard.length,
      skin,
      save: (entries: DraftEntry[], appearance: OriginalSkin, templateCurrent?: () => boolean) => {
        if (!current() || originalDraftKey(record, this.data.auth) !== base
          || localStorage.getItem(key) !== previous
          || (pendingKey && localStorage.getItem(pendingKey) !== pending)
          || (pending !== null && (!blank || !canStartLegacyCanvas(blank)))) return false;
        // The preview may outlive another editor's save. Compare the whole
        // serialized board, including the background and widget properties.
        const written = storeOriginalDraft(key, baseline, entries, appearance, previous);
        if (written === undefined) return false;
        let themeSaved = false;
        try {
          const raw = localStorage.getItem(key);
          if (raw !== written) return false;
          const restored = restoreOriginalDraft(raw, baseline);
          if (!restored || restored.length !== entries.length ||
            restored.some((entry, i) => entry.widget.key !== entries[i].widget.key)) return false;
          themeSaved = source ? this.themes.save(source, 'legacy') : this.themes.saveNative(id, 'legacy');
          if (!themeSaved) return false;
          try {
            if (localStorage.getItem(key) !== written) return false;
          } catch (error) {
            // Only a template's final read may be retried. Never repeat a
            // write, retry a mismatch, or discard a pending copy on doubt.
            if (!templateCurrent) throw error;
            try {
              if (localStorage.getItem(key) !== written || !templateCurrent() || !current()
                || !storedLegacyPanel(this.data, id, identity)) return false;
            } catch { return false; }
          }
          if (pendingKey && pending !== null) {
            try {
              if (localStorage.getItem(pendingKey) === pending) localStorage.removeItem(pendingKey);
            } catch { /* The new board and theme are committed. Keep the pending copy on storage errors. */ }
          }
          return true;
        } finally {
          // A failed theme change may undo our own write only. Preserve any
          // subsequent replacement or deletion made from another page.
          if (!themeSaved && localStorage.getItem(key) === written) {
            if (previous === null) localStorage.removeItem(key);
            else localStorage.setItem(key, previous);
          }
        }
      },
    };
  }
}
