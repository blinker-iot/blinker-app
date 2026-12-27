import { deviceV2AccountCacheScope, deviceV2AccountStoragePrefix } from '../device-v2/account-scope';
import { canStartLegacyCanvas, legacySource, type LegacyImportRecord, type LegacySource } from '../model/legacy-import.model';
import { isLogicalDeviceReferenceId } from '../protocol/device-v2/logical-device-reference';
import { legacyDeviceImage } from '../model/legacy-device-image';
import { originalSkin, readOriginalDocument } from '../../device/imported-layout/imported-document';
import { isDividedCaption, widgetValue } from '../../device/imported-layout/original-widget-values';

const MAX_LENGTH = 256 * 1024;
const MAX_RECORDS = 12;
const CARD_SUFFIX = 'cards:1';
const LINK_SUFFIX = 'blank-links:1';
const MAX_CARD_LENGTH = 16 * 1024;
const visual = ['type', 'key', 'x', 'y', 'cols', 'rows', 'layerIndex', 'lstyle', 't0', 't1', 't2', 't3', 't4',
  'ico', 'ico1', 'ico2', 'ico3', 'ico4', 'bg', 'clr', 'clr1', 'clr2', 'size', 'align', 'uni', 'min', 'max',
  'step', 'mode', 'inputMode', 'tex', 'tex1', 'text', 'icon', 'col', 'color', 'unit'] as const;

export function previewKey(auth: { uuid?: string } | null, authority: string): string | undefined {
  const scope = deviceV2AccountCacheScope({ auth }, authority);
  return scope ? deviceV2AccountStoragePrefix('blinker:legacy-preview:1:', scope) : undefined;
}

export function sameSource(a: LegacySource, b: LegacySource): boolean {
  return a.sourceCollection === b.sourceCollection && a.sourceId === b.sourceId;
}

function cardSummary(snapshot: LegacyImportRecord['snapshot']) {
  return {
    displayName: snapshot.displayName.slice(0, 160), disabled: true,
    display: { image: legacyDeviceImage(snapshot) },
    ...(snapshot.mode === 'ble' ? { mode: 'ble' } : {}),
  };
}

// Never persist the raw import, command values, URLs, enrollment parameters,
// account metadata or telemetry. Rebuild through the same allowlist on read.
function project(record: LegacyImportRecord): LegacyImportRecord | undefined {
  const snapshot = record.snapshot;
  const id = record.logicalDeviceId ?? null;
  if ((id !== null && (typeof id !== 'string' || !id.length || id.length > 256))
    || typeof snapshot?.displayName !== 'string') return undefined;
  const doc = readOriginalDocument(snapshot.layout);
  if (!doc) return undefined;
  const dashboard = doc.dashboard.map(widget => {
    const out: Record<string, string | number> = {};
    for (const name of visual) {
      // Older tabs store the later slots as tex2…4 and icon1…4. Resolve
      // those into the existing display fields, before filtering the value.
      const v = widget.type === 'tab' && /^(?:t[2-4]|ico[1-4])$/.test(name)
        ? widgetValue(widget, name) : widget[name];
      if (typeof v === 'number' && Number.isFinite(v)) out[name] = v;
      else if (typeof v === 'string' && v.length <= 256 &&
        (!/(?:\/\/|(?:^|\s)(?:data|blob|file|javascript):)/i.test(v) || isDividedCaption(name, v))) out[name] = v;
    }
    return out;
  });
  return { ...legacySource(record), logicalDeviceId: id, previewOnly: true, snapshot: {
    ...cardSummary(snapshot),
    layout: { format: 'dashboard', data: { config: originalSkin(doc), dashboard } },
  } };
}

export function previews(key?: string): LegacyImportRecord[] {
  if (!key) return [];
  try {
    const raw = localStorage.getItem(key);
    if (!raw || raw.length > MAX_LENGTH) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed) || parsed.length > MAX_RECORDS) return [];
    return parsed.map(project).filter((row): row is LegacyImportRecord => !!row);
  } catch { return []; }
}

function write(key: string, items: LegacyImportRecord[], limit = MAX_LENGTH): void {
  try {
    while (items.length) {
      const raw = JSON.stringify(items);
      if (raw.length <= limit) { localStorage.setItem(key, raw); return; }
      items.pop();
    }
    localStorage.removeItem(key);
  } catch {
    // A failed replacement must not leave a previous binding as the fallback.
    try { localStorage.removeItem(key); } catch { /* Storage unavailable. */ }
  }
}

// Directory entries can supply a home tile, never a detail layout or a grant.
// Project both server input and local storage through the same display allowlist.
function homeCard(row: LegacyImportRecord): LegacyImportRecord {
  const summary = cardSummary(row.snapshot);
  if (!summary.displayName.trim() || /\/\/|(?:^|\s)(?:data|blob|file|javascript):/i.test(summary.displayName)) {
    summary.displayName = '旧设备';
  }
  return { ...legacySource(row), logicalDeviceId: row.logicalDeviceId ?? null, previewOnly: true,
    snapshot: { ...summary, layout: { format: 'none' } } };
}

// A directory summary alone cannot establish that a previous layout was
// actually empty. Only a successful detail read can set this local marker.
type StoredCard = LegacyImportRecord & { confirmedBlank?: true };

function readCards(key: string, linked: boolean): StoredCard[] {
  try {
    const raw = localStorage.getItem(key + (linked ? LINK_SUFFIX : CARD_SUFFIX));
    if (!raw || raw.length > MAX_CARD_LENGTH) return [];
    const rows = JSON.parse(raw);
    if (!Array.isArray(rows) || rows.length > MAX_RECORDS) return [];
    return rows.filter(row => row?.previewOnly === true && (linked
        ? isLogicalDeviceReferenceId(row.logicalDeviceId) && row.snapshot?.layout?.format === 'none'
          && row.snapshot.layout.data == null : row.logicalDeviceId === null)
      && row.snapshot?.disabled === true && typeof row.snapshot.displayName === 'string').map((row: StoredCard) => {
        const card: StoredCard = homeCard(row);
        if (!linked && row.confirmedBlank === true && row.snapshot.layout?.format === 'none'
          && row.snapshot.layout.data == null) card.confirmedBlank = true;
        return card;
      });
  } catch { return []; }
}

export function directoryCards(key?: string): LegacyImportRecord[] {
  return key ? [...readCards(key, false).map(homeCard), ...readCards(key, true)] : [];
}

export function eligiblePendingBlank(row: LegacyImportRecord): boolean {
  return row.logicalDeviceId == null && row.snapshot.layout?.format === 'none' && canStartLegacyCanvas(row);
}

export function confirmedPendingCards(key?: string): LegacyImportRecord[] {
  return key ? readCards(key, false).filter(row => row.confirmedBlank).map(homeCard) : [];
}

export function rememberPendingBlank(key: string | undefined, detail: LegacyImportRecord, listed?: LegacyImportRecord): void {
  if (!key || detail.logicalDeviceId != null || detail.snapshot.disabled) return;
  const cards = readCards(key, false);
  const index = cards.findIndex(row => sameSource(row, detail));
  const confirmed = eligiblePendingBlank(detail) && (listed ? eligiblePendingBlank(listed) : index >= 0);
  if (!confirmed && !cards[index]?.confirmedBlank) return;
  const card: StoredCard = homeCard(detail);
  if (confirmed) card.confirmedBlank = true;
  if (index >= 0) cards[index] = card;
  else if (cards.length < MAX_RECORDS) cards.push(card);
  else return;
  write(key + CARD_SUFFIX, cards, MAX_CARD_LENGTH);
}

function eligibleLink(row: LegacyImportRecord): boolean {
  return isLogicalDeviceReferenceId(row.logicalDeviceId) && row.snapshot.layout?.format === 'none'
    && canStartLegacyCanvas(row);
}

// Use a separate bounded list so a large migrated inventory cannot evict
// pending cards. The device page independently validates the owner's draft.
export function saveDirectoryCards(key: string | undefined, inventory: LegacyImportRecord[],
  saved: (record: LegacyImportRecord) => boolean): void {
  if (!key) return;
  const cards: StoredCard[] = [];
  const confirmed = confirmedPendingCards(key);
  const links: LegacyImportRecord[] = [];
  // A linked source with no server layout can have an owner-saved local
  // board. Retain only its display identity, never a copy of that board.
  const ids = new Set<string>();
  const ambiguous = new Set<string>();
  for (const { logicalDeviceId: id } of inventory) {
    if (!id) continue;
    if (ids.has(id)) ambiguous.add(id);
    ids.add(id);
  }
  for (const row of inventory) {
    if (row.previewOnly || row.snapshot.disabled) continue;
    if (row.logicalDeviceId == null) {
      if (cards.length < MAX_RECORDS) {
        const card: StoredCard = homeCard(row);
        if (eligiblePendingBlank(row) && confirmed.some(previous => sameSource(previous, row))) card.confirmedBlank = true;
        cards.push(card);
      }
    } else if (eligibleLink(row) && !ambiguous.has(row.logicalDeviceId)) links.push(row);
  }
  write(key + CARD_SUFFIX, cards, MAX_CARD_LENGTH);
  const preferred = links.length > MAX_RECORDS ? links.filter(saved) : links;
  write(key + LINK_SUFFIX, preferred.slice(0, MAX_RECORDS).map(homeCard), MAX_CARD_LENGTH);
}

export function rememberBlankLink(key: string | undefined, record: LegacyImportRecord): void {
  if (!key || !eligibleLink(record)) return;
  const others = readCards(key, true).filter(row => !sameSource(row, record)
    && row.logicalDeviceId !== record.logicalDeviceId);
  write(key + LINK_SUFFIX, [homeCard(record), ...others].slice(0, MAX_RECORDS), MAX_CARD_LENGTH);
}

export function forgetDirectoryCards(key: string | undefined, sources?: (LegacySource & { logicalDeviceId?: string | null })[]): void {
  if (!key) return;
  for (const linked of [false, true]) {
    const kept = sources ? readCards(key, linked).filter(row => !sources.some(source => sameSource(source, row)
      || (linked && row.logicalDeviceId === source.logicalDeviceId))) : [];
    write(key + (linked ? LINK_SUFFIX : CARD_SUFFIX), kept, MAX_CARD_LENGTH);
  }
}

export function rememberPreview(key: string | undefined, source: LegacySource, detail?: LegacyImportRecord): void {
  if (!key) return;
  const items = previews(key).filter(row => !sameSource(row, source));
  const item = detail && !detail.snapshot.disabled ? project(detail) : undefined;
  if (item && JSON.stringify(item).length + 2 <= MAX_LENGTH) items.unshift(item);
  write(key, items.slice(0, MAX_RECORDS));
}

export function keepListedPreviews(key: string | undefined, inventory: LegacyImportRecord[], partial = false): void {
  if (!key) return;
  const known = previews(key);
  const kept: LegacyImportRecord[] = [];
  let changed = false;
  for (const row of known) {
    const listed = inventory.find(entry => sameSource(row, entry));
    // A sync receipt says nothing about sources outside this page.
    if (!listed && partial) { kept.push(row); continue; }
    if (!listed || (row.logicalDeviceId ?? null) !== (listed.logicalDeviceId ?? null)) continue;
    const snapshot = listed.snapshot;
    if (!snapshot?.layout || snapshot.layout.format === 'none' || snapshot.disabled ||
      typeof snapshot.displayName !== 'string') continue;
    // The directory owns the card summary. Only a detail read can replace the layout.
    const next = cardSummary(snapshot);
    const old = row.snapshot;
    if (next.displayName !== old.displayName || next.mode !== old.mode ||
      next.display.image !== old.display?.['image']) changed = true;
    kept.push({ ...row, snapshot: { ...next, layout: old.layout } });
  }
  if (changed || kept.length !== known.length) write(key, kept);
}
