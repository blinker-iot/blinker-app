import { HTTP_INTERCEPTORS, provideHttpClient, withInterceptorsFromDi } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { COMPOSITION_BUFFER_MODE } from '@angular/forms';
import { ActivatedRoute, convertToParamMap, provideRouter } from '@angular/router';
import { SecureStorage } from '@aparajita/capacitor-secure-storage';
import { Capacitor } from '@capacitor/core';
import { App } from '@capacitor/app';
import { ModalController, NavController, Platform, provideIonicAngular } from '@ionic/angular/standalone';
import { provideTranslateService, TranslateService } from '@ngx-translate/core';
import { TipService } from '../../core/services/tip.service';
import { BehaviorSubject } from 'rxjs';
import { API } from '../../configs/api.config';
import { ServiceRegion, setServiceRegion } from '../../configs/service-region.config';
import { ServerInterceptor } from '../../core/injectable/server.interceptor';
import { AppVisibilityService } from '../../core/services/app-visibility.service';
import { AuthService } from '../../core/services/auth.service';
import { DataService } from '../../core/services/data.service';
import { DeviceV2ShareInvitationService } from '../../core/services/device-v2-share-invitation.service';
import { NoticeService } from '../../core/services/notice.service';
import { NtfyService } from '../../core/services/ntfy.service';
import { UserService } from '../../core/services/user.service';
import { LoginPage } from './login';

vi.mock('@aparajita/capacitor-secure-storage', () => ({
  SecureStorage: {
    setKeyPrefix: vi.fn().mockResolvedValue(undefined),
    get: vi.fn().mockResolvedValue(null),
    set: vi.fn().mockResolvedValue(undefined),
    remove: vi.fn().mockResolvedValue(undefined),
  },
}));
vi.mock('@capacitor/app', () => ({ App: { getInfo: vi.fn() } }));
vi.mock('capacitor-wechat', () => ({
  Wechat: {
    isInstalled: async () => ({ value: true }),
    login: async () => ({ code: 'fixture-code', state: 'fixture-state' }),
  },
}));

vi.mock('altcha-lib/v1', () => ({
  solveChallenge: vi.fn(() => ({
    promise: Promise.resolve({ number: 7, took: 1 }),
    controller: new AbortController(),
  })),
}));

// Real LoginPage template and AuthService; every HTTP request stays in the
// Angular testing backend. Manual detectChanges verifies the template contract,
// not Android/NgZone/Ionic cached-route behavior or actual email delivery.
async function render(region: ServiceRegion = 'Global', seedEmail = true) {
  setServiceRegion(region);
  const active = new BehaviorSubject(true);
  const notice = {
    showLoading: vi.fn().mockResolvedValue(undefined),
    hideLoading: vi.fn().mockResolvedValue(undefined),
    showToast: vi.fn().mockResolvedValue(undefined),
  };
  await TestBed.configureTestingModule({
    imports: [LoginPage],
    providers: [
      provideRouter([]), provideIonicAngular({ animated: false }), provideTranslateService(),
      provideHttpClient(withInterceptorsFromDi()), provideHttpClientTesting(), AuthService,
      { provide: ActivatedRoute, useValue: { snapshot: { queryParamMap: convertToParamMap({}) } } },
      DataService,
      { provide: UserService, useValue: { getAllInfo: vi.fn() } },
      { provide: NoticeService, useValue: notice },
      { provide: NtfyService, useValue: { revoke: vi.fn() } },
      { provide: NavController, useValue: { navigateRoot: vi.fn(), navigateForward: vi.fn() } },
      { provide: ModalController, useValue: { create: vi.fn() } },
      { provide: DeviceV2ShareInvitationService, useValue: { hasPending: false } },
      { provide: AppVisibilityService, useValue: { active } },
    ],
  }).compileComponents();
  const fixture = TestBed.createComponent(LoginPage), page = fixture.componentInstance;
  fixture.detectChanges(); await fixture.whenStable();
  const element = fixture.nativeElement as HTMLElement;
  function enter(name: string, value: string) {
    const input = element.querySelector<HTMLInputElement>(`input[name="${name}"]`)!;
    input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }
  if (region === 'Global' && seedEmail) enter('email', 'offline@example.invalid');
  fixture.detectChanges(); await fixture.whenStable();
  const button = element.querySelector<HTMLButtonElement>('.send-code-btn')!;
  const http = TestBed.inject(HttpTestingController);
  vi.useFakeTimers();
  // Ionic can cache this component instead of destroying it on navigation.
  // The optional call permits the same behavioral regression on the old page.
  (page as any).ionViewWillEnter?.();
  async function settle() {
    // Bounded promise turns: loading, ALTCHA, HttpClient and toast continuations.
    for (let turn = 0; turn < 12; turn++) await Promise.resolve();
    if (!fixture.componentRef.hostView.destroyed) fixture.detectChanges();
  }
  async function issuedEmailRequest(expectedEmail = 'offline@example.invalid') {
    await settle();
    const challenge = http.expectOne(API.AUTH.ALTCHA_CHALLENGE);
    expect(challenge.request.method).toBe('GET');
    challenge.flush({ algorithm: 'SHA-256', challenge: 'challenge', maxnumber: 100,
      salt: 'salt', signature: 'signature' });
    await settle();
    const request = http.expectOne(API.AUTH.EMAIL_CODE);
    expect(request.request.method).toBe('POST');
    expect(request.request.body.email).toBe(expectedEmail);
    return request;
  }
  return { fixture, page, element, button, http, notice, active, settle, issuedEmailRequest, enter };
}

describe('Login code production template and lifecycle', () => {
  afterEach(() => {
    try { TestBed.inject(HttpTestingController).verify(); }
    finally {
      TestBed.resetTestingModule();
      localStorage.clear();
      sessionStorage.clear();
      // A failed lifecycle regression must not leak its fake interval to peers.
      if (vi.isFakeTimers()) vi.clearAllTimers();
      vi.useRealTimers(); vi.restoreAllMocks();
    }
  });

  describe('local login preferences', () => {
    const box = (element: HTMLElement) =>
      element.querySelector<HTMLInputElement>('.login-actions .remember-account input[type=checkbox]')!;
    const stored = () => Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i))
      .filter(key => key?.startsWith('blinker.login.v1:')).map(key => localStorage.getItem(key));

    async function reopen(fixture: { destroy(): void }) {
      fixture.destroy();
      const next = TestBed.createComponent(LoginPage);
      next.componentInstance.ionViewWillEnter();
      next.detectChanges();
      for (let turn = 0; turn < 12; turn++) await Promise.resolve();
      next.detectChanges();
      return { fixture: next, page: next.componentInstance, element: next.nativeElement as HTMLElement };
    }

    it('restores only the chosen method without consent, including a switch back to phone', async () => {
      const f = await render('China');
      expect(box(f.element).checked).toBe(false);
      f.enter('phone', '13800000000');
      f.element.querySelector<HTMLButtonElement>('.email-login-link')!.click();
      await f.settle();
      f.enter('email', 'unsaved@example.invalid');
      f.enter('code', '012345');
      expect(stored()).toEqual(['email']);
      const next = await reopen(f.fixture);
      expect(next.page.method).toBe('email');
      expect([next.page.email, next.page.phone, next.page.code]).toEqual(['', '', '']);
      expect(box(next.element).checked).toBe(false);
      next.element.querySelector<HTMLButtonElement>('button[value=phone]')!.click();
      expect(stored()).toEqual(['phone']);
      expect((await reopen(next.fixture)).page.method).toBe('phone');
      f.http.expectNone(() => true);
    });

    it.each(['phone', 'email'] as const)('remembers a complete %s before sending and forgets it immediately', async method => {
      const f = await render('China');
      if (method === 'email') {
        f.element.querySelector<HTMLButtonElement>('.email-login-link')!.click();
        await f.settle();
      }
      const account = method === 'phone' ? '13800000000' : 'remember@example.invalid';
      f.enter(method, account);
      f.enter('code', '012345');
      box(f.element).click();
      expect(stored()).toContain(account);
      expect(stored()).not.toContain('012345');
      f.enter(method, '1');
      const next = await reopen(f.fixture);
      expect(next.page.method).toBe(method);
      expect(next.element.querySelector<HTMLInputElement>('input[name=' + method + ']')!.value).toBe(account);
      expect(next.page.code).toBe('');
      expect(box(next.element).checked).toBe(true);
      box(next.element).click();
      expect(stored()).not.toContain(account);
      const last = await reopen(next.fixture);
      expect(last.page.method).toBe(method);
      expect(last.page[method]).toBe('');
      expect(box(last.element).checked).toBe(false);
      expect(TestBed.inject(NavController).navigateRoot).not.toHaveBeenCalled();
      f.http.expectNone(() => true);
    });

    it('keeps consent separate per method, including subsequent edits and selecting a suffix', async () => {
      const f = await render('China');
      box(f.element).click();
      f.enter('phone', '138');
      expect(stored()).toEqual([]);
      f.enter('phone', '13800000000');
      f.enter('phone', '13800000001');
      expect(stored()).toEqual(['13800000001']);
      await f.settle();
      f.element.querySelector<HTMLButtonElement>('.email-login-link')!.click();
      await f.settle();
      expect(box(f.element).checked).toBe(false);
      box(f.element).click();
      f.enter('email', 'suffix@');
      await f.settle();
      const option = f.page.emailOptions[0];
      f.element.querySelector<HTMLButtonElement>('#email-option-0')!.click();
      expect(stored()).toContain(option);
      f.element.querySelector<HTMLButtonElement>('button[value=phone]')!.click();
      await f.settle();
      expect(box(f.element).checked).toBe(true);
      expect(f.page.phone).toBe('13800000001');
      box(f.element).click();
      expect(stored()).not.toContain('13800000001');
      expect(stored()).toContain(option);
    });

    it('labels the opt-in in the active language and leaves it off for an invalid saved recipient', async () => {
      localStorage.setItem('blinker.login.v1:' + API.BASE_URL + ':China:phone', '1234');
      const f = await render('China'), tr = TestBed.inject(TranslateService);
      tr.setTranslation('zh_cn', {});
      tr.setTranslation('en', {});
      tr.use('zh_cn'); await f.settle();
      expect(box(f.element).parentElement?.textContent).toContain('记住账号');
      expect(f.page.phone).toBe('');
      tr.use('en'); await f.settle();
      expect(box(f.element).parentElement?.textContent).toContain('Remember account');
      expect(box(f.element).checked).toBe(false);
    });

    function failRecipientWrite(method: 'phone' | 'email') {
      const key = 'blinker.login.v1:' + API.BASE_URL + ':China:' + method;
      const write = localStorage.setItem.bind(localStorage);
      return vi.spyOn(localStorage, 'setItem').mockImplementation((name, value) => {
        if (name === key) throw new DOMException('Full', 'QuotaExceededError');
        write(name, value);
      });
    }

    it.each(['phone', 'email'] as const)('warns about a failed remembered %s replacement and keeps the current draft', async method => {
      const f = await render('China');
      const tr = TestBed.inject(TranslateService);
      tr.setTranslation('zh_cn', {});
      tr.use('zh_cn');
      if (method === 'email') {
        f.element.querySelector<HTMLButtonElement>('.email-login-link')!.click();
        await f.settle();
      }
      const original = method === 'phone' ? '13800000000' : 'original@example.invalid';
      const replacement = method === 'phone' ? '13800000001' : 'changed@example.invalid';
      f.enter(method, original);
      box(f.element).click();
      await f.settle();
      expect(stored()).toContain(original);
      const write = failRecipientWrite(method);
      f.enter(method, replacement);
      await f.settle();
      expect(f.element.querySelector<HTMLInputElement>('input[name=' + method + ']')!.value).toBe(replacement);
      expect(box(f.element).checked).toBe(true);
      expect(stored()).toContain(original);
      expect(stored()).not.toContain(replacement);
      const warning = f.element.querySelector('[role=alert]')?.textContent;
      expect(warning).toContain('未保存');
      expect(warning).toContain('重启后仍可能显示旧账号');
      write.mockRestore();
      const next = await reopen(f.fixture);
      expect(next.page[method]).toBe(original);
      expect(next.element.querySelector('[role=alert]')).toBeNull();
      f.http.expectNone(() => true);
    });

    it('keeps a save warning on its own method and clears it on a successful edit or opt-out', async () => {
      const f = await render('China');
      const warning = () => f.element.querySelector('[role=alert]');
      const write = failRecipientWrite('phone');
      f.enter('phone', '138');
      box(f.element).click();
      await f.settle();
      expect(warning()).toBeNull();
      f.enter('phone', '13800000000');
      await f.settle();
      expect(warning()).not.toBeNull();
      f.element.querySelector<HTMLButtonElement>('.email-login-link')!.click();
      await f.settle();
      expect(warning()).toBeNull();
      f.element.querySelector<HTMLButtonElement>('button[value=phone]')!.click();
      await f.settle();
      expect(warning()).not.toBeNull();
      write.mockRestore();
      f.enter('phone', '13800000001');
      await f.settle();
      expect(stored()).toContain('13800000001');
      expect(warning()).toBeNull();
      failRecipientWrite('phone');
      f.enter('phone', '13800000002');
      await f.settle();
      expect(warning()).not.toBeNull();
      box(f.element).click();
      await f.settle();
      expect(warning()).toBeNull();
      expect(box(f.element).checked).toBe(false);
      expect(stored()).toEqual(['phone']);
      f.http.expectNone(() => true);
    });

    it('does not carry a failed save warning into registration or another region', async () => {
      const f = await render('China');
      f.element.querySelector<HTMLButtonElement>('.email-login-link')!.click();
      await f.settle();
      f.enter('email', 'unsaved@example.invalid');
      failRecipientWrite('email');
      box(f.element).click();
      await f.settle();
      expect(f.element.querySelector('[role=alert]')).not.toBeNull();
      f.element.querySelector<HTMLButtonElement>('.registration-switch')!.click();
      await f.settle();
      expect(f.element.querySelector('[role=alert]')).toBeNull();
      f.element.querySelector<HTMLButtonElement>('.registration-switch')!.click();
      await f.settle();
      expect(f.page.email).toBe('unsaved@example.invalid');
      expect(f.element.querySelector('[role=alert]')).not.toBeNull();
      f.page.ionViewWillLeave();
      setServiceRegion('Global');
      f.page.ionViewWillEnter();
      await f.settle();
      expect(f.page.email).toBe('');
      expect(box(f.element).checked).toBe(false);
      expect(f.element.querySelector('[role=alert]')).toBeNull();
      f.http.expectNone(() => true);
    });

    it('shows a failed removal, prevents stale prefill across visits and allows an explicit retry', async () => {
      const f = await render('China');
      const tr = TestBed.inject(TranslateService);
      tr.setTranslation('zh_cn', {});
      tr.use('zh_cn');
      f.enter('phone', '13800000000');
      box(f.element).click();
      await f.settle();
      expect(stored()).toEqual(['13800000000']);
      const remove = vi.spyOn(localStorage, 'removeItem').mockImplementationOnce(() => {
        throw new DOMException('Unavailable', 'SecurityError');
      });
      box(f.element).click();
      await f.settle();
      expect(box(f.element).checked).toBe(true);
      expect(f.element.querySelector('[role=alert]')?.textContent).toContain('未能清除');
      expect(stored()).toEqual(['13800000000']);
      remove.mockRestore();
      const next = await reopen(f.fixture);
      expect(next.page.phone).toBe('');
      expect(box(next.element).checked).toBe(true);
      expect(next.element.querySelector('[role=alert]')?.textContent).toContain('重启后仍可能显示');
      box(next.element).click();
      next.fixture.detectChanges();
      expect(box(next.element).checked).toBe(false);
      expect(next.element.querySelector('[role=alert]')).toBeNull();
      expect(stored()).toEqual([]);
      f.http.expectNone(() => true);
    });

    it('neither remembers nor sends a recipient beyond the 320-character email limit', async () => {
      const f = await render();
      const address = 'a'.repeat(308) + '@example.com';
      expect(address.length).toBe(320);
      f.enter('email', address);
      box(f.element).click();
      expect(stored()).toEqual([address]);
      f.enter('email', 'b' + address);
      f.button.click();
      await f.settle();
      expect(f.notice.showToast).toHaveBeenCalledWith('needValidEmail');
      expect(stored()).toEqual([address]);
      f.http.expectNone(() => true);
    });

    it('does not store an old Forms value after buffered IME blur and writes the committed address once', async () => {
      TestBed.configureTestingModule({ providers: [{ provide: COMPOSITION_BUFFER_MODE, useValue: true }] });
      const f = await render();
      const input = f.element.querySelector<HTMLInputElement>('input[name=email]')!;
      const address = 'committed@example.invalid';
      const writes = vi.spyOn(localStorage, 'setItem');
      const saved = () => writes.mock.calls.filter(([key]) => key.startsWith('blinker.login.v1:'));
      input.focus();
      input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      input.value = address;
      input.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: true }));
      input.blur();
      await f.settle();
      expect(f.page.email).toBe('offline@example.invalid');
      expect(input.value).toBe(address);
      box(f.element).click();
      expect(saved()).toEqual([]);
      input.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: address }));
      await f.settle();
      expect(saved().map(([, value]) => value)).toEqual([address]);
      expect(stored()).toEqual([address]);
      f.http.expectNone(() => true);
    });

    it('separates registration input and method from remembered sign-in', async () => {
      const f = await render('China');
      f.enter('phone', '13800000000');
      box(f.element).click();
      const toggle = () => f.element.querySelector<HTMLButtonElement>('.registration-switch')!.click();
      toggle();
      await f.settle();
      expect(box(f.element)).toBeNull();
      expect(f.page.phone).toBe('');
      f.enter('phone', '13800000001');
      f.page.selectMethod('email');
      await f.settle();
      f.enter('email', 'register@example.invalid');
      toggle();
      await f.settle();
      expect(f.page.method).toBe('phone');
      expect(f.page.phone).toBe('13800000000');
      expect(f.page.email).toBe('');
      expect(stored()).toEqual(['13800000000']);
      expect(box(f.element).checked).toBe(true);
      f.http.expectNone(() => true);
    });

    for (const method of ['phone', 'email'] as const) {
      it.each([false, true])('isolates forgotten ' + method + ' on registration (retyped: %s)', async retyped => {
        const original = method === 'phone' ? '13800000000' : 'prefill@example.invalid';
        const prefix = 'blinker.login.v1:' + API.BASE_URL + ':China:';
        localStorage.setItem(prefix + 'method', method);
        localStorage.setItem(prefix + method, original);
        const f = await render('China');
        const field = () => f.element.querySelector<HTMLInputElement>('input[name=' + method + ']')!;
        const toggle = () => f.element.querySelector<HTMLButtonElement>('.registration-switch')!.click();
        expect(box(f.element).checked).toBe(true);
        box(f.element).click();
        await f.settle();
        expect(field().value).toBe(original);
        expect(localStorage.getItem(prefix + method)).toBeNull();
        if (retyped) {
          f.enter(method, '');
          f.enter(method, original);
          await f.settle();
        }
        toggle();
        await f.settle();
        expect(box(f.element)).toBeNull();
        expect(field().value).toBe(retyped ? original : '');
        const registrationValue = method === 'phone' ? '13800000001' : 'register@example.invalid';
        f.enter(method, registrationValue);
        await f.settle();
        expect(f.page[method]).toBe(registrationValue);
        expect(field().value).toBe(registrationValue);
        toggle();
        await f.settle();
        expect(f.page[method]).toBe(original);
        expect(field().value).toBe(original);
        expect(box(f.element).checked).toBe(false);
        expect(localStorage.getItem(prefix + method)).toBeNull();
        f.http.expectNone(() => true);
      });
    }

    it.each([false, true])('preserves forgotten email provenance through unbuffered IME before WeChat binding (committed edit: %s)', async committed => {
      TestBed.configureTestingModule({ providers: [{ provide: COMPOSITION_BUFFER_MODE, useValue: false }] });
      const key = 'blinker.login.v1:' + API.BASE_URL + ':Global:email';
      const original = 'prefill@example.invalid', edited = 'edited@example.invalid';
      localStorage.setItem(key, original);
      const { f } = await prepareBinding('bindEmail', false, async login => {
        const email = login.element.querySelector<HTMLInputElement>('input[name=email]')!;
        expect(box(login.element).checked).toBe(true);
        box(login.element).click();
        await login.settle();
        expect(email.value).toBe(original);
        email.focus();
        email.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
        email.value = edited;
        email.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: true }));
        await login.settle();
        expect(login.page.email).toBe(edited);
        if (!committed) {
          email.value = original;
          email.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: true }));
        }
        email.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: committed ? edited : '' }));
        email.blur();
        await login.settle();
        expect(login.page.email).toBe(committed ? edited : original);
        expect(localStorage.getItem(key)).toBeNull();
      });
      expect(f.element.querySelector<HTMLInputElement>('input[name=email]')!.value).toBe(committed ? edited : '');
      f.page.cancelBinding();
      await f.settle();
      expect(f.page.email).toBe(committed ? edited : original);
      expect(box(f.element).checked).toBe(false);
      expect(localStorage.getItem(key)).toBeNull();
      f.http.expectNone(() => true);
    });

    it('does not prefill or remember the WeChat binding draft', async () => {
      const remembered = 'remembered-only@example.invalid';
      localStorage.setItem('blinker.login.v1:' + API.BASE_URL + ':Global:email', remembered);
      // No simulated login input here: only the persisted preference supplies the address.
      const { f } = await prepareBinding('bindEmail', false);
      expect(box(f.element)).toBeNull();
      expect(f.page.email).toBe('');
      expect(f.element.querySelector<HTMLInputElement>('input[name=email]')!.value).toBe('');
      f.enter('email', 'binding@example.invalid');
      f.page.chooseEmailBinding(false);
      f.page.cancelBinding();
      await f.settle();
      expect(stored()).toEqual([remembered]);
      expect(f.page.email).toBe(remembered);
      expect(box(f.element).checked).toBe(true);
    });

    it.each(['untouched', 'registration round trip', 'cached restore', 'retyped'])(
      'distinguishes a forgotten prefill from manual input before WeChat binding (%s)', async scenario => {
        const address = 'remembered-only@example.invalid';
        const key = 'blinker.login.v1:' + API.BASE_URL + ':Global:email';
        if (scenario !== 'cached restore') localStorage.setItem(key, address);
        const { f } = await prepareBinding('bindEmail', false, async login => {
          if (scenario === 'cached restore') {
            login.page.ionViewWillLeave();
            localStorage.setItem(key, address);
            TestBed.inject(DataService).auth = null;
            login.page.ionViewWillEnter();
            await login.settle();
          } else if (scenario === 'registration round trip') {
            login.page.setRegistration(true);
            login.enter('email', 'register@example.invalid');
            login.page.setRegistration(false);
            await login.settle();
          }
          expect(box(login.element).checked).toBe(true);
          box(login.element).click();
          await login.settle();
          expect(localStorage.getItem(key)).toBeNull();
          expect(login.page.email).toBe(address);
          if (scenario === 'retyped') {
            login.enter('email', '');
            login.enter('email', address);
            await login.settle();
          }
        });
        const expected = scenario === 'retyped' ? address : '';
        expect(f.page.email).toBe(expected);
        expect(f.element.querySelector<HTMLInputElement>('input[name=email]')!.value).toBe(expected);
        f.page.cancelBinding();
        await f.settle();
        expect(f.page.email).toBe(address);
        expect(box(f.element).checked).toBe(false);
        expect(localStorage.getItem(key)).toBeNull();
        f.http.expectNone(() => true);
      },
    );

    it('restores only opted-in fields after logout and separates service regions on a cached page', async () => {
      const f = await render('China');
      f.enter('phone', '13800000000');
      box(f.element).click();
      f.enter('code', '012345');
      f.page.ionViewWillLeave();
      TestBed.inject(DataService).auth = null;
      f.page.ionViewWillEnter();
      await f.settle();
      expect(f.page.phone).toBe('13800000000');
      expect(f.page.code).toBe('');
      f.page.ionViewWillLeave();
      setServiceRegion('Global');
      f.page.ionViewWillEnter();
      await f.settle();
      expect(f.page.method).toBe('email');
      expect(f.page.phone).toBe('');
      expect(box(f.element).checked).toBe(false);
      f.enter('email', 'elsewhere@example.invalid');
      f.page.ionViewWillLeave();
      setServiceRegion('China');
      f.page.ionViewWillEnter();
      await f.settle();
      expect(f.page.email).toBe('');
      expect(f.page.phone).toBe('13800000000');
      expect(box(f.element).checked).toBe(true);
      f.http.expectNone(() => true);
    });
  });

  it('shows a local, actionable message when the real email login rejects, then accepts a fresh retry', async () => {
    const f = await render();
    f.page.code = '123456';
    const send = async () => {
      const pending = f.page.login();
      await f.settle();
      const request = f.http.expectOne(API.AUTH.EMAIL_LOGIN);
      expect(request.request.method).toBe('POST');
      request.flush({ errorCode: 'AUTH_VERIFICATION_FAILED', message: 'private detail' },
        { status: 401, statusText: 'Unauthorized' });
      await pending;
      await f.settle();
    };
    await send();
    const msg = f.element.querySelector('.login-status[role="status"]');
    expect(msg?.textContent).toContain('ACCOUNT.EMAIL_LOGIN_FAILED');
    expect(msg?.textContent).not.toMatch(/private|123456|AUTH_VERIFICATION|offline@/);
    expect(f.page.socialPending).toBe(false);
    await send();
    expect(f.notice.hideLoading).toHaveBeenCalledTimes(2);
    f.http.expectNone(API.AUTH.EMAIL_CODE);
  });

  it.each(['false', 'exception'])('translates the visible WeChat failure on a language change (%s)', async result => {
    const f = await render(), tr = TestBed.inject(TranslateService);
    const zh = '微信登录未完成，请重试或使用邮箱验证码。';
    const en = 'WeChat sign-in failed. Try again or use an email code.';
    tr.setTranslation('zh_cn', { ACCOUNT: { NOTICE: { wechatLoginFailed: zh } } });
    tr.setTranslation('en', { ACCOUNT: { NOTICE: { wechatLoginFailed: en } } });
    tr.use('zh_cn'); await f.settle();
    vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(true);
    vi.spyOn(Capacitor, 'getPlatform').mockReturnValue('android');
    vi.spyOn(Capacitor, 'isPluginAvailable').mockReturnValue(true);
    const authorize = vi.spyOn(TestBed.inject(AuthService), 'loginWithWechat');
    if (result === 'exception') authorize.mockRejectedValue(new Error('fixture failure'));
    else authorize.mockResolvedValue(false);
    const login = vi.spyOn(f.page, 'loginWithWechat');
    f.element.querySelector<HTMLButtonElement>('.wechat-btn')!.click();
    await login.mock.results[0].value;
    await f.settle();
    const status = () => f.element.querySelector('.social-login [role="status"]')?.textContent?.trim();
    expect(status()).toBe(zh);
    tr.use('en'); await f.settle();
    expect(status()).toBe(en);
    expect(authorize).toHaveBeenCalledOnce();
  });

  async function prepareBinding(
    step: 'bindWechat' | 'skipEmail' | 'bindEmail', seedEmail = true,
    beforeWechat?: (login: Awaited<ReturnType<typeof render>>) => Promise<void>,
  ) {
    TestBed.configureTestingModule({ providers: [
      { provide: HTTP_INTERCEPTORS, useClass: ServerInterceptor, multi: true },
    ] });
    const f = await render('Global', seedEmail), auth = TestBed.inject(AuthService);
    vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(true);
    vi.spyOn(Capacitor, 'getPlatform').mockReturnValue('android');
    const authorize = async (loginId = 'fixture-login') => {
      await f.settle();
      f.http.expectOne(API.AUTH.WECHAT_MOBILE_START).flush({ status: 200, data: {
        login_id: loginId, app_id: 'fixture-app', state: 'fixture-state',
        scope: 'snsapi_userinfo', expires_in: 300,
      } });
      await f.settle();
    };
    if (step === 'bindWechat') {
      const login = auth.loginWithEmailCode('offline@example.invalid', '123456');
      f.http.expectOne(API.AUTH.EMAIL_LOGIN).flush({ status: 200, data: {
        status: 'needs_wechat_bind', pending_ticket: 'fixture-ticket', expires_in: 300,
      } });
      await login;
      await f.settle();
      expect(f.element.querySelector('.wechat-binding')).toBeTruthy();
    } else {
      // The login page marks the view for checking after the native callback.
      // Calling AuthService directly skips that part of the user interaction.
      vi.spyOn(Capacitor, 'isPluginAvailable').mockReturnValue(true);
      if (beforeWechat) await beforeWechat(f);
      const login = vi.spyOn(f.page, 'loginWithWechat');
      f.element.querySelector<HTMLButtonElement>('.wechat-btn')!.click();
      await authorize();
      f.http.expectOne(API.AUTH.WECHAT_MOBILE_LOGIN).flush({ errorCode: 'AUTH_WECHAT_NOT_BOUND' },
        { status: 409, statusText: 'Conflict' });
      expect(login).toHaveBeenCalledOnce();
      await login.mock.results[0].value;
      await f.settle();
      expect(f.element.querySelector('.email-choice')).toBeTruthy();
      expect(f.element.querySelector('.welcome-title')?.textContent).toContain('ACCOUNT.BIND_EMAIL');
      if (step === 'bindEmail') {
        f.element.querySelector<HTMLButtonElement>('.email-choice .login-btn')!.click();
        await f.settle();
        expect(f.element.querySelector('input[name="email"]')).toBeTruthy();
      }
    }
    return { f, auth, authorize };
  }

  it('keeps the draft on the same WeChat choice but not after cancellation and a new authorization', async () => {
    const { f, auth, authorize } = await prepareBinding('bindEmail');
    const email = () => f.element.querySelector<HTMLInputElement>('input[name=email]')!.value;
    const click = async (selector: string) => {
      f.element.querySelector<HTMLButtonElement>(selector)!.click();
      await f.settle();
    };
    const draft = 'first-binding@example.invalid';
    f.enter('email', draft);
    await f.settle();
    f.element.querySelector<HTMLButtonElement>('.send-code-btn')!.click();
    (await f.issuedEmailRequest(draft)).flush({ status: 200, data: { expires_in: 300 } });
    await f.settle();
    f.enter('code', '012345');
    await click('form .back-to-email-btn');
    expect(auth.wechatNeedsBinding).toBe(true);
    await click('.email-choice .login-btn');
    expect(email()).toBe(draft);
    expect(f.page.code).toBe('');
    expect(f.page.codeHint).toBe('ACCOUNT.VERIFY_CODE');
    expect(f.page.countdown).toBeGreaterThan(0);
    await click('form .back-to-email-btn');
    await click('.email-choice .back-to-email-btn');
    expect(auth.wechatNeedsBinding).toBe(false);
    expect(email()).toBe('offline@example.invalid');

    const login = f.page.loginWithWechat();
    await authorize('fixture-login-b');
    f.http.expectOne(API.AUTH.WECHAT_MOBILE_LOGIN).flush({ errorCode: 'AUTH_WECHAT_NOT_BOUND' },
      { status: 409, statusText: 'Conflict' });
    await login;
    await f.settle();
    await click('.email-choice .login-btn');
    expect(email()).toBe('offline@example.invalid');
    expect(f.page.code).toBe('');
    expect(f.page.countdown).toBeGreaterThan(0);
    f.http.verify();
  });

  it.each(['click', 'challenge', 'solve'])(
    'stops a WeChat binding code before delivery if authorization expires at %s', async phase => {
      const { f, auth } = await prepareBinding('bindEmail');
      const { solveChallenge } = await import('altcha-lib/v1');
      const expire = () => vi.setSystemTime(Date.now() + 300_000);
      f.enter('email', 'binding-only@example.invalid');
      f.enter('code', '012345');
      await f.settle();
      const send = vi.spyOn(f.page, 'sendCode');
      if (phase === 'click') expire();
      f.element.querySelector<HTMLButtonElement>('.send-code-btn')!.click();
      await f.settle();
      expect(send).toHaveBeenCalledOnce();
      if (phase === 'click') {
        f.http.expectNone(API.AUTH.ALTCHA_CHALLENGE);
      } else {
        const challenge = f.http.expectOne(API.AUTH.ALTCHA_CHALLENGE);
        let finish!: (result: { number: number; took: number }) => void;
        if (phase === 'challenge') expire();
        else vi.mocked(solveChallenge).mockReturnValueOnce({
          controller: new AbortController(), promise: new Promise(resolve => { finish = resolve; }),
        });
        challenge.flush({ algorithm: 'SHA-256', challenge: 'challenge', maxnumber: 100,
          salt: 'salt', signature: 'signature' });
        await f.settle();
        if (phase === 'solve') {
          expect(f.page.preparingCode).toBe(true);
          expire();
          finish({ number: 7, took: 1 });
          await f.settle();
        }
      }
      f.http.expectNone(API.AUTH.EMAIL_CODE);
      await send.mock.results[0].value;
      await f.settle();
      expect(f.notice.showToast).toHaveBeenCalledOnce();
      expect(f.notice.showToast).toHaveBeenCalledWith('wechatAuthorizationExpired');
      expect(auth.wechatNeedsBinding).toBe(false);
      expect(f.page.choosingEmail).toBe(false);
      expect(f.page.email).toBe('offline@example.invalid');
      expect(f.page.code).toBe('');
      expect(f.page.preparingCode).toBe(false);
      expect(f.page.codeBusy).toBe(false);
      expect(f.page.countdown).toBe(0);
    },
  );

  it('keeps the cooldown when WeChat authorization expires after the delivery POST', async () => {
    const { f } = await prepareBinding('bindEmail');
    f.enter('email', 'binding-only@example.invalid');
    await f.settle();
    f.element.querySelector<HTMLButtonElement>('.send-code-btn')!.click();
    const request = await f.issuedEmailRequest('binding-only@example.invalid');
    vi.setSystemTime(Date.now() + 300_000);
    request.flush({ status: 200, data: { expires_in: 180 } });
    await f.settle();
    expect(f.notice.showToast).toHaveBeenCalledOnce();
    expect(f.notice.showToast).toHaveBeenCalledWith('codeSent');
    expect(f.page.countdown).toBe(60);
    f.page.cancelBinding();
    expect(f.page.email).toBe('offline@example.invalid');
    expect(f.page.countdown).toBe(60);
  });

  it.each(['expired', 'conflict', 'bound', 'skipped'])(
    'keeps the edited binding address only for a retryable WeChat result (%s)', async outcome => {
      const { f, auth } = await prepareBinding('bindEmail');
      const draft = 'binding-only@example.invalid';
      f.enter('email', draft);
      await f.settle();
      f.element.querySelector<HTMLButtonElement>('.send-code-btn')!.click();
      (await f.issuedEmailRequest(draft)).flush({ status: 200, data: { expires_in: 600 } });
      await f.settle();
      f.enter('code', '012345');
      if (outcome === 'expired') vi.setSystemTime(Date.now() + 301_000);
      if (outcome === 'skipped') f.page.chooseEmailBinding(false);
      const completion = f.page.completeWechatLogin(outcome === 'skipped');
      await f.settle();
      if (outcome === 'expired') {
        f.http.expectNone(API.AUTH.WECHAT_MOBILE_COMPLETE);
      } else {
        const request = f.http.expectOne(API.AUTH.WECHAT_MOBILE_COMPLETE);
        if (outcome === 'skipped') expect(request.request.body.email).toBeUndefined();
        else expect(request.request.body.email).toBe(draft);
        if (outcome === 'conflict') {
          request.flush({ errorCode: 'AUTH_EMAIL_ALREADY_USED' }, { status: 409, statusText: 'Conflict' });
        } else {
          request.flush({ status: 200, data: { access_token: 'fixture-access', refresh_token: 'fixture-refresh' } });
        }
      }
      await completion;
      await f.settle();
      const retry = outcome === 'conflict';
      expect(auth.wechatNeedsBinding).toBe(retry);
      expect(f.page.choosingEmail).toBe(retry);
      expect(f.page.email).toBe(retry ? draft : 'offline@example.invalid');
      if (!retry) {
        expect(f.page.code).toBe('');
        expect(f.page.codeHint).toBe('ACCOUNT.VERIFY_CODE');
      }
      f.http.verify();
    },
  );

  async function startBinding(step: 'bindWechat' | 'skipEmail' | 'bindEmail') {
    const { f, auth, authorize } = await prepareBinding(step);
    f.page.code = '123456';
    const binding = vi.spyOn(auth, 'bindWechatForLogin');
    const submitted = step === 'bindWechat' ? f.page.bindWechatForLogin()
      : f.page.completeWechatLogin(step === 'skipEmail');
    if (step === 'bindWechat') await authorize();
    else await f.settle();
    const request = f.http.expectOne(step === 'bindWechat' ? API.AUTH.WECHAT_MOBILE_BIND : API.AUTH.WECHAT_MOBILE_COMPLETE);
    return { ...f, auth, binding, submitted, request };
  }

  it.each(['bindWechat', 'skipEmail', 'bindEmail'] as const)(
    'returns to a usable form with a visible save error after %s', async step => {
      const f = await startBinding(step);
      vi.mocked(SecureStorage.set).mockRejectedValueOnce(Error('storage full'));
      f.request.flush({ status: 200, data: { access_token: 'fixture-access', refresh_token: 'fixture-refresh' } });
      await f.submitted;
      await f.settle();
      expect(f.auth.isLogin()).toBe(false);
      expect(f.element.querySelector('.wechat-binding, .email-choice')).toBeNull();
      expect(f.element.querySelector('form .login-status[role="status"]')?.textContent).toContain('ACCOUNT.SESSION_SAVE_FAILED');
      expect(f.element.querySelector<HTMLButtonElement>('form .login-btn')?.disabled).toBe(false);
      expect(f.page.code).toBe('');
      expect(f.page.choosingEmail).toBe(false);
      expect(f.page.wechatNeedsBinding || f.page.emailNeedsWechatBinding).toBe(false);
      expect(TestBed.inject(NavController).navigateRoot).not.toHaveBeenCalled();
      f.http.expectNone(() => true);
    },
  );

  it('does not clear a newer identity when an old binding save fails in the background', async () => {
    const f = await startBinding('bindWechat'), data = TestBed.inject(DataService);
    const cancel = vi.spyOn(f.auth, 'cancelEmailWechatBinding');
    vi.mocked(SecureStorage.set).mockRejectedValueOnce(Error('storage full'));
    f.active.next(false);
    f.request.flush({ status: 200, data: { access_token: 'old', refresh_token: 'old-refresh' } });
    expect(await f.binding.mock.results[0].value).toBe('failed');
    expect(data.auth).toBeNull();
    await data.setAuthData({ accessToken: 'new', refreshToken: 'new-refresh', tokenType: 'bearer' });
    f.active.next(true);
    await f.submitted;
    await f.settle();
    expect(data.auth?.accessToken).toBe('new');
    expect(cancel).not.toHaveBeenCalled();
    expect(f.element.querySelector('.login-status')).toBeNull();
    expect(TestBed.inject(NavController).navigateRoot).not.toHaveBeenCalled();
  });

  it('announces a forced sign-out once on entry without retaining old form details', async () => {
    const f = await render(), data = TestBed.inject(DataService);
    f.page.ionViewWillLeave();
    f.page.code = '123456';
    vi.spyOn(data, 'takeSessionExpiryNotice').mockReturnValueOnce(true);
    f.page.ionViewWillEnter();
    f.page.ionViewWillEnter();
    await f.settle();
    expect(f.element.querySelector('.login-status')?.textContent).toContain('ACCOUNT.SESSION_ENDED');
    expect(f.page.code).toBe('');
    expect(f.page.email).toBe('');
    f.page.ionViewWillLeave();
    f.page.ionViewWillEnter();
    await f.settle();
    expect(f.element.querySelector('.login-status')).toBeNull();
    f.http.expectNone(API.AUTH.EMAIL_LOGIN);
  });

  it.each([false, true])('announces a rejected callback session on this same login route (paused: %s)', async paused => {
    const f = await render(), data = TestBed.inject(DataService);
    f.page.setRegistration(true);
    f.page.registrationAgreed = true;
    await f.settle();
    f.enter('email', 'stale@si'); await f.settle();
    const email = f.element.querySelector<HTMLInputElement>('input[name=email]')!;
    email.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    await f.settle();
    expect(email.getAttribute('aria-activedescendant')).toBe('email-option-0');
    f.page.startCountdown();
    f.enter('code', '123456'); await f.settle();
    if (paused) f.active.next(false);
    // Browser login completes outside LoginPage.submitLogin; there is no new route entry.
    await data.setAuthData({ accessToken: 'test', refreshToken: 'test-refresh', tokenType: 'bearer' });
    await data.removeAuthData('expired');
    if (paused) {
      expect(f.page.loginStatus).toBe('');
      expect(f.page.code).toBe('123456');
      vi.setSystemTime(Date.now() + 3_600_000);
      f.active.next(true);
    }
    await f.settle();
    expect(f.element.querySelector('.login-status')?.textContent).toContain('ACCOUNT.SESSION_ENDED');
    expect(f.page.title).toBe('ACCOUNT.LOGIN');
    expect(f.page.registrationAgreed).toBe(false);
    expect(f.page.email).toBe('');
    expect(f.page.code).toBe('');
    expect(f.page.countdown).toBe(0);
    expect(data.takeSessionExpiryNotice()).toBe(false);
    expect(f.element.querySelector('#email-suggestions')).toBeNull();
    expect(f.element.querySelector('input[name=email]')!.hasAttribute('aria-activedescendant')).toBe(false);
    f.enter('email', 'next@example.invalid');
    f.active.next(false); f.active.next(true); await f.settle();
    expect(f.page.email).toBe('next@example.invalid');
    expect(TestBed.inject(NavController).navigateRoot).not.toHaveBeenCalled();
  });

  it.each(['logout', 'offline', 'replacement'])('does not infer expiry on resume after %s', async reason => {
    const f = await render(), data = TestBed.inject(DataService);
    f.enter('code', '123456'); await f.settle();
    await data.setAuthData({ accessToken: 'test', refreshToken: 'test-refresh', tokenType: 'bearer' });
    f.active.next(false);
    if (reason === 'logout') await data.removeAuthData();
    else if (reason === 'offline') data.userLoadError.next(new Error('offline'));
    else {
      await data.removeAuthData('expired');
      await data.setAuthData({ accessToken: 'new', refreshToken: 'new-refresh', tokenType: 'bearer' });
    }
    f.active.next(true); await f.settle();
    expect(f.element.querySelector('.login-status')).toBeNull();
    expect(f.page.code).toBe('123456');
    expect(TestBed.inject(AuthService).isLogin()).toBe(reason !== 'logout');
    expect(TestBed.inject(NavController).navigateRoot).not.toHaveBeenCalled();
  });

  it('offers a recovery only after storage failed, and uses it instead of sending another login', async () => {
    const f = await render(), data = TestBed.inject(DataService);
    expect(f.element.querySelector('.retry-session')).toBeNull();
    const available = vi.spyOn(data, 'canRetryAuthRestore', 'get').mockReturnValue(true);
    const recovery = vi.spyOn(data, 'retryAuthRestore').mockImplementation(async current => {
      if (!current()) return false;
      available.mockReturnValue(false);
      return data.setAuthData({ accessToken: 'test', refreshToken: 'test-refresh', tokenType: 'bearer' });
    });
    f.fixture.componentRef.changeDetectorRef.markForCheck();
    await f.settle();
    const retry = f.element.querySelector<HTMLButtonElement>('.retry-session')!;
    expect(retry.type).toBe('button');
    retry.click();
    await f.settle();
    expect(recovery).toHaveBeenCalledOnce();
    expect(TestBed.inject(UserService).getAllInfo).toHaveBeenCalledOnce();
    expect(TestBed.inject(NavController).navigateRoot).toHaveBeenCalledExactlyOnceWith('/');
    expect(f.element.querySelector('.retry-session')).toBeNull();
    f.http.expectNone(() => true);
  });

  it('defaults to SMS in China and signs in with the same installation used to request the code', async () => {
    const f = await render('China');
    expect(f.element.querySelector('input[name="phone"][type="tel"]')).toBeTruthy();
    expect(f.element.textContent).not.toContain('+86');
    f.enter('phone', '13800000000');
    f.button.click(); await f.settle();
    f.http.expectOne(API.AUTH.ALTCHA_CHALLENGE).flush({
      algorithm: 'SHA-256', challenge: 'challenge', maxnumber: 100, salt: 'salt', signature: 'signature',
    });
    await f.settle();
    const sent = f.http.expectOne({ method: 'POST', url: API.BASE_URL + '/api/v1/auth/phone/code' });
    expect(sent.request.body).toEqual({
      phone: '13800000000', altcha: expect.any(String), device_id: expect.any(String),
    });
    sent.flush({ status: 200, data: null }); await f.settle();
    expect(f.notice.showToast).toHaveBeenCalledWith('smsCodeSent');
    expect(f.button.disabled).toBe(true);
    f.enter('code', '012345');
    const login = f.page.login(); await f.settle();
    const request = f.http.expectOne({ method: 'POST', url: API.BASE_URL + '/api/v1/auth/phone/login' });
    expect(request.request.body).toEqual({
      phone: '13800000000', code: '012345', device_id: sent.request.body.device_id,
    });
    request.flush({ status: 200, data: { access_token: 'access', refresh_token: 'refresh', is_new_user: true } });
    await login;
    expect(TestBed.inject(AuthService).isLogin()).toBe(true);
    expect(TestBed.inject(NavController).navigateRoot).toHaveBeenCalledExactlyOnceWith('/');
  });

  it.each(['edit', 'switch', 'leave'])('cancels pending SMS preparation on %s without posting a code', async action => {
    const f = await render('China');
    f.enter('phone', '13800000000');
    f.button.click(); await f.settle();
    const challenge = f.http.expectOne(API.AUTH.ALTCHA_CHALLENGE);
    expect(f.element.querySelector('.input-box .cancel-code-btn')).toBeTruthy();
    if (action === 'edit') f.enter('phone', '13800000001');
    else if (action === 'switch') f.element.querySelector<HTMLButtonElement>('button[value="email"]')!.click();
    else f.page.ionViewWillLeave();
    await f.settle();
    expect(challenge.cancelled).toBe(true);
    expect(f.page.preparingCode).toBe(false);
    expect(f.page.countdown).toBe(0);
    expect(f.notice.showToast).not.toHaveBeenCalled();
    f.http.expectNone(API.AUTH.PHONE_CODE);
    f.http.expectNone(API.AUTH.EMAIL_CODE);
  });

  it('discards a late SMS login after the cached page loses the attempt', async () => {
    const f = await render('China');
    f.enter('phone', '13800000000');
    f.enter('code', '012345');
    const login = f.page.login(); await f.settle();
    const request = f.http.expectOne(API.AUTH.PHONE_LOGIN);
    f.page.ionViewWillLeave();
    f.page.ionViewWillEnter();
    request.flush({ status: 200, data: { access_token: 'access', refresh_token: 'refresh' } });
    await login;
    expect(TestBed.inject(DataService).auth).toBeNull();
    expect(TestBed.inject(UserService).getAllInfo).not.toHaveBeenCalled();
    expect(TestBed.inject(NavController).navigateRoot).not.toHaveBeenCalled();
  });

  it('offers one labelled row per provider without a second overlapping email action', async () => {
    const f = await render('China');
    const methods = f.element.querySelector('.social-buttons')!;
    expect(f.element.querySelector('.account-tip')).toBeNull();
    expect(f.element.querySelectorAll('.email-login-link')).toHaveLength(1);
    expect(methods.children[0].matches('button[value="email"]')).toBe(true);
    expect(methods.children[1].matches('.github-btn')).toBe(true);
    expect(methods.children[2].matches('.wechat-btn')).toBe(true);
    expect(methods.children[1].textContent).toContain('ACCOUNT.GITHUB_OPTIONS');
    expect(methods.children[2].textContent).toContain('ACCOUNT.WECHAT_QUICK');
    expect(f.element.querySelector('.social-login + .console-link-entry')).toBeTruthy();
    const link = methods.querySelector<HTMLButtonElement>('button.email-login-link')!;
    expect(link.textContent).toContain('ACCOUNT.USE_EMAIL_LOGIN');
    expect(link.textContent).toContain('ACCOUNT.EMAIL_BENEFITS');
    expect(link.type).toBe('button');
    link.click(); await f.settle();
    expect(f.element.querySelector('input[name="email"]')).toBeTruthy();
    expect(methods.children[0].matches('button[value="phone"]')).toBe(true);
    expect(f.element.querySelector('.email-login-link')).toBeNull();
    expect(f.notice.showToast).not.toHaveBeenCalled();
  });

  it.each(['China', 'Global'] as const)('keeps the membership hint off the email form in %s', async region => {
    const f = await render(region);
    expect(f.element.querySelector('.welcome-title')).toBeNull();
    expect(f.element.querySelector('.login-btn')?.textContent).toContain('ACCOUNT.LOGIN');
    if (region === 'China') {
      expect(f.element.querySelector('#email-benefits')).toBeTruthy();
      f.element.querySelector<HTMLButtonElement>('.email-login-link')!.click();
      await f.settle();
    }
    const expectEmailForm = () => {
      expect(f.element.querySelector('input[name=email]')?.hasAttribute('aria-describedby')).toBe(false);
      expect(f.element.querySelector('#email-field-benefits')).toBeNull();
      expect(f.element.textContent).not.toContain('ACCOUNT.EMAIL_BENEFITS');
    };
    expectEmailForm();
    f.element.querySelector<HTMLButtonElement>('.registration-switch')!.click();
    await f.settle();
    expect(f.element.querySelector('.welcome-title')?.textContent).toContain('ACCOUNT.REGISTER');
    expectEmailForm();
    if (region === 'China') {
      f.element.querySelector<HTMLButtonElement>('.registration-methods button')!.click();
      await f.settle();
      expect(f.element.querySelector('input[name=phone]')).toBeTruthy();
      expect(f.element.textContent).not.toContain('ACCOUNT.EMAIL_BENEFITS');
    }
  });

  it('filters suffixes and fills only a selected address without submitting or retaining a stale code', async () => {
    const f = await render('China');
    const options = () => Array.from(f.element.querySelectorAll<HTMLButtonElement>('#email-suggestions [role=option]'));
    f.enter('phone', '13800000000');
    await f.settle();
    expect(options()).toHaveLength(0);
    f.element.querySelector<HTMLButtonElement>('button.email-login-link')!.click();
    await f.settle();
    f.enter('email', 'qqa');
    await f.settle();
    expect(options().slice(0, 3).map(b => b.textContent?.trim())).toEqual(['qqa@qq.com', 'qqa@163.com', 'qqa@sina.com']);
    f.enter('email', 'qqa@si');
    await f.settle();
    expect(options().map(b => b.textContent?.trim())).toEqual(['qqa@sina.com', 'qqa@sina.cn']);
    f.enter('code', '123456');
    options()[1].click();
    await f.settle();
    expect(f.page.email).toBe('qqa@sina.cn');
    expect(f.page.code).toBe('');
    expect(f.element.querySelector<HTMLInputElement>('input[name=email]')!.value).toBe('qqa@sina.cn');
    expect(options()).toHaveLength(0);
    f.enter('email', 'qa@private.example');
    await f.settle();
    expect(options()).toHaveLength(0);
    expect(f.page.email).toBe('qa@private.example');
    expect(f.notice.showToast).not.toHaveBeenCalled();
    f.http.verify();
  });

  it.each([false, true])('waits for a committed email before sending or submitting (composition buffering: %s)', async buffered => {
    TestBed.configureTestingModule({ providers: [{ provide: COMPOSITION_BUFFER_MODE, useValue: buffered }] });
    const f = await render();
    const email = f.element.querySelector<HTMLInputElement>('input[name=email]')!;
    const submit = f.element.querySelector<HTMLButtonElement>('button[type=submit]')!;
    const address = 'changed@example.invalid';
    email.focus();
    email.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    email.value = address;
    email.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: true }));
    // Autofill may provide a complete code while the editor still owns the address.
    f.enter('code', '123456');
    await f.settle();
    expect(f.page.email).toBe(buffered ? 'offline@example.invalid' : address);
    f.button.click();
    submit.click();
    await f.settle();
    f.http.verify();
    expect(f.notice.showLoading).not.toHaveBeenCalled();
    if (buffered) {
      email.blur(); // Some WebViews blur before compositionend on a button tap.
      f.button.click();
      submit.click();
      await f.settle();
      f.http.verify();
    }
    email.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: address }));
    await f.settle();
    expect(f.page.email).toBe(address);
    f.http.verify();
    f.enter('code', '654321');
    await f.settle();
    submit.click();
    await f.settle();
    const request = f.http.expectOne(API.AUTH.EMAIL_LOGIN);
    expect(request.request.body).toMatchObject({ email: address, code: '654321' });
    request.flush({ status: 401 }, { status: 401, statusText: 'Unauthorized' });
    await f.settle();
  });

  it.each([false, true])('retires the original challenge on IME start and requires a manual resend (buffered: %s)', async buffered => {
    TestBed.configureTestingModule({ providers: [{ provide: COMPOSITION_BUFFER_MODE, useValue: buffered }] });
    const f = await render();
    const email = f.element.querySelector<HTMLInputElement>('input[name=email]')!;
    f.button.click();
    await f.settle();
    const challenge = f.http.expectOne(API.AUTH.ALTCHA_CHALLENGE);
    email.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    await f.settle();
    expect(challenge.cancelled).toBe(true);
    expect(f.page.preparingCode).toBe(false);
    email.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
    await f.settle();
    f.http.verify();
    expect(f.notice.showToast).not.toHaveBeenCalled();
    f.button.click();
    const issued = await f.issuedEmailRequest();
    issued.flush({ status: 200, data: null });
    await f.settle();
  });

  it('rechecks composition after presenting the login overlay', async () => {
    const f = await render();
    f.enter('code', '123456');
    await f.settle();
    f.element.querySelector<HTMLButtonElement>('button[type=submit]')!.click();
    expect(f.notice.showLoading).toHaveBeenCalledOnce();
    f.element.querySelector('input[name=email]')!.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    await f.settle();
    expect(f.notice.hideLoading).toHaveBeenCalledOnce();
    expect(f.page.codeBusy).toBe(false);
    f.http.verify();
  });

  it.each([false, true])('hides suffixes until the IME commits (composition buffering: %s)', async buffered => {
    TestBed.configureTestingModule({ providers: [{ provide: COMPOSITION_BUFFER_MODE, useValue: buffered }] });
    const f = await render();
    const email = f.element.querySelector<HTMLInputElement>('input[name=email]')!;
    const options = () => f.element.querySelectorAll('#email-suggestions [role=option]');
    const compose = (type: string, data = '') =>
      email.dispatchEvent(new CompositionEvent(type, { bubbles: true, data }));
    email.focus();
    f.enter('email', 'demo'); await f.settle();
    email.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    await f.settle();
    expect(email.getAttribute('aria-activedescendant')).toBe('email-option-0');
    compose('compositionstart');
    email.value = 'demozhong';
    email.dispatchEvent(new InputEvent('input', { bubbles: true, data: 'zhong', isComposing: true }));
    await f.settle();
    expect(options()).toHaveLength(0);
    expect(email.hasAttribute('aria-activedescendant')).toBe(false);
    expect(email.getAttribute('aria-expanded')).toBe('false');
    const enter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, isComposing: true });
    email.dispatchEvent(enter);
    expect(enter.defaultPrevented).toBe(false);
    f.enter('email', 'demo中');
    compose('compositionend', '中'); await f.settle();
    expect(options()[0]?.textContent?.trim()).toBe('demo中@qq.com');
    expect(email.value).toBe('demo中');
    compose('compositionstart'); await f.settle();
    expect(options()).toHaveLength(0);
    email.blur();
    compose('compositionend'); await f.settle();
    expect(options()).toHaveLength(0);
    expect(f.notice.showToast).not.toHaveBeenCalled();
    f.http.verify();
  });

  it('updates the settings and email labels without losing the current suffix selection on language change', async () => {
    const f = await render(), tr = TestBed.inject(TranslateService);
    tr.setTranslation('zh_cn', { SETTINGS: { TITLE: '设置' }, ACCOUNT: { EMAIL: '邮箱' } });
    tr.setTranslation('en', { SETTINGS: { TITLE: 'Settings' }, ACCOUNT: { EMAIL: 'Email' } });
    tr.use('zh_cn'); await f.settle();
    f.enter('email', 'Example@si'); await f.settle();
    const settings = f.element.querySelector('.settings-button')!;
    const email = f.element.querySelector<HTMLInputElement>('input[name=email]')!;
    email.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    await f.settle();
    expect(settings.getAttribute('aria-label')).toBe('设置');
    expect(email.getAttribute('aria-label')).toBe('邮箱');
    tr.use('en'); await f.settle();
    expect(settings.getAttribute('aria-label')).toBe('Settings');
    expect(email.getAttribute('aria-label')).toBe('Email');
    expect(email.value).toBe('Example@si');
    expect(f.element.querySelector('[role=option][aria-selected=true]')?.textContent).toContain('Example@sina.com');
  });

  it('supports keyboard navigation and dismisses stale suggestions on blur, page leave and method change', async () => {
    const f = await render('China');
    f.element.querySelector<HTMLButtonElement>('button.email-login-link')!.click();
    await f.settle();
    const input = f.element.querySelector<HTMLInputElement>('input[name=email]')!;
    const key = async (key: string) => {
      const event = new KeyboardEvent('keydown', { key, cancelable: true, bubbles: true });
      input.dispatchEvent(event);
      await f.settle();
      expect(event.defaultPrevented).toBe(true);
    };
    f.enter('email', 'Demo');
    await f.settle();
    expect(input.getAttribute('aria-expanded')).toBe('true');
    await key('ArrowUp');
    expect(f.element.querySelector('[role=option][aria-selected=true]')?.textContent).toContain('Demo@aily.pro');
    await key('ArrowDown');
    await key('Enter');
    expect(f.page.email).toBe('Demo@qq.com');
    expect(input.getAttribute('aria-expanded')).toBe('false');
    f.enter('email', 'Demo@si');
    await f.settle();
    await key('Enter');
    expect(input.value).toBe('Demo@si');
    expect(input.getAttribute('aria-expanded')).toBe('false');
    expect(f.notice.showToast).not.toHaveBeenCalled();
    f.enter('email', 'Demo@');
    await f.settle();
    await key('Escape');
    expect(f.page.email).toBe('Demo@');
    expect(input.hasAttribute('aria-activedescendant')).toBe(false);
    f.enter('email', 'Demo@1');
    await f.settle();
    input.dispatchEvent(new Event('blur'));
    await f.settle();
    expect(f.element.querySelector('#email-suggestions')).toBeNull();
    f.enter('email', 'Demo@12');
    await f.settle();
    f.element.querySelector<HTMLButtonElement>('.social-buttons button[value=phone]')!.click();
    await f.settle();
    expect(f.element.querySelector('#email-suggestions')).toBeNull();
    f.element.querySelector<HTMLButtonElement>('button.email-login-link')!.click();
    await f.settle();
    f.enter('email', 'Demo@126');
    await f.settle();
    f.page.ionViewWillLeave();
    await f.settle();
    expect(f.element.querySelector('#email-suggestions')).toBeNull();
    f.http.verify();
  });

  it.each(['China', 'Global'] as const)('registers via the existing code flow with explicit consent in %s', async region => {
    const f = await render(region);
    const phone = region === 'China';
    const endpoint = phone ? API.AUTH.PHONE_LOGIN : API.AUTH.EMAIL_LOGIN;
    f.element.querySelector<HTMLButtonElement>('.registration-switch')!.click(); await f.settle();
    expect(f.page.title).toBe('ACCOUNT.REGISTER');
    expect(f.element.querySelector('.social-buttons')).toBeNull();
    expect(f.element.querySelectorAll('.registration-methods button')).toHaveLength(phone ? 2 : 0);
    expect(f.element.querySelector('input[type=password]')).toBeNull();
    if (phone) f.enter('phone', '13800000000');
    f.enter('code', '012345');
    const submit = f.element.querySelector<HTMLButtonElement>('button[type=submit]')!;
    expect(submit.disabled).toBe(true);
    await f.page.login();
    f.http.expectNone(endpoint);
    f.element.querySelector<HTMLInputElement>('input[type=checkbox]')!.click(); await f.settle();
    expect(submit.disabled).toBe(false);
    const login = f.page.login(); await f.settle();
    const request = f.http.expectOne(endpoint);
    expect(request.request.method).toBe('POST');
    expect(request.request.body.code).toBe('012345');
    expect(request.request.body.password).toBeUndefined();
    request.flush({ status: 200, data: { access_token: 'access', refresh_token: 'refresh', is_new_user: true } });
    await login;
    expect(TestBed.inject(NavController).navigateRoot).toHaveBeenCalledExactlyOnceWith('/');
  });

  it('retires an unsent registration challenge on return without carrying consent or a code', async () => {
    const f = await render('China');
    f.page.setRegistration(true); await f.settle();
    f.enter('phone', '13800000000');
    f.enter('code', '012345');
    f.page.registrationAgreed = true;
    f.button.click(); await f.settle();
    const challenge = f.http.expectOne(API.AUTH.ALTCHA_CHALLENGE);
    f.element.querySelector<HTMLButtonElement>('.registration-switch')!.click(); await f.settle();
    expect(challenge.cancelled).toBe(true);
    expect(f.page.code).toBe('');
    expect(f.page.registrationAgreed).toBe(false);
    expect(f.page.title).toBe('ACCOUNT.LOGIN');
    f.http.expectNone(API.AUTH.PHONE_CODE);
  });

  it.each(['close', 'manual', 'manual then switch', 'wheel then switch', 'rotate', 'leave', 'change method', 'inline switches'])(
    'restores only keyboard-driven scrolling on a short OPPO login page (%s)', async action => {
      const f = await render('China');
      f.page.selectMethod('email'); await f.settle();
      const field = f.element.querySelector<HTMLInputElement>('input[type=email]')!;
      const scroll = document.createElement('div');
      scroll.scrollTop = 7;
      const content = f.element.querySelector('ion-content')!;
      Object.defineProperty(content, 'getScrollElement', { configurable: true, value: async () => scroll });
      const oldHeight = window.innerHeight, oldWidth = window.innerWidth;
      const resize = (height: number, width = 320) => {
        Object.defineProperty(window, 'innerWidth', { configurable: true, value: width, writable: true });
        Object.defineProperty(window, 'innerHeight', { configurable: true, value: height, writable: true });
        window.dispatchEvent(new Event('resize'));
      };
      try {
        resize(704);
        field.focus();
        await f.settle();
        resize(430);
        TestBed.inject(Platform).keyboardDidShow.next({ keyboardHeight: 274 });
        scroll.scrollTop = 92;
        if (action === 'manual') field.dispatchEvent(new Event('touchmove', { bubbles: true }));
        if (action === 'manual then switch' || action === 'wheel then switch') {
          scroll.scrollTop = 47;
          field.dispatchEvent(new Event(action.startsWith('wheel') ? 'wheel' : 'touchmove', { bubbles: true }));
          const code = f.element.querySelector<HTMLInputElement>('input[name=code]')!;
          code.focus();
          await f.settle();
          resize(300); // A taller keyboard while the first session is still open.
          scroll.scrollTop = 92;
        }
        if (action === 'leave') f.page.ionViewWillLeave();
        if (action === 'change method') f.page.selectMethod('phone');
        if (action === 'inline switches') {
          field.blur();
          f.page.setRegistration(true);
          f.page.selectMethod('phone');
          await f.settle();
          const code = f.element.querySelector<HTMLInputElement>('input[name=code]')!;
          code.focus();
          registrationBackHandlers()[0](vi.fn());
          expect(document.activeElement).not.toBe(code);
          expect(f.page.registering).toBe(true);
        }
        TestBed.inject(Platform).keyboardDidHide.next();
        expect(scroll.scrollTop).toBe(92); // The viewport has not yet recovered.
        resize(704, action === 'rotate' ? 704 : 320);
        await vi.advanceTimersByTimeAsync(100);
        expect(scroll.scrollTop).toBe(action === 'close' ? 7 : 92);
        expect(f.page.email).toBe('');
      } finally {
        resize(oldHeight, oldWidth);
      }
    },
  );

  function registrationBackHandlers() {
    const register = vi.fn();
    TestBed.inject(Platform).backButton.next({ register });
    // Ionic overlays (100) and menus (99) keep priority over the inline
    // registration screen, which must run before the app's route pop (1).
    return register.mock.calls.filter(([priority]) => priority === 2).map(([, handler]) => handler);
  }

  it('handles the keyboard before inline registration and releases Back while cached', async () => {
    const f = await render('China');
    const platform = TestBed.inject(Platform);
    const next = vi.fn();
    f.page.ionViewWillEnter();
    expect(registrationBackHandlers()).toHaveLength(1);
    const [back] = registrationBackHandlers();
    back(next);
    expect(next).toHaveBeenCalledOnce();
    next.mockClear();
    f.page.setRegistration(true); await f.settle();
    f.enter('phone', '13800000000');
    f.enter('code', '012345');
    f.page.registrationAgreed = true;
    const field = f.element.querySelector<HTMLInputElement>('input[name=code]')!;
    field.focus();
    platform.keyboardDidShow.next({ keyboardHeight: 240 });
    back(next);
    expect(document.activeElement).not.toBe(field);
    expect(f.page.registering).toBe(true);
    expect(f.page.code).toBe('012345');
    platform.keyboardDidHide.next();
    f.page.ionViewWillLeave();
    expect(registrationBackHandlers()).toHaveLength(0);
    f.page.ionViewWillEnter();
    expect(registrationBackHandlers()).toHaveLength(1);
    back(next); // A callback queued before leaving cannot close the new visit.
    expect(next).toHaveBeenCalledOnce();
    expect(f.page.registering).toBe(true);
    next.mockClear();
    registrationBackHandlers()[0](next);
    expect(next).not.toHaveBeenCalled();
    expect(f.page.registering).toBe(false);
    expect(f.page.registrationAgreed).toBe(false);
    expect(f.page.code).toBe('');
    f.fixture.destroy();
    expect(registrationBackHandlers()).toHaveLength(0);
  });

  it.each(['agreement', 'reopen', 'change method', 'held editor', 'new keyboard'])(
    'handles registration Back when keyboardDidHide was missed (%s)', async scenario => {
      const f = await render('China');
      const platform = TestBed.inject(Platform);
      const next = vi.fn();
      const toggle = async () => {
        f.element.querySelector<HTMLButtonElement>('.registration-switch')!.click();
        await f.settle();
      };
      await toggle();
      const code = f.element.querySelector<HTMLInputElement>('input[name=code]')!;
      code.focus();
      platform.keyboardDidShow.next({ keyboardHeight: 240 });
      if (scenario === 'agreement') {
        const agreement = f.element.querySelector<HTMLInputElement>('input[name=agreement]')!;
        agreement.focus();
        expect(document.activeElement).toBe(agreement);
      } else {
        if (scenario !== 'held editor') code.blur();
        if (scenario === 'change method') {
          f.element.querySelector<HTMLButtonElement>('.registration-methods button[aria-pressed=false]')!.click();
          await f.settle();
        } else {
          await toggle();
          await toggle();
        }
        if (scenario !== 'held editor') code.focus();
        expect(document.activeElement).toBe(code);
        if (scenario === 'new keyboard') platform.keyboardDidShow.next({ keyboardHeight: 240 });
      }
      expect(f.page.registering).toBe(true);
      const [back] = registrationBackHandlers();
      back(next);
      await f.settle();
      if (scenario === 'held editor' || scenario === 'new keyboard') {
        expect(document.activeElement).not.toBe(code);
        expect(f.page.registering).toBe(true);
        back(next);
        await f.settle();
      }
      expect(f.page.registering).toBe(false);
      expect(next).not.toHaveBeenCalled();
      f.http.verify();
    },
  );

  it('does not pop the page or cancel a submitted registration on Android Back', async () => {
    const f = await render();
    f.page.setRegistration(true);
    f.page.registrationAgreed = true;
    f.enter('code', '012345');
    const login = f.page.login(); await f.settle();
    const request = f.http.expectOne(API.AUTH.EMAIL_LOGIN);
    const next = vi.fn();
    registrationBackHandlers()[0](next);
    expect(next).not.toHaveBeenCalled();
    expect(f.page.registering).toBe(true);
    expect(request.cancelled).toBe(false);
    request.flush({ status: 401 }, { status: 401, statusText: 'Unauthorized' });
    await login; await f.settle();
    registrationBackHandlers()[0](next);
    expect(f.page.registering).toBe(false);
    expect(next).not.toHaveBeenCalled();
  });

  it('uses the SMS validity after acceptance, independent of cooldown and only for this recipient', async () => {
    const f = await render('China');
    const code = f.element.querySelector<HTMLInputElement>('input[name=code]')!;
    const tr = TestBed.inject(TranslateService);
    tr.setTranslation('zh_cn', { ACCOUNT: { CODE_MINUTES: '验证码{{duration}}分钟有效', VERIFY_CODE: '验证码' } });
    tr.use('zh_cn'); await f.settle();
    f.enter('phone', '13800000000');
    f.button.click(); await f.settle();
    expect(code.placeholder).toBe('验证码');
    expect(code.hasAttribute('aria-describedby')).toBe(false);
    f.http.expectOne(API.AUTH.ALTCHA_CHALLENGE).flush({
      algorithm: 'SHA-256', challenge: 'challenge', maxnumber: 100, salt: 'salt', signature: 'signature',
    });
    await f.settle();
    f.http.expectOne(API.AUTH.PHONE_CODE).flush({ status: 200, data: null }); await f.settle();
    expect(code.placeholder).toBe('验证码5分钟有效');
    expect(code.getAttribute('aria-label')).toBe('验证码');
    expect(code.getAttribute('aria-describedby')).toBe('code-validity');
    expect(f.element.querySelector('#code-validity')?.textContent).toBe(code.placeholder);
    f.active.next(false);
    vi.setSystemTime(Date.now() + 61_000);
    f.active.next(true); await f.settle();
    expect(f.button.disabled).toBe(false);
    expect(code.placeholder).toBe('验证码5分钟有效');
    f.enter('phone', '13800000001'); await f.settle();
    expect(code.placeholder).toBe('验证码');
    expect(code.hasAttribute('aria-describedby')).toBe(false);
    expect(f.element.querySelector('#code-validity')).toBeNull();
  });

  it('keeps one email validity description through typing, resend availability and expiry', async () => {
    const f = await render();
    const tr = TestBed.inject(TranslateService);
    tr.setTranslation('fr', { ACCOUNT: {
      VERIFY_CODE: 'Code', CODE_MINUTES: 'Code valable {{duration}} min', CODE_EXPIRED: 'Code expiré',
    } });
    tr.use('fr'); await f.settle();
    f.button.click();
    (await f.issuedEmailRequest()).flush({ status: 200, data: { expires_in: 600 } }); await f.settle();
    const field = f.element.querySelector<HTMLInputElement>('input[name=code]')!;
    const description = f.element.querySelector('#code-validity')!;
    expect(field.getAttribute('aria-label')).toBe('Code');
    expect(field.getAttribute('aria-describedby')).toBe(description.id);
    expect(field.placeholder).toBe('Code valable 10 min');
    expect(description.textContent).toBe(field.placeholder);
    for (const value of ['01', '', '012345']) {
      f.enter('code', value); await f.settle();
      expect(field.closest('.code-field')?.classList.contains('filled')).toBe(!!value);
      expect(f.element.querySelector('#code-validity')).toBe(description);
    }
    vi.advanceTimersByTime(60_000); await f.settle();
    expect(f.button.disabled).toBe(false);
    expect(description.textContent).toBe('Code valable 10 min');
    f.active.next(false);
    vi.setSystemTime(Date.now() + 540_000);
    f.active.next(true); await f.settle();
    expect(description.textContent).toBe('Code expiré');
    expect(f.element.querySelectorAll('.code-box [role=status], .login-status')).toHaveLength(1);
    expect(field.getAttribute('aria-describedby')).toBe(description.id);
    f.enter('code', ''); await f.settle();
    expect(field.hasAttribute('aria-describedby')).toBe(false);
    expect(f.element.querySelector('#code-validity')).toBeNull();
  });

  it('blocks only the unchanged six digits that expired in registration while hidden', async () => {
    const f = await render('China');
    f.page.setRegistration(true);
    f.page.registrationAgreed = true;
    f.enter('phone', '13800000000');
    f.button.click(); await f.settle();
    f.http.expectOne(API.AUTH.ALTCHA_CHALLENGE).flush({
      algorithm: 'SHA-256', challenge: 'challenge', maxnumber: 100, salt: 'salt', signature: 'signature',
    });
    await f.settle();
    f.http.expectOne(API.AUTH.PHONE_CODE).flush({ status: 200, data: null }); await f.settle();
    f.enter('code', '012345'); await f.settle();
    const submit = f.element.querySelector<HTMLButtonElement>('button[type=submit]')!;
    expect(submit.disabled).toBe(false);
    f.active.next(false);
    vi.setSystemTime(Date.now() + 300_000);
    f.active.next(true); await f.settle();
    expect(submit.disabled).toBe(true);
    expect(f.element.querySelector('.login-status')?.textContent).toContain('ACCOUNT.CODE_EXPIRED');
    await f.page.login(); await f.settle();
    f.http.expectNone(API.AUTH.PHONE_LOGIN);
    expect(f.button.disabled).toBe(false);
    // A fresh entry is validated by the server even if the digits match.
    f.enter('code', '');
    f.enter('code', '012345'); await f.settle();
    expect(submit.disabled).toBe(false);
    expect(f.element.querySelector('.login-status')).toBeNull();
    const login = f.page.login(); await f.settle();
    const request = f.http.expectOne(API.AUTH.PHONE_LOGIN);
    expect(request.request.body.code).toBe('012345');
    request.flush({ status: 401 }, { status: 401, statusText: 'Unauthorized' });
    await login;
  });

  it.each([
    ['login', '0123', '6543'],
    ['login', '01234', '65432'],
    ['login', '012345', '654321'],
    ['register', '0123', '6543'],
    ['bindEmail', '01234', '65432'],
  ] as const)('checks %s email code %s before a timer tick and allows a replacement', async (step, code, replacement) => {
    const binding = step === 'bindEmail';
    const f = binding ? (await prepareBinding('bindEmail')).f : await render();
    if (step === 'register') {
      f.page.setRegistration(true);
      f.page.registrationAgreed = true;
      await f.settle();
    }
    f.element.querySelector<HTMLButtonElement>('.send-code-btn')!.click();
    (await f.issuedEmailRequest()).flush({ status: 200, data: { expires_in: 90 } }); await f.settle();
    f.enter('code', code); await f.settle();
    const submit = f.element.querySelector<HTMLButtonElement>('button[type=submit]')!;
    expect(submit.disabled).toBe(false);
    vi.setSystemTime(Date.now() + 90_000);
    const blocked = f.page.login(); await f.settle();
    f.http.expectNone(API.AUTH.EMAIL_LOGIN);
    f.http.expectNone(API.AUTH.WECHAT_MOBILE_COMPLETE);
    await blocked;
    expect(f.page.expiredEntry).toBe(true);
    expect(submit.disabled).toBe(true);
    if (binding) {
      const direct = f.page.completeWechatLogin(false); await f.settle();
      f.http.expectNone(API.AUTH.WECHAT_MOBILE_COMPLETE);
      await direct;
    }
    f.enter('code', replacement); await f.settle();
    expect(submit.disabled).toBe(false);
    expect(f.element.querySelector('.login-status')).toBeNull();
    const login = f.page.login(); await f.settle();
    const request = f.http.expectOne(binding ? API.AUTH.WECHAT_MOBILE_COMPLETE : API.AUTH.EMAIL_LOGIN);
    expect(request.request.body.code).toBe(replacement);
    request.flush({ status: 401 }, { status: 401, statusText: 'Unauthorized' });
    await login;
  });

  function pasteCode(input: HTMLInputElement, text: string) {
    const event = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'clipboardData', {
      value: { getData: (format: string) => format === 'text/plain' ? text : '' },
    });
    input.dispatchEvent(event);
    return event;
  }

  it.each([
    ['', ' 012345'], ['111111', ' 012345 '], ['', '012345 '], ['1234', '\t01234\n'], ['', ' 0123 '],
  ])('pastes a whole email code before maxlength truncation (%j, %j)', async (previous, text) => {
    const f = await render();
    const input = f.element.querySelector<HTMLInputElement>('input[name=code]')!;
    if (previous) f.enter('code', previous);
    await f.settle();
    input.select();
    const changed = vi.fn();
    input.addEventListener('input', changed);
    expect(pasteCode(input, text).defaultPrevented).toBe(true);
    await f.settle();
    expect(changed).toHaveBeenCalledOnce();
    expect(input.value).toBe(text.trim());
    expect(f.page.code).toBe(text.trim());
    expect(f.notice.showLoading).not.toHaveBeenCalled();
    f.http.verify();
  });

  it.each(['phone', 'partial', 'readonly', 'plain', 'short', 'long'])(
    'leaves other code pastes to the native input (%s)', async action => {
      const f = await render(action === 'phone' ? 'China' : 'Global');
      const input = f.element.querySelector<HTMLInputElement>('input[name=code]')!;
      f.enter('code', '111111');
      await f.settle();
      input.setSelectionRange(action === 'partial' ? 1 : 0, input.value.length);
      if (action === 'readonly') input.readOnly = true;
      const changed = vi.fn();
      input.addEventListener('input', changed);
      const text = action === 'plain' ? '012345' : action === 'short' ? ' 123 ' : action === 'long' ? ' 1234567 ' : ' 012345 ';
      expect(pasteCode(input, text).defaultPrevented).toBe(false);
      expect(changed).not.toHaveBeenCalled();
      f.http.verify();
    },
  );

  it('keeps the same expired six-digit email code blocked on full replacement with padded text', async () => {
    const f = await render();
    f.button.click();
    (await f.issuedEmailRequest()).flush({ status: 200, data: { expires_in: 30 } });
    await f.settle();
    f.enter('code', '012345');
    await f.settle();
    await vi.advanceTimersByTimeAsync(31_000);
    const input = f.element.querySelector<HTMLInputElement>('input[name=code]')!;
    input.select();
    expect(pasteCode(input, ' 012345 ').defaultPrevented).toBe(true);
    await f.settle();
    expect(f.page.code).toBe('012345');
    expect(f.page.expiredEntry).toBe(true);
    expect(f.element.querySelector<HTMLButtonElement>('button[type=submit]')!.disabled).toBe(true);
    await f.page.login();
    f.http.verify();
  });

  it('keeps a padded expired code disabled, including when the expiry crosses loading', async () => {
    const f = await render();
    f.button.click();
    (await f.issuedEmailRequest()).flush({ status: 200, data: { expires_in: 30 } }); await f.settle();
    f.enter('code', '0123'); await f.settle();
    let release!: () => void;
    f.notice.showLoading.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
    const submit = f.element.querySelector<HTMLButtonElement>('button[type=submit]')!;
    submit.click(); await f.settle();
    expect(f.page.codeBusy).toBe(true);
    vi.setSystemTime(Date.now() + 30_000);
    release(); await f.settle();
    f.http.expectNone(API.AUTH.EMAIL_LOGIN);
    expect(f.page.codeBusy).toBe(false);
    expect(submit.disabled).toBe(true);
    f.enter('code', ' 0123 '); await f.settle();
    expect(submit.disabled).toBe(true);
    expect(f.element.querySelector('#code-validity')?.textContent).toContain('ACCOUNT.CODE_EXPIRED');
    expect(f.page.countdown).toBe(30);
    f.enter('code', ''); f.enter('code', '0123'); await f.settle();
    expect(submit.disabled).toBe(false);
    submit.click(); await f.settle();
    const login = f.http.expectOne(API.AUTH.EMAIL_LOGIN);
    expect(login.request.body.code).toBe('0123');
    login.flush({ status: 401 }, { status: 401, statusText: 'Unauthorized' });
    await f.settle();
  });

  it('does not age out an email entry with no issued lifetime', async () => {
    const f = await render();
    f.button.click();
    (await f.issuedEmailRequest()).flush({ status: 200, data: null }); await f.settle();
    f.enter('code', '012345');
    expect(f.page.codeHint).toBe('ACCOUNT.CODE_EMAIL_HINT');
    vi.setSystemTime(Date.now() + 600_000);
    const login = f.page.login(); await f.settle();
    const request = f.http.expectOne(API.AUTH.EMAIL_LOGIN);
    request.flush({ status: 401 }, { status: 401, statusText: 'Unauthorized' });
    await login;
  });

  it('accepts the first entry after expiry before the timer tick without unlocking resend', async () => {
    const f = await render();
    f.button.click();
    (await f.issuedEmailRequest()).flush({ status: 200, data: { expires_in: 30 } }); await f.settle();
    vi.setSystemTime(Date.now() + 30_000);
    f.enter('code', '654321');
    const login = f.page.login(); await f.settle();
    expect(f.element.querySelector('.login-status')).toBeNull();
    expect(f.page.codeHint).toBe('ACCOUNT.VERIFY_CODE');
    expect(f.page.countdown).toBe(30);
    expect(f.button.disabled).toBe(true);
    const request = f.http.expectOne(API.AUTH.EMAIL_LOGIN);
    expect(request.request.body.code).toBe('654321');
    request.flush({ status: 401 }, { status: 401, statusText: 'Unauthorized' });
    await login;
  });

  it.each([
    [600, 'ACCOUNT.CODE_MINUTES', 10], [90, 'ACCOUNT.CODE_SECONDS', 90],
    [null, 'ACCOUNT.CODE_EMAIL_HINT', 0], [-1, 'ACCOUNT.CODE_EMAIL_HINT', 0],
  ] as const)('uses accepted email lifetime %s without guessing from the resend cooldown', async (seconds, hint, duration) => {
    const f = await render();
    f.button.click();
    (await f.issuedEmailRequest()).flush({ status: 200, data: { expires_in: seconds } }); await f.settle();
    const code = f.element.querySelector<HTMLInputElement>('input[name=code]')!;
    expect(f.page.codeDuration).toBe(duration);
    expect(code.placeholder).toBe(hint);
    expect(f.page.countdown).toBe(60);
    if (duration > 0) {
      f.page.ionViewWillLeave();
      vi.setSystemTime(Date.now() + 601_000);
      f.page.ionViewWillEnter(); await f.settle();
      expect(code.placeholder).toBe('ACCOUNT.CODE_EXPIRED');
      expect(f.button.disabled).toBe(false);
      f.enter('code', '123456'); await f.settle();
      expect(f.element.querySelector('.login-status')).toBeNull();
      expect(code.getAttribute('aria-label')).toBe('ACCOUNT.VERIFY_CODE');
      expect(f.element.querySelector<HTMLButtonElement>('button[type=submit]')!.disabled).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
    }
    f.enter('email', 'different@example.invalid'); await f.settle();
    expect(code.placeholder).toBe('ACCOUNT.VERIFY_CODE');
  });

  function watchCodeTimer() {
    const start = vi.spyOn(globalThis, 'setInterval');
    const stop = vi.spyOn(globalThis, 'clearInterval');
    return async (count: number) => {
      // Assert synchronous disposal of this exact interval before allowing any
      // queued ngModel rendering to settle. A full one-second tick cannot run.
      expect(start).toHaveBeenCalledTimes(count);
      // Framework cleanup can clear unrelated handles. Check each timer started
      // during this test exactly once, even across successive tab changes.
      for (const timer of start.mock.results) {
        expect(stop.mock.calls.filter(([handle]) => handle === timer.value)).toHaveLength(1);
      }
      await vi.advanceTimersByTimeAsync(50);
      expect(vi.getTimerCount()).toBe(0);
    };
  }

  it('restores only the current recipient hint when switching tabs, without carrying codes or extending expiry', async () => {
    const f = await render('China');
    const expectStopped = watchCodeTimer();
    async function tab(method: 'phone' | 'email') {
      f.element.querySelector<HTMLButtonElement>('button[value="' + method + '"]')!.click();
      await f.settle();
      expect(f.page.method).toBe(method);
      expect(f.page.code).toBe('');
    }
    f.enter('phone', '13800000000'); await f.settle();
    f.button.click(); await f.settle();
    f.http.expectOne(API.AUTH.ALTCHA_CHALLENGE).flush({
      algorithm: 'SHA-256', challenge: 'challenge', maxnumber: 100, salt: 'salt', signature: 'signature',
    });
    await f.settle();
    f.http.expectOne(API.AUTH.PHONE_CODE).flush({ status: 200, data: { expires_in: 90 } }); await f.settle();
    const sentAt = Date.now();
    f.enter('code', '012345');
    await tab('email');
    expect(f.page.codeHint).toBe('ACCOUNT.VERIFY_CODE');
    await expectStopped(1);
    f.enter('email', 'offline@example.invalid'); await f.settle();
    f.button.click();
    (await f.issuedEmailRequest()).flush({ status: 200, data: { expires_in: 600 } }); await f.settle();
    f.enter('code', '654321');
    vi.setSystemTime(sentAt + 61_000);
    await tab('phone');
    expect(f.page.codeHint).toBe('ACCOUNT.CODE_SECONDS');
    expect(f.page.codeDuration).toBe(90);
    expect(f.button.disabled).toBe(false);
    await tab('email');
    expect(f.page.codeDuration).toBe(10);
    vi.setSystemTime(sentAt + 90_000);
    await tab('phone');
    expect(f.page.codeHint).toBe('ACCOUNT.CODE_EXPIRED');
    await expectStopped(2);
    f.enter('code', '987654'); await f.settle();
    expect(f.page.codeHint).toBe('ACCOUNT.VERIFY_CODE');
    expect(f.element.querySelector('.login-status')).toBeNull();
    await tab('email');
    expect(f.page.codeHint).toBe('ACCOUNT.CODE_MINUTES');
    f.enter('email', 'different@example.invalid'); await f.settle();
    f.enter('email', 'offline@example.invalid'); await f.settle();
    expect(f.page.codeHint).toBe('ACCOUNT.VERIFY_CODE');
    await expectStopped(3);
  });

  it('retains the accepted deadline on resend failure and shows expiry alongside an earlier login rejection', async () => {
    const f = await render();
    f.button.click();
    (await f.issuedEmailRequest()).flush({ status: 200, data: { expires_in: 90 } }); await f.settle();
    const sentAt = Date.now();
    f.enter('code', '123456');
    const login = f.page.login();
    await f.settle();
    f.http.expectOne(API.AUTH.EMAIL_LOGIN).flush({ status: 401 }, { status: 401, statusText: 'Unauthorized' });
    await login; await f.settle();
    vi.advanceTimersByTime(61_000); await f.settle();
    f.button.click();
    (await f.issuedEmailRequest()).flush({ status: 503 }, { status: 503, statusText: 'Unavailable' });
    await f.settle();
    expect(f.page.code).toBe('123456');
    expect(f.page.codeHint).toBe('ACCOUNT.CODE_SECONDS');
    expect(f.page.codeDuration).toBe(90);
    f.active.next(false);
    vi.setSystemTime(sentAt + 90_000);
    f.active.next(true); await f.settle();
    const statuses = Array.from(f.element.querySelectorAll('.login-status'), e => e.textContent?.trim());
    expect(statuses).toContain('ACCOUNT.EMAIL_LOGIN_FAILED');
    expect(statuses).toContain('ACCOUNT.CODE_EXPIRED');
    expect(f.button.disabled).toBe(false);
    f.button.click();
    (await f.issuedEmailRequest()).flush({ status: 200, data: { expires_in: 300 } }); await f.settle();
    expect(f.page.code).toBe('');
    expect(f.page.codeDuration).toBe(5);
    expect(f.element.querySelector('.login-status')).toBeNull();
  });

  it('does not reuse a cached delivery hint across regions that both default to email', async () => {
    const f = await render('Global');
    const expectStopped = watchCodeTimer();
    f.button.click();
    (await f.issuedEmailRequest()).flush({ status: 200, data: { expires_in: 300 } }); await f.settle();
    f.enter('code', '123456');
    f.page.ionViewWillLeave();
    setServiceRegion('Development');
    f.page.ionViewWillEnter(); await f.settle();
    expect(f.page.email).toBe('');
    expect(f.page.code).toBe('');
    expect(f.page.codeHint).toBe('ACCOUNT.VERIFY_CODE');
    expect(f.button.disabled).toBe(false);
    await expectStopped(1);
  });

  it('shows an email POST rate limit without reporting delivery, losing an old code or retrying', async () => {
    TestBed.configureTestingModule({ providers: [
      { provide: HTTP_INTERCEPTORS, useClass: ServerInterceptor, multi: true },
    ] });
    const f = await render();
    f.button.click();
    (await f.issuedEmailRequest()).flush({ status: 200, data: { expires_in: 180 } }); await f.settle();
    f.enter('code', '123456');
    await vi.advanceTimersByTimeAsync(60_000); await f.settle();
    f.notice.showToast.mockClear();
    const emailSend = vi.spyOn(TestBed.inject(AuthService), 'sendEmailCode');
    f.button.click();
    (await f.issuedEmailRequest()).flush({ errorCode: 'COMMON_RATE_LIMITED' }, {
      status: 429, statusText: 'Too Many Requests', headers: { 'Retry-After': '95' },
    });
    await f.settle();
    expect(f.notice.showToast).toHaveBeenCalledExactlyOnceWith('codeRateLimited');
    await expect(emailSend.mock.results[0].value).resolves.toBe(false);
    expect(f.page.countdown).toBe(95);
    expect(f.button.textContent?.trim()).toBe('01:35');
    expect(f.page.code).toBe('123456');
    expect(f.page.codeHint).toBe('ACCOUNT.CODE_MINUTES');
    expect(f.page.codeDuration).toBe(3);
    f.enter('email', 'another@example.invalid'); await f.settle();
    expect(f.page.codeHint).toBe('ACCOUNT.VERIFY_CODE');
    expect(f.button.disabled).toBe(true);
    f.button.click(); await f.settle();
    await vi.advanceTimersByTimeAsync(95_000); await f.settle();
    expect(f.button.disabled).toBe(false);
    f.http.expectNone(API.AUTH.ALTCHA_CHALLENGE);
    f.http.expectNone(API.AUTH.EMAIL_CODE);
  });

  it('retains a limited email deadline across backgrounding without creating a new code hint', async () => {
    TestBed.configureTestingModule({ providers: [
      { provide: HTTP_INTERCEPTORS, useClass: ServerInterceptor, multi: true },
    ] });
    const f = await render();
    f.button.click();
    const request = await f.issuedEmailRequest();
    f.active.next(false);
    request.flush({ errorCode: 'COMMON_RATE_LIMITED' }, {
      status: 429, statusText: 'Too Many Requests', headers: { 'Retry-After': '58' },
    });
    await f.settle();
    expect(f.notice.showToast).not.toHaveBeenCalled();
    vi.setSystemTime(Date.now() + 57_000);
    f.active.next(true); await f.settle();
    expect(f.page.countdown).toBe(1);
    expect(f.button.disabled).toBe(true);
    expect(f.page.codeHint).toBe('ACCOUNT.VERIFY_CODE');
    await vi.advanceTimersByTimeAsync(1000); await f.settle();
    expect(f.button.disabled).toBe(false);
  });

  it.each(['China', 'Global'] as const)('does not treat a %s challenge 429 as a code POST receipt', async region => {
    TestBed.configureTestingModule({ providers: [
      { provide: HTTP_INTERCEPTORS, useClass: ServerInterceptor, multi: true },
    ] });
    const f = await render(region);
    if (region === 'China') f.enter('phone', '13800000000');
    f.button.click(); await f.settle();
    f.http.expectOne(API.AUTH.ALTCHA_CHALLENGE).flush({ errorCode: 'COMMON_RATE_LIMITED' }, {
      status: 429, statusText: 'Too Many Requests', headers: { 'Retry-After': '95' },
    });
    await f.settle();
    expect(f.notice.showToast).toHaveBeenCalledExactlyOnceWith('sendCodeFailed');
    expect(f.page.countdown).toBe(0);
    expect(f.button.disabled).toBe(false);
    f.http.expectNone(API.AUTH.PHONE_CODE);
    f.http.expectNone(API.AUTH.EMAIL_CODE);
  });

  it('rejects unrelated errors and ambiguous or out-of-contract resend delays on the email endpoint', async () => {
    TestBed.configureTestingModule({ providers: [
      { provide: HTTP_INTERCEPTORS, useClass: ServerInterceptor, multi: true },
    ] });
    const f = await render();
    for (const [status, errorCode, retry] of [
      [429, 'OTHER', '15'], [503, 'COMMON_RATE_LIMITED', '15'],
      [429, 'COMMON_RATE_LIMITED', '0'], [429, 'COMMON_RATE_LIMITED', '3601'],
      [429, 'COMMON_RATE_LIMITED', '1.5'], [429, 'COMMON_RATE_LIMITED', ['15', '29']],
      [429, 'COMMON_RATE_LIMITED', new Date(Date.now() + 60_000).toUTCString()],
    ] as [number, string, string | string[]][]) {
      f.button.click();
      (await f.issuedEmailRequest()).flush({ errorCode }, {
        status, statusText: 'Rejected', headers: { 'Retry-After': retry },
      });
      await f.settle();
      expect(f.page.countdown).toBe(0);
      expect(f.button.disabled).toBe(false);
      expect(f.notice.showToast).toHaveBeenLastCalledWith('sendCodeFailed');
    }
  });

  it.each(['resume', 'expired', 'number', 'region', 'session', 'leave', 'form', 'ordinary'] as const)(
    'only reminds the original form of a still-active daily SMS limit on resume (%s)', async action => {
      TestBed.configureTestingModule({ providers: [
        { provide: HTTP_INTERCEPTORS, useClass: ServerInterceptor, multi: true },
      ] });
      const f = await render('China');
      f.enter('phone', '13800000000');
      f.enter('code', '012345'); await f.settle();
      f.button.click(); await f.settle();
      f.http.expectOne(API.AUTH.ALTCHA_CHALLENGE).flush({
        algorithm: 'SHA-256', challenge: 'challenge', maxnumber: 100, salt: 'salt', signature: 'signature',
      });
      await f.settle();
      const post = f.http.expectOne(API.AUTH.PHONE_CODE);
      f.active.next(false);
      post.flush({
        errorCode: 'COMMON_RATE_LIMITED', ...(action === 'ordinary' ? {} : { scope: 'sms_install_day' }),
      }, { status: 429, statusText: 'Too Many Requests', headers: { 'Retry-After': '125' } });
      await f.settle();
      expect(f.notice.showToast).not.toHaveBeenCalled();

      if (action === 'number') {
        f.enter('phone', '13800000001');
        f.enter('phone', '13800000000');
      }
      if (action === 'region') { setServiceRegion('Global'); f.page.ionViewWillEnter(); }
      if (action === 'session') {
        await TestBed.inject(DataService).setAuthData({ accessToken: 'test', refreshToken: 'test-refresh', tokenType: 'bearer' });
      }
      if (action === 'leave') { f.page.ionViewWillLeave(); f.page.ionViewWillEnter(); }
      if (action === 'form') f.page.setRegistration(true);
      vi.setSystemTime(Date.now() + (action === 'expired' ? 125_000 : 10_000));
      f.active.next(true); await f.settle();
      if (action === 'resume') {
        expect(f.notice.showToast).toHaveBeenCalledExactlyOnceWith('smsDailyLimit');
        expect(f.page.code).toBe('012345');
        expect(f.button.textContent?.trim()).toBe('01:55');
      }
      if (action === 'expired') expect(f.button.disabled).toBe(false);
      if (action === 'ordinary' || action === 'number') expect(f.page.countdown).toBe(115);
      f.active.next(false); f.active.next(true); await f.settle();
      expect(f.notice.showToast).toHaveBeenCalledTimes(action === 'resume' ? 1 : 0);
      f.http.expectNone(API.AUTH.ALTCHA_CHALLENGE);
      f.http.expectNone(API.AUTH.PHONE_CODE);
    });

  it('shares a daily SMS deadline across numbers without blocking email or invalidating an issued code', async () => {
    TestBed.configureTestingModule({ providers: [
      { provide: HTTP_INTERCEPTORS, useClass: ServerInterceptor, multi: true },
    ] });
    const f = await render('China');
    f.enter('phone', '13800000000'); await f.settle();
    async function request() {
      expect(f.button.disabled).toBe(false);
      f.button.click(); await f.settle();
      f.http.expectOne(API.AUTH.ALTCHA_CHALLENGE).flush({
        algorithm: 'SHA-256', challenge: 'challenge', maxnumber: 100, salt: 'salt', signature: 'signature',
      });
      await f.settle();
      return f.http.expectOne(API.AUTH.PHONE_CODE);
    }
    const limit = { errorCode: 'COMMON_RATE_LIMITED', scope: 'sms_install_day' };
    for (const [body, delay] of [[limit, '86401'], [{ errorCode: limit.errorCode }, '86400']] as const) {
      (await request()).flush(body, {
        status: 429, statusText: 'Too Many Requests', headers: { 'Retry-After': delay },
      });
      await f.settle();
      expect(f.page.countdown).toBe(0);
      expect(f.notice.showToast).toHaveBeenLastCalledWith('sendCodeFailed');
    }
    (await request()).flush({ status: 200, data: { expires_in: 600 } }); await f.settle();
    vi.setSystemTime(Date.now() + 61_000);
    await vi.advanceTimersByTimeAsync(1000); await f.settle();
    f.page.code = '123456';
    (await request()).flush(limit, {
      status: 429, statusText: 'Too Many Requests', headers: { 'Retry-After': '86400' },
    });
    await f.settle();
    expect(f.notice.showToast).toHaveBeenLastCalledWith('smsDailyLimit');
    expect(f.button.textContent?.trim()).toBe('24:00:00');
    expect(f.page.code).toBe('123456');
    expect(f.page.expiredEntry).toBe(false);
    f.enter('phone', '13800000001'); await f.settle();
    expect(f.button.disabled).toBe(true);
    expect(f.page.countdown).toBe(86400);
    f.element.querySelector<HTMLButtonElement>('button[value="email"]')!.click(); await f.settle();
    expect(f.button.disabled).toBe(false);
    vi.setSystemTime(Date.now() + 86400_000);
    f.element.querySelector<HTMLButtonElement>('button[value="phone"]')!.click(); await f.settle();
    expect(f.button.disabled).toBe(false);
  });

  it('keeps the server retry deadline only for the matching phone, independent of email', async () => {
    TestBed.configureTestingModule({ providers: [
      { provide: HTTP_INTERCEPTORS, useClass: ServerInterceptor, multi: true },
    ] });
    const f = await render('China');
    async function send(phone: string) {
      f.enter('phone', phone); await f.settle();
      expect(f.button.disabled).toBe(false);
      f.button.click(); await f.settle();
      f.http.expectOne(API.AUTH.ALTCHA_CHALLENGE).flush({
        algorithm: 'SHA-256', challenge: 'challenge', maxnumber: 100, salt: 'salt', signature: 'signature',
      });
      await f.settle();
      return f.http.expectOne(API.AUTH.PHONE_CODE);
    }
    (await send('13800000000')).flush({ errorCode: 'COMMON_RATE_LIMITED' }, {
      status: 429, statusText: 'Too Many Requests', headers: { 'Retry-After': '3600' },
    });
    await f.settle();
    expect(f.notice.showToast).toHaveBeenCalledExactlyOnceWith('codeRateLimited');
    expect(f.page.countdown).toBe(3600);
    expect(f.button.textContent?.trim()).toBe('1:00:00');
    expect(f.button.getAttribute('aria-label')).toContain('1:00:00');
    expect(f.page.codeHint).toBe('ACCOUNT.VERIFY_CODE');
    (await send('13800000001')).flush({ status: 200 }); await f.settle();
    expect(f.page.countdown).toBe(60);
    f.element.querySelector<HTMLButtonElement>('button[value="email"]')!.click(); await f.settle();
    expect(f.button.disabled).toBe(false);
    vi.setSystemTime(Date.now() + 61_000);
    f.element.querySelector<HTMLButtonElement>('button[value="phone"]')!.click(); await f.settle();
    expect(f.button.disabled).toBe(false);
    f.enter('phone', '13800000000'); await f.settle();
    expect(f.button.disabled).toBe(true);
    expect(f.page.countdown).toBe(3539);
    expect(f.button.textContent?.trim()).toBe('58:59');
  });

  it('suggests the original sign-in method when phone ownership needs review', async () => {
    TestBed.configureTestingModule({ providers: [
      { provide: HTTP_INTERCEPTORS, useClass: ServerInterceptor, multi: true },
    ] });
    const f = await render('China');
    f.enter('phone', '13800000000');
    f.enter('code', '012345');
    const login = f.page.login(); await f.settle();
    f.http.expectOne(API.AUTH.PHONE_LOGIN).flush(
      { errorCode: 'AUTH_PHONE_ACCOUNT_REVIEW_REQUIRED', errorMessage: 'internal detail' },
      { status: 409, statusText: 'Conflict' },
    );
    await login;
    expect(f.notice.showToast).toHaveBeenCalledExactlyOnceWith('phoneAccountReviewRequired');
    expect(TestBed.inject(AuthService).isLogin()).toBe(false);
    expect(TestBed.inject(NavController).navigateRoot).not.toHaveBeenCalled();
  });

  it('validates mainland numbers and six SMS digits, and keeps the email fallback independent', async () => {
    const f = await render('China');
    expect(f.element.querySelector('form button[value="email"]')).toBeNull();
    expect(f.element.querySelector('.social-buttons button[value="phone"]')).toBeNull();
    f.enter('phone', '12000000000');
    f.button.click(); await f.settle();
    expect(f.notice.showToast).toHaveBeenCalledWith('needValidPhone');
    f.enter('phone', '13800000000');
    f.enter('code', '01234a'); await f.page.login();
    expect(f.notice.showToast).toHaveBeenCalledWith('needSmsCode');
    f.page.startCountdown();
    f.element.querySelector<HTMLButtonElement>('.social-buttons button[value="email"]')!.click(); await f.settle();
    expect(f.element.querySelector('.social-buttons button[value="email"]')).toBeNull();
    expect(f.page.code).toBe('');
    expect(f.button.disabled).toBe(false);
    f.enter('email', 'offline@example.invalid');
    f.button.click();
    (await f.issuedEmailRequest()).flush({ status: 429 }); await f.settle();
    f.element.querySelector<HTMLButtonElement>('.social-buttons button[value="phone"]')!.click(); await f.settle();
    expect(f.element.querySelector('input[name="phone"]')).toBeTruthy();
    expect(f.button.disabled).toBe(true);
  });

  it('resets the cached sign-in form after changing service regions', async () => {
    const f = await render('Development');
    expect(f.element.querySelector('input[name="email"]')).toBeTruthy();
    expect(f.element.querySelector('button[value="phone"]')).toBeNull();
    f.page.ionViewWillLeave();
    setServiceRegion('China');
    f.page.ionViewWillEnter(); await f.settle();
    f.enter('phone', '13800000000');
    f.enter('code', '012345');
    f.page.ionViewWillLeave();
    setServiceRegion('Global');
    f.page.ionViewWillEnter(); await f.settle();
    expect(f.element.querySelector('input[name="phone"]')).toBeNull();
    expect(f.element.querySelectorAll('.social-buttons button')).toHaveLength(2);
    expect(f.page.code).toBe('');
  });

  it('does not carry a verification code or rejection over to a different mailbox', async () => {
    const f = await render();
    f.enter('code', '123456');
    const rejected = f.page.login();
    await f.settle();
    f.http.expectOne(API.AUTH.EMAIL_LOGIN).flush({ status: 401 }, { status: 401, statusText: 'Unauthorized' });
    await rejected;
    await f.settle();
    expect(f.page.loginStatus).toBe('ACCOUNT.EMAIL_LOGIN_FAILED');
    f.enter('email', 'another@example.invalid');
    await f.settle(); await f.settle();
    expect(f.element.querySelector<HTMLInputElement>('input[name="code"]')!.value).toBe('');
    expect(f.page.loginStatus).toBe('');
    await f.page.login();
    f.http.expectNone(API.AUTH.EMAIL_LOGIN);
    expect(f.notice.showToast).toHaveBeenCalledWith('needVerifyCode');
  });

  it('retires a previous email code only on successful resend and keeps the original cooldown', async () => {
    const f = await render();
    f.enter('code', '123456');
    f.button.click();
    (await f.issuedEmailRequest()).flush({ status: 503 }, { status: 503, statusText: 'Unavailable' });
    await f.settle();
    expect(f.page.code).toBe('123456');
    f.button.click();
    (await f.issuedEmailRequest()).flush({ status: 200, data: null });
    await f.settle();
    expect(f.page.code).toBe('');
    f.enter('email', 'another@example.invalid');
    await f.settle();
    expect(f.page.countdown).toBe(60);
    expect(f.button.disabled).toBe(true);
  });

  it('renders 60 seconds after success, blocks cooldown clicks and becomes available at zero', async () => {
    const f = await render();
    const interval = vi.spyOn(globalThis, 'setInterval');
    expect(f.button.disabled).toBe(false);
    f.button.click();
    const request = await f.issuedEmailRequest();
    request.flush({ status: 200, data: null }); await f.settle();
    expect(f.page.countdown).toBe(60);
    expect(f.button.textContent!.trim()).toBe('60s');
    expect(f.button.disabled).toBe(true);
    expect(interval).toHaveBeenCalledTimes(1);
    expect(f.notice.showToast).toHaveBeenCalledWith('codeSent');
    f.button.click(); await f.settle();
    f.http.expectNone(API.AUTH.ALTCHA_CHALLENGE); f.http.expectNone(API.AUTH.EMAIL_CODE);
    await vi.advanceTimersByTimeAsync(1000); f.fixture.detectChanges();
    expect(f.page.countdown).toBe(59); expect(f.button.textContent!.trim()).toBe('59s');
    await vi.advanceTimersByTimeAsync(59000); f.fixture.detectChanges();
    expect(f.page.countdown).toBe(0); expect(f.button.disabled).toBe(false);
    expect(f.button.textContent).not.toMatch(/\d+s/);
    await vi.advanceTimersByTimeAsync(2000);
    expect(f.page.countdown).toBe(0);
  });

  it('keeps a failed send available and can succeed on a fresh user retry', async () => {
    const f = await render(), interval = vi.spyOn(globalThis, 'setInterval');
    f.button.click();
    const failed = await f.issuedEmailRequest();
    failed.flush({ status: 503 }, { status: 503, statusText: 'Unavailable' }); await f.settle();
    expect(f.page.countdown).toBe(0); expect(f.button.disabled).toBe(false);
    expect(f.notice.showToast).toHaveBeenCalledWith('sendCodeFailed');
    expect(interval).not.toHaveBeenCalled();
    f.button.click();
    const retry = await f.issuedEmailRequest();
    retry.flush({ status: 200, data: null }); await f.settle();
    expect(f.page.countdown).toBe(60); expect(f.button.disabled).toBe(true);
    expect(interval).toHaveBeenCalledTimes(1);
  });

  it('does not treat an HTTP 200 with rejected application status as a successful send', async () => {
    const f = await render();
    f.button.click();
    const request = await f.issuedEmailRequest();
    request.flush({ status: 400, data: null }); await f.settle();
    expect(f.page.countdown).toBe(0); expect(f.button.disabled).toBe(false);
    expect(f.notice.showToast).toHaveBeenCalledWith('sendCodeFailed');
  });

  it('releases the active timer when the login component is destroyed', async () => {
    const f = await render(), interval = vi.spyOn(globalThis, 'setInterval');
    const clear = vi.spyOn(globalThis, 'clearInterval');
    f.button.click();
    const request = await f.issuedEmailRequest();
    request.flush({ status: 200, data: null }); await f.settle();
    const handle = interval.mock.results[0].value;
    f.fixture.destroy();
    expect(clear).toHaveBeenCalledWith(handle);
    await vi.advanceTimersByTimeAsync(2000);
    expect(f.page.countdown).toBe(60);
  });

  // Keep both UI fences separate from AuthService's shared HTTP promise: a
  // single transport request must not create duplicate or post-destroy timers.
  it('starts only one timer for pending duplicate clicks coalesced into one real Auth request', async () => {
    const f = await render(), interval = vi.spyOn(globalThis, 'setInterval');
    f.button.click(); f.button.click();
    const request = await f.issuedEmailRequest();
    request.flush({ status: 200, data: null }); await f.settle();
    expect(f.notice.showLoading).not.toHaveBeenCalled();
    expect(f.notice.hideLoading).not.toHaveBeenCalled();
    expect(interval).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1000); f.fixture.detectChanges();
    expect(f.page.countdown).toBe(59);
  });

  it('does not start a late countdown after the login component was destroyed during the send', async () => {
    const f = await render(), interval = vi.spyOn(globalThis, 'setInterval');
    f.button.click();
    const request = await f.issuedEmailRequest();
    f.fixture.destroy();
    request.flush({ status: 200, data: null }); await f.settle();
    expect(interval).not.toHaveBeenCalled();
    expect(f.page.countdown).toBe(0);
  });

  it('does not dispatch a challenge after immediate destruction', async () => {
    const f = await render(), interval = vi.spyOn(globalThis, 'setInterval');
    f.button.click();
    f.fixture.destroy(); await f.settle();
    f.http.expectNone(API.AUTH.ALTCHA_CHALLENGE); f.http.expectNone(API.AUTH.EMAIL_CODE);
    expect(f.notice.showLoading).not.toHaveBeenCalled();
    expect(interval).not.toHaveBeenCalled(); expect(f.page.countdown).toBe(0);
  });

  it('cancels a pending challenge inline and never posts the abandoned code request', async () => {
    const f = await render();
    f.button.click(); await f.settle();
    const challenge = f.http.expectOne(API.AUTH.ALTCHA_CHALLENGE);
    expect(f.element.textContent).not.toContain('ACCOUNT.CODE_PREPARING');
    expect(f.button.hidden).toBe(true);
    expect(f.button.disabled).toBe(true);
    expect(f.notice.showLoading).not.toHaveBeenCalled();
    f.element.querySelector<HTMLButtonElement>('.input-box .cancel-code-btn')!.click(); await f.settle();
    expect(challenge.cancelled).toBe(true);
    expect(f.button.disabled).toBe(false);
    expect(f.button.hidden).toBe(false);
    f.http.expectNone(API.AUTH.EMAIL_CODE);
    expect(f.notice.showToast).not.toHaveBeenCalled();
    f.button.click();
    const issued = await f.issuedEmailRequest();
    expect(f.element.textContent).not.toContain('ACCOUNT.CODE_SENDING');
    expect(f.element.querySelector('.cancel-code-btn')).toBeNull();
    expect(f.button.disabled).toBe(true);
    expect(f.element.querySelector<HTMLInputElement>('input[name=email]')!.readOnly).toBe(true);
    issued.flush({ status: 200, data: null }); await f.settle();
    expect(f.page.countdown).toBe(60);
    expect(f.element.querySelector<HTMLInputElement>('input[name=email]')!.readOnly).toBe(false);
  });

  it.each(['edit', 'leave', 'cancel', 'destroy'])('aborts slow code preparation on %s even if the solver later resolves', async action => {
    const f = await render();
    const { solveChallenge } = await import('altcha-lib/v1');
    let complete!: (result: { number: number; took: number }) => void;
    const controller = new AbortController();
    vi.mocked(solveChallenge).mockReturnValueOnce({ controller, promise: new Promise(resolve => { complete = resolve; }) });
    f.button.click(); await f.settle();
    f.http.expectOne(API.AUTH.ALTCHA_CHALLENGE).flush({
      algorithm: 'SHA-256', challenge: 'challenge', maxnumber: 100,
      salt: 'salt', signature: 'signature',
    });
    await f.settle();
    await vi.advanceTimersByTimeAsync(55_000);
    expect(f.button.disabled).toBe(true);
    expect(f.notice.showLoading).not.toHaveBeenCalled();
    if (action === 'edit') {
      const input = f.element.querySelector<HTMLInputElement>('input[name=email]')!;
      input.value = 'changed@example.invalid';
      input.dispatchEvent(new Event('input', { bubbles: true }));
    } else if (action === 'leave') {
      f.page.ionViewWillLeave(); f.page.ionViewWillEnter();
    } else if (action === 'destroy') f.fixture.destroy();
    else f.element.querySelector<HTMLButtonElement>('.cancel-code-btn')!.click();
    expect(controller.signal.aborted).toBe(true);
    complete({ number: 7, took: 55000 });
    await f.settle();
    f.http.expectNone(API.AUTH.EMAIL_CODE);
    expect(f.notice.showToast).not.toHaveBeenCalled();
    expect(f.page.countdown).toBe(0);
    if (action !== 'destroy') expect(f.button.disabled).toBe(false);
  });

  it('rejects an invalid address in the real form without requesting a challenge or starting a timer', async () => {
    const f = await render(), interval = vi.spyOn(globalThis, 'setInterval');
    const input = f.element.querySelector<HTMLInputElement>('input[name="email"]')!;
    input.value = 'invalid-address'; input.dispatchEvent(new Event('input', { bubbles: true }));
    await f.settle(); f.button.click(); await f.settle();
    f.http.expectNone(API.AUTH.ALTCHA_CHALLENGE); f.http.expectNone(API.AUTH.EMAIL_CODE);
    expect(f.notice.showLoading).not.toHaveBeenCalled();
    expect(f.notice.showToast).toHaveBeenCalledWith('needValidEmail');
    expect(interval).not.toHaveBeenCalled(); expect(f.page.countdown).toBe(0);
  });

  it.each(['resume', 'registration re-entry'])('keeps an untouched code expired across clock rollback on %s', async step => {
    const f = await render();
    const steady = vi.spyOn(performance, 'now').mockReturnValue(1_000);
    const cached = step === 'registration re-entry';
    if (cached) { f.page.setRegistration(true); f.page.registrationAgreed = true; await f.settle(); }
    f.button.click();
    (await f.issuedEmailRequest()).flush({ status: 200, data: { expires_in: 30 } }); await f.settle();
    f.enter('code', '0123'); await f.settle();
    if (cached) f.page.ionViewWillLeave();
    else f.active.next(false);
    // 31 real seconds elapsed while the wall clock was set back one minute.
    steady.mockReturnValue(32_000);
    vi.setSystemTime(Date.now() - 29_000);
    if (cached) f.page.ionViewWillEnter();
    else f.active.next(true);
    await f.settle();
    const submit = f.page.login(); await f.settle();
    f.http.expectNone(API.AUTH.EMAIL_LOGIN);
    await submit;
    expect(f.page.expiredEntry).toBe(true);
    expect(f.element.querySelector<HTMLButtonElement>('button[type=submit]')!.disabled).toBe(true);
    expect(f.page.countdown).toBe(29);
    expect(f.notice.showToast).toHaveBeenCalledExactlyOnceWith('codeSent');
  });

  it('does not revive an expired SMS installation limit or its deferred notice after clock rollback', async () => {
    TestBed.configureTestingModule({ providers: [
      { provide: HTTP_INTERCEPTORS, useClass: ServerInterceptor, multi: true },
    ] });
    const f = await render('China');
    const steady = vi.spyOn(performance, 'now').mockReturnValue(0);
    f.enter('phone', '13800000000'); await f.settle();
    f.button.click(); await f.settle();
    f.http.expectOne(API.AUTH.ALTCHA_CHALLENGE).flush({
      algorithm: 'SHA-256', challenge: 'challenge', maxnumber: 100, salt: 'salt', signature: 'signature',
    });
    await f.settle();
    const post = f.http.expectOne(API.AUTH.PHONE_CODE);
    f.active.next(false);
    post.flush({ errorCode: 'COMMON_RATE_LIMITED', scope: 'sms_install_day' },
      { status: 429, statusText: 'Too Many Requests', headers: { 'Retry-After': '125' } });
    await f.settle();
    steady.mockReturnValue(125_000);
    vi.setSystemTime(Date.now() - 60_000);
    f.active.next(true); await f.settle();
    f.active.next(false); f.active.next(true);
    f.enter('phone', '13800000001'); await f.settle();
    expect(f.notice.showToast).not.toHaveBeenCalled();
    expect(f.button.disabled).toBe(false);
    f.http.expectNone(API.AUTH.ALTCHA_CHALLENGE);
    f.http.expectNone(API.AUTH.PHONE_CODE);
  });

  it.each([60_000, 2_000])('rejects the original code on a %i ms wall rollback without a usable monotonic clock', async rollback => {
    const f = await render();
    f.button.click();
    const post = await f.issuedEmailRequest();
    const start = Date.now();
    // A non-finite sample supplies no second clock, including at issuance.
    vi.spyOn(performance, 'now').mockReturnValue(Number.NaN);
    post.flush({ status: 200, data: { expires_in: 30 } }); await f.settle();
    f.enter('code', '0123'); await f.settle();
    vi.setSystemTime(start + 5_000);
    f.active.next(false);
    vi.setSystemTime(start + 5_000 - rollback);
    f.active.next(true); await f.settle();
    expect(f.page.expiredEntry).toBe(true);
    expect(f.page.countdown).toBe(55);
    expect(f.button.disabled).toBe(true);
    vi.setSystemTime(start + 31_000 - rollback);
    const submit = f.page.login(); await f.settle();
    f.http.expectNone(API.AUTH.EMAIL_LOGIN);
    await submit;
    expect(f.page.expiredEntry).toBe(true);
    expect(f.notice.showToast).toHaveBeenCalledExactlyOnceWith('codeSent');
  });

  it('retires a daily limit after a forward jump even without performance.now', async () => {
    const f = await render('China');
    const start = Date.now();
    try {
      vi.stubGlobal('performance', undefined);
      f.page.startCountdown(125_000, true);
      expect(f.page.countdown).toBe(125);
      f.active.next(false);
      vi.setSystemTime(start + 125_000);
      f.active.next(true);
      expect(f.page.countdown).toBe(0);
      vi.setSystemTime(start);
      f.page.phone = '13800000001';
      expect(f.page.countdown).toBe(0);
    } finally { vi.unstubAllGlobals(); }
  });

  it('keeps a forward expiry final on rollback but starts fresh clocks on a successful resend', async () => {
    const f = await render();
    const start = Date.now();
    const steady = vi.spyOn(performance, 'now').mockReturnValue(100);
    f.button.click();
    (await f.issuedEmailRequest()).flush({ status: 200, data: { expires_in: 90 } }); await f.settle();
    f.enter('code', '0123'); await f.settle();
    f.active.next(false); vi.setSystemTime(start + 90_000); f.active.next(true);
    expect(f.page.expiredEntry).toBe(true);
    f.active.next(false); vi.setSystemTime(start); f.active.next(true); await f.settle();
    expect(f.page.expiredEntry).toBe(true);
    expect(f.button.disabled).toBe(false);
    steady.mockReturnValue(40_000);
    f.button.click();
    (await f.issuedEmailRequest()).flush({ status: 200, data: { expires_in: 30 } }); await f.settle();
    expect(f.page.code).toBe('');
    f.enter('code', '4567'); await f.settle();
    f.active.next(false); steady.mockReturnValue(50_000); f.active.next(true);
    expect(f.page.expiredEntry).toBe(false);
    expect(f.page.countdown).toBe(50);
    f.active.next(false); steady.mockReturnValue(70_000); f.active.next(true);
    expect(f.page.expiredEntry).toBe(true);
  });

  it('D6 expires after a 65 second clock jump even when only one interval callback runs', async () => {
    const f = await render();
    f.button.click();
    const request = await f.issuedEmailRequest();
    request.flush({ status: 200, data: null }); await f.settle();
    expect(f.page.countdown).toBe(60);
    // setSystemTime changes elapsed time without dispatching 65 queued ticks.
    vi.setSystemTime(Date.now() + 65000);
    await vi.advanceTimersByTimeAsync(1000); f.fixture.detectChanges();
    expect(f.page.countdown).toBe(0);
    expect(f.button.disabled).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    f.http.expectNone(API.AUTH.ALTCHA_CHALLENGE); f.http.expectNone(API.AUTH.EMAIL_CODE);
  });

  it('D6 releases the cached page timer and resumes the original remaining cooldown once', async () => {
    const f = await render();
    f.button.click();
    const request = await f.issuedEmailRequest();
    request.flush({ status: 200, data: null }); await f.settle();
    const sentAt = Date.now();
    (f.page as any).ionViewWillLeave?.();
    expect(vi.getTimerCount()).toBe(0);
    vi.setSystemTime(sentAt + 30000);
    (f.page as any).ionViewWillEnter?.(); await f.settle();
    expect(f.page.countdown).toBe(30);
    expect(f.button.textContent!.trim()).toBe('30s');
    expect(f.button.disabled).toBe(true);
    expect(vi.getTimerCount()).toBe(1);
    (f.page as any).ionViewWillEnter?.(); await f.settle();
    expect(vi.getTimerCount()).toBe(1);
    f.http.expectNone(API.AUTH.ALTCHA_CHALLENGE); f.http.expectNone(API.AUTH.EMAIL_CODE);
  });

  it('D6 returns to an expired cached page with no timer and no automatic send', async () => {
    const f = await render();
    f.button.click();
    const request = await f.issuedEmailRequest();
    request.flush({ status: 200, data: null }); await f.settle();
    (f.page as any).ionViewWillLeave?.();
    vi.setSystemTime(Date.now() + 65000);
    (f.page as any).ionViewWillEnter?.(); await f.settle();
    expect(f.page.countdown).toBe(0);
    expect(f.button.disabled).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    f.http.expectNone(API.AUTH.ALTCHA_CHALLENGE); f.http.expectNone(API.AUTH.EMAIL_CODE);
  });

  it('D6 stops background ticking and recalculates the cooldown on foreground recovery', async () => {
    const f = await render();
    f.button.click();
    const request = await f.issuedEmailRequest();
    request.flush({ status: 200, data: null }); await f.settle();
    const sentAt = Date.now();
    f.active.next(false);
    expect(vi.getTimerCount()).toBe(0);
    vi.setSystemTime(sentAt + 25000);
    f.active.next(true); await f.settle();
    expect(f.page.countdown).toBe(35);
    expect(vi.getTimerCount()).toBe(1);
    f.active.next(false);
    vi.setSystemTime(sentAt + 65000);
    f.active.next(true); await f.settle();
    expect(f.page.countdown).toBe(0);
    expect(f.button.disabled).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    f.http.expectNone(API.AUTH.ALTCHA_CHALLENGE); f.http.expectNone(API.AUTH.EMAIL_CODE);
  });

  it.each(['cached-page', 'background'])('D6 retains a late accepted send while %s without restarting a hidden timer', async hidden => {
    const f = await render();
    f.button.click();
    const request = await f.issuedEmailRequest();
    if (hidden === 'cached-page') (f.page as any).ionViewWillLeave?.();
    else f.active.next(false);
    request.flush({ status: 200, data: null }); await f.settle();
    const acceptedAt = Date.now();
    expect(vi.getTimerCount()).toBe(0);
    vi.setSystemTime(acceptedAt + 20000);
    if (hidden === 'cached-page') (f.page as any).ionViewWillEnter?.();
    else f.active.next(true);
    await f.settle();
    expect(f.page.countdown).toBe(40);
    expect(f.button.disabled).toBe(true);
    expect(vi.getTimerCount()).toBe(1);
    f.http.expectNone(API.AUTH.ALTCHA_CHALLENGE); f.http.expectNone(API.AUTH.EMAIL_CODE);
  });

  it('D6 foreground events cannot revive a cached page and duplicate entry owns only one timer', async () => {
    const f = await render();
    f.button.click();
    const request = await f.issuedEmailRequest();
    request.flush({ status: 200, data: null }); await f.settle();
    const acceptedAt = Date.now();
    (f.page as any).ionViewWillLeave?.();
    vi.setSystemTime(acceptedAt + 20000);
    f.active.next(false); f.active.next(true); f.active.next(true);
    await f.settle();
    expect(vi.getTimerCount()).toBe(0);
    (f.page as any).ionViewWillEnter?.();
    f.active.next(true); (f.page as any).ionViewWillEnter?.(); await f.settle();
    expect(f.page.countdown).toBe(40);
    expect(vi.getTimerCount()).toBe(1);
    f.http.expectNone(API.AUTH.ALTCHA_CHALLENGE); f.http.expectNone(API.AUTH.EMAIL_CODE);
  });

  it.each(['cached-page', 'background'])('D6 does not dispatch from a page hidden before the challenge (%s)', async hidden => {
    const f = await render();
    f.button.click();
    if (hidden === 'cached-page') f.page.ionViewWillLeave();
    else f.active.next(false);
    await f.settle();
    expect(f.notice.showLoading).not.toHaveBeenCalled();
    expect(f.notice.showToast).not.toHaveBeenCalled();
    expect(f.page.countdown).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    f.http.expectNone(API.AUTH.ALTCHA_CHALLENGE); f.http.expectNone(API.AUTH.EMAIL_CODE);
    if (hidden === 'cached-page') f.page.ionViewWillEnter();
    else f.active.next(true);
    await f.settle();
    expect(f.button.disabled).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    f.http.expectNone(API.AUTH.ALTCHA_CHALLENGE); f.http.expectNone(API.AUTH.EMAIL_CODE);
  });

  it('D6 starts the cooldown immediately on acceptance even if the toast is still pending', async () => {
    const f = await render();
    let dismissed!: () => void;
    f.notice.showToast.mockImplementationOnce(() => new Promise<void>(resolve => { dismissed = resolve; }));
    f.button.click();
    const request = await f.issuedEmailRequest();
    request.flush({ status: 200, data: null }); await f.settle();
    expect(f.page.countdown).toBe(60);
    vi.setSystemTime(Date.now() + 20000);
    dismissed(); await f.settle();
    await vi.advanceTimersByTimeAsync(1000); f.fixture.detectChanges();
    expect(f.page.countdown).toBe(39);
    expect(f.button.textContent!.trim()).toBe('39s');
    expect(vi.getTimerCount()).toBe(1);
    f.http.expectNone(API.AUTH.ALTCHA_CHALLENGE); f.http.expectNone(API.AUTH.EMAIL_CODE);
  });

  it('D6 unsubscribes from visibility on destruction and never revives its timer', async () => {
    const f = await render();
    f.button.click();
    const request = await f.issuedEmailRequest();
    request.flush({ status: 200, data: null }); await f.settle();
    expect(f.active.observers.length).toBe(1);
    f.fixture.destroy();
    expect(f.active.observers.length).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    vi.setSystemTime(Date.now() + 65000);
    f.active.next(false); f.active.next(true);
    expect(vi.getTimerCount()).toBe(0);
    f.http.expectNone(API.AUTH.ALTCHA_CHALLENGE); f.http.expectNone(API.AUTH.EMAIL_CODE);
  });
});


describe('social login page availability', () => {
  afterEach(() => { TestBed.resetTestingModule(); vi.clearAllTimers(); vi.useRealTimers(); vi.restoreAllMocks(); });
  it('uses a readable callback message during startup and the selected language on retry', async () => {
    const show = vi.fn();
    const instant = vi.fn((key: string) => key);
    TestBed.configureTestingModule({ providers: [
      provideIonicAngular({ animated: false }), NoticeService,
      { provide: TipService, useValue: { show } },
      { provide: TranslateService, useValue: { instant } },
    ] });
    const notice = TestBed.inject(NoticeService);
    await notice.showToast('githubNeedsWechat');
    expect(show.mock.calls[0][0].message).toContain('微信');
    await notice.showToast('codeRateLimited');
    expect(instant).toHaveBeenLastCalledWith('ACCOUNT.NOTICE.codeRateLimited');
    expect(show).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'warn', message: expect.stringContaining('倒计时') }));
    await notice.showToast('smsDailyLimit');
    expect(instant).toHaveBeenLastCalledWith('ACCOUNT.NOTICE.smsDailyLimit');
    expect(show).toHaveBeenLastCalledWith(expect.objectContaining({ message: expect.stringContaining('本机今日') }));
    instant.mockReturnValue('Sign-in failed. Try again.');
    await notice.showToast('githubLoginFailed');
    expect(instant).toHaveBeenLastCalledWith('ACCOUNT.NOTICE.githubLoginFailed');
    expect(show).toHaveBeenLastCalledWith(expect.objectContaining({ message: 'Sign-in failed. Try again.' }));
  });

  it.each([
    ['android', 'tech.diandeng.iot.beta', 'Blinker 3.0 内测', true],
    ['android', 'tech.diandeng.iot.beta', '点灯 测试3.0.1', true],
    ['android', 'tech.diandeng.iot.beta', '点灯 测试3.0.147', true],
    ['android', 'tech.diandeng.iot.beta', '点灯测试3.0.99', true],
    ['android', 'tech.diandeng.iot.beta', '点灯3.0.100', true],
    ['android', 'tech.diandeng.iot.beta', '点灯3.0.0100', false],
    ['android', 'tech.diandeng.iot.beta', '点灯3.0.100-beta', false],
    ['android', 'tech.diandeng.iot', '点灯3.0.100', false],
    ['android', 'tech.diandeng.iot.beta', '点灯 测试3.0.01', false],
    ['android', 'tech.diandeng.iot.beta', '点灯 测试3.0.2-extra', false],
    ['android', 'tech.diandeng.iot.beta', '点灯 测试3.1.2', false],
    ['android', 'iot.diandeng.tech.beta', '点灯 测试3.0.1', false],
    ['android', 'tech.diandeng.iot', '点灯 测试3.0.1', false],
    ['ios', 'tech.diandeng.iot.beta', '点灯 测试3.0.1', false],
    ['android', 'tech.diandeng.iot.beta', 'Blinker 内测', false],
    ['android', 'iot.diandeng.tech.beta', 'Blinker 内测', false],
    ['android', 'tech.diandeng.iot', '点灯·blinker', false],
    ['ios', 'tech.diandeng.iot.beta', 'Blinker 3.0 内测', false],
  ] as const)('identifies the Android GitHub return app for %s %s', async (platform, id, name, shown) => {
    vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(true);
    vi.spyOn(Capacitor, 'getPlatform').mockReturnValue(platform);
    const patch = /3\.0\.(\d+)$/.exec(name)?.[1];
    const version = patch ? '3.0.' + patch + '-beta' : '1.0-beta';
    const build = patch ? String(3_000_000 + Number(patch)) : '1';
    vi.mocked(App.getInfo).mockResolvedValue({ id, name, version, build });
    const f = await render('China');
    const translate = TestBed.inject(TranslateService);
    translate.setTranslation('en', { ACCOUNT: { GITHUB_RETURN_APP: 'Choose {{app}}' } });
    translate.use('en');
    await f.settle();
    const hint = f.element.querySelector('.github-return-app');
    expect(!!hint).toBe(shown);
    if (shown) expect(hint!.textContent).toContain(name);
    expect(f.element.querySelector<HTMLButtonElement>('.github-btn')?.disabled).toBe(false);
    f.http.expectNone(API.AUTH.GITHUB_START);
  });
  it('keeps the login form usable when the native app name is unavailable', async () => {
    vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(true);
    vi.spyOn(Capacitor, 'getPlatform').mockReturnValue('android');
    vi.mocked(App.getInfo).mockRejectedValueOnce(new Error('Unavailable'));
    const f = await render();
    await f.settle();
    expect(f.element.querySelector('.github-return-app')).toBeNull();
    expect(f.element.querySelector<HTMLButtonElement>('.github-btn')?.disabled).toBe(false);
    expect(f.page.socialPending).toBe(false);
    f.http.expectNone(API.AUTH.GITHUB_START);
  });

  it.each(['resume', 'pause again', 'leave', 'replace session', 'opened'])(
    'reports a failed GitHub start only to the original foreground login (%s)', async action => {
      const f = await render();
      const auth = TestBed.inject(AuthService);
      vi.spyOn(auth, 'githubLoginSupported', 'get').mockReturnValue(true);
      let finish!: (opened: boolean) => void;
      const start = vi.spyOn(auth, 'loginWithGithub').mockReturnValue(new Promise(resolve => { finish = resolve; }));
      f.element.querySelector<HTMLButtonElement>('.github-btn')!.click();
      await f.settle();
      expect(start).toHaveBeenCalledOnce();
      f.active.next(false);
      finish(action === 'opened');
      await f.settle();
      expect(f.notice.showToast).not.toHaveBeenCalled();
      if (action === 'opened') expect(f.page.socialPending).toBe(false);
      if (action === 'leave') {
        f.page.ionViewWillLeave();
        f.page.ionViewWillEnter();
      } else if (action === 'replace session') {
        TestBed.inject(DataService).auth = null;
      } else if (action === 'pause again') {
        f.active.next(true);
        f.active.next(false);
        await f.settle();
        expect(f.notice.showToast).not.toHaveBeenCalled();
      }
      f.active.next(true);
      await f.settle();
      f.active.next(false);
      f.active.next(true);
      await f.settle();
      if (action === 'resume' || action === 'pause again') {
        expect(f.notice.showToast).toHaveBeenCalledExactlyOnceWith('githubLoginFailed');
      } else expect(f.notice.showToast).not.toHaveBeenCalled();
      expect(start).toHaveBeenCalledOnce();
      expect(f.notice.hideLoading).toHaveBeenCalledOnce();
      expect(f.page.socialPending).toBe(false);
      f.http.verify();
    },
  );

  it('explains GitHub availability on web without sending legacy login HTTP', async () => {
    const f = await render();
    f.element.querySelector<HTMLButtonElement>('.github-btn')!.click(); await f.settle();
    expect(f.page.socialMessage).toBe('ACCOUNT.GITHUB_NATIVE_ONLY');
    expect(f.element.querySelector('.social-login [role="status"]')).toBeTruthy();
    f.http.expectNone(API.AUTH.GITHUB_LOGIN);
    expect(f.notice.showLoading).not.toHaveBeenCalled();
    f.fixture.destroy(); f.http.verify();
  });
  it('shows the email choice only after authorization, and clears codes on back and cancel', async () => {
    const f = await render('China');
    const auth = TestBed.inject(AuthService);
    const binding = vi.spyOn(auth, 'wechatNeedsBinding', 'get').mockReturnValue(true);
    const cancel = vi.spyOn(auth, 'cancelEmailWechatBinding');
    f.fixture.detectChanges();
    expect(f.element.querySelector('.email-choice .skip-email-btn')).toBeTruthy();
    expect(f.element.querySelector('form')).toBeNull();
    f.element.querySelector<HTMLButtonElement>('.email-choice .login-btn')!.click();
    await f.settle();
    expect(f.element.querySelector('input[name="email"]')).toBeTruthy();
    expect(f.element.querySelector('input[name=email]')?.hasAttribute('aria-describedby')).toBe(false);
    expect(f.element.textContent).not.toContain('ACCOUNT.EMAIL_BENEFITS');
    expect(f.element.querySelector('.login-tip')?.textContent?.trim()).toBe('ACCOUNT.WECHAT_BIND_TIP');
    expect(f.element.querySelector('.social-buttons')).toBeNull();
    f.page.code = '123456';
    f.element.querySelector<HTMLButtonElement>('form .back-to-email-btn')!.click();
    await f.settle();
    expect(f.page.code).toBe('');
    expect(cancel).not.toHaveBeenCalled();
    f.element.querySelector<HTMLButtonElement>('.email-choice .back-to-email-btn')!.click();
    expect(cancel).toHaveBeenCalledOnce();
    binding.mockReturnValue(false); await f.settle();
    expect(f.element.querySelector('.console-link-entry')).toBeTruthy();
    f.fixture.destroy(); f.http.verify();
  });

  it('explains web WeChat unavailability without starting legacy login or blocking email', async () => {
    const f = await render();
    await f.page.loginWithWechat(); await f.settle();
    expect(f.page.socialMessage).toContain('手机App');
    expect(f.page.socialPending).toBe(false);
    expect(f.button.disabled).toBe(false);
    f.http.expectNone(API.AUTH.WECHAT_LOGIN);
    f.http.expectNone(API.AUTH.WECHAT_MOBILE_START);
    f.fixture.destroy(); f.http.verify();
  });
});
