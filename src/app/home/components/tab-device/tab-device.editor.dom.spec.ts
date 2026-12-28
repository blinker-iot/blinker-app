import { Component, EventEmitter, Input, Output, Pipe, PipeTransform } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter, Router } from '@angular/router';
import { AlertController } from '@ionic/angular';
import { provideIonicAngular } from '@ionic/angular/standalone';
import { TranslatePipe } from '@ngx-translate/core';
import { BehaviorSubject, Subject } from 'rxjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { wiFiProvCloudBoundary } from '../../../core/device-v2/provisioning/wifiprov-cloud-boundary';
import { DeviceUiPort } from '../../../core/device-v2/device-ui.port';
import type { LegacyImportRecord } from '../../../core/model/legacy-import.model';
import { AppVisibilityService } from '../../../core/services/app-visibility.service';
import { DataService } from '../../../core/services/data.service';
import { LegacyImportService } from '../../../core/services/legacy-import.service';
import { UserService } from '../../../core/services/user.service';
import { DeviceCardEditor } from '../../device-card-editor.service';
import { DeviceblockZone } from '../deviceblock-zone/deviceblock-zone';
import { RoomListComponent } from '../room-list/room-list';
import { TabDeviceComponent } from './tab-device';

@Component({ selector: 'room-list', template: '' })
class RoomListStub {
  @Input() roomid = -1;
  @Output() roomidChange = new EventEmitter<number>();
}

@Component({ selector: 'deviceblock-zone', template: '<ng-content />' })
class DeviceZoneStub {
  @Input() roomid = -1;
  @Input() editing = false;
  @Input() hasDirectory = true;
  @Output() roomidChange = new EventEmitter<number>();
}

@Component({ template: '' })
class RouteStub {}

@Pipe({ name: 'translate' })
class TranslateStub implements PipeTransform {
  transform(value: string): string { return value; }
}

// Production tab template, page-scoped editor and bounded preference store;
// child inventory/gesture views, lifecycle, radio, account data and storage are local doubles.
describe('device tab rendered card editor (local account/radio/storage doubles)', () => {
  let fixture: ComponentFixture<TabDeviceComponent>;
  let editor: DeviceCardEditor;
  let values: Map<string, string>;
  let storage: { getItem: ReturnType<typeof vi.fn>; setItem: ReturnType<typeof vi.fn> };
  let alerts: { create: ReturnType<typeof vi.fn> };
  let oldDevices: { records: BehaviorSubject<LegacyImportRecord[]>; load: ReturnType<typeof vi.fn> };
  let data: {
    auth: { uuid: string; accessToken?: string } | null;
    sessionEpoch: number;
    device: { list: string[]; dict: Record<string, { name: string; config: { card: { layout: string } } }> };
    room: { list: string[]; dict: Record<string, string[]> };
    authDataChanged: Subject<void>;
    userDataLoader: BehaviorSubject<boolean>;
    deviceDataLoader: BehaviorSubject<boolean>;
    userLoadError: BehaviorSubject<unknown>;
    deviceLoadError: BehaviorSubject<unknown>;
    configLoadError: BehaviorSubject<unknown>;
    ownedDeviceCount: number | null;
  };

  beforeEach(async () => {
    oldDevices = { records: new BehaviorSubject<LegacyImportRecord[]>([]), load: vi.fn(async () => []) };
    values = new Map();
    storage = {
      getItem: vi.fn((key: string) => values.get(key) ?? null),
      setItem: vi.fn((key: string, value: string) => { values.set(key, value); }),
    };
    vi.stubGlobal('localStorage', storage);
    data = {
      auth: { uuid: 'card-editor-account' }, sessionEpoch: 1,
      device: { list: ['device-a'], dict: { 'device-a': { name: '客厅灯', config: { card: { layout: 'standard' } } } } },
      room: { list: ['客厅'], dict: { 客厅: ['device-a'] } },
      authDataChanged: new Subject<void>(), userDataLoader: new BehaviorSubject(true),
      deviceDataLoader: new BehaviorSubject(true),
      userLoadError: new BehaviorSubject<unknown>(null), deviceLoadError: new BehaviorSubject<unknown>(null),
      configLoadError: new BehaviorSubject<unknown>(null), ownedDeviceCount: 1,
    };
    alerts = { create: vi.fn(async () => ({ present: async () => undefined,
      onDidDismiss: async () => ({ role: 'destructive' }) })) };
    TestBed.overrideComponent(TabDeviceComponent, {
      remove: { imports: [RoomListComponent, DeviceblockZone, TranslatePipe] },
      add: { imports: [RoomListStub, DeviceZoneStub, TranslateStub] },
    });
    await TestBed.configureTestingModule({ imports: [TabDeviceComponent], providers: [
      provideRouter([{ path: 'home/device', component: RouteStub }]), provideIonicAngular({ animated: false }),
      { provide: DataService, useValue: data }, { provide: AlertController, useValue: alerts },
      { provide: LegacyImportService, useValue: oldDevices },
      { provide: UserService, useValue: { getAllInfo: vi.fn(async () => true) } },
      { provide: AppVisibilityService, useValue: { active: new BehaviorSubject(true) } },
      { provide: DeviceUiPort, useValue: {
        watchBleAdapterEnabled: vi.fn(() => new BehaviorSubject(false)),
        refreshBlePresence: vi.fn(async () => undefined),
        sendCommand: vi.fn(),
      } },
    ] }).compileComponents();
    await TestBed.inject(Router).navigateByUrl('/home/device');
    fixture = TestBed.createComponent(TabDeviceComponent);
    editor = fixture.debugElement.injector.get(DeviceCardEditor);
    expect(fixture.componentInstance.cardEditor).toBe(editor);
    await settled();
  });

  it('hides the standalone map entry from the normal device header', async () => {
    fixture.detectChanges();
    await fixture.whenStable();
    const root: HTMLElement = fixture.nativeElement;
    expect(root.querySelector('ion-button[aria-label="地理视图"]')).toBeNull();
    expect(root.querySelector('a[href="/view/gis"]')).toBeNull();
    expect(root.querySelector('ion-title')).not.toBeNull();
  });

  it('leaves cached cards accessible and offers a single reload only after a confirmed hotspot close', async () => {
    const ui = TestBed.inject(DeviceUiPort);
    let pause: string | undefined = 'blocked';
    Object.defineProperty(ui, 'inventoryCloudPause', { get: () => pause });
    const reload = TestBed.inject(UserService).getAllInfo;
    const root = fixture.nativeElement as HTMLElement;
    const notice = () => root.querySelector<HTMLElement>('.inventory-notice');
    const refresh = async () => {
      data.userLoadError.next(null);
      await settled();
    };
    await refresh();
    expect(notice()?.textContent).toContain('配网');
    expect(notice()?.querySelector('button')).toBeNull();
    expect(root.querySelector('deviceblock-zone')).toBeTruthy();
    await fixture.componentInstance.retryInventory();
    expect(reload).not.toHaveBeenCalled();
    pause = 'released';
    await refresh();
    expect(notice()?.textContent).toContain('云端连接已暂停');
    expect(reload).not.toHaveBeenCalled();
    const button = notice()!.querySelector('button')!;
    TestBed.inject(AppVisibilityService).active.next(false);
    button.click();
    expect(reload).not.toHaveBeenCalled();
    TestBed.inject(AppVisibilityService).active.next(true);
    button.click(); button.click();
    expect(reload).toHaveBeenCalledOnce();
    pause = undefined;
    await refresh();
    expect(notice()).toBeNull();
    expect(ui.sendCommand).not.toHaveBeenCalled();
    expect(storage.setItem).not.toHaveBeenCalled();
  });

  it('holds a generic reload during Local even without an eligible cloud card or a previous pause', async () => {
    const reload = TestBed.inject(UserService).getAllInfo;
    const button = () => fixture.nativeElement.querySelector('.inventory-notice button') as HTMLButtonElement | null;
    data.device.list = [];
    data.deviceLoadError.next({ httpStatus: 503 });
    await settled();
    expect(button()).toBeTruthy();
    const lease = wiFiProvCloudBoundary.enter();
    try {
      await fixture.componentInstance.retryInventory();
      expect(reload).not.toHaveBeenCalled();
      await settled();
      expect(button()).toBeNull();
    } finally { await lease.retire(async () => undefined); }
    await settled();
    expect(reload).not.toHaveBeenCalled();
    expect(button()).toBeTruthy();
    button()!.click();
    expect(reload).toHaveBeenCalledOnce();
    await settled();
  });

  it('keeps the last inventory readable on timeout and distinguishes rejected access from an empty list', async () => {
    const root: HTMLElement = fixture.nativeElement;
    data.deviceLoadError.next(new Error('DEVICE_INTERNAL_ERROR'));
    await settled();
    expect(root.querySelector('deviceblock-zone')).toBeTruthy();
    expect(root.querySelector('.inventory-notice')?.textContent).toContain('已有设备');
    expect(root.textContent).not.toContain('DEVICE_INTERNAL_ERROR');
    data.device.list = [];
    data.deviceLoadError.next({ httpStatus: 403 });
    await settled();
    expect(root.querySelector('.empty-devices')).toBeNull();
    expect(root.querySelector('.inventory-notice')?.textContent).toContain('访问权限');
    root.querySelector<HTMLButtonElement>('.inventory-notice button')!.click();
    await settled();
    expect(TestBed.inject(UserService).getAllInfo).toHaveBeenCalledOnce();
    data.ownedDeviceCount = 0;
    data.deviceLoadError.next(null);
    await settled();
    expect(root.querySelector('.inventory-notice')).toBeNull();
    expect(root.querySelector('.empty-devices')).toBeTruthy();
  });

  const migrated: LegacyImportRecord = {
    sourceCollection: 'devices', sourceId: '000000000000000000000001',
    snapshot: { displayName: '台灯', display: { image: 'ownlight2.png' }, layout: { format: 'layouter' }, issues: [] },
  };

  function openImports(): HTMLElement {
    data.auth = { uuid: 'card-editor-account', accessToken: 'fixture' };
    data.device.list = [];
    data.ownedDeviceCount = 0;
    data.authDataChanged.next();
    data.deviceDataLoader.next(true);
    fixture.detectChanges();
    return fixture.nativeElement;
  }

  it('retries the first import failure once and links summaries without guessing layout availability', async () => {
    oldDevices.load.mockRejectedValueOnce({ httpStatus: 503, message: 'RAW_FAILURE' }).mockImplementationOnce(async () => {
      oldDevices.records.next([migrated, {
        ...migrated, sourceId: '000000000000000000000002',
        snapshot: { displayName: '夜灯', issues: [{ path: 'layout.extra', code: 'UNKNOWN_FIELDS_OMITTED' }] },
      }]);
      return oldDevices.records.value;
    });
    const root = openImports();
    await settled();
    const notice = root.querySelector('.import-notice')!;
    expect(notice.textContent).toContain('暂时无法更新旧设备资料');
    expect(notice.textContent).not.toMatch(/503|RAW_FAILURE/);
    expect(root.querySelector('.empty-devices')).toBeNull();
    const retry = notice.querySelector('button')!;
    retry.click();
    retry.click();
    await settled();
    expect(oldDevices.load).toHaveBeenCalledTimes(2);
    expect(root.querySelector('.import-notice, .empty-devices')).toBeNull();
    const cards = root.querySelectorAll('a.source');
    expect(cards).toHaveLength(2);
    expect(cards[0].getAttribute('href')).toContain('/legacy-device-migration/devices/' + migrated.sourceId);
    expect(cards[0].querySelector('.device-art')?.getAttribute('src')).toBe('img/legacy-import/devices/ownlight2.png');
    expect(cards[0].querySelector('.device-name')?.textContent).toBe('台灯');
    expect(cards[0].querySelector('.switch, button')).toBeNull();
    expect(cards[0].textContent).toContain('已同步，待接入');
    expect(cards[0].textContent).toContain('打开设备资料');
    expect(cards[0].textContent).not.toMatch(/布局|损坏|预览/);
    expect(cards[1].textContent).toContain('打开设备资料和同步说明');
    expect(cards[1].textContent).not.toMatch(/需核对|UNKNOWN_FIELDS_OMITTED/);
  });

  it('shows the ordinary empty state for a gateway without the import endpoint', async () => {
    oldDevices.load.mockRejectedValueOnce({ status: 404 });
    const root = openImports();
    await settled();
    expect(oldDevices.load).toHaveBeenCalledOnce();
    expect(root.querySelector('.import-notice, a.source')).toBeNull();
    expect(root.querySelectorAll('.empty-devices')).toHaveLength(1);
  });

  it('retains the registered source after a failed directory refresh until its exact device arrives', async () => {
    const root = openImports();
    oldDevices.records.next([migrated]);
    await settled();
    const link = root.querySelector('a.source')!;
    const href = link.getAttribute('href');
    expect(link.textContent).toContain('待接入');

    data.deviceLoadError.next({ httpStatus: 503 });
    const linked = { ...migrated, logicalDeviceId: 'device-a' };
    oldDevices.records.next([linked]);
    await settled();
    expect(root.querySelector('a.source')).toBe(link);
    expect(link.textContent).toContain('已注册');
    expect(link.getAttribute('href')).toBe(href);
    expect(link.closest('deviceblock-zone')).toBeTruthy();
    expect(root.querySelector('deviceblock-list, .empty-devices, a.source button')).toBeNull();

    data.deviceLoadError.next(null);
    data.device.list = ['device-a'];
    data.deviceDataLoader.next(true);
    await settled();
    expect(root.querySelector('deviceblock-zone')).toBeTruthy();
    expect(root.querySelector('a.source')).toBeNull();

    data.device.list = [];
    data.deviceDataLoader.next(true);
    await settled();
    expect(root.querySelector('a.source')?.getAttribute('href')).toBe(href);
    oldDevices.records.next([]);
    await settled();
    expect(root.querySelector('a.source')).toBeNull();
    expect(root.querySelector('.empty-devices')).toBeTruthy();
    expect(TestBed.inject(DeviceUiPort).sendCommand).not.toHaveBeenCalled();
  });

  it('uses current directory IDs when imports arrive second and never merges names or collections', async () => {
    const root = openImports();
    data.device.list = ['device-a'];
    data.deviceDataLoader.next(true);
    const linked = { ...migrated, logicalDeviceId: 'device-a' };
    const other = { ...migrated, sourceCollection: 'diy_devices' as const, logicalDeviceId: 'device-b' };
    const sameTarget = { ...other, sourceId: '000000000000000000000002' };
    oldDevices.records.next([linked, other, sameTarget]);
    await settled();
    const cards = root.querySelectorAll('a.source');
    expect(cards).toHaveLength(2);
    expect(cards[0].getAttribute('href')).toContain('/legacy-device-migration/diy_devices/' + migrated.sourceId);
    expect(cards[1].getAttribute('href')).toContain('/legacy-device-migration/diy_devices/' + sameTarget.sourceId);
    oldDevices.records.next([linked, { ...other, logicalDeviceId: null }]);
    await settled();
    expect(root.querySelector('a.source')?.textContent).toContain('待接入');
    expect(root.querySelector('a.source')?.textContent).not.toContain('已注册');
    expect(TestBed.inject(DeviceUiPort).sendCommand).not.toHaveBeenCalled();
  });

  it('keeps a local preview reachable on a cold offline start and removes it on a confirmed empty result', async () => {
    oldDevices.load.mockImplementationOnce(async () => {
      oldDevices.records.next([{ ...migrated, logicalDeviceId: 'device-a', previewOnly: true }]);
      throw { status: 0 };
    }).mockImplementationOnce(async () => {
      oldDevices.records.next([]);
      return [];
    });
    const root = openImports();
    await settled();
    const preview = root.querySelector('a.source')!;
    expect(preview.textContent).toContain('打开本机预览');
    expect(preview.textContent).not.toContain('待接入');
    expect(preview.getAttribute('href')).toContain(migrated.sourceId);
    expect(root.querySelector('.empty-devices')).toBeNull();
    data.device.list = ['device-a'];
    data.deviceDataLoader.next(true);
    await settled();
    expect(root.querySelector('deviceblock-zone')).toBeTruthy();
    expect(root.querySelector('a.source')).toBeNull();
    data.device.list = [];
    data.deviceDataLoader.next(true);
    await settled();
    expect(root.querySelector('a.source')).toBeTruthy();
    await click('重试', '.import-notice button');
    expect(root.querySelector('.import-notice, a.source')).toBeNull();
    expect(root.querySelector('.empty-devices')).toBeTruthy();
    expect(TestBed.inject(DeviceUiPort).sendCommand).not.toHaveBeenCalled();
  });

  it('does not replace an empty result with a late access failure from the previous account', async () => {
    let rejectOld!: (reason: unknown) => void;
    oldDevices.load.mockImplementationOnce(() => new Promise((_, reject) => { rejectOld = reject; }));
    const root = openImports();
    expect(root.querySelector('.import-notice')?.textContent).toContain('正在读取');
    expect(root.querySelector('.empty-devices')).toBeNull();
    data.sessionEpoch++;
    data.auth = { uuid: 'other-account', accessToken: 'fixture-other' };
    data.authDataChanged.next();
    rejectOld({ httpStatus: 403 });
    await settled();
    expect(oldDevices.load).toHaveBeenCalledTimes(2);
    expect(root.querySelector('.import-notice')).toBeNull();
    expect(root.querySelector('.empty-devices')).toBeTruthy();
  });

  afterEach(() => {
    fixture?.destroy();
    TestBed.resetTestingModule();
    vi.unstubAllGlobals();
  });

  async function settled(): Promise<void> {
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  }

  async function begin(): Promise<void> {
    // The child list's long-press entry is covered separately; retain the real editor here.
    expect(editor.begin(undefined, ['device-a'], 'device-a')).toBe(true);
    await settled();
  }

  function button(label: string, selector = 'button, ion-button'): HTMLElement & { disabled?: boolean } {
    const match = [...fixture.nativeElement.querySelectorAll(selector)]
      .find((candidate: HTMLElement) => candidate.getAttribute('aria-label') === label
        || candidate.shadowRoot?.querySelector('[part="native"]')?.getAttribute('aria-label') === label
        || candidate.textContent?.trim() === label);
    expect(match, label).toBeDefined();
    return match as HTMLElement & { disabled?: boolean };
  }

  async function click(label: string, selector?: string): Promise<void> {
    const element = button(label, selector);
    expect(element.disabled).not.toBe(true);
    element.click();
    await settled();
  }

  it('shows only accessible cancel/save icons and cancels the card-panel draft without a write or command', async () => {
    await begin();
    expect(button('取消编辑').closest('ion-buttons')?.getAttribute('slot')).toBe('start');
    expect(button('保存卡片').closest('ion-buttons')?.getAttribute('slot')).toBe('end');
    expect(button('取消编辑').querySelector('.fa-xmark[aria-hidden="true"]')).not.toBeNull();
    expect(button('保存卡片').querySelector('.fa-check[aria-hidden="true"]')).not.toBeNull();
    expect(fixture.nativeElement.querySelector('ion-title, .card-size-editor, .room-list-fixed')).toBeNull();
    // The unified card panel owns size/content UI; here retain the real outer draft/save boundary.
    editor.setLayout('device-a', 'wide'); await settled();
    expect(editor.layout('device-a')).toBe('wide');
    expect(data.device.dict['device-a'].config.card.layout).toBe('standard');
    expect(storage.setItem).not.toHaveBeenCalled();
    await click('取消编辑');
    expect(editor.editing()).toBe(false);
    expect(editor.layout('device-a')).toBe('standard');
    expect(storage.setItem).not.toHaveBeenCalled();
    expect(alerts.create).not.toHaveBeenCalled();
    expect(TestBed.inject(DeviceUiPort).sendCommand).not.toHaveBeenCalled();
    expect(fixture.nativeElement.querySelector('room-list')).not.toBeNull();
  });

  it('saves one preference record and retains editing with a visible error when a later write fails', async () => {
    await begin(); editor.setLayout('device-a', 'wide'); await settled(); await click('保存卡片');
    expect(editor.editing()).toBe(false);
    expect(storage.setItem).toHaveBeenCalledOnce();
    expect(values.size).toBe(1);
    const saved = [...values.values()][0];
    expect(JSON.parse(saved).layouts['device-a']).toBe('wide');
    await begin(); editor.setLayout('device-a', 'standard'); await settled();
    storage.setItem.mockImplementationOnce(() => { throw Error('local storage full'); });
    await click('保存卡片');
    expect(editor.editing()).toBe(true);
    expect(editor.dirty()).toBe(true);
    expect(editor.layout('device-a')).toBe('standard');
    expect(fixture.nativeElement.querySelector('[role="alert"]')?.textContent).toContain('未保存');
    expect([...values.values()]).toEqual([saved]);
    expect(data.device.dict['device-a'].config.card.layout).toBe('standard');
    expect(TestBed.inject(DeviceUiPort).sendCommand).not.toHaveBeenCalled();
  });

  it('retains save/drag guards without reintroducing a toolbar settings shortcut', async () => {
    await begin();
    expect(fixture.nativeElement.querySelector('[aria-label="设备卡片大小"], .card-size-options')).toBeNull();
    editor.setDragging(true); await settled();
    expect(button('保存卡片').disabled).toBe(true);
    expect(button('取消编辑').disabled).toBe(false);
    editor.setDragging(false); await settled();
    expect(button('保存卡片').disabled).toBe(false);
    expect(TestBed.inject(DeviceUiPort).sendCommand).not.toHaveBeenCalled();
  });

  it('keeps both editor hit targets at 44px despite the shared 32px icon header rule', async () => {
    await begin();
    const sectionStyle = document.createElement('style');
    sectionStyle.textContent = `ion-header ion-toolbar ion-buttons
      ion-button:not(.header-back):is(.header-action, :has(> i)) {
        width: 32px; height: 32px; min-width: 32px; min-height: 32px;
      }`;
    document.head.append(sectionStyle);
    try {
      for (const label of ['取消编辑', '保存卡片']) {
        const style = getComputedStyle(button(label));
        expect(style.width).toBe('44px');
        expect(style.height).toBe('44px');
        expect(style.minWidth).toBe('44px');
        expect(style.minHeight).toBe('44px');
      }
    } finally { sectionStyle.remove(); }
  });

  it('shows guest and corrupt-preference entry errors even when editing never starts', async () => {
    data.auth = null; data.sessionEpoch++; data.authDataChanged.next();
    expect(editor.begin(undefined, ['device-a'], 'device-a')).toBe(false);
    await settled();
    expect(editor.editing()).toBe(false);
    expect(fixture.nativeElement.querySelector('[role="alert"]')?.textContent).toContain('先登录');
    storage.getItem.mockImplementation((key: string) => key.startsWith('blinker-v2-home-cards:') ? '{broken' : null);
    data.auth = { uuid: 'card-editor-account' }; data.sessionEpoch++; data.authDataChanged.next();
    expect(editor.begin(undefined, ['device-a'], 'device-a')).toBe(false);
    await settled();
    expect(editor.editing()).toBe(false);
    expect(fixture.nativeElement.querySelector('[role="alert"]')?.textContent).toContain('暂不可用');
    expect(storage.setItem).not.toHaveBeenCalled();
  });
});
