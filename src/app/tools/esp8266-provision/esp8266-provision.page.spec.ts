import { createCipheriv, createDecipheriv, randomBytes, webcrypto } from 'node:crypto';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { NavController, provideIonicAngular } from '@ionic/angular/standalone';
import { BehaviorSubject } from 'rxjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppVisibilityService } from '../../core/services/app-visibility.service';
import { ESP8266_SETUP, Esp8266ProvisionPage } from './esp8266-provision.page';
import { exchangeEsp8266Setup, type sendEsp8266Setup } from './esp8266-setup';

// Use the real sender and an in-memory peer. No Capacitor requests or camera.
const key = Buffer.alloc(32, 91);
const code = key.toString('base64url');
const network = 'lab-fixture';
const password = 'fixture-passphrase';

function peer() {
  const challenge = randomBytes(16);
  let phone: Buffer;
  return ({ data, url }: { data: string; url: string }) => {
    const [header, , iv, body, tag] = data.split('.');
    const dec = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64url'));
    dec.setAAD(Buffer.from(header));
    dec.setAuthTag(Buffer.from(tag, 'base64url'));
    const msg = Buffer.concat([dec.update(Buffer.from(body, 'base64url')), dec.final()]);
    if (msg[0] === 1) phone = msg.subarray(1);
    else if (msg[0] !== 3 || !msg.subarray(1, 17).equals(challenge)) throw new Error('unexpected phase');
    const nonce = randomBytes(12);
    const enc = createCipheriv('aes-256-gcm', key, nonce);
    enc.setAAD(Buffer.from(header));
    const bytes = Buffer.concat([enc.update(Buffer.concat([Buffer.of(msg[0] + 1), phone, challenge])), enc.final()]);
    return { url, status: 200, data: [header, '', nonce.toString('base64url'), bytes.toString('base64url'),
      enc.getAuthTag().toString('base64url')].join('.') };
  };
}

async function render(lab = true) {
  const active = new BehaviorSubject(true);
  const navigateBack = vi.fn();
  const request = vi.fn().mockImplementation(peer());
  const enabled = () => lab;
  const send: typeof sendEsp8266Setup = (...args) => exchangeEsp8266Setup({ request, enabled }, ...args);
  await TestBed.configureTestingModule({ imports: [Esp8266ProvisionPage], providers: [
    provideRouter([]), provideIonicAngular({ animated: false }),
    { provide: AppVisibilityService, useValue: { active } },
    { provide: NavController, useValue: { navigateBack } },
    ...(lab ? [{ provide: ESP8266_SETUP, useValue: { enabled, send } }] : []),
  ] }).compileComponents();
  const fixture = TestBed.createComponent(Esp8266ProvisionPage);
  const page = fixture.componentInstance;
  const submit = vi.spyOn(page, 'submit');
  const root = fixture.nativeElement as HTMLElement;
  fixture.detectChanges();
  const inputs = () => Array.from(root.querySelectorAll('input'));
  const status = () => root.querySelector('[role=status]')!.textContent;
  const click = () => root.querySelector<HTMLElement>('ion-button')!.click();
  const back = () => root.querySelector<HTMLElement>('ion-back-button')!.click();
  const fill = (label = code) => inputs().forEach((input, i) => {
    input.value = [label, network, password][i];
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const start = (label = code) => {
    fill(label);
    click();
    fixture.detectChanges();
    expect(inputs().map(input => input.value)).toEqual(['', '', '']);
    return submit.mock.results.at(-1)!.value as Promise<void>;
  };
  return { page, fixture, root, request, active, navigateBack, inputs, status, click, back, fill, start };
}

describe('ESP8266 manual hotspot page', () => {
  beforeEach(() => { vi.stubGlobal('crypto', webcrypto); });
  afterEach(() => { TestBed.resetTestingModule(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

  it('keeps the default build closed even on direct entry, with a working way back', async () => {
    const f = await render(false);
    expect(f.inputs()).toHaveLength(0);
    expect(f.status()).toContain('Android 实验版');
    f.back();
    expect(f.navigateBack).toHaveBeenCalledWith('/home/tools', expect.anything());
  });

  it('distinguishes automatic first boot from button-based firmware without assuming a status LED', async () => {
    const f = await render();
    const steps = Array.from(f.root.querySelectorAll('li'), item => item.textContent);
    expect(steps[0]).toContain('免按键');
    expect(steps[0]).toContain('上电');
    expect(steps[0]).toContain('2 分钟');
    expect(steps[0]).toContain('按键版');
    expect(steps[0]).toContain('3 秒');
    expect(steps[1]).toContain('热点密码');
    expect(steps[1]).toContain('配网码');
    expect(f.request).not.toHaveBeenCalled();
  });

  it('rejects scanned links locally, then works on a hotspot without Internet and distinguishes receipt from online', async () => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    const f = await render();
    await f.start('https://fixture.invalid/setup');
    f.fixture.detectChanges();
    expect(f.status()).toContain('43 位配网码');
    expect(f.request).not.toHaveBeenCalled();
    await f.start();
    f.fixture.detectChanges();
    expect(f.request).toHaveBeenCalledTimes(2);
    expect(f.status()).toContain('已收到配置');
    expect(f.status()).toContain('需另行确认');
    expect(f.status()).not.toContain('查看指示灯');
    expect(f.root.textContent).toContain('免按键版不使用指示灯');
    expect(f.root.textContent).toContain('先等 25 秒');
    expect(f.root.textContent).not.toContain('开机时按住配网键');
    expect(f.inputs()).toHaveLength(0);
    f.click();
    f.fixture.detectChanges();
    expect(f.inputs().map(input => input.value)).toEqual(['', '', '']);
    expect(f.status()).toBe('');
    expect(f.request).toHaveBeenCalledTimes(2);
  });

  it('remains editable after rejecting the wrong board without disclosing the plugin response', async () => {
    const f = await render();
    f.request.mockResolvedValueOnce({ status: 403, data: 'FORBIDDEN_BOARD' });
    await f.start();
    f.fixture.detectChanges();
    expect(f.status()).toContain('尚未发送 Wi-Fi 密码');
    expect(f.status()).not.toContain('重新按住');
    expect(f.root.textContent).not.toMatch(/403|FORBIDDEN_BOARD/);
    expect(f.request).toHaveBeenCalledTimes(1);
    expect(f.inputs().every(input => !input.disabled && !input.value)).toBe(true);
    expect(f.inputs()).toHaveLength(3);
  });

  it('clears partially filled secrets on native pause before document.hidden', async () => {
    const f = await render();
    f.fill();
    f.active.next(false);
    f.fixture.detectChanges();
    expect(f.inputs().map(input => input.value)).toEqual(['', '', '']);
    expect(f.status()).toContain('清空');
    f.click();
    f.active.next(true);
    expect(f.request).not.toHaveBeenCalled();
  });

  it.each(['hello', 'set'])('releases a pending %s when leaving, never applying late replies after return', async phase => {
    const f = await render();
    const reply = peer();
    let release!: () => void;
    let dispatched!: () => void;
    const posted = new Promise<void>(resolve => { dispatched = resolve; });
    if (phase === 'set') f.request.mockImplementationOnce(reply);
    f.request.mockImplementationOnce(call => new Promise(resolve => {
      const response = reply(call);
      release = () => resolve(response);
      dispatched();
    }));
    const operation = f.start();
    await posted;
    f.back();
    expect(f.navigateBack).toHaveBeenCalledWith('/home/tools', expect.anything());
    if (phase === 'set') f.page.ionViewWillLeave();
    else f.active.next(false);
    await operation;
    f.active.next(true);
    f.page.ionViewWillEnter();
    window.dispatchEvent(new Event('online'));
    release();
    await Promise.resolve();
    f.fixture.detectChanges();
    expect(f.page.busy).toBe(false);
    expect(f.request).toHaveBeenCalledTimes(phase === 'hello' ? 1 : 2);
    expect(f.status()).toContain(phase === 'hello' ? '尚未发送' : '未收到有效回执');
    expect(f.inputs()).toHaveLength(phase === 'hello' ? 3 : 0);
    if (phase === 'hello') {
      await f.start();
      f.fixture.detectChanges();
      expect(f.status()).toContain('已收到配置');
      expect(f.request).toHaveBeenCalledTimes(3);
    }
  });

  it('does not leak raw native failures or replay an uncertain SET on reconnect', async () => {
    const f = await render();
    f.request.mockImplementationOnce(peer()).mockRejectedValueOnce(new Error('ERR_CONNECTION_RESET: 192.168.4.1'));
    await f.start();
    window.dispatchEvent(new Event('online'));
    f.fixture.detectChanges();
    expect(f.status()).toContain('切勿重复发送');
    expect(f.status()).not.toContain('查看指示灯');
    expect(f.root.textContent).not.toContain('开机时按住配网键');
    expect(f.root.textContent).not.toMatch(/ERR_|192\.168|fixture-passphrase/);
    expect(f.inputs()).toHaveLength(0);
    expect(f.request).toHaveBeenCalledTimes(2);
  });
});
