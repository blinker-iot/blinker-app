// Run with node tools/history-baseline.mjs. Synthetic HTTP, device metadata and app lifecycle.
// Timings include JIT change detection + jsdom, not device paint or network latency.
import { beforeAll, afterEach, describe, expect, it, vi } from 'vitest';
import { readFile } from 'node:fs/promises';
import { ChangeDetectorRef, ɵresolveComponentResources as resolveResources, type Type } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, provideRouter, Router } from '@angular/router';
import type { HttpClient } from '@angular/common/http';
import { provideIonicAngular } from '@ionic/angular/standalone';
import { BehaviorSubject, NEVER, of, Subject, throwError } from 'rxjs';
import { DeviceStoragePage } from '../src/app/sections/device/device-storage/device-storage.page';
import { DeviceTrendsPage } from '../src/app/sections/device/device-trends/device-trends.page';
import { AppVisibilityService } from '../src/app/core/services/app-visibility.service';
import { DataService } from '../src/app/core/services/data.service';
import { DeviceV2ManifestCache } from '../src/app/core/services/device-v2-manifest-cache.service';
import { DeviceV2HistoryService } from '../src/app/core/services/device-v2-history.service';
import { DeviceV2PeriodicHistoryService } from '../src/app/core/services/device-v2-periodic-history.service';

type View = 'storage' | 'trends';
const id = 'device_fixture', fingerprint = 'a'.repeat(64), label = '同名温度🌡️';
const note = '👩🏽‍🔬e\u0301'.repeat(14) + '🍵'; // 256 UTF-8 bytes, ZWJ and combining mark intact.
const end = Date.UTC(2026, 10, 1, 6, 30);
const keys = ['inside', 'outside'];
const source = { source: 'broker-telemetry', timeBasis: 'serverReceivedAt', timeQuality: 'receipt-only' };
const limits = { maxAgeMs: 2592000000, maxRecords: 200000 };

beforeAll(async () => {
  // Vitest does not run the Angular compiler's constructor-metadata pass.
  for (const [page, deps] of [
    [DeviceStoragePage, [DeviceV2HistoryService, DeviceV2ManifestCache]],
    [DeviceTrendsPage, [DeviceV2PeriodicHistoryService]],
  ] as const) {
    const tokens = [ActivatedRoute, DataService, ...deps, AppVisibilityService, Router];
    Object.defineProperty(page, 'ctorParameters', { value: () => tokens.map(type => ({ type })) });
  }
  await resolveResources(async url => {
    const match = /^\.\/(device-storage|device-trends)\.page\.(html|scss)$/.exec(url);
    if (!match) throw Error('Unexpected template in history fixture');
    return match[2] === 'scss' ? '' : readFile('src/app/sections/device/' + match[1] + '/' + url.slice(2), 'utf8');
  });
});
afterEach(() => vi.restoreAllMocks());

function textValue(value: string) {
  const bytes = Buffer.from(value);
  const header = bytes.length < 24 ? [0x60 + bytes.length] : bytes.length < 256
    ? [0x78, bytes.length] : [0x79, bytes.length >> 8, bytes.length & 255];
  return { type: 5, value, cbor: Buffer.concat([Buffer.from(header), bytes]).toString('base64url') };
}
function row(view: View, index: number, to: number, invalid = false) {
  const common = { id: String(9223372036854775807n - BigInt(index)), key: keys[index % 2],
    manifestFingerprint: fingerprint, segmentId: index === 99
      ? '00000000-1234-4234-9234-123456789abc' : '12345678-1234-4234-9234-123456789abc' };
  const at = to - (index + 1) * 60000;
  if (view === 'storage') return { ...common, kind: 0, type: 5, state: textValue(invalid ? note + 'x' : note),
    revision: 500 - index, observedAt: at, event: 'change' };
  const value = index % 24;
  return { ...common, type: 2, state: { type: 2, value, cbor: Buffer.from([value]).toString('base64url') },
    streamId: 1, epoch: 1, policyRevision: 1, sampleSequence: 500 - index, monotonicMs: (500 - index) * 60000,
    effectiveIntervalMs: 60000, receivedAt: at };
}

function fixtureApi(view: View, total: number) {
  const fields = keys.map(key => ({ key, type: view === 'storage' ? 5 : 2 }));
  const reads: URLSearchParams[] = [];
  const api = {
    fields, reads, total, fault: '' as '' | 'offline' | 'repeat' | 'oversize' | 'stall',
    put: vi.fn(() => { throw Error('Read-only fixture'); }),
    get(url: string) {
      const response = (detail: unknown) => of({ status: 200, headers: { get: () => 'private, no-store' },
        body: { message: 1000, detail } });
      const { pathname, searchParams: params } = new URL(url, 'https://fixture.invalid');
      const root = '/api/v2/devices/' + id + '/';
      if (view === 'trends' && pathname === root + 'periodic-history-policy') {
        return response({ ...source, fields, logicalDeviceId: id, manifestFingerprint: fingerprint, canConfigure: false,
          policy: { revision: 1, enabled: true, manifestFingerprint: fingerprint, keys, intervalMs: 60000, updatedAt: 1000 },
          runtime: { phase: 'active', failures: 0 }, limits: { ...limits, maxFields: 4, intervalMs: 60000 } });
      }
      expect(pathname).toBe(root + (view === 'trends' ? 'periodic-history' : 'state-history'));
      expect(params.get('limit')).toBe('50');
      reads.push(params);
      if (api.fault === 'stall') return NEVER;
      if (api.fault === 'offline') return throwError(() => Error('offline'));
      const from = Number(params.get('from')), to = Number(params.get('to'));
      const offset = Number(Buffer.from(params.get('before') ?? '', 'base64url').toString());
      // Model a byte-limited response. A short page may still have a cursor.
      const size = Math.min(view === 'storage' ? 25 : 50, api.total - offset);
      const items = Array.from({ length: size }, (_, i) =>
        row(view, i + (api.fault === 'repeat' ? 0 : offset), to, api.fault === 'oversize'));
      const nextCursor = offset + size < api.total ? Buffer.from(String(offset + size)).toString('base64url') : null;
      return response({ logicalDeviceId: id, from, to, items, nextCursor, ...(view === 'storage'
        ? { retention: { ...limits, maxRecords: 10000 }, source: 'broker-state', timeBasis: 'serverAcceptedAt', recordedTypes: [0,1,2,3,4,5] }
        : { ...source, retention: limits, recordedTypes: [1,2,3,4] }) });
    },
  };
  return api;
}

async function open(view: View, total: number) {
  vi.spyOn(Date, 'now').mockReturnValue(end);
  const api = fixtureApi(view, total), http = api as unknown as HttpClient;
  const capabilities = api.fields.map(field => ({ ...field, kind: 0, displayName: label }));
  const device = { config: { mode: 'bbp2' }, displayMetadata: { name: '测试设备', capabilities } };
  const data = { auth: { uuid: 'fixture' }, sessionEpoch: 1, authDataChanged: new Subject<void>(),
    deviceDataLoader: new BehaviorSubject(true), device: { dict: { [id]: device } } };
  const active = new BehaviorSubject(true);
  const component: Type<DeviceStoragePage | DeviceTrendsPage> = view === 'storage' ? DeviceStoragePage : DeviceTrendsPage;
  await TestBed.configureTestingModule({ imports: [component], providers: [
    provideRouter([]), provideIonicAngular({ animated: false }),
    { provide: ActivatedRoute, useValue: { snapshot: { paramMap: { get: () => id } } } },
    { provide: DataService, useValue: data }, { provide: AppVisibilityService, useValue: { active } },
    { provide: DeviceV2ManifestCache, useValue: { load: () => ({ fields: capabilities }) } },
    { provide: DeviceV2HistoryService, useValue: new DeviceV2HistoryService(http) },
    { provide: DeviceV2PeriodicHistoryService, useValue: new DeviceV2PeriodicHistoryService(http) },
  ] }).compileComponents();
  const fixture = TestBed.createComponent(component), page = fixture.componentInstance;
  const element: HTMLElement = fixture.nativeElement;
  const count = (selector: string) => element.querySelectorAll(selector).length;
  const settle = async () => {
    await fixture.whenStable();
    expect(page.state().busy).toBe(false);
    expect(api.put).not.toHaveBeenCalled();
  };
  const click = async (selector: string) => {
    const button = element.querySelector<HTMLButtonElement>(selector);
    expect(button?.disabled, selector).toBe(false);
    button!.click();
    await settle();
  };
  fixture.autoDetectChanges();
  page.ionViewWillEnter();
  await settle();
  expect(page.state().ready, page.state().error).toBe(true);
  // Target the page view, not the TestBed wrapper's host view.
  const detector = fixture.debugElement.injector.get(ChangeDetectorRef);
  const renderAlias = (name: string) => {
    capabilities[0].displayName = name;
    detector.detectChanges();
  };
  return { page, api, element, count, active, settle, click, renderAlias };
}

// Report median warm operations, not CI thresholds. Keep work observable and deterministic.
function measure(repeat: number, work: () => number) {
  const samples: number[] = [];
  let output = 0;
  for (let i = 0; i < 8; i++) {
    const started = performance.now();
    for (let j = 0; j < repeat; j++) output += work();
    if (i) samples.push((performance.now() - started) / repeat);
  }
  expect(output).toBeGreaterThan(0);
  return +samples.sort((a, b) => a - b)[3].toFixed(3);
}

describe.each(['storage', 'trends'] as const)('%s history baseline', view => {
  it('loads real decoder pages up to the UI cap, then stops without another read', async () => {
    const started = performance.now();
    const f = await open(view, view === 'storage' ? 200 : 250);
    const pages = view === 'storage' ? 8 : 4;
    for (let i = 1; i < pages; i++) await f.click('.load-more-action');
    const mountAndLoadMs = +(performance.now() - started).toFixed(1);
    const rows = f.page.state().rows;
    expect(rows).toHaveLength(200);
    expect(f.count('.history-row')).toBe(200);
    expect(rows.at(-1)!.id).toBe('9223372036854775608');
    expect(f.count('.bounded-note')).toBe(view === 'storage' ? 0 : 1);
    expect(f.count('.load-more-action')).toBe(0);
    await f.page.loadMore();
    expect(f.api.reads).toHaveLength(pages);
    expect(new Set(f.api.reads.map(p => p.get('before'))).size).toBe(pages);
    expect([...f.element.querySelectorAll('.history-main strong')].map(el => el.textContent))
      .toEqual(rows.map(row => label + '（' + row.key + '）'));
    const page = f.page;
    const format200Ms = measure(12, () => {
      let length = 0;
      for (const row of rows) {
        const at = 'observedAt' in row ? row.observedAt : row.receivedAt;
        length += page.localText(at).length + page.utcDate(at).length;
      }
      return length;
    });
    // Change an actual input to the label formatter, keeping rows and cursors fixed.
    const observed: string[] = [];
    const aliasUpdate200Ms = measure(1, () => {
      f.renderAlias(observed.length % 2 ? '探头二' : '探头一');
      const name = f.element.querySelector('.history-main strong')!.textContent!;
      observed.push(name);
      return name.length;
    });
    expect(observed).toEqual(Array(4).fill(['探头一', '探头二']).flat());
    await f.settle();
    expect(f.api.reads).toHaveLength(pages);
    const metrics = { view, pages, mountAndLoadMs, format200Ms, aliasUpdate200Ms };
    if (page instanceof DeviceStoragePage) {
      expect(Buffer.byteLength(note)).toBe(256);
      expect([...f.element.querySelectorAll('.history-main span')].map(el => el.textContent))
        .toEqual(Array(200).fill(note));
      const values200Ms = measure(12, () =>
        page.state().rows.reduce((n, row) => n + page.valueLabel(row).length + page.blankTextLabel(row).length, 0));
      console.log('HISTORY_BASELINE', JSON.stringify({ ...metrics, values200Ms }));
    } else {
      expect(f.count('.chart-card')).toBe(2);
      expect(f.count('svg circle')).toBe(200);
      // One reading has its own segment. Neither neighbor may connect to it.
      const paths = [...f.element.querySelectorAll('.chart-card svg path')];
      expect(paths).toHaveLength(4);
      expect(paths.map(path => (path.getAttribute('d')!.match(/ L/g) ?? []).length)
        .sort((a, b) => a - b)).toEqual([0, 48, 49, 99]);
      const curves200Ms = measure(10, () => page.curves.reduce((n, curve) => n + curve.dots.length, 0));
      console.log('HISTORY_BASELINE', JSON.stringify({ ...metrics, curves200Ms }));
    }
  });

  it('rejects overlapping pages, recovers from offline and retries only on user action', async () => {
    const f = await open(view, 80);
    f.api.fault = 'repeat';
    await f.click('.load-more-action');
    expect(f.page.state().error).not.toBe('');
    expect(f.page.state().nextCursor).toBeNull();
    expect(f.count('.history-row, .chart-card, .empty-state, .query-loading')).toBe(0);
    f.api.fault = 'offline';
    await f.click('.refresh-action');
    expect(f.page.state().error).not.toBe('');
    f.active.next(false); f.active.next(true); await f.settle();
    expect(f.api.reads).toHaveLength(3);
    const start = performance.now();
    f.api.fault = ''; f.api.total = 0;
    await f.click('.refresh-action');
    expect(f.count('.surface-card.empty-state')).toBe(1);
    expect(f.count('.history-row, .chart-card, .error-note')).toBe(0);
    f.api.total = 1;
    await f.click('.refresh-action');
    const retryThroughEmptyMs = +(performance.now() - start).toFixed(1);
    expect(f.count('.history-row')).toBe(1);
    expect(f.api.reads.map(p => p.has('before'))).toEqual([false, true, false, false, false]);
    console.log('HISTORY_BASELINE', JSON.stringify({ view, retryThroughEmptyMs }));
  });

  it('releases the busy state after the service timeout and accepts a single retry', async () => {
    const f = await open(view, 1);
    const button = f.element.querySelector<HTMLButtonElement>('.refresh-action')!;
    f.api.fault = 'stall';
    // RxJS asyncScheduler uses an interval. Do not advance the DOM or application clock.
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      button.click(); button.click();
      await vi.advanceTimersByTimeAsync(14999);
      expect(f.api.reads).toHaveLength(2);
      expect(f.page.state().busy).toBe(true);
      await vi.advanceTimersByTimeAsync(1);
    } finally { vi.useRealTimers(); }
    await f.settle();
    expect(f.page.state().error).not.toBe('');
    expect(f.count('.history-row, .chart-card, .query-loading')).toBe(0);
    f.api.fault = '';
    await f.click('.refresh-action');
    expect(f.api.reads).toHaveLength(3);
    expect(f.count('.history-row')).toBe(1);
  });

  it('reformats a retained UTC window after a local time zone change', async () => {
    const offset = vi.spyOn(Date.prototype, 'getTimezoneOffset').mockReturnValue(0);
    const f = await open(view, 2);
    const time = () => f.element.querySelector('time')!;
    const utc = time().dateTime;
    expect(time().textContent).toContain('06:29:00.000 UTC+00:00');
    f.active.next(false); offset.mockReturnValue(-345); f.active.next(true);
    await f.settle();
    expect(time().dateTime).toBe(utc);
    expect(time().textContent).toContain('12:14:00.000 UTC+05:45');
    expect(f.api.reads.map(p => p.get('to'))).toEqual([String(end), String(end)]);
    if (f.page instanceof DeviceTrendsPage) {
      expect(f.page.state().endInput).toBe('2026-11-01T12:15:00');
      expect(f.page.windowPending).toBe(false);
    }
  });
});

it('rejects an oversized 257-byte text without truncation or stale content', async () => {
  const f = await open('storage', 1);
  f.api.fault = 'oversize';
  await f.click('.refresh-action');
  expect(f.page.state().error).not.toBe('');
  expect(f.count('.history-row, .empty-state')).toBe(0);
});
