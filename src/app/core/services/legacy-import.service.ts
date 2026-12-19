import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { Injectable } from '@angular/core';
import { ParamMap } from '@angular/router';
import { BehaviorSubject, catchError, defer, firstValueFrom, from, map, of, startWith, switchMap } from 'rxjs';
import { API } from '../../configs/api.config';
import { legacyDeviceImage } from '../model/legacy-device-image';
import { LegacyImportPreview, LegacyImportRecord, LegacyImportSync, LegacySource, legacySource, canUseLegacySource } from '../model/legacy-import.model';
import { DataService } from './data.service';
import { GatewayHttpError } from '../model/response.model';
import {
  directoryCards, forgetDirectoryCards, keepListedPreviews, previewKey, previews,
  rememberPreview, sameSource, saveDirectoryCards,
} from './legacy-layout-preview';
import { isLogicalDeviceReferenceId } from '../protocol/device-v2/logical-device-reference';

type EnrollmentCover = Readonly<{ name: string; icon: string }>;

function interrupted(error: unknown): boolean {
  const status = error instanceof HttpErrorResponse ? error.status
    : error instanceof GatewayHttpError ? error.httpStatus : undefined;
  return status !== undefined && [0, 408, 502, 503, 504].includes(status);
}

@Injectable({ providedIn: 'root' })
export class LegacyImportService {
  readonly records = new BehaviorSubject<LegacyImportRecord[]>([]);
  private loadedEpoch?: number;
  private inventoryRevision = 0;
  private readonly enrollments = new WeakMap<LegacyImportRecord, {
    source: LegacySource; epoch: number; cache?: string; method: 'key' | 'ble';
    cover?: EnrollmentCover;
  }>();
  private readonly receiptCovers = new Map<string, { source: LegacySource; cover: EnrollmentCover }>();
  private readonly reading = new Map<string, symbol>();
  private readonly displays = new Map<string, { inventory: LegacyImportRecord[]; task: Promise<LegacyImportRecord> }>();
  private get cacheKey() { return previewKey(this.data.auth, API.ACCOUNT.LEGACY_IMPORTS); }
  private loadTask?: { epoch: number; cache?: string; promise: Promise<LegacyImportRecord[]>; retired: Set<string> };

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
      if (!data.auth || data.sessionEpoch !== epoch || cache !== this.cacheKey) {
        if (!data.auth || cache !== this.cacheKey) {
          keepListedPreviews(cache, []);
          forgetDirectoryCards(cache);
        }
        this.inventoryRevision++;
        this.loadedEpoch = undefined;
        this.loadTask = undefined;
        this.reading.clear();
        this.displays.clear();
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
    if (Array.isArray(result?.results) && result.results.some(item => item?.record)) {
      // A completed import can link a device without revisiting the home tab.
      // Retire any inventory GET started before the write, including empty lists.
      this.loadTask = undefined;
      this.loadedEpoch = undefined;
      this.inventoryRevision++;
      const bySource = new Map(this.records.value.map(row => [row.sourceCollection + '/' + row.sourceId, row]));
      const changed: LegacySource[] = [];
      for (const item of result.results) {
        if (!item?.record || item.code) continue;
        const row = this.record(item.record);
        changed.push(row);
        bySource.set(row.sourceCollection + '/' + row.sourceId, row);
      }
      const rows = [...bySource.values()];
      // An incremental receipt can retire a binding but isn't a full inventory.
      forgetDirectoryCards(cache, changed);
      keepListedPreviews(cache, rows);
      this.records.next(rows);
    }
    return result;
  }

  load(): Promise<LegacyImportRecord[]> {
    const epoch = this.data.sessionEpoch;
    const cache = this.cacheKey;
    if (this.loadTask?.epoch === epoch && this.loadTask.cache === cache) return this.loadTask.promise;
    const revision = this.inventoryRevision;
    const retired = new Set<string>();
    const promise = this.loadPages(epoch, cache, revision, retired).catch(error => {
      if (revision !== this.inventoryRevision && this.data.sessionEpoch === epoch && cache === this.cacheKey) return this.records.value;
      if (this.data.auth?.accessToken && this.data.sessionEpoch === epoch && cache === this.cacheKey) {
        this.loadedEpoch = undefined;
        if (interrupted(error)) {
          // Only summaries belong on the home page. A cached row cannot grant
          // permission to issue commands, even after a cold start.
          const rows = previews(cache).map(row => ({ ...row, snapshot: { ...row.snapshot,
            layout: { format: 'dashboard' } } }));
          // A temporary list failure cannot invalidate an in-flight detail
          // read. A linked summary can also be the only route while the
          // ordinary device directory is still loading. Detail always rechecks.
          // Detail previews are MRU. Keep the directory's positions on cold
          // start, and the existing list's positions (including links) in-session.
          const id = (row: LegacySource) => row.sourceCollection + '/' + row.sourceId;
          const available = new Map<string, LegacyImportRecord>();
          for (const row of directoryCards(cache)) available.set(id(row), row);
          for (const row of this.records.value) if (!row.previewOnly) available.set(id(row), row);
          for (const row of rows) available.set(id(row), row);
          const display: LegacyImportRecord[] = [];
          for (const row of this.records.value) {
            const item = available.get(id(row));
            if (item) { display.push(item); available.delete(id(row)); }
          }
          this.records.next([...display, ...available.values()]);
        } else {
          this.inventoryRevision++;
          keepListedPreviews(cache, []);
          forgetDirectoryCards(cache);
          this.records.next([]);
        }
      }
      throw error;
    }).finally(() => {
      if (this.loadTask?.promise === promise) this.loadTask = undefined;
    });
    this.loadTask = { epoch, cache, promise, retired };
    return promise;
  }

  async detail(source: LegacySource, displayOnlyFallback = false): Promise<LegacyImportRecord> {
    if (!displayOnlyFallback) return this.readDetail(source, false);
    // The detail route and its cached device page can be live together.
    // Coalesce display reads only. Enrollment always performs a fresh GET.
    const key = legacySource(source);
    const id = JSON.stringify([this.data.sessionEpoch, this.cacheKey, key.sourceCollection, key.sourceId]);
    const pending = this.displays.get(id);
    // A source can be removed and reintroduced in the same session, with
    // identical IDs. The new inventory must not join the retired request.
    const inventory = this.records.value;
    if (pending?.inventory === inventory) return pending.task;
    const task = this.readDetail(key, true);
    this.displays.set(id, { inventory, task });
    try { return await task; }
    finally { if (this.displays.get(id)?.task === task) this.displays.delete(id); }
  }

  private async readDetail(source: LegacySource, displayOnlyFallback: boolean): Promise<LegacyImportRecord> {
    const key = legacySource(source);
    const epoch = this.data.sessionEpoch;
    const cache = this.cacheKey;
    this.assertSession(epoch, cache);
    const revision = this.inventoryRevision;
    const sourceKey = key.sourceCollection + '/' + key.sourceId;
    const token = Symbol();
    this.reading.set(sourceKey, token);
    const current = () => this.reading.get(sourceKey) === token && revision === this.inventoryRevision;
    const retireCard = () => {
      // A list begun before this detail cannot reinstate a denied summary.
      this.loadTask?.retired.add(sourceKey);
      forgetDirectoryCards(cache, [key]);
      const rows = this.records.value;
      const kept = rows.filter(row => !(row.previewOnly && row.snapshot.layout?.format === 'none' && sameSource(row, key)));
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
      const listed = this.records.value.find(item => sameSource(item, key) && !item.previewOnly);
      if (listed?.snapshot.disabled || record.snapshot.disabled || record.logicalDeviceId != null) retireCard();
      if (listed?.snapshot.disabled) {
        rememberPreview(cache, key);
        return { ...record, snapshot: { ...record.snapshot, disabled: true } };
      }
      rememberPreview(cache, key, record);
      return record;
    } catch (error) {
      this.assertSession(epoch, cache);
      if (!interrupted(error)) {
        if (current()) { retireCard(); rememberPreview(cache, key); }
      } else if (displayOnlyFallback) {
        const cached = previews(cache).find(row => sameSource(row, key));
        if (cached) return cached;
      }
      throw error;
    } finally {
      if (this.reading.get(sourceKey) === token) this.reading.delete(sourceKey);
    }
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
    this.loadTask = undefined;
    this.loadedEpoch = undefined;
    forgetDirectoryCards(attempt.cache, [attempt.source]);
    const current = this.records.value;
    const matches = current.filter(row => sameSource(row, attempt.source));
    if (matches.length !== 1) return; // never guess or resurrect a removed source
    const [row] = matches;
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
    if (row.previewOnly && attempt.cover) {
      this.receiptCovers.set(logicalDeviceId, { source: attempt.source, cover: attempt.cover });
    }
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

  linkedLayout(logicalDeviceId: string) {
    return defer(() => {
      let previous: LegacySource | undefined;
      return this.linkedTo(logicalDeviceId).pipe(switchMap(record => {
        const replaced = previous && record && !sameSource(previous, record);
        previous = record;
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
        return replaced || record.snapshot.disabled ? detail.pipe(startWith(record)) : detail;
      }));
    });
  }

  private async loadPages(epoch: number, cache: string | undefined, revision: number, retired: Set<string>): Promise<LegacyImportRecord[]> {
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
      }
    } while (cursor !== null);
    const result = [...records.values()];
    this.inventoryRevision++;
    saveDirectoryCards(cache, result.filter(row => !retired.has(row.sourceCollection + '/' + row.sourceId)));
    keepListedPreviews(cache, result);
    this.loadedEpoch = epoch;
    this.records.next(result);
    return result;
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
    if (value.previewOnly !== undefined || (value.logicalDeviceId != null && typeof value.logicalDeviceId !== 'string')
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
