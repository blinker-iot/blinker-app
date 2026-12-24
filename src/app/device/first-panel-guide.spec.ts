import '@angular/compiler';
import { Component, ContentChild, EventEmitter, Input, Output, TemplateRef } from '@angular/core';
import { NgTemplateOutlet } from '@angular/common';
import { TestBed } from '@angular/core/testing';
import { IonModal } from '@ionic/angular/standalone';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Subject } from 'rxjs';
import type { BlinkerDevice } from '../core/model/device.model';
import type { DeviceUiSnapshot } from '../core/device-v2/device-ui.port';
import type { DataService } from '../core/services/data.service';
import { prepareDeviceGuide, rememberNewDevice, newDeviceOffer, replayDeviceGuide } from '../core/services/first-device-guide';
import { homeCardStyle, saveHomeCardStyle } from '../core/services/home-card-style';
import { FirstPanelGuideComponent, guideExamples } from './first-panel-guide';

const initialStyle = homeCardStyle();
const id = 'new-device';
function fixtureData() {
  const user = 'guide-fixture-' + Math.random().toString(36).slice(2);
  const device = { id, deviceName: id, config: { mode: 'bbp2', isShared: false } } as BlinkerDevice;
  const source = { sessionEpoch: 4, auth: { uuid: user, accessToken: 'fixture' },
    device: { list: [] as string[], dict: { [id]: device } } };
  return { data: source as unknown as DataService, source, device };
}
const snapshot: DeviceUiSnapshot = {
  manifestRevision: 1, manifestFingerprint: 'ab'.repeat(32), manifestAccepted: true,
  stateRevision: 1, stateFresh: true,
  endpoints: [
    { id: 1, key: 'power', role: 'property', valueType: 'boolean', readable: true, writable: true, notifies: true, value: true },
    { id: 2, key: 'hidden', role: 'property', valueType: 'text', readable: true, writable: false,
      notifies: true, value: 'never copy endpoint contents' },
  ],
};

@Component({
  standalone: true,
  // eslint-disable-next-line @angular-eslint/component-selector -- Test double must match the production Ionic element.
  selector: 'ion-modal',
  imports: [NgTemplateOutlet],
  template: '@if (isOpen) { <ng-container [ngTemplateOutlet]="body" /> }',
})
class ModalBodyComponent {
  @Input() isOpen = false;
  @Output() didDismiss = new EventEmitter<void>();
  @ContentChild(TemplateRef) body!: TemplateRef<unknown>;
}

describe('first panel after a new device is added', () => {
  afterEach(() => {
    TestBed.resetTestingModule();
    if (initialStyle !== homeCardStyle()) saveHomeCardStyle(initialStyle);
    vi.restoreAllMocks();
  });

  it('does not infer a new device from a route, existing inventory, or wrong Wi-Fi confirmation', () => {
    const { data, source, device } = fixtureData();
    expect(newDeviceOffer(data, id, device)).toBeUndefined();
    const confirm = prepareDeviceGuide(data, id)!;
    confirm('another');
    expect(newDeviceOffer(data, id, device)).toBeUndefined();
    source.device.list.push(id);
    expect(prepareDeviceGuide(data, id)).toBeUndefined();
    confirm(id);
    expect(newDeviceOffer(data, 'another', device)).toBeUndefined();
    expect(newDeviceOffer(data, id, device)?.dismiss()).toBe(true);
    expect(newDeviceOffer(data, id, device)).toBeUndefined();
  });

  it.each([{ isShared: true }, { disabled: true }, { isPreview: true }, { canEditConsole: false }, { mode: 'mqtt' }])(
    'does not offer controls for %j', config => {
      const { data, device } = fixtureData();
      rememberNewDevice(data, id);
      Object.assign(device.config, config);
      expect(newDeviceOffer(data, id, device)).toBeUndefined();
    });

  it('retires the offer on a profile change before completion or after presentation', () => {
    const { data, source, device } = fixtureData();
    const confirm = prepareDeviceGuide(data, id)!;
    source.sessionEpoch++;
    confirm(id);
    expect(newDeviceOffer(data, id, device)).toBeUndefined();
    rememberNewDevice(data, id);
    const current = newDeviceOffer(data, id, device)!;
    source.auth.uuid = 'other';
    expect(current.current()).toBe(false);
    expect(current.dismiss()).toBe(false);
  });

  it('reoffers an untouched invitation after catalogue replacement and retires its old callbacks', () => {
    const { data, source, device } = fixtureData();
    rememberNewDevice(data, id);
    const initial = newDeviceOffer(data, id, device)!;
    expect(initial.current()).toBe(true);
    const refreshed = source.device.dict[id] = { ...device } as BlinkerDevice;
    expect(initial.current()).toBe(false);
    expect(initial.dismiss()).toBe(false);
    const current = newDeviceOffer(data, id, refreshed)!;
    expect(current.current()).toBe(true);
    expect(current.dismiss()).toBe(true);
    expect(current.dismiss()).toBe(false);
    expect(newDeviceOffer(data, id, refreshed)).toBeUndefined();
  });

  it('keeps manual replays separate from both pending and already-seen invitations', () => {
    const { data, source, device } = fixtureData();
    rememberNewDevice(data, id);
    source.device.list.push(id);
    expect(replayDeviceGuide(data, id, device)).toBeUndefined();
    Object.assign(source, { isAuthCommitted: true });
    const invite = newDeviceOffer(data, id, device)!;
    const replay = replayDeviceGuide(data, id, device)!;
    expect(replay.dismiss()).toBe(true);
    expect(replay.dismiss()).toBe(false);
    expect(invite.dismiss()).toBe(true);
    expect(replayDeviceGuide(data, id, device)?.dismiss()).toBe(true);
    expect(newDeviceOffer(data, id, device)).toBeUndefined();
    const stale = replayDeviceGuide(data, id, device)!;
    source.device.dict[id] = { ...device } as BlinkerDevice;
    expect(stale.dismiss()).toBe(false);
    expect(replayDeviceGuide(data, id, device)).toBeUndefined();
  });

  it('starts a replay directly with the current capabilities and skips staged choices without saving', async () => {
    await TestBed.configureTestingModule({ imports: [FirstPanelGuideComponent] })
      .overrideComponent(FirstPanelGuideComponent, { remove: { imports: [IonModal] }, add: { imports: [ModalBodyComponent] } })
      .compileComponents();
    const fixture = TestBed.createComponent(FirstPanelGuideComponent);
    const panel = fixture.componentInstance;
    const root: HTMLElement = fixture.nativeElement;
    const closed = vi.fn();
    panel.closed.subscribe(closed);
    fixture.componentRef.setInput('device', fixtureData().device);
    fixture.componentRef.setInput('snapshot', snapshot);
    fixture.componentRef.setInput('replay', true);
    fixture.detectChanges();
    expect(root.querySelector('.invite')).toBeNull();
    expect(root.textContent).toContain('按设备能力演示');
    expect(root.textContent).toContain('电源开关');
    panel.home = initialStyle === 'classic' ? 'modern' : 'classic';
    panel.panel = 'legacy';
    root.querySelector<HTMLButtonElement>('header button')!.click();
    expect(closed).not.toHaveBeenCalled();
    panel.dismissed();
    expect(closed).toHaveBeenCalledWith(undefined);
    expect(homeCardStyle()).toBe(initialStyle);
  });

  it('offers once per account and discards stale add actions', () => {
    const { data, source, device } = fixtureData();
    const now = Date.now();
    const time = vi.spyOn(Date, 'now').mockReturnValue(now);
    rememberNewDevice(data, id);
    time.mockReturnValue(now + 30 * 60_000);
    expect(newDeviceOffer(data, id, device)).toBeUndefined();
    rememberNewDevice(data, id);
    expect(newDeviceOffer(data, id, device)?.dismiss()).toBe(true);
    const restored = { ...source } as unknown as DataService;
    rememberNewDevice(restored, id);
    expect(newDeviceOffer(restored, id, device)).toBeUndefined();
  });

  it('ignores a late lookup from a replaced card without consuming the invitation on the refreshed card', () => {
    const { data, source, device } = fixtureData();
    rememberNewDevice(data, id);
    const refreshed = source.device.dict[id] = { ...device } as BlinkerDevice;
    const current = newDeviceOffer(data, id, refreshed)!;
    expect(current.current()).toBe(true);
    expect(newDeviceOffer(data, id, device)).toBeUndefined();
    expect(current.current()).toBe(true);
    expect(current.dismiss()).toBe(true);
  });

  it('rejects an invitation left open past its deadline without marking the tutorial as completed', () => {
    const { data, device } = fixtureData();
    const now = Date.now();
    const time = vi.spyOn(Date, 'now').mockReturnValue(now);
    rememberNewDevice(data, id);
    const opened = newDeviceOffer(data, id, device)!;
    time.mockReturnValue(now + 30 * 60_000);
    expect(opened.current()).toBe(false);
    expect(opened.dismiss()).toBe(false);
    rememberNewDevice(data, id);
    expect(newDeviceOffer(data, id, device)?.dismiss()).toBe(true);
  });

  describe('confirmed first-panel invitation after reload', () => {
    function reload(source: ReturnType<typeof fixtureData>['source']) {
      const device = { ...source.device.dict[id], config: { ...source.device.dict[id].config } } as BlinkerDevice;
      const next = { ...source, sessionEpoch: source.sessionEpoch + 10, isAuthCommitted: true,
        auth: { ...source.auth }, authDataChanged: new Subject<void>(),
        device: { list: [id], dict: { [id]: device } } };
      return { data: next as unknown as DataService, source: next, device };
    }

    function remember() {
      const f = fixtureData();
      const writes = vi.spyOn(localStorage, 'setItem');
      rememberNewDevice(f.data, id);
      const stored = writes.mock.calls.find(([key]) => key.endsWith(':pending'));
      writes.mockRestore();
      return { ...f, stored };
    }

    it('restores only a confirmed local add, including after the owner catalogue already contains it', () => {
      const f = remember();
      const cold = reload(f.source);
      expect(newDeviceOffer(cold.data, id, cold.device)?.current()).toBe(true);
      expect(f.stored).toBeDefined();
      expect(JSON.parse(f.stored![1])).toEqual({ version: 1, device: id,
        createdAt: expect.any(Number), until: expect.any(Number) });
      expect(f.stored![1]).not.toContain('fixture');
      const unrelated = fixtureData();
      unrelated.source.device.list.push(id);
      expect(newDeviceOffer(unrelated.data, id, unrelated.device)).toBeUndefined();
    });

    it('waits for committed authentication and preserves another account\'s pending invitation', () => {
      const f = remember(), cold = reload(f.source);
      cold.source.isAuthCommitted = false;
      expect(newDeviceOffer(cold.data, id, cold.device)).toBeUndefined();
      cold.source.isAuthCommitted = true;
      const other = reload(f.source);
      other.source.auth.uuid = 'another-owner';
      expect(newDeviceOffer(other.data, id, other.device)).toBeUndefined();
      expect(newDeviceOffer(cold.data, id, cold.device)?.current()).toBe(true);
    });

    it('does not restore an unconfirmed add merely because its card appears in the catalogue', () => {
      const f = fixtureData();
      const confirm = prepareDeviceGuide(f.data, id);
      expect(confirm).toBeTypeOf('function');
      const cold = reload(f.source);
      expect(newDeviceOffer(cold.data, id, cold.device)).toBeUndefined();
    });

    it('keeps an old callback from erasing a newer local add invitation', () => {
      const f = remember(), opened = newDeviceOffer(f.data, id, f.device)!;
      const nextId = 'second-device';
      const device = { ...f.device, deviceName: nextId } as BlinkerDevice;
      const next = { ...f.source, device: { list: [], dict: { [nextId]: device } } } as unknown as DataService;
      rememberNewDevice(next, nextId);
      expect(opened.current()).toBe(false);
      expect(opened.dismiss()).toBe(false);
      expect(JSON.parse(localStorage.getItem(f.stored![0])!).device).toBe(nextId);
      expect(newDeviceOffer(next, nextId, device)?.current()).toBe(true);
    });

    it.each(['expiry', 'clock rollback'] as const)('does not renew the original window on reload or %s', reason => {
      const start = Date.now(), time = vi.spyOn(Date, 'now').mockReturnValue(start);
      const f = remember(), cold = reload(f.source);
      time.mockReturnValue(start + 29 * 60_000);
      expect(newDeviceOffer(cold.data, id, cold.device)?.current()).toBe(true);
      time.mockReturnValue(reason === 'expiry' ? start + 30 * 60_000 : start - 1);
      const next = reload(f.source);
      expect(newDeviceOffer(next.data, id, next.device)).toBeUndefined();
      expect(localStorage.getItem(f.stored![0])).toBeNull();
    });

    it.each(['logout', 'new login', 'revoked'] as const)('retires durable and live callbacks after %s', reason => {
      const f = remember(), cold = reload(f.source);
      const opened = newDeviceOffer(cold.data, id, cold.device)!;
      if (reason === 'revoked') cold.device.config.isShared = true;
      else {
        if (reason === 'logout') Object.assign(cold.source, { auth: null });
        cold.source.sessionEpoch++;
        cold.source.authDataChanged.next();
      }
      expect(opened.current()).toBe(false);
      expect(opened.dismiss()).toBe(false);
      expect(localStorage.getItem(f.stored![0])).toBeNull();
      const later = reload(f.source);
      expect(newDeviceOffer(later.data, id, later.device)).toBeUndefined();
    });

    it('leaves manual replay independent, then consumes the durable automatic offer only once', () => {
      const f = remember(), cold = reload(f.source);
      const opened = newDeviceOffer(cold.data, id, cold.device)!;
      expect(replayDeviceGuide(cold.data, id, cold.device)?.dismiss()).toBe(true);
      expect(localStorage.getItem(f.stored![0])).toBe(f.stored![1]);
      expect(opened.dismiss()).toBe(true);
      expect(localStorage.getItem(f.stored![0])).toBeNull();
      const later = reload(f.source);
      expect(newDeviceOffer(later.data, id, later.device)).toBeUndefined();
      expect(replayDeviceGuide(later.data, id, later.device)?.dismiss()).toBe(true);
    });

    it('rejects malformed or extended stored records without creating an invitation', () => {
      const f = remember();
      const value = JSON.parse(f.stored![1]);
      for (const encoded of ['{', JSON.stringify({ ...value, device: '' }),
        JSON.stringify({ ...value, until: value.until + 1 }), JSON.stringify({ ...value, extra: true })]) {
        localStorage.setItem(f.stored![0], encoded);
        const cold = reload(f.source);
        expect(newDeviceOffer(cold.data, id, cold.device)).toBeUndefined();
        expect(localStorage.getItem(f.stored![0])).toBeNull();
      }
    });

    it('keeps the current invitation usable when persistence is unavailable', () => {
      const f = fixtureData();
      vi.spyOn(localStorage, 'setItem').mockImplementation(() => { throw Error('storage unavailable'); });
      expect(() => rememberNewDevice(f.data, id)).not.toThrow();
      const opened = newDeviceOffer(f.data, id, f.device)!;
      expect(opened.current()).toBe(true);
      expect(opened.dismiss()).toBe(true);
      expect(newDeviceOffer(f.data, id, f.device)).toBeUndefined();
    });
  });

  it('uses automatic mappings while excluding hidden endpoints, stored values, stale schemas and revoked devices', () => {
    const { device } = fixtureData();
    device.config.hiddenEndpointKeys = ['hidden'];
    expect(guideExamples(device, snapshot)).toEqual([{ type: 'switch', label: '电源开关' }]);
    for (const unsafe of [{ accessInvalidated: true }, { fromCache: true }, { manifestAccepted: false }]) {
      expect(guideExamples(device, { ...snapshot, ...unsafe })).toEqual([]);
    }
  });

  it('retires pending on dismissal and restarts a reused guide without stale choices', () => {
    const panel = new FirstPanelGuideComponent();
    panel.device = fixtureData().device;
    panel.originalAvailable = true;
    const closed = vi.fn();
    panel.closed.subscribe(closed);
    panel.start();
    const initial = panel.tiles.slice();
    panel.togglePlacement();
    expect(panel.moved).toBe(true);
    panel.step = 3;
    panel.panel = 'legacy';
    panel.finish(false);
    expect(panel.pending).toBe(true);
    panel.start();
    expect(panel.open).toBe(false); // Do not reopen during the dismissal animation.
    panel.dismissed();
    expect(panel.pending).toBe(false);
    panel.start();
    expect(panel.open).toBe(true);
    expect(panel.step).toBe(1);
    expect(panel.moved).toBe(false);
    expect(panel.tiles).toEqual(initial);
    expect(panel.panel).toBe('modern');
    expect(panel.home).toBe(homeCardStyle());
    panel.skip();
    panel.dismissed();
    expect(closed).toHaveBeenLastCalledWith(undefined);
  });

  it('keeps the animated offline example local and skips without committing either setting', () => {
    const panel = new FirstPanelGuideComponent();
    panel.device = fixtureData().device;
    const closed = vi.fn();
    panel.closed.subscribe(closed);
    panel.start();
    expect(panel.matched).toBe(false);
    expect(panel.tiles[0].type).toBe('switch');
    panel.togglePlacement();
    expect(panel.tiles[0].type).toBe('slider');
    panel.step = 3;
    panel.home = 'classic';
    panel.finish(true);
    expect(panel.open).toBe(true);
    panel.skip();
    panel.dismissed();
    expect(closed).toHaveBeenCalledWith(undefined);
    expect(homeCardStyle()).toBe(initialStyle);
  });

  it('switches an open demo to live capabilities and keeps the chosen placement through state updates', async () => {
    await TestBed.configureTestingModule({ imports: [FirstPanelGuideComponent] })
      .overrideComponent(FirstPanelGuideComponent, { remove: { imports: [IonModal] }, add: { imports: [ModalBodyComponent] } })
      .compileComponents();
    const fixture = TestBed.createComponent(FirstPanelGuideComponent);
    const panel = fixture.componentInstance;
    const root: HTMLElement = fixture.nativeElement;
    fixture.componentRef.setInput('device', fixtureData().device);
    fixture.detectChanges();
    root.querySelector<HTMLButtonElement>('.invite .accent')!.click();
    fixture.detectChanges();
    expect(root.textContent).toContain('内置示例');
    const update = (next: DeviceUiSnapshot) => {
      fixture.componentRef.setInput('snapshot', next);
      fixture.detectChanges();
    };
    update({ ...snapshot, fromCache: true });
    expect(panel.matched).toBe(false);
    update(snapshot);
    expect(root.textContent).toContain('按设备能力演示');
    expect(root.textContent).toContain('电源开关');
    expect(root.textContent).not.toContain('never copy endpoint contents');
    expect(panel.tiles.length).toBe(2);
    const labels = () => Array.from(root.querySelectorAll('.tile-label'), tile => tile.textContent);
    const initial = labels();
    expect(initial).toHaveLength(2);
    root.querySelector<HTMLButtonElement>('.demo')!.click();
    fixture.detectChanges();
    const rearranged = panel.tiles;
    expect(labels()).toEqual(initial.slice().reverse());
    update({ ...snapshot, stateRevision: 2 });
    expect(panel.moved).toBe(true);
    expect(panel.tiles).toBe(rearranged);
    expect(labels()).toEqual(initial.slice().reverse());
    update({ ...snapshot, manifestRevision: 2, endpoints: snapshot.endpoints.slice(0, 1) });
    expect(panel.moved).toBe(false);
    expect(panel.tiles).toEqual([{ type: 'switch', label: '电源开关' }]);
    update({ ...snapshot, accessInvalidated: true });
    expect(root.textContent).toContain('内置示例');
    expect(root.textContent).not.toContain('电源开关');
  });

  it('illustrates actions, inputs, selectors and colors without rendering real controls or their data', async () => {
    await TestBed.configureTestingModule({ imports: [FirstPanelGuideComponent] })
      .overrideComponent(FirstPanelGuideComponent, { remove: { imports: [IonModal] }, add: { imports: [ModalBodyComponent] } })
      .compileComponents();
    const fixture = TestBed.createComponent(FirstPanelGuideComponent);
    const root: HTMLElement = fixture.nativeElement;
    fixture.componentRef.setInput('device', fixtureData().device);
    fixture.detectChanges();
    root.querySelector<HTMLButtonElement>('.invite .accent')!.click();
    fixture.detectChanges();
    const text = { ...snapshot.endpoints[1], writable: true, value: 'private reading' };
    fixture.componentRef.setInput('snapshot', { ...snapshot, endpoints: [
      { ...snapshot.endpoints[0], role: 'action', key: 'play' },
      { ...text, key: 'title' }, { ...text, id: 3, key: 'scene', choices: ['private choice'] },
    ] });
    fixture.detectChanges();
    expect(fixture.componentInstance.tiles.map(tile => tile.type)).toEqual(['button', 'input', 'select']);
    expect(root.querySelectorAll('.tile .action, .tile .entry, .tile .selector')).toHaveLength(3);
    expect(root.querySelector('.tile button, .tile input, .tile select')).toBeNull();
    expect(root.textContent).not.toContain('private');
    fixture.componentRef.setInput('snapshot', { ...snapshot, endpoints: [
      { ...snapshot.endpoints[0], key: 'rgb', valueType: 'integer', minimum: 0, maximum: 0xffffff },
    ] });
    fixture.detectChanges();
    expect(root.querySelector('.tile .color-wheel')).not.toBeNull();
    root.querySelector<HTMLButtonElement>('.demo')!.click();
    fixture.detectChanges();
    expect(root.querySelector('.tiles.one.moved')).not.toBeNull();
  });

  it('shows the new editor, separate legacy options, and commits only on explicit completion', async () => {
    await TestBed.configureTestingModule({ imports: [FirstPanelGuideComponent] })
      .overrideComponent(FirstPanelGuideComponent, { remove: { imports: [IonModal] }, add: { imports: [ModalBodyComponent] } })
      .compileComponents();
    const fixture = TestBed.createComponent(FirstPanelGuideComponent);
    const panel = fixture.componentInstance;
    panel.device = fixtureData().device;
    panel.originalAvailable = true;
    const closed = vi.fn();
    panel.closed.subscribe(closed);
    fixture.detectChanges();
    const root: HTMLElement = fixture.nativeElement;
    const click = (label: string) => {
      const button = Array.from(root.querySelectorAll('button')).find(el => el.textContent?.includes(label))!;
      button.click();
      fixture.detectChanges();
    };
    click('看演示');
    expect(root.textContent).toContain('内置示例');
    expect(root.textContent).toContain('不控制设备');
    click('下一步');
    click('点灯 2.0 旧版界面');
    click('下一步');
    click('新版主页');
    expect(root.textContent).toContain('旧版设备界面 ＋ 新版主页');
    click('去编辑');
    expect(closed).not.toHaveBeenCalled();
    panel.dismissed();
    expect(closed).toHaveBeenCalledWith(expect.objectContaining({ panel: 'legacy', edit: true }));
    expect(homeCardStyle()).toBe(initialStyle);
  });
});
