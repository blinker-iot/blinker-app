import { API } from '../../configs/api.config';
import { deviceV2AccountCacheScope, deviceV2AccountStoragePrefix } from '../../core/device-v2/account-scope';
import type { LegacyImportRecord } from '../../core/model/legacy-import.model';
import { legacySource } from '../../core/model/legacy-import.model';
import { getServiceRegion } from '../../configs/service-region.config';
export interface NativeOriginalContext {
  kind: 'native-device';
  logicalDeviceId: string;
  snapshot: LegacyImportRecord['snapshot'];
  previewOnly?: never;
}
export type OriginalLayoutContext = LegacyImportRecord | NativeOriginalContext;
import { checkedOriginalSkin, isOriginalImagePath, originalSkin, readOriginalDocument,
  type OriginalDocument, type OriginalSkin, type OriginalWidget } from './imported-document';

export function originalPendingDraftKey(base: string): string {
  return base + ':pending-blank';
}

export function originalLinkedBlankDraftKey(base: string, logicalDeviceId: string): string {
  return base + ':blank:' + logicalDeviceId;
}

export function originalDraftKey(record: OriginalLayoutContext, auth: { uuid?: string } | null): string | undefined {
  if ('kind' in record && record.kind === 'native-device') {
    const scope = deviceV2AccountCacheScope({ auth }, API.BASE_URL);
    if (!scope || !record.logicalDeviceId.trim()) return undefined;
    // No default region when storage is inaccessible: guessing could select
    // another region's draft, and an absent key keeps the editor unsavable.
    let region: ReturnType<typeof getServiceRegion>;
    try { region = getServiceRegion(); } catch { return undefined; }
    return deviceV2AccountStoragePrefix('blinker:native-original-layout:1:', scope)
      + region + ':' + encodeURIComponent(record.logicalDeviceId);
  }
  const scope = deviceV2AccountCacheScope({ auth }, API.ACCOUNT.LEGACY_IMPORTS);
  if (!scope) return undefined;
  const source = legacySource(record as LegacyImportRecord);
  return deviceV2AccountStoragePrefix('blinker:original-layout:1:', scope)
    + source.sourceCollection + ':' + source.sourceId;
}

// Never duplicate account / device parameters, external URLs or control payloads
// in the local edit. Rehydrate them from the authenticated original on each visit.
const editable = ['x', 'y', 'cols', 'rows', 'lstyle', 'layerIndex', 'key', 't0', 't1', 'ico', 'clr',
  'size', 'align', 'uni', 'min', 'max', 'step', 'mode', 'inputMode', 'bg'] as const;
const chart = [...editable, 'key0', 'key1', 'key2', 't2', 'clr1', 'clr2', 'sty', 'sty1', 'sty2'];
const tabs = [...editable, 'ico1', 'ico2', 'ico3', 'ico4', 't2', 't3', 't4'];

// Use the same projection when reading a local edit as when writing one.
// In particular, a disabled realtime toggle is meaningful even though it is false.
function editableProps(type: string, widget: object): Record<string, string | number | boolean> {
  const props: Record<string, string | number | boolean> = { type };
  const fields = type === 'cha' ? chart : type === 'tab' ? tabs : editable;
  for (const name of fields) {
    const value = Object.getOwnPropertyDescriptor(widget, name)?.value;
    if (typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value))) props[name] = value;
  }
  if (type === 'ran' || type === 'num') {
    const rt = Object.getOwnPropertyDescriptor(widget, 'rt')?.value;
    if (typeof rt === 'boolean') props['rt'] = rt;
  }
  if (type === 'sli') {
    const direction = Object.getOwnPropertyDescriptor(widget, 'dir')?.value;
    if (direction === 'x' || direction === 'y') props['dir'] = direction;
  }
  if (type === 'vid') {
    const stream = Object.getOwnPropertyDescriptor(widget, 'str')?.value;
    if (stream === 'hls' || stream === 'mjpg') props['str'] = stream;
    // A packaged still can illustrate a video slot offline. Never persist a
    // camera address or a runtime reading as a source for the local editor.
    const still = Object.getOwnPropertyDescriptor(widget, 'url')?.value;
    if (isOriginalImagePath(still)) props['url'] = still;
  }
  if (type === 'img') {
    const selected = Object.getOwnPropertyDescriptor(widget, 'img')?.value;
    if (Number.isInteger(selected) && selected >= 0 && selected < 5) props['img'] = selected;
  }
  return props;
}

// Each of the five slots can be cleared ('') or replaced with a bundled
// picture. A null slot keeps the authenticated original, including its metadata.
function imageSlots(widget: OriginalWidget): (string | null)[] | undefined {
  if (widget.type !== 'img') return undefined;
  const list = Object.getOwnPropertyDescriptor(widget, 'list')?.value;
  if (!Array.isArray(list)) return undefined;
  return Array.from({ length: Math.min(5, list.length) }, (_, i) => {
    const item = Object.getOwnPropertyDescriptor(list, i)?.value;
    const path = item && typeof item === 'object' ? Object.getOwnPropertyDescriptor(item, 'url')?.value : null;
    return path === '' || isOriginalImagePath(path) ? path : null;
  });
}

function applyImageSlots(widget: OriginalWidget, slots: unknown): void {
  if (widget.type !== 'img' || !Array.isArray(slots) || slots.length > 5) return;
  const list = Array.isArray(widget['list']) ? [...widget['list']] : [];
  slots.forEach((url, index) => {
    if (url !== '' && !isOriginalImagePath(url)) return;
    while (list.length <= index) list.push({ url: '' });
    const original = list[index];
    list[index] = original && typeof original === 'object' && !Array.isArray(original)
      ? { ...original, url } : { url };
  });
  if (list.length) widget['list'] = list;
}

export type DraftEntry = { index: number; widget: OriginalWidget };
export const entriesOf = (doc: OriginalDocument): DraftEntry[] =>
  doc.dashboard.map((widget, index) => ({ index, widget: { ...widget } }));

// A paste has no authenticated baseline. Show the same settings as a reopened
// new row from the first preview, without treating old readings as live data.
export function pastedDraftEntry(source: OriginalWidget): DraftEntry {
  const widget = editableProps(source.type, source) as OriginalWidget;
  applyImageSlots(widget, imageSlots(source));
  return { index: -1, widget };
}

function identity(doc: OriginalDocument): string {
  return JSON.stringify(doc.dashboard.map(item => [item.type, item.key, item.x, item.y, item.cols, item.rows]));
}

// Compare against the authenticated layout, never the previous draft. A second
// save keeps earlier edits, and reverting a field releases it to future syncs.
// Older full rows remain valid overrides. New widgets (-1) have no baseline.
function savedItem(doc: OriginalDocument, { index, widget }: DraftEntry) {
  const original = doc.dashboard[index];
  const props = editableProps(widget.type, widget);
  if (original) {
    const baseline = editableProps(original.type, original);
    for (const field of Object.keys(props)) {
      if (field !== 'type' && props[field] === baseline[field]) delete props[field];
    }
  }
  const previous = original && imageSlots(original);
  const images = imageSlots(widget)?.map((url, i) => url === previous?.[i] ? null : url);
  return { index, props, images: images?.some(url => url !== null) ? images : undefined };
}

export class OriginalDraftUnavailableError extends Error {}

// Passing null requires an absent draft. Omit expected only for unconditional
// writes. A conflict returns undefined; storage and validation errors still throw.
export function storeOriginalDraft(
  key: string, doc: OriginalDocument, entries: DraftEntry[], skin?: OriginalSkin, expected?: string | null,
  options?: { replaceUnavailable: boolean },
): string | undefined {
  const appearance = checkedOriginalSkin(skin);
  if (skin !== undefined && !appearance) throw new Error('Invalid background');
  const items = entries.map(entry => savedItem(doc, entry));
  // Null inherits the current original. An absent property also remains valid
  // for drafts written before background editing was supported.
  const inherited = appearance && JSON.stringify(appearance) === JSON.stringify(originalSkin(doc));
  const encoded = JSON.stringify({ identity: identity(doc), items, skin: inherited ? null : appearance });
  if (!restoreOriginalDraft(encoded, doc)) throw new Error('Invalid edit');
  // The same account and source can receive a different dashboard. Matching
  // storage alone does not mean the owner saw the old draft before saving.
  const unavailable = expected != null && !options?.replaceUnavailable && !restoreOriginalDraft(expected, doc);
  if (expected !== undefined && localStorage.getItem(key) !== expected) return undefined;
  if (unavailable) throw new OriginalDraftUnavailableError('Original draft unavailable');
  localStorage.setItem(key, encoded);
  return encoded;
}

function readDraft(
  raw: string, doc: OriginalDocument, requireContent = false,
): { entries: DraftEntry[]; skin?: OriginalSkin } | undefined {
  if (raw.length > 512 * 1024) return undefined;
  try {
    const saved = JSON.parse(raw);
    if (saved.identity !== identity(doc) || !Array.isArray(saved.items) || saved.items.length > 200) return undefined;
    const dashboard: OriginalWidget[] = [];
    for (const { index, props, images } of saved.items) {
      if (!Number.isInteger(index) || index < -1 || index >= doc.dashboard.length || typeof props?.type !== 'string') return undefined;
      const original = doc.dashboard[index];
      if (original && original.type !== props.type) return undefined;
      const widget = { ...original, ...editableProps(props.type, props) };
      applyImageSlots(widget, images);
      dashboard.push(widget);
    }
    const checked = readOriginalDocument({ format: 'layouter', data: { ...doc, dashboard } });
    if (!checked || checked.dashboard.length !== dashboard.length) return undefined;
    const skin = saved.skin === null ? originalSkin(doc) : checkedOriginalSkin(saved.skin);
    if (requireContent && !dashboard.length) {
      // An explicit picture is a complete local edit even before the first
      // widget. Never infer one from defaults or a malformed draft envelope.
      if (!skin?.background.img || !saved.skin || Object.keys(saved).length !== 3
        || Object.keys(saved.skin).length !== 3 || Object.keys(saved.skin.background).length !== 2) return undefined;
    }
    return {
      entries: checked.dashboard.map((widget, i) => ({ index: saved.items[i].index, widget })),
      skin,
    };
  } catch {
    return undefined;
  }
}

/** Only project saved content against a confirmed, empty source layout. */
export function restoreSavedBlankCanvas(raw: string) {
  return readDraft(raw, { dashboard: [], config: {} }, true);
}

export function restoreOriginalDraft(raw: string, doc: OriginalDocument): DraftEntry[] | undefined {
  return readDraft(raw, doc)?.entries;
}

export function restoreOriginalSkin(raw: string, doc: OriginalDocument): OriginalSkin | undefined {
  return readDraft(raw, doc)?.skin;
}
