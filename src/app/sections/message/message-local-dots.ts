import { signal } from '@angular/core';
import { normalizeMessageId } from '../../core/services/message-deep-link';
import type { MessageItem, MessagePage, UnreadSummary } from './message.model';

export type LocalDot = 'seen' | 'dismissed';
export const DOT_STORAGE_KEY = 'blinker.message-dots.v1';
// No per-account or message-count eviction. A single alarm source may
// legitimately produce 8,640 messages in one day. Budget UTF-16 storage,
// retaining existing dots on quota failure rather than restoring old badges.
const STORAGE_CHARS = 2 * 1024 * 1024;
export class DotStorageFull extends Error {}
type Bucket = [string, [string, LocalDot][]];

function validId(id: unknown): id is string {
  return typeof id === 'string' && normalizeMessageId(id) === id;
}

// One bounded, atomic value. Do not persist message text, credentials or server cursors.
function readBuckets(): Bucket[] {
  const raw = localStorage.getItem(DOT_STORAGE_KEY);
  if (!raw) return [];
  if (raw.length > STORAGE_CHARS) throw new DotStorageFull();
  let buckets: unknown;
  try { buckets = JSON.parse(raw); }
  catch { return []; }
  if (!Array.isArray(buckets)) return [];
  return buckets.filter((entry): entry is Bucket =>
    Array.isArray(entry) && entry.length === 2 && typeof entry[0] === 'string'
    && Array.isArray(entry[1])
    && entry[1].every(pair => Array.isArray(pair) && pair.length === 2 && validId(pair[0])
      && (pair[1] === 'seen' || pair[1] === 'dismissed')));
}

export class LocalMessageDots {
  readonly marks = signal<ReadonlyMap<string, LocalDot>>(new Map());
  private scope?: string;

  bind(scope?: string): void {
    if (this.scope === scope) return;
    this.scope = scope;
    let rows: Bucket[1] = [];
    if (scope) {
      try { rows = readBuckets().find(([key]) => key === scope)?.[1] ?? []; }
      catch { /* A storage failure cannot turn a new message into a seen one. */ }
    }
    this.marks.set(new Map(rows));
  }

  // Prune only after a complete, current server view. Never evict merely
  // because the user paginated, switched category, account or region.
  prune(scope: string, active: ReadonlyMap<string, string>): void {
    if (this.scope !== scope || ![...this.marks().keys()].some(id => !active.has(id))) return;
    const buckets = readBuckets();
    const current = buckets.find(([key]) => key === scope)?.[1] ?? [];
    this.save(scope, buckets, new Map(current.filter(([id]) => active.has(id))));
  }

  update(scope: string, ids: readonly string[], state: LocalDot): void {
    if (!scope || scope !== this.scope || !ids.every(validId)) {
      throw new Error('MESSAGE_LOCAL_MARK_INVALID');
    }
    const buckets = readBuckets();
    const next = new Map(buckets.find(([key]) => key === scope)?.[1]);
    for (const id of ids) {
      // A delayed viewport delivery may never restore a dismissed dot.
      if (state === 'seen' && next.has(id)) continue;
      next.delete(id);
      next.set(id, state);
    }
    this.save(scope, buckets, next);
  }

  private save(scope: string, buckets: Bucket[], next: Map<string, LocalDot>): void {
    const result = buckets.filter(([key]) => key !== scope);
    if (next.size) result.push([scope, [...next]]);
    const value = JSON.stringify(result);
    if (value.length > STORAGE_CHARS) throw new DotStorageFull();
    try { localStorage.setItem(DOT_STORAGE_KEY, value); }
    catch { throw new DotStorageFull(); }
    this.marks.set(next);
  }
}

// Only intersect local IDs with *currently unread* server IDs. Subtracting the
// entire persisted set would hide new messages after a remote read or expiry.
export function dotCounts(summary: UnreadSummary, unread: ReadonlyMap<string, string>,
  marks: ReadonlyMap<string, LocalDot>): { badge: UnreadSummary; remaining: number } {
  if (!marks.size) return { badge: summary, remaining: summary.total };
  const categories = { ...summary.categories };
  let total = summary.total;
  let remaining = total;
  for (const [id, category] of unread) {
    const mark = marks.get(id);
    if (!mark || !(categories[category] > 0) || !total) continue;
    if (--categories[category] === 0) delete categories[category];
    --total;
    if (mark === 'dismissed') --remaining;
  }
  return { badge: { ...summary, total, categories }, remaining };
}

export function completeUnread(summary: UnreadSummary, ids: ReadonlyMap<string, string>): boolean {
  if (ids.size !== summary.total || (ids.size ? !ids.has(summary.beforeCursor!) : summary.beforeCursor !== null)) return false;
  const counts = new Map(Object.entries(summary.categories));
  for (const category of ids.values()) {
    const count = counts.get(category);
    if (!count) return false;
    counts.set(category, count - 1);
  }
  return [...counts.values()].every(count => count === 0);
}

// The server sorts by its private position. beforeCursor is the newest unread
// ID at the time of the action. Never order opaque IDs or compare phone clocks.
export async function unreadSnapshot(summary: UnreadSummary, known: ReadonlyMap<string, string>,
  fetchPage: (cursor?: string) => Promise<MessagePage>): Promise<ReadonlyMap<string, string>> {
  if (!validId(summary.beforeCursor)) throw new Error('MESSAGE_SNAPSHOT_INVALID');
  if (completeUnread(summary, known)) return known;
  const ids = new Map<string, string>();
  const visited = new Set<string>();
  let chars = 0;
  let cursor: string | undefined;
  do {
    const page = await fetchPage(cursor);
    if (!Array.isArray(page.items) || page.items.length > 50) break;
    for (const row of page.items) {
      if (row?.unread !== true || !validId(row.id) || visited.has(row.id)) {
        throw new Error('MESSAGE_SNAPSHOT_INVALID');
      }
      chars += row.id.length;
      if (chars > STORAGE_CHARS) throw new DotStorageFull();
      visited.add(row.id);
      if (ids.size || row.id === summary.beforeCursor) ids.set(row.id, row.category);
    }
    if (page.nextCursor === null) {
      if (completeUnread(summary, ids)) return ids;
      break;
    }
    if (!page.items.length || !validId(page.nextCursor) || page.nextCursor === cursor) break;
    cursor = page.nextCursor;
    // A non-null nextCursor means another unread row actually exists (limit+1).
    // A tail beyond the snapshot count is inconsistent, never a partial success.
  } while (ids.size < summary.total);
  throw new Error('MESSAGE_SNAPSHOT_CHANGED');
}

export function unreadRows(rows: readonly MessageItem[]): Map<string, string> {
  return new Map(rows.filter(row => row.unread).map(row => [row.id, row.category]));
}
