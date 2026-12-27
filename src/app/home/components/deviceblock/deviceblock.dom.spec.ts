import { Component, Input } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { BehaviorSubject, Subject } from 'rxjs';
import { BDeviceImgComponent } from '../../../core/components/b-device-img/b-device-img.component';
import { DeviceUiPort, DeviceUiSnapshot, DeviceUiConnectivitySnapshot } from '../../../core/device-v2/device-ui.port';
import { Deviceblock } from './deviceblock';
import { homeCardStyle, saveHomeCardStyle } from '../../../core/services/home-card-style';
import type { HomeCardBinding } from '../../device-card-preferences';

@Component({ selector: 'b-device-img', template: '<img alt="" />' })
class DeviceImageStub { @Input() filename?: string; }

describe('device card production template (state/connectivity/image doubles)', () => {
  let fixture: ComponentFixture<Deviceblock>;
  let state: BehaviorSubject<DeviceUiSnapshot>;
  let connectivity: BehaviorSubject<DeviceUiConnectivitySnapshot>;
  let port: { watchState: ReturnType<typeof vi.fn>; watchConnectivity: ReturnType<typeof vi.fn>; appActive: BehaviorSubject<boolean> };
  const source = () => ({ deviceName: 'device', cloudEnabled: true, config: { customName: '旧名', card: {
    metrics: ['temperature', 'power', 'humidity', 'level'].map(key => ({ key })),
  } }, name: '客厅设备', data: { cloudReachable: true }, subject: new Subject() });

  beforeEach(async () => {
    state = new BehaviorSubject<DeviceUiSnapshot>({ manifestRevision: 1, manifestFingerprint: 'ab', manifestAccepted: true,
      stateRevision: 1, stateFresh: true, endpoints: ['temperature', 'power', 'humidity', 'level'].map((key, id) => ({
        id, key, role: 'property', valueType: 'number', manifestKind: 0, manifestType: 3,
        readable: true, writable: false, notifies: true, value: id,
      })),
    });
    connectivity = new BehaviorSubject<DeviceUiConnectivitySnapshot>({ activeTransport: 'cloud', directConnectAllowed: true,
      bleAccess: true, bleAdapterEnabled: true, bleNearby: false, bleState: 'idle', cloudSessionState: 'ready' });
    port = { watchState: vi.fn(() => state), watchConnectivity: vi.fn(() => connectivity), appActive: new BehaviorSubject(true) };
    TestBed.overrideComponent(Deviceblock, { remove: { imports: [BDeviceImgComponent] }, add: { imports: [DeviceImageStub] } });
    await TestBed.configureTestingModule({ imports: [Deviceblock], providers: [{ provide: DeviceUiPort, useValue: port }] }).compileComponents();
    fixture = TestBed.createComponent(Deviceblock);
    fixture.componentRef.setInput('device', source());
    fixture.componentRef.setInput('wide', false);
    fixture.detectChanges();
  });

  afterEach(() => { fixture.destroy(); vi.unstubAllGlobals(); });

  const card = () => fixture.nativeElement.querySelector('.device-card') as HTMLElement;

  it.each([false, true])('keeps nearby evidence labelled without changing the Cloud route (linked=%s)', linked => {
    if (linked) fixture.componentRef.setInput('linkedArtwork', { name: '旧卡', image: 'img/legacy-import/devices/plant1.png' });
    connectivity.next({ ...connectivity.value, bleNearby: true });
    fixture.detectChanges();
    const nearby = card().querySelector('.device-nearby')!;
    expect(nearby.getAttribute('aria-label')).toBe('蓝牙在附近，非当前控制通道');
    expect(nearby.getAttribute('title')).toBe(nearby.getAttribute('aria-label'));
    expect(card().querySelector('.device-status')?.getAttribute('aria-label')).toBe('云端已同步');
    expect(card().querySelector('.device-state-icon')?.classList.contains('fa-wifi')).toBe(true);
  });

  it('uses one header, image and single footer in either size, leaving the wide side empty', () => {
    expect(card().children.length).toBe(3);
    expect(card().querySelector('.device-heading .device-name-text')?.textContent).toBe('客厅设备');
    expect(card().querySelector('.device-heading .device-status')?.getAttribute('aria-label')).toBe('云端已同步');
    expect(card().querySelectorAll('.device-metrics').length).toBe(1);
    expect(card().querySelectorAll('.device-metric').length).toBe(2);
    expect(card().querySelector('.device-metric-more')).not.toBeNull();
    fixture.componentRef.setInput('wide', true); fixture.detectChanges();
    expect(card().classList.contains('wide')).toBe(true);
    expect(card().querySelectorAll('.device-metric').length).toBe(4);
    expect(card().querySelector('.device-extension')).toBeNull();
    expect(card().querySelector('.device-metric-more')).toBeNull();
    expect(Object.keys(port)).toEqual(['watchState', 'watchConnectivity', 'appActive']);
  });

  it('adapts unconfigured cards to verified readings, respecting overrides, hidden fields and access changes', async () => {
    const widths: boolean[] = [];
    fixture.componentInstance.wideChange.subscribe(value => widths.push(value));
    const count = () => card().querySelectorAll('.extension-metric').length;
    const device = { ...source(), config: { hiddenEndpointKeys: ['power'] } };
    fixture.componentRef.setInput('device', device);
    fixture.componentRef.setInput('wide', undefined);
    fixture.detectChanges();
    await Promise.resolve();
    expect(widths.at(-1)).toBe(true);
    expect(count()).toBe(3);
    expect(card().textContent).not.toContain('功率');
    device.config.hiddenEndpointKeys = ['temperature', 'power'];
    device.subject.next({ key: 'hiddenEndpointKeys', value: device.config.hiddenEndpointKeys });
    fixture.detectChanges();
    expect(count()).toBe(1);
    expect(card().textContent).not.toContain('温度');
    device.config.hiddenEndpointKeys = [];
    const first = state.value.endpoints[0];
    const fields = Array.from({ length: 8 }, (_, index) => ({ ...first, key: 't' + index, value: index }));
    state.next({ ...state.value, stateFresh: false, endpoints: fields });
    fixture.detectChanges();
    expect(count()).toBe(6);
    expect(card().querySelector('.reading-status')?.textContent).toContain('缓存');
    fixture.componentRef.setInput('wide', false);
    fixture.detectChanges();
    expect(count()).toBe(1);
    fixture.componentRef.setInput('wide', undefined);
    state.next({ ...state.value, endpoints: [first, { ...first, key: 'private', readable: false },
      { ...first, key: 'action', role: 'action' }, { ...first, key: 'bad', value: NaN }] });
    fixture.detectChanges();
    await Promise.resolve();
    expect(widths.at(-1)).toBe(false);
    expect(count()).toBe(1);
    fixture.componentRef.setInput('bindings', []);
    fixture.detectChanges();
    expect(count()).toBe(0);
    fixture.componentRef.setInput('bindings', undefined);
    state.next({ ...state.value, accessInvalidated: true });
    fixture.detectChanges();
    expect(count()).toBe(0);
    expect(card().querySelector('.device-control')).toBeNull();
  });

  it('does not collapse a wide card with no configured data or missing values', () => {
    fixture.componentRef.setInput('wide', true);
    fixture.componentRef.setInput('device', { ...source(), config: { card: { metrics: [] } } });
    fixture.detectChanges();
    expect(card().classList.contains('wide')).toBe(true);
    expect(card().querySelector('.device-visual')).not.toBeNull();
    expect(card().querySelector('.device-metrics')).not.toBeNull();
    expect(card().querySelectorAll('.device-metric').length).toBe(0);
  });

  it('keeps status visible on empty touch cards without replacing readings or editor actions', () => {
    const label = () => card().querySelector('.device-empty-status')?.textContent?.trim();
    const device = { ...source(), data: { cloudReachable: null as boolean | null } };
    fixture.componentRef.setInput('device', device);
    fixture.componentRef.setInput('bindings', []);
    fixture.detectChanges();
    expect(label()).toBe('状态未知');
    connectivity.next({ ...connectivity.value, bleNearby: true });
    fixture.detectChanges();
    expect(label()).toBe('状态未知');
    expect(card().querySelector('.device-nearby')?.textContent).toContain('附近');
    device.data.cloudReachable = false;
    device.subject.next({ cloudReachable: false });
    fixture.detectChanges();
    expect(label()).toBe('离线');
    expect(card().querySelector('.device-data-hint')).toBeNull();
    device.data.cloudReachable = true;
    device.subject.next({ cloudReachable: true });
    fixture.detectChanges();
    expect(label()).toBe('云端已同步');
    fixture.componentRef.setInput('editing', true);
    fixture.detectChanges();
    expect(label()).toBeUndefined();
    expect(card().querySelector('.device-metric-empty')).not.toBeNull();
    fixture.componentRef.setInput('editing', false);
    fixture.componentRef.setInput('bindings', [{ key: 'temperature', kind: 0, type: 3 }]);
    fixture.detectChanges();
    expect(label()).toBeUndefined();
    expect(card().querySelector('.device-metric')).not.toBeNull();
  });

  it('keeps a single reading in one base column rather than stretching it across the footer', () => {
    fixture.componentRef.setInput('wide', true);
    fixture.componentRef.setInput('bindings', [{ key: 'temperature', kind: 0, type: 3 }]);
    fixture.detectChanges();
    const footer = card().querySelector('.device-metrics') as HTMLElement;
    expect(footer.style.gridTemplateColumns).toContain('repeat(4,');
    expect(footer.querySelectorAll('.device-metric').length).toBe(1);
  });

  it('shows cloud reconnection on a populated touch card when only cached capabilities survive', () => {
    const hint = () => card().querySelector('.device-data-hint')?.textContent?.trim();
    const fresh = state.value;
    const device = { ...source(), data: { cloudReachable: null as boolean | null } };
    fixture.componentRef.setInput('device', device);
    fixture.componentRef.setInput('bindings', [{ key: 'temperature', kind: 0, type: 3 }]);
    state.next({ ...fresh, fromCache: true, stateRevision: null, stateFresh: false,
      endpoints: fresh.endpoints.map(field => ({ ...field, value: undefined })) });
    for (const [cloudSessionState, label] of [
      ['retrying', '云端重连中'], ['connecting', '云端连接中'], ['stopped', '云端未连接'],
    ] as const) {
      connectivity.next({ ...connectivity.value, cloudSessionState });
      fixture.detectChanges();
      expect(hint()).toBe(label);
      expect(card().querySelector('.device-metrics')?.getAttribute('aria-label')).toBe('设备数据，缓存状态，暂无读数');
      expect(card().querySelector('.device-metric strong')?.textContent?.trim()).toBe('—');
      expect(card().querySelector('.device-empty-status')).toBeNull();
    }
    fixture.componentRef.setInput('editing', true);
    fixture.detectChanges();
    expect(hint()).toBeUndefined();
    fixture.componentRef.setInput('editing', false);
    device.data.cloudReachable = true;
    device.subject.next({ cloudReachable: true });
    connectivity.next({ ...connectivity.value, cloudSessionState: 'ready' });
    state.next(fresh);
    fixture.detectChanges();
    expect(hint()).toBeUndefined();
    expect(card().querySelector('.device-metric strong')?.textContent?.trim()).toBe('0');
  });

  it.each([2, 3])('distributes %i ordinary blocks across the row without changing admission capacity', count => {
    fixture.componentRef.setInput('wide', true);
    fixture.componentRef.setInput('bindings', state.value.endpoints.slice(0, count).map(field => ({
      key: field.key, kind: field.manifestKind!, type: field.manifestType!,
    })));
    fixture.detectChanges();
    const footer = card().querySelector('.device-metrics') as HTMLElement;
    expect(footer.style.gridTemplateColumns).toContain(`repeat(${count},`);
    expect(footer.querySelectorAll('.device-metric')).toHaveLength(count);
    expect(footer.querySelectorAll('.device-metric > .device-metric-visual')).toHaveLength(count);
    expect(fixture.componentInstance.columns).toBe(4);
    expect(fixture.componentInstance.rowColumns).toBe(count);
    expect(card().querySelector('.device-extension')).toBeNull();
  });

  it('shows only the reading and unit while retaining its complete accessible name and description', () => {
    fixture.componentRef.setInput('bindings', [{ key: 'temperature', kind: 0, type: 3 }]);
    state.next({ ...state.value, endpoints: [{ ...state.value.endpoints[0], value: 23.5, unit: '℃' }] });
    fixture.detectChanges();
    const metric = card().querySelector('.device-metric') as HTMLElement;
    expect(metric.textContent?.replace(/\s/g, '')).toBe('23.5℃');
    expect(metric.querySelector('small')).toBeNull();
    expect(metric.getAttribute('aria-label')).toBe('温度：23.5℃');
    expect(metric.getAttribute('title')).toBe('温度：23.5℃');
    state.next({ ...state.value, endpoints: [{ ...state.value.endpoints[0], value: 0 }] });
    fixture.detectChanges();
    expect(metric.textContent?.replace(/\s/g, '')).toBe('0℃');
  });

  it('does not gray a nearby-only BLE device, but separates confirmed offline from unknown', () => {
    fixture.componentRef.setInput('device', { ...source(), cloudEnabled: false, data: { cloudReachable: false } });
    connectivity.next({ ...connectivity.value, activeTransport: 'ble', bleNearby: true }); fixture.detectChanges();
    expect(card().classList.contains('status-reachable')).toBe(true);
    expect(card().classList.contains('status-offline')).toBe(false);
    connectivity.next({ ...connectivity.value, bleNearby: false }); fixture.detectChanges();
    expect(card().classList.contains('status-offline')).toBe(false);
    connectivity.next({ ...connectivity.value, bleAdapterEnabled: false }); fixture.detectChanges();
    expect(card().classList.contains('status-offline')).toBe(true);
  });

  it.each([false, true])('shows BLE connection progress over a retained nearby sighting (linked=%s)', linked => {
    fixture.componentRef.setInput('device', { ...source(), cloudEnabled: false, data: { cloudReachable: false } });
    if (linked) fixture.componentRef.setInput('linkedArtwork', { name: '旧卡', image: 'img/legacy-import/devices/plant1.png' });
    state.next({ ...state.value, stateFresh: false });
    for (const [bleState, label, hint] of [
      ['connecting', '正在连接蓝牙', '蓝牙连接中'],
      ['ready', '蓝牙已连接，数据待同步', '蓝牙待同步'],
      ['nearby', '蓝牙在附近', '蓝牙在附近'],
    ] as const) {
      connectivity.next({ ...connectivity.value, activeTransport: 'ble', bleNearby: true, bleState });
      fixture.detectChanges();
      expect(card().querySelector('.device-status')?.getAttribute('aria-label')).toBe(label);
      expect(card().querySelector('.device-nearby')).toBeNull();
      expect(card().querySelector(linked ? '.device-state' : '.device-data-hint span')?.textContent?.trim())
        .toBe(linked ? label : hint);
      expect(card().querySelector(linked ? '.linked-cache' : '.cache-label')?.textContent).toBe('缓存');
      expect(fixture.componentInstance.canControl).toBe(false);
    }
    connectivity.next({ ...connectivity.value, bleAdapterEnabled: false });
    fixture.detectChanges();
    expect(card().querySelector(linked ? '.device-state' : '.device-data-hint span')?.textContent?.trim()).toBe('蓝牙不可用');
  });

  it.each(['scanning', 'ready'] as const)('QA-2 keeps Cloud primary and shows BLE nearby separately while BLE is %s', bleState => {
    connectivity.next({ ...connectivity.value, bleNearby: true, bleState }); fixture.detectChanges();
    const primary = card().querySelector('.device-status')!;
    expect(primary.getAttribute('aria-label')).toBe('云端已同步');
    expect(primary.querySelector('i')?.classList.contains('fa-wifi')).toBe(true);
    expect(card().classList.contains('status-ready')).toBe(true);
    const nearby = card().querySelector('.device-nearby')!;
    expect(nearby.getAttribute('aria-label')).toBe('蓝牙在附近，非当前控制通道');
    expect(nearby.textContent?.trim()).toBe('附近');
    expect(nearby.querySelector('i')?.classList.contains('fa-bluetooth-b')).toBe(true);
    expect(nearby.getAttribute('aria-live')).toBeNull();
  });

  it('updates the Cloud indicator on presence loss and recovery while BLE proximity follows its own evidence', async () => {
    fixture.autoDetectChanges();
    const device = fixture.componentInstance.device;
    const updatePresence = (cloudReachable: boolean, cloudLastSeenAt: number) => {
      device.data = { ...device.data, cloudReachable, cloudLastSeenAt };
      device.subject.next({ cloudReachable, cloudLastSeenAt });
      return fixture.whenStable();
    };
    const expectCloudIndicator = (label: string, status: 'offline' | 'reachable' | 'ready') => {
      const indicator = card().querySelector('.device-status');
      expect(indicator?.getAttribute('aria-label')).toBe(label);
      expect(indicator?.getAttribute('title')).toBe(label);
      expect(indicator?.querySelector('i')?.classList.contains('fa-wifi')).toBe(true);
      expect(card().classList.contains(`status-${status}`)).toBe(true);
    };

    connectivity.next({ ...connectivity.value, bleNearby: true, bleState: 'scanning' });
    await fixture.whenStable();
    expectCloudIndicator('云端已同步', 'ready');
    expect(card().querySelector('.device-nearby')).not.toBeNull();

    await updatePresence(false, 1000);
    expectCloudIndicator('离线', 'offline');
    expect(card().classList.contains('status-ready')).toBe(false);
    expect(card().querySelector('.device-nearby')).not.toBeNull();

    state.next({ ...state.value, stateFresh: false });
    connectivity.next({ ...connectivity.value, bleNearby: false });
    await fixture.whenStable();
    expectCloudIndicator('离线', 'offline');
    expect(card().querySelector('.device-nearby')).toBeNull();

    await updatePresence(true, 2000);
    expectCloudIndicator('云端在线', 'reachable');
    expect(card().classList.contains('status-offline')).toBe(false);
    expect(card().classList.contains('status-ready')).toBe(false);

    state.next({ ...state.value, stateRevision: 2, stateFresh: true });
    await fixture.whenStable();
    expectCloudIndicator('云端已同步', 'ready');
    expect(port.watchState).toHaveBeenCalledOnce();
    expect(port.watchConnectivity).toHaveBeenCalledOnce();
  });

  it('changes the primary icon only when the selected route changes while Cloud stays reachable', async () => {
    fixture.autoDetectChanges();
    connectivity.next({ ...connectivity.value, bleNearby: true, bleState: 'ready' });
    await fixture.whenStable();
    const primary = () => card().querySelector('.device-status');
    expect(primary()?.querySelector('i')?.classList.contains('fa-wifi')).toBe(true);
    expect(card().querySelector('.device-nearby')).not.toBeNull();

    connectivity.next({ ...connectivity.value, activeTransport: 'ble' });
    await fixture.whenStable();
    expect(fixture.componentInstance.device.data.cloudReachable).toBe(true);
    expect(primary()?.getAttribute('aria-label')).toBe('蓝牙已连接');
    expect(primary()?.querySelector('i')?.classList.contains('fa-bluetooth-b')).toBe(true);
    expect(card().querySelector('.device-nearby')).toBeNull();

    connectivity.next({ ...connectivity.value, activeTransport: 'cloud' });
    await fixture.whenStable();
    expect(primary()?.getAttribute('aria-label')).toBe('云端已同步');
    expect(primary()?.querySelector('i')?.classList.contains('fa-wifi')).toBe(true);
    expect(card().querySelector('.device-nearby')).not.toBeNull();
  });

  it('QA-2 keeps LAN primary beside BLE proximity and never claims fresh State from a connected BLE link alone', () => {
    fixture.componentInstance.device.data.cloudReachable = false;
    connectivity.next({ ...connectivity.value, activeTransport: 'lan', bleNearby: true }); fixture.detectChanges();
    expect(card().querySelector('.device-status')?.getAttribute('aria-label')).toBe('局域网已同步');
    expect(card().querySelector('.device-status i')?.classList.contains('fa-network-wired')).toBe(true);
    expect(card().querySelector('.device-nearby')).not.toBeNull();
    connectivity.next({ ...connectivity.value, activeTransport: 'ble', bleState: 'ready' });
    state.next({ ...state.value, stateFresh: false }); fixture.detectChanges();
    expect(card().querySelector('.device-nearby')).toBeNull();
    expect(card().classList.contains('status-ready')).toBe(false);
    expect(card().classList.contains('status-reachable')).toBe(true);
    expect(card().querySelector('.device-status')?.getAttribute('aria-label')).toBe('蓝牙已连接，数据待同步');
  });

  it.each([
    ['cloud', null, true, '状态未知', 'fa-wifi'],
    ['cloud', true, false, '云端在线', 'fa-wifi'],
    ['lan', false, true, '局域网已连接', 'fa-network-wired'],
  ] as const)('keeps the selected %s route visible beside BLE proximity (cloud presence=%s)', (activeTransport, cloudReachable, alias, label, icon) => {
    fixture.componentRef.setInput('device', { ...source(), data: { cloudReachable } });
    fixture.componentRef.setInput('bindings', [{ key: 'temperature', kind: 0, type: 3 }]);
    const fresh = state.value;
    state.next({ ...fresh, stateFresh: false, fromCache: true, stateRevision: null,
      endpoints: fresh.endpoints.map(field => ({ ...field, value: undefined })) });
    connectivity.next({ ...connectivity.value, activeTransport, bleAccess: !alias, bleNearby: !alias, bleNearbyOnly: alias });
    fixture.detectChanges();

    const hint = () => card().querySelector('.device-data-hint');
    expect(card().querySelector('.device-nearby')?.textContent?.trim()).toBe('附近');
    expect(card().querySelector(`.device-status .${icon}`)).not.toBeNull();
    expect(card().querySelector('.device-status')?.getAttribute('aria-label')).toBe(label);
    expect(hint()?.textContent?.trim()).toBe(label);
    expect(card().querySelector('.cache-label')).toBeNull();
    expect(fixture.componentInstance.canControl).toBe(false);

    state.next({ ...fresh, stateFresh: false });
    fixture.detectChanges();
    expect(Array.from(hint()!.children, child => child.textContent)).toEqual([label, '缓存']);
    connectivity.next({ ...connectivity.value, bleNearby: false, bleNearbyOnly: false });
    fixture.detectChanges();
    expect(card().querySelector('.device-nearby')).toBeNull();
    expect(hint()?.textContent?.trim()).toBe('缓存');
  });

  it.each([
    ['cloud', true, false, '云端已同步'],
    ['lan', false, true, '局域网已同步'],
  ] as const)('shows the synced %s route in the metric footer while Bluetooth is nearby', (activeTransport, cloudReachable, alias, label) => {
    fixture.componentRef.setInput('device', { ...source(), data: { cloudReachable } });
    fixture.componentRef.setInput('bindings', [{ key: 'temperature', kind: 0, type: 3 }]);
    connectivity.next({ ...connectivity.value, activeTransport, bleAccess: !alias, bleNearby: !alias, bleNearbyOnly: alias });
    fixture.detectChanges();

    const hint = () => card().querySelector('.device-metrics .device-data-hint');
    expect(card().querySelector('.device-nearby')?.textContent?.trim()).toBe('附近');
    expect(card().querySelector('.device-status')?.getAttribute('aria-label')).toBe(label);
    expect(card().querySelector('.device-metric strong')?.textContent).toBe('0');
    expect(hint()?.textContent?.trim()).toBe(label);
    expect(card().querySelector('.cache-label')).toBeNull();
    expect(fixture.componentInstance.canControl).toBe(true);
    connectivity.next({ ...connectivity.value, bleNearby: false, bleNearbyOnly: false });
    fixture.detectChanges();
    expect(hint()).toBeNull();
    expect(card().querySelector('.device-metric strong')?.textContent).toBe('0');
  });

  it('keeps LAN primary through Cloud presence loss until the selected route falls back', async () => {
    fixture.autoDetectChanges();
    connectivity.next({ ...connectivity.value, activeTransport: 'lan', bleAccess: false, bleNearbyOnly: true });
    await fixture.whenStable();
    const mainStatus = () => card().querySelector('.device-status');
    expect(mainStatus()?.getAttribute('aria-label')).toBe('局域网已同步');
    expect(card().querySelector('.device-nearby')).not.toBeNull();

    const device = fixture.componentInstance.device;
    device.data = { ...device.data, cloudReachable: false, cloudLastSeenAt: 1000 };
    device.subject.next({ cloudReachable: false, cloudLastSeenAt: 1000 });
    await fixture.whenStable();
    expect(mainStatus()?.getAttribute('aria-label')).toBe('局域网已同步');
    expect(mainStatus()?.querySelector('i')?.classList.contains('fa-network-wired')).toBe(true);
    expect(card().classList.contains('status-ready')).toBe(true);
    expect(card().querySelector('.device-nearby')).not.toBeNull();

    connectivity.next({ ...connectivity.value, activeTransport: 'cloud' });
    state.next({ ...state.value, stateFresh: false });
    await fixture.whenStable();
    expect(mainStatus()?.getAttribute('aria-label')).toBe('离线');
    expect(mainStatus()?.querySelector('i')?.classList.contains('fa-wifi')).toBe(true);
    expect(card().classList.contains('status-offline')).toBe(true);
    expect(card().querySelector('.device-nearby')?.getAttribute('aria-label')).toBe('蓝牙在附近，非当前控制通道');
  });

  it('QA-2 uses only permitted recent nearby evidence and consumes refreshed snapshots after foreground return', () => {
    connectivity.next({ ...connectivity.value, bleNearby: true }); fixture.detectChanges();
    expect(card().querySelector('.device-nearby')).not.toBeNull();
    for (const denied of [{ bleAccess: false }, { bleAccess: null }, { bleAdapterEnabled: false }, { bleNearby: false }, { bleNearby: undefined }]) {
      connectivity.next({ ...connectivity.value, bleAccess: true, bleAdapterEnabled: true, bleNearby: true, ...denied });
      fixture.detectChanges(); expect(card().querySelector('.device-nearby')).toBeNull();
      expect(card().querySelector('.device-status')?.getAttribute('aria-label')).toBe('云端已同步');
    }
    port.appActive.next(false);
    connectivity.next({ ...connectivity.value, bleAccess: true, bleAdapterEnabled: true, bleNearby: false });
    state.next({ ...state.value, stateFresh: false }); port.appActive.next(true); fixture.detectChanges();
    expect(card().querySelector('.device-nearby')).toBeNull();
    expect(card().querySelector('.device-status')?.getAttribute('aria-label')).toBe('云端在线');
    expect(card().classList.contains('status-ready')).toBe(false);
    expect(port.watchState).toHaveBeenCalledOnce(); expect(port.watchConnectivity).toHaveBeenCalledOnce();
  });

  it('shows verified nearby-only evidence without changing Cloud status or Direct access', () => {
    connectivity.next({ ...connectivity.value, bleAccess: false, directConnectAllowed: false,
      bleNearby: false, bleNearbyOnly: true });
    fixture.detectChanges();
    const nearby = card().querySelector('.device-nearby')!;
    expect(nearby.textContent?.trim()).toBe('附近');
    expect(nearby.getAttribute('aria-label')).toBe('蓝牙在附近，非当前控制通道');
    expect(nearby.querySelector('i')?.getAttribute('aria-hidden')).toBe('true');
    expect(card().querySelector('.device-status')?.getAttribute('aria-label')).toBe('云端已同步');
    expect(card().querySelector('.device-status i')?.classList.contains('fa-wifi')).toBe(true);
    port.appActive.next(false); fixture.detectChanges();
    expect(card().querySelector('.device-nearby')).toBeNull();
    connectivity.next({ ...connectivity.value, bleNearbyOnly: false, bleState: 'ready' });
    port.appActive.next(true); fixture.detectChanges();
    expect(card().querySelector('.device-nearby')).toBeNull();
    expect(card().querySelector('.device-status')?.getAttribute('aria-label')).toBe('云端已同步');
  });

  it.each(['disabled', 'isPreview'] as const)('does not show a nearby-only badge for %s cards', flag => {
    const device = source();
    fixture.componentRef.setInput('device', { ...device, config: { ...device.config, [flag]: true } });
    connectivity.next({ ...connectivity.value, bleAccess: false, bleNearbyOnly: true }); fixture.detectChanges();
    expect(card().querySelector('.device-nearby')).toBeNull();
  });

  it.each([false, true])('lets an invalidated grant override late radio and route evidence (linked=%s)', linked => {
    const fresh = state.value;
    if (linked) fixture.componentRef.setInput('linkedArtwork', { name: '旧卡', image: 'img/legacy-import/devices/1.png' });
    fixture.componentRef.setInput('bindings', [{ key: 'temperature', kind: 0, type: 3 }]);
    const current = fixture.componentInstance.device;
    connectivity.next({ ...connectivity.value, bleNearbyOnly: true });
    for (const cloudReachable of [null, false]) {
      current.data.cloudReachable = cloudReachable;
      current.subject.next({ cloudReachable });
      fixture.detectChanges();
      expect(card().querySelector('.device-nearby')).not.toBeNull();
      expect(card().querySelector('.device-metric strong')?.textContent).toBe('0');
      expect(card().textContent).toContain('缓存');
    }
    const art = card().querySelector('img.device-art');
    if (linked) expect(art).not.toBeNull();
    // Even an invalidation carrying the preceding payload cannot expose its reading.
    state.next({ ...fresh, accessInvalidated: true }); state.complete();
    for (const activeTransport of ['cloud', 'ble', 'lan'] as const) {
      connectivity.next({ ...connectivity.value, activeTransport, bleState: 'ready', bleNearby: true });
      fixture.detectChanges();
      expect(card().matches('.status-ready,.status-reachable,.status-offline')).toBe(false);
      expect(card().querySelector('.device-status')?.getAttribute('aria-label')).toBe('暂时无法访问');
      expect(card().querySelector('.device-status .fa-lock')).not.toBeNull();
      expect(card().querySelector('.device-nearby,.device-metric,.device-extension')).toBeNull();
      expect(card().textContent).not.toContain('缓存');
      expect(card().textContent).toContain('客厅设备');
      expect(card().textContent?.split('暂时无法访问')).toHaveLength(2);
      if (linked) expect(card().querySelector('img.device-art')).toBe(art);
    }
    // Re-granting the same ID supplies a new row with its own subscriptions.
    port.watchState.mockReturnValue(new BehaviorSubject({ ...fresh, endpoints: [{ ...fresh.endpoints[0], value: 23 }] }));
    port.watchConnectivity.mockReturnValue(new BehaviorSubject({ ...connectivity.value, activeTransport: 'cloud' }));
    fixture.componentRef.setInput('device', source()); fixture.detectChanges();
    expect(card().querySelector('.device-status')?.getAttribute('aria-label')).toBe('云端已同步');
    expect(card().querySelector('.device-nearby')).not.toBeNull();
    expect(card().querySelector('.device-metric strong')?.textContent).toBe('23');
  });

  it('marks old readings as cached without removing their positions', () => {
    state.next({ ...state.value, stateFresh: false }); fixture.detectChanges();
    expect(card().querySelector('.device-data-hint')?.textContent).toBe('缓存');
    state.next({ ...state.value, stateFresh: false, endpoints: [] }); fixture.detectChanges();
    expect(card().querySelector('.device-metrics')?.getAttribute('aria-label')).toContain('缓存');
    expect(card().querySelector('.device-metric strong')?.textContent?.trim()).toBe('—');
    expect(card().querySelectorAll('.device-metric').length).toBe(2);
    expect(card().querySelector('.device-data-hint')).toBeNull();
  });

  it('retains the More entry for legacy configurations containing more than four bindings', () => {
    fixture.componentRef.setInput('device', { ...source(), config: { card: { metrics: [
      'temperature', 'power', 'humidity', 'level', 'voltage', 'current',
    ].map(key => ({ key })) } } });
    fixture.componentRef.setInput('wide', true); fixture.detectChanges();
    expect(card().querySelectorAll('.device-metric').length).toBe(4);
    expect(card().querySelector('.device-metric-more')).not.toBeNull();
  });

  it('unsubscribes the old device before rebinding and ignores its later changes', () => {
    const previous = fixture.componentInstance.device;
    const nextState = new BehaviorSubject({ ...state.value, endpoints: [] });
    const nextConnectivity = new BehaviorSubject({ ...connectivity.value });
    port.watchState.mockReturnValue(nextState); port.watchConnectivity.mockReturnValue(nextConnectivity);
    fixture.componentRef.setInput('device', { ...source(), deviceName: 'next' }); fixture.detectChanges();
    expect(state.observed).toBe(false); expect(connectivity.observed).toBe(false);
    expect(previous.subject.observed).toBe(false);
    previous.subject.next({ key: 'customName', value: '不能污染新设备' });
    expect(fixture.componentInstance.displayName).toBe('客厅设备');
  });

  it('reflows the same footer, reports measured capacity and releases its ResizeObserver', async () => {
    let callback!: ResizeObserverCallback;
    const disconnect = vi.fn();
    vi.stubGlobal('ResizeObserver', class {
      constructor(listener: ResizeObserverCallback) { callback = listener; }
      observe = vi.fn();
      disconnect = disconnect;
    });
    fixture.destroy();
    fixture = TestBed.createComponent(Deviceblock);
    const capacities: number[] = [];
    fixture.componentInstance.capacityChange.subscribe(capacity => capacities.push(capacity));
    fixture.componentRef.setInput('device', source()); fixture.detectChanges();
    const target = card();
    const measure = vi.spyOn(target, 'getBoundingClientRect').mockReturnValue({ width: 240 } as DOMRect);
    const entry: ResizeObserverEntry = { target, contentRect: target.getBoundingClientRect(),
      borderBoxSize: [], contentBoxSize: [], devicePixelContentBoxSize: [] };
    callback([entry], {} as ResizeObserver); fixture.detectChanges();
    await Promise.resolve();
    expect(target.querySelectorAll('.device-metric').length).toBe(4);
    expect(target.querySelector('.device-metric-more')).toBeNull();
    measure.mockReturnValue({ width: 160 } as DOMRect);
    callback([entry], {} as ResizeObserver); fixture.detectChanges();
    await Promise.resolve();
    expect(target.querySelectorAll('.device-metric').length).toBe(2);
    expect(target.querySelector('.device-metric-more')).not.toBeNull();
    expect(target.querySelectorAll('.device-metrics').length).toBe(1);
    expect(capacities).toEqual([4, 2]);
    fixture.destroy(); expect(disconnect).toHaveBeenCalledOnce();
  });

  it('releases state and connectivity subscriptions when the component is destroyed', () => {
    expect(state.observed).toBe(true); expect(connectivity.observed).toBe(true);
    fixture.destroy();
    expect(state.observed).toBe(false); expect(connectivity.observed).toBe(false);
  });

  it('keeps normal tile clicks bubbling but emits configuration only for editing clicks and keyboard activation', () => {
    fixture.componentRef.setInput('bindings', [{ key: 'temperature', kind: 0, type: 3 }]);
    fixture.detectChanges();
    const navigate = vi.fn(), configure = vi.fn();
    fixture.nativeElement.addEventListener('click', navigate);
    fixture.componentInstance.configure.subscribe(configure);
    (card().querySelector('.device-metric') as HTMLElement).click();
    expect(navigate).toHaveBeenCalledOnce(); expect(configure).not.toHaveBeenCalled();
    fixture.componentRef.setInput('editing', true); fixture.detectChanges();
    const metric = card().querySelector('.device-metric') as HTMLElement;
    expect(metric.getAttribute('role')).toBe('button'); expect(metric.tabIndex).toBe(0);
    metric.click();
    metric.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    expect(navigate).toHaveBeenCalledOnce();
    expect(configure.mock.calls).toEqual([['temperature'], ['temperature']]);
    fixture.componentRef.setInput('bindings', []); fixture.detectChanges();
    expect(card().querySelector('.device-metric-empty')).not.toBeNull();
    expect(card().querySelector('.device-metric-empty')?.textContent?.trim()).toBe('＋');
    expect(card().querySelector('.device-metric-empty')?.getAttribute('aria-label')).toBe('设置卡片显示内容');
    (card().querySelector('.device-metric-empty') as HTMLElement).click();
    expect(configure).toHaveBeenLastCalledWith(undefined);
  });

  it('uses the editing More tile to configure the bounded row without navigating', () => {
    fixture.componentRef.setInput('editing', true); fixture.detectChanges();
    const navigate = vi.fn(), configure = vi.fn();
    fixture.nativeElement.addEventListener('click', navigate);
    fixture.componentInstance.configure.subscribe(configure);
    const more = card().querySelector('.device-metric-more') as HTMLElement;
    expect(more.getAttribute('aria-label')).toBe('设置卡片显示内容');
    expect(more.textContent?.trim()).toBe('···');
    more.click();
    expect(configure).toHaveBeenCalledWith(undefined); expect(navigate).not.toHaveBeenCalled();
  });

  it('keeps full-reference positions unavailable after type changes or Manifest loss without exposing old readings', () => {
    fixture.componentRef.setInput('bindings', [{ key: 'temperature', kind: 0, type: 0 }]);
    fixture.detectChanges();
    let metric = card().querySelector('.device-metric') as HTMLElement;
    expect(metric.textContent).toContain('不可用');
    expect(metric.querySelector('.device-metric-hint')?.textContent?.trim()).toBe('不可用');
    expect(metric.textContent).not.toContain('temperature');
    expect(metric.querySelector('strong')?.textContent).toBe('—');
    expect(metric.getAttribute('aria-label')).toContain('类型已变化');
    fixture.componentRef.setInput('bindings', [{ key: 'temperature', kind: 0, type: 3 }]);
    state.next({ ...state.value, manifestAccepted: false, stateFresh: false,
      endpoints: [{ ...state.value.endpoints[0], value: 98765, unit: 'W' }] });
    fixture.detectChanges(); metric = card().querySelector('.device-metric') as HTMLElement;
    expect(metric.textContent).toContain('不可用');
    expect(metric.querySelector('strong')?.textContent).toBe('—');
    expect(metric.querySelector('.device-metric-unit')).toBeNull();
    expect(metric.textContent).not.toContain('98765');
    expect(metric.getAttribute('aria-label')).toContain('尚未获取');
  });

  const controls: HomeCardBinding[] = [
    { key: 'power', kind: 0, type: 0, mode: 'toggle' },
    { key: 'button', kind: 1, type: 9, mode: 'action' },
    { key: 'level', kind: 0, type: 2, mode: 'range' },
  ];
  function controlFixture(fresh = true, enabled = true): void {
    state.next({ ...state.value, stateFresh: fresh, endpoints: [
      { id: 1, key: 'power', manifestKind: 0, manifestType: 0, role: 'property', valueType: 'boolean',
        readable: true, writable: true, notifies: true, value: false },
      { id: 2, key: 'button', manifestKind: 1, manifestType: 9, role: 'action', valueType: 'null',
        readable: false, writable: true, notifies: false },
      { id: 3, key: 'level', manifestKind: 0, manifestType: 2, role: 'property', valueType: 'integer',
        readable: true, writable: true, notifies: true, minimum: 0, maximum: 100, step: 5, value: 0 },
    ] });
    Object.assign(fixture.componentInstance, { measuredWidth: 360 }); // Explicit layout-measurement double.
    fixture.componentRef.setInput('bindings', controls);
    fixture.componentRef.setInput('controlsEnabled', enabled);
    fixture.detectChanges();
  }
  it('uses the 2.0 list for shared, automatic and wide cards and restores the latest 3.0 readings', () => {
    const before = homeCardStyle();
    try {
      saveHomeCardStyle('classic');
      fixture.componentRef.setInput('device', { ...source(), config: { isShared: true } });
      fixture.componentRef.setInput('wide', true);
      fixture.detectChanges();
      expect(card().querySelector('.device-name')?.textContent).toContain('客厅设备');
      expect(card().querySelector('.device-state')?.textContent?.trim()).toBe('在线');
      expect(card().querySelector('.shared-device-badge')).not.toBeNull();
      expect(card().querySelector('img.device-art')?.getAttribute('src')).toContain('diyarduino.png');
      expect(card().classList.contains('wide')).toBe(false);
      expect(card().querySelector('.device-extension,.device-metrics,.device-metric')).toBeNull();
      state.next({ ...state.value, stateRevision: 2, endpoints: [{ ...state.value.endpoints[0], value: 37 }] });
      fixture.detectChanges();
      expect(card().textContent).not.toContain('37');
      saveHomeCardStyle('modern'); fixture.detectChanges();
      expect(card().classList.contains('wide')).toBe(true);
      expect(card().querySelector('.extension-metric')?.textContent).toContain('37');
      expect(port.watchState).toHaveBeenCalledTimes(2);
    } finally { saveHomeCardStyle(before); }
  });

  it('omits bound controls, cache labels and editor slots on 2.0 without discarding 3.0 assignments', () => {
    const before = homeCardStyle();
    try {
      saveHomeCardStyle('modern');
      controlFixture();
      const bindings = [controls[0]];
      fixture.componentRef.setInput('bindings', bindings);
      fixture.componentRef.setInput('linkedArtwork', { name: '旧灯', image: 'img/legacy-import/devices/ownlight.png' });
      fixture.detectChanges();
      const power = fixture.componentInstance.linkedPower!;
      const frame = fixture.componentInstance.controlFrame;
      expect(power).toBeDefined();
      const emit = vi.fn();
      fixture.componentInstance.control.subscribe(emit);
      saveHomeCardStyle('classic');
      fixture.componentInstance.activateControl(power, new Event('click'), frame);
      expect(emit).not.toHaveBeenCalled();
      state.next({ ...state.value, stateFresh: false, fromCache: true });
      fixture.detectChanges();
      expect(card().querySelector('img.device-art')?.getAttribute('src')).toContain('ownlight.png');
      expect(card().querySelector('.last-power,.linked-cache,.device-metrics,button,input')).toBeNull();
      expect(card().classList.contains('legacy-power')).toBe(false);
      fixture.componentRef.setInput('bindings', controls);
      fixture.componentRef.setInput('editing', true);
      fixture.detectChanges();
      expect(card().querySelector('.device-metric,.device-metrics,[role="button"]')).toBeNull();
      fixture.componentRef.setInput('editing', false);
      fixture.componentRef.setInput('bindings', bindings);
      saveHomeCardStyle('modern'); fixture.detectChanges();
      expect(card().querySelector('.last-power')?.textContent).toContain('缓存');
      expect(card().querySelector('.device-control')).not.toBeNull();
    } finally { saveHomeCardStyle(before); }
  });

  it.each(['power', 'switch'])('restores the original power face for an explicitly bound %s without guessing its state', key => {
    controlFixture();
    const binding = { ...controls[0], key };
    fixture.componentRef.setInput('bindings', [binding]);
    fixture.componentRef.setInput('linkedArtwork', { name: '旧灯', image: 'img/legacy-import/devices/ownlight.png' });
    const emit = vi.fn();
    fixture.componentInstance.control.subscribe(emit);
    const update = (value: boolean, extra: Partial<DeviceUiSnapshot> = {}) => {
      state.next({ ...state.value, endpoints: [{ ...state.value.endpoints[0], key, value }], ...extra });
      fixture.detectChanges();
    };
    const power = () => card().querySelector<HTMLButtonElement>('.device-control')!;
    update(false);
    expect(card().classList.contains('legacy-power')).toBe(true);
    expect(power().querySelector('.fa-power-off')).not.toBeNull();
    expect(power().getAttribute('aria-checked')).toBe('false');
    const navigate = vi.fn();
    card().addEventListener('click', navigate);
    power().click();
    expect(navigate).not.toHaveBeenCalled();
    expect(emit).toHaveBeenCalledExactlyOnceWith({ binding, manifestFingerprint: 'ab', stateRevision: 1, stateFresh: true });
    expect(card().classList.contains('power-on')).toBe(false);
    fixture.componentRef.setInput('controlStates', { [key]: { phase: 'pending', message: '等待设备', busy: true, blocked: false } });
    fixture.detectChanges();
    expect(power().disabled).toBe(true);
    expect(power().textContent).toContain('待确认');
    expect(card().classList.contains('power-on')).toBe(false);
    fixture.componentRef.setInput('controlStates', {});
    update(true, { stateRevision: 2 });
    expect(power().getAttribute('aria-checked')).toBe('true');
    expect(card().classList.contains('power-on')).toBe(true);
    update(true, { fromCache: true });
    expect(card().classList.contains('power-on')).toBe(false);
    expect(card().textContent).toContain('缓存');
    expect(power().hasAttribute('aria-checked')).toBe(false);
    power().click();
    expect(emit.mock.calls.at(-1)![0].stateFresh).toBe(false);
    update(true, { accessInvalidated: true });
    expect(card().querySelector('button')).toBeNull();
    expect(card().classList.contains('legacy-power')).toBe(false);
  });

  it('keeps unrelated toggles, multiple controls, ordinary cards and the editor in the standard control layout', () => {
    controlFixture();
    fixture.componentRef.setInput('bindings', controls.slice(0, 1));
    const regular = () => {
      fixture.detectChanges();
      expect(card().classList.contains('legacy-power')).toBe(false);
      expect(card().querySelector('.device-switch-track')).not.toBeNull();
    };
    regular();
    fixture.componentRef.setInput('linkedArtwork', { name: '旧卡', image: 'img/legacy-import/devices/plant1.png' });
    fixture.componentRef.setInput('bindings', controls);
    regular();
    fixture.componentRef.setInput('bindings', controls.slice(0, 1));
    fixture.componentRef.setInput('editing', true);
    regular();
    fixture.componentRef.setInput('editing', false);
    fixture.componentRef.setInput('bindings', [{ ...controls[0], key: 'alarm' }]);
    state.next({ ...state.value, endpoints: [{ ...state.value.endpoints[0], key: 'alarm', value: true }] });
    regular();
  });

  function pointer(element: HTMLElement, type: string): void {
    const event = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperties(event, { pointerId: { value: 1 }, isPrimary: { value: true }, button: { value: 0 } });
    element.dispatchEvent(event);
  }
  function input(value: number): HTMLInputElement {
    const element = card().querySelector('input[type="range"]') as HTMLInputElement;
    element.value = String(value); element.dispatchEvent(new Event('input', { bubbles: true }));
    return element;
  }

  it('cancels a gesture and rejects old controls before an invalidated card repaints', () => {
    controlFixture();
    const emitted = vi.fn(), interaction = vi.fn();
    fixture.componentInstance.control.subscribe(emitted);
    fixture.componentInstance.interactionChange.subscribe(interaction);
    const slider = card().querySelector('input[type=range]') as HTMLInputElement;
    const toggle = card().querySelector('button.device-control') as HTMLButtonElement;
    pointer(slider, 'pointerdown'); input(35);
    state.next({ ...state.value, accessInvalidated: true });
    toggle.click(); pointer(slider, 'pointerup');
    expect(emitted).not.toHaveBeenCalled();
    expect(interaction.mock.calls).toEqual([[true], [false]]);
    fixture.componentRef.setInput('editing', true); fixture.detectChanges();
    expect(card().querySelector('.device-metric,input,button')).toBeNull();
    expect(card().querySelector('.device-empty-status')?.textContent).toBe('暂时无法访问');
  });

  it('keeps one reconnect hint beside a narrow More-only row and clears it on a local route', () => {
    controlFixture();
    Object.assign(fixture.componentInstance, { measuredWidth: 120 });
    fixture.componentRef.setInput('bindings', [controls[2]]);
    connectivity.next({ ...connectivity.value, cloudSessionState: 'retrying' });
    fixture.detectChanges();
    expect(card().querySelector('.device-metric-more')).not.toBeNull();
    expect(card().querySelector('.device-empty-status')).toBeNull();
    expect(card().querySelector('.device-data-hint')?.textContent).toBe('云端重连中');
    for (const activeTransport of ['ble', 'lan'] as const) {
      connectivity.next({ ...connectivity.value, activeTransport });
      fixture.detectChanges();
      expect(card().querySelector('.device-data-hint')).toBeNull();
      expect(card().querySelector('.device-metric-more')).not.toBeNull();
    }
  });

  it.each([
    ['retrying', '云端重连中'], ['stopped', '云端未连接'],
  ] as const)('keeps old readings as cache during a %s cloud session without switching to nearby BLE', (cloudSessionState, text) => {
    const emitted = vi.fn();
    controlFixture();
    fixture.componentInstance.control.subscribe(emitted);
    connectivity.next({ ...connectivity.value, cloudSessionState, bleNearby: true });
    fixture.detectChanges();
    expect(card().querySelector('.device-status')?.getAttribute('aria-label')).toBe(text);
    expect(card().querySelector('.device-status .fa-wifi')).not.toBeNull();
    expect(card().querySelector('.device-nearby')).not.toBeNull();
    expect(card().matches('.status-offline,.status-reachable,.status-ready')).toBe(false);
    expect(card().querySelector('.device-data-hint')?.textContent).toContain('缓存');
    const hint = card().querySelector('.device-data-hint')!;
    expect(Array.from(hint.children, child => child.textContent)).toEqual([text, '缓存']);
    expect(card().querySelector('.device-metrics')?.getAttribute('aria-label')).toBe('设备数据，缓存状态');
    expect(card().textContent?.split(text).length).toBe(2);
    expect(card().querySelector('.device-data-hint')?.getAttribute('aria-hidden')).toBe('true');
    expect(card().querySelector('input[type=range]')).toBeNull();
    for (const control of card().querySelectorAll<HTMLButtonElement>('button.device-control,.device-range-prepare')) {
      control.click();
    }
    expect(emitted.mock.calls.map(([intent]) => [intent.binding.key, intent.stateFresh, intent.value]))
      .toEqual(controls.map(binding => [binding.key, false, undefined]));
    state.next({ ...state.value, stateFresh: false });
    connectivity.next({ ...connectivity.value, cloudSessionState: 'ready' });
    fixture.detectChanges();
    expect(card().querySelector('.device-status')?.getAttribute('aria-label')).toBe('云端在线');
    expect(card().querySelector('.device-data-hint')).not.toBeNull();
    state.next({ ...state.value, stateFresh: true });
    fixture.detectChanges();
    expect(card().querySelector('.device-data-hint')?.textContent).toBe('云端已同步');
    expect(card().querySelector('.cache-label')).toBeNull();
    connectivity.next({ ...connectivity.value, bleNearby: false });
    fixture.detectChanges();
    expect(card().querySelector('.device-data-hint')).toBeNull();
    expect(card().querySelector('input[type=range]')).not.toBeNull();
  });

  it('marks a delayed reading as cached on presence loss, but honors the selected local route', () => {
    const device = fixture.componentInstance.device;
    device.data.cloudReachable = false;
    device.subject.next({ cloudReachable: false });
    fixture.detectChanges();
    expect(card().querySelector('.device-status')?.getAttribute('title')).toBe('离线');
    expect(card().querySelector('.device-data-hint')?.textContent).toContain('缓存');
    expect(card().querySelector('.device-data-hint')?.textContent).toContain('离线');
    connectivity.next({ ...connectivity.value, activeTransport: 'lan', cloudSessionState: 'stopped' });
    fixture.detectChanges();
    expect(card().querySelector('.device-status')?.getAttribute('title')).toBe('局域网已同步');
    expect(card().querySelector('.device-data-hint')).toBeNull();
  });

  it('does not present a missing boolean reading as a confirmed off switch', () => {
    controlFixture(false);
    state.next({ ...state.value, fromCache: true, endpoints: state.value.endpoints.map(field => ({ ...field, value: undefined })) });
    fixture.detectChanges();
    const toggle = card().querySelector('button.device-control') as HTMLButtonElement;
    expect(toggle.hasAttribute('aria-checked')).toBe(false);
    expect(toggle.querySelector('.device-switch-track')).toBeNull();
    expect(toggle.textContent?.trim()).toBe('待同步');
    expect(card().querySelector('.device-data-hint')).toBeNull();
    const emitted = vi.fn();
    fixture.componentInstance.control.subscribe(emitted);
    toggle.click();
    expect(emitted).toHaveBeenCalledWith(expect.objectContaining({ binding: controls[0], stateFresh: false }));
  });

  it.each(['ble', 'lan', 'cloud-retry', 'presence-lost'] as const)(
    'retires an in-progress range on %s even when manifest and state revision are unchanged', cause => {
      controlFixture();
      const emitted = vi.fn(), interaction = vi.fn();
      fixture.componentInstance.control.subscribe(emitted);
      fixture.componentInstance.interactionChange.subscribe(interaction);
      const slider = card().querySelector('input[type=range]') as HTMLInputElement;
      pointer(slider, 'pointerdown'); input(30);
      if (cause === 'presence-lost') {
        const device = fixture.componentInstance.device;
        for (const cloudReachable of [false, true]) {
          device.data.cloudReachable = cloudReachable;
          device.subject.next({ cloudReachable });
        }
      } else if (cause === 'cloud-retry') {
        connectivity.next({ ...connectivity.value, cloudSessionState: 'retrying' });
        connectivity.next({ ...connectivity.value, cloudSessionState: 'ready' });
      } else {
        connectivity.next({ ...connectivity.value, activeTransport: cause, bleState: 'ready' });
      }
      pointer(slider, 'pointerup');
      slider.dispatchEvent(new Event('change', { bubbles: true }));
      expect(emitted).not.toHaveBeenCalled();
      expect(interaction.mock.calls).toEqual([[true], [false]]);
      pointer(slider, 'pointerdown'); input(30); pointer(slider, 'pointerup');
      expect(emitted).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ value: 30, stateFresh: true }));
    });

  it('does not interrupt a local drag on unrelated nearby or cloud changes', () => {
    controlFixture();
    connectivity.next({ ...connectivity.value, activeTransport: 'lan' });
    const emitted = vi.fn();
    fixture.componentInstance.control.subscribe(emitted);
    const slider = card().querySelector('input[type=range]') as HTMLInputElement;
    pointer(slider, 'pointerdown'); input(35);
    connectivity.next({ ...connectivity.value, bleNearbyOnly: true, cloudSessionState: 'retrying' });
    const device = fixture.componentInstance.device;
    device.data.cloudReachable = false;
    device.subject.next({ cloudReachable: false });
    pointer(slider, 'pointerup');
    expect(emitted).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ value: 35, stateFresh: true }));
  });

  it('releases the gesture as soon as a fitting slider moves into More on resize', () => {
    let resize!: ResizeObserverCallback;
    vi.stubGlobal('ResizeObserver', class {
      constructor(listener: ResizeObserverCallback) { resize = listener; }
      observe() {}
      disconnect() {}
    });
    fixture.destroy();
    fixture = TestBed.createComponent(Deviceblock);
    fixture.componentRef.setInput('device', source());
    fixture.componentRef.setInput('wide', false);
    controlFixture();
    const emitted = vi.fn(), interaction = vi.fn();
    fixture.componentInstance.control.subscribe(emitted);
    fixture.componentInstance.interactionChange.subscribe(interaction);
    const slider = card().querySelector<HTMLInputElement>('input[type=range]')!;
    pointer(slider, 'pointerdown'); input(30);
    const target = card();
    const rect = vi.spyOn(target, 'getBoundingClientRect').mockReturnValue({ width: 168 } as DOMRect);
    const entry: ResizeObserverEntry = { target, contentRect: target.getBoundingClientRect(),
      borderBoxSize: [], contentBoxSize: [], devicePixelContentBoxSize: [] };
    resize([entry], {} as ResizeObserver);
    expect(fixture.componentInstance.columns).toBe(2);
    expect(fixture.componentInstance.rangeFits).toBe(true);
    expect(interaction.mock.calls).toEqual([[true], [false]]);
    input(35); pointer(slider, 'pointerup');
    slider.dispatchEvent(new Event('change', { bubbles: true }));
    expect(emitted).not.toHaveBeenCalled();
    expect(interaction.mock.calls).toEqual([[true], [false]]);
    fixture.detectChanges();
    expect(card().querySelector('input[type=range]')).toBeNull();
    expect(card().querySelector('.device-metric-more')).not.toBeNull();
    rect.mockReturnValue({ width: 360 } as DOMRect);
    resize([entry], {} as ResizeObserver);
    fixture.detectChanges();
    expect(card().querySelector<HTMLInputElement>('input[type=range]')?.value).toBe('0');
  });

  it('retains two-column ranges and uses actual visible spans for a mixed row and its More fallback', () => {
    controlFixture();
    fixture.componentRef.setInput('bindings', [controls[0], controls[2]]); fixture.detectChanges();
    const footer = () => card().querySelector('.device-metrics') as HTMLElement;
    expect(footer().style.gridTemplateColumns).toContain('repeat(3,');
    expect((footer().querySelector('.device-range') as HTMLElement).style.gridColumn).toBe('span 2');
    expect(fixture.componentInstance.columns).toBe(4); expect(fixture.componentInstance.rangeFits).toBe(true);
    expect(footer().querySelector('input[type="range"]')).not.toBeNull();
    expect(footer().querySelector('.device-metric-more')).toBeNull();

    fixture.componentRef.setInput('bindings', [controls[2]]); fixture.detectChanges();
    expect(footer().style.gridTemplateColumns).toContain('repeat(4,');
    expect((footer().querySelector('.device-range') as HTMLElement).style.gridColumn).toBe('span 2');

    Object.assign(fixture.componentInstance, { measuredWidth: 284 });
    fixture.componentRef.setInput('bindings', controls); fixture.detectChanges();
    expect(fixture.componentInstance.columns).toBe(4); expect(fixture.componentInstance.rangeFits).toBe(false);
    expect(footer().style.gridTemplateColumns).toContain('repeat(3,');
    expect(footer().querySelectorAll('.device-metric')).toHaveLength(3);
    expect(footer().querySelector('.device-range')).toBeNull();
    expect(footer().querySelector('.device-metric-more .device-metric-visual')?.textContent?.trim()).toBe('···');
  });

  it('keeps all controls disabled in a preview and emits witnessed toggle/Action intents without changing State', () => {
    controlFixture(true, false);
    const emitted = vi.fn(), navigate = vi.fn();
    fixture.componentInstance.control.subscribe(emitted); fixture.nativeElement.addEventListener('click', navigate);
    expect([...card().querySelectorAll('button.device-control')].every(element => (element as HTMLButtonElement).disabled)).toBe(true);
    expect(card().querySelector('button[role="switch"]')?.textContent?.trim()).toBe('');
    expect(card().querySelector('.device-action-icon')).not.toBeNull();
    fixture.componentRef.setInput('controlsEnabled', true); fixture.detectChanges();
    const buttons = card().querySelectorAll('button.device-control');
    (buttons[0] as HTMLButtonElement).click(); (buttons[1] as HTMLButtonElement).click();
    expect(emitted.mock.calls.map(call => call[0])).toEqual(controls.slice(0, 2).map(binding => ({ binding,
      manifestFingerprint: 'ab', stateRevision: 1, stateFresh: true })));
    expect(navigate).not.toHaveBeenCalled(); expect(state.value.endpoints[0].value).toBe(false);
    expect((buttons[1] as HTMLButtonElement).textContent?.trim()).toBe('');
    expect((buttons[1] as HTMLButtonElement).getAttribute('aria-label')).toContain('button：执行');
  });

  it.each(['state', 'route', 'reconnected'] as const)(
    'does not let an old switch acquire a new witness before repaint on %s', cause => {
      controlFixture();
      const emitted = vi.fn();
      fixture.componentInstance.control.subscribe(emitted);
      if (cause === 'reconnected') {
        connectivity.next({ ...connectivity.value, cloudSessionState: 'retrying' });
        fixture.detectChanges();
      }
      const old = card().querySelector<HTMLButtonElement>('button.device-control')!;
      expect(old.getAttribute('aria-checked')).toBe('false');
      if (cause === 'state') {
        state.next({ ...state.value, stateRevision: 2, endpoints: state.value.endpoints.map(field =>
          field.key === 'power' ? { ...field, value: true } : field) });
      } else if (cause === 'route') {
        connectivity.next({ ...connectivity.value, activeTransport: 'lan' });
      } else {
        connectivity.next({ ...connectivity.value, cloudSessionState: 'ready' });
      }
      old.click();
      expect(emitted).not.toHaveBeenCalled();
      fixture.detectChanges();
      const current = card().querySelector<HTMLButtonElement>('button.device-control')!;
      expect(current.getAttribute('aria-checked')).toBe(String(cause === 'state'));
      current.click();
      expect(emitted).toHaveBeenCalledExactlyOnceWith({ binding: controls[0], manifestFingerprint: 'ab',
        stateRevision: cause === 'state' ? 2 : 1, stateFresh: true });
    });

  it('does not begin a range gesture on a replaced reading before the slider repaints', () => {
    controlFixture();
    const emitted = vi.fn();
    fixture.componentInstance.control.subscribe(emitted);
    const old = card().querySelector<HTMLInputElement>('input[type=range]')!;
    state.next({ ...state.value, stateRevision: 2, endpoints: state.value.endpoints.map(field =>
      field.key === 'level' ? { ...field, value: 10 } : field) });
    pointer(old, 'pointerdown'); input(35); pointer(old, 'pointerup');
    old.dispatchEvent(new Event('change', { bubbles: true }));
    expect(emitted).not.toHaveBeenCalled();
    fixture.detectChanges();
    const current = card().querySelector<HTMLInputElement>('input[type=range]')!;
    expect(current.value).toBe('10');
    pointer(current, 'pointerdown'); input(35); pointer(current, 'pointerup');
    expect(emitted).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ value: 35, stateRevision: 2 }));
  });

  it('renders a visible switch whose accessible state follows actual State rather than a click or ACK', () => {
    controlFixture();
    const emitted = vi.fn(); fixture.componentInstance.control.subscribe(emitted);
    const toggle = () => card().querySelector('button[role="switch"]') as HTMLButtonElement;
    expect(toggle().getAttribute('aria-checked')).toBe('false');
    expect(toggle().querySelector('.device-control-body.device-metric-visual')).not.toBeNull();
    expect(toggle().querySelector('.device-switch-track')).not.toBeNull();
    expect(toggle().querySelector('.device-switch-thumb')).not.toBeNull();
    expect(toggle().querySelector('.device-switch-track')?.classList.contains('is-on')).toBe(false);
    toggle().click(); fixture.detectChanges();
    expect(emitted).toHaveBeenCalledOnce();
    expect(toggle().getAttribute('aria-checked')).toBe('false');
    expect(toggle().querySelector('.device-switch-track')?.classList.contains('is-on')).toBe(false);
    fixture.componentRef.setInput('controlStates', { power: {
      phase: 'accepted', message: '已接受，等待新鲜状态', busy: true, blocked: false,
    } }); fixture.detectChanges();
    expect(toggle().getAttribute('aria-checked')).toBe('false');
    expect(toggle().querySelector('.device-control-feedback')?.textContent?.trim()).toBe('已接受');
    state.next({ ...state.value, stateRevision: 2, endpoints: state.value.endpoints.map(field =>
      field.key === 'power' ? { ...field, value: true } : field) });
    fixture.componentRef.setInput('controlStates', {}); fixture.detectChanges();
    expect(toggle().getAttribute('aria-checked')).toBe('true');
    expect(toggle().querySelector('.device-switch-track')?.classList.contains('is-on')).toBe(true);
    expect(emitted).toHaveBeenCalledOnce();
  });

  it('omits the visible name and keeps full confirmation text in the accessible description', () => {
    controlFixture();
    const message = '已接受，状态未确认；请在设备页核对，不要重复操作';
    fixture.componentRef.setInput('controlStates', { power: {
      phase: 'accepted', message, busy: false, blocked: true,
    } }); fixture.detectChanges();
    const toggle = card().querySelector('button[role="switch"]') as HTMLButtonElement;
    expect(toggle.querySelector(':scope > small')).toBeNull();
    expect(toggle.querySelector('.device-control-body')?.getAttribute('aria-hidden')).toBe('true');
    expect(toggle.querySelector('.device-control-body')?.textContent?.trim()).toBe('已接受');
    expect(toggle.textContent).not.toContain(message);
    expect(toggle.getAttribute('aria-label')).toContain(message);
    expect(toggle.getAttribute('title')).toContain(message);
    expect(toggle.disabled).toBe(true);
  });

  it('shows only the Action graphic while preserving its accessible name and explicit Null and Boolean action intents', () => {
    controlFixture();
    const emitted = vi.fn(); fixture.componentInstance.control.subscribe(emitted);
    const action = () => [...card().querySelectorAll('button.device-control')]
      .find(button => button.getAttribute('role') !== 'switch') as HTMLButtonElement;
    expect(action().querySelector(':scope > small')).toBeNull();
    expect(action().querySelector('.device-control-body .device-action-icon')).not.toBeNull();
    expect(action().querySelector('.device-control-body strong')).toBeNull();
    expect(action().textContent?.trim()).toBe('');
    expect(action().getAttribute('aria-label')).toContain('button：执行');
    expect(action().getAttribute('aria-checked')).toBeNull();
    action().click();
    expect(emitted).toHaveBeenLastCalledWith({ binding: controls[1],
      manifestFingerprint: 'ab', stateRevision: 1, stateFresh: true });
    const booleanAction = { ...controls[1], type: 0 };
    state.next({ ...state.value, manifestFingerprint: 'cd', endpoints: state.value.endpoints.map(field =>
      field.key === 'button' ? { ...field, manifestType: 0, valueType: 'boolean' } : field) });
    fixture.componentRef.setInput('bindings', [controls[0], booleanAction, controls[2]]); fixture.detectChanges();
    action().click();
    expect(emitted).toHaveBeenLastCalledWith({ binding: booleanAction,
      manifestFingerprint: 'cd', stateRevision: 1, stateFresh: true });
    expect(emitted.mock.calls.every(([intent]) => !Object.hasOwn(intent, 'value'))).toBe(true);
    expect(state.value.endpoints[0].value).toBe(false);
  });

  it('keeps bounded safety feedback visible without restoring the endpoint name or long request message', () => {
    controlFixture();
    const feedback = { connecting: '连接中', pending: '待确认', accepted: '已接受', unknown: '未确认', rejected: '请检查' } as const;
    for (const [phase, text] of Object.entries(feedback)) {
      const message = `${text}，请核对设备状态，不要重复操作`;
      fixture.componentRef.setInput('controlStates', { power: { phase, message, busy: true, blocked: false } });
      fixture.detectChanges();
      const toggle = card().querySelector('button[role="switch"]') as HTMLButtonElement;
      expect(toggle.textContent?.trim()).toBe(text);
      expect(toggle.querySelector('small')).toBeNull();
      expect(toggle.getAttribute('aria-label')).toContain('电源开关');
      expect(toggle.getAttribute('aria-label')).toContain(message);
      expect(toggle.getAttribute('title')).toContain(message);
      expect(toggle.disabled).toBe(true);
    }
  });

  it('uses the same value-only range preview and keeps the stale preparation hint without exposing the name', () => {
    controlFixture(true, false);
    state.next({ ...state.value, endpoints: state.value.endpoints.map(field => field.key === 'level' ? { ...field, unit: '%' } : field) });
    fixture.detectChanges();
    expect(card().querySelector('.device-range-info')?.textContent?.trim()).toBe('0%');
    expect(card().querySelector('.device-range-info small')).toBeNull();
    const slider = card().querySelector('input[type="range"]') as HTMLInputElement;
    expect(slider.disabled).toBe(true); expect(slider.getAttribute('aria-label')).toBe('level：0%');
    expect(slider.getAttribute('aria-valuetext')).toBe('0%');
    state.next({ ...state.value, stateFresh: false }); fixture.detectChanges();
    const prepare = card().querySelector('.device-range-prepare') as HTMLButtonElement;
    expect(prepare.textContent?.trim()).toBe('连接调节');
    expect(prepare.querySelector('small')).toBeNull(); expect(prepare.getAttribute('aria-label')).toContain('level');
    expect(prepare.disabled).toBe(true);
  });

  it('removes live switch, Action body and slider in editing and emits configuration only', () => {
    controlFixture();
    const emitted = vi.fn(), configure = vi.fn();
    fixture.componentInstance.control.subscribe(emitted); fixture.componentInstance.configure.subscribe(configure);
    fixture.componentRef.setInput('editing', true); fixture.detectChanges();
    expect(card().querySelector('button.device-control,[role="switch"],.device-control-body,input[type="range"]')).toBeNull();
    const tiles = [...card().querySelectorAll('.device-metric')] as HTMLElement[];
    expect(tiles).toHaveLength(3);
    expect(tiles[0].querySelector('.device-switch-track')).not.toBeNull();
    expect(tiles[0].textContent?.trim()).toBe(''); expect(tiles[0].getAttribute('aria-label')).toContain('电源开关');
    expect(tiles[1].querySelector('.device-action-icon')).not.toBeNull();
    expect(tiles[1].textContent?.trim()).toBe(''); expect(tiles[1].getAttribute('aria-label')).toContain('button');
    for (const tile of tiles) tile.click();
    expect(configure.mock.calls).toEqual([['power'], ['button'], ['level']]);
    expect(emitted).not.toHaveBeenCalled();
  });

  it('blocks shared read-only/endpoint ACL and busy/unknown writes but keeps editing as configuration only', () => {
    controlFixture();
    const emitted = vi.fn(), configure = vi.fn();
    fixture.componentInstance.control.subscribe(emitted); fixture.componentInstance.configure.subscribe(configure);
    fixture.componentRef.setInput('device', { ...source(), config: { ...source().config, isShared: true },
      data: { cloudReachable: true, canCommand: false } }); fixture.detectChanges();
    expect((card().querySelector('button.device-control') as HTMLButtonElement).disabled).toBe(true);
    fixture.componentRef.setInput('device', source());
    fixture.componentRef.setInput('controlStates', { power: { phase: 'unknown', message: '结果未确认', busy: false, blocked: true } });
    fixture.detectChanges();
    const blocked = card().querySelector('button.device-control') as HTMLButtonElement;
    expect(blocked.disabled).toBe(true); expect(blocked.getAttribute('aria-label')).toContain('结果未确认');
    fixture.componentRef.setInput('editing', true); fixture.detectChanges();
    (card().querySelector('.device-metric') as HTMLElement).click();
    expect(configure).toHaveBeenCalledWith('power'); expect(emitted).not.toHaveBeenCalled();
    expect(card().querySelector('input[type="range"]')).toBeNull();
  });

  it('uses a stale range tap only to request preparation, not a guessed numeric value', () => {
    controlFixture(false);
    const emitted = vi.fn(); fixture.componentInstance.control.subscribe(emitted);
    expect(card().querySelector('input[type="range"]')).toBeNull();
    (card().querySelector('.device-range-prepare') as HTMLButtonElement).click();
    expect(emitted).toHaveBeenCalledWith({ binding: controls[2], manifestFingerprint: 'ab', stateRevision: 1, stateFresh: false });
    expect(state.value.endpoints[2].value).toBe(0);
  });

  it('previews pointer input locally and submits once at release with the original witness', () => {
    controlFixture();
    const emitted = vi.fn(), interaction = vi.fn();
    fixture.componentInstance.control.subscribe(emitted); fixture.componentInstance.interactionChange.subscribe(interaction);
    const slider = card().querySelector('input[type="range"]') as HTMLInputElement;
    pointer(slider, 'pointerdown'); input(25); fixture.detectChanges();
    slider.dispatchEvent(new Event('change', { bubbles: true }));
    expect(emitted).not.toHaveBeenCalled(); expect(state.value.endpoints[2].value).toBe(0);
    expect(card().querySelector('.device-range-info strong')?.textContent).toBe('25');
    pointer(slider, 'pointerup'); slider.dispatchEvent(new Event('change', { bubbles: true }));
    expect(emitted).toHaveBeenCalledOnce();
    expect(emitted).toHaveBeenCalledWith({ binding: controls[2], value: 25,
      manifestFingerprint: 'ab', stateRevision: 1, stateFresh: true });
    expect(interaction.mock.calls).toEqual([[true], [false]]);
  });

  it('commits keyboard input on keyup and assistive input on change without duplicate trailing changes', () => {
    controlFixture(); const emitted = vi.fn(); fixture.componentInstance.control.subscribe(emitted);
    const slider = card().querySelector('input[type="range"]') as HTMLInputElement;
    slider.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })); input(5);
    slider.dispatchEvent(new Event('change', { bubbles: true })); expect(emitted).not.toHaveBeenCalled();
    slider.dispatchEvent(new KeyboardEvent('keyup', { key: 'ArrowRight', bubbles: true }));
    slider.dispatchEvent(new Event('change', { bubbles: true })); expect(emitted).toHaveBeenCalledOnce();
    input(10); expect(emitted).toHaveBeenCalledOnce();
    slider.dispatchEvent(new Event('change', { bubbles: true }));
    slider.dispatchEvent(new Event('change', { bubbles: true }));
    expect(emitted.mock.calls.map(call => call[0].value)).toEqual([5, 10]);
  });

  it.each(['pointercancel', 'blur', 'editing', 'disabled', 'state', 'manifest', 'background'] as const)(
    'drops the local range draft on %s and ignores its trailing native change', cause => {
      controlFixture(); const emitted = vi.fn(), interaction = vi.fn();
      fixture.componentInstance.control.subscribe(emitted); fixture.componentInstance.interactionChange.subscribe(interaction);
      const slider = card().querySelector('input[type="range"]') as HTMLInputElement;
      pointer(slider, 'pointerdown'); input(30);
      if (cause === 'pointercancel' || cause === 'blur') slider.dispatchEvent(new Event(cause, { bubbles: true }));
      else if (cause === 'editing') fixture.componentRef.setInput('editing', true);
      else if (cause === 'disabled') fixture.componentRef.setInput('controlsEnabled', false);
      else if (cause === 'state') state.next({ ...state.value, stateRevision: 2 });
      else if (cause === 'manifest') state.next({ ...state.value, manifestFingerprint: 'changed' });
      else port.appActive.next(false);
      slider.dispatchEvent(new Event('change', { bubbles: true }));
      expect(emitted).not.toHaveBeenCalled(); expect(interaction.mock.calls).toEqual([[true], [false]]);
      expect(fixture.componentInstance.rangeValue(fixture.componentInstance.metrics[2])).toBe(0);
    });

  it('does not coerce an unsafe integer State into an adjustable native range', () => {
    controlFixture(); state.next({ ...state.value, endpoints: state.value.endpoints.map(field => field.key === 'level'
      ? { ...field, value: 9007199254740993n } : field) }); fixture.detectChanges();
    expect(card().querySelector('input[type="range"]')).toBeNull();
    expect(card().querySelector('.device-range-prepare')).not.toBeNull();
  });
});
