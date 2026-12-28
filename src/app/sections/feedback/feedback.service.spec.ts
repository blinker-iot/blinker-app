import { vi } from 'vitest';
let webcrypto: Crypto;
beforeAll(async () => { ({ webcrypto } = await vi.importActual<{ webcrypto: Crypto }>('node:crypto')); });
const mocks = { legacy: vi.fn(), render: vi.fn(), collect: vi.fn(), record: vi.fn() };
import { renderFeedbackDiagnosticSnapshot as actualRender, validateFeedbackDiagnosticSnapshot } from './feedback-diagnostics-contract.js';
import type { FeedbackDiagnosticSnapshot } from './feedback-diagnostics';
import { HttpClient, HttpErrorResponse, provideHttpClient } from '@angular/common/http';
import {
  HttpTestingController,
  provideHttpClientTesting,
} from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { throwError } from 'rxjs';
import { API } from 'src/app/configs/api.config';
import { GatewayHttpError } from 'src/app/core/model/response.model';
import {
  FEEDBACK_IMAGE_MAX_BYTES,
  FeedbackService,
} from './feedback.service';

describe('FeedbackService', () => {
  let service: FeedbackService;
  let httpTesting: HttpTestingController;

  beforeEach(() => {
    mocks.legacy.mockReset().mockResolvedValue('legacy-v1');
    mocks.render.mockReset().mockImplementation(actualRender);
    mocks.collect.mockReset();
    vi.stubGlobal('crypto', webcrypto);
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      providers: [
        FeedbackService,
        provideHttpClient(),
        provideHttpClientTesting(),
      ],
    });

    service = new FeedbackService(TestBed.inject(HttpClient), mocks);
    httpTesting = TestBed.inject(HttpTestingController);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    httpTesting.verify();
  });

  it('does not post a previous session’s draft if the account changes while hashing', async () => {
    let current = true;
    mocks.render.mockReturnValue('[App diagnostics v2]\n{}');
    const pending = service.newFeedback({title:'T',content:'body'}, {
      diagnosticsSnapshot: {events: []} as unknown as FeedbackDiagnosticSnapshot,
      isCurrent: () => current,
    });
    current = false;
    await expect(pending).rejects.toThrow('FEEDBACK_SESSION_CHANGED');
    httpTesting.expectNone(API.FEEDBACK.SUBMIT);
  });

  it.each(['user@example.com', '+8613800000000'])('posts %s only in the existing email field and treats 201 as complete', async email => {
    const pending = service.newFeedback({
      title: '[设备问题] 控制异常',
      content: '设备控制后没有响应',
      label: 'bug',
      userAgent: 'test-agent',
      email,
    });

    await new Promise(resolve => setTimeout(resolve, 0));
    const request = httpTesting.expectOne(API.FEEDBACK.SUBMIT);
    expect(request.request.method).toBe('POST');
    expect(request.request.body).toEqual({
      title: '[设备问题] 控制异常',
      content: expect.stringContaining('设备控制后没有响应'),
      label: 'bug',
      userAgent: 'test-agent',
      email,
    });
    expect(request.request.body.content).not.toContain(email);
    expect(request.request.body.uuid).toBeUndefined();
    expect(request.request.body.token).toBeUndefined();
    expect(request.request.body.recordType).toBeUndefined();
    request.flush(
      {
        status: 201,
        data: {
          feedbackId: 42,
          issueId: '5200288733',
          issueNumber: 24,
          issueUrl: 'https://github.com/blinker-iot/blinker-app/issues/24',
        },
        messages: 'Feedback created successfully',
      }
    );

    await expect(pending).resolves.toEqual({
      diagnosticsStatus: 'UNCONFIRMED',
      status: 'complete',
      feedbackId: 42,
      issueStatus: undefined,
    });
  });

  it('returns partial when a non-2xx response contains feedbackId', async () => {
    const pending = service.newFeedback({
      title: '反馈',
      content: '反馈内容',
    });

    await new Promise(resolve => setTimeout(resolve, 0));
    const request = httpTesting.expectOne(API.FEEDBACK.SUBMIT);
    expect(request.request.body.label).toBe('other');
    request.flush(
      {
        code: 'GITHUB_FEEDBACK_UNAVAILABLE',
        message: 'GitHub unavailable',
        data: { feedbackId: 7, issueStatus: 'failed' },
      },
      { status: 502, statusText: 'Bad Gateway' }
    );

    await expect(pending).resolves.toEqual({
      diagnosticsStatus: 'UNCONFIRMED',
      status: 'partial',
      feedbackId: 7,
      issueStatus: 'failed',
    });
  });

  it('rethrows an ordinary submission failure without feedbackId', async () => {
    const pending = service.newFeedback({
      title: '反馈',
      content: '反馈内容',
    });

    await new Promise(resolve => setTimeout(resolve, 0));
    const request = httpTesting.expectOne(API.FEEDBACK.SUBMIT);
    request.flush(
      { code: 'INVALID_REQUEST', message: 'content is required' },
      { status: 400, statusText: 'Bad Request' }
    );

    await expect(pending).rejects.toBeInstanceOf(HttpErrorResponse);
  });

  for (const feedbackId of [undefined, null, 0, -1, 3.5, '', '  ', false, '0', '-1', 'NaN', 'Infinity', 'null']) {
    it('does not discard an unverified 201 receipt with ID ' + JSON.stringify(feedbackId), async () => {
      const pending = service.newFeedback({ title: 'T', content: 'body' }, { diagnosticsSnapshot: null });
      httpTesting.expectOne(API.FEEDBACK.SUBMIT).flush({ status: 201, data: { feedbackId } });
      await expect(pending).rejects.toThrow('FEEDBACK_OUTCOME_UNKNOWN');
      httpTesting.expectNone(API.FEEDBACK.SUBMIT);
    });
  }

  for (const status of [0, 408, 503]) for (const data of [undefined, { feedbackId: -1 }]) {
    it('reports an ambiguous submission on HTTP ' + status + ' with data ' + JSON.stringify(data), async () => {
      const http = { post: vi.fn(() => throwError(() => new GatewayHttpError({
        httpStatus: status, code: 'FEEDBACK_UNAVAILABLE', message: 'PRIVATE',
        data,
      }))) };
      const sender = new FeedbackService(http as any, mocks);
      await expect(sender.newFeedback({ title: 'T', content: 'body' }, { diagnosticsSnapshot: null }))
        .rejects.toThrow('FEEDBACK_OUTCOME_UNKNOWN');
      expect(http.post).toHaveBeenCalledOnce();
    });
  }

  it('classifies a raw network disconnect after dispatch as uncertain without retrying', async () => {
    const pending = service.newFeedback({ title: 'T', content: 'body' }, { diagnosticsSnapshot: null });
    httpTesting.expectOne(API.FEEDBACK.SUBMIT).error(new ProgressEvent('error'));
    await expect(pending).rejects.toThrow('FEEDBACK_OUTCOME_UNKNOWN');
    httpTesting.expectNone(API.FEEDBACK.SUBMIT);
  });

  it('treats a post-commit 503 with pending issue and positive feedback ID as saved', async () => {
    const pending = service.newFeedback({ title: 'T', content: 'body' }, { diagnosticsSnapshot: null });
    httpTesting.expectOne(API.FEEDBACK.SUBMIT).flush(
      { code: 'FEEDBACK_UNAVAILABLE', data: { feedbackId: 21, issueStatus: 'pending' } },
      { status: 503, statusText: 'Service Unavailable' });
    await expect(pending).resolves.toMatchObject({
      status: 'partial', feedbackId: 21, issueStatus: 'pending', diagnosticsStatus: 'NOT_INCLUDED',
    });
    httpTesting.expectNone(API.FEEDBACK.SUBMIT);
  });

  it('recognizes normalized Gateway partial-success errors', async () => {
    const http = {
      post: () => throwError(() => new GatewayHttpError({
        httpStatus: 503,
        code: 'GITHUB_FEEDBACK_NOT_CONFIGURED',
        message: 'GitHub unavailable',
        data: { feedbackId: 'feedback-1', issueStatus: 'failed' },
      })),
    };
    const normalizedService = new FeedbackService(http as any, mocks);

    await expect(normalizedService.newFeedback({
      title: '反馈',
      content: '反馈内容',
    })).resolves.toEqual({
      diagnosticsStatus: 'UNCONFIRMED',
      status: 'partial',
      feedbackId: 'feedback-1',
      issueStatus: 'failed',
    });
  });

  it('uploads one multipart file and returns the public URL', async () => {
    const file = new Blob(['image'], { type: 'image/png' });
    const pending = service.uploadImage(file, 'feedback.png');

    const request = httpTesting.expectOne(API.FEEDBACK.UPLOAD_IMAGE);
    expect(request.request.method).toBe('POST');
    expect(request.request.body).toBeInstanceOf(FormData);
    expect((request.request.body as FormData).get('file')).toBeTruthy();
    request.flush({
      status: 200,
      data: {
        url: 'https://images.example/feedback.png',
        path: 'issues/feedback.png',
        size: 5,
        content_type: 'image/png',
      },
      messages: 'Feedback image uploaded successfully',
    });

    await expect(pending).resolves.toBe(
      'https://images.example/feedback.png'
    );
  });

  it('rejects an unsupported image type before sending a request', async () => {
    const file = new Blob(['not-an-image'], { type: 'text/plain' });

    await expect(service.uploadImage(file, 'feedback.txt')).rejects.toThrow(
      '图片仅支持 JPEG、PNG、GIF 或 WebP 格式'
    );
  });

  it('rejects an image larger than 10 MiB before sending a request', async () => {
    const file = new Blob(
      [new Uint8Array(FEEDBACK_IMAGE_MAX_BYTES + 1)],
      { type: 'image/png' }
    );

    await expect(service.uploadImage(file, 'feedback.png')).rejects.toThrow(
      '图片大小不能超过 10 MiB'
    );
  });
  for (const partial of [false, true]) for (const mode of ['exact', 'missing', 'sha', 'bytes', 'events', 'accepted', 'hashFailure']) {
    it(`snapshot ${mode} acknowledgement partial=${partial}`, async () => {
      const snapshot: FeedbackDiagnosticSnapshot = validateFeedbackDiagnosticSnapshot({
        schema: 'app-feedback-diagnostics/2', capturedAt: '2026-11-27T12:00:00.000Z',
        appVersion: '3.0.87', appBuild: '2026110601', native: false, platform: 'web',
        os: 'Windows', osVersion: '10', browser: 'Chrome', browserMajor: 130,
        language: 'zh', route: 'feedback', online: true, visibility: 'visible',
        viewport: { width: 400, height: 800, pixelRatio: 1 }, windowMinutes: 15, maxEvents: 100,
        truncated: false, events: [{ sequence: 1, at: '2026-11-27T12:00:00.000Z', kind: 'http',
          code: 'HTTP_ERROR', route: 'feedback', endpoint: 'devices', method: 'GET', status: 503,
          durationMs: 25, errorName: null, asset: null, line: null, column: null }],
      });
      const rendered = actualRender(snapshot);
      expect(rendered).toBe('[App diagnostics v2]\n' + JSON.stringify(snapshot, null, 2));
      const bytes = new TextEncoder().encode(rendered);
      const sha = Array.from(new Uint8Array(await webcrypto.subtle.digest('SHA-256', bytes)), byte => byte.toString(16).padStart(2, '0')).join('');
      if (mode === 'hashFailure') vi.stubGlobal('crypto', {});
      const pending = service.newFeedback({ title: 'T', content: 'body' }, { diagnosticsSnapshot: snapshot });
      let req: any;
      await vi.waitFor(() => { req = httpTesting.expectOne(API.FEEDBACK.SUBMIT); });
      expect(req.request.body.content).toBe('body');
      expect(req.request.body.diagnostics).toBe(rendered);
      expect(mocks.render).toHaveBeenCalledExactlyOnceWith(snapshot);
      expect(mocks.legacy).not.toHaveBeenCalled();
      expect(mocks.collect).not.toHaveBeenCalled();
      const ack: any = mode === 'missing' ? {} : { diagnosticsAccepted: mode !== 'accepted', diagnosticsSha256: mode === 'sha' ? 'bad' : sha, diagnosticsBytes: mode === 'bytes' ? 999 : bytes.length, diagnosticsEvents: mode === 'events' ? 99 : snapshot.events.length };
      req.flush({ status: 201, data: { feedbackId: 3, ...ack } }, partial ? { status: 502, statusText: 'Partial' } : undefined);
      expect(await pending).toMatchObject({ status: partial ? 'partial' : 'complete', feedbackId: 3, diagnosticsStatus: mode === 'exact' ? 'CONFIRMED' : 'UNCONFIRMED' });
    });
  }
  it('explicit null preserves body and never collects or renders', async () => {
    const pending = service.newFeedback({ title: 'T', content: 'body' }, { diagnosticsSnapshot: null });
    const req = httpTesting.expectOne(API.FEEDBACK.SUBMIT);
    expect(req.request.body.content).toBe('body');
    expect(req.request.body).not.toHaveProperty('diagnostics');
    req.flush({ status: 201, data: { feedbackId: 4 } });
    expect((await pending).diagnosticsStatus).toBe('NOT_INCLUDED');
    expect(mocks.render).not.toHaveBeenCalled();
    expect(mocks.collect).not.toHaveBeenCalled();
    expect(mocks.legacy).not.toHaveBeenCalled();
  });

  it('bounds hung digest and late resolution cannot change returned receipt', async () => {
    vi.useFakeTimers();
    try {
      let release!: (value: ArrayBuffer) => void;
      const lateDigest = new Promise<ArrayBuffer>(resolve => { release = resolve; });
      vi.stubGlobal('crypto', { subtle: { digest: vi.fn(() => lateDigest) } });
      // Renderer is isolated here to test only digest liveness, without collecting again.
      mocks.render.mockReturnValue('[App diagnostics v2]\n{}');
      const pending = service.newFeedback({ title: 'T', content: 'body' }, { diagnosticsSnapshot: { events: [] } as any });
      httpTesting.expectNone(API.FEEDBACK.SUBMIT);
      await vi.advanceTimersByTimeAsync(500);
      const req = httpTesting.expectOne(API.FEEDBACK.SUBMIT);
      expect(req.request.body.content).toBe('body');
      expect(req.request.body.diagnostics).toBe('[App diagnostics v2]\n{}');
      req.flush({ status: 201, data: { feedbackId: 8, diagnosticsAccepted: true,
        diagnosticsSha256: '00'.repeat(32), diagnosticsBytes: 25, diagnosticsEvents: 0 } });
      const receipt = await pending;
      expect(receipt.diagnosticsStatus).toBe('UNCONFIRMED');
      release(new Uint8Array(32).buffer);
      await Promise.resolve(); await Promise.resolve();
      expect(receipt.diagnosticsStatus).toBe('UNCONFIRMED');
      expect(mocks.legacy).not.toHaveBeenCalled();
      expect(mocks.collect).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });

});
