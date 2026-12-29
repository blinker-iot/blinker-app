import { BehaviorSubject, Subject } from 'rxjs';
import { describe, expect, it, vi } from 'vitest';
import { homeCardStyle, saveHomeCardStyle } from '../../../core/services/home-card-style';
import { Deviceblock } from './deviceblock';
import type { DeviceUiConnectivitySnapshot } from '../../../core/device-v2/device-ui.port';
import { validateDeviceUiControlValue } from '../../../core/device-v2/endpoint-control';
import { decodeStatePageBody, encodeCommandBody, type DeviceV2ManifestField } from '../../../core/protocol/device-v2';

describe('device card presence evidence', () => {
  const harness = (cloud = true) => {
    const connectivity = new BehaviorSubject<DeviceUiConnectivitySnapshot>({
      activeTransport: cloud ? 'cloud' : 'ble', directConnectAllowed: true, bleAccess: true,
      bleAdapterEnabled: true, bleNearby: false, bleState: 'idle', cloudSessionState: 'ready',
    });
    const state = new BehaviorSubject<any>({ stateFresh: true, endpoints: [] });
    const card = new Deviceblock({ watchState: () => state, watchConnectivity: () => connectivity } as any,
      { markForCheck: vi.fn() } as any, { onDestroy: vi.fn() } as any);
    card.device = { deviceName: 'device', cloudEnabled: cloud, config: {}, data: { cloudReachable: cloud },
      subject: new Subject() } as any;
    const set = (value: Partial<DeviceUiConnectivitySnapshot>) => connectivity.next({ ...connectivity.value, ...value });
    return { card, set, state };
  };

  function decodedRange(sample: number, minimum = 0, step = 0.1, unit = '°C', type: 3 | 4 = 3) {
    const field: DeviceV2ManifestField = { id: 1, key: 'level', kind: 0, type, access: 3,
      constraints: { minimum, maximum: 100, step, unit } };
    // A single writable Property echoed in a one-field, ID-mode StatePage.
    const values = encodeCommandBody(field, sample);
    const page = decodeStatePageBody(Uint8Array.of(0xa5, 0, 1, 1, 0, 2, 1, 3, 1, 4, ...values), [field]);
    const { card, state } = harness();
    Object.assign(card, { measuredWidth: 360 });
    card.controlsEnabled = true;
    card.bindings = [{ key: field.key, kind: field.kind, type, mode: 'range' }];
    const endpoint = { ...field.constraints, id: field.id, key: field.key, manifestKind: field.kind,
      manifestType: type, role: 'property', valueType: 'number', readable: true, writable: true,
      value: page.values[field.key].value };
    state.next({ manifestAccepted: true, manifestRevision: 1, manifestFingerprint: 'ab',
      stateFresh: true, stateRevision: page.revision, endpoints: [endpoint] });
    const control = vi.fn();
    card.control.subscribe(control);
    return { card, state, control, metric: card.visibleMetrics[0] };
  }

  it.each([
    [23.7, 0, 0.1, '°C'], [23.9, 0, 0.1, '°C'], [0.45, 0.05, 0.2, '%'], [-0.01, -10, 0.01, ''],
  ] as const)('keeps decoded Float32 range %s usable on its unique step without changing State',
    (sample, minimum, step, unit) => {
      const { card, metric, control } = decodedRange(sample, minimum, step, unit);
      const raw = Math.fround(sample);
      expect(metric.field?.value).toBe(raw);
      expect(card.canInteract(metric)).toBe(true);
      expect(card.rangeReady(metric)).toBe(true);
      expect(card.rangeValue(metric)).toBe(sample);
      expect(card.rangeDisplay(metric)).toBe(String(sample));
      expect(Math.fround(card.rangeValue(metric))).toBe(raw);
      expect(metric.field?.value).toBe(raw);
      expect(control).not.toHaveBeenCalled();
    });

  it('keeps range input validation strict and emits only for an actual step change', () => {
    const { card, metric, control } = decodedRange(23.7);
    const raw = metric.field!.value;
    expect(() => validateDeviceUiControlValue(metric.field!, raw)).toThrow('DEVICE_UI_STEP_MISMATCH');
    const change = (value: string) => card.rangeChange(metric, {
      currentTarget: { value }, stopPropagation: vi.fn(),
    } as unknown as Event);
    change('23.7');
    change(String(raw));
    change('23.75');
    expect(control).not.toHaveBeenCalled();
    change('23.8');
    expect(control).toHaveBeenCalledTimes(1);
    expect(control.mock.calls[0][0].value).toBe(23.8);
  });

  it('does not guess Float64, off-grid, ambiguous or out-of-range readings from their unit', () => {
    for (const { card, metric } of [decodedRange(Math.fround(23.7), 0, 0.1, '°C', 4),
      decodedRange(23.75), decodedRange(23.7, 0, 1e-7), decodedRange(23.7, 0, 0.2)]) {
      expect(card.rangeReady(metric)).toBe(false);
    }
    const { card, metric } = decodedRange(23.7);
    expect(card.rangeReady({ ...metric, field: { ...metric.field!, maximum: 23.7 } })).toBe(false);
    expect(card.rangeReady({ ...metric, field: { ...metric.field!, value: 23.7000001 } })).toBe(false);
  });

  it.each([23.5, -23.5])('rejects an ambiguous on-grid Float32 %s even if validation succeeds', sample => {
    const step = 1e-7;
    const { card, metric, control } = decodedRange(sample, sample < 0 ? -100 : 0, step);
    const adjacent = sample + step;
    expect(metric.field?.value).toBe(sample);
    expect(Math.fround(adjacent)).toBe(sample);
    expect(() => validateDeviceUiControlValue(metric.field!, sample)).not.toThrow();
    expect(() => validateDeviceUiControlValue(metric.field!, adjacent)).not.toThrow();
    const interactions = vi.fn();
    card.interactionChange.subscribe(interactions);
    card.rangeChange(metric, { currentTarget: { value: String(adjacent) }, stopPropagation: vi.fn() } as unknown as Event);
    expect(control).not.toHaveBeenCalled();
    expect(interactions).not.toHaveBeenCalled();
    expect(card.rangeReady(metric)).toBe(false);
  });

  it('does not turn a cached or read-only range into an actionable control', () => {
    const { card, state, metric, control } = decodedRange(23.7);
    state.next({ ...state.value, fromCache: true });
    expect(card.rangeReady(metric)).toBe(false);
    state.next({ ...state.value, fromCache: false, endpoints: [{ ...metric.field, writable: false }] });
    expect(card.canInteract(card.visibleMetrics[0])).toBe(false);
    expect(card.rangeReady(card.visibleMetrics[0])).toBe(false);
    expect(control).not.toHaveBeenCalled();
  });

  it('switches ordinary cards locally without inventing an assignment or changing an imported illustration', () => {
    const before = homeCardStyle(), h = harness();
    try {
      saveHomeCardStyle('modern');
      expect(h.card.cardFace).toBeUndefined();
      const connectivity = h.card.status;
      expect(saveHomeCardStyle('classic')).toBe(true);
      expect(h.card.cardFace?.image).toContain('diyarduino.png');
      expect(h.card.linkedArtwork).toBeUndefined();
      expect(h.card.linkedPower).toBeUndefined();
      expect(h.card.status).toBe(connectivity);
      const art = { name: '灯', image: 'img/legacy-import/devices/ownlight2.png' };
      h.card.linkedArtwork = art;
      expect(h.card.cardFace).toBe(art);
      saveHomeCardStyle('modern');
      expect(h.card.cardFace).toBe(art);
    } finally { saveHomeCardStyle(before); }
  });

  it.each(['scanning', 'connecting', 'retrying'] as const)('%s alone cannot manufacture blue BLE or hide Cloud', phase => {
    const h = harness(); h.set({ bleState: phase });
    expect(h.card.transportIcon).toBe('fa-light fa-wifi');
    expect(h.card.status).toBe('ready'); expect(h.card.statusText).toBe('云端已同步');
    const direct = harness(false); direct.set({ bleState: phase });
    expect(direct.card.status).toBe('unknown');
  });

  it('QA-2 keeps the actual Cloud channel primary when a matched BLE advertisement is nearby', () => {
    const h = harness(); h.set({ bleNearby: true, bleState: 'scanning' });
    expect(h.card.transportIcon).toBe('fa-light fa-wifi');
    expect(h.card.status).toBe('ready'); expect(h.card.statusText).toBe('云端已同步');
    h.set({ bleNearby: false }); expect(h.card.transportIcon).toBe('fa-light fa-wifi');
  });

  it('only ready Direct is green, and radio loss cannot retain green', () => {
    const h = harness(false); h.set({ activeTransport: 'ble', bleState: 'ready', bleNearby: false });
    expect(h.card.status).toBe('ready'); expect(h.card.canControl).toBe(true);
    h.set({ bleAdapterEnabled: false }); expect(h.card.status).toBe('offline');
    expect(h.card.canControl).toBe(false);
  });

  it('QA-2 does not mark a connected BLE channel ready before a fresh State is available', () => {
    const h = harness(false); h.set({ activeTransport: 'ble', bleState: 'ready' });
    h.state.next({ stateFresh: false, endpoints: [] });
    expect(h.card.canControl).toBe(false); expect(h.card.status).toBe('reachable');
    expect(h.card.statusText).toBe('蓝牙已连接，数据待同步');
    h.state.next({ stateFresh: true, endpoints: [] });
    expect(h.card.canControl).toBe(true); expect(h.card.status).toBe('ready');
    expect(h.card.statusText).toBe('蓝牙已连接');
  });

  it('does not treat missing Cloud evidence as confirmed offline', () => {
    const h = harness();
    h.card.device.data.cloudReachable = undefined;
    expect(h.card.status).toBe('unknown'); expect(h.card.statusText).toBe('状态未知');
    h.card.device.data.cloudReachable = false;
    expect(h.card.status).toBe('offline'); expect(h.card.statusText).toBe('离线');
  });

  it('uses the actual LAN channel instead of a stale Cloud flag', () => {
    const h = harness();
    h.card.device.data.cloudReachable = false;
    h.set({ activeTransport: 'lan' });
    expect(h.card.transportIcon).toBe('fa-light fa-network-wired');
    expect(h.card.status).toBe('ready'); expect(h.card.statusText).toBe('局域网已同步');
    h.state.next({ stateFresh: false, endpoints: [] });
    expect(h.card.status).toBe('reachable'); expect(h.card.statusText).toBe('局域网已连接');
  });

  it('keeps a replacement card isolated from all three old device streams', () => {
    const route = (activeTransport: 'cloud' | 'ble'): DeviceUiConnectivitySnapshot => ({
      activeTransport, directConnectAllowed: true, bleAccess: true, bleAdapterEnabled: true,
      bleNearby: false, bleState: 'ready', cloudSessionState: 'ready',
    });
    const state = (value: number) => ({ stateFresh: true, manifestAccepted: true, manifestRevision: 1,
      manifestFingerprint: 'fixture-manifest', stateRevision: 1, endpoints: [{ id: 1, key: 'temperature',
        role: 'property', valueType: 'number', manifestKind: 0, manifestType: 3,
        readable: true, writable: false, value }] });
    const first = { state: new BehaviorSubject(state(11)), connectivity: new BehaviorSubject(route('cloud')),
      events: new Subject<any>() };
    const second = { state: new BehaviorSubject(state(22)), connectivity: new BehaviorSubject(route('ble')),
      events: new Subject<any>() };
    let cleanup = () => {};
    const markForCheck = vi.fn();
    const card = new Deviceblock({
      watchState: (id: string) => (id === 'first' ? first : second).state,
      watchConnectivity: (id: string) => (id === 'first' ? first : second).connectivity,
    } as any, { markForCheck } as any, { onDestroy: (callback: () => void) => { cleanup = callback; } } as any);
    const control = vi.fn(); card.control.subscribe(control);
    const device = (id: string, streams: typeof first) => ({ deviceName: id, name: id, cloudEnabled: id === 'first',
      config: {}, data: { cloudReachable: true }, subject: streams.events }) as any;
    try {
      card.device = device('first', first);
      expect(card.automaticMetrics[0]?.display).toBe('11');
      card.device = device('second', second);
      expect(card.automaticMetrics[0]?.display).toBe('22');
      markForCheck.mockClear();
      first.state.next(state(99));
      first.connectivity.next({ ...route('cloud'), bleNearby: true });
      first.events.next({ key: 'customName', value: 'obsolete-name' });
      expect(markForCheck).not.toHaveBeenCalled();
      expect(card.device.deviceName).toBe('second');
      expect(card.device.config.customName).toBeUndefined();
      expect(card.automaticMetrics[0]?.display).toBe('22');
      expect(card.transportIcon).toBe('fa-brands fa-bluetooth-b');
      expect(card.status).toBe('ready');
      expect(control).not.toHaveBeenCalled();
      second.state.next(state(23));
      second.connectivity.next({ ...route('ble'), bleAdapterEnabled: false });
      expect(card.automaticMetrics[0]?.display).toBe('23');
      expect(card.status).toBe('offline');
      expect(card.canControl).toBe(false);
    } finally { cleanup(); }
  });

  it('only consumes the tile event in editing mode and emits the selected binding key', () => {
    const h = harness(), configured = vi.fn();
    h.card.configure.subscribe(configured);
    const event = new Event('click', { bubbles: true, cancelable: true });
    const stop = vi.spyOn(event, 'stopPropagation'), prevent = vi.spyOn(event, 'preventDefault');
    h.card.configureMetric(event, 'power');
    expect(stop).not.toHaveBeenCalled(); expect(prevent).not.toHaveBeenCalled();
    expect(configured).not.toHaveBeenCalled();
    h.card.editing = true; h.card.configureMetric(event, 'power');
    expect(stop).toHaveBeenCalledOnce(); expect(prevent).toHaveBeenCalledOnce();
    expect(configured).toHaveBeenCalledWith('power');
    h.card.configureMetric(event);
    expect(configured).toHaveBeenLastCalledWith(undefined);
  });

  it('reports bounded presentation capacity only when it changes', async () => {
    const h = harness(), reported = vi.fn();
    h.card.capacityChange.subscribe(reported);
    h.card.wide = true; await Promise.resolve();
    expect(reported).toHaveBeenCalledWith(4);
    h.card.wide = true; await Promise.resolve();
    expect(reported).toHaveBeenCalledOnce();
    h.card.wide = false; await Promise.resolve();
    expect(reported).toHaveBeenLastCalledWith(2);
    expect(reported).toHaveBeenCalledTimes(2);
  });

  it.each([false, true])('measures legacy card width only when container units are unsupported: %s', supported => {
    const h = harness(), element = document.createElement('article');
    let width = 136;
    vi.spyOn(element, 'getBoundingClientRect').mockImplementation(() => ({ width } as DOMRect));
    Object.assign(h.card, { cardElement: { nativeElement: element } });
    vi.stubGlobal('CSS', { supports: vi.fn(() => supported) });
    try {
      (h.card as any).measureCard();
      expect(element.style.getPropertyValue('--device-card-width-px')).toBe(supported ? '' : '136px');
      width = 284; (h.card as any).measureCard();
      expect(element.style.getPropertyValue('--device-card-width-px')).toBe(supported ? '' : '284px');
      width = 0; (h.card as any).measureCard();
      expect(element.style.getPropertyValue('--device-card-width-px')).toBe(supported ? '' : '284px');
    } finally { vi.unstubAllGlobals(); }
  });

  it('keeps single items in base columns and distributes multiple visible spans without changing capacity reports', async () => {
    const h = harness(), capacities = vi.fn(), ranges = vi.fn();
    Object.assign(h.card, { measuredWidth: 360 });
    h.card.capacityChange.subscribe(capacities); h.card.rangeCapacityChange.subscribe(ranges);
    h.card.wide = true; await Promise.resolve();
    const read = { key: 'temperature', kind: 0, type: 3 };
    const range = { key: 'level', kind: 0, type: 2, mode: 'range' as const };
    h.card.bindings = [read]; expect(h.card.rowColumns).toBe(4);
    h.card.bindings = [range]; expect(h.card.rowColumns).toBe(4);
    h.card.bindings = [read, range]; expect(h.card.rowColumns).toBe(3);
    h.card.bindings = [read, { ...read, key: 'humidity' }]; expect(h.card.rowColumns).toBe(2);
    expect(h.card.columns).toBe(4); expect(h.card.rangeFits).toBe(true);
    expect(capacities.mock.calls).toEqual([[4]]); expect(ranges.mock.calls).toEqual([[true]]);
  });

  it('reserves one visible More span without using the smaller presentation column count to admit a range', () => {
    const h = harness(); Object.assign(h.card, { measuredWidth: 284 });
    h.card.bindings = [{ key: 'temperature', kind: 0, type: 3 }, { key: 'humidity', kind: 0, type: 3 },
      { key: 'level', kind: 0, type: 2, mode: 'range' }];
    expect(h.card.columns).toBe(4); expect(h.card.rowColumns).toBe(3);
    expect(h.card.rangeFits).toBe(false); expect(h.card.hasMore).toBe(true);
    expect(h.card.visibleMetrics.map(metric => metric.key)).toEqual(['temperature', 'humidity']);
  });

  it('reports capacity and range-fit again after a size mode change even if the measured width is unchanged', async () => {
    const h = harness(), capacities = vi.fn(), ranges = vi.fn();
    Object.assign(h.card, { measuredWidth: 160 });
    h.card.capacityChange.subscribe(capacities); h.card.rangeCapacityChange.subscribe(ranges);
    h.card.wide = true; await Promise.resolve();
    h.card.wide = false; await Promise.resolve();
    expect(capacities.mock.calls).toEqual([[2], [2]]);
    expect(ranges.mock.calls).toEqual([[false], [false]]);
  });
});
