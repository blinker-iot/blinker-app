import { Component, inject } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter, Router } from '@angular/router';
import { BehaviorSubject, of, Subject } from 'rxjs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DeviceUiPort } from '../../../core/device-v2/device-ui.port';
import type { LegacyImportRecord } from '../../../core/model/legacy-import.model';
import { DataService } from '../../../core/services/data.service';
import { ImageService } from '../../../core/services/image.service';
import { LegacyImportService } from '../../../core/services/legacy-import.service';
import { DeviceCardControl } from '../../device-card-control.service';
import { DeviceCardEditor } from '../../device-card-editor.service';
import { DeviceblockListComponent } from '../deviceblock-list/deviceblock-list';
import { LegacyCardIndex } from '../deviceblock-list/legacy-card-index';
import { LegacyImportCards } from './legacy-import-cards';

// Keep both production lists, the card and editor under one tab-scoped index.
// Removing the import grid for editing must not lose the registered card.
@Component({
  imports: [LegacyImportCards, DeviceblockListComponent],
  template: `
    @if (!editor.editing()) { <app-legacy-import-cards /> }
    <deviceblock-list />
  `,
})
class CardLists {
  readonly editor = inject(DeviceCardEditor);
}

const linked: LegacyImportRecord = {
  sourceCollection: 'devices', sourceId: '1'.repeat(24), logicalDeviceId: 'device-a',
  snapshot: { displayName: '同名台灯', display: { image: 'ownlight2.png' }, mode: 'ble' },
};
const illustration = 'img/legacy-import/devices/ownlight2.png';

async function render() {
  const records = new BehaviorSubject<LegacyImportRecord[]>([]);
  // Exercise the same default image as first registration and catalog restoration.
  const inventory = new DataService();
  inventory.loadGatewayData({
    id: 'owner', nickname: null, email: '', phone: null, avatar: null, subscription_plan: null,
    permissions: [], rbac_permissions: [], entitlements: {},
  }, ['device-a', 'device-b'].map((logicalDeviceId, i) => ({
    logicalDeviceId, name: i ? '同名台灯' : '已改名的灯', tenantId: 'tenant', deviceType: 'diy',
    cloudEnabled: true, cloudReachable: false, state: 'active', createdAt: 1, updatedAt: 2,
    credentialVersion: null, locator: null,
  })));
  const a = inventory.device.dict['device-a'];
  a.config.card = { layout: 'standard', metrics: [{ key: 'temperature' }] };
  const data = {
    auth: { uuid: 'owner', accessToken: 'fixture' }, sessionEpoch: 1, authDataChanged: new Subject<void>(),
    userDataLoader: new BehaviorSubject(true), deviceDataLoader: new BehaviorSubject(true),
    device: inventory.device,
    room: { list: [], dict: {} },
  };
  const port = {
    appActive: new BehaviorSubject(true), isOnline: () => false, refreshCardStates: vi.fn(async () => undefined),
    watchConnectivity: () => of({ activeTransport: 'cloud', bleState: 'idle', cloudSessionState: 'ready' }),
    watchState: () => of({ manifestAccepted: true, manifestRevision: 1, manifestFingerprint: 'ab',
      stateFresh: true, stateRevision: 1, endpoints: [{ id: 0, key: 'temperature', role: 'property',
        valueType: 'number', manifestKind: 0, manifestType: 3, readable: true, writable: false, value: 23 }] }),
  };
  const control = vi.fn();
  const images = { loader: of(true), resolveDeviceImage: (name?: string) => ({ light: name || 'default.webp' }) };
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: vi.fn() });
  await TestBed.configureTestingModule({ imports: [CardLists], providers: [
    provideRouter([]), DeviceCardEditor, LegacyCardIndex,
    { provide: LegacyImportService, useValue: { records, load: vi.fn(async () => records.value) } },
    { provide: DataService, useValue: data }, { provide: DeviceUiPort, useValue: port },
    { provide: DeviceCardControl, useValue: { states: () => ({}), control } },
    { provide: ImageService, useValue: images },
  ] }).compileComponents();
  const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
  const fixture = TestBed.createComponent(CardLists);
  const root: HTMLElement = fixture.nativeElement;
  const card = (id = 'device-a') => root.querySelector<HTMLElement>(`[data-id="${id}"] article.device-card`)!;
  const settle = async () => { fixture.detectChanges(); await fixture.whenStable(); };
  await settle();
  return { root, card, data, a, records, settle, navigate, control, editor: fixture.componentInstance.editor };
}

describe('registered imports in the home device list', () => {
  afterEach(() => { TestBed.resetTestingModule(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  it('replaces the source with a single live card, preserving the current name, status and ordinary device route', async () => {
    const f = await render();
    f.data.device.list = ['device-b']; f.data.deviceDataLoader.next(true);
    f.records.next([linked]); await f.settle();
    expect(f.root.querySelectorAll('a.source')).toHaveLength(1);
    expect(f.card('device-b').classList.contains('legacy-linked')).toBe(false);

    f.data.device.list = ['device-a', 'device-b']; f.data.deviceDataLoader.next(true); await f.settle();
    expect(f.root.querySelector('a.source')).toBeNull();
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
