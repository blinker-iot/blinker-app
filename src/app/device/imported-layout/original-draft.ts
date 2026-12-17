import { API } from '../../configs/api.config';
import { deviceV2AccountCacheScope, deviceV2AccountStoragePrefix } from '../../core/device-v2/account-scope';
import type { LegacyImportRecord } from '../../core/model/legacy-import.model';
import { legacySource } from '../../core/model/legacy-import.model';
import { readOriginalDocument, type OriginalDocument, type OriginalWidget } from './imported-document';

export function originalDraftKey(record: LegacyImportRecord, auth: { uuid?: string } | null): string | undefined {
  const scope = deviceV2AccountCacheScope({ auth }, API.ACCOUNT.LEGACY_IMPORTS);
  if (!scope) return undefined;
  const source = legacySource(record);
  return deviceV2AccountStoragePrefix('blinker:original-layout:1:', scope)
    + source.sourceCollection + ':' + source.sourceId;
}

// Never duplicate account / device parameters, external URLs or control payloads
// in the local edit. Rehydrate them from the authenticated original on each visit.
const editable = ['x', 'y', 'cols', 'rows', 'lstyle', 'key', 't0', 't1', 'ico', 'clr',
  'size', 'align', 'uni', 'min', 'max', 'step', 'mode', 'inputMode', 'bg'] as const;
export type DraftEntry = { index: number; widget: OriginalWidget };
export const entriesOf = (doc: OriginalDocument): DraftEntry[] =>
  doc.dashboard.map((widget, index) => ({ index, widget: { ...widget } }));

function identity(doc: OriginalDocument): string {
  return JSON.stringify(doc.dashboard.map(item => [item.type, item.key, item.x, item.y, item.cols, item.rows]));
}

export function storeOriginalDraft(key: string, doc: OriginalDocument, entries: DraftEntry[]): void {
  const items = entries.map(({ index, widget }) => {
    const props: Record<string, string | number> = { type: widget.type };
    for (const name of editable) {
      const value = widget[name];
      if (typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value))) props[name] = value;
    }
    return { index, props };
  });
  const encoded = JSON.stringify({ identity: identity(doc), items });
  if (!restoreOriginalDraft(encoded, doc)) throw new Error('Invalid edit');
  localStorage.setItem(key, encoded);
}

export function restoreOriginalDraft(raw: string, doc: OriginalDocument): DraftEntry[] | undefined {
  if (raw.length > 512 * 1024) return undefined;
  try {
    const saved = JSON.parse(raw);
    if (saved.identity !== identity(doc) || !Array.isArray(saved.items) || saved.items.length > 200) return undefined;
    const dashboard: OriginalWidget[] = [];
    for (const { index, props } of saved.items) {
      if (!Number.isInteger(index) || index < -1 || index >= doc.dashboard.length || typeof props?.type !== 'string') return undefined;
      const original = doc.dashboard[index];
      if (original && original.type !== props.type) return undefined;
      const widget = { ...original, type: props.type };
      for (const name of editable) {
        const value = props[name];
        if (typeof value === 'number' || typeof value === 'string') widget[name] = value;
      }
      dashboard.push(widget);
    }
    const checked = readOriginalDocument({ format: 'layouter', data: { ...doc, dashboard } });
    if (!checked || checked.dashboard.length !== dashboard.length) return undefined;
    return checked.dashboard.map((widget, i) => ({ index: saved.items[i].index, widget }));
  } catch {
    return undefined;
  }
}
