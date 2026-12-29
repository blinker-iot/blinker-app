import { renderFeedbackDiagnosticSnapshot as renderContractSnapshot } from './feedback-diagnostics-contract.js';
import { collectFeedbackDiagnosticSnapshot } from './feedback-diagnostics';
import { App } from '@capacitor/app';
import { Capacitor } from '@capacitor/core';
import { vi } from 'vitest';
import { BehaviorSubject, Subject } from 'rxjs';
vi.mock('@capacitor/app', () => ({ App: { getInfo: vi.fn() } }));
const diagnosticsMock = { collect: vi.fn(), render: vi.fn(), record: vi.fn() };
import 'zone.js';
import {
  ApplicationRef,
  NgZone,
  provideZoneChangeDetection,
} from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { COMPOSITION_BUFFER_MODE } from '@angular/forms';
import { NavController } from '@ionic/angular';
import { provideIonicAngular } from '@ionic/angular/standalone';
import { provideTranslateService } from '@ngx-translate/core';
import { DataService } from 'src/app/core/services/data.service';
import { GatewayHttpError } from 'src/app/core/model/response.model';
import { FeedbackPage } from './feedback.component';
import {
  FeedbackDiagnostics,
  FeedbackOutcomeUnknown,
  FeedbackService,
  FeedbackSubmitResult,
} from './feedback.service';

function diagnosticFixture(version = '1.0') {
  return {schema:'app-feedback-diagnostics/2',capturedAt:'2026-11-27T00:00:00.000Z',appVersion:version,appBuild:'1',native:false,platform:'web',os:'Windows',osVersion:'unavailable',browser:'Chrome',browserMajor:150,language:'zh',route:'feedback',online:true,visibility:'visible',viewport:{width:375,height:812,pixelRatio:1},windowMinutes:15,maxEvents:100,truncated:false,events:[]};
}

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((promiseResolve, promiseReject) => {
    resolve = promiseResolve;
    reject = promiseReject;
  });
  return { promise, resolve, reject };
}

describe('FeedbackPage', () => {
  let fixture: ComponentFixture<FeedbackPage>;
  let page: FeedbackPage;
  let feedbackService: {
    newFeedback: ReturnType<typeof vi.fn>;
  };
  let session: {
    sessionEpoch: number;
    auth?: { uuid: string };
    isAuthCommitted: boolean;
    user?: { id: string; email?: string; emailIsVirtual?: boolean; phone?: string };
    userDataLoader: BehaviorSubject<boolean>;
    authCommitCompleted: Subject<number>;
  };

  beforeEach(async () => {
    localStorage.clear();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ status: 200, data: { screen: false } })));
    diagnosticsMock.record.mockReset();
    diagnosticsMock.collect.mockReset().mockResolvedValue(diagnosticFixture());
    diagnosticsMock.render.mockReset().mockImplementation(snapshot => renderContractSnapshot(snapshot));
    feedbackService = { newFeedback: vi.fn() };
    session = { sessionEpoch: 1, isAuthCommitted: true,
      userDataLoader: new BehaviorSubject(false), authCommitCompleted: new Subject<number>() };

    (FeedbackPage as unknown as {ctorParameters: () => unknown[]}).ctorParameters = () => [{type: FeedbackService}, {type: DataService}, {type: NavController}];
    await TestBed.configureTestingModule({
      imports: [FeedbackPage],
      providers: [
        provideZoneChangeDetection(),
        { provide: COMPOSITION_BUFFER_MODE, useValue: true },
        provideIonicAngular(),
        provideTranslateService(),
        { provide: FeedbackService, useValue: feedbackService },
        { provide: FeedbackDiagnostics, useValue: diagnosticsMock },
        { provide: DataService, useValue: session },
        {
          provide: NavController,
          useValue: { navigateBack: vi.fn().mockResolvedValue(true) },
        },
      ],
    }).compileComponents();

    fixture = TestBed.createComponent(FeedbackPage);
    page = fixture.componentInstance;
    page.includeDiagnostics = false;
    fixture.autoDetectChanges();
    page.title = '设备控制异常';
    page.content = '设备控制后一直没有任何响应';
    fixture.detectChanges();
  });

  afterEach(() => { vi.unstubAllGlobals(); });

  it.each([true, false])('pins AI results to the attachment with gateway support %s', async enabled => {
    const data = diagnosticFixture();
    const events = [{ sequence: 1, at: data.capturedAt, kind: 'ai', code: 'AI_GENERATE_QUOTA_EXCEEDED',
      route: 'ai', endpoint: null, method: null, status: null, durationMs: null, errorName: null,
      asset: null, line: null, column: null }];
    diagnosticsMock.collect.mockResolvedValue({ ...data, events });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ status: 200, data: { screen: false, aiGeneration: enabled } })));
    page.includeDiagnostics = true;
    await page.refreshDiagnostics();
    fixture.detectChanges();
    const summary = fixture.nativeElement.querySelector('.generation-summary')?.textContent;
    expect(summary).toContain('AI 可用额度不足');
    expect(summary).toContain(enabled ? '不含输入或生成内容' : '仅在本机显示');
    const preview = page.diagnosticsPreview;
    expect(preview.includes('AI_GENERATE_QUOTA_EXCEEDED')).toBe(enabled);
    events[0].code = 'AI_GENERATE_SUCCESS';
    feedbackService.newFeedback.mockResolvedValue({ status: 'complete', feedbackId: 1, diagnosticsStatus: 'CONFIRMED' });
    await page.submit();
    const [body, options] = feedbackService.newFeedback.mock.calls[0];
    expect(renderContractSnapshot(options.diagnosticsSnapshot)).toBe(preview);
    expect(JSON.stringify(body)).not.toMatch(/AI_GENERATE|额度不足/);
    expect(feedbackService.newFeedback).toHaveBeenCalledOnce();
  });

  function reopen() {
    fixture.destroy();
    fixture = TestBed.createComponent(FeedbackPage);
    page = fixture.componentInstance;
    fixture.detectChanges();
  }

  function openWithProfile(user: typeof session.user, owner = 'owner-a') {
    session.sessionEpoch++;
    session.auth = { uuid: owner };
    session.user = user;
    session.userDataLoader.next(!!user);
    reopen();
  }

  function enterContact(value: string) {
    const input: HTMLInputElement = fixture.nativeElement.querySelector('#feedback-email');
    input.focus();
    input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    fixture.detectChanges();
    return input;
  }

  it('prefers the current real email without saving profile data or retaining a blank visit’s diagnostics', async () => {
    openWithProfile({ id: 'owner-a', email: '  me@example.invalid ', phone: '13800000000' });
    await page.refreshDiagnostics();
    await fixture.whenStable();
    expect(fixture.nativeElement.querySelector('label[for="feedback-email"]').textContent).toContain('邮箱或手机号');
    expect(fixture.nativeElement.querySelector('#feedback-email').value).toBe('me@example.invalid');
    const saved = JSON.parse(localStorage.getItem('blinker_feedback_draft')!);
    expect(saved.email).toBe('');
    expect(saved.diagnosticsSnapshot).toBeNull();
    session.user = { id: 'owner-a', email: 'updated@example.invalid' };
    session.userDataLoader.next(true);
    expect(page.email).toBe('updated@example.invalid');
  });

  it('uses an unmasked mobile for a virtual email and keeps it in the existing contact field only', async () => {
    openWithProfile({ id: 'owner-a', email: 'alias@example.invalid', emailIsVirtual: true, phone: '+86 138-0000-0000' });
    expect(page.email).toBe('+8613800000000');
    page.includeDiagnostics = false;
    page.onDiagnosticsChange();
    await fixture.whenStable();
    page.title = '问题';
    page.content = '设备控制后一直没有任何响应';
    page.onFormChange();
    feedbackService.newFeedback.mockResolvedValue({status: 'complete', feedbackId: 7});
    await page.submit();
    expect(feedbackService.newFeedback.mock.calls[0][0]).toEqual({
      title: '问题', content: '设备控制后一直没有任何响应', label: 'bug', email: '+8613800000000',
    });
  });

  it('waits for a committed matching profile and never fills an old owner or masked contact', () => {
    session.isAuthCommitted = false;
    openWithProfile({ id: 'owner-a', email: 'current@example.invalid' });
    expect(page.email).toBe('');
    session.isAuthCommitted = true;
    session.authCommitCompleted.next(session.sessionEpoch);
    expect(page.email).toBe('current@example.invalid');
    openWithProfile(session.user, 'owner-b');
    expect(page.email).toBe('');
    session.user = { id: 'owner-b', email: 'm***@example.invalid', phone: '138****0000' };
    session.userDataLoader.next(true);
    expect(page.email).toBe('');
    session.user = { id: 'owner-b', phone: '13900000000' };
    session.userDataLoader.next(true);
    expect(page.email).toBe('13900000000');
    session.sessionEpoch++;
    session.auth = { uuid: 'owner-c' };
    session.user = { id: 'owner-c', email: 'other@example.invalid' };
    session.userDataLoader.next(true);
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('#feedback-email')).toBeNull();
    expect(page.email).not.toBe('other@example.invalid');
    expect(feedbackService.newFeedback).not.toHaveBeenCalled();
  });

  it('keeps manual edits and an intentional clear across late profile updates and draft reopen', async () => {
    openWithProfile(undefined);
    await fixture.whenStable();
    enterContact('custom@example.invalid');
    session.user = { id: 'owner-a', email: 'late@example.invalid' };
    session.userDataLoader.next(true);
    expect(page.email).toBe('custom@example.invalid');
    reopen();
    await fixture.whenStable();
    expect(page.email).toBe('custom@example.invalid');
    enterContact('');
    session.userDataLoader.next(true);
    expect(page.email).toBe('');
    reopen();
    expect(page.email).toBe('');
  });

  it('does not overwrite another owner’s draft on automatic fill, refresh or exit', async () => {
    const key = 'blinker_feedback_draft';
    const previous = JSON.stringify({ ownerId: 'owner-b', email: 'previous@example.invalid', title: '草稿' });
    localStorage.setItem(key, previous);
    openWithProfile({ id: 'owner-a', email: 'current@example.invalid' });
    await page.refreshDiagnostics();
    expect(page.email).toBe('current@example.invalid');
    fixture.destroy();
    expect(localStorage.getItem(key)).toBe(previous);
    expect(session.userDataLoader.observed).toBe(false);
  });

  it('offers login suffixes for email and no email candidates for phone input on an anonymous form', async () => {
    await fixture.whenStable();
    const field = enterContact('tester@G');
    const option = fixture.nativeElement.querySelector('#feedback-emails [role=option]');
    expect(option.textContent.trim()).toBe('tester@gmail.com');
    option.click();
    fixture.detectChanges();
    expect(page.email).toBe('tester@gmail.com');
    expect(fixture.nativeElement.querySelector('#feedback-emails')).toBeNull();
    enterContact('12345@q');
    for (const key of ['ArrowDown', 'Enter']) {
      const event = new KeyboardEvent('keydown', { key, cancelable: true });
      field.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(true);
    }
    expect(page.email).toBe('12345@qq.com');
    for (const text of ['1', '+86', '138 0000 0000']) {
      enterContact(text);
      expect(fixture.nativeElement.querySelector('#feedback-emails')).toBeNull();
    }
    expect(feedbackService.newFeedback).not.toHaveBeenCalled();
    feedbackService.newFeedback.mockResolvedValue({status: 'complete', feedbackId: 8});
    await page.submit();
    expect(feedbackService.newFeedback.mock.calls[0][0].email).toBe('13800000000');
  });

  it('rejects invalid contacts without sending feedback', async () => {
    await fixture.whenStable();
    for (const value of ['broken@', '138****0000', '123']) {
      enterContact(value);
      await page.submit();
      expect(page.errorMessage).toBe('请输入有效的邮箱或手机号');
    }
    expect(feedbackService.newFeedback).not.toHaveBeenCalled();
  });

  it('blocks a buffered contact edit across submit and blur until a fresh explicit submit', async () => {
    openWithProfile({ id: 'owner-a', email: 'first@example.invalid' });
    page.includeDiagnostics = false;
    page.onDiagnosticsChange();
    page.title = '问题';
    page.content = '设备控制后一直没有任何响应';
    page.onFormChange();
    fixture.detectChanges();
    await fixture.whenStable();
    const field: HTMLInputElement = fixture.nativeElement.querySelector('#feedback-email');
    const form: HTMLFormElement = fixture.nativeElement.querySelector('form.feedback-form');
    const submit: HTMLButtonElement = form.querySelector('button[type=submit]')!;
    const key = 'blinker_feedback_draft';
    const draft = localStorage.getItem(key);
    expect(JSON.parse(draft!).title).toBe('问题');
    expect(field.value).toBe('first@example.invalid');
    field.focus();
    field.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    field.value = 'second@outlook.co';
    field.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: true }));
    expect(page.email).toBe('first@example.invalid');
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    field.blur();
    submit.click();
    await fixture.whenStable();
    expect(feedbackService.newFeedback).not.toHaveBeenCalled();
    expect(localStorage.getItem(key)).toBe(draft);
    field.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: field.value }));
    fixture.detectChanges();
    await fixture.whenStable();
    expect(page.email).toBe('second@outlook.co');
    expect(fixture.nativeElement.querySelector('#feedback-emails')).toBeNull();
    expect(feedbackService.newFeedback).not.toHaveBeenCalled();
    feedbackService.newFeedback.mockResolvedValue({ status: 'complete', feedbackId: 9 });
    submit.click();
    await fixture.whenStable();
    expect(feedbackService.newFeedback).toHaveBeenCalledOnce();
    expect(feedbackService.newFeedback.mock.calls[0][0].email).toBe('second@outlook.co');
  });

  it('does not post a stale contact when the DOM changed before its input event', async () => {
    await fixture.whenStable();
    const field = enterContact('first@example.invalid');
    const draft = localStorage.getItem('blinker_feedback_draft');
    field.value = 'second@example.invalid';
    fixture.nativeElement.querySelector('button[type=submit]').click();
    await fixture.whenStable();
    expect(feedbackService.newFeedback).not.toHaveBeenCalled();
    expect(localStorage.getItem('blinker_feedback_draft')).toBe(draft);
  });

  it('shows the dimensions of the previewed draft and removes them on opt out', async () => {
    const screen = { width: 360, height: 760, pixelWidth: 720, pixelHeight: 1520,
      insetTop: 24, insetRight: 0, insetBottom: 12, insetLeft: 0 };
    const data = diagnosticFixture();
    diagnosticsMock.collect.mockResolvedValue({ ...data, viewport: { ...data.viewport, screen } });
    page.includeDiagnostics = true;
    await page.refreshDiagnostics();
    fixture.detectChanges();
    const summary = () => fixture.nativeElement.querySelector('.screen-summary')?.textContent;
    expect(summary()).toContain('720 × 1520 px');
    expect(summary()).toContain('360 × 760 CSS px');
    expect(summary()).toContain('375 × 812 CSS px');
    expect(summary()).toContain('日志包含上方屏幕参数');
    expect(page.diagnosticsPreview).toContain('"pixelWidth": 720');
    expect(page.content).not.toContain('720');
    page.includeDiagnostics = false;
    page.onDiagnosticsChange();
    fixture.detectChanges();
    expect(summary()).toBeUndefined();
    expect(page.screenPreview).toBeUndefined();
    expect(page.diagnosticsPreview).toBe('');
    expect(feedbackService.newFeedback).not.toHaveBeenCalled();
  });

  it('labels the exact saved screen fields without inventing a server refusal after reopening', async () => {
    page.includeDiagnostics = true;
    await page.refreshDiagnostics();
    fixture.detectChanges();
    const status = () => fixture.nativeElement.querySelector('.screen-coverage')?.textContent;
    expect(status()).toContain('仅包含窗口尺寸和像素比');
    reopen();
    expect(status()).toContain('重新检查');
    expect(status()).not.toContain('不支持详细参数');
    expect(status()).not.toContain('仅在本机显示');
    expect(feedbackService.newFeedback).not.toHaveBeenCalled();
  });

  it('preserves typed text when leaving during collection and does not post afterwards', async () => {
    const collecting = deferred<ReturnType<typeof diagnosticFixture>>();
    diagnosticsMock.collect.mockReturnValue(collecting.promise);
    page.includeDiagnostics = true;
    page.email = 'draft@example.invalid';
    void page.refreshDiagnostics();
    const first = page.submit();
    fixture.destroy();
    expect(JSON.parse(localStorage.getItem('blinker_feedback_draft')!)).toMatchObject({
      title:'设备控制异常', content:'设备控制后一直没有任何响应', email:'draft@example.invalid',
      submissionRecorded:false,
    });
    collecting.resolve(diagnosticFixture());
    await first;
    expect(feedbackService.newFeedback).not.toHaveBeenCalled();
  });

  it.each(['success', 'unavailable', 'opt out'])('holds only the measured height during manual refresh until %s', async result => {
    page.includeDiagnostics = true;
    await page.refreshDiagnostics();
    fixture.detectChanges();
    const section = fixture.nativeElement.querySelector('.diagnostics-section') as HTMLElement;
    Object.defineProperty(section, 'offsetHeight', { value: 387, configurable: true });
    const collecting = deferred<ReturnType<typeof diagnosticFixture>>();
    diagnosticsMock.collect.mockReturnValueOnce(collecting.promise);
    section.querySelector<HTMLButtonElement>('.diagnostics-refresh')!.click();
    const pending = page.refreshDiagnostics(); // Joins the click, without collecting again.
    fixture.detectChanges();
    expect(section.classList.contains('hold-preview-height')).toBe(true);
    expect(section.style.getPropertyValue('--preview-height')).toBe('387px');
    expect(section.querySelector('.screen-summary, .diagnostics-preview')).toBeNull();
    expect(JSON.parse(localStorage.getItem('blinker_feedback_draft')!).diagnosticsSnapshot).toBeNull();
    if (result === 'opt out') {
      page.includeDiagnostics = false;
      page.onDiagnosticsChange();
      fixture.detectChanges();
      expect(section.classList.contains('hold-preview-height')).toBe(false);
    }
    if (result === 'unavailable') collecting.reject(new Error('unavailable'));
    else collecting.resolve(diagnosticFixture('2.0'));
    await pending;
    fixture.detectChanges();
    expect(section.classList.contains('hold-preview-height')).toBe(false);
    expect(page.diagnosticsSnapshot?.appVersion).toBe(result === 'success' ? '2.0' : undefined);
    expect(feedbackService.newFeedback).not.toHaveBeenCalled();
  });

  it('never queues a submit while a replacement preview is being collected', async () => {
    page.includeDiagnostics = true;
    await page.refreshDiagnostics();
    const collecting = deferred<ReturnType<typeof diagnosticFixture>>();
    diagnosticsMock.collect.mockReturnValueOnce(collecting.promise);
    feedbackService.newFeedback.mockResolvedValue({ status: 'complete', feedbackId: 1, diagnosticsStatus: 'CONFIRMED' });
    const refresh = page.refreshDiagnostics();
    fixture.detectChanges();
    const submit = fixture.nativeElement.querySelector('button[type=submit]') as HTMLButtonElement;
    const disabledWhileRefreshing = submit.disabled;
    const oldPreview = fixture.nativeElement.querySelector('.diagnostics-preview');
    const attemptedSubmit = page.submit(); // Form submit can bypass the disabled button.
    collecting.resolve(diagnosticFixture('2.0'));
    await Promise.all([refresh, attemptedSubmit]);
    fixture.detectChanges();
    expect(feedbackService.newFeedback).not.toHaveBeenCalled();
    expect(disabledWhileRefreshing).toBe(true);
    expect(oldPreview).toBeNull();
    expect(submit.disabled).toBe(false);
    const preview = fixture.nativeElement.querySelector('.diagnostics-preview').textContent;
    expect(preview).toContain('"appVersion": "2.0"');
    await page.submit();
    expect(feedbackService.newFeedback).toHaveBeenCalledOnce();
    expect(renderContractSnapshot(feedbackService.newFeedback.mock.calls[0][1].diagnosticsSnapshot)).toBe(preview);
  });

  it('drops the previous attachment from a saved draft before replacing an unavailable preview', async () => {
    page.includeDiagnostics = true;
    await page.refreshDiagnostics();
    expect(JSON.parse(localStorage.getItem('blinker_feedback_draft')!).diagnosticsSnapshot).not.toBeNull();
    diagnosticsMock.collect.mockRejectedValueOnce(Error('metadata failed'));
    await page.refreshDiagnostics();
    expect(page.diagnosticsPreview).toBe('');
    expect(JSON.parse(localStorage.getItem('blinker_feedback_draft')!)).toMatchObject({
      title: page.title, content: page.content, diagnosticsSnapshot: null,
    });
  });

  it('cannot reuse or publish an opted-out collection after a rapid opt-in', async () => {
    const first = deferred<ReturnType<typeof diagnosticFixture>>();
    const second = deferred<ReturnType<typeof diagnosticFixture>>();
    diagnosticsMock.collect.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    page.includeDiagnostics = true;
    const retired = page.refreshDiagnostics();
    await Promise.resolve();
    page.includeDiagnostics = false;
    page.onDiagnosticsChange();
    page.includeDiagnostics = true;
    page.onDiagnosticsChange();
    const latest = page.refreshDiagnostics();
    first.resolve(diagnosticFixture('1.0'));
    await retired;
    expect(page.diagnosticsLoading).toBe(true);
    expect(page.diagnosticsSnapshot).toBeNull();
    expect(page.diagnosticsPreview).toBe('');
    expect(JSON.parse(localStorage.getItem('blinker_feedback_draft')!).diagnosticsSnapshot).toBeNull();
    second.resolve(diagnosticFixture('2.0'));
    await latest;
    expect(page.diagnosticsLoading).toBe(false);
    expect(page.diagnosticsSnapshot?.appVersion).toBe('2.0');
  });

  it('lets the user send text immediately after opting out during capture', async () => {
    const collecting = deferred<ReturnType<typeof diagnosticFixture>>();
    diagnosticsMock.collect.mockReturnValueOnce(collecting.promise);
    feedbackService.newFeedback.mockResolvedValue({ status: 'complete', feedbackId: 1, diagnosticsStatus: 'NOT_INCLUDED' });
    page.includeDiagnostics = true;
    const retired = page.refreshDiagnostics();
    page.includeDiagnostics = false;
    page.onDiagnosticsChange();
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('button[type=submit]').disabled).toBe(false);
    await page.submit();
    expect(feedbackService.newFeedback).toHaveBeenCalledExactlyOnceWith(expect.anything(), { diagnosticsSnapshot: null });
    collecting.resolve(diagnosticFixture());
    await retired;
    expect(page.diagnosticsPreview).toBe('');
    expect(page.isDone).toBe(true);
    expect(localStorage.getItem('blinker_feedback_draft')).toBeNull();
  });

  it('collects the current error when reopening feedback after an empty visit', async () => {
    fixture.destroy();
    localStorage.removeItem('blinker_feedback_draft');
    reopen();
    await vi.waitFor(() => expect(page.diagnosticsSnapshot?.appVersion).toBe('1.0'));
    fixture.destroy();
    expect(JSON.parse(localStorage.getItem('blinker_feedback_draft')!).diagnosticsSnapshot).toBeNull();

    const current = {
      ...diagnosticFixture('2.0'), capturedAt: '2026-11-28T12:00:00.000Z',
      events: [{ sequence: 1, at: '2026-11-28T11:59:58.000Z', kind: 'http', code: 'HTTP_ERROR',
        route: 'device', endpoint: 'devices', method: 'GET', status: 503, durationMs: 60,
        errorName: null, asset: null, line: null, column: null }],
    };
    diagnosticsMock.collect.mockResolvedValueOnce(current);
    reopen();
    await vi.waitFor(() => expect(page.diagnosticsLoading).toBe(false));
    fixture.detectChanges();
    expect(page.diagnosticsSnapshot?.appVersion).toBe('2.0');
    expect(fixture.nativeElement.querySelector('.diagnostics-preview').textContent).toContain('HTTP_ERROR');
    page.title = '无法获取设备';
    page.content = '打开设备列表后加载失败';
    page.onFormChange();
    feedbackService.newFeedback.mockResolvedValueOnce({ status: 'complete', feedbackId: 5, diagnosticsStatus: 'CONFIRMED' });
    await page.submit();
    expect(feedbackService.newFeedback).toHaveBeenCalledOnce();
    expect(feedbackService.newFeedback.mock.calls[0][1].diagnosticsSnapshot).toEqual(current);
  });

  it('discards only the stale preview on an older blank draft and respects opt-out', async () => {
    fixture.destroy();
    const key = 'blinker_feedback_draft';
    const old = { title: ' ', content: '', email: '', feedbackType: 'account', diagnosticsSnapshot: diagnosticFixture('1.0') };
    localStorage.setItem(key, JSON.stringify(old));
    diagnosticsMock.collect.mockResolvedValueOnce(diagnosticFixture('2.0'));
    reopen();
    await vi.waitFor(() => expect(page.diagnosticsLoading).toBe(false));
    expect(page.feedbackType).toBe('account');
    expect(page.diagnosticsSnapshot?.appVersion).toBe('2.0');
    page.includeDiagnostics = false;
    page.onDiagnosticsChange();
    reopen();
    await fixture.whenStable();
    expect(page.includeDiagnostics).toBe(false);
    expect(page.diagnosticsPreview).toBe('');
    expect(diagnosticsMock.collect).toHaveBeenCalledOnce();
  });

  it('keeps a real unsent draft bound to its original preview across visits', async () => {
    page.includeDiagnostics = true;
    await page.refreshDiagnostics();
    const preview = page.diagnosticsPreview;
    diagnosticsMock.collect.mockResolvedValueOnce(diagnosticFixture('2.0'));
    reopen();
    await fixture.whenStable();
    expect(page.diagnosticsPreview).toBe(preview);
    expect(diagnosticsMock.collect).toHaveBeenCalledOnce();
  });

  it('keeps an unscoped legacy draft untouched when a logged-in user opens and leaves an empty form', async () => {
    fixture.destroy();
    session.sessionEpoch++;
    session.auth = {uuid:'new-owner'};
    const legacy = JSON.stringify({title:'早期草稿',email:'private@example.invalid',content:'待处理的问题描述'});
    localStorage.setItem('blinker_feedback_draft', legacy);
    reopen();
    await page.refreshDiagnostics();
    expect(page.title).toBe('');
    expect(page.email).toBe('');
    expect(page.diagnosticsPreview).not.toBe('');
    expect(localStorage.getItem('blinker_feedback_draft')).toBe(legacy);
    fixture.destroy();
    expect(localStorage.getItem('blinker_feedback_draft')).toBe(legacy);
  });

  it('locks a re-entered form and delivers a late success to it exactly once', async () => {
    const pending = deferred<FeedbackSubmitResult>();
    feedbackService.newFeedback.mockReturnValue(pending.promise);
    const first = page.submit();
    reopen();
    expect(page.title).toBe('设备控制异常');
    expect(page.isSubmitting).toBe(true);
    expect(fixture.nativeElement.querySelector('button[type=submit]').disabled).toBe(true);
    await page.submit();
    pending.resolve({status:'complete',feedbackId:1});
    await first;
    expect(page.isDone).toBe(true);
    expect(page.isSubmitting).toBe(false);
    expect(localStorage.getItem('blinker_feedback_draft')).toBeNull();
    expect(feedbackService.newFeedback).toHaveBeenCalledTimes(1);
  });

  for (const result of ['complete', 'unknown', 'rejected'] as const) {
    it('reattaches the pending preview when storage is temporarily unreadable: ' + result, async () => {
      page.includeDiagnostics = true;
      await page.refreshDiagnostics();
      page.selectType('feature');
      const preview = page.diagnosticsPreview;
      const pending = deferred<FeedbackSubmitResult>();
      feedbackService.newFeedback.mockReturnValueOnce(pending.promise);
      const first = page.submit();
      const key = 'blinker_feedback_draft';
      const originalGet = localStorage.getItem.bind(localStorage);
      const read = vi.spyOn(localStorage, 'getItem').mockImplementation(name => {
        if (name === key) throw new DOMException('unavailable', 'SecurityError');
        return originalGet(name);
      });
      try { reopen(); } finally { read.mockRestore(); }

      expect(page.isSubmitting).toBe(true);
      expect(page.feedbackType).toBe('feature');
      expect(page.content).toBe('设备控制后一直没有任何响应');
      expect(fixture.nativeElement.querySelector('.diagnostics-preview')?.textContent).toBe(preview);
      expect(fixture.nativeElement.querySelector('button[type=submit]').disabled).toBe(true);
      await page.submit();

      if (result === 'complete') {
        const newer = JSON.stringify({ title: '另一条草稿', content: '这条反馈从另一个页面录入' });
        localStorage.setItem(key, newer);
        pending.resolve({ status: 'complete', feedbackId: 5, diagnosticsStatus: 'CONFIRMED' });
        await first;
        expect(page.isDone).toBe(true);
        expect(page.submittedDiagnosticsPreview).toBe(preview);
        expect(localStorage.getItem(key)).toBe(newer);
      } else {
        pending.reject(result === 'unknown' ? new FeedbackOutcomeUnknown()
          : new GatewayHttpError({ httpStatus: 422, code: 'INVALID_REQUEST', message: 'invalid' }));
        await first;
        expect(page.submissionUnknown).toBe(result === 'unknown');
        expect(page.formLocked).toBe(result === 'unknown');
        expect(page.errorMessage).toContain(result === 'unknown' ? '尚未确认' : '校验');
        expect(page.diagnosticsPreview).toBe(preview);
      }
      expect(page.isSubmitting).toBe(false);
      expect(feedbackService.newFeedback).toHaveBeenCalledOnce();
      expect(diagnosticsMock.collect).toHaveBeenCalledOnce();
    });
  }

  it('persists an unconfirmed receipt even with no mounted page and requires a new draft', async () => {
    page.includeDiagnostics = true;
    await page.refreshDiagnostics();
    const preview = page.diagnosticsPreview;
    const pending = deferred<FeedbackSubmitResult>();
    feedbackService.newFeedback.mockReturnValue(pending.promise);
    const first = page.submit();
    fixture.destroy();
    pending.resolve({status:'complete',feedbackId:1,diagnosticsStatus:'UNCONFIRMED'});
    await first;
    reopen();
    expect(page.submissionRecorded).toBe(true);
    expect(page.diagnosticsPreview).toBe(preview);
    expect(page.diagnosticsReceipt).toBe('UNCONFIRMED');
    await page.submit();
    expect(feedbackService.newFeedback).toHaveBeenCalledTimes(1);
    page.writeNewFeedback();
    expect(page.submissionRecorded).toBe(false);
    expect(page.title).toBe('');
  });

  for (const status of ['complete', 'partial'] as const) {
    it('preserves a newer draft when a late ' + status + ' arrives', async () => {
      const pending = deferred<FeedbackSubmitResult>();
      feedbackService.newFeedback.mockReturnValue(pending.promise);
      const first = page.submit();
      const newer = JSON.stringify({title:'新草稿',content:'这是另一条反馈的具体说明',includeDiagnostics:false});
      localStorage.setItem('blinker_feedback_draft', newer);
      reopen();
      expect(page.title).toBe('新草稿');
      pending.resolve({status,feedbackId:1});
      await first;
      expect(localStorage.getItem('blinker_feedback_draft')).toBe(newer);
      expect(page.isDone).toBe(false);
      expect(page.submissionRecorded).toBe(false);
    });
  }

  it('retires the pending lock on failure without resending the old request', async () => {
    const pending = deferred<FeedbackSubmitResult>();
    feedbackService.newFeedback.mockReturnValue(pending.promise);
    const first = page.submit();
    reopen();
    pending.reject(new Error('offline'));
    await first;
    expect(page.errorMessage).toContain('网络连接异常');
    expect(page.isSubmitting).toBe(false);
    expect(page.submissionRecorded).toBe(false);
    expect(feedbackService.newFeedback).toHaveBeenCalledTimes(1);
  });

  for (const reason of ['blocked', 'quota', 'silent', 'readback'] as const) {
    it('does not dispatch until the local marker is readable: ' + reason, async () => {
      const key = 'blinker_feedback_draft';
      page.onFormChange();
      const originalGet = localStorage.getItem.bind(localStorage);
      const originalSet = localStorage.setItem.bind(localStorage);
      let wrote = false;
      const write = vi.spyOn(localStorage, 'setItem').mockImplementation((name, value) => {
        if (name === key) {
          if (reason === 'quota') throw new DOMException('PRIVATE_DETAIL', 'QuotaExceededError');
          if (reason === 'silent') return;
          wrote = true;
        }
        originalSet(name, value);
      });
      const read = vi.spyOn(localStorage, 'getItem').mockImplementation(name => {
        if (name === key && (reason === 'blocked' || (reason === 'readback' && wrote))) {
          throw new DOMException('PRIVATE_DETAIL', 'SecurityError');
        }
        return originalGet(name);
      });
      try {
        await page.submit();
      } finally {
        read.mockRestore();
        write.mockRestore();
      }
      expect(feedbackService.newFeedback).not.toHaveBeenCalled();
      expect(page.isSubmitting).toBe(false);
      expect(page.errorMessage).toContain('未发送');
      expect(page.errorMessage).toContain('复制');
      expect(page.errorMessage).toContain('存储');
      expect(page.errorMessage).not.toContain('PRIVATE_DETAIL');
      await fixture.whenStable();
      fixture.detectChanges();
      const content = fixture.nativeElement.querySelector('#feedback-content') as HTMLTextAreaElement;
      expect(content.disabled).toBe(false);
      expect(content.value).toBe('设备控制后一直没有任何响应');
      feedbackService.newFeedback.mockResolvedValueOnce({status:'complete',feedbackId:5});
      await page.submit();
      expect(feedbackService.newFeedback).toHaveBeenCalledTimes(1);
      expect(page.isDone).toBe(true);
      expect(localStorage.getItem(key)).toBeNull();
    });
  }

  for (const race of ['before', 'same-marker', 'readback'] as const) {
    it('leaves a competing draft intact and never sends: ' + race, async () => {
      const key = 'blinker_feedback_draft';
      page.onFormChange();
      const newer = race === 'same-marker'
        ? JSON.stringify({ ...JSON.parse(localStorage.getItem(key)!), submissionUnknown: true })
        : JSON.stringify({ title: 'PRIVATE_NEWER', content: '另一个窗口的草稿' });
      if (race !== 'readback') localStorage.setItem(key, newer);
      const originalSet = localStorage.setItem.bind(localStorage);
      const write = vi.spyOn(localStorage, 'setItem').mockImplementation((name, value) => {
        originalSet(name, value);
        if (name === key && race === 'readback') originalSet(name, newer);
      });
      try {
        await page.submit();
      } finally { write.mockRestore(); }
      expect(feedbackService.newFeedback).not.toHaveBeenCalled();
      expect(page.errorMessage).toContain('重新打开');
      expect(page.errorMessage).toContain('复制');
      expect(page.errorMessage).not.toContain('PRIVATE_NEWER');
      expect(page.formLocked).toBe(false);
      expect(page.content).toBe('设备控制后一直没有任何响应');
      fixture.destroy();
      expect(localStorage.getItem(key)).toBe(newer);
    });
  }

  for (const change of ['edit', 'opt-out', 'refresh'] as const) {
    it('uses the displayed draft after storage silently skipped an autosave: ' + change, async () => {
      page.includeDiagnostics = true;
      await page.refreshDiagnostics();
      const key = 'blinker_feedback_draft';
      const before = localStorage.getItem(key);
      const originalSet = localStorage.setItem.bind(localStorage);
      const write = vi.spyOn(localStorage, 'setItem').mockImplementation((name, value) => {
        if (name !== key) originalSet(name, value);
      });
      try {
        if (change === 'edit') {
          page.content = '这是在临时无法保存期间新补充的说明';
          page.onFormChange();
        } else if (change === 'opt-out') {
          page.includeDiagnostics = false;
          page.onDiagnosticsChange();
        } else {
          diagnosticsMock.collect.mockResolvedValueOnce(diagnosticFixture('2.0'));
          await page.refreshDiagnostics();
        }
        expect(localStorage.getItem(key)).toBe(before);
      } finally { write.mockRestore(); }
      fixture.detectChanges();
      const preview = fixture.nativeElement.querySelector('.diagnostics-preview')?.textContent ?? '';
      feedbackService.newFeedback.mockResolvedValueOnce({
        status: 'complete', feedbackId: 5, diagnosticsStatus: change === 'opt-out' ? 'NOT_INCLUDED' : 'CONFIRMED',
      });
      await page.submit();
      expect(feedbackService.newFeedback).toHaveBeenCalledOnce();
      const [feedback, options] = feedbackService.newFeedback.mock.calls[0];
      expect(feedback.content).toBe(page.content);
      if (change === 'opt-out') expect(options.diagnosticsSnapshot).toBeNull();
      else expect(renderContractSnapshot(options.diagnosticsSnapshot)).toBe(preview);
      expect(page.isDone).toBe(true);
      expect(localStorage.getItem(key)).toBeNull();
    });
  }

  it('rechecks the saved marker after computing the preview digest and before HTTP dispatch', async () => {
    page.includeDiagnostics = true;
    await page.refreshDiagnostics();
    const preview = page.diagnosticsPreview;
    const post = vi.fn();
    const real = new FeedbackService({ post } as any, TestBed.inject(FeedbackDiagnostics));
    feedbackService.newFeedback.mockImplementation(real.newFeedback.bind(real));
    const newer = JSON.stringify({title:'PRIVATE_NEWER',content:'另一条反馈内容'});
    vi.stubGlobal('crypto', { subtle: { digest: () => Promise.resolve(new ArrayBuffer(32)) } });
    try {
      const result = page.submit();
      localStorage.setItem('blinker_feedback_draft', newer);
      await result;
    } finally { vi.unstubAllGlobals(); }
    expect(post).not.toHaveBeenCalled();
    expect(page.errorMessage).toContain('重新打开');
    expect(page.diagnosticsPreview).toBe(preview);
    expect(page.formLocked).toBe(false);
    expect(localStorage.getItem('blinker_feedback_draft')).toBe(newer);
  });

  it('clears the pending marker when a transient check after digest stopped dispatch and the sender is gone', async () => {
    page.includeDiagnostics = true;
    await page.refreshDiagnostics();
    const preview = page.diagnosticsPreview;
    const post = vi.fn();
    const real = new FeedbackService({ post } as any, TestBed.inject(FeedbackDiagnostics));
    feedbackService.newFeedback.mockImplementation(real.newFeedback.bind(real));
    const digest = deferred<ArrayBuffer>();
    vi.stubGlobal('crypto', { subtle: { digest: () => digest.promise } });
    try {
      const first = page.submit();
      fixture.destroy();
      const originalGet = localStorage.getItem.bind(localStorage);
      let failOnce = true;
      const read = vi.spyOn(localStorage, 'getItem').mockImplementation(name => {
        if (name === 'blinker_feedback_draft' && failOnce) {
          failOnce = false;
          throw new DOMException('unavailable', 'SecurityError');
        }
        return originalGet(name);
      });
      try {
        digest.resolve(new ArrayBuffer(32));
        await first;
      } finally { read.mockRestore(); }
      expect(failOnce).toBe(false);
    } finally { vi.unstubAllGlobals(); }
    expect(post).not.toHaveBeenCalled();
    reopen();
    expect(page.diagnosticsPreview).toBe(preview);
    expect(page.content).toBe('设备控制后一直没有任何响应');
    expect(page.submissionUnknown).toBe(false);
    expect(page.formLocked).toBe(false);
  });

  it('keeps an uncertain submission locked with the exact preview through navigation and reload', async () => {
    page.includeDiagnostics = true;
    await page.refreshDiagnostics();
    const preview = page.diagnosticsPreview;
    const first = deferred<FeedbackSubmitResult>();
    feedbackService.newFeedback.mockReturnValueOnce(first.promise);
    const pending = page.submit();
    reopen();
    expect(page.isSubmitting).toBe(true);
    expect(page.errorMessage).toBe('');
    first.reject(new FeedbackOutcomeUnknown());
    await pending;
    expect(page.submissionRecorded).toBe(false);
    expect(page.errorMessage).toContain('提交结果尚未确认');
    reopen();
    await fixture.whenStable(); // NgModel applies disabled to native controls asynchronously.
    fixture.detectChanges();
    for (const control of fixture.nativeElement.querySelectorAll('input,textarea,.type-option,.diagnostics-controls button,button[type=submit]')) {
      expect(control.disabled, control.name || control.className).toBe(true);
    }
    await page.submit();
    await page.refreshDiagnostics();
    expect(page.diagnosticsPreview).toBe(preview);
    expect(diagnosticsMock.collect).toHaveBeenCalledTimes(1);
    expect(feedbackService.newFeedback).toHaveBeenCalledTimes(1);
    expect(page.errorMessage).not.toContain('反馈已保存');
    const resume = fixture.nativeElement.querySelector('.feedback-resume');
    expect(resume).not.toBeNull();
    resume.click();
    fixture.detectChanges();
    expect(feedbackService.newFeedback).toHaveBeenCalledTimes(1);
    expect(fixture.nativeElement.querySelector('button[type=submit]').disabled).toBe(false);
    expect(page.errorMessage).toBe('');
    expect(page.diagnosticsPreview).toBe(preview);
    reopen();
    expect(fixture.nativeElement.querySelector('button[type=submit]').disabled).toBe(false);
  });

  it('marks a draft before dispatch and recovers it conservatively if the webview disappears', async () => {
    const pending = deferred<FeedbackSubmitResult>();
    feedbackService.newFeedback.mockReturnValue(pending.promise);
    const first = page.submit();
    const key = 'blinker_feedback_draft';
    const interrupted = localStorage.getItem(key)!;
    expect(JSON.parse(interrupted).submissionUnknown).toBe(true);
    pending.resolve({status:'complete',feedbackId:3,diagnosticsStatus:'NOT_INCLUDED'});
    await first;
    expect(localStorage.getItem(key)).toBeNull();
    localStorage.setItem(key, interrupted);
    reopen();
    expect(page.errorMessage).toContain('提交结果尚未确认');
    await page.submit();
    expect(feedbackService.newFeedback).toHaveBeenCalledTimes(1);
  });

  it('retains the editable draft after an explicit rejection and clears the in-flight marker', async () => {
    feedbackService.newFeedback.mockRejectedValueOnce(new GatewayHttpError({
      httpStatus:400, code:'INVALID_REQUEST', message:'PRIVATE_FEEDBACK',
    }));
    await page.submit();
    expect(page.errorMessage).toContain('校验');
    expect(page.errorMessage).not.toContain('PRIVATE_FEEDBACK');
    expect(page.errorMessage).not.toContain('诊断日志');
    reopen();
    expect(page.content).toBe('设备控制后一直没有任何响应');
    expect(fixture.nativeElement.querySelector('button[type=submit]').disabled).toBe(false);
    expect(feedbackService.newFeedback).toHaveBeenCalledTimes(1);
  });

  it('does not recreate a cleared draft when the stale page is destroyed after logout', () => {
    page.email = 'old@example.invalid';
    page.onFormChange();
    session.sessionEpoch++;
    localStorage.removeItem('blinker_feedback_draft');
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('#feedback-email')).toBeNull();
    fixture.destroy();
    expect(localStorage.getItem('blinker_feedback_draft')).toBeNull();
  });

  it('does not load another account’s draft or let a stale receipt clear its successor', async () => {
    session.sessionEpoch++;
    session.auth = {uuid:'owner-a'};
    reopen();
    page.title = '之前的标题';
    page.content = '这条反馈来自上一个会话';
    await fixture.whenStable();
    enterContact('old@example.invalid');
    await page.refreshDiagnostics();
    const pending = deferred<FeedbackSubmitResult>();
    feedbackService.newFeedback.mockReturnValue(pending.promise);
    const first = page.submit();
    session.sessionEpoch++;
    session.auth = {uuid:'owner-b'};
    reopen();
    expect(page.email).toBe('');
    expect(page.title).toBe('');
    expect(page.isSubmitting).toBe(false);
    await page.refreshDiagnostics();
    page.title = '其他人的反馈';
    page.onFormChange();
    const changed = localStorage.getItem('blinker_feedback_draft');
    expect(changed).toContain('其他人的反馈');
    pending.resolve({status:'complete',feedbackId:1,diagnosticsStatus:'CONFIRMED'});
    await first;
    expect(localStorage.getItem('blinker_feedback_draft')).toBe(changed);
    expect(page.submissionRecorded).toBe(false);
  });

  it('renders success after an asynchronous submission completes', async () => {
    const pending = deferred<FeedbackSubmitResult>();
    feedbackService.newFeedback.mockReturnValue(pending.promise);
    const submitSpy = vi.spyOn(page, 'submit');
    const form = fixture.nativeElement.querySelector(
      '.feedback-form'
    ) as HTMLFormElement | null;

    form?.dispatchEvent(
      new Event('submit', { bubbles: true, cancelable: true })
    );

    await vi.waitFor(() => {
      expect(page.isSubmitting).toBe(true);
      expect(fixture.nativeElement.textContent).toContain('正在提交');
    });

    const operation = submitSpy.mock.results[0]?.value as Promise<void>;
    TestBed.inject(NgZone).run(() => {
      pending.resolve({ status: 'complete', feedbackId: 3 });
    });
    await operation;
    TestBed.inject(ApplicationRef).tick();

    await vi.waitFor(() => {
      expect(page.isSubmitting).toBe(false);
      expect(page.isDone).toBe(true);
      expect(
        fixture.nativeElement.querySelector('.feedback-form')
      ).toBeNull();
      expect(
        fixture.nativeElement.querySelector('.success-card')
      ).not.toBeNull();
      expect(fixture.nativeElement.textContent).not.toContain('正在提交');
    });
  });

  it('submits email separately from the original feedback content', async () => {
    feedbackService.newFeedback.mockResolvedValue({
      status: 'complete',
      feedbackId: 3,
    });
    await fixture.whenStable();
    enterContact('user@example.com');
    page.selectType('feature');

    await page.submit();

    const request = feedbackService.newFeedback.mock.calls[0]?.[0];
    expect(request).toEqual({
      title: '设备控制异常',
      content: '设备控制后一直没有任何响应',
      label: 'feature',
      email: 'user@example.com',
    });
    expect(request.content).not.toContain('user@example.com');
    expect(request.content).not.toContain('联系邮箱');
  });

  it('submits an empty email as undefined without changing content', async () => {
    feedbackService.newFeedback.mockResolvedValue({
      status: 'complete',
      feedbackId: 3,
    });
    page.email = '   ';

    await page.submit();

    const request = feedbackService.newFeedback.mock.calls[0]?.[0];
    expect(request).toEqual({
      title: '设备控制异常',
      content: '设备控制后一直没有任何响应',
      label: 'bug',
      email: undefined,
    });
    expect(request.content).not.toContain('联系邮箱');
  });
  it('freezes a single snapshot and sends exactly the previewed object without collecting again', async () => {
    page.includeDiagnostics = true;
    await page.refreshDiagnostics();
    const snapshot = page.diagnosticsSnapshot, preview = page.diagnosticsPreview, calls = diagnosticsMock.collect.mock.calls.length;
    expect(Object.isFrozen(snapshot)).toBe(true);
    diagnosticsMock.collect.mockResolvedValue(diagnosticFixture('2.0'));
    feedbackService.newFeedback.mockResolvedValue({ status: 'complete', feedbackId: 3, diagnosticsStatus: 'CONFIRMED' });
    await page.submit();
    expect(diagnosticsMock.collect).toHaveBeenCalledTimes(calls);
    expect(feedbackService.newFeedback.mock.calls[0][1].diagnosticsSnapshot).toBe(snapshot);
    expect(page.submittedDiagnosticsPreview).toBe(preview);
    expect(diagnosticsMock.record.mock.calls.map(call => call[0])).toContain('FEEDBACK_SUBMIT_COMPLETE');
    expect(page.isDone).toBe(true);
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.success-card .diagnostics-preview')?.textContent).toBe(preview);
  });

  it('opt out passes explicit null and never collects at submit', async () => {
    const calls = diagnosticsMock.collect.mock.calls.length;
    feedbackService.newFeedback.mockResolvedValue({status:'complete',feedbackId:4,diagnosticsStatus:'NOT_INCLUDED'});
    await page.submit();
    expect(feedbackService.newFeedback.mock.calls[0][1]).toEqual({diagnosticsSnapshot:null});
    expect(diagnosticsMock.collect).toHaveBeenCalledTimes(calls);
  });

  for (const status of ['complete', 'partial']) it('retains unconfirmed '+status+' draft and snapshot without duplicate submission', async () => {
    page.includeDiagnostics = true; await page.refreshDiagnostics();
    const snapshot = page.diagnosticsSnapshot;
    feedbackService.newFeedback.mockResolvedValue({status,feedbackId:3,diagnosticsStatus:'UNCONFIRMED'});
    await page.submit(); await page.submit();
    expect(page.isDone).toBe(false); expect(page.submissionRecorded).toBe(true);
    expect(page.diagnosticsSnapshot).toBe(snapshot); expect(feedbackService.newFeedback).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem('blinker_feedback_draft')).toContain('diagnosticsSnapshot');
    expect(page.title).not.toBe('');
  });

  it('collection failure submits text once and does not claim an absent snapshot was saved', async () => {
    page.includeDiagnostics = true; diagnosticsMock.collect.mockRejectedValue(Error('metadata failed'));
    await page.refreshDiagnostics();
    feedbackService.newFeedback.mockResolvedValue({status:'complete',feedbackId:3,diagnosticsStatus:'NOT_INCLUDED'});
    await page.submit(); expect(feedbackService.newFeedback).toHaveBeenCalledTimes(1);
    expect(page.isDone).toBe(false); expect(page.diagnosticsNotice).toContain('本次只提交了文字');
    expect(page.diagnosticsReceipt).toBe('NOT_INCLUDED');
    fixture.destroy(); fixture=TestBed.createComponent(FeedbackPage); page=fixture.componentInstance; fixture.detectChanges();
    expect(page.diagnosticsNotice).toContain('本次只提交了文字');
    expect(page.diagnosticsSnapshot).toBeNull();
    await page.submit(); expect(feedbackService.newFeedback).toHaveBeenCalledTimes(1);
  });

  it('removes the local preview on opt out, including a refresh finishing after opt out', async () => {
    page.includeDiagnostics = true;
    await page.refreshDiagnostics();
    expect(page.diagnosticsSnapshot).not.toBeNull();
    const delayed = deferred<ReturnType<typeof diagnosticFixture>>();
    diagnosticsMock.collect.mockReturnValue(delayed.promise);
    const refreshing = page.refreshDiagnostics();
    page.includeDiagnostics = false;
    page.onDiagnosticsChange();
    delayed.resolve(diagnosticFixture('3.0'));
    await refreshing;
    expect(page.diagnosticsSnapshot).toBeNull();
    expect(page.diagnosticsPreview).toBe('');
    expect(JSON.parse(localStorage.getItem('blinker_feedback_draft')!).diagnosticsSnapshot).toBeNull();
    feedbackService.newFeedback.mockResolvedValue({status:'partial',feedbackId:5,diagnosticsStatus:'NOT_INCLUDED'});
    await page.submit();
    expect(feedbackService.newFeedback.mock.calls[0][1]).toEqual({diagnosticsSnapshot:null});
    expect(page.errorMessage).toContain('反馈已保存');
    expect(page.errorMessage).not.toContain('未确认接收');
    expect(page.diagnosticsNotice).toContain('未附带');
  });

  it('never logs raw request errors or rejected draft content', async () => {
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      feedbackService.newFeedback.mockRejectedValue(Error('PRIVATE_TOKEN_AND_URL'));
      await page.submit();
      expect(page.errorMessage).toContain('网络连接异常');
      fixture.destroy();
      localStorage.setItem('blinker_feedback_draft', 'PRIVATE_INVALID_DRAFT');
      fixture=TestBed.createComponent(FeedbackPage); page=fixture.componentInstance; fixture.detectChanges();
      expect(warning).toHaveBeenCalledWith('加载反馈草稿失败');
      expect(warning.mock.calls.flat().map(String).join(' ')).not.toContain('PRIVATE_');
    } finally {
      warning.mockRestore();
    }
  });

  it('keeps original snapshot after a network failure and locks parallel submissions', async () => {
    page.includeDiagnostics = true; await page.refreshDiagnostics(); const snapshot=page.diagnosticsSnapshot;
    const pending=deferred<FeedbackSubmitResult>(); feedbackService.newFeedback.mockReturnValue(pending.promise);
    const first=page.submit(); await page.submit(); expect(feedbackService.newFeedback).toHaveBeenCalledTimes(1);
    pending.resolve({status:'partial',feedbackId:3,diagnosticsStatus:'UNCONFIRMED'}); await first;
    expect(page.diagnosticsSnapshot).toBe(snapshot);
  });

  it('refresh replaces a snapshot only when explicitly requested', async () => {
    page.includeDiagnostics = true; await page.refreshDiagnostics(); const first=page.diagnosticsSnapshot;
    diagnosticsMock.collect.mockResolvedValue(diagnosticFixture('2.0'));
    expect(page.diagnosticsSnapshot).toBe(first); await page.refreshDiagnostics(); expect(page.diagnosticsSnapshot).not.toBe(first);
  });

  it('restores the validated frozen draft snapshot without silently collecting a newer one', async () => {
    page.includeDiagnostics = true; await page.refreshDiagnostics();
    feedbackService.newFeedback.mockResolvedValue({status:'partial',feedbackId:3,diagnosticsStatus:'UNCONFIRMED'});
    await page.submit(); const preview=page.diagnosticsPreview, calls=diagnosticsMock.collect.mock.calls.length;
    fixture.destroy(); fixture=TestBed.createComponent(FeedbackPage); page=fixture.componentInstance;fixture.detectChanges();
    expect(page.diagnosticsPreview).toBe(preview);expect(Object.isFrozen(page.diagnosticsSnapshot)).toBe(true);
    expect(page.submissionRecorded).toBe(true);await page.submit();
    expect(feedbackService.newFeedback).toHaveBeenCalledTimes(1);expect(diagnosticsMock.collect).toHaveBeenCalledTimes(calls);
  });

  it('rejects extra fields in persisted diagnostics instead of showing or persisting unknown content', () => {
    fixture.destroy();localStorage.setItem('blinker_feedback_draft',JSON.stringify({title:'保留标题',content:'仍然保留反馈文字内容',includeDiagnostics:false,diagnosticsSnapshot:{...diagnosticFixture(),token:'MUST_NOT_PREVIEW'}}));
    fixture=TestBed.createComponent(FeedbackPage);page=fixture.componentInstance;fixture.detectChanges();
    expect(page.title).toBe('保留标题');expect(page.diagnosticsSnapshot).toBeNull();expect(page.diagnosticsPreview).not.toContain('MUST_NOT_PREVIEW');
    page.onFormChange();expect(localStorage.getItem('blinker_feedback_draft')).not.toContain('MUST_NOT_PREVIEW');
  });

  it('keeps the first Android snapshot while awaiting one delayed screen capability response', async () => {
    fixture.destroy();
    localStorage.clear();
    vi.useFakeTimers();
    const platform = vi.spyOn(Capacitor, 'getPlatform').mockReturnValue('android');
    try {
      const request = vi.fn(() => new Promise(resolve => setTimeout(() =>
        resolve(Response.json({ status: 200, data: { screen: true } })), 900)));
      vi.stubGlobal('fetch', request);
      vi.stubGlobal('screen', { width: 360, height: 760 });
      fixture = TestBed.createComponent(FeedbackPage);
      page = fixture.componentInstance;
      fixture.detectChanges();
      await vi.advanceTimersByTimeAsync(500);
      expect(page.diagnosticsLoading).toBe(true);
      expect(page.diagnosticsSnapshot).toBeNull();
      fixture.detectChanges();
      expect(fixture.nativeElement.querySelector('.screen-coverage')?.textContent).toContain('仅在本机显示');
      expect(page.screenPreview).toMatchObject({ width: 360, height: 760 });
      expect(page.diagnosticsPreview).toBe('');
      await vi.advanceTimersByTimeAsync(400);
      expect(page.diagnosticsSnapshot?.viewport.screen).toMatchObject({ width: 360, height: 760 });
      expect(page.diagnosticsLoading).toBe(false);
      expect(request).toHaveBeenCalledTimes(1);
      expect(feedbackService.newFeedback).not.toHaveBeenCalled();
    } finally { platform.mockRestore(); vi.useRealTimers(); }
  });

  it.each(['headers', 'body'])('keeps local metrics while Android waits for %s and ignores a late capability', async stage => {
    vi.useFakeTimers();
    const platform = vi.spyOn(Capacitor, 'getPlatform').mockReturnValue('android');
    try {
      const ready = deferred<void>();
      const response = Response.json({ status: 200, data: { screen: true } });
      const decode = response.json.bind(response);
      if (stage === 'body') vi.spyOn(response, 'json').mockImplementation(() => ready.promise.then(decode));
      const request = vi.fn().mockReturnValue(stage === 'headers' ? ready.promise.then(() => response) : Promise.resolve(response));
      vi.stubGlobal('fetch', request);
      vi.stubGlobal('screen', { width: 360, height: 760 });
      page.includeDiagnostics = true;
      const pending = page.refreshDiagnostics();
      await vi.advanceTimersByTimeAsync(400);
      expect(page.screenPreview?.width).toBe(360);
      expect(page.diagnosticsPreview).toBe('');
      await vi.advanceTimersByTimeAsync(1600);
      await pending;
      expect(page.screenLimitation).toBe('timeout');
      expect(page.diagnosticsSnapshot?.viewport).toBeDefined();
      expect(page.diagnosticsSnapshot?.viewport.screen).toBeUndefined();
      expect(request.mock.calls[0][1].signal.aborted).toBe(true);
      const preview = page.diagnosticsPreview;
      ready.resolve();
      await vi.advanceTimersByTimeAsync(50);
      expect(page.diagnosticsPreview).toBe(preview);
      expect(page.diagnosticsSnapshot?.viewport.screen).toBeUndefined();
      expect(request).toHaveBeenCalledOnce();
      expect(feedbackService.newFeedback).not.toHaveBeenCalled();
    } finally { platform.mockRestore(); vi.useRealTimers(); }
  });

  it.each(['supported', 'unsupported', 'opt out', 'leave'])('protects the slow Android manual preview on %s', async result => {
    vi.useFakeTimers();
    const platform = vi.spyOn(Capacitor, 'getPlatform').mockReturnValue('android');
    try {
      const ready = deferred<Response>();
      const request = vi.fn().mockReturnValue(ready.promise);
      vi.stubGlobal('fetch', request);
      vi.stubGlobal('screen', { width: 360, height: 760 });
      page.includeDiagnostics = true;
      const reading = page.refreshDiagnostics('manual');
      expect(page.refreshDiagnostics('manual')).toBe(reading);
      await vi.advanceTimersByTimeAsync(10030);
      expect(page.diagnosticsLoading).toBe(true);
      expect(page.diagnosticsPreview).toBe('');
      expect(page.screenPreview?.width).toBe(360);
      expect(page.diagnosticsSnapshot).toBeNull();
      await page.submit();
      if (result === 'opt out') {
        page.includeDiagnostics = false;
        page.onDiagnosticsChange();
      } else if (result === 'leave') fixture.destroy();
      const cancelled = result === 'opt out' || result === 'leave';
      expect(request.mock.calls[0][1].signal.aborted).toBe(cancelled);
      if (cancelled) await reading; // Cancellation does not depend on the transport responding.
      ready.resolve(Response.json({ status: 200, data: { screen: result !== 'unsupported' } }));
      await vi.advanceTimersByTimeAsync(0);
      await reading;
      expect(page.diagnosticsLoading).toBe(false);
      expect(!!page.diagnosticsSnapshot).toBe(!cancelled);
      expect(!!page.diagnosticsSnapshot?.viewport.screen).toBe(result === 'supported');
      expect(request).toHaveBeenCalledTimes(1);
      expect(feedbackService.newFeedback).not.toHaveBeenCalled();
    } finally { platform.mockRestore(); vi.useRealTimers(); }
  });

  it('shows local screen measurements without attaching anything after metadata collection fails', async () => {
    diagnosticsMock.collect.mockRejectedValueOnce(Error('unavailable'));
    vi.stubGlobal('screen', { width: 360, height: 760 });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ status: 200, data: { screen: true } })));
    page.includeDiagnostics = true;
    await page.refreshDiagnostics();
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.screen-coverage')?.textContent).toContain('本次反馈不附带屏幕参数');
    expect(page.screenPreview?.width).toBe(360);
    expect(page.diagnosticsPreview).toBe('');
    expect(page.diagnosticsSnapshot).toBeNull();
    feedbackService.newFeedback.mockResolvedValue({status:'complete',feedbackId:3,diagnosticsStatus:'NOT_INCLUDED'});
    await page.submit();
    expect(feedbackService.newFeedback.mock.calls[0][1]).toEqual({diagnosticsSnapshot:null});
  });

  it('clears tentative readings after a rotation and leaves the manual refresh blank until settled', async () => {
    const reply = deferred<Response>();
    vi.stubGlobal('screen', { width: 360, height: 760 });
    vi.stubGlobal('fetch', vi.fn().mockReturnValue(reply.promise));
    page.includeDiagnostics = true;
    const pending = page.refreshDiagnostics();
    await vi.waitFor(() => expect(page.screenPreview?.width).toBe(360));
    vi.stubGlobal('screen', { width: 760, height: 360 });
    reply.resolve(Response.json({ status: 200, data: { screen: true } }));
    await pending;
    expect(page.screenPreview).toBeUndefined();
    const fresh = deferred<Response>();
    vi.stubGlobal('fetch', vi.fn().mockReturnValue(fresh.promise));
    const manual = page.refreshDiagnostics('manual');
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(page.screenPreview).toBeUndefined();
    fresh.resolve(Response.json({ status: 200, data: { screen: true } }));
    await manual;
    expect(page.screenPreview?.width).toBe(760);
  });

  it.each(['supported', 'timeout', 'opt out'])('checks the cold gateway once within the first preview budget: %s', async outcome => {
    fixture.destroy();
    localStorage.clear();
    vi.useFakeTimers();
    try {
      const reply = deferred<Response>();
      const request = vi.fn().mockReturnValue(reply.promise);
      vi.stubGlobal('fetch', request);
      vi.stubGlobal('screen', { width: 360, height: 760 });
      fixture = TestBed.createComponent(FeedbackPage);
      page = fixture.componentInstance;
      fixture.detectChanges();
      expect(request).toHaveBeenCalledOnce();
      expect(page.diagnosticsLoading).toBe(true);
      // An empty visit intentionally never persists its diagnostic snapshot.
      page.title = '屏幕参数';
      page.onFormChange();
      const pending = page.refreshDiagnostics(); // Join the initial read.
      await vi.advanceTimersByTimeAsync(400);
      expect(page.diagnosticsLoading).toBe(true);
      expect(page.diagnosticsSnapshot).toBeNull();
      if (outcome === 'opt out') {
        page.includeDiagnostics = false;
        page.onDiagnosticsChange();
      }
      if (outcome === 'timeout') {
        await vi.advanceTimersByTimeAsync(100);
        expect(request.mock.calls[0][1].signal.aborted).toBe(true);
        expect(page.diagnosticsLoading).toBe(false);
        expect(page.screenLimitation).toBe('timeout');
        expect(page.screenPreview).toMatchObject({ width: 360, height: 760 });
      }
      const previous = page.diagnosticsPreview;
      reply.resolve(Response.json({ status: 200, data: { screen: true } }));
      await vi.advanceTimersByTimeAsync(0);
      await pending;
      fixture.detectChanges();
      const coverage = fixture.nativeElement.querySelector('.screen-coverage')?.textContent;
      const draft = JSON.parse(localStorage.getItem('blinker_feedback_draft')!);
      if (outcome === 'supported') {
        expect(page.diagnosticsSnapshot?.viewport.screen).toMatchObject({ width: 360, height: 760 });
        expect(coverage).toContain('日志包含上方屏幕参数');
        expect(draft.diagnosticsSnapshot.viewport.screen).toEqual(page.screenPreview);
      } else {
        expect(page.diagnosticsPreview).toBe(previous);
        expect(draft.diagnosticsSnapshot?.viewport.screen).toBeUndefined();
        if (outcome === 'timeout') expect(coverage).toContain('检查超时');
        else expect(page.screenPreview).toBeUndefined();
      }
      expect(request).toHaveBeenCalledOnce();
      expect(feedbackService.newFeedback).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });

  it.each([true, false])('keeps the preview when native app metadata stalls (screen support: %s)', async supported => {
    vi.useFakeTimers();
    const native = vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(true);
    try {
      const info = deferred<Awaited<ReturnType<typeof App.getInfo>>>();
      vi.mocked(App.getInfo).mockReset().mockReturnValueOnce(info.promise);
      vi.stubGlobal('screen', { width: 360, height: 760 });
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ status: 200, data: { screen: supported } })));
      diagnosticsMock.collect.mockImplementationOnce(collectFeedbackDiagnosticSnapshot);
      page.includeDiagnostics = true;
      const capture = page.refreshDiagnostics();
      await vi.advanceTimersByTimeAsync(500);
      await capture;
      fixture.detectChanges();
      expect(App.getInfo).toHaveBeenCalledOnce();
      expect(page.diagnosticsLoading).toBe(false);
      expect(page.diagnosticsSnapshot).toMatchObject({
        appVersion: 'unavailable', appBuild: 'unavailable', native: true,
      });
      expect(page.screenPreview).toMatchObject({ width: 360, height: 760 });
      const coverage = fixture.nativeElement.querySelector('.screen-coverage')?.textContent;
      if (supported) {
        expect(page.diagnosticsSnapshot?.viewport.screen).toMatchObject({ width: 360, height: 760 });
        expect(coverage).toContain('日志包含上方屏幕参数');
      } else {
        expect(page.diagnosticsSnapshot?.viewport).not.toHaveProperty('screen');
        expect(coverage).toContain('其他参数仅在本机显示');
        expect(coverage).toContain('服务暂不支持详细参数');
      }
      const preview = page.diagnosticsPreview;
      expect(preview).toContain('[App diagnostics v2]');
      info.resolve({ name: 'private', id: 'private', version: '3.0.59', build: '3000059' });
      await vi.advanceTimersByTimeAsync(1);
      expect(page.diagnosticsPreview).toBe(preview);
      expect(feedbackService.newFeedback).not.toHaveBeenCalled();
    } finally {
      native.mockRestore();
      vi.useRealTimers();
    }
  });

  it('uses a bounded 500ms capture and a late result cannot replace the displayed snapshot', async () => {
    vi.useFakeTimers();try{
      page.includeDiagnostics=true;const pending=deferred<any>();diagnosticsMock.collect.mockReturnValue(pending.promise);
      const capture=page.refreshDiagnostics();await vi.advanceTimersByTimeAsync(500);await capture;
      expect(page.diagnosticsSnapshot).toBeNull();pending.resolve(diagnosticFixture('3.0'));await Promise.resolve();await Promise.resolve();
      expect(page.diagnosticsSnapshot).toBeNull();feedbackService.newFeedback.mockResolvedValue({status:'complete',feedbackId:3,diagnosticsStatus:'NOT_INCLUDED'});
      await page.submit();expect(feedbackService.newFeedback).toHaveBeenCalledTimes(1);
    }finally{vi.useRealTimers();}
  });

  it('partial with a matched log receipt says logs are saved and a new feedback requires an explicit action', async () => {
    page.includeDiagnostics=true;await page.refreshDiagnostics();feedbackService.newFeedback.mockResolvedValue({status:'partial',feedbackId:3,diagnosticsStatus:'CONFIRMED'});
    await page.submit();expect(page.errorMessage).toContain('反馈和诊断日志已保存');expect(page.diagnosticsNotice).toContain('已确认接收');
    const calls=feedbackService.newFeedback.mock.calls.length;fixture.detectChanges();expect(fixture.nativeElement.textContent).toContain('写新反馈');
    page.writeNewFeedback();await page.refreshDiagnostics();expect(page.submissionRecorded).toBe(false);expect(page.title).toBe('');expect(page.content).toBe('');expect(feedbackService.newFeedback).toHaveBeenCalledTimes(calls);
  });

});
