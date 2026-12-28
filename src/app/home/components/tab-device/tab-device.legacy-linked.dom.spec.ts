import { Component, inject } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { provideRouter, Router } from '@angular/router';
import { BehaviorSubject, of, Subject, throwError } from 'rxjs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DeviceUiPort } from '../../../core/device-v2/device-ui.port';
import { DeviceblockListComponent } from '../deviceblock-list/deviceblock-list';
import type { LegacyImportRecord } from '../../../core/model/legacy-import.model';
import { GatewayHttpError, type DeviceKeyLogicalDevice } from '../../../core/model/response.model';
import { DataService } from '../../../core/services/data.service';
import { homeCardStyle, saveHomeCardStyle } from '../../../core/services/home-card-style';
import { ImageService } from '../../../core/services/image.service';
import { LegacyImportService } from '../../../core/services/legacy-import.service';
import { UserService } from '../../../core/services/user.service';
import { DeviceCardControl } from '../../device-card-control.service';
import { DeviceCardEditor } from '../../device-card-editor.service';
import { LegacyCardIndex } from '../deviceblock-list/legacy-card-index';
import { DeviceblockZone } from '../deviceblock-zone/deviceblock-zone';
import { LegacyImportCards } from './legacy-import-cards';

vi.mock('pulltorefreshjs', () => ({ default: { init: vi.fn(), destroyAll: vi.fn() } }));

// Keep both production lists, the card and editor under one tab-scoped index.
// Removing the import grid for editing must not lose the registered card.
@Component({
  imports: [LegacyImportCards, DeviceblockZone],
  template: `
    <deviceblock-zone [(roomid)]="room" [editing]="editor.editing()" [hasDirectory]="!!data.device.list.length">
      @if (!editor.editing()) { <app-legacy-import-cards /> }
    </deviceblock-zone>
  `,
})
class CardListsComponent {
  readonly editor = inject(DeviceCardEditor);
  readonly data = inject(DataService);
  room = -1;
}

const linked: LegacyImportRecord = {
  sourceCollection: 'devices', sourceId: '1'.repeat(24), logicalDeviceId: 'device-a',
  snapshot: { displayName: '同名台灯', display: { image: 'ownlight2.png' }, mode: 'ble' },
};
const illustration = 'img/legacy-import/devices/ownlight2.png';

async function render(deviceCount = 2, grouped = false, first: Partial<DeviceKeyLogicalDevice> = {}) {
  const records = new BehaviorSubject<LegacyImportRecord[]>([]);
  // Exercise the same default image as first registration and catalog restoration.
  const inventory = new DataService();
  inventory.loadGatewayData({
    id: 'owner', nickname: null, email: '', phone: null, avatar: null, subscription_plan: null,
    permissions: [], rbac_permissions: [], entitlements: {},
  }, Array.from({ length: deviceCount }, (_, i) => ({
    logicalDeviceId: 'device-' + String.fromCharCode(97 + i),
    name: i ? '同名台灯' : '已改名的灯', tenantId: 'tenant', deviceType: 'diy',
    cloudEnabled: !grouped || i !== 1, cloudReachable: false, state: 'active', createdAt: 1, updatedAt: 2,
    credentialVersion: null, locator: null,
    ...(i === 0 ? first : {}),
  })));
  const a = inventory.device.dict['device-a'];
  a.config.card = { layout: 'standard', metrics: [{ key: 'temperature' }] };
  const data = {
    auth: { uuid: 'owner', accessToken: 'fixture' }, sessionEpoch: 1, authDataChanged: new Subject<void>(),
    authTokensRenewed: new Subject<void>(), deviceLoadError: new BehaviorSubject(null),
    userDataLoader: new BehaviorSubject(true), deviceDataLoader: new BehaviorSubject(true),
    device: inventory.device,
    room: { list: ['客厅'], dict: { 客厅: ['device-a'] } },
  };
  const port = {
    appActive: new BehaviorSubject(true), isOnline: () => false, refreshCardStates: vi.fn(async () => undefined),
    watchConnectivity: () => of({ activeTransport: 'cloud', bleState: 'idle', cloudSessionState: 'ready' }),
    watchState: () => of({ manifestAccepted: true, manifestRevision: 1, manifestFingerprint: 'ab',
      stateFresh: true, stateRevision: 1, endpoints: [{ id: 0, key: 'temperature', role: 'property',
        valueType: 'number', manifestKind: 0, manifestType: 3, readable: true, writable: false, value: 23 }] }),
  };
  const control = vi.fn();
  const load = vi.fn(async () => records.value);
  const reload = vi.fn(async () => true);
  const images = { loader: of(true), resolveDeviceImage: (name?: string) => ({ light: name || 'default.webp' }) };
  const storage = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => { storage.set(key, value); },
    removeItem: (key: string) => { storage.delete(key); },
  });
  await TestBed.configureTestingModule({ imports: [CardListsComponent], providers: [
    provideRouter([]), DeviceCardEditor, LegacyCardIndex,
    { provide: LegacyImportService, useValue: { records, load, enrollmentCover: () => undefined } },
    { provide: UserService, useValue: { getAllInfo: reload } },
    { provide: DataService, useValue: data }, { provide: DeviceUiPort, useValue: port },
    { provide: DeviceCardControl, useValue: { states: () => ({}), control } },
    { provide: ImageService, useValue: images },
  ] }).compileComponents();
  const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
  if (grouped) vi.spyOn(TestBed.inject(Router), 'url', 'get').mockReturnValue('/home/device');
  const fixture = TestBed.createComponent(CardListsComponent);
  const root: HTMLElement = fixture.nativeElement;
  const card = (id = 'device-a') => root.querySelector<HTMLElement>(`[data-id="${id}"] article.device-card`)!;
  const settle = async () => { fixture.detectChanges(); await fixture.whenStable(); };
  await settle();
  const zone: DeviceblockZone = fixture.debugElement.query(By.directive(DeviceblockZone)).componentInstance;
  if (grouped) {
    // Supply an already verified projection on the All list. The test build
    // deliberately does not start the company's registration directory.
    const list = fixture.debugElement.query(By.directive(DeviceblockListComponent)).componentInstance;
    const alternate = { cloud: 'device-a', ble: 'device-b', tenantId: 'tenant' };
    Object.defineProperty(list, 'directory', { value: {
      project: (ids: string[]) => ids.includes(alternate.cloud) ? ids.filter(id => id !== alternate.ble) : ids,
      alternate: (id: string) => id === alternate.cloud ? alternate : undefined,
      refresh: vi.fn(), clear: vi.fn(), reconcileVisible: vi.fn(),
    } });
  }
  const count = () => root.querySelector('.room-slide-current .device-count')?.textContent?.trim();
  const swipe = async (target: HTMLElement, from: number, to: number) => {
    for (const type of ['pointerdown', 'pointermove', 'pointerup']) {
      const event = new MouseEvent(type, { bubbles: true, clientX: type === 'pointerdown' ? from : to, clientY: 50 });
      Object.defineProperties(event, { pointerId: { value: 1 }, isPrimary: { value: true }, pointerType: { value: 'touch' } });
      target.dispatchEvent(event);
    }
    expect(root.querySelectorAll('.room-slide-incoming')).toHaveLength(1);
    expect(target.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))).toBe(false);
    const end = new Event('transitionend');
    Object.defineProperty(end, 'propertyName', { value: 'transform' });
    root.querySelector('.room-slide-current')!.dispatchEvent(end);
    await settle();
  };
  return { root, card, data, a, inventory, records, settle, navigate, control, editor: fixture.componentInstance.editor,
    count, zone, load, reload, swipe };
}

describe('registered imports in the home device list', () => {
  afterEach(() => { TestBed.resetTestingModule(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  it('keeps ordinary, registered and pending source routes while hiding all readings on 2.0', async () => {
    const f = await render();
    const before = homeCardStyle();
    const pending = { ...linked, sourceId: '2'.repeat(24), logicalDeviceId: undefined };
    try {
      f.records.next([linked, pending]);
      saveHomeCardStyle('classic'); await f.settle();
      expect(f.count()).toBe('共 3 个设备');
      expect(f.root.querySelectorAll('app-legacy-device-face')).toHaveLength(3);
      expect(f.root.querySelector('.device-metric,.device-extension,.device-metrics,.device-control')).toBeNull();
      expect(f.card().querySelector('img.device-art')?.getAttribute('src')).toBe(illustration);
      expect(f.card('device-b').querySelector('img.device-art')?.getAttribute('src')).toContain('diyarduino.png');
      expect(f.root.querySelector('a.source')?.getAttribute('href')).toContain(pending.sourceId);
      expect(f.root.querySelector('a.source .device-type')).toBeNull();
      f.card().click(); f.card('device-b').click();
      expect(f.navigate.mock.calls.map(([path]) => path)).toEqual([['/device', 'device-a'], ['/device', 'device-b']]);
      expect(f.control).not.toHaveBeenCalled();
      saveHomeCardStyle('modern'); await f.settle();
      expect(f.card().querySelector('.linked-reading')?.textContent).toContain('23');
      expect(f.card('device-b').querySelector('.device-extension')?.textContent).toContain('23');
      expect(f.root.querySelector('a.source .device-type')).not.toBeNull();
    } finally { saveHomeCardStyle(before); }
  });

  it('keeps grouped BLE navigation and room sorting without opening 3.0 card settings on 2.0', async () => {
    const f = await render(2, true);
    const before = homeCardStyle();
    try {
      saveHomeCardStyle('classic');
      f.records.next([{ ...linked, logicalDeviceId: 'device-b' }]); await f.settle();
      expect(f.count()).toBe('共 1 个设备');
      expect(f.card().querySelector('img.device-art')?.getAttribute('src')).toBe(illustration);
      expect(f.card().querySelector('.device-metric,.device-extension,.device-metrics')).toBeNull();
      f.root.querySelector<HTMLButtonElement>('button.registered-ble')!.click();
      expect(f.navigate).toHaveBeenCalledExactlyOnceWith(['/device', 'device-b']);
      await f.swipe(f.card(), 240, 80);
      expect(f.card().querySelector('.device-metric,.device-extension,.device-metrics')).toBeNull();
      expect(f.root.querySelector('button.registered-ble')).toBeNull();
      f.card().dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
      await f.settle();
      expect(f.editor.editing()).toBe(true);
      f.card().click(); await f.settle();
      expect(f.editor.settingsId()).toBeFalsy();
      expect(f.card().querySelector('.device-metric,[role="button"]')).toBeNull();
      expect(f.control).not.toHaveBeenCalled();
    } finally { saveHomeCardStyle(before); }
  });

  it('places unconnected imported sources after the ordinary cards without reordering either list', async () => {
    const f = await render();
    const first = { ...linked, sourceId: '8'.repeat(24), logicalDeviceId: undefined };
    const second = { ...linked, sourceId: '9'.repeat(24), logicalDeviceId: undefined };
    const ordinaryIds = () => Array.from(f.root.querySelectorAll('.room-slide-current .device-card-item'))
      .map(node => node.getAttribute('data-id'));
    const before = ordinaryIds();
    f.records.next([first, second]); await f.settle();
    const slide = f.root.querySelector('.room-slide-current')!;
    const list = slide.querySelector('deviceblock-list')!;
    const imports = slide.querySelector('app-legacy-import-cards')!;
    expect(list.compareDocumentPosition(imports) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(ordinaryIds()).toEqual(before);
    expect(Array.from(imports.querySelectorAll('a.source')).map(node => node.getAttribute('href')))
      .toEqual([first, second].map(row => '/legacy-device-migration/devices/' + row.sourceId));
    const count = slide.querySelector('.device-count')!;
    expect(slide.querySelectorAll('.device-count')).toHaveLength(1);
    expect(imports.compareDocumentPosition(count) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(count).toBe(slide.lastElementChild);
    expect(imports.closest('.device-list')).toBeNull();
    expect(f.control).not.toHaveBeenCalled();
  });

  it('keeps pending imports last even when registration precedes the directory', async () => {
    const f = await render();
    f.data.device.list = []; f.data.deviceDataLoader.next(true);
    const first = { ...linked, sourceId: '8'.repeat(24), logicalDeviceId: undefined };
    const second = { ...first, sourceId: '9'.repeat(24) };
    const other = { ...linked, sourceId: '2'.repeat(24), logicalDeviceId: 'device-b' };
    const links = () => Array.from(f.root.querySelectorAll('a.source'), node => node.getAttribute('href'));
    const path = (record: LegacyImportRecord) => '/legacy-device-migration/devices/' + record.sourceId;
    f.records.next([first, other, second, linked]); await f.settle();
    expect(links()).toEqual([other, linked, first, second].map(path));
    expect(f.count()).toBe('共 4 个设备');
    f.data.device.list = ['device-b']; f.data.deviceDataLoader.next(true); await f.settle();
    expect(links()).toEqual([linked, first, second].map(path));
    expect(f.count()).toBe('共 4 个设备');
    expect(f.records.value).toEqual([first, other, second, linked]);
    expect(f.control).not.toHaveBeenCalled();
  });

  it('keeps a newly keyed import last until first contact, without duplicating it or saving the display order', async () => {
    const f = await render(2, false, { credentialVersion: 1, cloudReachable: false, cloudLastSeenAt: null,
      manifestRevision: null, manifestFingerprint: null, manifestUpdatedAt: null });
    const ids = () => Array.from(f.root.querySelectorAll('.room-slide-current .device-card-item'),
      node => node.getAttribute('data-id'));
    const original = ['device-a', 'device-b'];
    const waiting = ['device-b', 'device-a'];
    expect(ids()).toEqual(original);
    f.records.next([linked]); await f.settle();
    expect(ids()).toEqual(waiting);
    expect(f.root.querySelector('a.source')).toBeNull();
    expect(f.count()).toBe('共 2 个设备');
    expect(f.data.device.list).toEqual(original);
    f.editor.begin(undefined, [...original], 'device-a'); await f.settle();
    expect(ids()).toEqual(original);
    f.editor.cancel(); await f.settle();
    expect(ids()).toEqual(waiting);

    // Live presence updates the nested state before the next inventory response.
    f.inventory.updateDeviceV2Presence('device-a', true, 100); await f.settle();
    expect(ids()).toEqual(original);
    f.inventory.updateDeviceV2Presence('device-a', false, 200); await f.settle();
    expect(ids()).toEqual(original);
    expect(f.count()).toBe('共 2 个设备');
    expect(f.control).not.toHaveBeenCalled();
  });

  it('does not infer first contact from incomplete inventory, unknown presence, a shared card or a known manifest', async () => {
    const f = await render(2, false, { credentialVersion: 1, cloudReachable: false,
      manifestRevision: null, manifestFingerprint: null, manifestUpdatedAt: null });
    const first = () => f.root.querySelector('.room-slide-current .device-card-item')?.getAttribute('data-id');
    f.records.next([linked]); await f.settle();
    expect(f.a.data.cloudLastSeenAt).toBeNull(); // Missing in raw inventory, not evidence of no history.
    expect(first()).toBe('device-a');
    f.a.cloudLastSeenAt = null;
    f.inventory.updateDeviceV2Presence('device-a', null, null); await f.settle();
    expect(first()).toBe('device-a');
    f.a.config.isShared = true;
    f.inventory.updateDeviceV2Presence('device-a', false, null); await f.settle();
    expect(first()).toBe('device-a');
    f.a.config.isShared = false;
    f.a.manifestRevision = 0;
    f.data.deviceDataLoader.next(true); await f.settle();
    expect(first()).toBe('device-a');
    f.a.manifestRevision = null;
    f.data.deviceDataLoader.next(true); await f.settle();
    expect(first()).toBe('device-b');
  });

  it('keeps a disabled registration as one source-only card on All and restores the ordinary card when enabled', async () => {
    const f = await render();
    const pending = { ...linked, sourceId: '8'.repeat(24), logicalDeviceId: null };
    const other = { ...linked, sourceId: '9'.repeat(24), logicalDeviceId: 'device-b' };
    const sources = () => Array.from(f.root.querySelectorAll<HTMLAnchorElement>('.room-slide-current a.source'));
    const path = (record: LegacyImportRecord) => '/legacy-device-migration/devices/' + record.sourceId;
    f.records.next([pending, linked, other]); await f.settle();
    expect(sources().map(link => link.getAttribute('href'))).toEqual([path(pending)]);
    expect(f.count()).toBe('共 3 个设备');

    f.a.config.disabled = true;
    f.data.deviceDataLoader.next(true); await f.settle();
    expect(f.card()).toBeNull();
    expect(sources().map(link => link.getAttribute('href'))).toEqual([path(linked) + '?view=source', path(pending)]);
    expect(sources()[0].textContent).toContain('已禁用');
    expect(sources()[0].querySelector('button')).toBeNull();
    expect(f.count()).toBe('共 3 个设备');
    expect(linked.snapshot.disabled).toBeUndefined();
    expect(f.records.value).toEqual([pending, linked, other]);

    // The room only contains A. Neither A's source nor B's ordinary card belongs there.
    await f.swipe(sources()[0], 240, 80);
    expect(sources()).toHaveLength(0);
    expect(f.count()).toBe('共 0 个设备');
    await f.swipe(f.root.querySelector<HTMLElement>('.room-slide-current')!, 80, 240);
    expect(f.count()).toBe('共 3 个设备');
    f.a.config.disabled = false;
    f.data.deviceDataLoader.next(true); await f.settle();
    expect(f.card().textContent).toContain(f.a.name);
    expect(sources().map(link => link.getAttribute('href'))).toEqual([path(pending)]);
    expect(f.count()).toBe('共 3 个设备');
    expect(f.control).not.toHaveBeenCalled();
  });

  it('keeps a single trailing count when All has only pending imports, no cards, or enters card editing', async () => {
    const f = await render();
    const source = { ...linked, sourceId: '7'.repeat(24), logicalDeviceId: undefined };
    f.records.next([source]); await f.settle();
    f.editor.begin(undefined, [...f.data.device.list], 'device-a'); await f.settle();
    expect(f.root.querySelectorAll('.room-slide-current .device-count')).toHaveLength(1);
    expect(f.root.querySelector('app-legacy-import-cards')).toBeNull();
    f.editor.cancel(); await f.settle();
    f.data.device.list = []; f.data.deviceDataLoader.next(true); await f.settle();
    const slide = f.root.querySelector('.room-slide-current')!;
    expect(slide.querySelectorAll('.device-count')).toHaveLength(1);
    expect(f.count()).toBe('共 1 个设备');
    expect(slide.querySelector('app-legacy-import-cards')!.compareDocumentPosition(slide.querySelector('.device-count')!)
      & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    f.records.next([]); await f.settle();
    expect(slide.querySelectorAll('.device-count')).toHaveLength(0);
  });

  it('uses only the visible grouped BLE cover and keeps both ordinary routes', async () => {
    const f = await render(2, true);
    const ble = { ...linked, logicalDeviceId: 'device-b' };
    f.records.next([ble]); await f.settle();
    const cover = () => f.card().querySelector('img.device-art')?.getAttribute('src');
    expect(f.count()).toBe('共 1 个设备');
    expect(f.root.querySelector('a.source')).toBeNull();
    expect(cover()).toBe(illustration);
    expect(f.card().textContent).toContain(f.a.name);
    f.card().click();
    const bleButton = f.root.querySelector<HTMLButtonElement>('button.registered-ble')!;
    expect(bleButton.disabled).toBe(false);
    bleButton.click();
    expect(f.navigate.mock.calls.map(([path]) => path)).toEqual([['/device', 'device-a'], ['/device', 'device-b']]);
    expect(f.control).not.toHaveBeenCalled();
    const cloud = { ...linked, sourceId: '2'.repeat(24), snapshot: { ...linked.snapshot, display: { image: 'diyarduino.png' } } };
    f.records.next([ble, cloud]); await f.settle();
    expect(cover()).toBe('img/legacy-import/devices/diyarduino.png');
    f.records.next([ble, cloud, { ...cloud, sourceId: '3'.repeat(24) }]); await f.settle();
    expect(cover()).toBeUndefined();
    f.records.next([ble]); await f.settle();
    expect(cover()).toBe(illustration);
    await f.swipe(f.card(), 240, 80);
    expect(cover()).toBeUndefined();
    expect(f.root.querySelector('button.registered-ble')).toBeNull();
  });

  it('counts the 12 imports and 7 directory cards on All, sliding from a source image without opening it', async () => {
    const f = await render(7);
    f.records.next(Array.from({ length: 12 }, (_, i) => ({
      ...linked, sourceId: String(i + 1).padStart(24, '0'), logicalDeviceId: null,
    })));
    await f.settle();
    const route = vi.spyOn(TestBed.inject(Router), 'navigateByUrl').mockResolvedValue(true);
    const source = f.root.querySelector<HTMLImageElement>('a.source .device-art')!;
    expect(f.root.querySelectorAll('a.source')).toHaveLength(12);
    expect(f.root.querySelectorAll('.device-card-item')).toHaveLength(7);
    expect(f.count()).toBe('共 19 个设备');
    expect(source.closest('.device-list')).toBeNull(); // Outside the sortable directory.
    await f.swipe(source, 240, 80);
    expect(f.root.querySelector('a.source')).toBeNull();
    expect(f.count()).toBe('共 1 个设备');
    expect(f.zone.roomid).toBe(0);
    await f.swipe(f.card(), 80, 240);
    expect(f.zone.roomid).toBe(-1);
    expect(f.root.querySelectorAll('a.source')).toHaveLength(12);
    expect(f.count()).toBe('共 19 个设备');
    expect(f.load).toHaveBeenCalledOnce();
    expect(f.editor.editing()).toBe(false);
    expect(route).not.toHaveBeenCalled();
    expect(f.navigate).not.toHaveBeenCalled();
    expect(f.control).not.toHaveBeenCalled();
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 500);
    f.root.querySelector<HTMLElement>('a.source .device-art')!.click();
    expect(route).toHaveBeenCalledOnce();
  });

  it('shows zero in an empty room and keeps an offline import only on All without reloading', async () => {
    const f = await render();
    f.data.device.list = [];
    f.data.device.dict = {};
    f.data.room.dict.客厅 = [];
    f.data.deviceDataLoader.next(true);
    f.records.next([{ ...linked, previewOnly: true }]);
    await f.settle();
    expect(f.zone.hasDirectory).toBe(false);
    expect(f.count()).toBe('共 1 个设备');
    await f.swipe(f.root.querySelector<HTMLElement>('a.source')!, 240, 80);
    expect(f.zone.roomid).toBe(0);
    expect(f.root.querySelector('a.source, .device-card-item')).toBeNull();
    expect(f.count()).toBe('共 0 个设备');
    await f.swipe(f.root.querySelector<HTMLElement>('.device-count')!, 80, 240);
    expect(f.zone.roomid).toBe(-1);
    expect(f.root.querySelector('a.source')?.textContent).toContain('打开本机预览');
    expect(f.count()).toBe('共 1 个设备');
    expect(f.load).toHaveBeenCalledOnce();
    expect(f.control).not.toHaveBeenCalled();
  });

  it('keeps both the preview and the other source for an ambiguous offline target across refresh', async () => {
    const f = await render();
    f.data.device.list = []; f.data.deviceDataLoader.next(true);
    const other = { ...linked, sourceId: '2'.repeat(24) };
    f.records.next([{ ...linked, previewOnly: true }, other]);
    await f.settle();
    const sources = f.root.querySelectorAll('a.source');
    expect(sources).toHaveLength(2);
    expect(sources[0].getAttribute('href')).toBe('/legacy-device-migration/devices/' + linked.sourceId);
    expect(sources[0].textContent).toContain('打开本机预览');
    expect(sources[1].getAttribute('href')).toBe('/legacy-device-migration/devices/' + other.sourceId);
    expect(sources[1].textContent).not.toContain('打开本机预览');
    expect(f.count()).toBe('共 2 个设备');
    f.load.mockRejectedValueOnce({ status: 0 });
    await f.zone.refresh(); await f.settle();
    expect(f.reload).toHaveBeenCalledOnce();
    expect(f.load).toHaveBeenCalledTimes(2);
    expect(f.root.querySelector('.import-notice')?.textContent).toContain('暂时无法更新');
    expect(f.count()).toBe('共 2 个设备');
    expect(f.control).not.toHaveBeenCalled();
  });

  it('keeps each ambiguous source route when the directory arrives and collapses only the unique link', async () => {
    const f = await render();
    const other = { ...linked, sourceCollection: 'diy_devices' as const };
    const unique = { ...linked, sourceId: '3'.repeat(24), logicalDeviceId: 'device-b' };
    const paths = ['/legacy-device-migration/devices/', '/legacy-device-migration/diy_devices/']
      .map(prefix => prefix + linked.sourceId);
    const sources = () => Array.from(f.root.querySelectorAll<HTMLAnchorElement>('a.source'));
    const links = () => sources().map(link => link.getAttribute('href'));
    f.data.device.list = ['device-b']; f.data.deviceDataLoader.next(true);
    f.records.next([linked, other, unique]); await f.settle();
    expect(links()).toEqual(paths);
    expect(f.count()).toBe('共 3 个设备');

    f.data.device.list = ['device-a', 'device-b']; f.data.deviceDataLoader.next(true); await f.settle();
    expect(links()).toEqual(paths);
    expect(f.count()).toBe('共 4 个设备');
    expect(f.card().classList.contains('legacy-linked')).toBe(false);
    expect(f.card().querySelector('img.device-art')).toBeNull();
    expect(f.card('device-b').classList.contains('legacy-linked')).toBe(true);

    const route = vi.spyOn(TestBed.inject(Router), 'navigateByUrl').mockResolvedValue(true);
    for (const source of sources()) source.click();
    expect(route.mock.calls.map(([url]) => url.toString())).toEqual(paths);
    expect(f.navigate).not.toHaveBeenCalled();
    expect(f.control).not.toHaveBeenCalled();

    f.records.next([other, linked, unique]); await f.settle();
    expect(links()).toEqual([...paths].reverse());
    expect(f.card().classList.contains('legacy-linked')).toBe(false);
    f.records.next([linked, unique]); await f.settle();
    expect(links()).toEqual([]);
    expect(f.count()).toBe('共 2 个设备');
    expect(f.card().querySelector('img.device-art')?.getAttribute('src')).toBe(illustration);
  });

  it('replaces the source with a single live card, preserving the current name, status and ordinary device route', async () => {
    const f = await render();
    f.data.device.list = ['device-b']; f.data.deviceDataLoader.next(true);
    f.records.next([linked]); await f.settle();
    expect(f.root.querySelectorAll('a.source')).toHaveLength(1);
    expect(f.count()).toBe('共 2 个设备');
    expect(f.card('device-b').classList.contains('legacy-linked')).toBe(false);

    f.data.device.list = ['device-a', 'device-b']; f.data.deviceDataLoader.next(true); await f.settle();
    expect(f.root.querySelector('a.source')).toBeNull();
    expect(f.count()).toBe('共 2 个设备');
    expect(f.root.querySelectorAll('article.device-card.legacy-linked')).toHaveLength(1);
    expect(f.card().querySelector('img.device-art')?.getAttribute('src')).toBe(illustration);
    expect(f.card().textContent).toContain(f.a.name);
    expect(f.card().classList.contains('status-offline')).toBe(true);
    expect(f.card().textContent).toContain('离线');
    f.a.data.cloudReachable = true;
    f.a.subject.next({ key: 'cloudReachable', value: true }); await f.settle();
    expect(f.card().classList.contains('status-ready')).toBe(true);
    expect(f.card().textContent).toContain('云端已同步');
    f.card().querySelector<HTMLImageElement>('img.device-art')!.click();
    expect(f.navigate).toHaveBeenCalledExactlyOnceWith(['/device', 'device-a']);
    expect(f.control).not.toHaveBeenCalled();
  });

  it('keeps the confirmed cover when a temporary list failure switches an open device to local preview', async () => {
    const f = await render();
    const summary = { ...linked, snapshot: { ...linked.snapshot, layout: { format: 'layouter' } } };
    const detail = { ...linked, snapshot: { displayName: '本机预览', display: { image: 'plant1' },
      layout: { format: 'layouter', data: { dashboard: [{ type: 'btn', key: 'lamp', cols: 2, rows: 2 }] } } } };
    const get = vi.fn().mockReturnValueOnce(of({ status: 200, data: { items: [summary], nextCursor: null } }))
      .mockReturnValueOnce(of({ status: 200, data: detail }))
      .mockImplementation(() => throwError(() => new GatewayHttpError({ httpStatus: 503, code: 'TEMP', message: 'test' })));
    const imports = new LegacyImportService({ get } as any, f.data as any);
    const subscription = imports.records.subscribe(rows => f.records.next(rows));
    const image = () => f.card().querySelector('img.device-art')?.getAttribute('src');
    try {
      await imports.load(); await f.settle();
      expect(image()).toBe(illustration);
      await imports.detail(linked);
      for (let attempt = 0; attempt < 2; attempt++) {
        await expect(imports.load()).rejects.toMatchObject({ httpStatus: 503 });
        await f.settle();
        expect(f.records.value[0]).toMatchObject({ previewOnly: true, snapshot: { disabled: true } });
        expect(image()).toBe(illustration);
        expect(f.card().textContent).toContain('离线');
        expect(f.count()).toBe('共 2 个设备');
      }
      expect(get).toHaveBeenCalledTimes(4);
      expect(f.control).not.toHaveBeenCalled();
      expect(f.navigate).not.toHaveBeenCalled();
      ++f.data.sessionEpoch;
      f.data.authDataChanged.next(); await f.settle();
      expect(image()).toBeUndefined();
    } finally {
      subscription.unsubscribe();
    }
  });

  it('forgets a confirmed illustration if the preview changes its source or target or becomes ambiguous', async () => {
    const f = await render();
    const preview = { ...linked, previewOnly: true as const };
    for (const replacement of [
      [{ ...preview, sourceId: '2'.repeat(24) }], [{ ...preview, sourceCollection: 'diy_devices' as const }],
      [{ ...preview, logicalDeviceId: 'device-b' }], [preview, { ...preview, sourceId: '2'.repeat(24) }],
      [preview, { ...linked, sourceId: '2'.repeat(24) }], [],
    ]) {
      f.records.next([linked]); await f.settle();
      f.records.next(replacement); await f.settle();
      expect(f.root.querySelector('article.device-card.legacy-linked')).toBeNull();
      f.records.next([preview]); await f.settle();
      expect(f.root.querySelector('article.device-card.legacy-linked')).toBeNull();
    }
  });

  it('does not infer a link from names, previews or multiple sources, and retires the illustration across accounts', async () => {
    const f = await render();
    const hasArt = () => !!f.root.querySelector('article.device-card.legacy-linked, article.device-card img.device-art');
    f.records.next([{ ...linked, logicalDeviceId: null }]); await f.settle();
    expect(hasArt()).toBe(false);
    f.records.next([{ ...linked, previewOnly: true }]); await f.settle();
    expect(hasArt()).toBe(false);
    f.records.next([linked]); await f.settle();
    expect(hasArt()).toBe(true);
    f.records.next([linked, { ...linked, sourceCollection: 'diy_devices' }]); await f.settle();
    expect(hasArt()).toBe(false);
    f.records.next([linked]); await f.settle();
    expect(hasArt()).toBe(true);

    f.data.auth.uuid = 'another-owner'; ++f.data.sessionEpoch;
    f.records.next([]); f.data.authDataChanged.next(); await f.settle();
    expect(f.card()).toBeTruthy();
    expect(hasArt()).toBe(false);
    expect(f.root.querySelector('a.source')).toBeNull();
    expect(f.control).not.toHaveBeenCalled();
  });

  it('keeps the linked card editable when the source grid is hidden, without navigating or sending a command', async () => {
    const f = await render();
    f.records.next([linked]); await f.settle();
    expect(f.card().querySelector('.device-metric')?.textContent).toContain('23');
    f.card().dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    await f.settle();
    expect(f.editor.editing()).toBe(true);
    expect(f.root.querySelector('app-legacy-import-cards')).toBeNull();
    expect(f.card().querySelector('img.device-art')?.getAttribute('src')).toBe(illustration);
    f.card().querySelector<HTMLElement>('.device-metric')!.click(); await f.settle();
    expect(f.editor.settingsId()).toBe('device-a');
    expect(f.editor.settingsKey()).toBe('temperature');
    expect(f.navigate).not.toHaveBeenCalled();
    expect(f.control).not.toHaveBeenCalled();
  });

  it('keeps a user-selected 3.0 image instead of overwriting it with imported artwork', async () => {
    const f = await render();
    const placeholder = f.a.config.image;
    const chosen = 'devices/home-living/desk-lamp-light.webp';
    f.a.subject.next({ key: 'image', value: chosen });
    f.records.next([linked]); await f.settle();
    expect(f.card().querySelector('img')?.getAttribute('src')).toBe(chosen);
    expect(f.root.querySelector('a.source')).toBeNull();
    f.a.subject.next({ key: 'image', value: placeholder }); await f.settle();
    expect(f.card().querySelector('img.device-art')?.getAttribute('src')).toBe(illustration);
    expect(f.card().querySelector('b-device-img')).toBeNull();
  });

  it('keeps an explicitly imported Arduino illustration even when its basename matches the catalog default', async () => {
    const f = await render();
    f.records.next([{ ...linked, snapshot: { ...linked.snapshot, display: { image: 'diyarduino.png' } } }]);
    await f.settle();
    expect(f.card().querySelector('img.device-art')?.getAttribute('src')).toBe('img/legacy-import/devices/diyarduino.png');
    expect(f.card('device-b').querySelector('b-device-img')).not.toBeNull();
    expect(f.control).not.toHaveBeenCalled();
  });
});
