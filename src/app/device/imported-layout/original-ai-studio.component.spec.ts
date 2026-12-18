import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { Subject } from 'rxjs';
import { API } from '../../configs/api.config';
import { DEVICE_CONSOLE_HOST } from '../../core/device-v2/console-host';
import type { DeviceUiEndpoint } from '../../core/device-v2/device-ui.port';
import { DeviceV2EndpointKind as Kind, DeviceV2ValueType as Type } from '../../core/protocol/device-v2/types';
import { bindAuthSessionScope, captureAuthSessionScope } from '../../core/services/auth-session-scope';
import { DataService } from '../../core/services/data.service';
import { readOriginalDocument } from './imported-document';
import { OriginalAiStudioComponent } from './original-ai-studio.component';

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
    const data = { sessionEpoch: 4, authDataChanged: new Subject<void>(), isAuthCommitted: signedIn,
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

  it.each(['account', 'scopeKey', 'active', 'endpoints', 'cancel', 'destroy'])('retires outstanding generation on %s', async reason => {
    const t = await mount();
    const pending = t.page.generate();
    const request = t.http.expectOne(API.INTERFACE_GENERATE);
    if (reason === 'account') { t.data.sessionEpoch++; t.data.authDataChanged.next(); }
    else if (reason === 'cancel') t.page.cancel();
    else if (reason === 'destroy') {
      t.fixture.destroy();
      expect(t.data.authDataChanged.observed).toBe(false);
    }
    else t.set(reason, reason === 'scopeKey' ? 'other' : reason === 'endpoints' ? [txt, num, sw] : false);
    expect(request.cancelled).toBe(true);
    await pending;
    expect(t.page.busy).toBe(false);
    expect(t.page.generated).toBe(false);
    expect(t.adopt).not.toHaveBeenCalled();
    t.http.expectNone(API.INTERFACE_GENERATE);
  });

  it('keeps the basic preview on oversized requests and invalid proposals', async () => {
    const t = await mount();
    t.set('endpoints', Array.from({ length: 45 }, (_, i) => ({ ...num, key: 'x' + i, id: i + 1 })));
    t.page.prompt = '🌱'.repeat(600);
    await t.page.generate();
    t.http.expectNone(API.INTERFACE_GENERATE);
    expect(t.page.message).toContain('超出上限');
    t.set('endpoints', [sw]);
    const pending = t.page.generate();
    t.http.expectOne(API.INTERFACE_GENERATE).flush(JSON.stringify(proposed));
    await pending;
    expect(t.page.entries.map(x => x.widget.key)).toEqual([sw.key]);
    expect(t.page.generated).toBe(false);
    expect(t.page.message).toBeTruthy();
  });
});
