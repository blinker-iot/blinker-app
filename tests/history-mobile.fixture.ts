// Browser-only JIT harness. Production pages, Ionic lifecycle and RouterLinks.
// All metadata and responses are synthetic. Never connect to a real backend.
import 'zone.js';
import '@angular/compiler';
import { Component, inject, NgZone, provideZoneChangeDetection } from '@angular/core';
import { bootstrapApplication } from '@angular/platform-browser';
import { ActivatedRoute, Router, provideRouter, RouteReuseStrategy } from '@angular/router';
import { IonApp, IonRouterOutlet, provideIonicAngular, IonicRouteStrategy } from '@ionic/angular/standalone';
import { BehaviorSubject, of, Subject } from 'rxjs';
import type { HttpClient } from '@angular/common/http';
import { DeviceStoragePage } from '../src/app/sections/device/device-storage/device-storage.page';
import { DeviceTrendsPage } from '../src/app/sections/device/device-trends/device-trends.page';
import { DeviceV2HistoryService } from '../src/app/core/services/device-v2-history.service';
import { DeviceV2PeriodicHistoryService } from '../src/app/core/services/device-v2-periodic-history.service';

const id = 'device_mobile_fixture', hash = 'a'.repeat(64);
const name = '移动端组合文字'.repeat(10);
const keys = Array.from({ length: 200 }, (_, i) => 'k'.repeat(61) + String(i).padStart(3, '0'));
const fields = keys.map((key, i) => ({ key, kind: 0, type: i === 199 ? 5 : 2,
  displayName: i === 0 || i === 1 || i === 199 ? '风'.repeat(80) : '探头 ' + i }));
const device = { config: { mode: 'bbp2' }, displayMetadata: { name, capabilities: fields } };
const data = { auth: { uuid: 'synthetic' }, sessionEpoch: 1, authDataChanged: new Subject<void>(),
  deviceDataLoader: new BehaviorSubject(true), device: { dict: { [id]: device } } };
const visibility = { active: new BehaviorSubject(true) };
const text = '👩🏽‍🔬e\u0301'.repeat(14) + '🍵';
const bytes = new TextEncoder().encode(text);
if (bytes.length !== 256) throw Error('Invalid text length');
const encode = (...parts: number[]) => btoa(String.fromCharCode(...parts)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const textState = { type: 5, value: text, cbor: encode(0x79, 1, 0, ...bytes) };
const periodic = { source: 'broker-telemetry', timeBasis: 'serverReceivedAt', timeQuality: 'receipt-only' };
const limits = { maxAgeMs: 2592000000, maxRecords: 200000 };
const reads: { view: string; key: string | null; offset: number }[] = [];
const trace = { reads, writes: 0 };
Object.assign(window, { mobileHistory: trace });

const http = {
  put() { trace.writes++; throw Error('No policy writes'); },
  get(url: string) {
    const { pathname, searchParams: p } = new URL(url, location.origin);
    const send = (detail: unknown) => of({ status: 200, headers: { get: () => 'no-store' }, body: { message: 1000, detail } });
    const root = '/api/v2/devices/' + id + '/';
    if (pathname === root + 'periodic-history-policy') return send({
      ...periodic, logicalDeviceId: id, manifestFingerprint: hash, canConfigure: true,
      fields: fields.filter(f => f.type === 2).map(({ key, type }) => ({ key, type })),
      policy: { enabled: true, revision: 2, keys: keys.slice(0, 2), intervalMs: 60000, updatedAt: 1000, manifestFingerprint: hash },
      runtime: { phase: 'active', failures: 0 }, limits: { ...limits, intervalMs: 60000, maxFields: 4 },
    });
    const storage = pathname === root + 'state-history';
    if ((!storage && pathname !== root + 'periodic-history') || p.get('limit') !== '50') throw Error('Unexpected read');
    const key = p.get('key'), from = Number(p.get('from')), to = Number(p.get('to'));
    const offset = Number(atob(p.get('before') ?? ''));
    reads.push({ view: storage ? 'storage' : 'trends', key, offset });
    // Same archived rows after filtering, even when a key has been retired.
    const matches = Array.from({ length: 200 }, (_, index) => {
      const field = storage ? keys[199] : index === 0 ? 'retired' : keys[index % 2];
      return { field, index };
    }).filter(row => !key || row.field === key);
    const items = matches.slice(offset, offset + 50).map(({ field, index }) => {
      const retired = field === 'retired';
      const common = { id: String(9007199254742000n - BigInt(index)), key: field,
        manifestFingerprint: retired ? 'b'.repeat(64) : hash,
        segmentId: retired ? '32100000-1234-4234-9234-123456789abc' : '12345678-1234-4234-9234-123456789abc' };
      const at = to - (index + 1) * 60000;
      if (storage) return { ...common, kind: 0, type: 5, state: textState, revision: 300 - index,
        observedAt: at, event: 'change' };
      const value = index % 23;
      return { ...common, type: 2, state: { type: 2, value, cbor: encode(value) },
        streamId: 1, epoch: 1, policyRevision: retired ? 1 : 2, sampleSequence: 300 - index,
        monotonicMs: (300 - index) * 60000, effectiveIntervalMs: 60000, receivedAt: at };
    });
    const next = offset + items.length;
    return send({ logicalDeviceId: id, from, to, items,
      nextCursor: next < matches.length ? encode(...new TextEncoder().encode(String(next))) : null,
      ...(storage ? { retention: { ...limits, maxRecords: 10000 }, source: 'broker-state',
        timeBasis: 'serverAcceptedAt', recordedTypes: [0, 1, 2, 3, 4, 5] }
        : { ...periodic, retention: limits, recordedTypes: [1, 2, 3, 4] }) });
  },
} as unknown as HttpClient;

// Supply only the constructors normally generated by AOT.
Object.defineProperty(DeviceStoragePage, 'ɵfac', { value: () =>
  new DeviceStoragePage(inject(ActivatedRoute), data as any, new DeviceV2HistoryService(http),
    { load: () => ({ fields }) } as any, visibility as any, inject(Router), inject(NgZone)) });
Object.defineProperty(DeviceTrendsPage, 'ɵfac', { value: () =>
  new DeviceTrendsPage(inject(ActivatedRoute), data as any, new DeviceV2PeriodicHistoryService(http),
    visibility as any, inject(Router), inject(NgZone)) });

@Component({ selector: 'fixture-root', imports: [IonApp, IonRouterOutlet],
  template: '<ion-app><ion-router-outlet /></ion-app>' })
class Root {}
bootstrapApplication(Root, { providers: [
  provideZoneChangeDetection(),
  provideIonicAngular({ mode: 'ios', scrollAssist: true, scrollPadding: false, animated: false }),
  { provide: RouteReuseStrategy, useClass: IonicRouteStrategy },
  provideRouter([
    { path: 'device-manager/:id/storage', component: DeviceStoragePage },
    { path: 'device-manager/:id/trends', component: DeviceTrendsPage },
  ]),
] });
