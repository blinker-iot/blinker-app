import '@angular/compiler';
import { SimpleChange, SimpleChanges } from '@angular/core';
import { BehaviorSubject, Subject } from 'rxjs';
import { describe, expect, it, vi } from 'vitest';

import {
  DeviceUiConnectivitySnapshot,
  DeviceUiEndpoint,
  DeviceUiEvent,
  DeviceUiSnapshot,
  DeviceUiTelemetryLease,
  DeviceUiTelemetrySnapshot,
} from '../../core/device-v2/device-ui.port';

import { BlinkerDevice } from '../../core/model/device.model';
import { generateDefaultPageLayout } from '../../core/device-v2/page-layout';
import { generateAutomaticPageLayout } from '../../core/device-v2/automatic-page-layout';
import { EndpointHistory } from '../../core/device-v2/endpoint-history';
import { DeviceUiConnectionScope } from '../../core/device-v2/connection-scope';
import { EndpointCommandGate } from '../../core/device-v2/endpoint-control';
import { DeviceV2Page } from './device-v2.page';
import { PageLayoutPanelComponent } from './panel/page-layout-panel';
import { TileWidgetComponent } from './widgets/tile/tile-widget';
import { ToggleWidgetComponent } from './widgets/toggle/toggle-widget';
import { SlideWidgetComponent } from './widgets/slide/slide-widget';
import { SessionLayoutPreviews } from './session-layout-previews';
import { installConsole, installedConsoleRevision } from '../../core/services/device-console.service';
import { clientTimings } from '../../core/device-v2/client-timings';
import { DeviceV2CommandOutcomeUnknownError, DeviceV2RouteError, Bbp2ErrorCode } from '../../core/protocol/device-v2';
import type { DeviceV2CommandFeedback } from '../../core/protocol/device-v2';
import { OriginalBoardComponent } from '../imported-layout/original-board';
import { ImportedLayoutComponent } from '../imported-layout/imported-layout';
import { OriginalTileComponent } from '../imported-layout/original-tile';

const logicalDeviceId = 'device_11111111-1111-4111-8111-111111111111';

function changed(input: string): SimpleChanges {
  return { [input]: new SimpleChange(undefined, undefined, false) };
}

function endpoint(overrides: Partial<DeviceUiEndpoint>): DeviceUiEndpoint {
  return {
    id: 1,
    key: 'power',
    role: 'property',
    valueType: 'boolean',
    readable: true,
    writable: true,
    notifies: true,
    ...overrides,
  };
}

function snapshot(power = false): DeviceUiSnapshot {
  return {
    manifestRevision: 2,
    manifestFingerprint: '00'.repeat(32),
    manifestAccepted: true,
    stateRevision: 7,
    stateFresh: true,
    endpoints: [
      endpoint({ value: power }),
      endpoint({
        id: 2,
        key: 'level',
        valueType: 'integer',
        value: 12,
        minimum: 0,
        maximum: 100,
        step: 1,
      }),
      endpoint({ id: 3, key: 'label', valueType: 'text', value: 'desk' }),
      endpoint({
        id: 4,
        key: 'restart',
        role: 'action',
        valueType: 'null',
        readable: false,
        value: null,
      }),
    ],
  };
}

function device(): BlinkerDevice {
  return {
    id: logicalDeviceId,
    deviceName: logicalDeviceId,
    deviceType: 'diy',
    config: {
      broker: 'blinker',
      customName: 'Test device',
      mode: 'mqtt',
    },
    data: {},
    storage: {},
    subject: { subscribe: vi.fn() } as any,
  };
}

function previewContext(drawing?: ReturnType<typeof generateDefaultPageLayout>) {
  const owner = device();
  Object.assign(owner.config, { mode: 'bbp2', isShared: false });
  owner.cloudEnabled = true;
  const host = { sessionVersion: 7, authenticated: true, sessionChanges: new Subject<void>() };
  const changes = new Subject<{ id: string; invalidated: boolean }>();
  const grant = { scope: {}, allowed: true };
  const previews = new SessionLayoutPreviews({
    changes$: changes, canDisplay: () => grant.allowed, scope: () => grant.scope,
    setOwnerDisplay: vi.fn(), ownerDisplay: () => drawing, forgetOwnerDisplay: vi.fn(),
  } as never, { sessionEpoch: 7, getDevice: () => owner } as never);
  return { owner, host, previews, changes, grant };
}

function harness(
  initial = snapshot(),
  pageLayouts?: any,
  openTelemetry?: () => Promise<DeviceUiTelemetryLease>,
  viewActive = true,
  consoles?: any,
  context?: ReturnType<typeof previewContext>,
  feedback?: { watchCommandFeedback: (id: string, carrier: DeviceUiConnectivitySnapshot['activeTransport']) => Subject<string>;
    commandFeedback: (id: string, key: string, carrier: DeviceUiConnectivitySnapshot['activeTransport']) => DeviceV2CommandFeedback | undefined },
) {
  const state = new BehaviorSubject(initial);
  const events = new Subject<DeviceUiEvent>();
  const appActive = new BehaviorSubject(true);

  const telemetry = new BehaviorSubject<DeviceUiTelemetrySnapshot>({
    active: true,
    source: 'cloud',
    streamId: 1,
    epoch: 1,
    effectiveIntervalMs: 1000,
    missedSamples: 0,
    values: {},
  });

  const connectionState = new BehaviorSubject<
    'idle' | 'scanning' | 'nearby' | 'connecting' | 'ready' | 'retrying' | 'stopped'
  >('ready');

  const connectivity = new BehaviorSubject<DeviceUiConnectivitySnapshot>({
    activeTransport: 'ble',
    directConnectAllowed: true,
    bleAccess: true,
    bleAdapterEnabled: true,
    bleState: 'ready',
    cloudSessionState: 'idle',
  });

  const telemetryLease = {
    get snapshot(): DeviceUiTelemetrySnapshot {
      return telemetry.value;
    },
    subscribe: vi.fn((listener: (value: DeviceUiTelemetrySnapshot) => void) => {
      const subscription = telemetry.subscribe(listener);

      return () => subscription.unsubscribe();
    }),
    setVisible: vi.fn(async (visible: boolean) => {
      telemetry.next({ ...telemetry.value, active: visible, sampleSequence: undefined,
        sampleMonotonicMs: undefined, receivedAtMs: undefined, receivedMonotonicMs: undefined,
        missedSamples: 0, values: {} });
    }),
    close: vi.fn().mockResolvedValue(undefined),
  };

  const port = {
    ...feedback,
    isBleDirect: vi.fn(() => true),
    appActive: appActive.asObservable(),
    connectionState,
    watchConnection: vi.fn(() => connectionState.asObservable()),
    watchConnectivity: vi.fn(() => connectivity.asObservable()),
    watchState: vi.fn(() => state.asObservable()),
    watchEvents: vi.fn(() => events.asObservable()),
    connect: vi.fn().mockResolvedValue(undefined),
    openConnection: vi.fn((id: string, signal: AbortSignal) => {
      // Keep the existing controllable read mock while exercising the real
      // lifetime object, including cancellation AFTER the read has finished.
      const task = port.connect(id, signal);
      return new DeviceUiConnectionScope(() => task, signal);
    }),
    disconnect: vi.fn().mockResolvedValue(undefined),
    sendCommand: vi.fn().mockResolvedValue(undefined),
    openTelemetry: vi.fn(openTelemetry ?? (async () => telemetryLease)),
  };
  const localPageLayouts = pageLayouts ?? {
    get: vi.fn().mockResolvedValue({
      logicalDeviceId,
      revision: 1,
      manifestFingerprint: initial.manifestFingerprint,
      layout: { ...generateDefaultPageLayout(initial), revision: 1 },
      createdAt: 0,
      updatedAt: 0,
    }),
    saveCandidate: vi.fn(async (_id, candidate, _endpoints, expectedRevision) => ({
      logicalDeviceId,
      revision: expectedRevision + 1,
      manifestFingerprint: candidate.manifestFingerprint,
      layout: { ...candidate, revision: expectedRevision + 1 },
      createdAt: 0,
      updatedAt: 0,
    })),
  };

  const page = new DeviceV2Page(port as any, localPageLayouts, consoles ?? {} as never, (context?.host ?? { sessionVersion: 0 }) as never, undefined, context?.previews);

  page.device = context?.owner ?? device();
  if (consoles) { page.device.config.mode = 'bbp2'; page.device.cloudEnabled = true; }
  page.viewActive = viewActive;

  page.ngOnInit();

  return { page, port, state, events, appActive, connectivity, telemetry, telemetryLease };
}

describe('DeviceV2Page UI port lifecycle', () => {
  function bindPanel(page: DeviceV2Page): PageLayoutPanelComponent {
    const panel = new PageLayoutPanelComponent();
    panel.interactive = true;
    panel.action.subscribe(action => page.onPanelAction(action));
    return panel;
  }

  function cloudSwitch(initial?: DeviceV2CommandFeedback, source: DeviceUiConnectivitySnapshot['activeTransport'] = 'cloud') {
    const context = previewContext();
    const snap = snapshot();
    const field = snap.endpoints[0];
    Object.assign(field, { manifestKind: 0, manifestType: 0 });
    const changes = new Subject<string>();
    let latest = initial;
    const app = harness(snap, undefined, undefined, true, { get: vi.fn().mockResolvedValue(undefined) }, context, {
      watchCommandFeedback: (_, carrier) => carrier === source ? changes : new Subject<string>(),
      commandFeedback: (id, key, carrier) => carrier === source && id === logicalDeviceId && key === field.key ? latest : undefined,
    });
    app.connectivity.next({ ...app.connectivity.value, activeTransport: source, cloudSessionState: 'ready' });
    return { ...app, changes, field, context,
      publish(next?: DeviceV2CommandFeedback) { latest = next; changes.next(logicalDeviceId); },
      card: () => app.page.panelCards.find(c => c.field.key === 'power')! };
  }

  it.each(['tile', 'toggle', 'slide'] as const)(
    'shows the accepted %s target and inverts it without replacing the reported field or history', async variant => {
      const { page, field, card, port, publish, state } = cloudSwitch();
      const control = variant === 'tile' ? new TileWidgetComponent()
        : variant === 'toggle' ? new ToggleWidgetComponent() : new SlideWidgetComponent();
      try {
        await vi.waitFor(() => expect(page.canControl).toBe(true));
        const panel = bindPanel(page);
        const widget = page.layout!.widgets.find(w => w.endpointKey === field.key)!;
        Object.assign(widget, { type: 'switch', variant, options: { onText: '灯亮', caption: '灯' } });
        const before = card();
        const history = [...before.history!];
        expect(before.value).toBe(false);
        port.sendCommand.mockImplementationOnce(async () => publish({ phase: 'accepted', target: true }));
        control.act.subscribe(action => panel.emit(control.card, action));
        control.card = before;
        control.ngOnChanges();
        control.toggle();
        expect(page.pending.has(field.key)).toBe(true);
        await vi.waitFor(() => expect(page.pending.has(field.key)).toBe(false));
        const accepted = card();
        expect(accepted.field).toBe(field);
        expect(accepted.value).toBe(true);
        control.card = accepted;
        control.ngOnChanges();
        expect(control.on).toBe(true);
        expect(control instanceof ToggleWidgetComponent ? control.caption : control.state).toContain('已接受');
        expect(control.offText).not.toContain('已接受');
        expect(widget.options).toEqual({ onText: '灯亮', caption: '灯' });
        expect(accepted.history).toEqual(history);
        expect(state.value.endpoints[0]).toBe(field);
        expect(page.value(field)).toBe(false);
        expect(page.display(field)).toBe(before.display);
        panel.emit(before, { kind: 'toggle', value: true });
        expect(port.sendCommand).toHaveBeenCalledTimes(1);
        control.toggle();
        expect(port.sendCommand).toHaveBeenCalledTimes(2);
        expect(port.sendCommand).toHaveBeenLastCalledWith(logicalDeviceId, field.key, false);
      } finally { control.ngOnDestroy(); page.ngOnDestroy(); }
    });

  it.each(['tile', 'slide'] as const)(
    'keeps an explicit unconfirmed target when the %s state label is hidden', async variant => {
      const { page, field, card, publish } = cloudSwitch({ phase: 'accepted', target: true });
      try {
        await vi.waitFor(() => expect(page.canControl).toBe(true));
        const widget = page.layout!.widgets.find(w => w.endpointKey === field.key)!;
        const options = variant === 'tile' ? { showState: false } : { showTitle: false };
        Object.assign(widget, { type: 'switch', variant, options });
        const accepted = card();
        expect(accepted.switchNotice).toContain('已接受，目标开（执行未确认） · 设备上报关');
        expect(accepted.widget.options).toMatchObject(options);
        expect(accepted.error).toBe('');
        expect(accepted.field).toBe(field);
        expect(accepted.value).toBe(true);
        expect(page.value(field)).toBe(false);
        Object.assign(widget, { options: {} });
        expect(card().switchNotice).toBeUndefined();
        Object.assign(widget, { options });
        publish();
        expect(card().switchNotice).toBeUndefined();
        expect(card().value).toBe(false);
      } finally { page.ngOnDestroy(); }
    });

  it.each([
    { name: 'rejected', failure: new DeviceV2RouteError(Bbp2ErrorCode.CommandRejected), reason: '设备拒绝' },
    { name: 'unknown', failure: new DeviceV2CommandOutcomeUnknownError('reply-timeout', 2), reason: '勿重复操作' },
  ])('distinguishes an earlier ACK and late result from the $name reverse command', async ({ failure, reason }) => {
    const { page, field, card, port, publish } = cloudSwitch();
    try {
      await vi.waitFor(() => expect(page.canControl).toBe(true));
      const panel = bindPanel(page);
      port.sendCommand.mockImplementationOnce(async () => publish({ phase: 'accepted', target: true }));
      panel.emit(card(), { kind: 'toggle', value: true });
      await vi.waitFor(() => expect(page.pending.size).toBe(0));
      expect(card().display).toBe('已接受，目标开');
      port.sendCommand.mockRejectedValueOnce(failure);
      panel.emit(card(), { kind: 'toggle', value: false });
      await vi.waitFor(() => expect(page.pending.size).toBe(0));
      expect(port.sendCommand).toHaveBeenCalledTimes(2);
      expect(port.sendCommand).toHaveBeenLastCalledWith(logicalDeviceId, field.key, false);
      expect(card().display).toBe('此前：已接受，目标开');
      const error = card().error;
      expect(error).toMatch(/^本次：/);
      expect(error).toContain(reason);
      publish({ phase: 'succeeded', target: true });
      expect(card().display).toBe('此前：指令成功，结果开');
      expect(card().error).toBe(error);
      expect(card().field).toBe(field);
      expect(page.value(field)).toBe(false);
      publish();
      expect(card().display).not.toContain('此前');
      expect(card().error).toBe(page.fieldError(field));
    } finally { page.ngOnDestroy(); }
  });

  it('qualifies original switch names only for different visible keys, including a sibling without feedback', () => {
    const a = endpoint({ key: 'a', value: false });
    const b = endpoint({ id: 2, key: 'b', value: false });
    const cell = (key: string) => ({ widget: { type: 'btn', mode: 1, key, t0: '灯' } });
    const targets = new Map([[a, { value: true, label: '此前：已接受，目标开' }]]);
    const view = Object.assign(Object.create(ImportedLayoutComponent.prototype), {
      devicePage: true, controlEnabled: true, endpoints: [a, b], hiddenKeys: [], pending: new Set(),
      errors: new Map([['a', '设备拒绝']]), switchTargets: targets, cells: [cell('a'), cell('a'), cell('b')],
    }) as ImportedLayoutComponent;
    expect(view.switchNotices()).toEqual(['灯（a） · 此前：已接受，目标开']);
    expect(view.controlErrors()).toEqual(['a · 本次：设备拒绝']);
    targets.set(b, { value: false, label: '已接受，目标关' });
    expect(view.switchNotices()).toEqual(['灯（a） · 此前：已接受，目标开', '灯（b） · 已接受，目标关']);
    view.hiddenKeys = ['b'];
    expect(view.switchNotices()).toEqual(['灯 · 此前：已接受，目标开']);
  });

  it('does not turn a legacy command completion into an ACK target or overwrite an early failure', async () => {
    const { page, port, publish, card } = cloudSwitch();
    try {
      await vi.waitFor(() => expect(page.canControl).toBe(true));
      const panel = bindPanel(page);
      panel.emit(card(), { kind: 'toggle', value: true });
      await vi.waitFor(() => expect(page.pending.size).toBe(0));
      expect(card().value).toBe(false);
      expect(card().display).not.toContain('已接受');
      port.sendCommand.mockImplementationOnce(async () => {
        publish({ phase: 'accepted', target: true });
        publish({ phase: 'failed', target: true, actual: false });
      });
      panel.emit(card(), { kind: 'toggle', value: true });
      await vi.waitFor(() => expect(page.pending.size).toBe(0));
      expect(card().value).toBe(false);
      expect(card().error).toContain('失败');
      expect(port.sendCommand).toHaveBeenCalledTimes(2);
    } finally { page.ngOnDestroy(); }
  });

  it.each(['cloud', 'ble', 'lan'] as const)('reads %s feedback on entry and renders optional outcomes without interpreting missing actual as off', async source => {
    const { page, field, card, publish, port, changes, connectivity } = cloudSwitch({ phase: 'accepted', target: true }, source);
    try {
      await vi.waitFor(() => expect(page.canControl).toBe(true));
      expect(changes.observed).toBe(true);
      const panel = bindPanel(page);
      const accepted = card();
      expect(accepted.value).toBe(true);
      publish({ phase: 'succeeded', target: true });
      expect(card().value).toBe(true);
      expect(card().display).toContain('成功');
      publish({ phase: 'failed', target: true, actual: false });
      expect(card().value).toBe(false);
      expect(card().error).toContain('失败');
      expect(card().controlAvailable).toBe(true);
      panel.emit(accepted, { kind: 'toggle', value: false });
      const corrected = card();
      publish({ phase: 'failed', target: true });
      expect(card()).toMatchObject({ disabled: true, controlAvailable: false });
      expect(card().value).toBeUndefined();
      expect(card().error).toContain('未知');
      panel.emit(corrected, { kind: 'toggle', value: true });
      expect(port.sendCommand).not.toHaveBeenCalled();
      expect(field.value).toBe(false);
      publish();
      expect(card().value).toBe(false);
      expect(card().error).toBe('');
      connectivity.next({ ...connectivity.value, activeTransport: source === 'cloud' ? 'ble' : 'cloud' });
      expect(changes.observed).toBe(false);
      publish({ phase: 'accepted', target: true });
      expect(card().value).toBe(false);
    } finally { page.ngOnDestroy(); }
  });

  it('keeps reported values on hold, readouts, ineligible grants, other carriers and expired sessions', async () => {
    const { page, card, changes, connectivity, context } = cloudSwitch({ phase: 'accepted', target: true });
    try {
      await vi.waitFor(() => expect(page.canControl).toBe(true));
      const widget = page.layout!.widgets.find(w => w.endpointKey === 'power')!;
      expect(card().value).toBe(true);
      Object.assign(widget, { type: 'switch', variant: 'hold' });
      expect(card().value).toBe(false);
      Object.assign(widget, { type: 'value', variant: 'status' });
      expect(card().value).toBe(false);
      Object.assign(widget, { type: 'switch', variant: 'toggle' });
      page.device.config.isShared = true;
      expect(card().value).toBe(false);
      page.device.config.isShared = false;
      connectivity.next({ ...connectivity.value, activeTransport: 'ble' });
      expect(changes.observed).toBe(false);
      expect(card().value).toBe(false);
      connectivity.next({ ...connectivity.value, activeTransport: 'cloud' });
      expect(changes.observed).toBe(true);
      context.host.sessionVersion++;
      context.host.sessionChanges.next();
      expect(changes.observed).toBe(false);
      expect(card().value).toBe(false);
    } finally { page.ngOnDestroy(); }
  });

  it('releases the feedback observer when leaving and re-reads the current snapshot when returning', async () => {
    const { page, card, changes, publish } = cloudSwitch();
    try {
      await vi.waitFor(() => expect(page.canControl).toBe(true));
      expect(changes.observed).toBe(true);
      const render = vi.spyOn((page as any).changeDetector, 'markForCheck');
      await Promise.resolve();
      render.mockClear();
      publish({ phase: 'accepted', target: true });
      await Promise.resolve();
      expect(render).toHaveBeenCalled();
      page.viewActive = false;
      expect(changes.observed).toBe(false);
      publish({ phase: 'failed', target: true });
      page.viewActive = true;
      await vi.waitFor(() => expect(page.canControl).toBe(true));
      expect(changes.observed).toBe(true);
      expect(card().value).toBeUndefined();
    } finally { page.ngOnDestroy(); }
    expect(changes.observed).toBe(false);
  });

  it.each(['cloud', 'ble', 'lan'] as const)('projects %s feedback only on the original mode-1 button, keeping its endpoint identity and rejecting a stale press', async source => {
    const { page, field, publish, port } = cloudSwitch({ phase: 'accepted', target: true }, source);
    const board = new OriginalBoardComponent();
    const tile = new OriginalTileComponent();
    const widget = { type: 'btn', mode: 1, key: field.key, x: 0, y: 0, cols: 2, rows: 2, lstyle: 0 };
    try {
      await vi.waitFor(() => expect(page.canControl).toBe(true));
      (page as any).legacyThemes = { saveNative: vi.fn(() => true) };
      expect(page.selectOriginalTheme()).toBe(true);
      board.endpoints = page.originalEndpoints;
      board.switchTargets = page.originalSwitchTargets;
      const target = board.field(widget);
      expect(target).toBe(field);
      expect(board.reading({ ...widget, type: 'tex' }, target)).toBe(false);
      expect(board.reading(widget, { ...field })).toBe(false);
      board.editing = true;
      expect(board.reading(widget, target)).toBe(false);
      board.editing = false;
      Object.assign(tile, { widget, endpoint: target, interactive: true, value: board.reading(widget, target) });
      tile.ngDoCheck();
      expect(tile.on).toBe(true);
      const scope = page.controlScope;
      page.onOriginalCommand({ field: { ...field }, widget, value: false, scope });
      page.onOriginalCommand({ field, widget, value: true, scope });
      expect(port.sendCommand).not.toHaveBeenCalled();
      tile.tileCommand.subscribe(value => page.onOriginalCommand({ field, widget, value, scope }));
      tile.press(new MouseEvent('click'));
      expect(port.sendCommand).toHaveBeenCalledWith(logicalDeviceId, field.key, false);
      await vi.waitFor(() => expect(page.pending.has(field.key)).toBe(false));
      publish({ phase: 'failed', target: false });
      board.switchTargets = page.originalSwitchTargets;
      tile.value = board.reading(widget, target);
      tile.ngDoCheck();
      expect(tile.unknownSwitch).toBe(true);
      page.onOriginalCommand({ field, widget, value: true, scope });
      expect(port.sendCommand).toHaveBeenCalledTimes(1);
    } finally { tile.ngOnDestroy(); board.ngOnDestroy(); page.ngOnDestroy(); }
  });

  it('rejects the old switch value before repaint and ignores a second tap before pending paints', async () => {
    const { page, state, port } = harness();
    try {
      await vi.waitFor(() => expect(page.canControl).toBe(true));
      const panel = bindPanel(page);
      const old = page.panelCards.find(c => c.field.key === 'power')!;
      expect(old.value).toBe(false);
      state.next({ ...snapshot(true), stateRevision: 8 });
      panel.emit(old, { kind: 'toggle', value: true });
      expect(port.sendCommand).not.toHaveBeenCalled();
      const fresh = page.panelCards.find(c => c.field.key === 'power')!;
      panel.emit(fresh, { kind: 'toggle', value: false });
      panel.emit(fresh, { kind: 'toggle', value: false });
      await vi.waitFor(() => expect(page.pending.size).toBe(0));
      expect(port.sendCommand).toHaveBeenCalledExactlyOnceWith(logicalDeviceId, 'power', false);
    } finally { page.ngOnDestroy(); }
  });

  it.each(['carrier', 'reconnect', 'freshness'] as const)(
    'never carries a rendered control across a %s round trip before repaint', async boundary => {
      const { page, state, port, connectivity } = harness();
      try {
        await vi.waitFor(() => expect(page.canControl).toBe(true));
        const panel = bindPanel(page);
        const previous = page.panelCards;
        if (boundary === 'carrier') {
          connectivity.next({ ...connectivity.value, activeTransport: 'cloud' });
          connectivity.next({ ...connectivity.value, activeTransport: 'ble' });
        } else if (boundary === 'reconnect') {
          port.connectionState.next('retrying'); port.connectionState.next('ready');
        } else {
          state.next({ ...state.value, stateFresh: false }); state.next({ ...state.value, stateFresh: true });
        }
        expect(page.canControl).toBe(true);
        panel.emit(previous.find(c => c.field.key === 'level')!, { kind: 'range', value: 40 });
        panel.emit(previous.find(c => c.field.key === 'restart')!, { kind: 'invoke' });
        panel.emit(previous.find(c => c.field.key === 'power')!, { kind: 'toggle', value: true });
        expect(port.sendCommand).not.toHaveBeenCalled();
        panel.emit(page.panelCards.find(c => c.field.key === 'level')!, { kind: 'range', value: 45 });
        expect(port.sendCommand).toHaveBeenCalledExactlyOnceWith(logicalDeviceId, 'level', 45);
      } finally { page.ngOnDestroy(); }
    });

  it('drops a queued slider release after a freshness round trip even if the first command is confirmed', async () => {
    const { page, state, port } = harness();
    try {
      await vi.waitFor(() => expect(page.canControl).toBe(true));
      const panel = bindPanel(page);
      const card = page.panelCards.find(c => c.field.key === 'level')!;
      let finish!: () => void;
      port.sendCommand.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
      const first = page.send(card.field, 25);
      panel.emit(card, { kind: 'range', value: 40 });
      state.next({ ...state.value, stateFresh: false });
      state.next({ ...state.value, stateFresh: true });
      expect(page.canControl).toBe(true);
      finish(); await first;
      expect(page.pending.size).toBe(0);
      expect(port.sendCommand).toHaveBeenCalledExactlyOnceWith(logicalDeviceId, 'level', 25);
    } finally { page.ngOnDestroy(); }
  });

  it('attaches an unknown action outcome only to the button that was pressed', async () => {
    const { page, state, port } = harness();
    try {
      await vi.waitFor(() => expect(page.canControl).toBe(true));
      const panel = bindPanel(page);
      page.layout = { ...generateDefaultPageLayout(state.value), widgets: [
        { widgetId: 'first', type: 'button', endpointKey: 'restart', grid: { x: 0, y: 0, width: 4, height: 2 } },
        { widgetId: 'second', type: 'button', endpointKey: 'restart', grid: { x: 4, y: 0, width: 4, height: 2 } },
      ] };
      port.sendCommand.mockRejectedValueOnce({ code: 'DEVICE_V2_COMMAND_OUTCOME_UNKNOWN' });
      panel.emit(page.panelCards[1], { kind: 'invoke' });
      await vi.waitFor(() => expect(page.pending.size).toBe(0));
      expect(port.sendCommand).toHaveBeenCalledExactlyOnceWith(logicalDeviceId, 'restart', null);
      expect(page.panelCards[0].error).toBe('');
      expect(page.panelCards[1].error).toContain('勿重复操作');
    } finally { page.ngOnDestroy(); }
  });

  it('rechecks the current endpoint on dispatch and when a confirmed command drains its queue', async () => {
    const { page, state, port } = harness();
    try {
      await vi.waitFor(() => expect(page.canControl).toBe(true));
      const panel = bindPanel(page);
      const old = page.panelCards.find(c => c.field.key === 'level')!;
      let finish!: () => void;
      port.sendCommand.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
      const first = page.send(old.field, 25);
      panel.emit(old, { kind: 'range', value: 40 });
      const next = snapshot();
      next.endpoints[1].writable = false;
      state.next(next);
      expect(old.field.writable).toBe(true);
      expect(page.canControl).toBe(true);
      finish(); await first;
      expect(page.pending.size).toBe(0);
      panel.emit(old, { kind: 'range', value: 50 });
      expect(port.sendCommand).toHaveBeenCalledExactlyOnceWith(logicalDeviceId, 'level', 25);
    } finally { page.ngOnDestroy(); }
  });

  it('projects only unique readable numeric series on the active device and current account', () => {
    const context = previewContext();
    const snap = snapshot();
    const field = snap.endpoints[1];
    Object.assign(field, { unit: '%', manifestKind: 0, manifestType: 2 });
    const { page, appActive, port } = harness(snap, undefined, undefined, true, undefined, context);
    try {
      const original = page.originalChart('level');
      expect(original?.archive).toMatchObject({ id: logicalDeviceId, fingerprint: snap.manifestFingerprint, type: 2 });
      expect(original?.unit).toBe('%');
      expect(original?.points.at(-1)?.value).toBe(12);
      for (const key of ['power', 'Level', 'label', 'restart']) expect(page.originalChart(key)).toBeUndefined();
      page.device.config.hiddenEndpointKeys = ['level'];
      expect(page.originalChart('level')).toBeUndefined();
      page.device.config.hiddenEndpointKeys = [];
      field.readable = false;
      expect(page.originalChart('level')).toBeUndefined();
      field.readable = true;
      snap.endpoints.push({ ...field });
      expect(page.originalChart('level')).toBeUndefined();
      snap.endpoints.pop();
      appActive.next(false);
      expect(page.originalChart('level')).toBeUndefined();
      appActive.next(true);
      expect(page.originalChart('level')?.archive?.id).toBe(logicalDeviceId);
      context.host.sessionVersion++;
      expect(page.originalChart('level')).toBeUndefined();
      expect(port.sendCommand).not.toHaveBeenCalled();
    } finally { page.ngOnDestroy(); }
  });

  it('forwards the original editor exit decision without overriding cancellation', async () => {
    const { page } = harness();
    const canDeactivate = vi.fn().mockResolvedValue(false);
    (page as any).originalEditor = { canDeactivate };
    try {
      expect(await page.canDeactivate()).toBe(false);
      canDeactivate.mockResolvedValue(true);
      expect(await page.canDeactivate()).toBe(true);
      expect(canDeactivate).toHaveBeenCalledTimes(2);
    } finally { page.ngOnDestroy(); }
  });
  it('never edits or falls back to native original storage for a disabled linked source', () => {
    const { page } = harness(snapshot(), undefined, undefined, true, undefined, previewContext());
    const record = { logicalDeviceId, sourceId: 'a'.repeat(24), sourceCollection: 'devices' as const,
      snapshot: { displayName: 'lamp', disabled: true, layout: { format: 'none' } } };
    const save = vi.fn(() => true), saveNative = vi.fn(() => true);
    (page as any).legacyThemes = { save, saveNative };
    page.legacyRecord = record; page.hasOriginal = true; page.useModern = false;
    const edit = vi.fn(); (page as any).originalEditor = { edit };
    try {
      expect(page.showOriginal).toBe(false);
      expect(page.originalThemeAvailable).toBe(false);
      expect(page.canOpenBlankOriginal).toBe(false);
      expect(page.originalContext).toBe(record);
      expect(page.originalGenerationScope).toBe('');
      // The active native card may still edit its modern layout if ready;
      // only the disabled source's original editor must remain inaccessible.
      page.beginPanelEdit();
      expect(page.selectOriginalTheme()).toBe(false);
      expect(edit).not.toHaveBeenCalled();
      expect(save).not.toHaveBeenCalled(); expect(saveNative).not.toHaveBeenCalled();
    } finally { page.ngOnDestroy(); }
  });
  it('opens a native V2 blank original without inventing a migration record and keeps modern layout intact', () => {
    const { page } = harness(snapshot(), undefined, undefined, true, undefined, previewContext());
    const saveNative = vi.fn(() => true);
    (page as any).legacyThemes = { saveNative };
    try {
      const modern = page.layout;
      expect(page.legacyRecord).toBeUndefined();
      expect(page.originalThemeAvailable).toBe(true);
      expect(page.selectOriginalTheme()).toBe(true);
      expect(page.showOriginal).toBe(true);
      expect(page.originalContext).toMatchObject({ kind: 'native-device', logicalDeviceId });
      expect(page.originalContext).not.toHaveProperty('sourceId');
      expect(page.originalContext).not.toHaveProperty('sourceCollection');
      expect(saveNative).toHaveBeenLastCalledWith(logicalDeviceId, 'legacy');
      expect(page.selectModernTheme()).toBe(true);
      expect(page.showOriginal).toBe(false);
      expect(saveNative).toHaveBeenLastCalledWith(logicalDeviceId, 'modern');
      expect(page.layout).toBe(modern); expect(page.legacyRecord).toBeUndefined();
      page.device.config.isShared = true;
      expect(page.originalThemeAvailable).toBe(false);
      expect(page.selectOriginalTheme()).toBe(false);
    } finally { page.ngOnDestroy(); }
  });
  it('links explicit owner selections without overwriting single-device settings or writing on re-entry', () => {
    const context = previewContext();
    const { page, port } = harness(snapshot(), undefined, undefined, true, undefined, context);
    const saveNative = vi.fn(() => true);
    const enabled = vi.fn(() => true), selectDevice = vi.fn(() => true);
    (page as any).legacyThemes = { readNative: () => 'modern', saveNative };
    (page as any).themeLink = { enabled, selectDevice };
    try {
      page.viewActive = false;
      page.viewActive = true;
      expect(selectDevice).not.toHaveBeenCalled();
      expect(page.canLinkHomeTheme).toBe(true);
      expect(page.selectOriginalTheme()).toBe(true);
      expect(selectDevice).toHaveBeenCalledExactlyOnceWith('legacy');
      expect(page.showOriginal).toBe(true);
      page.layout = { ...generateDefaultPageLayout(snapshot()), style: 'electronic' };
      expect(page.selectModernTheme()).toBe(true);
      expect(selectDevice).toHaveBeenLastCalledWith('electronic');
      expect(page.selectModernTheme(false)).toBe(true);
      expect(selectDevice).toHaveBeenCalledTimes(2);
      expect(saveNative).not.toHaveBeenCalled();
      enabled.mockReturnValue(false);
      expect(page.selectOriginalTheme()).toBe(true);
      expect(saveNative).toHaveBeenCalledExactlyOnceWith(logicalDeviceId, 'legacy');
      expect(selectDevice).toHaveBeenCalledTimes(2);
      expect(port.sendCommand).not.toHaveBeenCalled();
    } finally { page.ngOnDestroy(); context.previews.ngOnDestroy(); }
  });

  it('does not let a preview, retired session or non-owner change linked themes', () => {
    const context = previewContext();
    const { page } = harness(snapshot(), undefined, undefined, true, undefined, context);
    const selectDevice = vi.fn(() => true), save = vi.fn(() => true);
    (page as any).themeLink = { enabled: () => true, selectDevice };
    (page as any).legacyThemes = { save };
    (page as any).linkedSession = context.host.sessionVersion;
    const record = { logicalDeviceId, sourceId: 'a'.repeat(24), sourceCollection: 'devices' as const,
      snapshot: { displayName: 'lamp', layout: { format: 'none' } } };
    try {
      page.legacyRecord = record;
      page.hasOriginal = true;
      expect(page.selectOriginalTheme()).toBe(true);
      expect(selectDevice).toHaveBeenCalledExactlyOnceWith('legacy');
      expect(save).not.toHaveBeenCalled();
      selectDevice.mockClear();
      page.legacyRecord = { ...record, previewOnly: true, snapshot: { ...record.snapshot, disabled: true } };
      expect(page.canLinkHomeTheme).toBe(false);
      expect(page.selectModernTheme()).toBe(true);
      expect(save).toHaveBeenCalledOnce();
      page.legacyRecord = record;
      for (const flag of ['isShared', 'isPreview', 'disabled'] as const) {
        page.device.config[flag] = true;
        expect(page.canLinkHomeTheme).toBe(false);
        expect(page.selectOriginalTheme()).toBe(false);
        page.device.config[flag] = false;
      }
      context.host.sessionVersion++;
      expect(page.canLinkHomeTheme).toBe(false);
      expect(page.selectOriginalTheme()).toBe(false);
      expect(save).toHaveBeenCalledOnce();
      expect(selectDevice).not.toHaveBeenCalled();
    } finally { page.ngOnDestroy(); context.previews.ngOnDestroy(); }
  });

  it('switches the same registered source between independent original and modern layouts without discarding either', () => {
    const { page } = harness(snapshot(), undefined, undefined, true, undefined, previewContext());
    const record = { logicalDeviceId, sourceId: 'a'.repeat(24), sourceCollection: 'devices' as const,
      snapshot: { displayName: 'lamp', layout: { format: 'none' } } };
    const save = vi.fn(() => true);
    (page as any).legacyThemes = { save };
    page.legacyRecord = record;
    try {
      const layout = page.layout;
      expect(page.selectOriginalTheme()).toBe(true);
      expect(page.showOriginal).toBe(true);
      expect(save).toHaveBeenLastCalledWith(record, 'legacy');
      expect(page.selectModernTheme()).toBe(true);
      expect(page.showOriginal).toBe(false);
      expect(save).toHaveBeenLastCalledWith(record, 'modern');
      expect(page.layout).toBe(layout); expect(page.legacyRecord).toBe(record);
      page.editingOriginal = true;
      expect(page.selectOriginalTheme()).toBe(false);
      expect(save).toHaveBeenCalledTimes(2);
      page.editingOriginal = false; page.device.config.isShared = true;
      expect(page.originalThemeAvailable).toBe(false);
      expect(page.selectOriginalTheme()).toBe(false);
      expect(save).toHaveBeenCalledTimes(2);
    } finally { page.ngOnDestroy(); }
  });
  it.each([true, false])('displays a saved empty-source canvas without an edit grant (cached=%s)', cached => {
    const context = previewContext();
    const { page } = harness(snapshot(), undefined, undefined, true, undefined, context);
    try {
      page.device.config.canEditConsole = false;
      page.legacyRecord = { logicalDeviceId, sourceId: 'a'.repeat(24), sourceCollection: 'devices',
        previewOnly: cached ? true : undefined, snapshot: { disabled: cached, displayName: 'lamp', layout: { format: 'none' } } };
      page.hasOriginal = false;
      (page as any).linkedSession = context.host.sessionVersion;
      (page as any).legacyThemes = { read: () => 'legacy', hasLinkedCanvas: () => true };
      (page as any).restoreOriginalTheme();
      expect(page.showOriginal).toBe(true);
      expect(page.canOpenBlankOriginal).toBe(false);
      expect(page.savedCanvasReadOnly).toBe(true);
      expect(page.originalGenerationScope).toBe('');
      page.device.config.isShared = true;
      expect(page.showOriginal).toBe(false);
      page.device.config.isShared = false;
      context.host.sessionVersion++;
      expect(page.showOriginal).toBe(false);
    } finally { page.ngOnDestroy(); }
  });

  it('lets owners reopen an empty-source board while requiring an accepted manifest to generate it', () => {
    const context = previewContext();
    const { page, state, appActive } = harness(snapshot(), undefined, undefined, true, undefined, context);
    const record = { logicalDeviceId, sourceId: 'a'.repeat(24), sourceCollection: 'devices' as const,
      snapshot: { displayName: 'lamp', layout: { format: 'none' } } };
    try {
      page.legacyRecord = record;
      // Model the linked-layout subscription's complete projection, rather than
      // borrowing the native card's current render mode after injecting a record.
      page.hasOriginal = false;
      page.creatingOriginal = false;
      page.useModern = true;
      const save = vi.fn(() => true);
      (page as any).legacyThemes = { save };
      expect(page.showOriginal).toBe(false);
      expect(page.canOpenBlankOriginal).toBe(true);
      expect(page.selectOriginalTheme()).toBe(true);
      expect(save).toHaveBeenLastCalledWith(record, 'legacy');
      expect(page.showOriginal).toBe(true);
      const scope = page.originalGenerationScope;
      expect(scope).toContain(logicalDeviceId);
      appActive.next(false);
      expect(page.originalGenerationActive).toBe(false);
      appActive.next(true);
      page.legacyRecord = { ...record, logicalDeviceId: 'other' };
      expect(page.showOriginal).toBe(false);
      expect(page.originalGenerationScope).toBe('');
      page.legacyRecord = { ...record, previewOnly: true };
      expect(page.canOpenBlankOriginal).toBe(false);
      page.legacyRecord = { ...record, snapshot: { displayName: 'lamp', issues: [{ path: 'config.layout', code: 'bad' }] } };
      expect(page.canOpenBlankOriginal).toBe(false);
      page.legacyRecord = record;
      page.device.config.isPreview = true;
      expect(page.originalGenerationScope).toBe('');
      page.device.config.isPreview = false;
      page.device.config.disabled = true;
      expect(page.originalGenerationScope).toBe('');
      page.device.config.disabled = false;
      page.device.config.canEditConsole = false;
      expect(page.canOpenBlankOriginal).toBe(false);
      page.device.config.canEditConsole = true;
      page.device.config.isShared = true;
      expect(page.canOpenBlankOriginal).toBe(false);
      page.device.config.isShared = false;
      state.next({ ...snapshot(), manifestAccepted: false });
      expect(page.originalGenerationScope).toBe('');
      expect(page.canOpenBlankOriginal).toBe(true);
      expect(page.showOriginal).toBe(true);
      state.next({ ...snapshot(), manifestFingerprint: 'ff'.repeat(32) });
      expect(page.originalGenerationScope).not.toBe(scope);
      expect(page.canOpenBlankOriginal).toBe(true);
      state.next({ ...snapshot(), accessInvalidated: true });
      expect(page.showOriginal).toBe(false);
      expect(page.canOpenBlankOriginal).toBe(false);
      expect(page.originalGenerationScope).toBe('');
    } finally { page.ngOnDestroy(); }
  });

  it('distinguishes a lost reply in diagnostics without exposing wire details on a control', async () => {
    const { page, port, state } = harness();
    await vi.waitFor(() => expect(page.canControl).toBe(true));
    port.sendCommand.mockRejectedValueOnce(new DeviceV2CommandOutcomeUnknownError('reply-timeout', 2));
    await page.send(state.value.endpoints[0], true);
    expect(clientTimings.read('control').records.at(-1)).toMatchObject({
      outcome: 'failure', evidence: 'none', physicalExecution: 'unobserved',
      diagnostic: { code: 'DEVICE_V2_COMMAND_OUTCOME_UNKNOWN', commandStage: 'reply-timeout', publishAttempts: 2 },
    });
    expect(page.timingText).toContain('等待指令回执超时');
    expect(page.fieldError(state.value.endpoints[0])).not.toMatch(/DEVICE_V2|reply-timeout/);
    expect(port.sendCommand).toHaveBeenCalledOnce();
    page.ngOnDestroy();
  });
  it.each([
    [{ code: 'DEVICE_V2_TARGET_UNREACHABLE' }, 'DEVICE_V2_TARGET_UNREACHABLE', undefined],
    [{ code: 'DEVICE_V2_COMMAND_OUTCOME_UNKNOWN' }, 'DEVICE_V2_COMMAND_OUTCOME_UNKNOWN', undefined],
    [new DeviceV2RouteError(Bbp2ErrorCode.NegotiationRequired), 'DEVICE_V2_WIRE_REJECTION', 3],
  ])('records the failing control readiness without replaying the command', async (error, code, wireError) => {
    const { page, port, state } = harness();
    await vi.waitFor(() => expect(page.canControl).toBe(true));
    port.sendCommand.mockRejectedValueOnce(error);
    await page.send(state.value.endpoints[0], true);
    expect(clientTimings.read('control').records.at(-1)).toMatchObject({ outcome: 'failure',
      diagnostic: { code, carrier: 'ble', viewReady: true, cloudAccountReady: false, connectionOpen: true,
        synchronized: true, manifestAccepted: true, stateFresh: true,
        ...(wireError === undefined ? {} : { wireError }) } });
    expect(page.timingText).toContain(code);
    if (wireError !== undefined) expect(page.fieldError(state.value.endpoints[0])).toContain('设备能力尚未同步');
    expect(port.sendCommand).toHaveBeenCalledOnce();
    page.ngOnDestroy();
  });
  it('explains only typed route failures and keeps raw diagnostics out of UI messages', () => {
    const { page } = harness();
    const explain = (error: unknown) => (page as any).messageOf(error, '设备同步失败');
    try {
      const hints = ['无法识别', '鉴权已失效', '尚未同步', '不支持', '未找到', '拒绝执行',
        '正忙', '通信异常', '通信顺序', '状态已变化', '能力已变化', '过于频繁'];
      hints.forEach((hint, index) => {
        const error = new DeviceV2RouteError(index + 1, 23456, 78901);
        const message = explain(error);
        expect(message).toContain(hint);
        expect(message).not.toMatch(/Device V2|wire error|23456|78901/);
      });
      expect(explain(new DeviceV2RouteError(255 as Bbp2ErrorCode))).toBe('设备同步失败');
      expect(explain(new Error('Device V2 route failed with wire error 6'))).toBe('设备同步失败');
    } finally { page.ngOnDestroy(); }
  });

  it('measures the real port call, not optimistic state, and never logs payloads', async () => {
    const { page, port, state } = harness();
    await vi.waitFor(() => expect(page.canControl).toBe(true));
    let finish!: () => void, now = 100;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
    const log = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    try {
      port.sendCommand.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
      const task = page.send(state.value.endpoints[2], 'private-body-token-key');
      now = 170; state.next({ ...snapshot(), stateRevision: 8 });
      expect(clientTimings.read('control').records.at(-1)!.outcome).toBe('running');
      now = 250; finish(); await task;
      expect(clientTimings.read('control').records.at(-1)).toMatchObject({ outcome: 'success',
        evidence: 'protocol-return', physicalExecution: 'unobserved', elapsedMs: 150, phases: { queueMs: 0, commandMs: 150 } });
      expect(page.timingText).toContain('命令调用 150 ms');
      expect(page.timingJson + JSON.stringify(log.mock.calls)).not.toContain('private-body-token-key');
      expect(port.sendCommand).toHaveBeenCalledOnce();
    } finally { clock.mockRestore(); log.mockRestore(); page.ngOnDestroy(); }
  });
  it('records coalesced queue cancellation, failure and navigation cancellation exactly once', async () => {
    const { page, port, state } = harness();
    await vi.waitFor(() => expect(page.canControl).toBe(true));
    const after = clientTimings.read().records.at(-1)?.id ?? 0;
    let fail!: (error: Error) => void;
    port.sendCommand.mockImplementationOnce(() => new Promise<void>((_, reject) => { fail = reject; }));
    const field = state.value.endpoints[0], task = page.send(field, true);
    await page.send(field, false); await page.send(field, true);
    fail(Error('private-error-token')); await task;
    const records = () => clientTimings.read('control').records.filter(r => r.id > after);
    expect(records().map(r => r.outcome)).toEqual(['failure', 'cancelled', 'cancelled']);
    expect(port.sendCommand).toHaveBeenCalledOnce();
    let finish!: () => void;
    port.sendCommand.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
    const next = page.send(field, true);
    page.viewActive = false;
    expect(records().at(-1)!.outcome).toBe('cancelled');
    finish(); await next;
    expect(records().at(-1)).toMatchObject({ outcome: 'cancelled', evidence: 'none' });
    expect(page.timingJson).not.toContain('private-error-token');
    page.ngOnDestroy();
  });
  it('includes actual queued time when a successful command releases the next command', async () => {
    const { page, port, state } = harness();
    await vi.waitFor(() => expect(page.canControl).toBe(true));
    let finish!: () => void, now = 0;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
    try {
      port.sendCommand.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
      const task = page.send(state.value.endpoints[0], true);
      now = 10; await page.send(state.value.endpoints[0], false);
      now = 40; finish(); await task; await Promise.resolve();
      expect(port.sendCommand).toHaveBeenCalledTimes(2);
      expect(clientTimings.read('control').records.at(-1)).toMatchObject({ outcome: 'success', phases: { queueMs: 30, commandMs: 0 } });
    } finally { clock.mockRestore(); page.ngOnDestroy(); }
  });
  it.each([true, false])('reacquires a recovered target only while the page is visible (%s)', async visible => {
    const { page, port, state } = harness();
    await vi.waitFor(() => expect(page.canControl).toBe(true));
    const opens = port.openConnection.mock.calls.length;
    if (!visible) { page.viewActive = false; page.ngOnChanges(changed('viewActive')); }
    state.next({ ...snapshot(), stateFresh: false });
    port.connectionState.next('stopped');
    expect(page.canControl).toBe(false);
    port.connectionState.next('ready');
    await Promise.resolve(); await Promise.resolve();
    expect(port.openConnection).toHaveBeenCalledTimes(opens + (visible ? 1 : 0));
    expect(port.sendCommand).not.toHaveBeenCalled();
    if (visible) {
      state.next(snapshot());
      await vi.waitFor(() => expect(page.canControl).toBe(true));
    }
    page.ngOnDestroy();
  });

  it.each(['carrier', 'readiness', 'freshness'] as const)(
    'QA5 Hold retires old release and queued tails across a %s round trip', async boundary => {
    const { page, port, connectivity, state } = harness();
    await vi.waitFor(() => expect(page.canControl).toBe(true));
    const card = page.panelCards.find(card => card.field.key === 'power')!;
    let finish!: () => void;
    port.sendCommand.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
    const target = { field: card.field, widgetId: card.widget.widgetId, scope: card.controlScope };
    const release = { field: card.field, kind: 'toggle' as const, value: false,
      hold: { id: 'carrier-hold', phase: 'release' as const, target } };
    page.onPanelAction({ ...release, value: true, hold: { ...release.hold, phase: 'press' } });
    page.onPanelAction(release);
    if (boundary === 'carrier') {
      connectivity.next({ ...connectivity.value, activeTransport: 'cloud' });
      connectivity.next({ ...connectivity.value, activeTransport: 'ble' });
    } else if (boundary === 'readiness') {
      port.connectionState.next('retrying'); port.connectionState.next('ready');
    } else {
      state.next({ ...state.value, stateFresh: false }); state.next({ ...state.value, stateFresh: true });
    }
    expect(page.canControl).toBe(true);
    expect(page.panelCards.find(card => card.field.key === 'power')!.controlScope).not.toBe(card.controlScope);
    page.onPanelAction(release); finish(); await Promise.resolve(); await Promise.resolve();
    expect(port.sendCommand).toHaveBeenCalledOnce();
    page.ngOnDestroy();
  });

  it('QA5 Hold keeps the current paired release behind the existing confirmed-only queue', async () => {
    const { page, port } = harness();
    await vi.waitFor(() => expect(page.canControl).toBe(true));
    const card = page.panelCards.find(card => card.field.key === 'power')!;
    expect(card.controlAvailable).toBe(true); expect(card.controlScope).toBeTypeOf('string');
    let finish!: () => void;
    port.sendCommand.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
    const target = { field: card.field, widgetId: card.widget.widgetId, scope: card.controlScope };
    page.onPanelAction({ field: card.field, kind: 'toggle', value: true, hold: { id: 'current-hold', phase: 'press', target } });
    page.onPanelAction({ field: card.field, kind: 'toggle', value: false, hold: { id: 'current-hold', phase: 'release', target } });
    expect(port.sendCommand).toHaveBeenCalledOnce();
    finish();
    await vi.waitFor(() => expect(port.sendCommand).toHaveBeenCalledTimes(2));
    expect(port.sendCommand.mock.lastCall).toEqual([logicalDeviceId, 'power', false]);
    page.ngOnDestroy();
  });

  it('QA5 Hold rejects an old control scope even when the endpoint is identical', async () => {
    const { page, port } = harness();
    await vi.waitFor(() => expect(page.canControl).toBe(true));
    const field = page.snapshot.endpoints[0]!;
    page.onPanelAction({ field, kind: 'toggle', value: false, hold: { id: 'old-hold', phase: 'release',
      target: { field, widgetId: 'saved-hold', scope: 'retired-device-session' } } });
    expect(port.sendCommand).not.toHaveBeenCalled();
    page.ngOnDestroy();
  });

  it('preserves a queued release only after the press is confirmed', async () => {
    const { page, port } = harness();
    await vi.waitFor(() => expect(page.canControl).toBe(true));
    let finish!: () => void;
    port.sendCommand.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
    const field = page.snapshot.endpoints[0]!;
    const press = page.send(field, true);
    await page.send(field, false);
    expect(port.sendCommand).toHaveBeenCalledOnce();
    finish(); await press;
    await vi.waitFor(() => expect(port.sendCommand).toHaveBeenCalledTimes(2));
    expect(port.sendCommand.mock.lastCall).toEqual([logicalDeviceId, 'power', false]);
    page.ngOnDestroy();
  });

  it('does not continue a queued command after an unknown result', async () => {
    const { page, port } = harness();
    await vi.waitFor(() => expect(page.canControl).toBe(true));
    let fail!: (reason: unknown) => void;
    port.sendCommand.mockImplementationOnce(() => new Promise<void>((_, reject) => { fail = reject; }));
    const field = page.snapshot.endpoints[0]!;
    const press = page.send(field, true);
    await page.send(field, false);
    fail({ code: 'DEVICE_V2_COMMAND_OUTCOME_UNKNOWN' }); await press;
    expect(port.sendCommand).toHaveBeenCalledOnce();
    expect(page.fieldError(field)).toContain('勿重复操作');
    page.ngOnDestroy();
  });

  it.each(['hidden', 'changed-device'] as const)('retires queued commands when %s', async boundary => {
    const { page, port } = harness();
    await vi.waitFor(() => expect(page.canControl).toBe(true));
    let finish!: () => void;
    port.sendCommand.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
    const field = page.snapshot.endpoints[0]!;
    const press = page.send(field, true);
    await page.send(field, false);
    if (boundary === 'hidden') page.viewActive = false;
    else {
      page.device = { ...device(), deviceName: logicalDeviceId.replace(/1/g, '2') };
      page.ngOnChanges(changed('device'));
      await vi.waitFor(() => expect(page.canControl).toBe(true));
    }
    finish(); await press;
    expect(port.sendCommand).toHaveBeenCalledOnce();
    expect(page.pending.size).toBe(0);
    page.ngOnDestroy();
  });

  it('keeps widget trends bounded to the current page without storage access', () => {
    const storage = vi.spyOn(Storage.prototype, 'setItem');
    const trend = new EndpointHistory();
    try {
      for (let index = 0; index < 300; index++) trend.record('temperature', index, false, index);
      expect(trend.points('temperature')).toHaveLength(240);
      expect(trend.points('temperature')[0]).toEqual({ at: 60, value: 60 });
      for (let index = 0; index < 40; index++) trend.record(`field-${index}`, index, false, 1000);
      expect(trend.points('field-30')).toHaveLength(1);
      expect(trend.points('field-31')).toHaveLength(0);
      trend.record('large-integer', 9007199254740993n, false);
      expect(trend.points('large-integer')).toHaveLength(0);
      expect(storage).not.toHaveBeenCalled();
      trend.reset();
      expect(trend.points('temperature')).toHaveLength(0);
    } finally { storage.mockRestore(); }
  });

  it('restores only old generated writable booleans without changing the saved card or widening access', async () => {
    const { page, port } = harness();
    try {
      await vi.waitFor(() => expect(page.canControl).toBe(true));
      const legacy = { widgetId: 'endpoint-1', endpointKey: 'power', type: 'value' as const,
        grid: { x: 0, y: 0, width: 8, height: 1 } };
      page.layout = { ...generateDefaultPageLayout(snapshot()), widgets: [legacy] };
      expect(page.widgets[0].type).toBe('switch');
      expect(page.layout.widgets[0].type).toBe('value');
      for (const override of [{ title: '自定义' }, { widgetId: 'manual' }, { appearance: 'compact' as const },
        { grid: { ...legacy.grid, width: 4 } }, { options: {} }]) {
        page.layout.widgets = [{ ...legacy, ...override }];
        expect(page.widgets[0].type).toBe('value');
      }
      page.layout.widgets = [legacy];
      page.device.config.isShared = true;
      page.device.data.canCommand = false;
      expect(page.widgets[0].type).toBe('value');
      expect(port.sendCommand).not.toHaveBeenCalled();
    } finally { page.ngOnDestroy(); }
  });
  it('uses compatible shared labels while preserving explicit widget titles and protocol values', async () => {
    const { page } = harness();
    page.device.displayMetadata = { logicalDeviceId, revision: 1, name: '客厅灯', capabilities: [
      { key: 'power', kind: 0, type: 0, displayName: '电源开关', trueLabel: '亮', falseLabel: '灭' },
    ] };
    const field = endpoint({ manifestKind: 0, manifestType: 0, value: true });
    const widget = { widgetId: 'power', endpointKey: 'power', type: 'switch' as const,
      grid: { x: 0, y: 0, width: 8, height: 1 } };
    expect(page.fieldTitle(widget, field)).toBe('电源开关');
    expect(page.fieldTitle({ ...widget, title: 'power' }, field)).toBe('电源开关');
    expect(page.fieldTitle({ ...widget, title: '我的按钮' }, field)).toBe('我的按钮');
    expect(page.fieldTitle(widget, { ...field, manifestType: 2 })).toBe('功率');
    expect(page.display(field)).toBe('亮');
    expect(page.value(field)).toBe(true);
    expect(field.key).toBe('power');
    page.ngOnDestroy();
  });
  it('uses dynamic power names in automatic panels while retaining saved explicit titles', () => {
    const { page } = harness();
    const field = endpoint({ manifestKind: 0, manifestType: 0, value: true });
    const widget = generateAutomaticPageLayout({ ...snapshot(), endpoints: [field] }).widgets[0];
    expect(page.fieldTitle(widget, field)).toBe('电源开关');
    page.device.displayMetadata = { logicalDeviceId, revision: 1, name: '灯', capabilities: [
      { key: 'power', kind: 0, type: 0, displayName: '客厅主灯' },
    ] };
    expect(page.fieldTitle(widget, field)).toBe('客厅主灯');
    expect(page.fieldTitle({ ...widget, title: '功率' }, field)).toBe('功率');
    expect(page.fieldTitle({ ...widget, title: '我的按钮' }, field)).toBe('我的按钮');
    expect(page.fieldTitle(widget, { ...field, manifestType: 2, valueType: 'integer' })).toBe('功率');
    expect(page.fieldTitle(widget, { ...field, manifestType: 5, valueType: 'text' })).toBe('power');
    expect(field.key).toBe('power');
    page.ngOnDestroy();
  });
  it('does not clear a layout-fetch failure just because another State arrives', async () => {
    const layouts = { get: vi.fn().mockRejectedValue(Error('LAYOUT_FETCH_FAILED')), saveCandidate: vi.fn() };
    const { page, state } = harness(snapshot(), layouts);
    await vi.waitFor(() => expect(page.error).toBe('页面布局同步失败'));
    state.next(snapshot(true));
    expect(page.error).toBe('页面布局同步失败');
    page.ngOnDestroy();
  });
  it.each([false, true])('recovers a corrupt schema preview without clearing unrelated errors (%s)', async unrelated => {
    const { page, state } = harness();
    await vi.waitFor(() => expect((page as any).storedLayout).toBeDefined());
    const valid = snapshot();
    state.next({ ...valid, endpoints: valid.endpoints.map(f => f.id === 1 ? { ...f, key: 'corrupt' } : f) });
    expect(page.error).toBe('页面布局生成失败');
    if (unrelated) page.error = 'UNRELATED_FAILURE';
    state.next(valid);
    expect(page.layout?.widgets.some(w => w.endpointKey === 'power')).toBe(true);
    expect(page.error).toBe(unrelated ? 'UNRELATED_FAILURE' : '');
    page.ngOnDestroy();
  });

  it('validates a delayed layout against the current verified schema, not the stale preview', async () => {
    const valid = snapshot(), preview = { ...valid, stateFresh: false,
      endpoints: valid.endpoints.map(f => f.id === 1 ? { ...f, key: 'corrupt' } : f) };
    let finish!: (record: unknown) => void;
    const layouts = { get: vi.fn(() => new Promise(resolve => { finish = resolve; })), saveCandidate: vi.fn() };
    const { page, state } = harness(preview, layouts);
    state.next(valid);
    finish({ logicalDeviceId, revision: 1, manifestFingerprint: valid.manifestFingerprint,
      layout: generateDefaultPageLayout(valid), createdAt: 0, updatedAt: 0 });
    await vi.waitFor(() => expect((page as any).storedLayout).toBeDefined());
    expect(page.error).toBe('');
    expect(page.layout?.widgets.some(w => w.endpointKey === 'power')).toBe(true);
    expect(layouts.saveCandidate).not.toHaveBeenCalled();
    page.ngOnDestroy();
  });
  it.each(['ready', 'failed', 'hidden', 'background', 'destroyed'])('retains the ready page scope while replacement is %s', async outcome => {
    const { page, port, appActive } = harness();
    await vi.waitFor(() => expect(page.canControl).toBe(true));
    const original = port.openConnection.mock.results.at(-1)!.value;
    let resolve!: () => void, reject!: (reason: Error) => void;
    port.connect.mockImplementationOnce(() => new Promise<void>((yes, no) => { resolve = yes; reject = no; }));
    page.retry();
    await vi.waitFor(() => expect(resolve).toBeDefined());
    const candidate = port.openConnection.mock.results.at(-1)!.value;
    try {
      expect(original.signal.aborted).toBe(false); expect(page.canControl).toBe(true);
      if (outcome === 'hidden') page.viewActive = false;
      if (outcome === 'background') appActive.next(false);
      if (outcome === 'destroyed') page.ngOnDestroy();
      if (['hidden', 'background', 'destroyed'].includes(outcome)) {
        expect(original.signal.aborted).toBe(true); expect(candidate.signal.aborted).toBe(true);
      }
      if (outcome === 'failed') reject(Error('CANDIDATE_FAILED')); else resolve();
      await vi.waitFor(() => expect((page as any).syncing).toBeUndefined());
      expect(page.canControl).toBe(outcome === 'ready' || outcome === 'failed');
      expect(original.signal.aborted).toBe(outcome !== 'failed');
      expect(candidate.signal.aborted).toBe(outcome !== 'ready');
      expect(port.sendCommand).not.toHaveBeenCalled();
    } finally { resolve(); page.ngOnDestroy(); }
  });

  it.each(['cloud', 'lan'] as const)('uses fresh selected %s readiness, not unknown inventory presence', async activeTransport => {
    const { page, port, connectivity, state } = harness();
    port.isBleDirect.mockReturnValue(false);
    connectivity.next({ ...connectivity.value, activeTransport, cloudSessionState: 'ready' });
    page.device.data.cloudReachable = null;
    await vi.waitFor(() => expect(page.canControl).toBe(true));
    expect(page.stateLabel).toBe(activeTransport === 'lan' ? '局域网已连接' : '云端已连接');
    await page.send(page.snapshot.endpoints[0]!, true);
    expect(port.sendCommand).toHaveBeenCalledOnce();
    // Inventory becoming online cannot re-enable a stale live snapshot.
    page.device.data.cloudReachable = true;
    state.next({ ...snapshot(), stateFresh: false });
    expect(page.canControl).toBe(false);
    expect(page.stateLabel).toBe('设备状态未同步');
    await page.execute(page.snapshot.endpoints[3]!);
    expect(port.sendCommand).toHaveBeenCalledOnce();
    state.next(snapshot()); port.connectionState.next('retrying');
    expect(page.canControl).toBe(false);
    expect(page.stateLabel).toBe('正在重连');
    port.connectionState.next('stopped');
    expect(page.stateLabel).toBe('离线');
    page.ngOnDestroy();
  });
  it('updates selected carrier labels without another ready event or inventory evidence', async () => {
    const { page, port, connectivity, state } = harness();
    try {
      await vi.waitFor(() => expect(page.canControl).toBe(true));
      page.device.data.cloudReachable = false;
      expect(page.stateLabel).toBe('蓝牙已连接');
      const labels = { lan: '局域网已连接', cloud: '云端已连接', ble: '蓝牙已连接' };
      for (const activeTransport of ['lan', 'cloud', 'ble'] as const) {
        connectivity.next({ ...connectivity.value, activeTransport });
        expect(page.stateLabel).toBe(labels[activeTransport]);
        expect(page.canControl).toBe(true);
      }
      state.next({ ...snapshot(), stateFresh: false });
      expect(page.stateLabel).toBe('设备状态未同步');
      expect(page.canControl).toBe(false);
      state.next(snapshot());
      expect(page.stateLabel).toBe('蓝牙已连接');
      const connection = port.openConnection.mock.results.at(-1)!.value;
      connection.close();
      expect(page.stateLabel).toBe('连接未就绪');
      expect(page.canControl).toBe(false);
    } finally { page.ngOnDestroy(); }
  });
  it('cancels pending acquisition synchronously when hidden, before the next change-detection pass', async () => {
    const { page, port } = harness();
    await vi.waitFor(() => expect(page.canControl).toBe(true));
    page.viewActive = false; page.ngOnChanges(changed('viewActive'));
    let ready!: () => void;
    port.connect.mockImplementationOnce(() => new Promise<void>(resolve => { ready = resolve; }));
    page.viewActive = true; page.ngOnChanges(changed('viewActive'));
    const signal = port.connect.mock.lastCall![1] as AbortSignal;
    try {
      page.viewActive = false; // ComponentRef.setInput writes now; ngOnChanges may run later.
      expect(signal.aborted).toBe(true);
      ready(); await Promise.resolve(); await Promise.resolve();
      expect(page.canControl).toBe(false);
      expect(port.sendCommand).not.toHaveBeenCalled();
    } finally { ready(); page.ngOnDestroy(); }
  });

  it.each(['hidden', 'background', 'destroyed'])('releases the persistent scope after readiness on %s', async reason => {
    const { page, port, appActive } = harness();
    await vi.waitFor(() => expect(page.canControl).toBe(true));
    const connection = port.openConnection.mock.results.at(-1)!.value;
    const close = vi.spyOn(connection, 'close');
    expect(close).not.toHaveBeenCalled();
    if (reason === 'hidden') { page.viewActive = false; page.ngOnChanges(changed('viewActive')); }
    if (reason === 'background') appActive.next(false);
    if (reason === 'destroyed') page.ngOnDestroy();
    await connection.closed;
    expect(close).toHaveBeenCalled();
    expect(page.canControl).toBe(false);
    expect(port.disconnect).not.toHaveBeenCalled(); // Never cancels another page's owner.
    if (reason !== 'destroyed') page.ngOnDestroy();
  });

  it('a retired ready scope disables control without replaying an Action; new ready opens a new scope', async () => {
    const { page, port } = harness();
    await vi.waitFor(() => expect(page.canControl).toBe(true));
    const old = port.openConnection.mock.results.at(-1)!.value;
    old.close();
    expect(page.canControl).toBe(false); // Synchronous fence, before Promise observers run.
    await old.closed; await Promise.resolve();
    expect(page.canControl).toBe(false);
    await page.execute(page.endpoint(page.widgets[3])!);
    expect(port.sendCommand).not.toHaveBeenCalled();
    port.connectionState.next('ready');
    await vi.waitFor(() => expect(page.canControl).toBe(true));
    expect(port.openConnection.mock.results.at(-1)!.value).not.toBe(old);
    page.ngOnDestroy();
  });
  it.each(['hidden', 'background', 'destroyed'])('cancels a read wait on %s and never sends a captured Action later', async reason => {
    const { page, port, appActive } = harness();
    await vi.waitFor(() => expect(page.canControl).toBe(true));
    let release!: () => void;
    port.connect.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
    page.viewActive = false; page.ngOnChanges(changed('viewActive'));
    page.viewActive = true; page.ngOnChanges(changed('viewActive'));
    const signal = port.connect.mock.lastCall![1] as AbortSignal;
    expect(page.canControl).toBe(false);
    expect(page.stateLabel).toBe('正在连接并同步');
    await page.execute(page.endpoint(page.widgets[3])!);
    expect(port.sendCommand).not.toHaveBeenCalled();
    if (reason === 'hidden') { page.viewActive = false; page.ngOnChanges(changed('viewActive')); }
    if (reason === 'background') appActive.next(false);
    if (reason === 'destroyed') page.ngOnDestroy();
    expect(signal.aborted).toBe(true);
    release();
    await Promise.resolve(); await Promise.resolve();
    expect(port.sendCommand).not.toHaveBeenCalled();
    expect(page.error).toBe('');
    if (reason !== 'destroyed') page.ngOnDestroy();
  });

  describe('fresh State after a command with an unknown result', () => {
    const unknown = { code: 'DEVICE_V2_COMMAND_OUTCOME_UNKNOWN' };
    const matched = '当前读数已符合目标，指令回执未确认，勿重复操作';
    function level(value: number, stateRevision: number, overrides: Partial<DeviceUiSnapshot> = {}) {
      const next = snapshot();
      next.endpoints[1].value = value;
      return { ...next, stateRevision, ...overrides };
    }

    it('handles a stale interval on the same cloud connection without converting State to ACK or releasing the queue', async () => {
      const { page, port, state, connectivity } = harness(level(73, 10));
      try {
        connectivity.next({ ...connectivity.value, activeTransport: 'cloud', cloudSessionState: 'ready' });
        await vi.waitFor(() => expect(page.canControl).toBe(true));
        const field = state.value.endpoints[1];
        const id = clientTimings.read().records.at(-1)?.id ?? 0;
        let reject!: (reason: unknown) => void;
        port.sendCommand.mockImplementationOnce(() => new Promise<void>((_, fail) => { reject = fail; }));
        const write = page.send(field, 100, undefined, 'keypad');
        await page.send(field, 42);
        state.next(level(73, 10, { stateFresh: false }));
        reject(unknown);
        await write;
        expect(page.pending.size).toBe(0);
        expect(page.fieldError(field)).toContain('请先检查设备状态');
        state.next(level(100, 11));
        expect(page.fieldError(field)).toBe(matched);
        page.layout = { ...generateDefaultPageLayout(state.value), widgets: [
          { widgetId: 'slider', type: 'slider', endpointKey: 'level', grid: { x: 0, y: 0, width: 2, height: 3 } },
          { widgetId: 'keypad', type: 'input', endpointKey: 'level', grid: { x: 2, y: 0, width: 4, height: 2 } },
        ] };
        expect(page.panelCards.map(c => c.error)).toEqual(['', matched]);
        page.layout.widgets.pop();
        expect(page.panelCards.map(c => c.error)).toEqual([matched]);
        state.next(level(99, 12));
        expect(page.fieldError(field)).toContain('请先检查设备状态');
        expect(port.sendCommand).toHaveBeenCalledExactlyOnceWith(logicalDeviceId, 'level', 100);
        const records = clientTimings.read('control').records.filter(r => r.id > id);
        expect(records.map(r => r.outcome)).toEqual(['failure', 'cancelled']);
        expect(records[0]).toMatchObject({ evidence: 'none', physicalExecution: 'unobserved',
          diagnostic: { code: unknown.code, stateFresh: false } });
      } finally { page.ngOnDestroy(); }
    });

    it('also accepts the new reading before timeout and drops it for a new draft or an explicit rejection', async () => {
      const { page, port, state } = harness();
      try {
        await vi.waitFor(() => expect(page.canControl).toBe(true));
        const field = state.value.endpoints[1];
        port.sendCommand.mockImplementationOnce(async () => { state.next(level(100, 8)); throw unknown; });
        page.onPanelAction({ kind: 'draft', field, value: '100' });
        await page.commit(field);
        expect(page.fieldError(field)).toBe(matched);
        page.onPanelAction({ kind: 'draft', field, value: '73' });
        expect(page.fieldError(field)).toBe('');
        port.sendCommand.mockRejectedValueOnce(new DeviceV2RouteError(Bbp2ErrorCode.CommandRejected));
        await page.commit(field);
        state.next(level(73, 9));
        expect(page.fieldError(field)).toContain('设备拒绝');
        expect(port.sendCommand).toHaveBeenCalledTimes(2);
      } finally { page.ngOnDestroy(); }
    });

    it('never takes a draft, event, stale, cached, unrelated or non-advancing revision as evidence', async () => {
      const { page, port, state, events } = harness();
      try {
        await vi.waitFor(() => expect(page.canControl).toBe(true));
        const field = state.value.endpoints[1];
        page.onPanelAction({ kind: 'draft', field, value: '73' });
        port.sendCommand.mockRejectedValueOnce(unknown);
        await page.commit(field);
        events.next({ logicalDeviceId, values: { level: 73 } });
        for (const next of [level(73, 7), level(73, 6), level(12, 8), level(73, 9, { stateFresh: false }),
          level(73, 10, { fromCache: true })]) {
          state.next(next);
          expect(page.fieldError(field)).toContain('请先检查设备状态');
        }
        expect(port.sendCommand).toHaveBeenCalledOnce();
      } finally { page.ngOnDestroy(); }
    });

    it.each(['same-value', 'unknown-initial', 'write-only', 'action', 'free-text'] as const)(
      'does not infer a matching state for %s', async kind => {
        const initial = snapshot();
        const field = initial.endpoints[kind === 'free-text' ? 2 : 0];
        if (kind === 'unknown-initial') field.value = undefined;
        if (kind === 'write-only') field.readable = false;
        if (kind === 'action') field.role = 'action';
        const value = kind === 'free-text' ? 'private-example' : kind !== 'same-value';
        const { page, port, state } = harness(initial);
        try {
          await vi.waitFor(() => expect(page.canControl).toBe(true));
          port.sendCommand.mockRejectedValueOnce(unknown);
          await page.send(field, value);
          state.next({ ...initial, stateRevision: 8, endpoints: initial.endpoints.map(f =>
            f === field ? { ...f, value } : f) });
          expect(page.fieldError(field)).toContain('请先检查设备状态');
          expect(page.timingJson).not.toContain('private-example');
        } finally { page.ngOnDestroy(); }
      });

    it.each(['carrier', 'account', 'manifest', 'resume', 'replacement', 'hidden', 'permission', 'endpoint'] as const)(
      'does not use a matching value from another %s scope', async boundary => {
        const context = previewContext();
        const { page, port, state, connectivity, appActive } = harness(snapshot(), undefined, undefined, true, undefined, context);
        try {
          await vi.waitFor(() => expect(page.canControl).toBe(true));
          const field = state.value.endpoints[0];
          port.sendCommand.mockRejectedValueOnce(unknown);
          await page.send(field, true);
          const next = { ...snapshot(true), stateRevision: 8 };
          if (boundary === 'carrier') {
            connectivity.next({ ...connectivity.value, activeTransport: 'cloud' });
            connectivity.next({ ...connectivity.value, activeTransport: 'ble' });
          }
          if (boundary === 'account') context.host.sessionVersion++;
          if (boundary === 'manifest') state.next({ ...snapshot(), manifestFingerprint: '01'.repeat(32) });
          if (boundary === 'resume') { appActive.next(false); appActive.next(true); }
          if (boundary === 'replacement') { port.connectionState.next('retrying'); port.connectionState.next('ready'); }
          if (boundary === 'hidden') { page.viewActive = false; page.viewActive = true; }
          if (boundary === 'permission') next.endpoints[0].writable = false;
          if (boundary === 'endpoint') next.endpoints[0].id = 9;
          state.next(next);
          await vi.waitFor(() => expect(page.canControl).toBe(true));
          expect(page.fieldError(field)).not.toBe(matched);
          expect(port.sendCommand).toHaveBeenCalledOnce();
        } finally { page.ngOnDestroy(); }
      });

    it.each(['stopped', 'handoff', 'reconnected'] as const)(
      'retains a generic warning if a %s notification beats a lost BLE reply', async boundary => {
        const { page, port, state, connectivity } = harness();
        try {
          await vi.waitFor(() => expect(page.canControl).toBe(true));
          const field = state.value.endpoints[1];
          let reject!: (reason: unknown) => void;
          port.sendCommand.mockImplementationOnce(() => new Promise<void>((_, fail) => { reject = fail; }));
          const id = clientTimings.read().records.at(-1)?.id ?? 0;
          const write = page.send(field, 75);
          await page.send(field, 42);
          if (boundary !== 'handoff') port.connectionState.next('stopped');
          if (boundary !== 'stopped') connectivity.next({ ...connectivity.value, activeTransport: 'cloud' });
          if (boundary === 'reconnected') {
            port.connectionState.next('ready');
            await vi.waitFor(() => expect(page.pending.size).toBe(0));
          }
          reject(new DeviceV2CommandOutcomeUnknownError('reply-timeout', 2));
          await write;
          expect(page.fieldError(field)).toContain('勿重复操作');
          if (boundary === 'stopped') port.connectionState.next('ready');
          state.next(level(75, 8));
          await vi.waitFor(() => expect(page.canControl).toBe(true));
          expect(page.fieldError(field)).toContain('请先检查设备状态');
          expect(port.sendCommand).toHaveBeenCalledOnce();
          const records = clientTimings.read('control').records.filter(r => r.id > id);
          expect(records[1].outcome).toBe('cancelled');
          if (boundary !== 'reconnected') expect(records[0]).toMatchObject({ outcome: 'failure',
            diagnostic: { carrier: 'ble', commandStage: 'reply-timeout' } });
        } finally { page.ngOnDestroy(); }
      });

    it.each(['new-command', 'account', 'manifest'] as const)(
      'ignores an old lost reply after a connection replacement and %s', async boundary => {
        const context = previewContext();
        const { page, port, state } = harness(snapshot(), undefined, undefined, true, undefined, context);
        try {
          await vi.waitFor(() => expect(page.canControl).toBe(true));
          const field = state.value.endpoints[1];
          let reject!: (reason: unknown) => void;
          port.sendCommand.mockImplementationOnce(() => new Promise<void>((_, fail) => { reject = fail; }));
          const write = page.send(field, 75);
          port.connectionState.next('stopped');
          port.connectionState.next('ready');
          await vi.waitFor(() => expect(page.pending.size).toBe(0));
          if (boundary === 'new-command') await page.send(field, 25);
          if (boundary === 'account') context.host.sessionVersion++;
          if (boundary === 'manifest') state.next({ ...snapshot(), manifestFingerprint: '01'.repeat(32) });
          reject(unknown);
          await write;
          expect(page.fieldError(field)).toBe('');
          expect(port.sendCommand).toHaveBeenCalledTimes(boundary === 'new-command' ? 2 : 1);
        } finally { page.ngOnDestroy(); }
      });

    it('does not use a late failure to overwrite a new validation error', async () => {
      const { page, port, state } = harness();
      try {
        await vi.waitFor(() => expect(page.canControl).toBe(true));
        const field = state.value.endpoints[1];
        let reject!: (reason: unknown) => void;
        port.sendCommand.mockImplementationOnce(() => new Promise<void>((_, fail) => { reject = fail; }));
        const write = page.send(field, 75);
        page.onPanelAction({ kind: 'draft', field, value: '1.5' });
        await page.commit(field);
        reject(unknown);
        await write;
        state.next(level(75, 8));
        expect(page.fieldError(field)).toBe('请输入有效数值');
        expect(port.sendCommand).toHaveBeenCalledOnce();
        expect(page.pending.size).toBe(0);
      } finally { page.ngOnDestroy(); }
    });
  });

  it('shows an unknown execution result and does not retry when the connection recovers', async () => {
    const { page, port } = harness();
    await vi.waitFor(() => expect(page.canControl).toBe(true));
    port.sendCommand.mockRejectedValueOnce({ code: 'DEVICE_V2_COMMAND_OUTCOME_UNKNOWN' });
    const field = page.endpoint(page.widgets[3])!;
    await page.execute(field);
    expect(page.fieldError(field)).toContain('勿重复操作');
    port.connectionState.next('ready');
    await Promise.resolve();
    expect(port.sendCommand).toHaveBeenCalledOnce();
    page.ngOnDestroy();
  });

  it.each([
    ['DEVICE_UI_COMMAND_PENDING', '该控件的上一笔操作尚未结束，请等待结果', 1],
    ['DEVICE_UI_COMMAND_CAPACITY', '当前操作较多，请稍后手动重试', 16],
  ] as const)('explains a real %s gate rejection without sending again automatically', async (code, message, count) => {
    const { page, port } = harness();
    await vi.waitFor(() => expect(page.canControl).toBe(true));
    const field = page.endpoint(page.widgets[0])!, gate = new EndpointCommandGate();
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const owners = Array.from({ length: count }, (_, index) => gate.run('held-' + index, () => blocked));
    const dispatch = vi.fn().mockResolvedValue(undefined);
    port.sendCommand.mockImplementation(() => gate.run(count === 1 ? 'held-0' : 'target', dispatch));
    try {
      await page.send(field, true);
      expect(page.fieldError(field)).toBe(message);
      expect(page.fieldError(field)).not.toContain(code);
      expect(page.pending.size).toBe(0); expect(dispatch).not.toHaveBeenCalled();
      await Promise.resolve(); await Promise.resolve();
      expect(port.sendCommand).toHaveBeenCalledOnce();
      release(); await Promise.all(owners);
      await page.send(field, false); // A new explicit action, not a queued retry.
      expect(port.sendCommand).toHaveBeenCalledTimes(2); expect(dispatch).toHaveBeenCalledOnce();
      expect(page.fieldError(field)).toBe(''); expect(page.pending.size).toBe(0);
    } finally { release(); await Promise.all(owners); page.ngOnDestroy(); }
  });

  it('keeps cached values but disables controls after a ready timeout', async () => {
    const { page, port } = harness();
    await vi.waitFor(() => expect(page.canControl).toBe(true));
    page.viewActive = false; page.ngOnChanges(changed('viewActive'));
    port.connect.mockRejectedValueOnce({ code: 'DEVICE_V2_READY_TIMEOUT' });
    page.viewActive = true; page.ngOnChanges(changed('viewActive'));
    await vi.waitFor(() => expect(page.error).toContain('本次未发送控制指令'));
    expect(page.canControl).toBe(false);
    expect(page.value(page.endpoint(page.widgets[0])!)).toBe(false);
    await page.execute(page.endpoint(page.widgets[3])!);
    expect(port.sendCommand).not.toHaveBeenCalled();
    page.ngOnDestroy();
  });

  it('renders UI state and sends typed commands for the basic controls', async () => {
    const { page, port, state, events } = harness();
    await vi.waitFor(() => expect(page.canControl).toBe(true));

    expect(port.connect).toHaveBeenCalledWith(logicalDeviceId, expect.any(AbortSignal));
    expect(page.widgets.map(widget => widget.type)).toEqual(['switch', 'slider', 'input', 'button']);

    const fields = page.widgets.map(widget => page.endpoint(widget)!);

    await page.send(fields[0], true);
    await page.send(fields[1], 42);
    page.onPanelAction({ kind: 'draft', field: fields[2], value: 'lamp' });
    await page.commit(fields[2]);
    await page.execute(fields[3]);

    expect(port.sendCommand.mock.calls).toEqual([
      [logicalDeviceId, 'power', true],
      [logicalDeviceId, 'level', 42],
      [logicalDeviceId, 'label', 'lamp'],
      [logicalDeviceId, 'restart', null],
    ]);

    state.next(snapshot(true));
    expect(page.value(page.endpoint(page.widgets[0])!)).toBe(true);
    events.next({ logicalDeviceId, values: { power: true } });
    expect(page.lastEventText).toBe('power: true');
  });

  it.each(['', ' ', '\t\n', '\u00a0'])('rejects a blank numeric draft without a command (%j)', async input => {
    const { page, port } = harness();
    try {
      await vi.waitFor(() => expect(page.canControl).toBe(true));
      const field = page.snapshot.endpoints.find(candidate => candidate.key === 'level')!;
      page.onPanelAction({ kind: 'draft', field, value: input });
      await page.commit(field);
      expect(page.fieldError(field)).toBe('请输入有效数值');
      expect(port.sendCommand).not.toHaveBeenCalled();
      expect(page.pending.size).toBe(0);
    } finally { page.ngOnDestroy(); }
  });

  it('accepts explicit integer zero after a blank draft and keeps integer rejection', async () => {
    const { page, port } = harness();
    try {
      await vi.waitFor(() => expect(page.canControl).toBe(true));
      const field = page.snapshot.endpoints.find(candidate => candidate.key === 'level')!;
      for (const value of ['', '0', '42', '1.5']) {
        page.onPanelAction({ kind: 'draft', field, value });
        await page.commit(field);
      }
      expect(port.sendCommand.mock.calls).toEqual([
        [logicalDeviceId, 'level', 0], [logicalDeviceId, 'level', 42],
      ]);
      expect(page.fieldError(field)).toBe('请输入有效数值');
    } finally { page.ngOnDestroy(); }
  });

  it('checks numeric drafts against the live range and step before dispatch', async () => {
    const { page, port } = harness();
    try {
      await vi.waitFor(() => expect(page.canControl).toBe(true));
      const field = page.snapshot.endpoints.find(item => item.key === 'level')!;
      field.step = 2;
      for (const value of ['101', '-1', '3', '0x10', '2.5', '0', '42']) {
        page.onPanelAction({ kind: 'draft', field, value });
        await page.commit(field);
      }
      expect(port.sendCommand.mock.calls).toEqual([
        [logicalDeviceId, 'level', 0], [logicalDeviceId, 'level', 42],
      ]);
    } finally { page.ngOnDestroy(); }
  });

  it('sends only current enum strings and refuses stale, offline or revoked choices', async () => {
    const { page, port, state } = harness();
    try {
      await vi.waitFor(() => expect(page.canControl).toBe(true));
      const field = page.snapshot.endpoints.find(item => item.key === 'label')!;
      field.choices = ['0', '10'];
      const stale = { ...field, choices: ['0', '10', 'old'] };
      page.onPanelAction({ kind: 'select', field: stale, value: 'old' });
      page.onPanelAction({ kind: 'draft', field: stale, value: 'old' });
      await page.commit(stale);
      page.onPanelAction({ kind: 'select', field, value: 10 });
      field.writable = false;
      page.onPanelAction({ kind: 'select', field: stale, value: '10' });
      field.writable = true;
      expect(port.sendCommand).not.toHaveBeenCalled();
      page.onPanelAction({ kind: 'select', field, value: '10' });
      expect(port.sendCommand.mock.calls).toEqual([[logicalDeviceId, 'label', '10']]);
      state.next({ ...state.value, stateFresh: false });
      expect(page.canControl).toBe(false);
      page.onPanelAction({ kind: 'select', field, value: '0' });
      expect(port.sendCommand).toHaveBeenCalledTimes(1);
    } finally { page.ngOnDestroy(); }
  });

  it('offers the alarm inbox only for a reserved text event on the active owner device', async () => {
    const context = previewContext();
    const snap = snapshot();
    const field = endpoint({ id: 5, key: 'alarm', role: 'event', valueType: 'text', readable: false,
      writable: false, manifestKind: 2, manifestType: 5 });
    snap.endpoints.push(field, { ...field, key: 'other', id: 6 });
    const { page, appActive, port } = harness(snap, undefined, undefined, true, undefined, context);
    try {
      const links = () => page.panelCards.filter(c => c.alarmInbox).map(c => c.field.key);
      await vi.waitFor(() => expect(links()).toEqual(['alarm']));
      expect(page.panelCards.find(c => c.alarmInbox)?.disabled).toBe(false);
      page.device.config.isShared = true;
      expect(links()).toEqual([]);
      page.device.config.isShared = false;
      page.device.cloudEnabled = false;
      expect(links()).toEqual([]);
      page.device.cloudEnabled = true;
      field.manifestType = 2;
      expect(links()).toEqual([]);
      field.manifestType = 5;
      appActive.next(false);
      expect(links()).toEqual([]);
      appActive.next(true);
      expect(links()).toEqual(['alarm']);
      context.host.sessionVersion++;
      expect(links()).toEqual([]);
      expect(port.sendCommand).not.toHaveBeenCalled();
    } finally { page.ngOnDestroy(); }
  });

  it('uses only compatible current endpoint aliases for recent event names', () => {
    const initial = snapshot();
    initial.endpoints.push(endpoint({ id: 5, key: 'alarm', role: 'event', valueType: 'integer',
      writable: false, manifestKind: 2, manifestType: 2 }));
    const { page, state, events } = harness(initial);
    try {
      page.device.displayMetadata = { logicalDeviceId, revision: 1, name: '客厅灯', capabilities: [
        { key: 'alarm', kind: 2, type: 2, displayName: '报警次数' },
        { key: 'removed', kind: 2, type: 2, displayName: '已删除事件' },
      ] };
      events.next({ logicalDeviceId, values: { alarm: 0, removed: 1 } });
      expect(page.lastEventText).toBe('报警次数: 0, removed: 1');
      state.next({ ...initial, endpoints: initial.endpoints.map(field => field.key === 'alarm'
        ? { ...field, manifestType: 1 } : field) });
      expect(page.lastEventText).toBe('alarm: 0, removed: 1');
      expect(page.lastEvent?.values).toEqual({ alarm: 0, removed: 1 });
    } finally { page.ngOnDestroy(); }
  });

  it('surfaces synchronization failure and retries when the account reconnects', async () => {
    const { page, port } = harness();

    port.connect.mockRejectedValueOnce(new Error('connection lost'));

    page.device = { ...device(), deviceName: logicalDeviceId.replace(/1/g, '2') };

    page.ngOnChanges(changed('device'));
    await vi.waitFor(() => expect(page.error).toBe('设备同步失败'));
    port.connectionState.next('ready');

    await vi.waitFor(() => {
      expect(port.connect).toHaveBeenCalledTimes(3);
      expect(page.error).toBe('');
    });
  });

  it('keeps cached controls visible and read-only, refreshes once and hands off to fresh state', async () => {
    const cached = { ...snapshot(), fromCache: true, stateFresh: false };
    const { page, state, port } = harness(cached, undefined, undefined, false, {
      get: vi.fn().mockRejectedValue(new Error('HTTP_503 /private-path')),
    });
    const read = vi.fn().mockResolvedValue(cached);
    Object.assign(port, { readStoredSnapshot: read });
    page.viewActive = true;
    try {
      await vi.waitFor(() => expect(page.error).toBe('页面布局同步失败'));
      expect(read).toHaveBeenCalledOnce();
      expect(page.showingSavedPanel).toBe(true);
      expect(page.panelCards.length).toBeGreaterThan(0);
      expect(page.panelCards.every(c => !c.controlAvailable)).toBe(true);
      expect(page.offlineHint).not.toMatch(/HTTP|private-path/);
      await page.send(cached.endpoints[0], true);
      expect(port.sendCommand).not.toHaveBeenCalled();
      state.next(snapshot(true));
      await vi.waitFor(() => expect(page.canControl).toBe(true));
      expect(page.showingSavedPanel).toBe(false);
      expect(port.sendCommand).not.toHaveBeenCalled();
    } finally { page.ngOnDestroy(); }
  });

  it('offers retry after four seconds without cancelling a healthy route or replaying commands', async () => {
    vi.useFakeTimers();
    const { page, state, port } = harness(snapshot(), undefined, undefined, false);
    try {
      state.next({ manifestAccepted: false, manifestFingerprint: null, manifestRevision: null,
        stateFresh: false, stateRevision: null, endpoints: [] });
      port.connect.mockImplementationOnce(() => new Promise<void>(() => undefined));
      page.viewActive = true;
      expect(page.waitingForCapabilities).toBe(true);
      await vi.advanceTimersByTimeAsync(4000);
      expect(page.waitingForCapabilities).toBe(false);
      page.retry();
      await vi.advanceTimersByTimeAsync(0);
      expect(port.connect).toHaveBeenCalledTimes(2);
      expect(port.connect.mock.calls[0][1].aborted).toBe(true);
      state.next(snapshot());
      expect(page.canControl).toBe(true);
      expect(port.sendCommand).not.toHaveBeenCalled();
    } finally { page.ngOnDestroy(); vi.useRealTimers(); }
  });

  it.each([401, 403, 410])('retires cached and live console access on a denied initial read (%s)', async httpStatus => {
    const consoles = { get: vi.fn().mockRejectedValue({ httpStatus, message: 'private denial data' }) };
    const { page, state, port } = harness(snapshot(), undefined, undefined, true, consoles);
    try {
      await vi.waitFor(() => expect(page.snapshot.accessInvalidated).toBe(true));
      state.next(snapshot(true));
      page.retry();
      await page.send(snapshot().endpoints[0], true);
      expect(page.layout).toBeUndefined();
      expect(page.canControl || page.canEdit).toBe(false);
      expect(page.offlineHint).toContain('权限');
      expect(page.offlineHint).not.toContain('private');
      expect(port.sendCommand).not.toHaveBeenCalled();
      expect(consoles.get).toHaveBeenCalledOnce();
    } finally { page.ngOnDestroy(); }
  });

  it('rejects delayed console data and further state after losing access on the periodic read', async () => {
    vi.useFakeTimers();
    let finish!: (record: unknown) => void;
    const consoles = { get: vi.fn().mockReturnValueOnce(new Promise(resolve => { finish = resolve; }))
      .mockRejectedValueOnce({ status: 403 }) };
    const { page, state, port } = harness(snapshot(), undefined, undefined, true, consoles);
    try {
      page.device.config.isShared = true;
      page.device.data.canCommand = true;
      await vi.advanceTimersByTimeAsync(4000);
      expect(page.snapshot.accessInvalidated).toBe(true);
      finish({ logicalDeviceId, revision: 9, layout: null, uiConfig: { panelMode: 'custom' },
        capabilities: { canRead: true, canCommand: true, canEditConsole: true } });
      state.next(snapshot(true));
      await vi.advanceTimersByTimeAsync(8000);
      expect(consoles.get).toHaveBeenCalledTimes(2);
      expect(page.layout).toBeUndefined();
      expect(page.device.data.canCommand).toBe(false);
      expect(page.device.config.canEditConsole).toBe(false);
      expect(page.device.config.panelMode).not.toBe('custom');
      expect(port.sendCommand).not.toHaveBeenCalled();
    } finally { page.ngOnDestroy(); vi.useRealTimers(); }
  });

  it('keeps the cached hint across periodic outages and clears only a recovered layout warning', async () => {
    vi.useFakeTimers();
    const offline = { status: 0, message: 'HTTP error /private/path' };
    const fresh = { logicalDeviceId, revision: 1, layout: null, uiConfig: {},
      capabilities: { canRead: true, canCommand: true, canEditConsole: true } };
    const consoles = { get: vi.fn().mockRejectedValueOnce(offline).mockRejectedValueOnce(offline)
      .mockResolvedValueOnce(fresh).mockRejectedValueOnce(offline).mockResolvedValue(fresh) };
    const { page, port } = harness({ ...snapshot(), fromCache: true, stateFresh: false }, undefined, undefined, true, consoles);
    try {
      await vi.advanceTimersByTimeAsync(4000);
      expect(consoles.get).toHaveBeenCalledTimes(2);
      expect(page.offlineHint).toContain('仅供查看');
      expect(page.offlineHint).not.toMatch(/权限|配置|private|HTTP/);
      expect(page.canControl).toBe(false);
      await vi.advanceTimersByTimeAsync(4000);
      expect(page.error).toBe('');
      expect(page.canControl).toBe(false);
      page.error = '操作结果尚未确认';
      await vi.advanceTimersByTimeAsync(8000);
      expect(page.error).toBe('操作结果尚未确认');
      expect(consoles.get).toHaveBeenCalledTimes(5);
      expect(port.sendCommand).not.toHaveBeenCalled();
    } finally { page.ngOnDestroy(); vi.useRealTimers(); }
  });

  function pendingOwnerPreview() {
    const context = previewContext();
    const cached = { ...snapshot(), fromCache: true, stateFresh: false };
    const source = (revision: number, title: string) => {
      const layout = generateDefaultPageLayout(cached);
      layout.widgets[0].title = title;
      return { logicalDeviceId, revision, layout, uiConfig: { panelMode: 'normal' },
        capabilities: { canRead: true, canEditConsole: true, canCommand: true } };
    };
    const previous = source(3, '上次的灯');
    installConsole(context.owner, previous as never);
    context.previews.remember(context.owner, context.host as never, cached, previous.revision, previous.layout);
    let resolve!: (record: unknown) => void, reject!: (error: unknown) => void;
    const get = vi.fn().mockReturnValueOnce(new Promise((done, fail) => { resolve = done; reject = fail; }));
    const target = harness(cached, undefined, undefined, true, { get }, context);
    return { ...target, context, cached, source, get, resolve, reject };
  }

  it('paints only the verified session layout while the first console read is pending', async () => {
    vi.useFakeTimers();
    const { page, context, cached, state, source, get, port, resolve } = pendingOwnerPreview();
    try {
      expect(get).toHaveBeenCalledExactlyOnceWith(logicalDeviceId);
      expect(page.layout?.widgets[0].title).toBe('上次的灯');
      expect(page.offlineHint).toContain('仅供查看');
      state.next({ ...cached });
      context.host.sessionChanges.next(); // Token renewal, same owner and session.
      await vi.advanceTimersByTimeAsync(0);
      expect(page.layout?.widgets[0].title).toBe('上次的灯');
      expect(page.panelCards.length).toBeGreaterThan(0);
      expect(page.panelCards.every(card => !card.controlAvailable)).toBe(true);
      expect(page.canControl || page.beginPanelEdit()).toBe(false);
      await page.send(cached.endpoints[0], true);
      expect(port.sendCommand).not.toHaveBeenCalled();
      resolve(source(4, '新布局'));
      await vi.advanceTimersByTimeAsync(0);
      expect(page.layout?.widgets[0].title).toBe('新布局');
      expect(installedConsoleRevision(context.owner)).toBe(4);
      expect(page.canControl).toBe(false);
      expect(get).toHaveBeenCalledOnce();
    } finally { page.ngOnDestroy(); context.previews.ngOnDestroy(); vi.useRealTimers(); }
  });

  it.each(['logout', 'account', 'revocation', 'denial'] as const)(
    'retires the opening preview on %s and ignores the old response', async reason => {
      vi.useFakeTimers();
      const { page, context, state, port, get, source, resolve } = pendingOwnerPreview();
      try {
        expect(page.layout?.widgets[0].title).toBe('上次的灯');
        if (reason === 'denial') {
          get.mockRejectedValueOnce({ httpStatus: 403 });
          await vi.advanceTimersByTimeAsync(4000);
        } else if (reason === 'revocation') {
          state.next({ accessInvalidated: true, manifestAccepted: false, manifestFingerprint: null,
            manifestRevision: null, stateRevision: null, stateFresh: false, endpoints: [] });
        } else {
          if (reason === 'logout') context.host.authenticated = false;
          else context.host.sessionVersion++;
          context.host.sessionChanges.next();
        }
        expect(page.snapshot.accessInvalidated).toBe(true);
        expect(page.layout).toBeUndefined();
        expect(page.panelCards).toEqual([]);
        resolve(source(5, '迟到的旧布局'));
        state.next(snapshot(true));
        await vi.advanceTimersByTimeAsync(4000);
        expect(page.layout).toBeUndefined();
        expect(page.canControl || page.beginPanelEdit()).toBe(false);
        expect(installedConsoleRevision(context.owner)).toBe(3);
        expect(port.sendCommand).not.toHaveBeenCalled();
        expect(get).toHaveBeenCalledTimes(reason === 'denial' ? 2 : 1);
      } finally { page.ngOnDestroy(); context.previews.ngOnDestroy(); vi.useRealTimers(); }
    },
  );

  it('drops an opening preview on a changed manifest and ignores the old in-flight layout', async () => {
    vi.useFakeTimers();
    const { page, state, cached, get, source, context, resolve } = pendingOwnerPreview();
    try {
      expect(page.layout?.widgets[0].title).toBe('上次的灯');
      get.mockReturnValueOnce(new Promise(() => undefined));
      state.next({ ...cached, manifestRevision: 3, manifestFingerprint: 'ab'.repeat(32) });
      expect(get).toHaveBeenCalledTimes(2);
      expect(page.layout?.widgets[0].title).not.toBe('上次的灯');
      resolve(source(5, '迟到的旧布局'));
      await vi.advanceTimersByTimeAsync(0);
      expect(page.layout?.widgets[0].title).not.toBe('迟到的旧布局');
      expect(installedConsoleRevision(context.owner)).toBe(3);
      expect(page.canControl || page.beginPanelEdit()).toBe(false);
    } finally { page.ngOnDestroy(); context.previews.ngOnDestroy(); vi.useRealTimers(); }
  });

  it('uses a cold owner drawing only for display and lets the next server layout win regardless of revision', async () => {
    vi.useFakeTimers();
    const cached = { ...snapshot(), fromCache: true, stateFresh: false };
    const drawing = generateDefaultPageLayout(cached);
    drawing.revision = 10;
    drawing.widgets[0].title = '上次的灯';
    const synced = generateDefaultPageLayout(cached);
    synced.widgets[0].title = '已同步的灯';
    const get = vi.fn().mockRejectedValueOnce({ httpStatus: 503 }).mockResolvedValue({
      logicalDeviceId, revision: 1, layout: synced, uiConfig: { panelMode: 'normal' },
      capabilities: { canRead: true, canEditConsole: true, canCommand: true },
    });
    const context = previewContext(drawing);
    const { page, port } = harness(cached, undefined, undefined, true, { get }, context);
    try {
      expect(page.layout?.widgets[0].title).not.toBe('上次的灯'); // Persistent drawing still requires an outage.
      await vi.advanceTimersByTimeAsync(0);
      expect(page.layout?.widgets[0].title).toBe('上次的灯');
      expect(installedConsoleRevision(context.owner)).toBeUndefined();
      expect(page.canControl).toBe(false);
      expect(page.beginPanelEdit()).toBe(false);
      expect(page.panelCards.every(card => !card.controlAvailable)).toBe(true);
      expect(port.sendCommand).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(4000);
      expect(page.layout?.widgets[0].title).toBe('已同步的灯');
      expect(installedConsoleRevision(context.owner)).toBe(1);
    } finally { page.ngOnDestroy(); vi.useRealTimers(); }
  });

  it('reopens the last verified owner layout read-only on a temporary outage and replaces it after sync', async () => {
    vi.useFakeTimers();
    const cached = { ...snapshot(), fromCache: true, stateFresh: false };
    const source = (revision: number, title: string) => {
      const layout = generateDefaultPageLayout(cached);
      layout.revision = revision;
      layout.widgets[0].title = title;
      return { logicalDeviceId, revision, layout, uiConfig: { panelMode: 'normal' },
        capabilities: { canRead: true, canEditConsole: true, canCommand: true } };
    };
    const get = vi.fn().mockResolvedValueOnce(source(3, '客厅灯'))
      .mockRejectedValueOnce({ httpStatus: 503 }).mockResolvedValueOnce(source(2, '陈旧布局'))
      .mockResolvedValue(source(4, '门厅灯'));
    const context = previewContext();
    const first = harness(cached, undefined, undefined, true, { get }, context);
    await vi.advanceTimersByTimeAsync(0);
    expect(first.page.layout?.widgets[0].title).toBe('客厅灯');
    first.page.ngOnDestroy();
    const { page, port } = harness(cached, undefined, undefined, true, { get }, context);
    try {
      expect(page.layout?.widgets[0].title).toBe('客厅灯');
      await vi.advanceTimersByTimeAsync(0);
      expect(page.layout?.widgets[0].title).toBe('客厅灯');
      expect(page.offlineHint).toContain('上次');
      expect(page.canControl).toBe(false);
      expect(page.beginPanelEdit()).toBe(false);
      expect(page.panelCards.every(card => !card.controlAvailable)).toBe(true);
      expect(port.sendCommand).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(4000);
      expect(page.layout?.widgets[0].title).toBe('客厅灯');
      expect(page.beginPanelEdit()).toBe(false);
      await vi.advanceTimersByTimeAsync(4000);
      expect(page.layout?.widgets[0].title).toBe('门厅灯');
      expect(page.offlineHint).not.toContain('上次');
    } finally { page.ngOnDestroy(); vi.useRealTimers(); }
  });

  it.each(['role', 'revoked', 'removed', 'logout', 'session', 'account', 'fingerprint', 'version', 'new layout', 'html'])(
    'never revives a prior owner layout on %s', change => {
      const { owner, host, previews, grant, changes } = previewContext();
      const current = snapshot();
      const layout = generateDefaultPageLayout(current);
      const source = { logicalDeviceId, revision: 3, layout, uiConfig: { panelMode: 'normal' },
        capabilities: { canRead: true, canEditConsole: true, canCommand: true } };
      installConsole(owner, source as never);
      previews.remember(owner, host as never, current, 3, layout);
      expect(previews.read(owner, host as never, current)?.layout.widgets).toHaveLength(layout.widgets.length);
      switch (change) {
        case 'role': owner.config.isShared = true; break;
        case 'revoked': grant.allowed = false; break;
        case 'removed': changes.next({ id: logicalDeviceId, invalidated: true }); break;
        case 'logout': host.authenticated = false; break;
        case 'session': host.sessionVersion++; break;
        case 'account': grant.scope = {}; break;
        case 'fingerprint': current.manifestFingerprint = 'ff'.repeat(32); break;
        case 'version': current.manifestRevision = 5; break;
        case 'new layout': installConsole(owner, { ...source, revision: 4 } as never); break;
        case 'html': owner.config.panelMode = 'custom'; break;
      }
      expect(previews.read(owner, host as never, current)).toBeUndefined();
      previews.ngOnDestroy();
    },
  );

  it('keeps an offline preview after temporary console failure without exposing diagnostics', async () => {
    const consoles = { get: vi.fn().mockRejectedValue({ httpStatus: 503, message: 'private diagnostic' }) };
    const { page, port } = harness({ ...snapshot(), fromCache: true, stateFresh: false }, undefined, undefined, true, consoles);
    try {
      await vi.waitFor(() => expect(page.error).toBe('页面布局同步失败'));
      expect(page.snapshot.accessInvalidated).not.toBe(true);
      expect(page.showingSavedPanel).toBe(true);
      expect(page.offlineHint).not.toContain('private');
      expect(page.offlineHint).toContain('默认布局');
      expect(page.canControl).toBe(false);
      expect(port.sendCommand).not.toHaveBeenCalled();
    } finally { page.ngOnDestroy(); }
  });

  it('drops cached panels, pending layout results and events on access loss', async () => {
    let complete!: (record: unknown) => void;
    const { page, state, port, events } = harness(snapshot(), { get: () => new Promise(resolve => { complete = resolve; }) });
    const field = snapshot().endpoints[0];
    try {
      await vi.waitFor(() => expect(page.canControl).toBe(true));
      state.next({ accessInvalidated: true, manifestAccepted: false, manifestFingerprint: null,
        manifestRevision: null, stateFresh: false, stateRevision: null, endpoints: [] });
      complete(null);
      events.next({ logicalDeviceId, values: { secret: 1 } });
      await page.send(field, true);
      expect(page.layout).toBeUndefined();
      expect(page.lastEvent).toBeUndefined();
      expect(page.panelCards).toEqual([]);
      expect(page.canControl).toBe(false);
      expect(page.canEdit).toBe(false);
      expect(port.sendCommand).not.toHaveBeenCalled();
    } finally { page.ngOnDestroy(); }
  });

  it('detaches page subscriptions without stopping the shared account connection', () => {
    const { page, state, events } = harness();

    page.ngOnDestroy();
    expect(state.observed).toBe(false);
    expect(events.observed).toBe(false);
  });

  it('retries a stopped BLE session only within the visible foreground budget', async () => {
    vi.useFakeTimers();

    try {
      const { page, port, connectivity } = harness();

      await Promise.resolve();
      port.connect.mockClear();

      connectivity.next({
        ...connectivity.value,
        bleState: 'stopped',
      });

      await vi.advanceTimersByTimeAsync(1000);
      expect(port.connect).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(2500);
      expect(port.connect).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(5000);
      expect(port.connect).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(port.connect).toHaveBeenCalledTimes(3);

      page.viewActive = false;

      page.ngOnChanges(changed('viewActive'));

      page.viewActive = true;

      page.ngOnChanges(changed('viewActive'));
      await vi.advanceTimersByTimeAsync(1000);
      expect(port.connect).toHaveBeenCalledTimes(5);
      page.ngOnDestroy();
    } finally {
      vi.useRealTimers();
    }
  });

  it('connects a nearby BLE device within the same bounded foreground budget', async () => {
    vi.useFakeTimers();

    try {
      const { page, port, connectivity } = harness();

      await Promise.resolve();
      port.connect.mockClear();
      connectivity.next({ ...connectivity.value, bleState: 'nearby' });
      await vi.advanceTimersByTimeAsync(1000);
      expect(port.connect).toHaveBeenCalledTimes(1);
      page.ngOnDestroy();
    } finally {
      vi.useRealTimers();
    }
  });

  it('waits for gateway route release before retrying Direct BLE', async () => {
    vi.useFakeTimers();

    try {
      const { page, port, connectivity } = harness();

      await Promise.resolve();
      port.connect.mockClear();

      connectivity.next({
        ...connectivity.value,
        directConnectAllowed: false,
        bleState: 'nearby',
      });

      await vi.advanceTimersByTimeAsync(30_000);
      expect(port.connect).not.toHaveBeenCalled();

      connectivity.next({
        ...connectivity.value,
        directConnectAllowed: true,
      });

      await vi.advanceTimersByTimeAsync(1000);
      expect(port.connect).toHaveBeenCalledOnce();
      page.ngOnDestroy();
    } finally {
      vi.useRealTimers();
    }
  });

  it('starts a fresh reconnect budget when Bluetooth is enabled again', async () => {
    vi.useFakeTimers();

    try {
      const { page, port, connectivity } = harness();

      await Promise.resolve();
      port.connect.mockClear();

      connectivity.next({
        ...connectivity.value,
        bleAdapterEnabled: false,
        bleState: 'stopped',
      });

      await vi.advanceTimersByTimeAsync(30_000);
      expect(port.connect).not.toHaveBeenCalled();
      connectivity.next({ ...connectivity.value, bleAdapterEnabled: true });
      await vi.advanceTimersByTimeAsync(1000);
      expect(port.connect).toHaveBeenCalledOnce();
      page.ngOnDestroy();
    } finally {
      vi.useRealTimers();
    }
  });

  it('cancels a pending BLE reconnect when the page leaves or the session recovers', async () => {
    vi.useFakeTimers();

    try {
      const { page, port, connectivity } = harness();

      await Promise.resolve();
      port.connect.mockClear();
      connectivity.next({ ...connectivity.value, bleState: 'stopped' });

      page.viewActive = false;

      page.ngOnChanges(changed('viewActive'));
      await vi.advanceTimersByTimeAsync(10_000);
      expect(port.connect).not.toHaveBeenCalled();

      page.viewActive = true;

      page.ngOnChanges(changed('viewActive'));
      connectivity.next({ ...connectivity.value, bleState: 'ready' });

      await vi.advanceTimersByTimeAsync(10_000);
      expect(port.connect).toHaveBeenCalledTimes(1);
      page.ngOnDestroy();
    } finally {
      vi.useRealTimers();
    }
  });

  it('pauses BLE reconnect while backgrounded and starts a fresh foreground budget', async () => {
    vi.useFakeTimers();

    try {
      const { page, port, appActive, connectivity } = harness();

      await Promise.resolve();
      port.connect.mockClear();
      connectivity.next({ ...connectivity.value, bleState: 'stopped' });
      appActive.next(false);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(port.connect).not.toHaveBeenCalled();
      appActive.next(true);
      await Promise.resolve();
      expect(port.connect).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1000);
      expect(port.connect).toHaveBeenCalledTimes(2);
      page.ngOnDestroy();
    } finally {
      vi.useRealTimers();
    }
  });

  it('opens realtime fields only while the page is visible and releases the lease', async () => {
    const realtime = snapshot();

    realtime.endpoints.push(endpoint({
      id: 5,
      key: 'temperature',
      valueType: 'number',
      value: 20,
      writable: false,
      telemetryMinimumIntervalMs: 250,
    }));

    const { page, port, appActive, telemetry, telemetryLease } = harness(realtime);

    await vi.waitFor(() => expect(port.openTelemetry).toHaveBeenCalledWith(
      logicalDeviceId,
      ['temperature'],
      1000,
    ));

    telemetry.next({
      active: true,
      source: 'cloud',
      streamId: 1,
      epoch: 1,
      effectiveIntervalMs: 1000,
      sampleSequence: 1,
      sampleMonotonicMs: 100,
      receivedAtMs: Date.now(),
      receivedMonotonicMs: performance.now(),
      missedSamples: 0,
      values: { temperature: 21.5 },
    });

    const field = page.snapshot.endpoints.find(candidate => candidate.key === 'temperature')!;

    expect(page.value(field)).toBe(21.5);

    page.viewActive = false;

    page.ngOnChanges(changed('viewActive'));
    await vi.waitFor(() => expect(telemetryLease.setVisible).toHaveBeenCalledWith(false));
    expect(page.value(field)).toBe(20);
    appActive.next(false);
    appActive.next(true);
    expect(telemetryLease.setVisible.mock.calls.some(call => call[0] === true)).toBe(false);

    page.viewActive = true;

    page.ngOnChanges(changed('viewActive'));
    await vi.waitFor(() => expect(telemetryLease.setVisible).toHaveBeenCalledWith(true));
    appActive.next(false);
    await vi.waitFor(() => expect(telemetryLease.setVisible).toHaveBeenLastCalledWith(false));
    appActive.next(true);
    await vi.waitFor(() => expect(telemetryLease.setVisible).toHaveBeenLastCalledWith(true));
    port.connectionState.next('retrying');
    await vi.waitFor(() => expect(telemetryLease.close).toHaveBeenCalledOnce());
    port.connectionState.next('ready');
    await vi.waitFor(() => expect(port.openTelemetry).toHaveBeenCalledTimes(2));
    page.ngOnDestroy();
    expect(telemetryLease.close).toHaveBeenCalledTimes(2);
    expect(telemetry.observed).toBe(false);
  });

  it('closes an in-flight open when the page leaves and opens a fresh lease on return', async () => {
    const realtime = snapshot();

    realtime.endpoints.push(endpoint({
      id: 5,
      key: 'temperature',
      valueType: 'number',
      writable: false,
      telemetryMinimumIntervalMs: 1000,
    }));

    let resolveOpen!: (lease: DeviceUiTelemetryLease) => void;
    const pendingOpen = new Promise<DeviceUiTelemetryLease>(resolve => resolveOpen = resolve);
    const result = harness(realtime, undefined, () => pendingOpen);

    await vi.waitFor(() => expect(result.port.openTelemetry).toHaveBeenCalledOnce());

    result.page.viewActive = false;

    result.page.ngOnChanges(changed('viewActive'));
    resolveOpen(result.telemetryLease);
    await vi.waitFor(() => expect(result.telemetryLease.close).toHaveBeenCalledOnce());

    result.page.viewActive = true;

    result.page.ngOnChanges(changed('viewActive'));
    await vi.waitFor(() => expect(result.port.openTelemetry).toHaveBeenCalledTimes(2));
    result.page.ngOnDestroy();
  });

  it('replaces realtime and clears its curve when the carrier changes ready to ready', async () => {
    const realtime = snapshot();
    realtime.endpoints.push(endpoint({ id: 5, key: 'temperature', valueType: 'number', value: 20,
      writable: false, telemetryMinimumIntervalMs: 1000 }));
    const { page, port, connectivity, telemetry, telemetryLease } = harness(realtime);
    try {
      await vi.waitFor(() => expect(telemetryLease.subscribe).toHaveBeenCalledOnce());
      const field = page.snapshot.endpoints.find(candidate => candidate.key === 'temperature')!;
      telemetry.next({ ...telemetry.value, source: 'ble', sampleSequence: 1,
        receivedMonotonicMs: performance.now(), values: { temperature: 22 } });
      expect(page.value(field)).toBe(22); expect(page.telemetryField(field)?.points).toHaveLength(1);
      // Only connectivity changes; watchConnection remains ready throughout.
      connectivity.next({ ...connectivity.value, activeTransport: 'cloud', bleState: 'stopped' });
      expect(telemetryLease.close).toHaveBeenCalledOnce(); expect(page.value(field)).toBe(20);
      expect(page.telemetryField(field)).toBeUndefined();
      telemetry.next({ ...telemetry.value, source: 'cloud', epoch: 2, sampleSequence: undefined, values: {} });
      await vi.waitFor(() => expect(port.openTelemetry).toHaveBeenCalledTimes(2));
      await vi.waitFor(() => expect(telemetryLease.subscribe).toHaveBeenCalledTimes(2));
      expect(page.telemetryField(field)?.status).toBe('waiting');
      expect(page.telemetryField(field)?.points).toHaveLength(0);
      expect(page.telemetrySummary).toContain('云端 MQTT');
      connectivity.next({ ...connectivity.value });
      expect(port.openTelemetry).toHaveBeenCalledTimes(2);
      // A verified LAN promotion owns a different realtime carrier too.
      connectivity.next({ ...connectivity.value, activeTransport: 'lan' });
      expect(telemetryLease.close).toHaveBeenCalledTimes(2);
      expect(page.telemetryField(field)).toBeUndefined();
      telemetry.next({ ...telemetry.value, source: 'lan', epoch: 3, sampleSequence: undefined, values: {} });
      await vi.waitFor(() => expect(port.openTelemetry).toHaveBeenCalledTimes(3));
      await vi.waitFor(() => expect(telemetryLease.subscribe).toHaveBeenCalledTimes(3));
      expect(page.telemetrySummary).toContain('局域网');
      expect(page.telemetryField(field)?.points).toHaveLength(0);
      connectivity.next({ ...connectivity.value });
      expect(port.openTelemetry).toHaveBeenCalledTimes(3);
    } finally { page.ngOnDestroy(); }
  });

  it('closes a late old-carrier Open without admitting its values to the new carrier', async () => {
    const realtime = snapshot();
    realtime.endpoints.push(endpoint({ id: 5, key: 'temperature', valueType: 'number', value: 20,
      writable: false, telemetryMinimumIntervalMs: 1000 }));
    let finish!: (lease: DeviceUiTelemetryLease) => void;
    const pending = new Promise<DeviceUiTelemetryLease>(resolve => { finish = resolve; });
    const old = { snapshot: {} as DeviceUiTelemetrySnapshot, subscribe: vi.fn(),
      setVisible: vi.fn(), close: vi.fn(async () => undefined) };
    const { page, port, connectivity, telemetryLease } = harness(realtime, undefined, () => pending);
    try {
      await vi.waitFor(() => expect(port.openTelemetry).toHaveBeenCalledOnce());
      port.openTelemetry.mockResolvedValueOnce(telemetryLease);
      connectivity.next({ ...connectivity.value, activeTransport: 'cloud', bleState: 'stopped' });
      await vi.waitFor(() => expect(telemetryLease.subscribe).toHaveBeenCalledOnce());
      finish(old); await vi.waitFor(() => expect(old.close).toHaveBeenCalledOnce());
      expect(old.subscribe).not.toHaveBeenCalled();
      expect(page.telemetrySummary).toContain('云端 MQTT');
    } finally { finish(old); page.ngOnDestroy(); }
  });

  it('shows an explicit unsupported Direct realtime error without disabling ordinary controls', async () => {
    const realtime = snapshot();
    realtime.endpoints.push(endpoint({ id: 5, key: 'temperature', valueType: 'number', value: 20,
      writable: false, telemetryMinimumIntervalMs: 1000 }));
    const { page, port } = harness(realtime, undefined, async () => {
      throw Error('DIRECT_TELEMETRY_NOT_SUPPORTED');
    });
    try {
      await vi.waitFor(() => expect(page.telemetryError).toBe('此设备固件暂不支持本地实时数据'));
      expect(page.accountState).toBe('ready'); expect(page.error).toBe('');
      expect(port.disconnect).not.toHaveBeenCalled();
    } finally { page.ngOnDestroy(); }
  });

  it('shows the confirmed cloud interval and ages samples without a new message', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    let now = 100;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
    const realtime = snapshot();
    realtime.endpoints.push(endpoint({ id: 5, key: 'temperature', valueType: 'number', value: 20,
      writable: false, telemetryMinimumIntervalMs: 1000 }));
    const { page, telemetry, telemetryLease } = harness(realtime);
    try {
      await vi.waitFor(() => expect(telemetryLease.subscribe).toHaveBeenCalledOnce());
      const field = page.snapshot.endpoints.find(candidate => candidate.key === 'temperature')!;
      expect(page.telemetryField(field)?.status).toBe('waiting');
      expect(page.value(field)).toBe(20);
      telemetry.next({ ...telemetry.value, effectiveIntervalMs: 2000, sampleSequence: 1,
        receivedMonotonicMs: now, receivedAtMs: Date.now(), sampleMonotonicMs: 99,
        values: { temperature: 22 } });
      expect(page.telemetrySummary).toBe('云端 MQTT · 实际 2 秒/次');
      expect(page.telemetryField(field)?.points).toHaveLength(1);
      now += 6000;
      await vi.advanceTimersByTimeAsync(1000);
      expect(page.telemetryField(field)?.status).toBe('stale');
      expect(page.telemetryFreshness(page.telemetryField(field)!)).toContain('数据陈旧');
      // A status/renew update can change the interval, but is not a new sample.
      telemetry.next({ ...telemetry.value, effectiveIntervalMs: 1000 });
      expect(page.telemetryField(field)?.ageMs).toBe(6000);
      expect(page.telemetryField(field)?.points).toHaveLength(1);
    } finally {
      page.ngOnDestroy();
      clock.mockRestore();
      vi.useRealTimers();
    }
  });

  it('clears realtime values and its clock immediately on background and ignores late samples', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const realtime = snapshot();
    realtime.endpoints.push(endpoint({ id: 5, key: 'temperature', valueType: 'number', value: 20,
      writable: false, telemetryMinimumIntervalMs: 1000 }));
    const { page, telemetry, telemetryLease, appActive } = harness(realtime);
    try {
      await vi.waitFor(() => expect(telemetryLease.subscribe).toHaveBeenCalledOnce());
      const field = page.snapshot.endpoints.find(candidate => candidate.key === 'temperature')!;
      telemetry.next({ ...telemetry.value, sampleSequence: 1, receivedMonotonicMs: performance.now(),
        values: { temperature: 22 } });
      expect(page.value(field)).toBe(22);
      expect(vi.getTimerCount()).toBe(1);
      appActive.next(false);
      expect(page.value(field)).toBe(20);
      expect(page.telemetryActive).toBe(false);
      expect(page.telemetryField(field)).toBeUndefined();
      expect(vi.getTimerCount()).toBe(0);
      telemetry.next({ ...telemetry.value, active: true, sampleSequence: 2,
        receivedMonotonicMs: performance.now(), values: { temperature: 99 } });
      expect(page.value(field)).toBe(20);
      expect(vi.getTimerCount()).toBe(0);
      appActive.next(true);
      await vi.waitFor(() => expect(telemetryLease.setVisible).toHaveBeenLastCalledWith(true));
      expect(page.telemetryField(field)?.status).toBe('waiting');
      expect(page.telemetryField(field)?.points).toHaveLength(0);
    } finally {
      page.ngOnDestroy();
      vi.useRealTimers();
    }
  });

  it.each(['page', 'renewed inventory'] as const)(
    'keeps an editor save when an earlier poll arrives late on the %s', async wrapper => {
      vi.useFakeTimers();
      let finish!: (value: unknown) => void;
      const normal = { logicalDeviceId, revision: 1, layout: null, uiConfig: { panelMode: 'normal' },
        capabilities: { canRead: true, canEditConsole: true, canCommand: true } };
      const latest = { ...normal, revision: 3, uiConfig: { panelMode: 'custom', hiddenEndpointKeys: ['power'] } };
      const get = vi.fn().mockResolvedValueOnce(normal)
        .mockReturnValueOnce(new Promise(resolve => { finish = resolve; })).mockResolvedValue(latest);
      const { page, port } = harness(snapshot(), undefined, undefined, true, { get });
      try {
        await vi.advanceTimersByTimeAsync(4000);
        expect(get).toHaveBeenCalledTimes(2);
        // Inventory refresh keeps the config object shared with the active panel.
        const editor = wrapper === 'page' ? page.device : { ...page.device, data: { ...page.device.data } };
        page.viewActive = false;
        installConsole(editor, latest as never);
        page.viewActive = true;
        finish({ ...normal, revision: 2 });
        await vi.advanceTimersByTimeAsync(0);
        expect(page.customMode).toBe(true);
        expect(page.device.config.hiddenEndpointKeys).toEqual(['power']);
        expect(installedConsoleRevision(page.device)).toBe(3);
        expect(page.error).toBe('');
        await vi.advanceTimersByTimeAsync(4000);
        expect(get).toHaveBeenCalledTimes(3);
        expect(page.customMode).toBe(true);
        expect(port.sendCommand).not.toHaveBeenCalled();
      } finally { page.ngOnDestroy(); vi.useRealTimers(); }
    },
  );

  it('owns console polling only while a cloud console is visible in the foreground', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const { page, appActive } = harness();
    try {
      await vi.waitFor(() => expect(page.canControl).toBe(true));
      expect(vi.getTimerCount()).toBe(0);
      page.device.config.mode = 'bbp2';
      page.device.cloudEnabled = true;
      page.ngOnChanges(changed('device'));
      expect(vi.getTimerCount()).toBe(1);
      page.viewActive = false;
      expect(vi.getTimerCount()).toBe(0);
      page.viewActive = true;
      expect(vi.getTimerCount()).toBe(1);
      appActive.next(false);
      expect(vi.getTimerCount()).toBe(0);
      appActive.next(true);
      expect(vi.getTimerCount()).toBe(1);
      page.device.cloudEnabled = false;
      page.ngOnChanges(changed('device'));
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      page.ngOnDestroy();
      expect(vi.getTimerCount()).toBe(0);
      vi.useRealTimers();
    }
  });

  it('keeps a stale cloud layout as a migration preview until the user accepts it', async () => {
    const current = snapshot();

    const oldSnapshot = {
      ...current,
      manifestRevision: 1,
      manifestFingerprint: '11'.repeat(32),
      endpoints: [current.endpoints[0]],
    };

    const oldLayout = { ...generateDefaultPageLayout(oldSnapshot), revision: 4 };

    const get = vi.fn().mockResolvedValue({
      logicalDeviceId,
      revision: 4,
      manifestFingerprint: oldLayout.manifestFingerprint,
      layout: oldLayout,
      createdAt: 1000,
      updatedAt: 1001,
    });

    const saveCandidate = vi.fn(async (_id, candidate) => ({
      logicalDeviceId,
      revision: 5,
      manifestFingerprint: candidate.manifestFingerprint,
      layout: { ...candidate, revision: 5 },
      createdAt: 1000,
      updatedAt: 1002,
    }));

    const { page } = harness(current, { get, saveCandidate });

    await vi.waitFor(() => expect(page.layoutStale).toBeDefined());

    expect(page.layout?.widgets.map(widget => widget.endpointKey))
      .toEqual(['power', 'level', 'label', 'restart']);

    expect(page.layoutStaleText).toContain('3 个能力待加入');
    await page.updateLayout();

    expect(saveCandidate).toHaveBeenCalledWith(
      logicalDeviceId,
      expect.objectContaining({ manifestFingerprint: current.manifestFingerprint }),
      current.endpoints,
      4,
    );

    expect(page.layoutStale).toBeUndefined();
    expect(page.layout?.revision).toBe(5);
  });

  it('uses the read aggregate Console token for layout migration and passes the actual result to inline editing', async () => {
    const current = snapshot(), old = { ...current, manifestFingerprint: '11'.repeat(32), endpoints: [current.endpoints[0]] };
    const oldLayout = { ...generateDefaultPageLayout(old), revision: 4 };
    const source = { logicalDeviceId, name: '测试', deviceType: 'WiFi', revision: 101, layout: oldLayout,
      uiConfig: {}, defaultMode: 'normal', availableModes: ['normal'],
      capabilities: { canRead: true, canCommand: true, commandEndpointKeys: null, canEditConsole: true, canManageSharing: true } };
    const consoles = { get: vi.fn(async () => source), save: vi.fn(async (_id, change) => ({ ...source,
      revision: 103, layout: { ...change.layout, revision: 5 } })) };
    const { page } = harness(current, undefined, undefined, true, consoles);
    try {
      await vi.waitFor(() => expect(page.layoutStale).toBeDefined()); await page.updateLayout();
      expect(consoles.save).toHaveBeenCalledExactlyOnceWith(logicalDeviceId,
        { layout: expect.objectContaining({ manifestFingerprint: current.manifestFingerprint }) }, 101);
      expect(consoles.get).toHaveBeenCalledOnce(); expect(page.layout?.revision).toBe(5);
      expect(page.beginPanelEdit()).toBe(true); expect(page.panelEditSession?.consoleRevision).toBe(103);
    } finally { page.ngOnDestroy(); }
  });

  it('does not use polling to rebase a Console migration conflict; only explicit retry reads again', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const current = snapshot(), old = { ...current, manifestFingerprint: '11'.repeat(32), endpoints: [current.endpoints[0]] };
    const source = { logicalDeviceId, name: '测试', deviceType: 'WiFi', revision: 101,
      layout: { ...generateDefaultPageLayout(old), revision: 4 }, uiConfig: {}, defaultMode: 'normal', availableModes: ['normal'],
      capabilities: { canRead: true, canCommand: true, commandEndpointKeys: null, canEditConsole: true, canManageSharing: true } };
    const consoles = { get: vi.fn(async () => source), save: vi.fn(async () => { throw { code: 'DEVICE_CONSOLE_CONFLICT' }; }) };
    const { page } = harness(current, undefined, undefined, true, consoles);
    try {
      await vi.waitFor(() => expect(page.layoutStale).toBeDefined()); await page.updateLayout();
      expect(page.error).toContain('重新读取后确认'); await page.updateLayout();
      await vi.advanceTimersByTimeAsync(5000);
      expect(consoles.save).toHaveBeenCalledOnce(); expect(consoles.get).toHaveBeenCalledOnce();
      page.retry(); await vi.waitFor(() => expect(consoles.get).toHaveBeenCalledTimes(2));
      expect(consoles.save).toHaveBeenCalledOnce();
    } finally { page.ngOnDestroy(); vi.useRealTimers(); }
  });
});
