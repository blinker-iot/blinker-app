import { HTTP_INTERCEPTORS, HttpBackend, provideHttpClient, withInterceptorsFromDi } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { collectFeedbackDiagnosticSnapshot, resetFeedbackHistory } from '../../feedback/feedback-diagnostics';
import { AlertController, NavController } from '@ionic/angular';
import { provideIonicAngular } from '@ionic/angular/standalone';
import { BehaviorSubject, Subject } from 'rxjs';
import { API } from '../../../configs/api.config';
import { DEVICE_CONSOLE_HOST } from '../../../core/device-v2/console-host';
import { ServerInterceptor } from '../../../core/injectable/server.interceptor';
import type { AuthData } from '../../../core/model/data.model';
import type { BlinkerDevice } from '../../../core/model/device.model';
import { bindAuthSessionScope, captureAuthSessionScope } from '../../../core/services/auth-session-scope';
import type { DataService } from '../../../core/services/data.service';
import { DeviceConsoleService } from '../../../core/services/device-console.service';
import { DevicePanelService } from '../../../core/services/device-panel.service';
import { DeviceService } from '../../../core/services/device.service';
import type { PanelCard } from '../../../device/v2/widgets/widget-kit';
import { CustomPanelEditorComponent } from './custom-panel-editor.component';

// Exercise the production template and real HttpClient cancellation. The empty
// runtime is only a preview asset fixture: it cannot execute atoms or device I/O.
// No closed RxJS observer or private generation handler is invoked by these tests.
describe('QA5 custom editor generation owner and cancellation production template', () => {
  let fixture: ComponentFixture<CustomPanelEditorComponent> | undefined;
  let http: HttpTestingController;
  let host: { authenticated: boolean; sessionVersion: number;
    activeChanges: BehaviorSubject<boolean>; sessionChanges: Subject<void> };

  function device(id: string, saved: string): BlinkerDevice {
    return { id, deviceName: id, config: { mode: 'bbp2', broker: '', customName: id,
      customPanel: { version: 1, theme: 'natural', html: `<main><p>${saved}</p></main>` } },
      data: {}, storage: {}, subject: new Subject() };
  }

  function card(value = false): PanelCard {
    return { widget: { widgetId: 'power-widget', endpointKey: 'power', type: 'switch', variant: 'toggle',
      title: 'Power', grid: { x: 0, y: 0, width: 2, height: 2 } },
      field: { id: 1, key: 'power', role: 'property', valueType: 'boolean', readable: true,
        writable: true, notifies: true, value }, value, display: String(value), draft: '', error: '', disabled: false };
  }

  beforeEach(async () => {
    host = { authenticated: true, sessionVersion: 1,
      activeChanges: new BehaviorSubject(true), sessionChanges: new Subject<void>() };
    // Exercise the normal Gateway text error and 401 handling without persisting a session.
    const scope = captureAuthSessionScope();
    const session = {
      auth: { accessToken: 'fixture-a', refreshToken: 'fixture-r', tokenType: 'bearer' },
      authDataChanged: host.sessionChanges, sessionEpoch: host.sessionVersion,
      async replaceAuthData(_old: unknown, tokens: AuthData) {
        bindAuthSessionScope(tokens, scope, () => true);
        this.auth = tokens;
        this.authDataChanged.next();
        return true;
      },
    };
    bindAuthSessionScope(session.auth, scope, () => true);
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ script: '', styles: '' }) })));
    await TestBed.configureTestingModule({ imports: [CustomPanelEditorComponent], providers: [
      provideIonicAngular({ animated: false }), provideHttpClient(withInterceptorsFromDi()), provideHttpClientTesting(),
      { provide: HTTP_INTERCEPTORS, multi: true, deps: [HttpBackend, NavController],
        useFactory: (backend: HttpBackend, nav: NavController) =>
          new ServerInterceptor(backend, nav, session as unknown as DataService) },
      { provide: DEVICE_CONSOLE_HOST, useValue: host },
      { provide: DeviceService, useValue: { saveDeviceConfig: vi.fn() } },
      { provide: DevicePanelService, useValue: { save: vi.fn(), install: vi.fn() } },
      { provide: DeviceConsoleService, useValue: { save: vi.fn() } },
      { provide: NavController, useValue: { navigateRoot: vi.fn() } },
      { provide: AlertController, useValue: { create: vi.fn() } },
    ] }).compileComponents();
    http = TestBed.inject(HttpTestingController);
  });

  afterEach(() => {
    if (fixture && !fixture.componentRef.hostView.destroyed) fixture.destroy();
    fixture = undefined;
    http.verify({ ignoreCancelled: true });
    TestBed.resetTestingModule();
    vi.unstubAllGlobals();
  });

  function render(model = device('device-a', 'saved-A')) {
    fixture = TestBed.createComponent(CustomPanelEditorComponent);
    const f = fixture;
    const busy = vi.fn();
    f.componentInstance.busy.subscribe(busy);
    f.componentRef.setInput('device', model);
    f.componentRef.setInput('cards', [card()]);
    f.componentRef.setInput('ready', true);
    f.detectChanges();
    const detect = () => { f.changeDetectorRef.markForCheck(); f.detectChanges(); };
    const generate = () => {
      const button = f.nativeElement.querySelector('.generate-button') as HTMLButtonElement;
      expect(button.disabled).toBe(false);
      button.click(); detect();
      return http.expectOne({ method: 'POST', url: API.INTERFACE_WORKFLOW });
    };
    return { f, busy, detect, generate,
      preview: () => f.componentInstance.preview?.html,
      setInput: (name: string, value: unknown) => { f.componentRef.setInput(name, value); detect(); },
      cancel: () => {
        const button = [...f.nativeElement.querySelectorAll('.preview-loading button') as NodeListOf<HTMLButtonElement>]
          .find(item => item.textContent?.trim() === '取消生成');
        expect(button).toBeDefined(); button!.click(); detect();
      },
    };
  }

  it('distinguishes a streamed failure from cancellation without a duplicate on teardown', async () => {
    resetFeedbackHistory();
    const t = render();
    t.generate().flush(JSON.stringify({ type: 'error', code: 'INTERFACE_AI_ACCESS_DENIED', message: 'private' }));
    t.detect();
    const next = t.generate();
    t.f.componentInstance.cancel();
    expect(next.cancelled).toBe(true);
    const events = (await collectFeedbackDiagnosticSnapshot())!.events.filter(e => e.kind === 'ai');
    expect(events.map(e => e.code)).toEqual(['AI_CUSTOM_ACCESS_DENIED', 'AI_CUSTOM_CANCELLED']);
    expect(JSON.stringify(events)).not.toContain('private');
    resetFeedbackHistory();
  });

  function complete(html: string) {
    return JSON.stringify({ type: 'complete', mode: 'custom', data: { html } });
  }

  it.each([
    ['unknown-before', '{"type":"unexpected"}\n' + complete('<html>new</html>')],
    ['unknown-stage', '{"type":"stage","mode":"custom","stage":"generate"}\n' + complete('<html>new</html>')],
    ['missing-stage', '{"type":"stage","mode":"custom"}\n' + complete('<html>new</html>')],
    ['duplicate-stage', '{"type":"stage","stage":"html"}\n'.repeat(2) + complete('<html>new</html>')],
    ['unknown-after', complete('<html>new</html>') + '\n{"type":"unexpected"}'],
    ['stage-after', complete('<html>new</html>') + '\n{"type":"stage","mode":"custom","stage":"html"}'],
    ['duplicate-complete', complete('<html>new</html>') + '\n' + complete('<html>other</html>')],
    ['wrong-mode', '{"type":"complete","mode":"component","data":{"html":"new"}}'],
    ['null-event', 'null\n' + complete('<html>new</html>')],
    ['error-after', complete('<html>new</html>') + '\n{"type":"error","code":"INTERFACE_AI_BUSY"}'],
  ])('rejects %s without replacing the saved preview or input', (_kind, body) => {
    const t = render(), good = t.preview(), editor = t.f.componentInstance;
    editor.prompt = '保留我的输入';
    t.generate().flush(body); t.detect();
    expect(editor.error).toContain('未通过校验');
    expect(t.preview()).toBe(good);
    expect(editor.prompt).toBe('保留我的输入');
    expect(editor.message).not.toContain('界面已生成');
    expect(t.busy).toHaveBeenLastCalledWith(false);
    http.expectNone(API.INTERFACE_WORKFLOW);
  });

  it('retains the last generated draft after a duplicated stage and accepts a fresh request', () => {
    const t = render(), editor = t.f.componentInstance;
    const stage = '{"type":"stage","mode":"custom","stage":"html","progress":1}\n';
    t.generate().flush(complete('<html>draft-A</html>')); t.detect();
    editor.prompt = '保留开关';
    t.generate().flush(stage + stage + complete('<html>discard</html>')); t.detect();
    expect(editor.error).toContain('未通过校验');
    expect(t.preview()).toContain('draft-A');
    expect(editor.prompt).toBe('保留开关');
    http.expectNone(API.INTERFACE_WORKFLOW);
    const retry = t.generate();
    expect(retry.request.body.html).toContain('draft-A');
    retry.flush(stage + complete('<html>draft-B</html>')); t.detect();
    expect(t.preview()).toContain('draft-B');
    expect(editor.error).toBe('');
  });

  it('accepts a single stage followed by one final custom completion', () => {
    const t = render();
    t.generate().flush('{"type":"stage","mode":"custom","stage":"html"}\n'
      + complete('<html>new-final</html>') + '\n'); t.detect();
    expect(t.preview()).toContain('new-final');
    expect(t.f.componentInstance.error).toBe('');
    expect(t.f.componentInstance.message).toContain('界面已生成');
  });

  it.each(['demo', 'signed-out', 'shared-editor'] as const)('refuses custom AI for %s without changing the draft', kind => {
    const model = device('device-a', 'saved-A');
    if (kind === 'demo') model.config.isPreview = true;
    if (kind === 'signed-out') host.authenticated = false;
    if (kind === 'shared-editor') Object.assign(model.config, { isShared: true, canEditConsole: true });
    const t = render(model), editor = t.f.componentInstance;
    const button = t.f.nativeElement.querySelector('.generate-button') as HTMLButtonElement;
    editor.prompt = '我的要求';
    if (kind === 'shared-editor') {
      expect(button.disabled).toBe(true);
      editor.generate();
      expect(editor.canApply).toBe(true);
    } else {
      button.click(); t.detect();
      expect(t.f.nativeElement.querySelector('[role="alert"]')?.textContent).toContain('登录');
    }
    expect(editor.prompt).toBe('我的要求');
    expect(t.preview()).toContain('saved-A');
    expect(t.busy).not.toHaveBeenCalled();
    http.expectNone(API.INTERFACE_WORKFLOW);
  });

  it.each([
    ['INTERFACE_AI_ACCESS_DENIED', '模型使用权限'],
    ['INTERFACE_AI_REGION_MISMATCH', '服务区域'],
    ['INTERFACE_AI_QUOTA_EXCEEDED', '额度不足'],
    ['INTERFACE_AI_AUTH_EXPIRED', '登录已失效'],
    ['INTERFACE_AI_BUSY', '正忙'],
    ['INTERFACE_AI_RATE_LIMIT', '频繁'],
    ['INTERFACE_AI_UNAVAILABLE', '暂不可用'],
    ['INTERFACE_AI_OUTPUT_TOO_LARGE', '过长'],
    ['INTERFACE_AI_REQUEST_PENDING', '尚未确认'],
    ['INTERFACE_AI_TIMEOUT', '超时'],
    ['INTERFACE_AI_INCOMPLETE', '未完整返回'],
    ['AILY_TIMEOUT', '请勿重复生成'],
    ['AILY_UNAVAILABLE', '请勿重复生成'],
  ])('handles a custom NDJSON %s without another POST or replacing the last draft', (code, expected) => {
    const t = render();
    t.generate().flush(complete('<html>draft-A</html>')); t.detect();
    t.f.componentInstance.prompt = '再调整';
    const request = t.generate();
    expect(request.request.body.mode).toBe('custom');
    expect(request.request.body.html).toContain('draft-A');
    request.flush([
      JSON.stringify({ type: 'stage', mode: 'custom', stage: 'html' }),
      JSON.stringify({ type: 'error', code, message: 'PRIVATE_DIAGNOSTIC' }),
    ].join('\n') + '\n');
    t.detect();
    const notice = t.f.nativeElement.querySelector('[role="alert"]')?.textContent;
    expect(notice).toContain(expected);
    expect(notice).not.toMatch(/PRIVATE_DIAGNOSTIC|INTERFACE_AI_|请重试/);
    if (['INTERFACE_AI_RATE_LIMIT', 'INTERFACE_AI_UNAVAILABLE', 'INTERFACE_AI_OUTPUT_TOO_LARGE',
      'INTERFACE_AI_QUOTA_EXCEEDED', 'INTERFACE_AI_ACCESS_DENIED', 'INTERFACE_AI_AUTH_EXPIRED'].includes(code)) {
      expect(notice).toContain('消耗额度');
      expect(notice).not.toMatch(/请稍后再试|简化需求后重试/);
    }
    if (['INTERFACE_AI_REQUEST_PENDING', 'INTERFACE_AI_TIMEOUT', 'INTERFACE_AI_INCOMPLETE'].includes(code)) {
      expect(notice).toContain('请勿重复生成');
      expect(t.f.nativeElement.querySelector('.generate-button').disabled).toBe(false);
    }
    expect(t.preview()).toContain('draft-A');
    expect(t.f.componentInstance.prompt).toBe('再调整');
    expect(t.busy).toHaveBeenLastCalledWith(false);
    http.expectNone(API.AUTH.REFRESH);
    http.expectNone(API.INTERFACE_WORKFLOW);
  });

  it.each([
    [403, 'INTERFACE_AI_ACCESS_DENIED', '模型使用权限'],
    [403, 'SERVICE_REGION_MISMATCH', '服务区域'],
    [403, 'INTERFACE_AI_QUOTA_EXCEEDED', '额度不足'],
    [403, 'INTERFACE_AI_GENERATION_FAILED', '具体原因尚未确认'],
    [403, '', '具体原因尚未确认'],
    [429, 'INTERFACE_AI_BUSY', '正忙'],
    [429, 'INTERFACE_AI_RATE_LIMIT', '频繁'],
    [503, 'INTERFACE_AI_UNAVAILABLE', '暂不可用'],
    [504, 'AILY_TIMEOUT', '账号验证超时'],
    [502, 'AILY_UNAVAILABLE', '账号验证服务暂不可用'],
    [502, 'AILY_INVALID_RESPONSE', '账号验证服务暂不可用'],
    [502, 'AILY_INVALID_ME_RESPONSE', '账号验证服务暂不可用'],
    [502, 'AILY_IDENTITY_INVALIDATED', '账号状态已变化'],
    [502, '', '请勿重复生成'],
    [504, '', '请勿重复生成'],
  ] as const)('handles HTTP %i code "%s" by structured code before status', (status, errorCode, expected) => {
    const t = render(), good = t.preview(), request = t.generate();
    const text = 'PRIVATE_DIAGNOSTIC INTERFACE_AI_ACCESS_DENIED';
    request.flush(errorCode ? JSON.stringify({ status, errorCode, errorMessage: text, data: null }) : text,
      { status, statusText: 'Rejected' });
    t.detect();
    const notice = t.f.nativeElement.querySelector('[role="alert"]')?.textContent;
    expect(notice).toContain(expected);
    expect(notice).not.toMatch(/PRIVATE_DIAGNOSTIC|INTERFACE_AI_/);
    if (errorCode !== 'INTERFACE_AI_ACCESS_DENIED') expect(notice).not.toContain('权限');
    if (status === 429 || status === 503 || errorCode === 'INTERFACE_AI_QUOTA_EXCEEDED') {
      expect(notice).not.toMatch(/消耗额度|请勿重复/);
    }
    if (errorCode.startsWith('AILY_')) {
      expect(notice).toContain('本次生成尚未开始');
      expect(notice).not.toMatch(/额度|请勿重复|AILY_/);
    }
    expect(t.preview()).toBe(good);
    expect(t.busy).toHaveBeenLastCalledWith(false);
    http.expectNone(API.AUTH.REFRESH);
    http.expectNone(API.INTERFACE_WORKFLOW);
  });

  it.each([
    ['{"type":"stage","mode":"custom","stage":"html"}\n', '未完整返回'],
    ['{"type":"complete","mode":"custom","data":', '未完整返回'],
    ['{"type":"complete","mode":"custom","data":\n', '未通过校验'],
    ['{"type":"error","mode":"component","code":"INTERFACE_AI_ACCESS_DENIED"}', '未通过校验'],
    ['{"type":"stage","mode":"custom","errorCode":"INTERFACE_AI_ACCESS_DENIED"}', '未通过校验'],
  ])('keeps the draft on an interrupted stream %s without suggesting a retry', (body, expected) => {
    const t = render(), good = t.preview();
    t.f.componentInstance.prompt = '保留我的输入';
    t.generate().flush(body);
    t.detect();
    expect(t.f.componentInstance.error).toContain(expected);
    expect(t.f.componentInstance.error).not.toContain('权限');
    expect(t.f.componentInstance.error).toContain('请勿重复生成');
    expect(t.f.componentInstance.error).not.toContain('重试');
    expect(t.f.componentInstance.prompt).toBe('保留我的输入');
    expect(t.preview()).toBe(good);
    http.expectNone(API.INTERFACE_WORKFLOW);
  });

  it.each([
    [400, 'INVALID_SERVICE_REGION', '服务区域无效'],
    [410, 'SERVICE_ACCOUNT_DELETED', '当前账号不可用'],
    [403, 'AUTH_TOKEN_INVALID', '账号验证被拒绝'],
    [429, 'AUTH_TOKEN_INVALID', '请求过于频繁'],
    [408, 'AUTH_TOKEN_INVALID', '暂时无法验证账号'],
    [425, 'AUTH_TOKEN_INVALID', '暂时无法验证账号'],
  ] as const)('distinguishes gateway account checks from model access for HTTP %i %s', (status, errorCode, text) => {
    const t = render(), preview = t.preview();
    t.f.componentInstance.prompt = '保留输入';
    t.generate().flush(JSON.stringify({ status, errorCode }), { status, statusText: 'Rejected' });
    t.detect();
    const notice = t.f.nativeElement.querySelector('[role="alert"]').textContent;
    expect(notice).toContain(text);
    expect(notice).toContain('本次生成尚未开始');
    expect(notice).not.toMatch(/权限|额度|登录已失效|AUTH_TOKEN/);
    expect(t.f.componentInstance.prompt).toBe('保留输入');
    expect(t.preview()).toBe(preview);
    http.expectNone(API.AUTH.REFRESH);
    http.expectNone(API.INTERFACE_WORKFLOW);
  });

  it.each([
    ['INTERFACE_AI_AUTH_EXPIRED', '登录已失效'],
    ['INTERFACE_AI_UNAVAILABLE', '暂不可用'],
    ['INTERFACE_AI_ACCESS_DENIED', '模型使用权限'],
    ['INTERFACE_AI_RATE_LIMIT', '频繁'],
  ])('keeps HTTP 502 %s out of the pre-generation retry path', (errorCode, text) => {
    const t = render(), preview = t.preview();
    t.generate().flush(JSON.stringify({ status: 502, errorCode }), { status: 502, statusText: 'Bad Gateway' });
    t.detect();
    const notice = t.f.nativeElement.querySelector('[role="alert"]').textContent;
    expect(notice).toContain(text);
    expect(notice).toContain('请勿重复生成');
    expect(notice).not.toMatch(/尚未开始|请稍后再试/);
    expect(t.preview()).toBe(preview);
    http.expectNone(API.AUTH.REFRESH);
    http.expectNone(API.INTERFACE_WORKFLOW);
  });

  it('recovers an admission 401 once with the same request ID and stops on a stream error', async () => {
    const t = render(), first = t.generate(), id = first.request.headers.get('X-Request-ID');
    expect(id).toBeTruthy();
    first.flush('Unauthorized', { status: 401, statusText: 'Unauthorized' });
    http.expectOne(API.AUTH.REFRESH).flush({ data: { access_token: 'fixture-b', refresh_token: 'fixture-s' } });
    await Promise.resolve();
    const second = http.expectOne(API.INTERFACE_WORKFLOW);
    expect(second.request.headers.get('X-Request-ID')).toBe(id);
    expect(second.request.headers.get('Authorization')).toBe('Bearer fixture-b');
    second.flush(JSON.stringify({ type: 'error', code: 'INTERFACE_AI_AUTH_EXPIRED' }));
    t.detect();
    expect(t.f.componentInstance.error).toContain('登录已失效');
    expect(t.preview()).toContain('saved-A');
    http.expectNone(API.AUTH.REFRESH);
    http.expectNone(API.INTERFACE_WORKFLOW);
  });

  it('projects only the HTML request fields and preserves zero, false and empty optional values', () => {
    const t = render(), source = card();
    const marker = 'SYNTHETIC_HTML_PROJECTION_SECRET';
    Object.assign(source.field, {
      manifestKind: 1, manifestType: 1, value: false,
      futureInternal: { secret: marker }, futureSecret: marker,
      readable: false, writable: false, notifies: false,
      minimum: 0, maximum: 0, step: 0, maxLength: 0, unit: '', choices: [], telemetryMinimumIntervalMs: 0,
    });
    t.setInput('cards', [source]);
    const pending = t.generate();
    expect(pending.request.body.fields).toEqual([{
      id: 1, key: 'power', label: 'Power', role: 'property', valueType: 'boolean',
      readable: false, writable: false, notifies: false,
      minimum: 0, maximum: 0, step: 0, maxLength: 0, unit: '', choices: [], telemetryMinimumIntervalMs: 0,
    }]);
    const wire = JSON.stringify(pending.request.body.fields);
    for (const forbidden of ['manifestKind', 'manifestType', '"value"', 'futureInternal', 'futureSecret', marker]) {
      expect(wire).not.toContain(forbidden);
    }
    pending.flush(complete('<main>projected-result</main>')); t.detect();
    expect(t.preview()).toContain('projected-result'); http.expectNone(API.INTERFACE_WORKFLOW);
  });

  it('keeps first-key order, last-card values and the existing title-or-key fallback when projecting duplicates', () => {
    const t = render(), first = card(), middle = card(), last = card();
    first.widget.title = 'earlier-title';
    middle.field = { ...middle.field, id: 2, key: 'auxiliary' };
    middle.widget = { ...middle.widget, widgetId: 'auxiliary-widget', endpointKey: 'auxiliary', title: 'Auxiliary' };
    last.field = { ...last.field, id: 3, writable: false };
    last.widget = { ...last.widget, widgetId: 'last-power-widget', title: '' };
    t.setInput('cards', [first, middle, last]);
    const pending = t.generate();
    expect(pending.request.body.fields).toEqual([
      { id: 3, key: 'power', label: 'power', role: 'property', valueType: 'boolean', readable: true, writable: false, notifies: true },
      { id: 2, key: 'auxiliary', label: 'Auxiliary', role: 'property', valueType: 'boolean', readable: true, writable: true, notifies: true },
    ]);
    pending.flush(complete('<main>deduplicated-result</main>')); t.detect();
    expect(t.preview()).toContain('deduplicated-result'); http.expectNone(API.INTERFACE_WORKFLOW);
  });

  it('does not cancel same-owner generation when only internal metadata and live readings change', () => {
    const t = render(), original = card();
    t.setInput('manifestFingerprint', 'a'.repeat(64));
    Object.assign(original.field, { manifestKind: 1, manifestType: 1, futureInternal: 'old-metadata' });
    t.setInput('cards', [original]);
    const pending = t.generate(), refreshed = card(true);
    Object.assign(refreshed.field, { manifestKind: 2, manifestType: 2,
      futureInternal: 'new-metadata', futureSecret: 'SYNTHETIC_METADATA_NOT_FOR_AI' });
    t.setInput('cards', [refreshed]);
    expect(pending.cancelled).toBe(false); expect(t.f.componentInstance.generating).toBe(true);
    pending.flush(complete('<main>same-owner-metadata-result</main>')); t.detect();
    expect(t.preview()).toContain('same-owner-metadata-result');
    expect(t.f.nativeElement.querySelector('.generation-summary')?.textContent).toContain('界面已生成');
    http.expectNone(API.INTERFACE_WORKFLOW);
  });

  it('still cancels generation after a real field permission change without an automatic retry', () => {
    const t = render(), pending = t.generate(), changed = card();
    changed.field.writable = false;
    t.setInput('cards', [changed]);
    expect(pending.cancelled).toBe(true); expect(t.f.componentInstance.generating).toBe(false);
    expect(t.preview()).toContain('saved-A');
    http.expectNone(API.INTERFACE_WORKFLOW);
  });

  it('still cancels generation after a real field constraint change without an automatic retry', () => {
    const t = render(), original = card();
    original.field = { ...original.field, valueType: 'integer', minimum: 0, maximum: 100, step: 1, value: 0 };
    original.widget = { ...original.widget, type: 'value', variant: 'number' };
    original.value = 0;
    t.setInput('cards', [original]);
    const pending = t.generate();
    t.setInput('cards', [{ ...original, field: { ...original.field, maximum: 200 } }]);
    expect(pending.cancelled).toBe(true); expect(t.f.componentInstance.generating).toBe(false);
    expect(t.preview()).toContain('saved-A');
    http.expectNone(API.INTERFACE_WORKFLOW);
  });

  it('cancels on a same-capability device change and loads only the new device saved draft', () => {
    const t = render(), old = t.generate();
    expect(old.request.body.fields).toEqual([{ id: 1, key: 'power', role: 'property', valueType: 'boolean',
      readable: true, writable: true, notifies: true, label: 'Power' }]);
    t.setInput('device', device('device-b', 'saved-B'));
    expect(old.cancelled).toBe(true);
    expect(t.preview()).toContain('saved-B'); expect(t.preview()).not.toContain('saved-A');
    expect(t.f.componentInstance.generating).toBe(false); expect(t.busy).toHaveBeenLastCalledWith(false);
    http.expectNone(API.INTERFACE_WORKFLOW);
  });

  it('retires the old account request and draft before accepting a same-ID new account input', () => {
    const t = render(), old = t.generate();
    host.sessionVersion++; host.sessionChanges.next(); t.detect();
    expect(old.cancelled).toBe(true);
    expect(t.preview()).toBeUndefined();
    t.setInput('device', device('device-a', 'new-account-saved'));
    expect(t.preview()).toContain('new-account-saved'); expect(t.preview()).not.toContain('saved-A');
    expect(t.f.componentInstance.generating).toBe(false);
    http.expectNone(API.INTERFACE_WORKFLOW);
  });

  it('does not treat a same-session notification as an account change or abort its response', () => {
    const t = render(), pending = t.generate();
    host.sessionChanges.next(); t.detect();
    expect(pending.cancelled).toBe(false); expect(t.f.componentInstance.generating).toBe(true);
    pending.flush(complete('<main>same-session-result</main>')); t.detect();
    expect(t.preview()).toContain('same-session-result');
    expect(t.f.nativeElement.querySelector('.generation-summary')?.textContent).toContain('界面已生成');
    http.expectNone(API.INTERFACE_WORKFLOW);
  });

  it('keeps a custom result during token persistence and does not issue another request on settlement', () => {
    const t = render(), pending = t.generate();
    t.setInput('generationAuthSettled', null);
    expect(pending.cancelled).toBe(false);
    pending.flush(complete('<main>retained-result</main>')); t.detect();
    expect(t.preview()).toContain('retained-result');
    const button = t.f.nativeElement.querySelector('.generate-button') as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    t.f.componentInstance.generate();
    t.setInput('generationAuthSettled', () => true);
    expect(button.disabled).toBe(false);
    expect(t.preview()).toContain('retained-result');
    expect(t.busy.mock.calls).toEqual([[true], [false]]);
    http.expectNone(API.INTERFACE_WORKFLOW);
  });

  it('uses the original cancel button to abort once, preserve the good preview, and never restart', () => {
    const t = render(), good = t.preview(), pending = t.generate();
    t.cancel();
    expect(pending.cancelled).toBe(true); expect(t.preview()).toBe(good);
    expect(t.f.nativeElement.querySelector('.preview-loading')).toBeNull();
    expect(t.f.nativeElement.querySelector('app-custom-panel-frame')).not.toBeNull();
    expect(t.busy.mock.calls).toEqual([[true], [false]]);
    http.expectNone(API.INTERFACE_WORKFLOW);
  });

  it('aborts on host background and retains its good preview without restarting on foreground', () => {
    const t = render(), good = t.preview(), pending = t.generate();
    host.activeChanges.next(false); t.detect();
    expect(pending.cancelled).toBe(true); expect(t.preview()).toBe(good);
    expect(t.f.componentInstance.generating).toBe(false); expect(t.busy).toHaveBeenLastCalledWith(false);
    host.activeChanges.next(true); t.detect();
    expect(t.preview()).toBe(good); http.expectNone(API.INTERFACE_WORKFLOW);
  });

  it('new parent active input cancels a cached hidden page without dropping its good preview or restarting', () => {
    // This is the new parent-child wiring contract, not an existing input claim.
    const t = render(), good = t.preview(), pending = t.generate();
    t.setInput('active', false);
    expect(pending.cancelled).toBe(true); expect(t.preview()).toBe(good);
    expect(t.f.componentInstance.generating).toBe(false);
    t.setInput('active', true);
    expect(t.preview()).toBe(good); http.expectNone(API.INTERFACE_WORKFLOW);
  });

  it('new manifest identity input cancels the request without generating for changed capabilities', () => {
    // Manifest identity is explicit even if the selected fields happen to match.
    const t = render(); t.setInput('manifestFingerprint', 'a'.repeat(64));
    const pending = t.generate(); t.setInput('manifestFingerprint', 'b'.repeat(64));
    expect(pending.cancelled).toBe(true); expect(t.f.componentInstance.generating).toBe(false);
    http.expectNone(API.INTERFACE_WORKFLOW);
  });

  it('does not cancel same-owner live State refresh when the generation capability contract is unchanged', () => {
    const t = render(), pending = t.generate();
    t.setInput('cards', [card(true)]);
    expect(pending.cancelled).toBe(false); expect(t.f.componentInstance.generating).toBe(true);
    pending.flush(complete('<main>fresh-result</main>')); t.detect();
    expect(t.preview()).toContain('fresh-result'); http.expectNone(API.INTERFACE_WORKFLOW);
  });

  it('retains the good preview after a real HTTP failure without an automatic retry', () => {
    const t = render(), good = t.preview(), pending = t.generate();
    pending.flush('unavailable', { status: 503, statusText: 'Service Unavailable' }); t.detect();
    expect(t.preview()).toBe(good); expect(t.f.componentInstance.generating).toBe(false);
    expect(t.f.nativeElement.querySelector('[role="alert"]')?.textContent).toContain('当前预览已保留');
    http.expectNone(API.INTERFACE_WORKFLOW);
  });

  it('destroys the real HTTP subscription and never restarts from later lifecycle signals', () => {
    const t = render(), pending = t.generate();
    t.f.destroy();
    expect(pending.cancelled).toBe(true);
    host.activeChanges.next(false); host.activeChanges.next(true);
    host.sessionVersion++; host.sessionChanges.next();
    http.expectNone(API.INTERFACE_WORKFLOW);
  });
});
