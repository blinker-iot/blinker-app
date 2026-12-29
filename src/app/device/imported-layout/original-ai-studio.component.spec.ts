import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { Subject } from 'rxjs';
import { API } from '../../configs/api.config';
import { GatewayHttpError } from '../../core/model/response.model';
import { DEVICE_CONSOLE_HOST } from '../../core/device-v2/console-host';
import type { DeviceUiEndpoint } from '../../core/device-v2/device-ui.port';
import { DeviceV2EndpointKind as Kind, DeviceV2ValueType as Type } from '../../core/protocol/device-v2/types';
import { bindAuthSessionScope, captureAuthSessionScope } from '../../core/services/auth-session-scope';
import { DataService } from '../../core/services/data.service';
import { componentRequest, InterfaceGenerationService } from '../../sections/device/device-uic/interface-generation.service';
import { readOriginalDocument } from './imported-document';
import type { DraftEntry } from './original-draft';
import { OriginalAiStudioComponent } from './original-ai-studio.component';
import { loaded } from './original-picture.testing';

const sw: DeviceUiEndpoint = { id: 4, key: 'private-relay', role: 'property', valueType: 'boolean',
  manifestType: Type.Boolean, manifestKind: Kind.Property, readable: true, writable: true, notifies: true, value: true };
const num: DeviceUiEndpoint = { ...sw, id: 7, key: 'temperature', writable: false, valueType: 'number',
  unit: '°C', manifestType: Type.Float32, value: 23.75 };
const txt: DeviceUiEndpoint = { ...sw, id: 8, key: 'private-note', writable: true, valueType: 'text',
  manifestType: Type.Text, value: 'live reading' };
const proposed = { type: 'complete', data: { summary: '', widgets: [
  { id: 'original-2', title: '室温', width: 4, emphasized: true },
  { id: 'original-1', title: '灯', width: 4, emphasized: false },
] } };

describe('original layout generation from visible capabilities', () => {
  async function mount(signedIn = true) {
    const data = { sessionEpoch: 4, authDataChanged: new Subject<void>(), authTokensRenewed: new Subject<void>(), isAuthCommitted: signedIn,
      user: { id: 'author' }, auth: { uuid: 'author', accessToken: 'local-fixture' } };
    bindAuthSessionScope(data.auth as NonNullable<DataService['auth']>, captureAuthSessionScope(), () => true);
    const copyText = vi.fn(async (_text: string) => {});
    await TestBed.configureTestingModule({ imports: [OriginalAiStudioComponent], providers: [
      provideHttpClient(), provideHttpClientTesting(), { provide: DataService, useValue: data },
      { provide: DEVICE_CONSOLE_HOST, useValue: { copyText } },
    ] }).compileComponents();
    const fixture = TestBed.createComponent(OriginalAiStudioComponent);
    const http = TestBed.inject(HttpTestingController);
    const page = fixture.componentInstance;
    const adopt = vi.fn();
    page.accept.subscribe(adopt);
    const set = (name: string, value: unknown) => { fixture.componentRef.setInput(name, value); fixture.detectChanges(); };
    fixture.componentRef.setInput('scopeKey', 'private-device');
    set('endpoints', [sw, num, txt]);
    return { page, fixture, http, data, copyText, set, adopt };
  }
  afterEach(() => TestBed.resetTestingModule());

  it('uses a readable AI canvas until its own image or the embedded editor background is ready', async () => {
    const { fixture, set, adopt, page } = await mount(false);
    const root = fixture.nativeElement as HTMLElement;
    const picture = () => root.querySelector<HTMLImageElement>('.preview-background img');
    const expectBackground = (shown: boolean) => {
      expect(root.querySelector('.canvas')!.classList.contains('image-ready')).toBe(shown);
      const board = root.querySelector<HTMLElement>('app-original-board')!;
      expect(board.style.getPropertyValue('--plain-caption-ink')).toBe(shown ? '' : '#333');
    };
    const skin = { headerColor: 'transparent', headerStyle: 'dark', background: { img: 'assets/img/bg/1.jpg', isFull: false } };
    set('skin', skin);
    const first = picture()!;
    expectBackground(false);
    loaded(first);
    fixture.detectChanges();
    expectBackground(true);
    const remote = { ...skin, background: { img: 'https://images.example.invalid/expired.jpg', isFull: true } };
    set('skin', remote);
    expectBackground(false);
    const expired = picture()!;
    expect(expired).not.toBe(first);
    expired.dispatchEvent(new Event('load')); // no decoded pixels
    fixture.detectChanges();
    expectBackground(false);
    expired.dispatchEvent(new Event('error'));
    fixture.detectChanges();
    expectBackground(false);
    expect(page.skin).toEqual(remote);
    set('offerApply', true);
    expect(picture()).toBeNull();
    expectBackground(false);
    set('parentImageReady', true);
    expectBackground(true);
    set('parentImageReady', false);
    expectBackground(false);
    expect(picture()).toBeNull();
    expect(adopt).not.toHaveBeenCalled();
  });

  function background(t: Awaited<ReturnType<typeof mount>>, paused: boolean) {
    t.fixture.componentRef.setInput('backgrounded', paused);
    t.set('active', !paused);
  }

  async function generateOnce(t: Awaited<ReturnType<typeof mount>>) {
    const first = t.page.generate();
    t.http.expectOne(API.INTERFACE_GENERATE).flush(JSON.stringify(proposed));
    await first;
    t.fixture.detectChanges();
    expect(t.page.generated).toBe(true);
  }

  function startRenewal(t: Awaited<ReturnType<typeof mount>>) {
    const previous = t.data.auth;
    t.data.isAuthCommitted = false;
    t.data.auth = { ...previous, accessToken: 'rotated-fixture' };
    bindAuthSessionScope(t.data.auth as NonNullable<DataService['auth']>, captureAuthSessionScope(), () => true);
    t.data.authDataChanged.next();
    t.fixture.detectChanges();
    return previous;
  }

  it.each(['commit', 'rollback', 'background'])('holds a finished layout through same-session renewal (%s)', async mode => {
    const t = await mount();
    t.set('offerApply', true);
    t.page.prompt = '温度放在上面';
    await generateOnce(t);
    const prior = t.page.entries;
    const previous = startRenewal(t);
    expect(t.fixture.nativeElement.textContent).toContain('正在更新登录状态');
    expect(t.page.entries).toHaveLength(0);
    expect(t.page.creditScope).toBeUndefined();
    await t.page.generate();
    await t.page.copy();
    t.page.adopt();
    expect(t.copyText).not.toHaveBeenCalled();
    expect(t.adopt).not.toHaveBeenCalled();
    if (mode === 'background') background(t, true);
    t.set('endpoints', [sw, { ...num, value: 31 }, txt]);
    t.data.isAuthCommitted = true;
    if (mode === 'rollback') {
      t.data.auth = previous;
      t.data.authDataChanged.next();
    } else {
      t.data.authTokensRenewed.next();
    }
    if (mode === 'background') {
      expect(t.page.entries).toHaveLength(0);
      background(t, false);
    }
    t.fixture.detectChanges();
    expect(t.page.entries).toEqual(prior);
    expect(t.page.entries).not.toBe(prior);
    expect(t.page.prompt).toBe('温度放在上面');
    expect(t.page.values.get(num.key)).toBe(31);
    expect(t.page.creditScope).toBeTruthy();
    expect(t.page.message).toBe('');
    t.page.adopt();
    expect(t.adopt).toHaveBeenCalledWith(prior);
    t.http.expectNone(API.INTERFACE_GENERATE);
  });

  it.each(['session', 'subject', 'binding', 'capability'])('retires a held layout on a %s change during renewal', async change => {
    const t = await mount();
    t.page.prompt = '不应恢复';
    await generateOnce(t);
    const previous = startRenewal(t);
    if (change === 'session') t.data.sessionEpoch++;
    if (change === 'subject') t.data.auth.uuid = 'different';
    if (change === 'binding') {
      bindAuthSessionScope(t.data.auth as NonNullable<DataService['auth']>, captureAuthSessionScope(), () => false);
    }
    if (change === 'capability') t.set('endpoints', [{ ...sw, writable: false }, num, txt]);
    t.data.authDataChanged.next();
    t.data.auth = previous;
    t.data.isAuthCommitted = true;
    t.data.authDataChanged.next();
    t.set('endpoints', [sw, num, txt]);
    expect(t.page.generated).toBe(false);
    expect(t.page.prompt).toBe('');
    expect(t.page.entries).toHaveLength(3);
    t.http.expectNone(API.INTERFACE_GENERATE);
  });

  it.each(['cancel', 'renewal'])('ignores an already resolved second proposal after %s', async reason => {
    const t = await mount();
    t.set('offerApply', true);
    await generateOnce(t);
    const prior = t.page.entries;
    const pending = t.page.generate();
    t.http.expectOne(API.INTERFACE_GENERATE).flush(JSON.stringify({ type: 'complete', data: {
      summary: '', widgets: [proposed.data.widgets[1]],
    } }));
    // The HTTP response is complete but the component continuation is still queued.
    if (reason === 'cancel') t.page.cancel();
    else {
      startRenewal(t);
      t.data.isAuthCommitted = true;
      t.data.authTokensRenewed.next();
    }
    await pending;
    expect(t.page.entries).toEqual(prior);
    expect(t.page.message).toContain('仍可能消耗额度');
    expect(t.adopt).not.toHaveBeenCalled();
    t.page.adopt();
    expect(t.adopt).toHaveBeenCalledWith(prior);
    t.http.expectNone(API.INTERFACE_GENERATE);
  });

  it('keeps the previous proposal and network warning across copies and backgrounding', async () => {
    const t = await mount();
    await generateOnce(t);
    const prior = t.page.entries;
    let complete!: () => void;
    t.copyText.mockImplementationOnce(() => new Promise<void>(resolve => { complete = resolve; }));
    const copying = t.page.copy();
    t.page.prompt = '改成只看灯';
    const pending = t.page.generate();
    t.http.expectOne(API.INTERFACE_GENERATE).error(new ProgressEvent('error'));
    await pending;
    complete();
    await copying;
    t.fixture.detectChanges();
    expect(t.page.entries).toBe(prior);
    expect(t.page.message).toContain('请勿重复生成');
    expect(t.page.message).toContain('上一次生成的布局');
    expect(t.fixture.nativeElement.textContent).not.toContain('已复制');
    await t.page.copy();
    t.fixture.detectChanges();
    expect(t.fixture.nativeElement.textContent).toContain('已复制');
    expect(t.fixture.nativeElement.textContent).toContain('请勿重复生成');
    background(t, true);
    background(t, false);
    expect(t.page.entries).toEqual(prior);
    expect(t.page.prompt).toBe('改成只看灯');
    expect(t.page.message).toContain('请勿重复生成');
    expect(t.fixture.nativeElement.textContent).not.toContain('已复制');
    t.http.expectNone(API.INTERFACE_GENERATE);
  });

  it('never carries a pending replacement across a reset, failed regeneration or interruption', async () => {
    const t = await mount();
    t.set('offerApply', true);
    t.set('replacementWarning', '将覆盖组件草稿');
    await generateOnce(t);
    t.page.adopt();
    t.page.reset();
    t.page.adopt(true);
    expect(t.adopt).not.toHaveBeenCalled();
    t.page.adopt();
    const pending = t.page.generate();
    t.http.expectOne(API.INTERFACE_GENERATE).error(new ProgressEvent('error'));
    await pending;
    t.page.adopt(true);
    expect(t.adopt).not.toHaveBeenCalled();
    t.page.adopt();
    background(t, true);
    background(t, false);
    t.page.adopt(true);
    expect(t.adopt).not.toHaveBeenCalled();
    t.page.adopt();
    t.page.adopt(true);
    expect(t.adopt).toHaveBeenCalledExactlyOnceWith(t.page.entries);
    t.http.expectNone(API.INTERFACE_GENERATE);
  });

  it.each(['prompt', 'complete', 'regenerating'])('resumes only a finished draft and prompt after app background (%s)', async state => {
    const t = await mount();
    t.page.prompt = '温度放在开关上面';
    if (state !== 'prompt') await generateOnce(t);
    const last = t.page.entries;
    const outstanding = state === 'regenerating' ? t.page.generate() : undefined;
    const request = outstanding && t.http.expectOne(API.INTERFACE_GENERATE);
    background(t, true);
    if (request) {
      expect(request.cancelled).toBe(true);
      await outstanding;
    }
    expect(t.page.busy).toBe(false);
    expect(t.page.prompt).toBe('');
    expect(t.page.entries).toHaveLength(0);
    expect(t.fixture.nativeElement.querySelector('app-original-board')).toBeNull();
    await t.page.generate();
    await t.page.copy();
    expect(t.copyText).not.toHaveBeenCalled();
    t.set('endpoints', [sw, { ...num, value: 31 }, txt]);
    t.data.authDataChanged.next();
    background(t, false);
    expect(t.page.prompt).toBe('温度放在开关上面');
    expect(t.page.generated).toBe(state !== 'prompt');
    expect(t.page.entries).toEqual(last);
    expect(t.page.entries).not.toBe(last);
    expect(t.page.values.get(num.key)).toBe(31);
    if (request) expect(t.page.message).toContain('已停止等待');
    t.page.reset();
    expect(t.page.entries.map(x => x.widget.key)).toEqual([sw.key, num.key, txt.key]);
    t.http.expectNone(API.INTERFACE_GENERATE);
    expect(t.adopt).not.toHaveBeenCalled();
  });

  it.each(['account', 'session', 'permission', 'device', 'capability', 'exit'])(
    'discards the paused proposal and prompt permanently on %s change', async change => {
      const t = await mount();
      t.page.prompt = '这份草稿不应恢复';
      await generateOnce(t);
      background(t, true);
      if (change === 'account') {
        t.data.auth.uuid = 'other';
        t.data.authDataChanged.next();
        t.data.auth.uuid = 'author';
      } else if (change === 'session') {
        t.data.sessionEpoch++;
        t.data.authDataChanged.next();
      } else if (change === 'permission') {
        t.set('allowAi', false);
        t.set('allowAi', true);
      } else if (change === 'device') {
        t.set('scopeKey', 'other');
        t.set('scopeKey', 'private-device');
      } else if (change === 'capability') {
        t.set('endpoints', [{ ...sw, writable: false }, num, txt]);
        t.set('endpoints', [sw, num, txt]);
      } else {
        // The cached Ionic page leaves while the app is still in the background.
        t.set('backgrounded', false);
      }
      background(t, false);
      expect(t.page.prompt).toBe('');
      expect(t.page.generated).toBe(false);
      expect(t.page.entries.map(x => x.widget.key)).toEqual([sw.key, num.key, txt.key]);
      t.http.expectNone(API.INTERFACE_GENERATE);
      expect(t.adopt).not.toHaveBeenCalled();
    },
  );

  it('renders live read-only original widgets without logging in, requesting AI, sending commands or saving', async () => {
    const t = await mount(false);
    t.http.expectNone(() => true);
    const dom = t.fixture.nativeElement as HTMLElement;
    expect(dom.querySelectorAll('app-original-tile fieldset:disabled')).toHaveLength(3);
    expect(dom.querySelector('widget-number')).toBeTruthy();
    expect(dom.textContent).toContain('live reading');
    expect(dom.querySelector('.ai')).toBeNull();
    expect(t.page.entries.map(x => x.widget.type)).toEqual(['btn', 'num', 'tex']);
    t.page.adopt();
    expect(t.adopt).not.toHaveBeenCalled();
    await t.page.copy();
    const layout = t.copyText.mock.calls[0][0];
    expect(layout).not.toContain('live reading');
    expect(layout).not.toContain('private-device');
    expect(readOriginalDocument({ format: 'layouter', data: layout })?.dashboard.map(w => w.key)).toEqual([sw.key, num.key, txt.key]);
    t.set('endpoints', []);
    expect(dom.querySelector('app-original-tile')).toBeNull();
  });

  it('keeps a chosen custom background on the phone without copying its URL or query into ZIPSON', async () => {
    const t = await mount(false);
    const skin = { headerColor: 'transparent', headerStyle: 'dark',
      background: { img: 'https://images.example.invalid/private-photo.jpg?link=sample', isFull: true } };
    t.set('skin', skin);
    const dom = t.fixture.nativeElement as HTMLElement;
    expect(dom.querySelector('button.copy')?.textContent).toContain('仅复制组件');
    expect(dom.textContent).toContain('复制时会移除自定义背景网址');
    await t.page.copy();
    const encoded = t.copyText.mock.calls[0][0];
    expect(encoded).not.toMatch(/example\.invalid|private-photo|link=sample/);
    const document = readOriginalDocument({ format: 'layouter', data: encoded })!;
    expect(document.config).toMatchObject({ background: { img: '', isFull: false } });
    expect(document.dashboard).toHaveLength(3);
    expect(t.page.skin).toEqual(skin);
    expect(t.page.copyMessage).toContain('不含自定义背景网址');
    expect(t.adopt).not.toHaveBeenCalled();
  });

  it('uses matching local aliases only after anonymous generation and preserves explicit titles', async () => {
    const t = await mount();
    const alias = { key: sw.key, kind: Kind.Property, type: Type.Boolean, displayName: '插座一号' };
    const temp = { key: num.key, kind: Kind.Property, type: Type.Float32, displayName: '工作台温度' };
    const long = { key: txt.key, kind: Kind.Property, type: Type.Text, displayName: '测'.repeat(22) };
    const labels = () => t.page.entries.map(entry => entry.widget['t0']);
    const initial = labels();
    t.set('capabilityNames', [{ ...alias, kind: Kind.Action }, { ...temp, type: Type.Boolean }, long]);
    expect(labels()).toEqual(initial);
    t.set('capabilityNames', [alias, temp, long]);
    expect(labels()).toEqual(['插座一号', '工作台温度', initial[2]]);
    expect(t.fixture.nativeElement.textContent).toContain('插座一号');
    const pending = t.page.generate();
    const request = t.http.expectOne(API.INTERFACE_GENERATE);
    expect(JSON.stringify(request.request.body)).not.toMatch(/插座一号|工作台温度|测测测|private-relay|private-note/);
    const widgets = proposed.data.widgets.map(w => w.id === 'original-1'
      ? { ...w, title: request.request.body.widgets[0].title } : w);
    request.flush(JSON.stringify({ type: 'complete', data: { summary: '', widgets } }));
    await pending;
    t.fixture.detectChanges();
    expect(labels()).toEqual(['室温', '插座一号']);
    const preview = t.page.entries;
    t.set('capabilityNames', [{ ...alias, displayName: '插座二号' }]);
    expect(t.page.entries).toBe(preview);
    t.page.reset();
    expect(labels()).toEqual(['插座二号', initial[1], initial[2]]);
    t.http.expectNone(API.INTERFACE_GENERATE);
  });

  it('uses the component route once and binds the final validated proposal against local fields', async () => {
    const t = await mount();
    t.set('offerApply', true);
    t.http.expectNone(API.INTERFACE_GENERATE);
    const pending = t.page.generate();
    await t.page.generate();
    const request = t.http.expectOne(API.INTERFACE_GENERATE);
    expect(request.request.body.widgets.map((v: { type: string }) => v.type)).toEqual(['switch', 'value', 'value']);
    expect(JSON.stringify(request.request.body)).not.toMatch(/private-|live reading|23\.75|temperature|°C|manifest|local-fixture/);
    t.set('endpoints', [sw, { ...num, value: 19.5 }, txt]);
    expect(request.cancelled).toBe(false);
    t.page.adopt();
    expect(t.adopt).not.toHaveBeenCalled();
    request.flush(JSON.stringify(proposed));
    await pending;
    t.fixture.detectChanges();
    expect(t.page.values.get(num.key)).toBe(19.5);
    expect(t.page.entries.map(x => x.widget.key)).toEqual([num.key, sw.key]);
    expect(t.page.entries[0].widget['t0']).toBe('室温');
    expect(t.adopt).not.toHaveBeenCalled();
    t.page.adopt();
    expect(t.adopt).toHaveBeenCalledWith(t.page.entries);
    t.page.reset();
    expect(t.page.entries.map(x => x.widget.key)).toEqual([sw.key, num.key, txt.key]);
  });

  it('keeps one caption for missing read-only text and boolean samples until readings arrive', async () => {
    const t = await mount(false);
    const status = { ...txt, key: 'statusText', writable: false, value: undefined };
    const flag = { ...sw, key: 'power', writable: false, value: undefined };
    t.set('endpoints', [status, flag]);
    const dom = t.fixture.nativeElement as HTMLElement;
    const lines = () => Array.from(dom.querySelectorAll('.textbox'), box =>
      ['.title', '.subtitle'].map(selector => box.querySelector(selector)?.textContent?.trim()));
    expect(lines()).toEqual([['—', '状态文本'], ['—', '电源开关']]);
    const entries = t.page.entries;
    t.set('endpoints', [{ ...status, value: '手动' }, { ...flag, value: false }]);
    expect(t.page.entries).toBe(entries);
    expect(lines()).toEqual([['手动', '状态文本'], ['false', '电源开关']]);
    t.set('endpoints', [status, flag]);
    expect(lines()).toEqual([['—', '状态文本'], ['—', '电源开关']]);
    t.http.expectNone(() => true);
  });

  it('previews, adopts and copies only reachable slider ticks and shows single-tick fields as readings', async () => {
    const t = await mount();
    t.set('offerApply', true);
    const slider = { ...num, writable: true, minimum: -5, maximum: 6, step: 2.5, value: 2.5 };
    const fixed = { ...slider, id: 12, key: 'fixed', minimum: 17, maximum: 18, step: 2, value: 17 };
    t.set('endpoints', [slider, fixed]);
    const pending = t.page.generate();
    const request = t.http.expectOne(API.INTERFACE_GENERATE);
    expect(request.request.body.widgets).toEqual([
      { id: 'original-1', type: 'slider', title: '温度' },
      { id: 'original-2', type: 'value', title: '读数 2' },
    ]);
    request.flush(JSON.stringify({ type: 'complete', data: { summary: '', widgets: [
      { id: 'original-1', title: '调温', width: 8, emphasized: true },
      { id: 'original-2', title: '固定值', width: 4, emphasized: false },
    ] } }));
    await pending;
    t.fixture.detectChanges();
    expect(t.page.generated).toBe(true);
    const dom = t.fixture.nativeElement as HTMLElement;
    expect(dom.querySelectorAll('input[type="range"]')).toHaveLength(1);
    const control = dom.querySelector<HTMLInputElement>('input[type="range"]')!;
    expect([control.min, control.max, control.step]).toEqual(['-5', '5', '2.5']);
    expect(dom.querySelector('widget-range .textbox span:last-child')?.textContent).toBe('2.5°C');
    expect(control.getAttribute('aria-valuetext')).toBe('2.5°C');
    expect(dom.querySelector('widget-number')?.textContent).toContain('17');
    t.page.adopt();
    await t.page.copy();
    const adopted = t.adopt.mock.calls[0][0].map(({ widget }: DraftEntry) => widget);
    const copied = readOriginalDocument({ format: 'layouter', data: t.copyText.mock.calls[0][0] })!.dashboard;
    for (const widgets of [adopted, copied]) {
      expect(widgets).toMatchObject([
        { key: slider.key, type: 'ran', t0: '调温', min: -5, max: 5, step: 2.5, uni: '°C' },
        { key: fixed.key, type: 'num', t0: '固定值', uni: '°C' },
      ]);
    }
    t.http.expectNone(API.INTERFACE_GENERATE);
  });

  it('renders a 64-bit device counter exactly without storing its current value in the layout', async () => {
    const t = await mount(false);
    const counter: DeviceUiEndpoint = { ...num, key: 'count', manifestType: Type.UnsignedInteger,
      valueType: 'integer', value: 18446744073709551615n, unit: '次' };
    t.set('endpoints', [counter]);
    const dom = t.fixture.nativeElement as HTMLElement;
    expect(dom.querySelector('widget-number')?.textContent).toContain('18446744073709551615');
    await t.page.copy();
    expect(t.copyText.mock.calls[0][0]).not.toContain('18446744073709551615');
    t.set('endpoints', [{ ...counter, value: 0 }]);
    expect(dom.querySelector('widget-number .value')?.textContent).toContain('0');
    t.http.expectNone(() => true);
  });

  it('warns before copying over 20 rows but keeps every widget available for the in-app draft', async () => {
    const t = await mount(false);
    const fields = Array.from({ length: 11 }, (_, i) => ({ ...txt, key: 'sensor' + i, id: i + 1 }));
    t.set('endpoints', fields);
    const dom = t.fixture.nativeElement as HTMLElement;
    const copy = dom.querySelector<HTMLButtonElement>('button.copy')!;
    const notice = () => dom.querySelector('.copy-warning')?.textContent;
    expect(notice()).toContain('22 行');
    expect(notice()).toContain('原版点灯 App');
    expect(notice()).toContain('20 行');
    expect(notice()).not.toContain('采用');
    expect(copy.disabled).toBe(true);
    copy.click();
    expect(t.copyText).not.toHaveBeenCalled();
    t.set('offerApply', true);
    expect(notice()).toContain('200 行');
    dom.querySelector<HTMLButtonElement>('button.primary')!.click();
    expect(t.adopt).toHaveBeenCalledWith(t.page.entries);
    expect(t.page.entries).toHaveLength(11);
    t.set('endpoints', fields.slice(0, 10));
    expect(notice()).toBeUndefined();
    expect(copy.disabled).toBe(false);
    copy.click();
    expect(readOriginalDocument({ format: 'layouter', data: t.copyText.mock.calls[0][0] })?.dashboard).toHaveLength(10);
    t.http.expectNone(() => true);
  });

  it.each(['account', 'scopeKey', 'active', 'endpoints', 'allowAi', 'cancel', 'destroy'])('retires outstanding generation on %s', async reason => {
    const t = await mount();
    const pending = t.page.generate();
    const request = t.http.expectOne(API.INTERFACE_GENERATE);
    if (reason === 'account') { t.data.sessionEpoch++; t.data.authDataChanged.next(); }
    else if (reason === 'cancel') t.page.cancel();
    else if (reason === 'destroy') {
      t.fixture.destroy();
      expect(t.data.authDataChanged.observed).toBe(false);
      expect(t.data.authTokensRenewed.observed).toBe(false);
    }
    else t.set(reason, reason === 'scopeKey' ? 'other' : reason === 'endpoints' ? [txt, num, sw] : false);
    expect(request.cancelled).toBe(true);
    await pending;
    expect(t.page.busy).toBe(false);
    expect(t.page.generated).toBe(false);
    expect(t.adopt).not.toHaveBeenCalled();
    t.http.expectNone(API.INTERFACE_GENERATE);
  });

  it('keeps a manual retry busy when the cancelled request finishes rejecting', async () => {
    const t = await mount();
    const first = t.page.generate();
    t.http.expectOne(API.INTERFACE_GENERATE).error(new ProgressEvent('error'));
    t.page.cancel();
    t.http.expectNone(API.INTERFACE_GENERATE);
    const retry = t.page.generate();
    const current = t.http.expectOne(API.INTERFACE_GENERATE);
    await first;
    expect(t.page.busy).toBe(true);
    expect(t.page.message).toBe('');
    current.flush(JSON.stringify(proposed));
    await retry;
    expect(t.page.busy).toBe(false);
    expect(t.page.generated).toBe(true);
    expect(t.adopt).not.toHaveBeenCalled();
    t.http.expectNone(API.INTERFACE_GENERATE);
  });

  it('keeps only the free layout when AI access changes after a response but before its adoption', async () => {
    const t = await mount();
    await generateOnce(t);
    t.page.prompt = '仅保留开关';
    const pending = t.page.generate();
    t.http.expectOne(API.INTERFACE_GENERATE).flush(JSON.stringify(proposed));
    t.set('allowAi', false);
    expect(t.page.creditScope).toBeUndefined();
    const denied = t.page.generate();
    t.set('allowAi', true);
    await Promise.all([pending, denied]);
    expect(t.page.prompt).toBe('');
    expect(t.page.busy).toBe(false);
    expect(t.page.generated).toBe(false);
    expect(t.page.entries.map(x => x.widget.key)).toEqual([sw.key, num.key, txt.key]);
    expect(t.adopt).not.toHaveBeenCalled();
    t.http.expectNone(API.INTERFACE_GENERATE);
  });

  it.each([45, 64])('generates %i original Chinese readouts beyond the previous 4 KiB limit', async count => {
    const t = await mount();
    const endpoints = Array.from({ length: count }, (_, i) => ({ ...num, key: 'private-sensor-' + i, id: i + 1 }));
    t.set('endpoints', endpoints);
    t.page.prompt = count === 45 ? '🌱'.repeat(600) : '温度优先'.repeat(300);
    expect(t.page.prompt.length).toBe(1200);
    const pending = t.page.generate();
    const request = t.http.expectOne(API.INTERFACE_GENERATE);
    const wire = JSON.stringify(request.request.body);
    expect(new TextEncoder().encode(wire).length).toBeGreaterThan(4096);
    expect(wire).not.toContain('private-sensor-');
    expect(request.request.body.widgets).toHaveLength(count);
    const widgets = endpoints.map((_, i) => ({
      id: 'original-' + (i + 1), title: '温室土壤湿度 ' + (i + 1), width: 4, emphasized: false,
    })).reverse();
    request.flush(JSON.stringify({ type: 'complete', data: { summary: '', widgets } }));
    await pending;
    expect(t.page.generated).toBe(true);
    expect(t.page.entries.map(entry => entry.widget.key)).toEqual(endpoints.map(e => e.key).reverse());
    expect(t.page.entries[0].widget).toMatchObject({ type: 'num', t0: '温室土壤湿度 ' + count, uni: '°C' });
    t.http.expectNone(API.INTERFACE_GENERATE);
  });

  it('counts serialized UTF-8 bytes at the inclusive 32 KiB limit and keeps the last preview', async () => {
    const t = await mount();
    t.set('endpoints', Array.from({ length: 64 }, (_, i) => ({ ...num, key: 'sensor-' + i, id: i + 1 })));
    t.page.prompt = '灯光';
    // JSON escapes each control character as six bytes. Exercise the full
    // body limit without exceeding either the 64-byte title or prompt limit.
    const source = t.page['source'];
    expect(source).toHaveLength(64);
    for (const tile of source) tile.title = '\u0001'.repeat(64);
    const byteLength = () => new TextEncoder().encode(JSON.stringify(componentRequest(t.page.prompt, source, 'natural'))).length;
    const padding = 32768 - byteLength();
    t.page.prompt += '\u0001'.repeat(Math.floor(padding / 6)) + 'x'.repeat(padding % 6);
    expect(t.page.prompt.length + 1).toBeLessThanOrEqual(1200);
    expect(byteLength()).toBe(32768);
    const pending = t.page.generate();
    const request = t.http.expectOne(API.INTERFACE_GENERATE);
    expect(new TextEncoder().encode(JSON.stringify(request.request.body)).length).toBe(32768);
    const widgets = source.map(({ id }, i) => ({ id, title: '温度' + i, width: 4, emphasized: false }));
    request.flush(JSON.stringify({ type: 'complete', data: { summary: '', widgets } }));
    await pending;
    expect(t.page.generated).toBe(true);
    const previous = t.page.entries;
    t.page.prompt += 'x';
    expect(byteLength()).toBe(32769);
    await t.page.generate();
    t.http.expectNone(API.INTERFACE_GENERATE);
    expect(t.page.entries).toBe(previous);
    expect(t.page.message).toContain('超出上限');
  });

  it.each([17, undefined, 0, 61])('distinguishes admission throttling from an active task (delay %s)', async retryAfterSeconds => {
    const t = await mount();
    await generateOnce(t);
    const previous = t.page.entries;
    const send = vi.spyOn(TestBed.inject(InterfaceGenerationService), 'generate').mockRejectedValueOnce(
      new GatewayHttpError({ httpStatus: 429, code: 'INTERFACE_AI_RATE_LIMIT', message: 'upstream', retryAfterSeconds }));
    await t.page.generate();
    expect(send).toHaveBeenCalledOnce();
    expect(t.page.entries).toBe(previous);
    expect(t.page.message).toContain(retryAfterSeconds === 17 ? '17 秒' : '稍后');
    expect(t.page.message).toContain('上一次生成的布局');
    expect(t.page.message).not.toMatch(/当前任务|额度|upstream/);
  });

  it.each([
    ['INTERFACE_AI_RATE_LIMIT', '过于频繁'],
    ['INTERFACE_AI_UNAVAILABLE', '服务暂不可用'],
    ['INTERFACE_AI_ACCESS_DENIED', '使用权限'],
  ])('keeps the prior layout and usage warning on a streamed %s after a partial preview', async (code, reason) => {
    const t = await mount();
    await generateOnce(t);
    const previous = t.page.entries;
    const pending = t.page.generate();
    t.http.expectOne(API.INTERFACE_GENERATE).flush([
      { type: 'start' },
      { type: 'preview', data: { summary: '', widgets: [proposed.data.widgets[1]] } },
      { type: 'error', code },
    ].map(event => JSON.stringify(event)).join('\n') + '\n');
    await pending;
    expect(t.page.entries).toBe(previous);
    expect(t.page.message).toContain(reason);
    expect(t.page.message).toContain('请勿重复生成');
    expect(t.page.message).toContain('上一次生成的布局');
    expect(t.adopt).not.toHaveBeenCalled();
    t.http.expectNone(API.INTERFACE_GENERATE);
  });

  it.each([400, 413])('keeps the previous proposal if a deployment rejects the request with %i', async httpStatus => {
    const t = await mount();
    await generateOnce(t);
    const previous = t.page.entries;
    const send = vi.spyOn(TestBed.inject(InterfaceGenerationService), 'generate').mockRejectedValueOnce({
      httpStatus, code: httpStatus === 400 ? 'INVALID_REQUEST' : 'REQUEST_TOO_LARGE',
    });
    await t.page.generate();
    expect(send).toHaveBeenCalledTimes(1);
    expect(t.page.entries).toBe(previous);
    expect(t.page.message).toContain('缩短描述');
    expect(t.page.message).toContain('上一次生成的布局');
    expect(t.page.message).not.toMatch(/权限|额度|INVALID_REQUEST|REQUEST_TOO_LARGE/);
  });

  it('keeps the basic preview on oversized requests and invalid proposals', async () => {
    const t = await mount();
    t.set('endpoints', Array.from({ length: 45 }, (_, i) => ({ ...num, key: 'x' + i, id: i + 1 })));
    t.page.prompt = '🌱'.repeat(600) + '中';
    expect(t.page.prompt.length).toBe(1201);
    await t.page.generate();
    t.http.expectNone(API.INTERFACE_GENERATE);
    expect(t.page.message).toContain('超出上限');
    t.set('endpoints', [sw]);
    t.page.prompt = '';
    const pending = t.page.generate();
    t.http.expectOne(API.INTERFACE_GENERATE).flush(JSON.stringify(proposed));
    await pending;
    expect(t.page.entries.map(x => x.widget.key)).toEqual([sw.key]);
    expect(t.page.generated).toBe(false);
    expect(t.page.message).toBeTruthy();
  });
});
