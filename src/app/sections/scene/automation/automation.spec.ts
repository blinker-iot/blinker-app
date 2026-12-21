import '@angular/compiler';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { AlertController } from '@ionic/angular';
import { provideIonicAngular } from '@ionic/angular/standalone';
import { Subject } from 'rxjs';
import { AutomationService } from './automation.service';
import { AutomationPage } from './automation.page';
import { routes } from '../../../app.routes';
import { automationCapabilityGuidance, automationChoices, automationChoiceValue, automationConditionText, automationDeviceName, automationErrorText, automationExecutionText, automationRangeError, automationRuleStatus } from './automation.models';
import { AutomationDetail, AutomationIntent, AutomationRule, automationIntent } from '../../../core/device-v2/automation/contract';
import { AutomationApi, AutomationClient } from '../../../core/device-v2/automation/client';
import { GatewayHttpError } from '../../../core/model/response.model';
import { API } from '../../../configs/api.config';
const manifest = { revision: 1, fingerprint: 'ab'.repeat(32), fields: [
  { id: 1, key: 'power', kind: 0, type: 0, access: 7 }, { id: 2, key: 'button', kind: 1, type: 0, access: 7 },
  { id: 3, key: 'readOnly', kind: 0, type: 0, access: 1 }, { id: 4, key: 'value', kind: 0, type: 2, access: 7 }] };
const endpoint = { deviceId: 'source', key: 'power', fingerprint: manifest.fingerprint, valueType: 'boolean' as const };
const detail: AutomationDetail = { rule: { ruleId: 'rule', definitionRevision: 1, source: endpoint,
  target: { ...endpoint, deviceId: 'target', value: true }, enabled: false, condition: 'rising-boolean', policyVersion: 1,
  status: 'disabled', targetOutcomeUnknown: false, retiredAtMs: null, updatedAtMs: 1 }, recentExecutions: [] };
function setup() {
  const data = { auth: { uuid: 'owner' }, sessionEpoch: 1, authDataChanged: new Subject<void>(), device: { dict: {
    source: { deviceType: 'diy', config: { mode: 'bbp2', customName: 'Source' } },
    target: { deviceType: 'diy', config: { mode: 'bbp2', customName: 'Target' } } } } };
  const client = { list: vi.fn(async (_retired: boolean, _after: string | undefined, _signal: AbortSignal) => ({ rules: [detail.rule], nextAfter: null })),
    pending: vi.fn(async () => [] as any[]), get: vi.fn(async () => detail), submit: vi.fn(async (_intent: any, _signal: AbortSignal) => detail),
    recover: vi.fn(async () => ({ detail, outcome: 'unresolved' as const })), acceptChanged: vi.fn(async () => detail) };
  const service = new AutomationService(client as any, data as any, { load: () => manifest } as any);
  const alerts = { create: vi.fn(async () => ({ present: async () => undefined, onDidDismiss: async () => ({ role: 'confirm' }) })) };
  const page = new AutomationPage(service, alerts as any, { markForCheck: vi.fn() } as any); page.name = '测试自动化';
  return { data, client, service, alerts, page };
}
// The original client owns the journal; only its network port is replaced.
function transportSetup() {
  const data = { auth: { uuid: 'owner' }, sessionEpoch: 1, authDataChanged: new Subject<void>(), device: { dict: {
    source: { deviceType: 'diy', config: { mode: 'bbp2', customName: 'Source' } },
    target: { deviceType: 'diy', config: { mode: 'bbp2', customName: 'Target' } } } } };
  const storage = new Map<string, string>();
  const api = { list: vi.fn<AutomationApi['list']>(async () => ({ rules: [detail.rule], nextAfter: null })),
    get: vi.fn<AutomationApi['get']>(async () => detail), write: vi.fn<AutomationApi['write']>(async () => detail) };
  const client = new AutomationClient(api, {
    getItem: key => storage.get(key) ?? null, setItem: (key, value) => { storage.set(key, value); },
    removeItem: key => { storage.delete(key); },
  }, () => ({ authority: API.BASE_URL, accountId: data.auth.uuid, sessionEpoch: data.sessionEpoch }));
  const submit = vi.spyOn(client, 'submit'), recover = vi.spyOn(client, 'recover');
  const service = new AutomationService(client, data as any, { load: () => manifest } as any);
  return { api, client, storage, service, submit, recover };
}
const transportErrors = [
  { code: 'NETWORK_ERROR', httpStatus: 0, cause: '网络连接异常' },
  { code: 'GATEWAY_TIMEOUT', httpStatus: 504, cause: '服务器响应超时' },
];
function transportError(value: typeof transportErrors[number]): GatewayHttpError {
  return new GatewayHttpError({ code: value.code, httpStatus: value.httpStatus, message: 'Transport did not return a usable response' });
}
function expectTransportGuidance(message: string, cause: string): void {
  expect(message).toContain(cause); expect(message).toContain('手动重新读取');
  expect(message).toContain('若有未确认请求'); expect(message).toContain('不会自动重发');
  expect(message).not.toMatch(/尚未确认操作结果|未能确认操作结果|已失败|未发送|无需核对/);
}

describe('minimal automation view lifecycle', () => {
  it('keeps opposite On/Off rules on one target independent through create and enable, with the real intent journal', async () => {
    const f = transportSetup(), rules: AutomationRule[] = [];
    f.api.list.mockImplementation(async () => ({ rules: structuredClone(rules), nextAfter: null }));
    f.api.write.mockImplementation(async intent => {
      if (intent.operation !== 'put') throw new Error('unexpected retirement');
      if (!('condition' in intent.body)) throw new Error('expected typed condition');
      const rule: AutomationRule = { ...intent.body, ruleId: intent.ruleId,
        definitionRevision: intent.body.expectedRevision + 1, condition: intent.body.condition, policyVersion: 2,
        status: intent.body.enabled ? 'waiting-baseline' : 'disabled', targetOutcomeUnknown: false,
        retiredAtMs: null, updatedAtMs: 1 };
      const index = rules.findIndex(r => r.ruleId === rule.ruleId);
      if (index < 0) rules.push(rule); else rules[index] = rule;
      return { rule: structuredClone(rule), recentExecutions: [] };
    });
    try {
      await f.service.open();
      for (const [direction, value] of [['rising', true], ['falling', false]] as const) {
        expect(await f.service.create('source:1', 'target:1', value, { kind: 'boolean-edge', direction })).toBe(true);
        await vi.waitFor(() => expect(f.service.state().busy).toBe(false));
      }
      expect(rules).toHaveLength(2); expect(rules[0].ruleId).not.toBe(rules[1].ruleId);
      expect(rules.map(r => r.target.value)).toEqual([true, false]);
      expect(rules.every(r => r.target.deviceId === 'target' && !r.enabled)).toBe(true);
      for (const rule of [...rules]) {
        await f.service.toggle(rule); await vi.waitFor(() => expect(f.service.state().busy).toBe(false));
      }
      expect(rules.map(r => [r.enabled, r.target.value, r.condition])).toEqual([
        [true, true, { kind: 'boolean-edge', direction: 'rising' }],
        [true, false, { kind: 'boolean-edge', direction: 'falling' }],
      ]);
      expect(f.api.write).toHaveBeenCalledTimes(4); expect(await f.client.pending()).toEqual([]);
      expect(f.storage.size).toBe(0);
    } finally { f.service.ngOnDestroy(); }
  });

  it('does not present retirement as settlement of an UNKNOWN target execution', () => {
    const retired = { ...detail.rule, enabled: false, retiredAtMs: 2, status: 'retired' as const, targetOutcomeUnknown: true };
    const before = structuredClone(retired);
    expect(automationRuleStatus(retired)).toBe('已删除 · 目标设备有待确认的动作');
    expect(retired).toEqual(before);
    expect(automationExecutionText.outcome_unknown).toBe('结果未知，不自动重发');
  });
  it.each(transportErrors)('DS-4 identifies a read-only $code without implying a write exists or automatically retrying', async failure => {
    const f = transportSetup(); f.api.list.mockRejectedValueOnce(transportError(failure));
    try {
      await f.service.open();
      expectTransportGuidance(f.service.state().error, failure.cause);
      expect(f.service.state()).toMatchObject({ ready: false, busy: false, pending: [], rules: [] });
      expect(f.storage.size).toBe(0); expect(f.submit).not.toHaveBeenCalled(); expect(f.recover).not.toHaveBeenCalled();
      await Promise.resolve(); await Promise.resolve(); expect(f.api.list).toHaveBeenCalledTimes(1);
      expect(f.api.write).not.toHaveBeenCalled();
      await f.service.refresh(); // A new explicit read, not a retry scheduled by the error.
      expect(f.api.list).toHaveBeenCalledTimes(2); expect(f.service.state().ready).toBe(true);
      expect(f.service.state().error).toBe(''); expect(f.storage.size).toBe(0); expect(f.api.write).not.toHaveBeenCalled();
    } finally { f.service.ngOnDestroy(); }
  });
  it.each(transportErrors)('DS-4 preserves a genuine UNKNOWN byte for byte across a read-only $code and manual recovery', async failure => {
    const f = transportSetup();
    try {
      await f.service.open(); f.api.write.mockRejectedValueOnce(new Error('AUTOMATION_OUTCOME_UNKNOWN'));
      await f.service.retire(detail.rule);
      expect(f.service.state().pending).toHaveLength(1); expect(f.storage.size).toBe(1);
      const before = [...f.storage], pending = f.service.state().pending, writes = f.api.write.mock.calls.length;
      f.api.list.mockRejectedValueOnce(transportError(failure)); await f.service.refresh();
      expectTransportGuidance(f.service.state().error, failure.cause);
      expect(f.service.state()).toMatchObject({ ready: false, busy: false, pending });
      expect([...f.storage]).toEqual(before); expect(f.api.write).toHaveBeenCalledTimes(writes); expect(f.recover).not.toHaveBeenCalled();
      await Promise.resolve(); await Promise.resolve(); expect(f.api.list).toHaveBeenCalledTimes(2);
      await f.service.refresh(); expect(f.api.list).toHaveBeenCalledTimes(3); expect(f.service.state().ready).toBe(true);
      expect([...f.storage]).toEqual(before); expect(f.service.state().pending).toEqual(pending);
      expect(f.api.write).toHaveBeenCalledTimes(writes); expect(f.recover).not.toHaveBeenCalled();
    } finally { f.service.ngOnDestroy(); }
  });
  it.each(transportErrors)('DS-4 does not turn a write $code into a known rejection or remove its pending intent', async failure => {
    const f = transportSetup();
    try {
      await f.service.open(); f.api.write.mockRejectedValueOnce(transportError(failure));
      await f.service.retire(detail.rule);
      expectTransportGuidance(f.service.state().error, failure.cause);
      expect(f.service.state().notice).toBe(''); expect(f.service.state().pending).toHaveLength(1);
      expect(f.storage.size).toBe(1); expect(await f.client.pending()).toEqual(f.service.state().pending);
      await Promise.resolve(); await Promise.resolve();
      expect(f.api.write).toHaveBeenCalledTimes(1); expect(f.api.list).toHaveBeenCalledTimes(1); expect(f.recover).not.toHaveBeenCalled();
    } finally { f.service.ngOnDestroy(); }
  });
  it('DS-4 exposes read transport guidance through the original alert and keeps refresh explicit', async () => {
    const f = transportSetup(); f.api.list.mockRejectedValueOnce(transportError(transportErrors[0]));
    await f.service.open();
    TestBed.overrideComponent(AutomationPage, { set: { providers: [{ provide: AutomationService, useValue: f.service }] } });
    await TestBed.configureTestingModule({ imports: [AutomationPage], providers: [provideRouter([]),
      provideIonicAngular({ animated: false }), { provide: AlertController, useValue: { create: vi.fn() } },
    ] }).compileComponents();
    const view = TestBed.createComponent(AutomationPage);
    try {
      view.detectChanges();
      const element = view.nativeElement as HTMLElement;
      expectTransportGuidance(element.querySelector('.error[role="alert"]')!.textContent!, transportErrors[0].cause);
      expect(element.querySelector('.pending')).toBeNull();
      const button = [...element.querySelectorAll<HTMLElement>('ion-button')].find(item => item.textContent?.trim() === '刷新')!;
      expect((button as HTMLElement & { disabled: boolean }).disabled).toBe(false);
      expect(f.api.list).toHaveBeenCalledTimes(1);
      button.click(); await view.whenStable(); view.detectChanges();
      expect(f.api.list).toHaveBeenCalledTimes(2); expect(f.service.state().error).toBe('');
      expect(f.api.write).not.toHaveBeenCalled(); expect(f.recover).not.toHaveBeenCalled(); expect(f.storage.size).toBe(0);
    } finally { view.destroy(); TestBed.resetTestingModule(); f.service.ngOnDestroy(); }
  });
  it('QA4 capacity explains shared capacity without implying disabled rules free a slot', () => {
    for (const error of [{ code: 'AUTOMATION_CAPACITY' }, new Error('AUTOMATION_CAPACITY')]) {
      const text = automationErrorText(error);
      expect(text).toContain('自动化容量已达上限');
      expect(text).toContain('停用不会释放名额');
      expect(text).toContain('未达到账号上限');
      expect(text).toContain('管理员核对服务容量');
      expect(text).not.toMatch(/停用并退役|删除历史|自动重试|升级套餐/);
    }
    expect(automationErrorText({ code: 'AUTOMATION_STORAGE_CAPACITY' }))
      .toBe('自动化保留记录已达试点上限，不能通过删除历史绕过。');
  });

  function routeCanLeave(page: AutomationPage): Promise<boolean> | boolean {
    const route = routes.find(item => item.path === 'automation-manager');
    expect(route?.canMatch).toHaveLength(1);
    expect(route?.canDeactivate).toHaveLength(1);
    return (route!.canDeactivate![0] as (component: AutomationPage) => Promise<boolean> | boolean)(page);
  }
  it('lets the real route leave an unchanged editor without showing a discard dialog or writing', async () => {
    const f = setup(); await f.service.open(); f.page.startCreate();
    expect(await routeCanLeave(f.page)).toBe(true);
    expect(f.alerts.create).not.toHaveBeenCalled(); expect(f.client.submit).not.toHaveBeenCalled();
    f.service.ngOnDestroy();
  });
  it('keeps the exact unsaved draft when a route-exit discard dialog is cancelled', async () => {
    const f = setup(); await f.service.open(); f.page.startCreate();
    f.page.name = '尚未保存'; f.page.source = 'source:4'; f.page.sourceChanged();
    f.page.threshold = 23; f.page.hysteresis = 2;
    f.alerts.create.mockResolvedValueOnce({ present: async () => undefined, onDidDismiss: async () => ({ role: 'cancel' }) });
    expect(await routeCanLeave(f.page)).toBe(false);
    expect(f.page.view).toBe('editor'); expect(f.page.name).toBe('尚未保存');
    expect(f.page.source).toBe('source:4'); expect(f.page.threshold).toBe(23); expect(f.page.hysteresis).toBe(2);
    expect(f.client.submit).not.toHaveBeenCalled(); f.service.ngOnDestroy();
  });
  it('shares one discard confirmation between the page return and a concurrent route exit', async () => {
    const f = setup(); await f.service.open(); f.page.startCreate(); f.page.name = '保留草稿';
    let dismiss!: (value: { role: string }) => void;
    f.alerts.create.mockResolvedValueOnce({ present: async () => undefined,
      onDidDismiss: () => new Promise(resolve => { dismiss = resolve; }) });
    const headerBack = f.page.leaveView(), routeBack = routeCanLeave(f.page);
    await vi.waitFor(() => expect(dismiss).toBeDefined());
    expect(f.alerts.create).toHaveBeenCalledTimes(1);
    dismiss({ role: 'cancel' }); await headerBack; expect(await routeBack).toBe(false);
    expect(f.page.view).toBe('editor'); expect(f.page.name).toBe('保留草稿');
    expect(f.client.submit).not.toHaveBeenCalled(); f.service.ngOnDestroy();
  });
  it('authorizes a confirmed route exit once and discards only on the existing leave lifecycle', async () => {
    const f = setup(); await f.service.open(); f.page.startCreate(); f.page.name = '明确放弃';
    expect(await routeCanLeave(f.page)).toBe(true);
    expect(f.alerts.create).toHaveBeenCalledTimes(1); expect(f.page.name).toBe('明确放弃');
    f.page.ionViewWillLeave(); expect(f.page.view).toBe('list'); expect(f.page.name).toBe('');
    expect(f.client.submit).not.toHaveBeenCalled(); f.service.ngOnDestroy();
  });
  it('preserves the authorized capability-visit draft without adding a second discard confirmation', async () => {
    const f = setup(); await f.service.open(); f.page.startCreate(); f.page.name = '能力往返草稿';
    f.page.source = 'source:1'; f.page.prepareCapabilityVisit();
    expect(await routeCanLeave(f.page)).toBe(true); expect(f.alerts.create).not.toHaveBeenCalled();
    f.page.ionViewWillLeave(); f.page.ionViewWillEnter();
    expect(f.page.view).toBe('editor'); expect(f.page.name).toBe('能力往返草稿'); expect(f.page.source).toBe('source:1');
    expect(f.client.submit).not.toHaveBeenCalled(); f.service.ngOnDestroy();
  });
  it('does not use an old account capability-visit exemption for a later route exit', async () => {
    const f = setup(); await f.service.open(); f.page.startCreate(); f.page.name = '旧账号草稿';
    f.page.prepareCapabilityVisit(); f.data.auth.uuid = 'other'; f.data.sessionEpoch++;
    f.alerts.create.mockResolvedValueOnce({ present: async () => undefined, onDidDismiss: async () => ({ role: 'cancel' }) });
    expect(await routeCanLeave(f.page)).toBe(false); expect(f.alerts.create).toHaveBeenCalledTimes(1);
    expect(f.client.submit).not.toHaveBeenCalled(); f.service.ngOnDestroy();
  });
  it('ignores a late route-discard confirmation after the page lifecycle changed', async () => {
    const f = setup(); await f.service.open(); f.page.startCreate(); f.page.name = '旧页面草稿';
    let dismiss!: (value: { role: string }) => void;
    f.alerts.create.mockResolvedValueOnce({ present: async () => undefined,
      onDidDismiss: () => new Promise(resolve => { dismiss = resolve; }) });
    const leaving = routeCanLeave(f.page); await vi.waitFor(() => expect(dismiss).toBeDefined());
    f.page.ionViewWillLeave(); dismiss({ role: 'confirm' }); expect(await leaving).toBe(false);
    expect(f.page.view).toBe('list'); expect(f.client.submit).not.toHaveBeenCalled(); f.service.ngOnDestroy();
  });
  it('distinguishes missing cached capability, absent conditions/actions and unsupported profiles without reading unsupported caches', () => {
    const device = { deviceType: 'diy', config: { mode: 'bbp2' } };
    const devices = { missing: device, sourceOnly: device, targetOnly: device, neither: device,
      ble: { ...device, deviceType: 'ble' }, shared: { ...device, config: { ...device.config, isShared: true } },
      child: { ...device, gatewayRouted: true }, hub: { ...device, deviceType: 'edge-hub' },
      preview: { ...device, config: { ...device.config, isPreview: true } },
      disabled: { ...device, config: { ...device.config, disabled: true } },
      legacy: { ...device, config: { mode: 'json' } } };
    const load = vi.fn((id: string) => id === 'missing' ? undefined : ({ ...manifest, fields: [
      { id: 1, key: 'value', kind: 0, type: id === 'sourceOnly' ? 3 : 0,
        access: id === 'sourceOnly' ? 5 : id === 'targetOnly' ? 2 : 1 },
    ] }));
    const guidance = automationCapabilityGuidance(devices, load);
    expect(guidance.find(g => g.deviceId === 'missing')).toMatchObject({ reason: 'manifest-missing', source: false, target: false });
    expect(guidance.find(g => g.deviceId === 'sourceOnly')).toMatchObject({ reason: 'capabilities-missing', source: true, target: false });
    expect(guidance.find(g => g.deviceId === 'sourceOnly')?.description).toContain('没有可写');
    expect(guidance.find(g => g.deviceId === 'targetOnly')).toMatchObject({ reason: 'capabilities-missing', source: false, target: true });
    expect(guidance.find(g => g.deviceId === 'targetOnly')?.description).toContain('没有可读取并通知');
    expect(guidance.find(g => g.deviceId === 'neither')?.description).toContain('没有可写');
    expect(guidance.filter(g => g.reason === 'unsupported')).toHaveLength(7);
    expect(load.mock.calls.map(call => call[0])).toEqual(['missing', 'sourceOnly', 'targetOnly', 'neither']);
    expect(automationChoices(devices, load).map(choice => choice.endpoint.deviceId)).toEqual(['sourceOnly', 'targetOnly']);
  });
  it.each(['account', 'session-epoch'] as const)('never restores a capability-visit draft after changing %s', async change => {
    const f = setup(); await f.service.open(); f.page.startCreate(); f.page.name = '原账号草稿';
    f.page.prepareCapabilityVisit(); f.page.ionViewWillLeave();
    if (change === 'account') f.data.auth.uuid = 'other';
    f.data.sessionEpoch++; f.data.authDataChanged.next();
    f.page.ionViewWillEnter();
    expect(f.page.view).toBe('list'); expect(f.page.name).toBe(''); expect(f.client.submit).not.toHaveBeenCalled();
    f.service.ngOnDestroy();
  });
  it('shows shared names/boolean labels without altering rule endpoints, revisions or choices', async () => {
    const f = setup();
    const metadata = { logicalDeviceId: 'target', revision: 1, name: '客厅灯', capabilities: [
      { key: 'power', kind: 0, type: 0, displayName: '电源开关', trueLabel: '亮', falseLabel: '灭' },
    ] };
    Object.assign(f.data.device.dict.target, { displayMetadata: metadata });
    await f.service.open();
    expect(f.service.endpointLabel(detail.rule.target)).toBe('客厅灯 · 电源开关');
    expect(f.page.actionText(detail.rule)).toBe('客厅灯 · 电源开关：亮');
    expect(f.service.state().choices.find(c => c.id === 'target:1')?.label).toBe('客厅灯 · 电源开关');
    expect(detail.rule.target).toEqual({ ...endpoint, deviceId: 'target', value: true });
    expect(f.service.endpointLabel({ ...detail.rule.target, valueType: 'uint32' })).toBe('客厅灯 · power');
    expect(automationErrorText({ code: 'AUTOMATION_TARGET_CONFLICT' }))
      .toBe('此目标属性存在可能同时触发的不同动作，请调整触发条件或目标。');
    f.service.ngOnDestroy();
  });
  it('offers only owned ordinary WiFi scalar source Properties and boolean/uint32 targets; cache is not authority', () => {
    const device = { deviceType: 'diy', config: { mode: 'bbp2' } };
    const choices = automationChoices({ good: device, ble: { ...device, deviceType: 'ble' }, hub: { ...device, deviceType: 'edge-hub' },
      shared: { ...device, config: { ...device.config, isShared: true } }, preview: { ...device, config: { ...device.config, isPreview: true } },
      child: { ...device, gatewayRouted: true }, unknown: { ...device, deviceType: undefined } }, () => manifest as any);
    expect(choices).toHaveLength(2); expect(choices[0].endpoint.key).toBe('power'); expect(choices[0].source).toBe(true); expect(choices[0].target).toBe(true);
    expect(choices[1].endpoint.valueType).toBe('uint32'); expect(choices[1].source).toBe(true); expect(choices[1].target).toBe(true);
    expect(automationChoices({ good: device }, () => undefined)).toEqual([]);
    expect(automationDeviceName({ b: device, a: device }, 'a')).toBe('未命名设备 1');
    expect(automationDeviceName({ b: device, a: device }, 'b')).toBe('未命名设备 2');
    expect(automationDeviceName({}, 'missing')).toBe('设备不在当前列表');
    expect(automationExecutionText.acknowledged).toBe('设备已确认');
    expect(automationErrorText({ code: 'HTTP_404' })).toContain('尚未提供');
  });
  it('creates disabled with a stable intent, never allows same source/target or auto-enable', async () => {
    const f = setup(); await f.service.open(); f.page.source = 'source:1'; f.page.target = 'target:1';
    expect(f.page.canCreate).toBe(true); await f.page.save();
    expect(f.client.submit).toHaveBeenCalledTimes(1);
    expect(f.client.submit.mock.calls[0][0]).toMatchObject({ operation: 'put', body: { expectedRevision: 0, enabled: false,
      target: { value: true }, policyVersion: 2, condition: { kind: 'boolean-edge', direction: 'rising' } } });
    f.page.target = 'source:1'; expect(f.page.canCreate).toBe(false); await f.page.save(); expect(f.client.submit).toHaveBeenCalledTimes(1);
    f.service.ngOnDestroy();
  });
  it('unknown creation remains tracked and does not optimistic-update the list', async () => {
    const f = setup(); await f.service.open(); f.client.submit.mockRejectedValueOnce(Error('unknown'));
    const pending = { ruleId: 'pending', operation: 'put', body: { expectedRevision: 0, enabled: false, source: endpoint, target: detail.rule.target } };
    f.client.pending.mockResolvedValue([pending]); await f.service.create('source:1', 'target:1', true, { kind: 'boolean-edge', direction: 'rising' });
    expect(f.service.state().rules).toEqual([detail.rule]); expect(f.service.state().pending).toEqual([pending]);
    f.page.source = 'source:1'; f.page.target = 'target:1'; expect(f.page.canCreate).toBe(false);
    await f.service.recover(pending as any); expect(f.client.submit).toHaveBeenCalledTimes(1);
    expect(f.service.state().notice).toContain('尚未确认'); f.service.ngOnDestroy();
  });
  it('exit cancels in-flight reads; late completion cannot repopulate a closed view', async () => {
    const f = setup(); let resolve!: (v: any) => void;
    f.client.list.mockImplementationOnce(() => new Promise(r => resolve = r));
    const open = f.service.open(), signal = f.client.list.mock.calls[0][2];
    f.page.ionViewWillLeave(); expect(signal.aborted).toBe(true); resolve({ rules: [detail.rule], nextAfter: null }); await open;
    expect(f.service.state().ready).toBe(false); expect(f.service.state().rules).toEqual([]); f.service.ngOnDestroy();
  });
  it('account switch cancels a pending write and never copies success into the next account', async () => {
    const f = setup(); await f.service.open(); let resolve!: (v: any) => void;
    f.client.submit.mockImplementationOnce(() => new Promise(r => resolve = r));
    const write = f.service.toggle(detail.rule), signal = f.client.submit.mock.calls[0][1];
    f.data.auth.uuid = 'other'; f.data.sessionEpoch++; f.data.authDataChanged.next();
    expect(signal.aborted).toBe(true); resolve(detail); await write;
    expect(f.service.state().detail).toBeUndefined(); expect(f.service.state().rules).toEqual([]);
    expect(f.service.state().error).toContain('账号'); f.service.ngOnDestroy();
  });
  it('a confirmation that outlives the page cannot retire or retry a rule', async () => {
    const f = setup(); await f.service.open(); let resolve!: (v: any) => void;
    f.alerts.create.mockResolvedValueOnce({ present: async () => undefined, onDidDismiss: () => new Promise(r => resolve = r) });
    const operation = f.page.retire(detail.rule); await Promise.resolve(); await Promise.resolve();
    f.page.ionViewWillLeave(); resolve({ role: 'confirm' }); await operation;
    expect(f.client.submit).not.toHaveBeenCalled(); f.service.ngOnDestroy();
  });
  it('unavailable service denies new writes but still exposes local unresolved requests', async () => {
    const f = setup(); const pending = { ruleId: 'p', operation: 'retire', body: { expectedRevision: 1 } };
    f.client.pending.mockResolvedValue([pending]); f.client.list.mockRejectedValue(Object.assign(Error(), { code: 'HTTP_404' }));
    await f.service.open(); expect(f.service.state().ready).toBe(false); expect(f.service.state().pending).toEqual([pending]);
    await f.service.toggle(detail.rule); expect(f.client.submit).not.toHaveBeenCalled(); f.service.ngOnDestroy();
  });
  it('maps scalar sources and excludes Action, unsupported targets and non-notify sources', () => {
    const fields = Array.from({ length: 5 }, (_, type) => ({ id: type + 1, key: `scalar${type}`, kind: 0, type, access: 7 }));
    const choices = automationChoices({ good: { deviceType: 'diy', config: { mode: 'bbp2' } } }, () => ({ ...manifest, fields: [
      ...fields, { id: 6, key: 'text', kind: 0, type: 5, access: 7 }, { id: 7, key: 'action', kind: 1, type: 0, access: 7 },
      { id: 8, key: 'withoutNotify', kind: 0, type: 3, access: 3 },
      { id: 9, key: 'writeOnlyBool', kind: 0, type: 0, access: 2 },
    ] } as any));
    expect(choices.slice(0, 5).map(choice => choice.endpoint.valueType)).toEqual(['boolean', 'int32', 'uint32', 'float32', 'float64']);
    expect(choices).toHaveLength(6); expect(choices.slice(0, 5).every(choice => choice.source)).toBe(true);
    expect(choices.filter(choice => choice.target).map(choice => choice.endpoint.key)).toEqual(['scalar0', 'scalar2', 'writeOnlyBool']);
    expect(choices.at(-1).source).toBe(false);
  });
  it('switching source type clears incompatible condition inputs and same-device targets', async () => {
    const f = setup(); await f.service.open(); f.page.source = 'source:1'; f.page.target = 'target:1'; f.page.condition = 'falling';
    expect(f.page.conditionValue).toEqual({ kind: 'boolean-edge', direction: 'falling' });
    f.page.source = 'source:4'; f.page.sourceChanged();
    expect(f.page.condition).toBe('above'); expect(f.page.threshold).toBeNull(); expect(f.page.hysteresis).toBeNull();
    expect(f.page.target).toBe('target:1'); expect(f.page.canCreate).toBe(false);
    f.page.threshold = 30; f.page.hysteresis = 2; expect(f.page.canCreate).toBe(true);
    f.page.source = 'target:1'; f.page.sourceChanged(); expect(f.page.target).toBe('');
    expect(f.page.condition).toBe('rising'); expect(f.page.threshold).toBeNull(); expect(f.page.hysteresis).toBeNull();
    f.service.ngOnDestroy();
  });
  it('serializes named numeric above/below as explicit A2 disabled writes', async () => {
    const f = setup(); await f.service.open();
    for (const direction of ['above', 'below'] as const) {
      f.page.startCreate(); f.page.name = '阈值联动'; f.page.source = 'source:4'; f.page.sourceChanged(); f.page.target = 'target:1';
      f.page.condition = direction; f.page.threshold = 30; f.page.hysteresis = 2; f.page.value = false;
      await f.page.save(); const intent = f.client.submit.mock.calls.at(-1)[0] as AutomationIntent;
      expect(intent.operation).toBe('put'); expect(Object.keys(intent.body)).toEqual(['expectedRevision', 'enabled', 'source', 'target', 'policyVersion', 'condition', 'name']);
      expect(intent).toMatchObject({ body: { expectedRevision: 0, enabled: false, source: { valueType: 'uint32' },
        target: { valueType: 'boolean', value: false }, policyVersion: 2,
        condition: { kind: 'numeric-threshold', direction, threshold: 30, hysteresis: 2 } } });
      expect(automationIntent(JSON.parse(JSON.stringify(intent)))).toEqual(intent);
    }
    expect(f.client.submit).toHaveBeenCalledTimes(2); f.service.ngOnDestroy();
  });
  it('describes exact float32 triggers and rearming in history labels without rounding the rule', () => {
    const above = { kind: 'numeric-threshold', direction: 'above', threshold: 24, hysteresis: 0.3 } as const;
    const below = { ...above, direction: 'below', threshold: 22.7 } as const;
    expect(Math.fround(23.7)).toBeGreaterThan(above.threshold - above.hysteresis);
    expect(automationConditionText(above, undefined, 'float32')).toContain('历史读数低于 23.7');
    expect(automationConditionText(below, undefined, 'float32')).toContain('历史读数低于 22.7');
    expect(automationConditionText({ ...below, threshold: Math.fround(22.7) }, undefined, 'float32')).toContain('历史读数不高于 22.7；');
    expect(automationConditionText({ ...above, threshold: 22.3 }, undefined, 'float32')).toContain('历史读数高于 22.3');
    expect(automationConditionText({ ...above, threshold: 22.7 }, undefined, 'float32')).toContain('历史读数不低于 22.7');
    expect(automationConditionText(below, undefined, 'float64')).toContain('降至 22.7 或以下');
    expect(automationConditionText({ ...below, threshold: 22.5 }, undefined, 'float32')).toContain('降至 22.5 或以下');
  });
  it('uses only matching source limits and respects signed integer steps, binary32 extrema and subnormals', () => {
    const source = { ...endpoint, key: 'temp', valueType: 'int32' as const };
    const choice = { id: 'source:2', label: 'temp', endpoint: source, source: true, target: false, minimum: -5, maximum: 6, step: 4 };
    const above = { kind: 'numeric-threshold', direction: 'above', threshold: 4, hysteresis: 1 } as const;
    // -5, -1, 3 are the only on-grid samples.
    expect(automationRangeError(source, above, [choice])).toContain('触发阈值');
    expect(automationRangeError(source, { ...above, threshold: 3, hysteresis: 8 }, [choice])).toBe('');
    expect(automationRangeError({ ...source, fingerprint: 'cd'.repeat(32) }, above, [choice])).toBe('');
    expect(automationRangeError({ ...source, valueType: 'uint32' }, { ...above, threshold: 0 }, [])).toContain('恢复边界');
    const fp = { ...source, valueType: 'float32' as const };
    const capped = { ...choice, endpoint: fp, minimum: 0, maximum: 22.7, step: 0.1 };
    expect(automationRangeError(fp, { ...above, threshold: 22.7 }, [capped])).toContain('触发阈值');
    expect(automationRangeError(fp, { ...above, threshold: 22.6 }, [capped])).toBe('');
    expect(automationRangeError(fp, { ...above, threshold: 0 }, [{ ...capped, minimum: -1, maximum: 0 }])).toBe('');
    expect(automationRangeError(fp, { ...above, threshold: 0 }, [{ ...capped, minimum: -1, maximum: -Number.MIN_VALUE }])).toContain('触发阈值');
    expect(automationRangeError(fp, { ...above, threshold: 1e39, hysteresis: 1e38 }, [])).toContain('触发阈值');
    expect(automationRangeError(fp, { ...above, threshold: 1e38, hysteresis: 2e38 }, [])).toBe('');
  });
  it('denies invalid threshold/hysteresis and incompatible condition before new write', async () => {
    const f = setup(); await f.service.open(); f.page.source = 'source:4'; f.page.sourceChanged(); f.page.target = 'target:1';
    for (const [threshold, hysteresis] of [[null, 2], [30, null], [30, 0], [30, -1], [Infinity, 2], [30, NaN],
      [-0, 2], [Number.MAX_VALUE, Number.MIN_VALUE], [-Number.MAX_VALUE, Number.MAX_VALUE]]) {
      f.page.threshold = threshold; f.page.hysteresis = hysteresis; expect(f.page.conditionValue).toBeUndefined();
      expect(f.page.canCreate).toBe(false); await f.page.save();
    }
    f.page.condition = 'falling'; expect(f.page.conditionValue).toBeUndefined();
    await f.service.create('source:4', 'target:1', true, { kind: 'boolean-edge', direction: 'falling' });
    expect(f.client.submit).not.toHaveBeenCalled(); expect(f.service.state().error).toContain('未发送');
    f.service.ngOnDestroy();
  });
  it('keeps old A1 toggle four-field writes and preserves existing A2 condition on toggles', async () => {
    const f = setup(); await f.service.open(); await f.service.toggle(detail.rule);
    expect(f.client.submit.mock.calls[0][0]).toEqual({ ruleId: 'rule', operation: 'put', body: {
      expectedRevision: 1, enabled: true, source: detail.rule.source, target: detail.rule.target } });
    const typed: AutomationRule = { ...detail.rule, policyVersion: 2,
      source: { ...endpoint, valueType: 'float32' }, condition: { kind: 'numeric-threshold', direction: 'below', threshold: 18, hysteresis: 1.5 } };
    const before = structuredClone(typed); await f.service.toggle(typed);
    expect(f.client.submit.mock.calls[1][0]).toEqual({ ruleId: 'rule', operation: 'put', body: {
      expectedRevision: 1, enabled: true, source: typed.source, target: typed.target, policyVersion: 2, condition: typed.condition } });
    expect(typed).toEqual(before); expect(Object.hasOwn(f.client.submit.mock.calls[0][0].body, 'condition')).toBe(false);
    expect(automationConditionText(typed.condition)).toContain('19.5');
    expect(automationConditionText(detail.rule.condition)).toContain('从关变为开'); f.service.ngOnDestroy();
  });
  it('shows and recovers original typed pending intent without rebuilding from current form or choices', async () => {
    const f = setup(), pending = automationIntent({ ruleId: 'pending-a2', operation: 'put', body: {
      expectedRevision: 0, enabled: false, source: { ...endpoint, valueType: 'float64' }, target: detail.rule.target,
      policyVersion: 2, condition: { kind: 'numeric-threshold', direction: 'above', threshold: 30.5, hysteresis: 1.25 } } });
    const before = structuredClone(pending); f.client.pending.mockResolvedValue([pending]); await f.service.open();
    f.page.source = 'source:4'; f.page.sourceChanged(); f.page.target = 'target:1'; f.page.threshold = 99; f.page.hysteresis = 10;
    expect(f.page.canCreate).toBe(false); expect(f.page.pendingCondition(pending)).toContain('29.25');
    await f.service.recover(pending); expect(f.client.recover).toHaveBeenCalledWith(pending.ruleId, false, expect.any(AbortSignal));
    await f.page.retry(pending); expect(f.client.recover).toHaveBeenCalledWith(pending.ruleId, true, expect.any(AbortSignal));
    expect(f.client.submit).not.toHaveBeenCalled(); expect(f.service.state().pending).toEqual([before]); expect(pending).toEqual(before);
    expect(automationErrorText(new Error('AUTOMATION_UNSUPPORTED_VERSION'))).toContain('不会降级重发');
    expect(automationErrorText(new Error('AUTOMATION_WRITE_NOT_CONFIRMED'))).toContain('请求记录已保留'); f.service.ngOnDestroy();
  });
  it('edits latest original endpoints and revision even when capability choices disappear; named toggles preserve name', async () => {
    const f = setup(); await f.service.open();
    const named: AutomationRule = { ...detail.rule, definitionRevision: 5, name: '旧名称', enabled: true,
      policyVersion: 2, condition: { kind: 'boolean-edge', direction: 'rising' } };
    f.client.get.mockResolvedValue({ ...detail, rule: named });
    f.service.state.update(s => ({ ...s, choices: [] }));
    await f.page.startEdit(detail.rule);
    expect(f.page.editing).toBe(named); expect(f.page.name).toBe('旧名称');
    f.page.name = '  修改后的名称  '; f.page.condition = 'falling'; f.page.value = false;
    await f.page.save();
    expect(f.alerts.create).toHaveBeenCalled();
    expect(f.client.submit.mock.calls[0][0]).toMatchObject({ ruleId: named.ruleId, operation: 'put', body: {
      expectedRevision: 5, enabled: true, name: '修改后的名称', source: named.source,
      target: { ...named.target, value: false }, condition: { kind: 'boolean-edge', direction: 'falling' } } });
    await f.service.toggle(named); expect(f.client.submit.mock.calls[1][0].body.name).toBe('旧名称');
    expect(named.target.value).toBe(true); f.service.ngOnDestroy();
  });
  it('cancelled enabled edit and invalid names do not submit; no 5s observation creates false offline status', async () => {
    const f = setup(); await f.service.open();
    const enabled = { ...detail.rule, enabled: true, status: 'paused' as const };
    f.client.get.mockResolvedValue({ ...detail, rule: enabled }); await f.page.startEdit(enabled);
    for (const name of ['', ' '.repeat(3), 'a'.repeat(81), 'bad\nname']) { f.page.name = name; expect(f.page.canSave).toBe(false); await f.page.save(); }
    f.page.name = '有效名称'; f.alerts.create.mockResolvedValueOnce({ present: async () => undefined, onDidDismiss: async () => ({ role: 'cancel' }) });
    await f.page.save(); expect(f.client.submit).not.toHaveBeenCalled();
    expect(automationRuleStatus(enabled)).toBe('已启用');
    expect(automationRuleStatus({ ...enabled, targetOutcomeUnknown: true })).toBe('已启用 · 目标设备有待确认的动作');
    expect(automationRuleStatus({ ...enabled, enabled: false, targetOutcomeUnknown: true })).toBe('未启用 · 目标设备有待确认的动作');
    expect(automationRuleStatus({ ...enabled, retiredAtMs: 2 })).toBe('已删除');
    f.service.ngOnDestroy();
  });
  it('backing out invalidates an enabled edit confirmation; failed GET does not open stale detail', async () => {
    const f = setup(); await f.service.open();
    const enabled = { ...detail.rule, name: '旧名称', enabled: true };
    f.client.get.mockResolvedValue({ ...detail, rule: enabled }); await f.page.startEdit(enabled); f.page.name = '新名称';
    let resolve!: (value: any) => void;
    f.alerts.create.mockResolvedValueOnce({ present: async () => undefined, onDidDismiss: () => new Promise(r => resolve = r) });
    const save = f.page.save(); await Promise.resolve(); await Promise.resolve();
    f.page.backToList(); resolve({ role: 'confirm' }); await save;
    expect(f.client.submit).not.toHaveBeenCalled(); expect(f.page.view).toBe('list');
    f.client.get.mockRejectedValueOnce(new Error('network lost')); await f.page.inspect(enabled);
    expect(f.page.view).toBe('list'); expect(f.service.state().error).not.toBe(''); f.service.ngOnDestroy();
  });
  it('validates uint32 form values without guessing defaults or exposing other numeric target types', () => {
    const choice = { endpoint: { ...endpoint, valueType: 'uint32' as const }, minimum: 2, maximum: 10, step: 2 };
    expect(automationChoiceValue(choice, '2')).toBe(2); expect(automationChoiceValue(choice, 10)).toBe(10);
    for (const value of ['', null, false, '-0', -0, -1, '1.5', 1.5, NaN, Infinity, '1e2', '0x10', 1, 3, 11, 0x100000000])
      expect(() => automationChoiceValue(choice, value)).toThrow();
    expect(automationChoiceValue({ endpoint: { ...endpoint, valueType: 'uint32' } }, '0')).toBe(0);
    expect(automationChoiceValue({ endpoint: { ...endpoint, valueType: 'uint32' } }, '4294967295')).toBe(0xffffffff);
    expect(() => automationChoiceValue({ endpoint: { ...endpoint, valueType: 'uint32' }, step: 2 }, 1)).toThrow();
    expect(automationChoiceValue({ endpoint: { ...endpoint, valueType: 'uint32' }, minimum: 1, step: 2 }, 3)).toBe(3);
    expect(() => automationChoiceValue({ endpoint: { ...endpoint, valueType: 'float32' } }, 2)).toThrow();
  });
  it('clears switched target input, accepts explicit zero and sends a named uint32 disabled write', async () => {
    const f = setup(); await f.service.open(); f.page.source = 'source:1'; f.page.target = 'target:1';
    f.page.value = false; f.page.target = 'target:4'; f.page.targetChanged();
    expect(f.page.numericTarget).toBe(true); expect(f.page.value).toBe(''); expect(f.page.canSave).toBe(false);
    f.page.value = '0'; expect(f.page.targetValue).toBe(0); expect(f.page.canSave).toBe(true);
    await f.page.save(); expect(f.client.submit.mock.calls[0][0]).toMatchObject({ body: {
      enabled: false, expectedRevision: 0, target: { key: 'value', valueType: 'uint32', value: 0 }, policyVersion: 2 } });
    f.page.backToList(); f.page.source = 'source:1'; f.page.target = 'target:4'; f.page.targetChanged(); f.page.value = 25;
    f.page.target = 'target:1'; f.page.targetChanged(); expect(f.page.numericTarget).toBe(false); expect(f.page.value).toBe(true);
    f.page.target = ''; f.page.targetChanged(); expect(f.page.targetValue).toBeUndefined();
    f.service.ngOnDestroy();
  });
  it('checks cached uint32 range on create/edit but retains exact original endpoints and CAS', async () => {
    const f = setup();
    (f.service as any).manifests.load = () => ({ ...manifest, fields: [
      ...manifest.fields.filter(field => field.id !== 4), { ...manifest.fields[3], constraints: { minimum: 0, maximum: 10, step: 2 } },
    ] });
    await f.service.open();
    const condition = { kind: 'boolean-edge' as const, direction: 'rising' as const };
    await f.service.create('source:1', 'target:4', 11, condition); expect(f.client.submit).not.toHaveBeenCalled();
    await f.service.create('source:1', 'target:4', 3, condition); expect(f.client.submit).not.toHaveBeenCalled();
    const rule: AutomationRule = { ...detail.rule, policyVersion: 2, condition, name: '档位', definitionRevision: 7,
      target: { ...detail.rule.target, key: 'value', valueType: 'uint32', value: 5 } };
    await f.service.edit(rule, '新档位', condition, 11); expect(f.client.submit).not.toHaveBeenCalled();
    await f.service.edit(rule, '新档位', condition, 3); expect(f.client.submit).not.toHaveBeenCalled();
    await f.service.edit(rule, '新档位', condition, 0);
    expect(f.client.submit.mock.calls[0][0]).toEqual({ ruleId: rule.ruleId, operation: 'put', body: {
      expectedRevision: 7, enabled: false, name: '新档位', source: rule.source,
      target: { ...rule.target, value: 0 }, policyVersion: 2, condition } });
    expect(f.page.actionText(rule)).toBe('Target · value：5'); expect(rule.target.value).toBe(5);
    f.service.ngOnDestroy();
  });
});
