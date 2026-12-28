import { HttpErrorResponse } from '@angular/common/http';
import { Component } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { provideRouter } from '@angular/router';
import { AlertController } from '@ionic/angular';
import { provideIonicAngular } from '@ionic/angular/standalone';
import { Subject } from 'rxjs';
import { API } from '../../../configs/api.config';
import { AutomationClient } from '../../../core/device-v2/automation/client';
import { AutomationCondition, AutomationDetail, AutomationIntent, automationDetail, automationIntent,
  automationPage } from '../../../core/device-v2/automation/contract';
import { AutomationPage } from './automation.page';
import { AutomationService } from './automation.service';

// This is a rendered Angular/Ionic form regression, not a device acceptance test.
// API replies, capability cache and intent persistence are explicit local doubles;
// the production template, Ionic value accessors, service and client are retained.
const manifest = { revision: 1, fingerprint: 'ab'.repeat(32), fields: [
  { id: 1, key: 'power', kind: 0, type: 0, access: 7 },
  { id: 2, key: 'temperature', kind: 0, type: 3, access: 7 },
  { id: 3, key: 'level', kind: 0, type: 2, access: 7, constraints: { minimum: 0, maximum: 10, step: 2 } },
] };
type FormControl = HTMLElement & { value: string | number | boolean; disabled: boolean };
@Component({ template: '' })
class CapabilityControlStub {}

describe('automation rendered form management flow (local API/cache/storage doubles)', () => {
  let fixture: ComponentFixture<AutomationPage>;
  let service: AutomationService;
  let client: AutomationClient;
  let replies: Map<string, AutomationDetail>;
  let api: ReturnType<typeof createApi>;
  let alerts: { create: ReturnType<typeof vi.fn> };
  let devices: Record<string, any>;
  let cachedManifests: Record<string, typeof manifest | undefined>;

  function createApi() {
    return {
      list: vi.fn(async (retired: boolean, _after: string | undefined, _signal: AbortSignal) => automationPage({
        rules: [...replies.values()].map(detail => detail.rule).filter(rule => (rule.retiredAtMs !== null) === retired),
        nextAfter: null,
      })),
      get: vi.fn(async (id: string, _signal: AbortSignal) => {
        const detail = replies.get(id);
        if (!detail) throw new Error('AUTOMATION_NOT_FOUND');
        return automationDetail(structuredClone(detail), id);
      }),
      write: vi.fn(async (raw: AutomationIntent, _signal: AbortSignal) => {
        const intent = automationIntent(raw);
        const previous = replies.get(intent.ruleId);
        expect(intent.body.expectedRevision).toBe(previous?.rule.definitionRevision ?? 0);
        if (intent.operation === 'retire') {
          if (!previous) throw new Error('AUTOMATION_NOT_FOUND');
          const detail = automationDetail({ ...previous, rule: { ...previous.rule, definitionRevision: intent.body.expectedRevision + 1,
            enabled: false, status: 'retired', retiredAtMs: 200, updatedAtMs: 200 } }, intent.ruleId);
          replies.set(intent.ruleId, detail); return detail;
        }
        if (!('policyVersion' in intent.body)) throw new Error('Unexpected test write');
        const { expectedRevision, ...definition } = intent.body;
        const detail = automationDetail({ rule: { ...definition, ruleId: intent.ruleId,
          definitionRevision: expectedRevision + 1, status: definition.enabled ? 'waiting-baseline' : 'disabled',
          targetOutcomeUnknown: false, retiredAtMs: null, updatedAtMs: 100 + expectedRevision },
          recentExecutions: previous?.recentExecutions ?? [],
        }, intent.ruleId);
        replies.set(intent.ruleId, detail);
        return structuredClone(detail);
      }),
    };
  }

  beforeEach(async () => {
    replies = new Map(); api = createApi();
    alerts = { create: vi.fn(async () => ({ present: async () => undefined, onDidDismiss: async () => ({ role: 'confirm' }) })) };
    devices = {
      source: { deviceType: 'diy', config: { mode: 'bbp2', customName: 'Source' } },
      target: { deviceType: 'diy', config: { mode: 'bbp2', customName: 'Target' } },
    };
    cachedManifests = { source: manifest, target: manifest };
    const data = { auth: { uuid: 'owner' }, sessionEpoch: 1, authDataChanged: new Subject<void>(), device: { dict: devices } };
    const values = new Map<string, string>();
    client = new AutomationClient(api, {
      getItem: key => values.get(key) ?? null,
      setItem: (key, value) => { values.set(key, value); },
      removeItem: key => { values.delete(key); },
    }, () => ({ authority: API.BASE_URL, accountId: data.auth.uuid, sessionEpoch: data.sessionEpoch }));
    service = new AutomationService(client, data as any, { load: (id: string) => cachedManifests[id] } as any);
    TestBed.overrideComponent(AutomationPage, { set: { providers: [{ provide: AutomationService, useValue: service }] } });
    await TestBed.configureTestingModule({ imports: [AutomationPage], providers: [
      provideRouter([{ path: 'device/:id', component: CapabilityControlStub }]),
      provideIonicAngular({ animated: false }), { provide: AlertController, useValue: alerts },
    ] }).compileComponents();
    fixture = TestBed.createComponent(AutomationPage);
    fixture.detectChanges();
    // Ionic router lifecycle is driven explicitly; form values are never assigned to the page.
    fixture.componentInstance.ionViewWillEnter();
    await settled();
  });

  afterEach(() => {
    fixture?.destroy();
    service?.ngOnDestroy();
    TestBed.resetTestingModule();
  });

  async function settled(): Promise<void> {
    await fixture.whenStable();
    await vi.waitFor(() => { expect(service.state().busy).toBe(false); });
    fixture.detectChanges();
    await fixture.whenStable();
  }

  function control(tag: 'ion-select' | 'ion-input', label: string): FormControl {
    const element = fixture.nativeElement.querySelector(`${tag}[label="${label}"]`) as FormControl | null;
    expect(element, label).not.toBeNull();
    return element!;
  }

  async function input(tag: 'ion-select' | 'ion-input', label: string, value: string | boolean): Promise<void> {
    const element = control(tag, label);
    expect(element.disabled).toBe(false);
    element.value = value;
    element.dispatchEvent(new CustomEvent(tag === 'ion-select' ? 'ionChange' : 'ionInput', {
      bubbles: true, detail: { value },
    }));
    await settled();
  }

  function button(label: string): FormControl {
    const element = [...fixture.nativeElement.querySelectorAll('ion-button')]
      .find((candidate: HTMLElement) => candidate.textContent?.trim() === label) as FormControl | undefined;
    expect(element, label).toBeDefined();
    return element!;
  }

  async function click(label: string): Promise<void> {
    const element = button(label);
    expect(element.disabled).toBe(false);
    element.click();
    await settled();
  }

  it('uses self-registering standalone input/select controls and retains the real form bindings', async () => {
    await click('新建自动化');
    for (const tag of ['ion-input', 'ion-select', 'ion-select-option']) {
      const element = fixture.debugElement.query(By.css(tag));
      expect(element, tag).not.toBeNull();
      // A legacy IonicModule proxy can accept ngModel without ever defining its
      // web component under standalone bootstrap. Check the production proxy,
      // not a test import that would register the missing controls itself.
      expect(element.componentInstance.constructor.ɵcmp.standalone, tag).toBe(true);
      expect(customElements.get(tag), tag).toBeDefined();
    }
    await input('ion-input', '名称', '原生表单草稿');
    await input('ion-select', '源属性', 'source:1');
    expect(fixture.componentInstance.name).toBe('原生表单草稿');
    expect(fixture.componentInstance.source).toBe('source:1');
    expect(api.write).not.toHaveBeenCalled();
  });

  it('self-registers the progress component while the existing refresh is pending', async () => {
    let finish!: (value: ReturnType<typeof automationPage>) => void;
    api.list.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const refresh = service.refresh();
    fixture.detectChanges();
    const progress = fixture.debugElement.query(By.css('ion-progress-bar'));
    expect(progress).not.toBeNull();
    expect(progress.componentInstance.constructor.ɵcmp.standalone).toBe(true);
    expect(customElements.get('ion-progress-bar')).toBeDefined();
    finish(automationPage({ rules: [], nextAfter: null }));
    await refresh; await settled();
    expect(fixture.nativeElement.querySelector('ion-progress-bar')).toBeNull();
    expect(api.write).not.toHaveBeenCalled();
  });

  it('explains missing Manifest separately from unsupported devices and offers control links only within the existing profile', async () => {
    cachedManifests = {};
    devices['ble'] = { deviceType: 'ble', config: { mode: 'bbp2', customName: '蓝牙灯' } };
    devices['shared'] = { deviceType: 'diy', config: { mode: 'bbp2', isShared: true, customName: '分享灯' } };
    await service.refresh(); await settled(); await click('新建自动化');
    const guide = fixture.nativeElement.querySelector('[aria-label="自动化设备能力引导"]') as HTMLElement;
    expect(guide.textContent).toContain('尚未取得设备能力'); expect(guide.textContent).toContain('BLE 设备的自动化暂未开放');
    expect(guide.textContent).toContain('分享设备的权限不包含自动化管理');
    const labels = [...guide.querySelectorAll('ion-button')].map(button => button.textContent?.trim());
    expect(labels).toEqual(['打开 Source 控制页', '打开 Target 控制页']);
    expect(fixture.nativeElement.textContent).toContain('暂无可选条件');
    expect(fixture.nativeElement.textContent).toContain('暂无可选动作');
    expect(button('保存自动化').disabled).toBe(true); expect(api.write).not.toHaveBeenCalled();
  });
  it('reports the actual missing source/target permissions rather than blaming a cached Manifest', async () => {
    cachedManifests = {
      source: { ...manifest, fields: [{ id: 1, key: 'temperature', kind: 0, type: 3, access: 5 }] },
      target: { ...manifest, fields: [{ id: 1, key: 'temperature', kind: 0, type: 3, access: 1 }] },
    };
    await service.refresh(); await settled(); await click('新建自动化'); await input('ion-select', '源属性', 'source:1');
    const guide = fixture.nativeElement.querySelector('[aria-label="自动化设备能力引导"]') as HTMLElement;
    expect(guide.textContent).toContain('没有可读取并通知变化'); expect(guide.textContent).toContain('没有可写');
    expect(guide.textContent).not.toContain('尚未取得设备能力');
    expect(fixture.nativeElement.textContent).not.toContain('暂无可选条件');
    expect(fixture.nativeElement.textContent).toContain('暂无可选动作');
    expect(api.write).not.toHaveBeenCalled();
  });
  it('opens the requested control page and refreshes existing cache on return without replacing the unsaved form or writing', async () => {
    delete cachedManifests['target']; await service.refresh(); await settled();
    await click('新建自动化'); await input('ion-input', '名称', '保留未保存名称');
    await input('ion-select', '源属性', 'source:1'); await click('打开 Target 控制页');
    fixture.componentInstance.ionViewWillLeave();
    expect(service.state().ready).toBe(false);
    cachedManifests['target'] = manifest;
    fixture.componentInstance.ionViewWillEnter(); await settled();
    expect(control('ion-input', '名称').value).toBe('保留未保存名称');
    expect(control('ion-select', '源属性').value).toBe('source:1');
    expect(fixture.nativeElement.querySelector('[aria-label="自动化设备能力引导"]')).toBeNull();
    expect(control('ion-select', '目标属性').textContent).toContain('Target · 电源开关');
    expect(api.write).not.toHaveBeenCalled();
  });
  it('requires another physical device even when one cached device has both condition and action capabilities', async () => {
    delete devices['target']; delete cachedManifests['target']; await service.refresh(); await settled();
    await click('新建自动化'); await input('ion-select', '源属性', 'source:1');
    expect(fixture.nativeElement.textContent).toContain('两台不同的所属普通 WiFi 设备');
    expect(button('保存自动化').disabled).toBe(true); expect(api.write).not.toHaveBeenCalled();
  });
  it('preserves a returning draft after a failed list read without mistaking unavailable choices for missing capabilities', async () => {
    delete cachedManifests['target']; await service.refresh(); await settled();
    await click('新建自动化'); await input('ion-input', '名称', '待返回草稿');
    await input('ion-select', '源属性', 'source:1'); await click('打开 Target 控制页');
    fixture.componentInstance.ionViewWillLeave(); cachedManifests['target'] = manifest;
    api.list.mockRejectedValueOnce(new Error('AUTOMATION_UNAVAILABLE'));
    fixture.componentInstance.ionViewWillEnter(); await settled();
    expect(control('ion-input', '名称').value).toBe('待返回草稿');
    expect(service.state().ready).toBe(false); expect(fixture.nativeElement.textContent).toContain('暂时不可用');
    expect(fixture.nativeElement.querySelector('[aria-label="自动化设备能力引导"]')).toBeNull();
    expect(fixture.nativeElement.textContent).not.toContain('暂无可选条件');
    expect(fixture.nativeElement.textContent).not.toContain('暂无可选动作');
    expect(button('保存自动化').disabled).toBe(true); expect(api.write).not.toHaveBeenCalled();
    await click('重新查询自动化');
    expect(service.state().ready).toBe(true); expect(control('ion-input', '名称').value).toBe('待返回草稿');
    expect(control('ion-select', '源属性').value).toBe('source:1');
    expect(fixture.nativeElement.querySelector('[aria-label="自动化设备能力引导"]')).toBeNull();
    expect(api.write).not.toHaveBeenCalled();
  });

  it('renders the list after delayed discard confirmation without a second click or manual detectChanges', async () => {
    await click('新建自动化'); await input('ion-input', '名称', '未保存草稿');
    fixture.autoDetectChanges();
    let dismiss!: (result: { role: string }) => void;
    alerts.create.mockResolvedValueOnce({ present: async () => undefined,
      onDidDismiss: () => new Promise(resolve => { dismiss = resolve; }) });
    const leaving = fixture.componentInstance.leaveView();
    await vi.waitFor(() => expect(dismiss).toBeDefined());
    expect(fixture.nativeElement.querySelector('ion-input[label="名称"]')).not.toBeNull();
    dismiss({ role: 'confirm' }); await leaving;
    expect(fixture.componentInstance.view).toBe('list');
    await vi.waitFor(() => expect(fixture.nativeElement.querySelector('ion-input[label="名称"]')).toBeNull());
    expect(fixture.nativeElement.textContent).toContain('我的自动化');
    expect(api.write).not.toHaveBeenCalled();
  });

  it('renders confirmed configuration and detail before the subsequent list refresh completes', async () => {
    await click('新建自动化'); await input('ion-input', '名称', '先确认再刷新');
    await input('ion-select', '源属性', 'source:1'); await input('ion-select', '目标属性', 'target:1');
    let finishList!: (page: ReturnType<typeof automationPage>) => void;
    api.list.mockImplementationOnce(async () => new Promise<ReturnType<typeof automationPage>>(resolve => { finishList = resolve; }));
    button('保存自动化').click();
    try {
      // Do not use settled(): the deliberately pending list is not the write confirmation.
      await vi.waitFor(() => {
        fixture.detectChanges();
        expect(service.state().refreshing).toBe(true);
        expect(fixture.componentInstance.view).toBe('detail');
        expect(fixture.nativeElement.querySelector('ion-input[label="名称"]')).toBeNull();
        expect(fixture.nativeElement.textContent).toContain('先确认再刷新');
        expect(fixture.nativeElement.textContent).toContain('配置已保存。');
      });
      expect(service.state().busy).toBe(true); expect(service.state().ready).toBe(false);
      expect(service.state().error).toBe(''); expect(service.state().pending).toEqual([]);
      for (const label of ['启用', '编辑', '删除']) expect(button(label).disabled).toBe(true);
      expect(api.write).toHaveBeenCalledTimes(1); expect(api.list).toHaveBeenCalledTimes(2);
    } finally {
      finishList?.(automationPage({ rules: [...replies.values()].map(detail => detail.rule), nextAfter: null }));
    }
    await settled();
    expect(service.state().refreshing).toBe(false); expect(service.state().ready).toBe(true);
    expect(service.state().notice).toBe('配置已保存。'); expect(service.state().refreshError).toBe('');
    expect(fixture.componentInstance.view).toBe('detail'); expect(button('启用').disabled).toBe(false);
    expect(api.write).toHaveBeenCalledTimes(1);
  });

  it('keeps confirmed detail after list failure, disables stale writes and rereads without resubmitting', async () => {
    await click('新建自动化'); await input('ion-input', '名称', '刷新失败仍已保存');
    await input('ion-select', '源属性', 'source:1'); await input('ion-select', '目标属性', 'target:1');
    let failList!: (error: Error) => void;
    api.list.mockImplementationOnce(async () => new Promise<ReturnType<typeof automationPage>>((_resolve, reject) => { failList = reject; }));
    button('保存自动化').click();
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(fixture.componentInstance.view).toBe('detail');
      expect(service.state().refreshing).toBe(true);
      expect(fixture.nativeElement.textContent).toContain('配置已保存。');
    });
    failList(new Error('AUTOMATION_UNAVAILABLE')); await settled();
    const confirmed = service.state().detail;
    expect(confirmed?.rule).toMatchObject({ name: '刷新失败仍已保存', definitionRevision: 1, enabled: false });
    expect(service.state().notice).toBe('配置已保存。'); expect(service.state().error).toBe('');
    expect(service.state().refreshError).not.toBe('');
    expect(fixture.nativeElement.textContent).toContain(service.state().refreshError);
    expect(fixture.nativeElement.textContent).toContain('配置已保存。');
    expect(fixture.componentInstance.view).toBe('detail');
    expect(service.state().busy).toBe(false); expect(service.state().ready).toBe(false);
    expect(service.state().pending).toEqual([]);
    for (const label of ['启用', '编辑', '删除']) expect(button(label).disabled).toBe(true);
    expect(api.write).toHaveBeenCalledTimes(1);

    await click('重新读取列表');
    expect(api.list).toHaveBeenCalledTimes(3); expect(api.write).toHaveBeenCalledTimes(1);
    expect(api.get).not.toHaveBeenCalled();
    expect(fixture.componentInstance.view).toBe('detail'); expect(service.state().detail).toEqual(confirmed);
    expect(service.state().ready).toBe(true); expect(service.state().refreshError).toBe('');
    expect(service.state().notice).toBe('配置已保存。'); expect(service.state().pending).toEqual([]);
    for (const label of ['启用', '编辑', '删除']) expect(button(label).disabled).toBe(false);
  });

  it.each([
    { source: 'source:1', direction: 'rising', condition: { kind: 'boolean-edge', direction: 'rising' } },
    { source: 'source:1', direction: 'falling', condition: { kind: 'boolean-edge', direction: 'falling' } },
    { source: 'source:2', direction: 'above', condition: { kind: 'numeric-threshold', direction: 'above', threshold: 30.5, hysteresis: 1.25 } },
    { source: 'source:2', direction: 'below', condition: { kind: 'numeric-threshold', direction: 'below', threshold: 30.5, hysteresis: 1.25 } },
  ] as { source: string; direction: string; condition: AutomationCondition }[])(
    '$direction: DOM create disabled → enable → read result → disable → reenter', async row => {
      expect(fixture.nativeElement.querySelector('ion-input')).toBeNull();
      await click('新建自动化');
      await input('ion-input', '名称', '房间联动');
      await input('ion-select', '源属性', row.source);
      await input('ion-select', '触发条件', row.direction);
      if (row.condition.kind === 'numeric-threshold') {
        expect(button('保存自动化').disabled).toBe(true);
        await input('ion-input', '触发阈值', '30.5');
        await input('ion-input', '恢复幅度（回差）', '1.25');
      }
      await input('ion-select', '目标属性', 'target:1');
      await input('ion-select', '目标值', false);
      await click('保存自动化');
      expect(api.write).toHaveBeenCalledTimes(1);
      const saved = api.write.mock.calls[0][0];
      expect(saved).toMatchObject({ operation: 'put', body: { expectedRevision: 0, enabled: false,
        target: { value: false }, policyVersion: 2, condition: row.condition } });
      expect(fixture.nativeElement.textContent).toContain('未启用');
      expect(fixture.nativeElement.textContent).toContain('暂无执行记录。保存或启用不等于已经触发。');

      await click('启用');
      expect(api.write.mock.calls[1][0]).toMatchObject({ ruleId: saved.ruleId,
        body: { expectedRevision: 1, enabled: true, condition: row.condition } });
      expect(fixture.nativeElement.textContent).toContain('已启用 · 等待首次数据');

      // Supply an execution reply, not a fabricated device trigger or hardware assertion.
      const enabled = replies.get(saved.ruleId)!;
      replies.set(saved.ruleId, { ...enabled, recentExecutions: [{ executionId: 'execution-one',
        definitionRevision: 2, state: 'acknowledged', createdAtMs: 101, updatedAtMs: 102 }] });
      await click('返回');
      expect(fixture.nativeElement.querySelector('code')).toBeNull();
      await click('详情与结果');
      expect(api.get).toHaveBeenCalledWith(saved.ruleId, expect.any(AbortSignal));
      expect(fixture.nativeElement.textContent).toContain('设备已确认');
      expect(fixture.nativeElement.textContent).toContain('不代表实物动作已完成');
      expect(fixture.nativeElement.querySelector('details').open).toBe(false);

      await click('停用');
      expect(api.write.mock.calls[2][0]).toMatchObject({ ruleId: saved.ruleId,
        body: { expectedRevision: 2, enabled: false, condition: row.condition } });
      expect(fixture.nativeElement.textContent).toContain('未启用');
      fixture.componentInstance.ionViewWillLeave();
      fixture.detectChanges();
      expect(fixture.nativeElement.textContent).not.toContain(saved.ruleId);
      fixture.componentInstance.ionViewWillEnter();
      await settled();
      expect(service.state().rules[0]).toMatchObject({ ruleId: saved.ruleId, definitionRevision: 3,
        enabled: false, condition: row.condition });
      expect(fixture.nativeElement.querySelector('ion-select')).toBeNull();
      await click('详情与结果');
      expect(fixture.nativeElement.textContent).toContain('设备已确认');
      expect(api.write).toHaveBeenCalledTimes(3);
    });

  it('explains float32 boundaries in the editor, list and detail while submitting unmodified decimals', async () => {
    await click('新建自动化'); await input('ion-input', '名称', '低温关闭');
    await input('ion-select', '源属性', 'source:2'); await input('ion-select', '目标属性', 'target:1');
    await input('ion-input', '触发阈值', '24'); await input('ion-input', '恢复幅度（回差）', '0.3');
    expect(fixture.nativeElement.textContent).toContain('历史读数低于 23.7');
    await input('ion-select', '触发条件', 'below'); await input('ion-input', '触发阈值', '22.7');
    await input('ion-select', '目标值', false); await click('保存自动化');
    expect(api.write.mock.calls[0][0]).toMatchObject({ body: { condition: { direction: 'below', threshold: 22.7, hysteresis: 0.3 } } });
    expect(fixture.nativeElement.textContent).toContain('历史读数低于 22.7');
    await click('返回');
    expect(fixture.nativeElement.textContent).toContain('历史读数低于 22.7');
  });
  it('blocks unreachable trigger and reset values when creating or editing, without changing the opposite boundary', async () => {
    await click('新建自动化'); await input('ion-input', '名称', '档位联动');
    await input('ion-select', '源属性', 'source:3'); await input('ion-select', '目标属性', 'target:1');
    await input('ion-input', '触发阈值', '0'); await input('ion-input', '恢复幅度（回差）', '1');
    expect(button('保存自动化').disabled).toBe(true);
    expect(fixture.nativeElement.textContent).toContain('无法回到恢复边界');
    await input('ion-input', '触发阈值', '11');
    expect(button('保存自动化').disabled).toBe(true);
    expect(fixture.nativeElement.textContent).toContain('无法达到触发阈值');
    expect(api.write).not.toHaveBeenCalled();
    await input('ion-input', '触发阈值', '10'); await click('保存自动化'); await click('编辑');
    await input('ion-select', '触发条件', 'below');
    expect(button('保存修改').disabled).toBe(true);
    expect(fixture.nativeElement.textContent).toContain('无法回到恢复边界');
    await input('ion-input', '触发阈值', '0'); await click('保存修改');
    expect(api.write).toHaveBeenCalledTimes(2);
    expect(api.write.mock.calls[1][0]).toMatchObject({ body: { expectedRevision: 1, condition: { direction: 'below', threshold: 0, hysteresis: 1 } } });
  });
  it('still lets the owner stop and retire a previously enabled, unreachable rule', async () => {
    const ruleId = 'existing';
    replies.set(ruleId, automationDetail({ rule: { ruleId, definitionRevision: 1, enabled: true, name: '旧档位',
      source: { deviceId: 'source', key: 'level', valueType: 'uint32', fingerprint: manifest.fingerprint },
      target: { deviceId: 'target', key: 'power', valueType: 'boolean', fingerprint: manifest.fingerprint, value: true },
      condition: { kind: 'numeric-threshold', direction: 'above', threshold: 0, hysteresis: 1 }, policyVersion: 2,
      status: 'waiting-baseline', targetOutcomeUnknown: false, retiredAtMs: null, updatedAtMs: 100 }, recentExecutions: [] }, ruleId));
    await service.refresh(); await settled();
    expect(fixture.nativeElement.textContent).toContain('无法回到恢复边界');
    await click('详情与结果'); await click('停用');
    expect(button('启用').disabled).toBe(true);
    await click('删除');
    expect(api.write).toHaveBeenCalledTimes(2);
    expect(api.write.mock.calls[0][0]).toMatchObject({ ruleId, body: { enabled: false, expectedRevision: 1 } });
    expect(api.write.mock.calls[1][0]).toMatchObject({ ruleId, operation: 'retire', body: { expectedRevision: 2 } });
  });
  it('DOM numeric clearing and source reselection cannot save invalid or stale conditions', async () => {
    await click('新建自动化'); await input('ion-input', '名称', '阈值联动');
    await input('ion-select', '源属性', 'source:2');
    expect(control('ion-select', '触发条件').value).toBe('above');
    await input('ion-select', '目标属性', 'target:1');
    await input('ion-input', '触发阈值', '30');
    for (const value of ['', '0', '-1', '1e309']) {
      await input('ion-input', '恢复幅度（回差）', value);
      expect(button('保存自动化').disabled).toBe(true);
    }
    await input('ion-input', '恢复幅度（回差）', '2');
    expect(button('保存自动化').disabled).toBe(false);
    await input('ion-input', '触发阈值', '');
    expect(button('保存自动化').disabled).toBe(true);
    await input('ion-select', '源属性', 'target:1');
    expect(control('ion-select', '触发条件').value).toBe('rising');
    expect(control('ion-select', '目标属性').value).toBe('');
    expect(fixture.nativeElement.querySelector('ion-input[label="触发阈值"]')).toBeNull();
    expect(button('保存自动化').disabled).toBe(true);
    await input('ion-select', '源属性', 'source:2');
    expect(control('ion-input', '触发阈值').value).toBeNull();
    expect(control('ion-input', '恢复幅度（回差）').value).toBeNull();
    expect(api.write).not.toHaveBeenCalled();
  });
  it('DOM uses display aliases and boolean labels but sends the unchanged stable protocol key/value', async () => {
    devices['source'].displayMetadata = { logicalDeviceId: 'source', revision: 1, name: '玄关感应器', capabilities: [
      { key: 'power', kind: 0, type: 0, displayName: '有人', trueLabel: '检测到人', falseLabel: '无人' } ] };
    devices['target'].displayMetadata = { logicalDeviceId: 'target', revision: 1, name: '客厅灯', capabilities: [
      { key: 'power', kind: 0, type: 0, displayName: '电源开关', trueLabel: '亮', falseLabel: '灭' } ] };
    await service.refresh(); await settled();
    await click('新建自动化'); await input('ion-input', '名称', '进门亮灯');
    await input('ion-select', '源属性', 'source:1'); await input('ion-select', '目标属性', 'target:1');
    expect(control('ion-select', '源属性').textContent).toContain('玄关感应器 · 有人');
    expect(control('ion-select', '目标属性').textContent).toContain('客厅灯 · 电源开关');
    expect(control('ion-select', '触发条件').textContent).toContain('从无人变为检测到人');
    expect(control('ion-select', '目标值').textContent).toContain('亮');
    await click('保存自动化');
    expect(api.write.mock.calls[0][0]).toMatchObject({ body: { source: { deviceId: 'source', key: 'power' },
      target: { deviceId: 'target', key: 'power', value: true }, condition: { kind: 'boolean-edge', direction: 'rising' } } });
    expect(fixture.nativeElement.textContent).toContain('客厅灯 · 电源开关：亮');
  });
  it('DOM name/edit uses fresh CAS, keeps endpoints and explicitly confirms enabled edits', async () => {
    await click('新建自动化'); await input('ion-input', '名称', '  ');
    expect(fixture.nativeElement.textContent).toContain('请输入 1～80 个字符的名称');
    await input('ion-input', '名称', '  开灯联动  ');
    await input('ion-select', '源属性', 'source:1'); await input('ion-select', '目标属性', 'target:1');
    await click('保存自动化');
    const created = api.write.mock.calls[0][0];
    expect(created).toMatchObject({ body: { name: '开灯联动', enabled: false } });
    await click('启用'); await click('编辑');
    await input('ion-input', '名称', ' 开灯联动 ');
    expect(button('保存修改').disabled).toBe(true);
    await fixture.componentInstance.save();
    expect(alerts.create).not.toHaveBeenCalled();
    expect(api.write).toHaveBeenCalledTimes(2);
    expect(fixture.nativeElement.querySelector('ion-select[label="源属性"]')).toBeNull();
    expect(fixture.nativeElement.querySelector('ion-select[label="目标属性"]')).toBeNull();
    expect(button('刷新').disabled).toBe(true);
    await input('ion-input', '名称', '关灯联动'); await input('ion-select', '触发条件', 'falling');
    await input('ion-select', '目标值', false);
    alerts.create.mockResolvedValueOnce({ present: async () => undefined, onDidDismiss: async () => ({ role: 'cancel' }) });
    await click('保存修改'); expect(api.write).toHaveBeenCalledTimes(2);
    await click('保存修改');
    expect(api.write.mock.calls[2][0]).toMatchObject({ ruleId: created.ruleId, body: { expectedRevision: 2,
      enabled: true, name: '关灯联动', source: created.operation === 'put' ? created.body.source : undefined,
      target: created.operation === 'put' ? { ...created.body.target, value: false } : undefined,
      condition: { kind: 'boolean-edge', direction: 'falling' } } });
    expect(fixture.nativeElement.textContent).toContain('关灯联动');
    await click('停用'); expect(api.write.mock.calls[3][0]).toMatchObject({ body: { name: '关灯联动', enabled: false } });
  });
  it('DOM creates and enables opposite On/Off rules on the same target without replacing either rule', async () => {
    for (const [name, direction, value] of [['On rule', 'rising', true], ['Off rule', 'falling', false]] as const) {
      await click('新建自动化'); await input('ion-input', '名称', name);
      await input('ion-select', '源属性', 'source:1'); await input('ion-select', '目标属性', 'target:1');
      await input('ion-select', '触发条件', direction); await input('ion-select', '目标值', value);
      await click('保存自动化'); await click('启用'); await click('返回');
    }
    const rules = [...replies.values()].map(detail => detail.rule);
    expect(new Set(rules.map(rule => rule.ruleId)).size).toBe(2);
    expect(rules.map(rule => [rule.enabled, rule.target.deviceId, rule.target.value, rule.condition])).toEqual([
      [true, 'target', true, { kind: 'boolean-edge', direction: 'rising' }],
      [true, 'target', false, { kind: 'boolean-edge', direction: 'falling' }],
    ]);
    expect(fixture.nativeElement.querySelectorAll('.rule-card')).toHaveLength(2);
    expect(api.write).toHaveBeenCalledTimes(4);
  });
  it('DOM keeps opposite temperature rules independent across reentry, editing and disabling', async () => {
    const pair = [
      { name: '升温开启', direction: 'above', value: true, threshold: 30, trigger: '升至 30 或以上' },
      { name: '降温关闭', direction: 'below', value: false, threshold: 28, trigger: '降至 28 或以下' },
    ] as const;
    for (const { name, direction, value, threshold } of pair) {
      await click('新建自动化'); await input('ion-input', '名称', name);
      await input('ion-select', '源属性', 'source:2'); await input('ion-select', '触发条件', direction);
      await input('ion-input', '触发阈值', String(threshold)); await input('ion-input', '恢复幅度（回差）', '1');
      await input('ion-select', '目标属性', 'target:1'); await input('ion-select', '目标值', value);
      expect(fixture.nativeElement.querySelector('.threshold-warning')).toBeNull();
      await click('保存自动化'); await click('启用'); await click('返回');
    }
    expect(api.write).toHaveBeenCalledTimes(4);
    const [aboveId, belowId] = [api.write.mock.calls[0][0].ruleId, api.write.mock.calls[2][0].ruleId];
    expect(aboveId).not.toBe(belowId);
    const originalAbove = structuredClone(replies.get(aboveId)!.rule);
    async function reenter() {
      fixture.componentInstance.ionViewWillLeave(); fixture.detectChanges();
      expect(fixture.nativeElement.querySelector('.rule-card')).toBeNull();
      fixture.componentInstance.ionViewWillEnter(); await settled();
      expect(fixture.nativeElement.querySelectorAll('.rule-card')).toHaveLength(2);
    }
    function card(name: string): HTMLElement {
      return [...fixture.nativeElement.querySelectorAll('.rule-card')]
        .find(node => node.querySelector('h3')?.textContent?.trim() === name)!;
    }
    await reenter();
    for (const { name, direction, value, trigger, threshold } of pair) {
      const ruleId = direction === 'above' ? aboveId : belowId;
      expect(service.state().rules.find(rule => rule.ruleId === ruleId)).toMatchObject({
        name, enabled: true, definitionRevision: 2, status: 'waiting-baseline',
        source: { deviceId: 'source', key: 'temperature', valueType: 'float32' },
        condition: { kind: 'numeric-threshold', direction, threshold, hysteresis: 1 },
        target: { deviceId: 'target', key: 'power', value },
      });
      expect(card(name).querySelector('.rule-status')?.textContent).toContain('已启用');
      expect(card(name).textContent).toContain(trigger);
      expect(card(name).textContent).toContain(value ? '电源开关：开' : '电源开关：关');
    }
    card('降温关闭').querySelector('ion-button')!.click(); await settled();
    expect(api.get).toHaveBeenLastCalledWith(belowId, expect.any(AbortSignal));
    await click('编辑'); await input('ion-input', '恢复幅度（回差）', '2'); await click('保存修改');
    expect(api.write.mock.calls[4][0]).toMatchObject({ ruleId: belowId, body: { expectedRevision: 2,
      enabled: true, condition: { direction: 'below', threshold: 28, hysteresis: 2 }, target: { value: false } } });
    await click('停用'); await reenter();
    expect(api.write).toHaveBeenCalledTimes(6);
    expect(api.write.mock.calls[5][0]).toMatchObject({ ruleId: belowId, body: { expectedRevision: 3, enabled: false } });
    expect(service.state().rules.find(rule => rule.ruleId === belowId)).toMatchObject({
      enabled: false, definitionRevision: 4, status: 'disabled', target: { value: false },
      condition: { kind: 'numeric-threshold', direction: 'below', threshold: 28, hysteresis: 2 },
    });
    expect(service.state().rules.find(rule => rule.ruleId === aboveId)).toEqual(originalAbove);
    expect(card('升温开启').querySelector('.rule-status')?.textContent).toContain('已启用');
    expect(card('降温关闭').querySelector('.rule-status')?.textContent).toContain('未启用');
  });
  it('warns about overlapping opposite actions and keeps both definitions when activation is rejected', async () => {
    for (const direction of ['above', 'below']) {
      await click('新建自动化'); await input('ion-input', '名称', direction === 'above' ? '开启风扇' : '关闭风扇');
      await input('ion-select', '源属性', 'source:2'); await input('ion-select', '触发条件', direction);
      await input('ion-input', '触发阈值', '30'); await input('ion-input', '恢复幅度（回差）', '1');
      await input('ion-select', '目标属性', 'target:1');
      const warning = () => fixture.nativeElement.querySelector('.threshold-warning')?.textContent;
      expect(warning()).toBeUndefined(); // Same target value.
      if (direction === 'above') {
        await click('保存自动化'); await click('启用'); await click('返回');
      } else {
        await input('ion-select', '目标值', false);
        expect(warning()).toContain('开启风扇');
        expect(warning()).toContain('下降阈值需小于 30');
        await input('ion-input', '触发阈值', '31'); expect(warning()).toContain('小于 30');
        await input('ion-input', '触发阈值', '28'); expect(warning()).toBeUndefined();
        await input('ion-input', '触发阈值', '30'); await click('保存自动化');
      }
    }
    const before = structuredClone(service.state().rules);
    api.write.mockRejectedValueOnce(new HttpErrorResponse({ status: 409, error: { errorCode: 'AUTOMATION_TARGET_CONFLICT' } }));
    await click('启用');
    expect(fixture.nativeElement.querySelector('[role=alert]')?.textContent).toContain('可能同时触发');
    expect(service.state().rules).toEqual(before);
    expect(service.state().detail?.rule).toMatchObject({ name: '关闭风扇', enabled: false });
    expect(await client.pending()).toEqual([]);
    expect(fixture.nativeElement.querySelector('.pending')).toBeNull();
    expect(api.write).toHaveBeenCalledTimes(4);
  });
  it('DOM keeps the opposite rule visible when a pending create has no detail yet', async () => {
    await fillCreate(); await click('保存自动化'); await click('启用'); await click('返回');
    const on = [...replies.values()][0];
    await fillCreate(); await input('ion-input', '名称', '关闭');
    await input('ion-select', '触发条件', 'falling'); await input('ion-select', '目标值', false);
    api.write.mockRejectedValueOnce(new Error('network lost'));
    await click('保存自动化'); await click('取消'); await click('详情与结果');
    const [pending] = await client.pending();
    expect(pending.ruleId).not.toBe(on.rule.ruleId);
    await click('查询原请求');
    expect(api.get).toHaveBeenLastCalledWith(pending.ruleId, expect.any(AbortSignal));
    expect(service.state().detail).toEqual(on);
    expect(fixture.nativeElement.querySelector('.rule-detail h2')?.textContent).toContain(on.rule.name);
    expect(fixture.nativeElement.textContent).toContain('尚未确认原写入');
    expect(await client.pending()).toEqual([pending]);
    expect(api.write).toHaveBeenCalledTimes(3);
  });
  it('DOM returns to the list if the pending create being viewed can no longer be found', async () => {
    await fillCreate();
    api.write.mockImplementationOnce(async (intent, signal) => {
      await createApi().write(intent, signal);
      throw new Error('lost response');
    });
    await click('保存自动化'); await click('取消'); await click('刷新'); await click('详情与结果');
    const [pending] = await client.pending();
    expect(service.state().detail?.rule.ruleId).toBe(pending.ruleId);
    replies.clear();
    await click('查询原请求');
    expect(fixture.componentInstance.view).toBe('list');
    expect(fixture.nativeElement.querySelector('.rule-list')).not.toBeNull();
    expect(service.state().detail).toBeUndefined();
    expect(await client.pending()).toEqual([pending]);
    expect(api.write).toHaveBeenCalledTimes(1);
  });
  it('DOM distinguishes a pending command on the target from this rule’s own execution history', async () => {
    for (const [id, direction, value] of [['on', 'rising', true], ['off', 'falling', false]] as const) {
      replies.set(id, automationDetail({ rule: { ruleId: id, definitionRevision: 3, enabled: true,
        source: { deviceId: 'source', key: 'power', fingerprint: manifest.fingerprint, valueType: 'boolean' },
        target: { deviceId: 'target', key: 'power', fingerprint: manifest.fingerprint, valueType: 'boolean', value },
        condition: { kind: 'boolean-edge', direction }, policyVersion: 2,
        status: 'execution-unknown', targetOutcomeUnknown: true, retiredAtMs: null, updatedAtMs: 200 },
        recentExecutions: [{ executionId: id, definitionRevision: value ? 2 : 3,
          state: value ? 'acknowledged' : 'outcome_unknown', createdAtMs: 120, updatedAtMs: 130 }] }, id));
    }
    await click('刷新');
    const cards = [...fixture.nativeElement.querySelectorAll('.rule-card')];
    expect(cards).toHaveLength(2);
    for (const card of cards) {
      expect(card.querySelector('.rule-status').textContent).toContain('目标设备有待确认的动作');
      expect(card.textContent).not.toContain('上次执行待确认');
    }
    expect(fixture.nativeElement.querySelector('.help').textContent).toContain('每条规则独立计时');
    await click('详情与结果');
    expect(fixture.nativeElement.querySelector('.rule-detail [role="status"]').textContent).toContain('可能来自其他规则');
    const history = fixture.nativeElement.querySelector('.execution-list').textContent;
    expect(history).toContain('旧配置 2');
    expect(history).toContain('设备已确认');
    expect(history).not.toContain('结果未知');
    await click('返回');
    fixture.nativeElement.querySelectorAll('.rule-card')[1].querySelector('ion-button').click();
    await settled();
    expect(fixture.nativeElement.querySelector('.execution-list').textContent).toContain('结果未知');
    expect(fixture.nativeElement.querySelector('.execution-list').textContent).not.toContain('旧配置');
    expect(api.write).not.toHaveBeenCalled();
  });
  it('DOM retired history retains the UNKNOWN warning and never writes to settle it', async () => {
    const ruleId = 'retired-unknown';
    replies.set(ruleId, automationDetail({ rule: { ruleId, definitionRevision: 2, enabled: false,
      source: { deviceId: 'source', key: 'power', fingerprint: manifest.fingerprint, valueType: 'boolean' },
      target: { deviceId: 'target', key: 'power', fingerprint: manifest.fingerprint, valueType: 'boolean', value: true },
      condition: { kind: 'boolean-edge', direction: 'rising' }, policyVersion: 2,
      status: 'retired', targetOutcomeUnknown: true, retiredAtMs: 200, updatedAtMs: 200 }, recentExecutions: [] }, ruleId));
    const before = structuredClone(replies.get(ruleId));
    await click('已删除记录');
    expect(fixture.nativeElement.querySelector('.rule-status').textContent).toContain('已删除 · 目标设备有待确认的动作');
    expect(fixture.nativeElement.textContent).toContain('暂时不要重复创建规则');
    await click('详情与结果'); await click('刷新');
    expect(replies.get(ruleId)).toEqual(before); expect(api.write).not.toHaveBeenCalled();
    expect(service.state().detail?.rule.targetOutcomeUnknown).toBe(true);
  });
  it('DOM deletion is confirmed soft retirement, with a read-only history not a second executable list', async () => {
    await click('新建自动化'); await input('ion-input', '名称', '删除对照');
    await input('ion-select', '源属性', 'source:1'); await input('ion-select', '目标属性', 'target:1');
    await click('保存自动化'); const created = api.write.mock.calls[0][0];
    await click('删除'); expect(api.write.mock.calls[1][0]).toMatchObject({ ruleId: created.ruleId,
      operation: 'retire', body: { expectedRevision: 1 } });
    expect(fixture.nativeElement.textContent).not.toContain('删除对照');
    await click('已删除记录'); expect(fixture.nativeElement.textContent).toContain('删除对照');
    expect(fixture.nativeElement.querySelector('ion-input')).toBeNull();
    await click('详情与结果'); expect(fixture.nativeElement.textContent).toContain('已删除');
    for (const label of ['启用', '停用', '编辑', '删除']) expect([...fixture.nativeElement.querySelectorAll('ion-button')]
      .some((element: HTMLElement) => element.textContent?.trim() === label)).toBe(false);
    expect(replies.get(created.ruleId)?.rule.definitionRevision).toBe(2);
  });
  async function fillCreate(): Promise<void> {
    await click('新建自动化'); await input('ion-input', '名称', '温控');
    await input('ion-select', '源属性', 'source:1'); await input('ion-select', '目标属性', 'target:1');
  }
  it.each(['list', 'journal'])('DOM leaves the create editor after a confirmed GET even if the %s read fails', async failed => {
    await fillCreate();
    api.write.mockImplementationOnce(async (intent, signal) => {
      await createApi().write(intent, signal); // Committed, but the response never reached the client.
      throw new Error('lost response');
    });
    await click('保存自动化');
    const [intent] = service.state().pending;
    expect(button('保存自动化').disabled).toBe(true);
    if (failed === 'list') api.list.mockRejectedValueOnce(new Error('offline'));
    else vi.spyOn(client, 'pending').mockRejectedValueOnce(new Error('storage unavailable'));
    await click('查询原请求');
    expect(fixture.componentInstance.view).toBe('detail');
    expect(fixture.nativeElement.querySelector('ion-input')).toBeNull();
    expect(service.state()).toMatchObject({ ready: false, detail: replies.get(intent.ruleId), pending: [], error: '' });
    expect(fixture.nativeElement.textContent).toContain('已核对原请求');
    expect(button('启用').disabled).toBe(true);
    await click('重新读取列表');
    expect(service.state()).toMatchObject({ ready: true, refreshError: '', rules: [replies.get(intent.ruleId)!.rule] });
    expect(api.get).toHaveBeenCalledTimes(1); expect(api.write).toHaveBeenCalledTimes(1);
    expect(await client.pending()).toEqual([]);
  });
  it('DOM retains the exact retried toggle and blocks the stale list until a read-only refresh succeeds', async () => {
    await fillCreate(); await click('保存自动化'); await click('返回');
    api.write.mockRejectedValueOnce(new Error('offline')); await click('启用');
    const [intent] = service.state().pending;
    api.list.mockRejectedValueOnce(new Error('offline')); await click('恢复同一请求');
    expect(api.write.mock.calls[2][0]).toEqual(intent);
    expect(service.state()).toMatchObject({ ready: false, rules: [], pending: [], error: '',
      detail: { rule: { enabled: true, definitionRevision: 2 } } });
    expect(button('停用').disabled).toBe(true);
    await click('返回'); expect(fixture.nativeElement.querySelector('.rule-card')).toBeNull();
    await click('重新读取列表'); expect(button('停用').disabled).toBe(false);
    expect(api.write).toHaveBeenCalledTimes(3); expect(api.get).toHaveBeenCalledTimes(1);
  });
  it('DOM shows a concurrent edit for explicit review despite a failed list, without overwriting or dropping the intent', async () => {
    await fillCreate(); await click('保存自动化'); await click('编辑');
    await input('ion-input', '名称', '本机修改');
    api.write.mockRejectedValueOnce(new Error('lost response')); await click('保存修改');
    const [intent] = service.state().pending;
    const newer = structuredClone(replies.get(intent.ruleId)!);
    newer.rule.definitionRevision++; newer.rule.name = '其他终端修改'; replies.set(intent.ruleId, newer);
    api.list.mockRejectedValueOnce(new Error('offline')); await click('恢复同一请求');
    expect(fixture.componentInstance.view).toBe('detail');
    expect(service.state()).toMatchObject({ detail: newer, reviewed: intent, pending: [intent], ready: false, error: '' });
    expect(fixture.nativeElement.textContent).toContain('规则已存在较新配置');
    expect(await client.pending()).toEqual([intent]);
    await click('重新读取列表'); expect(button('编辑').disabled).toBe(true);
    const latest = structuredClone(newer);
    latest.rule.definitionRevision++; latest.rule.name = '再次更新'; replies.set(intent.ruleId, latest);
    await click('已核对，停止本机跟踪');
    expect(await client.pending()).toEqual([]); expect(button('编辑').disabled).toBe(false);
    expect(service.state()).toMatchObject({ detail: latest, rules: [latest.rule], reviewed: undefined });
    expect(api.write).toHaveBeenCalledTimes(2);
  });
  it('DOM unknown create keeps exact original named request, not the subsequently changed form', async () => {
    await click('新建自动化'); await input('ion-input', '名称', '原名称');
    await input('ion-select', '源属性', 'source:1'); await input('ion-select', '目标属性', 'target:1');
    api.write.mockRejectedValueOnce(new Error('network lost'));
    await click('保存自动化'); const original = structuredClone(api.write.mock.calls[0][0]);
    expect(service.state().pending).toEqual([original]);
    expect(fixture.nativeElement.textContent).toContain('有保存结果待确认');
    await input('ion-input', '名称', '不能替换原请求'); expect(button('保存自动化').disabled).toBe(true);
    await click('查询原请求'); expect(api.write).toHaveBeenCalledTimes(1);
    await click('恢复同一请求'); expect(api.write).toHaveBeenCalledTimes(2);
    expect(api.write.mock.calls[1][0]).toEqual(original);
    expect(service.state().pending).toEqual([]);
    expect(fixture.nativeElement.textContent).toContain('原名称');
    expect(fixture.nativeElement.querySelector('ion-input')).toBeNull();
  });
  it('DOM uint32 target has no zero default, checks cached range and saves/edits exact values and CAS', async () => {
    devices['target'].displayMetadata = { logicalDeviceId: 'target', revision: 1, name: '客厅风扇', capabilities: [
      { key: 'level', kind: 0, type: 2, displayName: '风速档位' } ] };
    await service.refresh(); await settled();
    await click('新建自动化'); await input('ion-input', '名称', '进门调风速');
    expect(control('ion-select', '目标值').disabled).toBe(true);
    await input('ion-select', '源属性', 'source:1'); await input('ion-select', '目标属性', 'target:3');
    expect(fixture.nativeElement.querySelector('ion-select[label="目标值"]')).toBeNull();
    expect(control('ion-input', '目标值').value).toBe(''); expect(button('保存自动化').disabled).toBe(true);
    expect(fixture.nativeElement.textContent).toContain('最小值 0'); expect(fixture.nativeElement.textContent).toContain('最大值 10');
    expect(fixture.nativeElement.textContent).toContain('步长 2');
    for (const value of ['', '-0', '-1', '1.5', '3', '11', '1e309']) {
      await input('ion-input', '目标值', value); expect(button('保存自动化').disabled).toBe(true);
    }
    await input('ion-input', '目标值', '0'); await click('保存自动化');
    const created = api.write.mock.calls[0][0];
    expect(created).toMatchObject({ operation: 'put', body: { expectedRevision: 0, enabled: false,
      target: { deviceId: 'target', key: 'level', valueType: 'uint32', value: 0 }, policyVersion: 2 } });
    expect(fixture.nativeElement.textContent).toContain('客厅风扇 · 风速档位：0');
    await click('编辑'); expect(control('ion-input', '目标值').value).toBe(0);
    expect(fixture.nativeElement.querySelector('ion-select[label="目标属性"]')).toBeNull();
    await input('ion-input', '目标值', '10'); await click('保存修改');
    expect(api.write.mock.calls[1][0]).toMatchObject({ ruleId: created.ruleId, body: { expectedRevision: 1, enabled: false,
      target: { deviceId: 'target', key: 'level', valueType: 'uint32', value: 10 } } });
    expect(fixture.nativeElement.textContent).toContain('客厅风扇 · 风速档位：10');
    await click('启用'); expect(api.write.mock.calls[2][0]).toMatchObject({ ruleId: created.ruleId,
      body: { expectedRevision: 2, enabled: true, target: { valueType: 'uint32', value: 10 } } });
  });
  it('DOM switching target type clears numeric input, and unknown numeric create retries the exact old value', async () => {
    await click('新建自动化'); await input('ion-input', '名称', '原档位'); await input('ion-select', '源属性', 'source:1');
    await input('ion-select', '目标属性', 'target:3'); await input('ion-input', '目标值', '5');
    await input('ion-select', '目标属性', 'target:1'); expect(control('ion-select', '目标值').value).toBe(true);
    await input('ion-select', '目标属性', 'target:3'); expect(control('ion-input', '目标值').value).toBe('');
    expect(button('保存自动化').disabled).toBe(true); await input('ion-input', '目标值', '0');
    api.write.mockRejectedValueOnce(new Error('lost numeric response')); await click('保存自动化');
    const original = structuredClone(api.write.mock.calls[0][0]); expect(service.state().pending).toEqual([original]);
    await input('ion-input', '目标值', '9'); await input('ion-input', '名称', '不得替换原请求');
    expect(button('保存自动化').disabled).toBe(true); await click('查询原请求'); expect(api.write).toHaveBeenCalledTimes(1);
    await click('恢复同一请求'); expect(api.write.mock.calls[1][0]).toEqual(original);
    expect(service.state().pending).toEqual([]); expect(fixture.nativeElement.textContent).toContain('Target · level：0');
    expect(fixture.nativeElement.textContent).toContain('原档位');
  });
});
