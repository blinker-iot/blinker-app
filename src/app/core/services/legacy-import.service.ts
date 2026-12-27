import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { Injectable } from '@angular/core';
import { ParamMap } from '@angular/router';
import { BehaviorSubject, EMPTY, Subject, catchError, defer, distinctUntilChanged, firstValueFrom, from, map, of, startWith, switchMap } from 'rxjs';
import { API } from '../../configs/api.config';
import { getServiceRegion } from '../../configs/service-region.config';
import { legacyDeviceImage } from '../model/legacy-device-image';
import { LegacyImportPreview, LegacyImportRecord, LegacyImportSync, LegacySource, legacySource, canUseLegacySource } from '../model/legacy-import.model';
import { DataService } from './data.service';
import { GatewayHttpError } from '../model/response.model';
import {
  confirmedPendingCards, directoryCards, eligiblePendingBlank, forgetDirectoryCards, keepListedPreviews, previewKey, previews,
  rememberBlankLink, rememberPendingBlank, rememberPreview, sameSource, saveDirectoryCards,
} from './legacy-layout-preview';
import {
  originalDraftKey, originalLinkedBlankDraftKey, originalPendingDraftKey, restoreSavedBlankCanvas,
} from '../../device/imported-layout/original-draft';
import { isLogicalDeviceReferenceId } from '../protocol/device-v2/logical-device-reference';

type EnrollmentCover = Readonly<{ name: string; icon: string }>;

type DisplayRead = { source: LegacySource; inventory: LegacyImportRecord[]; revision: number; target?: string | null };
type InventoryRead = {
  retired: Set<string>; denied: Set<string>;
  pages: BehaviorSubject<ReadonlyMap<string, LegacyImportRecord> | undefined>;
};

function sourceKeyOf(source: LegacySource): string {
  return source.sourceCollection + '/' + source.sourceId;
}

function responseStatus(error: unknown): number | undefined {
  return error instanceof HttpErrorResponse ? error.status
    : error instanceof GatewayHttpError ? error.httpStatus : undefined;
}

function interrupted(error: unknown): boolean {
  const status = responseStatus(error);
  // Identity checks also return AUTH_TOKEN_INVALID for 425/429. Neither
  // withdraws a binding. Only display reads may use a cached projection.
  return status !== undefined && [0, 408, 425, 429, 502, 503, 504].includes(status);
}

@Injectable({ providedIn: 'root' })
export class LegacyImportService {
  readonly records = new BehaviorSubject<LegacyImportRecord[]>([]);
  private readonly invalidated = new Subject<LegacySource | null>();
  readonly displayInvalidated = this.invalidated.asObservable();
  private loadedEpoch?: number;
  // A home list may contain a mix of live rows, cached previews and incremental receipts.
  // Only a completed inventory can supply the wizard's "all devices" action.
  get directoryIncomplete(): boolean {
    return this.records.value.length > 0 && this.loadedEpoch !== this.data.sessionEpoch;
  }
  private interrupted?: {
    scope: string; region: string; epoch: number; preview: LegacyImportPreview; receipt?: LegacyImportSync;
    names?: Map<string, string>; timer: ReturnType<typeof setTimeout>;
  };

  clearInterrupted(): void {
    if (this.interrupted) clearTimeout(this.interrupted.timer);
    this.interrupted = undefined;
  }

  // Keep the server-issued continuation only in memory, never the password or phone.
  rememberInterrupted(preview: LegacyImportPreview, receipt?: LegacyImportSync, names?: ReadonlyMap<string, string>): void {
    this.clearInterrupted();
    const scope = this.cacheKey;
    const remaining = preview.expiresAt - Date.now();
    if (!scope || !this.data.auth?.accessToken || !preview.authorization
        || !Number.isSafeInteger(remaining) || remaining <= 0 || receipt?.nextOffset === null) return;
    const timer = setTimeout(() => this.clearInterrupted(), Math.min(remaining, 30 * 60_000));
    this.interrupted = { scope, region: getServiceRegion(), epoch: this.data.sessionEpoch, preview: { ...preview, items: [], issues: [] }, names: names && new Map(names), receipt, timer };
  }

  takeInterrupted(): { preview: LegacyImportPreview; receipt?: LegacyImportSync; names?: ReadonlyMap<string, string> } | undefined {
    const current = this.interrupted;
    this.clearInterrupted();
    if (!current || !this.data.auth?.accessToken || current.epoch !== this.data.sessionEpoch
        || current.scope !== this.cacheKey || current.region !== getServiceRegion() || current.preview.expiresAt <= Date.now()) return;
    return { preview: current.preview, receipt: current.receipt, names: current.names };
  }
  private inventoryRevision = 0;
  private readonly enrollments = new WeakMap<LegacyImportRecord, {
    source: LegacySource; epoch: number; cache?: string; method: 'key' | 'ble';
    cover?: EnrollmentCover;
  }>();
  private readonly receiptCovers = new Map<string, { source: LegacySource; cover: EnrollmentCover }>();
  private readonly reading = new Map<string, symbol>();
  private readonly displays = new Map<string, { read: DisplayRead; task: Promise<LegacyImportRecord> }>();
  private get cacheKey() { return previewKey(this.data.auth, API.ACCOUNT.LEGACY_IMPORTS); }
  private loadTask?: { epoch: number; cache?: string; promise: Promise<LegacyImportRecord[]>; scan: InventoryRead };

  constructor(private readonly http: HttpClient, private readonly data: DataService) {
    let epoch = data.sessionEpoch;
    let cache = this.cacheKey;
    // The tab may be absent when a registration finishes. Keep only the
    // illustration for an uninterrupted, unique preview of the same binding.
    // A real list, logout, removal or conflict retires this in-memory hint.
    this.records.subscribe(rows => {
      for (const [id, { source }] of this.receiptCovers) {
        const matches = rows.filter(row => row.logicalDeviceId === id || sameSource(row, source));
        if (matches.length !== 1 || !matches[0].previewOnly || matches[0].logicalDeviceId !== id
          || !sameSource(matches[0], source)) this.receiptCovers.delete(id);
      }
    });
    data.authDataChanged.subscribe(() => {
      if (this.interrupted && (!data.auth?.accessToken || this.interrupted.region !== getServiceRegion())) this.clearInterrupted();
      if (!data.auth || data.sessionEpoch !== epoch || cache !== this.cacheKey) {
        this.clearInterrupted();
        if (!data.auth || cache !== this.cacheKey) {
          keepListedPreviews(cache, []);
          forgetDirectoryCards(cache);
        }
        this.inventoryRevision++;
        this.loadedEpoch = undefined;
        this.retireInventory();
        this.reading.clear();
        this.displays.clear();
        this.invalidated.next(null);
        this.records.next([]);
      }
      epoch = data.sessionEpoch;
      cache = this.cacheKey;
    });
  }

  preview(input: { phone: string; password: string } | { authorization: string; page: number }): Promise<LegacyImportPreview> {
    return this.post('/preview', input);
  }

  async sync(authorization: string, offset: number): Promise<LegacyImportSync> {
    const epoch = this.data.sessionEpoch, cache = this.cacheKey;
    const result = await this.post<LegacyImportSync>('/sync', { authorization, offset });
    this.assertSession(epoch, cache);
    if (!Array.isArray(result?.results)) return result;
    // A receipt with an ID but no projection still supersedes pre-import directory reads.
    if (result.results.some(item => item && !item.code && !item.record && item.sourceId)) {
      this.inventoryRevision++;
      this.retireInventory();
      this.loadedEpoch = undefined;
    }
    // A conflict-only batch has no successful records. A pending canvas for
    // that exact source must still disappear, including any late detail GET.
    const disputed = confirmedPendingCards(cache).filter(card => result.results.some(item =>
      item?.code === 'LEGACY_DEVICE_OWNERSHIP_CONFLICT' && item.sourceCollection === card.sourceCollection
      && item.sourceId === card.sourceId));
    const rejected = new Set(disputed.map(sourceKeyOf));
    if (disputed.length || result.results.some(item => item?.record && !item.code)) {
      // A completed import can link a device without revisiting the home tab.
      // Retire any inventory GET started before the write, including empty lists.
      const bySource = new Map(this.records.value.map(row => [sourceKeyOf(row), row]));
      const changes = new Map<string, LegacyImportRecord>();
      for (const item of result.results) {
        if (!item?.record || item.code) continue;
        const row = this.record(item.record);
        if (rejected.has(sourceKeyOf(row))) continue;
        changes.set(sourceKeyOf(row), row);
        bySource.set(sourceKeyOf(row), row);
      }
      for (const key of rejected) {
        bySource.delete(key);
        this.reading.delete(key);
      }
      this.retireInventory();
      this.loadedEpoch = undefined;
      const rows = [...bySource.values()];
      const changed = [...changes.values()];
      this.reconcileDisplays(cache, rows, changes, true, rejected);
      // An incremental receipt can retire a binding but isn't a full inventory.
      forgetDirectoryCards(cache, [...changed, ...disputed]);
      keepListedPreviews(cache, changed, true);
      this.records.next(rows);
    }
    return result;
  }

  /** Project only a saved layout for this account and the same binding. */
  cachedLayout(source: LegacySource): LegacyImportRecord | undefined {
    if (!this.data.auth?.accessToken) return;
    const key = legacySource(source);
    const listed = this.records.value.find(row => sameSource(row, key));
    if (listed && !listed.previewOnly && listed.snapshot.disabled) return;
    const saved = previews(this.cacheKey).find(row => sameSource(row, key)
      && (!listed || (row.logicalDeviceId ?? null) === (listed.logicalDeviceId ?? null)));
    if (saved || !listed || listed.logicalDeviceId != null
      || (!listed.previewOnly && !eligiblePendingBlank(listed))) return saved;

    // Pending edits have no server layout to project. Require an independent
    // detail confirmation and revalidate the owner's actual draft on each read.
    const card = confirmedPendingCards(this.cacheKey).find(row => sameSource(row, key));
    if (!card) return;
    try {
      const base = originalDraftKey(card, this.data.auth);
      if (!base) return;
      const raw = localStorage.getItem(originalPendingDraftKey(base));
      if (!raw) return;
      const canvas = restoreSavedBlankCanvas(raw);
      if (!canvas) return;
      const { entries, skin: config = {} } = canvas;
      return { ...card, pendingCanvasPreview: true, snapshot: { ...card.snapshot,
        layout: { format: 'dashboard', data: { dashboard: entries.map(entry => entry.widget), config } } } };
    } catch { return; }
  }

  private displayCards(cache?: string): LegacyImportRecord[] {
    // Only summaries belong on the home page. A cached row cannot grant
    // permission to issue commands, even after a cold start.
    const rows = previews(cache).map(row => ({ ...row, snapshot: { ...row.snapshot,
      layout: { format: 'dashboard' } } }));
    // Detail previews are MRU. Keep the directory's positions on cold
    // start, and the existing list's positions (including links) in-session.
    const available = new Map<string, LegacyImportRecord>();
    for (const row of directoryCards(cache)) available.set(sourceKeyOf(row), row);
    for (const row of this.records.value) if (!row.previewOnly) available.set(sourceKeyOf(row), row);
    for (const row of rows) available.set(sourceKeyOf(row), row);
    const display: LegacyImportRecord[] = [];
    for (const row of this.records.value) {
      const item = available.get(sourceKeyOf(row));
      if (item) { display.push(item); available.delete(sourceKeyOf(row)); }
    }
    return [...display, ...available.values()];
  }

  private retireInventory(): void {
    const pages = this.loadTask?.scan.pages;
    this.loadTask = undefined;
    pages?.next(undefined);
    pages?.complete();
  }

  load(): Promise<LegacyImportRecord[]> {
    const epoch = this.data.sessionEpoch;
    const cache = this.cacheKey;
    if (this.loadTask?.epoch === epoch && this.loadTask.cache === cache) return this.loadTask.promise;
    const revision = this.inventoryRevision;
    const scan: InventoryRead = {
      retired: new Set(), denied: new Set(),
      pages: new BehaviorSubject<ReadonlyMap<string, LegacyImportRecord> | undefined>(undefined),
    };
    const promise = this.loadPages(epoch, cache, revision, scan).catch(error => {
      if (revision !== this.inventoryRevision && this.data.sessionEpoch === epoch && cache === this.cacheKey) return this.records.value;
      if (this.data.auth?.accessToken && this.data.sessionEpoch === epoch && cache === this.cacheKey) {
        this.loadedEpoch = undefined;
        if (interrupted(error)) {
          this.records.next(this.displayCards(cache));
        } else {
          this.inventoryRevision++;
          keepListedPreviews(cache, []);
          forgetDirectoryCards(cache);
          this.invalidated.next(null);
          this.records.next([]);
        }
      }
      throw error;
    }).finally(() => {
      if (this.loadTask?.promise === promise) this.retireInventory();
    });
    this.loadTask = { epoch, cache, promise, scan };
    // A live inventory always wins. A cold start can show read-only tiles
    // while the first page is still in flight without marking the list loaded.
    if (cache && this.data.auth?.accessToken && !this.records.value.length && this.loadedEpoch === undefined) {
      const cards = this.displayCards(cache);
      if (cards.length) this.records.next(cards);
    }
    return promise;
  }

  async detail(source: LegacySource, displayOnlyFallback = false): Promise<LegacyImportRecord> {
    if (!displayOnlyFallback) return this.readDetail(source);
    // The detail route and its cached device page can be live together.
    // Coalesce display reads only. Enrollment always performs a fresh GET.
    const key = legacySource(source);
    const id = JSON.stringify([this.data.sessionEpoch, this.cacheKey, key.sourceCollection, key.sourceId]);
    const pending = this.displays.get(id);
    // A source can be removed and reintroduced in the same session, with
    // identical IDs. The new inventory must not join the retired request.
    const inventory = this.records.value;
    if (pending?.read.inventory === inventory) return pending.task;
    const listed = inventory.find(row => !row.previewOnly && sameSource(row, key));
    const read: DisplayRead = { source: key, inventory, revision: this.inventoryRevision,
      target: listed ? listed.logicalDeviceId ?? null : undefined };
    const task = this.readDetail(key, read);
    this.displays.set(id, { read, task });
    try { return await task; }
    finally { if (this.displays.get(id)?.task === task) this.displays.delete(id); }
  }

  private async readDetail(source: LegacySource, display?: DisplayRead): Promise<LegacyImportRecord> {
    const key = legacySource(source);
    const epoch = this.data.sessionEpoch;
    const cache = this.cacheKey;
    this.assertSession(epoch, cache);
    const revision = this.inventoryRevision;
    const sourceKey = sourceKeyOf(key);
    const token = Symbol();
    this.reading.set(sourceKey, token);
    const current = () => this.reading.get(sourceKey) === token && (display?.revision ?? revision) === this.inventoryRevision;
    const retireCard = (denied = false, disabled = false) => {
      // Binding a source retires its cached tile, not the live association.
      // An explicit denial also withdraws the route from the running inventory.
      this.loadTask?.scan.retired.add(sourceKey);
      const scan = this.loadTask?.scan;
      if ((denied || disabled) && scan) {
        scan.denied.add(sourceKey);
        if (scan.pages.value?.has(sourceKey)) scan.pages.next(scan.pages.value);
      }
      forgetDirectoryCards(cache, [key]);
      const rows = this.records.value;
      const kept = rows.filter(row => !sameSource(row, key)
        || (!denied && !disabled && !(row.previewOnly && row.snapshot.layout?.format === 'none')));
      if (denied) this.invalidated.next(key);
      if (kept.length !== rows.length) this.records.next(kept);
    };
    try {
      const response = await firstValueFrom(this.http.get<{ status: number; data: LegacyImportRecord }>(
        `${API.ACCOUNT.LEGACY_IMPORTS}/${sourceKey}`,
      ));
      this.assertSession(epoch, cache);
      const record = this.record(this.body(response));
      if (!sameSource(record, key)) throw new Error('旧设备资料不匹配，请重新选择');
      if (!current()) throw new Error('旧设备资料已更新，请重新打开');
      if (display?.target !== undefined && (record.logicalDeviceId ?? null) !== display.target) {
        // Never offer enrollment from a detail that contradicts a live binding.
        rememberPreview(cache, key);
        retireCard(true);
        throw new Error('旧设备资料已更新，请重新打开');
      }
      const listed = this.records.value.find(item => sameSource(item, key) && !item.previewOnly);
      if (record.snapshot.disabled && !listed?.snapshot.disabled) retireCard(false, true);
      else if (listed?.snapshot.disabled || record.logicalDeviceId != null) retireCard();
      if (listed?.snapshot.disabled) {
        rememberPreview(cache, key);
        return { ...record, snapshot: { ...record.snapshot, disabled: true } };
      }
      rememberPreview(cache, key, record);
      this.rememberBlankDetail(cache, record, listed);
      if (record.logicalDeviceId && listed?.logicalDeviceId === record.logicalDeviceId
        && !this.records.value.some(row => !sameSource(row, key) && row.logicalDeviceId === record.logicalDeviceId)) {
        rememberBlankLink(cache, record);
      }
      return record;
    } catch (error) {
      this.assertSession(epoch, cache);
      if (!interrupted(error)) {
        if (current()) {
          const status = responseStatus(error);
          rememberPreview(cache, key);
          retireCard(status === 401 || status === 403 || status === 404 || status === 410);
        }
      } else if (display && current()) {
        const cached = this.cachedLayout(key);
        if (cached) return cached;
      }
      throw error;
    } finally {
      if (this.reading.get(sourceKey) === token) this.reading.delete(sourceKey);
    }
  }

  private hasPendingDraft(row: LegacyImportRecord): boolean {
    try {
      const base = originalDraftKey(row, this.data.auth);
      return !!base && localStorage.getItem(originalPendingDraftKey(base)) !== null;
    } catch { return false; }
  }

  private rememberBlankDetail(cache: string | undefined, record: LegacyImportRecord, listed?: LegacyImportRecord): void {
    rememberPendingBlank(cache, record, listed);
    if (!cache || !listed || !eligiblePendingBlank(listed) || !eligiblePendingBlank(record)) return;
    const confirmed = confirmedPendingCards(cache);
    if (confirmed.some(row => sameSource(row, record))) return;
    // A full directory cache can exclude the very board just opened for editing.
    // Make room for its verified detail without removing a draft or a linked card.
    const pending = directoryCards(cache).filter(row => row.logicalDeviceId == null);
    const victim = pending.reverse().find(row => !confirmed.some(card => sameSource(card, row)))
      ?? confirmed.find(row => !this.hasPendingDraft(row));
    if (!victim) return;
    forgetDirectoryCards(cache, [victim]);
    rememberPendingBlank(cache, record, listed);
  }

  async enrollmentSource(params: ParamMap, method: 'key' | 'ble'): Promise<LegacyImportRecord> {
    const epoch = this.data.sessionEpoch, cache = this.cacheKey;
    const record = await this.detail(legacySource({
      sourceCollection: params.get('sourceCollection'), sourceId: params.get('sourceId'),
    }));
    this.assertSession(epoch, cache);
    if (!canUseLegacySource(record, method)) throw new Error('旧设备不可用，请重新核对');
    // Capture display fields at the fresh authenticated GET, before the
    // caller or a storage fallback can replace the displayed summary.
    const cover = record.logicalDeviceId == null ? {
      name: record.snapshot.displayName.trim().slice(0, 160) || '旧设备',
      icon: legacyDeviceImage(record.snapshot),
    } : undefined;
    this.enrollments.set(record, { source: legacySource(record), epoch, cache, method, cover });
    // Registration may change the source association before the panel opens.
    this.loadedEpoch = undefined;
    return record;
  }

  /** Only the exact detail read for this enrollment may reconcile a successful
   * CREATE/commit. Do not promote its full layout or a cached preview to a grant. */
  confirmEnrollment(record: LegacyImportRecord, logicalDeviceId: string): void {
    const attempt = this.enrollments.get(record);
    this.enrollments.delete(record);
    if (!attempt || !this.data.auth?.accessToken || this.data.sessionEpoch !== attempt.epoch
      || this.cacheKey !== attempt.cache || !sameSource(record, attempt.source)
      || !isLogicalDeviceReferenceId(logicalDeviceId)
      || !logicalDeviceId.startsWith(attempt.method === 'ble' ? 'ble_' : 'device_')
      || (record.logicalDeviceId && record.logicalDeviceId !== logicalDeviceId)) return;
    // A paginated read can be older than this receipt, even if it finishes
    // later. Force the next read to observe the post-registration directory.
    this.inventoryRevision++;
    this.retireInventory();
    this.loadedEpoch = undefined;
    const current = this.records.value;
    const matches = current.filter(row => sameSource(row, attempt.source));
    if (matches.length !== 1) return; // never guess or resurrect a removed source
    const [row] = matches;
    if (row.logicalDeviceId === logicalDeviceId) return;
    forgetDirectoryCards(attempt.cache, [{ ...attempt.source, logicalDeviceId }]);
    if (row.logicalDeviceId || current.some(other => other.logicalDeviceId === logicalDeviceId)) return;
    if (row.previewOnly) {
      // A failed list refresh may have replaced the summary while the server
      // was committing. Only associate an existing, still unbound projection.
      const cached = previews(attempt.cache).find(r => sameSource(r, row) && !r.logicalDeviceId);
      if (!cached) return;
    } else if (!canUseLegacySource(row, attempt.method)) return;
    const linked = { ...row, logicalDeviceId };
    // Replace only this source's unbound display cache with the sanitized
    // projection of the authenticated detail. Never write raw enrollment data.
    rememberPreview(attempt.cache, attempt.source, { ...record, logicalDeviceId });
    rememberBlankLink(attempt.cache, { ...record, logicalDeviceId });
    if (row.previewOnly && attempt.cover) {
      this.receiptCovers.set(logicalDeviceId, { source: attempt.source, cover: attempt.cover });
    }
    this.invalidated.next(attempt.source);
    this.records.next(current.map(item => item === row ? linked : item));
  }

  /** Display only. No enrollment evidence is serialized onto the layout preview. */
  enrollmentCover(record: LegacyImportRecord): EnrollmentCover | undefined {
    if (!record.previewOnly || !record.logicalDeviceId) return;
    const receipt = this.receiptCovers.get(record.logicalDeviceId);
    return receipt && sameSource(record, receipt.source) ? receipt.cover : undefined;
  }

  linkedTo(logicalDeviceId: string) {
    // The inventory carries layout.format but deliberately omits layout.data.
    if (this.loadedEpoch !== this.data.sessionEpoch) void this.load().catch(() => undefined);
    return this.records.pipe(map(records => {
      const matches = records.filter(record => record.logicalDeviceId === logicalDeviceId);
      return matches.length === 1 ? matches[0] : undefined;
    }));
  }

  /** Resolve the preview button only after this device's existing display
   * read settles. Never initiate a second detail request or await enrollment. */
  async refreshLinkedLayout(logicalDeviceId: string): Promise<void> {
    const rows = await this.load();
    if (rows !== this.records.value) return;
    const matches = rows.filter(row => row.logicalDeviceId === logicalDeviceId);
    if (matches.length !== 1) return;
    for (const { read, task } of this.displays.values()) {
      if (read.inventory === rows && sameSource(read.source, matches[0])) {
        await task;
        return;
      }
    }
  }

  linkedLayout(logicalDeviceId: string, onOpening?: (summary: LegacyImportRecord) => void) {
    return defer(() => {
      const epoch = this.data.sessionEpoch, cache = this.cacheKey;
      let previous: LegacySource | undefined;
      return this.linkedTo(logicalDeviceId).pipe(switchMap(record => {
        if (!this.data.auth?.accessToken || this.data.sessionEpoch !== epoch || this.cacheKey !== cache) return of(undefined);
        const opening = !previous;
        const replaced = previous && record && !sameSource(previous, record);
        previous = record;
        const load = this.loadTask;
        if (opening && !record && onOpening && cache && load?.epoch === epoch && load.cache === cache
            && !this.records.value.some(row => row.logicalDeviceId === logicalDeviceId)) {
          // Only advertise a title from this session's authenticated page. Later pages can
          // still contradict the association. Never use it for detail reads or permissions.
          return load.scan.pages.pipe(map(rows => {
            if (!rows || !this.data.auth?.accessToken || this.data.sessionEpoch !== epoch || this.cacheKey !== cache) return undefined;
            const hits = [...rows.values()].filter(row => row.logicalDeviceId === logicalDeviceId);
            const card = hits.length === 1 ? hits[0] : undefined;
            return card && !card.snapshot.disabled && card.snapshot.layout && card.snapshot.layout.format !== 'none'
              && !load.scan.denied.has(sourceKeyOf(card)) ? card : undefined;
          }), distinctUntilChanged(), switchMap(card => {
            if (!card) return of(undefined);
            onOpening({ ...legacySource(card), logicalDeviceId, previewOnly: true,
              snapshot: { displayName: card.snapshot.displayName, disabled: true } });
            return EMPTY;
          }));
        }
        if (!record?.snapshot.layout || record.snapshot.layout.format === 'none') return of(record);
        if (record.previewOnly) {
          return of(previews(this.cacheKey).find(row => sameSource(row, record) && row.logicalDeviceId === logicalDeviceId));
        }
        // Retire the old controls immediately on reassignment or disablement.
        // The inventory takes precedence over a stale enabled detail response.
        const detail = from(this.detail(record, !record.snapshot.disabled)).pipe(
          map(row => row.logicalDeviceId === logicalDeviceId ? row : undefined),
          catchError(() => of(this.loadedEpoch === this.data.sessionEpoch ? record : undefined)),
        );
        if (replaced || record.snapshot.disabled) return detail.pipe(startWith(record));
        // Home has usually finished listing devices by the time a card is
        // opened. Paint only its sanitized, disabled projection while the
        // authenticated detail is in flight. A later directory refresh must
        // not replace an already live board (or its editor) with a preview.
        if (opening) {
          const preview = this.cachedLayout(record);
          if (preview?.logicalDeviceId === logicalDeviceId) return detail.pipe(startWith(preview));
          onOpening?.(record);
        }
        return detail;
      }));
    });
  }

  private async loadPages(epoch: number, cache: string | undefined, revision: number, scan: InventoryRead): Promise<LegacyImportRecord[]> {
    const records = new Map<string, LegacyImportRecord>();
    let cursor: string | null = null;
    const seen = new Set<string>();
    do {
      this.assertSession(epoch, cache);
      const response = await firstValueFrom(this.http.get<{
        status: number; data: { items: LegacyImportRecord[]; nextCursor: string | null };
      }>(API.ACCOUNT.LEGACY_IMPORTS, { params: cursor ? { cursor } : {} }));
      this.assertSession(epoch, cache);
      if (this.inventoryRevision !== revision) return this.records.value;
      const page = this.body(response);
      if (!Array.isArray(page.items) || (page.nextCursor !== null && typeof page.nextCursor !== 'string')) {
        throw new Error('旧设备列表响应无效');
      }
      for (const value of page.items) {
        const record = this.record(value);
        records.set(`${record.sourceCollection}/${record.sourceId}`, record);
      }
      cursor = page.nextCursor;
      if (cursor !== null) {
        if (!cursor || seen.has(cursor)) throw new Error('旧设备列表分页未完成');
        seen.add(cursor);
        scan.pages.next(records);
      }
    } while (cursor !== null);
    for (const key of scan.denied) records.delete(key);
    const result = [...records.values()];
    this.reconcileDisplays(cache, result, records);
    // Prefer previously confirmed pending edits only in the bounded offline projection.
    // Neither local draft presence nor the directory can establish a blank baseline.
    const edited = new Set(confirmedPendingCards(cache).filter(row => this.hasPendingDraft(row)).map(sourceKeyOf));
    const preferred: LegacyImportRecord[] = [], rest: LegacyImportRecord[] = [];
    for (const row of result) {
      const key = sourceKeyOf(row);
      if (scan.retired.has(key)) continue;
      if (edited.has(key) && eligiblePendingBlank(row)) preferred.push(row);
      else rest.push(row);
    }
    saveDirectoryCards(cache, preferred.concat(rest), row => {
      try {
        const base = originalDraftKey(row, this.data.auth);
        return !!base && !!row.logicalDeviceId && localStorage.getItem(originalLinkedBlankDraftKey(base, row.logicalDeviceId)) !== null;
      } catch { return false; }
    });
    keepListedPreviews(cache, result);
    this.loadedEpoch = epoch;
    this.records.next(result);
    return result;
  }

  private reconcileDisplays(cache: string | undefined, result: LegacyImportRecord[],
    records: Map<string, LegacyImportRecord>, partial = false, rejected?: ReadonlySet<string>): void {
    const before = new Map(this.records.value.map(row => [sourceKeyOf(row), row]));
    for (const row of previews(cache)) if (!before.has(sourceKeyOf(row))) before.set(sourceKeyOf(row), row);
    const priorRevision = this.inventoryRevision++;
    const withdrawn = new Set<string>();
    const pending = new Set(confirmedPendingCards(cache).map(sourceKeyOf));
    for (const [key, previous] of before) {
      const listed = records.get(key);
      if (partial && !listed && !rejected?.has(key)) continue;
      if (!listed || (previous.logicalDeviceId ?? null) !== (listed.logicalDeviceId ?? null)
        || (pending.has(key) && !eligiblePendingBlank(listed))
        || (listed.snapshot.disabled && (previous.previewOnly || !previous.snapshot.disabled))
        || (listed.snapshot.layout?.format === 'none' && previous.snapshot.layout
          && previous.snapshot.layout.format !== 'none')) {
        withdrawn.add(key);
        this.invalidated.next(legacySource(previous));
      }
    }
    // Keep display reads across unchanged bindings or unrelated receipts.
    // Enrollment requests never cross a directory revision.
    for (const { read } of this.displays.values()) {
      const key = sourceKeyOf(read.source);
      const listed = records.get(key);
      if (read.revision !== priorRevision || withdrawn.has(key) || listed?.snapshot.disabled) continue;
      if (listed) {
        if (!before.has(key)) continue;
        read.target = listed.logicalDeviceId ?? null;
      } else if (!partial) continue;
      read.revision = this.inventoryRevision;
      read.inventory = result;
    }
  }

  private async post<T>(path: string, input: unknown): Promise<T> {
    const url = new URL(API.ACCOUNT.LEGACY_IMPORTS);
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) {
      throw new Error('旧账号验证和同步需要 HTTPS 安全连接');
    }
    const epoch = this.data.sessionEpoch, cache = this.cacheKey;
    this.assertSession(epoch, cache);
    const response = await firstValueFrom(this.http.post<{ status: number; data: T }>(
      API.ACCOUNT.LEGACY_IMPORTS + path, input,
    ));
    this.assertSession(epoch, cache);
    return this.body(response);
  }

  private record(value: LegacyImportRecord): LegacyImportRecord {
    legacySource(value);
    if (!value.snapshot || typeof value.snapshot.displayName !== 'string') throw new Error('旧设备资料响应无效');
    if (value.previewOnly !== undefined || value.pendingCanvasPreview !== undefined
      || (value.logicalDeviceId != null && typeof value.logicalDeviceId !== 'string')
      || (value.snapshot.issues !== undefined && !Array.isArray(value.snapshot.issues))) {
      throw new Error('旧设备资料响应无效');
    }
    return value;
  }

  private body<T>(response: { status: number; data: T }): T {
    if (response?.status !== 200 || response.data == null) throw new Error('旧设备迁移响应无效');
    return response.data;
  }

  private assertSession(epoch: number, cache: string | undefined): void {
    if (!this.data.auth?.accessToken || this.data.sessionEpoch !== epoch || cache !== this.cacheKey) {
      throw new Error('登录账号已改变，请重新打开迁移页面');
    }
  }
}
