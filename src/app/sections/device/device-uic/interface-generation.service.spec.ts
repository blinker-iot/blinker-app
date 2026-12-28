import { HttpEvent, HttpEventType, HttpHeaderResponse, HttpResponse } from '@angular/common/http';
import { of, Subject, throwError } from 'rxjs';
import { interfaceGenerationErrorMessage } from './interface-generation-error';
import { InterfaceGenerationService } from './interface-generation.service';
import { collectFeedbackDiagnosticSnapshot, resetFeedbackHistory } from '../../feedback/feedback-diagnostics';
import { capabilityTiles, InterfaceTile, toPageLayout } from './interface-draft';
import { legacyPreviewCards } from './legacy-preview-cards';
import { legacyCommand, readLegacyPanel, writeLegacyPanel } from '../../../core/device-v2/legacy-panel';
import type { BlinkerDevice } from '../../../core/model/device.model';
import type { DeviceUiSnapshot } from '../../../core/device-v2/device-ui.port';
import { UI_THEME_IDS } from '../../../core/device-v2/ui-theme';

const tile: InterfaceTile = { id: 'power', key: 'private-key', type: 'switch', title: '电源', value: '开启', unit: '', width: 8, emphasized: false, legacy: { mode: 1 } };
const proposal = { summary: '主控置顶', widgets: [{ id: 'power', title: '电源', width: 8, emphasized: true }] };
const line = (type: string, data?: unknown) => JSON.stringify({ type, data }) + '\n';

describe('component generation failure boundaries', () => {
  const snapshot: DeviceUiSnapshot = {
    manifestAccepted: true, manifestFingerprint: 'f'.repeat(64), manifestRevision: 2, stateRevision: 1, stateFresh: true,
    endpoints: [{ id: 1, key: tile.key, role: 'property', valueType: 'boolean', readable: true, writable: true, notifies: true }],
  };
  const stage = '{"type":"stage","round":1,"stage":"generate"}\n';
  const denied = 'INTERFACE_AI_ACCESS_DENIED';
  const sensitive = 'PRIVATE_INTERNAL_DETAIL';
  it('records one result per attempt without copying private response or device data', async () => {
    resetFeedbackHistory();
    const text = (body: string) => of(new HttpResponse({ status: 200, body }));
    const post = vi.fn()
      .mockReturnValueOnce(text(line('start') + JSON.stringify({ type: 'error', code: denied, message: sensitive })))
      .mockReturnValueOnce(text(stage + JSON.stringify({ type: 'error', code: 'INTERFACE_AI_QUOTA_EXCEEDED' })))
      .mockReturnValueOnce(text(line('preview', proposal)))
      .mockReturnValueOnce(throwError(() => ({ status: 403, message: sensitive })))
      .mockReturnValueOnce(text(line('complete', proposal)));
    const service = new InterfaceGenerationService({ post } as never);
    await failure(service.generate(sensitive, [tile]));
    await failure(service.generate(sensitive, [tile], 'natural', { snapshot }));
    await failure(service.generate(sensitive, [tile]));
    await failure(service.generate(sensitive, [tile]));
    await service.generate(sensitive, [tile]);
    const events = (await collectFeedbackDiagnosticSnapshot())!.events.filter(e => e.kind === 'ai');
    expect(events.map(e => e.code)).toEqual(['AI_GENERATE_ACCESS_DENIED', 'AI_WORKFLOW_QUOTA_EXCEEDED',
      'AI_GENERATE_INCOMPLETE', 'AI_GENERATE_REJECTED', 'AI_GENERATE_SUCCESS']);
    expect(JSON.stringify(events)).not.toMatch(/PRIVATE_INTERNAL_DETAIL|private-key|电源|主控置顶/);
    expect(post).toHaveBeenCalledTimes(5);
    resetFeedbackHistory();
  });

  it('discards late AI errors after the previous session was cleared', async () => {
    resetFeedbackHistory();
    const events = new Subject<HttpEvent<string>>();
    const pending = failure(new InterfaceGenerationService({ post: () => events } as never).generate('test', [tile]));
    resetFeedbackHistory();
    events.next(new HttpResponse({ body: JSON.stringify({ type: 'error', code: denied }) }));
    expect((await pending).code).toBe(denied);
    expect((await collectFeedbackDiagnosticSnapshot())!.events.some(e => e.kind === 'ai')).toBe(false);
  });

  const failure = (pending: Promise<unknown>) => pending.then(() => { throw new Error('Unexpected success'); },
    error => ({ code: error.code, message: interfaceGenerationErrorMessage(error), detail: String(error) }));

  it.each([
    [denied, '模型使用权限'], ['INTERFACE_AI_QUOTA_EXCEEDED', '额度不足'],
    ['INTERFACE_AI_RATE_LIMIT', '频繁'], ['INTERFACE_AI_REGION_MISMATCH', '服务区域'],
    ['INTERFACE_AI_UNAVAILABLE', '暂不可用'], ['INTERFACE_AI_BUSY', '正忙'],
  ])('keeps a split HTTP 200 workflow error %s distinct from admission', async (code, text) => {
    const events = new Subject<HttpEvent<string>>();
    const post = vi.fn(() => events);
    const pending = failure(new InterfaceGenerationService({ post } as never).generate('test', [tile], 'natural', { snapshot }));
    const body = stage + JSON.stringify({ type: 'error', code, message: sensitive });
    events.next(new HttpHeaderResponse({ status: 200 }));
    events.next({ type: HttpEventType.DownloadProgress, loaded: 12, partialText: body.slice(0, -5) });
    events.next(new HttpResponse({ body }));
    const result = await pending;
    expect(result.code).toBe(code);
    expect(result.message).toContain(text);
    expect(result.message).toContain('请勿重复生成');
    expect(result.message).not.toMatch(/请稍后再试|INTERFACE_AI_|PRIVATE_INTERNAL_DETAIL/);
    expect(post).toHaveBeenCalledOnce();
    expect(events.observed).toBe(false);
  });

  it('does not mistake local rendering failures for account or model restrictions', async () => {
    const badCallback = () => { throw Object.assign(new Error(sensitive), { code: denied }); };
    for (const [body, options] of [
      [stage, { snapshot, onProgress: badCallback }],
      [line('preview', proposal), { onPreview: badCallback }],
    ] as const) {
      const post = vi.fn(() => of(new HttpResponse({ body })));
      const result = await failure(new InterfaceGenerationService({ post } as never).generate('test', [tile], 'natural', options));
      expect(result.code).toBe('INTERFACE_AI_INVALID_RESPONSE');
      expect(result.message).not.toMatch(/权限|PRIVATE_INTERNAL_DETAIL/);
      expect(post).toHaveBeenCalledOnce();
    }
  });

  it('rejects stale local capabilities before sending and without a billing warning', async () => {
    const post = vi.fn();
    const result = await failure(new InterfaceGenerationService({ post } as never)
      .generate('test', [tile], 'natural', { snapshot: { ...snapshot, endpoints: [] } }));
    expect(result.message).toContain('重新读取');
    expect(result.message).toContain('尚未开始');
    expect(result.message).not.toMatch(/权限|额度/);
    expect(post).not.toHaveBeenCalled();
  });

  it('does not accept a response that overwrites a partial error record', async () => {
    const events = new Subject<HttpEvent<string>>();
    const pending = failure(new InterfaceGenerationService({ post: () => events } as never).generate('test', [tile]));
    events.next({ type: HttpEventType.DownloadProgress, loaded: 12, partialText: line('start') + '{"type":"err' });
    events.next(new HttpResponse({ body: line('start') + line('complete', proposal) }));
    expect((await pending).code).toBe('INTERFACE_AI_INVALID_RESPONSE');
  });

  it('permits the last split UTF-8 character to settle without redelivering the preview', async () => {
    const events = new Subject<HttpEvent<string>>();
    const onPreview = vi.fn();
    const pending = new InterfaceGenerationService({ post: () => events } as never)
      .generate('test', [tile], 'natural', { onPreview });
    const preview = line('start') + line('preview', proposal);
    const tail = line('complete', proposal);
    const partialText = preview + tail.slice(0, tail.indexOf('主')) + '\uFFFD';
    events.next({ type: HttpEventType.DownloadProgress, loaded: partialText.length, partialText });
    events.next(new HttpResponse({ body: preview + tail }));
    expect((await pending).summary).toBe(proposal.summary);
    expect(onPreview).toHaveBeenCalledOnce();
  });

  it('distinguishes an unfinished record from an illegal record and never displays arbitrary codes', async () => {
    for (const [body, expected] of [
      [stage + '{"type":"error","code":"INTERFACE_AI_ACCESS_', 'INTERFACE_AI_INCOMPLETE'],
      [stage + '{"type":"error","code":\n', 'INTERFACE_AI_INVALID_RESPONSE'],
      [JSON.stringify({ type: 'stage', code: denied }), 'INTERFACE_AI_INVALID_RESPONSE'],
      [stage + JSON.stringify({ errorCode: denied }), 'INTERFACE_AI_INVALID_RESPONSE'],
      [JSON.stringify({ type: 'error', mode: 'custom', code: denied }), 'INTERFACE_AI_INVALID_RESPONSE'],
      [JSON.stringify({ type: 'error', code: sensitive, message: denied }), 'INTERFACE_AI_GENERATION_FAILED'],
    ]) {
      const post = vi.fn(() => of(new HttpResponse({ body })));
      const result = await failure(new InterfaceGenerationService({ post } as never).generate('test', [tile], 'natural', { snapshot }));
      expect(result.code).toBe(expected);
      expect(result.detail).not.toContain(sensitive);
      expect(result.message).not.toMatch(/权限|INTERFACE_AI_|PRIVATE_INTERNAL_DETAIL/);
      expect(result.message).toContain('请勿重复生成');
      expect(post).toHaveBeenCalledOnce();
    }
  });

  it.each([
    [403, 'AUTH_TOKEN_INVALID', '账号验证被拒绝'], [403, 'HTTP_403', '具体原因尚未确认'],
    [429, 'INTERFACE_AI_RATE_LIMIT', '频繁'], [503, 'INTERFACE_AI_UNAVAILABLE', '暂不可用'],
    [400, 'INVALID_REQUEST', '检查输入'],
  ] as const)('handles ordinary HTTP %i %s without trusting the server message', async (httpStatus, code, text) => {
    const post = vi.fn(() => throwError(() => ({ httpStatus, code, message: sensitive + denied })));
    const result = await failure(new InterfaceGenerationService({ post } as never).generate('test', [tile]));
    expect(result.message).toContain(text);
    expect(result.message).not.toMatch(/权限|消耗额度|PRIVATE_INTERNAL_DETAIL|INTERFACE_AI_/);
    expect(post).toHaveBeenCalledOnce();
  });
});

describe('style generation transport', () => {
  it('bounds layout hints by UTF-8 bytes and restores echoed long titles by id without leaking keys', async () => {
    const prefix = '温'.repeat(20) + '🌡';
    const source = [tile, { ...tile, id: 'long', title: prefix + '度' },
      { ...tile, id: 'other', title: '传'.repeat(21) + '🌱' }, { ...tile, id: 'blank', title: '  ' }];
    const hints = ['电源', prefix, '传'.repeat(21), '组件 4'];
    const widgets = source.map(({ id }, i) => ({ id, title: hints[i], width: 4, emphasized: false })).reverse();
    widgets[1].title = '湿度';
    const result = { summary: 'ok', widgets };
    const post = vi.fn().mockReturnValue(of(new HttpResponse({ body: line('preview', result) + line('complete', result) })));
    const onPreview = vi.fn();
    const layout = await new InterfaceGenerationService({ post } as never).generate('layout', source, 'natural', { onPreview });
    expect(post.mock.calls[0][1].widgets).toEqual(source.map(({ id, type }, i) => ({ id, type, title: hints[i] })));
    expect(layout.tiles.map(t => t.title)).toEqual(['组件 4', '湿度', prefix + '度', '电源']);
    expect(onPreview).toHaveBeenCalledExactlyOnceWith(layout);
    expect(source[3].title).toBe('  ');
  });

  it('uses simple layout hints while preserving MQTT colors, choices and commands through preview and save', async () => {
    const device: BlinkerDevice = {
      deviceName: 'private-device', config: { mode: 'mqtt', broker: 'test', customName: '灯', layouter: JSON.stringify({
        dashboard: [{ type: 'col', key: 'rgb', t0: 'Lamp' }, { type: 'btn', mode: 2, key: 'go', t0: 'Run', cus: 'private-action' }],
      }) },
      data: { rgb: [10, 20, 30, 75], scene: 'day' }, storage: {}, subject: new Subject(),
    };
    const { document, bindings } = readLegacyPanel(device);
    // A selector can come from a saved component board alongside the original controls.
    document.widgets.push({ widgetId: 'choice', endpointKey: 'scene', type: 'select', variant: 'mode', title: 'Scene',
      grid: { x: 0, y: 8, width: 4, height: 2 } });
    bindings['choice'] = { field: { id: 2, key: 'scene', role: 'property', valueType: 'text',
      readable: true, writable: true, notifies: false, choices: ['day', 'night'] }, source: { key: 'scene' } };
    device.config.layouter = writeLegacyPanel(device.config.layouter, document, bindings);
    const source = capabilityTiles(device);
    const arranged = { summary: 'ok', widgets: [...source].reverse().map(({ id, title }) =>
      ({ id, title, width: 4, emphasized: false })) };
    const body = line('start') + line('preview', arranged) + line('complete', arranged);
    const post = vi.fn().mockReturnValue(of(new HttpResponse({ body })));
    const onPreview = vi.fn();
    const result = await new InterfaceGenerationService({ post } as never).generate('layout', source, 'natural', { onPreview });
    expect(post.mock.calls[0][1]).toEqual({ mode: 'component', prompt: 'layout', style: 'natural', widgets: [
      { id: 'legacy-0', title: 'Lamp', type: 'input' },
      { id: 'legacy-1', title: 'Run', type: 'button' },
      { id: 'choice', title: 'Scene', type: 'input' },
    ] });
    expect(source.map(tile => tile.type)).toEqual(['color', 'button', 'select']);
    expect(onPreview).toHaveBeenCalledExactlyOnceWith(result);
    const cards = legacyPreviewCards(result.tiles, device);
    expect(cards.map(card => [card.widget.type, card.widget.variant])).toEqual([
      ['select', 'mode'], ['button', 'action'], ['color', 'picker'],
    ]);
    expect(cards[0].field?.choices).toEqual(['day', 'night']);
    expect(cards[2].value).toBe(0x0a141e);
    device.config.layouter = writeLegacyPanel(device.config.layouter,
      { ...document, widgets: cards.map(card => card.widget) }, bindings);
    const saved = readLegacyPanel(device);
    expect(saved.document.widgets.map(widget => widget.endpointKey)).toEqual(['scene', 'go', 'rgb']);
    expect(legacyCommand(saved.bindings['legacy-0'], device, 0x112233)).toEqual([17, 34, 51, 75]);
    expect(legacyCommand(saved.bindings['legacy-1'], device, null, true)).toBe('private-action');
    expect(legacyCommand(saved.bindings['choice'], device, 'night')).toBe('night');
  });

  it('sends the selected style with descriptors only and keeps local bindings', async () => {
    const post = vi.fn().mockReturnValue(of(new HttpResponse({ body: JSON.stringify({ data: proposal }) })));
    const service = new InterfaceGenerationService({ post } as never);

    for (const style of UI_THEME_IDS) {
      const result = await service.generate('主控置顶', [tile], style);

      expect(post.mock.lastCall?.[1]).toEqual({ mode: 'component', prompt: '主控置顶', style, widgets: [{ id: 'power', title: '电源', type: 'switch' }] });
      expect(result.tiles[0].key).toBe('private-key'); expect(result.tiles[0].legacy).toEqual({ mode: 1 });
    }
  });

  it('renders complete streamed previews before completion, tolerates split lines and avoids duplicate delivery', async () => {
    const events = new Subject<HttpEvent<string>>();
    const onPreview = vi.fn();
    const service = new InterfaceGenerationService({ post: () => events } as never);
    let completed = false;
    const pending = service.generate('test', [tile], 'dark', { onPreview }).then(value => { completed = true; return value; });
    const preview = line('start') + line('preview', proposal);

    events.next({ type: HttpEventType.DownloadProgress, loaded: 5, partialText: preview.slice(0, -2) });
    expect(onPreview).not.toHaveBeenCalled();
    events.next({ type: HttpEventType.DownloadProgress, loaded: preview.length, partialText: preview });
    expect(onPreview).toHaveBeenCalledTimes(1); expect(completed).toBe(false);
    events.next(new HttpResponse({ body: preview + line('complete', proposal) }));
    expect((await pending).tiles[0].key).toBe('private-key'); expect(onPreview).toHaveBeenCalledTimes(1);
  });

  describe('cumulative component previews', () => {
    const source = [tile, { ...tile, id: 'fan' }, { ...tile, id: 'pump' }];
    const power = proposal.widgets[0];
    const fan = { ...power, id: 'fan', title: '风扇' };
    const pump = { ...power, id: 'pump', title: '水泵' };
    const preview = (...widgets: typeof power[]) => line('preview', { summary: '', widgets });
    const done = (...widgets: typeof power[]) => line('complete', { summary: '完成', widgets });

    it('allows growth across chunks, including a last widget that arrives only at completion', async () => {
      const events = new Subject<HttpEvent<string>>();
      const onPreview = vi.fn();
      const service = new InterfaceGenerationService({ post: () => events } as never);
      const pending = service.generate('test', source, 'natural', { onPreview });
      const first = line('start') + preview(power);
      const more = first + preview(power, fan);
      for (const partialText of [first, first, more]) {
        events.next({ type: HttpEventType.DownloadProgress, loaded: partialText.length, partialText });
      }
      events.next(new HttpResponse({ body: more + done(power, fan, pump) }));
      expect((await pending).tiles.map(t => t.id)).toEqual(['power', 'fan', 'pump']);
      expect(onPreview.mock.calls.map(([view]) => view.tiles.length)).toEqual([1, 2]);
    });

    it.each([
      ['replayed preview', preview(power, fan) + done(power, fan)],
      ['smaller preview', preview(power) + done(power, fan)],
      ['reordered preview', preview(fan, power, pump) + done(fan, power, pump)],
      ['renamed preview', preview({ ...power, title: '已更改' }, fan, pump) + done(power, fan, pump)],
      ['reordered completion', done(fan, power)],
      ['smaller completion', done(power)],
      ['changed width', done({ ...power, width: 4 }, fan)],
      ['changed emphasis', done(power, { ...fan, emphasized: false })],
    ])('rejects %s before replacing any shown component', async (_label, tail) => {
      const events = new Subject<HttpEvent<string>>();
      const onPreview = vi.fn();
      const service = new InterfaceGenerationService({ post: () => events } as never);
      const pending = service.generate('test', source, 'natural', { onPreview });
      const first = line('start') + preview(power, fan);
      events.next({ type: HttpEventType.DownloadProgress, loaded: first.length, partialText: first });
      events.next(new HttpResponse({ body: first + tail }));
      await expect(pending).rejects.toMatchObject({ code: 'INTERFACE_AI_INVALID_RESPONSE' });
      expect(onPreview).toHaveBeenCalledOnce();
      expect(events.observed).toBe(false);
    });
  });

  it('leaves error-response chunks to the authentication interceptor before a successful replay', async () => {
    const events = new Subject<HttpEvent<string>>();
    const pending = new InterfaceGenerationService({ post: () => events } as never).generate('test', [tile]);

    events.next(new HttpHeaderResponse({ status: 401 }));
    events.next({ type: HttpEventType.DownloadProgress, loaded: 20, partialText: '{"errorCode":"AUTH_TOKEN_EXPIRED"}\n' });
    expect(events.observed).toBe(true);
    events.next(new HttpHeaderResponse({ status: 200 }));
    events.next(new HttpResponse({ body: line('complete', proposal) }));
    expect((await pending).summary).toBe(proposal.summary);
  });

  it('aborts the HTTP subscription and never delivers late previews', async () => {
    const events = new Subject<HttpEvent<string>>();
    const signal = new AbortController(); const onPreview = vi.fn();
    const pending = new InterfaceGenerationService({ post: () => events } as never).generate('test', [tile], 'natural', { signal: signal.signal, onPreview });

    signal.abort();
    await expect(pending).rejects.toMatchObject({ code: 'INTERFACE_AI_CANCELLED' });
    expect(events.observed).toBe(false);
    events.next(new HttpResponse({ body: line('preview', proposal) })); expect(onPreview).not.toHaveBeenCalled();
  });

  it('rejects truncated, invalid, or failed streams instead of allowing partial drafts to be applied', async () => {
    for (const body of [line('preview', proposal), line('complete', { ...proposal, widgets: [{ ...proposal.widgets[0], id: 'invented' }] }), '{broken', JSON.stringify({ type: 'error', code: 'INTERFACE_AI_TIMEOUT' })]) {
      const service = new InterfaceGenerationService({ post: () => of(new HttpResponse({ body })) } as never);

      await expect(service.generate('test', [tile])).rejects.toThrow();
    }
  });

  it('accepts a single legacy success but never treats an error or mixed stream as that envelope', async () => {
    const run = (body: string) => new InterfaceGenerationService({ post: () => of(new HttpResponse({ body })) } as never)
      .generate('test', [tile]);
    await expect(run(JSON.stringify({ status: 200, data: proposal }))).resolves.toMatchObject({ summary: proposal.summary });
    await expect(run(JSON.stringify({ status: 409, errorCode: 'INTERFACE_AI_REQUEST_PENDING', data: proposal })))
      .rejects.toMatchObject({ code: 'INTERFACE_AI_REQUEST_PENDING' });
    const final = line('complete', proposal);
    for (const body of [
      JSON.stringify({ type: false, data: proposal }), JSON.stringify({ type: 'complete', mode: 'custom', data: proposal }),
      line('preview', {}) + final, line('start') + line('start') + final, line('unknown') + final,
      line('preview', proposal) + JSON.stringify({ data: proposal }), final + final, final + line('error'), final + line('preview', proposal),
    ]) await expect(run(body)).rejects.toMatchObject({ code: 'INTERFACE_AI_INVALID_RESPONSE' });
  });

  it.each(['no response', 'truncated', 'rewritten', 'trailing error', 'trailing fragment'])(
    'never commits a progress-only complete after %s', async outcome => {
      const events = new Subject<HttpEvent<string>>();
      const pending = new InterfaceGenerationService({ post: () => events } as never).generate('test', [tile]);
      const partialText = line('complete', proposal);
      const progress = outcome === 'trailing fragment' ? partialText + '{"type":"er' : partialText;
      events.next({ type: HttpEventType.DownloadProgress, loaded: progress.length, partialText: progress });
      if (outcome === 'no response') events.complete();
      else if (outcome === 'trailing fragment') events.next(new HttpResponse({ body: partialText }));
      else events.next(new HttpResponse({ body: outcome === 'truncated' ? '' : outcome === 'rewritten'
        ? partialText.replace('主控置顶', '替换正文') : partialText + line('error') }));
      await expect(pending).rejects.toMatchObject({ code: outcome === 'no response'
        ? 'INTERFACE_AI_INCOMPLETE' : 'INTERFACE_AI_INVALID_RESPONSE' });
      expect(events.observed).toBe(false);
    });

  it('stops processing the current chunk when the first preview cancels', async () => {
    const controller = new AbortController();
    const onPreview = vi.fn(() => controller.abort());
    const body = line('preview', proposal).repeat(2) + line('complete', proposal);
    const service = new InterfaceGenerationService({ post: () => of(new HttpResponse({ body })) } as never);
    await expect(service.generate('test', [tile], 'natural', { signal: controller.signal, onPreview }))
      .rejects.toMatchObject({ code: 'INTERFACE_AI_CANCELLED' });
    expect(onPreview).toHaveBeenCalledOnce();
  });

  it('binds readable controls as secondary readings in the preview, final layout and refinement', async () => {
    const endpoints: DeviceUiSnapshot['endpoints'] = [
      { id: 1, key: 'running', role: 'property', valueType: 'boolean', readable: true, writable: false, notifies: false },
      { id: 2, key: 'relay', role: 'property', valueType: 'boolean', readable: true, writable: true, notifies: false },
    ];
    const snapshot: DeviceUiSnapshot = {
      manifestAccepted: true, manifestFingerprint: 'a'.repeat(64), manifestRevision: 1, stateRevision: 1, stateFresh: true, endpoints,
    };
    const source: InterfaceTile[] = [
      { ...tile, key: 'running', type: 'value', id: 'current', width: 4 },
      { ...tile, key: 'relay', type: 'switch', id: 'control', width: 4 },
    ];
    const merged = { id: 'current', title: '运行', type: 'value', variant: 'status', width: 4, appearance: 'default', extras: ['control'] };
    const response = (widget = merged) => ['draft', 'complete'].map(type => JSON.stringify({
      type, round: 1, data: { proposal: { summary: '运行状态', widgets: [widget] } },
    })).join('\n');
    const post = vi.fn().mockReturnValue(of(new HttpResponse({ body: response() })));
    const service = new InterfaceGenerationService({ post } as never);
    const onPreview = vi.fn();
    const base = await service.generate('合并读数', source, 'natural', { snapshot, onPreview });
    expect(onPreview).toHaveBeenCalledWith(base);
    expect(base.tiles).toHaveLength(1);
    expect(base.tiles[0]).toMatchObject({ type: 'value', key: 'running', extras: [{ id: 'control', key: 'relay' }] });
    expect(toPageLayout(base.tiles, snapshot, 1).widgets[0].extraKeys).toEqual(['relay']);
    await service.refine('保持读数', source, 'natural', { snapshot, base });
    expect(post.mock.calls[1][1].baseProposal.widgets[0].extras).toEqual(['control']);

    const invalid = { code: 'INTERFACE_AI_INVALID_RESPONSE' };
    for (const extras of [['current'], ['unknown'], ['control', 'control']]) {
      post.mockReturnValueOnce(of(new HttpResponse({ body: response({ ...merged, extras }) })));
      await expect(service.generate('无效绑定', source, 'natural', { snapshot, onPreview })).rejects.toMatchObject(invalid);
    }
    const writeOnly = { ...snapshot, endpoints: [endpoints[0], { ...endpoints[1], readable: false }] };
    await expect(service.generate('只写开关', source, 'natural', { snapshot: writeOnly, onPreview })).rejects.toMatchObject(invalid);
    expect(onPreview).toHaveBeenCalledOnce();
  });

  it('requires the new workflow draft and its matching completion, never the refinement base', async () => {
    const snapshot: DeviceUiSnapshot = {
      manifestAccepted: true, manifestFingerprint: 'a'.repeat(64), manifestRevision: 1, stateRevision: 1, stateFresh: true,
      endpoints: [{ id: 1, key: tile.key, role: 'property', valueType: 'boolean', readable: true, writable: true, notifies: true }],
    };
    const source: InterfaceTile[] = [{ ...tile, width: 4 }];
    const base = { tiles: source, summary: '上次布局' };
    const run = (body: string) => new InterfaceGenerationService({ post: () => of(new HttpResponse({ body })) } as never)
      .refine('test', source, 'natural', { snapshot, base });
    const record = (type: string, round: number, summary: string) => JSON.stringify({ type, round, data: { proposal: {
      summary, widgets: [{ id: tile.id, title: tile.title, type: 'switch', width: 4, appearance: 'default' }],
    } } }) + '\n';
    const previous = record('draft', 0, base.summary);
    const stage = '{"type":"stage","round":1,"stage":"generate"}\n';
    const next = record('draft', 1, '新布局'), end = record('complete', 1, '新布局');
    await expect(run(previous + stage + next + end)).resolves.toMatchObject({ summary: '新布局' });
    for (const body of [
      previous + record('complete', 0, base.summary), previous + record('complete', 1, base.summary),
      stage + stage + next + end, stage.replace('generate', 'unknown') + next + end,
      next + next + end, next + record('complete', 1, '冲突布局'), next + end + end,
    ]) await expect(run(body)).rejects.toMatchObject({ code: 'INTERFACE_AI_INVALID_RESPONSE' });
    await expect(run(previous + stage + next + '{"type":"error","code":"INTERFACE_AI_TIMEOUT"}'))
      .rejects.toMatchObject({ code: 'INTERFACE_AI_TIMEOUT' });
  });

  it('bounds the whole request even if the server keeps sending data', async () => {
    vi.useFakeTimers();

    try {
      const events = new Subject<HttpEvent<string>>();
      const pending = new InterfaceGenerationService({ post: () => events } as never).generate('test', [tile]);
      const assertion = expect(pending).rejects.toMatchObject({ code: 'INTERFACE_AI_TIMEOUT' });

      for (let i = 0; i < 5; i++) {
        await vi.advanceTimersByTimeAsync(10000);
        events.next({ type: HttpEventType.DownloadProgress, loaded: 1, partialText: line('start') });
      }

      await vi.advanceTimersByTimeAsync(5000); await assertion; expect(events.observed).toBe(false);
    } finally { vi.useRealTimers(); }
  });
});
